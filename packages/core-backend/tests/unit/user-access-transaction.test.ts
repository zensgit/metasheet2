import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/core/logger', () => ({ Logger: class { warn = vi.fn(); error = loggerError } }))
const loggerError = vi.hoisted(() => vi.fn())

import { declareUserAccess, deriveUserAccessLockKey, lockUserAccessShared, UserAccessDeadlineError } from '../../src/auth/user-access-lock'
import { currentUserAccessScope, noteUserAccessDeclaration, runInUserAccessScope, UserAccessSelfWaitError } from '../../src/auth/user-access-scope'
import {
  USER_ACCESS_WITNESS_STATEMENTS,
  USER_ACCESS_WITNESS_WAIT_MS,
  UserAccessOutcomeUnknownError,
  userAccessTransaction,
  witnessBackendGone,
} from '../../src/auth/user-access-transaction'

const answering = () => {
  const statements: string[] = []
  return { statements, query: async (sql: string) => { statements.push(sql); return { rows: [{ previous: '0' }] } } }
}

describe('user keys declared by the transactions of one asynchronous chain', () => {
  it('outside a transaction opened with a scope nothing is remembered and nothing is refused', async () => {
    expect(currentUserAccessScope()).toBeUndefined()
    expect(() => noteUserAccessDeclaration(new Map([[1, 'exclusive']]))).not.toThrow()
    const client = answering()
    await declareUserAccess(client, { exclusive: ['u1'] })
    await declareUserAccess(client, { exclusive: ['u1'] })
    expect(client.statements.length).toBeGreaterThan(0)
  })

  it('a transaction remembers what it declares; a declaration inside it for the same user on another connection is refused before any statement', async () => {
    const outer = answering()
    const inner = answering()
    await runInUserAccessScope(async () => {
      await declareUserAccess(outer, { exclusive: ['u1'], shared: ['u2'] })
      expect(currentUserAccessScope()?.keys.get(deriveUserAccessLockKey('u1'))).toBe('exclusive')
      expect(currentUserAccessScope()?.keys.get(deriveUserAccessLockKey('u2'))).toBe('shared')
      await runInUserAccessScope(async () => {
        // Exclusive against exclusive, exclusive against shared, shared against exclusive: all wait for the outer one.
        await expect(declareUserAccess(inner, { exclusive: ['u1'] })).rejects.toBeInstanceOf(UserAccessSelfWaitError)
        await expect(declareUserAccess(inner, { exclusive: ['u2'] })).rejects.toMatchObject({ code: 'USER_ACCESS_SELF_WAIT', retryable: false })
        await expect(declareUserAccess(inner, { shared: ['u1'] })).rejects.toBeInstanceOf(UserAccessSelfWaitError)
        await expect(lockUserAccessShared(inner, 'u1')).rejects.toBeInstanceOf(UserAccessSelfWaitError)
        // A user among others is enough, and nothing of the declaration is issued.
        await expect(declareUserAccess(inner, { exclusive: ['u9', 'u1'] })).rejects.toBeInstanceOf(UserAccessSelfWaitError)
        expect(inner.statements).toEqual([])
        // Shared against shared does not wait, and another user is free.
        await declareUserAccess(inner, { shared: ['u2'] })
        await declareUserAccess(inner, { exclusive: ['u3'] })
        expect(inner.statements.length).toBeGreaterThan(0)
      })
    })
  })

  it('a transaction that has ended holds nothing: the same user may be declared after it, and by a sibling', async () => {
    const client = answering()
    await runInUserAccessScope(async () => {
      await runInUserAccessScope(async () => { await declareUserAccess(client, { exclusive: ['u1'] }) })
      await runInUserAccessScope(async () => { await declareUserAccess(client, { exclusive: ['u1'] }) })
      await declareUserAccess(client, { exclusive: ['u1'] })
    })
    // Work started inside a transaction that outlives it still has that transaction around it, but
    // sees it as ended: the same user may be declared.
    let release!: () => void
    const ended = new Promise<void>((resolve) => { release = resolve })
    let late!: Promise<string>
    await runInUserAccessScope(async () => {
      await declareUserAccess(client, { exclusive: ['u1'] })
      late = (async () => {
        await ended
        return runInUserAccessScope(async () => {
          // The ended transaction is the parent of this one.
          expect(currentUserAccessScope()?.parent?.active).toBe(false)
          expect(currentUserAccessScope()?.parent?.keys.get(deriveUserAccessLockKey('u1'))).toBe('exclusive')
          await declareUserAccess(client, { exclusive: ['u1'] })
          return 'declared'
        })
      })()
    })
    release()
    await expect(late).resolves.toBe('declared')
  })

  it('the refusal comes before the bounded wait is set, and a deadline that has passed is still refused first', async () => {
    const inner = answering()
    await runInUserAccessScope(async () => {
      noteUserAccessDeclaration(new Map([[deriveUserAccessLockKey('u1'), 'exclusive']]))
      await runInUserAccessScope(async () => {
        await expect(declareUserAccess(inner, { exclusive: ['u1'] }, { deadlineAt: Date.now() + 60_000 })).rejects.toBeInstanceOf(UserAccessSelfWaitError)
        await expect(declareUserAccess(inner, { exclusive: ['u1'] }, { deadlineAt: Date.now() - 1 })).rejects.toBeInstanceOf(UserAccessDeadlineError)
        expect(inner.statements).toEqual([])
      })
    })
  })
})

type FakePool = ReturnType<typeof fakePool>
function fakePool(options: { commit?: () => Promise<void>; rollback?: () => Promise<void>; present?: boolean[] } = {}) {
  const events: string[] = []
  const destroyed = { count: 0 }
  const witnessed: Array<{ sql: string; params: unknown[] | undefined }> = []
  const present = [...(options.present ?? [false])]
  let rejectPending: ((error: Error) => void) | undefined
  const emitter = new EventEmitter()
  const raw = Object.assign(emitter, {
    processID: 4242,
    // Like the driver: the end of a destroyed connection is reported as an error event of the client.
    connection: { stream: { destroy: () => { destroyed.count += 1; rejectPending?.(new Error('Connection terminated unexpectedly')); setImmediate(() => emitter.emit('error', new Error('Connection terminated unexpectedly'))) } } },
  })
  const client = {
    __rawClient: raw as never,
    query: (sql: string) => new Promise<{ rows: unknown[]; rowCount: null }>((resolve, reject) => {
      events.push(sql)
      if (sql === 'WAIT') { rejectPending = reject; return }
      resolve({ rows: [], rowCount: null })
    }),
  }
  const transaction = (async <T>(handler: (c: typeof client) => Promise<T>): Promise<T> => {
    events.push('BEGIN')
    try {
      const value = await handler(client)
      events.push('COMMIT')
      if (options.commit) await options.commit()
      return value
    } catch (error) {
      events.push('ROLLBACK')
      // Like the pool: a ROLLBACK that fails does not replace the failure that caused it.
      if (options.rollback) await options.rollback().catch(() => undefined)
      throw error
    } finally {
      events.push('release')
    }
  }) as never
  const seams = {
    transaction,
    query: async (sql: string, params?: unknown[]) => {
      witnessed.push({ sql, params })
      if (sql === USER_ACCESS_WITNESS_STATEMENTS.present) return { rows: [{ present: present.length > 1 ? present.shift() : present[0] }] }
      return { rows: [{ terminated: true }] }
    },
    now: () => Date.now(),
    sleep: async () => undefined,
  }
  return { events, destroyed, witnessed, seams, raw }
}

describe('transaction that holds user keys', () => {
  it('is one pool transaction; what it declares is remembered while it is open and forgotten after', async () => {
    const pool = fakePool()
    let inside: unknown
    const value = await userAccessTransaction(async (client) => {
      await declareUserAccess(client, { exclusive: ['u1'] })
      inside = currentUserAccessScope()?.keys.get(deriveUserAccessLockKey('u1'))
      return 'done'
    }, {}, pool.seams)
    expect(value).toBe('done')
    expect(inside).toBe('exclusive')
    expect(currentUserAccessScope()).toBeUndefined()
    expect(pool.events[0]).toBe('BEGIN')
    expect(pool.events.slice(-2)).toEqual(['COMMIT', 'release'])
    expect(pool.destroyed.count).toBe(0)
    expect(pool.witnessed).toEqual([])
  })

  it('a writer inside its handler that opens its own transaction for the same user is refused at once instead of waiting for itself', async () => {
    const pool = fakePool()
    const revoke = (userId: string) => userAccessTransaction((client) => declareUserAccess(client, { exclusive: [userId] }), {}, pool.seams)
    await expect(userAccessTransaction(async (client) => {
      await declareUserAccess(client, { exclusive: ['u1'] })
      await revoke('u1')
    }, {}, pool.seams)).rejects.toBeInstanceOf(UserAccessSelfWaitError)
    // The inner transaction issued no lock statement and both were rolled back.
    expect(pool.events.filter((sql) => sql === 'ROLLBACK')).toHaveLength(2)
    // After the outer one has ended the same call is fine.
    await expect(revoke('u1')).resolves.toBeUndefined()
  })

  it('a deadline that has passed is refused without opening a transaction', async () => {
    const pool = fakePool()
    for (const deadlineAt of [Date.now() - 1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      await expect(userAccessTransaction(async () => 'never', { deadlineAt }, pool.seams)).rejects.toBeInstanceOf(UserAccessDeadlineError)
    }
    expect(pool.events).toEqual([])
  })

  it('a handler still running at the deadline: the connection is destroyed, the server process is confirmed gone, and the answer is a retryable busy one', async () => {
    const pool = fakePool()
    const started = Date.now()
    const error = await userAccessTransaction(async (client) => { await client.query('WAIT') }, { deadlineAt: Date.now() + 40 }, pool.seams).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserAccessDeadlineError)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(pool.destroyed.count).toBe(1)
    expect(pool.events).toEqual(['BEGIN', 'WAIT', 'ROLLBACK', 'release'])
    expect(pool.witnessed).toEqual([{ sql: USER_ACCESS_WITNESS_STATEMENTS.present, params: [4242] }])
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('listens for the end of the connection it destroys, and stops listening when the transaction ends in time', async () => {
    // An error event of the client without a listener would end the process.
    const cut = fakePool()
    await userAccessTransaction(async (client) => { await client.query('WAIT') }, { deadlineAt: Date.now() + 30 }, cut.seams).catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    expect(cut.destroyed.count).toBe(1)
    expect(cut.raw.listenerCount('error')).toBe(1)
    const inTime = fakePool()
    await userAccessTransaction(async () => 'done', { deadlineAt: Date.now() + 5000 }, inTime.seams)
    expect(inTime.raw.listenerCount('error')).toBe(0)
    // Without a deadline nothing is attached at all.
    const plain = fakePool()
    await userAccessTransaction(async () => { expect(plain.raw.listenerCount('error')).toBe(0) }, {}, plain.seams)
  })

  it('a COMMIT still running at the deadline: the outcome is unknown, which is neither busy nor retryable', async () => {
    let release!: (error: Error) => void
    const pool = fakePool({ commit: () => new Promise<void>((_resolve, reject) => { release = reject }) })
    pool.raw.connection.stream.destroy = () => { pool.destroyed.count += 1; release(new Error('Connection terminated unexpectedly')) }
    const error = await userAccessTransaction(async (client) => { await client.query('UPDATE users SET name = name') }, { deadlineAt: Date.now() + 40 }, pool.seams).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserAccessOutcomeUnknownError)
    expect(error).toMatchObject({ code: 'USER_ACCESS_OUTCOME_UNKNOWN', retryable: false })
    expect(pool.destroyed.count).toBe(1)
    expect(pool.witnessed.map(({ sql }) => sql)).toEqual([USER_ACCESS_WITNESS_STATEMENTS.present])
  })

  it('a handler that failed on its own keeps its failure also when the deadline passes while it is being rolled back', async () => {
    let cut!: (error: Error) => void
    const pool = fakePool({ rollback: () => new Promise<void>((_resolve, reject) => { cut = reject }) })
    pool.raw.connection.stream.destroy = () => { pool.destroyed.count += 1; cut(new Error('Connection terminated unexpectedly')) }
    const failure = new Error('refused by the handler')
    const error = await userAccessTransaction(async () => { throw failure }, { deadlineAt: Date.now() + 40 }, pool.seams).catch((caught: unknown) => caught)
    expect(error).toBe(failure)
    expect(pool.destroyed.count).toBe(1)
    // The connection was destroyed, so the server process is still looked for.
    expect(pool.witnessed.map(({ sql }) => sql)).toEqual([USER_ACCESS_WITNESS_STATEMENTS.present])
  })

  it('a handler that failed on its own before the deadline keeps its failure, and nothing is destroyed when the transaction ends in time', async () => {
    const pool = fakePool()
    const failure = new Error('refused by the handler')
    await expect(userAccessTransaction(async () => { throw failure }, { deadlineAt: Date.now() + 5000 }, pool.seams)).rejects.toBe(failure)
    await expect(userAccessTransaction(async () => 'in time', { deadlineAt: Date.now() + 5000 }, pool.seams)).resolves.toBe('in time')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(pool.destroyed.count).toBe(0)
    expect(pool.witnessed).toEqual([])
  })

  it('a declaration that is given a deadline ends the transaction it runs in by that time, and the earlier of two deadlines counts', async () => {
    const pool = fakePool()
    const started = Date.now()
    const error = await userAccessTransaction(async (client) => {
      await declareUserAccess(client, { exclusive: ['u1'] }, { deadlineAt: Date.now() + 40 })
      await client.query('WAIT')
    }, { deadlineAt: Date.now() + 60_000 }, pool.seams).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserAccessDeadlineError)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(pool.destroyed.count).toBe(1)
    // A later deadline given afterwards does not push the end back.
    const second = fakePool()
    const again = await userAccessTransaction(async (client) => {
      await declareUserAccess(client, { exclusive: ['u1'] }, { deadlineAt: Date.now() + 40 })
      await declareUserAccess(client, { exclusive: ['u2'] }, { deadlineAt: Date.now() + 60_000 })
      await client.query('WAIT')
    }, {}, second.seams).catch((caught: unknown) => caught)
    expect(again).toBeInstanceOf(UserAccessDeadlineError)
    expect(second.destroyed.count).toBe(1)
  })

  it('a declaration without a deadline, or outside such a transaction, arms nothing', async () => {
    const pool = fakePool()
    await expect(userAccessTransaction(async (client) => {
      await declareUserAccess(client, { exclusive: ['u1'] })
      await new Promise((resolve) => setTimeout(resolve, 60))
      return 'kept'
    }, {}, pool.seams)).resolves.toBe('kept')
    expect(pool.destroyed.count).toBe(0)
    const bare = answering()
    await declareUserAccess({ ...bare, __rawClient: pool.raw } as never, { exclusive: ['u1'] }, { deadlineAt: Date.now() + 30 })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(pool.destroyed.count).toBe(0)
  })

  it('without a deadline no timer is set: a slow handler is not cut off', async () => {
    const pool = fakePool()
    await expect(userAccessTransaction(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); return 'slow' }, {}, pool.seams)).resolves.toBe('slow')
    expect(pool.destroyed.count).toBe(0)
  })
})

describe('witness that a server process is gone', () => {
  const seamsWith = (answers: boolean[], clock = { now: 0 }) => {
    const calls: string[] = []
    return {
      calls,
      seams: {
        query: async (sql: string) => {
          calls.push(sql)
          if (sql === USER_ACCESS_WITNESS_STATEMENTS.present) return { rows: [{ present: answers.length > 1 ? answers.shift() : answers[0] }] }
          return { rows: [{ terminated: true }] }
        },
        now: () => clock.now,
        sleep: async (ms: number) => { clock.now += ms },
      },
    }
  }

  it('gone at the first look', async () => {
    const { calls, seams } = seamsWith([false])
    expect(await witnessBackendGone(77, seams)).toBe('gone')
    expect(calls).toEqual([USER_ACCESS_WITNESS_STATEMENTS.present])
  })

  it('still there for the whole wait: it is terminated and looked for again', async () => {
    const answers = [...Array.from({ length: USER_ACCESS_WITNESS_WAIT_MS / 50 + 1 }, () => true), false]
    const { calls, seams } = seamsWith(answers)
    expect(await witnessBackendGone(77, seams)).toBe('gone_after_terminate')
    expect(calls.filter((sql) => sql === USER_ACCESS_WITNESS_STATEMENTS.terminate)).toHaveLength(1)
    expect(calls.indexOf(USER_ACCESS_WITNESS_STATEMENTS.terminate)).toBe(USER_ACCESS_WITNESS_WAIT_MS / 50 + 1)
    expect(calls[calls.length - 1]).toBe(USER_ACCESS_WITNESS_STATEMENTS.present)
  })

  it('still there after the termination and the second wait is reported, and so is a witness that cannot look', async () => {
    const { seams } = seamsWith([true])
    expect(await witnessBackendGone(77, seams)).toBe('still_present')
    expect(await witnessBackendGone(77, { ...seams, query: async () => { throw new Error('pool exhausted') } })).toBe('not_witnessed')
    expect(await witnessBackendGone(undefined, seams)).toBe('not_witnessed')
    expect(await witnessBackendGone(0, seams)).toBe('not_witnessed')
  })

  it('a process that is not confirmed gone is reported by the transaction, and the answer does not change', async () => {
    loggerError.mockClear()
    const pool = fakePool({ present: [true] })
    const clock = { now: Date.now() }
    const seams = { ...pool.seams, sleep: async (ms: number) => { clock.now += ms }, now: () => Math.max(clock.now, Date.now()) }
    const error = await userAccessTransaction(async (client) => { await client.query('WAIT') }, { deadlineAt: Date.now() + 30 }, seams).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserAccessDeadlineError)
    expect(pool.witnessed.some(({ sql }) => sql === USER_ACCESS_WITNESS_STATEMENTS.terminate)).toBe(true)
    expect(loggerError.mock.calls).toEqual([['transaction ended by its deadline; server process still_present']])
  })
})
