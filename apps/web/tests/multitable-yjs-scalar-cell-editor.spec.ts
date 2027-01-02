import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App, type Ref } from 'vue'

// Controllable scalar-binding mock: tests flip `scalarActive`/`scalarVal` to
// exercise the active (Yjs) vs inactive (REST) paths of MetaCellEditor's
// scalar wiring, and assert setValue gets the correctly-TYPED value.
let scalarActive: Ref<boolean>
let scalarVal: Ref<unknown>
const setValueMock = vi.fn()
const useYjsScalarCellMock = vi.fn(() => ({
  active: scalarActive,
  value: scalarVal,
  setValue: setValueMock,
  release: vi.fn(),
}))

vi.mock('../src/multitable/composables/useYjsScalarCell', () => ({
  useYjsScalarCell: (...args: unknown[]) => useYjsScalarCellMock(...args),
}))
// Keep the text binding inert so it never interferes with scalar tests.
vi.mock('../src/multitable/composables/useYjsCellBinding', () => ({
  useYjsCellBinding: () => ({ active: ref(false), text: ref(''), setText: vi.fn(), collaborators: ref([]), release: vi.fn() }),
}))

async function loadEditor() {
  return (await import('../src/multitable/components/cells/MetaCellEditor.vue')).default
}

describe('MetaCellEditor scalar Yjs wiring', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    setValueMock.mockClear()
    useYjsScalarCellMock.mockClear()
    scalarActive = ref(false)
    scalarVal = ref(undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(() => {
    vi.useRealTimers()
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
  })

  function mountField(field: { id: string; name: string; type: string; options?: Array<{ value: string }> }, modelValue: unknown, handlers: Record<string, unknown> = {}) {
    app = createApp(defineComponent({
      render() {
        return h(loadedEditor, {
          field, modelValue, recordId: 'rec_1',
          'onUpdate:modelValue': vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn(), onOpenLinkPicker: vi.fn(),
          ...handlers,
        })
      },
    }))
    app.mount(container!)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let loadedEditor: any
  beforeEach(async () => { loadedEditor = await loadEditor() })

  it.each(['2026-02-29', '2024-02-29', ''])('keeps invalid dates out of the REST draft, case %#', async (day) => {
    scalarActive.value = true
    const onYjsCommit = vi.fn()
    const onUpdate = vi.fn()
    mountField({ id: 'day', type: 'date', name: 'Day' }, '', { onYjsCommit, 'onUpdate:modelValue': onUpdate })
    const [options] = useYjsScalarCellMock.mock.calls[0] as unknown as [{ hasInvalidInput: () => boolean }]
    let invalid: boolean | undefined
    setValueMock.mockImplementationOnce(() => { invalid = options.hasInvalidInput?.() })
    const input = container!.querySelector('input')!
    Object.defineProperty(input, 'value', { configurable: true, get: () => day })
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(invalid).toBe(day === '2026-02-29')
    expect(setValueMock).toHaveBeenCalledTimes(1)
    expect(onUpdate.mock.calls).toEqual(invalid ? [] : [[day]])
    expect(onYjsCommit).toHaveBeenCalledTimes(1)
  })

  it('cancels the rejected edit before it can fall back to a REST commit', async () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    mountField({ id: 'fld_day', name: 'Day', type: 'date' }, '2024-02-29', { onCancel, onConfirm })
    const options = useYjsScalarCellMock.mock.calls[0] as unknown as [{ onInvalidChange: () => void }]
    options[0].onInvalidChange()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('constructs a scalar binding for a number field with a record id', () => {
    mountField({ id: 'fld_qty', name: 'Qty', type: 'number' }, 1)
    expect(useYjsScalarCellMock).toHaveBeenCalledTimes(1)
  })

  it('does NOT construct a scalar binding for a string field (text uses the Y.Text binding)', () => {
    mountField({ id: 'fld_title', name: 'Title', type: 'string' }, 'hi')
    expect(useYjsScalarCellMock).not.toHaveBeenCalled()
  })

  it('active number: input writes the typed Number via setValue + emits update:modelValue; Enter emits yjs-commit then confirm', async () => {
    scalarActive.value = true
    scalarVal.value = 5
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_qty', name: 'Qty', type: 'number' }, 5, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[type="number"]') as HTMLInputElement
    expect(input).toBeTruthy()
    input.value = '42'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith(42) // native number, not '42'
    expect(onUpdate).toHaveBeenCalledWith(42)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('cancels a date edit before writing into another owner’s document', async () => {
    const onCancel = vi.fn()
    const onUpdate = vi.fn()
    let current = true
    scalarActive.value = true
    scalarVal.value = '2024-02-28'
    mountField({ id: 'fld_day', name: 'Day', type: 'date' }, '2024-02-28', {
      captureRealtimeOwner: () => () => current,
      hostCommitPolicy: 'grid', onCancel, 'onUpdate:modelValue': onUpdate,
    })
    current = false
    const input = container!.querySelector<HTMLInputElement>('[data-ms-date] input')!
    input.value = '2024-02-29'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('cancels a staged grid date when ownership changes before Enter', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const onYjsCommit = vi.fn()
    let current = true
    scalarActive.value = true
    scalarVal.value = '2024-02-28'
    mountField({ id: 'fld_day', name: 'Day', type: 'date' }, '2024-02-28', {
      captureRealtimeOwner: () => () => current,
      hostCommitPolicy: 'grid', onCancel, onConfirm, onYjsCommit,
    })
    const input = container!.querySelector<HTMLInputElement>('[data-ms-date] input')!
    input.value = '2024-02-29'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock.mock.calls).toEqual([['2024-02-29']])
    current = false
    vi.advanceTimersByTime(1)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(setValueMock).toHaveBeenCalledTimes(1)
  })

  it('inactive number: REST path byte-identical — setValue not called, no yjs-commit on Enter', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_qty', name: 'Qty', type: 'number' }, 5, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[type="number"]') as HTMLInputElement
    input.value = '7'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(7)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('active boolean: change writes the boolean via setValue + emits yjs-commit then confirm', async () => {
    scalarActive.value = true
    scalarVal.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_done', name: 'Done', type: 'boolean' }, false, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const box = container!.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(box).toBeTruthy()
    box.checked = true
    box.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith(true) // native boolean
    expect(onUpdate).toHaveBeenCalledWith(true)
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('inactive boolean: setValue not called, no yjs-commit (REST unchanged)', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_done', name: 'Done', type: 'boolean' }, false, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const box = container!.querySelector('input[type="checkbox"]') as HTMLInputElement
    box.checked = true
    box.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(true)
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('active rating: star pick writes the native Number via setValue + yjs-commit then confirm; clear writes null', async () => {
    scalarActive.value = true
    scalarVal.value = 2
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_score', name: 'Score', type: 'rating' }, 2, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const stars = container!.querySelectorAll('.meta-cell-editor__rating-star')
    expect(stars.length).toBe(5)
    ;(stars[2] as HTMLButtonElement).click() // pick 3
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith(3) // native number, not '3'
    expect(onUpdate).toHaveBeenCalledWith(3)
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
    // clear → null (the field-clear shape REST would write)
    const clear = container!.querySelector('.meta-cell-editor__rating-clear') as HTMLButtonElement
    expect(clear).toBeTruthy()
    clear.click()
    await nextTick()
    expect(setValueMock).toHaveBeenLastCalledWith(null)
    expect(onUpdate).toHaveBeenLastCalledWith(null)
  })

  it('inactive rating: REST path byte-identical — setValue not called, no yjs-commit', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_score', name: 'Score', type: 'rating' }, 2, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const stars = container!.querySelectorAll('.meta-cell-editor__rating-star')
    ;(stars[2] as HTMLButtonElement).click()
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(3)
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('active multiSelect: change writes the plain string[] via setValue + emits update; meta+Enter emits yjs-commit then confirm', async () => {
    scalarActive.value = true
    scalarVal.value = ['a']
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField(
      { id: 'fld_tags', name: 'Tags', type: 'multiSelect', options: [{ value: 'a' }, { value: 'b' }, { value: 'c' }] },
      ['a'],
      { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit },
    )
    const select = container!.querySelector('select.meta-cell-editor__select--multi') as HTMLSelectElement
    expect(select).toBeTruthy()
    Array.from(select.options).forEach((o) => { o.selected = o.value === 'a' || o.value === 'c' })
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith(['a', 'c']) // plain string[], not a Y.Array
    expect(onUpdate).toHaveBeenCalledWith(['a', 'c'])
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    await nextTick()
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('inactive multiSelect: REST path byte-identical — setValue not called, no yjs-commit', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField(
      { id: 'fld_tags', name: 'Tags', type: 'multiSelect', options: [{ value: 'a' }, { value: 'b' }, { value: 'c' }] },
      ['a'],
      { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit },
    )
    const select = container!.querySelector('select.meta-cell-editor__select--multi') as HTMLSelectElement
    Array.from(select.options).forEach((o) => { o.selected = o.value === 'b' })
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(['b'])
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    await nextTick()
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  // --- 2a-1: string-stored atomics select / date (dual-reader; value = exact stored shape) ---
  it('active select: change writes the option-value string via setValue + emits yjs-commit then confirm', async () => {
    scalarActive.value = true
    scalarVal.value = 'optA'
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_status', name: 'Status', type: 'select', options: [{ value: 'optA' }, { value: 'optB' }] }, 'optA', { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const select = container!.querySelector('select') as HTMLSelectElement
    expect(select).toBeTruthy()
    select.value = 'optB'
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith('optB')
    expect(onUpdate).toHaveBeenCalledWith('optB')
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('inactive select: REST byte-identical — setValue not called, no yjs-commit', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_status', name: 'Status', type: 'select', options: [{ value: 'optA' }, { value: 'optB' }] }, 'optA', { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const select = container!.querySelector('select') as HTMLSelectElement
    select.value = 'optB'
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith('optB')
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('active grid date: MsDatePicker input writes via setValue; Enter emits yjs-commit then confirm exactly once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    scalarActive.value = true
    scalarVal.value = '2026-01-01'
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_day', name: 'Day', type: 'date' }, '2026-01-01', { hostCommitPolicy: 'grid', 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('[data-ms-date] input') as HTMLInputElement
    expect(input).toBeTruthy()
    input.value = '2026-02-02'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith('2026-02-02')
    expect(onUpdate).toHaveBeenCalledWith('2026-02-02')
    vi.advanceTimersByTime(1)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
    expect(onYjsCommit).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('inactive date with the default non-grid policy: native REST input stays byte-identical — setValue not called, no yjs-commit', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_day', name: 'Day', type: 'date' }, '2026-01-01', { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[type="date"]') as HTMLInputElement
    input.value = '2026-02-02'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith('2026-02-02')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  // 2a-2 duration: commit-on-confirm LWW. Typing must NOT drive the Y.Map (the local
  // h:mm buffer owns the input); only Enter commits the parsed seconds.
  it('active duration: @input does NOT write Y.Map (buffer owns the input); Enter commits parsed seconds + yjs-commit then confirm', async () => {
    scalarActive.value = true
    scalarVal.value = 60
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_dur', name: 'Dur', type: 'duration' }, 60, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[inputmode="numeric"]') as HTMLInputElement
    expect(input).toBeTruthy()
    input.value = '1:30'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    // typing must NOT reformat under the cursor: no Y.Map write on input.
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(5400) // h:mm → seconds, REST emit only
    // Enter commits the parsed seconds (native number) to the Y.Map (LWW) + yjs-commit.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(setValueMock).toHaveBeenCalledWith(5400)
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('inactive duration: REST byte-identical — setValue never called, no yjs-commit on Enter', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_dur', name: 'Dur', type: 'duration' }, 60, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[inputmode="numeric"]') as HTMLInputElement
    input.value = '2:00'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith(7200)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('defer-remote-while-dirty: a remote duration change does NOT reformat the input the user is mid-typing', async () => {
    scalarActive.value = true
    scalarVal.value = 60
    mountField({ id: 'fld_dur', name: 'Dur', type: 'duration' }, 60, {})
    const input = container!.querySelector('input[inputmode="numeric"]') as HTMLInputElement
    input.value = '1:'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    scalarVal.value = 9999 // a remote edit arrives mid-type
    await nextTick()
    expect(input.value).toBe('1:') // still the user's partial buffer, not remote-derived text
  })

  // ── 2a-DT-S2: dateTime live-CRDT (canonical UTC ISO value invariant) ──
  it('constructs a dateTime scalar binding with coerceText (dual-reader for old Y.Text docs)', () => {
    mountField({ id: 'fld_dt', name: 'When', type: 'dateTime' }, null)
    expect(useYjsScalarCellMock).toHaveBeenCalled()
    expect(useYjsScalarCellMock.mock.calls[0][0]).toMatchObject({ coerceText: true })
  })

  it('active dateTime: input writes the CANONICAL UTC ISO via setValue (never the raw typed text)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'))
    scalarActive.value = true
    const onUpdate = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn()
    mountField({ id: 'fld_dt', name: 'When', type: 'dateTime' }, null, { 'onUpdate:modelValue': onUpdate, onConfirm, onYjsCommit })
    const input = container!.querySelector('input[data-meta-datetime-input]') as HTMLInputElement
    // 客户反馈 2026-09-24 #4c: the typed wall clock is read in the business timezone (Asia/Shanghai).
    const local = '2026-06-18 14:30'
    input.value = local
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const canonical = '2026-06-18T06:30:00.000Z'
    expect(setValueMock).toHaveBeenCalledWith(canonical) // canonical UTC ISO, not the local input
    expect(setValueMock).not.toHaveBeenCalledWith(local) // the raw local input is NEVER written
    expect(onUpdate).toHaveBeenCalledWith(canonical)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(onYjsCommit).toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalled()
  })

  it('active dateTime: displays the canonical scalar value as a business-timezone wall clock (read side)', () => {
    scalarActive.value = true
    const canonical = '2026-06-18T06:30:00.000Z'
    scalarVal.value = canonical
    mountField({ id: 'fld_dt', name: 'When', type: 'dateTime' }, null)
    const input = container!.querySelector('input[data-meta-datetime-input]') as HTMLInputElement
    expect(input.value).toBe('2026-06-18 14:30')
  })

  it.each([{ ownerKept: true }, { ownerKept: false }])('active dateTime panel Tab exit (ownerKept=$ownerKept)', async ({ ownerKept }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    scalarActive.value = true
    const original = '2028-02-28T18:35:00.000Z'
    scalarVal.value = original
    let current = true
    const onCancel = vi.fn(); const onConfirm = vi.fn(); const onYjsCommit = vi.fn(); const onBlurCommit = vi.fn()
    mountField({ id: 'fld_dt', name: 'When', type: 'dateTime' }, original, {
      captureRealtimeOwner: () => () => current,
      hostCommitPolicy: 'grid', onCancel, onConfirm, onYjsCommit, onBlurCommit,
    })
    const input = container!.querySelector<HTMLInputElement>('[data-meta-datetime-input]')!
    vi.advanceTimersByTime(1)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }))
    await nextTick()
    const panel = document.body.querySelector<HTMLElement>('[data-meta-datetime-picker-panel]')
    expect(panel).toBeTruthy()
    const edge = panel!.querySelector<HTMLButtonElement>('[data-meta-datetime-picker-confirm]')!
    edge.focus()
    expect(document.activeElement).toBe(edge)
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    try {
      current = ownerKept
      vi.advanceTimersByTime(1)
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      edge.dispatchEvent(tab)
      expect(tab.defaultPrevented).toBe(false)
      outside.focus()
      await nextTick()
      expect(document.body.querySelector('[data-meta-datetime-picker-panel]')).toBeNull()
      expect(document.activeElement).toBe(outside)
      expect(onYjsCommit).toHaveBeenCalledTimes(ownerKept ? 1 : 0)
      expect(onBlurCommit).toHaveBeenCalledTimes(ownerKept ? 1 : 0)
      expect(onCancel).toHaveBeenCalledTimes(ownerKept ? 0 : 1)
      expect(onConfirm).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    } finally {
      outside.remove()
    }
  })

  it('inactive dateTime: REST path — setValue not called; input still emits canonical update:modelValue', async () => {
    scalarActive.value = false
    const onUpdate = vi.fn()
    mountField({ id: 'fld_dt', name: 'When', type: 'dateTime' }, null, { 'onUpdate:modelValue': onUpdate })
    const input = container!.querySelector('input[data-meta-datetime-input]') as HTMLInputElement
    const local = '2026-06-18 09:00'
    input.value = local
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledWith('2026-06-18T01:00:00.000Z')
  })
})
