import type { NextFunction, Request, Response } from 'express'
import { apiPathHasPrefix } from '../auth/api-path-policy'
import { jsonError } from '../util/response'
import { isRequestStrict } from './multi-org-mode'

export const CLOSED_SURFACE_MOUNTS: readonly string[] = Object.freeze([
  '/api/views', '/api/kanban', '/api/spreadsheets',
  '/api/snapshots', '/api/snapstats', '/api/admin/snapshots',
  '/api/workflow', '/api/workflow-designer',
  '/api/plm', '/api/plm-workbench', '/api/plm-embed', '/api/federation',
  '/api/changes', '/api/schemas',
  '/api/gantt', '/api/v2/audit',
])

export const CLOSED_SURFACE_PLUGINS: readonly string[] = Object.freeze(['plugin-view-gantt', 'plugin-audit-logger'])

export function isClosedSurface(path: string): boolean {
  // Express also serves a router when one more slash follows its mount path (`/api//changes`).
  const written = path.replace(/\/{2,}/g, '/')
  return CLOSED_SURFACE_MOUNTS.some(mount => apiPathHasPrefix(written, mount))
}

/** Plugins can register fresh aliases. Check the owner of an active registration as well as the core mounts. */
export function refuseClosedSurface(req: Request, res: Response, pluginName?: string): boolean {
  if (!isRequestStrict(req)) return false
  if (pluginName ? !CLOSED_SURFACE_PLUGINS.includes(pluginName) : !isClosedSurface(req.path)) return false
  jsonError(res, 404, 'SURFACE_DISABLED_IN_MULTI_ORG', 'This feature is disabled in multi-organization mode')
  return true
}

export function strictModeSurfaceGate(req: Request, res: Response, next: NextFunction): void {
  if (!refuseClosedSurface(req, res)) next()
}
