import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import MetaTimelineView from '../src/multitable/components/MetaTimelineView.vue'
import { useLocale } from '../src/composables/useLocale'
import { VIEW_SETTINGS_LOCKED_HINT, changeControl, isLockedWith, mountViewWithSettings } from './helpers/multitableViewSettingsHarness'
import { resetBusinessTimezone } from '../src/multitable/utils/business-timezone'

describe('MetaTimelineView', () => {
  afterEach(() => {
    useLocale().setLocale('en')
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('renders persisted label field and zoom state in the timeline header', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaTimelineView, {
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_name: 'Roadmap',
                fld_start: '2026-03-01',
                fld_end: '2026-03-05',
              },
            },
          ],
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            labelFieldId: 'fld_name',
            zoom: 'month',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('Roadmap')
    expect(container.querySelector('.meta-timeline__placeholder')).toBeNull()
    expect(container.querySelector('.meta-timeline__bar')).not.toBeNull()
    expect(container.textContent).toContain('Label: Name')
    expect(container.textContent).toContain('Zoom: Month')

    app.unmount()
    container.remove()
  })

  it('emits update-view-config and patch-dates from timeline interactions', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()
    const patchSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaTimelineView, {
          rows: [
            {
              id: 'rec_1',
              version: 3,
              data: {
                fld_name: 'Roadmap',
                fld_start: '2026-03-01',
                fld_end: '2026-03-03',
              },
            },
          ],
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          canEdit: true,
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            labelFieldId: 'fld_name',
            zoom: 'week',
          },
          onUpdateViewConfig: updateSpy,
          onPatchDates: patchSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-timeline__config-select')) as HTMLSelectElement[]
    selects[3]!.value = 'day'
    selects[3]!.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith({
      configPatch: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        labelFieldId: 'fld_name',
        zoom: 'day',
      },
    })

    const bar = container.querySelector('.meta-timeline__bar') as HTMLDivElement | null
    const barArea = container.querySelector('.meta-timeline__bar-area') as HTMLDivElement | null
    expect(bar).not.toBeNull()
    expect(barArea).not.toBeNull()

    Object.defineProperty(barArea!, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 }),
    })

    bar?.dispatchEvent(new Event('dragstart', { bubbles: true }))
    barArea?.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientX: 100 }))

    expect(patchSpy).toHaveBeenCalledTimes(1)
    expect(patchSpy.mock.calls[0][0]).toMatchObject({
      recordId: 'rec_1',
      version: 3,
      startFieldId: 'fld_start',
      endFieldId: 'fld_end',
    })

    app.unmount()
    container.remove()
  })

  it('localizes timeline chrome and preserves raw field and record labels', async () => {
    useLocale().setLocale('zh-CN')
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaTimelineView, {
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_name: 'Roadmap',
                fld_start: '2026-03-01',
                fld_end: '2026-03-05',
              },
            },
          ],
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          canCreate: true,
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            labelFieldId: 'fld_name',
            zoom: 'month',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.querySelector('.meta-timeline')?.getAttribute('aria-label')).toBe('时间轴视图')
    expect(container.textContent).toContain('开始日期')
    expect(container.textContent).toContain('结束日期')
    expect(container.textContent).toContain('标签：Name')
    expect(container.textContent).toContain('缩放: 月')
    expect(container.textContent).toContain('Roadmap')
    expect(container.querySelectorAll('[aria-label]')).toHaveLength(2)
    expect(container.querySelectorAll('[title]')).toHaveLength(1)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(0)

    app.unmount()
  })

  // #6181 (the rule #6178 applies to `date` cells): the bar title names the day a `date` value shows — a stored
  // INSTANT on its business-timezone day (Asia/Shanghai default: `2026-09-17T16:00:00.000Z` is 09-18), never the
  // UTC day of the instant (09-17); a day as written keeps its day and its bar position.
  it('#6181: date start / end holding instants title and place the bar on their business-timezone days', async () => {
    resetBusinessTimezone()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaTimelineView, {
          rows: [
            { id: 'rec_instant', version: 1, data: { fld_name: 'PLM refresh', fld_start: '2026-09-17T16:00:00.000Z', fld_end: '2026-09-19T16:00:00.000Z' } },
            { id: 'rec_written', version: 1, data: { fld_name: 'Written days', fld_start: '2026-09-18', fld_end: '2026-09-20' } },
          ],
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          viewConfig: { startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_name', zoom: 'week' },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const bars = Array.from(container.querySelectorAll('.meta-timeline__bar')) as HTMLElement[]
    expect(bars).toHaveLength(2)
    expect(bars.map((bar) => bar.getAttribute('title'))).toEqual([
      '2026-09-18 → 2026-09-20', // the instants — UTC days would be 2026-09-17 → 2026-09-19
      '2026-09-18 → 2026-09-20', // the days as written
    ])
    expect(bars[0]!.getAttribute('style')).toBe(bars[1]!.getAttribute('style'))

    app.unmount()
  })
})

// Owner decision 2026-12-24 follow-up: the settings a view component edits in place are the view's SHARED settings.
describe('MetaTimelineView: in-place settings belong to one view and to a write that was accepted', () => {
  const base = {
    rows: [{ id: 'rec_1', version: 1, data: { fld_name: 'Roadmap', fld_start: '2026-03-01', fld_end: '2026-03-05', fld_due: '2026-03-09' } }],
    fields: [
      { id: 'fld_name', name: 'Name', type: 'string' },
      { id: 'fld_start', name: 'Start', type: 'date' },
      { id: 'fld_end', name: 'End', type: 'date' },
      { id: 'fld_due', name: 'Due', type: 'date' },
    ],
    loading: false,
  }
  const viewA = () => ({ startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_name', zoom: 'month' })
  const viewB = () => ({ startFieldId: 'fld_start', endFieldId: 'fld_due', labelFieldId: null, zoom: 'day' })
  const selects = (root: HTMLElement) => Array.from(root.querySelectorAll('.meta-timeline__config-select')) as HTMLSelectElement[]
  const zoomBadge = (root: HTMLElement) => root.querySelector('.meta-timeline__zoom-badge')?.textContent

  it('locked member, nothing configured yet: the hint instead of a request to choose fields', async () => {
    const view = mountViewWithSettings(MetaTimelineView, { ...base, fields: [] }, { viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(view.container.querySelector('.meta-timeline__placeholder')?.textContent?.trim()).toBe(VIEW_SETTINGS_LOCKED_HINT)
    view.unmount()
  })

  it.each([[false, 1], [true, 0]])('a drag in progress when the settings are reset (refused: %s) writes %i change', async (refused, writes) => {
    const onPatchDates = vi.fn()
    const view = mountViewWithSettings(MetaTimelineView, { ...base, canEdit: true, onPatchDates }, { viewConfig: viewA() })
    await nextTick()
    const area = view.container.querySelector('.meta-timeline__bar-area') as HTMLElement
    Object.defineProperty(area, 'getBoundingClientRect', { value: () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 }) })
    view.container.querySelector('.meta-timeline__bar')!.dispatchEvent(new Event('dragstart', { bubbles: true }))
    if (refused) view.state.viewConfigRefusals += 1
    await nextTick()
    area.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientX: 100 }))
    expect(onPatchDates).toHaveBeenCalledTimes(writes)
    view.unmount()
  })

  it('locked member: the field pickers are disabled under the hint; zoom is a local choice that is never sent', async () => {
    const view = mountViewWithSettings(MetaTimelineView, base, { viewConfig: viewA(), viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    const [start, end, label, zoom] = selects(view.container)
    expect([start, end, label].every((control) => isLockedWith(control, VIEW_SETTINGS_LOCKED_HINT))).toBe(true)
    expect(zoom.disabled).toBe(false)
    await changeControl(end, 'fld_due')
    await changeControl(zoom, 'day')
    expect(view.emitted).toEqual([])
    expect(selects(view.container)[1].value).toBe('fld_end')
    expect(zoomBadge(view.container)).toBe('Zoom: Day')
    // A reload hands the same stored config again: the local zoom stays for this view…
    view.state.viewConfig = viewA()
    await nextTick()
    expect(zoomBadge(view.container)).toBe('Zoom: Day')
    // …and is gone with the view.
    view.state.viewId = 'view_b'
    view.state.viewConfig = { ...viewB(), zoom: 'week' }
    await nextTick()
    expect(zoomBadge(view.container)).toBe('Zoom: Week')
    view.unmount()
  })

  it('a refused write shows the stored settings again; the next view shows and saves its OWN settings', async () => {
    const view = mountViewWithSettings(MetaTimelineView, base, { viewConfig: viewA() })
    await nextTick()
    expect(selects(view.container).some((control) => control.disabled || control.hasAttribute('title'))).toBe(false)
    await changeControl(selects(view.container)[3], 'week')
    expect(view.emitted).toEqual([{ configPatch: { ...viewA(), zoom: 'week' } }])
    expect(zoomBadge(view.container)).toBe('Zoom: Week')
    view.state.viewConfigRefusals += 1
    await nextTick()
    expect(zoomBadge(view.container)).toBe('Zoom: Month')

    await changeControl(selects(view.container)[3], 'week') // refused again, not reported yet
    view.state.viewId = 'view_b'
    view.state.viewConfig = viewB()
    await nextTick()
    expect(zoomBadge(view.container)).toBe('Zoom: Day')
    await changeControl(selects(view.container)[2], 'fld_name')
    expect(view.emitted[2]).toEqual({ configPatch: { ...viewB(), labelFieldId: 'fld_name' } })
    view.unmount()
  })
})
