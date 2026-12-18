/**
 * The cases every document store is held to: the store kept in memory (no database) and the
 * PostgreSQL store (real database) run this same list.
 *
 * A harness gives the cases a store and a way to arrange and read back what is stored. Each case uses
 * a record of its own.
 */
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import type { YjsDocumentLease, YjsDocumentStore, YjsOpenOutcome, YjsSeedEncoder, YjsTransactionQuery } from '../../src/collab/yjs-document-store'

export interface StoredControl {
  incarnation?: string | null
  epoch: string
  writtenSeq: number
  confirmedSeq: number
  baseVersion: number | null
  owner: string | null
  /** The token of the claim under which the holder holds the document; null exactly when nobody holds it. */
  claim: string | null
}

export interface StoredContent {
  snapshot: { epoch: string | null; seq: number | null; state: Uint8Array } | null
  updates: Array<{ epoch: string | null; seq: number | null }>
}

export interface DocumentStoreHarness {
  store: YjsDocumentStore
  /** The age below which the sweep of `store` leaves a content row alone, in seconds. */
  sweepMinAgeSeconds: number
  newRecordId(): string
  putRecord(recordId: string, data: unknown, version: number, lock?: { locked: boolean; lockedBy: string | null; createdBy: string | null }): Promise<void>
  removeRecord(recordId: string): Promise<void>
  control(recordId: string): Promise<StoredControl | null>
  setControl(recordId: string, control: StoredControl): Promise<void>
  content(recordId: string): Promise<StoredContent>
  /** Content the way it was written before generations existed: no generation, no sequence number. */
  putLegacyContent(recordId: string, snapshot: Uint8Array | null, updates: Uint8Array[]): Promise<void>
  /** One update row under a generation of the caller's choosing. */
  putUpdateRow(recordId: string, epoch: string, seq: number, update: Uint8Array): Promise<void>
  removeSnapshot(recordId: string): Promise<void>
  /** Makes every content row of the record look this many seconds old. */
  ageContent(recordId: string, seconds: number): Promise<void>
  /** After how many seconds without a heartbeat the store of this harness takes a holder for gone. */
  holderExpirySeconds: number
  /** After how many times that expiry a heartbeat row that holds nothing is removed. */
  deadHeartbeatFactor: number
  /** Makes the last heartbeat of an instance look this many seconds old. */
  ageHeartbeat(instanceId: string, seconds: number): Promise<void>
  removeHeartbeat(instanceId: string): Promise<void>
  hasHeartbeat(instanceId: string): Promise<boolean>
  /** An instance id no other case uses. */
  newInstanceId(): string
  /** Records what advanced the version of a record: its revisions and its version markers. */
  putMovement(recordId: string, movement: { revisions: Array<{ version: number; action: string; source: string; changedFieldIds: string[] }>; markers: Array<{ version: number; kind: string }> }): Promise<void>
  /** Runs `work` inside one transaction of its own and hands it the query of that transaction. */
  inTransaction<T>(work: (query: YjsTransactionQuery) => Promise<T>): Promise<T>
}

export const seedOf: YjsSeedEncoder = (data) => {
  const doc = new Y.Doc()
  const fields = doc.getMap('fields')
  doc.transact(() => {
    for (const [key, value] of Object.entries(data)) fields.set(key, value as never)
  })
  const encoded = { state: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) }
  doc.destroy()
  return encoded
}

export function fieldsOf(state: Uint8Array): Record<string, unknown> {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  const fields = doc.getMap('fields').toJSON()
  doc.destroy()
  return fields
}

/** A live document over an opened state, with the update each change produces. */
function liveDoc(state: Uint8Array) {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return {
    doc,
    set(key: string, value: unknown): Uint8Array {
      let produced: Uint8Array | null = null
      const capture = (update: Uint8Array) => { produced = update }
      doc.on('update', capture)
      doc.getMap('fields').set(key, value as never)
      doc.off('update', capture)
      if (!produced) throw new Error('the change produced no update')
      return produced
    },
    encoded: () => ({ state: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) }),
  }
}

type Opened = Extract<YjsOpenOutcome, { kind: 'opened' }>

export function defineDocumentStoreContract(label: string, harnessOf: () => DocumentStoreHarness): void {
  const A = 'instance-a'
  const B = 'instance-b'
  const plain = { encodeSeed: seedOf, mustRebuild: false }

  async function arrange(data: unknown = { f1: 'one', f2: 2 }, version = 7) {
    const h = harnessOf()
    const recordId = h.newRecordId()
    await h.putRecord(recordId, data, version)
    // Both instances of the cases are alive unless a case says otherwise.
    await h.store.beat(A)
    await h.store.beat(B)
    return { h, recordId }
  }
  async function opened(h: DocumentStoreHarness, recordId: string, owner = A, mustRebuild = false): Promise<Opened> {
    const outcome = await h.store.open(recordId, owner, { encodeSeed: seedOf, mustRebuild })
    if (outcome.kind !== 'opened') throw new Error(`expected the document to open, got ${outcome.kind}`)
    return outcome
  }
  /** A, opened, with two stored updates that are confirmed, then released: a clean generation nobody holds. */
  async function releasedGeneration() {
    const { h, recordId } = await arrange()
    const first = await opened(h, recordId)
    const live = liveDoc(first.state)
    const one = await h.store.appendUpdate(first.lease, live.set('f1', 'edited'))
    const two = await h.store.appendUpdate(first.lease, live.set('f3', true))
    expect([one, two]).toEqual([2, 3])
    expect(await h.store.confirm(first.lease, 3, 8)).toBe(true)
    expect(await h.store.release(first.lease, { ...live.encoded(), quietSeq: 3 })).toBe('released')
    await h.putRecord(recordId, { f1: 'edited', f2: 2, f3: true }, 8)
    return { h, recordId, lease: first.lease }
  }

  describe(`${label}: opening`, () => {
    it('a record with no stored state is built from the record: the caller holds it, and the first state is confirmed', async () => {
      const { h, recordId } = await arrange()
      const outcome = await opened(h, recordId)
      expect(outcome.rebuilt).toBe(true)
      expect(outcome.baseVersion).toBe(7)
      expect(outcome.writtenSeq).toBe(1)
      expect(fieldsOf(outcome.state)).toEqual({ f1: 'one', f2: 2 })
      expect(await h.control(recordId)).toEqual({ incarnation: outcome.lease.incarnation, epoch: outcome.lease.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 7, owner: A, claim: outcome.lease.claim })
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: outcome.lease.epoch, seq: 1 })
      expect(fieldsOf(content.snapshot!.state)).toEqual({ f1: 'one', f2: 2 })
      expect(content.updates).toEqual([])
    })

    it('a record that does not exist answers so and leaves nothing stored', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      await h.store.beat(A)
      expect(await h.store.open(recordId, A, plain)).toEqual({ kind: 'record-missing' })
      expect(await h.control(recordId)).toBeNull()
    })

    it('a record that is gone has its stored state removed when someone tries to open it', async () => {
      const { h, recordId } = await releasedGeneration()
      await h.removeRecord(recordId)
      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'record-missing' })
      expect(await h.control(recordId)).toBeNull()
      expect(await h.content(recordId)).toEqual({ snapshot: null, updates: [] })
    })

    it.each([
      ['with everything confirmed', 3],
      ['with unconfirmed content', 2],
    ])('a document held by another instance is not loaded and not rebuilt, %s', async (_label, confirmedSeq) => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'a'))
      await h.store.appendUpdate(first.lease, live.set('f1', 'b'))
      await h.store.confirm(first.lease, confirmedSeq, null)
      const before = { control: await h.control(recordId), content: await h.content(recordId) }

      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'held-elsewhere' })
      expect(await h.store.open(recordId, B, { encodeSeed: seedOf, mustRebuild: true })).toEqual({ kind: 'held-elsewhere' })

      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      // The holder goes on writing under the lease it has.
      expect(await h.store.appendUpdate(first.lease, live.set('f1', 'c'))).toBe(4)
    })

    it('a clean generation nobody holds is claimed and loaded as it is: same generation, snapshot and later updates', async () => {
      const { h, recordId, lease } = await releasedGeneration()
      // A second holder writes one more update and gives the document up; the third loads all of it.
      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(false)
      expect(second.lease.epoch).toBe(lease.epoch)
      expect(second.writtenSeq).toBe(4)
      expect(second.baseVersion).toBe(8)
      expect(fieldsOf(second.state)).toEqual({ f1: 'edited', f2: 2, f3: true })
      expect(await h.control(recordId)).toEqual({ incarnation: lease.incarnation, epoch: lease.epoch, writtenSeq: 4, confirmedSeq: 4, baseVersion: 8, owner: B, claim: second.lease.claim })

      const live = liveDoc(second.state)
      expect(await h.store.appendUpdate(second.lease, live.set('f4', 'late'))).toBe(5)
      expect(await h.store.confirm(second.lease, 5, null)).toBe(true)
      // Not released: the holder is put aside by hand so the stored snapshot stays behind its update.
      await h.setControl(recordId, { epoch: lease.epoch, writtenSeq: 5, confirmedSeq: 5, baseVersion: 8, owner: null, claim: null })
      const third = await opened(h, recordId, A)
      expect(third.rebuilt).toBe(false)
      expect(fieldsOf(third.state)).toEqual({ f1: 'edited', f2: 2, f3: true, f4: 'late' })
    })

    it('loads only current-generation updates when a retired update is still stored', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(await h.store.invalidate(first.lease)).toBe(true)
      const current = await opened(h, recordId, B)
      expect(current.lease.epoch).not.toBe(first.lease.epoch)

      const live = liveDoc(current.state)
      const update = live.set('currentOnly', true)
      live.doc.destroy()
      expect(await h.store.appendUpdate(current.lease, update)).toBe(2)
      await h.putRecord(recordId, { f1: 'one', f2: 2, currentOnly: true }, 8)
      expect(await h.store.confirm(current.lease, 2, 8)).toBe(true)
      await h.setControl(recordId, { epoch: current.lease.epoch, writtenSeq: 2, confirmedSeq: 2, baseVersion: 8, owner: null, claim: null })
      await h.putUpdateRow(recordId, first.lease.epoch, 2, seedOf({ retiredOnly: true }).state)
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: current.lease.epoch, seq: 1 })
      expect(content.updates).toHaveLength(2)
      expect(content.updates).toEqual(expect.arrayContaining([
        { epoch: current.lease.epoch, seq: 2 },
        { epoch: first.lease.epoch, seq: 2 },
      ]))

      const reopened = await opened(h, recordId)
      expect(reopened.rebuilt).toBe(false)
      expect(reopened.lease.epoch).toBe(current.lease.epoch)
      expect(reopened.writtenSeq).toBe(2)
      expect(fieldsOf(reopened.state)).toEqual({ f1: 'one', f2: 2, currentOnly: true })
    })

    it('a generation with nothing stored under it is built from the record without changing the generation', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(await h.store.invalidate(first.lease)).toBe(true)
      const retired = await h.control(recordId)
      await h.putRecord(recordId, { f1: 'committed' }, 9)

      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).toBe(retired!.epoch)
      expect(second.lease.epoch).not.toBe(first.lease.epoch)
      expect(fieldsOf(second.state)).toEqual({ f1: 'committed' })
      expect(await h.control(recordId)).toEqual({ incarnation: second.lease.incarnation, epoch: retired!.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 9, owner: B, claim: second.lease.claim })
      expect((await h.content(recordId)).snapshot).toMatchObject({ epoch: retired!.epoch, seq: 1 })
    })

    it('unconfirmed content nobody holds is dropped: a new generation is built from the record', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'never reached the record'))
      await h.setControl(recordId, { epoch: first.lease.epoch, writtenSeq: 2, confirmedSeq: 1, baseVersion: 7, owner: null, claim: null })

      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(first.lease.epoch)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one', f2: 2 })
      expect(await h.control(recordId)).toEqual({ incarnation: second.lease.incarnation, epoch: second.lease.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 7, owner: B, claim: second.lease.claim })
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: second.lease.epoch, seq: 1 })
      expect(content.updates).toEqual([])
    })

    it('updates without the state they were written on are not published: a new generation is built from the record', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'orphaned'))
      await h.store.confirm(first.lease, 2, null)
      await h.setControl(recordId, { epoch: first.lease.epoch, writtenSeq: 2, confirmedSeq: 2, baseVersion: 7, owner: null, claim: null })
      await h.removeSnapshot(recordId)

      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(first.lease.epoch)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one', f2: 2 })
      expect((await h.content(recordId)).updates).toEqual([])
    })

    it('a document the caller itself is recorded as holding, opened again, gets a new generation', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'from the lost document'))
      await h.store.confirm(first.lease, 2, null)

      const second = await opened(h, recordId, A)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(first.lease.epoch)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one', f2: 2 })
      // The lease of the lost document writes nothing any more.
      expect(await h.store.appendUpdate(first.lease, live.set('f1', 'again'))).toBeNull()
      expect(await h.store.confirm(first.lease, 2, null)).toBe(false)
    })

    it('a caller that says the stored generation must not be loaded gets a new one although it is loadable', async () => {
      const { h, recordId, lease } = await releasedGeneration()
      const second = await opened(h, recordId, A, true)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(lease.epoch)
      expect(await h.control(recordId)).toEqual({ incarnation: second.lease.incarnation, epoch: second.lease.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 8, owner: A, claim: second.lease.claim })
    })

    it.each([
      ['is ahead of', 9],
      ['is behind', 6],
    ])('a clean generation is not loaded when the record version %s the one it stands on', async (_label, version) => {
      const { h, recordId, lease } = await releasedGeneration()
      await h.putRecord(recordId, { f1: 'written elsewhere' }, version)
      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(lease.epoch)
      expect(second.baseVersion).toBe(version)
      expect(fieldsOf(second.state)).toEqual({ f1: 'written elsewhere' })
    })

    it('a clean generation with no recorded version to stand on is not loaded', async () => {
      const { h, recordId, lease } = await releasedGeneration()
      await h.setControl(recordId, { epoch: lease.epoch, writtenSeq: 4, confirmedSeq: 4, baseVersion: null, owner: null, claim: null })
      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(lease.epoch)
    })

    it('content stored before generations existed is never loaded: the document is built from the record', async () => {
      const { h, recordId } = await arrange({ f1: 'committed' }, 3)
      const stale = seedOf({ f1: 'from before', f9: 'gone' })
      const staleDoc = liveDoc(stale.state)
      await h.putLegacyContent(recordId, stale.state, [staleDoc.set('f8', 'also gone')])

      const outcome = await opened(h, recordId)
      expect(outcome.rebuilt).toBe(true)
      expect(fieldsOf(outcome.state)).toEqual({ f1: 'committed' })
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: outcome.lease.epoch, seq: 1 })
      expect(fieldsOf(content.snapshot!.state)).toEqual({ f1: 'committed' })
      expect(content.updates).toEqual([])
    })

    it('record data that is not an object gives an empty first state', async () => {
      const { h, recordId } = await arrange([1, 2, 3], 1)
      const outcome = await opened(h, recordId)
      expect(fieldsOf(outcome.state)).toEqual({})
    })
  })

  describe(`${label}: storing an update`, () => {
    it('each update takes the next sequence number of its generation and leaves the content unconfirmed', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      expect(await h.store.appendUpdate(first.lease, live.set('f1', 'a'))).toBe(2)
      expect(await h.store.appendUpdate(first.lease, live.set('f1', 'b'))).toBe(3)
      expect(await h.control(recordId)).toEqual({ incarnation: first.lease.incarnation, epoch: first.lease.epoch, writtenSeq: 3, confirmedSeq: 1, baseVersion: 7, owner: A, claim: first.lease.claim })
      expect((await h.content(recordId)).updates).toEqual([
        { epoch: first.lease.epoch, seq: 2 },
        { epoch: first.lease.epoch, seq: 3 },
      ])
    })

    it.each([
      ['another generation', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, epoch: 'some-other-generation' })],
      ['another holder', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, owner: B })],
      ['another claim', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, claim: 'some-other-claim' })],
    ])('an update under %s is not stored', async (_label, wrong) => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      expect(await h.store.appendUpdate(wrong(first.lease), live.set('f1', 'x'))).toBeNull()
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
    })

    it('an update that arrives after its generation was retired is not stored, and is not in the next generation', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      const late = live.set('f1', 'late')
      expect(await h.store.invalidate(first.lease)).toBe(true)
      expect(await h.store.appendUpdate(first.lease, late)).toBeNull()
      const second = await opened(h, recordId, B)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one', f2: 2 })
      expect((await h.content(recordId)).updates).toEqual([])
    })
  })

  describe(`${label}: confirming`, () => {
    async function withThreeWritten() {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'a'))
      await h.store.appendUpdate(first.lease, live.set('f1', 'b'))
      return { h, recordId, lease: first.lease, live }
    }

    it('confirms up to the number the caller names and no further: a later write stays unconfirmed', async () => {
      const { h, recordId, lease } = await withThreeWritten()
      expect(await h.store.confirm(lease, 2, null)).toBe(true)
      expect(await h.control(recordId)).toEqual({ incarnation: lease.incarnation, epoch: lease.epoch, writtenSeq: 3, confirmedSeq: 2, baseVersion: 7, owner: A, claim: lease.claim })
    })

    it('a confirmation sent before a later write and applied after it does not confirm that write', async () => {
      const { h, recordId, lease, live } = await withThreeWritten()
      // The caller judged at 3; one more update is stored before the confirmation lands.
      expect(await h.store.appendUpdate(lease, live.set('f1', 'c'))).toBe(4)
      expect(await h.store.confirm(lease, 3, null)).toBe(true)
      const control = await h.control(recordId)
      expect(control).toMatchObject({ writtenSeq: 4, confirmedSeq: 3 })
      // Still unconfirmed, so a later opener does not load it.
      await h.setControl(recordId, { ...control!, owner: null, claim: null })
      const second = await opened(h, recordId, B)
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(lease.epoch)
    })

    it('never moves the confirmed number back', async () => {
      const { h, recordId, lease } = await withThreeWritten()
      expect(await h.store.confirm(lease, 3, null)).toBe(true)
      expect(await h.store.confirm(lease, 2, null)).toBe(true)
      expect(await h.control(recordId)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3 })
    })

    it('records the record version only when one is given', async () => {
      const { h, recordId, lease } = await withThreeWritten()
      expect(await h.store.confirm(lease, 2, null)).toBe(true)
      expect((await h.control(recordId))!.baseVersion).toBe(7)
      expect(await h.store.confirm(lease, 3, 12)).toBe(true)
      expect(await h.control(recordId)).toMatchObject({ confirmedSeq: 3, baseVersion: 12 })
    })

    it.each([
      ['another generation', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, epoch: 'some-other-generation' })],
      ['another holder', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, owner: B })],
      ['another claim', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, claim: 'some-other-claim' })],
    ])('a confirmation under %s changes nothing', async (_label, wrong) => {
      const { h, recordId, lease } = await withThreeWritten()
      const before = await h.control(recordId)
      expect(await h.store.confirm(wrong(lease), 3, 12)).toBe(false)
      expect(await h.control(recordId)).toEqual(before)
    })

    it('a number above what is written is refused and changes nothing', async () => {
      const { h, recordId, lease } = await withThreeWritten()
      const before = await h.control(recordId)
      await expect(h.store.confirm(lease, 4, null)).rejects.toThrow()
      expect(await h.control(recordId)).toEqual(before)
    })
  })

  describe(`${label}: releasing`, () => {
    async function quietAtThree() {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'a'))
      await h.store.appendUpdate(first.lease, live.set('f3', 'b'))
      await h.store.confirm(first.lease, 3, 8)
      return { h, recordId, lease: first.lease, live }
    }

    it('a quiet document is given up: snapshot stored, covered updates removed, confirmed and unheld together', async () => {
      const { h, recordId, lease, live } = await quietAtThree()
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 3 })).toBe('released')
      expect(await h.control(recordId)).toEqual({ incarnation: lease.incarnation, epoch: lease.epoch, writtenSeq: 4, confirmedSeq: 4, baseVersion: 8, owner: null, claim: null })
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: lease.epoch, seq: 4 })
      expect(fieldsOf(content.snapshot!.state)).toEqual({ f1: 'a', f2: 2, f3: 'b' })
      expect(content.updates).toEqual([])
    })

    it('a write stored after the document was judged quiet stops the release: nothing of it stays and the document is still held', async () => {
      const { h, recordId, lease, live } = await quietAtThree()
      // Judged quiet at 3 with this snapshot; then one more update is stored before the release runs.
      const judged = { ...live.encoded(), quietSeq: 3 }
      expect(await h.store.appendUpdate(lease, live.set('f4', 'slipped in'))).toBe(4)
      const before = { control: await h.control(recordId), content: await h.content(recordId) }

      expect(await h.store.release(lease, judged)).toBe('interleaved')

      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      expect(before.control).toEqual({ incarnation: lease.incarnation, epoch: lease.epoch, writtenSeq: 4, confirmedSeq: 3, baseVersion: 8, owner: A, claim: lease.claim })
      // The holder is still the holder: it can store, confirm and release later.
      expect(await h.store.confirm(lease, 4, null)).toBe(true)
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 4 })).toBe('released')
      expect(await h.control(recordId)).toMatchObject({ writtenSeq: 5, confirmedSeq: 5, owner: null, claim: null })
    })

    it('a write that arrives after the release is not stored: the document is no longer held', async () => {
      const { h, recordId, lease, live } = await quietAtThree()
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 3 })).toBe('released')
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      expect(await h.store.appendUpdate(lease, live.set('f4', 'too late'))).toBeNull()
      expect(await h.store.confirm(lease, 4, null)).toBe(false)
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      // Retiring the generation is no longer this holder's to do either.
      expect(await h.store.invalidate(lease)).toBe(false)
      expect(await h.control(recordId)).toEqual(before.control)
    })

    it('a release that arrives after the generation was retired stores no snapshot', async () => {
      const { h, recordId, lease, live } = await quietAtThree()
      expect(await h.store.invalidate(lease)).toBe(true)
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 3 })).toBe('stale')
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      // The next opener gets the record, not the retired content.
      const second = await opened(h, recordId, B)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one', f2: 2 })
    })

    it.each([
      ['another holder', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, owner: B })],
      ['another claim', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, claim: 'some-other-claim' })],
    ])('a release under %s changes nothing', async (_label, wrong) => {
      const { h, recordId, lease, live } = await quietAtThree()
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      expect(await h.store.release(wrong(lease), { ...live.encoded(), quietSeq: 3 })).toBe('stale')
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
    })

    it('only updates the snapshot covers are removed', async () => {
      const { h, recordId, lease, live } = await quietAtThree()
      // An update row above the judged number that the release must not touch. It is placed by hand
      // under the number the snapshot will take, which no real write can do; the release still goes
      // through, and the row is still there.
      await h.putUpdateRow(recordId, lease.epoch, 9, live.set('f9', 'kept'))
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 3 })).toBe('released')
      expect((await h.content(recordId)).updates).toEqual([{ epoch: lease.epoch, seq: 9 }])
    })
  })

  describe(`${label}: one claim per open`, () => {
    it('every open that hands out a document makes a claim of its own, and the control row carries the claim of the holder', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(first.lease.claim).toBeTruthy()
      expect((await h.control(recordId))!.claim).toBe(first.lease.claim)
      expect(await h.store.release(first.lease, { ...seedOf({ f1: 'one', f2: 2 }), quietSeq: 1 })).toBe('released')
      expect((await h.control(recordId))!.claim).toBeNull()
      const second = await opened(h, recordId)
      expect(second.rebuilt).toBe(false)
      expect(second.lease.epoch).toBe(first.lease.epoch)
      expect(second.lease.owner).toBe(first.lease.owner)
      expect(second.lease.claim).not.toBe(first.lease.claim)
      expect((await h.control(recordId))!.claim).toBe(second.lease.claim)
    })

    it('the same instance gives a document up and opens it again: nothing sent under the earlier claim is stored', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      expect(await h.store.appendUpdate(first.lease, live.set('f1', 'edited'))).toBe(2)
      expect(await h.store.confirm(first.lease, 2, null)).toBe(true)
      // A write of the first document that is still on its way when the document is given up.
      const stuck = live.set('f9', 'sent before the release, lands after the reopen')
      expect(await h.store.release(first.lease, { ...seedOf({ f1: 'edited', f2: 2 }), quietSeq: 2 })).toBe('released')

      // Same instance, same generation: only the claim differs from the first lease.
      const second = await opened(h, recordId)
      expect({ rebuilt: second.rebuilt, epoch: second.lease.epoch, owner: second.lease.owner })
        .toEqual({ rebuilt: false, epoch: first.lease.epoch, owner: first.lease.owner })
      const before = { control: await h.control(recordId), content: await h.content(recordId) }

      expect(await h.store.appendUpdate(first.lease, stuck)).toBeNull()
      expect(await h.store.confirm(first.lease, 3, 99)).toBe(false)
      expect(await h.store.release(first.lease, { ...live.encoded(), quietSeq: 3 })).toBe('stale')
      expect(await h.store.invalidate(first.lease)).toBe(false)
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)

      // The current claim writes as usual, and what it loads later has nothing of the stuck write.
      const liveAgain = liveDoc(second.state)
      expect(await h.store.appendUpdate(second.lease, liveAgain.set('f3', 'second'))).toBe(4)
      expect(await h.store.confirm(second.lease, 4, null)).toBe(true)
      expect(await h.store.release(second.lease, { ...liveAgain.encoded(), quietSeq: 4 })).toBe('released')
      const third = await opened(h, recordId, B)
      expect(fieldsOf(third.state)).toEqual({ f1: 'edited', f2: 2, f3: 'second' })
    })

    it('retiring a generation and building it again leaves no claim behind for the earlier lease', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(await h.store.invalidate(first.lease)).toBe(true)
      expect((await h.control(recordId))!.claim).toBeNull()
      const second = await opened(h, recordId)
      expect(second.lease.claim).not.toBe(first.lease.claim)
      expect(await h.store.appendUpdate({ ...second.lease, claim: first.lease.claim }, new Uint8Array([0, 0]))).toBeNull()
    })
  })

  describe(`${label}: heartbeats, and who may claim`, () => {
    it('an instance without a heartbeat row claims nothing', async () => {
      const { h, recordId } = await arrange()
      const stranger = h.newInstanceId()
      expect(await h.store.open(recordId, stranger, plain)).toEqual({ kind: 'not-ready' })
      expect(await h.control(recordId)).toBeNull()
      expect(await h.content(recordId)).toEqual({ snapshot: null, updates: [] })
      // With its heartbeat written first, the same open goes through.
      await h.store.beat(stranger)
      expect((await opened(h, recordId, stranger)).lease.owner).toBe(stranger)
    })

    it('an instance whose own heartbeat is stale claims nothing, also what nobody holds', async () => {
      const { h, recordId, lease } = await releasedGeneration()
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      await h.ageHeartbeat(B, h.holderExpirySeconds + 5)
      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'not-ready' })
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      await h.store.beat(B)
      expect((await opened(h, recordId, B)).lease.epoch).toBe(lease.epoch)
    })

    it('a heartbeat is written once per instance and refreshed in place', async () => {
      const { h } = await arrange()
      const one = h.newInstanceId()
      expect(await h.hasHeartbeat(one)).toBe(false)
      await h.store.beat(one)
      await h.ageHeartbeat(one, h.holderExpirySeconds + 5)
      await h.store.beat(one)
      expect(await h.hasHeartbeat(one)).toBe(true)
      // Refreshed: it can claim again.
      const recordId = h.newRecordId()
      await h.putRecord(recordId, { f1: 'x' }, 1)
      expect((await opened(h, recordId, one)).lease.owner).toBe(one)
    })

    it('an instance that stops in order removes its own heartbeat: what it still holds can be taken over at once, and no other heartbeat is touched', async () => {
      const { h, recordId } = await arrange()
      const stopping = h.newInstanceId()
      const other = h.newInstanceId()
      await h.store.beat(stopping)
      await h.store.beat(other)
      const held = await opened(h, recordId, stopping)
      // While its heartbeat is fresh the record is refused to anybody else.
      expect(await h.store.open(recordId, other, plain)).toEqual({ kind: 'held-elsewhere' })

      await h.store.endHeartbeat(stopping)

      expect(await h.hasHeartbeat(stopping)).toBe(false)
      expect(await h.hasHeartbeat(other)).toBe(true)
      const taken = await opened(h, recordId, other)
      expect(taken.lease.owner).toBe(other)
      expect(taken.lease.epoch).not.toBe(held.lease.epoch)
      // Removing it once more, or for an instance that never wrote one, changes nothing.
      await h.store.endHeartbeat(stopping)
      await h.store.endHeartbeat(h.newInstanceId())
      expect(await h.hasHeartbeat(other)).toBe(true)
    })

    it('heartbeat rows of instances long gone are removed, unless the instance still holds a document or is the caller', async () => {
      const { h, recordId } = await arrange()
      const longGone = h.newInstanceId()
      const goneButHolding = h.newInstanceId()
      const recentlyGone = h.newInstanceId()
      const caller = h.newInstanceId()
      for (const one of [longGone, goneButHolding, recentlyGone, caller]) await h.store.beat(one)
      await opened(h, recordId, goneButHolding)
      const longAgo = h.holderExpirySeconds * h.deadHeartbeatFactor + 60
      await h.ageHeartbeat(longGone, longAgo)
      await h.ageHeartbeat(goneButHolding, longAgo)
      await h.ageHeartbeat(caller, longAgo)
      await h.ageHeartbeat(recentlyGone, h.holderExpirySeconds + 5)

      expect(await h.store.removeDeadHeartbeats(caller)).toBeGreaterThanOrEqual(1)

      expect(await h.hasHeartbeat(longGone)).toBe(false)
      expect(await h.hasHeartbeat(goneButHolding)).toBe(true)
      expect(await h.hasHeartbeat(recentlyGone)).toBe(true)
      expect(await h.hasHeartbeat(caller)).toBe(true)
    })
  })

  describe(`${label}: taking over from a holder that is gone`, () => {
    /** A holds the document with two stored updates; `confirmedSeq` of them are confirmed. A's heartbeat is fresh. */
    async function heldByA(confirmedSeq: number) {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'edited'))
      await h.store.appendUpdate(first.lease, live.set('f3', true))
      await h.store.confirm(first.lease, confirmedSeq, null)
      return { h, recordId, lease: first.lease, live }
    }

    it('a holder that is alive keeps its document, however often another instance asks', async () => {
      const { h, recordId, lease } = await heldByA(3)
      // Half the limit: old, and well inside it also when the store answers slowly.
      await h.ageHeartbeat(A, Math.floor(h.holderExpirySeconds / 2))
      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'held-elsewhere' })
      expect(await h.control(recordId)).toMatchObject({ epoch: lease.epoch, owner: A, claim: lease.claim })
    })

    it.each([
      ['its heartbeat is stale', async (h: DocumentStoreHarness) => h.ageHeartbeat(A, h.holderExpirySeconds + 5)],
      ['it has no heartbeat row at all', async (h: DocumentStoreHarness) => h.removeHeartbeat(A)],
    ])('everything confirmed and %s: the document is taken over under a new generation and the stored content is carried over', async (_label, gone) => {
      const { h, recordId, lease, live } = await heldByA(3)
      await gone(h)

      const taken = await opened(h, recordId, B)
      expect(taken.rebuilt).toBe(false)
      expect(taken.lease.epoch).not.toBe(lease.epoch)
      expect(taken.lease.claim).not.toBe(lease.claim)
      expect(taken.writtenSeq).toBe(3)
      expect(fieldsOf(taken.state)).toEqual({ f1: 'edited', f2: 2, f3: true })
      expect(await h.control(recordId)).toEqual({ incarnation: taken.lease.incarnation, epoch: taken.lease.epoch, writtenSeq: 3, confirmedSeq: 3, baseVersion: 7, owner: B, claim: taken.lease.claim })
      // The stored rows now stand under the new generation, with the numbers they had.
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: taken.lease.epoch, seq: 1 })
      expect(content.updates).toEqual([{ epoch: taken.lease.epoch, seq: 2 }, { epoch: taken.lease.epoch, seq: 3 }])

      // The earlier holder comes back: nothing it sends is stored, and nothing is its to retire.
      const before = { control: await h.control(recordId), content: await h.content(recordId) }
      await h.store.beat(A)
      expect(await h.store.appendUpdate(lease, live.set('f9', 'from the earlier holder'))).toBeNull()
      expect(await h.store.confirm(lease, 3, 99)).toBe(false)
      expect(await h.store.release(lease, { ...live.encoded(), quietSeq: 3 })).toBe('stale')
      expect(await h.store.invalidate(lease)).toBe(false)
      expect({ control: await h.control(recordId), content: await h.content(recordId) }).toEqual(before)
      // And the earlier holder is now the one that is told the document is held elsewhere.
      expect(await h.store.open(recordId, A, plain)).toEqual({ kind: 'held-elsewhere' })
      // The new holder goes on from the carried numbers.
      expect(await h.store.appendUpdate(taken.lease, liveDoc(taken.state).set('f4', 'new holder'))).toBe(4)
    })

    it('unconfirmed content of a holder that is gone is not carried over: the document is built from the record under the new generation', async () => {
      const { h, recordId, lease } = await heldByA(2)
      await h.ageHeartbeat(A, h.holderExpirySeconds + 5)

      const taken = await opened(h, recordId, B)
      expect(taken.rebuilt).toBe(true)
      expect(taken.lease.epoch).not.toBe(lease.epoch)
      expect(fieldsOf(taken.state)).toEqual({ f1: 'one', f2: 2 })
      expect(await h.control(recordId)).toEqual({ incarnation: taken.lease.incarnation, epoch: taken.lease.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 7, owner: B, claim: taken.lease.claim })
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: taken.lease.epoch, seq: 1 })
      expect(content.updates).toEqual([])
    })

    it('a generation that looks clean is taken over under a new generation all the same', async () => {
      // Nothing was written after the first state: the row reads as clean as a row can.
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      await h.removeHeartbeat(A)
      const taken = await opened(h, recordId, B)
      expect(taken.lease.epoch).not.toBe(first.lease.epoch)
      expect(taken.rebuilt).toBe(false)
    })

    it('a taken-over document whose record moved on meanwhile is built from the record', async () => {
      const { h, recordId, lease } = await heldByA(3)
      await h.putRecord(recordId, { f1: 'written elsewhere' }, 9)
      await h.ageHeartbeat(A, h.holderExpirySeconds + 5)
      const taken = await opened(h, recordId, B)
      expect(taken.rebuilt).toBe(true)
      expect(taken.lease.epoch).not.toBe(lease.epoch)
      expect(taken.baseVersion).toBe(9)
      expect(fieldsOf(taken.state)).toEqual({ f1: 'written elsewhere' })
      expect((await h.content(recordId)).updates).toEqual([])
    })

    it('a holder that refreshed its heartbeat in time is not taken over', async () => {
      const { h, recordId, lease } = await heldByA(3)
      await h.ageHeartbeat(A, h.holderExpirySeconds + 5)
      await h.store.beat(A)
      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'held-elsewhere' })
      expect(await h.control(recordId)).toMatchObject({ epoch: lease.epoch, owner: A })
    })

    it('a record that is gone is cleaned up by the instance that would have taken it over', async () => {
      const { h, recordId } = await heldByA(3)
      await h.removeRecord(recordId)
      await h.removeHeartbeat(A)
      expect(await h.store.open(recordId, B, plain)).toEqual({ kind: 'record-missing' })
      expect(await h.control(recordId)).toBeNull()
      expect(await h.content(recordId)).toEqual({ snapshot: null, updates: [] })
    })
  })

  describe(`${label}: what a holder reads back about its documents`, () => {
    it('the generation, the holder, the claim and the record version, for every record asked about', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const never = h.newRecordId()
      const gone = h.newRecordId()
      await h.putRecord(gone, { f1: 'x' }, 4)
      const other = await opened(h, gone, B)
      await h.removeRecord(gone)

      const facts = await h.store.inspect([recordId, never, gone])
      expect(facts.get(recordId)).toEqual({ epoch: first.lease.epoch, owner: A, claim: first.lease.claim, recordVersion: 7, incarnation: first.lease.incarnation ?? null, bindingChanged: false })
      expect(facts.get(never)).toEqual({ epoch: null, owner: null, claim: null, recordVersion: null, incarnation: null, bindingChanged: false })
      expect(facts.get(gone)).toEqual({ epoch: other.lease.epoch, owner: B, claim: other.lease.claim, recordVersion: null, incarnation: null, bindingChanged: false })
      expect((await h.store.inspect([])).size).toBe(0)
    })
  })

  describe(`${label}: retiring a generation`, () => {
    it('gives the record a new generation with nothing written and nobody holding it', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'a'))
      expect(await h.store.invalidate(first.lease)).toBe(true)
      const control = await h.control(recordId)
      expect(control).toEqual({ incarnation: first.lease.incarnation, epoch: control!.epoch, writtenSeq: 0, confirmedSeq: 0, baseVersion: null, owner: null, claim: null })
      expect(control!.epoch).not.toBe(first.lease.epoch)
    })

    it.each([
      ['another generation', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, epoch: 'some-other-generation' })],
      ['another holder', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, owner: B })],
      ['another claim', (lease: YjsDocumentLease): YjsDocumentLease => ({ ...lease, claim: 'some-other-claim' })],
    ])('under %s it changes nothing and says so', async (_label, wrong) => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const before = await h.control(recordId)
      expect(await h.store.invalidate(wrong(first.lease))).toBe(false)
      expect(await h.control(recordId)).toEqual(before)
    })

    it('a second retirement of the same generation changes nothing', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(await h.store.invalidate(first.lease)).toBe(true)
      const after = await h.control(recordId)
      expect(await h.store.invalidate(first.lease)).toBe(false)
      expect(await h.control(recordId)).toEqual(after)
    })
  })

  describe(`${label}: sweeping`, () => {
    it('removes the content of a retired generation once it is old enough, and keeps the content of the current one', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'retired'))
      await h.store.invalidate(first.lease)
      // The retired generation still has its snapshot and its update.
      expect((await h.content(recordId)).updates).toEqual([{ epoch: first.lease.epoch, seq: 2 }])

      await h.store.sweep()
      // Written a moment ago: left for a later pass.
      expect((await h.content(recordId)).updates).toHaveLength(1)
      expect((await h.content(recordId)).snapshot).not.toBeNull()

      await h.ageContent(recordId, h.sweepMinAgeSeconds + 60)
      const swept = await h.store.sweep()
      expect(swept.contentRows).toBeGreaterThanOrEqual(2)
      expect(await h.content(recordId)).toEqual({ snapshot: null, updates: [] })
      // The control row of a record that exists stays.
      expect(await h.control(recordId)).not.toBeNull()
    })

    it('keeps old content of the current generation', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      await h.store.appendUpdate(first.lease, live.set('f1', 'current'))
      await h.ageContent(recordId, h.sweepMinAgeSeconds + 60)
      await h.store.sweep()
      const content = await h.content(recordId)
      expect(content.snapshot).toMatchObject({ epoch: first.lease.epoch, seq: 1 })
      expect(content.updates).toEqual([{ epoch: first.lease.epoch, seq: 2 }])
    })

    it('removes old content stored before generations existed, with or without a control row', async () => {
      const h = harnessOf()
      await h.store.beat(A)
      const withControl = h.newRecordId()
      const without = h.newRecordId()
      await h.putRecord(withControl, { f1: 'x' }, 1)
      await h.putRecord(without, { f1: 'x' }, 1)
      const first = await opened(h, withControl)
      const stale = seedOf({ f1: 'from before' })
      await h.putLegacyContent(withControl, null, [stale.state])
      await h.putLegacyContent(without, stale.state, [stale.state])
      await h.ageContent(withControl, h.sweepMinAgeSeconds + 60)
      await h.ageContent(without, h.sweepMinAgeSeconds + 60)

      await h.store.sweep()

      expect(await h.content(without)).toEqual({ snapshot: null, updates: [] })
      const kept = await h.content(withControl)
      expect(kept.snapshot).toMatchObject({ epoch: first.lease.epoch })
      expect(kept.updates).toEqual([])
    })

    it('removes the control row of a record that is gone when nobody holds it, and keeps one that is held', async () => {
      const h = harnessOf()
      await h.store.beat(A)
      const unheld = h.newRecordId()
      const held = h.newRecordId()
      await h.putRecord(unheld, { f1: 'x' }, 1)
      await h.putRecord(held, { f1: 'x' }, 1)
      const first = await opened(h, unheld)
      await h.store.invalidate(first.lease)
      const second = await opened(h, held)
      await h.removeRecord(unheld)
      await h.removeRecord(held)

      const swept = await h.store.sweep()

      expect(swept.controlRows).toBeGreaterThanOrEqual(1)
      expect(await h.control(unheld)).toBeNull()
      expect(await h.control(held)).toMatchObject({ epoch: second.lease.epoch, owner: A })
    })
  })

  describe(`${label}: the lock of the record is read when its document is opened`, () => {
    const locked = { locked: true, lockedBy: 'user-who-locked', createdBy: 'user-who-created' }

    it('a record that is not locked and names no creator', async () => {
      const { h, recordId } = await arrange()
      expect((await opened(h, recordId)).lock).toEqual({ locked: false, lockedBy: null, createdBy: null })
    })

    it('a locked record: locked, by whom, and who created it, for a document built from the record', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      await h.putRecord(recordId, { f1: 'one' }, 7, locked)
      await h.store.beat(A)
      const outcome = await opened(h, recordId)
      expect(outcome.rebuilt).toBe(true)
      expect(outcome.lock).toEqual(locked)
    })

    it('and for a document that is loaded as it was stored: the lock is the one the record has now, not the one it had when the document was stored', async () => {
      const { h, recordId, lease } = await releasedGeneration()
      await h.putRecord(recordId, { f1: 'edited', f2: 2, f3: true }, 8, locked)
      const outcome = await opened(h, recordId)
      expect(outcome.rebuilt).toBe(false)
      expect(outcome.lease.epoch).toBe(lease.epoch)
      expect(outcome.lock).toEqual(locked)
    })

    it('a record that is not locked any more but names its creator', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      await h.putRecord(recordId, { f1: 'one' }, 7, { locked: false, lockedBy: null, createdBy: 'user-who-created' })
      await h.store.beat(A)
      expect((await opened(h, recordId)).lock).toEqual({ locked: false, lockedBy: null, createdBy: 'user-who-created' })
    })
  })

  describe(`${label}: a record as it is now, with what advanced its version`, () => {
    async function currentIncarnation(h: DocumentStoreHarness, recordId: string) {
      const current = (await h.store.inspect([recordId])).get(recordId)
      if (current?.incarnation === undefined) throw new Error('expected a verified record identity')
      return current.incarnation
    }
    const moved = {
      revisions: [
        { version: 6, action: 'update', source: 'rest', changedFieldIds: ['f0'] },
        { version: 8, action: 'update', source: 'automation', changedFieldIds: ['f1', 'f2'] },
        { version: 10, action: 'update', source: 'automation', changedFieldIds: [] },
      ],
      markers: [{ version: 7, kind: 'lock' }, { version: 9, kind: 'unlock' }],
    }

    it('every revision and marker after the version asked for, in order, with the record and its lock as they are now', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      await h.putRecord(recordId, { f1: 'now', f2: 2 }, 10, { locked: false, lockedBy: null, createdBy: 'user-who-created' })
      await h.putMovement(recordId, moved)
      const incarnation = await currentIncarnation(h, recordId)
      expect(await h.store.readMovement(recordId, 7, incarnation)).toEqual({
        currentVersion: 10,
        currentData: { f1: 'now', f2: 2 },
        lock: { locked: false, lockedBy: null, createdBy: 'user-who-created' },
        revisions: [moved.revisions[1], moved.revisions[2]],
        markers: [moved.markers[1]],
      })
      expect((await h.store.readMovement(recordId, 5, incarnation))?.revisions).toEqual(moved.revisions)
      expect((await h.store.readMovement(recordId, 5, incarnation))?.markers).toEqual(moved.markers)
    })

    it('nothing advanced it after the version asked for: the record as it is, and two empty lists', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      await h.putRecord(recordId, { f1: 'now' }, 10, { locked: true, lockedBy: 'user-who-locked', createdBy: null })
      await h.putMovement(recordId, moved)
      const incarnation = await currentIncarnation(h, recordId)
      expect(await h.store.readMovement(recordId, 10, incarnation)).toEqual({
        currentVersion: 10,
        currentData: { f1: 'now' },
        lock: { locked: true, lockedBy: 'user-who-locked', createdBy: null },
        revisions: [],
        markers: [],
      })
    })

    it('what advanced another record is not this record\'s, and a record that does not exist has no answer', async () => {
      const h = harnessOf()
      const recordId = h.newRecordId()
      const other = h.newRecordId()
      await h.putRecord(recordId, { f1: 'now' }, 10)
      await h.putRecord(other, { f1: 'other' }, 10)
      await h.putMovement(other, moved)
      const incarnation = await currentIncarnation(h, recordId)
      expect(await h.store.readMovement(recordId, 5, incarnation)).toMatchObject({ currentVersion: 10, revisions: [], markers: [] })
      expect(await h.store.readMovement(h.newRecordId(), 0, null)).toBeNull()
    })

    it('reading it changes nothing: neither the record, nor the control row of its document', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const before = await h.control(recordId)
      const incarnation = await currentIncarnation(h, recordId)
      await h.store.readMovement(recordId, 0, incarnation)
      expect(await h.control(recordId)).toEqual(before)
      expect(await h.store.appendUpdate(first.lease, liveDoc(first.state).set('f1', 'after'))).toBe(2)
    })
  })

  describe(`${label}: the place of a document, checked inside a transaction of the caller`, () => {
    it('the lease the document is held under is confirmed, and nothing about the control row changes', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const before = await h.control(recordId)
      expect(await h.inTransaction((query) => h.store.lockLease(first.lease, query))).toBe(true)
      expect(await h.control(recordId)).toEqual(before)
      // After that transaction has ended the document is written as before.
      expect(await h.store.appendUpdate(first.lease, liveDoc(first.state).set('f1', 'after'))).toBe(2)
    })

    it('a lease of a generation that was retired is not confirmed', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      expect(await h.store.invalidate(first.lease)).toBe(true)
      expect(await h.inTransaction((query) => h.store.lockLease(first.lease, query))).toBe(false)
    })

    it('a lease of an earlier claim is not confirmed once the same instance has opened the record again; the later one is', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const second = await opened(h, recordId)
      expect(second.lease.claim).not.toBe(first.lease.claim)
      expect(await h.inTransaction((query) => h.store.lockLease(first.lease, query))).toBe(false)
      expect(await h.inTransaction((query) => h.store.lockLease(second.lease, query))).toBe(true)
    })

    it('each of the three things a lease names is compared by itself: a lease that differs from the one the document is held under in its generation only, in its holder only, or in its claim only is not confirmed', async () => {
      const { h, recordId } = await arrange()
      const { lease } = await opened(h, recordId)
      const asked = (other: Partial<typeof lease>): Promise<boolean> => h.inTransaction((query) => h.store.lockLease({ ...lease, ...other }, query))
      expect(await asked({})).toBe(true)
      expect(await asked({ epoch: `${lease.epoch}-other` })).toBe(false)
      expect(await asked({ owner: B })).toBe(false)
      expect(await asked({ claim: `${lease.claim}-other` })).toBe(false)
      // Asking changed nothing: the lease itself is still confirmed.
      expect(await asked({})).toBe(true)
    })

    it('a lease is not confirmed after the document was given up, nor for a holder that is not the one the store names', async () => {
      const { h, recordId } = await arrange()
      const first = await opened(h, recordId)
      const live = liveDoc(first.state)
      expect(await h.store.release(first.lease, { ...live.encoded(), quietSeq: 1 })).toBe('released')
      expect(await h.inTransaction((query) => h.store.lockLease(first.lease, query))).toBe(false)
      const again = await opened(h, recordId, B)
      expect(await h.inTransaction((query) => h.store.lockLease({ ...again.lease, owner: A }, query))).toBe(false)
      expect(await h.inTransaction((query) => h.store.lockLease(again.lease, query))).toBe(true)
    })

    it('a record that has no control row confirms no lease', async () => {
      const { h, recordId } = await arrange()
      const lease = { recordId, epoch: 'no-generation', owner: A, claim: 'no-claim' }
      expect(await h.inTransaction((query) => h.store.lockLease(lease, query))).toBe(false)
    })
  })
}
