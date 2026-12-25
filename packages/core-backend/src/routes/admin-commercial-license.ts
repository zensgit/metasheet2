/**
 * Administrator read-only diagnostics for offline commercial license state (Phase 1C).
 *
 * GET /api/admin/license/status (and GET /api/admin/license) — reports enforcement flag,
 * verification status, fixed error code, entitled editions, seat/tenant limits, and validity
 * window. Never echoes raw license tokens, PEM keys, filesystem paths, or OS error text.
 *
 * An unauthenticated caller answers 401 and an authenticated non-admin answers 403, before
 * anything is evaluated.
 */
import type { Request, Response } from 'express'
import { Router } from 'express'
import {
  evaluateCommercialLicenseRuntime,
  summarizeCommercialLicenseForAdmin,
  type CommercialLicenseRuntimeSnapshot,
} from '../security/commercial-license-runtime'
import { jsonError, jsonOk } from '../util/response'
import { ensurePlatformAdmin } from './admin-directory'

export type CommercialLicenseAdminGate = (req: Request, res: Response) => Promise<string | null>

export function adminCommercialLicenseRouter(
  deps: {
    evaluate?: () => CommercialLicenseRuntimeSnapshot
    ensureAdmin?: CommercialLicenseAdminGate
  } = {},
): Router {
  const evaluate = deps.evaluate ?? (() => evaluateCommercialLicenseRuntime())
  const ensureAdmin = deps.ensureAdmin ?? ensurePlatformAdmin
  const router = Router()

  const handleStatus = async (req: Request, res: Response) => {
    const adminUserId = await ensureAdmin(req, res)
    if (!adminUserId) return
    try {
      const snapshot = evaluate()
      jsonOk(res, summarizeCommercialLicenseForAdmin(snapshot))
    } catch {
      jsonError(res, 500, 'COMMERCIAL_LICENSE_DIAGNOSTIC_UNAVAILABLE', 'Failed to evaluate commercial license status')
    }
  }

  router.get('/', handleStatus)
  router.get('/status', handleStatus)

  return router
}
