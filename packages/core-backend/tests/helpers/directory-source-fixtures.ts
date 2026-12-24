/**
 * MO-A1b test fixtures for directory sources (ADR v5 B.2, C.1 "夹具").
 *
 * A source row is never inserted by hand here: a connection row is, and the database's own triggers create, slot
 * and claim its source, exactly as production writes do. The helpers take any `query` function (a pool, a client in
 * an open transaction) and return plain rows.
 *  - seedDirectorySource: one connection of (organization, provider, enterprise), and the source it hangs under.
 *  - markSourceUnboundForTest: takes the connections of a source out of live use (inactive, not syncing), then
 *    unbinds the source — the state the unbind command leaves, reached without the command.
 *  - withSourceEnforcement: runs a body with `directory_sources = enforcing`, and puts the previous mode back after.
 */
import { randomUUID } from 'node:crypto'

type Row = Record<string, unknown>
export type FixtureQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>

export interface SeededDirectorySource {
  integrationId: string
  sourceId: string
  orgId: string
  provider: string
  tenantKey: string
  state: string
  slot: number | null
  claim: number
  revision: number
}

export interface SeedDirectorySourceOptions {
  provider?: string
  status?: 'active' | 'inactive'
  syncEnabled?: boolean
  name?: string
  /** The connection's config; a DingTalk-shaped one by default, so a sync entry reads it as production rows. */
  config?: Record<string, unknown>
}

async function sourceOf(query: FixtureQuery, orgId: string, provider: string, tenantKey: string): Promise<Row> {
  const result = await query(
    `SELECT id, state, slot, tenant_claim, revision FROM org_directory_sources
      WHERE org_id = $1 AND lower(provider) = lower($2) AND lower(tenant_key) = lower($3)`,
    [orgId, provider, tenantKey],
  )
  if (!result.rows[0]) throw new Error(`no directory source for ${orgId}/${provider}/${tenantKey}`)
  return result.rows[0]
}

export async function seedDirectorySource(
  query: FixtureQuery,
  orgId: string,
  tenantKey: string,
  options: SeedDirectorySourceOptions = {},
): Promise<SeededDirectorySource> {
  const provider = options.provider ?? 'dingtalk'
  const inserted = await query(
    `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id`,
    [orgId, provider, options.name ?? `fixture-${randomUUID().slice(0, 8)}`, tenantKey, options.status ?? 'active', options.syncEnabled ?? false,
      JSON.stringify(options.config ?? { appKey: `key-${tenantKey}`, appSecret: 'seeded-secret' })],
  )
  const source = await sourceOf(query, orgId, provider, tenantKey)
  return {
    integrationId: String(inserted.rows[0].id),
    sourceId: String(source.id),
    orgId,
    provider,
    tenantKey,
    state: String(source.state),
    slot: source.slot == null ? null : Number(source.slot),
    claim: Number(source.tenant_claim),
    revision: Number(source.revision),
  }
}

/** Unbind a source without the command: its connections leave live use first (`di_source_live_fk`). */
export async function markSourceUnboundForTest(query: FixtureQuery, sourceId: string): Promise<{ revision: number }> {
  await query(
    `UPDATE directory_integrations i SET status = 'inactive', sync_enabled = false
       FROM org_directory_sources s
      WHERE s.id = $1 AND i.org_id = s.org_id AND lower(i.provider) = lower(s.provider) AND lower(i.corp_id) = lower(s.tenant_key)`,
    [sourceId],
  )
  const updated = await query(
    `UPDATE org_directory_sources SET state = 'unbound', slot = NULL, updated_by = 'test:fixture' WHERE id = $1 RETURNING revision`,
    [sourceId],
  )
  return { revision: Number(updated.rows[0].revision) }
}

/** Takes a source's connections out of live use (inactive, not syncing), so the source can be unbound. */
export async function retireConnectionsForTest(query: FixtureQuery, sourceId: string): Promise<void> {
  await query(
    `UPDATE directory_integrations i SET status = 'inactive', sync_enabled = false
       FROM org_directory_sources s
      WHERE s.id = $1 AND i.org_id = s.org_id AND lower(i.provider) = lower(s.provider) AND lower(i.corp_id) = lower(s.tenant_key)`,
    [sourceId],
  )
}

export async function directorySourcesMode(query: FixtureQuery): Promise<string> {
  const result = await query(`SELECT mode FROM org_isolation_rules WHERE rule = 'directory_sources'`)
  return String(result.rows[0]?.mode)
}

/**
 * Runs `body` with the persisted switch at `enforcing` (the switch guard must accept: no blocker in the database),
 * then restores the mode it found.
 */
export async function withSourceEnforcement<T>(query: FixtureQuery, body: () => Promise<T>): Promise<T> {
  const before = await directorySourcesMode(query)
  if (before !== 'enforcing') {
    await query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test:fixture' WHERE rule = 'directory_sources'`)
  }
  try {
    return await body()
  } finally {
    if (before !== 'enforcing') {
      await query(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test:fixture' WHERE rule = 'directory_sources'`, [before])
    }
  }
}
