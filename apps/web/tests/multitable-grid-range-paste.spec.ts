import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App } from 'vue'
import MetaGridRangeToolbar from '../src/multitable/components/MetaGridRangeToolbar.vue'
import { useGridRangeSelection } from '../src/multitable/composables/useGridRangeSelection'
import type { MetaField, MetaRecord } from '../src/multitable/types'
import type { RangeChange } from '../src/multitable/utils/grid-range-fill'

let app: App<Element> | null = null
let container: HTMLElement | null = null
let originalClipboard: PropertyDescriptor | undefined

beforeEach(() => { originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard') })
afterEach(() => {
  app?.unmount()
  app = null
  container?.remove()
  container = null
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

function clipboard(value: { readText?: () => Promise<string>; writeText?: (text: string) => Promise<void> }) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

function mountRange(copyValue?: (row: MetaRecord, field: MetaField) => unknown) {
  const state = reactive({
    enabled: true, editing: false, context: 'sheet:view', canWrite: true,
    fields: [{ id: 'name', name: 'Name', type: 'string' }, { id: 'date', name: 'Date', type: 'date' }] as MetaField[],
    rows: [
      { id: 'r1', version: 5, data: { name: 'A', date: '2029-01-02' } },
      { id: 'r2', version: 8, data: { name: 'B', date: '2029-01-03' } },
    ] as MetaRecord[],
  })
  const commit = vi.fn(async (_changes: RangeChange[]) => {})
  let range!: ReturnType<typeof useGridRangeSelection>
  container = document.body.appendChild(document.createElement('div'))
  app = createApp({
    setup() {
      const root = ref<HTMLElement | null>(null)
      range = useGridRangeSelection({
        root, enabled: () => state.enabled, editing: () => state.editing,
        rows: () => state.rows, fields: () => state.fields, contextKey: () => state.context,
        policyKey: () => String(state.canWrite), canWrite: () => state.canWrite,
        copyValue, commit, focus: () => {},
      })
      return () => h('div', { ref: root, tabindex: 0 }, [h(MetaGridRangeToolbar, {
        mode: range.mode.value, busy: range.busy.value, selected: !!range.selection.value,
        status: range.status.value, zh: false,
      })])
    },
  })
  app.mount(container)
  return { state, range, commit, root: container.firstElementChild, message: () => container?.querySelector('[data-test="range-status"]')?.textContent }
}

function deferredClipboard() {
  let resolve!: (text: string) => void
  let reject!: (error: Error) => void
  const promise = new Promise<string>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('range paste intent', () => {
  it.each(['unavailable', 'denied'])('uses native paste once for the exact range when clipboard API read is %s', async (reason) => {
    if (reason === 'unavailable') clipboard({})
    else clipboard({ readText: async () => { throw new DOMException('synthetic denial', 'NotAllowedError') } })
    const { range, commit, root, message } = mountRange()
    range.select({ row: 0, col: 0 })
    range.select({ row: 1, col: 0 }, true)
    await range.paste()
    await nextTick()
    expect(message()).toBe('Press Ctrl+V (⌘V on Mac) to paste into the range here.')
    expect(document.activeElement).toBe(root)
    expect(commit).not.toHaveBeenCalled()

    expect(range.pastePendingText('new')).toBe('handled')
    expect(range.pastePendingText('new')).toBeNull()
    await nextTick()
    expect(commit.mock.calls).toEqual([[[
      { recordId: 'r1', fieldId: 'name', value: 'new', expectedVersion: 5 },
      { recordId: 'r2', fieldId: 'name', value: 'new', expectedVersion: 8 },
    ]]])
  })

  it.each(['focus', 'version', 'field', 'context', 'permission', 'disabled', 'editing'] as const)(
    'consumes a stale native gesture after %s changes without writing', async (change) => {
      clipboard({})
      const { state, range, commit } = mountRange()
      range.select({ row: 0, col: 0 })
      await range.paste()
      switch (change) {
        case 'focus': range.invalidatePaste(); break
        case 'version': state.rows[0].version++; break
        case 'field': state.fields.reverse(); break
        case 'context': state.context = 'sheet:next'; break
        case 'permission': state.canWrite = false; break
        case 'disabled': state.enabled = false; break
        case 'editing': state.editing = true; break
      }
      expect(range.pastePendingText('wrong target')).toBe('stale')
      expect(range.status.value).toBe('STALE')
      expect(range.pastePendingText('wrong target')).toBeNull()
      expect(commit).not.toHaveBeenCalled()
    },
  )

  it.each(['resolves', 'rejects'])('releases a canceled read and preserves the newer read when the canceled one later %s', async (result) => {
    const oldRead = deferredClipboard()
    const newRead = deferredClipboard()
    const readText = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise)
    clipboard({ readText })
    const { range, commit } = mountRange()
    range.select({ row: 0, col: 0 })
    const canceled = range.paste()
    expect(range.busy.value).toBe(true)
    range.select({ row: 1, col: 0 })
    expect(range.busy.value).toBe(false)
    expect(range.pastePendingText('pending shortcut')).toBe('stale')
    expect(commit).not.toHaveBeenCalled()
    const current = range.paste()
    expect(range.busy.value).toBe(true)

    if (result === 'resolves') oldRead.resolve('wrong target')
    else oldRead.reject(new DOMException('synthetic denial', 'NotAllowedError'))
    await canceled
    expect(range.busy.value).toBe(true)
    expect(range.pastePendingText('late fallback')).toBeNull()
    expect(commit).not.toHaveBeenCalled()

    newRead.resolve('correct target')
    await current
    expect(range.busy.value).toBe(false)
    expect(commit.mock.calls).toEqual([[[{ recordId: 'r2', fieldId: 'name', value: 'correct target', expectedVersion: 8 }]]])
  })

  it('releases a stale fallback when an explicit new single-cell command supersedes it', async () => {
    clipboard({})
    const { range, commit } = mountRange()
    range.select({ row: 0, col: 0 })
    await range.paste()
    range.invalidatePaste()
    range.clearPendingPaste()
    expect(range.pastePendingText('new single intent')).toBeNull()
    expect(commit).not.toHaveBeenCalled()
  })

  it.each([
    ['a\tb\nc', 'Clipboard is not a valid rectangular table.'],
    ['a\tb\tc', 'Clipboard dimensions do not fit the selected range. Adjust the selection and try again.'],
  ])('distinguishes clipboard format from dimensions without submitting data', async (text, expected) => {
    clipboard({ readText: async () => text })
    const { range, commit, message } = mountRange()
    range.select({ row: 0, col: 0 })
    range.select({ row: 1, col: 1 }, true)
    await range.paste()
    await nextTick()
    expect(message()).toBe(expected)
    expect(range.pastePendingText('unrelated')).toBeNull()
    expect(commit).not.toHaveBeenCalled()
  })

  it('copies the display projection without changing the stored values used by writes', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    clipboard({ writeText, readText: async () => '2029-01-04' })
    const { range, state, commit } = mountRange((_row, field) => field.id === 'date' ? '2029-01-04' : undefined)
    range.select({ row: 0, col: 1 })
    await range.copy()
    expect(writeText.mock.calls).toEqual([['2029-01-04']])
    await range.paste()
    expect(state.rows[0].data.date).toBe('2029-01-02')
    expect(commit.mock.calls).toEqual([[[{ recordId: 'r1', fieldId: 'date', value: '2029-01-04', expectedVersion: 5 }]]])
  })
})
