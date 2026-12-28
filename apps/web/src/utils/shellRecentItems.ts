/**
 * Turns the stored ids of the 最近 menu (shellRecentOpens.ts) into rows to show, from live data:
 * the apps catalog, the bases list and the 更多 menu's own page entries. Pure: every source is an
 * argument, so the rules below are tested without mounting anything.
 *
 * - An entry whose source has not loaded (or failed to load) is not shown.
 * - An entry the source does not contain is not shown: the base was deleted, the app left the
 *   catalog, the plugin page is no longer in 更多, or the person may no longer open it.
 * - A plugin page that is the entry page of an app the person can see is shown as that app. An
 *   app opened from 我的应用 or the catalog lands on its entry page, which is usually a plugin
 *   page; this is how it is listed as the app it is. The app and the page then count as one row.
 */
import type { ShellRecentKind, ShellRecentOpen } from './shellRecentOpens'
import { SHELL_RECENT_MENU_LIMIT } from './shellRecentOpens'

export interface ShellRecentAppSource {
  id: string
  displayName: string
  entryPath: string | null
}

export interface ShellRecentBaseSource {
  id: string
  name: string
}

/** One page of the 更多 menu or mobile bar, as the menu shows it (same gate, same label). */
export interface ShellRecentPageSource {
  id: string
  label: string
  path: string
}

export interface ShellRecentSources<App extends ShellRecentAppSource = ShellRecentAppSource> {
  /** null: not loaded, or failed. */
  apps: readonly App[] | null
  bases: readonly ShellRecentBaseSource[] | null
  pages: readonly ShellRecentPageSource[]
  /** Whether the person may see this app now (the catalog's own permission and feature gates). */
  isAppVisible: (app: App) => boolean
  /** Where the app opens, as the catalog would open it. */
  appRoute: (app: App) => string
}

export interface ShellRecentItem {
  kind: ShellRecentKind
  id: string
  name: string
  to: string
  openedAt: string
}

function pathOnly(path: string): string {
  const end = path.search(/[?#]/)
  return end < 0 ? path : path.slice(0, end)
}

export function filterMobileRecentItems<T extends ShellRecentOpen & { to?: string }>(
  items: readonly T[],
  now: number,
  current: Pick<ShellRecentItem, 'kind' | 'id'> | null,
  currentPath?: string,
): T[] {
  return items.filter(item => {
    const age = now - Date.parse(item.openedAt)
    return age >= 0 && age <= 7 * 86_400_000
      && !(item.kind === current?.kind && item.id === current.id)
      && (!item.to || item.kind === 'base' || pathOnly(item.to) !== currentPath)
  })
}

export function shouldGroupMobileRecent(items: readonly ShellRecentItem[], wasGrouped: boolean): boolean {
  if (wasGrouped) return items.length > 4
  const bases = items.filter(item => item.kind === 'base').length
  return items.length > 6 && bases >= 2 && items.length - bases >= 2
}

export function mobileRecentGroups(items: readonly ShellRecentItem[], grouped: boolean) {
  if (!items.length) return []
  if (!grouped) return [{ title: '' as const, items: items.slice(0, 6) }]
  const rest = items.slice(1)
  const groups = [
    { title: 'latest', items: items.slice(0, 1) },
    { title: 'bases', items: rest.filter(item => item.kind === 'base').slice(0, 3) },
    { title: 'apps', items: rest.filter(item => item.kind !== 'base').slice(0, 3) },
  ] as const
  return groups.filter(group => group.items.length)
}

export function shellRecentBaseRoute(baseId: string, sheetId: string, viewId: string): string {
  return `/multitable/${encodeURIComponent(sheetId)}/${encodeURIComponent(viewId)}?baseId=${encodeURIComponent(baseId)}`
}

export function resolveShellRecentItems<App extends ShellRecentAppSource>(
  entries: readonly ShellRecentOpen[],
  sources: ShellRecentSources<App>,
  limit: number = SHELL_RECENT_MENU_LIMIT,
): ShellRecentItem[] {
  const visibleApps = sources.apps ? sources.apps.filter((app) => sources.isAppVisible(app)) : null
  const items: ShellRecentItem[] = []
  const seen = new Set<string>()
  const push = (item: ShellRecentItem): void => {
    const key = `${item.kind}\u0000${item.id}`
    if (seen.has(key)) return
    seen.add(key)
    items.push(item)
  }

  // Entries arrive newest first; the first row of an app wins, so a page and the app it is the
  // entry of count once, at the newer of the two times.
  for (const entry of entries) {
    if (items.length >= limit) break
    if (entry.kind === 'base') {
      const base = sources.bases?.find((candidate) => candidate.id === entry.id)
      if (!base || !entry.sheetId || !entry.viewId) continue
      push({ kind: 'base', id: base.id, name: base.name, to: shellRecentBaseRoute(base.id, entry.sheetId, entry.viewId), openedAt: entry.openedAt })
      continue
    }
    if (entry.kind === 'app') {
      const app = visibleApps?.find((candidate) => candidate.id === entry.id)
      if (!app) continue
      push({ kind: 'app', id: app.id, name: app.displayName, to: sources.appRoute(app), openedAt: entry.openedAt })
      continue
    }
    const page = sources.pages.find((candidate) => candidate.id === entry.id)
    const app = page && visibleApps
      ? visibleApps.find((candidate) => candidate.entryPath && pathOnly(candidate.entryPath) === pathOnly(page.path))
      : undefined
    if (app) {
      push({ kind: 'app', id: app.id, name: app.displayName, to: sources.appRoute(app), openedAt: entry.openedAt })
      continue
    }
    if (!page) continue
    push({ kind: 'page', id: page.id, name: page.label, to: page.path, openedAt: entry.openedAt })
  }
  return items
}
