/**
 * Viewer-facing date/time display for the task detail page. Timed deadlines and completion
 * instants render in the viewer's local time. All-day deadlines retain their stored date,
 * because the backend's derived end-of-day instant can fall on another day in the viewer's zone.
 *
 * (P3-3 correction: this used to be shown as the RAW ISO string, with a comment claiming the
 * backend already resolved the viewer-relevant representation. Viewer-local formatting now
 * happens here instead.)
 *
 * `timeZone` is optional and exists ONLY so a test can pin a deterministic zone for a fixed
 * instant — every production call site omits it, so `Intl` resolves the browser's own zone.
 *
 * M4 FE-0 (design §9.1): the language is a parameter — `locale` (a BCP-47 tag handed to `Intl`)
 * and, for `formatDueDisplay`, the `labels` table that supplies the placeholder and the
 * time-zone brackets. Both default to the zh-CN forms, so a call that passes neither renders
 * byte-for-byte what it rendered before; the views pass `'zh-CN'` / `'en-US'` and the matching
 * table from `useLocale()`.
 */
import { TASKS_ZH, type TasksText } from './labels'

export function formatViewerInstant(value: string, timeZone?: string, locale = 'zh-CN'): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: false,
    ...(timeZone ? { timeZone } : {}),
  }).format(date)
}

export interface TaskDueFields {
  /** Absolute due instant, including the derived end of the day for all-day tasks.
   *  Only timed tasks and older bodies without a stored date display this viewer-local. */
  dueAt: string | null
  /** `'YYYY-MM-DD'`, set for all-day and timed tasks. A WALL-CLOCK date, not an instant — never
   *  round-tripped through `Date`/`Intl` (doing so would silently reinterpret it in whatever zone
   *  the host happens to run in). */
  dueDate: string | null
  /** `'HH:MM:SS'`, optionally set alongside `dueDate`. Same wall-clock caveat as `dueDate`. */
  dueTime: string | null
  timeZone: string | null
}

/** The three label-table entries the all-day form reads. */
export type TasksDueLabels = Pick<TasksText, 'noDueDate' | 'timeZoneOpen' | 'timeZoneClose'>

/** A stored date without a time is all-day, even when the backend sends a derived `dueAt`.
 *  Display that date as given, with the task's zone in label brackets when present.
 *  Timed tasks and older bodies without a stored date display `dueAt` viewer-local.
 *  Without an instant, display the stored date and optional time; neither means no due date.
 *
 *  `labels` and `locale` travel together: the TIMED branch formats through `Intl` with `locale`,
 *  the ALL-DAY branch reads its brackets and the no-due placeholder from `labels`. */
export function formatDueDisplay(
  task: TaskDueFields,
  labels: TasksDueLabels = TASKS_ZH,
  locale = 'zh-CN',
): string {
  if (task.dueAt && (!task.dueDate || task.dueTime)) return formatViewerInstant(task.dueAt, undefined, locale)
  if (task.dueDate) {
    const withTime = task.dueTime ? `${task.dueDate} ${task.dueTime.slice(0, 5)}` : task.dueDate
    return task.timeZone ? `${withTime}${labels.timeZoneOpen}${task.timeZone}${labels.timeZoneClose}` : withTime
  }
  return labels.noDueDate
}

/** The start fields of a task (M4, PR-3a S4; absent from an older detail body). Both are
 *  WALL-CLOCK values — there is no start instant — with the same caveat as `dueDate` / `dueTime`. */
export interface TaskStartFields {
  /** `'YYYY-MM-DD'`. */
  startDate?: string | null
  /** `'HH:MM:SS'` from the server. */
  startTime?: string | null
  timeZone: string | null
}

/** The three label-table entries the start row reads. */
export type TasksStartLabels = Pick<TasksText, 'noStartDate' | 'timeZoneOpen' | 'timeZoneClose'>

/** The start row: the all-day form of `formatDueDisplay` — the date, the time in the minutes form
 *  when present, the zone in brackets — never round-tripped through `Date`; `noStartDate` when the
 *  task has no start date. */
export function formatStartDisplay(task: TaskStartFields, labels: TasksStartLabels = TASKS_ZH): string {
  if (!task.startDate) return labels.noStartDate
  const withTime = task.startTime ? `${task.startDate} ${task.startTime.slice(0, 5)}` : task.startDate
  return task.timeZone ? `${withTime}${labels.timeZoneOpen}${task.timeZone}${labels.timeZoneClose}` : withTime
}
