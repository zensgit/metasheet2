// A right-click never creates a row. The selected row header's explicit
// menu action is separate from the initial gesture.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import ContextMenu from '../src/components/ContextMenu.vue'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import type { MetaField, MetaRecord } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'

let app: App<Element> | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  app?.unmount()
  app = null
  container?.remove()
  container = null
  useLocale().setLocale('en')
  vi.unstubAllGlobals()
})

const TITLE_FIELD: MetaField = { id: 'title', name: 'Title', type: 'string' }
const KIND_FIELD: MetaField = { id: 'kind', name: 'Kind', type: 'string' }
const ROWS: MetaRecord[] = [
  { id: 'r1', version: 1, data: { title: 'Alpha', kind: 'A' } },
  { id: 'r2', version: 1, data: { title: 'Beta', kind: 'B' } },
]

function mountGrid(props: Record<string, unknown> | (() => Record<string, unknown>)) {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    setup() {
      return () => h(MetaGridTable, {
        rows: ROWS,
        visibleFields: [TITLE_FIELD, KIND_FIELD],
        sortRules: [],
        loading: false,
        currentPage: 1,
        totalPages: 1,
        startIndex: 0,
        canEdit: true,
        searchText: '',
        rowDensity: 'normal',
        ...(typeof props === 'function' ? props() : props),
      })
    },
  })
  app.mount(container)
  return container
}

function rightClick(target: HTMLElement): boolean {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

function dataRows(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.meta-grid__row'))
}

describe('MetaGridTable right-click creates nothing (customer feedback 2026-10-27)', () => {
  it('flat rows: right-click on a row or a cell emits nothing, requests nothing, and leaves the native menu', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const onDuplicateRecord = vi.fn()
    const onCreateRecord = vi.fn()
    const root = mountGrid({ canCreate: true, onDuplicateRecord, onCreateRecord })
    await nextTick()

    const rows = dataRows(root)
    expect(rows.length).toBe(2)
    for (const row of rows) {
      expect(rightClick(row)).toBe(false)
      const cell = row.querySelector<HTMLElement>('td:last-child')
      expect(cell).not.toBeNull()
      expect(rightClick(cell!)).toBe(false)
    }
    await nextTick()

    expect(onDuplicateRecord).not.toHaveBeenCalled()
    expect(onCreateRecord).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('grouped rows: right-click emits nothing and leaves the native menu either', async () => {
    const onDuplicateRecord = vi.fn()
    const root = mountGrid({ canCreate: true, groupField: KIND_FIELD, onDuplicateRecord })
    await nextTick()

    // The grouped renderer is the one under test: group header rows are present.
    expect(root.querySelectorAll('[data-test="group-header"]').length).toBe(2)
    const rows = dataRows(root)
    expect(rows.length).toBe(2)
    for (const row of rows) expect(rightClick(row)).toBe(false)
    await nextTick()

    expect(onDuplicateRecord).not.toHaveBeenCalled()
  })

  it('canCreate false: still nothing (unchanged)', async () => {
    const onDuplicateRecord = vi.fn()
    const root = mountGrid({ canCreate: false, onDuplicateRecord })
    await nextTick()

    expect(rightClick(dataRows(root)[0])).toBe(false)
    expect(onDuplicateRecord).not.toHaveBeenCalled()
  })
})

function rowHeader(row: HTMLElement) {
  return row.querySelector<HTMLElement>('.meta-grid__row-num')!
}

function copyItem() {
  return document.querySelector<HTMLButtonElement>('.context-menu [role="menuitem"]')
}

it('moves context menu focus across enabled items and preserves Escape and outside dismissal', async () => {
  const open = ref(false)
  const select = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    render: () => [
      h('button', { onClick: () => { open.value = true } }, 'Open menu'),
      h(ContextMenu, {
        modelValue: open.value,
        x: 0,
        y: 0,
        items: [
          { label: 'First' },
          { label: 'Unavailable', disabled: true },
          { separator: true },
          { label: 'Second' },
          { label: 'Last' },
        ],
        'onUpdate:modelValue': (value: boolean) => { open.value = value },
        onSelect: select,
      }),
    ],
  })
  app.mount(container)
  const opener = container.querySelector('button')!
  opener.focus()
  opener.click()
  await nextTick()
  await nextTick()

  const [first, blocked, second, last] = [...document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]')]
  expect(blocked.disabled).toBe(true)
  expect(document.activeElement).toBe(first)
  const press = (key: string) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(press('ArrowDown')).toBe(true)
  expect(document.activeElement).toBe(second)
  expect(press('End')).toBe(true)
  expect(document.activeElement).toBe(last)
  expect(press('ArrowDown')).toBe(true)
  expect(document.activeElement).toBe(first)
  expect(press('ArrowUp')).toBe(true)
  expect(document.activeElement).toBe(last)
  expect(press('Home')).toBe(true)
  expect(document.activeElement).toBe(first)
  expect(select).not.toHaveBeenCalled()
  press('Escape')
  await nextTick()
  expect(copyItem()).toBeNull()
  expect(document.activeElement).toBe(opener)

  opener.click()
  await nextTick()
  await nextTick()
  opener.focus()
  expect(press('ArrowDown')).toBe(false)
  expect(document.activeElement).toBe(opener)
  document.body.click()
  await nextTick()
  expect(copyItem()).toBeNull()
})

describe('copy selected record from the row header', () => {
  it('offers a distinct prefill action when enabled for the selected row', async () => {
    useLocale().setLocale('zh-CN')
    const onDuplicateRecord = vi.fn()
    const onPrefillManualRow = vi.fn()
    const root = mountGrid({ selectedRecordId: 'r1', canCopySelectedRecord: true, canPrefillManualRow: true, onDuplicateRecord, onPrefillManualRow })
    expect(rightClick(rowHeader(dataRows(root)[0]))).toBe(true)
    await nextTick()
    const items = [...document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]')]
    expect(items.map(item => item.textContent?.trim())).toEqual(['复制为新行', '带入新增表单'])
    expect(onPrefillManualRow).not.toHaveBeenCalled()
    items[1].click()
    expect(onPrefillManualRow).toHaveBeenCalledOnce()
    expect(onPrefillManualRow).toHaveBeenCalledWith('r1')
    expect(onDuplicateRecord).not.toHaveBeenCalled()
  })

  it.each(['flat', 'grouped'])('offers one explicit action on the selected %s row', async variant => {
    useLocale().setLocale('zh-CN')
    const onCopySelectedRecord = vi.fn()
    const onSelectionChange = vi.fn()
    const selectedRecordId = ref<string | null>(null)
    const root = mountGrid(() => ({
      selectedRecordId: selectedRecordId.value, canCopySelectedRecord: true, canCreate: true, enableMultiSelect: false,
      onSelectRecord: (recordId: string) => { selectedRecordId.value = recordId },
      onSelectionChange, onCopySelectedRecord, ...(variant === 'grouped' ? { groupField: KIND_FIELD } : {}),
    }))
    const [first, selected] = dataRows(root)
    const rowSelection = variant === 'grouped' ? rowHeader(selected) : selected.querySelector<HTMLElement>('td:last-child')!
    rowSelection.click()
    await nextTick()
    expect(selectedRecordId.value).toBe('r2')
    expect(rightClick(rowHeader(first))).toBe(false)
    expect(rightClick(selected.querySelector<HTMLElement>('td:last-child')!)).toBe(false)
    expect(rightClick(rowHeader(selected))).toBe(true)
    await nextTick()
    expect(copyItem()?.textContent?.trim()).toBe('复制为新行')
    expect(document.querySelectorAll('.context-menu [role="menuitem"]')).toHaveLength(1)
    expect(onCopySelectedRecord).not.toHaveBeenCalled()
    expect(onSelectionChange).not.toHaveBeenCalled()
    copyItem()?.click()
    await nextTick()
    expect(onCopySelectedRecord).toHaveBeenCalledTimes(1)
    expect(onCopySelectedRecord).toHaveBeenCalledWith('r2')
    expect(copyItem()).toBeNull()
  })

  it('leaves the native menu when there is no selection or the view disallows a copy', async () => {
    const selectedRecordId = ref<string | null>(null)
    const canCopySelectedRecord = ref(true)
    const onCopySelectedRecord = vi.fn()
    const root = mountGrid(() => ({ selectedRecordId: selectedRecordId.value, canCopySelectedRecord: canCopySelectedRecord.value, onCopySelectedRecord }))
    const header = rowHeader(dataRows(root)[0])
    expect(rightClick(header)).toBe(false)
    selectedRecordId.value = 'r1'
    canCopySelectedRecord.value = false
    await nextTick()
    expect(rightClick(header)).toBe(false)
    expect(copyItem()).toBeNull()
    expect(onCopySelectedRecord).not.toHaveBeenCalled()
  })

  it('supports keyboard opening and cancels on Escape or when the selected record changes', async () => {
    const selectedRecordId = ref('r1')
    const onCopySelectedRecord = vi.fn()
    const root = mountGrid(() => ({ selectedRecordId: selectedRecordId.value, canCopySelectedRecord: true, onCopySelectedRecord }))
    const grid = root.querySelector<HTMLElement>('.meta-grid')!
    grid.focus()
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(copyItem())
    copyItem()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(copyItem()).toBeNull()
    expect(document.activeElement).toBe(grid)

    expect(rightClick(rowHeader(dataRows(root)[0]))).toBe(true)
    await nextTick()
    expect(copyItem()).not.toBeNull()
    selectedRecordId.value = 'r2'
    await nextTick()
    await nextTick()
    expect(copyItem()).toBeNull()
    expect(onCopySelectedRecord).not.toHaveBeenCalled()
  })
})
