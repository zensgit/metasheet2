/**
 * Readiness report (ADR v5 C.1): the directory-sources section of MO-A1a, the registry and isolation sections of
 * MO-A2a, the strict-mode switches of MO-S1 (strict-mode-readiness.ts).
 *
 * Read-only and counts only: what turning `directory_sources` from `shadow` to `enforcing` would refuse today.
 * The four blockers are the same queries the switch guard runs (`mo.mo_oir_sources_guard`, B.2, as replaced by the
 * case-fold repair zzzz20261223090000), so a report with every blocker at zero is exactly a report the guard lets
 * through. An enterprise is its provider and key without regard to case (I-02): every comparison is case-folded. Nothing here names a person, an account or an
 * enterprise, an actor or a timestamp: the response type below is the whole allowed shape (the switch's mode, booleans
 * and counts, plus the names of active plugins), and the route tests assert its exact keys.
 */
import { isMultiOrgStrict } from './multi-org-mode'
import type { HardRuleReport } from './hard-rule-scanner'
import { readIsolationRule, readIsolationRules, type IsolationRulesQuery } from './isolation-rules'
import { isMultiOrgStrict } from './multi-org-mode'
import { isEntryOrgId } from './acting-org'
import { apiTokenCreatorInOrgSql } from './org-membership'
import { readStrictModeReadiness, type StrictModeReadiness } from './strict-mode-readiness'
import type { ClosedSurfaceReadiness } from './strict-mode-surface-gate'

export interface DirectorySourcesBlockers {
  /** Source rows whose claim number is not 0: another organization claimed the (case-folded) enterprise earlier.
   *  Enforcing mode binds claim 0 only; one row per organization and enterprise, and a claim whose holder is gone is
   *  handed over (`ods_claim_handover`), so nothing else carries another number. */
  enterpriseInSeveralOrganizations: number
  /** Source rows whose enterprise key is empty or only whitespace (any: spaces, tabs, newlines). */
  emptyEnterpriseKey: number
  /** Enterprises (organization, provider, key; case-folded) with more than one sync-enabled connection. */
  severalSyncConnections: number
  /** Enterprises (case-folded) whose accounts are not all owned by one connection. */
  accountsSplitAcrossConnections: number
}

export interface DirectorySourcesReadiness {
  /** The persisted `directory_sources` switch mode (`shadow` / `enforcing`), or null before its row exists. */
  mode: string | null
  /** True when every blocker is zero: the switch guard would accept `shadow -> enforcing`. */
  ready: boolean
  blockers: DirectorySourcesBlockers
  /** What enforcing mode would have refused so far: a count per rule of the shadow log. */
  shadowLog: Array<{ rule: string; count: number }>
  /** Organizations holding more than one bound enterprise (case-folded) of some provider (today's union semantics), each counted once. */
  organizationsWithSeveralEnterprises: number
  /** Enterprise transfers not yet applied or cancelled (`failed` can be scanned again); counted only, no production adapter exists. */
  unfinishedEnterpriseTransfers: number
  /** Sources that have never completed a sync. */
  neverSyncedSources: number
  sources: { total: number; bound: number; unbound: number }
}

const BLOCKER_SQL = `SELECT
  (SELECT count(*) FROM org_directory_sources WHERE tenant_claim <> 0) AS tenant_conflict,
  (SELECT count(*) FROM org_directory_sources WHERE tenant_key ~ '^[[:space:]]*$') AS empty_key,
  (SELECT count(*) FROM (SELECT 1 FROM directory_integrations WHERE sync_enabled
      GROUP BY org_id, lower(provider), lower(corp_id) HAVING count(*) > 1) s) AS sync_split,
  (SELECT count(*) FROM (SELECT DISTINCT j.org_id, lower(j.provider), lower(j.corp_id) FROM directory_integrations j
      WHERE EXISTS (SELECT 1 FROM directory_accounts a WHERE a.integration_id = j.id)
        AND EXISTS (SELECT 1 FROM directory_integrations k
                     WHERE k.org_id = j.org_id AND lower(k.provider) = lower(j.provider) AND lower(k.corp_id) = lower(j.corp_id)
                       AND k.id <> j.id
                       AND (k.sync_enabled OR EXISTS (SELECT 1 FROM directory_accounts b WHERE b.integration_id = k.id)))) o)
    AS owner_split`

const SUMMARY_SQL = `SELECT
  (SELECT count(DISTINCT org_id) FROM (SELECT org_id FROM org_directory_sources WHERE state = 'bound'
      GROUP BY org_id, lower(provider) HAVING count(DISTINCT lower(tenant_key)) > 1) m) AS several_enterprises,
  (SELECT count(*) FROM provider_org_transfers WHERE status NOT IN ('applied', 'cancelled')) AS unfinished_transfers,
  (SELECT count(*) FROM org_directory_sources WHERE first_synced_at IS NULL) AS never_synced,
  (SELECT count(*) FROM org_directory_sources) AS total,
  (SELECT count(*) FROM org_directory_sources WHERE state = 'bound') AS bound,
  (SELECT count(*) FROM org_directory_sources WHERE state = 'unbound') AS unbound`

const SHADOW_SQL = `SELECT rule, count(*) AS count FROM org_directory_source_shadow_log GROUP BY rule ORDER BY rule`

const n = (value: unknown): number => Number(value ?? 0)

/** Run inside one read-only snapshot so the counts agree with each other. */
export async function readDirectorySourcesReadiness(query: IsolationRulesQuery): Promise<DirectorySourcesReadiness> {
  const rule = await readIsolationRule(query, 'directory_sources')
  const b = (await query(BLOCKER_SQL)).rows[0] ?? {}
  const s = (await query(SUMMARY_SQL)).rows[0] ?? {}
  const shadow = (await query(SHADOW_SQL)).rows
  const blockers: DirectorySourcesBlockers = {
    enterpriseInSeveralOrganizations: n(b.tenant_conflict),
    emptyEnterpriseKey: n(b.empty_key),
    severalSyncConnections: n(b.sync_split),
    accountsSplitAcrossConnections: n(b.owner_split),
  }
  return {
    mode: rule?.mode ?? null,
    ready: Object.values(blockers).every(count => count === 0),
    blockers,
    shadowLog: shadow.map(row => ({ rule: String(row.rule), count: n(row.count) })),
    organizationsWithSeveralEnterprises: n(s.several_enterprises),
    unfinishedEnterpriseTransfers: n(s.unfinished_transfers),
    neverSyncedSources: n(s.never_synced),
    sources: { total: n(s.total), bound: n(s.bound), unbound: n(s.unbound) },
  }
}

export interface DirectorySourceRow {
  id: string
  orgId: string
  provider: string
  tenantKey: string
  state: 'bound' | 'unbound'
  slot: number | null
  claim: number
  firstSyncedAt: string | null
  integrationCount: number
  revision: number
  updatedAt: string
}

/** The source rows with how many connections hang under each; platform administrators only (route gate). */
export async function listDirectorySources(query: IsolationRulesQuery): Promise<DirectorySourceRow[]> {
  const result = await query(`SELECT s.id, s.org_id, s.provider, s.tenant_key, s.state, s.slot, s.tenant_claim,
      s.first_synced_at, s.revision, s.updated_at,
      (SELECT count(*) FROM directory_integrations i
        WHERE i.org_id = s.org_id AND lower(i.provider) = lower(s.provider) AND lower(i.corp_id) = lower(s.tenant_key)) AS integration_count
    FROM org_directory_sources s ORDER BY s.org_id, s.provider, s.slot NULLS LAST, s.tenant_key`)
  const iso = (value: unknown): string | null => value == null ? null : value instanceof Date ? value.toISOString() : String(value)
  return result.rows.map(row => ({
    id: String(row.id),
    orgId: String(row.org_id),
    provider: String(row.provider),
    tenantKey: String(row.tenant_key),
    state: row.state === 'unbound' ? 'unbound' : 'bound',
    slot: row.slot == null ? null : Number(row.slot),
    claim: n(row.tenant_claim),
    firstSyncedAt: iso(row.first_synced_at),
    integrationCount: n(row.integration_count),
    revision: n(row.revision),
    updatedAt: iso(row.updated_at) ?? '',
  }))
}

type ReadClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }
type ReadTransaction = <T>(handler: (client: ReadClient) => Promise<T>) => Promise<T>

async function inReadOnlySnapshot<T>(transaction: ReadTransaction, read: (query: IsolationRulesQuery) => Promise<T>): Promise<T> {
  return transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    return read((sql, params) => client.query(sql, params))
  })
}

/** The readiness section in one read-only snapshot. */
export function readDirectorySourcesReadinessSnapshot(transaction: ReadTransaction): Promise<DirectorySourcesReadiness> {
  return inReadOnlySnapshot(transaction, readDirectorySourcesReadiness)
}

/**
 * MO-A2a: the registry section (ADR v5 B.1, C.1 MO-A2a). Counts only, no organization id: what closing the registry
 * would refuse (the same two queries as `mo.mo_oir_registry_guard`), how many organizations the registry holds and
 * where they came from, the ids known only from business tables, and whether turning isolation on here latches.
 */
export interface RegistryReadiness {
  /** The persisted `registry` switch mode (`open` / `closed`). */
  mode: string | null
  /** True when both blockers are zero: the registry guard would accept `open -> closed`. */
  closeReady: boolean
  blockers: {
    /** Ids that are empty, carry white space around them, hold a control character or are longer than 512 characters
     *  (`NOT shape_ok`). */
    malformedIds: number
    /** Ids that differ from an earlier one only by letter case (`ci_rank > 0`). */
    caseConflicts: number
  }
  /** Registered organizations, by where they came from and by status. */
  organizations: { total: number; backfill: number; auto: number; api: number; active: number; suspended: number; closed: number }
  /** Organizations other than `default` with no membership, no directory connection and no profile: ids that only
   *  business tables carry. Each needs an owner decision before a second organization goes live (O-2). */
  onlyInBusinessTables: number
  /** Two or more organizations are registered: turning isolation on here latches multi-organization data, one way. */
  enablingIsolationLatches: boolean
}

/** MO-A2a: the isolation switch and the evidence ledger (E5), counts only; same function as the switch guard. */
export interface IsolationReadiness {
  /** The persisted `isolation` switch mode (`shadow` / `enforcing`). */
  mode: string | null
  /** The persisted `multi_org_data` latch (`absent` / `latched`). */
  multiOrgData: string | null
  /** Tables registered in `org_scoped_tables`. */
  scopedTables: number
  blockers: {
    /** Scoped tables the switch guard does not check yet (registered outside the tables MO-A2a's guard reads). */
    uncheckedTables: number
    /** Rows without a valid organization: an empty anchor where it is forbidden, an organization id that is empty or
     *  not registered, and attributed rows whose attribution is legacy or disagrees with the anchor. */
    unattributedRows: number
    /** Rows whose ownership evidence is a conflict, mixed or unassignable. */
    unresolvedEvidenceRows: number
    /** Rows whose organization differs from their latest settled verdict. */
    evidenceDriftRows: number
  }
}

export interface OrganizationReadiness { registry: RegistryReadiness; isolation: IsolationReadiness }

const REGISTRY_SQL = `SELECT
  count(*) FILTER (WHERE NOT shape_ok) AS malformed,
  count(*) FILTER (WHERE ci_rank > 0) AS case_conflicts,
  count(*) AS total,
  count(*) FILTER (WHERE origin = 'backfill') AS backfill,
  count(*) FILTER (WHERE origin = 'auto') AS auto,
  count(*) FILTER (WHERE origin = 'api') AS api,
  count(*) FILTER (WHERE status = 'active') AS active,
  count(*) FILTER (WHERE status = 'suspended') AS suspended,
  count(*) FILTER (WHERE status = 'closed') AS closed,
  count(*) FILTER (WHERE org_id <> 'default'
    AND NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.org_id = o.org_id)
    AND NOT EXISTS (SELECT 1 FROM directory_integrations i WHERE i.org_id = o.org_id)
    AND NOT EXISTS (SELECT 1 FROM org_profiles p WHERE p.org_id = o.org_id)) AS only_business
  FROM orgs o`

const ISOLATION_SQL = `SELECT count(*) AS scoped, count(*) FILTER (WHERE NOT checked) AS unchecked, COALESCE(sum(unattributed), 0) AS unattributed,
  COALESCE(sum(unresolved), 0) AS unresolved, COALESCE(sum(drift), 0) AS drift
  FROM mo.mo_scoped_table_blockers()`

/** Null on a database the MO-A2a migration has not reached yet (an image that runs before it). */
export async function readOrganizationReadiness(query: IsolationRulesQuery): Promise<OrganizationReadiness | null> {
  const present = (await query(`SELECT to_regclass('public.orgs') IS NOT NULL AS present`)).rows[0]
  if (present?.present !== true) return null
  const rules = await readIsolationRules(query)
  const mode = (rule: string): string | null => rules.find(state => state.rule === rule)?.mode ?? null
  const r = (await query(REGISTRY_SQL)).rows[0] ?? {}
  const i = (await query(ISOLATION_SQL)).rows[0] ?? {}
  const blockers = { malformedIds: n(r.malformed), caseConflicts: n(r.case_conflicts) }
  return {
    registry: {
      mode: mode('registry'),
      closeReady: blockers.malformedIds === 0 && blockers.caseConflicts === 0,
      blockers,
      organizations: {
        total: n(r.total), backfill: n(r.backfill), auto: n(r.auto), api: n(r.api),
        active: n(r.active), suspended: n(r.suspended), closed: n(r.closed),
      },
      onlyInBusinessTables: n(r.only_business),
      enablingIsolationLatches: n(r.total) >= 2,
    },
    isolation: {
      mode: mode('isolation'),
      multiOrgData: mode('multi_org_data'),
      scopedTables: n(i.scoped),
      blockers: {
        uncheckedTables: n(i.unchecked),
        unattributedRows: n(i.unattributed), unresolvedEvidenceRows: n(i.unresolved), evidenceDriftRows: n(i.drift),
      },
    },
  }
}

export interface HomeOrganizationReadiness {
  /** The persisted `single_home` switch mode (`shadow` / `enforcing` / `multi`). */
  mode: string | null
  /** True when both blockers are zero: the switch guard would accept `shadow -> enforcing`. */
  ready: boolean
  blockers: {
    /** Users active in more than one organization. */
    activeInSeveralOrganizations: number
    /** Users with an active membership that is not their home (a user with no home counts too). */
    activeOutsideHome: number
  }
  /** Users with a membership (active or not) and no home organization. */
  usersWithoutHome: number
  /** Users with no home organization who hold any right: a role, a code, a namespace, a delegated scope, a member group or
   *  something shared with them (`mo.mo_user_holds_grants`). In strict mode no organization administers them, and once
   *  this rule is enforced they are given no home either while they hold it. Has to be zero before isolation is turned on,
   *  and is brought there by giving each a home, or taking the rights away, while the rule still is in `shadow`. */
  usersWithRightsWithoutHome: number
  /** Directory sync members skipped by the last run of their connection because their home is elsewhere. */
  syncMembersSkipped: number
}

// The two blockers are the two queries of the switch guard (`mo.mo_oir_home_guard`), counting users. Who holds a right is
// asked of those without a home only: the function reads thirteen tables for each. It leaves out the two roles that do not
// keep a home from moving, and the administrator named by the account row alone; a purged account is nobody any more.
const HOME_SQL = `WITH homeless AS MATERIALIZED (SELECT u.id, u.role FROM users u
    WHERE u.purged_at IS NULL AND NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = u.id))
  SELECT
  (SELECT count(*) FROM (SELECT 1 FROM user_orgs WHERE is_active GROUP BY user_id HAVING count(*) > 1) d) AS dual,
  (SELECT count(DISTINCT o.user_id) FROM user_orgs o WHERE o.is_active
     AND NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = o.user_id AND h.org_id = o.org_id)) AS outside,
  (SELECT count(DISTINCT o.user_id) FROM user_orgs o
    WHERE NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = o.user_id)) AS homeless,
  (SELECT count(*) FROM homeless u WHERE u.role = 'admin'
     OR EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id) OR mo.mo_user_holds_grants(u.id)) AS homeless_rights,
  (SELECT count(*) FROM directory_home_org_reviews) AS skipped`

/** Null on a database the MO-A3a migration has not reached yet. */
export async function readHomeOrganizationReadiness(query: IsolationRulesQuery): Promise<HomeOrganizationReadiness | null> {
  const present = (await query(`SELECT to_regclass('public.user_home_org') IS NOT NULL AS present`)).rows[0]
  if (present?.present !== true) return null
  const rule = await readIsolationRule(query, 'single_home')
  const row = (await query(HOME_SQL)).rows[0] ?? {}
  const blockers = { activeInSeveralOrganizations: n(row.dual), activeOutsideHome: n(row.outside) }
  return {
    mode: rule?.mode ?? null,
    ready: blockers.activeInSeveralOrganizations === 0 && blockers.activeOutsideHome === 0,
    blockers,
    usersWithoutHome: n(row.homeless),
    usersWithRightsWithoutHome: n(row.homeless_rights),
    syncMembersSkipped: n(row.skipped),
  }
}

export interface SessionlessEntriesReadiness {
  /**
   * One row per registered organization in org_id order, including those with no entries. `configuredPublicForms` counts
   * the views whose public link is switched on and has a token, expired links included: it is what is configured, not
   * what can be opened now. `usableTokens` leaves out revoked and expired tokens, and those of an organization whose
   * id no token may act for.
   */
  byOrganization: Array<{ configuredPublicForms: number; usableTokens: number }>
  tokensWithoutOrganization: number
}

/**
 * Count configured public links. A token counts only when its creator and every listed object still belong. Null on a
 * database whose bases or API tokens have no organization column yet (MO-H1, MO-H3).
 */
export async function readSessionlessEntriesReadiness(query: IsolationRulesQuery): Promise<SessionlessEntriesReadiness | null> {
  const present = (await query(`SELECT count(*) = 2 AS present FROM information_schema.columns WHERE table_schema = 'public'
    AND column_name = 'org_id' AND table_name IN ('meta_bases', 'multitable_api_tokens')`)).rows[0]
  if (present?.present !== true) return null
  const result = await query(`WITH forms AS (
    SELECT b.org_id, count(*) AS total FROM meta_views v JOIN meta_sheets s ON s.id = v.sheet_id
       JOIN meta_bases b ON b.id = s.base_id
      WHERE b.deleted_at IS NULL AND s.deleted_at IS NULL
        AND v.config @> '{"publicForm":{"enabled":true}}'::jsonb
        AND jsonb_typeof(v.config #> '{publicForm,publicToken}') = 'string'
        AND btrim(v.config #>> '{publicForm,publicToken}') <> ''
      GROUP BY b.org_id
  ), tokens AS (
    SELECT t.org_id, count(*) AS total FROM multitable_api_tokens t
      WHERE NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at >= now())
        AND ${apiTokenCreatorInOrgSql('t.created_by', 't.org_id')}
        AND NOT EXISTS (SELECT FROM unnest(t.base_ids) a(id) WHERE NOT EXISTS
          (SELECT FROM meta_bases b WHERE b.id = a.id AND b.org_id = t.org_id))
        AND NOT EXISTS (SELECT FROM unnest(t.sheet_ids) a(id) WHERE NOT EXISTS
          (SELECT FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id
            WHERE s.id = a.id AND b.org_id = t.org_id))
      GROUP BY t.org_id
  )
  SELECT o.org_id, f.total AS forms, t.total AS tokens,
    (SELECT count(*) FROM multitable_api_tokens WHERE coalesce(org_id, '') = '') AS missing
    FROM orgs o LEFT JOIN forms f ON f.org_id = o.org_id
    LEFT JOIN tokens t ON t.org_id = o.org_id AND o.status = 'active' AND o.org_id <> ''
    ORDER BY o.org_id`)
  return {
    byOrganization: result.rows.map(row => ({
      configuredPublicForms: n(row.forms),
      usableTokens: isEntryOrgId(String(row.org_id)) ? n(row.tokens) : 0,
    })),
    tokensWithoutOrganization: n(result.rows[0]?.missing),
  }
}

/** The whole report: the directory-sources section, the registry and isolation sections (null before MO-A2a), the home
 *  organization section (null before MO-A3a), the strict-mode switches and the hard-rule scan of MO-H0. */
export type ReadinessReport = DirectorySourcesReadiness & {
  registry: RegistryReadiness | null
  isolation: IsolationReadiness | null
  home: HomeOrganizationReadiness | null
  strictMode: StrictModeReadiness
  /** Approvals no business page shows. GET /api/admin/approvals/unattributed lists them. */
  approvalsWithoutOrganization?: number
  sessionlessEntries?: SessionlessEntriesReadiness
  /** Null here: the scan reads every referencing row, so it runs on its own connection and only when asked for
   *  (hard-rule-scan-run.ts), and on production it is an owner step (O-1). The route fills it in. */
  hardRules: HardRuleReport | null
}

export async function readReadiness(
  query: IsolationRulesQuery, activePlugins?: readonly string[], closedSurfaces?: ClosedSurfaceReadiness,
): Promise<ReadinessReport> {
  const sources = await readDirectorySourcesReadiness(query)
  const organization = await readOrganizationReadiness(query)
  const home = await readHomeOrganizationReadiness(query)
  const strictMode = await readStrictModeReadiness(query, organization !== null, activePlugins, closedSurfaces)
  const report: ReadinessReport = { ...sources, registry: organization?.registry ?? null, isolation: organization?.isolation ?? null, home, strictMode, hardRules: null }
  if (isMultiOrgStrict() && organization && home) {
    const approvals = await query('SELECT count(*) AS total FROM approval_instances WHERE org_id IS NULL')
    report.approvalsWithoutOrganization = n(approvals.rows[0]?.total)
  }
  const sessionless = isMultiOrgStrict() && organization && home ? await readSessionlessEntriesReadiness(query) : null
  if (sessionless) report.sessionlessEntries = sessionless
  return report
}

/** The whole report in one read-only snapshot, so the sections agree with each other (route entry point). */
export function readReadinessSnapshot(
  transaction: ReadTransaction, activePlugins?: readonly string[], closedSurfaces?: ClosedSurfaceReadiness,
): Promise<ReadinessReport> {
  return inReadOnlySnapshot(transaction, query => readReadiness(query, activePlugins, closedSurfaces))
}

/** The source rows and the switch in one read-only snapshot (route entry point). */
export function listDirectorySourcesSnapshot(transaction: ReadTransaction): Promise<{ mode: string | null; items: DirectorySourceRow[] }> {
  return inReadOnlySnapshot(transaction, async query => ({
    mode: (await readIsolationRule(query, 'directory_sources'))?.mode ?? null,
    items: await listDirectorySources(query),
  }))
}
