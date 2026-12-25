import type { Request, Response, Router } from 'express'
import { z } from 'zod'

import {
  isRecoveryArchiveSheetScopeSetupEnabled,
  RecoveryArchiveSheetScopeError,
  type RecoveryArchiveSheetScopeActor,
  type RecoveryArchiveSheetScopeState,
} from '../multitable/recovery-archive-sheet-scope'
import { SheetNotLiveError } from '../multitable/sheet-liveness'

// Platform administrators only. The body repeats the sheet id as the explicit confirmation; the tenant is
// never accepted from the caller.
const ENABLE_BODY_SCHEMA = z.object({ confirmSheetId: z.string().min(1) }).strict()

export type RecoveryArchiveSheetScopeContextResolution =
  | { readonly ok: true; readonly context: RecoveryArchiveSheetScopeActor }
  | {
      readonly ok: false
      readonly status: 401 | 403 | 404
      readonly code: 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND'
    }

export interface RecoveryArchiveSheetScopeRouteDependencies {
  readonly resolveContext: (req: Request, sheetId: string) => Promise<RecoveryArchiveSheetScopeContextResolution>
  readonly service: {
    readonly read: (context: RecoveryArchiveSheetScopeActor) => Promise<RecoveryArchiveSheetScopeState>
    readonly enable: (context: RecoveryArchiveSheetScopeActor) => Promise<{ created: boolean }>
  }
}

const MESSAGES = {
  VALIDATION_ERROR: 'Request shape is invalid.',
  UNAUTHENTICATED: 'Authentication required.',
  FORBIDDEN: 'Insufficient permissions.',
  NOT_FOUND: 'Sheet not found.',
  INTERNAL_ERROR: 'Archive scope request failed.',
  RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED: 'Archive scope setup is disabled.',
  RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED: 'Only a registered stock-preparation project sheet can be enabled.',
  RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED: 'The sheet moved or its registration changed after it was enabled.',
  RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED: 'The PLM columns of this sheet are not locked yet; run its options sync first.',
} as const

export function registerRecoveryArchiveSheetScopeRoutes(
  router: Router,
  dependencies: RecoveryArchiveSheetScopeRouteDependencies,
): void {
  router.get('/sheets/:sheetId/recovery-archive/scope', async (req, res) => {
    if (Object.keys(req.query).length !== 0) return sendError(res, 400, 'VALIDATION_ERROR')
    const context = await resolveContext(req, res, dependencies)
    if (!context) return
    if (!isRecoveryArchiveSheetScopeSetupEnabled()) {
      return sendError(res, 503, 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED')
    }
    try {
      return res.json({ ok: true, data: { state: await dependencies.service.read(context) } })
    } catch (error) {
      return sendServiceError(res, error)
    }
  })

  router.post('/sheets/:sheetId/recovery-archive/scope', async (req, res) => {
    const parsed = ENABLE_BODY_SCHEMA.safeParse(req.body)
    if (!parsed.success || parsed.data.confirmSheetId !== req.params.sheetId || Object.keys(req.query).length !== 0) {
      return sendError(res, 400, 'VALIDATION_ERROR')
    }
    const context = await resolveContext(req, res, dependencies)
    if (!context) return
    if (!isRecoveryArchiveSheetScopeSetupEnabled()) {
      return sendError(res, 503, 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED')
    }
    try {
      const { created } = await dependencies.service.enable(context)
      return res.status(created ? 201 : 200).json({ ok: true, data: { state: 'enabled', created } })
    } catch (error) {
      return sendServiceError(res, error)
    }
  })
}

async function resolveContext(
  req: Request,
  res: Response,
  dependencies: RecoveryArchiveSheetScopeRouteDependencies,
): Promise<RecoveryArchiveSheetScopeActor | null> {
  const sheetId = typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
  if (!sheetId) {
    sendError(res, 400, 'VALIDATION_ERROR')
    return null
  }
  try {
    const resolved = await dependencies.resolveContext(req, sheetId)
    if (resolved.ok === true) return resolved.context
    sendError(res, resolved.status, resolved.code)
    return null
  } catch {
    sendError(res, 500, 'INTERNAL_ERROR')
    return null
  }
}

function sendServiceError(res: Response, error: unknown) {
  if (error instanceof SheetNotLiveError) return sendError(res, 404, 'NOT_FOUND')
  if (!(error instanceof RecoveryArchiveSheetScopeError)) return sendError(res, 500, 'INTERNAL_ERROR')
  if (error.code === 'RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED') return sendError(res, 403, 'FORBIDDEN')
  return sendError(res, 409, error.code)
}

function sendError(res: Response, status: number, code: keyof typeof MESSAGES) {
  return res.status(status).json({ ok: false, error: { code, message: MESSAGES[code] } })
}
