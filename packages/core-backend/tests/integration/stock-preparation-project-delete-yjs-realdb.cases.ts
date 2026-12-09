import * as Y from 'yjs'
import { expect, vi } from 'vitest'
import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { YjsPersistenceAdapter } from '../../src/collab/yjs-persistence-adapter'
import { getYjsRecordOwner, YjsRecordRetiredError } from '../../src/collab/yjs-record-incarnation'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { createYjsInvalidator } from '../../src/collab/yjs-invalidation'
import { getYjsInvalidatorForRoutes, setYjsInvalidatorForRoutes } from '../../src/routes/univer-meta'

type Scope = { tenantId: string; projectNo: string; actor: string }
type Preview = { challengeId: string; verificationCode: string }
type Service = {
  preview(scope: Scope): Promise<Preview>
  confirm(input: Scope & Preview): Promise<unknown>
}

export async function checkRelatedBatchEditYjs(sourceId: string, recordId: string, fieldId: string, patch: () => Promise<void>) {
  const query = poolManager.get().query.bind(poolManager.get())
  const readRecord = async (id: string) =>
    (await query('SELECT data FROM meta_records WHERE id=$1', [id])).rows[0]?.data ?? null
  const restReplica = new YjsSyncService(new YjsPersistenceAdapter(db), readRecord)
  const persistence = new YjsPersistenceAdapter(db)
  const editingReplica = new YjsSyncService(persistence, readRecord)
  const coldReplica = new YjsSyncService(new YjsPersistenceAdapter(db), readRecord)
  const invalidate = createYjsInvalidator({
    syncService: restReplica,
    bridge: { cancelPending: vi.fn() },
    adapter: { notifyInvalidated: vi.fn() },
  })
  const previous = getYjsInvalidatorForRoutes()
  let saved = false
  try {
    await restReplica.getOrCreateDoc(recordId)
    setYjsInvalidatorForRoutes(async (recordIds, owners) => {
      await invalidate(recordIds, owners)
      if (!recordIds.includes(sourceId) || !recordIds.includes(recordId)) return

      // The batch already committed. A second replica saves a snapshot and then an incremental
      // edit before the REST replica finishes processing the dependent lookup.
      const doc = await editingReplica.getOrCreateDoc(recordId)
      const notes = doc.getMap<Y.Text>('fields').get(fieldId)
      if (!notes) throw new Error('The new document did not load the edited note')
      expect.soft(notes.toString()).toBe('dependent REST edit')
      // Persist explicitly so both writes complete before the related invalidation runs.
      doc.transact(() => notes.insert(notes.length, ' + snapshot edit'), 'persistence')
      await persistence.storeSnapshot(recordId, doc)
      const snapshotVector = Y.encodeStateVector(doc)
      doc.transact(() => notes.insert(notes.length, ' + incremental edit'), 'persistence')
      await persistence.storeUpdate(recordId, Y.encodeStateAsUpdate(doc, snapshotVector), getYjsRecordOwner(doc))
      saved = true
    })
    await patch()
    expect(saved).toBe(true)
    const { rows } = await query(
      `SELECT (SELECT count(*)::int FROM meta_record_yjs_states WHERE record_id=$1) AS states,
              (SELECT count(*)::int FROM meta_record_yjs_updates WHERE record_id=$1) AS updates`, [recordId],
    )
    expect.soft(rows[0]).toEqual({ states: 1, updates: 1 })
    const reopened = await coldReplica.getOrCreateDoc(recordId)
    expect(reopened.getMap('fields').get(fieldId)?.toString()).toBe('dependent REST edit + snapshot edit + incremental edit')
  } finally {
    setYjsInvalidatorForRoutes(previous)
    await restReplica.destroy()
    await editingReplica.destroy()
    await coldReplica.destroy()
  }
}

export async function checkProjectDeleteYjs(
  scope: Scope, service: Service, targetId: string, controlId: string, controlSheetId: string,
  recreate: () => Promise<{ sheetId: string; fields: { notes: string } }>,
  recycleAndRestore: (recordId: string) => Promise<void>,
  patch: (sheetId: string, recordId: string, fieldId: string, value: string) => Promise<void>,
  bulkPatch: (sheetId: string, recordId: string, fieldId: string, value: string) => Promise<void>,
) {
  const query = poolManager.get().query.bind(poolManager.get())
  const persistence = new YjsPersistenceAdapter(db)
  const readRecord = async (id: string) =>
    (await query('SELECT data FROM meta_records WHERE id=$1', [id])).rows[0]?.data ?? null
  // Independent caches simulate a browser's worker holding a document across a deletion from another worker.
  const first = new YjsSyncService(persistence)
  const second = new YjsSyncService(new YjsPersistenceAdapter(db), readRecord)
  const retrying = new YjsSyncService(persistence)
  const restWorker = new YjsSyncService(persistence, readRecord)
  const coldWorker = new YjsSyncService(new YjsPersistenceAdapter(db), readRecord)
  const retired = vi.fn()
  first.setRetiredListener(retired)
  const seed = new Y.Doc()
  const control = new Y.Doc()
  const fresh = new Y.Doc()
  const counts = async (id: string) => (await query(
    `SELECT (SELECT count(*)::int FROM meta_record_yjs_states WHERE record_id=$1) AS states,
            (SELECT count(*)::int FROM meta_record_yjs_updates WHERE record_id=$1) AS updates`, [id],
  )).rows[0]
  try {
    seed.getText('field').insert(0, 'old project')
    control.getText('field').insert(0, 'other project')
    for (const [id, doc] of [[targetId, seed], [controlId, control]] as const) {
      await persistence.storeSnapshot(id, doc)
      await persistence.storeUpdate(id, Y.encodeStateAsUpdate(doc))
    }
    const old = await first.getOrCreateDoc(targetId)
    const otherOld = await second.getOrCreateDoc(targetId)
    const staleCache = await restWorker.getOrCreateDoc(targetId)
    expect(old.getText('field').toString()).toBe('old project')
    await retrying.getOrCreateDoc(targetId)
    const failOnce = vi.spyOn(persistence, 'purgeRecords').mockRejectedValueOnce(new Error('synthetic transient persistence failure'))
    try {
      await expect(retrying.invalidateDocs([targetId])).rejects.toThrow('synthetic transient persistence failure')
    } finally {
      failOnce.mockRestore()
    }
    const plan = await service.preview(scope)
    await service.confirm({ ...scope, ...plan })
    expect(await counts(targetId)).toEqual({ states: 0, updates: 0 })
    expect(await counts(controlId)).toEqual({ states: 1, updates: 1 })
    await first.releaseDoc(targetId)
    expect(retired).toHaveBeenCalledWith(targetId)
    expect(await counts(targetId)).toEqual({ states: 0, updates: 0 })

    const { sheetId, fields } = await recreate()
    expect(sheetId).not.toBe(controlSheetId)
    await query('INSERT INTO meta_records (id, sheet_id, data) VALUES ($1,$2,$3)', [targetId, sheetId, {}])
    fresh.getText('field').insert(0, 'replacement')
    fresh.getMap('fields').set(fields.notes, new Y.Text('previous replacement note'))
    await persistence.storeSnapshot(targetId, fresh)
    await persistence.storeUpdate(targetId, Y.encodeStateAsUpdate(fresh))
    await expect(persistence.storeUpdate(targetId, Y.encodeStateAsUpdate(otherOld), getYjsRecordOwner(otherOld)))
      .rejects.toBeInstanceOf(YjsRecordRetiredError)
    // Compaction of the old document must neither replace the new snapshot nor delete its update.
    await second.releaseDoc(targetId)
    expect(await counts(targetId)).toEqual({ states: 1, updates: 1 })
    // The business row is still empty. Reconnecting the quarantined replica must preserve
    // the new generation's persisted edit, including its incremental update.
    const [retryA, retryB] = await Promise.all([retrying.getOrCreateDoc(targetId), retrying.getOrCreateDoc(targetId)])
    expect(retryA).toBe(retryB)
    expect(retryA.getText('field').toString()).toBe('replacement')
    expect(await counts(targetId)).toEqual({ states: 1, updates: 1 })
    const reopened = await first.getOrCreateDoc(targetId)
    expect(reopened).not.toBe(otherOld)
    expect(reopened.getText('field').toString()).toBe('replacement')
    const retained = await second.getOrCreateDoc(controlId)
    expect(retained.getText('field').toString()).toBe('other project')
    await recycleAndRestore(controlId)
    const restored = await second.getOrCreateDoc(controlId)
    expect(restored).not.toBe(retained)
    expect(getYjsRecordOwner(restored)).not.toEqual(getYjsRecordOwner(retained))
    expect(restored.getText('field').toString()).toBe('other project')
    expect(await counts(controlId)).toEqual({ states: 1, updates: 1 })

    await first.releaseDoc(targetId)
    await retrying.releaseDoc(targetId)
    await persistence.storeUpdate(targetId, Y.encodeStateAsUpdate(fresh))
    const secondBeforeRest = await second.getOrCreateDoc(targetId)
    expect(secondBeforeRest.getMap('fields').get(fields.notes)?.toString()).toBe('previous replacement note')
    expect(restWorker.getDoc(targetId)).toBe(staleCache)
    const previous = getYjsInvalidatorForRoutes()
    const invalidate = createYjsInvalidator({
      syncService: restWorker,
      bridge: { cancelPending: vi.fn() },
      adapter: { notifyInvalidated: vi.fn() },
    })
    setYjsInvalidatorForRoutes(invalidate)
    try {
      await patch(sheetId, targetId, fields.notes, 'committed replacement edit')
      const edited = await restWorker.getOrCreateDoc(targetId)
      expect(edited.getMap('fields').get(fields.notes)?.toString()).toBe('committed replacement edit')
      const reopenedOnSecond = await second.getOrCreateDoc(targetId)
      expect.soft(reopenedOnSecond).not.toBe(secondBeforeRest)
      expect.soft(reopenedOnSecond.getMap('fields').get(fields.notes)?.toString()).toBe('committed replacement edit')
      expect(await counts(targetId)).toEqual({ states: 0, updates: 0 })

      // On the next REST edit B releases its old document after commit, before A's post-commit
      // invalidator runs. C opens cold in the same window, so local notifications cannot mask a race.
      let countsAfterRelease: { states: number; updates: number } | undefined
      let coldValue: string | undefined
      setYjsInvalidatorForRoutes(async (recordIds, owners) => {
        await second.releaseDoc(targetId)
        countsAfterRelease = await counts(targetId)
        const cold = await coldWorker.getOrCreateDoc(targetId)
        coldValue = cold.getMap('fields').get(fields.notes)?.toString()
        await coldWorker.releaseDoc(targetId)
        await invalidate(recordIds, owners)
      })
      await bulkPatch(sheetId, targetId, fields.notes, 'latest replacement edit')
      expect.soft(countsAfterRelease).toEqual({ states: 0, updates: 0 })
      expect.soft(coldValue).toBe('latest replacement edit')
      // A's delayed invalidation may evict the old document but must preserve C's new snapshot.
      expect(await counts(targetId)).toEqual({ states: 1, updates: 0 })
      const latestOnRest = await restWorker.getOrCreateDoc(targetId)
      expect(latestOnRest.getMap('fields').get(fields.notes)?.toString()).toBe('latest replacement edit')
    } finally {
      setYjsInvalidatorForRoutes(previous)
    }
    expect(await counts(controlId)).toEqual({ states: 1, updates: 1 })
  } finally {
    await first.destroy()
    await second.destroy()
    await retrying.destroy()
    await restWorker.destroy()
    await coldWorker.destroy()
    for (const doc of [seed, control, fresh]) doc.destroy()
  }
}
