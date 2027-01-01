import type { NextFunction, Request, Response } from 'express'
import { apiPathHasPrefix } from '../auth/api-path-policy'
import { jsonError } from '../util/response'
import { isRequestStrict } from './multi-org-mode'
import { canMatchFrom } from './path-expression'

/**
 * Whole mounts, also where only some of their routes need it. `/api/changes` and `/api/schemas` are platform operations
 * the plan would keep, except deploy and rollback; asking for a change, approving it, taking a schema snapshot and
 * comparing two read and write the old view and snapshot tables all the same, which know no organization. They stay
 * closed until somebody gives them one. `/api/events` publishes to one bus for the whole deployment, sends what is on it
 * to any address and lists what was stored, and an event does not say whose it is: an administrator of one organization
 * would read and fire those of all.
 */
export const CLOSED_SURFACE_MOUNTS: readonly string[] = Object.freeze([
  '/api/views', '/api/kanban', '/api/spreadsheets',
  '/api/snapshots', '/api/snapstats', '/api/admin/snapshots',
  '/api/workflow', '/api/workflow-designer',
  '/api/plm', '/api/plm-workbench', '/api/plm-embed', '/api/federation',
  '/api/changes', '/api/schemas', '/api/events',
  '/api/gantt', '/api/v2/audit',
])

export const CLOSED_SURFACE_PLUGINS: readonly string[] = Object.freeze(['plugin-view-gantt', 'plugin-audit-logger'])

export function isClosedSurface(path: string): boolean {
  // Express also serves a router when one more slash follows its mount path (`/api//changes`).
  const written = path.replace(/\/{2,}/g, '/')
  return CLOSED_SURFACE_MOUNTS.some(mount => apiPathHasPrefix(written, mount))
}

/** Closes one route of a surface that stays open. */
export function refuseInStrictMode(req: Request, res: Response): boolean {
  if (!isRequestStrict(req)) return false
  jsonError(res, 404, 'SURFACE_DISABLED_IN_MULTI_ORG', 'This feature is disabled in multi-organization mode')
  return true
}

/** Plugins can register fresh aliases. Check the owner of an active registration as well as the core mounts. */
export function refuseClosedSurface(req: Request, res: Response, pluginName?: string): boolean {
  if (!isRequestStrict(req)) return false
  if (pluginName ? !CLOSED_SURFACE_PLUGINS.includes(pluginName) : !isClosedSurface(req.path)) return false
  return refuseInStrictMode(req, res)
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

/** The expression Express made of each path of a route. Where they cannot be told apart, each stands for all of them. */
function expressionsOf(paths: readonly unknown[], made: RegExp): RegExp[] {
  const each = made.source.split(/\|(?=\^)/)
  return paths.map((path, i) =>
    path instanceof RegExp ? path : each.length === paths.length ? new RegExp(each[i]!, made.flags) : made)
}

/** What of a closed path is left below `prefix`: '' where all below it is closed, undefined where nothing is. */
function restBelow(mount: string, prefix: string): string | undefined {
  const wanted = mount.split('/').filter(Boolean)
  const parts = prefix.toLowerCase().split('/').filter(Boolean)
  for (const [i, part] of parts.entries()) {
    if (i >= wanted.length || part.includes('*')) return ''
    if (!(part.startsWith(':') || part === wanted[i])) return undefined
  }
  return wanted.slice(parts.length).map(part => `/${part}`).join('')
}

/** The closed surfaces of which an expression takes a path, the mount itself or one below it, where it stands at `prefix`. */
function closedSurfacesOf(pattern: RegExp, prefix = ''): string[] {
  return CLOSED_SURFACE_MOUNTS.filter((mount) => {
    const rest = restBelow(mount, prefix)
    return rest !== undefined && (rest === '' || canMatchFrom(pattern, rest))
  })
}

/** The paths a router stands at, read back from the pattern Express made of them; undefined for any other expression. */
function mountPathsOf(pattern: RegExp): string[] | undefined {
  const made = pattern.source.split('|^').map(source => /^\^?(.+)\\\/\?\(\?=\\\/\|\$\)$/.exec(source)?.[1])
  const paths = made.map(source => source
    ?.replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, '/:any')
    .replace(/\(\.\*\)/g, '*')
    .replace(/\\([/.-])/g, '$1'))
  return paths.every((path): path is string => path !== undefined && /^(?:\/(?::any|[\w.~%@*-]+))+$/.test(path)) ? paths : undefined
}

/** `at`: the paths the routers around these layers stand at. A route is judged by its whole path, not by theirs. */
function closedPathsServedBy(layers: readonly StackLayer[], at: readonly string[] = ['']): string[] {
  return layers.flatMap((layer) => {
    if (layer.route) {
      const paths = [layer.route.path].flat()
      const expressions = expressionsOf(paths, layer.regexp!)
      return paths.flatMap((path, i) => at.flatMap((prefix) => {
        const closed = closedSurfacesOf(expressions[i]!, prefix)
        if (path instanceof RegExp || closed.length === 0) return closed
        return [path === '/' && prefix ? prefix : `${prefix}${String(path)}`]
      }))
    }
    const nested = layersOf(layer.handle)
    if (!nested) return []
    if (!layer.regexp || layer.regexp.fast_slash) return closedPathsServedBy(nested, at)
    const mounts = mountPathsOf(layer.regexp)
    if (!mounts) return at.flatMap(prefix => closedSurfacesOf(layer.regexp!, prefix))
    return closedPathsServedBy(nested, at.flatMap(prefix => mounts.map(mount => prefix + mount)))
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
