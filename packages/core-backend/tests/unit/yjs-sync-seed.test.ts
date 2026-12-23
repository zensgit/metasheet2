/**
 * Tests for the first state of a record document: built from the committed record.
 *
 * This closes the P0 data-overwrite vector from the 2026-04-20 review
 * of PR #960: before the fix, opening an existing text cell for the
 * first time in Yjs mode would show an empty textbox (no Y.Text yet)
 * and the first user edit would overwrite the real value in meta_records
 * with whatever they typed on top of the empty state.
 *
 * The record is read by the document store inside its open; the store here is the one kept in
 * memory, and the committed record comes from a function the test supplies. A record that cannot be
 * read, or does not exist, gives no document at all: an empty document would bring the overwrite back.
 */
import { describe, it, expect, vi } from 'vitest'
import * as Y from 'yjs'
import { YjsDocUnavailableError, YjsSyncService, encodeRecordSeed } from '../../src/collab/yjs-sync-service'
import { seededMemoryStore } from '../helpers/yjs-memory-document-store'

describe('YjsSyncService fresh-doc seed', () => {
  it('seeds Y.Text entries from meta_records.data when no Yjs state exists', async () => {
    const recordSeed = vi.fn().mockResolvedValue({
      fld_title: 'existing value',
      fld_name: 'alice',
      fld_count: 42, // number → plain LWW value
      fld_done: true, // boolean → plain LWW value
      fld_tags: ['a', 'b'], // multiSelect array → plain LWW value
      fld_empty: null, // null → not seeded
    })
    const svc = new YjsSyncService(seededMemoryStore(recordSeed).store)

    const doc = await svc.getOrCreateDoc('rec_1')

    expect(recordSeed).toHaveBeenCalledWith('rec_1')

    const fields = doc.getMap('fields')
    const title = fields.get('fld_title')
    const name = fields.get('fld_name')

    // Strings → Y.Text (char-level collaborative merge).
    expect(title).toBeInstanceOf(Y.Text)
    expect((title as Y.Text).toString()).toBe('existing value')
    expect(name).toBeInstanceOf(Y.Text)
    expect((name as Y.Text).toString()).toBe('alice')
    // Non-string ATOMIC fields → seeded as PLAIN values (LWW per key via the Y.Map);
    // NOT Y.Text. The native type is preserved so the bridge persists the stored shape.
    expect(fields.get('fld_count')).toBe(42)
    expect(fields.get('fld_count')).not.toBeInstanceOf(Y.Text)
    expect(fields.get('fld_done')).toBe(true)
    expect(fields.get('fld_tags')).toEqual(['a', 'b'])
    // null/undefined → left absent (a delete; nothing to seed).
    expect(fields.has('fld_empty')).toBe(false)

    await svc.destroy()
  })

  it('does NOT rebuild from the record when a stored generation can be loaded as it is', async () => {
    // A first service builds the document on version 1 and gives it up clean.
    let data: Record<string, unknown> = { fld_title: 'persisted value' }
    const { store, world } = seededMemoryStore(async () => data)
    const first = new YjsSyncService(store)
    await first.getOrCreateDoc('rec_1')
    expect(await first.releaseDoc('rec_1')).toBe('released')
    await first.destroy()
    const generation = world.control.get('rec_1')!.epoch

    // The record reads differently now but is still at the version the stored generation stands on.
    data = { fld_title: 'stale DB value' }
    const svc = new YjsSyncService(store)
    const doc = await svc.getOrCreateDoc('rec_1')

    const title = doc.getMap('fields').get('fld_title') as Y.Text
    expect(title).toBeInstanceOf(Y.Text)
    // The stored document wins — rebuilding from the record would silently revert what the
    // document holds.
    expect(title.toString()).toBe('persisted value')
    expect(world.control.get('rec_1')).toMatchObject({ epoch: generation, owner: svc.instanceId })

    await svc.destroy()
  })

  it('the first state is stored as the confirmed base of its generation, not as an update', async () => {
    const { store, world } = seededMemoryStore(async () => ({ fld_title: 'v' }))
    const svc = new YjsSyncService(store)

    await svc.getOrCreateDoc('rec_seed')

    expect(world.updates).toEqual([])
    expect(world.snapshots.get('rec_seed')).toMatchObject({ epoch: world.control.get('rec_seed')!.epoch, seq: 1 })
    expect(world.control.get('rec_seed')).toMatchObject({ writtenSeq: 1, confirmedSeq: 1, baseVersion: 1, owner: svc.instanceId })
    expect(world.log).toEqual(['open:rec_seed'])

    await svc.destroy()
  })

  it('a record that does not exist gives no document, and nothing is stored for it', async () => {
    const { store, world } = seededMemoryStore(async () => null)
    const svc = new YjsSyncService(store)

    await expect(svc.getOrCreateDoc('rec_missing')).rejects.toBeInstanceOf(YjsDocUnavailableError)

    expect(svc.getDoc('rec_missing')).toBeUndefined()
    expect(world.control.has('rec_missing')).toBe(false)
    expect(world.snapshots.has('rec_missing')).toBe(false)

    await svc.destroy()
  })

  it('a record that cannot be read gives no document: an empty one is never published in its place', async () => {
    const { store, world } = seededMemoryStore(async () => { throw new Error('db down') })
    const svc = new YjsSyncService(store)

    await expect(svc.getOrCreateDoc('rec_err')).rejects.toBeInstanceOf(YjsDocUnavailableError)

    expect(svc.getDoc('rec_err')).toBeUndefined()
    expect(svc.size).toBe(0)
    expect(world.control.has('rec_err')).toBe(false)

    await svc.destroy()
  })

  it('does NOT overwrite an existing entry via seed (idempotent)', async () => {
    // Two calls to getOrCreateDoc for the same record should not
    // re-seed. First creates the doc; second returns cached.
    const { store, world } = seededMemoryStore(async () => ({ fld_title: 'first' }))
    const svc = new YjsSyncService(store)

    const doc1 = await svc.getOrCreateDoc('rec_1')
    // User edits
    const text = doc1.getMap('fields').get('fld_title') as Y.Text
    text.delete(0, text.length)
    text.insert(0, 'edited')

    // Second getOrCreateDoc should return the same cached doc; the document
    // is NOT opened, and so not built, a second time.
    const doc2 = await svc.getOrCreateDoc('rec_1')
    expect(doc2).toBe(doc1)
    expect(world.log.filter((entry) => entry.startsWith('open'))).toEqual(['open:rec_1'])
    const stillEdited = doc2.getMap('fields').get('fld_title') as Y.Text
    expect(stillEdited.toString()).toBe('edited')

    await svc.destroy()
  })

  it('two simultaneous opens share one seed read, one identity check and one published document', async () => {
    const recordSeed = vi.fn().mockResolvedValue({ fld_title: 'once' })
    const { store, world } = seededMemoryStore(recordSeed)
    const svc = new YjsSyncService(store)

    const [doc1, doc2] = await Promise.all([svc.getOrCreateDoc('rec_1'), svc.getOrCreateDoc('rec_1')])

    expect(doc2).toBe(doc1)
    expect(recordSeed).toHaveBeenCalledTimes(2)
    expect(world.heartbeatLog.filter(op => op.startsWith('inspect:'))).toEqual(['inspect:rec_1'])
    expect(world.log).toEqual(['open:rec_1'])

    await svc.destroy()
  })

  it('the encoder leaves record data that carries nothing out of the first state', () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, encodeRecordSeed({ a: null, b: undefined, c: 0, d: '', e: false }).state)
    const fields = doc.getMap('fields')
    expect([...fields.keys()].sort()).toEqual(['c', 'd', 'e'])
    expect(fields.get('c')).toBe(0)
    expect(fields.get('d')).toBeInstanceOf(Y.Text)
    expect(fields.get('e')).toBe(false)
    doc.destroy()
  })
})
