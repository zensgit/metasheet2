import { isAssignmentResultsStorageId } from './assignment-results-identity-protection'
/**
 * Shared sheet capability resolution — used by both REST routes and Yjs bridge.
 *
 * Extracted from univer-meta.ts to avoid duplicating permission logic.
 */

import { listUserPermissions, isAdmin } from '../rbac/service'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import {
  approvalProjectionBaseCondition,
  restrictApprovalProjectionCapabilitiesPerRow,
  approvalProjectionParticipantPredicateSql,
} from './approval-projection-constants'
import { isAttendanceMirrorFencedWithoutSession, restrictAttendanceMirrorCapabilities } from './attendance-mirror-access'
import { loadElearningProjectionSheetOrgMap } from './elearning-projection-access'
import {
  deriveElearningProjectionSheetId,
  hasElearningProjectionAdminAuthority,
  restrictElearningProjectionCapabilities,
} from './elearning-projection-constants'
import { deriveCanManageFields } from './manage-schema-permission'
import {
  restrictStockPreparationOverviewCapabilities,
} from './stock-preparation-overview-contract'
import { loadStockPreparationSheetStamps, restrictGridExportCapabilities } from './sheet-grid-export-closure'
import { applyStockPreparationProjectSheetSchemaClamp } from './stock-preparation-project-sheet-schema-clamp'
import { deriveCanSubmitApproval } from './submit-approval-permission'

// ── Permission code sets ────────────────────────────────────────────

export const SHEET_READ_PERMISSION_CODES = new Set([
  'spreadsheet:read', 'spreadsheet:write', 'spreadsheet:write-own', 'spreadsheet:admin',
  'spreadsheets:read', 'spreadsheets:write', 'spreadsheets:write-own', 'spreadsheets:admin',
  'multitable:read', 'multitable:write', 'multitable:write-own', 'multitable:admin',
])

export const SHEET_WRITE_PERMISSION_CODES = new Set([
  'spreadsheet:write', 'spreadsheet:admin',
  'spreadsheets:write', 'spreadsheets:admin',
  'multitable:write', 'multitable:admin',
])

export const SHEET_OWN_WRITE_PERMISSION_CODES = new Set([
  'spreadsheet:write-own', 'spreadsheets:write-own', 'multitable:write-own',
])

export const SHEET_ADMIN_PERMISSION_CODES = new Set([
  'spreadsheet:admin', 'spreadsheets:admin', 'multitable:admin',
])

// ── Types ───────────────────────────────────────────────────────────

export type MultitableCapabilities = {
  canRead: boolean
  canCreateRecord: boolean
  canEditRecord: boolean
  canDeleteRecord: boolean
  canManageFields: boolean
  canManageSheetAccess: boolean
  canManageViews: boolean
  canComment: boolean
  canManageAutomation: boolean
  canExport: boolean
  // Sheet-level "send notification" capability (B1-S1 button send_notification gate).
  // Full sheet write/admin only — NOT write-own (notify is member fan-out, not record-scoped).
  canSendNotification: boolean
  // Record-level "submit for approval" capability (multitable x approval phase 2). Its OWN permission
  // code (`multitable:submit-approval`) — NOT implied by `multitable:write`: starting an approval is a
  // cross-product action, and the approval product independently re-checks `approvals:write` on its own
  // side (ApprovalProductService.createApproval), so this is the MULTITABLE-side door only.
  canSubmitApproval: boolean
}

export type SheetPermissionScope = {
  hasAssignments: boolean
  canRead: boolean
  canWrite: boolean
  canWriteOwn: boolean
  canAdmin: boolean
}

export type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

function isUndefinedTableError(err: unknown, tableName: string): boolean {
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : null
  const message = typeof (err as any)?.message === 'string' ? (err as any).message : ''
  if (code === '42P01') return message.includes(tableName)
  return message.includes(`relation "${tableName}" does not exist`)
}

// ── Functions ───────────────────────────────────────────────────────

export function hasPermission(permissions: string[], code: string): boolean {
  if (permissions.includes(code)) return true
  const [resource] = code.split(':')
  return permissions.includes(`${resource}:*`) || permissions.includes('*:*')
}

export function deriveCapabilities(permissions: string[], isAdminRole: boolean): MultitableCapabilities {
  const canRead = isAdminRole || hasPermission(permissions, 'multitable:read') || hasPermission(permissions, 'multitable:write')
  const canWrite = isAdminRole || hasPermission(permissions, 'multitable:write')
  // Kept byte-for-byte in policy with multitable/access.ts's derivation (this file is that file's
  // Yjs-bridge / OAPI-token clone): schema management needs `multitable:manage-schema`, not
  // `multitable:write`. Both call the SAME helper so the two clones cannot drift apart.
  const canManageFields = deriveCanManageFields(permissions, isAdminRole, hasPermission)
  const canManageSheetAccess = isAdminRole || hasPermission(permissions, 'multitable:share')
  const canComment = isAdminRole || hasPermission(permissions, 'comments:write') || hasPermission(permissions, 'comments:read')
  const canManageAutomation =
    isAdminRole ||
    hasPermission(permissions, 'workflow:all') ||
    hasPermission(permissions, 'workflow:write') ||
    hasPermission(permissions, 'workflow:create') ||
    hasPermission(permissions, 'workflow:execute')
  // Record-level submit-for-approval: its OWN code, never implied by write/automation. Shared helper so
  // this file and its access.ts clone cannot drift apart.
  const canSubmitApproval = deriveCanSubmitApproval(permissions, isAdminRole, hasPermission)

  return {
    canRead,
    canCreateRecord: canWrite,
    canEditRecord: canWrite,
    canDeleteRecord: canWrite,
    canManageFields,
    canManageSheetAccess,
    canManageViews: canWrite,
    canComment,
    canManageAutomation,
    canExport: canRead,
    canSendNotification: canWrite,
    canSubmitApproval,
  }
}

export function summarizeSheetPermissionCodes(codes: string[]): SheetPermissionScope {
  return {
    hasAssignments: codes.length > 0,
    canRead: codes.some((code) => SHEET_READ_PERMISSION_CODES.has(code)),
    canWrite: codes.some((code) => SHEET_WRITE_PERMISSION_CODES.has(code)),
    canWriteOwn: codes.some((code) => SHEET_OWN_WRITE_PERMISSION_CODES.has(code)),
    canAdmin: codes.some((code) => SHEET_ADMIN_PERMISSION_CODES.has(code)),
  }
}

function applyContextSheetReadGrant(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilities {
  if (isAdminRole || !scope?.hasAssignments) return capabilities
  if (scope.canRead) return { ...capabilities, canRead: true, canExport: true }
  return capabilities
}

function applyContextSheetRecordWriteGrant(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilities {
  const scoped = applyContextSheetReadGrant(capabilities, scope, isAdminRole)
  if (isAdminRole || !scope?.hasAssignments) return scoped
  const canWriteAnyRecord = scope.canRead && (scope.canWrite || scope.canWriteOwn)
  if (!canWriteAnyRecord) return scoped
  return {
    ...scoped,
    canCreateRecord: true,
    canEditRecord: true,
    canDeleteRecord: true,
  }
}

export function applyContextSheetSchemaWriteGrant(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilities {
  const scoped = applyContextSheetRecordWriteGrant(capabilities, scope, isAdminRole)
  if (isAdminRole || !scope?.hasAssignments) return scoped
  const canManageSchema = scope.canRead && scope.canWrite
  if (!canManageSchema) return scoped
  return {
    ...scoped,
    canManageFields: true,
    canManageViews: true,
    // Sheet-scoped FULL write (scope.canRead && scope.canWrite — NOT write-own) also grants
    // the sheet-level notify capability, so a user with a sheet full-write grant but no global
    // multitable:write can still send_notification (parity with canEditRecord/canManageViews).
    canSendNotification: true,
    ...(scope.canAdmin ? { canManageSheetAccess: true } : {}),
  }
}

export async function loadSheetPermissionScopeMap(
  query: QueryFn,
  sheetIds: string[],
  userId: string,
): Promise<Map<string, SheetPermissionScope>> {
  if (!userId || sheetIds.length === 0) return new Map()
  try {
    const result = await query(
      `SELECT sp.sheet_id, sp.perm_code, sp.subject_type
       FROM spreadsheet_permissions sp
       WHERE sp.sheet_id = ANY($2::text[])
         AND (
           (sp.subject_type = 'user' AND sp.subject_id = $1)
           OR (
             sp.subject_type = 'member-group'
             AND EXISTS (
               SELECT 1
               FROM platform_member_group_members pgm
               WHERE pgm.user_id = $1
                 AND pgm.group_id::text = sp.subject_id
             )
           )
           OR (
             sp.subject_type = 'role'
             AND EXISTS (
               SELECT 1
               FROM user_roles ur
               WHERE ur.user_id = $1
                 AND ur.role_id = sp.subject_id
             )
           )
         )`,
      [userId, sheetIds],
    )
    const grouped = new Map<string, { direct: string[]; memberGroup: string[]; role: string[] }>()
    for (const row of result.rows as Array<{ sheet_id: string; perm_code: string; subject_type?: string }>) {
      const sheetId = typeof row.sheet_id === 'string' ? row.sheet_id : ''
      const code = typeof row.perm_code === 'string' ? row.perm_code.trim() : ''
      if (!sheetId || !code) continue
      const current = grouped.get(sheetId) ?? { direct: [], memberGroup: [], role: [] }
      if (row.subject_type === 'user') current.direct.push(code)
      else if (row.subject_type === 'member-group') current.memberGroup.push(code)
      else current.role.push(code)
      grouped.set(sheetId, current)
    }
    return new Map(
      Array.from(grouped.entries()).map(([sheetId, codes]) => [
        sheetId,
        summarizeSheetPermissionCodes(
          codes.direct.length > 0 ? codes.direct
            : codes.memberGroup.length > 0 ? codes.memberGroup
              : codes.role,
        ),
      ]),
    )
  } catch (err) {
    if (
      isUndefinedTableError(err, 'spreadsheet_permissions')
      || isUndefinedTableError(err, 'user_roles')
      || isUndefinedTableError(err, 'platform_member_group_members')
    ) {
      return new Map()
    }
    throw err
  }
}

/**
 * Resolve full sheet capabilities for a userId without Express req.
 * This is the same logic as resolveSheetCapabilities in univer-meta.ts
 * but decoupled from the HTTP layer.
 */
export async function resolveSheetCapabilitiesForUser(
  query: QueryFn,
  sheetId: string,
  userId: string,
  authenticatedTenantId?: string,
  acting?: Pick<OrgBoundAccess, 'actingOrgId'>,
): Promise<{
  capabilities: MultitableCapabilities
  sheetScope?: SheetPermissionScope
  isAdminRole: boolean
  permissions: string[]
  /** 备料分批拉取第一期 step 3: present (true) only on a sheet stamped closed for generic grid export. */
  gridExportClosed?: true
  /** Option B (owner 2026-10-29, R-66 ②): present (true) only on a registered project sheet for a non-admin (R-66 ③: a
   *  `stock-prep:admin` holder there keeps the resolved canManageViews; canManageFields is false for every non-admin). */
  stockPrepProjectSheetSchemaClamped?: true
}> {
  const scope = { authenticatedTenantId, actingOrgId: acting?.actingOrgId }
  if (isAssignmentResultsStorageId(sheetId) || (isMultiOrgStrict() && !(await isSheetInsideFence(query, sheetId, scope)))) {
    return { capabilities: deriveCapabilities([], false), isAdminRole: false, permissions: [] }
  }
  const isAdminRole = await isAdmin(userId)
  const permissions = await listUserPermissions(userId)
  const baseCapabilities = deriveCapabilities(permissions, isAdminRole)
  const scopeMap = await loadSheetPermissionScopeMap(query, [sheetId], userId)
  const sheetScope = scopeMap.get(sheetId)
  let capabilities = applyContextSheetSchemaWriteGrant(baseCapabilities, sheetScope, isAdminRole)
  // A: this resolver ALSO fronts the collab sheet-room auth + Yjs record auth + api-token capability paths
  // (index.ts / routes/api-tokens.ts), NOT just REST. An approval projection base is admin-only, so a
  // non-admin with global multitable:read must be denied here too (same guard + query shape as the REST chokes).
  if (!isAdminRole) {
    const inProjectionBase = approvalProjectionBaseCondition('base_id', '$2')
    const proj = await query(
      `SELECT id FROM meta_sheets WHERE id = ANY($1::text[]) AND ${inProjectionBase.sql}`,
      [[sheetId], inProjectionBase.value],
    )
    if ((proj.rows as Array<{ id: string }>).length > 0) {
      // T36-1 (Plan A): participants keep the read plane here too (this choke serves the Yjs
      // bridge + OAPI tokens — read parity with the REST choke, W1-2 G-4). Fail-closed: any
      // participant-lookup error → full fence.
      // Project-key fix: `sheetId` is already a bound single-sheet parameter here ($1); the SAME
      // shared predicate `permission-service.ts` uses for the carve-out + deny arms derives the
      // writer's namespaced key from it — this was previously a SECOND hand-rolled copy that
      // compared against the bare (never-written) column name.
      let isParticipant = false
      // Gate condition P3-1: guard an empty/blank actor id BEFORE the predicate, matching the three
      // sibling consumers (`permission-service.ts` carve-out and both deny arms). The shared
      // predicate COALESCEs a missing key to '', and the writer stores `approverId: ''` on a pending
      // row, so without this guard an empty actor id would MATCH such a row. Inert today (base
      // capabilities for '' are all-false and the per-row restriction only downgrades), added so all
      // four consumers agree rather than relying on a downstream all-false to absorb it.
      try {
        if (!userId || userId.trim() === '') throw new Error('blank actor id')
        const participant = await query(
          `SELECT 1 FROM meta_records
            WHERE sheet_id = $1
              AND ${approvalProjectionParticipantPredicateSql('data', '$1', '$2')}
            LIMIT 1`,
          [sheetId, userId],
        )
        isParticipant = participant.rows.length > 0
      } catch {
        isParticipant = false
      }
      capabilities = restrictApprovalProjectionCapabilitiesPerRow(capabilities, true, false, isParticipant)
    }
  }
  const elearningProjectionOrgBySheet = await loadElearningProjectionSheetOrgMap(query, [sheetId])
  if (elearningProjectionOrgBySheet.has(sheetId)) {
    const orgId = elearningProjectionOrgBySheet.get(sheetId) ?? null
    const projectionIdentityValid = Boolean(
      orgId && sheetId === deriveElearningProjectionSheetId(orgId),
    )
    // Context-less callers (collab/Yjs/API-token helpers) cannot substitute
    // user_orgs membership for the authenticated session tenant.
    const tenantId = typeof authenticatedTenantId === 'string'
      ? authenticatedTenantId.trim()
      : ''
    const authorized = Boolean(
      projectionIdentityValid
      && (
        isAdminRole
        || (
          tenantId === orgId
          && hasElearningProjectionAdminAuthority(permissions, false)
        )
      ),
    )
    capabilities = restrictElearningProjectionCapabilities(
      capabilities,
      true,
      authorized,
    )
  }
  // S3 (ADR adr-stock-prep-project-sheets-20261008 §5, Q5): the same overview clamp as the REST resolver
  // (permission-service.ts resolveSheetCapabilitiesForAccess). This resolver fronts the Yjs record-write
  // flush, the collab rooms, API-token capability checks and the FWB rule-save gates, so without it a
  // person could still WRITE the overview through the collab channel. Every person, admins included.
  // 备料分批拉取第一期 step 3 (review round 1, fix 2): both host stamps in ONE statement.
  const stamps = await loadStockPreparationSheetStamps(query, [sheetId])
  if (stamps.overviewSheetIds.has(sheetId)) {
    capabilities = restrictStockPreparationOverviewCapabilities(capabilities, true)
  }
  // Option B (owner 2026-10-29, R-66 ②): the project-sheet structure clamp, the same as the REST resolver's. This
  // resolver fronts the Yjs field-schema flush and the API-token capability checks, so without it a non-admin
  // could still change a project sheet's fields through those channels. Platform admins keep both bits; R-66 ③ keeps
  // the resolved view bit for a `stock-prep:admin` holder (`permissions` above, plus a role check on a project sheet).
  const projectSheetClamp = await applyStockPreparationProjectSheetSchemaClamp(query, sheetId, capabilities, isAdminRole, { userId, permissions })
  capabilities = projectSheetClamp.capabilities
  // 备料分批拉取第一期 step 3: the grid-export closure clamp, the same as the REST resolver's. This resolver
  // fronts the collab rooms and API-token capability checks, so it must not report an export the REST resolver
  // refuses. Every person, admins included; only `canExport` changes.
  const gridExportClosed = stamps.gridExportClosedSheetIds.has(sheetId)
  if (gridExportClosed) {
    capabilities = restrictGridExportCapabilities(capabilities, true)
  }
  // AOI-13 mirror fence, the form for a resolver WITHOUT a session (multitable/attendance-mirror-access.ts). The
  // fence compares the session organization with the mirror's organization, and this resolver has no session: its
  // callers (collab and comment rooms, mention pushes, Yjs, outbound-destination management, the rule-save gates)
  // hold a user id only. So, while the enforcement switch is on, a sheet the registry attributes to the mirror
  // plugin answers "no authority" here for EVERYONE — the owning organization's own members and platform
  // administrators included. The optional tenant argument above is deliberately NOT consulted: honouring it would
  // turn a caller-supplied string into the session. The answer also carries no admin flag and no permission code,
  // so a caller that short-circuits on either still refuses. Last in the function; switch off, or a client-id
  // sheet: no statement.
  if (await isAttendanceMirrorFencedWithoutSession(query, sheetId)) {
    return { capabilities: restrictAttendanceMirrorCapabilities(capabilities), isAdminRole: false, permissions: [] }
  }
  return {
    capabilities,
    ...(gridExportClosed ? { gridExportClosed: true as const } : {}),
    ...(projectSheetClamp.clamped ? { stockPrepProjectSheetSchemaClamped: true as const } : {}),
    ...(sheetScope ? { sheetScope } : {}),
    isAdminRole,
    permissions,
  }
}

// ── Record-level own-write enforcement ──────────────────────────────

export type AccessInfo = {
  userId: string
  permissions: string[]
  isAdminRole: boolean
}

/**
 * Whether the sheet scope requires per-record own-write enforcement.
 * True when user has write-own but NOT full write on the sheet.
 */
export function requiresOwnWriteRowPolicy(
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): boolean {
  return !isAdminRole && !!scope?.hasAssignments && scope.canWriteOwn && !scope.canWrite
}

/**
 * Check if a user can edit/delete a specific record, considering own-write policy.
 * This is the same logic as ensureRecordWriteAllowed in univer-meta.ts.
 */
export function ensureRecordWriteAllowed(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  access: AccessInfo,
  createdBy: string | null | undefined,
  action: 'edit' | 'delete',
): boolean {
  if (!requiresOwnWriteRowPolicy(scope, access.isAdminRole)) {
    // No own-write restriction: just check capability
    return action === 'edit' ? capabilities.canEditRecord : capabilities.canDeleteRecord
  }

  // Own-write policy: must be the record creator
  const isCreator = !!createdBy && !!access.userId && createdBy === access.userId
  const capabilityCheck = action === 'edit' ? capabilities.canEditRecord : capabilities.canDeleteRecord
  return capabilityCheck && isCreator
}

/**
 * Check if a user can write to a specific record (for /yjs subscribe gate).
 * Needs the record's created_by to evaluate own-write policy.
 */
export function canWriteRecord(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
  userId: string,
  recordCreatedBy: string | null | undefined,
): boolean {
  if (!requiresOwnWriteRowPolicy(scope, isAdminRole)) {
    return capabilities.canEditRecord
  }
  return capabilities.canEditRecord && !!recordCreatedBy && recordCreatedBy === userId
}
