import { createHash } from 'node:crypto'

import type { QueryFn } from './permission-service'
import { arePullColumnsLocked } from './plm-row-delete-guard'
import { getObjectSheetId } from './provisioning'
import { assertSheetLiveForUpdate } from './sheet-liveness'

export type RecoveryArchiveSheetScopeState =
  | 'base' // the base already names a workspace; nothing to confirm
  | 'enabled'
  | 'invalid' // confirmed once, but the base or the registration changed since
  | 'available'
  | 'unsupported'
  | 'unlocked' // registered, but its PLM columns are not locked, so recovery could rewrite them

export type RecoveryArchiveSheetScopeErrorCode =
  | 'RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED'
  | 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED'
  | 'RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED'
  | 'RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED'

export class RecoveryArchiveSheetScopeError extends Error {
  constructor(readonly code: RecoveryArchiveSheetScopeErrorCode) {
    super(code)
    this.name = 'RecoveryArchiveSheetScopeError'
  }
}

export type RecoveryArchiveSheetScopeActor = {
  readonly sheetId: string
  readonly actorId: string
  /** Tenant of the verified session. When present it must be the tenant the sheet is registered for. */
  readonly tenantId?: string
  readonly authorize: (query: QueryFn) => Promise<boolean>
}

type Registration = { tenantId: string; projectId: string; objectId: string }

export function isRecoveryArchiveSheetScopeSetupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED === 'true'
}

const REGISTRATION_SQL = `SELECT t.tenant_id, t.project_no, r.project_id, r.object_id
  FROM public.integration_stock_prep_project_target t
  JOIN public.plugin_multitable_object_registry r ON r.sheet_id = t.sheet_id AND r.object_id = t.object_id
 WHERE t.sheet_id = $1 AND t.status = 'active' AND r.plugin_name = 'plugin-integration-core'`

/** The tenant is derived from the two registrations agreeing with each other and with the sheet id. */
async function readRegistration(query: QueryFn, sheetId: string, lock: boolean): Promise<Registration | null> {
  const result = await query(lock ? `${REGISTRATION_SQL} FOR SHARE OF t, r` : REGISTRATION_SQL, [sheetId])
  const row = result.rows[0] as Record<'tenant_id' | 'project_no' | 'project_id' | 'object_id', unknown> | undefined
  if (result.rows.length !== 1 || !row) return null
  const { tenant_id: tenantId, project_no: projectNo, project_id: projectId, object_id: objectId } = row
  if (typeof tenantId !== 'string' || !tenantId || tenantId !== tenantId.trim() || typeof projectNo !== 'string') return null
  const projectHash = createHash('sha256').update(`${tenantId}:${projectNo}`).digest('hex').slice(0, 24)
  if (projectId !== `${tenantId}:integration-core`
    || objectId !== `plm_stock_preparation_sandbox_p_${projectHash}`
    || getObjectSheetId(projectId, objectId) !== sheetId) return null
  return { tenantId, projectId, objectId }
}

async function resolveWorkspace(query: QueryFn, sheetId: string): Promise<unknown> {
  const result = await query('SELECT stock_prep_archive_scope.sheet_workspace($1) AS workspace_id', [sheetId])
  return (result.rows[0] as { workspace_id?: unknown } | undefined)?.workspace_id ?? null
}

async function readPullColumnsLocked(query: QueryFn, sheetId: string): Promise<boolean> {
  const fields = await query('SELECT id, property FROM public.meta_fields WHERE sheet_id = $1', [sheetId])
  return arePullColumnsLocked(fields.rows as Array<{ id: unknown; property: unknown }>)
}

export async function readRecoveryArchiveSheetScope(
  query: QueryFn,
  actor: RecoveryArchiveSheetScopeActor,
): Promise<RecoveryArchiveSheetScopeState> {
  if (!(await actor.authorize(query))) throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED')
  const confirmed = await query('SELECT 1 FROM public.stock_prep_archive_sheet_scopes WHERE sheet_id = $1', [actor.sheetId])
  if (await resolveWorkspace(query, actor.sheetId) !== null) return confirmed.rows.length === 1 ? 'enabled' : 'base'
  if (confirmed.rows.length !== 0) return 'invalid'
  const registration = await readRegistration(query, actor.sheetId, false)
  if (!registration || (actor.tenantId && actor.tenantId !== registration.tenantId)) return 'unsupported'
  return await readPullColumnsLocked(query, actor.sheetId) ? 'available' : 'unlocked'
}

/** Must run in one transaction. Repeating a confirmed sheet changes nothing and writes no second audit row. */
export async function enableRecoveryArchiveSheetScope(
  query: QueryFn,
  actor: RecoveryArchiveSheetScopeActor,
): Promise<{ created: boolean }> {
  const { sheetId, actorId } = actor
  const registration = await readRegistration(query, sheetId, true)
  await assertSheetLiveForUpdate(query, sheetId)
  // Judge authority after the locks, so a revocation that committed while this waited is seen.
  if (!(await actor.authorize(query))) throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED')
  if (!registration) throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED')
  if (actor.tenantId && actor.tenantId !== registration.tenantId) {
    throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED')
  }

  // The sheet row is locked above, so its base cannot change before this commits.
  const sheet = await query('SELECT base_id FROM public.meta_sheets WHERE id = $1 AND system_kind IS NULL', [sheetId])
  const baseId = (sheet.rows[0] as { base_id?: unknown } | undefined)?.base_id
  const base = await query(
    `SELECT id FROM public.meta_bases
      WHERE id = $1 AND deleted_at IS NULL AND workspace_id IS NULL
      FOR SHARE`,
    [baseId ?? null],
  )
  if (base.rows.length !== 1 || typeof baseId !== 'string') {
    throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED')
  }

  if (!(await readPullColumnsLocked(query, sheetId))) {
    throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED')
  }

  const inserted = await query(
    `INSERT INTO public.stock_prep_archive_sheet_scopes
       (sheet_id, base_id, project_id, object_id, workspace_id, enabled_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (sheet_id) DO NOTHING
     RETURNING sheet_id`,
    [sheetId, baseId, registration.projectId, registration.objectId, registration.tenantId, actorId],
  )
  if (await resolveWorkspace(query, sheetId) !== registration.tenantId) {
    throw new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED')
  }
  if (inserted.rows.length === 0) return { created: false }

  await query(
    `INSERT INTO operation_audit_logs (actor_id, actor_type, action, resource_type, resource_id)
     VALUES ($1, 'user', 'stock_prep.archive_scope.enable', 'meta_sheet', $2)`,
    [actorId, sheetId],
  )
  return { created: true }
}
