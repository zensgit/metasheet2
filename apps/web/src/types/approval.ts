export const APPROVAL_PRODUCT_PERMISSIONS = [
  'approvals:read',
  'approvals:write',
  'approvals:act',
  'approval-templates:manage',
] as const

export type ApprovalProductPermission = typeof APPROVAL_PRODUCT_PERMISSIONS[number]

// Sentinel role id for a starter preset's "configure before publish" placeholder static_role. The
// backend FAIL-FASTS at publish on this exact value (assertNoUnconfiguredPlaceholderRoles), so an
// untouched preset cannot be published. MUST byte-match backend ApprovalProductService.ts
// `APPROVAL_ROLE_CONFIGURE_SENTINEL` (the match is locked end-to-end by the preset publish test).
export const APPROVAL_ROLE_CONFIGURE_SENTINEL = '__APPROVAL_ROLE_PLACEHOLDER__'

// Lock-3 R-1 (FE mirror site 2 of 3): `handler` (办理节点) — mirrors backend
// packages/core-backend/src/types/approval-product.ts. Keep in sync with that union and the runtime
// `APPROVAL_NODE_TYPES` admission set.
export type ApprovalNodeType = 'start' | 'approval' | 'cc' | 'condition' | 'parallel' | 'end' | 'handler'
export type ApprovalAssigneeType = 'user' | 'role'
/**
 * Lock-1 §K1 / OD-L1-7(a) (RATIFIED) — the cc node's OWN target vocabulary. Byte-mirrors backend
 * `ApprovalCcTargetType` (packages/core-backend/src/types/approval-product.ts): the two legacy kinds
 * plus `'group'` (用户组). A SEPARATE alias from `ApprovalAssigneeType`, which also types the legacy
 * approver `assigneeType` — OD-L1-7 widens the cc half only ("cc is a second contract, not a rider").
 */
export type ApprovalCcTargetType = 'user' | 'role' | 'group'
export type ApprovalAssigneeSourceKind = 'static_user' | 'static_role' | 'requester' | 'form_field_user' | 'direct_manager' | 'dept_head' | 'continuous_managers' | 'manager_at_level' | 'requester_choice' | 'continuous_dept_heads' | 'dept_head_at_level' | 'prior_node_approver' | 'user_group' | 'form_field_user_manager' | 'form_field_user_dept_head'
// P1-C + Lock-1 K6: threshold (N-of-M / 门槛会签) and sequential (依次审批) are the fourth and
// fifth shipped engine modes. This union byte-mirrors backend
// packages/core-backend/src/types/approval-product.ts `ApprovalMode`. Both are linear-only in v1:
// the backend rejects either mode inside a parallel region; `collectParallelRegionNodeKeys` in
// templateAuthoring.ts mirrors that exact region definition for authoring feedback.
export type ApprovalMode = 'single' | 'all' | 'any' | 'threshold' | 'sequential'
export type ParallelJoinMode = 'all' | 'any'
// Fix-round P1-1 (gate P3A-F4B-20260819): widened to add 'designated', byte-mirroring backend
// packages/core-backend/src/types/approval-product.ts `EmptyAssigneePolicy`
// (docs/development/approval-lock4-flow-policies-20260817.md §3 F4-B). See `EmptyAssigneeFallback`
// below for the ONE new carrier key `'designated'` targets.
export type EmptyAssigneePolicy = 'error' | 'auto-approve' | 'designated'
/**
 * Lock-4 §1 F4-A (OD-L4-1(a) / OD-L4-2(a), RATIFIED) — node-level 审批类型 on `type:'approval'`.
 * Byte-mirrors backend packages/core-backend/src/types/approval-product.ts `ApprovalType` and its
 * runtime admission set `APPROVAL_TYPES` (ApprovalProductService.ts). Absent ≡ `'manual'` ≡ today's
 * behavior. `'auto_reject'` is deliberately NOT a member: OD-L4-2(a) "auto_approve only, auto_reject
 * deferred … the 审批类型 radio ships 人工/自动通过 only — no inert third option". The ONE FE tuple —
 * the type, the authoring radios and every read-only value door derive from it.
 */
export const APPROVAL_TYPE_VALUES = ['manual', 'auto_approve'] as const
export type ApprovalType = (typeof APPROVAL_TYPE_VALUES)[number]
/**
 * Lock-4 §3 F4-B — byte-mirrors backend `EmptyAssigneeFallback`. The ONLY carrier for
 * `emptyAssigneePolicy: 'designated'` targets (one key, not two). Filled through typed pickers
 * only (D0 §10.2): W1-1a ships them in BOTH editors (linear step editor + canvas node config
 * editor), reusing the existing directory user/role pickers. Authoring prunes empty arrays and
 * drops the key when both are empty (the backend `normalizeEmptyAssigneeFallback` normalizes the
 * same way), and the key rides ONLY with `emptyAssigneePolicy: 'designated'` (gate X-2: the
 * template stays EDITABLE, not merely round-trip-safe).
 */
export interface EmptyAssigneeFallback {
  userIds?: string[]
  roleIds?: string[]
}

// P1-C: byte-mirrors backend packages/core-backend/src/types/approval-product.ts `NodeTimeoutEffect`
// — the FULL declared enum, so a persisted/loaded graph round-trips any value without narrowing. Only
// a SUBSET is actually wired end-to-end (`NODE_TIMEOUT_SUPPORTED_EFFECTS` below) — `auto_approve` /
// `auto_reject` are reserved (ApprovalProductService.ts `NODE_TIMEOUT_SUPPORTED_EFFECTS`,
// `APPROVAL_NODE_TIMEOUT_EFFECT_UNSUPPORTED` at publish) and must NOT be offered by any picker.
export type NodeTimeoutEffect = 'remind' | 'transfer' | 'jump' | 'auto_approve' | 'auto_reject'

// P1-C: the effects `ApprovalSlaScheduler.fireNodeTimeouts` actually acts on AND publish accepts
// (ApprovalProductService.ts `NODE_TIMEOUT_SUPPORTED_EFFECTS`). The ONLY set any authoring picker may
// offer — do not widen without a corresponding backend scheduler + publish-validator change.
export const NODE_TIMEOUT_SUPPORTED_EFFECTS = ['remind', 'transfer', 'jump'] as const
export type SupportedNodeTimeoutEffect = typeof NODE_TIMEOUT_SUPPORTED_EFFECTS[number]

// P1-C: byte-mirrors backend `NODE_TIMEOUT_MAX_AFTER_MINUTES` (ApprovalProductService.ts :550) — the
// inclusive upper bound `validateNodeTimeoutConfigs` enforces on `timeout.afterMinutes`.
export const NODE_TIMEOUT_MAX_AFTER_MINUTES = 100000

/**
 * P1-C: byte-mirrors the SHAPE backend `normalizeNodeTimeout` re-emits (ApprovalProductService.ts
 * :1468-1493) — the exact carrier a save round-trips. `unit` is OMITTED for the 'wall_clock' default
 * (normalize only ever emits `unit: 'business'`, never `unit: 'wall_clock'` — a byte-identical
 * round-trip must mirror that omission, not merely accept both). `transferToUserId`/`jumpToNodeKey`
 * are per-effect target fields (`validateNodeTimeoutConfigs` §T1-1 slice-2): required+exclusive to
 * their matching effect, never present together, never present on 'remind'.
 */
export interface NodeTimeoutConfig {
  afterMinutes: number
  effect: NodeTimeoutEffect
  transferToUserId?: string
  jumpToNodeKey?: string
  unit?: 'business'
}

// Lock-3 §1.5 / OD-L3-6(a) — the RATIFIED handler assignee-source registry. Byte-mirrors backend
// HANDLER_ASSIGNEE_SOURCE_KINDS. The inspector renders ONLY these source kinds for a handler node
// (M4 per-node-type fail-closed registry); `continuous_managers` (OD-L3-6(a)), `prior_node_approver`
// (K3) and `continuous_dept_heads` (K4) are absent — §1.5 names the latter two "do NOT". G-13 pins
// this exact set (apps/web/tests/approval-handler-node-authoring.spec.ts).
export const HANDLER_ASSIGNEE_SOURCE_KINDS = [
  'static_user',
  'static_role',
  'requester',
  'form_field_user',
  'direct_manager',
  'dept_head',
  'manager_at_level',
  // Lock-2 §2.4 (RATIFIED 2026-08-17): the two contact-derived rows are ratified for node types
  // `approval` AND `handler` (corpus C-6; Lock-2 resolves the between-locks gap Lock-3 §1.5 left —
  // its forward-row sentence names only 表单内部门 while its roster lists 表单内联系人). Grew the
  // exact set 7→9 in the SAME slice as the kinds, with the G-13 exact-set tests updated together.
  'form_field_user_manager',
  'form_field_user_dept_head',
  // Lock-3 §1.5 forward rows (RATIFIED; W1-1d, 2026-10-10), quoted: "Forward rows, conditional on
  // Lock-1 landing: `user_group` (K1), `requester_choice` (K2) and `dept_head_at_level` (K5-b)
  // ADMIT". 9→12, strictly these three. The canvas sub-forms are keyed by KIND inside the shared
  // approval/handler section (ApprovalGraphNodeConfigEditor.vue), so no new form is needed; the
  // submit page's requester_choice chooser (ApprovalNewView.vue) reads handler nodes too.
  'user_group',
  'requester_choice',
  'dept_head_at_level',
] as const
export type HandlerAssigneeSourceKind = typeof HANDLER_ASSIGNEE_SOURCE_KINDS[number]
// Lock-3 §1.1 — handler aggregation mode. `'all'` 会签 / `'any'` 或签; absent ≡ 'all'.
export type HandlerMode = 'all' | 'any'

export type ApprovalActionType =
  | 'approve'
  | 'reject'
  | 'transfer'
  | 'revoke'
  | 'comment'
  | 'return'
  | 'add_sign'
  | 'reduce_sign'
  // Lock-3 §2.1 — handler-node submit verb.
  | 'handle'
export type ApprovalStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'revoked' | 'cancelled'
export type ApprovalTemplateStatus = 'draft' | 'published' | 'archived'
export type ApprovalTemplateVisibilityType = 'all' | 'dept' | 'role' | 'user'
export type FormFieldVisibilityOperator = 'eq' | 'neq' | 'in' | 'isEmpty' | 'notEmpty'
export type FormFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'date'
  | 'datetime'
  | 'select'
  | 'multi-select'
  | 'user'
  | 'department'
  | 'attachment'
  | 'detail'
  /** FWB-0 Layer 2: single linked multitable record (server-pinned baseId/sheetId in props). */
  | 'record-link'
  /**
   * Lock-8 L8-B (approval-lock8-field-vocabulary-20260817.md §1.2, OD-L8-4/OD-L8-5/OD-L8-8): a
   * start+end date pair. Value is `{ start: string; end: string }`; props carry a REQUIRED
   * `dateType` granularity (no absent-default) plus `startLabel`/`endLabel` and an optional
   * `durationLabel`. Excluded from detail columns (OD-L8-4) and never selectable as a whole-value
   * visibility/condition dependency (OD-L8-5) — only its `${fieldId}.start`/`${fieldId}.end`
   * endpoints are.
   */
  | 'date_range'
  /**
   * Lock-8 L8-A (approval-lock8-field-vocabulary-20260817.md §1.1, OD-L8-2/OD-L8-3): a
   * DISPLAY-ONLY field (说明) — renders authored `props.text` to the requester/approver. No
   * submitted value: `required`/`defaultValue`/`options`/`placeholder` are all refused at
   * publish (A-1), the field never enters `formSnapshot` or FWB source candidates, is excluded
   * from detail columns (MS-4/MS-5), and is never a whole-value visibility/condition dependency
   * (MS-8/MS-9/MS-10) — it has no value to compare. `label` stays authoring-list-only (BE
   * requires a non-blank label for every field, `:786`); the rendered body is `props.text`.
   */
  | 'explanation'

export interface ApprovalNode {
  key: string
  type: ApprovalNodeType
  name?: string
  config:
    | ApprovalNodeConfig
    | ConditionNodeConfig
    | CcNodeConfig
    | ParallelNodeConfig
    | HandlerNodeConfig
    | Record<string, never>
}

// Lock-3 §1.1 — handler / 办理节点 config (mirrors backend HandlerNodeConfig). `assigneeSources` is the
// ONLY assignee carrier; NO empty/fallback key exists (§1.2). `fieldPermissions` ENFORCEMENT is Lock-7.
export interface HandlerNodeConfig {
  assigneeSources: ApprovalAssigneeSource[]
  handlerMode?: HandlerMode
  /** Each handler submits their own answers. Omitted for the existing shared result set. */
  handlerWorkMode?: 'independent'
  opinionRequired?: boolean
  fieldPermissions?: NodeFieldPermission[]
  // Lock-5 §1.6 L5-F / OD-L5-11(a) — a handler admits `allowTransfer` + `commentRequired` only.
  nodeOperationPolicy?: Pick<NodeOperationPolicy, 'allowTransfer' | 'commentRequired'>
}

// Byte-mirrors backend packages/core-backend/src/types/approval-product.ts NodeFieldAccess (P1-C
// node-level field permissions, widened by Lock-7B docs/development/approval-lock7b-required-at-node-
// 20260820.md OD-L7B-1). `editable` (the absent default) === current behavior. `hidden` and `readonly`
// are BOTH enforced server-side (Lock-7 P4-B): `hidden` redacts the read echo + refuses a write;
// `readonly` refuses a write at that node. `required` is `editable` PLUS a submit-time obligation
// (Lock-7B): writable, enforced at handler submit — NOT more restrictive than `editable` for read/mask
// purposes. The canvas authoring editor offers `required` on handler nodes only (OD-L7B-7); the linear
// editor (approval steps) never offers it. All four round-trip.
//
// MECHANISM FIX v5 (census C-5 conversion, symmetric with the backend's C-1/C-2 collapse in
// approval-product.ts): `NodeFieldAccess` and `NODE_FIELD_ACCESS_VALUES` used to be two independent
// hand-written literal lists on this side too. Both are now derived from the ONE tuple below, so the
// "byte-mirrors backend" claim above stays meaningful on a SINGLE source per side, not two per side.
const NODE_FIELD_ACCESS_MEMBERS = ['editable', 'readonly', 'hidden', 'required'] as const
export type NodeFieldAccess = (typeof NODE_FIELD_ACCESS_MEMBERS)[number]
// The ONE canonical FE enumeration of `NodeFieldAccess` members (mirrors backend
// `NODE_FIELD_ACCESS_VALUES`, packages/core-backend/src/types/approval-product.ts). Authoring
// surfaces that need to render the option set should import THIS array rather than hand-writing the
// four literals a second time (see `ApprovalGraphNodeConfigEditor.vue`'s field-access `<el-select>`).
// DERIVED from `NODE_FIELD_ACCESS_MEMBERS` above (MECHANISM FIX v5), not an independent literal.
export const NODE_FIELD_ACCESS_VALUES: readonly NodeFieldAccess[] = NODE_FIELD_ACCESS_MEMBERS
export interface NodeFieldPermission {
  fieldId: string
  access: NodeFieldAccess
}

export interface ApprovalNodeConfig {
  assigneeType?: ApprovalAssigneeType
  assigneeIds?: string[]
  assigneeSources?: ApprovalAssigneeSource[]
  approvalMode?: ApprovalMode
  // P1-C (T2-4 N-of-M / 门槛会签): the number of DISTINCT approver identities required. Present
  // ONLY when `approvalMode === 'threshold'` — backend `normalizeApprovalGraph` assigns it exclusively
  // inside that branch (ApprovalProductService.ts :2281-2305) and never emits it otherwise, so a
  // node carrying it under a different mode is a backend-drop shape, never a valid persisted state.
  approvalThreshold?: number
  // Lock-4 §1 F4-A — 审批类型. Absent ≡ 'manual'. An `'auto_approve'` node skips assignee
  // resolution entirely, so it is the ONE approval-node shape that may legally carry no
  // `assigneeSources`/`assigneeIds` at all (backend `normalizeApprovalGraph` carve-out).
  approvalType?: ApprovalType
  emptyAssigneePolicy?: EmptyAssigneePolicy
  // Lock-4 §3 F4-B — ONLY meaningful when emptyAssigneePolicy === 'designated'; absent under any
  // other policy value (byte-mirrors backend types/approval-product.ts's own comment).
  emptyAssigneeFallback?: EmptyAssigneeFallback
  autoApprovalPolicy?: AutoApprovalPolicy
  // Node-level field permissions. Default-absent === editable === current behavior. `hidden`/
  // `readonly` are enforced server-side (Lock-7 P4-B); `required` is `editable` plus a submit-time
  // obligation, enforced at handler submit (Lock-7B).
  fieldPermissions?: NodeFieldPermission[]
  // P1-C (T1-1): node-level SLA timeout. Byte-mirrors what backend `normalizeNodeTimeout` re-emits;
  // see `NodeTimeoutConfig`. Never present on a `handler` node config (§1.2 forbidden-key list,
  // ApprovalProductService.ts :2449) — timeout is `approval`-node-only.
  timeout?: NodeTimeoutConfig
  // Lock-5 §1.1 L5-A (OD-L5-1(a)) — per-node 操作权限. Byte-mirrors the backend
  // `NodeOperationPolicy`. Absent ≡ today's behavior for every field.
  nodeOperationPolicy?: NodeOperationPolicy
}

/**
 * Lock-5 §1.1 L5-A — byte-mirrors backend
 * `packages/core-backend/src/types/approval-product.ts` `NodeOperationPolicy`.
 *
 * A key may render a control only once its server enforcement has landed (master M7/M8, Lock-5
 * gate E-2). The four boolean switches are enforced at the §2.1 dispatch choke (409
 * `APPROVAL_NODE_OPERATION_DISABLED`); `commentRequired` is enforced at the approve / reject
 * decision (§1.3: node value first, instance snapshot as fallback; a bare reject is refused unless
 * the node says `'never'`, a bare approve is refused when it says `'always'`) and renders as ONE
 * three-way select on approval nodes. `returnReviewMode` (OD-L5-6(a) ships `'resume_forward'`
 * only; §1.2: "no `returnReviewMode` control renders") stays carried for round-trip preservation
 * and publish-time validation ONLY — do not add a control for it here.
 */
export interface NodeOperationPolicy {
  allowTransfer?: boolean
  allowAddSign?: boolean
  allowReduceSign?: boolean
  allowReturn?: boolean
  returnReviewMode?: 'resume_forward' | 'jump_back_to_current'
  commentRequired?: 'never' | 'reject_only' | 'always'
}

/** The `NodeOperationPolicy` keys whose enforcement has landed and which therefore render. */
export const RENDERED_NODE_OPERATION_POLICY_KEYS = [
  'allowTransfer',
  'allowAddSign',
  'allowReduceSign',
  'allowReturn',
  'commentRequired',
] as const
export type RenderedNodeOperationPolicyKey = typeof RENDERED_NODE_OPERATION_POLICY_KEYS[number]
/** The rendered keys that are boolean switches (one 操作权限 checkbox each). `commentRequired` is
 *  three-valued and renders as its own select, so it is excluded here. */
export type RenderedNodeOperationPolicySwitchKey = Exclude<RenderedNodeOperationPolicyKey, 'commentRequired'>

/** Lock-5 §1.3 — the three `commentRequired` values, in strictness order (never < reject_only <
 *  always). Byte-mirrors the backend's publish-time enum. */
export const NODE_COMMENT_REQUIRED_VALUES = ['never', 'reject_only', 'always'] as const
export type NodeCommentRequired = typeof NODE_COMMENT_REQUIRED_VALUES[number]

/**
 * Lock-5 §2.3 / gate A-2 — the ACTOR-SCOPED effective policy the SERVER resolved for this viewer at
 * their claimed seat(s), shipped on the DETAIL read only. Byte-mirrors the backend
 * `EffectiveNodeOperations`.
 *
 * Every field is a DECIDED value. The client renders it and MUST NOT re-derive: §2.3 requires the
 * FE mirror to come from the SAME config the server enforces, with no second predicate. Absent
 * (a seatless viewer, a bridged instance with no graph) ⇒ no member-action gating to apply.
 */
export interface EffectiveNodeOperations {
  allowTransfer: boolean
  allowAddSign: boolean
  allowReduceSign: boolean
  allowReturn: boolean
  commentRequired: 'never' | 'reject_only' | 'always'
}

// Byte-mirrors backend packages/core-backend/src/types/approval-product.ts `AutoApprovalPolicy`.
// The node-level authoring UI owns `mergeWithRequester` + `samePersonPolicy` TOGETHER through the
// four-value 审批人与发起人相同时 control (W1-1a, Lock-4 §2 F4-C); `mergeAdjacentApprover` /
// `dedupeHistoricalApprover` / `actorMode` are carried for round-trip preservation (no silent
// flatten) — the template-level dedup tier owns the two booleans on `policy.autoApproval` only.
export interface AutoApprovalPolicy {
  mergeWithRequester?: boolean
  mergeAdjacentApprover?: boolean
  dedupeHistoricalApprover?: boolean
  actorMode?: AutoApprovalActorMode
  /**
   * Lock-4 §2 F4-C (OD-L4-4(a)) — 审批人=提交人, a NODE-level enum INSIDE this object. Absent ≡
   * `'self_approve'` ≡ today's behavior when `mergeWithRequester` is off (lock text). The shipped
   * `mergeWithRequester:true` IS `'auto_skip'` and "stays the persisted carrier for that value"
   * (the backend `normalizeAutoApprovalPolicy` synthesizes `mergeWithRequester:true` whenever
   * `'auto_skip'` is normalized). NOTE (code, not lock): an EXPLICIT `'self_approve'` still creates
   * a node-level policy object, which overrides any template-level `policy.autoApproval` at that
   * node (the shipped whole-object precedence) — so explicit and absent are NOT interchangeable in
   * the editor; see `samePersonControlState` (approvalNodeEdit.ts).
   */
  samePersonPolicy?: SamePersonPolicy
}

// Lock-4 §2 F4-C — byte-mirrors backend `SamePersonPolicy` / `SAME_PERSON_POLICIES`
// (ApprovalProductService.ts). The FULL ratified set; all four are server-enforced on main
// (tests/unit/approval-lock4-f4c-same-person.test.ts + the approval-realdb-lock4-p3a lane), which is
// what admits rendering them (Lock-4 §2.1). A persisted value OUTSIDE this list must stay read-only
// (gate X-3), never be flattened to a default.
export const SAME_PERSON_POLICIES = ['self_approve', 'auto_skip', 'transfer_direct_manager', 'transfer_dept_head'] as const
export type SamePersonPolicy = typeof SAME_PERSON_POLICIES[number]

export type AutoApprovalActorMode = 'system' | 'original_approver'

export type ApprovalAssigneeSource =
  | { kind: 'static_user'; userIds: string[] }
  | { kind: 'static_role'; roleIds: string[] }
  | { kind: 'requester' }
  | { kind: 'form_field_user'; fieldId: string }
  | { kind: 'direct_manager' }
  | { kind: 'dept_head' }
  | { kind: 'continuous_managers'; levels: number }
  | { kind: 'manager_at_level'; level: number }
  /**
   * Lock-1 §K2 — 提交人自选. Byte-mirrors the backend union member: the requester picks the
   * approver(s) at SUBMIT time (chooser in ApprovalNewView); choices travel in the create
   * payload keyed by node key, are scope-validated server-side, and freeze at create.
   */
  | {
      kind: 'requester_choice'
      mode: 'single' | 'multi'
      scope:
        | { type: 'company' }
        | { type: 'members'; userIds: string[] }
        | { type: 'role'; roleIds: string[] }
    }
  /**
   * Lock-1 §K4 — 连续多级部门负责人. Byte-mirrors the backend union member: levels 1..`levels`
   * (level 1 = the requester's own department head), resolved from the baked `deptHeadChainIds`
   * snapshot — a DIFFERENT pointer from `continuous_managers` (leader_in_dept vs the department
   * parent tree). No authoring shape beyond `levels`; the picker is a plain level-count input,
   * same as `continuous_managers`.
   */
  | { kind: 'continuous_dept_heads'; levels: number }
  /**
   * Lock-1 §K5-b — 指定层级部门负责人. Byte-mirrors the backend union member: `deptHeadChainIds[level-1]`,
   * positionally identical to `manager_at_level` but over the K4 department-head chain instead of
   * `managerChainIds`. Level 1 = the requester's own department head. No authoring shape beyond
   * `level`; the picker is the SAME plain level input as `manager_at_level` (single level, not a
   * level count).
   */
  | { kind: 'dept_head_at_level'; level: number }
  /**
   * Lock-1 §K3 — 节点审批人 (prior-node approver). Byte-mirrors the backend union member:
   * `nodeKey` references an `approval` node strictly upstream on EVERY runtime-reachable path
   * (a publish-time dominance check — dangling / downstream / self / branch-only references fail
   * publish). Resolution happens at dispatch from the INSTANCE's own audit rows (the referenced
   * node's actual deciders, latest round, system sentinels dropped) — never a directory read.
   * The authoring picker is a TYPED node select restricted to the legal upstream set
   * (`legalPriorApproverNodeKeys`), never a free-text key input.
   */
  | { kind: 'prior_node_approver'; nodeKey: string }
  /**
   * Lock-1 §K1 — 用户组 (user group). Byte-mirrors the backend union member: `groupIds` is a
   * non-empty array of `platform_member_groups` ids, EAGER_EXPANSION-frozen into the requester
   * snapshot at create (membership changes after create do NOT reach an in-flight instance). The
   * authoring picker is a TYPED multi-select restricted to groups bound to the template's org
   * (`/api/approval-templates/directory/member-groups?orgId=`) — never a free-text/raw-id input; a
   * group outside the binding fails publish (values-free 400), never at dispatch. Cc-as-recipient
   * (OD-L1-7) is a SEPARATE contract/registry row, not part of this shape — it landed as
   * `CcNodeConfig.targetType: 'group'` (the "`user_group` (cc)" registry row), sharing only the
   * bound-group picker and the backend's snapshot map + publish gate.
   */
  | { kind: 'user_group'; groupIds: string[] }
  /**
   * Lock-2 §L2-C — 表单内联系人上级 (C-3 联系人上级). Byte-mirrors the backend union member: the
   * person chosen in the referenced TOP-LEVEL `user` field is the ANCHOR, and the source resolves
   * that person's manager at chain position `level` (level 1 = the anchor's own direct manager)
   * via the `leader_in_dept` LEADER pointer, resolved AND FROZEN at create (submit IS create) into
   * the instance snapshot — never re-read at dispatch. Publish pins: the field must exist
   * top-level, be `type: 'user'`, `required: true`, carry NO `visibilityRule`, and not declare
   * `selection: 'multi'`. Authoring shape = field picker + a single level input (upward only in
   * v1; downward stays blocked on Lock-1 OD-L1-6).
   */
  | { kind: 'form_field_user_manager'; fieldId: string; level: number }
  /**
   * Lock-2 §L2-C — 表单内联系人部门负责人 (C-3 联系人部门负责人). Same anchor and freeze semantics
   * as `form_field_user_manager` above, but a DIFFERENT pointer: the chosen contact's PRIMARY
   * department, then the department PARENT tree reading `dept_manager_userid_list` per level
   * (K4's walker re-anchored; the ratified continue-past-empty-level posture binds it — the chain
   * is DENSE, so `level` addresses the level-th *resolved* head walking up). Same publish pins,
   * same field-picker + level-input authoring shape.
   */
  | { kind: 'form_field_user_dept_head'; fieldId: string; level: number }

export type RequesterChoiceAssigneeSource = Extract<ApprovalAssigneeSource, { kind: 'requester_choice' }>

export interface ConditionNodeConfig {
  branches: ConditionBranch[]
  defaultEdgeKey?: string
}

export interface ConditionBranch {
  edgeKey: string
  rules: ConditionRule[]
  conjunction?: 'and' | 'or'
  formula?: ConditionFormulaPredicate
}

export interface ConditionFormulaPredicate {
  expression: string
}

export interface ConditionRule {
  fieldId: string
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'isEmpty'
  value?: unknown
}

export interface CcNodeConfig {
  /**
   * Lock-1 OD-L1-7(a): `'group'` names bound member-group ids in `targetIds` (picked from the same
   * org-scoped bound-group list the approver `user_group` picker uses). The template keeps the
   * group reference; the backend executor expands it per member at dispatch, so persisted cc
   * records stay user/role. An off-enum persisted value is carried VERBATIM by the editor (G-16 —
   * never coerced) and flagged by `validateCcEdits`; the backend remains the sole arbiter.
   */
  targetType: ApprovalCcTargetType
  targetIds: string[]
}

export interface ParallelNodeConfig {
  branches: string[]
  joinMode: ParallelJoinMode
  joinNodeKey: string
}

export interface ApprovalEdge {
  key: string
  source: string
  target: string
}

export interface ApprovalGraph {
  nodes: ApprovalNode[]
  edges: ApprovalEdge[]
}

export type HandlerDedup = 'none' | 'adjacent' | 'historical'

export interface RuntimePolicy {
  allowRevoke: boolean
  revokeBeforeNodeKeys?: string[]
  /** Handler-node deduplication is independent of approval-node autoApproval. Absent means none. */
  handlerDedup?: HandlerDedup
  /**
   * L6-P1 carrier fix landed this as an opaque pass-through (`unknown`) — the authoring editor did
   * not yet render a template-level control. P3-B / Lock-6 L6-A (docs/development/approval-lock6-
   * requester-global-policy-20260817.md §1) is that slice: the template-level dedup tier projects
   * onto the SAME `AutoApprovalPolicy` shape node-level `autoApprovalPolicy` already uses (byte-
   * mirrors backend `RuntimePolicy.autoApproval?: AutoApprovalPolicy`), so it is typed here rather
   * than left opaque. Any FIELD this editor does not author (e.g. a future `actorMode`) still
   * survives round-trip verbatim — `buildTemplateAutoApprovalPolicy` (templateAuthoring.ts) merges
   * onto the hydrated object rather than reconstructing it from scratch.
   */
  autoApproval?: AutoApprovalPolicy
}

export interface RuntimeGraph extends ApprovalGraph {
  policy: RuntimePolicy
}

export interface FormOption {
  label: string
  value: string
}

export interface FormFieldVisibilityRule {
  fieldId: string
  operator: FormFieldVisibilityOperator
  value?: unknown
  values?: unknown[]
}

export interface FormField {
  /** Authoring hint only; required and node permissions still control runtime validation. */
  simpleWorkflowStage?: 'request' | 'handling'
  id: string
  type: FormFieldType
  label: string
  required?: boolean
  placeholder?: string
  defaultValue?: unknown
  options?: FormOption[]
  props?: Record<string, unknown>
  visibilityRule?: FormFieldVisibilityRule
  // detail / sub-form (明细/子表单) — present only when type === 'detail'. `columns` is the
  // ordered row schema of LEAF sub-fields (no nested `detail`); a `detail` value is an array
  // of row objects keyed by sub-field id.
  columns?: FormField[]
  minRows?: number
  maxRows?: number
}

export interface AmountConsistencyMapping {
  totalFieldId: string
  detailFieldId: string
  amountColumnId: string
}

export interface FormSchema {
  fields: FormField[]
  // Server-side amount total-check (design-lock #3161): when present, the backend rejects a create
  // whose top-level total ≠ the sum of the detail-row amounts. Authored here / preserved by the backend
  // assertFormSchema; the FE just carries it verbatim (the backend is the sole arbiter).
  amountConsistencyCheck?: AmountConsistencyMapping
}

export interface ApprovalRequesterSnapshot {
  id?: string
  name?: string
  department?: string
  title?: string
  [key: string]: unknown
}

export interface ApprovalSubjectSnapshot {
  [key: string]: unknown
}

export interface ApprovalPolicySnapshot {
  rejectCommentRequired?: boolean
  sourceOfTruth?: string
  [key: string]: unknown
}

export interface ApprovalAssignmentDTO {
  id: string
  type: string
  assigneeId: string
  sourceStep: number
  nodeKey?: string | null
  isActive: boolean
  metadata: Record<string, unknown>
}

export interface BatchPostProgress {
  nodeKey: string
  userId: string
  label: string
  submittedAt: string | null
}
export interface BatchPost {
  sheetId: string
  postLabel?: string
  postProgress: BatchPostProgress[]
}

export interface UnifiedApprovalDTO {
  id: string
  batchPost?: BatchPost
  stockPreparationHandoffId?: string
  multitableBatchGroupId?: string
  stockPreparationFlowId?: string
  /** Stored request association on attendance approval detail reads. */
  attendanceRequestId?: string | null
  sourceSystem: string
  externalApprovalId: string | null
  workflowKey: string | null
  businessKey: string | null
  title: string | null
  status: string
  requester: ApprovalRequesterSnapshot | null
  subject: ApprovalSubjectSnapshot | null
  policy: ApprovalPolicySnapshot | null
  currentStep: number | null
  totalSteps: number | null
  templateId?: string | null
  templateVersionId?: string | null
  publishedDefinitionId?: string | null
  requestNo?: string | null
  formSnapshot?: Record<string, unknown> | null
  // Frozen form schema from the instance's pinned template version (detail `columns` included),
  // so the detail view renders rows from the FROZEN schema, not the live template.
  formSchema?: FormSchema | null
  /** Whether the current handler node requires a completion comment. */
  handlerOpinionRequired?: boolean
  /** Separate submissions for each handler, with the original form left intact. */
  handlerWorkMode?: 'independent'
  independentHandlerResults?: Array<{
    nodeKey: string
    entryEpoch: number
    actorId: string
    actorName: string
    values: Record<string, unknown>
  }>
  /** Version read for the current handler, sent back with a completion request. */
  version?: number
  /** Field access for the viewer's active seats. An empty map uses the editable field default. */
  fieldAccess?: Record<string, NodeFieldAccess>
  currentNodeKey?: string | null
  /**
   * Lock-3 §2.2 — the current node's TYPE (mirrors backend). The member 待办 center reads this to
   * show the handler action instead of approve/reject on a 办理 task.
   * Absent ≡ not-a-handler (safe default keeps ordinary tasks actionable).
   */
  currentNodeType?: ApprovalNodeType | null
  /**
   * Parallel gateway (并行分支) — surfaced only when the instance is inside
   * a parallel region (length ≥ 2). Absent on linear state.
   */
  currentNodeKeys?: string[] | null
  /**
   * 退回 (return) targets the server's return gate would accept RIGHT NOW, in trail order
   * (start → cursor), computed server-side from the instance's FROZEN runtime graph with every
   * viewer-independent check the action endpoint applies to a `return` (cancel-round instance kind,
   * handler cursor, the cursor node's `nodeOperationPolicy.allowReturn === false`, parallel region,
   * target on the walker's trail before the cursor); the per-viewer seat checks are NOT folded in
   * (`nodeOperations.allowReturn` / `canDecideCurrentNode` answer those, and the button still
   * requires both). `[]` = nothing is legal (hide 退回). `undefined` /
   * `null` = not computed (an older server, a non-pending instance, a bridged / legacy instance
   * with no frozen graph, or a graph the server could not walk) — fall back to the client-side
   * candidate logic, never read absence as empty. Carried by the detail read and by every action
   * response; never by list rows. Presentation only: the gate's own 409s remain the authority.
   */
  returnableNodeKeys?: string[] | null
  /** Lock-5 §2.3 / A-2 — server-resolved effective operations for THIS viewer. Detail read only. */
  nodeOperations?: EffectiveNodeOperations | null
  /**
   * Would the server's decision endpoint let THIS viewer decide the node the instance is currently
   * stopped on? Resolved server-side by the dispatch door's OWN seat predicate — so it covers role
   * seats and delegated seats, which the client-side `isMyTurn` mirror does not.
   *
   * `undefined` means the backend does not compute it (an older server). Read it as
   * `!== false`, never as a truthiness test: absence must fall back to the pre-existing behaviour,
   * not deny.
   */
  canDecideCurrentNode?: boolean
  /**
   * May THIS viewer stage process evidence (过程附件) on this instance's 评论 action right now?
   * Resolved server-side: the decision door's own seat answer (user, role and delegated seats, and
   * the pending branch frontier of a parallel region), restricted to instances whose decisions go
   * through the seat-gated door — so it is `false` on a legacy / `plm:` instance even where
   * `canDecideCurrentNode` is `true`, because nothing binds process evidence there.
   *
   * It does not read the attachments flag; the view conjoins `approvalAttachments` itself. Read it
   * as `=== true`: `undefined` (an older server) means no uploader, unlike `canDecideCurrentNode`
   * above — hiding an optional uploader is the safe side, and the server's seat checks stay the
   * authority either way.
   */
  canAttachProcessEvidence?: boolean
  /**
   * Cancel round (`workflowKey === 'approval.cancel-round'`) only — mirrors the backend DTO field.
   * The bounded close-reason token of a round the SYSTEM closed (`round_expired` or
   * `business_blocked:<code>`), whitelist-projected by the DETAIL read (`getApproval`) only; list rows
   * never carry it. On a detail DTO its absence means 「not a system closure」; on a list row it means
   * nothing — see approvals/useCancelRoundCloseReasons.ts.
   */
  cancelRoundCloseReason?: string
  assignments: ApprovalAssignmentDTO[]
  /**
   * B3-02 (行级未读): per-viewer read state, populated ONLY on the 待我处理 (pending) tab — `true`
   * once the actor has opened this row, `false` when they have not. `undefined` on every other
   * tab; callers must treat that as "no dot", never guess a value.
   */
  isRead?: boolean
  /**
   * 抄送我的 unread (test report 2026-10-08): populated ONLY on the 抄送我的 (cc) tab and only while
   * the server's CC-badge switch is on — `true` when the viewer has not opened this row since the
   * newest CC targeting them. `undefined` everywhere else; callers treat that as "no dot".
   */
  ccUnread?: boolean
  /**
   * 我发起的 new outcome (test report 2026-10-08): populated ONLY on the 我发起的 (mine) tab and only
   * while the server's outcome-badge switch is on — `true` when the viewer's own request was decided
   * (approved / rejected / revoked / cancelled) by someone else and not opened since.
   * `undefined` everywhere else ("no dot").
   */
  outcomeUnseen?: boolean
  createdAt: string
  updatedAt: string
}

export interface UnifiedApprovalHistoryDTO {
  id: string
  action: string
  actorId: string | null
  actorName: string | null
  comment: string | null
  fromStatus: string | null
  toStatus: string
  occurredAt: string | null
  metadata: Record<string, unknown>
}

export interface CreateApprovalRequest {
  templateId: string
  formData: Record<string, unknown>
  /**
   * Lock-1 §K2 — submit-time approver choices, keyed by the published requester_choice
   * node's key. Required per node when the route carries a requester_choice source (the
   * server 422s values-free on a missing entry); validated + frozen server-side at create.
   */
  requesterChoices?: Record<string, string[]>
}

export interface ApprovalActionRequest {
  action: ApprovalActionType
  comment?: string
  /** Values for editable approval form fields submitted by a handler. */
  fieldWrites?: Record<string, unknown>
  /** Handler completion must apply to the version shown when its form was opened. */
  expectedVersion?: number
  targetUserId?: string
  targetNodeKey?: string
  /** P1-B add_sign — approver user IDs to pull into the current node as co-signers. */
  targetUserIds?: string[]
  /**
   * P1-B add_sign — `parallel` (default) or `before`; Lock-5 L5-B (F4-S1) adds `after` (后加签):
   * the actor's seat is consumed as an approval and the addees open a fresh round at the SAME node.
   */
  addSignMode?: 'before' | 'parallel' | 'after'
  /** Lock-5 OD-L5-5(a) — required with `after` and two or more `targetUserIds`; governs their round. */
  addSignAggregation?: 'all' | 'any'
  /** P1-B reduce_sign — assignee_id of the add-signed row to remove. */
  targetAssignmentUserId?: string
  /**
   * Lock-9 OD-L9-10(a) FE slice — staged process-attachment ids to bind at this action's commit.
   * v1 ships the `comment` rider only; the backend forwards this key by PRESENCE (never flag-gated
   * on this type), so it must be OMITTED (not sent as `[]`) when there are no staged uploads —
   * mirrors `ApprovalProductService.ts`'s own key-presence discipline for `fieldWrites` above.
   */
  attachmentIds?: string[]
}

export interface ApprovalTemplateListItemDTO {
  id: string
  key: string
  name: string
  description: string | null
  /**
   * Wave 2 WP4 slice 1 — business category label (eg 请假 / 采购). `null`
   * means the template is uncategorized. Mirrors the backend column.
   */
  category: string | null
  visibilityScope: ApprovalTemplateVisibilityScope
  /**
   * Wave 2 WP5 slice 1 — optional SLA in hours. `null` disables tracking.
   */
  slaHours: number | null
  status: ApprovalTemplateStatus
  activeVersionId: string | null
  latestVersionId: string | null
  createdAt: string
  updatedAt: string
}

/**
 * Approval form grouping — design lock v2.13 (RATIFIED 2026-09-18), §6 phase 3 (A-4) FE read
 * surface. Mirrors the backend's `ApprovalTemplateGroupRow` (`ApprovalTemplateGroupService.ts`)
 * byte-for-byte — same camelCase field set, no re-derivation on this side.
 */
export interface ApprovalTemplateGroupDTO {
  id: string
  orgId: string
  name: string
  sortOrder: number | null
  createdBy: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

/**
 * Approval form grouping lock v2.13 §3 I3 / §4 acceptance row E (phase-3 leg) — the reorder
 * endpoint's ACTUAL response shape. Mirrors the backend's `ApprovalTemplateGroupReorderResult`
 * (`ApprovalTemplateGroupReorderService.ts`) byte-for-byte: `{id, sortOrder}` only — the reorder
 * transaction never re-reads `name`/`createdBy`/`archivedAt` after its per-row `UPDATE`s, so those
 * fields are NOT part of this response. Deliberately its own type, not `ApprovalTemplateGroupDTO`
 * (which this endpoint's response was previously, incorrectly, typed as — a caller trusting the
 * wider type for any field beyond `id`/`sortOrder` would read `undefined` at runtime despite the
 * compiler believing otherwise).
 */
export interface ApprovalTemplateGroupReorderResultDTO {
  id: string
  sortOrder: number
}

export interface ApprovalTemplateDetailDTO extends ApprovalTemplateListItemDTO {
  revision?: string
  formSchema: FormSchema
  approvalGraph: ApprovalGraph
  /**
   * L6-P1 carrier fix — the active published definition's runtime policy, or `null`/absent
   * pre-publish. Optional here (unlike the backend DTO, where it's required) so existing test
   * fixtures that predate this field keep compiling; the backend always sends the key. Hydrated
   * into the draft verbatim by `draftFromTemplate` / `originalPolicy` and merged back onto the
   * publish payload by `buildPublishPolicy` — never read directly for rendering.
   */
  policy?: RuntimePolicy | null
}

export interface ApprovalTemplateVisibilityScope {
  type: ApprovalTemplateVisibilityType
  ids: string[]
}

export interface ApprovalTemplateVersionDetailDTO {
  id: string
  templateId: string
  version: number
  status: ApprovalTemplateStatus
  formSchema: FormSchema
  approvalGraph: ApprovalGraph
  runtimeGraph: RuntimeGraph | null
  publishedDefinitionId: string | null
  /** B3-09 — optional note captured at publish time; null for drafts, note-less publishes, and pre-column versions. */
  publishNote: string | null
  restoredFromVersionId: string | null
  createdAt: string
  updatedAt: string
}

/**
 * B3-09 (模板治理 — 版本历史): lightweight per-version row for the history list. Mirrors the backend
 * `ApprovalTemplateVersionSummaryDTO` — deliberately no formSchema/approvalGraph (fetched on demand
 * via getTemplateVersion when a specific version is opened).
 */
export interface ApprovalTemplateVersionSummaryDTO {
  id: string
  templateId: string
  version: number
  status: ApprovalTemplateStatus
  publishNote: string | null
  publishedDefinitionId: string | null
  restoredFromVersionId: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateApprovalTemplateRequest {
  key: string
  name: string
  description?: string | null
  category?: string | null
  visibilityScope?: ApprovalTemplateVisibilityScope
  slaHours?: number | null
  formSchema: FormSchema
  approvalGraph: ApprovalGraph
}

export interface UpdateApprovalTemplateRequest {
  expectedRevision?: string
  key?: string
  name?: string
  description?: string | null
  category?: string | null
  visibilityScope?: ApprovalTemplateVisibilityScope
  slaHours?: number | null
  formSchema?: FormSchema
  approvalGraph?: ApprovalGraph
}

export interface PublishApprovalTemplateRequest {
  expectedRevision?: string
  policy: RuntimePolicy
  /**
   * B3-09 (模板治理 — 发布说明): optional free-text note for THIS publish action. The server
   * normalizes (trim, empty→null, 2000-char cap → 400) — see backend
   * PublishApprovalTemplateRequest.note. Never required.
   */
  note?: string | null
}

export interface RestoreApprovalTemplateVersionRequest {
  expectedLatestVersionId: string
}

/**
 * B3-08 (模板治理 — 停用/启用用量指标): the archive confirm dialog's blast-radius indicator. See the
 * backend `ApprovalTemplateUsageDTO` doc comment (packages/core-backend/src/types/approval-product.ts)
 * for the exact semantics — archiving never touches these instances, the count is purely
 * informational.
 */
export interface ApprovalTemplateUsageDTO {
  templateId: string
  instanceCount: number
  activeInstanceCount: number
}
