/**
 * 插件系统核心类型定义
 * Last updated: 2025-11-03 (Batch 1 完成)
 */

import type { Request, RequestHandler, Response } from 'express'
import type { Injector } from '@wendellhu/redi'
import type { OrgBoundAccess } from '../org/object-org'
import type {
  MultitableProvisioningFieldDescriptor,
  MultitableProvisioningFieldType,
  MultitableProvisioningObjectDescriptor,
  MultitableProvisioningViewDescriptor,
} from '../multitable/contracts'
import type { CollectionDefinition } from './collection'
import type {
  ReserveAttendanceLegacyImportPlanFromHostInputV1,
} from '../attendance/w4c3a-legacy-plan-reservation-host'
import type {
  ReserveAttendanceLegacyImportPlanJobResultV1,
} from '../attendance/w4c3a-legacy-plan-enqueue'
import type {
  CommitAttendanceSyncImportPlanFromHostInputV1,
} from '../attendance/w4c3a-sync-import-host'
import type {
  AttendanceSyncImportResponseV1,
} from '../attendance/w4c3a-sync-import-kernel'
import type {
  AttendanceImportAttributionFreezeBuildResultV1,
  AttendanceImportPolicySourceProjectionInputV1,
  AttendanceImportPolicySourceProofV1,
} from '../attendance/w4c3a-import-proof'
import type {
  AttendanceImportFrozenAttributionBuildInputV1,
} from '../attendance/w4c2-frozen-attribution'

export type {
  MultitableProvisioningFieldDescriptor,
  MultitableProvisioningFieldType,
  MultitableProvisioningObjectDescriptor,
  MultitableProvisioningViewDescriptor,
} from '../multitable/contracts'

/**
 * 插件生命周期接口
 */
export interface PluginLifecycle {
  // 安装时调用（只执行一次）
  install?(context: PluginContext): Promise<void>

  // 激活时调用（每次加载）
  activate(context: PluginContext): Promise<void>

  // 停用时调用
  deactivate?(): Promise<void>

  // 卸载时调用
  uninstall?(): Promise<void>

  // 配置变更时调用
  onConfigChange?(config: PluginConfig): void

  // === Sprint 7: Hot Swap Hooks ===

  /**
   * Called before plugin reload - return state to preserve
   * State will be passed to afterReload after successful reload
   */
  beforeReload?(): Promise<Record<string, unknown> | void> | Record<string, unknown> | void

  /**
   * Called after plugin reload with restored state
   * @param state - Previously saved state, or null if none/expired
   */
  afterReload?(state: Record<string, unknown> | null): Promise<void> | void
}

/**
 * 插件配置类型
 */
export type PluginConfig = Record<string, unknown>

// ============================================================
// Contributed Types (for plugin.json contributes section)
// ============================================================

/**
 * 贡献的视图定义
 */
export interface ContributedView {
  id: string
  name: string
  type?: string
  icon?: string
  component?: string
  order?: number
  location?: string
  settings?: Record<string, unknown>
  depends?: string[]  // Capability dependencies
}

/**
 * 贡献的命令定义
 */
export interface ContributedCommand {
  id: string
  title: string
  name?: string  // Optional alternative name
  icon?: string
  category?: string
  when?: string
  handler?: string
}

/**
 * 贡献的菜单定义
 */
export interface ContributedMenus {
  context?: ContributedMenuItem[]
  toolbar?: ContributedMenuItem[]
  main?: ContributedMenuItem[]
  [key: string]: ContributedMenuItem[] | undefined
}

export interface ContributedMenuItem {
  command: string
  group?: string
  when?: string
  order?: number
}

/**
 * 贡献的配置定义
 */
export interface ContributedConfiguration {
  title?: string
  properties?: Record<string, ConfigurationProperty>
  default?: Record<string, unknown>  // Default configuration values
}

export interface ConfigurationProperty {
  type: string
  default?: unknown
  description?: string
  enum?: unknown[]
  minimum?: number
  maximum?: number
}

/**
 * 贡献的字段类型定义
 */
export interface ContributedFieldType {
  id: string
  name: string
  icon?: string
  component?: string
  validator?: string
  formatter?: string
  settings?: Record<string, unknown>
}

/**
 * 贡献的公式定义
 */
export interface ContributedFormula {
  name: string
  description?: string
  category?: string
  parameters?: FormulaParameter[]
  returnType?: string
  handler?: string
}

export interface FormulaParameter {
  name: string
  type: string
  required?: boolean
  description?: string
}

/**
 * 贡献的触发器定义
 */
export interface ContributedTrigger {
  id: string
  name: string
  description?: string
  events?: string[]
  conditions?: TriggerCondition[]
  handler?: string
}

export interface TriggerCondition {
  field: string
  operator: string
  value?: unknown
}

/**
 * 贡献的动作定义
 */
export interface ContributedAction {
  id: string
  name: string
  description?: string
  parameters?: ActionParameter[]
  handler?: string
  depends?: string[]  // Capability dependencies
}

export interface ActionParameter {
  name: string
  type: string
  required?: boolean
  default?: unknown
  description?: string
}

/**
 * 插件上下文
 */
export interface PluginContext {
  // 插件元信息
  metadata: PluginMetadata

  // 核心API
  api: CoreAPI

  // 向后兼容的核心API别名（许多插件期望使用这个名称）
  core: CoreAPI

  // 插件服务（增强功能）
  services?: PluginServices

  // 插件存储
  storage: PluginStorage

  // 插件配置
  config: PluginConfig

  // 插件通信
  communication: PluginCommunication

  // 日志
  logger: Logger
}

/**
 * 插件元信息
 */
export interface PluginMetadata {
  name: string
  version: string
  displayName?: string
  description?: string
  author?: string | { name?: string }
  path: string
}

/**
 * 插件配置清单
 */
export interface PluginManifest {
  name: string
  version: string
  displayName?: string
  description?: string
  author?: string | { name?: string }
  license?: string
  path?: string // Plugin file path (added during loading)

  // Capability declarations - support both array (V1) and object (V2) formats
  capabilities?: string[] | {
    views?: string[]
    workflows?: string[]
    functions?: string[]
  }

  engines?: {
    metasheet: string
    node?: string
  }

  // V2 format also supports "engine" (singular)
  engine?: {
    metasheet?: string
    node?: string
  }

  // Support both string (V2) and object (V1) formats
  main?: string | {
    backend?: string
    frontend?: string
  }

  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>

  contributes?: {
    views?: ContributedView[]
    commands?: ContributedCommand[]
    menus?: ContributedMenus
    configuration?: ContributedConfiguration
    fieldTypes?: ContributedFieldType[]
    formulas?: ContributedFormula[]
    triggers?: ContributedTrigger[]
    actions?: ContributedAction[]
  }

  // Support both old array format and new V2 object format
  permissions?: string[] | {
    database?: {
      read?: string[]
      write?: string[]
    }
    http?: {
      internal?: boolean
      external?: string[]
    }
    filesystem?: {
      read?: string[]
      write?: string[]
    }
    events?: {
      subscribe?: string[]
      emit?: string[]
    }
    messaging?: {
      subscribe?: string[]
      publish?: string[]
      rpc?: string[]
      pattern?: boolean
    }
  }

  lifecycle?: {
    install?: string
    activate?: string
    deactivate?: string
    uninstall?: string
  }

  activationEvents?: string[]
}

/**
 * 核心API接口
 */
export interface CoreAPI {
  injector?: Injector
  http: HttpAPI
  database: DatabaseAPI
  multitable?: MultitableAPI
  tenant?: {
    getTenantId(): string | undefined
    requireTenantId(): string
    /** Does the deployment hold several organizations? Then work is done for the tenant of this context only. */
    isMultiOrgStrict(): boolean
    /** The verified organization of the request's session, or null after answering 403. */
    requireActingOrg(req: Request, res: Response): string | null
    isOrgActive(tenantId: string): Promise<boolean>
  }
  auth: AuthAPI
  events: EventAPI
  storage: StorageAPI
  cache: CacheAPI
  queue: QueueAPI
  websocket: WebSocketAPI
  messaging: MessagingAPI
  notification?: NotificationService  // Optional notification service
  formula?: FormulaAPI
  collection?: CollectionAPI
  plm?: PLMApi
  athena?: AthenaApi
  dedup?: DedupApi
  ai?: AiApi
  vision?: VisionApi
}

// W2/P2-3: the scoped provisioning surface handed to a repair callback that runs
// inside ONE host transaction (see runObjectFieldsRepairTransaction). Every method is
// bound to the same tx query, so a thrown verify rolls the additive write back.
export interface MultitableRepairTransactionSurface {
  findObjectSheet(input: {
    projectId: string
    objectId: string
  }): Promise<{
    id: string
    baseId: string | null
    isOrgDefault?: boolean
    name: string
    description: string | null
    /** Server-owned `meta_sheets.system_kind` (null when unset). See MultitableProvisioningAPI.findObjectSheet. */
    systemKind: string | null
  } | null>
  resolveExistingObjectFieldIds(input: {
    projectId: string
    objectId: string
    fieldIds: string[]
  }): Promise<Record<string, string>>
  readObjectFieldsContent(input: {
    projectId: string
    objectId: string
    fieldIds: string[]
  }): Promise<Record<string, { name: string; type: string; property: Record<string, unknown>; order: number }>>
  ensureMissingObjectFields(input: {
    projectId: string
    objectId: string
    fields: MultitableProvisioningFieldDescriptor[]
  }): Promise<{ addedFieldIds: string[]; skippedExistingFieldIds: string[] }>
  /**
   * Y7 review MEDIUM-2: the largest field `order` over EVERY field row of the object's sheet (null when it has
   * none), read inside this transaction after the canonical writer fence — so an additive repair can append its
   * columns after every existing one. Values-free (one integer). OPTIONAL: a plugin newer than its host must
   * detect it, never assume it.
   */
  readObjectMaxFieldOrder?(input: {
    projectId: string
    objectId: string
  }): Promise<number | null>
}

/** The per-entity outcome vocabulary of `relabelObjectDisplayNames` (values-free by construction). */
export type MultitableRelabelDisplayNameStatus =
  | 'renamed'
  | 'would_rename'
  | 'already_target'
  | 'skipped_name_changed'
  | 'skipped_name_taken'
  | 'missing'

export interface MultitableProvisioningAPI {
  getObjectSheetId(projectId: string, objectId: string): string
  /**
   * IS THIS SHEET OWNED BY THIS PROJECT — the only tenancy fact about a sheet that is recorded.
   *
   * `meta_sheets` carries no project column; a sheet's project appears only inside its DERIVED id
   * (`sheet_ + sha1(projectId:objectId)`), which is one-way and, more importantly, is not an
   * invariant any consumer maintains: `sheetId` and `objectId` are independent fields on a table
   * action, and a deployment may legitimately point an objectId at a sheet created under a different
   * one. Reversing the hash is therefore neither possible nor sufficient.
   *
   * What IS recorded is `plugin_multitable_object_registry`, written by plugin-scoped
   * `provisioning.ensureObject` and keyed by `sheet_id`. This asks that row a YES/NO question.
   *
   * DELIBERATELY A BOOLEAN, never the owning project id. The plugin-scope wrapper can only narrow by
   * PROJECT NAMESPACE, and every tenant of one plugin shares that namespace
   * (`tenant-a:integration-core` and `tenant-b:integration-core` both end in `integration-core`), so
   * a port that RETURNED the owner would hand one tenant's caller another tenant's project id and
   * pass the namespace guard while doing it. A boolean cannot: the caller must already know the
   * project it is asking about, and learns nothing about any other.
   *
   * False means "not provably owned by that project" and covers both "owned by someone else" and
   * "not in the registry at all" — the two are not distinguishable here, and deliberately so. A
   * caller deciding a tenancy question must treat false as a failure to prove ownership, never as
   * permission.
   */
  isSheetOwnedByProject(sheetId: string, projectId: string): Promise<boolean>
  getFieldId(projectId: string, objectId: string, fieldId: string): string
  /**
   * The deterministic id of one of a provisioned object's views — the read-only sibling of
   * `getObjectSheetId` and `getFieldId`, and derived by the same content hash.
   *
   * PURE: it performs no IO and touches no view. It does NOT assert that the view exists, grant any
   * access to it, or say anything about who may open it — it composes an id, exactly as the two
   * accessors beside it do. A caller that needs existence must prove it separately (the stock-prep
   * project board proves the SHEET exists via `findObjectSheet` before it composes a deep link).
   */
  getObjectViewId(projectId: string, objectId: string, viewId: string): string
  findObjectSheet(input: {
    projectId: string
    objectId: string
  }): Promise<{
    id: string
    baseId: string | null
    isOrgDefault?: boolean
    name: string
    description: string | null
    /**
     * S3: the server-owned `meta_sheets.system_kind` (null when unset, or on a database without the
     * column). A plugin that relies on a host-owned stamp (the stock-preparation overview) reads it here
     * and FAILS CLOSED when it is not the kind it asked for — e.g. a sheet created before the stamp
     * existed keeps NULL forever, because the host never rewrites an existing row's kind.
     */
    systemKind: string | null
  } | null>
  resolveFieldIds(input: {
    projectId: string
    objectId: string
    fieldIds: string[]
  }): Promise<Record<string, string>>
  // W2: DB-backed existence read — {logicalId: physicalId} only for fields that
  // physically exist (drives the additive repair's missing-field discovery).
  resolveExistingObjectFieldIds(input: {
    projectId: string
    objectId: string
    fieldIds: string[]
  }): Promise<Record<string, string>>
  // W2: DB-backed field CONTENT read (repair's before/after mutation snapshot).
  readObjectFieldsContent(input: {
    projectId: string
    objectId: string
    fieldIds: string[]
  }): Promise<Record<string, { name: string; type: string; property: Record<string, unknown>; order: number }>>
  // W2: additive-only field provisioning (ON CONFLICT DO NOTHING) — adds missing
  // template columns to an already-provisioned object without overwriting existing ones.
  ensureMissingObjectFields(input: {
    projectId: string
    objectId: string
    fields: MultitableProvisioningFieldDescriptor[]
  }): Promise<{ addedFieldIds: string[]; skippedExistingFieldIds: string[] }>
  // Default-view provisioning. A sheet with ZERO views cannot be opened and blocks its
  // whole base, so a managed table must be created WITH one. Creates a single grid view
  // ONLY when the sheet has no views at all; a sheet that already has any view (e.g. the
  // role views a customer pack created) is left completely alone — never appended to,
  // renamed or reordered. Idempotent: a re-ensure writes nothing.
  ensureObjectDefaultView(input: {
    projectId: string
    objectId: string
    name: string
    type?: string
  }): Promise<{ created: boolean; viewId: string | null; existingViewCount: number }>
  // W2/P2-3 (round-5 review): run a repair's read → additive-write → re-read → verify
  // sequence inside ONE host transaction. If `fn` throws (mutated/incomplete/race), the
  // additive write ROLLS BACK — atomic fail-close, not a post-commit detection canary.
  runObjectFieldsRepairTransaction<T>(
    fn: (surface: MultitableRepairTransactionSurface) => Promise<T>,
  ): Promise<T>
  /**
   * B3: create-or-adopt a plugin-owned SYSTEM base (owner_id / workspace_id NULL) so a plugin's
   * managed tables need not land in the shared `base_legacy`. The plugin-scope wrapper enforces
   * `baseId` starts with `base_<pluginSlug>_` (MultitableBaseScopeError otherwise); core refuses
   * `base_legacy`, malformed ids and blank/oversized names (MultitableSystemBaseInputError), and
   * FAILS CLOSED on adopting an owned / workspace-scoped / soft-deleted row
   * (409 MULTITABLE_BASE_ADOPTION_REFUSED). OPTIONAL like `findObjectView`: a plugin newer than
   * its host must degrade, never crash.
   */
  ensureSystemBase?(input: { baseId: string; name: string }, projectId?: string): Promise<{ baseId: string; created: boolean }>
  ensureObject(input: {
    projectId: string
    baseId?: string | null
    descriptor: MultitableProvisioningObjectDescriptor
    /**
     * P0-S S3: destructive-reconcile mode for this ONE call. Omit (the normal case) to get
     * the fail-closed default — re-ensuring an EXISTING field whose name/type/property/order
     * the descriptor would change throws MultitableEnsureFieldsRefusedError instead of
     * silently overwriting the tenant's row. Additive evolution (a brand-new field id) and
     * first installs are unaffected either way. Pass 'overwrite' ONLY if this plugin owns
     * the columns it re-derives; prefer ensureMissingObjectFields for additive repair.
     */
    overwriteMode?: 'refuse' | 'overwrite' | 'observe' | 'preserve'
    /**
     * S3 (ADR adr-stock-prep-project-sheets-20261008 §5): a HOST-OWNED `meta_sheets.system_kind` stamp,
     * written at INSERT only (an existing sheet's kind is never changed). Admitted for exactly one caller —
     * plugin-integration-core provisioning its project overview object with the `stock_prep_overview` kind;
     * the plugin-scope wrapper refuses every other combination with 403 MULTITABLE_SYSTEM_KIND_FORBIDDEN
     * before any IO. Omit it (every other caller) for the unchanged behaviour.
     */
    systemKind?: string | null
  }): Promise<{
    baseId: string
    sheet: {
      id: string
      baseId: string | null
      name: string
      description: string | null
      /** Server-owned `meta_sheets.system_kind` as stored (null when unset). See findObjectSheet. */
      systemKind: string | null
    }
    fields: Array<{
      id: string
      sheetId: string
      name: string
      type: MultitableProvisioningFieldType
      property: Record<string, unknown>
      order: number
    }>
  }>
  ensureView(input: {
    projectId: string
    sheetId: string
    descriptor: MultitableProvisioningViewDescriptor
    /**
     * S3 follow-up E (register R-37): the overview module's marker on the views it provisions for the read-only
     * stock-preparation project overview. The plugin-scope wrapper admits a view on the STAMPED overview only with
     * it (plugin-integration-core, the `stock_prep_overview` kind, this project's derived overview sheet), refuses
     * a misused one, and never forwards it to the host. Omit it (every other caller) for the unchanged behaviour.
     */
    systemKind?: string | null
  }): Promise<{
    id: string
    sheetId: string
    name: string
    type: string
    filterInfo: Record<string, unknown>
    sortInfo: Record<string, unknown>
    groupInfo: Record<string, unknown>
    hiddenFieldIds: string[]
    config: Record<string, unknown>
  }>
  /**
   * READ-ONLY sibling of `ensureView`: does this provisioned view EXIST, and with what shape?
   * Null when it does not. `getObjectViewId` only COMPOSES an id, so a plugin that deep-links to
   * one of its own provisioned views had no way to tell a provisioned view from a composed id.
   *
   * OPTIONAL on purpose: a plugin newer than its host must degrade ("cannot prove it exists"),
   * never crash. It grants nothing `ensureView` does not already grant — same project namespace,
   * same object scope, and an id derived from the caller's own project + object.
   */
  findObjectView?(input: {
    projectId: string
    objectId: string
    viewId: string
  }): Promise<{
    id: string
    sheetId: string
    name: string
    type: string
    filterInfo: Record<string, unknown>
    sortInfo: Record<string, unknown>
    groupInfo: Record<string, unknown>
    hiddenFieldIds: string[]
    config: Record<string, unknown>
  } | null>
  /**
   * 批次标识 BI-5: make ONE of the caller's provisioned views (by logical id) the sheet's first view — the view the
   * context route and GET /views list first (`ORDER BY created_at ASC`), i.e. where a person lands when they click
   * the sheet. Writes ONLY that view's `meta_views.created_at`, to strictly before every other view of the sheet
   * (also on bases whose views share one template-install timestamp). Never creates a view; refuses the host
   * default view (`'default'`) and, in the plugin scope, the stock-preparation overview object. Idempotent: a second
   * call answers `alreadyFirst`. A later `ensureView` re-ensure keeps the promotion (its upsert never touches
   * `created_at`). Same project namespace and object scope as `findObjectView`. OPTIONAL: an older host has none.
   */
  promoteObjectViewToFirst?(input: {
    projectId: string
    objectId: string
    viewLogicalId: string
  }): Promise<{ promoted: boolean; alreadyFirst: boolean; missing: boolean }>
  /**
   * 批次标识 BI-5: a VALUES-FREE read of the caller's object sheet layout — counts and logical ids only (never a view
   * name, a physical id, a field id of a user's view or a cell value). `firstView` is `'default'`, one of
   * `candidateViewLogicalIds`, `'other'`, or null on a sheet without views. `viewsLosingFrozen` counts views whose
   * frozen left prefix (the web rule over the shared order) is > 0 now and would be 0 after `leftInsertCount` fields
   * were inserted leftmost. Parity with the web: hidden field ids are read the way the host ships them to the grid
   * (normalizeJsonArray: trimmed, finite numbers stringified), and views of a type the web never renders as a grid
   * (form, kanban, gallery, calendar, timeline, gantt, hierarchy) have no frozen columns; `viewCount` and
   * `firstView` still count every view. Same scope as `findObjectView`; refuses the overview object. OPTIONAL like it.
   */
  describeObjectSheetLayout?(input: {
    projectId: string
    objectId: string
    candidateViewLogicalIds: string[]
    leftInsertCount: number
  }): Promise<{
    viewCount: number
    firstView: string | null
    viewsWithFrozenColumns: number
    viewsLosingFrozen: number
    personalOrderOverrides: number
    trashedRecordCount: number
  }>
  patchObjectFieldProperty(input: {
    projectId: string
    objectId: string
    fieldId: string
    propertyPatch: Record<string, unknown>
    /** For select initialization, compare under the field lock and keep a concurrently saved list. */
    expectedSelectProperty?: Record<string, unknown>
  }): Promise<{
    propertyPatchSkipped?: true
    id: string
    sheetId: string
    name: string
    type: MultitableProvisioningFieldType
    property: Record<string, unknown>
    order: number
  }>
  /**
   * RELABEL an already-provisioned object's DISPLAY NAMES — compare-and-set, one transaction, one
   * `meta_config_revisions` row per rename (multitable/object-display-name-relabel.ts).
   *
   * Renames a field (or the sheet) ONLY while its current name equals `expectedName`; a name a
   * person already changed is reported `skipped_name_changed` and left alone, and a target another
   * field on the sheet already carries is `skipped_name_taken` (for the sheet: a sibling sheet in
   * the same base, or a name in `takenSheetNames`). Nothing but `name` is written: the field id,
   * type, property, order and permissions are untouched.
   *
   * `apply` must be exactly `true` to write; anything else is a dry run that writes nothing and
   * answers a `planDigest`. The write leg is DEFAULT OFF — it refuses (409
   * MULTITABLE_RELABEL_APPLY_DISABLED) unless `MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED` is exactly
   * 'true' — and it REQUIRES `expectedPlanDigest` equal to the plan it recomputes under its own
   * locks (409 MULTITABLE_RELABEL_PLAN_CHANGED otherwise), so nothing un-previewed is written.
   *
   * Scoped like every other write here — project namespace, then object scope — and the host
   * additionally refuses unless the plugin object registry binds the derived sheet to this very
   * (project, object). OPTIONAL like `ensureSystemBase`: a plugin newer than its host must degrade.
   */
  relabelObjectDisplayNames?(input: {
    projectId: string
    objectId: string
    sheetName?: { expectedName: string; nextName: string } | null
    fields: Array<{ fieldId: string; expectedName: string; nextName: string }>
    takenSheetNames?: string[] | null
    apply?: boolean
    expectedPlanDigest?: string | null
    actorId?: string | null
  }): Promise<{
    present: boolean
    applied: boolean
    sheetId: string
    sheetName: { status: MultitableRelabelDisplayNameStatus } | null
    fields: Array<{ fieldId: string; status: MultitableRelabelDisplayNameStatus }>
    planDigest: string
    revisionCount: number
    batchId: string | null
  }>
  /**
   * 一个项目一张备料表 G1 (ADR adr-stock-prep-project-sheets-20261008 §2, addendum A.6; R-35): grant
   * the SERVER-CONFIGURED roles `spreadsheet:write` on ONE project sheet the plugin just created.
   *
   * THE NARROWEST AUTHORIZATION VERB THIS SURFACE HAS, bounded by the host, not by the caller:
   * role subjects only, every role inside the `stock-prep` namespace and existing; the level is the
   * literal `spreadsheet:write` (never read, never admin); ADD-ONLY (`ON CONFLICT DO NOTHING`, no
   * revoke, no downgrade); only a sheet whose objectId has the project-sheet shape, whose id is the
   * one derived for (projectId, objectId), and which the plugin object registry records as this
   * plugin's and this project's. Every grant that lands writes a config-revision row. See
   * multitable/stock-preparation-project-sheet-grant-contract.ts. OPTIONAL like `ensureSystemBase`:
   * a plugin newer than its host must degrade (report `api_unavailable`), never crash.
   */
  grantSheetRoleWrite?(input: {
    projectId: string
    sheetId: string
    objectId: string
    roleIds: string[]
    actorId?: string | null
  }): Promise<{
    sheetId: string
    granted: string[]
    alreadyGranted: string[]
  }>
  /**
   * 一个项目一张备料表 S3 fix round 1 (R1) — G1 for the PROJECT OVERVIEW: grant the server-configured
   * `stock-prep` roles `spreadsheet:read` (a literal — never write, never admin) on the overview sheet
   * only: the objectId must be the overview's, the sheet id the one derived for (projectId, objectId), the
   * registry must record it as this plugin's and this project's, and the host re-checks inside the write
   * transaction that the sheet carries the `stock_prep_overview` kind. Role subjects only, add-only, a
   * config-revision row per landed grant that changes the level. Handed to plugin-integration-core ONLY.
   * OPTIONAL like `grantSheetRoleWrite`: an older host has no port and the plugin reports
   * `api_unavailable` (an admin grants read by hand, G2).
   */
  grantOverviewRoleRead?(input: {
    projectId: string
    sheetId: string
    objectId: string
    roleIds: string[]
    actorId?: string | null
  }): Promise<{
    sheetId: string
    granted: string[]
    alreadyGranted: string[]
  }>
  /**
   * 备料分批拉取第一期 step 3 (PR A): stamp ONE stock-preparation project sheet closed for GENERIC GRID EXPORT
   * (column `meta_sheets.grid_export_closure`, set to the host literal `stock_prep_pilot`). Afterwards every capability resolver
   * reports `canExport: false` on that sheet for everyone, the whole-sheet export route (xlsx and csv) answers 403
   * MULTITABLE_GRID_EXPORT_CLOSED, copy-with-data refuses it, and the workbench disables its export buttons. The
   * stamp can only TAKE EXPORT AWAY. SET-ONCE and idempotent: a repeat call writes nothing and reports
   * `alreadyClosed: true` with the original time and actor. There is NO reopen / unset port.
   * Same gate shape as `grantSheetRoleWrite`: handed to plugin-integration-core ONLY; the objectId must have the
   * project-sheet shape, the sheet id must be the one derived for (projectId, objectId), and the registry must
   * record it as this plugin's and this project's. OPTIONAL: an older host has no port; the plugin must then treat
   * the pilot as not enablable (never as closed).
   */
  closeSheetGridExport?(input: {
    projectId: string
    sheetId: string
    objectId: string
    actorId?: string | null
  }): Promise<{
    sheetId: string
    present: boolean
    closure: 'stock_prep_pilot'
    closedAt: string | null
    closedBy: string | null
    alreadyClosed: boolean
  }>
  /**
   * 备料分批拉取第一期 step 3 (PR A): read the grid-export closure stamp of ONE project sheet (no lock, no write).
   * Same gates as `closeSheetGridExport`; plugin-integration-core only. `closure: null` = not closed (also on a
   * database where the migration has not run).
   */
  getSheetGridExportClosure?(input: {
    projectId: string
    sheetId: string
    objectId: string
  }): Promise<{
    sheetId: string
    present: boolean
    closure: 'stock_prep_pilot' | null
    closedAt: string | null
    closedBy: string | null
  }>
  /**
   * S3 fix round 1 (R8c): the host stamps a requested `systemKind` at INSERT, refuses to adopt an existing
   * sheet whose kind differs, and reports `systemKind` on every sheet it returns. A plugin that relies on
   * the stamp checks this declaration BEFORE any write and fails closed (503) when it is not `true` — an
   * older host would otherwise create an ordinary, writable sheet where a read-only one was meant.
   */
  readonly supportsSystemKindStamp?: boolean
  // FOS-2b-pre: read-only — returns a field's current property (incl. select options), or null if absent.
  getObjectField(input: {
    projectId: string
    objectId: string
    fieldId: string
  }): Promise<{
    id: string
    sheetId: string
    name: string
    type: MultitableProvisioningFieldType
    property: Record<string, unknown>
    order: number
  } | null>
}

export interface MultitableRecordsAPI {
  listRecords(input: {
    sheetId: string
    limit?: number
    offset?: number
  }): Promise<Array<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>>
  queryRecords(input: {
    sheetId: string
    /**
     * W9: a value may be a LIST of candidates, which matches a row whose key equals ANY element —
     * the set form of the single-value equality, answering in one statement what N single-value
     * queries answer one at a time. An empty list matches nothing (and costs no query). A `null`
     * ELEMENT is refused: `null` as the whole value means "the key is JSON null", which set
     * equality cannot express, so the two are never mixed silently.
     *
     * ONLY use it when `supportsFilterValueLists` is true on this API — an older host rejects a
     * list as an unsupported filter value, and there is no way to tell that apart from a real
     * validation failure after the fact.
     */
    filters?: Record<string, string | number | boolean | null | Array<string | number | boolean>>
    search?: string
    orderBy?: {
      fieldId?: string
      direction?: 'asc' | 'desc'
    }
    limit?: number
    offset?: number
  }): Promise<Array<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>>
  /**
   * When the rows of the project's own sheets last changed (null = never had a row): cheap for any sheet size, so a
   * plugin that keeps numbers about a sheet can tell whether they are old. A restore from the recycle bin is not
   * seen. Sheets not registered to `projectId` are left out. Absent on an older host.
   * Row stats count at most 50,001 live records across the requested sheets. Above 50,000, the
   * counts are truncated and versionSum is omitted for all sheets. Otherwise both are exact.
   */
  readSheetChangeTimes?(input: {
    projectId: string
    sheetIds: string[]
    includeRowStats?: boolean
  }): Promise<Array<{ sheetId: string; changedAt: string | null; rowCount?: number; versionSum?: string }>>
  createRecord(input: {
    sheetId: string
    data: Record<string, unknown>
    /**
     * OPTIONAL host fenced write (see multitable/plugin-write-fence.ts). Honoured only when
     * `supportsWriteFence` is true; allow-listed per calling plugin; refused otherwise.
     */
    writeFence?: PluginRecordWriteFence
  }): Promise<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>
  getRecord(input: {
    sheetId: string
    recordId: string
  }): Promise<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>
  patchRecord(input: {
    sheetId: string
    recordId: string
    changes: Record<string, unknown>
    expectedVersion?: number
    /** OPTIONAL host fenced write — same contract as on `createRecord`. */
    writeFence?: PluginRecordWriteFence
    /**
     * OPTIONAL host write condition (#6812 review P2): an opaque, host-minted value
     * (integration/yida-issue-confirm-writeback-authority.ts createYidaIssueConfirmWriteCondition) that the host
     * re-decides inside this write's transaction. plugin-integration-core only, and only together with `writeFence`;
     * anything the host did not mint is refused. No other write surface accepts it.
     */
    writeCondition?: unknown
  }): Promise<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>
  deleteRecord(input: {
    sheetId: string
    recordId: string
  }): Promise<{
    id: string
    sheetId: string
    version: number
  }>
  /**
   * W8-4 (L1) request-scoped table-metadata memo. Runs `operation` in a scope where the sheet row,
   * the field list and the sheet-scope assertion for a given sheetId are loaded ONCE instead of
   * once per records call — the shape a chunked bulk write needs (measured on 222: 2x `meta_fields`
   * + 2x registry + 3x `meta_sheets` per created row). The scope holds schema metadata only, never
   * record values, and is never shared with another request: it is not a process cache.
   *
   * READ THIS BEFORE CALLING IT. The scope's length is YOURS, not the host's, and inside it two
   * things stop being re-derived per call:
   *   - the sheet row and field list are FROZEN at first read, so a field added, dropped or
   *     retyped, or the sheet soft-deleted, mid-scope is not seen until the scope ends;
   *   - an ownership assertion that already PASSED for a `(plugin, sheet)` pair is not repeated,
   *     so a registry change that revokes your access is not seen until the scope ends either.
   * Keep `operation` no longer than one request — one chunk of a bulk write is the intended shape.
   * The host caps it regardless (a scope older than its deadline silently stops memoizing and every
   * call re-reads and re-asserts), but the cap is a backstop, not a licence to hold a scope open.
   * Do not run schema changes or open a unit of work inside it.
   *
   * `MULTITABLE_ENABLE_REQUEST_METADATA_CACHE` gates the whole mechanism and is OFF by default:
   * while it is off this call is a plain passthrough that memoizes nothing. Optional on the type,
   * so a host that does not provide it simply is not memoized — call it only if it is present.
   */
  withMetadataCache?<T>(operation: () => Promise<T>): Promise<T>
  /**
   * W9 capability probe: `true` iff this host's `queryRecords` understands an ARRAY filter value
   * (see `filters` above). Absent or `false` on every older host, and on any records surface that
   * did not forward the declaration — a caller must then ask one key at a time. It is a plain
   * declaration, not a switch: nothing turns it on, and a records surface that wraps another one
   * may only forward it when the surface underneath declares it, never assert it on its own.
   */
  supportsFilterValueLists?: boolean
  /**
   * Host fenced writes (PR #6501): `true` iff `createRecord` / `patchRecord` honour `writeFence` — the
   * host checks the caller's allow-listed lease row with SELECT ... FOR SHARE INSIDE the write transaction
   * and refuses the write when it no longer holds. Absent on an older host: a caller that REQUIRES fencing
   * must then refuse to write (it must never send a fence a host would silently ignore).
   */
  supportsWriteFence?: boolean
  /**
   * P4 stock-preparation persist hard cut. The host owns the transaction and lock order; the plugin
   * receives only the records methods needed by the existing persist algorithm.
   */
  runStockPreparationPersistUnitOfWork?<T>(
    input: StockPreparationPersistUnitOfWorkInput,
    operation: (records: MultitableRecordsWriteUnitOfWorkAPI) => Promise<T>,
  ): Promise<T>
  /**
   * S3 fix round 2 (F3; register R-37): READ-ONLY probe — `true` iff a GENERIC record write to this sheet
   * would be refused because it is a read-only system sheet (today: the stock-preparation project overview,
   * `meta_sheets.system_kind = 'stock_prep_overview'`). A writer whose sheet id comes from configuration (the
   * multitable target adapter) asks first and refuses with its own typed error. Absent on an older host. The
   * host refuses the write itself either way; this only lets a caller fail earlier and clearer.
   */
  isReadOnlySystemSheet?(input: { sheetId: string }): Promise<boolean>
  /**
   * S3 fix round 2 (F3; register R-37): THE ONLY write path to the stock-preparation project overview,
   * exposed only to `plugin-integration-core`. The caller names a PROJECT (its staging project id), never a
   * sheet: the host derives the overview's sheet id for that project itself, checks the plugin owns it and
   * that the host stamped it `stock_prep_overview`, and only then writes. The generic `createRecord` /
   * `patchRecord` / `deleteRecord` (and the persist unit of work) refuse the overview for every plugin.
   */
  stockPreparationOverview?: StockPreparationOverviewRecordsPort
  /** Same-sheet predecessor retirement and successor creation under one stock-preparation lease. */
  replaceStockPreparationRecord?(input: {
    sheetId: string
    predecessorId: string
    expectedVersion: number
    predecessorChanges: Record<string, unknown>
    data: Record<string, unknown>
    writeFence: PluginRecordWriteFence
  }): ReturnType<MultitableRecordsAPI['createRecord']>
}

/** S3 fix round 2 (F3): see `MultitableRecordsAPI.stockPreparationOverview`. */
export interface StockPreparationOverviewRecordsPort {
  createRecord(input: { projectId: string; data: Record<string, unknown> }): Promise<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>
  patchRecord(input: {
    projectId: string
    recordId: string
    changes: Record<string, unknown>
    expectedVersion?: number
  }): Promise<{
    id: string
    sheetId: string
    version: number
    data: Record<string, unknown>
  }>
  deleteRecord(input: { projectId: string; recordId: string }): Promise<{
    id: string
    sheetId: string
    version: number
  }>
}

export interface StockPreparationPersistUnitOfWorkInput {
  tenantId: string
  sheetIds: string[]
  project: {
    sheetId: string
    projectId: string
  }
  batch: {
    sheetId: string
    snapshotBatchId: string
  }
}

export type MultitableRecordsWriteUnitOfWorkAPI = Pick<
  MultitableRecordsAPI,
  'queryRecords' | 'createRecord' | 'patchRecord'
>

export interface MultitableAPI {
  provisioning: MultitableProvisioningAPI
  records: MultitableRecordsAPI
}

export interface AutomationRuleDraft {
  id: string
  trigger: {
    event: string
    filter?: Array<Record<string, unknown>>
  }
  conditions?: Array<Record<string, unknown>>
  actions: Array<Record<string, unknown>>
  enabled: boolean
}

export interface RolePermissionMatrixRole {
  slug: string
  label: string
  permissions: string[]
}

export interface RoleFieldPolicy {
  objectId: string
  field: string
  roleSlug: string
  visibility: 'visible' | 'hidden'
  editability: 'editable' | 'readonly'
}

export interface RolePermissionMatrix {
  roles: RolePermissionMatrixRole[]
  fieldPolicies?: RoleFieldPolicy[]
}

export interface PluginAutomationRegistryService {
  upsertRules(input: {
    pluginId: string
    appId: string
    tenantId: string
    projectId: string
    templateId: string
    rules: AutomationRuleDraft[]
  }): Promise<AutomationRuleDraft[]>
  listRules(input: {
    pluginId: string
    appId: string
    tenantId: string
    projectId: string
  }): Promise<AutomationRuleDraft[]>
}

export interface PluginRbacProvisioningService {
  applyRoleMatrix(input: {
    pluginId: string
    appId: string
    tenantId: string
    projectId: string
    matrix: RolePermissionMatrix
  }): Promise<{
    rolesApplied: string[]
    fieldPoliciesApplied: number
  }>
}

export interface PluginPlatformAppInstanceRegistryService {
  upsertInstance(input: {
    tenantId: string
    workspaceId: string
    appId: string
    pluginId: string
    projectId: string
    displayName?: string
    status?: 'active' | 'inactive' | 'failed'
    instanceKey?: string
    config?: Record<string, unknown>
    metadata?: Record<string, unknown>
  }): Promise<{
    id: string
    tenantId: string
    workspaceId: string
    appId: string
    pluginId: string
    instanceKey: string
    projectId: string
    displayName: string
    status: 'active' | 'inactive' | 'failed'
    config: Record<string, unknown>
    metadata: Record<string, unknown>
    createdAt?: string
    updatedAt?: string
  }>
  getInstance(input: {
    workspaceId: string
    appId: string
    instanceKey?: string
  }): Promise<{
    id: string
    tenantId: string
    workspaceId: string
    appId: string
    pluginId: string
    instanceKey: string
    projectId: string
    displayName: string
    status: 'active' | 'inactive' | 'failed'
    config: Record<string, unknown>
    metadata: Record<string, unknown>
    createdAt?: string
    updatedAt?: string
  } | null>
  listInstances(input: {
    workspaceId: string
    appIds?: string[]
  }): Promise<Array<{
    id: string
    tenantId: string
    workspaceId: string
    appId: string
    pluginId: string
    instanceKey: string
    projectId: string
    displayName: string
    status: 'active' | 'inactive' | 'failed'
    config: Record<string, unknown>
    metadata: Record<string, unknown>
    createdAt?: string
    updatedAt?: string
  }>>
}

export interface FormulaAPI {
  calculate(functionName: string, ...args: unknown[]): unknown
  calculateFormula(expression: string, contextResolver?: (key: string) => unknown): unknown
  getAvailableFunctions(): string[]
}

export interface CollectionAPI {
  register(definition: CollectionDefinition): void
  getRepository(name: string): unknown
  sync(): Promise<void>
}

export interface PLMApi {
  getProducts(options?: Record<string, unknown>): Promise<unknown>
  getProductBOM(id: string): Promise<unknown>
}

export interface AthenaApi {
  listFolders(parentId?: string): Promise<unknown>
  searchDocuments(params: Record<string, unknown>): Promise<unknown>
  getDocument(id: string): Promise<unknown>
  uploadDocument(params: Record<string, unknown>): Promise<unknown>
}

export interface DedupApi {
  search(fileId: string, threshold?: number): Promise<unknown>
  compare(sourceId: string, targetId: string): Promise<unknown>
}

export interface AiApi {
  analyze(fileId: string): Promise<unknown>
  extractText(fileId: string): Promise<unknown>
  predictCost(fileId: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface VisionApi {
  generateDiff(sourceId: string, targetId: string): Promise<unknown>
}

/**
 * HTTP API
 */
export interface HttpAPI {
  addRoute(method: string, path: string, handler: RequestHandler): void
  removeRoute(path: string): void
  middleware(name: string): RequestHandler | undefined
}

/**
 * 数据库查询结果
 */
export type DatabaseQueryResult = Record<string, unknown>[]

/**
 * 数据库事务对象
 */
export interface DatabaseTransaction {
  query(sql: string, params?: unknown[]): Promise<DatabaseQueryResult>
  rawQuery?(queryConfig: unknown): Promise<unknown>
  __rawClient?: unknown
  commit(): Promise<void>
  rollback(): Promise<void>
}

/**
 * 数据库模型接口
 */
export interface DatabaseModel {
  find(query?: Record<string, unknown>): Promise<DatabaseQueryResult>
  findOne(query: Record<string, unknown>): Promise<Record<string, unknown> | null>
  create(data: Record<string, unknown>): Promise<Record<string, unknown>>
  update(query: Record<string, unknown>, data: Record<string, unknown>): Promise<number>
  delete(query: Record<string, unknown>): Promise<number>
}

/**
 * Occupancy of the pool behind `query` and `transaction`, read without SQL. A field the driver does
 * not expose as a finite number is null, never 0, so a reader cannot mistake an unknown occupancy for
 * an empty pool (the attendance shadow recorder then admits nothing).
 */
export interface DatabasePoolHeadroom {
  total: number | null
  idle: number | null
  waiting: number | null
  max: number | null
}

/**
 * 数据库API
 */
export interface DatabaseAPI {
  query(sql: string, params?: unknown[]): Promise<DatabaseQueryResult>
  transaction<T>(callback: (trx: DatabaseTransaction) => Promise<T>): Promise<T>
  /**
   * Read-only pool occupancy for best-effort background work that must not take a connection
   * business work is waiting for (attendance org isolation shadow v2). Optional: hosts without a
   * pool may omit it, and callers must then treat headroom as unknown.
   */
  poolHeadroom?(): DatabasePoolHeadroom
  model(name: string): DatabaseModel
}

/**
 * 用户信息
 */
export interface UserInfo {
  id: string
  name?: string
  email?: string
  roles?: string[]
  permissions?: string[]
  metadata?: Record<string, unknown>
}

/**
 * Token 选项
 */
export interface TokenOptions {
  expiresIn?: number | string
  issuer?: string
  audience?: string
  subject?: string
}

/**
 * 认证授权API
 */
export interface AuthAPI {
  verifyToken(token: string): Promise<UserInfo | null>
  checkPermission(user: UserInfo, resource: string, action: string): boolean
  createToken(user: UserInfo, options?: TokenOptions): string
}

/**
 * 事件处理器类型
 */
export type EventHandler = (...args: unknown[]) => void | Promise<void>

/**
 * 事件API
 */
export interface EventAPI {
  on(event: string, handler: EventHandler): void
  once(event: string, handler: EventHandler): void
  emit(event: string, data?: unknown): void
  off(event: string, handler?: EventHandler): void
}

/**
 * 存储API
 */
export interface StorageAPI {
  upload(file: Buffer, options: UploadOptions): Promise<string>
  download(fileId: string): Promise<Buffer>
  delete(fileId: string): Promise<void>
  getUrl(fileId: string): string
}

/**
 * 缓存设置选项
 */
export interface CacheSetOptions {
  ttl?: number       // Time to live in seconds
  tags?: string[]    // Tags for cache invalidation
  nx?: boolean       // Only set if not exists
  xx?: boolean       // Only set if exists
}

/**
 * 缓存API
 */
export interface CacheAPI {
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T, ttl?: number): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
}

/**
 * 缓存服务接口 (完整功能)
 */
export interface CacheService {
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T, options?: CacheSetOptions): Promise<void>
  delete(key: string): Promise<void>
  exists(key: string): Promise<boolean>
  mget<T = unknown>(keys: string[]): Promise<(T | null)[]>
  mset<T = unknown>(pairs: Array<{key: string, value: T, options?: CacheSetOptions}>): Promise<void>
  mdel(keys: string[]): Promise<void>
  invalidateByTag(tag: string): Promise<void>
  invalidateByPattern(pattern: string): Promise<void>
  increment(key: string, value?: number): Promise<number>
  expire(key: string, seconds: number): Promise<void>
  ttl(key: string): Promise<number>
  size(): Promise<number>
  clear(): Promise<void>
}

/**
 * 队列作业数据
 */
export interface QueueJobData {
  type: string
  payload?: unknown
  priority?: number
  delay?: number
  retries?: number
}

/**
 * 队列处理器类型
 */
export type QueueProcessor<T = unknown> = (job: Job<T>) => Promise<unknown>

/**
 * 队列API
 */
export interface QueueAPI {
  push<T = unknown>(job: QueueJobData | T): Promise<string>
  process<T = unknown>(type: string, handler: QueueProcessor<T>): void
  cancel(jobId: string): Promise<void>
}

/**
 * WebSocket 连接处理器
 */
export type WebSocketConnectionHandler = (socket: SocketInfo) => void | Promise<void>

export interface WebSocketRoomTarget {
  userId?: string
  socketId?: string
}

/**
 * WebSocket API
 */
export interface WebSocketAPI {
  broadcast(event: string, data: unknown): void
  /**
   * In strict organization mode a message that names an organization reaches only the connections of
   * that organization, and a message to one person that names none reaches nobody.
   */
  broadcastTo(room: string, event: string, data: unknown, organizationId?: string): void
  /** `organizationId` as for `broadcastTo`. */
  sendTo(userId: string, event: string, data: unknown, organizationId?: string): void
  join(room: string, options?: WebSocketRoomTarget): Promise<void>
  leave(room: string, options?: WebSocketRoomTarget): Promise<void>
  onConnection(handler: WebSocketConnectionHandler): void
}

/**
 * 消息处理器类型
 */
export type MessageHandler<T = unknown, R = void> = (payload: T, topic: string) => R | Promise<R>

/**
 * 消息发布选项
 */
export interface PublishOptions {
  correlationId?: string
  replyTo?: string
  expiration?: number
  priority?: number
}

/**
 * RPC 处理器类型
 */
export type RpcHandler<T = unknown, R = unknown> = (payload: T) => R | Promise<R>

/**
 * Messaging API (pub/sub with RPC support)
 */
export interface MessagingAPI {
  publish<T = unknown>(topic: string, payload: T, opts?: PublishOptions): void
  subscribe<T = unknown>(topic: string, handler: MessageHandler<T>): string
  subscribePattern<T = unknown>(pattern: string, handler: MessageHandler<T>): string
  unsubscribe(id: string): boolean
  request<T = unknown, R = unknown>(topic: string, payload: T, timeoutMs?: number): Promise<R>
  rpcHandler<T = unknown, R = unknown>(topic: string, handler: RpcHandler<T, R>): string
}

/**
 * 插件 API 方法类型
 */
export type PluginApiMethod = (...args: unknown[]) => unknown | Promise<unknown>

/**
 * 插件通信接口
 */
export interface PluginCommunication {
  call<R = unknown>(plugin: string, method: string, ...args: unknown[]): Promise<R>
  register(name: string, api: Record<string, PluginApiMethod>): void
  unregister?(name: string): boolean
  on(event: string, handler: EventHandler): void
  emit(event: string, data?: unknown): void
}

/**
 * 插件存储接口
 */
export interface PluginStorage {
  durable?: boolean
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T): Promise<void>
  consume?<T = unknown>(key: string): Promise<T | null>
  delete(key: string): Promise<void>
  list(prefix?: string): Promise<string[]>
}

/**
 * 日志元数据类型
 */
export type LogMeta = Record<string, unknown>

/**
 * 日志接口
 */
export interface Logger {
  debug(message: string, meta?: LogMeta): void
  info(message: string, meta?: LogMeta): void
  warn(message: string, meta?: LogMeta): void
  error(message: string, error?: Error): void
}

/**
 * 插件实例
 */
export interface PluginInstance {
  manifest: PluginManifest
  plugin: PluginLifecycle
  context: PluginContext
  status: 'loaded' | 'active' | 'inactive' | 'error'
}

/**
 * 插件服务集合
 * 包含所有可用的插件运行时服务
 */
export interface PluginFieldTypesService {
  register(name: string, definition: {
    name: string
    validate: (value: unknown, fieldId: string) => unknown
    sanitizeProperty: (property: unknown) => Record<string, unknown>
    serialize?: (value: unknown) => unknown
    deserialize?: (value: unknown) => unknown
  }): void
}

/**
 * Whose sheets a job of a plugin uses. With `requiresOrganization`, work for a tenant asks before it uses them:
 * `sheetsInOrganization` answers those that belong to the tenant, `assertSheetsInOrganization` refuses when one does not
 * (422 CROSS_ORG_REFERENCE); of the ids no sheet has, only one of
 * `storedSheetIds` passes. A tenant that is not active or not the request's organization has no sheets and is refused.
 */
export interface PluginSheetOrgAuthority {
  readonly requiresOrganization: boolean
  sheetsInOrganization(input: { tenantId: string; sheetIds: readonly string[] }): Promise<string[]>
  assertSheetsInOrganization(input: { tenantId: string; sheetIds: readonly string[]; storedSheetIds?: readonly string[] }): Promise<void>
}

export interface PluginSheetReadAuthority {
  authorize(input: { userId: string; sheetId: string; purpose?: 'target-lookup' }): Promise<{ readableFieldIds: string[]; hiddenFieldIds: string[] } | null>
}

export interface PluginServices {
  cache: CacheService        // Cache service instance
  queue: QueueService        // Queue service instance
  storage: StorageService      // Storage service instance
  scheduler: SchedulerService    // Scheduler service instance
  attendanceScheduler?: {
    registerJob(job: { name?: string; run(): Promise<unknown> }): (() => void) | null
  }
  /**
   * T3-2 — host→plugin surface for binding the process-wide working-day calendar provider that the
   * approval SLA path consults through the WorkdayCalendarPort. `register` returns an unbind function.
   * A provider whose `resolve` returns null (foreign / unmapped org) or throws is treated as fail-open
   * by approval. The registered provider MAY read `attendance_*`; approval never does.
   */
  workdayCalendar?: {
    register(provider: {
      resolve(orgId: string, asOf: Date): Promise<{
        timezone: string
        isWorkingDay(dayIso: string): boolean
        nonCountingWindows: Array<{ startMinuteOfDay: number; endMinuteOfDay: number; daysOfWeek?: number[] }>
      } | null>
    }): (() => void)
  }
  /**
   * R-69 1b-ii — plugin→host registration of the IntegrationRunPort (core/integration-run-port.ts), the
   * same direction and shape as `workdayCalendar`: plugin-integration-core registers at activation the port
   * through which the core `run_integration_job` automation action runs a dry-run job via the plugin's
   * governed entries. Exposed to plugin-integration-core ONLY; `register` returns the unbind. R-69 is OPEN:
   * the action is dry-run only and default OFF.
   */
  integrationRun?: {
    register(port: import('../core/integration-run-port').IntegrationRunPort): (() => void)
  }
  /** plugin-integration-core ONLY: whose sheets a job uses. */
  multitableSheetOrgAuthority?: PluginSheetOrgAuthority
  /**
   * iPaaS S1-b — plugin→host registration of the ConnectionCallPort (core/connection-call-port.ts): how an
   * automation step reads through an approved configured read. plugin-integration-core ONLY; `register` returns
   * the unbind. Default OFF and dormant.
   */
  connectionCall?: {
    register(port: import('../core/connection-call-port').ConnectionCallPort): (() => void)
  }
  /**
   * R-69 1c — host→plugin PUBLISH port for the `integration.run_finished` summary (core/integration-run-events.ts):
   * plugin-integration-core publishes one values-free summary after its pipeline runner's `finishRun` for runs
   * triggered by api / manual / replay. Closed key set (an extra key is refused), the run's tenant BESIDE the
   * event as `route.tenantId`, never inside it; `triggeredBy: 'automation'` is refused (the core action layer
   * owns those). Never throws. Exposed to plugin-integration-core ONLY. Dry-run only, default OFF, R-69 OPEN.
   */
  integrationRunEvents?: {
    publish(summary: unknown, route: unknown): Promise<import('../core/integration-run-events').IntegrationRunPublishResult>
  }
  /** multitable/plugin-sheet-read-authority.ts. Exposed to plugin-integration-core ONLY. */
  multitableSheetReadAuthority?: PluginSheetReadAuthority
  /**
   * services/after-sales-recipients.ts: of these people, those a message about this project may go to. The host looks up the
   * organization of the project itself and answers null when that is not the one the message names: then nothing is sent.
   * Everybody without strict mode. Exposed to plugin-after-sales ONLY.
   */
  keepOrgMembers?(projectId: string, tenantId: string, userIds: readonly string[]): Promise<string[] | null>
  /**
   * S7-1..S7-4 — host→plugin, narrow, org-scoped resolver PORT for the attendance dynamic
   * approval-assignee kinds (直属上级 `direct_manager` / 部门主管 `dept_head` / 多级上级
   * `manager_at_level`), per the RATIFIED attendance-approval-s7 resolver design-lock, OD-S7-5 = (d).
   * It mirrors `workdayCalendar` above but runs the OPPOSITE direction: core-backend is the PROVIDER,
   * plugin-attendance is the CONSUMER (it checks `context?.services?.approvalAssigneeResolver?.<member>`
   * before use). The plugin NEVER takes a runtime dependency on the whole core package and NEVER copies
   * the kernel resolver logic; when this port is absent the plugin fail-closes (authoring 422 / runtime
   * block), never the legacy admin fallback (§4.1).
   *
   * - `maxManagerChainLevels` is the host-resolved `MAX_MANAGER_CHAIN_LEVELS` constant
   *   (`ApprovalDirectoryOrg` — env `APPROVAL_MANAGER_CHAIN_MAX_LEVELS`, default 10, hard ceiling 50).
   *   The plugin validates `manager_at_level.level ∈ [1, maxManagerChainLevels]` against THIS value so it
   *   never re-parses the env var into a second constant — one source, two surfaces, no drift.
   * - `implementedKinds` is the set of dynamic kinds this host build can actually resolve at runtime.
   *   S7-2/S7-3/S7-4 populate `direct_manager` + `dept_head` + `manager_at_level` (NOT
   *   `continuous_managers` — OD-S7-2 OUT-of-v1). A kind absent from this list is unimplemented ⇒
   *   the plugin fail-closes.
   * - `resolve` is the org-scoped CREATE-TIME freeze seam (§3.3 / §3.4). For `direct_manager` /
   *   `dept_head` it returns a single linked local assignee; for `manager_at_level` with no level it
   *   returns the FULL dense chain as ordered assignees (plugin freezes `managerChainIds`); with an
   *   integer level it returns the single positional pick. Step-advance must NOT call this again —
   *   it reads only the frozen `requesterSnapshot.managerId` / `deptHeadId` / `managerChainIds`.
   *   Self-exclusion is enforced here (resolving to the requester is treated as unresolved).
   */
  approvalAssigneeResolver?: {
    readonly maxManagerChainLevels: number
    readonly implementedKinds: readonly string[]
    resolve(
      orgId: string,
      request: {
        kind: string
        level?: number
        requesterUserId: string
        requesterSnapshot?: Record<string, unknown>
      },
    ): Promise<
      | { status: 'resolved'; assignees: Array<{ assignmentType: 'user'; assigneeId: string }> }
      | { status: 'unresolved'; reason: string }
      | { status: 'unimplemented' }
    >
  }
  /**
   * Approval change-request lock v5.9, product entry v2 (RATIFY 追记 2026-09-28) phase A + A2 —
   * host→plugin port behind plugin-attendance's `GET` / `POST /api/attendance/requests/:id/cancel-round`
   * and `POST …/cancel-round/actions` / `…/cancel-round/withdraw` (P-1 Q1′ = (i) attendance-side
   * mounting; P-3 = (iii) round-summary carrier; P-4 summary read; A2 = owner 2026-09-29
   * 「Attendance-side + OFF flag (Recommended)」). Same posture as `approvalAssigneeResolver` above:
   * core-backend is the PROVIDER and ONLY plugin-attendance receives it; every other plugin gets
   * `undefined`, and without it the consumer registers none of the routes (fail-closed). `launch` is
   * the ONE plugin-reachable path to the dedicated cancel-round creation path (never the public
   * `createApproval`); `canReadDocument` is lock I7's `canReadApprovalInstance` applied to the
   * ORIGINAL document instance; `decide` / `withdraw` hand approve / reject / revoke on the round's
   * own instance to `ApprovalProductService.dispatchAction`, unchanged; `listSeatedPendingRounds`
   * (C2, owner 2026-09-29 16:5x 「Attendance-side list (Recommended)」, behind plugin-attendance's
   * `GET /api/attendance/cancel-rounds/pending`) answers the pending rounds the viewer could decide
   * now, by the decision door's own seat predicate. Implementation:
   * `approvals/approval-cancel-round-entry-port.ts`.
   */
  approvalCancelRoundEntry?: import('../approvals/approval-cancel-round-entry-port').ApprovalCancelRoundEntryPort
  getAttendanceApprovalInboxAccess?(userId: string, tab: 'mine' | 'pending' | 'processed'): Promise<{ fullAdmin: boolean } | null>
  /**
   * 备料按部门列写权限 — host→plugin, narrow, least-privilege WRITE-SCOPE port over the platform's
   * real per-column permission table (`field_permissions`), the ONE table the grid's write gate
   * actually reads (`loadFieldPermissionScopeMap` → `deriveFieldPermissions` →
   * `isFieldWriteForbidden`). Same posture as `approvalAssigneeResolver` above: core-backend is the
   * PROVIDER and ONLY plugin-integration-core receives it; every other plugin gets `undefined` and
   * a consumer must check before use. Implementation:
   * `services/stock-preparation-field-permissions.ts` (the concrete class is deliberately NOT
   * exported into this type surface — only this structural shape is).
   *
   * Each entry means "this ROLE may NOT WRITE this column". THE LOAD-BEARING PROPERTY: the port
   * scopes WRITE ONLY and is structurally incapable of restricting READ — `field_permissions.visible`
   * is a hardcoded literal inside the implementation, not a parameter of this method, so no caller
   * can hide a column through this port. That is required by the 备料 flow: 采购 and 仓库 must keep
   * SEEING the production band (材料类型 / 毛胚类型 / 需求日期 / 提前周期 …) and each other's
   * responses. Read scoping stays an operator action on
   * `PUT /api/multitable/sheets/:sheetId/field-permissions`. Fail-closed: unknown sheet /
   * field-not-on-sheet / unknown role rejects the whole call with nothing written.
   *
   * WRITES ARE ADDITIVE UNLESS THE CALLER DECLARES A REGION. With no `reconcile` the call only ever
   * upserts and `removed` is empty. With one, the SAME transaction also drops this port's OWN,
   * still-denying rows inside that (columns × roles) region which the new declaration does not want
   * — the fix for the one silent failure upsert-only cannot survive: a pack revision that MOVES a
   * column's owner leaves the old denial standing next to the new one, and the write gate ORs
   * `read_only` across a user's rows, so the column becomes unwritable by EVERY declared role while
   * the install reports success. The delete is bounded FIVE ways — the target sheet only (the only
   * project/tenant bound this table can carry); this PACK's `created_by` marker, plus the pack-less
   * LEGACY marker only when the caller passes `legacyAdoptable` (a row an operator AUTHORED and a
   * sibling pack's row are outside the predicate either way); `read_only = true` only; inside the
   * declared region only (which the implementation REQUIRES to contain every entry being written);
   * and never a row the same call just wrote — so it can neither reach another consumer's rows nor
   * become "clear this sheet". Removals are returned, never silent.
   *
   * THE ONE THING IT CANNOT SEE: an operator edit made through the authoring route BEFORE that route
   * started stamping `operator:<actorId>` left the PACK's marker on the row, so such a row is
   * indistinguishable from installer output and a reconcile can retire it. Rows edited since are
   * attributed and untouchable. There is no signal in the data to recover the difference.
   *
   * An entries-EMPTY call WITH a region is a legitimate "this rectangle should now hold no denial",
   * not a no-op: that is exactly how a revision that hands every governed column to every declared
   * role is expressed. Only entries-empty AND region-absent does nothing at all.
   *
   * The two READ methods are SELECT-only. `listRoleWriteScopes` is the in-process form of the
   * provenance census (`WHERE created_by = <this port's marker>`); the reconcile heals orphans
   * inside the caller's region, and this census is how a consumer finds and REPORTS the ones outside
   * it. `findMissingRoleIds` lets a consumer ask "does this role exist" BEFORE it starts creating
   * columns, instead of learning it from the write call after the schema is already half-applied.
   * Neither can hide a column or drop a restriction. Both are OPTIONAL on this type: a consumer must
   * degrade explicitly (say "not checked") rather than assume, so an older host stays usable.
   */
  stockPreparationFieldPermissions?: {
    /**
     * TRUE means this host HONOURS a `reconcile` region. A consumer must check it: an older host
     * accepts the argument and ignores it, and the difference between "reconciled" and "silently
     * did nothing" is not otherwise observable until the deployment is already wrong.
     */
    supportsWriteScopeReconcile?: boolean
    applyRoleWriteScopes(input: {
      sheetId: string
      entries: Array<{ fieldId: string; roleId: string }>
      /** Stamps `<marker>#<packId>` and is the reconcile's owner predicate. REQUIRED with `reconcile`. */
      packId?: string
      reconcile?: { fieldIds: readonly string[]; roleIds: readonly string[] } | null | false
      /**
       * "I can PROVE this pack is the only pack ever installed on this sheet." Only then may this
       * call adopt or retire the pack-LESS legacy rows it addresses. Default false.
       *
       * IT BINDS BOTH PATHS, and they FAIL DIFFERENTLY — the difference is the whole of what a
       * caller must plan for:
       *  · WITH `reconcile`: an unattributed pack-less row inside the rectangle REFUSES the call
       *    (`LEGACY_UNATTRIBUTED`), before a single row is written.
       *  · ENTRIES-ONLY (no `reconcile`): there is no refusal. The upsert's ownership guard simply
       *    takes the ELSE branch on all three columns, so such a row keeps its `visible`,
       *    `read_only` and `created_by` exactly as found — including an operator's earlier
       *    decision. The declaration does NOT land for that pair; it is named in
       *    `skippedUnattributed` and excluded from `applied` rather than silently counted.
       */
      legacyAdoptable?: boolean
    }): Promise<{
      applied: number
      entries: Array<{ fieldId: string; roleId: string }>
      removed?: Array<{ fieldId: string; roleId: string }>
      /** Declared pairs an operator holds: the upsert was SKIPPED, the row is untouched. */
      operatorHeld?: Array<{ fieldId: string; roleId: string; packId?: string | null }>
      /** Another pack's rows in the region on undeclared pairs: left standing, reported. */
      governedByOtherPacks?: Array<{ fieldId: string; roleId: string; packId?: string | null }>
      /**
       * Declared pairs whose EXISTING row this call was not entitled to rewrite (an operator's row,
       * a NULL-provenance row, a sibling pack's row, or a pack-less legacy row without
       * `legacyAdoptable`). The row is byte-identical to what it was, and — if it was RELAXED —
       * THE DENIAL THIS CALL DECLARED IS NOT IN FORCE. Excluded from `applied`. OPTIONAL: an older
       * host omits it, which a consumer must read as "not checked", never as "nothing was skipped".
       */
      skippedUnattributed?: Array<{ fieldId: string; roleId: string; packId?: string | null }>
    }>
    /**
     * THE REHEARSAL OF THE INVARIANT — the same classification the write path runs under its row
     * lock, read-only and outside a transaction. A consumer that has this can say exactly what an
     * install will change, retire, refuse and defer BEFORE it changes anything.
     */
    classifyRoleWriteScopeRegion?(input: {
      sheetId: string
      entries: Array<{ fieldId: string; roleId: string }>
      packId: string
      reconcile: { fieldIds: readonly string[]; roleIds: readonly string[] }
      legacyAdoptable?: boolean
    }): Promise<{
      sheetId: string
      packId: string
      legacyAdoptable: boolean
      /** Rows the reconcile WILL delete: this pack's, in-region, still denying, no longer declared. */
      willRetire: Array<{ fieldId: string; roleId: string }>
      /** Declared pairs ANOTHER pack governs. Non-empty = the install refuses. */
      packConflicts: Array<{ fieldId: string; roleId: string; packId: string }>
      /** In-region pack-less rows this pack cannot prove are its own. Non-empty = the install refuses. */
      legacyUnattributed: Array<{ fieldId: string; roleId: string }>
      /** In-region rows a HUMAN holds. Never changed; the upsert is skipped for the declared ones. */
      operatorHeldInRegion: Array<{
        fieldId: string
        roleId: string
        createdBy: string | null
        declared: boolean
        visible: boolean
        readOnly: boolean
      }>
      /** Another pack's in-region rows on undeclared pairs. Not stale, not the operator's to clear. */
      governedByOtherPacks: Array<{ fieldId: string; roleId: string; packId: string }>
      /** This pack's OWN denials OUTSIDE the region — the only genuine operator to-do list. */
      operatorMustClear: Array<{ fieldId: string; roleId: string; packId: string | null }>
    }>
    listRoleWriteScopes?(input: {
      sheetId: string
    }): Promise<{
      sheetId: string
      /** What THIS PLUGIN wrote, attributed by pack (`packId: null` = a legacy, pack-less row). */
      entries: Array<{ fieldId: string; roleId: string; createdBy?: string; packId?: string | null }>
      /** Role-scoped denials this plugin did NOT write. Reportable, never claimable, never deletable. */
      foreignEntries?: Array<{ fieldId: string; roleId: string; createdBy?: string | null }>
    }>
    findMissingRoleIds?(input: { roleIds: readonly string[] }): Promise<{ missing: string[] }>
    /** The column twin of `findMissingRoleIds`, asked about the columns an install will NOT create. */
    findMissingFieldIds?(input: {
      sheetId: string
      fieldIds: readonly string[]
    }): Promise<{ missing: string[] }>
  }
  /**
   * E-learning L2 — host-provided reminder-intent producer. Only
   * plugin-elearning receives this port. The plugin submits a persisted job
   * envelope; core owns same-org eligibility, canonical occurrence-key
   * derivation, and durable notification-ledger insertion.
   */
  elearningReminderProducer?: {
    produce(
      input: import('../services/elearning-assignment-reminder').ProduceElearningAssignmentReminderInput,
    ): Promise<
      import('../services/elearning-assignment-reminder').ProduceElearningAssignmentReminderResult
    >
  }
  /**
   * E-learning L3 timed-attempt settlement. Only plugin-elearning receives
   * this port. The plugin supplies the persisted job org/ref; core owns the
   * row lock, database-clock expiry check, immutable grading, and idempotency.
   */
  elearningExamExpirySettlement?: {
    settle(
      input: import('../services/elearning-exam').SettleExpiredElearningExamAttemptInput,
    ): Promise<
      import('../services/elearning-exam').SettleExpiredElearningExamAttemptResult
    >
  }
  /** Only plugin-elearning can ask core to scan for due onboarding assignments. */
  elearningOnboarding?: {
    runDue(): Promise<void>
  }
  /**
   * E-learning L5 daily analytics materialization. Only plugin-elearning
   * receives this port. The plugin supplies the persisted job identity; core
   * owns current directory membership, suppression, locking, and projection.
   */
  elearningStatsDailyProjection?: {
    enqueueDue(): Promise<
      import('../services/elearning-stats-daily-job-producer').EnqueueElearningStatsDailyJobsResult
    >
    project(
      input: import('../services/elearning-stats-daily-projection').ProjectElearningDepartmentStatsDailyInput,
    ): Promise<
      import('../services/elearning-stats-daily-projection').ProjectElearningDepartmentStatsDailyResult
    >
  }
  /**
   * E-learning L5 aggregate export materialization. Only plugin-elearning
   * receives this port. Core owns export rows, suppression, byte storage,
   * idempotency and cleanup; the plugin supplies only persisted job identity.
   */
  elearningAnalyticsExport?: {
    materialize(
      input: import('../services/elearning-analytics-export').MaterializeElearningAnalyticsExportInput,
    ): Promise<
      import('../services/elearning-analytics-export').MaterializeElearningAnalyticsExportResult
    >
    cleanup(
      input: import('../services/elearning-analytics-export').MaterializeElearningAnalyticsExportInput,
    ): Promise<
      import('../services/elearning-analytics-export').CleanupElearningAnalyticsExportResult
    >
  }
  /**
   * E-learning L2 pre-dispatch eligibility recheck. Core supplies this only to
   * plugin-elearning; the notification worker must call it immediately before
   * every effect-side dispatch.
   */
  elearningNotificationEligibility?: {
    check(
      input: import('../services/elearning-assignment-reminder').CheckElearningAssignmentReminderEligibilityInput
        | { orgId: string; deliveryId: string; recipientUserId: string },
    ): Promise<boolean>
  }
  elearningNotificationSource?: {
    collect(): Promise<unknown>
  }
  /**
   * Optional L2 platform-channel provider. The provider MUST deduplicate the
   * external or durable platform effect by `(orgId, idempotencyKey)` and must
   * return `outcome_unknown` when it cannot prove whether the effect happened.
   * No unsafe adapter to the generic notification service is inferred.
   */
  elearningNotificationDispatch?: {
    dispatch(input: import('../services/elearning-notification-dispatch').ElearningNotificationDispatchInput): Promise<
      | { outcome: 'sent' }
      | { outcome: 'retryable'; code: string }
      | { outcome: 'failed'; code: string }
      | { outcome: 'outcome_unknown'; code?: string }
    >
  }
  /**
   * MO-H12: whether the photo of an outdoor punch belongs to the organization its request is recorded in, asked on the
   * transaction that reads the photo. Provided by core to plugin-attendance only. Compatibility mode answers yes without a
   * statement and without asking for that organization.
   */
  fileOrganization?: {
    isFileOfOrg(trx: { query(sql: string, params?: unknown[]): Promise<unknown[]> }, fileId: string, orgOfRequest: () => Promise<string>): Promise<boolean>
  }
  /** ACP-1B: attendance-only canonical anchor writer; never exposed to generic plugins. */
  attendanceMultitableCleaningAuthority?: {
    assertActor(input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningActorInput): Promise<void>
    cleanupProposal(
      trx: import('../attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
      input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningSourceInput,
      seed: Awaited<ReturnType<typeof import('../attendance/attendance-multitable-cleaning-authority').readAttendanceCleaningSourceSeed>>,
      reason: string,
    ): Promise<{ version: number }>
    readCompletedInTransaction(
      trx: import('../attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
      input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningActorInput & { projectionRecordId: string; sourceRef: string },
    ): Promise<unknown[]>
    readCompleted(input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningActorInput & {
      projectionRecordId: string; sourceRef: string;
    }): Promise<unknown[]>
    readSeed(input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningSourceInput):
      ReturnType<typeof import('../attendance/attendance-multitable-cleaning-authority').readAttendanceCleaningSourceSeed>
    lockSource(
      trx: import('../attendance/w4c3c-record-operation-boundary').AttendanceRecordPluginTrxV1,
      input: import('../attendance/attendance-multitable-cleaning-authority').AttendanceCleaningSourceInput,
      seed: Awaited<ReturnType<typeof import('../attendance/attendance-multitable-cleaning-authority').readAttendanceCleaningSourceSeed>>,
    ): ReturnType<typeof import('../attendance/attendance-multitable-cleaning-authority').lockAttendanceCleaningSource>
    refresh(input: {
      projectionRecordId: string
      canonicalRecordId: string
      sourceFingerprint: string
    }): Promise<void>
    withhold(projectionRecordIds: readonly string[]): Promise<void>
  }
  /**
   * W4C-2 (#4556 lock 12.2 last sentence; #4607 P3-4) — host→plugin, narrow,
   * least-privilege W4 segment-calculation port. Same posture as
   * `approvalAssigneeResolver`: core-backend is the PROVIDER, ONLY
   * plugin-attendance receives it; every other plugin gets undefined and the
   * consumer fail-closes. `validateIanaTimezone` is the single strict W4 IANA
   * validator (`w4c1-strict-time.validateAttendanceIanaTimezoneV1`) — it
   * throws on non-IANA input (offset forms, whitespace, unknown zones) and
   * returns the zone unchanged otherwise. Default-rule and shift timezone
   * WRITE routes must consult it so a persisted invalid zone can never become
   * a future W4 calculation input; the plugin never copies the validator.
   */
  attendanceW4SegmentCalculation?: {
    validateIanaTimezone(zone: unknown): string
    resolveLocalWallTime: typeof import('../attendance/w4c1-strict-time').resolveAttendanceLocalWallTimeV1
    validateFrozenTimezoneContext(context:unknown): boolean
    validateFrozenTimezoneAttribution(attribution:unknown): boolean
    registerTimezoneSourceGuard(
      guard: ((trx: Pick<import('../attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1,'query'>,
        input:{orgId:string;userIds:string[]|null}) => Promise<() => Promise<void>>) | null,
    ): void
    acquireTimezoneRuntimeLocks(
      trx: import('../attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1,
      input: Parameters<typeof import('../attendance/attendance-timezone-runtime-locks').acquireAttendanceTimezoneRuntimeLocksV1>[1],
    ): Promise<void>
    /**
     * W4C-2 — the ONE pure frozen in/out merge-policy decision (lock 4.4: "it
     * removes only the second mutable post-upsert pass"). The canonical live
     * adapter computes the decision BEFORE its single record write; the plugin
     * never re-implements the branch logic.
     */
    applyMergePolicyPure(input: unknown): {
      readonly changed: boolean
      readonly nextFirstInAtMs: number | null
      readonly nextLastOutAtMs: number | null
    }
    /**
     * W4C-2 — canonical live/scheduled write boundary factory (lock 8.1). The
     * plugin calls this ONCE at activate, injecting its legacy execution
     * closures (event insert + record upsert + merge lift, absence
     * INSERT..SELECT, in-transaction W2 resolvers, frozen-context loader).
     * Routes then submit pure data envelopes; no per-request callback exists.
     */
    createLiveScheduledBoundary(config: {
      legacyAdapters: import('../attendance/w4c2-live-scheduled-boundary').AttendanceW4LiveScheduledLegacyAdaptersV1
    }): import('../attendance/w4c2-live-scheduled-boundary').AttendanceW4LiveScheduledBoundaryV1
    /** W4C-3b P13: fixed request adapters captured once; routes submit closed data only. */
    createRequestOperationBoundary(config: {
      adapters: import('../attendance/w4c3b-request-operation-boundary').AttendanceRequestOperationAdaptersV1
      /**
       * Attendance org isolation AOI-0 (shadow v2), optional: called synchronously at the start of
       * every transaction attempt of the boundary's `execute`, before that attempt's first statement.
       * The plugin passes it only in shadow mode; absent, the runner calls nothing.
       */
      onTransactionAttemptStart?: () => void
    }): import('../attendance/w4c3b-request-operation-boundary').AttendanceRequestOperationBoundaryV1
    /**
     * Approval-change-request lock §3 C-1 — bind the boundary built by `createRequestOperationBoundary`
     * as the process-wide 完整业务取消 provider, so the approval side's cancel-round redemption can
     * reach it through `attendance-cancellation-execution-port` without a compile-time dependency on
     * this plugin. Registers the WHOLE boundary (lock §3 C-1 「复用同一套 W4 操作协议 … 仅移交连接与
     * 事务生命周期的所有权」 — never a narrower cancel-only entry). Unbound ⇒ the approval side FAILS
     * CLOSED (the round stays `pending`), unlike `workdayCalendar`, which fails open.
     */
    registerCancelRoundExecutionBoundary(
      boundary: import('../attendance/w4c3b-request-operation-boundary').AttendanceRequestOperationBoundaryV1,
    ): void
    /**
     * Codex 审阅第 3 条修复 (2026-09-19) — bind the POST-COMMIT `attendance.request.cancelled`
     * delivery. Separate from `registerCancelRoundExecutionBoundary` because it is NOT part of the
     * W4 transaction protocol: it runs after the approval side's COMMIT, owns no connection and no
     * transaction, and writes nothing. The bound function is the SAME one the plugin's HTTP cancel
     * route calls, so the emit gate (`legacy` / `legacy_compat` only) and the payload shape exist
     * once; the approval side hands over the W4 result verbatim and decides nothing.
     *
     * Unbound ⇒ the approval side logs a warning and proceeds (fail OPEN), the opposite of the
     * execution boundary: by the time this is reached the business cancellation is already
     * committed, so a throw could not undo it and would only turn a success into a 500.
     */
    registerCancelRoundCancelledEventDelivery(
      deliver: import('../core/attendance-cancellation-execution-port').CancelRoundCancelledEventDeliveryV1,
    ): void
    /** W4C-3c: manual_edit / recompute / ops_retirement boundary; adapters captured once. */
    createRecordOperationBoundary(config: {
      adapters: import('../attendance/w4c3c-record-operation-boundary').AttendanceRecordOperationAdaptersV1
    }): import('../attendance/w4c3c-record-operation-boundary').AttendanceRecordOperationBoundaryV1
    /** W4C-3c: transaction-bound operator retirement calculation (adapter-only). */
    appendOperatorRetirementCalculation(
      input: import('../attendance/w4c3c-ops-retirement').AppendOperatorRetirementCalculationInputV1,
    ): Promise<import('../attendance/w4c3c-ops-retirement').AppendOperatorRetirementCalculationResultV1>
    /** W4C-3c: transaction-bound recompute calculation (adapter-only). */
    appendRecomputeCalculation(
      input: import('../attendance/w4c3c-recompute').AppendRecomputeCalculationInputV1,
    ): Promise<import('../attendance/w4c3c-recompute').AppendRecomputeCalculationResultV1>
    /** W4C-3c: transaction-bound manual override calculation (adapter-only). */
    appendManualOverrideCalculation(
      input: import('../attendance/w4c3c-manual-edit-apply').AppendManualOverrideCalculationInputV1,
    ): Promise<import('../attendance/w4c3c-manual-edit-apply').AppendManualOverrideCalculationResultV1>
    /**
     * W4C-3c P20: singular canonical active-current helper namespace. Ordinary
     * readers (anomaly, makeup facts, open-record, DecisionTrace) must call
     * these — never re-implement the relation/predicate.
     */
    activeCurrent: {
      relation: typeof import('../attendance/w4c3c-active-current').ATTENDANCE_ACTIVE_CURRENT_RELATION_V1
      visibilityPredicate: typeof import('../attendance/w4c3c-active-current').ATTENDANCE_ACTIVE_CURRENT_VISIBILITY_PREDICATE_V1
      loadForDecisionTrace: typeof import('../attendance/w4c3c-active-current').loadActiveCurrentAttendanceRecordForDecisionTraceV1
      listForAnomalyListing: typeof import('../attendance/w4c3c-active-current').listActiveCurrentAttendanceRecordsForAnomalyListingV1
      loadForMakeupAnomalyFacts: typeof import('../attendance/w4c3c-active-current').loadActiveCurrentAttendanceRecordForMakeupAnomalyFactsV1
      listOpenForWorkDateResolver: typeof import('../attendance/w4c3c-active-current').listActiveCurrentOpenRecordsForWorkDateResolverV1
    }
    /** W4C-3b P14: transaction-bound frozen approved-leave cancellation calculation. */
    appendApprovedLeaveCancellationCalculation(
      input: import('../attendance/w4c3b-approved-leave-cancellation').AppendApprovedLeaveCancellationCalculationInputV1,
    ): Promise<import('../attendance/w4c3b-approved-leave-cancellation').AppendApprovedLeaveCancellationCalculationResultV1>
    /**
     * W4C-3b P27: transaction-bound, values-free schedule-reference posture.
     * The host acquires the canonical shared rollout lock and resolves the one
     * posture seam on the caller's existing transaction/connection.
     */
    resolveTimezoneSegmentReferencePosture(
      trx: Pick<import('../attendance/w4c2-live-scheduled-boundary').AttendancePluginShapedTrxV1, 'query'>,
      orgId: string,
    ): Promise<{ readonly referenceSegments: boolean }>
    resolveOrgSegmentCalculationPosture(
      trx: DatabaseTransaction,
      orgId: string,
    ): Promise<{
      readonly effectiveState: string
      readonly referenceSegments: boolean
    }>
    /**
     * Lock-11 §10 W-4 — least-privilege access to the ONE org-derivation primitive
     * (`services/approval-instance-org-derivation.ts`) for `approval_instances.org_id`
     * writer-side stamping in `upsertAttendanceApprovalInstance`. Result-shaped (never throws
     * a host error class across the plugin boundary — the plugin must not `instanceof` a host
     * error, see feedback_attack_your_own_criterion): `ok: true` with the org to stamp, or
     * `ok: false` with one of the three values-free refusal reasons. `trxQuery` MUST be bound
     * to the plugin's own open transaction client (same TOCTOU discipline as W-1/W-2's
     * in-transaction derivation call).
     *
     * `requestNamedOrgId === null` ⇒ arm (a) (subject's single active membership).
     * `requestNamedOrgId !== null` ⇒ arm (f): the named org validated against the SUBJECT's
     * (`subjectUserId`) active `user_orgs` memberships — falls through to the same refusal
     * reason set on a miss.
     */
    deriveApprovalInstanceOrgIdForAttendanceSubjectV1(input: {
      trxQuery: (sql: string, params?: unknown[]) => Promise<unknown[]>
      subjectUserId: string
      requestNamedOrgId: string | null
    }): Promise<
      | { readonly ok: true; readonly orgId: string }
      | {
          readonly ok: false
          readonly reason: 'zero_memberships' | 'multiple_memberships' | 'selector_not_permitted'
        }
    >
    /**
     * W4C-2 gate3 P2-1 closure (#4612 self-report ⑥, second round) — lock
     * §8.2 step 7 second clause ("source-definition fingerprint equality").
     * Pure; no DB access. The route calls this with its OWN pre-transaction
     * W2 resolution (same shape `resolveLiveCandidate`/`resolveScheduledCandidate`
     * return) and frozen context (same shape `buildShadowFrozenContext`
     * returns, built by the route over its own non-transactional
     * connection) to obtain a fingerprint comparable to the freeze step's
     * own in-transaction one. This is the ONLY way the plugin can reach the
     * source-definition fingerprint domain — it cannot compute one for
     * arbitrary data, only for a resolution+context shape it already
     * produces via its own adapters.
     */
    computeOuterSourceDefinitionFingerprintV1(input: {
      readonly orgId: string
      readonly userId: string
      readonly source: 'live_resolution' | 'scheduled_resolution'
      readonly nowIso: string
      readonly resolution: unknown
      readonly context: unknown
    }): string | null
    /**
     * W7-1b (#4556 comments 5293034619 + 5293478713) — THE single shared
     * frozen-context issuance seam (ruling 3 / OD-W7-9 = REPLACE).
     *
     * Resolves the W7 context-source posture and returns the legacy arm's
     * context (built by the caller's own injected legacy builder, bytes
     * unchanged), a core-issued group-effective V2 context, or — W7-2, under
     * the shadow-compare posture states — the dual-run variant carrying the
     * served legacy context PLUS the unserved group comparison half. The
     * arm-selection rule exists ONLY inside the seam; a caller that re-derives
     * it is the drift the lock forbids, and
     * `tests/unit/attendance-w7-1b-issuance-seam-closure.test.ts` pins that
     * mechanically (S1 TS import graph, S2 adapter graph, S3 CJS require/port
     * graph, S4 the OD-W7-10 no-seam-call rule, S0 non-vacuity — each ban leg
     * with its own positive control), with the re-formed census in
     * `tests/unit/attendance-w7-1a-inertness-sweep.test.ts` as the
     * complementary exact-set importer closure over `w7-resolver/`. (W7-2
     * correction of a correction: this block briefly asserted the closure
     * suite never existed — false; it was added by 1b's own gate round and
     * runs green. The W7-2 build carried a stale pre-gate-round anchor's
     * negative forward without re-checking file existence at its base.)
     *
     * `deps` is injected by the plugin because three of the four dependencies
     * are plugin-owned (the pure FSER derivation, the canonical producer-key
     * builder, the org-rule loader) and because `buildLegacyFrozenContext` must
     * be PRE-BOUND to the caller's own transaction client: the legacy builder
     * reads a plugin-shaped client (`query()` -> row array) while the W7
     * resolvers read a core-shaped one (`query()` -> `{ rows }`).
     *
     * `purpose` distinguishes a persisting producer from the fingerprint-only
     * mirror for the CALLER-applied coherence precondition. It carries NO
     * locking difference: W7-1a's facts resolver takes the composite advisory
     * locks unconditionally as its step 1, so an "unlocked mirror path" does
     * not exist and the mirror must supply its own transaction scope.
     */
    /**
     * W7-1b (#4556) — the ARM-SELECTION rule, WITHOUT issuance.
     *
     * Ruling 7's mirror gate must read the real posture, never the allowlist
     * env: re-deriving the two-part rule (persisted row AND allowlist AND
     * implementation capability; any one alone => `off`) from the env alone
     * reintroduces the exact allowlist-alone hole the ruling's inert negative
     * controls exist to catch.
     *
     * Deliberately NOT short-circuited on the env: a short-circuit would skip
     * W7-1a's three hard throws for every non-allowlisted org, making a corrupt
     * or ambiguous posture row indistinguishable from an unconfigured one.
     */
    resolveAttendanceW7GroupArmSelectionV1(
      trx: DatabaseTransaction,
      orgId: string,
    ): Promise<{ readonly effectiveState: string; readonly selectsGroupArm: boolean }>
    issueAttendanceFrozenContextV1(
      trx: DatabaseTransaction,
      deps: {
        readonly deriveFixedScheduleEffectiveness: (input: unknown) => unknown
        readonly buildFixedScheduleProducerKey: (input: unknown) => string
        readonly loadOrgRuleFacts: (
          trx: DatabaseTransaction,
          orgKey: string,
        ) => Promise<{ severeLateThresholdMinutes: number; absenceLateThresholdMinutes: number }>
        readonly buildLegacyFrozenContext: (args: {
          readonly orgId: string
          readonly userId: string
          readonly workDate: string
          readonly timezone: string
          readonly isWorkday: boolean
          readonly holidayKind: string | null
          readonly shiftId: string
        }) => Promise<unknown>
        readonly now?: () => string
      },
      input: {
        readonly orgId: string
        readonly userId: string
        readonly workDate: string
        readonly timezone: string
        readonly isWorkday: boolean
        readonly holidayKind: string | null
        readonly shiftId: string
        readonly purpose: 'persist' | 'mirror'
      },
    ): Promise<{
      readonly arm: 'legacy' | 'group'
      readonly context: unknown
      readonly reason: string | null
    }>
    /**
     * W4C-2 — one drain pass over the durable result-event outbox (lock 7.1a).
     * The plugin schedules this ONLY under the same env gate as the posture
     * allowlist (`ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED` non-empty): no
     * env => no worker => byte-identical runtime.
     */
    drainResultEventOutbox(options: {
      emit: (delivery: { eventKind: string; payload: unknown; payloadSchemaVersion: number }) => void | Promise<void>
      batchLimit?: number
    }): Promise<{ claimed: number; delivered: number; failed: number }>
    /**
     * W4C-2 P1-1 fix (#4612 verdict second gate round; amendment section 1.7's recovery sweep).
     * ONE sweep tick over `state='running'` scheduled-run rows, cross-`workDate`, bounded by
     * `limit`. `recoverCandidate` must rebuild plugin-owned scheduling context and resume the
     * exact scanned run; the host never silently treats `not_ready` as completed work.
     */
    sweepScheduledRuns(options: {
      limit?: number
      recoverCandidate(candidate: {
        orgId: string
        initiator: 'cron' | 'admin_run'
        workDate: string
        runId: string
      }): Promise<void>
    }): Promise<{
      scanned: number
      finalized: number
      notReady: number
      skipped: number
      errored: number
      /** #4770: total `state='running'` rows at scan time — the starvation signal. */
      backlogRemaining: number
      /** #4770 follow-up: `state='running'` rows never yet claimed by a scan
       *  (`last_attempt_at IS NULL`) — a stuck-vs-churn signal, see
       *  `AttendanceScheduledRunSweepTickResultV1`'s doc comment in
       *  `w4c2-scheduled-run-ops-worker.ts` for the full trend semantics. */
      neverAttemptedRunning: number
      /** Owner-review P2 on #4779: age (seconds) of the STALEST `last_attempt_at` among
       *  `state='running'` rows — closes `neverAttemptedRunning`'s own blind spot for a row
       *  scanned once then PERMANENTLY EXCLUDED from later scans (non-NULL, so invisible to
       *  `MIN()`-ignores-NULL above). Read as BOUNDED-PLATEAU (healthy, even a congested backlog)
       *  vs. UNBOUNDED-GROWTH — never merely "zero vs. nonzero": a congested-but-healthy backlog
       *  legitimately reads nonzero on most ticks without anything being stuck.
       *  UNBOUNDED-GROWTH does NOT mean "locked" specifically: a held row lock is one known
       *  mechanism, sustained `NULLS FIRST` arrival starvation (a stream of brand-new `running`
       *  rows preempting an already-stamped one for every scan slot, indefinitely — NO LOCK AT
       *  ALL) is another, empirically reproduced at the production default `limit=25`; this field
       *  cannot tell them apart, and the mechanism list is not claimed closed. (A prior version of
       *  this comment attributed UNBOUNDED-GROWTH solely to "a row permanently locked after its
       *  first scan" — RETRACTED, fresh-gate pass 2026-08-05: false, and it was the SAME
       *  overclaim as the worker-doc mirror this field's own doc comment already corrects; see
       *  below.) See `AttendanceScheduledRunSweepTickResultV1`'s doc comment in
       *  `w4c2-scheduled-run-ops-worker.ts` for the full three-regime breakdown, the
       *  arrival-starvation mechanism and its owner-deferred #4770 follow-up, and the two
       *  counters' actual (narrower-than-"permanently stuck") coverage. */
      oldestRunningAttemptAgeSeconds: number
    }>
    /**
     * W4C-2 P1-1 fix (#4612 verdict second gate round; amendment section 1.1.2, the `abandoned`
     * transition). `adminActorId` MUST be the route's own authenticated actor id — never a
     * request-body-supplied value.
     */
    abandonScheduledRun(input: {
      orgId: string
      runId: string
      adminActorId: string
      reasonCode: string
    }): Promise<
      | { kind: 'deferred'; code: 'ATTENDANCE_SCHEDULED_RUN_ABANDON_DEFERRED' }
      | { kind: 'not_running'; state: 'completed' | 'abandoned' }
      | { kind: 'abandoned'; runId: string; completedUserCount: number }
    >
    /**
     * W4C-3a — values-free V1 legacy-plan processor. Accepts only `{ jobId }`.
     * Core assembles repository, SERIALIZABLE transaction, locks, preconditions,
     * and fixed effects internally. Plugin must not pass payload/orgId/rules/
     * settings/profile/source/effect callbacks. Fail closed when absent for a
     * V1 job.
     */
    processLegacyImportPlan(input: { jobId: string }): Promise<
      | { kind: 'not_found' }
      | { kind: 'suspended' }
      | { kind: 'failed'; reason: string }
      | { kind: 'completed'; response: unknown }
    >
    /**
     * W4C-3a P07 — core-owned V1 reservation. The plugin supplies one closed
     * prepared plan; core owns posture, verified identities, authorization,
     * SERIALIZABLE transaction, and class-00/10/11 locking.
     */
    reserveLegacyImportPlan(
      input: ReserveAttendanceLegacyImportPlanFromHostInputV1,
    ): Promise<ReserveAttendanceLegacyImportPlanJobResultV1>
    /**
     * W4C-3a P06 — core-owned modern synchronous import commit. The plugin
     * supplies one closed prepareOnly plan; core opens one independent
     * SERIALIZABLE source/effect transaction and owns class-00/10/11, claim,
     * calculation, compatibility effects, and seals. Never creates V1
     * job/plan/chunk/terminal rows and never calls processLegacyImportPlan.
     */
    commitSyncImportPlan(
      input: CommitAttendanceSyncImportPlanFromHostInputV1,
    ): Promise<AttendanceSyncImportResponseV1>
    buildImportAttributionFreeze(
      input: AttendanceImportFrozenAttributionBuildInputV1,
    ): AttendanceImportAttributionFreezeBuildResultV1
    buildImportPolicySourceProof(
      input: AttendanceImportPolicySourceProjectionInputV1,
    ): AttendanceImportPolicySourceProofV1
    /**
     * W4C-3a — canonical lock witnesses for the synchronous import compatibility
     * bridge. Core owns key derivation; plugin-attendance only acquires these
     * exact signed keys inside its existing source/effect transaction.
     */
    buildLegacyImportReservationLockWitness(input: {
      orgId: string
      idempotencyKey: string
    }):
      | {
          rolloutKey: string
          legacyIdempotencyKey: string
          helperWaitMs: number
          transactionLockTimeoutMs: number
        }
      | null
  }
  /**
   * W4C-3a P11/P23 — core-owned import rollback boundary. The plugin may pass
   * only authenticated request identity plus the durable batch id. Core owns
   * posture resolution, target enumeration, server ids, authorization
   * rechecks, transaction/locks, and append-only reversal DML. No target list,
   * SQL, transaction, resolver, or callback crosses this port.
   */
  attendanceImportRollback?: {
    rollbackImportBatchV1(input: {
      orgId: string
      batchId: string
      actorId: string
      tokenSubjectUserId: string
    }): Promise<
      | {
          kind: 'legacy'
          id: string
          deleted: number
          status: 'rolled_back'
        }
      | {
          kind: 'w4'
          id: string
          affected: number
          restored: number
          retired: number
          status: 'rolled_back'
        }
    >
  }
  /**
   * 一线看得见自己工厂的项目 — the TENANT PRINCIPAL DIRECTORY port. Injected for
   * `plugin-integration-core` only, and the narrowest port in this interface:
   * the plugin submits two identity strings and receives one boolean.
   *
   * It exists because a plugin cannot establish tenancy from `req.user.tenantId`
   * alone — `auth/jwt-middleware.ts` copies the `x-tenant-id` REQUEST HEADER onto
   * that field when the verified token carried no tenant claim — and the plugin's
   * first tenant-scoped VALUE-BEARING read must not be founded on a
   * caller-supplied string. Core owns the membership relation, the SQL, the pool
   * and the liveness predicate; no table name, SQL, connection or callback
   * crosses this port, and a refusal is indistinguishable from a non-membership.
   *
   * Grants NOTHING on its own: it is not a permission, not an ACL check, not a
   * workspace check (no user-to-workspace relation exists in this schema), and it
   * neither consults nor weakens multitable's ACL domain. Fail-closed — malformed
   * input and query errors both yield `member: false`.
   */
  tenantPrincipalDirectory?: {
    verifyTenantMembership(input: {
      userId: string
      tenantId: string
    }): Promise<{ member: boolean }>
  }
  /** Private to integration-core. No raw query, unlinked append or caller-provided authority. */
  stockPreparationSelectedDispatchHost?: ReturnType<typeof import('../services/integration-selected-append-context').createIntegrationSelectedDispatchContext>['port']
  stockPreparationProjectWriterActivity?: {
    withConnection<T>(operation: (session: Pick<DatabaseTransaction, 'query'>) => Promise<T>): Promise<T>
  }
  stockPreparationProjectDeleteAuthority?: (
    tx: Pick<DatabaseTransaction, 'query'>,
    scope: { actor: string; tenantId: string; projectNo?: string },
  ) => Promise<undefined | ((selection: import('../services/stock-preparation-project-delete-sheet-writes').ProjectDeleteSheetSelection) =>
    Promise<import('../services/stock-preparation-project-delete-sheet-writes').ProjectDeleteSheetWrites>)>
  notification: NotificationService // Notification service instance
  automationRegistry: PluginAutomationRegistryService
  rbacProvisioning: PluginRbacProvisioningService
  platformAppInstances: PluginPlatformAppInstanceRegistryService
  websocket: WebSocketService    // WebSocket service instance
  security: SecurityService     // Security service instance
  validation: ValidationService   // Validation service instance
  fieldTypes: PluginFieldTypesService // Field type registry for custom fields
}

/**
 * 插件状态
 */
export enum PluginStatus {
  DISCOVERED = 'discovered',
  LOADING = 'loading',
  INSTALLED = 'installed',
  ENABLED = 'enabled',
  DISABLED = 'disabled',
  UPDATING = 'updating',
  ERROR = 'error'
}

/**
 * 插件能力标识
 */
export enum PluginCapability {
  // Core capabilities
  DATABASE = 'database',
  HTTP = 'http',
  WEBSOCKET = 'websocket',
  STORAGE = 'storage',
  SCHEDULER = 'scheduler',
  NOTIFICATION = 'notification',

  // UI capabilities
  VIEW_PROVIDER = 'view_provider',
  FIELD_TYPE = 'field_type',
  CUSTOM_COMPONENT = 'custom_component',
  MENU_ITEM = 'menu_item',
  TOOLBAR_BUTTON = 'toolbar_button',
  CONTEXT_MENU = 'context_menu',
  SETTINGS_PAGE = 'settings_page',

  // Workflow capabilities
  FORMULA_FUNCTION = 'formula_function',
  TRIGGER_PROVIDER = 'trigger_provider',
  ACTION_PROVIDER = 'action_provider',
  WORKFLOW_NODE = 'workflow_node',

  // API capabilities
  API_ENDPOINT = 'api_endpoint',
  WEBHOOK_HANDLER = 'webhook_handler',

  // Data capabilities
  DATA_SOURCE = 'data_source',
  CACHE_PROVIDER = 'cache_provider',

  // Auth capabilities
  AUTH_PROVIDER = 'auth_provider',
  EXTERNAL_AUTH = 'external_auth',
  PERMISSION_PROVIDER = 'permission_provider',

  // Communication capabilities
  NOTIFICATION_CHANNEL = 'notification_channel',
  EMAIL_TEMPLATE = 'email_template',

  // Background capabilities
  BACKGROUND_TASK = 'background_task',
  SCHEDULED_JOB = 'scheduled_job'
}

/**
 * 插件注册信息
 */
export interface PluginRegistration {
  manifest: PluginManifest
  status: PluginStatus
  installedAt: Date
  enabledAt?: Date
  lastActivated?: Date
  error?: string
  capabilities?: PluginCapability[]
  dependencies?: PluginDependency[]
}

/**
 * 插件依赖
 */
export interface PluginDependency {
  name: string
  version: string
  optional?: boolean
  capabilities?: PluginCapability[]
}

/**
 * 插件事件类型枚举
 */
export enum PluginEventType {
  INSTALLED = 'plugin:installed',
  UNINSTALLED = 'plugin:uninstalled',
  ENABLED = 'plugin:enabled',
  DISABLED = 'plugin:disabled',
  UPDATED = 'plugin:updated',
  ERROR = 'plugin:error',
  ACTIVATED = 'plugin:activated',
  DEACTIVATED = 'plugin:deactivated'
}

/**
 * 插件事件数据
 */
export type PluginEventData = Record<string, unknown>

/**
 * 插件事件
 */
export interface PluginEvent {
  type: PluginEventType | string
  pluginName: string
  timestamp: Date
  data?: PluginEventData
}

/**
 * 验证 schema 类型
 */
export type ValidationSchemaDefinition = Record<string, unknown>

/**
 * 验证器函数类型
 */
export type ValidatorFunction = (value: unknown) => boolean | string

/**
 * 验证服务接口 (用于插件清单验证)
 */
export interface PluginValidationService {
  validate(schema: ValidationSchemaDefinition, data: unknown): Promise<boolean>
  validateManifest(manifest: PluginManifest): Promise<boolean>
  getValidator?(name: string): ValidatorFunction | undefined
}

/**
 * 能力权限映射
 */
export const CAPABILITY_PERMISSIONS: Partial<Record<PluginCapability, string[]>> = {
  [PluginCapability.DATABASE]: ['database.read', 'database.write'],
  [PluginCapability.HTTP]: ['http.request'],
  [PluginCapability.WEBSOCKET]: ['websocket.broadcast', 'websocket.send'],
  [PluginCapability.STORAGE]: ['storage.upload', 'storage.download'],
  [PluginCapability.SCHEDULER]: ['scheduler.schedule'],
  [PluginCapability.NOTIFICATION]: ['notification.send'],
  [PluginCapability.VIEW_PROVIDER]: ['view.register'],
  [PluginCapability.FIELD_TYPE]: ['field.register'],
  [PluginCapability.FORMULA_FUNCTION]: ['formula.register'],
  [PluginCapability.TRIGGER_PROVIDER]: ['trigger.register'],
  [PluginCapability.ACTION_PROVIDER]: ['action.register'],
  [PluginCapability.API_ENDPOINT]: ['api.register'],
  [PluginCapability.MENU_ITEM]: ['menu.register'],
  // Additional capabilities with default empty permissions
  [PluginCapability.CUSTOM_COMPONENT]: [],
  [PluginCapability.TOOLBAR_BUTTON]: [],
  [PluginCapability.CONTEXT_MENU]: [],
  [PluginCapability.SETTINGS_PAGE]: [],
  [PluginCapability.WORKFLOW_NODE]: [],
  [PluginCapability.WEBHOOK_HANDLER]: ['http.request'],
  [PluginCapability.DATA_SOURCE]: ['database.read'],
  [PluginCapability.CACHE_PROVIDER]: ['cache.read', 'cache.write'],
  [PluginCapability.AUTH_PROVIDER]: ['auth.verify'],
  [PluginCapability.EXTERNAL_AUTH]: ['auth.verify', 'http.request'],
  [PluginCapability.PERMISSION_PROVIDER]: ['auth.checkPermission'],
  [PluginCapability.NOTIFICATION_CHANNEL]: ['notification.send'],
  [PluginCapability.EMAIL_TEMPLATE]: ['notification.email'],
  [PluginCapability.BACKGROUND_TASK]: ['queue.process'],
  [PluginCapability.SCHEDULED_JOB]: ['scheduler.schedule']
}

/**
 * 插件权限白名单
 *
 * 扩展至35+权限，覆盖10个功能类别
 * @version 2.0 - Expanded from 24 to 37 permissions
 */
export const PERMISSION_WHITELIST = [
  // 数据库权限 (4)
  'database.read',
  'database.write',
  'database.transaction',
  'database.*',

  // HTTP权限 (4)
  'http.addRoute',
  'http.removeRoute',
  'http.request',
  'http.middleware',

  // WebSocket权限 (3)
  'websocket.broadcast',
  'websocket.send',
  'websocket.listen',

  // 事件系统权限 (4)
  'events.emit',
  'events.listen',
  'events.on',
  'events.once',
  'events.off',

  // 存储权限 (4) - Renamed from file.* for clarity
  'storage.read',
  'storage.write',
  'storage.delete',
  'storage.list',

  // 缓存权限 (4)
  'cache.read',
  'cache.write',
  'cache.delete',
  'cache.clear',

  // 队列权限 (3)
  'queue.push',
  'queue.process',
  'queue.cancel',

  // 认证权限 (2) - NEW category, read-only for security
  'auth.verify',
  'auth.checkPermission',

  // 通知权限 (3)
  'notification.send',
  'notification.email',
  'notification.webhook',

  // 指标权限 (2) - NEW category for observability
  'metrics.read',
  'metrics.write',

  // Legacy file.* permissions - DEPRECATED, use storage.* instead
  'file.read',
  'file.write',
  'file.delete'
] as const

export type PluginPermission = typeof PERMISSION_WHITELIST[number]

/**
 * 权限组定义 - 用于简化插件配置
 *
 * 注意：这些组主要用于TypeScript/构建脚本中复用
 * plugin.json中仍需展开为具体权限字符串
 *
 * @version 2.0 - Updated with expanded permission whitelist
 */
export const PERMISSION_GROUPS = {
  /**
   * 只读权限组 - 适用于数据分析、监控、报表类插件
   * 提供基础的读取权限和身份验证能力
   */
  readonly: [
    'database.read',
    'storage.read',
    'cache.read',
    'auth.verify',
    'metrics.read'
  ] as const,

  /**
   * 基础权限组 - 适用于简单功能插件、工具类插件
   * 提供基本的读写和HTTP路由能力
   */
  basic: [
    'database.read',
    'http.addRoute',
    'events.emit',
    'cache.read',
    'cache.write',
    'storage.read'
  ] as const,

  /**
   * 标准权限组 - 适用于业务功能插件、集成插件
   * 提供完整的业务开发所需权限
   */
  standard: [
    'database.read',
    'database.write',
    'http.addRoute',
    'websocket.send',
    'events.emit',
    'events.listen',
    'storage.read',
    'storage.write',
    'cache.read',
    'cache.write',
    'queue.push',
    'auth.verify'
  ] as const,

  /**
   * 高级权限组 - 适用于系统管理插件、高级功能插件
   * 提供完整的系统级权限，使用通配符简化配置
   */
  advanced: [
    'database.*',
    'http.addRoute',
    'http.removeRoute',
    'http.request',
    'websocket.broadcast',
    'websocket.send',
    'websocket.listen',
    'events.emit',
    'events.listen',
    'events.on',
    'events.once',
    'storage.read',
    'storage.write',
    'storage.delete',
    'storage.list',
    'cache.read',
    'cache.write',
    'cache.delete',
    'cache.clear',
    'queue.push',
    'queue.process',
    'queue.cancel',
    'auth.verify',
    'auth.checkPermission',
    'notification.send',
    'notification.email',
    'metrics.read',
    'metrics.write'
  ] as const
} as const

export type PermissionGroupName = keyof typeof PERMISSION_GROUPS

// ============================================================
// WebSocket Service Types
// ============================================================

/**
 * WebSocket 服务接口
 */
export interface WebSocketService {
  // Broadcasting
  broadcast(event: string, data: unknown, options?: BroadcastOptions): void
  broadcastToRoom?(room: string, event: string, data: unknown, options?: BroadcastOptions): void

  // Direct messaging
  sendTo(targetId: string, event: string, data: unknown, options?: SendOptions): Promise<boolean> | void
  sendToMany?(targetIds: string[], event: string, data: unknown, options?: SendOptions): Promise<boolean[]>
  sendToUser?(userId: string, event: string, data: unknown, options?: SendOptions): void
  sendToRoom?(room: string, event: string, data: unknown, options?: SendOptions): void

  // Room management
  join?(socketId: string, room: string): Promise<void>
  leave?(socketId: string, room: string): Promise<void>
  joinRoom?(socketId: string, room: string): void
  leaveRoom?(socketId: string, room: string): void
  joinMany?(socketIds: string[], room: string): Promise<void>
  leaveMany?(socketIds: string[], room: string): Promise<void>

  // Socket queries
  getConnectedSockets?(): Promise<SocketInfo[]>
  getSocketInfo?(socketId: string): Promise<SocketInfo | null>
  getRoomSockets(room: string): Promise<SocketInfo[]> | string[]
  getRooms?(): Promise<string[]>
  getSocket?(socketId: string): SocketInfo | undefined
  getUserSockets?(userId: string): string[]

  // Event handling
  onConnection?(handler: (socket: SocketInfo) => void): void
  onDisconnection?(handler: (socket: SocketInfo) => void): void
  onMessage?(event: string, handler: (socket: SocketInfo, data: unknown) => void): void
  use(middleware: SocketMiddleware): void

  // Authentication
  authenticate?(socketId: string, token: string): Promise<boolean>
  authorize?(socketId: string, resource: string, action: string): Promise<boolean>
}

export interface BroadcastOptions {
  rooms?: string[]
  except?: string[]
  volatile?: boolean
  compress?: boolean
  binary?: boolean
}

export interface SendOptions {
  volatile?: boolean
  compress?: boolean
  binary?: boolean
  timeout?: number
}

export interface SocketInfo {
  id: string
  userId?: string
  rooms: string[]
  connected: boolean
  connectedAt: Date
  lastSeen: Date
  metadata: Record<string, unknown>
  updateLastSeen?(): void
}

export type SocketMiddleware = (socket: SocketInfo, next: (err?: Error) => void) => void | Promise<void>

// ============================================================
// Notification Service Types
// ============================================================

export interface NotificationService {
  // Sending notifications
  send(notification: Notification): Promise<NotificationResult>
  sendBulk?(notifications: Notification[]): Promise<NotificationResult[]>
  sendBatch?(notifications: Notification[]): Promise<NotificationResult[]>
  sendTemplate?(templateName: string, recipients: NotificationRecipient[], data: Record<string, unknown>): Promise<NotificationResult>

  // Channel management
  registerChannel(channel: NotificationChannel): void
  unregisterChannel?(channelName: string): void
  getChannels(): NotificationChannel[]

  // Template management
  addTemplate?(template: NotificationTemplate): void
  registerTemplate?(template: NotificationTemplate): void
  removeTemplate?(templateId: string): void
  getTemplate(templateId: string): NotificationTemplate | null | undefined

  // History
  getHistory(options?: NotificationHistoryOptions): Promise<NotificationHistory[]>

  // Subscriptions
  subscribe(userId: string, channel: string, preferences: NotificationPreferences): Promise<void>
  unsubscribe(userId: string, channel: string): Promise<void>
  getSubscriptions?(userId: string): Promise<NotificationSubscription[]>
  getPreferences?(userId: string): Promise<NotificationPreferences>
  updatePreferences?(userId: string, preferences: Partial<NotificationPreferences>): Promise<void>
}

export interface Notification {
  id?: string
  type?: string
  channel?: string           // target channel name
  subject: string
  content: string
  recipients: NotificationRecipient[]
  channels?: string[]
  priority?: 'low' | 'normal' | 'high' | 'urgent'
  templateId?: string
  templateData?: Record<string, unknown>
  data?: unknown                 // additional data
  metadata?: Record<string, unknown>
  scheduledAt?: Date
}

/**
 * Delivery result contract. The literals are distinct outcomes and must not be conflated by consumers:
 *   - `sent`       — the transport / provider accepted EVERY recipient the channel addressed (at least one).
 *                    It is provider acceptance, NOT proof of delivery or of being read.
 *   - `simulated`  — a development simulation handled the message; NO transport call was made. Never a
 *                    business success.
 *   - `cancelled`  — no attempt was made: no recipient of the channel's type, the transport is disabled,
 *                    every recipient was filtered by preference, a channel that addresses recipients through
 *                    a bound endpoint had no usable endpoint for any of them, or its allow-set was empty
 *                    (`recipients_not_bound`, `recipients_not_allowed`). `metadata.reason` names which.
 *   - `failed`     — configuration failure, transport error, or a channel with no sender configured.
 *                    `failedReason` is redacted text; `metadata.acceptedCount` (when present) counts the
 *                    recipients accepted before the failure.
 *   - `pending` / `scheduled` — deferred; the outcome is not known yet.
 * A consumer that needs "did a real send happen" must match `sent` positively, never "not failed".
 */
export interface NotificationResult {
  id: string
  status: 'sent' | 'simulated' | 'failed' | 'pending' | 'scheduled' | 'cancelled'
  sentAt?: Date
  failedReason?: string
  metadata?: Record<string, unknown>
}

export interface NotificationRecipient {
  id: string
  type: 'user' | 'email' | 'phone' | 'webhook' | 'group'
  metadata?: Record<string, unknown>
}

/**
 * 通知渠道配置
 */
export type NotificationChannelConfig = Record<string, unknown>

export interface NotificationChannel {
  name: string
  type: 'email' | 'sms' | 'push' | 'webhook' | 'in-app' | 'feishu' | string
  config: NotificationChannelConfig
  sender(notification: Notification, recipients: NotificationRecipient[]): Promise<NotificationResult>
}

export interface NotificationTemplate {
  id?: string
  name: string
  channel?: string          // target channel
  subject: string
  content: string
  type?: string
  channels?: string[]
  variables?: string[]
  metadata?: Record<string, unknown>
}

export interface NotificationHistory {
  id: string
  notificationId?: string
  notification?: Notification
  result?: NotificationResult
  channel?: string
  recipient?: string
  status?: string
  sentAt?: Date
  createdAt?: Date
  error?: string
}

export interface NotificationHistoryOptions {
  userId?: string
  channel?: string
  status?: string
  from?: Date
  to?: Date
  dateFrom?: Date      // alias
  dateTo?: Date        // alias
  limit?: number
  offset?: number
}

export interface NotificationSubscription {
  id?: string
  userId?: string
  channel?: string
  type?: string
  channels?: string[]
  enabled?: boolean
  preferences?: NotificationPreferences
  createdAt?: Date
  updatedAt?: Date
}

export interface NotificationPreferences {
  enabled?: boolean
  channels?: Record<string, boolean>
  subscriptions?: NotificationSubscription[]
  quietHours?: { start: string; end: string }
  quiet_hours?: { start: string; end: string; timezone?: string }  // alias with timezone
}

// ============================================================
// Queue Service Types
// ============================================================

export interface QueueService {
  add<T = unknown>(queueName: string, jobName: string, data: T, options?: JobOptions): Promise<Job<T>>
  addBulk<T = unknown>(queueName: string, jobs: Array<{name: string; data: T; options?: JobOptions}>): Promise<Job<T>[]>
  process<T = unknown>(queueName: string, jobName: string, processor: JobProcessor<T>): void
  pause(queueName: string): Promise<void>
  resume(queueName: string): Promise<void>
  empty(queueName: string): Promise<void>
  clean(queueName: string, grace: number, status: JobStatus): Promise<Job[]>
  getJob<T = unknown>(queueName: string, jobId: string): Promise<Job<T> | null>
  removeJob(queueName: string, jobId: string): Promise<void>
  retryJob(queueName: string, jobId: string): Promise<void>
  getQueueStatus(queueName: string): Promise<QueueStatus>
  onQueueEvent(queueName: string, event: QueueEventType, handler: (job: Job, result?: unknown) => void): void
  offQueueEvent(queueName: string, event: QueueEventType, handler?: (...args: unknown[]) => void): void
}

export interface Job<T = unknown> {
  id: string
  name: string
  data: T
  progress: number
  attempts?: number        // deprecated, use attemptsMade
  attemptsMade?: number    // number of attempts made
  delay?: number
  timestamp: number
  processedOn?: number
  finishedOn?: number
  failedReason?: string
  returnvalue?: unknown
  returnValue?: unknown        // alias for returnvalue
  options?: JobOptions     // job options
}

export interface JobOptions {
  delay?: number
  attempts?: number
  backoff?: string | number | { type: 'fixed' | 'exponential'; delay: number }
  priority?: number
  timeout?: number
  removeOnComplete?: boolean | number
  removeOnFail?: boolean | number
  jobId?: string
  repeat?: JobRepeatOptions  // Bull/BullMQ repeat options
}

/**
 * 任务重复选项
 */
export interface JobRepeatOptions {
  cron?: string
  every?: number
  limit?: number
  startDate?: Date | string | number
  endDate?: Date | string | number
  count?: number
  pattern?: string
}

export type JobProcessor<T = unknown> = (job: Job<T>) => Promise<unknown>

export type JobStatus = 'completed' | 'failed' | 'delayed' | 'active' | 'waiting'

export type QueueEventType = 'completed' | 'failed' | 'progress' | 'active' | 'stalled' | 'waiting'

export interface QueueStatus {
  name?: string
  paused?: boolean
  waiting: number
  active: number
  completed: number
  failed: number
  delayed: number
}

// ============================================================
// Scheduler Service Types
// ============================================================

export interface SchedulerService {
  // Core scheduling methods
  schedule(name: string, cronExpression: string, handler: ScheduleHandler, options?: ScheduleOptions): Promise<ScheduledJob>
  scheduleOnce?(id: string, date: Date, handler: ScheduleHandler, options?: ScheduleOptions): ScheduledJob
  scheduleInterval?(id: string, interval: number, handler: ScheduleHandler, options?: ScheduleOptions): ScheduledJob
  delay?(name: string, delay: number, handler: ScheduleHandler, options?: ScheduleOptions): Promise<ScheduledJob>

  // Job management
  unschedule?(name: string): Promise<void>
  reschedule?(name: string, cronExpression: string): Promise<void>
  cancel?(id: string): boolean
  pause(name: string): Promise<void> | boolean
  resume(name: string): Promise<void> | boolean
  trigger?(name: string): Promise<void>

  // Job queries
  getJob(name: string): Promise<ScheduledJob | null> | ScheduledJob | undefined
  getAllJobs?(): ScheduledJob[]
  listJobs?(): Promise<ScheduledJob[]>
  getJobsByPlugin?(pluginName: string): ScheduledJob[]

  // Event handling
  onScheduleEvent(event: ScheduleEventType, handler: (job: ScheduledJob, result?: unknown, error?: Error) => void): void
  offScheduleEvent(event: ScheduleEventType, handler?: (...args: unknown[]) => void): void
}

export interface ScheduledJob {
  id?: string
  name?: string                // job name (used in implementation)
  expression?: string
  cronExpression?: string      // alias for expression
  interval?: number
  delay?: number               // delay in ms for one-time jobs
  runAt?: Date
  nextRun?: Date
  lastRun?: Date
  status?: 'active' | 'paused' | 'completed' | 'cancelled'
  runCount: number
  isRunning?: boolean
  isPaused?: boolean
  options?: ScheduleOptions
  handler?: ScheduleHandler    // job handler function
}

export interface ScheduleOptions {
  timezone?: string
  runImmediately?: boolean
  runOnInit?: boolean       // alias for runImmediately
  startDate?: Date          // when to start scheduling
  maxRuns?: number
  retryOnError?: boolean
  retryDelay?: number
  metadata?: Record<string, unknown>
  context?: unknown             // context passed to handler
}

export type ScheduleHandler = (context?: unknown) => Promise<unknown> | unknown

export type ScheduleEventType = 'run' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused' | 'resumed' | 'scheduled'

// ============================================================
// Storage Service Types
// ============================================================

export interface StorageService {
  upload(file: Buffer | NodeJS.ReadableStream, options: UploadOptions): Promise<StorageFile>
  download(fileId: string): Promise<Buffer>
  delete(fileId: string): Promise<void>
  exists(fileId: string): Promise<boolean>
  getFileInfo(fileId: string): Promise<StorageFile | null>
  getFileUrl(fileId: string, options?: GetUrlOptions): Promise<string>
  getPresignedUploadUrl(options: PresignedUploadOptions): Promise<PresignedUpload>
  createFolder(path: string): Promise<void>
  deleteFolder(path: string, recursive?: boolean): Promise<void>
  getStorageUsage(): Promise<StorageUsage>
}

export interface StorageFile {
  id: string
  name?: string
  filename?: string    // alias for name
  path: string
  /** F3 (2026-07-10): server-derived physical storage key (`<uuid>/<safe-basename>` for the local
   * provider). Equal to `path` for the local provider; carried explicitly so callers persist the
   * key that `downloadByKey` re-reads without depending on `path`'s legacy client-derived meaning. */
  storageKey?: string
  url?: string         // file URL
  size: number
  mimeType?: string
  contentType?: string // alias for mimeType
  createdAt: Date
  updatedAt: Date
  metadata?: Record<string, unknown>
  tags?: Record<string, string>
}

export interface UploadOptions {
  filename?: string
  path?: string
  mimeType?: string
  contentType?: string // alias for mimeType
  metadata?: Record<string, unknown>
  tags?: Record<string, string>
  public?: boolean
  overwrite?: boolean
}

export interface GetUrlOptions {
  expiresIn?: number
  download?: boolean
  inline?: boolean
}

export interface PresignedUploadOptions {
  filename: string
  mimeType?: string
  contentType?: string // alias for mimeType
  maxSize?: number
  expiresIn?: number
}

export interface PresignedUpload {
  url?: string
  uploadUrl?: string   // alias for url
  fileId?: string
  fields?: Record<string, string>
  expiresAt?: Date
}

export interface StorageUsage {
  used?: number
  totalSize?: number    // alias for used
  total?: number
  totalFiles?: number
  fileCount?: number    // alias for totalFiles
  usedQuota?: number
  availableQuota?: number
}

// ============================================================
// Security Service Types
// ============================================================

export interface SecurityService {
  // Sandbox management
  createSandbox(pluginName: string, allowedAPIs?: string[], limits?: ResourceLimits): PluginSandbox
  getSandbox?(pluginName: string): PluginSandbox | null

  // Permission checking
  checkPermission?(pluginName: string, permission: string): Promise<boolean>
  checkPermissions?(pluginName: string, permissions: string[]): Promise<boolean[]>
  validateAPIAccess?(pluginName: string, apiPath: string, method: string): Promise<boolean>

  // Cryptography
  encrypt(data: string, key?: string): Promise<string>
  decrypt(data: string, key?: string): Promise<string>
  hash(data: string, algorithm?: string): string | Promise<string>
  verify?(data: string, hash: string, algorithm?: string): Promise<boolean>
  verifyHash?(data: string, hash: string, algorithm?: string): boolean

  // Token & Security
  generateToken?(length?: number): string

  // Threat scanning
  scanForThreats(pluginName: string, code: string): Promise<ThreatScanResult>

  // Rate limiting
  rateLimit?(key: string, limit: number, window: number): Promise<RateLimitResult>
  checkRateLimit?(pluginName: string, resource: string): Promise<RateLimitResult>

  // Resource monitoring
  monitorResource?(pluginName: string, resource: string, usage: ResourceUsage): Promise<void>
  getResourceUsage?(pluginName: string): Promise<ResourceUsage[]>

  // Audit
  audit(event: SecurityAuditEvent): Promise<void>
  getAuditLog?(options?: AuditLogOptions): Promise<SecurityAuditEvent[]>
  getAuditLogs?(options?: AuditLogOptions): Promise<SecurityAuditEvent[]>
}

export interface PluginSandbox {
  pluginName: string
  allowedAPIs: string[]
  resourceLimits: ResourceLimits
  environment: Record<string, unknown>
  execute<T>(code: string, context?: Record<string, unknown>): Promise<T>
  getResourceUsage?(): ResourceUsage
  destroy?(): void
}

export interface ResourceLimits {
  maxMemory?: number
  memory?: number       // alias
  maxCpu?: number
  cpu?: number          // alias
  maxExecutionTime?: number
  maxNetworkRequests?: number
  network?: number      // alias
  maxFileOperations?: number
  disk?: number         // alias
  database?: number     // database query limit per minute
}

export interface ResourceUsage {
  memory?: number
  cpu?: number
  executionTime?: number
  networkRequests?: number
  fileOperations?: number
  timestamp?: Date
  current?: number      // current usage value
  limit?: number        // limit value
  unit?: string         // unit of measurement
}

export interface ThreatScanResult {
  safe: boolean
  threats: Array<{
    type: string
    severity: 'low' | 'medium' | 'high' | 'critical'
    description: string
    location?: { line: number; column: number }
    line?: number    // direct line number
    column?: number  // direct column number
  }>
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  resetAt?: Date
  resetTime?: Date  // alias for resetAt
  retryAfter?: number  // seconds to wait
}

export interface SecurityAuditEvent {
  id?: string
  type?: string
  event?: string        // alias for type
  pluginName?: string
  action?: string
  actor?: string
  userId?: string       // alias for actor
  resource?: string
  details?: Record<string, unknown>
  metadata?: Record<string, unknown>  // alias for details
  timestamp?: Date
  severity?: 'info' | 'warning' | 'error' | 'critical'
  ipAddress?: string
  userAgent?: string
}

export interface AuditLogOptions {
  type?: string
  event?: string        // alias for type
  pluginName?: string
  actor?: string
  userId?: string       // alias for actor
  severity?: string
  from?: Date
  to?: Date
  dateFrom?: Date       // alias for from
  dateTo?: Date         // alias for to
  limit?: number
  offset?: number
}

// ============================================================
// Validation Service Types
// ============================================================

export interface ValidationService {
  string(): StringSchema
  number(): NumberSchema
  boolean(): BooleanSchema
  object<T = unknown>(): ObjectSchema<T>
  array<T = unknown>(): ArraySchema<T>
  union<T = unknown>(): UnionSchema<T>
  optional<T>(schema: ValidationSchema<T>): OptionalSchema<T>
  validate<T>(data: unknown, schema: ValidationSchema<T>): Promise<ValidationResult<T>>
  validateSync<T>(data: unknown, schema: ValidationSchema<T>): ValidationResult<T>
  registerSchema<T>(name: string, schema: ValidationSchema<T>): void
  getSchema<T>(name: string): ValidationSchema<T> | null
  addValidator(name: string, validator: CustomValidator): void
  getValidator(name: string): CustomValidator | null
  transform<T>(data: unknown, transformer: DataTransformer<T>): Promise<T>
  validateBatch<T>(items: unknown[], schema: ValidationSchema<T>): Promise<ValidationResult<T>[]>
}

export interface ValidationSchema<T = unknown> {
  parse(data: unknown): T
  safeParse(data: unknown): ValidationResult<T>
  optional(): ValidationSchema<T | undefined>
  nullable(): ValidationSchema<T | null>
  default(value: T): ValidationSchema<T>
  transform<U>(fn: (value: T) => U): ValidationSchema<U>
}

export interface ValidationResult<T> {
  success: boolean
  data?: T
  errors?: ValidationError[]
}

export interface ValidationError {
  path: string[]
  message: string
  code?: string
  expected?: string
  received?: string
}

export type CustomValidator = (value: unknown) => boolean | string

export type DataTransformer<T = unknown> = (data: unknown) => T

export interface StringSchema extends ValidationSchema<string> {
  min(length: number): StringSchema
  max(length: number): StringSchema
  length(length: number): StringSchema
  email(): StringSchema
  url(): StringSchema
  uuid(): StringSchema
  regex(pattern: RegExp): StringSchema
}

export interface NumberSchema extends ValidationSchema<number> {
  min(value: number): NumberSchema
  max(value: number): NumberSchema
  int(): NumberSchema
  positive(): NumberSchema
  negative(): NumberSchema
  nonnegative(): NumberSchema
}

export interface BooleanSchema extends ValidationSchema<boolean> {}

export interface ObjectSchema<T = unknown> extends ValidationSchema<T> {
  shape<S>(shape: { [K in keyof S]: ValidationSchema<S[K]> }): ObjectSchema<S>
  pick<K extends keyof T>(keys: K[]): ObjectSchema<Pick<T, K>>
  omit<K extends keyof T>(keys: K[]): ObjectSchema<Omit<T, K>>
  partial(): ObjectSchema<Partial<T>>
  required(): ObjectSchema<Required<T>>
  strict(): ObjectSchema<T>
}

export interface ArraySchema<T = unknown> extends ValidationSchema<T[]> {
  element<U>(schema: ValidationSchema<U>): ArraySchema<U>
  min(length: number): ArraySchema<T>
  max(length: number): ArraySchema<T>
  length(length: number): ArraySchema<T>
  nonempty(): ArraySchema<T>
}

export interface UnionSchema<T = unknown> extends ValidationSchema<T> {
  or<U>(schema: ValidationSchema<U>): UnionSchema<T | U>
}

export interface OptionalSchema<T = unknown> extends ValidationSchema<T | undefined> {}
/**
 * A plugin's host fenced write: the lease the write must still hold at COMMIT. `lock` names the calling
 * plugin's ALLOW-LISTED lease table (multitable/plugin-write-fence.ts); the host never takes a table or a
 * column from the plugin beyond that identifier.
 */
export interface PluginRecordWriteFence {
  lock: string
  scopeKey: string
  leaseId: string
  fencingEpoch: number
  generationToken: string
}
