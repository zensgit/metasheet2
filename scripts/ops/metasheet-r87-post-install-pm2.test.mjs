import assert from 'node:assert/strict'
import test from 'node:test'
import { confirmRestart, POST_INSTALL_PM2_UNCONFIRMED } from './metasheet-r87-post-install-pm2.mjs'

const previous = { id: 0, pid: 7868, restarts: 7, online: true }

function harness(next, { healthy = async () => true, attempts = 3 } = {}) {
  const waits = []
  let reads = 0
  const current = () => {
    reads += 1
    return typeof next === 'function' ? next(reads) : next
  }
  return {
    reads: () => reads,
    waits,
    run: () => confirmRestart(previous, current, healthy, async () => { waits.push(reads) }, attempts),
  }
}

test('a relaunch that resets restart_time still confirms when the new pid answers /health', async () => {
  const relaunch = { id: 0, pid: 9001, restarts: 0, online: true }
  const seen = []
  const run = harness(relaunch, {
    healthy: async pid => {
      seen.push(pid)
      return true
    },
  })
  await run.run()
  assert.deepEqual(seen, [9001])
  assert.equal(run.reads(), 2)
  assert.deepEqual(run.waits, [])
})

test('a relaunch that also replaces the PM2 id still confirms', async () => {
  await harness({ id: 4, pid: 9001, restarts: 0, online: true }).run()
})

test('an in-place restart that increases restart_time still confirms', async () => {
  await harness({ id: 0, pid: 9001, restarts: 8, online: true }).run()
})

test('the same pid, an offline process, or a failed /health stays unconfirmed', async () => {
  const cases = [
    { id: 0, pid: 7868, restarts: 8, online: true },
    { id: 0, pid: 9001, restarts: 0, online: false },
    { id: 0, pid: 9001, restarts: 0, online: true },
  ]
  for (const [index, next] of cases.entries()) {
    const healthy = async () => index !== 2
    await assert.rejects(
      harness(next, { healthy, attempts: 2 }).run(),
      error => error.message === POST_INSTALL_PM2_UNCONFIRMED,
    )
  }
})

test('a pid that changes between the two reads waits until the process is stable', async () => {
  let calls = 0
  const next = () => {
    calls += 1
    if (calls === 1) return { id: 0, pid: 9001, restarts: 0, online: true }
    return { id: 0, pid: 9002, restarts: 0, online: true }
  }
  const run = harness(next, { attempts: 4 })
  await run.run()
  assert.equal(calls, 4)
  assert.deepEqual(run.waits, [2])
})
