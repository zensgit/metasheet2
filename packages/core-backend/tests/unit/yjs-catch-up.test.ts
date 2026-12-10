/**
 * A realtime record document takes in what an automation wrote to its record: the write into the
 * document, and the judgment made on the state of this process as it is.
 *
 * Real connections against a real adapter, sync service and bridge; the document store and the
 * record are in memory. Nothing in the product asks for this yet: the cases call it directly.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'

import { YJS_CATCH_UP_ENABLED, createYjsCatchUp, type YjsCatchUp } from '../../src/collab/yjs-catch-up'
import { YJS_SERVER_MERGE_ORIGIN, YjsSyncService, encodeRecordSeed } from '../../src/collab/yjs-sync-service'
import type { YjsCatchUpRange } from '../../src/collab/yjs-version-catch-up'
import { settle, until } from '../helpers/realtime-protection-harness'
import { RECORD, editor, fieldsOf, persistenceOf, sendUpdate, shared, stage, teardown, type Editor, type Stage } from '../helpers/yjs-realtime-stage'

const stages: Stage[] = []
const services: YjsSyncService[] = []
const START = { f1: 'one', f2: 'two', amount: 7, flag: false }

async function open(mergeWindowMs = 30): Promise<{ s: Stage; catchUp: YjsCatchUp }> {
  const s = await stage({ mergeWindowMs, bridgeOptions: { maxDelayMs: mergeWindowMs * 2 } })
  stages.push(s)
  s.world.records.set(RECORD, { ...START })
  s.world.lock.createdBy = 'creator'
  return { s, catchUp: createYjsCatchUp({ sync: s.sync, bridge: s.bridge, adapter: s.adapter }) }
}
afterEach(async () => {
  for (const service of services.splice(0)) await service.destroy()
  for (const s of stages.splice(0)) await teardown(s)
})

const automation = (version: number, ...changedFieldIds: string[]) => ({ version, action: 'update', source: 'automation', changedFieldIds })
function range(overrides: Partial<YjsCatchUpRange> = {}): YjsCatchUpRange {
  return {
    expectedVersion: 1,
    currentVersion: 2,
    currentData: { ...START, amount: 12 },
    locked: false,
    lockedBy: null,
    createdBy: 'creator',
    revisions: [automation(2, 'amount')],
    markers: [],
    ...overrides,
  }
}
const held = (s: Stage): Y.Doc => s.sync.getDoc(RECORD) as Y.Doc
/** A change of a whole value, made on the copy of this editor. */
function setValue(target: Editor, key: string, value: unknown): Uint8Array {
  const before = Y.encodeStateVector(target.doc)
  target.doc.transact(() => { target.doc.getMap('fields').set(key, value as never) }, 'local')
  return Y.encodeStateAsUpdate(target.doc, before)
}

describe('a value an automation wrote is taken into the held document', () => {
  it('it is written into the document, sent to every subscriber, stored, and not written back to the record', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    const mark = s.sync.writeMark(RECORD)
    const stores = s.world.persistenceLog.length

    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')

    expect(shared(s).amount).toBe(12)
    await until(() => a.fields().amount === 12 && b.fields().amount === 12)
    await until(() => s.world.persistenceLog.length === stores + 1)
    expect(s.world.persistenceLog[stores]).toBe(`store:${RECORD}`)
    // The document stands on the version of the record now.
    expect(s.sync.versionForRecordWrite(RECORD, mark)).toBe(2)
    // It is nobody's edit: the bridge makes no record write of it, however long one waits.
    await settle(200)
    expect(s.world.patches).toEqual([])
    expect(s.bridge.hasPendingRecord(RECORD)).toBe(false)
    expect(a.invalidated).toEqual([])
    // Whoever loads the document later finds the value.
    await s.sync.releaseDoc(RECORD).catch(() => undefined)
  })

  it('the document then holds exactly what a document seeded from the record as it is now would hold', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    const now = { f1: 'one', f2: 'two', amount: 12, flag: true, tags: ['x', 'y'], added: 'a new text' }
    const given = range({ currentData: now, revisions: [automation(2, 'amount', 'flag', 'tags', 'added')] })
    expect(catchUp.apply(RECORD, held(s), given, 2)).toBe('merged')
    const seeded = new Y.Doc()
    Y.applyUpdate(seeded, encodeRecordSeed(now).state)
    expect(shared(s)).toEqual(fieldsOf(seeded))
    expect(held(s).getMap('fields').get('added')).toBeInstanceOf(Y.Text)
  })

  it('the entry that holds each value taken in is remembered, the last one for a field', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    expect(s.sync.mergeEntryOf(RECORD, 'amount')).toBeNull()
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    const first = s.sync.mergeEntryOf(RECORD, 'amount')
    const entries = (held(s).getMap('fields') as unknown as { _map: Map<string, { id: { client: number; clock: number } }> })._map
    expect(first).toEqual({ client: entries.get('amount')!.id.client, clock: entries.get('amount')!.id.clock })
    expect(first!.client).toBe(held(s).clientID)
    expect(s.sync.mergeEntryOf(RECORD, 'flag')).toBeNull()
    const again = range({ expectedVersion: 2, currentVersion: 3, currentData: { ...START, amount: 30 }, revisions: [automation(3, 'amount')] })
    expect(catchUp.apply(RECORD, held(s), again, 3)).toBe('merged')
    const second = s.sync.mergeEntryOf(RECORD, 'amount')
    expect(second!.clock).toBeGreaterThan(first!.clock)
    // The entries go with the document: a document that ended has none.
    await s.invalidate([RECORD])
    expect(s.sync.mergeEntryOf(RECORD, 'amount')).toBeNull()
  })

  it('the change is made under the origin of the server, in one transaction', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    const origins: unknown[] = []
    held(s).on('update', (_update: Uint8Array, origin: unknown) => { origins.push(origin) })
    const given = range({ currentData: { ...START, amount: 12, flag: true }, revisions: [automation(2, 'amount', 'flag')] })
    expect(catchUp.apply(RECORD, held(s), given, 2)).toBe('merged')
    expect(origins).toEqual([YJS_SERVER_MERGE_ORIGIN])
  })

  it('only the lock or the version moved: nothing is written or sent, and the document follows the lock and stands on the version', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const mark = s.sync.writeMark(RECORD)
    const given = range({ currentData: { ...START }, revisions: [], markers: [{ version: 2, kind: 'lock' }], locked: true, lockedBy: 'locker' })
    expect(catchUp.apply(RECORD, held(s), given, 2)).toBe('merged')
    await settle(60)
    expect(a.received).toEqual([])
    expect(s.sync.lockOf(RECORD)).toEqual({ locked: true, lockedBy: 'locker', createdBy: 'creator' })
    expect(s.sync.versionForRecordWrite(RECORD, mark)).toBe(2)
  })

  it('without a version the document keeps the one it stands on: the record write that asked sets its own', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    const mark = s.sync.writeMark(RECORD)
    expect(catchUp.apply(RECORD, held(s), range())).toBe('merged')
    expect(s.sync.versionForRecordWrite(RECORD, mark)).toBe(1)
    expect(shared(s).amount).toBe(12)
  })

  it('a check of the held documents that was sent before is not believed afterwards: it read the version the document stood on then, and does not end the document for standing on a later one now', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const document = held(s)
    // A check is sent, and its read, which found the record on version 1, is kept back.
    let answer: () => void = () => undefined
    const keptBack = new Promise<void>((resolve) => { answer = resolve })
    let reads = 0
    const earlier = s.world.documents.after
    s.world.documents.after = async (operation, recordId, result) => {
      await earlier?.(operation, recordId, result)
      if (operation !== 'inspect') return
      reads += 1
      if (reads === 1) await keptBack
    }
    const checking = s.sync.heartbeat()
    await until(() => reads === 1)
    // Meanwhile the record moves on, and the document takes the value in and stands on version 2.
    s.world.records.set(RECORD, { ...START, amount: 12 })
    s.world.versions.set(RECORD, 2)
    expect(catchUp.apply(RECORD, document, range(), 2)).toBe('merged')
    answer()
    await checking
    await settle(60)
    s.world.documents.after = earlier
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(a.invalidated).toEqual([])
    // The next check reads the record as it is and finds the document where it should be.
    await s.sync.heartbeat()
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(a.invalidated).toEqual([])
  })
})

describe('the judgment is made again on the state of this process as it is when the values are written', () => {
  it('a change of the same field that arrived since: not written, not sent, and the caller is told', async () => {
    const { s, catchUp } = await open(5_000)
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    expect(catchUp.judge(RECORD, held(s), range()).kind).toBe('merge')
    sendUpdate(a, setValue(a, 'amount', 9))
    await until(() => shared(s).amount === 9)
    const received = b.received.length
    expect(catchUp.judge(RECORD, held(s), range())).toEqual({ kind: 'refuse', reason: 'conflict' })
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('refused')
    await settle(60)
    expect(shared(s).amount).toBe(9)
    expect(b.received.length).toBe(received)
    expect(s.sync.mergeEntryOf(RECORD, 'amount')).toBeNull()
  })

  it('a write that is being made counts as waiting: a value the automation wrote to one of its fields is not taken', async () => {
    const { s, catchUp } = await open(30)
    const a = await editor(s, 'a')
    // The record write is held at the point where it takes the place of its document.
    let release: () => void = () => undefined
    const heldWrite = new Promise<void>((resolve) => { release = resolve })
    const earlier = s.world.documents.before
    s.world.documents.before = async (operation, recordId) => {
      if (operation === 'lockLease') await heldWrite
      return earlier?.(operation, recordId)
    }
    sendUpdate(a, setValue(a, 'amount', 9))
    await until(() => s.world.documents.lockLog.length === 1)
    expect(s.bridge.hasRunningWrite(RECORD)).toBe(true)
    expect(catchUp.judge(RECORD, held(s), range())).toEqual({ kind: 'refuse', reason: 'conflict' })
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('refused')
    // A value the automation wrote to another field is taken while that write runs.
    const other = range({ currentData: { ...START, flag: true }, revisions: [automation(2, 'flag')] })
    expect(catchUp.judge(RECORD, held(s), other).kind).toBe('merge')
    release()
    await until(() => s.world.patches.length === 1)
  })

  it('a change of another field that waits does not stand in the way', async () => {
    const { s, catchUp } = await open(5_000)
    const a = await editor(s, 'a')
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => shared(s).flag === true)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    expect(shared(s)).toMatchObject({ amount: 12, flag: true })
  })

  it('a text the automation changed is not taken: the document holds it as a collaborative text', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    const given = range({ currentData: { ...START, f1: 'rewritten' }, revisions: [automation(2, 'f1')] })
    expect(catchUp.apply(RECORD, held(s), given, 2)).toBe('refused')
    expect(shared(s).f1).toBe('one')
  })

  it('a locked record: what waits was contributed by somebody who is neither locker nor creator, so nothing is taken; contributed by the locker, it is', async () => {
    const lockedRange = range({ locked: true, lockedBy: 'locker', markers: [{ version: 2, kind: 'lock' }], revisions: [], currentData: { ...START } })
    const first = await open(5_000)
    const other = await editor(first.s, 'editor')
    sendUpdate(other, setValue(other, 'flag', true))
    await until(() => shared(first.s).flag === true)
    expect(first.catchUp.judge(RECORD, held(first.s), lockedRange)).toEqual({ kind: 'refuse', reason: 'locked-contributor' })
    expect(first.catchUp.apply(RECORD, held(first.s), lockedRange, 2)).toBe('refused')
    expect(first.s.sync.lockOf(RECORD)).toMatchObject({ locked: false })

    const second = await open(5_000)
    const locker = await editor(second.s, 'locker')
    sendUpdate(locker, setValue(locker, 'flag', true))
    await until(() => shared(second.s).flag === true)
    expect(second.catchUp.apply(RECORD, held(second.s), lockedRange, 2)).toBe('merged')
    expect(second.s.sync.lockOf(RECORD)).toMatchObject({ locked: true, lockedBy: 'locker' })
  })

  it('a document that is not the held one: nothing is judged in its favour and nothing is written', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    const stranger = new Y.Doc()
    expect(catchUp.judge(RECORD, stranger, range())).toEqual({ kind: 'refuse', reason: 'conflict' })
    expect(catchUp.apply(RECORD, stranger, range(), 2)).toBe('gone')
    expect(shared(s).amount).toBe(7)
    // The service that holds the documents refuses it by itself as well.
    expect(s.sync.applyRecordValues(RECORD, stranger, { values: { amount: 12 }, version: 2, lock: { locked: false, lockedBy: null, createdBy: null } })).toBeNull()
    expect(stranger.getMap('fields').has('amount')).toBe(false)
    expect(shared(s).amount).toBe(7)
    const earlier = held(s)
    await s.invalidate([RECORD])
    expect(catchUp.apply(RECORD, earlier, range(), 2)).toBe('gone')
  })
})

describe('a change of a field that arrives after the server took a value into it', () => {
  /** A copy of what an editor holds now, for a change made without what arrives afterwards. */
  function copyOf(target: Editor): Y.Doc {
    const copy = new Y.Doc()
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(target.doc))
    return copy
  }
  function setOn(copy: Y.Doc, key: string, value: unknown): Uint8Array {
    const before = Y.encodeStateVector(copy)
    copy.transact(() => { copy.getMap('fields').set(key, value as never) }, 'local')
    return Y.encodeStateAsUpdate(copy, before)
  }
  const recordMovedTo = (s: Stage, data: Record<string, unknown>, version: number): void => {
    s.world.records.set(RECORD, data)
    s.world.versions.set(RECORD, version)
  }

  it('by a writer that had not seen the value: not applied, and nothing is read for it. Nobody has checked the sender at that point, so it alone opens the record again: the document stays, and the other editor goes on', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    const stale = copyOf(a)
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    await until(() => a.fields().amount === 12 && b.fields().amount === 12)
    const reads = s.world.permissionReads.length
    const document = held(s)

    sendUpdate(a, setOn(stale, 'amount', 9))

    await until(() => a.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.permissionReads.length).toBe(reads)
    await settle(80)
    expect(b.invalidated).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(shared(s).amount).toBe(12)
    expect(s.world.patches).toEqual([])
    // The other editor writes as before, and its write lands.
    sendUpdate(b, setValue(b, 'flag', true))
    await until(() => s.world.patches.length === 1)
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
    expect(b.invalidated).toEqual([])
    // Opened again, the sender holds what the automation wrote, and it can write.
    const again = await editor(s, 'a')
    expect(again.fields()).toMatchObject({ amount: 12, flag: true })
  })

  it('by somebody who may read the record and not write it: the editors are not touched. Their document stays, a write of theirs that waits lands, and only the sender is told', async () => {
    const { s, catchUp } = await open(120)
    s.world.readOnlyUsers.add('reader')
    const a = await editor(s, 'a')
    const reader = await editor(s, 'reader')
    const stale = copyOf(reader)
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    await until(() => a.fields().amount === 12)
    const document = held(s)
    // An edit of the editor is in the document and waits to be written.
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => shared(s).flag === true)
    expect(s.world.patches).toEqual([])

    sendUpdate(reader, setOn(stale, 'amount', 9))

    await until(() => reader.invalidated.length === 1 || reader.errors.length === 1)
    expect(reader.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    await until(() => s.world.patches.length === 1)
    expect(a.invalidated).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(shared(s)).toMatchObject({ amount: 12, flag: true })
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
    // Again and again: the editors still are not touched.
    const second = await editor(s, 'reader')
    sendUpdate(second, setOn(stale, 'amount', 10))
    await until(() => second.invalidated.length === 1 || second.errors.length === 1)
    await settle(80)
    expect(a.invalidated).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(shared(s).amount).toBe(12)
  })

  it('on a locked record, by somebody who is neither its locker nor its creator: only the sender is told, and the document stays for the others', async () => {
    const { s, catchUp } = await open()
    const creator = await editor(s, 'creator')
    const other = await editor(s, 'other')
    const stale = copyOf(other)
    // An automation updated a field and locked the record; the document took both in.
    recordMovedTo(s, { ...START, amount: 12 }, 3)
    s.world.lock.locked = true
    s.world.lock.lockedBy = 'locker'
    expect(catchUp.apply(RECORD, held(s), range({ currentVersion: 3, locked: true, lockedBy: 'locker', markers: [{ version: 3, kind: 'lock' }] }), 3)).toBe('merged')
    await until(() => creator.fields().amount === 12)
    const document = held(s)

    sendUpdate(other, setOn(stale, 'amount', 9))

    await until(() => other.invalidated.length === 1)
    expect(other.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    await settle(80)
    expect(creator.invalidated).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(shared(s).amount).toBe(12)
  })

  it('by a writer that had seen the value: applied and written like any other change', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    await until(() => a.fields().amount === 12)
    sendUpdate(a, setValue(a, 'amount', 9))
    await until(() => shared(s).amount === 9)
    await until(() => s.world.patches.length === 1)
    expect(a.invalidated).toEqual([])
    expect(s.world.expectedVersions).toEqual([2])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 9 })
  })

  it('a change that was waiting for its check when the value was taken in is judged again before it is applied: not applied, and the document ends', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    // The change of the editor was staged and found fine, and its check is running: it waits in
    // the middle of one attempt, not in front of a new one.
    let answer: () => void = () => undefined
    s.world.readGateFor.set('a', new Promise<void>((resolve) => { answer = resolve }))
    sendUpdate(a, setValue(a, 'amount', 9))
    await settle(80)
    expect(shared(s).amount).toBe(7)
    // Nothing waits to be written, so the value of the automation is taken in.
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    expect(shared(s).amount).toBe(12)
    // The check answers: the change would be applied now.
    s.world.readGateFor.delete('a')
    answer()
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12 })
  })

  it('two values taken in one after the other, then a write by an editor that saw both: a writer that saw only the first value has not seen the second, although the library keeps the two replaced entries as one block. Its change is not applied, and what the editor wrote stays', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const late = await editor(s, 'late')
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    const first = s.sync.mergeEntryOf(RECORD, 'amount')!
    await until(() => a.fields().amount === 12 && late.fields().amount === 12)
    // What the late writer holds: the first value, and nothing that comes after it.
    const stale = copyOf(late)
    recordMovedTo(s, { ...START, amount: 15 }, 3)
    expect(catchUp.apply(RECORD, held(s), range({ expectedVersion: 2, currentVersion: 3, currentData: { ...START, amount: 15 }, revisions: [automation(3, 'amount')] }), 3)).toBe('merged')
    const mark = s.sync.mergeEntryOf(RECORD, 'amount')!
    // The two entries of the server follow each other directly.
    expect(mark).toEqual({ client: first.client, clock: first.clock + 1 })
    await until(() => a.fields().amount === 15)
    // An editor that saw both writes the field, and its write lands.
    sendUpdate(a, setValue(a, 'amount', 20))
    await until(() => s.world.patches.length === 1)
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 20 })
    // What this case is about: both replaced entries of the server are one block now.
    const block = Y.getItem(held(s).store, Y.createID(first.client, first.clock)) as unknown as { id: { clock: number }; length: number }
    expect(block.id.clock).toBe(first.clock)
    expect(block.length).toBeGreaterThanOrEqual(2)
    const document = held(s)

    sendUpdate(late, setOn(stale, 'amount', 9))

    await until(() => late.invalidated.length === 1)
    expect(late.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    await settle(80)
    expect(a.invalidated).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBe(document)
    expect(shared(s).amount).toBe(20)
    expect(a.fields().amount).toBe(20)
    expect(s.world.patches).toHaveLength(1)
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 20 })
  })

  it('the same, and the writer had seen the second value: its change is an ordinary change beside the one of the editor', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const late = await editor(s, 'late')
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    recordMovedTo(s, { ...START, amount: 15 }, 3)
    expect(catchUp.apply(RECORD, held(s), range({ expectedVersion: 2, currentVersion: 3, currentData: { ...START, amount: 15 }, revisions: [automation(3, 'amount')] }), 3)).toBe('merged')
    await until(() => a.fields().amount === 15 && late.fields().amount === 15)
    const current = copyOf(late)
    sendUpdate(a, setValue(a, 'amount', 20))
    await until(() => s.world.patches.length === 1)
    sendUpdate(late, setOn(current, 'amount', 9))
    await settle(120)
    expect(late.invalidated).toEqual([])
    expect(a.invalidated).toEqual([])
    expect([9, 20]).toContain(shared(s).amount)
  })

  it('a change of another field by a writer that had not seen the value is applied', async () => {
    const { s, catchUp } = await open()
    const a = await editor(s, 'a')
    const stale = copyOf(a)
    recordMovedTo(s, { ...START, amount: 12 }, 2)
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    sendUpdate(a, setOn(stale, 'flag', true))
    await until(() => shared(s).flag === true)
    expect(shared(s).amount).toBe(12)
    expect(a.invalidated).toEqual([])
  })

  it('with nothing taken in, the same stale change is an ordinary change: the question is not even asked', async () => {
    const { s } = await open()
    const a = await editor(s, 'a')
    const stale = copyOf(a)
    expect(s.sync.hasMergeEntries(RECORD)).toBe(false)
    let asked = 0
    const original = s.sync.mergeEntryOf.bind(s.sync)
    s.sync.mergeEntryOf = (recordId, fieldId) => { asked += 1; return original(recordId, fieldId) }
    sendUpdate(a, setOn(stale, 'amount', 9))
    await until(() => shared(s).amount === 9)
    expect(a.invalidated).toEqual([])
    expect(asked).toBe(0)
  })
})

describe('the holder of a document finds that its record moved on', () => {
  /** A stage whose sync service has the catch-up attached, as the start-up code does behind the switch. */
  async function attached(mergeWindowMs = 30): Promise<{ s: Stage; catchUp: YjsCatchUp }> {
    const opened = await open(mergeWindowMs)
    opened.s.sync.setCatchUp(opened.catchUp)
    return opened
  }
  /** Somebody else wrote the record: its data, its next version, and what the write left behind. */
  function written(s: Stage, data: Record<string, unknown>, left: { revision?: { action: string; source: string; changedFieldIds: string[] }; marker?: string }): number {
    const version = (s.world.versions.get(RECORD) ?? 1) + 1
    s.world.records.set(RECORD, data)
    s.world.versions.set(RECORD, version)
    if (left.revision) s.world.revisions.push({ version, ...left.revision })
    if (left.marker) s.world.markers.push({ version, kind: left.marker })
    return version
  }
  const byAutomation = (...changedFieldIds: string[]) => ({ revision: { action: 'update', source: 'automation', changedFieldIds } })
  const movementReads = (s: Stage) => s.world.documents.lockLog.filter((entry) => entry === `readMovement:${RECORD}`).length

  it('an automation updated a field nobody is changing: at the next round the value is in the document and with every editor, the document stands on the new version, and nobody opens the record again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    const mark = s.sync.writeMark(RECORD)
    written(s, { ...START, amount: 12 }, byAutomation('amount'))

    await s.sync.heartbeat()

    expect(shared(s).amount).toBe(12)
    await until(() => a.fields().amount === 12 && b.fields().amount === 12)
    expect(s.sync.versionForRecordWrite(RECORD, mark)).toBe(2)
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
    expect(movementReads(s)).toBe(1)
    // The next round finds the record where the document stands, and reads nothing more.
    await s.sync.heartbeat()
    expect(movementReads(s)).toBe(1)
    // The editor writes on: its record write expects the version the document caught up to.
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => s.world.patches.length === 1)
    expect(s.world.expectedVersions).toEqual([2])
    expect(a.invalidated).toEqual([])
  })

  it('after the holder caught up and nobody has written since, the document is given up when it is quiet. What is stored still names the version the document was opened on, so the next open does not load it: it builds a new document from the record, which holds the value. A copy of the earlier document is not taken any more, and its holder opens the record again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const earlier = a.subscribed[0].generation
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    await s.sync.heartbeat()
    await until(() => a.fields().amount === 12)
    expect(a.invalidated).toEqual([])
    // The editor goes away with its copy; nobody writes; the document is given up.
    const copy = new Y.Doc()
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(a.doc))
    a.socket.disconnect()
    await until(() => s.adapter.getMetrics().activeSocketCount === 0)
    expect(await s.sync.releaseDoc(RECORD)).toBe('released')
    expect(s.world.documents.control.get(RECORD)?.baseVersion).toBe(1)
    expect(s.world.versions.get(RECORD)).toBe(2)

    const b = await editor(s, 'b')
    expect(b.subscribed[0].generation).not.toBe(earlier)
    expect(b.fields()).toMatchObject({ amount: 12 })
    // The editor comes back with the copy it held and says which document that copy is of.
    const back = await editor(s, 'a', { doc: copy, subscribe: { protocol: 1, generation: earlier }, expectSubscribed: false })
    expect(back.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(back.subscribed).toEqual([])
  })

  it('several automation updates and a lock in between: all of it is taken in at once', async () => {
    const { s } = await attached()
    const a = await editor(s, 'creator')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    Object.assign(s.world.lock, { locked: true, lockedBy: 'locker' })
    written(s, { ...START, amount: 12 }, { marker: 'lock' })
    written(s, { ...START, amount: 30, flag: true }, byAutomation('amount', 'flag'))
    await s.sync.heartbeat()
    expect(shared(s)).toMatchObject({ amount: 30, flag: true })
    expect(s.sync.lockOf(RECORD)).toMatchObject({ locked: true, lockedBy: 'locker' })
    expect(s.sync.versionForRecordWrite(RECORD, s.sync.writeMark(RECORD))).toBe(4)
    expect(a.invalidated).toEqual([])
  })

  it('somebody wrote the record the ordinary way: the document ends and every editor opens the record again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, { revision: { action: 'update', source: 'rest', changedFieldIds: ['amount'] } })
    await s.sync.heartbeat()
    await until(() => a.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
  })

  it('a write that left neither a revision nor a marker: the document ends', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, {})
    await s.sync.heartbeat()
    await until(() => a.invalidated.length === 1)
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
  })

  it('an automation updated a field that has a change of an editor waiting: the document ends', async () => {
    const { s } = await attached(5_000)
    const a = await editor(s, 'a')
    sendUpdate(a, setValue(a, 'amount', 9))
    await until(() => shared(s).amount === 9)
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    await s.sync.heartbeat()
    await until(() => a.invalidated.length === 1)
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12 })
  })

  it('somebody subscribes: the document catches up before it is handed out, and the subscriber gets it with the value', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    const b = await editor(s, 'b')
    expect(b.fields().amount).toBe(12)
    await until(() => a.fields().amount === 12)
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
  })

  it('a lock landed: the document follows it, and a change of somebody who is neither locker nor creator is refused as locked from then on', async () => {
    const { s } = await attached()
    const other = await editor(s, 'editor')
    Object.assign(s.world.lock, { locked: true, lockedBy: 'locker' })
    written(s, { ...START }, { marker: 'lock' })
    await s.sync.heartbeat()
    expect(other.invalidated).toEqual([])
    expect(s.sync.lockOf(RECORD)).toMatchObject({ locked: true, lockedBy: 'locker' })
    sendUpdate(other, setValue(other, 'flag', true))
    await until(() => other.invalidated.length === 1)
    expect(other.invalidated).toEqual([{ recordId: RECORD, reason: 'locked' }])
    expect(shared(s).flag).toBe(false)
  })

  it('what advanced the record cannot be read: nothing is concluded, the document stays, and the failure is counted', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    const failures = s.sync.getMetrics().heldCheckFailureCount
    const earlier = s.world.documents.before
    s.world.documents.before = async (operation, recordId) => {
      if (operation === 'readMovement') throw new Error('connection reset')
      return earlier?.(operation, recordId)
    }
    await s.sync.heartbeat()
    expect(s.sync.getMetrics().heldCheckFailureCount).toBe(failures + 1)
    expect(s.sync.getDoc(RECORD)).toBeDefined()
    expect(shared(s).amount).toBe(7)
    expect(a.invalidated).toEqual([])
    // Readable again: caught up at the next round.
    s.world.documents.before = earlier
    await s.sync.heartbeat()
    expect(shared(s).amount).toBe(12)
  })

  it('a record write of this instance returned while what advanced the record was being read: the read is not believed, and the next round looks again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    const earlier = s.world.documents.after
    s.world.documents.after = (operation, recordId, result) => {
      // A record write that was taken from an earlier document of this record returns now.
      if (operation === 'readMovement') void s.sync.recordWritten(RECORD, { doc: new Y.Doc(), ackedSeq: 0 }, 1)
      return earlier?.(operation, recordId, result)
    }
    await s.sync.heartbeat()
    expect(shared(s).amount).toBe(7)
    expect(s.sync.getDoc(RECORD)).toBeDefined()
    s.world.documents.after = earlier
    await s.sync.heartbeat()
    expect(shared(s).amount).toBe(12)
    expect(a.invalidated).toEqual([])
  })

  it('a record write of this instance is running when what advanced the record has been read: the read is not believed', async () => {
    const { s } = await attached()
    await editor(s, 'a')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    let running = false
    s.sync.setWriteProbe(() => running)
    const earlier = s.world.documents.after
    s.world.documents.after = (operation, recordId, result) => {
      if (operation === 'readMovement') running = true
      return earlier?.(operation, recordId, result)
    }
    await s.sync.heartbeat()
    expect(shared(s).amount).toBe(7)
    expect(s.sync.getDoc(RECORD)).toBeDefined()
    running = false
    s.world.documents.after = earlier
    await s.sync.heartbeat()
    expect(shared(s).amount).toBe(12)
  })

  it('without a catch-up attached the same record ends its document, as before', async () => {
    const { s } = await open()
    s.sync.setCatchUp(null)
    s.bridge.setCatchUp(null)
    const a = await editor(s, 'a')
    s.world.records.set(RECORD, { ...START, amount: 12 })
    s.world.versions.set(RECORD, 2)
    s.world.revisions.push({ version: 2, action: 'update', source: 'automation', changedFieldIds: ['amount'] })
    await s.sync.heartbeat()
    await until(() => a.invalidated.length === 1)
    expect(s.world.documents.lockLog.filter((entry) => entry.startsWith('readMovement'))).toEqual([])
  })
})

describe('a record write of the bridge finds that somebody else wrote the record', () => {
  /** A stage with the catch-up attached to both of its entries, as the start-up code does behind the switch. */
  async function attached(mergeWindowMs = 30): Promise<{ s: Stage; catchUp: YjsCatchUp }> {
    const opened = await open(mergeWindowMs)
    opened.s.sync.setCatchUp(opened.catchUp)
    opened.s.bridge.setCatchUp(opened.catchUp)
    return opened
  }
  function written(s: Stage, data: Record<string, unknown>, revision: { action: string; source: string; changedFieldIds: string[] } | null): void {
    const version = (s.world.versions.get(RECORD) ?? 1) + 1
    s.world.records.set(RECORD, data)
    s.world.versions.set(RECORD, version)
    if (revision) s.world.revisions.push({ version, ...revision })
  }
  const byAutomation = (...changedFieldIds: string[]) => ({ action: 'update', source: 'automation', changedFieldIds })

  it('catches up with an unrelated automation change before applying the inbound edit and writes from the new version', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))

    sendUpdate(a, setValue(a, 'flag', true))

    await until(() => s.world.patches.length === 1)
    const movement = s.world.documents.lockLog.indexOf(`readMovement:${RECORD}`)
    expect(movement).toBeGreaterThanOrEqual(0)
    expect(s.world.documents.lockLog.indexOf(`lockLease:${RECORD}`)).toBeGreaterThan(movement)
    expect(s.world.expectedVersions).toEqual([2])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
    await until(() => shared(s).amount === 12)
    await until(() => a.fields().amount === 12 && b.fields().amount === 12)
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
    // The document stands on the version its own write left, and the next write says so.
    expect(s.sync.versionForRecordWrite(RECORD, s.sync.writeMark(RECORD))).toBe(3)
    sendUpdate(a, setValue(a, 'f9', 1))
    await until(() => s.world.patches.length === 2)
    expect(s.world.expectedVersions).toEqual([2, 3])
    expect(a.invalidated).toEqual([])
  })

  it('after a record write of the editor went on over what an automation wrote, the document is given up when it is quiet, and what is stored names the version that write left: the next open loads the same document. Here the two ways of catching up differ', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const earlier = a.subscribed[0].generation
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => s.world.patches.length === 1 && a.fields().amount === 12)
    await settle(120)
    a.socket.disconnect()
    await until(() => s.adapter.getMetrics().activeSocketCount === 0)
    expect(await s.sync.releaseDoc(RECORD)).toBe('released')
    expect(s.world.documents.control.get(RECORD)?.baseVersion).toBe(3)
    expect(s.world.versions.get(RECORD)).toBe(3)
    const b = await editor(s, 'b')
    expect(b.subscribed[0].generation).toBe(earlier)
    expect(b.fields()).toMatchObject({ amount: 12, flag: true })
  })

  it.each([RECORD, 'rec_another'])('judges a write racing the flush only for the record it holds (%s)', async (askedAbout) => {
    const { s, catchUp } = await attached()
    const a = await editor(s, 'a')
    const judge = vi.spyOn(catchUp, 'judge')
    s.world.mismatchAskedAbout = askedAbout
    const before = s.world.documents.before
    s.world.documents.before = async (operation, id) => {
      await before?.(operation, id)
      if (operation === 'lockLease') written(s, { ...START, amount: 12 }, byAutomation('amount'))
    }
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => s.world.patches.length === 1 || a.invalidated.length === 1)
    if (askedAbout === RECORD) {
      expect(s.world.patches).toHaveLength(1)
      expect(judge).toHaveBeenCalled()
      expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
      expect(a.invalidated).toEqual([])
    } else {
      expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
      expect(judge).not.toHaveBeenCalled()
      expect(s.world.patches).toEqual([])
      expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: false })
    }
    expect(s.world.expectedVersions).toEqual([1])
  })

  it('an automation updated the field the editor is changing: the write is given up, the value of the automation stays in the record, and every editor opens the record again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    sendUpdate(a, setValue(a, 'amount', 9))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12 })
  })

  it('an automation changed a field that already holds a string, which the editor is not touching: that is still a conflict, because the document holds every string as a collaborative text. The write of the editor is given up, its edit is lost, and every editor opens the record again', async () => {
    // A text, a single choice and a date are all stored as strings. This is the common rule
    // "set the status to a value": with the catch-up attached it does not merge.
    const { s } = await attached()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    written(s, { ...START, f2: 'done' }, byAutomation('f2'))
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ f2: 'done', flag: false })
    // Opened again, the document holds what the automation wrote; the edit of the editor is gone.
    const again = await editor(s, 'a')
    expect(again.fields()).toMatchObject({ f2: 'done', flag: false })
  })

  it('the same automation writing the string the field already holds is no conflict: the write of the editor goes on', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START }, byAutomation('f2'))
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => s.world.patches.length === 1)
    expect(a.invalidated).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ f2: 'two', flag: true })
  })

  it('somebody wrote the record the ordinary way: the write is given up and every editor opens the record again', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, { action: 'update', source: 'rest', changedFieldIds: ['amount'] })
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => a.invalidated.length === 1)
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: false })
  })

  it('a change of the field the automation updated arrives while the write runs: the write has committed, the document ends, and the record holds both writes', async () => {
    const { s } = await attached()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    // The record write is held after it was let through and before it returns.
    let release: () => void = () => undefined
    const heldWrite = new Promise<void>((resolve) => { release = resolve })
    const patchRecords = (s.bridge as unknown as { recordWriteService: { patchRecords(input: unknown): Promise<unknown> } }).recordWriteService
    const original = patchRecords.patchRecords.bind(patchRecords)
    patchRecords.patchRecords = async (input: unknown) => {
      written(s, { ...START, amount: 12 }, byAutomation('amount'))
      const result = await original(input)
      await heldWrite
      return result
    }
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => s.world.patches.length === 1)
    // Now a change of the field the automation wrote arrives, by somebody who had not seen it.
    sendUpdate(b, setValue(b, 'amount', 9))
    try {
      await until(() => shared(s).amount === 9)
    } finally { release() }
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
    expect(s.world.patches).toHaveLength(1)
  })

  it('without a catch-up attached to the bridge the same write is given up, as before', async () => {
    const { s } = await open()
    s.sync.setCatchUp(null)
    s.bridge.setCatchUp(null)
    const a = await editor(s, 'a')
    written(s, { ...START, amount: 12 }, byAutomation('amount'))
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => a.invalidated.length === 1)
    expect(s.world.patches).toEqual([])
  })
})

describe('what was taken in is in the stored document', () => {
  it('a later process that loads the document finds the value', async () => {
    const { s, catchUp } = await open()
    await editor(s, 'a')
    expect(catchUp.apply(RECORD, held(s), range(), 2)).toBe('merged')
    s.world.records.set(RECORD, { ...START, amount: 12 })
    s.world.versions.set(RECORD, 2)
    await s.sync.stop()
    const next = new YjsSyncService(persistenceOf(s.world))
    services.push(next)
    const doc = await next.getOrCreateDoc(RECORD)
    expect(fieldsOf(doc).amount).toBe(12)
  })
})

describe('with the switch on, as the start-up code attaches it', () => {
  // These two cases attach nothing by hand: the stage attaches the catch-up to both entries the way
  // the start-up code does, behind the switch. With the switch off they fail.
  it('an automation updates a field the editor is not touching: the record write of the editor goes on, the value of the automation reaches the document and every editor, and nobody opens the record again', async () => {
    const { s } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    s.world.records.set(RECORD, { ...START, amount: 12 })
    s.world.versions.set(RECORD, 2)
    s.world.revisions.push({ version: 2, action: 'update', source: 'automation', changedFieldIds: ['amount'] })

    sendUpdate(a, setValue(a, 'flag', true))

    await until(() => s.world.patches.length === 1)
    await until(() => a.fields().amount === 12 && b.fields().amount === 12)
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 12, flag: true })
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
    expect(s.world.expectedVersions).toEqual([2])
  })

  it('a rule "when the record is updated, update this record" fires again and again after every record write of the editor: the editor keeps writing, nobody opens the record again, and the document holds what the rule wrote', async () => {
    const { s } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    // The rule writes a constant into a field of its own after every write of the bridge, and its
    // own writes set it off again, three times in a row, each one a version of its own.
    let fired = 0
    s.world.afterPatch = (recordId) => {
      for (let round = 0; round < 3; round += 1) {
        const version = (s.world.versions.get(recordId) ?? 1) + 1
        s.world.records.set(recordId, { ...(s.world.records.get(recordId) ?? {}), stamp: 'reviewed' })
        s.world.versions.set(recordId, version)
        s.world.revisions.push({ version, action: 'update', source: 'automation', changedFieldIds: ['stamp'] })
        fired += 1
      }
    }
    for (let step = 1; step <= 4; step += 1) {
      sendUpdate(a, setValue(a, 'amount', 7 + step))
      await until(() => s.world.patches.length === step)
      // Let the bridge finish with this write before the next change is made.
      await until(() => !s.bridge.hasPendingRecord(RECORD))
    }
    expect(fired).toBe(12)
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ amount: 11, stamp: 'reviewed' })
    await until(() => a.fields().stamp === 'reviewed' && b.fields().stamp === 'reviewed')
    expect(shared(s)).toMatchObject({ amount: 11, stamp: 'reviewed' })
    // Before applying each subsequent edit, the adapter caught up with all three rule writes.
    expect(s.world.expectedVersions).toEqual([1, 5, 9, 13])
  })

  it('an automation updates a field while nobody writes: the next round of the holder takes the value into the document, and nobody opens the record again', async () => {
    const { s } = await open()
    const a = await editor(s, 'a')
    s.world.records.set(RECORD, { ...START, amount: 12 })
    s.world.versions.set(RECORD, 2)
    s.world.revisions.push({ version: 2, action: 'update', source: 'automation', changedFieldIds: ['amount'] })
    await s.sync.heartbeat()
    await until(() => a.fields().amount === 12)
    expect(shared(s).amount).toBe(12)
    expect(a.invalidated).toEqual([])
  })

  it('an automation sets a field that already holds a string, as a rule that sets a status does: the write of the editor is given up and every editor opens the record again. This is what the switch does not change', async () => {
    const { s } = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    s.world.records.set(RECORD, { ...START, f2: 'done' })
    s.world.versions.set(RECORD, 2)
    s.world.revisions.push({ version: 2, action: 'update', source: 'automation', changedFieldIds: ['f2'] })
    sendUpdate(a, setValue(a, 'flag', true))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ f2: 'done', flag: false })
  })

  it('the switch is on; the catch-up is built in the start-up code and attached behind the switch only, and no other source file names the switch', () => {
    expect(YJS_CATCH_UP_ENABLED).toBe(true)
    const SRC = join(__dirname, '../../src')
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|js|mjs|cjs)$/.test(name) ? [path] : []
    })
    const code = (text: string): string => text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
    const sources = files(SRC).map((path) => ({ file: relative(SRC, path), text: code(readFileSync(path, 'utf8')) }))
    const naming = (pattern: RegExp): string[] => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort()
    expect(naming(/\bYJS_CATCH_UP_ENABLED\b/)).toEqual(['collab/yjs-catch-up.ts', 'index.ts'])
    expect(naming(/\bcreateYjsCatchUp\b/)).toEqual(['collab/yjs-catch-up.ts', 'index.ts'])
    const startUp = sources.find(({ file }) => file === 'index.ts')!.text
    // Every use of the catch-up in the start-up code stands behind the switch.
    const uses = startUp.split('\n').filter((line) => /\byjsCatchUp\b/.test(line) && !/const yjsCatchUp = createYjsCatchUp\(/.test(line))
    expect(uses.map((line) => line.trim())).toEqual([
      'if (YJS_CATCH_UP_ENABLED) yjsSyncService.setCatchUp(yjsCatchUp)',
      'if (YJS_CATCH_UP_ENABLED) yjsBridge.setCatchUp(yjsCatchUp)',
    ])
    expect(naming(/\.setCatchUp\(/)).toEqual(['index.ts'])
  })
})
