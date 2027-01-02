// Package 2 (S-G2): the link from a task's detail back to the multitable record it was dispatched
// from. PURE, no I/O, no router: it returns the app path, and the detail renders it with
// `<router-link>`, which resolves it through the router (so an app served under a sub-path gets its
// base) — the same route and `?recordId=` query the record drawer and the comment inbox open a record
// with (`/multitable/:sheetId/:viewId`, router/types.ts).
//
// Ids only: nothing is read from the record, and the task page never asks whether the viewer may
// read it — the record page decides that when the link is followed.
//
// The link is REFUSED (`null`, the row then shows without a link) when the source has no view (the
// route needs a view segment) or when any id is not a plain path segment. The rule mirrors the
// service's `isValidSourceId` (core-backend tasks/task-source-links.ts): printable ASCII, 1..255,
// not `.` or `..`, none of `/ ? # % \`. The service refuses such ids at create, so a refusal here
// only meets a body the service did not write.
import { ROUTE_PATHS } from '../router/types'
import type { TaskDetailSource } from './tasksApi'

/** Upper bound on a source id, the service's `TASK_SOURCE_ID_MAX_LENGTH`. */
export const TASK_SOURCE_ID_MAX_LENGTH = 255

const PRINTABLE_ASCII = /^[!-~]+$/
const PATH_SEGMENT_BREAKERS = /[/?#%\\]/

/** Whether `value` is an id the link may carry: the service's source-id rule. */
export function isPlainSourceSegment(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= TASK_SOURCE_ID_MAX_LENGTH
    && PRINTABLE_ASCII.test(value)
    && value !== '.'
    && value !== '..'
    && !PATH_SEGMENT_BREAKERS.test(value)
}

/**
 * The app path of the record a task came from, `/multitable/<sheet>/<view>?baseId=<base>&recordId=<record>`
 * (`baseId` only when the source carries one), or `null` when no link can be built: no `viewId`, or
 * an id that is not a plain path segment. Every id is URI-encoded.
 */
export function taskSourceRecordPath(source: TaskDetailSource): string | null {
  const { sheetId, recordId, viewId, baseId } = source
  if (viewId === null) return null
  if (!isPlainSourceSegment(sheetId) || !isPlainSourceSegment(viewId) || !isPlainSourceSegment(recordId)) return null
  if (baseId !== null && !isPlainSourceSegment(baseId)) return null
  const query = new URLSearchParams()
  if (baseId !== null) query.set('baseId', baseId)
  query.set('recordId', recordId)
  return `/multitable/${encodeURIComponent(sheetId)}/${encodeURIComponent(viewId)}?${query.toString()}`
}

function taskTextPath(raw: string, origin: string, base: string): string | null {
  try {
    const url = new URL(raw, origin)
    if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith(`${base}/`) || raw.includes('\\')) return null
    const path = url.pathname.slice(base.length)
    const [, section, rawId, rawView, extra] = path.split('/')
    const id = decodeURIComponent(rawId ?? '')
    if (!isPlainSourceSegment(id) || extra !== undefined) return null
    if (`/${section}` === ROUTE_PATHS.APPROVAL_LIST || section === 'approval') {
      if (rawView !== undefined || /^(pending|history|new|attendance|metrics|batch-transfer)$/i.test(id)) return null
    } else if (`/${section}` === ROUTE_PATHS.MULTITABLE_HOME) {
      const view = decodeURIComponent(rawView ?? '')
      if (!isPlainSourceSegment(view) || /^(templates|learning-results)$/i.test(id)) return null
      if (id.toLowerCase() === 'comments' && view.toLowerCase() === 'inbox') return null
      const record = url.searchParams.get('recordId') || new URLSearchParams(url.hash.slice(1)).get('recordId')
      if (!isPlainSourceSegment(record)) return null
    } else return null
    return path + url.search + url.hash
  } catch {
    return null
  }
}

// Match at a text boundary so a path inside another site's URL never becomes a link. The punctuation
// that ends a sentence is not part of the address.
const TEXT_URL = /(?:^|[\s（【《“‘，。！？、；：]|\p{Script=Han}(?=https?:))\(?((?:https?:\/\/|\/(?!\/))[^\s<>"，。！？、；：（）)【】《》“”‘’]*[^\s<>"，。！？、；：（）)【】《》“”‘’.,;:!?'])/giu

export function taskTextParts(text: string, origin: string, base: string): { text: string; to?: string }[] {
  const parts: { text: string; to?: string }[] = []
  let start = 0
  for (const match of text.matchAll(TEXT_URL)) {
    const raw = match[1]
    const to = taskTextPath(raw, origin, base)
    if (!to) continue
    const index = match.index + match[0].length - raw.length
    if (index > start) parts.push({ text: text.slice(start, index) })
    parts.push({ text: raw, to })
    start = index + raw.length
  }
  if (start < text.length) parts.push({ text: text.slice(start) })
  return parts
}
