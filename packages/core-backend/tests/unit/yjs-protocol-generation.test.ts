/**
 * The record document protocol: a subscription names the protocol version and the generation its
 * copy of the document was made under, and the three notices a client may be sent.
 *
 * Real connections against a real adapter, sync service and bridge; the document store and the
 * record are in memory.
 */
import * as encoding from 'lib0/encoding'
import { afterEach, describe, expect, it } from 'vitest'
import * as syncProtocol from 'y-protocols/sync'
import * as Y from 'yjs'
import { YJS_PROTOCOL_VERSION, isEmptyYjsUpdate } from '../../src/collab/yjs-websocket-adapter'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { settle, until } from '../helpers/realtime-protection-harness'
import {
  RECORD,
  append,
  change,
  editor,
  persistenceOf,
  sendAsSyncMessage,
  sendUpdate,
  shared,
  stage,
  teardown,
  type Editor,
  type Stage,
} from '../helpers/yjs-realtime-stage'

const stages: Stage[] = []
async function open(options: Parameters<typeof stage>[0] = {}): Promise<Stage> {
  const s = await stage(options)
  stages.push(s)
  return s
}
afterEach(async () => {
  for (const s of stages.splice(0)) await teardown(s)
})

const codes = (target: Editor) => target.errors.map((error) => error.code)
const generationOf = (s: Stage) => s.sync.generationOf(RECORD)
function sendStep1(target: Editor, from: Y.Doc = target.doc): void {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, 0)
  syncProtocol.writeSyncStep1(encoder, from)
  target.socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(encoder)) })
}
/** A copy with content of its own, made by a client that was never subscribed here. */
function foreignCopy(value: string): { doc: Y.Doc; update: Uint8Array } {
  const doc = new Y.Doc()
  const text = new Y.Text()
  text.insert(0, value)
  doc.getMap('fields').set('f1', text)
  return { doc, update: Y.encodeStateAsUpdate(doc) }
}

describe('a subscription names the protocol version', () => {
  it('this version is 1', () => {
    expect(YJS_PROTOCOL_VERSION).toBe(1)
  })

  it.each([
    ['no version', {}],
    ['no version, and a generation', { generation: 'whatever' }],
    ['an earlier version', { protocol: 0, generation: null }],
    ['a later version', { protocol: 2, generation: null }],
    ['a version that is not a number', { protocol: '1', generation: null }],
  ])('a subscription with %s is refused as an outdated page: nothing is opened for it and it is not subscribed', async (_label, subscribe) => {
    const s = await open()
    const old = await editor(s, 'old', { subscribe, expectSubscribed: false })
    await settle(40)
    expect(codes(old)).toEqual(['CLIENT_OUTDATED'])
    expect(old.subscribed).toEqual([])
    expect(old.invalidated).toEqual([])
    expect(old.order).toEqual(['yjs:error'])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(s.adapter.getMetrics().activeSocketCount).toBe(0)
    // What it sends afterwards is the write of a connection that is not subscribed.
    sendUpdate(old, foreignCopy('from an outdated page').update)
    await until(() => old.errors.length === 2)
    expect(old.errors[1]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
  })

  it('the same holds for a later subscription of a connection that was subscribed before', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    a.socket.emit('yjs:subscribe', { recordId: RECORD })
    await until(() => a.errors.length === 1)
    expect(codes(a)).toEqual(['CLIENT_OUTDATED'])
    expect(a.subscribed).toHaveLength(1)
  })

  it.each([
    ['a number', 7],
    ['an empty text', ''],
    ['left out', undefined],
    ['an object', { epoch: 'x' }],
  ])('a generation that is %s is not understood: nothing is opened', async (_label, generation) => {
    const s = await open()
    const odd = await editor(s, 'odd', { subscribe: { protocol: 1, generation }, expectSubscribed: false })
    expect(odd.errors).toEqual([{ recordId: RECORD, code: 'FORBIDDEN', message: 'Message not understood' }])
    expect(odd.subscribed).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
  })
})

describe('a subscription that is taken', () => {
  it('is answered with the generation of the shared document, before the first sync step', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const generation = generationOf(s)
    expect(typeof generation).toBe('string')
    expect(generation).toBe(s.world.documents.control.get(RECORD)?.epoch)
    expect(a.subscribed).toEqual([{ recordId: RECORD, generation, readOnly: false }])
    expect(a.order.indexOf('yjs:subscribed')).toBe(0)
    expect(a.order.indexOf('yjs:message')).toBeGreaterThan(0)
    // A second subscriber is told the same generation.
    const b = await editor(s, 'b')
    expect(b.subscribed).toEqual([{ recordId: RECORD, generation, readOnly: false }])
  })

  it('a copy made under the generation of the shared document is taken, and what it holds beyond it is merged', async () => {
    const s = await open()
    const first = await editor(s, 'a')
    const generation = generationOf(s) as string
    // The client went on typing while it was not connected.
    append(first, 'f1', '-typed-offline')
    first.socket.disconnect()
    const again = await editor(s, 'a', { doc: first.doc, subscribe: { protocol: 1, generation } })
    await until(() => shared(s).f1 === 'one-typed-offline')
    expect(again.subscribed).toEqual([{ recordId: RECORD, generation, readOnly: false }])
    expect(again.invalidated).toEqual([])
    expect(again.errors).toEqual([])
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 0 })
  })

  it('a copy made under another generation is not this document: the subscription is not made, the client is told to open the record again, and nothing of the copy is taken', async () => {
    const s = await open()
    const first = await editor(s, 'a')
    const before = generationOf(s) as string
    append(first, 'f1', '-stale')
    first.socket.disconnect()
    // The document ends and is built again from the record under a new generation.
    await s.invalidate([RECORD])
    const other = await editor(s, 'b')
    const now = generationOf(s) as string
    expect(now).not.toBe(before)

    const stale = await editor(s, 'a', { doc: first.doc, subscribe: { protocol: 1, generation: before }, expectSubscribed: false })
    await settle(60)
    expect(stale.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(stale.subscribed).toEqual([])
    expect(stale.errors).toEqual([])
    expect(stale.order).toEqual(['yjs:invalidated'])
    // It is not in the record: it is sent nothing, and what it sends is not taken.
    sendUpdate(other, append(other, 'f2', '-seen-by-subscribers'))
    await until(() => shared(s).f2 === 'two-seen-by-subscribers')
    sendUpdate(stale, Y.encodeStateAsUpdate(first.doc))
    await until(() => stale.errors.length === 1)
    expect(stale.errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
    expect(stale.received).toEqual([])
    expect(shared(s).f1).toBe('one')
    // The generation it named is still refused when it is named once more.
    stale.socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: before })
    await until(() => stale.invalidated.length === 2)
    expect(stale.subscribed).toEqual([])
  })

  it('a record that another instance holds is answered as held elsewhere, and the client is not subscribed', async () => {
    const s = await open()
    const holder = new YjsSyncService(persistenceOf(s.world))
    try {
      await holder.getOrCreateDoc(RECORD)
      const waiting = await editor(s, 'a', { expectSubscribed: false })
      expect(waiting.errors).toEqual([{ recordId: RECORD, code: 'HELD_ELSEWHERE', message: 'Record document is being edited on another instance' }])
      expect(waiting.subscribed).toEqual([])
      expect(waiting.invalidated).toEqual([])
      expect(s.sync.getDoc(RECORD)).toBeUndefined()
    } finally {
      await holder.destroy()
    }
  })
})

describe('a subscription that says the client holds nothing', () => {
  it('an update that carries nothing is recognised as such, and one that cannot be read is not', () => {
    expect(isEmptyYjsUpdate(Y.encodeStateAsUpdate(new Y.Doc()))).toBe(true)
    expect(isEmptyYjsUpdate(foreignCopy('x').update)).toBe(false)
    expect(isEmptyYjsUpdate(new Uint8Array([255, 255, 255]))).toBe(false)
    const deleting = new Y.Doc()
    deleting.getMap('fields').set('f', 'v')
    const before = Y.encodeStateVector(deleting)
    deleting.getMap('fields').delete('f')
    expect(isEmptyYjsUpdate(Y.encodeStateAsUpdate(deleting, before))).toBe(false)
  })

  it('the ordinary first exchange passes: an empty second step, an empty state vector, then the shared state', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    expect(a.fields()).toEqual({ f1: 'one', f2: 'two' })
    expect(a.invalidated).toEqual([])
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 0 })
    // From here on its writes are its own edits.
    sendUpdate(a, append(a, 'f1', '-edited'))
    await until(() => shared(s).f1 === 'one-edited')
    expect(a.invalidated).toEqual([])
  })

  it.each([
    ['the update event', (target: Editor, update: Uint8Array) => sendUpdate(target, update)],
    ['the second sync step', (target: Editor, update: Uint8Array) => sendAsSyncMessage(target, update, 'step2')],
    ['the update form of the sync message', (target: Editor, update: Uint8Array) => sendAsSyncMessage(target, update, 'update')],
  ])('content sent through %s before the shared state was handed over is not applied: the client is told to open the record again, and the case is counted', async (_label, send) => {
    const s = await open()
    const witness = await editor(s, 'witness')
    const liar = await editor(s, 'liar', { subscribeOnly: true })
    send(liar, foreignCopy('never typed here').update)
    await until(() => liar.invalidated.length === 1)
    expect(liar.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(liar.errors).toEqual([])
    expect(shared(s)).toEqual({ f1: 'one', f2: 'two' })
    expect(witness.received).toEqual([])
    expect(s.world.patches).toEqual([])
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 1 })
    // It was taken out of the record.
    sendUpdate(liar, foreignCopy('again').update)
    await until(() => liar.errors.length === 1)
    expect(liar.errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 1 })
  })

  it('a first sync step whose state vector is not empty is not answered: the same outcome', async () => {
    const s = await open()
    const liar = await editor(s, 'liar', { subscribeOnly: true })
    const messages = liar.order.filter((name) => name === 'yjs:message').length
    sendStep1(liar, foreignCopy('holds something after all').doc)
    await until(() => liar.invalidated.length === 1)
    await settle(40)
    expect(liar.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(liar.order.filter((name) => name === 'yjs:message')).toHaveLength(messages)
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 1 })
  })

  it('empty writes before the shared state are let through without effect, and the claim ends when the state has been handed over', async () => {
    const s = await open()
    const a = await editor(s, 'a', { subscribeOnly: true })
    const empty = Y.encodeStateAsUpdate(new Y.Doc())
    sendUpdate(a, empty)
    sendAsSyncMessage(a, empty, 'step2')
    sendAsSyncMessage(a, empty, 'update')
    await settle(60)
    expect(a.invalidated).toEqual([])
    expect(a.errors).toEqual([])
    // It asks with an empty state vector and is handed the shared state.
    const before = a.order.filter((name) => name === 'yjs:message').length
    sendStep1(a, new Y.Doc())
    await until(() => a.order.filter((name) => name === 'yjs:message').length === before + 1)
    // Now content from it is an edit like any other.
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(s.sync.getDoc(RECORD) as Y.Doc), 'remote')
    sendUpdate(a, append(a, 'f1', '-own-edit'))
    await until(() => shared(s).f1 === 'one-own-edit')
    expect(a.invalidated).toEqual([])
    expect(s.adapter.getProtocolCounters()).toEqual({ emptyClaimViolations: 0 })
  })
})

describe('a subscription belongs to the generation it was answered with', () => {
  /** An outside write that sets a key the copies made so far do not have, and the end of the generation that follows it. */
  async function outsideWrite(s: Stage, key: string, value: string): Promise<void> {
    s.world.records.set(RECORD, { ...(s.world.records.get(RECORD) ?? {}), [key]: value })
    s.world.versions.set(RECORD, (s.world.versions.get(RECORD) ?? 1) + 1)
    await s.invalidate([RECORD])
  }
  /** A change that sets a key which the copy of this editor does not have: it depends on nothing of the old document. */
  function setsNewKey(target: Editor, key: string, value: string): Uint8Array {
    const before = Y.encodeStateVector(target.doc)
    target.doc.transact(() => {
      const text = new Y.Text()
      text.insert(0, value)
      target.doc.getMap('fields').set(key, text)
    }, 'local')
    return Y.encodeStateAsUpdate(target.doc, before)
  }

  it('a change from a subscription of an earlier generation, arriving after the record was opened again, is not applied and not written: the value an outside write set stays, and the sender is told to open the record again', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    const first = generationOf(s)
    await outsideWrite(s, 'f9', 'rest value')
    await until(() => a.invalidated.length === 1)
    // Somebody else opens the record: a new generation, built from the record as it is now.
    const b = await editor(s, 'b')
    expect(generationOf(s)).not.toBe(first)
    expect(shared(s).f9).toBe('rest value')
    // The earlier editor has not acted on its notice yet, and a change it made on its old copy arrives.
    sendUpdate(a, setsNewKey(a, 'f9', 'typed on the ended copy'))
    await until(() => a.invalidated.length === 2)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }, { recordId: RECORD, reason: 'reopen' }])
    await settle(120)
    expect(shared(s).f9).toBe('rest value')
    expect(s.world.records.get(RECORD)).toMatchObject({ f9: 'rest value' })
    expect(s.world.patches).toEqual([])
    expect(b.received).toEqual([])
    expect(a.errors).toEqual([])
    // It is out of the record now: what it sends next is the change of a connection that is not subscribed.
    sendUpdate(a, setsNewKey(a, 'f8', 'once more'))
    await until(() => a.errors.length === 1)
    expect(a.errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
  })

  it('the same change in the two write forms of the sync message is not taken either', async () => {
    for (const form of ['step2', 'update'] as const) {
      const s = await open({ mergeWindowMs: 30 })
      const a = await editor(s, 'a')
      await outsideWrite(s, 'f9', 'rest value')
      await until(() => a.invalidated.length === 1)
      await editor(s, 'b')
      sendAsSyncMessage(a, setsNewKey(a, 'f9', 'typed on the ended copy'), form)
      await until(() => a.invalidated.length === 2)
      await settle(80)
      expect(shared(s).f9, form).toBe('rest value')
      expect(s.world.patches, form).toEqual([])
    }
  })

  it('a request for the document from a subscription of an earlier generation is not answered with the document of the new one: the sender is told to open the record again', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    await outsideWrite(s, 'f9', 'rest value')
    await until(() => a.invalidated.length === 1)
    await editor(s, 'b')
    const messages = a.order.filter((name) => name === 'yjs:message').length
    sendStep1(a)
    await until(() => a.invalidated.length === 2)
    await settle(80)
    expect(a.order.filter((name) => name === 'yjs:message').length).toBe(messages)
    expect(a.fields().f9).toBeUndefined()
  })

  it('the generation is remembered for each connection by itself: the editor of the new generation goes on while the one of the earlier generation is refused', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    await outsideWrite(s, 'f9', 'rest value')
    await until(() => a.invalidated.length === 1)
    const b = await editor(s, 'b')
    sendUpdate(b, change(b, 'f2', 'by the new editor'))
    await until(() => shared(s).f2 === 'by the new editor')
    await until(() => s.world.patches.length === 1)
    sendUpdate(a, setsNewKey(a, 'f9', 'typed on the ended copy'))
    await until(() => a.invalidated.length === 2)
    expect(shared(s)).toMatchObject({ f2: 'by the new editor', f9: 'rest value' })
    expect(b.invalidated).toEqual([])
    expect(s.world.patches).toHaveLength(1)
  })

  it('an editor that subscribes again after its notice is of the new generation, and its changes are taken', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    await outsideWrite(s, 'f9', 'rest value')
    await until(() => a.invalidated.length === 1)
    const again = await editor(s, 'a')
    sendUpdate(again, setsNewKey(again, 'f8', 'after opening again'))
    await until(() => shared(s).f8 === 'after opening again')
    expect(again.invalidated).toEqual([])
    expect(again.errors).toEqual([])
  })
})

describe('a connection that subscribes again', () => {
  it('on the same connection, after its notice: the subscription is of the generation it was answered with this time, and its changes are taken', async () => {
    const s = await open({ mergeWindowMs: 30 })
    // The sync steps of this client are made by the case itself, so that nothing of its first copy
    // is sent by itself when it subscribes again.
    const a = await editor(s, 'a', { subscribeOnly: true })
    const first = generationOf(s)
    s.world.records.set(RECORD, { ...(s.world.records.get(RECORD) ?? {}), f9: 'rest value' })
    s.world.versions.set(RECORD, (s.world.versions.get(RECORD) ?? 1) + 1)
    await s.invalidate([RECORD])
    await until(() => a.invalidated.length === 1)
    // The same connection opens the record again with a copy that holds nothing.
    a.socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: null })
    await until(() => a.subscribed.length === 2)
    expect(a.subscribed[1].generation).not.toBe(first)
    expect(a.subscribed[1].generation).toBe(generationOf(s))
    const fresh = new Y.Doc()
    const answers = a.order.filter((name) => name === 'yjs:message').length
    sendStep1(a, fresh)
    await until(() => a.order.filter((name) => name === 'yjs:message').length > answers)
    const text = new Y.Text()
    text.insert(0, 'after opening again')
    fresh.getMap('fields').set('f8', text)
    sendUpdate(a, Y.encodeStateAsUpdate(fresh))
    await until(() => shared(s).f8 === 'after opening again')
    expect(a.invalidated).toHaveLength(1)
    expect(a.errors).toEqual([])
  })
})

describe('the three notices', () => {
  it('a change that is not taken: the sender is told `refused`, after the error that says why', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    s.world.readOnlyUsers.add('a')
    sendUpdate(a, change(a, 'f1', 'not allowed'))
    await until(() => a.invalidated.length === 1)
    expect(a.errors).toEqual([{ recordId: RECORD, code: 'FORBIDDEN', message: 'No write access' }])
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(a.order.slice(-2)).toEqual(['yjs:error', 'yjs:invalidated'])
  })

  it('a document that is ended: every subscriber is told `reopen`', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    await s.invalidate([RECORD])
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(b.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
  })

  it('a change made against a document that has ended since: its sender is told `reopen`', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const update = append(a, 'f1', '-late')
    await s.invalidate([RECORD])
    await until(() => a.invalidated.length === 1)
    // Another client opens the record again; the late change of the old copy is not carried over.
    await editor(s, 'b')
    a.socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: a.subscribed[0].generation })
    await until(() => a.invalidated.length === 2)
    sendUpdate(a, update)
    await settle(60)
    expect(a.invalidated.map((notice) => (notice as { reason: string }).reason)).toEqual(['reopen', 'reopen'])
    expect(shared(s).f1).toBe('one')
  })
})
