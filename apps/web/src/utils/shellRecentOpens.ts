/**
 * 最近 / Recent: what the signed-in person opened recently, for the platform top bar's 最近 menu.
 *
 * TWO RULES THIS MODULE EXISTS TO KEEP.
 *
 * 1. One list per person. The list is stored under a key that carries the current user's stable
 *    id (the token's subject claim), never the e-mail and never the token. With no known user
 *    nothing is read and nothing is written, so two people sharing one browser never see each
 *    other's list, and a signed-out tab records nothing. (The multitable's own recent-bases list,
 *    multitable/utils/base-local-state.ts, is per person too and takes its id from
 *    `readShellRecentUserId` below. Its old browser-wide key is deleted there, never read here.)
 *
 * 2. Ids only. An entry is `{ kind, id, openedAt }`, plus the sheet and view of a base (the
 *    route needs them to open it). No name, no label, no path is stored. Names and access are
 *    resolved when the menu is shown, from data the app loads anyway (the apps catalog, the
 *    bases list, the 更多 menu's own entries), and an entry that does not resolve is not shown.
 *    Every field is whitelisted on write AND on read, so a stored entry carrying anything else
 *    (an older format, a hand edit) is read back without it and written back without it.
 *
 * What is recorded (see `resolveShellRecentOpenFromRoute`): platform apps, multitable bases and
 * the plugin pages of the 更多 menu. Entries that are always on the bar (考勤, 审批中心, 待办中心,
 * 任务, 流程, 备料工作台) are recorded for mobile only. The 多维表 list page is not in the allowlist.
 *
 * Dependency-light on purpose: App.vue imports this, and most shell specs replace `useAuth` and
 * `vue-router` with small stubs. The user id comes from `authPrincipal.ts`, which nothing stubs.
 */
import { ref } from 'vue'
import { parseJwtPayload, readStoredToken } from '../composables/authPrincipal'

export type ShellRecentKind = 'app' | 'base' | 'page'

export interface ShellRecentOpen {
  kind: ShellRecentKind
  id: string
  openedAt: string
  /** Bases only: where the base was open, so the entry can link straight back to it. */
  sheetId?: string
  viewId?: string
}

/** How many entries are kept per person per category. The desktop menu shows the first `SHELL_RECENT_MENU_LIMIT`. */
export const SHELL_RECENT_STORE_LIMIT = 20
export const SHELL_RECENT_MENU_LIMIT = 8

const STORAGE_KEY_PREFIX = 'metasheet:shell:recent-opens:v1:user:'
/** Ids are opaque, but bounded: nothing unbounded goes into storage from a URL. */
const MAX_ID_LENGTH = 200
const KINDS: readonly ShellRecentKind[] = ['app', 'base', 'page']

/**
 * Bumped on every write in this tab, so an open menu re-reads its list. (Another tab's writes
 * are picked up the next time the menu opens: the list is re-read on every open.)
 */
export const shellRecentRevision = ref(0)

/**
 * The current user's stable id, from the session token's subject claim, or null when there is no
 * session or the token carries no subject. The same three claims, in the same order, as
 * `getAuthPrincipalKey()` reads; unlike that key, this never falls back to the token string and
 * carries no organization or switch epoch, so a person keeps one list across organization
 * switches and token refreshes. It is a storage partition, not an authorization value.
 */
export function readShellRecentUserId(): string | null {
  const token = readStoredToken()
  if (!token) return null
  const payload = parseJwtPayload(token)
  const subject = payload?.sub ?? payload?.userId ?? payload?.id
  if (typeof subject === 'string' && subject.trim().length > 0) return subject.trim()
  if (typeof subject === 'number' && Number.isFinite(subject)) return String(subject)
  return null
}

export function shellRecentStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${encodeURIComponent(userId)}`
}

function getStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH
}

/** The whitelisted copy of one entry, or null when it is not a valid entry. */
function sanitizeEntry(value: unknown): ShellRecentOpen | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const kind = record.kind
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) return null
  if (!isBoundedId(record.id)) return null
  if (typeof record.openedAt !== 'string' || Number.isNaN(Date.parse(record.openedAt))) return null
  if (kind === 'base') {
    // A base entry is useless without the place to open it at.
    if (!isBoundedId(record.sheetId) || !isBoundedId(record.viewId)) return null
    return { kind, id: record.id, openedAt: record.openedAt, sheetId: record.sheetId, viewId: record.viewId }
  }
  return { kind: kind as ShellRecentKind, id: record.id, openedAt: record.openedAt }
}

function entryKey(entry: Pick<ShellRecentOpen, 'kind' | 'id'>): string {
  return `${entry.kind}\u0000${entry.id}`
}

/** Newest first, one entry per kind+id (the newest), at most the store limit per category. */
function normalizeEntries(entries: readonly unknown[]): ShellRecentOpen[] {
  const valid = entries
    .map(sanitizeEntry)
    .filter((entry): entry is ShellRecentOpen => entry !== null)
    .sort((left, right) => Date.parse(right.openedAt) - Date.parse(left.openedAt))
  const seen = new Set<string>()
  const counts = { app: 0, base: 0 }
  const unique: ShellRecentOpen[] = []
  for (const entry of valid) {
    const key = entryKey(entry)
    if (seen.has(key)) continue
    // The six mobile-only pages must not displace desktop entries.
    if (entry.kind !== 'page' || !isMobileRecentPage(entry.id)) {
      const group = entry.kind === 'base' ? 'base' : 'app'
      if (counts[group] >= SHELL_RECENT_STORE_LIMIT) continue
      counts[group] += 1
    }
    seen.add(key)
    unique.push(entry)
  }
  return unique
}

/** The current user's list, newest first. Empty when no user is known. */
export function readShellRecentOpens(storage?: Storage | null): ShellRecentOpen[] {
  const userId = readShellRecentUserId()
  if (!userId) return []
  const target = getStorage(storage)
  if (!target) return []
  try {
    const raw = target.getItem(shellRecentStorageKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? normalizeEntries(parsed) : []
  } catch {
    return []
  }
}

/**
 * Put one open at the front of the current user's list. Does nothing (and returns []) when no
 * user is known or the entry is not valid.
 */
export function recordShellRecentOpen(
  open: { kind: ShellRecentKind; id: string; sheetId?: string; viewId?: string },
  options: { storage?: Storage | null; now?: Date } = {},
): ShellRecentOpen[] {
  const userId = readShellRecentUserId()
  if (!userId) return []
  const target = getStorage(options.storage)
  if (!target) return []
  const entry = sanitizeEntry({ ...open, openedAt: (options.now ?? new Date()).toISOString() })
  if (!entry) return []
  const next = normalizeEntries([entry, ...readShellRecentOpens(target).filter((item) => entryKey(item) !== entryKey(entry))])
  try {
    target.setItem(shellRecentStorageKey(userId), JSON.stringify(next))
  } catch {
    // Best-effort local state: a full or unavailable storage must not break navigation.
    return []
  }
  shellRecentRevision.value += 1
  return next
}

// The mode check installShellRecentRecorder was given. It also covers the opens recorded outside
// the router (the workbench's base opens), so a focused shell records nothing from either source.
let recordingAllowed: () => boolean = () => true

// Switching bases in the workbench can leave the URL unchanged.
let currentBase: { id: string; userId: string } | undefined

export function currentShellRecentBaseId(): string | undefined {
  return currentBase?.userId === readShellRecentUserId() ? currentBase.id : undefined
}

/** A base was opened (the workbench has resolved which base it is showing). */
export function recordShellRecentBaseOpen(baseId: string, sheetId: string, viewId: string): void {
  try {
    if (!recordingAllowed()) return
    const userId = readShellRecentUserId()
    if (userId) currentBase = { id: baseId, userId }
    recordShellRecentOpen({ kind: 'base', id: baseId, sheetId, viewId })
  } catch {
    // Recording is best-effort and must never disturb the workbench.
  }
}

/** The page id of a plugin view, `/p/:plugin/:viewId`. */
export function shellRecentPluginPageId(plugin: string, viewId: string): string {
  return `plugin:${plugin}/${viewId}`
}

/** The page id of a plugin view link path, or null when the path is not one. */
export function shellRecentPageIdFromPluginPath(path: string): string | null {
  const match = /^\/p\/([^/?#]+)\/([^/?#]+)$/.exec(path)
  if (!match) return null
  try {
    return shellRecentPluginPageId(decodeURIComponent(match[1]), decodeURIComponent(match[2]))
  } catch {
    return null
  }
}

/** Page ids of the two built-in 更多 pages that are recorded. */
export const SHELL_RECENT_PLM_PAGE_ID = 'plm'
export const SHELL_RECENT_DATA_FACTORY_PAGE_ID = 'data-factory'

const mobilePageByRoute = new Map([
  ['attendance', 'attendance'],
  ['attendance-admin-group-schedule', 'attendance'],
  ['attendance-admin-group-calendar', 'attendance'],
  ['attendance-admin-group-rules', 'attendance'],
  ['integration-stock-preparation', 'stock-prep'],
  ['todo-center', 'todo'],
  ['approval-list', 'approvals'],
  ['approval-create', 'approvals'],
  ['approval-detail', 'approvals'],
  ['approval-attendance', 'approvals'],
  ['tasks', 'tasks'],
  ['tasks-settings', 'tasks'],
  ['task-detail', 'tasks'],
  ['task-list-detail', 'tasks'],
  ['workflow-list', 'workflows'],
  ['workflow-designer', 'workflows'],
])
const mobilePageIds = new Set(mobilePageByRoute.values())

export function isMobileRecentPage(id: string): boolean {
  return mobilePageIds.has(id)
}

type RouteLike = {
  name?: unknown
  path?: unknown
  params?: Record<string, unknown>
}

function firstParam(value: unknown): string {
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : ''
  return typeof value === 'string' ? value : ''
}

/**
 * Which recent entry a navigation to `to` is, or null when the destination is not recorded.
 *
 * An ALLOWLIST of route names. Anything not named here is not recorded: this includes the
 * 多维表 list page, admin pages, the apps catalog page itself. Bases are
 * not recorded from the route at all: a sheet link does not always carry its base, so a base is
 * recorded by the multitable workbench once it has resolved which base it shows.
 */
export function resolveShellRecentOpenFromRoute(to: RouteLike): { kind: ShellRecentKind; id: string } | null {
  const name = typeof to.name === 'string' ? to.name : ''
  const page = mobilePageByRoute.get(name)
  if (page) return { kind: 'page', id: page }
  const params = to.params ?? {}
  switch (name) {
    case 'platform-app-shell': {
      const appId = firstParam(params.appId)
      return isBoundedId(appId) ? { kind: 'app', id: appId } : null
    }
    case 'plugin-view': {
      const plugin = firstParam(params.plugin)
      const viewId = firstParam(params.viewId)
      if (!plugin || !viewId) return null
      const id = shellRecentPluginPageId(plugin, viewId)
      return isBoundedId(id) ? { kind: 'page', id } : null
    }
    case 'plm':
      return { kind: 'page', id: SHELL_RECENT_PLM_PAGE_ID }
    case 'integration-workbench':
      return { kind: 'page', id: SHELL_RECENT_DATA_FACTORY_PAGE_ID }
    default:
      return null
  }
}

type RouterLike = {
  afterEach: (guard: (to: RouteLike, from: RouteLike, failure?: unknown) => unknown) => unknown
}

/**
 * Records every successful navigation to an allowlisted route. `shouldRecord` lets the caller
 * skip whole modes (the PLM- and attendance-focused shells, whose bars have no 最近 menu and
 * where PLM is itself an always-visible entry).
 */
export function installShellRecentRecorder(router: RouterLike, shouldRecord: () => boolean = () => true): void {
  recordingAllowed = shouldRecord
  router.afterEach((to, from, failure) => {
    if (failure) return
    if (to.name !== 'multitable' || to.path !== from.path) currentBase = undefined
    try {
      if (!shouldRecord()) return
      const open = resolveShellRecentOpenFromRoute(to)
      if (open) recordShellRecentOpen(open)
    } catch {
      // Recording is best-effort and must never disturb navigation.
    }
  })
}
