import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive, type App } from 'vue'
import StockPreparationOperatorHome from '../src/components/integration/stockPreparation/StockPreparationOperatorHome.vue'
import type { StockPreparationOperatorDirectory, StockPreparationOperatorProject } from '../src/services/integration/stockPreparation/confirmationQueue'
import { homePendingWork } from '../src/services/integration/stockPreparation/operatorHomePending'
import * as api from '../src/utils/api'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: { value: 'zh-CN' } }) }))

const tenantId = 'synthetic-org'
type Row = StockPreparationOperatorProject

function project(projectNo: string, changes: Partial<Row> = {}): Row {
  return {
    projectNo, projectName: null, projectId: null, projectStatus: 'active', archived: false,
    lastSyncRunId: null, snapshotBatchCount: 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0,
    pendingDecisionCount: 2, refreshBlocked: 'pending_confirmation', openRefreshHoldCount: 2,
    pendingReviewCount: 0, ...changes,
  }
}

function directory(projects: Row[], ledgerReady = true): StockPreparationOperatorDirectory {
  return { tenantId, projects, directoryReady: true, ledgerReady, projectCount: projects.length, pendingProjectCount: 0 }
}

describe('home pending sources', () => {
  it('only subtracts the hold count in the same project directory, never reviews, archived BOM counts or quantity', () => {
    const mixed = project('S-1', { pendingDecisionCount: 5, heldLineCount: 90, pendingReviewCount: 15, pulledRowCount: 100 })
    const work = homePendingWork(directory([mixed, project('S-2')]), tenantId)
    expect(work.get('S-1')).toEqual({ kind: 'pull', holds: 2, ledger: 3 })
    expect(work.get('S-2')).toEqual({ kind: 'pull', holds: 2, ledger: 0 })
    expect(mixed.pendingDecisionCount).toBe(5)
  })

  it('does not infer a regular count when only the hold table answered', () => {
    const work = homePendingWork(directory([project('S-1')], false), tenantId)
    expect(work.get('S-1')).toEqual({ kind: 'pull', holds: 2, ledger: null })
  })

  it('does not infer actionable data from a missing, archived or wrong-tenant directory', () => {
    const data = directory([project('S-1')])
    expect(homePendingWork(data, 'different-org').size).toBe(0)
    expect(homePendingWork(data, undefined).size).toBe(0)
    expect(homePendingWork(null, tenantId).size).toBe(0)
    expect(homePendingWork(directory([project('S-1', { archived: true })]), tenantId).size).toBe(0)
  })

  it.each([
    { openRefreshHoldCount: null }, { openRefreshHoldCount: -1 }, { openRefreshHoldCount: 0.1 },
    { openRefreshHoldCount: 3 }, { pendingDecisionCount: Number.MAX_SAFE_INTEGER + 1 },
    { pendingDecisionCount: Number.NaN }, { archived: null }, { refreshBlocked: null },
    { refreshBlocked: 'executing' }, { refreshBlocked: 'change_pending_review' },
    { refreshBlocked: 'failed_pending_recovery' }, { refreshBlocked: 'unreadable' }, { refreshBlocked: 'new-status' },
  ])('sends ambiguous evidence to the project for checking (%j)', changes => {
    expect(homePendingWork(directory([project('S-1', changes)]), tenantId).get('S-1')).toEqual({
      kind: 'check', holds: null, ledger: null,
    })
  })

  it('does not turn a duplicate, padded or relative number into a queue address', () => {
    const data = directory([project('S-1'), project('S-1'), project(' S-2 '), project('.'), project('..')])
    const work = homePendingWork(data, tenantId)
    for (const no of ['S-1', 'S-2', '.', '..']) expect(work.get(no)?.kind).toBe('check')
  })

  it('keeps an ordinary decision when the refresh state requires checking but there are no holds', () => {
    const work = homePendingWork(directory([project('S-1', { openRefreshHoldCount: 0 })]), tenantId)
    expect(work.get('S-1')).toEqual({ kind: 'check', holds: 0, ledger: 2 })
  })
})

let app: App | undefined
const root = document.createElement('div')
const find = (id: string) => root.querySelector<HTMLElement>(`[data-testid="stock-prep-operator-home-${id}"]`)
const cards = () => [...root.querySelectorAll<HTMLElement>('[data-testid="stock-prep-operator-home-card"]')].map(el => el.dataset.projectNo)
async function click(id: string) {
  expect(find(id), id).not.toBeNull()
  find(id)!.click()
  await nextTick()
}
async function search(text: string) {
  const input = find('search') as HTMLInputElement
  input.value = text
  input.dispatchEvent(new Event('input'))
  await nextTick()
}
async function render(projects: Row[], canOpenRefreshQueue = true) {
  const pull = vi.fn()
  const ledger = vi.fn()
  const open = vi.fn()
  const settings = vi.fn()
  const options = shallowReactive({
    scope: { tenantId, workspaceId: 'synthetic-workspace' },
    directory: directory(projects), directoryLoaded: true, canOpenRefreshQueue,
  })
  app = createApp(() => h(StockPreparationOperatorHome, {
    ...options, onOpenProjectInRefresh: pull, onOpenProjectInQueue: ledger, onOpenProject: open, onOpenProjectSettings: settings,
  }))
  app.mount(root)
  await nextTick()
  return { pull, ledger, open, settings, options }
}
afterEach(() => { app?.unmount(); app = undefined })

describe('checking a project’s deferred count', () => {
  const transport = () => vi.spyOn(api, 'apiFetch').mockRejectedValue(new Error('Unexpected request'))
  const action = (projectNo: string) => root.querySelector<HTMLButtonElement>(
    `[data-project-no="${projectNo}"] [data-testid="stock-prep-home-deferred-summary"]`,
  )
  const status = () => find('deferred-status')?.textContent?.trim()
  const answer = (openCount: number, deferredCount: number) =>
    Response.json({ ok: true, data: { openCount, deferredCount } })
  function delayedAnswer() {
    let finish!: (response: Response) => void
    const promise = new Promise<Response>(resolve => { finish = resolve })
    return { promise, finish }
  }

  beforeEach(() => {
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']))
    localStorage.setItem('auth_token', 'synthetic-account-a')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem('user_permissions')
    localStorage.removeItem('auth_token')
  })

  it('reads only the current sheet on click, keeps the queue accessible, and rechecks without a cache', async () => {
    const read = transport().mockResolvedValueOnce(answer(1, 1)).mockResolvedValueOnce(answer(3, 1))
      .mockResolvedValueOnce(answer(0, 0))
    const { pull } = await render([project('S-1')])
    expect(read).not.toHaveBeenCalled()
    action('S-1')!.click()
    action('S-1')!.click()
    await click('pull-action')
    expect(pull).toHaveBeenCalledWith('S-1')
    await vi.waitFor(() => expect(status()).toBe('当前表还有 1 项未处理，其中 1 项已暂缓'))
    expect(find('pull-action')?.textContent).toContain('2 项')
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(
      '/api/integration/stock-preparation/projects/S-1/refresh/deferred-summary?tenantId=synthetic-org',
      expect.objectContaining({ cache: 'no-store' }),
    )
    action('S-1')!.click()
    await vi.waitFor(() => expect(status()).toBe('当前表还有 3 项未处理，其中 1 项已暂缓'))
    expect(find('pull-action')?.textContent).toContain('2 项')
    action('S-1')!.click()
    await vi.waitFor(() => expect(status()).toBe('当前表没有未处理的变更。'))
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('offers no lookup for an ambiguous, archived, ordinary or review-only project, or a viewer with no pull grant', async () => {
    const read = transport()
    const { options } = await render([
      project('D'), project('D'), project('A', { archived: true }),
      project('O', { refreshBlocked: null, openRefreshHoldCount: 0 }),
      project('R', { refreshBlocked: 'change_pending_review', openRefreshHoldCount: 0 }), project('P'),
    ])
    expect(['D', 'A', 'O', 'R'].map(action)).toEqual([null, null, null, null])
    expect(action('P')).not.toBeNull()
    options.canOpenRefreshQueue = false
    await nextTick()
    expect(action('P')).toBeNull()
    localStorage.setItem('user_permissions', '["integration:write"]')
    options.canOpenRefreshQueue = true
    await nextTick()
    expect(action('P')).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it.each([403, 404, 503, 200])('removes the last count when the next read cannot attest it (%i)', async code => {
    const read = transport().mockResolvedValueOnce(answer(2, 1))
      .mockResolvedValueOnce(Response.json({ ok: true, data: { deferredCount: null, openCount: 2 } }, { status: code }))
    const { pull } = await render([project('S-1')])
    action('S-1')!.click()
    await vi.waitFor(() => expect(status()).toContain('其中 1 项已暂缓'))
    action('S-1')!.click()
    await vi.waitFor(() => expect(status()).toBe('暂缓数暂时无法核实。'))
    await click('pull-action')
    expect(pull).toHaveBeenCalledWith('S-1')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('discards the previous project response and clears a completed lookup when the directory is reread', async () => {
    const older = delayedAnswer()
    const read = transport().mockReturnValueOnce(older.promise).mockResolvedValueOnce(answer(2, 0))
    const { options } = await render([project('FIRST'), project('SECOND')])
    action('FIRST')!.click()
    action('SECOND')!.click()
    await vi.waitFor(() => expect(status()).toBe('当前表还有 2 项未处理，其中 0 项已暂缓'))
    older.finish(answer(2, 2))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(status()).toBe('当前表还有 2 项未处理，其中 0 项已暂缓')
    options.directory = directory([project('FIRST'), project('SECOND')])
    await nextTick()
    expect(status()).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each(['directory', 'tenant', 'workspace', 'account', 'grant'])('retires a pending lookup on a %s change', async change => {
    const older = delayedAnswer()
    transport().mockReturnValueOnce(older.promise)
    const { options } = await render([project('S-1')])
    action('S-1')!.click()
    await nextTick()
    expect(status()).toContain('正在查询')
    if (change === 'directory') options.directory = directory([project('S-1', { openRefreshHoldCount: 0, refreshBlocked: null })])
    if (change === 'tenant') options.scope = { ...options.scope, tenantId: 'another-org' }
    if (change === 'workspace') options.scope = { ...options.scope, workspaceId: 'another-workspace' }
    if (change === 'account') localStorage.setItem('auth_token', 'synthetic-account-b')
    if (change === 'grant') localStorage.setItem('user_permissions', '[]')
    await nextTick()
    older.finish(answer(2, 1))
    await vi.waitFor(() => expect(status()).toBeUndefined())
  })
})

describe('home project list', () => {
  it('combines a local name or number search and a pull filter without changing source counts or navigating', async () => {
    const { pull, ledger, open } = await render([
      project('MX-1', { projectName: '自动装配线' }),
      project('mx-2', { projectName: '传动模组', pendingDecisionCount: 5 }),
      project('MX-3', { projectName: '传动模组', refreshBlocked: null, openRefreshHoldCount: 0 }),
      project('MX-4', { projectName: '传动模组', archived: true }),
    ])
    expect(find('pull-filter')?.textContent).toContain('2')
    await search('  传动  ')
    expect(cards().sort()).toEqual(['MX-3', 'mx-2'])
    expect(find('pull-filter')?.textContent).toContain('1')
    await click('pull-filter')
    expect(cards()).toEqual(['mx-2'])
    expect(find('filter-all')?.textContent).toContain('1')
    expect(find('card-badge')?.textContent).toContain('待确认 5 项')
    expect(find('pull-action')?.textContent).toContain('物料变更确认 2 项')
    expect(find('card-action')?.textContent).toContain('普通确认 3 项')
    await search(' mX-1 ')
    expect(cards()).toEqual(['MX-1'])
    await search('MX-4')
    expect(cards()).toEqual([])
    expect(find('filter-empty')?.textContent).toContain('清除筛选')
    await click('clear-search')
    expect(cards()).toHaveLength(3)
    expect(find('pull-filter')?.getAttribute('aria-pressed')).toBe('false')
    expect(pull).not.toHaveBeenCalled()
    expect(ledger).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('retains the review action when no ordinary or pull confirmation is pending', async () => {
    const { pull } = await render([project('S-1', {
      pendingDecisionCount: 0, refreshBlocked: 'change_pending_review', openRefreshHoldCount: 0, pendingReviewCount: 1,
    })])
    expect(find('pull-filter')).toBeNull()
    expect(find('card-action')).toBeNull()
    expect(find('empty')).toBeNull()
    expect(find('pull-action')?.textContent).toBe('查看变更待复核')
    expect((find('card-remove') as HTMLButtonElement).disabled).toBe(true)
    await click('pull-action')
    expect(pull).toHaveBeenCalledWith('S-1')
  })

  it('reveals a hidden shortcut again when a change starts waiting for review', async () => {
    const { options } = await render([project('S-HIDE', {
      pendingDecisionCount: 0, refreshBlocked: null, openRefreshHoldCount: 0,
    })])
    await click('card-remove')
    expect(find('card')).toBeNull()
    expect(find('hidden-banner')).not.toBeNull()
    options.directory = directory([project('S-HIDE', {
      pendingDecisionCount: 0, refreshBlocked: 'change_pending_review', openRefreshHoldCount: 0, pendingReviewCount: 1,
    })])
    await nextTick()
    expect(find('hidden-banner')).toBeNull()
    expect(find('pull-action')?.textContent).toBe('查看变更待复核')
    expect((find('card-remove') as HTMLButtonElement).disabled).toBe(true)
  })

  it('retains the ordinary action without a pull grant and offers no action on the operator’s behalf', async () => {
    const { ledger, pull } = await render([project('S-1', { pendingDecisionCount: 7 })], false)
    expect(find('pull-action')).toBeNull()
    expect(find('work-note')?.textContent).toContain('请联系拉取人员')
    expect(find('card-action')?.textContent).toContain('普通确认 5 项')
    await click('card-action')
    expect(ledger).toHaveBeenCalledWith('S-1')
    expect(pull).not.toHaveBeenCalled()
  })

  it('does not keep a hidden pull filter or a search from another workspace', async () => {
    const { options } = await render([project('S-1')])
    await click('pull-filter')
    options.directory = directory([project('S-2', { openRefreshHoldCount: 0, refreshBlocked: null })])
    await nextTick()
    expect(find('pull-filter')).toBeNull()
    expect(cards()).toEqual(['S-2'])
    await search('no match')
    options.scope = { tenantId, workspaceId: 'different-workspace' }
    await nextTick()
    expect(cards()).toEqual(['S-2'])
    expect((find('search') as HTMLInputElement).value).toBe('')
  })

  it('offers only a project check when the reported count exceeds the total', async () => {
    const { settings, ledger, pull } = await render([project('S-1', { openRefreshHoldCount: 7 })])
    expect(find('pull-action')).toBeNull()
    expect(find('card-badge')?.textContent).toBe('需核对项目')
    expect(find('card-action')).toBeNull()
    expect(find('card-open')?.textContent?.trim()).toBe('表设置')
    await click('card-open')
    expect(settings).toHaveBeenCalledWith('S-1')
    expect(ledger).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
  })

  it('opens the project for an aggregate without a breakdown, not a guessed regular queue', async () => {
    const row = project('S-1')
    delete row.refreshBlocked
    delete row.openRefreshHoldCount
    const { settings, ledger, pull } = await render([row])
    expect(find('work-note')?.textContent).toContain('核对')
    expect(find('card-action')).toBeNull()
    expect(find('card-open')?.textContent?.trim()).toBe('表设置')
    await click('card-open')
    expect(settings).toHaveBeenCalledWith('S-1')
    expect(ledger).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
  })

  it('uses an explicit zero holds and a readable ledger for a regular-only link', async () => {
    const row = project('S-1', { openRefreshHoldCount: 0, refreshBlocked: null })
    const { ledger, options } = await render([row])
    expect(find('card-action')?.textContent).toContain('普通确认 2 项')
    await click('card-action')
    expect(ledger).toHaveBeenCalledWith('S-1')
    options.directory = directory([row], false)
    await nextTick()
    expect(find('card-action')).toBeNull()
    expect(find('card-open')?.textContent?.trim()).toBe('表设置')
    expect(find('pull-action')).toBeNull()
  })
})
