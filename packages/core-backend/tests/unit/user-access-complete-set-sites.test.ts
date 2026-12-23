/**
 * The places that lock the row of a user or write its facts on behalf of a transaction opened
 * elsewhere. Inside a transaction that declared a complete set, each of them refuses a user outside
 * the set before it issues a statement; for a user of the set, and in a transaction that declared
 * no complete set, it works as before.
 */
import { describe, expect, it } from 'vitest'
import { applySelectedCredentialLegs, sealExactAndCredentialSessions } from '../../src/auth/strict-credential-chain'
import { declareUserAccess, UserAccessUndeclaredError } from '../../src/auth/user-access-lock'
import { userAccessTransaction } from '../../src/auth/user-access-transaction'
import { lockUsersForAccessGraphWrite, supersedeDeprovisionEvidenceForAccessGraphWrite } from '../../src/directory/access-graph-mutex'

type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number }> }

/** Runs `work` in a transaction of key holders; `declared` is declared first, complete when asked. Returns what was issued after the declaration. */
async function inTransaction(declared: string[], complete: boolean, work: (client: Client) => Promise<unknown>): Promise<{ outcome: unknown; issued: string[] }> {
  const issued: string[] = []
  let recording = false
  const client: Client = {
    query: async (sql, params) => {
      const text = sql.replace(/\s+/g, ' ').trim()
      if (recording) issued.push(text)
      if (/set_config\(/.test(text)) return { rows: [{ previous: '0' }] }
      if (/FROM users WHERE id = \$1::text FOR UPDATE/.test(text)) {
        return { rows: [{ id: params?.[0], name: null, email: null, username: null, mobile: null, activation_status: 'activated', role: 'user', is_active: true, access_generation: '0', deleted_at: null, purged_at: null }] }
      }
      if (/RETURNING/.test(text)) return { rows: [{ access_generation: '1' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  }
  const seams = {
    transaction: async <R>(run: (c: Client) => Promise<R>): Promise<R> => run(client),
    query: async () => ({ rows: [] }),
    now: () => Date.now(),
    sleep: async () => undefined,
  }
  const outcome = await userAccessTransaction(async (c) => {
    await declareUserAccess(c as never, { exclusive: declared }, complete ? { complete: true } : {})
    recording = true
    return work(c as never)
  }, {}, seams as never).catch((error: unknown) => error)
  return { outcome, issued }
}

const SITES: Array<[string, (client: Client, userId: string) => Promise<unknown>]> = [
  ['the row lock of the access graph writers', (client, userId) => lockUsersForAccessGraphWrite(client, [userId])],
  ['the evidence and generation write of the access graph writers', (client, userId) => supersedeDeprovisionEvidenceForAccessGraphWrite(client, { userIds: [userId], actorId: 'actor', reason: 'case' })],
  ['the session and token legs of a credential revocation', (client, userId) => applySelectedCredentialLegs(client as never, { userId, actorId: 'actor', reason: 'case', legs: { sessions: true, tokens: false } as never })],
  ['the watermark of a credential revocation', (client, userId) => sealExactAndCredentialSessions(client as never, { userId, actorId: 'actor', reason: 'case', grantIds: [], legs: { sessions: true, tokens: false } as never })],
]

describe.each(SITES)('%s', (_site, run) => {
  it('refuses a user outside a complete set before it issues a statement', async () => {
    const { outcome, issued } = await inTransaction(['user-a'], true, (client) => run(client, 'user-late'))
    expect(outcome).toBeInstanceOf(UserAccessUndeclaredError)
    expect(issued).toEqual([])
  })

  it('POSITIVE CONTROL: goes on to its statements for a user of the set, and in a transaction that declared no complete set', async () => {
    const inside = await inTransaction(['user-a'], true, (client) => run(client, 'user-a').catch((error: unknown) => error))
    expect(inside.outcome).not.toBeInstanceOf(UserAccessUndeclaredError)
    expect(inside.issued.length).toBeGreaterThan(0)

    const open = await inTransaction(['user-a'], false, (client) => run(client, 'user-late').catch((error: unknown) => error))
    expect(open.outcome).not.toBeInstanceOf(UserAccessUndeclaredError)
    expect(open.issued.length).toBeGreaterThan(0)
  })
})
