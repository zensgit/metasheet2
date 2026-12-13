import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, shallowRef } from 'vue'
import MetaBusinessAssistant from '../src/multitable/components/MetaBusinessAssistant.vue'
import MetaBusinessAssistantFollowUp from '../src/multitable/components/MetaBusinessAssistantFollowUp.vue'
import type { FollowUpItem } from '../src/multitable/api/businessAssistantFollowUp'
import { businessTodayKey } from '../src/multitable/utils/business-timezone'
import { followUpFilterLabels, resolveFollowUpQuestion } from '../src/multitable/utils/follow-up-conversation'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({ apiFetch }))

const enabled = { enabled: true, canManage: true, mode: 'inherit' } as const
const question = '[data-testid="assistant-question"]'
const panel = '[data-testid="business-assistant"]'
const toggle = '[data-action="open-business-assistant"]'
const count = '[data-testid="assistant-count-result"]'
const cleanup: Array<() => void> = []

function mountAssistant(followUpView = false) {
  const client = {
    businessAssistantCapabilities: vi.fn().mockResolvedValue(enabled),
    explainAssistantAiFields: vi.fn(),
    assistantSummarySources: vi.fn(),
    createAssistantSummaryField: vi.fn(),
    interpretBusinessAssistant: vi.fn().mockResolvedValue({ intent: 'clarify', available: false }),
    countAssistantView: vi.fn().mockResolvedValue({ count: 31 }),
    suggestAssistantTableStructure: vi.fn(),
    setBusinessAssistantPolicy: vi.fn(),
  }
  const props = reactive({
    client, isZh: false, baseId: 'base-a', baseName: 'Demo', sheetId: 'sheet-a', sheetName: 'Kit', viewId: 'view-a',
    viewName: 'Items', canReadSheet: true, canReadView: !followUpView, followUpView, canCreateSheet: true, canManageFields: true, unsavedFilters: false,
    search: 'head', viewerFilter: '{"conditions":[]}', openTable: vi.fn().mockResolvedValue(undefined),
    refreshSummaryFields: vi.fn().mockResolvedValue(true),
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const table = shallowRef<InstanceType<typeof MetaBusinessAssistantFollowUp> | null>(null)
  const app = createApp({ render: () => [
    h(MetaBusinessAssistant, { ...props, followUpPanel: table.value }),
    props.followUpView ? h(MetaBusinessAssistantFollowUp, {
      ref: table, sheetId: props.sheetId, viewId: props.viewId, isZh: props.isZh,
      openSource: vi.fn(), download: vi.fn(),
    }) : null,
  ] })
  app.mount(container)
  cleanup.push(() => {
    app.unmount()
    container.remove()
  })
  return { container, props, client }
}

async function flush() {
  for (let i = 0; i < 36; i++) await Promise.resolve()
  await nextTick()
}

async function click(container: HTMLElement, selector: string) {
  const button = container.querySelector<HTMLButtonElement>(selector)
  expect(button, selector).toBeTruthy()
  button!.click()
  await flush()
}

function enterText(container: HTMLElement, selector: string, text: string) {
  const input = container.querySelector<HTMLInputElement>(selector)!
  expect(input, selector).toBeTruthy()
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function ask(container: HTMLElement, text: string) {
  enterText(container, question, text)
  await nextTick()
  await click(container, '.assistant__question button[type="submit"]')
}

function reply(data: object) {
  return new Response(JSON.stringify({ ok: true, data }), { status: 201 })
}

beforeEach(() => {
  apiFetch.mockReset()
  localStorage.setItem('auth_token', 'demo-session-a')
})

afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose())
  localStorage.clear()
})

describe('Qian in the controlled follow-up view', () => {
  const answer = '[data-testid="assistant-follow-up-result"]'
  const scope = '[data-testid="assistant-follow-up-context"]'
  const late: FollowUpItem = {
    id: 'private-id', version: 1, label: 'Part A', status: '跟进中', dueDate: '2001-01-01',
    owner: 'Buyer A', note: 'Confidential note', editableFields: ['note'],
  }
  const waiting: FollowUpItem = { ...late, id: 'item-b', label: 'Part B', owner: 'Buyer B', dueDate: null }
  const list = (items: FollowUpItem[], viewId = 'view-a') => reply({ items, canExport: false, viewId })
  async function start(zh = true) {
    apiFetch.mockResolvedValueOnce(list([late, waiting]))
    const state = mountAssistant(true)
    state.props.isZh = zh
    await flush()
    await click(state.container, toggle)
    return state
  }

  it('uses only the table projection on each turn and narrows from list to count and owners', async () => {
    const { container, client } = await start()
    apiFetch.mockResolvedValueOnce(list([late, waiting]))
      .mockResolvedValueOnce(list([{ ...late, status: '已完成' }, waiting]))
      .mockResolvedValueOnce(list([{ ...late, owner: 'Buyer C' }, waiting]))
      .mockResolvedValueOnce(list([waiting]))
    await ask(container, '其中哪些已经逾期？')
    const result = () => container.querySelector(answer)?.textContent
    expect(result()).toContain('已逾期 · 1 项')
    expect(result()).toContain('Part A')
    expect(result()).not.toContain('Part B')
    expect(result()).not.toContain('Buyer A')
    expect(container.querySelector('tbody')?.textContent).not.toContain('Part B')
    await ask(container, '还有几条')
    expect(result()).toContain('已逾期 · 0 项')
    expect(result()).not.toContain('Part A')
    await ask(container, '谁负责')
    expect(result()).toContain('Buyer C')
    expect(result()).not.toContain('Buyer A')
    expect(result()).not.toContain('Confidential note')
    expect(result()).not.toContain('private-id')
    await click(container, `${scope} button`)
    expect(result()).toContain('全部 · 1 项')
    expect(result()).toContain('Part B')
    expect(apiFetch).toHaveBeenCalledTimes(5)
    for (const [url, init] of apiFetch.mock.calls) {
      expect(url).toBe('/api/multitable/sheets/sheet-a/business-assistant/follow-up?viewId=view-a')
      expect(init.cache).toBe('no-store')
      expect(init.body).toBeUndefined()
    }
    expect(client.countAssistantView).not.toHaveBeenCalled()
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
  })

  it('keeps the table filter when closed, and reflects manual filter changes without reusing past answers', async () => {
    const { container } = await start(false)
    apiFetch.mockImplementation(() => Promise.resolve(list([late, waiting])))
    await ask(container, 'Which of these are overdue?')
    expect(container.querySelector(answer)?.textContent).toContain('Overdue · 1 item')
    await click(container, '[data-testid="assistant-close"]')
    expect(container.querySelector('[data-testid="follow-up-filter-overdue"]')?.getAttribute('aria-pressed')).toBe('true')
    await click(container, toggle)
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(scope)?.textContent).toContain('Overdue')
    await ask(container, 'How many are left?')
    expect(container.querySelector(answer)?.getAttribute('data-format')).toBe('count')
    await click(container, '[data-testid="follow-up-filter-undated"]')
    expect(container.querySelector(answer)).toBeNull()
    await ask(container, 'List them')
    expect(container.querySelector(answer)?.textContent).toContain('Part B')
    expect(container.querySelector(answer)?.textContent).not.toContain('Part A')
    await ask(container, 'Of these, which are overdue?')
    expect(container.querySelector(panel)?.textContent).toContain('do not overlap')
    expect(container.querySelector(scope)?.textContent).toContain('No due date')
    await click(container, `${scope} button`)
    expect(container.querySelector(answer)?.textContent).toContain('All · 2 items')
  })

  it('combines a single filter and answer format while preserving explicit relative scopes', async () => {
    const today = { ...waiting, dueDate: businessTodayKey() }
    const { container, client } = await start()
    apiFetch.mockImplementation(async () => list([late, today]))
    const result = () => container.querySelector(answer)
    await ask(container, '这些里面逾期的有几条？')
    expect(result()?.getAttribute('data-format')).toBe('count')
    expect(result()?.textContent).toContain('已逾期 · 1 项')
    expect(result()?.querySelector('li')).toBeNull()
    expect(container.querySelector('tbody')?.textContent).toContain('Part A')
    expect(container.querySelector('tbody')?.textContent).not.toContain('Part B')
    await ask(container, '其中今天到期的谁在跟？')
    expect(result()).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('没有交集')
    expect(container.querySelector(scope)?.textContent).toContain('已逾期')
    expect(apiFetch).toHaveBeenCalledTimes(2)
    await ask(container, '今天到期的谁在跟？')
    expect(result()?.getAttribute('data-format')).toBe('owners')
    expect(result()?.textContent).toContain('今日到期 · 1 项')
    expect(result()?.textContent).toContain('Buyer B')
    expect(result()?.textContent).not.toContain('Buyer A')
    await ask(container, '还剩多少？')
    expect(result()?.textContent).toContain('今日到期 · 1 项')
    expect(result()?.getAttribute('data-format')).toBe('count')
    await ask(container, 'Who owns these open items?')
    expect(result()?.getAttribute('data-format')).toBe('owners')
    expect(result()?.textContent).toContain('今日到期 · 1 项')
    expect(apiFetch).toHaveBeenCalledTimes(5)
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).not.toHaveBeenCalled()
  })

  it('rechecks access to dates, owners and rows for combined questions', async () => {
    const { container, client } = await start(false)
    apiFetch.mockResolvedValueOnce(list([late]))
      .mockResolvedValueOnce(list([{ ...late, owner: undefined }]))
      .mockResolvedValueOnce(list([{ ...late, dueDate: undefined }]))
      .mockResolvedValueOnce(list([{ ...late, status: undefined }]))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
    await ask(container, 'Who owns the overdue items?')
    expect(container.querySelector(answer)?.textContent).toContain('Buyer A')
    await ask(container, 'Who owns overdue items?')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Owner information is not available')
    await ask(container, 'How many of these are overdue?')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('requires readable status or due date')
    await ask(container, 'Who owns open items?')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('requires readable status or due date')
    await ask(container, 'How many are open?')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Could not verify')
    expect(container.querySelector('tbody')).toBeNull()
    expect(client.countAssistantView).not.toHaveBeenCalled()
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
  })

  it('does not turn hidden dates or owners into missing data and never reads ordinary rows', async () => {
    const { container, client } = await start()
    apiFetch.mockResolvedValueOnce(list([late]))
      .mockResolvedValueOnce(list([{ ...late, owner: undefined }]))
      .mockResolvedValueOnce(list([{ ...late, dueDate: undefined }]))
      .mockResolvedValueOnce(list([late, waiting]))
      .mockResolvedValueOnce(list([]))
    await ask(container, '已逾期')
    await ask(container, '谁负责')
    expect(container.querySelector(panel)?.textContent).toContain('没有可读取的负责人信息')
    expect(container.querySelector(answer)).toBeNull()
    await ask(container, '还有几条')
    expect(container.querySelector(panel)?.textContent).toContain('无法按此条件判断')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector('tbody')).toBeNull()
    expect(container.querySelector(scope)?.textContent).toContain('已逾期')
    await ask(container, '还有几条')
    expect(container.querySelector(answer)?.textContent).toContain('已逾期 · 1 项')
    await ask(container, '当前视图有多少条记录？')
    expect(container.querySelector(panel)?.textContent).toContain('没有可访问的跟进事项')
    expect(client.countAssistantView).not.toHaveBeenCalled()
  })

  it('limits the preview to five visible rows, drops it on refusal and retains the active filter for retry', async () => {
    const { container } = await start()
    const matches = Array.from({ length: 6 }, (_, i) => ({ ...late, id: `row-${i}`, label: `Part ${i}` }))
    apiFetch.mockResolvedValueOnce(list(matches))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(list([waiting, ...matches]))
    await ask(container, '已逾期')
    expect(container.querySelectorAll(`${answer} li`)).toHaveLength(5)
    expect(container.querySelector(answer)?.textContent).toContain('已逾期 · 6 项')
    expect(container.querySelector(answer)?.textContent).not.toContain('Part 5')
    await ask(container, '谁负责')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.textContent).not.toContain('Part 0')
    expect(container.querySelector(panel)?.textContent).toContain('无法重新核对')
    await ask(container, '还有几条')
    expect(container.querySelector(answer)?.textContent).toContain('已逾期 · 6 项')
    expect(container.querySelector('tbody')?.textContent).not.toContain('Part B')
  })

  it('rejects unrelated or write-like follow-ups locally and never discards an unsaved note', async () => {
    const { container, client } = await start()
    await ask(container, '把这些做成跟进表并通知供应商')
    await ask(container, '逾期的有几条？顺便通知负责人')
    await ask(container, '今天到期的谁在跟，帮我改成已完成')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('请在项目看板查询')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.suggestAssistantTableStructure).not.toHaveBeenCalled()
    await click(container, '[data-testid="follow-up-edit"]')
    const textarea = container.querySelector('textarea')!
    textarea.value = 'Uncommitted change'
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await ask(container, '还有几条')
    expect(container.querySelector(panel)?.textContent).toContain('请先保存或取消当前编辑')
    expect(container.querySelector('textarea')?.value).toBe('Uncommitted change')
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('rechecks the capability and clears a prior answer if the policy is revoked', async () => {
    const { container, client } = await start()
    apiFetch.mockResolvedValueOnce(list([late]))
    await ask(container, '查看待办')
    client.businessAssistantCapabilities.mockResolvedValueOnce({ enabled: false, canManage: true, mode: 'disabled' })
    await ask(container, '还有几条')
    expect(container.querySelector(answer)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('本表已禁用小千')
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })

  it.each(['close', 'account', 'view'])('ignores a late filter switch after %s', async change => {
    const { container, props } = await start()
    let resolve = (_response: Response) => {}
    apiFetch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
    await ask(container, '已逾期')
    expect(apiFetch).toHaveBeenCalledTimes(2)
    if (change === 'close') await click(container, '[data-testid="assistant-close"]')
    else {
      apiFetch.mockResolvedValueOnce(list([waiting], change === 'view' ? 'view-b' : 'view-a'))
      if (change === 'view') props.viewId = 'view-b'
      else {
        localStorage.setItem('auth_token', 'next-account')
        notifyAuthPrincipalChange()
      }
      await flush()
    }
    resolve(list([late, waiting]))
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(container.querySelector('[data-testid="follow-up-filter-all"]')?.getAttribute('aria-pressed')).toBe('true')
    if (change !== 'close') expect(container.textContent).not.toContain('Part A')
  })

  it.each([
    ['还有多少？', 'open', 'open', 'count'],
    ['这几条里面，待办的谁负责？', 'today', 'today', 'owners'],
    ['待办事项还剩多少条？', 'today', 'open', 'count'],
    ['没有截止日的谁在跟进？', 'all', 'undated', 'owners'],
    ['其中，今天截止的有几项？', 'open', 'today', 'count'],
    ['逾期的负责人是谁？', 'open', 'overdue', 'owners'],
    ['How many of these are open?', 'overdue', 'overdue', 'count'],
    ['How many items are due today?', 'all', 'today', 'count'],
    ['Among these, how many have no due date?', 'open', 'undated', 'count'],
    ['Count overdue items', 'today', 'overdue', 'count'],
    ['Who owns these items due today?', 'open', 'today', 'owners'],
    ['Who is responsible for items without a due date?', 'all', 'undated', 'owners'],
  ] as const)('resolves %s within %s', (text, selected, filter, format) => {
    expect(resolveFollowUpQuestion(text, selected)).toEqual({ kind: 'query', filter, format })
  })

  it('rejects conflicting dates, cross-scope requests, writes and multiple intents', () => {
    for (const text of ['这些中逾期的谁管？', 'How many of these have no due date?', 'Who owns those overdue items?']) {
      expect(resolveFollowUpQuestion(text, 'today')).toEqual({ kind: 'disjoint' })
    }
    for (const text of [
      '逾期的有几条，谁在跟？', '逾期和今天到期的有多少条？', '逾期的外购有几条？', '还剩多少，全部删除',
      '待办的这些谁负责？', '待办的这几条里有多少条？',
      '今天到期的谁在跟？帮我催一下', '别的项目逾期的谁负责？', '没逾期的谁在跟？',
      'Count overdue items and notify owners', 'How many are overdue or due today?', 'Who owns overdue purchases?',
    ]) {
      expect(resolveFollowUpQuestion(text, 'open'), text).toEqual({ kind: 'unsupported' })
    }
  })

  it('recognizes every displayed filter label and preserves a narrower date scope for “of these”', () => {
    for (const [filter, labels] of Object.entries(followUpFilterLabels)) {
      for (const text of labels) expect(resolveFollowUpQuestion(text, 'all')).toMatchObject({ kind: 'query', filter })
    }
    expect(resolveFollowUpQuestion('其中哪些还没完成', 'overdue')).toMatchObject({ kind: 'query', filter: 'overdue' })
    expect(resolveFollowUpQuestion('其中全部事项', 'overdue')).toMatchObject({ kind: 'query', filter: 'overdue' })
    expect(resolveFollowUpQuestion('Of these, show all', 'open')).toMatchObject({ kind: 'query', filter: 'open' })
    expect(resolveFollowUpQuestion('Which of these are overdue?', 'today')).toEqual({ kind: 'disjoint' })
    expect(resolveFollowUpQuestion('其中哪些今天到期', 'overdue')).toEqual({ kind: 'disjoint' })
    expect(resolveFollowUpQuestion('只看外购的', 'open')).toEqual({ kind: 'unsupported' })
  })
})

describe('multitable business assistant', () => {
  it('shows the current view in the shared side panel and restores focus when it closes', async () => {
    const { container } = mountAssistant()
    await flush()
    await click(container, toggle)
    const dialog = container.querySelector<HTMLElement>(panel)!
    const heading = dialog.querySelector('h2')
    expect(container.querySelector(toggle)?.getAttribute('aria-label')).toBe('Ask Qian')
    expect(heading?.textContent).toBe('Qian')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-labelledby')).toBe(heading?.id)
    expect(dialog.querySelector('header p')?.textContent).toBe('Demo / Kit / Items')
    expect(document.activeElement).toBe(heading)
    heading!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(document.activeElement).toBe(container.querySelector(toggle))
    await click(container, toggle)
    await click(container, '[data-testid="assistant-close"]')
    expect(container.querySelector(panel)).toBeNull()
    expect(document.activeElement).toBe(container.querySelector(toggle))
  })

  it('counts readable records in the current view using the active search and filters', async () => {
    const { container, client, props } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'How many records are in the current view?')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).toHaveBeenCalledWith({
      sheetId: 'sheet-a', viewId: 'view-a', search: 'head', viewerFilter: '{"conditions":[]}',
    })
    expect(container.querySelector(count)?.textContent).toContain('31 readable records in “Items”')
    expect(container.querySelector(count)?.textContent).toContain('saved shared or personal view settings')
    props.search = 'new search'
    await flush()
    expect(container.querySelector(count)).toBeNull()
    props.unsavedFilters = true
    await ask(container, 'Count rows in this view')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Apply the current view’s filter')
  })

  it('requires confirmation after governed interpretation and leaves unsupported requests inert', async () => {
    const { container, client } = mountAssistant()
    client.interpretBusinessAssistant.mockResolvedValueOnce({ intent: 'view_count', available: true })
    await flush()
    await click(container, toggle)
    await ask(container, 'Where are all the washers?')
    expect(client.interpretBusinessAssistant).toHaveBeenCalledWith('sheet-a', 'Where are all the washers?')
    expect(client.countAssistantView).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-accept-interpretation"]')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    await ask(container, 'Write that record to the external ERP')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Choose an available action')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('reports an over-limit refusal without keeping the previous count', async () => {
    const { container, client } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeTruthy()
    client.countAssistantView.mockRejectedValueOnce({ status: 413, code: 'ASSISTANT_VIEW_TOO_LARGE' })
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Narrow the view filters or search')
  })

  it('clears data and an in-flight response across a view or session change', async () => {
    const { container, client, props } = mountAssistant()
    let finish = (_: object) => {}
    client.countAssistantView.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    props.viewId = 'view-b'
    await flush()
    finish({ count: 81 })
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(container.querySelector(count)).toBeNull()
    await click(container, toggle)
    client.countAssistantView.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await ask(container, 'Count rows in this view')
    localStorage.setItem('auth_token', 'demo-session-b')
    notifyAuthPrincipalChange()
    finish({ count: 42 })
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(container.querySelector(count)).toBeNull()
  })

  it('clears results when view access is refused and enables a manager to disable the table', async () => {
    const { container, client } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeTruthy()
    client.countAssistantView.mockRejectedValueOnce({ status: 403 })
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('access permissions')
    client.setBusinessAssistantPolicy.mockResolvedValueOnce({ enabled: false, canManage: true, mode: 'disabled' })
    await click(container, '[data-testid="assistant-toggle-policy"]')
    expect(client.setBusinessAssistantPolicy).toHaveBeenCalledWith('sheet-a', 'disabled')
    expect(container.querySelector(question)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Qian is disabled for this table.')
  })

  it('explains only returned AI field descriptors and keeps the existing cell confirmation flow', async () => {
    const { container, client, props } = mountAssistant()
    client.explainAssistantAiFields.mockResolvedValueOnce({
      modelAvailable: false,
      fields: [
        { id: 'demo-ai-a', name: 'Notes digest', task: 'summarize', targetType: 'longText', editable: false, prompt: 'private-config-example' },
        { id: 'demo-ai-b', name: 'Category', task: 'classify', targetType: 'select', editable: true },
      ],
    })
    await flush()
    await click(container, toggle)
    await ask(container, 'How do I use this AI field?')
    expect(client.explainAssistantAiFields).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).not.toHaveBeenCalled()
    const result = container.querySelector('[data-testid="assistant-ai-fields"]')
    const fieldChoice = result?.querySelector<HTMLSelectElement>('[data-testid="assistant-ai-field-choice"]')
    expect(fieldChoice).toBeTruthy()
    fieldChoice!.value = 'demo-ai-a'
    fieldChoice!.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(result?.textContent).toContain('Summarize content')
    expect(result?.textContent).toContain('A field manager can change the AI configuration.')
    expect(result?.textContent).toContain('confirm it in the cell')
    expect(result?.textContent).toContain('The model is currently unavailable.')
    expect(result?.textContent).not.toContain('private-config-example')
    fieldChoice!.value = 'demo-ai-b'
    fieldChoice!.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(result?.textContent).toContain('Classify content')
    expect(result?.textContent).toContain('You can manage the AI configuration for this field.')
    props.canReadView = false
    await flush()
    expect(container.querySelector('[data-testid="assistant-ai-fields"]')).toBeNull()
  })

  it('configures an AI summary field offline only after review and safely retries with the same request ID', async () => {
    const { container, client, props } = mountAssistant()
    client.assistantSummarySources.mockResolvedValue({
      fields: [
        { id: 'f-order', name: 'Order heading', sample: 'private-example' },
        { id: 'f-note', name: 'Receiving notes' },
      ],
      modelAvailable: false,
    })
    client.createAssistantSummaryField.mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ fieldId: 'summary-id', name: 'Receiving digest' })
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    expect(client.assistantSummarySources).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).not.toHaveBeenCalled()
    const form = container.querySelector('[data-testid="assistant-summary-form"]')!
    expect(form.textContent).toContain('when the model is available')
    expect(form.textContent).not.toContain('private-example')
    enterText(container, '[data-testid="assistant-summary-name"]', 'Receiving digest')
    form.querySelector<HTMLInputElement>('input[type="checkbox"][value="f-note"]')!.click()
    await flush()
    await click(container, '[data-testid="assistant-summary-review"]')
    expect(form.textContent).toContain('Receiving notes')
    expect(form.textContent).not.toContain('Order heading')
    expect(client.createAssistantSummaryField).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-summary-confirm"]')
    const submit = client.createAssistantSummaryField.mock.calls[0][0]
    expect(submit).toEqual({
      sheetId: 'sheet-a', viewId: 'view-a', name: 'Receiving digest', sourceFieldIds: ['f-note'], requestId: expect.any(String),
    })
    expect(props.refreshSummaryFields).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-summary-confirm"]')
    expect(client.createAssistantSummaryField.mock.calls[1][0]).toEqual(submit)
    expect(props.refreshSummaryFields).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(container.querySelector('[data-testid="assistant-summary-created"]')?.textContent).toContain('Created summary field')
    expect(container.querySelector('[data-testid="assistant-summary-created"]')?.textContent).toContain('when the model is available')
  })

  it('requires field management access and clears the summary form on a server refusal', async () => {
    const { container, client, props } = mountAssistant()
    props.canManageFields = false
    await flush()
    await click(container, toggle)
    expect(container.querySelector('[data-testid="assistant-configure-summary"]')).toBeNull()
    await ask(container, 'Configure an AI summary field')
    expect(client.assistantSummarySources).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Field management access is required')
    props.canManageFields = true
    client.assistantSummarySources.mockResolvedValue({
      fields: [{ id: 'f-source', name: 'Visible only before refusal' }], modelAvailable: true,
    })
    client.createAssistantSummaryField.mockRejectedValueOnce({ status: 403 })
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    enterText(container, '[data-testid="assistant-summary-name"]', 'Draft summary name')
    container.querySelector<HTMLInputElement>('[data-testid="assistant-summary-form"] input[type="checkbox"]')!.click()
    await flush()
    await click(container, '[data-testid="assistant-summary-review"]')
    await click(container, '[data-testid="assistant-summary-confirm"]')
    expect(container.querySelector('[data-testid="assistant-summary-form"]')).toBeNull()
    expect(container.textContent).not.toContain('Visible only before refusal')
    expect(container.textContent).not.toContain('Draft summary name')
    expect(props.refreshSummaryFields).not.toHaveBeenCalled()
  })

  it('drops a late summary-source response from the preceding session', async () => {
    const { container, client } = mountAssistant()
    let complete = (_: unknown) => {}
    client.assistantSummarySources.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    localStorage.setItem('auth_token', 'demo-session-b')
    notifyAuthPrincipalChange()
    complete({ fields: [{ id: 'former', name: 'Former session only' }], modelAvailable: true })
    await flush()
    expect(container.querySelector('[data-testid="assistant-summary-form"]')).toBeNull()
    expect(container.textContent).not.toContain('Former session only')
  })

  it('waits for the user to accept a suggested table intent, then prefills an editable structure', async () => {
    const { container, client } = mountAssistant()
    const originalQuestion = 'Design a table for tracking software update checks'
    client.interpretBusinessAssistant.mockResolvedValueOnce({ intent: 'blank_table', available: true })
    client.suggestAssistantTableStructure.mockResolvedValueOnce({
      structure: {
        name: 'Update checks',
        fields: [
          { name: 'Product', type: 'string' },
          { name: 'Status', type: 'select', options: ['Due', 'Checked'] },
        ],
        kanbanField: 'Status',
      },
    })
    await flush()
    await click(container, toggle)
    await ask(container, originalQuestion)
    expect(client.suggestAssistantTableStructure).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-accept-interpretation"]')
    expect(client.suggestAssistantTableStructure).toHaveBeenCalledWith('sheet-a', originalQuestion)
    expect(container.querySelector(panel)?.textContent).toContain('This is a suggested structure')
    expect(container.querySelector<HTMLInputElement>('[data-testid="assistant-table-name"]')?.value).toBe('Update checks')
    expect(container.querySelector<HTMLTextAreaElement>('.assistant-table-form textarea')?.value).toBe('Due\nChecked')
    expect(apiFetch).not.toHaveBeenCalled()
    apiFetch.mockResolvedValueOnce(reply({
      kind: 'emptyTable', baseId: 'base-a', baseName: 'Demo', name: 'Update review',
      draftId: 'draft-b', version: 1, fields: [
        { name: 'Product', type: 'string' },
        { name: 'Status', type: 'select', options: ['Due', 'Checked'] },
      ],
      views: [{ name: 'Grid', type: 'grid' }, { name: 'Progress', type: 'kanban', groupField: 'Status' }],
      recordCount: 0, expiresAt: '2030-01-01',
    }))
    enterText(container, '[data-testid="assistant-table-name"]', 'Update review')
    await click(container, '[data-testid="assistant-preview-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({
      kind: 'emptyTable', baseId: 'base-a', name: 'Update review',
      fields: [{ name: 'Product', type: 'string' }, { name: 'Status', type: 'select', options: ['Due', 'Checked'] }],
      kanbanField: 'Status',
    })
    expect(container.querySelector('[data-testid="assistant-table-preview"]')?.textContent).toContain('Progress')
  })

  it('offers a procurement follow-up structure from the exact request without creating a draft', async () => {
    const { container, client } = mountAssistant()
    client.suggestAssistantTableStructure.mockResolvedValueOnce({
      structure: { name: 'Procurement follow-up', fields: [{ name: 'Part', type: 'string' }] },
    })
    await flush()
    await click(container, toggle)
    await ask(container, 'Create a procurement follow-up table')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.suggestAssistantTableStructure).toHaveBeenCalledWith('sheet-a', 'Create a procurement follow-up table')
    expect(container.querySelector<HTMLInputElement>('[data-testid="assistant-table-name"]')?.value).toBe('Procurement follow-up')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('sends only structure at preview, commits the confirmed draft and opens the created table', async () => {
    const { container, props } = mountAssistant()
    apiFetch.mockResolvedValueOnce(reply({
      kind: 'emptyTable', baseId: 'base-a', baseName: 'Demo', name: 'Parts',
      draftId: 'draft-a', version: 1, fields: [{ name: 'Title', type: 'string' }],
      views: [{ name: 'Grid', type: 'grid' }], recordCount: 0, expiresAt: '2030-01-01',
    }))
    apiFetch.mockResolvedValueOnce(reply({ baseId: 'base-a', sheetId: 'sheet-new', viewId: 'view-new', recordCount: 0, replayed: false }))
    await flush()
    await click(container, toggle)
    await ask(container, 'Create a blank table')
    expect(apiFetch).not.toHaveBeenCalled()
    enterText(container, '[data-testid="assistant-table-name"]', 'Parts')
    await click(container, '[data-testid="assistant-preview-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    const [previewPath, previewRequest] = apiFetch.mock.calls[0]
    expect(previewPath).toBe('/api/multitable/business-assistant/drafts')
    expect(JSON.parse(previewRequest.body)).toEqual({
      kind: 'emptyTable', baseId: 'base-a', name: 'Parts', fields: [{ name: 'Title', type: 'string' }],
    })
    expect(container.querySelector('[data-testid="assistant-table-preview"]')?.textContent).toContain('Initial record count0')
    await click(container, '[data-testid="assistant-commit-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(2)
    const [commitPath, commitRequest] = apiFetch.mock.calls[1]
    expect(commitPath).toBe('/api/multitable/business-assistant/drafts/draft-a/commit')
    expect(JSON.parse(commitRequest.body)).toEqual({ version: 1 })
    expect(props.openTable).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-open-table"]')
    expect(props.openTable).toHaveBeenCalledWith({
      baseId: 'base-a', sheetId: 'sheet-new', viewId: 'view-new', recordCount: 0, replayed: false,
    })
  })
})
