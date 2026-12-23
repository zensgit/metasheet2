/**
 * REST → Yjs consistency tests.
 *
 * Reviewer finding (2026-04-21): the P0 seed fix in `YjsSyncService`
 * seeds from `meta_records.data` only on fresh-doc create (when the
 * persistence adapter returns no state). That left a hole: once a
 * Y.Doc snapshot exists for a record, a later REST write to
 * `meta_records.data` is invisible to the next Yjs opener — the
 * snapshot wins.
 *
 * The fix: after every REST write that touches `meta_records.data`,
 * call `YjsSyncService.invalidateDocs` (composed with
 * `YjsRecordBridge.cancelPending` in `index.ts`) so any persisted
 * Y.Doc state for those records is wiped. Next `getOrCreateDoc`
 * re-seeds from the just-updated DB row.
 */
import { readFile } from 'node:fs/promises'
import { describe, it, expect, vi } from 'vitest'
import * as Y from 'yjs'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { YjsRecordBridge } from '../../src/collab/yjs-record-bridge'
import { seededMemoryStore } from '../helpers/yjs-memory-document-store'

/** Lets the store writes a change has started reach the store. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('REST → Yjs invalidation', () => {
  it('after a stored document exists, an authoritative write → next open reads the written value (not the stale document)', async () => {
    // Mutable row and version, so we can simulate a REST write flipping
    // meta_records.data (and advancing the version) between opens.
    let row: { fld_title: string } = { fld_title: 'v1' }
    let version = 1
    const recordSeed = vi.fn(async () => row)
    const { store, world } = seededMemoryStore(recordSeed, () => version)

    const svc = new YjsSyncService(store)

    // --- Phase 1: first open seeds from meta_records.data = 'v1' -----------
    const doc1 = await svc.getOrCreateDoc('rec_1')
    const text1 = doc1.getMap('fields').get('fld_title') as Y.Text
    expect(text1.toString()).toBe('v1')

    // --- Phase 2: a user edits via Yjs → 'v2' ------------------------------
    text1.delete(0, text1.length)
    text1.insert(0, 'v2')
    await settle()

    // Release the doc (idle cleanup path): stores the snapshot and gives the document up.
    expect(await svc.releaseDoc('rec_1')).toBe('released')
    const released = world.control.get('rec_1')!.epoch
    // The stored document now contains 'v2', clean and unheld: an opener would load it as it is.

    // --- Phase 3: REST write updates the DB to 'v3' and invalidates --------
    row = { fld_title: 'v3' }
    version = 2
    await svc.invalidateDocs(['rec_1'])
    // No document is held here, so there is nothing to retire: the store is not touched.
    expect(world.log.filter((entry) => entry.startsWith('invalidate'))).toEqual([])

    // --- Phase 4: next Yjs open must read 'v3', not 'v2' -------------------
    // The stored document stands on version 1; the record is at 2: it is not loaded.
    const doc2 = await svc.getOrCreateDoc('rec_1')
    const text2 = doc2.getMap('fields').get('fld_title') as Y.Text
    expect(text2).toBeInstanceOf(Y.Text)
    expect(text2.toString()).toBe('v3')
    expect(text2.toString()).not.toBe('v2')
    expect(world.control.get('rec_1')!.epoch).not.toBe(released)

    await svc.destroy()
  })

  it('invalidateDocs destroys the in-memory Y.Doc without snapshotting it (prevents stale re-materialize)', async () => {
    let row: { fld_title: string } = { fld_title: 'v1' }
    const { store, world } = seededMemoryStore(async () => row)
    const svc = new YjsSyncService(store)

    const doc = await svc.getOrCreateDoc('rec_1')
    const text = doc.getMap('fields').get('fld_title') as Y.Text
    text.delete(0, text.length)
    text.insert(0, 'v2-in-memory-only')
    await settle()
    const edited = world.control.get('rec_1')!.epoch

    // Before any releaseDoc — no snapshot of the edit is stored yet. invalidateDocs
    // must NOT store one now (that would persist stale 'v2' after the
    // REST write).
    row = { fld_title: 'v3' }
    await svc.invalidateDocs(['rec_1'])
    expect(world.log.filter((entry) => entry.startsWith('release'))).toEqual([])
    expect(world.log).toContain('invalidate:rec_1')
    expect(svc.getDoc('rec_1')).toBeUndefined()
    // The generation the edit was stored under is retired: nobody holds it and nothing is written under the new one.
    const retired = world.control.get('rec_1')!
    expect(retired).toMatchObject({ writtenSeq: 0, confirmedSeq: 0, owner: null, claim: null })
    expect(retired.epoch).not.toBe(edited)

    // Next open reads 'v3' via fresh seed.
    const doc2 = await svc.getOrCreateDoc('rec_1')
    expect((doc2.getMap('fields').get('fld_title') as Y.Text).toString()).toBe('v3')

    await svc.destroy()
  })

  it('invalidateDocs tolerates records with no persisted state and no in-memory doc (no-op)', async () => {
    const { store, world } = seededMemoryStore(async () => null)
    const svc = new YjsSyncService(store)

    await svc.invalidateDocs(['rec_never_opened'])
    // Nothing is held for it: the store is not reached.
    expect(world.log).toEqual([])

    await svc.destroy()
  })

  it('invalidateDocs with empty recordIds array does nothing', async () => {
    const { store, world } = seededMemoryStore(async () => null)
    const svc = new YjsSyncService(store)

    await svc.invalidateDocs([])
    expect(world.log).toEqual([])

    await svc.destroy()
  })

  it('an invalidated document is rebuilt from the record even when the record did not change: what was only in the document is gone', async () => {
    const { store } = seededMemoryStore(async () => ({ fld_title: 'v1' }))
    const svc = new YjsSyncService(store)

    const doc1 = await svc.getOrCreateDoc('rec_1')
    const text = doc1.getMap('fields').get('fld_title') as Y.Text
    text.insert(text.length, ' and an edit that never reached the record')
    await settle()

    await svc.invalidateDocs(['rec_1'])

    const doc2 = await svc.getOrCreateDoc('rec_1')
    expect(doc2).not.toBe(doc1)
    expect((doc2.getMap('fields').get('fld_title') as Y.Text).toString()).toBe('v1')

    await svc.destroy()
  })
})

describe('YjsRecordBridge.cancelPending', () => {
  /**
   * Simulates the full race described in the reviewer finding:
   *   t=0:  Y.Text edit → bridge schedules flush at t=200
   *   t=50: REST write commits, invalidate runs → cancels bridge, purges state
   *   t=200: bridge timer would have fired → MUST be cancelled
   */
  it('cancelPending clears a scheduled flush so a debounce timer does not fire post-invalidate', async () => {
    vi.useFakeTimers()

    const svc = new YjsSyncService(seededMemoryStore(async () => ({ fld_title: 'seed' })).store)
    const recordWriteService = {
      patchRecords: vi.fn().mockResolvedValue({ updated: [{ recordId: 'rec_1', version: 2 }] }),
    }

    const bridge = new YjsRecordBridge(
      svc as any,
      recordWriteService as any,
      async () => ({
        sheetId: 'sh_1',
        changesByRecord: new Map(),
        actorId: 'user_1',
        fields: [],
        visiblePropertyFields: [],
        visiblePropertyFieldIds: new Set(),
        attachmentFields: [],
        fieldById: new Map(),
        capabilities: {} as any,
        access: { userId: 'user_1', permissions: [], isAdminRole: false },
      }),
      { mergeWindowMs: 200, maxDelayMs: 500 },
    )

    const doc = await svc.getOrCreateDoc('rec_1')
    bridge.observe('rec_1', doc)

    // t=0: Y.Text edit — schedules a flush at t=200.
    const text = doc.getMap('fields').get('fld_title') as Y.Text
    text.insert(text.length, ' edited')

    // Pump microtasks so the observer runs and scheduleFlush takes effect.
    await Promise.resolve()
    expect(bridge.getMetrics().pendingWriteCount).toBe(1)

    // t=50: REST write commits → invalidator cancels pending + purges state.
    bridge.cancelPending(['rec_1'])
    await svc.invalidateDocs(['rec_1'])
    expect(bridge.getMetrics().pendingWriteCount).toBe(0)

    // Advance well past the original merge window.
    vi.advanceTimersByTime(500)
    await Promise.resolve()

    // The bridge MUST NOT have flushed after cancellation — if it did,
    // it would have written the stale Yjs-cached value on top of the
    // REST write.
    expect(recordWriteService.patchRecords).not.toHaveBeenCalled()

    bridge.destroy()
    await svc.destroy()
    vi.useRealTimers()
  })

  it('route-level setter accepts and replaces the invalidator', async () => {
    // The direct-SQL PATCH /records/:recordId handler in univer-meta.ts
    // reads a module-level `yjsInvalidator` variable that is wired up by
    // index.ts on boot via `setYjsInvalidatorForRoutes(...)`. The full
    // HTTP-level path is out of scope for a unit test (heavy auth +
    // permission + sheet fixtures), but locking in the setter's
    // existence + shape guards against a future refactor that drops the
    // wiring point.
    const routesModule = await import('../../src/routes/univer-meta')
    expect(typeof routesModule.setYjsInvalidatorForRoutes).toBe('function')

    const first = vi.fn()
    routesModule.setYjsInvalidatorForRoutes(first)
    // Replace with null — safe no-op for Yjs-off deployments.
    routesModule.setYjsInvalidatorForRoutes(null)
    // (Nothing to assert on the stored var directly — it's file-private.
    // The manual staging verification plan step #7 in the verification MD
    // exercises the end-to-end path with a real HTTP PATCH.)
    expect(() => routesModule.setYjsInvalidatorForRoutes(null)).not.toThrow()
  })

  it('REST /patch route adapts the module-level invalidator into a post-commit hook', async () => {
    const source = await readFile(new URL('../../src/routes/univer-meta.ts', import.meta.url), 'utf8')

    expect(source).toContain('new RecordWriteService(pool, eventBus, writeHelpers)')
    expect(source).toContain('recordWriteService.setPostCommitHooks([createYjsInvalidationPostCommitHook(yjsInvalidator)])')
  })

  it('cancelPending on records with no pending flush is a no-op', () => {
    const svc = new YjsSyncService(seededMemoryStore().store)
    const bridge = new YjsRecordBridge(
      svc as any,
      { patchRecords: vi.fn() } as any,
      async () => null,
    )

    expect(() => bridge.cancelPending(['rec_never_touched'])).not.toThrow()
    expect(bridge.getMetrics().pendingWriteCount).toBe(0)

    bridge.destroy()
  })
})
