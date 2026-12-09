/**
 * A transaction that declares its users as a complete set.
 *
 * Such a transaction takes the gate also when the set is empty, and is held to the set: the places
 * that lock the row of a user or write its facts ask first, and a user outside the set stops the
 * transaction. The stop does not depend on who catches it. A batch writer that finds its users by
 * reading plans them before the transaction, and plans once more when the transaction was stopped.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { UserAccessBatchCapacityExceededError } from '../../src/auth/user-access-capacity'
import {
  declareUserAccess,
  deriveUserAccessLockKey,
  noteUserBornInTransaction,
  requireDeclaredForWrite,
  USER_ACCESS_LOCK_NAMESPACE,
  USER_ACCESS_UNDECLARED_CODE,
  USER_BATCH_NAMESPACE,
  UserAccessUndeclaredError,
} from '../../src/auth/user-access-lock'
import { userAccessTransaction } from '../../src/auth/user-access-transaction'
import { applyDirectoryDeprovisionCandidate } from '../../src/directory/deprovision-ledger'
import { applyWithDeclaredUsers, BATCH_USER_PLAN_ATTEMPTS } from '../../src/directory/batch-user-plan'

type Issued = { sql: string; params: unknown[] | undefined }

/** A transaction of key holders over a client that records what it is asked. */
function harness() {
  const issued: Issued[] = []
  const outcomes: Array<'committed' | 'rolled back'> = []
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      issued.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
      return { rows: /set_config\(/.test(sql) ? [{ previous: '0' }] : [], rowCount: 0 }
    },
  }
  const seams = {
    transaction: async <R>(run: (c: typeof client) => Promise<R>): Promise<R> => {
      try {
        const value = await run(client)
        outcomes.push('committed')
        return value
      } catch (error) {
        outcomes.push('rolled back')
        throw error
      }
    },
    query: async () => ({ rows: [] }),
    now: () => Date.now(),
    sleep: async () => undefined,
  }
  const run = <T>(handler: (c: typeof client) => Promise<T>): Promise<T> => userAccessTransaction(handler as never, {}, seams as never)
  const keys = () => issued.filter(({ sql }) => /pg_advisory_xact_lock/.test(sql)).map(({ sql, params }) => `${/_shared/.test(sql) ? 'shared' : 'exclusive'}:${params?.[0]}:${params?.[1]}`)
  return { client, issued, outcomes, run, keys }
}

const gate = `shared:${USER_BATCH_NAMESPACE}:0`
const exclusive = (userId: string) => `exclusive:${USER_ACCESS_LOCK_NAMESPACE}:${deriveUserAccessLockKey(userId)}`

describe('a complete declaration', () => {
  it('takes the gate also when it names nobody; a declaration that is not complete and names nobody takes nothing', async () => {
    const complete = harness()
    await complete.run(async (client) => { await declareUserAccess(client, { exclusive: [] }, { complete: true }) })
    expect(complete.keys()).toEqual([gate])

    const plain = harness()
    await plain.run(async (client) => { await declareUserAccess(client, { exclusive: [] }) })
    expect(plain.issued).toEqual([])
  })

  it('is refused outside the transaction of key holders, before any statement', async () => {
    const issued: string[] = []
    const bare = { query: async (sql: string) => { issued.push(sql); return { rows: [{ previous: '0' }] } } }
    await expect(declareUserAccess(bare, { exclusive: ['user-a'] }, { complete: true })).rejects.toThrow('a complete declaration needs the transaction of key holders')
    expect(issued).toEqual([])
  })

  it('a user of the set is locked and written; a user outside it stops the transaction, with a code of its own', async () => {
    const h = harness()
    const outcome = await h.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a', 'user-b'] }, { complete: true })
      requireDeclaredForWrite(['user-a'])
      requireDeclaredForWrite(['user-b', 'user-a'])
      requireDeclaredForWrite(['user-a', 'user-late'])
      return 'not reached'
    }).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(UserAccessUndeclaredError)
    expect(outcome).toMatchObject({ code: USER_ACCESS_UNDECLARED_CODE, retryable: true })
    expect(h.outcomes).toEqual(['rolled back'])
    expect(h.keys()).toEqual([gate, ...[exclusive('user-a'), exclusive('user-b')].sort((x, y) => Number(x.split(':')[2]) - Number(y.split(':')[2]))])
  })

  it('the deprovision ledger asks before it takes a version row: a candidate that was not declared is refused with no statement issued for it, and a declared one gets its version row and then its users row', async () => {
    const candidate = (localUserId: string) => ({ localUserId, orgId: 'org-1', integrationId: 'integration-1', directoryAccountId: 'account-1', runId: 'run-1', triggeredBy: 'operator-1', policy: 'mark_inactive', write: true })
    const refused = harness()
    let declaredAt = -1
    const outcome = await refused.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'] }, { complete: true })
      declaredAt = refused.issued.length
      await applyDirectoryDeprovisionCandidate(client as never, candidate('user-late') as never)
    }).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(UserAccessUndeclaredError)
    expect(declaredAt).toBeGreaterThan(0)
    expect(refused.issued.slice(declaredAt)).toEqual([])
    expect(refused.outcomes).toEqual(['rolled back'])

    const admitted = harness()
    await admitted.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'] }, { complete: true })
      declaredAt = admitted.issued.length
      // The recording client finds no such user row, so the ledger stops after its lock step.
      await applyDirectoryDeprovisionCandidate(client as never, candidate('user-a') as never)
    })
    const after = admitted.issued.slice(declaredAt)
    expect(after[0].sql).toMatch(/^INSERT INTO subject_authorization_versions/)
    expect(after[0].params).toEqual([['user-a']])
    expect(after[1].sql).toBe('SELECT id FROM users WHERE id = $1::text FOR UPDATE')
  })

  it('the stop holds when the code that met it goes on: the transaction does not commit', async () => {
    const h = harness()
    let reached = false
    const outcome = await h.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'] }, { complete: true })
      try {
        requireDeclaredForWrite(['user-late'])
      } catch {
        // The caller treats it as the failure of one item and goes on with the next.
      }
      requireDeclaredForWrite(['user-a'])
      reached = true
      return 'returned normally'
    }).catch((error: unknown) => error)
    expect(reached).toBe(true)
    expect(outcome).toBeInstanceOf(UserAccessUndeclaredError)
    expect(h.outcomes).toEqual(['rolled back'])
  })

  it('a user declared shared may not be written; a user the transaction created may', async () => {
    const shared = harness()
    await expect(shared.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'], shared: ['user-seen'] }, { complete: true })
      requireDeclaredForWrite(['user-seen'])
    })).rejects.toBeInstanceOf(UserAccessUndeclaredError)

    const born = harness()
    await expect(born.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'] }, { complete: true })
      noteUserBornInTransaction('user-new')
      requireDeclaredForWrite(['user-new', 'user-a'])
      return 'done'
    })).resolves.toBe('done')
    expect(born.outcomes).toEqual(['committed'])
  })

  it('a user created in one transaction is not known to the next one', async () => {
    const first = harness()
    await first.run(async (client) => {
      await declareUserAccess(client, { exclusive: [] }, { complete: true })
      noteUserBornInTransaction('user-new')
    })
    const second = harness()
    await expect(second.run(async (client) => {
      await declareUserAccess(client, { exclusive: [] }, { complete: true })
      requireDeclaredForWrite(['user-new'])
    })).rejects.toBeInstanceOf(UserAccessUndeclaredError)
  })

  it('POSITIVE CONTROL: a transaction that did not declare a complete set is not held to anything', async () => {
    const h = harness()
    await expect(h.run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-a'] })
      requireDeclaredForWrite(['user-other'])
      return 'done'
    })).resolves.toBe('done')
    // Outside any transaction of key holders nothing is known and nothing is refused.
    expect(() => requireDeclaredForWrite(['user-other'])).not.toThrow()
  })
})

describe('where a transaction says that it created a user', () => {
  it('only where it inserts the user row, right before the insert, with the id of that row', () => {
    const root = path.resolve(__dirname, '../../src')
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(full)
      return entry.name.endsWith('.ts') ? [full] : []
    })
    const sites = walk(root).flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8')
      return [...text.matchAll(/(?<!function )\bnoteUserBornInTransaction\(([^)]*)\)\n([^\n]*)\n([^\n]*)/g)]
        .map((match) => ({ file: path.relative(root, file), argument: match[1], next: `${match[2].trim()} ${match[3].trim()}` }))
    })
    expect(sites).toEqual([
      { file: 'directory/directory-sync.ts', argument: 'userId', next: 'await client.query( `INSERT INTO users (' },
    ])
  })
})

describe('a batch writer that finds its users by reading', () => {
  const plan = (sets: string[][]) => {
    const reads = vi.fn(async () => sets[Math.min(reads.mock.calls.length - 1, sets.length - 1)])
    return reads
  }
  const options = (reads: () => Promise<readonly string[]>, capacity = 10) => ({
    batch: 'case',
    capacity,
    plan: reads,
    unstable: () => new Error('the users kept changing'),
  })

  it('declares what it read, without duplicates and in one order, and runs once when nothing changed', async () => {
    const reads = plan([['user-b', ' user-a ', 'user-b', '']])
    const applied: string[][] = []
    await expect(applyWithDeclaredUsers(options(reads), async (declared) => { applied.push([...declared]); return 'done' })).resolves.toBe('done')
    expect(applied).toEqual([['user-a', 'user-b']])
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('a batch over the capacity limit is refused before it is applied; at the limit it runs', async () => {
    const apply = vi.fn(async () => 'done')
    await expect(applyWithDeclaredUsers(options(plan([['a', 'b', 'c']]), 2), apply)).rejects.toBeInstanceOf(UserAccessBatchCapacityExceededError)
    expect(apply).not.toHaveBeenCalled()
    await expect(applyWithDeclaredUsers(options(plan([['a', 'b']]), 2), apply)).resolves.toBe('done')
  })

  it('a transaction stopped for an undeclared user is followed by one more, with the users read again', async () => {
    const reads = plan([['user-a'], ['user-a', 'user-late']])
    const applied: string[][] = []
    await expect(applyWithDeclaredUsers(options(reads), async (declared) => {
      applied.push([...declared])
      if (!declared.includes('user-late')) throw new UserAccessUndeclaredError()
      return 'done'
    })).resolves.toBe('done')
    expect(applied).toEqual([['user-a'], ['user-a', 'user-late']])
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('a second transaction stopped the same way is not followed by a third', async () => {
    expect(BATCH_USER_PLAN_ATTEMPTS).toBe(2)
    const reads = plan([['user-a']])
    const apply = vi.fn(async () => { throw new UserAccessUndeclaredError() })
    await expect(applyWithDeclaredUsers(options(reads), apply)).rejects.toThrow('the users kept changing')
    expect(apply).toHaveBeenCalledTimes(2)
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('the capacity limit is held against every plan, also the second', async () => {
    const reads = plan([['a'], ['a', 'b', 'c']])
    const apply = vi.fn(async () => { throw new UserAccessUndeclaredError() })
    await expect(applyWithDeclaredUsers(options(reads, 2), apply)).rejects.toBeInstanceOf(UserAccessBatchCapacityExceededError)
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('a failure of its own kind counts as changed users only when the writer says so; any other failure is passed on at once', async () => {
    const conflict = new Error('found a user after the inventory')
    const told = vi.fn(async () => { throw conflict })
    await expect(applyWithDeclaredUsers({ ...options(plan([['a']])), changed: (error) => error === conflict, unstable: (error) => error as Error }, told)).rejects.toBe(conflict)
    expect(told).toHaveBeenCalledTimes(2)

    const other = vi.fn(async () => { throw new Error('the database is gone') })
    await expect(applyWithDeclaredUsers(options(plan([['a']])), other)).rejects.toThrow('the database is gone')
    expect(other).toHaveBeenCalledTimes(1)
  })
})
