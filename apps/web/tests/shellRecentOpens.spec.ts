/**
 * The 最近 / Recent store, its route recorder and its resolver (utils/shellRecentOpens.ts,
 * utils/shellRecentItems.ts).
 *
 * The two safety rules are tested against the REAL browser storage and REAL session tokens (two
 * JWT-shaped tokens for two people), never against a mocked id getter: the point is that the key
 * the store writes under follows whoever's token is in storage.
 *   1. One list per person, keyed by the token's subject; nothing without one.
 *   2. Ids only: nothing that names a thing is ever written.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineComponent } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { AppRouteNames } from '../src/router/types'
import {
  SHELL_RECENT_STORE_LIMIT,
  installShellRecentRecorder,
  isMobileRecentPage,
  readShellRecentOpens,
  readShellRecentUserId,
  recordShellRecentBaseOpen,
  recordShellRecentOpen,
  resolveShellRecentOpenFromRoute,
  shellRecentPageIdFromPluginPath,
  shellRecentStorageKey,
  type ShellRecentOpen,
} from '../src/utils/shellRecentOpens'
import { resolveShellRecentItems, type ShellRecentAppSource } from '../src/utils/shellRecentItems'

const b64url = (value: unknown): string => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fakeJwt = (claims: Record<string, unknown>): string => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims)}.sig`

const USER_A = { userId: 'user-a-001', email: 'person.a@example.test' }
const USER_B = { userId: 'user-b-002', email: 'person.b@example.test' }

function signIn(claims: Record<string, unknown>): void {
  localStorage.setItem('auth_token', fakeJwt({ ...claims, exp: 4102444800 }))
}

function signOut(): void {
  localStorage.removeItem('auth_token')
  localStorage.removeItem('jwt')
  localStorage.removeItem('devToken')
}

function recentKeys(): string[] {
  const keys: string[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (key && key.startsWith('metasheet:shell:recent-opens:')) keys.push(key)
  }
  return keys
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
})

describe('最近: one list per person', () => {
  it('keys the list by the token subject, so person B never reads person A\'s opens', () => {
    signIn(USER_A)
    recordShellRecentOpen({ kind: 'app', id: 'app-of-a' })
    recordShellRecentBaseOpen('base-of-a', 'sheet-1', 'view-1')
    expect(readShellRecentOpens().map((entry) => entry.id)).toEqual(['base-of-a', 'app-of-a'])

    // Another person signs in on the same browser.
    signIn(USER_B)
    expect(readShellRecentOpens()).toEqual([])
    recordShellRecentOpen({ kind: 'page', id: 'plm' })
    expect(readShellRecentOpens().map((entry) => entry.id)).toEqual(['plm'])

    // A's list is untouched and still A's alone.
    signIn(USER_A)
    expect(readShellRecentOpens().map((entry) => entry.id)).toEqual(['base-of-a', 'app-of-a'])
    expect(recentKeys().sort()).toEqual([
      shellRecentStorageKey(USER_A.userId),
      shellRecentStorageKey(USER_B.userId),
    ].sort())
  })

  it('puts the id in the key, never the e-mail or the token', () => {
    signIn(USER_A)
    recordShellRecentOpen({ kind: 'app', id: 'app-1' })
    const [key] = recentKeys()
    expect(key).toBe(`metasheet:shell:recent-opens:v1:user:${USER_A.userId}`)
    expect(key).not.toContain('example.test')
    expect(key).not.toContain(localStorage.getItem('auth_token') as string)
  })

  it('reads the subject from sub, userId or id, and encodes it in the key', () => {
    signIn({ sub: 'subject/with:odd chars', email: 'x@example.test' })
    expect(readShellRecentUserId()).toBe('subject/with:odd chars')
    recordShellRecentOpen({ kind: 'app', id: 'app-1' })
    expect(recentKeys()).toEqual([`metasheet:shell:recent-opens:v1:user:${encodeURIComponent('subject/with:odd chars')}`])

    localStorage.clear()
    signIn({ id: 42 })
    expect(readShellRecentUserId()).toBe('42')
  })

  it('records nothing and reads nothing without a known user', () => {
    signOut()
    expect(readShellRecentUserId()).toBeNull()
    expect(recordShellRecentOpen({ kind: 'app', id: 'app-1' })).toEqual([])
    expect(readShellRecentOpens()).toEqual([])
    expect(recentKeys()).toEqual([])

    // A token without a subject (an e-mail is not an id) is no known user either.
    signIn({ email: 'person.a@example.test' })
    expect(readShellRecentUserId()).toBeNull()
    recordShellRecentBaseOpen('base-1', 'sheet-1', 'view-1')
    expect(recentKeys()).toEqual([])

    // An unreadable token likewise.
    localStorage.setItem('auth_token', 'not-a-jwt')
    expect(readShellRecentUserId()).toBeNull()
    recordShellRecentOpen({ kind: 'app', id: 'app-1' })
    expect(recentKeys()).toEqual([])
  })

  it('does not read or migrate the older browser-wide base list', () => {
    localStorage.setItem('metasheet:multitable:recent-base-opens:v1', JSON.stringify([{ baseId: 'base-global', openedAt: new Date().toISOString() }]))
    signIn(USER_A)
    expect(readShellRecentOpens()).toEqual([])
    recordShellRecentOpen({ kind: 'app', id: 'app-1' })
    expect(JSON.parse(localStorage.getItem('metasheet:multitable:recent-base-opens:v1') as string)).toEqual([
      expect.objectContaining({ baseId: 'base-global' }),
    ])
  })
})

describe('最近: ids only', () => {
  it('writes kind, id and time, plus a base\'s sheet and view, and nothing else', () => {
    signIn(USER_A)
    recordShellRecentOpen({ kind: 'app', id: 'app-1', name: '示例应用', label: 'Example', path: '/p/x/y', displayName: 'Example' } as never)
    recordShellRecentOpen({ kind: 'base', id: 'base-1', sheetId: 'sheet-1', viewId: 'view-1', name: '示例项目台账' } as never)
    recordShellRecentOpen({ kind: 'page', id: 'plm', label: 'PLM', to: '/plm' } as never)

    const raw = localStorage.getItem(shellRecentStorageKey(USER_A.userId)) as string
    const stored = JSON.parse(raw) as Array<Record<string, unknown>>
    expect(stored.map((entry) => Object.keys(entry).sort())).toEqual([
      ['id', 'kind', 'openedAt'],
      ['id', 'kind', 'openedAt', 'sheetId', 'viewId'],
      ['id', 'kind', 'openedAt'],
    ])
    for (const word of ['name', 'label', 'path', 'displayName', 'to', '示例', 'Example', 'PLM']) {
      expect(raw).not.toContain(word)
    }
  })

  it('reads a stored entry back without any field it does not know, and drops invalid ones', () => {
    signIn(USER_A)
    const now = new Date().toISOString()
    localStorage.setItem(shellRecentStorageKey(USER_A.userId), JSON.stringify([
      { kind: 'app', id: 'app-1', openedAt: now, name: 'Leaked name' },
      { kind: 'unknown', id: 'x', openedAt: now },
      { kind: 'app', id: '', openedAt: now },
      { kind: 'app', id: 'app-2', openedAt: 'not a time' },
      { kind: 'base', id: 'base-no-target', openedAt: now },
      { kind: 'page', id: 'p'.repeat(201), openedAt: now },
    ]))
    expect(readShellRecentOpens()).toEqual([{ kind: 'app', id: 'app-1', openedAt: now }])

    // The next write rewrites the list from the whitelisted copy.
    recordShellRecentOpen({ kind: 'page', id: 'plm' })
    expect(localStorage.getItem(shellRecentStorageKey(USER_A.userId))).not.toContain('Leaked name')
  })
})

describe('最近: dedupe and cap', () => {
  it('keeps one entry per kind and id, moved to the front when opened again', () => {
    signIn(USER_A)
    recordShellRecentOpen({ kind: 'app', id: 'one' }, { now: new Date('2026-12-01T10:00:00Z') })
    recordShellRecentOpen({ kind: 'page', id: 'one' }, { now: new Date('2026-12-01T10:01:00Z') })
    recordShellRecentOpen({ kind: 'app', id: 'two' }, { now: new Date('2026-12-01T10:02:00Z') })
    recordShellRecentOpen({ kind: 'app', id: 'one' }, { now: new Date('2026-12-01T10:03:00Z') })
    expect(readShellRecentOpens().map((entry) => `${entry.kind}:${entry.id}`)).toEqual(['app:one', 'app:two', 'page:one'])
    expect(readShellRecentOpens()[0].openedAt).toBe('2026-12-01T10:03:00.000Z')
  })

  it('keeps the newest twenty', () => {
    signIn(USER_A)
    for (let index = 0; index < 25; index += 1) {
      recordShellRecentOpen({ kind: 'app', id: `app-${index}` }, { now: new Date(Date.UTC(2026, 11, 1, 10, index)) })
    }
    const ids = readShellRecentOpens().map((entry) => entry.id)
    expect(SHELL_RECENT_STORE_LIMIT).toBe(20)
    expect(ids).toHaveLength(20)
    expect(ids[0]).toBe('app-24')
    expect(ids[19]).toBe('app-5')
    expect((JSON.parse(localStorage.getItem(shellRecentStorageKey(USER_A.userId)) as string) as unknown[]).length).toBe(20)
  })

  it('reads the v1 list and keeps twenty apps and pages together plus twenty independent bases', () => {
    signIn(USER_A)
    const key = `metasheet:shell:recent-opens:v1:user:${USER_A.userId}`
    const legacy = [
      { kind: 'base', id: 'old-base', openedAt: '2026-01-02T00:00:00.000Z', sheetId: 's', viewId: 'v' },
      { kind: 'page', id: 'plm', openedAt: '2026-01-01T00:00:00.000Z' },
    ]
    localStorage.setItem(key, JSON.stringify(legacy))
    expect(readShellRecentOpens()).toEqual(legacy)
    for (let i = 0; i < 21; i++) {
      recordShellRecentOpen({ kind: i % 2 ? 'page' : 'app', id: `app-${i}` }, { now: new Date(Date.UTC(2026, 1, 1, 0, i)) })
    }
    expect(readShellRecentOpens().at(-1)).toEqual(legacy[0])
    for (let i = 0; i < 21; i++) {
      recordShellRecentOpen({ kind: 'base', id: `base-${i}`, sheetId: 's', viewId: 'v' }, { now: new Date(Date.UTC(2026, 2, 1, 0, i)) })
    }
    const stored = JSON.parse(localStorage.getItem(key)!) as ShellRecentOpen[]
    expect(readShellRecentOpens()).toEqual(stored)
    expect(stored.map((entry) => entry.id)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `base-${20 - i}`),
      ...Array.from({ length: 20 }, (_, i) => `app-${20 - i}`),
    ])
  })

  it('caps and dedupes a list that was stored longer or with duplicates', () => {
    signIn(USER_A)
    const at = (index: number): string => new Date(Date.UTC(2026, 11, 1, 10, index)).toISOString()
    const longer = Array.from({ length: 30 }, (_, index) => ({ kind: 'app', id: `app-${index}`, openedAt: at(index) }))
    localStorage.setItem(shellRecentStorageKey(USER_A.userId), JSON.stringify(longer))
    const capped = readShellRecentOpens()
    expect(capped).toHaveLength(20)
    expect(capped[0].id).toBe('app-29')
    expect(capped[19].id).toBe('app-10')

    // Twelve ids, each stored two or three times: one entry each, carrying its newest time.
    const duplicated = Array.from({ length: 30 }, (_, index) => ({ kind: 'app', id: `app-${index % 12}`, openedAt: at(index) }))
    localStorage.setItem(shellRecentStorageKey(USER_A.userId), JSON.stringify(duplicated))
    const read = readShellRecentOpens()
    expect(read).toHaveLength(12)
    expect(new Set(read.map((entry) => entry.id)).size).toBe(12)
    expect(read[0]).toEqual({ kind: 'app', id: 'app-5', openedAt: at(29) })
    expect(read.find((entry) => entry.id === 'app-0')?.openedAt).toBe(at(24))
  })
})

describe('最近: which navigations are recorded', () => {
  const Blank = defineComponent({ render: () => null })
  // The route NAMES the app uses (the allowlist is keyed on them; the next test checks they exist).
  const routes = [
    { path: '/home', name: 'my-apps-landing' },
    { path: '/attendance', name: 'attendance' },
    { path: '/approvals', name: 'approval-list' },
    { path: '/todo', name: 'todo-center' },
    { path: '/tasks', name: 'tasks' },
    { path: '/workflows', name: 'workflow-list' },
    { path: '/stock-prep', name: AppRouteNames.INTEGRATION_STOCK_PREPARATION },
    { path: '/multitable', name: AppRouteNames.MULTITABLE_HOME },
    { path: '/multitable/:sheetId/:viewId', name: AppRouteNames.MULTITABLE },
    { path: '/apps', name: 'platform-app-launcher' },
    { path: '/apps/:appId', name: 'platform-app-shell' },
    { path: '/p/:plugin/:viewId', name: 'plugin-view' },
    { path: '/plm', name: 'plm' },
    { path: '/plm/audit', name: 'plm-audit' },
    { path: '/integrations/workbench', name: AppRouteNames.INTEGRATION_WORKBENCH },
    { path: '/admin/audit', name: 'admin-audit' },
    { path: '/admin/plugins', name: 'plugin-manager' },
    { path: '/blocked', name: 'blocked' },
  ].map((route) => ({ ...route, component: Blank }))

  async function navigateAll(paths: string[], shouldRecord?: () => boolean): Promise<ShellRecentOpen[]> {
    const router = createRouter({ history: createMemoryHistory(), routes })
    router.beforeEach((to) => to.name !== 'blocked' && to.query.blocked === undefined)
    installShellRecentRecorder(router, shouldRecord)
    await router.push('/home')
    for (const path of paths) await router.push(path)
    return readShellRecentOpens()
  }

  it('also records the six mobile destinations, but skips the base list, catalog and admin pages', async () => {
    signIn(USER_A)
    expect(await navigateAll([
      '/multitable',
      '/multitable/sheet-1/view-1', '/apps', '/plm/audit', '/admin/audit', '/admin/plugins',
    ])).toEqual([])
    const recorded = await navigateAll([
      '/attendance', '/approvals', '/todo', '/tasks', '/workflows', '/stock-prep', '/multitable',
      '/multitable/sheet-1/view-1', '/apps', '/plm/audit', '/admin/audit', '/admin/plugins',
      '/apps/demo-app', '/p/plugin-demo/board', '/plm', '/integrations/workbench',
    ])
    expect(recorded.map((entry) => `${entry.kind}:${entry.id}`).sort()).toEqual([
      'app:demo-app',
      'page:approvals',
      'page:attendance',
      'page:data-factory',
      'page:plm',
      'page:plugin:plugin-demo/board',
      'page:stock-prep',
      'page:tasks',
      'page:todo',
      'page:workflows',
    ])
    expect(recorded.filter(({ kind, id }) => kind === 'page' && !isMobileRecentPage(id)).map(({ id }) => id).sort())
      .toEqual(['data-factory', 'plm', 'plugin:plugin-demo/board'])
  })

  it('maps named subpages to their entry and ignores unknown names even under a known path', () => {
    const children = {
      attendance: ['attendance-admin-group-schedule', 'attendance-admin-group-calendar', 'attendance-admin-group-rules'],
      approvals: ['approval-create', 'approval-detail', 'approval-attendance'],
      tasks: ['tasks-settings', 'task-detail', 'task-list-detail'],
      workflows: ['workflow-designer'],
    }
    for (const [id, names] of Object.entries(children)) {
      for (const name of names) {
        expect(resolveShellRecentOpenFromRoute({ name, params: { id: 'private-id' } }), name).toEqual({ kind: 'page', id })
      }
    }
    for (const name of ['approval-metrics', 'approval-batch-transfer', 'approval-card-decision', 'unknown']) {
      expect(resolveShellRecentOpenFromRoute({ name, path: '/approvals/example' })).toBeNull()
    }
  })

  it('records nothing for a navigation that did not happen, or while the caller says not to', async () => {
    signIn(USER_A)
    expect(await navigateAll(['/blocked', '/plm?blocked=1', '/apps/demo-app?blocked=1', '/p/plugin-demo/board?blocked=1'])).toEqual([])
    expect(await navigateAll(['/apps/demo-app', '/plm'], () => false)).toEqual([])
  })

  it('applies the caller\'s mode check to base opens recorded outside the router too', async () => {
    signIn(USER_A)
    await navigateAll([], () => false)
    recordShellRecentBaseOpen('base-1', 'sheet-1', 'view-1')
    expect(readShellRecentOpens()).toEqual([])
    await navigateAll([])
    recordShellRecentBaseOpen('base-1', 'sheet-1', 'view-1')
    expect(readShellRecentOpens().map((entry) => entry.id)).toEqual(['base-1'])
  })

  it('records nothing for a signed-out person', async () => {
    signOut()
    await navigateAll(['/apps/demo-app', '/plm', '/p/plugin-demo/board'])
    expect(recentKeys()).toEqual([])
  })

  it('keys its allowlist on route names the application really has', async () => {
    const candidates = [resolve(process.cwd(), 'src/router/appRoutes.ts'), resolve(process.cwd(), 'apps/web/src/router/appRoutes.ts')]
    const source = await readFile(candidates.find((candidate) => existsSync(candidate)) ?? candidates[0], 'utf8')
    for (const name of ['platform-app-shell', 'plugin-view', 'plm']) {
      expect(source).toContain(`name: '${name}'`)
    }
    expect(source).toContain('name: AppRouteNames.INTEGRATION_WORKBENCH')
    expect(AppRouteNames.INTEGRATION_WORKBENCH).toBe('integration-workbench')
    expect(resolveShellRecentOpenFromRoute({ name: AppRouteNames.INTEGRATION_WORKBENCH })).toEqual({ kind: 'page', id: 'data-factory' })
  })

  it('names a plugin page the same way from its route and from its 更多 link', () => {
    expect(resolveShellRecentOpenFromRoute({ name: 'plugin-view', params: { plugin: 'plugin-demo', viewId: 'board' } }))
      .toEqual({ kind: 'page', id: shellRecentPageIdFromPluginPath('/p/plugin-demo/board') })
    expect(shellRecentPageIdFromPluginPath('/plm')).toBeNull()
  })
})

describe('最近: resolving rows from live data', () => {
  type App = ShellRecentAppSource & { allowed: boolean }
  const apps: App[] = [
    { id: 'app-ok', displayName: '示例应用', entryPath: '/p/plugin-demo/board', allowed: true },
    { id: 'app-forbidden', displayName: '无权应用', entryPath: '/apps/app-forbidden', allowed: false },
  ]
  const sources = {
    apps,
    bases: [{ id: 'base-1', name: '示例项目台账' }],
    pages: [
      { id: 'plugin:plugin-demo/board', label: '质量看板', path: '/p/plugin-demo/board' },
      { id: 'plugin:plugin-demo/ledger', label: '设备台账', path: '/p/plugin-demo/ledger' },
      { id: 'plm', label: 'PLM', path: '/plm' },
    ],
    isAppVisible: (app: App) => app.allowed,
    appRoute: (app: App) => app.entryPath ?? `/apps/${app.id}`,
  }
  const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 10, 59 - minute)).toISOString()

  it('keeps all eight visible desktop rows when the six mobile pages follow twenty apps', () => {
    signIn(USER_A)
    const visibleApps = Array.from({ length: 8 }, (_, i) => ({
      id: `app-${i}`, displayName: `App ${i}`, entryPath: null, allowed: true,
    }))
    for (let i = 0; i < 20; i++) {
      recordShellRecentOpen({ kind: 'app', id: `app-${i}` })
    }
    const desktopRows = () => resolveShellRecentItems(readShellRecentOpens(), { ...sources, apps: visibleApps })
    const before = desktopRows()
    expect(before).toHaveLength(8)
    for (const id of ['attendance', 'stock-prep', 'todo', 'approvals', 'tasks', 'workflows']) {
      recordShellRecentOpen({ kind: 'page', id })
    }
    expect(desktopRows()).toEqual(before)
    expect(readShellRecentOpens()).toHaveLength(26)
  })

  it('shows what resolves, under its live name, and hides what does not or may not be opened', () => {
    const entries: ShellRecentOpen[] = [
      { kind: 'app', id: 'app-forbidden', openedAt: at(0) },
      { kind: 'base', id: 'base-deleted', openedAt: at(1), sheetId: 's', viewId: 'v' },
      { kind: 'base', id: 'base-1', openedAt: at(2), sheetId: 'sheet 1', viewId: 'view-1' },
      { kind: 'page', id: 'plugin:plugin-demo/gone', openedAt: at(3) },
      { kind: 'page', id: 'plugin:plugin-demo/ledger', openedAt: at(4) },
      { kind: 'app', id: 'app-left-catalog', openedAt: at(5) },
      { kind: 'page', id: 'data-factory', openedAt: at(6) },
      { kind: 'page', id: 'plm', openedAt: at(7) },
    ]
    expect(resolveShellRecentItems(entries, sources).map(({ kind, id, name, to }) => ({ kind, id, name, to }))).toEqual([
      { kind: 'base', id: 'base-1', name: '示例项目台账', to: '/multitable/sheet%201/view-1?baseId=base-1' },
      { kind: 'page', id: 'plugin:plugin-demo/ledger', name: '设备台账', to: '/p/plugin-demo/ledger' },
      { kind: 'page', id: 'plm', name: 'PLM', to: '/plm' },
    ])
  })

  it('shows nothing of a kind whose list has not loaded', () => {
    const entries: ShellRecentOpen[] = [
      { kind: 'base', id: 'base-1', openedAt: at(0), sheetId: 's', viewId: 'v' },
      { kind: 'app', id: 'app-ok', openedAt: at(1) },
      { kind: 'page', id: 'plm', openedAt: at(2) },
    ]
    expect(resolveShellRecentItems(entries, { ...sources, apps: null, bases: null }).map((item) => item.id)).toEqual(['plm'])
  })

  it('shows a plugin page that is an app\'s entry page as that app, once, at the newer time', () => {
    const entries: ShellRecentOpen[] = [
      { kind: 'page', id: 'plugin:plugin-demo/board', openedAt: at(0) },
      { kind: 'app', id: 'app-ok', openedAt: at(5) },
    ]
    expect(resolveShellRecentItems(entries, sources)).toEqual([
      { kind: 'app', id: 'app-ok', name: '示例应用', to: '/p/plugin-demo/board', openedAt: at(0) },
    ])
    // The same page, while that app is not one the person may see, stays a plugin page.
    const hidden = { ...sources, isAppVisible: () => false }
    expect(resolveShellRecentItems(entries, hidden).map((item) => `${item.kind}:${item.name}`)).toEqual(['page:质量看板'])
  })

  it('shows at most eight rows', () => {
    const many = {
      ...sources,
      pages: Array.from({ length: 12 }, (_, index) => ({ id: `plugin:plugin-demo/p${index}`, label: `页面${index}`, path: `/p/plugin-demo/p${index}` })),
    }
    const distinct: ShellRecentOpen[] = Array.from({ length: 12 }, (_, index) => ({ kind: 'page', id: `plugin:plugin-demo/p${index}`, openedAt: at(index) }))
    expect(resolveShellRecentItems(distinct, many).map((item) => item.name)).toEqual(
      ['页面0', '页面1', '页面2', '页面3', '页面4', '页面5', '页面6', '页面7'],
    )
  })
})
