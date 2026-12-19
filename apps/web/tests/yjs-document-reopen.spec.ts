/**
 * Record editing after a refusal by the realtime server.
 *
 * A handshake that is refused for now is tried again on the same connection, with capped backoff
 * and a bound on attempts, and the document is kept. An open connection that the server closes for
 * now reopens the record from scratch (new connection, new document). A final refusal does
 * neither; a caller that closes the record cancels whatever is waiting.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, shallowRef, type App } from 'vue'

type Handler = (...args: any[]) => void

interface FakeSocket {
  active: boolean
  connected: boolean
  emit: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  /** Called when the page tries the same connection again; the test then fires what the server answers. */
  connect: ReturnType<typeof vi.fn>
  on(event: string, handler: Handler): FakeSocket
  off(): void
  fire(event: string, ...args: unknown[]): void
}

const sockets: FakeSocket[] = []

vi.mock('socket.io-client', () => ({
  io: () => {
    const handlers = new Map<string, Handler[]>()
    const socket: FakeSocket = {
      active: false,
      connected: false,
      emit: vi.fn(),
      disconnect: vi.fn(),
      connect: vi.fn(),
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
        return socket
      },
      off() { handlers.clear() },
      fire(event, ...args) {
        if (event === 'connect') socket.connected = true
        if (event === 'disconnect') socket.connected = false
        for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
      },
    }
    sockets.push(socket)
    return socket
  },
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: vi.fn(() => 'jwt-token'),
    getCurrentUserId: vi.fn().mockResolvedValue('user_self'),
  }),
}))

import { onYjsInvalidChange } from '../src/multitable/utils/yjsInvalidChangeNotice'
import { useLocale } from '../src/composables/useLocale'
import { useYjsDocument } from '../src/multitable/composables/useYjsDocument'
import { metaCoreLabel } from '../src/multitable/utils/meta-core-labels'
import { onYjsRecordLocked, reportYjsRecordLocked, resetYjsRecordLockedNoticeForTests } from '../src/multitable/utils/yjsRecordLockedNotice'

const TRANSIENT = { code: 'REALTIME_UNAVAILABLE', retry: true }
const FINAL = { code: 'SESSION_NOT_CURRENT', retry: false }
const SERVER_CLOSE = 'io server disconnect'
const LONG = 31_000
const refusal = (data?: unknown) => Object.assign(new Error('refused'), data === undefined ? {} : { data })

let app: App<Element> | null = null

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
  await vi.advanceTimersByTimeAsync(0)
}

async function openRecord(recordId = 'rec_1', onInvalidChange?: () => void, hasInvalidInput?: () => boolean) {
  const recordRef = shallowRef<string | null>(recordId)
  let api: ReturnType<typeof useYjsDocument> | null = null
  app = createApp(defineComponent({
    setup() {
      api = useYjsDocument(recordRef as never, { onInvalidChange, hasInvalidInput })
      return () => h('div')
    },
  }))
  app.mount(document.createElement('div'))
  await flush()
  return { api: api as unknown as ReturnType<typeof useYjsDocument>, recordRef }
}

/** A first sync message of the server: an empty first step. */
const serverSyncStep1 = { recordId: 'rec_1', data: [0, 0, 1, 0] }

beforeEach(() => {
  vi.useFakeTimers()
  sockets.length = 0
})

afterEach(() => {
  app?.unmount()
  app = null
  vi.useRealTimers()
})

describe('record editing: a handshake the server refuses', () => {
  it('marked transient: the same connection is tried again after the backoff, the document is kept, and no error is shown', async () => {
    const { api } = await openRecord()
    expect(sockets).toHaveLength(1)
    const firstDocument = api.doc.value
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    // Nothing is dropped and nothing is closed: what was typed into the document is still there.
    expect(api.doc.value).toBe(firstDocument)
    expect(sockets[0].disconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    expect(sockets[0].connect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets[0].connect).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(1)
    expect(api.doc.value).toBe(firstDocument)
    expect(api.error.value).toBeNull()
    sockets[0].fire('connect')
    expect(sockets[0].emit).toHaveBeenCalledWith('yjs:subscribe', { recordId: 'rec_1', protocol: 1, generation: null })
    expect(api.connected.value).toBe(true)
  })

  it('marked final, or not marked at all: nothing is reopened', async () => {
    for (const error of [refusal(FINAL), refusal(), new Error('UNAUTHENTICATED: invalid token')]) {
      sockets.length = 0
      const { api } = await openRecord()
      sockets[0].fire('connect_error', error)
      await vi.advanceTimersByTimeAsync(LONG * 4)
      await flush()
      expect(sockets).toHaveLength(1)
      expect(api.doc.value).not.toBeNull()
      app?.unmount()
      app = null
    }
  })

  it('still being retried by the transport library: nothing is done here', async () => {
    await openRecord()
    sockets[0].active = true
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].disconnect).not.toHaveBeenCalled()
  })
})

describe('record editing: the server closes an open connection', () => {
  it('as transient: the record is reopened; as final: it is not', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:message', serverSyncStep1)
    expect(api.synced.value).toBe(true)
    sockets[0].fire('realtime:session-ended', TRANSIENT)
    sockets[0].fire('disconnect', SERVER_CLOSE)
    expect(api.connected.value).toBe(false)
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)

    sockets[1].fire('connect')
    sockets[1].fire('realtime:session-ended', FINAL)
    sockets[1].fire('disconnect', SERVER_CLOSE)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(2)
    expect(api.connected.value).toBe(false)
  })

  it('a network failure is left to the transport library', async () => {
    await openRecord()
    sockets[0].fire('connect')
    for (const reason of ['transport close', 'transport error', 'ping timeout']) sockets[0].fire('disconnect', reason)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].disconnect).not.toHaveBeenCalled()
  })
})

describe('record editing: a reopen that is waiting', () => {
  it('is cancelled when the caller closes the record', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    api.disconnect()
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).not.toHaveBeenCalled()
    expect(api.doc.value).toBeNull()
  })

  it('is cancelled when the component goes away', async () => {
    await openRecord()
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    app?.unmount()
    app = null
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).not.toHaveBeenCalled()
  })

  it('does not reopen the old record after another record was opened', async () => {
    const { recordRef } = await openRecord('rec_1')
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    recordRef.value = 'rec_2'
    await flush()
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(2)
    // The connection of the old record is not tried again either.
    expect(sockets[0].connect).not.toHaveBeenCalled()
    sockets[1].fire('connect')
    expect(sockets[1].emit).toHaveBeenCalledWith('yjs:subscribe', { recordId: 'rec_2', protocol: 1, generation: null })
  })
})

describe('record editing: transient refusals in a row', () => {
  it('are retried a bounded number of times on the same connection, then an error is shown, the document is dropped and nothing more is tried', async () => {
    const { api } = await openRecord()
    const kept = api.doc.value
    for (let round = 0; round < 12; round += 1) {
      const before = sockets[0].connect.mock.calls.length
      sockets[0].fire('connect_error', refusal(TRANSIENT))
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()
      if (sockets[0].connect.mock.calls.length === before) break
      expect(api.doc.value).toBe(kept)
    }
    expect(sockets[0].connect).toHaveBeenCalledTimes(6)
    expect(api.error.value).toBe('UNAVAILABLE: realtime unavailable')
    expect(api.doc.value).toBeNull()
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).toHaveBeenCalledTimes(6)
  })

  it('a record that synced in between starts the count over', async () => {
    const { api } = await openRecord()
    for (let round = 0; round < 5; round += 1) {
      sockets[0].fire('connect_error', refusal(TRANSIENT))
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()
    }
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).toHaveBeenCalledTimes(5)
    sockets[0].fire('connect')
    sockets[0].fire('yjs:message', serverSyncStep1)
    expect(api.synced.value).toBe(true)
    let reopened = 0
    for (let round = 0; round < 12; round += 1) {
      const before = sockets.length
      const last = sockets[sockets.length - 1]
      last.fire('realtime:session-ended', TRANSIENT)
      last.fire('disconnect', SERVER_CLOSE)
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()
      if (sockets.length > before) reopened += 1
      else break
    }
    expect(reopened).toBe(6)
  })
})

describe('record editing: the protocol version and the generation of the document', () => {
  const subscriptions = (socket: FakeSocket) => socket.emit.mock.calls.filter(([event]) => event === 'yjs:subscribe').map(([, payload]) => payload)

  it('every subscription names the protocol version; the first one says that nothing of the document is held', async () => {
    await openRecord()
    sockets[0].fire('connect')
    expect(subscriptions(sockets[0])).toEqual([{ recordId: 'rec_1', protocol: 1, generation: null }])
  })

  it('the generation the server names when it takes the subscription goes with the document: a later subscription of the same document names it', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    const document = api.doc.value
    // The transport reconnects by itself: the same connection object, the same document.
    sockets[0].fire('disconnect', 'transport close')
    sockets[0].fire('connect')
    expect(api.doc.value).toBe(document)
    expect(subscriptions(sockets[0])).toEqual([
      { recordId: 'rec_1', protocol: 1, generation: null },
      { recordId: 'rec_1', protocol: 1, generation: 'g-1' },
    ])
  })

  it.each([
    ['of another record', { recordId: 'rec_other', generation: 'g-other' }],
    ['without a generation', { recordId: 'rec_1' }],
    ['with an empty generation', { recordId: 'rec_1', generation: '' }],
    ['with a generation that is not text', { recordId: 'rec_1', generation: 7 }],
    ['that is not an object', 'g-1'],
  ])('an answer %s names no generation for this document', async (_label, payload) => {
    await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', payload)
    sockets[0].fire('disconnect', 'transport close')
    sockets[0].fire('connect')
    expect(subscriptions(sockets[0])[1]).toEqual({ recordId: 'rec_1', protocol: 1, generation: null })
  })
})

describe('record editing: what the server says about the copy this page holds', () => {
  const subscriptions = (socket: FakeSocket) => socket.emit.mock.calls.filter(([event]) => event === 'yjs:subscribe').map(([, payload]) => payload)

  it('`reopen`: the copy is dropped and the record is opened again with a new connection and a new document that names no generation; no error is shown', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    sockets[0].fire('yjs:message', serverSyncStep1)
    const first = api.doc.value
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'reopen' })
    expect(api.doc.value).toBeNull()
    expect(sockets[0].disconnect).toHaveBeenCalledTimes(1)
    expect(api.error.value).toBeNull()
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    expect(api.doc.value).not.toBeNull()
    expect(api.doc.value).not.toBe(first)
    sockets[1].fire('connect')
    // The generation belonged to the document that was dropped.
    expect(subscriptions(sockets[1])).toEqual([{ recordId: 'rec_1', protocol: 1, generation: null }])
    expect(api.error.value).toBeNull()
  })

  it('`reopen` again and again is followed a bounded number of times, then an error is shown', async () => {
    const { api } = await openRecord()
    let reopened = 0
    for (let round = 0; round < 12; round += 1) {
      const before = sockets.length
      const last = sockets[sockets.length - 1]
      last.fire('connect')
      last.fire('yjs:invalidated', { recordId: 'rec_1', reason: 'reopen' })
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()
      if (sockets.length > before) reopened += 1
      else break
    }
    expect(reopened).toBe(6)
    expect(api.error.value).toBe('UNAVAILABLE: realtime unavailable')
    expect(api.doc.value).toBeNull()
  })

  it.each([
    ['`refused`', { reason: 'refused' }],
    ['a reason this page does not know', { reason: 'something-new' }],
    ['no reason', {}],
  ])('%s: the copy is dropped, an error is shown, and the record is not opened again by itself', async (_label, extra) => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:message', serverSyncStep1)
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', ...extra })
    expect(api.doc.value).toBeNull()
    expect(api.error.value).toBe('INVALIDATED: document invalidated by REST write')
    expect(sockets[0].disconnect).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).not.toHaveBeenCalled()
    expect(api.doc.value).toBeNull()
  })

  it('a notice about another record changes nothing', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    const document = api.doc.value
    for (const reason of ['reopen', 'refused']) sockets[0].fire('yjs:invalidated', { recordId: 'rec_other', reason })
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(api.doc.value).toBe(document)
    expect(sockets).toHaveLength(1)
    expect(api.error.value).toBeNull()
  })

  it('held by another instance: nothing is shown, and the record is opened again after the backoff', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'HELD_ELSEWHERE', message: 'Record document is being edited on another instance' })
    expect(api.error.value).toBeNull()
    expect(api.refreshNeeded.value).toBe(false)
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    sockets[1].fire('connect')
    expect(subscriptions(sockets[1])).toEqual([{ recordId: 'rec_1', protocol: 1, generation: null }])
  })

  it('an outdated page: the page is told to refresh, an error is shown, and nothing is opened again', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    expect(api.refreshNeeded.value).toBe(false)
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'CLIENT_OUTDATED', message: 'This page was loaded before an update; refresh it' })
    expect(api.refreshNeeded.value).toBe(true)
    expect(api.error.value).toMatch(/^CLIENT_OUTDATED: /)
    expect(api.doc.value).toBeNull()
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).not.toHaveBeenCalled()
  })

  it('any other error is shown as it is and changes nothing else', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    const document = api.doc.value
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'UNAVAILABLE', message: 'Record document unavailable' })
    expect(api.error.value).toBe('UNAVAILABLE: Record document unavailable')
    expect(api.refreshNeeded.value).toBe(false)
    expect(api.doc.value).toBe(document)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
  })

  it('realtime editing is not offered for the record: the error is set, which is what sends the cells back to ordinary editing; nothing is opened again and the page is not told to refresh', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:error', { recordId: 'rec_1', code: 'NOT_OFFERED', message: 'Realtime editing is not offered for this record' })
    expect(api.error.value).toBe('NOT_OFFERED: Realtime editing is not offered for this record')
    expect(api.refreshNeeded.value).toBe(false)
    expect(api.synced.value).toBe(false)
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].connect).not.toHaveBeenCalled()
  })
})

describe('record editing: a record that is locked for this user', () => {
  const sentChanges = (socket: FakeSocket) => socket.emit.mock.calls.filter(([event]) => event === 'yjs:update')
  const subscriptions = (socket: FakeSocket) => socket.emit.mock.calls.filter(([event]) => event === 'yjs:subscribe')
  let heard = 0
  let stopHearing: (() => void) | null = null
  beforeEach(() => {
    resetYjsRecordLockedNoticeForTests()
    heard = 0
    stopHearing = onYjsRecordLocked(() => { heard += 1 })
  })
  afterEach(() => {
    stopHearing?.()
    stopHearing = null
  })
  function typeLocally(api: ReturnType<typeof useYjsDocument>, key: string): void {
    api.doc.value!.getMap('fields').set(key, 'typed')
  }

  it('`locked`: the record becomes read-only, the user is told once with a text of its own, the copy is dropped, and the record is opened again exactly once; no error is shown', async () => {
    const { api } = await openRecord()
    sockets[0].connected = true
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })
    sockets[0].fire('yjs:message', serverSyncStep1)
    expect(api.readOnly.value).toBe(false)
    typeLocally(api, 'f1')
    expect(sentChanges(sockets[0])).toHaveLength(1)
    const first = api.doc.value

    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'locked' })

    expect(api.readOnly.value).toBe(true)
    expect(heard).toBe(1)
    expect(api.doc.value).toBeNull()
    expect(api.error.value).toBeNull()
    expect(api.refreshNeeded.value).toBe(false)
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    expect(api.doc.value).not.toBeNull()
    expect(api.doc.value).not.toBe(first)
    sockets[1].fire('connect')
    expect(subscriptions(sockets[1])).toHaveLength(1)
    // The text of the notice is the one for a locked record, in both languages, and not the one of another notice.
    expect(metaCoreLabel('yjs.recordLocked', false)).toMatch(/locked/i)
    expect(metaCoreLabel('yjs.recordLocked', true)).toContain('锁定')
    expect(metaCoreLabel('yjs.recordLocked', false)).not.toBe(metaCoreLabel('yjs.clientOutdated', false))
  })

  it('opened again while the record is still locked: it is read-only, nothing this page changes is sent, so no further refusal follows and nothing is opened a second time', async () => {
    const { api } = await openRecord()
    sockets[0].connected = true
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'locked' })
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    sockets[1].connected = true
    sockets[1].fire('connect')
    sockets[1].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: true })
    sockets[1].fire('yjs:message', serverSyncStep1)
    expect(api.readOnly.value).toBe(true)
    typeLocally(api, 'f1')
    typeLocally(api, 'f2')
    expect(sentChanges(sockets[1])).toEqual([])
    await vi.advanceTimersByTimeAsync(LONG * 4)
    await flush()
    expect(sockets).toHaveLength(2)
    expect(sockets[1].disconnect).not.toHaveBeenCalled()
    expect(api.error.value).toBeNull()
    expect(heard).toBe(1)
  })

  it('a second `locked` after the record was opened again does not open it a third time: the copy is dropped, an error with the text for a locked record is set, and the user is told again', async () => {
    const { api } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'locked' })
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    sockets[1].fire('connect')
    sockets[1].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })

    sockets[1].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'locked' })

    expect(api.readOnly.value).toBe(true)
    expect(api.doc.value).toBeNull()
    expect(api.error.value).toBe(`LOCKED: ${metaCoreLabel('yjs.recordLocked', false)}`)
    expect(heard).toBe(2)
    await vi.advanceTimersByTimeAsync(LONG * 8)
    await flush()
    expect(sockets).toHaveLength(2)
  })

  it('the server says at the subscription that the record is read-only: nothing this page changes is sent; when it says it is not, changes are sent; a server that does not say leaves it as it was', async () => {
    const { api } = await openRecord()
    sockets[0].connected = true
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    expect(api.readOnly.value).toBe(false)
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: true })
    sockets[0].fire('yjs:message', serverSyncStep1)
    expect(api.readOnly.value).toBe(true)
    typeLocally(api, 'f1')
    expect(sentChanges(sockets[0])).toEqual([])
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    expect(api.readOnly.value).toBe(true)
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })
    expect(api.readOnly.value).toBe(false)
    typeLocally(api, 'f2')
    expect(sentChanges(sockets[0])).toHaveLength(1)
    expect(heard).toBe(0)
  })

  it('another record that the caller opens starts without it: not read-only, and a `locked` there is followed by one reopen of its own', async () => {
    const { api, recordRef } = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1', readOnly: false })
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'locked' })
    expect(api.readOnly.value).toBe(true)
    recordRef.value = 'rec_2'
    await flush()
    expect(api.readOnly.value).toBe(false)
    const second = sockets.length - 1
    sockets[second].fire('connect')
    sockets[second].fire('yjs:subscribed', { recordId: 'rec_2', generation: 'g-9', readOnly: false })
    sockets[second].fire('yjs:invalidated', { recordId: 'rec_2', reason: 'locked' })
    expect(api.error.value).toBeNull()
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(second + 2)
  })

  it('the workbench listens while it is mounted and shows the text for a locked record where it shows errors (source pin: the workbench cannot be mounted here)', () => {
    const workbench = readFileSync(join(__dirname, '../src/multitable/views/MultitableWorkbench.vue'), 'utf8')
    expect(workbench).toContain("removeYjsRecordLockedNotice = onYjsRecordLocked(() => showError(metaCoreLabel('yjs.recordLocked', isZh.value)))")
    expect(workbench).toContain('removeYjsRecordLockedNotice?.()')
  })

  it('a notice that nobody hears yet is kept for the first who listens, once', () => {
    stopHearing?.()
    resetYjsRecordLockedNoticeForTests()
    reportYjsRecordLocked()
    reportYjsRecordLocked()
    let late = 0
    const stop = onYjsRecordLocked(() => { late += 1 })
    expect(late).toBe(1)
    reportYjsRecordLocked()
    expect(late).toBe(2)
    stop()
    reportYjsRecordLocked()
    expect(late).toBe(2)
  })
})

describe('record editing: a handshake that is refused for now, with a document that already has a generation', () => {
  const subscriptions = (socket: FakeSocket) => socket.emit.mock.calls.filter(([event]) => event === 'yjs:subscribe').map(([, payload]) => payload)

  async function refusedAfterEditing() {
    const opened = await openRecord()
    sockets[0].fire('connect')
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    sockets[0].fire('yjs:message', serverSyncStep1)
    const document = opened.api.doc.value
    // Typed while the server was away: it is in the document and has not been sent.
    document?.getMap('fields').set('typed-offline', 'kept')
    sockets[0].fire('disconnect', 'transport close')
    sockets[0].fire('connect_error', refusal(TRANSIENT))
    expect(opened.api.doc.value).toBe(document)
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets[0].connect).toHaveBeenCalledTimes(1)
    sockets[0].fire('connect')
    expect(subscriptions(sockets[0])).toEqual([
      { recordId: 'rec_1', protocol: 1, generation: null },
      { recordId: 'rec_1', protocol: 1, generation: 'g-1' },
    ])
    return { ...opened, document }
  }

  it('the generation has not changed: the server takes the subscription and the document goes on, with what was typed meanwhile', async () => {
    const { api, document } = await refusedAfterEditing()
    sockets[0].fire('yjs:subscribed', { recordId: 'rec_1', generation: 'g-1' })
    sockets[0].fire('yjs:message', serverSyncStep1)
    expect(api.doc.value).toBe(document)
    expect(api.doc.value?.getMap('fields').get('typed-offline')).toBe('kept')
    expect(api.synced.value).toBe(true)
    expect(api.error.value).toBeNull()
    expect(sockets).toHaveLength(1)
  })

  it('the generation has changed: the server answers `reopen`, and only then is the document dropped and the record opened again', async () => {
    const { api, document } = await refusedAfterEditing()
    sockets[0].fire('yjs:invalidated', { recordId: 'rec_1', reason: 'reopen' })
    expect(api.doc.value).toBeNull()
    await vi.advanceTimersByTimeAsync(LONG)
    await flush()
    expect(sockets).toHaveLength(2)
    expect(api.doc.value).not.toBe(document)
    sockets[1].fire('connect')
    expect(subscriptions(sockets[1])).toEqual([{ recordId: 'rec_1', protocol: 1, generation: null }])
    expect(api.error.value).toBeNull()
  })
})

describe('VALIDATION_ERROR invalidation', () => {
  const refusal = { recordId: 'rec_1', code: 'VALIDATION_ERROR' }
  function token(sub: string, serial = 1) {
    return 'test.' + btoa(JSON.stringify({ sub, tenantId: 'first', serial })) + '.test'
  }

  async function closeAfterInput(invalid = true) {
    const { useAuth } = await vi.importActual<typeof import('../src/composables/useAuth')>('../src/composables/useAuth')
    const auth = useAuth()
    auth.setToken(token('self'))
    const cancel = vi.fn()
    const { api } = await openRecord('rec_1', cancel, () => invalid)
    const socket = sockets[0]
    socket.fire('connect')
    api.doc.value!.getMap('fields').set('text', invalid ? 'bad\0' : 'good')
    expect(socket.emit.mock.calls.filter(([event]) => event === 'yjs:update')).toHaveLength(1)
    app!.unmount()
    app = null
    expect(api.doc.value).toBeNull()
    return { cancel, socket, auth }
  }

  it('only notifies the original sender once after a quick close, even with a new editor open', async () => {
    const { socket, cancel, auth } = await closeAfterInput()
    expect(socket.disconnect).not.toHaveBeenCalled()
    expect(socket.emit).not.toHaveBeenCalledWith('yjs:unsubscribe', expect.anything())
    auth.setToken(token('self', 2))
    const newCancel = vi.fn()
    const { api } = await openRecord('rec_1', newCancel)
    const current = api.doc.value
    const notice = vi.fn()
    const off = onYjsInvalidChange(notice)
    try {
      socket.fire('yjs:error', { ...refusal, recordId: 'other' })
      expect(notice).not.toHaveBeenCalled()
      socket.fire('yjs:error', refusal)
      socket.fire('yjs:error', refusal)
      socket.fire('yjs:invalidated', { recordId: 'rec_1', reason: 'refused' })
      await vi.advanceTimersByTimeAsync(90_000)
      expect(notice.mock.calls).toEqual([[]])
      expect(socket.disconnect).toHaveBeenCalledTimes(1)
      expect(cancel).not.toHaveBeenCalled()
      expect(newCancel).not.toHaveBeenCalled()
      expect(api.doc.value).toBe(current)
      expect(sockets).toHaveLength(2)
    } finally {
      off()
    }
  })

  it.each(['account', 'org', 'unobserved', 'expiry', 'disconnect', 'invalidation', 'valid'])(
    'does not surface a late rejection after %s', async (mode) => {
      const { socket, cancel, auth } = await closeAfterInput(mode !== 'valid')
      const notice = vi.fn()
      const off = onYjsInvalidChange(notice)
      try {
        if (mode !== 'valid') expect(socket.disconnect).not.toHaveBeenCalled()
        if (mode === 'account') {
          // Both changes happen before the next microtask.
          auth.setToken(token('other'))
          auth.setToken(token('self'))
          await flush()
        } else if (mode === 'org') {
          localStorage.setItem('tenantId', 'another')
          window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
          localStorage.setItem('tenantId', 'first')
        } else if (mode === 'unobserved') localStorage.setItem('tenantId', 'another')
        else if (mode === 'expiry') await vi.advanceTimersByTimeAsync(90_000)
        else if (mode === 'disconnect') socket.fire('disconnect', 'transport close')
        else if (mode === 'invalidation') socket.fire('yjs:invalidated', { recordId: 'rec_1', reason: 'refused' })
        if (mode !== 'unobserved') expect(socket.disconnect).toHaveBeenCalledTimes(1)
        socket.fire('yjs:error', refusal)
        await vi.advanceTimersByTimeAsync(90_000)
        expect(notice).not.toHaveBeenCalled()
        expect(cancel).not.toHaveBeenCalled()
        expect(socket.disconnect).toHaveBeenCalledTimes(1)
        expect(sockets).toHaveLength(1)
      } finally {
        off()
      }
    },
  )

  it.each([
    ['English', false],
    ['Chinese', true],
  ] as const)('discards the change and shows the %s safe message once', async (_locale, zh) => {
    const message = metaCoreLabel('yjs.invalidChange', zh)
    const { locale, setLocale } = useLocale()
    const previous = locale.value
    setLocale(zh ? 'zh-CN' : 'en')
    expect(message).toContain(zh ? '重新打开' : 'Reopen')
    const cancel = vi.fn()
    const { api } = await openRecord('rec_1', cancel)
    const notice = vi.fn()
    const off = onYjsInvalidChange(notice)

    try {
      sockets[0].fire('yjs:error', {
        recordId: 'rec_1',
        code: 'VALIDATION_ERROR',
        message: 'untrusted',
      })
      sockets[0].fire('yjs:invalidated', {
        recordId: 'rec_1',
        reason: 'refused',
      })
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()

      expect(sockets).toHaveLength(1)
      expect(api.doc.value).toBeNull()
      expect(api.error.value).toBe(message)
      expect(api.error.value).not.toContain('untrusted')
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(notice).toHaveBeenCalledTimes(1)
    } finally {
      setLocale(previous)
      off()
    }
  })

  it('ignores a validation error for another record', async () => {
    const cancel = vi.fn()
    const { api } = await openRecord('rec_1', cancel)
    const doc = api.doc.value
    const notice = vi.fn()
    const off = onYjsInvalidChange(notice)

    try {
      sockets[0].fire('yjs:error', {
        recordId: 'rec_2',
        code: 'VALIDATION_ERROR',
        message: 'untrusted',
      })
      sockets[0].fire('yjs:invalidated', {
        recordId: 'rec_2',
        reason: 'refused',
      })
      await vi.advanceTimersByTimeAsync(LONG)
      await flush()

      expect(sockets).toHaveLength(1)
      expect(api.doc.value).toBe(doc)
      expect(api.error.value).toBeNull()
      expect(cancel).not.toHaveBeenCalled()
      expect(notice).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })
})
