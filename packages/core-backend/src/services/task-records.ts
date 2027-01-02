/**
 * P0-A task persistence. SQL text and completion transitions come from task B.
 * This module only executes them.
 */
import type { PendingItem } from './pending-source-registry'
import { Logger } from '../core/logger'
import { query, transaction } from '../db/pg'
import { isBaseInsideFence, isSheetInsideFence } from '../org/object-org'
import { coreMetrics } from '../integration/metrics/metrics'
import { acquireTaskStructureLock, type TaskAdvisoryQuery } from '../db/task-advisory-locks'
import {
  buildTaskByIdCondition,
  buildTaskPendingCondition,
  buildTaskScopeCondition,
  can,
  canChangeCompletion,
  canChangeTaskMembers,
  resolveTaskRoles,
  TASK_VIEWS,
  type TaskAbility,
  type TaskListMembership,
  type TaskRole,
  type TaskScopeCondition,
  type TaskView,
} from '../tasks/task-access'
import { computeDueAt } from '../tasks/task-dates'
import {
  needsDefaultRemindPolicy,
  parseRemindAtInput,
  planTaskDates,
  resolveCreateRemindAt,
  TASK_EMPTY_DATE_FIELDS,
} from '../tasks/task-edit'
import {
  applyComplete,
  applyReopen,
  computeTaskDone,
  type TaskAssigneeRow,
  type TaskCompletionEvent,
  type TaskCompletionMode,
  type TaskReopenScope,
} from '../tasks/task-completion'
import { normalizeUserText } from '../tasks/task-ids'
import { toTaskListMemberships, visibleTaskListIds, type TaskListMemberRole } from '../tasks/task-lists'
import {
  isRelativeDueFilter,
  isTaskDueFilter,
  isTaskSort,
  parseTaskQueryPageParams,
  taskQueryCursorColumn,
  taskQueryPage,
  taskQueryPageClause,
  withDueFilter,
  type TaskListQuery,
} from '../tasks/task-list-query'
import { cursorTimestampSql, parsePageParams, TASK_PAGE_SORT_KEY, TASK_CURSOR_COLUMN, taskCursorPageClause, taskCursorPage, type TaskPageParams, type TaskPageParamsInput } from '../tasks/task-pagination'
import { pendingScopeForBadge } from '../tasks/task-settings'
import {
  isDispatchKey,
  isTaskSourceRef,
  TASK_SOURCE_TYPE_RECORD,
  type TaskSourceRef,
} from '../tasks/task-source-links'
import { fingerprintTaskCreate, isCreateKey, isPrintableId, isStorableText, resolveCreateAssigneeIds } from './task-create'
import { taskCountsSignal } from './task-counts-realtime'
import { subtaskProgressSql, visibleSubtasksSql } from './task-visible-subtasks'
import { newTaskEventId, newTaskId } from './task-ids-runtime'
import { canNudgeAny } from './task-nudge'
import { enqueueTaskEventNotifications, type WrittenTaskEvent } from './task-notification-producer'
import { assertActiveOrgMembers } from './task-org-members'
import { assertTaskAccess } from './task-member-access'
import { loadBadgeScope, loadRemindPolicy } from './task-user-settings'

export type Row = Record<string, unknown>

// The personal and named list endpoints share these columns. Keep wall-clock dates as SQL text
// so the PostgreSQL driver cannot reinterpret a calendar date in the server's time zone.
export const TASK_LIST_ROW_COLUMNS = `id, title, status, completion_mode, created_by, due_at,
       due_date::text AS due_date, due_time::text AS due_time, time_zone`

// Only the personal views bind the viewer at $1.
const PERSONAL_TASK_ROW_COLUMNS = `${TASK_LIST_ROW_COLUMNS}, completed_at, ${subtaskProgressSql('$1')}, EXISTS (
         SELECT 1 FROM task_assignees a
         WHERE a.task_id = tasks.id AND a.user_id = $1 AND a.completed_at IS NOT NULL
       ) AS "viewerCompleted", EXISTS (
         SELECT 1 FROM task_assignees a WHERE a.task_id = tasks.id AND a.user_id = $1
       ) AS "viewerAssigned", (
         SELECT json_build_object('done', count(a.completed_at), 'total', count(*))
         FROM task_assignees a WHERE a.task_id = tasks.id
       ) AS assignee_progress`

export interface Db {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>
}

export function fail(status: number, code: string): never {
  throw Object.assign(new Error(code), { status, code })
}

function asQuery(client: { query: TaskAdvisoryQuery }): TaskAdvisoryQuery {
  return (sql, params) => client.query(sql, params)
}

/** Non-transactional `Db` for read paths that do not need the structure lock
 * (task-structure.ts's comment reads and parent-candidates). */
export const plainDb: Db = {
  query: async (sql, params) => {
    const result = await query<Row>(sql, params)
    return { rows: result.rows }
  },
}

export type TaskListPageOperation = 'task-list.items' | 'task-list.members' | 'task-list.events' | 'task-list.groups' | 'task-list.placements'

const taskReadLogger = new Logger('TaskReadSnapshot')

/** Keep the rows and total of a task page on one database snapshot. */
export function withTaskReadSnapshot<T>(
  operation: TaskListPageOperation | 'tasks.page' | 'tasks.events',
  read: (db: Db) => Promise<T>,
): Promise<T> {
  return transaction(async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const slowMs = parseInt(process.env.DB_SLOW_MS || '500', 10)
    const labels = { pool: 'main' }
    return read({
      async query(sql, params) {
        const start = Date.now()
        let result: { rows: Row[] }
        try {
          result = await db.query(sql, params)
        } catch (error) {
          coreMetrics.increment('db_query_errors_total', labels)
          throw error
        }
        const elapsed = Date.now() - start
        coreMetrics.histogram('db_query_duration_ms', elapsed, labels)
        if (elapsed > slowMs) {
          coreMetrics.increment('db_slow_queries_total', labels)
          taskReadLogger.warn(`Slow query: ${elapsed}ms - ${operation}`)
        }
        return result
      },
    })
  })
}

function sameInstant(left: Date | null, right: Date | null): boolean {
  if (left === null || right === null) return left === right
  return left.getTime() === right.getTime()
}

function changedAssigneeRows(before: TaskAssigneeRow[], after: TaskAssigneeRow[]): TaskAssigneeRow[] {
  const prior = new Map(before.map((row) => [row.userId, row.completedAt]))
  return after.filter((row) => !sameInstant(prior.get(row.userId) ?? null, row.completedAt))
}

/**
 * `wholeTaskConfirmed: false` is a page saying it asked for no confirmation, because it showed a
 * write to the part of the caller alone. Assignees and mode can change without a new version, so
 * this is checked on the rows read under the lock: in `any` mode the write covers every assignee,
 * in `all` mode it can only reach someone else by clearing their part (reopening with scope `all`).
 * `true` covers whoever is assigned by then, as the question names no people. A client that sends
 * nothing keeps the old answer.
 */
function requireWholeTaskConfirmed(
  confirmed: unknown,
  actorId: string,
  mode: string,
  rows: readonly TaskAssigneeRow[],
  changed: readonly TaskAssigneeRow[],
  flipped: boolean,
): void {
  if (confirmed !== undefined && typeof confirmed !== 'boolean') fail(422, 'INVALID_WHOLE_TASK_CONFIRMED')
  if (confirmed !== false) return
  // Taking back one's own part can also flip an `all` task to open; that is still one's own part.
  const affected = mode === 'any' && (flipped || changed.length > 0) ? rows : changed
  if (affected.some((row) => row.userId !== actorId)) fail(409, 'WHOLE_TASK_UNCONFIRMED')
}

/** The user ids of assignee rows, for the counts signal (task-counts-realtime.ts). */
export function assigneeIds(rows: readonly { userId: string }[]): string[] {
  return rows.map((row) => row.userId)
}

// The structure lock is transaction-scoped. Reads of the task, the caller's
// row role, and assignee rows must happen after it is held, on this client.
export async function withOrgStructure<T>(orgId: string, run: (db: Db) => Promise<T>): Promise<T> {
  return transaction(async (client) => {
    const db: Db = {
      query: async (sql, params) => {
        const result = await client.query(sql, params)
        return { rows: result.rows as Row[] }
      },
    }
    // First statement, so a REPEATABLE READ database default cannot freeze the snapshot.
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await acquireTaskStructureLock(asQuery(client), orgId)
    return run(db)
  })
}

/**
 * The answer to a create. A create with a `source` stored its link (`sourceLinked`); a resend of a
 * dispatch key already used by the same dispatcher in the same org is answered with that earlier
 * task (`reused`) and writes nothing. A create without a source is exactly `{ id, version }`.
 */
export interface CreatedTask {
  id: string
  version: number
  reused?: true
  sourceLinked?: true
  /** The new task's reminder time had already passed, so no reminder will be sent. Ordinary creates only. */
  reminderMissed?: true
  /** Created into the list the request named, in the same transaction. */
  listed?: true
}

/**
 * The earlier dispatch made with `dispatchKey` by this dispatcher in this org, if any. Matched on the
 * columns of `uq_tsrc_dispatch_key`. A soft-deleted task is still found: a resend of the same attempt
 * answers with the task that attempt made.
 */
async function findDispatchedTask(db: Db, input: { orgId: string; creatorId: string; dispatchKey: string }): Promise<{
  taskId: string
  version: number
  sheetId: string
  recordId: string
} | null> {
  const result = await db.query(
    `SELECT l.task_id, l.sheet_id, l.record_id, t.version
     FROM task_source_links l
     JOIN tasks t ON t.id = l.task_id AND t.org_id = l.org_id
     WHERE l.org_id = $1 AND l.created_by = $2 AND l.dispatch_key = $3`,
    [input.orgId, input.creatorId, input.dispatchKey],
  )
  const row = result.rows[0]
  if (!row) return null
  return { taskId: String(row.task_id), version: Number(row.version), sheetId: String(row.sheet_id), recordId: String(row.record_id) }
}

async function findOrdinaryCreate(db: Db, input: { orgId: string; creatorId: string; createKey: string }): Promise<{
  taskId: string
  version: number
  fingerprint: string
  deleted: boolean
} | null> {
  const result = await db.query(
    `SELECT id, version, create_key_fingerprint, deleted_at
     FROM tasks
     WHERE org_id = $1 AND created_by = $2 AND create_key = $3`,
    [input.orgId, input.creatorId, input.createKey],
  )
  const row = result.rows[0]
  if (!row) return null
  return {
    taskId: String(row.id),
    version: Number(row.version),
    fingerprint: String(row.create_key_fingerprint),
    deleted: row.deleted_at !== null,
  }
}

export async function createTask(input: {
  orgId: string
  creatorId: string
  title: unknown
  assignees: unknown
  completionMode?: unknown
  dueDate?: unknown
  dueTime?: unknown
  startDate?: unknown
  startTime?: unknown
  timeZone?: unknown
  remindAt?: unknown
  /** The record a dispatch comes from, parsed and gated by the route (task-source-links.ts). */
  source?: TaskSourceRef | null
  /** The client's retry key for one dispatch; only with `source`. */
  dispatchKey?: string | null
  /** The client's retry key for one ordinary create; never with record-dispatch fields. */
  createKey?: unknown
  /** Puts the new task into a list, in the transaction that creates it (`createTaskInList`). */
  list?: { id: string; add: (db: Db, taskId: string) => Promise<void> }
}): Promise<CreatedTask> {
  if (input.createKey !== undefined && (
    input.source !== undefined || input.dispatchKey !== undefined || !isCreateKey(input.createKey)
  )) fail(422, 'INVALID_CREATE_KEY')
  const createKey = input.createKey === undefined ? null : input.createKey as string
  const title = normalizeUserText(input.title)
  // A title Postgres cannot store exactly as sent (U+0000, lone surrogate)
  // is the same 422 as a blank one (M3R3-IN-3, M3R3-IN-4).
  if (title === null || !isStorableText(title)) fail(422, 'INVALID_TITLE')
  const mode: TaskCompletionMode = input.completionMode === undefined ? 'all' : input.completionMode === 'any' ? 'any' : input.completionMode === 'all' ? 'all' : fail(422, 'INVALID_MODE')
  const assignees = resolveCreateAssigneeIds({ assignees: input.assignees, creatorId: input.creatorId })
  // RULED(2026-10-07): [R03] dates, zone and remindAt are validated before the transaction opens.
  const dates = planTaskDates(TASK_EMPTY_DATE_FIELDS, input)
  if (dates.ok === false) fail(422, dates.reason.toUpperCase())
  const remind = parseRemindAtInput(input.remindAt)
  if (remind.ok === false) fail(422, 'INVALID_REMIND_AT')
  const fingerprint = createKey === null ? null : fingerprintTaskCreate({
    title,
    assignees,
    completionMode: mode,
    dates: dates.next,
    dueAt: dates.dueAt,
    remindAt: remind.remindAt,
    listId: input.list?.id,
  })
  const source = input.source ?? null
  const dispatchKey = input.dispatchKey ?? null
  if (source !== null && !isTaskSourceRef(source)) fail(422, 'INVALID_SOURCE')
  if (dispatchKey !== null && (source === null || !isDispatchKey(dispatchKey))) fail(422, 'INVALID_DISPATCH_KEY')
  const id = newTaskId()
  const counts = taskCountsSignal().forOrganization(input.orgId)
  const created = await transaction(async (client): Promise<CreatedTask> => {
    const q = asQuery(client)
    const db: Db = { query: async (sql, params) => ({ rows: (await client.query(sql, params)).rows as Row[] }) }
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await acquireTaskStructureLock(q, input.orgId)
    // A resend of a dispatch key is looked up after the lock, so two resends of one key queue here
    // and the second finds the first one's task, and before the member and task access tests below,
    // so a resend whose assignee has lost either since is answered with the task already made. The
    // same key for another sheet or record is 422 INVALID_DISPATCH_KEY. Either way nothing is written.
    if (source !== null && dispatchKey !== null) {
      const earlier = await findDispatchedTask(db, { orgId: input.orgId, creatorId: input.creatorId, dispatchKey })
      if (earlier) {
        if (earlier.sheetId !== source.sheetId || earlier.recordId !== source.recordId) fail(422, 'INVALID_DISPATCH_KEY')
        return { id: earlier.taskId, version: earlier.version, reused: true, sourceLinked: true }
      }
    }
    const earlierOrdinary = createKey === null ? null : await findOrdinaryCreate(db, {
      orgId: input.orgId,
      creatorId: input.creatorId,
      createKey,
    })
    if (earlierOrdinary && (earlierOrdinary.deleted || earlierOrdinary.fingerprint !== fingerprint)) {
      fail(409, 'CREATE_KEY_CONFLICT')
    }
    // RULED(2026-10-07): [R17] [N2] every assignee other than
    // the creator must be an active member of the org, the login test (task-org-members.ts); any
    // other id is 422 INACTIVE_ORG_MEMBER and nothing is written. Inside the transaction, after the
    // lock, before the first INSERT. ASSUMPTION(task-m4): [own-16] the creator is never looked up,
    // so a create that names only the creator, or nobody, sends no lookup (the helper sends nothing
    // for an empty list).
    await assertActiveOrgMembers(db, input.orgId, assignees.filter((userId) => userId !== input.creatorId))
    // Then every assignee other than the creator must be able to use tasks (task-member-access.ts);
    // any other id is 422 ASSIGNEE_TASK_ACCESS_REQUIRED and nothing is written. The creator is exempt
    // on this call only.
    await assertTaskAccess(db, assignees.filter((userId) => userId !== input.creatorId))
    // The list is part of the fingerprint, so the earlier send put its task into this same list.
    const listed = input.list ? { listed: true as const } : {}
    if (earlierOrdinary) return { id: earlierOrdinary.taskId, version: earlierOrdinary.version, ...listed }
    const policy = needsDefaultRemindPolicy({ remindAt: remind.remindAt, dueDate: dates.next.dueDate })
      ? await loadRemindPolicy(db, { orgId: input.orgId, actorId: input.creatorId })
      : null
    const remindAt = resolveCreateRemindAt({ remindAt: remind.remindAt, dates: dates.next, dueAt: dates.dueAt, policy })
    // The first five binds keep their M2 positions; the M4 columns follow.
    await q(
      `INSERT INTO tasks (id, org_id, title, completion_mode, created_by,
                          due_date, due_time, start_date, start_time, time_zone, due_at, remind_at,
                          create_key, create_key_fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13, $14)`,
      [
        id, input.orgId, title, mode, input.creatorId,
        dates.next.dueDate, dates.next.dueTime, dates.next.startDate, dates.next.startTime, dates.next.timeZone,
        isoOrNull(dates.dueAt), isoOrNull(remindAt), createKey, fingerprint,
      ],
    )
    if (assignees.length > 0) {
      // One statement for every assignee row (M3R3-IN-2).
      await q(
        `INSERT INTO task_assignees (task_id, user_id, assigned_by)
         SELECT $1, u.user_id, $3 FROM unnest($2::text[]) AS u(user_id)`,
        [id, assignees, input.creatorId],
      )
    }
    if (source !== null) {
      // The record the task was dispatched from, ids only, in the same transaction as the task.
      await q(
        `INSERT INTO task_source_links (task_id, org_id, source_type, sheet_id, record_id, view_id, base_id, created_by, dispatch_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id, input.orgId, TASK_SOURCE_TYPE_RECORD, source.sheetId, source.recordId,
          source.viewId, source.baseId, input.creatorId, dispatchKey,
        ],
      )
    }
    const createdEventId = newTaskEventId()
    const createdEvent = await db.query(
      `INSERT INTO task_events (id, task_id, actor_id, event_type) VALUES ($1, $2, $3, 'created') RETURNING occurred_at`,
      [createdEventId, id, input.creatorId],
    )
    if (input.list) await input.list.add(db, id)
    // Outbox rows for the `created` event, in this transaction, after the writes: one per assignee
    // other than the creator (2-D1); none while the delivery switches are off. A resend answered above
    // writes no event and so no row.
    await enqueueTaskEventNotifications(db, {
      orgId: input.orgId,
      taskId: id,
      createdBy: input.creatorId,
      events: [{ id: createdEventId, type: 'created', actorId: input.creatorId, occurredAt: null }],
    })
    // RULED(2026-10-07): [R16] a new task's assignees (none before the write); an empty list sends
    // nothing. ASSUMPTION(task-m4): [own-3c-08] a creator who is the only assignee is a recipient.
    counts.note({ before: [], after: assignees })
    // A new row starts at the column default, version 1.
    if (source !== null) return { id, version: 1, sourceLinked: true }
    // The scan sends nothing due before this event was written. A resend answered above does not say so again.
    const writtenAt = createdEvent.rows[0]?.occurred_at
    const missed = remindAt !== null && writtenAt !== undefined && remindAt.getTime() < new Date(writtenAt as string | Date).getTime()
    return { id, version: 1, ...listed, ...(missed ? { reminderMissed: true as const } : {}) }
  })
  // RULED(2026-10-07): [R16] sent only once the transaction above committed.
  counts.publish()
  return created
}

/** Instants are bound as ISO-8601 UTC text so the driver never re-renders them in a local zone. */
export function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString()
}

// Page validation maps parser failures to INVALID_LIMIT, INVALID_OFFSET or INVALID_CURSOR.
// Values are never clamped; the comment list keeps its separate INVALID_PAGE contract.
export function parseTaskPage(input: TaskPageParamsInput): TaskPageParams {
  const parsed = parsePageParams(input)
  if (parsed.ok === false) fail(422, parsed.reason.toUpperCase())
  return parsed.params
}

function pageOrDefault(page: TaskPageParams | undefined): TaskPageParams {
  if (page) return page
  return parseTaskPage({})
}

/** `ORDER BY <stable key> LIMIT $n OFFSET $n+1`, numbered after the condition's own parameters. */
function pageClause(condParams: unknown[], page: TaskPageParams): { sql: string; params: unknown[] } {
  const n = condParams.length + 1
  return {
    sql: `ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $${n} OFFSET $${n + 1}`,
    params: [...condParams, page.limit, page.offset],
  }
}

/**
 * G2-core: the closed set of `GET /api/tasks?status=`. The filter reads the task's own
 * `tasks.status`, never the viewer's assignee row, so an all-mode task the viewer alone has
 * completed is still `open` (lock §12 gate 4: visible is not pending).
 */
export const TASK_STATUS_FILTERS = ['open', 'done', 'all'] as const
export type TaskStatusFilter = (typeof TASK_STATUS_FILTERS)[number]

// RULED(2026-10-09): G2-core — the status filter is orthogonal to the five views, and the list and
// its total share one condition. ASSUMPTION(task-g2): an absent status is `all` (the rows before
// G2-core; gate 19 and gate 4 row sets unchanged); whether the server default becomes `open` is an
// owner question (design task-g2-core-design-20261011.md §5). Each clause is a fixed string chosen
// by the closed-set value after validation: no request text reaches the SQL, the bind slots stay
// `$1`/`$2` and `taskCursorPageClause` numbers on.
// The clause is added here, after the view condition, and not in `buildTaskScopeCondition`: that
// builder is the org single-emission point and `/pending` derives from it.
const TASK_STATUS_CLAUSE: Readonly<Record<TaskStatusFilter, string>> = {
  open: " AND tasks.status = 'open'",
  done: " AND tasks.status = 'done'",
  all: '',
}

function taskStatusClause(status: string | undefined): string {
  const value = status === undefined ? 'all' : status
  if (!TASK_STATUS_FILTERS.includes(value as TaskStatusFilter)) fail(422, 'INVALID_STATUS')
  return TASK_STATUS_CLAUSE[value as TaskStatusFilter]
}

// Basic title search on `GET /api/tasks?q=`: a literal, case-insensitive substring of the title, on
// top of the view and status. The value is normalized the way a title is when it is stored (NFC,
// edge trim), so a query matches the stored spelling; the limit counts code points, like the list
// name's. Nothing left after the trim, text Postgres cannot take as a parameter, or a longer value
// is 422 INVALID_QUERY. An absent query adds no clause and no parameter.
const TASK_SEARCH_MAX_CODEPOINTS = 100

function escapeTaskSearchTerm(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&')
}

function taskSearchPattern(q: string): string {
  const term = normalizeUserText(q)
  if (term === null || !isStorableText(term) || [...term].length > TASK_SEARCH_MAX_CODEPOINTS) fail(422, 'INVALID_QUERY')
  return `%${escapeTaskSearchTerm(term)}%`
}

interface TaskViewInput {
  orgId: string
  actorId: string
  view: string
  status?: string
  q?: string
}

// RULED(2026-10-07): [R04] list membership never enters the personal view arms.
function taskViewCondition(input: TaskViewInput): TaskScopeCondition {
  if (!TASK_VIEWS.includes(input.view as TaskView)) fail(422, 'INVALID_VIEW')
  const statusClause = taskStatusClause(input.status)
  const pattern = input.q === undefined ? null : taskSearchPattern(input.q)
  const cond = buildTaskScopeCondition({
    view: input.view as TaskView,
    actorParam: input.actorId,
    orgParam: input.orgId,
  })
  if (pattern === null) return { sql: `${cond.sql}${statusClause}`, params: cond.params }
  // After the view and status clauses, numbered after the condition's own parameters; `taskCursorPageClause`
  // numbers on from there.
  const params = [...cond.params, pattern]
  return { sql: `${cond.sql}${statusClause} AND tasks.title ILIKE $${params.length} ESCAPE '\\'`, params }
}

async function readTaskRows(db: Db, cond: TaskScopeCondition, page: TaskPageParams) {
  const paged = taskCursorPageClause(cond.params, page)
  const result = await db.query(
    `SELECT ${PERSONAL_TASK_ROW_COLUMNS}, ${TASK_CURSOR_COLUMN} FROM tasks WHERE ${cond.sql} ${paged.sql}`,
    paged.params,
  )
  return taskCursorPage(result.rows, page.limit)
}

async function readTaskCount(db: Db, cond: TaskScopeCondition): Promise<number> {
  const result = await db.query(`SELECT count(*)::text AS n FROM tasks WHERE ${cond.sql}`, cond.params)
  return Number(result.rows[0]?.n ?? 0)
}

/** [own-10] Pair the page and its unpaged total under one predicate and snapshot, even for an empty page. */
export async function listTasksPage(input: TaskViewInput & { page?: TaskPageParams }): Promise<{ items: Row[]; total: number; nextCursor: string | null }> {
  const cond = taskViewCondition(input)
  return withTaskReadSnapshot('tasks.page', async (db) => {
    const page = await readTaskRows(db, cond, pageOrDefault(input.page))
    const total = await readTaskCount(db, cond)
    return { ...page, total }
  })
}

/**
 * The time a relative due filter compares with: the start of this transaction, or the time a cursor
 * brings. A cursor's time is usable while it is not in the future, at most 24 hours old and, with a
 * viewer zone, still on the viewer's day. The database's clock decides, since it also set that time.
 */
async function readDueBase(db: Db, cursorBase: string | null, viewerTz: string | null): Promise<string> {
  const result = await db.query(
    `SELECT ${cursorTimestampSql('clock.base')} AS base,
            clock.base <= now() AND clock.base >= now() - interval '24 hours'
              AND ($2::text IS NULL OR (clock.base AT TIME ZONE $2::text)::date = (now() AT TIME ZONE $2::text)::date) AS usable
     FROM (SELECT COALESCE($1::timestamptz, now()) AS base) AS clock`,
    [cursorBase, viewerTz],
  )
  const row = result.rows[0]
  if (row?.usable !== true) fail(422, 'INVALID_CURSOR')
  return String(row.base)
}

/**
 * `GET /api/tasks` with `due` or `sort` (task-list-query.ts): the view, status and search condition of
 * `listTasksPage`, narrowed by the due filter and read in the requested order. Refused in the order
 * page, view, status, query, sort, due, and last a cursor that belongs to another query.
 */
export async function listTaskQueryPage(input: TaskViewInput & {
  sort: unknown
  due: unknown
  viewerTz: string | null
  page: TaskPageParamsInput
}): Promise<{ items: Row[]; total: number; nextCursor: string | null; applied: Pick<TaskListQuery, 'sort' | 'due'> }> {
  const parsed = parseTaskQueryPageParams(input.page)
  if (parsed.ok === false) fail(422, parsed.reason.toUpperCase())
  const { cursor, limit } = parsed.params
  const scope = taskViewCondition(input)
  const sort = input.sort === undefined ? null : isTaskSort(input.sort) ? input.sort : fail(422, 'INVALID_SORT')
  const due = input.due === undefined ? 'any' : isTaskDueFilter(input.due) ? input.due : fail(422, 'INVALID_DUE')
  const relative = isRelativeDueFilter(due)
  const viewerTz = relative ? input.viewerTz : null
  if (cursor && (cursor.sort !== sort || cursor.due !== due || cursor.viewerTz !== viewerTz)) fail(422, 'INVALID_CURSOR')
  return withTaskReadSnapshot('tasks.page', async (db) => {
    const base = relative ? await readDueBase(db, cursor?.base ?? null, viewerTz) : null
    const listQuery: TaskListQuery = { sort, due, base, viewerTz }
    const cond = withDueFilter(scope, listQuery)
    const paged = taskQueryPageClause(cond.params, listQuery.sort, parsed.params)
    const result = await db.query(
      `SELECT ${PERSONAL_TASK_ROW_COLUMNS}, ${taskQueryCursorColumn(listQuery.sort)} FROM tasks WHERE ${cond.sql} ${paged.sql}`,
      paged.params,
    )
    const page = taskQueryPage(result.rows, limit, listQuery)
    return { ...page, total: await readTaskCount(db, cond), applied: { sort: listQuery.sort, due: listQuery.due } }
  })
}

/**
 * One task dispatched from a multitable record, as the record's list of tasks answers it: ids, the
 * title, the status and the dates. `isMine` is whether the viewer created it. No retry key and no
 * value from the record.
 */
export interface RecordTaskItem {
  id: string
  title: string
  status: string
  completionMode: string
  dueAt: string | null
  dueDate: string | null
  createdBy: string
  createdAt: string | null
  isMine: boolean
}

function instantText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const at = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

/**
 * The tasks linked to one record (`task_source_links`) that the viewer could open from the task
 * centre: live tasks of the viewer's org on which the viewer is an assignee, a follower or the
 * creator (the `any_role` scope, whose org clause is the single emission; list identity does not
 * enter a list). Newest first, at most `limit`, `hasMore` from a `limit + 1` probe. Nothing is
 * counted, so a reader learns nothing about tasks they cannot open.
 *
 * With `dispatchKey`, only the viewer's own dispatch made with that key from this record: the link's
 * creator is the viewer and its key is the one given, so 0 or 1 rows, and `hasMore` is false.
 */
export async function listRecordTasks(input: {
  orgId: string
  actorId: string
  sheetId: string
  recordId: string
  limit: number
  dispatchKey?: string | null
}): Promise<{ items: RecordTaskItem[]; hasMore: boolean }> {
  const dispatchKey = input.dispatchKey ?? null
  if (dispatchKey !== null && !isDispatchKey(dispatchKey)) fail(422, 'INVALID_DISPATCH_KEY')
  // $1 actor and $2 org come from the scope builder; this query's own binds start at $3.
  const scope = buildTaskScopeCondition({ view: 'any_role', actorParam: input.actorId, orgParam: input.orgId })
  const params: unknown[] = [...scope.params, input.sheetId, input.recordId, TASK_SOURCE_TYPE_RECORD]
  let keyed = ''
  if (dispatchKey !== null) {
    params.push(dispatchKey)
    keyed = ` AND l.created_by = $1 AND l.dispatch_key = $${params.length}`
  }
  params.push(dispatchKey !== null ? 1 : input.limit + 1)
  const result = await query<Row>(
    `SELECT tasks.id, tasks.title, tasks.status, tasks.completion_mode, tasks.due_at,
            tasks.due_date::text AS due_date, tasks.created_by, tasks.created_at
     FROM tasks
     JOIN task_source_links l ON l.task_id = tasks.id AND l.org_id = tasks.org_id
     WHERE l.sheet_id = $3 AND l.record_id = $4 AND l.source_type = $5${keyed}
       AND ${scope.sql}
     ORDER BY tasks.created_at DESC, tasks.id DESC
     LIMIT $${params.length}`,
    params,
  )
  const rows = dispatchKey !== null ? result.rows : result.rows.slice(0, input.limit)
  const items = rows.map((row): RecordTaskItem => ({
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    completionMode: String(row.completion_mode),
    dueAt: instantText(row.due_at),
    dueDate: calendarDate(row.due_date),
    createdBy: String(row.created_by),
    createdAt: instantText(row.created_at),
    isMine: String(row.created_by) === input.actorId,
  }))
  return { items, hasMore: dispatchKey === null && result.rows.length > input.limit }
}

function calendarDate(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
  return null
}

function clockTime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{2}:\d{2}(?::\d{2})?)/.exec(value)
  return match ? match[1] : null
}

export function toTaskPendingItem(row: Row): PendingItem {
  const id = String(row.id)
  const updatedAt = row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at))
  const item: PendingItem = {
    source: 'task',
    id,
    title: String(row.title),
    href: `/tasks/${id}`,
    updatedAt: updatedAt.toISOString(),
  }
  const storedDue = row.due_at instanceof Date ? row.due_at : row.due_at ? new Date(String(row.due_at)) : null
  const dueDate = calendarDate(row.due_date)
  if (dueDate) {
    item.dueDate = dueDate
    item.dueTime = clockTime(row.due_time)
  }
  const dueAt = storedDue && !Number.isNaN(storedDue.getTime())
    ? storedDue
    : dueDate && typeof row.time_zone === 'string'
      ? computeDueAt({ dueDate, dueTime: clockTime(row.due_time), timeZone: row.time_zone })
      : null
  if (dueAt && !Number.isNaN(dueAt.getTime())) item.dueAt = dueAt.toISOString()
  return item
}

export async function listPending(input: {
  orgId: string
  actorId: string
  viewerTz: string | null
  page?: TaskPageParams
}): Promise<PendingItem[]> {
  const cond = buildTaskPendingCondition({
    actorParam: input.actorId,
    orgParam: input.orgId,
    scope: 'all_open',
    viewerTzParam: input.viewerTz,
  })
  const paged = pageClause(cond.params, pageOrDefault(input.page))
  const result = await query<Row>(
    `SELECT id, title, updated_at, due_at, due_date::text AS due_date, due_time::text AS due_time, time_zone FROM tasks WHERE ${cond.sql} ${paged.sql}`,
    paged.params,
  )
  return result.rows.map(toTaskPendingItem)
}

/** Unpaged row count of `/pending` (always the `all_open` scope; never reads the badge setting). */
export async function countPendingList(input: { orgId: string; actorId: string }): Promise<number> {
  const cond = buildTaskPendingCondition({
    actorParam: input.actorId,
    orgParam: input.orgId,
    scope: 'all_open',
    viewerTzParam: null,
  })
  const result = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM tasks WHERE ${cond.sql}`,
    cond.params,
  )
  return Number(result.rows[0]?.n ?? 0)
}

export async function getTask(input: { orgId: string; actorId: string; taskId: string }): Promise<Row> {
  // A non-printable id (U+0000 included) can match no row; 404 before SQL.
  if (!isPrintableId(input.taskId)) fail(404, 'NOT_FOUND')
  // RULED(2026-10-07): [R04] fetch by id, then decide visibility from the role set (list
  // identity included); a row the caller cannot view is the same 404 as a missing row.
  const cond = buildTaskByIdCondition({ taskIdParam: input.taskId, orgParam: input.orgId })
  const result = await query<Row>(
    `SELECT id, title, status, completion_mode, created_by, due_at, parent_id, depth, version,
            due_date::text AS due_date, due_time::text AS due_time, time_zone,
            description, start_date::text AS start_date, start_time::text AS start_time, remind_at
     FROM tasks WHERE ${cond.sql}`,
    cond.params,
  )
  const row = result.rows[0]
  if (!row) fail(404, 'NOT_FOUND')
  const assigneeResult = await query<Row>(
    `SELECT user_id, completed_at FROM task_assignees WHERE task_id = $1`,
    [input.taskId],
  )
  const assignees = assigneeResult.rows.map((entry) => ({
    userId: String(entry.user_id),
    completedAt: entry.completed_at instanceof Date
      ? entry.completed_at
      : entry.completed_at
        ? new Date(String(entry.completed_at))
        : null,
  }))
  const followers = await query<Row>(
    `SELECT user_id FROM task_followers WHERE task_id = $1 ORDER BY user_id`,
    [input.taskId],
  )
  const followerIds = followers.rows.map((entry) => String(entry.user_id))
  const memberships = await loadActorListMemberships(plainDb, [input.taskId], input.actorId)
  const roleRow = {
    createdBy: String(row.created_by),
    assigneeIds: assignees.map((entry) => entry.userId),
    followerIds,
  }
  const roles = resolveTaskRoles(roleRow, input.actorId, memberships.get(input.taskId) ?? [])
  if (!can(roles, 'view')) fail(404, 'NOT_FOUND')
  const dueAt = row.due_at instanceof Date
    ? row.due_at
    : row.due_at
      ? new Date(String(row.due_at))
      : null
  const children = await loadVisibleChildren(input.orgId, input.taskId, input.actorId)
  const remindAt = row.remind_at instanceof Date
    ? row.remind_at
    : row.remind_at
      ? new Date(String(row.remind_at))
      : null
  // The record the task was dispatched from, read after the view check: ids only, the same for every
  // viewer. A task without one has no `source` key.
  const sourceResult = await query<Row>(
    `SELECT sheet_id, record_id, view_id, base_id FROM task_source_links WHERE task_id = $1 AND org_id = $2`,
    [input.taskId, input.orgId],
  )
  const sourceRow = sourceResult.rows[0]
  // A link can outlive the record. Its sheet and optional base still have to belong to this organization.
  const access = { actingOrgId: input.orgId }
  const showSource = sourceRow && await isSheetInsideFence(plainDb.query, String(sourceRow.sheet_id), access)
    && (sourceRow.base_id == null || await isBaseInsideFence(plainDb.query, String(sourceRow.base_id), access))
  const waiting = assignees.filter((entry) => entry.completedAt === null && entry.userId !== input.actorId).map((entry) => entry.userId)
  const canNudge = String(row.created_by) === input.actorId && row.status === 'open' && waiting.length > 0
    && await canNudgeAny(plainDb, input.orgId, waiting)
  return {
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    completionMode: String(row.completion_mode),
    createdBy: String(row.created_by),
    dueAt: dueAt && !Number.isNaN(dueAt.getTime()) ? dueAt.toISOString() : null,
    dueDate: calendarDate(row.due_date),
    dueTime: clockTime(row.due_time),
    timeZone: typeof row.time_zone === 'string' ? row.time_zone : null,
    assignees: assignees.map((entry) => ({
      userId: entry.userId,
      completedAt: entry.completedAt ? entry.completedAt.toISOString() : null,
    })),
    canComplete: canChangeCompletion(roles, 'complete', assignees.length),
    canReopen: canChangeCompletion(roles, 'reopen', assignees.length),
    followers: followerIds,
    canEdit: can(roles, 'edit'),
    // RULED(2026-10-07): [own-53]: the predicate of the four assignee / follower
    // writes, over the direct roles only.
    canManageMembers: canChangeTaskMembers({ task: roleRow, me: input.actorId }),
    canDelete: can(roles, 'delete'),
    canComment: can(roles, 'comment'),
    canLeave: can(roles, 'leave'),
    // Absent where nobody could be reached: most environments send no work notifications.
    ...(canNudge ? { canNudge: true as const } : {}),
    version: Number(row.version),
    parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    depth: Number(row.depth),
    children,
    // RULED(2026-10-07): [R03] detail fields added in PR-3a, assembled after the view check.
    description: typeof row.description === 'string' ? row.description : null,
    startDate: calendarDate(row.start_date),
    startTime: clockTime(row.start_time),
    remindAt: remindAt && !Number.isNaN(remindAt.getTime()) ? remindAt.toISOString() : null,
    // RULED(2026-10-07): [own-25] (a2); ASSUMPTION(task-m4): [own-46] list ids, assembled after the
    // view check: every list holding the task for its creator, the caller's own lists for anyone
    // else.
    listIds: visibleTaskListIds({
      isTaskCreator: roles.includes('creator'),
      taskListIds: await loadTaskListIds(plainDb, input.taskId),
      memberListIds: (memberships.get(input.taskId) ?? []).map((membership) => membership.listId),
    }),
    ...(showSource
      ? {
          source: {
            kind: TASK_SOURCE_TYPE_RECORD,
            sheetId: String(sourceRow.sheet_id),
            recordId: String(sourceRow.record_id),
            viewId: typeof sourceRow.view_id === 'string' ? sourceRow.view_id : null,
            baseId: typeof sourceRow.base_id === 'string' ? sourceRow.base_id : null,
          },
        }
      : {}),
  }
}

/**
 * Visible direct children of `taskId`, using the same scope as the page counts. Invisible children are
 * omitted, never turn the parent into a 404 (contract §3.2). Ordered by id
 * byte order (`COLLATE "C"`, matching the pure `parentCandidates`' sort).
 */
async function loadVisibleChildren(orgId: string, taskId: string, actorId: string): Promise<Row[]> {
  const result = await query<Row>(
    `SELECT child.id, child.title, child.status, child.completion_mode AS "completionMode", child.depth
     ${visibleSubtasksSql('$1', '$3')} ORDER BY child.id COLLATE "C"`,
    [taskId, orgId, actorId],
  )
  return result.rows
}

/**
 * The acting user's list identities on each of `taskIds`: one row per (task, list) where the task
 * is an item of the list and the user is a member of it. RULED(2026-10-07): [R04] archived lists
 * still count (archiving does not change visibility). A list grants a role on a task only when the
 * list row's org_id equals the task row's org_id; the comparison is made here, on the two rows, for
 * every caller (ASSUMPTION(task-m4): [own-37] enforces the same equality on the item rows
 * themselves). The caller's org
 * is applied where the task ids are selected (the org predicate of `task-access.ts`).
 */
export async function loadActorListMemberships(
  db: Db,
  taskIds: string[],
  actorId: string,
): Promise<Map<string, TaskListMembership[]>> {
  const byTask = new Map<string, TaskListMembership[]>()
  if (taskIds.length === 0) return byTask
  const result = await db.query(
    `SELECT tli.task_id, tlm.list_id, tlm.role
     FROM task_list_items tli
     JOIN tasks t ON t.id = tli.task_id
     JOIN task_lists tl ON tl.id = tli.list_id AND tl.org_id = t.org_id
     JOIN task_list_members tlm ON tlm.list_id = tli.list_id AND tlm.user_id = $2
     WHERE tli.task_id = ANY($1)`,
    [taskIds, actorId],
  )
  const rowsByTask = new Map<string, Array<{ listId: string; role: TaskListMemberRole }>>()
  for (const row of result.rows) {
    const taskId = String(row.task_id)
    const entry = { listId: String(row.list_id), role: String(row.role) as TaskListMemberRole }
    const list = rowsByTask.get(taskId)
    if (list) list.push(entry)
    else rowsByTask.set(taskId, [entry])
  }
  for (const [taskId, rows] of rowsByTask) byTask.set(taskId, toTaskListMemberships(rows))
  return byTask
}

/**
 * Every list holding `taskId`, read on `db`. A list counts only when its org is the task row's org,
 * compared on the two rows as in `loadActorListMemberships` ([own-37]: the composite foreign keys
 * already refuse an item whose list and task are in different orgs; this covers rows written past
 * them). Archived lists count. Unordered.
 */
export async function loadTaskListIds(db: Db, taskId: string): Promise<string[]> {
  const result = await db.query(
    `SELECT tli.list_id
       FROM task_list_items tli
       JOIN tasks item_task ON item_task.id = tli.task_id
       JOIN task_lists holding_list ON holding_list.id = tli.list_id
        AND holding_list.org_id = item_task.org_id
      WHERE tli.task_id = $1`,
    [taskId],
  )
  return result.rows.map((row) => String(row.list_id))
}

export function groupUserIdsByTask(rows: Row[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const row of rows) {
    const taskId = String(row.task_id)
    const userId = String(row.user_id)
    const list = map.get(taskId)
    if (list) list.push(userId)
    else map.set(taskId, [userId])
  }
  return map
}

// RULED(2026-10-07): [R02] the badge count follows the caller's own `badge_scope` (no row:
// 'overdue'). ASSUMPTION(task-m4): [D5] [own-11] 'off' returns `null` before any query touches
// `tasks`; the route turns that into `{ count: 0, badgeScope: 'off' }`.
export async function countPending(input: { orgId: string; actorId: string; viewerTz: string | null }): Promise<number | null> {
  const scope = pendingScopeForBadge(await loadBadgeScope({ orgId: input.orgId, actorId: input.actorId }))
  if (scope === null) return null
  const cond = buildTaskPendingCondition({
    actorParam: input.actorId,
    orgParam: input.orgId,
    scope,
    viewerTzParam: input.viewerTz,
  })
  const result = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM tasks WHERE ${cond.sql}`,
    cond.params,
  )
  return Number(result.rows[0]?.n ?? 0)
}

export interface LoadedTask {
  createdBy: string
  mode: TaskCompletionMode
  status: string
  parentId: string | null
  depth: number
  version: number
}

export async function loadTask(db: Db, id: string, orgId: string): Promise<LoadedTask> {
  // A non-printable id (U+0000 included) can match no row; 404 before SQL,
  // so the driver never sees a value Postgres rejects as text.
  if (!isPrintableId(id)) fail(404, 'NOT_FOUND')
  const cond = buildTaskByIdCondition({ taskIdParam: id, orgParam: orgId })
  const result = await db.query(
    `SELECT created_by, completion_mode, status, parent_id, depth, version FROM tasks WHERE ${cond.sql}`,
    cond.params,
  )
  const row = result.rows[0]
  if (!row) fail(404, 'NOT_FOUND')
  return {
    createdBy: String(row.created_by),
    mode: row.completion_mode === 'any' ? 'any' : 'all',
    status: String(row.status),
    parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    depth: Number(row.depth),
    version: Number(row.version),
  }
}

/**
 * The acting user's role set on one task (creator / assignee / follower / list roles), plus the
 * assignee rows it was resolved from, read on `db` (under the structure lock when `db` is the
 * locked client).
 */
export async function loadRowRoles(db: Db, input: {
  taskId: string
  actorId: string
  createdBy: string
}): Promise<{ roles: TaskRole[]; assignees: TaskAssigneeRow[] }> {
  const assignees = await loadAssignees(db, input.taskId)
  const followers = await db.query(
    `SELECT user_id FROM task_followers WHERE task_id = $1`,
    [input.taskId],
  )
  const memberships = await loadActorListMemberships(db, [input.taskId], input.actorId)
  const roles = resolveTaskRoles({
    createdBy: input.createdBy,
    assigneeIds: assignees.map((row) => row.userId),
    followerIds: followers.rows.map((row) => String(row.user_id)),
  }, input.actorId, memberships.get(input.taskId) ?? [])
  return { roles, assignees }
}

/**
 * 404 unless the acting user's role set grants `ability`. `complete` / `reopen` are not decided
 * here: those two go through `canChangeCompletion` in `completeTask` / `reopenTask`, which also
 * needs the assignee count, so there is one predicate for them, not two.
 */
export async function assertRowAbility(db: Db, input: {
  taskId: string
  actorId: string
  createdBy: string
  ability: TaskAbility
}): Promise<void> {
  if (input.ability === 'complete' || input.ability === 'reopen') {
    throw new TypeError(`assertRowAbility: ${input.ability} is decided by canChangeCompletion`)
  }
  const { roles } = await loadRowRoles(db, input)
  if (!can(roles, input.ability)) fail(404, 'NOT_FOUND')
}

export async function loadAssignees(db: Db, taskId: string): Promise<TaskAssigneeRow[]> {
  const result = await db.query(
    `SELECT user_id, completed_at FROM task_assignees WHERE task_id = $1`,
    [taskId],
  )
  return result.rows.map((row) => ({
    userId: String(row.user_id),
    completedAt: row.completed_at instanceof Date ? row.completed_at : row.completed_at ? new Date(String(row.completed_at)) : null,
  }))
}

export async function writeChangedAssignees(db: Db, taskId: string, before: TaskAssigneeRow[], after: TaskAssigneeRow[]): Promise<void> {
  for (const row of changedAssigneeRows(before, after)) {
    await db.query(
      `UPDATE task_assignees SET completed_at = $3 WHERE task_id = $1 AND user_id = $2`,
      [taskId, row.userId, row.completedAt],
    )
  }
}

export async function writeTaskDoneState(db: Db, taskId: string, done: boolean, now: Date): Promise<void> {
  if (done) {
    await db.query(
      `UPDATE tasks SET status = 'done', completed_at = $2, updated_at = now(), version = version + 1 WHERE id = $1`,
      [taskId, now],
    )
    return
  }
  await db.query(
    `UPDATE tasks SET status = 'open', completed_at = NULL, updated_at = now(), version = version + 1 WHERE id = $1`,
    [taskId],
  )
}

/**
 * Writes `events` and returns them as written, ids included (ASSUMPTION(task-m4): [own-3b-12]: the
 * notification producer reads the event ids, so each id is generated before its INSERT).
 */
export async function writeEvents(db: Db, taskId: string, events: TaskCompletionEvent[], fallbackAt: Date): Promise<WrittenTaskEvent[]> {
  const written: WrittenTaskEvent[] = []
  for (const event of events) {
    const id = newTaskEventId()
    const occurredAt = event.occurredAt ?? fallbackAt
    await db.query(
      `INSERT INTO task_events (id, task_id, actor_id, event_type, occurred_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, taskId, event.userId, event.type, occurredAt],
    )
    written.push({ id, type: event.type, actorId: event.userId, occurredAt })
  }
  return written
}

// RULED(2026-10-07): [R03] complete / reopen answer with `version`: the value read under the
// lock, plus one when this call flipped the task's status (the only write that bumps it here).
export async function completeTask(input: {
  orgId: string
  actorId: string
  taskId: string
  pending?: unknown
  wholeTaskConfirmed?: unknown
}): Promise<{ done: boolean; version: number }> {
  const counts = taskCountsSignal().forOrganization(input.orgId)
  const result = await withOrgStructure(input.orgId, async (db) => {
    const task = await loadTask(db, input.taskId, input.orgId)
    const { roles, assignees: rows } = await loadRowRoles(db, { ...input, createdBy: task.createdBy })
    // Lock §6.2: zero-assignee tasks are completed by the creator only. Refused here as the same
    // 404 as any other missing ability, before `applyComplete` (which throws for that case).
    if (!canChangeCompletion(roles, 'complete', rows.length)) fail(404, 'NOT_FOUND')
    // A creator or list editor can still complete a task after losing their assignment.
    // Membership and mode can change without advancing the task version.
    const { pending } = input
    if (pending !== undefined) {
      if (!pending || typeof pending !== 'object'
        || !('version' in pending) || typeof pending.version !== 'number' || !Number.isSafeInteger(pending.version) || pending.version < 1
        || !('completionMode' in pending) || (pending.completionMode !== 'all' && pending.completionMode !== 'any')) {
        fail(422, 'INVALID_PENDING')
      }
      if (task.status !== 'open' || pending.version !== task.version || pending.completionMode !== task.mode
        || !rows.some(row => row.userId === input.actorId && row.completedAt === null)) {
        fail(409, 'PENDING_CHANGED')
      }
    }
    const now = new Date()
    const next = applyComplete({
      mode: task.mode,
      rows,
      actorId: input.actorId,
      createdBy: task.createdBy,
      now,
      wasDone: task.status === 'done',
    })
    const flipped = (task.status === 'done') !== next.done
    requireWholeTaskConfirmed(input.wholeTaskConfirmed, input.actorId, task.mode, rows, changedAssigneeRows(rows, next.rows), flipped)
    await writeChangedAssignees(db, input.taskId, rows, next.rows)
    if (flipped) await writeTaskDoneState(db, input.taskId, next.done, now)
    const written = await writeEvents(db, input.taskId, next.events, now)
    // M4 PR-3b: outbox rows for the events that notify, in this transaction.
    await enqueueTaskEventNotifications(db, { orgId: input.orgId, taskId: input.taskId, createdBy: task.createdBy, events: written })
    // RULED(2026-10-07): [R16] the status or an assignee's completion changed: every assignee.
    if (flipped || changedAssigneeRows(rows, next.rows).length > 0) {
      counts.note({ before: assigneeIds(rows), after: assigneeIds(next.rows) })
    }
    return { done: next.done, version: flipped ? task.version + 1 : task.version }
  })
  // RULED(2026-10-07): [R16] sent only once the transaction above committed.
  counts.publish()
  return result
}

export async function reopenTask(input: {
  orgId: string
  actorId: string
  taskId: string
  scope?: TaskReopenScope
  wholeTaskConfirmed?: unknown
}): Promise<{ ok: true; version: number }> {
  const counts = taskCountsSignal().forOrganization(input.orgId)
  const result = await withOrgStructure<{ ok: true; version: number }>(input.orgId, async (db) => {
    const task = await loadTask(db, input.taskId, input.orgId)
    const { roles, assignees: rows } = await loadRowRoles(db, { ...input, createdBy: task.createdBy })
    // Lock §6.2, same as `completeTask`.
    if (!canChangeCompletion(roles, 'reopen', rows.length)) fail(404, 'NOT_FOUND')
    const now = new Date()
    const next = applyReopen({
      mode: task.mode,
      rows,
      actorId: input.actorId,
      createdBy: task.createdBy,
      scope: input.scope,
      wasDone: task.status === 'done',
    })
    const done = computeTaskDone({ mode: task.mode, assigneeRows: next.rows })
    const flipped = (task.status === 'done') !== done
    requireWholeTaskConfirmed(input.wholeTaskConfirmed, input.actorId, task.mode, rows, changedAssigneeRows(rows, next.rows), flipped)
    await writeChangedAssignees(db, input.taskId, rows, next.rows)
    if (flipped) await writeTaskDoneState(db, input.taskId, done, now)
    const written = await writeEvents(db, input.taskId, next.events, now)
    // M4 PR-3b: outbox rows for the events that notify, in this transaction.
    await enqueueTaskEventNotifications(db, { orgId: input.orgId, taskId: input.taskId, createdBy: task.createdBy, events: written })
    // RULED(2026-10-07): [R16] same rule as `completeTask`.
    if (flipped || changedAssigneeRows(rows, next.rows).length > 0) {
      counts.note({ before: assigneeIds(rows), after: assigneeIds(next.rows) })
    }
    return { ok: true, version: flipped ? task.version + 1 : task.version }
  })
  // RULED(2026-10-07): [R16] sent only once the transaction above committed.
  counts.publish()
  return result
}
