/**
 * W3-2A read-only amount-example route.
 * Does not create, submit, install, or bind a template.
 * Organization comes only from the verified session (`authenticatedTenantId`).
 * The no-argument router reads `APPROVAL_ORG_AMOUNT_UNITS_JSON`.
 */
import type { Request, Response } from 'express'
import { Router } from 'express'
import { authenticate } from '../middleware/auth'
import { rbacGuard } from '../rbac/rbac'
import { readShippedOrgAmountUnit } from '../services/approval-org-amount-unit-source'
import {
  buildDefaultCatalogAmountExamples,
  type OrgAmountUnitReader,
} from '../services/approval-default-catalog-amount-example'

function isOrgIdValuePresent(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((entry) => isOrgIdValuePresent(entry))
  return true
}

function clientSuppliedOrgId(req: Request): boolean {
  const query = req.query as Record<string, unknown> | undefined
  if (query && isOrgIdValuePresent(query.orgId)) return true
  const body = req.body
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return isOrgIdValuePresent((body as Record<string, unknown>).orgId)
  }
  return false
}

function sessionOrgId(req: Request): string | null {
  const candidate = req.authenticatedTenantId
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.trim() !== candidate) return null
  return candidate
}

function errorBody(code: string, message: string) {
  return { ok: false, error: { code, message } }
}

export function approvalDefaultCatalogAmountExampleRouter(options?: {
  readUnit?: OrgAmountUnitReader
}): Router {
  const readUnit = options?.readUnit ?? readShippedOrgAmountUnit
  const router = Router()

  router.get(
    '/api/approvals/default-catalog/amount-examples',
    authenticate,
    rbacGuard('approvals', 'read'),
    async (req: Request, res: Response) => {
      if (clientSuppliedOrgId(req)) {
        res.status(400).json(errorBody(
          'ORG_ID_NOT_ACCEPTED',
          'orgId is not accepted in the request body or query string',
        ))
        return
      }
      const orgId = sessionOrgId(req)
      if (!orgId) {
        res.status(403).json(errorBody(
          'SESSION_ORG_REQUIRED',
          'An organization must be selected before the amount example can be read',
        ))
        return
      }
      try {
        const result = await buildDefaultCatalogAmountExamples(orgId, readUnit)
        if (!result.ok) {
          res.status(503).json(errorBody(result.code, 'The amount unit could not be read'))
          return
        }
        res.json({ ok: true, data: result.data })
      } catch {
        res.status(503).json(errorBody('AMOUNT_UNIT_READ_FAILED', 'The amount unit could not be read'))
      }
    },
  )

  return router
}
