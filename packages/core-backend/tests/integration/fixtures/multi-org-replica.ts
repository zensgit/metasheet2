/**
 * One replica for tests/integration/multi-org-latch-fallback.db.test.ts: a real MetaSheetServer in its own process,
 * on the database DATABASE_URL names, re-reading the latch every 100 ms. Prints its port; when it finds the latch down
 * it stops and exits with code 75, as in production (no exit hook passed).
 */
import { MetaSheetServer } from '../../../src/index'

async function main(): Promise<void> {
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false, multiOrg: { pollMs: 100 } })
  await server.start()
  const address = server.getAddress() as { port: number } | null
  process.stdout.write(`REPLICA_PORT ${address?.port ?? 0}\n`)
}

main().catch(error => {
  process.stderr.write(`replica failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
