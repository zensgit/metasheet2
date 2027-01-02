import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, reactive, ref, type App as VueApp, type Component } from 'vue'
import StockPreparationShortageView from '../src/components/integration/stockPreparation/StockPreparationShortageView.vue'
import shortageSource from '../src/components/integration/stockPreparation/StockPreparationShortageView.vue?raw'
import {
  createStockPreparationOrgShortageApi,
  STOCK_PREP_SHORTAGE_CONFLICT_REASONS,
  STOCK_PREP_SHORTAGE_REVIEW_REASONS,
} from '../src/services/integration/stockPreparation/orgShortage'

const h = vi.hoisted(() => ({
  locale: 'zh-CN',
  roles: [] as string[],
  permissions: ['stock-prep:read'] as string[],
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ locale: ref(h.locale), isZh: ref(h.locale === 'zh-CN'), setLocale: vi.fn() }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getAccessSnapshot: () => ({ roles: h.roles, permissions: h.permissions }),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    componentCode: 'MAT-A',
    designUnit: 'kg',
    projects: [{ projectNo: 'P1', quantity: '4.2500' }],
    projectCount: 1,
    status: 'ready',
    demand: '4.2500',
    netAvailable: '1.0000',
    shortage: '3.2500',
    inTransit: '2.0000',
    ...overrides,
  }
}

function materialItems(count: number, prefix = 'MAT'): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => item({ componentCode: `${prefix}-${index}` }))
}

function page(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inventorySnapshot: 'snapshot-1',
    inventoryRemainingMs: 23 * 60 * 60 * 1000,
    dataAsOf: '2026-12-30T01:00:00.000Z',
    warehouseCode: 'W-01',
    warehouseInStock: true,
    projectCount: 1,
    excludedIssuedRowCount: 0,
    complete: true,
    incompleteProjectCount: 0,
    incompleteProjects: [],
    computedAt: '2026-12-30T02:00:00.000Z',
    total: 1,
    reviewCount: 0,
    projectDetailLimit: 200,
    page: 1,
    pageSize: 50,
    items: [item()],
    ...overrides,
  }
}

function inventoryResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    configured: true,
    reason: null,
    hasSnapshot: true,
    dataAsOf: '2026-12-30T04:00:00.000Z',
    finishedAt: '2026-12-30T04:01:00.000Z',
    expired: false,
    count: 1,
    ...overrides,
  }
}

function ok(data: unknown): Response {
  return Response.json({ ok: true, data })
}

function conflict(reason: string, retryable = false): Response {
  return Response.json({
    ok: false,
    error: {
      code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
      details: { reason, projects: ['P1', 'P2'], affectedProjectCount: 2, retryable },
    },
  }, { status: 409 })
}

async function flush(cycles = 4): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
    await nextTick()
  }
}

describe('StockPreparationShortageView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.roles = []
    h.permissions = ['stock-prep:read']
    h.apiFetch.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    app?.unmount()
    app = null
    container?.remove()
    container = null
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  function mount(scope = reactive({ tenantId: 'org-a', workspaceId: 'workspace-a' })) {
    app = createApp(StockPreparationShortageView as Component, { scope })
    app.mount(container!)
    return { root: container!, scope }
  }

  async function mounted(data: Record<string, unknown> = page()) {
    h.apiFetch.mockResolvedValueOnce(ok(data))
    const mounted = mount()
    await flush()
    return mounted
  }

  async function tick(ms = 0) {
    await vi.advanceTimersByTimeAsync(ms)
    await nextTick()
  }

  it.each([undefined, null, '100', 0, -1, 0.5, 86_400_001])('hides numbers without a valid inventory lifetime (%s)', async value => {
    const { root } = await mounted(page({ inventoryRemainingMs: value }))
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')).not.toBeNull()
  })

  it('does not paint a response that expired in transit, even if the wall clock moved back', async () => {
    vi.useFakeTimers()
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100)
    let finish!: (response: Response) => void
    h.apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    const { root } = mount()
    monotonic.mockReturnValue(1100)
    vi.setSystemTime(new Date(Date.now() - 60_000))
    finish(ok(page({ inventoryRemainingMs: 1000 })))
    await tick()
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('3.2500')
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['visibilitychange', 'focus', 'pageshow'])('rechecks a suspended timer on %s without fetching', async event => {
    vi.useFakeTimers()
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 1000 })))
    const { root } = mount()
    await tick()
    expect(root.textContent).toContain('3.2500')
    vi.setSystemTime(new Date(Date.now() + 1000))
    const target = event === 'visibilitychange' ? document : window
    target.dispatchEvent(new Event(event))
    await nextTick()
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('3.2500')
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['timer', 'expand', 'next'])('detects sleep without a browser resume event on %s', async action => {
    vi.useFakeTimers()
    h.apiFetch.mockResolvedValueOnce(ok(page({
      inventoryRemainingMs: 3_600_000, total: 51, items: materialItems(50, 'SLEEP'),
    })))
    const { root } = mount()
    await tick()
    expect(root.textContent).toContain('SLEEP-0')
    vi.setSystemTime(new Date(Date.now() + 7_200_000))
    if (action === 'timer') await tick(1000)
    else {
      const button = action === 'expand' ? 'expand-0' : 'next'
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-shortage-${button}"]`)!.click()
      await nextTick()
    }
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('SLEEP-0')
    expect(root.querySelector('[data-testid="stock-prep-shortage-project-details"]')).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it('drops the visible page while waiting and cannot restore expired figures from a late second page', async () => {
    vi.useFakeTimers()
    let finish!: (response: Response) => void
    h.apiFetch.mockResolvedValueOnce(ok(page({
      total: 51, inventoryRemainingMs: 1000, items: materialItems(50, 'OLD'),
    }))).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    const { root } = mount()
    await tick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await tick(1000)
    expect(root.textContent).not.toContain('OLD-0')
    finish(ok(page({ total: 51, page: 2, inventoryRemainingMs: 500 })))
    await tick()
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('3.2500')
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('removes the last-valid-snapshot notice but keeps the refresh failure when the rechecked page expires', async () => {
    vi.useFakeTimers()
    h.permissions = ['integration:admin']
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 500 })))
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 200 })))
    const { root } = mount()
    await tick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await tick()
    expect(root.textContent).toContain('下方显示最近一次有效的库存快照')
    await tick(200)
    expect(root.textContent).toContain('库存刷新失败')
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('最近一次有效')
    expect(root.textContent).not.toContain('MAT-A')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('retires the old timer on scope change and unmount', async () => {
    vi.useFakeTimers()
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 100 })))
      .mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 1000, items: [item({ componentCode: 'NEW' })] })))
    const { root, scope } = mount()
    await tick()
    scope.tenantId = 'org-b'
    await tick()
    await tick(100)
    expect(root.textContent).toContain('NEW')
    expect(vi.getTimerCount()).toBe(1)
    app!.unmount()
    app = null
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hides old numbers while refresh is pending and accepts only the fresh replacement', async () => {
    vi.useFakeTimers()
    h.permissions = ['integration:admin']
    let finish!: (response: Response) => void
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 100 })))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      .mockResolvedValueOnce(ok(page({ inventorySnapshot: 'new', inventoryRemainingMs: 500, items: [item({ componentCode: 'NEW' })] })))
    const { root } = mount()
    await tick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await tick(100)
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('MAT-A')
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    finish(ok(inventoryResult()))
    await tick()
    expect(root.textContent).toContain('NEW')
    expect(root.textContent).toContain('库存已刷新。')
    expect(root.textContent).not.toContain('库存快照已过期')
    await tick(500)
    expect(root.textContent).not.toContain('库存已刷新。')
    expect(root.textContent).not.toContain('NEW')
    expect(root.textContent).toContain('库存快照已过期')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('replaces the local expiry notice when a refresh reports an unconfigured source', async () => {
    vi.useFakeTimers()
    h.permissions = ['integration:admin']
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 100 })))
      .mockResolvedValueOnce(ok(inventoryResult({
        configured: false, reason: 'not_configured', hasSnapshot: false, dataAsOf: null, finishedAt: null, count: 0,
      })))
    const { root } = mount()
    await tick(100)
    expect(root.textContent).toContain('库存快照已过期')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await tick()
    expect(root.textContent).toContain('请先配置库存来源')
    expect(root.textContent).not.toContain('库存快照已过期')
    expect(root.textContent).not.toContain('MAT-A')
  })

  it('shows summary, exact large and fractional decimal strings, and bounded project details', async () => {
    const large = '999999999999999999999999.00000000000000001'
    const tiny = '0.00000000000000000001'
    const { root } = await mounted(page({
      projectCount: 2,
      projectDetailLimit: 1,
      total: 2,
      items: [
        item({ demand: large, netAvailable: tiny, shortage: large, inTransit: tiny, projectCount: 2, projects: [{ projectNo: 'P1', quantity: large }] }),
        item({ componentCode: 'MAT-ZERO', demand: '0.0100', netAvailable: '0.0100', shortage: '0.0000', inTransit: '0' }),
      ],
    }))
    const text = root.textContent ?? ''
    expect(text).toContain('默认仓库')
    expect(text).toContain('W-01')
    expect(text).toContain('项目数：2')
    expect(text).toContain(large)
    expect(text).toContain(tiny)
    expect(text).not.toContain('1e+')
    expect(text).toContain('不缺')
    expect(text).toContain('已发料的行目前仍计入需求')
    expect(text).toContain('在途数量只供参考，没有从缺口中扣除')

    const expand = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expand.click()
    await nextTick()
    expect(expand.getAttribute('aria-expanded')).toBe('true')
    const details = root.querySelector('[data-testid="stock-prep-shortage-project-details"]')!
    expect(details.textContent).toContain('P1')
    expect(details.textContent).toContain(large)
    expect(details.textContent).toContain('只显示前 1 个')
    expect(details.id).toBe(expand.getAttribute('aria-controls'))
  })

  it('preserves and visibly renders whitespace around units in review rows and project details', async () => {
    const { root } = await mounted(page({
      reviewCount: 1,
      items: [item({
        status: 'review', reason: 'unit_mismatch', designUnit: ' kg ', shortage: null,
        netAvailable: undefined, inTransit: undefined,
        projects: [{ projectNo: 'P1', quantity: '4.2500', designUnit: ' pieces ' }],
      })],
    }))
    const unit = root.querySelector<HTMLElement>('.sp-shortage__unit')!
    expect(unit.textContent).toBe(' kg ')
    expect(shortageSource).toMatch(/\.sp-shortage__unit\s*\{\s*white-space:\s*pre;/)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!.click()
    await nextTick()
    const projectUnit = root.querySelector<HTMLElement>('[data-testid="stock-prep-shortage-project-details"] .sp-shortage__unit')!
    expect(projectUnit.textContent).toBe(' pieces ')
  })

  it('gives rows without material codes independent keys, controls and expansion state', async () => {
    const missing = (projectNo: string) => item({
      componentCode: null, status: 'review', reason: 'missing_component_code', demand: null,
      shortage: null, netAvailable: undefined, inTransit: undefined,
      projects: [{ projectNo, quantity: null }],
    })
    const { root } = await mounted(page({ total: 2, reviewCount: 2, items: [missing('P-FIRST'), missing('P-SECOND')] }))
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('.sp-shortage__expand')]
    expect(buttons.map(button => button.dataset.testid)).toEqual([
      'stock-prep-shortage-expand-0', 'stock-prep-shortage-expand-1',
    ])
    expect(new Set(buttons.map(button => button.getAttribute('aria-controls'))).size).toBe(2)

    buttons[0].click()
    await nextTick()
    expect(buttons[0].getAttribute('aria-expanded')).toBe('true')
    expect(buttons[1].getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelectorAll('[data-testid="stock-prep-shortage-project-details"]')).toHaveLength(1)
    expect(root.querySelector('[data-testid="stock-prep-shortage-project-details"]')?.textContent).toContain('P-FIRST')

    buttons[1].click()
    await nextTick()
    expect(buttons[0].getAttribute('aria-expanded')).toBe('false')
    expect(buttons[1].getAttribute('aria-expanded')).toBe('true')
    const details = root.querySelector<HTMLElement>('[data-testid="stock-prep-shortage-project-details"]')!
    expect(details.textContent).toContain('P-SECOND')
    expect(details.id).toBe(buttons[1].getAttribute('aria-controls'))
  })

  it('updates multiple rows without material codes without duplicate Vue keys', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const missing = (projectNo: string) => item({
      componentCode: null, status: 'review', reason: 'missing_component_code', demand: null,
      shortage: null, netAvailable: undefined, inTransit: undefined,
      projects: [{ projectNo, quantity: null }],
    })
    h.apiFetch.mockResolvedValueOnce(ok(page({
      total: 2, reviewCount: 2, items: [missing('P-FIRST'), missing('P-SECOND')],
    })))
    const { root, scope } = mount()
    await flush()
    h.apiFetch.mockResolvedValueOnce(ok(page({
      total: 2, reviewCount: 2, items: [missing('P-THIRD'), missing('P-FOURTH')],
    })))
    scope.tenantId = 'org-b'
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!.click()
    await nextTick()
    expect(root.querySelector('[data-testid="stock-prep-shortage-project-details"]')?.textContent).toContain('P-THIRD')
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Duplicate keys')
  })

  it('marks every backend review reason in Chinese and never turns an unknown shortage into zero', async () => {
    const items = STOCK_PREP_SHORTAGE_REVIEW_REASONS.map((reason, index) => item({
      componentCode: `MAT-${index}`,
      status: 'review',
      reason,
      demand: index % 2 === 0 ? '12.500' : null,
      shortage: null,
      netAvailable: undefined,
      inTransit: undefined,
    }))
    const { root } = await mounted(page({ total: items.length, reviewCount: items.length, items }))
    const rows = [...root.querySelectorAll('[data-testid="stock-prep-shortage-review-row"]')]
    expect(rows).toHaveLength(STOCK_PREP_SHORTAGE_REVIEW_REASONS.length)
    rows.forEach((row, index) => {
      expect(row.querySelector('.sp-shortage__reason')?.textContent?.trim().length).toBeGreaterThan(0)
      expect(row.textContent).not.toContain(STOCK_PREP_SHORTAGE_REVIEW_REASONS[index])
      expect(row.children[4].textContent).toContain('待核')
      expect(row.children[4].textContent).not.toContain('0')
      expect(row.children[2].textContent?.trim()).toBe(index % 2 === 0 ? '12.500' : '—')
    })
  })

  it('warns about incomplete pulls and expands both reasons', async () => {
    const { root } = await mounted(page({
      projectCount: 2,
      complete: false,
      incompleteProjectCount: 2,
      incompleteProjects: [
        { projectNo: 'P1', reason: 'pull_required' },
        { projectNo: 'P2', reason: 'pull_incomplete' },
      ],
    }))
    const warning = root.querySelector('[data-testid="stock-prep-shortage-incomplete"]')!
    expect(warning.textContent).toContain('有 2 个项目的拉取未完成，数字可能偏小')
    const details = warning.querySelector('details')!
    expect(details.open).toBe(false)
    details.querySelector('summary')!.dispatchEvent(new Event('click'))
    details.open = true
    expect(warning.textContent).toContain('P1')
    expect(warning.textContent).toContain('从未拉取')
    expect(warning.textContent).toContain('P2')
    expect(warning.textContent).toContain('上次拉取未处理完')
  })

  it('uses organization totals for code coverage, even on a page with no review rows', async () => {
    const { root } = await mounted(page({
      total: 102, reviewCount: 52, items: materialItems(50),
      codeMatch: { distinctCodes: 100, matchedCodes: 78, missingCodeRows: 2 },
    }))
    const coverage = root.querySelector('[data-testid="stock-prep-shortage-code-match"]')!
    expect(coverage.textContent).toContain('78% (78 / 100)')
    expect(coverage.textContent).toContain('另有 2 行未填编码')
    expect(coverage.textContent).toContain('单位不一致仍须核对')
  })

  it('distinguishes unavailable code coverage from zero matches when all codes are missing', async () => {
    const { root } = await mounted(page({
      complete: false, incompleteProjectCount: 1, incompleteProjects: [{ projectNo: 'P1', reason: 'pull_required' }],
      reviewCount: 1, codeMatch: { distinctCodes: 0, matchedCodes: 0, missingCodeRows: 1 },
      items: [item({ componentCode: null, status: 'review', reason: 'missing_component_code', demand: null, shortage: null })],
    }))
    const coverage = root.querySelector('[data-testid="stock-prep-shortage-code-match"]')!
    expect(coverage.textContent).toContain('当前主表编码匹配率（拉取未完成）')
    expect(coverage.textContent).toContain('暂无可比对的编码')
    expect(coverage.textContent).not.toContain('%')
  })

  it('does not estimate a match rate from review reasons when the server omits coverage', async () => {
    const { root } = await mounted()
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-code-match"]')).toBeNull()
  })

  const batchBasis = {
    onHand: '6.25', reserved: '1.25', detailCount: 3, batchCount: 2,
    batches: [
      { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5' },
      { batchNo: '002', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
    ],
  }

  it('groups records by batch and clears expanded balances when the snapshot expires', async () => {
    vi.useFakeTimers()
    h.apiFetch.mockResolvedValueOnce(ok(page({ inventoryRemainingMs: 1000, items: [item({
      demand: '10.25', netAvailable: '5', shortage: '5.25', inTransit: '12',
      projects: [{ projectNo: 'P1', quantity: '10.25' }],
      stockBasis: { ...batchBasis, source: 'do-not-display' },
    })] })))
    const { root } = mount()
    await tick()
    expect(root.querySelector('[data-testid="stock-prep-shortage-stock-basis"]')).toBeNull()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!.click()
    await nextTick()
    const detail = root.querySelector('[data-testid="stock-prep-shortage-stock-basis"]')!
    expect(detail.textContent).toContain('3 条库存明细，合计 2 批')
    expect(detail.textContent).toContain('现存 6.25')
    expect(detail.textContent).toContain('已预留 1.25')
    expect(detail.textContent).toContain('可用 5 kg')
    expect(detail.textContent).not.toContain('do-not-display')
    expect(Array.from(detail.querySelectorAll('th[scope="row"]'), cell => cell.textContent)).toEqual(['001', '002'])
    expect(detail.querySelectorAll('tbody > tr')).toHaveLength(2)

    await tick(999)
    expect(root.contains(detail)).toBe(true)
    await tick(1)
    expect(root.querySelector('[data-testid="stock-prep-shortage-stock-basis"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-batches"]')).toBeNull()
    expect(root.textContent).not.toContain('已预留 1.25')
    expect(root.textContent).toContain('库存快照已过期')
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['库存来源未提供批次口径', { detailCount: null, batchCount: null, batches: null }],
    ['该物料不按批次管理', { detailCount: 3, batchCount: 0, batches: [] }],
    ['超过 20 批，仅显示完整汇总', { detailCount: 31, batchCount: 21, batches: null }],
  ] as const)('explains unavailable batch details · %s', async (message, counts) => {
    const { root } = await mounted(page({ items: [item({ stockBasis: { onHand: '1.3', reserved: '0.30', ...counts } })] }))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!.click()
    await nextTick()
    expect(root.textContent).toContain(message)
    expect(root.querySelector('[data-testid="stock-prep-shortage-batches"]')).toBeNull()
  })

  it('explains a confirmed empty balance when only the other warehouse has this material', async () => {
    const { root } = await mounted(page({ items: [item({
      netAvailable: '0', shortage: '4.2500', inTransit: '0',
      stockBasis: { onHand: '0', reserved: '0', detailCount: 0, batchCount: 0, batches: [] },
    })] }))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-expand-0"]')!.click()
    await nextTick()
    expect(root.textContent).toContain('仅在其他仓库找到该物料，默认仓可用量为 0')
  })

  it.each([
    ['gross balance', { onHand: '6.250000000000000000001' }],
    ['duplicate batch', { batches: [batchBasis.batches[0], { ...batchBasis.batches[1], batchNo: '001' }] }],
    ['partial list', { batches: batchBasis.batches.slice(0, 1) }],
    ['counts', { detailCount: 2 }],
    ['wrong reservation', { reserved: '0.25', onHand: '5.25' }],
    ['inconsistent batch', { batches: [batchBasis.batches[0], { ...batchBasis.batches[1], netAvailable: '1.5' }] }],
    ['false empty', { detailCount: 0, batchCount: 0, batches: [] }],
  ] as const)('refuses contradictory stock breakdowns · %s', async (_name, change) => {
    const { root } = await mounted(page({ items: [item({
      demand: '10.25', netAvailable: '5', shortage: '5.25', stockBasis: { ...batchBasis, ...change },
    })] }))
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
  })

  it('holds the shortage even when an older server reports zero for an absent warehouse', async () => {
    const { root } = await mounted(page({ warehouseInStock: false, items: [item({ netAvailable: '0', shortage: '4.2500' })] }))
    expect(root.querySelector('[data-testid="stock-prep-shortage-warehouse-missing"]')?.textContent)
      .toContain('库存快照里找不到默认仓，暂不计算可用量和缺口。请核对仓库代码。')
    expect(root.querySelector('[data-testid="stock-prep-shortage-review-row"]')?.textContent).toContain('默认仓未核实')
    expect(root.querySelector('[data-testid="stock-prep-shortage-row"]')).toBeNull()
    expect(root.textContent).toContain('共 1 项，待核 1 项')
    expect(root.textContent).not.toContain('有缺口')
  })

  it('does not present an unfinished first pull as a confirmed empty result', async () => {
    const { root } = await mounted(page({
      total: 0, items: [], complete: false, incompleteProjectCount: 1,
      incompleteProjects: [{ projectNo: 'P1', reason: 'pull_required' }],
    }))
    expect(root.querySelector('[data-testid="stock-prep-shortage-empty"]')?.textContent).toContain('项目拉取尚未完成')
    expect(root.textContent).not.toContain('没有需要汇总的物料')
  })

  it('shows only the organization-wide access explanation on 403, including to an administrator', async () => {
    h.permissions = ['integration:admin']
    h.apiFetch.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'STOCK_PREP_SHORTAGE_FORBIDDEN' } }, { status: 403 }))
    const { root } = mount()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')?.textContent)
      .toContain('需要能查看本组织全部在用项目，才能看缺口汇总')
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-summary"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-refresh-inventory"]')).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['zh-CN', 'FORBIDDEN', '你没有查看权限，或当前组织不对。请联系管理员。'],
    ['zh-CN', null, '你没有查看权限，或当前组织不对。请联系管理员。'],
    ['en', 'FORBIDDEN', 'You do not have view access, or the current organization is incorrect. Contact an administrator.'],
  ])('uses the generic permission explanation for other 403 responses (%s, %s)', async (locale, code, copy) => {
    h.locale = locale
    h.apiFetch.mockResolvedValueOnce(Response.json({ ok: false, error: { code } }, { status: 403 }))
    const { root } = mount()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')?.textContent).toContain(copy)
    expect(root.textContent).not.toContain('需要能查看本组织全部在用项目')
    expect(root.textContent).not.toContain('You need access to every active project')
  })

  it('explains when project sheets are disabled without suggesting a refresh', async () => {
    h.permissions = ['integration:admin']
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED' },
    }, { status: 404 }))
    const { root } = mount()
    await flush()
    expect(root.textContent).toContain('当前未启用项目分表')
    expect(root.querySelector('button')).toBeNull()
  })

  const conflictCopy: Record<string, string> = {
    default_warehouse_missing: '请先设置默认仓库。',
    warehouse_changed: '默认仓库已变更，请重试。',
    not_configured: '请先配置库存来源。',
    multiple_sources: '库存来源不止一个，请只保留一个。',
    source_config_invalid: '请检查库存来源设置。',
    inventory_missing: '请先刷新库存。',
    inventory_expired: '库存快照已过期，请刷新库存。',
    inventory_changed: '库存快照已更新，请重试。',
    inventory_unavailable: '无法读取库存，请稍后重试。',
    registry_incomplete: '项目清单不完整，请重试。',
    project_read_failed: '无法读取部分项目的备料主表，请重试。',
    project_incomplete: '备料主表没有读全，请核对后重试。',
    project_writing: '正在写入备料主表，请稍后重试。',
    project_changed: '读取期间项目数据已变更，请重试。',
    row_limit_exceeded: '在用项目的备料主表合计超过 50000 行。',
  }

  it.each(STOCK_PREP_SHORTAGE_CONFLICT_REASONS)('explains 409 %s and lists projects without exposing its token', async reason => {
    h.apiFetch.mockResolvedValueOnce(conflict(reason))
    const { root } = mount()
    await flush()
    const error = root.querySelector('[data-testid="stock-prep-shortage-error"]')!
    expect(error.textContent).toContain(conflictCopy[reason])
    expect(error.textContent).not.toContain(reason)
    expect([...error.querySelectorAll('li')].map(entry => entry.textContent)).toEqual(['P1', 'P2'])
    expect(error.querySelector('[data-testid="stock-prep-shortage-retry"]')).toBeNull()
  })

  it('offers a manual retry only for retryable conflicts and never retries in a loop', async () => {
    h.apiFetch.mockResolvedValueOnce(conflict('project_changed', true)).mockResolvedValueOnce(ok(page()))
    const { root } = mount()
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    const retry = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-retry"]')!
    retry.click()
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).not.toBeNull()
    await flush(5)
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('says how many affected projects the server omitted from the conflict list', async () => {
    const projects = Array.from({ length: 20 }, (_, i) => `P${i + 1}`)
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE', details: {
        reason: 'project_read_failed', projects, affectedProjectCount: 31, retryable: false,
      } },
    }, { status: 409 }))
    const { root } = mount()
    await flush()
    expect(root.querySelectorAll('[data-testid="stock-prep-shortage-conflict-projects"] li')).toHaveLength(20)
    expect(root.textContent).toContain('共涉及 31 个项目，已列出 20 个。')
  })

  it('links a missing warehouse to settings only for a manager', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:admin']
    h.apiFetch.mockResolvedValueOnce(conflict('default_warehouse_missing'))
    const { root } = mount()
    await flush()
    const link = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-open-settings"]')!
    expect(link.textContent).toContain('设置默认发料仓库')
    link.click()
    await nextTick()
    app!.unmount()
    app = null

    h.permissions = ['stock-prep:read']
    h.apiFetch.mockResolvedValueOnce(conflict('default_warehouse_missing'))
    const second = mount()
    await flush()
    expect(second.root.querySelector('[data-testid="stock-prep-shortage-open-settings"]')).toBeNull()
  })

  it('keeps the requested page when the same result is recomputed after cache expiry', async () => {
    const resultVersion = 'a1'.repeat(32)
    const { root } = await mounted(page({ resultVersion, total: 51, items: materialItems(50) }))
    const computedAt = '2026-12-30T03:00:00.000Z'
    h.apiFetch.mockResolvedValueOnce(ok(page({
      resultVersion, computedAt, page: 2, total: 51, items: [item({ componentCode: 'PAGE-2' })],
    })))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    expect(root.textContent).toContain('第 2 / 2 页')
    expect(root.textContent).toContain('PAGE-2')
    expect(root.querySelector(`time[datetime="${computedAt}"]`)).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')).toBeNull()
  })

  it.each([
    ['result version', { resultVersion: 'b'.repeat(64) }],
    ['warehouse', { warehouseCode: 'W-02' }],
    ['inventory snapshot', { inventorySnapshot: 'snapshot-2' }],
    ['total', { total: 52 }],
    ['legacy computation time', { resultVersion: undefined, computedAt: '2026-12-30T03:00:00.000Z' }],
  ] as const)('returns to page one when the %s changes', async (_field, change) => {
    const original = { resultVersion: 'a'.repeat(64), total: 51 }
    const updated = { ...original, ...change }
    const { root } = await mounted(page({ ...original, items: materialItems(50, 'OLD') }))
    h.apiFetch
      .mockResolvedValueOnce(ok(page({ ...updated, page: 2, items: materialItems(updated.total - 50, 'PAGE-2') })))
      .mockResolvedValueOnce(ok(page({ ...updated, items: materialItems(50, 'NEW') })))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush()
    expect(h.apiFetch.mock.calls.map(([url]) => new URL(url, 'https://local').searchParams.get('page')))
      .toEqual(['1', '2', '1'])
    expect(root.textContent).toContain('第 1 / 2 页')
    expect(root.textContent).toContain('NEW-0')
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')).not.toBeNull()
  })

  it('returns to page one without pairing the update notice with stale numbers', async () => {
    const urls: string[] = []
    let finishReload!: (response: Response) => void
    h.apiFetch.mockImplementation(async (url: string) => {
      urls.push(url)
      const requestedPage = new URL(url, 'https://local').searchParams.get('page')
      if (requestedPage === '2') {
        return ok(page({
          page: 2, total: 52, computedAt: '2026-12-30T03:00:00.000Z',
          items: [item({ componentCode: 'PAGE-2' }), item({ componentCode: 'PAGE-2-B' })],
        }))
      }
      if (urls.length === 1) return ok(page({ total: 51, items: materialItems(50, 'OLD') }))
      return new Promise<Response>(resolve => { finishReload = resolve })
    })
    const { root } = mount()
    await flush()
    expect(root.textContent).toContain('OLD-0')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush(7)
    expect(urls.map(url => new URL(url, 'https://local').searchParams.get('page'))).toEqual(['1', '2', '1'])
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')).toBeNull()
    expect(root.textContent).not.toContain('OLD-0')
    expect(root.textContent).not.toContain('共 51 项')
    expect(root.querySelector('[data-testid="stock-prep-shortage-loading"]')).not.toBeNull()

    finishReload(ok(page({
      total: 52, computedAt: '2026-12-30T03:00:00.000Z', items: materialItems(50, 'NEW'),
    })))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')?.textContent).toContain('数据已更新')
    expect(root.textContent).toContain('第 1 / 2 页')
    expect(root.textContent).toContain('共 52 项，待核 0 项')
    expect(root.textContent).toContain('NEW-0')
    expect(root.textContent).not.toContain('OLD-0')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('shows the update notice when computedAt changes while returning to page one', async () => {
    let call = 0
    h.apiFetch.mockImplementation(async () => {
      call += 1
      if (call === 2) {
        return ok(page({ page: 2, total: 51, items: [item({ componentCode: 'PAGE-2' })] }))
      }
      return ok(page({
        total: 51,
        computedAt: call === 3 ? '2026-12-30T03:00:00.000Z' : '2026-12-30T02:00:00.000Z',
        items: materialItems(50, call === 3 ? 'NEW-FIRST' : 'OLD-FIRST'),
      }))
    })
    const { root } = mount()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush()
    expect(root.textContent).toContain('PAGE-2')
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')).toBeNull()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-previous"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-data-updated"]')?.textContent).toContain('数据已更新')
    expect(root.textContent).toContain('NEW-FIRST-0')
    expect(root.textContent).toContain('第 1 / 2 页')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('ignores an old page response after the organization changes', async () => {
    let finishOld!: (response: Response) => void
    h.apiFetch.mockResolvedValueOnce(ok(page({ total: 51, items: materialItems(50) })))
    const { root, scope } = mount()
    await flush()
    h.apiFetch.mockImplementation((url: string) => {
      if (url.includes('tenantId=org-b')) return Promise.resolve(ok(page({ items: [item({ componentCode: 'NEW-ORG' })] })))
      return new Promise<Response>(resolve => { finishOld = resolve })
    })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    scope.tenantId = 'org-b'
    await flush()
    expect(root.textContent).toContain('NEW-ORG')
    finishOld(ok(page({ page: 2, total: 51, items: [item({ componentCode: 'OLD-ORG' })] })))
    await flush()
    expect(root.textContent).toContain('NEW-ORG')
    expect(root.textContent).not.toContain('OLD-ORG')
  })

  it.each(['read', 'refresh'])('checks the session before transport side effects and after parsing a %s', async operation => {
    const storageBefore = localStorage.getItem('tenantId')
    try {
      localStorage.setItem('tenantId', 'org-a')
      const client = createStockPreparationOrgShortageApi({ tenantId: 'org-a' })
      h.apiFetch.mockImplementationOnce(async (_url: string, options: { assertSession: () => void }) => {
        expect(options.assertSession).toBeTypeOf('function')
        options.assertSession()
        const response = ok(operation === 'read' ? page() : inventoryResult())
        const read = response.json.bind(response)
        vi.spyOn(response, 'json').mockImplementation(async () => {
          const body = await read()
          localStorage.setItem('tenantId', 'org-b')
          return body
        })
        return response
      })
      const request = operation === 'read' ? client.getPage(1) : client.refreshInventory()
      await expect(request).rejects.toThrow('session changed')
      expect(h.apiFetch.mock.calls[0][1].assertSession).toThrow('session changed')
    } finally {
      if (storageBefore === null) localStorage.removeItem('tenantId')
      else localStorage.setItem('tenantId', storageBefore)
    }
  })

  it('does not start the update reload for a page response delivered after unmount', async () => {
    let finish!: (response: Response) => void
    h.apiFetch
      .mockResolvedValueOnce(ok(page({ total: 51, items: materialItems(50) })))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    const { root } = mount()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await nextTick()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    app!.unmount()
    app = null
    finish(ok(page({
      page: 2, total: 51, computedAt: '2026-12-30T03:00:00.000Z',
      items: [item({ componentCode: 'LATE' })],
    })))
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('does not expose or call inventory administration for a non-platform administrator', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:admin']
    const { root } = await mounted()
    expect(root.querySelector('[data-testid="stock-prep-shortage-refresh-inventory"]')).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    expect(h.apiFetch.mock.calls[0][0]).toContain('/shortage?')
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/inventory/'))).toBe(false)
  })

  it.each([
    [403, 'STOCK_PREP_SHORTAGE_FORBIDDEN'],
    [403, 'FORBIDDEN'],
    [404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'],
  ] as const)('blocks inventory refresh while awaiting the first read and after %s %s', async (status, code) => {
    h.permissions = ['integration:admin']
    let finishRead!: (response: Response) => void
    h.apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finishRead = resolve }))
    const { root } = mount()
    const button = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
    expect(button.disabled).toBe(true)
    button.dispatchEvent(new Event('click'))
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    finishRead(Response.json({ ok: false, error: { code } }, { status }))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-refresh-inventory"]')).toBeNull()
    button.dispatchEvent(new Event('click'))
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it('posts inventory refresh immediately, then reloads shortages and reports success', async () => {
    h.permissions = ['integration:admin']
    let finishRefresh!: (response: Response) => void
    const calls: Array<{ url: string; method: string }> = []
    h.apiFetch.mockImplementation((url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET'
      calls.push({ url, method })
      if (url.includes('/inventory/refresh')) return new Promise<Response>(resolve => { finishRefresh = resolve })
      return Promise.resolve(ok(page()))
    })
    const { root } = mount()
    await flush()
    const button = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
    button.click()
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST'])
    await nextTick()
    expect(button.disabled).toBe(true)
    finishRefresh(ok(inventoryResult()))
    await flush(8)
    expect(calls).toEqual([
      { method: 'GET', url: '/api/integration/stock-preparation/shortage?tenantId=org-a&page=1&pageSize=50' },
      { method: 'POST', url: '/api/integration/stock-preparation/inventory/refresh' },
      { method: 'GET', url: '/api/integration/stock-preparation/shortage?tenantId=org-a&page=1&pageSize=50' },
    ])
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent).toBe('库存已刷新。')
    expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.disabled).toBe(false)
  })

  it('hides the old figures while checking the last snapshot after an incomplete K3 read', async () => {
    h.permissions = ['integration:admin']
    const { root } = await mounted(page({ codeMatch: { matchedCodes: 1, distinctCodes: 1, missingCodeRows: 0 } }))
    let finishRead!: (response: Response) => void
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_incomplete' } },
    }, { status: 422 })).mockImplementationOnce(() => new Promise<Response>(resolve => { finishRead = resolve }))
    const button = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
    button.click()
    await flush()
    expect(root.textContent).not.toContain('MAT-A')
    expect(root.querySelector('[data-testid="stock-prep-shortage-code-match"]')).toBeNull()
    expect(button.disabled).toBe(true)
    finishRead(conflict('inventory_expired'))
    await flush()
    expect(root.textContent).toContain('库存快照已过期')
    expect(root.textContent).not.toContain('MAT-A')
    expect(root.textContent).not.toContain('库存已刷新')
    expect(button.disabled).toBe(false)
    expect(h.apiFetch.mock.calls.map(([url, options]) => [url.split('?')[0].split('/').at(-1), options.method ?? 'GET']))
      .toEqual([['shortage', 'GET'], ['refresh', 'POST'], ['shortage', 'GET']])
  })

  it.each([
    [422, 'source_read_failed', '未能读取库存来源，请稍后重试。'],
    [503, 'source_read_failed', '未能读取库存来源，请稍后重试。'],
    [422, 'source_incomplete', '库存刷新失败，本次读取的数据未通过校验。'],
    [422, 'source_contract_invalid', '库存刷新失败，本次读取的数据未通过校验。'],
    [422, 'unrecognized_detail', '库存刷新失败，请稍后重试。'],
    [503, 'source_incomplete', '库存刷新失败，请稍后重试。'],
  ] as const)('distinguishes a failed source read from invalid results (%s, %s)', async (status, reason, message) => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason } },
    }, { status })).mockResolvedValueOnce(ok(page()))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent)
      .toBe(message + '下方显示最近一次有效的库存快照。')
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  })

  it('keeps the warning across pages of one snapshot and drops it on a different snapshot', async () => {
    h.permissions = ['integration:admin']
    const first = page({ total: 51, items: materialItems(50) })
    const { root } = await mounted(first)
    const computedAt = '2026-12-30T03:00:00.000Z'
    h.apiFetch.mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(ok({ ...first, computedAt }))
      .mockResolvedValueOnce(ok(page({ page: 2, total: 51, computedAt, items: [item({ componentCode: 'LAST' })] })))
      .mockResolvedValueOnce(ok({ ...first, computedAt, inventorySnapshot: 'snapshot-2', items: materialItems(50, 'NEW') }))
    const warning = () => root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(warning()).toContain('库存刷新失败')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush()
    expect(root.textContent).toContain('LAST')
    expect(warning()).toBe('库存刷新失败，请稍后重试。下方显示最近一次有效的库存快照。')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-previous"]')!.click()
    await flush()
    expect(root.textContent).toContain('NEW-0')
    expect(warning()).toBeUndefined()
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET'))
      .toEqual(['GET', 'POST', 'GET', 'GET', 'GET'])
  })

  it.each(['snapshot-1', 'snapshot-2'])('binds the failed refresh warning to the original snapshot on retry (%s)', async inventorySnapshot => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(conflict('project_changed', true))
      .mockResolvedValueOnce(ok(page({ inventorySnapshot, items: [item({ componentCode: 'RETRIED' })] })))
    const notice = () => root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(notice()?.textContent).toBe('库存刷新失败，请稍后重试。')
    expect(root.textContent).not.toContain('MAT-A')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-retry"]')!.click()
    await flush()
    expect(root.textContent).toContain('RETRIED')
    if (inventorySnapshot === 'snapshot-1') {
      expect(notice()?.textContent).toBe('库存刷新失败，请稍后重试。下方显示最近一次有效的库存快照。')
    } else {
      expect(notice()).toBeNull()
    }
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET'))
      .toEqual(['GET', 'POST', 'GET', 'GET'])
  })

  it.each(['snapshot-1', 'snapshot-2'])('keeps the failed refresh warning on the original snapshot after a second failed refresh (%s)', async inventorySnapshot => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    const sourceReadError = () => Response.json({
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_read_failed' } },
    }, { status: 422 })
    h.apiFetch.mockResolvedValueOnce(sourceReadError())
      .mockResolvedValueOnce(conflict('project_changed', true))
      .mockResolvedValueOnce(sourceReadError())
      .mockResolvedValueOnce(ok(page({ inventorySnapshot, items: [item({ componentCode: 'RETRIED' })] })))
    const notice = () => root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')
    for (let i = 0; i < 2; i++) {
      const refresh = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
      expect(refresh.disabled).toBe(false)
      refresh.click()
      await flush()
      expect(notice()?.textContent).toBe('未能读取库存来源，请稍后重试。')
      expect(root.textContent).not.toContain('MAT-A')
    }
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-retry"]')!.click()
    await flush()
    expect(root.textContent).toContain('RETRIED')
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET'))
      .toEqual(['GET', 'POST', 'GET', 'POST', 'GET'])
    if (inventorySnapshot === 'snapshot-1') {
      expect(notice()?.textContent).toBe('未能读取库存来源，请稍后重试。下方显示最近一次有效的库存快照。')
    } else {
      expect(notice()).toBeNull()
    }
  })

  it('replaces a failed refresh warning on a successful refresh even if the snapshot ID is reused', async () => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(ok(page()))
      .mockResolvedValueOnce(ok(inventoryResult()))
      .mockResolvedValueOnce(ok(page()))
    const refresh = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
    const notice = () => root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent
    refresh.click()
    await flush()
    expect(notice()).toContain('最近一次有效的库存快照')
    refresh.click()
    await flush()
    expect(notice()).toBe('库存已刷新。')
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET'))
      .toEqual(['GET', 'POST', 'GET', 'POST', 'GET'])
  })

  it('discards a delayed local recheck and its notice when the organisation changes', async () => {
    h.permissions = ['integration:admin']
    const { root, scope } = await mounted()
    let finishRead!: (response: Response) => void
    h.apiFetch.mockRejectedValueOnce(new Error('network'))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishRead = resolve }))
      .mockResolvedValueOnce(ok(page({ items: [item({ componentCode: 'NEW-ORG' })] })))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    scope.tenantId = 'org-b'
    await flush()
    finishRead(ok(page({ items: [item({ componentCode: 'OLD-ORG' })] })))
    await flush()
    expect(root.textContent).toContain('NEW-ORG')
    expect(root.textContent).not.toContain('OLD-ORG')
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(4)
  })

  it('renders only the verified response when a refresh response is lost', async () => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(ok(page({ items: [item({ componentCode: 'VERIFIED' })] })))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.textContent).toContain('库存刷新失败')
    expect(root.textContent).toContain('最近一次有效的库存快照')
    expect(root.textContent).toContain('VERIFIED')
    expect(root.textContent).not.toContain('MAT-A')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each(['refresh-failed', 'refresh-unconfigured'])(
    'keeps the original conflict and shows an independent refresh result: %s',
    async scenario => {
      h.permissions = ['integration:admin']
      h.apiFetch.mockResolvedValueOnce(conflict('inventory_missing')).mockImplementation((url: string) => {
        if (url.includes('/inventory/refresh')) {
          if (scenario === 'refresh-failed') return Promise.reject(new Error('refresh failed'))
          return Promise.resolve(ok(inventoryResult({
            configured: false, reason: 'not_configured', hasSnapshot: false,
            dataAsOf: null, finishedAt: null, count: 0,
          })))
        }
        return Promise.reject(new Error(`unexpected request: ${url}`))
      })
      const { root } = mount()
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')?.textContent).toContain('请先刷新库存。')
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
      await flush(8)
      const error = root.querySelector<HTMLElement>('[data-testid="stock-prep-shortage-error"]')!
      const notice = root.querySelector<HTMLElement>('[data-testid="stock-prep-shortage-inventory-notice"]')!
      expect(error.textContent).toContain('请先刷新库存。')
      expect([...error.querySelectorAll('li')].map(entry => entry.textContent)).toEqual(['P1', 'P2'])
      expect(notice.textContent).toContain(scenario.endsWith('unconfigured') ? '请先配置库存来源。' : '库存刷新失败，请稍后重试。')
      expect(error.contains(notice)).toBe(false)
      expect(notice.parentElement).toBe(root.querySelector('.sp-shortage'))
      expect(h.apiFetch).toHaveBeenCalledTimes(2)
    },
  )

  it.each([422, 503])('distinguishes a failed stock query from invalid source data (%i)', async status => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_read_failed' } },
    }, { status })).mockResolvedValueOnce(ok(page()))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent)
      .toContain('未能读取库存来源，请稍后重试。')
    expect(h.apiFetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
  })

  it.each([
    ['multiple_sources', '库存来源不止一个，请只保留一个。'],
    ['source_config_invalid', '请检查库存来源设置。'],
    ['updating', '已有库存刷新任务在进行，请稍后重试。'],
    ['source_changed', '库存来源已变更，请重新刷新。'],
    ['unknown_failure', '库存刷新失败，请稍后重试。'],
  ])('handles a refresh 409 with only a reason (%s)', async (reason, copy) => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason } },
    }, { status: 409 }))
    const recheck = reason === 'updating' || reason === 'unknown_failure'
    if (recheck) h.apiFetch.mockResolvedValueOnce(ok(page()))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent)
      .toBe(copy + (recheck ? '下方显示最近一次有效的库存快照。' : ''))
    expect(root.textContent?.includes('MAT-A')).toBe(recheck)
    expect(h.apiFetch).toHaveBeenCalledTimes(recheck ? 3 : 2)
  })

  it.each([
    [inventoryResult({ expired: true }), '最新库存数据已过期'],
    [inventoryResult({ configured: false, reason: 'not_configured', hasSnapshot: false, dataAsOf: null, finishedAt: null, count: 0 }), '请先配置库存来源'],
  ] as const)('removes obsolete figures and code coverage after a refresh returns %o', async (result, message) => {
    h.permissions = ['integration:admin']
    const { root } = await mounted(page({ codeMatch: { distinctCodes: 1, matchedCodes: 1, missingCodeRows: 0 } }))
    expect(root.textContent).toContain('MAT-A')
    h.apiFetch.mockResolvedValueOnce(ok(result))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.textContent).toContain(message)
    expect(root.textContent).not.toContain('MAT-A')
    expect(root.querySelector('[data-testid="stock-prep-shortage-code-match"]')).toBeNull()
    expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')?.disabled).toBe(false)
  })

  it('never reports a successful refresh without a usable snapshot', async () => {
    h.permissions = ['integration:admin']
    const { root } = await mounted()
    h.apiFetch.mockResolvedValueOnce(ok(inventoryResult({ hasSnapshot: false, dataAsOf: null })))
      .mockResolvedValueOnce(conflict('inventory_missing'))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    expect(root.textContent).toContain('库存刷新失败')
    expect(root.textContent).not.toContain('MAT-A')
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('disables and rejects pagination and repeated refresh requests while refreshing', async () => {
    h.permissions = ['integration:admin']
    let finishRefresh!: (response: Response) => void
    h.apiFetch.mockImplementation((url: string) => {
      if (url.includes('/inventory/refresh')) return new Promise<Response>(resolve => { finishRefresh = resolve })
      return Promise.resolve(ok(page({ total: 51, items: materialItems(50) })))
    })
    const { root } = mount()
    await flush()
    const refresh = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!
    const next = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!
    refresh.click()
    await nextTick()
    expect(refresh.disabled).toBe(true)
    expect(next.disabled).toBe(true)
    next.dispatchEvent(new Event('click'))
    refresh.dispatchEvent(new Event('click'))
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    finishRefresh(ok(inventoryResult()))
    await flush(8)
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('disables and rejects retry while inventory refresh is pending', async () => {
    h.permissions = ['integration:admin']
    let failRefresh!: (error: Error) => void
    h.apiFetch.mockResolvedValueOnce(conflict('project_changed', true)).mockImplementationOnce(
      () => new Promise<Response>((_resolve, reject) => { failRefresh = reject }),
    )
    const { root } = mount()
    await flush()
    const retry = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-retry"]')!
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await nextTick()
    expect(retry.disabled).toBe(true)
    retry.dispatchEvent(new Event('click'))
    await flush()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    failRefresh(new Error('refresh failed'))
    await flush()
    expect(root.textContent).toContain('读取期间项目数据已变更，请重试。')
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent).toContain('库存刷新失败')
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('reloads page one after a failed refresh interrupts a later page read', async () => {
    h.permissions = ['integration:admin']
    let finishOld!: (response: Response) => void
    let failRefresh!: (error: Error) => void
    const pages: string[] = []
    h.apiFetch.mockImplementation((url: string) => {
      if (url.includes('/inventory/refresh')) {
        return new Promise<Response>((_resolve, reject) => { failRefresh = reject })
      }
      const requestedPage = new URL(url, 'https://local').searchParams.get('page')!
      pages.push(requestedPage)
      if (requestedPage === '2') return new Promise<Response>(resolve => { finishOld = resolve })
      const initial = pages.length === 1
      return Promise.resolve(ok(page({
        total: initial ? 51 : 1,
        items: initial ? materialItems(50) : [item({ componentCode: 'RECOVERED' })],
      })))
    })
    const { root } = mount()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await nextTick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await nextTick()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent).toContain('正在刷新库存')
    failRefresh(new Error('refresh failed'))
    await flush()
    expect(pages).toEqual(['1', '2', '1'])
    expect(root.textContent).toContain('RECOVERED')
    expect(root.textContent).toContain('第 1 / 1 页')
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent).toContain('库存刷新失败')
    finishOld(ok(page({ page: 2, total: 51, items: [item({ componentCode: 'STALE' })] })))
    await flush()
    expect(root.textContent).toContain('RECOVERED')
    expect(root.textContent).not.toContain('STALE')
    expect(h.apiFetch).toHaveBeenCalledTimes(4)
  })

  it('keeps a source change notice when a refresh interrupts a page read', async () => {
    h.permissions = ['integration:admin']
    const { root } = await mounted(page({ total: 51, items: materialItems(50) }))
    let finishOld!: (response: Response) => void
    h.apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve }))
      .mockResolvedValueOnce(Response.json({
        ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_changed' } },
      }, { status: 409 }))
      .mockResolvedValueOnce(conflict('inventory_missing'))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await nextTick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush()
    finishOld(ok(page({ page: 2, total: 51, items: [item({ componentCode: 'STALE' })] })))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')?.textContent)
      .toBe('库存来源已变更，请重新刷新。')
    expect(root.textContent).toContain('请先刷新库存。')
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
    expect(h.apiFetch.mock.calls.map(([, options]) => options.method ?? 'GET'))
      .toEqual(['GET', 'GET', 'POST', 'GET'])
  })

  it('explains a shortage reload failure after refresh and clears it on successful retry', async () => {
    h.permissions = ['integration:admin']
    h.apiFetch
      .mockResolvedValueOnce(ok(page()))
      .mockResolvedValueOnce(ok(inventoryResult()))
      .mockResolvedValueOnce(conflict('project_changed', true))
      .mockResolvedValueOnce(ok(page({ items: [item({ componentCode: 'RETRIED' })] })))
    const { root } = mount()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-refresh-inventory"]')!.click()
    await flush(8)
    const notice = root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')
    expect(notice?.textContent).toContain('库存已刷新，但缺口没有算出来。')
    expect(notice?.textContent).toContain('读取期间项目数据已变更，请重试。')
    expect(root.textContent).not.toContain('正在刷新库存')
    const retry = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-retry"]')!
    expect(retry.disabled).toBe(false)
    retry.click()
    await nextTick()
    expect(root.querySelector('[data-testid="stock-prep-shortage-inventory-notice"]')).toBeNull()
    await flush()
    expect(root.textContent).toContain('RETRIED')
    expect(root.textContent).not.toContain('库存已刷新')
    expect(h.apiFetch).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['uppercase result version', page({ resultVersion: 'A'.repeat(64) })],
    ['short result version', page({ resultVersion: 'a'.repeat(63) })],
    ['null result version', page({ resultVersion: null })],
    ['numeric quantity', page({ items: [item({ demand: 3.25 })] })],
    ['missing items', page({ items: null })],
    ['review with zero shortage', page({ reviewCount: 1, items: [item({ status: 'review', reason: 'missing_unit', shortage: '0' })] })],
    ['blank unit', page({ items: [item({ designUnit: ' ' })] })],
    ['short first page', page({ total: 51, items: [item()] })],
    ['missing project details', page({ items: [item({ projects: [] })] })],
    ['missing ready code', page({ items: [item({ componentCode: null })] })],
    ['wrong review count', page({ reviewCount: 1 })],
    ['too many matches', page({ codeMatch: { distinctCodes: 1, matchedCodes: 2, missingCodeRows: 0 } })],
    ['wrong coverage total', page({ codeMatch: { distinctCodes: 1, matchedCodes: 1, missingCodeRows: 1 } })],
    ['short list of unfinished projects', page({
      projectCount: 2, complete: false, incompleteProjectCount: 2,
      incompleteProjects: [{ projectNo: 'P1', reason: 'pull_required' }],
    })],
  ])('rejects a malformed success payload: %s', async (_name, payload) => {
    const { root } = await mounted(payload)
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')?.textContent).toContain('缺口数据读取失败，请重试')
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-summary"]')).toBeNull()
  })

  it('rejects a short later page instead of showing a partial page', async () => {
    h.apiFetch.mockResolvedValueOnce(ok(page({ total: 51, items: materialItems(50) })))
    const { root } = mount()
    await flush()
    h.apiFetch.mockResolvedValueOnce(ok(page({ page: 2, total: 51, items: [] })))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-shortage-next"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-shortage-error"]')?.textContent).toContain('缺口数据读取失败，请重试')
    expect(root.querySelector('[data-testid="stock-prep-shortage-table"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-shortage-summary"]')).toBeNull()
  })

  it('renders the page and warnings in English', async () => {
    h.locale = 'en'
    const { root } = await mounted(page({ warehouseInStock: false }))
    expect(root.querySelector('h2')?.textContent).toBe('Shortage')
    expect(root.textContent).toContain('Default warehouse')
    expect(root.textContent).toContain('Check the warehouse code.')
    expect(root.textContent).toContain('In-transit quantities are informational')
  })
})
