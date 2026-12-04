import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { ConnectionPool, poolManager } from '../../src/integration/db/connection-pool'
import { listTaskListItems } from '../../src/services/task-list-records'
import { listTasksPage } from '../../src/services/task-records'

type PageKind = 'named' | 'personal'
const actorId = 'snapshot_reader'
const listOwnerId = 'snapshot_list_owner'
const orgId = 'snapshot_org'
const listId = 'tlst_snapshot'

/** Wait for the reader to block on the writer's lock on the fixture's private tasks table. */
async function waitForReader(writer: pg.Client, readerPid: number) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const result = await writer.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting', [readerPid])
    if (result.rows[0]?.waiting) return
    await delay(10)
  }
  throw new Error('SNAPSHOT_FIXTURE_READER_NOT_BLOCKED')
}

/** The helper only operates on synthetic copies of the migrated tables in a random schema.
 * The participating reader owns both synthetic tasks independently of list membership. Only the
 * positive, verified read-only snapshot case changes the reader's membership during the page.
 * The isolation and connection controls operate on fully authorized fixture rows. */
export async function observeTaskPage(kind: PageKind, { changeMembership = false } = {}) {
  if (changeMembership && kind !== 'named') throw new Error('SNAPSHOT_FIXTURE_EXPECTED_NAMED_LIST')
  if (process.env.EXPECT_DB !== '1' || process.env.NODE_ENV !== 'test' || !process.env.DATABASE_URL) {
    throw new Error('SNAPSHOT_FIXTURE_REQUIRES_TEST_DB')
  }
  const schema = 'task_snapshot_' + randomUUID().replaceAll('-', '')
  const connectionString = process.env.DATABASE_URL
  const writer = new pg.Client({ connectionString, statement_timeout: 15000 })
  const reader = new ConnectionPool({
    connectionString,
    name: 'snapshot-test',
    max: 1,
    statement_timeout: 15000,
    options: '-c search_path=' + schema,
  })
  const originalGet = poolManager.get
  await writer.connect()
  try {
    await writer.query('CREATE SCHEMA ' + schema)
    await writer.query('SET search_path TO ' + schema)
    for (const table of ['tasks', 'task_lists', 'task_list_members', 'task_list_items']) {
      await writer.query('CREATE TABLE ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)')
    }
    await writer.query(
      "INSERT INTO tasks (id, org_id, created_by, title) SELECT 'tsk_' || lpad(i::text, 3, '0'), $1, $2, 'seed' FROM generate_series(1, $3) AS i",
      [orgId, actorId, kind === 'named' ? 2 : 101],
    )
    if (kind === 'named') {
      await writer.query("INSERT INTO task_lists (id, org_id, created_by, name) VALUES ($1, $2, $3, 'seed')", [listId, orgId, listOwnerId])
      await writer.query(
        "INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'read')",
        [listId, listOwnerId, actorId],
      )
      await writer.query("INSERT INTO task_list_items (list_id, task_id, org_id) VALUES ($1, 'tsk_001', $2)", [listId, orgId])
    }
    const [{ rows: [r] }, { rows: [w] }] = await Promise.all([
      reader.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    ])
    if (r.pid === w.pid) throw new Error('SNAPSHOT_FIXTURE_REQUIRES_TWO_SESSIONS')
    await writer.query('BEGIN')
    if (kind === 'named') await writer.query('LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE')

    let membershipInTransaction = false
    let barrierReached = false
    const transact: ConnectionPool['transaction'] = reader.transaction.bind(reader)
    reader.transaction = (read, options) => transact((client) => {
      const query = client.query
      client.query = <T extends pg.QueryResultRow>(...args: Parameters<typeof query>) => {
        const [statement] = args
        const sql = typeof statement === 'string' ? statement : statement.text
        const run = () => query<T>(...args)
        if (sql.includes('FROM task_lists WHERE')) membershipInTransaction = true
        if (kind === 'named' && sql.includes('FROM tasks WHERE') && sql.includes('ORDER BY')) {
          barrierReached = true
          // The engine must report an actual blocked page before the writer may change the list.
          const unlock = async () => {
            try {
              await waitForReader(writer, r.pid)
              if (changeMembership) {
                await writer.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [listId, actorId])
              }
              await writer.query("INSERT INTO task_list_items (list_id, task_id, org_id) VALUES ($1, 'tsk_002', $2)", [listId, orgId])
              await writer.query('COMMIT')
            } catch (error) {
              await writer.query('ROLLBACK')
              throw error
            }
          }
          const readWhileWriterHoldsLock = () => Promise.all([run(), unlock()]).then(([result]) => result)
          if (!changeMembership) return readWhileWriterHoldsLock()
          // Change fixture membership only after this reader reached the right transaction boundary.
          // A broken boundary fails this positive case before the writer changes membership.
          return query<{ isolation: string; read_only: string }>(
            "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only",
          ).then(({ rows: [state] }) => {
            if (!membershipInTransaction || state?.isolation !== 'repeatable read' || state.read_only !== 'on') {
              throw new Error('SNAPSHOT_FIXTURE_MISSING_READ_BOUNDARY')
            }
            return readWhileWriterHoldsLock()
          })
        }
        if (kind === 'personal' && sql.startsWith('SELECT count(*)::text AS n FROM tasks')) {
          barrierReached = true
          return writer.query("UPDATE tasks SET deleted_at = now() WHERE id = 'tsk_101'")
            .then(() => writer.query('COMMIT'))
            .then(run)
        }
        return run()
      }
      return read(client)
    }, options)
    poolManager.get = () => reader
    const response = kind === 'named'
      ? await listTaskListItems({ orgId, actorId, listId, query: {} })
      : await listTasksPage({ orgId, actorId, view: 'created' })
    if (!barrierReached) throw new Error('SNAPSHOT_FIXTURE_MISSED_READ_BOUNDARY')
    const after = kind === 'named'
      ? await writer.query('SELECT count(*)::int AS n FROM task_list_items')
      : await writer.query('SELECT count(*)::int AS n FROM tasks WHERE deleted_at IS NULL')
    const membershipInPage = membershipInTransaction
    let unavailableAfterRemoval = false
    if (kind === 'named') {
      if (!changeMembership) {
        await writer.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [listId, actorId])
      }
      try {
        await listTaskListItems({ orgId, actorId, listId, query: {} })
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 404 || error.message !== 'NOT_FOUND') throw error
        unavailableAfterRemoval = true
      }
    }
    return {
      unavailableAfterRemoval,
      rows: response.items.length,
      total: response.total,
      currentCount: after.rows[0].n as number,
      containsOriginal: response.items.some((item) => item.id === (kind === 'named' ? 'tsk_001' : 'tsk_101')),
      membershipInTransaction: membershipInPage,
    }
  } finally {
    poolManager.get = originalGet
    reader.stopMetricsCollection()
    try {
      await writer.query('ROLLBACK')
      await reader.getInternalPool().end()
      await writer.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
    } finally {
      await writer.end()
    }
  }
}
