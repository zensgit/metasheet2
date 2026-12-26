import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import MetaFilterGroup from '../src/multitable/components/MetaFilterGroup.vue'
import { MAX_FILTER_DEPTH, isFilterGroup, type FilterGroup } from '../src/multitable/composables/useMultitableGrid'
import type { MetaField } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'

const FIELDS: MetaField[] = [
  { id: 'status', name: 'Status', type: 'select', options: [{ value: 'todo' }, { value: 'done' }] },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'due', name: 'Due', type: 'date' },
  { id: 'when', name: 'When', type: 'dateTime', property: { timezone: 'Asia/Kathmandu' } },
]

let app: App<Element> | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  app?.unmount(); app = null
  container?.remove(); container = null
  useLocale().setLocale('en')
})

function mountGroup(group: FilterGroup, depth = 1) {
  const state = reactive<{ current: FilterGroup; emitted: FilterGroup | null; removed: boolean; invalid: boolean | null }>({
    current: group,
    emitted: null,
    removed: false,
    invalid: null,
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    setup() {
      return () => h(MetaFilterGroup, {
        modelValue: state.current,
        fields: FIELDS,
        depth,
        removable: true,
        'onUpdate:modelValue': (g: FilterGroup) => { state.emitted = g; state.current = g },
        onRemove: () => { state.removed = true },
        onInvalid: (value: boolean) => { state.invalid = value },
      })
    },
  })
  app.mount(container)
  return { state, root: container }
}

describe('MetaFilterGroup (recursive nested-group editor)', () => {
  it('renders the conjunction, a condition row, and add-condition/add-group actions', () => {
    const { root } = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] })
    expect(root.querySelector('select[data-filter-group-conjunction="true"]')).toBeTruthy()
    expect(root.querySelector('.meta-toolbar__filter-rule')).toBeTruthy() // the leaf row (MetaFilterConditionRow)
    expect(root.querySelector('[data-filter-group-add-condition="true"]')).toBeTruthy()
    expect(root.querySelector('[data-filter-group-add-group="true"]')).toBeTruthy()
  })

  it('add-condition appends a seeded leaf and emits the updated group', async () => {
    const { state, root } = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] })
    ;(root.querySelector('[data-filter-group-add-condition="true"]') as HTMLButtonElement).click()
    await nextTick()
    expect(state.emitted?.conditions.length).toBe(2)
    expect(isFilterGroup(state.emitted!.conditions[1])).toBe(false) // a leaf
  })

  it('add-group appends a nested group (with one seeded condition) and emits', async () => {
    const { state, root } = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] })
    ;(root.querySelector('[data-filter-group-add-group="true"]') as HTMLButtonElement).click()
    await nextTick()
    expect(state.emitted?.conditions.length).toBe(2)
    const added = state.emitted!.conditions[1]
    expect(isFilterGroup(added)).toBe(true)
    expect((added as FilterGroup).conditions.length).toBe(1)
  })

  it('changing the conjunction emits the new conjunction, preserving conditions', async () => {
    const { state, root } = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] })
    const sel = root.querySelector('select[data-filter-group-conjunction="true"]') as HTMLSelectElement
    sel.value = 'or'; sel.dispatchEvent(new Event('change')); await nextTick()
    expect(state.emitted).toEqual({ conjunction: 'or', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] })
  })

  it('removing a child emits the group without it', async () => {
    const { state, root } = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }, { fieldId: 'status', operator: 'is', value: 'todo' }] })
    ;(root.querySelector('.meta-toolbar__filter-rule .meta-toolbar__remove') as HTMLButtonElement).click()
    await nextTick()
    expect(state.emitted?.conditions.map((c) => (isFilterGroup(c) ? 'g' : c.fieldId))).toEqual(['status'])
  })

  it('renders nested subgroups recursively', () => {
    const { root } = mountGroup({
      conjunction: 'and',
      conditions: [
        { fieldId: 'amount', operator: 'is', value: 1 },
        { conjunction: 'or', conditions: [{ fieldId: 'status', operator: 'is', value: 'todo' }] },
      ],
    })
    // outer group + one nested group = two .meta-filter-group elements
    expect(root.querySelectorAll('.meta-filter-group').length).toBe(2)
  })

  it('hides add-group at the backend depth cap (no UI authoring of a filter the server would reject)', () => {
    const deep = mountGroup({ conjunction: 'and', conditions: [{ fieldId: 'amount', operator: 'is', value: 1 }] }, MAX_FILTER_DEPTH - 1)
    expect(deep.root.querySelector('[data-filter-group-add-group="true"]')).toBeNull() // depth+1 === MAX → capped
    expect(deep.root.querySelector('[data-filter-group-add-condition="true"]')).toBeTruthy() // conditions still allowed
  })

  it('reports a real invalid date draft, clears it on correction, and resets on an external rule replacement', async () => {
    const { state, root } = mountGroup({
      conjunction: 'and',
      conditions: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }],
    })
    let input = root.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    input.value = '20270229'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)
    expect(state.current.conditions[0]).toEqual({ fieldId: 'due', operator: 'is', value: '2026-12-24' })
    expect(state.emitted).toBeNull()

    input.value = '20280229'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(false)
    expect(state.current.conditions[0]).toEqual({ fieldId: 'due', operator: 'is', value: '2028-02-29' })

    input = root.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    input.value = '20270229'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)
    state.current = { conjunction: 'and', conditions: [{ fieldId: 'due', operator: 'is', value: '2028-02-29' }] }
    await nextTick()
    await nextTick()
    input = root.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(input.value).toBe('2028-02-29')
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(state.invalid).toBe(false)
  })

  it('propagates nested invalid dates and clears them on operator switch or child removal', async () => {
    const { state, root } = mountGroup({
      conjunction: 'and',
      conditions: [
        { fieldId: 'amount', operator: 'is', value: 1 },
        { conjunction: 'or', conditions: [{ fieldId: 'due', operator: 'is', value: '2026-12-24' }] },
      ],
    })
    const nested = root.querySelector('.meta-filter-group .meta-filter-group') as HTMLElement
    const input = nested.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    input.value = '20270229'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)

    const operator = nested.querySelector('select[aria-label="Filter operator"]') as HTMLSelectElement
    operator.value = 'isEmpty'
    operator.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(false)
    expect(state.current.conditions[1]).toEqual({
      conjunction: 'or',
      conditions: [{ fieldId: 'due', operator: 'isEmpty', value: undefined }],
    })

    operator.value = 'is'
    operator.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    const restored = nested.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    restored.value = '20270229'
    restored.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)
    ;(nested.querySelector('.meta-toolbar__filter-rule .meta-toolbar__remove') as HTMLButtonElement).click()
    await nextTick()
    expect(state.invalid).toBe(false)
    expect(state.current.conditions[1]).toEqual({ conjunction: 'or', conditions: [] })
  })

  it('keeps an invalid nested date-time draft mounted after the parent proxies its rule update', async () => {
    const { state, root } = mountGroup({
      conjunction: 'and',
      conditions: [{
        conjunction: 'or',
        conditions: [{ fieldId: 'when', operator: 'is', value: '2026-09-24T01:00:00.000Z' }],
      }],
    })
    const input = root.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement
    expect(input.value).toBe('2026-09-24 06:45')
    input.value = 'whenever'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)
    expect(state.emitted).toBeNull()

    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)
    expect(root.querySelector('input[data-filter-datetime="true"]')).toBe(input)
    expect(input.value).toBe('whenever')
    const nested = state.current.conditions[0] as FilterGroup
    expect(nested.conditions[0]).toEqual({ fieldId: 'when', operator: 'is', value: 'whenever' })
  })

  it('keeps the following invalid row mounted when a prior sibling is removed', async () => {
    const { state, root } = mountGroup({
      conjunction: 'and',
      conditions: [
        { fieldId: 'due', operator: 'is', value: '2026-12-20' },
        { fieldId: 'due', operator: 'is', value: '2026-12-24' },
      ],
    })
    const second = root.querySelectorAll('input[aria-label="Filter value"]')[1] as HTMLInputElement
    second.value = '20270229'
    second.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.invalid).toBe(true)

    ;(root.querySelector('.meta-toolbar__filter-rule .meta-toolbar__remove') as HTMLButtonElement).click()
    await nextTick()
    const remaining = root.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
    expect(remaining).toBe(second)
    expect(remaining.value).toBe('20270229')
    expect(state.invalid).toBe(true)
    expect(state.current.conditions).toEqual([{ fieldId: 'due', operator: 'is', value: '2026-12-24' }])
  })
})
