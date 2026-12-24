/**
 * One replica for tests/integration/multi-org-latch-fallback.db.test.ts: a real MetaSheetServer in its own process,
 * on the database DATABASE_URL names, re-reading the latch every 100 ms, with the production latch reader (none is
 * passed). Prints its port; when it finds the latch down it stops and exits with code 75, as in production (no exit
 * hook passed). MULTI_ORG_REPLICA_STRICT=true makes it a strict replica (the test-only seal override), the control of
 * the statement recording.
 */
import { MetaSheetServer } from '../../../src/index'

// Never outlives the test that started it: the parent going away (its pid changes) ends this process.
const parent = process.ppid
setInterval(() => { if (process.ppid !== parent) process.exit(0) }, 250).unref()

async function main(): Promise<void> {
  const strict = process.env.MULTI_ORG_REPLICA_STRICT === 'true'
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false, multiOrg: { pollMs: 100, ...(strict ? { buildCompleteOverride: true } : {}) } })
  await server.start()
  const address = server.getAddress() as { port: number } | null
  process.stdout.write(`REPLICA_PORT ${address?.port ?? 0}\n`)
}

main().catch(error => {
  process.stderr.write(`replica failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
