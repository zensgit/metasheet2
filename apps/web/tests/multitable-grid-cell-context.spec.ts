import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import type { MetaField, MetaRecord } from '../src/multitable/types'

const title: MetaField = { id: 'title', name: 'Title', type: 'string' }
const note: MetaField = { id: 'note', name: 'Note', type: 'string' }
const done: MetaField = { id: 'done', name: 'Done', type: 'boolean' }
let dateNow: { mockRestore: () => void } | undefined
const readText = vi.fn(async () => 'pasted')
const writeText = vi.fn(async (_text: string) => undefined)
let originalClipboard: PropertyDescriptor | undefined
let app: App<Element>
let container: HTMLDivElement

beforeEach(() => {
  useLocale().setLocale('en')
  readText.mockReset().mockResolvedValue('pasted')
  writeText.mockReset().mockResolvedValue(undefined)
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText, writeText } })
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  app.unmount()
  container.remove()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  vi.unstubAllEnvs()
  dateNow?.mockRestore()
  dateNow = undefined
  useLocale().setLocale('en')
})

async function settle() {
  // Let the clipboard promise chain finish before checking the rendered status or opening a second menu.
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function mountGrid(overrides: Partial<InstanceType<typeof MetaGridTable>['$props']> = {}) {
  const rows: MetaRecord[] = [
    { id: 'r1', version: 3, data: { title: 'Alpha', note: 'first' } },
    { id: 'r2', version: 8, data: { title: 'Beta', note: 'second' } },
  ]
  const state = reactive({
    key: 0, loading: false, rows, visibleFields: [title, note], selectedRecordId: 'r1',
    rangeContextKey: 'sheet:view', fieldReadOnlyIds: [] as string[],
  })
  const patch = vi.fn()
  const create = vi.fn()
  const selectionChange = vi.fn()
  app = createApp({
    render: () => h(MetaGridTable, {
      contextMenuEnabled: true, canEdit: true, canComment: true, canCopyAsNewRow: true,
      sortRules: [], currentPage: 1, totalPages: 1, startIndex: 0, searchText: '',
      ...state, ...overrides,
      onSelectRecord: (id: string) => { state.selectedRecordId = id },
      onPatchCell: patch, onSelectionChange: selectionChange,
      onCreateRecord: create, onCopyAsNewRow: create, onPasteRows: create, onDuplicateRecord: create, onPrefillManualRow: create,
    }),
  })
  app.mount(container)
  await settle()
  const grid = container.querySelector<HTMLElement>('.meta-grid')!
  const cell = (row: number, col: number) => container.querySelectorAll('.meta-grid__row')[row]
    .querySelectorAll<HTMLElement>('.meta-grid__cell')[col]
  return { grid, cell, state, patch, create, selectionChange }
}

function rightClick(target: HTMLElement, options: MouseEventInit = {}) {
  const event = new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, ...options })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

function action(label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]:enabled'))
    .find(item => item.querySelector('.context-menu-label')?.textContent?.trim() === label)
}

async function openMenu(target: HTMLElement) {
  expect(rightClick(target)).toBe(true)
  await settle()
  expect(document.querySelector('.context-menu')).not.toBeNull()
}

function nativePaste(grid: HTMLElement, text = 'from keyboard') {
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => text } })
  grid.dispatchEvent(paste)
}

async function selectRange(from: HTMLElement, to: HTMLElement) {
  from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  to.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  await settle()
}

describe('MetaGridTable cell context menu', () => {
  it.each(['flat', 'grouped'])('copies the right-clicked %s cell without creating or changing a record', async mode => {
    const { cell, patch, create, selectionChange } = await mountGrid(mode === 'grouped' ? { groupField: title } : {})
    cell(0, 0).click()
    await settle()
    await openMenu(cell(1, 1).querySelector<HTMLElement>('.meta-cell-renderer')!)
    expect(writeText).not.toHaveBeenCalled()
    expect(readText).not.toHaveBeenCalled()
    action('Copy cell')!.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['second']])
    expect(patch).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(selectionChange).not.toHaveBeenCalled()
    expect(document.querySelector('.context-menu')).toBeNull()
  })

  it('uses the clicked identity, field and version for one spreadsheet paste', async () => {
    useLocale().setLocale('zh-CN')
    const { cell, patch } = await mountGrid()
    readText.mockResolvedValueOnce('"part\tA"\r\n')
    cell(0, 0).click()
    await settle()
    await openMenu(cell(1, 1))
    expect(action('复制单元格')).toBeDefined()
    expect(action('编辑单元格')).toBeDefined()
    expect(patch).not.toHaveBeenCalled()
    action('粘贴')!.click()
    await settle()
    expect(readText).toHaveBeenCalledOnce()
    expect(patch.mock.calls).toEqual([['r2', 'note', 'part\tA', 8]])
  })

  it('copies the calculated demand date displayed on a stock-prep row with an empty override', async () => {
    const { cell, patch } = await mountGrid({
      visibleFields: [{ id: 'date', name: 'Demand date', type: 'date' }],
      effectiveDemandDates: { fieldId: 'date', byRecord: new Map([
        ['r1', { recordId: 'r1', effectiveDemandDate: '2026-12-19', status: 'calculated', valid: true }],
      ]) },
    })
    expect(cell(0, 0).textContent).toContain('2026-12-19')
    await openMenu(cell(0, 0))
    action('Copy cell')!.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['2026-12-19']])
    expect(patch).not.toHaveBeenCalled()
  })

  it('copies the displayed stock-prep date with a range and pastes it over an existing date', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const { grid, cell, patch } = await mountGrid({
      commitRange,
      rows: [
        { id: 'r1', version: 3, data: { date: null, note: 'first' } },
        { id: 'r2', version: 8, data: { date: '2026-12-21', note: 'second' } },
      ],
      visibleFields: [{ id: 'date', name: 'Demand date', type: 'date' }, note],
      effectiveDemandDates: { fieldId: 'date', byRecord: new Map([
        ['r1', { recordId: 'r1', effectiveDemandDate: '2026-12-19', status: 'calculated', valid: true }],
      ]) },
    })
    expect(cell(0, 0).textContent).toContain('2026-12-19')
    await selectRange(cell(0, 0), cell(0, 1))
    await openMenu(cell(0, 0))
    action('Copy range')!.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['2026-12-19\tfirst']])

    await selectRange(cell(1, 0), cell(1, 1))
    nativePaste(grid, writeText.mock.calls[0][0])
    await settle()
    expect(commitRange.mock.calls).toEqual([[
      [
        { recordId: 'r2', fieldId: 'date', value: '2026-12-19', expectedVersion: 8 },
        { recordId: 'r2', fieldId: 'note', value: 'first', expectedVersion: 8 },
      ],
    ]])
    expect(patch).not.toHaveBeenCalled()
  })

  it('keeps the selected range and skips PLM columns when committing a range paste', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const { cell, patch } = await mountGrid({
      commitRange,
      visibleFields: [{ ...title, property: { humanWriteLock: 'plm_system' } }, note],
    })
    cell(0, 0).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    cell(1, 1).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await settle()
    await openMenu(cell(1, 1))
    action('Copy range')!.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['Alpha\tfirst\nBeta\tsecond']])
    await openMenu(cell(1, 1))
    action('Paste into range')!.click()
    await settle()
    expect(commitRange).toHaveBeenCalledOnce()
    expect(commitRange).toHaveBeenCalledWith([
      { recordId: 'r1', fieldId: 'note', value: 'pasted', expectedVersion: 3 },
      { recordId: 'r2', fieldId: 'note', value: 'pasted', expectedVersion: 8 },
    ])
    expect(patch).not.toHaveBeenCalled()
  })

  it('round-trips an unchecked cell and parses spreadsheet checkbox values on keyboard paste', async () => {
    const { grid, cell, patch } = await mountGrid({
      visibleFields: [done],
      rows: [{ id: 'r1', version: 3, data: { done: false } }, { id: 'r2', version: 8, data: { done: true } }],
    })
    grid.focus()
    cell(0, 0).click()
    await settle()
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
    await settle()
    expect(writeText).toHaveBeenCalledWith('false')
    cell(1, 0).click()
    await settle()
    nativePaste(grid, writeText.mock.calls[0][0])
    nativePaste(grid, '"TrUe"\r\n')
    nativePaste(grid, '')
    nativePaste(grid, '""')
    expect(patch.mock.calls).toEqual([
      ['r2', 'done', false, 8], ['r2', 'done', true, 8], ['r2', 'done', null, 8],
    ])
  })

  it('reports invalid keyboard checkbox text without sending a change', async () => {
    const { grid, cell, patch } = await mountGrid({ visibleFields: [done] })
    grid.focus()
    cell(0, 0).click()
    await settle()
    nativePaste(grid, '1')
    await settle()
    expect(grid.textContent).toContain('This value cannot be pasted')
    expect(patch).not.toHaveBeenCalled()
    nativePaste(grid, 'TRUE')
    await settle()
    expect(grid.textContent).not.toContain('This value cannot be pasted')
    expect(patch).toHaveBeenCalledTimes(1)
  })

  it('offers checkbox paste from the menu and reports invalid text there too', async () => {
    useLocale().setLocale('zh-CN')
    const { grid, cell, patch } = await mountGrid({ visibleFields: [done] })
    readText.mockResolvedValueOnce('FALSE').mockResolvedValueOnce('yes')
    for (let i = 0; i < 2; i++) {
      await openMenu(cell(1, 0))
      expect(action('粘贴')).toBeDefined()
      action('粘贴')!.click()
      await settle()
    }
    expect(patch.mock.calls).toEqual([['r2', 'done', false, 8]])
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent).toContain('该值无法粘贴到此字段。')
  })

  it('shows legacy checkbox text consistently when viewing and editing without rewriting it', async () => {
    const { cell, patch } = await mountGrid({
      visibleFields: [done],
      rows: [{ id: 'r1', version: 3, data: { done: 'true' } }, { id: 'r2', version: 8, data: { done: 'false' } }],
    })
    expect(cell(0, 0).querySelector('.meta-cell-renderer__bool')?.textContent).toBe('☑')
    expect(cell(1, 0).querySelector('.meta-cell-renderer__bool')?.textContent).toBe('☐')
    expect(cell(0, 0).querySelector('.meta-cell-renderer--positive')).not.toBeNull()
    expect(cell(1, 0).querySelector('.meta-cell-renderer--negative')).not.toBeNull()
    await openMenu(cell(1, 0))
    action('Edit cell')!.click()
    await settle()
    expect(cell(1, 0).querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false)
    cell(0, 0).click()
    await settle()
    expect(patch).not.toHaveBeenCalled()
  })

  it.each(['', 'invalid number', 'Infinity'])('does not clear a number for clipboard input "%s"', async text => {
    const { cell, patch, grid } = await mountGrid({
      rows: [{ id: 'r1', version: 3, data: { qty: 12 } }],
      visibleFields: [{ id: 'qty', name: 'Quantity', type: 'number' }],
    })
    readText.mockResolvedValueOnce(text)
    await openMenu(cell(0, 0))
    action('Paste')!.click()
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent?.trim()).toBeTruthy()
  })

  it('keeps native paste usable when the browser has no programmatic clipboard reader', async () => {
    Reflect.deleteProperty(navigator, 'clipboard')
    const { grid, cell, patch } = await mountGrid()
    grid.focus()
    cell(0, 0).click()
    await settle()
    await openMenu(cell(1, 1))
    action('Paste')!.click()
    await settle()
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent).toMatch(/Ctrl\+V|⌘V/)
    expect(document.activeElement).toBe(grid)
    expect(patch).not.toHaveBeenCalled()
    nativePaste(grid)
    await settle()
    expect(patch.mock.calls).toEqual([['r2', 'note', 'from keyboard', 8]])
  })

  it.each(['row order', 'row version', 'field order', 'view'])('cancels single-cell fallback after a change to %s', async change => {
    Reflect.deleteProperty(navigator, 'clipboard')
    const { grid, cell, state, patch } = await mountGrid()
    await openMenu(cell(0, 0))
    action('Paste')!.click()
    await settle()
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent).toMatch(/Ctrl\+V|⌘V/)

    if (change === 'row order') state.rows = [...state.rows].reverse()
    if (change === 'row version') state.rows[0].version++
    if (change === 'field order') state.visibleFields = [...state.visibleFields].reverse()
    if (change === 'view') state.rangeContextKey = 'sheet:another-view'
    await settle()
    nativePaste(grid)
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent).toMatch(/Select it again/i)
    expect(grid.querySelector('.meta-grid__cell--focused')).toBeNull()
    nativePaste(grid)
    await settle()
    expect(patch).not.toHaveBeenCalled()

    await openMenu(cell(1, 0))
    action('Paste')!.click()
    await settle()
    nativePaste(grid)
    await settle()
    const retryRow = state.rows[1]
    expect(patch.mock.calls).toEqual([[retryRow.id, state.visibleFields[0].id, 'from keyboard', retryRow.version]])
  })

  it.each(['row order', 'row version', 'field order', 'view'])('cancels range fallback after a change to %s', async change => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    Reflect.deleteProperty(navigator, 'clipboard')
    const commitRange = vi.fn(async () => undefined)
    const { grid, cell, state, patch } = await mountGrid({ commitRange })
    await selectRange(cell(0, 0), cell(0, 1))
    await openMenu(cell(0, 1))
    action('Paste into range')!.click()
    await settle()
    expect(grid.querySelector('[data-test="range-status"]')?.textContent).toMatch(/Ctrl\+V|⌘V/)

    if (change === 'row order') state.rows = [...state.rows].reverse()
    if (change === 'row version') state.rows[0].version++
    if (change === 'field order') state.visibleFields = [...state.visibleFields].reverse()
    if (change === 'view') state.rangeContextKey = 'sheet:another-view'
    await settle()
    nativePaste(grid)
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(commitRange).not.toHaveBeenCalled()
    expect(grid.querySelector('[data-test="range-status"]')?.textContent).toMatch(/select.*again/i)
    expect(grid.querySelector('.meta-grid__cell--focused, .meta-grid__cell--range')).toBeNull()
    nativePaste(grid)
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(commitRange).not.toHaveBeenCalled()

    await selectRange(cell(1, 0), cell(1, 1))
    await openMenu(cell(1, 1))
    action('Paste into range')!.click()
    await settle()
    nativePaste(grid, 'left\tright')
    await settle()
    const retryRow = state.rows[1]
    expect(commitRange.mock.calls).toEqual([[
      [
        { recordId: retryRow.id, fieldId: state.visibleFields[0].id, value: 'left', expectedVersion: retryRow.version },
        { recordId: retryRow.id, fieldId: state.visibleFields[1].id, value: 'right', expectedVersion: retryRow.version },
      ],
    ]])
  })

  describe.each([false, true])('new copy after a canceled paste (range enabled: %s)', enabled => {
    function deferCopy() {
      let finish!: () => void
      writeText.mockReturnValueOnce(new Promise<undefined>(done => { finish = () => done(undefined) }))
      return finish
    }

    async function cancelPaste() {
      vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', String(enabled))
      const commitRange = vi.fn(async () => undefined)
      const fixture = await mountGrid({ commitRange })
      const { grid, cell, state } = fixture
      const select = async (row: number) => {
        if (enabled) await selectRange(cell(row, 0), cell(row, 1))
        else { cell(row, 0).click(); await settle() }
      }
      const selectCell = async (row: number, col: number) => {
        if (enabled) await selectRange(cell(row, col), cell(row, col))
        else { cell(row, col).click(); await settle() }
      }
      const requestPaste = async () => {
        readText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
        await select(0)
        await openMenu(cell(0, 0))
        action(enabled ? 'Paste into range' : 'Paste')!.click()
        await settle()
        expect(grid.textContent).toMatch(/Ctrl\+V|⌘V/)
      }
      await requestPaste()
      state.rows.reverse()
      await settle()
      const remountGrid = async () => {
        state.key = 1
        await settle()
        expect(grid.isConnected).toBe(false)
        state.key = 0
        await settle()
        const nextGrid = container.querySelector<HTMLElement>('.meta-grid')!
        expect(nextGrid).not.toBe(grid)
        nextGrid.focus()
        return nextGrid
      }
      return { ...fixture, commitRange, select, selectCell, requestPaste, remountGrid }
    }

    it.each(['keyboard', 'menu', 'delayed arrow', 'delayed pointer'])('pastes the new %s copy into the new target on the first attempt', async method => {
      const { grid, cell, patch, commitRange, select } = await cancelPaste()
      await select(1)
      const finish = method.startsWith('delayed') ? deferCopy() : null
      if (method === 'menu') {
        await openMenu(cell(1, 0))
        action(enabled ? 'Copy range' : 'Copy cell')!.click()
      } else {
        grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: !finish, metaKey: !!finish, bubbles: true }))
      }
      await settle()
      expect(writeText.mock.calls).toEqual([[enabled ? 'Alpha\tfirst' : 'Alpha']])
      // The same coordinates now belong to r2. An explicit new selection must count.
      if (method === 'delayed arrow') grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      else await select(0)
      finish?.()
      await settle()
      nativePaste(grid, writeText.mock.calls[0][0])
      await settle()
      expect(patch.mock.calls).toEqual(enabled ? [] : [['r2', 'title', 'Alpha', 8]])
      expect(commitRange.mock.calls).toEqual(enabled ? [[[
        { recordId: 'r2', fieldId: 'title', value: 'Alpha', expectedVersion: 8 },
        { recordId: 'r2', fieldId: 'note', value: 'first', expectedVersion: 8 },
      ]]] : [])
    })

    it('accepts a keyboard destination selected while the new copy is still completing', async () => {
      const { grid, cell, patch, commitRange, select } = await cancelPaste()
      await select(1)
      const finish = deferCopy()
      // Right-click a single cell outside the selection, without moving the focused cell.
      await openMenu(cell(0, 1))
      action('Copy cell')!.click()
      await settle()
      expect(writeText).toHaveBeenCalledWith('second')
      grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      finish()
      await settle()
      nativePaste(grid, 'second')
      await settle()
      expect(patch.mock.calls).toEqual(enabled ? [] : [['r2', 'title', 'second', 8]])
      expect(commitRange.mock.calls).toEqual(enabled
        ? [[[{ recordId: 'r2', fieldId: 'title', value: 'second', expectedVersion: 8 }]]] : [])
    })

    it.each([
      'old write rejected', 'old write overwrote clipboard', 'latest write pending', 'both complete in order',
      'remounted: old write rejected', 'remounted: old write overwrote clipboard',
      'remounted: third copy failed after old write overwrote clipboard',
    ])(
      'only pastes the latest keyboard copy with overlapping writes (%s)', async outcome => {
        const { grid: originalGrid, cell, state, patch, commitRange, selectCell, remountGrid } = await cancelPaste()
        let grid = originalGrid
        const remount = outcome.startsWith('remounted:')
        const denied = outcome.endsWith('old write rejected')
        const overwritten = outcome.endsWith('old write overwrote clipboard')
        const thirdFailed = outcome.includes('third copy failed')
        const copy = () => grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
        let clipboard = ''
        const writes: { finish: () => void; deny: () => void }[] = []
        writeText.mockImplementation(text => new Promise<undefined>((resolve, reject) => {
          writes.push({
            finish: () => { clipboard = text; resolve(undefined) },
            deny: () => reject(new DOMException('Denied', 'NotAllowedError')),
          })
        }))
        const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
        const fallback = vi.fn(() => {
          clipboard = (document.activeElement as HTMLTextAreaElement).value
          return true
        })
        Object.defineProperty(document, 'execCommand', { value: fallback, configurable: true })
        try {
          await selectCell(1, 0)
          copy()
          if (remount) grid = await remountGrid()
          await selectCell(1, 1)
          copy()
          expect(writeText.mock.calls).toEqual([['Alpha'], ['first']])
          await selectCell(0, 0)
          if (denied || overwritten) {
            writes[1].finish()
            await settle()
            if (thirdFailed) {
              copy()
              expect(writeText).toHaveBeenLastCalledWith('Beta')
            }
            if (denied) writes[0].deny()
            else writes[0].finish()
          } else {
            writes[0].finish()
            await settle()
            if (outcome === 'both complete in order') writes[1].finish()
          }
          await settle()
          expect(fallback).not.toHaveBeenCalled()
          expect(writeText).toHaveBeenCalledTimes(thirdFailed ? 3 : 2)
          if (thirdFailed) {
            fallback.mockReturnValueOnce(false)
            writes[2].deny()
            await settle()
            expect(fallback).toHaveBeenCalledOnce()
            grid.focus()
          }
          const stale = outcome === 'latest write pending' || overwritten
          expect(clipboard).toBe(stale ? 'Alpha' : 'first')
          nativePaste(grid, clipboard)
          if (outcome === 'latest write pending') writes[1].finish()
          await settle()
          if (stale) {
            expect(patch).not.toHaveBeenCalled()
            expect(commitRange).not.toHaveBeenCalled()
            if (!overwritten) return
            expect(grid.textContent).toMatch(/copy again/i)
            if (remount && !thirdFailed) {
              // A menu copy does not choose a new destination. The old coordinates have changed owners.
              state.rows.reverse()
              await settle()
              await openMenu(cell(0, 1))
              action('Copy cell')!.click()
              writes[2].finish()
              await settle()
              nativePaste(grid, clipboard)
              await settle()
              expect(patch).not.toHaveBeenCalled()
              expect(commitRange).not.toHaveBeenCalled()
              state.rows.reverse()
              await settle()
            }
            await selectCell(1, 1)
            copy()
            expect(writeText).toHaveBeenLastCalledWith('first')
            writes[writes.length - 1].finish()
            await settle()
            await selectCell(0, 0)
            nativePaste(grid, clipboard)
            await settle()
          }
          expect(patch.mock.calls).toEqual(enabled ? [] : [['r2', 'title', 'first', 8]])
          expect(commitRange.mock.calls).toEqual(enabled
            ? [[[{ recordId: 'r2', fieldId: 'title', value: 'first', expectedVersion: 8 }]]] : [])
        } finally {
          if (original) Object.defineProperty(document, 'execCommand', original)
          else Reflect.deleteProperty(document, 'execCommand')
        }
      },
    )

    it.each([
      ['before', 'direct'], ['before', 'ArrowUp'], ['before', 'reselect'],
      ['after', 'direct'], ['after', 'ArrowUp'], ['after', 'reselect'], ['after', 'copy again'],
      ...(enabled ? [['after', 'Shift+ArrowDown']] : []),
    ])('requires a new destination if loading starts %s the recovery copy finishes (%s)', async (when, gesture) => {
      const { cell, state, patch, commitRange, selectCell, remountGrid } = await cancelPaste()
      const copySource = async (col: number) => {
        await openMenu(cell(1, col))
        action('Copy cell')!.click()
        await settle()
      }
      const finishOld = deferCopy()
      await copySource(0)
      const grid = await remountGrid()
      await copySource(1)
      await selectCell(0, 0)
      finishOld()
      await settle()
      nativePaste(grid, 'Alpha')
      await settle()
      expect(grid.textContent).toMatch(/copy again/i)
      expect(patch).not.toHaveBeenCalled()
      expect(commitRange).not.toHaveBeenCalled()

      const finishRecovery = deferCopy()
      await copySource(1)
      expect(writeText.mock.calls).toEqual([['Alpha'], ['first'], ['first']])
      if (when === 'after') { finishRecovery(); await settle() }
      await selectCell(0, 0)
      // Loading replaces the row at the old coordinates, even though the grid itself survives.
      state.loading = true
      await settle()
      state.rows = [...state.rows].reverse()
      await settle()
      state.loading = false
      await settle()
      // A real destination selected after loading must survive even a late copy completion.
      if (gesture === 'reselect') await selectCell(1, 0)
      if (when === 'before') { finishRecovery(); await settle() }
      if (gesture !== 'reselect') {
        if (gesture === 'copy again') {
          await openMenu(cell(0, 1))
          action('Copy cell')!.click()
          await settle()
          expect(writeText).toHaveBeenCalledTimes(4)
        }
        expect(document.activeElement).toBe(grid)
        if (gesture.includes('Arrow')) grid.dispatchEvent(new KeyboardEvent('keydown', {
          key: gesture.replace('Shift+', ''), shiftKey: gesture.startsWith('Shift+'), bubbles: true,
        }))
        nativePaste(grid, 'first')
        await settle()
        expect(patch).not.toHaveBeenCalled()
        expect(commitRange).not.toHaveBeenCalled()
        expect(grid.textContent).toMatch(/select.*again/i)
        await selectCell(1, 0)
      }
      nativePaste(grid, 'first')
      await settle()
      expect(patch.mock.calls).toEqual(enabled ? [] : [['r2', 'title', 'first', 8]])
      expect(commitRange.mock.calls).toEqual(enabled
        ? [[[{ recordId: 'r2', fieldId: 'title', value: 'first', expectedVersion: 8 }]]] : [])
    })

    it.each(['no copy', 'failed copy', 'no selection', 'another reorder', 'view change', 'newer paste'])(
      'keeps the old shortcut from writing after %s', async scenario => {
        const { grid, cell, state, patch, commitRange, select, requestPaste } = await cancelPaste()
        if (scenario === 'failed copy') writeText.mockRejectedValueOnce(new Error('Denied'))
        const finish = scenario === 'newer paste' ? deferCopy() : null
        if (scenario !== 'no copy') {
          await openMenu(cell(1, 0))
          action('Copy cell')!.click()
          await settle()
          expect(writeText).toHaveBeenCalledWith('Alpha')
        }
        if (finish) {
          await requestPaste()
          state.rows.reverse()
          await settle()
          finish()
          await settle()
        }
        if (scenario !== 'no selection') await select(0)
        if (scenario === 'another reorder') {
          state.rows.reverse()
          await settle()
        }
        if (scenario === 'view change') {
          state.rangeContextKey = 'sheet:other'
          await settle()
        }
        nativePaste(grid, 'must not write')
        await settle()
        expect(patch).not.toHaveBeenCalled()
        expect(commitRange).not.toHaveBeenCalled()
        expect(grid.textContent).toMatch(/select.*again/i)
      },
    )
  })

  describe.each(['reorder', 'version', 'permissions'])('invalidated range after a second %s change', change => {
    it.each(['ArrowUp', 'ArrowLeft', 'Shift+ArrowLeft'])('does not reselect a stale coordinate on a boundary %s', async key => {
      vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
      const commitRange = vi.fn(async () => undefined)
      const { grid, cell, state, patch } = await mountGrid({ commitRange })
      readText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
      await selectRange(cell(0, 0), cell(0, 1))
      grid.querySelector<HTMLButtonElement>('[data-test="range-paste"]')!.click()
      await settle()
      expect(grid.textContent).toMatch(/Ctrl\+V|⌘V/)
      state.rows.reverse()
      await settle()
      await selectRange(cell(1, 1), cell(1, 1))
      grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
      await settle()
      expect(writeText.mock.calls).toEqual([['first']])
      await selectRange(cell(0, 0), cell(0, 0))
      if (change === 'reorder') state.rows.reverse()
      if (change === 'version') state.rows[0].version++
      if (change === 'permissions') state.fieldReadOnlyIds.push('note')
      await settle()
      expect(grid.querySelector('.meta-grid__cell--range')).toBeNull()
      grid.dispatchEvent(new KeyboardEvent('keydown', {
        key: key.replace('Shift+', ''), shiftKey: key.startsWith('Shift+'), bubbles: true, cancelable: true,
      }))
      await settle()
      nativePaste(grid, 'first')
      await settle()
      expect(commitRange).not.toHaveBeenCalled()
      expect(patch).not.toHaveBeenCalled()
      expect(grid.textContent).toMatch(/select.*again/i)
    })
  })

  it.each(['part\tA', 'line one\nline two'])('round-trips a keyboard copy of a single cell containing %j', async text => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'false')
    const { grid, cell, state, patch } = await mountGrid()
    state.rows[0].data.note = text
    await settle()
    grid.focus()
    cell(0, 1).click()
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
    await settle()
    expect(writeText).toHaveBeenCalledOnce()
    cell(1, 1).click()
    nativePaste(grid, writeText.mock.calls[0][0])
    await settle()
    expect(patch.mock.calls).toEqual([['r2', 'note', text, 8]])
  })

  it('does not reuse a previous successful copy if a later range copy is too large to serialize', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const { grid, cell, state, patch } = await mountGrid({ commitRange })
    readText.mockRejectedValueOnce(new Error('Denied'))
    await selectRange(cell(0, 0), cell(0, 1))
    grid.querySelector<HTMLButtonElement>('[data-test="range-paste"]')!.click()
    await settle()
    await selectRange(cell(1, 0), cell(1, 1))
    const copy = grid.querySelector<HTMLButtonElement>('[data-test="range-copy"]')!
    copy.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['Beta\tsecond']])
    state.visibleFields = Array.from({ length: 501 }, (_, i) => ({ ...title, id: 'field-' + i }))
    await settle()
    await selectRange(cell(0, 0), cell(1, 500))
    copy.click()
    await settle()
    expect(grid.querySelector('[data-test="range-status"]')?.textContent).toMatch(/1,000/)
    expect(writeText).toHaveBeenCalledOnce()
    await selectRange(cell(0, 0), cell(0, 1))
    nativePaste(grid, 'Beta\tsecond')
    await settle()
    expect(commitRange).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
    expect(grid.textContent).toMatch(/select.*again/i)
  })

  it.each(['click', 'arrow', 'shift-arrow', 'outside'])('discards a range read if focus moves by %s', async gesture => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const { grid, cell, patch } = await mountGrid({ commitRange })
    let resolve!: (text: string) => void
    readText.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
    await selectRange(cell(0, 0), cell(0, 1))
    await openMenu(cell(0, 1))
    action('Paste into range')!.click()
    await settle()
    expect(readText).toHaveBeenCalledOnce()

    if (gesture === 'click') cell(1, 0).click()
    if (gesture === 'arrow' || gesture === 'shift-arrow') {
      grid.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowDown', shiftKey: gesture === 'shift-arrow', bubbles: true, cancelable: true,
      }))
    }
    if (gesture === 'outside') {
      const button = document.createElement('button')
      container.appendChild(button)
      button.focus()
      expect(document.activeElement).toBe(button)
    }
    await settle()
    resolve('outdated')
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(commitRange).not.toHaveBeenCalled()
    if (gesture === 'shift-arrow') expect(grid.querySelectorAll('.meta-grid__cell--range')).toHaveLength(4)
  })

  it('keeps the range fixed on Shift+Arrow while a write is already in progress', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    let finish!: () => void
    const commitRange = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const { grid, cell, patch } = await mountGrid({ commitRange })
    await selectRange(cell(0, 0), cell(0, 1))
    await openMenu(cell(0, 1))
    action('Paste into range')!.click()
    await settle()
    expect(commitRange).toHaveBeenCalledOnce()
    grid.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true,
    }))
    await settle()
    expect(grid.querySelectorAll('.meta-grid__cell--range')).toHaveLength(2)
    expect(cell(0, 0).classList.contains('meta-grid__cell--focused')).toBe(true)
    finish()
    await settle()
    expect(commitRange).toHaveBeenCalledOnce()
    expect(patch).not.toHaveBeenCalled()
    expect(grid.querySelector('[data-test="range-status"]')?.textContent).toMatch(/Range saved/i)
  })

  it('offers keyboard fallback on range clipboard denial and reports a size mismatch separately', async () => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const { grid, cell, patch } = await mountGrid({ commitRange })
    const status = () => grid.querySelector('[data-test="range-status"]')?.textContent
    readText.mockRejectedValueOnce(new DOMException('Read denied', 'NotAllowedError'))
    await selectRange(cell(0, 0), cell(1, 0))
    await openMenu(cell(1, 0))
    action('Paste into range')!.click()
    await settle()
    expect(status()).toMatch(/Ctrl\+V|⌘V/)
    expect(document.activeElement).toBe(grid)

    nativePaste(grid, 'left\tright\r\n')
    await settle()
    expect(status()).toMatch(/adjust.*(?:selection|range)/i)
    expect(patch).not.toHaveBeenCalled()
    expect(commitRange).not.toHaveBeenCalled()
  })

  it.each(['view', 'lock', 'version', 'native paste'])('discards a delayed read after a change to %s', async change => {
    const { grid, cell, state, patch } = await mountGrid()
    let resolve!: (text: string) => void
    readText.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
    await openMenu(cell(0, 0))
    action('Paste')!.click()
    await settle()
    expect(readText).toHaveBeenCalledOnce()
    if (change === 'view') state.rangeContextKey = 'sheet:other-view'
    if (change === 'lock') state.rows[0].locked = true
    if (change === 'version') state.rows[0].version++
    if (change === 'native paste') nativePaste(grid)
    await settle()
    resolve('outdated')
    await settle()
    expect(patch.mock.calls).toEqual(change === 'native paste' ? [['r1', 'title', 'from keyboard', 3]] : [])
  })

  it.each(['asynchronous read', 'keyboard fallback'])('discards %s after the selected field changes type', async method => {
    const { grid, cell, state, patch } = await mountGrid()
    let resolve!: (text: string) => void
    if (method === 'asynchronous read') {
      readText.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
    await openMenu(cell(0, 0))
    action('Paste')!.click()
    await settle()
    state.visibleFields[0] = { ...title, type: 'number' }
    await settle()
    if (method === 'asynchronous read') resolve('0017')
    else nativePaste(grid, '0017')
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(grid.querySelector('.meta-grid__clipboard-status')?.textContent).toMatch(/Select it again/i)
  })

  it.each(['locked', 'row permission', 'field permission'])('allows copy but no writes with a %s restriction', async reason => {
    const { cell, state, patch } = await mountGrid({
      fieldReadOnlyIds: reason === 'field permission' ? ['note'] : [],
      rowActionOverrides: reason === 'row permission' ? { r2: { canEdit: false, canDelete: false, canComment: false } } : {},
    })
    if (reason === 'locked') state.rows[1].locked = true
    await settle()
    await openMenu(cell(1, 1))
    expect(action('Edit cell')).toBeUndefined()
    expect(action('Paste')).toBeUndefined()
    action('Copy cell')!.click()
    await settle()
    expect(writeText.mock.calls).toEqual([['second']])
    expect(patch).not.toHaveBeenCalled()
  })

  it('allows single-cell editing only on the manual row of a PLM column and never offers paste', async () => {
    const { cell, patch } = await mountGrid({
      visibleFields: [{ ...title, property: { humanWriteLock: 'plm_system' } }, note],
      manualRowRecordIds: ['r2'], manualRowFieldIds: ['title'], fieldReadOnlyIds: ['title'],
    })
    await openMenu(cell(0, 0))
    expect(action('Paste')).toBeUndefined()
    expect(action('Edit cell')).toBeUndefined()
    await openMenu(cell(1, 0))
    // A second right-click while the first menu was open must keep keyboard navigation in the new menu.
    expect(document.activeElement).toBe(action('Copy cell'))
    expect(action('Paste')).toBeUndefined()
    action('Edit cell')!.click()
    await settle()
    const input = cell(1, 0).querySelector<HTMLInputElement>('.meta-cell-editor__input')!
    expect(input.value).toBe('Beta')
    expect(rightClick(input)).toBe(false)
    expect(document.querySelector('.context-menu')).toBeNull()
    expect(patch).not.toHaveBeenCalled()
    input.value = 'Updated'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await settle()
    expect(patch.mock.calls).toEqual([['r2', 'title', 'Updated', 8]])
  })

  it('keeps browser actions on Shift+right-click, nested controls and selected text', async () => {
    const { cell } = await mountGrid()
    cell(0, 0).click()
    await settle()
    const target = cell(0, 0)
    expect(rightClick(target, { shiftKey: true })).toBe(false)
    expect(rightClick(target.querySelector<HTMLButtonElement>('.meta-grid__field-comment-action')!)).toBe(false)
    const text = target.querySelector<HTMLElement>('.meta-cell-renderer')!
    const selection = document.createRange()
    selection.selectNodeContents(text)
    document.getSelection()!.addRange(selection)
    expect(rightClick(text)).toBe(false)
    await settle()
    expect(document.querySelector('.context-menu')).toBeNull()
  })

  it('leaves an active text editor focused when another cell is right-clicked', async () => {
    const { cell, patch } = await mountGrid()
    const editor = document.createElement('textarea')
    container.appendChild(editor)
    editor.focus()
    const onBlur = vi.fn()
    editor.addEventListener('blur', onBlur)

    expect(rightClick(cell(1, 1))).toBe(false)
    await settle()
    expect(document.activeElement).toBe(editor)
    expect(document.querySelector('.context-menu')).toBeNull()
    expect(onBlur).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })

  it('dismisses the menu when the table scrolls away from the target', async () => {
    const { grid, cell, patch } = await mountGrid()
    await openMenu(cell(1, 1))
    const wrap = grid.querySelector<HTMLElement>('.meta-grid__table-wrap')!
    wrap.scrollLeft = 80
    wrap.dispatchEvent(new Event('scroll'))
    await settle()
    expect(document.querySelector('.context-menu')).toBeNull()
    expect(patch).not.toHaveBeenCalled()
  })

  it.each(['flat', 'grouped'])('targets the newly selected %s row number after a cell selection', async mode => {
    vi.stubEnv('VITE_MULTITABLE_RANGE_FILL_ENABLED', 'true')
    const commitRange = vi.fn(async () => undefined)
    const onExpandRecord = vi.fn()
    const { grid, cell, state, patch } = await mountGrid({
      commitRange, onExpandRecord, groupField: mode === 'grouped' ? title : null,
    })
    cell(0, 0).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    cell(0, 1).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await settle()
    expect(cell(0, 0).classList.contains('meta-grid__cell--focused')).toBe(true)
    expect(grid.querySelectorAll('.meta-grid__cell--range')).toHaveLength(2)

    grid.querySelectorAll<HTMLElement>('.meta-grid__row > .meta-grid__row-num')[1].click()
    await settle()
    expect(state.selectedRecordId).toBe('r2')
    expect(document.activeElement).toBe(grid)
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
    await settle()
    expect(action('Open record')).toBeDefined()
    expect(grid.querySelector('.meta-grid__cell--focused, .meta-grid__cell--range')).toBeNull()
    action('Open record')!.click()
    await settle()
    expect(onExpandRecord.mock.calls).toEqual([['r2']])
    expect(patch).not.toHaveBeenCalled()
    expect(commitRange).not.toHaveBeenCalled()
  })

  it.each([['ContextMenu', false], ['F10', false], ['F10', true]])('opens from the focused cell with %s and returns focus on Escape (within one millisecond: %s)', async (key, sameMoment) => {
    // Vue drops a listener attached in the millisecond of an event that a listener further in has already seen.
    if (sameMoment) dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    const { grid, cell, patch } = await mountGrid()
    grid.focus()
    cell(1, 1).click()
    await settle()
    const open = new KeyboardEvent('keydown', { key, shiftKey: key === 'F10', bubbles: true, cancelable: true })
    grid.dispatchEvent(open)
    await settle()
    expect(open.defaultPrevented).toBe(true)
    expect(action('Copy cell')).toBeDefined()
    expect(document.activeElement?.matches('[role="menuitem"]')).toBe(true)
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    expect(document.querySelector('.context-menu')).toBeNull()
    expect(document.activeElement).toBe(grid)
    expect(patch).not.toHaveBeenCalled()
  })
})
