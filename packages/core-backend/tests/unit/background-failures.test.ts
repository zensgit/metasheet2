import { afterEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { EventBusService } from '../../src/core/EventBusService'
import { EventBus } from '../../src/integration/events/event-bus'
import { JobScheduler, SchedulerServiceImpl } from '../../src/services/SchedulerService'

const writes = vi.hoisted(() => ({ insert: vi.fn(), update: vi.fn() }))
vi.mock('../../src/db/db', () => ({
  db: {
    insertInto: () => ({ values: () => ({ execute: writes.insert }) }),
    updateTable: () => ({ set: () => ({ where: () => ({ execute: writes.update }) }) }),
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('background failures', () => {
  it('reports a rejected replay status write after returning the replay handle', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    let rejectWrite!: (error: Error) => void
    writes.update.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectWrite = reject }))
    const service = new EventBusService()
    await expect(service.replayEvents({}, 'test')).resolves.toEqual(expect.any(String))
    const failure = Object.assign(new Error('private detail'), { name: 'WriteError', code: 'ERR_WRITE' })
    failure.stack = 'WriteError: private detail\n    at write (synthetic:1:1)\nmore detail'
    rejectWrite(failure)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Event replay failed (WriteError ERR_WRITE)\n    at write (synthetic:1:1)'))
  })

  it('calls exact and regex subscribers synchronously in order and handles both kinds of failure', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const bus = new EventBus()
    const calls: string[] = []
    for (const pattern of ['sample', /^sample$/]) {
      bus.subscribe(pattern, async () => {
        calls.push('async')
        await Promise.resolve()
        throw Object.assign(new TypeError('private detail'), { code: 'not a code' })
      })
      bus.subscribe(pattern, () => { calls.push('sync'); throw new Error('private detail') })
      bus.subscribe(pattern, () => { calls.push('last') })
    }
    bus.emit('sample')
    expect(calls).toEqual(['async', 'sync', 'last', 'async', 'sync', 'last'])
    expect(log).toHaveBeenCalledTimes(2)
    expect(log.mock.calls[0]).toEqual([expect.stringContaining('Handler error for pattern sample'), expect.any(Error)])
    expect(log.mock.calls[1]).toEqual([expect.stringContaining('Regex handler error'), expect.any(Error)])
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(4))
    for (const [message] of log.mock.calls.slice(2)) {
      expect(message).toMatch(/^Event subscriber failed \(TypeError\)(?:\n|$)/)
      expect(message).not.toContain('private detail')
    }
  })

  it.each(['cron', 'delayed'])('finishes the %s timer despite throwing and rejecting listeners', async (kind) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const scheduler = new SchedulerServiceImpl()
    const handler = vi.fn().mockRejectedValueOnce(new Error('job detail')).mockResolvedValue(undefined)
    const calls: string[] = []
    scheduler.once('running', () => { calls.push('running'); throw new RangeError('listener detail') })
    scheduler.once('failed', () => { calls.push('sync'); throw new TypeError('listener detail') })
    scheduler.once('failed', async () => { calls.push('async'); throw new SyntaxError('listener detail') })
    scheduler.onScheduleEvent('failed', () => { calls.push('last') })
    try {
      const job = kind === 'cron'
        ? await scheduler.schedule('test', '* * * * *', handler)
        : await scheduler.delay('test', 100, handler)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(handler).toHaveBeenCalledOnce()
      expect(job.isRunning).toBe(false)
      for (const name of ['RangeError', 'TypeError', 'SyntaxError']) {
        expect(log).toHaveBeenCalledWith(expect.stringContaining(`Scheduler listener failed (${name})`))
      }
      if (kind === 'cron') {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(handler).toHaveBeenCalledTimes(2)
        expect(job.isRunning).toBe(false)
      } else {
        expect(await scheduler.getJob('test')).toBeNull()
      }
      expect(calls).toEqual(['running', 'sync', 'async', 'last'])
    } finally {
      scheduler.destroy()
    }
  })

  it('reports a failure while registering a future cron job', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const scheduler = new SchedulerServiceImpl()
    vi.spyOn(JobScheduler.prototype, 'addJob').mockImplementationOnce(() => { throw new TypeError('start detail') })
    try {
      await scheduler.schedule('test', '* * * * *', vi.fn(), { startDate: new Date(Date.now() + 100) })
      await vi.advanceTimersByTimeAsync(100)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Start timer failed (TypeError)'))
    } finally {
      scheduler.destroy()
    }
  })

  it('does not remove a replacement registered by a delayed job', async () => {
    vi.useFakeTimers()
    const scheduler = new SchedulerServiceImpl()
    const replacement = vi.fn()
    try {
      await scheduler.delay('test', 10, async () => { await scheduler.delay('test', 10, replacement) })
      await vi.advanceTimersByTimeAsync(10)
      expect((await scheduler.getJob('test'))?.handler).toBe(replacement)
      await vi.advanceTimersByTimeAsync(10)
      expect(replacement).toHaveBeenCalledOnce()
      expect(await scheduler.getJob('test')).toBeNull()
    } finally {
      scheduler.destroy()
    }
  })
})
