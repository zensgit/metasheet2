import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Server, type Socket } from 'socket.io'
import ts from 'typescript'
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
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Yjs handshake failed (TypeError)'))
})

it('contains a rejected Yjs presence handler without exposing details', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const { connect, inbound, send } = yjsSocket()
  connect()
  send.mockImplementation(() => { throw new TypeError('private detail') })
  await inbound.listeners('yjs:presence')[0]({ recordId: 'test' })
  expect(send).toHaveBeenCalledOnce()
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Yjs handler failed (TypeError)'))
  expect(log.mock.calls[0][0]).not.toContain('private detail')
})

it.each(['baseline', 'protected'])('contains plugin and sheet handler failures in %s mode', async (mode) => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const service = new CollabService(logger, new EventBus())
  service.setTokenVerifier(async () => null)
  service.initialize(createServer())
  const io = service.getIO()!
  servers.push(io)
  if (mode === 'protected') {
    Object.assign(service, {
      protection: { mode: () => mode, decision: () => ({ ordinaryHandshake: 'revalidate' }) },
      connections: { register: vi.fn(), admit: async () => ({ userId: 'test' }) },
    })
  }
  const failure = new Error('sync detail')
  service.onConnection(() => { throw failure })
  service.onConnection(async () => { throw new TypeError('plugin detail') })
  const { socket, inbound } = fakeSocket()
  vi.spyOn(service as unknown as { handleJoinSheet(): Promise<void> }, 'handleJoinSheet').mockRejectedValue(new Error('join detail'))
  for (const listener of io.of('/').listeners('connection')) listener(socket)
  inbound.emit('join-sheet', 'test')
  await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2))
  expect(logger.warn).toHaveBeenCalledWith('Plugin connection handler failed', failure)
  expect(logger.warn).not.toHaveBeenCalledWith('Plugin connection handler failed', expect.any(TypeError))
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Socket operation failed (TypeError)'))
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Socket operation failed (Error)'))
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
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('WebSocket handler failed (TypeError)')))
})

it('ignores malformed Gantt requests and contains a failed initial query', async () => {
  // The source checkout omits the plugin's route and event modules. Neither participates in socket registration.
  const source = readFileSync(new URL('../../../../plugins/plugin-view-gantt/src/index.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const pluginModule = {} as { default: new () => { registerWebSocketEvents(): void } }
  new Function('exports', 'require', outputText)(pluginModule, () => ({}))
  const { socket, inbound, send, leave } = fakeSocket()
  const join = vi.fn()
  socket.join = join
  const updateTask = vi.fn()
  const getGanttData = vi.fn().mockRejectedValue(Object.assign(new TypeError('query detail'), { code: 'ERR_QUERY' }))
  const logger = { info: vi.fn(), error: vi.fn() }
  const onConnection = (connect: (client: Socket) => void) => connect(socket)
  const plugin = Object.assign(new pluginModule.default(), {
    context: { api: { websocket: { onConnection } }, logger }, getGanttData, updateTask,
  })
  plugin.registerWebSocketEvents()
  for (const event of ['gantt:subscribe', 'gantt:unsubscribe', 'gantt:task:update']) {
    for (const payload of [undefined, null, {}, { viewId: {} }, { viewId: ' ' }]) await inbound.listeners(event)[0](payload)
  }
  const update = inbound.listeners('gantt:task:update')[0]
  await update({ viewId: 'test', taskId: 1, updates: {} })
  await update({ viewId: 'test', taskId: 'task', updates: [] })
  expect(updateTask).not.toHaveBeenCalled()
  expect(leave).not.toHaveBeenCalled()
  expect(join).not.toHaveBeenCalled()
  expect(getGanttData).not.toHaveBeenCalled()
  await inbound.listeners('gantt:subscribe')[0]({ viewId: 'test' })
  expect(getGanttData).toHaveBeenCalledWith('test')
  expect(logger.error.mock.calls).toEqual([['Gantt subscribe failed (TypeError ERR_QUERY)']])
  expect(logger.error.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0])
  expect(send.mock.calls).toEqual([['gantt:error', { error: 'Failed to load Gantt data' }]])
})
