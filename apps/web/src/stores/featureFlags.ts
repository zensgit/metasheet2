import { computed, reactive, readonly } from 'vue'
import { useAuth } from '../composables/useAuth'
import { canOpenStockPrepHome } from '../services/integration/stockPreparation/workbenchAccess'
import { apiFetch } from '../utils/api'
import { prefersStockPrepHome } from '../utils/siteHome'

export type ProductMode = 'platform' | 'attendance' | 'plm-workbench'

export interface ProductFeatures {
  multiOrgStrict: boolean
  attendanceApprovalCenter: boolean
  attendance: boolean
  workflow: boolean
  attendanceAdmin: boolean
  attendanceImport: boolean
  plm: boolean
  /**
   * T3-1 v0 — mobile approval surface (responsive web) rollout gate (ballot Q11).
   * Tenant/user-scoped, DEFAULT OFF: the flag is only true when the backend
   * session payload (or an authorized dev override) explicitly enables it.
   * There is intentionally NO plugin/admin inference — an admin does not get
   * the mobile surface for free — so the desktop approval center/detail stay
   * byte-identical for every tenant that has not opted in.
   */
  approvalMobile: boolean
  /**
   * B3-07 (#4195) — approval attachment upload pipeline gate. Mirrors the backend's
   * APPROVAL_ATTACHMENTS_ENABLED master flag (D5, default OFF): the fill view replaces the B2-28
   * honest-disabled placeholder with the real uploader ONLY when the backend session payload (or an
   * authorized dev override) explicitly enables it. No role/mode inference — flag OFF keeps the
   * placeholder + submit-time strip byte-identical.
   */
  approvalAttachments: boolean
  fieldRetypeConvert: boolean
  /**
   * Approval Canvas V2 authoring surface. The backend defaults it ON; an explicit false session
   * value or authorized development override selects the operator rollback surface.
   */
  approvalCanvasV2: boolean
  /**
   * FWB production authoring (`write_approval_form_values` / create-from-approval). Mirrors the
   * backend APPROVAL_FWB_WRITEBACK_ENABLED master flag (default OFF). The automation rule editor
   * offers NEW FWB actions only when this is true AND the trigger is approval.completed; a
   * previously persisted FWB action remains visible as read-only while the flag is off.
   */
  approvalFwbWriteback: boolean
  /**
   * 抄送我的 unread badge (test report 2026-10-08). Mirrors the backend's
   * APPROVAL_CC_UNREAD_BADGE_ENABLED switch (default OFF, exact 'true'), the same predicate that
   * gates GET /api/approvals/cc-unread-count. While false the approval center issues no count
   * request and shows no badge or row dot on 抄送我的. Never inferred from role/mode/plugin state.
   */
  approvalCcUnreadBadge: boolean
  /**
   * 我发起的 new-outcome badge (test report 2026-10-08). Mirrors the backend's
   * APPROVAL_MINE_OUTCOME_BADGE_ENABLED switch (default OFF, exact 'true'), the same predicate that
   * gates GET /api/approvals/mine-outcomes/unseen-count. While false the approval center issues no
   * count request and shows no badge or row dot on 我发起的. Never inferred from role/mode/plugin.
   */
  approvalMineOutcomeBadge: boolean
  /**
   * W6-3 (#4556) OD-W6-7=(a) — group effective-policy panel gate. Mirrors the backend's two-layer
   * default-OFF switch (master `ATTENDANCE_GROUP_EFFECTIVE_POLICY_PANEL_ENABLED` env AND a per-org
   * exact allowlist — see `w6-group-effective-policy-panel-flag.ts`). No role/mode/plugin
   * inference: OFF keeps `AttendanceGroupContextHost.vue` byte-identical to before this slice.
   */
  attendanceGroupEffectivePolicyPanel: boolean
  /**
   * E-learning V0.1 named-pilot navigation/route gate. Default OFF. True only when
   * the backend session payload (or the existing authorized dev override) supplies
   * an explicit boolean — never inferred from admin role, product mode, or plugin state.
   */
  elearning: boolean
  elearningGradeSharing: boolean
  /**
   * Tasks (/tasks, the top-bar 任务 entry and its pending badge). Mirrors the backend's
   * TASKS_ENABLED switch, the same switch that decides whether /api/tasks is mounted at all.
   * Default OFF: true only from an explicit boolean in the session payload (or the authorized dev
   * override). A session payload that carries no tasks value (an older backend) is OFF. Never
   * inferred from admin role, product mode or plugin state.
   */
  tasks: boolean
  /**
   * R-69 1b-iii: the automation rule editor offers the run_integration_job action (dry run only) for a NEW
   * selection only when this is true. Mirrors the backend's INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED, the same
   * switch that gates the save (403 RUN_ACTION_DISABLED) and every trigger. Default OFF: true only from an
   * explicit boolean in the session payload (or the authorized dev override). Never inferred from role/mode.
   */
  integrationAutomationRunAction: boolean
  /**
   * R-69 1c: the automation rule editor offers the integration.run_finished trigger (and its alert template) for a
   * NEW rule only when this is true. Mirrors the backend's INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED, the same switch
   * that gates publish, receipt and dispatch. Default OFF: true only from an explicit boolean in the session payload
   * (or the authorized dev override). Never inferred from role/mode.
   */
  integrationAutomationRunEvent: boolean
  /** iPaaS S3-a1: the editor offers the call_connection action only when true. Default OFF. */
  integrationAutomationCallConnection: boolean
  /** iPaaS S3-a1: the editor offers step names and steps.* values only when true. Default OFF. */
  automationStepOutputs: boolean
  /** A rule that reads a connection may be switched on only when true; otherwise it is preview only. Default OFF. */
  integrationAutomationCallConnectionSchedule: boolean
  /** A person may confirm that a preview's result is written to the picked row. Default OFF. */
  integrationAutomationRowWriteBack: boolean
  /** A rule creator can offer row fill to editors. Default OFF. */
  integrationAutomationRowFill: boolean
  /** The editor offers "keep reading when this step fails" only when true. Default OFF. */
  integrationAutomationStepOnError: boolean
  /** A branch condition can ask about an earlier step's result only when true. Default OFF. */
  integrationAutomationStepConditions: boolean
  /** A condition branch may contain reads and conversions. Default OFF. */
  integrationAutomationBranchSteps: boolean
  mode: ProductMode
}

export interface RouteFeatureGuard {
  requiredFeature?: keyof Omit<ProductFeatures, 'mode'>
}

export interface MobileCapabilityPolicy {
  allow: string[]
  desktopOnly: string[]
}

interface ProductFeatureState {
  loaded: boolean
  loading: boolean
  sessionAwareLoaded: boolean
  error: string | null
  features: ProductFeatures
}

interface LoadProductFeatureOptions {
  skipSessionProbe?: boolean
}

const DEFAULT_FEATURES: ProductFeatures = {
  multiOrgStrict: false,
  attendanceApprovalCenter: false,
  attendance: false,
  workflow: false,
  attendanceAdmin: false,
  attendanceImport: false,
  plm: false,
  approvalMobile: false,
  approvalAttachments: false,
  fieldRetypeConvert: false,
  approvalCanvasV2: false,
  approvalFwbWriteback: false,
  approvalCcUnreadBadge: false,
  approvalMineOutcomeBadge: false,
  attendanceGroupEffectivePolicyPanel: false,
  elearning: false,
  elearningGradeSharing: false,
  tasks: false,
  integrationAutomationRunAction: false,
  integrationAutomationRunEvent: false,
  integrationAutomationCallConnection: false,
  automationStepOutputs: false,
  integrationAutomationCallConnectionSchedule: false,
  integrationAutomationRowWriteBack: false,
  integrationAutomationRowFill: false,
  integrationAutomationStepOnError: false,
  integrationAutomationStepConditions: false,
  integrationAutomationBranchSteps: false,
  mode: 'platform',
}

const state = reactive<ProductFeatureState>({
  loaded: false,
  loading: false,
  sessionAwareLoaded: false,
  error: null,
  features: { ...DEFAULT_FEATURES },
})

const mobileCapabilityPolicy: MobileCapabilityPolicy = {
  allow: ['punch', 'request', 'approve', 'records'],
  desktopOnly: ['import', 'rule-template', 'payroll-cycle', 'workflow-designer'],
}

let loadPromise: Promise<ProductFeatures> | null = null

function parseJwtPayload(token: string | null): Record<string, unknown> {
  if (!token) return {}
  const chunks = token.split('.')
  if (chunks.length < 2) return {}
  try {
    const normalized = chunks[1]
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(chunks[1].length / 4) * 4, '=')
    const json = atob(normalized)
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// Exported (Navigability audit fix 1, 2026-08-22) so the "Capability not available" empty state
// can surface — not reinvent — this EXACT existing predicate: the state shows the local-override
// toggle only when this returns true, and an "ask your administrator" line otherwise. The
// predicate itself is unchanged (still DEV-mode-or-explicit-env-flag), matching the design-lock's
// "do not change... the override gate's own predicate" constraint.
export function isFeatureOverrideAllowed(): boolean {
  if (import.meta.env.DEV) return true
  return String(import.meta.env.VITE_ALLOW_FEATURE_OVERRIDE || '').trim().toLowerCase() === 'true'
}

/** Pure read-merge-write over the SAME `metasheet_features` localStorage key
 * `parseOverrideFeatures()` already reads (Navigability audit fix 1) — exported for direct unit
 * testing. Never touches keys other than the ones present in `patch`, so it cannot clobber a flag
 * a developer already set through the pre-existing manual localStorage-editing path. */
export function mergeFeatureOverrideJson(
  rawJson: string | null,
  patch: Partial<Record<keyof Omit<ProductFeatures, 'mode'>, boolean>>,
): string {
  let base: Record<string, unknown> = {}
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
    } catch {
      base = {}
    }
  }
  return JSON.stringify({ ...base, ...patch })
}

/**
 * Enables (or disables) a single ProductFeatures flag in the local dev/QA override — the SAME
 * sanctioned path `parseOverrideFeatures()` already reads, just no longer requiring hand-editing
 * `localStorage` directly. No-ops when `isFeatureOverrideAllowed()` is false (never grants the
 * override capability itself). Callers must re-run `loadProductFeatures(true)` to pick up the
 * change — this function only persists it.
 */
export function setLocalFeatureOverride(feature: keyof Omit<ProductFeatures, 'mode'>, value: boolean): void {
  if (!isFeatureOverrideAllowed()) return
  if (typeof localStorage === 'undefined') return
  const next = mergeFeatureOverrideJson(localStorage.getItem('metasheet_features'), { [feature]: value })
  localStorage.setItem('metasheet_features', next)
}

function parseOverrideFeatures(): Partial<ProductFeatures> {
  if (!isFeatureOverrideAllowed()) return {}
  if (typeof localStorage === 'undefined') return {}

  const modeRaw = localStorage.getItem('metasheet_product_mode')
  const mode: ProductMode | undefined = modeRaw === 'attendance' || modeRaw === 'platform' || modeRaw === 'plm-workbench'
    ? modeRaw
    : undefined

  const raw = localStorage.getItem('metasheet_features')
  if (!raw) return mode ? { mode } : {}

  try {
    const parsed = JSON.parse(raw) as Partial<ProductFeatures>
    return {
      ...parsed,
      ...(mode ? { mode } : {}),
    }
  } catch {
    return mode ? { mode } : {}
  }
}

function normalizeMode(value: unknown): ProductMode | undefined {
  if (value === 'attendance' || value === 'platform') return value
  if (value === 'plm-workbench' || value === 'plmWorkbench') return 'plm-workbench'
  if (value === 'attendance-focused') return 'attendance'
  if (value === 'plm-focused') return 'plm-workbench'
  return undefined
}

function boolOrDefault(...values: Array<unknown>): boolean {
  for (const value of values) {
    if (typeof value === 'boolean') return value
  }
  return false
}

function needsPluginInference(features: Partial<ProductFeatures>): boolean {
  return typeof features.attendance !== 'boolean' || typeof features.workflow !== 'boolean'
}

export function extractFeaturesFromPayload(payload: any): Partial<ProductFeatures> {
  const featuresNode =
    payload?.data?.features ||
    payload?.features ||
    payload?.data?.user?.features ||
    payload?.user?.features ||
    null

  if (!featuresNode || typeof featuresNode !== 'object') {
    return {}
  }

  return {
    multiOrgStrict: featuresNode.multiOrgStrict === true,
    attendanceApprovalCenter: featuresNode.attendanceApprovalCenter === true,
    fieldRetypeConvert: featuresNode.fieldRetypeConvert === true,
    attendance: typeof featuresNode.attendance === 'boolean' ? featuresNode.attendance : undefined,
    workflow: typeof featuresNode.workflow === 'boolean' ? featuresNode.workflow : undefined,
    attendanceAdmin:
      typeof featuresNode.attendanceAdmin === 'boolean'
        ? featuresNode.attendanceAdmin
        : typeof featuresNode.attendance_admin === 'boolean'
          ? featuresNode.attendance_admin
          : undefined,
    attendanceImport:
      typeof featuresNode.attendanceImport === 'boolean'
        ? featuresNode.attendanceImport
        : typeof featuresNode.attendance_import === 'boolean'
          ? featuresNode.attendance_import
          : undefined,
    plm:
      typeof featuresNode.plm === 'boolean'
        ? featuresNode.plm
        : typeof featuresNode.plmWorkbench === 'boolean'
          ? featuresNode.plmWorkbench
          : typeof featuresNode.plm_workbench === 'boolean'
            ? featuresNode.plm_workbench
            : undefined,
    approvalMobile:
      typeof featuresNode.approvalMobile === 'boolean'
        ? featuresNode.approvalMobile
        : typeof featuresNode.approval_mobile === 'boolean'
          ? featuresNode.approval_mobile
          : undefined,
    approvalAttachments:
      typeof featuresNode.approvalAttachments === 'boolean'
        ? featuresNode.approvalAttachments
        : typeof featuresNode.approval_attachments === 'boolean'
          ? featuresNode.approval_attachments
          : undefined,
    approvalCanvasV2:
      typeof featuresNode.approvalCanvasV2 === 'boolean'
        ? featuresNode.approvalCanvasV2
        : typeof featuresNode.approval_canvas_v2 === 'boolean'
          ? featuresNode.approval_canvas_v2
          : undefined,
    approvalFwbWriteback:
      typeof featuresNode.approvalFwbWriteback === 'boolean'
        ? featuresNode.approvalFwbWriteback
        : typeof featuresNode.approval_fwb_writeback === 'boolean'
          ? featuresNode.approval_fwb_writeback
          : undefined,
    approvalCcUnreadBadge:
      typeof featuresNode.approvalCcUnreadBadge === 'boolean' ? featuresNode.approvalCcUnreadBadge : undefined,
    approvalMineOutcomeBadge:
      typeof featuresNode.approvalMineOutcomeBadge === 'boolean' ? featuresNode.approvalMineOutcomeBadge : undefined,
    attendanceGroupEffectivePolicyPanel:
      typeof featuresNode.attendanceGroupEffectivePolicyPanel === 'boolean'
        ? featuresNode.attendanceGroupEffectivePolicyPanel
        : typeof featuresNode.attendance_group_effective_policy_panel === 'boolean'
          ? featuresNode.attendance_group_effective_policy_panel
          : undefined,
    elearning: typeof featuresNode.elearning === 'boolean' ? featuresNode.elearning : undefined,
    elearningGradeSharing: typeof featuresNode.elearningGradeSharing === 'boolean' ? featuresNode.elearningGradeSharing : undefined,
    tasks: typeof featuresNode.tasks === 'boolean' ? featuresNode.tasks : undefined,
    integrationAutomationRunAction:
      typeof featuresNode.integrationAutomationRunAction === 'boolean' ? featuresNode.integrationAutomationRunAction : undefined,
    integrationAutomationRunEvent:
      typeof featuresNode.integrationAutomationRunEvent === 'boolean' ? featuresNode.integrationAutomationRunEvent : undefined,
    integrationAutomationCallConnection:
      typeof featuresNode.integrationAutomationCallConnection === 'boolean' ? featuresNode.integrationAutomationCallConnection : undefined,
    automationStepOutputs:
      typeof featuresNode.automationStepOutputs === 'boolean' ? featuresNode.automationStepOutputs : undefined,
    integrationAutomationCallConnectionSchedule:
      typeof featuresNode.integrationAutomationCallConnectionSchedule === 'boolean' ? featuresNode.integrationAutomationCallConnectionSchedule : undefined,
    integrationAutomationRowWriteBack:
      typeof featuresNode.integrationAutomationRowWriteBack === 'boolean' ? featuresNode.integrationAutomationRowWriteBack : undefined,
    integrationAutomationRowFill:
      typeof featuresNode.integrationAutomationRowFill === 'boolean' ? featuresNode.integrationAutomationRowFill : undefined,
    integrationAutomationStepOnError:
      typeof featuresNode.integrationAutomationStepOnError === 'boolean' ? featuresNode.integrationAutomationStepOnError : undefined,
    integrationAutomationStepConditions:
      typeof featuresNode.integrationAutomationStepConditions === 'boolean' ? featuresNode.integrationAutomationStepConditions : undefined,
    integrationAutomationBranchSteps:
      typeof featuresNode.integrationAutomationBranchSteps === 'boolean' ? featuresNode.integrationAutomationBranchSteps : undefined,
    mode: normalizeMode(
      featuresNode.mode ??
      featuresNode.productMode ??
      featuresNode.shellMode,
    ),
  }
}

function isAdminRole(payload: any): boolean {
  const roleCandidates = [
    payload?.data?.user?.role,
    payload?.user?.role,
    payload?.role,
  ]
  if (roleCandidates.some((role) => role === 'admin')) return true

  const rolesCandidates = [
    payload?.data?.user?.roles,
    payload?.user?.roles,
    payload?.roles,
  ]
  for (const roles of rolesCandidates) {
    if (Array.isArray(roles) && roles.includes('admin')) return true
  }

  const tokenPayload = parseJwtPayload(
    typeof localStorage !== 'undefined'
      ? localStorage.getItem('auth_token') || localStorage.getItem('jwt') || localStorage.getItem('devToken')
      : null,
  )
  if (tokenPayload.role === 'admin') return true
  if (Array.isArray(tokenPayload.roles) && tokenPayload.roles.includes('admin')) return true

  return false
}

function inferPluginFeatures(payload: any): {
  attendance: boolean
  workflow: boolean
} {
  const list: any[] = Array.isArray(payload) ? payload : Array.isArray(payload?.list) ? payload.list : []
  const active = list.filter((item) => item?.status === 'active')
  const activeNames = active.map((item) => String(item?.name || '').toLowerCase())

  const attendance = activeNames.some((name) => name === 'plugin-attendance' || name.endsWith('/plugin-attendance'))
  const workflow = activeNames.some((name) => name.includes('workflow'))

  return { attendance, workflow }
}

function resolveFeatures(
  backend: Partial<ProductFeatures>,
  override: Partial<ProductFeatures>,
  pluginInference: { attendance: boolean; workflow: boolean },
  isAdmin: boolean,
): ProductFeatures {
  const multiOrgStrict = backend.multiOrgStrict === true
  const attendance = boolOrDefault(
    override.attendance,
    backend.attendance,
    pluginInference.attendance,
  )

  const workflow = !multiOrgStrict && boolOrDefault(
    override.workflow,
    backend.workflow,
    pluginInference.workflow,
  )

  const attendanceAdmin = boolOrDefault(
    override.attendanceAdmin,
    backend.attendanceAdmin,
    isAdmin,
  )

  const attendanceImport = boolOrDefault(
    override.attendanceImport,
    backend.attendanceImport,
    attendanceAdmin,
  )

  let mode = normalizeMode(override.mode)
    || normalizeMode(backend.mode)
    || 'platform'
  const inferredPlm = boolOrDefault(
    override.plm,
    backend.plm,
    mode === 'plm-workbench',
    mode === 'platform',
  )
  const plm = !multiOrgStrict && mode !== 'attendance' && inferredPlm
  if (mode === 'plm-workbench' && !plm) {
    mode = 'platform'
  }

  // T3-1 v0 rollout gate: default OFF. Only an explicit backend/override boolean
  // flips it on — no inference from admin role or product mode. `boolOrDefault`
  // returns false when neither source supplies a boolean.
  const approvalMobile = boolOrDefault(
    override.approvalMobile,
    backend.approvalMobile,
  )

  // B3-07: same default-OFF discipline — only an explicit backend/override boolean enables it.
  const approvalAttachments = boolOrDefault(
    override.approvalAttachments,
    backend.approvalAttachments,
  )

  // Canvas V2 is still session-authoritative: the backend now defaults it ON, while an explicit
  // false response selects the operator rollback surface. No role or product-mode inference.
  const approvalCanvasV2 = boolOrDefault(
    override.approvalCanvasV2,
    backend.approvalCanvasV2,
  )

  // FWB authoring: same default-OFF discipline — only an explicit backend/override boolean enables it.
  const approvalFwbWriteback = boolOrDefault(
    override.approvalFwbWriteback,
    backend.approvalFwbWriteback,
  )

  // 抄送我的 unread badge: same default-OFF discipline — only an explicit backend/override boolean.
  const approvalCcUnreadBadge = boolOrDefault(
    override.approvalCcUnreadBadge,
    backend.approvalCcUnreadBadge,
  )
  // 我发起的 new-outcome badge: same default-OFF discipline.
  const approvalMineOutcomeBadge = boolOrDefault(
    override.approvalMineOutcomeBadge,
    backend.approvalMineOutcomeBadge,
  )

  // W6-3 (#4556) OD-W6-7=(a): same default-OFF discipline — only an explicit backend/override
  // boolean enables it; no admin/mode/plugin inference.
  const attendanceGroupEffectivePolicyPanel = boolOrDefault(
    override.attendanceGroupEffectivePolicyPanel,
    backend.attendanceGroupEffectivePolicyPanel,
  )

  // E-learning V0.1: default OFF. Only an explicit backend/override boolean enables
  // it — no inference from admin role, product mode, or plugin state.
  const elearning = boolOrDefault(
    override.elearning,
    backend.elearning,
  )

  // Tasks: same default-OFF discipline. A payload without a tasks boolean (an older backend)
  // resolves to false here; no admin/mode/plugin inference.
  const tasks = boolOrDefault(
    override.tasks,
    backend.tasks,
  )

  // R-69 1b-iii: same default-OFF discipline; a payload without the boolean (an older backend) is OFF.
  const integrationAutomationRunAction = boolOrDefault(
    override.integrationAutomationRunAction,
    backend.integrationAutomationRunAction,
  )
  // R-69 1c: the same default-OFF discipline for the integration.run_finished trigger offer.
  const integrationAutomationRunEvent = boolOrDefault(
    override.integrationAutomationRunEvent,
    backend.integrationAutomationRunEvent,
  )
  const integrationAutomationCallConnection = boolOrDefault(
    override.integrationAutomationCallConnection,
    backend.integrationAutomationCallConnection,
  )
  const automationStepOutputs = boolOrDefault(
    override.automationStepOutputs,
    backend.automationStepOutputs,
  )
  const integrationAutomationCallConnectionSchedule = boolOrDefault(
    override.integrationAutomationCallConnectionSchedule,
    backend.integrationAutomationCallConnectionSchedule,
  )
  const integrationAutomationRowWriteBack = boolOrDefault(
    override.integrationAutomationRowWriteBack,
    backend.integrationAutomationRowWriteBack,
  )
  const integrationAutomationRowFill = boolOrDefault(
    override.integrationAutomationRowFill,
    backend.integrationAutomationRowFill,
  )
  const integrationAutomationStepOnError = boolOrDefault(
    override.integrationAutomationStepOnError,
    backend.integrationAutomationStepOnError,
  )
  const integrationAutomationStepConditions = boolOrDefault(
    override.integrationAutomationStepConditions,
    backend.integrationAutomationStepConditions,
  )
  const integrationAutomationBranchSteps = boolOrDefault(
    override.integrationAutomationBranchSteps,
    backend.integrationAutomationBranchSteps,
  )

  return {
    multiOrgStrict,
    attendance,
    workflow,
    attendanceAdmin,
    attendanceImport,
    plm,
    approvalMobile,
    approvalAttachments,
    approvalCanvasV2,
    approvalFwbWriteback,
    approvalCcUnreadBadge,
    approvalMineOutcomeBadge,
    attendanceApprovalCenter: backend.attendanceApprovalCenter === true,
    fieldRetypeConvert: backend.fieldRetypeConvert === true,
    attendanceGroupEffectivePolicyPanel,
    elearning,
    elearningGradeSharing: elearning && boolOrDefault(override.elearningGradeSharing, backend.elearningGradeSharing),
    tasks,
    integrationAutomationRunAction,
    integrationAutomationRunEvent,
    integrationAutomationCallConnection,
    automationStepOutputs,
    integrationAutomationCallConnectionSchedule,
    integrationAutomationRowWriteBack,
    integrationAutomationRowFill,
    integrationAutomationStepOnError,
    integrationAutomationStepConditions,
    integrationAutomationBranchSteps,
    mode,
  }
}

async function loadProductFeatures(
  force = false,
  options: LoadProductFeatureOptions = {},
): Promise<ProductFeatures> {
  const requiresSessionProbe = !options.skipSessionProbe
  // The public login screen must not inherit the previous user's focused homepage.
  if (state.loaded && !force && requiresSessionProbe === state.sessionAwareLoaded) return state.features
  if (state.loading && loadPromise) return loadPromise

  state.loading = true
  state.error = null

  loadPromise = (async () => {
    let mePayload: any = null
    let pluginPayload: any = null
    let backendFeatures: Partial<ProductFeatures> = {}
    const { ensureToken, getToken, bootstrapSession } = useAuth()

    try {
      const currentToken = getToken()

      if (!currentToken && requiresSessionProbe) {
        await ensureToken()
      }

      if (requiresSessionProbe && getToken()) {
        const session = await bootstrapSession()
        if (session.ok && session.payload) {
          mePayload = session.payload
          backendFeatures = extractFeaturesFromPayload(mePayload)
        }
      }

      if ((requiresSessionProbe || currentToken) && needsPluginInference(backendFeatures)) {
        const pluginRes = await apiFetch('/api/plugins').catch(() => null)
        if (pluginRes?.ok) {
          pluginPayload = await pluginRes.json()
        }
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : 'Failed to load product features'
    }

    const pluginInference = inferPluginFeatures(pluginPayload)
    const overrideFeatures = parseOverrideFeatures()
    const adminRole = isAdminRole(mePayload)

    state.features = resolveFeatures(backendFeatures, overrideFeatures, pluginInference, adminRole)
    state.loaded = true
    // Session-aware means "resolved from THIS session's payload". A load that skipped the session
    // probe (the login, DingTalk callback and forced-password views run one right after a new token
    // is set) resolved from an empty payload, so it must clear the mark: otherwise the router
    // guard's next load returns early and a second sign-in in the same tab keeps features resolved
    // without its session (tasks/elearning hidden until a hard reload). The guard's re-read hits
    // the session those views have just primed, so it issues no extra request.
    state.sessionAwareLoaded = requiresSessionProbe
    state.loading = false

    return state.features
  })()

  try {
    return await loadPromise
  } finally {
    loadPromise = null
  }
}

function hasFeature(feature: keyof Omit<ProductFeatures, 'mode'>): boolean {
  return state.features[feature]
}

function isAttendanceFocused(): boolean {
  return state.features.mode === 'attendance' && state.features.attendance
}

function isPlmWorkbenchFocused(): boolean {
  return state.features.mode === 'plm-workbench' && state.features.plm
}

/**
 * Post-login / fallback landing path. #5392: the owner's finding was that logging in — and any
 * unknown or partial deep link — dropped every user onto the attendance clock-in page, with 14
 * flat nav items and no starting point. `/home` (MyAppsLandingView) is now that starting point
 * for the ordinary multi-app deployment.
 *
 * The two FOCUSED product modes are deliberately UNCHANGED: a tenant explicitly configured as
 * attendance-only or plm-workbench-only (App.vue's attendanceFocused/plmWorkbenchFocused, which
 * also drive a different nav chrome — see guardPolicy's focus-mode allowlists) is a distinct,
 * single-product deployment where that one surface IS the whole product; that nav-chrome
 * question is out of scope here (full nav IA restructure is a separate, deferred item).
 */
function resolveHomePath(): string {
  if (isAttendanceFocused()) return '/attendance'
  if (isPlmWorkbenchFocused()) return '/plm'
  // Keep /home reachable for everyone, including queue-only and unassigned users.
  // Use the same literal permission check as the board so a denial cannot redirect to itself.
  if (prefersStockPrepHome()) {
    try {
      if (canOpenStockPrepHome(useAuth().getAccessSnapshot())) return '/stock-prep'
    } catch {
      // Without a readable principal, fall back to My Apps.
    }
  }
  return '/home'
}

export function useFeatureFlags() {
  return {
    state: readonly(state),
    features: computed(() => state.features),
    mobileCapabilityPolicy,
    loadProductFeatures,
    hasFeature,
    isAttendanceFocused,
    isPlmWorkbenchFocused,
    resolveHomePath,
    isFeatureOverrideAllowed,
    setLocalFeatureOverride,
  }
}
