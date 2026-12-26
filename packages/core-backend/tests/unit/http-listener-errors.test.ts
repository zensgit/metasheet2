import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { MetaSheetServer } from '../../src/index'

it('rejects startup with the original error but retains a listener after binding', async () => {
  const failure = Object.assign(new Error('private detail'), { code: 'EIO', stack: 'Error: private detail' })
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const httpServer = Object.assign(new EventEmitter(), {
    address: () => null,
    listen: vi.fn((_port: number, ready: () => void) => ready()),
  })
  const logger = { info: vi.fn(), error: vi.fn() }
  const server = Object.assign(Object.create(MetaSheetServer.prototype), {
    httpServer, port: 0, logger, assertStartupNotCancelled: vi.fn(),
  }) as { listenHttp(): Promise<void> }
  try {
    httpServer.listen.mockImplementationOnce(() => { httpServer.emit('error', failure) })
    await expect(server.listenHttp()).rejects.toBe(failure)
    expect(logger.error).toHaveBeenCalledWith('HTTP server error', failure)
    expect(httpServer.listenerCount('error')).toBe(0)
    log.mockClear()
    await server.listenHttp()
    httpServer.emit('error', failure)
    httpServer.emit('error', failure)
    expect(log.mock.calls).toEqual([['HTTP server failed (Error EIO)'], ['HTTP server failed (Error EIO)']])
  } finally {
    log.mockRestore()
  }
})
