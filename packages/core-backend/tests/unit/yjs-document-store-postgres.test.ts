/**
 * The PostgreSQL document store against a scripted driver: which statements it issues, in which
 * order, with which values, and what it makes of each answer.
 *
 * No database runs here. The driver records every statement and answers the way node-postgres does
 * (64-bit integers as strings, bytes as Buffers). What PostgreSQL does with the statements is proved
 * by tests/integration/yjs-document-store.db.test.ts, which runs the shared cases on a real database.
 */
import { describe, expect, it } from 'vitest'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { PostgresYjsDocumentStore, type YjsDocumentLease } from '../../src/collab/yjs-document-store'
import { fieldsOf, seedOf } from '../helpers/yjs-document-store-contract'

type Row = Record<string, unknown>
type Answer = Row[] | Error | { affected: number }
type Script = Array<[RegExp, Answer | ((parameters: readonly unknown[]) => Answer)]>
type Recorded = { sql: string; parameters: readonly unknown[] }

function scripted(script: Script) {
  const log: Array<Recorded | string> = []
  class Connection implements DatabaseConnection {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const text = compiled.sql.replace(/\s+/g, ' ').trim()
      log.push({ sql: text, parameters: compiled.parameters })
      const match = script.find(([pattern]) => pattern.test(text))
      const answer = match ? (typeof match[1] === 'function' ? match[1](compiled.parameters) : match[1]) : []
      if (answer instanceof Error) throw answer
      if (Array.isArray(answer)) return { rows: answer as R[] }
      return { rows: [], numAffectedRows: BigInt(answer.affected) }
    }
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('no stream')
    }
  }
  class ScriptedDriver implements Driver {
    async init(): Promise<void> {}
    async acquireConnection(): Promise<DatabaseConnection> {
      return new Connection()
    }
    async beginTransaction(): Promise<void> {
      log.push('BEGIN')
    }
    async commitTransaction(): Promise<void> {
      log.push('COMMIT')
    }
    async rollbackTransaction(): Promise<void> {
      log.push('ROLLBACK')
    }
    async releaseConnection(): Promise<void> {}
    async destroy(): Promise<void> {}
  }
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new ScriptedDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  let generation = 0
  let claims = 0
  const store = new PostgresYjsDocumentStore(db, { newEpoch: () => `new-${++generation}`, newClaim: () => `claim-${++claims}` })
  const statements = () => log.map((entry) => (typeof entry === 'string' ? entry : entry.sql))
  const issued = (pattern: RegExp) => log.filter((entry): entry is Recorded => typeof entry !== 'string' && pattern.test(entry.sql))
  return { store, db, log, statements, issued }
}

const R = 'rec-1'
const ME = 'instance-me'
const LEASE: YjsDocumentLease = { recordId: R, epoch: 'e1', owner: ME, claim: 'c1', incarnation: null }
const plain = { encodeSeed: seedOf, mustRebuild: false }

const READY = /^SELECT 1 AS ok FROM yjs_instance_heartbeats WHERE instance_id = \$1 AND beat_at > clock_timestamp\(\) - make_interval\(secs => \$2\)$/
const TAKE_OVER = /^UPDATE meta_record_yjs_control c SET epoch = \$1, owner_instance = \$2, claim_token = \$3 WHERE c\.record_id = \$4 AND c\.epoch = \$5 AND c\.owner_instance = \$6 AND NOT EXISTS \( SELECT 1 FROM yjs_instance_heartbeats h WHERE h\.instance_id = c\.owner_instance AND h\.beat_at > clock_timestamp\(\) - make_interval\(secs => \$7\) \) RETURNING c\.record_id$/
const CARRY_SNAPSHOT = /^UPDATE meta_record_yjs_states SET epoch = \$1 WHERE record_id = \$2 AND epoch = \$3 AND seq <= \$4$/
const CARRY_UPDATES = /^UPDATE meta_record_yjs_updates SET epoch = \$1 WHERE record_id = \$2 AND epoch = \$3 AND seq <= \$4$/
const ENSURE = /^INSERT INTO meta_record_yjs_control \(record_id, epoch\)/
const LOCK = /FROM meta_record_yjs_control WHERE record_id = \$1 FOR UPDATE$/
const RECORD = /^SELECT data, version, locked, locked_by, created_by, yjs_incarnation FROM meta_records WHERE id = \$1$/
const SNAPSHOT = /^SELECT doc_state FROM meta_record_yjs_states/
const UPDATES = /^SELECT update_data FROM meta_record_yjs_updates/
const CLAIM = /^UPDATE meta_record_yjs_control SET owner_instance = \$1, claim_token = \$2 WHERE record_id = \$3 AND epoch = \$4 AND owner_instance IS NULL RETURNING record_id$/
const REBUILD = /^UPDATE meta_record_yjs_control SET epoch = \$1, written_seq = \$2, confirmed_seq = \$3, base_version = \$4, owner_instance = \$5, claim_token = \$6, record_binding = \$7 WHERE record_id = \$8 AND epoch = \$9 RETURNING record_id$/
const WRITE_SNAPSHOT = /^INSERT INTO meta_record_yjs_states \(record_id, doc_state, state_vector, epoch, seq, updated_at\) VALUES \(\$1, \$2, \$3, \$4, \$5, now\(\)\) ON CONFLICT \(record_id\) DO UPDATE SET doc_state = EXCLUDED\.doc_state, state_vector = EXCLUDED\.state_vector, epoch = EXCLUDED\.epoch, seq = EXCLUDED\.seq, updated_at = EXCLUDED\.updated_at$/
const DROP_OTHER_UPDATES = /^DELETE FROM meta_record_yjs_updates WHERE record_id = \$1 AND epoch IS DISTINCT FROM \$2$/
const TIMEOUTS = /^SELECT set_config\('lock_timeout', \$1, true\), set_config\('statement_timeout', \$2, true\)$/

const CONTROL_LOCK = 'SELECT 1 FROM meta_record_yjs_control WHERE record_id = $1 AND epoch = $2 AND owner_instance = $3 AND claim_token = $4 AND record_binding = $5 FOR UPDATE'
const TARGET_LOCK = 'SELECT 1 FROM meta_records WHERE id = $1 AND yjs_incarnation IS NOT DISTINCT FROM $2::uuid FOR KEY SHARE'
const OPEN_TARGET = 'SELECT version FROM meta_records WHERE id = $1 AND yjs_incarnation IS NOT DISTINCT FROM $2::uuid FOR KEY SHARE'
const heldContent: Script = [
  [/^SELECT 1 FROM meta_record_yjs_control /, [{ ok: 1 }]],
  [/^SELECT 1 FROM meta_records /, [{ ok: 1 }]],
]

type Stored = {
  control: Row
  record?: Row | null
  snapshot?: Row | null
  updates?: Row[]
  /** False: the caller has no fresh heartbeat row. */
  ready?: boolean
  /** True: the holder the control row names is not alive, so the takeover statement changes the row. */
  holderGone?: boolean
}

function openScript(stored: Stored, extra: Script = []): Script {
  const record = stored.record === undefined ? { data: { f1: 'one' }, version: 8 } : stored.record
  const snapshot = stored.snapshot === undefined ? { doc_state: Buffer.from(seedOf({ f1: 'stored' }).state) } : stored.snapshot
  return [
    ...extra,
    [READY, stored.ready === false ? [] : [{ ok: 1 }]],
    [TAKE_OVER, stored.holderGone ? [{ record_id: R }] : []],
    [LOCK, [{ record_binding: 'legacy', ...stored.control }]],
    [RECORD, record ? [{ yjs_incarnation: null, ...record }] : []],
    [/^SELECT version FROM meta_records WHERE id = /, record ? [{ version: record.version }] : []],
    [SNAPSHOT, snapshot ? [snapshot] : []],
    [UPDATES, stored.updates ?? []],
    [CLAIM, [{ record_id: R }]],
    [REBUILD, [{ record_id: R }]],
  ]
}

const cleanUnheld = { epoch: 'e1', written_seq: '4', confirmed_seq: '4', base_version: '8', owner_instance: null, claim_token: null }

describe('open', () => {
  it('takes the control row exclusively before it reads anything else, in one bounded transaction', async () => {
    const { store, statements, issued } = scripted(openScript({ control: cleanUnheld }))
    await store.open(R, ME, plain)
    const order = statements()
    expect(order[0]).toBe('BEGIN')
    expect(order[1]).toMatch(TIMEOUTS)
    // Heartbeat before claim: the first thing read is the caller's own heartbeat.
    expect(order[2]).toMatch(READY)
    expect(order[3]).toMatch(ENSURE)
    expect(order[3]).toMatch(/ON CONFLICT \(record_id\) DO NOTHING$/)
    expect(order[4]).toMatch(LOCK)
    expect(order[5]).toMatch(RECORD)
    expect(order[6]).toMatch(SNAPSHOT)
    expect(order[7]).toMatch(UPDATES)
    expect(order[order.length - 1]).toBe('COMMIT')
    expect(issued(TIMEOUTS)[0].parameters).toEqual(['5000ms', '15000ms'])
    // No shared row lock anywhere, and the record table is read without a lock.
    for (const text of order) expect(text).not.toMatch(/FOR (KEY )?SHARE|FOR NO KEY UPDATE/)
    expect(order.filter((text) => /FOR UPDATE/.test(text))).toHaveLength(1)
  })

  it('reads only rows of the current generation', async () => {
    const { store, issued } = scripted(openScript({ control: cleanUnheld }))
    await store.open(R, ME, plain)
    expect(issued(SNAPSHOT)[0].sql).toBe('SELECT doc_state FROM meta_record_yjs_states WHERE record_id = $1 AND epoch = $2')
    expect(issued(SNAPSHOT)[0].parameters).toEqual([R, 'e1'])
    expect(issued(UPDATES)[0].sql).toBe('SELECT update_data FROM meta_record_yjs_updates WHERE record_id = $1 AND epoch = $2 ORDER BY seq ASC, id ASC')
    expect(issued(UPDATES)[0].parameters).toEqual([R, 'e1'])
  })

  it('a document held by another instance that is alive: the one statement that would take it changes nothing, and nothing else is read or written', async () => {
    const { store, statements, issued } = scripted(openScript({ control: { ...cleanUnheld, owner_instance: 'instance-other', claim_token: 'claim-of-the-other' } }))
    expect(await store.open(R, ME, plain)).toEqual({ kind: 'held-elsewhere' })
    expect(await store.open(R, ME, { encodeSeed: seedOf, mustRebuild: true })).toEqual({ kind: 'held-elsewhere' })
    const order = statements()
    expect(order).toHaveLength(14)
    expect(order.slice(0, 7).map((text) => text.slice(0, 6))).toEqual(['BEGIN', 'SELECT', 'SELECT', 'INSERT', 'SELECT', 'UPDATE', 'COMMIT'])
    expect(order[5]).toMatch(TAKE_OVER)
    expect(order.some((text) => /meta_records|meta_record_yjs_states|meta_record_yjs_updates|^DELETE/.test(text))).toBe(false)
    // Whether the holder is alive is decided inside the statement that takes the document: for the
    // generation and the holder seen under the lock, against the heartbeat table and the database clock.
    expect(issued(TAKE_OVER)[0].parameters).toEqual(['new-2', ME, 'claim-1', R, 'e1', 'instance-other', 10])
    expect(order.filter((text) => /yjs_instance_heartbeats/.test(text) && !READY.test(text) && !TAKE_OVER.test(text))).toEqual([])
  })

  it.each([
    ['first seed', { control: cleanUnheld, snapshot: null }],
    ['forced rebuild', { control: cleanUnheld }],
    ['stale holder takeover', { control: { ...cleanUnheld, owner_instance: 'other', claim_token: 'old' }, holderGone: true }],
  ] as const)('%s waits for the bound record before writing either content table and rolls back on 55P03', async (kind, stored) => {
    const timeout = Object.assign(new Error('lock timeout'), { code: '55P03' })
    const { store, statements, issued } = scripted(openScript(stored, [[/^SELECT version FROM meta_records/, timeout]]))
    await expect(store.open(R, ME, { ...plain, mustRebuild: kind === 'forced rebuild' })).rejects.toMatchObject({ code: '55P03' })
    const trace = statements()
    expect(trace.indexOf(OPEN_TARGET)).toBeGreaterThan(trace.findIndex(text => LOCK.test(text)))
    expect(issued(/^SELECT version FROM meta_records/)[0].parameters).toEqual([R, null])
    expect(trace.slice(-2)).toEqual([OPEN_TARGET, 'ROLLBACK'])
    expect(trace.filter(text => /^(INSERT INTO|DELETE FROM|UPDATE) meta_record_yjs_(states|updates)/.test(text))).toEqual([])
  })

  it('rolls back before seeding if the record version changes before its key-share lock is acquired', async () => {
    const { store, statements } = scripted(openScript({ control: cleanUnheld, snapshot: null }, [
      [/^SELECT version FROM meta_records WHERE id = /, [{ version: 9 }]],
    ]))
    await expect(store.open(R, ME, plain)).rejects.toThrow('record changed while opening document')
    const trace = statements()
    expect(trace.indexOf(OPEN_TARGET)).toBeGreaterThan(trace.findIndex(sql => RECORD.test(sql)))
    expect(trace.slice(-2)).toEqual([OPEN_TARGET, 'ROLLBACK'])
    expect(trace.filter(sql => REBUILD.test(sql) || WRITE_SNAPSHOT.test(sql) || DROP_OTHER_UPDATES.test(sql))).toEqual([])
  })

  it('an instance without a fresh heartbeat claims nothing: the open ends after reading its own heartbeat', async () => {
    const { store, statements, issued } = scripted(openScript({ control: cleanUnheld, ready: false }))
    expect(await store.open(R, ME, plain)).toEqual({ kind: 'not-ready' })
    expect(statements().map((text) => text.slice(0, 6))).toEqual(['BEGIN', 'SELECT', 'SELECT', 'COMMIT'])
    expect(issued(READY)[0].parameters).toEqual([ME, 10])
  })

  it('an unknown stored identity cannot displace a live owner even with a stale replacement hint', async () => {
    const control = { ...cleanUnheld, record_binding: null, owner_instance: 'other', claim_token: 'held' }
    const { store, issued, statements } = scripted(openScript({ control }))
    expect(await store.open(R, ME, { ...plain, replacedEpoch: control.epoch })).toEqual({ kind: 'held-elsewhere' })
    expect(issued(TAKE_OVER)).toHaveLength(1)
    expect(issued(RECORD)).toHaveLength(0)
    expect(statements().at(-1)).toBe('COMMIT')
  })

  it('a holder that is gone, everything confirmed: taken over under a new generation, stored rows carried over up to the confirmed number', async () => {
    const later = seedOf({ f2: 'update' })
    const { store, statements, issued } = scripted(openScript({
      control: { ...cleanUnheld, owner_instance: 'instance-gone', claim_token: 'claim-of-the-gone' },
      updates: [{ update_data: Buffer.from(later.state) }],
      holderGone: true,
    }))
    const outcome = await store.open(R, ME, plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    expect(outcome).toMatchObject({ lease: { recordId: R, epoch: 'new-2', owner: ME, claim: 'claim-1' }, baseVersion: 8, writtenSeq: 4, rebuilt: false })
    expect(fieldsOf(outcome.state)).toEqual({ f1: 'stored', f2: 'update' })
    expect(issued(CARRY_SNAPSHOT)[0].parameters).toEqual(['new-2', R, 'e1', 4])
    expect(issued(CARRY_UPDATES)[0].parameters).toEqual(['new-2', R, 'e1', 4])
    // The content was read under the generation seen under the lock, not under the new one.
    expect(issued(SNAPSHOT)[0].parameters).toEqual([R, 'e1'])
    expect(issued(CLAIM)).toEqual([])
    expect(issued(REBUILD)).toEqual([])
    const order = statements()
    const at = (pattern: RegExp) => order.findIndex((text) => pattern.test(text))
    expect(at(LOCK)).toBeLessThan(at(TAKE_OVER))
    expect(at(TAKE_OVER)).toBeLessThan(at(RECORD))
    expect(order[order.length - 1]).toBe('COMMIT')
  })

  it.each<[string, Stored, boolean]>([
    ['unconfirmed content', { control: { ...cleanUnheld, confirmed_seq: '3', owner_instance: 'instance-gone', claim_token: 'c' }, holderGone: true }, false],
    ['a record that moved on', { control: { ...cleanUnheld, owner_instance: 'instance-gone', claim_token: 'c' }, record: { data: { f1: 'one' }, version: 9 }, holderGone: true }, false],
    ['a caller that says the generation must not be loaded', { control: { ...cleanUnheld, owner_instance: 'instance-gone', claim_token: 'c' }, holderGone: true }, true],
  ])('a holder that is gone, with %s: built from the record under the generation the takeover made', async (_label, stored, mustRebuild) => {
    const { store, issued } = scripted(openScript(stored))
    const outcome = await store.open(R, ME, { encodeSeed: seedOf, mustRebuild })
    if (outcome.kind !== 'opened') throw new Error('not opened')
    const version = Number((stored.record ?? { version: 8 }).version)
    expect(outcome).toMatchObject({ lease: { epoch: 'new-2', owner: ME, claim: 'claim-1' }, writtenSeq: 1, rebuilt: true })
    // No third generation: the rebuild writes under the one the takeover made, and finds the row by it.
    expect(issued(REBUILD)[0].parameters).toEqual(['new-2', 1, 1, version, ME, 'claim-1', 'legacy', R, 'new-2'])
    expect(issued(DROP_OTHER_UPDATES)[0].parameters).toEqual([R, 'new-2'])
    expect(issued(CARRY_SNAPSHOT)).toEqual([])
    expect(issued(CARRY_UPDATES)).toEqual([])
  })

  it('a clean generation nobody holds on the version the record has: claimed under the same generation and loaded', async () => {
    const snapshotDoc = seedOf({ f1: 'stored' })
    const later = seedOf({ f2: 'update' })
    const { store, statements, issued } = scripted(openScript({
      control: cleanUnheld,
      snapshot: { doc_state: Buffer.from(snapshotDoc.state) },
      updates: [{ update_data: Buffer.from(later.state) }],
    }))
    const outcome = await store.open(R, ME, plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    expect(outcome).toMatchObject({ lease: { recordId: R, epoch: 'e1', owner: ME, claim: 'claim-1' }, baseVersion: 8, writtenSeq: 4, rebuilt: false })
    // A record row that names no lock is not locked and has no creator.
    expect(outcome).toMatchObject({ lock: { locked: false, lockedBy: null, createdBy: null } })
    const locked = scripted(openScript({ control: cleanUnheld, record: { data: { f1: 'one' }, version: 8, locked: true, locked_by: 'user-who-locked', created_by: 'user-who-created' } }, [[CLAIM, [{ record_id: R }]]]))
    await expect(locked.store.open(R, ME, plain)).resolves.toMatchObject({ lock: { locked: true, lockedBy: 'user-who-locked', createdBy: 'user-who-created' } })
    expect(typeof outcome.writtenSeq).toBe('number')
    expect(fieldsOf(outcome.state)).toEqual({ f1: 'stored', f2: 'update' })
    expect(issued(CLAIM)[0].parameters).toEqual([ME, 'claim-1', R, 'e1'])
    expect(issued(REBUILD)).toEqual([])
    expect(issued(WRITE_SNAPSHOT)).toEqual([])
    expect(statements().some((text) => /^DELETE/.test(text))).toBe(false)
  })

  it.each<[string, Stored, boolean, { epoch: string; seq: number }]>([
    ['unconfirmed content nobody holds', { control: { ...cleanUnheld, confirmed_seq: '3' } }, false, { epoch: 'new-2', seq: 1 }],
    ['a generation with nothing stored under it', { control: { ...cleanUnheld, written_seq: '0', confirmed_seq: '0', base_version: null }, snapshot: null }, false, { epoch: 'e1', seq: 1 }],
    ['an empty generation that had writes before', { control: cleanUnheld, snapshot: null }, false, { epoch: 'e1', seq: 5 }],
    ['a document recorded as held by the caller', { control: { ...cleanUnheld, owner_instance: ME, claim_token: 'claim-of-the-lost-document' } }, false, { epoch: 'new-2', seq: 1 }],
    ['a caller that says the generation must not be loaded', { control: cleanUnheld }, true, { epoch: 'new-2', seq: 1 }],
    ['an empty generation and a caller that says it must not be loaded', { control: cleanUnheld, snapshot: null }, true, { epoch: 'new-2', seq: 1 }],
    ['a record version ahead of the one the generation stands on', { control: cleanUnheld, record: { data: { f1: 'one' }, version: 9 } }, false, { epoch: 'new-2', seq: 1 }],
    ['a record version behind the one the generation stands on', { control: cleanUnheld, record: { data: { f1: 'one' }, version: '7' } }, false, { epoch: 'new-2', seq: 1 }],
    ['no recorded version to stand on', { control: { ...cleanUnheld, base_version: null } }, false, { epoch: 'new-2', seq: 1 }],
    ['updates without the state they were written on', { control: cleanUnheld, snapshot: null, updates: [{ update_data: Buffer.from(seedOf({ f9: 'x' }).state) }] }, false, { epoch: 'new-2', seq: 1 }],
  ])('%s: built from the record', async (_label, stored, mustRebuild, expected) => {
    const { store, statements, issued } = scripted(openScript(stored))
    const outcome = await store.open(R, ME, { encodeSeed: seedOf, mustRebuild })
    if (outcome.kind !== 'opened') throw new Error('not opened')
    const version = Number((stored.record ?? { version: 8 }).version)
    expect(outcome).toMatchObject({ lease: { recordId: R, epoch: expected.epoch, owner: ME, claim: 'claim-1' }, baseVersion: version, writtenSeq: expected.seq, rebuilt: true })
    expect(fieldsOf(outcome.state)).toEqual({ f1: 'one' })
    // The control row moves on the generation that was seen under the lock; the first state is confirmed.
    expect(issued(REBUILD)[0].parameters).toEqual([expected.epoch, expected.seq, expected.seq, version, ME, 'claim-1', 'legacy', R, 'e1'])
    const written = issued(WRITE_SNAPSHOT)[0]
    expect(written.parameters[0]).toBe(R)
    expect(fieldsOf(new Uint8Array(written.parameters[1] as Buffer))).toEqual({ f1: 'one' })
    expect(written.parameters.slice(3)).toEqual([expected.epoch, expected.seq])
    expect(issued(DROP_OTHER_UPDATES)[0].parameters).toEqual([R, expected.epoch])
    expect(issued(CLAIM)).toEqual([])
    // Control row first, then the snapshot, then the updates of other generations.
    const order = statements()
    const at = (pattern: RegExp) => order.findIndex((text) => pattern.test(text))
    expect(at(REBUILD)).toBeLessThan(at(WRITE_SNAPSHOT))
    expect(at(WRITE_SNAPSHOT)).toBeLessThan(at(DROP_OTHER_UPDATES))
    expect(order[order.length - 1]).toBe('COMMIT')
  })

  it('a record that does not exist: its control row and content are removed, nothing is built', async () => {
    const { store, statements } = scripted(openScript({ control: cleanUnheld, record: null }))
    expect(await store.open(R, ME, plain)).toEqual({ kind: 'record-missing' })
    expect(statements().slice(6)).toEqual([
      'DELETE FROM meta_record_yjs_control WHERE record_id = $1',
      'DELETE FROM meta_record_yjs_states WHERE record_id = $1',
      'DELETE FROM meta_record_yjs_updates WHERE record_id = $1',
      'COMMIT',
    ])
  })

  it('record data that is not an object gives an empty first state', async () => {
    const { store } = scripted(openScript({ control: { ...cleanUnheld, confirmed_seq: '3' }, record: { data: [1, 2], version: 2 } }))
    const outcome = await store.open(R, ME, plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    expect(fieldsOf(outcome.state)).toEqual({})
  })

  it.each<[string, RegExp]>([
    ['the record read', RECORD],
    ['the snapshot read', SNAPSHOT],
    ['the claim', CLAIM],
  ])('an error from %s rolls the transaction back and reaches the caller', async (_label, failing) => {
    const { store, statements } = scripted(openScript({ control: cleanUnheld }, [[failing, new Error('connection lost')]]))
    await expect(store.open(R, ME, plain)).rejects.toThrow('connection lost')
    const order = statements()
    expect(order[order.length - 1]).toBe('ROLLBACK')
    expect(order).not.toContain('COMMIT')
  })

  it.each<[string, RegExp, Stored]>([
    ['the claim', CLAIM, { control: cleanUnheld }],
    ['the rebuild', REBUILD, { control: { ...cleanUnheld, confirmed_seq: '3' } }],
  ])('%s that changes no row is an error, not an opened document', async (_label, pattern, stored) => {
    const { store, statements } = scripted(openScript(stored, [[pattern, []]]))
    await expect(store.open(R, ME, plain)).rejects.toThrow('control row changed under its own lock')
    expect(statements()[statements().length - 1]).toBe('ROLLBACK')
  })

  it('makes a new claim at every open that hands out a document, and none when the document is held elsewhere', async () => {
    const held = scripted(openScript({ control: { ...cleanUnheld, owner_instance: 'instance-other', claim_token: 'claim-of-the-other' } }))
    await held.store.open(R, ME, plain)
    const { store } = scripted(openScript({ control: cleanUnheld }))
    const first = await store.open(R, ME, plain)
    const second = await store.open(R, ME, plain)
    if (first.kind !== 'opened' || second.kind !== 'opened') throw new Error('not opened')
    expect([first.lease.claim, second.lease.claim]).toEqual(['claim-1', 'claim-2'])
  })

  it('uses the bounds it was given', async () => {
    const { db, issued } = scripted(openScript({ control: cleanUnheld }))
    const store = new PostgresYjsDocumentStore(db, { lockTimeoutMs: 250, statementTimeoutMs: 900 })
    await store.open(R, ME, plain)
    expect(issued(TIMEOUTS)[0].parameters).toEqual(['250ms', '900ms'])
  })
})

describe('the limits of the session', () => {
  it.each<[string, { lockTimeoutMs?: number; statementTimeoutMs?: number }, { statementTimeoutMs: number; lockTimeoutMs: number }, string[]]>([
    ['tighter than the bounds of a transaction: the transaction takes the session limits', {}, { statementTimeoutMs: 8000, lockTimeoutMs: 3000 }, ['3000ms', '8000ms']],
    ['looser than the bounds of a transaction: the transaction keeps its own', {}, { statementTimeoutMs: 60000, lockTimeoutMs: 30000 }, ['5000ms', '15000ms']],
    ['one tighter, one looser', { lockTimeoutMs: 4000, statementTimeoutMs: 9000 }, { statementTimeoutMs: 20000, lockTimeoutMs: 1000 }, ['1000ms', '9000ms']],
  ])('%s', async (_label, own, sessionLimits, expected) => {
    const { db, issued } = scripted(openScript({ control: cleanUnheld }))
    const store = new PostgresYjsDocumentStore(db, { ...own, sessionLimits })
    await store.open(R, ME, plain)
    await store.release(LEASE, { ...seedOf({}), quietSeq: 3 })
    await store.sweep()
    // Open, release and the three statements of the sweep: none sets a bound above the session limit.
    const bounds = issued(TIMEOUTS).map((entry) => entry.parameters)
    expect(bounds).toHaveLength(5)
    for (const one of bounds) expect(one).toEqual(expected)
  })

  it('the heartbeat is written on its own connection and nothing else is', async () => {
    const main = scripted(openScript({ control: cleanUnheld }))
    const own = scripted([])
    const store = new PostgresYjsDocumentStore(main.db, { heartbeatDb: own.db })
    await store.beat(ME)
    await store.removeDeadHeartbeats(ME)
    await store.open(R, ME, plain)
    await store.inspect([R])
    expect(own.statements()).toHaveLength(1)
    expect(own.statements()[0]).toMatch(/^INSERT INTO yjs_instance_heartbeats/)
    expect(main.statements().some((text) => /^INSERT INTO yjs_instance_heartbeats/.test(text))).toBe(false)
  })
})

describe('heartbeats', () => {
  it('a heartbeat is one statement that takes its time from the database clock, on insert and on update', async () => {
    const { store, log } = scripted([])
    await store.beat(ME)
    expect(log).toHaveLength(1)
    const only = log[0] as Recorded
    expect(only.sql).toBe('INSERT INTO yjs_instance_heartbeats (instance_id, beat_at) VALUES ($1, clock_timestamp()) ON CONFLICT (instance_id) DO UPDATE SET beat_at = clock_timestamp()')
    expect(only.parameters).toEqual([ME])
  })

  it('the heartbeat of an instance that stops is removed by one statement that names that instance alone, on the connection of the heartbeat', async () => {
    const main = scripted([])
    const own = scripted([])
    const store = new PostgresYjsDocumentStore(main.db, { heartbeatDb: own.db })
    await store.endHeartbeat(ME)
    expect(main.statements()).toEqual([])
    expect(own.log).toHaveLength(1)
    const only = own.log[0] as Recorded
    expect(only.sql).toBe('DELETE FROM yjs_instance_heartbeats WHERE instance_id = $1')
    expect(only.parameters).toEqual([ME])
  })

  it('rows of other instances are removed only when long stale and holding nothing; the caller is never removed', async () => {
    const { store, log } = scripted([[/^DELETE FROM yjs_instance_heartbeats/, { affected: 2 }]])
    expect(await store.removeDeadHeartbeats(ME)).toBe(2)
    const only = log[0] as Recorded
    expect(only.sql).toBe('DELETE FROM yjs_instance_heartbeats h WHERE h.instance_id <> $1 AND h.beat_at < clock_timestamp() - make_interval(secs => $2) AND NOT EXISTS (SELECT 1 FROM meta_record_yjs_control c WHERE c.owner_instance = h.instance_id)')
    expect(only.parameters).toEqual([ME, 100])
  })

  it('no statement of the store sends a time of the application: every comparison of heartbeats uses the database clock', async () => {
    const { store, log } = scripted(openScript({ control: { ...cleanUnheld, owner_instance: 'instance-gone', claim_token: 'c' }, holderGone: true }))
    await store.beat(ME)
    await store.removeDeadHeartbeats(ME)
    await store.open(R, ME, plain)
    const recorded = log.filter((entry): entry is Recorded => typeof entry !== 'string')
    for (const entry of recorded.filter((one) => /yjs_instance_heartbeats/.test(one.sql))) {
      expect(entry.sql).toMatch(/clock_timestamp\(\)/)
      expect(entry.sql).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP/i)
      for (const parameter of entry.parameters) expect(parameter instanceof Date).toBe(false)
    }
  })

  it('what a holder reads back: one statement for all records, with 64-bit versions as numbers', async () => {
    const { store, log } = scripted([[/FROM unnest/, [
      { record_id: 'a', epoch: 'e1', owner_instance: ME, claim_token: 'c1', version: '12', yjs_incarnation: 'bound-a', binding_changed: true },
      { record_id: 'b', epoch: null, owner_instance: null, claim_token: null, version: null, yjs_incarnation: null, binding_changed: false },
    ]]])
    const facts = await store.inspect(['a', 'b'])
    expect(facts.get('a')).toEqual({ epoch: 'e1', owner: ME, claim: 'c1', recordVersion: 12, incarnation: 'bound-a', bindingChanged: true })
    expect(facts.get('b')).toEqual({ epoch: null, owner: null, claim: null, recordVersion: null, incarnation: null, bindingChanged: false })
    expect((log[0] as Recorded).sql).toBe('SELECT t.record_id, c.epoch, c.owner_instance, c.claim_token, r.version, r.yjs_incarnation, r.id IS NOT NULL AND c.record_binding IS NOT NULL AND c.record_binding IS DISTINCT FROM COALESCE(r.yjs_incarnation::text, \'legacy\') AS binding_changed FROM unnest($1::text[]) AS t(record_id) LEFT JOIN meta_record_yjs_control c ON c.record_id = t.record_id LEFT JOIN meta_records r ON r.id = t.record_id')
    expect((log[0] as Recorded).parameters).toEqual([['a', 'b']])
    expect((await store.inspect([])).size).toBe(0)
    expect(log).toHaveLength(1)
  })
})

describe('storing an update', () => {
  const APPEND = 'WITH bumped AS ( UPDATE meta_record_yjs_control SET written_seq = written_seq + 1 WHERE record_id = $1 AND epoch = $2 AND owner_instance = $3 AND claim_token = $4 RETURNING written_seq ) INSERT INTO meta_record_yjs_updates (record_id, update_data, epoch, seq) SELECT $5, $6, $7, written_seq FROM bumped RETURNING seq'

  it('stores the number and bytes together after the control and physical record locks', async () => {
    const { store, log } = scripted([...heldContent, [/^WITH bumped/, [{ seq: '5' }]]])
    const update = new Uint8Array([1, 2, 3])
    expect(await store.appendUpdate(LEASE, update)).toBe(5)
    expect(log.map(entry => typeof entry === 'string' ? entry : entry.sql)).toEqual([
      'BEGIN', expect.stringMatching(TIMEOUTS), CONTROL_LOCK, TARGET_LOCK, APPEND, 'COMMIT',
    ])
    expect((log[2] as Recorded).parameters).toEqual([R, 'e1', ME, 'c1', 'legacy'])
    expect((log[3] as Recorded).parameters).toEqual([R, null])
    const only = log[4] as Recorded
    expect(only.sql).toBe(APPEND)
    expect(only.parameters.slice(0, 5)).toEqual([R, 'e1', ME, 'c1', R])
    expect([...(only.parameters[5] as Buffer)]).toEqual([1, 2, 3])
    expect(only.parameters[6]).toBe('e1')
  })

  it('no row back means the lease is no longer current', async () => {
    const { store } = scripted([...heldContent, [/^WITH bumped/, []]])
    expect(await store.appendUpdate(LEASE, new Uint8Array([1]))).toBeNull()
  })

  it('an error reaches the caller', async () => {
    const { store } = scripted([...heldContent, [/^WITH bumped/, new Error('statement timeout')]])
    await expect(store.appendUpdate(LEASE, new Uint8Array([1]))).rejects.toThrow('statement timeout')
  })

  it('stores the bytes of a view, not of the buffer under it', async () => {
    const { store, log } = scripted([...heldContent, [/^WITH bumped/, [{ seq: 2 }]]])
    const backing = new Uint8Array([9, 9, 1, 2, 9])
    await store.appendUpdate(LEASE, backing.subarray(2, 4))
    expect([...((log[4] as Recorded).parameters[5] as Buffer)]).toEqual([1, 2])
  })
})

describe('confirming', () => {
  const CONFIRM = 'UPDATE meta_record_yjs_control SET confirmed_seq = GREATEST(confirmed_seq, $1::bigint), base_version = COALESCE($2::bigint, base_version) WHERE record_id = $3 AND epoch = $4 AND owner_instance = $5 AND claim_token = $6 RETURNING record_id'

  it('names the number in a parameter and never reads the written number', async () => {
    const { store, log } = scripted([[/^UPDATE meta_record_yjs_control SET confirmed_seq/, [{ record_id: R }]]])
    expect(await store.confirm(LEASE, 6, 12)).toBe(true)
    expect(log).toHaveLength(1)
    const only = log[0] as Recorded
    expect(only.sql).toBe(CONFIRM)
    expect(only.sql).not.toMatch(/written_seq/)
    expect(only.parameters).toEqual([6, 12, R, 'e1', ME, 'c1'])
  })

  it('passes no version when none is given', async () => {
    const { store, log } = scripted([[/SET confirmed_seq/, [{ record_id: R }]]])
    await store.confirm(LEASE, 6, null)
    expect((log[0] as Recorded).parameters).toEqual([6, null, R, 'e1', ME, 'c1'])
  })

  it('no row back means the lease is no longer current; an error reaches the caller', async () => {
    const stale = scripted([[/SET confirmed_seq/, []]])
    expect(await stale.store.confirm(LEASE, 6, null)).toBe(false)
    const failing = scripted([[/SET confirmed_seq/, new Error('check violated')]])
    await expect(failing.store.confirm(LEASE, 6, null)).rejects.toThrow('check violated')
  })
})

describe('releasing', () => {
  const BUMP = /^UPDATE meta_record_yjs_control SET written_seq = written_seq \+ 1 WHERE record_id = \$1 AND epoch = \$2 AND owner_instance = \$3 AND claim_token = \$4 RETURNING written_seq$/
  const DROP_COVERED = /^DELETE FROM meta_record_yjs_updates WHERE record_id = \$1 AND epoch = \$2 AND seq <= \$3$/
  const GIVE_UP = /^UPDATE meta_record_yjs_control SET confirmed_seq = \$1, owner_instance = NULL, claim_token = NULL WHERE record_id = \$2 AND epoch = \$3 AND owner_instance = \$4 AND claim_token = \$5 AND written_seq = \$6 RETURNING record_id$/
  const input = () => ({ ...seedOf({ f1: 'final' }), quietSeq: 3 })

  it('snapshot, covered updates, then confirmed and given up in one statement, all in one transaction', async () => {
    const { store, statements, issued } = scripted([...heldContent, [BUMP, [{ written_seq: '4' }]], [GIVE_UP, [{ record_id: R }]]])
    expect(await store.release(LEASE, input())).toBe('released')
    const order = statements()
    expect(order[0]).toBe('BEGIN')
    expect(order[1]).toMatch(TIMEOUTS)
    expect(order.slice(2)).toEqual([
      CONTROL_LOCK, TARGET_LOCK, expect.stringMatching(BUMP), expect.stringMatching(WRITE_SNAPSHOT),
      expect.stringMatching(DROP_COVERED), expect.stringMatching(GIVE_UP), 'COMMIT',
    ])
    expect(issued(BUMP)[0].parameters).toEqual([R, 'e1', ME, 'c1'])
    expect(issued(WRITE_SNAPSHOT)[0].parameters.slice(3)).toEqual(['e1', 4])
    expect(fieldsOf(new Uint8Array(issued(WRITE_SNAPSHOT)[0].parameters[1] as Buffer))).toEqual({ f1: 'final' })
    expect(issued(DROP_COVERED)[0].parameters).toEqual([R, 'e1', 3])
    expect(issued(GIVE_UP)[0].parameters).toEqual([4, R, 'e1', ME, 'c1', 4])
  })

  it('the last statement compares the written number with the judged one plus one, whatever number the snapshot took', async () => {
    // A write was stored after the judgment: the snapshot takes 5, the judged number was 3.
    const { store, statements, issued } = scripted([...heldContent, [BUMP, [{ written_seq: '5' }]], [GIVE_UP, []]])
    expect(await store.release(LEASE, input())).toBe('interleaved')
    expect(issued(GIVE_UP)[0].parameters).toEqual([5, R, 'e1', ME, 'c1', 4])
    expect(issued(DROP_COVERED)[0].parameters).toEqual([R, 'e1', 3])
    const order = statements()
    expect(order[order.length - 1]).toBe('ROLLBACK')
    expect(order).not.toContain('COMMIT')
  })

  it('a lease that is no longer current stores nothing', async () => {
    const { store, statements } = scripted([...heldContent, [BUMP, []]])
    expect(await store.release(LEASE, input())).toBe('stale')
    expect(statements().some((text) => /meta_record_yjs_states|^DELETE|owner_instance = NULL/.test(text))).toBe(false)
  })

  it.each<[string, RegExp]>([
    ['the snapshot write', WRITE_SNAPSHOT],
    ['the removal of covered updates', DROP_COVERED],
    ['the last statement', GIVE_UP],
  ])('an error from %s rolls everything back and reaches the caller', async (_label, failing) => {
    const { store, statements } = scripted([...heldContent, [failing, new Error('lock timeout')], [BUMP, [{ written_seq: '4' }]], [GIVE_UP, [{ record_id: R }]]])
    await expect(store.release(LEASE, input())).rejects.toThrow('lock timeout')
    const order = statements()
    expect(order[order.length - 1]).toBe('ROLLBACK')
    expect(order).not.toContain('COMMIT')
  })
})

describe('retiring a generation', () => {
  const INVALIDATE = 'UPDATE meta_record_yjs_control SET epoch = $1, written_seq = 0, confirmed_seq = 0, base_version = NULL, owner_instance = NULL, claim_token = NULL WHERE record_id = $2 AND epoch = $3 AND owner_instance = $4 AND claim_token = $5 RETURNING record_id'

  it('is one statement: new generation, nothing written, no version, nobody holding it', async () => {
    const { store, log } = scripted([[/SET epoch = \$1, written_seq = 0/, [{ record_id: R }]]])
    expect(await store.invalidate(LEASE)).toBe(true)
    expect(log).toHaveLength(1)
    const only = log[0] as Recorded
    expect(only.sql).toBe(INVALIDATE)
    expect(only.parameters).toEqual(['new-1', R, 'e1', ME, 'c1'])
  })

  it('no row back means the record is not this holder any more; an error reaches the caller', async () => {
    const stale = scripted([[/SET epoch = \$1, written_seq = 0/, []]])
    expect(await stale.store.invalidate(LEASE)).toBe(false)
    const failing = scripted([[/SET epoch = \$1, written_seq = 0/, new Error('connection lost')]])
    await expect(failing.store.invalidate(LEASE)).rejects.toThrow('connection lost')
  })
})

describe('sweeping', () => {
  it('three bounded transactions of one statement each; the counts are added up', async () => {
    const { store, statements, issued } = scripted([
      [/^DELETE FROM meta_record_yjs_updates u/, { affected: 3 }],
      [/^DELETE FROM meta_record_yjs_states s/, { affected: 2 }],
      [/^DELETE FROM meta_record_yjs_control c/, { affected: 1 }],
    ])
    expect(await store.sweep()).toEqual({ contentRows: 5, controlRows: 1 })
    const order = statements()
    expect(order).toHaveLength(12)
    for (const start of [0, 4, 8]) {
      expect(order[start]).toBe('BEGIN')
      expect(order[start + 1]).toMatch(TIMEOUTS)
      expect(order[start + 3]).toBe('COMMIT')
    }
    expect(order[2]).toBe('DELETE FROM meta_record_yjs_updates u WHERE u.created_at < now() - make_interval(secs => $1) AND NOT EXISTS ( SELECT 1 FROM meta_record_yjs_control c WHERE c.record_id = u.record_id AND c.epoch = u.epoch )')
    expect(order[6]).toBe('DELETE FROM meta_record_yjs_states s WHERE s.updated_at < now() - make_interval(secs => $1) AND NOT EXISTS ( SELECT 1 FROM meta_record_yjs_control c WHERE c.record_id = s.record_id AND c.epoch = s.epoch )')
    expect(order[10]).toBe('DELETE FROM meta_record_yjs_control c WHERE c.owner_instance IS NULL AND NOT EXISTS (SELECT 1 FROM meta_records r WHERE r.id = c.record_id)')
    expect(issued(/make_interval/).map((entry) => entry.parameters)).toEqual([[600], [600]])
  })
})

describe('a record as it is now, with what advanced its version', () => {
  const PROBE = /^SELECT to_regclass\('meta_record_version_markers'\) IS NOT NULL AS present$/
  const MOVEMENT = /^SELECT r\.version, r\.data, r\.locked, r\.locked_by, r\.created_by, \(SELECT COALESCE\(json_agg\(json_build_object\('version', v\.version, 'action', v\.action, 'source', v\.source, 'changedFieldIds', v\.changed_field_ids\) ORDER BY v\.version\), '\[\]'::json\) FROM meta_record_revisions v WHERE v\.sheet_id = r\.sheet_id AND v\.record_id = r\.id AND v\.version > \$\d+ AND v\.version <= r\.version\) AS revisions, .* AS markers FROM meta_records r WHERE r\.id = \$\d+ AND r\.yjs_incarnation IS NOT DISTINCT FROM \$\d+::uuid$/
  const row = {
    version: '10',
    data: { f1: 'now' },
    locked: true,
    locked_by: 'user-who-locked',
    created_by: 'user-who-created',
    revisions: [{ version: 8, action: 'update', source: 'automation', changedFieldIds: ['f1'] }],
    markers: [{ version: 9, kind: 'lock' }],
  }

  it('one statement reads the record, its revisions and its markers; it takes no lock and runs in no transaction of its own', async () => {
    const { store, statements, issued } = scripted([[PROBE, [{ present: true }]], [MOVEMENT, [row]]])
    await expect(store.readMovement(R, 7, null)).resolves.toEqual({
      currentVersion: 10,
      currentData: { f1: 'now' },
      lock: { locked: true, lockedBy: 'user-who-locked', createdBy: 'user-who-created' },
      revisions: [{ version: 8, action: 'update', source: 'automation', changedFieldIds: ['f1'] }],
      markers: [{ version: 9, kind: 'lock' }],
    })
    expect(statements().filter((text) => text === 'BEGIN' || text === 'COMMIT')).toEqual([])
    const [read] = issued(MOVEMENT)
    expect(read.sql).toMatch(/FROM meta_record_version_markers m WHERE m\.sheet_id = r\.sheet_id AND m\.record_id = r\.id AND m\.version > \$\d+ AND m\.version <= r\.version\) AS markers/)
    expect(read.sql).not.toMatch(/FOR (UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)/)
    expect(read.parameters).toEqual([7, 7, R, null])
  })

  it('the marker table is not there: it is left out of the statement and there are no markers; once it was seen it is not probed again', async () => {
    let present = false
    const { store, issued } = scripted([[PROBE, () => [{ present }]], [MOVEMENT, [{ ...row, markers: [] }]]])
    await expect(store.readMovement(R, 7, null)).resolves.toMatchObject({ markers: [], revisions: [{ version: 8 }] })
    expect(issued(MOVEMENT)[0].sql).not.toContain('meta_record_version_markers')
    expect(issued(MOVEMENT)[0].sql).toContain("'[]'::json AS markers")
    expect(issued(MOVEMENT)[0].parameters).toEqual([7, R, null])
    expect(issued(PROBE)).toHaveLength(1)
    // Not there is asked again; there is remembered.
    present = true
    await store.readMovement(R, 7, null)
    await store.readMovement(R, 7, null)
    expect(issued(PROBE)).toHaveLength(2)
    expect(issued(MOVEMENT)[2].sql).toContain('meta_record_version_markers')
  })

  it('a record that does not exist has no answer, and an error reaches the caller', async () => {
    await expect(scripted([[PROBE, [{ present: true }]], [MOVEMENT, []]]).store.readMovement(R, 0, null)).resolves.toBeNull()
    await expect(scripted([[PROBE, [{ present: true }]], [MOVEMENT, new Error('connection reset')]]).store.readMovement(R, 0, null)).rejects.toThrow('connection reset')
    await expect(scripted([[PROBE, new Error('connection reset')]]).store.readMovement(R, 0, null)).rejects.toThrow('connection reset')
  })
})

describe('the place of a document, checked on a connection of the caller', () => {
  const HELD = { recordId: R, epoch: 'e1', owner: ME, claim: 'c1' }
  const row = { epoch: 'e1', owner_instance: ME, claim_token: 'c1' }
  function asked(rows: Row[]) {
    const issued: Array<{ sql: string; parameters: unknown[] }> = []
    const query = async (sql: string, parameters?: unknown[]) => {
      issued.push({ sql, parameters: parameters ?? [] })
      return { rows }
    }
    return { issued, query }
  }

  it('is one statement on the connection it is given, which takes the control row of the record shared, and none on a connection of the store', async () => {
    const { store, log } = scripted([])
    const { issued, query } = asked([row])
    expect(await store.lockLease(HELD, query)).toBe(true)
    expect(issued).toEqual([{ sql: 'SELECT epoch, owner_instance, claim_token FROM meta_record_yjs_control WHERE record_id = $1 FOR SHARE', parameters: [R] }])
    expect(log).toEqual([])
  })

  it.each([
    ['another generation', { ...row, epoch: 'e2' }],
    ['another holder', { ...row, owner_instance: 'instance-other' }],
    ['nobody holding it', { ...row, owner_instance: null, claim_token: null }],
    ['another claim of the same holder under the same generation', { ...row, claim_token: 'c2' }],
  ])('the row names %s: the lease is not confirmed', async (_label, found) => {
    const { store } = scripted([])
    expect(await store.lockLease(HELD, asked([found]).query)).toBe(false)
  })

  it('no control row: the lease is not confirmed', async () => {
    const { store } = scripted([])
    expect(await store.lockLease(HELD, asked([]).query)).toBe(false)
  })
})

describe('bound content writes', () => {
  it.each(['append', 'compact'] as const)('%s writes nothing if its binding is absent, changes or cannot be locked', async operation => {
    const lease = { ...LEASE, incarnation: '00000000-0000-4000-8000-000000000001' }
    const write = (store: PostgresYjsDocumentStore, target: YjsDocumentLease) => operation === 'append'
      ? store.appendUpdate(target, new Uint8Array([1])) : store.release(target, { ...seedOf({}), quietSeq: 3 })
    const stale = operation === 'append' ? null : 'stale'
    const missing = scripted([])
    expect(await write(missing.store, { ...lease, incarnation: undefined })).toBe(stale)
    expect(missing.statements()).toEqual(['BEGIN', expect.stringMatching(TIMEOUTS), 'COMMIT'])
    const unheld = scripted([])
    expect(await write(unheld.store, lease)).toBe(stale)
    expect(unheld.statements()).toEqual(['BEGIN', expect.stringMatching(TIMEOUTS), CONTROL_LOCK, 'COMMIT'])
    const changed = scripted([heldContent[0]])
    expect(await write(changed.store, lease)).toBe(stale)
    expect(changed.statements()).toEqual(['BEGIN', expect.stringMatching(TIMEOUTS), CONTROL_LOCK, TARGET_LOCK, 'COMMIT'])
    expect((changed.log[2] as Recorded).parameters).toEqual([R, 'e1', ME, 'c1', lease.incarnation])
    expect((changed.log[3] as Recorded).parameters).toEqual([R, lease.incarnation])
    const timeout = Object.assign(new Error('lock timeout'), { code: '55P03' })
    const blocked = scripted([heldContent[0], [heldContent[1][0], timeout]])
    await expect(write(blocked.store, lease)).rejects.toBe(timeout)
    expect(blocked.statements()).toEqual(['BEGIN', expect.stringMatching(TIMEOUTS), CONTROL_LOCK, TARGET_LOCK, 'ROLLBACK'])
    expect((blocked.log[1] as Recorded).parameters).toEqual(['5000ms', '15000ms'])
  })
})

describe('the store as a whole', () => {
  it('no statement creates or relies on a database function of its own, and only a content-writing open, held append and compaction lock their bound record after their control row', async () => {
    const script = openScript({ control: { ...cleanUnheld, confirmed_seq: '3' } }, [
      [/^UPDATE meta_record_yjs_control SET written_seq = written_seq \+ 1/, [{ written_seq: '4' }]],
      [/owner_instance = NULL, claim_token = NULL WHERE record_id = \$2 AND epoch = \$3 AND owner_instance = \$4 AND claim_token = \$5 AND written_seq/, [{ record_id: R }]],
    ])
    const { store, statements } = scripted([...heldContent, ...script])
    await store.beat(ME)
    await store.removeDeadHeartbeats(ME)
    await store.inspect([R])
    await store.readMovement(R, 0, null)
    const openStart = statements().length
    await store.open(R, ME, plain)
    const appendStart = statements().length
    await store.appendUpdate(LEASE, new Uint8Array([1]))
    await store.confirm(LEASE, 1, null)
    const releaseStart = statements().length
    await store.release(LEASE, { ...seedOf({}), quietSeq: 3 })
    await store.invalidate(LEASE)
    await store.sweep()
    await store.endHeartbeat(ME)
    const all = statements()
    const shared = all.flatMap((text, pos) => /FOR (KEY )?SHARE/i.test(text) ? [pos] : [])
    expect(shared).toEqual([openStart + 8, appendStart + 3, releaseStart + 3])
    expect(all[openStart + 4]).toMatch(LOCK)
    expect(all[openStart + 8]).toBe(OPEN_TARGET)
    expect(all[openStart + 9]).toMatch(REBUILD)
    for (const pos of shared.slice(1)) {
      expect(all.slice(pos - 3, pos + 1)).toEqual(['BEGIN', expect.stringMatching(TIMEOUTS), CONTROL_LOCK, TARGET_LOCK])
    }
    const texts = all.filter((text) => !['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text))
    expect(texts.length).toBeGreaterThan(15)
    for (const text of texts) {
      expect(text).not.toMatch(/LOCK TABLE|CREATE |pg_advisory/i)
      // Every statement that changes the control row of a record names the record and the generation,
      // and every one issued under a lease names the holder and the claim as well.
      if (/^UPDATE meta_record_yjs_control/.test(text)) expect(text).toMatch(/WHERE record_id = \$\d+ AND epoch = \$\d+/)
      if (/^(WITH bumped AS \( )?UPDATE meta_record_yjs_control SET (written_seq = written_seq|confirmed_seq = |epoch = \$1, written_seq = 0)/.test(text)) {
        expect(text).toMatch(/AND owner_instance = \$\d+ AND claim_token = \$\d+/)
      }
    }
  })
})

it('a value-preserving conversion still addresses the released generation after a pure claim', async () => {
  const { matchesYjsNotice } = await import('../../src/collab/yjs-record-incarnation')
  const { store } = scripted(openScript({ control: cleanUnheld, record: { version: 8, data: { f: 'same' } },
    snapshot: { doc_state: Buffer.from(seedOf({ f: 'same' }).state) } }))
  const result = await store.open(R, ME, plain)
  if (result.kind !== 'opened') throw new Error('expected a clean claim')
  expect(fieldsOf(result.state)).toEqual({ f: 'same' })
  expect(result.rebuilt).toBe(false)
  expect(result.lease.epoch).toBe(cleanUnheld.epoch)
  const notice = { recordId: R, incarnation: null, committedVersion: 8, documentEpoch: cleanUnheld.epoch }
  expect(matchesYjsNotice(notice, { ...result.lease, incarnation: null, openedVersion: result.baseVersion })).toBe(true)
})
