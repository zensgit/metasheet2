import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { MetaSheetServer } from '../../src/index'

it('rejects startup with the original error but retains a listener after binding', async () => {
  const failure = new TypeError('private detail')
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const httpServer = Object.assign(new EventEmitter(), {
    address: () => null,
    listen: vi.fn((_port: number, ready: () => void) => ready()),
  })
  const server = Object.assign(Object.create(MetaSheetServer.prototype), {
    httpServer, port: 0, logger: { info: vi.fn(), error: vi.fn() }, assertStartupNotCancelled: vi.fn(),
  }) as { listenHttp(): Promise<void> }
  try {
    httpServer.listen.mockImplementationOnce(() => { httpServer.emit('error', failure) })
    await expect(server.listenHttp()).rejects.toBe(failure)
    expect(httpServer.listenerCount('error')).toBe(0)
    log.mockClear()
    await server.listenHttp()
    httpServer.emit('error', failure)
    httpServer.emit('error', failure)
    expect(log.mock.calls).toEqual([['HTTP server failed errorClass=TypeError'], ['HTTP server failed errorClass=TypeError']])
  } finally {
    log.mockRestore()
  }
})
