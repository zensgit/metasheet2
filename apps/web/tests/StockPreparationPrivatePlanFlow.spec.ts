import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App, type Component } from 'vue'
import StockPreparationRefreshQueueView from '../src/components/integration/stockPreparation/StockPreparationRefreshQueueView.vue'
import { planRecordCaption, type StockPrepChangePlanConfirmBody, type StockPrepChangePlanPage } from '../src/services/integration/stockPreparation/refreshChangePlan'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import type { StockPrepRefreshHoldPage } from '../src/services/integration/stockPreparation/refreshQueue'
import { createStockPrepPrivatePlan } from './fixtures/stockPrepPrivatePlan'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN'), isZh: ref(true) }) }))
vi.mock('../src/utils/api', async () => ({
  ...await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api'), apiFetch,
}))

let app: App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.replaceChildren()
  apiFetch.mockReset()
})

async function settle() {
  // Let Vue attach any newly revealed controls before scheduling the next click.
  // A click stamped in the same millisecond by the queue's capture handler can be ignored.
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

// Intercept only the transport. The production API client constructs requests,
// and the plugin plans the differences, issues receipts and checks the confirm.
async function mountPlan(options: Parameters<typeof createStockPrepPrivatePlan>[0] = {}, legacy = false) {
  const fixture = createStockPrepPrivatePlan(options)
  const { projectNo } = fixture.binding
  const tenantId = 'tenant-syn'
  const base = '/api/integration/stock-preparation/projects/' + projectNo
  const posts: StockPrepChangePlanConfirmBody[] = []
  const holdPages: StockPrepRefreshHoldPage[] = []
  const planPages: StockPrepChangePlanPage[] = []
  const keeps: { holdId: string; body: Parameters<typeof fixture.keepHold>[2] }[] = []
  const unexpected: string[] = []
  const cursors: number[] = []
  function ok(data: unknown, status = 200) {
    return new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } })
  }
  async function decision(reply: Promise<unknown>, status: number) {
    try {
      return ok(await reply, status)
    } catch (error) {
      if (!(error instanceof Error) || !('status' in error) || !('code' in error)) throw error
      if (!(error.status === 403 && error.code === 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
        && !(error.status === 409 && error.code === 'STOCK_PREP_REFRESH_DECISION_STALE')) throw error
      return new Response(JSON.stringify({ ok: false, error: { code: error.code } }), {
        status: error.status, headers: { 'Content-Type': 'application/json' },
      })
    }
  }
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    const { pathname, searchParams: query } = new URL(path, 'https://synthetic.invalid')
    if (init?.method === 'POST' && pathname.startsWith(base + '/refresh/holds/') && pathname.endsWith('/keep')) {
      const holdId = decodeURIComponent(pathname.slice((base + '/refresh/holds/').length, -'/keep'.length))
      const body = JSON.parse(String(init.body)) as Parameters<typeof fixture.keepHold>[2]
      keeps.push({ holdId, body })
      return decision(fixture.keepHold(projectNo, holdId, body), 200)
    }
    if (init?.method === 'POST' && pathname === base + '/refresh/change-plans/confirm') {
      const body = JSON.parse(String(init.body)) as StockPrepChangePlanConfirmBody & { tenantId: string }
      posts.push(body)
      return decision(fixture.confirmChangePlan(projectNo, body), 201)
    }
    if ((init?.method ?? 'GET') === 'GET' && query.get('tenantId') === tenantId && !query.has('workspaceId')) {
      const receipt = query.get('receipt')
      if (pathname === base + '/refresh/holds') {
        const page = await fixture.listHolds(projectNo, { receipt, cursor: query.get('cursor') })
        holdPages.push(page)
        return ok(page)
      }
      if (pathname === base + '/refresh/change-plans/current') {
        const recordCursor = Number(query.get('recordCursor') ?? 0)
        cursors.push(recordCursor)
        const page = await fixture.readChangePlan(projectNo, { receipt, recordCursor })
        if (legacy) {
          for (const record of page.proposal.records) delete record.dispositionCheck
        }
        planPages.push(page)
        return ok(page)
      }
      if (pathname === base + '/target/material-change-rules' && init?.cache === 'no-store') {
        return ok({ ...fixture.binding, may: { set: false }, rules: { active: defaultPlan('std'), saved: [] } })
      }
    }
    unexpected.push(pathname)
    throw new Error('Unexpected request in a local-only test')
  })
  const root = document.body.appendChild(document.createElement('div'))
  async function reopen() {
    app?.unmount()
    app = createApp(StockPreparationRefreshQueueView as Component, {
      scope: { tenantId, workspaceId: 'never-forward-this' }, projectNo,
    })
    app.mount(root)
    await settle()
  }
  await reopen()

  function find<T extends HTMLElement = HTMLButtonElement>(id: string) {
    const element = root.querySelector<T>('[data-testid="stock-prep-' + id + '"]')
    expect(element, id).not.toBeNull()
    return element!
  }
  async function press(label: string) {
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
    expect(button, label).toBeTruthy()
    button!.click()
    await settle()
  }
  function levels() {
    return [...root.querySelectorAll<HTMLElement>('[data-testid="stock-prep-material-suggestion"] [data-level]')]
      .map(element => element.dataset.level)
  }
  const prefix = 'refresh-change-plan'
  const ack = () => find(prefix + '-ack').querySelector<HTMLInputElement>('input')!
  async function ready() {
    const typed = find<HTMLInputElement>(prefix + '-typed-project-no')
    typed.value = projectNo
    typed.dispatchEvent(new Event('input'))
    ack().click()
    await settle()
  }
  return { fixture, root, posts, holdPages, planPages, keeps, unexpected, cursors, find, press, levels, ack, ready, reopen }
}

describe('private stock preparation proposal through the planner, API and Vue queue', () => {
  it('shortens only canonical, project-bound keys and keeps the source inspectable on demand', async () => {
    const row = { projectNo: 'P', componentSourceId: 'S', parentSourceId: 'B', path: ['A', 'B', 'S'] }
    expect(planRecordCaption(JSON.stringify(row), 'P')).toEqual({ part: 'S', parents: ['A', 'B'] })
    for (const invalid of [
      { ...row, projectNo: 'another' }, { ...row, parentSourceId: 'mismatch' },
      { ...row, path: ['B', 'other'] }, { ...row, path: [null, 'B', 'S'] },
      { ...row, relationshipConfigs: ['occurrence'] }, { ...row, legacy: 'opaque' },
    ]) expect(planRecordCaption(JSON.stringify(invalid), 'P')).toBeNull()
    for (const key of ['part', '[]', '{', null, 42]) expect(planRecordCaption(key, 'P')).toBeNull()
    const { root, ready, press } = await mountPlan()
    const first = root.querySelector('.record-title')!
    expect(first.querySelector('strong')?.textContent).toBe('syn-part-1')
    const details = first.querySelector('details')!
    expect(details.open).toBe(false)
    details.querySelector('summary')!.click()
    expect(details.open).toBe(true)
    expect(JSON.parse(details.querySelector('code')!.textContent!)).toMatchObject({ componentSourceId: 'syn-part-1' })
    await ready()
    await press('确认变更计划')
    expect(root.querySelector('[data-testid="stock-prep-refresh-change-plan-confirmed-records"] td strong')?.textContent).toBe('syn-part-1')
  })

  it('keeps all records available for manual review on an older reader without binding evidence', async () => {
    const { root, levels, posts, unexpected, press } = await mountPlan({}, true)
    expect(levels()).toEqual(Array(6).fill('must'))
    expect(root.textContent).toContain('请核对原行和人工填写情况')
    expect(root.textContent).toContain('总量差 +3')
    expect(root.querySelector('[data-testid="stock-prep-quantity-trial-toggle"]')).toBeNull()
    await press('更多')
    await press('售后备件')
    await press('应用到本项目预览')
    expect(levels()).toEqual(Array(6).fill('must'))
    expect(posts).toHaveLength(0)
    expect(unexpected).toEqual([])
  })

  it('groups seven changes into six records, trials locally, and sends only the original whole plan for confirmation', async () => {
    const { fixture, root, posts, unexpected, find, press, levels, ready } = await mountPlan()
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-row"]')).toHaveLength(7)
    expect(levels()).toEqual(['warn', 'warn', 'must', 'must', 'must', 'must'])
    expect(root.textContent).not.toContain('SYN-PRIVATE-STATUS')
    expect(root.textContent).toContain('总量差 +3')
    expect(root.textContent).toContain('总量差 -1')
    expect(root.textContent).not.toContain('售后备件')
    await press('更多')
    await press('售后备件')
    expect(levels().slice(0, 2)).toEqual(['warn', 'warn'])
    await press('应用到本项目预览')
    expect(levels()).toEqual(['log', 'log', 'must', 'must', 'must', 'must'])
    expect(root.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    find('quantity-trial-toggle').click()
    await settle()
    const trial = find('quantity-trial')
    expect(trial.querySelector<HTMLInputElement>('[aria-label="记录 1 型号"]')?.value).toBe('M6')
    expect(trial.querySelector<HTMLInputElement>('[aria-label="本次型号"]')?.value).toBe('M8')
    trial.querySelector<HTMLInputElement>('[aria-label="本次为独立追加"]')!.click()
    await settle()
    expect(posts).toHaveLength(0)
    expect(fixture.confirmations).toHaveLength(0)
    await ready()
    await press('确认变更计划')
    expect(posts).toHaveLength(1)
    expect(Object.keys(posts[0]).sort()).toEqual([
      'confirmProjectNo', 'holdIds', 'holdSetFingerprint', 'planFingerprint', 'readReceipt', 'sourceContentDigest', 'tenantId',
    ])
    expect(fixture.confirmations).toHaveLength(1)
    expect(fixture.confirmations[0].holds).toHaveLength(6)
    expect(posts[0].holdIds).toEqual(fixture.confirmations[0].holds.map(hold => hold.id).sort())
    expect(JSON.stringify([posts, fixture.audits])).not.toMatch(/SYN-PRIVATE-STATUS|旧导柱|new-pack|售后备件|dispositionCheck|humanColumnsPresent|componentSpec/)
    expect(find('refresh-change-plan-confirmed').textContent).toContain('待执行')
    expect(find('refresh-change-plan-confirmed').textContent).toContain('原计划确认未记录')
    expect(root.querySelector('[data-testid="stock-prep-refresh-change-plan-confirm"]')).toBeNull()
    expect(unexpected).toEqual([])
  })

  it.each([1, 2])('preserves only the earlier deferred item when the next keep fails check %i', async deniedCheck => {
    let checks = 0
    const { root, fixture, posts, keeps, holdPages, find, press, unexpected } = await mountPlan({
      recheckKeep: async () => ++checks !== 2 + deniedCheck,
    })
    const keepButtons = () => [...root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-keep"]')]
    const keptIds = () => fixture.audits.filter(entry => entry.mode === 'continuation_hold_kept').map(entry => entry.subjectId)
    const { page: { holds }, readReceipt } = holdPages[0]
    find('refresh-hold-details').click()
    await settle()
    keepButtons()[2].click()
    await settle()
    expect(keptIds()).toEqual([holds[2].id])
    keepButtons()[4].click()
    await settle()
    expect(checks).toBe(2 + deniedCheck)
    expect(keptIds()).toEqual([holds[2].id])
    expect(keepButtons()).toHaveLength(0)
    expect(root.textContent).not.toContain('总量差 +3')
    expect(find('refresh-notice').textContent).toContain('本次未登记暂缓')
    expect(holdPages).toHaveLength(1)
    await press('重新读取')
    expect(holdPages[1].readReceipt?.id).not.toBe(readReceipt?.id)
    expect(holdPages[1].page.holds.filter(item => item.previouslyKept).map(item => item.id)).toEqual([holds[2].id])
    expect(find('refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    expect(keepButtons()[2].disabled).toBe(true)
    expect(keepButtons()[4].disabled).toBe(false)
    keepButtons()[4].click()
    await settle()
    expect(keptIds()).toEqual([holds[2].id, holds[4].id])
    expect(keeps.map(item => item.holdId)).toEqual([holds[2].id, holds[4].id, holds[4].id])
    expect(find('refresh-deferred-toggle').textContent).toContain('已加载 2 项')
    expect(fixture.confirmations).toHaveLength(0)
    expect(posts).toHaveLength(0)
    expect(unexpected).toEqual([])
  })

  it('withdraws the old receipt when the project registration changes during confirmation', async () => {
    let beforeLock: (() => void) | undefined
    const { root, fixture, posts, find, press, ready, unexpected } = await mountPlan({
      recheckConfirmation: async () => {
        beforeLock?.()
        return true
      },
    })
    const original = fixture.binding.targetId
    beforeLock = () => { fixture.binding.targetId = 'replacement-syn' }
    await ready()
    await press('确认变更计划')
    expect(find('refresh-error').textContent).toContain('已隐藏旧明细')
    expect(root.textContent).not.toContain('总量差 +3')
    expect(fixture.confirmations).toHaveLength(0)
    expect(fixture.audits.some(entry => entry.detail.operation === 'change_plan_confirmed')).toBe(false)
    beforeLock = undefined
    fixture.binding.targetId = original
    find('refresh-holds').click()
    await settle()
    expect(posts).toHaveLength(1)
    expect(find<HTMLInputElement>('refresh-change-plan-typed-project-no').value).toBe('')
    expect(find('refresh-change-plan-confirm').disabled).toBe(true)
    await ready()
    await press('确认变更计划')
    expect(posts[1].readReceipt).not.toBe(posts[0].readReceipt)
    expect(fixture.confirmations).toHaveLength(1)
    expect(unexpected).toEqual([])
  })

  it.each([1, 2])('withdraws all six records when the plugin refuses confirmation at access check %i', async deniedCheck => {
    let checks = 0
    const { root, fixture, posts, holdPages, find, press, ready, unexpected } = await mountPlan({
      recheckConfirmation: async () => ++checks !== deniedCheck,
    })
    const confirmedAudits = () => fixture.audits.filter(entry => entry.detail.operation === 'change_plan_confirmed')
    const deferredId = holdPages[0].page.holds[2].id
    find('refresh-hold-details').click()
    await settle()
    root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-keep"]')[2].click()
    await settle()
    expect(find('refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    expect(root.textContent).toContain('总量差 +3')
    await ready()
    await press('确认变更计划')
    expect(checks).toBe(deniedCheck)
    expect(fixture.confirmations).toHaveLength(0)
    expect(confirmedAudits()).toHaveLength(0)
    expect(find('refresh-error').textContent).toContain('OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
    expect(root.textContent).not.toContain('总量差 +3')
    expect(root.querySelector('[data-testid="stock-prep-refresh-change-plan-section"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-toggle"]')).toBeNull()
    expect(posts).toHaveLength(1)

    find('refresh-holds').click()
    await settle()
    expect(holdPages.at(-1)?.page.holds.filter(item => item.previouslyKept).map(item => item.id)).toEqual([deferredId])
    expect(find('refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    expect(find<HTMLInputElement>('refresh-change-plan-typed-project-no').value).toBe('')
    expect(find('refresh-change-plan-confirm').disabled).toBe(true)
    await ready()
    await press('确认变更计划')
    expect(posts).toHaveLength(2)
    expect(posts[1].readReceipt).not.toBe(posts[0].readReceipt)
    expect(checks).toBe(deniedCheck + 2)
    expect(fixture.confirmations).toHaveLength(1)
    expect(confirmedAudits()).toHaveLength(1)
    expect(find('refresh-change-plan-confirmed').textContent).toContain('待执行')
    expect(unexpected).toEqual([])
  })

  describe('several changes on one real planner record', () => {
    const before = {
      componentName: 'SYN-NAME-BEFORE', componentSpec: 'M6', material: 'SYN-MAT-BEFORE',
      sourceVersion: 'SYN-REV-BEFORE', rawQuantity: 2, totalQuantity: 2,
    }
    const after = {
      componentName: 'SYN-NAME-AFTER', componentSpec: 'M8', material: 'SYN-MAT-AFTER',
      sourceVersion: 'SYN-REV-AFTER', rawQuantity: 5, totalQuantity: 5,
    }
    const pairs = Object.fromEntries(Object.entries(before).map(([id, value]) => [
      id, { before: value, after: after[id as keyof typeof after] },
    ]))
    function fieldLevels(table: HTMLElement) {
      return [...table.querySelectorAll<HTMLElement>('[data-testid="stock-prep-field-level"]')]
        .map(element => element.dataset.level)
    }

    it('folds only the verified name and version and confirms the original six-field plan', async () => {
      const { planPages, fixture, levels, ack, find, ready, press, posts, unexpected } = await mountPlan({ changes: [[before, after]] })
      const { proposal } = planPages[0]
      expect(proposal.records).toHaveLength(1)
      expect(proposal.records[0]).toMatchObject({ dispositionCheck: 'verified' })
      expect(proposal.records[0].fields).toEqual(pairs)
      const table = find<HTMLTableElement>('refresh-change-plan-records')
      expect(levels()).toEqual(['must'])
      expect(fieldLevels(table)).toEqual(Array(4).fill('must'))
      expect(table.textContent).not.toMatch(/SYN-NAME-|SYN-REV-/)
      expect(table.textContent).toContain(after.material)
      expect(table.textContent).toContain(after.componentSpec)
      expect(table.querySelector('[data-testid="stock-prep-quantity-trial-toggle"]')).toBeNull()
      expect(find('quantity-trial-manual').closest('tr')).toBe(table.tBodies[0].rows[0])
      expect(find('quantity-trial-manual').textContent).toContain('请人工核对')
      expect(ack().disabled).toBe(true)
      find('fields-toggle').click()
      await settle()
      expect(fieldLevels(table)).toEqual(['must', 'must', 'must', 'must', 'warn', 'warn'])
      expect(table.textContent).toContain(after.componentName)
      expect(table.textContent).toContain(after.sourceVersion)
      expect(table.querySelector('[data-testid="stock-prep-quantity-trial-toggle"]')).toBeNull()
      expect(ack().disabled).toBe(false)
      await ready()
      await press('确认变更计划')
      expect(posts).toHaveLength(1)
      expect(posts[0]).toMatchObject({ holdIds: proposal.holdIds, planFingerprint: proposal.planFingerprint })
      expect(fixture.confirmations).toHaveLength(1)
      expect(JSON.stringify([posts, fixture.audits])).not.toMatch(/SYN-(NAME|REV|MAT)-|componentSpec|dispositionCheck/)
      expect(unexpected).toEqual([])
    })

    it('keeps the rollup and specification trial separate from a simultaneous part-number substitution', async () => {
      const first = { componentSpec: 'M6', rawQuantity: 2, totalQuantity: 4 }
      const next = { componentSpec: 'M8', rawQuantity: 3, totalQuantity: 6 }
      const { root, planPages, levels, find, posts, unexpected } = await mountPlan({ changes: [
        [{ ...first, componentCode: 'OLD' }, { ...next, componentCode: 'NEW' }],
        [first, next],
      ] })
      expect(planPages[0].proposal.records.map(record => record.dispositionCheck)).toEqual(['verified', 'verified'])
      expect(levels()).toEqual(['must', 'must'])
      expect(find('quantity-trial-manual').closest('tr')?.textContent).toContain('syn-part-1')
      expect(root.querySelectorAll('[data-testid="stock-prep-quantity-trial-toggle"]')).toHaveLength(1)
      find('quantity-trial-toggle').click()
      await settle()
      const trial = find('quantity-trial')
      expect(trial.textContent).toContain('syn-part-2')
      expect(trial.textContent).toContain('4 → 6')
      expect(trial.textContent).toContain('M6 → M8')
      expect(posts).toHaveLength(0)
      expect(unexpected).toEqual([])
    })

    it.each(['human', 'shadowed human', 'extension'] as const)(
      'keeps every field visible for manual review and disables trials with a %s column',
      async kind => {
        const humanValue = 'SYN-PRIVATE-NOTES'
        const previous: Record<string, string | number> = kind === 'extension'
          ? { ...before, ext_nameAndSpec: 'SYN-EXT-BEFORE' }
          : { ...before, notes: humanValue }
        const { planPages, holdPages, fixture, root, levels, find, posts, unexpected } = await mountPlan({
          changes: [[previous, after]],
          // The physical notes column is populated. A stale unbound key in the same record is blank.
          ...(kind === 'shadowed human' ? { physicalCellsByRecord: { rec_syn_1: { notes: '' } } } : {}),
        })
        const records = planPages[0].proposal.records
        expect(records).toHaveLength(1)
        expect(records[0].dispositionCheck).toBe('manual')
        const expected = kind === 'extension'
          ? { ...pairs, ext_nameAndSpec: { before: 'SYN-EXT-BEFORE', after: after.componentName } }
          : pairs
        expect(records[0].fields).toEqual(expected)
        const table = find('refresh-change-plan-records')
        expect(fieldLevels(table)).toEqual(Array(Object.keys(expected).length).fill('manual'))
        expect(levels()).toEqual(['must'])
        expect(table.textContent).toContain(after.componentName)
        expect(table.textContent).toContain(after.sourceVersion)
        expect(table.textContent).toContain('总量差 +3')
        if (kind === 'extension') expect(table.textContent).toContain('SYN-EXT-BEFORE')
        for (const id of ['fields-toggle', 'fields-record', 'quantity-trial-toggle', 'quantity-trial-manual']) {
          expect(root.querySelector('[data-testid="stock-prep-' + id + '"]')).toBeNull()
        }
        expect(root.innerHTML).not.toContain(humanValue)
        expect(JSON.stringify([planPages, holdPages, fixture.audits])).not.toContain(humanValue)
        expect(JSON.stringify(fixture.audits)).not.toMatch(/SYN-(NAME|REV|MAT|EXT)-|ext_nameAndSpec|dispositionCheck/)
        expect(posts).toHaveLength(0)
        expect(unexpected).toEqual([])
      },
    )
  })

  it('recovers exactly the audited hold after rereading and reopening, then confirms the whole plan once', async () => {
    const { fixture, root, posts, keeps, holdPages, unexpected, find, ready, press, reopen } = await mountPlan()
    const { projectNo } = fixture.binding
    const original = holdPages[0]
    const hold = original.page.holds[2]
    const body = { tenantId: 'tenant-syn', confirmProjectNo: projectNo, holdFingerprint: hold.fingerprint }
    const keepButtons = () => [...root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-keep"]')]
    const keptAudits = () => fixture.audits.filter(entry => entry.mode === 'continuation_hold_kept')
    await expect(fixture.keepHold(projectNo, hold.id, { ...body, holdFingerprint: 'stale' }))
      .rejects.toMatchObject({ status: 409, details: { reason: 'hold_fingerprint' } })
    expect(keptAudits()).toHaveLength(0)
    find('refresh-hold-details').click()
    await settle()
    expect(find('refresh-hold-details').getAttribute('aria-expanded')).toBe('true')
    expect(find('refresh-receipt-note').textContent).toContain('页面已送达')
    keepButtons()[2].click()
    await settle()
    expect(keeps).toEqual([{ holdId: hold.id, body }])
    expect(keptAudits().map(entry => entry.subjectId)).toEqual([hold.id])
    expect(posts).toHaveLength(0)
    await press('重新读取')
    expect(holdPages[1].readReceipt).toEqual(original.readReceipt)
    await reopen()
    expect(holdPages[2].readReceipt?.id).not.toBe(original.readReceipt?.id)
    for (const page of holdPages.slice(1)) {
      expect(page.holdSetFingerprint).toBe(original.holdSetFingerprint)
      expect(page.page.holds).toEqual(original.page.holds.map(item => ({ ...item, previouslyKept: item.id === hold.id })))
    }
    expect(keepButtons().map(button => button.disabled)).toEqual([false, false, true, false, false, false])
    expect(find('refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    find('refresh-deferred-toggle').click()
    await settle()
    find('refresh-deferred-jump').click()
    await settle()
    expect(find('refresh-hold-details').getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')[2])
    await ready()
    await press('确认变更计划')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      holdIds: original.page.holds.map(item => item.id).sort(),
      holdSetFingerprint: original.holdSetFingerprint, readReceipt: holdPages[2].readReceipt?.id,
    })
    expect(fixture.confirmations).toHaveLength(1)
    expect(holdPages.at(-1)?.page.holds).toEqual([])
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')).toBeNull()
    expect(find('refresh-change-plan-confirmed').textContent).toContain('待执行')
    await expect(fixture.keepHold(projectNo, hold.id, body))
      .rejects.toMatchObject({ status: 409, details: { reason: 'hold_not_open' } })
    expect(keptAudits()).toHaveLength(1)
    expect(JSON.stringify([keeps, posts, fixture.audits])).not.toMatch(/SYN-PRIVATE-STATUS|M6|M8|componentSpec|旧导柱/)
    expect(unexpected).toEqual([])
  })

  it('defers the original two-field record from a filtered plan and requires review of all six records', async () => {
    const { fixture, root, posts, keeps, holdPages, unexpected, find, ready, press, ack } = await mountPlan()
    const inline = () => [...root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-defer-record"]')]
    const original = holdPages[0]
    const target = original.page.holds.find(hold => hold.contentChanges[0].recordId === 'rec_syn_3')!
    expect(inline()).toHaveLength(6)
    expect(find('refresh-hold-details').getAttribute('aria-expanded')).toBe('false')
    expect(find('refresh-hold').closest('ol')?.style.display).toBe('none')
    expect(find('refresh-change-plan-section').querySelector('h3')?.textContent).toContain('本批变更确认')
    expect(find('refresh-change-plan-section').querySelector('.sp-plan__caption')?.textContent).toContain('本批 6 行')
    expect(root.querySelector('[data-testid="stock-prep-refresh-receipt-note"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-change-plan-receipt"]')).toBeNull()
    const scope = find('refresh-change-plan-scope')
    expect(scope.textContent).toContain('不代表采购或仓库已经处理')
    expect(scope.previousElementSibling?.className).toBe('sp-plan__pager')
    expect(scope.nextElementSibling).toBe(find('refresh-change-plan-ack'))
    await ready()
    find('material-filter-must').click()
    await settle()
    expect(inline()).toHaveLength(4)
    expect(ack().disabled).toBe(true)
    expect(inline()[0].closest('tr')?.querySelector('.record-title strong')?.textContent).toBe('syn-part-3')
    inline()[0].click()
    await settle()
    expect(keeps).toEqual([{
      holdId: target.id,
      body: { tenantId: 'tenant-syn', confirmProjectNo: fixture.binding.projectNo, holdFingerprint: target.fingerprint },
    }])
    expect(posts).toHaveLength(0)
    // A change to the deferred set returns the reviewer to the entire proposal.
    expect(inline()).toHaveLength(6)
    expect(find('refresh-deferred-plan-note').textContent).toContain('1 项已暂缓')
    expect(ack().checked).toBe(false)
    expect(find('refresh-change-plan-confirm').disabled).toBe(true)
    await press('重新读取')
    expect(holdPages[1].page.holds.filter(hold => hold.previouslyKept).map(hold => hold.id)).toEqual([target.id])
    expect(inline().map(button => button.disabled)).toEqual([false, false, true, false, false, false])
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-row"]')).toHaveLength(7)
    await ready()
    await press('确认变更计划')
    expect(posts).toHaveLength(1)
    expect(posts[0].holdIds).toEqual(original.page.holds.map(hold => hold.id).sort())
    expect(fixture.confirmations).toHaveLength(1)
    expect(unexpected).toEqual([])
  })

  it('requires both receipt coverage and plan pages, including a new human entry on a reread', async () => {
    const { fixture, root, posts, unexpected, cursors, find, levels, ack, ready, press } = await mountPlan({ holdLimit: 3, recordLimit: 3 })
    const inline = () => root.querySelector('[data-testid="stock-prep-refresh-defer-record"]')
    const reason = () => find('refresh-change-plan-confirm-why').dataset.gap
    expect(reason()).toBe('pages_unread')
    expect(find('refresh-receipt-note').textContent).toContain('页面已送达')
    expect(find('refresh-change-plan-receipt').textContent).toContain('更多待确认项')
    expect(inline()).toBeNull()
    expect(ack().disabled).toBe(true)
    find('refresh-change-plan-more-holds').click()
    await settle()
    expect(reason()).toBe('plan_unread')
    expect(inline()).toBeNull()
    expect(cursors).toEqual([0])
    find('refresh-change-plan-next').click()
    await settle()
    expect(levels()).toEqual(['must', 'must', 'must'])
    expect(inline()).toBeNull()
    await ready()
    expect(find('refresh-change-plan-confirm').disabled).toBe(false)
    fixture.fillStatus('rec_syn_1')
    find('refresh-change-plan-prev').click()
    await settle()
    expect(cursors).toEqual([0, 1, 0])
    expect(levels()).toEqual(['must', 'warn', 'must'])
    expect(ack().checked).toBe(false)
    expect(find('refresh-change-plan-confirm').disabled).toBe(true)
    expect(posts).toHaveLength(0)
    await ready()
    await press('确认变更计划')
    expect(fixture.confirmations).toHaveLength(1)
    expect(fixture.confirmations[0].holds).toHaveLength(6)
    expect(unexpected).toEqual([])
  })
})
