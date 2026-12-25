import { createApp, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import MetaBatchPushRecords from '../src/multitable/components/MetaBatchPushRecords.vue'
import {
  filterReviewRecords,
  reviewSearchTerms,
  visibleReviewFields,
  type BatchPushFormatValue,
  type BatchPushReviewField,
  type BatchPushReviewRecord,
} from '../src/multitable/utils/batch-push-review'

interface Row { id: string; label: string; data: Record<string, unknown>; changed: boolean; missing?: boolean }
interface Field { id: string; name: string; type: string }

const names: Record<string, string> = { 'user-wang': '王芳', 'user-li': '李娜' }
const formatValue: BatchPushFormatValue = (value, type) => {
  if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) return '(empty)'
  if (type === 'person') return names[String(value)] ?? 'Unknown user'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return String(value)
}
const fields: Field[] = [
  { id: 'owner', name: 'Owner', type: 'person' },
  { id: 'city', name: 'City', type: 'string' },
  { id: 'note', name: 'Note', type: 'string' },
  { id: 'qty', name: 'Qty', type: 'number' },
]
function row(id: string, data: Record<string, unknown>, changed = false, label = id): Row {
  return { id, label, data, changed }
}
function pair(): Row[] {
  return [
    row('r1', { owner: 'user-wang', city: 'North', note: '', qty: 1 }),
    row('r2', { owner: 'user-li', city: 'South', note: '', qty: 1 }, true),
  ]
}

let app: ReturnType<typeof createApp> | undefined
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
function mount(records: Row[], nextFields: Field[] = fields) {
  const props = reactive({ fields: nextFields, records, formatValue })
  app = createApp({ render: () => h(MetaBatchPushRecords, props) })
  const host = document.createElement('div'); document.body.append(host); app.mount(host)
  return props
}
async function open() { document.querySelector('summary')!.click(); await flush() }
function headers() { return [...document.querySelectorAll('thead th')].map(cell => cell.textContent?.replace(/\s+/g, ' ').trim() ?? '') }
function setValue(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
async function chooseColumns(mode: string) {
  const select = document.querySelector('select')!
  select.value = mode
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await nextTick()
}

describe('batch push review helpers', () => {
  const reviewFields: BatchPushReviewField[] = [
    { id: 'flag', name: 'Flag', type: 'boolean' },
    { id: 'count', name: 'Count', type: 'number' },
    { id: 'who', name: 'Who', type: 'person' },
    { id: 'blank', name: 'Blank', type: 'string' },
  ]
  const records: BatchPushReviewRecord[] = [
    { id: 'a', data: { flag: false, count: 0, who: 'user-wang', blank: '' } },
    { id: 'b', data: { flag: false, count: 0, who: 'user-li', blank: null } },
  ]
  const sameName: BatchPushFormatValue = (value, type) => {
    if (value == null || value === '') return '(empty)'
    return type === 'person' ? '同名' : String(value)
  }

  it('treats spaces as AND and matches formatted text across fields', () => {
    expect(reviewSearchTerms('  Alpha   NORTH ')).toEqual(['alpha', 'north'])
    const rows: BatchPushReviewRecord[] = [
      { id: 'r1', data: { owner: 'user-wang', city: 'North' } },
      { id: 'r2', data: { owner: 'user-li', city: 'North' } },
    ]
    const cols = fields.slice(0, 2)
    expect(filterReviewRecords(rows, cols, '王芳 north', formatValue, false).map(item => item.id)).toEqual(['r1'])
    expect(filterReviewRecords(rows, cols, 'NORTH south', formatValue, false)).toEqual([])
    expect(filterReviewRecords(rows, cols, 'user-wang', formatValue, false)).toEqual([])
  })

  it('keeps the first column and judges content and differences from the whole group', () => {
    expect(visibleReviewFields(reviewFields, records, 'filled', '', sameName).map(field => field.id)).toEqual(['flag', 'count', 'who'])
    expect(visibleReviewFields(reviewFields, records, 'different', '', sameName).map(field => field.id)).toEqual(['flag'])
    expect(visibleReviewFields(reviewFields, records, 'different', 'who', sameName).map(field => field.id)).toEqual(['flag'])
    expect(visibleReviewFields(reviewFields, [records[0]!], 'filled', '', sameName).map(field => field.id)).toEqual(['flag', 'count', 'who'])
  })

  it('treats date-times as different when only the seconds differ and the displayed minute matches', () => {
    const cols: BatchPushReviewField[] = [
      { id: 'city', name: 'City', type: 'string' },
      { id: 'when', name: 'When', type: 'dateTime' },
    ]
    const minute: BatchPushFormatValue = (value, type) => {
      if (type === 'dateTime' && typeof value === 'string') return value.slice(0, 16)
      return String(value ?? '')
    }
    const rows: BatchPushReviewRecord[] = [
      { id: 'a', data: { city: 'North', when: '2026-12-24T00:00:30.000Z' } },
      { id: 'b', data: { city: 'North', when: '2026-12-24T00:00:45.000Z' } },
    ]
    expect(visibleReviewFields(cols, rows, 'different', '', minute).map(field => field.id)).toEqual(['city', 'when'])
    const sameInstant: BatchPushReviewRecord[] = [
      { id: 'a', data: { city: 'North', when: '2026-12-24T00:00:30.000Z' } },
      { id: 'b', data: { city: 'North', when: '2026-12-24T00:00:30.000Z' } },
    ]
    expect(visibleReviewFields(cols, sameInstant, 'different', '', minute).map(field => field.id)).toEqual(['city'])
    const bothEmpty: BatchPushReviewRecord[] = [{ id: 'a', data: { city: 'North' } }, { id: 'b', data: { city: 'North', when: null } }]
    expect(visibleReviewFields(cols, bothEmpty, 'different', '', minute).map(field => field.id)).toEqual(['city'])
  })
})

describe('batch push record details', () => {
  beforeEach(() => useLocale().setLocale('en'))
  afterEach(() => { app?.unmount(); document.body.innerHTML = '' })

  it('does not render the table until details is opened', async () => {
    mount(pair())
    expect(document.querySelector('table')).toBeNull()
    expect(document.querySelector('[data-testid="batch-push-records-table"]')).toBeNull()
    expect(document.querySelector('[data-testid="batch-push-record-search"]')).toBeNull()
    await open()
    expect(document.querySelector('[data-testid="batch-push-records-table"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="batch-push-review-note"]')?.textContent).toContain('does not change what gets pushed')
  })

  it('matches a formatted person name, ANDs words, and highlights the hit cell', async () => {
    mount(pair())
    await open()
    const owner = document.querySelector('[data-record-id="r1"] td')
    expect(owner?.textContent).toBe('王芳')
    expect(document.body.textContent).not.toContain('user-wang')
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, '王芳 North'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('Matched 1 / 2')
    expect(document.querySelector('[data-record-id="r1"]')).not.toBeNull()
    expect(document.querySelector('[data-record-id="r2"]')).toBeNull()
    const cells = [...document.querySelectorAll('[data-record-id="r1"] td')]
    expect(cells[0]?.classList.contains('is-hit')).toBe(true)
    expect(cells[1]?.classList.contains('is-hit')).toBe(true)
    expect(cells[2]?.classList.contains('is-hit')).toBe(false)
    setValue(input, '王芳 South'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-no-match"]')?.textContent).toContain('No matching records')
    expect(document.querySelectorAll('[data-record-id]')).toHaveLength(0)
    setValue(input, 'USER-WANG'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-no-match"]')).not.toBeNull()
    document.querySelector<HTMLButtonElement>('[data-testid="batch-push-clear-search"]')!.click(); await nextTick()
    expect(input.value).toBe('')
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('Matched 2 / 2')
    expect(document.querySelector('[data-testid="batch-push-no-match"]')).toBeNull()
  })

  it('marks a deleted record as deleted, not as changed', async () => {
    mount([{ ...row('r1', {}, true), missing: true }, row('r2', { city: 'South' }, true)])
    await open()
    const marks = () => ['r1', 'r2'].map(id => document.querySelector(`[data-record-id="${id}"] .batch-push-changed-mark`)?.textContent)
    expect(marks()).toEqual(['Deleted', 'Changed'])
    ;[...document.querySelectorAll('button')].find(button => button.textContent === 'Vertical')!.click(); await nextTick()
    expect(marks()).toEqual(['Deleted', 'Changed'])
  })

  it('filters columns from the whole group and says which columns are hidden', async () => {
    const props = mount([
      row('r1', { owner: 'user-wang', city: 'North', note: '', qty: 1 }),
      row('r2', { owner: 'user-li', city: 'South', note: 'hello', qty: 1 }),
    ])
    await open()
    expect(headers()).toEqual(['#', 'Owner', 'City', 'Note', 'Qty'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('Showing 4 / 4 columns')
    await chooseColumns('filled')
    expect(headers()).toEqual(['#', 'Owner', 'City', 'Note', 'Qty'])
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, '王芳'); await nextTick()
    expect(headers()).toEqual(['#', 'Owner', 'City', 'Note', 'Qty'])
    expect(document.querySelector('[data-record-id="r2"]')).toBeNull()
    setValue(input, ''); await nextTick()
    props.records = [
      row('r1', { owner: 'user-wang', city: 'North', note: '', qty: 1 }),
      row('r2', { owner: 'user-li', city: 'South', note: '', qty: 1 }),
    ]
    await nextTick()
    await chooseColumns('filled')
    expect(headers()).toEqual(['#', 'Owner', 'City', 'Qty'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('Showing 3 / 4 columns, 1 hidden')
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).toBe('Note')
    await chooseColumns('different')
    expect(headers()).toEqual(['#', 'Owner', 'City'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('Showing 2 / 4 columns, 2 hidden')
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).toBe('Note, Qty')
    setValue(input, '王芳'); await nextTick()
    expect(headers()).toEqual(['#', 'Owner', 'City'])
    const finder = document.querySelector<HTMLInputElement>('[data-testid="batch-push-field-find"]')!
    setValue(finder, 'qty'); await nextTick()
    expect(headers()).toEqual(['#', 'Owner'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('3 hidden')
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).toBe('City, Note, Qty')
  })

  it('disables row-difference columns for a single record and leaves that mode when the group shrinks to one', async () => {
    const props = mount(pair())
    await open()
    expect((document.querySelector('option[value="different"]') as HTMLOptionElement).disabled).toBe(false)
    await chooseColumns('different')
    expect(headers()).toEqual(['#', 'Owner', 'City'])
    props.records = [pair()[0]!]
    await flush()
    expect((document.querySelector('select') as HTMLSelectElement).value).toBe('all')
    expect((document.querySelector('option[value="different"]') as HTMLOptionElement).disabled).toBe(true)
    expect(headers()).toEqual(['#', 'Owner', 'City', 'Note', 'Qty'])
    expect(document.body.textContent).toContain('Only one record')
  })

  it('shows at most 20 records down the page and asks for a narrower search', async () => {
    const records = Array.from({ length: 21 }, (_, index) => row(`r${index}`, { owner: 'user-wang', city: index === 0 ? 'Only' : 'North', note: '', qty: 1 }, false, `Row ${index}`))
    mount(records)
    await open()
    expect(document.querySelectorAll('tbody tr')).toHaveLength(21)
    const vertical = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Vertical')!
    vertical.click(); await nextTick()
    expect(document.querySelector('table')?.classList.contains('is-vertical')).toBe(true)
    expect(document.querySelectorAll('thead th')).toHaveLength(21)
    expect(document.querySelector('[data-testid="batch-push-vertical-limit"]')?.textContent).toContain('at most 20')
    expect(document.querySelector('[data-testid="batch-push-vertical-limit"]')?.textContent).toContain('21 match')
    expect(document.querySelectorAll('thead th')[1]?.textContent).toContain('1 · Only')
    expect(document.querySelectorAll('thead th')[20]?.textContent).toContain('20 · North')
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, 'Only'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-vertical-limit"]')).toBeNull()
    expect(document.querySelectorAll('thead th')).toHaveLength(2)
    expect(document.querySelectorAll('thead th')[1]?.textContent).toContain('1 · Only')
    const across = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Horizontal')!
    across.click(); await nextTick()
    expect(document.querySelector('table')?.classList.contains('is-vertical')).toBe(false)
    expect(document.querySelector('thead .is-rowhead')).not.toBeNull()
    expect(document.querySelector('thead .is-first')).not.toBeNull()
  })

  it('marks changed rows in words and can show only those rows', async () => {
    mount(pair())
    await open()
    const changed = document.querySelector('[data-record-id="r2"]')!
    expect(changed.classList.contains('is-changed')).toBe(true)
    expect(changed.textContent).toContain('Changed')
    expect(document.querySelector('[data-record-id="r1"]')?.textContent).not.toContain('Changed')
    const checkbox = document.querySelector<HTMLInputElement>('[data-testid="batch-push-changed-only"]')!
    checkbox.click(); await nextTick()
    expect(document.querySelector('[data-record-id="r1"]')).toBeNull()
    expect(document.querySelector('[data-record-id="r2"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('Matched 1 / 2')
    checkbox.click(); await nextTick()
    expect(document.querySelector('[data-record-id="r1"]')).not.toBeNull()
    app?.unmount()
    mount([row('r1', { owner: 'user-wang', city: 'North', note: '', qty: 1 })])
    await open()
    expect(document.querySelector('[data-testid="batch-push-changed-only"]')).toBeNull()
  })

  it('uses the Chinese review labels', async () => {
    useLocale().setLocale('zh')
    mount(pair())
    expect(document.querySelector('summary')?.textContent).toBe('查看记录明细')
    await open()
    expect(document.querySelector('[data-testid="batch-push-review-note"]')?.textContent).toBe('搜索只影响查看，不改变下推范围')
    const options = [...document.querySelectorAll('option')].map(option => option.textContent)
    expect(options).toEqual(['全部字段', '只看有内容的字段', '只看各行不同的字段'])
    expect(document.body.textContent).toContain('横排')
    expect(document.body.textContent).toContain('竖排')
    expect(document.body.textContent).toContain('只看已变化')
    expect(document.querySelector('[data-record-id="r2"]')?.textContent).toContain('已变化')
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('匹配 2 / 共 2 条')
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('显示 4 / 共 4 列')
  })

  it('says so when a search hit sits in a hidden field', async () => {
    mount([row('r1', { owner: 'user-wang', city: 'North', note: 'same', qty: 1 }), row('r2', { owner: 'user-li', city: 'South', note: 'same', qty: 1 })])
    await open()
    const hint = () => document.querySelector('[data-testid="batch-push-hidden-hit"]')
    setValue(document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!, 'same')
    await nextTick()
    expect(hint()).toBeNull()
    await chooseColumns('different')
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(hint()).not.toBeNull()
  })

  it('omits fields the batch window cannot fill and names them beside the column count', async () => {
    const nextFields: Field[] = [
      { id: 'city', name: 'City', type: 'string' },
      { id: 'look', name: 'Lookup A', type: 'lookup' },
      { id: 'roll', name: 'Rollup B', type: 'rollup' },
      { id: 'created', name: 'Created', type: 'createdTime' },
      { id: 'modified', name: 'Modified', type: 'modifiedTime' },
      { id: 'creator', name: 'Creator', type: 'createdBy' },
      { id: 'editor', name: 'Editor', type: 'modifiedBy' },
      { id: 'note', name: 'Note', type: 'string' },
    ]
    mount([
      row('r1', { city: 'North', look: 'secret-lookup', roll: 3, created: '2026-01-01T00:00:00.000Z', modified: '2026-01-02T00:00:00.000Z', creator: 'user-wang', editor: 'user-li', note: '' }),
      row('r2', { city: 'North', look: 'other-lookup', roll: 9, created: '2026-06-01T00:00:00.000Z', modified: '2026-06-02T00:00:00.000Z', creator: 'user-li', editor: 'user-wang', note: '' }),
    ], nextFields)
    await open()
    expect(headers()).toEqual(['#', 'City', 'Note'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.textContent).toContain('Showing 2 / 2 columns')
    expect(document.querySelector('[data-testid="batch-push-unavailable-fields"]')?.textContent).toBe('See these fields in the table: Lookup A, Rollup B, Created, Modified, Creator, Editor')
    const search = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(search, 'secret-lookup')
    await nextTick()
    expect(document.querySelector('[data-testid="batch-push-no-match"]')).not.toBeNull()
    setValue(search, '')
    await nextTick()
    await chooseColumns('filled')
    expect(headers()).toEqual(['#', 'City'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).toBe('Note')
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).not.toContain('Lookup A')
    await chooseColumns('different')
    expect(headers()).toEqual(['#', 'City'])
    expect(document.querySelector('[data-testid="batch-push-column-count"]')?.getAttribute('title')).toBe('Note')
    await chooseColumns('all')
    const finder = document.querySelector<HTMLInputElement>('[data-testid="batch-push-field-find"]')!
    setValue(finder, 'Lookup')
    await nextTick()
    expect(headers()).toEqual(['#', 'City'])
    expect(document.body.textContent).not.toContain('secret-lookup')
    useLocale().setLocale('zh')
    await nextTick()
    expect(document.querySelector('[data-testid="batch-push-unavailable-fields"]')?.textContent).toBe('以下字段请在表格中查看：Lookup A、Rollup B、Created、Modified、Creator、Editor')
  })

  it('names whether the field finder, the column mode, or both hid the match', async () => {
    mount([
      row('r1', { owner: 'user-wang', city: 'North', note: 'needle', qty: 1 }),
      row('r2', { owner: 'user-li', city: 'South', note: 'needle', qty: 2 }),
    ])
    await open()
    const hint = () => document.querySelector('[data-testid="batch-push-hidden-hit"]')
    const search = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    const finder = document.querySelector<HTMLInputElement>('[data-testid="batch-push-field-find"]')!
    setValue(search, 'needle')
    await nextTick()
    expect(hint()).toBeNull()
    setValue(finder, 'qty')
    await nextTick()
    expect(hint()?.textContent).toBe('Some records match in a hidden field. Clear Find a field to see it.')
    setValue(finder, '')
    await nextTick()
    await chooseColumns('different')
    expect(hint()?.textContent).toBe('Some records match in a hidden field. Choose All fields to see it.')
    setValue(finder, 'qty')
    await nextTick()
    expect(hint()?.textContent).toBe('Some records match in a hidden field. Choose All fields and clear Find a field to see it.')
    useLocale().setLocale('zh')
    await nextTick()
    expect(hint()?.textContent).toBe('部分记录的匹配内容在已隐藏的字段里，选「全部字段」并清空「查找字段」可查看。')
    setValue(finder, '')
    await nextTick()
    expect(hint()?.textContent).toBe('部分记录的匹配内容在已隐藏的字段里，选「全部字段」可查看。')
    await chooseColumns('all')
    setValue(finder, 'qty')
    await nextTick()
    expect(hint()?.textContent).toBe('部分记录的匹配内容在已隐藏的字段里，清空「查找字段」可查看。')
    // 「有内容」 shows this column by itself, so only the finder hides it.
    await chooseColumns('filled')
    expect(hint()?.textContent).toBe('部分记录的匹配内容在已隐藏的字段里，清空「查找字段」可查看。')
  })

  it('Escape clears a filled field finder first, and reaches the dialog only when it is empty', async () => {
    mount(pair())
    await open()
    const finder = document.querySelector<HTMLInputElement>('[data-testid="batch-push-field-find"]')!
    const seen: string[] = []
    const listen = (event: KeyboardEvent) => { seen.push(event.key) }
    document.body.addEventListener('keydown', listen)
    const escape = () => finder.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    setValue(finder, 'City'); await nextTick()
    escape(); await nextTick()
    expect(finder.value).toBe('')
    expect(seen).toEqual([])
    escape()
    expect(seen).toEqual(['Escape'])
    document.body.removeEventListener('keydown', listen)
  })
})
