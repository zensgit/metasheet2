/**
 * Real-PostgreSQL controls for the user access protocol: the shared gate, the keys-only
 * declaration, and the watermark writer that declares its user before any other lock.
 *
 * Connects only when EXPECT_DB=1 and DATABASE_URL are both set; without them the suite is skipped,
 * and a skip is not a pass. Every row is synthetic and removed afterwards. Lock state is read from
 * pg_locks by a separate connection: a wait is asserted only after the server shows it.
 */
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { completePurgedUserWatermarks, listPurgedUsersWithoutWatermark } from '../../src/admin/user-recycle'
import { UserAccessSelfWaitError } from '../../src/auth/user-access-scope'
import { transaction } from '../../src/auth/user-access-transaction'
import { isUserSessionRevoked, revokeUserSessions } from '../../src/auth/session-revocation'
import {
  declareUserAccess,
  deriveUserAccessLockKey,
  isUserAccessBusyError,
  lockUserAccessShared,
  USER_ACCESS_LOCK_NAMESPACE,
  USER_BATCH_GATE_KEY,
  USER_BATCH_NAMESPACE,
  UserAccessDeadlineError,
} from '../../src/auth/user-access-lock'
import { poolManager } from '../../src/integration/db/connection-pool'
import { AUTHORIZATION_INPUT_WORLD_LOCK_KEY1, withAuthorizationInputTransaction } from '../../src/rbac/authorization-input-lock'

const databaseUrl = process.env.DATABASE_URL ?? ''
if (process.env.EXPECT_DB === '1' && databaseUrl.length === 0) {
  throw new Error('EXPECT_DB=1 requires DATABASE_URL for user-access-protocol.db.test.ts')
}
const describeDb = process.env.EXPECT_DB === '1' ? describe : describe.skip

let pool: Pool
const createdUsers: string[] = []

type AdvisoryLock = { classid: number; objid: number; mode: string; granted: boolean }

async function bareUser(): Promise<string> {
  const id = randomUUID()
  await pool.query(
    `INSERT INTO users(id,username,name,password_hash,is_active,is_admin,activation_status,local_password_set) VALUES($1,$1,$1,'synthetic-unused',true,false,'activated',false)`,
    [id],
  )
  createdUsers.push(id)
  return id
}

/** Two-int4 advisory locks of one backend, as signed int4 pairs. */
async function advisoryLocksOf(pid: number): Promise<AdvisoryLock[]> {
  const result = await pool.query(
    `SELECT classid::bigint AS classid, objid::bigint AS objid, mode, granted
       FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND objsubid = 2 ORDER BY granted DESC, classid, objid`,
    [pid],
  )
  const signed = (value: unknown) => { const n = Number(value); return n > 0x7fffffff ? n - 0x100000000 : n }
  return result.rows.map((row) => ({ classid: signed(row.classid), objid: signed(row.objid), mode: String(row.mode), granted: row.granted === true }))
}

async function rowLocksOnUsers(pid: number): Promise<string[]> {
  const result = await pool.query(
    `SELECT mode FROM pg_locks WHERE pid = $1 AND locktype = 'relation' AND relation = 'users'::regclass ORDER BY mode`,
    [pid],
  )
  return result.rows.map((row) => String(row.mode))
}

async function pidOf(client: PoolClient): Promise<number> {
  return Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
}

/** Resolves with the waiting lock once the server shows `pid` waiting for an advisory lock. */
async function waitsForAdvisory(pid: number, timeoutMs = 4000): Promise<AdvisoryLock> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const waiting = (await advisoryLocksOf(pid)).filter((lock) => !lock.granted)
    if (waiting.length === 1) return waiting[0]
    if (Date.now() > end) throw new Error(`backend ${pid} did not reach an advisory wait`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The backend, other than `except`, that waits for the user key of `userId`. */
async function backendWaitingForUser(userId: string, except: number[], timeoutMs = 4000): Promise<number> {
  const end = Date.now() + timeoutMs
  const objid = deriveUserAccessLockKey(userId) >>> 0
  for (;;) {
    const result = await pool.query(
      `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND NOT granted
          AND classid = $1::oid AND objid = $2::oid AND NOT (pid = ANY($3::int[]))`,
      [USER_ACCESS_LOCK_NAMESPACE, objid, except],
    )
    if (result.rows.length === 1) return Number(result.rows[0].pid)
    if (Date.now() > end) throw new Error('no backend reached the user key wait')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const gate = (mode: string, granted = true): AdvisoryLock => ({ classid: USER_BATCH_NAMESPACE, objid: USER_BATCH_GATE_KEY, mode, granted })
const userKey = (userId: string, mode: string, granted = true): AdvisoryLock => ({ classid: USER_ACCESS_LOCK_NAMESPACE, objid: deriveUserAccessLockKey(userId), mode, granted })
const byKey = (locks: AdvisoryLock[]) => [...locks].sort((a, b) => Number(b.granted) - Number(a.granted) || a.classid - b.classid || a.objid - b.objid)

describeDb('user access protocol on a real database', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 8 })
    const version = await pool.query('SHOW server_version')
    // Raw fixture metadata only; the runner keeps this output.
    console.info('user-access-protocol-server', JSON.stringify({ server_version: version.rows[0].server_version }))
  })

  afterAll(async () => {
    if (!pool) return
    if (createdUsers.length > 0) {
      await pool.query('DELETE FROM user_session_revocations WHERE user_id = ANY($1::text[])', [createdUsers])
      await pool.query('DELETE FROM users WHERE id = ANY($1::text[])', [createdUsers])
    }
    await pool.end()
  })

  it('a declaration holds the shared gate and the declared keys in their modes, and no lock on the users table', async () => {
    const [a, b] = [await bareUser(), await bareUser()]
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await declareUserAccess(client, { shared: [a], exclusive: [b] })
      const pid = await pidOf(client)
      expect(byKey(await advisoryLocksOf(pid))).toEqual(byKey([gate('ShareLock'), userKey(a, 'ShareLock'), userKey(b, 'ExclusiveLock')]))
      expect(await rowLocksOnUsers(pid)).toEqual([])
      await client.query('COMMIT')
      expect(await advisoryLocksOf(pid)).toEqual([])
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('the reader entry takes the gate, the user key, then the users row; a writer declaration takes the gate and the key, and no row', async () => {
    const user = await bareUser()
    const reader = await pool.connect()
    const writer = await pool.connect()
    try {
      await reader.query('BEGIN')
      const row = await lockUserAccessShared(reader, user)
      expect(row).toMatchObject({ is_active: true, activation_status: 'activated' })
      const readerPid = await pidOf(reader)
      expect(byKey(await advisoryLocksOf(readerPid))).toEqual(byKey([gate('ShareLock'), userKey(user, 'ShareLock')]))
      expect(await rowLocksOnUsers(readerPid)).toEqual(['RowShareLock'])
      await reader.query('COMMIT')

      await writer.query('BEGIN')
      await declareUserAccess(writer, { exclusive: [user] })
      const writerPid = await pidOf(writer)
      expect(byKey(await advisoryLocksOf(writerPid))).toEqual(byKey([gate('ShareLock'), userKey(user, 'ExclusiveLock')]))
      expect(await rowLocksOnUsers(writerPid)).toEqual([])
      await writer.query('COMMIT')
    } finally {
      await reader.query('ROLLBACK').catch(() => undefined)
      await writer.query('ROLLBACK').catch(() => undefined)
      reader.release()
      writer.release()
    }
  })

  it('a writer queues behind an admitted reader, a later reader queues behind that writer and reads what it committed', async () => {
    const user = await bareUser()
    const first = await pool.connect()
    const writer = await pool.connect()
    const late = await pool.connect()
    try {
      await first.query('BEGIN')
      await lockUserAccessShared(first, user)
      const firstPid = await pidOf(first)

      await writer.query('BEGIN')
      const writerPid = await pidOf(writer)
      const declared = declareUserAccess(writer, { exclusive: [user] })
      void declared.catch(() => undefined)
      expect(await waitsForAdvisory(writerPid)).toEqual(userKey(user, 'ExclusiveLock', false))
      // While it waits for the key the writer holds the gate and nothing else.
      expect((await advisoryLocksOf(writerPid)).filter((lock) => lock.granted)).toEqual([gate('ShareLock')])
      expect(await rowLocksOnUsers(writerPid)).toEqual([])

      await late.query('BEGIN')
      const latePid = await pidOf(late)
      const lateRead = lockUserAccessShared(late, user)
      void lateRead.catch(() => undefined)
      expect(await waitsForAdvisory(latePid)).toEqual(userKey(user, 'ShareLock', false))
      const blockers = (await pool.query('SELECT pg_blocking_pids($1) AS pids', [latePid])).rows[0].pids as number[]
      expect(blockers).toContain(writerPid)
      expect(firstPid).not.toBe(writerPid)

      await first.query('COMMIT')
      await declared
      await writer.query('UPDATE users SET is_active = false WHERE id = $1', [user])
      await writer.query('COMMIT')
      const seen = await lateRead
      expect(seen).toMatchObject({ is_active: false })
      await late.query('COMMIT')
    } finally {
      for (const client of [first, writer, late]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  })

  it('writers of different users do not wait for each other', async () => {
    const [a, b] = [await bareUser(), await bareUser()]
    const one = await pool.connect()
    const two = await pool.connect()
    try {
      await one.query('BEGIN')
      await two.query('BEGIN')
      await declareUserAccess(one, { exclusive: [a] })
      await two.query("SET LOCAL lock_timeout = '500ms'")
      await declareUserAccess(two, { exclusive: [b] })
      await one.query('COMMIT')
      await two.query('COMMIT')
    } finally {
      for (const client of [one, two]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  })

  it('two writers that name the same users in opposite orders both finish, with no deadlock victim', async () => {
    const users = [await bareUser(), await bareUser(), await bareUser(), await bareUser()]
    const outcomes: string[] = []
    for (let round = 0; round < 12; round += 1) {
      const one = await pool.connect()
      const two = await pool.connect()
      try {
        const run = async (client: PoolClient, ids: string[]) => {
          await client.query('BEGIN')
          await client.query("SET LOCAL lock_timeout = '5s'")
          await declareUserAccess(client, { exclusive: ids })
          await client.query('SELECT pg_sleep(0.01)')
          await client.query('COMMIT')
        }
        const settled = await Promise.allSettled([run(one, users), run(two, [...users].reverse())])
        for (const result of settled) outcomes.push(result.status === 'fulfilled' ? 'ok' : String((result.reason as { code?: string }).code ?? result.reason))
      } finally {
        for (const client of [one, two]) {
          await client.query('ROLLBACK').catch(() => undefined)
          client.release()
        }
      }
    }
    expect(outcomes).toEqual(new Array(24).fill('ok'))
  })

  it('control: the same two keys taken in opposite orders without the declaration do produce a deadlock victim', async () => {
    const [a, b] = [await bareUser(), await bareUser()]
    const one = await pool.connect()
    const two = await pool.connect()
    const take = (client: PoolClient, userId: string) =>
      client.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(userId)])
    try {
      await one.query('BEGIN')
      await two.query('BEGIN')
      await one.query("SET LOCAL lock_timeout = '10s'")
      await two.query("SET LOCAL lock_timeout = '10s'")
      await take(one, a)
      await take(two, b)
      const crossed = [take(one, b), take(two, a)].map((pending) => pending.then(() => 'ok', (error: { code?: string }) => String(error.code)))
      const outcomes = (await Promise.all([
        crossed[0].finally(() => one.query('ROLLBACK').catch(() => undefined)),
        crossed[1].finally(() => two.query('ROLLBACK').catch(() => undefined)),
      ])).sort()
      // The server ends exactly one of the two as the deadlock victim; the other then proceeds.
      expect(outcomes).toEqual(['40P01', 'ok'])
    } finally {
      for (const client of [one, two]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  })

  it('the gate excludes in both directions: a declaration waits for an exclusive gate holder, and an exclusive gate request waits for a declaration', async () => {
    const user = await bareUser()
    const holder = await pool.connect()
    const participant = await pool.connect()
    try {
      // An exclusive holder first.
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY])
      await participant.query('BEGIN')
      const participantPid = await pidOf(participant)
      const declared = declareUserAccess(participant, { exclusive: [user] })
      void declared.catch(() => undefined)
      expect(await waitsForAdvisory(participantPid)).toEqual(gate('ShareLock', false))
      // Nothing is held while waiting for the gate: no user key yet.
      expect((await advisoryLocksOf(participantPid)).filter((lock) => lock.granted)).toEqual([])
      await holder.query('COMMIT')
      await declared
      // A declaration first.
      await holder.query('BEGIN')
      const holderPid = await pidOf(holder)
      const exclusive = holder.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY])
      void exclusive.catch(() => undefined)
      expect(await waitsForAdvisory(holderPid)).toEqual(gate('ExclusiveLock', false))
      await participant.query('COMMIT')
      await exclusive
      await holder.query('COMMIT')
    } finally {
      for (const client of [holder, participant]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  })

  it('the watermark write waits for an admitted reader holding nothing but the gate, then commits; a reader queued behind it sees the watermark', async () => {
    const user = await bareUser()
    const reader = await pool.connect()
    const late = await pool.connect()
    try {
      await reader.query('BEGIN')
      await lockUserAccessShared(reader, user)
      const readerPid = await pidOf(reader)

      const revocation = revokeUserSessions(user, { updatedBy: user, reason: 'synthetic' })
      void revocation.catch(() => undefined)
      const writerPid = await backendWaitingForUser(user, [readerPid])
      expect(await waitsForAdvisory(writerPid)).toEqual(userKey(user, 'ExclusiveLock', false))
      expect((await advisoryLocksOf(writerPid)).filter((lock) => lock.granted)).toEqual([gate('ShareLock')])
      expect((await pool.query('SELECT 1 FROM user_session_revocations WHERE user_id = $1', [user])).rows).toEqual([])

      await late.query('BEGIN')
      const latePid = await pidOf(late)
      const lateRead = lockUserAccessShared(late, user)
      void lateRead.catch(() => undefined)
      expect(await waitsForAdvisory(latePid)).toEqual(userKey(user, 'ShareLock', false))

      await reader.query('COMMIT')
      const snapshot = await revocation
      expect(snapshot).toMatchObject({ reason: 'synthetic', updatedBy: user })
      await lateRead
      // Read on the late reader, inside the transaction that queued behind the writer.
      expect((await late.query('SELECT reason FROM user_session_revocations WHERE user_id = $1', [user])).rows).toEqual([{ reason: 'synthetic' }])
      await late.query('COMMIT')
    } finally {
      for (const client of [reader, late]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  })

  it('a declaration behind an admitted reader gives up when the request budget runs out, marked busy, having taken only the gate', async () => {
    const user = await bareUser()
    const reader = await pool.connect()
    const writer = await pool.connect()
    try {
      await reader.query('BEGIN')
      await lockUserAccessShared(reader, user)
      await writer.query('BEGIN')
      const started = Date.now()
      const error = await declareUserAccess(writer, { exclusive: [user] }, { deadlineAt: started + 600 }).catch((caught: unknown) => caught)
      const waited = Date.now() - started
      expect(error).toMatchObject({ code: '55P03' })
      expect(isUserAccessBusyError(error)).toBe(true)
      expect(waited).toBeGreaterThanOrEqual(400)
      // The transaction is aborted: it wrote nothing and can only be rolled back.
      await expect(writer.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' })
      await writer.query('ROLLBACK')
      expect(await advisoryLocksOf(await pidOf(writer))).toEqual([])
      await reader.query('COMMIT')
    } finally {
      for (const client of [reader, writer]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  }, 20_000)

  it('a deadline that has passed refuses without a statement; the transaction stays usable', async () => {
    const user = await bareUser()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const error = await declareUserAccess(client, { exclusive: [user] }, { deadlineAt: Date.now() - 1 }).catch((caught: unknown) => caught)
      expect(isUserAccessBusyError(error)).toBe(true)
      expect((await client.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }])
      expect(await advisoryLocksOf(await pidOf(client))).toEqual([])
      await client.query('ROLLBACK')
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('timeouts around a declaration: restored without a deadline, bounded by what is left with one, never raised', async () => {
    const user = await bareUser()
    const client = await pool.connect()
    const show = async (name: string) => String((await client.query(`SELECT current_setting('${name}') AS v`)).rows[0].v)
    const ms = (value: string) => (value.endsWith('ms') ? Number(value.slice(0, -2)) : value.endsWith('s') ? Number(value.slice(0, -1)) * 1000 : Number(value))
    try {
      // Without a deadline the lock timeout the caller set is back afterwards.
      await client.query('BEGIN')
      await client.query("SET LOCAL lock_timeout = '7s'")
      await client.query("SET LOCAL statement_timeout = '40s'")
      await declareUserAccess(client, { exclusive: [user] })
      expect(await show('lock_timeout')).toBe('7s')
      expect(await show('statement_timeout')).toBe('40s')
      await client.query('ROLLBACK')
      // With a deadline both are bounded by what is left of it.
      await client.query('BEGIN')
      await client.query("SET LOCAL lock_timeout = '7s'")
      await client.query("SET LOCAL statement_timeout = '40s'")
      await declareUserAccess(client, { exclusive: [user] }, { deadlineAt: Date.now() + 3000 })
      for (const name of ['lock_timeout', 'statement_timeout']) {
        expect(ms(await show(name))).toBeGreaterThan(0)
        expect(ms(await show(name))).toBeLessThanOrEqual(3000)
      }
      await client.query('ROLLBACK')
      // A smaller value the caller set is kept.
      await client.query('BEGIN')
      await client.query("SET LOCAL lock_timeout = '250ms'")
      await client.query("SET LOCAL statement_timeout = '900ms'")
      await declareUserAccess(client, { exclusive: [user] }, { deadlineAt: Date.now() + 3000 })
      expect(await show('lock_timeout')).toBe('250ms')
      expect(await show('statement_timeout')).toBe('900ms')
      await client.query('COMMIT')
      // Nothing outlives the transaction.
      expect(await show('lock_timeout')).not.toBe('250ms')
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('a caller timeout smaller than the default bounds the wait of a declaration without a deadline', async () => {
    const user = await bareUser()
    const reader = await pool.connect()
    const writer = await pool.connect()
    try {
      await reader.query('BEGIN')
      await lockUserAccessShared(reader, user)
      await writer.query('BEGIN')
      await writer.query("SET LOCAL lock_timeout = '300ms'")
      const started = Date.now()
      const error = await declareUserAccess(writer, { exclusive: [user] }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: '55P03' })
      expect(isUserAccessBusyError(error)).toBe(true)
      expect(Date.now() - started).toBeLessThan(3000)
      await writer.query('ROLLBACK')
      await reader.query('COMMIT')
    } finally {
      for (const client of [reader, writer]) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  }, 20_000)

  /**
   * A reader is admitted, a watermark writer queues behind it, and more than a second later the
   * reader issues a token (the issue time is the whole second of the clock, as the renewal does)
   * and commits. Returns what the writer stored and whether the issued token is covered.
   */
  async function issueWhileTheWriterWaits(user: string, startWriter: () => Promise<unknown>) {
    const reader = await pool.connect()
    try {
      await reader.query('BEGIN')
      await lockUserAccessShared(reader, user)
      const readerPid = await pidOf(reader)
      const writing = startWriter()
      void writing.catch(() => undefined)
      const writerPid = await backendWaitingForUser(user, [readerPid])
      expect(await waitsForAdvisory(writerPid)).toEqual(userKey(user, 'ExclusiveLock', false))
      // Past the next whole second: the issue time below is then later than the second the writer began in.
      await new Promise((resolve) => setTimeout(resolve, 1100))
      const issued = (await reader.query(
        `SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS iat,
                ((extract(epoch FROM clock_timestamp()) * 1000000)::bigint)::text AS issued_us`,
      )).rows[0]
      await reader.query('COMMIT')
      await writing
      const stored = (await pool.query(
        `SELECT ((extract(epoch FROM revoked_after) * 1000000)::bigint)::text AS revoked_us,
                revoked_after >= to_timestamp($2::bigint) AS covers_issued_second
           FROM user_session_revocations WHERE user_id = $1`,
        [user, issued.iat],
      )).rows[0]
      return {
        iat: Number(issued.iat),
        issuedUs: BigInt(issued.issued_us),
        revokedUs: BigInt(stored.revoked_us),
        coversIssuedSecond: stored.covers_issued_second === true,
        revokedByProductCheck: await isUserSessionRevoked(user, Number(issued.iat)),
      }
    } finally {
      await reader.query('ROLLBACK').catch(() => undefined)
      reader.release()
    }
  }

  it('a token issued by an admitted reader while the watermark write waited for the key is covered by that watermark', async () => {
    const user = await bareUser()
    const seen = await issueWhileTheWriterWaits(user, () => revokeUserSessions(user, { updatedBy: user, reason: 'synthetic' }))
    // The watermark is not earlier than the moment the reader issued, so the token of that moment is revoked.
    expect(seen.revokedUs >= seen.issuedUs).toBe(true)
    expect(seen.coversIssuedSecond).toBe(true)
    expect(seen.revokedByProductCheck).toBe(true)
  }, 20_000)

  it('control: the same sequence with a watermark taken at transaction start does not cover that token', async () => {
    const user = await bareUser()
    const seen = await issueWhileTheWriterWaits(user, async () => {
      const writer = await pool.connect()
      try {
        await writer.query('BEGIN')
        await declareUserAccess(writer, { exclusive: [user] })
        await writer.query(
          `INSERT INTO user_session_revocations (user_id, revoked_after, updated_at, updated_by, reason)
           VALUES ($1, NOW(), NOW(), $1, 'synthetic-control')
           ON CONFLICT (user_id) DO UPDATE SET revoked_after = GREATEST(user_session_revocations.revoked_after, EXCLUDED.revoked_after)`,
          [user],
        )
        await writer.query('COMMIT')
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined)
        writer.release()
      }
    })
    expect(seen.revokedUs < seen.issuedUs).toBe(true)
    expect(seen.coversIssuedSecond).toBe(false)
    expect(seen.revokedByProductCheck).toBe(false)
  }, 20_000)

  it('the central authorization entry waits for the key of its target before it requests the world lock', async () => {
    const user = await bareUser()
    const reader = await pool.connect()
    try {
      await reader.query('BEGIN')
      await lockUserAccessShared(reader, user)
      const readerPid = await pidOf(reader)

      let worked = false
      const entry = withAuthorizationInputTransaction({ intent: 'GRANT_DIRECT', userIds: [user] }, async (tx) => {
        worked = true
        expect(tx.locked.has(user)).toBe(true)
      })
      void entry.catch(() => undefined)
      const writerPid = await backendWaitingForUser(user, [readerPid])
      const held = await advisoryLocksOf(writerPid)
      expect(held.filter((lock) => lock.granted)).toEqual([gate('ShareLock')])
      expect(held.filter((lock) => !lock.granted)).toEqual([userKey(user, 'ExclusiveLock', false)])
      expect(held.some((lock) => lock.classid === AUTHORIZATION_INPUT_WORLD_LOCK_KEY1)).toBe(false)
      expect(await rowLocksOnUsers(writerPid)).toEqual([])
      expect(worked).toBe(false)

      await reader.query('COMMIT')
      await entry
      expect(worked).toBe(true)
    } finally {
      await reader.query('ROLLBACK').catch(() => undefined)
      reader.release()
    }
  })

  it('central entry: the operator, named only as a witness, is taken shared; two changes by one operator do not wait on its key, and a writer of the operator waits for both', async () => {
    const [operator, first, second] = [await bareUser(), await bareUser(), await bareUser()]
    const planFor = (target: string) => ({
      intent: 'GRANT_DIRECT' as const,
      userIds: [target],
      admissionUserIds: [target],
      witness: { userIds: [operator, target].sort(), admissionUserIds: [operator, target].sort() },
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let firstPid = 0
    const one = withAuthorizationInputTransaction(planFor(first), async (tx) => {
      firstPid = Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      await held
    })
    void one.catch(() => undefined)
    const end = Date.now() + 5000
    while (firstPid === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(firstPid).toBeGreaterThan(0)
    try {
      const keysOfFirst = (await advisoryLocksOf(firstPid)).filter((lock) => lock.classid === USER_ACCESS_LOCK_NAMESPACE || lock.classid === USER_BATCH_NAMESPACE)
      expect(byKey(keysOfFirst)).toEqual(byKey([gate('ShareLock'), userKey(operator, 'ShareLock'), userKey(first, 'ExclusiveLock')]))

      // A second change by the same operator on another user: its declaration is granted while the first is open.
      const other = await pool.connect()
      try {
        await other.query('BEGIN')
        await other.query("SET LOCAL lock_timeout = '1500ms'")
        await declareUserAccess(other, { exclusive: [second], shared: [operator] })
        await other.query('ROLLBACK')
        // A writer of the operator itself is refused while a change that reads the operator is open.
        await other.query('BEGIN')
        const refused = await declareUserAccess(other, { exclusive: [operator] }, { deadlineAt: Date.now() + 400 }).catch((caught: unknown) => caught)
        expect(isUserAccessBusyError(refused)).toBe(true)
        await other.query('ROLLBACK')
      } finally {
        await other.query('ROLLBACK').catch(() => undefined)
        other.release()
      }
    } finally {
      release()
      await one
    }
    // After the change committed the writer of the operator is admitted.
    const after = await pool.connect()
    try {
      await after.query('BEGIN')
      await declareUserAccess(after, { exclusive: [operator] }, { deadlineAt: Date.now() + 2000 })
      await after.query('COMMIT')
    } finally {
      await after.query('ROLLBACK').catch(() => undefined)
      after.release()
    }
  }, 30_000)

  it('central entry, exclusive world lock: an attempt that is not granted holds nothing while it waits for the next one', async () => {
    const user = await bareUser()
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [AUTHORIZATION_INPUT_WORLD_LOCK_KEY1, 1])
      const sleeps: number[] = []
      let observedDuringWait: AdvisoryLock[] | null = null
      const attempt = withAuthorizationInputTransaction({ intent: 'EDIT_ROLE_CONTENT', world: 'exclusive', roleIds: [`uap-role-${user}`], userIds: [user] }, async () => 'done', {
        exclusive: { attempts: 3, baseDelayMs: 50, jitterMs: 0 },
        sleep: async (ms) => {
          sleeps.push(ms)
          if (observedDuringWait === null) {
            // No backend holds or waits for the key of this user or the gate on its behalf while the entry sleeps.
            const rows = await pool.query(
              `SELECT classid::bigint AS classid, objid::bigint AS objid, mode, granted FROM pg_locks
                WHERE locktype = 'advisory' AND objsubid = 2 AND classid = $1::oid AND objid = $2::oid`,
              [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(user) >>> 0],
            )
            observedDuringWait = rows.rows as AdvisoryLock[]
            await holder.query('COMMIT')
          }
          await new Promise((resolve) => setTimeout(resolve, ms))
        },
      })
      await expect(attempt).resolves.toBe('done')
      expect(sleeps.length).toBeGreaterThanOrEqual(1)
      expect(observedDuringWait).toEqual([])
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      holder.release()
    }
  }, 30_000)

  it('central entry: a role delete over a role with a member is refused before any lock while no number of late users is signed; with a number it declares the member it read ahead', async () => {
    const member = await bareUser()
    const roleId = `uap-late-${member}`
    await pool.query('INSERT INTO roles (id, name) VALUES ($1, $1)', [roleId])
    await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [member, roleId])
    try {
      let worked = false
      await expect(withAuthorizationInputTransaction({ intent: 'DELETE_ROLE', roleIds: [roleId] }, async () => { worked = true })).rejects.toMatchObject({
        code: 'AUTHORIZATION_INPUT_FANOUT_LIMIT', status: 409, reason: 'late_users_over_limit',
      })
      expect(worked).toBe(false)
      // With a number, the member the entry read on its own is declared exclusive before the world lock
      // and its admission lock is then added by the work.
      const held = await withAuthorizationInputTransaction({ intent: 'DELETE_ROLE', roleIds: [roleId] }, async (tx) => {
        const pid = Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
        const before = await advisoryLocksOf(pid)
        await tx.acquire({ admissionUserIds: [member] })
        return before
      }, { lateUsers: { limit: 1 } })
      expect(held).toContainEqual({ classid: USER_ACCESS_LOCK_NAMESPACE, objid: deriveUserAccessLockKey(member), mode: 'ExclusiveLock', granted: true })
      // A user that is not a member was not read ahead: the work asking for it gives the plan up.
      const stranger = await bareUser()
      await expect(withAuthorizationInputTransaction({ intent: 'DELETE_ROLE', roleIds: [roleId] }, async (tx) => {
        await tx.acquire({ admissionUserIds: [stranger] })
      }, { lateUsers: { limit: 5 } })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_STALE', status: 409, reason: 'late_users_changed' })
    } finally {
      await pool.query('DELETE FROM user_roles WHERE role_id = $1', [roleId])
      await pool.query('DELETE FROM roles WHERE id = $1', [roleId])
    }
  })

  it('the recycle sweep writes the watermark of a purged account that has none or only one older than its purge, and leaves a current one and a live account alone', async () => {
    const [missing, placeholder, stale, current, live] = await Promise.all([bareUser(), bareUser(), bareUser(), bareUser(), bareUser()])
    await pool.query(
      `UPDATE users SET is_active = false, deleted_at = now() - interval '2 hours', purged_at = now() - interval '1 hour' WHERE id = ANY($1::text[])`,
      [[missing, placeholder, stale, current]],
    )
    await pool.query(
      `INSERT INTO user_session_revocations(user_id, revoked_after, updated_at, updated_by, reason) VALUES
         ($1, TIMESTAMPTZ '1970-01-01 00:00:00+00', now(), 'seed', 'placeholder'),
         ($2, now() - interval '3 hours', now(), 'seed', 'before-purge'),
         ($3, now() - interval '10 minutes', now(), 'seed', 'after-purge')`,
      [placeholder, stale, current],
    )
    const ours = [missing, placeholder, stale, current, live]
    const open = async (): Promise<string[]> => (await listPurgedUsersWithoutWatermark({ query: (sql, params) => pool.query(sql, params) }, 100_000)).filter((id) => ours.includes(id)).sort()
    expect(await open()).toEqual([missing, placeholder, stale].sort())

    // A sweep is bounded: repeat it until none of these accounts is left open.
    for (let sweep = 0; sweep < 50 && (await open()).length > 0; sweep += 1) await completePurgedUserWatermarks()
    expect(await open()).toEqual([])

    const rows = await pool.query(
      `SELECT u.id, r.reason, r.updated_by, r.revoked_after >= u.purged_at AS covers
         FROM users u LEFT JOIN user_session_revocations r ON r.user_id = u.id
        WHERE u.id = ANY($1::text[])`,
      [ours],
    )
    const byId = new Map(rows.rows.map((row) => [String(row.id), row]))
    for (const id of [missing, placeholder, stale]) {
      expect(byId.get(id)).toMatchObject({ reason: 'user-purged', updated_by: 'system:user-recycle', covers: true })
    }
    // A watermark written after the purge is not rewritten, and a live account gets none.
    expect(byId.get(current)).toMatchObject({ reason: 'after-purge', updated_by: 'seed', covers: true })
    expect(byId.get(live)).toMatchObject({ reason: null, updated_by: null })
    // The watermark of a purged account covers every token, whenever it was issued before the sweep.
    expect(await isUserSessionRevoked(missing, Math.floor(Date.now() / 1000) - 5)).toBe(true)
  })

  it('a writer that opens its own transaction inside one that holds the key of the same user is refused at once; the outer transaction goes on and commits', async () => {
    const user = await bareUser()
    const started = Date.now()
    const outcome = await transaction(async (client) => {
      await declareUserAccess(client, { exclusive: [user] })
      const refusal = await revokeUserSessions(user, { updatedBy: 'seed', reason: 'inside-own-writer' }).catch((error: unknown) => error)
      // The outer transaction is still usable after the refusal.
      await client.query('UPDATE users SET name = $2 WHERE id = $1', [user, 'kept'])
      return refusal
    })
    expect(outcome).toBeInstanceOf(UserAccessSelfWaitError)
    expect(Date.now() - started).toBeLessThan(3000)
    expect((await pool.query('SELECT name FROM users WHERE id = $1', [user])).rows[0].name).toBe('kept')
    expect((await pool.query('SELECT count(*)::int AS n FROM user_session_revocations WHERE user_id = $1', [user])).rows[0].n).toBe(0)
    // After the outer transaction the same writer is served.
    await expect(revokeUserSessions(user, { updatedBy: 'seed', reason: 'after' })).resolves.toMatchObject({ reason: 'after' })
    // A reader of another user inside a writer is not refused.
    const other = await bareUser()
    await transaction(async (client) => {
      await declareUserAccess(client, { exclusive: [user] })
      await expect(revokeUserSessions(other, { updatedBy: 'seed', reason: 'other-user' })).resolves.toMatchObject({ reason: 'other-user' })
    })
  })

  it('a transaction still running at the deadline of its declaration is ended: its server process is gone, its key is free and nothing it wrote is kept', async () => {
    const user = await bareUser()
    let pid = 0
    const started = Date.now()
    const outcome = await transaction(async (client) => {
      await declareUserAccess(client, { exclusive: [user] }, { deadlineAt: Date.now() + 400 })
      pid = Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      await client.query('UPDATE users SET name = $2 WHERE id = $1', [user, 'not-kept'])
      await client.query('SELECT pg_sleep(20)')
      return 'finished'
    }).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(UserAccessDeadlineError)
    expect(isUserAccessBusyError(outcome)).toBe(true)
    // Ended by the deadline and the witness, not by the sleep.
    expect(Date.now() - started).toBeLessThan(8000)
    expect(pid).toBeGreaterThan(0)
    expect((await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n).toBe(0)
    expect(await advisoryLocksOf(pid)).toEqual([])
    expect((await pool.query('SELECT name FROM users WHERE id = $1', [user])).rows[0].name).not.toBe('not-kept')
    // The key is free: another writer of the same user is served at once.
    const again = Date.now()
    await transaction(async (client) => { await declareUserAccess(client, { exclusive: [user] }, { deadlineAt: Date.now() + 3000 }) })
    expect(Date.now() - again).toBeLessThan(1500)
  })

  it('leaves no pooled connection in a transaction', async () => {
    const internal = poolManager.get().getInternalPool() as unknown as { totalCount: number; idleCount: number; waitingCount: number } | null
    if (internal) {
      expect(internal.waitingCount).toBe(0)
      expect(internal.idleCount).toBe(internal.totalCount)
    }
    const stuck = await pool.query(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND classid IN ($1::oid, $2::oid)`,
      [USER_ACCESS_LOCK_NAMESPACE, USER_BATCH_NAMESPACE],
    )
    expect(stuck.rows[0].n).toBe(0)
  })
})
