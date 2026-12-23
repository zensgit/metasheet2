import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { YjsPersistenceAdapter } from '../../src/collab/yjs-persistence-adapter'
import { bindYjsRecord, getYjsRecordOwner, retireYjsRecordDocuments, YjsRecordRetiredError } from '../../src/collab/yjs-record-incarnation'
import { YjsRecordBridge } from '../../src/collab/yjs-record-bridge'
import { YjsSyncService, YjsDocHeldElsewhereError } from '../../src/collab/yjs-sync-service'
import { MemoryYjsDocumentStore, createMemoryDocumentWorld } from '../helpers/yjs-memory-document-store'

const recordId = 'record'
function fixture(incarnation: string | null = null) {
  const world = createMemoryDocumentWorld([[recordId, { data: { field: 'authoritative' }, version: 1, incarnation }]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  return { world, store, service }
}

function createTransactionalMockDb() {
  const snapshotChain = {
    values: vi.fn().mockReturnThis(),
    onConflict: vi.fn().mockImplementation((fn: any) => {
      fn({
        column: vi.fn().mockReturnValue({
          doUpdateSet: vi.fn().mockReturnValue(snapshotChain),
        }),
      })
      return snapshotChain
    }),
    execute: vi.fn().mockResolvedValue([]),
  }

  const deleteChain = {
    where: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue([]),
  }

  const trx = {
    insertInto: vi.fn((table: string) => {
      expect(table).toBe('meta_record_yjs_states')
      return snapshotChain
    }),
    deleteFrom: vi.fn((table: string) => {
      expect(table).toBe('meta_record_yjs_updates')
      return deleteChain
    }),
  }

  return {
    transaction: vi.fn(() => ({
      execute: vi.fn(async (callback: (client: typeof trx) => Promise<void>) => callback(trx)),
    })),
    _trx: trx,
    _snapshotChain: snapshotChain,
    _deleteChain: deleteChain,
  }
}

describe('Yjs persistence hardening', () => {
  it.each([null, 'old'])('a cold ID-only invalidation does nothing and reopening after rotation cannot publish the old bytes (%s)', async incarnation => {
    const { world, service, store } = fixture(incarnation)
    const writer = new YjsSyncService(new MemoryYjsDocumentStore(world))
    try {
      const old = await writer.getOrCreateDoc(recordId)
      old.getMap('fields').set('onlyInOldSnapshot', 'old bytes')
      await vi.waitFor(() => expect(writer.writeMark(recordId)?.ackedSeq).toBe(2))
      expect(await writer.releaseDoc(recordId)).toBe('released')
      const saved = world.snapshots.get(recordId)!
      const inspect = vi.spyOn(store, 'inspect')
      const before = [...world.log]
      const heartbeats = [...world.heartbeatLog]
      await service.invalidateDocs([recordId])
      expect(world.log).toEqual(before)
      expect(world.heartbeatLog).toEqual(heartbeats)
      expect(world.snapshots.get(recordId)).toBe(saved)
      expect(service.getDoc(recordId)).toBeUndefined()
      // Same business version and a decodable prior snapshot; only the physical identity changes.
      world.records.set(recordId, { data: { field: 'new value' }, version: 1, incarnation: 'successor' })
      const fresh = await service.getOrCreateDoc(recordId)
      expect(inspect).toHaveBeenCalled()
      expect(getYjsRecordOwner(fresh)).toEqual({ recordId, incarnation: 'successor', epoch: service.generationOf(recordId), claim: world.control.get(recordId)!.claim, openedVersion: 1 })
      expect(fresh.getMap('fields').toJSON()).toEqual({ field: 'new value' })
    } finally { await writer.destroy(); await service.destroy() }
  })

  it('the authoritative cleanup carries the captured identities and cannot treat an unknown one as legacy NULL', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: recordId }] }).mockResolvedValue({ rows: [] })
    const uuid = '11111111-1111-4111-8111-111111111111'
    await expect(retireYjsRecordDocuments(query, [{ recordId, incarnation: undefined as never }])).rejects.toThrow('Record identity is unavailable')
    expect(query).not.toHaveBeenCalled()
    await retireYjsRecordDocuments(query, [{ recordId, incarnation: null }, { recordId: 'second', incarnation: uuid }])
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[0][1]).toEqual([[recordId, 'second'], [null, uuid]])
    expect(query.mock.calls[0][0]).toContain('meta_records.yjs_incarnation IS NOT DISTINCT FROM target.incarnation')
    expect(query.mock.calls[0][0]).toContain('DELETE FROM meta_record_yjs_states WHERE record_id IN (SELECT id FROM retired)')
    expect(query.mock.calls[1]).toEqual(['DELETE FROM meta_record_yjs_updates WHERE record_id = ANY($1::text[])', [[recordId]]])
  })

  it('cold targeted notices cannot retire a foreign lease, including repeated notices for the original target', async () => {
    const { world, service } = fixture('successor')
    const remote = new YjsSyncService(new MemoryYjsDocumentStore(world))
    try {
      const doc = await remote.getOrCreateDoc(recordId)
      doc.getMap('fields').set('increment', 'new edit')
      await vi.waitFor(() => expect(remote.writeMark(recordId)?.ackedSeq).toBe(2))
      const control = { ...world.control.get(recordId) }
      const snapshot = world.snapshots.get(recordId)
      const updates = [...world.updates]
      const log = [...world.log]
      for (const incarnation of ['old', 'successor', 'old']) {
        await service.invalidateDocs([recordId], [{ recordId, incarnation }])
      }
      expect(world.log).toEqual(log)
      expect(world.control.get(recordId)).toEqual(control)
      expect(world.snapshots.get(recordId)).toBe(snapshot)
      expect(world.updates).toEqual(updates)
      expect(remote.getDoc(recordId)).toBe(doc)
      expect(service.getDoc(recordId)).toBeUndefined()
    } finally { await remote.destroy(); await service.destroy() }
  })

  it.each([null, 'unknown'] as const)('a scoped notification cancels only a matching pending bridge write (%s)', async marker => {
    const { service } = fixture()
    const doc = new Y.Doc()
    if (marker === null) bindYjsRecord(doc, { recordId, incarnation: null })
    const bridge = new YjsRecordBridge(service, { patchRecords: vi.fn() } as never, async () => null)
    try {
      bridge.observe(recordId, doc)
      doc.getMap('fields').set('edited', 'typed')
      expect(bridge.getMetrics().pendingWriteCount).toBe(1)
      bridge.cancelPending([recordId], [{ recordId, incarnation: 'prior' }])
      expect(bridge.getMetrics().pendingWriteCount).toBe(1)
      bridge.cancelPending([recordId], [{ recordId, incarnation: null }])
      expect(bridge.getMetrics().pendingWriteCount).toBe(marker === null ? 0 : 1)
    } finally { bridge.destroy(); doc.destroy(); await service.destroy() }
  })

  it.each([null, 'replacement'])('refuses an unreadable identity and retries against the live target %s', async incarnation => {
    const { store, service, world } = fixture(incarnation)
    try {
      vi.spyOn(store, 'inspect').mockRejectedValueOnce(new Error('temporary owner lookup failure'))
      await expect(service.getOrCreateDoc(recordId)).rejects.toThrow()
      expect(service.getDoc(recordId)).toBeUndefined()
      const [a, b] = await Promise.all([service.getOrCreateDoc(recordId), service.getOrCreateDoc(recordId)])
      expect(a).toBe(b)
      expect(getYjsRecordOwner(a)).toEqual({ recordId, incarnation, epoch: service.generationOf(recordId), claim: world.control.get(recordId)!.claim, openedVersion: 1 })
      expect(a.getMap('fields').toJSON()).toEqual({ field: 'authoritative' })
      expect(world.updates).toEqual([])
    } finally { await service.destroy() }
  })

  it('an unbound legacy control row with a live owner cannot be taken over by a second instance', async () => {
    const { service, world } = fixture('physical')
    const second = new YjsSyncService(new MemoryYjsDocumentStore(world))
    try {
      const doc = await service.getOrCreateDoc(recordId)
      const control = world.control.get(recordId)!
      delete control.incarnation
      const snapshot = world.snapshots.get(recordId)
      await expect(second.getOrCreateDoc(recordId)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
      expect(second.getDoc(recordId)).toBeUndefined()
      expect(service.getDoc(recordId)).toBe(doc)
      expect(world.control.get(recordId)).toBe(control)
      expect(world.snapshots.get(recordId)).toBe(snapshot)
      expect(world.updates).toEqual([])
    } finally { await second.destroy(); await service.destroy() }
  })

  it('retries the same unpublished claim after a transient identity read without replacing a verified snapshot', async () => {
    const { service, store, world } = fixture('original')
    try {
      const first = await service.getOrCreateDoc(recordId)
      first.getMap('fields').set('saved', ['snapshot witness'])
      await vi.waitFor(() => expect(service.writeMark(recordId)?.ackedSeq).toBe(2))
      expect(await service.releaseDoc(recordId)).toBe('released')
      const baseline = world.snapshots.get(recordId)
      const open = vi.spyOn(store, 'open')
      vi.spyOn(store, 'inspect').mockRejectedValueOnce(new Error('unavailable'))
      await expect(service.getOrCreateDoc(recordId)).rejects.toThrow()
      expect(service.getDoc(recordId)).toBeUndefined()
      const retry = await service.getOrCreateDoc(recordId)
      expect(open).toHaveBeenCalledTimes(1)
      expect(world.snapshots.get(recordId)).toBe(baseline)
      expect(retry.getMap('fields').get('saved')).toEqual(['snapshot witness'])
    } finally { await service.destroy() }
  })

  it('eventually releases an unpublished claim after the requester has gone', async () => {
    const { service, store, world } = fixture('original')
    try {
      vi.spyOn(store, 'inspect').mockRejectedValueOnce(new Error('temporary read failure'))
      await expect(service.getOrCreateDoc(recordId)).rejects.toThrow()
      const before = world.control.get(recordId)!.epoch
      expect(service.getDoc(recordId)).toBeUndefined()
      await service.cleanupIdleDocs(-1)
      await service.cleanupIdleDocs(-1)
      expect(service.getDoc(recordId)).toBeUndefined()
      expect(world.control.get(recordId)).toMatchObject({ epoch: before, owner: null })
      expect(world.updates).toEqual([])
    } finally { await service.destroy() }
  })

  it.each([null, 'old'])('a failed retirement remains scoped to its original claim and a delayed target leaves the successor intact (%s)', async incarnation => {
    const { store, service, world } = fixture(incarnation)
    const second = new YjsSyncService(new MemoryYjsDocumentStore(world))
    try {
      const old = await service.getOrCreateDoc(recordId)
      const oldOwner = getYjsRecordOwner(old)!
      const invalidate = vi.spyOn(store, 'invalidate').mockRejectedValueOnce(new Error('synthetic outage'))
      await expect(service.invalidateDocs([recordId], [oldOwner])).rejects.toThrow('synthetic outage')
      expect(service.getMetrics().quarantinedCount).toBe(1)
      world.records.set(recordId, { data: { field: 'replacement' }, version: 1, incarnation: 'new' })
      const fresh = await second.getOrCreateDoc(recordId)
      fresh.getMap('fields').set('extra', 9)
      await vi.waitFor(() => expect(world.updates).toHaveLength(1))
      const snapshot = world.snapshots.get(recordId)
      const updates = [...world.updates]
      await second.invalidateDocs([recordId], [oldOwner])
      await service.heartbeat()
      expect(invalidate).toHaveBeenCalledTimes(2)
      expect(invalidate.mock.calls[0][0]).toEqual(invalidate.mock.calls[1][0])
      expect(second.getDoc(recordId)).toBe(fresh)
      expect(world.snapshots.get(recordId)).toBe(snapshot)
      expect(world.updates).toEqual(updates)
      await expect(service.getOrCreateDoc(recordId)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
      expect(service.getDoc(recordId)).toBeUndefined()
      await expect(second.releaseDoc(recordId)).resolves.toBe('released')
      expect((await service.getOrCreateDoc(recordId)).getMap('fields').toJSON()).toEqual({ field: 'replacement', extra: 9 })
    } finally { await second.destroy(); await service.destroy() }
  })

  it('a known retired document cannot displace the replacement even at the same record version', async () => {
    const { world, service, store } = fixture()
    const successorService = new YjsSyncService(new MemoryYjsDocumentStore(world))
    const retired = vi.fn()
    service.setRetiredListener(retired)
    try {
      const old = await service.getOrCreateDoc(recordId)
      expect(getYjsRecordOwner(old)).toEqual({ recordId, incarnation: null, epoch: service.generationOf(recordId), claim: world.control.get(recordId)!.claim, openedVersion: 1 })
      old.getText('old-value').insert(0, 'identifiable retired content')
      await vi.waitFor(() => expect(world.updates).toHaveLength(1))
      world.records.delete(recordId)
      await expect(service.getOrCreateDoc(recordId)).rejects.toThrow('Record document is not available')
      expect(retired.mock.calls).toEqual([[recordId]])
      expect(service.getDoc(recordId)).toBeUndefined()
      world.records.set(recordId, { data: { field: 'replacement' }, version: 1, incarnation: 'new' })
      const fresh = await service.getOrCreateDoc(recordId)
      expect(getYjsRecordOwner(fresh)).toEqual({ recordId, incarnation: 'new', epoch: service.generationOf(recordId), claim: world.control.get(recordId)!.claim, openedVersion: 1 })
      expect(await service.isCurrentDocument(recordId, old)).toBe(false)
      expect(service.getDoc(recordId)).toBe(fresh)
      expect(fresh.getMap('fields').toJSON()).toEqual({ field: 'replacement' })
      expect(fresh.getText('old-value').toString()).toBe('')
      world.records.set(recordId, { data: { field: 'third target' }, version: 1, incarnation: 'successor' })
      const successor = await successorService.getOrCreateDoc(recordId)
      successor.getText('pending').insert(0, 'successor update')
      await vi.waitFor(() => expect(successorService.writeMark(recordId)?.ackedSeq).toBe(2))
      expect(world.updates).toHaveLength(1)
      const snapshot = structuredClone(world.snapshots.get(recordId))
      const updates = structuredClone(world.updates)
      const logStart = world.log.length
      const invalidation = vi.spyOn(store, 'invalidate')
      const claim = structuredClone(world.control.get(recordId))
      const release = vi.spyOn(store, 'release')
      expect(await service.releaseDoc(recordId)).toBe('kept')
      expect(await release.mock.results[0].value).toBe('stale')
      expect(world.control.get(recordId)).toEqual(claim)
      expect(successorService.getDoc(recordId)).toBe(successor)
      expect(retired.mock.calls).toEqual([[recordId], [recordId]])
      expect(world.snapshots.get(recordId)).toEqual(snapshot)
      expect(world.updates).toEqual(updates)
      expect(world.log.slice(logStart)).toEqual([`release:${recordId}`, `invalidate:${recordId}`])
      expect(invalidation.mock.calls).toHaveLength(1)
      expect(invalidation.mock.calls[0][0]).toMatchObject({ recordId, epoch: getYjsRecordOwner(fresh)!.epoch, claim: getYjsRecordOwner(fresh)!.claim })
    } finally { await successorService.destroy(); await service.destroy() }
  })

  it.each(['release', 'idle'])('compacts the held document before eviction by %s', async mode => {
    const { store, world, service } = fixture()
    try {
      const doc = await service.getOrCreateDoc(recordId)
      doc.getMap('fields').set('field', 'saved')
      await vi.waitFor(() => expect(world.updates).toHaveLength(1))
      await vi.waitFor(() => expect(service.writeMark(recordId)?.ackedSeq).toBe(2))
      await service.recordWritten(recordId, service.writeMark(recordId)!, 1)
      const release = vi.spyOn(store, 'release')
      if (mode === 'release') expect(await service.releaseDoc(recordId)).toBe('released')
      else await service.cleanupIdleDocs(-1)
      expect(release).toHaveBeenCalledTimes(1)
      expect(world.updates).toHaveLength(0)
      expect(service.getDoc(recordId)).toBeUndefined()
      const restored = await service.getOrCreateDoc(recordId)
      expect(restored.getMap('fields').get('field')).toBe('saved')
    } finally { await service.destroy() }
  })

  describe('YjsPersistenceAdapter compaction + recovery', () => {
    it('compactDoc upserts snapshot and clears incremental updates in one transaction', async () => {
      const mockDb = createTransactionalMockDb()
      const adapter = new YjsPersistenceAdapter(mockDb as any)
      const doc = new Y.Doc()
      doc.getText('body').insert(0, 'hello world')

      await adapter.compactDoc('rec_compact_tx', doc)

      expect(mockDb.transaction).toHaveBeenCalledTimes(1)
      expect(mockDb._trx.insertInto).toHaveBeenCalledWith('meta_record_yjs_states')
      expect(mockDb._trx.deleteFrom).toHaveBeenCalledWith('meta_record_yjs_updates')
      expect(mockDb._deleteChain.where).toHaveBeenCalledWith('record_id', '=', 'rec_compact_tx')
      doc.destroy()
    })

    it('rejects an owner for a different record before writing or removing any state', async () => {
      const mockDb = createTransactionalMockDb()
      const selectFrom = vi.fn()
      Object.assign(mockDb._trx, { selectFrom })
      const adapter = new YjsPersistenceAdapter(mockDb as never)
      const owner = { recordId: 'control', incarnation: null }
      const doc = new Y.Doc()
      bindYjsRecord(doc, owner)
      try {
        await expect(adapter.storeUpdate('target', new Uint8Array(), owner)).rejects.toBeInstanceOf(YjsRecordRetiredError)
        await expect(adapter.storeSnapshot('target', doc)).rejects.toBeInstanceOf(YjsRecordRetiredError)
        await expect(adapter.compactDoc('target', doc)).rejects.toBeInstanceOf(YjsRecordRetiredError)
        expect(selectFrom).not.toHaveBeenCalled()
        expect(mockDb._trx.insertInto).not.toHaveBeenCalled()
        expect(mockDb._trx.deleteFrom).not.toHaveBeenCalled()
      } finally {
        doc.destroy()
      }
    })

    it('refuses late updates and compaction before touching the new incarnation’s rows', async () => {
      const mockDb = createTransactionalMockDb()
      const lookup = {
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        forKeyShare: vi.fn().mockReturnThis(),
        executeTakeFirst: vi.fn(async () => undefined),
      }
      Object.assign(mockDb._trx, { selectFrom: vi.fn(() => lookup) })
      const owner = { recordId: 'reused-record', incarnation: null }
      const adapter = new YjsPersistenceAdapter(mockDb as never)
      const doc = new Y.Doc()
      bindYjsRecord(doc, owner)
      try {
        await expect(adapter.storeUpdate(owner.recordId, new Uint8Array(), owner)).rejects.toBeInstanceOf(YjsRecordRetiredError)
        await expect(adapter.compactDoc(owner.recordId, doc)).rejects.toBeInstanceOf(YjsRecordRetiredError)
        expect(lookup.forKeyShare).toHaveBeenCalledTimes(2)
        expect(mockDb._trx.insertInto).not.toHaveBeenCalled()
        expect(mockDb._trx.deleteFrom).not.toHaveBeenCalled()
      } finally {
        doc.destroy()
      }
    })

    it('rebuilds from the authoritative record when the only old bytes are an incremental update', async () => {
      const { world, service } = fixture()
      const historical = new Y.Doc()
      const witness = new Y.Doc()
      try {
        historical.getText('body').insert(0, 'recovered-from-updates')
        const update = Y.encodeStateAsUpdate(historical)
        Y.applyUpdate(witness, update)
        expect(witness.getText('body').toString()).toBe('recovered-from-updates')
        world.updates.push({ recordId, update, epoch: null, seq: null, writtenAt: world.now() })
        expect(world.snapshots.has(recordId)).toBe(false)
        const opened = await service.getOrCreateDoc(recordId)
        expect(opened.getMap('fields').toJSON()).toEqual({ field: 'authoritative' })
        expect(opened.getText('body').toString()).toBe('')
        expect(world.snapshots.has(recordId)).toBe(true)
        expect(world.updates).toEqual([])
      } finally {
        witness.destroy()
        historical.destroy()
        await service.destroy()
      }
    })
  })
})
