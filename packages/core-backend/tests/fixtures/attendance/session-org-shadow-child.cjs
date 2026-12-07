'use strict'
// Child process for tests/integration/attendance-session-org-shadow.db.test.ts (AOI-0, ADR §3.5
// criterion 3). Runs one shadow v2 recorder against the test database, sends its first beat, records
// `observations` trivial requests, flushes them, prints one ready line, then waits to be killed. It
// never stops the recorder: the parent kills it the way a crashed or SIGKILLed process ends.
// argv: <database url> <route family> <flush interval ms> <observations>

const path = require('node:path')

const coreBackendRoot = path.join(__dirname, '..', '..', '..')
const { Pool } = require(require.resolve('pg', { paths: [coreBackendRoot] }))
const shadow = require(path.join(coreBackendRoot, '..', '..', 'plugins', 'plugin-attendance', 'lib', 'attendance-session-org-shadow.cjs'))

const [, , databaseUrl, routeFamily, intervalText, observationsText] = process.argv
const pool = new Pool({ connectionString: databaseUrl, max: 2 })

const db = {
  async transaction(callback) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await callback({ query: async (text, params) => (await client.query(text, params)).rows })
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  },
}

async function main() {
  const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({
    db,
    flushIntervalMs: Number(intervalText),
    logger: { warn: (message, detail) => process.stderr.write(`${message} ${JSON.stringify(detail)}\n`) },
  })
  const intervalMs = Number(intervalText)
  recorder.start()
  // The first beat must come from start() itself: look for the run marker without flushing. With a
  // long interval the wait stays well inside the first interval, so only that first beat can count.
  const waitMs = intervalMs >= 4000 ? 2000 : 3 * intervalMs
  const deadline = Date.now() + waitMs
  let firstBeat = { ok: false }
  while (Date.now() < deadline) {
    const found = await pool.query('SELECT 1 FROM attendance_session_org_shadow_runs WHERE run_id = $1', [recorder.runId])
    if (found.rows.length > 0) {
      firstBeat = { ok: true }
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const observations = Number(observationsText)
  let flushed = firstBeat
  if (observations > 0) {
    for (let i = 0; i < observations; i += 1) {
      recorder.observeRoute({
        routeFamily,
        req: { authenticatedTenantId: 'org-child', body: {}, query: {}, headers: {} },
        userId: `child-user-${i}`,
        legacyOrgId: 'org-child',
      })
    }
    await recorder.whenIdleForTesting()
    flushed = await recorder.flush()
  }
  process.stdout.write(`${JSON.stringify({ ready: true, runId: recorder.runId, firstBeat: firstBeat.ok, flushed: flushed.ok })}\n`)
  setInterval(() => undefined, 1 << 30)
}

main().catch((error) => {
  process.stderr.write(`child failed: ${String(error && error.code)}\n`)
  process.exit(3)
})
