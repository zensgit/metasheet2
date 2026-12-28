// 首页目录读的节流包装 (P0-2/P0-9 补项 · U2 契约) — the fetch StockPreparationProjectBoardView.vue
// issues WHEN, AND ONLY WHEN, it is showing 今天要处理.
//
// WHAT THIS IS FOR. The home page's cards and its three-sentence banner read the U2 union (设计稿
// N1: `?includePullTargets=1`) — the union is what adds the projects that
// exist only as self-service pull targets, and the three top-level flags are what the banner says or
// stays quiet about. That union is a full-sheet, LIMIT/OFFSET-paged scan on the server (the plugin
// module's own header states the cost and the owner's ruling on who may be charged it) and must not be
// paid on every mount/re-render of the tab that composes the home page — a tab flick or a fast
// re-render within the same operator session must not double the request. This module is that
// caller's throttle: at most one LIVE request per (tenantId, workspaceId) scope every
// `THROTTLE_WINDOW_MS`; a call inside the window reuses the in-flight or just-settled promise instead
// of issuing a second fetch.
//
// 数据冲突确认 USES IT TOO. Its waiting list, its number box and its check of a typed number all need the
// projects people pulled themselves, and with one table per project only the union returns those.
//
// WHAT THIS IS NOT FOR — TWO CALLERS THAT MUST KEEP PAYING NOTHING.
//   * 项目备料页. The SAME component file renders the workspace, and the owner ruled that the union's
//     cost 「may not be charged to every home-page open and every board mount」 — the board runs its own
//     narrowed pull-target read and must not also run an unnarrowed one. Its directory read therefore
//     goes straight to `readStockPreparationOperatorDirectory`, un-opted-in, un-throttled, exactly as
//     it did before this pass. See that file's `loadDirectory`.
//   * The confirmation queue EMBEDDED in 项目备料页. It shows no list and knows its project from the host, so
//     it keeps the plain read, for the same reason.
//
// This throttle outlives the home component. Even the same principal can be issued new grants
// between mounts. Compare the session in memory only, never in a URL, storage key or diagnostic.
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { forgetDeletedStockPrepProject, readStockPrepRecentProjects } from './operatorHomeMemory'
import type { IntegrationScope } from '../workbench'
import {
  readStockPreparationOperatorDirectory,
  type StockPreparationOperatorDirectory,
} from './confirmationQueue'

/** 设计稿 §6.1 补项 4c: "同一 scope 5 秒内不重复发目录请求". */
const THROTTLE_WINDOW_MS = 5000

interface ThrottleEntry {
  tenantId: IntegrationScope['tenantId']
  /** `Date.now()` at the moment the live request was ISSUED — not when it settled. */
  at: number
  promise: Promise<StockPreparationOperatorDirectory>
}

const cache = new Map<string, ThrottleEntry>()
let cacheSession: string | null = null

/**
 * 首页那一次目录读. Always opts into the pull-target U2 flag (`includePullTargets=1`) — the home page's
 * banner and its card list need the union unconditionally, so there is no partial-opt-in variant of
 * this function. Callers that must NOT pay for the union call `readStockPreparationOperatorDirectory`
 * directly instead of reaching for a flag here.
 *
 * A window is not extended by a call landing inside it: the clock is set once, at the moment the LIVE
 * request goes out, so a burst of calls inside `THROTTLE_WINDOW_MS` all resolve together and the next
 * caller after the window re-fetches — it does not need to wait out a fresh 5s from its own call.
 *
 * A FAILED read does not poison the window: the cache entry is dropped on rejection so the very next
 * caller retries immediately rather than replaying the same failure for up to 5s.
 */
export function readStockPreparationOperatorHomeDirectory(
  scope: IntegrationScope,
): Promise<StockPreparationOperatorDirectory> {
  const session = readAuthSessionSignature()
  if (cacheSession !== session) {
    cache.clear()
    cacheSession = session
  }
  if (session === 'invalid') return Promise.reject(new Error('Directory session unavailable'))
  const key = JSON.stringify([scope.tenantId ?? '', scope.workspaceId ?? ''])
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && now - hit.at < THROTTLE_WINDOW_MS) return hit.promise
  const memory = readStockPrepRecentProjects(scope).filter(entry => /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/.test(entry.projectNo))
  const recent = new Map(memory.map(entry => [entry.projectNo, entry.updatedAt]))
  const promise = readStockPreparationOperatorDirectory(scope, {
    includePullTargets: true,
    ...(recent.size ? { recentProjectNos: [...recent.keys()] } : {}),
  }).then(directory => {
    if (session !== readAuthSessionSignature() || cache.get(key)?.promise !== promise) {
      throw new Error('Directory response superseded')
    }
    if (directory.tenantId === scope.tenantId && Array.isArray(directory.deletedRecentProjectNos)) {
      const deleted = new Set(directory.deletedRecentProjectNos)
      for (const entry of readStockPrepRecentProjects(scope)) {
        if (deleted.has(entry.projectNo) && recent.get(entry.projectNo) === entry.updatedAt) {
          forgetDeletedStockPrepProject(entry.projectNo, scope)
        }
      }
    }
    return directory
  })
  cache.set(key, { tenantId: scope.tenantId, at: now, promise })
  promise.catch(() => {
    if (cache.get(key)?.promise === promise) cache.delete(key)
  })
  return promise
}

export function invalidateStockPreparationOperatorHomeDirectory(scope: IntegrationScope): void {
  for (const [key, entry] of cache) {
    if ((entry.tenantId ?? '') === (scope.tenantId ?? '')) cache.delete(key)
  }
}

/**
 * Test seam ONLY. Clears every throttle window so specs that mount the home page's directory read
 * more than once do not silently reuse an earlier test's fetch (and, symmetrically, so a dedicated
 * throttle test starts from a clean slate). Never called from application code.
 */
export function resetStockPreparationOperatorHomeDirectoryThrottle(): void {
  cache.clear()
  cacheSession = null
}
