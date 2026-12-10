/**
 * The document store kept in memory, for tests that do not have a database.
 *
 * It follows the same rules as the PostgreSQL store, operation by operation; the two are held to the
 * same cases (tests/helpers/yjs-document-store-contract.ts). Every operation applies its whole effect
 * in one synchronous step, which is what a transaction gives the real store.
 *
 * A test can step in around an operation:
 *   - `before` runs first; throwing there means nothing was stored;
 *   - `after` runs once the effect is in place and is handed its result; throwing there gives the
 *     caller an error although the write is stored, the case a caller cannot tell from a failure.
 * Either may return a promise, to hold an operation at that point.
 */
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import type {
  YjsHeldFacts,
  YjsDocumentLease,
  YjsDocumentStore,
  YjsOpenOptions,
  YjsOpenOutcome,
  YjsRecordMovement,
  YjsReleaseInput,
  YjsReleaseOutcome,
  YjsSweepResult,
  YjsTransactionQuery,
} from '../../src/collab/yjs-document-store'

export interface MemoryRecord {
  incarnation?: string | null
  data: unknown
  version: number
  /** The lock of the record; a record without one is not locked and has no creator. */
  lock?: { locked: boolean; lockedBy: string | null; createdBy: string | null }
}

const lockOf = (record: MemoryRecord) => ({ locked: false, lockedBy: null, createdBy: null, ...(record.lock ?? {}) })

export interface MemoryControl {
  incarnation?: string | null
  epoch: string
  writtenSeq: number
  confirmedSeq: number
  baseVersion: number | null
  owner: string | null
  claim: string | null
}

export interface MemorySnapshot {
  state: Uint8Array
  epoch: string | null
  seq: number | null
  writtenAt: number
}

export interface MemoryUpdate {
  recordId: string
  update: Uint8Array
  epoch: string | null
  seq: number | null
  writtenAt: number
}

export type MemoryStoreOperation = 'open' | 'appendUpdate' | 'confirm' | 'release' | 'invalidate' | 'sweep' | 'beat' | 'endHeartbeat' | 'removeDeadHeartbeats' | 'inspect' | 'lockLease' | 'readMovement'

export interface MemoryDocumentWorld {
  records: Map<string, MemoryRecord>
  control: Map<string, MemoryControl>
  snapshots: Map<string, MemorySnapshot>
  updates: MemoryUpdate[]
  /** The time of the last heartbeat of each instance, in the seconds of `now`. */
  heartbeats: Map<string, number>
  /** Every operation on a record that reached the store, in order: `operation:recordId`. */
  log: string[]
  /** Heartbeats, removals of dead heartbeat rows and inspections, in order: `operation:instance or records`. */
  heartbeatLog: string[]
  /** Every check of a lease made inside a record write, in order: `lockLease:recordId`. */
  lockLog: string[]
  /** What advanced the version of each record: its revisions and its version markers. */
  movements: Map<string, { revisions: YjsRecordMovement['revisions']; markers: YjsRecordMovement['markers'] }>
  before: ((operation: MemoryStoreOperation, recordId: string) => void | Promise<void>) | null
  after: ((operation: MemoryStoreOperation, recordId: string, result: unknown) => void | Promise<void>) | null
  /** Seconds; rows are stamped with it and the sweep compares against it. */
  now: () => number
  /**
   * When set, an open asks it for the record first and takes the answer as the committed record
   * (null: the record does not exist). For tests whose records live somewhere else.
   */
  readRecord: ((recordId: string) => Promise<MemoryRecord | null> | MemoryRecord | null) | null
}

export function createMemoryDocumentWorld(records: Iterable<[string, MemoryRecord]> = []): MemoryDocumentWorld {
  return {
    records: new Map(records),
    control: new Map(),
    snapshots: new Map(),
    updates: [],
    heartbeats: new Map(),
    log: [],
    heartbeatLog: [],
    lockLog: [],
    movements: new Map(),
    before: null,
    after: null,
    now: () => Date.now() / 1000,
    readRecord: null,
  }
}

/**
 * A store over records that a function supplies, for tests that only need documents to open: the
 * function gets the record id and answers its committed data, or null when the record does not
 * exist. Without a function every record exists and is empty. The version of the records is fixed,
 * or comes from a second function when a test moves it.
 */
export function seededMemoryStore(
  seed: (recordId: string) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null = () => ({}),
  version: number | ((recordId: string) => number | Promise<number>) = 1,
): { store: MemoryYjsDocumentStore; world: MemoryDocumentWorld } {
  const world = createMemoryDocumentWorld()
  world.readRecord = async (recordId) => {
    const data = await seed(recordId)
    return data ? { data, incarnation: null, version: typeof version === 'function' ? await version(recordId) : version } : null
  }
  return { store: new MemoryYjsDocumentStore(world), world }
}

function mergeStored(snapshot: Uint8Array, updates: Uint8Array[]): Uint8Array {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, snapshot)
    for (const update of updates) Y.applyUpdate(doc, update)
    return Y.encodeStateAsUpdate(doc)
  } finally {
    doc.destroy()
  }
}

export class MemoryYjsDocumentStore implements YjsDocumentStore {
  constructor(
    readonly world: MemoryDocumentWorld,
    private readonly options: { newEpoch?: () => string; newClaim?: () => string; sweepMinAgeSeconds?: number; holderExpirySeconds?: number; deadHeartbeatFactor?: number } = {},
  ) {}

  private newEpoch(): string {
    return (this.options.newEpoch ?? randomUUID)()
  }

  private newClaim(): string {
    return (this.options.newClaim ?? randomUUID)()
  }

  private alive(instanceId: string): boolean {
    const beatAt = this.world.heartbeats.get(instanceId)
    return beatAt !== undefined && beatAt > this.world.now() - (this.options.holderExpirySeconds ?? 10)
  }

  beat(instanceId: string): Promise<void> {
    return this.around('beat', instanceId, () => {
      this.world.heartbeats.set(instanceId, this.world.now())
    })
  }

  endHeartbeat(instanceId: string): Promise<void> {
    return this.around('endHeartbeat', instanceId, () => {
      this.world.heartbeats.delete(instanceId)
    })
  }

  removeDeadHeartbeats(instanceId: string): Promise<number> {
    return this.around('removeDeadHeartbeats', instanceId, () => {
      const cutoff = this.world.now() - (this.options.holderExpirySeconds ?? 10) * (this.options.deadHeartbeatFactor ?? 10)
      const holders = new Set([...this.world.control.values()].map((control) => control.owner))
      let removed = 0
      for (const [other, beatAt] of [...this.world.heartbeats]) {
        if (other !== instanceId && beatAt < cutoff && !holders.has(other)) {
          this.world.heartbeats.delete(other)
          removed += 1
        }
      }
      return removed
    })
  }

  async inspect(recordIds: string[]): Promise<Map<string, YjsHeldFacts>> {
    // Records that live outside this world are read as they are now, not as they were at the open.
    if (this.world.readRecord) {
      for (const recordId of recordIds) {
        const record = await this.world.readRecord(recordId)
        if (record) this.world.records.set(recordId, record)
        else this.world.records.delete(recordId)
      }
    }
    return this.around('inspect', recordIds.join(','), () => {
      const facts = new Map<string, YjsHeldFacts>()
      for (const recordId of recordIds) {
        const control = this.world.control.get(recordId)
        facts.set(recordId, {
          incarnation: this.world.records.get(recordId)?.incarnation ?? null,
          bindingChanged: control?.incarnation !== undefined && this.world.records.has(recordId) && control.incarnation !== this.world.records.get(recordId)?.incarnation,
          epoch: control?.epoch ?? null,
          owner: control?.owner ?? null,
          claim: control?.claim ?? null,
          recordVersion: this.world.records.get(recordId)?.version ?? null,
        })
      }
      return facts
    })
  }

  private async around<T>(operation: MemoryStoreOperation, recordId: string, effect: () => T): Promise<T> {
    const ofRecords = operation !== 'beat' && operation !== 'endHeartbeat' && operation !== 'removeDeadHeartbeats' && operation !== 'inspect'
    ;(operation === 'lockLease' || operation === 'readMovement' ? this.world.lockLog : ofRecords ? this.world.log : this.world.heartbeatLog).push(`${operation}:${recordId}`)
    if (this.world.before) await this.world.before(operation, recordId)
    if (operation === 'open' && this.world.readRecord) {
      const record = await this.world.readRecord(recordId)
      if (record) this.world.records.set(recordId, record)
      else this.world.records.delete(recordId)
    }
    const result = effect()
    if (this.world.after) await this.world.after(operation, recordId, result)
    return result
  }

  async readMovement(recordId: string, afterVersion: number, incarnation: string | null): Promise<YjsRecordMovement | null> {
    if (incarnation === undefined) throw new Error('record identity unavailable')
    // Records that live outside this world are read as they are now.
    if (this.world.readRecord) {
      const record = await this.world.readRecord(recordId)
      if (record) this.world.records.set(recordId, record)
      else this.world.records.delete(recordId)
    }
    return this.around('readMovement', recordId, () => {
      const record = this.world.records.get(recordId)
      if (!record || record.incarnation !== incarnation) return null
      const moved = this.world.movements.get(recordId) ?? { revisions: [], markers: [] }
      const within = <T extends { version: number }>(steps: T[]): T[] =>
        steps.filter((step) => step.version > afterVersion && step.version <= record.version).sort((a, b) => a.version - b.version)
      return {
        currentVersion: record.version,
        currentData: record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? { ...(record.data as Record<string, unknown>) } : {},
        lock: lockOf(record),
        revisions: within(moved.revisions).map((one) => ({ ...one, changedFieldIds: [...one.changedFieldIds] })),
        markers: within(moved.markers).map((one) => ({ ...one })),
      }
    })
  }

  /**
   * In memory nothing is locked: the answer is what the control row names at this moment. That the
   * row cannot change until the caller's transaction ends is decided on a real database only.
   */
  lockLease(lease: YjsDocumentLease, _query: YjsTransactionQuery): Promise<boolean> {
    return this.around('lockLease', lease.recordId, () => this.current(lease) !== null)
  }

  private current(lease: YjsDocumentLease): MemoryControl | null {
    const control = this.world.control.get(lease.recordId)
    return control && control.epoch === lease.epoch && control.owner === lease.owner && control.claim === lease.claim ? control : null
  }

  open(recordId: string, owner: string, options: YjsOpenOptions): Promise<YjsOpenOutcome> {
    return this.around('open', recordId, (): YjsOpenOutcome => {
      const world = this.world
      if (!this.alive(owner)) return { kind: 'not-ready' }
      const control = world.control.get(recordId) ?? { epoch: this.newEpoch(), writtenSeq: 0, confirmedSeq: 0, baseVersion: null, owner: null, claim: null }
      const incarnation = world.records.get(recordId)?.incarnation
      const binding = incarnation === undefined ? {} : { incarnation }
      const sameRecord = control.incarnation === incarnation
      const retired = options.retiredLease
      const mustRebuild = options.mustRebuild && (!retired || (control.epoch === retired.epoch &&
        (control.claim === null || control.claim === retired.claim)))
      const claim = this.newClaim()
      // Taken over only from a holder whose heartbeat is stale or missing, always under a new generation.
      let rowEpoch = control.epoch
      let tookOver = false
      if (control.owner !== null && control.owner !== owner) {
        if (this.alive(control.owner) && (control.incarnation === undefined || incarnation === undefined || sameRecord || options.replacedEpoch !== control.epoch)) return { kind: 'held-elsewhere' }
        rowEpoch = this.newEpoch()
        tookOver = true
      }

      const record = world.records.get(recordId)
      if (!record) {
        // (a takeover that finds the record gone leaves nothing behind either)
        world.control.delete(recordId)
        world.snapshots.delete(recordId)
        world.updates = world.updates.filter((row) => row.recordId !== recordId)
        return { kind: 'record-missing' }
      }

      const stored = world.snapshots.get(recordId)
      const base = stored && stored.epoch === control.epoch ? stored : undefined
      const updates = world.updates
        .filter((row) => row.recordId === recordId && row.epoch === control.epoch)
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      const clean = control.writtenSeq === control.confirmedSeq
      const unheld = control.owner === null
      const intact = sameRecord && !mustRebuild && clean && base !== undefined
        && control.baseVersion !== null && control.baseVersion === record.version
      const loadable = unheld && intact

      if (tookOver && intact) {
        world.control.set(recordId, { ...control, epoch: rowEpoch, owner, claim })
        base.epoch = rowEpoch
        for (const row of updates) if ((row.seq ?? 0) <= control.confirmedSeq) row.epoch = rowEpoch
        return {
          kind: 'opened',
          lease: { recordId, epoch: rowEpoch, owner, claim, ...binding },
          state: mergeStored(base.state, updates.map((row) => row.update)),
          baseVersion: record.version,
          lock: lockOf(record),
          writtenSeq: control.writtenSeq,
          rebuilt: false,
        }
      }

      if (loadable) {
        world.control.set(recordId, { ...control, owner, claim })
        return {
          kind: 'opened',
          lease: { recordId, epoch: control.epoch, owner, claim, ...binding },
          state: mergeStored(base.state, updates.map((row) => row.update)),
          baseVersion: record.version,
          lock: lockOf(record),
          writtenSeq: control.writtenSeq,
          rebuilt: false,
        }
      }

      const empty = base === undefined && updates.length === 0
      const keepEpoch = tookOver || (!mustRebuild && unheld && clean && empty && (sameRecord || control.baseVersion === null))
      const epoch = keepEpoch ? rowEpoch : this.newEpoch()
      const seedSeq = keepEpoch && !tookOver ? control.writtenSeq + 1 : 1
      const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
        ? record.data as Record<string, unknown>
        : {}
      const seed = options.encodeSeed(data)
      world.control.set(recordId, { ...binding, epoch, writtenSeq: seedSeq, confirmedSeq: seedSeq, baseVersion: record.version, owner, claim })
      world.snapshots.set(recordId, { state: seed.state, epoch, seq: seedSeq, writtenAt: world.now() })
      world.updates = world.updates.filter((row) => row.recordId !== recordId || row.epoch === epoch)
      return {
        kind: 'opened',
        lease: { recordId, epoch, owner, claim, ...binding },
        state: seed.state,
        baseVersion: record.version,
        lock: lockOf(record),
        writtenSeq: seedSeq,
        rebuilt: true,
      }
    })
  }

  private hasContentTarget(lease: YjsDocumentLease, control: MemoryControl): boolean {
    const record = this.world.records.get(lease.recordId)
    return lease.incarnation !== undefined && record !== undefined && record.incarnation === lease.incarnation && control.incarnation === lease.incarnation
  }

  appendUpdate(lease: YjsDocumentLease, update: Uint8Array): Promise<number | null> {
    return this.around('appendUpdate', lease.recordId, () => {
      const control = this.current(lease)
      if (!control || !this.hasContentTarget(lease, control)) return null
      control.writtenSeq += 1
      this.world.updates.push({ recordId: lease.recordId, update, epoch: lease.epoch, seq: control.writtenSeq, writtenAt: this.world.now() })
      return control.writtenSeq
    })
  }

  confirm(lease: YjsDocumentLease, upToSeq: number, baseVersion: number | null): Promise<boolean> {
    return this.around('confirm', lease.recordId, () => {
      const control = this.current(lease)
      if (!control) return false
      const confirmed = Math.max(control.confirmedSeq, upToSeq)
      // The check the table carries: a confirmed number above the written one is refused.
      if (confirmed > control.writtenSeq) throw new Error('confirmed sequence number above the written one')
      control.confirmedSeq = confirmed
      if (baseVersion !== null) control.baseVersion = baseVersion
      return true
    })
  }

  release(lease: YjsDocumentLease, input: YjsReleaseInput): Promise<YjsReleaseOutcome> {
    return this.around('release', lease.recordId, (): YjsReleaseOutcome => {
      const control = this.current(lease)
      if (!control || !this.hasContentTarget(lease, control)) return 'stale'
      const seq = control.writtenSeq + 1
      // The snapshot must be the one write since the judgment; otherwise nothing of the release stays.
      if (seq !== input.quietSeq + 1) return 'interleaved'
      const world = this.world
      world.snapshots.set(lease.recordId, { state: input.state, epoch: lease.epoch, seq, writtenAt: world.now() })
      world.updates = world.updates.filter((row) => !(row.recordId === lease.recordId && row.epoch === lease.epoch && (row.seq ?? 0) <= input.quietSeq))
      control.writtenSeq = seq
      control.confirmedSeq = seq
      control.owner = null
      control.claim = null
      return 'released'
    })
  }

  invalidate(lease: YjsDocumentLease): Promise<boolean> {
    return this.around('invalidate', lease.recordId, () => {
      const control = this.current(lease)
      if (!control) return false
      this.world.control.set(lease.recordId, { ...control, epoch: this.newEpoch(), writtenSeq: 0, confirmedSeq: 0, baseVersion: null, owner: null, claim: null })
      return true
    })
  }

  sweep(): Promise<YjsSweepResult> {
    return this.around('sweep', '*', () => {
      const world = this.world
      const cutoff = world.now() - (this.options.sweepMinAgeSeconds ?? 600)
      const reachable = (recordId: string, epoch: string | null) => epoch !== null && world.control.get(recordId)?.epoch === epoch
      let contentRows = 0
      world.updates = world.updates.filter((row) => {
        const remove = row.writtenAt < cutoff && !reachable(row.recordId, row.epoch)
        if (remove) contentRows += 1
        return !remove
      })
      for (const [recordId, snapshot] of [...world.snapshots]) {
        if (snapshot.writtenAt < cutoff && !reachable(recordId, snapshot.epoch)) {
          world.snapshots.delete(recordId)
          contentRows += 1
        }
      }
      let controlRows = 0
      for (const [recordId, control] of [...world.control]) {
        if (control.owner === null && !world.records.has(recordId)) {
          world.control.delete(recordId)
          controlRows += 1
        }
      }
      return { contentRows, controlRows }
    })
  }
}
