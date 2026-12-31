import { Pool } from 'pg'
import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps, type AutomationRule } from '../../src/multitable/automation-executor'

// A separate Node process and separate PostgreSQL sessions. Signal readiness only after
// imports and connection setup so the parent's collector and closer really can race ours.
async function run() {
  if (!process.send || !process.env.DATABASE_URL) throw new Error('requires the database test harness')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  try {
    const deps: AutomationDeps = {
      eventBus: new EventBus(),
      queryFn: (sql, values) => pool.query(sql, values),
      fetchFn: async () => { throw new Error('no external transport') },
      transaction: async work => {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const result = await work({ query: (sql, values) => client.query(sql, values) })
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      },
    }
    await pool.query('SELECT 1')
    const input = new Promise<{ rule: AutomationRule; event: unknown }>(resolve => process.once('message', resolve))
    process.send('ready')
    const { rule, event } = await input
    const [execution] = await Promise.all([
      new AutomationExecutor(deps).execute(rule, event),
      new AutomationBatchWorker(deps).scan(),
    ])
    if (execution.status !== 'success') throw new Error('collection failed')
  } finally {
    await pool.end()
  }
}

void run().then(() => process.exit(0), () => process.exit(1))
