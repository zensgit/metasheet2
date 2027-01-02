import { STOCK_PREPARATION_PROJECT_SHEET_OBJECT_ID_PATTERN } from './multitable/stock-preparation-project-sheet-grant-contract'

const INTEGRATION_CORE_PLUGIN_NAME = 'plugin-integration-core'
const INTEGRATION_CORE_STOCK_ACTIONS_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON'
const INTEGRATION_CORE_TABLE_ACTIONS_ENV = 'INTEGRATION_CORE_TABLE_ACTIONS_JSON'
const INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_ENV = 'INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON'
const C6_TEST_FAILURE_INJECTION_ENABLED_ENV = 'METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED'
const INTEGRATION_CORE_CUSTOMER_PACKS_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH'
const INTEGRATION_CORE_EXT_FIELD_MAPPING_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_EXT_FIELD_MAPPING_PATH'
const INTEGRATION_CORE_CUSTOMER_PACK_ORGS_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACK_ORGS_PATH'
const INTEGRATION_CORE_B2A_REGISTRY_PATH_ENV = 'INTEGRATION_CORE_B2A_REGISTRY_PATH'
const INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH'
// Pre-pilot fix batch 8(f) (batch-refresh pre-flip, register R-91): the 备料分批拉取 pilot's server-held declarations.
const INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH'

function parsePluginJsonEnv(env: NodeJS.ProcessEnv, key: string): unknown {
  const raw = env[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`${key} must be valid JSON`)
  }
}

function assertPluginActionConfigShape(value: unknown, key: string): unknown {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return value
  throw new Error(`${key} must be a JSON array or object`)
}

function assertPluginObjectConfigShape(value: unknown, key: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  throw new Error(`${key} must be a JSON object`)
}

/**
 * Deploy-time DATA read out of a file the env var NAMES, as opposed to settings an env var can
 * carry inline.
 *
 * Customer packs were the first of these: a real pack carries ~20 extension columns and
 * dictionaries running to hundreds of entries, which is why the catalog module takes one whole
 * object off server config and deliberately offers no env fallback ("an environment variable cannot
 * carry a pack"). The source->`ext_` field mapping is the second: it is the same kind of artifact
 * (a reviewable object naming a tenant's own legacy column names) read by the same posture, so it
 * shares this reader rather than growing a parallel one that could drift from it.
 *
 * Fail-closed at both ends: unset -> the key is omitted -> the consuming catalog/mapping is empty
 * -> the capability is dormant (there is no "allow everything" state). Set but
 * unreadable/malformed/wrong-shape -> THROW rather than silently degrade to nothing, so a typo in
 * the path cannot look exactly like "nothing configured". A half-configured catalog must never
 * become a partial one.
 *
 * How far that throw travels is NOT this function's to promise, and an earlier version of this note
 * overstated it by saying "throw at startup". `resolvePluginRuntimeConfig` is called from plugin
 * activation, and the caller wraps plugin loading in a try/catch that logs and continues serving
 * (see the plugin-loading block in index.ts). So a bad path here fails the PLUGIN, loudly, in the
 * log — it does not stop the process. Anyone who needs boot to abort has to change that catch, not
 * this file.
 *
 * The file is expected to be an uncommitted local file on the deployment's own machine — pack and
 * mapping contents are customer data and must not live in this repository.
 *
 * `shapeDescription` is spelled by the caller so each key's error names the shape THAT key wants;
 * it is a fixed string per call site, never anything derived from the environment.
 */
function readDeployJsonObjectFile(
  env: NodeJS.ProcessEnv,
  key: string,
  shapeDescription: string
): Record<string, unknown> | undefined {
  const raw = env[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  const filePath = raw.trim()
  let contents: string
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    contents = (require('node:fs') as typeof import('node:fs')).readFileSync(filePath, 'utf8')
  } catch {
    // Values-free: the path itself is deployment topology, so it is named by ENV KEY, never echoed.
    throw new Error(`${key} points at a file that could not be read`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch {
    throw new Error(`${key} must point at a file containing valid JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} must point at ${shapeDescription}`)
  }
  return parsed as Record<string, unknown>
}

function parseBooleanEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === 'true' || normalized === '1'
}

// An explicit plugin policy takes precedence over the plugin's per-request env fallback.
// Admit deployment sandbox objects only. Project sheets inherit that authorization through
// their registry binding and must never be listed directly as deployment targets.
function resolveSelectedDispatchSandbox(env: NodeJS.ProcessEnv) {
  if (env.STOCK_PREP_SANDBOX_MODE !== 'true'
    || env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED !== 'true'
    || env.STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED !== 'true') return undefined

  const raw = env.STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS
  if (typeof raw !== 'string') return undefined
  const allowedTargetObjectIds = raw.split(',').map(id => id.trim()).filter(Boolean)
  if (!allowedTargetObjectIds.length || allowedTargetObjectIds.some(id =>
    !/^plm_stock_preparation_sandbox(?:[_-][a-zA-Z0-9_-]+)?$/.test(id)
    || STOCK_PREPARATION_PROJECT_SHEET_OBJECT_ID_PATTERN.test(id))) return undefined

  return {
    enabled: true,
    allowedTargetObjectIds,
    captureSelectedDispatchPreviews: true,
    enableSelectedReductions: env.STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED === 'true',
  }
}

export function resolvePluginRuntimeConfig(
  manifestName: string,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  if (manifestName !== INTEGRATION_CORE_PLUGIN_NAME) return {}

  const stockPreparationTableActions = assertPluginActionConfigShape(
    parsePluginJsonEnv(env, INTEGRATION_CORE_STOCK_ACTIONS_ENV),
    INTEGRATION_CORE_STOCK_ACTIONS_ENV
  )
  const tableActions = assertPluginActionConfigShape(
    parsePluginJsonEnv(env, INTEGRATION_CORE_TABLE_ACTIONS_ENV),
    INTEGRATION_CORE_TABLE_ACTIONS_ENV
  )
  const c6TestFailureInjection = assertPluginObjectConfigShape(
    parsePluginJsonEnv(env, INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_ENV),
    INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_ENV
  )
  const c6TestFailureInjectionDeployEnabled = parseBooleanEnv(env, C6_TEST_FAILURE_INJECTION_ENABLED_ENV)
  const stockPreparationCustomerPacks = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_CUSTOMER_PACKS_PATH_ENV,
    'a JSON object keyed by packId'
  )
  // Which organization each configured pack belongs to, in a deployment with several. A file of its own because the
  // pack format's keys are closed. Unset -> no bindings -> every pack belongs to the `default` organization. The plugin
  // validates it and refuses to register on a wrong one.
  const stockPreparationCustomerPackOrgs = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_CUSTOMER_PACK_ORGS_PATH_ENV,
    'a JSON object with a list of bindings'
  )
  // The source->`ext_` mapping half of the same line. A pack says WHICH tenant columns exist; this
  // says WHERE their values come from. Without this key the mapper has no config, produces no
  // mapping, and the refresh path is byte-identical to a deployment that never heard of it.
  const stockPreparationExtFieldMapping = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_EXT_FIELD_MAPPING_PATH_ENV,
    'a JSON object'
  )
  // B2a TRIAL REGISTRATION — the third artifact on this reader, and the one that ARMS a gate rather
  // than supplying data to one.
  //
  // The other two are inputs to a capability: without a pack there are no `ext_` columns, without a
  // mapping no `ext_` values. This one is the reverse. Unset -> the key is omitted -> the plugin's
  // registry is `null` -> the B2a gate is DORMANT and every stock-prep source read behaves exactly
  // as it did before this key existed (synthetic fixtures, local demos and the whole existing test
  // corpus are untouched). SET -> the gate is ARMED and every gated stock-prep read must match a
  // live, in-scope, unexpired registration or be refused before the source adapter is invoked.
  //
  // So "unreadable/malformed -> THROW" matters even more here than it does for the other two: a typo
  // in this path must never be indistinguishable from "no registry configured", because that
  // difference is the difference between a gate and no gate. The throw names the ENV KEY and never
  // echoes the path, same as its siblings.
  //
  // A registration file carries owner names, expiry dates and a customer's project numbers. It is a
  // reviewed, signed-off artifact that belongs in a file on the deployment's own machine — never
  // inline in a process environment where it cannot be diffed.
  const b2aTrialRegistry = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_B2A_REGISTRY_PATH_ENV,
    'a JSON object with registryId, registryVersion and registrations'
  )
  // 通知下一步 (light 备料 handoff): the ordered chain of steps, WHO handles each one, and which
  // DingTalk group destinations get told. Fourth artifact on this reader, and the same posture as
  // its siblings for the same reason — a chain names a tenant's own people and their group robots,
  // which is reviewable deployment data, not a setting you can sensibly inline in an environment
  // variable.
  //
  // UNSET -> the key is omitted -> the plugin's chain is unconfigured -> the advance route refuses
  // with a named 501 before it touches the store, the notifier or the audit trail, and the whole
  // deployment is byte-identical to one that never heard of this feature. There is no partially-on
  // state and no default chain: nobody gets an implied approval route.
  //
  // SET-but-malformed -> THROW. This matters more here than anywhere else on this reader, because
  // the failure being prevented is SILENCE. For a catalog, a typo'd path degrades to "no extension
  // columns" and someone notices the missing columns; for a NOTIFICATION CHAIN, a typo'd path would
  // degrade to "notify nobody", which looks exactly like a correctly-configured deployment right up
  // until the day someone asks why the warehouse never heard about a finished 备料. "Typo" and
  // "nothing configured" must never be indistinguishable when the difference is whether anyone gets
  // told anything at all. The throw names the ENV KEY and never echoes the path, same as its
  // siblings.
  //
  // This file only reads the artifact and shape-checks that it is a JSON object; the plugin owns
  // validating the steps array, the handler ids and the destination ids inside it.
  const stockPreparationHandoff = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH_ENV,
    'a JSON object with an ordered steps array'
  )
  // 备料分批拉取 PILOT DECLARATIONS (pre-pilot fix batch 8(f), register R-91) — the fifth artifact on this reader. Before
  // it the two server-held pilot declarations had no deploy path at all (only a test mount could set them): the plugin reads
  // `config.stockPreparationPilot` (lib/http-routes.cjs stockPreparationPilotSpecSlotDeclaration /
  // stockPreparationPilotCustomerPackDeclaration), and each of its two keys counts only as the EXACT literal
  // 'not_applicable':
  //   specReadPlanSlot: 'not_applicable'  — this deployment's source has no 规格 column to read (readiness
  //                                         `spec_read_plan_slot` then passes without `part.specField`);
  //   customerPack:     'not_applicable'  — this deployment runs without a customer pack (readiness
  //                                         `pack_columns_installed` then passes only while no `ext_` column is
  //                                         declared or installed).
  // Anything else in the file declares nothing (the plugin owns the literal check, as it does for every sibling).
  //
  // UNSET -> the key is omitted -> `config.stockPreparationPilot` is absent -> both declarations are null -> the two
  // readiness checks answer exactly what they answer on today's build. Nothing here enables a pilot: the enable is
  // still the admin POST, behind every readiness check and CONTINUATION_SUPPORT_VERSION. SET-but-malformed -> THROW,
  // naming the ENV KEY and never the path, the same as its siblings: a typo'd path must not read like "nothing
  // declared". A declaration is a SITE FACT the owner states (O-8 / B-M8: never guessed) — declaring the 规格 slot not
  // applicable on a site whose source does have the column means that column is never read for a pilot project.
  const stockPreparationPilot = readDeployJsonObjectFile(
    env,
    INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH_ENV,
    'a JSON object with the pilot declarations (specReadPlanSlot, customerPack)'
  )

  const config = {
    ...(tableActions !== undefined ? { tableActions } : {}),
    ...(stockPreparationTableActions !== undefined ? { stockPreparationTableActions } : {}),
    ...(stockPreparationCustomerPacks !== undefined ? { stockPreparationCustomerPacks } : {}),
    ...(stockPreparationCustomerPackOrgs !== undefined ? { stockPreparationCustomerPackOrgs } : {}),
    ...(stockPreparationExtFieldMapping !== undefined ? { stockPreparationExtFieldMapping } : {}),
    ...(b2aTrialRegistry !== undefined ? { b2aTrialRegistry } : {}),
    ...(stockPreparationHandoff !== undefined ? { stockPreparationHandoff } : {}),
    ...(stockPreparationPilot !== undefined ? { stockPreparationPilot } : {}),
    ...(c6TestFailureInjection !== undefined || c6TestFailureInjectionDeployEnabled
      ? {
          c6TestFailureInjection: {
            ...(c6TestFailureInjection || {}),
            deployEnabled: c6TestFailureInjectionDeployEnabled,
          },
        }
      : {}),
  }
  if (!resolveSelectedDispatchSandbox(env)) return config

  // Keep revocation live even though the plugin context itself is created only once.
  return {
    ...config,
    get stockPrepApplySandbox() {
      return resolveSelectedDispatchSandbox(env)
    },
  }
}
