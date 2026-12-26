import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Server, type Socket } from 'socket.io'
import { afterEach, expect, it, vi } from 'vitest'
import type { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { YjsWebSocketAdapter } from '../../src/collab/yjs-websocket-adapter'
import { Logger } from '../../src/core/logger'
import { EventBus } from '../../src/integration/events/event-bus'
import { CollabService, type ConstrainedPluginSocket } from '../../src/services/CollabService'

const servers: Server[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) await server.close()
})

function fakeSocket() {
  const inbound = new EventEmitter()
  const send = vi.fn()
  const leave = vi.fn()
  const socket = {
    id: 'test', connected: true, data: {}, handshake: { auth: { token: 'synthetic' } },
    on: inbound.on.bind(inbound), once: inbound.once.bind(inbound), emit: send, leave,
  } as unknown as Socket
  return { socket, send, leave, inbound }
}

function yjsSocket() {
  const io = new Server(createServer())
  servers.push(io)
  const namespace = io.of('/yjs')
  const middleware = vi.spyOn(namespace, 'use')
  const adapter = new YjsWebSocketAdapter({} as YjsSyncService)
  adapter.setAuthChecker(async () => ({ canRead: true, canWrite: true }))
  adapter.register(io)
  const client = fakeSocket()
  return { ...client, adapter, handshake: middleware.mock.calls[0][0], connect: () => namespace.listeners('connection')[0](client.socket) }
}

it('drops missing and wrongly typed Yjs payloads before authorization, decoding, or room changes', async () => {
  const { connect, inbound, send, leave } = yjsSocket()
  connect()
  for (const event of ['yjs:subscribe', 'yjs:message', 'yjs:update', 'yjs:presence', 'yjs:unsubscribe']) {
    const handle = inbound.listeners(event)[0]
    for (const payload of [undefined, null, false, {}, { recordId: 1, data: [0] }]) await handle(payload)
  }
  for (const event of ['yjs:message', 'yjs:update']) {
    for (const data of [1, 'bad', {}, [], [null], ['1'], [-1], [256], [1.5]]) {
      await inbound.listeners(event)[0]({ recordId: 'test', data })
    }
  }
  await inbound.listeners('yjs:presence')[0]({ recordId: 'test', fieldId: {} })
  expect(send).not.toHaveBeenCalled()
  expect(leave).not.toHaveBeenCalled()
  inbound.emit('yjs:unsubscribe', { recordId: 'test' })
  expect(leave).toHaveBeenCalledWith('yjs:test')
})

it('settles a rejected handshake once with a retryable refusal', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const { adapter, socket, handshake } = yjsSocket()
  adapter.setTokenVerifier(async () => { throw new TypeError('private detail') })
  const next = vi.fn()
  await handshake(socket, next)
  expect(next).toHaveBeenCalledTimes(1)
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ data: { code: 'REALTIME_UNAVAILABLE', retry: true } }))
  expect(log.mock.calls).toEqual([['Yjs handshake failed errorClass=TypeError']])
})

it('handles rejected Yjs work and rejected room operations without exposing details', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const { connect, inbound, send, leave } = yjsSocket()
  connect()
  send.mockImplementation(() => { throw new TypeError('private detail') })
  await inbound.listeners('yjs:presence')[0]({ recordId: 'test' })
  leave.mockRejectedValue(new Error('room detail'))
  inbound.emit('yjs:unsubscribe', { recordId: 'test' })
  await Promise.resolve()
  expect(log.mock.calls).toEqual([['Yjs handler failed errorClass=TypeError'], ['Socket operation failed errorClass=Error']])
})

it('observes rejected ordinary joins and plugin connection callbacks', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const service = new CollabService({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }, new EventBus())
  service.setTokenVerifier(async () => null)
  service.initialize(createServer())
  const io = service.getIO()!
  servers.push(io)
  service.onConnection(async () => { throw new TypeError('plugin detail') })
  const { socket, inbound } = fakeSocket()
  vi.spyOn(service as unknown as { handleJoinSheet(): Promise<void> }, 'handleJoinSheet').mockRejectedValue(new Error('join detail'))
  for (const listener of io.of('/').listeners('connection')) listener(socket)
  inbound.emit('join-sheet', 'test')
  await Promise.resolve()
  expect(log.mock.calls).toEqual([['Socket operation failed errorClass=TypeError'], ['Socket operation failed errorClass=Error']])
})

it('observes a rejected plugin listener after checking its connection identity', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const service = new CollabService({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }, new EventBus())
  const { socket, inbound } = fakeSocket()
  socket.data.trustedUserId = 'test'
  const bridge = service as unknown as {
    constrainedPluginSocket(socket: Socket, binding: { userId: string }): ConstrainedPluginSocket
  }
  const plugin = bridge.constrainedPluginSocket(socket, { userId: 'test' })
  plugin.on('sample', async () => { throw new TypeError('private detail') })
  inbound.emit('sample')
  await vi.waitFor(() => expect(log.mock.calls).toEqual([['WebSocket handler failed errorClass=TypeError']]))
})
