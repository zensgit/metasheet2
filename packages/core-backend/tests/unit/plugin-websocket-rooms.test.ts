import { afterEach, describe, expect, it, vi } from 'vitest'
import { MetaSheetServer } from '../../src/index'
import { ICollabService, ICoreAPI } from '../../src/di/identifiers'
import { resetTaskCountsBroadcasterForTests, taskCountsSignal } from '../../src/services/task-counts-realtime'
import type { Injector } from '@wendellhu/redi'
import type { CoreAPI } from '../../src/types/plugin'

const strict = vi.hoisted(() => ({ on: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

function plugin() {
  const collab = { join: vi.fn().mockResolvedValue(undefined), sendTo: vi.fn(), broadcastTo: vi.fn() }
  const warn = vi.fn()
  const server = Object.assign(Object.create(MetaSheetServer.prototype), {
    injector: { get: () => collab },
    logger: { warn },
  }) as { createCoreAPI(): CoreAPI }
  return { api: server.createCoreAPI().websocket, collab, warn }
}

afterEach(() => { strict.on = true })

describe('plugin websocket room names', () => {
  it('delivers the task invalidation through the internal user room', () => {
    const server = new MetaSheetServer({ port: 0, pluginDirs: [], manageProcessSignals: false })
    const { injector } = server as unknown as { injector: Injector }
    const internal = vi.spyOn(injector.get(ICollabService), 'broadcastTo').mockImplementation(() => {})
    const pluginSend = vi.spyOn(injector.get(ICoreAPI).websocket, 'broadcastTo')
    try {
      const signal = taskCountsSignal().forOrganization('other')
      signal.note({ before: [], after: ['assignee'] })
      signal.publish()
      expect(internal).toHaveBeenCalledWith('auth-user:assignee', 'tasks:counts-updated', {}, 'other')
      expect(pluginSend).not.toHaveBeenCalled()
    } finally {
      resetTaskCountsBroadcasterForTests()
      internal.mockRestore()
      pluginSend.mockRestore()
    }
  })

  it.each(['auth-user:private', 'private', 'xgantt:private', 'gantt', 'gantt:', 'comments-inbox:private'])(
    'refuses %s before forwarding and records no room value', async room => {
      const { api, collab, warn } = plugin()
      const message = 'Plugin WebSocket room is not registered'
      expect.soft(() => api.sendTo(room, 'update', {})).toThrow(message)
      expect.soft(() => api.broadcastTo(room, 'update', {})).toThrow(message)
      await expect.soft(api.join(room, { socketId: 'private' })).rejects.toThrow(message)
      for (const method of Object.values(collab)) expect(method).not.toHaveBeenCalled()
      expect(warn.mock.calls).toEqual([[message], [message], [message]])
    },
  )

  it.each([[true, 'gantt:view'], [false, 'any-room']] as const)(
    'forwards %s mode room %s unchanged', async (on, room) => {
      strict.on = on
      const { api, collab, warn } = plugin()
      api.sendTo(room, 'update', {})
      api.broadcastTo(room, 'update', {})
      await api.join(room, { userId: 'u' })
      expect(collab.sendTo).toHaveBeenCalledWith(room, 'update', {})
      expect(collab.broadcastTo).toHaveBeenCalledWith(room, 'update', {})
      expect(collab.join).toHaveBeenCalledWith(room, { userId: 'u' })
      expect(warn).not.toHaveBeenCalled()
    },
  )
})
