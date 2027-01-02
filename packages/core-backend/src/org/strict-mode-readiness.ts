/**
 * Readiness report, the switches section (ADR v5 C.1 MO-S1): what has to hold before strict multi-organization mode
 * is turned on.
 *
 * Whether a switch is on is answered by the parser the code that obeys it uses, never by a comparison written here,
 * so a report that says "off" cannot disagree with the running code. Several older switches accept '1', 'yes' or
 * 'on'; the report says which class the configured value is in, so it can be rewritten to the exact 'true' before
 * those parsers are ever narrowed. No value is ever returned: names, classes, booleans and counts only.
 */
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'
import { shouldAutoLinkEmail, shouldAutoProvision, shouldRequireGrant } from '../auth/dingtalk-account-admission-flags'
import { isDingTalkContainerLoginEnabled } from '../auth/dingtalk-container-login-flag'
import { DirectoryWebLoginError, readDirectoryWebLogin } from '../auth/directory-web-login'
import { DINGTALK_LOGIN_SOURCE_SQL, readDingTalkLoginAppEnv } from '../auth/dingtalk-login-source'
import { isSecurityActionProofEnabled } from '../auth/security-action-proof-flag'
import { isPlmEnabled } from '../config/product-mode'
import { isDirectoryDeprovisionEnabled } from '../directory/deprovision-flag'
import { isDingTalkIntegrationScopedCredentialsEnabled } from '../integrations/dingtalk/integration-scoped-credentials-flag'
import { isDingTalkCorpAllowed } from '../integrations/dingtalk/runtime-policy'
import { isRealtimeRevalidationEnabled } from '../realtime-authz/revalidation-flag'
import { isOrgPinEnabled } from '../services/approval-instance-readability'
import { isMetricsStreamEnabled } from '../services/metrics-stream-flag'
import type { IsolationRulesQuery } from './isolation-rules'
import { readClosedSurfaces, type ClosedSurfaceReadiness } from './strict-mode-surface-gate'

/** `exact-true`: the literal 'true'. `loose-true`: the parser takes it as on although it is not that literal.
 *  `default-on`: unset, and unset means on. `off`: the parser takes it as off. */
export type SwitchReading = 'exact-true' | 'loose-true' | 'default-on' | 'off'

/** `unset`: the variable must not be set to anything that turns it on. `report-only`: shown, never blocking. */
export type SwitchRequirement = 'on' | 'off' | 'unset' | 'report-only'

export interface SwitchReadiness {
  key: string
  reading: SwitchReading
  requirement: SwitchRequirement
  met: boolean
}

/** One application sign-in can use. `resolvesToOneBoundSource`: it names exactly one active connection that sign-in
 *  accepts (enterprise allowed, not moved to strict DingTalk login), whose directory source is bound and belongs to an
 *  active organization (and, for the web selection, the selected connection with a readable secret). False when not
 *  configured. */
export interface SignInApplication {
  configured: boolean
  resolvesToOneBoundSource: boolean
}

/** What the unique indexes of the member groups do with a name that is used twice. */
export interface MemberGroupNameReadiness {
  /** One over exactly the organization and the name, in either order, is valid and covers every row: a name is taken once in
   *  an organization. */
  uniquePerOrganization: boolean
  /** None refuses a name because another organization uses it. One that is not valid or covers some rows only counts too:
   *  it can refuse all the same. */
  olderIndexRemoved: boolean
  met: boolean
}

export interface StrictModeReadiness {
  /** Every switch and sign-in requirement is met, no sample or test plugin is active, the closed surfaces are closed and the
   *  names of member groups are kept apart by organization. */
  ready: boolean
  activePlugins: string[]
  /** The sample and test plugins among them. Their routes look at no organization, so each has to be switched off. */
  pluginsToDisable: string[]
  /** The surfaces that close in strict mode, and whether this server closes them. */
  closedSurfaces: ClosedSurfaceReadiness
  /** A name of a member group is taken inside its organization only. */
  memberGroupNamesPerOrganization: MemberGroupNameReadiness
  switches: SwitchReadiness[]
  /** Every DingTalk application users can sign in with must resolve. */
  loginSource: {
    /** The application saved in the directory for web scan sign-in: when present, web sign-in uses it and not the
     *  environment's (routes/auth.ts, /dingtalk/callback). */
    webSelection: SignInApplication
    /** The process environment's application: in-app sign-in, binding and activation, and web sign-in without a
     *  selection. */
    environment: SignInApplication
    met: boolean
  }
  /** Active platform administrators with no active organization membership: in strict mode they can use the
   *  platform commands and nothing else. A count, not a blocker. */
  platformAdministratorsWithoutOrganization: number
}

/** The plugin's own reader of MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED (the one read of that variable). A package
 *  that does not ship the plugin (attendance-only on-prem) has nothing that obeys the switch: it reads off, so the
 *  requirement is reported unmet and the report is still answered. */
function isStockPreparationTenantClaimRequired(): boolean {
  const root = resolve(__dirname, '../..')
  const workspace = resolve(root, basename(root) === 'dist' ? '../../..' : '../..')
  try {
    const routes = createRequire(__filename)(resolve(workspace, 'plugins/plugin-integration-core/lib/http-routes.cjs')) as {
      __internals: { stockPreparationTenantClaimRequired(): boolean }
    }
    return routes.__internals.stockPreparationTenantClaimRequired()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return false
    throw error
  }
}

interface SwitchSpec {
  key: string
  requirement: SwitchRequirement
  enabled: () => boolean
}

// Every reader is called inside an arrow, never referenced here: this list is built when the module loads.
const SWITCHES: readonly SwitchSpec[] = [
  { key: 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', requirement: 'on', enabled: () => isStockPreparationTenantClaimRequired() },
  { key: 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', requirement: 'on', enabled: () => isDingTalkIntegrationScopedCredentialsEnabled() },
  { key: 'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', requirement: 'on', enabled: () => isRealtimeRevalidationEnabled() },
  { key: 'DINGTALK_AUTH_AUTO_LINK_EMAIL', requirement: 'off', enabled: () => shouldAutoLinkEmail() },
  { key: 'DINGTALK_AUTH_AUTO_PROVISION', requirement: 'off', enabled: () => shouldAutoProvision() },
  // With several organizations an account signs in with DingTalk only once its permission is on record.
  { key: 'DINGTALK_AUTH_REQUIRE_GRANT', requirement: 'on', enabled: () => shouldRequireGrant() },
  { key: 'ENABLE_PLM', requirement: 'off', enabled: () => isPlmEnabled() },
  // The core reads it nowhere; the attendance plugin and the test setup take the exact 'true'.
  { key: 'RBAC_BYPASS', requirement: 'unset', enabled: () => process.env.RBAC_BYPASS === 'true' },
  { key: 'ENABLE_METRICS_STREAM', requirement: 'off', enabled: () => isMetricsStreamEnabled() },
  { key: 'DIRECTORY_DEPROVISION_ENABLED', requirement: 'report-only', enabled: () => isDirectoryDeprovisionEnabled() },
  { key: 'APPROVAL_S1_ORG_PIN_ENABLED', requirement: 'report-only', enabled: () => isOrgPinEnabled() },
  { key: 'DINGTALK_CONTAINER_LOGIN_ENABLED', requirement: 'report-only', enabled: () => isDingTalkContainerLoginEnabled() },
  // Off, nobody can confirm a new way to sign in to an account that exists, and every such change is refused.
  { key: 'SECURITY_ACTION_PROOF_ENABLED', requirement: 'report-only', enabled: () => isSecurityActionProofEnabled() },
]

function readSwitch(spec: SwitchSpec): SwitchReadiness {
  const raw = process.env[spec.key]
  const enabled = spec.enabled()
  const reading: SwitchReading = !enabled ? 'off' : raw === 'true' ? 'exact-true' : raw === undefined || raw.trim() === '' ? 'default-on' : 'loose-true'
  const met = spec.requirement === 'on' ? enabled
    : spec.requirement === 'off' ? !enabled
    : spec.requirement === 'unset' ? raw === undefined || raw === ''
    : true
  return { key: spec.key, reading, requirement: spec.requirement, met }
}

// Source keys are stored folded to lower case (zzzz20261223090000); the connection keeps the enterprise as entered.
const BOUND_SOURCE_SQL = `SELECT 1 AS found FROM org_directory_sources
  WHERE org_id = $1 AND provider = 'dingtalk' AND tenant_key = lower($2) AND state = 'bound'`
// Both statements ask the registry only where there is one: MO-A2a adds `orgs`, and the report also reads a database
// that migration has not reached.
const OWNED_BY_ACTIVE_ORG = ` AND EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = $1 AND o.status = 'active')`

// Who the platform gate admits (ensurePlatformAdmin, routes/admin-directory.ts): the role 'admin' from the account or
// from RBAC, or the '*:*' permission by any grant. `users.is_admin` alone admits nobody, so it does not count.
const platformAdminWithoutOrgSql = (registry: boolean): string => `SELECT count(*) AS count FROM users u
  WHERE u.is_active = true AND u.activation_status = 'activated'
    AND (to_jsonb(u) ->> 'deleted_at') IS NULL AND (to_jsonb(u) ->> 'purged_at') IS NULL
    AND (u.role <> 'disabled' OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'))
    AND (u.role = 'admin'
      OR to_jsonb(u.permissions) ? '*:*'
      OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin')
      OR EXISTS (SELECT 1 FROM user_permissions up WHERE up.user_id = u.id AND up.permission_code = '*:*')
      OR EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
                  WHERE ur.user_id = u.id AND rp.permission_code = '*:*'))
    AND NOT EXISTS (SELECT 1 FROM user_orgs uo${registry ? ` JOIN orgs o ON o.org_id = uo.org_id AND o.status = 'active'` : ''}
                     WHERE uo.user_id = u.id AND uo.is_active = true)`

/** A connection moved to strict DingTalk login is refused by this build's sign-in routes. A plain read: the report's
 *  transaction is read-only, so the locking reader sign-in uses cannot serve here. */
async function movedToStrictLogin(query: IsolationRulesQuery, connectionId: unknown): Promise<boolean> {
  const table = (await query(`SELECT to_regclass('directory_connection_login_scope') IS NOT NULL AS present`)).rows[0]
  if (table?.present !== true) return false
  return (await query('SELECT 1 AS found FROM directory_connection_login_scope WHERE connection_id = $1::uuid', [connectionId])).rows.length > 0
}

/** The same selection sign-in makes for an application and enterprise, then: would sign-in there lead anywhere? */
async function resolvesToOneBoundSource(
  query: IsolationRulesQuery, registry: boolean, appKey: string, corp: string | null, connectionId?: string,
): Promise<boolean> {
  const rows = (await query(DINGTALK_LOGIN_SOURCE_SQL, [appKey, corp])).rows
  const row = rows.length === 1 ? rows[0] : undefined
  if (!row || row.status !== 'active' || !row.corp_id || !row.org_id) return false
  if (connectionId !== undefined && row.id !== connectionId) return false
  if (!isDingTalkCorpAllowed(String(row.corp_id))) return false
  const bound = await query(registry ? BOUND_SOURCE_SQL + OWNED_BY_ACTIVE_ORG : BOUND_SOURCE_SQL, [row.org_id, row.corp_id])
  return bound.rows.length === 1 && !await movedToStrictLogin(query, row.id)
}

async function readWebSelection(query: IsolationRulesQuery, registry: boolean): Promise<SignInApplication> {
  const unresolved: SignInApplication = { configured: true, resolvesToOneBoundSource: false }
  let selected: Awaited<ReturnType<typeof readDirectoryWebLogin>>
  try {
    selected = await readDirectoryWebLogin(false, { query })
  } catch (error) {
    // A saved application that sign-in refuses (changed, inactive, no secret, not allowed) does not resolve.
    if (!(error instanceof DirectoryWebLoginError)) throw error
    return unresolved
  }
  if (!selected) return { configured: false, resolvesToOneBoundSource: false }
  // Sign-in decrypts the saved secret to exchange the code: one it cannot read signs nobody in.
  const readable = await readDirectoryWebLogin(true, { query }).then(login => !!login?.config.clientSecret, () => false)
  if (!readable) return unresolved
  const { clientId, corpId } = selected.config
  return { configured: true, resolvesToOneBoundSource: await resolvesToOneBoundSource(query, registry, clientId, corpId, selected.id) }
}

async function readEnvironmentApplication(query: IsolationRulesQuery, registry: boolean): Promise<SignInApplication> {
  const { appKey, configuredCorp } = readDingTalkLoginAppEnv()
  if (!appKey) return { configured: false, resolvesToOneBoundSource: false }
  // Two names for the application that disagree: ordinary sign-in takes one of them, strict DingTalk login neither.
  const names = [process.env.DINGTALK_CLIENT_ID?.trim(), process.env.DINGTALK_APP_KEY?.trim()].filter(Boolean)
  if (new Set(names).size > 1) return { configured: true, resolvesToOneBoundSource: false }
  return { configured: true, resolvesToOneBoundSource: await resolvesToOneBoundSource(query, registry, appKey, configuredCorp) }
}

async function readLoginSource(query: IsolationRulesQuery, registry: boolean): Promise<StrictModeReadiness['loginSource']> {
  const webSelection = await readWebSelection(query, registry)
  const environment = await readEnvironmentApplication(query, registry)
  const met = [webSelection, environment].every(app => !app.configured || app.resolvesToOneBoundSource)
  return { webSelection, environment, met }
}

// By what an index does and not by its name.
const UNIQUE_MEMBER_GROUP_INDEXES_SQL = `SELECT i.indisvalid AND i.indpred IS NULL AS complete,
    ARRAY(SELECT pg_get_indexdef(i.indexrelid, n, true) FROM generate_series(1, i.indnkeyatts) AS n ORDER BY 1) AS keys
  FROM pg_index i WHERE i.indrelid = to_regclass('platform_member_groups') AND i.indisunique`

async function readMemberGroupNames(query: IsolationRulesQuery): Promise<MemberGroupNameReadiness> {
  const indexes = (await query(UNIQUE_MEMBER_GROUP_INDEXES_SQL)).rows as Array<{ complete: boolean; keys: string[] }>
  const uniquePerOrganization = indexes.some(({ complete, keys }) => complete && keys.join() === 'name,org_id')
  // With neither the organization nor the id of the group among its keys, rows of two organizations can collide.
  const olderIndexRemoved = indexes.every(({ keys }) => keys.includes('org_id') || keys.includes('id'))
  return { uniquePerOrganization, olderIndexRemoved, met: uniquePerOrganization && olderIndexRemoved }
}

const SAMPLE_AND_TEST_PLUGINS = new Set(['hello-world', 'plugin-test-a', 'plugin-test-b', 'sample-basic'])

/** `registry`: the database has the organization registry (MO-A2a). Without `closedSurfaces` nobody looked: not met. */
export async function readStrictModeReadiness(
  query: IsolationRulesQuery, registry = true, activePlugins: readonly string[] = [],
  closedSurfaces: ClosedSurfaceReadiness = readClosedSurfaces(undefined),
): Promise<StrictModeReadiness> {
  const switches = SWITCHES.map(readSwitch)
  const loginSource = await readLoginSource(query, registry)
  const admins = (await query(platformAdminWithoutOrgSql(registry))).rows[0]
  const memberGroupNamesPerOrganization = await readMemberGroupNames(query)
  const pluginsToDisable = activePlugins.filter(name => SAMPLE_AND_TEST_PLUGINS.has(name)).sort()
  return {
    ready: loginSource.met && switches.every(item => item.met) && pluginsToDisable.length === 0 && closedSurfaces.met
      && memberGroupNamesPerOrganization.met,
    activePlugins: [...activePlugins].sort(),
    pluginsToDisable,
    closedSurfaces,
    memberGroupNamesPerOrganization,
    switches,
    loginSource,
    platformAdministratorsWithoutOrganization: Number(admins?.count ?? 0),
  }
}
