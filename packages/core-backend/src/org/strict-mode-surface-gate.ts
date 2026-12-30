import type { NextFunction, Request, Response } from 'express'
import { apiPathHasPrefix } from '../auth/api-path-policy'
import { jsonError } from '../util/response'
import { isRequestStrict } from './multi-org-mode'

/**
 * Whole mounts, also where only some of their routes need it. `/api/changes` and `/api/schemas` are platform operations
 * the plan would keep, except deploy and rollback; asking for a change, approving it, taking a schema snapshot and
 * comparing two read and write the old view and snapshot tables all the same, which know no organization. They stay
 * closed until somebody gives them one.
 */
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

/** Whether the running server closes these surfaces once strict mode is on: a section of the readiness report. */
export interface ClosedSurfaceReadiness {
  mounts: string[]
  /** Refused by the owner of the registration, whatever path it takes. */
  plugins: string[]
  gateMounted: boolean
  /** Closed paths that a route or router ahead of the gate would answer. */
  servedBeforeGate: string[]
  met: boolean
}

interface StackLayer {
  handle?: unknown
  route?: { path?: unknown }
  regexp?: RegExp & { fast_slash?: boolean }
}

const layersOf = (value: unknown): StackLayer[] | undefined => {
  const stack = (value as { stack?: unknown } | null | undefined)?.stack
  return Array.isArray(stack) ? stack as StackLayer[] : undefined
}

function closedPathsServedBy(layers: readonly StackLayer[]): string[] {
  return layers.flatMap((layer) => {
    if (layer.route) return [layer.route.path].flat().filter((path): path is string => typeof path === 'string' && isClosedSurface(path))
    const nested = layersOf(layer.handle)
    if (!nested) return []
    // A router without a path of its own says the whole path in its routes. One below a path is taken for all of it.
    return layer.regexp?.fast_slash ? closedPathsServedBy(nested) : CLOSED_SURFACE_MOUNTS.filter(mount => layer.regexp?.test(mount))
  })
}

/** Reads the handlers of the server in the order it asks them, not a list of what should be there. */
export function readClosedSurfaces(app: unknown): ClosedSurfaceReadiness {
  const layers = layersOf((app as { _router?: unknown } | null | undefined)?._router) ?? []
  const gate = layers.findIndex(layer => layer.handle === strictModeSurfaceGate)
  const servedBeforeGate = [...new Set(closedPathsServedBy(gate < 0 ? layers : layers.slice(0, gate)))].sort()
  return {
    mounts: [...CLOSED_SURFACE_MOUNTS], plugins: [...CLOSED_SURFACE_PLUGINS],
    gateMounted: gate >= 0, servedBeforeGate, met: gate >= 0 && servedBeforeGate.length === 0,
  }
}
