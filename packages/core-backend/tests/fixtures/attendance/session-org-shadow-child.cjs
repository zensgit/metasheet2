'use strict'
// Child process for tests/integration/attendance-session-org-shadow.db.test.ts (AOI-0, ADR §3.5
// criterion 3). Runs one shadow v2 recorder against the test database, sends its first beat, records
// `observations` trivial requests, waits until its own timer beats have made them durable, prints one
// ready line, then waits to be killed. It never stops the recorder: the parent kills it the way a
// crashed or SIGKILLed process ends. It never flushes by hand either: a timer beat that found a hand
// flush in progress would count as a missed beat (round 2, H2c) and make the run uncertain.
// argv: <route family> <flush interval ms> <observations>
// The database URL comes from the inherited environment (ATTENDANCE_TEST_DATABASE_URL, else
// DATABASE_URL, the parent's own order), never from argv, so it cannot show in a process listing.

const path = require('node:path')

const coreBackendRoot = path.join(__dirname, '..', '..', '..')
const { Pool } = require(require.resolve('pg', { paths: [coreBackendRoot] }))
const shadow = require(path.join(coreBackendRoot, '..', '..', 'plugins', 'plugin-attendance', 'lib', 'attendance-session-org-shadow.cjs'))

const [, , routeFamily, intervalText, observationsText] = process.argv
const databaseUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
if (!databaseUrl) {
  process.stderr.write('child failed: no database URL in the environment\n')
  process.exit(2)
}
// Room for the recorder's pool reserve (shadow work opens a transaction only while spare
// connections remain after its own) next to the polling query below.
const pool = new Pool({ connectionString: databaseUrl, max: 6 })

const db = {
  poolHeadroom() {
    return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max }
  },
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
  let durable = firstBeat
  if (observations > 0) {
    // The marker row is visible once the first beat committed; the recorder takes the day offset
    // from that beat's answer a moment later. Observe only after that, so the requests are counted
    // on their calibrated day at once instead of waiting for it.
    const calibratedBy = Date.now() + 5000
    while (!recorder.snapshotForTesting().calibrated && Date.now() < calibratedBy) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    for (let i = 0; i < observations; i += 1) {
      recorder.observeRoute({
        routeFamily,
        req: { authenticatedTenantId: 'org-child', body: {}, query: {}, headers: {} },
        userId: `child-user-${i}`,
        legacyOrgId: 'org-child',
      })
    }
    await recorder.whenIdleForTesting()
    // The timer's beats carry them: wait until the counters show every one of them.
    durable = { ok: false }
    const durableBy = Date.now() + Math.max(5000, 10 * intervalMs)
    while (Date.now() < durableBy) {
      const counted = await pool.query(
        "SELECT COALESCE(SUM(count), 0)::int AS n FROM attendance_session_org_shadow_counters WHERE route_family = $1 AND outcome = 'attempted'",
        [routeFamily],
      )
      if (Number(counted.rows[0].n) === observations) {
        durable = { ok: true }
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  const { beatsMissed } = recorder.snapshotForTesting()
  process.stdout.write(`${JSON.stringify({ ready: true, runId: recorder.runId, firstBeat: firstBeat.ok, flushed: durable.ok, beatsMissed })}\n`)
  setInterval(() => undefined, 1 << 30)
}

main().catch((error) => {
  process.stderr.write(`child failed: ${String(error && error.code)}\n`)
  process.exit(3)
})
