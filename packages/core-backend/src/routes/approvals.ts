/**
 * Approvals Router
 *
 * Keeps legacy platform approval endpoints stable while exposing the new
 * phase 1 unified approval bridge for PLM-backed approvals.
 */

import type { Injector } from '@wendellhu/redi'
import { Router } from 'express'
import type { Request, Response } from 'express'
import { actingOrgOf, requireActingOrg } from '../org/acting-org'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { OrgBoundAccess } from '../org/object-org'
import { listPage, pageOf } from '../util/response'
import { orgGroupCondition } from '../org/org-directory-search'
import { PrincipalNotInOrgError } from '../org/principal-wall'
import { CrossOrgReferenceError } from '../org/reference-wall'
import { Logger } from '../core/logger'
import { IPLMAdapter } from '../di/identifiers'
import { randomUUID } from 'node:crypto'
import { pool, query, transaction } from '../db/pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import { readOnlyAuthorizationJwtAuth } from '../auth/jwt-middleware'
import { assertInboxAccess, readInboxDecision } from '../services/approval-inbox-decision'
import { parseInboxDecision } from '../services/inbox-decision-input'
import { authenticate } from '../middleware/auth'
import { rbacGuard, rbacGuardAny } from '../rbac/rbac'
// Lock-1 §K1 fix-round P1 — the curated bind/unbind path is gated STRICTER than the rest of this
// picker seam (see the route's own doc comment). Reuses the SAME `ensurePlatformAdmin` the
// mirrored `scope-templates/:templateId/member-groups/:action` route uses.
import { ensurePlatformAdmin } from './admin-users'
import { readHandlerVersion } from '../services/approval-handler-version'
import { REFUND_WORKFLOW_KEY, type AfterSalesApprovalBridgeService } from '../services/AfterSalesApprovalBridgeService'
import {
  APPROVAL_LIST_SCOPE_NO_MATCH,
  ApprovalBridgeService,
  CancelRoundOutletForbiddenError,
  ServiceError,
  buildApprovalListScopeCondition,
  rejectIfCancelRound,
} from '../services/ApprovalBridgeService'
import {
  ATTENDANCE_APPROVAL_WORKFLOW_KEY,
  assertAttendanceCentralMutationFailClosed,
  attendanceCentralApprovalErrorToServiceFields,
  isCancelRoundInstance,
} from '../attendance/w4c3b-central-approval-hooks'
import {
  executeApprovalActionFromCardDelivery,
  getApprovalCardDeliverySummary,
} from '../services/ApprovalCardDeliveryAction'
import { applyDingTalkApprovalCardWebTerminalUpdate } from '../integrations/dingtalk/interactive-card-update'
import { loadApprovalCompanyTimezone } from '../attendance/company-timezone'
import {
  ApprovalProductService,
  applyTemplateVisibilityFilter,
  resolveApprovalListPaging,
  routingPolicyRequiredLogLine,
  routingPolicyServiceError,
  type ApprovalTemplateVisibilityActor,
} from '../services/ApprovalProductService'
import { isApprovalAdministrator } from '../services/approval-admin-capability'
import { listApprovalRecordLinkOptions } from '../services/approval-record-link-options'
import {
  APPROVAL_REMIND_NOTIFICATION_RECORD_ID,
  APPROVAL_REMIND_NOTIFICATION_SHEET_ID,
  buildApprovalRemindNotificationMessage,
} from '../services/approval-remind-notification'
import { insertRecordSubscriptionNotifications } from '../multitable/record-subscription-service'
import { insertApprovalRecordWithNotice } from '../services/approval-personal-enqueue'
import {
  canReadApprovalInstance,
  canAccessBoundHandoffOrg,
  isOrgPinEnabled,
  viewerActiveOrgIds,
  viewerRolesFailClosed,
} from '../services/approval-instance-readability'
import {
  isApprovalTemplateManager,
  loadApprovalRoleIdsOfUsers,
  resolveApprovalActorRoleClaims,
  resolveApprovalActorRoles,
  resolveApprovalPushRecipientRoles,
} from '../services/approval-actor-roles'
import {
  isApprovalCcUnreadBadgeEnabled,
  isApprovalMineOutcomeBadgeEnabled,
} from '../services/approval-notify-badge-flags'
import { countApprovalPendingForViewer, countApprovalPendingForViewers } from '../services/approval-pending-query'
import { loadAttendanceApprovalRequestIds } from '../services/attendance-approval-request-links'
import { APPROVAL_PENDING_SOURCE_NAME } from '../services/approval-pending-source'
import { commentPushRecipients } from '../services/comment-push-recipients'
import {
  assignmentMatchesActor,
  decidableNodeKeysForInstance,
  decisionDoorIsSeatGated,
  resolveCanDecideCurrentNode,
  type SeatedAssignment,
} from '../services/approval-seat-authorization'
import {
  ApprovalConditionFormulaError,
  assertApprovalConditionFormulaValidForSchema,
  evaluateApprovalConditionFormula,
  extractRequesterRoleLiterals,
} from '../services/ApprovalConditionFormula'
import {
  APPROVAL_ERROR_CODES,
  APPROVAL_LIST_DEFAULT_TAB,
  APPROVAL_LIST_TABS,
  isApprovalListTab,
  type ApprovalBridgePlmAdapter,
  type ApprovalListTab,
  type UnifiedApprovalDTO,
} from '../services/approval-bridge-types'
import { sanitizeCsvRow, CSV_LINE_TERMINATOR } from '../services/csv-cell'
import { publishApprovalCountsUpdate, type ApprovalCountsReader } from '../services/approval-realtime'
import { publishTodoCountsUpdate, type TodoCountFetcher } from '../services/todo-realtime'
import {
  searchDirectoryUsers,
  listDirectoryRoles,
  listFormulaConditionRoles,
  fetchCuratedApprovalRoleIds,
  listBoundMemberGroups,
  bindApprovalUsableMemberGroup,
  unbindApprovalUsableMemberGroup,
  resolveDirectoryUsersByIds,
  listApprovalDepartments,
} from '../services/approval-directory'
import { ApprovalRoutingPolicyError, resolveApprovalRequesterOrgRelations } from '../services/ApprovalDirectoryOrg'
import {
  archiveApprovalTemplateGroup,
  beginApprovalTemplateGroupTxn,
  classifyBackfillCategory,
  createApprovalTemplateGroup,
  createApprovalTemplateGroupWithClient,
  linkApprovalTemplateToGroup,
  linkApprovalTemplateToGroupWithClient,
  listApprovalTemplateGroupBackfillBatches,
  listApprovalTemplateGroups,
  mapGroupConstraintError,
  renameApprovalTemplateGroup,
  rollbackApprovalTemplateGroupBackfillBatch,
  unarchiveApprovalTemplateGroup,
  unlinkApprovalTemplateFromGroup,
  type AtgTxClient,
  type BackfillCategorySkipReason,
} from '../services/ApprovalTemplateGroupService'
import {
  listApprovalTemplatesBySection,
  parseApprovalTemplateSectionToken,
} from '../services/ApprovalTemplateGroupSectionService'
import { reorderApprovalTemplateGroups } from '../services/ApprovalTemplateGroupReorderService'
import { isDatabaseSchemaError } from '../utils/database-errors'
import { createDelegation, listDelegations, disableDelegation, updateDelegation, disableOwnDelegation, countDelegatedApprovals } from '../services/ApprovalDelegationConfig'
import {
  APPROVAL_ACTION_TYPES,
  type ApprovalActionType,
  type FormSchema,
  isApprovalAddSignAggregation,
  isApprovalAddSignMode,
} from '../types/approval-product'

const logger = new Logger('ApprovalsRouter')
const MAX_APPROVAL_PAGE_SIZE = 200

// P3-1 — CSV export (contract: docs' review `p31-approval-export-contract-20260911.md`).
// Hard ceiling on rows a single export request can return. A caller MAY ask for fewer via
// `?limit=`, which is clamped to this ceiling (never raised past it) — see
// `resolveApprovalExportLimit` and the `?format=csv` branch of `GET /api/approvals` below.
// Bounded per contract §5: never silently truncated — `X-Approval-Export-Capped` reports whether
// the underlying scoped query itself hit this bound.
//
// Fix round (P2-1, gate finding): lowered from 5000 to 500. `canReadApprovalInstance` (§1.5's
// per-row admission check below) costs THREE queries per row — `viewerRoles`'s two lookups
// (`SELECT role FROM users …`, `SELECT ur.role_id, r.name FROM user_roles …`) plus the main
// admission `SELECT` — and FOUR with `APPROVAL_S1_ORG_PIN_ENABLED=true` (an extra
// `viewerActiveOrgIds` lookup). The admission loop runs these SEQUENTIALLY, on one pooled
// connection, for a `viewerId` that never changes across the whole loop. The gate measured
// 1.20 ms/row on loopback against near-empty tables — a best case — and projected 30-75 s per
// export at a realistic 2-5 ms DB round-trip, against a pool whose default is `max: 20`
// (`src/integration/db/connection-pool.ts`): a handful of concurrent exports would starve every
// other request on the instance.
//
// Second fix round (P3-E, gate-2 finding) — corrected arithmetic: with `APPROVAL_S1_ORG_PIN_
// ENABLED=true` the admission check is FOUR queries/row, so the worst case at this cap is
// 500 * 4 * 5ms = 10s at the TOP of the stated 2-5ms RTT range, not "single-digit seconds" as
// this comment previously claimed (10s is not single-digit). Honest range: roughly 4s (pin off,
// 3 queries/row, 2ms RTT) to 10s (pin on, 4 queries/row, 5ms RTT).
//
// Second fix round (P3-E, gate-2 finding) — this cap was asserted ONLY by
// `tests/integration/approval-export-csv.db.test.ts`, which runs in the `approval-realdb-
// export-csv` GitHub Actions lane — an ADVISORY (non-required) check on `main` (confirmed live via
// `gh api repos/zensgit/metasheet2/branches/main/protection`; no `approval-realdb-*` lane is
// required, matching every sibling lane). Silently raising this constant back toward 5000 would
// have kept every REQUIRED check green.
//
// `resolveApprovalExportLimit`'s own value AND its clamping behavior are now additionally asserted
// in `tests/unit/approval-export-row-cap.test.ts`. That this closes the gap was checked first-hand,
// not inherited: `packages/core-backend/package.json`'s own `test` script is the bare `vitest`
// (no `--config`, i.e. the default `vitest.config.ts` that DOES collect `tests/unit/`); this repo's
// `.github/workflows/plugin-tests.yml` `test` job (matrix `[18.x, 20.x]`) runs
// `pnpm --filter @metasheet/core-backend test` in its "Run core-backend tests" step with NO
// `if: matrix.node-version == …` guard, so it executes on BOTH matrix legs; and `test (20.x)` (not
// `test (18.x)`) is the required context. So a regression in this cap or its clamping now also
// fails a REQUIRED check, not only the advisory real-DB lane.
//
// Do NOT fix this by adding an export-local roles/admission cache: that would FORK the canonical
// predicate the mutation-tested §2 row A relies on (contract §1 forbids a second path; "不接受
// 「注释声明复用」" applies exactly as much to a memoized copy as to a rewritten query). Raising
// this cap back up is gated on a Lock-10 follow-up that memoizes the role lookup INSIDE
// `canReadApprovalInstance` itself (or adds an optional pre-resolved-roles parameter), touching
// all 9 existing call sites under its own authorization — not on this slice.
export const APPROVAL_EXPORT_ROW_CAP = 500

/**
 * The ONLY place that computes the CSV export's effective per-request row limit — extracted (P3-E,
 * gate-2 fix round) so the unit suite can gate both `APPROVAL_EXPORT_ROW_CAP`'s VALUE and this
 * clamping behavior without a live server or database. The `?format=csv` branch below calls this
 * exact function, not a re-derivation of it, so a test importing it exercises production code.
 * `rawLimit` is `req.query.limit` (or any parseable value); an absent/invalid/negative value falls
 * back to the cap itself (an export with no `?limit=` should return up to the full cap), and any
 * value above the cap is clamped down to it — it can never be raised past `APPROVAL_EXPORT_ROW_CAP`.
 */
export function resolveApprovalExportLimit(rawLimit: unknown): number {
  return parsePaging(rawLimit, APPROVAL_EXPORT_ROW_CAP, APPROVAL_EXPORT_ROW_CAP)
}

// T1 (tester report 20261008, item 1) — the approval center's "导出 CSV" wrote the DTO's camelCase
// keys as its header row. The server now ALSO knows each column's user-facing label and each engine
// status's user-facing word, in zh and en, and writes them when the request OPTS IN with
// `?header=label` (+ `?lang=zh|en`). The shipped default is unchanged — no `header` means `code`,
// the exact bytes this endpoint has always produced — so every existing caller keeps working.
//
// DISPLAY TRANSFORMS ONLY. The value behind every cell is still read off the SAME already-projected
// `UnifiedApprovalDTO` (contract §1.6 / §2-D: no new fetch, no new field), and the column set, the
// column order, the UTC timestamps and the single `formSnapshot` JSON cell are identical in both
// modes. Every cell — the label row included — still goes through `sanitizeCsvRow` (contract §3.3).
export type ApprovalExportHeaderMode = 'label' | 'code'
export type ApprovalExportLang = 'zh' | 'en'

export interface ApprovalExportCsvOptions {
  header: ApprovalExportHeaderMode
  lang: ApprovalExportLang
}

/**
 * What a request that names neither `header` nor `lang` gets. `header: 'code'` is the shipped
 * behaviour (contract §5: no change to what existing callers receive); `lang` is only read in label
 * mode, where an absent `lang` means `zh` (the product's primary language).
 */
export const APPROVAL_EXPORT_CSV_DEFAULT_OPTIONS: Readonly<ApprovalExportCsvOptions> = Object.freeze<ApprovalExportCsvOptions>({
  header: 'code',
  lang: 'zh',
})

export type ApprovalExportCsvOptionsResult =
  | { ok: true; options: ApprovalExportCsvOptions }
  | { ok: false; code: 'APPROVAL_EXPORT_HEADER_INVALID' | 'APPROVAL_EXPORT_LANG_INVALID'; message: string }

/**
 * The ONLY place `?header=` / `?lang=` are interpreted. Only called for a CSV request — on the JSON
 * list both parameters stay accepted-and-ignored, like every other unknown parameter, because
 * contract §5 forbids changing an existing read endpoint's semantics.
 *
 * Exact literals, like `format=csv` itself: no trimming, no case-folding, and a non-string
 * (`?header=a&header=b`, `?header[]=a`) is invalid, not absent. An EMPTY value is invalid too —
 * unlike `tab` / `sourceSystem` there is no cleared-filter-chip caller to protect here. Unlike
 * `format`, a bad value is a 400 rather than a quiet fallback: a caller that asked for labels and
 * got keys (or the reverse) would otherwise not notice. Only an ABSENT parameter takes the default.
 * Messages never echo the received value.
 */
export function resolveApprovalExportCsvOptions(query: { header?: unknown; lang?: unknown }): ApprovalExportCsvOptionsResult {
  const rawHeader = query.header
  const rawLang = query.lang
  let header = APPROVAL_EXPORT_CSV_DEFAULT_OPTIONS.header
  if (rawHeader !== undefined) {
    if (rawHeader !== 'label' && rawHeader !== 'code') {
      return {
        ok: false,
        code: 'APPROVAL_EXPORT_HEADER_INVALID',
        message: "header must be exactly 'label' or 'code'",
      }
    }
    header = rawHeader
  }
  let lang = APPROVAL_EXPORT_CSV_DEFAULT_OPTIONS.lang
  if (rawLang !== undefined) {
    if (rawLang !== 'zh' && rawLang !== 'en') {
      return {
        ok: false,
        code: 'APPROVAL_EXPORT_LANG_INVALID',
        message: "lang must be exactly 'zh' or 'en'",
      }
    }
    lang = rawLang
  }
  return { ok: true, options: { header, lang } }
}

/**
 * Label-mode words for the engine instance statuses — the SAME five pairs the approval center's list
 * renders from `apps/web/src/utils/statusDomains.ts` (`approvalInstance` domain). The two copies are
 * pinned against each other by `tests/unit/approval-export-csv-labels.test.ts`, which reads that web
 * file, so editing either side alone turns a required check red.
 */
export const APPROVAL_EXPORT_STATUS_LABELS: Readonly<Record<string, Readonly<Record<ApprovalExportLang, string>>>> = {
  pending: { zh: '待处理', en: 'Pending' },
  approved: { zh: '已通过', en: 'Approved' },
  rejected: { zh: '已驳回', en: 'Rejected' },
  revoked: { zh: '已撤回', en: 'Revoked' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
}

/**
 * The `status` cell in label mode. A status with no word in the table is written as it is, never
 * blanked (same fail-safe as the list's `resolveStatusDisplay`).
 *
 * CANCEL-ROUND ROWS KEEP THE RAW STATUS. The ratified change-request lock (§15.2 / P-2) gives a
 * cancel round its own word table, because there a system closure and an approver's rejection share
 * the engine status `rejected` and must stay distinguishable on every surface that words the status;
 * the criterion that separates them (the close reason) is not on the list DTO, and this endpoint may
 * not fetch it (contract §1.6). The generic words above would print 「已驳回」 for a system-closed
 * round — exactly the byte-identical look that lock forbids — so for these rows no word is invented
 * and the cell stays what it has always been. Giving them the cancel-round words is an owner choice
 * that needs the close reason on the list DTO first (see the T1 area notes).
 */
export function approvalExportStatusDisplay(
  dto: Pick<UnifiedApprovalDTO, 'status' | 'workflowKey'>,
  lang: ApprovalExportLang,
): unknown {
  if (isCancelRoundInstance({ workflow_key: dto.workflowKey })) return dto.status
  const status = dto.status
  if (typeof status === 'string' && Object.prototype.hasOwnProperty.call(APPROVAL_EXPORT_STATUS_LABELS, status)) {
    return APPROVAL_EXPORT_STATUS_LABELS[status][lang]
  }
  return status
}

export interface ApprovalExportCsvColumn {
  /** The stable machine key; the header cell in `header=code` mode (the shipped default). */
  header: string
  /** The user-facing header cell in `header=label` mode, per UI language. */
  label: Readonly<Record<ApprovalExportLang, string>>
  /** The cell value, read directly off the DTO (both modes, unless `display` overrides it). */
  value: (dto: UnifiedApprovalDTO) => unknown
  /** Label-mode cell override, for a column whose raw value is an engine enum. */
  display?: (dto: UnifiedApprovalDTO, lang: ApprovalExportLang) => unknown
}

// P3-1 — the CSV column projection. Every value is read DIRECTLY off the SAME `UnifiedApprovalDTO`
// the JSON list response serializes (contract §1.6: hidden-field redaction and the record-link
// read-projection sentinel are already baked into `dto.formSnapshot` by the time it reaches this
// router — this table only PROJECTS existing DTO fields, it never re-derives or re-fetches
// anything). Structured fields (`requester`/`subject`/`formSnapshot`) are left as objects; the CSV
// serializer JSON-stringifies them uniformly, same as every other cell (contract §3.3 — every
// user-controlled value is run through the same sanitizer, not just the obvious string columns).
// Comments and attachments are deliberately absent: they are not part of `UnifiedApprovalDTO` and
// are each authorized by their own gate (contract §1.6) — fetching them here would open a second,
// ungated path to a resource that already has one.
//
// T1 labels: where a list/detail column already has a word (审批编号 / 标题 / 发起人 / 状态 /
// Request no. / Title / Requester / Status — `approvalCenterLabels.ts`), the label IS that word, and
// a unit test reads that file to keep them equal. `createdAt` / `updatedAt` are written as UTC ISO
// strings (`toISOString()`), while the list shows them in the browser's local time, so their labels
// say UTC rather than imply the list's clock. No label starts with a formula-lead character, a
// comma or a quote, and the en labels contain no CJK — all asserted by the same unit test.
export const APPROVAL_EXPORT_CSV_COLUMNS: ReadonlyArray<ApprovalExportCsvColumn> = [
  { header: 'id', label: { zh: '审批实例ID', en: 'Instance ID' }, value: (d) => d.id },
  { header: 'sourceSystem', label: { zh: '来源系统', en: 'Source system' }, value: (d) => d.sourceSystem },
  { header: 'externalApprovalId', label: { zh: '外部审批ID', en: 'External approval ID' }, value: (d) => d.externalApprovalId ?? null },
  { header: 'workflowKey', label: { zh: '流程标识', en: 'Workflow key' }, value: (d) => d.workflowKey ?? null },
  { header: 'businessKey', label: { zh: '业务标识', en: 'Business key' }, value: (d) => d.businessKey ?? null },
  { header: 'requestNo', label: { zh: '审批编号', en: 'Request no.' }, value: (d) => d.requestNo ?? null },
  { header: 'title', label: { zh: '标题', en: 'Title' }, value: (d) => d.title ?? null },
  {
    header: 'status',
    label: { zh: '状态', en: 'Status' },
    value: (d) => d.status,
    display: (d, lang) => approvalExportStatusDisplay(d, lang),
  },
  { header: 'requesterId', label: { zh: '发起人ID', en: 'Requester ID' }, value: (d) => d.requester?.id ?? null },
  { header: 'requesterName', label: { zh: '发起人', en: 'Requester' }, value: (d) => d.requester?.name ?? null },
  { header: 'subject', label: { zh: '审批对象', en: 'Subject' }, value: (d) => d.subject ?? null },
  { header: 'currentStep', label: { zh: '当前步骤', en: 'Current step' }, value: (d) => d.currentStep },
  { header: 'totalSteps', label: { zh: '总步骤数', en: 'Total steps' }, value: (d) => d.totalSteps },
  { header: 'templateId', label: { zh: '审批表单ID', en: 'Form ID' }, value: (d) => d.templateId ?? null },
  { header: 'templateVersionId', label: { zh: '审批表单版本ID', en: 'Form version ID' }, value: (d) => d.templateVersionId ?? null },
  { header: 'currentNodeKey', label: { zh: '当前节点标识', en: 'Current node key' }, value: (d) => d.currentNodeKey ?? null },
  // Already redacted (hidden-field fence) AND record-link-projected (sentinel for an
  // unauthorized viewer) at DTO-construction time — see `ApprovalBridgeService.listApprovals`'s
  // `toUnifiedDTO` + `projectRecordLinkFormSnapshotsForViewerBatch` calls. This router never
  // touches the raw stored `form_snapshot`.
  { header: 'formSnapshot', label: { zh: '表单信息', en: 'Form details' }, value: (d) => d.formSnapshot ?? null },
  { header: 'createdAt', label: { zh: '发起时间（UTC）', en: 'Submitted (UTC)' }, value: (d) => d.createdAt },
  { header: 'updatedAt', label: { zh: '更新时间（UTC）', en: 'Updated (UTC)' }, value: (d) => d.updatedAt },
]

/**
 * The CSV body's lines (no terminator, no BOM): the header row, then one row per admitted DTO. The
 * `?format=csv` branch of `GET /api/approvals` calls THIS function, so a test that drives it
 * exercises the production serializer, not a copy. Both rows go through `sanitizeCsvRow`
 * (contract §3.1 / §3.3 — header cells are cells). `columns` defaults to the real projection; it is
 * a parameter only so a test can prove the label row is sanitized without a hostile real label.
 */
export function buildApprovalExportCsvLines(
  dtos: readonly UnifiedApprovalDTO[],
  options: ApprovalExportCsvOptions = APPROVAL_EXPORT_CSV_DEFAULT_OPTIONS,
  columns: ReadonlyArray<ApprovalExportCsvColumn> = APPROVAL_EXPORT_CSV_COLUMNS,
): string[] {
  const labelled = options.header === 'label'
  const lines = [sanitizeCsvRow(columns.map((column) => (labelled ? column.label[options.lang] : column.header)))]
  for (const dto of dtos) {
    lines.push(sanitizeCsvRow(columns.map((column) => (
      labelled && column.display ? column.display(dto, options.lang) : column.value(dto)
    ))))
  }
  return lines
}

const approvalTemplateAdminGuard = rbacGuardAny(['approval-templates:manage', 'approvals:admin-templates'])
// B3-04 (design-lock 2026-07-05): the participant-facing directory picker. Unlike the template-author
// directory above, this serves ordinary approval ACTIONS (transfer / add-sign), the fill-form user
// field, and delegation self-service — those users may hold only approvals:read or :write, not the
// author capability. Least-privilege UNION of the approval participation permissions. This is a
// CANDIDATE directory, NOT an authorization fact: the actual transfer/create/delegate is still gated
// by dispatchAction / createApproval / delegation-create downstream.
const approvalParticipantDirectoryGuard = rbacGuardAny(['approvals:read', 'approvals:write', 'approvals:act'])

let approvalsDegraded = false
const allowDegradation = process.env.APPROVALS_OPTIONAL === '1'

interface ApprovalInstance {
  id: string
  status: string
  version: number
  source_system?: string | null
  // Lock §14.3 outlets #7/#7′ — `SELECT *` already returns this column; typed here (it was
  // previously untyped-but-present) so `rejectIfCancelRound`'s `{ workflow_key?: ... }` parameter
  // has a real property in common with `ApprovalInstance` (bare structural weak-type check, TS2559).
  workflow_key?: string | null
  // Columns the legacy decision door's seat mirror reads. Every legacy `/approve` and `/reject`
  // load is already a `SELECT *` on `approval_instances`, so these arrive at runtime today; they
  // are typed here (additively, all optional) so `resolveLegacyDecisionSeat` can read them without
  // a cast. No query changed to obtain them.
  published_definition_id?: string | null
  current_node_key?: string | null
  metadata?: Record<string, unknown> | null
  created_at: Date
  updated_at: Date
}

interface ApprovalRouterOptions {
  injector?: Injector
  plmAdapter?: ApprovalBridgePlmAdapter | null
  afterSalesApprovalBridgeService?: AfterSalesApprovalBridgeService
}

// Exported (additive-only; no behavior change) so a Lock-10 (S1) test can gate this hand-copied
// detector's agreement with the other two shipped copies + the canonical form in
// approval-instance-readability.ts (OD-S1-18(b): "the divergence of any one of them is a P1").
export function isPlmApprovalId(id: string): boolean {
  return id.startsWith('plm:')
}

/**
 * How `GET /api/approvals` turns its validated `sourceSystem` query value into the feed's source
 * options: `platform` / `plm` narrow to that source; `all` asks for the mixed feed AND switches the
 * tab filters to their external-source branch; an absent value keeps the legacy rule that an
 * explicitly supplied tab implies the platform feed (and no tab means the mixed feed).
 *
 * Exported so a count over a tab (the 抄送我的 / 我发起的 badges) maps the SAME query value onto
 * the SAME list options as the tab it counts — a badge that read `all` differently from the list
 * could count rows the tab never shows.
 */
export function resolveApprovalListSourceOptions(
  rawSourceSystem: string,
  tabProvided: boolean,
): { sourceSystem: 'platform' | 'plm' | undefined; includeExternalTabSources: boolean } {
  const explicit = rawSourceSystem === 'all' || rawSourceSystem === ''
    ? undefined
    : (rawSourceSystem as 'platform' | 'plm')
  return {
    sourceSystem: rawSourceSystem !== '' ? explicit : (tabProvided ? 'platform' : undefined),
    includeExternalTabSources: rawSourceSystem === 'all',
  }
}

function parsePaging(value: unknown, fallback: number, max: number = MAX_APPROVAL_PAGE_SIZE): number {
  const parsed = Number.parseInt(String(value || ''), 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback
  }
  return Math.min(parsed, max)
}

function normalizeApprovalVersion(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed
    }
  }

  return null
}

function normalizeApprovalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

// Lock-1 §K2: explicit-whitelist extraction of the submit-time requester choices (node key →
// chosen local user ids). Only the outer type is gated here; the authoritative shape / scope /
// cardinality validation is `validateAndFreezeRequesterChoices` in the service (values-free 422
// before any insert). A non-object value is treated as absent so the service's own
// "required choice missing" rejection fires instead of a generic parse error.
function extractRequesterChoices(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, string[]>
}

// Exported so `routes/todo.ts` (待办中心, todo-center-design-lock §3.0) can build the SAME
// `{ actorId, roles, permissions }` viewer contract this route uses, rather than a second
// hand-copy of actor-identity extraction. Body unchanged — every existing call site in this file
// keeps its exact current behavior.
export function resolveApprovalActorId(req: Request): string | null {
  const candidate = req.user?.id ?? req.user?.userId ?? req.user?.sub
  if (typeof candidate !== 'string') return null
  const normalized = candidate.trim()
  return normalized.length > 0 ? normalized : null
}

function resolveApprovalActorName(req: Request, fallbackId: string): string {
  const candidate = req.user?.name ?? req.user?.email ?? fallbackId
  if (typeof candidate !== 'string') return fallbackId
  const normalized = candidate.trim()
  return normalized.length > 0 ? normalized : fallbackId
}

/** The actor's display name for user-facing text: the name claim only — never the email or the id. */
function resolveApprovalActorDisplayName(req: Request, actorId: string): string | null {
  const candidate = req.user?.name
  if (typeof candidate !== 'string') return null
  const normalized = candidate.trim()
  return normalized.length > 0 && normalized !== actorId ? normalized : null
}

// Exported for the same reason as `resolveApprovalActorId` above (`routes/todo.ts` consumer).
export function resolveApprovalActorPermissions(req: Request): string[] {
  const permissions = Array.isArray(req.user?.permissions)
    ? req.user!.permissions.filter((permission): permission is string => typeof permission === 'string')
    : []
  const tokenPerms = Array.isArray((req.user as { perms?: unknown })?.perms)
    ? ((req.user as { perms: unknown }).perms as unknown[]).filter((permission): permission is string => typeof permission === 'string')
    : []
  return Array.from(new Set([...permissions, ...tokenPerms].map((permission) => permission.trim()).filter(Boolean)))
}

function resolveApprovalActorDepartmentIds(req: Request): string[] {
  const user = req.user as Record<string, unknown> | undefined
  const candidates = [
    user?.department,
    user?.departmentId,
    user?.deptId,
    user?.dept,
  ]
  const fromScalars = candidates
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim())
  const fromArrays = [user?.departmentIds, user?.departments]
    .flatMap((value) => Array.isArray(value) ? value : [])
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim())
  return Array.from(new Set([...fromScalars, ...fromArrays]))
}

function approvalSessionOrg(req: Request): { authenticatedTenantId?: string } {
  const authenticatedTenantId = isMultiOrgStrict() && actingOrgOf(req)
  return authenticatedTenantId ? { authenticatedTenantId } : {}
}

function resolveApprovalTenantId(req: Request): string | undefined {
  const candidate = req.user?.tenantId
  if (typeof candidate !== 'string') return undefined
  const normalized = candidate.trim()
  return normalized.length > 0 ? normalized : undefined
}

/**
 * Approval form grouping — design lock v2.13 §2 "org 从哪来" (acceptance A‴). Every group/link
 * endpoint below calls this FIRST, before touching the database. `orgId` appearing in the request
 * body or query string is REJECTED outright (400 `ORG_ID_NOT_ACCEPTED`) — this router's own
 * `/directory/member-groups` `orgId` is CALLER-SUPPLIED (self-documented as such at that route)
 * and is NOT the precedent to copy here. The only accepted source is `req.authenticatedTenantId`
 * (`jwt-middleware.ts`), set ONLY from the verified token's own `tenantId` claim — never
 * `req.user.tenantId`, which the `x-tenant-id` request header can backfill when the token itself
 * carries no tenant, and which this router therefore never reads for this purpose. Missing it is
 * fail-closed 403 `SESSION_ORG_REQUIRED`, zero writes on every path (a multi-org member with no
 * selected session-org — `AuthService.resolveSessionTenantId` mints `authenticatedTenantId` only
 * when the caller belongs to exactly one org — gets exactly this response on every one of these
 * endpoints; that IS this slice's J acceptance row, since no session-org picker UI exists yet).
 *
 * Returns the resolved org id, or `undefined` after already writing the error response — callers
 * must `return` immediately in that case without writing anything else.
 */
// Any appearance of `orgId` counts as "supplied", not just a non-empty string — Express's default
// query parser turns a repeated `?orgId=a&orgId=b` into an array, and a JSON body can carry any
// shape. Treating only `typeof value === 'string'` as detectable would let `?orgId=a&orgId=b` (an
// array) or a non-string body value through un-rejected even though the lock's text is "orgId
// appears in the body or query string" with no type qualifier. Blank is still tolerated (an empty
// string, or an array of only empty strings) since that is indistinguishable from the field simply
// not being set by a client that always includes the key.
function isOrgIdValuePresent(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((entry) => isOrgIdValuePresent(entry))
  return true
}

// Approval form grouping — daily-ops fix round (P3-1, groups-daily-ops-real-browser-acceptance-
// 20260920.md). `:id` on the link/unlink endpoints is bound into a query against a `uuid` column
// on BOTH sides (`approval_templates.id` in `isApprovalTemplateVisibleForGroupLink`'s SELECT,
// `approval_template_group_links.template_id` in the link/unlink service functions —
// `zzzz20260918090000_create_approval_template_groups.ts`). A malformed id (e.g. "not-a-uuid")
// never reaches `mapGroupConstraintError`: Postgres raises `22P02 invalid_text_representation` on
// the query itself, which is not a `ServiceError` and falls through `handleApprovalsError`'s
// generic branch as a bare 500 `*_FAILED` code — a client input error mis-filed as a server
// failure (measured pre-fix, real DB: 500 `APPROVAL_TEMPLATE_GROUP_LINK_FAILED` /
// `APPROVAL_TEMPLATE_GROUP_UNLINK_FAILED`). Checked BEFORE either query fires — same
// "validate request shape before any DB access" discipline as `resolveApprovalTemplateGroupOrgId`
// just below.
//
// Scope, stated as measured (P3-1a, impl-gate-A5-daily-ops-round1-20260920.md — an earlier draft
// of this comment claimed this predicate "is not narrower than any real id, only narrower than the
// strings that could never have been one", and that claim is FALSE, withdrawn here): this accepts
// the canonical 8-4-4-4-12 hex form and nothing else, case-insensitively. Postgres' own `uuid`
// input parser accepts more textual forms of the SAME value — an A/B run of this head against the
// pre-fix head on one database measured `383f976ea2f24757ac25b6f501bbb0ef` (no hyphens) and
// `{383f976e-a2f2-4757-ac25-b6f501bbb0ef}` (braces) both LINKING successfully (201/204) before this
// check and both 400 after it, and `SELECT 'a0eebc999c0b4ef8bb6d6bb9bd380a11'::uuid` /
// `SELECT '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}'::uuid` both normalize to the canonical string.
// Those are alternative spellings of a real id, not strings that "could never have been one", so
// this IS a deliberate narrowing of the accepted request shape — chosen over normalizing (strip
// braces / re-insert hyphens) because one canonical spelling per id keeps the endpoint's input
// space equal to what the product's own clients send: the UI only ever passes ids it read back
// from these APIs, which are always canonical.
//
// The real-DB census (`SELECT count(*) FROM approval_templates WHERE id::text !~
// '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'` = 0 on a freshly migrated
// database, where every id is `DEFAULT gen_random_uuid()`) is kept, with its scope corrected: it
// shows no STORED id fails this pattern, i.e. no existing row becomes unaddressable. It says
// nothing about which INPUT spellings are accepted — those are two different sets, and conflating
// them is exactly what the withdrawn sentence did.
//
// A well-formed-but-nonexistent id is UNAFFECTED — it still reaches the pre-existing 404
// `APPROVAL_TEMPLATE_NOT_FOUND` (link) / idempotent 204 (unlink) path.
const WELL_FORMED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isWellFormedUuid(value: string): boolean {
  return WELL_FORMED_UUID_PATTERN.test(value)
}

function resolveApprovalTemplateGroupOrgId(req: Request, res: Response): string | undefined {
  const bodyOrgId = isPlainRecord(req.body) ? req.body.orgId : undefined
  const queryOrgId = (req.query as Record<string, unknown> | undefined)?.orgId
  const orgIdSupplied = isOrgIdValuePresent(bodyOrgId) || isOrgIdValuePresent(queryOrgId)
  if (orgIdSupplied) {
    res.status(400).json(
      approvalErrorResponse('ORG_ID_NOT_ACCEPTED', 'orgId is not accepted in the request body or query string'),
    )
    return undefined
  }
  const authenticatedTenantId = req.authenticatedTenantId
  if (typeof authenticatedTenantId !== 'string' || authenticatedTenantId.trim().length === 0) {
    res.status(403).json(
      approvalErrorResponse('SESSION_ORG_REQUIRED', 'An authenticated session organization is required'),
    )
    return undefined
  }
  return authenticatedTenantId.trim()
}

// Exported for the approval-attachment upload route (§4.1 template-access gate): the attachment
// runtime evaluates the SAME request-derived visibility actor this router feeds into
// applyTemplateVisibilityFilter — one actor derivation, no drift between create and upload.
//
// `roles` (the role-scoped 「按角色可见」 arm) is the shared approval role set, so a role granted via
// `user_roles` makes a role-scoped template visible. `isTemplateManager` deliberately keeps reading
// the request's role CLAIMS only: manager status is not a role-seat question and is unchanged here.
export async function resolveApprovalTemplateVisibilityActor(req: Request): Promise<ApprovalTemplateVisibilityActor | undefined> {
  const userId = resolveApprovalActorId(req)
  if (!userId) return undefined
  const roles = await resolveApprovalActorRoles(req)
  const permissions = resolveApprovalActorPermissions(req)
  return {
    userId,
    departmentIds: resolveApprovalActorDepartmentIds(req),
    roles,
    permissions,
    isTemplateManager: req.user?.role === 'admin'
      || isApprovalTemplateManager(resolveApprovalActorRoleClaims(req), permissions),
    ...approvalSessionOrg(req),
  }
}

// §2 (ratified) "模板可见性仍走原权限谓词……一个组织只能给自己能看到的模板归组(挂接时按原谓词
// 校验可见)": exported (not inlined at the one call site) so a real-DB test can exercise the
// predicate directly with a NON-manager actor.
//
// CORRECTED (design-gate-A3-phase2-20260918.md §2 Q2 / P2-5; corrected AGAIN
// impl-gate-A-slice1-round4-20260918.md §2 P2-1, 2026-09-18): an earlier version of this comment
// claimed "`approvalTemplateAdminGuard` makes every actor that can reach the link endpoint today
// `isTemplateManager` (guard population ⊆ manager ⊆ sees everything)". Round 2's gate already
// real-DB falsified that once (a wildcard-code actor measured 403, not admitted — see round 3's
// report §3 P3-3). This round's own fix (the single commit this comment lives in) flipped ⊆ to ⊋,
// but grounded it in a SECOND false claim — copied verbatim from A-3's static-code-reading
// conclusion, without re-checking round 2's own real-DB result — that a wildcard
// `approval-templates:*` permission code, by itself, gets an actor past the guard. Round 4's gate
// (reviewing this very comment) independently re-tested that and real-DB falsified it a SECOND
// time, end-to-end, on this head:
//   (1) a wildcard permission code does NOT, by itself, pass the guard. `hasPermissionCode`
//       (`rbac/rbac.ts:21-25`) does expand `approval-templates:*` to match the guard's literal
//       `approval-templates:manage` string, but that is only ONE conjunct of `rbacGuardAny`'s
//       permission leg (`rbac/rbac.ts:134-142`): `requestUserHasResolvedPermission(requestUser,
//       code) && await isPermissionAllowedByNamespaceAdmission(userId, code)`. `approval-templates`
//       IS an admission-controlled resource (`approvals` is NOT — see
//       `namespace-admission.ts`'s `NON_NAMESPACED_PERMISSION_RESOURCES`), so absent an extra
//       namespace-admission grant, the second conjunct fails and BOTH `approval-templates:*` and
//       the guard's own literal `approval-templates:manage` get 403 — measured end-to-end on this
//       head, not inferred. This actor shape exists only if the same principal ALSO holds a
//       namespace-admission grant for `approval-templates`; repo-wide grants of
//       `approval-templates:*` are 0 today (all repo hits are commentary, not real grants).
//   (2) a DB-side admin — `rbacGuardAny`'s final fallback calls `isAdmin(userId)`
//       (`rbac/service.ts`, `user_roles WHERE role_id = 'admin'`), independent of anything on the
//       JWT/`req.user` this function reads (`req.user.role`, `.roles`, `.permissions`). A principal
//       admitted ONLY through that DB row is invisible to `isTemplateManager` above — this is the
//       ONLY actor shape actually demonstrated end-to-end this round (lifecycle suite's "§2(c): a
//       DB-side-admin actor" HTTP case, plus a negative control that removes the `user_roles` grant
//       and turns it 403 again).
// CORRECTED A THIRD TIME (impl-gate-A-slice1-round6-20260918.md §2 P2-1, 2026-09-18): the "strict
// superset" conclusion above is itself false — it silently required that EVERY isTemplateManager
// actor also pass the guard, which this file's own §23.6 record contradicts
// (`ZZR4-EXACT-RESULT status=403` for `perms='approval-templates:manage'` alone, the guard's own
// literal code). The two populations are mutually non-inclusive — neither contains the other —
// with one measured counterexample per direction: guard-pass/non-manager is the DB-side `isAdmin`
// leg above (§2(c)); manager/guard-fail is a principal holding only `approval-templates:manage`,
// whose permission leg here (`resolveApprovalActorPermissions` above) carries no admission
// conjunct while `rbacGuardAny`'s SAME-named leg is conjoined with
// `isPermissionAllowedByNamespaceAdmission` (`rbac/rbac.ts:134-142,146-152`) — see the lifecycle
// suite's "§2(d)" case (real HTTP + a direct call to this function on the identical claim shape,
// plus a negative control). Whether production provisioning always pairs the two grants is NOT
// measured and NOT asserted here. Correcting this CLAIM changes no runtime behavior; only what
// this comment asserts about existing behavior changes. This is exactly why exporting the
// predicate for a direct, non-manager-actor unit test (below)
// was never sufficient on its own — see the lifecycle suite's REAL, guard-passing, non-manager
// HTTP case ("§2(c): a DB-side-admin actor" block), which proves the filter still narrows what
// such an actor's link REQUEST can see, not merely what the
// predicate returns when called directly with a hand-built actor object.
//
// LINK ONLY (the lock's clause names 挂接, not unlink) — an implementer's choice to mask "exists
// but invisible" the SAME way as every other actor-gated template lookup in this router (`:921`'s
// `APPROVAL_TEMPLATE_NOT_FOUND`), not a second ratified code; a nonexistent template also returns
// `false` here (the `id = $1` predicate matches nobody), so this doubles as the group-link path's
// template-existence check — today unreachable another way (`mapGroupConstraintError` has no
// 23503 branch for `template_id`).
export async function isApprovalTemplateVisibleForGroupLink(
  templateId: string,
  actor: ApprovalTemplateVisibilityActor | undefined,
): Promise<boolean> {
  const conditions: string[] = ['id = $1']
  const params: unknown[] = [templateId]
  applyTemplateVisibilityFilter(conditions, params, 2, actor)
  const result = await query(`SELECT 1 FROM approval_templates WHERE ${conditions.join(' AND ')} LIMIT 1`, params)
  return (result.rowCount ?? 0) > 0
}

// ── A-3 backfill — design-gate A3-phase2, W7 preview ────────────────────────────────────────────
// `docs/development/approval-template-groups-phase2-backfill-design-20260918.md` §5. Read-only: no lock,
// no write — the candidate population is §5.1's I2′ predicate (`NOT EXISTS` in
// `approval_template_group_links` for this org) plus the SAME `applyTemplateVisibilityFilter`
// every other template read in this router uses (defined here, not the service file, for the SAME
// reason `isApprovalTemplateVisibleForGroupLink` above lives here rather than in
// `ApprovalTemplateGroupService.ts`: it needs `applyTemplateVisibilityFilter`, which that file does
// not import, to avoid a cross-service import for a single query).

export interface ApprovalTemplateGroupBackfillBucket {
  category: string
  action: 'create' | 'attach'
  existingGroupId: string | null
  templateIds: string[]
  templateCount: number
}

export interface ApprovalTemplateGroupBackfillSkip {
  category: string
  reason: BackfillCategorySkipReason
  templateIds: string[]
  templateCount: number
}

export interface ApprovalTemplateGroupBackfillPreview {
  scope: 'org-complete' | 'visible-to-you'
  // design-gate-A3-phase2 changesRequired #12 (P2-2, cap branch): "…超出返回 400 …
  // _BACKFILL_TOO_LARGE,并在 preview 里提前给出 candidateCount,让管理员先收窄". This is the
  // SAME population execute's `eligible` query counts and caps at
  // `APPROVAL_TEMPLATE_GROUP_BACKFILL_MAX_CANDIDATES` below — the sum of every non-skipped
  // bucket's `templateCount` (skipped rows are never candidates; execute's `eligible` query
  // filters them out via the identical `btrim(category) ~ '[!-~]'` predicate, changesRequired
  // #3) — not a separate count computed from a second query, so the two cannot drift apart.
  candidateCount: number
  buckets: ApprovalTemplateGroupBackfillBucket[]
  skipped: ApprovalTemplateGroupBackfillSkip[]
}

const EMPTY_EXISTING_GROUP_MAP: ReadonlyMap<string, string> = new Map()

export async function previewApprovalTemplateGroupBackfill(
  orgId: string,
  actor: ApprovalTemplateVisibilityActor | undefined,
): Promise<ApprovalTemplateGroupBackfillPreview> {
  // §5.1: "从未被这个 org 关联过" — the identical I2′ NOT EXISTS predicate execute's `eligible`
  // query (§3.1) uses, plus the same visibility filter every other template read applies.
  const conditions: string[] = [
    'NOT EXISTS (SELECT 1 FROM approval_template_group_links l WHERE l.org_id = $1 AND l.template_id = t.id)',
  ]
  const params: unknown[] = [orgId]
  applyTemplateVisibilityFilter(conditions, params, 2, actor)
  const candidates = await query<{ id: string; category: string | null }>(
    `SELECT t.id, t.category FROM approval_templates t WHERE ${conditions.join(' AND ')}`,
    params,
  )

  // Pass 1 — skip/eligible determination never depends on which groups already exist (§5.2:
  // `classifyBackfillCategory`'s skip branch ignores `existingGroupIdByTrimmedName`), so an empty
  // map is safe here; it only collects the set of trimmed category names pass 2 needs to look up.
  const firstPass = candidates.rows.map((row) => ({
    row,
    classification: classifyBackfillCategory(row.category, EMPTY_EXISTING_GROUP_MAP),
  }))
  const eligibleTrimmedCategories = new Set<string>()
  for (const { classification } of firstPass) {
    if (classification.action !== 'skip') eligibleTrimmedCategories.add(classification.trimmedCategory)
  }

  const existingGroupIdByTrimmedName = new Map<string, string>()
  if (eligibleTrimmedCategories.size > 0) {
    const existing = await query<{ id: string; name: string }>(
      `SELECT id, name FROM approval_template_groups
        WHERE org_id = $1 AND archived_at IS NULL AND name = ANY($2::text[])`,
      [orgId, Array.from(eligibleTrimmedCategories)],
    )
    for (const g of existing.rows) existingGroupIdByTrimmedName.set(g.name, g.id)
  }

  const bucketsByCategory = new Map<string, ApprovalTemplateGroupBackfillBucket>()
  const skippedByCategory = new Map<string, ApprovalTemplateGroupBackfillSkip>()

  for (const { row, classification: firstClassification } of firstPass) {
    if (firstClassification.action === 'skip') {
      const key = row.category ?? ''
      let bucket = skippedByCategory.get(key)
      if (!bucket) {
        bucket = { category: key, reason: firstClassification.reason, templateIds: [], templateCount: 0 }
        skippedByCategory.set(key, bucket)
      }
      bucket.templateIds.push(row.id)
      bucket.templateCount++
      continue
    }
    // Pass 2 — same category, now with the real existing-group map, to resolve create vs attach.
    const classification = classifyBackfillCategory(row.category, existingGroupIdByTrimmedName)
    if (classification.action === 'skip') continue // unreachable: pass 1 already proved this row's category non-skip
    let bucket = bucketsByCategory.get(classification.trimmedCategory)
    if (!bucket) {
      bucket = {
        category: classification.trimmedCategory,
        action: classification.action,
        existingGroupId: classification.action === 'attach' ? classification.existingGroupId : null,
        templateIds: [],
        templateCount: 0,
      }
      bucketsByCategory.set(classification.trimmedCategory, bucket)
    }
    bucket.templateIds.push(row.id)
    bucket.templateCount++
  }

  // changesRequired #12 (P2-2 cap branch): summed from the SAME bucket accumulator the `buckets`
  // array below is built from — not a third independent count — so `candidateCount` cannot drift
  // from `buckets`' own `templateCount` fields (a reader who sums `buckets[].templateCount`
  // themselves must get this exact number back; asserted in the preview `.db.test.ts`).
  let candidateCount = 0
  for (const bucket of bucketsByCategory.values()) candidateCount += bucket.templateCount

  return {
    // §5.2 changesRequired #16: "org-complete" iff `applyTemplateVisibilityFilter` is a no-op for
    // this actor (the SAME condition that function itself short-circuits on) — not "actor is a
    // manager" restated, but the literal predicate this preview's own candidate query just ran.
    scope: !actor || actor.isTemplateManager ? 'org-complete' : 'visible-to-you',
    candidateCount,
    // §3.1 "categories ← … 按字典序排序" — plain code-point order (NOT `localeCompare`, which is
    // locale/ICU-dependent and can disagree with SQL `ORDER BY` under a C-collation database; see
    // `finding_prod_pg15_never_tested` for this repo's live glibc/musl collation gap), so preview's
    // ordering cannot silently drift from whatever ORDER BY W8's execute eventually uses.
    buckets: Array.from(bucketsByCategory.values()).sort(byCategoryCodePoint),
    skipped: Array.from(skippedByCategory.values()).sort(byCategoryCodePoint),
  }
}

function byCategoryCodePoint(a: { category: string }, b: { category: string }): number {
  return a.category < b.category ? -1 : a.category > b.category ? 1 : 0
}

// ── A-3 backfill — design-gate A3-phase2, W8 execute (2026-09-18 续做步骤 17) ────────────────────
// `docs/development/approval-template-groups-phase2-backfill-design-20260918.md` §3 / §13.2 (unified lock
// order, verbatim). Lives here — not `ApprovalTemplateGroupService.ts` — for the SAME reason
// `previewApprovalTemplateGroupBackfill` and `isApprovalTemplateVisibleForGroupLink` do: it needs
// `applyTemplateVisibilityFilter`, which that service file deliberately does not import.

const APPROVAL_TEMPLATE_GROUP_BACKFILL_MAX_CANDIDATES = 500

export interface ApprovalTemplateGroupBackfillExecuteGroup {
  groupId: string
  category: string
  action: 'create' | 'attach'
  templateIds: string[]
}

export interface ApprovalTemplateGroupBackfillExecuteResult {
  batchId: string | null
  scope: 'org-complete' | 'visible-to-you'
  groups: ApprovalTemplateGroupBackfillExecuteGroup[]
}

/**
 * §3.1's single `transaction(...)` callback, `beginApprovalTemplateGroupTxn` called exactly once
 * at the top (file-header note on that function: a second call on the same client re-issues the
 * SET after other statements have run on the connection — nothing here does that). Every write
 * this function performs is either an inlined statement (L0, the eligible/existing-group reads,
 * the batch header/detail inserts — none of these have a `...WithClient` primitive to call) or a
 * call to `createApprovalTemplateGroupWithClient` / `linkApprovalTemplateToGroupWithClient`
 * (§13.2 changesRequired #9 — "must call the primitives, must not copy their statements").
 *
 * **Reconciling changesRequired #9 against changesRequired #2 (a tension the pseudocode's own
 * inlined-CTE text did not have to face, because it never called the primitive)**: #2 requires
 * `linked_at` to never round-trip through JS (a `timestamptz`'s microsecond precision is lost the
 * moment node-postgres parses it into a `Date`, then again through `toIso()`'s `toISOString()`,
 * making a later `AND linked_at = $token` compare 100% false — design-gate M4). Calling
 * `linkApprovalTemplateToGroupWithClient` and using ITS RETURNED `linkedAt` string for the
 * `..._batch_links` insert would reintroduce exactly that bug. Instead: call the primitive for
 * its actual job (the L1 `FOR UPDATE` + `archived_at` guard + the upsert itself — reused, not
 * copied, satisfying #9), then write the batch-link detail row with a SEPARATE statement whose
 * `linked_at` column is populated by a correlated `SELECT … FROM approval_template_group_links`
 * against the row that upsert just committed to THIS SAME transaction — the value is copied
 * server-side, inside one more SQL statement, and never materializes as a JS value at any point.
 * This is one extra round trip per linked template (not present in the pseudocode's inlined-CTE
 * text) in exchange for reusing the primitive verbatim rather than forking its statement — the
 * `.db.test.ts` below asserts byte-for-byte equality between the two tables' `linked_at` columns
 * via a raw SQL comparison (`l.linked_at = b.linked_at`), not JS equality, so a regression back to
 * a JS-round-tripped token would redden it the same way M4 would.
 */
export async function executeApprovalTemplateGroupBackfillWithClient(
  client: AtgTxClient,
  orgId: string,
  actor: ApprovalTemplateVisibilityActor | undefined,
  createdBy: string,
): Promise<ApprovalTemplateGroupBackfillExecuteResult> {
  const scope: 'org-complete' | 'visible-to-you' = !actor || actor.isTemplateManager ? 'org-complete' : 'visible-to-you'

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`atg:${orgId}`]) // L0

  // §13 changesRequired #3: the storability predicate lives INSIDE this query, not a loop
  // `continue` — an ineligible row that instead relied on a post-query skip would still satisfy
  // `NOT EXISTS`, so `eligible` would never be empty, so the "eligible empty ⇒ batchId: null"
  // branch below would never fire, and a CJK-only-category org would grow one empty batch header
  // row per execute call (the exact mechanism design-gate M5/changesRequired #3 names).
  // Collation caveat: this `~ '[!-~]'` range match's SQL/JS equivalence with
  // `STORABLE_GROUP_NAME_PATTERN` (ApprovalTemplateGroupService.ts) is only measured against
  // glibc/`en_US.utf8` collation — see that constant's doc-comment for the musl/`15-alpine` axis,
  // which is unverified (`finding_prod_pg15_never_tested`).
  const conditions: string[] = [
    'NOT EXISTS (SELECT 1 FROM approval_template_group_links l WHERE l.org_id = $1 AND l.template_id = t.id)',
    "btrim(t.category) ~ '[!-~]'",
  ]
  const params: unknown[] = [orgId]
  applyTemplateVisibilityFilter(conditions, params, 2, actor)
  const eligibleResult = await client.query(
    `SELECT t.id AS id, btrim(t.category) AS category FROM approval_templates t WHERE ${conditions.join(' AND ')}`,
    params,
  )
  const eligible = eligibleResult.rows as Array<{ id: string; category: string }>

  if (eligible.length === 0) {
    return { batchId: null, scope, groups: [] } // §3.2: same code path both "second sequential call" and "concurrent loser" take
  }
  if (eligible.length > APPROVAL_TEMPLATE_GROUP_BACKFILL_MAX_CANDIDATES) {
    // §13 changesRequired #12 — zero rows written; the `transaction()` wrapper below rolls back.
    throw new ServiceError(
      `Backfill candidate count ${eligible.length} exceeds the ${APPROVAL_TEMPLATE_GROUP_BACKFILL_MAX_CANDIDATES} limit`,
      400,
      'APPROVAL_TEMPLATE_GROUP_BACKFILL_TOO_LARGE',
    )
  }

  const templateIdsByCategory = new Map<string, string[]>()
  for (const row of eligible) {
    const list = templateIdsByCategory.get(row.category)
    if (list) list.push(row.id)
    else templateIdsByCategory.set(row.category, [row.id])
  }
  const categories = Array.from(templateIdsByCategory.keys()).sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0), // §3.1 "按字典序排序" — same code-point comparator as `byCategoryCodePoint`
  )

  const existingResult = await client.query(
    `SELECT id, name FROM approval_template_groups
      WHERE org_id = $1 AND archived_at IS NULL AND name = ANY($2::text[])`,
    [orgId, categories],
  )
  const existingIdByName = new Map(
    (existingResult.rows as Array<{ id: string; name: string }>).map((row) => [row.name, row.id]),
  )
  const existingIds = Array.from(existingIdByName.values())

  // §13.2 unified lock order, verbatim: L0 (above) → ONE statement, deterministic `ORDER BY id`,
  // pre-locking every EXISTING group row this call will touch → all L2 writes below. This is the
  // fix for design-gate M2 (the pre-fix per-category loop took L1 → L2 → L1, deadlocking against
  // a concurrent plain link/unlink request that takes L1 → L2 the other way).
  if (existingIds.length > 0) {
    await client.query(
      `SELECT id FROM approval_template_groups WHERE org_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE`,
      [orgId, existingIds],
    )
  }

  const batchId = `atgbb_${randomUUID()}`
  await client.query(
    `INSERT INTO approval_template_group_backfill_batches (id, org_id, created_by) VALUES ($1, $2, $3)`,
    [batchId, orgId, createdBy],
  )

  const groups: ApprovalTemplateGroupBackfillExecuteGroup[] = []
  for (const category of categories) {
    const templateIds = templateIdsByCategory.get(category) ?? []
    const existingGroupId = existingIdByName.get(category)
    let groupId: string
    let action: 'create' | 'attach'
    if (existingGroupId) {
      // Pre-locked above — this is a re-take of a row lock this transaction already holds, not a
      // new L1 acquire (§13.2's "预锁之后…退化成对本事务已持有行锁的再取").
      groupId = existingGroupId
      action = 'attach'
    } else {
      // §13 changesRequired #9: call the primitive, do not copy its statement body. New row, no
      // L1 contention (nothing else can see an uncommitted id).
      const created = await createApprovalTemplateGroupWithClient(client, orgId, category, createdBy)
      groupId = created.id
      action = 'create'
    }
    await client.query(
      `INSERT INTO approval_template_group_backfill_batch_groups (batch_id, org_id, group_id, created_new)
       VALUES ($1, $2, $3, $4)`,
      [batchId, orgId, groupId, action === 'create'],
    )

    for (const templateId of templateIds) {
      // §13 changesRequired #9: call the primitive (reuses its L1 `FOR UPDATE` + `archived_at`
      // guard + upsert) rather than inlining the upsert text a second time in this file.
      await linkApprovalTemplateToGroupWithClient(client, orgId, templateId, groupId, createdBy)
      // See this function's file-header note above: the batch-link detail row's `linked_at` is
      // populated by a server-side correlated SELECT against the row the upsert above just wrote
      // in THIS transaction — never through the primitive's JS-mapped return value — so the token
      // `..._batch_links.linked_at` will later `AND linked_at = …` match exactly in §4.2's
      // rollback (changesRequired #2's "全程不经 JS", satisfied without forking the upsert text).
      await client.query(
        `INSERT INTO approval_template_group_backfill_batch_links (batch_id, org_id, template_id, group_id, linked_at)
         SELECT $1, $2, $3, $4, l.linked_at
           FROM approval_template_group_links l
          WHERE l.org_id = $2 AND l.template_id = $3`,
        [batchId, orgId, templateId, groupId],
      )
    }

    groups.push({ groupId, category, action, templateIds })
  }

  return { batchId, scope, groups }
}

/**
 * Thin wrapper — opens the ONE `transaction(...)` call this composed operation runs on, exactly
 * like `createApprovalTemplateGroup` / `archiveApprovalTemplateGroup` / `linkApprovalTemplateToGroup`
 * do over their own `...WithClient` primitive. §13 changesRequired #11 (front half): the
 * `mapGroupConstraintError` catch wraps this ENTIRE `await transaction(...)` call, not any
 * statement inside the callback — `atg_sort_unique` is DEFERRABLE INITIALLY DEFERRED, so a real
 * collision only raises 23505 at COMMIT time, after the callback has already returned.
 */
export async function executeApprovalTemplateGroupBackfill(
  orgId: string,
  actor: ApprovalTemplateVisibilityActor | undefined,
  createdBy: string,
): Promise<ApprovalTemplateGroupBackfillExecuteResult> {
  try {
    return await transaction(async (client) => {
      const txClient = await beginApprovalTemplateGroupTxn(client)
      return executeApprovalTemplateGroupBackfillWithClient(txClient, orgId, actor, createdBy)
    })
  } catch (error) {
    throw mapGroupConstraintError(error)
  }
}

function approvalVersionConflictResponse(currentVersion: number) {
  return {
    ok: false,
    error: {
      code: 'APPROVAL_VERSION_CONFLICT',
      message: 'Approval instance version mismatch',
      currentVersion,
    },
  }
}

function approvalErrorResponse(code: string, message: string) {
  return {
    ok: false,
    error: {
      code,
      message,
    },
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFormSchemaLike(value: unknown): value is FormSchema {
  return isPlainRecord(value) && Array.isArray(value.fields)
}

function sendServiceError(res: Response, error: ServiceError): void {
  res.status(error.statusCode).json({
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  })
}

function resolvePlmAdapter(options?: ApprovalRouterOptions): ApprovalBridgePlmAdapter | null {
  if (options?.plmAdapter) {
    return options.plmAdapter
  }
  if (!options?.injector) {
    return null
  }
  return options.injector.get(IPLMAdapter) as unknown as ApprovalBridgePlmAdapter
}

function getBridgeService(options?: ApprovalRouterOptions): ApprovalBridgeService {
  return new ApprovalBridgeService(resolvePlmAdapter(options))
}

function getProductService(): ApprovalProductService {
  return new ApprovalProductService()
}

/**
 * The SHAPES a `code` is allowed to have before it may be written to a log. Everything a real
 * failure puts there fits: a PostgreSQL SQLSTATE (`42P01`, `23505`, `08006`), a Node/libpq errno
 * (`ECONNREFUSED`, `ETIMEDOUT`, `ERR_INVALID_ARG_TYPE`), an error `name` (`TypeError`,
 * `ServiceError`). Leading digits are permitted deliberately — SQLSTATE is the code an operator
 * acting on this route's failures actually reads, and a class that excluded it would classify every
 * genuine database failure as unclassified, which is the same as logging nothing at all.
 */
const RESTRICTED_ERROR_CODE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_]{0,31}$/
/** Emitted in place of anything that is not one of those shapes. Never a fragment of the input. */
const UNCLASSIFIED_ERROR_CODE = 'UNCLASSIFIED'

/**
 * A log-safe identifier for a failure. Same hazard `services/approval-attachment-gc.ts:68`
 * (`safeErrCode`) addresses — NEVER the `message`, which is free text the driver composes out of
 * whatever it was holding — but a DIFFERENT mechanism, and the difference is the point:
 *
 *   * `safeErrCode` SANITIZES: it strips the disallowed characters out and keeps the remainder, so
 *     free text that reaches `.code` survives with its separators removed. `connect ECONNREFUSED
 *     10.0.0.1:5432` becomes `connectECONNREFUSED10005432` — shorter, still the same disclosure.
 *     A length cap does not close that; it only truncates it.
 *   * this WHITELISTS: the value is tested WHOLE against the allowed shapes and is either emitted
 *     unchanged or replaced, in full, by a constant. Nothing is ever manufactured out of a value
 *     that failed the test, so there is no residue to bound.
 *
 * It is not returned to the client either: the response keeps the existing generic envelope, so
 * this narrows what is written to logs without opening a new channel in its place.
 */
function restrictedErrorCode(error: unknown): string {
  const raw = (error as { code?: unknown; name?: unknown } | null | undefined)?.code
    ?? (error as { name?: unknown } | null | undefined)?.name
  if (typeof raw !== 'string') return UNCLASSIFIED_ERROR_CODE
  return RESTRICTED_ERROR_CODE_SHAPE.test(raw) ? raw : UNCLASSIFIED_ERROR_CODE
}

function handleApprovalsError(
  res: Response,
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  degradedResponse?: () => void,
): void {
  if (error instanceof ServiceError) {
    sendServiceError(res, error)
    return
  }
  if (error instanceof PrincipalNotInOrgError || error instanceof CrossOrgReferenceError) {
    res.status(error.statusCode).json(approvalErrorResponse(error.code, error.message))
    return
  }
  if (isDatabaseSchemaError(error) && allowDegradation && degradedResponse) {
    if (!approvalsDegraded) {
      logger.warn('Approvals service degraded - tables not found')
      approvalsDegraded = true
    }
    degradedResponse()
    return
  }

  logger.error(fallbackMessage, error instanceof Error ? error : undefined)
  res.status(500).json(approvalErrorResponse(fallbackCode, fallbackMessage))
}

async function listDirectApprovalAssigneeIds(instanceId: string): Promise<string[]> {
  if (!pool) return []
  const result = await pool.query<{ assignee_id: string }>(
    `SELECT DISTINCT assignee_id
     FROM approval_assignments
     WHERE instance_id = $1
       AND is_active = TRUE
       AND assignment_type = 'user'`,
    [instanceId],
  )
  return result.rows
    .map((row) => row.assignee_id)
    .filter((userId) => typeof userId === 'string' && userId.trim().length > 0)
}

/**
 * The SERVER-DERIVED node attribution + seat verdict the two legacy decision endpoints
 * (`POST /api/approvals/:id/approve`, `POST /api/approvals/:id/reject`) write with.
 *
 * ### What was wrong
 *
 * Both legacy endpoints authorized a decision on `authenticate` + `approvals:act` + an optimistic
 * `version` + `status === 'pending'`, and then wrote the caller's `req.body.metadata` into
 * `approval_records.metadata` VERBATIM. Nothing checked that the caller held a seat at the node the
 * instance is actually stopped on, and nothing produced the `nodeKey` the row is filed under — the
 * caller supplied it. Both facts matter because `approval_records.metadata->>'nodeKey'` is read
 * back as node ATTRIBUTION by downstream consumers (e.g. `loadPriorNodeApproverDeciders`'s
 * prior-node decider map). A self-reported key is not attribution: the reader cannot tell a row a
 * seated approver wrote at their own node from a row anyone holding `approvals:act` wrote while
 * naming somebody else's node.
 *
 * ### What this establishes, and what it does not
 *
 * The verdict comes from `resolveCanDecideCurrentNode` — the SAME predicate
 * `ApprovalProductService.dispatchAction`'s 403 `APPROVAL_ASSIGNMENT_REQUIRED` gate is built from
 * and the same one the detail DTO ships as `canDecideCurrentNode`, called here rather than
 * re-derived, so the three cannot drift. Its three clauses are exactly the three the reviewer asked
 * to see proven, and each is carried by an input, not by a comment:
 *
 *   * STATUS — `resolveCanDecideCurrentNode` returns `false` unless `instance.status === 'pending'`
 *     (the callers also keep their own pre-existing 400 `APPROVAL_STATUS_INVALID` ahead of this, so
 *     a terminal instance never reaches here and its error identity is unchanged).
 *   * SEAT — `assignmentMatchesActor` over the instance's assignments: a USER seat whose
 *     `assignee_id` is the actor, or a ROLE seat whose `assignee_id` is one of the actor's resolved
 *     roles. A delegated seat is already materialised as a real assignment row at CREATE time, so
 *     it is covered with no special case; a `'source_queue'` seat matches nothing, here and at the
 *     door alike.
 *   * ROUND — the seat must be ACTIVE (`is_active = TRUE`, enforced inside `assignmentMatchesActor`
 *     and again by this function's own `WHERE`) and must sit at a key in
 *     `decidableNodeKeysForInstance` — the stored `current_node_key` plus, inside a parallel
 *     region, the pending branch frontier. A round that has ended has had its assignments
 *     deactivated and a re-activated node carries a FRESH set, so "an active seat at a decidable
 *     node key" IS the current round: there is no separate round predicate to add, and none is
 *     invented here.
 *
 * NOT seat-gated instances — a legacy platform row with no `published_definition_id`, or a `plm:`
 * mirror — keep TODAY'S authorization exactly: `decisionDoorIsSeatGated` is false for them,
 * `resolveCanDecideCurrentNode` therefore returns `true`, and the endpoints behave as they do now.
 * That is deliberate: those rows have no assignments to hold a seat in, and `/api/approvals/:id/
 * actions` does not seat-gate them either (it dispatches them to `ApprovalBridgeService`, which has
 * no assignment gate at all). Narrowing them here would refuse callers the OTHER door still
 * accepts — a second, stricter predicate, which is the drift this module exists to prevent.
 *
 * Attribution is returned ONLY for a seat-gated instance, and only as the `node_key` of the very
 * assignment that satisfied the predicate. On a non-seat-gated instance it is `null` — there is no
 * server-side seat evidence behind any node name, so no node name is written. In BOTH cases the
 * caller strips the client's own `nodeKey`/`nodeEntryEpoch` keys (see `sanitizeLegacyDecisionMetadata`):
 * a key the server cannot vouch for is never stored, whether or not the server has one of its own.
 *
 * WHAT THIS DOES NOT FIX, stated plainly so the deliverable is not read as "the legacy routes are
 * now safe": this narrows WHO may drive a legacy decision and WHAT node the resulting row is filed
 * under. It does not change what the endpoints DO — they still set the instance's terminal status
 * directly, without node progression, without the executor's completion event, and without waking
 * the bridge. A seated approver going through legacy `/approve` still strands a template-runtime
 * instance exactly as before.
 */
async function resolveLegacyDecisionSeat(
  client: { query: typeof pool.query },
  instance: ApprovalInstance,
  actorId: string,
  actorRoles: string[],
): Promise<{ allowed: boolean; seatGated: boolean; nodeKey: string | null }> {
  const row = {
    id: instance.id,
    status: instance.status,
    source_system: instance.source_system ?? null,
    published_definition_id: instance.published_definition_id ?? null,
    current_node_key: instance.current_node_key ?? null,
    metadata: instance.metadata ?? null,
  }
  const seatGated = decisionDoorIsSeatGated(row)
  if (!seatGated) {
    // Same-transaction, same-client read is skipped entirely: there is no seat to resolve, and the
    // verdict below does not consult assignments for a non-seat-gated row.
    return {
      allowed: resolveCanDecideCurrentNode({
        instance: row,
        assignments: [],
        viewerUserId: actorId,
        viewerRoles: actorRoles,
      }),
      seatGated: false,
      nodeKey: null,
    }
  }

  // SAME client as the `SELECT ... FOR UPDATE` above it, so the seat this reads is the seat the
  // instance row is locked against — never a second connection that could observe a different
  // round.
  const assignmentRows = await client.query<SeatedAssignment>(
    `SELECT node_key, is_active, assignment_type, assignee_id
       FROM approval_assignments
      WHERE instance_id = $1 AND is_active = TRUE`,
    [instance.id],
  )
  const assignments = assignmentRows.rows
  const allowed = resolveCanDecideCurrentNode({
    instance: row,
    assignments,
    viewerUserId: actorId,
    viewerRoles: actorRoles,
  })
  if (!allowed) {
    return { allowed: false, seatGated: true, nodeKey: null }
  }

  // The node the verdict came from, derived from the SAME two primitives the predicate is built
  // out of (`decidableNodeKeysForInstance` + `assignmentMatchesActor`) applied to the SAME rows —
  // so it is the key of an assignment that actually satisfied the gate, not a second guess at it.
  const decidableNodeKeys = new Set(decidableNodeKeysForInstance(row.current_node_key, row.metadata))
  const seat = assignments.find((assignment) => (
    typeof assignment.node_key === 'string'
    && decidableNodeKeys.has(assignment.node_key)
    && assignmentMatchesActor(assignment, actorId, actorRoles)
  ))
  if (!seat?.node_key) {
    // Unreachable by construction (the predicate above returned true for a seat-gated instance
    // only because some such assignment exists). Fail CLOSED rather than write an unattributed row:
    // a disagreement between the verdict and the derivation is exactly the drift this guards.
    return { allowed: false, seatGated: true, nodeKey: null }
  }
  return { allowed: true, seatGated: true, nodeKey: seat.node_key }
}

/**
 * The node-attribution keys a legacy decision row's metadata may carry. They are SERVER-DERIVED,
 * never client-supplied: a caller that sends either of them has it dropped (and the drop logged,
 * values-free — the key NAMES below are a fixed literal set, never the caller's values).
 *
 * `nodeEntryEpoch` is stripped alongside `nodeKey` even though this route only ever re-derives it
 * for a seat-gated instance: the two are read together as one attribution (`nodeKey` says which
 * node, `nodeEntryEpoch` says which ROUND of it), and leaving the round half client-writable would
 * let a caller file an honest node key under somebody else's round.
 */
const LEGACY_DECISION_SERVER_DERIVED_METADATA_KEYS = ['nodeKey', 'nodeEntryEpoch'] as const

function sanitizeLegacyDecisionMetadata(
  metadata: Record<string, unknown>,
  instanceId: string,
  derived: { nodeKey: string | null; nodeEntryEpoch: number | null },
): Record<string, unknown> {
  const dropped: string[] = []
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if ((LEGACY_DECISION_SERVER_DERIVED_METADATA_KEYS as readonly string[]).includes(key)) {
      dropped.push(key)
      continue
    }
    sanitized[key] = value
  }
  if (dropped.length > 0) {
    logger.warn(
      `Legacy approval decision on ${instanceId}: ignored client-supplied server-derived metadata key(s): ${dropped.join(', ')}`,
    )
  }
  if (derived.nodeKey !== null) {
    sanitized.nodeKey = derived.nodeKey
  }
  if (derived.nodeEntryEpoch !== null) {
    sanitized.nodeEntryEpoch = derived.nodeEntryEpoch
  }
  return sanitized
}

/** What the approval source of the todo center answers for a user whose counts are read by `readCounts`. */
function approvalSourceCount(readCounts: ApprovalCountsReader): TodoCountFetcher {
  return async () => {
    try {
      return { count: (await readCounts()).all.count, sources: { [APPROVAL_PENDING_SOURCE_NAME]: 'ok' } }
    } catch {
      return { count: 0, sources: { [APPROVAL_PENDING_SOURCE_NAME]: 'unavailable' } }
    }
  }
}

// Exported (additive-only; no behavior change) so gate `impl-gate-B2-round1-20260918.md`'s P1-1
// finding can be gated directly: all eight approval-action call sites funnel through this ONE
// function to fire both `publishApprovalCountsUpdate` and `publishTodoCountsUpdate` on the same
// `uniqueUsers` set (design MD §5.1's by-construction argument), so a wiring test gating THIS
// function's own body is the right anchor — it does not, by itself, prove any given call site
// actually reaches this function; that half stays the grep/by-construction argument. Mirrors
// `isPlmApprovalId`'s export.
//
// `permissions` (optional, additive): a caller that knows a user's permission context passes it and
// both publishers compute that user's count with it. No approval-side call site passes it, so for them
// nothing changes — the publishers are called exactly as before, with no `permissions` key. The
// attendance-side cancel-round entry passes it (`approval-cancel-round-entry-port.ts`).
//
// `owner` is the approval the event is about, or the organization of the session when the action
// covers several approvals. In strict organization mode only its active members are told, and their
// roles and counts are read together: the number of statements does not grow with the recipients.
export async function publishApprovalCountsForUsers(
  options: ApprovalRouterOptions | undefined,
  users: Array<{ userId: string; roles?: string[]; permissions?: string[] }>,
  reason: string,
  owner: { instanceId: string } | { organizationId: string | undefined },
): Promise<void> {
  const uniqueUsers = new Map<string, { roles?: string[]; permissions?: string[] }>()
  for (const user of users) {
    const userId = user.userId.trim()
    if (!userId || uniqueUsers.has(userId)) continue
    uniqueUsers.set(userId, {
      ...(Array.isArray(user.roles) ? { roles: user.roles } : {}),
      ...(Array.isArray(user.permissions) ? { permissions: user.permissions } : {}),
    })
  }
  const recipients = await commentPushRecipients(owner, [...uniqueUsers.keys()])
  const strict = isMultiOrgStrict()

  // A recipient handed over WITHOUT a role set (every other user an action touches — the next
  // handlers, the requester, reminded assignees) gets the role set their own count read resolves
  // (`resolveApprovalPushRecipientRoles`: `users.role` ∪ `user_roles` role ids), so a pending item
  // seated on any of their roles is counted in the push as it is in GET. If that read fails, THAT
  // recipient's push is skipped and logged — never sent with a narrower number.
  const storedRoles = strict
    ? loadApprovalRoleIdsOfUsers(recipients.map(({ userId }) => userId).filter((userId) => !uniqueUsers.get(userId).roles))
    : null
  const resolved = (await Promise.all(recipients.map(
    async ({ userId }): Promise<[string, { roles: string[]; permissions?: string[] }] | null> => {
      const entry = uniqueUsers.get(userId)
      if (entry.roles) return [userId, { ...entry, roles: entry.roles }]
      try {
        const roles = storedRoles ? (await storedRoles).get(userId) ?? [] : await resolveApprovalPushRecipientRoles(userId)
        return [userId, { ...entry, roles }]
      } catch (error) {
        logger.error(
          `Approval count push skipped for one recipient (${reason}): role read failed`,
          error instanceof Error ? error : undefined,
        )
        return null
      }
    },
  ))).filter((entry): entry is [string, { roles: string[]; permissions?: string[] }] => entry !== null)

  // One owner has one organization, the same for every recipient.
  const organizationId = recipients[0]?.actingOrgId
  let counts: ReturnType<typeof countApprovalPendingForViewers> | undefined
  const countsOf = (userId: string): ApprovalCountsReader => async () => {
    counts ??= countApprovalPendingForViewers(
      pool, resolved.map(([actorId, { roles, permissions }]) => ({ actorId, roles, permissions: permissions ?? [] })), organizationId ?? null,
    )
    return (await counts).get(userId)
  }
  await Promise.all(resolved.map(([userId, { roles, permissions }]) => Promise.all([
    publishApprovalCountsUpdate({
      injector: options?.injector,
      logger,
      userId,
      roles,
      ...(permissions ? { permissions } : {}),
      reason,
      organizationId,
      ...(strict ? { readCounts: countsOf(userId) } : {}),
    }),
    // Use the same pending source registry as GET /api/todo/count.
    publishTodoCountsUpdate({
      injector: options?.injector,
      logger,
      userId,
      roles,
      ...(permissions ? { permissions } : {}),
      reason,
      organizationId,
      // An approval action can only change the approval source's number.
      sources: [APPROVAL_PENDING_SOURCE_NAME],
      ...(strict ? { countPendingForUser: approvalSourceCount(countsOf(userId)) } : {}),
    }),
  ])))
}

/**
 * H-5 — the SETTLEMENT half of the legacy decision doors.
 *
 * `POST /api/approvals/:id/approve` and `.../reject` used to write the terminal status and the
 * audit row THEMSELVES, with raw SQL, for every platform instance — including the ones the
 * TEMPLATE RUNTIME owns. For a runtime instance that is not a decision, it is a bare status flip:
 * the node cursor is never advanced (`current_node_key` keeps pointing at the node just decided),
 * the remaining approvers' seats stay active, no completion event is built or enqueued, and none of
 * the three completion consumers (`approval-bridge`, `approval-trigger`, `approval-projection`, see
 * `multitable/automation-routing-manifest.ts`) nor the record form write-back ever hear about it.
 * On a two-step graph A -> B, a seated approver at A could mark the whole instance `approved`
 * with B never decided.
 *
 * This routes those instances through the SAME service method the `/actions` door calls
 * (`ApprovalProductService.dispatchAction`) rather than through a second copy of its settlement.
 * There is deliberately no shared "settlement function" extracted out of `dispatchAction`: its
 * approve arm is the executor resolution (aggregation modes, parallel regions, auto-approval and
 * cc cascades, node activation epochs, the completion event) and a second copy of it is precisely
 * the drift this slice exists to remove.
 *
 * The instance row is re-read after the dispatch because `UnifiedApprovalDTO` carries no `version`
 * and the legacy envelope's `data.version` is part of this route's published shape.
 *
 * TWO riders are forwarded besides the comment, and both exist because this door publishes
 * something `/actions` does not:
 *
 *   * `expectedVersion` — the optimistic-lock precondition. The caller's `version` was already
 *     checked under THIS route's lock, but that lock has to be handed back before the call (the
 *     settlement re-locks the row on a second connection), so without this rider the check would
 *     be advisory: it would say "your read was current when you read it", not "your decision is
 *     being applied to the state you read". Passed down, it is re-checked inside the settlement
 *     transaction, under the lock the write itself is made under.
 *   * `reason` — this door's own `approval_records.reason` column, which `/reject` collects under a
 *     400 `APPROVAL_REJECTION_REASON_REQUIRED` and which the shared writer would otherwise leave
 *     NULL. `null` for `/approve`, which has never had the column.
 */
async function settleLegacyDecisionThroughSharedPath(
  productService: ApprovalProductService,
  id: string,
  action: 'approve' | 'reject',
  comment: string | null,
  actor: { userId: string; userName: string; roles: string[]; ip: string | null; userAgent: string | null },
  precondition: { expectedVersion: number; reason: string | null },
): Promise<{ status: string; version: number }> {
  await productService.dispatchAction(
    id,
    {
      action,
      // The caller's `metadata` is NOT forwarded: `dispatchAction` derives every attribution key
      // (`nodeKey`, `nodeEntryEpoch`, `nextNodeKey`, `approvalMode`, ...) server-side, and handing
      // it a client blob would re-open the attribution hole the seat/attribution slice just closed.
      ...(comment !== null ? { comment } : {}),
      expectedVersion: precondition.expectedVersion,
      ...(precondition.reason !== null ? { reason: precondition.reason } : {}),
    },
    actor,
  )
  if (!pool) {
    throw new ServiceError('Database not available', 503, 'APPROVALS_DATABASE_UNAVAILABLE')
  }
  const settled = await pool.query<{ status: string; version: number | string }>(
    `SELECT status, version FROM approval_instances WHERE id = $1`,
    [id],
  )
  const row = settled.rows[0]
  if (!row) {
    // Unreachable by construction: the dispatch above committed against this very row. Fail closed
    // rather than answer `ok: true` with a status nobody read.
    throw new ServiceError('Approval instance not found', 404, 'APPROVAL_NOT_FOUND')
  }
  return { status: row.status, version: Number(row.version) }
}

/**
 * A `ServiceError` raised by the shared settlement path, rendered in the LEGACY envelope
 * (`{ ok: false, error }`) that every other refusal on these two routes already uses — the status
 * code and the error CODE are the service's own, so a refusal keeps its identity instead of being
 * flattened to `500 APPROVAL_APPROVE_FAILED` by the outer catch. `details` is forwarded when the
 * service supplied one (it is values-free by the service's own contract, e.g. `{ nodeKey }`).
 */
function legacyDecisionServiceErrorResponse(error: ServiceError) {
  return {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  }
}

/**
 * ONE 409 SHAPE per endpoint. The optimistic-lock precondition is now checked in TWO places on
 * these two routes — this route's own pre-check, under its own `FOR UPDATE` lock, and the shared
 * settlement path's re-check, under the lock the write is actually made under (see
 * `ApprovalActionRequest.expectedVersion`) — and BOTH are reachable, which one fires depending on
 * whether a concurrent decision landed inside the window between them.
 *
 * Rendering the second one with the generic mapper above would give this endpoint two different
 * bodies for one error code (`error.currentVersion` from `approvalVersionConflictResponse` vs
 * `error.details.currentVersion` from the generic mapper), selected by interleaving. So a version
 * conflict raised by the settlement is rendered in the SAME envelope this route has always
 * published for one. `fallbackCurrentVersion` is the version this route read under its own lock,
 * used only if the service ever raises the code without the detail.
 */
function legacyDecisionErrorResponse(error: ServiceError, fallbackCurrentVersion: number) {
  if (error.code === 'APPROVAL_VERSION_CONFLICT') {
    const detailed = Number(error.details?.currentVersion)
    return approvalVersionConflictResponse(Number.isFinite(detailed) ? detailed : fallbackCurrentVersion)
  }
  return legacyDecisionServiceErrorResponse(error)
}

export function approvalsRouter(options?: ApprovalRouterOptions): Router {
  const r = Router()
  const productService = getProductService()

  r.get('/api/approval-templates', authenticate, rbacGuard('approvals:read'), async (req: Request, res: Response) => {
    try {
      const actor = await resolveApprovalTemplateVisibilityActor(req)
      if (!actor) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const page = parsePaging(req.query.page, 1, Number.MAX_SAFE_INTEGER)
      const pageSize = parsePaging(req.query.pageSize, 20)
      const { limit, offset } = resolveApprovalListPaging(page, pageSize)

      // Approval form grouping lock v2.13 §6 phase 3 (A-4), §4 rows C/J — this two-clause request
      // shape check was requested up from A-1/A-2 (supplementary checklist lane-A #5) and lands
      // here: `section=` and `?category=` are mutually exclusive, and an unrecognized `section=`
      // token is a 400, never a silent fall-through to the unsectioned list (that fall-through is
      // literally row C's own mutation target — "去掉 section 过滤 ⇒ 分页跨桶"). Both checks run
      // BEFORE any DB access. Category-conflict is checked first (a structural shape conflict,
      // same footing as `resolveApprovalTemplateGroupOrgId`'s own body/query `orgId` check ahead
      // of its session check) so a request combining both never depends on which order errors
      // happen to surface in.
      const sectionRaw = req.query.section
      if (sectionRaw !== undefined) {
        if (isOrgIdValuePresent(req.query.category)) {
          return res.status(400).json(
            approvalErrorResponse(
              'APPROVAL_TEMPLATE_SECTION_CATEGORY_CONFLICT',
              'section and category cannot be combined',
            ),
          )
        }
        // A repeated `?section=a&section=b` query key parses to an ARRAY, not a string — treating
        // that (or any other non-string) as "no section" would silently degrade to the unsectioned
        // list, the same fail-open shape the category check above guards against.
        const sectionToken = typeof sectionRaw === 'string' && sectionRaw.length > 0
          ? parseApprovalTemplateSectionToken(sectionRaw)
          : null
        if (!sectionToken) {
          return res.status(400).json(
            approvalErrorResponse('APPROVAL_TEMPLATE_SECTION_TOKEN_INVALID', 'Unknown section token'),
          )
        }
        const sectionOrgId = resolveApprovalTemplateGroupOrgId(req, res)
        if (!sectionOrgId) return
        const sectioned = await listApprovalTemplatesBySection({
          orgId: sectionOrgId,
          token: sectionToken,
          actor,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          limit,
          offset,
        })
        return res.json({
          data: sectioned.data,
          total: sectioned.total,
          limit,
          offset,
          section: sectionRaw,
        })
      }

      // Wave 2 WP4 slice 1 — `?category=xxx` equality filter. Empty / missing
      // leaves the filter unset, which matches all categories AND uncategorized
      // rows (same semantics as before the slice).
      const rawCategory = typeof req.query.category === 'string' ? req.query.category.trim() : ''
      const result = await productService.listTemplates({
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        category: rawCategory.length > 0 ? rawCategory : undefined,
        actor,
        limit,
        offset,
      })

      res.json({
        data: result.data,
        total: result.total,
        limit,
        offset,
      })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_LIST_FAILED',
        'Failed to list approval templates',
      )
    }
  })

  // Wave 2 WP4 slice 1 — served *above* `/api/approval-templates/:id` so
  // Express's matcher does not mistake `categories` for a template id.
  r.get('/api/approval-templates/categories', authenticate, rbacGuard('approvals:read'), async (req: Request, res: Response) => {
    try {
      const actor = await resolveApprovalTemplateVisibilityActor(req)
      if (!actor) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const data = await productService.listTemplateCategories(actor)
      res.json({ data })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_CATEGORY_LIST_FAILED',
        'Failed to list approval template categories',
      )
    }
  })

  // Directory lookups for the authoring assignee picker. Registered BEFORE
  // '/api/approval-templates/:id' so 'directory' is not matched as an :id.
  // Gated by approval-templates:manage OR the split template-admin capability (same authoring permission as create/publish).
  r.get('/api/approval-templates/directory/users', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q || '').trim()
      const limit = Number.parseInt(String(req.query.limit ?? '20'), 10)
      const users = await searchDirectoryUsers(q, Number.isFinite(limit) ? limit : 20, approvalSessionOrg(req))
      res.json({ users })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_USERS_FAILED', 'Failed to search directory users')
    }
  })

  r.get('/api/approval-templates/directory/roles', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const roles = await listDirectoryRoles(approvalSessionOrg(req))
      res.json({ roles })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_ROLES_FAILED', 'Failed to list directory roles')
    }
  })

  // RA-1b CURATED-VOCABULARY — DEDICATED formula-condition role picker. Returns ONLY roles with
  // approval_usable=true (the curated set the publish/dry-run HARD GATE enforces). Distinct from
  // /directory/roles, which is the shared author picker that ALSO serves static_role approver selection and
  // intentionally returns ALL roles. Curating only requester.role (NOT static_role) is the ratified scope.
  r.get('/api/approval-templates/directory/formula-roles', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const roles = await listFormulaConditionRoles(approvalSessionOrg(req))
      res.json({ roles })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_FORMULA_ROLES_FAILED', 'Failed to list formula-condition roles')
    }
  })

  // Lock-1 §K1 / OD-L1-2(a) — the `user_group` authoring PICKER: `orgId`-partitioned listing of
  // groups CURATED (bound) for approval use — id + name + member COUNT only, never the member
  // list itself (values-free re: member identity). Convenience only, same split as
  // /directory/formula-roles vs. the publish hard gate: the actual curation boundary is
  // `assertUserGroupSourcesBoundToOrg` + `ensurePlatformAdmin`-gated bind, independent of this
  // route. In strict mode the required partition key must match the session organization.
  r.get('/api/approval-templates/directory/member-groups', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = String(req.query.orgId || '').trim()
      if (!orgId) {
        return res.status(400).json(approvalErrorResponse('APPROVAL_ORG_ID_REQUIRED', 'orgId is required'))
      }
      const groups = await listBoundMemberGroups(orgId, approvalSessionOrg(req))
      res.json({ groups })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_MEMBER_GROUPS_FAILED', 'Failed to list bound member groups')
    }
  })

  // Lock-1 §K1 / OD-L1-2(a) — THE CURATED PATH: the only sanctioned way to add/remove an
  // `(org_id, group_id)` binding row. Gated by `ensurePlatformAdmin` — DELIBERATELY STRONGER than
  // the picker GET above and every other `/directory/*` route on this seam. Curation is the
  // control OD-L1-2(a) names ("curated per-org binding table"): the whole point of a curated
  // vocabulary is that the constrained principal (a template author, `approval-templates:manage`)
  // cannot self-expand their own routing reach to a member set they cannot even enumerate — the
  // picker returns id/name/memberCount only, never the roster. `approvalTemplateAdminGuard` is the
  // SAME permission `/publish` requires and this repo deliberately admits non-admin authors under
  // it, so gating bind/unbind there would make curation self-service for the exact principal it
  // exists to constrain (mirrors the shipped `scope-templates/:templateId/member-groups/
  // :action(assign|unassign)` admin pattern at routes/admin-users.ts:2383, whose first statement is
  // `ensurePlatformAdmin` — as is EVERY other `platform_member_groups` write/list surface in this
  // codebase; RA-1b's own named precedent, `roles.approval_usable`, has NO API write path at all).
  // `groupId` existence is verified BEFORE bind so a dangling reference surfaces as a clean 404,
  // never a raw FK-violation 500.
  r.post('/api/approval-templates/directory/member-groups/:action(bind|unbind)', authenticate, async (req: Request, res: Response) => {
    try {
      const adminUserId = await ensurePlatformAdmin(req, res)
      if (!adminUserId) return
      const action = req.params.action
      const orgId = String(req.body?.orgId || '').trim()
      const groupId = String(req.body?.groupId || '').trim()
      if (!orgId) {
        return res.status(400).json(approvalErrorResponse('APPROVAL_ORG_ID_REQUIRED', 'orgId is required'))
      }
      if (!groupId) {
        return res.status(400).json(approvalErrorResponse('APPROVAL_GROUP_ID_REQUIRED', 'groupId is required'))
      }
      const access = approvalSessionOrg(req)
      const params: unknown[] = [groupId]
      const groupExists = await query<{ id: string }>(
        `SELECT id FROM platform_member_groups WHERE id = $1${orgGroupCondition(access, 'org_id', params)} LIMIT 1`,
        params,
      )
      if (!groupExists.rows.length || (isMultiOrgStrict() && orgId !== access.authenticatedTenantId)) {
        return res.status(404).json(approvalErrorResponse('PLATFORM_MEMBER_GROUP_NOT_FOUND', 'Platform member group not found'))
      }
      if (action === 'bind') {
        await bindApprovalUsableMemberGroup(orgId, groupId, adminUserId)
      } else {
        await unbindApprovalUsableMemberGroup(orgId, groupId)
      }
      const groups = await listBoundMemberGroups(orgId, access)
      res.json({ groups })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_MEMBER_GROUP_BIND_FAILED', 'Failed to update member group binding')
    }
  })

  // FC-4 — approval-specific formula-condition dry-run. This intentionally uses the
  // exact approval evaluator from publish/execution and stays separate from the
  // sheet-scoped multitable formula dry-run API.
  r.post('/api/approval-templates/formula-condition/dry-run', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const body = isPlainRecord(req.body) ? req.body : {}
      const expression = typeof body.expression === 'string' ? body.expression : ''
      const formSchema = body.formSchema
      const formData = body.formData

      if (!expression.trim()) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_FORMULA_DRY_RUN_INVALID_REQUEST', 'expression is required'),
        )
      }
      if (!isFormSchemaLike(formSchema)) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_FORMULA_DRY_RUN_INVALID_REQUEST', 'formSchema.fields is required'),
        )
      }
      if (!isPlainRecord(formData)) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_FORMULA_DRY_RUN_INVALID_REQUEST', 'formData object is required'),
        )
      }

      // RA-1b CURATED-VOCABULARY — run the SAME curated gate as publish so preview and publish never
      // diverge: any `requester.role in [...]` literal not in the curated set (roles.approval_usable=true)
      // is rejected as success:false / APPROVAL_REQUESTER_ROLE_NOT_CURATED. Skip the DB read entirely when
      // the formula has no role literals. A curated-set read failure surfaces via the outer catch (500).
      const roleLiterals = extractRequesterRoleLiterals(expression)
      if (roleLiterals.length > 0) {
        const curated = await fetchCuratedApprovalRoleIds(undefined, approvalSessionOrg(req))
        const uncurated = roleLiterals.filter((roleId) => !curated.has(roleId))
        if (uncurated.length > 0) {
          return res.json({
            data: {
              success: false,
              error: {
                code: 'APPROVAL_REQUESTER_ROLE_NOT_CURATED',
                message: `requester.role routes on role(s) not approved for approval routing: ${uncurated.join(', ')}`,
              },
            },
          })
        }
      }

      try {
        assertApprovalConditionFormulaValidForSchema(expression, formSchema)
        // RA-1a/title/role: optional sample requester context so `requester.department` / `requester.title` /
        // `requester.role in [...]` conditions are previewable here. Non-authoritative (RA-3) — the real value
        // is server-resolved + frozen at create, never client-supplied.
        const requesterContext = isPlainRecord(body.requester)
          ? {
              department: typeof body.requester.department === 'string' ? body.requester.department : null,
              title: typeof body.requester.title === 'string' ? body.requester.title : null,
              roles: Array.isArray(body.requester.roles)
                ? body.requester.roles.filter((r): r is string => typeof r === 'string')
                : null,
            }
          : null
        const result = evaluateApprovalConditionFormula(expression, formData, requesterContext)
        return res.json({ data: { success: true, result } })
      } catch (error) {
        if (error instanceof ApprovalConditionFormulaError) {
          return res.json({
            data: {
              success: false,
              error: {
                code: 'APPROVAL_FORMULA_CONDITION_DRY_RUN_FAILED',
                message: error.message,
              },
            },
          })
        }
        throw error
      }
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_FORMULA_DRY_RUN_FAILED',
        'Failed to dry-run approval condition formula',
      )
    }
  })

  // RP-3 (B3-06 authoring 试运行): template author's read-only dry-run of the LATEST/draft version.
  // Guarded by approvalTemplateAdminGuard (canManageTemplates) — this is the ONLY surface that
  // accepts sampleRequesterId, the org-structure probe vector owner order ③ isolates here (the
  // B3-05 requester surface never accepts a requester override). Zero writes (RP-1 substrate).
  r.post('/api/approval-templates/:id/route-preview', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const actorId = resolveApprovalActorId(req)
      if (!actorId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const templateId = typeof req.params.id === 'string' ? req.params.id.trim() : ''
      const sampleFormData =
        req.body?.sampleFormData && typeof req.body.sampleFormData === 'object' && !Array.isArray(req.body.sampleFormData)
          ? req.body.sampleFormData as Record<string, unknown>
          : null
      const sampleRequesterId = typeof req.body?.sampleRequesterId === 'string' ? req.body.sampleRequesterId.trim() : ''

      if (!templateId || !sampleFormData) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'templateId (path) and sampleFormData are required',
          },
        })
      }

      const sampleRequesterChoices = extractRequesterChoices(req.body?.sampleRequesterChoices)
      const preview = await productService.previewTemplateRoute(
        { templateId, formData: sampleFormData, ...(sampleRequesterChoices !== undefined ? { requesterChoices: sampleRequesterChoices } : {}) },
        {
          userId: actorId,
          ...approvalSessionOrg(req),
          userName: resolveApprovalActorName(req, actorId),
          email: typeof req.user?.email === 'string' ? req.user.email : undefined,
          tenantId: resolveApprovalTenantId(req),
          department: typeof req.user?.department === 'string' ? req.user.department : undefined,
          departmentIds: resolveApprovalActorDepartmentIds(req),
          roles: await resolveApprovalActorRoles(req),
          // Template-manager status stays on the request's role claims (see isApprovalTemplateManager).
          adminRoleClaims: resolveApprovalActorRoleClaims(req),
          permissions: resolveApprovalActorPermissions(req),
        },
        // The sample requester is identified by id only; org relations / directory roles / dept /
        // title are resolved fresh from the DB by that id inside the substrate (never client-supplied).
        sampleRequesterId ? { sampleRequester: { userId: sampleRequesterId } } : {},
      )

      // Conform to the ratified §3 output contract ({ route, truncated? }); the substrate's
      // internal totalSteps is not part of the endpoint contract.
      res.json({ route: preview.route, truncated: preview.truncated })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_PREVIEW_FAILED',
        'Failed to preview the approval template route',
      )
    }
  })

  r.post('/api/approval-templates', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const template = await productService.createTemplate({
        key: req.body?.key,
        name: req.body?.name,
        description: req.body?.description,
        category: req.body?.category,
        visibilityScope: req.body?.visibilityScope,
        slaHours: req.body?.slaHours,
        formSchema: req.body?.formSchema,
        approvalGraph: req.body?.approvalGraph,
      }, approvalSessionOrg(req))
      res.status(201).json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_CREATE_FAILED',
        'Failed to create approval template',
      )
    }
  })

  r.get('/api/approval-templates/:id', authenticate, rbacGuard('approvals:read'), async (req: Request, res: Response) => {
    try {
      const actor = await resolveApprovalTemplateVisibilityActor(req)
      if (!actor) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const template = await productService.getTemplate(req.params.id, actor)
      if (!template) {
        return res.status(404).json(
          approvalErrorResponse('APPROVAL_TEMPLATE_NOT_FOUND', 'Approval template not found'),
        )
      }
      res.json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_FETCH_FAILED',
        'Failed to fetch approval template',
      )
    }
  })

  r.patch('/api/approval-templates/:id', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const template = await productService.updateTemplate(req.params.id, {
        expectedRevision: req.body?.expectedRevision,
        key: req.body?.key,
        name: req.body?.name,
        description: req.body?.description,
        // Wave 2 WP4 slice 1 — only pass `category` along when the caller
        // explicitly included it, so an absent field does not wipe existing
        // values. `null` is a legitimate "clear" signal.
        ...('category' in (req.body ?? {}) ? { category: req.body.category } : {}),
        ...('visibilityScope' in (req.body ?? {}) ? { visibilityScope: req.body.visibilityScope } : {}),
        ...('slaHours' in (req.body ?? {}) ? { slaHours: req.body.slaHours } : {}),
        formSchema: req.body?.formSchema,
        approvalGraph: req.body?.approvalGraph,
      }, approvalSessionOrg(req))
      res.json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_UPDATE_FAILED',
        'Failed to update approval template',
      )
    }
  })

  // Wave 2 WP4 slice 1 — clone an existing template as a new draft. Always
  // creates the clone as draft; no `published_definition` is copied over, so
  // the caller must publish the clone separately before it can initiate
  // instances. Mounted *before* the per-id publish route would not matter
  // (path is distinct), but we keep it adjacent to the other per-id routes.
  r.post('/api/approval-templates/:id/clone', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const template = await productService.cloneTemplate(req.params.id, approvalSessionOrg(req))
      res.status(201).json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_CLONE_FAILED',
        'Failed to clone approval template',
      )
    }
  })

  r.post('/api/approval-templates/:id/publish', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const actorUserId = resolveApprovalActorId(req)
      const version = await productService.publishTemplate(req.params.id, {
        ...approvalSessionOrg(req),
        expectedRevision: req.body?.expectedRevision,
        policy: req.body?.policy,
        // B3-09 — optional publish note; the service normalizes (trim, empty->null, length cap).
        note: req.body?.note,
        // FWB-0 Layer 2: publisher identity for record-link target sheet read authorization.
        actorUserId: actorUserId ?? null,
        // Lock-1 §K1 / OD-L1-2(a) — optional; the service normalizes blank/absent to DEFAULT_ORG_ID.
        orgId: typeof req.body?.orgId === 'string' ? req.body.orgId : null,
      })
      res.json(version)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_PUBLISH_FAILED',
        'Failed to publish approval template',
      )
    }
  })

  // B3-08 (模板治理 — 用量/blast-radius): fetched by the FE archive confirm dialog BEFORE the
  // archive call so the admin sees the instance count first (mirrors the ruleStats /
  // automationDeleteRuleConfirmMessage precedent). Read-only; safe to call for a template of any
  // status.
  r.get('/api/approval-templates/:id/usage', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const usage = await productService.getTemplateUsage(req.params.id, approvalSessionOrg(req))
      res.json(usage)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_USAGE_FETCH_FAILED',
        'Failed to fetch approval template usage',
      )
    }
  })

  // B3-08 (模板治理 — 停用/启用): PUBLISHED <-> ARCHIVED. Archived templates cannot be the target of
  // a new createApproval/route-preview (assembleCreationContext's published-status gate already
  // fails closed for any non-'published' status); already-running instances are untouched.
  r.post('/api/approval-templates/:id/archive', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const template = await productService.archiveTemplate(req.params.id, approvalSessionOrg(req))
      res.json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_ARCHIVE_FAILED',
        'Failed to archive approval template',
      )
    }
  })

  r.post('/api/approval-templates/:id/unarchive', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const template = await productService.unarchiveTemplate(req.params.id, approvalSessionOrg(req))
      res.json(template)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_UNARCHIVE_FAILED',
        'Failed to unarchive approval template',
      )
    }
  })

  // B3-09 (模板治理 — 版本历史): newest-first summary rows (no formSchema/approvalGraph payloads —
  // the per-version detail endpoint below serves those on demand). Same admin guard as the rest
  // of the template-authoring surface.
  r.get('/api/approval-templates/:id/versions', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const versions = await productService.listTemplateVersions(req.params.id, approvalSessionOrg(req))
      res.json({ versions })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_VERSIONS_FETCH_FAILED',
        'Failed to fetch approval template versions',
      )
    }
  })

  r.get('/api/approval-templates/:id/versions/:versionId', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const version = await productService.getTemplateVersion(req.params.id, req.params.versionId, approvalSessionOrg(req))
      if (!version) {
        return res.status(404).json(
          approvalErrorResponse('APPROVAL_TEMPLATE_VERSION_NOT_FOUND', 'Approval template version not found'),
        )
      }
      res.json(version)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_VERSION_FETCH_FAILED',
        'Failed to fetch approval template version',
      )
    }
  })

  // Restoring never mutates a historical row or switches the active published definition. It
  // copies the selected snapshot into a new draft and uses expectedLatestVersionId to reject a
  // stale history view instead of silently overwriting a newer authoring change.
  r.post('/api/approval-templates/:id/versions/:versionId/restore', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const version = await productService.restoreTemplateVersion(
        req.params.id,
        req.params.versionId,
        { expectedLatestVersionId: req.body?.expectedLatestVersionId },
        approvalSessionOrg(req),
      )
      res.status(201).json(version)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_VERSION_RESTORE_FAILED',
        'Failed to restore approval template version',
      )
    }
  })

  // ── Approval form grouping — design lock v2.13 (RATIFIED 2026-09-18), §6 phase 1 ────────────
  // I7: writes gated by `approvalTemplateAdminGuard` (same as `/api/approval-templates` itself,
  // `:803/:851/:940/:954`); the one read below by `rbacGuard('approvals:read')` (same as `:531`).
  // Every handler resolves `orgId` via `resolveApprovalTemplateGroupOrgId` FIRST — before any
  // service call — so a rejected/missing org never reaches the database (A‴, zero writes).

  r.get('/api/approval-template-groups', authenticate, rbacGuard('approvals:read'), async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const groups = await listApprovalTemplateGroups(orgId)
      res.json({ groups })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_LIST_FAILED', 'Failed to list approval template groups')
    }
  })

  r.post('/api/approval-template-groups', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const actorId = resolveApprovalActorId(req)
      if (!actorId) {
        return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_REQUIRED', 'Authenticated actor is required'))
      }
      const name = typeof req.body?.name === 'string' ? req.body.name : ''
      const group = await createApprovalTemplateGroup(orgId, name, actorId)
      res.status(201).json({ group })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_CREATE_FAILED', 'Failed to create approval template group')
    }
  })

  r.patch('/api/approval-template-groups/:id', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const name = typeof req.body?.name === 'string' ? req.body.name : ''
      const group = await renameApprovalTemplateGroup(orgId, req.params.id, name)
      res.json({ group })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_RENAME_FAILED', 'Failed to rename approval template group')
    }
  })

  r.post('/api/approval-template-groups/:id/archive', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const group = await archiveApprovalTemplateGroup(orgId, req.params.id)
      res.json({ group })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_ARCHIVE_FAILED', 'Failed to archive approval template group')
    }
  })

  r.post('/api/approval-template-groups/:id/unarchive', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const group = await unarchiveApprovalTemplateGroup(orgId, req.params.id)
      res.json({ group })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_UNARCHIVE_FAILED', 'Failed to unarchive approval template group')
    }
  })

  // Reorder — design lock v2.13 §6 phase 3 (A-4), §3 I3 / §4 acceptance E (phase-3 leg) / §6 表第
  // 3 行. Body is the ORG'S FULL permutation of its currently-active group ids (§3 I3: "分期 3
  // 拖拽后整体重排 1..n", a full re-rank, not a delta). Shape (array of non-blank strings) is
  // checked here, BEFORE any DB access (same "org resolved / request validated before any write"
  // discipline as every other handler in this block); the SET-equality check against the org's
  // actual active ids happens inside the service's own L0 critical section (no TOCTOU window
  // between validating the set and writing it) and raises the dedicated `GROUP_REORDER_SET_MISMATCH`
  // code for every shape of mismatch (missing / extra / duplicate / archived id).
  r.post('/api/approval-template-groups/reorder', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const rawIds = req.body?.groupIds
      if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
        return res.status(400).json(
          approvalErrorResponse('GROUP_REORDER_IDS_REQUIRED', 'groupIds must be an array of group ids'),
        )
      }
      const groups = await reorderApprovalTemplateGroups(orgId, rawIds)
      res.json({ groups })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_REORDER_FAILED', 'Failed to reorder approval template groups')
    }
  })

  // Link (first link and re-link are the SAME atomic upsert, §2 v2.3) — always 201 on success.
  r.post('/api/approval-templates/:id/group', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      // P3-1 — validate shape before the visibility SELECT or the upsert ever touch the uuid
      // columns; see the doc comment on `isWellFormedUuid` above.
      if (!isWellFormedUuid(req.params.id)) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_TEMPLATE_ID_INVALID', 'templateId must be a well-formed UUID'),
        )
      }
      const actorId = resolveApprovalActorId(req)
      if (!actorId) {
        return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_REQUIRED', 'Authenticated actor is required'))
      }
      const groupId = typeof req.body?.groupId === 'string' ? req.body.groupId.trim() : ''
      if (!groupId) {
        return res.status(400).json(approvalErrorResponse('APPROVAL_GROUP_ID_REQUIRED', 'groupId is required'))
      }
      // §2 "挂接时按原谓词校验可见" (ratified) — zero rows written if the caller cannot see the
      // template under the ordinary visibility predicate (see isApprovalTemplateVisibleForGroupLink).
      const visibilityActor = await resolveApprovalTemplateVisibilityActor(req)
      if (!(await isApprovalTemplateVisibleForGroupLink(req.params.id, visibilityActor))) {
        return res.status(404).json(approvalErrorResponse('APPROVAL_TEMPLATE_NOT_FOUND', 'Approval template not found'))
      }
      const link = await linkApprovalTemplateToGroup(orgId, req.params.id, groupId, actorId)
      res.status(201).json({ link })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_LINK_FAILED', 'Failed to link approval template to group')
    }
  })

  // Unlink is an INDEPENDENT UPDATE, never routed through the upsert above (§2). Idempotent 204
  // whether the template was linked, already unlinked, or never linked at all (acceptance H).
  r.delete('/api/approval-templates/:id/group', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      // P3-1 — see the doc comment on `isWellFormedUuid` above (link handler applies the same
      // check for the same reason: `template_id` is a `uuid` column here too).
      if (!isWellFormedUuid(req.params.id)) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_TEMPLATE_ID_INVALID', 'templateId must be a well-formed UUID'),
        )
      }
      await unlinkApprovalTemplateFromGroup(orgId, req.params.id)
      res.status(204).end()
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_TEMPLATE_GROUP_UNLINK_FAILED', 'Failed to unlink approval template from group')
    }
  })

  // ── A-3 backfill ("按现有 category 建组并挂接") — design-gate A3-phase2 W7 ───────────────────
  // Phase 2 design doc §6.1/§6.2 (changesRequired #8/Q2, ownerLevel=true, default applied):
  // preview is READ-ONLY but gated by `approvalTemplateAdminGuard` (the SAME writer-only guard as
  // execute/rollback below it), not `rbacGuard('approvals:read')` — a deliberate, disclosed
  // deviation from I7's literal read/write guard split (see the design doc §6.2 / §13.1 #8 for the
  // three-part rationale and the owner-confirmation obligation this carries).
  r.get('/api/approval-template-groups/backfill/preview', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const actor = await resolveApprovalTemplateVisibilityActor(req)
      const preview = await previewApprovalTemplateGroupBackfill(orgId, actor)
      res.json(preview)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_GROUP_BACKFILL_PREVIEW_FAILED',
        'Failed to preview approval template group backfill',
      )
    }
  })

  // W8 execute (design doc §3 / §6.1). Same guard as preview — see §6.2's three-part rationale
  // above, unchanged for this write endpoint (execute was never ambiguous under I7: it is a write
  // path, so `approvalTemplateAdminGuard` is I7's own literal rule here, not a disclosed
  // deviation).
  r.post('/api/approval-template-groups/backfill/execute', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const actorId = resolveApprovalActorId(req)
      if (!actorId) {
        return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_REQUIRED', 'Authenticated actor is required'))
      }
      const actor = await resolveApprovalTemplateVisibilityActor(req)
      const result = await executeApprovalTemplateGroupBackfill(orgId, actor, actorId)
      res.status(result.batchId ? 201 : 200).json(result)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_GROUP_BACKFILL_EXECUTE_FAILED',
        'Failed to execute approval template group backfill',
      )
    }
  })

  // W9 rollback (design doc §4 / §13.1 changesRequired #1/#2/#4/#7). Same guard as execute — a
  // write endpoint, so `approvalTemplateAdminGuard` is I7's own literal rule here, not a disclosed
  // deviation (unlike preview's §6.2 situation). No actor id is required: rollback writes no
  // actor-attributed column (the batch header already carries `created_by` from execute).
  r.post(
    '/api/approval-template-groups/backfill/batches/:batchId/rollback',
    authenticate,
    approvalTemplateAdminGuard,
    async (req: Request, res: Response) => {
      try {
        const orgId = resolveApprovalTemplateGroupOrgId(req, res)
        if (!orgId) return
        const batchId = String(req.params.batchId ?? '')
        const result = await rollbackApprovalTemplateGroupBackfillBatch(orgId, batchId)
        res.status(200).json(result)
      } catch (error) {
        handleApprovalsError(
          res,
          error,
          'APPROVAL_TEMPLATE_GROUP_BACKFILL_ROLLBACK_FAILED',
          'Failed to rollback approval template group backfill batch',
        )
      }
    },
  )

  // Batch list (design doc §2.1 index / §6.1 endpoint row / §13.1 changesRequired #5, design-gate
  // P1-5). Registered after rollback rather than before preview so the literal `/backfill/batches`
  // path and the parameterised `/backfill/batches/:batchId/rollback` path sit next to each other in
  // source order — Express itself does not care about registration order between a GET and a POST
  // on different literal/parameterised path shapes, this ordering is for readability only. Same
  // guard as the other three backfill endpoints — see §6.2's three-part rationale (item ③: this
  // endpoint exposes "which write-plans have taken effect / been undone", the same "write's read
  // companion" category as preview, not a `rbacGuard('approvals:read')` browse view).
  r.get('/api/approval-template-groups/backfill/batches', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const orgId = resolveApprovalTemplateGroupOrgId(req, res)
      if (!orgId) return
      const limit = parsePaging(req.query.limit, 20, 100)
      const offset = parsePaging(req.query.offset, 0, Number.MAX_SAFE_INTEGER)
      const page = await listApprovalTemplateGroupBackfillBatches(orgId, limit, offset)
      res.json(page)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_TEMPLATE_GROUP_BACKFILL_BATCHES_LIST_FAILED',
        'Failed to list approval template group backfill batches',
      )
    }
  })

  // B3-04: participant candidate-user directory. Registered BEFORE '/api/approvals/:id' so
  // 'directory' is never matched as an :id. Reuses searchDirectoryUsers (active-only, {id,name,email},
  // limit clamped to [1,50]) — same minimal-exposure shape as the author picker, wider guard.
  r.get('/api/approvals/directory/users', authenticate, approvalParticipantDirectoryGuard, async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q || '').trim()
      const limit = Number.parseInt(String(req.query.limit ?? '20'), 10)
      // Lock-1 §K2 — optional scope narrowing for the submit-time requester-choice picker:
      // comma-separated id lists, capped so a hostile query cannot smuggle an unbounded array.
      // Candidate convenience only — createApproval re-validates the actual choice server-side.
      const parseScopeIds = (value: unknown): string[] | undefined => {
        if (typeof value !== 'string' || value.trim().length === 0) return undefined
        const ids = value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
        return ids.length > 0 ? ids.slice(0, 200) : undefined
      }
      const scopeUserIds = parseScopeIds(req.query.userIds)
      const scopeRoleIds = parseScopeIds(req.query.roleIds)
      const users = await searchDirectoryUsers(q, Number.isFinite(limit) ? limit : 20, {
        ...approvalSessionOrg(req),
        ...(scopeUserIds ? { userIds: scopeUserIds } : {}),
        ...(scopeRoleIds ? { roleIds: scopeRoleIds } : {}),
      })
      res.json({ users })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_PARTICIPANT_DIRECTORY_FAILED', 'Failed to search directory users')
    }
  })

  // Lock-2 L2-A: filler-facing department picker. The server derives the canonical directory
  // integration from the authenticated actor; callers cannot choose an org or integration.
  r.get('/api/approvals/directory/departments', authenticate, approvalParticipantDirectoryGuard, async (req: Request, res: Response) => {
    try {
      const queryKeys = Object.keys(req.query)
      if (queryKeys.some((key) => key !== 'q' && key !== 'limit' && key !== 'mode' && key !== 'parentId')) {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      if (req.query.q !== undefined && typeof req.query.q !== 'string') {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      if (
        req.query.limit !== undefined
        && (
          typeof req.query.limit !== 'string'
          || !/^\d+$/.test(req.query.limit)
          || Number(req.query.limit) < 1
          || Number(req.query.limit) > 50
        )
      ) {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      const mode = req.query.mode === undefined ? 'search' : req.query.mode
      if (mode !== 'search' && mode !== 'tree') {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      const parentId = req.query.parentId
      if (
        parentId !== undefined
        && (
          mode !== 'tree'
          || typeof parentId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parentId)
        )
      ) {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
      if (q.length > 200) {
        throw new ServiceError('Invalid department directory query', 400, 'VALIDATION_ERROR')
      }
      const rawLimit = req.query.limit
      const limit = rawLimit === undefined ? 20 : Number.parseInt(rawLimit as string, 10)
      const actorId = resolveApprovalActorId(req)
      let relations: Awaited<ReturnType<typeof resolveApprovalRequesterOrgRelations>>
      try {
        const orgId = isMultiOrgStrict() ? requireActingOrg(req, res) : undefined
        if (orgId === null) return
        relations = await resolveApprovalRequesterOrgRelations(actorId, query, {
          includeDepartmentFieldContext: true,
          ...(orgId ? { orgId } : {}),
        })
      } catch (error) {
        // Only the missing-policy refusal gets its own answer here: 422 with the fixed sentence,
        // so the selector tells the user what the create call would. Every other failure of the
        // read, the two policy faults included, keeps the route's existing response.
        if (error instanceof ApprovalRoutingPolicyError && error.reason === 'policy_required') {
          logger.warn(routingPolicyRequiredLogLine(error))
          throw routingPolicyServiceError(error, 'department_field')
        }
        throw error
      }
      if (!relations.canonicalIntegrationId) {
        throw new ServiceError(
          'Approval department directory is unavailable',
          422,
          'APPROVAL_DEPARTMENT_DIRECTORY_UNRESOLVED',
        )
      }
      const departments = await listApprovalDepartments(
        relations.canonicalIntegrationId,
        q,
        limit,
        mode === 'tree' ? (typeof parentId === 'string' ? parentId : null) : undefined,
      )
      res.json({
        departments,
        ...(relations.primaryDepartmentId
          ? { requesterDepartmentId: relations.primaryDepartmentId }
          : {}),
      })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_DEPARTMENT_DIRECTORY_FAILED',
        'Failed to list approval departments',
      )
    }
  })

  // member-display-identity (2026-08-19; tightened 2026-08-19 per owner decision — role resolution
  // stays admin-only): authorized-scope EXACT id->name batch resolver, for every viewer-facing
  // display/selector that only has an assigneeId and needs a human name (not a search box). USERS
  // ONLY. SAME guard as the participant search above (`approvalParticipantDirectoryGuard` —
  // approvals:read|write|act union) — this route's authz is now IDENTICAL to that already-shipped
  // search route, no new authz surface: any participant could already recover a user's name one id
  // at a time via `?userIds=<id>` on the search route above (`q` omitted -> exact `id = ANY($1)`,
  // no ILIKE); this route just batches the same lookup. Values-free on miss (never a raw id, never
  // an error): an id the DB has no active/name-bearing row for is simply OMITTED from the response
  // — see resolveDirectoryUsersByIds in approval-directory.ts for the exact-match SQL. Registered
  // BEFORE '/api/approvals/:id' so 'directory' is never matched as an :id (same reason as the route
  // above).
  //
  // An earlier revision of this route also resolved `roleIds` (a role-id->name oracle newly
  // reachable to any participant — no such role resolver existed before it). Owner review flagged
  // that as a real authz delta and declined to ratify it; it has been REMOVED, not merely
  // undocumented — a `roleIds` query param is silently ignored (no role lookup happens, no `roles`
  // key on the response). Role resolution stays behind `approvalTemplateAdminGuard`
  // (`/api/approval-templates/directory/roles`), unchanged by this route.
  r.get('/api/approvals/directory/resolve', authenticate, approvalParticipantDirectoryGuard, async (req: Request, res: Response) => {
    try {
      const parseIds = (value: unknown): string[] => {
        if (typeof value !== 'string' || value.trim().length === 0) return []
        return value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0).slice(0, 200)
      }
      const userIds = parseIds(req.query.userIds)
      const users = userIds.length > 0 ? await resolveDirectoryUsersByIds(userIds, approvalSessionOrg(req)) : []
      res.json({ users })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DIRECTORY_RESOLVE_FAILED', 'Failed to resolve directory ids')
    }
  })

  // FWB-0 Layer 2: dedicated record-link candidate picker for ordinary fillers.
  // Scoped to pinned baseId+sheetId (NOT multitable /fields/:fieldId/link-options — no fabricated MetaField).
  // Same permission as create (approvals:write) — not a read/act-only surface.
  // Registered BEFORE '/api/approvals/:id' so 'record-link-options' is never matched as an :id.
  r.get(
    '/api/approvals/record-link-options',
    authenticate,
    rbacGuard('approvals', 'write'),
    async (req: Request, res: Response) => {
      try {
        const userId = resolveApprovalActorId(req)
        if (!userId) {
          return res.status(401).json(
            approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
          )
        }
        const baseId = typeof req.query.baseId === 'string' ? req.query.baseId : ''
        const sheetId = typeof req.query.sheetId === 'string' ? req.query.sheetId : ''
        const search = typeof req.query.search === 'string' ? req.query.search : undefined
        const limit = Number.parseInt(String(req.query.limit ?? '20'), 10)
        const offset = Number.parseInt(String(req.query.offset ?? '0'), 10)
        const result = await listApprovalRecordLinkOptions({
          ...approvalSessionOrg(req),
          userId,
          baseId,
          sheetId,
          search,
          limit: Number.isFinite(limit) ? limit : 20,
          offset: Number.isFinite(offset) ? offset : 0,
        })
        if (result.ok === false) {
          return res.status(result.status).json(
            approvalErrorResponse(result.code, result.message),
          )
        }
        res.json({ records: result.records, page: result.page })
      } catch (error) {
        handleApprovalsError(
          res,
          error,
          'APPROVAL_RECORD_LINK_OPTIONS_FAILED',
          'Failed to list record-link options',
        )
      }
    },
  )

  r.get('/api/approvals', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    // Hoisted OUT of the `try` block on purpose: a `const` declared inside `try {}` is a separate
    // lexical block from `catch {}` and is not visible there — the `catch` below needs to know
    // whether this was a CSV request even when the failure happens before the format is parsed
    // (e.g. the `!pool` check), so it defaults to `false` (never mistakes an early failure for an
    // export failure) and is set once the query string has actually been read.
    let isCsvExport = false
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      // P3-1 — `?format=csv` is an OUTPUT branch on this SAME route/guard/query, not a second
      // endpoint (the shape `routes/audit-logs.ts` already uses). Fix round (P3-3, gate finding):
      // this route pre-dates this slice and NEVER read `format` at all, so `?format=json` (and
      // `?format=anything`, and `?format[]=x`) was previously accepted-and-ignored — 200 JSON, same
      // as no `format` — NOT rejected. Contract §5 forbids changing an existing read endpoint's
      // semantics, so ONLY the EXACT literal string `csv` selects the CSV branch (no trimming, no
      // case-folding — `?format=CSV` or `?format= csv ` is just another non-`csv` value); every
      // other shape — a different string, a non-string (array/bracket form), absent — falls through
      // to the pre-existing JSON response UNCHANGED. There is deliberately no 400 for an
      // unrecognised `format` here (unlike `sourceSystem`/`tab` below, which are pre-existing
      // validated parameters this slice does not touch).
      isCsvExport = req.query.format === 'csv'

      // T1 — `?header=label|code` and `?lang=zh|en` select how the CSV's header row and status words
      // are written (see `resolveApprovalExportCsvOptions`). They are read ONLY on this CSV branch:
      // on the JSON list they are accepted-and-ignored like every other unknown parameter (contract
      // §5), and no pre-existing caller can be sending them to the CSV branch, so a 400 here refuses
      // nothing that used to work. Validated before any query runs.
      let exportCsvOptions: ApprovalExportCsvOptions = APPROVAL_EXPORT_CSV_DEFAULT_OPTIONS
      if (isCsvExport) {
        const resolved = resolveApprovalExportCsvOptions(req.query)
        // `=== false`, not `!resolved.ok`: this package compiles without `strict`, where only the
        // explicit comparison narrows the `ok`-discriminated union (same form as the other callers).
        if (resolved.ok === false) {
          return res.status(400).json(approvalErrorResponse(resolved.code, resolved.message))
        }
        exportCsvOptions = resolved.options
      }

      // Wave 2 WP2: `sourceSystem` drives the unified Inbox filter.
      //   - 'all'      → mixed feed across platform + plm (no filter)
      //   - 'platform' → platform-owned approvals only
      //   - 'plm'      → plm-mirrored approvals only
      //   - undefined  → legacy behaviour (tab-driven default to 'platform')
      const rawSourceSystem = typeof req.query.sourceSystem === 'string' ? req.query.sourceSystem.trim() : ''
      if (rawSourceSystem && !['platform', 'plm', 'all'].includes(rawSourceSystem)) {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_SOURCE_SYSTEM_INVALID',
            "sourceSystem must be one of 'platform', 'plm', or 'all'",
          ),
        )
      }
      const sourceSystem = rawSourceSystem === 'all' || rawSourceSystem === ''
        ? undefined
        : (rawSourceSystem as 'platform' | 'plm')
      // P3-1 — refuse `?format=csv&sourceSystem=plm` outright, BEFORE it can reach the
      // `sourceSystem === 'plm'` sync branch below. Two independent reasons converge on the same
      // 400, not one: (1) that branch calls `bridgeService.syncPlmApprovals({ status, limit,
      // offset })` with THIS request's `limit` — which for a CSV request is the export cap
      // (≤ `APPROVAL_EXPORT_ROW_CAP`, up to 10x the ordinary JSON page size), so allowing the
      // combination would let any `approvals:read` holder trigger an oversized external PLM fetch
      // + upsert batch via a plain GET, a side-effect-magnitude change this slice is not
      // authorized to make to an existing endpoint; (2) it would be pointless work regardless —
      // `canReadApprovalInstance` (§1.5) refuses EVERY `plm:` id unconditionally (OD-S1-18), so an
      // all-`plm:` scope is STRUCTURALLY guaranteed to export zero rows. Refusing loudly beats
      // silently doing the expensive sync and handing back an empty file.
      if (isCsvExport && sourceSystem === 'plm') {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_EXPORT_SOURCE_SYSTEM_UNSUPPORTED',
            "format=csv does not support sourceSystem='plm' — every plm: row is refused by the export's canonical read check (§1.5); use sourceSystem='platform' or 'all'",
          ),
        )
      }
      const status = typeof req.query.status === 'string' ? req.query.status : undefined
      const workflowKey = typeof req.query.workflowKey === 'string' ? req.query.workflowKey : undefined
      const businessKey = typeof req.query.businessKey === 'string' ? req.query.businessKey : undefined
      const assignee = typeof req.query.assignee === 'string' ? req.query.assignee : undefined
      // `tab` is a FILTER WITHIN the server-determined scope, never the switch that decides
      // whether a scope applies — `ApprovalBridgeService.listApprovals` conjoins
      // `buildApprovalListScopeCondition` into every query regardless of what arrives here.
      //   - absent / empty  → APPROVAL_LIST_DEFAULT_TAB ('pending', the inbox's landing tab). An
      //                       EMPTY value is absent, not invalid, matching how `sourceSystem`,
      //                       `templateId` and the created-at window already treat a cleared chip.
      //                       ONE EXCEPTION, below: an absent tab on a request that carries its own
      //                       `status` filter is served no tab conjunct at all.
      //   - a known value   → honoured verbatim.
      //   - anything else   → 400 in the existing error envelope, instead of silently degrading to
      //                       "no tab condition" (which is what an unrecognised value used to do).
      //
      // A NON-STRING `tab` IS INVALID, NOT ABSENT. Express 4's default query parser is `extended`
      // (qs) and this server never overrides it (`MetaSheetServer` calls no `app.set('query
      // parser', …)`), so `?tab=a&tab=b`, `?tab[]=a` and `?tab[0]=a` all arrive as an ARRAY under
      // the key `tab` — measured against the shipped express version, not assumed. `typeof x ===
      // 'string'` rejects an array, so each of those shapes used to fall through to `rawTab = ''`
      // and be served the DEFAULT tab silently: a request that named a tab (twice, or in bracket
      // form) was answered on a different tab than the one it asked for, with no 400 and no
      // indication. The published contract says an unrecognised value is refused; refusing the
      // repeated / bracketed forms is that same rule applied to the shapes that were slipping
      // past it. An absent key stays absent (`undefined` → the documented default) and an empty
      // value stays empty (`?tab=` → `''` → the default), so no cleared filter chip becomes a 400.
      if (req.query.tab !== undefined && typeof req.query.tab !== 'string') {
        return res.status(400).json(
          approvalErrorResponse(
            APPROVAL_ERROR_CODES.TAB_INVALID,
            `tab must be a single value, one of ${APPROVAL_LIST_TABS.join(', ')}`,
          ),
        )
      }
      const rawTab = typeof req.query.tab === 'string' ? req.query.tab.trim() : ''
      let tab: ApprovalListTab = APPROVAL_LIST_DEFAULT_TAB
      let tabProvided = false
      if (rawTab) {
        if (!isApprovalListTab(rawTab)) {
          return res.status(400).json(
            approvalErrorResponse(
              APPROVAL_ERROR_CODES.TAB_INVALID,
              `tab must be one of ${APPROVAL_LIST_TABS.join(', ')}`,
            ),
          )
        }
        tab = rawTab
        tabProvided = true
      }
      // ABSENT TAB ⇒ PENDING SEMANTICS UNLESS A STATUS FILTER IS GIVEN, in which case only the
      // server scope and the status filter apply.
      //
      // The tab default above is what closes the tab-LESS family (absent / empty / repeated /
      // bracketed), and it closes them by serving those requests the `pending` tab. `pending`
      // carries its OWN `status = 'pending'` conjunct plus an ACTIVE-seat subquery, so a tab-less
      // request that also named `status=approved` reached the query with a contradictory status
      // pair and answered 200 with an EMPTY page — the caller's OWN approved rows included, not
      // merely other people's. That is a previously working request shape silently returning
      // nothing rather than being served or refused, so the DEFAULT tab is not applied to a request
      // that supplies a status filter of its own: such a request is answered on the server-
      // determined SCOPE plus its own `status` filter (and whatever other filters it carries), with
      // no tab conjunct at all.
      //
      // THE SCOPE IS UNAFFECTED EITHER WAY. `ApprovalBridgeService.listApprovals` conjoins
      // `buildApprovalListScopeCondition` into every query independently of `tab` — that is what
      // this fix is — so dropping the tab conjunct here removes a FILTER, never the scope: the
      // response is still the caller's own scoped feed, now intersected with the status they asked
      // for instead of with a status they did not.
      //
      // `Boolean(status)`, NOT `status !== undefined`, on purpose: `listApprovals` pushes its own
      // status conjunct under `if (options?.status)`, so `?status=` (a cleared chip) pushes
      // nothing. Suppressing the default tab on an empty value would widen a tab-less cleared-chip
      // request from the pending inbox to the caller's whole scope while adding no filter in its
      // place — the empty value stays ABSENT here exactly as it does above.
      //
      // AN EXPLICIT TAB IS NEVER SUPPRESSED. `?tab=pending&status=approved` keeps the semantics it
      // had at the merge-base (the tab's `status = 'pending'` ANDed with the caller's
      // `status = 'approved'`, i.e. an empty page), because that caller named both halves itself.
      const statusFilterProvided = Boolean(status)
      const defaultTabSuppressedByStatusFilter = !tabProvided && statusFilterProvided
      const search = typeof req.query.search === 'string' ? req.query.search : undefined
      // B3-03 (模板/时间筛选): optional template + created-at window. Empty strings are treated as
      // absent so a cleared filter chip degrades to the unfiltered feed rather than a 400.
      const templateId = typeof req.query.templateId === 'string' && req.query.templateId.trim()
        ? req.query.templateId.trim()
        : undefined
      const rawCreatedFrom = typeof req.query.createdFrom === 'string' ? req.query.createdFrom.trim() : ''
      const rawCreatedTo = typeof req.query.createdTo === 'string' ? req.query.createdTo.trim() : ''
      for (const [label, value] of [['createdFrom', rawCreatedFrom], ['createdTo', rawCreatedTo]] as const) {
        if (value && Number.isNaN(Date.parse(value))) {
          return res.status(400).json(
            approvalErrorResponse(
              'APPROVAL_DATE_FILTER_INVALID',
              `${label} must be a valid ISO-8601 date`,
            ),
          )
        }
      }
      const createdFrom = rawCreatedFrom || undefined
      const createdTo = rawCreatedTo || undefined
      const page = parsePaging(req.query.page, 1, Number.MAX_SAFE_INTEGER)
      const pageSize = parsePaging(req.query.pageSize, 20)
      // P3-1 — export ignores client PAGING (`page`/`pageSize`/`offset`): an export is "give me up
      // to N matching rows from the start of my scope", not a page of them, so `offset` is always
      // 0. `limit` MAY still be narrowed by the caller via `?limit=`, but `parsePaging`'s own `max`
      // argument means it can never be RAISED past `APPROVAL_EXPORT_ROW_CAP` (contract §5 — bounded
      // and never silently truncated; `X-Approval-Export-Capped` below reports when this bound is
      // what stopped the query short of the caller's full scope).
      const { limit, offset } = isCsvExport
        ? { limit: resolveApprovalExportLimit(req.query.limit), offset: 0 }
        : (req.query.page || req.query.pageSize
          ? resolveApprovalListPaging(page, pageSize)
          : {
              limit: parsePaging(req.query.limit, 50),
              offset: parsePaging(req.query.offset, 0, Number.MAX_SAFE_INTEGER),
            })
      const actorId = resolveApprovalActorId(req)
      const actorRoles = await resolveApprovalActorRoles(req)

      if (sourceSystem === 'plm' && assignee) {
        return res.status(400).json({
          error: {
            code: APPROVAL_ERROR_CODES.ASSIGNEE_FILTER_UNSUPPORTED,
            message: 'PLM assignee filtering is not supported in phase 1',
          },
        })
      }

      const bridgeService = getBridgeService(options)
      if (sourceSystem === 'plm' && !bridgeService.hasPlmAdapter()) {
        return res.status(503).json(
          approvalErrorResponse('PLM_APPROVAL_BRIDGE_UNAVAILABLE', 'PLM approval bridge is not configured'),
        )
      }

      if (sourceSystem === 'plm') {
        await bridgeService.syncPlmApprovals({
          status,
          limit,
          offset,
        })
      }

      // Determine the effective filter.
      //   - Explicit 'platform' | 'plm'  → honour it verbatim
      //   - Explicit 'all'               → unified feed (sourceSystem is undefined here)
      //   - Not provided                 → preserve legacy default (tabs imply platform)
      // `tabProvided`, not `tab`: `tab` is now always set (it defaults), so branching on it here
      // would make every tab-less request ask for the platform feed. The legacy rule is unchanged —
      // an explicitly-supplied tab implies `platform` here, an absent one does not.
      //
      // THIS EXPRESSION ALONE IS NOT ENOUGH, and saying otherwise was a defect in its own right:
      // `listApprovals`'s non-external branch used to push its own
      // `COALESCE(source_system, 'platform') = 'platform'` conjunct for ANY tab, so leaving
      // the effective source undefined still produced a platform-only feed once `tab` always had
      // a value. `tabDefaulted` below is what actually keeps the tab-less request on the mixed
      // platform+plm feed; measured at the merge-base, a tab-less request returned both source
      // systems and an explicit `?tab=pending` returned platform rows only, and both still do.
      // (`resolveApprovalListSourceOptions` is that mapping, shared with the tab badge counts.)
      const effectiveSource = resolveApprovalListSourceOptions(rawSourceSystem, tabProvided)

      const attendanceOrgId = workflowKey === 'attendance.request' ? req.authenticatedTenantId?.trim() : undefined
      if (workflowKey === 'attendance.request' && !attendanceOrgId) {
        res.status(403).json(approvalErrorResponse('SESSION_ORG_REQUIRED', 'Authenticated organization not found'))
        return
      }
      const result = await bridgeService.listApprovals({
        ...approvalSessionOrg(req),
        attendanceOrgId,
        sourceSystem: effectiveSource.sourceSystem,
        status,
        workflowKey,
        businessKey,
        assignee,
        search,
        templateId,
        createdFrom,
        createdTo,
        // See `defaultTabSuppressedByStatusFilter` above: an absent tab on a request carrying its
        // own status filter is served NO tab, so the query is the scope plus that filter.
        tab: defaultTabSuppressedByStatusFilter ? undefined : tab,
        tabDefaulted: !tabProvided,
        includeExternalTabSources: effectiveSource.includeExternalTabSources,
        actorId: actorId || undefined,
        actorRoles,
        actorPermissions: resolveApprovalActorPermissions(req),
        limit,
        offset,
        // 抄送我的 per-row unread (test report 2026-10-08): only while its switch is on, and never
        // for the CSV export (whose columns do not carry it). Off ⇒ the feed is byte-identical.
        annotateCcUnread: !isCsvExport && isApprovalCcUnreadBadgeEnabled(),
        // 我发起的 per-row new outcome: same rule — only while its own switch is on, never for CSV.
        annotateMineOutcomeUnseen: !isCsvExport && isApprovalMineOutcomeBadgeEnabled(),
      })

      if (isCsvExport) {
        // P3-1 §1.5 (contract, owner-knowable safety decision — see PR body): `result.data` above
        // is the LIST scope, which is DOCUMENTED to be strictly WIDER than the canonical
        // per-instance predicate on two axes (`ApprovalBridgeService.ts`'s own scope docblock):
        // it admits `source_queue` seats the predicate excludes (OD-S1-5), and it admits every
        // `plm:` mirror row the predicate refuses outright (OD-S1-18). That gap is a KNOWN,
        // recorded list⊋detail defect, not a feature — a row can appear in the feed and still
        // 404 on open. A CSV export is a persistent artifact that LEAVES the system, so it must
        // NOT inherit that gap: it takes the NARROWER of the two planes, i.e.
        // `export ⊆ read(detail)`. Every candidate row is re-checked, one at a time, through the
        // SAME `canReadApprovalInstance` that gates detail/history/metrics/comments/attachments —
        // never a second predicate, never "trust the list scope". No resolvable actor id ⇒ admit
        // nothing (fail-closed, the same posture the list scope itself takes for an unresolved
        // actor).
        //
        // Cost, stated rather than hidden: one admission probe per candidate row. Bounded by
        // `limit` (≤ `APPROVAL_EXPORT_ROW_CAP`) above, so this is O(cap), never O(table).
        const exportViewerId = actorId || null
        const admitted: UnifiedApprovalDTO[] = []
        if (exportViewerId && pool) {
          for (const dto of result.data) {
            // eslint-disable-next-line no-await-in-loop -- sequential, deliberately: bounded by the
            // row cap, and keeps this a plain per-row admission check rather than a burst of
            // concurrent queries against the same pool for one export request.
            const readable = await canReadApprovalInstance(pool, exportViewerId, dto.id)
            if (readable) admitted.push(dto)
          }
        }

        // §5 — bounded, never silently truncated: `result.total` is the COUNT for the SAME
        // (wider) list-scope query `result.data` came from, so `result.total > limit` means the
        // scoped query itself was cut short by the cap — independent of how many of the FETCHED
        // rows the admission filter above then dropped (that is `export ⊆ read`, a different,
        // legitimate reason for fewer CSV rows than `result.total`, not truncation).
        const capped = result.data.length >= limit && result.total > limit

        // Fix round (P3-2, gate finding): build the ENTIRE response body — including the final
        // row count baked into `admitted` above — BEFORE setting a single header. Previously the
        // four `X-Approval-Export-*` / `Content-Type` / `Content-Disposition` headers were set
        // HERE, ahead of the serialization loop below; the gate proved (by injecting a throw
        // immediately after that `setHeader` block) that a throw in that window shipped a JSON
        // error body under `Content-Type: text/csv` + `attachment` + a false
        // `X-Approval-Export-Row-Count: 0` — Express's `res.json()` only sets `Content-Type`
        // `if (!this.get('Content-Type'))`, so the already-set CSV type/disposition survived onto
        // the JSON error. `column.value(dto)` is plain property access and `stringifyCsvValue`
        // already try/catches its own `JSON.stringify` call, so nothing in this loop is expected
        // to throw today — but the fix removes the window BY CONSTRUCTION rather than relying on
        // that staying true: no header is reachable from any code path that has not already
        // finished building `body`.
        // T1: header row + data rows come from `buildApprovalExportCsvLines`, the one serializer —
        // `header=code` (the default) is byte-identical to what this inline loop used to write.
        const lines = buildApprovalExportCsvLines(admitted, exportCsvOptions)
        // Fix round (P3-4, gate finding): prepend a UTF-8 BOM, matching this repo's own newest CSV
        // exporter's precedent (`routes/univer-meta.ts`'s `format === 'csv'` branch: "UTF-8 BOM so
        // Excel opens non-ASCII (e.g. CJK) CSV without mojibake — matches common export tooling").
        // Excel on Windows ignores the HTTP `charset` for a downloaded file and guesses the local
        // codepage instead; without the BOM a CJK title (this product's approval data is largely
        // Chinese) mis-decodes. The BOM is a body concern, not a per-cell one — it never interacts
        // with `neutralizeFormulaInjectionLead` (fix round P3-F, gate-2 finding: corrected —
        // that function no longer "only inspects each CELL's own leading byte" as of the P3-6 fix,
        // which made it scan forward past a run of ignorable characters; the reason this BOM still
        // does not interact with it is unchanged, though: `neutralizeFormulaInjectionLead` operates
        // PER CELL, on cell text that never contains this body-level BOM in the first place).
        const body = Buffer.concat([
          Buffer.from('﻿', 'utf8'),
          Buffer.from(lines.join(CSV_LINE_TERMINATOR) + CSV_LINE_TERMINATOR, 'utf8'),
        ])

        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        // Fixed literal filename — never interpolate request/user-controlled input into a response
        // header (contract §5: no header-injection / reflected-filename surface).
        res.setHeader('Content-Disposition', 'attachment; filename="approvals-export.csv"')
        // §4/§5 — machine-checkable signals a bare status code can't carry: the ROW COUNT actually
        // written (post admission-filter — never the wider list total); the EFFECTIVE limit this
        // particular request ran under (`?limit=` when given, else the server default — always
        // ≤ the hard ceiling); the hard CEILING itself (`APPROVAL_EXPORT_ROW_CAP`, constant
        // regardless of `?limit=` — kept as a SEPARATE header from `-Row-Limit` on purpose: a
        // machine reading "…-Row-Cap" would otherwise reasonably expect the server ceiling, not
        // whatever this one request happened to ask for); and whether the underlying scoped query
        // hit that effective limit.
        res.setHeader('X-Approval-Export-Row-Count', String(admitted.length))
        res.setHeader('X-Approval-Export-Row-Limit', String(limit))
        res.setHeader('X-Approval-Export-Row-Cap', String(APPROVAL_EXPORT_ROW_CAP))
        res.setHeader('X-Approval-Export-Capped', capped ? 'true' : 'false')
        // §4 — a zero-row export is a SUCCESSFUL empty result (200, text/csv, header row only,
        // `X-Approval-Export-Row-Count: 0`). Fix round (P3-2, corrects an overclaim the gate
        // refuted): every `res.setHeader` call above runs only AFTER `body` is fully materialised,
        // and the only statements between the FIRST of those `setHeader` calls and `res.send(body)`
        // are the remaining `setHeader` calls themselves, operating on an already-built `Buffer` —
        // nothing in that stretch can throw. So a throw that reaches this route's `catch` block
        // below (from admission, from the column-projection loop, or from building `body`) has, in
        // every such case, occurred BEFORE the first of these `setHeader` calls, and the failure
        // path stays a DIFFERENT status code with a JSON body, never this Content-Type. (The prior
        // comment asserted this unconditionally, with no ordering argument to back it; the gate's
        // probe — a throw injected right after the OLD, earlier header-setting — showed it was
        // false before this fix. This restatement is deliberately narrower: it does not claim
        // anything about a failure inside `res.send` itself, e.g. a transport-level socket error
        // after headers have already gone out — that is a different failure class this comment
        // makes no claim about.)
        res.status(200).send(body)
        return
      }

      res.json({
        data: result.data,
        total: result.total,
        limit,
        offset,
      })
    } catch (error) {
      if (isCsvExport) {
        // Never degrade a failed export into a 200 empty CSV (contract §4 — that is exactly the
        // "refusal renders as all-clear" shape this repo has been bitten by before). A schema-not-
        // ready degradation still answers a distinct error status + JSON body, not a look-alike
        // empty export.
        handleApprovalsError(
          res,
          error,
          'APPROVAL_EXPORT_FAILED',
          'Failed to export approvals',
          () => res.status(503).json(
            approvalErrorResponse('APPROVAL_EXPORT_DEGRADED', 'Approvals export is temporarily degraded'),
          ),
        )
        return
      }
      handleApprovalsError(
        res,
        error,
        'APPROVAL_LIST_FAILED',
        'Failed to list approvals',
        () => res.json({ data: [], total: 0, degraded: true }),
      )
    }
  })

  r.post('/api/approvals/sync/plm', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      const bridgeService = getBridgeService(options)
      if (!bridgeService.hasPlmAdapter()) {
        return res.status(503).json(
          approvalErrorResponse('PLM_APPROVAL_BRIDGE_UNAVAILABLE', 'PLM approval bridge is not configured'),
        )
      }

      const result = await bridgeService.syncPlmApprovals({
        status: typeof req.body?.status === 'string' ? req.body.status : undefined,
        productId: typeof req.body?.productId === 'string' ? req.body.productId : undefined,
        requesterId: typeof req.body?.requesterId === 'string' ? req.body.requesterId : undefined,
        limit: parsePaging(req.body?.limit, 50),
        offset: parsePaging(req.body?.offset, 0, Number.MAX_SAFE_INTEGER),
      })

      res.json({
        success: true,
        synced: result.synced,
        errors: result.errors,
      })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'PLM_APPROVAL_SYNC_FAILED',
        'Failed to sync PLM approvals',
      )
    }
  })

  // RP-2 (route-preview lock, RATIFIED; B3-05): read-only route preview — the SAME guard chain
  // and actor assembly as POST /api/approvals (below), but the body reaches ONLY
  // previewApprovalRoute (zero-write substrate, formData whitelisted to the template's fields —
  // the owner hard gate lives in the service). The session actor IS the requester: no requester
  // override is accepted on this surface (org-structure probing stays impossible; the admin
  // sample-requester variant is the separate RP-3 endpoint behind canManageTemplates).
  r.post('/api/approvals/preview', authenticate, rbacGuard('approvals', 'write'), async (req: Request, res: Response) => {
    try {
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const templateId = typeof req.body?.templateId === 'string' ? req.body.templateId.trim() : ''
      const formData =
        req.body?.formData && typeof req.body.formData === 'object' && !Array.isArray(req.body.formData)
          ? req.body.formData as Record<string, unknown>
          : null

      if (!templateId || !formData) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'templateId and formData are required',
          },
        })
      }

      const requesterChoices = extractRequesterChoices(req.body?.requesterChoices)
      const preview = await productService.previewApprovalRoute(
        { templateId, formData, ...(requesterChoices !== undefined ? { requesterChoices } : {}) },
        {
          userId,
          ...approvalSessionOrg(req),
          userName: resolveApprovalActorName(req, userId),
          email: typeof req.user?.email === 'string' ? req.user.email : undefined,
          tenantId: resolveApprovalTenantId(req),
          department: typeof req.user?.department === 'string' ? req.user.department : undefined,
          departmentIds: resolveApprovalActorDepartmentIds(req),
          roles: await resolveApprovalActorRoles(req),
          // Template-manager status stays on the request's role claims (see isApprovalTemplateManager).
          adminRoleClaims: resolveApprovalActorRoleClaims(req),
          permissions: resolveApprovalActorPermissions(req),
        },
      )

      // Conform to the ratified §3 B3-05 output contract exactly ({ route, truncated? }). The
      // substrate returns totalSteps for its own internal use, but it is not part of the endpoint
      // contract, so it is not forwarded on the wire.
      res.json({ route: preview.route, truncated: preview.truncated })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_PREVIEW_FAILED',
        'Failed to preview the approval route',
      )
    }
  })

  r.post('/api/approvals', authenticate, rbacGuard('approvals', 'write'), async (req: Request, res: Response) => {
    try {
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const templateId = typeof req.body?.templateId === 'string' ? req.body.templateId.trim() : ''
      const formData =
        req.body?.formData && typeof req.body.formData === 'object' && !Array.isArray(req.body.formData)
          ? req.body.formData as Record<string, unknown>
          : null

      if (!templateId || !formData) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'templateId and formData are required',
          },
        })
      }

      const requesterChoices = extractRequesterChoices(req.body?.requesterChoices)
      const approval = await productService.createApproval(
        { templateId, formData, ...(requesterChoices !== undefined ? { requesterChoices } : {}) },
        {
          userId,
          ...approvalSessionOrg(req),
          userName: resolveApprovalActorName(req, userId),
          email: typeof req.user?.email === 'string' ? req.user.email : undefined,
          tenantId: resolveApprovalTenantId(req),
          department: typeof req.user?.department === 'string' ? req.user.department : undefined,
          departmentIds: resolveApprovalActorDepartmentIds(req),
          roles: await resolveApprovalActorRoles(req),
          // Template-manager status stays on the request's role claims (see isApprovalTemplateManager).
          adminRoleClaims: resolveApprovalActorRoleClaims(req),
          permissions: resolveApprovalActorPermissions(req),
        },
      )

      res.status(201).json(approval)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_CREATE_FAILED',
        'Failed to create approval request',
      )
    }
  })

  /** In strict mode a list of delegations is answered a page at a time (at most 200) and says whether more follow. */
  const delegationPage = async (req: Request, filter: Parameters<typeof listDelegations>[1], access: OrgBoundAccess) => {
    if (!isMultiOrgStrict()) return { rows: await listDelegations(pool.query.bind(pool), filter, access) }
    const page = listPage(req.query as Record<string, unknown>)
    return pageOf(await listDelegations(pool.query.bind(pool), filter, access, page), page)
  }

  // 委托设置 (delegation config) — template-admin managed. An admin
  // configures delegations for any user: the delegator is a chosen field and the list
  // shows 委托人 + 被委托人. v1: one active row per (delegator, scope target).
  r.get('/api/approval-delegations', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const delegatorUserId = typeof req.query.delegatorUserId === 'string' ? req.query.delegatorUserId : undefined
      // Audit mode: `?includeInactive=true` also returns disabled/expired rows (history).
      const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1'
      const access = approvalSessionOrg(req)
      const { rows, ...more } = await delegationPage(req, { delegatorUserId, includeInactive }, access)
      // The routed-approval count is an AUDIT metric derived from the frozen `delegatedFrom`
      // trail on approval_assignments.metadata (per-delegator granularity). It is a hash
      // aggregate over approval_assignments (no expression index on delegatedFrom), so it is
      // computed ONLY in audit mode — the default (active/operational) view stays a single
      // small query and never pays the aggregate on its hot path.
      if (!includeInactive) {
        return res.json({ data: rows, ...more })
      }
      const routed = await countDelegatedApprovals(pool.query.bind(pool), delegatorUserId ? { delegatorUserId } : {}, access)
      res.json({ data: rows.map((row) => ({ ...row, routedApprovalCount: routed[row.delegatorUserId] ?? 0 })), ...more })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_LIST_FAILED', 'Failed to list delegations')
    }
  })

  // 我的委托 (self-service) — participant-gated (approvals:read), scoped to the ACTOR.
  // The two boundaries this introduces (design-lock §3): create FORCES delegator = actor
  // (body.delegatorUserId is ignored), and disable is 403 (not 404) on another's row.
  // Registered BEFORE the admin `/:id` routes so `/mine` is never shadowed by `:id`.
  r.get('/api/approval-delegations/mine', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      const actorId = resolveApprovalActorId(req)
      if (!actorId) return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_UNRESOLVED', 'Unable to resolve actor'))
      // Own active + history (audit visibility for the delegator themselves), newest first.
      const access = approvalSessionOrg(req)
      const { rows, ...more } = await delegationPage(req, { delegatorUserId: actorId, includeInactive: true }, access)
      const routed = await countDelegatedApprovals(pool.query.bind(pool), { delegatorUserId: actorId }, access)
      res.json({ data: rows.map((row) => ({ ...row, routedApprovalCount: routed[row.delegatorUserId] ?? 0 })), ...more })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_MINE_LIST_FAILED', 'Failed to list own delegations')
    }
  })

  r.post('/api/approval-delegations/mine', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      const actorId = resolveApprovalActorId(req)
      if (!actorId) return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_UNRESOLVED', 'Unable to resolve actor'))
      const body = (req.body ?? {}) as Record<string, unknown>
      // delegator is FORCED to the actor — body.delegatorUserId is never read (structural
      // guarantee that a user cannot create a delegation on someone else's behalf).
      const created = await createDelegation(pool.query.bind(pool), {
        delegatorUserId: actorId,
        delegateeUserId: typeof body.delegateeUserId === 'string' ? body.delegateeUserId : '',
        scope: (typeof body.scope === 'string' ? body.scope : '') as 'all' | 'template',
        scopeTemplateId: typeof body.scopeTemplateId === 'string' ? body.scopeTemplateId : null,
        startAt: typeof body.startAt === 'string' ? body.startAt : '',
        endAt: typeof body.endAt === 'string' ? body.endAt : '',
      }, approvalSessionOrg(req))
      res.status(201).json({ data: created })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_MINE_CREATE_FAILED', 'Failed to create own delegation')
    }
  })

  r.delete('/api/approval-delegations/mine/:id', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      const actorId = resolveApprovalActorId(req)
      if (!actorId) return res.status(401).json(approvalErrorResponse('APPROVAL_ACTOR_UNRESOLVED', 'Unable to resolve actor'))
      const id = typeof req.params.id === 'string' ? req.params.id : ''
      const result = await disableOwnDelegation(pool.query.bind(pool), id, actorId, approvalSessionOrg(req))
      if (result.status === 'not_found') return res.status(404).json(approvalErrorResponse('APPROVAL_DELEGATION_NOT_FOUND', 'Delegation not found'))
      if (result.status === 'forbidden') return res.status(403).json(approvalErrorResponse('APPROVAL_DELEGATION_FORBIDDEN', 'You can only manage your own delegation'))
      res.json({ data: { id, disabled: true } })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_MINE_DISABLE_FAILED', 'Failed to disable own delegation')
    }
  })

  r.post('/api/approval-delegations', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const created = await createDelegation(pool.query.bind(pool), {
        delegatorUserId: typeof body.delegatorUserId === 'string' ? body.delegatorUserId : '',
        delegateeUserId: typeof body.delegateeUserId === 'string' ? body.delegateeUserId : '',
        scope: (typeof body.scope === 'string' ? body.scope : '') as 'all' | 'template',
        scopeTemplateId: typeof body.scopeTemplateId === 'string' ? body.scopeTemplateId : null,
        startAt: typeof body.startAt === 'string' ? body.startAt : '',
        endAt: typeof body.endAt === 'string' ? body.endAt : '',
      }, approvalSessionOrg(req))
      res.status(201).json({ data: created })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_CREATE_FAILED', 'Failed to create delegation')
    }
  })

  r.patch('/api/approval-delegations/:id', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const id = typeof req.params.id === 'string' ? req.params.id : ''
      const body = (req.body ?? {}) as Record<string, unknown>
      const updated = await updateDelegation(pool.query.bind(pool), id, {
        delegateeUserId: typeof body.delegateeUserId === 'string' ? body.delegateeUserId : undefined,
        scope: typeof body.scope === 'string' ? (body.scope as 'all' | 'template') : undefined,
        scopeTemplateId: body.scopeTemplateId === null ? null : typeof body.scopeTemplateId === 'string' ? body.scopeTemplateId : undefined,
        startAt: typeof body.startAt === 'string' ? body.startAt : undefined,
        endAt: typeof body.endAt === 'string' ? body.endAt : undefined,
        active: typeof body.active === 'boolean' ? body.active : undefined,
      }, approvalSessionOrg(req))
      if (!updated) return res.status(404).json(approvalErrorResponse('APPROVAL_DELEGATION_NOT_FOUND', 'Delegation not found'))
      res.json({ data: updated })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_UPDATE_FAILED', 'Failed to update delegation')
    }
  })

  r.delete('/api/approval-delegations/:id', authenticate, approvalTemplateAdminGuard, async (req: Request, res: Response) => {
    try {
      const id = typeof req.params.id === 'string' ? req.params.id : ''
      const disabled = await disableDelegation(pool.query.bind(pool), id, approvalSessionOrg(req))
      if (!disabled) return res.status(404).json(approvalErrorResponse('APPROVAL_DELEGATION_NOT_FOUND', 'Delegation not found or already inactive'))
      res.json({ data: { id, disabled: true } })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_DELEGATION_DISABLE_FAILED', 'Failed to disable delegation')
    }
  })

  // Legacy endpoint: keep scoped to platform-owned approvals only.
  //
  // P0-A (A9). This handler is the SAME router and the SAME `rbacGuard('approvals','read')` as
  // `GET /api/approvals`, and it is list-shaped — full `approval_instances` rows plus a total. It
  // carried NO per-caller condition: `status = 'pending'` and the platform-only filter were the
  // whole `WHERE`, so every holder of `approvals:read` received the same rows, other people's
  // requests, seats and second-org rows included. It now applies the SAME server-determined scope
  // the list feed applies — `buildApprovalListScopeCondition` with DB-derived roles
  // (`viewerRolesFailClosed`) and the resolved actor — conjoined into BOTH queries, the page and
  // the count. Scoping only the page would leave `total` reporting a set the caller cannot read,
  // which is the same "the count half is ungated" defect in a different place.
  //
  // The table alias is gone on purpose: `buildApprovalListScopeCondition` qualifies its columns
  // with `approval_instances.`, and PostgreSQL forbids qualifying by table name once the table is
  // aliased. Reusing the shipped condition BYTE-IDENTICALLY (rather than parameterising it with a
  // table qualifier, or hand-copying a variant) is what keeps the list feed and this endpoint
  // provably the same predicate — a second, narrower copy is how the two would drift.
  r.get('/api/approvals/pending', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const limit = parsePaging(req.query.limit, 50)
      const offset = parsePaging(req.query.offset, 0, Number.MAX_SAFE_INTEGER)

      // Roles from the DATABASE, never from the token's claims — the same `viewerRoles` definition
      // `canReadApprovalInstance` and the list feed use (OD-S1-17(a)). Fail closed: a lookup
      // failure yields an empty set, bound below as the no-match sentinel, so the role-typed arms
      // deny instead of the whole endpoint answering 500.
      const pendingScopeRoles = await viewerRolesFailClosed(pool, userId)
      const pendingScopePermissions = resolveApprovalActorPermissions(req)
      const pendingScopeParams: unknown[] = [
        userId,
        pendingScopeRoles.length > 0 ? pendingScopeRoles : [APPROVAL_LIST_SCOPE_NO_MATCH],
        pendingScopePermissions.length > 0 ? pendingScopePermissions : [APPROVAL_LIST_SCOPE_NO_MATCH],
      ]
      const pendingScopeConditions = [
        `approval_instances.status = 'pending'`,
        `COALESCE(approval_instances.source_system, 'platform') = 'platform'`,
        buildApprovalListScopeCondition({
          actorParam: 1,
          rolesParam: 2,
          permissionsParam: 3,
          // The 401 above guarantees a usable actor id here, so arm 6 is emitted — and is inert on
          // this endpoint anyway, because the platform-only conjunct already excludes every
          // non-platform row.
          actorResolved: true,
        }),
      ]

      // ORG PIN, written in the SAME shape as `listApprovals`'s (non-platform exempt OR org match),
      // reading the same dormant `APPROVAL_S1_ORG_PIN_ENABLED` flag and the same
      // `viewerActiveOrgIds` definition. The non-platform half is inert here (see above), and is
      // kept verbatim so the two conjuncts read identically: scoping this endpoint while leaving
      // the pin off it would make one flag mean two different things on two GETs of the same
      // router the day it is switched on. As in the canonical predicate, `org_id` is named in the
      // SQL text only while the pin is on.
      if (isOrgPinEnabled()) {
        const pendingOrgIds = await viewerActiveOrgIds(pool, userId)
        pendingScopeParams.push(pendingOrgIds.length > 0 ? pendingOrgIds : [APPROVAL_LIST_SCOPE_NO_MATCH])
        pendingScopeConditions.push(
          `(
            COALESCE(approval_instances.source_system, 'platform') <> 'platform'
            OR approval_instances.org_id = ANY($${pendingScopeParams.length}::text[])
          )`,
        )
      }

      const pendingWhereClause = pendingScopeConditions.join(' AND ')

      const result = await pool.query<ApprovalInstance>(
        `SELECT approval_instances.* FROM approval_instances
         WHERE ${pendingWhereClause}
         ORDER BY approval_instances.created_at DESC
         LIMIT $${pendingScopeParams.length + 1} OFFSET $${pendingScopeParams.length + 2}`,
        [...pendingScopeParams, limit, offset],
      )

      const countResult = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM approval_instances
         WHERE ${pendingWhereClause}`,
        pendingScopeParams,
      )

      res.json({
        data: result.rows,
        total: parseInt(countResult.rows[0]?.count || '0', 10),
        limit,
        offset,
      })
    } catch (error) {
      if (isDatabaseSchemaError(error) && allowDegradation) {
        if (!approvalsDegraded) {
          logger.warn('Approvals service degraded - tables not found')
          approvalsDegraded = true
        }
        return res.json({ data: [], total: 0, degraded: true })
      }
      logger.error('Failed to get pending approvals', error instanceof Error ? error : undefined)
      res.status(500).json(
        approvalErrorResponse(
          'APPROVAL_PENDING_LIST_FAILED',
          'Failed to get pending approvals',
        ),
      )
    }
  })

  // Wave 2 WP3 slice 1: count the current user's active pending assignments so
  // the 待办 tab can render a red-badge indicator. Filtered by sourceSystem so
  // the frontend can ask for `all | platform | plm` without fetching the full
  // list. Semantics mirror the LIST pending tab's assignment rule uniformly
  // across source systems (user OR role match on approval_assignments), which
  // diverges from LIST's PLM-specific "status=pending without assignment
  // join" branch on purpose — the task contract explicitly defines this count
  // as `is_active=TRUE assignments for the current user`.
  //
  // Wave 2 WP3 slice 2 extends the response with `unreadCount` — the subset
  // of the same assignments that have no `approval_reads` row for the user.
  // A single query with a LEFT JOIN + FILTER (WHERE ... IS NULL) keeps the
  // 待办 badge to one round-trip; the DISTINCT guards the role-side duplicate
  // rows the existing `count` already relied on.
  r.get('/api/approvals/pending-count', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const rawSourceSystem = typeof req.query.sourceSystem === 'string' ? req.query.sourceSystem.trim() : ''
      if (rawSourceSystem && !['platform', 'plm', 'all'].includes(rawSourceSystem)) {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_SOURCE_SYSTEM_INVALID',
            "sourceSystem must be one of 'platform', 'plm', or 'all'",
          ),
        )
      }
      const sourceSystem = rawSourceSystem === 'all' || rawSourceSystem === ''
        ? null
        : (rawSourceSystem as 'platform' | 'plm')

      // todo-center-design-lock §3.0 — extracted to the ONE shared "pending" query so this route,
      // the todo-center approval source, and any future consumer cannot drift from each other.
      // Same viewer contract, same WHERE, same two aggregate outputs as before extraction.
      const { count, unreadCount } = await countApprovalPendingForViewer(
        pool,
        {
          actorId: userId,
          roles: await resolveApprovalActorRoles(req),
          permissions: resolveApprovalActorPermissions(req),
        },
        sourceSystem,
      )

      res.json({ count, unreadCount })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_PENDING_COUNT_FAILED',
        'Failed to compute pending approval count',
        () => res.json({ count: 0, unreadCount: 0, degraded: true }),
      )
    }
  })

  // 抄送我的 unread badge (test report 2026-10-08, T3). A DEDICATED count, never folded into
  // `/pending-count`, `/api/todo/count` or the todo / approval socket counts: the ratified
  // todo-center lock B fixes those to population ① (active seats), and being CC'd is not "waiting
  // for me". Behind APPROVAL_CC_UNREAD_BADGE_ENABLED (default OFF, exact 'true'): while off this
  // answers 404 with its own code — before touching the database — so a client cannot mistake a
  // switched-off feature for "zero unread". The count is the 抄送我的 feed for the SAME
  // `sourceSystem` mapping the list uses (`resolveApprovalListSourceOptions`) plus the unread
  // conjunct (`ApprovalBridgeService.countCcUnreadForViewer`), so it never exceeds that tab's total.
  // Registered before `GET /api/approvals/:id`, which would otherwise capture this literal path.
  r.get('/api/approvals/cc-unread-count', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    if (!isApprovalCcUnreadBadgeEnabled()) {
      return res.status(404).json(
        approvalErrorResponse('APPROVAL_CC_UNREAD_BADGE_DISABLED', 'The CC unread badge is not enabled'),
      )
    }
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const rawSourceSystem = typeof req.query.sourceSystem === 'string' ? req.query.sourceSystem.trim() : ''
      if (rawSourceSystem && !['platform', 'plm', 'all'].includes(rawSourceSystem)) {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_SOURCE_SYSTEM_INVALID',
            "sourceSystem must be one of 'platform', 'plm', or 'all'",
          ),
        )
      }
      const source = resolveApprovalListSourceOptions(rawSourceSystem, true)

      const count = await getBridgeService(options).countCcUnreadForViewer({
        sourceSystem: source.sourceSystem,
        includeExternalTabSources: source.includeExternalTabSources,
        actorId: userId,
        actorRoles: await resolveApprovalActorRoles(req),
        actorPermissions: resolveApprovalActorPermissions(req),
      })
      res.json({ count })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_CC_UNREAD_COUNT_FAILED',
        'Failed to count unread CC approvals',
        () => res.json({ count: 0, degraded: true }),
      )
    }
  })

  // 我发起的 new-outcome badge (test report 2026-10-08, T6). Same contract and same placement rule as
  // `/cc-unread-count` above: a dedicated count (never part of the lock-B 待办 counts or their socket
  // events), behind APPROVAL_MINE_OUTCOME_BADGE_ENABLED (default OFF, exact 'true'; off ⇒ 404 with its
  // own code before any query), counting the 我发起的 feed for the list's own `sourceSystem` mapping
  // plus the new-outcome conjunct (`ApprovalBridgeService.countMineOutcomesUnseenForViewer`). A
  // requester gets no realtime frame when someone else decides their request (only the actor and
  // the remaining seats are pushed); the badge refreshes on the next list load or tab switch.
  r.get('/api/approvals/mine-outcomes/unseen-count', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    if (!isApprovalMineOutcomeBadgeEnabled()) {
      return res.status(404).json(
        approvalErrorResponse('APPROVAL_MINE_OUTCOME_BADGE_DISABLED', 'The new-outcome badge is not enabled'),
      )
    }
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const rawSourceSystem = typeof req.query.sourceSystem === 'string' ? req.query.sourceSystem.trim() : ''
      if (rawSourceSystem && !['platform', 'plm', 'all'].includes(rawSourceSystem)) {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_SOURCE_SYSTEM_INVALID',
            "sourceSystem must be one of 'platform', 'plm', or 'all'",
          ),
        )
      }
      const source = resolveApprovalListSourceOptions(rawSourceSystem, true)

      const count = await getBridgeService(options).countMineOutcomesUnseenForViewer({
        sourceSystem: source.sourceSystem,
        includeExternalTabSources: source.includeExternalTabSources,
        actorId: userId,
        actorRoles: await resolveApprovalActorRoles(req),
        actorPermissions: resolveApprovalActorPermissions(req),
      })
      res.json({ count })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_MINE_OUTCOME_COUNT_FAILED',
        'Failed to count unseen request outcomes',
        () => res.json({ count: 0, degraded: true }),
      )
    }
  })

  // Wave 2 WP3 slice 2 — mark-read (个人已读).
  //
  // Permission model: `approvals:read` only. Anyone who can see the approval
  // can record a "read" row for themselves — this is presence data, not an
  // approval action, so it intentionally does NOT require assignee / requester
  // checks (the pending-count query is already scoped to the actor, so an
  // outsider's read row never pollutes someone else's unreadCount).
  //
  // PLM / external sources: approvals whose `instance_id` never materialized
  // on the platform side (edge: PLM bridge hasn't synced yet) would FK-violate
  // on insert. To keep the detail view's fire-and-forget call safe we use
  // INSERT ... SELECT from approval_instances atomically and return
  // `{ ok: true, skipped: true }` when no row materializes.
  r.post('/api/approvals/:id/mark-read', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const { id } = req.params
      // Resolved before the write so a failed role read answers 500 without a half-reported mark.
      const actorRoles = await resolveApprovalActorRoles(req)

      const markReadResult = await pool.query<{ instance_id: string }>(
        `INSERT INTO approval_reads (user_id, instance_id, read_at)
         SELECT $1, id, now()
         FROM approval_instances
         WHERE id = $2
         ON CONFLICT (user_id, instance_id)
         DO UPDATE SET read_at = EXCLUDED.read_at
         RETURNING instance_id`,
        [userId, id],
      )
      if (markReadResult.rows.length === 0) {
        // Unsynced PLM / external reference — no-op so the detail view's
        // fire-and-forget call never toasts an error.
        return res.json({ ok: true, skipped: true, reason: 'instance_not_materialized' })
      }

      await publishApprovalCountsForUsers(
        options,
        [{ userId, roles: actorRoles }],
        'mark-read',
        { instanceId: id },
      )
      res.json({ ok: true })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_MARK_READ_FAILED',
        'Failed to mark approval as read',
      )
    }
  })

  // Wave 2 WP3 slice 2 — bulk mark-all-read (全部标记已读).
  //
  // Scope: every active assignment targeting the current user (user OR role
  // match), matching pending-count's "my active queue" definition. A single
  // INSERT ... SELECT + ON CONFLICT keeps the operation to one round-trip.
  // `sourceSystem` is honoured to match the 待办 tab's current filter so the
  // user's intent ("clear my unread badge for the current tab") is preserved.
  r.post('/api/approvals/mark-all-read', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const rawSourceSystem = typeof req.body?.sourceSystem === 'string'
        ? req.body.sourceSystem.trim()
        : ''
      if (rawSourceSystem && !['platform', 'plm', 'all'].includes(rawSourceSystem)) {
        return res.status(400).json(
          approvalErrorResponse(
            'APPROVAL_SOURCE_SYSTEM_INVALID',
            "sourceSystem must be one of 'platform', 'plm', or 'all'",
          ),
        )
      }
      const sourceSystem = rawSourceSystem === 'all' || rawSourceSystem === ''
        ? null
        : (rawSourceSystem as 'platform' | 'plm')
      const actorRoles = await resolveApprovalActorRoles(req)
      const actorRolesParam = actorRoles.length > 0 ? actorRoles : ['__none__']
      const actorPermissions = resolveApprovalActorPermissions(req)
      const actorPermissionsParam = actorPermissions.length > 0 ? actorPermissions : ['__none__']

      const conditions: string[] = [
        `a.is_active = TRUE`,
        `i.status = 'pending'`,
        `(
          (a.assignment_type = 'user' AND a.assignee_id = $2)
          OR (a.assignment_type = 'role' AND a.assignee_id = ANY($3))
          OR (a.assignment_type = 'source_queue' AND a.assignee_id = ANY($4))
        )`,
      ]
      const params: unknown[] = [userId, userId, actorRolesParam, actorPermissionsParam]

      if (sourceSystem) {
        conditions.push(`COALESCE(i.source_system, 'platform') = $${params.length + 1}`)
        params.push(sourceSystem)
      }

      // The INSERT target distinct instance_ids so the role-join duplicates
      // don't produce constraint contention inside a single statement.
      const result = await pool.query<{ instance_id: string }>(
        `INSERT INTO approval_reads (user_id, instance_id, read_at)
         SELECT $1, instance_id, now() FROM (
           SELECT DISTINCT a.instance_id
           FROM approval_assignments a
           INNER JOIN approval_instances i ON i.id = a.instance_id
           LEFT JOIN approval_reads r ON r.instance_id = a.instance_id AND r.user_id = $1
           WHERE ${conditions.join(' AND ')}
             AND r.instance_id IS NULL
         ) AS targets
         ON CONFLICT (user_id, instance_id)
         DO UPDATE SET read_at = EXCLUDED.read_at
         RETURNING instance_id`,
        params,
      )

      await publishApprovalCountsForUsers(
        options,
        [{ userId, roles: await resolveApprovalActorRoles(req) }],
        'mark-all-read',
        { organizationId: approvalSessionOrg(req).authenticatedTenantId },
      )
      res.json({ markedCount: result.rows.length })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_MARK_ALL_READ_FAILED',
        'Failed to mark approvals as read',
      )
    }
  })

  // Wave 2 WP3 slice 1: 催办 (remind / nudge). Records a `remind` row on
  // approval_records so the timeline preserves the nudge event. PLM-sourced
  // approvals are recorded locally but not forwarded upstream (bridged=false in
  // the response).
  //
  // 催办 → 站内通知：同一事务里给当前节点的用户席位（不含催办人自己）各写一条站内通知
  // （`notification.sent`，带催办人、审批标题、审批编号和审批详情路径），与催办记录同成同败。
  // 角色席位本轮不展开成员、不发通知，只在响应里报数量。外部个人通知开启时只在事务中登记。
  //
  // 访问校验与详情 / 历史接口保持一致。
  //
  // Permission model: a dedicated endpoint rather than bolting onto
  // `/actions` so that the requester — who may not hold `approvals:act` —
  // can still nudge. Guarded by `approvals:read`, then the handler refines:
  // requester OR `approvals:act` perm.
  //
  // Rate limit: at most 1 remind per instance per user per hour. Uses
  // `occurred_at > now() - interval '1 hour'` so the clock lives in the DB
  // and stays consistent with the recorded timestamp.
  r.post('/api/approvals/:id/remind', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const { id } = req.params
      // 与详情 / 历史接口的访问校验保持一致。
      if (!isPlmApprovalId(id)) {
        const readable = await canReadApprovalInstance(pool, userId, id)
        if (!readable) {
          return res.status(404).json(
            approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
          )
        }
      }

      const userName = resolveApprovalActorName(req, userId)
      let remindedDirectAssigneeIds: string[] = []
      let notifiedUserCount = 0
      let skippedRoleSeatCount = 0

      // Resolved BEFORE the transaction opens (used by the count push after COMMIT): a failed role read
      // then answers 500 before anything is written, never after the remind has committed.
      const actorRoles = await resolveApprovalActorRoles(req)
      const client = await pool.connect()
      const cleanup = pgClientCleanup(client)
      try {
        await client.query('BEGIN')

        const instanceResult = await client.query<{
          id: string
          status: string
          source_system: string | null
          requester_snapshot: { id?: string | null } | null
          title: string | null
          request_no: string | null
        }>(
          `SELECT id, status, source_system, requester_snapshot, title, request_no
           FROM approval_instances
           WHERE id = $1
           FOR UPDATE`,
          [id],
        )

        if (instanceResult.rows.length === 0) {
          await cleanup.rollback()
          return res.status(404).json(
            approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
          )
        }

        const instance = instanceResult.rows[0]
        const requesterId = instance.requester_snapshot?.id ?? null
        const actorPerms = Array.isArray(req.user?.permissions)
          ? req.user!.permissions.filter((p): p is string => typeof p === 'string')
          : []
        const actorPermsFromToken = Array.isArray((req.user as { perms?: unknown })?.perms)
          ? ((req.user as { perms: unknown }).perms as unknown[]).filter((p): p is string => typeof p === 'string')
          : []
        const combinedPerms = [...actorPerms, ...actorPermsFromToken]
        // Admin status stays on the request's role claims (unchanged by the shared role-set widening).
        const isAdminUser = resolveApprovalActorRoleClaims(req).includes('admin') || req.user?.role === 'admin'
        const hasActPerm = isAdminUser
          || combinedPerms.includes('*:*')
          || combinedPerms.includes('approvals:*')
          || combinedPerms.includes('approvals:act')
        const isRequester = requesterId != null && requesterId === userId

        if (!isRequester && !hasActPerm) {
          await cleanup.rollback()
          return res.status(403).json(
            approvalErrorResponse(
              'APPROVAL_REMIND_FORBIDDEN',
              'Only the requester or an approver may remind this approval',
            ),
          )
        }

        if (instance.status !== 'pending') {
          await cleanup.rollback()
          return res.status(400).json(
            approvalErrorResponse(
              'APPROVAL_REMIND_STATUS_INVALID',
              `Cannot remind: current status is ${instance.status}`,
            ),
          )
        }

        // 1-hour soft rate limit — a previous remind by the same actor on
        // the same instance within the window returns 429 and never writes
        // a duplicate record.
        const recentResult = await client.query<{ occurred_at: Date }>(
          `SELECT occurred_at FROM approval_records
           WHERE instance_id = $1
             AND action = 'remind'
             AND actor_id = $2
             AND occurred_at > now() - INTERVAL '1 hour'
           ORDER BY occurred_at DESC
           LIMIT 1`,
          [id, userId],
        )

        if (recentResult.rows.length > 0) {
          await cleanup.rollback()
          const lastAt = recentResult.rows[0].occurred_at
          const lastIso = lastAt instanceof Date ? lastAt.toISOString() : String(lastAt)
          return res.status(429).json({
            ok: false,
            error: {
              code: 'APPROVAL_REMIND_THROTTLED',
              message: 'Remind is rate-limited to once per instance per hour',
              lastRemindedAt: lastIso,
              retryAfterSeconds: 3600,
            },
          })
        }

        const bridged = false
        const metadata = {
          remindedBy: userId,
          remindedAt: new Date().toISOString(),
          sourceSystem: instance.source_system ?? 'platform',
          bridged,
        }

        await insertApprovalRecordWithNotice(client, id,
          `INSERT INTO approval_records
           (instance_id, action, actor_id, actor_name, comment, from_status, to_status, from_version, to_version, metadata, ip_address, user_agent)
           VALUES ($1, 'remind', $2, $3, NULL, $4, $4, 0, 0, $5, $6, $7)`,
          [
            id,
            userId,
            userName,
            instance.status,
            JSON.stringify(metadata),
            req.ip || null,
            req.get('user-agent') || null,
          ],
          instance.source_system === 'platform',
        )

        const activeSeatsResult = await client.query<{ assignment_type: string; assignee_id: string }>(
          `SELECT DISTINCT assignment_type, assignee_id
           FROM approval_assignments
           WHERE instance_id = $1
             AND is_active = TRUE
             AND assignment_type IN ('user', 'role')`,
          [id],
        )
        remindedDirectAssigneeIds = Array.from(new Set(
          activeSeatsResult.rows
            .filter((row) => row.assignment_type === 'user')
            .map((row) => row.assignee_id)
            .filter((assigneeId) => assigneeId && assigneeId !== userId),
        ))
        skippedRoleSeatCount = activeSeatsResult.rows
          .filter((row) => row.assignment_type === 'role' && row.assignee_id)
          .length

        if (remindedDirectAssigneeIds.length > 0) {
          const inserted = await insertRecordSubscriptionNotifications(
            (sql, params) => client.query(sql, params),
            {
              userIds: remindedDirectAssigneeIds,
              approvalInstanceId: id,
              sheetId: APPROVAL_REMIND_NOTIFICATION_SHEET_ID,
              recordId: APPROVAL_REMIND_NOTIFICATION_RECORD_ID,
              eventType: 'notification.sent',
              message: buildApprovalRemindNotificationMessage({
                instanceId: id,
                title: instance.title,
                requestNo: instance.request_no,
                // 只用姓名；没有姓名时不退回邮箱或内部 id。
                actorName: resolveApprovalActorDisplayName(req, userId) ?? (isRequester ? '发起人' : null),
              }),
              actorId: userId,
            },
          )
          notifiedUserCount = inserted.inserted
        }

        if (remindedDirectAssigneeIds.length > 0) {
          await client.query(
            `DELETE FROM approval_reads
             WHERE instance_id = $1
               AND user_id = ANY($2::text[])`,
            [id, remindedDirectAssigneeIds],
          )
        }

        await client.query('COMMIT')

        logger.info(`Approval ${id} reminded by ${userId}`)
        await publishApprovalCountsForUsers(
          options,
          [
            { userId, roles: actorRoles },
            ...remindedDirectAssigneeIds.map((assigneeId) => ({ userId: assigneeId })),
          ],
          'remind',
          { instanceId: id },
        )
        res.json({
          ok: true,
          data: {
            id,
            action: 'remind',
            remindedAt: metadata.remindedAt,
            bridged,
            sourceSystem: metadata.sourceSystem,
            notifiedUserCount,
            skippedRoleSeatCount,
          },
        })
      } catch (innerError) {
        await cleanup.rollbackAfterError()
        throw innerError
      } finally {
        cleanup.release()
      }
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_REMIND_FAILED',
        'Failed to remind approval',
      )
    }
  })

  r.post('/api/approvals/:id/jump', authenticate, rbacGuard('approvals:admin'), async (req: Request, res: Response) => {
    try {
      const productService = getProductService()
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const requestedVersion = normalizeApprovalVersion(req.body?.version)
      if (requestedVersion === null) {
        return res.status(400).json({
          ok: false,
          error: {
            code: 'APPROVAL_VERSION_REQUIRED',
            message: 'Approval version is required',
          },
        })
      }

      const targetNodeKey = normalizeApprovalText(req.body?.targetNodeKey)
      if (!targetNodeKey) {
        return res.status(400).json(
          approvalErrorResponse('VALIDATION_ERROR', 'targetNodeKey is required'),
        )
      }
      const reason = normalizeApprovalText(req.body?.reason) ?? normalizeApprovalText(req.body?.comment)
      if (!reason) {
        return res.status(400).json(
          approvalErrorResponse('VALIDATION_ERROR', 'reason is required'),
        )
      }

      const actor = {
        userId,
        ...approvalSessionOrg(req),
        userName: resolveApprovalActorName(req, userId),
        roles: await resolveApprovalActorRoles(req),
        permissions: resolveApprovalActorPermissions(req),
        tenantId: resolveApprovalTenantId(req),
        ip: req.ip || null,
        userAgent: req.get('user-agent') || null,
      }
      const approval = await productService.adminJump(
        req.params.id,
        { version: requestedVersion, targetNodeKey, reason },
        actor,
      )

      const activeDirectAssignees = await listDirectApprovalAssigneeIds(req.params.id)
      await publishApprovalCountsForUsers(
        options,
        [
          { userId, roles: actor.roles },
          ...activeDirectAssignees.map((assigneeId) => ({ userId: assigneeId })),
        ],
        'admin-jump',
        { instanceId: req.params.id },
      )
      res.json(approval)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_ADMIN_JUMP_FAILED',
        'Failed to jump approval',
      )
    }
  })

  /**
   * Read-only: "is the CALLER an approval administrator by the same DB-backed predicate the
   * approval list scope binds?" — see `services/approval-admin-capability.ts` for why the three
   * existing admin predicates disagree and which one this answers.
   *
   * `authenticate` ONLY, deliberately no `rbacGuard`. A guard here would answer 403 for a caller
   * without the `approvals:admin` PERMISSION, folding the permission axis back into a question that
   * is about the `users`-table columns — and 403 is not distinguishable, client-side, from the
   * transport failing. The three answers a client needs are `true`, `false`, and "could not
   * determine", so this route returns the first two as data and the third as a non-200.
   *
   * It grants nothing. `rbacGuard('approvals:admin')` still gates every admin mutation and the list
   * scope still gates the projection; a client that lies about this value gains no access.
   *
   * IT ANSWERS THE SCOPE'S ADMIN ARM, NOT THE WHOLE SCOPE. `listApprovals` conjoins a SECOND
   * condition when `APPROVAL_S1_ORG_PIN_ENABLED` is true (default OFF): a platform row is admitted
   * only if its `org_id` is one of the viewer's active orgs. That is a per-ROW relation with no
   * caller-level counterpart, so it is deliberately not mirrored in this boolean — see
   * `services/approval-admin-capability.ts` for the rejected reuse and the reasoning. CONSEQUENCE,
   * disclosed rather than discovered: with the pin ON, a client told `true` here may still be served
   * fewer rows than that answer implies, and a client that renders "this approver has nothing
   * pending" off an empty list is making a claim this endpoint does not support. Not reachable on
   * the shipped default.
   */
  r.get('/api/approvals/admin/capability', authenticate, async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const isApprovalAdmin = await isApprovalAdministrator(pool, userId)
      return res.json({ ok: true, data: { isApprovalAdmin } })
    } catch (error) {
      // NOT folded into `false`. A lookup failure must reach the client as "could not determine",
      // never as a statement about the caller's rights.
      //
      // VALUES-FREE BY CONSTRUCTION (round-4 item 4). The earlier revision interpolated the driver's
      // `message` into this line. A driver message is not a diagnostic string an operator writes —
      // it is assembled from whatever the driver was holding: hosts, ports, connection URIs with
      // credentials, and for a constraint violation the offending ROW. Written to a log that is
      // shipped and retained, that is a disclosure channel opened by an error path nobody exercises
      // in review. The bounded code below is what an operator can actually act on.
      logger.error(`approval admin capability lookup failed (${restrictedErrorCode(error)})`)
      return res.status(500).json(
        approvalErrorResponse('APPROVAL_ADMIN_CAPABILITY_FAILED', 'Failed to resolve approval administrator capability'),
      )
    }
  })

  r.post('/api/approvals/admin/reassign', authenticate, rbacGuard('approvals:admin'), async (req: Request, res: Response) => {
    try {
      const productService = getProductService()
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const fromUserId = normalizeApprovalText(req.body?.fromUserId)
      const toUserId = normalizeApprovalText(req.body?.toUserId)
      const reason = normalizeApprovalText(req.body?.reason)
      if (!fromUserId) {
        return res.status(400).json(approvalErrorResponse('VALIDATION_ERROR', 'fromUserId is required'))
      }
      if (!toUserId) {
        return res.status(400).json(approvalErrorResponse('VALIDATION_ERROR', 'toUserId is required'))
      }
      if (!reason) {
        return res.status(400).json(approvalErrorResponse('VALIDATION_ERROR', 'reason is required'))
      }
      const instanceIds = Array.isArray(req.body?.instanceIds)
        ? req.body.instanceIds
            .filter((value: unknown): value is string => typeof value === 'string')
            .map((value: string) => value.trim())
            .filter(Boolean)
        : undefined

      const actor = {
        userId,
        ...approvalSessionOrg(req),
        userName: resolveApprovalActorName(req, userId),
        roles: await resolveApprovalActorRoles(req),
        permissions: resolveApprovalActorPermissions(req),
        tenantId: resolveApprovalTenantId(req),
        ip: req.ip || null,
        userAgent: req.get('user-agent') || null,
      }
      const result = await productService.bulkReassignApprovals({
        fromUserId,
        toUserId,
        reason,
        ...(instanceIds !== undefined ? { instanceIds } : {}),
      }, actor)

      await publishApprovalCountsForUsers(
        options,
        [
          { userId, roles: actor.roles },
          { userId: fromUserId },
          { userId: toUserId },
          ...result.affectedRequesterIds.map((requesterId) => ({ userId: requesterId })),
        ],
        'bulk-reassign',
        { organizationId: approvalSessionOrg(req).authenticatedTenantId },
      )
      res.json({ ok: true, data: result })
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_BULK_REASSIGN_FAILED',
        'Failed to bulk reassign approvals',
      )
    }
  })

  // ── A-3/A-4 core (one-tap lock #3594 §4/§5): card-delivery decision surface ──────────────
  // The mobile decision page's ONLY api. Resolution is ledger-only (deliveryId + HMAC token);
  // instance ids never ride the wire here. Raw /api/approvals/:id/actions stays untouched — and the
  // page is FORBIDDEN from calling it (tripwire in the FE spec).
  r.get('/api/approval-card-deliveries/:deliveryId', authenticate, rbacGuard('approvals', 'act'), async (req: Request, res: Response) => {
    try {
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'))
      }
      const token = typeof req.query?.t === 'string' ? req.query.t : ''
      const result = await getApprovalCardDeliverySummary(
        { query: (sql, params) => pool.query(sql, params) },
        { deliveryId: String(req.params.deliveryId ?? ''), token, viewerUserId: userId },
      )
      if (result.status === 'not_found') {
        // Invalid token and unknown id are indistinguishable on purpose (no existence oracle).
        return res.status(404).json(approvalErrorResponse('APPROVAL_CARD_DELIVERY_NOT_FOUND', 'Card delivery not found'))
      }
      return res.json({ ok: true, data: result.summary })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_CARD_DELIVERY_SUMMARY_FAILED', 'Failed to load card delivery')
    }
  })

  r.post('/api/approval-card-deliveries/:deliveryId/actions', authenticate, rbacGuard('approvals', 'act'), async (req: Request, res: Response) => {
    try {
      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'))
      }
      const decision = req.body?.decision
      if (decision !== 'approve' && decision !== 'reject') {
        return res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'decision must be approve or reject' },
        })
      }
      const token = typeof req.body?.t === 'string' ? req.body.t : ''
      const comment = typeof req.body?.comment === 'string' ? req.body.comment : undefined
      const outcome = await executeApprovalActionFromCardDelivery(
        {
          query: (sql, params) => pool.query(sql, params),
          approvals: getProductService(),
        },
        {
          deliveryId: String(req.params.deliveryId ?? ''),
          token,
          decision,
          comment,
          actor: {
            userId,
            ...approvalSessionOrg(req),
            userName: resolveApprovalActorName(req, userId),
            roles: await resolveApprovalActorRoles(req),
            ip: req.ip || null,
            userAgent: req.get('user-agent') || null,
          },
        },
      )
      // The approval action and delivery-ledger claim have already committed inside the wrapper.
      // This presentation follow-up is failure-isolated and idempotent; DingTalk failure must not
      // change the HTTP decision result or roll back the approval.
      // A rejected interactive card shows the handled time, in the company timezone of the approval's
      // organization. That read never throws and is time-bounded; without it the business timezone is shown.
      const showsHandledTime = (outcome.status === 'ok' || outcome.status === 'stale')
        && outcome.summary.deliveryKind === 'interactive_card'
        && outcome.summary.actedAction === 'reject'
      const companyTimezone = showsHandledTime
        ? await loadApprovalCompanyTimezone((sql, params) => pool.query(sql, params), outcome.summary.approval.instanceId)
        : null
      await applyDingTalkApprovalCardWebTerminalUpdate(outcome, undefined, companyTimezone)
      if (outcome.status === 'not_found') {
        return res.status(404).json(approvalErrorResponse('APPROVAL_CARD_DELIVERY_NOT_FOUND', 'Card delivery not found'))
      }
      if (outcome.status === 'stale') {
        return res.status(409).json({
          error: { code: 'APPROVAL_CARD_DELIVERY_STALE', message: 'This card is no longer actionable' },
          data: outcome.summary,
        })
      }
      if (outcome.status === 'engine_rejected') {
        return res.status(outcome.httpStatus >= 400 && outcome.httpStatus < 600 ? outcome.httpStatus : 400).json({
          error: { code: outcome.code, message: outcome.message },
          data: outcome.summary,
        })
      }
      return res.json({ ok: true, data: outcome.summary })
    } catch (error) {
      handleApprovalsError(res, error, 'APPROVAL_CARD_ACTION_FAILED', 'Failed to submit card decision')
    }
  })

  async function inboxDecision(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store')
    const userId = resolveApprovalActorId(req)
    const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    const orgId = req.authenticatedTenantId?.trim()
    if (!userId || !token || !orgId) return res.status(403).json({ error: { code: 'APPROVAL_FORBIDDEN' } })
    const id = req.params.id
    const session = { orgId, token }
    try {
      if (req.method !== 'POST') return res.json(await readInboxDecision(pool, id, userId, session))
      const input = parseInboxDecision(req.body)
      if (!input) return res.status(400).json({ error: { code: 'VALIDATION_ERROR' } })
      // Before even looking up the id. Dispatch repeats the check under the instance lock.
      await assertInboxAccess(pool, userId, session)
      await productService.dispatchAction(
        id, { action: input.action, comment: input.comment },
        {
          userId, userName: resolveApprovalActorName(req, userId), ip: req.ip, userAgent: req.get('user-agent'),
          ...approvalSessionOrg(req),
          inboxDecision: { ...session, expected: input.expected },
        },
      )
      return res.json({ ok: true })
    } catch (error) {
      const status = error instanceof ServiceError && [400, 403, 404, 409, 422].includes(error.statusCode)
        ? error.statusCode : 500
      return res.status(status).json({ error: { code: 'APPROVAL_DECISION_UNAVAILABLE' } })
    }
  }
  r.get('/api/approvals/:id/inbox-decision', readOnlyAuthorizationJwtAuth, rbacGuard('approvals:read'), inboxDecision)
  r.post('/api/approvals/:id/inbox-decision', readOnlyAuthorizationJwtAuth, rbacGuard('approvals:act'), inboxDecision)

  r.post('/api/approvals/:id/actions', authenticate, rbacGuard('approvals', 'act'), async (req: Request, res: Response) => {
    try {
      const bridgeService = getBridgeService(options)

      const userId = resolveApprovalActorId(req)
      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }

      const rawAction = String(req.body?.action)
      if (!(APPROVAL_ACTION_TYPES as readonly string[]).includes(rawAction)) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            // Lock-3 §2.1: `handle` is the handler-node submit verb (guard keys on APPROVAL_ACTION_TYPES).
            message: 'action must be approve, reject, transfer, revoke, comment, return, add_sign, reduce_sign, or handle',
          },
        })
      }
      const action = rawAction as ApprovalActionType

      const comment = typeof req.body?.comment === 'string' ? req.body.comment : undefined
      const targetUserId = typeof req.body?.targetUserId === 'string' ? req.body.targetUserId.trim() : undefined
      const targetNodeKey = typeof req.body?.targetNodeKey === 'string' ? req.body.targetNodeKey.trim() : undefined
      // Lock-3 §3 / Lock-7 L7-C: forward the `fieldWrites` key ONLY when the client actually sent it,
      // so the service applies the masked write on a `handle` (or rejects a malformed payload / a
      // non-handle action) by key PRESENCE (`'fieldWrites' in request`). Absent ⇒ never forwarded.
      const hasFieldWrites = req.body != null && Object.prototype.hasOwnProperty.call(req.body, 'fieldWrites')
      const handlerVersion = action === 'handle' ? readHandlerVersion(req.body) : undefined
      // Lock-9 §5.5 — forward `attachmentIds` by key PRESENCE ONLY, unconditionally (no flag check
      // here): the route never inspects the flag, it only forwards what the client sent. The
      // service's misplaced-rider guard (dispatchAction, `request.action !== 'comment'`) is ITSELF
      // flag-gated (P2-1 fix-round), so with the flag OFF a stray `attachmentIds` on ANY action
      // reaches the service and is silently unread there — true byte-for-byte no-op (G-12/§L9-D).
      // With the flag ON, the misplaced-rider 400 and the bind branch's own validation are what
      // discriminate; G-12(b)'s positive control (`action: 'comment'`) is unaffected either way,
      // since the misplaced-rider guard never applies to a `comment` action in the first place.
      const hasAttachmentIds = req.body != null && Object.prototype.hasOwnProperty.call(req.body, 'attachmentIds')
      // P1-B add_sign: approver user IDs to pull into the current node.
      const targetUserIds = Array.isArray(req.body?.targetUserIds)
        ? req.body.targetUserIds
            .filter((value: unknown): value is string => typeof value === 'string')
            .map((value: string) => value.trim())
            .filter(Boolean)
        : undefined
      // Lock-5 gate B-1 (ROUTE door): the add-sign mode is EXPLICIT. `before` / `parallel` / `after`
      // reach the service exactly as sent; an ABSENT key stays absent (the service applies its
      // `parallel` default, unchanged); anything else on an `add_sign` is a values-free 400. The
      // previous filter flattened an unknown value to the default — the placebo shape gate B-2
      // retired — and turned `'after'` into `'parallel'` before it ever reached the service. The
      // service door re-validates independently (`APPROVAL_ADD_SIGN_MODE_INVALID` there too), so
      // reverting either door alone is caught by its own named test. Non-add_sign actions are
      // untouched: a stray key on them is still dropped, as before.
      const rawAddSignMode: unknown = req.body?.addSignMode
      if (action === 'add_sign' && rawAddSignMode !== undefined && !isApprovalAddSignMode(rawAddSignMode)) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_ADD_SIGN_MODE_INVALID', 'addSignMode must be before, parallel, or after'),
        )
      }
      const addSignMode = isApprovalAddSignMode(rawAddSignMode) ? rawAddSignMode : undefined
      // Lock-5 OD-L5-5(a) / gate B-5: the appended round's aggregation is read ONLY for an `after`
      // add_sign — there a present value must be one of the two ratified values (400 otherwise, never
      // flattened to a default), and whether it is REQUIRED (two or more addees) is the service's
      // call. For `before` / `parallel` / an absent mode the key is neither validated nor forwarded,
      // exactly as before this slice (OD-L5-5(a): ABSENT for parallel), so those requests are
      // unchanged whatever else the body carries.
      const rawAddSignAggregation: unknown = req.body?.addSignAggregation
      const readsAddSignAggregation = action === 'add_sign' && addSignMode === 'after'
      if (readsAddSignAggregation && rawAddSignAggregation !== undefined && !isApprovalAddSignAggregation(rawAddSignAggregation)) {
        return res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'addSignAggregation must be all or any' },
        })
      }
      const addSignAggregation = readsAddSignAggregation && isApprovalAddSignAggregation(rawAddSignAggregation)
        ? rawAddSignAggregation
        : undefined
      // P1-B reduce_sign: assignee_id of the add-signed row to remove.
      const targetAssignmentUserId = typeof req.body?.targetAssignmentUserId === 'string'
        ? req.body.targetAssignmentUserId.trim()
        : undefined
      const actor = {
        userId,
        ...approvalSessionOrg(req),
        userName: resolveApprovalActorName(req, userId),
        roles: await resolveApprovalActorRoles(req),
        ip: req.ip || null,
        userAgent: req.get('user-agent') || null,
      }

      let approval = null
      const afterSalesBridge = options?.afterSalesApprovalBridgeService
      if (afterSalesBridge) {
        const existingAfterSales = await afterSalesBridge.getRefundApproval({
          approvalId: req.params.id,
        })
        if (
          existingAfterSales &&
          existingAfterSales.sourceSystem === 'after-sales' &&
          existingAfterSales.workflowKey === REFUND_WORKFLOW_KEY
        ) {
          if (action !== 'approve' && action !== 'reject') {
            return res.status(400).json({
              error: {
                code: 'VALIDATION_ERROR',
                message: 'after-sales approvals only support approve or reject',
              },
            })
          }
          const result = await afterSalesBridge.submitRefundApprovalDecision({
            approvalId: req.params.id,
            action,
            actorId: actor.userId,
            actorName: actor.userName,
            comment,
            ip: actor.ip,
            userAgent: actor.userAgent,
          })
          approval = result.approval
        }
      }

      if (!approval) {
        const templateRuntimeInstance = isPlmApprovalId(req.params.id)
          ? false
          : await productService.isTemplateRuntimeInstance(req.params.id)
        if (templateRuntimeInstance) {
          approval = await productService.dispatchAction(
            req.params.id,
            {
              action,
              comment,
              targetUserId,
              targetNodeKey,
              targetUserIds,
              addSignMode,
              addSignAggregation,
              targetAssignmentUserId,
              // Lock-3 §3 / Lock-7 L7-C: present ONLY when the client sent the key, so the service
              // applies the masked write (or refuses a malformed payload) by key presence.
              ...(hasFieldWrites ? { fieldWrites: req.body.fieldWrites } : {}),
              ...(handlerVersion !== undefined ? { handlerVersion } : {}),
              // Lock-9 §5.5: present ONLY when the client sent the key; the service validates shape
              // and ignores it entirely while the attachments flag is OFF (G-12(b)).
              ...(hasAttachmentIds ? { attachmentIds: req.body.attachmentIds } : {}),
            },
            actor,
          )
        } else {
          if (action !== 'approve' && action !== 'reject') {
            return res.status(400).json({
              error: {
                code: 'VALIDATION_ERROR',
                message: 'legacy approvals only support approve or reject',
              },
            })
          }
          approval = await bridgeService.dispatchAction(
            req.params.id,
            {
              action,
              comment,
              targetUserId,
            },
            actor,
          )
        }
      }

      const activeDirectAssignees = await listDirectApprovalAssigneeIds(req.params.id)
      await publishApprovalCountsForUsers(
        options,
        [
          { userId, roles: actor.roles },
          ...(targetUserId ? [{ userId: targetUserId }] : []),
          ...activeDirectAssignees.map((assigneeId) => ({ userId: assigneeId })),
        ],
        `action:${action}`,
        { instanceId: req.params.id },
      )
      res.json(approval)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_ACTION_DISPATCH_FAILED',
        'Failed to dispatch approval action',
      )
    }
  })

  // Legacy endpoint: local platform approvals only.
  r.post('/api/approvals/:id/approve', authenticate, rbacGuard('approvals', 'act'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const { id } = req.params
      const requestedVersion = normalizeApprovalVersion(req.body?.version)
      const comment = normalizeApprovalText(req.body?.comment)
      const metadata =
        req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : {}
      const userId = resolveApprovalActorId(req)

      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const userName = resolveApprovalActorName(req, userId)

      if (requestedVersion === null) {
        return res.status(400).json({
          ok: false,
          error: {
            code: 'APPROVAL_VERSION_REQUIRED',
            message: 'Approval version is required',
          },
        })
      }

      // Resolved BEFORE the transaction opens so the role read never runs on a second connection
      // while this one holds the instance row lock; a failed read lands in the outer catch (500).
      const actorRoles = await resolveApprovalActorRoles(req)
      const client = await pool.connect()
      const cleanup = pgClientCleanup(client)
      try {
        await client.query('BEGIN')

        const instanceResult = await client.query<ApprovalInstance>(
          `SELECT * FROM approval_instances
           WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform'
           FOR UPDATE`,
          [id],
        )

        if (instanceResult.rows.length === 0) {
          await cleanup.rollback()
          return res.status(404).json(
            approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
          )
        }

        const instance = instanceResult.rows[0]
        if (!(await canAccessBoundHandoffOrg(client, instance, userId, true))) {
          await cleanup.rollback()
          return res.status(404).json(approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'))
        }
        if (instance.version !== requestedVersion) {
          await cleanup.rollback()
          return res.status(409).json(approvalVersionConflictResponse(instance.version))
        }

        if (instance.status !== 'pending') {
          await cleanup.rollback()
          return res.status(400).json(
            approvalErrorResponse(
              'APPROVAL_STATUS_INVALID',
              `Cannot approve: current status is ${instance.status}`,
            ),
          )
        }

        // P17/P22: attendance instances fail closed before legacy terminal DML.
        // ORDER IS LOAD-BEARING: this stays AHEAD of the seat gate below, so a seatless caller on
        // an attendance-sourced instance keeps receiving the attendance refusal it receives today.
        // Reversing the two would change the error identity on a path that is already refused.
        // Disclosure: no attendance-sourced instance is in this suite's fixtures, so this ordering
        // claim has no automated leg here — it is asserted, not test-covered, by this candidate.
        try {
          await assertAttendanceCentralMutationFailClosed(client, instance)
        } catch (error) {
          await cleanup.rollbackAfterError()
          const fields = attendanceCentralApprovalErrorToServiceFields(error)
          if (fields) {
            return res.status(fields.statusCode).json(
              approvalErrorResponse(fields.code, fields.message),
            )
          }
          throw error
        }

        // SEAT / ROUND / STATUS — the decision door's own predicate, BEFORE any DML in this
        // transaction (the two statements above it are SELECT-only), so a refusal leaves zero rows
        // rather than a rolled-back write. See `resolveLegacyDecisionSeat`.
        const seat = await resolveLegacyDecisionSeat(client, instance, userId, actorRoles)
        if (!seat.allowed) {
          await cleanup.rollback()
          // EXISTING code, reused verbatim from `ApprovalProductService.dispatchAction`'s gate
          // (403 `APPROVAL_ASSIGNMENT_REQUIRED`) — no new error code is minted here. The envelope
          // is this route's own `{ ok: false, error }` shape, unchanged, and the message is
          // values-free (no seat list, no node key, no actor id).
          return res.status(403).json(
            approvalErrorResponse(
              'APPROVAL_ASSIGNMENT_REQUIRED',
              'Approval assignment not found for actor',
            ),
          )
        }
        // ORDER (F4 (i), owner-named 2026-09-25): the seat gate above runs FIRST, this cancel-round
        // outlet guard SECOND. A caller with no seat on a cancel-round instance is therefore refused
        // with the same values-free 403 as on any other instance and learns nothing about the
        // instance's kind; a seated caller still meets the 409 outlet guard before any DML.
        // Lock §14.3 outlet #7 — this legacy endpoint never checks `isTemplateRuntimeInstance`
        // (that dispatch lives at `:2796-2799`, several hundred lines away) and locks ANY
        // `platform` pending instance by id above, so a cancel-round instance is reachable here.
        // Its `reject`/`revoke` must go through `dispatchAction` (judged §14.2), and approve is
        // never in the cancel-round allowed set at all — action-independent, so this rejects
        // before the action-specific DML below regardless of which legacy verb the request used.
        rejectIfCancelRound(instance, 'legacy POST /:id/approve')
        // ORDER, continued (F4 (i)): the cancel-round outlet guard above also runs BEFORE the shared
        // settlement dispatch below — `dispatchAction` admits `approve`/`reject` on a cancel-round
        // instance (they are in its allowed set), so a seated legacy caller must be refused HERE,
        // not handed to the settlement path.

        // ── H-5 SETTLEMENT PARITY ─────────────────────────────────────────────────────────────
        // `seat.seatGated` is TRUE for exactly the instances the `/actions` door dispatches to
        // `ApprovalProductService.dispatchAction` (`decisionDoorIsSeatGated` and
        // `isTemplateRuntimeInstance` are the same population: a non-`plm:` id, `source_system`
        // `'platform'`, and a `published_definition_id`). The same predicate that decides WHO may
        // decide therefore also decides WHICH settlement applies — one definition, not a second,
        // narrower copy.
        //
        // THE LOCK IS RELEASED FIRST, and this is the slice's one real cost — stated as a clause,
        // not as a footnote:
        //
        //   `dispatchAction` re-locks this same row `FOR UPDATE` on a SECOND pool connection, so
        //   holding ours across the call is a DETERMINISTIC SELF-DEADLOCK, not a race. We
        //   therefore hand the connection back before calling it, which means the row is
        //   UNLOCKED for a window between the checks above and the settlement's own transaction,
        //   and every precondition this route evaluated above (version, status, attendance, seat)
        //   was evaluated on a snapshot that another decision may already have replaced.
        //
        // What closes the window, per precondition:
        //   * version — RE-CHECKED inside the settlement transaction, under the settlement's own
        //     lock, via the `expectedVersion` rider passed below. A concurrent decision that lands
        //     first makes this call a 409 (same code, same envelope as the pre-check above), not a
        //     second settlement applied to a state this caller never read.
        //   * status / seat / round — re-derived by `dispatchAction` from the row it locks itself
        //     (`status !== 'pending'`, active-assignment admission), so an instance that has since
        //     ended, or a seat that has since been retired, refuses there.
        //   * attendance fail-closed — re-run by `guardAttendanceCentralMutationOrThrow` at the
        //     top of the settlement transaction.
        //
        // What is NOT closed, recorded rather than assumed away: the ORDER in which two
        // simultaneous callers are admitted is the order PostgreSQL grants the row lock, so which
        // of them gets the 200 and which gets the 409 is not determined by who called first.
        if (seat.seatGated) {
          await cleanup.rollback()
          cleanup.release()
          let settled: { status: string; version: number }
          try {
            settled = await settleLegacyDecisionThroughSharedPath(
              productService,
              id,
              'approve',
              comment,
              {
                userId,
                userName,
                ...approvalSessionOrg(req),
                roles: actorRoles,
                ip: req.ip || null,
                userAgent: req.get('user-agent') || null,
              },
              // `/approve` has never had a `reason` column of its own — only `/reject` does.
              { expectedVersion: requestedVersion, reason: null },
            )
          } catch (settlementError) {
            if (settlementError instanceof ServiceError) {
              return res
                .status(settlementError.statusCode)
                .json(legacyDecisionErrorResponse(settlementError, instance.version))
            }
            throw settlementError
          }
          logger.info(`Approval ${id} approved by ${userId} through the shared settlement path`)
          const settledAssignees = await listDirectApprovalAssigneeIds(id)
          await publishApprovalCountsForUsers(
            options,
            [
              { userId, roles: actorRoles },
              ...settledAssignees.map((assigneeId) => ({ userId: assigneeId })),
            ],
            'legacy-approve',
            { instanceId: id },
          )
          // The legacy envelope is unchanged in SHAPE. `status` is now whatever the settlement
          // reached — `approved`/`rejected` when this decision was terminal, and `pending` when the
          // instance legitimately advanced to a further node instead of ending here.
          return res.json({
            ok: true,
            data: {
              id,
              status: settled.status,
              version: settled.version,
              prevVersion: instance.version,
            },
          })
        }
        // The ROUND half of the attribution, resolved by the door's OWN resolver
        // (`ApprovalProductService.currentNodeEntryEpoch`) rather than a second copy of its
        // `DISTINCT entry_epoch` query.
        //
        // REACHABILITY, CORRECTED by the settlement-parity branch above (it used to read "called
        // ONLY for a seat-gated instance"): every seat-gated instance now RETURNS above, so control
        // reaches this line only on a NON-seat-gated legacy platform row. `seat.nodeKey` is `null`
        // for those by construction (`resolveLegacyDecisionSeat` returns attribution only for a
        // seat-gated instance), so the resolver is not called at all here and its "no active
        // assignments" fail-closed branch (`APPROVAL_NODE_ENTRY_EPOCH_EMPTY`) stays unreachable —
        // the same conclusion as before, reached for the opposite reason. What survives below is
        // the STRIP half of `sanitizeLegacyDecisionMetadata`: a client-supplied `nodeKey` /
        // `nodeEntryEpoch` is still dropped from a row no server-side seat can vouch for.
        //
        // KNOWN GAP, recorded rather than assumed away: this route does NOT dispatch through
        // `handleApprovalsError`, so a `ServiceError` thrown here does not keep its code. The outer
        // catch flattens anything that is not a schema error to `500 APPROVAL_APPROVE_FAILED` /
        // `APPROVAL_REJECT_FAILED`, which means the resolver's structural
        // `APPROVAL_NODE_ENTRY_EPOCH_MIXED` (a single round spanning epochs) reaches the client as a
        // generic 500. That is still FAIL-CLOSED — the inner catch rolls the transaction back before
        // rethrowing, so a refused call leaves zero rows exactly like the 403 above — but the code
        // IDENTITY is lost, and a later reader must not assume these routes surface it.
        const nodeEntryEpoch = seat.nodeKey !== null
          ? await productService.currentNodeEntryEpoch(client, id, seat.nodeKey)
          : null
        const attributedMetadata = sanitizeLegacyDecisionMetadata(metadata, id, {
          nodeKey: seat.nodeKey,
          nodeEntryEpoch,
        })

        const newVersion = instance.version + 1

        await client.query(
          `UPDATE approval_instances
           SET status = 'approved', version = $1, updated_at = now()
           WHERE id = $2`,
          [newVersion, id],
        )

        await insertApprovalRecordWithNotice(client, id,
          `INSERT INTO approval_records
           (instance_id, action, actor_id, actor_name, comment, from_status, to_status, from_version, to_version, metadata, ip_address, user_agent)
           VALUES ($1, 'approve', $2, $3, $4, $5, 'approved', $6, $7, $8, $9, $10)`,
          [
            id,
            userId,
            userName,
            comment || null,
            instance.status,
            instance.version,
            newVersion,
            JSON.stringify(attributedMetadata),
            req.ip || null,
            req.get('user-agent') || null,
          ],
        )

        await client.query('COMMIT')

        logger.info(`Approval ${id} approved by ${userId}`)
        const activeDirectAssignees = await listDirectApprovalAssigneeIds(id)
        await publishApprovalCountsForUsers(
          options,
          [
            { userId, roles: await resolveApprovalActorRoles(req) },
            ...activeDirectAssignees.map((assigneeId) => ({ userId: assigneeId })),
          ],
          'legacy-approve',
          { instanceId: id },
        )
        res.json({
          ok: true,
          data: {
            id,
            status: 'approved',
            version: newVersion,
            prevVersion: instance.version,
          },
        })
      } catch (innerError) {
        await cleanup.rollbackAfterError()
        throw innerError
      } finally {
        cleanup.release()
      }
    } catch (error) {
      // Lock §14.3 outlet #7 — this catch does NOT call `handleApprovalsError` (unlike almost
      // every other route in this file), so `rejectIfCancelRound`'s `ServiceError` subclass would
      // otherwise fall through to the generic 500 below. Must run before `isDatabaseSchemaError`,
      // which has a message-substring fallback (`utils/database-errors.ts:23-36`).
      if (error instanceof CancelRoundOutletForbiddenError) {
        return handleApprovalsError(res, error, 'APPROVAL_APPROVE_FAILED', 'Failed to approve request')
      }
      if (isDatabaseSchemaError(error) && allowDegradation) {
        if (!approvalsDegraded) {
          logger.warn('Approvals service degraded - tables not found')
          approvalsDegraded = true
        }
        return res.json({ success: true, id: req.params.id, degraded: true })
      }
      logger.error('Failed to approve request', error instanceof Error ? error : undefined)
      res.status(500).json(
        approvalErrorResponse('APPROVAL_APPROVE_FAILED', 'Failed to approve request'),
      )
    }
  })

  // Legacy endpoint: local platform approvals only.
  r.post('/api/approvals/:id/reject', authenticate, rbacGuard('approvals', 'act'), async (req: Request, res: Response) => {
    try {
      if (!pool) {
        return res.status(503).json(
          approvalErrorResponse('APPROVALS_DATABASE_UNAVAILABLE', 'Database not available'),
        )
      }

      const { id } = req.params
      const requestedVersion = normalizeApprovalVersion(req.body?.version)
      const comment = normalizeApprovalText(req.body?.comment)
      const reason = normalizeApprovalText(req.body?.reason) ?? comment
      const metadata =
        req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : {}
      const userId = resolveApprovalActorId(req)

      if (!userId) {
        return res.status(401).json(
          approvalErrorResponse('APPROVAL_USER_REQUIRED', 'User ID not found in token'),
        )
      }
      const userName = resolveApprovalActorName(req, userId)

      if (requestedVersion === null) {
        return res.status(400).json({
          ok: false,
          error: {
            code: 'APPROVAL_VERSION_REQUIRED',
            message: 'Approval version is required',
          },
        })
      }

      if (!reason) {
        return res.status(400).json(
          approvalErrorResponse('APPROVAL_REJECTION_REASON_REQUIRED', 'Rejection reason is required'),
        )
      }

      // Resolved BEFORE the transaction opens so the role read never runs on a second connection
      // while this one holds the instance row lock; a failed read lands in the outer catch (500).
      const actorRoles = await resolveApprovalActorRoles(req)
      const client = await pool.connect()
      const cleanup = pgClientCleanup(client)
      try {
        await client.query('BEGIN')

        const instanceResult = await client.query<ApprovalInstance>(
          `SELECT * FROM approval_instances
           WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform'
           FOR UPDATE`,
          [id],
        )

        if (instanceResult.rows.length === 0) {
          await cleanup.rollback()
          return res.status(404).json(
            approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
          )
        }

        const instance = instanceResult.rows[0]
        if (!(await canAccessBoundHandoffOrg(client, instance, userId, true))) {
          await cleanup.rollback()
          return res.status(404).json(approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'))
        }
        if (instance.version !== requestedVersion) {
          await cleanup.rollback()
          return res.status(409).json(approvalVersionConflictResponse(instance.version))
        }

        if (instance.status !== 'pending') {
          await cleanup.rollback()
          return res.status(400).json(
            approvalErrorResponse(
              'APPROVAL_STATUS_INVALID',
              `Cannot reject: current status is ${instance.status}`,
            ),
          )
        }

        // P17/P22: attendance instances fail closed before legacy terminal DML.
        // ORDER IS LOAD-BEARING: this stays AHEAD of the seat gate below, so a seatless caller on
        // an attendance-sourced instance keeps receiving the attendance refusal it receives today.
        // Reversing the two would change the error identity on a path that is already refused.
        // Disclosure: no attendance-sourced instance is in this suite's fixtures, so this ordering
        // claim has no automated leg here — it is asserted, not test-covered, by this candidate.
        try {
          await assertAttendanceCentralMutationFailClosed(client, instance)
        } catch (error) {
          await cleanup.rollbackAfterError()
          const fields = attendanceCentralApprovalErrorToServiceFields(error)
          if (fields) {
            return res.status(fields.statusCode).json(
              approvalErrorResponse(fields.code, fields.message),
            )
          }
          throw error
        }

        // SEAT / ROUND / STATUS — the decision door's own predicate, BEFORE any DML in this
        // transaction (the two statements above it are SELECT-only), so a refusal leaves zero rows
        // rather than a rolled-back write. See `resolveLegacyDecisionSeat`.
        const seat = await resolveLegacyDecisionSeat(client, instance, userId, actorRoles)
        if (!seat.allowed) {
          await cleanup.rollback()
          // EXISTING code, reused verbatim from `ApprovalProductService.dispatchAction`'s gate
          // (403 `APPROVAL_ASSIGNMENT_REQUIRED`) — no new error code is minted here. The envelope
          // is this route's own `{ ok: false, error }` shape, unchanged, and the message is
          // values-free (no seat list, no node key, no actor id).
          return res.status(403).json(
            approvalErrorResponse(
              'APPROVAL_ASSIGNMENT_REQUIRED',
              'Approval assignment not found for actor',
            ),
          )
        }
        // ORDER (F4 (i), owner-named 2026-09-25): the seat gate above runs FIRST, this cancel-round
        // outlet guard SECOND. A caller with no seat on a cancel-round instance is therefore refused
        // with the same values-free 403 as on any other instance and learns nothing about the
        // instance's kind; a seated caller still meets the 409 outlet guard before any DML.
        // Lock §14.3 outlet #7′ — same reachability as #7 above (no `isTemplateRuntimeInstance`
        // check, no action check, locks any `platform` pending instance by id). A cancel-round
        // reject must go through `dispatchAction` because `approval_rounds.outcome` is only
        // written there (判据 III) — letting this endpoint reject directly would leave the
        // instance `rejected` with the round still `pending`, a permanent placeholder that blocks
        // re-issuing a cancel round for the same document (§5 I3 "terminal releases the slot").
        rejectIfCancelRound(instance, 'legacy POST /:id/reject')
        // ORDER, continued (F4 (i)): the cancel-round outlet guard above also runs BEFORE the shared
        // settlement dispatch below — `dispatchAction` admits `approve`/`reject` on a cancel-round
        // instance (they are in its allowed set), so a seated legacy caller must be refused HERE,
        // not handed to the settlement path.

        // ── H-5 SETTLEMENT PARITY ─────────────────────────────────────────────────────────────
        // `seat.seatGated` is TRUE for exactly the instances the `/actions` door dispatches to
        // `ApprovalProductService.dispatchAction` (`decisionDoorIsSeatGated` and
        // `isTemplateRuntimeInstance` are the same population: a non-`plm:` id, `source_system`
        // `'platform'`, and a `published_definition_id`). The same predicate that decides WHO may
        // decide therefore also decides WHICH settlement applies — one definition, not a second,
        // narrower copy.
        //
        // THE LOCK IS RELEASED FIRST, and this is the slice's one real cost — stated as a clause,
        // not as a footnote:
        //
        //   `dispatchAction` re-locks this same row `FOR UPDATE` on a SECOND pool connection, so
        //   holding ours across the call is a DETERMINISTIC SELF-DEADLOCK, not a race. We
        //   therefore hand the connection back before calling it, which means the row is
        //   UNLOCKED for a window between the checks above and the settlement's own transaction,
        //   and every precondition this route evaluated above (version, status, attendance, seat)
        //   was evaluated on a snapshot that another decision may already have replaced.
        //
        // What closes the window, per precondition:
        //   * version — RE-CHECKED inside the settlement transaction, under the settlement's own
        //     lock, via the `expectedVersion` rider passed below. A concurrent decision that lands
        //     first makes this call a 409 (same code, same envelope as the pre-check above), not a
        //     second settlement applied to a state this caller never read.
        //   * status / seat / round — re-derived by `dispatchAction` from the row it locks itself
        //     (`status !== 'pending'`, active-assignment admission), so an instance that has since
        //     ended, or a seat that has since been retired, refuses there.
        //   * attendance fail-closed — re-run by `guardAttendanceCentralMutationOrThrow` at the
        //     top of the settlement transaction.
        //
        // What is NOT closed, recorded rather than assumed away: the ORDER in which two
        // simultaneous callers are admitted is the order PostgreSQL grants the row lock, so which
        // of them gets the 200 and which gets the 409 is not determined by who called first.
        if (seat.seatGated) {
          await cleanup.rollback()
          cleanup.release()
          let settled: { status: string; version: number }
          try {
            settled = await settleLegacyDecisionThroughSharedPath(
              productService,
              id,
              'reject',
              comment ?? reason,
              {
                userId,
                userName,
                ...approvalSessionOrg(req),
                roles: actorRoles,
                ip: req.ip || null,
                userAgent: req.get('user-agent') || null,
              },
              // `reason` is this door's OWN persisted column, and this door 400s without it
              // (`APPROVAL_REJECTION_REASON_REQUIRED` above). It is carried into the settlement's
              // audit insert, in the settlement's own transaction — the same two values the
              // inline DML below has always written: `comment` = the caller's comment (falling
              // back to the reason text when they sent only a reason), `reason` = the reason.
              { expectedVersion: requestedVersion, reason },
            )
          } catch (settlementError) {
            if (settlementError instanceof ServiceError) {
              return res
                .status(settlementError.statusCode)
                .json(legacyDecisionErrorResponse(settlementError, instance.version))
            }
            throw settlementError
          }
          logger.info(`Approval ${id} rejected by ${userId} through the shared settlement path`)
          const settledAssignees = await listDirectApprovalAssigneeIds(id)
          await publishApprovalCountsForUsers(
            options,
            [
              { userId, roles: actorRoles },
              ...settledAssignees.map((assigneeId) => ({ userId: assigneeId })),
            ],
            'legacy-reject',
            { instanceId: id },
          )
          // The legacy envelope is unchanged in SHAPE. `status` is now whatever the settlement
          // reached — `approved`/`rejected` when this decision was terminal, and `pending` when the
          // instance legitimately advanced to a further node instead of ending here.
          return res.json({
            ok: true,
            data: {
              id,
              status: settled.status,
              version: settled.version,
              prevVersion: instance.version,
            },
          })
        }
        // The ROUND half of the attribution, resolved by the door's OWN resolver
        // (`ApprovalProductService.currentNodeEntryEpoch`) rather than a second copy of its
        // `DISTINCT entry_epoch` query.
        //
        // REACHABILITY, CORRECTED by the settlement-parity branch above (it used to read "called
        // ONLY for a seat-gated instance"): every seat-gated instance now RETURNS above, so control
        // reaches this line only on a NON-seat-gated legacy platform row. `seat.nodeKey` is `null`
        // for those by construction (`resolveLegacyDecisionSeat` returns attribution only for a
        // seat-gated instance), so the resolver is not called at all here and its "no active
        // assignments" fail-closed branch (`APPROVAL_NODE_ENTRY_EPOCH_EMPTY`) stays unreachable —
        // the same conclusion as before, reached for the opposite reason. What survives below is
        // the STRIP half of `sanitizeLegacyDecisionMetadata`: a client-supplied `nodeKey` /
        // `nodeEntryEpoch` is still dropped from a row no server-side seat can vouch for.
        //
        // KNOWN GAP, recorded rather than assumed away: this route does NOT dispatch through
        // `handleApprovalsError`, so a `ServiceError` thrown here does not keep its code. The outer
        // catch flattens anything that is not a schema error to `500 APPROVAL_APPROVE_FAILED` /
        // `APPROVAL_REJECT_FAILED`, which means the resolver's structural
        // `APPROVAL_NODE_ENTRY_EPOCH_MIXED` (a single round spanning epochs) reaches the client as a
        // generic 500. That is still FAIL-CLOSED — the inner catch rolls the transaction back before
        // rethrowing, so a refused call leaves zero rows exactly like the 403 above — but the code
        // IDENTITY is lost, and a later reader must not assume these routes surface it.
        const nodeEntryEpoch = seat.nodeKey !== null
          ? await productService.currentNodeEntryEpoch(client, id, seat.nodeKey)
          : null
        const attributedMetadata = sanitizeLegacyDecisionMetadata(metadata, id, {
          nodeKey: seat.nodeKey,
          nodeEntryEpoch,
        })

        const newVersion = instance.version + 1

        await client.query(
          `UPDATE approval_instances
           SET status = 'rejected', version = $1, updated_at = now()
           WHERE id = $2`,
          [newVersion, id],
        )

        await insertApprovalRecordWithNotice(client, id,
          `INSERT INTO approval_records
           (instance_id, action, actor_id, actor_name, reason, comment, from_status, to_status, from_version, to_version, metadata, ip_address, user_agent)
           VALUES ($1, 'reject', $2, $3, $4, $5, $6, 'rejected', $7, $8, $9, $10, $11)`,
          [
            id,
            userId,
            userName,
            reason,
            comment || null,
            instance.status,
            instance.version,
            newVersion,
            JSON.stringify(attributedMetadata),
            req.ip || null,
            req.get('user-agent') || null,
          ],
        )

        await client.query('COMMIT')

        logger.info(`Approval ${id} rejected by ${userId}: ${reason}`)
        const activeDirectAssignees = await listDirectApprovalAssigneeIds(id)
        await publishApprovalCountsForUsers(
          options,
          [
            { userId, roles: await resolveApprovalActorRoles(req) },
            ...activeDirectAssignees.map((assigneeId) => ({ userId: assigneeId })),
          ],
          'legacy-reject',
          { instanceId: id },
        )
        res.json({
          ok: true,
          data: {
            id,
            status: 'rejected',
            version: newVersion,
            prevVersion: instance.version,
          },
        })
      } catch (innerError) {
        await cleanup.rollbackAfterError()
        throw innerError
      } finally {
        cleanup.release()
      }
    } catch (error) {
      // Lock §14.3 outlet #7′ — same rationale as the `/approve` catch above: this catch does not
      // call `handleApprovalsError`, so the cancel-round guard's `ServiceError` subclass needs an
      // explicit passthrough here, ahead of the message-substring `isDatabaseSchemaError` fallback.
      if (error instanceof CancelRoundOutletForbiddenError) {
        return handleApprovalsError(res, error, 'APPROVAL_REJECT_FAILED', 'Failed to reject request')
      }
      if (isDatabaseSchemaError(error) && allowDegradation) {
        if (!approvalsDegraded) {
          logger.warn('Approvals service degraded - tables not found')
          approvalsDegraded = true
        }
        return res.json({ success: true, id: req.params.id, degraded: true })
      }
      logger.error('Failed to reject request', error instanceof Error ? error : undefined)
      res.status(500).json(
        approvalErrorResponse('APPROVAL_REJECT_FAILED', 'Failed to reject request'),
      )
    }
  })

  r.get('/api/approvals/:id', authenticate, rbacGuard('approvals', 'read'), async (req: Request, res: Response) => {
    try {
      // Lock-10 (S1) OD-S1-1/OD-S1-12/OD-S1-18 — per-instance admission, AFTER rbacGuard
      // (`approvals:read` gates the resource-shape 403; this gates the INSTANCE, and denies with
      // the SAME values-free 404 as "not found" — no existence oracle, OD-S1-11). `plm:` ids are
      // NEVER routed through the predicate (OD-S1-18(a)): platform posture only.
      // P3-1 (S1 requal): this check runs BEFORE `bridgeService.getApproval(...)` builds the full
      // DTO (assignments, runtime graph, field-access map, node operations, a
      // `approval_template_versions` query, `projectRecordLinkFormSnapshotForViewer`) — running it
      // after left a non-participant's probe of another tenant's EXISTING instance id executing
      // that whole pipeline, so any non-`ServiceError` throw in it surfaced as `500` instead of the
      // intended `404`, an existence oracle (500 vs 404) plus a timing oracle (query-count
      // difference) over another tenant's data. A nonexistent id still short-circuits to the same
      // values-free 404 it always did — S1 now denies it one step earlier, with no query at all.
      if (!isPlmApprovalId(req.params.id)) {
        const viewerId = resolveApprovalActorId(req)
        const readable = viewerId && pool ? await canReadApprovalInstance(pool, viewerId, req.params.id) : false
        if (!readable) {
          return res.status(404).json(
            approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
          )
        }
      }

      const bridgeService = getBridgeService(options)
      // FWB-0 Layer 2 P1-1: pass viewer identity so record-link fields are projected/redacted
      // server-side (raw stored record ids never leave the API for unauthorized viewers).
      // Lock-5 §2.3 / A-2 (gate finding P2-1): roles ride along so a ROLE-typed seat gets the same
      // `nodeOperations` scoping the choke enforces on it. `resolveApprovalActorRoles` is the same
      // helper the dispatch/act routes already use, so the two doors read one notion of "actor".
      const approval = await bridgeService.getApproval(
        req.params.id,
        resolveApprovalActorId(req),
        await resolveApprovalActorRoles(req),
        approvalSessionOrg(req),
      )
      if (!approval) {
        return res.status(404).json(
          approvalErrorResponse('APPROVAL_NOT_FOUND', 'Approval instance not found'),
        )
      }

      if (approval.workflowKey === ATTENDANCE_APPROVAL_WORKFLOW_KEY && pool) {
        const requestIds = await loadAttendanceApprovalRequestIds(pool, [approval])
        return res.json({ ...approval, attendanceRequestId: requestIds.get(approval.id) ?? null })
      }
      res.json(approval)
    } catch (error) {
      handleApprovalsError(
        res,
        error,
        'APPROVAL_FETCH_FAILED',
        'Failed to get approval',
        () => res.status(404).json({
          ...approvalErrorResponse('APPROVAL_NOT_FOUND', 'Not found'),
          degraded: true,
        }),
      )
    }
  })

  return r
}
