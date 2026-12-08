import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
const require = createRequire(import.meta.url)
const {
  planReduction,
  applyShorteningReduction,
  reverseCompTimeShorteningRemainder,
} = require('../../../../plugins/plugin-attendance/lib/comp-time-shortening-ledger.cjs')
const {
  launchShortening,
  readShortening,
  decideShortening,
} = require('../../../../plugins/plugin-attendance/lib/comp-time-shortening-service.cjs')

const lot = (id: string, deducted: number, processed = 0, extra = {}) => ({
  balance_id: id,
  deduction_event_id: 'deduct-' + id,
  delta_minutes: -deducted,
  processed,
  remaining_minutes: 480 - deducted + processed,
  amount_minutes: 480,
  status: 'active',
  expired: false,
  ...extra,
})
const parts = (
  plan: Array<{
    lot: { balance_id: string }
    returned: number
    expired: number
  }>,
) =>
  plan.map((row) => ({
    id: row.lot.balance_id,
    returned: row.returned,
    expired: row.expired,
  }))
const input = {
  orgId: 'org-a',
  userId: 'employee-a',
  requestId: '00000000-0000-4000-8000-000000000001',
  revisionId: '00000000-0000-4000-8000-000000000002',
  baselineMinutes: 120,
  originalMinutes: 120,
  proposedMinutes: 60,
}
afterEach(() => vi.unstubAllEnvs())

describe('comp-time shortening allocation from immutable original deductions', () => {
  it('retains the original earliest-expiring consumed lots and returns the tail first', () => {
    const lots = [lot('earlier', 80), lot('later', 40)]
    const before = structuredClone(lots)
    expect(parts(planReduction(lots, 60))).toEqual([
      { id: 'later', returned: 40, expired: 0 },
      { id: 'earlier', returned: 20, expired: 0 },
    ])
    expect(lots).toEqual(before)
  })
  it('accounts an expired portion without reviving it or reallocating its return to a live lot', () => {
    expect(
      parts(
        planReduction(
          [
            lot('earlier', 80),
            lot('later', 40, 0, {
              expired: true,
              status: 'expired',
              remaining_minutes: 0,
            }),
          ],
          60,
        ),
      ),
    ).toEqual([
      { id: 'later', returned: 0, expired: 40 },
      { id: 'earlier', returned: 20, expired: 0 },
    ])
  })
  it('subtracts previously returned AND expired portions before another shortening or final cancellation', () => {
    const lots = [
      lot('earlier', 80, 20),
      lot('later', 40, 40, { expired: true }),
    ]
    expect(parts(planReduction(lots, 30))).toEqual([
      { id: 'earlier', returned: 30, expired: 0 },
    ])
    const final = [
      lot('earlier', 80, 50),
      lot('later', 40, 40, { expired: true }),
    ]
    expect(parts(planReduction(final, 30))).toEqual([
      { id: 'earlier', returned: 30, expired: 0 },
    ])
  })
  it('never restores another document consumption merely because it created lot headroom', () => {
    expect(
      parts(
        planReduction([lot('shared', 120, 90, { remaining_minutes: 100 })], 30),
      ),
    ).toEqual([{ id: 'shared', returned: 30, expired: 0 }])
    expect(() =>
      planReduction([lot('shared', 120, 90, { remaining_minutes: 100 })], 31),
    ).toThrow('COMP_TIME_SHORTENING_LEDGER_CONFLICT')
  })
  it('aggregates headroom when legacy history contains two deduction events for the same lot', () => {
    const rows = [
      lot('shared', 60, 0, { remaining_minutes: 390 }),
      lot('shared', 60, 0, { remaining_minutes: 390 }),
    ]
    expect(() => planReduction(rows, 100)).toThrow(
      'COMP_TIME_SHORTENING_LEDGER_CONFLICT',
    )
    expect(parts(planReduction(rows, 90))).toEqual([
      { id: 'shared', returned: 60, expired: 0 },
      { id: 'shared', returned: 30, expired: 0 },
    ])
  })
  it.each([-1, 1.5, '60', NaN])(
    'refuses an invalid allocation amount %s',
    (minutes) => {
      expect(() => planReduction([lot('a', 120)], minutes)).toThrow(
        'COMP_TIME_SHORTENING_LEDGER_CONFLICT',
      )
    },
  )
  it('refuses over-processed deductions and impossible live headroom instead of silently capping a credit', () => {
    expect(() => planReduction([lot('a', 120, 121)], 1)).toThrow(
      'COMP_TIME_SHORTENING_LEDGER_CONFLICT',
    )
    expect(() =>
      planReduction([lot('a', 120, 0, { remaining_minutes: 479 })], 60),
    ).toThrow('COMP_TIME_SHORTENING_LEDGER_CONFLICT')
  })
  it('seals a revision receipt per original event before crediting and keeps final-cancel source ids distinct', async () => {
    const query = vi.fn(async (sql: string) =>
      sql.includes('SELECT e.id') ? [lot('a', 120)] : [],
    )
    expect(await applyShorteningReduction({ query }, input)).toEqual({
      returnedMinutes: 60,
      expiredMinutes: 0,
    })
    expect(query.mock.calls[0][0]).toContain(
      'ORDER BY b.expires_at ASC NULLS LAST,b.granted_at ASC,b.id ASC',
    )
    const calls = query.mock.calls as unknown as Array<[string, unknown[]]>
    expect(calls[1][0]).toContain(
      'INSERT INTO attendance_comp_time_shortening_receipts',
    )
    expect(calls[1][1].slice(1)).toEqual([
      'org-a',
      input.requestId,
      input.revisionId,
      'deduct-a',
      'a',
      60,
      0,
    ])
    expect(calls.at(-1)?.[1]).toEqual([
      'org-a',
      'employee-a',
      'a',
      60,
      undefined,
      'shortening:' + input.revisionId,
    ])
  })
  it('refuses ledger/source disagreement before any receipt or balance write', async () => {
    const query = vi.fn(async () => [lot('a', 119)])
    await expect(applyShorteningReduction({ query }, input)).rejects.toThrow(
      'COMP_TIME_SHORTENING_LEDGER_CONFLICT',
    )
    expect(query).toHaveBeenCalledTimes(1)
  })
  it('final cancellation credits only the original unprocessed remainder', async () => {
    const query = vi.fn(async (sql: string) =>
      sql.includes('SELECT e.id') ? [lot('a', 120, 90)] : [],
    )
    expect(await reverseCompTimeShorteningRemainder({ query }, input)).toEqual({
      reversed: 30,
      lots: 1,
      unrecoverableExpired: 0,
      alreadyReversed: false,
    })
    const calls = query.mock.calls as unknown as Array<[string, unknown[]]>
    expect(calls.at(-1)?.[1]).toEqual([
      'org-a',
      'employee-a',
      'a',
      30,
      undefined,
      input.requestId,
    ])
  })
  it('preserves the old terminal cancellation receipt on a replay', async () => {
    const query = vi.fn(async () => [{}])
    expect(await reverseCompTimeShorteningRemainder({ query }, input)).toEqual({
      reversed: 0,
      lots: 0,
      unrecoverableExpired: 0,
      alreadyReversed: true,
    })
    expect(query).toHaveBeenCalledTimes(1)
  })
})

describe('shortening service outer boundaries', () => {
  it.each(['launch', 'approve'] as const)(
    'returns the exact %s receipt before checking later cancellation or period changes',
    async (action) => {
      vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'true')
      const command = {
        ...input,
        operationId: input.revisionId,
        minutes: 60,
        expectedMinutes: 120,
        decision: 'approve',
        roundId: input.revisionId,
        fingerprint: 'a'.repeat(64),
      }
      const payload =
        action === 'launch'
          ? { expectedMinutes: 120, minutes: 60, requestId: input.requestId }
          : {
              comment: null,
              decision: 'approve',
              fingerprint: command.fingerprint,
              requestId: input.requestId,
              roundId: command.roundId,
            }
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex')
      const saved = {
        round: { id: command.roundId, status: 'applied' },
        canSubmit: false,
      }
      const query = vi.fn(async (sql: string) => {
        if (sql.includes('FROM users')) return [{ id: input.userId }]
        if (sql.includes('FROM attendance_requests'))
          return [
            {
              user_id: input.userId,
              status: 'cancelled',
              approval_instance_id: 'old-approval',
            },
          ]
        if (sql.includes('FROM approval_rounds'))
          return [{ engine_instance_id: 'old-engine', entitled: true }]
        if (sql.includes('FROM attendance_comp_time_shortening_commands'))
          return [
            {
              actor_id: input.userId,
              request_id: input.requestId,
              action,
              fingerprint,
              response_snapshot: saved,
            },
          ]
        throw new Error('mutable state must not be queried on a receipt replay')
      })
      const db = {
        transactionWithRolloutLock: async (
          _org: string,
          _mode: string,
          run: (tx: object) => Promise<unknown>,
        ) => run({ query }),
      }
      expect(
        await (action === 'launch'
          ? launchShortening(db, command)
          : decideShortening(db, command)),
      ).toEqual(saved)
      expect(
        query.mock.calls.every(
          ([sql]) => !sql.includes('attendance_payroll_cycles'),
        ),
      ).toBe(true)
    },
  )
  it('checks the launch owner before revealing payroll or original approval state', async () => {
    vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'true')
    const query = vi.fn(async (sql: string) =>
      sql.includes('FROM users')
        ? [{ id: input.userId }]
        : sql.includes('FROM attendance_requests')
          ? [{ user_id: 'other-owner' }]
          : [],
    )
    const db = {
      transactionWithRolloutLock: async (
        _org: string,
        _mode: string,
        run: (tx: object) => Promise<unknown>,
      ) => run({ query }),
    }
    await expect(
      launchShortening(db, {
        ...input,
        operationId: input.revisionId,
        minutes: 60,
        expectedMinutes: 120,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(query.mock.calls).toHaveLength(2)
    expect(
      query.mock.calls.every(
        ([sql]) => !sql.includes('attendance_payroll_cycles'),
      ),
    ).toBe(true)
  })
  it('checks entitlement to the named decision round before exposing payroll or document states', async () => {
    vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'true')
    const query = vi.fn(async (sql: string) =>
      sql.includes('FROM users')
        ? [{ id: input.userId }]
        : sql.includes('FROM attendance_requests')
          ? [{ user_id: 'other-owner', approval_instance_id: 'approval-a' }]
          : sql.includes('FROM approval_rounds')
            ? [{ engine_instance_id: 'engine-a', entitled: false }]
            : [],
    )
    const db = {
      transactionWithRolloutLock: async (
        _org: string,
        _mode: string,
        run: (tx: object) => Promise<unknown>,
      ) => run({ query }),
    }
    await expect(
      decideShortening(db, {
        ...input,
        operationId: input.revisionId,
        roundId: input.revisionId,
        fingerprint: 'a'.repeat(64),
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
    expect(query.mock.calls).toHaveLength(3)
    expect(
      query.mock.calls.every(
        ([sql]) => !sql.includes('attendance_payroll_cycles'),
      ),
    ).toBe(true)
  })
  it('keeps writes disabled even when only the separate preview flag is enabled', async () => {
    vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'false')
    const db = { query: vi.fn(), transactionWithRolloutLock: vi.fn() }
    await expect(readShortening(db, input)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    })
    expect(db.query).not.toHaveBeenCalled()
  })
  it('refuses to fall back to an uncoordinated transaction', async () => {
    vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'true')
    const db = { transaction: vi.fn() }
    await expect(
      launchShortening(db, {
        ...input,
        operationId: input.revisionId,
        minutes: 60,
        expectedMinutes: 120,
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'COMP_TIME_SHORTENING_LOCK_UNAVAILABLE',
    })
    expect(db.transaction).not.toHaveBeenCalled()
  })
  it.each([false, true])(
    'requires the caller-owned frozen-day check before creating a candidate (provided=%s)',
    async (provided) => {
      vi.stubEnv('ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED', 'true')
      const row = {
        id: input.requestId,
        org_id: input.orgId,
        user_id: input.userId,
        approval_instance_id: 'approval-a',
        status: 'approved',
        request_type: 'leave',
        work_date: '2031-06-12',
        requested_in_at: null,
        requested_out_at: null,
        metadata: { minutes: 120, leaveType: { code: 'comp_time' } },
      }
      const query = vi.fn(async (sql: string) => {
        if (sql.includes('FROM users')) return [{ id: input.userId }]
        if (sql.includes('FROM attendance_requests')) return [row]
        if (sql.includes('FROM approval_instances'))
          return [{ id: 'approval-a', org_id: input.orgId, status: 'approved' }]
        return []
      })
      const checkShorteningDay = vi.fn(async () => {
        throw Object.assign(new Error('COMP_TIME_SHORTENING_DAY_UNSUPPORTED'), {
          status: 409,
          code: 'COMP_TIME_SHORTENING_DAY_UNSUPPORTED',
        })
      })
      const tx = { query, ...(provided ? { checkShorteningDay } : {}) }
      const db = {
        transactionWithRolloutLock: async (
          _org: string,
          _mode: string,
          run: (tx: object) => Promise<unknown>,
        ) => run(tx),
      }
      await expect(
        launchShortening(db, {
          ...input,
          operationId: input.revisionId,
          minutes: 60,
          expectedMinutes: 120,
        }),
      ).rejects.toMatchObject({
        status: provided ? 409 : 503,
        code: provided
          ? 'COMP_TIME_SHORTENING_DAY_UNSUPPORTED'
          : 'COMP_TIME_SHORTENING_PROJECTION_UNAVAILABLE',
      })
      expect(
        query.mock.calls.every(
          ([sql]) => !/\b(INSERT|UPDATE attendance)\b/.test(sql),
        ),
      ).toBe(true)
      if (provided) expect(checkShorteningDay).toHaveBeenCalledWith(row)
    },
  )
})
