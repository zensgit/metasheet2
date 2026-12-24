/**
 * MO-A1b source commands without a database: the decisions the service takes on its own, which a real database run
 * cannot reach since the case-fold repair (rows are stored folded) or the switch table (its rows cannot be removed).
 * The database module is replaced by a scripted client; every statement the command issues is recorded.
 *  - the switch command needs the switch row; without it the refusal is 503 DIRECTORY_SOURCES_RULE_MISSING, typed;
 *  - the local source is recognised whatever the case of its provider, before any write;
 *  - a refusal after the transaction rolled back is decided on the source read again: a changed revision wins;
 *  - rebind takes the next free slot of the organization and provider case-folded;
 *  - a closed or unknown organization is refused before any write;
 *  - discard refuses a source with history before locking or deleting anything.
 * (Mutation run on cbe270615, gaps 3, 4, 6, 7 and the two "the database still refuses" rows.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pg = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ pool: null, query: pg.query, transaction: pg.transaction, getPoolStats: vi.fn() }))

import {
  DirectorySourceRefusedError,
  assertDirectoryConnectionOrgOpen,
  discardDirectorySource,
  rebindDirectorySource,
  setDirectorySourcesEnforcement,
  unbindDirectorySource,
} from '../../src/directory/org-directory-sources'
import { IsolationRuleMissingError, switchIsolationRule } from '../../src/org/isolation-rules'

type Rows = { rows: Array<Record<string, unknown>> }
type Script = (sql: string, params?: unknown[]) => Rows | Promise<Rows>

const SOURCE_ID = '7a000000-0000-4000-8000-000000000007'
const sourceRow = (over: Record<string, unknown> = {}) => ({
  id: SOURCE_ID, org_id: 'org-a', provider: 'dingtalk', tenant_key: 'corp-a', state: 'bound', slot: 0, tenant_claim: 0,
  first_synced_at: null, revision: '3', ...over,
})
const input = { sourceId: SOURCE_ID, expectedRevision: 3, actorId: 'admin-1' }

let statements: string[]
function scriptTransaction(script: Script): void {
  pg.transaction.mockImplementation(async (handler: (client: { query: Script }) => unknown) => handler({
    query: async (sql: string, params?: unknown[]) => { statements.push(sql); return script(sql, params) },
  }))
}
async function refusalOf(run: Promise<unknown>): Promise<DirectorySourceRefusedError> {
  const error = await run.then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(DirectorySourceRefusedError)
  return error as DirectorySourceRefusedError
}
const pgError = (code: string, constraint: string) => Object.assign(new Error('localized server text'), { code, constraint })

beforeEach(() => {
  vi.clearAllMocks()
  statements = []
})

describe('the switch command without its row', () => {
  it('switchIsolationRule throws IsolationRuleMissingError and writes nothing', async () => {
    const client = { query: vi.fn(async (sql: string) => (/FOR UPDATE/.test(sql) ? { rows: [{ rule: 'isolation', mode: 'shadow', revision: '1', changed_by: 'm', changed_at: new Date() }] } : { rows: [] })) }
    const error = await switchIsolationRule(client, { rule: 'directory_sources', mode: 'enforcing', actor: 'a' }).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(IsolationRuleMissingError)
    expect(client.query).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls[0][0]).toMatch(/SELECT rule, mode, revision, changed_by, changed_at FROM org_isolation_rules ORDER BY rule FOR UPDATE/)
  })

  it('setDirectorySourcesEnforcement answers 503 DIRECTORY_SOURCES_RULE_MISSING (typed), not a generic error', async () => {
    scriptTransaction(() => ({ rows: [] }))
    const refusal = await refusalOf(setDirectorySourcesEnforcement({ mode: 'enforcing', actorId: 'admin-1' }))
    expect({ status: refusal.status, code: refusal.code }).toEqual({ status: 503, code: 'DIRECTORY_SOURCES_RULE_MISSING' })
    expect(statements.some((sql) => /^\s*UPDATE/.test(sql))).toBe(false)
  })
})

describe('the local source, whatever the case of its provider', () => {
  for (const provider of ['local', 'LOCAL', 'Local']) {
    it(`unbind, rebind and discard refuse provider "${provider}" with DIRECTORY_SOURCE_LOCAL_FIXED before any write`, async () => {
      scriptTransaction((sql) => (/FROM org_directory_sources WHERE id = \$1/.test(sql) ? { rows: [sourceRow({ provider, state: 'bound' })] } : { rows: [] }))
      pg.query.mockResolvedValue({ rows: [sourceRow({ provider })] })
      for (const command of [unbindDirectorySource, rebindDirectorySource, discardDirectorySource]) {
        const refusal = await refusalOf(command(input))
        expect(refusal.code).toBe('DIRECTORY_SOURCE_LOCAL_FIXED')
      }
      expect(statements.filter((sql) => /^\s*(UPDATE|DELETE)/.test(sql))).toEqual([])
    })
  }
})

describe('a refusal decided after the rollback, on the source read again', () => {
  const failingUpdate = (constraint: string): Script => (sql) => {
    if (/FROM org_directory_sources WHERE id = \$1/.test(sql)) return { rows: [sourceRow()] }
    if (/^\s*UPDATE org_directory_sources/.test(sql)) throw pgError('23503', constraint)
    return { rows: [] }
  }

  it('a revision that moved after the losing statement answers DIRECTORY_SOURCE_CHANGED, not the constraint', async () => {
    scriptTransaction(failingUpdate('di_source_live_fk'))
    pg.query.mockImplementation(async (sql: string) => (/FROM org_directory_sources WHERE id = \$1/.test(sql) ? { rows: [sourceRow({ revision: '4' })] } : { rows: [] }))
    const refusal = await refusalOf(unbindDirectorySource(input))
    expect({ code: refusal.code, details: refusal.details, constraint: refusal.constraint }).toEqual({ code: 'DIRECTORY_SOURCE_CHANGED', details: { revision: 4 }, constraint: 'di_source_live_fk' })
  })

  it('an unchanged revision lets the constraint decide (a live connection, no running run)', async () => {
    scriptTransaction(failingUpdate('di_source_live_fk'))
    pg.query.mockImplementation(async (sql: string) => (/FROM org_directory_sources WHERE id = \$1/.test(sql) ? { rows: [sourceRow()] } : { rows: [] }))
    expect((await refusalOf(unbindDirectorySource(input))).code).toBe('DIRECTORY_SOURCE_CONNECTION_LIVE')
  })

  it('a source that disappeared meanwhile answers not found', async () => {
    scriptTransaction(failingUpdate('dsr_source_live_fk'))
    pg.query.mockResolvedValue({ rows: [] })
    const error = await unbindDirectorySource(input).then(() => null, (e: unknown) => e)
    expect((error as { code?: string }).code).toBe('DIRECTORY_SOURCE_NOT_FOUND')
  })
})

describe('rebind takes the next free slot of the organization and provider, case-folded', () => {
  it('the slot is the highest slot of the organization and folded provider plus one', async () => {
    scriptTransaction((sql) => {
      if (/FROM org_directory_sources WHERE id = \$1/.test(sql)) return { rows: [sourceRow({ state: 'unbound', slot: null })] }
      if (/^\s*UPDATE org_directory_sources s SET state = 'bound'/.test(sql)) return { rows: [sourceRow({ state: 'bound', slot: 0, revision: '4' })] }
      return { rows: [] }
    })
    await rebindDirectorySource(input)
    const update = statements.find((sql) => /^\s*UPDATE org_directory_sources s SET state = 'bound'/.test(sql)) ?? ''
    expect(update.replace(/\s+/g, ' ')).toContain('WHERE o.org_id = s.org_id AND lower(o.provider) = lower(s.provider)')
  })
})

describe('refused before any write', () => {
  it('a closed organization and an unknown one are refused by the service itself (the database would refuse too)', async () => {
    const reader = (status?: string) => ({ query: vi.fn(async () => ({ rows: status ? [{ status }] : [] })) })
    expect((await refusalOf(assertDirectoryConnectionOrgOpen('org-c', reader('closed')))).code).toBe('ORG_CLOSED')
    expect((await refusalOf(assertDirectoryConnectionOrgOpen('org-x', reader()))).code).toBe('ORG_NOT_FOUND')
    await expect(assertDirectoryConnectionOrgOpen('org-a', reader('active'))).resolves.toBeUndefined()
    await expect(assertDirectoryConnectionOrgOpen('org-s', reader('suspended'))).resolves.toBeUndefined()
    const exact = reader('active')
    await assertDirectoryConnectionOrgOpen('\u00a0org-a', exact)
    expect(exact.query.mock.calls[0]).toEqual(['SELECT status FROM orgs WHERE org_id = $1', ['\u00a0org-a']])
  })

  it('discard refuses a source with history before it locks or deletes anything', async () => {
    scriptTransaction((sql) => (/FROM org_directory_sources WHERE id = \$1/.test(sql) ? { rows: [sourceRow({ first_synced_at: new Date('2026-12-01T00:00:00Z') })] } : { rows: [] }))
    expect((await refusalOf(discardDirectorySource(input))).code).toBe('DIRECTORY_SOURCE_HAS_HISTORY')
    expect(statements.filter((sql) => /FOR UPDATE|^\s*DELETE/.test(sql))).toEqual([])
  })
})
