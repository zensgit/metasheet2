/**
 * #7094 S1a — sheet ↔ approval-flow links and the idempotent batch launch.
 *
 * Mounted under `/api/multitable` like every sibling multitable route (record approvals, copy sheet, button):
 *
 *   GET  /api/multitable/sheets/:sheetId/approval-flows                 → { ok, data: { flows } }
 *   PUT  /api/multitable/sheets/:sheetId/approval-flows   body { flows: [{ templateId, positionFieldMap? }] }
 *        full replace, array order = display order
 *   POST /api/multitable/sheets/:sheetId/approval-launches body { templateId, rowIds[], clientRequestId }
 *        201 { launch, replayed: false } on the first request; 200 { launch, replayed: true } on a replay
 *   GET  /api/multitable/sheets/:sheetId/approval-launches/:launchId    → { ok, data: { launch } }
 *   GET  /api/multitable/sheets/:sheetId/approval-flows/launchable      → { ok, data: { flows } }  (S1b, sheet canRead)
 *
 * GATES (each fail-closed, each refusal values-free; every handler opens with the shared sheet gate —
 * `resolveSheetCapabilities` → capability 403 → liveness 404, the pair
 * tests/unit/multitable-sheet-liveness-closure-all-routes.guard.test.ts proves on every sheet route):
 *   - links (GET and PUT): `canManageAutomation && canManageSheetAccess` — the SAME pair the existing
 *     sheet ↔ approval-template binding route requires (automation.ts `POST /sheets/:sheetId/automations/fwb/confirm`).
 *     PUT additionally needs every template readable by the admin (`approvals:read` + visibility) and
 *     published, positions naming handler seats of the published graph, and fields of THIS sheet.
 *   - launch: sheet `canRead`, then `approvals:write` from the DATABASE (`loadAuthorizedApprovalActor`,
 *     the loader record-level submit and the automation bridge use), then the service's step A re-reads
 *     sheet / rows / row-level deny under the record-link lock order. createApproval re-checks
 *     `approvals:write` and template visibility on its own transaction.
 *   - launch read: sheet `canRead`; the launch must belong to THIS sheet; denied rows are omitted.
 *
 * Scope never comes from a header: the sheet id in the path is the only scope input, and base /
 * workspace are derived from it inside the service's transactions.
 */

import { Router, type Request, type Response } from 'express'
import { z } from 'zod'

import { Logger } from '../core/logger'
import { poolManager } from '../integration/db/connection-pool'
import { loadAuthorizedApprovalActor } from '../multitable/automation-approval-bridge-service'
import { resolveSheetCapabilities, type QueryFn } from '../multitable/permission-service'
import { sendForbidden, sendSheetNotLive } from '../multitable/sheet-refusals'
import { ApprovalProductService } from '../services/ApprovalProductService'
import {
  SHEET_APPROVAL_LAUNCH_LIMITS,
  SheetApprovalLaunchError,
  getSheetApprovalLaunch,
  launchSheetApproval,
  listLaunchableSheetApprovalFlows,
  listSheetApprovalFlows,
  replaceSheetApprovalFlows,
  type SheetApprovalFlowInput,
  type SheetApprovalPosition,
  type TransactionRunner,
} from '../services/SheetApprovalLaunchService'

const logger = new Logger('SheetApprovalLaunchRoutes')

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const POSITION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/
const ERROR_CODE_RE = /^[A-Z0-9_]{1,80}$/

const templateIdSchema = z.string().trim().regex(UUID_RE)

const positionSchema = z.object({
  seatLabel: z.string().trim().min(1).max(64),
  nodeKey: z.string().trim().min(1).max(200),
  sourceIndex: z.number().int().min(0).max(99),
  requiredFieldIds: z.array(z.string().trim().min(1).max(200))
    .max(SHEET_APPROVAL_LAUNCH_LIMITS.maxRequiredFieldsPerPosition)
    .default([]),
}).strict()

const flowsBodySchema = z.object({
  flows: z.array(z.object({
    templateId: templateIdSchema,
    positionFieldMap: z.record(z.string().regex(POSITION_KEY_RE), positionSchema).default({}),
  }).strict()).max(SHEET_APPROVAL_LAUNCH_LIMITS.maxFlows),
}).strict()

const launchBodySchema = z.object({
  templateId: templateIdSchema,
  rowIds: z.array(z.string().trim().min(1).max(200)).min(1).max(SHEET_APPROVAL_LAUNCH_LIMITS.maxRows),
  clientRequestId: z.string().trim().min(1).max(200),
}).strict()

function fail(res: Response, status: number, code: string, message: string, details?: Record<string, unknown>): Response {
  return res.status(status).json({ ok: false, error: { code, message, ...(details ? { details } : {}) } })
}

function sheetIdOf(req: Request): string {
  return typeof req.params.sheetId === 'string' ? req.params.sheetId.trim() : ''
}

function dedupe(ids: string[]): string[] {
  return Array.from(new Set(ids))
}

function poolQuery(): QueryFn {
  const pool = poolManager.get()
  return pool.query.bind(pool) as QueryFn
}

function poolTransactionRunner(): TransactionRunner {
  const pool = poolManager.get()
  return <T>(fn: (query: QueryFn) => Promise<T>) =>
    pool.transaction(async (client) => fn(((sql: string, params?: unknown[]) => client.query(sql, params)) as QueryFn))
}

/**
 * Service refusals answer their own coded body; a createApproval refusal keeps its 4xx status and code
 * (never its message, which may name template-authored keys); anything else is a values-free 500/502.
 */
function respondError(res: Response, error: unknown, label: string, fallbackMessage: string): Response {
  if (error instanceof SheetApprovalLaunchError) {
    if (error.statusCode === 404 && error.code === 'NOT_FOUND') return sendSheetNotLive(res, 'absent')
    return fail(res, error.statusCode, error.code, error.message, error.details)
  }
  const status = typeof (error as { statusCode?: unknown })?.statusCode === 'number' ? (error as { statusCode: number }).statusCode : null
  if (status !== null && status >= 400 && status < 500) {
    const rawCode = (error as { code?: unknown }).code
    const code = typeof rawCode === 'string' && ERROR_CODE_RE.test(rawCode) ? rawCode : 'APPROVAL_CREATE_REJECTED'
    return fail(res, status, code, 'Approval creation was rejected')
  }
  logger.error(`[${label}] failed`, error instanceof Error ? new Error(error.name) : undefined)
  return fail(res, 500, 'INTERNAL_ERROR', fallbackMessage)
}

export interface SheetApprovalLaunchRouteDeps {
  approvalProductService?: Pick<ApprovalProductService, 'createApproval'>
}

export function createSheetApprovalLaunchRoutes(deps: SheetApprovalLaunchRouteDeps = {}): Router {
  const router = Router()
  const approvals = deps.approvalProductService ?? new ApprovalProductService()

  router.get('/sheets/:sheetId/approval-flows', async (req: Request, res: Response) => {
    const sheetId = sheetIdOf(req)
    if (!sheetId) return fail(res, 400, 'VALIDATION_ERROR', 'sheetId is required')
    try {
      const query = poolQuery()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
      if (!access.userId) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      if (!capabilities.canManageAutomation || !capabilities.canManageSheetAccess) return sendForbidden(res)
      if (sheetLiveness !== 'live') return sendSheetNotLive(res, sheetLiveness)

      const flows = await listSheetApprovalFlows(query, sheetId, access.userId)
      return res.json({ ok: true, data: { flows } })
    } catch (error) {
      return respondError(res, error, 'sheet.approval.flows.list', 'Failed to list the linked approval flows')
    }
  })

  router.put('/sheets/:sheetId/approval-flows', async (req: Request, res: Response) => {
    const sheetId = sheetIdOf(req)
    const parsed = flowsBodySchema.safeParse(req.body ?? {})
    if (!sheetId || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'flows must be a list of { templateId, positionFieldMap }')
    const flows: SheetApprovalFlowInput[] = parsed.data.flows.map((flow) => ({
      templateId: String(flow.templateId).toLowerCase(),
      positionFieldMap: Object.fromEntries(
        Object.entries(flow.positionFieldMap ?? {}).map(([key, position]): [string, SheetApprovalPosition] => [key, {
          seatLabel: String(position.seatLabel),
          nodeKey: String(position.nodeKey),
          sourceIndex: Number(position.sourceIndex),
          requiredFieldIds: dedupe(position.requiredFieldIds ?? []),
        }]),
      ),
    }))
    if (new Set(flows.map((flow) => flow.templateId)).size !== flows.length) {
      return fail(res, 400, 'VALIDATION_ERROR', 'Each approval template may be linked once')
    }
    if (flows.some((flow) => Object.keys(flow.positionFieldMap).length > SHEET_APPROVAL_LAUNCH_LIMITS.maxPositions)) {
      return fail(res, 400, 'VALIDATION_ERROR', 'Too many positions')
    }
    try {
      const query = poolQuery()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
      if (!access.userId) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      if (!capabilities.canManageAutomation || !capabilities.canManageSheetAccess) return sendForbidden(res)
      if (sheetLiveness !== 'live') return sendSheetNotLive(res, sheetLiveness)

      const saved = await replaceSheetApprovalFlows(poolTransactionRunner(), { sheetId, actorId: access.userId, flows })
      return res.json({ ok: true, data: { flows: saved } })
    } catch (error) {
      return respondError(res, error, 'sheet.approval.flows.replace', 'Failed to save the linked approval flows')
    }
  })

  router.post('/sheets/:sheetId/approval-launches', async (req: Request, res: Response) => {
    const sheetId = sheetIdOf(req)
    const parsed = launchBodySchema.safeParse(req.body ?? {})
    if (!sheetId || !parsed.success) {
      return fail(res, 400, 'VALIDATION_ERROR', 'templateId, rowIds and clientRequestId are required')
    }
    try {
      const query = poolQuery()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
      if (!access.userId) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      if (!capabilities.canRead) return sendForbidden(res)
      if (sheetLiveness !== 'live') return sendSheetNotLive(res, sheetLiveness)

      // approvals:write from the DATABASE, before any lock or claim (createApproval re-checks it itself).
      let actor
      try {
        actor = await loadAuthorizedApprovalActor(access.userId)
      } catch {
        return fail(res, 403, 'SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED', 'Insufficient permissions')
      }

      const result = await launchSheetApproval(
        {
          query,
          runInTransaction: poolTransactionRunner(),
          createApproval: async (request, createActor) => {
            const created = await approvals.createApproval(request as never, createActor as never)
            return {
              id: created.id,
              templateVersionId: created.templateVersionId ?? null,
              publishedDefinitionId: created.publishedDefinitionId ?? null,
            }
          },
        },
        {
          sheetId,
          templateId: parsed.data.templateId.toLowerCase(),
          rowIds: dedupe(parsed.data.rowIds),
          clientRequestId: parsed.data.clientRequestId,
          actor,
        },
      )
      return res.status(result.replayed ? 200 : 201).json({ ok: true, data: result })
    } catch (error) {
      return respondError(res, error, 'sheet.approval.launch', 'Failed to launch the approval flow')
    }
  })

  router.get('/sheets/:sheetId/approval-launches/:launchId', async (req: Request, res: Response) => {
    const sheetId = sheetIdOf(req)
    const launchId = typeof req.params.launchId === 'string' ? req.params.launchId.trim() : ''
    if (!sheetId || !launchId) return fail(res, 400, 'VALIDATION_ERROR', 'sheetId and launchId are required')
    try {
      const query = poolQuery()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
      if (!access.userId) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      if (!capabilities.canRead) return sendForbidden(res)
      if (sheetLiveness !== 'live') return sendSheetNotLive(res, sheetLiveness)

      const launch = await getSheetApprovalLaunch(query, {
        sheetId,
        launchId,
        viewerUserId: access.userId,
        viewerIsAdmin: access.isAdminRole,
      })
      return res.json({ ok: true, data: { launch } })
    } catch (error) {
      return respondError(res, error, 'sheet.approval.launch.read', 'Failed to read the launch')
    }
  })

  // #7094 S1b — the launch dialog's picker. Same gate as POST …/approval-launches up to its approvals:write
  // step (sheet canRead → 403, liveness → 404); the service leaves out unpublished and invisible templates.
  // approvals:write is NOT required to list (the POST still refuses without it).
  router.get('/sheets/:sheetId/approval-flows/launchable', async (req: Request, res: Response) => {
    const sheetId = sheetIdOf(req)
    if (!sheetId) return fail(res, 400, 'VALIDATION_ERROR', 'sheetId is required')
    try {
      const query = poolQuery()
      const { access, capabilities, sheetLiveness } = await resolveSheetCapabilities(req, query, sheetId)
      if (!access.userId) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      if (!capabilities.canRead) return sendForbidden(res)
      if (sheetLiveness !== 'live') return sendSheetNotLive(res, sheetLiveness)

      const flows = await listLaunchableSheetApprovalFlows(query, sheetId, access.userId)
      return res.json({ ok: true, data: { flows } })
    } catch (error) {
      return respondError(res, error, 'sheet.approval.flows.launchable', 'Failed to list the launchable approval flows')
    }
  })

  return router
}
