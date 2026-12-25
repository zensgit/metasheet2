// 项目列表的「更多筛选」、网址里的筛选条件和最近导出 — the PURE half.
//
// This was 项目查询's module (P2-1). That page was merged into 项目列表 on 2026-12-25, so the union, the
// status predicate and the chip counts are the list's own now; what stays here is what only the query
// page had: the source filter, the URL state bits and what a missing 「最近导出」 may say.
//
// VALUES-FREE, AND THE ONE THING THAT IS NOT. The SEARCH TERM is something a person typed. It lives in
// the list's ref and in the reader's own address bar, and nowhere else: nothing here sends a request,
// writes storage or logs.
import type {
  StockPreparationOperatorDirectory,
  StockPreparationOperatorProject,
} from './confirmationQueue'
import { STOCK_PREP_HOME_FILTER_KEYS } from './operatorHomeCards'

/** The status chips the list can show: the five shared posture keys plus its own 「待填写」. */
export const STOCK_PREP_LIST_STATUS_KEYS = [...STOCK_PREP_HOME_FILTER_KEYS, 'fill'] as const
export type StockPrepListStatusKey = typeof STOCK_PREP_LIST_STATUS_KEYS[number]

/** U2 / N1's per-row `sources` vocabulary, named once so the filter and the row agree by construction. */
export type StockPrepProjectSource = 'mvp' | 'pull_target'

/**
 * 二级筛选「来源」 — which store answered for this project.
 *
 * `both` is a SUBSET of `mvp` and of `pull_target`, not a fourth disjoint bucket: a row the archive
 * and the pull target both know satisfies 「平台登记」 (Q8: formerly 「归档过」) and 「自助拉取过」 and 「两者都有」. Stated here
 * because the alternative reading (mvp = archive-ONLY) is equally defensible and silently produces a
 * different list; whichever one ships has to be written down where the predicate lives.
 */
export const STOCK_PREP_PROJECT_QUERY_SOURCE_KEYS = ['all', 'mvp', 'pull_target', 'both'] as const
export type StockPrepProjectQuerySourceKey = typeof STOCK_PREP_PROJECT_QUERY_SOURCE_KEYS[number]

/**
 * U2 / N1's `sources` of one directory row, or `null` when nobody answered (a row only this browser
 * remembers, or a backend that predates the contract). `null` is NOT an empty array: 「没有来源」 and
 * 「没人告诉我来源」 are different facts.
 */
export function stockPrepProjectSources(
  project: StockPreparationOperatorProject | null | undefined,
): readonly StockPrepProjectSource[] | null {
  if (!Array.isArray(project?.sources)) return null
  // An array that carried ONLY unknown members is still an answer: `[]`, so the row matches only 「全部」.
  return (['mvp', 'pull_target'] as const).filter((source) => project!.sources!.includes(source))
}

export function matchesStockPrepProjectSource(
  sources: readonly StockPrepProjectSource[] | null,
  source: StockPrepProjectQuerySourceKey,
): boolean {
  if (source === 'all') return true
  // 「看不到来源」 matches 「全部」 and nothing else. Putting an unanswered row into `mvp` (or into
  // `pull_target`) would be this screen inventing the one fact it was not told.
  if (sources === null) return false
  if (source === 'both') return sources.includes('mvp') && sources.includes('pull_target')
  return sources.includes(source)
}

/**
 * Does this directory carry the registry's `archived` flag at all? Without it a directory row can only
 * report its pending count, and the other statuses come from this computer's own memory.
 */
export function stockPrepProjectQueryArchiveKnown(
  directory: StockPreparationOperatorDirectory | null,
): boolean {
  const projects = Array.isArray(directory?.projects) ? directory!.projects : []
  return projects.some((project) => typeof project.archived === 'boolean')
}

/**
 * May the 来源 filter be offered at all? TRUE only when at least one DIRECTORY row carries a `sources`
 * array. A filter over a field nobody answered would return an empty list for every choice but 「全部」,
 * which reads as 「这一类一个都没有」. So the control is DISABLED and says why (G4: 看不到 ≠ 没有), and the
 * caller must clamp the filter to 「全部」: `?source=mvp` from a shared link would otherwise empty the
 * list with the one control that could undo it greyed out.
 */
export function stockPrepProjectQuerySourceAvailable(
  directory: StockPreparationOperatorDirectory | null,
): boolean {
  const projects = Array.isArray(directory?.projects) ? directory!.projects : []
  return projects.some((project) => Array.isArray(project.sources))
}

// ---------------------------------------------------------------------------
// THE URL STATE BITS
// ---------------------------------------------------------------------------
//
// Read with clamps, written without defaults. A repeated parameter (`?status=a&status=b`) is a real
// shape a shared link can carry: the FIRST value wins, and an unrecognised one falls back to the default.

/** The retired 项目查询 page's `?tab=`. Its links open 项目列表 with the same filters. */
export const STOCK_PREP_RETIRED_QUERY_TAB = 'project-query'

/** Every query key the list owns. The shell drops them when another page is active. */
export const STOCK_PREP_LIST_URL_KEYS = ['q', 'status', 'source', 'sel', 'pull', 'detail', 'removed'] as const

export interface StockPrepListQuery {
  search: string
  status: StockPrepListStatusKey
  source: StockPrepProjectQuerySourceKey
  /** The project whose summary is open, or ''. */
  selection: string
  /** 只看物料变更确认. */
  pullOnly: boolean
  /** Each row shows its source and last export. */
  showDetails: boolean
  /** Projects this computer removed from the list are shown too. */
  includeRemoved: boolean
  /** The link was made by the retired 项目查询 page. Never written back. */
  fromQueryPage: boolean
}

function firstQueryValue(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : null
}

/** The bound on both free-text bits. Read and write share it, or a reload would change the filter. */
const QUERY_VALUE_MAX = 120

/**
 * The list state a URL asks for. 项目查询 always showed the source, the last export and the projects this
 * computer had removed from the list, so its links open the list with those two options on.
 */
export function stockPrepListQueryFromRoute(query: Record<string, unknown>): StockPrepListQuery {
  const status = firstQueryValue(query.status) as StockPrepListStatusKey
  const source = firstQueryValue(query.source) as StockPrepProjectQuerySourceKey
  const fromQueryPage = firstQueryValue(query.tab) === STOCK_PREP_RETIRED_QUERY_TAB
  return {
    search: (firstQueryValue(query.q) ?? '').slice(0, QUERY_VALUE_MAX),
    status: STOCK_PREP_LIST_STATUS_KEYS.includes(status) ? status : 'all',
    source: STOCK_PREP_PROJECT_QUERY_SOURCE_KEYS.includes(source) ? source : 'all',
    selection: (firstQueryValue(query.sel) ?? '').trim().slice(0, QUERY_VALUE_MAX),
    pullOnly: firstQueryValue(query.pull) === '1',
    showDetails: fromQueryPage || firstQueryValue(query.detail) === '1',
    includeRemoved: fromQueryPage || firstQueryValue(query.removed) === '1',
    fromQueryPage,
  }
}

/** The same state as query values — a default is `undefined`, so the caller deletes the key. */
export function stockPrepListUrlState(
  state: StockPrepListQuery,
): Record<typeof STOCK_PREP_LIST_URL_KEYS[number], string | undefined> {
  return {
    q: state.search.trim().slice(0, QUERY_VALUE_MAX) || undefined,
    status: state.status === 'all' ? undefined : state.status,
    source: state.source === 'all' ? undefined : state.source,
    sel: state.selection.trim().slice(0, QUERY_VALUE_MAX) || undefined,
    pull: state.pullOnly ? '1' : undefined,
    detail: state.showDetails ? '1' : undefined,
    removed: state.includeRemoved ? '1' : undefined,
  }
}

// ---------------------------------------------------------------------------
// 最近导出 — 「—」 vs 「从未」
// ---------------------------------------------------------------------------

export type StockPrepLastExportDisplay = 'timestamp' | 'never' | 'unknown'

/**
 * WHAT AN ABSENT `lastExportAt` IS ALLOWED TO SAY.
 *
 * U2 / N6 reads the export stamps out of a BOUNDED window of the values-free audit trail, and
 * `lastExportAtMayBeIncomplete` is the directory's own statement about whether that window could be
 * trusted to be exhaustive. So a `null` on a row means one of two very different things:
 *
 *   * `lastExportAtMayBeIncomplete === false` — the window was read in full and this project is not
 *     in it. 「从未导出过」 is then a fact, and saying it is useful.
 *   * anything else (`true`, or the field absent because nobody opted in / this backend predates the
 *     contract) — the row may have been exported before the window, or the window may not have been
 *     readable at all. The only honest rendering is 「—」. Saying 「从未导出过」 here is how somebody
 *     re-exports a file that already went out, or reports that nobody ever received one.
 *
 * `undefined` is therefore NOT coerced to `false`. That coercion is the exact silent-degrade this
 * whole U2 contract was written to prevent.
 */
export function stockPrepLastExportDisplay(
  lastExportAt: string | null,
  lastExportAtMayBeIncomplete: boolean | undefined,
): StockPrepLastExportDisplay {
  if (typeof lastExportAt === 'string' && lastExportAt.length > 0) return 'timestamp'
  return lastExportAtMayBeIncomplete === false ? 'never' : 'unknown'
}
