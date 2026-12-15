/**
 * The deadline entry of the authorization input transaction: it opens its own transaction, takes
 * every planned lock before `work` runs, hands `work` the connection of that very transaction, and
 * holds an absolute deadline for every plan.
 *
 * The transaction of key holders runs for real here, over a pool that records what it is given;
 * nothing connects to a database. Time is the clock of the test.
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/core/logger', () => ({ Logger: class { error = loggerError; warn = vi.fn(); info = vi.fn(); debug = vi.fn() } }))
const loggerError = vi.hoisted(() => vi.fn())
vi.mock('../../src/admin/authorization-operation-fence', () => ({
  acquireAuthorizationOperationFence: async (query: (sql: string) => Promise<unknown>) => { await query('SELECT authorization_operation_fence_test') },
}))

import { armUserAccessDeadline } from '../../src/auth/user-access-scope'
import { USER_ACCESS_WITNESS_STATEMENTS, UserAccessOutcomeUnknownError } from '../../src/auth/user-access-transaction'
import { runInsidePullSourceGate } from '../../src/directory/pull-source-gate-context'
import { poolManager } from '../../src/integration/db/connection-pool'
import {
  AUTHORIZATION_INPUT_DEADLINE_MAX_AHEAD_MS,
  AUTHORIZATION_INPUT_LATE_USER_READ,
  AUTHORIZATION_INPUT_STATEMENTS,
  AUTHORIZATION_OPERATION_DEADLINE_MS,
  AuthorizationInputUpgradeRequired,
  withAuthorizationInputDeadlineTransaction,
  withAuthorizationInputTransaction,
  type AuthorizationInputPlan,
} from '../../src/rbac/authorization-input-lock'

type Statement = { sql: string; params?: unknown[] }
type Connection = EventEmitter & { processID: number; connection?: { stream?: { destroy?: () => void } } }

/** One transaction of the pool: its own connection, and every statement it was given. */
type Opened = { raw: Connection | undefined; statements: Statement[]; destroyed: number; committing: boolean; ended: 'COMMIT' | 'ROLLBACK' | null }

const pool = {
  opened: [] as Opened[],
  /** Statements issued on the pool outside a transaction: the read ahead of a plan, and the witness. */
  outside: [] as Statement[],
  shape: {} as { withRaw?: boolean; withStream?: boolean; borrowedOverride?: boolean },
  /** COMMIT waits for the connection to end, as a COMMIT that no answer comes back for. */
  commitHangs: false,
  afterReturn: undefined as (() => void) | undefined,
}

const USER_ROW = /FROM users\s+WHERE id = \$1::text\s+FOR UPDATE/
const WAIT = 'SELECT wait_for_the_test'

vi.spyOn(poolManager.get(), 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
  pool.outside.push({ sql, params })
  if (sql === USER_ACCESS_WITNESS_STATEMENTS.present) return { rows: [{ present: false }], rowCount: 1 }
  return { rows: [], rowCount: 0 }
}) as never)

vi.spyOn(poolManager.get(), 'transaction').mockImplementation((async (handler: (client: unknown) => Promise<unknown>) => {
  const one: Opened = { raw: undefined, statements: [], destroyed: 0, committing: false, ended: null }
  let rejectPending: ((error: Error) => void) | undefined
  if (pool.shape.withRaw !== false) {
    const emitter = new EventEmitter() as Connection
    emitter.processID = 4000 + pool.opened.length
    if (pool.shape.withStream !== false) {
      // Like the driver: what waits on a connection that ends fails, and the end is reported as an error event.
      emitter.connection = { stream: { destroy: () => {
        one.destroyed += 1
        rejectPending?.(new Error('Connection terminated unexpectedly'))
        setImmediate(() => emitter.emit('error', new Error('Connection terminated unexpectedly')))
      } } }
    }
    one.raw = emitter
  }
  pool.opened.push(one)
  let borrowed = true
  const client = {
    __rawClient: one.raw,
    __isBorrowed: () => pool.shape.borrowedOverride ?? borrowed,
    query: (sql: string, params?: unknown[]) => new Promise<{ rows: Array<Record<string, unknown>>; rowCount: null }>((resolve, reject) => {
      one.statements.push({ sql, params })
      if (sql === WAIT) { rejectPending = reject; return }
      if (sql === AUTHORIZATION_INPUT_STATEMENTS.readTimeouts) return resolve({ rows: [{ lock_timeout: '0', statement_timeout: '30000' }], rowCount: null })
      if (sql === AUTHORIZATION_INPUT_STATEMENTS.isolationProbe) return resolve({ rows: [{ isolation: 'read committed' }], rowCount: null })
      if (USER_ROW.test(sql)) {
        return resolve({ rows: [{ id: params?.[0], name: null, email: null, username: null, mobile: null, activation_status: null, role: 'user', is_active: true, is_admin: false, permissions: [], deleted_at: null, purged_at: null }], rowCount: null })
      }
      if (/FROM roles\b/.test(sql)) return resolve({ rows: [{ id: 'r1' }], rowCount: null })
      resolve({ rows: [{ acquired: true, previous: '0' }], rowCount: null })
    }),
  }
  try {
    const value = await handler(client)
    one.committing = true
    if (pool.commitHangs) await new Promise<void>((_resolve, reject) => { rejectPending = reject })
    one.ended = 'COMMIT'
    return value
  } catch (error) {
    one.ended = 'ROLLBACK'
    throw error
  } finally {
    borrowed = false
    pool.afterReturn?.()
  }
}) as never)

const PLAN: AuthorizationInputPlan = { intent: 'REVOKE_DIRECT', userIds: ['u1'] }
const OPERATION: AuthorizationInputPlan = { intent: 'AUTHORIZATION_OPERATION', operation: { actorId: 'actor', clientOperationId: '00000000-0000-4000-8000-000000000001' }, userIds: ['actor'], admissionUserIds: ['actor'] }
const sqls = (one: Opened | undefined) => (one?.statements ?? []).map((statement) => statement.sql)
const locksOf = (list: readonly string[]) => list.filter((sql) => /pg_advisory|pg_try_advisory|FOR UPDATE|FOR SHARE|LOCK TABLE/i.test(sql))
/** What is left of the deadline, given to the database as the limit of every later wait and statement. */
const BOUND_BY_WHAT_IS_LEFT = /set_config\(name, LEAST\(\$1::int/
const RESTORE_FOUND_LOCK_TIMEOUT = "SELECT set_config('lock_timeout', $1, true)"
const witnessed = () => pool.outside.filter((statement) => statement.sql === USER_ACCESS_WITNESS_STATEMENTS.present)
const caught = (promise: Promise<unknown>): Promise<{ value?: unknown; error?: unknown }> => promise.then((value) => ({ value }), (error: unknown) => ({ error }))

beforeEach(() => {
  vi.useFakeTimers()
  pool.opened = []
  pool.outside = []
  pool.shape = {}
  pool.commitHangs = false
  pool.afterReturn = undefined
  loggerError.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the deadline entry: its own transaction, the locks first, then work with that connection', () => {
  it('opens one transaction, takes every planned lock, and only then runs work', async () => {
    let seenAtWork: string[] = []
    const value = await withAuthorizationInputDeadlineTransaction(PLAN, async () => {
      seenAtWork = sqls(pool.opened[0])
      return 'done'
    }, { deadlineAt: Date.now() + 60_000 })
    expect(value).toBe('done')
    expect(pool.opened).toHaveLength(1)
    expect(pool.opened[0].ended).toBe('COMMIT')
    // The key of the user, the world lock and the row of the user at the least, and all of them
    // before work: the transaction takes no lock after it.
    expect(locksOf(seenAtWork).length).toBeGreaterThanOrEqual(3)
    expect(seenAtWork.some((sql) => USER_ROW.test(sql))).toBe(true)
    expect(locksOf(sqls(pool.opened[0]))).toEqual(locksOf(seenAtWork))
  })

  it('hands work the connection of that very transaction, and the time it ends by', async () => {
    const deadlineAt = Date.now() + 60_000
    await withAuthorizationInputDeadlineTransaction(PLAN, async (tx, owned) => {
      expect(owned.rawClient).toBe(pool.opened[0].raw)
      expect(owned.deadlineAt).toBe(deadlineAt)
      expect(Object.isFrozen(owned)).toBe(true)
      expect(Object.keys(owned).sort()).toEqual(['deadlineAt', 'rawClient'])
      // A statement through the token lands on the same transaction.
      await tx.query('SELECT 1 AS through_the_token')
    }, { deadlineAt })
    expect(sqls(pool.opened[0])).toContain('SELECT 1 AS through_the_token')
  })

  it('work that is run again in a new transaction is handed the connection of the new one', async () => {
    const handed: unknown[] = []
    const deadlines: number[] = []
    const value = await withAuthorizationInputDeadlineTransaction({ intent: 'EDIT_ROLE_CONTENT', roleIds: ['r1'] }, async (tx, owned) => {
      handed.push(owned.rawClient)
      deadlines.push(owned.deadlineAt)
      if (tx.world === 'shared') throw new AuthorizationInputUpgradeRequired('the test asks for the exclusive world')
      return tx.world
    }, { deadlineAt: Date.now() + 60_000 })
    expect(value).toBe('exclusive')
    expect(pool.opened).toHaveLength(2)
    expect(pool.opened.map((one) => one.ended)).toEqual(['ROLLBACK', 'COMMIT'])
    expect(handed).toEqual([pool.opened[0].raw, pool.opened[1].raw])
    expect(handed[0]).not.toBe(handed[1])
    // The deadline is an absolute time: it does not start again with the second transaction.
    expect(deadlines[1]).toBe(deadlines[0])
  })

  it.each([
    ['no connection of its own', { withRaw: false }],
    ['a connection that cannot be ended', { withStream: false }],
  ])('a transaction with %s is refused: work is handed nothing else, and no lock is taken', async (_label, shape) => {
    pool.shape = shape
    const work = vi.fn(async () => 'ran')
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, work, { deadlineAt: Date.now() + 60_000 })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    expect(work).not.toHaveBeenCalled()
    expect(pool.opened).toHaveLength(1)
    expect(sqls(pool.opened[0])).toEqual([])
  })

  it('is refused inside the pull-source gate like the other entry, before anything is opened', async () => {
    const work = vi.fn(async () => 'ran')
    await expect(runInsidePullSourceGate(() => withAuthorizationInputDeadlineTransaction(PLAN, work, { deadlineAt: Date.now() + 60_000 }))).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    expect(work).not.toHaveBeenCalled()
    expect(pool.opened).toEqual([])
  })
})

describe('the deadline entry: what it accepts', () => {
  it.each([
    ['a transaction runner', { transaction: async () => 'replaced' }],
    ['a hook', { afterAcquire: async () => undefined }],
    ['a reader of the users a plan may add', { lateUsers: { read: async () => [] } }],
    ['a retry budget', { exclusive: { attempts: 1 } }],
    ['a key that is not a name', { [Symbol('anything')]: 1 }],
    ['an unknown key', { anything: 1 }],
  ])('%s among the options is refused before anything is opened', async (_label, extra) => {
    const work = vi.fn(async () => 'ran')
    const options = { deadlineAt: Date.now() + 60_000, ...extra } as never
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, work, options)).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    expect(pool.opened).toEqual([])
    expect(pool.outside).toEqual([])
    expect(work).not.toHaveBeenCalled()
  })

  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1700000000000'])('a deadline of %s is refused before anything is opened', async (deadlineAt) => {
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => 1, { deadlineAt } as never)).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    expect(pool.opened).toEqual([])
  })

  it('no options, and work that is not a function, are refused before anything is opened', async () => {
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => 1, undefined as never)).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => 1, null as never)).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, undefined as never, { deadlineAt: Date.now() + 60_000 })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID' })
    expect(pool.opened).toEqual([])
  })

  it('a deadline further ahead than a timer and an integer limit can hold is refused; the furthest one that fits is taken', async () => {
    await expect(
      withAuthorizationInputDeadlineTransaction(PLAN, async () => 1, { deadlineAt: Date.now() + AUTHORIZATION_INPUT_DEADLINE_MAX_AHEAD_MS + 1 }),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_PLAN_INVALID', status: 500, retryable: false, reason: 'deadline_too_far' })
    expect(pool.opened).toEqual([])
    expect(AUTHORIZATION_INPUT_DEADLINE_MAX_AHEAD_MS).toBe(2 ** 31 - 1)
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => 'taken', { deadlineAt: Date.now() + AUTHORIZATION_INPUT_DEADLINE_MAX_AHEAD_MS })).resolves.toBe('taken')
  })
})

describe('the deadline entry: the deadline holds for every plan', () => {
  it('an entry that starts past its deadline is busy: nothing is read ahead and nothing is opened', async () => {
    const work = vi.fn(async () => 'ran')
    // A plan that reads ahead, on the pool, the users it may add.
    const reading: AuthorizationInputPlan = { intent: 'DELETE_ROLE', roleIds: ['r1'] }
    for (const deadlineAt of [Date.now() - 1, Date.now()]) {
      await expect(withAuthorizationInputDeadlineTransaction(reading, work, { deadlineAt })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY', retryable: true })
    }
    expect(work).not.toHaveBeenCalled()
    expect(pool.opened).toEqual([])
    expect(pool.outside).toEqual([])
    // In time, the same plan makes that read and opens its transaction.
    await withAuthorizationInputDeadlineTransaction(reading, async () => 'ran', { deadlineAt: Date.now() + 60_000 })
    expect(pool.outside.map((statement) => statement.sql)).toEqual([AUTHORIZATION_INPUT_LATE_USER_READ])
    expect(pool.opened).toHaveLength(1)
  })

  it('a signal that is already aborted is busy the same way', async () => {
    const controller = new AbortController()
    controller.abort()
    const work = vi.fn(async () => 'ran')
    await expect(withAuthorizationInputDeadlineTransaction({ intent: 'DELETE_ROLE', roleIds: ['r1'] }, work, { deadlineAt: Date.now() + 60_000, signal: controller.signal })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(work).not.toHaveBeenCalled()
    expect(pool.opened).toEqual([])
    expect(pool.outside).toEqual([])
  })

  it('the users of a plan that is not an operation are declared within what is left, which then bounds the waits; the other entry, given a deadline for such a plan, does neither', async () => {
    await withAuthorizationInputDeadlineTransaction(PLAN, async () => 'ran', { deadlineAt: Date.now() + 4_000 })
    const mine = pool.opened[0].statements
    const bound = mine.filter((statement) => BOUND_BY_WHAT_IS_LEFT.test(statement.sql))
    expect(bound).toHaveLength(1)
    expect(bound[0].params).toEqual([4_000])
    expect(mine.some((statement) => statement.sql === RESTORE_FOUND_LOCK_TIMEOUT)).toBe(false)
    // The wait of the declaration itself is what is left, too.
    expect(mine.find((statement) => /set_config\('lock_timeout', LEAST\(\$1::int/.test(statement.sql))?.params).toEqual([4_000])

    await withAuthorizationInputTransaction(PLAN, async () => 'ran', { deadlineAt: Date.now() + 4_000 })
    const other = pool.opened[1].statements
    expect(other.some((statement) => BOUND_BY_WHAT_IS_LEFT.test(statement.sql))).toBe(false)
    expect(other.filter((statement) => statement.sql === RESTORE_FOUND_LOCK_TIMEOUT)).toHaveLength(1)
  })

  it('the deadline passes while work runs: the connection is ended, the server process is looked for, nothing is committed, and the answer is busy', async () => {
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, async (tx) => {
      await tx.query(WAIT)
      return 'finished too late'
    }, { deadlineAt: Date.now() + 5_000 }))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(pool.opened[0].destroyed).toBe(0)
    await vi.advanceTimersByTimeAsync(2)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY', retryable: true, name: 'AuthorizationInputBusyError' })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(pool.opened[0].ended).toBe('ROLLBACK')
    expect(witnessed()).toEqual([{ sql: USER_ACCESS_WITNESS_STATEMENTS.present, params: [4000] }])
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('work that goes on after the deadline and returns as if nothing happened is busy all the same, also over a pool whose COMMIT would still go through', async () => {
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, async (tx) => {
      await tx.query(WAIT).catch(() => undefined)
      return 'returned anyway'
    }, { deadlineAt: Date.now() + 5_000 }))
    await vi.advanceTimersByTimeAsync(5_001)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(pool.opened[0].ended).toBe('ROLLBACK')
  })

  it('work may arm the same deadline on the connection it was handed: the outcome is the same and the connection is ended once', async () => {
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, async (tx, owned) => {
      armUserAccessDeadline(owned.deadlineAt, owned.rawClient)
      await tx.query(WAIT)
    }, { deadlineAt: Date.now() + 5_000 }))
    await vi.advanceTimersByTimeAsync(5_001)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(witnessed()).toHaveLength(1)
  })

  it('the deadline passes while COMMIT is under way: the answer says that the outcome is not known, and it is not busy', async () => {
    pool.commitHangs = true
    const work = vi.fn(async () => 'returned in time')
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, work, { deadlineAt: Date.now() + 5_000 }))
    await vi.advanceTimersByTimeAsync(5_001)
    const { error } = await outcome
    expect(work).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(UserAccessOutcomeUnknownError)
    expect(error).toMatchObject({ code: 'USER_ACCESS_OUTCOME_UNKNOWN', retryable: false })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(witnessed()).toHaveLength(1)
  })

  it('an abort while COMMIT is under way ends the checkout before its deadline and returns outcome unknown', async () => {
    const controller = new AbortController()
    pool.commitHangs = true
    const work = vi.fn(async () => 'returned in time')
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, work, {
      deadlineAt: Date.now() + 60_000,
      signal: controller.signal,
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(work).toHaveBeenCalledTimes(1)
    expect(pool.opened[0]).toMatchObject({ committing: true, ended: null, destroyed: 0 })
    controller.abort()
    await vi.advanceTimersByTimeAsync(5)
    expect(pool.opened[0]).toMatchObject({ destroyed: 1, ended: 'ROLLBACK' })
    const { error } = await outcome
    expect(error).toBeInstanceOf(UserAccessOutcomeUnknownError)
    expect(error).toMatchObject({ code: 'USER_ACCESS_OUTCOME_UNKNOWN', retryable: false })
    expect(witnessed()).toHaveLength(1)
  })

  it('does not make an unknown COMMIT retryable after an earlier connection error', async () => {
    pool.commitHangs = true
    const work = vi.fn(async () => {
      expect(pool.opened[0].raw?.emit('error', new Error('synthetic earlier connection error'))).toBe(true)
      return 'returned in time'
    })
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, work, { deadlineAt: Date.now() + 5_000 }))
    await vi.advanceTimersByTimeAsync(5_001)
    const { error } = await outcome
    expect(work).toHaveBeenCalledTimes(1)
    expect(pool.opened).toHaveLength(1)
    expect(error).toBeInstanceOf(UserAccessOutcomeUnknownError)
    expect(error).toMatchObject({ code: 'USER_ACCESS_OUTCOME_UNKNOWN', retryable: false })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(witnessed()).toHaveLength(1)
  })

  it('work that returns in time commits, and the connection is left alone when the deadline comes', async () => {
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => 'in time', { deadlineAt: Date.now() + 5_000 })).resolves.toBe('in time')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pool.opened[0].destroyed).toBe(0)
    expect(pool.opened[0].ended).toBe('COMMIT')
    expect(witnessed()).toEqual([])
  })

  it('an abort while work runs ends the transaction the same way, long before the deadline', async () => {
    const controller = new AbortController()
    const outcome = caught(withAuthorizationInputDeadlineTransaction(PLAN, async (tx) => {
      await tx.query(WAIT)
    }, { deadlineAt: Date.now() + 60_000, signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pool.opened[0].destroyed).toBe(0)
    controller.abort()
    await vi.advanceTimersByTimeAsync(5)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(pool.opened[0].ended).toBe('ROLLBACK')
    expect(witnessed()).toHaveLength(1)
  })

  it('an abort that work did not notice still gives the transaction up when work returns', async () => {
    const controller = new AbortController()
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async () => {
      controller.abort()
      return 'returned after the abort'
    }, { deadlineAt: Date.now() + 60_000, signal: controller.signal })).rejects.toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0].ended).toBe('ROLLBACK')
  })

  it('an abort after the transaction has ended touches nothing', async () => {
    const controller = new AbortController()
    await withAuthorizationInputDeadlineTransaction(PLAN, async () => 'in time', { deadlineAt: Date.now() + 60_000, signal: controller.signal })
    controller.abort()
    await vi.advanceTimersByTimeAsync(100)
    expect(pool.opened[0].destroyed).toBe(0)
  })

  it('does not re-arm a returned connection during deadline-listener cleanup', async () => {
    const controller = new AbortController()
    const connectionError = vi.fn()
    await expect(withAuthorizationInputDeadlineTransaction(PLAN, async (_tx, owned) => {
      const raw = pool.opened[0].raw!
      expect(owned.rawClient).toBe(raw)
      raw.on('error', connectionError)
      raw.on('removeListener', (event) => {
        if (event === 'error' && pool.opened[0].ended === 'COMMIT') controller.abort()
      })
      return 'committed'
    }, { deadlineAt: Date.now() + 5_000, signal: controller.signal })).resolves.toBe('committed')
    expect(controller.signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(pool.opened[0]).toMatchObject({ ended: 'COMMIT', destroyed: 0 })
    expect(connectionError).not.toHaveBeenCalled()
    expect(witnessed()).toEqual([])
  })
})

describe('the deadline entry: an operation keeps its own, earlier, end', () => {
  it('a deadline beyond the cap of an operation: work is told the cap, and the transaction ends at it', async () => {
    const started = Date.now()
    let told = 0
    const outcome = caught(withAuthorizationInputDeadlineTransaction(OPERATION, async (tx, owned) => {
      told = owned.deadlineAt
      expect(owned.rawClient).toBe(pool.opened[0].raw)
      await tx.query(WAIT)
    }, { deadlineAt: started + AUTHORIZATION_OPERATION_DEADLINE_MS + 600_000 }))
    await vi.advanceTimersByTimeAsync(AUTHORIZATION_OPERATION_DEADLINE_MS - 1)
    expect(told).toBe(started + AUTHORIZATION_OPERATION_DEADLINE_MS)
    expect(pool.opened[0].destroyed).toBe(0)
    await vi.advanceTimersByTimeAsync(2)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0].destroyed).toBe(1)
    expect(witnessed()).toHaveLength(1)
  })

  it('a deadline before the cap: work is told the deadline, the limits of an operation are set, and the transaction ends at the deadline', async () => {
    const deadlineAt = Date.now() + 1_000
    expect(AUTHORIZATION_OPERATION_DEADLINE_MS).toBeGreaterThan(1_000)
    let told = 0
    const outcome = caught(withAuthorizationInputDeadlineTransaction(OPERATION, async (tx, owned) => {
      told = owned.deadlineAt
      await tx.query(WAIT)
    }, { deadlineAt }))
    await vi.advanceTimersByTimeAsync(1_001)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(told).toBe(deadlineAt)
    expect(pool.opened[0].destroyed).toBe(1)
    expect(sqls(pool.opened[0])).toContain('SELECT authorization_operation_fence_test')
  })
})

describe('the entry that was there before', () => {
  it('refuses an operation at its deadline even if the checkout marker prevents destruction', async () => {
    pool.shape.borrowedOverride = false
    const work = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, AUTHORIZATION_OPERATION_DEADLINE_MS + 1))
      return 'late'
    })
    const outcome = caught(withAuthorizationInputTransaction(OPERATION, work, {
      deadlineAt: Date.now() + AUTHORIZATION_OPERATION_DEADLINE_MS,
    }))
    await vi.advanceTimersByTimeAsync(AUTHORIZATION_OPERATION_DEADLINE_MS + 2)
    expect(work).toHaveBeenCalledTimes(1)
    expect((await outcome).error).toMatchObject({ code: 'AUTHORIZATION_INPUT_BUSY' })
    expect(pool.opened[0]).toMatchObject({ committing: false, destroyed: 0, ended: 'ROLLBACK' })
  })

  it.each(['signal', 'deadline'] as const)('does not end an operation connection after return (%s)', async (trigger) => {
    const controller = new AbortController()
    const connectionError = vi.fn()
    const deadlineAt = Date.now() + 5_000
    pool.afterReturn = trigger === 'signal' ? () => controller.abort() : () => vi.advanceTimersByTime(5_000)
    await expect(withAuthorizationInputTransaction(OPERATION, async () => {
      pool.opened[0].raw?.on('error', connectionError)
      return 'committed'
    }, {
      deadlineAt,
      signal: controller.signal,
    })).resolves.toBe('committed')
    expect(controller.signal.aborted).toBe(trigger === 'signal')
    if (trigger === 'deadline') expect(Date.now()).toBe(deadlineAt)
    expect(pool.opened[0]).toMatchObject({ ended: 'COMMIT', destroyed: 0 })
    expect(connectionError).not.toHaveBeenCalled()
  })

  it.each(['signal', 'deadline'] as const)('still ends an operation connection while COMMIT is pending (%s)', async (trigger) => {
    const controller = new AbortController()
    pool.commitHangs = true
    const work = vi.fn(async () => 'returned')
    const outcome = caught(withAuthorizationInputTransaction(OPERATION, work, {
      deadlineAt: Date.now() + 5_000,
      signal: controller.signal,
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(work).toHaveBeenCalledTimes(1)
    expect(pool.opened[0]).toMatchObject({ ended: null, destroyed: 0 })
    pool.opened[0].raw?.on('error', () => undefined)
    if (trigger === 'signal') controller.abort()
    else await vi.advanceTimersByTimeAsync(5_001)
    expect((await outcome).error).toBeInstanceOf(Error)
    expect(pool.opened[0]).toMatchObject({ ended: 'ROLLBACK', destroyed: 1 })
    await vi.advanceTimersByTimeAsync(10)
  })

  it('is unchanged: work gets the token alone, and a deadline given for a plan that is not an operation ends nothing', async () => {
    const seen: unknown[][] = []
    const outcome = withAuthorizationInputTransaction(PLAN, async (...args: unknown[]) => {
      seen.push(args)
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      return 'late and fine'
    }, { deadlineAt: Date.now() + 1_000 })
    await vi.advanceTimersByTimeAsync(5_001)
    await expect(outcome).resolves.toBe('late and fine')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toHaveLength(1)
    expect(pool.opened[0].destroyed).toBe(0)
    expect(pool.opened[0].ended).toBe('COMMIT')
    expect(witnessed()).toEqual([])
  })
})
