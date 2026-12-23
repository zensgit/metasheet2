/**
 * The notice that this page is older than the server, for realtime record editing: said once per
 * page load, wherever notices are shown, however many records are refused.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, shallowRef, type App } from 'vue'

type Handler = (...args: any[]) => void
interface FakeSocket {
  emit: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  connect: ReturnType<typeof vi.fn>
  active: boolean
  connected: boolean
  on(event: string, handler: Handler): FakeSocket
  fire(event: string, ...args: unknown[]): void
}
const sockets: FakeSocket[] = []

vi.mock('socket.io-client', () => ({
  io: () => {
    const handlers = new Map<string, Handler[]>()
    const socket: FakeSocket = {
      emit: vi.fn(),
      disconnect: vi.fn(),
      connect: vi.fn(),
      active: false,
      connected: false,
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
        return socket
      },
      fire(event, ...args) {
        for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
      },
    }
    sockets.push(socket)
    return socket
  },
}))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getToken: vi.fn(() => 'jwt-token'), getCurrentUserId: vi.fn().mockResolvedValue('user_self') }),
}))

import { useYjsDocument } from '../src/multitable/composables/useYjsDocument'
import {
  onYjsClientOutdated,
  reportYjsClientOutdated,
  resetYjsClientOutdatedNoticeForTests,
} from '../src/multitable/utils/yjsClientOutdatedNotice'

const apps: App<Element>[] = []
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}
async function openRecord(recordId: string) {
  const recordRef = shallowRef<string | null>(recordId)
  let api: ReturnType<typeof useYjsDocument> | null = null
  const app = createApp(defineComponent({
    setup() {
      api = useYjsDocument(recordRef as never)
      return () => h('div')
    },
  }))
  apps.push(app)
  app.mount(document.createElement('div'))
  await flush()
  return api as unknown as ReturnType<typeof useYjsDocument>
}
const outdated = (recordId: string) => ({ recordId, code: 'CLIENT_OUTDATED', message: 'This page was loaded before an update; refresh it' })

beforeEach(() => {
  sockets.length = 0
  resetYjsClientOutdatedNoticeForTests()
})
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
})

describe('the notice of an outdated page', () => {
  it('reaches whoever listens, once per page load', () => {
    const shown = vi.fn()
    onYjsClientOutdated(shown)
    reportYjsClientOutdated()
    reportYjsClientOutdated()
    reportYjsClientOutdated()
    expect(shown).toHaveBeenCalledTimes(1)
  })

  it('a report that comes while nobody listens is kept for the first listener, and for that one alone', () => {
    reportYjsClientOutdated()
    const first = vi.fn()
    const second = vi.fn()
    onYjsClientOutdated(first)
    onYjsClientOutdated(second)
    reportYjsClientOutdated()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it('a listener that has ended its subscription is not told', () => {
    const shown = vi.fn()
    const end = onYjsClientOutdated(shown)
    end()
    reportYjsClientOutdated()
    expect(shown).not.toHaveBeenCalled()
    // The report is kept: the next listener is told.
    const next = vi.fn()
    onYjsClientOutdated(next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('nothing is said when nothing was reported', () => {
    const shown = vi.fn()
    onYjsClientOutdated(shown)
    expect(shown).not.toHaveBeenCalled()
  })
})

describe('record editing: a subscription refused because the page is outdated', () => {
  it('is said once, however many records are refused afterwards; any other refusal says nothing', async () => {
    const shown = vi.fn()
    onYjsClientOutdated(shown)
    const first = await openRecord('rec_1')
    sockets[0].fire('connect')
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'UNAVAILABLE', message: 'Record document unavailable' })
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'HELD_ELSEWHERE', message: 'Record document is being edited on another instance' })
    expect(shown).not.toHaveBeenCalled()
    sockets[0].fire('yjs:error', outdated('rec_1'))
    expect(shown).toHaveBeenCalledTimes(1)
    expect(first.refreshNeeded.value).toBe(true)

    const second = await openRecord('rec_2')
    sockets[sockets.length - 1].fire('connect')
    sockets[sockets.length - 1].fire('yjs:error', outdated('rec_2'))
    expect(second.refreshNeeded.value).toBe(true)
    expect(shown).toHaveBeenCalledTimes(1)
  })
})

describe('MultitableWorkbench.vue (text pin: the workbench is not mounted here)', () => {
  const source = readFileSync(path.resolve(__dirname, '../src/multitable/views/MultitableWorkbench.vue'), 'utf8').replace(/\r\n/g, '\n')

  it('listens while it is mounted and shows the notice through the toast it shows its errors with', () => {
    expect(source).toContain("import { onYjsClientOutdated } from '../utils/yjsClientOutdatedNotice'")
    const mounted = source.indexOf('onMounted(async () => {\n  removeWorkbenchUndo = installWorkbenchUndo(')
    const subscribed = source.indexOf("removeYjsClientOutdatedNotice = onYjsClientOutdated(() => showError(metaCoreLabel('yjs.clientOutdated', isZh.value)))")
    const unmounted = source.indexOf('onBeforeUnmount(() => {\n  removeWorkbenchUndo?.()')
    const ended = source.indexOf('  removeYjsClientOutdatedNotice?.()\n  removeYjsClientOutdatedNotice = null\n')
    expect(mounted).toBeGreaterThan(0)
    expect(subscribed).toBeGreaterThan(mounted)
    expect(unmounted).toBeGreaterThan(subscribed)
    expect(ended).toBeGreaterThan(unmounted)
    expect(source.split('onYjsClientOutdated(')).toHaveLength(2)
  })
})
