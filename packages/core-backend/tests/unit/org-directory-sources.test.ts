/**
 * MO-A1b refusal codes (ADR v5 C.1): the constraint name decides, never the message text.
 *  - every constraint the ADR names maps to its code and status; the two exits of one rule share a code;
 *  - a constraint name under another SQLSTATE, an unknown constraint, a message that merely mentions a constraint,
 *    and a non-error are not source refusals (the caller handles them as before);
 *  - the tenant family is decided after reading the sources again: held by another organization, or by the
 *    organization itself under another spelling;
 *  - the switch variable is exactly 'true'.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/pg', () => ({ pool: null, query: vi.fn(), transaction: vi.fn(), getPoolStats: vi.fn() }))

import {
  DIRECTORY_SOURCE_REFUSALS,
  DISCARD_DELETED_WITH_CONNECTION,
  DISCARD_SOFT_REFERENCES,
  ENFORCEMENT_BLOCKERS,
  directorySourceRefusalOf,
  isDirectorySourceCommandsEnabled,
  resolveDirectorySourceRefusal,
} from '../../src/directory/org-directory-sources'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import type { ReferenceColumnEntry } from '../org-isolation/manifests/types'

const pgError = (code: string, constraint: string, message = 'localized server text') => Object.assign(new Error(message), { code, constraint })

describe('MO-A1b refusal codes', () => {
  it('maps every constraint the ADR names to its code (C.1 MO-A1b, in order)', () => {
    const cases: Array<[string, string, number, string]> = [
      ['23505', 'ods_tenant_one_org', 409, 'DIRECTORY_CORP_BOUND_ELSEWHERE'],
      ['23505', 'ods_tenant_claim', 409, 'DIRECTORY_CORP_BOUND_ELSEWHERE'],
      ['23505', 'ods_one_live_source', 409, 'DIRECTORY_PROVIDER_SLOT_TAKEN'],
      ['23503', 'di_source_live_fk', 409, 'DIRECTORY_SOURCE_UNBOUND'],
      ['23503', 'dsr_source_live_fk', 409, 'DIRECTORY_SOURCE_UNBOUND'],
      ['23514', 'di_triple_immutable', 409, 'DIRECTORY_SOURCE_TRIPLE_IMMUTABLE'],
      ['23505', 'ods_one_sync_connection', 409, 'DIRECTORY_SYNC_CONNECTION_TAKEN'],
      ['23505', 'di_one_sync_connection', 409, 'DIRECTORY_SYNC_CONNECTION_TAKEN'],
      ['23514', 'ods_history_kept', 409, 'DIRECTORY_SOURCE_HAS_HISTORY'],
      ['23514', 'ods_local_bound', 409, 'DIRECTORY_SOURCE_LOCAL_FIXED'],
      ['23514', 'ods_empty_key', 422, 'DIRECTORY_SOURCE_EMPTY_KEY'],
      ['23514', 'org_closed', 409, 'ORG_CLOSED'],
      ['23503', 'org_not_registered', 404, 'ORG_NOT_FOUND'],
      // The index and trigger behind the same two rules, and the switch table's own refusals.
      ['23505', 'ods_one_slot', 409, 'DIRECTORY_PROVIDER_SLOT_TAKEN'],
      ['23514', 'ods_triple_immutable', 409, 'DIRECTORY_SOURCE_TRIPLE_IMMUTABLE'],
      ['23514', 'oir_latched', 409, 'DIRECTORY_SOURCES_LATCHED'],
      ['23514', 'oir_isolation_depends', 409, 'DIRECTORY_SOURCES_ISOLATION_DEPENDS'],
      ['23514', 'oir_missing', 503, 'DIRECTORY_SOURCES_RULE_MISSING'],
    ]
    for (const [code, constraint, status, expected] of cases) {
      const refusal = directorySourceRefusalOf(pgError(code, constraint))
      expect(refusal, constraint).not.toBeNull()
      expect({ status: refusal!.status, code: refusal!.code, constraint: refusal!.constraint }).toEqual({ status, code: expected, constraint })
      expect(refusal!.message).not.toContain('localized server text')
    }
    expect(Object.keys(DIRECTORY_SOURCE_REFUSALS).sort()).toEqual(cases.map(([, constraint]) => constraint).sort())
  })

  it('maps each switch-guard blocker to DIRECTORY_SOURCES_NOT_READY naming it', () => {
    for (const constraint of Object.values(ENFORCEMENT_BLOCKERS)) {
      const refusal = directorySourceRefusalOf(pgError('23514', constraint))
      expect(refusal).toMatchObject({ status: 409, code: 'DIRECTORY_SOURCES_NOT_READY', details: { blockers: [constraint] } })
    }
  })

  it('is not a source refusal: another SQLSTATE, an unknown constraint, a name only in the text, a lease conflict, not an error', () => {
    expect(directorySourceRefusalOf(pgError('40001', 'ods_tenant_claim'))).toBeNull()
    expect(directorySourceRefusalOf(pgError('23505', 'uq_directory_sync_runs_one_running_per_integration'))).toBeNull()
    expect(directorySourceRefusalOf(pgError('23505', 'directory_integrations_org_provider_name_key'))).toBeNull()
    expect(directorySourceRefusalOf(Object.assign(new Error('violates ods_tenant_claim'), { code: '23505' }))).toBeNull()
    expect(directorySourceRefusalOf(new Error('ods_one_live_source'))).toBeNull()
    expect(directorySourceRefusalOf(null)).toBeNull()
    expect(directorySourceRefusalOf('ods_tenant_claim')).toBeNull()
  })

  it('decides the tenant family after reading the sources again: another organization, or the organization itself', async () => {
    const target = { orgId: 'org-a', provider: 'DingTalk', tenantKey: 'Corp-1' }
    const elsewhere = { query: vi.fn(async () => ({ rows: [{ elsewhere: true }] })) }
    expect((await resolveDirectorySourceRefusal(pgError('23505', 'ods_tenant_claim'), target, elsewhere))?.code).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
    expect(elsewhere.query.mock.calls[0][0]).toMatch(/lower\(provider\) = lower\(\$2\) AND lower\(tenant_key\) = lower\(\$3\) AND org_id <> \$1/)
    expect(elsewhere.query.mock.calls[0][1]).toEqual(['org-a', 'DingTalk', 'Corp-1'])
    const itself = { query: vi.fn(async () => ({ rows: [{ elsewhere: false }] })) }
    expect((await resolveDirectorySourceRefusal(pgError('23505', 'ods_tenant_claim'), target, itself))?.code).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
    // Outside the tenant family nothing is read again.
    const untouched = { query: vi.fn() }
    expect((await resolveDirectorySourceRefusal(pgError('23503', 'di_source_live_fk'), target, untouched))?.code).toBe('DIRECTORY_SOURCE_UNBOUND')
    expect(await resolveDirectorySourceRefusal(new Error('other'), target, untouched)).toBeNull()
    expect(untouched.query).not.toHaveBeenCalled()
    // When the second read fails, the constraint's own code stands.
    const broken = { query: vi.fn(async () => { throw new Error('down') }) }
    expect((await resolveDirectorySourceRefusal(pgError('23505', 'ods_tenant_one_org'), target, broken))?.code).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
  })

  it('deletes only the sync runs together with a discarded connection (the whitelist is pinned)', () => {
    expect([...DISCARD_DELETED_WITH_CONNECTION]).toEqual(['public.directory_sync_runs.directory_sync_runs_integration_id_fkey'])
  })
})

/**
 * The discard finds foreign keys in the system catalog; a column that holds a connection or run id WITHOUT one is
 * invisible there and must be listed by hand. The reference manifest is closed over every `_id` column of the schema,
 * so the list is held equal to its rows for those two tables: a new such column fails here until it is classified.
 */
describe('MO-A1b discard: references without a foreign key', () => {
  const TARGETS = ['directory_integrations', 'directory_sync_runs']
  /** `table.column -> target` of every manifest column pointing at a connection or run with no foreign key to it. */
  const softColumnsOf = (manifest: Readonly<Record<string, ReferenceColumnEntry>>) => Object.fromEntries(
    Object.entries(manifest)
      .filter(([key, entry]) => {
        if (!TARGETS.includes(entry.target)) return false
        const column = key.slice(key.indexOf('.') + 1)
        // `name: (columns) -> target(columns)`: a key of THIS column towards its target.
        return !(entry.fks ?? []).some((fk) => {
          const match = /: \(([^)]*)\) -> (\w+)\(/.exec(fk)
          return match !== null && match[2] === entry.target && match[1].split(',').includes(column)
        })
      })
      .map(([key, entry]) => [key, entry.target]),
  )
  const entries = () => Object.entries(DISCARD_SOFT_REFERENCES)
    .flatMap(([table, columns]) => Object.entries(columns).map(([column, entry]) => [`${table}.${column}`, entry] as const))
  const TABLE_OF = { connection: 'directory_integrations', run: 'directory_sync_runs' } as const
  const listed = () => Object.fromEntries(entries().map(([key, entry]) => [key, TABLE_OF[entry.holds]]))

  it('lists exactly the manifest columns that point at a connection or run without a foreign key', () => {
    expect(listed()).toEqual(softColumnsOf(REFERENCE_COLUMNS))
  })

  it('notices a column missing from the list, a new column in the manifest, and a dropped foreign key', () => {
    const real = softColumnsOf(REFERENCE_COLUMNS)
    const { 'dingtalk_todo_mirrors.integration_id': dropped, ...shorter } = listed()
    expect(dropped).toBe('directory_integrations')
    expect(shorter).not.toEqual(real)
    const added = { ...REFERENCE_COLUMNS, 'new_table.integration_id': { target: 'directory_integrations', rule: 'X' as const, owner: 'MO-A1b' } }
    expect(Object.keys(softColumnsOf(added))).toContain('new_table.integration_id')
    expect(softColumnsOf(added)).not.toEqual(listed())
    const unkeyed = { ...REFERENCE_COLUMNS, 'directory_accounts.integration_id': { ...REFERENCE_COLUMNS['directory_accounts.integration_id'], fks: [] } }
    expect(Object.keys(softColumnsOf(unkeyed))).toContain('directory_accounts.integration_id')
  })

  it('blocks on exactly the two kinds of live rows; every entry says why', () => {
    const blocking = entries().filter(([, entry]) => entry.blocksWhile !== null).map(([key]) => key)
    expect(blocking.sort()).toEqual([
      'dingtalk_todo_mirrors.integration_id',
      'security_action_challenges.connection_id',
      'security_action_challenges.method_connection_id',
    ])
    for (const [key, entry] of entries()) expect(entry.reason.length, key).toBeGreaterThan(20)
  })
})

describe('MULTI_ORG_DIRECTORY_SOURCES_ENABLED', () => {
  const prior = process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
  afterEach(() => {
    if (prior === undefined) delete process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
    else process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = prior
  })

  it('is on for exactly "true" and read on every call', () => {
    for (const value of [undefined, '', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
      if (value === undefined) delete process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED
      else process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = value
      expect(isDirectorySourceCommandsEnabled(), String(value)).toBe(false)
    }
    process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = 'true'
    expect(isDirectorySourceCommandsEnabled()).toBe(true)
  })
})
