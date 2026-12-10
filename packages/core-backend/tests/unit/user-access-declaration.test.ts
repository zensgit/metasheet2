import { describe, expect, it, vi } from 'vitest'
import {
  declareUserAccess,
  deriveUserAccessLockKey,
  lockUserAccessShared,
  isUserAccessBusyError,
  USER_ACCESS_BUSY_HTTP_CODE,
  USER_ACCESS_DECLARATION_WAIT_MS,
  USER_ACCESS_LOCK_NAMESPACE,
  UserAccessDeadlineError,
  USER_BATCH_GATE_KEY,
  USER_BATCH_NAMESPACE,
} from '../../src/auth/user-access-lock'
import { declareUsersForAccessGraphWrite, lockUsersForAccessGraphWrite } from '../../src/directory/access-graph-mutex'

const GATE = ['SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY]]
const isTimeout = (sql: unknown) => /set_config\(/.test(String(sql))
/** The lock statements of a recorded client, without the timeout statements around them. */
const locks = (client: { query: { mock: { calls: unknown[][] } } }) => client.query.mock.calls.filter(([sql]) => !isTimeout(sql))
const shared = (userId: string) => ['SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(userId)]]
const exclusive = (userId: string) => ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey(userId)]]

function recorder() {
  return { query: vi.fn(async (_sql: string, _args?: unknown[]) => ({ rows: [{ previous: '0' }] as Record<string, unknown>[] })) }
}

// Ids whose derived keys are negative, small positive and large positive: -1903445409, 497012073, 889995239.
const NEGATIVE = '用户'
const MIDDLE = 'synthetic-user'
const HIGH = 'synthetic-actor'

describe('user access declaration', () => {
  it('the three reference ids keep their derived keys', () => {
    expect([NEGATIVE, MIDDLE, HIGH].map(deriveUserAccessLockKey)).toEqual([-1903445409, 497012073, 889995239])
    expect(USER_BATCH_NAMESPACE).not.toBe(USER_ACCESS_LOCK_NAMESPACE)
    expect(USER_BATCH_GATE_KEY).toBe(0)
  })

  it('takes the shared gate first, then every key once in ascending signed order', async () => {
    const client = recorder()
    await declareUserAccess(client, { exclusive: [HIGH, NEGATIVE, MIDDLE, HIGH] })
    expect(locks(client)).toEqual([GATE, exclusive(NEGATIVE), exclusive(MIDDLE), exclusive(HIGH)])
  })

  it('takes no row lock and nothing but the gate and the user keys', async () => {
    const client = recorder()
    await declareUserAccess(client, { shared: [MIDDLE], exclusive: [HIGH] })
    for (const [sql] of locks(client)) {
      expect(sql).toMatch(/^SELECT pg_advisory_xact_lock(_shared)?\(\$1::int4, \$2::int4\)$/)
    }
    expect(locks(client)).toHaveLength(3)
    // Around them: one statement that bounds the wait and one that restores it. Nothing else.
    expect(client.query.mock.calls).toHaveLength(5)
    expect(client.query.mock.calls.filter(([sql]) => /FOR (UPDATE|SHARE)|FROM users/.test(String(sql)))).toEqual([])
  })

  it('a user declared in both modes is taken once, in the stronger mode, whatever the order of declaration', async () => {
    const client = recorder()
    await declareUserAccess(client, { shared: [MIDDLE, NEGATIVE], exclusive: [MIDDLE] })
    expect(locks(client)).toEqual([GATE, shared(NEGATIVE), exclusive(MIDDLE)])
  })

  it('mixed modes are interleaved by key, not grouped by mode', async () => {
    const client = recorder()
    await declareUserAccess(client, { shared: [HIGH, NEGATIVE], exclusive: [MIDDLE] })
    expect(locks(client)).toEqual([GATE, shared(NEGATIVE), exclusive(MIDDLE), shared(HIGH)])
  })

  it('an empty declaration issues no statement', async () => {
    const client = recorder()
    await declareUserAccess(client, {})
    await declareUserAccess(client, { shared: [], exclusive: [] })
    await declareUserAccess(client, {}, { deadlineAt: Date.now() - 1 })
    expect(client.query).not.toHaveBeenCalled()
  })

  it('a failed key leaves the later keys untaken and surfaces the database error', async () => {
    const busy = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
    const client = recorder()
    client.query.mockImplementation(async (_sql: string, args?: unknown[]) => {
      if (args?.[1] === deriveUserAccessLockKey(MIDDLE)) throw busy
      return { rows: [] }
    })
    await expect(declareUserAccess(client, { exclusive: [HIGH, NEGATIVE, MIDDLE] })).rejects.toBe(busy)
    expect(locks(client)).toEqual([GATE, exclusive(NEGATIVE), exclusive(MIDDLE)])
  })

  it('ids are used as given: surrounding whitespace is a different key', async () => {
    const client = recorder()
    await declareUserAccess(client, { exclusive: [`${MIDDLE} `] })
    expect(locks(client)[1]).not.toEqual(exclusive(MIDDLE))
  })
})

describe('bounded wait of a declaration', () => {
  const BOUND = /^SELECT setting AS previous, set_config\('lock_timeout', LEAST\(\$1::int, NULLIF\(setting::int, 0\)\)::text, true\) FROM pg_catalog\.pg_settings WHERE name = 'lock_timeout'$/
  const compact = (sql: unknown) => String(sql).replace(/\s+/g, ' ').trim()
  const busyError = (code: string) => Object.assign(new Error(`synthetic ${code}`), { code })

  it('without a deadline: the wait is bounded by the default, never raised, and the timeout found is restored after the keys', async () => {
    const client = recorder()
    client.query.mockImplementation(async (sql: string) => ({ rows: isTimeout(sql) ? [{ previous: '1700' }] : [] }))
    await declareUserAccess(client, { exclusive: [MIDDLE] })
    const calls = client.query.mock.calls
    expect(compact(calls[0][0])).toMatch(BOUND)
    expect(calls[0][1]).toEqual([USER_ACCESS_DECLARATION_WAIT_MS])
    expect([calls[1], calls[2]]).toEqual([GATE, exclusive(MIDDLE)])
    expect(calls[3]).toEqual(["SELECT set_config('lock_timeout', $1, true)", ['1700']])
    expect(calls).toHaveLength(4)
  })

  it('with a deadline: the wait is what is left, and afterwards both timeouts of the transaction are bounded by what is left', async () => {
    const client = recorder()
    const deadlineAt = Date.now() + 3000
    await declareUserAccess(client, { exclusive: [MIDDLE] }, { deadlineAt })
    const calls = client.query.mock.calls
    expect(compact(calls[0][0])).toMatch(BOUND)
    const wait = (calls[0][1] as number[])[0]
    expect(wait).toBeGreaterThan(2000)
    expect(wait).toBeLessThanOrEqual(3000)
    expect(compact(calls[3][0])).toBe("SELECT set_config(name, LEAST($1::int, NULLIF(setting::int, 0))::text, true) FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout', 'statement_timeout') ORDER BY name")
    const left = (calls[3][1] as number[])[0]
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(wait)
    expect(calls).toHaveLength(4)
  })

  it('a deadline that has passed refuses before any statement, as a retryable busy answer', async () => {
    const client = recorder()
    const error = await declareUserAccess(client, { exclusive: [MIDDLE] }, { deadlineAt: Date.now() - 1 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserAccessDeadlineError)
    expect(error).toMatchObject({ code: USER_ACCESS_BUSY_HTTP_CODE, status: 409, retryable: true })
    expect(isUserAccessBusyError(error)).toBe(true)
    expect(client.query).not.toHaveBeenCalled()
  })

  it.each(['55P03', '57014', '40P01'])('a wait that runs out on a key (%s) keeps its database code and is marked busy', async (code) => {
    const failure = busyError(code)
    const client = recorder()
    client.query.mockImplementation(async (sql: string, args?: unknown[]) => {
      if (args?.[0] === USER_ACCESS_LOCK_NAMESPACE) throw failure
      return { rows: isTimeout(sql) ? [{ previous: '0' }] : [] }
    })
    await expect(declareUserAccess(client, { exclusive: [MIDDLE] })).rejects.toBe(failure)
    expect(failure.code).toBe(code)
    expect(isUserAccessBusyError(failure)).toBe(true)
    // Nothing is restored on an aborted transaction.
    expect(client.query.mock.calls.filter(([sql]) => isTimeout(sql))).toHaveLength(1)
  })

  it('a wait that runs out on the gate is marked busy; a client read timeout is too', async () => {
    for (const failure of [busyError('55P03'), new Error('Query read timeout')]) {
      const client = recorder()
      client.query.mockImplementation(async (sql: string, args?: unknown[]) => {
        if (args?.[0] === USER_BATCH_NAMESPACE) throw failure
        return { rows: isTimeout(sql) ? [{ previous: '0' }] : [] }
      })
      await expect(declareUserAccess(client, { exclusive: [MIDDLE] })).rejects.toBe(failure)
      expect(isUserAccessBusyError(failure)).toBe(true)
    }
  })

  it('other failures of a declaration, and the same codes raised elsewhere, are not marked', async () => {
    const other = busyError('42P01')
    const client = recorder()
    client.query.mockImplementation(async (sql: string, args?: unknown[]) => {
      if (args?.[0] === USER_ACCESS_LOCK_NAMESPACE) throw other
      return { rows: isTimeout(sql) ? [{ previous: '0' }] : [] }
    })
    await expect(declareUserAccess(client, { exclusive: [MIDDLE] })).rejects.toBe(other)
    expect(isUserAccessBusyError(other)).toBe(false)
    expect(isUserAccessBusyError(busyError('55P03'))).toBe(false)
    expect(isUserAccessBusyError(null)).toBe(false)
    expect(isUserAccessBusyError('55P03')).toBe(false)
  })

  it('the row helper declaration passes the deadline through and takes its basis users shared', async () => {
    const client = recorder()
    await declareUsersForAccessGraphWrite(client, [MIDDLE], { shared: [` ${HIGH} `, MIDDLE], deadlineAt: Date.now() + 3000 })
    expect(locks(client)).toEqual([GATE, exclusive(MIDDLE), shared(HIGH)])
    expect(compact(client.query.mock.calls.at(-1)?.[0])).toContain("WHERE name IN ('lock_timeout', 'statement_timeout')")
  })
})

describe('key order is numeric, not textual', () => {
  // 993918665 has nine digits and 1261998342 has ten: as text the larger one sorts first.
  const NINE_DIGITS = 'synthetic-order-54'
  const TEN_DIGITS = 'synthetic-order-0'

  it('the two reference ids keep their keys, and the keys order differently as text and as numbers', () => {
    const keys = [NINE_DIGITS, TEN_DIGITS].map(deriveUserAccessLockKey)
    expect(keys).toEqual([993918665, 1261998342])
    expect([...keys].sort()).toEqual([1261998342, 993918665])
    expect([...keys].sort((a, b) => a - b)).toEqual([993918665, 1261998342])
  })

  it('a declaration takes the smaller number first, whichever way the ids are given', async () => {
    for (const ids of [[NINE_DIGITS, TEN_DIGITS], [TEN_DIGITS, NINE_DIGITS]]) {
      const client = recorder()
      await declareUserAccess(client, { exclusive: ids })
      expect(locks(client)).toEqual([GATE, exclusive(NINE_DIGITS), exclusive(TEN_DIGITS)])
    }
  })

  it('a negative key comes before every positive key', async () => {
    const client = recorder()
    await declareUserAccess(client, { exclusive: [TEN_DIGITS, NEGATIVE, NINE_DIGITS] })
    expect(locks(client)).toEqual([GATE, exclusive(NEGATIVE), exclusive(NINE_DIGITS), exclusive(TEN_DIGITS)])
  })
})

describe('declaration for the access graph row helper', () => {
  it('uses the ids the row locks will use: trimmed, blanks dropped, duplicates folded', async () => {
    const client = recorder()
    await declareUsersForAccessGraphWrite(client, [` ${MIDDLE} `, MIDDLE, '', '   ', `${HIGH}\t`])
    expect(locks(client)).toEqual([GATE, exclusive(MIDDLE), exclusive(HIGH)])
    // The untrimmed spelling is a different key; it must not be the one that is taken.
    expect(deriveUserAccessLockKey(` ${MIDDLE} `)).not.toBe(deriveUserAccessLockKey(MIDDLE))
    const rows = recorder()
    await lockUsersForAccessGraphWrite(rows, [` ${MIDDLE} `, MIDDLE, '', `${HIGH}\t`])
    // The version rows of the same ids come first, in one sorted
    // statement, and then the rows.
    expect(String(rows.query.mock.calls[0]?.[0])).toMatch(/^\s*INSERT INTO subject_authorization_versions/)
    expect(rows.query.mock.calls.map(([, params]) => params)).toEqual([[[HIGH, MIDDLE]], [HIGH], [MIDDLE]])
  })

  it('only blank ids: nothing is declared', async () => {
    const client = recorder()
    await declareUsersForAccessGraphWrite(client, ['', '  '])
    expect(client.query).not.toHaveBeenCalled()
  })
})

describe('user access entries take the gate themselves', () => {
  it('the single-user reader sets its wait bound, then the gate, then the user key, then the row', async () => {
    const client = recorder()
    await lockUserAccessShared(client, MIDDLE)
    const statements = client.query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' '))
    expect(statements[0]).toContain("set_config('lock_timeout'")
    expect(client.query.mock.calls[1]).toEqual(GATE)
    expect(client.query.mock.calls[2]).toEqual(shared(MIDDLE))
    expect(statements[3]).toMatch(/FROM users WHERE id = \$1 FOR SHARE$/)
    expect(statements[4]).toContain("set_config('lock_timeout'")
    expect(statements).toHaveLength(5)
  })

  it('the lock module has one entry that locks a row, the single-user reader; a writer declares and locks its rows itself', async () => {
    const module = await import('../../src/auth/user-access-lock')
    expect(Object.keys(module).filter((name) => /^lock/.test(name))).toEqual(['lockUserAccessShared'])
    const client = recorder()
    await declareUserAccess(client, { exclusive: [MIDDLE, NEGATIVE] })
    expect(locks(client)).toEqual([GATE, exclusive(NEGATIVE), exclusive(MIDDLE)])
  })
})
