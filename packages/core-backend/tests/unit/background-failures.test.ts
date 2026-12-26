import { afterEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { EventBusService } from '../../src/core/EventBusService'
import { EventBus } from '../../src/integration/events/event-bus'
import { SchedulerServiceImpl } from '../../src/services/SchedulerService'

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
    rejectWrite(new TypeError('private detail'))
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Event replay failed errorClass=TypeError'))
  })

  it('calls exact and regex subscribers synchronously in order and handles both kinds of failure', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const bus = new EventBus()
    const calls: string[] = []
    for (const pattern of ['sample', /^sample$/]) {
      bus.subscribe(pattern, async () => {
        calls.push('async')
        await Promise.resolve()
        throw new TypeError('private detail')
      })
      bus.subscribe(pattern, () => { calls.push('sync'); throw new Error('private detail') })
      bus.subscribe(pattern, () => { calls.push('last') })
    }
    bus.emit('sample')
    expect(calls).toEqual(['async', 'sync', 'last', 'async', 'sync', 'last'])
    expect(log).toHaveBeenCalledTimes(2)
    await Promise.resolve()
    await Promise.resolve()
    expect(log.mock.calls).toEqual([
      ['Event subscriber failed errorClass=Error'], ['Event subscriber failed errorClass=Error'],
      ['Event subscriber failed errorClass=TypeError'], ['Event subscriber failed errorClass=TypeError'],
    ])
  })

  it.each(['cron', 'delayed'])('contains a throwing failure listener on the %s timer', async (kind) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const scheduler = new SchedulerServiceImpl()
    const handler = vi.fn().mockRejectedValueOnce(new Error('job detail')).mockResolvedValue(undefined)
    scheduler.once('failed', () => { throw new TypeError('listener detail') })
    try {
      if (kind === 'cron') await scheduler.schedule('test', '* * * * *', handler)
      else await scheduler.delay('test', 100, handler)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(log.mock.calls).toEqual([[kind === 'cron' ? 'Cron timer failed errorClass=TypeError' : 'Delayed timer failed errorClass=TypeError']])
      if (kind === 'cron') {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(handler).toHaveBeenCalledTimes(2)
      } else {
        expect(await scheduler.getJob('test')).toBeNull()
      }
    } finally {
      scheduler.destroy()
    }
  })
})
