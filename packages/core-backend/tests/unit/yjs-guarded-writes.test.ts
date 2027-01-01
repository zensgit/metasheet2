/**
 * Realtime record editing: a change is authorized before it reaches the shared document, every
 * contributor of a merged write is checked again before it is persisted, and a refused write
 * invalidates the document generation. Real Socket.IO transport, the real sync protocol library,
 * the real sync service, bridge, adapter and invalidator; the record store and the persisted
 * document state are in memory so a test can read back exactly what was kept.
 */
import * as encoding from 'lib0/encoding'
import * as syncProtocol from 'y-protocols/sync'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import * as orgMode from '../../src/org/multi-org-mode'
import { YjsDocUnavailableError, YjsSyncService } from '../../src/collab/yjs-sync-service'
import { stageYjsUpdate } from '../../src/collab/yjs-websocket-adapter'
import { SESSION_ENDED_EVENT } from '../../src/realtime-authz/protected-connections'
import { bindVerifiedSessionClaims } from '../../src/realtime-authz/session-binding'
import {
  REVALIDATION,
  allow,
  collect,
  connectClient,
  once,
  settle,
  until,
} from '../helpers/realtime-protection-harness'

import {
  RECORD,
  change,
  createWorld,
  editor,
  fieldsOf,
  persistenceOf,
  requestMissing,
  sendAsSyncMessage,
  sendUpdate,
  shared,
  stage,
  teardown,
  type Stage,
} from '../helpers/yjs-realtime-stage'

let current: Stage | null = null

afterEach(async () => {
  if (!current) return
  await teardown(current)
  current = null
})

describe('staging an update on an isolated copy', () => {
  function base(): Y.Doc {
    const doc = new Y.Doc()
    const text = new Y.Text()
    text.insert(0, 'one')
    doc.getMap('fields').set('f1', text)
    doc.getMap('fields').set('n1', 5 as never)
    return doc
  }
  function fork(doc: Y.Doc): Y.Doc {
    const copy = new Y.Doc()
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
    return copy
  }
  function diff(from: Y.Doc, mutate: (doc: Y.Doc) => void): Uint8Array {
    const copy = fork(from)
    const before = Y.encodeStateVector(copy)
    mutate(copy)
    return Y.encodeStateAsUpdate(copy, before)
  }

  it('names the fields an update touches and leaves the shared document untouched', () => {
    const doc = base()
    const before = Y.encodeStateAsUpdate(doc)
    expect(stageYjsUpdate(doc, diff(doc, (copy) => (copy.getMap('fields').get('f1') as Y.Text).insert(3, '!')))).toEqual({ kind: 'fields', fieldIds: ['f1'] })
    expect(stageYjsUpdate(doc, diff(doc, (copy) => copy.getMap('fields').set('n1', 6 as never)))).toEqual({ kind: 'fields', fieldIds: ['n1'] })
    expect(stageYjsUpdate(doc, diff(doc, (copy) => {
      copy.getMap('fields').set('n1', 7 as never)
      const text = new Y.Text()
      text.insert(0, 'new')
      copy.getMap('fields').set('f2', text)
    }))).toEqual({ kind: 'fields', fieldIds: ['f2', 'n1'] })
    expect(stageYjsUpdate(doc, diff(doc, (copy) => copy.getMap('fields').delete('f1')))).toEqual({ kind: 'fields', fieldIds: ['f1'] })
    // Replacing a text value names its field once, whatever happens to the replaced value.
    expect(stageYjsUpdate(doc, diff(doc, (copy) => {
      const text = new Y.Text()
      text.insert(0, 'replaced')
      copy.getMap('fields').set('f1', text)
    }))).toEqual({ kind: 'fields', fieldIds: ['f1'] })
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before)
  })

  it('reads an update that changes nothing as a no-op', () => {
    const doc = base()
    expect(stageYjsUpdate(doc, Y.encodeStateAsUpdate(fork(doc)))).toEqual({ kind: 'noop' })
    expect(stageYjsUpdate(doc, Y.encodeStateAsUpdate(new Y.Doc()))).toEqual({ kind: 'noop' })
  })

  it('cannot attribute an update that changes anything other than a record field', () => {
    const doc = base()
    expect(stageYjsUpdate(doc, diff(doc, (copy) => copy.getMap('other').set('x', 1 as never)))).toEqual({ kind: 'undeterminable' })
    expect(stageYjsUpdate(doc, diff(doc, (copy) => copy.getArray('list').push([1])))).toEqual({ kind: 'undeterminable' })
    expect(stageYjsUpdate(doc, diff(doc, (copy) => {
      const nested = new Y.Map()
      copy.getMap('fields').set('f3', nested as never)
      nested.set('inner', 1 as never)
    })).kind).not.toBe('noop')
    expect(stageYjsUpdate(doc, new Uint8Array([1, 2, 3, 4, 5]))).toEqual({ kind: 'undeterminable' })
  })

  it('cannot attribute an update that depends on state the document does not have', () => {
    const doc = base()
    const ahead = fork(doc)
    ;(ahead.getMap('fields').get('f1') as Y.Text).insert(3, 'A')
    const before = Y.encodeStateVector(ahead)
    ;(ahead.getMap('fields').get('f1') as Y.Text).insert(4, 'B')
    expect(stageYjsUpdate(doc, Y.encodeStateAsUpdate(ahead, before))).toEqual({ kind: 'undeterminable' })
  })
})

describe('a change is authorized before it reaches the shared document', () => {
  it.each(['yjs:update', 'sync-step-2', 'sync-update'] as const)('rejects a whole invalid %s packet only for its sender, leaving historical fields alone', async (form) => {
    const s = current = await stage()
    s.adapter.setFieldWriteChecker(async (_user, _record, _ids, types) => {
      types?.set('f1', 'date')
      return true
    })
    // The existing value of f1 is not a date. An unrelated legal edit must still work.
    const writer = await editor(s, 'writer')
    const other = await editor(s, 'other')
    sendUpdate(other, change(other, 'f2', 'valid'))
    await until(() => shared(s).f2 === 'valid')
    const before = Y.encodeStateVector(writer.doc)
    writer.doc.transact(() => {
      const fields = writer.doc.getMap('fields')
      fields.set('f1', form === 'sync-update' ? '2024-02-29' : '2023-02-29')
      fields.set('f2', form === 'sync-update' ? 'bad\u0000text' : 'also refused')
    })
    const update = Y.encodeStateAsUpdate(writer.doc, before)
    if (form === 'yjs:update') sendUpdate(writer, update)
    else sendAsSyncMessage(writer, update, form === 'sync-step-2' ? 'step2' : 'update')
    await until(() => writer.errors.length > 0 || shared(s).f1 !== 'one')
    expect(writer.errors).toEqual([{ recordId: RECORD, code: 'VALIDATION_ERROR', message: 'Invalid change. Reopen the record.' }])
    expect(writer.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    await until(() => s.world.records.get(RECORD)?.f2 === 'valid')
    expect(shared(s)).toEqual({ f1: 'one', f2: 'valid' })
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'valid' })
    expect(other.received).toEqual([])
    expect(other.invalidated).toEqual([])
    expect(s.world.updates.get(RECORD)).toHaveLength(1)
  })

  it('checks the merged day after another editor changes the year during the field check', async () => {
    const s = current = await stage()
    s.world.records.set(RECORD, { f1: '2024-01-29', f2: 'two' })
    const first = await editor(s, 'first')
    const second = await editor(s, 'second')
    let waiting = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    s.adapter.setFieldWriteChecker(async (user, _record, _ids, types) => {
      types?.set('f1', 'date')
      if (user === 'second') {
        waiting = true
        await gate
      }
      return true
    })
    function replaceDigit(target: typeof first, index: number, digit: string) {
      const before = Y.encodeStateVector(target.doc)
      const text = target.doc.getMap('fields').get('f1') as Y.Text
      target.doc.transact(() => {
        text.delete(index, 1)
        text.insert(index, digit)
      })
      sendUpdate(target, Y.encodeStateAsUpdate(target.doc, before))
    }
    try {
      replaceDigit(second, 6, '2')
      await until(() => waiting)
      replaceDigit(first, 3, '3')
      await until(() => shared(s).f1 === '2023-01-29')
    } finally {
      release()
    }
    await until(() => second.errors.length > 0 || shared(s).f1 === '2023-02-29')
    expect(second.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(first.invalidated).toEqual([])
    expect(shared(s).f1).toBe('2023-01-29')
    await until(() => s.world.records.get(RECORD)?.f1 === '2023-01-29')
  })

  it('a writer changes a field: applied, persisted, relayed and written to the record (control)', async () => {
    const s = current = await stage()
    const writer = await editor(s, 'writer')
    const reader = await editor(s, 'reader')
    s.world.readOnlyUsers.add('reader')
    sendUpdate(writer, change(writer, 'f1', 'changed'))
    await until(() => reader.fields().f1 === 'changed')
    expect(shared(s).f1).toBe('changed')
    await until(() => s.world.records.get(RECORD)?.f1 === 'changed')
    expect(s.world.updates.get(RECORD)).toHaveLength(1)
    expect(writer.errors).toEqual([])
  })

  it.each(['yjs:update', 'sync-step-2', 'sync-update'] as const)('a user who may only read cannot write through %s', async (form) => {
    const s = current = await stage()
    const writer = await editor(s, 'writer')
    const reader = await editor(s, 'reader')
    s.world.readOnlyUsers.add('reader')
    const update = change(reader, 'f1', 'forged')
    if (form === 'yjs:update') sendUpdate(reader, update)
    else sendAsSyncMessage(reader, update, form === 'sync-step-2' ? 'step2' : 'update')
    await until(() => reader.errors.length === 1)
    await settle(150)
    expect(reader.errors[0]).toMatchObject({ code: 'FORBIDDEN' })
    expect(reader.invalidated).toHaveLength(1)
    expect(shared(s).f1).toBe('one')
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
    expect(writer.received).toEqual([])
    expect(writer.fields().f1).toBe('one')
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'two' })
    expect(s.world.patches).toEqual([])
    // Control on the same record: the writer still writes and its change is kept.
    sendUpdate(writer, change(writer, 'f2', 'kept'))
    await until(() => shared(s).f2 === 'kept' && s.world.records.get(RECORD)?.f2 === 'kept')
  })

  it('a user restricted on one field writes the others and not that one', async () => {
    const s = current = await stage()
    const limited = await editor(s, 'limited')
    const other = await editor(s, 'other')
    s.world.forbiddenFields.set('limited', new Set(['f2']))
    sendUpdate(limited, change(limited, 'f1', 'allowed'))
    await until(() => other.fields().f1 === 'allowed')
    sendUpdate(limited, change(limited, 'f2', 'forbidden'))
    await until(() => limited.errors.length === 1)
    await settle(150)
    expect(shared(s)).toMatchObject({ f1: 'allowed', f2: 'two' })
    expect(other.fields().f2).toBe('two')
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'allowed', f2: 'two' })
  })

  it('write access is read for every change, not remembered from the subscription', async () => {
    const s = current = await stage()
    const user = await editor(s, 'user')
    const other = await editor(s, 'other')
    sendUpdate(user, change(user, 'f1', 'first'))
    await until(() => other.fields().f1 === 'first' && s.world.records.get(RECORD)?.f1 === 'first')
    s.world.readOnlyUsers.add('user')
    sendUpdate(user, change(user, 'f1', 'second'))
    await until(() => user.errors.length === 1)
    await settle(150)
    expect(shared(s).f1).toBe('first')
    expect(other.fields().f1).toBe('first')
    expect(s.world.records.get(RECORD)?.f1).toBe('first')
  })

  it('a change that cannot be attributed to record fields is refused, and a malformed message is refused', async () => {
    const s = current = await stage()
    const user = await editor(s, 'user')
    const other = await editor(s, 'other')
    const before = Y.encodeStateVector(user.doc)
    user.doc.getMap('elsewhere').set('x', 1 as never)
    sendUpdate(user, Y.encodeStateAsUpdate(user.doc, before))
    await until(() => user.errors.length === 1)
    user.socket.emit('yjs:message', { recordId: RECORD, data: [0, 9, 1, 2] })
    await until(() => user.errors.length === 2)
    await settle(100)
    expect(user.errors.map((error) => error.code)).toEqual(['FORBIDDEN', 'FORBIDDEN'])
    expect(other.received).toEqual([])
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
    const doc = s.sync.getDoc(RECORD) as Y.Doc
    expect([...doc.share.keys()]).toEqual(['fields'])
  })

  it('the empty second sync step of a reader is not an error', async () => {
    const s = current = await stage()
    s.world.readOnlyUsers.add('reader')
    const reader = await editor(s, 'reader')
    await settle(100)
    expect(reader.errors).toEqual([])
    expect(reader.fields()).toEqual({ f1: 'one', f2: 'two' })
  })

  it('changes of one connection are applied in the order they were sent', async () => {
    const s = current = await stage()
    const user = await editor(s, 'user')
    const other = await editor(s, 'other')
    for (const value of ['a', 'ab', 'abc', 'abcd']) {
      const before = Y.encodeStateVector(user.doc)
      const text = user.doc.getMap('fields').get('f1') as Y.Text
      user.doc.transact(() => { text.delete(0, text.length); text.insert(0, value) }, 'local')
      sendUpdate(user, Y.encodeStateAsUpdate(user.doc, before))
    }
    await until(() => other.fields().f1 === 'abcd')
    expect(user.errors).toEqual([])
    expect(shared(s).f1).toBe('abcd')
  })
})

describe('every contributor of a merged write is checked again before it is persisted', () => {
  it.each([['first', ['a', 'b']], ['second', ['b', 'a']]] as const)('one contributor loses a field before the write: nothing of the batch is written (%s arrival order)', async (_label, order) => {
    const s = current = await stage({ mergeWindowMs: 150 })
    const editors = { a: await editor(s, 'a'), b: await editor(s, 'b') }
    const fieldOf = { a: 'f1', b: 'f2' } as const
    for (const who of order) {
      sendUpdate(editors[who], change(editors[who], fieldOf[who], `by-${who}`))
      await until(() => shared(s)[fieldOf[who]] === `by-${who}`)
    }
    // Both changes are in the shared document and waiting to be written; b loses its field now.
    s.world.forbiddenFields.set('b', new Set(['f2']))
    await until(() => editors.a.invalidated.length === 1 && editors.b.invalidated.length === 1, 2000, 'invalidation of the generation')
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'two' })
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(s.bridge.getMetrics().flushFailureCount).toBe(1)
  })

  it('two contributors with different field permissions, each changing a field it may write, in one window: both changes are written', async () => {
    const s = current = await stage({ mergeWindowMs: 150 })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    // a may not write f2, b may not write f1; each changes only the field it may write.
    s.world.forbiddenFields.set('a', new Set(['f2']))
    s.world.forbiddenFields.set('b', new Set(['f1']))
    sendUpdate(a, change(a, 'f1', 'by-a'))
    sendUpdate(b, change(b, 'f2', 'by-b'))
    await until(() => s.world.records.get(RECORD)?.f1 === 'by-a' && s.world.records.get(RECORD)?.f2 === 'by-b')
    expect(s.world.patches).toHaveLength(1)
    expect(s.world.patches[0].fields).toEqual({ f1: 'by-a', f2: 'by-b' })
    expect(a.invalidated).toEqual([])
    expect(b.invalidated).toEqual([])
    expect(s.bridge.getMetrics().flushFailureCount).toBe(0)
  })

  it('a field changed by two contributors, one of whom may no longer write it: nothing of the batch is written', async () => {
    const s = current = await stage({ mergeWindowMs: 200 })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    sendUpdate(a, change(a, 'f2', 'a-other-field'))
    sendUpdate(a, change(a, 'f1', 'by-a'))
    await until(() => b.fields().f1 === 'by-a')
    sendUpdate(b, change(b, 'f1', 'by-b-on-top'))
    await until(() => shared(s).f1 === 'by-b-on-top')
    s.world.forbiddenFields.set('b', new Set(['f1']))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1, 2000, 'invalidation of the generation')
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'two' })
  })

  it('all contributors still authorized: both changes are written (control)', async () => {
    const s = current = await stage({ mergeWindowMs: 150 })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    sendUpdate(a, change(a, 'f1', 'by-a'))
    sendUpdate(b, change(b, 'f2', 'by-b'))
    await until(() => s.world.records.get(RECORD)?.f1 === 'by-a' && s.world.records.get(RECORD)?.f2 === 'by-b')
    expect(a.invalidated).toEqual([])
    expect(s.world.patches).toHaveLength(1)
  })

  it('a contributor that closed its connection right after editing is still attributed and written', async () => {
    const s = current = await stage({ mergeWindowMs: 150 })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    sendUpdate(a, change(a, 'f1', 'last-words'))
    await until(() => shared(s).f1 === 'last-words')
    a.socket.close()
    await until(() => s.world.records.get(RECORD)?.f1 === 'last-words')
    expect(b.invalidated).toEqual([])
  })

  it('a contribution that cannot be attributed refuses the batch', async () => {
    const s = current = await stage({ mergeWindowMs: 80 })
    const a = await editor(s, 'a')
    await until(() => s.sync.getDoc(RECORD) !== undefined)
    const doc = s.sync.getDoc(RECORD) as Y.Doc
    doc.transact(() => { doc.getMap('fields').set('f1', 'no-origin' as never) }, 'someone-else')
    await until(() => a.invalidated.length === 1)
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'two' })
  })
})

describe('a refused write invalidates the document generation', () => {
  it('an old invalidation keeps the replacement editor subscribed and lets its buffered edit commit', async () => {
    const owner = { recordId: RECORD, incarnation: 'replacement' }
    const s = current = await stage({ owner, mergeWindowMs: 1000, bridgeOptions: { maxDelayMs: 2000 } })
    const writer = await editor(s, 'writer')
    sendUpdate(writer, change(writer, 'f1', 'replacement edit'))
    await until(() => s.bridge.getMetrics().pendingWriteCount === 1)
    const doc = s.sync.getDoc(RECORD)
    await s.invalidate([RECORD], [{ recordId: RECORD, incarnation: null, retired: true }])
    expect(s.sync.getDoc(RECORD)).toBe(doc)
    expect(s.world.updates.get(RECORD)).toHaveLength(1)
    expect(s.bridge.getMetrics().pendingWriteCount).toBe(1)
    await s.bridge.flushAll()
    await until(() => s.world.records.get(RECORD)?.f1 === 'replacement edit')
    expect(writer.invalidated).toEqual([])
    await s.invalidate([RECORD], [{ ...owner, retired: true }])
    await until(() => writer.invalidated.length === 1)
    expect(writer.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(s.world.updates.get(RECORD)).toBeUndefined()
  })
  async function refusedGeneration(): Promise<{ s: Stage }> {
    const s = current = await stage({ mergeWindowMs: 100 })
    const a = await editor(s, 'a')
    sendUpdate(a, change(a, 'f1', 'refused-content'))
    await until(() => shared(s).f1 === 'refused-content')
    await until(() => (s.world.updates.get(RECORD) ?? []).length === 1)
    s.world.forbiddenFields.set('a', new Set(['f1']))
    await until(() => a.invalidated.length === 1)
    return { s }
  }

  it('a new subscription in the same process reads the committed record, not the refused content', async () => {
    const { s } = await refusedGeneration()
    const later = await editor(s, 'later')
    expect(later.fields()).toEqual({ f1: 'one', f2: 'two' })
    // A later authorized change is applied and persisted normally.
    sendUpdate(later, change(later, 'f2', 'after'))
    await until(() => s.world.records.get(RECORD)?.f2 === 'after')
    expect(s.world.records.get(RECORD)?.f1).toBe('one')
  })

  it('a restarted process reads the committed record, not the refused content', async () => {
    const { s } = await refusedGeneration()
    const restarted = new YjsSyncService(persistenceOf(s.world))
    try {
      expect(fieldsOf(await restarted.getOrCreateDoc(RECORD))).toEqual({ f1: 'one', f2: 'two' })
    } finally {
      await restarted.destroy()
    }
  })

  it('a write of the old generation that is still on its way when the generation is retired is not stored, and the next open waits for it', async () => {
    const world = createWorld()
    const sync = new YjsSyncService(persistenceOf(world))
    try {
      const doc = await sync.getOrCreateDoc(RECORD)
      let release: () => void = () => undefined
      world.storeDelay = new Promise<void>((resolve) => { release = resolve })
      doc.getMap('fields').set('f1', 'late' as never)
      // The retirement does not wait for the write: it is stored at once.
      await sync.invalidateDocs([RECORD])
      expect(world.persistenceLog).toEqual([`purge:${RECORD}`])
      // The next open does wait for it: nothing of the earlier document is on its way while it reads.
      let reopened = false
      const reopening = sync.getOrCreateDoc(RECORD).then((next) => {
        reopened = true
        return next
      })
      await settle(30)
      expect(reopened).toBe(false)
      release()
      const next = await reopening
      // The late write found its generation retired: it is nowhere.
      expect(world.persistenceLog).toEqual([`purge:${RECORD}`])
      expect(world.updates.get(RECORD)).toBeUndefined()
      expect(fieldsOf(next)).toEqual({ f1: 'one', f2: 'two' })
    } finally {
      await sync.destroy()
    }
  })

  it('a loader that was already reading the old state does not publish it', async () => {
    const world = createWorld()
    // A stored generation that can be loaded as it is, holding content the record does not have.
    const earlier = new YjsSyncService(persistenceOf(world))
    const stale = await earlier.getOrCreateDoc(RECORD)
    stale.getMap('fields').set('f1', 'stale-generation' as never)
    await settle(10)
    expect(await earlier.releaseDoc(RECORD)).toBe('released')
    await earlier.destroy()

    const sync = new YjsSyncService(persistenceOf(world))
    try {
      // The first open is held after it has claimed and read that generation.
      let release: () => void = () => undefined
      let opens = 0
      const stageAfter = world.documents.after
      world.documents.after = async (operation, recordId, result) => {
        await stageAfter?.(operation, recordId, result)
        if (operation === 'open') {
          opens += 1
          if (opens === 1) await new Promise<void>((resolve) => { release = resolve })
        }
      }
      const loading = sync.getOrCreateDoc(RECORD)
      await settle(30)
      expect(opens).toBe(1)
      await sync.invalidateDocs([RECORD])
      release()
      const doc = await loading
      expect(fieldsOf(doc)).toEqual({ f1: 'one', f2: 'two' })
      // What the first open had claimed was retired, and the record was opened again.
      expect(opens).toBe(2)
      expect(world.persistenceLog.filter((entry) => entry.startsWith('purge'))).toEqual([`purge:${RECORD}`])
    } finally {
      await sync.destroy()
    }
  })

  it('when only the retirement cannot be stored, the next opener builds a new generation itself and never loads the marked one', async () => {
    const world = createWorld()
    const sync = new YjsSyncService(persistenceOf(world))
    try {
      const doc = await sync.getOrCreateDoc(RECORD)
      doc.getMap('fields').set('f1', 'never reached the record' as never)
      await settle(10)
      const marked = world.documents.control.get(RECORD)!
      const stageBefore = world.documents.before
      world.documents.before = async (operation, recordId) => {
        if (operation === 'invalidate') throw new Error('the retirement cannot be stored')
        await stageBefore?.(operation, recordId)
      }
      await expect(sync.invalidateDocs([RECORD])).rejects.toThrow('the retirement cannot be stored')
      // The store still names this instance as the holder of the marked generation, content and all.
      expect(world.documents.control.get(RECORD)).toEqual(marked)
      expect(sync.getMetrics().quarantinedCount).toBe(1)
      // A marked record is not given up either: nothing is stored for it on release or on cleanup.
      expect(await sync.releaseDoc(RECORD)).toBe('dropped')
      await sync.cleanupIdleDocs(-1)
      expect(world.documents.log.filter((entry) => entry.startsWith('release') || entry.startsWith('confirm'))).toEqual([])

      const next = await sync.getOrCreateDoc(RECORD)
      expect(fieldsOf(next)).toEqual({ f1: 'one', f2: 'two' })
      const rebuilt = world.documents.control.get(RECORD)!
      expect(rebuilt.epoch).not.toBe(marked.epoch)
      expect(rebuilt).toMatchObject({ writtenSeq: 1, confirmedSeq: 1, owner: sync.instanceId })
      expect(world.updates.get(RECORD)).toBeUndefined()
      // The mark is gone with the new generation.
      expect(sync.getMetrics().quarantinedCount).toBe(0)
    } finally {
      await sync.destroy()
    }
  })

  it('when the persisted state cannot be removed the record is not served until it can', async () => {
    const s = current = await stage({ mergeWindowMs: 100 })
    const a = await editor(s, 'a')
    sendUpdate(a, change(a, 'f1', 'refused-content'))
    await until(() => (s.world.updates.get(RECORD) ?? []).length === 1)
    s.world.purgeFails = true
    s.world.forbiddenFields.set('a', new Set(['f1']))
    await until(() => a.invalidated.length === 1)
    await expect(s.sync.getOrCreateDoc(RECORD)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    const refused = await editor(s, 'later', { expectSubscribed: false })
    expect(refused.errors[0]).toMatchObject({ code: 'UNAVAILABLE' })
    s.world.purgeFails = false
    const served = await editor(s, 'again')
    expect(served.fields()).toEqual({ f1: 'one', f2: 'two' })
  })
})

describe('realtime protection on the record editing namespace', () => {
  it('switch off: no authority read, the baseline handshake', async () => {
    const s = current = await stage({ protectedMode: false })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    sendUpdate(a, change(a, 'f1', 'x'))
    await until(() => b.fields().f1 === 'x')
    expect(s.harness?.authorityReads).toEqual([])
    expect(s.harness?.connections.size()).toBe(0)
    expect(s.harness?.listener.starts).toBe(0)
  })

  it('switch on: the handshake of an ended session is refused, with a code the client can act on', async () => {
    const s = current = await stage({ protectedMode: true })
    s.harness?.facts.revokedUsers.add('gone')
    const socket = connectClient(`${s.url}/yjs`, 'token:gone')
    s.clients.push(socket)
    const error = await once<Error & { data?: unknown }>(socket, 'connect_error')
    expect(error.data).toEqual({ code: 'SESSION_NOT_CURRENT', retry: false })
    const forged = connectClient(`${s.url}/yjs`, 'forged')
    s.clients.push(forged)
    expect((await once<Error & { data?: unknown }>(forged, 'connect_error')).data).toEqual({ code: 'SESSION_NOT_CURRENT', retry: false })
    // Control: a current session connects, subscribes and syncs.
    const kept = await editor(s, 'kept')
    expect(kept.fields()).toEqual({ f1: 'one', f2: 'two' })
  })

  it('switch on: a session that ended cannot write, receives no relayed change and is closed', async () => {
    const s = current = await stage({ protectedMode: true })
    const kept = await editor(s, 'kept')
    const other = await editor(s, 'other')
    const gone = await editor(s, 'gone')
    s.harness?.facts.revokedUsers.add('gone')

    const closedByWrite = once(gone.socket, 'disconnect')
    const ended = once(gone.socket, SESSION_ENDED_EVENT)
    sendUpdate(gone, change(gone, 'f1', 'after-the-end'))
    expect(await ended).toEqual({ code: 'SESSION_NOT_CURRENT', retry: false })
    await closedByWrite
    await settle(100)
    expect(shared(s).f1).toBe('one')
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
    expect(kept.received).toEqual([])

    sendUpdate(kept, change(kept, 'f2', 'still-works'))
    await until(() => other.fields().f2 === 'still-works')
    expect(gone.received).toEqual([])
  })

  it('switch on: a recipient whose session ended gets no relayed change', async () => {
    const s = current = await stage({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const kept = await editor(s, 'kept')
    const gone = await editor(s, 'gone')
    const closed = once(gone.socket, 'disconnect')
    s.harness?.facts.revokedUsers.add('gone')
    sendUpdate(writer, change(writer, 'f1', 'for-current-sessions'))
    await until(() => kept.fields().f1 === 'for-current-sessions')
    await closed
    expect(gone.received).toEqual([])
    expect(gone.fields().f1).toBe('one')
  })

  it('switch on: a recipient that may no longer read the record gets no relayed change and loses the subscription only', async () => {
    const s = current = await stage({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const kept = await editor(s, 'kept')
    const narrowed = await editor(s, 'narrowed')
    s.world.noReadUsers.add('narrowed')
    sendUpdate(writer, change(writer, 'f1', 'not-for-narrowed'))
    await until(() => kept.fields().f1 === 'not-for-narrowed')
    await until(() => narrowed.errors.length === 1)
    expect(narrowed.received).toEqual([])
    expect(narrowed.socket.connected).toBe(true)
  })

  it('switch on: an idle subscription is dropped once its user may no longer read the record', async () => {
    const s = current = await stage({ protectedMode: true })
    const kept = await editor(s, 'kept')
    const narrowed = await editor(s, 'narrowed')
    s.world.noReadUsers.add('narrowed')
    await s.harness?.connections.sweep()
    await until(() => narrowed.errors.length === 1)
    expect(narrowed.errors[0]).toMatchObject({ code: 'FORBIDDEN' })
    expect(narrowed.socket.connected).toBe(true)
    expect(kept.errors).toEqual([])
    const writer = await editor(s, 'writer')
    sendUpdate(writer, change(writer, 'f1', 'after-narrowing'))
    await until(() => kept.fields().f1 === 'after-narrowing')
    expect(narrowed.received).toEqual([])
  })

  it('switch on: document state is not returned to a session that ended', async () => {
    const s = current = await stage({ protectedMode: true })
    const gone = await editor(s, 'gone')
    const writer = await editor(s, 'writer')
    sendUpdate(writer, change(writer, 'f1', 'secret-after-end'))
    await until(() => shared(s).f1 === 'secret-after-end')
    // `gone` already received that relay; from here on its session is ended.
    s.harness?.facts.revokedUsers.add('gone')
    const messages: unknown[] = []
    gone.socket.on('yjs:message', (message) => messages.push(message))
    const closed = once(gone.socket, 'disconnect')
    const step1 = encoding.createEncoder()
    encoding.writeVarUint(step1, 0)
    syncProtocol.writeSyncStep1(step1, new Y.Doc())
    gone.socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(step1)) })
    await closed
    expect(messages).toEqual([])
  })

  it('switch on: a contributor whose session ended before the write is persisted refuses the batch', async () => {
    const s = current = await stage({ protectedMode: true, mergeWindowMs: 200 })
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    sendUpdate(a, change(a, 'f1', 'by-a'))
    sendUpdate(b, change(b, 'f2', 'by-b'))
    await until(() => shared(s).f1 === 'by-a' && shared(s).f2 === 'by-b')
    s.harness?.facts.revokedUsers.add('b')
    await until(() => a.invalidated.length === 1, 3000)
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toEqual({ f1: 'one', f2: 'two' })
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
  })
})

describe('strict organization checks on the record editing namespace', () => {
  async function open(protectedMode = true): Promise<Stage> {
    vi.spyOn(orgMode, 'isMultiOrgStrict').mockReturnValue(true)
    return current = await stage({
      protectedMode, mergeWindowMs: 250,
      harness: {
        bindCredential(token) {
          const userId = token.slice('token:'.length)
          const tenantId = userId === 'unbound' ? undefined : userId === 'other' ? 'b' : 'a'
          return bindVerifiedSessionClaims({ userId, tenantId }, () => 'standard')
        },
      },
    })
  }

  afterEach(() => { vi.restoreAllMocks() })

  it.each(['off', 'held', 'unbound'])('refuses the handshake when protection is %s or no organization is bound', async (mode) => {
    const s = await open(mode === 'unbound')
    if (mode === 'held') {
      s.harness!.facts.installation = { strictScope: { state: 'unknown' }, enablement: { state: 'unknown' } }
      await s.harness!.protection.refresh()
    }
    const socket = connectClient(`${s.url}/yjs`, mode === 'unbound' ? 'token:unbound' : 'token:writer')
    s.clients.push(socket)
    const errors = collect<Error & { data?: { code: string } }>(socket, 'connect_error')
    await until(() => socket.connected || errors.length > 0 || s.adapter.heldHandshakeCount() > 0)
    expect(errors[0]?.data?.code).toBe(mode === 'unbound' ? 'SESSION_NOT_CURRENT' : 'REALTIME_UNAVAILABLE')
    expect(s.harness!.connections.size()).toBe(0)
  })

  it('keeps every relayed change checked when the protection calls itself the baseline', async () => {
    const s = await open()
    const writer = await editor(s, 'writer')
    const reader = await editor(s, 'reader')
    const revoked = await editor(s, 'revoked')
    vi.spyOn(s.harness!.protection, 'mode').mockReturnValue('baseline')
    s.harness!.facts.revokedUsers.add('revoked')
    sendUpdate(writer, change(writer, 'f1', 'checked'))
    await until(() => reader.fields().f1 === 'checked')
    await settle()
    expect(revoked.fields().f1).not.toBe('checked')
    expect(revoked.received).toEqual([])
  })

  it('takes no note of the field of somebody who may no longer read the record', async () => {
    const s = await open()
    const former = await editor(s, 'writer')
    const other = await editor(s, 'other')
    const snapshots = collect<{ users: Array<{ id: string; fieldIds: string[] }> }>(other.socket, 'yjs:presence')
    const noted = vi.spyOn(s.adapter as unknown as { upsertPresence: (...args: unknown[]) => void }, 'upsertPresence')
    // The permission it got when it opened the record is still cached; the record is read again before anything is noted.
    s.adapter.setAuthChecker(async user => (user === 'writer' ? null : { canRead: true, canWrite: true }))
    former.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f1' })
    await until(() => former.errors.length > 0)
    other.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f2' })
    await until(() => snapshots.some(snapshot => snapshot.users.some(user => user.fieldIds.includes('f2'))))
    expect(noted.mock.calls.map(([, , userId, fieldId]) => [userId, fieldId])).toEqual([['other', 'f2']])
    expect(snapshots.every(snapshot => snapshot.users.every(user => !user.fieldIds.includes('f1')))).toBe(true)
  })

  it('ends existing subscriptions and refuses pending writes when revalidation is turned off', async () => {
    const s = await open()
    const writer = await editor(s, 'writer')
    sendUpdate(writer, change(writer, 'f1', 'pending'))
    await until(() => shared(s).f1 === 'pending')
    delete s.harness!.facts.env[REVALIDATION]
    await s.harness!.protection.refresh()
    await allow(() => !writer.socket.connected || s.world.patches.length > 0)
    expect([writer.socket.connected, s.world.patches]).toEqual([false, []])
    await allow(() => !s.bridge.hasPendingRecord(RECORD))
    expect([s.bridge.hasPendingRecord(RECORD), s.world.patches]).toEqual([false, []])
  })

  it('lets nobody write without an organization, a listener or the two checks, whoever asks', async () => {
    const s = await open()
    const adapter = s.adapter as unknown as {
      mayWrite(userId: string, recordId: string, fieldIds: string[], binding: unknown): Promise<string>
      authChecker: unknown; fieldWriteChecker: unknown
    }
    s.adapter.setAuthChecker(async () => ({ canRead: true, canWrite: true }))
    s.adapter.setFieldWriteChecker(async () => true)
    const bound = bindVerifiedSessionClaims({ userId: 'writer', tenantId: 'a' }, () => 'standard')
    const ask = (binding: unknown = bound) => adapter.mayWrite('writer', RECORD, ['f1'], binding)
    expect(await ask()).toBe('allowed')
    expect([await ask(null), await ask({ ...bound, organizationId: null })]).toEqual(['denied', 'denied'])
    for (const check of ['authChecker', 'fieldWriteChecker'] as const) {
      const set = adapter[check]
      adapter[check] = null
      expect(await ask(), check).toBe('denied')
      adapter[check] = set
    }
    vi.spyOn(s.harness!.protection, 'decision').mockReturnValue({ ...s.harness!.protection.decision(), listenerRequired: false })
    expect(await ask()).toBe('denied')
  })

  it('uses the verified organization for the open, sync, field check, retained writer and save', async () => {
    const s = await open()
    const reads: Array<string | undefined> = []
    const edits: Array<string | undefined> = []
    s.adapter.setAuthChecker(async (_user, _record, org) => {
      reads.push(org)
      return { canRead: true, canWrite: true }
    })
    s.adapter.setFieldWriteChecker(async (_user, _record, _fields, _types, org) => {
      edits.push(org)
      return true
    })
    const writer = await editor(s, 'writer')
    const originId = writer.socket.id!
    const reader = await editor(s, 'reader')
    sendUpdate(writer, change(writer, 'f1', 'accepted'))
    await until(() => reader.fields().f1 === 'accepted')
    writer.socket.close()
    await until(() => s.world.patches.length === 1)
    expect(reads.length).toBeGreaterThan(4)
    expect(new Set(reads)).toEqual(new Set(['a']))
    expect(edits).toEqual(['a', 'a'])
    const contribution = { originId, actorId: 'writer', fieldIds: ['f1'] }
    expect(s.adapter.contributionOrganization([contribution])).toBe('a')
    expect(s.adapter.contributionOrganization([{ ...contribution, actorId: 'reader' }])).toBeUndefined()
    expect(s.adapter.contributionOrganization([{ ...contribution, originId: null }])).toBeUndefined()
  })

  it('does not subscribe when the sheet leaves while its document is loading', async () => {
    const s = await open()
    let release!: () => void
    s.world.loadDelay = new Promise<void>((resolve) => { release = resolve })
    const opening = vi.spyOn(s.sync, 'getOrCreateDoc')
    const socket = connectClient(`${s.url}/yjs`, 'token:reader')
    s.clients.push(socket)
    await once(socket, 'connect')
    const subscribed = collect(socket, 'yjs:subscribed')
    const messages = collect(socket, 'yjs:message')
    const errors = collect<{ code: string }>(socket, 'yjs:error')
    socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: null })
    await until(() => opening.mock.calls.length > 0)
    s.adapter.setAuthChecker(async () => null)
    release()
    await until(() => errors.length + subscribed.length > 0)
    expect(subscribed).toEqual([])
    expect(errors[0].code).toBe('NOT_FOUND')
    expect(messages).toEqual([])
    expect(s.adapter.getPresenceSnapshot(RECORD).users).toEqual([])
  })

  it('does not relay presence from a previous organization when the sheet changes organization', async () => {
    const s = await open()
    const former = await editor(s, 'writer')
    const other = await editor(s, 'other')
    const snapshots = collect<{ users: Array<{ id: string; fieldIds: string[] }> }>(other.socket, 'yjs:presence')
    s.adapter.setAuthChecker(async (user, _record, org) => user === 'other' && org !== 'a'
      ? { canRead: true, canWrite: true } : null)
    former.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f1' })
    await until(() => former.errors.length > 0)
    other.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f2' })
    await until(() => snapshots.some(snapshot => snapshot.users.some(user => user.fieldIds.includes('f2'))))
    expect(snapshots.every(snapshot => snapshot.users.every(user => user.id === 'other'))).toBe(true)
    expect(s.adapter.getPresenceSnapshot(RECORD).users).toEqual([{ id: 'other', fieldIds: ['f2'] }])
  })

  it('shows each organization its own editors only while the record has editors of two', async () => {
    const s = await open()
    const one = await editor(s, 'writer')
    const two = await editor(s, 'other')
    type Snapshot = { users: Array<{ id: string; fieldIds: string[] }> }
    const seen = [collect<Snapshot>(one.socket, 'yjs:presence'), collect<Snapshot>(two.socket, 'yjs:presence')]
    one.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f1' })
    two.socket.emit('yjs:presence', { recordId: RECORD, fieldId: 'f2' })
    await until(() => s.adapter.getPresenceSnapshot(RECORD).users.filter(user => user.fieldIds.length > 0).length === 2)
    expect(s.adapter.getPresenceSnapshot(RECORD, 'a').users).toEqual([{ id: 'writer', fieldIds: ['f1'] }])
    expect(s.adapter.getPresenceSnapshot(RECORD, 'b').users).toEqual([{ id: 'other', fieldIds: ['f2'] }])
    await until(() => seen.every(snapshots => snapshots.length > 0))
    for (const snapshots of seen) expect(snapshots[0]).toMatchObject({ users: expect.any(Array) })
    await until(() => seen.every(snapshots => snapshots.some(snapshot => snapshot.users.some(user => user.fieldIds.length > 0))))
    await settle()
    expect(seen.map(snapshots => [...new Set(snapshots.flatMap(snapshot => snapshot.users.map(user => user.id)))])).toEqual([['writer'], ['other']])
  })

  it('writes nothing of a merged change whose contributors are of two organizations', async () => {
    const s = await open()
    const one = await editor(s, 'writer')
    const two = await editor(s, 'other')
    const originOf = { writer: one.socket.id!, other: two.socket.id! }
    sendUpdate(one, change(one, 'f1', 'of a'))
    sendUpdate(two, change(two, 'f2', 'of b'))
    await until(() => shared(s).f1 === 'of a' && shared(s).f2 === 'of b')
    const of = (actorId: 'writer' | 'other', fieldId: string) => ({ originId: originOf[actorId], actorId, fieldIds: [fieldId] })
    const [first, second] = [of('writer', 'f1'), of('other', 'f2')]
    expect([[first], [second]].map(list => s.adapter.contributionOrganization(list))).toEqual(['a', 'b'])
    expect([[first, second], [second, first]].map(list => s.adapter.contributionOrganization(list))).toEqual([undefined, undefined])
    await until(() => !s.bridge.hasPendingRecord(RECORD))
    expect(s.world.patches).toEqual([])
  })

  it('reads no permission for a connection that has lost its organization, and gives it nothing', async () => {
    const s = await open()
    const socket = connectClient(`${s.url}/yjs`, 'token:reader')
    s.clients.push(socket)
    await once(socket, 'connect')
    const permission = vi.fn(async () => ({ canRead: true, canWrite: true }))
    s.adapter.setAuthChecker(permission)
    const connections = s.harness!.connections
    const read = connections.ensureCurrent.bind(connections)
    vi.spyOn(connections, 'ensureCurrent').mockImplementation(async (who) => {
      const binding = await read(who)
      return binding && { ...binding, organizationId: null }
    })
    const subscribed = collect(socket, 'yjs:subscribed')
    const errors = collect<{ code: string }>(socket, 'yjs:error')
    socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: null })
    await until(() => errors.length + subscribed.length > 0)
    expect(errors).toMatchObject([{ code: 'NOT_FOUND' }])
    expect(subscribed).toEqual([])
    expect(permission).not.toHaveBeenCalled()
  })

  it.each(['update', 'save'])('rejects a change when the sheet has left the organization before %s', async (boundary) => {
    const s = await open()
    const writer = await editor(s, 'writer')
    let moved = boundary === 'update'
    s.adapter.setAuthChecker(async (_user, _record, org) => moved && org === 'a' ? null : { canRead: true, canWrite: true })
    sendUpdate(writer, change(writer, 'f1', 'pending'))
    if (!moved) {
      await until(() => shared(s).f1 === 'pending')
      moved = true
    }
    await until(() => writer.errors.length > 0 || s.bridge.getMetrics().flushFailureCount > 0 || s.world.patches.length > 0)
    expect(s.world.patches).toEqual([])
    expect(s.world.updates.get(RECORD) ?? []).toEqual([])
    expect(shared(s).f1).not.toBe('pending')
  })

  it('sends no invalidation to a former member, even before the next idle sweep', async () => {
    const s = await open()
    const gone = await editor(s, 'writer')
    const kept = await editor(s, 'reader')
    s.harness!.facts.revokedUsers.add('writer')
    s.adapter.notifyInvalidated([RECORD])
    await until(() => kept.invalidated.length > 0)
    expect(gone.invalidated).toEqual([])
    expect(gone.socket.connected).toBe(false)
  })

  it('withholds even the resync notice while the record organization is unknown', async () => {
    const s = await open()
    const writer = await editor(s, 'writer')
    const reader = await editor(s, 'reader')
    s.world.readFailsFor.add('reader')
    sendUpdate(writer, change(writer, 'f1', 'new value'))
    await until(() => s.world.patches.length === 1)
    expect(reader.received).toEqual([])
    expect(reader.invalidated).toEqual([])
    s.world.readFailsFor.delete('reader')
    requestMissing(reader)
    await until(() => reader.fields().f1 === 'new value')
  })
})
