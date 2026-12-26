import { canReadClipboardText, copyText, readClipboardText } from '../../utils/clipboard'
import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { MetaField, MetaRecord } from '../types'
import {
  parseClipboardMatrix, planRangeFillWithSkips, planRangePasteWithSkips, rangeContains, rangeFromPoints,
  serializeClipboardMatrix, cloneRangeValue, snapshotProjectedDate,
  type CellPoint, type CellRange, type FillMode, type RangeChange, type RangePlan,
} from '../utils/grid-range-fill'

interface Options {
  root: Ref<HTMLElement | null>
  enabled: () => boolean
  editing: () => boolean
  rows: () => MetaRecord[]
  fields: () => MetaField[]
  contextKey: () => string
  policyKey: () => string
  canWrite: (recordId: string, field: MetaField) => boolean
  /** Undefined uses the stored cell, null marks an unresolved projection. */
  projectedDate?: (recordId: string, fieldId: string) => string | null | undefined
  copyValue?: (row: MetaRecord, field: MetaField) => unknown
  copyMatrix?: (values: unknown[][]) => Promise<boolean>
  commit: (changes: RangeChange[]) => Promise<unknown>
  focus: (point: CellPoint) => void
}

type Drag = { kind: 'select'; signature: string }
  | { kind: 'fill'; source: CellRange; mode: FillMode; signature: string; rows: MetaRecord[] }

type PasteTarget = { range: CellRange; signature: string; context: string; generation: number }
const STALE_PASTE = Symbol('stale range paste')

export function useGridRangeSelection(options: Options) {
  const anchor = ref<CellPoint | null>(null)
  const end = ref<CellPoint | null>(null)
  const preview = ref<CellRange | null>(null)
  const mode = ref<FillMode>('copy')
  const busy = ref(false)
  const status = ref('')
  const enabled = computed(options.enabled)
  const selection = computed(() => anchor.value && end.value ? rangeFromPoints(anchor.value, end.value) : null)
  const signature = computed(() => !enabled.value ? 'disabled' : JSON.stringify([
    options.contextKey(), options.policyKey(),
    options.rows().map(row => [row.id, row.version, row.locked]), options.fields(),
  ]))
  let drag: Drag | null = null
  let generation = 0
  let pasteTurn = 0
  let copying: symbol | null = null
  let clipboardRead: { offerShortcut: boolean } | null = null
  let nativePaste: PasteTarget | typeof STALE_PASTE | null = null

  function invalidatePaste() {
    const canceled = clipboardRead
    if (canceled) {
      clipboardRead = null
      busy.value = false
      status.value = 'STALE'
    }
    if (canceled?.offerShortcut || (nativePaste && nativePaste !== STALE_PASTE)) {
      // The next native paste must still be consumed, including with range mode disabled.
      nativePaste = STALE_PASTE
      status.value = 'STALE'
    }
  }

  function clearPendingPaste() {
    const hadIntent = clipboardRead !== null || nativePaste !== null
    invalidatePaste()
    nativePaste = null
    if (hadIntent) status.value = ''
  }

  function clear() {
    invalidatePaste()
    generation++
    drag = null
    anchor.value = end.value = null
    preview.value = null
  }
  watch(signature, () => {
    if (drag || busy.value) status.value = 'STALE'
    clear()
  }, { flush: 'sync' })
  watch(options.editing, editing => { if (editing) clear() }, { flush: 'sync' })
  // PASTE_BUSY only describes the operation that was running; an operation that ends without a status
  // of its own (e.g. nothing to write) must not leave it on screen.
  watch(busy, isBusy => { if (!isBusy && status.value === 'PASTE_BUSY') status.value = '' })

  function valid(point: CellPoint) {
    return point.row >= 0 && point.col >= 0 && point.row < options.rows().length && point.col < options.fields().length
  }
  function snapshotRows(source: CellRange) {
    // A calculated date may have no key in row.data. Capture the selected fields by ID at handle press.
    const fields = options.fields().slice(source.left, source.right + 1)
    return options.rows().map((row, index) => {
      if (index < source.top || index > source.bottom) return { ...row, data: {} }
      const data = Object.fromEntries(fields.map(field => {
        const date = options.projectedDate?.(row.id, field.id)
        return [field.id, date === undefined ? cloneRangeValue(row.data[field.id]) : snapshotProjectedDate(date)]
      }))
      return { ...row, data }
    })
  }
  // Copy already captured its source. Only a pending write must freeze the selection.
  function selectionLocked() {
    return busy.value && !clipboardRead && !copying
  }
  function select(point: CellPoint, extend = false) {
    if (!enabled.value || selectionLocked() || options.editing() || !valid(point)) return
    invalidatePaste()
    generation++
    if (!extend || !anchor.value) anchor.value = { ...point }
    end.value = { ...point }
    status.value = ''
  }
  function pointerDown(event: MouseEvent, row: number, col: number) {
    if (!enabled.value || selectionLocked() || options.editing() || event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('button, input, select, textarea, a, [contenteditable="true"]')) return
    event.preventDefault()
    const point = { row, col }
    select(point, event.shiftKey)
    options.focus(point)
    options.root.value?.focus({ preventScroll: true })
    // The browser would have moved its caret to the cell. Left where it was, such as on a row's checkbox, the next
    // paste is dispatched there.
    window.getSelection()?.removeAllRanges()
    if (selection.value) drag = { kind: 'select', signature: signature.value }
  }
  function startFill(event: MouseEvent) {
    if (!enabled.value || busy.value || options.editing() || event.button !== 0 || !selection.value) return
    event.preventDefault()
    invalidatePaste()
    generation++
    const source = { ...selection.value }
    drag = { kind: 'fill', source, mode: mode.value, signature: signature.value, rows: snapshotRows(source) }
    preview.value = { ...selection.value }
    status.value = ''
    options.root.value?.focus({ preventScroll: true })
  }
  function fillTarget(source: CellRange, point: CellPoint): CellRange {
    const vertical = Math.max(source.top - point.row, point.row - source.bottom, 0)
    const horizontal = Math.max(source.left - point.col, point.col - source.right, 0)
    return vertical >= horizontal
      ? { ...source, top: Math.min(source.top, point.row), bottom: Math.max(source.bottom, point.row) }
      : { ...source, left: Math.min(source.left, point.col), right: Math.max(source.right, point.col) }
  }
  function pointerEnter(row: number, col: number) {
    if (!drag || !valid({ row, col })) return
    if (drag.kind === 'select') end.value = { row, col }
    else preview.value = fillTarget(drag.source, { row, col })
  }
  function reportError(error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String(error.code) : error instanceof Error ? error.message : ''
    status.value = ['INVALID_RANGE', 'TOO_LARGE', 'INVALID_CLIPBOARD', 'PASTE_SIZE_MISMATCH', 'OUT_OF_BOUNDS', 'READ_ONLY',
      'INVALID_VALUE', 'REQUIRED_FIELD', 'INCOMPATIBLE_TYPE', 'INVALID_SERIES', 'RANGE_STALE', 'RANGE_READ_ONLY', 'RANGE_BUSY'].includes(code)
      ? code : 'FAILED'
  }
  async function commit({ changes, skippedLockedCells, skippedRequiredCells, skippedDates }: RangePlan, context: string) {
    if (!changes.length) {
      if (options.contextKey() !== context) return
      if (skippedDates && skippedRequiredCells) status.value = 'DATES_REQUIRED_SKIPPED'
      else if (skippedDates) status.value = skippedLockedCells ? 'PLM_DATES_SKIPPED' : 'DATES_SKIPPED'
      else if (skippedRequiredCells) status.value = skippedLockedCells ? 'REQUIRED_AND_PLM' : 'REQUIRED_FIELD'
      else if (skippedLockedCells) status.value = 'READ_ONLY_PLM_SYSTEM'
      return
    }
    try {
      await options.commit(changes)
    } catch (error) {
      // The write succeeded but its read-back failed. Do not invite replaying an already saved batch.
      if (error instanceof Error && error.message === 'RANGE_REFRESH_REQUIRED') {
        if (options.contextKey() === context) status.value = 'RANGE_REFRESH_REQUIRED'
        return
      }
      throw error
    }
    // A successful projection can change row versions and clear selection; do not label it stale.
    if (options.contextKey() !== context) return
    if (skippedDates && skippedRequiredCells) status.value = 'DONE_DATES_REQUIRED_SKIPPED'
    else if (skippedDates) status.value = skippedLockedCells ? 'DONE_PLM_DATES_SKIPPED' : 'DONE_DATES_SKIPPED'
    else if (skippedRequiredCells) status.value = skippedLockedCells ? 'DONE_REQUIRED_AND_PLM_SKIPPED' : 'DONE_REQUIRED_SKIPPED'
    else status.value = skippedLockedCells ? 'DONE_PLM_SKIPPED' : 'DONE'
  }
  async function pointerUp(event: MouseEvent) {
    if (event.button !== 0) return
    const pending = drag
    if (!pending) return
    const cell = event.target instanceof Element
      ? event.target.closest<HTMLElement>('[data-range-row][data-range-col]') : null
    if (!cell || !options.root.value?.contains(cell) || pending.signature !== signature.value) { clear(); return }
    const point = { row: Number(cell.dataset.rangeRow), col: Number(cell.dataset.rangeCol) }
    if (!valid(point)) { clear(); return }
    pointerEnter(point.row, point.col)
    drag = null
    const target = preview.value
    preview.value = null
    if (pending.kind !== 'fill' || !target) return
    busy.value = true
    try {
      const plan = planRangeFillWithSkips({ rows: pending.rows, fields: options.fields(), source: pending.source,
        target, mode: pending.mode, canWrite: options.canWrite })
      await commit(plan, options.contextKey())
    } catch (error) {
      if (pending.signature === signature.value) reportError(error)
    } finally { busy.value = false }
  }
  async function copy() {
    if (!enabled.value || (busy.value && !copying) || options.editing() || !selection.value) return
    const target = selection.value
    const copyValue = options.copyValue ?? ((row: MetaRecord, field: MetaField) => row.data[field.id])
    const matrix = options.rows().slice(target.top, target.bottom + 1).map(row =>
      options.fields().slice(target.left, target.right + 1).map(field => copyValue(row, field)))
    const before = signature.value
    const epoch = generation
    const request = Symbol('range copy')
    copying = request
    busy.value = true
    try {
      const ok = await (options.copyMatrix?.(matrix) ?? copyText(serializeClipboardMatrix(matrix)))
      if (copying === request && epoch === generation && before === signature.value) status.value = ok ? 'COPIED' : 'CLIPBOARD'
    } catch (error) {
      if (copying === request && epoch === generation && before === signature.value) reportError(error)
    } finally {
      if (copying === request) {
        copying = null
        busy.value = false
      }
    }
  }

  // A drag can still extend its bounds after pointer-down. Bind the originating selection
  // and its row/field/version/policy signature, not just the coordinates under the pointer.
  function bindSelection(row: number, col: number) {
    if (!selected(row, col)) return
    const epoch = generation
    const before = signature.value
    return () => epoch === generation && before === signature.value && selected(row, col)
  }

  function capturePasteTarget(range: CellRange): PasteTarget {
    return { range: { ...range }, signature: signature.value, context: options.contextKey(), generation }
  }

  function canPasteInto(target: PasteTarget): boolean {
    const range = selection.value
    return enabled.value && !options.editing() && target.generation === generation && target.signature === signature.value
      && range !== null && range.top === target.range.top && range.left === target.range.left
      && range.bottom === target.range.bottom && range.right === target.range.right
  }

  function requestNativePaste(target: PasteTarget) {
    nativePaste = target
    status.value = 'CLIPBOARD_USE_SHORTCUT'
    options.root.value?.focus({ preventScroll: true })
  }

  // A menu or toolbar click must use the async browser clipboard. If it cannot be read, the next
  // native gesture belongs to this exact range until consumed, invalidated or explicitly replaced.
  async function paste(read = readClipboardText) {
    if (!enabled.value || busy.value || options.editing() || !selection.value) return
    clearPendingPaste()
    pasteTurn++
    const target = capturePasteTarget(selection.value)
    if (!canReadClipboardText()) {
      requestNativePaste(target)
      return
    }
    await pasteFrom(target, read, true)
  }

  function pastePendingText(text: string): 'handled' | 'stale' | null {
    const target = nativePaste
    if (!target) return null
    nativePaste = null
    if (target === STALE_PASTE || !canPasteInto(target)) {
      status.value = 'STALE'
      return 'stale'
    }
    if (busy.value) status.value = 'PASTE_BUSY'
    else void pasteFrom(target, () => Promise.resolve(text))
    return 'handled'
  }

  // Keyboard paste: the text already read from the native paste event. Same pipeline as the button.
  // The paste event is already preventDefault-ed by the caller, so every "not now" says why.
  function pasteText(text: string, focus: CellPoint) {
    if (!enabled.value || options.editing()) return false
    if (busy.value) { status.value = 'PASTE_BUSY'; return true }
    if (!selection.value) select(focus)
    if (!selection.value) { status.value = 'PASTE_NO_TARGET'; return true }
    void pasteFrom(capturePasteTarget(selection.value), () => Promise.resolve(text))
    return true
  }

  async function pasteFrom(target: PasteTarget, read: () => Promise<string>, offerShortcut = false) {
    const request = { offerShortcut }
    clipboardRead = request
    busy.value = true
    let text: string
    try {
      text = await read()
    } catch {
      if (clipboardRead !== request) return
      clipboardRead = null
      busy.value = false
      if (!canPasteInto(target)) status.value = 'STALE'
      else if (offerShortcut) requestNativePaste(target)
      return
    }
    if (clipboardRead !== request) return
    clipboardRead = null
    try {
      if (!canPasteInto(target)) { status.value = 'STALE'; return }
      // An empty read (empty clipboard, or only an image / only HTML) would parse as one empty cell and
      // tile it over the whole selection: up to 1,000 cells cleared, and range writes cannot be undone.
      // Write nothing and say why. Same rule for the button and for keyboard paste.
      if (text === '') {
        status.value = 'CLIPBOARD_EMPTY'
        return
      }
      // The signature still matches, and the paste planner uses only row IDs, versions and locks.
      const plan = planRangePasteWithSkips({ rows: options.rows(), fields: options.fields(), target: target.range,
        matrix: parseClipboardMatrix(text), canWrite: options.canWrite })
      await commit(plan, target.context)
    } catch (error) {
      if (canPasteInto(target)) reportError(error)
    } finally { busy.value = false }
  }
  function keydown(event: KeyboardEvent, focus: CellPoint) {
    if (!enabled.value || options.editing()) return false
    const mod = event.ctrlKey || event.metaKey
    // Ctrl/Cmd+V is claimed but NOT preventDefault-ed: the browser's own paste event must still fire,
    // and the grid's paste listener hands its text to pasteText() (works without the async API).
    if (mod && event.key.toLowerCase() === 'v') return true
    if (mod && event.key.toLowerCase() === 'c') {
      event.preventDefault()
      if (!selection.value) select(focus)
      void copy()
      return true
    }
    if (event.key === 'Escape') { clear(); return false }
    if (event.shiftKey && !mod && !event.altKey && event.key.startsWith('Arrow')) {
      event.preventDefault()
      // As with pointer selection, a valid move can cancel a clipboard read but never an active write.
      if (selectionLocked()) return true
      // A cleared selection cannot supply the old anchor for a new Shift selection.
      if (!anchor.value && nativePaste === STALE_PASTE) return true
      const point = { ...(end.value ?? focus) }
      if (event.key === 'ArrowDown') point.row++
      if (event.key === 'ArrowUp') point.row--
      if (event.key === 'ArrowRight') point.col++
      if (event.key === 'ArrowLeft') point.col--
      if (valid(point)) {
        if (!anchor.value) select(focus)
        select(point, true)
        options.focus(point)
      }
      return true
    }
    return false
  }
  function selected(row: number, col: number) {
    return enabled.value && !!selection.value && rangeContains(selection.value, { row, col })
  }
  function previewed(row: number, col: number) {
    return enabled.value && !!preview.value && rangeContains(preview.value, { row, col })
  }
  function handleAt(row: number, col: number) {
    return enabled.value && !busy.value && !options.editing() && selection.value?.bottom === row && selection.value?.right === col
  }
  function cancelDrag() { if (drag) clear() }
  onMounted(() => { window.addEventListener('mouseup', pointerUp); window.addEventListener('blur', cancelDrag) })
  onBeforeUnmount(() => { clear(); window.removeEventListener('mouseup', pointerUp); window.removeEventListener('blur', cancelDrag) })
  return { enabled, selection, mode, busy, status, clear, select, pointerDown, pointerEnter, startFill,
    copy, paste, pasteText, pastePendingText, invalidatePaste, clearPendingPaste,
    pasteTurn: () => pasteTurn, bindSelection, hasPendingPaste: () => nativePaste !== null || !!clipboardRead?.offerShortcut,
    keydown, selected, previewed, handleAt }
}
