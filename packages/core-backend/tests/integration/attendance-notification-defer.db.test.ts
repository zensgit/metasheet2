/**
 * Delivery worker: deferred channel results and lease headroom (real PostgreSQL).
 *
 * Invariants:
 *   1. A deferred result returns the row to `pending` with `next_attempt_at = now + clamp(deferMs)`,
 *      gives back the attempt the claim took, and clears the claim.
 *   2. The write is a compare-and-set on status 'sending' + claim worker + attempt count: a worker
 *      that lost its lease writes nothing.
 *   3. A row still deferred more than two hours after creation ends as `skipped` (`<error>_expired`).
 *   4. A channel that declares `maxSendDurationMs` is not sent to once less than that remains of the
 *      batch lease; the row is deferred instead, so a re-claimed row is never sent a second time by the
 *      slow batch.
 *   5. Other results (retryable, permanent, skip, unknown outcome) and channels that declare nothing
 *      behave as before.
 *   6. Quiet hours without a named zone lie on each organization's own clock (company timezone, else the
 *      business timezone). While an organization is inside its window no column of its rows changes, and its
 *      rows take no place in the batch of the others; after the window they are sent.
 *
 * The worker's claim is not scoped to an organisation, so every case clears this file's rows first.
 * Integration files run one at a time (serial config), so no other suite holds due rows meanwhile.
 */
import { randomUUID } from 'crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { pool } from '../../src/db/pg'
import {
  AttendanceNotificationDeliveryWorker,
  type AttendanceDeliveryChannel,
  type AttendanceDeliveryChannelResult,
  type AttendanceDeliveryMessage,
  type AttendanceNotificationDeliveryQuery,
  type AttendanceNotificationDeliveryWorkerOptions,
} from '../../src/services/AttendanceNotificationDeliveryWorker'

const EXPECT_DB = process.env.EXPECT_DB === '1'
const itIfExpectDb = EXPECT_DB ? it : it.skip
itIfExpectDb('sentinel: a database-expected run has DATABASE_URL', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip
const q = (sql: string, params?: unknown[]) => pool!.query(sql, params)
const query = q as unknown as AttendanceNotificationDeliveryQuery

const ORG = `org_defer_${Date.now()}`
const CHANNEL = `defer_test_${Date.now()}`
const MINUTE = 60_000

interface Row {
  status: string
  attempt_count: number
  claim_worker_id: string | null
  claim_expires_at: string | null
  last_error: string | null
  next_attempt_at: Date
}

async function clearRows() {
  await q(`DELETE FROM attendance_notification_deliveries WHERE org_id = $1`, [ORG])
}

async function seed(opts: { attemptCount?: number; createdAgoMs?: number } = {}): Promise<string> {
  const res = await q(
    `INSERT INTO attendance_notification_deliveries
       (org_id, source_type, source_id, source_key, recipient_user_id, recipient_role, channel,
        status, attempt_count, next_attempt_at, created_at, payload)
     VALUES
       ($1, 'test', NULL, $2, 'user_x', 'employee', $3,
        'pending', $4, NOW() - interval '1 minute', NOW() - ($5::int * interval '1 millisecond'), '{}'::jsonb)
     RETURNING id::text AS id`,
    [ORG, `sk_${randomUUID()}`, CHANNEL, opts.attemptCount ?? 0, opts.createdAgoMs ?? MINUTE],
  )
  return (res.rows[0] as { id: string }).id
}

async function readRow(id: string): Promise<Row> {
  const res = await q(
    `SELECT status, attempt_count, claim_worker_id, claim_expires_at::text AS claim_expires_at,
            last_error, next_attempt_at
       FROM attendance_notification_deliveries WHERE id = $1::uuid`,
    [id],
  )
  return res.rows[0] as Row
}

function makeChannel(
  respond: (message: AttendanceDeliveryMessage, calls: string[]) => Promise<AttendanceDeliveryChannelResult>,
  extra: Partial<AttendanceDeliveryChannel> = {},
) {
  const calls: string[] = []
  const channel: AttendanceDeliveryChannel = {
    name: CHANNEL,
    async send(message) {
      calls.push(message.id)
      return respond(message, calls)
    },
    ...extra,
  }
  return { channel, calls }
}

function makeWorker(
  channel: AttendanceDeliveryChannel,
  opts: Pick<AttendanceNotificationDeliveryWorkerOptions, 'now' | 'leaseMs' | 'maxAttempts' | 'batchSize' | 'query' | 'quietHours'> = {},
) {
  return new AttendanceNotificationDeliveryWorker({
    enforceSessionOrg: false,
    query,
    channels: [channel],
    quietHours: null,
    workerId: `defer-worker-${randomUUID()}`,
    ...opts,
  })
}

const defer = (deferMs: number, error = 'test_paced'): AttendanceDeliveryChannelResult => ({ ok: false, defer: true, deferMs, error })

describeIfDb('delivery worker deferral and lease headroom (real DB)', () => {
  afterAll(async () => {
    await clearRows().catch(() => {})
  })

  it('a deferred result returns the row to pending, restores the attempt and schedules next_attempt_at', async () => {
    await clearRows()
    const id = await seed({ attemptCount: 0 })
    const { channel } = makeChannel(async () => defer(30_000))
    const before = Date.now()
    const outcome = await makeWorker(channel).runBatch()
    const after = Date.now()

    expect(outcome).toMatchObject({ claimed: 1, deferred: 1, failed: 0, retrying: 0, skipped: 0 })
    const row = await readRow(id)
    expect(row.status).toBe('pending')
    expect(row.attempt_count).toBe(0)
    expect(row.claim_worker_id).toBeNull()
    expect(row.claim_expires_at).toBeNull()
    expect(row.last_error).toBe('test_paced')
    expect(row.next_attempt_at.getTime()).toBeGreaterThanOrEqual(before + 30_000 - 1)
    expect(row.next_attempt_at.getTime()).toBeLessThanOrEqual(after + 30_000 + 1)
  })

  it('a deferral does not spend the attempt ceiling', async () => {
    await clearRows()
    const id = await seed({ attemptCount: 4 })
    const { channel } = makeChannel(async () => defer(5_000))
    const outcome = await makeWorker(channel, { maxAttempts: 5 }).runBatch()
    expect(outcome.failed).toBe(0)
    const row = await readRow(id)
    expect(row.status).toBe('pending')
    expect(row.attempt_count).toBe(4)
  })

  it('a worker that lost its lease writes nothing', async () => {
    await clearRows()
    const id = await seed()
    const { channel } = makeChannel(async (message) => {
      await q(
        `UPDATE attendance_notification_deliveries
            SET claim_worker_id = 'other-worker', attempt_count = attempt_count + 1
          WHERE id = $1::uuid`,
        [message.id],
      )
      return defer(30_000)
    })
    const outcome = await makeWorker(channel).runBatch()
    expect(outcome.lostLease).toBe(1)
    expect(outcome.deferred).toBeUndefined()
    const row = await readRow(id)
    expect(row.status).toBe('sending')
    expect(row.claim_worker_id).toBe('other-worker')
    expect(row.attempt_count).toBe(2)
    expect(row.last_error).toBeNull()
  })

  it('a row deferred past two hours from creation ends as skipped; one inside the window stays pending', async () => {
    await clearRows()
    const old = await seed({ createdAgoMs: 2 * 60 * MINUTE + MINUTE })
    const fresh = await seed({ createdAgoMs: 2 * 60 * MINUTE - MINUTE })
    const { channel } = makeChannel(async () => defer(30_000, 'test_paced'))
    const outcome = await makeWorker(channel).runBatch()
    expect(outcome).toMatchObject({ claimed: 2, skipped: 1, deferred: 1, failed: 0 })
    expect((await readRow(old)).status).toBe('skipped')
    expect((await readRow(old)).last_error).toBe('test_paced_expired')
    expect((await readRow(fresh)).status).toBe('pending')
    expect((await readRow(fresh)).attempt_count).toBe(0)
  })

  it('less than maxSendDurationMs of lease left: the row is deferred and no send starts', async () => {
    await clearRows()
    const a = await seed()
    const b = await seed()
    const base = Date.now()
    const clock = { ms: base }
    const { channel, calls } = makeChannel(async () => {
      clock.ms += 50_000
      return { ok: true }
    }, { maxSendDurationMs: 12_000 })
    const outcome = await makeWorker(channel, { now: () => new Date(clock.ms), leaseMs: 60_000 }).runBatch()

    expect(calls).toHaveLength(1)
    expect(outcome).toMatchObject({ claimed: 2, sent: 1, deferred: 1 })
    const rows = [await readRow(a), await readRow(b)]
    expect(rows.map((r) => r.status).sort()).toEqual(['pending', 'sent'])
    const deferred = rows.find((r) => r.status === 'pending')!
    expect(deferred.attempt_count).toBe(0)
    expect(deferred.last_error).toBe('attendance_delivery_lease_margin_insufficient')
  })

  it('a slow batch whose lease expired sends no row that another worker re-claimed', async () => {
    await clearRows()
    await seed()
    await seed()
    const base = Date.now()
    const clockA = { ms: base }
    const clockB = { ms: base + 6_000 }
    const sendsById = new Map<string, number>()
    let first: string | null = null
    let runB: (() => Promise<unknown>) | null = null
    const { channel } = makeChannel(async (message) => {
      sendsById.set(message.id, (sendsById.get(message.id) ?? 0) + 1)
      if (first === null) {
        first = message.id
        clockA.ms += 4_000 // 1 s of the 5 s lease remains for the second row
        clockB.ms = base + 6_000 // the lease has now expired for another worker
        await runB!()
      }
      return { ok: true }
    }, { maxSendDurationMs: 2_000 })
    const workerA = makeWorker(channel, { now: () => new Date(clockA.ms), leaseMs: 5_000 })
    const workerB = makeWorker(channel, { now: () => new Date(clockB.ms), leaseMs: 5_000 })
    runB = () => workerB.runBatch()

    await workerA.runBatch()

    const otherId = [...sendsById.keys()].find((id) => id !== first)!
    expect(otherId).toBeDefined()
    expect(sendsById.get(otherId)).toBe(1)
  })

  it('results other than a deferral keep their classification', async () => {
    const cases: Array<[AttendanceDeliveryChannelResult, string, number]> = [
      [{ ok: false, retryable: true, error: 'boom' }, 'retrying', 1],
      [{ ok: false, retryable: false, error: 'boom' }, 'failed', 1],
      [{ ok: false, retryable: false, skip: true, error: 'no_identity' }, 'skipped', 1],
      [{ ok: false, retryable: false, outcomeUnknown: true, error: 'lost' }, 'outcome_unknown', 1],
      [{ ok: true }, 'sent', 1],
    ]
    for (const [result, status, attempts] of cases) {
      await clearRows()
      const id = await seed()
      const { channel } = makeChannel(async () => result)
      const outcome = await makeWorker(channel, { now: () => new Date(Date.now() + 10 * MINUTE), leaseMs: 5_000 }).runBatch()
      expect(outcome.deferred).toBeUndefined()
      const row = await readRow(id)
      expect(row.status).toBe(status)
      expect(row.attempt_count).toBe(attempts)
    }
  })
})

describeIfDb('quiet hours on the clock of each company (real DB)', () => {
  // All instants lie before the real clock, so rows of other suites (due at their own "now") stay out.
  const NY = `${ORG}_ny`
  const SH = `${ORG}_sh`
  const PLACEHOLDER = `${ORG}_utc`
  const NO_RULE = `${ORG}_none`
  const ORGS = [NY, SH, PLACEHOLDER, NO_RULE]

  const at = (iso: string) => new Date(iso)
  const minutesBefore = (instant: Date, minutes: number) => new Date(instant.getTime() - minutes * MINUTE)

  async function clearOrgs() {
    await q(`DELETE FROM attendance_notification_deliveries WHERE org_id = ANY($1::text[])`, [ORGS])
  }

  /** One due row. `status` 'sending' stands for a claim whose lease has expired. */
  async function seedDue(orgId: string, dueAt: Date, status: 'pending' | 'retrying' | 'sending' = 'pending'): Promise<string> {
    const sending = status === 'sending'
    const res = await q(
      `INSERT INTO attendance_notification_deliveries
         (org_id, source_type, source_id, source_key, recipient_user_id, recipient_role, channel, status,
          attempt_count, last_error, next_attempt_at, claim_expires_at, claimed_at, claim_worker_id,
          created_at, updated_at, payload)
       VALUES ($1, 'test', NULL, $2, 'user_x', 'employee', $3, $4, $5, $6, $7, $8, $8, $9, $7, $7, '{}'::jsonb)
       RETURNING id::text AS id`,
      [orgId, `sk_${randomUUID()}`, CHANNEL, status, status === 'pending' ? 0 : 2,
        status === 'retrying' ? 'earlier failure' : null, dueAt, sending ? dueAt : null, sending ? 'gone-worker' : null],
    )
    return (res.rows[0] as { id: string }).id
  }

  /** Every column of the organization's rows, as text. */
  async function snapshot(orgId: string): Promise<string[]> {
    const res = await q(
      `SELECT to_jsonb(d)::text AS row FROM attendance_notification_deliveries d WHERE org_id = $1 ORDER BY id`,
      [orgId],
    )
    return (res.rows as Array<{ row: string }>).map(({ row }) => row)
  }

  /** The worker takes its quiet hours from the environment, as the scheduler job does. */
  function quietWorker(opts: { batchSize?: number; query?: AttendanceNotificationDeliveryQuery } = {}) {
    const clock = { now: at('2026-01-15T12:00:00Z') }
    const sent: AttendanceDeliveryMessage[] = []
    const { channel } = makeChannel(async (message) => { sent.push(message); return { ok: true } })
    const worker = makeWorker(channel, { now: () => clock.now, quietHours: undefined, ...opts })
    const tick = async (instant: Date) => {
      clock.now = instant
      const from = sent.length
      const result = await worker.runBatch()
      return { result, sent: sent.slice(from) }
    }
    return { tick }
  }

  beforeAll(async () => {
    for (const [orgId, timezone] of [[NY, 'America/New_York'], [SH, 'Asia/Shanghai'], [PLACEHOLDER, 'UTC']]) {
      await q(`INSERT INTO attendance_rules (org_id, name, timezone, is_default) VALUES ($1, 'default', $2, true)`, [orgId, timezone])
      // Not the default rule: its zone has no meaning for the company.
      await q(`INSERT INTO attendance_rules (org_id, name, timezone, is_default) VALUES ($1, 'other', 'Pacific/Auckland', false)`, [orgId])
    }
  })

  beforeEach(async () => {
    await clearRows()
    await clearOrgs()
    vi.stubEnv('ATTENDANCE_NOTIFICATION_QUIET_HOURS', '22:00-08:00')
    vi.stubEnv('ATTENDANCE_NOTIFICATION_QUIET_HOURS_TZ', '')
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Europe/Athens')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    await clearOrgs().catch(() => {})
    await q(`DELETE FROM attendance_rules WHERE org_id = ANY($1::text[])`, [ORGS]).catch(() => {})
  })

  // January: New York UTC-5, Athens (business timezone here) UTC+2, Shanghai UTC+8. At 07:00Z it would also
  // be quiet in UTC, so the organization with the `UTC` placeholder shows that it is judged by Athens.
  it.each([
    ['New York', '2026-01-15T07:00:00Z', [NY]],
    ['Shanghai', '2026-01-15T16:00:00Z', [SH]],
    ['the companies without a zone', '2026-01-15T01:00:00Z', [PLACEHOLDER, NO_RULE]],
  ])('one tick, quiet only for %s: those rows keep every column, all others are sent', async (_name, iso, quiet) => {
    const now = at(iso)
    for (const orgId of ORGS) {
      await seedDue(orgId, minutesBefore(now, 30))
      await seedDue(orgId, minutesBefore(now, 20), 'retrying')
      await seedDue(orgId, minutesBefore(now, 10), 'sending')
    }
    const before = new Map<string, string[]>()
    for (const orgId of quiet) before.set(orgId, await snapshot(orgId))
    const awake = ORGS.filter((orgId) => !quiet.includes(orgId))

    const { result, sent } = await quietWorker().tick(now)

    expect(sent.map(({ orgId }) => orgId).sort()).toEqual(awake.flatMap((orgId) => [orgId, orgId, orgId]).sort())
    expect(result).toEqual({ claimed: awake.length * 3, sent: awake.length * 3, retrying: 0, failed: 0, skipped: 0 })
    for (const orgId of quiet) expect(await snapshot(orgId)).toEqual(before.get(orgId))
  })

  it('without a business timezone setting, a company without a zone keeps the hours it had before', async () => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', '')
    for (const [iso, sentOrgs] of [
      ['2026-01-15T16:00:00Z', [NY]], // midnight in the built-in business timezone, the same as Shanghai
      ['2026-01-15T07:00:00Z', [NO_RULE, PLACEHOLDER, SH].sort()],
    ] as const) {
      await clearOrgs()
      for (const orgId of ORGS) await seedDue(orgId, minutesBefore(at(iso), 5))
      const { sent } = await quietWorker().tick(at(iso))
      expect(sent.map(({ orgId }) => orgId).sort()).toEqual(sentOrgs)
    }
  })

  it('held rows that are older and more than one batch hold nobody up, and are sent oldest first after the window', async () => {
    const held: string[] = []
    const night = at('2026-01-15T07:00:00Z') // 02:00 in New York, 15:00 in Shanghai
    for (let i = 0; i < 5; i += 1) held.push(await seedDue(NY, minutesBefore(night, 60 - i)))
    for (let i = 0; i < 3; i += 1) await seedDue(SH, minutesBefore(night, 5 - i))
    const before = await snapshot(NY)
    const { tick } = quietWorker({ batchSize: 2 })

    expect((await tick(night)).sent.map(({ orgId }) => orgId)).toEqual([SH, SH])
    expect((await tick(night)).sent.map(({ orgId }) => orgId)).toEqual([SH])
    // The end minute belongs to the window: 08:00:59 is still quiet.
    expect((await tick(at('2026-01-15T13:00:59Z'))).result.claimed).toBe(0)
    expect(await snapshot(NY)).toEqual(before)

    const first = await tick(at('2026-01-15T13:01:00Z'))
    expect(first.sent.map(({ id }) => id).sort()).toEqual(held.slice(0, 2).sort())
    const second = await tick(at('2026-01-15T13:02:00Z'))
    expect(second.sent.map(({ id }) => id).sort()).toEqual(held.slice(2, 4).sort())
    const third = await tick(at('2026-01-15T13:03:00Z'))
    expect(third.sent.map(({ id }) => id)).toEqual(held.slice(4))
    for (const id of held) expect(await readRow(id)).toMatchObject({ status: 'sent', attempt_count: 1, last_error: null })
  })

  // New York: the clock jumps from 02:00 to 03:00 on 8 March 2026 and from 02:00 back to 01:00 on 1 November.
  it.each([
    ['across midnight, the evening before', '22:00-08:00', '2026-03-07T12:30:00Z', true], // 07:30, winter time
    ['across midnight, last minute of the shorter night', '22:00-08:00', '2026-03-08T12:00:59Z', true], // 08:00:59
    ['across midnight, first minute after the shorter night', '22:00-08:00', '2026-03-08T12:01:00Z', false], // 08:01
    ['end inside the skipped hour, before the jump', '22:00-02:30', '2026-03-08T06:59:59Z', true], // 01:59:59
    ['end inside the skipped hour, after the jump', '22:00-02:30', '2026-03-08T07:00:00Z', false], // 03:00
    ['across midnight, before the longer night', '22:00-08:00', '2026-11-01T01:59:59Z', false], // 21:59:59
    ['across midnight, start of the longer night', '22:00-08:00', '2026-11-01T02:00:00Z', true], // 22:00
    ['across midnight, the added hour', '22:00-08:00', '2026-11-01T12:30:00Z', true], // 07:30, winter time
    ['across midnight, after the longer night', '22:00-08:00', '2026-11-01T13:01:00Z', false], // 08:01
    ['end inside the repeated hour, first pass', '22:00-01:30', '2026-11-01T05:31:00Z', false], // 01:31, summer time
    ['end inside the repeated hour, second pass', '22:00-01:30', '2026-11-01T06:00:00Z', true], // 01:00, winter time
    ['within one day', '09:00-17:00', '2026-11-01T14:00:00Z', true], // 09:00, winter time
  ])('New York window %s (%s at %s): waits = %s', async (_name, window, iso, waits) => {
    vi.stubEnv('ATTENDANCE_NOTIFICATION_QUIET_HOURS', window)
    const id = await seedDue(NY, minutesBefore(at(iso), 1))
    const { result } = await quietWorker().tick(at(iso))
    expect(result.claimed).toBe(waits ? 0 : 1)
    expect(await readRow(id)).toMatchObject(waits ? { status: 'pending', attempt_count: 0 } : { status: 'sent', attempt_count: 1 })
  })

  it('a failed zone read uses the business timezone for that tick; nothing stops and nothing is lost', async () => {
    let fail = true
    const failing = (async (sql: string, params?: unknown[]) => {
      if (fail && /FROM attendance_rules/.test(sql)) return q('SELECT timezone FROM attendance_rules_unreadable')
      return q(sql, params)
    }) as unknown as AttendanceNotificationDeliveryQuery
    const { tick } = quietWorker({ query: failing })
    const athensNight = at('2026-01-15T01:00:00Z') // 20:00 in New York, 09:00 in Shanghai
    for (const orgId of ORGS) await seedDue(orgId, minutesBefore(athensNight, 5))
    const before = await Promise.all(ORGS.map(snapshot))

    expect((await tick(athensNight)).result).toEqual({ claimed: 0, sent: 0, retrying: 0, failed: 0, skipped: 0 })
    expect(await Promise.all(ORGS.map(snapshot))).toEqual(before)

    fail = false
    expect((await tick(athensNight)).sent.map(({ orgId }) => orgId).sort()).toEqual([NY, SH].sort())

    fail = true
    const athensMorning = at('2026-01-15T07:00:00Z') // 02:00 in New York
    await seedDue(NY, minutesBefore(athensMorning, 5))
    expect((await tick(athensMorning)).sent.map(({ orgId }) => orgId).sort()).toEqual([NO_RULE, NY, PLACEHOLDER].sort())
  })

  it('a named zone stays one window for every organization: all wait together, all are sent together', async () => {
    vi.stubEnv('ATTENDANCE_NOTIFICATION_QUIET_HOURS_TZ', 'America/New_York')
    const night = at('2026-01-15T07:00:00Z')
    for (const orgId of ORGS) await seedDue(orgId, minutesBefore(night, 5))
    const before = await Promise.all(ORGS.map(snapshot))
    const { tick } = quietWorker()
    expect((await tick(night)).result.claimed).toBe(0)
    expect(await Promise.all(ORGS.map(snapshot))).toEqual(before)
    // Midnight in Shanghai: with a named zone that does not matter.
    expect((await tick(at('2026-01-15T16:00:00Z'))).sent.map(({ orgId }) => orgId).sort()).toEqual([...ORGS].sort())
  })
})
