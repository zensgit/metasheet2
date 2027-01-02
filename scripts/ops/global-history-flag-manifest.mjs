#!/usr/bin/env node
/**
 * R12-C — Global History flag manifest (SINGLE SOURCE OF TRUTH).
 *
 * Every fact in this file was read from the cited `packages/core-backend/src` line(s) on 2026-07-12,
 * not copied from `docs/development/multitable-global-history-o2-operator-flag-ladder-20260709.md`
 * (that doc is the thing being fixed — it mislabels `MULTITABLE_ENABLE_FIELD_RETYPE_REVERT` as itself
 * "4c-1 lossy retype revert" when the lossy behavior actually lives behind a SEPARATE flag,
 * `MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY`, gated on top of the base flag — see rule R1 below).
 *
 * `scripts/ops/multitable-global-history-flag-status.mjs` imports this manifest and MUST NOT
 * hand-maintain a parallel flag list. If a flag or rule here is deleted or weakened, the tests in
 * `global-history-flag-manifest.test.mjs` fail.
 *
 * ## Activation semantics (the operator footgun, R4/R12-C)
 *
 * `activationValue` is the source-accurate string the flag must equal. Normalization happens ONLY when
 * `caseInsensitive: true`; every other boolean comparison is byte-exact. Two families exist:
 *   - capture/replay/revert flags compare with `=== 'true'` (case-SENSITIVE, no trim in most call sites,
 *     except PIT_RESET/PIT_UNDELETE/SHEET_REVERT which use `.trim().toLowerCase() === 'true'`)
 *   - the retention flag compares with `=== '1'` (NOT `'true'`) — `meta-revision-retention.ts:60`
 * Setting the wrong string for a given flag is silent: the gated code path stays OFF and nothing errors.
 */

/**
 * @typedef {Object} FlagRule
 * @property {string} kind - 'requires' (dependsOn active) | 'requires-exact' (dependsOn equals its activationValue byte-for-byte) | 'conflicts' (target active)
 * @property {string} id - stable violation id reported by flag status
 * @property {string} description
 */

/**
 * @typedef {Object} FlagSpec
 * @property {string} key
 * @property {'boolean'|'numeric'|'enum'|'list'} type - 'list' = an allowlist (comma-separated by default); like 'numeric'/'enum'
 *   it is NOT a boolean, so isActivated()/isMisconfiguredTruthy() return false for it by construction and it
 *   can never participate in a dependsOn/conflicts rule (those evaluate activation).
 * @property {'json-array'|'comma-or-space-set'} [listEncoding] - count structured entries without printing their identifiers
 * @property {string} activationValue - exact string that activates a boolean flag (ignored for numeric/enum)
 * @property {boolean} [caseInsensitive] - true only for flags whose source call site lowercases+trims (e.g. PIT_RESET/PIT_UNDELETE/SHEET_REVERT)
 * @property {string[]} [activationValues] - for a reader that takes several words (trimmed, lowercased) as on
 * @property {string[]} [offValues] - for a reader that is on unless one of these words (trimmed, lowercased) is set
 * @property {{ key: string, values: string[] }} [inactiveWhen] - the reader is off whenever `key` is exactly one of `values`
 * @property {string[]} dependsOn - other flag keys that MUST also be active for this flag's gated effect to be safe/whole
 * @property {string[]} conflictsWith - other flag keys that MUST NOT be active at the same time as this one
 * @property {'low'|'medium'|'high'} danger
 * @property {string} purpose
 * @property {string} source - file:line citation, verified 2026-07-12
 * @property {FlagRule[]} [rules] - illegal-combination rules keyed off this flag (evaluated by evaluateFlagRules)
 */

/** @type {FlagSpec[]} */
export const GLOBAL_HISTORY_FLAG_MANIFEST = Object.freeze([
  {
    key: 'AUTH_SELF_REGISTRATION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Lets anyone who can reach the server create an account through POST /api/auth/register and be signed in at once. Default OFF; exact literal 'true' only, read per request. OFF: 403 SELF_REGISTRATION_DISABLED before the rate limit and before any database access. Accounts made by an administrator, an invitation or directory sync do not depend on it.",
    source: 'packages/core-backend/src/routes/auth.ts#requireSelfRegistrationEnabled',
  },
  {
    key: 'AUTH_TRUSTED_PROXY_COUNT',
    type: 'numeric',
    activationValue: 'numeric (default 1; 0 to 5, else the default)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "How many of our own proxies are in front of the backend: the sign-in rate limits and session records take the caller's address that many entries from the right of X-Forwarded-For. Too low behind a second proxy makes every user share one address (a shared DingTalk container login limit); too high lets a caller choose the address. 0 ignores the header.",
    source: 'packages/core-backend/src/auth/client-address.ts#resolveTrustedProxyCount',
  },
  {
    key: 'ATTENDANCE_APPROVAL_CENTER_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Routes attendance handling to the approval center. The workbench handles requests by default.',
    source: 'packages/core-backend/src/routes/auth.ts#buildFeaturePayload',
  },
  {
    key: 'BUSINESS_ASSISTANT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose: 'Enables the multitable business assistant; each source sheet may further restrict its use.',
    source: 'packages/core-backend/src/multitable/business-assistant-policy.ts#isBusinessAssistantEnabled',
  },
  {
    key: 'STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['BUSINESS_ASSISTANT_ENABLED', 'STOCK_PREP_BOARD_ASSISTANT_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Allow organization-authorized public model calls after confirmation. Off by default, independent of private models.',
    source: 'packages/core-backend/src/services/stock-prep-models.ts#publicModelsEnabled',
  },
  {
    key: 'STOCK_PREP_ASSISTANT_ENDPOINTS',
    type: 'list',
    activationValue: 'Comma-separated approved private OpenAI-compatible service roots. Empty by default.',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Allow specific private destinations. Public HTTPS requires enterprise authorization, user confirmation and network checks on every call.',
    source: 'packages/core-backend/src/services/qian-endpoints.ts#qianEndpoint',
  },
  {
    key: 'STOCK_PREP_BOARD_ASSISTANT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Offer fixed project-board questions on successful authorized board reads.',
    source: 'plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationOperatorProjectBoard',
  },
  {
    key: 'QIAN_STOCK_REVIEW_TARGETS',
    type: 'list',
    listEncoding: 'json-array',
    activationValue: 'JSON array of BOM review mappings, empty by default',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose: 'Maps a review to a specific BOM occurrence. The count describes configured entries, not validated targets.',
    source: 'packages/core-backend/src/multitable/stock-preparation-bom-occurrence.ts#findBomOccurrenceTarget',
  },
  {
    key: 'STOCK_PREPARATION_PROJECT_DELETE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Allows a current-tenant platform administrator to preview and confirm permanent local stock-preparation project cleanup.',
    source: 'plugins/plugin-integration-core/lib/stock-preparation-project-delete-routes.cjs#isProjectDeleteEnabled',
  },
  {
    key: 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // The MVP route normalizes. Selected dispatch separately requires the exact literal.
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      '备料存档 (table-action MVP persist): default OFF. Read per request by POST /api/integration/table-actions/:actionId/mvp-persist (handler tableActionMvpPersist), which re-runs the approved read-only table action and commits its expansion into the MetaSheet-internal MVP snapshot tables: the import flow’s archive step; no external system is written. While off, that route answers 403 STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED right after the admin check and before any read or write, the web import reports the step as SKIP (BATCH_ARCHIVE_DISABLED), and the project-writer fence hands the request straight to that refusal. Danger=high: when on it writes snapshot rows in the deployment database. Selected dispatch also checks the raw value for exact true. Turning it on at a site needs separate owner approval.',
    source: 'plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationTableActionMvpPersistEnabled',
  },
  {
    key: 'STOCK_PREP_SANDBOX_MODE',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Allow sandbox operations only for explicitly listed deployment targets. Never authorizes production apply.',
    source: 'plugins/plugin-integration-core/lib/stock-preparation-table-actions.cjs#resolveStockPrepApplySandboxPolicy',
  },
  {
    key: 'STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS',
    type: 'list',
    activationValue: 'Comma-separated deployment sandbox object IDs, empty by default',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Deployment sandbox allowlist. Selected dispatch requires a nonempty list of sandbox objects with no direct project sheets. The operator count does not validate identifiers.',
    source: 'packages/core-backend/src/plugin-runtime-config.ts#resolveSelectedDispatchSandbox',
  },
  {
    key: 'STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['STOCK_PREP_SANDBOX_MODE', 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Activates local selected dispatch and preview archiving for registered sandbox projects at plugin startup. Requires a valid STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS allowlist. Reductions have a separate opt-in.',
    source: 'packages/core-backend/src/plugin-runtime-config.ts#resolveSelectedDispatchSandbox',
    rules: [{
      kind: 'requires-exact',
      id: 'selected-dispatch-without-exact-sandbox-persist',
      description: 'Selected dispatch requires sandbox mode and MVP persistence both exactly true.',
    }],
  },
  {
    key: 'STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Permits confirmed quantity reductions in the selected sandbox workflow only. The registered project, authorization, execution evidence and write checks still apply. No external writeback.',
    source: 'packages/core-backend/src/plugin-runtime-config.ts#resolveSelectedDispatchSandbox',
    rules: [{
      kind: 'requires-exact',
      id: 'selected-reductions-without-dispatch-capture',
      description: 'Selected sandbox reductions require preview archiving to be exactly true.',
    }],
  },
  {
    key: 'LOCAL_MEMBER_PROFILE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Allows administrators to register a default organization member profile and use its primary department in directory phone rules.',
    source: 'packages/core-backend/src/directory/local-member-profile-flag.ts#localMemberProfileEnabled',
  },
  {
    key: 'DINGTALK_OPENID_REVIEW_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF at runtime. A production release sets true only if absent. Platform admins review each OpenID proposal before private identity verification.',
    source: 'packages/core-backend/src/auth/dingtalk-openid-review.ts#openIdReviewEnabled',
  },
  {
    key: 'EMPLOYEE_DIRECTORY_PHONE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Enables separate organization phone publication, visibility rules and viewer-specific directory responses.',
    source: 'packages/core-backend/src/employee-directory/phone-policy.ts#directoryPhoneEnabled',
  },
  {
    key: 'ACCOUNT_LOCALE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Allow the current authenticated user to read, save or clear their own display language after the preference table has been migrated.',
    source: 'packages/core-backend/src/routes/auth.ts#accountLocale',
  },
  {
    key: 'VITE_ACCOUNT_LOCALE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ACCOUNT_LOCALE_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Build the browser-first login and Personal profile language editor. Enable the account locale API before serving this build.',
    source: 'apps/web/src/utils/localePreference.ts#accountLocaleEnabled',
  },
  {
    key: 'ACCOUNT_CENTER_READ_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Default OFF; exact true enables the read-only account center.',
    source: 'packages/core-backend/src/account-center/read-flag.ts#isAccountCenterReadEnabled',
  },
  {
    key: 'COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF (exact literal true only). When enabled, gates commercial edition feature flags (attendance, workflow, k3_plm, elearning) against an offline Ed25519-signed mslic_v1 license and fails closed when missing, expired, or invalid.',
    source: 'packages/core-backend/src/security/commercial-license-runtime.ts#isCommercialLicenseEnforcementEnabled',
  },
  {
    key: 'INTEGRATION_YIDA_OWNER_SEND_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true enables the reviewed owner-only Yida single-target manual CREATE flow. Draft/preview/approval/submit refuse while off; local history and revoke remain owner/admin gated and perform no remote IO. Token HTTP and form HTTP also recheck this literal. This switch is not a grant: current owner plus live integration-admin, tenant-level null workspace, immutable plan/material/target evidence, one confirmed admission and the permanent CREATE fence are mandatory. No bulk, UPDATE, Automation sender or automatic retry. Turning off cannot recall admitted requests already in flight; unknown is never retried. Real customer access, token exchange, Yida sending and deployment require separate owner authorization.',
    source: 'packages/core-backend/src/index.ts#yidaOwnerRuntime; packages/core-backend/src/integration/yida-owner-runtime.ts; plugins/plugin-integration-core/lib/yida-owner-send-port.mjs',
  },
  {
    key: 'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true enables only the owner-run token-only 测试连接 before local initialization (one POST to the fixed DingTalk OAuth endpoint with the pasted appKey/appSecret, token discarded inside the plugin, nothing persisted, no form IO). Not a grant: anchor owner + live integration admin are re-proved in an RC transaction on every call, before a per-process limiter (one in flight, 5 s cooldown) that only authorized callers reach; the switch is read before any DB work and again right before the exchange. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. Turning it on means customer credentials may leave the box on the owner click: enabling on a deployed machine (a backend restart on-prem) and using real credentials are separate owner decisions (R-50, R-64, AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaConnectionTestRuntime; packages/core-backend/src/integration/yida-connection-test-runtime.ts; plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
  },
  {
    key: 'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true lets the owner-run 测试连接 (which itself still needs INTEGRATION_YIDA_CONNECTION_TEST_ENABLED) also name one form: after its single token exchange succeeds, the plugin spends that token on exactly one GET of the fixed DingTalk endpoint 获取表单组件定义列表 (/v1.0/yida/forms/definitions/{appType}/{formUuid}, permission 宜搭表单数据读权限) with the pasted systemToken/userId, then drops the token. The reply carries field IDs, labels, component names and the required marker only (at most 256 fields) plus, for a top-level choice control whose list is certain, its option values (at most 64 per field); nothing is persisted, no form instance is read or written. Same authority as the test: anchor owner + live integration admin re-proved per call, one in flight, 5 s cooldown; the switch is read before any DB work and again right before the exchange. While OFF the connection-test body keeps its original closed key set (a form key is a 400) and the initialization reply has no formFieldsReadEnabled key. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. It reads the customer YiDa form definition: enabling on a deployed machine and using real credentials are separate owner decisions (AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaConnectionTestRuntime; packages/core-backend/src/integration/yida-connection-test-runtime.ts; plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
  },
  {
    key: 'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true lets the anchor owner, after a read-only 测试连接 that also read one form of a YiDa application, save that application connection under a name (the four pasted values encrypted by the host security service into one local row), list the tenant\'s active connections (id, name, appType, organizationId and two masked hints only — never a credential), replace its material with a freshly tested set (version + 1) or revoke it (material erased). With it on, 测试连接 accepts mode saved (connection id + appType/formUuid: the server resolves and decrypts the connection, refuses another application with APP_MISMATCH and a revoked/unknown/other-tenant one with CONNECTION_REVOKED before any network), and 保存启用 accepts a connectionId instead of the four values (organization and executor come from the connection). Saving or replacing needs the host\'s own evidence that the same owner just tested exactly that material with a form read (VERIFY_REQUIRED otherwise); it also needs the host encryption material to pass the same permanent-seal checks as initialization (ENCRYPTION_NOT_READY). No send authority: sealing a target still copies the material into that target\'s generation-1 record, sending keeps INTEGRATION_YIDA_OWNER_SEND_ENABLED and its approvals, every test stays read-only. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. Saving customer credentials at rest on a deployed machine, and using real credentials, are separate owner decisions (AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaSavedConnectionRuntime; packages/core-backend/src/integration/yida-saved-connection-runtime.ts; packages/core-backend/src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections.ts',
  },
  {
    key: 'INTEGRATION_YIDA_OWNER_ROLE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF. Byte-exact true requires every YiDa operator, including the registered account, to hold admin:yida-operate through a role and pass the live administrator check in the registered organization. Registration still determines data ownership. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. No installer profile enables this switch.',
    source: 'packages/core-backend/src/integration/yida-owner-identity.ts; packages/core-backend/src/integration/yida-send-approval-service.ts; packages/core-backend/src/db/migrations/zzzz20261228090000_add_yida_owner_permission.ts',
  },
  {
    key: 'INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF. Byte-exact true lets the registered owner with live integration-admin authority change the credentials of one registered YiDa target using a saved connection tested against its form within 15 minutes. This local transaction invalidates prior grants and abandons running reconciliation. No network or send. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. Enabling it on a deployed machine requires separate owner approval.',
    source: 'packages/core-backend/src/index.ts#yidaInitializationRuntime; packages/core-backend/src/integration/yida-credential-rotation-runtime.ts; packages/core-backend/src/routes/integration-yida-owner.ts',
  },
  {
    key: 'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true lets the anchor owner\'s 宜搭表单配置 panel autosave its unfinished inputs (issue #7066, refresh and continue) into one local row per tenant, admin and target form (the slot\'s initialization command), encrypted by the host security service, and offer to continue or discard them after a refresh. The closed payload holds appType, formUuid, organizationId, the id of a saved connection, the field mapping (controls and options), the preview rows, the allocation and the review reference; it has no key for appKey, appSecret, systemToken, userId or any token, and a saved connection is restored only while it is an active connection of the tenant. Every call re-proves the 测试连接 authority (live integration admin + slot-1 anchor owner and tenant), so another account, tenant or an admin who lost the permission reads nothing. A draft grants nothing: restoring it re-runs the test, field read and preview and never occupies a slot, attests, authorizes or writes to YiDa; a saved and enabled slot keeps no draft and a draft untouched for 30 days is deleted. While OFF the draft paths are the generic 404 and the initialization reply has no setupDraftsEnabled key. No network. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED. Keeping customer preview rows at rest on a deployed machine is a separate owner decision (AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaSetupDraftRuntime; packages/core-backend/src/integration/yida-setup-draft-runtime.ts; packages/core-backend/src/db/migrations/zzzz20261204180000_create_integration_yida_setup_drafts.ts',
  },
  {
    key: 'INTEGRATION_YIDA_MULTI_TARGET_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Default OFF; byte-exact true lets the anchor owner register MORE THAN ONE owner-attested YiDa target (slots 2..16, each with its own attestation, sealed app/form identifiers and generation-1 credential material) and prepare drafts from a multitable sheet or view (with the read and export permissions of the owner, bounded to 2000 scanned records, 100 rows, 128 KiB) instead of pasted rowsText. Every draft, preview, approval and delivery stays bound to exactly one target_ref; the CREATE fence is per target. Not a grant and never the send switch: sending still requires INTEGRATION_YIDA_OWNER_SEND_ENABLED plus the unchanged owner/live-admin/one-attempt rules. While OFF every route body, SQL statement and reply is the original single-target slot-1 behaviour and /targets answers the generic 404. Amends R-50 decision 1 (one permanent target slot per deployment) only when ON: enabling it on any deployed machine is a separate owner decision (R-50, AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaOwnerRuntime+yidaInitializationRuntime; packages/core-backend/src/integration/yida-send-approval-service.ts; packages/core-backend/src/integration/yida-sheet-source.ts; packages/core-backend/src/routes/integration-yida-owner.ts',
  },
  {
    key: 'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'D17 b of the YiDa standardization design baseline v2.3 (owner 2026-11-07, R-88: an open question gets a configurable default). Default OFF = D17 a, today\'s coupling: a draft can come from a multitable sheet or view (and so carry a server-read source binding) only while INTEGRATION_YIDA_MULTI_TARGET_ENABLED is ON. Byte-exact true makes the same owner-run sheet/view source available on the single-target path too, for slot 1 only: no targetRef, no second target, no slot registration. The read keeps every existing rule (the owner\'s own read and export permissions, 2000 scanned records, 100 rows, 128 KiB; plain stored scalar columns only), the D21 re-authorization at approval and admission, and the creation-identity fence. Not a grant and never the send switch: sending still requires INTEGRATION_YIDA_OWNER_SEND_ENABLED and the unchanged owner/live-admin/one-attempt rules; with multi-target ON this switch changes nothing. Danger=high because ON lets customer sheet rows enter a YiDa draft without the multi-target decision: enabling it on any deployed machine is a separate owner decision (AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaOwnerRuntime; packages/core-backend/src/integration/yida-owner-runtime.ts#sheetSourceOn; packages/core-backend/src/integration/yida-send-approval-service.ts#sheetSource; packages/core-backend/src/routes/integration-yida-owner.ts',
  },
  {
    key: 'INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "YiDa 发料确认日期回写 (design baseline v2.3 §7.3, frozen ⑦.4 plan §2.2, slice Y9a). Default OFF; exact literal 'true' only (no trim, no case folding), read on EVERY call before any dependency is touched. On: after a YiDa issue-confirm CREATE is acknowledged (2xx + instance id; never outcome_unknown, prepared, dispatching or not_sent), the write-back fills the registered project sheet's machine column issueConfirmDate with the acknowledgement audit's calendar day in the MULTITABLE_BUSINESS_TIMEZONE captured at ACK (older ACKs default to Asia/Shanghai), only for rows whose target_ref is listed in INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS and whose source_record_digest is bound; an existing date is never overwritten; decision D14: it writes only registered project sheets and also reads MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED (exact 'true', per row and again right before the patch) — off, every selected row is skipped and counted as project_sheets_disabled with no registry read and no trace row, so it is decided again once that switch is on (not modeled as dependsOn: the project-sheets switch is the 備料 line's own, and this skip is the D14 behaviour, not a requires rule); one version-conditional, host-fenced patch under the sheet write lease (purpose issue_confirm_writeback); one append-only trace row per ledger row (migration zzzz20261106093100). It never constructs a runner, transport or token client, so it can never cause a second form submission. WRITES THE CUSTOMER'S PRODUCTION SHEET: an O-level owner decision. Turning it on on a deployed machine, filling the target list and running the backfill are each separately approved. Wired in slice Y9: the host owner runtime calls it best-effort once, as a run of its own after an acknowledged CREATE's submit has returned (never in the send transaction), and the owner recovery entry POST /api/integration/yida-owner-send/issue-confirm-writeback runs it on demand; that route answers the generic 404 while this switch is off, through this same predicate (no second reader of the variable).",
    source: 'plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs#issueConfirmWritebackEnabled',
  },
  {
    key: 'INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS',
    type: 'list',
    activationValue:
      'comma-separated issue-confirm target_ref UUIDs (trimmed, exact lowercase match, de-duplicated); UNSET/EMPTY => nothing is selected (zero reads, zero writes)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "YiDa 发料确认日期回写 target list (decision D7, slice Y9a): the formal issue-confirm targets whose acknowledged CREATEs may write the local issueConfirmDate. A test copy is never listed, so its confirmations never reach a production row. Only read while INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED is on, but NOT modeled as dependsOn: isActivated() is false for every non-boolean spec, so a requires rule keyed off this list would never fire. Danger=high: listing a target authorises machine writes to the customer's production sheets (O-level, owner-approved per target).",
    source: 'plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs#parseIssueConfirmTargetRefs',
  },
  {
    key: 'INTEGRATION_YIDA_RECONCILE_READ_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'R-71 ⑦.5 cut-over reconciliation (design baseline v2.3 §8). Default OFF; byte-exact true enables only the owner-run, per-project, read-only paginated SEARCH of one approved YiDa target (fixed POST /v1.0/yida/forms/instances/advances/query, with the sealed credential material of that target) and local insert-only evidence: a legacy record already in the form is registered in the delivery ledger as reconciled_existing (it occupies the seven-key create fence, so the send path never creates it again), with a reconcile(legacy_readback) audit and its own run/page/observation tables. Zero YiDa writes: the reconciliation port has no form transport. Not a grant: anchor owner + live integration admin are re-proved on every call; while OFF both /reconciliations routes answer the generic 404 and the switch is read again before every page. Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED, so it runs while sending stays off. Turning it on means sealed customer credentials and project numbers leave the box on the owner click: enabling it on a deployed machine and each per-project run (count first, then register) are separate owner decisions (R-71, AGENTS.md owner-only steps).',
    source: 'packages/core-backend/src/index.ts#yidaReconciliationRuntime; packages/core-backend/src/integration/yida-reconciliation-runtime.ts; plugins/plugin-integration-core/lib/yida-reconciliation-port.mjs',
  },
  {
    key: 'INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS',
    type: 'list',
    activationValue:
      'comma-separated YiDa target refs (UUIDs, byte-exact, no trim); UNSET/EMPTY/malformed ⇒ no listed target, only slot 1 takes unbound rows',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'D20 of the YiDa standardization design baseline v2.3 (§3.3, §7.2; R-71 decision 1): a FORMAL YiDa target takes only rows that carry a server-read source binding (sheet, record, key column, key value, project, field map; their two digests travel with the draft row, the grant and the ledger row, and the creation-identity fence keys on one of them). Slot 1 is the material TEST copy and may still take unbound pasted rows, fenced by the seven-key reservation alone; this list names the OTHER test-copy targets (slots 2..16) allowed the same. Every target not slot 1 and not listed refuses an unbound row at approval and at admission (409 CONFLICT, no grant, no ledger row, no send). Read per run by the owner runtime; a malformed value is the empty list, so a typo can only make formal targets stricter. Danger=high because a listed target ref admits rows that no identity fence covers: listing a production form is exactly what D20 forbids. Values-free: refusals never echo the list or the target.',
    source: 'packages/core-backend/src/index.ts#yidaOwnerRuntime; packages/core-backend/src/integration/yida-owner-runtime.ts#unboundTestTargetRefs; packages/core-backend/src/integration/yida-send-approval-service.ts#assertBindingRequired',
  },
  {
    key: 'MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'TRANSITION ONLY, and a REGRESSION while on. Schema management (rename/retype/delete a field, 11 gated routes) was split out of multitable:write into multitable:manage-schema, because an operator who may fill a cell must not be able to delete the column. With this flag true, multitable:write is ALSO accepted for canManageFields -- the old fused behaviour returns. Default OFF is the intended end state; the flag exists only so a deployment can stage granting the new code before tightening.',
    source: 'packages/core-backend/src/multitable/manage-schema-permission.ts',
  },
  {
    key: 'MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: ['MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA'],
    danger: 'high',
    purpose:
      "Field type CONVERSION with value migration, first batch string -> select / multiSelect (design lock docs/development/multitable-field-retype-first-batch-adr-20260926.md, addenda B and C). Default OFF; exact literal 'true' only (no trim, no case folding). Gates all three endpoints: the read-only POST /fields/:fieldId/retype-preview and the execute / undo endpoints. Off: every one of them answers 403 FIELD_RETYPE_CONVERT_DISABLED before any read. TWO-FLAG GATE for everything this feature does to OTHER writers (slice 3a, Decision Register R-22): it runs only while this flag AND the canonical writer fence MULTITABLE_ENABLE_WRITER_FENCE are BOTH on. (1) Post-fence field-schema re-check (ADR §3.11): every record writer that validated a write against a field snapshot taken before the canonical sheet fence re-reads the touched fields FOR SHARE after the fence and refuses 409 FIELD_SCHEMA_CHANGED if a field's type or option set changed while it waited (automation step fails; approval write-back throws; an AI bulk-commit row comes back stale_reprev; a realtime edit has its record document invalidated so its editors are told), and a non-scoped derived-value merge whose target is no longer formula/lookup/rollup is skipped. (2) Automation option validation (ADR §3.12): update_record / create_record check select / multiSelect values against the field's options. EFFECT ON EXISTING AUTOMATION RULES once both flags are on: a rule that writes a value outside the options, a non-string (null included) into a single select, or a malformed multi-select value turns from 'the value lands' into 'the step fails' — on EVERY select / multiSelect column, converted or not. Count the affected rules before switching on (runbook). Either flag off: none of (1) or (2) runs and every writer issues exactly its pre-existing statements. EVERY BACKEND PROCESS that writes records (API, automation and scheduler workers, realtime) must carry the SAME values of BOTH flags: the gate is read from each process's own environment, so a process started without them does not re-check while another process converts. PATCH /fields/:fieldId is NOT affected by this flag: string -> select / multiSelect stays 400 FIELD_RETYPE_NOT_LOSSLESS there either way. With MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA on, all three endpoints refuse 409 FIELD_RETYPE_TRUST_REQUIRED (reason legacy_manage_schema_flag) — hence the conflicts rule. Execute / undo additionally refuse 409 FIELD_RETYPE_TRUST_REQUIRED while the canonical writer fence is off; that is enforced in-process and deliberately NOT modelled as a dependsOn/requires rule, so turning this flag on alone to run the read-only preview is a legal rung. Deploy order: migrations -> writer fence -> this flag. danger=high: execute rewrites a whole column of live record data.",
    source: 'packages/core-backend/src/multitable/field-retype-convert.ts#isFieldRetypeConvertEnabled; packages/core-backend/src/routes/univer-meta.ts#retype-preview,retype-execute,retype-undo; packages/core-backend/src/multitable/field-schema-fence-recheck.ts#isFieldSchemaFenceRecheckEnabled (two-flag gate: writer re-check and automation option validation); packages/core-backend/src/collab/yjs-invalidation.ts#createFieldSchemaRefusalHandler (realtime)',
    rules: [
      {
        kind: 'conflicts',
        id: 'field-retype-convert-with-legacy-manage-schema',
        description:
          'MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT is active while MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA is active — the legacy switch lets multitable:write hold schema authority, below the gate field type conversion requires, so every conversion endpoint refuses 409 FIELD_RETYPE_TRUST_REQUIRED. Field type conversion cannot function in this state.',
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_SHEET_CONFIG_REVERT',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Gates sheet_config revert-preview/execute (Tier-1 config revert). Default OFF; when off, both routes return 403 CONFIG_REVERT_DISABLED (verify exact code string at call sites before relying on it in alerts).',
    // source: packages/core-backend/src/routes/univer-meta.ts:8713 (preview), :8794 (execute) — `!== 'true'` guard
    source: 'packages/core-backend/src/routes/univer-meta.ts:8713,8794',
  },
  {
    key: 'MULTITABLE_ENABLE_CONFIG_UNCREATE',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'T9-W Tier 3 (U-3): un-create a field/view = DROP the created entity (irreversible: drops the column and every value created after that point). Independent of the other config-revert flags.',
    // source: packages/core-backend/src/routes/univer-meta.ts:8593 (preview), :8807 (execute) — `!== 'true'` guard
    source: 'packages/core-backend/src/routes/univer-meta.ts:8593,8807',
  },
  {
    key: 'MULTITABLE_ENABLE_CONFIG_UNDELETE',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'T9-W Tier 4 (U-4): undelete recreates a deleted field/view definition from its `before` revision, AND — when a matching tombstone set exists (MULTITABLE_TOMBSTONE_CAPTURE_ENABLED was on at delete time) — rehydrates column values (only into records that do NOT already have the key, never clobbering a value written after the recreate), inbound link edges (only between two currently-alive records), and the auto-number sequence next_value. Degrades to DEFINITION-ONLY (values/links/auto-number NOT restored) ONLY for pre-capture deletes or expired tombstones (recreateFieldFromConfig, C1 forward-only). The earlier "definition-only, values not restored" framing was stale.',
    // source: packages/core-backend/src/routes/univer-meta.ts:8611 (preview), :8861 (execute) — `!== 'true'` guard;
    //         :6469 recreateFieldFromConfig (tombstone-gated values/links/auto-number rehydration, else definition-only)
    source: 'packages/core-backend/src/routes/univer-meta.ts:8611,8861,6469',
  },
  {
    key: 'MULTITABLE_ENABLE_PERMISSION_REVERT',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose: 'Gates permission-entity revert-preview/execute. Independent of the other config-revert flags.',
    // source: packages/core-backend/src/routes/univer-meta.ts:8652 (preview), :8908 (execute) — `!== 'true'` guard
    source: 'packages/core-backend/src/routes/univer-meta.ts:8652,8908',
  },
  {
    key: 'MULTITABLE_ENABLE_FIELD_RETYPE_REVERT',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'BASE flag for field type/property revert (4c-1). Off ⇒ 403 FIELD_RETYPE_REVERT_DISABLED. This flag alone only covers the LOSSLESS/structural revert envelope; the LOSSY re-interpretation behavior is a SEPARATE, additionally-gated flag (see MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY) — the o2-ladder doc conflates the two, this manifest does not.',
    // source: packages/core-backend/src/routes/univer-meta.ts:8665-8666,8789-8790 (`!== 'true'` guard);
    //         packages/core-backend/src/multitable/lossy-retype-oracle.ts:108 (second half of the AND)
    source:
      'packages/core-backend/src/routes/univer-meta.ts:8665-8666,8789-8790; packages/core-backend/src/multitable/lossy-retype-oracle.ts:108',
  },
  {
    key: 'MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['MULTITABLE_ENABLE_FIELD_RETYPE_REVERT'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'R1 — LOSSY double-gate. `isLossyRetypeRevertEnabled()` returns true only when BOTH this flag AND MULTITABLE_ENABLE_FIELD_RETYPE_REVERT equal the exact string \'true\'. LOSSY=true with base=false is not merely inert — an operator reading this flag in isolation would wrongly believe lossy revert is live; it is not (the base 403 fires first). Danger=high because when the base IS on, this unlocks re-interpretation of stored cell values under a restored field configuration (data can be emptied/rewritten, not a value-level recovery).',
    // source: packages/core-backend/src/multitable/lossy-retype-oracle.ts:105-109
    //   export function isLossyRetypeRevertEnabled(env) {
    //     return env.MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY === 'true' && env.MULTITABLE_ENABLE_FIELD_RETYPE_REVERT === 'true'
    //   }
    source: 'packages/core-backend/src/multitable/lossy-retype-oracle.ts:105-109',
    rules: [
      {
        kind: 'requires',
        id: 'lossy-without-base',
        description:
          "MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY is active ('true') but MULTITABLE_ENABLE_FIELD_RETYPE_REVERT is not active — the lossy gate has no effect (isLossyRetypeRevertEnabled requires both), so this flag combination is dead configuration, not a working feature.",
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_TRUST_CHECKPOINT_ACTIVATION',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // `.trim().toLowerCase() === 'true'`, same resolution family as SHEET_REVERT/PIT_RESET
    // Gate P2 (2026-07-17): a checkpoint minted without the canonical fence is a DURABLE untrustworthy
    // artifact (torn baseline vs the allocated trusted_since_seq). The route ALSO fails closed at runtime
    // (409 TRUST_CHECKPOINT_FENCE_REQUIRED when the fence flag is off) — this dep is the operator-facing
    // declaration of the same invariant.
    dependsOn: ['MULTITABLE_ENABLE_WRITER_FENCE'],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'W0-1 L5-wire (owner review 2026-07-17): the production caller for activateCheckpoint — POST /sheets/:sheetId/trust-checkpoint-activate provisions a trust checkpoint for one sheet in ONE fenced transaction (canonical fence first, then the design-lock §3 cutover: allocate trusted_since_seq, snapshot live + attributable-trash baselines, supersede the prior active checkpoint, activate). ADDITIVE-ONLY trust provisioning: no destructive write, and activating a checkpoint enables NOTHING by itself — strict mode and Revert/Reset stay behind their own default-OFF flags; a checkpoint is merely the (a)-half of the strict-enablement precondition. Fail-closed: an unattributable trashed-only record aborts the whole activation (409 HISTORY_INCOMPLETE, values-free). Sheet-admin (canManageSheetAccess, D2) floor — provisioning the trust floor for destructive recovery is an admin capability. danger=medium (not high): it writes only checkpoint/baseline rows, never live record data, but it moves the sheet\'s trust floor that later destructive recoveries anchor on, so it is not a plain ops convenience either.',
    source: 'packages/core-backend/src/routes/univer-meta.ts#TRUST_CHECKPOINT_ACTIVATION_ENABLED,/trust-checkpoint-activate',
  },
  {
    key: 'MULTITABLE_TRUST_CHECKPOINT_SHEET_ALLOWLIST',
    type: 'list',
    // Kept SHORT on purpose: this string is rendered inline on the operator's per-flag status line
    // (multitable-global-history-flag-status.mjs non-boolean branch). The full rationale is in `purpose`.
    activationValue:
      "comma-separated sheet ids (trimmed, EXACT match); UNSET/EMPTY ⇒ refused for EVERY sheet, fail-closed",
    // NOT modeled as a dependsOn of MULTITABLE_ENABLE_TRUST_CHECKPOINT_ACTIVATION: isActivated() is false for
    // every non-boolean spec (see :414), so a `requires` rule keyed off this list would fire on EVERY posture
    // that has activation on — including the ladder's legitimate `l2-checkpoint` posture — and permanently red
    // the --strict status. The precondition is enforced in-process by the route and documented here instead.
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "SCOPE gate for trust-checkpoint activation (P2 fix, 2026-08-25). The O-2 enablement ladder's L2-C rung provisions a checkpoint for a NAMED synthetic canary sheet only and explicitly forbids bulk-provisioning customer sheets — before this flag that was CONVENTION and the route accepted any sheet id. Now the route refuses unless the requested sheet id appears verbatim in this list, so owner designation is a precondition by construction. Fail-closed in the operator-relevant direction: leaving it unset does not 'disable the restriction', it disables ACTIVATION ENTIRELY. Danger=medium rather than low because a too-wide value (e.g. pasting customer sheet ids) is what the L2-C rung forbids, and a checkpoint is a durable trust anchor for later destructive recovery. The refusal is values-free: it names the env var and the required action, never the requested sheet id and never the list contents.",
    source:
      'packages/core-backend/src/multitable/trust-checkpoint-activation-authz.ts#TRUST_CHECKPOINT_SHEET_ALLOWLIST_ENV,resolveTrustCheckpointSheetAllowlist,isTrustCheckpointSheetAllowlisted; packages/core-backend/src/routes/univer-meta.ts#/trust-checkpoint-activate',
  },
  {
    key: 'MULTITABLE_ENABLE_SHEET_REVERT',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true,
    dependsOn: [],
    conflictsWith: ['MULTITABLE_META_REVISION_RETENTION_ENABLED'],
    danger: 'high',
    purpose:
      'Revert-execute master gate (default OFF): exact-anchor recovery is WIRED (L6 resolveExactAnchor + L7 plan classification + L8 applyExactAnchorRecovery, all-or-nothing in ONE transaction; authority is exactly one historyBatchId or anchorOperationId — free wall-clock asOf refuses 400 EXACT_ANCHOR_REQUIRED, both ids refuse 400 AMBIGUOUS_ANCHOR). Execute is TOKEN-ONLY authority: the verified previewIdentity carries the mode, and a reset-minted token refuses on this surface before any write. Both preview and execute refuse 409 REVERT_RETENTION_CONFLICT whenever meta revision retention is active, matching PIT Reset until recovery-aware retention exists; the conflict is emitted only after authentication, existence hiding, and conservative full-read, but before trust/anchor/reconstruction work. At RUNTIME both preview and execute additionally require the trust pair MULTITABLE_ENABLE_WRITER_FENCE + MULTITABLE_HISTORY_CONTIGUITY_STRICT (409 RECOVERY_TRUST_REQUIRED otherwise; not modeled as a dependsOn rule — the refusal is enforced in-process, values-free). Restores the RESTORABLE projection only (canonical record-restore-diff; derived formula/lookup/rollup values recompute post-commit, never restored history). Exact-anchor undelete/resurrection is fail-closed (409 INBOUND_UNPROVABLE; no executable token is minted for resurrect-bearing plans). Mirrors MULTITABLE_ENABLE_PIT_RESET\'s gate exactly: SAME `String(env).trim().toLowerCase() === \'true\'` resolution (hence caseInsensitive), same canManageSheetAccess (D2) floor + conservative full-table-read gate. danger=high: a whole-sheet-scale destructive bulk write over live record data with no undo. revert-preview stays UNGATED by this flag (read-only; capabilities.sheetRevertEnabled controls FE button visibility) but still refuses without retention, the trust pair, or an executable plan before minting any token.',
    // Source symbols (line numbers intentionally omitted because this route is edited frequently):
    // SHEET_REVERT_ENABLED, the handleExactAnchorExecute REVERT_DISABLED guard, capabilities.sheetRevertEnabled.
    source: 'packages/core-backend/src/routes/univer-meta.ts#SHEET_REVERT_ENABLED,isMetaRevisionRetentionEnabled,sendRecoveryRetentionBlocked,handleExactAnchorPreview,handleExactAnchorExecute,capabilities.sheetRevertEnabled; packages/core-backend/src/multitable/exact-anchor-recovery-route.ts#checkExactAnchorRecoveryTrust',
    rules: [
      {
        kind: 'conflicts',
        id: 'sheet-revert-intent-with-retention-on',
        description:
          "MULTITABLE_ENABLE_SHEET_REVERT is active while MULTITABLE_META_REVISION_RETENTION_ENABLED is active ('1') — exact-anchor Revert refuses every revert-preview and revert-execute call with 409 REVERT_RETENTION_CONFLICT. Revert-to-T cannot function in this state.",
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_PIT_RESET',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true,
    dependsOn: [],
    conflictsWith: ['MULTITABLE_META_REVISION_RETENTION_ENABLED'],
    danger: 'high',
    purpose:
      'R3 — PIT-reset vs retention STOP-SHIP. T8-2 / W0 L8 Reset-to-T (destructive whole-sheet EXACT-ANCHOR restore: historyBatchId/anchorOperationId only — free wall-clock asOf refuses 400 EXACT_ANCHOR_REQUIRED). Execute is TOKEN-ONLY authority with the typed confirm:\'reset\' second step; a revert-minted token refuses on this surface before any write. At RUNTIME both preview and execute also require the trust pair MULTITABLE_ENABLE_WRITER_FENCE + MULTITABLE_HISTORY_CONTIGUITY_STRICT (409 RECOVERY_TRUST_REQUIRED otherwise; enforced in-process, not a dependsOn rule). Gated by PIT_RESET_ENABLED() (`.trim().toLowerCase() === \'true\'`, so \'TRUE\'/\' true \' also activate it — unlike most other flags in this manifest). BOTH reset-preview and reset-execute additionally call isMetaRevisionRetentionEnabled() and refuse with 409 RESET_RETENTION_CONFLICT whenever meta-revision retention is active. An operator who intends to use PIT reset MUST NOT also have retention active.',
    // Anchored by SYMBOL NAME (drift-proof): PIT_RESET_ENABLED + isMetaRevisionRetentionEnabled (compares
    // MULTITABLE_META_REVISION_RETENTION_ENABLED === '1'); both handleExactAnchorPreview('reset') and
    // handleExactAnchorExecute('reset') call the shared blocked-check.
    source: 'packages/core-backend/src/routes/univer-meta.ts#PIT_RESET_ENABLED,isMetaRevisionRetentionEnabled,sendRecoveryRetentionBlocked,handleExactAnchorPreview,handleExactAnchorExecute',
    rules: [
      {
        kind: 'conflicts',
        id: 'pit-reset-intent-with-retention-on',
        description:
          "MULTITABLE_ENABLE_PIT_RESET is active while MULTITABLE_META_REVISION_RETENTION_ENABLED is active ('1') — isMetaRevisionRetentionEnabled() will refuse every reset-preview and reset-execute call with 409 RESET_RETENTION_CONFLICT. Reset-to-T cannot function in this state.",
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_PIT_UNDELETE',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true,
    dependsOn: ['MULTITABLE_ENABLE_SHEET_REVERT'],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'T8-1 PIT undelete-execute (resurrect face). Gated by `.trim().toLowerCase() === \'true\'` — same case-insensitive family as PIT_RESET. On the exact-anchor surfaces (W0 L8) resurrection is currently FAIL-CLOSED regardless of this flag: at-anchor inbound link state cannot be proven, so the L8 apply whole-refuses resurrect-bearing plans (409 INBOUND_UNPROVABLE) and a resurrect-bearing preview never mints an executable token — the preview\'s undeleteBlockedReason merely distinguishes flag-off (UNDELETE_DISABLED) from flag-on-but-authority-missing (INBOUND_UNPROVABLE). Legacy terminal-vintage inbound replay remains under MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND for non-exact-anchor surfaces (record-level restore) only. The undelete face still conceptually rides INSIDE revert-execute, whose SHEET_REVERT master gate is checked FIRST — so undelete requires BOTH gates (and, today, an inbound authority that does not yet exist).',
    // Anchored by SYMBOL NAME (drift-proof, no line numbers): PIT_UNDELETE_ENABLED helper + the
    // undeleteBlockedReason disclosure inside handleExactAnchorPreview.
    source: 'packages/core-backend/src/routes/univer-meta.ts (symbol refs, drift-proof: PIT_UNDELETE_ENABLED helper + the undeleteBlockedReason disclosure in handleExactAnchorPreview; the SHEET_REVERT master gate lives in handleExactAnchorExecute)',
    rules: [
      {
        kind: 'requires',
        id: 'undelete-without-revert-gate',
        description:
          "MULTITABLE_ENABLE_PIT_UNDELETE is active but MULTITABLE_ENABLE_SHEET_REVERT is not — the undelete face rides inside revert-execute, whose master gate (checked FIRST) returns 403 REVERT_DISABLED before the undelete gate is reached. So undelete has no effect without SHEET_REVERT: dead configuration, not a working feature. Enable BOTH to make undelete-revert live.",
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_WRITER_FENCE',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // canonical-sheet-fence.ts isWriterFenceEnabled(): `.trim().toLowerCase() === 'true'`
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "W0-1 L4 canonical sheet-state fence. Default OFF ⇒ byte-identical writer behavior (no fence acquired, no durable-block checks, the auto-number advisory key keeps its pre-L4 single-caller semantics). When ON, every fenced meta_records writer serializes through the per-sheet canonical advisory fence (pg_advisory_xact_lock) and refuses 409 RECOVERY_IN_PROGRESS while a durable recovery writer-block ({fencing,applying,paused_retryable} in meta_sheets.recovery_writer_state) is active; revert/reset-execute claim that durable block across their windows (reset additionally checks it fence-first — the recovery-vs-recovery exclusion). danger=medium, not high: the flag never enables a destructive write (Revert/Reset stay behind their own gates) — it changes writer concurrency semantics (advisory-lock serialization + fail-closed refusal windows), which is a production behavior change but a protective one.",
    // source: packages/core-backend/src/multitable/canonical-sheet-fence.ts:137 (isWriterFenceEnabled) — read by
    //         record-service/record-write-service/records/auto-number-service/univer-meta writer entry points.
    source: 'packages/core-backend/src/multitable/canonical-sheet-fence.ts:137',
  },
  {
    key: 'MULTITABLE_RECOVERY_ARCHIVE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['MULTITABLE_ENABLE_WRITER_FENCE'],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Time Machine archive runtime gate: exact-case-sensitive `=== 'true'`; unset, false, TRUE, and whitespace remain OFF. The dedicated local launcher requires this flag and MULTITABLE_ENABLE_WRITER_FENCE both exact ON, admitted local configuration and FD3 custody unlock before listening. Ordinary server startup without an injected archive composition refuses ON; manual capture also requires explicit policy. This flag has no retention conflict and does not enable prune or retention.",
    source: 'packages/core-backend/src/multitable/recovery-archive-contract.ts#isMultitableRecoveryArchiveEnabled',
    rules: [
      {
        kind: 'requires-exact',
        id: 'archive-without-exact-writer-fence',
        description: 'MULTITABLE_RECOVERY_ARCHIVE_ENABLED is active but MULTITABLE_ENABLE_WRITER_FENCE is not exactly true; the archive worker and local launcher refuse this combination.',
      },
    ],
  },
  {
    key: 'MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'C7 — 4c-3 replay layer: restore / PIT-resurrect rebuilds inbound link edges from captured tombstones (Option A neighbor-consent). NOTE (advisory, not a code-enforced dependency): replay can only recover edges tombstoned while MULTITABLE_TOMBSTONE_CAPTURE_ENABLED was ALSO on (forward-only, C1) — enabling this flag with capture never having run yields zero replayable edges, not an error. This ordering is NOT gated in code (isRecordUndeleteInboundEnabled has no cross-flag check), so it is intentionally left out of dependsOn/conflictsWith to avoid a false --strict failure; it is documented here only.',
    // source: packages/core-backend/src/multitable/inbound-link-replay.ts:202-203
    source: 'packages/core-backend/src/multitable/inbound-link-replay.ts:202-203',
  },
  {
    key: 'MULTITABLE_TOMBSTONE_CAPTURE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Capture layer: writes link tombstones when a record/field-referencing delete or PIT-reset destroys inbound edges. Default OFF ⇒ byte-identical to pre-4c-2 behavior. Foundation flag other recovery flags build on (advisory ordering, see MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND and MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED purposes).',
    // source: packages/core-backend/src/multitable/tombstone-capture.ts:44-45
    source: 'packages/core-backend/src/multitable/tombstone-capture.ts:44-45',
  },
  {
    key: 'MULTITABLE_TOMBSTONE_CAPTURE_MAX_ROWS',
    type: 'numeric',
    activationValue: 'numeric (default 50000; any positive integer overrides)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Fail-closed cap on inbound edges captured per destructive op. Over-cap destroys nothing (TombstoneCaptureCapExceededError propagates; the delete/reset is refused with 422). Numeric, default 50000 when unset/non-positive.',
    // source: packages/core-backend/src/multitable/tombstone-capture.ts:42 (default), :48-51 (resolver)
    source: 'packages/core-backend/src/multitable/tombstone-capture.ts:42,48-51',
  },
  {
    key: 'MULTITABLE_SHEET_REVERT_MAX_RECORDS',
    type: 'numeric',
    activationValue: 'numeric (default 5000; any positive integer overrides, else the default)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Fail-closed record-count ceiling for whole-sheet revert/reset. Bounds how many records a single revert/reset/undelete may touch — the field-retype revert (incl. lossy), sheet-wide revert, and PIT reset paths REFUSE (not partially apply) when the computed record count exceeds it (D3/PIT-6 fail-closed before the full scan; undelete cannot bypass it). Numeric, default 5000 when unset/non-positive. A too-low value silently blocks legitimate large reverts; an operator running a large-sheet recovery must raise it deliberately.',
    // source: packages/core-backend/src/multitable/restore-caps.ts:15 (SHEET_REVERT_DEFAULT_MAX_RECORDS=5000), :17-19 (resolveSheetRevertMaxRecords reads MULTITABLE_SHEET_REVERT_MAX_RECORDS);
    //         consumed at packages/core-backend/src/routes/univer-meta.ts:8692,8981,9930 (retype-revert + sheet-revert/reset ceilings). Line anchors verified at the PR head (an earlier draft cited a behind-main tree).
    source: 'packages/core-backend/src/multitable/restore-caps.ts:15,17-19',
  },
  {
    key: 'MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['MULTITABLE_TOMBSTONE_CAPTURE_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'R2 — D-2 side-door recoverability (design-lock #4004). Makes the plugin-SDK and automation `delete_record` hard-delete paths write a meta_records_trash row (so the record becomes restorable). Danger=high because the nested-capture rule is easy to half-enable: this flag alone writes trash+anchor but captures ZERO inbound tombstones unless MULTITABLE_TOMBSTONE_CAPTURE_ENABLED is ALSO on — a restored record from that state reports inboundEdgesRecoverable:false (not a bug, but likely not what the operator intended). Also fail-closed on missing schema (meta_records_trash / delete_revision_id): 42P01/42703 propagate and refuse the delete rather than degrading silently.',
    // source: packages/core-backend/src/multitable/side-door-delete-trash.ts:122-123 (isSideDoorDeleteTrashEnabled),
    //         :130-131 (isSideDoorTombstoneCaptureEnabled = isSideDoorDeleteTrashEnabled(env) && isTombstoneCaptureEnabled(env));
    //         packages/core-backend/src/multitable/record-errors.ts:19-23 (typed cap-exceeded error doc, same nesting rule)
    source:
      'packages/core-backend/src/multitable/side-door-delete-trash.ts:122-123,130-131; packages/core-backend/src/multitable/record-errors.ts:19-23',
    rules: [
      {
        kind: 'requires',
        id: 'side-door-without-capture',
        description:
          "OPERATOR ROLLOUT-POLICY STOP / degraded recoverability (NOT a code-illegal combination): MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED is active while MULTITABLE_TOMBSTONE_CAPTURE_ENABLED is not. The code ALLOWS this — the trash row still writes and the record stays restorable — but isSideDoorTombstoneCaptureEnabled() is false, so inbound-edge capture is DEGRADED (zero inbound tombstones; restored records report inboundEdgesRecoverable:false). This STOPs in BOTH default and --strict modes (an unconditional rollout-policy stop, like the other two illegal combos) so an operator does not half-enable D-2 — not because the code forbids the combination.",
      },
    ],
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_ENABLED',
    type: 'boolean',
    activationValue: '1',
    dependsOn: [],
    conflictsWith: ['MULTITABLE_ENABLE_SHEET_REVERT', 'MULTITABLE_ENABLE_PIT_RESET'],
    danger: 'high',
    purpose:
      'R4 — activation value is the EXACT string \'1\', NOT \'true\' (unlike every capture/replay/revert flag above). resolveMetaRevisionRetentionConfig() compares with `=== \'1\'`; setting \'true\' here is a silent no-op (retention stays disabled) — the single biggest operator footgun in this manifest. When active, ages meta_record_revisions AND meta_config_revisions (same knob set governs both, T9 D4) and makes both exact-anchor Revert and PIT Reset refuse after auth/full-read but before trust/anchor/reconstruction work (see MULTITABLE_ENABLE_SHEET_REVERT and MULTITABLE_ENABLE_PIT_RESET). Also caps how far back 4c-1/4c-3 recovery can reach once tombstones age out — field-value tombstones have NO retention floor (link-tombstones referenced by a surviving trash row do; field-value ones do not), a ratified, accepted boundary (owner decision, not a bug).',
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:60
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:60',
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_POLICY',
    type: 'enum',
    activationValue: "'keep-days' selects days-based aging; anything else (incl. unset) = 'keep-last-n'",
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Retention policy selector. Only the literal string 'keep-days' selects days-based aging; ANY other value (including unset) selects 'keep-last-n' (the default). No-op unless MULTITABLE_META_REVISION_RETENTION_ENABLED='1'.",
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:62-63
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:62-63',
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_KEEP_N',
    type: 'numeric',
    activationValue: 'numeric (default 200; floored at 10)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'keep-last-n policy: versions retained per record. Default 200, floored at 10 (a mis-set value cannot gut history below the floor). No-op unless retention is active and policy=keep-last-n (the default policy).',
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:33-34,64-69
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:33-34,64-69',
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_DAYS',
    type: 'numeric',
    activationValue: 'numeric (default 365; floored at 30)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'keep-days policy: retention window in days. Default 365, floored at 30. No-op unless retention is active and POLICY=keep-days.',
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:36-37,70-75
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:36-37,70-75',
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_BATCH',
    type: 'numeric',
    activationValue: 'numeric (default 5000; floored at 1)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Per-pass DELETE row cap for the revision-retention sweep (drains a backlog over ticks instead of one long statement). Default 5000, floored at 1.',
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:39,76-78
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:39,76-78',
  },
  {
    key: 'MULTITABLE_META_REVISION_RETENTION_INTERVAL_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default/ceiling 86400000 = 24h; floored at 60000 = 60s)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Scheduler tick interval for the retention janitor. Default and ceiling 24h (86400000ms), floor 60000ms (60s) — an out-of-range value is clamped, not rejected.',
    // source: packages/core-backend/src/multitable/meta-revision-retention.ts:311,314-316,342
    source: 'packages/core-backend/src/multitable/meta-revision-retention.ts:311,314-316,342',
  },
  {
    key: 'MULTITABLE_NOTIFICATION_RETENTION_DAYS',
    type: 'numeric',
    activationValue: 'numeric days (UNSET = OFF; 1..3650 turns it on)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Retention window (days) for the notification-centre sweep on meta_record_subscription_notifications. DEFAULT OFF: unset / empty / blank / a string that Number() cannot parse into a finite value / <=0 (and anything below 1 whole day) resolves to null and the janitor never starts (zero SQL) — this flag is the ON switch. Parsing is Number(), NOT a decimal-only parse, so JS numeric literals count as numeric and DO turn it on: "0x1e" reads as 30 days and "1e3" as 1000 days. Set to N (clamped to 3650) and rows older than N days are DELETEd, READ AND UNREAD ALIKE (owner default; a "read-only" variant would need an extra read_at predicate in the delete SQL). Deletion is permanent and there is no leader lock, so every instance sweeps.',
    // source: packages/core-backend/src/multitable/notification-retention.ts#MULTITABLE_NOTIFICATION_RETENTION_DAYS (resolveNotificationRetentionDays + the null ⇒ no-op early return in startNotificationRetention)
    source:
      'packages/core-backend/src/multitable/notification-retention.ts#MULTITABLE_NOTIFICATION_RETENTION_DAYS',
  },
  {
    key: 'MULTITABLE_NOTIFICATION_RETENTION_INTERVAL_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default 86400000 = 24h; clamped to [10000, 604800000])',
    dependsOn: ['MULTITABLE_NOTIFICATION_RETENTION_DAYS'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Tick cadence for the notification-centre retention janitor. Default 24h; an in-range value is clamped to [10s, 7d]; unset / empty / blank / non-numeric / <=0 falls back to the 24h default (it is NOT clamped up to the 10s floor). Inert unless MULTITABLE_NOTIFICATION_RETENTION_DAYS turns the janitor on.',
    // source: packages/core-backend/src/multitable/notification-retention.ts#MULTITABLE_NOTIFICATION_RETENTION_INTERVAL_MS (resolveNotificationRetentionIntervalMs)
    source:
      'packages/core-backend/src/multitable/notification-retention.ts#MULTITABLE_NOTIFICATION_RETENTION_INTERVAL_MS',
  },
  {
    key: 'MULTITABLE_HISTORY_CONTIGUITY_STRICT',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // isContiguityStrictMode(): `.trim().toLowerCase() === 'true'`
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'W0-1 v3.7 §9.3 — STRICT chain-integrity mode: the exact-seq, ALL-generations, C3 deleted-chain contiguity precheck for destructive Revert/Reset. Default OFF; flag-off is byte-identical to #4269. Gating this ON is the trust-substrate correctness switch, NOT an ops convenience.',
    // source: packages/core-backend/src/multitable/history-integrity-precheck.ts:99-100 (isContiguityStrictMode)
    source: 'packages/core-backend/src/multitable/history-integrity-precheck.ts:100,459',
    // P3-2 FLAG-ON PRECONDITION (design lock §3/§9; L5). This flag — and later Revert/Reset enablement — MUST
    // NOT be relied upon for a sheet unless BOTH: (a) an ACTIVE trust checkpoint exists for the sheet, AND
    // (b) reconstruction causality is satisfied. The MECHANISM for (b) landed with Lane L6-b (the causal
    // reconstructRecordsAtSeq, seq-anchored), and RECONSTRUCTION_CAUSALITY_LANDED flips true in W2's SAME
    // reviewable change that wires legacy Revert/Reset onto the L8 exact-anchor apply (owner ruling
    // 2026-07-17). A checkpoint-bearing sheet can therefore pass this code precondition; gating the strict
    // flag ON remains the operator's separate default-OFF decision ("migration/backfill presence alone never
    // enables recovery"). WIRED
    // (L5 P2): enforced by checkStrictEnablementPrecondition, CALLED from precheckSheetHistoryIntegrity's
    // strict branch (the authoritative strict-mode entry the Revert/Reset routes traverse). The refusal is
    // UNCONDITIONAL on !canEnable (owner P2, 2026-07-16 — an earlier scope-seam exemption for no-checkpoint
    // sheets was a production bypass and is REMOVED); goldens that need the comparator call the exported
    // precheckSheetHistoryIntegrityStrict directly. Do not weaken it to pass. (Not modeled as a cross-flag
    // rule: conditions (a)/(b) are runtime STATE, not other flag env values.)
    enablementPrecondition:
      'L5/P3-2 (checkStrictEnablementPrecondition): requires (a) an active meta_history_trust_checkpoints row for the sheet AND (b) RECONSTRUCTION_CAUSALITY_LANDED. W2 flips the seam true in the same reviewable change that wires legacy Revert/Reset onto the L8 exact-anchor apply (owner ruling 2026-07-17). Checkpoint-less sheets still refuse; checkpoint-bearing sheets can pass this code precondition. The flag itself stays the operator decision (default OFF).',
    enablementPreconditionSource:
      'packages/core-backend/src/multitable/history-trust-precondition.ts (RECONSTRUCTION_CAUSALITY_LANDED, evaluateStrictEnablementPrecondition, checkStrictEnablementPrecondition)',
    enablementEnforcedVia:
      'packages/core-backend/src/multitable/history-integrity-precheck.ts precheckSheetHistoryIntegrity (strict branch) — refuses strict_enablement_unmet UNCONDITIONALLY when canEnable is false (no no-checkpoint exemption)',
  },
  {
    key: 'ELEARNING_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Master gate for the elearning V0.1 named pilot (video upload → viewing verification → objective exam → automatic grading). Default OFF; exact literal \'true\' only. Session feature `elearning` is this flag and is never inferred from admin role, product mode, or plugin state.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:28-30',
  },
  {
    key: 'ELEARNING_NOTIFICATIONS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Opt-in personal learning reminders. Default OFF; exact true only. Unknown external outcomes are fenced, never blindly retried.',
    source: 'packages/core-backend/src/services/elearning-notification-dispatch.ts#isElearningNotificationDispatchEnabled',
  },
  {
    key: 'ELEARNING_CONTENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning content capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_ONBOARDING_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [
      'ELEARNING_ENABLED',
      'ELEARNING_CONTENT_ENABLED',
      'ELEARNING_ASSIGNMENT_ENABLED',
      'ELEARNING_ASSESSMENT_ENABLED',
      'ELEARNING_MEDIA_ENABLED',
    ],
    conflictsWith: [],
    danger: 'medium',
    purpose: 'Default OFF. Enables scheduled onboarding training assignments for eligible new hires in configured organizations.',
    source: 'packages/core-backend/src/elearning/onboarding-flag.ts#isElearningOnboardingEnabled',
  },
  {
    key: 'ELEARNING_ASSIGNMENT_RESULTS_EXPORT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED', 'ELEARNING_ASSIGNMENT_ENABLED'],
    conflictsWith: [],
    danger: 'medium',
    purpose: 'Default OFF. Enables private export of a complete authorized assignment roster and its pinned course-version results to a system-managed multitable. Existing shares and API tokens cannot open the export.',
    source: 'packages/core-backend/src/elearning/assignment-results-export-flag.ts#isElearningAssignmentResultsExportEnabled',
  },
  {
    key: 'ELEARNING_ASSIGNMENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning assignment capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_ASSESSMENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning assessment capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_INCENTIVE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning incentive capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_ANALYTICS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning analytics capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_MEDIA_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'E-learning media capability gate. Default OFF; exact literal \'true\' only. Independent env read; product surface still requires ELEARNING_ENABLED.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts:21-26',
  },
  {
    key: 'ELEARNING_WATCH_CHALLENGE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [
      'ELEARNING_ENABLED',
      'ELEARNING_CONTENT_ENABLED',
      'ELEARNING_MEDIA_ENABLED',
    ],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'L6 watch-challenge gate. Default OFF; exact literal \'true\' only. The route and runtime additionally require the master, content, and media gates, and disabled mode remains byte-compatible with ordinary verified watch progress.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_WATCH_CHALLENGE_ENABLED',
  },
  {
    key: 'ELEARNING_ENROLLMENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [
      'ELEARNING_ENABLED',
      'ELEARNING_CONTENT_ENABLED',
    ],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Online self-study enrollment gate. Default OFF; exact literal \'true\' only. Enrollment records learner intent but never grants course access or creates assignment effects.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_ENROLLMENT_ENABLED',
  },
  {
    key: 'ELEARNING_GRADE_SHARING_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED', 'ELEARNING_ASSESSMENT_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose: 'Default OFF. Allow grade table owners to grant named organization members viewer or editor access.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_GRADE_SHARING_ENABLED',
  },
  {
    key: 'ELEARNING_ASSIGNEE_PINYIN_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose: 'Enables full pinyin and initials for names in the authorized e-learning assignee directory. Default OFF.',
    source: 'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_ASSIGNEE_PINYIN_ENABLED',
  },
  {
    key: 'ELEARNING_AUDIENCE_SCAN_TIMEOUT_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default 5000; unset / blank / anything but a plain integer 0..2147483647 after trimming = 5000; 0 = no scan timeout; any other value is clamped to DB_QUERY_TIMEOUT (pool client-side query timeout, default 30000) minus 1000 ms, so the server cancels before the pg client timer does)',
    dependsOn: ['ELEARNING_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Issue #6175: statement timeout for the e-learning audience catalog scan (listElearningAudienceCourseMatches, the self-study half of GET /api/elearning/me/courses). The scan reads every active scope rule of the org before the 10,000-rule cap applies, and stale planner statistics right after a bulk import can make one scan take tens of seconds. Applied as a transaction-local setting (set_config(..., true), the function form of SET LOCAL) for that one statement inside the learner-list transaction, and put back right after the scan; it never stays on the pooled connection. Read on every scan: a plain integer of milliseconds from 0 to 2147483647 after trimming; unset, blank, negative, decimal, exponent, hex or signed values fall back to 5000. 0 = no scan timeout: no statement is issued and the connection's own statement_timeout (DB_STATEMENT_TIMEOUT for the main pool) applies as before. On query_canceled (SQLSTATE 57014) the scan is not retried, one values-free warn line `elearning_audience_scan_canceled` {orgId, scanTimeoutMs} is logged, and the route answers 503 {error: 'unavailable'} like every other audience failure. Not a gate: nothing turns on or off, and the default is the intended state. danger=low: too low a value makes the learner course list answer 503 on large catalogs; a value above the connection's own statement_timeout raises the server-side bound for this one statement. No-op unless the e-learning surface is mounted (ELEARNING_ENABLED).",
    source: 'packages/core-backend/src/services/elearning-audience-resolver.ts#resolveElearningAudienceScanTimeoutMs',
  },
  {
    key: 'DINGTALK_TODO_MIRROR_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // isDingTalkTodoMirrorEnabled(): `String(env[...] ?? '').trim().toLowerCase() === 'true'`
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Master gate for the DingTalk approval-todo ONE-WAY mirror (plan B, #5772/#5768). Default OFF; \'true\' after trimming, case-insensitive (isDingTalkTodoMirrorEnabled: String(env).trim().toLowerCase() === \'true\'), so \'TRUE\', \'True\' and \' true \' are ON too, while unset, blank, \'false\', \'1\' and \'yes\' stay OFF. The sink (both the live eventBus leg and the durable consumer leg) checks this flag FIRST and writes nothing to dingtalk_todo_mirrors when it is off — both legs stay inert. The delivery WORKER (the only code that talks to the DingTalk API) is additionally gated: it is only ever constructed/started in index.ts when this flag is on AND NODE_ENV!==\'test\' AND !VITEST. Danger=medium, not high: an outbound convenience with its own idempotent ledger (ON CONFLICT DO NOTHING on org_id+source_key) — a missing/misconfigured mirror loses no platform state (the durable consumer keeps ACKing regardless).',
    source: 'packages/core-backend/src/integrations/dingtalk/todo-mirror-flag.ts:20,23; packages/core-backend/src/services/dingtalk-todo-mirror-service.ts:15; packages/core-backend/src/services/dingtalk-todo-mirror-worker.ts:25; packages/core-backend/src/index.ts:3924,3943,3959',
  },
  {
    key: 'DINGTALK_TODO_MIRROR_INTERVAL_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default 30000 = 30s; floored at 5000 = 5s via Math.max)',
    dependsOn: ['DINGTALK_TODO_MIRROR_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Poll interval for the DingTalk todo-mirror delivery worker\'s setInterval tick (runBatch). Number(process.env...) || 30_000 then Math.max(5_000, ...): an unset/blank/non-numeric value falls back to the 30s default, and any in-range or larger value is honoured verbatim — only a value below 5000 gets clamped up to the 5s floor. No-op unless DINGTALK_TODO_MIRROR_ENABLED is active (the worker is never constructed otherwise).',
    source: 'packages/core-backend/src/index.ts:3948',
  },
  {
    key: 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "DingTalk work-notification credential resolution anchored to the recipient's directory integration (work-notification-settings.ts readDingTalkMessageConfigFromRuntime; callers: the attendance notification delivery worker, the automation executor's DingTalk person-message and approval-card sends, the todo-mirror worker). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). Off: resolution is byte-identical to before the switch existed — a complete env triple (DINGTALK_APP_KEY|DINGTALK_CLIENT_ID, DINGTALK_APP_SECRET|DINGTALK_CLIENT_SECRET, DINGTALK_AGENT_ID|DINGTALK_NOTIFY_AGENT_ID) is used without reading the integration row, otherwise each field is env-then-stored, and failures keep their text and ledger position. On, for a call that names an integration: the row is always read and must be active; when the env app key equals the row's app key the env values override field by field (the pre-switch per-field behaviour) and an env Agent ID that is used must be 1-32 digits; otherwise the row's own appKey/appSecret/workNotificationAgentId are used as a whole; a missing, inactive or incomplete row, or a malformed env Agent ID, raises a typed values-free DingTalkMessageConfigError instead of borrowing fields from the other source; baseUrl follows the chosen source. On, for a call that names no integration: unchanged apart from the same env Agent ID shape check. On, in the automation executor: a person message resolves the configuration of every recipient group before the first send (a configuration failure sends to nobody; a later network failure is still a partial delivery); the approval card is not sent at all (no claim, no card-delivery row, no DingTalk call, interactive or OA path, env URL set or not) when the assignee's integration is missing or not active, and otherwise reads its public URL from env or the assignee's own active integration (never another integration's stored URL), after the assignee is known, and resolves the work-notification card credentials before the outbound claim and the card-delivery row. The admin test/save Agent ID path and the runtime-status face do not read this switch. danger=high: ON changes which DingTalk app sends work notifications to a recipient whose integration app differs from the env app, and turns some mixed configurations that send today into explicit failures (attendance: non-retryable, row failed; todo mirror: retried then failed; automation: the step fails).",
    source: 'packages/core-backend/src/integrations/dingtalk/integration-scoped-credentials-flag.ts#isDingTalkIntegrationScopedCredentialsEnabled',
  },
  {
    key: 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Directory integration capability surface: GET and PATCH /api/admin/directory/integration-capabilities/:integrationId and the capability services behind them. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). Off: both routes answer 404 after the administrator check and the services issue no statement. On: the two capability tables are read after a non-throwing existence probe, GET shows each capability's stored state, governance and reason, and PATCH lets a platform administrator change the stored state under a revision check, with a history row in the same transaction. PATCH can turn a capability on only where the provider registry governs it as gated; the production registry governs every capability of its one provider as legacy, so every request to turn one on is refused, turning one off changes nothing, and both tables stay empty. Apply the migration before turning it on; every replica must carry the same value. danger=low: no existing path reads the capability tables, so the switch changes what an administrator can see and nothing else, and under the production registry PATCH stores nothing; it is not an authorization input.",
    source: 'packages/core-backend/src/integrations/directory-integration-capabilities-flag.ts#isDirectoryIntegrationCapabilitiesEnabled',
  },
  {
    key: 'USER_NOTIFICATION_PREFERENCES_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "User notification endpoints and preferences: GET/POST/DELETE /api/me/notification-endpoints and GET/PATCH /api/me/notification-preferences, and the reads and writes of user_notification_endpoints and user_notification_preferences. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF); read on every call. Off: every route answers 404 after authentication and the two tables are not queried. On: a user can make an endpoint from a proof they already hold (a directory link on a named connection; a request carries no recipient identifier, and the address is derived again whenever it is needed and never stored), revoke it, and set a preference per topic (on or off, a primary and a backup endpoint, quiet hours). This switch alone sends nothing. The delivery components additionally require EXTERNAL_NOTIFICATION_DELIVERY_ENABLED, effective connection capability and current verification evidence; the user test-send route and the administrator verification wrapper are available only behind their gates. Business notification consumers do not read these preferences yet. Apply the migration before turning it on; every replica must carry the same value. danger=medium: the routes write rows that belong to the caller and widen no authorization.",
    source: 'packages/core-backend/src/notifications/notification-flags.ts#isUserNotificationPreferencesEnabled',
  },
  {
    key: 'EXTERNAL_NOTIFICATION_DELIVERY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "External notification test sends for an active endpoint owned by the authenticated user, and administrator send-level notification verification. POST /api/me/notification-endpoints/:id/test requires confirm and an idempotency key. POST /api/admin/directory/notification-verification records token/send verification evidence. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). The service refuses OFF with 409 NOTIFICATION_DELIVERY_DISABLED and invokes no sender. User test sending also requires USER_NOTIFICATION_PREFERENCES_ENABLED, DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED and TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED, effective connection capability, current verification evidence and a configured adapter. Administrator token verification does not send a message; its send level additionally requires this delivery switch. Apply the notification verification/test-send migration first. The service applies per-user and per-connection limits and a durable idempotency key; an interrupted send is never automatically sent again. Personal approval reminders and outcomes also require this switch and a separately enabled approval channel. Both approval channels enforce the two prerequisites of this switch. danger=high: outbound messages to individual users; every replica must carry the same value.",
    source: 'packages/core-backend/src/notifications/notification-flags.ts#isExternalNotificationDeliveryEnabled',
  },
  {
    key: 'APPROVAL_PERSONAL_DINGTALK_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF. Only the exact literal 'true' selects DingTalk for personal reminders and final outcomes of native approvals. Apply the approval_personal_notices migration first. Delivery requires a unique directory binding for the active member of the approval organization, notification capability and current verification for that application. If both approval channels are on, DingTalk takes precedence even when delivery is unavailable. No fallback to WeCom. Enabling external delivery requires separate owner approval.",
    source: 'packages/core-backend/src/services/approval-personal-policy.ts#approvalNoticeChannel',
  },
  {
    key: 'APPROVAL_PERSONAL_WECOM_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'],
    inactiveWhen: { key: 'APPROVAL_PERSONAL_DINGTALK_ENABLED', values: ['true'] },
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF. Only the exact literal 'true' selects WeCom for personal reminders and final outcomes of native approvals, and only while the DingTalk approval switch is off. Apply the approval_personal_notices migration first. The self-built application and directory must belong to the same enterprise and identify one active member in the approval organization. Changing channels never redirects queued notices. Enabling external delivery requires separate owner approval.",
    source: 'packages/core-backend/src/services/approval-personal-policy.ts#approvalNoticeChannel',
  },
  {
    key: 'APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Approval-routing source requirement for organisations that have two or more active pull-type directory sources (provider other than 'local', status 'active', de-duplicated by provider and corp id; the local directory is never counted) and no approval_routing policy. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF); read on every call. Off: routing resolution and the legacy integration write paths (creating an integration, the generic integration save) are byte-identical to before the switch existed. Two rules do not depend on this switch: an approval_routing policy cannot be cleared while the organisation has two or more active pull sources, and an entry that adds a pull source of a further provider is always checked. Turning the switch off again leaves both in force. On: for a requester with a linked directory account in such an organisation the routing resolution does not pick a source and fails closed with a typed, values-free error instead of choosing one, and the legacy integration write paths (creating a second pull source, setting a non-active pull source active) refuse until the organisation has a policy. danger=high: ON changes the outcome of approval creation for organisations that are already in the multi-source, no-policy state; run the read-only census for such organisations and set their policies before turning it on. Before turning it on, two read-only counts must be zero in the environment: linked active accounts under pull-type sources that are not active, and groups of rows of one external enterprise in which a row is unverified or the applications differ. Take both again right after turning it on, and after every manual sync, link or admission on a pull-type source that is not active, every second row created for one enterprise, and every policy clear.",
    source: 'packages/core-backend/src/directory/pull-source-rule.ts#isApprovalRoutingRequirePolicyEnabled',
  },
  {
    key: 'MULTITABLE_BUSINESS_TIMEZONE',
    type: 'enum',
    activationValue: "an IANA timezone id, e.g. 'Asia/Shanghai' (trimmed); unset / blank / any id Intl rejects = 'Asia/Shanghai'",
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "客户反馈 2026-09-24 #4c (ruling PR #6074): the instance business timezone multitable date-times are DISPLAYED and PARSED in on the web — never the browser's local zone. Storage is unchanged (UTC instants); only the wall clock a person sees/types changes. Echoed as `businessTimezone` on GET /api/multitable/context and /form-context; a dateTime field's own non-UTC property.timezone still wins. Not a gate: nothing turns on or off, and the default (Asia/Shanghai) is the intended state for a China deployment, so leaving it unset needs no action. An invalid value is logged once (without echoing it) and falls back to the default.",
    source: 'packages/core-backend/src/multitable/business-timezone.ts#resolveMultitableBusinessTimezone',
  },
  {
    key: 'MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "客户反馈 2026-09-24 #4a: operator switch for the WRITE leg of the managed-table display-name relabel (「把系统表的英文表头改成中文」, stock-prep 数据来源与体检). Default OFF; exact literal 'true' only (no trim, no case folding). Off: the dry run still works (it writes nothing), the plugin route answers 409 MANAGED_TABLE_RELABEL_APPLY_DISABLED, and the host primitive itself refuses the write leg (409 MULTITABLE_RELABEL_APPLY_DISABLED) before any statement — enforced at the one place that writes, not only in the route. On: stock-prep:admin (or platform admin) may rename still-English managed-table columns and sheet names to their template Chinese names, compare-and-set, only after a preview whose planDigest the apply must match. Danger=medium: it renames the customer's production managed tables (field renames are revertible from the config history; sheet renames are recorded but not revertible there), and while an apply runs, record inserts to that sheet wait for it to commit.",
    source: 'packages/core-backend/src/multitable/object-display-name-relabel.ts#isManagedTableRelabelApplyEnabled',
  },
  {
    key: 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "一个项目一张备料表 (ADR adr-stock-prep-project-sheets-20261008, register R-35, slice S1): the operator switch for per-project stock-preparation sheets. Default OFF; exact literal 'true' only (no trim, no case folding), read PER REQUEST (no restart). Off: the three project-sheet routes (GET/POST …/projects/:projectNo/target, GET …/project-targets) answer 404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED with zero IO, and every table-action route resolves the deployment env `action.target` byte for byte as before S1. On: (1) a 拉取人员 (stock-prep:pull) may CREATE one managed sheet per business project from the frozen template through the POST route — the named R-11 exception — with the objectId and sheet id derived server-side, an empty closed body, a 200-row-per-tenant cap and an audit row; (2) every stock-prep read and write (dry-run, apply, large-BOM, reconcile, mvp-persist, conflict-policies, carry, export, handoff advance, board) resolves its SHEET from the project registry (migration 087) by projectNo instead of from the env target — an unregistered project is 409 STOCK_PREPARATION_PROJECT_ABSENT, an archived one 409 STOCK_PREPARATION_PROJECT_ARCHIVED on writes, and conflict-policies without ?projectNo= is 400; (3) the tenant wall runs on the resolved sheet on routes that never ran it before; (4) the apply sandbox gate admits the registered project sheet only while the deployment's own env target objectId is already allowlisted (Q6: inherits the sandbox authorization, cannot widen it). The HOST reads it too, per request with the same exact literal (packages/core-backend/src/multitable/stock-preparation-manual-rows-gate.ts#stockPrepProjectSheetsEnabledForManualRows; ADR adr-stock-prep-manual-rows-20261030 §3.2 condition 5): off, the manual-row create routes (POST …/sheets/:sheetId/manual-rows, POST …/records/:recordId/manual-copy) refuse with 409 STOCK_PREP_MANUAL_ROWS_UNAVAILABLE reason project_sheets_off before any write, and /context reports the manual-row block as unavailable/project_sheets_off — editing, deleting and restoring an existing manual row do not read it. Danger=high: it CREATES managed tables on the customer's instance (one per project, capped) and it CHANGES WHERE PULLS WRITE. Switching it off again does NOT restore pre-S1 behaviour for a deployment whose projects were pulled into project sheets: every route goes back to the old mixed env sheet, where #5860's one-sheet-one-project guard refuses every project but one (ADR §8: 关开关 = 停用拉取). The project sheets and their data stay; switching back on restores them. PRECONDITION (fix round 1, 2026-10-09): the switch must NOT be turned on before slice S2 — the customer-pack reinstall onto the project sheets and the manifest controls for the three routes — is merged; four known limitations are recorded in register R-35.",
    source: 'plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs#stockPreparationProjectSheetsEnabled',
  },
  {
    key: 'MULTITABLE_STOCK_PREP_PROJECT_SHEET_GRANT_ROLE_IDS',
    type: 'list',
    activationValue:
      'comma-separated role ids, each `stock-prep` or `stock-prep_<x>` and existing (trimmed, de-duplicated); UNSET/EMPTY ⇒ no grant is written (G2: an admin grants by hand)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "一个项目一张备料表 G1 (ADR §2 Q7, addendum A.6, register R-35): the SERVER-CONFIGURED roles that receive `spreadsheet:write` on every project sheet at create time (and on an idempotent create replay), through the host's narrow grant port (multitable/plugin-scope.ts grantSheetRoleWrite → services/stock-preparation-project-sheet-grants.ts). Without it a 拉取人员 creates a sheet the floor cannot open (no grant row, no global multitable:read). Bounded by the host, not by this value: role subjects only, every id inside the `stock-prep` role namespace and existing (a foreign or unknown role refuses the whole grant), the level is the literal spreadsheet:write (never read — intersection mode would lock the floor out of entering values — never admin), ADD-ONLY (ON CONFLICT DO NOTHING, no revoke, no downgrade), only on a sheet the plugin object registry records as this plugin's and this project's with the project-sheet objectId shape; every landed grant that changes the role's level writes a meta_config_revisions row (a role already holding admin gets the write row and no history row). Only read while MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED is on (the create route is 404 otherwise), but NOT modeled as dependsOn: isActivated() is false for every non-boolean spec, so a requires rule keyed off this list would never fire and would only mislead a reader of the status line. Danger=high: it is an authorization write — table-level spreadsheet:write also opens field and view management on that one sheet (the level the floor already holds on today's sheet; ADR §11.7 records the cost).",
    source: 'plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs#resolveProjectSheetGrantRoleIds',
  },
  {
    key: 'MULTITABLE_COPY_SHEET_SYNC_MAX_ROWS',
    type: 'numeric',
    activationValue: 'numeric row count (default 2000; unset / blank / non-integer / < 1 = 2000; capped at 50000 = XLSX_MAX_ROWS)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "「复制数据表（含数据）」(design-lock ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md CS-15 / §7.5): the SYNCHRONOUS copy row cap N. A source sheet with more than N live rows is refused 413 COPY_TOO_LARGE before any write (the S3 async job is the path above N and is not built yet). Number(env) parsed once per request via resolveCopySheetSyncMaxRows: unset/blank/non-integer/<1 fall back to 2000, anything above 50000 is clamped to 50000 (the ADR's absolute ceiling, = XLSX_MAX_ROWS). Not a gate: nothing turns on or off; the default covers the customer table (1239 rows). Raising it lengthens one synchronous transaction that holds the source sheet row lock + every participating sheet fence for its duration.",
    source: 'packages/core-backend/src/multitable/copy-sheet-limits.ts#resolveCopySheetSyncMaxRows',
  },
  {
    key: 'TASKS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    // ASSUMPTION(task-m4): [own-28] danger raised from low: turning this on now depends on a
    // migration that is not applied yet. The purpose names all four route prefixes it mounts.
    danger: 'medium',
    purpose:
      'Mounts the task routes: /api/tasks (P0-A/P0-B), /api/task-settings, /api/task-lists and /api/task-groups (M4). Default OFF; the router factory returns null unless the value is the exact string true, so disabled mode registers none of them. An identical exact-true predicate (packages/core-backend/src/tasks/feature-flag.ts#isTasksEnabled, pinned equal to the mount check by tests/unit/tasks-feature-flag.test.ts) sets the session feature `tasks`: while OFF the web client shows no 任务 top-bar entry or pending badge, /tasks redirects to the home path, and the web client issues no /api/tasks request (with the build-time development feature override off, as in production builds). Since M4 PR-3a the task routes read task_list_items, task_list_members and task_user_settings, so any environment that sets this to true must have the M4 migration (zzzz20261009130000_create_task_m4_tables) applied; without it the task routes answer 500. Since M4 PR-3b it is also a prerequisite of the task scheduler and its notification delivery worker (TASKS_SCHEDULER_ENABLED, TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED): while this is not the exact string true neither of them starts, whatever their own values.',
    source: 'packages/core-backend/src/routes/tasks.ts#tasksRouter; packages/core-backend/src/tasks/feature-flag.ts#isTasksEnabled',
  },
  // M4 PR-3b (design docs/development/task-m4-pr3b-backend-design-20261001.md §9.2; design lock §10 P1
  // flags, gate 18). The three entries carry `dependsOn` as documentation only and no `rules`
  // (ASSUMPTION(task-m4): [own-3b-22]); whether they become `requires` rules is owner question §13-Q19.
  // Items the owner ruled on 2026-10-07 read RULED(2026-10-07); the rest stay ASSUMPTION(task-m4).
  // Items are cited by id only. Draft PR: not merged, not on staging.
  {
    key: 'TASKS_SCHEDULER_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['TASKS_ENABLED'],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Task scheduler loop (M4 PR-3b design §6). Default OFF; exact literal 'true' only (no trim, no case folding). The scheduler is constructed and started only when this flag AND TASKS_ENABLED are both the exact string true and the database pool exists. Each tick takes the tasks-scheduler:leader advisory lock in a dedicated transaction; the tick that holds it runs the single-task reminder scan and the daily digest scan, and after that transaction commits runs the delivery loop when TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED is on. Both scans write outbox rows only while this flag, the worker flag and the DingTalk channel flag are all on (ASSUMPTION(task-m4): [own-3b-01]) and only for orgs that have an active DingTalk integration row ([own-3b-13]); otherwise the loop runs and writes nothing. Tick interval: TASKS_SCHEDULER_INTERVAL_MS, a numeric knob (default 60000 ms, clamped to 5000..3600000 ms) and not a switch. Prerequisites wherever this is on: TASKS_ENABLED on and the M4 migration (zzzz20261009130000_create_task_m4_tables) applied. M4 has no hard delete and no purge job, so outbox rows are kept; the retention period is decided later (RULED(2026-10-07): [R13]). Not a session feature; not read by the web client.",
    source: 'packages/core-backend/src/services/task-notification-flags.ts#isTasksSchedulerEnabled',
  },
  {
    key: 'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['TASKS_ENABLED', 'TASKS_SCHEDULER_ENABLED'],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Task notification delivery worker (M4 PR-3b design §7). Default OFF; exact literal 'true' only. Registers the delivery job with the task scheduler; the job runs only after a tick's leader transaction has committed, so it runs only where TASKS_SCHEDULER_ENABLED (and TASKS_ENABLED) are on. The worker claims due outbox rows whose channel is registered (FOR UPDATE SKIP LOCKED, batch lease), writes a row to `sending` immediately before its single external send, and ends each claimed row as sent, retrying, failed, skipped or outcome_unknown; a `sending` row whose lease expires is swept to outcome_unknown and is never re-sent (ASSUMPTION(task-m4): [own-3b-04]). With no channel flag on the registered channel list is empty and a claim selects zero rows. Every lookup is bound to the delivery row's org_id; there is no default org. Prerequisites wherever this is on: TASKS_ENABLED on and the M4 migration (zzzz20261009130000_create_task_m4_tables) applied. M4 has no hard delete and no purge job, so outbox rows are kept; the retention period is decided later (RULED(2026-10-07): [R13]).",
    source: 'packages/core-backend/src/services/task-notification-flags.ts#isTaskNotificationDeliveryWorkerEnabled',
  },
  {
    key: 'TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['TASKS_ENABLED', 'TASKS_SCHEDULER_ENABLED', 'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "DingTalk work-notification channel for task notifications (M4 PR-3b design §8), the only code in the task line that sends to an external service. Default OFF; exact literal 'true' only. Registers the channel `dingtalk_work_notification`. The producer and the two scheduler scans write outbox rows only while this flag, TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED and TASKS_SCHEDULER_ENABLED are all on (ASSUMPTION(task-m4): [own-3b-01]), and only for orgs that have an active DingTalk integration row ([own-3b-13]). The recipient's DingTalk identity is resolved through the org-bound directory tables of the delivery row's org, and the app credentials for the send are read from that same integration row only ([own-3b-19]); the integration's baseUrl must be https with host oapi.dingtalk.com or a .dingtalk.com subdomain ([own-3b-21]). Outbox rows hold ids and enum values only; title and body are rendered at send time. Prerequisites wherever this is on: TASKS_ENABLED on and the M4 migration (zzzz20261009130000_create_task_m4_tables) applied. danger=high: outbound messages to employees.",
    source: 'packages/core-backend/src/services/task-notification-flags.ts#isTaskDingTalkWorkNotificationEnabled',
  },
  {
    key: 'TASKS_SCHEDULER_INTERVAL_MS',
    type: 'numeric',
    activationValue:
      'numeric ms (default 60000 = 60s; unset / blank / anything but a plain non-negative integer after trimming = 60000; otherwise clamped to [5000, 3600000] = [5s, 1h = half the reminder scan window])',
    dependsOn: ['TASKS_SCHEDULER_ENABLED'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Tick interval of the task scheduler loop (M4 PR-3b design §6.6, §9.1). Read once at start-up through resolveTaskSchedulerIntervalMs: the value must be a plain digit string after trimming and a safe integer; unset, blank, signed, decimal, exponent, hex or unit-suffixed values fall back to 60000. The result is clamped to [5000, 3600000]; the ceiling is half the reminder scan window W, which keeps W >= 2 x interval so that one missed tick plus timer lateness still lands inside W (design §6.2), so 0 reads as 5000 and 86400000 as 3600000. The scheduler constructor validates the value it receives against the same range instead of clamping it. Not a gate: nothing turns on or off, and the default is the intended state. Inert unless TASKS_SCHEDULER_ENABLED (with TASKS_ENABLED) constructs the scheduler. Registered as a numeric knob although the PR-3b design (§9.1, ASSUMPTION(task-m4): [D3]) left it out of this manifest: AGENTS.md registers every new env knob here, and the other numeric knobs in this file follow the same rule.',
    source: 'packages/core-backend/src/services/task-notification-flags.ts#resolveTaskSchedulerIntervalMs',
  },
  {
    key: 'APPROVAL_CC_UNREAD_BADGE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Test report 2026-10-08 T3 (being CC'd shows no prompt). Default OFF; exact literal 'true' only (no trim, no case folding). On: the approval center's 抄送我的 tab shows an unread-CC badge and a per-row dot, from GET /api/approvals/cc-unread-count and the list's per-row ccUnread, both built on one predicate: unread when the viewer has no approval_reads row at or after the newest CC row targeting them. Off: that endpoint answers 404 APPROVAL_CC_UNREAD_BADGE_DISABLED before any query, the list issues no extra query and its rows carry no new key, and the web (session feature approvalCcUnreadBadge) issues no count request. No DDL, no new realtime event, nothing added to the pending/todo counts or their socket events (todo-center lock B). Rollout effect, an owner choice at enablement: historical CC rows count by the same rule, so on the first load every CC a person was never shown since it arrived counts as unread. danger=low: read-only; one count query per approval-center load or tab switch and one id-scoped query per 抄送我的 page.",
    source: 'packages/core-backend/src/services/approval-notify-badge-flags.ts#isApprovalCcUnreadBadgeEnabled',
  },
  {
    key: 'APPROVAL_MINE_OUTCOME_BADGE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Test report 2026-10-08 T6 (a requester gets no prompt when their request is rejected). Default OFF; exact literal 'true' only (no trim, no case folding). On: the approval center's 我发起的 tab shows a new-outcome badge and a per-row dot, from GET /api/approvals/mine-outcomes/unseen-count and the list's per-row outcomeUnseen, both built on one predicate: the viewer's own request is in a terminal status, the newest audit row that moved it into that status was written by someone else, and the viewer has no approval_reads row at or after that row. Self-decided outcomes (own withdrawal, own rejection or approval) are never badged. Off: that endpoint answers 404 APPROVAL_MINE_OUTCOME_BADGE_DISABLED before any query, the list issues no extra query and its rows carry no new key, and the web (session feature approvalMineOutcomeBadge) issues no count request. No DDL, no new realtime event (a requester receives no frame when someone else decides; the badge refreshes on the next load or tab switch), nothing added to the pending/todo counts or their socket events (todo-center lock B). Rollout effect, an owner choice at enablement: historical outcomes count by the same rule, so on the first load every finished request whose outcome its requester never opened afterwards counts as new. danger=low: read-only; one count query per approval-center load or tab switch and one id-scoped query per 我发起的 page.",
    source: 'packages/core-backend/src/services/approval-notify-badge-flags.ts#isApprovalMineOutcomeBadgeEnabled',
  },
  {
    key: 'STOCK_PREP_MEMBERS_PAGE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "备料「成员与权限」(ADR adr-stock-prep-project-sheets-20261008 §11.4–11.6, slice S5b, register R-39): the operator switch for the /stock-prep workbench's members page. Default OFF; exact literal 'true' only (no trim, no case folding), read PER REQUEST by the four plugin routes (…/stock-preparation/members, …/members/custom-roles, …/members/custom-roles/:roleId, …/members/custom-roles/:roleId/project-targets) AND by the host's narrow members port (packages/core-backend/src/services/stock-preparation-members.ts#stockPrepMembersPageEnabled), each of which answers 404 STOCK_PREP_MEMBERS_PAGE_DISABLED before any IO while it is off — after the plugin's WORKBENCH_ADMIN gate. Off, the web hides the 「成员与权限」 rail item and guards its ?tab=members deep link (both follow the read's answer), so the page is invisible. On: a platform admin or the ADMITTED stock-prep delegated admin (role stock-prep_admin with a stock-prep department / member-group scope; otherwise 403, or 403 ROLE_DELEGATION_SCOPE_REQUIRED) may create and edit server-generated stock-prep_c_<8 hex> roles carrying only stock-prep:read / :operate / :pull (any other code 400; never stock-prep:admin; never an _admin id or a built-in), within the grantor's own current codes (and, for a delegated admin, only while every member of the role is inside their delegated scope; at most 100 custom roles), and add project sheets of their own tenant to such a role through the G1 grant port (add-only, spreadsheet:write, only sheets the grantor can fully write; the project-sheet add also needs MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED, not modeled as dependsOn because the other three routes do not need it). Every change writes an audit row in the admin-users delegation shape. Appoint / revoke / admission use the existing /api/admin/role-delegation routes regardless of this switch. Danger=high: authorization writes (roles, role_permissions, sheet grants) by a non-platform administrator. Locking while ON (owner ruling 2026-10-10, lock only the role being written): there is NO table lock — a custom-role write locks the custom role's own row FOR UPDATE (a create takes a stock-prep-only advisory lock instead, for the 100-role cap) plus FOR SHARE on the grantor's own authority rows (memberships, role codes, direct codes, member groups, admission, delegation scope and, for a project-sheet add, their existing grants on the named sheets); every in-lock check runs on the transaction's own connection, and the 5 s lock_timeout bounds only THIS port's own waits (409 STOCK_PREP_MEMBERS_BUSY on expiry), never the wait it imposes on another session. What other sessions see: a write that touches neither the role being written nor the grantor's own authority rows is not blocked directly by this write's locks (it can still queue behind a blocked session or on the connection pool); while a write holds the written role X's row lock (at most about the in-lock reads, plus for a project-sheet add up to the 15 s budget and one more G1 call), each of these waits on it holding a pool connection: other writes of this port on X (each takes its connection first and then waits, bounded by its own 5 s lock_timeout; an update or rename does not go through the one-add-per-process slot, so about 20 of them fill the default 20-connection pool — measured in review: an unrelated SELECT 1 waited up to about 5.3 s and the add's next G1 call about 3.3 s for a connection), and, with no bound from this port, delegation-route appointments to X and any session acting as a member of X that locks all of that user's roles FOR SHARE (submitting an approval, an approval write-back (FWB) automation, writing a record link); a record-link session first holds the sheet rows it reads FOR SHARE, so a third party that needs one of those sheet rows (e.g. a sheet-permission PUT) is blocked indirectly, and if that sheet is on the add's list only the G1 call's 5 s lock_timeout ends it (409 BUSY); together these waiters can fill the pool, and then every pool user of the server process waits for a connection; a delegated appointment to the role being written waits for that write and then reviews its committed codes; revoking ANY of the grantor's own authority (any role they hold, stock-prep_admin included, whether by a platform admin, a batch unassign or a protected-role delete; any code on a role they hold; a direct code; a member-group membership; their admission or delegation scope; for a project-sheet add, their grant on a named sheet) waits for the in-flight write with no bound from this port — for a project-sheet add that is the in-lock reads, up to the 15 s budget and one more G1 call, and a grantor who keeps overlapping writes can hold such a revoke off until the revoker's own statement timeout. A revoke through the sheet-permission routes (sheet row locked first) on a named sheet the add has not reached is broken only by the G1 call's 5 s lock_timeout: the add answers 409 BUSY, sheets granted before it stay granted, then the revoke lands. That holds only when the revoke deletes an existing grant row of the grantor's (the row lock holds existing rows only): an insert-only downgrade of the grantor (a lower direct level on a named sheet for a grantor with no direct row there, which is what the sheet-permission page's standard PUT does when the grantor's write comes from a role or member group, or a new membership in a member group holding a lower level on that sheet) waits on nothing, and a named sheet the add has not reached yet may still be granted after it (the same outcome as granting first and downgrading second). A G1 call waiting for a pool connection is not a lock wait and no lock_timeout bounds it: if the waiters queued on the same role row (above) fill the pool, the add waits up to the pool connect timeout (10 s by default) and ends in 500, and every other pool user of the server process waits for that time too. Two edits of different custom roles whose grantors each hold the other's role can deadlock; the server breaks it and the losing edit re-runs once (a second deadlock is 409 BUSY). A project-sheet add runs its G1 calls under those locks, each with the same 5 s lock_timeout, starts no further call after a 15 s budget (409 STOCK_PREP_MEMBERS_BUSY, retryable — the grant is idempotent), runs one at a time per server process, and uses more pool connections while its locks are held (each G1 call's own transaction, the plugin's ownership hooks and audit row). OWNER ACCEPTANCE REQUIRED: turning this switch ON is an owner decision that accepts these waits — on revoking the grantor's own authority, on other writes and appointments to the role being written, on approval submissions, FWB automations and record-link writes by its members (and the third parties queued behind them), and on the connection pool they can fill; nothing in this entry records that acceptance.",
    source: 'plugins/plugin-integration-core/lib/stock-preparation-members.cjs#stockPrepMembersPageEnabled',
  },
  {
    key: 'STOCK_PREP_PULL_BATCH_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "批次标识 (pull batch; register R-65; design §7.1): the switch that lets stock-prep pulls stamp the two machine columns 首次批次 / 本次拉取 on a project sheet's NEW rows. Default OFF; exact literal 'true' only (no trim, no case folding), read PER REQUEST by the plugin routes through the lanes helper (plugins/plugin-integration-core/lib/stock-preparation-pull-batch-lanes.cjs#stockPrepPullBatchEnabled), never by the libraries. OFF: zero ledger IO (migration 105's four tables are never read or written), no pull answer carries a pullBatch key (dry-run, apply, large plan / approve / chunk, board), rows created while off land blank and are labelled later by an owner-approved gap pass, the reader still strips both band cells onto a Symbol (hash-neutral: a token minted before an install and an apply after it hash the same rows), and the ADMIN status read …/projects/:projectNo/target/pull-batch still answers from host reads only. ON: on a project sheet whose two band columns are proven present in db mode and whose pull-batch ledger row is resolved (born_empty / backfilled) with no gap rows, the small apply and every large chunk open or join ONE batch per logical pull lazily at the first create and write both cells on created rows only (an ADD that finds its row, an UPDATE, an INACTIVE never write them); a sheet being installed refuses every pull lane 409 STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS; a ledger failure is 503 STOCK_PREP_PULL_BATCH_STORE_FAILED before the first create (a run stop); previews, the board stanza and pilot readiness v3 report the state. ON also admits the owner-gated per-sheet install POST …/projects/:projectNo/target/pull-batch (BI-2; modes install / abort; the typed project number, the plan digest, the attested pull count and an approvalRef; the plan persisted before the first cell write; fill-blank only; a sheet being installed refuses every pull lane; every real run is owner gate O-BI-1 per sheet) and makes NEW project sheets born ready at create (band + landing + a born_empty ledger row, only while the sheet is still empty). OFF: install / abort answer 409 STOCK_PREP_PULL_BATCH_DISABLED before any IO, the install dry_run answers from host reads only, and new sheets are created in the legacy shape (the create answer carries no pullBatchBand key). BI-7 (landed): the three stock-prep:admin settings routes (GET / POST …/pull-batch/settings, the tenant default; POST …/projects/:projectNo/target/pull-batch/settings, one captured sheet's rule / format) answer 404 STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED after their gate and before any IO unless this switch AND MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED are both exactly 'true' (ruling C6: off, the 数据来源与体检 settings panel is invisible); on, they write only the plugin ledger's settings rows, each with its project_fields_update audit row in the same transaction. The host's 人工补充 stamp on manual rows does NOT read it (ruling C10). Danger=high: ON writes two machine columns on customer production sheets; flipping it on a customer host is owner gate O-BI-7.",
    source: 'plugins/plugin-integration-core/lib/stock-preparation-pull-batch-lanes.cjs#stockPrepPullBatchEnabled',
  },
  {
    key: 'MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "备料分批拉取第一期 step 6d-2a — doubled-sheet repair (step-6 design §6.6; register R-91): the operator switch for the repair of a project sheet that holds a component twice (its own root subtree AND a copy nested under another parent). Default OFF; exact literal 'true' only (no trim, no case folding), read PER REQUEST by the plugin routes through the repair library (plugins/plugin-integration-core/lib/stock-preparation-sheet-repair.cjs#stockPrepSheetRepairWriteEnabled), never by the host. OFF: the three stock-prep:admin routes (POST …/projects/:projectNo/target/sheet-repair, GET …/target/sheet-repair/fills-report, GET …/target/sheet-repair/runs) answer 404 STOCK_PREP_SHEET_REPAIR_DISABLED after their gate and before any IO — preview, fills report and run list included — so the whole repair surface is invisible and the repair routes never read or write migration 108's two tables. Pilot readiness v7 (no_open_sheet_repair_run, S6-5b) and the pilot enable's in-lease re-read READ integration_stock_prep_sheet_repair_run whatever this switch says: a run left open while the switch was on still refuses the enable after it is off, and without 108 readiness fails for every project. No other existing route or answer changes. They are also 404 while MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED is off (not modeled as dependsOn: the combination is inert, not illegal). ON: stock-prep:admin (or a platform admin) may preview a retire of a superseded root subtree or the restore of one earlier retire run, read the values-free fills report, and EXECUTE a previewed plan; and may close a run left open after its rows were written with the continuation verify_and_close_run, which verifies every planned row against the run's own backup and writes NO row (its own preview digest and approvalRef). An execute of a recipe is a production write of four machine cells (有效 as the boolean false / true and three RUN stamps; never a human cell, never a batch column) on rows of a customer sheet and needs, each refused before the first write: the typed project number, the preview's planDigest echoed and still equal after the recompute INSIDE the sheet write lease (purpose sheet_repair), an approvalRef, a project that is not governed, and a one-shot claim of that digest (migration 108, PRIMARY KEY: an approved plan runs at most once — 409 STOCK_PREP_SHEET_REPAIR_ALREADY_CONSUMED). Every row is backed up in the run row before the first patch; each patch is host-fenced and version-conditional, and a row that moved stops the run. A sheet whose batch columns are being installed, or whose aborted install still holds its persisted plan or its settings lock, is refused (409 STOCK_PREP_SHEET_REPAIR_INSTALL_IN_PROGRESS) whatever the pull-batch switch says: the repair reads that one row of the batch ledger (migration 105) on every preview and execute of a recipe, and an unwired or unreadable batch ledger is 503 — repair and install windows never interleave. Danger=medium: it writes customer production sheets, bounded by the gates above and undone byte-identically by the restore recipe; turning it ON is owner gate ② per sheet (O6-6: one approvalRef per approved preview digest, the project's pulls paused for the window) and it is turned OFF again when the window closes. The switch is not the approval: an approvalRef is recorded, not verified, so the owner's window is what authorizes a run.",
    source: 'plugins/plugin-integration-core/lib/stock-preparation-sheet-repair.cjs#stockPrepSheetRepairWriteEnabled',
  },
  {
    key: 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // `.trim().toLowerCase() === 'true'` (http-routes.cjs stockPreparationTenantClaimRequired)
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "W4 tenant-claim hard door of the integration plugin (registered 2026-11-11 under register R-91; it predates this registry). Default OFF; the ONE reader is plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationTenantClaimRequired (trimmed, case-folded 'true'), asked per request. OFF: byte-for-byte today's behaviour except the unconditional F3 fix on the confirmation-decisions confirm route (see the reader's comment) — including requireTableActionAccess's legacy integration:* branch, which lets a tenantless platform admin name a tenant (query / params tenantId) and preview AND apply a stock-prep pull into it. ON: assertVerifiedTenantClaim refuses every request whose tenant does not come from the verified token claim — 403 OPERATOR_SCOPE_TENANT_REQUIRED for a claimless token (a tenantless platform admin included, on every carrier), and the contradiction / mismatch refusals — on the three shared entries (the table-action legacy branch, resolveTenantId, resolveAuthUserTenantId) plus the source-preflight route, i.e. the WHOLE integration plugin surface, not only stock-prep. Owner ruling 2026-11-11 (R-91, option A): this flag being on is a PILOT-ENABLE PRECONDITION — pilot readiness v6's check tenant_claim_required (plugins/plugin-integration-core/lib/stock-preparation-pilot-readiness.cjs) passes only while the reader answers true, so no batch-refresh pilot can be enabled while it is off. It gates the enable only: after an enable nothing refuses at run time (only the pilot GET re-lists the id), so removing the flag while a pilot is enabled reopens the legacy path on that pilot sheet (the pilot runbook's stop condition forbids it). Danger=high: turning it on refuses every claimless caller at once — the order is customer-delivery-guide-20260904.md §5-5 (user_orgs, re-issued tenant-bound tokens incl. the daily scheduled pull's, everyone signs in again, then the env line); flipping it on a customer host is a separate owner gate at install time. Rollback is not deleting the line (pm2 keeps a removed key in the running process): set it to =false, restart with scripts/ops/attendance-onprem-start-pm2.ps1, check the key in pm2 env, then delete the line (a list or path key is emptied as a double-quoted single space, never a bare KEY=, which PS 5.1 treats as a deleted line); nothing persists. Steps: customer-delivery-guide-20260904.md §5-5.",
    source: 'plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationTenantClaimRequired',
  },
  {
    key: 'INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH',
    type: 'enum',
    activationValue: "a path to a deploy-local JSON object file (trimmed); unset / blank = no pilot declarations (today's behaviour); set but unreadable / not JSON / not an object = the plugin fails to load (logged), never 'nothing declared'",
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "备料分批拉取 pilot declarations (pre-pilot fix batch 8(f), batch-refresh pre-flip; register R-91): a DEPLOY-FILE key — the env names a JSON object file on the deployment's own machine, read once at plugin activation by readDeployJsonObjectFile into config.stockPreparationPilot, the same reader and fail-closed posture as the customer-pack, ext-field-mapping, B2a-registry and handoff path keys. Default OFF: unset (or blank) omits the key, both declarations read null and pilot readiness answers exactly as before this key existed. The plugin honours two keys of that object and only as the EXACT literal 'not_applicable' (anything else declares nothing): specReadPlanSlot — this deployment's source has no 规格 column to read (readiness spec_read_plan_slot then passes without part.specField); customerPack — this deployment runs without a customer pack (readiness pack_columns_installed then passes only while no ext_ column is declared or installed). It enables nothing by itself: the pilot is still the admin POST behind every readiness check and CONTINUATION_SUPPORT_VERSION. Danger=medium: a declaration is a SITE FACT the owner states (never guessed, O-8 / B-M8); declaring the 规格 slot not applicable on a site whose source does have the column means that column is never read for a pilot project. The four sibling _PATH deploy-file keys are not registered here (pre-existing).",
    source: 'packages/core-backend/src/plugin-runtime-config.ts#resolvePluginRuntimeConfig',
  },
  {
    key: 'VITE_MULTITABLE_RANGE_FILL_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      'Opt-in UI gate for multitable rectangular copy and fill (range select, drag-fill, copy range, paste range; range writes cannot be undone, at most 1,000 cells). Enabled only by the exact build-time string true. Default OFF in Dockerfile.frontend and scripts/ops/build-dingtalk-staging-images.sh. The offline (on-prem) package builds it ON by default (owner decision 2026-10-18, #6079): scripts/ops/multitable-onprem-package-build.sh defaults it to true, accepts only the literal strings true and false, refuses to package a web dist whose baked value differs, and records the value in BUILD_PROVENANCE.json webBuildFlags.',
    source: 'apps/web/src/multitable/utils/grid-range-fill-flags.ts#isGridRangeFillEnabled',
  },
  {
    key: 'ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    // PROPOSED, pending the owner's choice (reviewer finding F3, 2026-10-08): medium because ON lets an
    // employee start a cancellation that, once approved, cancels the leave and returns its balance.
    danger: 'medium',
    purpose:
      "Leave cancel-round product entry (approval change-request lock C v5.9, entry addendum P-1…P-11): the LAUNCH gate of POST /api/attendance/requests/:id/cancel-round, read by the attendance plugin (not by packages/core-backend/src). Default OFF; exact literal 'true' only (no trim, no case folding; '1' / 'yes' / 'TRUE' stay OFF — unlike the plugin's older env flags, it does NOT go through parseBoolean). Off: the launch answers the same 404 body as a never-existing request id, before any read or write. It gates ONLY the launch: the summary read (which reports this flag's state as entryEnabled), the approver decision, the requester's withdraw and the attendance-side pending list are not flag-gated, so a round launched while ON can still be read, decided and withdrawn after it is switched OFF. Read on every call, never cached at module load. danger=medium (PROPOSED, owner to confirm): ON lets an employee start a cancellation of their own approved leave; once the original approvers approve it, the leave is cancelled and its leave balance returned.",
    source: 'plugins/plugin-attendance/index.cjs#isAttendanceCancelRoundEntryEnabled',
  },
  // Attendance org isolation (ADR census-and-adr v3.1 §3.4, slice AOI-0): three switches, all read once at
  // attendance plugin activation. The shadow switch predates this registry (#5064/#5073) and is registered here
  // for the first time; the other two are new.
  {
    key: 'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1',
    type: 'enum',
    activationValue: "'shadow' turns shadow v2 on; unset, blank or 'off' = off; any other value, including the reserved 'enforce', makes plugin activation fail",
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Attendance org isolation shadow v2 (AOI-0): off|shadow, trimmed, enum-strict. Off (default) does nothing at all: no classification, no timer, no run marker, no SQL. Shadow classifies each request on the wired route families in memory (POST /api/attendance/punch and the request approve/reject routes in AOI-0), flushes closed-category counters and a per-activation heartbeat to attendance_session_org_shadow_counters / _runs every 60 s, and tries at most one values-free sample per user x route family x day x category fingerprint x row/subject relation, written to attendance_session_org_shadow_samples on its own connection (never inside a business transaction; no org id is stored; stored rows are unique on the closed membership words, and a sample the unique index absorbs is counted as duplicate, not written). Shadow work never queues for a pool connection: with a waiter queued, any pool occupancy figure unreadable, or fewer than two spare connections it drops the sample or skips the beat; it holds at most two connections at once (one sample, one beat); and every shadow transaction sets a 1 s lock timeout and a 4 s statement timeout, each bounding one statement (worst case about 16 s of bounded statements per shadow transaction). The old attendance_org_resolution_shadow table is no longer written. 'enforce' stays reserved and rejected so ATTENDANCE_SESSION_ORG_ENFORCE_V1 is the only way to enforce. The parse error never repeats the value. danger=medium: shadow adds out-of-band writes and stores user ids in sample rows (reading them is owner gate G8).",
    source: 'plugins/plugin-attendance/index.cjs#activate (parseAttendanceOrgResolutionShadowModeV1 in plugins/plugin-attendance/lib/attendance-org-resolution-shadow.cjs)',
  },
  {
    key: 'ATTENDANCE_SESSION_ORG_ENFORCE_V1',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Attendance org isolation enforcement (AOI-0 registers it; AOI-1..17 wire it; AOI-10 seals it). Default OFF; exact literal 'true' only (no trim, no case folding: ' true' and 'TRUE' stay off). Read once at attendance plugin activation. While the build-complete constant ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE is false (every build before the sealing slice), switching it on makes the attendance plugin refuse to activate, so every attendance route is unavailable; the refusal message names the switch, never its value. Orthogonal to the shadow switch. Core also reads it once when constructing attendance notification jobs. When enabled, reminder and digest enqueues and DingTalk/WeCom deliveries require active membership in the row's org. The other core readers call the same core reader on every use. AOI-8: when an org has no default attendance rule of its own, the core decision trace no longer borrows the default org's rule. AOI-9: POST /api/admin/users with an attendance group or default shift takes the org from the verified session claim only, and answers 403 SESSION_ORG_REQUIRED without one. AOI-12: the approval service refuses approve, reject and revoke on a cancel round over an attendance request with a 409 refusal (its code is minted in the core gate leaf only) unless the attendance cancel-round routes dispatch it through the entry port. AOI-13: a multitable sheet that the plugin object registry attributes to the attendance plugin keeps its capabilities only for a session whose org equals the sheet's owning org, with no administrator exception, and the session-less resolvers grant it nothing; the automation runs API (list, detail, retry, resume) treats a fenced mirror's runs as absent. AOI-14: the same refusal, on any cancel round, when no round row names it as its engine instance (only a direct database write makes that state). AOI-15: the formula taint check counts such a mirror the session's org may not read as unreadable and cross-base (the same-base opt-out does not unmask it) and withholds relation formulas over it and the same-sheet formulas over those, on reads and on write recomputes (in a sheet copy's recompute, lookups and rollups are judged with the copier's verified org; relation formulas over such a mirror are left uncomputed); an AI bulk job on such a mirror answers like an absent job to every session whose org may not read the mirror, the job's creator included. AOI-16: chart data and the automation test-run sample treat a field whose values come from such a mirror like a field the caller cannot see; a field edit, delete, un-create or undelete after which a field that reads a mirror would no longer read it is refused 403 FORBIDDEN, as is a field create whose caller-chosen id the sheet's config history names; these edits hold the sheet's canonical fence first. AOI-17: the same judgement for values that reach a sheet from a mirror through other sheets (lookups, rollups and their filters, relation formulas and their criteria, and formulas over them, however many sheets away); a walk follows only what the judged fields read, loads at most 64 further sheets and counts what lies beyond them as unreadable. Record replies and views of stored rows (a record write's and a form edit's reply, record lists, form context, trash, record and base history and its search, point-in-time, a view footer's counts, filter and search, the people search, manual rows, row handoffs, batch push and webhook deliveries), link displays and record summaries leave such values out; a webhook delivery carries no session org, so it leaves them out for every org. Deleting or un-creating a field whose values come from a mirror answers 403 FORBIDDEN while a field of another sheet reads it, a sheet in the trash included; the owning org removes those readers first (a sheet in the trash is restored first). An undelete counts a field of another sheet that is gone with what it read when it was deleted; on any sheet, an undelete that reads such a field is refused when the other sheet's config history does not hold that field's delete, when the gone fields read each other, or when more than 64 gone fields would have to be resolved, counted over all fields of the sheet the undelete is on. Through the field and config routes, creates, type or property edits, deletes, un-creates and undeletes of link, lookup, rollup and formula fields run one after another across all sheets (one transaction lock), so one can wait behind a long delete, and many waiting ones hold database connections. A saved AI shortcut with a source field that now reads a mirror of any org, directly or through other fields, answers 400 VALIDATION_ERROR for every org. The recovery archive worker carries no session org, so it counts such values as unreadable for every org, and a restore job accepted on a sheet that holds them is abandoned. These core effects (AOI-8, 9, 12, 13, 14, 15, 16 and 17) apply whenever the switch is on, even before the seal: set early, central reject and revoke on attendance cancel rounds answer 409 with no working door, because the plugin is not active. Rollback note: the card update that retires a DingTalk stream card's buttons on this refusal is one way; switching the flag off does not restore them. danger=high: once sealed, it replaces today's selector-or-'default' org resolution with the verified session org and refuses requests without one.",
    source: 'plugins/plugin-attendance/lib/attendance-session-org.cjs#readAttendanceSessionOrgEnforceFlagV1; packages/core-backend/src/attendance/notification-membership.ts#readAttendanceSessionOrgEnforceFlagV1',
  },
  {
    key: 'ATTENDANCE_JOB_ORG_FANOUT_V1',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Attendance scheduled-job org fan-out (ADR §2.6, owner gate G9). Defaults off. The plugin reads the exact literal 'true' once at activation, independently of session-org enforcement. Off limits auto-shift auto-write and the report digest to 'default'. On makes every organization with a rule row eligible. Each enabled job takes the first five orgs in org-id order each tick, with no rotation. Orgs past the fifth go unserved, which can include 'default'. An empty list falls back to 'default'. Both jobs use deployment-wide settings that an attendance admin in any organization can change.",
    source: 'plugins/plugin-attendance/lib/attendance-session-org.cjs#readAttendanceJobOrgFanoutFlagV1',
  },
  {
    key: 'AUTOMATION_CLASSB_OUTBOUND_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "#4196 Class-B outbound two-phase intent/outcome ledger (packages/core-backend/src/multitable/automation-outbound-intent.ts, read by the automation executor's send_webhook / send_email / send_dingtalk_* and by automation-retry-eligibility). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). Off: every send path is byte-identical to pre-slice (no intent row, no classification, no outcome write). On: a rule-driven send first commits a `pending` intent row in meta_automation_outbound_intent with an attempt token and a lease, attempts the send ONCE, then the same attempt records sent / failed / outcome_unknown (token-fenced); a replay of the same identity never resends a sent or ambiguous attempt, never declares a live in-flight attempt dead, re-arms only a definite pre-dispatch failure with exactly one winner, and reports outcome_unknown as a failed step that stops dependents until reconciliation. Requires the zzzz20260716110000 table plus the zzzz20261103120000 attempt-token/lease/target_key migration. danger=high: ON changes which automation sends happen on retry (fail-closed, never a duplicate external effect); it does not by itself enable any external write — the DingTalk/webhook/email transports keep their own gates.",
    source: 'packages/core-backend/src/multitable/automation-outbound-intent.ts#isClassBOutboundEnabled',
  },
  {
    key: 'USER_RECYCLE_SWEEPER_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "User recycle sweeper (packages/core-backend/src/admin/user-recycle-scheduler.ts). Default OFF on purpose: a tick anonymizes identity and the sweeper has no leader election, so it must not start just because the retention window defaults to 30 days. Exact literal 'true' only (no trim, no case folding; unset, false, 1, TRUE, and trailing space stay OFF). Off: startUserRecycleSweeper returns false before any tick, interval, or database call, and the admin UI must not promise automatic purge. On: USER_RECYCLE_SWEEPER_DISABLED=1 and the test-runtime helper remain additional kill switches. A tick anonymizes recycle-bin accounts whose purge_after has passed. Tick failure logs are values-free and do not include Error.message.",
    source: 'packages/core-backend/src/admin/user-recycle-scheduler.ts#startUserRecycleSweeper',
  },
  // ── Automation runtime (AGENTS.md: every env flag is registered here; iPaaS follow-up 2026-11-03) ──
  // Read under packages/core-backend/src/multitable/. AUTOMATION_CLASSB_OUTBOUND_ENABLED is registered by
  // its own PR (#6715) and is deliberately not duplicated here.
  {
    key: 'AUTOMATION_DURABLE_DELIVERY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true, // isDurableDeliveryEnabled(): `String(env ?? '').trim().toLowerCase() === 'true'`
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "P2 durable-delivery master gate: the automation completion→delivery chain runs on the transactional outbox (meta_automation_outbox, migration zzzz20260715120000_create_automation_outbox) drained by the durable dispatch loop. Default OFF; activates on 'true' after trim + lowercase (so ' TRUE ' is ON; '1' / 'yes' stay OFF). Off: the outbox tables are never read or written, no dispatch loop starts, producers emit on the legacy event bus. On: producers of the routed event families (record events, approval completion and task-created events) enqueue in the source-write transaction and SUPPRESS their legacy post-commit emit; the dispatch loop delivers to the consumer adapters booted in index.ts, which call the same handlers the legacy bus subscribers call. The write_approval_form_values automation action fails unless this is on. Startup is fail-closed while ON: if the dispatch loop or the webhook retry scheduler cannot boot, the backend aborts startup instead of running degraded (a loop-less process would strand every outbox row). Which leg delivers is decided by the PRODUCING process's own value. danger=high: ON replaces the delivery path of approval and automation events.",
    source: 'packages/core-backend/src/multitable/automation-durable-delivery.ts#isDurableDeliveryEnabled',
  },
  {
    key: 'AUTOMATION_CLASSA_CLAIM_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "#4196 Class-A same-transaction claim gate for the automation record actions create_record / update_record / delete_record / lock_record. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). Off: every Class-A path is byte-identical to pre-slice (no claim INSERT, no in-transaction probe, no skip), real-fire test runs of rules with a Class-A action refuse TEST_RUN_CLASS_A_PROTECTION_DISABLED, and the Class-A ledger is not consulted as retry evidence. On (and only when the executor has a real transaction): each Class-A action first claims (root execution, action key) in meta_automation_action_applied (migration zzzz20260716100000_create_automation_action_applied) inside the action's own transaction; a duplicate claim rolls back and reports already_applied instead of writing again. ON also lifts the real-fire test-run refusal above, so a test run of such a rule writes live records. danger=high: ON changes whether a replayed automation writes records.",
    source: 'packages/core-backend/src/multitable/automation-execution-ledger.ts#isClassAExecutionClaimEnabled',
  },
  {
    key: 'AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Default OFF, exact literal 'true' only. After logging a final failure of a live automation run, notify the rule creator in the app if they are still an active sheet member. At most one notice per rule per fixed six-hour window, with no external delivery. When OFF, this check adds no queries.",
    source: 'packages/core-backend/src/multitable/automation-service.ts#notifyRuleFailure',
  },
  {
    key: 'AUTOMATION_WEBHOOK_TIMEOUT_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default 5000; clamped to [1000, 30000]; unset or non-integer = default)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "Per-attempt timeout of the automation send_webhook action. Parsed with Number.parseInt(raw, 10) on every send: unset or a value that does not start with an integer uses the default 5000; anything else is clamped to [1000, 30000] (so '500' becomes 1000 and '60000' becomes 30000). DingTalk group/person sends keep their own fixed 5000 ms timeout and do not read this.",
    source: 'packages/core-backend/src/multitable/automation-executor.ts#webhookTimeoutMs',
  },
  {
    key: 'AUTOMATION_WEBHOOK_MAX_RETRIES',
    type: 'numeric',
    activationValue: 'numeric (default 2; capped at 5; unset, non-integer or negative = default)',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Extra attempts of the automation send_webhook action's legacy send loop (attempts = retries + 1). Parsed with Number.parseInt(raw, 10) on every send: unset, a value that does not start with an integer, or a negative value uses the default 2; larger values are capped at 5; '0' means a single attempt. Not read on the Class-B two-phase path (AUTOMATION_CLASSB_OUTBOUND_ENABLED on and an execution identity present), which sends once. danger=medium: every retry re-sends the request to the external URL, so a receiver that is not idempotent can see the same call up to 6 times.",
    source: 'packages/core-backend/src/multitable/automation-executor.ts#maxWebhookRetries',
  },
  {
    key: 'AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "C1/S2 first slice (iPaaS baseline v2.3 §10.3.1): the MANUAL, SYNTHETIC multitable-automation integration preview (POST /api/multitable/sheets/:sheetId/automations/:ruleId/integration-preview and its catalog GET). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF), read on every run and at every admission checkpoint. Off: both routes answer a fixed 404 INTEGRATION_PREVIEW_DISABLED after the existing authentication and sheet-capability gate, before any catalog, provider, compiler or database read, and the panel stays hidden. On: an owner of the rule with canManageAutomation on the sheet scope and live integration authority can run one fixed plan: a host-registered synthetic provider (no network, database, file, env or credential) pages repo fixtures, values pass only through a per-run in-memory store, and the YiDa consumer calls the pure compileYidaLocalDraft in memory; one values-free summary row is written to multitable_automation_executions (triggered_by integration_preview, not retryable). It never sends, prepares/approves/submits a YiDa draft, issues a token or writes a business row, and it is not coupled to any other switch: AUTOMATION_DURABLE_DELIVERY_ENABLED, AUTOMATION_CLASSA_CLAIM_ENABLED, AUTOMATION_CLASSB_OUTBOUND_ENABLED and the INTEGRATION_YIDA_* switches neither open nor widen it (no prefix matching). danger=low: synthetic data only; real reads or sends need separate owner approval.",
    source: 'packages/core-backend/src/integration/automation-synthetic-preview.ts#isSyntheticIntegrationPreviewEnabled',
  },
  // ── R-69 1b-ii (ADR adr-automation-pipeline-bridge-20261103 §7): the four run_integration_job switches. R-69
  // is OPEN; every path they gate is dry-run only; only the first has a read point in 1b-ii.
  {
    key: 'INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "R-69 1b-ii Bridge 1 — the run_integration_job automation action (packages/core-backend/src/multitable/automation-run-integration-job.ts, read by AutomationService.assertRunIntegrationJobAtSave at save and by the executor on EVERY trigger). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). Off: saving a rule that carries the action is refused 403 RUN_ACTION_DISABLED, and an already-saved rule's trigger records skipped(action_disabled) — never a silent success. On: a schedule.cron rule (IANA timezone required) whose creator is bound to exactly one active tenant may run the stock-prep pull DRY RUN per project through the plugin-registered IntegrationRunPort, under a per-project outbound-intent row and a fenced heartbeat job lease (meta_automation_job_leases, migration zzzz20261106111100; action CHECK zzzz20261106111300). Only dry-run jobs exist on this path: applyMode apply_when_ready and the pipeline kind are refused at save whatever any switch says. It does not read, imply or require AUTOMATION_CLASSB_OUTBOUND_ENABLED (the action always writes its intent row) or any other switch. danger=high: ON lets a saved automation rule read the bound tenant's PLM source through the plugin's governed dry-run chain on a schedule (a read, never a write; R-69 must be ruled before it is turned on).",
    source: 'packages/core-backend/src/multitable/automation-run-integration-job.ts#isIntegrationAutomationRunActionEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "R-69 1c Bridge 2 — the integration.run_finished trigger (packages/core-backend/src/core/integration-run-events.ts). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ at the three points the ADR names: the run_integration_job action layer before it emits its per-project summaries (automation-executor.ts), core on receipt (publishIntegrationRunFinished, and again when AutomationService dispatches), and the plugin before it publishes a pipeline-run summary (plugins/plugin-integration-core/lib/integration-run-events.cjs). Off: nothing is published or received; integration.run_finished rules can be saved (trigger CHECK zzzz20261106111500) but never fire. On: one values-free summary per job (one project of a stock-prep pull, one api/manual/replay pipeline run) is routed — inside the run's tenant, by job — to the enabled integration.run_finished rules, whose default alert set has skipped and not held; with AUTOMATION_DURABLE_DELIVERY_ENABLED it rides routing manifest v4 (consumer integration-run-trigger). It does not read, imply or require INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED or any other switch. danger=medium: ON routes job summaries into automation rules (alerts: outbound messages to the configured destinations).",
    source: 'packages/core-backend/src/core/integration-run-events.ts#isIntegrationAutomationRunEventEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_RUN_APPLY_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "R-69 unattended stock-prep APPLY (ADR Q12a; owner layer O ②). REGISTERED, NOT READ in 1b-ii: applyMode 'apply_when_ready' is refused at save (400) WHATEVER this switch says, so an early flip can never create a saveable-but-unimplemented rule (automation-run-integration-job.ts validateRunIntegrationJobConfig). Default OFF; exact literal 'true' only. A later, owner-approved slice adds the read points (save validation and the action after a ready dry run, before the dry-run token is consumed). danger=high: once read, ON lets an automation rule APPLY a stock-prep plan to a customer table unattended — a production write.",
    source: 'packages/core-backend/src/multitable/automation-run-integration-job.ts#INTEGRATION_AUTOMATION_RUN_FLAGS_NOT_READ_IN_1B_II',
  },
  {
    key: 'INTEGRATION_AUTOMATION_RUN_PIPELINE_WRITE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "R-69 unattended NON-DRY pipeline runs (ADR Q12b; owner layer O ②/③). REGISTERED, NOT READ in 1b-ii: the pipeline job kind is refused at save in this slice and the port only ever calls the dry-run path (dryRun: true, no C6 write-lifecycle marker), so no code consults this switch (automation-run-integration-job.ts). Default OFF; exact literal 'true' only. A later, owner-approved slice adds the read points (save validation of dryRun:false and the trigger-time check). danger=high: once read, ON lets an automation rule run a pipeline that writes its target (multitable rows, or an allow-listed HTTP target) unattended.",
    source: 'packages/core-backend/src/multitable/automation-run-integration-job.ts#INTEGRATION_AUTOMATION_RUN_FLAGS_NOT_READ_IN_1B_II',
  },
  // iPaaS S1-b (ADR adr-ipaas-steps-s1-s4-20261116 §7.8): switch 1 of the connection-call line.
  {
    key: 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "iPaaS S1-b — an automation step may read an external system through an APPROVED configured read. Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ by plugin-integration-core before every outbound call of the ConnectionCallPort (lib/connection-call-service.cjs) and by the adapter listing, which reports automationCallable=false while it is OFF; and by core whenever a rule carrying a call_connection action is saved, left enabled or retried, on every run of the step, and at every check of a manual steps preview (routes/automation.ts steps-preview, which returns the rows to the rule's owner) (packages/core-backend/src/multitable/automation-call-connection.ts, action CHECK zzzz20261223120000). Off: callRead answers action_disabled before any lookup, and such a save is refused 403 CALL_CONNECTION_DISABLED. On: reads only (kind data-source:sql-readonly, modes single_record and list_page, at most 99 rows by default or up to 1,000 for eligible lists with INTEGRATION_AUTOMATION_LARGE_READS_ENABLED), never a write. A run while OFF is skipped(action_disabled), which stops the rule. It implies no other switch. danger=high: ON lets a saved rule read a bound external system.",
    source: 'plugins/plugin-integration-core/lib/connection-call-admission.cjs#isCallConnectionEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_LARGE_READS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF. Core checks for the exact literal 'true' once per execution. Approved SQL table lists can return up to 1,000 rows in one query. Legacy lists and rules with row write-back stay at 99. Requires INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED to read. Existing scheduled rules may now reach actions that previously stopped at the row limit.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isLargeReadEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "iPaaS — a rule carrying a call_connection action may be left enabled, retried and run by its schedule (packages/core-backend/src/multitable/automation-call-connection.ts). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ whenever a rule is saved or switched on (OFF: 403 CALL_CONNECTION_SCHEDULE_DISABLED for a rule left enabled; saving it switched off is allowed), at a retry (409), and before every read that is not a manual preview (OFF: skipped(schedule_disabled), nothing is sent, the rule stops). A manual steps preview does not read it. Without INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED it opens nothing. danger=high: ON lets a rule read a bound external system unattended, as often as every 15 minutes.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isCallConnectionScheduleEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "iPaaS R-115 ② — a person may confirm that the one row a steps preview read is written to the picked row (packages/core-backend/src/integration/automation-row-writeback.ts). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ at rule save (OFF: 403 ROW_WRITEBACK_DISABLED for a rule carrying rowInput.writeBack), at every preview (OFF: no write is offered) and at the confirmation (OFF: 404, nothing is read or written). The write is the person's own edit, with their field and record rights; no schedule or automation run reaches it. Without INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED and AUTOMATION_STEP_OUTPUTS_ENABLED it opens nothing. danger=high: ON lets data read from an external system be written to business rows.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isRowWriteBackEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "A rule creator can let row editors run an approved external read with the creator's access. When exactly one row matches, editors see only the proposed field changes and can confirm them as their own edit. Requires INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED, AUTOMATION_STEP_OUTPUTS_ENABLED and INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED. Default OFF, exact literal 'true' only.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isRowFillEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "iPaaS step 7 (a) — a read or convert step that says onError 'continue' lets the reads and conversions after it run when it fails for a listed data or source reason (packages/core-backend/src/multitable/automation-step-outputs.ts#STEP_OUTPUT_REASON_CONTINUABLE). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ at rule save (OFF: 403 STEP_ON_ERROR_DISABLED) and at every failed step (OFF: the rule stops, as without onError). After a failure no write, notification or send of the rule runs, whatever this switch says, and the run still counts as failed. Without INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED it opens nothing.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isStepOnErrorEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "iPaaS step 7 (b) — a condition_branch condition may name an earlier read or convert step's row count or the column of its only row, so what an external system answers decides which branch's actions run (packages/core-backend/src/multitable/automation-step-condition-values.ts#matchBranch). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ at rule save (OFF: 403 STEP_CONDITIONS_DISABLED) and when the branch is decided, live and in a preview (OFF: the step fails and none of its actions run). A value that is not there fails the step too, before any condition is judged. Without INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED and AUTOMATION_STEP_OUTPUTS_ENABLED it opens nothing.",
    source: 'packages/core-backend/src/multitable/automation-step-condition-values.ts#isStepConditionsEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "iPaaS E3 — the selected condition branch, including the default branch, can read and convert rows. Outputs stay in that branch. Previews run only reads and conversions. Default OFF, exact literal 'true' only. OFF refuses save and enable with 403 BRANCH_STEPS_DISABLED and fails a stored branch step with action_disabled before any request. The call_connection and step output checks still apply.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isBranchStepsEnabled',
  },
  {
    key: 'INTEGRATION_CONNECTION_SHARING_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "iPaaS C2 — tenant sharing of approved SQL automation reads. Default OFF, exact literal 'true' only. When OFF the plugin refuses new grants with 403 and ignores existing grants. The owner or an integration admin can still revoke them. When ON only the connection owner can grant access. Core opts in for call_connection, pins the grant ID at save and rechecks the grant and owner membership on each run. The automation call switch remains independent.",
    source: 'plugins/plugin-integration-core/lib/connection-share-store.cjs#isConnectionSharingEnabled',
  },
  {
    key: 'INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "iPaaS — an automation step WRITING to an external system (ADR adr-ipaas-steps-s1-s4-20261116 §4.3; owner layer O ②/③). REGISTERED, NOT READ: operation.kind write_target_config is refused at save (400) WHATEVER this switch says, and the port has no write method. Default OFF; exact literal 'true' only. A later, owner-approved slice adds the read points. danger=high: once read, ON lets an automation rule write an external system unattended.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#CALL_CONNECTION_FLAGS_NOT_READ',
  },
  {
    key: 'AUTOMATION_STEP_OUTPUTS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "iPaaS S3-a1 — a step of a rule may publish named output columns and a later step may use them as {{steps.<name>.output…}} (packages/core-backend/src/multitable/automation-call-connection.ts). Default OFF; exact literal 'true' only (no trim, no case folding; '1', 'TRUE', ' true' stay OFF). READ at save: OFF refuses a rule with a stepKey or a steps.* value (403 STEP_OUTPUTS_DISABLED); ON also refuses a steps.* value in an action that cannot use one. READ on every run of a step that uses either: OFF is skipped(action_disabled); and at every check of a manual steps preview: OFF answers 404. It implies no other switch. danger=medium: ON lets one step's result choose what a later read asks for.",
    source: 'packages/core-backend/src/multitable/automation-call-connection.ts#isAutomationStepOutputsEnabled',
  },
  {
    key: 'ENABLE_SCHEDULER_LEADER_LOCK',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Automation scheduler leader lock. Default OFF; exact literal 'true' only (no trim, no case folding). Read once at startup by resolveAutomationSchedulerLeaderOptions. Off, or ON but Redis unreachable: no leader lock, every backend process runs its own automation scheduler timers (the legacy behaviour). On with Redis: only the process holding the Redis leader lock runs the scheduled automation timers. danger=medium: in a multi-process deployment ON changes which process fires scheduled rules; if Redis is unavailable at startup the process silently falls back to running its own timers.",
    source: 'packages/core-backend/src/multitable/automation-service.ts#resolveAutomationSchedulerLeaderOptions',
  },
  {
    key: 'SCHEDULER_LEADER_LOCK_TTL_MS',
    type: 'numeric',
    activationValue: 'numeric ms (default 30000; any value with Number(raw) > 0 overrides, else the default)',
    dependsOn: ['ENABLE_SCHEDULER_LEADER_LOCK'],
    conflictsWith: [],
    danger: 'low',
    purpose:
      "TTL of the automation scheduler's Redis leader lock. Read only when ENABLE_SCHEDULER_LEADER_LOCK is 'true' and Redis is reachable. Parsed with Number(raw): a positive result is used as-is (no upper bound, fractions accepted), unset / '' / non-numeric / zero / negative uses the default 30000. The attendance scheduler has its own ATTENDANCE_SCHEDULER_LEADER_LOCK_TTL_MS and does not read this.",
    source: 'packages/core-backend/src/multitable/automation-service.ts#resolveAutomationSchedulerLeaderOptions',
  },
  {
    key: 'SECURITY_ACTION_PROOF_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF; exact literal 'true' only, byte-identical (no trim, no case folding; unset, '', false, TRUE, ' true', 'true ', 1 and yes stay OFF). While OFF the router factory returns null, so POST /api/auth/security-actions/verify and GET /api/auth/security-actions/target are not mounted, and every action-proof service entry point refuses before any SQL statement. Turn it on only after `migrate.js --confirm zzzz20261106120000_create_security_action_challenges` exits 0. While ON, the route issues a 300-second single-use proof only for a purpose whose own prerequisites are delivered, and only in strict multi-organization mode: there the person concerned confirms with their own local password that an administrator links their account with a directory account (external_identity_bind) or switches on their sign-in (login_grant_enable). While OFF, strict multi-organization mode refuses these two changes for every existing account. The second route only shows them which directory account that is. Outside that mode every request of both routes is refused before any data is read and the table receives no row. Not a grant: it enables no binding, login grant or session change by itself. Deploying and enabling are separate owner decisions.",
    source: 'packages/core-backend/src/auth/security-action-proof-flag.ts#isSecurityActionProofEnabled; packages/core-backend/src/routes/security-actions.ts#securityActionsRouter',
  },
  {
    key: 'DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF. Only the byte-exact env string 'true' enables persisting an exact department scope (includeChildren false); no trim and no case folding. Unset, '', false, 0, TRUE, True, ' true', 'true ', ' true ', 1, yes and on stay OFF. Gates three write sinks before any scope or template mutation: template department assign, direct delegated-admin scope assign, and template apply in both merge and replace. A refusal is HTTP 403 DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED with no audit and no permission invalidation, and replace does not delete first. Readers are not gated. Rollback: turning the flag off does not rewrite a stored false and does not change reader semantics; explicit true and unassign remain available; an omitted includeChildren on an existing false is preserved; a new omitted assign still defaults to true. Enabling a deployed process is a separate owner decision.",
    source: 'packages/core-backend/src/admin/delegated-scope-rollout.ts#isDelegatedScopeExactDepartmentEnabled',
  },
  {
    key: 'DELEGATED_SCOPE_ACTIVATION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF; only exact literal 'true' exposes explicit delegation lifecycle writes and makes a new scope configuration inactive until enabled. Upgrade or drain every previous permission reader and writer before enabling. Turning OFF prevents new activation changes and still enforces all stored stops. A stopped subject's range remains editable. This switch is independent of DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED.",
    source: 'packages/core-backend/src/admin/delegated-scope-activation.ts#isDelegatedScopeActivationEnabled',
  },
  {
    key: 'EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS',
    type: 'numeric',
    activationValue: 'An exact integer string in [300, 2592000]. No default.',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Absolute lifetime bound for strict external sessions. Absent or invalid values refuse session issuance. This does not enable login, grant admission, container login, or autoprovision. Setting a deployed value is a separate owner decision.',
    source: 'packages/core-backend/src/auth/strict-dingtalk-entry.ts#readConfiguredStrictSessionMaxAgeSeconds',
  },
  {
    key: 'DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: ['EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED'],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF; only the byte-exact literal 'true' enables the credential-chain selector's session and API-token revocation legs. No trim or case folding. The selected legs still depend on the operation's persisted user, grant and remaining-login-method facts; this flag does not enable login or grant issuance. Requires EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED to be exactly 'true' as well: a revoked credential must also stop on connections that are already established. Setting a deployed value is a separate owner decision.",
    source: 'packages/core-backend/src/auth/strict-credential-chain.ts#credentialRevocationFlagOn',
    rules: [
      {
        kind: 'requires-exact',
        id: 'credential-chain-without-realtime-revalidation',
        description:
          "DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED is active ('true') but EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED is not exactly 'true' — established realtime connections of a revoked credential would not be re-checked. Turn realtime revalidation on first.",
      },
    ],
  },
  {
    key: 'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Default OFF; only the byte-exact literal 'true' enables continuous authorization of established realtime connections (the default collaboration channel and the /yjs namespace). No trim or case folding. On: every protected receive and delivery is re-checked against the committed session, watermark and membership facts of the session the connection is bound to; a connection whose session is no longer current is closed and a new handshake with the same credential is refused; each serving process holds one dedicated database session for invalidation notices, outside its pool; while that session or the authoritative read is unavailable the instance serves no protected realtime traffic. Off, with no committed login scope and no enablement record in the database: ordinary collaboration behaves as before with no extra statement and no listening session. Off while the database carries a committed login scope: protected realtime handshakes are refused. The switch is not an authorization input and never restores a revoked session. Every process that serves realtime traffic must carry the same value. Setting a deployed value is a separate owner decision.",
    source: 'packages/core-backend/src/realtime-authz/revalidation-flag.ts#isRealtimeRevalidationEnabled',
  },
  {
    key: 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "MO-A1b (multi-organization ADR v5 C.0). Default OFF; only the byte-exact literal 'true' turns it on (no trim, no case folding). On: platform administrators may unbind, rebind and discard directory sources and switch the persisted `directory_sources` rule between shadow and enforcing (POST /api/admin/directory/sources/:sourceId/unbind, /rebind, DELETE /sources/:sourceId, POST /sources/enforcement). Off: those four routes answer 409 MULTI_ORG_DISABLED before any read. The variable never relaxes the database: a database already switched to enforcing stays enforcing when it is turned off, and returning to shadow needs the variable on (and is refused once multi-organization data is latched). Turning it on, and each switch to enforcing, are separate owner decisions.",
    source: 'packages/core-backend/src/directory/org-directory-sources.ts#isDirectorySourceCommandsEnabled',
  },
  {
    key: 'MULTI_ORG_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [
      'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED',
      'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
      'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
      'DINGTALK_AUTH_REQUIRE_GRANT',
    ],
    conflictsWith: ['DINGTALK_AUTH_AUTO_LINK_EMAIL', 'DINGTALK_AUTH_AUTO_PROVISION', 'RBAC_BYPASS', 'ENABLE_PLM', 'ENABLE_METRICS_STREAM'],
    danger: 'high',
    purpose:
      "MO-A2b (multi-organization ADR v5 A.2, C.0). Default OFF; only the byte-exact literal 'true' turns it on (no trim, no case folding). Strict multi-organization mode needs it AND the build seal MULTI_ORG_ISOLATION_BUILD_COMPLETE, which stays false until MO-S3, so on builds before MO-S3 it never makes a process strict. On: the platform administrator may close the organization registry (POST /api/admin/orgs/registry/close, one way); off, that command answers 409 MULTI_ORG_DISABLED before any read. It never relaxes the database and never reopens a fenced process: once the persisted multi_org_data latch is down, a process that is not strict serves only health, session and platform-organization endpoints and starts no consumer, whatever this variable says. Strict (MO-S1): a session request acts in the organization of its verified claim only (no x-tenant-id backfill), a request without an active organization is refused, and suspended or closed organizations are not issued. ENABLE_PLM is on when unset, except under PRODUCT_MODE=attendance, where PLM is off whatever it says. Every process must carry the same value. Turning it on, and closing the registry, are separate owner decisions. MO-A3a: it also gates POST /api/admin/orgs/rules/single-home (the persisted `single_home` rule between shadow and enforcing); off, that route answers 409 MULTI_ORG_DISABLED.",
    source: 'packages/core-backend/src/org/multi-org-mode.ts#isMultiOrgEnabled',
    rules: [
      {
        kind: 'requires',
        id: 'multi-org-without-prerequisites',
        description:
          'MULTI_ORG_ENABLED is on but the stock-preparation tenant claim, integration-scoped DingTalk credentials, realtime revalidation or the DingTalk login permission requirement is not: strict mode would leave an organization selector or a shared credential in place, or let an account without a recorded permission sign in with DingTalk.',
      },
      {
        kind: 'conflicts',
        id: 'multi-org-with-unscoped-login-or-bypass',
        description:
          'MULTI_ORG_ENABLED is on together with DingTalk e-mail auto-link, auto-provision, RBAC_BYPASS, PLM or the metrics stream: each admits or authorizes people, or serves data, without regard to organization.',
      },
    ],
  },
  // ── MO-S1: the older switches the strict-mode readiness report reads (MULTI_ORG_ENABLED is registered above) ──
  {
    key: 'DINGTALK_AUTH_AUTO_LINK_EMAIL',
    type: 'boolean',
    activationValue: 'true',
    activationValues: ['1', 'true', 'yes', 'on', 'enabled'],
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "DingTalk sign-in links to an existing local account by e-mail. Default OFF; trimmed, case-folded 1/true/yes/on/enabled turn it on. Must be off under MULTI_ORG_ENABLED.",
    source: 'packages/core-backend/src/auth/dingtalk-account-admission-flags.ts#shouldAutoLinkEmail',
  },
  {
    key: 'DINGTALK_AUTH_AUTO_PROVISION',
    type: 'boolean',
    activationValue: 'true',
    activationValues: ['1', 'true', 'yes', 'on', 'enabled'],
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "DingTalk sign-in creates a local account for an unknown person. Default OFF; trimmed, case-folded 1/true/yes/on/enabled turn it on. Must be off under MULTI_ORG_ENABLED.",
    source: 'packages/core-backend/src/auth/dingtalk-account-admission-flags.ts#shouldAutoProvision',
  },
  {
    key: 'DINGTALK_AUTH_REQUIRE_GRANT',
    type: 'boolean',
    activationValue: 'true',
    activationValues: ['1', 'true', 'yes', 'on', 'enabled'],
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "DingTalk sign-in asks for a recorded login permission. Default OFF, where an account with no record signs in and one whose permission is off does not; trimmed, case-folded 1/true/yes/on/enabled turn it on. Must be on under MULTI_ORG_ENABLED. Turning it on refuses accounts that have no record yet, so switch their permission on first.",
    source: 'packages/core-backend/src/auth/dingtalk-account-admission-flags.ts#shouldRequireGrant',
  },
  {
    key: 'DINGTALK_ALLOWED_CORP_IDS',
    type: 'list',
    listEncoding: 'comma-or-space-set',
    activationValue: 'comma-separated DingTalk enterprise ids; empty or unset = no allowlist',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'Allowlist of DingTalk enterprises for sign-in; auto-provision refuses to create an account while it is empty. The value identifies enterprises, so only its count is ever printed.',
    source: 'packages/core-backend/src/integrations/dingtalk/runtime-policy.ts#readDingTalkAllowedCorpIds',
  },
  {
    key: 'APPROVAL_BREACH_DINGTALK_DESTINATIONS',
    type: 'list',
    listEncoding: 'comma-or-space-set',
    activationValue: 'comma-separated ids of DingTalk group destinations; empty or unset = none',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Under MULTI_ORG_ENABLED, the DingTalk group destinations that take reminders of overdue approvals. Read at start, ignored otherwise. A destination takes only the reminders of the organization it belongs to, and only while it is enabled and set up for the whole organization. An organization without one gets no reminder; APPROVAL_BREACH_DINGTALK_WEBHOOK then serves the default organization alone. The value names destinations, so only its count is ever printed.",
    source: 'packages/core-backend/src/services/breach-channels/index.ts#createApprovalBreachChannelsFromEnv',
  },
  {
    key: 'DINGTALK_CONTAINER_LOGIN_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    activationValues: ['true', '1', 'yes'],
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'In-container DingTalk sign-in (POST /api/auth/login/dingtalk/container). Default OFF; trimmed, case-folded true/1/yes turn it on.',
    source: 'packages/core-backend/src/auth/dingtalk-container-login-flag.ts#isDingTalkContainerLoginEnabled',
  },
  {
    key: 'DIRECTORY_DEPROVISION_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    activationValues: ['true', '1', 'yes'],
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      'Directory sync carries out departures (disables access) instead of only queueing them for review. Default OFF; trimmed, case-folded true/1/yes turn it on.',
    source: 'packages/core-backend/src/directory/deprovision-flag.ts#isDirectoryDeprovisionEnabled',
  },
  {
    key: 'APPROVAL_S1_ORG_PIN_ENABLED',
    type: 'boolean',
    activationValue: 'true',
    caseInsensitive: true,
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Approval instance reads are pinned to the instance's organization. Default OFF; trimmed, case-folded 'true'.",
    source: 'packages/core-backend/src/services/approval-instance-readability.ts#isOrgPinEnabled',
  },
  {
    key: 'ENABLE_PLM',
    type: 'boolean',
    activationValue: 'true',
    offValues: ['0', 'false', 'no', 'off', 'disabled'],
    inactiveWhen: { key: 'PRODUCT_MODE', values: ['attendance', 'attendance-focused'] },
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      'PLM surfaces. ON when unset or unrecognised; only trimmed, case-folded 0/false/no/off/disabled turn it off (PRODUCT_MODE=attendance also turns it off). Must be off under MULTI_ORG_ENABLED.',
    source: 'packages/core-backend/src/config/product-mode.ts#isPlmEnabled',
  },
  {
    key: 'RBAC_BYPASS',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'high',
    purpose:
      "Test and development bypass of permission checks in the attendance plugin, the exact literal 'true'. Must not be set on a deployment, and never together with MULTI_ORG_ENABLED.",
    source: 'plugins/plugin-attendance/index.cjs#RBAC_BYPASS',
  },
  {
    key: 'ENABLE_METRICS_STREAM',
    type: 'boolean',
    activationValue: 'true',
    dependsOn: [],
    conflictsWith: [],
    danger: 'medium',
    purpose:
      "Pushes process-wide metrics over a socket namespace; it has no organization scope. Default OFF; the exact literal 'true'.",
    source: 'packages/core-backend/src/services/metrics-stream-flag.ts#isMetricsStreamEnabled',
  },
])

/** Flat lookup by key, built once. */
export const GLOBAL_HISTORY_FLAG_BY_KEY = Object.freeze(
  Object.fromEntries(GLOBAL_HISTORY_FLAG_MANIFEST.map((spec) => [spec.key, spec])),
)

export const GLOBAL_HISTORY_FLAG_KEYS = Object.freeze(GLOBAL_HISTORY_FLAG_MANIFEST.map((spec) => spec.key))

/**
 * Whether `rawValue` (the literal env string, possibly undefined/null) ACTIVATES `spec` per the exact
 * source-verified comparison for that flag. Numeric/enum specs have no single activation value — this
 * only applies to boolean specs.
 */
export function isActivated(spec, rawValue) {
  if (spec.type !== 'boolean') return false
  const value = String(rawValue ?? '')
  // Older readers: on unless switched off (`offValues`), or on for any of several words (`activationValues`).
  if (spec.offValues) return !spec.offValues.includes(value.trim().toLowerCase())
  if (spec.activationValues) return spec.activationValues.includes(value.trim().toLowerCase())
  if (spec.caseInsensitive) return value.trim().toLowerCase() === spec.activationValue
  return value === spec.activationValue
}

/**
 * True when `rawValue` is "truthy-looking" (a human would plausibly read it as "on") but does NOT match
 * the exact activation string for this flag — the R4 footgun made visible per-flag instead of globally.
 * Covers both directions: retention='true' (should be '1') and PIT_RESET='1' (should be 'true').
 */
const PLAUSIBLE_TRUE_STRINGS = new Set(['1', 'true', 'TRUE', 'True', 'yes', 'YES', 'on', 'ON'])
export function isMisconfiguredTruthy(spec, rawValue) {
  if (spec.type !== 'boolean') return false
  const value = String(rawValue ?? '')
  if (value === '') return false
  if (isActivated(spec, rawValue)) return false
  return PLAUSIBLE_TRUE_STRINGS.has(value.trim())
}

/**
 * Parse a `list`-typed flag value into its ENTRY COUNT — never into the entries themselves.
 *
 * JSON arrays report their length only. For comma-separated lists the semantics are deliberately identical to the in-process parser these flags are read by:
 * `resolveTrustCheckpointSheetAllowlist` (packages/core-backend/src/multitable/trust-checkpoint-activation-authz.ts)
 * — split on `,`, trim each entry, drop empty entries. So `''`, `','`, `' , , '` and an absent
 * variable all count 0 (the fail-closed "nothing designated" state), while `'a,,b'` and `' a , b '`
 * both count 2. `countListEntries` is exported so a test can pin those cases against the same table
 * the TypeScript parser's unit suite uses; if the two ever diverge, the operator's count would stop
 * describing what the route actually honours.
 */
export function countListEntries(rawValue, encoding) {
  if (typeof rawValue !== 'string') return 0
  // A reader that splits on commas and white space and keeps each entry once (the DingTalk enterprise allowlist).
  if (encoding === 'comma-or-space-set') return new Set(rawValue.split(/[\s,]+/).filter(Boolean)).size
  if (encoding === 'json-array') {
    try {
      const entries = JSON.parse(rawValue)
      return Array.isArray(entries) ? entries.length : 0
    } catch {
      return 0
    }
  }
  return rawValue
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0).length
}

/**
 * The operator-visible rendering of a flag's observed value — the ONLY form that may be printed or
 * serialized by the status helper.
 *
 * Keyed off `spec.type`, never off a flag NAME: a `list` flag's value is a set of IDENTIFIERS (today,
 * the designated trust-checkpoint canary sheet ids), and broadcasting designated-canary identity is
 * not an ops status tool's job — the ladder's L2-C rung designates a named synthetic sheet precisely
 * so that scope stays owner-held. A count-only form still answers the operator's actual question,
 * "is a canary DESIGNATED or not" (0 vs N), and it is what the fail-closed refusal keys off.
 *
 * All of unset / '' / ',' / '   ' collapse to `set(count=0)` on purpose: they are behaviourally
 * IDENTICAL (every one of them refuses activation for every sheet), so distinguishing them on the
 * status line would invite reading "(absent)" as "the restriction is not in force".
 *
 * Every other type keeps its raw value verbatim — boolean/numeric/enum values ARE the operator's
 * signal ('true' / '1' / a row cap) and carry no identifiers. Unobserved non-list flags keep the
 * pre-existing `(absent)` marker.
 */
export function renderFlagValueForOperator(spec, rawValue) {
  if (isValueRedactedType(spec)) return `set(count=${countListEntries(rawValue, spec.listEncoding)})`
  return rawValue ?? '(absent)'
}

/**
 * The SINGLE definition of "this flag's observed value may not be printed verbatim", stated over the
 * manifest's TYPE taxonomy rather than over a name list. Today that is exactly `list`; registering a
 * second list-typed flag inherits the redaction with no further edit, and a name-keyed guard (the
 * #1882 failure class — "redaction that matches key names only") is structurally impossible here.
 */
export function isValueRedactedType(spec) {
  return Boolean(spec) && spec.type === 'list'
}

/**
 * Keys that are not switches but that the reader of a switch also looks at (`inactiveWhen`). The status helper observes
 * them for the rules; they are not listed as flags.
 */
export const GLOBAL_HISTORY_CONTEXT_KEYS = Object.freeze([
  ...new Set(GLOBAL_HISTORY_FLAG_MANIFEST.flatMap((spec) => (spec.inactiveWhen ? [spec.inactiveWhen.key] : []))
    .filter((key) => !GLOBAL_HISTORY_FLAG_BY_KEY[key])),
])

/** `isActivated` with the whole environment: a switch its reader ignores under another setting is not on. */
export function isActivatedIn(spec, flags) {
  if (spec.inactiveWhen && spec.inactiveWhen.values.includes(String(flags[spec.inactiveWhen.key] ?? ''))) return false
  return isActivated(spec, flags[spec.key])
}

/**
 * Evaluate every `requires`/`requires-exact`/`conflicts` rule in the manifest against a flat env-like flag map
 * (`{ [key]: string | null | undefined }`). Returns a list of violations; empty = no illegal
 * combination present. `requires-exact` compares the dependency's raw value with its
 * activationValue; other rules use per-flag activation via `isActivated`.
 */
export function evaluateFlagRules(flags) {
  const violations = []
  for (const spec of GLOBAL_HISTORY_FLAG_MANIFEST) {
    const rules = spec.rules || []
    for (const rule of rules) {
      if (rule.kind === 'requires' || rule.kind === 'requires-exact') {
        const selfOn = isActivatedIn(spec, flags)
        if (!selfOn) continue
        const unmet = spec.dependsOn.filter((depKey) => {
          const depSpec = GLOBAL_HISTORY_FLAG_BY_KEY[depKey]
          return depSpec && (rule.kind === 'requires-exact'
            ? flags[depKey] !== depSpec.activationValue
            : !isActivatedIn(depSpec, flags))
        })
        if (unmet.length > 0) {
          violations.push({
            id: rule.id,
            flag: spec.key,
            description: rule.description,
            missing: unmet,
          })
        }
      } else if (rule.kind === 'conflicts') {
        const selfOn = isActivatedIn(spec, flags)
        if (!selfOn) continue
        const active = spec.conflictsWith.filter((otherKey) => {
          const otherSpec = GLOBAL_HISTORY_FLAG_BY_KEY[otherKey]
          return otherSpec && isActivatedIn(otherSpec, flags)
        })
        if (active.length > 0) {
          violations.push({
            id: rule.id,
            flag: spec.key,
            description: rule.description,
            conflicting: active,
          })
        }
      }
    }
  }
  return violations
}
