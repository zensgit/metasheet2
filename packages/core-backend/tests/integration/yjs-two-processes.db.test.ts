/**
 * Realtime record editing with more than one server process, on a real PostgreSQL.
 *
 * Connects only when EXPECT_DB=1 and DATABASE_URL are both set; a skip is not a pass.
 *
 * Every process here is the whole server of the product, started as a process of its own by
 * tests/helpers/yjs-process-harness.ts with realtime record editing switched on, all of them on
 * the same database. Clients are real socket.io clients that speak the real protocol. A process is
 * ended through its own handle only: a stop signal, or a kill.
 *
 * What a process answers to a stop signal is what the product does on one: the server registers
 * that for itself only outside of a test run, and the script of the process stands in for it.
 */
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { Pool } from 'pg'
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client'
import * as syncProtocol from 'y-protocols/sync'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { authService, type User } from '../../src/auth/AuthService'
import { endProcesses, removeScratch, startProcess, type StartedProcess } from '../helpers/yjs-process-harness'

const databaseUrl = process.env.DATABASE_URL ?? ''
if (process.env.EXPECT_DB === '1' && databaseUrl.length === 0) {
  throw new Error('EXPECT_DB=1 requires DATABASE_URL for yjs-two-processes.db.test.ts')
}
const describeDb = process.env.EXPECT_DB === '1' ? describe : describe.skip

const RUN = `a2tp${randomBytes(5).toString('hex')}`
const BASE_ID = `base_${RUN}`
const SHEET_ID = `sheet_${RUN}`
const F_TEXT = `fld_${RUN}_text`
const WRITER = `${RUN}-writer`

/** How often a holder says it is alive, and after how long without that it counts as gone. */
const HEARTBEAT_INTERVAL_MS = 1_000
const HOLDER_EXPIRY_MS = 4_000
/** The settings every process of this file starts with. They are handed over, never printed. */
const PROCESS_SETTINGS: Record<string, string> = {
  ENABLE_YJS_COLLAB: 'true',
  RBAC_TOKEN_TRUST: 'false',
  YJS_STORE_POOL_MAX: '4',
  YJS_STORE_STATEMENT_TIMEOUT_MS: '20000',
  YJS_STORE_LOCK_TIMEOUT_MS: '10000',
  YJS_HEARTBEAT_INTERVAL_MS: String(HEARTBEAT_INTERVAL_MS),
  YJS_HOLDER_EXPIRY_MS: String(HOLDER_EXPIRY_MS),
  YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: '800',
}

/**
 * What a process of this file must not have, whatever the run it is started from has: with
 * realtime revalidation on, the server would want more of the database than this file sets up.
 */
const PROCESS_WITHOUT = ['EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED']
const startServer = (): Promise<StartedProcess> => startProcess({ env: PROCESS_SETTINGS, unset: PROCESS_WITHOUT })

let admin: Pool
let writer: User
const clients: ClientSocket[] = []

async function until(condition: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function seedRecord(label: string): Promise<string> {
  const recordId = `rec_${RUN}_${label}`
  await admin.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [recordId, SHEET_ID, JSON.stringify({ [F_TEXT]: 'before' })])
  return recordId
}
async function storedText(recordId: string): Promise<unknown> {
  const result = await admin.query('SELECT data FROM meta_records WHERE id = $1', [recordId])
  return (result.rows[0]?.data as Record<string, unknown> | undefined)?.[F_TEXT]
}
/** Who holds the document of a record, and under which generation, as the database has it. */
async function holderOf(recordId: string): Promise<{ owner: string | null; generation: string } | null> {
  const result = await admin.query('SELECT owner_instance, epoch FROM meta_record_yjs_control WHERE record_id = $1', [recordId])
  const row = result.rows[0] as { owner_instance: string | null; epoch: string } | undefined
  return row ? { owner: row.owner_instance, generation: row.epoch } : null
}
/** The last sign of life of an instance and the time now, both on the clock of the database. */
async function lastBeat(instanceId: string): Promise<{ beatAt: number | null; now: number }> {
  const result = await admin.query(
    `SELECT (SELECT extract(epoch FROM beat_at) * 1000 FROM yjs_instance_heartbeats WHERE instance_id = $1) AS beat_at,
            extract(epoch FROM clock_timestamp()) * 1000 AS now`,
    [instanceId],
  )
  const row = result.rows[0] as { beat_at: string | number | null; now: string | number }
  return { beatAt: row.beat_at === null ? null : Number(row.beat_at), now: Number(row.now) }
}

interface Subscription {
  socket: ClientSocket
  doc: Y.Doc
  subscribed: Array<{ recordId: string; generation: string }>
  errors: Array<{ code: string }>
  invalidated: Array<{ recordId: string; reason: string }>
  text(): string | undefined
}

/** Connects to one process with a real session token and asks for the document of a record. */
async function subscribe(target: StartedProcess, recordId: string, generation: string | null = null): Promise<Subscription> {
  const socket = ioClient(`${target.url}/yjs`, { transports: ['websocket'], reconnection: false, forceNew: true, auth: { token: authService.createToken(writer) } })
  clients.push(socket)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connect timeout')), 15_000)
    socket.once('connect', () => { clearTimeout(timer); resolve() })
    socket.once('connect_error', (error) => { clearTimeout(timer); reject(error) })
  })
  const doc = new Y.Doc()
  const self: Subscription = {
    socket, doc, subscribed: [], errors: [], invalidated: [],
    text: () => {
      const value = doc.getMap('fields').get(F_TEXT)
      return value instanceof Y.Text ? value.toString() : (value as string | undefined)
    },
  }
  socket.on('yjs:subscribed', (payload: { recordId: string; generation: string }) => self.subscribed.push(payload))
  socket.on('yjs:error', (error: { code: string }) => self.errors.push(error))
  socket.on('yjs:invalidated', (payload: { recordId: string; reason: string }) => self.invalidated.push(payload))
  socket.on('yjs:update', ({ data }: { data: number[] }) => Y.applyUpdate(doc, new Uint8Array(data), 'remote'))
  socket.on('yjs:message', ({ data }: { data: number[] }) => {
    const decoder = decoding.createDecoder(new Uint8Array(data))
    decoding.readVarUint(decoder)
    const reply = encoding.createEncoder()
    encoding.writeVarUint(reply, 0)
    const type = syncProtocol.readSyncMessage(decoder, reply, doc, 'remote')
    if (type === syncProtocol.messageYjsSyncStep1) {
      // The server has sent its first step: this client asks for the state with its own.
      const step1 = encoding.createEncoder()
      encoding.writeVarUint(step1, 0)
      syncProtocol.writeSyncStep1(step1, doc)
      socket.emit('yjs:message', { recordId, data: Array.from(encoding.toUint8Array(step1)) })
    }
    if (encoding.length(reply) > 1) socket.emit('yjs:message', { recordId, data: Array.from(encoding.toUint8Array(reply)) })
  })
  socket.emit('yjs:subscribe', { recordId, protocol: 1, generation })
  await until(() => self.subscribed.length + self.errors.length + self.invalidated.length > 0, 15_000, 'an answer to the subscription')
  return self
}

/**
 * Every client of this case lets go of its connection, and the process is then asked to stop.
 *
 * The stop of the server waits for its connections to end and counts as failed when one is still
 * open after its limit. So a process whose clients are gone stops cleanly; what a stop does with
 * a client still connected is the case below that says so.
 */
async function stopWithoutClients(target: StartedProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; why: string | null }> {
  for (const socket of clients.splice(0)) socket.close()
  const exit = await target.stop()
  // When the stop failed, the process said why before it ended; a failed case then shows it.
  return { ...exit, why: target.stopFailure() }
}
const CLEAN_STOP = { code: 0, signal: null, why: null }
/** Whether everything written to the document of a record has been confirmed as written to the record. */
async function isConfirmed(recordId: string): Promise<boolean> {
  const result = await admin.query('SELECT written_seq = confirmed_seq AS confirmed FROM meta_record_yjs_control WHERE record_id = $1', [recordId])
  return (result.rows[0] as { confirmed: boolean } | undefined)?.confirmed === true
}

function writeText(target: Subscription, recordId: string, value: string): void {
  const before = Y.encodeStateVector(target.doc)
  const fields = target.doc.getMap('fields')
  target.doc.transact(() => {
    const current = fields.get(F_TEXT)
    if (current instanceof Y.Text) {
      current.delete(0, current.length)
      current.insert(0, value)
    } else {
      const text = new Y.Text()
      text.insert(0, value)
      fields.set(F_TEXT, text)
    }
  }, 'local')
  target.socket.emit('yjs:update', { recordId, data: Array.from(Y.encodeStateAsUpdate(target.doc, before)) })
}

beforeAll(async () => {
  if (process.env.EXPECT_DB !== '1') return
  admin = new Pool({ connectionString: databaseUrl, max: 3 })
  await admin.query('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE_ID, 'Two processes base'])
  await admin.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [SHEET_ID, BASE_ID, 'Two processes sheet'])
  await admin.query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [F_TEXT, SHEET_ID, 'Text', 'string', '{}', 1])
  await admin.query(
    `INSERT INTO users(
       id, username, email, name, password_hash, role, permissions, is_admin, is_active,
       activation_status, must_change_password, local_password_set, created_at, updated_at
     ) VALUES ($1, $1, $2, 'Synthetic user', 'x', 'member', $3::jsonb, FALSE, TRUE, 'activated', FALSE, TRUE, NOW(), NOW())`,
    [WRITER, `${WRITER}@synthetic.invalid`, JSON.stringify(['multitable:write'])],
  )
  writer = { id: WRITER, email: `${WRITER}@synthetic.invalid`, name: 'Synthetic user', role: 'member', permissions: ['multitable:write'], created_at: new Date(), updated_at: new Date() }
}, 120_000)

afterEach(async () => {
  if (process.env.EXPECT_DB !== '1') return
  for (const socket of clients.splice(0)) socket.close()
  // Every process a case started has to be gone when the case ends. One that still runs is
  // killed through its handle, and the case has not ended cleanly.
  const { leftRunning } = await endProcesses(20_000)
  expect(leftRunning, 'processes a case left running').toBe(0)
}, 60_000)

afterAll(async () => {
  if (process.env.EXPECT_DB !== '1') return
  removeScratch()
  try {
    await admin.query('DELETE FROM meta_record_revisions WHERE sheet_id = $1', [SHEET_ID]).catch(() => undefined)
    await admin.query('DELETE FROM meta_record_yjs_updates WHERE record_id LIKE $1', [`rec_${RUN}_%`]).catch(() => undefined)
    await admin.query('DELETE FROM meta_record_yjs_states WHERE record_id LIKE $1', [`rec_${RUN}_%`]).catch(() => undefined)
    await admin.query('DELETE FROM meta_record_yjs_control WHERE record_id LIKE $1', [`rec_${RUN}_%`]).catch(() => undefined)
    // The heartbeat rows of the processes this file started: they hold nothing any more.
    await admin.query('DELETE FROM yjs_instance_heartbeats h WHERE NOT EXISTS (SELECT 1 FROM meta_record_yjs_control c WHERE c.owner_instance = h.instance_id)').catch(() => undefined)
    await admin.query('DELETE FROM meta_records WHERE sheet_id = $1', [SHEET_ID])
    await admin.query('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET_ID])
    await admin.query('DELETE FROM meta_sheets WHERE id = $1', [SHEET_ID])
    await admin.query('DELETE FROM meta_bases WHERE id = $1', [BASE_ID])
    await admin.query('DELETE FROM users WHERE id LIKE $1', [`${RUN}-%`])
  } finally {
    await admin.end()
  }
}, 60_000)

describeDb('two server processes on one database', () => {
  it('both are asked at the same moment for the document of records nobody holds: for every record exactly one of them becomes its holder, and the other says that the record is being edited elsewhere, which a client tries again', async () => {
    const [one, two] = await Promise.all([startServer(), startServer()])
    // Each runs with realtime record editing on and without realtime revalidation.
    for (const each of [one, two]) {
      expect(await each.settingsPresent(['ENABLE_YJS_COLLAB', ...PROCESS_WITHOUT])).toEqual(['ENABLE_YJS_COLLAB'])
    }
    const records = await Promise.all(['same-a', 'same-b', 'same-c', 'same-d', 'same-e', 'same-f'].map(seedRecord))
    const answers = await Promise.all(records.map(async (recordId) => {
      const [onOne, onTwo] = await Promise.all([subscribe(one, recordId), subscribe(two, recordId)])
      return { recordId, onOne, onTwo }
    }))
    for (const { recordId, onOne, onTwo } of answers) {
      const taken = [onOne, onTwo].filter((answer) => answer.subscribed.length === 1)
      const refused = [onOne, onTwo].filter((answer) => answer.errors.length === 1)
      expect(taken, recordId).toHaveLength(1)
      expect(refused, recordId).toHaveLength(1)
      // The refusal is the one a client tries again on; it is not "unavailable".
      expect(refused[0].errors.map((error) => error.code), recordId).toEqual(['HELD_ELSEWHERE'])
      expect(refused[0].invalidated, recordId).toEqual([])
      const held = await holderOf(recordId)
      expect(held?.owner, recordId).toBeTruthy()
      expect(held?.generation, recordId).toBe(taken[0].subscribed[0].generation)
    }
    // Both processes are alive and answer after all of that.
    await one.ping()
    await two.ping()
    expect(await stopWithoutClients(one)).toEqual(CLEAN_STOP)
    expect(await stopWithoutClients(two)).toEqual(CLEAN_STOP)
  }, 300_000)

  it('the process that holds a document is killed: another process is refused for as long as the dead one still counts as alive, and after that takes the record over under a new generation, with what was written', async () => {
    const [holder, other] = await Promise.all([startServer(), startServer()])
    const recordId = await seedRecord('killed')
    const editor = await subscribe(holder, recordId)
    expect(editor.subscribed).toHaveLength(1)
    const before = await holderOf(recordId)
    expect(before?.owner).toBeTruthy()
    await until(() => editor.text() === 'before', 15_000, 'the document state')
    writeText(editor, recordId, 'written before the kill')
    await until(async () => (await storedText(recordId)) === 'written before the kill', 15_000, 'the record write')

    expect(await holder.kill()).toEqual({ code: null, signal: 'SIGKILL' })
    const dead = String(before?.owner)
    const atKill = await lastBeat(dead)
    expect(atKill.beatAt).not.toBeNull()

    // Asked right away, the other process does not take the record: its holder still counts as alive.
    const early = await subscribe(other, recordId)
    const earlyAt = await lastBeat(dead)
    const askedInTime = earlyAt.now - Number(atKill.beatAt) < HOLDER_EXPIRY_MS - 500
    if (askedInTime) {
      expect(early.errors.map((error) => error.code)).toEqual(['HELD_ELSEWHERE'])
      expect(early.subscribed).toEqual([])
    } else {
      // The first question came too late to be judged (a slow machine). Said aloud, so that a run
      // in which this was not judged can be told from one in which it was.
      console.warn(`[yjs-two-processes] the refusal while the dead holder still counted was not judged: asked ${Math.round(earlyAt.now - Number(atKill.beatAt))} ms after its last heartbeat, limit ${HOLDER_EXPIRY_MS - 500} ms`)
    }
    expect((await holderOf(recordId))?.owner === dead || early.subscribed.length === 1).toBe(true)

    // Asked again and again, it takes the record over once the dead holder has stopped counting.
    let taken: Subscription | null = early.subscribed.length === 1 ? early : null
    const started = performance.now()
    while (!taken && performance.now() - started < HOLDER_EXPIRY_MS + 20_000) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const attempt = await subscribe(other, recordId)
      if (attempt.subscribed.length === 1) taken = attempt
      else expect(attempt.errors.map((error) => error.code)).toEqual(['HELD_ELSEWHERE'])
    }
    expect(taken, 'the record was taken over').not.toBeNull()
    const takenAt = await lastBeat(dead)
    // Not before the dead holder had been silent for the whole time, on the clock of the database.
    expect(takenAt.now - Number(atKill.beatAt)).toBeGreaterThanOrEqual(HOLDER_EXPIRY_MS)
    const after = await holderOf(recordId)
    expect(after?.owner).toBeTruthy()
    expect(after?.owner).not.toBe(dead)
    expect(after?.generation).not.toBe(before?.generation)
    expect(taken!.subscribed[0].generation).toBe(after?.generation)
    await until(() => taken!.text() === 'written before the kill', 15_000, 'the document of the new holder')
    expect(await storedText(recordId)).toBe('written before the kill')

    // A client that still names the generation of the dead holder is told to open the record again.
    const stale = await subscribe(other, recordId, before!.generation)
    expect(stale.subscribed).toEqual([])
    expect(stale.invalidated).toEqual([{ recordId, reason: 'reopen' }])

    expect(await stopWithoutClients(other)).toEqual(CLEAN_STOP)
  }, 300_000)

  it('the process that holds a document is asked to stop while its editor is still connected: the editor is told that nothing more is taken from it, the document is given up as it is and the heartbeat row removed before the process ends, and another process opens the same generation at once', async () => {
    const [holder, other] = await Promise.all([startServer(), startServer()])
    const recordId = await seedRecord('stopped')
    const editor = await subscribe(holder, recordId)
    expect(editor.subscribed).toHaveLength(1)
    await until(() => editor.text() === 'before', 15_000, 'the document state')
    writeText(editor, recordId, 'written before the stop')
    await until(async () => (await storedText(recordId)) === 'written before the stop', 15_000, 'the record write')
    // Everything of the document is confirmed: it is quiet, so a stop can give it up as it is.
    await until(() => isConfirmed(recordId), 15_000, 'the confirmation of the record write')
    const before = await holderOf(recordId)
    const stopping = String(before?.owner)
    expect(before?.owner).toBeTruthy()
    expect((await lastBeat(stopping)).beatAt).not.toBeNull()

    // The editor stays connected: this is a deployment, and its page is open.
    const exit = await holder.stop()
    // It ended by itself, and the server counts the stop as clean: the connection of the editor
    // was ended by the server after the stop of the documents had settled, so nothing was left
    // open for the stop to wait for.
    expect(exit).toEqual({ code: 0, signal: null })
    expect(holder.stopFailure()).toBeNull()

    expect(editor.invalidated).toEqual([{ recordId, reason: 'refused' }])
    const after = await holderOf(recordId)
    expect(after?.owner).toBeNull()
    expect(after?.generation).toBe(before?.generation)
    expect((await lastBeat(stopping)).beatAt).toBeNull()
    expect(await storedText(recordId)).toBe('written before the stop')

    // Nobody has to wait for anything to expire: the other process opens the document as it was left.
    const next = await subscribe(other, recordId, before!.generation)
    expect(next.errors).toEqual([])
    expect(next.invalidated).toEqual([])
    expect(next.subscribed.map((answer) => answer.generation)).toEqual([before!.generation])
    await until(() => next.text() === 'written before the stop', 15_000, 'the document of the next holder')
    expect((await holderOf(recordId))?.owner).not.toBe(stopping)

    expect(await stopWithoutClients(other)).toEqual(CLEAN_STOP)
  }, 300_000)
})
