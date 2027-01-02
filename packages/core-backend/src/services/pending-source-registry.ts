/**
 * 待办中心 v1 首切片 — `PendingSourceRegistry` (todo-center-design-lock §3/§4).
 *
 * The todo center is a pure projection: it does not own a table and does not judge visibility
 * itself. Each domain (approval and task today; comment / e-learning in later slices, per the lock's
 * §2 accession table) registers ONE source exposing its own "what is pending for this viewer" and
 * "how many" queries; the registry only aggregates.
 *
 * Fail-closed AND discriminable (lock §3 hard constraint): a source that throws must not crash the
 * whole response, must not silently read as "zero pending", and must not be reported as visible —
 * it is marked `unavailable` in the per-source status map, the other sources' results are
 * unaffected, and the caller (routes/todo.ts) always answers 200 so a genuine "zero, checked" state
 * (`ok` + 0) stays distinguishable from "could not check" (`unavailable`).
 */

import { Logger } from '../core/logger'

export interface PendingItem {
  source: string
  id: string
  title: string
  dueAt?: string | null
  /** Stored calendar due date (YYYY-MM-DD), supplied only by the task source. */
  dueDate?: string | null
  /** Stored local due time (HH:mm:ss), supplied only by the task source; empty means all-day. */
  dueTime?: string | null
  href: string
  updatedAt: string
  /** Domain-specific: true when the viewer's own action would be accepted right now (approval
   *  source only, for the current slice — see `approval-pending-source.ts`). Absent for a source
   *  that has no such notion. */
  actionable?: boolean
  /** Domain-specific: the approval source's `approval_instances.workflow_key` (`null` when unset),
   *  so a client can pick a sub-type presentation by key rather than by title prefix —撤销锁
   *  增补 P-11 (b), landed on this lock's §3 `PendingItem` contract (RATIFY 追记 2026-09-28).
   *  Absent for a source that has no such notion. */
  workflowKey?: string | null
  /** Domain-specific: true when this item can only be handled on its details page, because the in-place
   *  decision endpoint refuses it (approval source: an approval started for a batch of table records).
   *  Absent otherwise. */
  detailsOnly?: boolean
}

/** The three required identity fields §3.0 pins for the approval source, plus optional session
 *  fields (see the amendment record in the phase-1 design); used as the ONE shape every
 *  registered source is handed today. A future source needing a different projection of the viewer
 *  widens this type rather than each source inventing its own — see the lock's §3 "不得自行判断可见
 *  性,也不得自己拼第二份 pending 谓词" constraint. */
export interface PendingViewer {
  actorId: string
  roles: string[]
  permissions: string[]
  /** The authenticated session's organization, `null` when the session has none. Set by
   *  `routes/todo.ts`. A realtime push has no request: there it is the organization of the event in
   *  strict organization mode and absent otherwise. A source that needs it treats absent and `null`
   *  alike. */
  orgId?: string | null
  /** The viewer's validated IANA time zone, `null` when the request sent none or an invalid one. Same
   *  note as `orgId`. */
  timeZone?: string | null
}

export type PendingSourceStatus = 'ok' | 'unavailable'

export interface PendingSource {
  name: string
  /** The permission code of this source's own read routes. A viewer sees this source in the todo
   *  center only when that code admits them (`routes/todo.ts`). Required: `register()` refuses a
   *  blank value, so every source has declared who may read it. */
  permission: string
  listPendingForUser(viewer: PendingViewer): Promise<PendingItem[]>
  /** Optional per §3: "缺省由 list 派生" — when absent, the registry counts `listPendingForUser`'s
   *  result length instead of issuing a second query. */
  countPendingForUser?(viewer: PendingViewer): Promise<number>
}

/** Limits an aggregate to the named sources. Omitted = every registered source. A name that is not
 *  registered is ignored, and registration order is kept whatever order the names come in. */
export interface PendingSourceQueryOptions {
  sources?: readonly string[]
}

export interface PendingItemsResult {
  items: PendingItem[]
  sources: Record<string, PendingSourceStatus>
}

export interface PendingCountResult {
  count: number
  sources: Record<string, PendingSourceStatus>
}

const logger = new Logger('PendingSourceRegistry')

/** Structured, value-free failure signal for a source's fail-closed catch (acceptance finding F-2,
 *  `todo-center-real-browser-acceptance-20260920.md` §6 P2: two bare `catch` blocks below had zero
 *  logging, so a source outage was invisible to the backend). Logs the failing source's name and
 *  the error's `message`/`code` — never the error's stack or any query result — so an outage
 *  becomes observable without widening what a degraded response can leak to the client. The
 *  request's tenant is NOT duplicated here: `Logger`'s own `mergeMeta` already attaches it as
 *  `tenant_id` from the same `getRequestContext()` (gate report impl-gate-B1-f2-logging-and-B2-
 *  rebase-20260920.md P3-2 — a second `org` key here would just be the identical value under a
 *  second name, free to drift out of sync with the logger's own field later). Purely an
 *  operational signal: the fail-closed return shape (`sources[name] = 'unavailable'`) and every
 *  existing degradation assertion are unchanged. */
function logSourceFailure(op: 'list' | 'count', sourceName: string, error: unknown): void {
  const rawCode = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  logger.warn(`Pending source '${sourceName}' failed to ${op} pending items; reporting unavailable`, {
    sourceId: sourceName,
    error: error instanceof Error ? error.message : String(error),
    code: typeof rawCode === 'string' || typeof rawCode === 'number' ? rawCode : undefined,
  })
}

export class PendingSourceRegistry {
  private readonly sources = new Map<string, PendingSource>()

  /** Idempotent by source name — re-registering (e.g. once per server instance in tests) replaces
   *  rather than duplicates. */
  register(source: PendingSource): void {
    if (typeof source.permission !== 'string' || source.permission.trim().length === 0) {
      throw new Error(`Pending source '${source.name}' must declare the permission its read routes use`)
    }
    this.sources.set(source.name, source)
  }

  /** Every registered source's name and permission code, in registration order. */
  sourceEntries(): ReadonlyArray<Readonly<{ name: string; permission: string }>> {
    return [...this.sources.values()].map(({ name, permission }) => ({ name, permission }))
  }

  /** Every registered source's name, in registration order. */
  sourceNames(): string[] {
    return [...this.sources.keys()]
  }

  /** Test-only escape hatch: a suite that wants a clean registry (e.g. to register a
   *  deliberately-throwing stub for criterion B) can reset before registering its own sources. */
  clear(): void {
    this.sources.clear()
  }

  private selectSources(options?: PendingSourceQueryOptions): PendingSource[] {
    const registered = [...this.sources.values()]
    if (!options?.sources) return registered
    const wanted = new Set(options.sources)
    return registered.filter((source) => wanted.has(source.name))
  }

  async listPendingForUser(viewer: PendingViewer, options?: PendingSourceQueryOptions): Promise<PendingItemsResult> {
    const items: PendingItem[] = []
    const sources: Record<string, PendingSourceStatus> = {}
    for (const source of this.selectSources(options)) {
      try {
        const sourceItems = await source.listPendingForUser(viewer)
        items.push(...sourceItems)
        sources[source.name] = 'ok'
      } catch (error) {
        // Fail-closed: this source contributes nothing and is flagged `unavailable`, never folded
        // into "zero pending" and never allowed to 500 the aggregate response. This assignment is
        // the ONLY statement in this catch the fail-closed contract depends on, so it runs before
        // the (best-effort) failure log, and the log is wrapped in its own try/catch — gate report
        // impl-gate-B1-f2-logging-and-B2-rebase-20260920.md P3-1: `logSourceFailure` was the only
        // statement here that can throw, and it ran BEFORE this assignment, so a throw inside it
        // (e.g. `String(error)` on a hostile `Symbol.toPrimitive`) would have skipped the
        // assignment entirely and let the exception escape `listPendingForUser` — turning a single
        // source outage into a 500 for the whole aggregate response, exactly the state
        // `routes/todo.ts`'s "reaching here means a bug in the aggregation layer, not a source
        // outage" comment says must never happen.
        sources[source.name] = 'unavailable'
        try {
          logSourceFailure('list', source.name, error)
        } catch {
          // Logging is a diagnostic nicety; the fail-closed degradation above already happened.
          // Swallow so an unexpected throw from the logger itself can never turn a per-source
          // outage into an aggregate 500.
        }
      }
    }
    return { items, sources }
  }

  async countPendingForUser(viewer: PendingViewer, options?: PendingSourceQueryOptions): Promise<PendingCountResult> {
    let count = 0
    const sources: Record<string, PendingSourceStatus> = {}
    for (const source of this.selectSources(options)) {
      try {
        if (source.countPendingForUser) {
          count += await source.countPendingForUser(viewer)
        } else {
          const sourceItems = await source.listPendingForUser(viewer)
          count += sourceItems.length
        }
        sources[source.name] = 'ok'
      } catch (error) {
        // Same ordering/wrapping rationale as `listPendingForUser` above (P3-1): the degrading
        // assignment must not depend on the (best-effort) log succeeding.
        sources[source.name] = 'unavailable'
        try {
          logSourceFailure('count', source.name, error)
        } catch {
          // See the sibling catch above — logging failures must never escape here.
        }
      }
    }
    return { count, sources }
  }
}

/** Process-wide singleton — registered against in `index.ts` at server-setup time (mirrors every
 *  other route-level singleton service in this codebase) and consumed by `routes/todo.ts`. */
export const pendingSourceRegistry = new PendingSourceRegistry()
