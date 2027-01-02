import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Logger } from '../../src/core/logger'
import type { AutomationRule } from '../../src/multitable/automation-executor'
import { AutomationScheduler, type ScheduleCallback } from '../../src/multitable/automation-scheduler'
import { MemoryLeaderLockClient, RedisLeaderLock } from '../../src/multitable/redis-leader-lock'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const first = Date.parse('2026-01-01T01:00:00Z')
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function rule(trigger: AutomationRule['trigger']): AutomationRule {
  return {
    id: 'nightly', name: 'nightly', sheetId: 'sht_test', trigger, actions: [],
    enabled: true, createdBy: 'system', createdAt: '2026-01-01T00:00:00Z',
  }
}

const cron = (expression: string) => rule({ type: 'schedule.cron', config: { expression } })
const interval = (intervalMs: number) => rule({ type: 'schedule.interval', config: { intervalMs } })
const reminder = rule({
  type: 'schedule.date_field',
  config: { dateFieldId: 'fld_due', offsetDays: 0, direction: 'before', timeOfDay: '01:00' },
})
const callback = vi.fn((_rule: AutomationRule): ReturnType<ScheduleCallback> => undefined)
let scheduler: AutomationScheduler

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(first - MIN)
  vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {})
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  callback.mockReset()
})

afterEach(async () => {
  const stopped = scheduler.destroy()
  await vi.runOnlyPendingTimersAsync() // Settle any delayed answer left by a failed assertion.
  await stopped
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function expectNextIn(ms: number) {
  const count = callback.mock.calls.length
  await advance(ms - 1)
  expect(callback).toHaveBeenCalledTimes(count)
  await advance(1)
  expect(callback).toHaveBeenCalledTimes(count + 1)
}

function retryAfter(ms: number) {
  return new Promise<'retry'>((resolve) => setTimeout(() => resolve('retry'), ms))
}

it('scans batches immediately, suppresses overlapping ticks and drains the worker on shutdown', async () => {
  scheduler = new AutomationScheduler(callback)
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const scan = vi.fn(() => blocked)
  scheduler.startBatchWorker(scan)
  scheduler.startBatchWorker(scan)
  try {
    expect(scan).toHaveBeenCalledTimes(1)
    await advance(4000)
    expect(scan).toHaveBeenCalledTimes(1)
    const drained = vi.fn()
    const stopped = scheduler.destroy().then(drained)
    await advance(2000)
    expect(drained).not.toHaveBeenCalled()
    release()
    await stopped
    await advance(4000)
    expect(scan).toHaveBeenCalledTimes(1)
  } finally {
    release()
  }
})

describe.each([
  { kind: 'cron', scheduled: cron('0 1 * * *'), catchUp: false },
  { kind: 'daily scan', scheduled: reminder, catchUp: false },
  { kind: 'register catch-up', scheduled: reminder, catchUp: true },
])('$kind', ({ scheduled, catchUp }) => {
  async function start(loseLeadership = false) {
    if (catchUp) vi.setSystemTime(first + 10 * MIN)
    const wait = catchUp ? 0 : MIN
    // The in-memory lock expires on the first renewal, 15 s after the callback starts.
    scheduler = new AutomationScheduler(callback, loseLeadership ? {
      leaderLock: new RedisLeaderLock({ client: new MemoryLeaderLockClient() }),
      ownerId: 'test', ttlMs: wait + 15_000, renewIntervalMs: wait + 15_000,
    } : null)
    await scheduler.ready
    scheduler.register(scheduled)
    await advance(wait)
    expect(callback).toHaveBeenCalledTimes(1)
    expect(scheduler.isRegistered(scheduled.id)).toBe(true)
  }

  it('retries one minute after the answer and keeps the next regular time', async () => {
    callback.mockImplementationOnce(() => retryAfter(5_000))
    await start()
    await expectNextIn(5_000 + MIN)
    expect(vi.getTimerCount()).toBe(1)
    await expectNextIn(first + DAY - Date.now())
    expect(Logger.prototype.warn).toHaveBeenCalledTimes(1)
  })

  it('backs off seven times, then waits for the regular time with a fresh budget', async () => {
    callback.mockReturnValue('retry')
    await start()
    const delays = [1, 2, 4, 8, 16, 32, 60]
    for (const minutes of delays) {
      expect(vi.getTimerCount()).toBe(1)
      await expectNextIn(minutes * MIN)
    }
    expect(vi.mocked(Logger.prototype.warn).mock.calls).toEqual(
      delays.map((minutes, i) => [`Rule nightly: retry ${i + 1} in ${minutes} min`]),
    )
    await expectNextIn(first + DAY - Date.now())
    await expectNextIn(MIN)
  })

  it('logs a rejection and waits for the regular time', async () => {
    callback.mockRejectedValueOnce(new Error('failed'))
    await start()
    expect(Logger.prototype.error).toHaveBeenCalledTimes(1)
    expect(Logger.prototype.warn).not.toHaveBeenCalled()
    await expectNextIn(first + DAY - Date.now())
  })

  it('keeps the regular timer when a slow answer leaves less than a minute', async () => {
    callback.mockImplementationOnce(() => retryAfter(first + DAY - Date.now() - 30_000))
    await start()
    await expectNextIn(first + DAY - Date.now())
    expect(Logger.prototype.warn).not.toHaveBeenCalled()
  })

  it('runs the next occurrence even while the first answer is pending', async () => {
    callback.mockImplementationOnce(() => retryAfter(first + DAY - Date.now() + 30_000))
    await start()
    await expectNextIn(first + DAY - Date.now())
    await advance(2 * MIN)
    expect(callback).toHaveBeenCalledTimes(2)
    expect(Logger.prototype.warn).not.toHaveBeenCalled()
  })

  it('keeps a replacement registered inside the callback', async () => {
    const replacement = interval(5 * MIN)
    callback.mockImplementationOnce(() => {
      scheduler.register(replacement)
      return 'retry'
    })
    await start()
    expect(vi.getTimerCount()).toBe(1)
    await expectNextIn(5 * MIN)
    expect(callback).toHaveBeenLastCalledWith(replacement)
    expect(Logger.prototype.warn).not.toHaveBeenCalled()
  })

  it('skips a retry after a clock setback and finds the next regular time from there', async () => {
    callback.mockReturnValueOnce('retry')
    await start()
    vi.setSystemTime(first - 3 * MIN)
    await expectNextIn(3 * MIN)
  })

  it('treats a retry waking past the next regular time as one fresh occurrence', async () => {
    callback.mockReturnValue('retry')
    await start()
    vi.setSystemTime(first + DAY + MIN)
    await expectNextIn(MIN)
    expect(Logger.prototype.warn).toHaveBeenNthCalledWith(2, 'Rule nightly: retry 1 in 1 min')
    await expectNextIn(MIN)
  })

  describe.each(['answer pending', 'retry waiting'])('%s', (stage) => {
    it.each(['unregister', 'replace', 'leader loss', 'destroy'])('%s cancels the retry', async (action) => {
      const pending = stage === 'answer pending'
      callback.mockImplementationOnce(() => pending ? retryAfter(30_000) : 'retry')
      await start(action === 'leader loss')
      if (pending) expect(Logger.prototype.warn).not.toHaveBeenCalled()
      else expect(Logger.prototype.warn).toHaveBeenCalledWith('Rule nightly: retry 1 in 1 min')

      await advance(15_000)
      const replacement = interval(5 * MIN)
      if (action === 'unregister') scheduler.unregister(scheduled.id)
      if (action === 'replace') scheduler.register(replacement)
      if (action === 'leader loss') expect(scheduler.leader).toBe(false)
      if (action === 'destroy') void scheduler.destroy()

      await advance(2 * MIN)
      expect(callback).toHaveBeenCalledTimes(1)
      if (pending) expect(Logger.prototype.warn).not.toHaveBeenCalledWith('Rule nightly: retry 1 in 1 min')
      expect(vi.getTimerCount()).toBe(action === 'replace' ? 1 : 0)
      if (action === 'replace') {
        await expectNextIn(3 * MIN)
        expect(callback).toHaveBeenLastCalledWith(replacement)
      }
    })
  })
})

it('an every-minute cron wins every tie with a retry', async () => {
  callback.mockReturnValue('retry')
  scheduler = new AutomationScheduler(callback)
  scheduler.register(cron('* * * * *'))
  for (let i = 0; i < 3; i++) await expectNextIn(MIN)
  expect(Logger.prototype.warn).not.toHaveBeenCalled()
})

it.each([5 * MIN, 30 * DAY])('an interval of %i ms ignores retry and stays on its grid', async (period) => {
  callback.mockReturnValue('retry')
  scheduler = new AutomationScheduler(callback)
  scheduler.register(interval(period))
  await expectNextIn(period)
  await expectNextIn(period)
  expect(Logger.prototype.warn).not.toHaveBeenCalled()
})
