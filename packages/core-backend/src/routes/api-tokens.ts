/**
 * API Token, Webhook, and DingTalk group destination REST routes.
 */

import { isMultiOrgStrict } from '../org/multi-org-mode'
import { listPage, pageOf } from '../util/response'
import { membershipAtHomeSql, namedOrgId } from '../org/org-membership-at-home'
import { actingOrgOf, requireActingOrg } from '../org/acting-org'
import { isSheetInsideFence } from '../org/object-org'
import { CrossOrgReferenceError } from '../org/reference-wall'
import type { NextFunction, Request, Response } from 'express'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/db'
import { Logger } from '../core/logger'
import { query } from '../db/pg'
import { authService } from '../auth/AuthService'
import { apiTokenBearer, StrictCredentialChainError } from '../auth/strict-credential-chain'
import { classifyVerifiedSessionPayload } from '../auth/strict-dingtalk-entry'
import { authenticate } from '../middleware/auth'
import { ApiTokenService } from '../multitable/api-token-service'
import {
  ApiTokenIssuanceError,
  issuanceAuthenticationChanged,
  issuanceCredentialFromSessionClaims,
  type ApiTokenIssuanceCredential,
} from '../multitable/api-token-issuance'
import { ALL_API_TOKEN_SCOPES } from '../multitable/api-tokens'
import { DingTalkGroupDestinationService } from '../multitable/dingtalk-group-destination-service'
import { toDingTalkGroupDeliveryListItem, toDingTalkGroupDestinationResponse } from '../multitable/dingtalk-group-destination-response'
import { resolveSheetCapabilitiesForUser } from '../multitable/sheet-capabilities'
import { loadSheetLiveness, type SheetLiveness } from '../multitable/sheet-liveness'
import { sendSheetNotLive } from '../multitable/sheet-refusals'
import { isHiddenSystemSheet } from '../multitable/system-sheet-predicate'
import { authorizeWebhookOwnerCurrentAccess, WEBHOOK_CHECK_FAILED } from '../multitable/webhook-delivery-authority'
import { planWebhookUpdate, WebhookService } from '../multitable/webhook-service'
import {
  CreateWebhookSchema,
  UpdateWebhookSchema,
  type WebhookDelivery,
} from '../multitable/webhooks'

const logger = new Logger('ApiTokenRoutes')

const apiTokenService = new ApiTokenService(db)
const webhookService = new WebhookService(db)
const dingTalkGroupDestinationService = new DingTalkGroupDestinationService(db)

const tokenListPaths = ['/api/multitable/api-tokens', '/api/multitable/tokens']
const tokenItemPaths = ['/api/multitable/api-tokens/:id', '/api/multitable/tokens/:id']
const tokenRotatePaths = ['/api/multitable/api-tokens/:id/rotate', '/api/multitable/tokens/:id/rotate']
const webhookPaths = ['/api/multitable/webhooks', '/api/multitable/webhooks/:id', '/api/multitable/webhooks/:id/deliveries']
const dingTalkGroupPaths = [
  '/api/multitable/dingtalk-groups',
  '/api/multitable/dingtalk-groups/:id',
  '/api/multitable/dingtalk-groups/:id/deliveries',
  '/api/multitable/dingtalk-groups/:id/test-send',
]

/** Webhooks and group destinations belong to an organization: strict mode asks the session for one before any route. */
function requireStrictActingOrg(req: Request, res: Response, next: NextFunction): void {
  if (isMultiOrgStrict() && !requireActingOrg(req, res)) return
  next()
}

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.enum(ALL_API_TOKEN_SCOPES as [string, ...string[]])).min(1),
  expiresAt: z.string().datetime().optional(),
  // OAPI-4a per-base/sheet least-privilege scope (opt-in). Omitted/empty → unscoped (creator-wide).
  baseIds: z.array(z.string().min(1)).optional(),
  sheetIds: z.array(z.string().min(1)).optional(),
})

const CreateDingTalkGroupSchema = z.object({
  name: z.string().min(1).max(100),
  webhookUrl: z.string().url(),
  secret: z.string().optional(),
  enabled: z.boolean().optional(),
  scope: z.enum(['private', 'sheet', 'org']).optional(),
  sheetId: z.string().optional(),
  orgId: z.string().optional(),
})

const UpdateDingTalkGroupSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  webhookUrl: z.string().url().optional(),
  secret: z.string().optional(),
  enabled: z.boolean().optional(),
})

const DingTalkGroupTestSendSchema = z.object({
  subject: z.string().min(1).max(100).optional(),
  content: z.string().min(1).max(4000).optional(),
})

function getSheetId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** A whole number: the database refuses any other LIMIT. */
function historyLimit(value: unknown): number {
  return Math.min(Math.max(Math.trunc(Number(value)) || 50, 1), 200)
}

function getOrgId(value: unknown): string {
  return namedOrgId(value) ?? ''
}

function isAdminRequest(req: Request): boolean {
  const user = req.user as Record<string, unknown> | undefined
  const role = typeof user?.role === 'string' ? user.role.trim() : ''
  const roles = Array.isArray(user?.roles) ? user.roles.map((value) => String(value).trim()) : []
  const permissions = [
    ...(Array.isArray(user?.permissions) ? user.permissions : []),
    ...(Array.isArray(user?.perms) ? user.perms : []),
  ].map((value) => String(value).trim())
  return Boolean(user?.isAdmin || user?.is_admin)
    || role === 'admin'
    || roles.includes('admin')
    || permissions.includes('*')
    || permissions.includes('admin')
    || permissions.includes('dingtalk:admin')
}

function rejectMixedScope(res: Response, sheetId: string, orgId: string): boolean {
  if (!sheetId || !orgId) return false
  res.status(400).json({
    ok: false,
    error: { code: 'VALIDATION_ERROR', message: 'sheetId and orgId cannot be used together' },
  })
  return true
}

function rejectInvalidDingTalkGroupScope(
  res: Response,
  scope: 'private' | 'sheet' | 'org' | undefined,
  sheetId: string,
  orgId: string,
): boolean {
  if (scope === 'private' && (sheetId || orgId)) {
    res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'private DingTalk group destinations cannot include sheetId or orgId' },
    })
    return true
  }
  if (scope === 'sheet' && !sheetId) {
    res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'sheetId is required for sheet-scoped DingTalk group destinations' },
    })
    return true
  }
  if (scope === 'org' && !orgId) {
    res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'orgId is required for organization DingTalk group destinations' },
    })
    return true
  }
  return false
}

// Same shape rule as automation-service `describeLookupError`: only an identifier-shaped driver code
// (SQLSTATE such as `57P01`, errno such as `ECONNREFUSED`) is logged; anything else is 'unknown'.
const CHECK_ERROR_CODE_SHAPE = /^[0-9A-Z_]{2,32}$/
function describeCheckErrorCode(err: unknown): string {
  const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && CHECK_ERROR_CODE_SHAPE.test(code) ? code : 'unknown'
}

/**
 * Sheet-bound outbound destination access (DingTalk group destinations and subscription webhooks): the
 * caller must be able to manage automation on the sheet, then the sheet must be live. Subscription webhooks
 * additionally require read access (checked with the capability) and refuse hidden system sheets (checked
 * after liveness). Check failures answer a values-free 500.
 */
async function requireSheetOutboundDestinationAccess(
  req: Request,
  res: Response,
  userId: string,
  sheetId: string,
  options: { requireRead: boolean; refuseHiddenSystemSheet: boolean; namedInBody?: boolean },
): Promise<boolean> {
  if (!sheetId) {
    res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'sheetId is required' } })
    return false
  }
  let canManageAutomation: boolean
  let canRead: boolean
  let inside: boolean
  try {
    const org = { authenticatedTenantId: sessionOrgIdOf(req) }
    const [{ capabilities }, insideFence] = await Promise.all([
      isMultiOrgStrict()
        ? resolveSheetCapabilitiesForUser(query, sheetId, userId, org.authenticatedTenantId)
        : resolveSheetCapabilitiesForUser(query, sheetId, userId),
      isSheetInsideFence(query, sheetId, org),
    ])
    inside = insideFence
    canManageAutomation = capabilities.canManageAutomation
    canRead = capabilities.canRead
  } catch (err) {
    // FAIL CLOSED with a handled, values-free 500: previously a throw here was an unhandled
    // rejection on the read routes (request hung under Express 4) and echoed the raw driver
    // message through serviceErrorResponse on the write routes.
    logger.error(`DingTalk group sheet capability lookup failed (code=${describeCheckErrorCode(err)})`)
    res.status(500).json({
      ok: false,
      error: { code: 'SHEET_ACCESS_CHECK_FAILED', message: 'Failed to resolve sheet access' },
    })
    return false
  }
  if (!canManageAutomation) {
    // Strict mode: outside the organization fence there is no such sheet, so no authority over it to refuse.
    if (!inside && options.namedInBody) throw new CrossOrgReferenceError()
    if (!inside) sendSheetNotLive(res, 'absent')
    else res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
    return false
  }
  if (options.requireRead && !canRead) {
    res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
    return false
  }
  // #5812 final-review follow-up: capability FIRST, then liveness — same order as the automation
  // rule-scoped reads (#5779) and test-run (#5812), so an unauthorized caller gets the identical
  // 403 for a live and a soft-deleted sheet (no liveness oracle). Every sheet-scoped DingTalk group
  // route goes through here: a destination bound to a soft-deleted sheet can no longer be
  // test-sent (a REAL outbound message), created, updated, deleted, listed or have its delivery
  // history read — the reads follow the #5779 precedent (rule-scoped reads on a deleted sheet 404).
  let liveness: SheetLiveness
  try {
    liveness = await loadSheetLiveness(query, sheetId, { authenticatedTenantId: sessionOrgIdOf(req) })
  } catch (err) {
    // FAIL CLOSED for every caller (send, write AND read): an unknown sheet state never reaches the
    // service. Values-free: no sheet id, no raw driver message in the response or the log.
    logger.error(`DingTalk group sheet liveness lookup failed (code=${describeCheckErrorCode(err)})`)
    res.status(500).json({
      ok: false,
      error: { code: 'SHEET_STATE_CHECK_FAILED', message: 'Failed to resolve sheet state' },
    })
    return false
  }
  if (liveness !== 'live') {
    sendSheetNotLive(res, liveness)
    return false
  }
  if (options.refuseHiddenSystemSheet) {
    let hidden: boolean
    try {
      const sheetRow = await query(
        `SELECT to_jsonb(s) ->> 'system_kind' AS system_kind, s.description FROM meta_sheets s WHERE s.id = $1`,
        [sheetId],
      )
      hidden = isHiddenSystemSheet(sheetRow.rows[0] as { system_kind?: unknown; description?: unknown } | undefined)
    } catch (err) {
      logger.error(`Outbound destination sheet kind lookup failed (code=${describeCheckErrorCode(err)})`)
      res.status(500).json({
        ok: false,
        error: { code: 'SHEET_ACCESS_CHECK_FAILED', message: 'Failed to resolve sheet access' },
      })
      return false
    }
    if (hidden) {
      res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
      return false
    }
  }
  return true
}

async function requireSheetAutomationAccess(req: Request, res: Response, userId: string, sheetId: string): Promise<boolean> {
  return requireSheetOutboundDestinationAccess(req, res, userId, sheetId, { requireRead: false, refuseHiddenSystemSheet: false })
}

/**
 * Subscription webhooks: create/bind/enable/retarget need automation management AND read on a live, visible sheet.
 * `namedInBody`: the sheet comes from the request, not from the stored webhook.
 */
async function requireWebhookSheetAccess(
  req: Request, res: Response, userId: string, sheetId: string, namedInBody: boolean,
): Promise<boolean> {
  return requireSheetOutboundDestinationAccess(
    req, res, userId, sheetId, { requireRead: true, refuseHiddenSystemSheet: true, namedInBody },
  )
}

/** Strict mode: nothing of another organization is there, whoever asks. So this comes before any question about roles. */
function refuseForeignOrg(res: Response, orgId: string): boolean {
  if (!isMultiOrgStrict() || !orgId || orgId === actingOrgOf(res.req)) return false
  res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Destination not found' } })
  return true
}

async function requireOrgMemberAccess(res: Response, userId: string, orgId: string): Promise<boolean> {
  if (!orgId) {
    res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'orgId is required' } })
    return false
  }
  if (refuseForeignOrg(res, orgId)) return false
  // W4-PRE-1b item E (owner CHANGES_REQUESTED on the W4 re-ratify PR #4522, 2026-07-21): same
  // shape/same finding as attendance-admin.ts's `canReadAttendanceDirectoryReadiness` — a
  // deactivated platform account (`users.is_active=false`) must not keep DingTalk-group-
  // destination org access via a `user_orgs` row that is still `is_active=true`.
  const result = await query(
    `SELECT 1
     FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.user_id = $1 AND uo.org_id = $2 AND uo.is_active = true AND u.is_active = true
       AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
     LIMIT 1`,
    [userId, orgId],
  )
  if (!result.rows.length) {
    res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
    return false
  }
  return true
}

// Managing an organization's groups needs the administrator role AND an active membership of that
// organization, platform administrators included (the rule of attendance-admin.ts resolveAttendanceAdminUserScope).
async function requireOrgAdminAccess(req: Request, res: Response, userId: string, orgId: string): Promise<boolean> {
  if (refuseForeignOrg(res, orgId)) return false
  if (!isAdminRequest(req)) {
    res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin role required' } })
    return false
  }
  return requireOrgMemberAccess(res, userId, orgId)
}

/** The acting organization as an extra argument in strict mode; nothing in compatibility mode. */
function strictDestinationOrg(req: Request): [] | [string | undefined] {
  return isMultiOrgStrict() ? [actingOrgOf(req) ?? undefined] : []
}

function sessionOrgIdOf(req: Request): string | undefined {
  if (isMultiOrgStrict()) return actingOrgOf(req) ?? undefined
  return typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : undefined
}

function tokenSessionOrg(req: Request, res: Response): string | null | undefined {
  return isMultiOrgStrict() ? requireActingOrg(req, res) : sessionOrgIdOf(req) || undefined
}

/** Delivery list item: status fields only (the stored request and response bodies are not returned). */
function toDeliveryListItem(delivery: WebhookDelivery) {
  return {
    id: delivery.id,
    webhookId: delivery.webhookId,
    event: delivery.event,
    status: delivery.status,
    httpStatus: delivery.httpStatus,
    attemptCount: delivery.attemptCount,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt,
    nextRetryAt: delivery.nextRetryAt,
  }
}

function getUserId(req: Request): string {
  const user = req.user as Record<string, unknown> | undefined
  const id = user?.id ?? user?.userId ?? user?.sub
  return typeof id === 'string' ? id.trim() : ''
}

function credentialGeneration(req: Request): number {
  const generation = (req.user as Record<string, unknown> | undefined)?.access_generation
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) throw new Error('Authentication changed; please sign in again')
  return generation
}

/**
 * Issuance input from the same bearer token that `authenticate` verified: the access generation of
 * the authenticated user, and the sid and iat claims of that token. No other request field is read.
 */
function issuanceCredential(req: Request, userId: string): ApiTokenIssuanceCredential {
  const generation = credentialGeneration(req)
  const token = apiTokenBearer(req.headers.authorization)
  if (!token) throw issuanceAuthenticationChanged()
  return issuanceCredentialFromSessionClaims(authService.readTokenPayload(token), userId, generation)
}

function zodError(res: Response, err: z.ZodError): void {
  res.status(400).json({
    ok: false,
    error: { code: 'VALIDATION_ERROR', details: err.errors },
  })
}

function rejectStrictApiTokenSession(req: Request, res: Response, next: NextFunction): void {
  const token = apiTokenBearer(req.headers.authorization)
  if (!token) {
    next()
    return
  }
  const kind = classifyVerifiedSessionPayload(authService.readTokenPayload(token))
  if (kind === 'strict' || kind === 'conflict') {
    res.status(403).json({
      ok: false,
      error: {
        code: 'API_TOKEN_STRICT_SESSION_DENIED',
        message: 'Strict sessions cannot create or rotate API tokens',
      },
    })
    return
  }
  next()
}

function serviceErrorResponse(res: Response, err: unknown, action: string): void {
  if (err instanceof ApiTokenIssuanceError) {
    if (err.code === 'API_TOKEN_ISSUANCE_BUSY') res.set('Retry-After', '1')
    res.status(err.statusCode).json({
      ok: false,
      error: { code: err.code, message: err.message },
    })
    return
  }
  if (err instanceof CrossOrgReferenceError
    || (err instanceof StrictCredentialChainError && err.code === 'API_TOKEN_REVOKED_CONCURRENTLY')) {
    res.status(err.statusCode).json({
      ok: false,
      error: { code: err.code, message: err.message },
    })
    return
  }
  const message = err instanceof Error ? err.message : 'Unknown error'
  let status = 500
  let code = `${action.toUpperCase()}_FAILED`

  if (message === 'Authentication changed; please sign in again') {
    status = 409
    code = 'AUTHENTICATION_CHANGED'
  } else if (message === 'Destination not found' || message === 'Token not found' || message === 'Webhook not found') {
    status = 404
    // Strict mode: the word for "there is no such object", whatever was asked of it.
    if (isMultiOrgStrict()) code = 'NOT_FOUND'
  } else if (message === 'Not authorized'
    // Strict mode only: in compatibility mode the two keep the answer they always had.
    || (isMultiOrgStrict() && (message === 'Not authorized to revoke this token' || message === 'Not authorized to rotate this token'))) {
    status = 403
    code = 'FORBIDDEN'
  } else if (message === 'Webhook sheetId cannot be changed') {
    status = 400
    code = 'WEBHOOK_SHEET_IMMUTABLE'
  } else if (message.startsWith('WEBHOOK_TARGET_REJECTED:')) {
    // S0-a: a subscription target the delivery check would always refuse. The message is a closed-set
    // class (`WEBHOOK_TARGET_REJECTED:<class>`), never the URL.
    status = 400
    code = 'WEBHOOK_TARGET_REJECTED'
  } else if (
    message.includes('required')
    || message.includes('valid URL')
    || message.includes('HTTPS')
    || message.includes('DingTalk robot')
    || message.includes('DingTalk group webhook')
    || message.includes('At least one scope')
  ) {
    status = 400
  }

  res.status(status).json({
    ok: false,
    error: { code, message },
  })
}

const DISCLOSED_TOKEN_MESSAGES = new Set([
  'Authentication changed; please sign in again',
  'Token not found',
  'Not authorized',
  'Not authorized to rotate this token',
  'Token name is required',
  'At least one scope is required',
])

/** Typed issuance failures and the closed token messages keep their status. Anything else is a fixed 500. */
function isDisclosedTokenIssuanceError(err: unknown): boolean {
  if (err instanceof ApiTokenIssuanceError) return true
  if (err instanceof StrictCredentialChainError && err.code === 'API_TOKEN_REVOKED_CONCURRENTLY') return true
  return err instanceof Error && DISCLOSED_TOKEN_MESSAGES.has(err.message)
}

function tokenIssuanceErrorResponse(res: Response, err: unknown, action: 'create' | 'rotate'): void {
  const message = action === 'create' ? 'Failed to create token' : 'Failed to rotate token'
  logger.error(message)
  if (isDisclosedTokenIssuanceError(err)) {
    serviceErrorResponse(res, err, action)
    return
  }
  res.status(500).json({
    ok: false,
    error: { code: `${action.toUpperCase()}_FAILED`, message },
  })
}

export function apiTokensRouter(): Router {
  const router = Router()

  router.use(tokenListPaths, (req, res, next) => {
    if (req.method !== 'POST') {
      next()
      return
    }
    rejectStrictApiTokenSession(req, res, next)
  })
  router.use(tokenRotatePaths, rejectStrictApiTokenSession)

  router.use(
    [...tokenListPaths, ...tokenItemPaths, ...tokenRotatePaths, ...webhookPaths, ...dingTalkGroupPaths],
    authenticate,
  )

  router.use([...webhookPaths, ...dingTalkGroupPaths], requireStrictActingOrg)

  router.get(tokenListPaths, async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const org = tokenSessionOrg(req, res)
    if (org === null) return
    if (isMultiOrgStrict()) {
      const page = listPage(req.query)
      const { rows: tokens, hasMore } = pageOf(await apiTokenService.listTokens(userId, org, page), page)
      res.json({ ok: true, data: { tokens, hasMore } })
      return
    }
    const tokens = await apiTokenService.listTokens(userId, org)
    res.json({ ok: true, data: { tokens } })
  })

  router.post(tokenListPaths, async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const org = tokenSessionOrg(req, res)
    if (org === null) return
    try {
      const input = CreateTokenSchema.parse(req.body)
      const result = await apiTokenService.createToken(userId, {
        name: input.name,
        scopes: input.scopes as import('../multitable/api-tokens').ApiTokenScope[],
        expiresAt: input.expiresAt,
        baseIds: input.baseIds,
        sheetIds: input.sheetIds,
      }, issuanceCredential(req, userId), org)
      res.status(201).json({
        ok: true,
        data: {
          token: result.token,
          plaintext: result.plainTextToken,
        },
      })
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      if (err instanceof Error && (err.message === 'Base not found' || err.message === 'Sheet not found')) {
        res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: err.message } })
        return
      }
      tokenIssuanceErrorResponse(res, err, 'create')
    }
  })

  router.delete(tokenItemPaths, async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const org = tokenSessionOrg(req, res)
    if (org === null) return
    try {
      await apiTokenService.revokeToken(req.params.id, userId, org)
      res.status(204).end()
    } catch (err) {
      logger.error('Failed to revoke token', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'revoke')
    }
  })

  router.post(tokenRotatePaths, async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const org = tokenSessionOrg(req, res)
    if (org === null) return
    try {
      const result = await apiTokenService.rotateToken(req.params.id, userId, issuanceCredential(req, userId), org)
      res.json({
        ok: true,
        data: {
          token: result.token,
          plaintext: result.plainTextToken,
        },
      })
    } catch (err) {
      tokenIssuanceErrorResponse(res, err, 'rotate')
    }
  })

  router.get('/api/multitable/webhooks', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const webhooks = await webhookService.listWebhooks(userId, ...strictDestinationOrg(req))
    res.json({ ok: true, data: { webhooks } })
  })

  router.post('/api/multitable/webhooks', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const input = CreateWebhookSchema.parse(req.body)
      const sheetId = getSheetId(input.sheetId)
      if (!await requireWebhookSheetAccess(req, res, userId, sheetId, true)) return
      const webhook = await webhookService.createWebhook(userId, {
        name: input.name,
        url: input.url,
        secret: input.secret,
        events: input.events as import('../multitable/webhooks').WebhookEventType[],
        sheetId,
        maxRetries: input.maxRetries,
        retryBaseDelayMs: input.retryBaseDelayMs,
        retryMaxDelayMs: input.retryMaxDelayMs,
      }, ...strictDestinationOrg(req))
      res.status(201).json({ ok: true, data: webhook })
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      logger.error('Failed to create webhook', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'create')
    }
  })

  router.patch('/api/multitable/webhooks/:id', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const input = UpdateWebhookSchema.parse(req.body)
      const existing = await webhookService.getWebhookById(req.params.id, ...strictDestinationOrg(req))
      if (!existing) {
        res.status(404).json({ ok: false, error: { code: 'NOT_FOUND' } })
        return
      }
      if (existing.createdBy !== userId) {
        res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
        return
      }
      const events = input.events as import('../multitable/webhooks').WebhookEventType[] | undefined
      const plan = planWebhookUpdate(existing, { url: input.url, events, active: input.active, sheetId: input.sheetId })
      if (plan.kind === 'refuse') {
        res.status(400).json({
          ok: false,
          error: plan.reason === 'sheet_immutable'
            ? { code: 'WEBHOOK_SHEET_IMMUTABLE', message: 'The bound sheet of a webhook cannot be changed' }
            : { code: 'WEBHOOK_SHEET_REQUIRED', message: 'Bind the webhook to a sheet first' },
        })
        return
      }
      if (plan.recheckSheetId && !await requireWebhookSheetAccess(req, res, userId, plan.recheckSheetId, plan.bindSheetId !== null)) return
      const webhook = await webhookService.updateWebhook(req.params.id, userId, {
        name: input.name,
        url: input.url,
        secret: input.secret,
        events,
        active: input.active,
        sheetId: plan.bindSheetId ?? undefined,
        maxRetries: input.maxRetries,
        retryBaseDelayMs: input.retryBaseDelayMs,
        retryMaxDelayMs: input.retryMaxDelayMs,
      }, ...strictDestinationOrg(req))
      res.json({ ok: true, data: webhook })
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      logger.error('Failed to update webhook', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'update')
    }
  })

  router.delete('/api/multitable/webhooks/:id', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      await webhookService.deleteWebhook(req.params.id, userId, ...strictDestinationOrg(req))
      res.status(204).end()
    } catch (err) {
      logger.error('Failed to delete webhook', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'delete')
    }
  })

  router.get('/api/multitable/webhooks/:id/deliveries', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const webhook = await webhookService.getWebhookById(req.params.id, ...strictDestinationOrg(req))
    if (!webhook) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND' } })
      return
    }
    if (webhook.createdBy !== userId) {
      res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
      return
    }
    // Not bound to a sheet: nothing to gate the history on, so none is returned.
    if (webhook.sheetId === null) {
      res.json({ ok: true, data: { deliveries: [] } })
      return
    }
    // The owner must still pass request admission and read the bound, live sheet.
    const access = await authorizeWebhookOwnerCurrentAccess(
      db, webhook, isMultiOrgStrict() ? { authenticatedTenantId: sessionOrgIdOf(req) } : undefined,
    )
    if (access.ok === false) {
      if (access.reason === WEBHOOK_CHECK_FAILED) {
        res.status(500).json({ ok: false, error: { code: 'SHEET_ACCESS_CHECK_FAILED', message: 'Failed to resolve sheet access' } })
      } else {
        res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
      }
      return
    }
    const limit = historyLimit(req.query.limit)
    const deliveries = await webhookService.listDeliveries(req.params.id, limit, ...strictDestinationOrg(req))
    res.json({ ok: true, data: { deliveries: deliveries.map(toDeliveryListItem) } })
  })

  router.get('/api/multitable/dingtalk-groups', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const sheetId = getSheetId(req.query.sheetId)
    const orgId = getOrgId(req.query.orgId)
    if (rejectMixedScope(res, sheetId, orgId)) return
    if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
    if (orgId && !await requireOrgMemberAccess(res, userId, orgId)) return
    const strict = isMultiOrgStrict()
    const page = listPage(req.query)
    const listed = strict
      ? await dingTalkGroupDestinationService.listDestinations(userId, sheetId || undefined, orgId || undefined, actingOrgOf(req) ?? undefined, page)
      : await dingTalkGroupDestinationService.listDestinations(userId, sheetId || undefined, orgId || undefined)
    const { rows: destinations, hasMore } = strict ? pageOf(listed, page) : { rows: listed, hasMore: undefined }
    const filtered = orgId ? destinations.filter((destination) => destination.orgId === orgId || destination.scope === 'private') : destinations
    res.json({ ok: true, data: { destinations: filtered.map(toDingTalkGroupDestinationResponse), ...(hasMore === undefined ? {} : { hasMore }) } })
  })

  router.post('/api/multitable/dingtalk-groups', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const input = CreateDingTalkGroupSchema.parse(req.body)
      const sheetId = getSheetId(input.sheetId)
      const orgId = getOrgId(input.orgId)
      if (rejectMixedScope(res, sheetId, orgId)) return
      if (rejectInvalidDingTalkGroupScope(res, input.scope, sheetId, orgId)) return
      if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
      if ((orgId || input.scope === 'org') && !await requireOrgAdminAccess(req, res, userId, orgId)) return
      const destination = await dingTalkGroupDestinationService.createDestination(userId, {
        name: input.name,
        webhookUrl: input.webhookUrl,
        secret: input.secret,
        enabled: input.enabled,
        scope: input.scope,
        sheetId: sheetId || undefined,
        orgId: orgId || undefined,
      }, ...strictDestinationOrg(req))
      res.status(201).json({ ok: true, data: toDingTalkGroupDestinationResponse(destination) })
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      logger.error('Failed to create DingTalk group destination', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'create')
    }
  })

  router.patch('/api/multitable/dingtalk-groups/:id', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const input = UpdateDingTalkGroupSchema.parse(req.body)
      const sheetId = getSheetId(req.query.sheetId)
      const orgId = getOrgId(req.query.orgId)
      if (rejectMixedScope(res, sheetId, orgId)) return
      if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
      if (orgId && !await requireOrgAdminAccess(req, res, userId, orgId)) return
      const destination = await dingTalkGroupDestinationService.updateDestination(req.params.id, userId, {
        name: input.name,
        webhookUrl: input.webhookUrl,
        secret: input.secret,
        enabled: input.enabled,
      }, sheetId || undefined, orgId || undefined, ...strictDestinationOrg(req))
      res.json({ ok: true, data: toDingTalkGroupDestinationResponse(destination) })
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      logger.error('Failed to update DingTalk group destination', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'update')
    }
  })

  router.delete('/api/multitable/dingtalk-groups/:id', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const sheetId = getSheetId(req.query.sheetId)
      const orgId = getOrgId(req.query.orgId)
      if (rejectMixedScope(res, sheetId, orgId)) return
      if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
      if (orgId && !await requireOrgAdminAccess(req, res, userId, orgId)) return
      await dingTalkGroupDestinationService.deleteDestination(req.params.id, userId, sheetId || undefined, orgId || undefined, ...strictDestinationOrg(req))
      res.status(204).end()
    } catch (err) {
      logger.error('Failed to delete DingTalk group destination', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'delete')
    }
  })

  router.get('/api/multitable/dingtalk-groups/:id/deliveries', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    const sheetId = getSheetId(req.query.sheetId)
    const orgId = getOrgId(req.query.orgId)
    if (rejectMixedScope(res, sheetId, orgId)) return
    if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
    if (orgId && !await requireOrgMemberAccess(res, userId, orgId)) return
    const destination = await dingTalkGroupDestinationService.getDestinationById(req.params.id, ...strictDestinationOrg(req))
    if (!destination) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND' } })
      return
    }
    if (destination.orgId) {
      if (!await requireOrgMemberAccess(res, userId, destination.orgId)) return
    } else if (destination.sheetId ? destination.sheetId !== sheetId : destination.createdBy !== userId) {
      res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } })
      return
    }
    const limit = historyLimit(req.query.limit)
    const deliveries = await dingTalkGroupDestinationService.listDeliveries(req.params.id, limit, ...strictDestinationOrg(req))
    // A sheet's group was checked for automation rights above, a private one for its owner.
    const managesGroup = !destination.orgId || isAdminRequest(req)
    res.json({ ok: true, data: { deliveries: deliveries.map((delivery) => toDingTalkGroupDeliveryListItem(delivery, managesGroup)) } })
  })

  router.post('/api/multitable/dingtalk-groups/:id/test-send', async (req: Request, res: Response) => {
    const userId = getUserId(req)
    if (!userId) {
      res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      return
    }
    try {
      const input = DingTalkGroupTestSendSchema.parse(req.body ?? {})
      const sheetId = getSheetId(req.query.sheetId)
      const orgId = getOrgId(req.query.orgId)
      if (rejectMixedScope(res, sheetId, orgId)) return
      if (sheetId && !await requireSheetAutomationAccess(req, res, userId, sheetId)) return
      if (orgId && !await requireOrgAdminAccess(req, res, userId, orgId)) return
      await dingTalkGroupDestinationService.testSend(req.params.id, userId, input, sheetId || undefined, orgId || undefined, ...strictDestinationOrg(req))
      res.status(204).end()
    } catch (err) {
      if (err instanceof z.ZodError) {
        zodError(res, err)
        return
      }
      logger.error('Failed to test DingTalk group destination', err instanceof Error ? err : undefined)
      serviceErrorResponse(res, err, 'test_send')
    }
  })

  return router
}
