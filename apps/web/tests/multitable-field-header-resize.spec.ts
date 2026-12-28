import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, type App } from 'vue'
import MetaFieldHeader from '../src/multitable/components/MetaFieldHeader.vue'
import type { MetaField } from '../src/multitable/types'

const field = { id: 'fld_a', name: 'Column A', type: 'string' } as MetaField
const nextField = { id: 'fld_b', name: 'Column B', type: 'string' } as MetaField
let app: App | null = null
let shown = 0

function mount(props: { width?: number; frozen?: boolean } = {}) {
  const widths: number[] = [], sorts = vi.fn()
  const host = document.createElement('table')
  document.body.appendChild(host)
  app = createApp({ render: () => h('thead', h('tr', h(MetaFieldHeader, {
    field, sortable: true, ...props, onResize: (_id: string, w: number) => widths.push(w), onToggleSort: sorts,
  }))) })
  app.mount(host)
  const th = host.querySelector('th')!, handle = th.querySelector<HTMLElement>('.meta-field-header__resize:not(.meta-field-header__resize--before)')!
  const press = () => handle.dispatchEvent(new MouseEvent('mousedown', { clientX: 400, bubbles: true, cancelable: true }))
  const drag = (by: number) => {
    press()
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 + by, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mouseup', { clientX: 400 + by }))
  }
  return { widths, sorts, th, handle, press, drag }
}

function mountPair() {
  const widths: Record<string, number[]> = { fld_a: [], fld_b: [] }
  const sorts: Record<string, ReturnType<typeof vi.fn>> = { fld_a: vi.fn(), fld_b: vi.fn() }
  const host = document.createElement('table')
  document.body.appendChild(host)
  const header = (item: MetaField) => h(MetaFieldHeader, {
    field: item, sortable: true, width: 200,
    onResize: (id: string, width: number) => widths[id].push(width), onToggleSort: sorts[item.id],
  })
  app = createApp({ render: () => h('thead', h('tr', [h('th', '#'), header(field), header(nextField)])) })
  app.mount(host)
  const headers = host.querySelectorAll<HTMLElement>('.meta-field-header')
  const first = headers[0], second = headers[1]
  const firstStrip = first.querySelector<HTMLElement>('.meta-field-header__resize--before')!
  const secondStrip = second.querySelector<HTMLElement>('.meta-field-header__resize--before')!
  const drag = (by: number) => {
    secondStrip.dispatchEvent(new MouseEvent('mousedown', { clientX: 400, bubbles: true, cancelable: true, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 + by, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mouseup', { clientX: 400 + by }))
  }
  return { widths, sorts, first, second, firstStrip, secondStrip, drag }
}

describe('MetaFieldHeader: dragging the edge of a column', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // Only the header cell has the column's width; the handle itself is a few pixels wide.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'TH' ? shown : 9 })
  })
  afterEach(() => {
    app?.unmount(); app = null
    document.body.innerHTML = ''
    vi.restoreAllMocks(); vi.useRealTimers()
  })

  it('starts from the width on screen when the column was never resized', () => {
    shown = 354
    const wider = mount(); wider.drag(80)
    expect(wider.widths).toEqual([434])
    app!.unmount()
    const narrower = mount(); narrower.drag(-54)
    expect(narrower.widths).toEqual([300])
  })

  it('starts from the stored width when there is one, however the table stretched it', () => {
    shown = 466
    const col = mount({ width: 200 }); col.drag(10)
    expect(col.widths).toEqual([210])
  })

  it('starts from the default of a frozen column, which the table can stretch like a stored width', () => {
    shown = 460
    const col = mount({ frozen: true }); col.drag(-10)
    expect(col.widths).toEqual([150])
  })

  it('ends the drag when the button was released outside the page, and leaves the next click alone', () => {
    shown = 354
    const col = mount(); col.press()
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 500, buttons: 0 }))
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 520, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mouseup', { clientX: 520 }))
    col.th.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(col.widths).toEqual([])
    expect(col.sorts).toHaveBeenCalledTimes(1)
  })

  it('does not swallow a click elsewhere after the release', () => {
    shown = 354
    const col = mount(), outside = document.createElement('button'), clicked = vi.fn()
    outside.addEventListener('click', clicked); document.body.appendChild(outside)
    col.drag(80); outside.click()
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it('does not shrink a column shown wider than the limit when it is dragged wider', () => {
    shown = 1200
    const col = mount(); col.drag(40)
    expect(col.widths).toEqual([1200])
    app!.unmount(); shown = 590
    const near = mount(); near.drag(40)
    expect(near.widths).toEqual([600])
    app!.unmount(); shown = 100
    const small = mount(); small.drag(-90)
    expect(small.widths).toEqual([60])
  })

  it('does not take the click after the release for a sort, and sorts on the next click', () => {
    shown = 354
    for (const target of ['handle', 'th'] as const) {
      const col = mount(); col.drag(80)
      col[target].dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(col.sorts).not.toHaveBeenCalled()
      col.th.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(col.sorts).toHaveBeenCalledTimes(1)
      app!.unmount()
    }
    const quiet = mount(); quiet.drag(80)
    vi.runAllTimers()
    quiet.th.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(quiet.sorts).toHaveBeenCalledTimes(1)
  })

  it('resizes the first column from the left strip of the second', () => {
    const pair = mountPair(); pair.drag(40)
    expect(pair.widths.fld_a).toEqual([240])
    expect(pair.widths.fld_b).toEqual([])
  })

  it('does not sort the second column after dragging its left strip, and sorts on the next click', () => {
    const pair = mountPair(); pair.drag(40)
    pair.second.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(pair.sorts.fld_a).not.toHaveBeenCalled()
    expect(pair.sorts.fld_b).not.toHaveBeenCalled()
    pair.second.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(pair.sorts.fld_b).toHaveBeenCalledTimes(1)
  })

  it('does nothing on the left strip of the first column', () => {
    const pair = mountPair()
    pair.firstStrip.dispatchEvent(new MouseEvent('mousedown', { clientX: 400, bubbles: true, cancelable: true, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 440, buttons: 1 }))
    document.dispatchEvent(new MouseEvent('mouseup', { clientX: 440 }))
    expect(pair.widths.fld_a).toEqual([])
    expect(pair.widths.fld_b).toEqual([])
    expect(pair.sorts.fld_a).not.toHaveBeenCalled()
    expect(pair.sorts.fld_b).not.toHaveBeenCalled()
  })
})
