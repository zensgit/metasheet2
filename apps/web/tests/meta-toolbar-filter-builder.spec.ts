import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import MetaToolbar from '../src/multitable/components/MetaToolbar.vue'
import type { FilterConjunction, FilterRule, FilterGroup, SortRule } from '../src/multitable/composables/useMultitableGrid'
import { isFilterGroup } from '../src/multitable/composables/useMultitableGrid'
import type { MetaField } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'

type ToolbarState = {
  fields: MetaField[]
  hiddenFieldIds: string[]
  sortRules: SortRule[]
  filterRules: FilterRule[]
  filterGroups: FilterGroup[]
  filterConjunction: FilterConjunction
  sortFilterDirty: boolean
}

let app: App<Element> | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  app?.unmount()
  app = null
  container?.remove()
  container = null
  // localeState is a module-level ref; the #1671 localStorage reinstall does
  // not reset it, so an explicit reset keeps the en-asserting tests above
  // independent of locale-mutating tests below.
  useLocale().setLocale('en')
})

function mountToolbar(initial: Partial<ToolbarState> = {}) {
  const state = reactive<ToolbarState>({
    fields: [
      {
        id: 'status',
        name: 'Status',
        type: 'select',
        options: [{ value: 'todo' }, { value: 'done' }],
      },
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'approved', name: 'Approved', type: 'boolean' },
    ],
    hiddenFieldIds: [],
    sortRules: [],
    filterRules: [],
    filterGroups: [],
    filterConjunction: 'and',
    sortFilterDirty: false,
    ...initial,
  })

  const applied = { count: 0 }
  const filterInvalidEvents: boolean[] = []
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    setup() {
      return () => h(MetaToolbar, {
        ...state,
        canCreateRecord: true,
        canExport: true,
        canUndo: false,
        canRedo: false,
        onAddFilter: (rule: FilterRule) => { state.filterRules.push(rule) },
        onUpdateFilter: (index: number, rule: FilterRule) => { state.filterRules[index] = rule },
        onRemoveFilter: (index: number) => { state.filterRules.splice(index, 1) },
        onClearFilters: () => {
          state.filterRules = []
          state.filterGroups = []
          state.filterConjunction = 'and'
        },
        onApplySortFilter: () => { applied.count += 1 },
        onFilterInvalid: (value: boolean) => { filterInvalidEvents.push(value) },
        onSetConjunction: (conjunction: FilterConjunction) => { state.filterConjunction = conjunction },
        onAddFilterGroup: (group: FilterGroup) => { state.filterGroups.push(group) },
        onUpdateFilterGroup: (index: number, group: FilterGroup) => { state.filterGroups[index] = group },
        onRemoveFilterGroup: (index: number) => { state.filterGroups.splice(index, 1) },
      })
    },
  })
  app.mount(container)
  return { state, container, applied, filterInvalidEvents }
}

// UI-P2-1c slice-5: the filter panel now renders inside MtPopover, which Teleports its content to
// `document.body` — a sibling of the toolbar's own mount container, not a descendant of it. So the
// panel must be looked up via `document`, not `root`, once it's open (the trigger button itself is
// still inside `root`).
async function openFilterPanel(root: HTMLElement): Promise<HTMLElement> {
  const button = Array.from(root.querySelectorAll('button'))
    .find((candidate) => candidate.textContent?.includes('Filter')) as HTMLButtonElement | undefined
  expect(button).toBeTruthy()
  button?.click()
  await nextTick()
  const panel = document.querySelector('.meta-toolbar__panel--filter') as HTMLElement | null
  expect(panel).toBeTruthy()
  return panel!
}

async function closeFilterPanel(root: HTMLElement): Promise<void> {
  const button = Array.from(root.querySelectorAll('button'))
    .find((candidate) => candidate.textContent?.includes('Filter')) as HTMLButtonElement | undefined
  expect(button).toBeTruthy()
  button?.click()
  await nextTick()
  expect(document.querySelector('.meta-toolbar__panel--filter')).toBeNull()
}

async function setSelectValue(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value
  select.dispatchEvent(new Event('change'))
  await nextTick()
}

async function typeInput(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

function applyButton(panel: HTMLElement): HTMLButtonElement {
  const button = panel.querySelector('.meta-toolbar__apply') as HTMLButtonElement | null
  expect(button).toBeTruthy()
  return button!
}

describe('MetaToolbar filter builder', () => {
  it('uses a select option dropdown and dirty apply copy for select filters', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'status', operator: 'is', value: 'todo' }],
      sortFilterDirty: true,
    })

    const panel = await openFilterPanel(root)
    const valueSelect = panel.querySelector('select[aria-label="Filter value"]') as HTMLSelectElement | null

    expect(valueSelect).toBeTruthy()
    expect(Array.from(valueSelect!.options).map((option) => option.value)).toEqual(['', 'todo', 'done'])
    expect(panel.textContent).toContain('select')
    expect(panel.textContent).toContain('Apply filter changes')
    expect(panel.textContent).toContain('Filter changes are staged until applied.')

    await setSelectValue(valueSelect!, 'done')

    expect(state.filterRules[0]).toEqual({ fieldId: 'status', operator: 'is', value: 'done' })
  })

  it('hides value input for empty operators and restores a typed value control when needed', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'amount', operator: 'greater', value: 5 }],
    })

    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement | null
    expect(panel.querySelector('input[aria-label="Filter value"]')?.getAttribute('type')).toBe('number')

    await setSelectValue(operatorSelect!, 'isEmpty')

    expect(state.filterRules[0]).toEqual({ fieldId: 'amount', operator: 'isEmpty', value: undefined })
    expect(panel.querySelector('[aria-label="Filter value"]')).toBeNull()
    expect(panel.textContent).toContain('no value needed')

    await setSelectValue(operatorSelect!, 'less')

    expect(state.filterRules[0]).toEqual({ fieldId: 'amount', operator: 'less', value: '' })
    expect(panel.querySelector('input[aria-label="Filter value"]')?.getAttribute('type')).toBe('number')
  })

  it('adds select and boolean filters with typed default values', async () => {
    const { state, container: root } = mountToolbar()

    const panel = await openFilterPanel(root)
    const addButton = Array.from(panel.querySelectorAll('button'))
      .find((candidate) => candidate.textContent?.includes('+ Add filter')) as HTMLButtonElement | undefined
    expect(addButton).toBeTruthy()

    addButton?.click()
    await nextTick()

    expect(state.filterRules[0]).toEqual({ fieldId: 'status', operator: 'is', value: 'todo' })

    const fieldSelect = panel.querySelector('select[aria-label="Filter field"]') as HTMLSelectElement | null
    await setSelectValue(fieldSelect!, 'approved')

    expect(state.filterRules[0]).toEqual({ fieldId: 'approved', operator: 'is', value: true })
    expect(panel.textContent).toContain('checkbox')
  })

  it('exposes is/contains for link fields (filter-by-link first cut) with a free-text value control', async () => {
    const { state, container: root } = mountToolbar({
      fields: [{ id: 'project', name: 'Project', type: 'link', property: { foreignSheetId: 'fs1' } } as MetaField],
      filterRules: [{ fieldId: 'project', operator: 'isEmpty', value: undefined }],
    })

    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement | null
    expect(operatorSelect).toBeTruthy()
    // first cut (design-lock D4): is / contains / isEmpty / isNotEmpty offered for a link field
    expect(Array.from(operatorSelect!.options).map((o) => o.value)).toEqual(['is', 'contains', 'isEmpty', 'isNotEmpty'])
    // isEmpty is a presence op → no value control rendered (raw presence)
    expect(panel.querySelector('[aria-label="Filter value"]')).toBeNull()

    // switch to contains → free-text input appears (no linked-record picker yet — D4 free-text first)
    await setSelectValue(operatorSelect!, 'contains')
    const valueInput = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement | null
    expect(valueInput).toBeTruthy()
    expect(valueInput!.getAttribute('type')).toBe('text')
    expect(state.filterRules[0]).toEqual({ fieldId: 'project', operator: 'contains', value: '' })

    // typing the linked record's display flows through unchanged (compared backend-side against the
    // permission-filtered display set)
    valueInput!.value = 'Acme'
    valueInput!.dispatchEvent(new Event('change'))
    await nextTick()
    expect(state.filterRules[0]).toEqual({ fieldId: 'project', operator: 'contains', value: 'Acme' })
  })

  it('treats future multiSelect fields as option-backed filters', async () => {
    const { state, container: root } = mountToolbar({
      fields: [
        {
          id: 'tags',
          name: 'Tags',
          type: 'multiSelect' as MetaField['type'],
          options: [{ value: 'urgent' }, { value: 'vip' }],
        },
      ],
      filterRules: [],
    })

    const panel = await openFilterPanel(root)
    const addButton = Array.from(panel.querySelectorAll('button'))
      .find((candidate) => candidate.textContent?.includes('+ Add filter')) as HTMLButtonElement | undefined
    expect(addButton).toBeTruthy()

    addButton?.click()
    await nextTick()

    expect(state.filterRules[0]).toEqual({ fieldId: 'tags', operator: 'contains', value: 'urgent' })
    expect(panel.textContent).toContain('multi-select')

    const valueSelect = panel.querySelector('select[aria-label="Filter value"]') as HTMLSelectElement | null
    expect(valueSelect).toBeTruthy()
    expect(Array.from(valueSelect!.options).map((option) => option.value)).toEqual(['', 'urgent', 'vip'])
  })

  // 2b: nested condition groups — "+ Add condition group" + rendering a hydrated group
  it('emits add-filter-group with a seeded one-condition group when "Add condition group" is clicked', async () => {
    const { state, container: root } = mountToolbar()
    const panel = await openFilterPanel(root)
    const addGroup = panel.querySelector('[data-add-filter-group="true"]') as HTMLButtonElement | null
    expect(addGroup).toBeTruthy()
    addGroup!.click()
    await nextTick()
    expect(state.filterGroups.length).toBe(1)
    expect(state.filterGroups[0].conjunction).toBe('and')
    expect(state.filterGroups[0].conditions.length).toBe(1)
    expect(isFilterGroup(state.filterGroups[0].conditions[0])).toBe(false) // seeded leaf
  })

  it('renders a hydrated root subgroup as a recursive MetaFilterGroup', async () => {
    const { container: root } = mountToolbar({
      filterGroups: [{ conjunction: 'or', conditions: [{ fieldId: 'status', operator: 'is', value: 'todo' }] }],
    })
    const panel = await openFilterPanel(root)
    expect(panel.querySelector('.meta-filter-group')).toBeTruthy()
    expect(panel.querySelector('select[data-filter-group-conjunction="true"]')).toBeTruthy()
  })
})

async function openFilterPanelI18n(root: HTMLElement): Promise<HTMLElement> {
  const button = Array.from(root.querySelectorAll('.meta-toolbar__left button'))
    .find((b) => /Filter|筛选/.test(b.textContent ?? '')) as HTMLButtonElement | undefined
  expect(button).toBeTruthy()
  button?.click()
  await nextTick()
  // Teleported by MtPopover to document.body (see openFilterPanel above) — look up via document.
  const panel = document.querySelector('.meta-toolbar__panel--filter') as HTMLElement | null
  expect(panel).toBeTruthy()
  return panel!
}

describe('MetaToolbar i18n', () => {
  // mountToolbar() passes canCreateRecord:true + canExport:true, so the
  // capability-gated Import / Export / New Record controls render — this is
  // why the zh assertions for `导出 CSV` / `+ 新建记录` are reachable
  // (MD §7.2 capability-gating note).
  it('renders zh-CN toolbar chrome when locale is zh-CN', () => {
    useLocale().setLocale('zh-CN')
    const { container: root } = mountToolbar()
    const text = root.textContent ?? ''
    for (const zh of ['字段', '排序', '筛选', '分组', '导出 CSV', '+ 新建记录']) {
      expect(text).toContain(zh)
    }
    expect(text).not.toContain('Fields')
    expect(text).not.toContain('+ New Record')
    expect(root.querySelector('[role="toolbar"]')?.getAttribute('aria-label')).toBe('表格工具栏')
    // search copy lives in attributes, not textContent — assert on the node.
    const search = root.querySelector('.meta-toolbar__search-input') as HTMLInputElement
    expect(search.getAttribute('placeholder')).toBe('搜索记录...')
    expect(search.getAttribute('aria-label')).toBe('搜索记录')
  })

  it('renders English toolbar chrome when locale is en', () => {
    useLocale().setLocale('en')
    const { container: root } = mountToolbar()
    const text = root.textContent ?? ''
    for (const en of ['Fields', 'Sort', 'Filter', 'Group', 'Export CSV', '+ New Record']) {
      expect(text).toContain(en)
    }
    expect(text).not.toContain('字段')
    const search = root.querySelector('.meta-toolbar__search-input') as HTMLInputElement
    expect(search.getAttribute('placeholder')).toBe('Search records...')
  })

  it('localizes the filter panel conjunction / options / type labels in zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const { container: root } = mountToolbar({
      filterRules: [
        { fieldId: 'status', operator: 'is', value: 'todo' },
        { fieldId: 'approved', operator: 'is', value: true },
      ],
      filterConjunction: 'and',
    })
    const panel = await openFilterPanelI18n(root)
    const text = panel.textContent ?? ''
    expect(text).toContain('当')             // Where (filterRules.length > 1)
    expect(text).toContain('全部')           // all (conjunction option)
    expect(text).toContain('条件匹配')       // conditions match
    expect(text).toContain('已勾选 / true')  // boolean option keeps literal token
    expect(text).toContain('未勾选 / false')
    expect(text).toContain('+ 添加筛选')     // + Add filter
    expect(text).toContain('全部清除')       // Clear all
    expect(text).toContain('单选')           // F2: select field-type label localized
    expect(text).toContain('复选框')         // F2: boolean field-type label localized
    // F4: filter-control aria labels localized
    expect(panel.querySelector('select[aria-label="筛选字段"]')).toBeTruthy()
    expect(panel.querySelector('select[aria-label="筛选运算符"]')).toBeTruthy()
    expect(text).not.toContain('conditions match')
  })

  it('localizes dirty apply copy in zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const { container: root } = mountToolbar({
      filterRules: [{ fieldId: 'status', operator: 'is', value: 'todo' }],
      sortFilterDirty: true,
    })
    const panel = await openFilterPanelI18n(root)
    expect(panel.textContent).toContain('应用筛选更改')
    expect(panel.textContent).toContain('筛选更改将在应用后生效。')
    expect(panel.textContent).not.toContain('Apply filter changes')
  })

  // 2a: isAnyOf/isNoneOf user-usable via a multi-select value control
  it('offers isAnyOf/isNoneOf for select fields', async () => {
    const { container: root } = mountToolbar({
      filterRules: [{ fieldId: 'status', operator: 'is', value: 'todo' }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    const ops = Array.from(operatorSelect.options).map((o) => o.value)
    expect(ops).toContain('isAnyOf')
    expect(ops).toContain('isNoneOf')
  })

  it('renders a multi-select for isAnyOf and emits an ARRAY value', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'status', operator: 'isAnyOf', value: [] }],
    })
    const panel = await openFilterPanel(root)
    const multi = panel.querySelector('select[data-filter-multi-value="true"]') as HTMLSelectElement | null
    expect(multi).toBeTruthy()
    expect(multi!.multiple).toBe(true)
    expect(Array.from(multi!.options).map((o) => o.value)).toEqual(['todo', 'done'])
    multi!.options[0].selected = true
    multi!.options[1].selected = true
    multi!.dispatchEvent(new Event('change'))
    await nextTick()
    expect(state.filterRules[0]).toEqual({ fieldId: 'status', operator: 'isAnyOf', value: ['todo', 'done'] })
  })

  it('switching to isAnyOf seeds an empty ARRAY value (not a scalar)', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'status', operator: 'is', value: 'todo' }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    await setSelectValue(operatorSelect, 'isAnyOf')
    expect(state.filterRules[0]).toEqual({ fieldId: 'status', operator: 'isAnyOf', value: [] })
  })

  // 2a: between — two-bound value control on numeric fields
  it('offers between for numeric fields and renders two-bound inputs emitting a [min,max] array', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'amount', operator: 'between', value: [] }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    expect(Array.from(operatorSelect.options).map((o) => o.value)).toContain('between')
    const minInput = panel.querySelector('input[data-filter-between-min="true"]') as HTMLInputElement | null
    const maxInput = panel.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement | null
    expect(minInput).toBeTruthy()
    expect(maxInput).toBeTruthy()
    minInput!.value = '10'
    minInput!.dispatchEvent(new Event('change'))
    await nextTick()
    maxInput!.value = '20'
    maxInput!.dispatchEvent(new Event('change'))
    await nextTick()
    expect(state.filterRules[0]).toEqual({ fieldId: 'amount', operator: 'between', value: ['10', '20'] })
  })

  it('switching to between seeds an empty array (two-bound, not scalar)', async () => {
    const { state, container: root } = mountToolbar({
      filterRules: [{ fieldId: 'amount', operator: 'greater', value: 5 }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    await setSelectValue(operatorSelect, 'between')
    expect(state.filterRules[0]).toEqual({ fieldId: 'amount', operator: 'between', value: [] })
  })

  // 2a: relative-date operators — date fields only (mirrors backend evaluateRelativeDateOp).
  const DATE_FIELD: MetaField[] = [{ id: 'due', name: 'Due', type: 'date' }]

  it('offers relative-date operators for date fields (valueless + N-window)', async () => {
    const { container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '' }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    const ops = Array.from(operatorSelect.options).map((o) => o.value)
    for (const op of ['isToday', 'isYesterday', 'isTomorrow', 'isThisWeek', 'isThisMonth', 'isOverdue', 'isLastNDays', 'isNextNDays']) {
      expect(ops).toContain(op)
    }
  })

  it('hides the value control for valueless relative-date operators (isToday)', async () => {
    const { container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'isToday', value: undefined }],
    })
    const panel = await openFilterPanel(root)
    expect(panel.querySelector('.meta-toolbar__filter-empty-hint')).toBeTruthy()
    expect(panel.querySelector('input[data-filter-ndays="true"]')).toBeNull()
    expect(panel.querySelector('input.meta-toolbar__filter-value')).toBeNull()
  })

  it('switching to a valueless relative-date op clears the value (no control)', async () => {
    const { state, container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-01-01' }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    await setSelectValue(operatorSelect, 'isThisWeek')
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'isThisWeek', value: undefined })
  })

  it('renders a positive-integer input for isLastNDays and emits a NUMERIC N', async () => {
    const { state, container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'isLastNDays', value: 7 }],
    })
    const panel = await openFilterPanel(root)
    const nDaysInput = panel.querySelector('input[data-filter-ndays="true"]') as HTMLInputElement | null
    expect(nDaysInput).toBeTruthy()
    expect(nDaysInput!.type).toBe('number')
    expect(nDaysInput!.value).toBe('7')
    expect(panel.querySelector<HTMLButtonElement>('.meta-toolbar__apply')!.disabled).toBe(false)
    nDaysInput!.value = '14'
    nDaysInput!.dispatchEvent(new Event('change'))
    await nextTick()
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'isLastNDays', value: 14 })
    expect(panel.querySelector<HTMLButtonElement>('.meta-toolbar__apply')!.disabled).toBe(false)
  })

  it('switching to isNextNDays seeds a usable default window (N=7, not empty)', async () => {
    const { state, container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-01-01' }],
    })
    const panel = await openFilterPanel(root)
    const operatorSelect = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    await setSelectValue(operatorSelect, 'isNextNDays')
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'isNextNDays', value: 7 })
  })

  it('clearing the N-window input emits an empty (incomplete) window', async () => {
    const { state, container: root } = mountToolbar({
      fields: DATE_FIELD,
      filterRules: [{ fieldId: 'due', operator: 'isLastNDays', value: 7 }],
    })
    const panel = await openFilterPanel(root)
    const nDaysInput = panel.querySelector('input[data-filter-ndays="true"]') as HTMLInputElement
    nDaysInput.value = ''
    nDaysInput.dispatchEvent(new Event('change'))
    await nextTick()
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'isLastNDays', value: '' })
  })
})


describe('MetaToolbar D4 date filters', () => {
  const dateFields: MetaField[] = [
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'amount', name: 'Amount', type: 'number' },
  ]

  it('uses the real date input and calendar without closing the outer filter panel', async () => {
    const { state, container: root } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(input.type).toBe('text')
    expect(panel.querySelector('[data-ms-date-button]')).toBeTruthy()

    await typeInput(input, '20261225')
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'is', value: '2026-12-25' })
    expect(input.value).toBe('2026-12-25')

    input.click()
    await nextTick()
    const popup = panel.querySelector('[data-ms-date-popup]') as HTMLElement
    expect(popup).toBeTruthy()
    const nextMonth = popup.querySelector('[aria-label="Next month"]') as HTMLButtonElement
    nextMonth.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    nextMonth.click()
    await nextTick()
    expect(panel.isConnected).toBe(true)
    expect(panel.querySelector('[data-ms-date-popup]')).toBeTruthy()
    expect(state.filterRules[0].value).toBe('2026-12-25')

    ;(popup.querySelector('[data-date="2027-01-15"]') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterRules[0].value).toBe('2027-01-15')
    expect(panel.querySelector('[data-ms-date-popup]')).toBeNull()
    expect(panel.isConnected).toBe(true)
  })

  it('blocks an invalid date draft and Enter without replacing the last valid value, then applies a correction', async () => {
    const { state, container: root, applied } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement

    await typeInput(input, '20270229')
    expect(input.value).toBe('20270229')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(state.filterRules[0].value).toBe('2026-12-24')
    expect(applyButton(panel).disabled).toBe(true)
    expect(applyButton(panel).getAttribute('aria-describedby')).toBeTruthy()
    expect(panel.querySelector('.meta-toolbar__filter-invalid')?.textContent).toContain('Correct the invalid date')

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    input.dispatchEvent(enter)
    await nextTick()
    expect(enter.defaultPrevented).toBe(true)
    expect(panel.querySelector('[data-ms-date-error]')?.textContent).toContain('Date is not valid')
    applyButton(panel).click()
    expect(applied.count).toBe(0)
    expect(state.filterRules[0].value).toBe('2026-12-24')

    await typeInput(input, '20280229')
    expect(state.filterRules[0].value).toBe('2028-02-29')
    expect(applyButton(panel).disabled).toBe(false)
    applyButton(panel).click()
    expect(applied.count).toBe(1)
  })

  it('clears invalid drafts when the operator, field, or external view rule changes', async () => {
    const { state, container: root } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    const panel = await openFilterPanel(root)
    const operator = panel.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    const field = panel.querySelector('select[aria-label="Filter field"]') as HTMLSelectElement
    let input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement

    await typeInput(input, '2027-02-29')
    expect(applyButton(panel).disabled).toBe(true)
    await setSelectValue(operator, 'isEmpty')
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'isEmpty', value: undefined })
    expect(applyButton(panel).disabled).toBe(false)
    await setSelectValue(operator, 'is')
    input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(input.value).toBe('')

    await typeInput(input, '2027-02-29')
    await setSelectValue(field, 'amount')
    expect(state.filterRules[0].fieldId).toBe('amount')
    expect(applyButton(panel).disabled).toBe(false)

    await setSelectValue(field, 'due')
    input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    await typeInput(input, '20261225')
    await typeInput(input, '20270229')
    expect(applyButton(panel).disabled).toBe(true)
    state.filterRules = [{ fieldId: 'due', operator: 'is', value: '2026-12-25' }]
    await nextTick()
    await nextTick()
    input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(input.value).toBe('2026-12-25')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(applyButton(panel).disabled).toBe(false)
  })

  it.each([
    ['date', '2026-12-24', '2027-02-29'],
    ['dateTime', '2026-12-24T01:00:00.000Z', 'whenever'],
  ] as const)('keeps invalid %s text blocked across comparisons', async (type, value, draft) => {
    const { container: root, applied } = mountToolbar({
      fields: [{ id: 'due', name: 'Due', type }],
      filterRules: [{ fieldId: 'due', operator: 'is', value }],
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector<HTMLInputElement>('input[aria-label="Filter value"]')!
    await typeInput(input, draft)
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await setSelectValue(panel.querySelector<HTMLSelectElement>('select[aria-label="Filter operator"]')!, 'greater')
    expect(input.value).toBe(draft)
    expect(applyButton(panel).disabled).toBe(true)
    applyButton(panel).click()
    expect(applied.count).toBe(0)
  })

  it('requires a time on edit even when a historical bare date could be read as midnight', async () => {
    const { container: root } = mountToolbar({
      fields: [{ id: 'due', name: 'Due', type: 'dateTime' }],
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector<HTMLInputElement>('input[data-filter-datetime]')!
    expect(applyButton(panel).disabled).toBe(false)
    for (const draft of ['whenever', '2026-09-24', '2026-09-24 08:15']) {
      await typeInput(input, draft)
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await nextTick()
      expect(applyButton(panel).disabled, draft).toBe(!draft.includes(':'))
    }
  })

  it('checks relative days as positive integers and never reuses them as a calendar date', async () => {
    const { state, container: root } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'isLastNDays', value: 7 }],
    })
    const panel = await openFilterPanel(root)
    const count = panel.querySelector<HTMLInputElement>('[data-filter-ndays]')!
    for (const value of ['0', '1.5', '7']) {
      count.value = value
      count.dispatchEvent(new Event('change', { bubbles: true }))
      await nextTick()
      expect(applyButton(panel).disabled, value).toBe(value !== '7')
    }
    await setSelectValue(panel.querySelector<HTMLSelectElement>('select[aria-label="Filter operator"]')!, 'is')
    expect(state.filterRules[0]).toEqual({ fieldId: 'due', operator: 'is', value: '' })
    expect(panel.querySelector<HTMLInputElement>('[data-ms-date] input')!.value).toBe('')
  })

  it('resets apply blocking after removing an invalid row or clearing all filters', async () => {
    const { state, container: root, applied } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
      sortFilterDirty: true,
    })
    const panel = await openFilterPanel(root)
    let input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    await typeInput(input, '20270229')
    ;(panel.querySelector('.meta-toolbar__filter-rule .meta-toolbar__remove') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterRules).toEqual([])
    expect(applyButton(panel).disabled).toBe(false)

    state.filterRules.push({ fieldId: 'due', operator: 'is', value: '2026-12-24' })
    await nextTick()
    input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    await typeInput(input, '20270229')
    expect(applyButton(panel).disabled).toBe(true)
    ;(panel.querySelector('.meta-toolbar__add--danger') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterRules).toEqual([])
    expect(applyButton(panel).disabled).toBe(false)
    applyButton(panel).click()
    expect(applied.count).toBe(1)
  })

  it('uses ordered date-range endpoints and blocks invalid or reversed drafts', async () => {
    const { state, container: root } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'between', value: ['2026-12-01', '2026-12-31'] }],
    })
    const panel = await openFilterPanel(root)
    const start = panel.querySelector('input[data-filter-between-min="true"]') as HTMLInputElement
    const end = panel.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement
    expect(start.type).toBe('text')
    expect(end.type).toBe('text')
    expect(panel.querySelectorAll('[data-ms-date-button]').length).toBe(2)

    await typeInput(start, '20261220')
    expect(state.filterRules[0].value).toEqual(['2026-12-20', '2026-12-31'])
    await typeInput(end, '20270229')
    expect(state.filterRules[0].value).toEqual(['2026-12-20', '2026-12-31'])
    expect(applyButton(panel).disabled).toBe(true)

    await typeInput(end, '20261201')
    expect(state.filterRules[0].value).toEqual(['2026-12-20', '2026-12-01'])
    expect(applyButton(panel).disabled).toBe(true)
    expect(panel.querySelector('.ms-date-range-picker__error')?.textContent).toContain('before start')

    await typeInput(end, '20270103')
    expect(state.filterRules[0].value).toEqual(['2026-12-20', '2027-01-03'])
    expect(applyButton(panel).disabled).toBe(false)
  })

  it('keeps business-timezone UTC conversion and blocks invalid date-time drafts with an accessible error', async () => {
    const fields: MetaField[] = [{ id: 'when', name: 'When', type: 'dateTime', property: { timezone: 'Asia/Kathmandu' } }]
    const { state, container: root, applied } = mountToolbar({
      fields,
      filterRules: [{ fieldId: 'when', operator: 'is', value: '2026-09-24T01:00:00.000Z' }],
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement
    expect(input.value).toBe('2026-09-24 06:45')

    input.value = '2026-09-25 08:00'
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.filterRules[0].value).toBe('2026-09-25T02:15:00.000Z')

    input.value = 'whenever'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.filterRules[0].value).toBe('2026-09-25T02:15:00.000Z')
    expect(applyButton(panel).disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.filterRules[0].value).toBe('whenever')
    expect(panel.querySelector('input[data-filter-datetime="true"]')).toBe(input)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBeTruthy()
    expect(panel.querySelector('.meta-toolbar__filter-error')?.textContent).toContain('Invalid date and time')
    expect(applyButton(panel).disabled).toBe(true)
    applyButton(panel).click()
    expect(applied.count).toBe(0)

    input.value = '2026-09-26 09:30'
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.filterRules[0].value).toBe('2026-09-26T03:45:00.000Z')
    expect(applyButton(panel).disabled).toBe(false)

    input.value = ''
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.filterRules[0].value).toBe('')
    expect(applyButton(panel).disabled).toBe(false)
  })

  it('picks a business-zone wall clock on calendar confirmation without closing the outer filter', async () => {
    const fields: MetaField[] = [{ id: 'when', name: 'When', type: 'dateTime', property: { timezone: 'Asia/Kathmandu' } }]
    const { state, container: root, applied } = mountToolbar({
      fields,
      filterRules: [{ fieldId: 'when', operator: 'is', value: '2026-09-24T01:00:00.000Z' }],
    })
    const panel = await openFilterPanel(root)
    const trigger = panel.querySelector('[data-meta-datetime-picker-trigger]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    trigger.click()
    await nextTick()
    await nextTick()
    const picker = document.querySelector('[data-meta-datetime-picker-panel]') as HTMLElement
    expect(picker).toBeTruthy()
    expect((picker.querySelector('.ms-time-picker input') as HTMLInputElement).value).toBe('06:45')

    const day = picker.querySelector('[data-date="2026-09-25"]') as HTMLButtonElement
    day.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    day.click()
    await nextTick()
    expect(state.filterRules[0].value).toBe('2026-09-24T01:00:00.000Z')
    expect(panel.isConnected).toBe(true)
    expect(applied.count).toBe(0)

    ;(picker.querySelector('[data-meta-datetime-picker-confirm]') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterRules[0].value).toBe('2026-09-25T01:00:00.000Z')
    expect((panel.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement).value).toBe('2026-09-25 06:45')
    expect(document.querySelector('[data-meta-datetime-picker-panel]')).toBeNull()
    expect(panel.isConnected).toBe(true)
    applyButton(panel).click()
    expect(applied.count).toBe(1)
  })

  it('propagates invalid drafts through nested groups and resets after group removal', async () => {
    const { state, container: root } = mountToolbar({
      fields: dateFields,
      filterGroups: [{
        conjunction: 'and',
        conditions: [{ conjunction: 'or', conditions: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }] }],
      }],
      sortFilterDirty: true,
    })
    const panel = await openFilterPanel(root)
    const input = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    await typeInput(input, '20270229')
    expect(applyButton(panel).disabled).toBe(true)

    await typeInput(input, '20280229')
    const nested = state.filterGroups[0].conditions[0] as FilterGroup
    expect(nested.conditions[0]).toEqual({ fieldId: 'due', operator: 'is', value: '2028-02-29' })
    expect(applyButton(panel).disabled).toBe(false)

    await typeInput(input, '20270229')
    expect(applyButton(panel).disabled).toBe(true)
    ;(panel.querySelector('[data-filter-group-remove="true"]') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterGroups).toEqual([])
    expect(applyButton(panel).disabled).toBe(false)
  })

  it('shows bilingual invalid-date feedback in zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const { container: root } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    const panel = await openFilterPanelI18n(root)
    const input = panel.querySelector('input[aria-label="筛选值"]') as HTMLInputElement
    await typeInput(input, '20270229')
    expect(applyButton(panel).disabled).toBe(true)
    expect(panel.querySelector('.meta-toolbar__filter-invalid')?.textContent).toContain('请先修正无效日期或时间')

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await nextTick()
    expect(panel.querySelector('[data-ms-date-error]')?.textContent).toContain('日期无效')
    await typeInput(input, '20280229')
    expect(applyButton(panel).disabled).toBe(false)
  })

  it('restores an invalid date across close and keeps the following row mounted when a prior row is removed', async () => {
    const { state, container: root, filterInvalidEvents } = mountToolbar({
      fields: dateFields,
      filterRules: [
        { fieldId: 'due', operator: 'is', value: '2026-12-20' },
        { fieldId: 'due', operator: 'is', value: '2026-12-24' },
      ],
    })
    let panel = await openFilterPanel(root)
    const second = panel.querySelectorAll('input[aria-label="Filter value"]')[1] as HTMLInputElement
    await typeInput(second, '20270229')
    expect(filterInvalidEvents.at(-1)).toBe(true)

    await closeFilterPanel(root)
    expect(filterInvalidEvents.at(-1)).toBe(true)
    panel = await openFilterPanel(root)
    await nextTick()
    const restored = panel.querySelectorAll('input[aria-label="Filter value"]')[1] as HTMLInputElement
    expect(restored.value).toBe('20270229')
    expect(restored.getAttribute('aria-invalid')).toBe('true')
    expect(applyButton(panel).disabled).toBe(true)

    ;(panel.querySelector('.meta-toolbar__filter-rule .meta-toolbar__remove') as HTMLButtonElement).click()
    await nextTick()
    expect(state.filterRules.length).toBe(1)
    const remaining = panel.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(remaining).toBe(restored)
    expect(remaining.value).toBe('20270229')
    expect(filterInvalidEvents.at(-1)).toBe(true)

    await typeInput(remaining, '20280229')
    expect(state.filterRules[0].value).toBe('2028-02-29')
    expect(filterInvalidEvents.at(-1)).toBe(false)
    expect(applyButton(panel).disabled).toBe(false)
  })

  it('does not restore a cancelled nested date on the next open', async () => {
    const { container: root, filterInvalidEvents } = mountToolbar({
      fields: dateFields,
      filterGroups: [{
        conjunction: 'and',
        conditions: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
      }],
    })
    const getInput = (panel: HTMLElement) => panel.querySelector<HTMLInputElement>('input[aria-label="Filter value"]')!
    const panel = await openFilterPanel(root)
    await typeInput(getInput(panel), '20270229')
    await closeFilterPanel(root)
    const restored = getInput(await openFilterPanel(root))
    await nextTick()
    expect(restored.value).toBe('20270229')
    restored.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(restored.value).toBe('2026-12-24')
    expect(filterInvalidEvents.at(-1)).toBe(false)
    await closeFilterPanel(root)
    const accepted = getInput(await openFilterPanel(root))
    await nextTick()
    expect(accepted.value).toBe('2026-12-24')
    expect(filterInvalidEvents.at(-1)).toBe(false)
  })

  it('restores an uncommitted nested date-time draft and its error across close', async () => {
    const fields: MetaField[] = [{ id: 'when', name: 'When', type: 'dateTime', property: { timezone: 'Asia/Kathmandu' } }]
    const { state, container: root, filterInvalidEvents } = mountToolbar({
      fields,
      filterGroups: [{
        conjunction: 'and',
        conditions: [{ fieldId: 'when', operator: 'is', value: '2026-09-24T01:00:00.000Z' }],
      }],
    })
    let panel = await openFilterPanel(root)
    const input = panel.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement
    input.value = 'whenever'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(filterInvalidEvents.at(-1)).toBe(true)

    await closeFilterPanel(root)
    panel = await openFilterPanel(root)
    await nextTick()
    const restored = panel.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement
    expect(restored.value).toBe('whenever')
    expect(restored.getAttribute('aria-invalid')).toBe('true')
    expect(panel.querySelector('.meta-toolbar__filter-error')?.textContent).toContain('Invalid date and time')
    expect(applyButton(panel).disabled).toBe(true)
    expect(state.filterGroups[0].conditions[0]).toEqual({ fieldId: 'when', operator: 'is', value: '2026-09-24T01:00:00.000Z' })

    restored.value = '2026-09-25 08:00'
    restored.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.filterGroups[0].conditions[0]).toEqual({ fieldId: 'when', operator: 'is', value: '2026-09-25T02:15:00.000Z' })
    expect(filterInvalidEvents.at(-1)).toBe(false)
  })

  it('restores invalid range endpoints across close without emitting a replacement value', async () => {
    const { state, container: root, filterInvalidEvents } = mountToolbar({
      fields: dateFields,
      filterRules: [{ fieldId: 'due', operator: 'between', value: ['2026-12-01', '2026-12-31'] }],
    })
    let panel = await openFilterPanel(root)
    const end = panel.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement
    await typeInput(end, '20270229')
    await closeFilterPanel(root)

    panel = await openFilterPanel(root)
    await nextTick()
    const start = panel.querySelector('input[data-filter-between-min="true"]') as HTMLInputElement
    const restoredEnd = panel.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement
    expect(start.value).toBe('2026-12-01')
    expect(restoredEnd.value).toBe('20270229')
    expect(restoredEnd.getAttribute('aria-invalid')).toBe('true')
    expect(state.filterRules[0].value).toEqual(['2026-12-01', '2026-12-31'])
    expect(applyButton(panel).disabled).toBe(true)

    await typeInput(restoredEnd, '20270103')
    expect(state.filterRules[0].value).toEqual(['2026-12-01', '2027-01-03'])
    expect(filterInvalidEvents.at(-1)).toBe(false)
  })
})
