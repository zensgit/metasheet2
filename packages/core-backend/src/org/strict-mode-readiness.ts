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
import { shouldAutoLinkEmail, shouldAutoProvision } from '../auth/dingtalk-account-admission-flags'
import { isDingTalkContainerLoginEnabled } from '../auth/dingtalk-container-login-flag'
import { DirectoryWebLoginError, readDirectoryWebLogin } from '../auth/directory-web-login'
import { DINGTALK_LOGIN_SOURCE_SQL, readDingTalkLoginAppEnv } from '../auth/dingtalk-login-source'
import { isPlmEnabled } from '../config/product-mode'
import { isDirectoryDeprovisionEnabled } from '../directory/deprovision-flag'
import { isDingTalkIntegrationScopedCredentialsEnabled } from '../integrations/dingtalk/integration-scoped-credentials-flag'
import { isRealtimeRevalidationEnabled } from '../realtime-authz/revalidation-flag'
import { isOrgPinEnabled } from '../services/approval-instance-readability'
import { isMetricsStreamEnabled } from '../services/metrics-stream-flag'
import type { IsolationRulesQuery } from './isolation-rules'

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

/** One application sign-in can use. `resolvesToOneBoundSource`: it names exactly one active connection whose
 *  directory source is bound (and, for the web selection, the selected connection). False when not configured. */
export interface SignInApplication {
  configured: boolean
  resolvesToOneBoundSource: boolean
}

export interface StrictModeReadiness {
  /** True when every switch requirement is met and every sign-in application resolves. */
  ready: boolean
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

/** The plugin's own reader of MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED (the one read of that variable). */
function isStockPreparationTenantClaimRequired(): boolean {
  const root = resolve(__dirname, '../..')
  const workspace = resolve(root, basename(root) === 'dist' ? '../../..' : '../..')
  const routes = createRequire(__filename)(resolve(workspace, 'plugins/plugin-integration-core/lib/http-routes.cjs')) as {
    __internals: { stockPreparationTenantClaimRequired(): boolean }
  }
  return routes.__internals.stockPreparationTenantClaimRequired()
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
  { key: 'ENABLE_PLM', requirement: 'off', enabled: () => isPlmEnabled() },
  // The core reads it nowhere; the attendance plugin and the test setup take the exact 'true'.
  { key: 'RBAC_BYPASS', requirement: 'unset', enabled: () => process.env.RBAC_BYPASS === 'true' },
  { key: 'ENABLE_METRICS_STREAM', requirement: 'off', enabled: () => isMetricsStreamEnabled() },
  { key: 'DIRECTORY_DEPROVISION_ENABLED', requirement: 'report-only', enabled: () => isDirectoryDeprovisionEnabled() },
  { key: 'APPROVAL_S1_ORG_PIN_ENABLED', requirement: 'report-only', enabled: () => isOrgPinEnabled() },
  { key: 'DINGTALK_CONTAINER_LOGIN_ENABLED', requirement: 'report-only', enabled: () => isDingTalkContainerLoginEnabled() },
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

// Who the platform gate admits (ensurePlatformAdmin, routes/admin-directory.ts): the role 'admin' from the account or
// from RBAC, or the '*:*' permission by any grant. `users.is_admin` alone admits nobody, so it does not count.
const PLATFORM_ADMIN_WITHOUT_ORG_SQL = `SELECT count(*) AS count FROM users u
  WHERE u.is_active = true AND u.activation_status = 'activated'
    AND (to_jsonb(u) ->> 'deleted_at') IS NULL AND (to_jsonb(u) ->> 'purged_at') IS NULL
    AND (u.role <> 'disabled' OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'))
    AND (u.role = 'admin'
      OR to_jsonb(u.permissions) ? '*:*'
      OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin')
      OR EXISTS (SELECT 1 FROM user_permissions up WHERE up.user_id = u.id AND up.permission_code = '*:*')
      OR EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
                  WHERE ur.user_id = u.id AND rp.permission_code = '*:*'))
    AND NOT EXISTS (SELECT 1 FROM user_orgs uo WHERE uo.user_id = u.id AND uo.is_active = true)`

/** The same selection sign-in makes for an application and enterprise, then: is that connection's source bound? */
async function resolvesToOneBoundSource(
  query: IsolationRulesQuery, appKey: string, corp: string | null, connectionId?: string,
): Promise<boolean> {
  const rows = (await query(DINGTALK_LOGIN_SOURCE_SQL, [appKey, corp])).rows
  const row = rows.length === 1 ? rows[0] : undefined
  if (!row || row.status !== 'active' || !row.corp_id || !row.org_id) return false
  if (connectionId !== undefined && row.id !== connectionId) return false
  return (await query(BOUND_SOURCE_SQL, [row.org_id, row.corp_id])).rows.length === 1
}

async function readWebSelection(query: IsolationRulesQuery): Promise<SignInApplication> {
  let selected: Awaited<ReturnType<typeof readDirectoryWebLogin>>
  try {
    selected = await readDirectoryWebLogin(false, { query })
  } catch (error) {
    // A saved application that sign-in refuses (changed, inactive, no secret, not allowed) does not resolve.
    if (!(error instanceof DirectoryWebLoginError)) throw error
    return { configured: true, resolvesToOneBoundSource: false }
  }
  if (!selected) return { configured: false, resolvesToOneBoundSource: false }
  const { clientId, corpId } = selected.config
  return { configured: true, resolvesToOneBoundSource: await resolvesToOneBoundSource(query, clientId, corpId, selected.id) }
}

async function readEnvironmentApplication(query: IsolationRulesQuery): Promise<SignInApplication> {
  const { appKey, configuredCorp } = readDingTalkLoginAppEnv()
  if (!appKey) return { configured: false, resolvesToOneBoundSource: false }
  return { configured: true, resolvesToOneBoundSource: await resolvesToOneBoundSource(query, appKey, configuredCorp) }
}

async function readLoginSource(query: IsolationRulesQuery): Promise<StrictModeReadiness['loginSource']> {
  const webSelection = await readWebSelection(query)
  const environment = await readEnvironmentApplication(query)
  const met = [webSelection, environment].every(app => !app.configured || app.resolvesToOneBoundSource)
  return { webSelection, environment, met }
}

export async function readStrictModeReadiness(query: IsolationRulesQuery): Promise<StrictModeReadiness> {
  const switches = SWITCHES.map(readSwitch)
  const loginSource = await readLoginSource(query)
  const admins = (await query(PLATFORM_ADMIN_WITHOUT_ORG_SQL)).rows[0]
  return {
    ready: loginSource.met && switches.every(item => item.met),
    switches,
    loginSource,
    platformAdministratorsWithoutOrganization: Number(admins?.count ?? 0),
  }
}
