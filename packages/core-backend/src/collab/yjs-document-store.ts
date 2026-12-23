/**
 * Stored state of realtime record documents, written under the control row of each record.
 *
 * The control row (`meta_record_yjs_control`) names the current generation of a document, the
 * sequence number of its last stored content write, how far that content is confirmed, the record
 * version the generation was built on, the process instance that holds the document in memory, and
 * the token of the claim under which it holds it. Every open that hands out a document makes a new
 * claim. Every content write in this file is conditional on the generation, the holder and the claim
 * the writer was given when it opened the document (its lease), so a write of an earlier claim finds
 * the lease stale even when the same instance holds the same generation again. A write has three
 * outcomes and only three:
 *
 *   - it returns its result: the write is stored;
 *   - it returns the stale answer (null, false or 'stale'): the lease is no longer current, nothing
 *     was stored;
 *   - it throws: whether it was stored is not known. The caller treats this as not stored.
 *
 * Who holds a document, and whether the holder is alive: every instance writes a heartbeat row and
 * keeps writing it. An instance claims a document only while its own row is fresh. A document held
 * by an instance whose row is fresh is neither loaded nor rebuilt by anyone else; one held by an
 * instance whose row is stale or missing is taken over, always under a new generation. Both sides of
 * that comparison use the clock of the database.
 *
 * Lock order: a transaction that takes a control row takes it before any content row and before any
 * row of the record table. Content-writing opens, held appends and compactions lock the matching record
 * FOR KEY SHARE. Clean claims only read it. No operation locks a heartbeat row for reading.
 */
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { sql, type Kysely } from 'kysely'

/** What a writer holds after opening a document: the generation it loaded, the instance it is, and its claim. */
export interface YjsDocumentLease {
  readonly incarnation?: string | null
  readonly recordId: string
  readonly epoch: string
  readonly owner: string
  /** Made anew by every open that hands out a document; no two opens share one. */
  readonly claim: string
}

/** A query on a transaction the caller has open. */
export type YjsTransactionQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

export interface YjsEncodedState {
  state: Uint8Array
  stateVector: Uint8Array
}

/** The lock of a record as its row names it: whether it is locked, by whom, and who created the record. */
export interface YjsRecordLock {
  locked: boolean
  lockedBy: string | null
  createdBy: string | null
}

/**
 * A record as it is now, and what advanced its version after a version a document stands on: the
 * revisions and the version markers of every later version, in order.
 */
export interface YjsRecordMovement {
  currentVersion: number
  currentData: Record<string, unknown>
  lock: YjsRecordLock
  revisions: Array<{ version: number; action: string; source: string; changedFieldIds: string[] }>
  markers: Array<{ version: number; kind: string }>
}

/** Builds the first state of a generation from the committed data of the record. */
export type YjsSeedEncoder = (data: Record<string, unknown>) => YjsEncodedState

export type YjsOpenOutcome =
  | {
      kind: 'opened'
      lease: YjsDocumentLease
      /** The whole stored state of the generation, as one update. */
      state: Uint8Array
      /** The record version the document stands on. */
      baseVersion: number
      /** The lock of the record, read with its version in the same statement. */
      lock: YjsRecordLock
      /** The sequence number of the last stored content write of the generation. */
      writtenSeq: number
      /** True when the state was built from the record in this call, false when it was loaded. */
      rebuilt: boolean
    }
  /** Another process instance holds the document and is alive. Nothing was loaded and nothing was changed. */
  | { kind: 'held-elsewhere' }
  /** The caller has no fresh heartbeat row: it claims nothing. Nothing was loaded and nothing was changed. */
  | { kind: 'not-ready' }
  /** The record does not exist. Its stored document state, if any, was removed. */
  | { kind: 'record-missing' }

export interface YjsOpenOptions {
  encodeSeed: YjsSeedEncoder
  /**
   * The caller knows the stored generation must not be loaded (an earlier retirement of it could not
   * be written). The document is built from the record under a new generation whatever is stored.
   */
  mustRebuild: boolean
  /** A failed retirement must never rebuild a later claim. */
  retiredLease?: YjsDocumentLease
  /** An inspection found this generation bound to another physical record. */
  replacedEpoch?: string
}

export interface YjsReleaseInput extends YjsEncodedState {
  /**
   * The highest sequence number the holder had an answer for at the moment it judged the document
   * quiet. The release goes through only if nothing was written after it.
   */
  quietSeq: number
}

export type YjsReleaseOutcome = 'released' | 'interleaved' | 'stale'

/** What the store says about one record right now, for a holder that checks what it believes it holds. */
export interface YjsHeldFacts {
  incarnation?: string | null
  bindingChanged?: boolean
  /** Null when the record has no control row. */
  epoch: string | null
  owner: string | null
  claim: string | null
  /** The version of the committed record; null when the record does not exist. */
  recordVersion: number | null
}

export interface YjsSweepResult {
  contentRows: number
  controlRows: number
}

export interface YjsDocumentStore {
  /** Writes the heartbeat row of this instance with the time of the database clock. One statement. */
  beat(instanceId: string): Promise<void>
  /**
   * Removes heartbeat rows of other instances that are long stale and hold no document. Returns how
   * many were removed.
   */
  removeDeadHeartbeats(instanceId: string): Promise<number>
  /**
   * Removes the heartbeat row of this instance, when it stops in order. Whatever it still holds can
   * then be taken over at once instead of after its heartbeat has gone stale. One statement.
   */
  endHeartbeat(instanceId: string): Promise<void>
  /** Reads, for each record, the generation, holder and claim its control row names and the record version. */
  inspect(recordIds: string[]): Promise<Map<string, YjsHeldFacts>>
  /**
   * Loads the current generation for `owner`, builds one from the record, or takes the document over
   * from a holder that is no longer alive. One transaction.
   */
  open(recordId: string, owner: string, options: YjsOpenOptions): Promise<YjsOpenOutcome>
  /** Stores one update. Returns its sequence number, or null when the lease is no longer current. */
  appendUpdate(lease: YjsDocumentLease, update: Uint8Array): Promise<number | null>
  /**
   * Confirms the content up to `upToSeq`, a number the caller took at the moment of its judgment, and
   * records `baseVersion` when one is given. Returns false when the lease is no longer current.
   */
  confirm(lease: YjsDocumentLease, upToSeq: number, baseVersion: number | null): Promise<boolean>
  /** Stores a snapshot, confirms it and gives the document up, all or nothing. One transaction. */
  release(lease: YjsDocumentLease, input: YjsReleaseInput): Promise<YjsReleaseOutcome>
  /**
   * Retires the generation: a new generation with nothing written and no holder. One statement.
   * Returns false when the lease is no longer current (the record is not this holder's any more).
   */
  invalidate(lease: YjsDocumentLease): Promise<boolean>
  /** Removes content no generation can load any more, and control rows of records that are gone. */
  sweep(): Promise<YjsSweepResult>
  /**
   * Reads the record as it is now together with everything that advanced its version after
   * `afterVersion`, in one statement, so that the three are of one moment. No lock is taken. Null
   * when the record does not exist.
   */
  readMovement(recordId: string, afterVersion: number, incarnation: string | null): Promise<YjsRecordMovement | null>
  /**
   * Inside a transaction the caller has open: keeps the generation and the holder of the record from
   * changing until that transaction ends, and says whether they are still the ones of `lease`. One
   * statement on `query`. Content writes of the record wait for the end of that transaction too.
   */
  lockLease(lease: YjsDocumentLease, query: YjsTransactionQuery): Promise<boolean>
}

export interface YjsDocumentStoreOptions {
  newEpoch?: () => string
  newClaim?: () => string
  /** Bounds inside the multi-statement transactions (open, release, sweep). */
  lockTimeoutMs?: number
  statementTimeoutMs?: number
  /** The sweep leaves content rows written within this many seconds alone. */
  sweepMinAgeSeconds?: number
  /** A holder whose heartbeat is older than this many seconds is no longer alive. */
  holderExpirySeconds?: number
  /** A heartbeat row older than this many times the expiry, of an instance that holds nothing, is removed. */
  deadHeartbeatFactor?: number
  /**
   * The limits every statement on the connections of this store already runs under. The bounds a
   * transaction sets for itself never exceed them.
   */
  sessionLimits?: { statementTimeoutMs: number; lockTimeoutMs: number }
  /** The connection the heartbeat is written on, when it has one of its own. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  heartbeatDb?: Kysely<any>
}

type ControlRow = {
  record_binding: string | null
  claim_token: string | null
  epoch: string
  written_seq: string | number
  confirmed_seq: string | number
  base_version: string | number | null
  owner_instance: string | null
}

/** Thrown inside a transaction to roll it back with an answer instead of an error. */
class RolledBack<T> extends Error {
  constructor(readonly answer: T) {
    super('rolled back')
  }
}

const bytes = (value: Uint8Array) => Buffer.from(value.buffer, value.byteOffset, value.byteLength)
const count = (result: { numAffectedRows?: bigint }) => Number(result.numAffectedRows ?? 0n)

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

export class PostgresYjsDocumentStore implements YjsDocumentStore {
  private readonly newEpoch: () => string
  private readonly newClaim: () => string
  private readonly lockTimeoutMs: number
  private markerTableSeen = false
  private readonly statementTimeoutMs: number
  private readonly sweepMinAgeSeconds: number
  private readonly holderExpirySeconds: number
  private readonly deadHeartbeatFactor: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly heartbeatDb: Kysely<any>

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private readonly db: Kysely<any>, options: YjsDocumentStoreOptions = {}) {
    this.newEpoch = options.newEpoch ?? randomUUID
    this.newClaim = options.newClaim ?? randomUUID
    // A transaction sets its own bounds with SET LOCAL, which would replace the limits of the
    // session for its duration: they are capped here so that it can only tighten them.
    const session = options.sessionLimits
    this.lockTimeoutMs = Math.min(options.lockTimeoutMs ?? 5_000, session?.lockTimeoutMs ?? Number.POSITIVE_INFINITY)
    this.statementTimeoutMs = Math.min(options.statementTimeoutMs ?? 15_000, session?.statementTimeoutMs ?? Number.POSITIVE_INFINITY)
    this.heartbeatDb = options.heartbeatDb ?? db
    this.sweepMinAgeSeconds = options.sweepMinAgeSeconds ?? 600
    this.holderExpirySeconds = options.holderExpirySeconds ?? 10
    this.deadHeartbeatFactor = options.deadHeartbeatFactor ?? 10
  }

  async beat(instanceId: string): Promise<void> {
    // The time is the database clock at the moment the statement runs, on insert and on update.
    await sql`
      INSERT INTO yjs_instance_heartbeats (instance_id, beat_at)
      VALUES (${instanceId}, clock_timestamp())
      ON CONFLICT (instance_id) DO UPDATE SET beat_at = clock_timestamp()
    `.execute(this.heartbeatDb)
  }

  async endHeartbeat(instanceId: string): Promise<void> {
    await sql`DELETE FROM yjs_instance_heartbeats WHERE instance_id = ${instanceId}`.execute(this.heartbeatDb)
  }

  async removeDeadHeartbeats(instanceId: string): Promise<number> {
    const result = await sql`
      DELETE FROM yjs_instance_heartbeats h
       WHERE h.instance_id <> ${instanceId}
         AND h.beat_at < clock_timestamp() - make_interval(secs => ${this.holderExpirySeconds * this.deadHeartbeatFactor})
         AND NOT EXISTS (SELECT 1 FROM meta_record_yjs_control c WHERE c.owner_instance = h.instance_id)
    `.execute(this.db)
    return count(result)
  }

  async inspect(recordIds: string[]): Promise<Map<string, YjsHeldFacts>> {
    const facts = new Map<string, YjsHeldFacts>()
    if (recordIds.length === 0) return facts
    const result = await sql<{ record_id: string; epoch: string | null; owner_instance: string | null; claim_token: string | null; version: string | number | null; yjs_incarnation: string | null; binding_changed: boolean }>`
      SELECT t.record_id, c.epoch, c.owner_instance, c.claim_token, r.version, r.yjs_incarnation,
             r.id IS NOT NULL AND c.record_binding IS NOT NULL AND c.record_binding IS DISTINCT FROM COALESCE(r.yjs_incarnation::text, 'legacy') AS binding_changed
        FROM unnest(${recordIds}::text[]) AS t(record_id)
        LEFT JOIN meta_record_yjs_control c ON c.record_id = t.record_id
        LEFT JOIN meta_records r ON r.id = t.record_id
    `.execute(this.db)
    for (const row of result.rows) {
      facts.set(row.record_id, {
        incarnation: row.yjs_incarnation,
        bindingChanged: row.binding_changed,
        epoch: row.epoch,
        owner: row.owner_instance,
        claim: row.claim_token,
        recordVersion: row.version === null ? null : Number(row.version),
      })
    }
    return facts
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async bound(trx: Kysely<any>): Promise<void> {
    await sql`
      SELECT set_config('lock_timeout', ${`${this.lockTimeoutMs}ms`}, true),
        set_config('statement_timeout', ${`${this.statementTimeoutMs}ms`}, true)
    `.execute(trx)
  }

  async open(recordId: string, owner: string, options: YjsOpenOptions): Promise<YjsOpenOutcome> {
    return this.db.transaction().execute(async (trx): Promise<YjsOpenOutcome> => {
      await this.bound(trx)
      // Heartbeat before claim: an instance whose own heartbeat row is missing or stale claims nothing.
      const ready = await sql`
        SELECT 1 AS ok FROM yjs_instance_heartbeats
         WHERE instance_id = ${owner}
           AND beat_at > clock_timestamp() - make_interval(secs => ${this.holderExpirySeconds})
      `.execute(trx)
      if (ready.rows.length !== 1) return { kind: 'not-ready' }
      // The control row is taken exclusively before anything else is read. A record that has none
      // gets one first, so two openers of the same record meet on the same row.
      await sql`
        INSERT INTO meta_record_yjs_control (record_id, epoch)
        VALUES (${recordId}, ${this.newEpoch()})
        ON CONFLICT (record_id) DO NOTHING
      `.execute(trx)
      const locked = await sql<ControlRow>`
        SELECT epoch, written_seq, confirmed_seq, base_version, owner_instance, claim_token, record_binding
          FROM meta_record_yjs_control
         WHERE record_id = ${recordId}
           FOR UPDATE
      `.execute(trx)
      const control = locked.rows[0]
      if (!control) throw new Error('control row is missing after it was ensured')
      const retired = options.retiredLease
      const mustRebuild = options.mustRebuild && (!retired || (control.epoch === retired.epoch &&
        (control.claim_token === null || control.claim_token === retired.claim)))
      const claim = this.newClaim()
      // The generation the control row names from here on; it changes when the document is taken over.
      let rowEpoch = control.epoch
      let tookOver = false
      if (control.owner_instance !== null && control.owner_instance !== owner) {
        // Only a dead holder or a verified physical replacement permits takeover. An old
        // control row without a binding can still belong to the live holder of this record.
        const takenEpoch = this.newEpoch()
        const staleHolder = sql`NOT EXISTS (
               SELECT 1 FROM yjs_instance_heartbeats h
                WHERE h.instance_id = c.owner_instance
                  AND h.beat_at > clock_timestamp() - make_interval(secs => ${this.holderExpirySeconds})
             )`
        const mayTake = control.record_binding !== null && options.replacedEpoch === control.epoch
          ? sql`(${staleHolder} OR EXISTS (SELECT 1 FROM meta_records r WHERE r.id = c.record_id
                          AND c.record_binding IS DISTINCT FROM COALESCE(r.yjs_incarnation::text, 'legacy')))`
          : staleHolder
        const taken = await sql`
          UPDATE meta_record_yjs_control c
             SET epoch = ${takenEpoch}, owner_instance = ${owner}, claim_token = ${claim}
           WHERE c.record_id = ${recordId} AND c.epoch = ${control.epoch} AND c.owner_instance = ${control.owner_instance}
             AND ${mayTake}
          RETURNING c.record_id
        `.execute(trx)
        if (taken.rows.length !== 1) return { kind: 'held-elsewhere' }
        rowEpoch = takenEpoch
        tookOver = true
      }

      // The data and the version of the record come from this one statement.
      const read = await sql<{ yjs_incarnation: string | null; data: unknown; version: string | number; locked: unknown; locked_by: unknown; created_by: unknown }>`
        SELECT data, version, locked, locked_by, created_by, yjs_incarnation FROM meta_records WHERE id = ${recordId}
      `.execute(trx)
      const record = read.rows[0]
      const recordMissing = async (): Promise<YjsOpenOutcome> => {
        await sql`DELETE FROM meta_record_yjs_control WHERE record_id = ${recordId}`.execute(trx)
        await sql`DELETE FROM meta_record_yjs_states WHERE record_id = ${recordId}`.execute(trx)
        await sql`DELETE FROM meta_record_yjs_updates WHERE record_id = ${recordId}`.execute(trx)
        return { kind: 'record-missing' }
      }
      if (!record) return recordMissing()
      const incarnation = record.yjs_incarnation
      if (incarnation !== null && typeof incarnation !== 'string') throw new Error('record identity unavailable')
      const binding = incarnation ?? 'legacy'
      const recordVersion = Number(record.version)
      const lock: YjsRecordLock = {
        locked: record.locked === true,
        lockedBy: typeof record.locked_by === 'string' ? record.locked_by : null,
        createdBy: typeof record.created_by === 'string' ? record.created_by : null,
      }

      // Only rows of the current generation are read.
      const snapshot = await sql<{ doc_state: Buffer }>`
        SELECT doc_state FROM meta_record_yjs_states WHERE record_id = ${recordId} AND epoch = ${control.epoch}
      `.execute(trx)
      const updates = await sql<{ update_data: Buffer }>`
        SELECT update_data FROM meta_record_yjs_updates
         WHERE record_id = ${recordId} AND epoch = ${control.epoch}
         ORDER BY seq ASC, id ASC
      `.execute(trx)

      const written = Number(control.written_seq)
      const confirmed = Number(control.confirmed_seq)
      const clean = written === confirmed
      const unheld = control.owner_instance === null
      const base = snapshot.rows[0]
      const intact = !mustRebuild && control.record_binding === binding && clean && base !== undefined
        && control.base_version !== null && Number(control.base_version) === recordVersion
      const loadable = unheld && intact

      if (!loadable) {
        // A seed, rebuild or takeover writes content. Serialize it with deletion/rotation
        // after owning the control row and before touching either content table.
        const target = await sql<{ version: string | number }>`
          SELECT version FROM meta_records
           WHERE id = ${recordId} AND yjs_incarnation IS NOT DISTINCT FROM ${incarnation}::uuid
           FOR KEY SHARE
        `.execute(trx)
        if (!target.rows.length) {
          const present = await sql`SELECT 1 FROM meta_records WHERE id = ${recordId}`.execute(trx)
          if (!present.rows.length) return recordMissing()
        }
        if (Number(target.rows[0]?.version) !== recordVersion) {
          throw new Error('record changed while opening document')
        }
      }

      if (tookOver && intact) {
        // Everything stored under the earlier generation is confirmed: it is carried over to the new
        // one and goes on being used. Only rows up to the confirmed number are carried.
        await sql`
          UPDATE meta_record_yjs_states SET epoch = ${rowEpoch}
           WHERE record_id = ${recordId} AND epoch = ${control.epoch} AND seq <= ${confirmed}
        `.execute(trx)
        await sql`
          UPDATE meta_record_yjs_updates SET epoch = ${rowEpoch}
           WHERE record_id = ${recordId} AND epoch = ${control.epoch} AND seq <= ${confirmed}
        `.execute(trx)
        return {
          kind: 'opened',
          lease: { recordId, epoch: rowEpoch, owner, claim, incarnation },
          state: mergeStored(new Uint8Array(base.doc_state), updates.rows.map((row) => new Uint8Array(row.update_data))),
          baseVersion: recordVersion,
          lock,
          writtenSeq: written,
          rebuilt: false,
        }
      }

      if (loadable) {
        const claimed = await sql`
          UPDATE meta_record_yjs_control
             SET owner_instance = ${owner}, claim_token = ${claim}
           WHERE record_id = ${recordId} AND epoch = ${control.epoch} AND owner_instance IS NULL
          RETURNING record_id
        `.execute(trx)
        if (claimed.rows.length !== 1) throw new Error('control row changed under its own lock')
        return {
          kind: 'opened',
          lease: { recordId, epoch: control.epoch, owner, claim, incarnation },
          state: mergeStored(new Uint8Array(base.doc_state), updates.rows.map((row) => new Uint8Array(row.update_data))),
          baseVersion: recordVersion,
          lock,
          writtenSeq: written,
          rebuilt: false,
        }
      }

      // Built from the record. The generation is kept only when it is unheld, clean and has no
      // content at all, or when it is the new one a takeover has just made; in every other case what
      // is stored under it must never be loaded again.
      const empty = base === undefined && updates.rows.length === 0
      const keepEpoch = tookOver || (!mustRebuild && unheld && clean && empty && (control.record_binding === binding || control.base_version === null))
      const epoch = keepEpoch ? rowEpoch : this.newEpoch()
      const seedSeq = keepEpoch && !tookOver ? written + 1 : 1
      const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
        ? record.data as Record<string, unknown>
        : {}
      const seed = options.encodeSeed(data)
      const rebuilt = await sql`
        UPDATE meta_record_yjs_control
           SET epoch = ${epoch}, written_seq = ${seedSeq}, confirmed_seq = ${seedSeq},
               base_version = ${recordVersion}, owner_instance = ${owner}, claim_token = ${claim}, record_binding = ${binding}
         WHERE record_id = ${recordId} AND epoch = ${rowEpoch}
        RETURNING record_id
      `.execute(trx)
      if (rebuilt.rows.length !== 1) throw new Error('control row changed under its own lock')
      await this.writeSnapshot(trx, recordId, epoch, seedSeq, seed)
      await sql`
        DELETE FROM meta_record_yjs_updates WHERE record_id = ${recordId} AND epoch IS DISTINCT FROM ${epoch}
      `.execute(trx)
      return {
        kind: 'opened',
        lease: { recordId, epoch, owner, claim, incarnation },
        state: seed.state,
        baseVersion: recordVersion,
        lock,
        writtenSeq: seedSeq,
        rebuilt: true,
      }
    })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async writeSnapshot(trx: Kysely<any>, recordId: string, epoch: string, seq: number, encoded: YjsEncodedState): Promise<void> {
    await sql`
      INSERT INTO meta_record_yjs_states (record_id, doc_state, state_vector, epoch, seq, updated_at)
      VALUES (${recordId}, ${bytes(encoded.state)}, ${bytes(encoded.stateVector)}, ${epoch}, ${seq}, now())
      ON CONFLICT (record_id) DO UPDATE
        SET doc_state = EXCLUDED.doc_state, state_vector = EXCLUDED.state_vector,
            epoch = EXCLUDED.epoch, seq = EXCLUDED.seq, updated_at = EXCLUDED.updated_at
    `.execute(trx)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async lockContentTarget(trx: Kysely<any>, lease: YjsDocumentLease): Promise<boolean> {
    if (lease.incarnation === undefined) return false
    const held = await sql`
      SELECT 1 FROM meta_record_yjs_control
       WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
         AND claim_token = ${lease.claim} AND record_binding = ${lease.incarnation ?? 'legacy'}
       FOR UPDATE
    `.execute(trx)
    if (!held.rows.length) return false
    const target = await sql`
      SELECT 1 FROM meta_records
       WHERE id = ${lease.recordId} AND yjs_incarnation IS NOT DISTINCT FROM ${lease.incarnation}::uuid
       FOR KEY SHARE
    `.execute(trx)
    return target.rows.length === 1
  }

  async appendUpdate(lease: YjsDocumentLease, update: Uint8Array): Promise<number | null> {
    return this.db.transaction().execute(async trx => {
      await this.bound(trx)
      if (!await this.lockContentTarget(trx, lease)) return null
      const result = await sql<{ seq: string | number }>`
        WITH bumped AS (
          UPDATE meta_record_yjs_control
             SET written_seq = written_seq + 1
           WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
             AND claim_token = ${lease.claim}
          RETURNING written_seq
        )
        INSERT INTO meta_record_yjs_updates (record_id, update_data, epoch, seq)
        SELECT ${lease.recordId}, ${bytes(update)}, ${lease.epoch}, written_seq FROM bumped
        RETURNING seq
      `.execute(trx)
      const row = result.rows[0]
      return row ? Number(row.seq) : null
    })
  }

  async confirm(lease: YjsDocumentLease, upToSeq: number, baseVersion: number | null): Promise<boolean> {
    // The confirmed number only ever moves to a value the caller names; it is never read off the
    // written number here, which may already include writes made after the caller judged.
    const result = await sql`
      UPDATE meta_record_yjs_control
         SET confirmed_seq = GREATEST(confirmed_seq, ${upToSeq}::bigint),
             base_version = COALESCE(${baseVersion}::bigint, base_version)
       WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
         AND claim_token = ${lease.claim}
      RETURNING record_id
    `.execute(this.db)
    return result.rows.length === 1
  }

  async release(lease: YjsDocumentLease, input: YjsReleaseInput): Promise<YjsReleaseOutcome> {
    try {
      return await this.db.transaction().execute(async (trx): Promise<YjsReleaseOutcome> => {
        await this.bound(trx)
        if (!await this.lockContentTarget(trx, lease)) return 'stale'
        const bumped = await sql<{ written_seq: string | number }>`
          UPDATE meta_record_yjs_control
             SET written_seq = written_seq + 1
           WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
             AND claim_token = ${lease.claim}
          RETURNING written_seq
        `.execute(trx)
        const row = bumped.rows[0]
        if (!row) return 'stale'
        const seq = Number(row.written_seq)
        await this.writeSnapshot(trx, lease.recordId, lease.epoch, seq, input)
        // The snapshot covers what the holder had an answer for when it judged; only that is removed.
        await sql`
          DELETE FROM meta_record_yjs_updates
           WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND seq <= ${input.quietSeq}
        `.execute(trx)
        // Confirmed and given up in one statement, and only if this snapshot is the one write since
        // the judgment. A write stored in between makes the whole release roll back.
        const given = await sql`
          UPDATE meta_record_yjs_control
             SET confirmed_seq = ${seq}, owner_instance = NULL, claim_token = NULL
           WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
             AND claim_token = ${lease.claim} AND written_seq = ${input.quietSeq + 1}
          RETURNING record_id
        `.execute(trx)
        if (given.rows.length !== 1) throw new RolledBack<YjsReleaseOutcome>('interleaved')
        return 'released'
      })
    } catch (error) {
      if (error instanceof RolledBack) return error.answer as YjsReleaseOutcome
      throw error
    }
  }

  async invalidate(lease: YjsDocumentLease): Promise<boolean> {
    const result = await sql`
      UPDATE meta_record_yjs_control
         SET epoch = ${this.newEpoch()}, written_seq = 0, confirmed_seq = 0, base_version = NULL,
             owner_instance = NULL, claim_token = NULL
       WHERE record_id = ${lease.recordId} AND epoch = ${lease.epoch} AND owner_instance = ${lease.owner}
         AND claim_token = ${lease.claim}
      RETURNING record_id
    `.execute(this.db)
    return result.rows.length === 1
  }

  /** Whether the table of version markers exists. Probed in a way that cannot fail; only "it exists" is remembered. */
  private async hasMarkerTable(): Promise<boolean> {
    if (this.markerTableSeen) return true
    const probed = await sql<{ present: boolean }>`SELECT to_regclass('meta_record_version_markers') IS NOT NULL AS present`.execute(this.db)
    if (probed.rows[0]?.present === true) this.markerTableSeen = true
    return this.markerTableSeen
  }

  async readMovement(recordId: string, afterVersion: number, incarnation: string | null): Promise<YjsRecordMovement | null> {
    if (incarnation === undefined) throw new Error('record identity unavailable')
    // The marker table may not exist yet while a deployment rolls out: it is left out of the
    // statement then, and a lock or unlock in the range shows as a version nothing accounts for.
    const markers = (await this.hasMarkerTable())
      ? sql`(SELECT COALESCE(json_agg(json_build_object('version', m.version, 'kind', m.kind) ORDER BY m.version), '[]'::json)
               FROM meta_record_version_markers m
              WHERE m.sheet_id = r.sheet_id AND m.record_id = r.id AND m.version > ${afterVersion} AND m.version <= r.version)`
      : sql`'[]'::json`
    const result = await sql<{ version: string | number; data: unknown; locked: unknown; locked_by: unknown; created_by: unknown; revisions: unknown; markers: unknown }>`
      SELECT r.version, r.data, r.locked, r.locked_by, r.created_by,
             (SELECT COALESCE(json_agg(json_build_object('version', v.version, 'action', v.action, 'source', v.source, 'changedFieldIds', v.changed_field_ids) ORDER BY v.version), '[]'::json)
                FROM meta_record_revisions v
               WHERE v.sheet_id = r.sheet_id AND v.record_id = r.id AND v.version > ${afterVersion} AND v.version <= r.version) AS revisions,
             ${markers} AS markers
        FROM meta_records r
       WHERE r.id = ${recordId} AND r.yjs_incarnation IS NOT DISTINCT FROM ${incarnation}::uuid
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) return null
    const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value as Array<Record<string, unknown>> : [])
    return {
      currentVersion: Number(row.version),
      currentData: row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data as Record<string, unknown> : {},
      lock: {
        locked: row.locked === true,
        lockedBy: typeof row.locked_by === 'string' ? row.locked_by : null,
        createdBy: typeof row.created_by === 'string' ? row.created_by : null,
      },
      revisions: list(row.revisions).map((one) => ({
        version: Number(one.version),
        action: String(one.action),
        source: String(one.source),
        changedFieldIds: Array.isArray(one.changedFieldIds) ? one.changedFieldIds.map(String) : [],
      })),
      markers: list(row.markers).map((one) => ({ version: Number(one.version), kind: String(one.kind) })),
    }
  }

  async lockLease(lease: YjsDocumentLease, query: YjsTransactionQuery): Promise<boolean> {
    // A shared row lock: a retirement, a takeover and a release all write this row and wait for the
    // caller's transaction. It is taken on the caller's connection, not on one of this store.
    const result = await query(
      'SELECT epoch, owner_instance, claim_token FROM meta_record_yjs_control WHERE record_id = $1 FOR SHARE',
      [lease.recordId],
    )
    const row = result.rows[0] as { epoch?: unknown; owner_instance?: unknown; claim_token?: unknown } | undefined
    return row !== undefined && row.epoch === lease.epoch && row.owner_instance === lease.owner && row.claim_token === lease.claim
  }

  async sweep(): Promise<YjsSweepResult> {
    // Three transactions of one statement each. A pass that held the locks of one statement while it
    // ran the next could wait on an opener that is itself waiting on rows the pass has deleted.
    // A content row is unreachable when no control row names its record and its generation. A row
    // without a generation matches none. Rows written a moment ago are left for the next pass.
    const updates = await this.db.transaction().execute(async (trx) => {
      await this.bound(trx)
      return sql`
        DELETE FROM meta_record_yjs_updates u
         WHERE u.created_at < now() - make_interval(secs => ${this.sweepMinAgeSeconds})
           AND NOT EXISTS (
             SELECT 1 FROM meta_record_yjs_control c WHERE c.record_id = u.record_id AND c.epoch = u.epoch
           )
      `.execute(trx)
    })
    const states = await this.db.transaction().execute(async (trx) => {
      await this.bound(trx)
      return sql`
        DELETE FROM meta_record_yjs_states s
         WHERE s.updated_at < now() - make_interval(secs => ${this.sweepMinAgeSeconds})
           AND NOT EXISTS (
             SELECT 1 FROM meta_record_yjs_control c WHERE c.record_id = s.record_id AND c.epoch = s.epoch
           )
      `.execute(trx)
    })
    const controls = await this.db.transaction().execute(async (trx) => {
      await this.bound(trx)
      return sql`
        DELETE FROM meta_record_yjs_control c
         WHERE c.owner_instance IS NULL
           AND NOT EXISTS (SELECT 1 FROM meta_records r WHERE r.id = c.record_id)
      `.execute(trx)
    })
    return { contentRows: count(updates) + count(states), controlRows: count(controls) }
  }
}
