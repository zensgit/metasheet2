import type { Request } from 'express'

import { deriveCanManageFields } from './manage-schema-permission'
import { deriveCanSubmitApproval } from './submit-approval-permission'
import { isAdmin, listUserPermissions } from '../rbac/service'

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

export type MultitableFieldPermission = {
  visible: boolean
  readOnly: boolean
}

export type MultitableViewPermission = {
  canAccess: boolean
  canConfigure: boolean
  canDelete: boolean
}

export type MultitableRowActions = {
  canEdit: boolean
  canDelete: boolean
  canComment: boolean
  /** R-66 (plm-row-delete-guard.ts): set only where `canDelete` was turned false because the row is a PLM row the
   *  stock-preparation pull maintains — the web shows the delete entry disabled with the reason. Absent elsewhere. */
  deleteBlockedReason?: 'plm_row'
  /** 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.7, OQ3): set only on a row satisfying M, on GET /view and
   *  GET /records/:id, for EVERY actor who can read the row (the grid's 「人工补充」 label). A display mark only —
   *  editing controls are gated on /context's `stockPreparationManualRows` block, never on this. Absent elsewhere. */
  manualSupplement?: true
}

export function normalizePermissionCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
}

export type ResolvedRequestAccess = {
  userId: string
  permissions: string[]
  isAdminRole: boolean
  authenticatedTenantId?: string
  /** Work without a session: the organization of the object it was started on (src/org/object-org.ts reads it, nothing else). */
  actingOrgId?: string
}

/** Same actor as the permission resolver, without starting an RBAC lookup. */
export function requestAccessUserId(req: Request): string {
  return req.user?.id?.toString() ??
    req.user?.sub?.toString() ??
    req.user?.userId?.toString() ??
    ''
}

export async function resolveRequestAccess(
  req: Request,
  runQuery?: typeof import('../db/pg').query,
): Promise<ResolvedRequestAccess> {
  const userId = requestAccessUserId(req)
  const tokenRoles = normalizePermissionCodes(req.user?.roles)
  const tokenPerms = normalizePermissionCodes(req.user?.perms)
  const resolvedPermissions = normalizePermissionCodes(
    (req.user as { permissions?: unknown } | undefined)?.permissions,
  )
  const role = typeof req.user?.role === 'string' ? req.user.role.trim() : ''
  const isAdminRole = role === 'admin' || tokenRoles.includes('admin')
  const directPermissions = tokenPerms.length > 0 ? tokenPerms : resolvedPermissions
  const authenticatedTenantId = typeof req.authenticatedTenantId === 'string'
    ? req.authenticatedTenantId.trim()
    : ''
  const tenant = authenticatedTenantId ? { authenticatedTenantId } : {}
  if (!userId) {
    return { userId, permissions: directPermissions, isAdminRole, ...tenant }
  }

  if (isAdminRole) {
    return { userId, permissions: directPermissions, isAdminRole: true, ...tenant }
  }

  if (directPermissions.length > 0) {
    return { userId, permissions: directPermissions, isAdminRole: false, ...tenant }
  }

  return {
    userId,
    permissions: runQuery ? await listUserPermissions(userId, runQuery) : await listUserPermissions(userId),
    isAdminRole: runQuery ? await isAdmin(userId, runQuery) : await isAdmin(userId),
    ...tenant,
  }
}

export function hasPermission(permissions: string[], code: string): boolean {
  if (permissions.includes(code)) return true
  const [resource] = code.split(':')
  return permissions.includes(`${resource}:*`) || permissions.includes('*:*')
}

export function deriveCapabilities(
  permissions: string[],
  isAdminRole: boolean,
): MultitableCapabilities {
  const canRead =
    isAdminRole ||
    hasPermission(permissions, 'multitable:read') ||
    hasPermission(permissions, 'multitable:write')
  const canWrite = isAdminRole || hasPermission(permissions, 'multitable:write')
  // SCHEMA MANAGEMENT IS NOT RECORD WRITING. `canManageFields` no longer rides on `canWrite`: it needs
  // its own `multitable:manage-schema` code (zero automatic holders; admin satisfies it via isAdminRole).
  // See multitable/manage-schema-permission.ts for the live-deployment defect, the transition switch
  // MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA (owner-gated, default OFF, a REGRESSION while on),
  // and why the sibling capabilities below are deliberately left alone.
  const canManageFields = deriveCanManageFields(permissions, isAdminRole, hasPermission)
  const canManageSheetAccess =
    isAdminRole || hasPermission(permissions, 'multitable:share')
  const canComment =
    isAdminRole ||
    hasPermission(permissions, 'comments:write') ||
    hasPermission(permissions, 'comments:read')
  const canManageAutomation =
    isAdminRole ||
    hasPermission(permissions, 'workflow:all') ||
    hasPermission(permissions, 'workflow:write') ||
    hasPermission(permissions, 'workflow:create') ||
    hasPermission(permissions, 'workflow:execute')
  // Record-level submit-for-approval: its OWN code, never implied by write/automation. Shared helper so
  // this file and its sheet-capabilities.ts clone cannot drift apart.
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

export function deriveFieldPermissions(
  fields: Array<{ id: string }>,
  capabilities: MultitableCapabilities,
  opts?: { hiddenFieldIds?: string[]; allowCreateOnly?: boolean },
): Record<string, MultitableFieldPermission> {
  const hiddenFieldIds = new Set(opts?.hiddenFieldIds ?? [])
  const readOnly = opts?.allowCreateOnly
    ? !capabilities.canCreateRecord
    : !capabilities.canEditRecord
  return Object.fromEntries(
    fields.map((field) => [
      field.id,
      {
        visible: !hiddenFieldIds.has(field.id),
        readOnly,
      },
    ]),
  )
}

export function deriveViewPermissions(
  views: Array<Pick<MultitableViewPermission & { id: string }, 'id'>>,
  capabilities: MultitableCapabilities,
): Record<string, MultitableViewPermission> {
  return Object.fromEntries(
    views.map((view) => [
      view.id,
      {
        canAccess: capabilities.canRead,
        canConfigure: capabilities.canManageViews,
        canDelete: capabilities.canManageViews,
      },
    ]),
  )
}

export function deriveRowActions(
  capabilities: MultitableCapabilities,
): MultitableRowActions {
  return {
    canEdit: capabilities.canEditRecord,
    canDelete: capabilities.canDeleteRecord,
    canComment: capabilities.canComment,
  }
}
