/**
 * The PostgreSQL document store on a real database.
 *
 * First the cases every document store is held to (tests/helpers/yjs-document-store-contract.ts): the
 * same list the store kept in memory passes without a database. Then the cases only a database can
 * decide, because they need two transactions at once: who waits for whom, and what the one that
 * waited finds afterwards.
 *
 * The tables are the migrated ones. Every case uses records of its own under one sheet that the file
 * creates and removes.
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { EventBus } from '../../src/integration/events/event-bus'
import { applyFencedDerivedDataMerge } from '../../src/multitable/derived-write-fence'
import { createYjsInvalidationPostCommitHook } from '../../src/multitable/post-commit-hooks'
import { RecordService } from '../../src/multitable/record-service'
import { poolManager } from '../../src/integration/db/connection-pool'
import { deriveCapabilities } from '../../src/multitable/sheet-capabilities'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { PostgresYjsDocumentStore, type YjsOpenOutcome } from '../../src/collab/yjs-document-store'
import { guardStorePool, isClientQueryLimitError } from '../../src/collab/yjs-store-config'
import { createYjsInvalidator } from '../../src/collab/yjs-invalidation'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { retireYjsRecordDocuments, type YjsRecordIncarnation } from '../../src/collab/yjs-record-incarnation'
import { db } from '../../src/db/db'
import { defineDocumentStoreContract, fieldsOf, seedOf, type DocumentStoreHarness, type StoredControl } from '../helpers/yjs-document-store-contract'

const dbUrl = process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip
// A run that expects a database fails when none is given, instead of skipping everything and looking green.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (document store on PostgreSQL)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const RUN = randomUUID().replace(/-/g, '').slice(0, 12)
const BASE_ID = `base_yjsstore_${RUN}`
const SHEET_ID = `sheet_yjsstore_${RUN}`
const RECORD_PREFIX = `rec_yjsstore_${RUN}_`
const SWEEP_MIN_AGE_SECONDS = 600
// Real time passes while a case runs on a real database. The limit is long, so that a heartbeat
// written at the start of a case is still fresh at its end on a loaded machine; cases that need a
// stale heartbeat make it stale by hand.
const HOLDER_EXPIRY_SECONDS = 600
const DEAD_HEARTBEAT_FACTOR = 10

let pool: Pool
const q = (text: string, params?: unknown[]) => pool.query(text, params)
const newRecordId = () => `${RECORD_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`
const putRecord = (recordId: string, data: unknown, version: number) => q(
  `INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, $4)
   ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version`,
  [recordId, SHEET_ID, JSON.stringify(data), version],
)
const controlOf = async (recordId: string) => {
  const result = await q(
    `SELECT epoch, written_seq::int AS "writtenSeq", confirmed_seq::int AS "confirmedSeq",
            base_version::int AS "baseVersion", owner_instance AS owner, claim_token AS claim, record_binding AS binding
       FROM meta_record_yjs_control WHERE record_id = $1`,
    [recordId],
  )
  const row = result.rows[0]
  if (!row) return null
  const { binding, ...control } = row
  return { ...control, ...(binding === null ? {} : { incarnation: binding === 'legacy' ? null : binding }) } as StoredControl
}
const contentOf = async (recordId: string) => {
  const snapshot = await q('SELECT epoch, seq::int AS seq, doc_state FROM meta_record_yjs_states WHERE record_id = $1', [recordId])
  const updates = await q('SELECT epoch, seq::int AS seq FROM meta_record_yjs_updates WHERE record_id = $1 ORDER BY seq ASC NULLS FIRST, id ASC', [recordId])
  const row = snapshot.rows[0] as { epoch: string | null; seq: number | null; doc_state: Buffer } | undefined
  return {
    snapshot: row ? { epoch: row.epoch, seq: row.seq, state: new Uint8Array(row.doc_state) } : null,
    updates: updates.rows as Array<{ epoch: string | null; seq: number | null }>,
  }
}

function postgresHarness(): DocumentStoreHarness {
  return {
    store: new PostgresYjsDocumentStore(db, { sweepMinAgeSeconds: SWEEP_MIN_AGE_SECONDS, holderExpirySeconds: HOLDER_EXPIRY_SECONDS, deadHeartbeatFactor: DEAD_HEARTBEAT_FACTOR }),
    sweepMinAgeSeconds: SWEEP_MIN_AGE_SECONDS,
    holderExpirySeconds: HOLDER_EXPIRY_SECONDS,
    deadHeartbeatFactor: DEAD_HEARTBEAT_FACTOR,
    newInstanceId: () => `instance_${RUN}_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    async putMovement(recordId, movement) {
      for (const revision of movement.revisions) {
        await q(
          'INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids) VALUES ($1, $2, $3, $4, $5, $6::text[])',
          [SHEET_ID, recordId, revision.version, revision.action, revision.source, revision.changedFieldIds],
        )
      }
      for (const marker of movement.markers) {
        await q('INSERT INTO meta_record_version_markers (id, sheet_id, record_id, version, kind) VALUES (gen_random_uuid(), $1, $2, $3, $4)', [SHEET_ID, recordId, marker.version, marker.kind])
      }
    },
    async inTransaction(work) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await work((text, params) => client.query(text, params))
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    },
    async ageHeartbeat(instanceId, seconds) {
      await q('UPDATE yjs_instance_heartbeats SET beat_at = beat_at - make_interval(secs => $2) WHERE instance_id = $1', [instanceId, seconds])
    },
    async removeHeartbeat(instanceId) {
      await q('DELETE FROM yjs_instance_heartbeats WHERE instance_id = $1', [instanceId])
    },
    async hasHeartbeat(instanceId) {
      return (await q('SELECT 1 FROM yjs_instance_heartbeats WHERE instance_id = $1', [instanceId])).rows.length === 1
    },
    newRecordId,
    async putRecord(recordId, data, version, lock) {
      await putRecord(recordId, data, version)
      if (lock) await q('UPDATE meta_records SET locked = $2, locked_by = $3, created_by = $4 WHERE id = $1', [recordId, lock.locked, lock.lockedBy, lock.createdBy])
    },
    async removeRecord(recordId) {
      await q('DELETE FROM meta_records WHERE id = $1', [recordId])
    },
    control: controlOf,
    async setControl(recordId, control) {
      await q(
        `INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq, base_version, owner_instance, claim_token, record_binding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT COALESCE(yjs_incarnation::text, 'legacy') FROM meta_records WHERE id=$1))
         ON CONFLICT (record_id) DO UPDATE SET epoch = EXCLUDED.epoch, written_seq = EXCLUDED.written_seq,
           confirmed_seq = EXCLUDED.confirmed_seq, base_version = EXCLUDED.base_version,
           owner_instance = EXCLUDED.owner_instance, claim_token = EXCLUDED.claim_token, record_binding = EXCLUDED.record_binding`,
        [recordId, control.epoch, control.writtenSeq, control.confirmedSeq, control.baseVersion, control.owner, control.claim],
      )
    },
    content: contentOf,
    async putLegacyContent(recordId, snapshot, updates) {
      if (snapshot) await q('INSERT INTO meta_record_yjs_states (record_id, doc_state) VALUES ($1, $2)', [recordId, Buffer.from(snapshot)])
      for (const update of updates) await q('INSERT INTO meta_record_yjs_updates (record_id, update_data) VALUES ($1, $2)', [recordId, Buffer.from(update)])
    },
    async putUpdateRow(recordId, epoch, seq, update) {
      await q('INSERT INTO meta_record_yjs_updates (record_id, update_data, epoch, seq) VALUES ($1, $2, $3, $4)', [recordId, Buffer.from(update), epoch, seq])
    },
    async removeSnapshot(recordId) {
      await q('DELETE FROM meta_record_yjs_states WHERE record_id = $1', [recordId])
    },
    async ageContent(recordId, seconds) {
      await q('UPDATE meta_record_yjs_states SET updated_at = now() - make_interval(secs => $2) WHERE record_id = $1', [recordId, seconds])
      await q('UPDATE meta_record_yjs_updates SET created_at = now() - make_interval(secs => $2) WHERE record_id = $1', [recordId, seconds])
    },
  }
}

describeDb('document store on PostgreSQL', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl, max: 6 })
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE_ID, 'Document store base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [SHEET_ID, BASE_ID, 'Document store sheet'])
  })

  afterAll(async () => {
    const like = `${RECORD_PREFIX}%`
    await q('DELETE FROM meta_record_yjs_updates WHERE record_id LIKE $1', [like]).catch(() => undefined)
    await q('DELETE FROM meta_record_yjs_states WHERE record_id LIKE $1', [like]).catch(() => undefined)
    await q('DELETE FROM meta_record_yjs_control WHERE record_id LIKE $1', [like]).catch(() => undefined)
    await q("DELETE FROM yjs_instance_heartbeats WHERE instance_id LIKE $1 OR instance_id IN ('instance-a', 'instance-b', 'instance-earlier')", [`instance_${RUN}_%`]).catch(() => undefined)
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = $1', [SHEET_ID]).catch(() => undefined)
    await q('DELETE FROM meta_record_version_markers WHERE sheet_id = $1', [SHEET_ID]).catch(() => undefined)
    await q('DELETE FROM meta_records WHERE sheet_id = $1', [SHEET_ID]).catch(() => undefined)
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET_ID]).catch(() => undefined)
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE_ID]).catch(() => undefined)
    await pool.end()
  })

  defineDocumentStoreContract('store on PostgreSQL', postgresHarness)

  describe('store on PostgreSQL: two transactions at once', () => {
    const A = 'instance-a'
    const B = 'instance-b'
    const plain = { encodeSeed: seedOf, mustRebuild: false }
    const store = () => new PostgresYjsDocumentStore(db, { holderExpirySeconds: HOLDER_EXPIRY_SECONDS })

    // Every instance of these cases is alive unless a case says otherwise.
    beforeEach(async () => {
      for (const instance of [A, B, 'instance-earlier']) await store().beat(instance)
    })

    async function openedBy(owner: string, recordId: string) {
      const outcome = await store().open(recordId, owner, plain)
      if (outcome.kind !== 'opened') throw new Error(`expected the document to open, got ${outcome.kind}`)
      return outcome
    }

    it('a derived materialization changes the stored value and preserves a held document and its confirmed bytes', async () => {
      const recordId = newRecordId()
      const formula = `formula_${recordId}`
      await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,1)',
        [formula, SHEET_ID, 'Calculated', 'formula', '{}'])
      try {
        await putRecord(recordId, { [formula]: 'before' }, 7)
        const first = await openedBy(A, recordId)
        const before = { control: await controlOf(recordId), content: await contentOf(recordId) }
        expect(fieldsOf(first.state)).toEqual({ [formula]: 'before' })
        const notifications: string[][] = []
        const hook = createYjsInvalidationPostCommitHook(ids => { notifications.push(ids) })
        await applyFencedDerivedDataMerge(q, SHEET_ID, recordId, { [formula]: 'after' })
        await hook({ recordIds: [recordId], committedOwners: [], source: 'rest', sheetId: SHEET_ID, actorId: null })
        expect(notifications).toEqual([])
        expect((await q('SELECT data, version::int, yjs_incarnation FROM meta_records WHERE id=$1', [recordId])).rows)
          .toEqual([{ data: { [formula]: 'after' }, version: 7, yjs_incarnation: first.lease.incarnation }])
        expect({ control: await controlOf(recordId), content: await contentOf(recordId) }).toEqual(before)
      } finally {
        await q('DELETE FROM meta_fields WHERE id=$1', [formula])
      }
    })

    function changeOf(state: Uint8Array, key: string, value: unknown) {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, state)
      let produced: Uint8Array | null = null
      doc.on('update', (update: Uint8Array) => { produced = update })
      doc.getMap('fields').set(key, value as never)
      const encoded = { state: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) }
      doc.destroy()
      if (!produced) throw new Error('the change produced no update')
      return { update: produced as Uint8Array, encoded }
    }
    /** Holds every reader and writer of the snapshot table until the returned function is called. */
    async function holdSnapshotTable(): Promise<{ client: PoolClient; letGo: () => Promise<void> }> {
      const client = await pool.connect()
      await client.query('BEGIN')
      await client.query('LOCK TABLE meta_record_yjs_states IN ACCESS EXCLUSIVE MODE')
      return {
        client,
        letGo: async () => {
          await client.query('COMMIT')
          client.release()
        },
      }
    }
    /** Waits until exactly `count` statements that start with `prefix` are waiting on a lock. */
    async function waitingOnLock(prefix: string, count = 1, blockerPid?: number): Promise<void> {
      const deadline = Date.now() + 4_000
      for (;;) {
        const result = await q(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND ltrim(regexp_replace(query, '\\s+', ' ', 'g')) LIKE $1
              AND ($2::int IS NULL OR $2::int = ANY(pg_blocking_pids(pid)))`,
          [`${prefix}%`, blockerPid ?? null],
        )
        if (result.rows[0].n === count) return
        if (Date.now() > deadline) throw new Error(`expected ${count} statement(s) starting with "${prefix}" to wait on a lock, saw ${result.rows[0].n}`)
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }

    it('a write that wants to land between the locking of the control row and the reading of the content waits, and is not loaded', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const late = changeOf(first.state, 'f1', 'late and unconfirmed')

      const hold = await holdSnapshotTable()
      let reopened!: Promise<YjsOpenOutcome>
      let lateWrite!: Promise<number | null>
      try {
        // The same instance opens again: it holds the control row and waits to read the snapshot.
        reopened = store().open(recordId, A, plain)
        await waitingOnLock('SELECT doc_state')
        // The write of the earlier document now waits for the control row.
        lateWrite = store().appendUpdate(first.lease, late.update)
        await waitingOnLock('SELECT 1 FROM meta_record_yjs_control WHERE record_id')
      } finally {
        await hold.letGo()
      }
      const second = await reopened
      if (second.kind !== 'opened') throw new Error('not opened')
      expect(await lateWrite).toBeNull()
      expect(second.rebuilt).toBe(true)
      expect(second.lease.epoch).not.toBe(first.lease.epoch)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one' })
      expect((await contentOf(recordId)).updates).toEqual([])
      expect(await controlOf(recordId)).toEqual({ incarnation: second.lease.incarnation, epoch: second.lease.epoch, writtenSeq: 1, confirmedSeq: 1, baseVersion: 7, owner: A, claim: second.lease.claim })
    })

    it('an already released claim is refused while the same instance is still blocked reopening that generation', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const late = changeOf(first.state, 'f1', 'sent under the earlier claim')
      expect(await store().release(first.lease, { ...seedOf({ f1: 'one' }), quietSeq: 1 })).toBe('released')

      const hold = await holdSnapshotTable()
      let reopened!: Promise<YjsOpenOutcome>
      try {
        // The same instance opens the released generation: it holds the control row and waits to read.
        const blockerPid = (await hold.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
        reopened = store().open(recordId, A, plain)
        void reopened.catch(() => undefined)
        await waitingOnLock('SELECT doc_state', 1, blockerPid)
        expect(await store().appendUpdate(first.lease, late.update)).toBeNull()
        await waitingOnLock('SELECT doc_state', 1, blockerPid)
      } finally {
        await hold.letGo()
      }
      const second = await reopened
      if (second.kind !== 'opened') throw new Error('not opened')
      // Same generation and same holder as the earlier lease; only the claim is new.
      expect({ rebuilt: second.rebuilt, epoch: second.lease.epoch, owner: second.lease.owner }).toEqual({ rebuilt: false, epoch: first.lease.epoch, owner: A })
      expect(second.lease.claim).not.toBe(first.lease.claim)
      expect(await store().appendUpdate(first.lease, late.update)).toBeNull()
      expect((await contentOf(recordId)).updates).toEqual([])
      expect(await controlOf(recordId)).toEqual({ incarnation: first.lease.incarnation, epoch: first.lease.epoch, writtenSeq: 2, confirmedSeq: 2, baseVersion: 7, owner: A, claim: second.lease.claim })
    })

    it('a write that arrives while a release is under way waits for it, then finds the document given up', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const edit = changeOf(first.state, 'f1', 'edited')
      expect(await store().appendUpdate(first.lease, edit.update)).toBe(2)
      expect(await store().confirm(first.lease, 2, 8)).toBe(true)
      const late = changeOf(edit.encoded.state, 'f2', 'after the judgment')

      const hold = await holdSnapshotTable()
      let released!: ReturnType<PostgresYjsDocumentStore['release']>
      let lateWrite!: Promise<number | null>
      try {
        // The release has taken the control row and waits to write its snapshot.
        released = store().release(first.lease, { ...edit.encoded, quietSeq: 2 })
        await waitingOnLock('INSERT INTO meta_record_yjs_states')
        lateWrite = store().appendUpdate(first.lease, late.update)
        await waitingOnLock('SELECT 1 FROM meta_record_yjs_control WHERE record_id')
      } finally {
        await hold.letGo()
      }
      expect(await released).toBe('released')
      expect(await lateWrite).toBeNull()
      // Nobody holds the document, everything stored is confirmed, and the late write is nowhere.
      expect(await controlOf(recordId)).toEqual({ incarnation: first.lease.incarnation, epoch: first.lease.epoch, writtenSeq: 3, confirmedSeq: 3, baseVersion: 8, owner: null, claim: null })
      const content = await contentOf(recordId)
      expect(content.updates).toEqual([])
      expect(fieldsOf(content.snapshot!.state)).toEqual({ f1: 'edited' })
    })

    it('a release that waited behind a write stored after the judgment rolls back and leaves the document held', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const edit = changeOf(first.state, 'f1', 'edited')
      expect(await store().appendUpdate(first.lease, edit.update)).toBe(2)
      expect(await store().confirm(first.lease, 2, 8)).toBe(true)
      const late = changeOf(edit.encoded.state, 'f2', 'after the judgment')

      // The late write holds the control row in a transaction of the test, so the release waits for it.
      const writer = await pool.connect()
      let released!: ReturnType<PostgresYjsDocumentStore['release']>
      try {
        await writer.query('BEGIN')
        const bumped = await writer.query(
          'UPDATE meta_record_yjs_control SET written_seq = written_seq + 1 WHERE record_id = $1 AND epoch = $2 AND owner_instance = $3 AND claim_token = $4 RETURNING written_seq::int AS seq',
          [recordId, first.lease.epoch, A, first.lease.claim],
        )
        expect(bumped.rows).toEqual([{ seq: 3 }])
        await writer.query('INSERT INTO meta_record_yjs_updates (record_id, update_data, epoch, seq) VALUES ($1, $2, $3, 3)', [recordId, Buffer.from(late.update), first.lease.epoch])
        released = store().release(first.lease, { ...edit.encoded, quietSeq: 2 })
        void released.catch(() => undefined)
        const { pid } = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0]
        await waitingOnLock('SELECT 1 FROM meta_record_yjs_control WHERE record_id', 1, pid)
        await writer.query('COMMIT')
      } finally {
        try { await writer.query('ROLLBACK') } finally { writer.release() }
        await released?.catch(() => undefined)
      }
      expect(await released).toBe('interleaved')
      expect(await controlOf(recordId)).toEqual({ incarnation: first.lease.incarnation, epoch: first.lease.epoch, writtenSeq: 3, confirmedSeq: 2, baseVersion: 8, owner: A, claim: first.lease.claim })
      const content = await contentOf(recordId)
      expect(content.snapshot).toMatchObject({ epoch: first.lease.epoch, seq: 1 })
      expect(content.updates).toEqual([{ epoch: first.lease.epoch, seq: 2 }, { epoch: first.lease.epoch, seq: 3 }])
    })

    it.each([
      ['a record with no stored state', false],
      ['a clean generation nobody holds', true],
    ])('two instances opening %s at once: one holds it, the other is told it is held elsewhere', async (_label, withGeneration) => {
      for (let round = 0; round < 8; round += 1) {
        const recordId = newRecordId()
        await putRecord(recordId, { f1: 'one' }, 7)
        if (withGeneration) {
          const first = await openedBy('instance-earlier', recordId)
          expect(await store().release(first.lease, { ...seedOf({ f1: 'one' }), quietSeq: 1 })).toBe('released')
        }
        const outcomes = await Promise.all([store().open(recordId, A, plain), store().open(recordId, B, plain)])
        expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['held-elsewhere', 'opened'])
        const winner = outcomes.find((outcome) => outcome.kind === 'opened') as Extract<YjsOpenOutcome, { kind: 'opened' }>
        expect(await controlOf(recordId)).toMatchObject({ epoch: winner.lease.epoch, owner: winner.lease.owner, claim: winner.lease.claim })
      }
    })

    it('two instances taking a document over from a holder that is gone, at once: one takes it, the other is told it is held elsewhere', async () => {
      for (let round = 0; round < 8; round += 1) {
        const recordId = newRecordId()
        await putRecord(recordId, { f1: 'one' }, 7)
        await store().beat('instance-earlier')
        const first = await openedBy('instance-earlier', recordId)
        await q("DELETE FROM yjs_instance_heartbeats WHERE instance_id = 'instance-earlier'")

        const outcomes = await Promise.all([store().open(recordId, A, plain), store().open(recordId, B, plain)])
        expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['held-elsewhere', 'opened'])
        const winner = outcomes.find((outcome) => outcome.kind === 'opened') as Extract<YjsOpenOutcome, { kind: 'opened' }>
        expect(winner.lease.epoch).not.toBe(first.lease.epoch)
        expect(await controlOf(recordId)).toMatchObject({ epoch: winner.lease.epoch, owner: winner.lease.owner, claim: winner.lease.claim })
        // Carried over once: the first state stands under the generation of the winner.
        expect((await contentOf(recordId)).snapshot).toMatchObject({ epoch: winner.lease.epoch, seq: 1 })
      }
    })

    it('whether a holder is alive is read off the database clock: a heartbeat inside the limit holds, one just outside does not', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy('instance-earlier', recordId)
      await q("UPDATE yjs_instance_heartbeats SET beat_at = clock_timestamp() - make_interval(secs => $1) WHERE instance_id = 'instance-earlier'", [Math.floor(HOLDER_EXPIRY_SECONDS / 2)])
      expect(await store().open(recordId, A, plain)).toEqual({ kind: 'held-elsewhere' })
      await q("UPDATE yjs_instance_heartbeats SET beat_at = clock_timestamp() - make_interval(secs => $1) WHERE instance_id = 'instance-earlier'", [HOLDER_EXPIRY_SECONDS + 2])
      const taken = await openedBy(A, recordId)
      expect(taken.lease.epoch).not.toBe(first.lease.epoch)
      // A heartbeat dated in the future by a writer cannot happen: the statement takes the time itself.
      await store().beat('instance-earlier')
      const beat = await q("SELECT beat_at <= clock_timestamp() AS past, beat_at > clock_timestamp() - interval '5 seconds' AS recent FROM yjs_instance_heartbeats WHERE instance_id = 'instance-earlier'")
      expect(beat.rows).toEqual([{ past: true, recent: true }])
    })

    it('one instance opening the same record twice at once: no error, and exactly one of the two leases is current afterwards', async () => {
      for (let round = 0; round < 8; round += 1) {
        const recordId = newRecordId()
        await putRecord(recordId, { f1: 'one' }, 7)
        const outcomes = await Promise.all([store().open(recordId, A, plain), store().open(recordId, A, plain)])
        expect(outcomes.map((outcome) => outcome.kind)).toEqual(['opened', 'opened'])
        const leases = outcomes.map((outcome) => (outcome as Extract<YjsOpenOutcome, { kind: 'opened' }>).lease)
        const control = await controlOf(recordId)
        expect(leases.filter((lease) => lease.epoch === control!.epoch && lease.claim === control!.claim)).toHaveLength(1)
        const answers = await Promise.all(leases.map((lease) => store().appendUpdate(lease, new Uint8Array([0, 0]))))
        expect(answers.filter((answer) => answer !== null)).toEqual([2])
      }
    })

    it('updates in flight when their generation is retired: each is either stored under the old generation or not stored at all', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const writes = Array.from({ length: 12 }, (_unused, index) => store().appendUpdate(first.lease, changeOf(first.state, 'f1', `v${index}`).update))
      const retired = store().invalidate(first.lease)
      const answers = await Promise.all(writes)
      expect(await retired).toBe(true)
      const stored = answers.filter((answer): answer is number => answer !== null).sort((a, b) => a - b)
      const control = await controlOf(recordId)
      expect(control).toEqual({ incarnation: first.lease.incarnation, epoch: control!.epoch, writtenSeq: 0, confirmedSeq: 0, baseVersion: null, owner: null, claim: null })
      expect(control!.epoch).not.toBe(first.lease.epoch)
      // What was stored carries the old generation and consecutive numbers; nothing carries the new one.
      const rows = (await contentOf(recordId)).updates
      expect(rows).toEqual(stored.map((seq) => ({ epoch: first.lease.epoch, seq })))
      expect(stored).toEqual(stored.map((_seq, index) => index + 2))
      // And none of it is loaded again.
      const second = await openedBy(B, recordId)
      expect(fieldsOf(second.state)).toEqual({ f1: 'one' })
      expect((await contentOf(recordId)).updates).toEqual([])
    })

    it('an open that cannot get the control row within its bound fails and changes nothing', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      expect(await store().release(first.lease, { ...seedOf({ f1: 'one' }), quietSeq: 1 })).toBe('released')
      const before = { control: await controlOf(recordId), content: await contentOf(recordId) }

      const holder = await pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM meta_record_yjs_control WHERE record_id = $1 FOR UPDATE', [recordId])
        const bounded = new PostgresYjsDocumentStore(db, { lockTimeoutMs: 300 })
        await expect(bounded.open(recordId, B, plain)).rejects.toMatchObject({ code: '55P03' })
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
      expect({ control: await controlOf(recordId), content: await contentOf(recordId) }).toEqual(before)
    })

    it('the bounds of one transaction do not stay on the connection for the next statement', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const single = new Pool({ connectionString: dbUrl, max: 1 })
      try {
        const one = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: single }) })
        const bounded = new PostgresYjsDocumentStore(one, { lockTimeoutMs: 321, statementTimeoutMs: 4321 })
        const before = await sql<{ lock_timeout: string; statement_timeout: string }>`SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`.execute(one)
        await bounded.open(recordId, A, plain)
        const after = await sql<{ lock_timeout: string; statement_timeout: string }>`SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`.execute(one)
        expect(after.rows[0]).toEqual(before.rows[0])
        expect(after.rows[0].lock_timeout).not.toBe('321ms')
      } finally {
        await single.end()
      }
    })

    // ── a record write that holds the place of the document it is made from ──────────────────────
    const onClient = (client: PoolClient) => (text: string, params?: unknown[]) => client.query(text, params)

    it('while a record write holds the place of a document, a content write of that record waits and is stored when the transaction ends; a second record write holds the place at once', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const typed = changeOf(first.state, 'f1', 'typed during the record write')
      const writer = await pool.connect()
      const other = await pool.connect()
      let stored!: Promise<number | null>
      let settled = false
      try {
        await writer.query('BEGIN')
        expect(await store().lockLease(first.lease, onClient(writer))).toBe(true)
        // The lock is shared: another record write of the same record is not held up by this one.
        await other.query('BEGIN')
        expect(await store().lockLease(first.lease, onClient(other))).toBe(true)
        await other.query('COMMIT')
        stored = store().appendUpdate(first.lease, typed.update)
        void stored.then(() => { settled = true }, () => { settled = true })
        await waitingOnLock('SELECT 1 FROM meta_record_yjs_control WHERE record_id')
        expect(settled).toBe(false)
        expect(await controlOf(recordId)).toMatchObject({ writtenSeq: 1 })
      } finally {
        await writer.query('COMMIT').catch(() => undefined)
        writer.release()
        other.release()
      }
      await expect(stored).resolves.toBe(2)
      expect(await controlOf(recordId)).toMatchObject({ writtenSeq: 2, epoch: first.lease.epoch, owner: A })
      expect((await contentOf(recordId)).updates).toEqual([{ epoch: first.lease.epoch, seq: 2 }])
    })

    it('while a record write holds the place of a document, the generation cannot be retired: the retirement waits for the end of that transaction, and a record write that asks afterwards is told the lease is no longer current', async () => {
      const recordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      const first = await openedBy(A, recordId)
      const writer = await pool.connect()
      let retired!: Promise<boolean>
      let settled = false
      try {
        await writer.query('BEGIN')
        expect(await store().lockLease(first.lease, onClient(writer))).toBe(true)
        retired = store().invalidate(first.lease)
        void retired.then(() => { settled = true }, () => { settled = true })
        await waitingOnLock('UPDATE meta_record_yjs_control')
        expect(settled).toBe(false)
        // The record write is made under the generation it checked.
        expect(await controlOf(recordId)).toMatchObject({ epoch: first.lease.epoch, owner: A })
      } finally {
        await writer.query('COMMIT').catch(() => undefined)
        writer.release()
      }
      await expect(retired).resolves.toBe(true)
      expect((await controlOf(recordId))?.epoch).not.toBe(first.lease.epoch)
      const later = await pool.connect()
      try {
        await later.query('BEGIN')
        expect(await store().lockLease(first.lease, onClient(later))).toBe(false)
      } finally {
        await later.query('ROLLBACK').catch(() => undefined)
        later.release()
      }
    })

    async function changeTarget(client: PoolClient, target: YjsRecordIncarnation, action: 'delete' | 'rotate') {
      if (action === 'delete') {
        await client.query('DELETE FROM meta_records WHERE id = $1', [target.recordId])
      } else {
        // The same precondition and rotation function as single and batch REST writes.
        await client.query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [target.recordId])
        await retireYjsRecordDocuments(onClient(client), [target])
      }
    }

    it.each(['delete', 'rotate'] as const)('a %s holding the record first refuses an old append on timeout and after commit', async action => {
      const id = newRecordId()
      await putRecord(id, { f: 'old' }, 1)
      const first = await openedBy(A, id)
      const target = { recordId: id, incarnation: first.lease.incarnation! }
      const update = changeOf(first.state, 'f', 'late').update
      const before = { content: await contentOf(id), control: await controlOf(id) }
      const tx = await pool.connect()
      let pending: Promise<number | null> | undefined
      try {
        await tx.query('BEGIN')
        await changeTarget(tx, target, action)
        const bounded = new PostgresYjsDocumentStore(db, { lockTimeoutMs: 150 })
        await expect(bounded.appendUpdate(first.lease, update)).rejects.toMatchObject({ code: '55P03' })
        expect({ content: await contentOf(id), control: await controlOf(id) }).toEqual(before)
        pending = store().appendUpdate(first.lease, update)
        void pending.catch(() => undefined)
        await waitingOnLock('SELECT 1 FROM meta_records WHERE id')
        await tx.query('COMMIT')
        await expect(pending).resolves.toBeNull()
        expect(await controlOf(id)).toEqual(before.control)
        expect((await contentOf(id)).updates).toEqual([])
      } finally {
        await tx.query('ROLLBACK')
        tx.release()
        await pending?.catch(() => undefined)
      }
    })

    it.each(['delete', 'rotate'] as const)('an append holding the identity first completes before %s and cannot reappear in the replacement', async action => {
      const id = newRecordId()
      await putRecord(id, { f: 'original' }, 1)
      const first = await openedBy(A, id)
      const gate = await pool.connect()
      const tx = await pool.connect()
      let append: Promise<number | null> | undefined
      let change: Promise<void> | undefined
      try {
        await gate.query('BEGIN')
        await gate.query('LOCK TABLE meta_record_yjs_updates IN SHARE MODE')
        append = store().appendUpdate(first.lease, changeOf(first.state, 'f', 'old edit').update)
        void append.catch(() => undefined)
        await waitingOnLock('WITH bumped')
        await tx.query('BEGIN')
        change = changeTarget(tx, { recordId: id, incarnation: first.lease.incarnation! }, action)
        void change.catch(() => undefined)
        await waitingOnLock(action === 'delete' ? 'DELETE FROM meta_records WHERE id' : 'SELECT id FROM meta_records WHERE id')
        await gate.query('COMMIT')
        await expect(append).resolves.toBe(2)
        await change
        await tx.query('COMMIT')
        if (action === 'delete') await putRecord(id, { f: 'successor' }, 1)
        const next = await openedBy(A, id)
        expect(next.lease.incarnation).not.toBe(first.lease.incarnation)
        expect(fieldsOf(next.state)).toEqual({ f: action === 'delete' ? 'successor' : 'original' })
        expect((await contentOf(id)).updates).toEqual([])
        expect(await store().appendUpdate(first.lease, changeOf(first.state, 'f', 'late').update)).toBeNull()
      } finally {
        // Release the test gate before waiting for the other client's queued statement.
        await gate.query('ROLLBACK')
        await Promise.allSettled([append, change])
        await tx.query('ROLLBACK')
        gate.release()
        tx.release()
      }
    })

    it('rotation waits on snapshots before taking delta locks and a rebuilding opener waits on the physical record', async () => {
      const id = newRecordId()
      await putRecord(id, { f: 'original' }, 1)
      const first = await openedBy(A, id)
      expect(await store().appendUpdate(first.lease, changeOf(first.state, 'f', 'old').update)).toBe(2)
      const snapshot = await pool.connect()
      const writer = await pool.connect()
      let rotation: Promise<void> | undefined
      let open: Promise<YjsOpenOutcome> | undefined
      try {
        await snapshot.query('BEGIN')
        await snapshot.query('SELECT record_id FROM meta_record_yjs_states WHERE record_id=$1 FOR UPDATE', [id])
        await writer.query('BEGIN')
        const writerPid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        rotation = changeTarget(writer, { recordId: id, incarnation: first.lease.incarnation! }, 'rotate')
        void rotation.catch(() => undefined)
        const snapshotPid = (await snapshot.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        await waitingOnLock('WITH retired', 1, snapshotPid)
        const delta = await snapshot.query('SELECT id FROM meta_record_yjs_updates WHERE record_id=$1 FOR UPDATE NOWAIT', [id])
        expect(delta.rows).toHaveLength(1)
        open = store().open(id, A, { ...plain, mustRebuild: true })
        void open.catch(() => undefined)
        await waitingOnLock('SELECT version FROM meta_records', 1, writerPid)
        await snapshot.query('COMMIT')
        await rotation
        await writer.query('COMMIT')
        await expect(open).rejects.toThrow('record changed while opening document')
        const next = await openedBy(A, id)
        expect(next.lease.incarnation).not.toBe(first.lease.incarnation)
        expect(fieldsOf(next.state)).toEqual({ f: 'original' })
        expect((await contentOf(id)).updates).toEqual([])
      } finally {
        await snapshot.query('ROLLBACK')
        await rotation?.catch(() => undefined)
        await writer.query('ROLLBACK')
        await open?.catch(() => undefined)
        snapshot.release()
        writer.release()
      }
    })

    it('an error deleting deltas rolls back the real REST patch, rotation and snapshot deletion before retry', async () => {
      const id = newRecordId()
      const field = `fld_${RUN}_cleanup`
      await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,1)',
        [field, SHEET_ID, field, 'string', '{}'])
      await putRecord(id, { [field]: 'before' }, 1)
      const first = await openedBy(A, id)
      const original = changeOf(first.state, field, 'unconfirmed').update
      expect(await store().appendUpdate(first.lease, original)).toBe(2)
      const saved = await contentOf(id)
      const authority = poolManager.get()
      const notices: unknown[] = []
      const failedStatements: string[] = []
      const writer = new RecordService({
        query: authority.query.bind(authority),
        transaction: run => authority.transaction(async client => {
          await client.query("SET LOCAL lock_timeout = '350ms'")
          return run({ query: async (text, params) => {
            try { return await client.query(text, params) }
            catch (error) { failedStatements.push(text); throw error }
          } })
        }),
      }, new EventBus(), [async context => { notices.push(context) }])
      const permissions = ['multitable:read', 'multitable:write']
      const patch = () => writer.patchRecord({ recordId: id, sheetId: SHEET_ID, expectedVersion: 1,
        data: { [field]: 'after' }, actorId: 'fixture-actor', capabilities: deriveCapabilities(permissions, false),
        access: { userId: 'fixture-actor', isAdminRole: false, permissions } })
      const row = async () => (await q('SELECT data, version::int AS version, yjs_incarnation FROM meta_records WHERE id=$1', [id])).rows[0]
      const blocker = await pool.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query('SELECT id FROM meta_record_yjs_updates WHERE record_id=$1 FOR UPDATE', [id])
        await expect(patch()).rejects.toMatchObject({ code: '55P03' })
        expect(failedStatements).toEqual(['DELETE FROM meta_record_yjs_updates WHERE record_id = ANY($1::text[])'])
        expect(await row()).toEqual({ data: { [field]: 'before' }, version: 1, yjs_incarnation: first.lease.incarnation })
        expect(await contentOf(id)).toEqual(saved)
        expect((await q('SELECT update_data FROM meta_record_yjs_updates WHERE record_id=$1', [id])).rows)
          .toEqual([{ update_data: Buffer.from(original) }])
        expect(notices).toEqual([])
        await blocker.query('ROLLBACK')
        await expect(patch()).resolves.toMatchObject({ recordId: id, version: 2 })
        expect(await row()).toMatchObject({ data: { [field]: 'after' }, version: 2 })
        expect((await row()).yjs_incarnation).not.toBe(first.lease.incarnation)
        expect(await contentOf(id)).toEqual({ snapshot: null, updates: [] })
        expect(notices).toHaveLength(1)
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
      }
    })

    it('retries authoritative cleanup for the captured target only; late retries preserve successor bytes', async () => {
      const id = newRecordId()
      await putRecord(id, { f: 'original' }, 1)
      const first = await openedBy(A, id)
      await store().appendUpdate(first.lease, changeOf(first.state, 'f', 'old edit').update)
      const target = { recordId: id, incarnation: first.lease.incarnation! }
      const before = await contentOf(id)
      const tx = await pool.connect()
      try {
        await tx.query('BEGIN')
        await changeTarget(tx, target, 'rotate')
        await tx.query('ROLLBACK')
        expect(await contentOf(id)).toEqual(before)
        expect((await tx.query('SELECT yjs_incarnation FROM meta_records WHERE id=$1', [id])).rows[0].yjs_incarnation).toBe(target.incarnation)
        await tx.query('BEGIN')
        await changeTarget(tx, target, 'rotate')
        await tx.query('COMMIT')
        expect(await contentOf(id)).toEqual({ snapshot: null, updates: [] })
        const next = await openedBy(A, id)
        expect(next.lease.incarnation).not.toBe(target.incarnation)
        const update = changeOf(next.state, 'f', 'successor edit').update
        expect(await store().appendUpdate(next.lease, update)).toBe(2)
        const saved = await contentOf(id)
        const held = await controlOf(id)
        await tx.query('BEGIN')
        await changeTarget(tx, target, 'rotate')
        await tx.query('COMMIT')
        expect(await contentOf(id)).toEqual(saved)
        expect(await controlOf(id)).toEqual(held)
        expect((await tx.query('SELECT yjs_incarnation FROM meta_records WHERE id=$1', [id])).rows[0].yjs_incarnation).toBe(next.lease.incarnation)
        expect((await tx.query('SELECT update_data FROM meta_record_yjs_updates WHERE record_id=$1', [id])).rows).toEqual([{ update_data: Buffer.from(update) }])
      } finally {
        await tx.query('ROLLBACK')
        tx.release()
      }
    })

    it('a record write that holds the place of a document for longer than the lock timeout of the store, while content writes of the record keep arriving: the record takes one connection of the store at a time, the documents of other records go on being written, none of the waiting changes is stored, the document ends and its editors are told, the record write is not harmed, and the record opens again from the record afterwards', async () => {
      const STORE_POOL_MAX = 3
      const LOCK_TIMEOUT_MS = 400
      const CONTENT_WRITES = 6
      const recordId = newRecordId()
      const otherRecordId = newRecordId()
      await putRecord(recordId, { f1: 'one' }, 7)
      await putRecord(otherRecordId, { f1: 'other' }, 3)
      // As in production: the lock timeout is a limit of the session, on the pool of the store.
      const storePool = new Pool({ connectionString: dbUrl, max: STORE_POOL_MAX, lock_timeout: LOCK_TIMEOUT_MS })
      const contentTimeouts: string[] = []
      storePool.on('connect', client => {
        client.query = new Proxy(client.query, {
          apply(query, connection, args) {
            if (typeof args[0] === 'string' && args[1]?.[0] === recordId &&
                /SELECT 1 FROM meta_record_yjs_control/.test(args[0]) && /FOR UPDATE/.test(args[0])) {
              return client.query('SHOW lock_timeout').then(result => {
                contentTimeouts.push(result.rows[0].lock_timeout)
                return Reflect.apply(query, connection, args)
              })
            }
            return Reflect.apply(query, connection, args)
          },
        })
      })
      const service = new YjsSyncService(new PostgresYjsDocumentStore(
        new Kysely<unknown>({ dialect: new PostgresDialect({ pool: storePool }) }),
        { holderExpirySeconds: HOLDER_EXPIRY_SECONDS, lockTimeoutMs: LOCK_TIMEOUT_MS },
      ))
      const told: string[][] = []
      service.setSelfInvalidator(createYjsInvalidator({
        bridge: { cancelPending: () => undefined },
        syncService: service,
        adapter: { notifyInvalidated: (recordIds) => { told.push(recordIds) } },
      }))
      const writer = await pool.connect()
      let peak = 0
      let queuedAtPeak = 0
      try {
        const doc = await service.getOrCreateDoc(recordId)
        const other = await service.getOrCreateDoc(otherRecordId)
        const generation = service.generationOf(recordId)
        await writer.query('BEGIN')
        await service.holdForRecordWrite(recordId, service.writeMark(recordId), onClient(writer))
        // Read off the pool of the store itself: how many of its connections are out, and how many
        // calls wait for one.
        const out = () => storePool.totalCount - storePool.idleCount
        const sample = () => {
          if (out() > peak) peak = out()
          if (storePool.waitingCount > queuedAtPeak) queuedAtPeak = storePool.waitingCount
        }
        // Six changes of the held record, made one after the other while its record write runs.
        for (let index = 0; index < CONTENT_WRITES; index += 1) doc.getMap('fields').set(`k${index}`, index)
        const waitingDeadline = Date.now() + 4_000
        while (out() === 0 && Date.now() < waitingDeadline) await new Promise((resolve) => setTimeout(resolve, 5))
        sample()
        // The first of them waits for the control row. One connection of the store is out for it.
        expect(out()).toBe(1)
        // The document of another record is written while that one waits.
        other.getMap('fields').set('f2', 'written while the other record waits')
        const otherDeadline = Date.now() + 4_000
        while ((await contentOf(otherRecordId)).updates.length === 0 && Date.now() < otherDeadline) {
          sample()
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect((await contentOf(otherRecordId)).updates).toHaveLength(1)
        // Until the editors were told and every statement of the store has ended. The lock timeout
        // starts anew for each lock a statement waits for.
        const deadline = Date.now() + 20_000
        while ((told.length === 0 || out() > 0 || storePool.waitingCount > 0) && Date.now() < deadline) {
          sample()
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        // The numbers the sign-off of the store parameters asks for.
        console.info(`[yjs record write hold] store connections out at peak: ${peak} of ${STORE_POOL_MAX}; calls waiting for a connection at peak: ${queuedAtPeak} (${CONTENT_WRITES} content writes of the held record, 1 of another record, lock timeout ${LOCK_TIMEOUT_MS} ms)`)
        expect(out()).toBe(0)
        expect(storePool.waitingCount).toBe(0)
        expect(told).toEqual([[recordId]])
        // What is asserted: never more than two connections of the store were out at once, and
        // nothing had to wait for one. By construction at most one of the two belongs to the held
        // record (its one content write, then its one retirement) and the other to the write of the
        // other record; the count by itself does not say which connection was whose.
        expect(contentTimeouts.length).toBeGreaterThan(0)
        expect(new Set(contentTimeouts)).toEqual(new Set(['400ms']))
        expect(peak).toBeLessThanOrEqual(2)
        expect(queuedAtPeak).toBe(0)
        expect(service.getDoc(recordId)).toBeUndefined()
        expect(service.generationOf(recordId)).toBeUndefined()
        // The document of the other record is still held and still written.
        expect(service.getDoc(otherRecordId)).toBe(other)
        other.getMap('fields').set('f3', 'and afterwards')
        const laterDeadline = Date.now() + 4_000
        while ((await contentOf(otherRecordId)).updates.length < 2 && Date.now() < laterDeadline) await new Promise((resolve) => setTimeout(resolve, 10))
        expect((await contentOf(otherRecordId)).updates).toHaveLength(2)
        // The record write goes on under the lock it holds, and commits.
        await writer.query(
          'UPDATE meta_records SET data = data || $2::jsonb, version = version + 1 WHERE id = $1',
          [recordId, JSON.stringify({ f1: 'written by the record write' })],
        )
        await writer.query('COMMIT')
        await service.stop()
        expect((await contentOf(recordId)).updates).toEqual([])
        const next = new YjsSyncService(new PostgresYjsDocumentStore(db, { holderExpirySeconds: HOLDER_EXPIRY_SECONDS }))
        try {
          const again = await next.getOrCreateDoc(recordId)
          expect(next.generationOf(recordId)).not.toBe(generation)
          expect((again.getMap('fields').get('f1') as Y.Text).toString()).toBe('written by the record write')
          expect(again.getMap('fields').has('k0')).toBe(false)
        } finally {
          await next.destroy()
        }
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined)
        writer.release()
        await service.destroy().catch(() => undefined)
        await storePool.end()
      }
    })
  })

  describe('store on PostgreSQL: a statement given up at the limit of the client', () => {
    /** The sessions of one pool as the database sees them, read on another connection. */
    const sessionsOf = async (label: string): Promise<Array<{ pid: number; state: string | null; open: boolean }>> => {
      const result = await q(
        `SELECT pid, state, xact_start IS NOT NULL AS open FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()`,
        [label],
      )
      return result.rows as Array<{ pid: number; state: string | null; open: boolean }>
    }
    const eventually = async (condition: () => Promise<boolean>, withinMs: number): Promise<boolean> => {
      const deadline = Date.now() + withinMs
      while (Date.now() < deadline) {
        if (await condition()) return true
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return condition()
    }
    /** A pool of one connection whose client gives a statement up after 400 ms; the database would let it run. */
    const shortLimitPool = (label: string): Pool => new Pool({ connectionString: dbUrl, max: 1, query_timeout: 400, application_name: label })
    /** One transaction of the store's kind whose statement runs past the limit of the client. */
    const transactionPastTheLimit = async (onPool: Pool): Promise<unknown> => {
      const database = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: onPool }) })
      return database.transaction().execute(async (trx) => {
        await sql`SELECT pg_sleep(3)`.execute(trx)
      }).then(() => null, (error) => error)
    }

    it('the connection is ended, and with it the transaction the database was still running on it; the pool then opens a new one', async () => {
      const label = `yjsstore_${RUN}_guarded`
      const guarded = guardStorePool(shortLimitPool(label))
      try {
        const error = await transactionPastTheLimit(guarded)
        expect(isClientQueryLimitError(error)).toBe(true)
        // Handed back, the connection is gone from the pool, and the database has no session of it
        // left: not the statement, and not the transaction around it. (The database notices that
        // the client is gone when the statement it was running comes to its end.)
        expect(await eventually(async () => guarded.totalCount === 0 && (await sessionsOf(label)).length === 0, 15_000)).toBe(true)
        // The pool is as good as before: the next statement gets a connection of its own and answers.
        const after = await guarded.query('SELECT 1 AS one')
        expect(after.rows).toEqual([{ one: 1 }])
        expect((await sessionsOf(label)).map((session) => session.open)).toEqual([false])
      } finally {
        await guarded.end()
      }
    })

    /** A pool of one connection whose sessions the database ends after 300 ms inside a transaction without a statement. */
    const shortIdlePool = (label: string): Pool => new Pool({ connectionString: dbUrl, max: 1, idle_in_transaction_session_timeout: 300, application_name: label })
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    /** Errors that reached nobody during a case: one of them would have ended a server. */
    async function withoutUncaughtErrors<T>(work: () => Promise<T>): Promise<{ result: T; uncaught: unknown[] }> {
      const uncaught: unknown[] = []
      const note = (error: unknown): void => { uncaught.push(error) }
      process.on('uncaughtException', note)
      try {
        return { result: await work(), uncaught }
      } finally {
        process.off('uncaughtException', note)
      }
    }

    it('the database ends a session that sits inside a transaction, while its connection is lent out: the next statement on it fails, nothing goes unheard, the connection does not come back, and the pool works afterwards', async () => {
      const label = `yjsstore_${RUN}_idle_lent`
      const guarded = guardStorePool(shortIdlePool(label))
      try {
        const { result, uncaught } = await withoutUncaughtErrors(async () => {
          const database = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: guarded }) })
          return database.transaction().execute(async (trx) => {
            await sql`SELECT 1`.execute(trx)
            // Nothing is sent for longer than the database lets a transaction sit.
            await pause(1_200)
            await sql`SELECT 1`.execute(trx)
          }).then(() => null, (error) => error)
        })
        expect(result).toBeInstanceOf(Error)
        expect(uncaught).toEqual([])
        expect(await eventually(async () => guarded.totalCount === 0 && (await sessionsOf(label)).length === 0, 10_000)).toBe(true)
        const after = await guarded.query('SELECT 1 AS one')
        expect(after.rows).toEqual([{ one: 1 }])
      } finally {
        await guarded.end()
      }
    })

    it('the same while the connection sits in the pool, handed back with a transaction open: the pool drops it, nothing goes unheard, and the pool works afterwards', async () => {
      const label = `yjsstore_${RUN}_idle_pooled`
      const guarded = guardStorePool(shortIdlePool(label))
      try {
        const { uncaught } = await withoutUncaughtErrors(async () => {
          const connection = await guarded.connect()
          await connection.query('BEGIN')
          connection.release()
          expect(guarded.totalCount).toBe(1)
          await pause(1_200)
        })
        expect(uncaught).toEqual([])
        expect(await eventually(async () => guarded.totalCount === 0 && (await sessionsOf(label)).length === 0, 10_000)).toBe(true)
        const after = await guarded.query('SELECT 1 AS one')
        expect(after.rows).toEqual([{ one: 1 }])
      } finally {
        await guarded.end()
      }
    })

    it('the control: the same on a pool that does not end such a connection hands it back with the transaction still open on it', async () => {
      const label = `yjsstore_${RUN}_plain`
      const plain = shortLimitPool(label)
      try {
        const error = await transactionPastTheLimit(plain)
        expect(isClientQueryLimitError(error)).toBe(true)
        // Right after it was handed back the connection is still in the pool, and the database is
        // still inside the transaction on it.
        expect(plain.totalCount).toBe(1)
        const sessions = await sessionsOf(label)
        expect(sessions).toHaveLength(1)
        expect(sessions[0].open).toBe(true)
      } finally {
        await plain.end()
      }
    })
  })
})
