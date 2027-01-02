import { isAssignmentResultsStorageId } from './assignment-results-identity-protection'
/**
 * Multitable permission-service (M4).
 *
 * Consolidates permission resolution, scope loading, and row-action derivation
 * that used to live inline in `packages/core-backend/src/routes/univer-meta.ts`.
 *
 * Complements (does not replace):
 *   - `./access.ts` — token/session-level request access resolution and base
 *     capability derivation.
 *   - `./sheet-capabilities.ts` — user-id keyed sheet capability resolution
 *     used by the Yjs bridge and API-token route.
 *   - `./permission-derivation.ts` — pure field/view/record permission
 *     derivation from capabilities + scope maps.
 *
 * This module provides the Express-request / route-specific seam:
 * - sheet permission enumeration (entries, candidates, DingTalk enrichment)
 * - view / field / record scope loaders
 * - capability origin derivation
 * - scope-aware capability compositions (including the stricter
 *   `applySheetPermissionScope` used by list / read projections)
 * - row-action helpers (`deriveDefaultRowActions`, `deriveRecordRowActions`,
 *   `buildRowActionOverrides`, `ensureRecordWriteAllowed`)
 * - request-keyed resolvers: `resolveSheetCapabilities`,
 *   `resolveSheetReadableCapabilities`, `resolveReadableSheetIds`,
 *   `filterReadableSheetRowsForAccess`
 */

import type { Request } from 'express'
import { visibleUserPredicate } from '../admin/user-visibility'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { orgGroupCondition, orgPeopleCondition } from '../org/org-directory-search'
import { orgRoleCondition } from '../org/role-home-org'
import { actingForSheet, isBaseInsideFence, isSheetInsideFence, sheetsInsideFence, type OrgBoundAccess } from '../org/object-org'

import {
  deriveCapabilities,
  deriveRowActions,
  hasPermission,
  normalizePermissionCodes,
  resolveRequestAccess,
  type MultitableCapabilities,
  type MultitableRowActions,
  type ResolvedRequestAccess,
} from './access'
import {
  canConfigureSharedView,
  deriveRecordPermissions,
  type FieldPermissionScope,
  type RecordPermissionScope,
  type ViewPermissionScope,
} from './permission-derivation'
import { filterPermissionCodesByNamespaceAdmission } from '../rbac/namespace-admission'
import { loadSheetLiveness, type SheetLiveness } from './sheet-liveness'
import {
  isAttendanceMirrorReadable,
  loadAttendanceMirrorVerdicts,
  restrictAttendanceMirrorCapabilities,
} from './attendance-mirror-access'
import {
  approvalProjectionBaseCondition,
  restrictApprovalProjectionCapabilitiesPerRow,
  isApprovalProjectionBase,
  isApprovalProjectionBaseIdCandidate,
  approvalProjectionParticipantPredicateSql,
} from './approval-projection-constants'
import {
  canAccessElearningProjectionBase,
  canAccessElearningProjectionSheet,
  loadElearningProjectionBaseOrg,
  loadElearningProjectionSheetOrgMap,
} from './elearning-projection-access'
import { isElearningProjectionBaseIdCandidate, restrictElearningProjectionCapabilities } from './elearning-projection-constants'
import {
  restrictStockPreparationOverviewCapabilities,
} from './stock-preparation-overview-contract'
import { loadStockPreparationSheetStamps, restrictGridExportCapabilities } from './sheet-grid-export-closure'
import { applyStockPreparationProjectSheetSchemaClamp } from './stock-preparation-project-sheet-schema-clamp'
import { isUndefinedColumnError, isUndefinedTableError } from '../utils/database-errors'
import {
  parseConditionalRules,
  parseConditionalRulesCached,
  evaluateRecordDenied,
  type FieldMeta as RuleFieldMeta,
} from './permission-rule-evaluator'

export { deriveRowActions, type MultitableRowActions } from './access'

export type QueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

// ── Permission-code constants (sheet scope) ─────────────────────────────────

export const SHEET_READ_PERMISSION_CODES = new Set([
  'spreadsheet:read',
  'spreadsheet:write',
  'spreadsheet:write-own',
  'spreadsheet:admin',
  'spreadsheets:read',
  'spreadsheets:write',
  'spreadsheets:write-own',
  'spreadsheets:admin',
  'multitable:read',
  'multitable:write',
  'multitable:write-own',
  'multitable:admin',
])

export const SHEET_WRITE_PERMISSION_CODES = new Set([
  'spreadsheet:write',
  'spreadsheet:admin',
  'spreadsheets:write',
  'spreadsheets:admin',
  'multitable:write',
  'multitable:admin',
])

export const SHEET_OWN_WRITE_PERMISSION_CODES = new Set([
  'spreadsheet:write-own',
  'spreadsheets:write-own',
  'multitable:write-own',
])

export const SHEET_ADMIN_PERMISSION_CODES = new Set([
  'spreadsheet:admin',
  'spreadsheets:admin',
  'multitable:admin',
])

export const MANAGED_SHEET_PERMISSION_CODES = [
  'spreadsheet:read',
  'spreadsheet:write',
  'spreadsheet:write-own',
  'spreadsheet:admin',
  'spreadsheets:read',
  'spreadsheets:write',
  'spreadsheets:write-own',
  'spreadsheets:admin',
  'multitable:read',
  'multitable:write',
  'multitable:write-own',
  'multitable:admin',
]

// ── Permission-code constants (BASE scope — ②a 2a.1 primitive) ──────────────
//
// Base-level governance codes, a DISTINCT scope from the sheet-level codes above (kept in their own
// Sets — folding them into SHEET_READ_* would be semantically wrong). They name the kernel-internal
// authority to read / administer a whole multitable base. This is the THIN scaffold ②b will build on
// (an opt-in cross-base READ path); central RBAC / auth are untouched. `multitable:base:admin` implies
// read. The §2a.2 wall does NOT consult these (it compares two base_id strings only).
export const BASE_READ_PERMISSION_CODES = new Set([
  'multitable:base:read',
  'multitable:base:admin',
  // a multitable admin implicitly governs every base
  'multitable:admin',
])

export const BASE_ADMIN_PERMISSION_CODES = new Set([
  'multitable:base:admin',
  'multitable:admin',
])

// ②b automation slice — base-level WRITE authority. Phase C3 (2026-06-14) realizes the finer
// `multitable:base:write` tier the earlier slice deferred. The write code-set is now a DISTINCT
// Set that is a strict superset of `BASE_ADMIN_PERMISSION_CODES`: `base:write` grants
// write-not-admin, while `base:admin` / `multitable:admin` continue to IMPLY write. The split is
// MONOTONE + ADDITIVE — no existing code-holder loses or gains authority; the only change is that a
// new, lower-privilege write door opens. `BASE_ADMIN_PERMISSION_CODES` is no longer aliased, so a
// future admin-only gate that consults it will correctly reject a write-only holder. Like the read
// codes, the §2a.2 wall does NOT consult these (it compares two base_id strings only).
export const BASE_WRITE_PERMISSION_CODES = new Set([
  'multitable:base:write',
  ...BASE_ADMIN_PERMISSION_CODES,
])

// ── Types ───────────────────────────────────────────────────────────────────

export type MultitableSheetPermissionSubjectType = 'user' | 'role' | 'member-group'
export type MultitableSheetAccessLevel = 'read' | 'write' | 'write-own' | 'admin'

export const CANONICAL_SHEET_PERMISSION_CODE_BY_ACCESS_LEVEL: Record<
  MultitableSheetAccessLevel,
  string
> = {
  read: 'spreadsheet:read',
  write: 'spreadsheet:write',
  'write-own': 'spreadsheet:write-own',
  admin: 'spreadsheet:admin',
}

export type SheetPermissionScope = {
  hasAssignments: boolean
  canRead: boolean
  canWrite: boolean
  canWriteOwn: boolean
  canAdmin: boolean
}

export type MultitableSheetPermissionEntry = {
  subjectType: MultitableSheetPermissionSubjectType
  subjectId: string
  accessLevel: MultitableSheetAccessLevel
  permissions: string[]
  label: string
  subtitle: string | null
  isActive: boolean
}

export type MultitableSheetPermissionCandidate = {
  subjectType: MultitableSheetPermissionSubjectType
  subjectId: string
  label: string
  subtitle: string | null
  isActive: boolean
  accessLevel: MultitableSheetAccessLevel | null
  dingtalkBound?: boolean | null
  dingtalkGrantEnabled?: boolean | null
  dingtalkPersonDeliveryAvailable?: boolean | null
}

export type MultitableCapabilityOrigin = {
  source: 'admin' | 'global-rbac' | 'sheet-grant' | 'sheet-scope'
  hasSheetAssignments: boolean
}

export const PUBLIC_FORM_CAPABILITIES: MultitableCapabilities = {
  canRead: true,
  canCreateRecord: true,
  canEditRecord: false,
  canDeleteRecord: false,
  canManageFields: false,
  canManageSheetAccess: false,
  canManageViews: false,
  canComment: false,
  canManageAutomation: false,
  canExport: false,
  // Anonymous public-form submitter must NEVER be able to send notifications.
  canSendNotification: false,
  // ... nor start an approval instance in someone else's name (no identity, no approvals:write).
  canSubmitApproval: false,
}

// ── Internal helpers ────────────────────────────────────────────────────────

// 缺表/缺列守卫统一到 utils/database-errors。有 code 时判据不变(42P01/42703 + message 提到
// 该标识符),差别只在两处放宽:标识符比对会先去掉引号/空白(认 `column "g"."name"` 这种形态),
// 以及无 code 的散文兜底同时认中文译文(「关系 x 不存在」/「字段 x 不存在」)。

export function isSheetPermissionSubjectType(
  value: unknown,
): value is MultitableSheetPermissionSubjectType {
  return value === 'user' || value === 'role' || value === 'member-group'
}

async function loadCandidateUserEligibilityMap(
  query: QueryFn,
  userIds: string[],
): Promise<Map<string, boolean>> {
  const uniqueUserIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)))
  const eligibility = new Map<string, boolean>(uniqueUserIds.map((id) => [id, false]))
  if (uniqueUserIds.length === 0) return eligibility

  try {
    const permissionResult = await query(
      `SELECT user_id, permission_code
       FROM (
         SELECT up.user_id, up.permission_code
         FROM user_permissions up
         WHERE up.user_id = ANY($1::text[])
         UNION ALL
         SELECT ur.user_id, rp.permission_code
         FROM user_roles ur
         JOIN role_permissions rp ON rp.role_id = ur.role_id
         WHERE ur.user_id = ANY($1::text[])
       ) permissions`,
      [uniqueUserIds],
    )
    for (const row of permissionResult.rows as Array<{ user_id?: string | null; permission_code?: string | null }>) {
      const userId = typeof row.user_id === 'string' ? row.user_id : ''
      if (!userId) continue
      const permissions = normalizePermissionCodes([row.permission_code ?? ''])
      if (hasPermission(permissions, 'multitable:read') || hasPermission(permissions, 'multitable:write')) {
        eligibility.set(userId, true)
      }
    }
  } catch (err) {
    if (
      !isUndefinedTableError(err, 'user_permissions')
      && !isUndefinedTableError(err, 'user_roles')
      && !isUndefinedTableError(err, 'role_permissions')
    ) {
      throw err
    }
  }

  try {
    const adminResult = await query(
      `SELECT user_id
       FROM user_roles
       WHERE user_id = ANY($1::text[])
         AND role_id = $2`,
      [uniqueUserIds, 'admin'],
    )
    for (const row of adminResult.rows as Array<{ user_id?: string | null }>) {
      const userId = typeof row.user_id === 'string' ? row.user_id : ''
      if (userId) eligibility.set(userId, true)
    }
  } catch (err) {
    if (!isUndefinedTableError(err, 'user_roles')) throw err
  }

  const legacyResult = await query(
    `SELECT id, permissions
     FROM users
     WHERE id = ANY($1::text[])`,
    [uniqueUserIds],
  )
  for (const row of legacyResult.rows as Array<{ id?: string | null; permissions?: unknown }>) {
    const userId = typeof row.id === 'string' ? row.id : ''
    if (!userId) continue
    const legacyPermissions = Array.isArray(row.permissions) ? normalizePermissionCodes(row.permissions) : []
    if (hasPermission(legacyPermissions, 'multitable:read') || hasPermission(legacyPermissions, 'multitable:write')) {
      eligibility.set(userId, true)
    }
  }

  return eligibility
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

export function deriveSheetAccessLevel(codes: string[]): MultitableSheetAccessLevel | null {
  const normalized = normalizePermissionCodes(codes)
  if (normalized.some((code) => SHEET_ADMIN_PERMISSION_CODES.has(code))) return 'admin'
  if (normalized.some((code) => SHEET_WRITE_PERMISSION_CODES.has(code))) return 'write'
  if (normalized.some((code) => SHEET_OWN_WRITE_PERMISSION_CODES.has(code))) return 'write-own'
  if (normalized.some((code) => SHEET_READ_PERMISSION_CODES.has(code))) return 'read'
  return null
}

// ── Sheet permission enumeration ────────────────────────────────────────────

export async function listSheetPermissionEntries(
  query: QueryFn,
  sheetId: string,
): Promise<MultitableSheetPermissionEntry[]> {
  const result = await query(
    `SELECT
        sp.subject_type,
        sp.subject_id,
        ARRAY_AGG(sp.perm_code ORDER BY sp.perm_code) AS permission_codes,
        u.name AS user_name,
        u.email AS user_email,
        u.is_active AS user_is_active,
        r.name AS role_name,
        g.name AS group_name,
        g.description AS group_description
     FROM spreadsheet_permissions sp
     LEFT JOIN users u
       ON sp.subject_type = 'user'
      AND u.id = sp.subject_id
     LEFT JOIN roles r
       ON sp.subject_type = 'role'
      AND r.id = sp.subject_id
     LEFT JOIN platform_member_groups g
       ON sp.subject_type = 'member-group'
      AND g.id::text = sp.subject_id
     WHERE sp.sheet_id = $1
     GROUP BY sp.subject_type, sp.subject_id, u.name, u.email, u.is_active, r.name, g.name, g.description
     ORDER BY
       CASE
         WHEN sp.subject_type = 'user' THEN 0
         WHEN sp.subject_type = 'member-group' THEN 1
         ELSE 2
       END,
       CASE WHEN sp.subject_type = 'user' AND COALESCE(u.is_active, true) THEN 0 WHEN sp.subject_type = 'user' THEN 1 ELSE 0 END,
       COALESCE(NULLIF(u.name, ''), NULLIF(u.email, ''), NULLIF(g.name, ''), NULLIF(r.name, ''), sp.subject_id) ASC`,
    [sheetId],
  )

  return (result.rows as Array<{
    subject_type: string
    subject_id: string
    permission_codes?: string[]
    user_name?: string | null
    user_email?: string | null
    user_is_active?: boolean | null
    role_name?: string | null
    group_name?: string | null
    group_description?: string | null
  }>)
    .map((row) => {
      const subjectType = isSheetPermissionSubjectType(row.subject_type) ? row.subject_type : 'user'
      const subjectId = String(row.subject_id)
      const permissions = normalizePermissionCodes(row.permission_codes)
      const accessLevel = deriveSheetAccessLevel(permissions)
      if (!accessLevel) return null
      const userName = typeof row.user_name === 'string' ? row.user_name.trim() : ''
      const userEmail = typeof row.user_email === 'string' ? row.user_email.trim() : ''
      const roleName = typeof row.role_name === 'string' ? row.role_name.trim() : ''
      const groupName = typeof row.group_name === 'string' ? row.group_name.trim() : ''
      const groupDescription = typeof row.group_description === 'string' ? row.group_description.trim() : ''
      return {
        subjectType,
        subjectId,
        accessLevel,
        permissions,
        label:
          subjectType === 'user'
            ? (userName || userEmail || subjectId)
            : subjectType === 'member-group'
              ? (groupName || subjectId)
              : (roleName || subjectId),
        subtitle:
          subjectType === 'user'
            ? (userEmail || (userName && userName !== subjectId ? subjectId : null))
            : subjectType === 'member-group'
              ? (groupDescription || (groupName && groupName !== subjectId ? subjectId : 'Member group'))
              : (roleName && roleName !== subjectId ? subjectId : 'Role'),
        isActive: subjectType === 'user' ? row.user_is_active !== false : true,
      } satisfies MultitableSheetPermissionEntry
    })
    .filter((entry): entry is MultitableSheetPermissionEntry => !!entry)
}

/**
 * 客户反馈 2026-10-21 (b) — the candidate roster is read in pages and the eligibility filter (active
 * multitable read/write or admin) is applied to EACH page, so ineligible matches can no longer use up the
 * caller's window. Before this, `LIMIT limit` ran in SQL and eligibility ran afterwards in JS: a term whose
 * first `limit` matches were all ineligible (e.g. many similarly-named accounts without a multitable role)
 * answered "no match" even though an eligible user matched further down. The ELIGIBLE SET is unchanged —
 * this only stops it being truncated early. Bounded: at most CANDIDATE_SCAN_MAX_ROWS rows are scanned
 * (or `limit`, when a caller asks for more — loadSheetMemberUserIdSet's 10000 is still one page, as before),
 * and the result never exceeds `limit` (the route-level ceilings in univer-meta.ts are untouched).
 */
const CANDIDATE_SCAN_PAGE_SIZE = 200
const CANDIDATE_SCAN_MAX_ROWS = 1000

export async function listSheetPermissionCandidates(
  query: QueryFn,
  sheetId: string,
  params: { q?: string; limit: number },
  access: OrgBoundAccess = {},
): Promise<MultitableSheetPermissionCandidate[]> {
  const limit = Math.max(0, Math.floor(params.limit))
  const pageSize = Math.max(limit, CANDIDATE_SCAN_PAGE_SIZE)
  const scanCeiling = Math.max(limit, CANDIDATE_SCAN_MAX_ROWS)
  const eligible: MultitableSheetPermissionCandidate[] = []
  let offset = 0
  while (eligible.length < limit && offset < scanCeiling) {
    const page = await readSheetPermissionCandidatePage(query, sheetId, params.q, pageSize, offset, access)
    eligible.push(...page.eligible)
    offset += page.rowCount
    if (page.rowCount < pageSize) break
  }
  return eligible.slice(0, limit)
}

async function readSheetPermissionCandidatePage(
  query: QueryFn,
  sheetId: string,
  rawQ: string | undefined,
  pageSize: number,
  offset: number,
  access: OrgBoundAccess,
): Promise<{ eligible: MultitableSheetPermissionCandidate[]; rowCount: number }> {
  const q = rawQ?.trim() ?? ''
  const term = q ? `%${q}%` : '%'
  const params: unknown[] = [sheetId, q, term, pageSize, offset]
  const users = orgPeopleCondition(access, 'u.id', params)
  const members = orgPeopleCondition(access, 'gm.user_id', params)
  const groups = orgGroupCondition(access, 'g.org_id', params)
  const roles = orgRoleCondition(access, 'r.id', params)
  const result = await query(
    `WITH user_candidates AS (
        SELECT
          'user'::text AS subject_type,
          u.id AS subject_id,
          u.name AS user_name,
          u.email AS user_email,
          u.username AS user_username,
          u.is_active AS user_is_active,
          NULL::text AS role_name,
          NULL::text AS group_name,
          NULL::text AS group_description,
          NULL::integer AS member_count,
          COALESCE(
            ARRAY_AGG(sp.perm_code ORDER BY sp.perm_code) FILTER (WHERE sp.perm_code IS NOT NULL),
            ARRAY[]::text[]
          ) AS permission_codes
        FROM users u
        LEFT JOIN spreadsheet_permissions sp
          ON sp.sheet_id = $1
         AND sp.subject_type = 'user'
         AND sp.subject_id = u.id
        WHERE ${visibleUserPredicate('u')}${users}
          AND ($2 = '' OR u.id ILIKE $3 OR u.email ILIKE $3 OR COALESCE(u.name, '') ILIKE $3 OR COALESCE(u.username, '') ILIKE $3)
        GROUP BY u.id, u.name, u.email, u.username, u.is_active
      ),
      member_group_candidates AS (
        SELECT
          'member-group'::text AS subject_type,
          g.id::text AS subject_id,
          NULL::text AS user_name,
          NULL::text AS user_email,
          NULL::text AS user_username,
          true AS user_is_active,
          NULL::text AS role_name,
          g.name AS group_name,
          g.description AS group_description,
          COUNT(${members ? 'DISTINCT ' : ''}gm.user_id)::integer AS member_count,
          COALESCE(
            ARRAY_AGG(sp.perm_code ORDER BY sp.perm_code) FILTER (WHERE sp.perm_code IS NOT NULL),
            ARRAY[]::text[]
          ) AS permission_codes
        FROM platform_member_groups g
        LEFT JOIN platform_member_group_members gm
          ON gm.group_id = g.id${members}
        LEFT JOIN spreadsheet_permissions sp
          ON sp.sheet_id = $1
         AND sp.subject_type = 'member-group'
         AND sp.subject_id = g.id::text
        WHERE ($2 = '' OR g.id::text ILIKE $3 OR COALESCE(g.name, '') ILIKE $3 OR COALESCE(g.description, '') ILIKE $3)${groups}
        GROUP BY g.id, g.name, g.description
      ),
      role_candidates AS (
        SELECT
          'role'::text AS subject_type,
          r.id AS subject_id,
          NULL::text AS user_name,
          NULL::text AS user_email,
          NULL::text AS user_username,
          true AS user_is_active,
          r.name AS role_name,
          NULL::text AS group_name,
          NULL::text AS group_description,
          NULL::integer AS member_count,
          COALESCE(
            ARRAY_AGG(sp.perm_code ORDER BY sp.perm_code) FILTER (WHERE sp.perm_code IS NOT NULL),
            ARRAY[]::text[]
          ) AS permission_codes
        FROM roles r
        LEFT JOIN spreadsheet_permissions sp
          ON sp.sheet_id = $1
         AND sp.subject_type = 'role'
         AND sp.subject_id = r.id
        WHERE ($2 = '' OR r.id ILIKE $3 OR COALESCE(r.name, '') ILIKE $3)${roles}
        GROUP BY r.id, r.name
      )
      SELECT *
      FROM (
        SELECT * FROM user_candidates
        UNION ALL
        SELECT * FROM member_group_candidates
        UNION ALL
        SELECT * FROM role_candidates
      ) candidates
      ORDER BY
        CASE
          WHEN subject_type = 'user' THEN 0
          WHEN subject_type = 'member-group' THEN 1
          ELSE 2
        END,
        CASE WHEN user_is_active THEN 0 ELSE 1 END,
        COALESCE(NULLIF(user_name, ''), NULLIF(user_email, ''), NULLIF(user_username, ''), NULLIF(group_name, ''), NULLIF(role_name, ''), subject_id) ASC,
        subject_id ASC
      LIMIT $4 OFFSET $5`,
    params,
  )

  const rowCount = result.rows.length
  const candidates = (result.rows as Array<{
    subject_type: string
    subject_id: string
    user_name?: string | null
    user_email?: string | null
    user_username?: string | null
    user_is_active?: boolean | null
    role_name?: string | null
    group_name?: string | null
    group_description?: string | null
    member_count?: number | null
    permission_codes?: string[]
  }>)
    .map((row) => {
      const subjectType = isSheetPermissionSubjectType(row.subject_type) ? row.subject_type : 'user'
      const subjectId = String(row.subject_id)
      const name = typeof row.user_name === 'string' ? row.user_name.trim() : ''
      const email = typeof row.user_email === 'string' ? row.user_email.trim() : ''
      const username = typeof row.user_username === 'string' ? row.user_username.trim() : ''
      const roleName = typeof row.role_name === 'string' ? row.role_name.trim() : ''
      const groupName = typeof row.group_name === 'string' ? row.group_name.trim() : ''
      const groupDescription = typeof row.group_description === 'string' ? row.group_description.trim() : ''
      const memberCount = typeof row.member_count === 'number' ? row.member_count : null
      return {
        subjectType,
        subjectId,
        // (b) a user with no display name but a login name is labelled by the login name (the admin user
        // list does the same), not by the opaque id; email still wins when present, as before.
        label:
          subjectType === 'user'
            ? (name || email || username || subjectId)
            : subjectType === 'member-group'
              ? (groupName || subjectId)
              : (roleName || subjectId),
        subtitle:
          subjectType === 'user'
            ? (email || ((name || username) && (name || username) !== subjectId ? subjectId : null))
            : subjectType === 'member-group'
              ? (groupDescription || (memberCount != null ? `${memberCount} member${memberCount === 1 ? '' : 's'}` : 'Member group'))
              : (roleName && roleName !== subjectId ? subjectId : 'Role'),
        isActive: subjectType === 'user' ? row.user_is_active !== false : true,
        accessLevel: deriveSheetAccessLevel(normalizePermissionCodes(row.permission_codes)),
      } satisfies MultitableSheetPermissionCandidate
    })

  const roleIds = Array.from(new Set(
    candidates
      .filter((candidate) => candidate.subjectType === 'role' && candidate.subjectId !== 'admin')
      .map((candidate) => candidate.subjectId),
  ))
  const rolePermissionsById = new Map<string, string[]>()
  if (roleIds.length > 0) {
    const result = await query(
      'SELECT role_id, permission_code FROM role_permissions WHERE role_id = ANY($1::text[])',
      [roleIds],
    )
    for (const row of result.rows as Array<{ role_id?: string | null; permission_code?: string | null }>) {
      const roleId = typeof row.role_id === 'string' ? row.role_id : ''
      if (!roleId) continue
      const permissions = rolePermissionsById.get(roleId) ?? []
      if (typeof row.permission_code === 'string') permissions.push(row.permission_code)
      rolePermissionsById.set(roleId, permissions)
    }
  }
  const userEligibility = await loadCandidateUserEligibilityMap(
    query,
    candidates
      .filter((candidate) => candidate.subjectType === 'user')
      .map((candidate) => candidate.subjectId),
  )

  const eligibility = await Promise.all(
    candidates.map((candidate) => {
      if (candidate.subjectType === 'member-group') return true
      if (candidate.subjectType === 'role') {
        if (candidate.subjectId === 'admin') return true
        const permissions = normalizePermissionCodes(rolePermissionsById.get(candidate.subjectId) ?? [])
        return hasPermission(permissions, 'multitable:read') || hasPermission(permissions, 'multitable:write')
      }
      return userEligibility.get(candidate.subjectId) === true
    }),
  )

  return { eligible: candidates.filter((_candidate, index) => eligibility[index]), rowCount }
}

/**
 * Native person field (design 2026-06-16) member boundary.
 *
 * Returns the flat set of `userId`s that are valid members of `sheetId` — i.e. EXACTLY
 * the active users {@link listSheetPermissionCandidates} offers as selectable people
 * (the same eligibility filter: active + multitable read/write or admin). Reusing the
 * candidate resolver here is load-bearing: the person PICKER and the person write-time
 * VALIDATOR must accept/reject the identical set, or a user could pick someone the
 * validator rejects (advisor §4 — single resolver, no drift).
 *
 * Resolved ONCE per request batch by record writers (parallel to the link-target-exists
 * loop). The same boundary control is what the notify recipient dispatch reuses, so a
 * person cell and a notify recipient share one membership set.
 */
export async function loadSheetMemberUserIdSet(
  query: QueryFn,
  sheetId: string,
): Promise<Set<string>> {
  // Bounded but generous; person fields validate against the full eligible-member roster.
  const candidates = await listSheetPermissionCandidates(query, sheetId, { limit: 10000 }, await actingForSheet(query, sheetId))
  const members = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.subjectType !== 'user') continue
    if (!candidate.isActive) continue
    const id = candidate.subjectId.trim()
    if (id) members.add(id)
  }
  return members
}

export async function enrichFormShareCandidatesWithDingTalkStatus(
  query: QueryFn,
  candidates: MultitableSheetPermissionCandidate[],
): Promise<MultitableSheetPermissionCandidate[]> {
  const userIds = Array.from(new Set(
    candidates
      .filter((candidate) => candidate.subjectType === 'user')
      .map((candidate) => candidate.subjectId.trim())
      .filter((subjectId) => subjectId.length > 0),
  ))
  if (userIds.length === 0) {
    return candidates.map((candidate) => candidate.subjectType === 'member-group'
      ? {
        ...candidate,
        dingtalkBound: null,
        dingtalkGrantEnabled: null,
        dingtalkPersonDeliveryAvailable: null,
      }
      : candidate)
  }

  const [identityResult, deliveryResult, grantResult] = await Promise.all([
    query(
      `SELECT DISTINCT local_user_id
       FROM user_external_identities
       WHERE local_user_id = ANY($1::text[])
         AND provider = $2`,
      [userIds, 'dingtalk'],
    ),
    query(
      `SELECT DISTINCT l.local_user_id
       FROM directory_account_links l
       JOIN directory_accounts a ON a.id = l.directory_account_id
       WHERE l.local_user_id = ANY($1::text[])
         AND l.link_status = 'linked'
         AND a.provider = $2
         AND a.is_active = TRUE
         AND COALESCE(a.external_user_id, '') <> ''`,
      [userIds, 'dingtalk'],
    ),
    query(
      `SELECT local_user_id, BOOL_OR(enabled) AS enabled
       FROM user_external_auth_grants
       WHERE local_user_id = ANY($1::text[])
         AND provider = $2
       GROUP BY local_user_id`,
      [userIds, 'dingtalk'],
    ),
  ])

  const identityUserIds = new Set(
    (identityResult.rows as Array<{ local_user_id?: string | null }>)
      .map((row) => (typeof row.local_user_id === 'string' ? row.local_user_id.trim() : ''))
      .filter((localUserId) => localUserId.length > 0),
  )
  const deliveryUserIds = new Set(
    (deliveryResult.rows as Array<{ local_user_id?: string | null }>)
      .map((row) => (typeof row.local_user_id === 'string' ? row.local_user_id.trim() : ''))
      .filter((localUserId) => localUserId.length > 0),
  )
  const grantEnabledByUserId = new Map(
    (grantResult.rows as Array<{ local_user_id?: string | null; enabled?: boolean | null }>)
      .map((row) => [
        typeof row.local_user_id === 'string' ? row.local_user_id.trim() : '',
        row.enabled === true,
      ] as const)
      .filter(([localUserId]) => localUserId.length > 0),
  )

  return candidates.map((candidate) => {
    if (candidate.subjectType === 'member-group') {
      return {
        ...candidate,
        dingtalkBound: null,
        dingtalkGrantEnabled: null,
        dingtalkPersonDeliveryAvailable: null,
      }
    }
    if (candidate.subjectType !== 'user') return candidate
    const dingtalkPersonDeliveryAvailable = deliveryUserIds.has(candidate.subjectId)
    return {
      ...candidate,
      dingtalkBound: dingtalkPersonDeliveryAvailable || identityUserIds.has(candidate.subjectId),
      dingtalkGrantEnabled: grantEnabledByUserId.get(candidate.subjectId) === true,
      dingtalkPersonDeliveryAvailable,
    }
  })
}

// ── Scope map loaders ───────────────────────────────────────────────────────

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
    ) return new Map()
    throw err
  }
}

export async function loadViewPermissionScopeMap(
  query: QueryFn,
  viewIds: string[],
  userId: string,
): Promise<Map<string, ViewPermissionScope>> {
  if (!userId || viewIds.length === 0) return new Map()
  try {
    const result = await query(
      `WITH assigned_views AS (
         SELECT DISTINCT vp.view_id
         FROM meta_view_permissions vp
         WHERE vp.view_id = ANY($2::text[])
       ),
       effective_permissions AS (
         SELECT vp.view_id, vp.permission
         FROM meta_view_permissions vp
         WHERE vp.view_id = ANY($2::text[])
           AND (
             (vp.subject_type = 'user' AND vp.subject_id = $1)
             OR (
               vp.subject_type = 'member-group'
               AND EXISTS (
                 SELECT 1 FROM platform_member_group_members pgm
                 WHERE pgm.user_id = $1 AND pgm.group_id::text = vp.subject_id
               )
             )
             OR (
               vp.subject_type = 'role'
               AND EXISTS (
                 SELECT 1 FROM user_roles ur
                 WHERE ur.user_id = $1 AND ur.role_id = vp.subject_id
               )
             )
           )
       )
       SELECT av.view_id,
              COALESCE(
                array_agg(DISTINCT ep.permission) FILTER (WHERE ep.permission IS NOT NULL),
                ARRAY[]::text[]
              ) AS permissions
       FROM assigned_views av
       LEFT JOIN effective_permissions ep ON ep.view_id = av.view_id
       GROUP BY av.view_id`,
      [userId, viewIds],
    )
    return new Map(
      (result.rows as Array<{ view_id: string; permissions: string[] | null }>).flatMap((row) => {
        const viewId = typeof row.view_id === 'string' ? row.view_id : ''
        if (!viewId) return []
        const perms = Array.isArray(row.permissions)
          ? row.permissions.filter((p): p is string => typeof p === 'string').map((p) => p.trim()).filter(Boolean)
          : []
        return [[
          viewId,
          {
            hasAssignments: true,
            canRead: perms.includes('read') || perms.includes('write') || perms.includes('admin'),
            canWrite: perms.includes('write') || perms.includes('admin'),
            canAdmin: perms.includes('admin'),
          },
        ] as const]
      }),
    )
  } catch (err) {
    if (
      isUndefinedTableError(err, 'meta_view_permissions')
      || isUndefinedTableError(err, 'user_roles')
      || isUndefinedTableError(err, 'platform_member_group_members')
    ) return new Map()
    throw err
  }
}

/**
 * Server enforcement of `canConfigureSharedView` (permission-derivation.ts; owner decision 2026-12-24) for ONE
 * named view: every route that writes a view's shared configuration, deletes the view or edits its grants asks
 * this where it used to ask `capabilities.canManageViews` alone. Pass the capabilities already resolved for the
 * view's sheet. A plain read with the caller's `query`: no row lock, no new lock order. No statement at all for an
 * actor the sheet-level gate refuses, nor for the two administrators the rule always admits.
 */
export async function canConfigureSharedViewForAccess(
  query: QueryFn,
  viewId: string,
  access: Pick<ResolvedRequestAccess, 'userId' | 'isAdminRole'>,
  capabilities: Pick<MultitableCapabilities, 'canManageViews' | 'canManageSheetAccess'>,
): Promise<boolean> {
  if (!capabilities.canManageViews) return false
  if (access.isAdminRole || capabilities.canManageSheetAccess) return true
  if (!access.userId) {
    // No actor id, so no grant can match (the scope loader answers "no assignments" for it): fail closed on a
    // view that has grants.
    try {
      return (await query('SELECT 1 FROM meta_view_permissions WHERE view_id = $1 LIMIT 1', [viewId])).rows.length === 0
    } catch (err) {
      if (isUndefinedTableError(err, 'meta_view_permissions')) return true
      throw err
    }
  }
  const scope = (await loadViewPermissionScopeMap(query, [viewId], access.userId)).get(viewId)
  return canConfigureSharedView(capabilities, scope, access.isAdminRole)
}

export async function loadFieldPermissionScopeMap(
  query: QueryFn,
  sheetId: string | readonly string[],
  userId: string,
): Promise<Map<string, FieldPermissionScope>> {
  if (!userId || !sheetId || !sheetId.length) return new Map()
  // meta_fields.id is the global primary key. The batched read uses the very same
  // subject selection and most-restrictive merge as the single-sheet read.
  const sheetFilter = typeof sheetId === 'string' ? 'fp.sheet_id = $2' : 'fp.sheet_id = ANY($2::text[])'
  try {
    const result = await query(
      `SELECT fp.field_id, fp.visible, fp.read_only
       FROM field_permissions fp
       WHERE ${sheetFilter}
         AND (
           (fp.subject_type = 'user' AND fp.subject_id = $1)
           OR (
             fp.subject_type = 'member-group'
             AND EXISTS (
               SELECT 1 FROM platform_member_group_members pgm
               WHERE pgm.user_id = $1 AND pgm.group_id::text = fp.subject_id
             )
           )
           OR (
             fp.subject_type = 'role'
             AND EXISTS (
               SELECT 1 FROM user_roles ur
               WHERE ur.user_id = $1 AND ur.role_id = fp.subject_id
             )
           )
         )`,
      [userId, sheetId],
    )
    const scopes = new Map<string, FieldPermissionScope>()
    for (const row of result.rows as Array<{ field_id: string; visible: boolean; read_only: boolean }>) {
      const fieldId = typeof row.field_id === 'string' ? row.field_id : ''
      if (!fieldId) continue
      const existing = scopes.get(fieldId)
      if (existing) {
        existing.visible = existing.visible && row.visible !== false
        existing.readOnly = existing.readOnly || row.read_only === true
      } else {
        scopes.set(fieldId, {
          visible: row.visible !== false,
          readOnly: row.read_only === true,
        })
      }
    }
    return scopes
  } catch (err) {
    if (typeof sheetId !== 'string') throw err
    if (
      isUndefinedTableError(err, 'field_permissions')
      || isUndefinedTableError(err, 'user_roles')
      || isUndefinedTableError(err, 'platform_member_group_members')
    ) return new Map()
    throw err
  }
}

/** For sheets whose metadata was read in a single batch, with the projection bases among theirs (`loadApprovalProjectionBaseIds`). */
export function rowLevelReadDenyEnabledForSheet(row: { enabled?: boolean; base_id?: string } | undefined, projectionBases: ReadonlySet<string>): boolean {
  return row?.enabled === true || (row?.base_id !== undefined && projectionBases.has(row.base_id))
}

/**
 * #18 read-deny: the per-sheet opt-in flag. When true, a 'none' record_permission DENIES read on its
 * record. Default-off → the deny is inert and the read model stays grant-additive (#2787).
 * Only a table or column that is not there yet means "off"; every other failed read is thrown, so that
 * no caller answers as if the sheet had no restriction.
 */
export async function loadRowLevelReadDenyEnabled(query: QueryFn, sheetId: string): Promise<boolean> {
  if (!sheetId) return false
  try {
    // T36-1 (per-row visibility lock, Plan A): projection sheets are ALWAYS row-level-read-gated —
    // participants read only their own rows via loadDeniedRecordIds' projection branch. Folding the
    // switch into this single predicate activates the deny choke on EVERY read surface the W1-2
    // permission-matrix goldens already lock to it (5 records:read routes, export, history), with
    // the existing admin bypass at each call site untouched.
    const r = await query(
      'SELECT row_level_read_permissions_enabled AS enabled, base_id FROM meta_sheets WHERE id = $1',
      [sheetId],
    )
    const row = r.rows[0] as { enabled?: boolean; base_id?: string } | undefined
    if (isApprovalProjectionBaseIdCandidate(row?.base_id) && await isApprovalProjectionBase(query, row?.base_id)) return true
    return row?.enabled === true
  } catch (err) {
    if (
      isUndefinedTableError(err, 'meta_sheets')
      || isUndefinedColumnError(err, 'row_level_read_permissions_enabled')
    ) {
      return false
    }
    throw err
  }
}

/** The same function; the name is kept for its callers. */
export const loadRowLevelReadDenyEnabledStrict = loadRowLevelReadDenyEnabled

/**
 * T36-1 (Plan A): of the given sheet ids, the approval-projection sheets where `userId` is a
 * PARTICIPANT in ≥1 row (row's own requesterId/approverId — zero new storage). Fail-closed: any
 * error → empty set → the caller treats the actor as a non-participant (full fence).
 *
 * Project-key fix: the projection WRITER namespaces every column by the row's OWN sheet id
 * (`deriveProjectionFieldId` — `${sheetId}__${columnKey}`), so the match is derived IN SQL from
 * `r.sheet_id` (a JOIN spans every sheet in `sheetIds`, each potentially a different template
 * family) via the ONE shared `approvalProjectionParticipantPredicateSql` — never a bare
 * `'requesterId'`/`'approverId'` literal, which the writer never stores a row under.
 */
export async function loadApprovalProjectionParticipantSheetIds(
  query: QueryFn,
  sheetIds: string[],
  userId: string,
): Promise<Set<string>> {
  if (sheetIds.length === 0 || !userId) return new Set()
  try {
    const params: unknown[] = [sheetIds]
    const inProjectionBase = approvalProjectionBaseCondition('s.base_id', params)
    params.push(userId)
    const result = await query(
      `SELECT DISTINCT s.id
         FROM meta_sheets s
         JOIN meta_records r ON r.sheet_id = s.id
        WHERE s.id = ANY($1::text[])
          AND ${inProjectionBase}
          AND ${approvalProjectionParticipantPredicateSql('r.data', 'r.sheet_id', `$${params.length}`)}`,
      params,
    )
    return new Set((result.rows as Array<{ id: string }>).map((row) => row.id))
  } catch {
    return new Set()
  }
}

/**
 * T36-1 review P1: record-level read deny for the Yjs auth gate. Sheet-level `canRead` is not
 * enough once participants exist — a participant on ONE projection row must not subscribe to
 * OTHER rows' Y.Docs (the doc seeder loads the record's full `data`). Gates internally on
 * `loadRowLevelReadDenyEnabled` so generic flag-off sheets pay zero extra queries; callers pass
 * non-admin actors only (admins bypass at the call site, same convention as every deny consumer).
 * DENY-WINS: any unexpected error propagates (the adapter's auth check fails closed to no-access).
 */
export async function isRecordReadDeniedForUser(
  query: QueryFn,
  sheetId: string,
  recordId: string,
  userId: string,
): Promise<boolean> {
  if (!sheetId || !recordId) return true
  if (!(await loadRowLevelReadDenyEnabled(query, sheetId))) return false
  // Bound the deny evaluation to the single requested record (no full-sheet scan).
  return (await loadDeniedRecordIds(query, sheetId, userId, [recordId])).has(recordId)
}

/**
 * FWB-0 Layer 2 strict record-read deny for approval form submit. Flag lookup uses the strict
 * resolver (DB errors propagate). Callers that need a boolean readable check should catch and
 * treat any throw as "not readable" (no existence oracle).
 */
export async function isRecordReadDeniedForUserStrict(
  query: QueryFn,
  sheetId: string,
  recordId: string,
  userId: string,
): Promise<boolean> {
  if (!sheetId || !recordId) return true
  if (!(await loadRowLevelReadDenyEnabledStrict(query, sheetId))) return false
  // Bound the deny evaluation to the single requested record (no full-sheet scan).
  return (await loadDeniedRecordIds(query, sheetId, userId, [recordId])).has(recordId)
}

/**
 * T36-1 (Plan A): for a projection sheet, the record ids `userId` may NOT read — every row where
 * they are neither the requester nor the terminal decider. NULL/missing participant fields never
 * match the actor, so corrupt rows land in the denied set (fail-closed, lock §3). Returns empty
 * for non-projection sheets so the generic deny paths are untouched. On an unexpected query error
 * this THROWS (matching loadDeniedRecordIds' rethrow contract) — the whole read fails rather than
 * ever serving unfiltered projection rows (fail-closed, lock §3).
 */
export async function loadApprovalProjectionDeniedRecordIds(
  query: QueryFn,
  sheetId: string,
  userId: string,
  recordIds?: readonly string[],
): Promise<{ isProjection: boolean; denied: Set<string> }> {
  if (!sheetId) return { isProjection: false, denied: new Set() }
  const requested = Array.isArray(recordIds)
    ? Array.from(new Set(recordIds.map((id) => id.trim()).filter(Boolean)))
    : null
  if (requested && requested.length === 0) return { isProjection: false, denied: new Set() }
  const projectionIds = await loadApprovalProjectionSheetIds(query, [sheetId])
  if (!projectionIds.has(sheetId)) return { isProjection: false, denied: new Set() }
  // The COALESCE-to-'' fail-closed handling of a row with a MISSING/corrupt participant field
  // (three-valued-logic: `NOT (NULL OR NULL)` is NULL, which a bare WHERE would drop from the
  // denied set — fail-OPEN) now lives ONCE inside `approvalProjectionParticipantPredicateSql`,
  // not re-spelled here. An empty/absent actor id denies every row for the same reason ('' is
  // explicitly guarded out below before it could match a COALESCE'd '').
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : ''
  if (!normalizedUserId) {
    const all = requested
      ? await query('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])', [sheetId, requested])
      : await query('SELECT id FROM meta_records WHERE sheet_id = $1', [sheetId])
    return { isProjection: true, denied: new Set((all.rows as Array<{ id: string }>).map((row) => row.id)) }
  }
  // Project-key fix: `sheetId` is already a bound single-sheet parameter here ($1), so the shared
  // predicate derives the namespaced key from that placeholder directly (no per-row JOIN needed,
  // unlike the multi-sheet carve-out above) — same ONE definition, same fail-closed COALESCE.
  const result = requested
    ? await query(
      `SELECT id FROM meta_records
        WHERE sheet_id = $1
          AND id = ANY($3::text[])
          AND NOT ${approvalProjectionParticipantPredicateSql('data', '$1', '$2')}`,
      [sheetId, normalizedUserId, requested],
    )
    : await query(
      `SELECT id FROM meta_records
        WHERE sheet_id = $1
          AND NOT ${approvalProjectionParticipantPredicateSql('data', '$1', '$2')}`,
      [sheetId, normalizedUserId],
    )
  return { isProjection: true, denied: new Set((result.rows as Array<{ id: string }>).map((row) => row.id)) }
}

export async function loadRecordPermissionScopeMap(
  query: QueryFn,
  sheetId: string,
  recordIds: string[],
  userId: string,
): Promise<Map<string, RecordPermissionScope>> {
  if (!userId || !sheetId || recordIds.length === 0) return new Map()
  const scopes = new Map<string, RecordPermissionScope>()
  const rank = { read: 0, write: 1, admin: 2, none: 3 } as const
  // (a) grant scopes via the actor's subjects (user / member-group / role).
  try {
    const result = await query(
      `SELECT rp.record_id, rp.access_level
       FROM record_permissions rp
       WHERE rp.sheet_id = $2
         AND rp.record_id = ANY($3::text[])
         AND (
           (rp.subject_type = 'user' AND rp.subject_id = $1)
           OR (
             rp.subject_type = 'member-group'
             AND EXISTS (
               SELECT 1 FROM platform_member_group_members pgm
               WHERE pgm.user_id = $1 AND pgm.group_id::text = rp.subject_id
             )
           )
           OR (
             rp.subject_type = 'role'
             AND EXISTS (
               SELECT 1 FROM user_roles ur
               WHERE ur.user_id = $1 AND ur.role_id = rp.subject_id
             )
           )
         )`,
      [userId, sheetId, recordIds],
    )
    for (const row of result.rows as Array<{ record_id: string; access_level: string }>) {
      const recordId = typeof row.record_id === 'string' ? row.record_id : ''
      if (!recordId) continue
      const existing = scopes.get(recordId)
      const raw = row.access_level
      // #18 read-deny FOUNDATION: 'none' is now a valid level. Defensive narrow (DB-constrained anyway).
      const level: 'read' | 'write' | 'admin' | 'none' =
        raw === 'none' || raw === 'write' || raw === 'admin' ? raw : 'read'
      if (existing) {
        // DENY-WINS: a 'none' read-deny is the most restrictive and overrides grants via other subjects
        // (a deny cannot be bypassed by group/role membership). Otherwise max of read<write<admin.
        if (rank[level] > rank[existing.accessLevel]) {
          existing.accessLevel = level
        }
      } else {
        scopes.set(recordId, { recordId, accessLevel: level })
      }
    }
  } catch (err) {
    if (
      !isUndefinedTableError(err, 'record_permissions')
      && !isUndefinedTableError(err, 'user_roles')
      && !isUndefinedTableError(err, 'platform_member_group_members')
    ) throw err
    // else: grant tables absent (pre-feature) — no grant scopes, but rule-deny below still applies.
  }
  // (b) 2b conditional rule-deny: a record matched by a predicate rule gets a synthetic 'none' scope
  // (DENY-WINS), so the derive-based read paths (single GET / view / list) enforce predicate rules
  // exactly like an explicit 'none' grant. Actor-independent; admins bypass at the call site (same as #18).
  // FLAG-GATED (matching #18): a flag-off sheet does ZERO rule work — no rule query is issued, so callers
  // of the derive path on non-opted-in sheets are byte-identical to pre-2b (loadRowLevelReadDenyEnabled
  // returns false for an absent column, so that is inert, never a 500).
  if (await loadRowLevelReadDenyEnabled(query, sheetId)) {
    for (const rid of await loadRuleDeniedRecordIds(query, sheetId, recordIds)) {
      const existing = scopes.get(rid)
      if (existing) {
        if (rank.none > rank[existing.accessLevel]) existing.accessLevel = 'none'
      } else {
        scopes.set(rid, { recordId: rid, accessLevel: 'none' })
      }
    }
    // T36-1 (Plan A): on a projection sheet, non-participant rows get a synthetic 'none' scope
    // (DENY-WINS, same shape as rule-deny). Admins bypass at the call sites, unchanged.
    const projection = await loadApprovalProjectionDeniedRecordIds(query, sheetId, userId, recordIds)
    if (projection.isProjection) {
      const requested = new Set(recordIds)
      for (const rid of projection.denied) {
        if (!requested.has(rid)) continue
        const existing = scopes.get(rid)
        if (existing) {
          if (rank.none > rank[existing.accessLevel]) existing.accessLevel = 'none'
        } else {
          scopes.set(rid, { recordId: rid, accessLevel: 'none' })
        }
      }
    }
  }
  return scopes
}

/**
 * #18 read-deny: the set of record ids in `sheetId` the actor is DENIED read on — i.e. a `'none'`
 * record_permission via any of the actor's subjects (user/member-group/role). Deny-wins: a `'none'`
 * for the actor denies the record regardless of any grant via another subject. The shared exclusion
 * primitive for list/count read surfaces. Caller MUST first gate on `loadRowLevelReadDenyEnabled(sheetId)`
 * AND skip for admins (admins bypass record-level read, mirroring requireRecordReadable) — this returns
 * the raw denied set unconditionally.
 *
 * Optional `recordIds` bounds grant-deny SQL + conditional-rule evaluation + projection filtering to
 * the requested ids only. Approval record-link batch projection MUST pass the linked record set so a
 * one-item list page never scans an unrelated million-row sheet. Omit `recordIds` for full-sheet
 * list/export surfaces that need the complete deny set.
 * For a page spanning ordinary sheets, pass only the opted-in sheet IDs and
 * the page's record IDs. Record IDs are globally unique (meta_records PK).
 */
export async function loadDeniedRecordIds(
  query: QueryFn,
  sheetId: string | readonly string[],
  userId: string,
  recordIds?: readonly string[],
): Promise<Set<string>> {
  if (!userId || !sheetId) return new Set<string>()
  const requested = Array.isArray(recordIds)
    ? Array.from(new Set(
      recordIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean),
    ))
    : null
  if (requested && requested.length === 0) return new Set<string>()
  if (typeof sheetId !== 'string') {
    // A participant projection has its own single-sheet filter. Refuse it
    // here rather than ever substituting the ordinary-sheet batch path.
    if (!requested || !sheetId.length || (await loadApprovalProjectionSheetIds(query, [...sheetId])).size) {
      throw new Error('Unsupported record permission scope')
    }
  }

  const denied = new Set<string>()
  // (a) grant-deny: explicit 'none' record_permissions via any of the actor's subjects.
  try {
    const result = requested
      ? await query(
        `SELECT DISTINCT rp.record_id
         FROM record_permissions rp
         WHERE ${typeof sheetId === 'string' ? 'rp.sheet_id = $2' : 'rp.sheet_id = ANY($2::text[])'}
           AND rp.record_id = ANY($3::text[])
           AND rp.access_level = 'none'
           AND (
             (rp.subject_type = 'user' AND rp.subject_id = $1)
             OR (
               rp.subject_type = 'member-group'
               AND EXISTS (
                 SELECT 1 FROM platform_member_group_members pgm
                 WHERE pgm.user_id = $1 AND pgm.group_id::text = rp.subject_id
               )
             )
             OR (
               rp.subject_type = 'role'
               AND EXISTS (
                 SELECT 1 FROM user_roles ur
                 WHERE ur.user_id = $1 AND ur.role_id = rp.subject_id
               )
             )
           )`,
        [userId, sheetId, requested],
      )
      : await query(
        `SELECT DISTINCT rp.record_id
         FROM record_permissions rp
         WHERE rp.sheet_id = $2
           AND rp.access_level = 'none'
           AND (
             (rp.subject_type = 'user' AND rp.subject_id = $1)
             OR (
               rp.subject_type = 'member-group'
               AND EXISTS (
                 SELECT 1 FROM platform_member_group_members pgm
                 WHERE pgm.user_id = $1 AND pgm.group_id::text = rp.subject_id
               )
             )
             OR (
               rp.subject_type = 'role'
               AND EXISTS (
                 SELECT 1 FROM user_roles ur
                 WHERE ur.user_id = $1 AND ur.role_id = rp.subject_id
               )
             )
           )`,
        [userId, sheetId],
      )
    for (const row of result.rows as Array<{ record_id?: unknown }>) {
      if (typeof row.record_id === 'string' && row.record_id) denied.add(row.record_id)
    }
  } catch (err) {
    if (typeof sheetId !== 'string') throw err
    if (
      !isUndefinedTableError(err, 'record_permissions')
      && !isUndefinedTableError(err, 'user_roles')
      && !isUndefinedTableError(err, 'platform_member_group_members')
    ) throw err
    // else: the grant tables are absent (pre-feature) — no grant-deny, but rule-deny below still applies.
  }
  // (b) rule-deny (2b): predicate rules evaluated against each LIVE record's data. Unioned in — a
  // rule-denied record is masked/excluded EXACTLY like a grant-denied one by every surface that
  // consumes this set (admin-bypass + no-cardinality-leak inherited from #18). DENY-WINS by union.
  // When `recordIds` is provided, evaluation is bounded to those rows (no full-sheet scan).
  if (typeof sheetId !== 'string') {
    for (const id of await loadBatchRuleDeniedRecordIds(query, sheetId, requested!)) denied.add(id)
    return denied
  }
  for (const id of await loadRuleDeniedRecordIds(query, sheetId, requested ?? undefined)) denied.add(id)
  // (c) T36-1 projection per-row (Plan A): on a projection sheet, every row where the actor is
  // neither requester nor terminal decider is denied — unioned in like (a)/(b), so all W1-2-locked
  // consumers (records:read routes, export, history) narrow participants to their own rows.
  const projection = await loadApprovalProjectionDeniedRecordIds(query, sheetId, userId, requested ?? undefined)
  if (projection.isProjection) {
    const requestedSet = requested ? new Set(requested) : null
    for (const id of projection.denied) {
      if (requestedSet && !requestedSet.has(id)) continue
      denied.add(id)
    }
  }
  return denied
}

/**
 * Shared loader for a sheet's conditional read-deny rule set + field-type map. Returns null when the
 * surface is inert: a pre-migration sheet (no `conditional_read_rules` column) or an empty/invalid rule
 * list. Used by BOTH the live (`loadRuleDeniedRecordIds`) and trash (`loadRuleDeniedTrashRecordIds`)
 * evaluators so they share identical parse-cache (2b-S4) + fail-closed + inert semantics.
 */
async function loadConditionalRulesAndFields(
  query: QueryFn,
  sheetId: string,
): Promise<{ rules: ReturnType<typeof parseConditionalRulesCached>['rules']; fieldsById: Record<string, RuleFieldMeta | undefined> } | null> {
  let rawRules: unknown
  try {
    const r = await query('SELECT conditional_read_rules AS rules FROM meta_sheets WHERE id = $1', [sheetId])
    rawRules = (r.rows[0] as { rules?: unknown } | undefined)?.rules
  } catch (err) {
    if (isUndefinedColumnError(err, 'conditional_read_rules')) return null // pre-migration → inert
    throw err // a real load failure → propagate (fail-closed: the surface errors, never grants read)
  }
  const { rules } = parseConditionalRulesCached(rawRules) // 2b-S4: content-keyed parse cache (staleness-free; the per-read DB load above is the freshness guarantee)
  if (rules.length === 0) return null // no valid rules → inert
  const fieldsById: Record<string, RuleFieldMeta | undefined> = {}
  const fr = await query('SELECT id, type FROM meta_fields WHERE sheet_id = $1', [sheetId])
  for (const row of fr.rows as Array<{ id?: unknown; type?: unknown }>) {
    if (typeof row.id === 'string' && row.id) {
      fieldsById[row.id] = { id: row.id, type: typeof row.type === 'string' ? row.type : '' }
    }
  }
  return { rules, fieldsById }
}

/**
 * #18 phase-2 (2b): the set of LIVE record ids in `sheetId` denied by a conditional read-deny rule
 * (predicate on the record's data), independent of the actor (a rule hides a record from every
 * non-admin reader). Fail-closed: a structurally-valid rule whose field is missing/deleted, or whose
 * operator/value is invalid for the field type, DENIES the record (see evaluateRecordDenied). A
 * pre-migration sheet (no `conditional_read_rules` column) or an empty rule list → empty set (inert).
 * Caller gates on `loadRowLevelReadDenyEnabled` + admin-bypass, exactly like the grant-deny set.
 * Evaluates live `meta_records`; the trash surface is covered by the sibling `loadRuleDeniedTrashRecordIds`.
 */
export async function loadRuleDeniedRecordIds(
  query: QueryFn,
  sheetId: string,
  recordIds?: string[],
): Promise<Set<string>> {
  if (!sheetId) return new Set<string>()
  if (recordIds && recordIds.length === 0) return new Set<string>() // nothing to evaluate
  const rf = await loadConditionalRulesAndFields(query, sheetId)
  if (!rf) return new Set<string>() // pre-migration / no valid rules → inert
  const denied = new Set<string>()
  const rr = recordIds && recordIds.length > 0
    ? await query('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])', [sheetId, recordIds])
    : await query('SELECT id, data FROM meta_records WHERE sheet_id = $1', [sheetId])
  for (const row of rr.rows as Array<{ id?: unknown; data?: unknown }>) {
    if (typeof row.id !== 'string' || !row.id) continue
    const data = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {}
    if (evaluateRecordDenied({ data }, rf.rules, rf.fieldsById).denied) denied.add(row.id)
  }
  return denied
}

/** Same parser and evaluator as the live single-sheet loader. Fetch only the
 * rule operands for this page, with each sheet's own field types. */
async function loadBatchRuleDeniedRecordIds(query: QueryFn, sheetIds: readonly string[], recordIds: string[]) {
  const denied = new Set<string>()
  const result = await query('SELECT id, conditional_read_rules AS rules FROM meta_sheets WHERE id = ANY($1::text[])', [sheetIds])
  const bySheet = new Map<string, NonNullable<Awaited<ReturnType<typeof loadConditionalRulesAndFields>>>>()
  if (result.rows.length !== new Set(sheetIds).size) throw new Error('Missing sheet rule scope')
  for (const row of result.rows as Array<{ id: string; rules: unknown }>) {
    // As in loadConditionalRulesAndFields, silently skip malformed entries.
    // Valid rules with missing fields still deny at evaluation time.
    const { rules } = parseConditionalRulesCached(row.rules)
    if (rules.length) bySheet.set(row.id, { rules, fieldsById: {} })
  }
  if (!bySheet.size) return denied
  const operands = Object.fromEntries([...bySheet].map(([id, { rules }]) => [id, [...new Set(rules.map(rule => rule.fieldId))]]))
  const sheets = [...bySheet.keys()]
  const fields = await query('SELECT sheet_id, id, type FROM meta_fields WHERE sheet_id = ANY($1::text[]) AND id = ANY($2::text[])',
    [sheets, Object.values(operands).flat()])
  for (const { sheet_id, id, type } of fields.rows as Array<{ sheet_id: string; id: string; type: string }>) {
    bySheet.get(sheet_id)!.fieldsById[id] = { id, type }
  }
  const records = await query(
    `SELECT r.sheet_id, r.id,
            (SELECT jsonb_object_agg(f.id,r.data->f.id) FROM jsonb_array_elements_text($3::jsonb->r.sheet_id) AS f(id)) AS data
       FROM meta_records r WHERE r.sheet_id = ANY($1::text[]) AND r.id = ANY($2::text[])`,
    [sheets, recordIds, JSON.stringify(operands)],
  )
  for (const row of records.rows as Array<{ sheet_id: string; id: string; data: Record<string, unknown> }>) {
    const rf = bySheet.get(row.sheet_id)
    if (!rf || !row.data) throw new Error('Missing record rule scope')
    if (evaluateRecordDenied(row, rf.rules, rf.fieldsById).denied) denied.add(row.id)
  }
  return denied
}

/**
 * 2b-S2 (trash surface): the set of TRASHED record ids in `sheetId` denied by a conditional read-deny
 * rule, evaluated against each trashed record's stored data in `meta_records_trash` (keyed by the
 * original `record_id`). Same fail-closed + inert semantics as the live `loadRuleDeniedRecordIds`, and
 * the caller gates on `loadRowLevelReadDenyEnabled` + admin-bypass identically. Closes the trash gap so a
 * rule-denied record stays hidden after deletion (trash list) and cannot be brought back via restore.
 * A pre-migration trash table (absent `meta_records_trash`) → empty set (inert).
 */
export async function loadRuleDeniedTrashRecordIds(
  query: QueryFn,
  sheetId: string,
  recordIds?: string[],
): Promise<Set<string>> {
  if (!sheetId) return new Set<string>()
  if (recordIds && recordIds.length === 0) return new Set<string>()
  const rf = await loadConditionalRulesAndFields(query, sheetId)
  if (!rf) return new Set<string>() // pre-migration / no valid rules → inert
  const denied = new Set<string>()
  const useIds = Boolean(recordIds && recordIds.length > 0)
  const sql = useIds
    ? 'SELECT record_id AS id, data FROM meta_records_trash WHERE sheet_id = $1 AND record_id = ANY($2::text[])'
    : 'SELECT record_id AS id, data FROM meta_records_trash WHERE sheet_id = $1'
  const params = useIds ? [sheetId, recordIds] : [sheetId]
  let rows: Array<{ id?: unknown; data?: unknown }>
  try {
    const rr = await query(sql, params)
    rows = rr.rows as Array<{ id?: unknown; data?: unknown }>
  } catch (err) {
    if (isUndefinedTableError(err, 'meta_records_trash')) return new Set<string>() // pre-migration → inert
    throw err // a real load failure → propagate (fail-closed: the surface errors, never grants read)
  }
  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id) continue
    const data = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {}
    if (evaluateRecordDenied({ data }, rf.rules, rf.fieldsById).denied) denied.add(row.id)
  }
  return denied
}

/**
 * Whether `sheetId` carries any record-level read constraint that the derive-based read paths must
 * consult: an explicit record_permission assignment OR (2b) a conditional read-deny rule. Used purely
 * as the gate to skip the scope-map load on sheets with no constraints — a rules-bearing sheet must
 * load the scope map so loadRecordPermissionScopeMap can contribute the rule-denied 'none' scopes.
 */
export async function hasRecordPermissionAssignments(
  query: QueryFn,
  sheetId: string,
): Promise<boolean> {
  try {
    const result = await query(
      'SELECT 1 FROM record_permissions WHERE sheet_id = $1 LIMIT 1',
      [sheetId],
    )
    if (result.rows.length > 0) return true
  } catch (err) {
    if (!isUndefinedTableError(err, 'record_permissions')) throw err
    // record_permissions table absent — fall through to the conditional-rules check.
  }
  // 2b: a sheet with conditional read-deny rules also needs the derive-path scope check — but ONLY when
  // the read-deny flag is on (matching #18 + loadRecordPermissionScopeMap). Flag-off → the rules are inert,
  // so we don't even issue the conditional_read_rules query: a non-opted-in sheet is byte-identical to
  // pre-2b. loadRowLevelReadDenyEnabled returns false for an absent column, so that is inert
  // (never a 500). record_permissions above stays unconditional (it is not flag-gated); only the 2b rule
  // check is gated here.
  if (!(await loadRowLevelReadDenyEnabled(query, sheetId))) return false
  // T36-1 review P1: the MAIN record-read surfaces (view/list/single-GET/record-history/AI
  // preview) gate their row filtering on THIS predicate — and a projection sheet has neither
  // record_permissions rows nor conditional rules, so without this branch the entire filter
  // block is skipped and a participant reads every other user's projection rows. Projection
  // sheets therefore ALWAYS report assignments (their per-row participant scopes are synthesized
  // by loadRecordPermissionScopeMap / loadDeniedRecordIds).
  if ((await loadApprovalProjectionSheetIds(query, [sheetId])).has(sheetId)) return true
  try {
    const r = await query(
      `SELECT 1 FROM meta_sheets WHERE id = $1 AND jsonb_array_length(COALESCE(conditional_read_rules, '[]'::jsonb)) > 0 LIMIT 1`,
      [sheetId],
    )
    return r.rows.length > 0
  } catch (err) {
    if (isUndefinedColumnError(err, 'conditional_read_rules')) return false // pre-migration → inert
    throw err
  }
}

export async function loadRecordCreatorMap(
  query: QueryFn,
  sheetId: string,
  recordIds: string[],
): Promise<Map<string, string | null>> {
  if (recordIds.length === 0) return new Map()
  try {
    const result = await query(
      'SELECT id, created_by FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])',
      [sheetId, recordIds],
    )
    return new Map(
      (result.rows as Array<{ id: string; created_by: string | null }>).map((row) => [
        String(row.id),
        typeof row.created_by === 'string' ? row.created_by : null,
      ]),
    )
  } catch (err) {
    // 只对「meta_records 还没有 created_by 列」降级;散文匹配在中文 locale 下失效,
    // 这里换成 SQLSTATE 主判的共享守卫(无 code 的英文错误仍走散文兜底)。
    if (isUndefinedColumnError(err, 'created_by')) {
      return new Map()
    }
    throw err
  }
}

// ── Scope-aware capability compositions ─────────────────────────────────────

export function applySheetPermissionScope(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilities {
  if (isAdminRole) return capabilities
  if (!scope?.hasAssignments) {
    return {
      ...capabilities,
      canManageSheetAccess: capabilities.canManageSheetAccess && capabilities.canRead,
      canExport: capabilities.canExport,
    }
  }
  const canWriteAnyRecord = scope.canWrite || scope.canWriteOwn
  const scopedCanRead = capabilities.canRead && scope.canRead
  return {
    canRead: scopedCanRead,
    canCreateRecord: capabilities.canCreateRecord && canWriteAnyRecord,
    canEditRecord: capabilities.canEditRecord && canWriteAnyRecord,
    canDeleteRecord: capabilities.canDeleteRecord && canWriteAnyRecord,
    canManageFields: capabilities.canManageFields && scope.canWrite,
    canManageSheetAccess: scope.canAdmin,
    canManageViews: capabilities.canManageViews && scope.canWrite,
    canComment: capabilities.canComment && scope.canRead,
    canManageAutomation: capabilities.canManageAutomation && scope.canWrite,
    canExport: scopedCanRead,
    // Notify = full sheet write/admin only (scope.canWrite), NOT write-own: a
    // record-scoped write must not imply notifying members from any row.
    canSendNotification: capabilities.canSendNotification && scope.canWrite,
    // Submit-for-approval rides the READ plane (you submit a record you can read) AND still needs the
    // global `multitable:submit-approval` code — a sheet grant alone never confers it.
    canSubmitApproval: capabilities.canSubmitApproval && scope.canRead,
  }
}

export function canReadWithSheetGrant(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): boolean {
  if (applySheetPermissionScope(capabilities, scope, isAdminRole).canRead) return true
  return !isAdminRole && !capabilities.canRead && scope?.canRead === true
}

export function applyContextSheetReadGrant(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilities {
  const scoped = applySheetPermissionScope(capabilities, scope, isAdminRole)
  if (scoped.canRead || !scope?.canRead || isAdminRole || capabilities.canRead) return scoped
  return {
    ...scoped,
    canRead: true,
  }
}

export function applyContextSheetRecordWriteGrant(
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

const MULTITABLE_CAPABILITY_KEYS: Array<keyof MultitableCapabilities> = [
  'canRead',
  'canCreateRecord',
  'canEditRecord',
  'canDeleteRecord',
  'canManageFields',
  'canManageSheetAccess',
  'canManageViews',
  'canComment',
  'canManageAutomation',
  'canSendNotification',
  'canSubmitApproval',
]

export function deriveCapabilityOrigin(
  baseCapabilities: MultitableCapabilities,
  effectiveCapabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableCapabilityOrigin {
  const hasSheetAssignments = !!scope?.hasAssignments
  if (isAdminRole) {
    return { source: 'admin', hasSheetAssignments }
  }
  if (!hasSheetAssignments) {
    return { source: 'global-rbac', hasSheetAssignments: false }
  }
  const expandsBaseCapabilities = MULTITABLE_CAPABILITY_KEYS.some(
    (key) => !baseCapabilities[key] && effectiveCapabilities[key],
  )
  return {
    source: expandsBaseCapabilities ? 'sheet-grant' : 'sheet-scope',
    hasSheetAssignments: true,
  }
}

export function requiresOwnWriteRowPolicy(
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): boolean {
  return !isAdminRole && !!scope?.hasAssignments && scope.canWriteOwn && !scope.canWrite
}

export function deriveDefaultRowActions(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  isAdminRole: boolean,
): MultitableRowActions {
  if (!requiresOwnWriteRowPolicy(scope, isAdminRole)) {
    return deriveRowActions(capabilities)
  }
  return {
    canEdit: false,
    canDelete: false,
    canComment: capabilities.canComment,
  }
}

export function deriveRecordRowActions(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  access: ResolvedRequestAccess,
  createdBy: string | null | undefined,
): MultitableRowActions {
  if (!requiresOwnWriteRowPolicy(scope, access.isAdminRole)) {
    return deriveRowActions(capabilities)
  }

  const isCreator = !!createdBy && !!access.userId && createdBy === access.userId
  return {
    canEdit: capabilities.canEditRecord && isCreator,
    canDelete: capabilities.canDeleteRecord && isCreator,
    canComment: capabilities.canComment,
  }
}

export function buildRowActionOverrides(
  records: Array<{ id: string }>,
  creatorMap: Map<string, string | null>,
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  access: ResolvedRequestAccess,
): Record<string, MultitableRowActions> | undefined {
  if (!requiresOwnWriteRowPolicy(scope, access.isAdminRole)) return undefined
  const overrides: Record<string, MultitableRowActions> = {}
  for (const record of records) {
    const rowActions = deriveRecordRowActions(capabilities, scope, access, creatorMap.get(record.id))
    if (rowActions.canEdit || rowActions.canDelete || rowActions.canComment !== capabilities.canComment) {
      overrides[record.id] = rowActions
    }
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined
}

export function ensureRecordWriteAllowed(
  capabilities: MultitableCapabilities,
  scope: SheetPermissionScope | undefined,
  access: ResolvedRequestAccess,
  createdBy: string | null | undefined,
  action: 'edit' | 'delete',
  recordScopeMap?: Map<string, RecordPermissionScope>,
  recordId?: string,
): boolean {
  const rowActions = deriveRecordRowActions(capabilities, scope, access, createdBy)
  const baseAllowed = action === 'edit' ? rowActions.canEdit : rowActions.canDelete
  if (baseAllowed) return true
  // Record grants are additive only when THIS record has an explicit grant. Passing an empty map (or
  // a map for other records) must not turn a write-own denial back into sheet-wide edit authority via
  // deriveRecordPermissions' no-scope fallback.
  if (recordScopeMap && recordId && recordScopeMap.has(recordId)) {
    const recordPerms = deriveRecordPermissions(recordId, capabilities, recordScopeMap)
    return action === 'edit' ? recordPerms.canEdit : recordPerms.canDelete
  }
  return false
}

// ── Request-keyed resolvers ─────────────────────────────────────────────────

export async function filterReadableSheetRowsForAccess<T extends { id: string }>(
  query: QueryFn,
  sheetRows: T[],
  access: ResolvedRequestAccess,
  baseCapabilities?: MultitableCapabilities,
): Promise<T[]> {
  let ordinaryRows = sheetRows.filter(row => !isAssignmentResultsStorageId(String(row.id)))
  if (isMultiOrgStrict()) {
    const inside = await sheetsInsideFence(query, ordinaryRows.map(row => String(row.id)), access)
    ordinaryRows = ordinaryRows.filter(row => inside.has(String(row.id)))
  }
  if (ordinaryRows.length === 0) return ordinaryRows
  // AOI-13 mirror fence (multitable/attendance-mirror-access.ts). It is an organization test with NO
  // administrator exception, so it sits BEFORE the admin return below: a mirror sheet of another organization,
  // or one whose registry row is malformed, leaves the listing for every access, administrators included. It
  // reads the rows left after the assignment-result storage filter above. With the enforcement switch off, or
  // without a derived-shape id in the list, this issues no statement and `fencedRows` is `ordinaryRows` itself.
  const mirrorVerdicts = await loadAttendanceMirrorVerdicts(query, ordinaryRows.map((row) => String(row.id)))
  const fencedRows = mirrorVerdicts.size === 0
    ? ordinaryRows
    : ordinaryRows.filter((row) => isAttendanceMirrorReadable(mirrorVerdicts.get(String(row.id)), access.authenticatedTenantId))
  if (fencedRows.length === 0 || access.isAdminRole) return fencedRows
  const effectiveCapabilities = baseCapabilities ?? deriveCapabilities(access.permissions, access.isAdminRole)
  const scopeMap = await loadSheetPermissionScopeMap(
    query,
    fencedRows.map((row) => String(row.id)),
    access.userId,
  )
  // A: exclude approval projection sheets from a non-admin's readable/listing set (admins returned above).
  // This is the shared sheet-listing gate (base list + sheet lists), so it also hides the projection BASE
  // from a non-admin's base list (a base surfaces only if it has ≥1 readable sheet).
  // T36-1 (Plan A): PARTICIPANTS (≥1 projection row carrying their id) keep their sheets in the
  // listing — their rows are then narrowed by the row-deny choke. Non-participants keep the full
  // fence: the sheet (and hence the base) never surfaces. Fail-closed: participant lookup errors
  // resolve to non-participant.
  const projectionSheetIds = await loadApprovalProjectionSheetIds(query, fencedRows.map((row) => String(row.id)))
  const participantSheetIds = projectionSheetIds.size > 0
    ? await loadApprovalProjectionParticipantSheetIds(query, Array.from(projectionSheetIds), access.userId)
    : new Set<string>()
  const elearningProjectionOrgBySheet = await loadElearningProjectionSheetOrgMap(
    query,
    fencedRows.map((row) => String(row.id)),
  )
  return fencedRows.filter((row) =>
    elearningProjectionOrgBySheet.has(String(row.id))
      ? canAccessElearningProjectionSheet(
          access,
          String(row.id),
          elearningProjectionOrgBySheet.get(String(row.id)) ?? null,
        )
      : (
          (!projectionSheetIds.has(String(row.id)) || access.isAdminRole
            || participantSheetIds.has(String(row.id)))
          && canReadWithSheetGrant(
            effectiveCapabilities,
            scopeMap.get(String(row.id)),
            access.isAdminRole,
          )
        ),
  )
}

/**
 * A (2026-07-03): of the given sheet ids, which belong to an admin-only approval projection base. Only
 * queried for non-admins (admins bypass the guard), so the extra lookup never touches the admin hot path.
 */
export async function loadApprovalProjectionSheetIds(query: QueryFn, sheetIds: string[]): Promise<Set<string>> {
  if (sheetIds.length === 0) return new Set()
  const params: unknown[] = [sheetIds]
  const result = await query(
    `SELECT id FROM meta_sheets WHERE id = ANY($1::text[]) AND ${approvalProjectionBaseCondition('base_id', params)}`,
    params,
  )
  return new Set((result.rows as Array<{ id: string }>).map((row) => row.id))
}

export async function resolveSheetCapabilities(
  req: Request,
  query: QueryFn,
  sheetId: string,
): Promise<{
  access: ResolvedRequestAccess
  capabilities: MultitableCapabilities
  capabilityOrigin: MultitableCapabilityOrigin
  sheetScope?: SheetPermissionScope
  /**
   * Whether the sheet still EXISTS as a live object. Resolved here — the one place effectively every
   * sheet-addressed route already passes through — so a soft-deleted sheet cannot stay invisible to a
   * path that only ever asked "may this actor?" and never "is there a sheet?". Capabilities are NOT
   * zeroed for a dead sheet: callers must answer 404 (a coded refusal), not 403, and the restore flow
   * legitimately needs to see a deleted sheet. See multitable/sheet-liveness.ts.
   */
  sheetLiveness: SheetLiveness
  /** S3 fix round 1: present (true) only when the sheet is the stock-preparation project overview. */
  stockPrepOverview?: true
  /** 备料分批拉取第一期 step 3: present (true) only when the sheet carries a grid-export closure stamp. */
  gridExportClosed?: true
  /**
   * Option B (owner 2026-10-29, R-66 ②): present (true) only on a registered stock-preparation project sheet for
   * an actor who is not a platform admin — field management was taken away there, and view management too unless
   * the actor holds `stock-prep:admin` (R-66 ③, which keeps the resolved view bit).
   */
  stockPrepProjectSheetSchemaClamped?: true
}> {
  const access = await resolveRequestAccess(req)
  return resolveSheetCapabilitiesForAccess(query, sheetId, access)
}

/**
 * Resolve sheet capabilities from an already-adjudicated access snapshot.
 *
 * Most request paths use {@link resolveSheetCapabilities}. Recovery additionally needs a DB-fresh,
 * transaction-bound access snapshot so an expired JWT/RBAC cache cannot survive a revoke that committed
 * before the destructive transaction. Keeping the scope composition here gives both callers one policy
 * implementation instead of cloning the permission rules in the recovery route.
 */
export async function resolveSheetCapabilitiesForAccess(
  query: QueryFn,
  sheetId: string,
  access: ResolvedRequestAccess,
): Promise<{
  access: ResolvedRequestAccess
  capabilities: MultitableCapabilities
  capabilityOrigin: MultitableCapabilityOrigin
  sheetScope?: SheetPermissionScope
  /**
   * Whether the sheet still EXISTS as a live object. Resolved here — the one place effectively every
   * sheet-addressed route already passes through — so a soft-deleted sheet cannot stay invisible to a
   * path that only ever asked "may this actor?" and never "is there a sheet?". Capabilities are NOT
   * zeroed for a dead sheet: callers must answer 404 (a coded refusal), not 403, and the restore flow
   * legitimately needs to see a deleted sheet. See multitable/sheet-liveness.ts.
   */
  sheetLiveness: SheetLiveness
  /** S3 fix round 1: present (true) only when the sheet is the stock-preparation project overview. */
  stockPrepOverview?: true
  /** 备料分批拉取第一期 step 3: present (true) only when the sheet carries a grid-export closure stamp. */
  gridExportClosed?: true
  /**
   * Option B (owner 2026-10-29, R-66 ②): present (true) only on a registered stock-preparation project sheet for
   * an actor who is not a platform admin — field management was taken away there, and view management too unless
   * the actor holds `stock-prep:admin` (R-66 ③, which keeps the resolved view bit).
   */
  stockPrepProjectSheetSchemaClamped?: true
}> {
  // Learning result data is read only by the export route's locked source authorization.
  // Avoid even an extra await in compatibility mode. Formula reads issue their statements concurrently.
  if (isAssignmentResultsStorageId(sheetId) || (isMultiOrgStrict() && !(await isSheetInsideFence(query, sheetId, access)))) {
    const capabilities = deriveCapabilities([], false)
    return {
      access,
      capabilities,
      capabilityOrigin: deriveCapabilityOrigin(capabilities, capabilities, undefined, false),
      sheetLiveness: 'absent',
    }
  }
  const baseCapabilities = deriveCapabilities(access.permissions, access.isAdminRole)
  const sheetLiveness = await loadSheetLiveness(query, sheetId)
  const scopeMap = await loadSheetPermissionScopeMap(query, [sheetId], access.userId)
  const sheetScope = scopeMap.get(sheetId)
  let capabilities = applyContextSheetSchemaWriteGrant(baseCapabilities, sheetScope, access.isAdminRole)
  // A + T36-1 (Plan A): the approval projection base stays admin-only on the write/manage plane;
  // a non-admin PARTICIPANT keeps the read plane (rows narrowed to their own by the row-deny
  // choke), any other non-admin keeps the original full fence (fail-closed on lookup errors).
  if (!access.isAdminRole && (await loadApprovalProjectionSheetIds(query, [sheetId])).has(sheetId)) {
    const isParticipant = (await loadApprovalProjectionParticipantSheetIds(query, [sheetId], access.userId)).has(sheetId)
    capabilities = restrictApprovalProjectionCapabilitiesPerRow(capabilities, true, false, isParticipant)
  }
  const elearningProjectionOrg = await loadElearningProjectionSheetOrgMap(query, [sheetId])
  if (elearningProjectionOrg.has(sheetId)) {
    capabilities = restrictElearningProjectionCapabilities(
      capabilities,
      true,
      canAccessElearningProjectionSheet(
        access,
        sheetId,
        elearningProjectionOrg.get(sheetId) ?? null,
      ),
    )
  }
  // S3 (ADR adr-stock-prep-project-sheets-20261008 §5, Q5 宿主级只读): the stock-preparation project
  // overview is plugin-maintained. Whatever the grants resolved, a person keeps read / export / access
  // management only — for EVERY access, administrators included (no isAdminRole short-circuit, unlike the
  // projection fence). Readability and listing are untouched: canRead passes through as resolved.
  // Fix round 1 (R12): the lookup issues NO statement for an id that cannot be an overview (the derived-id
  // prefilter in stock-preparation-overview-contract.ts), so an ordinary sheet costs what it cost before.
  // 备料分批拉取第一期 step 3 (review round 1, fix 2): the overview kind and the grid-export closure are read in
  // ONE statement (multitable/sheet-grid-export-closure.ts `loadStockPreparationSheetStamps`), so a derived-id
  // sheet still costs one statement and a client-id sheet none.
  const stamps = await loadStockPreparationSheetStamps(query, [sheetId])
  const stockPrepOverview = stamps.overviewSheetIds.has(sheetId)
  if (stockPrepOverview) {
    capabilities = restrictStockPreparationOverviewCapabilities(capabilities, true)
  }
  // Option B (owner 2026-10-29, R-66 ②; ADR §11.7): on a REGISTERED stock-preparation project sheet only a
  // platform admin manages fields and views — every other actor loses canManageFields / canManageViews, whatever
  // the grants resolved; nothing else changes (multitable/stock-preparation-project-sheet-schema-clamp.ts). R-66 ③
  // (owner 2026-10-29, R78): a `stock-prep:admin` holder (effective code AND held through a role) keeps canManageViews
  // as resolved; the role statement runs only on a registered project sheet for an actor whose effective codes carry
  // it. No statement for an admin or a client-id sheet.
  const projectSheetClamp = await applyStockPreparationProjectSheetSchemaClamp(query, sheetId, capabilities, access.isAdminRole, {
    userId: access.userId,
    permissions: access.permissions,
  })
  capabilities = projectSheetClamp.capabilities
  const stockPrepProjectSheetSchemaClamped = projectSheetClamp.clamped
  // 备料分批拉取第一期 step 3: a sheet the host stamped closed for generic grid export loses `canExport` for EVERY
  // access, administrators included; nothing else changes.
  const gridExportClosed = stamps.gridExportClosedSheetIds.has(sheetId)
  if (gridExportClosed) {
    capabilities = restrictGridExportCapabilities(capabilities, true)
  }
  // AOI-13 mirror fence (multitable/attendance-mirror-access.ts), last so that no earlier clamp can hand a
  // capability back: while the enforcement switch is on, a sheet the registry attributes to the mirror plugin
  // keeps its capabilities only for an access whose session organization equals the mirror's organization.
  // Every other access loses EVERY capability — another organization, an access without a session organization
  // and a platform administrator alike (no isAdminRole test here, on purpose). The result keeps its shape: no
  // marker is added, so each caller answers as it does for any sheet the actor cannot read. Switch off, or a
  // client-id sheet: no statement.
  const mirrorVerdict = (await loadAttendanceMirrorVerdicts(query, [sheetId])).get(sheetId)
  if (mirrorVerdict && !isAttendanceMirrorReadable(mirrorVerdict, access.authenticatedTenantId)) {
    capabilities = restrictAttendanceMirrorCapabilities(capabilities)
  }
  return {
    access,
    capabilities,
    capabilityOrigin: deriveCapabilityOrigin(baseCapabilities, capabilities, sheetScope, access.isAdminRole),
    sheetLiveness,
    ...(sheetScope ? { sheetScope } : {}),
    // Fix round 1 (R1 / R11): the fact the clamp acted on, for the two callers that must refuse MORE than
    // a capability bit says — the grant routes (no level above read) and the comment writes. Present only
    // on an overview, so every other caller's result is unchanged in shape.
    ...(stockPrepOverview ? { stockPrepOverview: true as const } : {}),
    // Present only on a closed sheet, so every other caller's result is unchanged in shape (the export route
    // names the closure to a reader; `/context` sends its marker).
    ...(gridExportClosed ? { gridExportClosed: true as const } : {}),
    // Present only on a clamped project sheet, so every other caller's result is unchanged in shape (the members
    // page's grantor bound reads it: services/stock-preparation-members-host.ts).
    ...(stockPrepProjectSheetSchemaClamped ? { stockPrepProjectSheetSchemaClamped: true as const } : {}),
  }
}

export async function resolveSheetReadableCapabilities(
  req: Request,
  query: QueryFn,
  sheetId: string,
): Promise<{
  access: ResolvedRequestAccess
  capabilities: MultitableCapabilities
  capabilityOrigin: MultitableCapabilityOrigin
  sheetScope?: SheetPermissionScope
  /**
   * Whether the sheet still EXISTS as a live object. Resolved here — the one place effectively every
   * sheet-addressed route already passes through — so a soft-deleted sheet cannot stay invisible to a
   * path that only ever asked "may this actor?" and never "is there a sheet?". Capabilities are NOT
   * zeroed for a dead sheet: callers must answer 404 (a coded refusal), not 403, and the restore flow
   * legitimately needs to see a deleted sheet. See multitable/sheet-liveness.ts.
   */
  sheetLiveness: SheetLiveness
  /** S3 fix round 1: present (true) only when the sheet is the stock-preparation project overview. */
  stockPrepOverview?: true
  /** 备料分批拉取第一期 step 3: present (true) only when the sheet carries a grid-export closure stamp. */
  gridExportClosed?: true
  /**
   * Option B (owner 2026-10-29, R-66 ②): present (true) only on a registered stock-preparation project sheet for
   * an actor who is not a platform admin — field management was taken away there, and view management too unless
   * the actor holds `stock-prep:admin` (R-66 ③, which keeps the resolved view bit).
   */
  stockPrepProjectSheetSchemaClamped?: true
}> {
  return resolveSheetCapabilities(req, query, sheetId)
}

export async function resolveReadableSheetIds(
  req: Request | undefined,
  query: QueryFn,
  sheetIds: Iterable<string>,
  authorityAccess?: ResolvedRequestAccess,
): Promise<Set<string>> {
  let uniqueSheetIds = Array.from(new Set(Array.from(sheetIds)
    .map(sheetId => sheetId.trim())
    .filter(sheetId => sheetId && !isAssignmentResultsStorageId(sheetId))))
  if (uniqueSheetIds.length === 0) return new Set()

  const access = authorityAccess ?? (req ? await resolveRequestAccess(req) : null)
  if (!access) throw new Error('RECOVERY_READ_AUTHORITY_UNAVAILABLE')
  if (isMultiOrgStrict()) {
    const inside = await sheetsInsideFence(query, uniqueSheetIds, access)
    uniqueSheetIds = uniqueSheetIds.filter(id => inside.has(id))
    if (uniqueSheetIds.length === 0) return new Set()
  }
  // AOI-13 mirror fence (multitable/attendance-mirror-access.ts), BEFORE the admin return below because it has
  // no administrator exception: a mirror sheet of another organization, or one whose registry row is malformed,
  // is taken out of the id set here, and everything after this line (the admin return and the e-learning loop,
  // which ADDS ids) works on the fenced set, so nothing can add such an id back. Switch off, or no derived-shape
  // id: no statement and `fencedSheetIds` is `uniqueSheetIds` itself.
  const mirrorVerdicts = await loadAttendanceMirrorVerdicts(query, uniqueSheetIds)
  const fencedSheetIds = mirrorVerdicts.size === 0
    ? uniqueSheetIds
    : uniqueSheetIds.filter((sheetId) => isAttendanceMirrorReadable(mirrorVerdicts.get(sheetId), access.authenticatedTenantId))
  if (fencedSheetIds.length === 0) return new Set()
  if (access.isAdminRole) {
    return new Set(fencedSheetIds)
  }
  const baseCapabilities = deriveCapabilities(access.permissions, access.isAdminRole)
  const scopeMap = await loadSheetPermissionScopeMap(query, fencedSheetIds, access.userId)
  const readableSheetIds = new Set<string>()
  for (const sheetId of fencedSheetIds) {
    if (canReadWithSheetGrant(baseCapabilities, scopeMap.get(sheetId), access.isAdminRole)) {
      readableSheetIds.add(sheetId)
    }
  }
  // A: filter approval projection sheets out of a non-admin's readable/listing set (admins returned above).
  const projectionSheetIds = await loadApprovalProjectionSheetIds(query, Array.from(readableSheetIds))
  if (!access.isAdminRole) {
    for (const id of projectionSheetIds) readableSheetIds.delete(id)
  }
  const elearningProjectionOrgBySheet = await loadElearningProjectionSheetOrgMap(query, fencedSheetIds)
  for (const [sheetId, orgId] of elearningProjectionOrgBySheet) {
    if (canAccessElearningProjectionSheet(access, sheetId, orgId)) readableSheetIds.add(sheetId)
    else readableSheetIds.delete(sheetId)
  }
  return readableSheetIds
}

/**
 * ②a 2a.1 — base-level readability resolver (SCAFFOLD, unwired).
 *
 * Mirrors `resolveReadableSheetIds` at the base granularity: returns whether the requesting actor may
 * READ the given base. There is no `base_permissions` table at this stage, so readability derives from:
 *   1. admin role → any base;
 *   2. a global base-read grant (`multitable:base:read` / `:base:admin` / `multitable:admin`) → any base;
 *   3. base ownership (`meta_bases.owner_id` === actor) → that base.
 * A missing / soft-deleted base is NOT readable (no null-deref).
 *
 * This is the ②b cross-base READ primitive. It is WIRED (since #2582): the read paths call it via
 * `resolveForeignFieldReadability` (univer-meta.ts) — a cross-base foreign field (foreignBaseId !=
 * sourceBaseId) resolves only when the actor canReadBase(foreignBaseId), else its value is masked and
 * dropped from lookup/rollup (no cardinality leak). The §2a.2 wall remains a separate same-base/base-id
 * check; this is the per-actor base-read gate on top. Kernel-internal to multitable; no central RBAC/auth.
 */
export async function resolveBaseReadable(
  req: Request,
  query: QueryFn,
  baseId: string,
): Promise<boolean> {
  const normalizedBaseId = baseId.trim()
  if (!normalizedBaseId) return false

  const access = await resolveRequestAccess(req)
  return resolveBaseReadableForAccess(query, normalizedBaseId, access)
}

/** Same base-read policy for an already-adjudicated, transaction-bound access snapshot. */
export async function resolveBaseReadableForAccess(
  query: QueryFn,
  baseId: string,
  access: ResolvedRequestAccess,
): Promise<boolean> {
  const normalizedBaseId = baseId.trim()
  if (!normalizedBaseId || isAssignmentResultsStorageId(normalizedBaseId)) return false
  if (isMultiOrgStrict() && !(await isBaseInsideFence(query, normalizedBaseId, access))) return false

  // Symmetry with `resolveBaseWritable`'s NIT-1: resolve target-base EXISTENCE FIRST. A missing /
  // soft-deleted base is NOT readable by ANYONE — including an admin / base-read-grant holder — which is
  // what the docstring promises; previously the admin/grant short-circuits returned `true` ahead of this
  // check, leaving "a missing/soft-deleted base → false" as dead code for those authorities. The owner
  // derivation below reuses this same row. (Soft-delete is runtime-unreachable today; this hardens
  // against a future base soft-delete feature and keeps the two base resolvers consistent.)
  const res = await query(
    'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL',
    [normalizedBaseId],
  )
  const row = (res.rows as Array<{ owner_id: unknown }>)[0]
  if (!row) return false // missing / soft-deleted base → not readable, even for admin / grant

  const elearningProjection = await loadElearningProjectionBaseOrg(query, normalizedBaseId)
  if (elearningProjection.isProjection) {
    return canAccessElearningProjectionBase(
      access,
      normalizedBaseId,
      elearningProjection.orgId,
    )
  }

  if (access.isAdminRole) return true
  if (access.permissions.some((code) => BASE_READ_PERMISSION_CODES.has(code))) return true

  const ownerId = typeof row.owner_id === 'string' ? row.owner_id.trim() : ''
  return Boolean(ownerId) && Boolean(access.userId) && ownerId === access.userId
}

/**
 * ②b automation slice — base-level WRITE resolver (the write-side counterpart of `resolveBaseReadable`).
 *
 * Unlike `resolveBaseReadable`, this takes an ALREADY-RESOLVED `userId`, NOT a `Request`: the automation
 * executor has no `req`, only a `queryFn`. It mirrors the `start_approval` requester-resolution mechanism
 * (`listRbacPermissionCodes`) — fetch the user's effective permission codes (user_permissions ∪
 * role_permissions, then narrowed by namespace admission so a namespace-revoked code cannot grant write)
 * and grant write when any is a `BASE_WRITE_PERMISSION_CODES` code (Phase C3: `multitable:base:write`
 * — the finer write-not-admin tier — OR `multitable:base:admin` / `multitable:admin`, which imply
 * write), OR when the user owns the base (`meta_bases.owner_id`, mirroring
 * `resolveBaseReadable`'s owner derivation). FAIL-CLOSED: no userId → false; a missing / soft-deleted
 * base → false. It does NOT touch central RBAC / auth — kernel-internal to multitable.
 */
export async function resolveBaseWritable(
  userId: string | null | undefined,
  query: QueryFn,
  baseId: string,
  access: OrgBoundAccess = {},
): Promise<boolean> {
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : ''
  if (!normalizedUserId) return false // fail-closed: no identity → no write
  const normalizedBaseId = baseId.trim()
  if (!normalizedBaseId || isAssignmentResultsStorageId(normalizedBaseId)) return false
  if (isMultiOrgStrict() && !(await isBaseInsideFence(query, normalizedBaseId, access))) return false
  return resolveBaseWritableInsideFence(normalizedUserId, query, normalizedBaseId)
}

async function resolveBaseWritableInsideFence(
  normalizedUserId: string,
  query: QueryFn,
  normalizedBaseId: string,
): Promise<boolean> {
  // NIT-1: target-base EXISTENCE first (mirrors the owner SELECT's `deleted_at IS NULL` guard). A
  // missing / soft-deleted base is NOT writable by ANYONE — including an admin/grant holder. Resolving
  // existence BEFORE the admin/grant short-circuit closes the latent hole where the short-circuit
  // returned `true` ahead of this check, so the documented "a missing/soft-deleted base → false"
  // intent was dead code for admins. The owner derivation below reuses this same row.
  const baseRes = await query(
    'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL',
    [normalizedBaseId],
  )
  const baseRow = (baseRes.rows as Array<{ owner_id: unknown }>)[0]
  if (!baseRow) return false // missing / soft-deleted target base → fail-closed (even for an admin)

  if ((await loadElearningProjectionBaseOrg(query, normalizedBaseId)).isProjection) return false

  // Effective permission codes (user_permissions ∪ role_permissions), narrowed by namespace admission so
  // the write gate is never MORE permissive than the codebase's effective-permission resolution.
  const codesRes = await query(
    `SELECT DISTINCT permission_code AS code FROM (
       SELECT up.permission_code
         FROM user_permissions up
        WHERE up.user_id = $1
       UNION ALL
       SELECT rp.permission_code
         FROM user_roles ur
         JOIN role_permissions rp ON rp.role_id = ur.role_id
        WHERE ur.user_id = $1
     ) t`,
    [normalizedUserId],
  )
  const rawCodes = (codesRes.rows as Array<{ code: unknown }>)
    .map((r) => (typeof r.code === 'string' ? r.code : ''))
    .filter(Boolean)
  const codes = await filterPermissionCodesByNamespaceAdmission(normalizedUserId, rawCodes)
  if (codes.some((code) => BASE_WRITE_PERMISSION_CODES.has(code))) return true

  // base ownership (symmetric with resolveBaseReadable) — reuses the existence row resolved above.
  const ownerId = typeof baseRow.owner_id === 'string' ? baseRow.owner_id.trim() : ''
  return Boolean(ownerId) && ownerId === normalizedUserId
}

/**
 * Copy-sheet TARGET gate (ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md CS-3 / §4.2, amended
 * 2026-09-28): **platform admin role ∨ `resolveBaseWritable`**, with the two projection refusals folded in so the
 * three enforcement sites (fast route gate, in-transaction DB-fresh re-check, `/context` `canCopySheet` probe) share
 * ONE predicate and cannot drift.
 *
 * Why the admin arm exists: the SOURCE gate (`hasFullTableReadAccess` axis ①) admits only an admin role on a sheet
 * whose row-level read switch is on, while `resolveBaseWritable` consults only the base owner and the base-write
 * codes — never the role. A row-level sheet in a base owned by someone else was therefore copyable by NOBODY. The
 * owner accepted admitting the platform admin role on 2026-09-28. The admin predicate is the codebase's canonical
 * one (`ResolvedRequestAccess.isAdminRole`, `access.ts`), the same axis-① test the source gate applies.
 *
 * FAIL-CLOSED, for the admin too:
 *   - no identity / empty base id → false;
 *   - an approval projection base and any e-learning projection base id (id shape, stricter than the registry
 *     lookup `resolveBaseWritable` performs) → false, no matter who asks;
 *   - a missing / soft-deleted base → false (the same existence read `resolveBaseWritable` starts with — NIT-1).
 * Other callers of `resolveBaseWritable` keep the owner-or-code policy without the role arm.
 */
export async function resolveCopyTargetWritable(
  access: Pick<ResolvedRequestAccess, 'userId' | 'isAdminRole'> & OrgBoundAccess,
  query: QueryFn,
  baseId: string,
): Promise<boolean> {
  const normalizedUserId = typeof access.userId === 'string' ? access.userId.trim() : ''
  if (!normalizedUserId) return false // fail-closed: no identity → no write (admin flag alone is not an identity)
  const normalizedBaseId = typeof baseId === 'string' ? baseId.trim() : ''
  if (!normalizedBaseId || isAssignmentResultsStorageId(normalizedBaseId)) return false
  if (await isApprovalProjectionBase(query, normalizedBaseId) || isElearningProjectionBaseIdCandidate(normalizedBaseId)) return false

  if (isMultiOrgStrict() && !(await isBaseInsideFence(query, normalizedBaseId, access))) return false
  if (!access.isAdminRole) return resolveBaseWritableInsideFence(normalizedUserId, query, normalizedBaseId)

  // Admin arm: existence + liveness only (no grant / owner lookup). A missing / soft-deleted target base is not
  // writable by ANYONE — the same read `resolveBaseWritable` resolves first, so the two arms refuse identically here.
  const baseRes = await query(
    'SELECT id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL',
    [normalizedBaseId],
  )
  return baseRes.rows.length > 0
}
