/**
 * The bridge and the sync service together, after a record write: what is confirmed and when, and
 * what happens to the document when the write did not end in a written record.
 *
 * Real bridge, real sync service, real invalidator; the document store is the one kept in memory and
 * the record writer is a stand-in that keeps one record and its version.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { createUnsuccessfulWriteHandler, createYjsInvalidator } from '../../src/collab/yjs-invalidation'
import { YjsRecordBridge, YjsRecordGoneError, YjsWriteNotAppliedError } from '../../src/collab/yjs-record-bridge'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { seededMemoryStore, type MemoryStoreOperation } from '../helpers/yjs-memory-document-store'

const R = 'rec_1'
const settle = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))
/** Waits for an expectation with room for a loaded machine; the default of one second is too tight there. */
const eventually = (expectation: () => void) => vi.waitFor(expectation, { timeout: 10_000, interval: 10 })
const fieldsOf = (doc: Y.Doc) => doc.getMap('fields').toJSON()
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

type Patch = Record<string, unknown>
interface Options {
  /** Replaces the record write. `write` is the ordinary one. */
  patch?: (fields: Patch, write: (fields: Patch) => { updated: Array<{ recordId: string; version: number }> }) => Promise<unknown>
  /** Replaces the write-input builder. Returning null says there is nothing to write. */
  build?: (fields: Patch) => Promise<unknown>
}

const cleanups: Array<() => Promise<void>> = []
function setup(options: Options = {}) {
  let data: Patch = { f1: 'one' }
  let version = 1
  const { store, world } = seededMemoryStore(async () => data, () => version)
  const sync = new YjsSyncService(store)
  const told: string[][] = []
  const write = (fields: Patch) => {
    data = { ...data, ...fields }
    version += 1
    return { updated: [{ recordId: R, version }] }
  }
  const patchRecords = vi.fn(async (input: { fields: Patch }) => (options.patch ? options.patch(input.fields, write) : write(input.fields)))
  const bridge = new YjsRecordBridge(
    sync,
    { patchRecords } as never,
    (async (_recordId: string, fields: Patch) => (options.build ? options.build(fields) : { fields })) as never,
    { mergeWindowMs: 5, maxDelayMs: 10 },
  )
  const invalidate = createYjsInvalidator({ bridge, syncService: sync, adapter: { notifyInvalidated: (ids) => { told.push([...ids]) } } })
  bridge.setRefusalHandler(createUnsuccessfulWriteHandler(invalidate))
  sync.setSelfInvalidator(invalidate)
  sync.setActivityProbe((recordId) => bridge.hasPendingRecord(recordId))
  cleanups.push(async () => {
    bridge.destroy()
    await sync.destroy()
  })
  const count = (operation: MemoryStoreOperation) => world.log.filter((entry) => entry === `${operation}:${R}`).length
  return {
    world,
    sync,
    bridge,
    told,
    patchRecords,
    count,
    record: () => ({ data, version }),
    async open(): Promise<Y.Doc> {
      const doc = await sync.getOrCreateDoc(R)
      bridge.observe(R, doc)
      return doc
    },
    /** One realtime change from a connection. */
    change(doc: Y.Doc, key: string, value: unknown): void {
      doc.transact(() => { doc.getMap('fields').set(key, value as never) }, 'socket-1')
    },
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('after a record write that was made', () => {
  it('keeps a pending edit with the replacement document when an older subscriber read finishes', async () => {
    vi.useFakeTimers()
    const s = setup()
    const inspectEntered = gate()
    const inspectMayReturn = gate()
    try {
      const original = await s.open()
      s.world.after = (operation) => {
        if (operation !== 'inspect') return
        s.world.after = null
        inspectEntered.open()
        return inspectMayReturn.wait
      }
      const lateSubscriber = s.open()
      try {
        await Promise.race([inspectEntered.wait, lateSubscriber.then(() => { throw new Error('subscriber skipped inspection') })])
        await s.sync.invalidateDocs([R])
        const replacement = await s.open()
        expect(replacement).not.toBe(original)
        s.change(replacement, 'f1', 'edited while inspection was waiting')
        expect(s.bridge.hasPendingRecord(R)).toBe(true)

        inspectMayReturn.open()
        const received = await lateSubscriber
        await s.bridge.flushAll()
        await eventually(() => expect(s.record().version).toBe(2))

        expect(fieldsOf(received)).toEqual(s.record().data)
        expect(received).toBe(replacement)
        expect(s.sync.getDoc(R)).toBe(replacement)
        expect(s.count('open')).toBe(2)
        expect(s.sync.baseVersionOf(R)).toBe(2)
        expect(s.told).toEqual([])
      } finally {
        inspectMayReturn.open()
        await Promise.allSettled([lateSubscriber])
      }
    } finally {
      s.world.after = null
      vi.useRealTimers()
    }
  })

  it('the stored content is confirmed up to what the store had answered when the write was taken out, with the version the write returned', async () => {
    const s = setup()
    const doc = await s.open()
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.count('confirm')).toBe(1))

    expect(s.record()).toEqual({ data: { f1: 'edited' }, version: 2 })
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 2, baseVersion: 2, owner: s.sync.instanceId })
    expect(s.sync.baseVersionOf(R)).toBe(2)
    // The confirmation is a store call of its own, after the record write.
    expect(s.world.log).toEqual([`open:${R}`, `appendUpdate:${R}`, `confirm:${R}`])
    expect(s.bridge.getMetrics()).toMatchObject({ flushSuccessCount: 1, flushFailureCount: 0 })
    expect(s.told).toEqual([])
  })

  it('a change stored after the write was taken out is not confirmed with it', async () => {
    const held = gate()
    let writes = 0
    const s = setup({ patch: async (fields, write) => { writes += 1; if (writes === 1) await held.wait; return write(fields) } })
    const doc = await s.open()
    s.change(doc, 'f1', 'first')
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(1))
    // The first write is under way; a second change arrives and is stored.
    s.change(doc, 'f2', 'second')
    await settle()
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 1 })
    held.open()
    await eventually(() => expect(s.count('confirm')).toBeGreaterThanOrEqual(1))
    // Confirmed up to the first change only, although three are written.
    expect(s.world.control.get(R)!.confirmedSeq).toBeGreaterThanOrEqual(2)
    const afterFirst = s.world.log.indexOf(`confirm:${R}`)
    expect(s.world.log.slice(0, afterFirst + 1).filter((entry) => entry.startsWith('appendUpdate'))).toHaveLength(2)

    await eventually(() => expect(s.count('confirm')).toBe(2))
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, baseVersion: 3 })
    expect(s.record().data).toEqual({ f1: 'first', f2: 'second' })
  })

  it('the first confirmation names 2 when the write was taken out at 2, whatever was stored since', async () => {
    const held = gate()
    let writes = 0
    const s = setup({ patch: async (fields, write) => { writes += 1; if (writes === 1) await held.wait; return write(fields) } })
    const confirmed: number[] = []
    const doc = await s.open()
    s.world.after = (operation) => { if (operation === 'confirm') confirmed.push(s.world.control.get(R)!.confirmedSeq) }
    s.change(doc, 'f1', 'first')
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(1))
    s.change(doc, 'f2', 'second')
    await settle()
    held.open()
    await eventually(() => expect(confirmed.length).toBeGreaterThanOrEqual(1))
    expect(confirmed[0]).toBe(2)
  })

  it('the next write of the record is not held up by a confirmation, and the confirmations are stored in order', async () => {
    const s = setup()
    const doc = await s.open()
    // Only the first confirmation is held; a second one would be answered at once if it were sent.
    const held = gate()
    let confirmations = 0
    s.world.before = (operation) => {
      if (operation !== 'confirm') return undefined
      confirmations += 1
      return confirmations === 1 ? held.wait : undefined
    }
    s.change(doc, 'f1', 'first')
    await eventually(() => expect(s.count('confirm')).toBe(1))
    // The first confirmation has not been stored; the second write goes through all the same.
    s.change(doc, 'f2', 'second')
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(2))
    await settle(20)
    expect(s.record()).toEqual({ data: { f1: 'first', f2: 'second' }, version: 3 })
    // The second confirmation waits its turn behind the first: nothing is confirmed yet.
    expect(s.world.control.get(R)).toMatchObject({ confirmedSeq: 1, baseVersion: 1 })
    expect(s.told).toEqual([])
    // The document already stands on the version of the last write.
    expect(s.sync.baseVersionOf(R)).toBe(3)

    held.open()
    await eventually(() => expect(s.count('confirm')).toBe(2))
    await settle()
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, baseVersion: 3 })
    expect(s.told).toEqual([])
  })

  it('a confirmation that cannot be stored ends nothing; the document stays held and unconfirmed until a later try stores it', async () => {
    const s = setup()
    const doc = await s.open()
    s.world.before = (operation) => { if (operation === 'confirm') throw new Error('confirm failed') }
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.count('confirm')).toBe(1))
    await settle()

    expect(s.record()).toEqual({ data: { f1: 'edited' }, version: 2 })
    expect(s.told).toEqual([])
    expect(s.sync.getDoc(R)).toBe(doc)
    expect(s.sync.baseVersionOf(R)).toBe(2)
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1, baseVersion: 1, owner: s.sync.instanceId })
    expect(s.sync.getMetrics().unsuccessfulCount).toBe(0)
    // Unconfirmed, so not given up.
    expect(await s.sync.releaseDoc(R)).toBe('kept')
    expect(s.sync.getDoc(R)).toBe(doc)

    // The store answers again: the next try confirms with the version of that write, then gives up.
    s.world.before = null
    expect(await s.sync.releaseDoc(R)).toBe('released')
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, baseVersion: 2, owner: null })
  })

  it('a confirmation under a lease that is no longer current ends the document', async () => {
    const s = setup()
    const doc = await s.open()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    s.world.before = (operation) => {
      if (operation === 'confirm') s.world.control.set(R, { ...s.world.control.get(R)!, claim: 'the claim of a later open' })
    }
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.told).toEqual([[R]]))
    expect(s.sync.getDoc(R)).toBeUndefined()
  })

  it('a write that returns after its document was ended confirms nothing, also when the record has a new document by then', async () => {
    const held = gate()
    const s = setup({ patch: async (fields, write) => { await held.wait; return write(fields) } })
    const doc = await s.open()
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(1))
    s.bridge.cancelPending([R])
    await s.sync.invalidateDocs([R])
    const reopened = await s.open()
    expect(reopened).not.toBe(doc)
    held.open()
    await settle(20)
    // The new document is not confirmed by the write of the old one, and does not move to its version.
    expect(s.count('confirm')).toBe(0)
    expect(s.sync.baseVersionOf(R)).toBe(1)
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 1, confirmedSeq: 1, baseVersion: 1 })
  })
})

describe('what the bridge says about a record write', () => {
  it('running from the moment it is handed to the write service until it returns; waiting is not running', async () => {
    const held = gate()
    const s = setup({ patch: async (fields, write) => { await held.wait; return write(fields) } })
    const doc = await s.open()
    expect([s.bridge.hasPendingRecord(R), s.bridge.hasRunningWrite(R)]).toEqual([false, false])
    s.change(doc, 'f1', 'edited')
    // Waiting in its merge window: pending, not running.
    expect([s.bridge.hasPendingRecord(R), s.bridge.hasRunningWrite(R)]).toEqual([true, false])
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(1))
    expect([s.bridge.hasPendingRecord(R), s.bridge.hasRunningWrite(R)]).toEqual([true, true])
    held.open()
    await eventually(() => expect(s.count('confirm')).toBe(1))
    expect([s.bridge.hasPendingRecord(R), s.bridge.hasRunningWrite(R)]).toEqual([false, false])
  })

  it('a write that throws is not left as running', async () => {
    const s = setup({ patch: async () => { throw new Error('refused') } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await s.open()
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.told).toEqual([[R]]))
    expect(s.bridge.hasRunningWrite(R)).toBe(false)
  })
})

describe('a record write that did not end in a written record', () => {
  it.each<[string, Options, unknown]>([
    ['the write service refuses it', { patch: async () => { throw new Error('Invalid select option') } }, Error],
    ['its input cannot be built because a read failed', { build: async () => { throw new Error('db down') } }, Error],
    ['the record is gone', { build: async () => { throw new YjsRecordGoneError() } }, YjsRecordGoneError],
    ['the write service returns without the record', { patch: async () => ({ updated: [] }) }, YjsWriteNotAppliedError],
  ])('%s: the document ends, the editors are told, its generation is retired, and a reopened document reads the record', async (_label, options, errorClass) => {
    const s = setup(options)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await s.open()
    const opened = s.world.control.get(R)!.epoch
    s.change(doc, 'f1', 'content that never reaches the record')
    await eventually(() => expect(s.told).toEqual([[R]]))

    expect(errors.mock.calls.some((call) => call[1] instanceof (errorClass as never))).toBe(true)
    expect(s.bridge.getMetrics()).toMatchObject({ flushSuccessCount: 0, flushFailureCount: 1 })
    expect(s.sync.getDoc(R)).toBeUndefined()
    expect(s.count('confirm')).toBe(0)
    const retired = s.world.control.get(R)!
    expect(retired.epoch).not.toBe(opened)
    expect(retired).toMatchObject({ writtenSeq: 0, confirmedSeq: 0, owner: null })
    expect(s.record()).toEqual({ data: { f1: 'one' }, version: 1 })

    const reopened = await s.open()
    expect(fieldsOf(reopened)).toEqual({ f1: 'one' })
  })

  it('a write that fails after its document was ended ends nothing more: the document the record has by then goes on', async () => {
    const held = gate()
    const s = setup({ patch: async () => { await held.wait; throw new Error('refused late') } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await s.open()
    s.change(doc, 'f1', 'edited')
    await eventually(() => expect(s.patchRecords).toHaveBeenCalledTimes(1))
    // An authoritative write ends the document while the record write is still running.
    await createYjsInvalidator({ bridge: s.bridge, syncService: s.sync, adapter: { notifyInvalidated: () => undefined } })([R])
    const reopened = await s.open()
    held.open()
    await eventually(() => expect(s.bridge.getMetrics().flushFailureCount).toBe(1))
    await settle(20)
    expect(s.told).toEqual([])
    expect(s.sync.getDoc(R)).toBe(reopened)
  })

  it('what is edited after that is in the new generation: the refused content is not written by a later write that succeeds', async () => {
    let refuse = true
    const s = setup({ patch: async (fields, write) => { if (refuse) throw new Error('refused'); return write(fields) } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await s.open()
    s.change(doc, 'f1', 'refused content')
    await eventually(() => expect(s.told).toEqual([[R]]))
    refuse = false

    const reopened = await s.open()
    s.change(reopened, 'f2', 'accepted')
    await eventually(() => expect(s.count('confirm')).toBe(1))
    expect(s.record().data).toEqual({ f1: 'one', f2: 'accepted' })
    expect(s.patchRecords.mock.calls.map((call) => (call[0] as { fields: Patch }).fields)).toEqual([{ f1: 'refused content' }, { f2: 'accepted' }])
    expect(fieldsOf(reopened)).toEqual({ f1: 'one', f2: 'accepted' })
  })

  it('a builder that answers "nothing to write" ends only the write: no failure, nobody told, and the content is confirmed when the document is quiet', async () => {
    const s = setup({ build: async () => null })
    const doc = await s.open()
    s.change(doc, 'f1', 'same as the record, as far as the builder can tell')
    await settle(40)

    expect(s.patchRecords).not.toHaveBeenCalled()
    expect(s.told).toEqual([])
    expect(s.sync.getDoc(R)).toBe(doc)
    expect(s.bridge.getMetrics()).toMatchObject({ flushSuccessCount: 0, flushFailureCount: 0 })
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1 })
    expect(await s.sync.releaseDoc(R)).toBe('released')
    expect(s.world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, owner: null })
  })
})
