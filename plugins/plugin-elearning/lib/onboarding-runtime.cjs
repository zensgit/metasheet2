'use strict'

const { isReminderProducerEnabled } = require('./reminder-producer.cjs')
const { isExamExpiryEnabled } = require('./exam-expiry.cjs')

const INTERVAL_MS = 5 * 60 * 1000
let timer = null
let inFlight = false

function isOnboardingEnabled() {
  return process.env.ELEARNING_ONBOARDING_ENABLED === 'true'
    && isReminderProducerEnabled()
    && isExamExpiryEnabled()
}

function stopOnboardingRuntime() {
  if (timer !== null) clearInterval(timer)
  timer = null
  // A scan already in core still owns inFlight across plugin reactivation.
}

function startOnboardingRuntime(context) {
  stopOnboardingRuntime()
  if (!isOnboardingEnabled()) return false
  const port = context.services?.elearningOnboarding
  if (typeof port?.runDue !== 'function') throw new Error('ELEARNING_ONBOARDING_PORT_REQUIRED')

  const handle = setInterval(async () => {
    if (timer !== handle || inFlight || !isOnboardingEnabled()) return
    inFlight = true
    try {
      await port.runDue()
    } catch {
      context.logger?.warn?.('elearning_onboarding_tick_failed')
    } finally {
      inFlight = false
    }
  }, INTERVAL_MS)
  timer = handle
  handle.unref?.()
  return true
}

module.exports = { startOnboardingRuntime, stopOnboardingRuntime }
