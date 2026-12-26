'use strict'

const assert = require('node:assert/strict')
const { activate, deactivate } = require('../index.cjs')
const { createMockContext, withFlagsAsync } = require('./helpers.cjs')

const enabled = {
  ELEARNING_ENABLED: 'true',
  ELEARNING_CONTENT_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_ENABLED: 'true',
  ELEARNING_ASSESSMENT_ENABLED: 'true',
  ELEARNING_MEDIA_ENABLED: 'true',
  ELEARNING_ONBOARDING_ENABLED: 'true',
}

async function main() {
  const { context } = createMockContext()
  const warnings = []
  context.logger.warn = (...args) => warnings.push(args)
  context.api.database = { query: async () => [] }
  context.services = {
    elearningReminderProducer: { produce: async () => {} },
    elearningExamExpirySettlement: { settle: async () => {} },
  }
  const timers = new Set()
  const originalSet = global.setInterval
  const originalClear = global.clearInterval
  global.setInterval = (tick, ms) => {
    const handle = { tick, ms, unref() { this.unrefed = true } }
    timers.add(handle)
    return handle
  }
  global.clearInterval = (handle) => timers.delete(handle)
  const scans = () => [...timers].filter(({ ms }) => ms === 300_000)
  try {
    for (const name of Object.keys(enabled)) {
      await withFlagsAsync({ ...enabled, [name]: 'TRUE' }, async () => {
        await activate(context)
        assert.equal(scans().length, 0)
      })
    }
    await withFlagsAsync(enabled, async () => {
      await assert.rejects(activate(context), /ELEARNING_ONBOARDING_PORT_REQUIRED/)
      assert.equal(timers.size, 0, 'failed activation cleans up all workers')
      let calls = 0
      let release
      const held = new Promise((resolve) => { release = resolve })
      context.services.elearningOnboarding = {
        async runDue() {
          calls += 1
          if (calls === 1) await held
          if (calls === 2) throw new Error('private details')
        },
      }
      await activate(context)
      assert.equal(scans().length, 1)
      const [first] = scans()
      assert.equal(first.unrefed, true)
      assert.equal(calls, 0, 'no eager scan on activation')
      const pending = first.tick()
      await first.tick()
      await activate(context)
      assert.equal(scans().length, 1)
      const [current] = scans()
      assert.notEqual(first, current)
      await current.tick()
      assert.equal(calls, 1, 'reactivation cannot overlap an unfinished scan')
      release()
      await pending
      await first.tick()
      assert.equal(calls, 1, 'stale callback cannot scan')
      for (const name of Object.keys(enabled)) {
        delete process.env[name]
        await current.tick()
        process.env[name] = 'true'
      }
      assert.equal(calls, 1, 'each scan rechecks all flags')
      await current.tick()
      assert.deepEqual(warnings, [['elearning_onboarding_tick_failed']])
      await current.tick()
      assert.equal(calls, 3, 'next scan runs after a failure')
      await deactivate()
      assert.equal(timers.size, 0)
      await current.tick()
      assert.equal(calls, 3, 'deactivated callbacks cannot scan')
    })
  } finally {
    await deactivate()
    global.setInterval = originalSet
    global.clearInterval = originalClear
  }
  console.log('✓ onboarding-runtime: gated five-minute scans, cleanup and overlap protection')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
