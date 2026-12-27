/**
 * iPaaS S4-d — the steps preview panel (ADR adr-ipaas-steps-s1-s4-20261116 §6.4, G16): what is asked, what is shown,
 * and that read values live in the panel only and are gone after cancel, clear, another choice, close and unmount.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient } from '../src/multitable/api/client'
import MetaAutomationStepsPreview from '../src/multitable/components/MetaAutomationStepsPreview.vue'

const features = vi.hoisted(() => ({ on: new Set<string>() }))
vi.mock('../src/stores/featureFlags', () => ({ useFeatureFlags: () => ({ hasFeature: (key: string) => features.on.has(key) }) }))

const SENTINEL = 'READ-VALUE-77'
const output = (extra: object = {}) => ({ outcome: 'completed', reason: 'ok', operation: { kind: 'read_source_config', configId: 'cfg-hidden' }, counts: { rows: 1, columns: 2, bytes: 9 }, ...extra })
const OK = { outcome: 'completed', reason: 'ok', steps: [{ index: 0, type: 'call_connection', output: output() }], columns: ['code', 'qty'], rows: [{ code: SENTINEL, qty: null }] }
const read = (rowInput?: object) => ({ type: 'call_connection', config: { ...(rowInput ? { rowInput } : {}) } })
const rules = [
  { id: 'r_row', name: 'By row', actions: [read({ columns: { item: 'fld_item' } })] },
  { id: 'r_plain', name: 'Plain', actions: [read()] },
  { id: 'r_other', name: 'Other', actions: [{ type: 'record_click', config: {} }] },
]
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let app: App | null = null
let root: HTMLElement
let writes: string[]
let posts: Array<{ url: string; body: unknown; signal?: AbortSignal | null }>
let answer: () => Promise<Response> | Response
let listed: string[]
let changed = 0
let listAnswer: () => Response
let state: { visible: boolean; rules: unknown[] }

const flush = async () => { for (let i = 0; i < 4; i += 1) { await new Promise((resolve) => setTimeout(resolve, 0)); await nextTick() } }
const el = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-steps-preview-${name}]`)
const choose = async (name: string, value: string) => {
  const select = el<HTMLSelectElement>(name)!
  select.value = value
  select.dispatchEvent(new Event('change'))
  await flush()
}
const click = async (name: string) => { el(name)!.click(); await flush() }
async function mount(chosen: unknown[] = rules) {
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push({ url, body: JSON.parse(String(init.body)), signal: init.signal }); return answer() }
    listed.push(url)
    return listAnswer()
  }
  const client = new MultitableApiClient({ fetchFn: fetchFn as never })
  state = reactive({ visible: true, rules: chosen })
  app = createApp({ render: () => h(MetaAutomationStepsPreview, { visible: state.visible, sheetId: 'sheet_1', rules: state.rules as never, fields: NAMED, client, onRecordsChanged: () => { changed += 1 } }) })
  app.mount(root)
  await flush()
}
async function previewed() {
  await mount()
  await choose('record', 'rec_1')
  await click('run')
  expect(root.textContent).toContain(SENTINEL)
}

const OFFER = { ready: true, recordVersion: 7, digest: 'd'.repeat(64), row: [{ fieldId: 'fld_item', value: 'A-1' }], changes: [{ fieldId: 'fld_qty', column: 'qty', value: 5, current: 3 }] }
const NAMED = [{ id: 'fld_qty', name: '数量' }, { id: 'fld_item', name: '物料' }]
async function offered(writeBack: object = OFFER) {
  answer = () => json(200, { ok: true, preview: { ...OK, writeBack } })
  await previewed()
}

it('shows the first 100 of 1000 rows and keeps the full count', async () => {
  const rows = Array.from({ length: 1000 }, (_, index) => ({ code: `item-${index + 1}`, qty: null }))
  const steps = [{ ...OK.steps[0], output: output({ counts: { rows: 1000, columns: 2, bytes: 40000 } }) }]
  answer = () => json(200, { ok: true, preview: { ...OK, rows, steps } })
  await mount([rules[1]])
  await click('run')
  const rendered = el('rows')!.querySelectorAll('tbody tr')
  expect(rendered).toHaveLength(100)
  expect(rendered[99].textContent).toContain('item-100')
  expect(el('total')!.textContent).toBe('共 1000 行，仅显示前 100 行。')
  expect(el('step')!.textContent).toContain('1000 行')
})

it('says which way a branch would go', async () => {
  answer = () => json(200, { ok: true, preview: { ...OK, branches: [{ index: 1, key: 'some' }, { index: 2, key: null }] } })
  await previewed()
  expect([...root.querySelectorAll('[data-steps-preview-branch]')].map((line) => line.textContent)).toEqual([
    '第 2 步：会走分支「some」。预览不执行分支里的动作。', '第 3 步：没有分支符合条件。',
  ])
})

it('offers a branch-only read, reports its default branch and shows both steps', async () => {
  features.on.add('integrationAutomationBranchSteps')
  const config = { branches: [{ key: 'none', actions: [] }], defaultBranch: { key: 'other', label: '其他', actions: [read(), { type: 'transform_records' }] } }
  await mount([{ id: 'inside', name: 'Inside', actions: [{ type: 'condition_branch', config }] }])
  expect(el<HTMLSelectElement>('rule')!.value).toBe('inside')
  expect(el('record')).toBeNull()
  const steps = [
    { ...OK.steps[0], stepPath: '0.branch.other.0' },
    { ...OK.steps[0], stepPath: '0.branch.other.1', type: 'transform_records' },
  ]
  answer = () => json(200, { ok: true, preview: { ...OK, steps, branches: [{ index: 0, key: 'other' }] } })
  await click('run')
  expect(el('branch')!.textContent).toBe('第 1 步走分支「其他」。预览只执行读取和转换。')
  expect(el('branch')!.textContent).not.toContain('other')
  expect(root.querySelectorAll('[data-steps-preview-step]')).toHaveLength(2)
  expect(root.textContent).toContain(SENTINEL)
})

describe('writing the result back', () => {
  it('shows the field by name with both values, and sends only the row, its version and the digest', async () => {
    await offered()
    expect(el('changes')!.textContent).toContain('数量35')
    expect(el('row')!.textContent).toContain('物料：A-1')
    expect(el('same-name')).toBeNull()
    expect(changed).toBe(0)
    answer = () => json(200, { ok: true, written: { recordVersion: 8 } })
    await click('confirm')
    expect(posts).toHaveLength(2)
    expect(posts[1].url).toMatch(/\/automations\/r_row\/steps-preview\/write-back$/)
    expect(posts[1].body).toEqual({ recordId: 'rec_1', recordVersion: 7, digest: OFFER.digest })
    expect(el('written')).not.toBeNull()
    expect(el('confirm')).toBeNull()
    expect(changed, 'the sheet is asked to reload').toBe(1)
  })

  it('warns when another row is listed under the same name', async () => {
    listAnswer = () => json(200, { ok: true, data: { records: [{ id: 'rec_1', display: 'Item 1' }, { id: 'rec_2', display: 'Item 1' }], displayMap: {}, page: {} } })
    await offered()
    expect(el('same-name')).not.toBeNull()
  })

  it('two clicks send one request', async () => {
    await offered()
    let release = () => {}
    answer = () => new Promise((resolve) => { release = () => resolve(json(200, { ok: true, written: { recordVersion: 8 } })) })
    el('confirm')!.click()
    el('confirm')!.click()
    await flush()
    expect(posts).toHaveLength(2)
    release()
    await flush()
    expect(el('written')).not.toBeNull()
  })

  it.each([[{ ready: false, reason: 'not_one_row' }, '不是正好一条'], [{ ready: false, reason: 'not_writable' }, '不能修改'], [{ ready: false, reason: 'wrong_kind', fieldIds: ['fld_qty'] }, '数量']])('%j offers no button', async (writeBack, text) => {
    await offered(writeBack)
    expect(el('confirm')).toBeNull()
    expect(el('write-refused')!.textContent).toContain(text)
  })

  it.each([
    [409, 'ROW_WRITEBACK_CHANGED', '没有写入'],
    [503, 'STEPS_PREVIEW_UNAVAILABLE', '没有写入'],
    [503, 'ROW_WRITEBACK_UNAVAILABLE', '不确定有没有写入'],
    [500, 'SOMETHING_NEW', '不确定有没有写入'],
  ])('%i %s says what is known', async (status, code, text) => {
    await offered()
    answer = () => json(status, { ok: false, error: { code, message: 'x' } })
    await click('confirm')
    expect(el('write-error')!.textContent).toContain(text)
    expect(el('confirm')).toBeNull()
    expect(changed, 'the person is told to look at the row, so it has to be up to date').toBe(1)
  })

  it('an answer that comes after another row was chosen is not shown for it', async () => {
    listAnswer = () => json(200, { ok: true, data: { records: [{ id: 'rec_1', display: 'Item 1' }, { id: 'rec_2', display: 'Item 2' }], displayMap: {}, page: {} } })
    await offered()
    let release = () => {}
    answer = () => new Promise((resolve) => { release = () => resolve(json(200, { ok: true, written: { recordVersion: 8 } })) })
    await click('confirm')
    await choose('record', 'rec_2')
    release()
    await flush()
    expect(el('written')).toBeNull()
  })
})

beforeEach(() => {
  useLocale().setLocale('zh-CN')
  features.on = new Set(['integrationAutomationCallConnection', 'automationStepOutputs'])
  root = document.body.appendChild(document.createElement('div'))
  writes = []
  posts = []
  changed = 0
  listed = []
  answer = () => json(200, { ok: true, preview: OK })
  listAnswer = () => json(200, { ok: true, data: { records: [{ id: 'rec_1', display: 'Item 1' }], displayMap: {}, page: {} } })
  for (const storage of [localStorage, sessionStorage]) vi.spyOn(storage, 'setItem').mockImplementation((key) => { writes.push(key) })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key) => { writes.push(key) })
  vi.stubGlobal('indexedDB', { open: () => { writes.push('indexedDB'); throw new Error('unused') } })
})
afterEach(() => {
  app?.unmount()
  app = null
  root.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useLocale().setLocale('en')
})

describe('when it is there', () => {
  it.each([['integrationAutomationCallConnection'], ['automationStepOutputs']])('not while %s is off', async (key) => {
    features.on.delete(key)
    await mount()
    expect(root.querySelector('[data-steps-preview]')).toBeNull()
    expect(listed).toEqual([])
  })

  it('not without a rule that reads a connection; otherwise only such rules are offered', async () => {
    await mount([rules[2]])
    expect(root.querySelector('[data-steps-preview]')).toBeNull()
    state.rules = rules
    await flush()
    expect([...el<HTMLSelectElement>('rule')!.options].map(({ value }) => value)).toEqual(['r_row', 'r_plain'])
    expect(el('note')!.textContent).toContain('真正读取一次外部系统')
  })
})

describe('asking', () => {
  it('sends the picked row and nothing else', async () => {
    await mount()
    expect(el<HTMLButtonElement>('run')!.disabled, 'no row yet').toBe(true)
    await choose('record', 'rec_1')
    await click('run')
    expect(posts).toMatchObject([{ url: '/api/multitable/sheets/sheet_1/automations/r_row/steps-preview', body: { recordId: 'rec_1' } }])
  })

  it('a rule that takes no row has no row picker and sends an empty body', async () => {
    await mount()
    await choose('rule', 'r_plain')
    expect(el('record')).toBeNull()
    await click('run')
    expect(posts.map(({ body }) => body)).toEqual([{}])
  })

  it('finds rows by the field the rule reads from', async () => {
    await mount()
    const search = el<HTMLInputElement>('search')!
    search.value = 'abc'
    search.dispatchEvent(new Event('input'))
    search.dispatchEvent(new Event('change'))
    await flush()
    expect(listed.at(-1)).toContain('displayFieldId=fld_item')
    expect(listed.at(-1)).toContain('search=abc')
  })

  it('does not reload or clear the picked row when enter and change carry the same search', async () => {
    await mount()
    expect(listed).toHaveLength(1)
    const search = el<HTMLInputElement>('search')!
    search.value = 'abc'
    search.dispatchEvent(new Event('input'))
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(listed).toHaveLength(2)

    await choose('record', 'rec_1')
    search.dispatchEvent(new Event('change'))
    await flush()
    expect(listed).toHaveLength(2)
    expect(el<HTMLSelectElement>('record')!.value).toBe('rec_1')

    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(listed, 'enter asks again: a row may have been added').toHaveLength(3)
  })

  it('offers the rows after the first page, and keeps the picked one', async () => {
    const page = (ids: string[], hasMore: boolean) => () => json(200, { ok: true, data: { records: ids.map((id) => ({ id, display: 'Same' })), displayMap: {}, page: { hasMore } } })
    listAnswer = page(['rec_1', 'rec_2'], true)
    await mount()
    await choose('record', 'rec_2')
    listAnswer = page(['rec_3'], false)
    await click('more')
    expect(new URL(listed.at(-1)!, 'http://x').searchParams.get('offset')).toBe('2')
    expect(el<HTMLSelectElement>('record')!.value).toBe('rec_2')
    expect(el('more')).toBeNull()
    await choose('record', 'rec_3')
    await click('run')
    expect(posts[0].body).toMatchObject({ recordId: 'rec_3' })
  })

  it('a row list that fails says so', async () => {
    listAnswer = () => json(500, { ok: false, error: { code: 'X', message: 'SECRET-HOST' } })
    await mount()
    expect(el('records-error')!.textContent).toContain('没有加载出来')
    expect(root.textContent).not.toContain('SECRET-HOST')
  })
})

describe('the answer', () => {
  it('shows the rows, a sentence for each step, and no internal id', async () => {
    await previewed()
    expect([...el('rows')!.querySelectorAll('th')].map((cell) => cell.textContent)).toEqual(['#', 'code', 'qty'])
    expect([...el('rows')!.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual(['1', SENTINEL, ''])
    expect(el('step')!.textContent).toBe('读取完成：1 行，2 列')
    expect(root.textContent).not.toContain('cfg-hidden')
  })

  it.each([
    ['nothing found', { ...OK, rows: [] }, 'empty', '没有找到数据'],
    ['a row that cannot be used', { outcome: 'not_started', reason: 'row_unavailable', steps: [] }, 'stopped', '选中的那一行不可用'],
    ['a transform that failed', { outcome: 'failed', reason: 'transform_failed', steps: [{ index: 1, type: 'transform_records', output: output({ outcome: 'failed', reason: 'transform_failed' }) }], failed: { rows: Array.from({ length: 12 }, (_, i) => i + 1), fields: ['n'] } }, 'failed', '第 1、2、3、4、5、6、7、8、9、10 行等 12 行；列：n'],
    ['a check that failed after the steps', { outcome: 'skipped', reason: 'operation_not_approved', steps: OK.steps }, 'stopped', '不再是批准状态'],
  ])('%s', async (_name, preview, name, text) => {
    answer = () => json(200, { ok: true, preview })
    await mount()
    await choose('rule', 'r_plain')
    await click('run')
    expect(el(name)!.textContent).toContain(text)
    expect(el('rows')).toBeNull()
  })

  it.each([['STEPS_PREVIEW_DENIED', '只有规则的创建者'], ['RATE_LIMITED', '一分钟后再试'], ['ANYTHING', '现在无法预览']])('a refusal %s reads as a sentence, never the server text', async (code, text) => {
    answer = () => json(403, { ok: false, error: { code, message: 'SERVER-TEXT' } })
    await mount()
    await choose('rule', 'r_plain')
    await click('run')
    expect(el('status')!.textContent).toContain(text)
    expect(root.textContent).not.toContain('SERVER-TEXT')
  })
})

describe('where the values are', () => {
  it('nowhere but the panel', async () => {
    await previewed()
    expect(writes).toEqual([])
  })

  it.each<[string, () => Promise<void> | void]>([
    ['clear', () => click('clear')],
    ['another rule', () => choose('rule', 'r_plain')],
    ['another row', () => choose('record', '')],
    ['a closed drawer, also when it is opened again', async () => { state.visible = false; await flush(); state.visible = true; await flush() }],
    ['unmount', () => { app?.unmount(); app = null }],
  ])('gone after %s', async (_name, act) => {
    await previewed()
    await act()
    expect(root.textContent).not.toContain(SENTINEL)
  })

  it('cancel stops the request and says so', async () => {
    answer = () => new Promise((_resolve, reject) => { posts.at(-1)!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) })
    await mount()
    await choose('rule', 'r_plain')
    await click('run')
    await click('cancel')
    expect(posts[0].signal!.aborted).toBe(true)
    expect(el('status')!.textContent).toContain('已取消')
  })

  it('gone, and a late answer dropped, once the same rule is saved with other steps', async () => {
    const saved = () => { state.rules = [{ ...rules[0], actions: [read({ columns: { item: 'fld_item' } }), read()] }, rules[1]] }
    await previewed()
    saved()
    await flush()
    expect(el<HTMLSelectElement>('rule')!.value).toBe('r_row')
    expect(root.textContent).not.toContain(SENTINEL)
    state.rules = rules
    await flush()
    let late = (_response: Response) => {}
    answer = () => new Promise((resolve) => { late = resolve })
    await choose('record', 'rec_1')
    await click('run')
    saved()
    await flush()
    late(json(200, { ok: true, preview: OK }))
    await flush()
    expect(root.textContent).not.toContain(SENTINEL)
  })

  it('an answer for a rule that is no longer the chosen one is dropped', async () => {
    let late = (_response: Response) => {}
    answer = () => new Promise((resolve) => { late = resolve })
    await mount()
    await choose('rule', 'r_plain')
    await click('run')
    state.rules = [rules[0]]
    await flush()
    late(json(200, { ok: true, preview: OK }))
    await flush()
    expect(el<HTMLSelectElement>('rule')!.value).toBe('r_row')
    expect(root.textContent).not.toContain(SENTINEL)
  })

  it('an answer that arrives after the drawer closed is dropped', async () => {
    let late = (_response: Response) => {}
    answer = () => new Promise((resolve) => { late = resolve })
    await mount()
    await choose('rule', 'r_plain')
    await click('run')
    state.visible = false
    await flush()
    late(json(200, { ok: true, preview: OK }))
    await flush()
    state.visible = true
    await flush()
    expect(root.textContent).not.toContain(SENTINEL)
  })
})
