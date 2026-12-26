import { createApp, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MetaGanttView from '../src/multitable/components/MetaGanttView.vue'
import { resolveGanttViewConfig } from '../src/multitable/utils/view-config'
import { useLocale } from '../src/composables/useLocale'
import { VIEW_SETTINGS_LOCKED_HINT, changeControl, isLockedWith, mountViewWithSettings } from './helpers/multitableViewSettingsHarness'
import { resetBusinessTimezone } from '../src/multitable/utils/business-timezone'

describe('MetaGanttView', () => {
  afterEach(() => {
    useLocale().setLocale('en')
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('resolves sensible defaults from date, title, progress and group fields', () => {
    const config = resolveGanttViewConfig([
      { id: 'fld_name', name: 'Name', type: 'string' },
      { id: 'fld_start', name: 'Start', type: 'date' },
      { id: 'fld_end', name: 'End', type: 'date' },
      { id: 'fld_progress', name: 'Progress', type: 'number' },
      { id: 'fld_status', name: 'Status', type: 'select' },
    ])

    expect(config).toEqual({
      startFieldId: 'fld_start',
      endFieldId: 'fld_end',
      titleFieldId: 'fld_name',
      progressFieldId: 'fld_progress',
      groupFieldId: null,
      dependencyFieldId: null,
      zoom: 'week',
    })
  })

  it('resolves and validates dependency field config', () => {
    const fields = [
      { id: 'fld_name', name: 'Name', type: 'string' as const },
      { id: 'fld_start', name: 'Start', type: 'dateTime' as const },
      { id: 'fld_end', name: 'End', type: 'dateTime' as const },
      { id: 'fld_deps', name: 'Depends on', type: 'link' as const, property: { foreignSheetId: 'sheet_1' } },
      { id: 'fld_external', name: 'External', type: 'link' as const, property: { foreignSheetId: 'sheet_2' } },
      { id: 'fld_status', name: 'Status', type: 'select' as const },
    ]

    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_deps' }, null, 'sheet_1')).toEqual(expect.objectContaining({
      startFieldId: 'fld_start',
      endFieldId: 'fld_end',
      dependencyFieldId: 'fld_deps',
    }))
    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_external' }, null, 'sheet_1').dependencyFieldId).toBeNull()
    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_status' }).dependencyFieldId).toBeNull()
  })

  it('renders grouped task bars and emits record selection', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const selectSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          canCreate: true,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_progress', name: 'Progress', type: 'number' },
            { id: 'fld_status', name: 'Status', type: 'select' },
          ],
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_name: 'Design',
                fld_start: '2026-04-01',
                fld_end: '2026-04-10',
                fld_progress: 60,
                fld_status: 'Open',
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            progressFieldId: 'fld_progress',
            groupFieldId: 'fld_status',
          },
          groupInfo: { fieldId: 'fld_status' },
          onSelectRecord: selectSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('Open')
    expect(container.textContent).toContain('Design')
    expect(container.querySelector('.meta-gantt__bar-progress')?.getAttribute('style')).toContain('width: 60%')

    ;(container.querySelector('.meta-gantt__row') as HTMLButtonElement).click()
    await nextTick()

    expect(selectSpy).toHaveBeenCalledWith('rec_1')

    app.unmount()
  })

  it('renders dependency arrows from the configured dependency field', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link' },
          ],
          rows: [
            {
              id: 'rec_design',
              version: 1,
              data: {
                fld_name: 'Design',
                fld_start: '2026-04-01',
                fld_end: '2026-04-03',
              },
            },
            {
              id: 'rec_build',
              version: 1,
              data: {
                fld_name: 'Build',
                fld_start: '2026-04-05',
                fld_end: '2026-04-09',
                fld_deps: ['rec_design'],
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            dependencyFieldId: 'fld_deps',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const arrow = container.querySelector('.meta-gantt__dependency-arrow') as HTMLElement | null
    expect(arrow).not.toBeNull()
    expect(arrow?.getAttribute('title')).toBe('Design \u2192 Build')
    expect(arrow?.getAttribute('style')).toContain('width:')

    app.unmount()
  })

  it('emits patch-dates when resizing a task end handle', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const patchSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          canEdit: true,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          rows: [
            {
              id: 'rec_build',
              version: 7,
              data: {
                fld_name: 'Build',
                fld_start: '2026-04-01',
                fld_end: '2026-04-03',
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
          },
          onPatchDates: patchSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const barArea = container.querySelector('.meta-gantt__bar-area') as HTMLElement | null
    const endHandle = container.querySelector('.meta-gantt__resize-handle--end') as HTMLElement | null
    expect(barArea).not.toBeNull()
    expect(endHandle).not.toBeNull()

    Object.defineProperty(barArea!, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 300, top: 0, height: 40, right: 300, bottom: 40 }),
    })

    endHandle?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 150 }))
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 300 }))
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 300 }))
    await nextTick()

    expect(patchSpy).toHaveBeenCalledWith({
      recordId: 'rec_build',
      version: 7,
      startFieldId: 'fld_start',
      endFieldId: 'fld_end',
      startValue: '2026-04-01',
      endValue: '2026-04-04',
    })

    app.unmount()
  })

  it('removes global resize listeners on unmount without emitting a late patch', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const patchSpy = vi.fn()
    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          canEdit: true,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          rows: [{
            id: 'rec_build', version: 7,
            data: { fld_name: 'Build', fld_start: '2026-04-01', fld_end: '2026-04-03' },
          }],
          viewConfig: { startFieldId: 'fld_start', endFieldId: 'fld_end', titleFieldId: 'fld_name' },
          onPatchDates: patchSpy,
        })
      },
    })
    app.mount(container)
    await nextTick()

    const barArea = container.querySelector('.meta-gantt__bar-area') as HTMLElement
    Object.defineProperty(barArea, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 300, top: 0, height: 40, right: 300, bottom: 40 }),
    })
    container.querySelector('.meta-gantt__resize-handle--end')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 150 }))
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 300 }))
    app.unmount()
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 300 }))
    await nextTick()

    expect(patchSpy).not.toHaveBeenCalled()
    container.remove()
  })

  it('does not expose resize handles for read-only Gantt tasks', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          canEdit: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          rows: [
            {
              id: 'rec_build',
              version: 1,
              data: {
                fld_name: 'Build',
                fld_start: '2026-04-01',
                fld_end: '2026-04-03',
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.querySelector('.meta-gantt__resize-handle')).toBeNull()

    app.unmount()
  })

  it('emits persisted Gantt config and groupInfo from toolbar changes', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_status', name: 'Status', type: 'select' },
          ],
          rows: [],
          viewConfig: { startFieldId: 'fld_start', endFieldId: 'fld_end' },
          onUpdateViewConfig: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const controls = Array.from(container.querySelectorAll('.meta-gantt__control select')) as HTMLSelectElement[]
    const groupSelect = controls[4]
    groupSelect.value = 'fld_status'
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith({
      configPatch: expect.objectContaining({ groupFieldId: 'fld_status' }),
      groupInfo: { fieldId: 'fld_status' },
    })

    app.unmount()
  })

  it('renders dependency arrows when sheetId is supplied and link field foreignSheetId matches (staging regression)', async () => {
    // Regression for the 142 staging Gantt UI smoke: with sheetId + a
    // self-table link Predecessor field + a saved dependencyFieldId in
    // viewConfig, the toolbar reads "Dependencies = none" and no arrow
    // renders. The pre-existing "renders dependency arrows from the
    // configured dependency field" case omits sheetId, so it hit the
    // permissive `!currentSheetId → return true` branch in
    // isSelfTableLinkField and never exercised this path.
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          sheetId: 'sheet_repro',
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            {
              id: 'fld_deps',
              name: 'Predecessor',
              type: 'link',
              property: { foreignSheetId: 'sheet_repro', limitSingleRecord: true },
            },
          ],
          rows: [
            {
              id: 'rec_design',
              version: 1,
              data: {
                fld_name: 'Design',
                fld_start: '2026-04-01',
                fld_end: '2026-04-03',
              },
            },
            {
              id: 'rec_build',
              version: 1,
              data: {
                fld_name: 'Build',
                fld_start: '2026-04-05',
                fld_end: '2026-04-09',
                fld_deps: ['rec_design'],
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            dependencyFieldId: 'fld_deps',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()
    await nextTick()

    const dependencySelect = Array.from(
      container.querySelectorAll('.meta-gantt__control select'),
    ).find((node) => {
      const label = node.parentElement?.textContent ?? ''
      return label.includes('Dependencies')
    }) as HTMLSelectElement | null
    expect(dependencySelect).not.toBeNull()
    expect(dependencySelect!.value).toBe('fld_deps')

    const arrow = container.querySelector('.meta-gantt__dependency-arrow') as HTMLElement | null
    expect(arrow).not.toBeNull()
    expect(arrow?.getAttribute('title')).toBe('Design → Build')

    app.unmount()
  })

  it('renders dependency arrows after fields prop populates after initial empty mount (workbench async-load regression)', async () => {
    // The previous test mounts with both viewConfig and fields populated
    // atomically. The real workbench path is async: viewConfig from
    // /context arrives separately from fields from /listFields, so the
    // component first sees fields=[] + viewConfig.dependencyFieldId set.
    // The first resolver call returns dependencyFieldId=null because
    // fields.some(...) is false; the watcher writes
    // dependencyFieldId.value=''. When fields populate later, the resolver
    // should recompute and the watcher should pick up the new value.
    const container = document.createElement('div')
    document.body.appendChild(container)

    const linkField = {
      id: 'fld_deps',
      name: 'Predecessor',
      type: 'link' as const,
      property: { foreignSheetId: 'sheet_repro', limitSingleRecord: true },
    }
    const propsRef = {
      sheetId: 'sheet_repro',
      loading: false,
      fields: [] as Array<Record<string, unknown>>,
      rows: [
        {
          id: 'rec_design',
          version: 1,
          data: {
            fld_name: 'Design',
            fld_start: '2026-04-01',
            fld_end: '2026-04-03',
          },
        },
        {
          id: 'rec_build',
          version: 1,
          data: {
            fld_name: 'Build',
            fld_start: '2026-04-05',
            fld_end: '2026-04-09',
            fld_deps: ['rec_design'],
          },
        },
      ],
      viewConfig: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        titleFieldId: 'fld_name',
        dependencyFieldId: 'fld_deps',
      } as Record<string, unknown>,
    }
    let updateProps: ((next: Partial<typeof propsRef>) => void) | null = null

    const app = createApp({
      data: () => propsRef,
      mounted() {
        updateProps = (next) => {
          Object.assign(this, next)
        }
      },
      render() {
        return h(MetaGanttView, {
          sheetId: this.sheetId,
          loading: this.loading,
          fields: this.fields,
          rows: this.rows,
          viewConfig: this.viewConfig,
        })
      },
    })

    app.mount(container)
    await nextTick()
    // At this point, fields is empty; resolver returns dependencyFieldId=null
    // and the toolbar should show "none". Then the workbench loads fields.
    updateProps?.({
      fields: [
        { id: 'fld_name', name: 'Name', type: 'string' },
        { id: 'fld_start', name: 'Start', type: 'date' },
        { id: 'fld_end', name: 'End', type: 'date' },
        linkField,
      ],
    })
    await nextTick()
    await nextTick()

    const dependencySelect = Array.from(
      container.querySelectorAll('.meta-gantt__control select'),
    ).find((node) => {
      const label = node.parentElement?.textContent ?? ''
      return label.includes('Dependencies')
    }) as HTMLSelectElement | null
    expect(dependencySelect).not.toBeNull()
    expect(dependencySelect!.value).toBe('fld_deps')

    const arrow = container.querySelector('.meta-gantt__dependency-arrow') as HTMLElement | null
    expect(arrow).not.toBeNull()

    app.unmount()
  })

  it('renders dependency arrows after viewConfig prop populates after fields load (workbench late-config regression)', async () => {
    // Another async race: workbench.activeView.value?.config might be
    // undefined/null initially (when activeView is still resolving from
    // views.value) and populate after fields are loaded.
    const container = document.createElement('div')
    document.body.appendChild(container)

    const propsRef = {
      sheetId: 'sheet_repro',
      loading: false,
      fields: [
        { id: 'fld_name', name: 'Name', type: 'string' },
        { id: 'fld_start', name: 'Start', type: 'date' },
        { id: 'fld_end', name: 'End', type: 'date' },
        {
          id: 'fld_deps',
          name: 'Predecessor',
          type: 'link',
          property: { foreignSheetId: 'sheet_repro', limitSingleRecord: true },
        },
      ],
      rows: [
        {
          id: 'rec_design',
          version: 1,
          data: { fld_name: 'Design', fld_start: '2026-04-01', fld_end: '2026-04-03' },
        },
        {
          id: 'rec_build',
          version: 1,
          data: { fld_name: 'Build', fld_start: '2026-04-05', fld_end: '2026-04-09', fld_deps: ['rec_design'] },
        },
      ],
      viewConfig: null as Record<string, unknown> | null,
    }
    let updateProps: ((next: Partial<typeof propsRef>) => void) | null = null

    const app = createApp({
      data: () => propsRef,
      mounted() {
        updateProps = (next) => Object.assign(this, next)
      },
      render() {
        return h(MetaGanttView, {
          sheetId: this.sheetId,
          loading: this.loading,
          fields: this.fields,
          rows: this.rows,
          viewConfig: this.viewConfig,
        })
      },
    })

    app.mount(container)
    await nextTick()
    // viewConfig populates after the active view resolves
    updateProps?.({
      viewConfig: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        titleFieldId: 'fld_name',
        dependencyFieldId: 'fld_deps',
      },
    })
    await nextTick()
    await nextTick()

    const dependencySelect = Array.from(
      container.querySelectorAll('.meta-gantt__control select'),
    ).find((node) => {
      const label = node.parentElement?.textContent ?? ''
      return label.includes('Dependencies')
    }) as HTMLSelectElement | null
    expect(dependencySelect).not.toBeNull()
    expect(dependencySelect!.value).toBe('fld_deps')

    const arrow = container.querySelector('.meta-gantt__dependency-arrow') as HTMLElement | null
    expect(arrow).not.toBeNull()

    app.unmount()
  })

  it('renders dependency arrows when sheetId arrives empty initially then populates (sheetId race regression)', async () => {
    // Reproduces a real workbench race: MetaGanttView mounts before
    // workbench.activeSheetId.value resolves. With sheetId='', the
    // resolver's isSelfTableLinkField permissive branch keeps
    // dependencyFieldId, but if pendingConfigKey gets armed during
    // initial render the watcher might block subsequent updates when
    // sheetId fills in.
    const container = document.createElement('div')
    document.body.appendChild(container)

    const propsRef = {
      sheetId: '' as string,
      loading: false,
      fields: [
        { id: 'fld_name', name: 'Name', type: 'string' },
        { id: 'fld_start', name: 'Start', type: 'date' },
        { id: 'fld_end', name: 'End', type: 'date' },
        {
          id: 'fld_deps',
          name: 'Predecessor',
          type: 'link',
          property: { foreignSheetId: 'sheet_repro', limitSingleRecord: true },
        },
      ],
      rows: [
        { id: 'rec_design', version: 1, data: { fld_name: 'Design', fld_start: '2026-04-01', fld_end: '2026-04-03' } },
        { id: 'rec_build', version: 1, data: { fld_name: 'Build', fld_start: '2026-04-05', fld_end: '2026-04-09', fld_deps: ['rec_design'] } },
      ],
      viewConfig: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        titleFieldId: 'fld_name',
        dependencyFieldId: 'fld_deps',
      } as Record<string, unknown>,
    }
    let updateProps: ((next: Partial<typeof propsRef>) => void) | null = null

    const app = createApp({
      data: () => propsRef,
      mounted() { updateProps = (next) => Object.assign(this, next) },
      render() {
        return h(MetaGanttView, {
          sheetId: this.sheetId,
          loading: this.loading,
          fields: this.fields,
          rows: this.rows,
          viewConfig: this.viewConfig,
        })
      },
    })

    app.mount(container)
    await nextTick()
    // sheetId resolves later (workbench.activeSheetId.value populates)
    updateProps?.({ sheetId: 'sheet_repro' })
    await nextTick()
    await nextTick()

    const dependencySelect = Array.from(
      container.querySelectorAll('.meta-gantt__control select'),
    ).find((node) => {
      const label = node.parentElement?.textContent ?? ''
      return label.includes('Dependencies')
    }) as HTMLSelectElement | null
    expect(dependencySelect).not.toBeNull()
    expect(dependencySelect!.value).toBe('fld_deps')

    const arrow = container.querySelector('.meta-gantt__dependency-arrow') as HTMLElement | null
    expect(arrow).not.toBeNull()

    app.unmount()
  })

  it('rejects non-link fields configured as dependencyFieldId', () => {
    const fields = [
      { id: 'fld_start', name: 'Start', type: 'date' as const },
      { id: 'fld_end', name: 'End', type: 'date' as const },
      { id: 'fld_link', name: 'Depends on', type: 'link' as const, property: { foreignSheetId: 'sheet_1' } },
      { id: 'fld_multi', name: 'Tags', type: 'multiSelect' as const },
      { id: 'fld_string', name: 'Notes', type: 'string' as const },
      { id: 'fld_select', name: 'Status', type: 'select' as const },
    ]

    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_link' }, null, 'sheet_1').dependencyFieldId).toBe('fld_link')
    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_multi' }).dependencyFieldId).toBeNull()
    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_string' }).dependencyFieldId).toBeNull()
    expect(resolveGanttViewConfig(fields, { dependencyFieldId: 'fld_select' }).dependencyFieldId).toBeNull()
  })

  it('only lists self-table link fields in the dependency dropdown', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          sheetId: 'sheet_1',
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link', property: { foreignSheetId: 'sheet_1' } },
            { id: 'fld_external', name: 'External deps', type: 'link', property: { foreignSheetId: 'sheet_2' } },
            { id: 'fld_tags', name: 'Tags', type: 'multiSelect' },
            { id: 'fld_notes', name: 'Notes', type: 'string' },
          ],
          rows: [],
          viewConfig: { startFieldId: 'fld_start', endFieldId: 'fld_end' },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const controls = Array.from(container.querySelectorAll('.meta-gantt__control select')) as HTMLSelectElement[]
    const dependencySelect = controls[5]
    const optionLabels = Array.from(dependencySelect.options).map((opt) => opt.textContent?.trim())

    expect(optionLabels).toContain('Depends on')
    expect(optionLabels).not.toContain('External deps')
    expect(optionLabels).not.toContain('Tags')
    expect(optionLabels).not.toContain('Notes')

    app.unmount()
  })

  it('filters self-dependencies and skips dependencies whose record is missing', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link' },
          ],
          rows: [
            {
              id: 'rec_solo',
              version: 1,
              data: {
                fld_name: 'Solo',
                fld_start: '2026-04-01',
                fld_end: '2026-04-03',
                fld_deps: ['rec_solo', 'rec_missing'],
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            dependencyFieldId: 'fld_deps',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.querySelectorAll('.meta-gantt__dependency-arrow')).toHaveLength(0)

    app.unmount()
  })

  it('renders one arrow per predecessor when a task has multiple dependencies', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link' },
          ],
          rows: [
            { id: 'rec_a', version: 1, data: { fld_name: 'A', fld_start: '2026-04-01', fld_end: '2026-04-03' } },
            { id: 'rec_b', version: 1, data: { fld_name: 'B', fld_start: '2026-04-02', fld_end: '2026-04-04' } },
            {
              id: 'rec_c',
              version: 1,
              data: {
                fld_name: 'C',
                fld_start: '2026-04-08',
                fld_end: '2026-04-12',
                fld_deps: ['rec_a', 'rec_b'],
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            dependencyFieldId: 'fld_deps',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const arrows = Array.from(container.querySelectorAll('.meta-gantt__dependency-arrow'))
    const titles = arrows.map((arrow) => arrow.getAttribute('title')).sort()

    expect(arrows).toHaveLength(2)
    expect(titles).toEqual(['A → C', 'B → C'])

    app.unmount()
  })

  it('renders both arrows for a cycle (A->B->A) without crashing or recursing', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link' },
          ],
          rows: [
            {
              id: 'rec_a',
              version: 1,
              data: {
                fld_name: 'A',
                fld_start: '2026-04-01',
                fld_end: '2026-04-04',
                fld_deps: ['rec_b'],
              },
            },
            {
              id: 'rec_b',
              version: 1,
              data: {
                fld_name: 'B',
                fld_start: '2026-04-06',
                fld_end: '2026-04-09',
                fld_deps: ['rec_a'],
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            dependencyFieldId: 'fld_deps',
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const arrows = Array.from(container.querySelectorAll('.meta-gantt__dependency-arrow'))
    const backwardArrows = arrows.filter((arrow) => arrow.classList.contains('meta-gantt__dependency-arrow--backward'))
    expect(arrows).toHaveLength(2)
    expect(backwardArrows).toHaveLength(1)

    app.unmount()
  })

  it('localizes Gantt chrome while keeping task and group values raw', async () => {
    useLocale().setLocale('zh-CN')
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          canCreate: true,
          canEdit: true,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_status', name: 'Status', type: 'select' },
          ],
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_name: 'Design',
                fld_start: '2026-04-01',
                fld_end: '2026-04-10',
                fld_status: 'Open',
              },
            },
            {
              id: 'rec_2',
              version: 1,
              data: {
                fld_name: 'Unplanned',
                fld_status: 'Open',
              },
            },
          ],
          viewConfig: {
            startFieldId: 'fld_start',
            endFieldId: 'fld_end',
            titleFieldId: 'fld_name',
            groupFieldId: 'fld_status',
          },
          groupInfo: { fieldId: 'fld_status' },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.querySelector('.meta-gantt')?.getAttribute('aria-label')).toBe('甘特视图')
    expect(container.textContent).toContain('开始')
    expect(container.textContent).toContain('结束')
    expect(container.textContent).toContain('进度')
    expect(container.textContent).toContain('+ 添加任务')
    expect(container.textContent).toContain('任务')
    expect(container.textContent).toContain('至')
    expect(container.textContent).toContain('未排期（1）')
    expect(container.textContent).toContain('Design')
    expect(container.textContent).toContain('Open')
    expect(container.querySelector('.meta-gantt__resize-handle--start')?.getAttribute('aria-label')).toBe('调整 Design 的开始时间')
    expect(container.querySelectorAll('[aria-label]')).toHaveLength(3)
    expect(container.querySelectorAll('[title]')).toHaveLength(1)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(0)

    app.unmount()
  })

  // #6181 (the rule #6178 applies to `date` cells): a `date` start / end holding a stored INSTANT is the day it
  // falls on in the business timezone (Asia/Shanghai default) — `2026-09-17T16:00:00.000Z` is 09-18 there — never
  // the UTC day (09-17, what `toISOString().slice(0, 10)` of the instant gave). A day as written keeps its day and
  // its bar position: both tasks below name the same days, so they must draw the same bar.
  it('#6181: date start / end holding instants show and place on their business-timezone days, like days as written', async () => {
    resetBusinessTimezone()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaGanttView, {
          loading: false,
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          rows: [
            { id: 'rec_instant', version: 1, data: { fld_name: 'PLM refresh', fld_start: '2026-09-17T16:00:00.000Z', fld_end: '2026-09-19T16:00:00.000Z' } },
            { id: 'rec_written', version: 1, data: { fld_name: 'Written days', fld_start: '2026-09-18', fld_end: '2026-09-20' } },
          ],
          viewConfig: { startFieldId: 'fld_start', endFieldId: 'fld_end', titleFieldId: 'fld_name' },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const rows = Array.from(container.querySelectorAll('.meta-gantt__row'))
    const rowOf = (title: string) => rows.find((row) => row.querySelector('strong')?.textContent?.trim() === title)!
    const instant = rowOf('PLM refresh')
    const written = rowOf('Written days')
    expect(instant.querySelector('small')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('2026-09-18 to 2026-09-20') // UTC days: 09-17 to 09-19
    expect(written.querySelector('small')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('2026-09-18 to 2026-09-20')
    const instantBar = instant.querySelector('.meta-gantt__bar') as HTMLElement
    const writtenBar = written.querySelector('.meta-gantt__bar') as HTMLElement
    expect(instantBar.getAttribute('title')).toBe('2026-09-18 → 2026-09-20')
    expect(instantBar.getAttribute('style')).toBe(writtenBar.getAttribute('style'))

    app.unmount()
  })
})

// Owner decision 2026-12-24 follow-up: the settings a view component edits in place are the view's SHARED settings.
describe('MetaGanttView: in-place settings belong to one view and to a write that was accepted', () => {
  const base = {
    rows: [{ id: 'rec_1', version: 1, data: { fld_name: 'Roadmap', fld_start: '2026-03-01', fld_end: '2026-04-20', fld_due: '2026-05-01' } }],
    fields: [
      { id: 'fld_name', name: 'Name', type: 'string' },
      { id: 'fld_start', name: 'Start', type: 'date' },
      { id: 'fld_end', name: 'End', type: 'date' },
      { id: 'fld_due', name: 'Due', type: 'date' },
      { id: 'fld_progress', name: 'Progress', type: 'number' },
    ],
    loading: false,
  }
  const config = (endFieldId: string, zoom: string) => ({
    startFieldId: 'fld_start', endFieldId, titleFieldId: 'fld_name', progressFieldId: 'fld_progress', groupFieldId: null, dependencyFieldId: null, zoom,
  })
  const selects = (root: HTMLElement) => Array.from(root.querySelectorAll('.meta-gantt__toolbar select')) as HTMLSelectElement[]
  const ticks = (root: HTMLElement) => root.querySelectorAll('.meta-gantt__tick').length

  it('locked member, nothing configured yet: the hint instead of a request to choose fields', async () => {
    const view = mountViewWithSettings(MetaGanttView, { ...base, fields: [] }, { viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(view.container.querySelector('.meta-gantt__placeholder')?.textContent?.trim()).toBe(VIEW_SETTINGS_LOCKED_HINT)
    view.unmount()
  })

  it.each([[false, 1], [true, 0]])('a resize in progress when the settings are reset (refused: %s) writes %i change', async (refused, writes) => {
    const onPatchDates = vi.fn()
    const view = mountViewWithSettings(MetaGanttView, { ...base, canEdit: true, onPatchDates }, { viewConfig: config('fld_end', 'month') })
    await nextTick()
    const area = view.container.querySelector('.meta-gantt__bar-area') as HTMLElement
    Object.defineProperty(area, 'getBoundingClientRect', { value: () => ({ left: 0, width: 300, top: 0, height: 40, right: 300, bottom: 40 }) })
    view.container.querySelector('.meta-gantt__resize-handle--end')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 150 }))
    if (refused) view.state.viewConfigRefusals += 1
    await nextTick()
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 300 }))
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 300 }))
    expect(onPatchDates).toHaveBeenCalledTimes(writes)
    view.unmount()
  })

  it('locked member: the field pickers are disabled under the hint; zoom is a local choice that is never sent', async () => {
    const view = mountViewWithSettings(MetaGanttView, base, { viewConfig: config('fld_end', 'month'), viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(selects(view.container)).toHaveLength(7)
    expect(selects(view.container).slice(0, 6).every((control) => isLockedWith(control, VIEW_SETTINGS_LOCKED_HINT))).toBe(true)
    expect(selects(view.container)[6].disabled).toBe(false)
    const monthTicks = ticks(view.container)
    await changeControl(selects(view.container)[1], 'fld_due')
    expect(ticks(view.container)).toBe(monthTicks)
    await changeControl(selects(view.container)[6], 'week')
    expect(view.emitted).toEqual([])
    const weekTicks = ticks(view.container)
    expect(weekTicks).toBeGreaterThan(monthTicks)
    // A reload hands the same stored config again: the local zoom stays for this view, and is gone with the view.
    view.state.viewConfig = config('fld_end', 'month')
    await nextTick()
    expect(ticks(view.container)).toBe(weekTicks)
    view.state.viewId = 'view_b'
    await nextTick()
    expect(ticks(view.container)).toBe(monthTicks)
    view.unmount()
  })

  it('a refused write shows the stored settings again; the next view shows and saves its OWN settings', async () => {
    const view = mountViewWithSettings(MetaGanttView, base, { viewConfig: config('fld_end', 'month') })
    await nextTick()
    expect(selects(view.container).some((control) => control.disabled || control.hasAttribute('title'))).toBe(false)
    const monthTicks = ticks(view.container)
    await changeControl(selects(view.container)[6], 'week')
    expect(view.emitted).toEqual([{ configPatch: config('fld_end', 'week'), groupInfo: {} }])
    expect(ticks(view.container)).toBeGreaterThan(monthTicks)
    view.state.viewConfigRefusals += 1
    await nextTick()
    expect(ticks(view.container)).toBe(monthTicks)

    await changeControl(selects(view.container)[6], 'week') // refused again, not reported yet
    view.state.viewId = 'view_b'
    view.state.viewConfig = config('fld_due', 'month')
    await nextTick()
    expect(selects(view.container)[1].value).toBe('fld_due')
    await changeControl(selects(view.container)[2], '')
    expect(view.emitted[2]).toEqual({ configPatch: { ...config('fld_due', 'month'), titleFieldId: null }, groupInfo: {} })
    view.unmount()
  })
})
