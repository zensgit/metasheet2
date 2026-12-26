import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MetaViewManager from '../src/multitable/components/MetaViewManager.vue'
import type { FilterRule } from '../src/multitable/composables/useMultitableGrid'
import type { MetaField, MetaFieldPermission, MetaView } from '../src/multitable/types'

describe('MetaViewManager', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('emits persisted timeline config when saving view settings', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_timeline',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_owner', name: 'Owner', type: 'string' },
          ],
          views: [
            {
              id: 'view_timeline',
              sheetId: 'sheet_1',
              name: 'Roadmap',
              type: 'timeline',
              config: { startFieldId: 'fld_start', endFieldId: 'fld_end', zoom: 'week' },
            },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const configureButton = container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null
    configureButton?.click()
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    expect(selects.length).toBeGreaterThanOrEqual(4)
    selects[2].value = 'fld_owner'
    selects[2].dispatchEvent(new Event('change', { bubbles: true }))
    selects[3].value = 'month'
    selects[3].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_timeline', {
      config: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        labelFieldId: 'fld_owner',
        zoom: 'month',
      },
    })

    app.unmount()
  })

  it('preserves a nested condition group on round-trip (no silent flatten of toolbar-authored groups)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()
    const NESTED = {
      conjunction: 'and',
      conditions: [
        { fieldId: 'fld_name', operator: 'is', value: 'x' },
        { conjunction: 'or', conditions: [{ fieldId: 'fld_owner', operator: 'is', value: 'a' }] },
      ],
    }
    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_owner', name: 'Owner', type: 'string' },
          ],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid', config: {}, filterInfo: NESTED }],
          onUpdateView: updateSpy,
        })
      },
    })
    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    // top-level leaf is editable; the nested group is preserved read-only with an indicator
    expect(container.querySelector('[data-nested-groups-note="true"]')).toBeTruthy()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    const payload = updateSpy.mock.calls.at(-1)?.[1] as { filterInfo?: unknown }
    // the group survives the round-trip (the old flat hydrate would have dropped it)
    expect(payload.filterInfo).toEqual({
      conjunction: 'and',
      conditions: [
        { fieldId: 'fld_name', operator: 'is', value: 'x' },
        { conjunction: 'or', conditions: [{ fieldId: 'fld_owner', operator: 'is', value: 'a' }] },
      ],
    })

    app.unmount()
  })

  it('emits persisted Gantt dependency field config when saving view settings', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gantt',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
            { id: 'fld_deps', name: 'Depends on', type: 'link', property: { foreignSheetId: 'sheet_1' } },
            { id: 'fld_external', name: 'External deps', type: 'link', property: { foreignSheetId: 'sheet_2' } },
            { id: 'fld_tags', name: 'Tags', type: 'multiSelect' },
            { id: 'fld_notes', name: 'Notes', type: 'string' },
            { id: 'fld_status', name: 'Status', type: 'select' },
          ],
          views: [
            {
              id: 'view_gantt',
              sheetId: 'sheet_1',
              name: 'Gantt',
              type: 'gantt',
              config: { startFieldId: 'fld_start', endFieldId: 'fld_end', titleFieldId: 'fld_name', zoom: 'week' },
            },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    expect(Array.from(selects[5].options).map((option) => option.value)).toEqual(['', 'fld_deps'])
    expect(Array.from(selects[5].options).map((option) => option.textContent?.trim())).not.toContain('External deps')
    selects[5].value = 'fld_deps'
    selects[5].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_gantt', {
      config: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        titleFieldId: 'fld_name',
        progressFieldId: null,
        groupFieldId: null,
        dependencyFieldId: 'fld_deps',
        zoom: 'week',
      },
    })

    app.unmount()
  })

  it('emits persisted hierarchy config when saving view settings', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_hierarchy',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_parent', name: 'Parent', type: 'link', property: { limitSingleRecord: true } },
            { id: 'fld_alt_parent', name: 'Alt Parent', type: 'link', property: { limitSingleRecord: true } },
          ],
          views: [
            {
              id: 'view_hierarchy',
              sheetId: 'sheet_1',
              name: 'Hierarchy',
              type: 'hierarchy',
              config: { parentFieldId: 'fld_parent', titleFieldId: 'fld_name', defaultExpandDepth: 1, orphanMode: 'root' },
            },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    selects[0].value = 'fld_alt_parent'
    selects[0].dispatchEvent(new Event('change', { bubbles: true }))
    selects[2].value = 'hidden'
    selects[2].dispatchEvent(new Event('change', { bubbles: true }))
    const depthInput = container.querySelector('.meta-view-mgr__config input[type="number"]') as HTMLInputElement
    depthInput.value = '3'
    depthInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_hierarchy', {
      config: {
        parentFieldId: 'fld_alt_parent',
        titleFieldId: 'fld_name',
        defaultExpandDepth: 3,
        orphanMode: 'hidden',
      },
    })

    app.unmount()
  })

  it('excludes multi-value link fields from the hierarchy parent picker (S4 silent-overwrite guard)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_hierarchy',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_parent_multi', name: 'Parent Multi', type: 'link', property: { limitSingleRecord: false } },
            { id: 'fld_parent_single', name: 'Parent Single', type: 'link', property: { limitSingleRecord: true } },
          ],
          views: [
            {
              id: 'view_hierarchy',
              sheetId: 'sheet_1',
              name: 'Hierarchy',
              type: 'hierarchy',
              config: { parentFieldId: 'fld_parent_single', titleFieldId: 'fld_name' },
            },
          ],
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    const parentOptionValues = Array.from(selects[0].options).map((option) => option.value)
    expect(parentOptionValues).toContain('fld_parent_single')
    expect(parentOptionValues).not.toContain('fld_parent_multi')

    app.unmount()
  })

  it('blocks saving a legacy hierarchy config with a multi-value parent instead of silently nulling it (S4)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_hierarchy',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_parent_multi', name: 'Parent Multi', type: 'link', property: { limitSingleRecord: false } },
            { id: 'fld_parent_single', name: 'Parent Single', type: 'link', property: { limitSingleRecord: true } },
          ],
          views: [
            {
              id: 'view_hierarchy',
              sheetId: 'sheet_1',
              name: 'Hierarchy',
              type: 'hierarchy',
              // Legacy config saved before the S4 guard: parent points at a multi-value link.
              config: { parentFieldId: 'fld_parent_multi', titleFieldId: 'fld_name' },
            },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    // The parentInvalid validation surfaces and save is blocked — no silent null at save time.
    const warning = container.querySelector('.meta-view-mgr__warning')
    expect(warning?.textContent).toContain('The selected parent field is not a single-value link field')
    const saveButton = (Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings')) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    saveButton.click()
    await nextTick()
    expect(updateSpy).not.toHaveBeenCalled()

    // Unbrick path: picking a single-value link clears the block and saves that field.
    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    selects[0].value = 'fld_parent_single'
    selects[0].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(container.querySelector('.meta-view-mgr__warning')).toBeNull()
    expect(saveButton.disabled).toBe(false)
    saveButton.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_hierarchy', {
      config: {
        parentFieldId: 'fld_parent_single',
        titleFieldId: 'fld_name',
        defaultExpandDepth: 2,
        orphanMode: 'root',
      },
    })

    app.unmount()
  })

  it('preserves conditional formatting rules when saving view settings', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()
    const rules = [
      {
        id: 'rule_overdue',
        order: 0,
        fieldId: 'fld_start',
        operator: 'is_overdue',
        style: { backgroundColor: '#fce4e4' },
        enabled: true,
      },
    ]

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_timeline',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          views: [
            {
              id: 'view_timeline',
              sheetId: 'sheet_1',
              name: 'Roadmap',
              type: 'timeline',
              config: {
                startFieldId: 'fld_start',
                endFieldId: 'fld_end',
                zoom: 'week',
                conditionalFormattingRules: rules,
              },
            },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_timeline', {
      config: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        labelFieldId: 'fld_name',
        zoom: 'week',
        conditionalFormattingRules: rules,
      },
    })

    app.unmount()
  })

  it('reconciles latest view config while clean and reloads latest when draft becomes stale', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const Harness = defineComponent({
      setup() {
        const fields = ref([
          { id: 'fld_name', name: 'Name', type: 'string' },
          { id: 'fld_start', name: 'Start', type: 'date' },
          { id: 'fld_end', name: 'End', type: 'date' },
          { id: 'fld_owner', name: 'Owner', type: 'string' },
        ])
        const views = ref([
          {
            id: 'view_timeline',
            sheetId: 'sheet_1',
            name: 'Roadmap',
            type: 'timeline',
            config: { startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_name', zoom: 'week' },
          },
        ])
        return { fields, views, onUpdateView: updateSpy }
      },
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_timeline',
          fields: this.fields,
          views: this.views,
          onUpdateView: this.onUpdateView,
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    vm.views = [
      {
        id: 'view_timeline',
        sheetId: 'sheet_1',
        name: 'Roadmap',
        type: 'timeline',
        config: { startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_owner', zoom: 'day' },
      },
    ]
    await nextTick()

    expect(container.textContent).toContain('Latest view metadata loaded from the sheet context.')

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenLastCalledWith('view_timeline', {
      config: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        labelFieldId: 'fld_owner',
        zoom: 'day',
      },
    })

    updateSpy.mockClear()
    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const selects = Array.from(container.querySelectorAll('.meta-view-mgr__config select')) as HTMLSelectElement[]
    selects[3].value = 'month'
    selects[3].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    vm.views = [
      {
        id: 'view_timeline',
        sheetId: 'sheet_1',
        name: 'Roadmap',
        type: 'timeline',
        config: { startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_name', zoom: 'week' },
      },
    ]
    await nextTick()

    expect(container.textContent).toContain('This view changed in the background')
    expect(container.textContent).not.toContain('Latest view metadata loaded from the sheet context.')

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-inline')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Reload latest'))
      ?.click()
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenLastCalledWith('view_timeline', {
      config: {
        startFieldId: 'fld_start',
        endFieldId: 'fld_end',
        labelFieldId: 'fld_name',
        zoom: 'week',
      },
    })

    app.unmount()
  })

  it('asks before switching config target when current draft is dirty', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gallery',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_files', name: 'Files', type: 'attachment' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          views: [
            { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery', config: { titleFieldId: 'fld_name', columns: 2 } },
            { id: 'view_timeline', sheetId: 'sheet_1', name: 'Timeline', type: 'timeline', config: { startFieldId: 'fld_start', endFieldId: 'fld_end', labelFieldId: 'fld_name', zoom: 'week' } },
          ],
        })
      },
    })

    app.mount(container)
    await nextTick()

    const configButtons = Array.from(container.querySelectorAll('.meta-view-mgr__action'))
      .filter((button) => (button as HTMLButtonElement).title === 'Configure') as HTMLButtonElement[]
    configButtons[0]?.click()
    await nextTick()

    const columnsInput = Array.from(container.querySelectorAll('.meta-view-mgr__config .meta-view-mgr__input'))
      .find((input) => (input as HTMLInputElement).type === 'number') as HTMLInputElement
    columnsInput.value = '4'
    columnsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    configButtons[1]?.click()
    await nextTick()

    expect(confirmSpy).toHaveBeenCalledWith('Discard unsaved view manager changes?')
    expect(container.textContent).toContain('Configure Gallery')
    expect(container.textContent).not.toContain('Configure Timeline')

    app.unmount()
  })

  it('asks before closing when manager has unsaved drafts', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const closeSpy = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }],
          onClose: closeSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const nameInput = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    nameInput.value = 'Unsaved View'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__close') as HTMLButtonElement | null)?.click()
    await nextTick()

    expect(confirmSpy).toHaveBeenCalledWith('Discard unsaved view manager changes?')
    expect(closeSpy).not.toHaveBeenCalled()

    app.unmount()
  })

  it('emits dirty state while view manager drafts are unsaved', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dirtySpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }],
          'onUpdate:dirty': dirtySpy,
        })
      },
    })

    app.mount(container)
    await nextTick()
    expect(dirtySpy).toHaveBeenLastCalledWith(false)

    const nameInput = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    nameInput.value = 'Unsaved View'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    expect(dirtySpy).toHaveBeenLastCalledWith(true)

    app.unmount()
  })

  it('asks before switching rename target when current rename draft is dirty', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [
            { id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' },
            { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery' },
          ],
        })
      },
    })

    app.mount(container)
    await nextTick()

    const renameButtons = Array.from(container.querySelectorAll('.meta-view-mgr__action'))
      .filter((button) => (button as HTMLButtonElement).title === 'Rename') as HTMLButtonElement[]
    renameButtons[0]?.click()
    await nextTick()

    const renameInput = container.querySelector('.meta-view-mgr__rename') as HTMLInputElement
    renameInput.value = 'Primary Grid'
    renameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    renameButtons[1]?.click()
    await nextTick()

    expect(confirmSpy).toHaveBeenCalledWith('Discard unsaved view manager changes?')
    expect((container.querySelector('.meta-view-mgr__rename') as HTMLInputElement | null)?.value).toBe('Primary Grid')

    app.unmount()
  })

  it('clears new-view draft state after closing and reopening the manager', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const Harness = defineComponent({
      setup() {
        const visible = ref(true)
        return {
          visible,
          onClose: () => {
            visible.value = false
          },
        }
      },
      render() {
        return h(MetaViewManager, {
          visible: this.visible,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }],
          onClose: this.onClose,
          onCreateView: vi.fn(),
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    const nameInput = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    const typeSelect = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__select') as HTMLSelectElement
    nameInput.value = 'Ops Gallery'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    typeSelect.value = 'gallery'
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    ;(container.querySelector('.meta-view-mgr__close') as HTMLButtonElement | null)?.click()
    await nextTick()

    vm.visible = true
    await nextTick()

    const reopenedNameInput = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    const reopenedTypeSelect = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__select') as HTMLSelectElement
    expect(reopenedNameInput.value).toBe('')
    expect(reopenedTypeSelect.value).toBe('grid')

    confirmSpy.mockRestore()
    app.unmount()
  })

  it('closes config and clears stale warning when configured view disappears from props', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const closeSpy = vi.fn()
    const updateSpy = vi.fn()

    const Harness = defineComponent({
      setup() {
        const fields = ref([
          { id: 'fld_name', name: 'Name', type: 'string' },
          { id: 'fld_files', name: 'Files', type: 'attachment' },
        ])
        const views = ref([
          { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery', config: { titleFieldId: 'fld_name', coverFieldId: 'fld_files', columns: 2, cardSize: 'medium' } },
          { id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' },
        ])
        return { fields, views, onClose: closeSpy, onUpdateView: updateSpy }
      },
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gallery',
          fields: this.fields,
          views: this.views,
          onClose: this.onClose,
          onUpdateView: this.onUpdateView,
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const columnsInput = Array.from(container.querySelectorAll('.meta-view-mgr__config .meta-view-mgr__input'))
      .find((input) => (input as HTMLInputElement).type === 'number') as HTMLInputElement
    columnsInput.value = '4'
    columnsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    vm.views = [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }]
    await nextTick()

    expect(container.querySelector('.meta-view-mgr__config')).toBeNull()
    expect(container.querySelector('.meta-view-mgr__warning')).toBeNull()
    expect(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')).some((button) => button.textContent?.includes('Save view settings'))).toBe(false)
    expect(closeSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()

    app.unmount()
  })

  it('tracks upstream field renames without warning while clean', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const Harness = defineComponent({
      setup() {
        const fields = ref([
          { id: 'fld_name', name: 'Name', type: 'string' },
          { id: 'fld_files', name: 'Files', type: 'attachment' },
        ])
        const views = ref([
          { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery', config: { titleFieldId: 'fld_name', coverFieldId: 'fld_files', columns: 2, cardSize: 'medium' } },
        ])
        return { fields, views, onUpdateView: updateSpy }
      },
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gallery',
          fields: this.fields,
          views: this.views,
          onUpdateView: this.onUpdateView,
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    vm.fields = [
      { id: 'fld_name', name: 'Title', type: 'string' },
      { id: 'fld_files', name: 'Files', type: 'attachment' },
    ]
    await nextTick()

    const titleSelect = Array.from(container.querySelectorAll('.meta-view-mgr__config select'))[0] as HTMLSelectElement
    const titleOptions = Array.from(titleSelect.options).map((option) => option.textContent)
    expect(titleOptions).toContain('Title')
    expect(titleOptions).not.toContain('Name')
    expect(container.querySelector('.meta-view-mgr__warning')).toBeNull()
    expect(container.textContent).toContain('Latest field metadata loaded from the sheet context.')

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-inline')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Dismiss'))
      ?.click()
    await nextTick()

    expect(container.textContent).not.toContain('Latest field metadata loaded from the sheet context.')

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenLastCalledWith('view_gallery', {
      config: {
        titleFieldId: 'fld_name',
        coverFieldId: 'fld_files',
        fieldIds: [],
        columns: 2,
        cardSize: 'medium',
      },
    })

    app.unmount()
  })

  it('blocks save until reload when a selected view field becomes invalid upstream', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const Harness = defineComponent({
      setup() {
        const fields = ref([
          { id: 'fld_name', name: 'Name', type: 'string' },
          { id: 'fld_files', name: 'Files', type: 'attachment' },
        ])
        const views = ref([
          { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery', config: { titleFieldId: 'fld_name', coverFieldId: 'fld_files', columns: 2, cardSize: 'medium' } },
        ])
        return { fields, views, onUpdateView: updateSpy }
      },
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gallery',
          fields: this.fields,
          views: this.views,
          onUpdateView: this.onUpdateView,
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const columnsInput = Array.from(container.querySelectorAll('.meta-view-mgr__config .meta-view-mgr__input'))
      .find((input) => (input as HTMLInputElement).type === 'number') as HTMLInputElement
    columnsInput.value = '4'
    columnsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    vm.fields = [
      { id: 'fld_name', name: 'Name', type: 'string' },
      { id: 'fld_files', name: 'Files', type: 'string' },
    ]
    await nextTick()

    expect(container.textContent).toContain('A selected cover field is no longer an attachment field. Reload latest before saving.')
    const saveButton = (Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings')) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    saveButton.click()
    await nextTick()
    expect(updateSpy).not.toHaveBeenCalled()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-inline')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Reload latest'))
      ?.click()
    await nextTick()

    const coverSelect = Array.from(container.querySelectorAll('.meta-view-mgr__config select'))[1] as HTMLSelectElement
    expect(coverSelect.value).toBe('')
    expect(container.querySelector('.meta-view-mgr__warning')).toBeNull()

    const reloadedSaveButton = (Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings')) as HTMLButtonElement
    expect(reloadedSaveButton.disabled).toBe(false)
    reloadedSaveButton.click()
    await nextTick()

    expect(updateSpy).toHaveBeenLastCalledWith('view_gallery', {
      config: {
        titleFieldId: 'fld_name',
        coverFieldId: null,
        fieldIds: [],
        columns: 2,
        cardSize: 'medium',
      },
    })

    app.unmount()
  })

  it('reloads latest field labels after a dirty gallery draft becomes stale', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const Harness = defineComponent({
      setup() {
        const fields = ref([
          { id: 'fld_name', name: 'Name', type: 'string' },
          { id: 'fld_files', name: 'Files', type: 'attachment' },
        ])
        const views = ref([
          { id: 'view_gallery', sheetId: 'sheet_1', name: 'Gallery', type: 'gallery', config: { titleFieldId: 'fld_name', coverFieldId: 'fld_files', columns: 2, cardSize: 'medium' } },
        ])
        return { fields, views, onUpdateView: updateSpy }
      },
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_gallery',
          fields: this.fields,
          views: this.views,
          onUpdateView: this.onUpdateView,
        })
      },
    })

    const app = createApp(Harness)
    const vm = app.mount(container) as any
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const columnsInput = Array.from(container.querySelectorAll('.meta-view-mgr__config .meta-view-mgr__input'))
      .find((input) => (input as HTMLInputElement).type === 'number') as HTMLInputElement
    columnsInput.value = '4'
    columnsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    vm.fields = [
      { id: 'fld_name', name: 'Title', type: 'string' },
      { id: 'fld_files', name: 'Files', type: 'string' },
    ]
    await nextTick()

    expect(container.textContent).toContain('A selected cover field is no longer an attachment field. Reload latest before saving.')

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-inline')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Reload latest'))
      ?.click()
    await nextTick()

    const titleSelectAfterReload = Array.from(container.querySelectorAll('.meta-view-mgr__config select'))[0] as HTMLSelectElement
    const titleOptionsAfterReload = Array.from(titleSelectAfterReload.options).map((option) => option.textContent)
    const coverSelectAfterReload = Array.from(container.querySelectorAll('.meta-view-mgr__config select'))[1] as HTMLSelectElement

    expect(titleOptionsAfterReload).toContain('Title')
    expect(titleOptionsAfterReload).not.toContain('Name')
    expect(coverSelectAfterReload.value).toBe('')
    expect(container.querySelector('.meta-view-mgr__warning')).toBeNull()

    app.unmount()
  })

  it('emits visual filter sort and group settings from the shared builder', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_status', name: 'Status', type: 'select' },
            { id: 'fld_due', name: 'Due', type: 'date' },
          ],
          views: [
            { id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' },
          ],
          onUpdateView: updateSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    // UI-P2-1c T3 errata fix-forward (2026-07-12): "+ Add filter"/"+ Add sort" moved from MtLink to
    // MtButton variant="plain" (see meta-view-manager-migration.spec.ts) — select by the stable
    // data-filter-add/data-sort-add attrs (unaffected by which primitive renders them) rather than class.
    ;(container.querySelector('[data-filter-add="true"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const filterRow = container.querySelector('.meta-view-mgr__rule-row--filter') as HTMLElement
    const filterSelects = Array.from(filterRow.querySelectorAll('select')) as HTMLSelectElement[]
    filterSelects[0].value = 'fld_status'
    filterSelects[0].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    filterSelects[1].value = 'is'
    filterSelects[1].dispatchEvent(new Event('change', { bubbles: true }))
    const filterInput = filterRow.querySelector('input') as HTMLInputElement
    filterInput.value = 'Open'
    filterInput.dispatchEvent(new Event('change', { bubbles: true }))

    ;(container.querySelector('[data-sort-add="true"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const sortRow = Array.from(container.querySelectorAll('.meta-view-mgr__rule-row'))
      .find((row) => !row.classList.contains('meta-view-mgr__rule-row--filter')) as HTMLElement
    const sortSelects = Array.from(sortRow.querySelectorAll('select')) as HTMLSelectElement[]
    sortSelects[1].value = 'desc'
    sortSelects[1].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    // Another sort takes the next column that has none, and a column cannot be chosen twice.
    ;(container.querySelector('[data-sort-add="true"]') as HTMLButtonElement | null)?.click()
    await nextTick()
    const sorts = Array.from(container.querySelectorAll('.meta-view-mgr__rule-row:not(.meta-view-mgr__rule-row--filter)'))
      .map((row) => row.querySelector('select') as HTMLSelectElement)
    expect(sorts.map((select) => select.value)).toEqual(['fld_name', 'fld_status'])
    expect(Array.from(sorts[1].options).filter((option) => option.disabled).map((option) => option.value)).toEqual(['fld_name'])
    sorts[1].value = 'fld_due'
    sorts[1].dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    const groupSelects = Array.from(container.querySelectorAll('.meta-view-mgr__common > label select')) as HTMLSelectElement[]
    const groupSelect = groupSelects[groupSelects.length - 1]
    groupSelect.value = 'fld_status'
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    ;(Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Save view settings'))
      ?.click()
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith('view_grid', {
      filterInfo: {
        conjunction: 'and',
        conditions: [{ fieldId: 'fld_status', operator: 'is', value: 'Open' }],
      },
      sortInfo: {
        rules: [{ fieldId: 'fld_name', desc: true }, { fieldId: 'fld_due', desc: false }],
      },
      groupInfo: { fieldId: 'fld_status' },
    })

    app.unmount()
  })

  it('shows a permission-hidden hint (not an editable input) for a filter on a field the viewer cannot read', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_secret', name: 'Secret', type: 'string' },
          ],
          views: [
            {
              id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
              // fld_secret arrives as a #2059-redacted echo (no `value`); fld_name carries a literal.
              filterInfo: { conjunction: 'and', conditions: [
                { fieldId: 'fld_secret', operator: 'is' },
                { fieldId: 'fld_name', operator: 'is', value: 'keep-me' },
              ] },
            },
          ],
          fieldPermissions: { fld_secret: { visible: false, readOnly: false } }, // viewer can't read fld_secret
        })
      },
    })

    app.mount(container)
    await nextTick()
    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const filterRows = Array.from(container.querySelectorAll('.meta-view-mgr__rule-row--filter'))
    expect(filterRows.length).toBe(2)
    // the denied field's condition → hidden hint, and NO editable value input
    const hiddenRow = filterRows.find((row) => row.querySelector('[data-test="filter-value-hidden"]'))
    expect(hiddenRow).toBeTruthy()
    expect(hiddenRow!.textContent).toContain('value hidden by permissions')
    expect(hiddenRow!.querySelector('input.meta-view-mgr__input')).toBeNull()
    // the readable field's condition → normal editable input, no hidden hint
    const readableRow = filterRows.find((row) => !row.querySelector('[data-test="filter-value-hidden"]'))
    expect(readableRow).toBeTruthy()
    expect((readableRow!.querySelector('input.meta-view-mgr__input') as HTMLInputElement | null)?.value).toBe('keep-me')

    app.unmount()
  })

  it('a UNARY operator on a denied field shows the no-value span, NOT the hidden hint (isUnaryFilterOperator guard)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_secret', name: 'Secret', type: 'string' }],
          views: [
            { id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
              filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_secret', operator: 'isNotEmpty' }] } },
          ],
          fieldPermissions: { fld_secret: { visible: false, readOnly: false } },
        })
      },
    })

    app.mount(container)
    await nextTick()
    ;(container.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement | null)?.click()
    await nextTick()

    const filterRow = container.querySelector('.meta-view-mgr__rule-row--filter') as HTMLElement
    expect(filterRow).toBeTruthy()
    // unary operator → no value to hide → the existing no-value span, NOT the permission-hidden hint
    expect(filterRow.querySelector('[data-test="filter-value-hidden"]')).toBeNull()
    expect(filterRow.querySelector('input.meta-view-mgr__input')).toBeNull()
    expect(filterRow.textContent).toContain('no value')

    app.unmount()
  })

  // Customer field report 2026-10-21 (#8): adding a non-grid view (e.g. gallery) creates it at once, yet
  // closing the dialog asked to discard unsaved changes — the add cleared the name but left the type
  // select on 'gallery', which alone counted as a pending new-view draft.
  it('closes without a discard prompt after a non-grid view was added', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const closeSpy = vi.fn()
    const createSpy = vi.fn()
    const dirtySpy = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }],
          onClose: closeSpy,
          onCreateView: createSpy,
          'onUpdate:dirty': dirtySpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const nameInput = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    const typeSelect = container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__select') as HTMLSelectElement
    nameInput.value = 'Photos'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    typeSelect.value = 'gallery'
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(dirtySpy).toHaveBeenLastCalledWith(true)

    ;(container.querySelector('.meta-view-mgr__add-row .meta-view-mgr__btn-add') as HTMLButtonElement).click()
    await nextTick()

    expect(createSpy).toHaveBeenCalledWith({ sheetId: 'sheet_1', name: 'Photos', type: 'gallery' })
    expect(nameInput.value).toBe('')
    expect(typeSelect.value).toBe('grid')
    expect(dirtySpy).toHaveBeenLastCalledWith(false)

    ;(container.querySelector('.meta-view-mgr__close') as HTMLButtonElement | null)?.click()
    await nextTick()

    expect(confirmSpy).not.toHaveBeenCalled()
    expect(closeSpy).toHaveBeenCalledTimes(1)

    app.unmount()
  })

  it('still asks before closing when a rename was typed but not saved', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const closeSpy = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    const app = createApp({
      render() {
        return h(MetaViewManager, {
          visible: true,
          sheetId: 'sheet_1',
          activeViewId: 'view_grid',
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          views: [{ id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid' }],
          onClose: closeSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const renameButton = Array.from(container.querySelectorAll('.meta-view-mgr__action'))
      .find((button) => (button as HTMLButtonElement).title === 'Rename') as HTMLButtonElement
    renameButton.click()
    await nextTick()
    const renameInput = container.querySelector('.meta-view-mgr__rename') as HTMLInputElement
    renameInput.value = 'Primary Grid'
    renameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()

    ;(container.querySelector('.meta-view-mgr__close') as HTMLButtonElement | null)?.click()
    await nextTick()

    expect(confirmSpy).toHaveBeenCalledWith('Discard unsaved view manager changes?')
    expect(closeSpy).not.toHaveBeenCalled()

    app.unmount()
  })

  describe('select set filters', () => {
    const status: MetaField = {
      id: 'status', name: 'Status', type: 'select',
      options: [{ value: 'open' }, { value: 'closed' }, { value: 'one,two' }],
    }
    const tags: MetaField = {
      id: 'tags', name: 'Tags', type: 'multiSelect', property: { options: ['open', 'closed', 'one,two'] },
    }
    async function configure(
      field: MetaField,
      conditions: FilterRule[] = [],
      fieldPermissions?: Record<string, MetaFieldPermission>,
    ) {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const update = vi.fn()
      const app = createApp(MetaViewManager, {
        visible: true, sheetId: 'sheet', activeViewId: 'grid', fields: [field], fieldPermissions,
        views: [{ id: 'grid', sheetId: 'sheet', type: 'grid', name: 'Grid', filterInfo: { conjunction: 'and', conditions } }],
        onUpdateView: update,
      })
      app.mount(container)
      await nextTick()
      container.querySelector<HTMLButtonElement>('[title="Configure"]')!.click()
      await nextTick()
      const multi = () => container.querySelector<HTMLSelectElement>('select[data-filter-multi-value]')!
      const operator = () => container.querySelectorAll<HTMLSelectElement>('.meta-view-mgr__rule-row--filter select')[1]
      const save = (): FilterRule[] => {
        container.querySelector<HTMLButtonElement>('.meta-view-mgr__config-actions .meta-view-mgr__btn-add')!.click()
        expect(update).toHaveBeenCalledOnce()
        app.unmount()
        return update.mock.calls[0][1].filterInfo.conditions
      }
      return { container, multi, operator, save }
    }

    it('creates, reloads and edits array filters', async () => {
      const field = status
      const first = await configure(field)
      first.container.querySelector<HTMLButtonElement>('[data-filter-add]')!.click()
      await nextTick()
      first.operator().value = 'isAnyOf'
      first.operator().dispatchEvent(new Event('change'))
      await nextTick()
      expect(first.multi()?.multiple).toBe(true)
      first.multi().options[0].selected = true
      first.multi().dispatchEvent(new Event('change'))
      await nextTick()
      const stored = first.save()
      expect(stored).toEqual([{ fieldId: field.id, operator: 'isAnyOf', value: ['open'] }])

      const reopened = await configure(field, stored)
      expect(reopened.operator().value).toBe('isAnyOf')
      expect(Array.from(reopened.multi().selectedOptions, (o) => o.value)).toEqual(['open'])
      reopened.operator().value = 'isNoneOf'
      reopened.operator().dispatchEvent(new Event('change'))
      await nextTick()
      reopened.multi().options[1].selected = true
      reopened.multi().dispatchEvent(new Event('change'))
      await nextTick()
      expect(reopened.save()).toEqual([{ fieldId: field.id, operator: 'isNoneOf', value: ['open', 'closed'] }])
    })

    it('preselects legacy strings, preferring a whole option over a list', async () => {
      const field = status
      const rule = { fieldId: field.id, operator: 'isAnyOf' }
      const original = ['open', ' OPEN, closed ', '', 'one,two'].map((value) => ({ ...rule, value }))
      const expected = [['open'], ['open', 'closed'], [], ['one,two']]
      const { container, save } = await configure(field, original)
      const controls = container.querySelectorAll<HTMLSelectElement>('[data-filter-multi-value]')
      expect(Array.from(controls, (el) => Array.from(el.selectedOptions, (o) => o.value))).toEqual(expected)
      expect(save()).toEqual(expected.map((value) => ({ ...rule, value })))
      expect(original[0].value).toBe('open')
    })

    it.each(['retired', 'open,retired'])('warns and preserves unmatched legacy text (%s) until reselected', async (value) => {
      const rule = { fieldId: status.id, operator: 'isNoneOf', value }
      const first = await configure(status, [rule])
      expect(first.container.querySelector('[role="alert"]')?.textContent).toContain('unavailable')
      expect(first.container.textContent).not.toContain('retired')
      expect(Array.from(first.multi().selectedOptions, (o) => o.value)).toEqual(value === 'retired' ? [] : ['open'])
      expect(first.save()).toEqual([rule])

      const reopened = await configure(status, [rule])
      reopened.multi().value = 'closed'
      reopened.multi().dispatchEvent(new Event('change'))
      await nextTick()
      expect(reopened.container.querySelector('[role="alert"]')).toBeNull()
      expect(reopened.save()).toEqual([{ ...rule, value: ['closed'] }])
    })

    it('returns to a scalar input when leaving a set operator', async () => {
      const rule = { fieldId: status.id, operator: 'isAnyOf', value: ['closed'] }
      const { container, operator, save } = await configure(status, [rule])
      operator().value = 'is'
      operator().dispatchEvent(new Event('change'))
      await nextTick()
      expect(container.querySelector<HTMLInputElement>('.meta-view-mgr__rule-row--filter input')?.value).toBe('closed')
      expect(save()).toEqual([{ fieldId: status.id, operator: 'is', value: 'closed' }])
    })

    it('offers no set operators for a multi-select column, which the server cannot evaluate', async () => {
      const { operator } = await configure(tags, [{ fieldId: tags.id, operator: 'contains', value: 'open' }])
      expect(Array.from(operator().options, (o) => o.value)).toEqual(['contains', 'doesNotContain', 'isEmpty', 'isNotEmpty'])
    })

    it('leaves permission-hidden set conditions and scalar operators untouched', async () => {
      const hidden = [{ fieldId: status.id, operator: 'isAnyOf', value: 'open' }]
      const locked = await configure(status, hidden, { status: { visible: false, readOnly: false } })
      expect(locked.container.querySelector('[data-test="filter-value-hidden"]')).toBeTruthy()
      expect(locked.container.querySelector('[role="alert"], [data-filter-multi-value]')).toBeNull()
      expect(locked.save()).toEqual(hidden)

      const scalar = [{ fieldId: tags.id, operator: 'contains', value: 'open' }]
      const original = await configure(tags, scalar)
      expect(original.container.querySelector<HTMLInputElement>('.meta-view-mgr__rule-row--filter input')?.value).toBe('open')
      expect(original.save()).toEqual(scalar)
    })
  })

  describe('date filter controls', () => {
    function mountDateFilters(
      fields: MetaField[],
      views: MetaView[],
      fieldPermissions?: Record<string, MetaFieldPermission>,
    ) {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const updateSpy = vi.fn()
      const app = createApp({
        render() {
          return h(MetaViewManager, {
            visible: true,
            sheetId: 'sheet_1',
            activeViewId: views[0]?.id ?? '',
            fields,
            views,
            fieldPermissions,
            onUpdateView: updateSpy,
          })
        },
      })
      app.mount(container)
      return { app, container, updateSpy }
    }

    async function openDateConfig(container: HTMLElement, index = 0) {
      await nextTick()
      const buttons = Array.from(container.querySelectorAll('.meta-view-mgr__action'))
        .filter((button) => (button as HTMLButtonElement).title === 'Configure') as HTMLButtonElement[]
      buttons[index]?.click()
      await nextTick()
    }

    function dateSaveButton(container: HTMLElement): HTMLButtonElement {
      return (Array.from(container.querySelectorAll('.meta-view-mgr__btn-add')) as HTMLButtonElement[])
        .find((button) => button.textContent?.includes('Save view settings')) as HTMLButtonElement
    }

    async function clickDateSave(container: HTMLElement) {
      dateSaveButton(container).click()
      await nextTick()
    }

    async function setDateInput(input: HTMLInputElement, value: string, event = 'input') {
      input.value = value
      input.dispatchEvent(new Event(event, { bubbles: true }))
      await nextTick()
    }

    it('resets a rejected draft between two date fields with the same empty value', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [{ id: 'a', name: 'A', type: 'date' }, { id: 'b', name: 'B', type: 'date' }],
        [{
          id: 'grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
          filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'a', operator: 'is', value: '' }] },
        }],
      )
      await openDateConfig(container)
      const input = () => container.querySelector<HTMLInputElement>('[data-ms-date] input')!
      await setDateInput(input(), '2027-02-29')
      expect(dateSaveButton(container).disabled).toBe(true)
      const field = container.querySelector<HTMLSelectElement>('.meta-toolbar__filter-rule select')!
      field.value = 'b'
      field.dispatchEvent(new Event('change', { bubbles: true }))
      await nextTick()
      expect(input().value).toBe('')
      await setDateInput(input(), '2027-04-31')
      expect(dateSaveButton(container).disabled).toBe(true)
      await clickDateSave(container)
      expect(updateSpy).not.toHaveBeenCalled()
      app.unmount()
    })

    it('uses real range controls and saves only valid ordered date endpoint arrays', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [{ id: 'fld_due', name: 'Due', type: 'date' }],
        [{
          id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
          filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_due', operator: 'between', value: ['2026-12-01', '2026-12-31'] }] },
        }],
      )
      await openDateConfig(container)

      const start = container.querySelector('input[data-filter-between-min="true"]') as HTMLInputElement
      const end = container.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement
      expect(start.type).toBe('text')
      expect(end.type).toBe('text')
      expect(container.querySelectorAll('[data-ms-date-button]').length).toBe(2)
      expect(dateSaveButton(container).disabled).toBe(false)

      await setDateInput(start, '20261220')
      await setDateInput(end, '20270229')
      expect(end.value).toBe('20270229')
      expect(dateSaveButton(container).disabled).toBe(true)
      await clickDateSave(container)
      expect(updateSpy).not.toHaveBeenCalled()

      await setDateInput(end, '20261201')
      expect(container.querySelector('.ms-date-range-picker__error')?.textContent).toContain('before start')
      expect(dateSaveButton(container).disabled).toBe(true)
      await clickDateSave(container)
      expect(updateSpy).not.toHaveBeenCalled()

      await setDateInput(end, '20270103')
      expect(dateSaveButton(container).disabled).toBe(false)
      await clickDateSave(container)
      expect(updateSpy).toHaveBeenCalledWith('view_grid', {
        filterInfo: {
          conjunction: 'and',
          conditions: [{ fieldId: 'fld_due', operator: 'between', value: ['2026-12-20', '2027-01-03'] }],
        },
      })

      app.unmount()
    })

    it('blocks a legacy scalar date between value until both endpoints are supplied', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [{ id: 'fld_due', name: 'Due', type: 'date' }],
        [{
          id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
          filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_due', operator: 'between', value: '2026-12-31' }] },
        }],
      )
      await openDateConfig(container)

      const start = container.querySelector('input[data-filter-between-min="true"]') as HTMLInputElement
      const end = container.querySelector('input[data-filter-between-max="true"]') as HTMLInputElement
      expect(start.value).toBe('')
      expect(end.value).toBe('')
      expect(dateSaveButton(container).disabled).toBe(true)
      await clickDateSave(container)
      expect(updateSpy).not.toHaveBeenCalled()

      await setDateInput(start, '20261201')
      await setDateInput(end, '20261231')
      expect(dateSaveButton(container).disabled).toBe(false)
      await clickDateSave(container)
      expect(updateSpy).toHaveBeenCalledWith('view_grid', {
        filterInfo: {
          conjunction: 'and',
          conditions: [{ fieldId: 'fld_due', operator: 'between', value: ['2026-12-01', '2026-12-31'] }],
        },
      })

      app.unmount()
    })

    it('keeps business-timezone conversion and blocks invalid date-time drafts', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [{ id: 'fld_when', name: 'When', type: 'dateTime', property: { timezone: 'Asia/Kathmandu' } }],
        [{
          id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
          filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_when', operator: 'is', value: '2026-09-24T01:00:00.000Z' }] },
        }],
      )
      await openDateConfig(container)

      const input = container.querySelector('input[data-filter-datetime="true"]') as HTMLInputElement
      expect(input.value).toBe('2026-09-24 06:45')
      await setDateInput(input, '2026-09-25 08:00', 'change')
      expect(dateSaveButton(container).disabled).toBe(false)

      await setDateInput(input, 'whenever')
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(dateSaveButton(container).disabled).toBe(true)
      await setDateInput(input, 'whenever', 'change')
      await clickDateSave(container)
      expect(updateSpy).not.toHaveBeenCalled()
      expect(container.querySelector('.meta-toolbar__filter-error')?.textContent).toContain('Invalid date and time')

      await setDateInput(input, '2026-09-26 09:30', 'change')
      expect(dateSaveButton(container).disabled).toBe(false)
      await clickDateSave(container)
      expect(updateSpy).toHaveBeenCalledWith('view_grid', {
        filterInfo: {
          conjunction: 'and',
          conditions: [{ fieldId: 'fld_when', operator: 'is', value: '2026-09-26T03:45:00.000Z' }],
        },
      })

      app.unmount()
    })

    it('keeps row drafts isolated after clearing, removing a prior row, and opening another config', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [{ id: 'fld_due', name: 'Due', type: 'date' }],
        [
          {
            id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
            filterInfo: { conjunction: 'and', conditions: [
              { fieldId: 'fld_due', operator: 'is', value: '2026-12-20' },
              { fieldId: 'fld_due', operator: 'is', value: '2026-12-24' },
            ] },
          },
          {
            id: 'view_other', sheetId: 'sheet_1', name: 'Other', type: 'grid',
            filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_due', operator: 'is', value: '2026-12-25' }] },
          },
        ],
      )
      await openDateConfig(container)

      const inputs = container.querySelectorAll('input[aria-label="Filter value"]')
      const invalidInput = inputs[1] as HTMLInputElement
      await setDateInput(invalidInput, '20270229')
      expect(dateSaveButton(container).disabled).toBe(true)

      ;(container.querySelector('.meta-toolbar__remove') as HTMLButtonElement).click()
      await nextTick()
      const remainingInput = container.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
      expect(remainingInput).toBe(invalidInput)
      expect(remainingInput.value).toBe('20270229')
      expect(dateSaveButton(container).disabled).toBe(true)

      await setDateInput(remainingInput, '')
      expect(dateSaveButton(container).disabled).toBe(false)
      await setDateInput(remainingInput, '20270229')
      expect(dateSaveButton(container).disabled).toBe(true)

      ;(container.querySelector('.meta-view-mgr__config-actions .meta-view-mgr__btn-cancel') as HTMLButtonElement).click()
      await nextTick()
      await openDateConfig(container, 1)
      const otherInput = container.querySelector('input[aria-label="Filter value"]') as HTMLInputElement
      expect(otherInput.value).toBe('2026-12-25')
      expect(otherInput.getAttribute('aria-invalid')).not.toBe('true')
      expect(dateSaveButton(container).disabled).toBe(false)
      await clickDateSave(container)
      expect(updateSpy).toHaveBeenCalledWith('view_other', {
        filterInfo: {
          conjunction: 'and',
          conditions: [{ fieldId: 'fld_due', operator: 'is', value: '2026-12-25' }],
        },
      })

      app.unmount()
    })

    it('keeps permission-hidden date values locked without rendering or rewriting them', async () => {
      const { app, container, updateSpy } = mountDateFilters(
        [
          { id: 'fld_date', name: 'Secret date', type: 'date' },
          { id: 'fld_datetime', name: 'Secret dateTime', type: 'dateTime' },
        ],
        [{
          id: 'view_grid', sheetId: 'sheet_1', name: 'Grid', type: 'grid',
          filterInfo: { conjunction: 'and', conditions: [
            { fieldId: 'fld_date', operator: 'is', value: '2026-12-24' },
            { fieldId: 'fld_datetime', operator: 'is', value: '2026-12-24T01:00:00.000Z' },
          ] },
        }],
        {
          fld_date: { visible: false, readOnly: false },
          fld_datetime: { visible: false, readOnly: false },
        },
      )
      await openDateConfig(container)

      expect(container.querySelectorAll('[data-test="filter-value-hidden"]').length).toBe(2)
      expect(container.querySelector('[data-ms-date]')).toBeNull()
      expect(container.querySelector('[data-filter-datetime]')).toBeNull()
      expect(container.textContent).not.toContain('2026-12-24T01:00:00.000Z')
      await clickDateSave(container)
      expect(updateSpy).toHaveBeenCalledWith('view_grid', {
        filterInfo: {
          conjunction: 'and',
          conditions: [
            { fieldId: 'fld_date', operator: 'is', value: '2026-12-24' },
            { fieldId: 'fld_datetime', operator: 'is', value: '2026-12-24T01:00:00.000Z' },
          ],
        },
      })

      app.unmount()
    })
  })
})
