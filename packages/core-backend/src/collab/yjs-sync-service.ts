import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { bindYjsRecord, getYjsRecordOwner, matchesYjsNotice, type YjsRecordIncarnation } from './yjs-record-incarnation'
import type { YjsDocumentLease, YjsDocumentStore, YjsOpenOutcome, YjsHeldFacts, YjsEncodedState, YjsRecordLock, YjsTransactionQuery } from './yjs-document-store'
import type { YjsCatchUpRange, YjsDocumentFieldValue } from './yjs-version-catch-up'

/**
 * Builds the first state of a record document from the record's committed data: the `fields` Y.Map.
 *
 * Seeding rule (see the loop below for the authoritative logic):
 *   - String values (free-text AND string-stored atomics like select/date) → a
 *     Y.Text pre-populated with the string, under the fieldId key (char-level merge).
 *   - Non-string ATOMIC values (number/currency/percent/rating/duration/boolean,
 *     multiSelect arrays) → a PLAIN value under the fieldId key, synced LWW per key
 *     via the Y.Map. The bridge persists these through the validated patchRecords
 *     path, so the stored shape is unchanged.
 *   - null/undefined → left absent (a delete; nothing to seed).
 *
 * Frontend binding: `useYjsTextField`/`useYjsCellBinding` bind Y.Text string cells;
 * `useYjsScalarCell` binds the FULL scalar set the grid has wired (since #2832/#2838/#2849):
 * number/currency/percent/boolean/rating/multiSelect/select/date/duration/dateTime. A cell with
 * no active binding (a genuine free-text field, or any field once the doc is empty) falls
 * back to the existing REST edit path.
 */
/**
 * Writes one value of a record into the `fields` map of a record document, in the encoding a
 * document is seeded with. Used for the seed and for a value the server takes from the record
 * into a held document, so that the two can never differ. Returns false when nothing was written.
 */
export function writeRecordValue(fields: Y.Map<unknown>, fieldId: string, value: unknown): boolean {
  if (typeof value === 'string') {
    // Free-text / atomic-string: Y.Text gives char-level collaborative merge.
    const yText = new Y.Text()
    yText.insert(0, value)
    fields.set(fieldId, yText)
    return true
  }
  if (value !== null && value !== undefined) {
    // Non-string ATOMIC fields (number/currency/percent/rating/duration/boolean,
    // multiSelect arrays, etc.): a PLAIN value so they sync LWW per key
    // via the Y.Map (char-merge is meaningless for atomic values). The bridge
    // persists whatever's here through the validated patchRecords path, so the
    // stored shape is unchanged. (string-stored atomics like select/date stay
    // Y.Text for now — flipping their representation is a separate, gated decision.)
    fields.set(fieldId, value as never)
    return true
  }
  // null/undefined: left absent (a delete; nothing to write).
  return false
}

/**
 * The origin of a change the server itself writes into a held document from the record: a value an
 * automation wrote, taken in so that the document catches up with its record. It is nobody's edit.
 * The bridge does not turn it into a record write; it is stored and sent to the subscribers like
 * any other content of the document.
 */
export const YJS_SERVER_MERGE_ORIGIN = 'server-merge'

/** The entry of a document that holds what the server last took from the record for one field. */
export interface YjsMergeEntry {
  client: number
  clock: number
}

/** What a document holds for one field, in the terms the judgment of a catch-up uses. */
export function documentFieldOf(doc: Y.Doc, fieldId: string): YjsDocumentFieldValue {
  const held = doc.getMap('fields').get(fieldId)
  if (held instanceof Y.Text) return { kind: 'text', value: held.toString() }
  if (held === null || held === undefined) return { kind: 'absent' }
  return { kind: 'value', value: held }
}

export function encodeRecordSeed(data: Record<string, unknown>): YjsEncodedState {
  const doc = new Y.Doc()
  try {
    const fields = doc.getMap('fields')
    doc.transact(() => {
      for (const [fieldId, value] of Object.entries(data)) writeRecordValue(fields, fieldId, value)
    }, 'seed')
    return { state: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) }
  } finally {
    doc.destroy()
  }
}

type OpenedDocument = Extract<YjsOpenOutcome, { kind: 'opened' }>

function matchesOpenedDocument(opened: OpenedDocument, facts?: YjsHeldFacts): boolean {
  return !!facts && facts.recordVersion === opened.baseVersion && facts.incarnation === opened.lease.incarnation &&
    facts.epoch === opened.lease.epoch && facts.claim === opened.lease.claim && facts.owner === opened.lease.owner
}

/** A record document that cannot be served right now. */
export class YjsDocUnavailableError extends Error {
  constructor(message = 'Record document is not available') {
    super(message)
    this.name = 'YjsDocUnavailableError'
  }
}

/** The record document is held by another process instance: it is neither loaded nor rebuilt here. */
export class YjsDocHeldElsewhereError extends YjsDocUnavailableError {
  constructor(message = 'Record document is held by another instance') {
    super(message)
    this.name = 'YjsDocHeldElsewhereError'
  }
}

/** A store operation did not answer within the time the service gives it. It counts as not stored. */
/** A record write was about to be made from a document this instance no longer holds under its generation. */
export class YjsDocumentNotCurrentError extends Error {
  constructor() {
    super('the document this record write comes from is no longer the current one of its record')
    this.name = 'YjsDocumentNotCurrentError'
  }
}

export class YjsStoreDeadlineError extends Error {
  constructor(message = 'The document store did not answer in time') {
    super(message)
    this.name = 'YjsStoreDeadlineError'
  }
}

export interface YjsSyncServiceOptions {
  /** How long a single store statement (an update, a confirmation, a retirement) may take. */
  writeDeadlineMs?: number
  /** How long an open or a release may take. */
  transactionDeadlineMs?: number
  idleThresholdMs?: number
  cleanupIntervalMs?: number
  /**
   * How often this instance writes its heartbeat and checks what it believes it holds. It has no
   * default: without it no timer runs, and rounds happen only when `heartbeat()` is called.
   */
  heartbeatIntervalMs?: number
}

/** What a record write takes with it when it is taken out of the document: see `writeMark`. */
export interface YjsWriteMark {
  readonly doc: Y.Doc
  readonly ackedSeq: number
}

interface HeldDocument {
  doc: Y.Doc
  lease: YjsDocumentLease
  lastAccess: number
  /** Counts every time this document is handed to a subscriber. A release compares it across its wait. */
  handOuts: number
  /** The highest sequence number a store answer has been received for. */
  ackedSeq: number
  /** How far the stored content of this generation is known to be confirmed. */
  confirmedSeq: number
  /** The record version this document stands on. Decisions use this one, never the stored copy. */
  baseVersion: number
  openedVersion: number
  /** The lock of the record as it was read with that version. */
  lock: YjsRecordLock
  /**
   * For every field the server took from the record into this document: the entry that holds the
   * value it wrote, the last one for each field. Kept in memory with the document.
   */
  mergeEntries: Map<string, YjsMergeEntry>
  /**
   * How many record writes of this instance have returned while this document was the held one of
   * its record, and how often the server took values of the record into it. A check that read the
   * record version before one of those would take it for a write made elsewhere; it compares the
   * count before and after its read and leaves the record for the next round.
   */
  recordWrites: number
  /** A confirmation that could not be stored yet; tried again when the document is next judged quiet. */
  owedConfirm: { upToSeq: number; baseVersion: number | null } | null
  /** Counts every change taken from the document. A release compares it across its wait. */
  activity: number
  /**
   * The changes of the document that are not handed to the store yet, in the order they were
   * made. One store call for a document is on its way at a time; what is made meanwhile waits here
   * and goes into the next call as one update.
   */
  unstored: Uint8Array[]
  /** True while the changes of this document are being stored, from the first call to the last. */
  storing: boolean
  /** The confirmations of this document, one after the other in the order their record writes returned. */
  confirming: Promise<void>
  releasing: boolean
  /** Set when the document is dropped; nothing of it is stored afterwards. */
  retired: boolean
}

export type YjsReleaseResult = 'released' | 'kept' | 'dropped'

export class YjsSyncService {
  /**
   * Made at construction, never derived from a host name, a process id or a setting: a process that
   * starts again must not take the documents of its predecessor for its own.
   */
  readonly instanceId: string = randomUUID()

  private retiredListener?: (recordId: string) => void
  private held = new Map<string, HeldDocument>()
  /**
   * Records whose generation could not be retired in the store. Kept by record, not on the document:
   * the document is gone by then. A marked record is not released and not loaded; its next open
   * builds a new generation. The mark is cleared only when a retirement or such an open is stored.
   */
  private quarantined = new Map<string, YjsDocumentLease>()
  /** Store writes on their way, by record, whichever document of the record they came from. */
  private inFlight = new Map<string, Set<Promise<unknown>>>()
  private catchUp: { apply(recordId: string, doc: Y.Doc, range: YjsCatchUpRange, version?: number): 'merged' | 'refused' | 'gone' } | null = null
  /** The retirement that is running for a record. An opener waits for it instead of acting itself. */
  private invalidating = new Map<string, Promise<void>>()
  /** One open per record at a time; later callers get the same document. */
  private opening = new Map<string, Promise<Y.Doc>>()
  // A committed open whose identity read failed is retried against that very claim. Reopening
  // our own orphaned claim would rebuild it and discard confirmed, snapshot-only fields.
  private unpublished = new Map<string, OpenedDocument>()
  /**
   * The open of a record that is running in the store, whether or not anybody still waits for it.
   * For one record at most one runs: the next one starts when this one has settled. An open this
   * service gave up waiting for can therefore not finish after a later one.
   */
  private storeOpens = new Map<string, Promise<void>>()
  /**
   * The release of a record that runs in the store, until the store call has ended and its answer
   * has been dealt with here, whether or not anybody still waits for it. While it runs, the record
   * is neither handed out nor opened: the document it names is about to be given up or ended.
   */
  private storeReleases = new Map<string, Promise<void>>()
  /**
   * Advanced by an invalidation of a record that is being opened. An open that was under way when
   * one arrived does not publish what it opened: it retires that generation and opens again. A
   * record has a number here only while an open of it is under way.
   */
  private openingNotices = new Map<string, Array<YjsRecordIncarnation | null>>()
  private openGenerations = new Map<string, number>()
  private store: YjsDocumentStore
  private cleanupTimer: NodeJS.Timeout
  private writeDeadlineMs: number
  private transactionDeadlineMs: number
  private idleThresholdMs: number
  private selfInvalidator: ((recordIds: string[], owners?: YjsRecordIncarnation[]) => Promise<void>) | null = null
  private activityProbe: ((recordId: string) => boolean) | null = null
  private unsuccessfulCount = 0
  private destroyed = false
  /** The heartbeat of this instance that came before its first claim; null until one has been stored. */
  private firstBeat: Promise<void> | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  /** The heartbeat statement that is on its way; a tick that comes while it is does not send another. */
  private beatInFlight: Promise<void> | null = null
  /**
   * Set when the stop is about to remove the heartbeat row of this instance: from then on nothing
   * writes a heartbeat, so the row cannot come back.
   */
  private beatsEnded = false
  /**
   * The retries and the check that are running. They take as long as the store takes; a tick that
   * comes meanwhile writes its heartbeat all the same and starts no second run.
   */
  private upkeep: Promise<void> | null = null
  /** Answers whether a record write of this record is running right now (not merely waiting). */
  private writeProbe: ((recordId: string) => boolean) | null = null
  private heldCheckFailures = 0
  /** The removal of dead heartbeat rows that is on its way, if one is. */
  private deadRowRemoval: Promise<void> | null = null

  constructor(store: YjsDocumentStore, options: YjsSyncServiceOptions = {}) {
    this.store = store
    this.writeDeadlineMs = options.writeDeadlineMs ?? 10_000
    this.transactionDeadlineMs = options.transactionDeadlineMs ?? 20_000
    this.idleThresholdMs = options.idleThresholdMs ?? 60_000
    this.cleanupTimer = setInterval(() => {
      void this.cleanupIdleDocs().catch((error) => console.error('[yjs] idle cleanup failed:', error))
    }, options.cleanupIntervalMs ?? 30_000)
    this.cleanupTimer.unref()
    if (options.heartbeatIntervalMs !== undefined) {
      this.heartbeatTimer = setInterval(() => {
        void this.heartbeat()
      }, options.heartbeatIntervalMs)
      this.heartbeatTimer.unref()
    }
  }

  /**
   * One tick: the heartbeat itself; then, with the heartbeat stored, the retirements that could
   * not be stored earlier and the check of every document this instance believes it holds.
   * Never rejects.
   *
   * The heartbeat does not wait for what follows it. Every tick writes one (unless the statement of
   * an earlier tick is still on its way), whether or not the retries and the check of an earlier
   * tick are still running; those run one at a time.
   */
  heartbeat(): Promise<void> {
    if (this.beatsEnded) return Promise.resolve()
    if (this.destroyed) {
      // Stopping: this instance holds its documents until it has given each of them up, which can
      // take longer than a holder may stay silent. So a tick that starts now goes on saying that it
      // is alive, and does nothing else: no retries and no check, which belong to an instance that
      // carries on. A round that was started before the stop ends at its next step: see keepUp.
      return this.beatNow().then(
        () => undefined,
        (error) => {
          console.error('[yjs] heartbeat was not stored:', error)
        },
      )
    }
    return this.beatNow().then(
      // The stop may have begun while the heartbeat was on its way: then nothing follows it.
      () => (this.destroyed ? undefined : this.keepUp()),
      (error) => {
        // Not stored. Nothing is concluded this tick, and no document ends.
        console.error('[yjs] heartbeat was not stored:', error)
      },
    )
  }

  private beatNow(): Promise<void> {
    if (this.beatInFlight) return this.beatInFlight
    const beat = this.within(this.store.beat(this.instanceId), this.writeDeadlineMs)
    this.beatInFlight = beat
    this.firstBeat = beat
    const done = (): void => {
      if (this.beatInFlight === beat) this.beatInFlight = null
    }
    beat.then(done, () => {
      done()
      // This instance claims nothing until a heartbeat is stored; whoever took its documents over
      // meanwhile is found by a later check.
      if (this.firstBeat === beat) this.firstBeat = null
    })
    return beat
  }

  private keepUp(): Promise<void> {
    if (this.upkeep) return this.upkeep
    const run = this.keepUpOnce().catch((error) => {
      console.error('[yjs] check of held documents failed:', error)
    }).finally(() => {
      if (this.upkeep === run) this.upkeep = null
    })
    this.upkeep = run
    return run
  }

  /**
   * Removes the heartbeat rows of instances that are long gone. Best effort, and one statement at a
   * time: while one is on its way, a round sends no further one, so a slow database is not handed
   * one more of them by every round. The round does not wait for it.
   */
  private removeDeadRows(): void {
    if (this.deadRowRemoval) return
    const removal: Promise<void> = this.store.removeDeadHeartbeats(this.instanceId).then(() => undefined, () => undefined).then(() => {
      if (this.deadRowRemoval === removal) this.deadRowRemoval = null
    })
    this.deadRowRemoval = removal
  }

  private async keepUpOnce(): Promise<void> {
    this.removeDeadRows()
    // A record marked because its retirement could not be stored: tried again every round. Stored,
    // or no longer this instance's: the mark goes. Still failing: it stays for the next round.
    for (const lease of [...this.quarantined.values()]) {
      if (this.held.has(lease.recordId) || this.opening.has(lease.recordId) || this.storeOpens.has(lease.recordId)) continue
      await this.retire(lease).catch(() => undefined)
      // The stop began during this retry: the round ends here, with no further retry and no check.
      if (this.destroyed) return
    }
    await this.checkHeld([...this.held.keys()])
  }

  /**
   * Compares what this instance believes it holds with what the store says: the holder, the
   * generation and the claim, and the version of the record. A document that is not this instance's
   * any more, or whose record moved on without this instance, ends through the invalidation.
   *
   * Each record is judged against the document that was held when the read was sent. A document
   * that was ended or replaced during the read is left alone, and so is the version of a record
   * whose record write is running, or has returned since the read was sent.
   */
  private async checkHeld(recordIds: string[], opening = false): Promise<void> {
    const asked = new Map<string, { entry: HeldDocument; writes: number }>()
    for (const recordId of recordIds) {
      const entry = this.held.get(recordId)
      if (!entry || entry.retired || entry.releasing) continue
      asked.set(recordId, { entry, writes: entry.recordWrites })
    }
    if (asked.size === 0) return
    let facts
    try {
      facts = await this.within(this.store.inspect([...asked.keys()]), this.writeDeadlineMs)
    } catch (error) {
      // Not read: nothing is concluded from it.
      this.heldCheckFailures += 1
      throw error
    }
    // The stop began during the read: its documents are being given up, and nothing is concluded
    // about them and nothing is taken into them any more.
    if (this.destroyed) return
    const moved: Array<{ recordId: string; entry: HeldDocument; writes: number }> = []
    for (const [recordId, { entry, writes }] of asked) {
      if (entry.retired || this.held.get(recordId) !== entry) continue
      const fact = facts.get(recordId)
      const mine = fact !== undefined && fact.epoch === entry.lease.epoch && fact.owner === entry.lease.owner && fact.claim === entry.lease.claim
      if (entry.lease.incarnation !== undefined &&
          (!fact || fact.recordVersion === null || fact.incarnation !== entry.lease.incarnation)) {
        await this.retireObserved(recordId, entry)
        continue
      }
      if (!mine) {
        this.unsuccessful(recordId, entry, new Error('the store no longer names this instance as the holder of this generation'))
        continue
      }
      // The version half is left for the next run while a record write of this instance is running,
      // and when one has returned since the read was sent: the write may have committed without
      // having returned, or the version read may be older than that write.
      if (this.writeProbe?.(recordId) === true) continue
      if (entry.recordWrites !== writes) continue
      if (fact.recordVersion !== entry.baseVersion) {
        // Somebody else wrote the record. With a catch-up attached the document may be able to
        // take that in; it is looked at after this round of comparisons. Without one it ends.
        if (this.catchUp && fact.recordVersion !== null) moved.push({ recordId, entry, writes })
        else this.unsuccessful(recordId, entry, new Error('the record was written by someone else, or is gone'))
      }
    }
    for (const one of moved) {
      await this.catchUpHeld(one.recordId, one.entry, one.writes, opening)
      // The stop began while this record was read: the records after it are not read at all.
      if (this.destroyed) return
    }
  }

  /**
   * A held document whose record moved on: reads what advanced the record, and lets the catch-up
   * decide whether the document takes it in or ends. The read is one statement of one moment and
   * takes no lock. It is not believed when a record write of this instance runs or has returned
   * since the comparison was sent, when the document was ended or replaced, or when the version it
   * stands on has moved meanwhile: the next round looks again. A read that fails concludes nothing.
   */
  private async catchUpHeld(recordId: string, entry: HeldDocument, writes: number, opening: boolean): Promise<void> {
    const catchUp = this.catchUp
    if (!catchUp) return
    const from = entry.baseVersion
    let movement
    try {
      if (entry.lease.incarnation === undefined) throw new Error('record identity unavailable')
      movement = await this.within(this.store.readMovement(recordId, from, entry.lease.incarnation), this.writeDeadlineMs)
    } catch {
      this.heldCheckFailures += 1
      if (opening) throw new YjsDocUnavailableError()
      return
    }
    if (entry.retired || this.held.get(recordId) !== entry) return
    // The stop began, or this document began to be given up, during the read: nothing is taken in.
    if (this.destroyed || entry.releasing) return
    if (!movement) {
      await this.retireObserved(recordId, entry)
      return
    }
    if (this.writeProbe?.(recordId) === true || entry.recordWrites !== writes || entry.baseVersion !== from) {
      if (opening && movement.currentVersion !== entry.baseVersion) throw new YjsDocUnavailableError()
      return
    }
    // The record is where the document stands after all: the comparison was the older read.
    if (movement.currentVersion === from) return
    const outcome = catchUp.apply(recordId, entry.doc, {
      expectedVersion: from,
      currentVersion: movement.currentVersion,
      currentData: movement.currentData,
      locked: movement.lock.locked,
      lockedBy: movement.lock.lockedBy,
      createdBy: movement.lock.createdBy,
      revisions: movement.revisions,
      markers: movement.markers,
    }, movement.currentVersion)
    if (outcome === 'refused') {
      this.unsuccessful(recordId, entry, new Error('the record was written by someone else in a way the document cannot take in'))
    }
  }

  /**
   * The invalidation a document goes through when the service itself ends it (a store write that was
   * not stored, a stale lease). It is the same one an authoritative write outside the bridge runs:
   * pending record writes are cancelled first and the editors are told last. Without one the service
   * only drops the document and retires its generation.
   */
  setSelfInvalidator(invalidate: ((recordIds: string[], owners?: YjsRecordIncarnation[]) => Promise<void>) | null): void {
    this.selfInvalidator = invalidate
  }

  /**
   * Attaches what lets a held document catch up with a record that somebody else has written.
   * Without it, a record that moved on ends its document.
   */
  setCatchUp(catchUp: { apply(recordId: string, doc: Y.Doc, range: YjsCatchUpRange, version?: number): 'merged' | 'refused' | 'gone' } | null): void {
    this.catchUp = catchUp
  }

  /** Answers whether a record write of this record is waiting or running. Such a document is not quiet. */
  setActivityProbe(probe: ((recordId: string) => boolean) | null): void {
    this.activityProbe = probe
  }

  /**
   * Answers whether a record write of this record is running right now. The check of held documents
   * leaves the record version of such a record for its next run: the write may have committed
   * without having returned. A write that is only waiting does not hold the check up.
   */
  setWriteProbe(probe: ((recordId: string) => boolean) | null): void {
    this.writeProbe = probe
  }

  private within<T>(work: Promise<T>, limitMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new YjsStoreDeadlineError()), limitMs)
      timer.unref?.()
      work.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  private track<T>(recordId: string, work: Promise<T>): Promise<T> {
    const pending = this.inFlight.get(recordId) ?? new Set<Promise<unknown>>()
    pending.add(work)
    this.inFlight.set(recordId, pending)
    // Registered here, before any caller awaits the work: when a caller resumes after it, the work
    // is already off the list.
    const settled = (): void => {
      pending.delete(work)
      if (pending.size === 0 && this.inFlight.get(recordId) === pending) this.inFlight.delete(recordId)
    }
    work.then(settled, settled)
    return work
  }

  /** Heartbeat before claim: nothing is opened until this instance has a heartbeat row in the store. */
  private beatFirst(): Promise<void> {
    if (!this.firstBeat) {
      const beat = this.within(this.store.beat(this.instanceId), this.writeDeadlineMs)
      this.firstBeat = beat
      beat.catch(() => {
        if (this.firstBeat === beat) this.firstBeat = null
      })
    }
    return this.firstBeat
  }

  private openGenerationOf(recordId: string): number {
    return this.openGenerations.get(recordId) ?? 0
  }

  /** Hands a held document to one more user of it. */
  private handOut(entry: HeldDocument): Y.Doc {
    entry.lastAccess = Date.now()
    entry.handOuts += 1
    return entry.doc
  }

  /** Waits, within the limit of a store transaction, for a release that runs in the store. Not settled by then: unavailable. */
  private async waitForStoreRelease(releasing: Promise<void>): Promise<void> {
    try {
      await this.within(releasing, this.transactionDeadlineMs)
    } catch {
      throw new YjsDocUnavailableError()
    }
  }

  /**
   * The document of a record, for one more subscriber. A document this instance holds is checked
   * first; what is held is read again after every wait, and never assumed. A document that is being
   * released is waited for. After three rounds in which what is held kept changing, the caller is
   * told the document is unavailable; nothing is opened on the side.
   */
  setRetiredListener(listener: (recordId: string) => void): void {
    this.retiredListener = listener
  }

  async isCurrentDocument(recordId: string, doc: Y.Doc): Promise<boolean> {
    const entry = this.held.get(recordId)
    if (!entry || entry.doc !== doc || entry.releasing) return false
    await this.checkHeld([recordId], true)
    return this.held.get(recordId) === entry && !entry.retired && !entry.releasing
  }

  async getOrCreateDoc(recordId: string): Promise<Y.Doc> {
    for (let attempt = 0; attempt < 3 && !this.destroyed; attempt += 1) {
      const releasing = this.storeReleases.get(recordId)
      if (releasing) {
        await this.waitForStoreRelease(releasing)
        continue
      }
      const existing = this.held.get(recordId)
      if (!existing || existing.retired) {
        const underWay = this.opening.get(recordId)
        if (underWay) return underWay
        const opened = this.open(recordId).finally(() => {
          if (this.opening.get(recordId) !== opened) return
          this.opening.delete(recordId)
          // Nothing is opening this record any more: its number is not kept.
          this.openingNotices.delete(recordId)
          this.openGenerations.delete(recordId)
        })
        this.opening.set(recordId, opened)
        return opened
      }
      existing.lastAccess = Date.now()
      // Before a held document is handed to one more subscriber it is checked the way a heartbeat
      // round checks it. A failed read leaves the existing holders alone and refuses this request.
      try {
        await this.checkHeld([recordId], true)
      } catch {
        throw new YjsDocUnavailableError()
      }
      // Read again after the wait: only the very document that was checked is handed out, and only
      // while it is still held, not ended and not being released. Anything else starts over.
      if (!this.destroyed && this.held.get(recordId) === existing && !existing.retired && !existing.releasing) return this.handOut(existing)
    }
    throw new YjsDocUnavailableError()
  }

  private async open(recordId: string): Promise<Y.Doc> {
    let replacedEpoch: string | undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.destroyed) break
      // A retirement that is running is waited for; the opener does not retire anything itself here.
      const retiring = this.invalidating.get(recordId)
      if (retiring) await retiring
      // Whatever an earlier document of this record still has on its way to the store is settled
      // first, every time, so that nothing of it is in flight while the next document is read.
      await Promise.allSettled([...(this.inFlight.get(recordId) ?? [])])
      // An open of this record that nobody waits for any more may still run in the store. Nothing
      // is started for the record before it has settled; when it does not settle in time, this
      // opener is told the document is unavailable and starts nothing either.
      const earlier = this.storeOpens.get(recordId)
      if (earlier) {
        try {
          await this.within(earlier, this.transactionDeadlineMs)
        } catch {
          throw new YjsDocUnavailableError()
        }
        // Settled: everything above is looked at again, and this round is not counted as a try.
        attempt -= 1
        continue
      }
      // A record whose generation could not be retired is never loaded: a new generation is built.
      const mustRebuild = this.quarantined.has(recordId)
      const notices: Array<YjsRecordIncarnation | null> = []
      this.openingNotices.set(recordId, notices)
      const generation = this.openGenerationOf(recordId)
      let outcome
      try {
        // Stopped while this open waited above: it writes no heartbeat. The stop removes the
        // heartbeat row of this instance, and a heartbeat written after that would put it back.
        if (this.destroyed) break
        await this.beatFirst()
        if (this.destroyed) break
        const releasing = this.storeReleases.get(recordId)
        if (releasing) {
          await this.waitForStoreRelease(releasing)
          continue
        }
        // While this instance holds a live document of the record, no open of it is sent to the
        // store: the store would build a new generation over the one in use. Between this look
        // and the call below there is no wait.
        const held = this.held.get(recordId)
        if (held && !held.retired) return this.handOut(held)
        outcome = this.unpublished.get(recordId) ??
          await this.within(this.openInStore(recordId, mustRebuild, replacedEpoch), this.transactionDeadlineMs)
      } catch {
        throw new YjsDocUnavailableError()
      }
      if (outcome.kind === 'not-ready') {
        // The store does not see a fresh heartbeat of this instance: it is written again before the
        // next try. Nothing was claimed.
        this.firstBeat = null
        continue
      }
      if (outcome.kind === 'held-elsewhere') {
        const facts = await this.within(this.store.inspect([recordId]), this.writeDeadlineMs)
        const fact = facts.get(recordId)
        if (fact?.bindingChanged && fact.recordVersion !== null && fact.epoch && fact.epoch !== replacedEpoch) {
          replacedEpoch = fact.epoch
          continue
        }
        // Not this instance's record any more: there is nothing left here to retire.
        this.quarantined.delete(recordId)
        throw new YjsDocHeldElsewhereError()
      }
      if (outcome.kind === 'record-missing') {
        this.quarantined.delete(recordId)
        throw new YjsDocUnavailableError()
      }
      // The open is stored: a marked record now has the new generation the mark stood for.
      if (mustRebuild) this.quarantined.delete(recordId)
      const { lease, baseVersion } = outcome
      const interrupted = () => notices.some(target => target === null || (lease.incarnation !== undefined &&
        (matchesYjsNotice(target, { ...lease, incarnation: lease.incarnation, openedVersion: baseVersion }) ||
          (target.documentEpoch === null && target.recordId === recordId && target.incarnation === lease.incarnation &&
           target.committedVersion === baseVersion && outcome.rebuilt))))
      if (this.destroyed || interrupted()) {
        this.unpublished.delete(recordId)
        await this.retire(lease).catch(() => undefined)
        continue
      }
      if (lease.incarnation !== undefined || this.openGenerationOf(recordId) !== generation) {
        this.unpublished.set(recordId, outcome)
        const facts = await this.within(this.store.inspect([recordId]), this.writeDeadlineMs).catch(async () => {
          if (interrupted() && this.unpublished.get(recordId) === outcome) {
            this.unpublished.delete(recordId)
            await this.retire(lease).catch(() => undefined)
          }
          throw new YjsDocUnavailableError()
        })
        if (!matchesOpenedDocument(outcome, facts.get(recordId)) || this.destroyed || interrupted()) {
          this.unpublished.delete(recordId)
          await this.retire(lease)
          continue
        }
        // A notice for another target still requires a fresh read. Keep the unpublished
        // claim and its confirmed bytes while retrying, including at the attempt limit.
        if (this.openGenerationOf(recordId) !== generation) continue
        this.unpublished.delete(recordId)
      }
      return this.publish(recordId, outcome.lease, outcome.state, outcome.writtenSeq, outcome.baseVersion, outcome.lock)
    }
    throw new YjsDocUnavailableError()
  }

  /** Starts the open of a record in the store and remembers it until it has settled, however long that takes. */
  private openInStore(recordId: string, mustRebuild: boolean, replacedEpoch?: string): ReturnType<YjsDocumentStore['open']> {
    const running = this.store.open(recordId, this.instanceId, { encodeSeed: encodeRecordSeed, mustRebuild, retiredLease: this.quarantined.get(recordId), replacedEpoch })
    const settled: Promise<void> = running.then(() => undefined, () => undefined).then(() => {
      if (this.storeOpens.get(recordId) === settled) this.storeOpens.delete(recordId)
    })
    this.storeOpens.set(recordId, settled)
    return running
  }

  private async publish(recordId: string, lease: YjsDocumentLease, state: Uint8Array, writtenSeq: number, baseVersion: number, lock: YjsRecordLock): Promise<Y.Doc> {
    if (this.held.has(recordId)) {
      // Not reachable while the look in `open` holds. If it is reached, the store has already built a
      // new generation: the lease that came back is retired, nothing replaces the held document,
      // and the held document ends at its next store write or check.
      console.error(`[yjs] an open of record ${recordId} was stored while a document of it was held; the new lease is retired`)
      await this.retire(lease).catch(() => undefined)
      throw new YjsDocUnavailableError()
    }
    const doc = new Y.Doc()
    if (lease.incarnation !== undefined) bindYjsRecord(doc, { recordId, incarnation: lease.incarnation, epoch: lease.epoch, claim: lease.claim, openedVersion: baseVersion })
    Y.applyUpdate(doc, state, 'persistence')
    const entry: HeldDocument = {
      doc,
      lease,
      lastAccess: Date.now(),
      handOuts: 0,
      ackedSeq: writtenSeq,
      // A generation is loaded only when everything stored under it is confirmed, and the first
      // state of a new one is confirmed with it.
      confirmedSeq: writtenSeq,
      baseVersion,
      openedVersion: baseVersion,
      lock: { locked: lock.locked === true, lockedBy: lock.lockedBy ?? null, createdBy: lock.createdBy ?? null },
      mergeEntries: new Map(),
      recordWrites: 0,
      owedConfirm: null,
      activity: 0,
      unstored: [],
      storing: false,
      confirming: Promise.resolve(),
      releasing: false,
      retired: false,
    }
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'persistence') return
      // A document that was dropped stores nothing more.
      if (entry.retired) return
      entry.activity += 1
      entry.unstored.push(update)
      // One store call for this document at a time. A document that is being written to while the
      // store is slow, or while its record write holds its control row, then takes one connection
      // of the store and not one for every change: the documents of other records go on.
      if (entry.storing) return
      entry.storing = true
      void this.track(recordId, this.storeChanges(recordId, entry))
    })
    this.held.set(recordId, entry)
    return doc
  }

  /**
   * Never rejects. Stores the changes of a document that wait, one store call after the other,
   * until none waits: everything that was made while a call was on its way goes into the next
   * call as one update, in the order it was made. It ends when a call was not stored: the document
   * ends then, and this round sends nothing more of it.
   */
  private async storeChanges(recordId: string, entry: HeldDocument): Promise<void> {
    try {
      while (entry.unstored.length > 0 && !entry.retired) {
        const waiting = entry.unstored.splice(0)
        const update = waiting.length === 1 ? waiting[0] : Y.mergeUpdates(waiting)
        // Not stored: the document has been ended by now, and this round sends nothing more. (With
        // the invalidation the product wires, the document is dropped before anything else happens.
        // Were it not, a later change would start a round of its own.)
        if (!(await this.storeUpdate(recordId, entry, update))) return
      }
    } finally {
      entry.storing = false
    }
  }

  /** Never rejects. An update that was not stored ends the document it came from; the answer says whether it was stored. */
  private async storeUpdate(recordId: string, entry: HeldDocument, update: Uint8Array): Promise<boolean> {
    let seq: number | null
    try {
      seq = await this.within(this.store.appendUpdate(entry.lease, update), this.writeDeadlineMs)
    } catch (error) {
      // An error, a timeout, a lost connection: whether it was stored is not known, and the change is
      // already in the document and with the other editors. The generation ends.
      this.unsuccessful(recordId, entry, error)
      return false
    }
    if (seq === null) {
      this.unsuccessful(recordId, entry, new Error('the lease of this document is no longer current'))
      return false
    }
    if (seq > entry.ackedSeq) entry.ackedSeq = seq
    return true
  }

  /** Ends the document a failed store operation came from. A document that is already gone is left alone. */
  private unsuccessful(recordId: string, entry: HeldDocument, error: unknown): void {
    if (entry.retired || this.held.get(recordId) !== entry) return
    this.unsuccessfulCount += 1
    console.error(`[yjs] document of record ${recordId} ended after an unsuccessful store operation:`, error)
    const invalidate = this.selfInvalidator ?? this.invalidateDocs.bind(this)
    const incarnation = entry.lease.incarnation
    const work = incarnation === undefined ? invalidate([recordId]) : invalidate([recordId], [{ recordId, incarnation, epoch: entry.lease.epoch, claim: entry.lease.claim }])
    void work.catch((invalidationError) => {
      console.error(`[yjs] invalidation of record ${recordId} failed:`, invalidationError)
    })
  }

  getDoc(recordId: string): Y.Doc | undefined {
    const entry = this.held.get(recordId)
    if (entry) entry.lastAccess = Date.now()
    return entry?.doc
  }

  private drop(recordId: string, entry: HeldDocument): void {
    entry.retired = true
    if (this.held.get(recordId) === entry) this.held.delete(recordId)
    entry.doc.destroy()
  }

  private async retireObserved(recordId: string, entry: HeldDocument): Promise<void> {
    // Tell the local consumers while this is still the document that was checked.
    this.retiredListener?.(recordId)
    const owner = getYjsRecordOwner(entry.doc)
    const invalidate = this.selfInvalidator ?? this.invalidateDocs.bind(this)
    await invalidate([recordId], owner ? [owner] : undefined)
  }

  /**
   * Retires a generation in the store: one statement. Stored, or not this holder's any more: the
   * matter is closed and the record carries no mark. An error or no answer in time: the record is
   * marked, and its next open builds a new generation.
   */
  private async retire(lease: YjsDocumentLease): Promise<void> {
    try {
      await this.within(this.store.invalidate(lease), this.writeDeadlineMs)
      if (this.quarantined.get(lease.recordId) === lease) this.quarantined.delete(lease.recordId)
    } catch (error) {
      const current = this.held.get(lease.recordId)
      const pending = this.quarantined.get(lease.recordId)
      if ((!current || current.lease === lease) && (!pending || pending === lease)) this.quarantined.set(lease.recordId, lease)
      throw error
    }
  }

  /**
   * Ends the documents this instance holds for the given records, so the next open builds them
   * from the committed records.
   *
   * Contract:
   *   - The in-memory document is destroyed WITHOUT a snapshot, and its generation is retired in the
   *     store: nothing stored under it is loaded again.
   *   - A record this instance holds no document for is left alone: there is nothing here to end.
   *   - An open that is under way for one of the records does not publish what it opened.
   *   - When the retirement cannot be stored, the record is marked and the error reaches the caller,
   *     who logs it and carries on (the authoritative write has already committed).
   *
   * Callers MUST cancel any pending bridge writes for these records FIRST, otherwise a debounced
   * bridge write re-materializes the stale document value over the authoritative write.
   */
  async invalidateDocs(recordIds: string[], committedOwners?: YjsRecordIncarnation[]): Promise<void> {
    const work: Promise<void>[] = []
    for (const recordId of new Set(recordIds)) {
      const pending = this.unpublished.get(recordId)
      const held = this.held.get(recordId)
      const lease = held?.lease ?? pending?.lease
      // Any notice can overlap the first store read, before its lease is known.
      if (this.opening.has(recordId)) {
        this.openGenerations.set(recordId, this.openGenerationOf(recordId) + 1)
        const notices = this.openingNotices.get(recordId)
        if (committedOwners) {
          for (const target of committedOwners) if (target.recordId === recordId) notices?.push(target)
        } else notices?.push(null)
      }
      if (committedOwners && !committedOwners.some(target =>
        lease && lease.incarnation !== undefined && matchesYjsNotice(target, { recordId, incarnation: lease.incarnation,
          epoch: lease.epoch, claim: lease.claim, openedVersion: held?.openedVersion ?? pending?.baseVersion }))) continue
      const entry = this.held.get(recordId)
      if (!lease) continue
      if (entry) this.drop(recordId, entry)
      if (pending) this.unpublished.delete(recordId)
      const retiring = this.retire(lease)
      const done: Promise<void> = retiring.then(undefined, () => undefined).then(() => {
        if (this.invalidating.get(recordId) === done) this.invalidating.delete(recordId)
      })
      this.invalidating.set(recordId, done)
      work.push(retiring)
    }
    const failed = (await Promise.allSettled(work)).find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined
    if (failed) throw failed.reason
  }

  /**
   * True when nothing of this document is on its way anywhere: no store write in flight, no record
   * write waiting or running, no confirmation owed, not being released, not dropped.
   */
  private isQuiet(recordId: string, entry: HeldDocument): boolean {
    if (entry.retired || entry.releasing) return false
    if ((this.inFlight.get(recordId)?.size ?? 0) > 0) return false
    if (this.activityProbe?.(recordId) === true) return false
    return true
  }

  /**
   * Stores what the document still owes the store when it is quiet: a confirmation that failed
   * earlier, and the confirmation of everything an answer was received for. Returns false when the
   * document is not quiet or the confirmation could not be stored; the document then stays held and
   * unconfirmed, and this is tried again the next time.
   */
  private async settleQuiet(recordId: string, entry: HeldDocument): Promise<boolean> {
    if (!this.isQuiet(recordId, entry)) return false
    if (entry.owedConfirm === null && entry.confirmedSeq >= entry.ackedSeq) return true
    // The number is taken now, at the judgment, and handed over as it is.
    const upToSeq = Math.max(entry.ackedSeq, entry.owedConfirm?.upToSeq ?? 0)
    const baseVersion = entry.owedConfirm?.baseVersion ?? null
    let stored: boolean
    try {
      stored = await this.track(recordId, this.within(this.store.confirm(entry.lease, upToSeq, baseVersion), this.writeDeadlineMs))
    } catch {
      // The content is in the record and the document is intact: nothing ends. Still unconfirmed.
      if (entry.owedConfirm === null) entry.owedConfirm = { upToSeq, baseVersion }
      return false
    }
    if (!stored) {
      this.unsuccessful(recordId, entry, new Error('the lease of this document is no longer current'))
      return false
    }
    entry.owedConfirm = null
    if (upToSeq > entry.confirmedSeq) entry.confirmedSeq = upToSeq
    return true
  }

  private async releaseEntry(recordId: string, entry: HeldDocument): Promise<YjsReleaseResult> {
    if (entry.retired) return 'dropped'
    // A marked record is not given up: no snapshot, no confirmation, the holder stays recorded.
    if (this.quarantined.get(recordId)?.claim === entry.lease.claim) {
      this.drop(recordId, entry)
      return 'dropped'
    }
    const handOuts = entry.handOuts
    if (!(await this.settleQuiet(recordId, entry))) return 'kept'
    // Handed to a subscriber during the wait above: it is in use, and is not given up now.
    if (entry.handOuts !== handOuts) return 'kept'
    // Judged again after the wait above. From here to the call of the store there is no wait: the
    // judgment, the sequence number and the snapshot belong to one moment.
    if (!this.isQuiet(recordId, entry) || entry.owedConfirm !== null || entry.confirmedSeq < entry.ackedSeq) return 'kept'
    const quietSeq = entry.ackedSeq
    const snapshot = { state: Y.encodeStateAsUpdate(entry.doc), stateVector: Y.encodeStateVector(entry.doc), quietSeq }
    const activity = entry.activity
    let finishRelease: () => void = () => undefined
    const processed = new Promise<void>((resolve) => { finishRelease = resolve })
    entry.releasing = true
    const storeRelease = this.store.release(entry.lease, snapshot)
    // Until the store call has ended and its answer has been dealt with below, the record is
    // neither handed out nor opened. The limit this service puts on its own wait does not end it.
    const settled = Promise.allSettled([storeRelease, processed]).then(() => {
      entry.releasing = false
      if (this.storeReleases.get(recordId) === settled) this.storeReleases.delete(recordId)
    })
    this.storeReleases.set(recordId, settled)
    try {
      const releasing = this.track(recordId, this.within(storeRelease, this.transactionDeadlineMs))
      let outcome
      try {
        outcome = await releasing
      } catch (error) {
        this.unsuccessful(recordId, entry, error)
        return 'kept'
      }
      if (outcome === 'interleaved') return 'kept'
      if (outcome === 'stale') {
        if (!entry.retired && this.held.get(recordId) === entry) await this.retireObserved(recordId, entry)
        return 'kept'
      }
      if (entry.retired) return 'dropped'
      // A change that arrived while the release ran is not in the snapshot. Its write finds the
      // document given up and ends this document; nothing is dropped silently here.
      if (entry.activity !== activity) return 'kept'
      this.drop(recordId, entry)
      return 'released'
    } finally {
      finishRelease()
    }
  }

  /** Gives one record's document up if it is quiet. */
  async releaseDoc(recordId: string): Promise<YjsReleaseResult> {
    const entry = this.held.get(recordId)
    if (!entry) return 'dropped'
    return this.releaseEntry(recordId, entry)
  }

  async cleanupIdleDocs(idleThreshold = this.idleThresholdMs): Promise<void> {
    const now = Date.now()
    for (const [recordId, entry] of [...this.held]) {
      if (now - entry.lastAccess > idleThreshold) await this.releaseEntry(recordId, entry)
    }
    // A caller may leave after a failed last read. Once it can be verified, the untouched
    // claim enters the usual idle lifecycle without another open or a new generation.
    const pending = [...this.unpublished].filter(([id]) => !this.opening.has(id))
    if (!pending.length || this.destroyed) return
    const facts = await this.within(this.store.inspect(pending.map(([id]) => id)), this.writeDeadlineMs)
    for (const [id, opened] of pending) {
      if (this.destroyed || this.opening.has(id) || this.unpublished.get(id) !== opened) continue
      this.unpublished.delete(id)
      if (matchesOpenedDocument(opened, facts.get(id))) {
        await this.publish(id, opened.lease, opened.state, opened.writtenSeq, opened.baseVersion, opened.lock)
      } else {
        await this.retire(opened.lease)
      }
    }
  }

  /**
   * The mark a record write takes when it is taken out of the document: the document it was taken
   * from and the highest sequence number answered at that moment. Null when no document is held.
   */
  writeMark(recordId: string): YjsWriteMark | null {
    const entry = this.held.get(recordId)
    return entry ? { doc: entry.doc, ackedSeq: entry.ackedSeq } : null
  }

  /**
   * Called after the record was written from the marked document and that write has committed. The
   * version the document stands on moves at once; the confirmation is a store call of its own,
   * made after the record write. A confirmation that cannot be stored ends nothing: the content is
   * in the record. The document stays unconfirmed and held, and the confirmation is tried again.
   */
  recordWritten(recordId: string, mark: YjsWriteMark, version: number): Promise<void> {
    const entry = this.held.get(recordId)
    // Counted on whatever document of the record is held now, also when the write was taken from
    // an earlier one: a check of this document that was sent before the write returned is not believed.
    if (entry) entry.recordWrites += 1
    if (!entry || entry.retired || entry.doc !== mark.doc) return Promise.resolve()
    entry.baseVersion = version
    // One confirmation at a time and in the order the record writes returned, so the version stored
    // with the last one is the last one. The caller does not wait for it: the next record write of
    // this record is not held up by a confirmation.
    const confirmed = entry.confirming.then(() => this.confirmWritten(recordId, entry, mark.ackedSeq, version))
    entry.confirming = confirmed
    return this.track(recordId, confirmed)
  }

  /** Never rejects. */
  private async confirmWritten(recordId: string, entry: HeldDocument, ackedSeq: number, version: number): Promise<void> {
    if (entry.retired) return
    const upToSeq = Math.max(ackedSeq, entry.owedConfirm?.upToSeq ?? 0)
    let stored: boolean
    try {
      stored = await this.within(this.store.confirm(entry.lease, upToSeq, version), this.writeDeadlineMs)
    } catch {
      entry.owedConfirm = { upToSeq, baseVersion: version }
      return
    }
    if (!stored) {
      this.unsuccessful(recordId, entry, new Error('the lease of this document is no longer current'))
      return
    }
    entry.owedConfirm = null
    if (upToSeq > entry.confirmedSeq) entry.confirmedSeq = upToSeq
  }

  /**
   * For the record write made from the marked document, inside the transaction of that write and
   * before it locks any record row: the generation and the holder of the record are kept from
   * changing until the transaction ends, and they must still be the ones this document is held
   * under. Otherwise the write is given up: it throws, and nothing of it reaches the record.
   *
   * It stops a write from a document that another instance has taken over or that was retired in
   * the store while this instance had not noticed yet.
   */
  async holdForRecordWrite(recordId: string, mark: YjsWriteMark | null, query: YjsTransactionQuery): Promise<void> {
    const entry = this.held.get(recordId)
    if (!mark || !entry || entry.retired || entry.doc !== mark.doc) throw new YjsDocumentNotCurrentError()
    if (!(await this.store.lockLease(entry.lease, query))) throw new YjsDocumentNotCurrentError()
    // The document may have been ended in this process while the lock was waited for.
    if (entry.retired || this.held.get(recordId) !== entry) throw new YjsDocumentNotCurrentError()
  }

  /**
   * The record version the marked document stands on, for the record write made from it; null when
   * that document is not the one held any more. The version of another document of the same record
   * is never handed out for it.
   */
  versionForRecordWrite(recordId: string, mark: YjsWriteMark | null): number | null {
    const entry = this.held.get(recordId)
    if (!mark || !entry || entry.retired || entry.doc !== mark.doc) return null
    return entry.baseVersion
  }

  /**
   * Takes values of the record into the held document, so that the document catches up with a
   * record that somebody else has written. `doc` must be the document that is held: the values of
   * one document are never written into another. Returns null when it is not.
   *
   * The values are written in the encoding a document is seeded with, under the origin of the
   * server, in one transaction. They are stored like any content of the document. For every field
   * the entry that now holds its value is remembered. The document then stands on `version`, when
   * one is given, and follows `lock`. A check of held documents that was sent before this is not
   * believed any more.
   *
   * The answer carries the update the transaction made, for the subscribers; null when nothing
   * was written.
   */
  applyRecordValues(
    recordId: string,
    doc: Y.Doc,
    input: { values: Readonly<Record<string, unknown>>; version?: number; lock: YjsRecordLock },
  ): { update: Uint8Array | null } | null {
    const entry = this.held.get(recordId)
    if (!entry || entry.retired || entry.doc !== doc) return null
    const fields = doc.getMap('fields')
    const written: string[] = []
    let update: Uint8Array | null = null
    const capture = (made: Uint8Array, origin: unknown): void => {
      if (origin === YJS_SERVER_MERGE_ORIGIN) update = made
    }
    doc.on('update', capture)
    try {
      doc.transact(() => {
        for (const [fieldId, value] of Object.entries(input.values)) {
          if (writeRecordValue(fields, fieldId, value)) written.push(fieldId)
        }
      }, YJS_SERVER_MERGE_ORIGIN)
    } finally {
      doc.off('update', capture)
    }
    // The entry of the map that holds the value just written, for each field. Read off the
    // structure of the document: there is no other way to name an entry.
    const entries = (fields as unknown as { _map: Map<string, { id: { client: number; clock: number } }> })._map
    for (const fieldId of written) {
      const item = entries.get(fieldId)
      if (item) entry.mergeEntries.set(fieldId, { client: item.id.client, clock: item.id.clock })
    }
    if (typeof input.version === 'number') entry.baseVersion = input.version
    entry.lock = { locked: input.lock.locked === true, lockedBy: input.lock.lockedBy ?? null, createdBy: input.lock.createdBy ?? null }
    entry.recordWrites += 1
    return { update }
  }

  /** Whether the server took anything from the record into the held document of this record. */
  hasMergeEntries(recordId: string): boolean {
    const entry = this.held.get(recordId)
    return entry !== undefined && !entry.retired && entry.mergeEntries.size > 0
  }

  /** The entry that holds what the server last took from the record for a field of the held document, if any. */
  mergeEntryOf(recordId: string, fieldId: string): YjsMergeEntry | null {
    const entry = this.held.get(recordId)
    return (entry && !entry.retired ? entry.mergeEntries.get(fieldId) : undefined) ?? null
  }

  /**
   * The lock of the record as the held document knows it: read when the document was opened. Null
   * when no document is held. A locked record takes changes from its locker and its creator only.
   */
  lockOf(recordId: string): YjsRecordLock | null {
    const entry = this.held.get(recordId)
    return entry && !entry.retired ? entry.lock : null
  }

  /** The record version the held document stands on, or null when no document is held. */
  baseVersionOf(recordId: string): number | null {
    return this.held.get(recordId)?.baseVersion ?? null
  }

  async destroy(): Promise<void> {
    clearInterval(this.cleanupTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.destroyed = true
    await Promise.allSettled([...this.inFlight.values()].flatMap((pending) => [...pending]))
    // Documents that are quiet are given up, so another instance can load them as they are. The rest
    // stay recorded as held by this instance: what is unconfirmed is not handed on as clean.
    for (const [recordId, entry] of [...this.held]) {
      await this.releaseEntry(recordId, entry).catch(() => undefined)
    }
    for (const [recordId, entry] of [...this.held]) this.drop(recordId, entry)
    this.held.clear()
    this.unpublished.clear()
    // Ended without the orderly stop: the heartbeat row stays and goes stale by itself. Nothing
    // of this service writes it again.
    this.beatsEnded = true
  }

  /**
   * Stops in order. Nothing is opened or handed out from the first line on. The store writes that
   * are on their way are waited for; every document that is quiet is given up, so that the next
   * instance loads it as it is; the rest stays recorded as held by this instance. The heartbeat
   * row is removed last, after the documents were given up: what is still held can then be taken
   * over at once, and nothing is taken over while it is being given up. Until then the instance
   * goes on writing its heartbeat, so that it still counts as alive while it gives documents up;
   * none is written once the row is removed. A row that cannot be removed goes stale by itself.
   * Never rejects.
   *
   * The caller first stops taking changes in and lets the waiting record writes finish; a document
   * with a record write still waiting is not quiet and is not given up.
   */
  async stop(): Promise<void> {
    if (this.destroyed) return
    clearInterval(this.cleanupTimer)
    this.destroyed = true
    await Promise.allSettled([...this.inFlight.values()].flatMap((pending) => [...pending]))
    for (const [recordId, entry] of [...this.held]) {
      await this.releaseEntry(recordId, entry).catch(() => undefined)
    }
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    // Everything is given up. No heartbeat is started from here on, and one that is on its way is
    // waited for: landing after the row was removed, it would put the row back.
    this.beatsEnded = true
    await Promise.allSettled([this.beatInFlight, this.firstBeat])
    try {
      await this.within(this.store.endHeartbeat(this.instanceId), this.writeDeadlineMs)
    } catch (error) {
      console.error('[yjs] the heartbeat of this instance could not be removed:', error)
    }
    for (const [recordId, entry] of [...this.held]) this.drop(recordId, entry)
    this.held.clear()
    this.unpublished.clear()
  }

  /** Expose doc count for testing and observability */
  get size(): number {
    return this.held.size
  }

  /**
   * The generation of the document this instance holds for a record, or undefined when it holds
   * none. A copy of the document that was made under another generation is not this document.
   */
  generationOf(recordId: string): string | undefined {
    const entry = this.held.get(recordId)
    return entry && !entry.retired ? entry.lease.epoch : undefined
  }

  /** Metrics snapshot for observability */
  getMetrics(): { activeDocCount: number; docIds: string[]; quarantinedCount: number; unsuccessfulCount: number; heldCheckFailureCount: number } {
    return {
      activeDocCount: this.held.size,
      docIds: [...this.held.keys()],
      // Records whose generation could not be retired in the store yet.
      quarantinedCount: this.quarantined.size,
      // Documents ended because a store operation was not stored, or a check found them not this
      // instance's any more or behind their record.
      unsuccessfulCount: this.unsuccessfulCount,
      // Checks of the held documents whose read failed or was not answered in time. Such a check
      // concludes nothing; a number that keeps growing says the documents are not being checked.
      heldCheckFailureCount: this.heldCheckFailures,
    }
  }
}
