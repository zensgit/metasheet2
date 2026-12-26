// A right-click never creates a row; only an explicit menu command does.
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
  vi.unstubAllEnvs()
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

function rowMenuItems() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]'))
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

const menuText = () => rowMenuItems().map(item => item.textContent?.trim())
const cellOf = (row: HTMLElement) => row.querySelector<HTMLElement>('td:last-child')!
async function openRowMenu(target: HTMLElement) {
  expect(rightClick(target)).toBe(true)
  await nextTick()
}
async function choose(label: string) {
  rowMenuItems().find(item => item.textContent?.trim() === label)!.click()
  await nextTick()
}
/** The system clipboard: `ok` false is a browser that refuses the write. */
function stubClipboard(ok = true) {
  const writeText = vi.fn(() => ok ? Promise.resolve() : Promise.reject(new Error('denied')))
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  return writeText
}
function pasteText(root: HTMLElement, text: string, at: Element = root.querySelector('.meta-grid')!) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } })
  at.dispatchEvent(event)
}

describe('row commands act on the row under the pointer (owner 2026-12-22)', () => {
  const handlers = () => ({
    onCopyAsNewRow: vi.fn(), onPrefillManualRow: vi.fn(), onCopyManualSibling: vi.fn(), onAddManualChild: vi.fn(),
    onDeleteRows: vi.fn(), onSelectRecord: vi.fn(), onCreateRecord: vi.fn(), onPatchCell: vi.fn(),
  })

  it.each([['flat', {}], ['grouped', { groupField: KIND_FIELD }]])('%s: a row nobody selected offers every manual-row command on its number, and its cells offer cell commands only', async (_label, extra) => {
    useLocale().setLocale('zh-CN')
    const on = handlers()
    const root = mountGrid({
      contextMenuEnabled: true, selectedRecordId: 'r1', canCopyAsNewRow: true, canPrefillManualRow: true,
      canCopyManualSibling: true, canAddManualChild: true, canDelete: false, canComment: false, ...on, ...extra,
    })
    const row = dataRows(root)[1]
    const rowItems = ['打开记录', '复制此行', '复制为新行', '复制为同级人工行', '在此组件下新增子件', '带入新增表单']
    await openRowMenu(cellOf(row))
    expect(menuText()).toEqual(['复制单元格', '粘贴', '编辑单元格'])
    for (const [label, handler] of [
      ['复制为新行', on.onCopyAsNewRow], ['复制为同级人工行', on.onCopyManualSibling],
      ['在此组件下新增子件', on.onAddManualChild], ['带入新增表单', on.onPrefillManualRow],
    ] as const) {
      await openRowMenu(rowHeader(row))
      expect(menuText()).toEqual(rowItems)
      expect(handler).not.toHaveBeenCalled()
      await choose(label)
      expect(handler.mock.calls).toEqual([['r2']])
    }
    for (const untouched of [on.onSelectRecord, on.onCreateRecord, on.onPatchCell, on.onDeleteRows]) expect(untouched).not.toHaveBeenCalled()
  })

  it('a reader gets reading commands only', async () => {
    const root = mountGrid({ contextMenuEnabled: true, canEdit: false, canDelete: false, canComment: false, pasteRowCount: 2 })
    await openRowMenu(cellOf(dataRows(root)[0]))
    expect(menuText()).toEqual(['Copy cell'])
    await openRowMenu(rowHeader(dataRows(root)[0]))
    expect(menuText()).toEqual(['Open record', 'Copy row'])
  })

  it('delete covers the checked rows only when the menu row is one of them, and skips undeletable rows', async () => {
    const onDeleteRows = vi.fn()
    const root = mountGrid({
      contextMenuEnabled: true, enableMultiSelect: true, canDelete: true, canComment: false, onDeleteRows,
      rows: [...ROWS, { id: 'r3', version: 1, data: { title: 'Gamma', kind: 'C' } }, { id: 'r4', version: 1, data: { title: 'Delta', kind: 'D' } }],
      rowActionOverrides: { r2: { canEdit: true, canDelete: false, canComment: false } },
    })
    for (const index of [0, 1, 2]) dataRows(root)[index].querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Delete the deletable selected rows (2 of 3)')
    await openRowMenu(rowHeader(dataRows(root)[3]))
    await choose('Delete row')
    expect(onDeleteRows.mock.calls).toEqual([[['r1', 'r3'], 3], [['r4'], 1]])
  })
})

const SIBLING_LABEL = 'Copy as a manual sibling row'
const CHILD_LABEL = 'Add a child to this component'
const SIBLING_REASON = 'This row has no usable parent component.'
const CHILD_REASON = 'This row has no drawing number or name, so it cannot be a parent.'

function menuItemByLabel(label: string) {
  return rowMenuItems().find(item => item.querySelector('.context-menu-label')?.textContent === label) ?? null
}

type MenuApplicability = (recordId: string) => {
  sibling: { applicable: boolean; reason?: string | null }
  child: { applicable: boolean; reason?: string | null }
}

function applicable(recordId: string) {
  if (recordId === 'r2') {
    return {
      sibling: { applicable: false, reason: SIBLING_REASON },
      child: { applicable: false, reason: CHILD_REASON },
    }
  }
  return {
    sibling: { applicable: true, reason: null },
    child: { applicable: true, reason: null },
  }
}

describe('manual row commands explain a row they cannot use (owner 2026-12-22)', () => {
  function mountCommands(extra: Record<string, unknown> = {}) {
    const on = {
      onCopyManualSibling: vi.fn(),
      onAddManualChild: vi.fn(),
    }
    const state = vi.fn(applicable)
    const root = mountGrid({
      contextMenuEnabled: true,
      selectedRecordId: 'r1',
      canCopyManualSibling: true,
      canAddManualChild: true,
      canDelete: false,
      canComment: false,
      manualRowMenuApplicability: state,
      ...on,
      ...extra,
    })
    return { root, on, state }
  }

  it('an applicable row emits each command once', async () => {
    const { root, on, state } = mountCommands({ selectedRecordId: 'r2' })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    expect(state.mock.calls.every(([id]) => id === 'r1')).toBe(true)
    const sibling = menuItemByLabel(SIBLING_LABEL)!
    expect(sibling.disabled).toBe(false)
    expect(sibling.querySelector('.context-menu-hint')).toBeNull()
    sibling.click()
    await nextTick()
    expect(on.onCopyManualSibling.mock.calls).toEqual([['r1']])
    await openRowMenu(rowHeader(dataRows(root)[0]))
    menuItemByLabel(CHILD_LABEL)!.click()
    await nextTick()
    expect(on.onAddManualChild.mock.calls).toEqual([['r1']])
    expect(on.onCopyManualSibling).toHaveBeenCalledTimes(1)
  })

  it('an inapplicable row shows the reason and ignores click and Enter', async () => {
    const { root, on } = mountCommands()
    await openRowMenu(rowHeader(dataRows(root)[1]))
    for (const [label, reason] of [[SIBLING_LABEL, SIBLING_REASON], [CHILD_LABEL, CHILD_REASON]] as const) {
      const item = menuItemByLabel(label)!
      expect(item.disabled).toBe(true)
      expect(item.getAttribute('aria-disabled')).toBe('true')
      const hint = item.querySelector('.context-menu-hint')
      expect(hint?.textContent).toBe(reason)
      expect(item.getAttribute('aria-describedby')).toBe(hint?.id)
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      item.click()
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      item.dispatchEvent(enter)
      expect(enter.defaultPrevented).toBe(true)
    }
    expect(on.onCopyManualSibling).not.toHaveBeenCalled()
    expect(on.onAddManualChild).not.toHaveBeenCalled()
  })

  it('keeps both commands out of the menu when the sheet cannot offer them', async () => {
    const state = vi.fn(applicable)
    const root = mountGrid({
      contextMenuEnabled: true,
      canCopyManualSibling: false,
      canAddManualChild: false,
      canDelete: false,
      canComment: false,
      manualRowMenuApplicability: state,
    })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await openRowMenu(rowHeader(dataRows(root)[1]))
    expect(menuText()).toEqual(['Open record', 'Copy row'])
    expect(state).not.toHaveBeenCalled()
  })

  it.each([
    ['flat row number', {}, (root: HTMLElement) => rowHeader(dataRows(root)[1])],
    ['grouped row number', { groupField: KIND_FIELD }, (root: HTMLElement) => rowHeader(dataRows(root)[1])],
  ])('judges the %s under the pointer when another row is selected', async (_label, extra, targetOf) => {
    const { root, state } = mountCommands(extra)
    await openRowMenu(targetOf(root))
    expect(state.mock.calls.length).toBeGreaterThan(0)
    expect(state.mock.calls.length).toBeLessThanOrEqual(4)
    expect(state.mock.calls.every(([id]) => id === 'r2')).toBe(true)
    const sibling = menuItemByLabel(SIBLING_LABEL)!
    expect(sibling.disabled).toBe(true)
    expect(sibling.querySelector('.context-menu-hint')?.textContent).toBe(SIBLING_REASON)
    expect(menuItemByLabel(CHILD_LABEL)!.querySelector('.context-menu-hint')?.textContent).toBe(CHILD_REASON)
  })
})

describe('row clipboard', () => {
  it('copies the checked rows in table order, by id and as spreadsheet text', async () => {
    const writeText = stubClipboard()
    const onCopyRows = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, onCopyRows })
    for (const index of [1, 0]) dataRows(root)[index].querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[1]))
    expect(menuText()).toEqual(['Copy selected rows (2)', 'Copy as new rows (2)'])
    await choose('Copy selected rows (2)')
    await vi.waitFor(() => expect(root.textContent).toContain('Paste as new rows'))
    expect(onCopyRows.mock.calls).toEqual([[['r1', 'r2']]])
    expect(writeText.mock.calls).toEqual([['Alpha\tA\nBeta\tB']])
  })

  it('on the checkbox of a checked row, copies all checked rows as new rows in one step', async () => {
    const onCopyAsNewRows = vi.fn()
    const onCopyAsNewRow = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, onCopyAsNewRow, onCopyAsNewRows })
    const box = (index: number) => dataRows(root)[index].querySelector<HTMLInputElement>('input[type="checkbox"]')!
    box(0).click(); await nextTick()
    await openRowMenu(box(0))
    expect(menuText()).toContain('Copy row')
    await choose('Copy as new row')
    expect(onCopyAsNewRow.mock.calls).toEqual([['r1']])
    box(1).click(); await nextTick()
    await openRowMenu(box(0))
    await choose('Copy as new rows (2)')
    expect(onCopyAsNewRows.mock.calls).toEqual([[['r1', 'r2']]])
    expect(onCopyAsNewRow).toHaveBeenCalledTimes(1)
  })

  it('copies more than 1000 cells of whole rows (the range limit is not theirs)', async () => {
    const writeText = stubClipboard()
    const onCopyRows = vi.fn()
    const visibleFields = Array.from({ length: 1100 }, (_, i): MetaField => ({ id: `f${i}`, name: `F${i}`, type: 'string' }))
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, visibleFields, onCopyRows })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Paste as new rows'))
    expect(onCopyRows.mock.calls).toEqual([[['r1']]])
    expect((writeText.mock.calls as unknown as string[][])[0][0].split('\t')).toHaveLength(1100)
  })

  it('pasting more than 1000 cells into one cell takes the first of them, not the whole text', async () => {
    const onPatchCell = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, onPatchCell })
    dataRows(root)[1].querySelector<HTMLElement>('.meta-grid__cell')!.click()
    await nextTick()
    root.querySelector<HTMLElement>('.meta-grid')!.focus()
    pasteText(root, ['"a\tb"', ...Array.from({ length: 1000 }, (_, i) => `v${i}`)].join('\t'))
    await nextTick()
    expect(onPatchCell.mock.calls.map(([record, , value]) => [record, value])).toEqual([['r2', 'a\tb']])
  })

  it('copying a cell afterwards withdraws the waiting rows', async () => {
    stubClipboard()
    const onCopyRows = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, onCopyRows })
    await openRowMenu(cellOf(dataRows(root)[0]))
    await choose('Copy cell')
    await vi.waitFor(() => expect(onCopyRows.mock.calls).toEqual([[[]]]))
  })

  // The system clipboard still holds the rows, so Ctrl+V must not write them into the focused cell.
  it.each(['a remount', 'a failed cell copy', 'a failed copy of other rows'])('still recognizes copied rows after %s', async (what) => {
    stubClipboard()
    const on = { onCopyRows: vi.fn(), onPasteRows: vi.fn(), onPatchCell: vi.fn() }
    const props = { contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on }
    let root = mountGrid(props)
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    if (what === 'a remount') {
      app!.unmount(); container!.remove()
      root = mountGrid(props)
    } else {
      stubClipboard(false)
      const rows = what.endsWith('rows')
      await openRowMenu(rows ? rowHeader(dataRows(root)[1]) : cellOf(dataRows(root)[1]))
      await choose(rows ? 'Copy row' : 'Copy cell')
      await vi.waitFor(() => expect(root.textContent).toContain(rows ? 'Rows copied for this sheet' : 'Could not copy'))
    }
    root.querySelector<HTMLElement>('.meta-grid')!.focus()
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    pasteText(root, 'Alpha\tA')
    expect(on.onPatchCell).not.toHaveBeenCalled()
    // After a failed copy of OTHER rows the text is not that of the waiting rows: nothing is added either.
    expect(on.onPasteRows).toHaveBeenCalledTimes(what.endsWith('rows') ? 0 : 1)
    expect(on.onCopyRows.mock.calls).not.toContainEqual([[]])
  })

  it('a cell paste still waiting for Ctrl+V does not receive rows copied after it', async () => {
    stubClipboard()
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn() }
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on })
    await openRowMenu(cellOf(dataRows(root)[1]))
    await choose('Paste')
    await vi.waitFor(() => expect(root.textContent).toContain('to paste here'))
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    pasteText(root, 'Alpha\tA')
    expect(on.onPatchCell).not.toHaveBeenCalled()
    expect(on.onPasteRows.mock.calls).toEqual([['keyboard']])
  })

  it('copied rows never land in a cell of a sheet whose row menu is not ready yet', async () => {
    stubClipboard()
    const onPatchCell = vi.fn()
    const state = ref<Record<string, unknown>>({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1 })
    const root = mountGrid(() => ({ ...state.value, onPatchCell }))
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    state.value = { contextMenuEnabled: false, canCopyAsNewRow: false, pasteRowCount: 0 }
    await nextTick()
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    pasteText(root, 'Alpha\tA')
    expect(onPatchCell).not.toHaveBeenCalled()
  })

  it('a slow cell copy that ends after a newer row copy keeps the newer rows', async () => {
    let finish!: () => void
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => new Promise<void>(resolve => { finish = resolve }) } })
    const onCopyRows = vi.fn()
    const fields = ref([TITLE_FIELD, KIND_FIELD])
    const root = mountGrid(() => ({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, visibleFields: fields.value, onCopyRows }))
    await openRowMenu(cellOf(dataRows(root)[0]))
    await choose('Copy cell')
    fields.value = []
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[1]))
    await choose('Copy row')
    finish()
    await new Promise(resolve => setTimeout(resolve))
    expect(onCopyRows.mock.calls).toEqual([[['r2']]])
  })

  it('covers ticked rows of a collapsed group', async () => {
    const onCopyAsNewRows = vi.fn()
    const collapsed = ref<string[]>([])
    const root = mountGrid(() => ({
      contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, groupField: KIND_FIELD, collapsedGroupKeys: collapsed.value, onCopyAsNewRows,
    }))
    root.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click()
    collapsed.value = [root.querySelectorAll<HTMLElement>('.meta-grid__group-header')[1].dataset.groupPath!]
    await nextTick()
    expect(dataRows(root)).toHaveLength(1)
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy as new rows (2)')
    expect(onCopyAsNewRows.mock.calls).toEqual([[['r1', 'r2']]])
  })

  it('copies a row with every column hidden for this sheet only', async () => {
    const writeText = stubClipboard()
    const onCopyRows = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, visibleFields: [], onCopyRows })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied for this sheet'))
    expect(onCopyRows.mock.calls).toEqual([[['r1']]])
    expect(writeText).not.toHaveBeenCalled()
  })

  it('keeps the ticks when scrolling appends rows, and clears them on any other change of the rows', async () => {
    const rows = ref(ROWS)
    const onSelectionChange = vi.fn()
    const root = mountGrid(() => ({ rows: rows.value, enableMultiSelect: true, onSelectionChange }))
    const ticked = () => dataRows(root).map(row => row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked)
    dataRows(root)[0].querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    await nextTick()
    rows.value = [...ROWS, { id: 'r3', version: 1, data: { title: 'Gamma', kind: 'C' } }]
    await nextTick()
    expect(ticked()).toEqual([true, false, false])
    expect(onSelectionChange.mock.calls).toEqual([[['r1']], [['r1']]])
    rows.value = [rows.value[1], rows.value[0], rows.value[2]]
    await nextTick()
    expect(ticked()).toEqual([false, false, false])
  })

  it('a row that can only be copied can be ticked', () => {
    const readOnly = { canEdit: false, canDelete: false, enableMultiSelect: true }
    const box = (root: HTMLElement) => dataRows(root)[0].querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(box(mountGrid({ ...readOnly, canCopyAsNewRow: true })).disabled).toBe(false)
    app!.unmount(); container!.remove()
    expect(box(mountGrid(readOnly)).disabled).toBe(true)
  })

  it('still fills the row clipboard when the browser refuses the system clipboard', async () => {
    stubClipboard(false)
    const onCopyRows = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, onCopyRows })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied for this sheet'))
    expect(onCopyRows.mock.calls).toEqual([[['r1']]])
  })

  it('offers the paste only with waiting rows and the right to add', async () => {
    const state = ref<Record<string, unknown>>({ canCopyAsNewRow: true, pasteRowCount: 0 })
    const onPasteRows = vi.fn()
    const root = mountGrid(() => ({ contextMenuEnabled: true, onPasteRows, ...state.value }))
    await openRowMenu(rowHeader(dataRows(root)[0]))
    expect(menuText().join()).not.toContain('Paste as new rows')
    state.value = { canCopyAsNewRow: false, pasteRowCount: 2 }
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[0]))
    expect(menuText().join()).not.toContain('Paste as new rows')
    state.value = { canCopyAsNewRow: true, pasteRowCount: 2 }
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[1]))
    await choose('Paste as new rows (2)')
    expect(onPasteRows.mock.calls).toEqual([['menu']])
  })

  it.each([[true, 1], [false, 0]])('Ctrl+V of copied rows never overwrites the focused cell (may add: %s)', async (canCopyAsNewRow, pastes) => {
    stubClipboard()
    const onPasteRows = vi.fn()
    const onPatchCell = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow, pasteRowCount: 1, onPasteRows, onPatchCell })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    pasteText(root, 'Alpha\tA\r\n')
    expect(onPasteRows.mock.calls).toEqual(pastes ? [['keyboard']] : [])
    expect(onPatchCell).not.toHaveBeenCalled()

    pasteText(root, 'Other')
    expect(onPatchCell).toHaveBeenCalledWith('r2', 'kind', 'Other', 1)
    expect(onPasteRows).toHaveBeenCalledTimes(pastes)
  })

  // Real browsers dispatch the paste where the caret is: on the checkbox, after a right-click in its column.
  it.each([false, true])('Ctrl+V right after copying a row by its checkbox asks for new rows (range mode: %s)', async (enabled) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    const writeText = stubClipboard()
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on })
    const checkbox = dataRows(root)[0].querySelector<HTMLInputElement>('.meta-grid__check-col input')!
    await openRowMenu(checkbox)
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    const text = (writeText.mock.calls as unknown as string[][])[0][0]
    root.querySelector<HTMLElement>('.meta-grid')!.focus()
    pasteText(root, text, checkbox)
    expect(on.onPasteRows.mock.calls).toEqual([['keyboard']])

    // A box that has the focus itself is not the grid's: nothing is pasted from there.
    checkbox.focus()
    pasteText(root, text, checkbox)
    expect(on.onPasteRows).toHaveBeenCalledTimes(1)
    expect(on.onPatchCell).not.toHaveBeenCalled()
    expect(on.commitRange).not.toHaveBeenCalled()
  })

  it.each([false, true])('at the checkbox only the copied rows are pasted: older clipboard text goes to no cell (range mode: %s)', async (enabled) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    let refuse!: () => void
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => new Promise<void>((_, reject) => { refuse = () => reject(new Error('denied')) }) } })
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on })
    const grid = root.querySelector<HTMLElement>('.meta-grid')!
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    const checkbox = dataRows(root)[0].querySelector<HTMLInputElement>('.meta-grid__check-col input')!
    await openRowMenu(checkbox)
    await choose('Copy row')
    // The menu is opened and closed again before the browser refuses the copy.
    await openRowMenu(checkbox)
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    refuse()
    await new Promise(resolve => setTimeout(resolve))
    grid.focus()
    pasteText(root, 'OLD', checkbox)
    await new Promise(resolve => setTimeout(resolve))
    expect(on.onPatchCell).not.toHaveBeenCalled()
    expect(on.commitRange).not.toHaveBeenCalled()
    expect(on.onPasteRows).not.toHaveBeenCalled()
  })

  it.each([false, true])('at the checkbox a row whose later copy was refused is not pasted, and the chosen cell stays (range mode: %s)', async (enabled) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    const writeText = vi.fn(async (_text: string) => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } }) // no readText: Paste waits for Ctrl+V
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on })
    const grid = root.querySelector<HTMLElement>('.meta-grid')!
    const checkbox = (row: number) => dataRows(root)[row].querySelector<HTMLInputElement>('.meta-grid__check-col input')!
    await openRowMenu(checkbox(0))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    const first = writeText.mock.calls[0][0]
    const cell = cellOf(dataRows(root)[1])
    cell.click()
    await nextTick()
    cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await nextTick()
    await choose('Paste')
    writeText.mockRejectedValue(new Error('denied'))
    await openRowMenu(checkbox(1))
    await choose('Copy row')
    await new Promise(resolve => setTimeout(resolve))
    grid.focus()
    const chosen = () => [...root.querySelectorAll('.meta-grid__cell--focused')].map(el => el.textContent)
    const before = chosen()
    expect(before).toHaveLength(1)
    pasteText(root, first, checkbox(1))
    await new Promise(resolve => setTimeout(resolve))
    expect(chosen()).toEqual(before)
    expect(on.onPatchCell).not.toHaveBeenCalled()
    expect(on.commitRange).not.toHaveBeenCalled()
    expect(on.onPasteRows).not.toHaveBeenCalled()
  })

  // The on-prem package is built with range fill on: the same text used to overwrite the focused row and those below it.
  it.each([1, 2])('Ctrl+V of %i copied row(s) in range mode asks for new rows and writes no cell', async (count) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const writeText = stubClipboard()
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canCopyAsNewRow: true, pasteRowCount: count, ...on })
    if (count > 1) root.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click()
    await nextTick()
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose(count > 1 ? 'Copy selected rows (2)' : 'Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    // The first cell: from there the copied text would fit over the rows.
    dataRows(root)[0].querySelector<HTMLElement>('.meta-grid__cell')!.click()
    await nextTick()
    pasteText(root, (writeText.mock.calls as unknown as string[][])[0][0])
    await new Promise(resolve => setTimeout(resolve))
    expect(on.onPasteRows.mock.calls).toEqual([['keyboard']])
    expect(on.commitRange).not.toHaveBeenCalled()
    expect(on.onPatchCell).not.toHaveBeenCalled()

    // Any other text still goes to the cells.
    pasteText(root, 'Other')
    await vi.waitFor(() => expect(on.commitRange).toHaveBeenCalledTimes(1))
    expect(on.onPasteRows).toHaveBeenCalledTimes(1)
  })

  it('writes the text the grid shows: business time, plain rich text and nothing for an empty cell', async () => {
    const writeText = stubClipboard()
    const visibleFields: MetaField[] = [
      TITLE_FIELD,
      { id: 'at', name: 'At', type: 'dateTime' },
      { id: 'made', name: 'Made', type: 'createdTime' },
      { id: 'body', name: 'Body', type: 'longText', property: { rich: true } },
      { id: 'tags', name: 'Tags', type: 'multiSelect' },
      { id: 'link', name: 'Link', type: 'link' },
      { id: 'who', name: 'Who', type: 'person' },
      { id: 'files', name: 'Files', type: 'attachment' },
      { id: 'code', name: 'Code', type: 'autoNumber', property: { prefix: 'P-', digits: 4 } },
      { id: 'count', name: 'Count', type: 'number' },
      { id: 'last', name: 'Last', type: 'string' },
    ]
    const rows: MetaRecord[] = [{
      id: 'r1', version: 1,
      data: {
        title: 'Alpha', at: '2026-12-24T01:00:00.000Z', made: '2026-12-23T17:30:00.000Z',
        body: '<p>Hello <strong>Bob</strong></p>', tags: [], link: [], who: [], files: [], code: 7, count: 1200, last: 'end',
      },
    }]
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, visibleFields, rows })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled())
    expect((writeText.mock.calls as unknown as string[][])[0][0].split('\t'))
      .toEqual(['Alpha', '2026-12-24 09:00', '2026-12-24 01:30', 'Hello Bob', '', '', '', '', 'P-0007', '1200', 'end'])
  })

  it.each(['multiSelect', 'link', 'person', 'attachment'] as const)('copies an empty %s cell like an empty text cell, not as a dash', async (type) => {
    const writeText = stubClipboard()
    const root = mountGrid({
      contextMenuEnabled: true, visibleFields: [{ id: 'x', name: 'X', type }], rows: [{ id: 'r1', version: 1, data: { x: [] } }],
    })
    await openRowMenu(cellOf(dataRows(root)[0]))
    await choose('Copy cell')
    await vi.waitFor(() => expect(writeText.mock.calls).toEqual([['""']]))
  })

  it('keeps an option that is itself a dash', async () => {
    const writeText = stubClipboard()
    const x: MetaField = { id: 'x', name: 'X', type: 'multiSelect', options: [{ value: '—' }] }
    const root = mountGrid({ contextMenuEnabled: true, visibleFields: [x], rows: [{ id: 'r1', version: 1, data: { x: ['—'] } }] })
    await openRowMenu(cellOf(dataRows(root)[0]))
    await choose('Copy cell')
    await vi.waitFor(() => expect(writeText.mock.calls).toEqual([['—']]))
  })

  it.each([
    ['', true, '""'], ['', false, '""'], ['Alpha', true, 'Alpha'], ['Alpha', false, 'Alpha'],
  ] as const)('a copied row of one column (%j) is not pasted over cells (range mode: %s)', async (value, enabled, text) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    const writeText = stubClipboard()
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const rows: MetaRecord[] = [{ id: 'r1', version: 1, data: { title: value } }, { id: 'r2', version: 1, data: { title: 'Beta' } }]
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, visibleFields: [TITLE_FIELD], rows, ...on })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    cellOf(dataRows(root)[1]).click()
    await nextTick()
    expect(writeText.mock.calls).toEqual([[text]])
    pasteText(root, text)
    await new Promise(resolve => setTimeout(resolve))
    expect(on.commitRange).not.toHaveBeenCalled()
    expect(on.onPatchCell).not.toHaveBeenCalled()
    expect(on.onPasteRows.mock.calls).toEqual([['keyboard']])
  })

  const AT: MetaField = { id: 'at', name: 'At', type: 'dateTime' }
  const TIMED: MetaRecord[] = [
    { id: 'r1', version: 1, data: { title: 'Alpha', at: '2026-12-24T01:00:30.500Z' } },
    { id: 'r2', version: 4, data: { title: 'Beta', at: null } },
  ]
  // The copied text is what the grid shows: a wall clock in the zone of the field, to the minute.
  it.each([true, false])('an explicit Paste of copied rows into cells reads the date-time back (range mode: %s)', async (enabled) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    const writeText = stubClipboard()
    Object.assign(navigator.clipboard, { readText: async () => (writeText.mock.calls as unknown as string[][])[0][0] })
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const visibleFields = enabled ? [TITLE_FIELD, AT] : [AT]
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, visibleFields, rows: TIMED, ...on })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    await vi.waitFor(() => expect(root.textContent).toContain('Rows copied'))
    const target = dataRows(root)[1].querySelector<HTMLElement>('.meta-grid__cell')!
    target.click()
    await openRowMenu(target)
    await choose('Paste')
    if (enabled) {
      await vi.waitFor(() => expect(on.commitRange).toHaveBeenCalledTimes(1))
      const changes = (on.commitRange.mock.calls as unknown as { fieldId: string; value: unknown }[][][])[0][0]
      expect(changes.map(change => change.fieldId)).toEqual(['title', 'at'])
      expect(new Date(changes[1].value as string | number).toISOString()).toBe('2026-12-24T01:00:00.000Z')
    } else {
      await vi.waitFor(() => expect(on.onPatchCell).toHaveBeenCalledTimes(1))
      expect(new Date(on.onPatchCell.mock.calls[0][2] as string | number).toISOString()).toBe('2026-12-24T01:00:00.000Z')
    }
    expect(on.onPasteRows).not.toHaveBeenCalled()
  })

  it.each([true, false])('「Paste」 chosen while the rows are still being copied keeps its meaning (range mode: %s)', async (enabled) => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
    let finish!: () => void
    vi.stubGlobal('navigator', { ...navigator, clipboard: {
      writeText: () => new Promise<void>(resolve => { finish = resolve }), readText: async () => { throw new Error('denied') },
    } })
    const on = { onPasteRows: vi.fn(), onPatchCell: vi.fn(), commitRange: vi.fn(async () => undefined) }
    const root = mountGrid({ contextMenuEnabled: true, canCopyAsNewRow: true, pasteRowCount: 1, ...on })
    await openRowMenu(rowHeader(dataRows(root)[0]))
    await choose('Copy row')
    const target = dataRows(root)[1].querySelector<HTMLElement>('.meta-grid__cell')!
    target.click()
    await openRowMenu(target)
    await choose('Paste')
    await new Promise(resolve => setTimeout(resolve))
    finish()
    await new Promise(resolve => setTimeout(resolve))
    pasteText(root, 'Alpha\tA')
    await new Promise(resolve => setTimeout(resolve))
    expect(on.onPasteRows).not.toHaveBeenCalled()
    expect(enabled ? on.commitRange : on.onPatchCell).toHaveBeenCalledTimes(1)
  })

  it('Ctrl+C of an empty link cell in range mode copies an empty cell, not brackets', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const writeText = stubClipboard()
    const visibleFields: MetaField[] = [TITLE_FIELD, { id: 'x', name: 'X', type: 'link' }]
    const root = mountGrid({ contextMenuEnabled: true, visibleFields, rows: [{ id: 'r1', version: 1, data: { title: 'A', x: [] } }], commitRange: vi.fn(async () => undefined) })
    cellOf(dataRows(root)[0]).click()
    await nextTick()
    const grid = root.querySelector<HTMLElement>('.meta-grid')!
    grid.focus()
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(writeText.mock.calls).toEqual([['""']]))
  })
})

describe('row menu lifecycle', () => {
  it('supports keyboard opening and closes on Escape or when the selected record changes', async () => {
    const selectedRecordId = ref('r1')
    const onCopyAsNewRow = vi.fn()
    const root = mountGrid(() => ({ selectedRecordId: selectedRecordId.value, canCopyAsNewRow: true, onCopyAsNewRow }))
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

    await openRowMenu(rowHeader(dataRows(root)[0]))
    expect(copyItem()).not.toBeNull()
    selectedRecordId.value = 'r2'
    await nextTick()
    await nextTick()
    expect(copyItem()).toBeNull()
    expect(onCopyAsNewRow).not.toHaveBeenCalled()
  })

  it('moves to the next command when ArrowDown shares the menu binding millisecond', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const root = mountGrid({ contextMenuEnabled: true, canComment: true })
      await openRowMenu(rowHeader(dataRows(root)[0]))
      await nextTick()
      const [first, second] = rowMenuItems()
      expect(document.activeElement).toBe(first)
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      expect(document.activeElement).toBe(second)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('opt-in row context actions', () => {
  it.each(['flat', 'grouped'])('opens the clicked %s row and only offers comments where allowed', async (variant) => {
    const onSelectRecord = vi.fn()
    const onExpandRecord = vi.fn()
    const onOpenComments = vi.fn()
    const root = mountGrid({
      contextMenuEnabled: true, canComment: true, canDelete: false,
      rowActionOverrides: { r1: { canEdit: true, canDelete: false, canComment: false } },
      onSelectRecord, onExpandRecord, onOpenComments,
      ...(variant === 'grouped' ? { groupField: KIND_FIELD } : {}),
    })
    const [denied, allowed] = dataRows(root)
    await openRowMenu(rowHeader(allowed))
    expect(menuText()).toEqual(['Open record', 'Open comments', 'Copy row'])
    await choose('Open comments')
    expect(onOpenComments.mock.calls).toEqual([['r2']])
    await openRowMenu(rowHeader(denied))
    expect(menuText()).toEqual(['Open record', 'Copy row'])
    await choose('Open record')
    expect(onExpandRecord.mock.calls).toEqual([['r1']])
    expect(onSelectRecord).not.toHaveBeenCalled()
  })

  it('focuses the first action when a second row retargets the open menu', async () => {
    const onExpandRecord = vi.fn()
    const onOpenComments = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, canComment: true, onExpandRecord, onOpenComments })
    const [first, second] = dataRows(root)
    expect(rightClick(rowHeader(first))).toBe(true)
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(rowMenuItems()[0])
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(rowMenuItems()[1])

    expect(rightClick(rowHeader(second))).toBe(true)
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(rowMenuItems()[0])
    expect(onExpandRecord).not.toHaveBeenCalled()
    expect(onOpenComments).not.toHaveBeenCalled()
    rowMenuItems()[0].click()
    expect(onExpandRecord.mock.calls).toEqual([['r2']])
  })

  it.each([['flat', {}], ['grouped', { groupField: KIND_FIELD }]])('%s: a right click on the checkbox or on a row-header button opens the row menu and activates neither', async (_label, extra) => {
    const onExpandRecord = vi.fn()
    const onSelectionChange = vi.fn()
    const root = mountGrid({ contextMenuEnabled: true, enableMultiSelect: true, canDelete: false, canComment: false, onExpandRecord, onSelectionChange, ...extra })
    const row = dataRows(root)[0]
    for (const target of [
      row.querySelector<HTMLElement>('input[type="checkbox"]')!,
      row.querySelector<HTMLElement>('.meta-grid__check-col')!,
      row.querySelector<HTMLElement>('[data-test="grid-open-record"]')!,
    ]) {
      await openRowMenu(target)
      expect(menuText()).toEqual(['Open record', 'Copy row'])
      if (target instanceof HTMLInputElement) {
        const event = new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true })
        target.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(true)
        expect(target.checked).toBe(false)
      }
    }
    expect(onExpandRecord).not.toHaveBeenCalled()
    expect(onSelectionChange).not.toHaveBeenCalled()
  })
})
