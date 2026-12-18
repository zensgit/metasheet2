import * as Y from 'yjs'
import { expect, vi } from 'vitest'
import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import type { Request } from 'express'
import { PostgresYjsDocumentStore, type YjsDocumentLease } from '../../src/collab/yjs-document-store'
import { getYjsRecordOwner } from '../../src/collab/yjs-record-incarnation'
import { YjsSyncService, YjsDocHeldElsewhereError } from '../../src/collab/yjs-sync-service'
import { YjsRecordBridge } from '../../src/collab/yjs-record-bridge'
import { RecordWriteService, type RecordPatchInput } from '../../src/multitable/record-write-service'
import { deriveCapabilities } from '../../src/multitable/sheet-capabilities'
import { createYjsInvalidator } from '../../src/collab/yjs-invalidation'
import { createRecordWriteHelpers, getYjsInvalidatorForRoutes, setYjsInvalidatorForRoutes } from '../../src/routes/univer-meta'

type Scope = { tenantId: string; projectNo: string; actor: string }
type Preview = { challengeId: string; verificationCode: string }
type Service = {
  preview(scope: Scope): Promise<Preview>
  confirm(input: Scope & Preview): Promise<unknown>
}

const query = (statement: string, values: unknown[]) => poolManager.get().query(statement, values)

async function counts(id: string) {
  const result = await query(`SELECT (SELECT count(*)::int FROM meta_record_yjs_states WHERE record_id=$1) AS states,
    (SELECT count(*)::int FROM meta_record_yjs_updates WHERE record_id=$1) AS updates`, [id])
  return result.rows[0]
}

async function currentLease(recordId: string): Promise<YjsDocumentLease> {
  const { rows } = await query('SELECT epoch, owner_instance, claim_token, record_binding FROM meta_record_yjs_control WHERE record_id=$1', [recordId])
  expect(rows).toHaveLength(1)
  expect(typeof rows[0].record_binding).toBe('string')
  return { recordId, epoch: rows[0].epoch, owner: rows[0].owner_instance, claim: rows[0].claim_token,
    incarnation: rows[0].record_binding === 'legacy' ? null : rows[0].record_binding }
}

function replica() { return new YjsSyncService(new PostgresYjsDocumentStore(db)) }

async function storedUpdate(id: string, service?: YjsSyncService) {
  await vi.waitFor(async () => {
    expect(await counts(id)).toEqual({ states: 1, updates: 1 })
    if (service) {
      const { rows } = await query('SELECT written_seq FROM meta_record_yjs_control WHERE record_id=$1', [id])
      expect(service.writeMark(id)?.ackedSeq).toBe(Number(rows[0].written_seq))
    }
  }, { timeout: 5_000 })
}

export async function checkRelatedBatchEditYjs(sourceId: string, recordId: string, fieldId: string, patch: () => Promise<void>) {
  const rest = replica()
  const editor = replica()
  const cold = replica()
  const invalidate = createYjsInvalidator({ syncService: rest, bridge: { cancelPending: vi.fn() }, adapter: { notifyInvalidated: vi.fn() } })
  const previous = getYjsInvalidatorForRoutes()
  let saved = false
  try {
    const before = await rest.getOrCreateDoc(recordId)
    const old = getYjsRecordOwner(before)!
    setYjsInvalidatorForRoutes(async (ids, owners) => {
      await invalidate(ids, owners)
      if (!ids.includes(sourceId) || !ids.includes(recordId) || saved) return
      const first = await editor.getOrCreateDoc(recordId)
      const notes = first.getMap<Y.Text>('fields').get(fieldId)!
      expect(notes.toString()).toBe('dependent REST edit')
      notes.insert(notes.length, ' + snapshot edit')
      await storedUpdate(recordId, editor)
      expect(await editor.releaseDoc(recordId)).toBe('released')
      const active = await editor.getOrCreateDoc(recordId)
      const text = active.getMap<Y.Text>('fields').get(fieldId)!
      text.insert(text.length, ' + incremental edit')
      await storedUpdate(recordId, editor)
      const lease = await currentLease(recordId)
      await editor.invalidateDocs([recordId], [old])
      expect(await currentLease(recordId)).toEqual(lease)
      expect(await counts(recordId)).toEqual({ states: 1, updates: 1 })
      await expect(cold.getOrCreateDoc(recordId)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
      expect(cold.getDoc(recordId)).toBeUndefined()
      expect(await editor.releaseDoc(recordId)).toBe('released')
      expect(await counts(recordId)).toEqual({ states: 1, updates: 0 })
      expect((await cold.getOrCreateDoc(recordId)).getMap('fields').get(fieldId)?.toString())
        .toBe('dependent REST edit + snapshot edit + incremental edit')
      saved = true
    })
    await patch()
    expect(saved).toBe(true)
  } finally {
    setYjsInvalidatorForRoutes(previous)
    await Promise.all([rest.destroy(), editor.destroy(), cold.destroy()])
  }
}

export async function checkProjectDeleteYjs(
  scope: Scope, service: Service, targetId: string, controlId: string, controlSheetId: string, controlField: string,
  recreate: () => Promise<{ sheetId: string; fields: { notes: string } }>,
  recycleAndRestore: (recordId: string) => Promise<void>,
  patch: (sheetId: string, recordId: string, fieldId: string, value: string) => Promise<void>,
  bulkPatch: (sheetId: string, recordId: string, fieldId: string, value: string) => Promise<void>,
) {
  const store = new PostgresYjsDocumentStore(db)
  const first = new YjsSyncService(store)
  const control = replica()
  const replacement = replica()
  const cold = replica()
  const previous = getYjsInvalidatorForRoutes()
  const retired = vi.fn()
  first.setRetiredListener(retired)
  const pool = poolManager.get()
  const permissions = ['multitable:read', 'multitable:write']
  const helpers = createRecordWriteHelpers({ user: { id: scope.actor, perms: permissions } } as unknown as Request, pool)
  const writer = new RecordWriteService(pool, new EventBus(), helpers)
  const fieldRows = await query('SELECT id,name,type,property,"order" FROM meta_fields WHERE sheet_id=$1 AND id=$2', [controlSheetId, controlField])
  expect(fieldRows.rows).toHaveLength(1)
  const fields = fieldRows.rows as RecordPatchInput['fields']
  const bridge = new YjsRecordBridge(control, writer, async (id, patchValues, actorId) => ({
    sheetId: controlSheetId, actorId, source: 'yjs-bridge',
    changesByRecord: new Map([[id, Object.entries(patchValues).map(([fieldId, value]) => ({ fieldId, value }))]]),
    fields, visiblePropertyFields: fields, visiblePropertyFieldIds: new Set([controlField]), attachmentFields: [],
    fieldById: new Map([[controlField, { type: fields[0].type, readOnly: false, hidden: false }]]),
    capabilities: deriveCapabilities(permissions, false), access: { userId: actorId, permissions, isAdminRole: false },
  }), { mergeWindowMs: 60_000, maxDelayMs: 60_000 }, () => scope.actor)
  try {
    const other = await control.getOrCreateDoc(controlId)
    bridge.observe(controlId, other)
    other.transact(() => other.getMap('fields').set(controlField, new Y.Text('other project')), 'control-editor')
    // Take the write mark after the store has acknowledged this edit.
    await storedUpdate(controlId, control)
    await bridge.drain()
    await vi.waitFor(async () => {
      expect((await query('SELECT data ->> $2::text AS value FROM meta_records WHERE id=$1', [controlId, controlField])).rows[0]?.value)
        .toBe('other project')
      const { rows } = await query('SELECT written_seq = confirmed_seq AS clean FROM meta_record_yjs_control WHERE record_id=$1', [controlId])
      expect(rows[0]?.clean).toBe(true)
    }, { timeout: 5_000 })
    const oldControlOwner = getYjsRecordOwner(other)
    other.getText('unconfirmed').insert(0, 'only in the document')
    await vi.waitFor(async () => {
      const { rows } = await query('SELECT written_seq > confirmed_seq AS dirty FROM meta_record_yjs_control WHERE record_id=$1', [controlId])
      expect(rows[0]?.dirty).toBe(true)
    })
    expect(await counts(controlId)).toEqual({ states: 1, updates: 2 })
    const old = await first.getOrCreateDoc(targetId)
    old.getText('field').insert(0, 'old project')
    await storedUpdate(targetId)
    const stale = await currentLease(targetId)
    const bytes = Y.encodeStateAsUpdate(old)
    const staleVector = Y.encodeStateVector(old)
    const owner = getYjsRecordOwner(old)!
    const plan = await service.preview(scope)
    await service.confirm({ ...scope, ...plan })
    expect(await counts(targetId)).toEqual({ states: 0, updates: 0 })
    expect(await counts(controlId)).toEqual({ states: 1, updates: 2 })
    expect(await first.isCurrentDocument(targetId, old)).toBe(false)
    expect(retired.mock.calls).toEqual([[targetId]])
    // X14: even before a successor claims, a deleted target accepts no bytes.
    expect.soft(await store.appendUpdate(stale, bytes)).toBeNull()
    expect.soft(await counts(targetId)).toEqual({ states: 0, updates: 0 })
    const rebuilt = await recreate()
    expect(rebuilt.sheetId).not.toBe(controlSheetId)
    await query('INSERT INTO meta_records (id, sheet_id, data) VALUES ($1,$2,$3)', [targetId, rebuilt.sheetId, { [rebuilt.fields.notes]: 'replacement' }])
    const fresh = await replacement.getOrCreateDoc(targetId)
    expect(getYjsRecordOwner(fresh)).not.toEqual(owner)
    expect(fresh.getMap('fields').get(rebuilt.fields.notes)?.toString()).toBe('replacement')
    fresh.getText('field').insert(0, 'new-generation edit')
    await storedUpdate(targetId)
    expect(await store.appendUpdate(stale, bytes)).toBeNull()
    expect(await store.release(stale, { state: bytes, stateVector: staleVector, quietSeq: 2 })).toBe('stale')
    await replacement.invalidateDocs([targetId], [owner])
    expect(replacement.getDoc(targetId)).toBe(fresh)
    expect(await counts(targetId)).toEqual({ states: 1, updates: 1 })
    // Pause an actual bridge patch before the business transaction. It already carries the
    // old document's lease and physical owner when the same record id is restored.
    const patchRecords = writer.patchRecords.bind(writer)
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    const pending = vi.spyOn(writer, 'patchRecords').mockImplementationOnce(async input => {
      await gate
      return patchRecords(input)
    })
    const refused = vi.fn()
    bridge.setRefusalHandler(refused)
    try {
      other.transact(() => other.getMap('fields').set(controlField, new Y.Text('late old edit')), 'control-editor')
      void bridge.drain()
      await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(1))
      await recycleAndRestore(controlId)
      const restored = await control.getOrCreateDoc(controlId)
      expect(restored).not.toBe(other)
      expect(getYjsRecordOwner(restored)).not.toEqual(oldControlOwner)
      expect(restored.getMap('fields').get(controlField)?.toString()).toBe('other project')
      expect(restored.getText('unconfirmed').toString()).toBe('')
      resume()
      await bridge.drain()
      expect(refused).toHaveBeenCalledWith(controlId, expect.objectContaining({ name: 'YjsDocumentNotCurrentError' }), oldControlOwner)
      const value = await query('SELECT data ->> $2::text AS value FROM meta_records WHERE id=$1', [controlId, controlField])
      expect(value.rows[0]?.value).toBe('other project')
    } finally {
      resume()
      await bridge.drain()
      pending.mockRestore()
    }
    expect(await counts(controlId)).toEqual({ states: 1, updates: 0 })

    const invalidate = createYjsInvalidator({ syncService: replacement, bridge: { cancelPending: vi.fn() }, adapter: { notifyInvalidated: vi.fn() } })
    setYjsInvalidatorForRoutes(invalidate)
    await patch(rebuilt.sheetId, targetId, rebuilt.fields.notes, 'committed replacement edit')
    const edited = await replacement.getOrCreateDoc(targetId)
    expect(edited).not.toBe(fresh)
    expect(edited.getMap('fields').get(rebuilt.fields.notes)?.toString()).toBe('committed replacement edit')
    let saved = false
    setYjsInvalidatorForRoutes(async (ids, owners) => {
      await replacement.releaseDoc(targetId)
      expect.soft(await counts(targetId)).toEqual({ states: 0, updates: 0 })
      const latest = await cold.getOrCreateDoc(targetId)
      expect(latest.getMap('fields').get(rebuilt.fields.notes)?.toString()).toBe('latest replacement edit')
      latest.getText('field').insert(0, 'cold incremental')
      await storedUpdate(targetId)
      await invalidate(ids, owners)
      expect(await counts(targetId)).toEqual({ states: 1, updates: 1 })
      expect(cold.getDoc(targetId)).toBe(latest)
      saved = true
    })
    await bulkPatch(rebuilt.sheetId, targetId, rebuilt.fields.notes, 'latest replacement edit')
    expect(saved).toBe(true)
    expect(await counts(controlId)).toEqual({ states: 1, updates: 0 })
  } finally {
    setYjsInvalidatorForRoutes(previous)
    bridge.destroy()
    await Promise.all([first.destroy(), control.destroy(), replacement.destroy(), cold.destroy()])
  }
}
