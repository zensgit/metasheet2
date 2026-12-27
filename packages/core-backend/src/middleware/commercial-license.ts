import { Router, type RequestHandler, type Response } from 'express'
import type { CommercialLicenseEdition } from '../security/commercial-license'
import {
  evaluateCommercialLicenseRuntime,
  isCommercialEditionEntitledInRuntime,
  isCommercialLicenseEnforcementEnabled,
} from '../security/commercial-license-runtime'

/**
 * Evaluate the current license after authentication, before entering the module.
 * An entitlement never grants user or tenant permissions. Do not cache a grant
 * on the session: an offline license can expire or be replaced while it is live.
 */
export function admitCommercialEdition(
  res: Response,
  edition: CommercialLicenseEdition,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isCommercialLicenseEnforcementEnabled(env)) return true
  const snapshot = evaluateCommercialLicenseRuntime({ env })
  if (isCommercialEditionEntitledInRuntime(edition, snapshot)) return true
  // Only the platform-admin diagnostics route may describe why evaluation failed.
  res.setHeader('Cache-Control', 'no-store')
  res.status(403).json({
    ok: false,
    error: { code: 'COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED', message: 'Module not licensed' },
  })
  return false
}

function requireEdition(edition: CommercialLicenseEdition): RequestHandler {
  return function requireCommercialEdition(_req, res, next) {
    if (admitCommercialEdition(res, edition)) next()
  }
}

// Mount once after the global session gate, ahead of core and dynamic plugin
// routes. The early e-learning routers check at their own authentication sites.
export function commercialLicenseRouter(): Router {
  const router = Router()
  router.use(['/api/attendance', '/api/attendance-admin'], requireEdition('attendance'))
  router.use(['/api/workflow', '/api/workflow-designer', '/api/workflow-mock'], requireEdition('workflow'))
  router.use([
    '/api/plm',
    '/api/plm-workbench',
    '/api/plm-embed',
    '/api/federation/plm',
    '/api/federation/import/plm',
  ], requireEdition('k3_plm'))
  return router
}
