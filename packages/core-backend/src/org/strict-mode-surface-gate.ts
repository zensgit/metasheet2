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

/** `:name` and `*` stand for whatever a request brings: such a path answers a closed one that it can be read as. */
function answersClosedSurface(path: string): boolean {
  if (isClosedSurface(path)) return true
  const parts = path.toLowerCase().split('/').filter(Boolean)
  return CLOSED_SURFACE_MOUNTS.some((mount) => {
    for (const [i, wanted] of mount.split('/').filter(Boolean).entries()) {
      const part = parts[i]
      if (part?.includes('*')) return true
      if (part === undefined || !(part.startsWith(':') || part === wanted)) return false
    }
    return true
  })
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

/**
 * For a pattern somebody wrote as an expression: it answers a closed surface if it takes a path of it or spells one.
 * Spelling one ends where a path segment ends, as in `isClosedSurface`: `/api/viewsets` does not lie under `/api/views`.
 * What cannot be told from the text (a group, a wildcard) counts as answering it.
 */
function closedSurfacesOfPattern(pattern: RegExp, prefix = ''): string[] {
  const text = pattern.source.replace(/\\\//g, '/')
  const anyCase = new RegExp(pattern.source, `${pattern.flags.replace(/[giy]/g, '')}i`)
  const goesOn = String.raw`(?:[\w~%@-]|\\[dw.~-])(?![?*]|\{0)`
  return CLOSED_SURFACE_MOUNTS.filter((mount) => {
    const rest = restBelow(mount, prefix)
    if (!rest) return rest === ''
    return ['', '/', '/1', '/x', '/x/1'].some(below => anyCase.test(rest + below))
      || new RegExp(String.raw`(?<![\w~%@.-])${rest}(?!${goesOn})`, 'i').test(text)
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
      return [layer.route.path].flat().flatMap(path => at.flatMap((prefix) => {
        if (path instanceof RegExp) return closedSurfacesOfPattern(path, prefix)
        const whole = path === '/' && prefix ? prefix : `${prefix}${String(path)}`
        return answersClosedSurface(whole) ? [whole] : []
      }))
    }
    const nested = layersOf(layer.handle)
    if (!nested) return []
    if (!layer.regexp || layer.regexp.fast_slash) return closedPathsServedBy(nested, at)
    const mounts = mountPathsOf(layer.regexp)
    if (!mounts) return at.flatMap(prefix => closedSurfacesOfPattern(layer.regexp!, prefix))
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
