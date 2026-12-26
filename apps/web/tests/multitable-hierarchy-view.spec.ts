import { createApp, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MetaHierarchyView from '../src/multitable/components/MetaHierarchyView.vue'
import type { MetaField, MetaRecord } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'
import { VIEW_SETTINGS_LOCKED_HINT, changeControl, isLockedWith, mountViewWithSettings } from './helpers/multitableViewSettingsHarness'

const fields: MetaField[] = [
  { id: 'fld_title', name: 'Title', type: 'string' },
  { id: 'fld_parent', name: 'Parent', type: 'link' },
]

async function flushHierarchyFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  await nextTick()
}

function mountHierarchy(props: {
  rows: MetaRecord[]
  fields?: MetaField[]
  viewConfig?: Record<string, unknown>
  canCreate?: boolean
  canEdit?: boolean
  canComment?: boolean
  onSelectRecord?: (recordId: string) => void
  onOpenComments?: (recordId: string) => void
  onCreateRecord?: (data: Record<string, unknown>) => void
  onUpdateViewConfig?: (input: { configPatch: Record<string, unknown> }) => void
  onReparentRecord?: (payload: { recordId: string; version: number; parentFieldId: string; parentRecordId: string | null }) => void
}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    render() {
      return h(MetaHierarchyView, {
        fields,
        loading: false,
        ...props,
      })
    },
  })
  app.mount(container)
  return {
    container,
    unmount: () => {
      app.unmount()
      container.remove()
    },
  }
}

describe('MetaHierarchyView', () => {
  afterEach(() => {
    useLocale().setLocale('en')
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('builds a tree from rows and the first parent link id', async () => {
    const selectSpy = vi.fn()
    const createSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 1, data: { fld_title: 'Child', fld_parent: ['rec_root', 'ignored_parent'] } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canCreate: true,
      onSelectRecord: selectSpy,
      onCreateRecord: createSpy,
    })
    await nextTick()

    expect(container.textContent).toContain('Root')
    expect(container.textContent).toContain('Child')

    ;(Array.from(container.querySelectorAll('.meta-hierarchy__title')) as HTMLButtonElement[])
      .find((button) => button.textContent === 'Child')
      ?.click()
    await nextTick()
    expect(selectSpy).toHaveBeenCalledWith('rec_child')

    ;(Array.from(container.querySelectorAll('.meta-hierarchy__child-btn')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Child'))
      ?.click()
    await nextTick()
    expect(createSpy).toHaveBeenCalledWith({ fld_parent: ['rec_root'] })

    unmount()
  })

  it('falls back for missing parents and cycles on the client', async () => {
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_orphan', version: 1, data: { fld_title: 'Orphan', fld_parent: ['missing'] } },
        { id: 'rec_cycle_a', version: 1, data: { fld_title: 'Cycle A', fld_parent: ['rec_cycle_b'] } },
        { id: 'rec_cycle_b', version: 1, data: { fld_title: 'Cycle B', fld_parent: ['rec_cycle_a'] } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', orphanMode: 'root' },
    })
    await nextTick()

    expect(container.textContent).toContain('Orphan')
    expect(container.textContent).toContain('Cycle A')
    expect(container.textContent).toContain('Cycle B')
    expect(container.textContent).toContain('1 orphan record shown at root.')
    expect(container.textContent).toContain('2 cyclic records detached to root.')

    unmount()
  })

  it('emits hierarchy config updates from inline controls', async () => {
    const updateSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2, orphanMode: 'root' },
      onUpdateViewConfig: updateSpy,
    })
    await nextTick()

    const orphanSelect = Array.from(container.querySelectorAll('.meta-hierarchy__control select'))[2] as HTMLSelectElement
    orphanSelect.value = 'hidden'
    orphanSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(updateSpy).toHaveBeenCalledWith({
      configPatch: {
        parentFieldId: 'fld_parent',
        titleFieldId: 'fld_title',
        defaultExpandDepth: 2,
        orphanMode: 'hidden',
      },
    })

    unmount()
  })

  it('lists only single-value link fields as parent-field candidates (S4 multi-value silent-overwrite guard)', async () => {
    const { container, unmount } = mountHierarchy({
      rows: [],
      fields: [
        { id: 'fld_title', name: 'Title', type: 'string' },
        { id: 'fld_parent_multi', name: 'Parent Multi', type: 'link', property: { limitSingleRecord: false } },
        { id: 'fld_parent_single', name: 'Parent Single', type: 'link', property: { limitSingleRecord: true } },
      ],
      viewConfig: { parentFieldId: 'fld_parent_single', titleFieldId: 'fld_title' },
    })
    await nextTick()

    const parentSelect = container.querySelector('.meta-hierarchy__control select') as HTMLSelectElement
    const optionValues = Array.from(parentSelect.options).map((option) => option.value)
    expect(optionValues).toContain('fld_parent_single')
    expect(optionValues).not.toContain('fld_parent_multi')

    unmount()
  })

  it('renders a legacy multi-value parent as a disabled option instead of a blank select (S4 F4)', async () => {
    const { container, unmount } = mountHierarchy({
      rows: [],
      fields: [
        { id: 'fld_title', name: 'Title', type: 'string' },
        { id: 'fld_parent_multi', name: 'Parent Multi', type: 'link', property: { limitSingleRecord: false } },
        { id: 'fld_parent_single', name: 'Parent Single', type: 'link', property: { limitSingleRecord: true } },
      ],
      viewConfig: { parentFieldId: 'fld_parent_multi', titleFieldId: 'fld_title' },
    })
    await nextTick()

    const parentSelect = container.querySelector('.meta-hierarchy__control select') as HTMLSelectElement
    // The legacy field stays visible (the tree still uses it) but cannot be re-selected.
    expect(parentSelect.value).toBe('fld_parent_multi')
    const legacyOption = Array.from(parentSelect.options).find((option) => option.value === 'fld_parent_multi')
    expect(legacyOption?.disabled).toBe(true)
    const singleOption = Array.from(parentSelect.options).find((option) => option.value === 'fld_parent_single')
    expect(singleOption?.disabled).toBe(false)

    unmount()
  })

  it('emits reparent updates from drag and drop interactions', async () => {
    const reparentSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 4, data: { fld_title: 'Child', fld_parent: ['rec_root'] } },
        { id: 'rec_new_parent', version: 2, data: { fld_title: 'New Parent' } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
      onReparentRecord: reparentSpy,
    })
    await nextTick()

    const titleButtons = Array.from(container.querySelectorAll('.meta-hierarchy__title')) as HTMLButtonElement[]
    const childRow = titleButtons.find((button) => button.textContent === 'Child')?.closest('.meta-hierarchy__row') as HTMLElement | null
    const newParentRow = titleButtons.find((button) => button.textContent === 'New Parent')?.closest('.meta-hierarchy__row') as HTMLElement | null
    expect(childRow).not.toBeNull()
    expect(newParentRow).not.toBeNull()

    childRow?.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    newParentRow?.dispatchEvent(new Event('drop', { bubbles: true }))
    await nextTick()

    expect(reparentSpy).toHaveBeenCalledWith({
      recordId: 'rec_child',
      version: 4,
      parentFieldId: 'fld_parent',
      parentRecordId: 'rec_new_parent',
    })

    unmount()
  })

  it('keeps the dataTransfer fallback for a live drag before child props refresh', async () => {
    const reparentSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 4, data: { fld_title: 'Child', fld_parent: ['rec_root'] } },
        { id: 'rec_new_parent', version: 2, data: { fld_title: 'New Parent' } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
      onReparentRecord: reparentSpy,
    })
    await nextTick()

    const data = new Map<string, string>()
    const transfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      effectAllowed: 'move',
      dropEffect: 'none',
    } as unknown as DataTransfer
    const row = (title: string) => (Array.from(container.querySelectorAll('.meta-hierarchy__title'))
      .find(button => button.textContent === title)!.closest('.meta-hierarchy__row') as HTMLElement)
    const start = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(start, 'dataTransfer', { value: transfer })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: transfer })

    row('Child').dispatchEvent(start)
    row('New Parent').dispatchEvent(drop)

    expect(reparentSpy).toHaveBeenCalledTimes(1)
    expect(reparentSpy).toHaveBeenCalledWith({
      recordId: 'rec_child', version: 4, parentFieldId: 'fld_parent', parentRecordId: 'rec_new_parent',
    })
    await flushHierarchyFrame()
    expect(container.querySelector('.meta-hierarchy__root-drop')).toBeNull()
    unmount()
  })

  it('does not revive a text/plain payload without a live hierarchy drag', async () => {
    const reparentSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_child', version: 4, data: { fld_title: 'Child' } },
        { id: 'rec_new_parent', version: 2, data: { fld_title: 'New Parent' } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
      onReparentRecord: reparentSpy,
    })
    await nextTick()

    const target = (Array.from(container.querySelectorAll('.meta-hierarchy__title'))
      .find(button => button.textContent === 'New Parent')!.closest('.meta-hierarchy__row') as HTMLElement)
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', {
      value: { getData: (type: string) => type === 'text/plain' ? 'rec_child' : '' },
    })
    target.dispatchEvent(drop)
    await nextTick()

    expect(reparentSpy).not.toHaveBeenCalled()
    unmount()
  })

  it('supports dropping a child to the root drop zone', async () => {
    const reparentSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 4, data: { fld_title: 'Child', fld_parent: ['rec_root'] } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
      onReparentRecord: reparentSpy,
    })
    await nextTick()

    const childRow = (Array.from(container.querySelectorAll('.meta-hierarchy__title')) as HTMLButtonElement[])
      .find((button) => button.textContent === 'Child')
      ?.closest('.meta-hierarchy__row') as HTMLElement | null
    childRow?.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    expect(container.querySelector('.meta-hierarchy__root-drop')).toBeNull()
    await flushHierarchyFrame()

    const rootDrop = container.querySelector('.meta-hierarchy__root-drop') as HTMLElement | null
    expect(rootDrop).not.toBeNull()

    rootDrop?.dispatchEvent(new Event('drop', { bubbles: true }))
    await nextTick()

    expect(reparentSpy).toHaveBeenCalledWith({
      recordId: 'rec_child',
      version: 4,
      parentFieldId: 'fld_parent',
      parentRecordId: null,
    })

    unmount()
  })

  it('cleans up the root drop after a fast dragend and after a later dragend', async () => {
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 4, data: { fld_title: 'Child', fld_parent: ['rec_root'] } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
    })
    await nextTick()

    const childRow = (Array.from(container.querySelectorAll('.meta-hierarchy__title')) as HTMLButtonElement[])
      .find((button) => button.textContent === 'Child')
      ?.closest('.meta-hierarchy__row') as HTMLElement
    childRow.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    childRow.dispatchEvent(new Event('dragend', { bubbles: true }))
    await flushHierarchyFrame()
    expect(container.querySelector('.meta-hierarchy__root-drop')).toBeNull()

    childRow.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    await flushHierarchyFrame()
    expect(container.querySelector('.meta-hierarchy__root-drop')).not.toBeNull()
    childRow.dispatchEvent(new Event('dragend', { bubbles: true }))
    await nextTick()
    expect(container.querySelector('.meta-hierarchy__root-drop')).toBeNull()

    unmount()
  })

  it('does not leave a pending root drop when unmounted before the next frame', async () => {
    const { container, unmount } = mountHierarchy({
      rows: [{ id: 'rec_child', version: 4, data: { fld_title: 'Child' } }],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
    })
    await nextTick()

    container.querySelector('.meta-hierarchy__row')!
      .dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    unmount()
    await flushHierarchyFrame()

    expect(container.querySelector('.meta-hierarchy__root-drop')).toBeNull()
  })

  it('blocks dragging a parent under its own descendant', async () => {
    const reparentSpy = vi.fn()
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
        { id: 'rec_child', version: 2, data: { fld_title: 'Child', fld_parent: ['rec_root'] } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canEdit: true,
      onReparentRecord: reparentSpy,
    })
    await nextTick()

    const titleButtons = Array.from(container.querySelectorAll('.meta-hierarchy__title')) as HTMLButtonElement[]
    const rootRow = titleButtons.find((button) => button.textContent === 'Root')?.closest('.meta-hierarchy__row') as HTMLElement | null
    const childRow = titleButtons.find((button) => button.textContent === 'Child')?.closest('.meta-hierarchy__row') as HTMLElement | null

    rootRow?.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    childRow?.dispatchEvent(new Event('drop', { bubbles: true }))
    await nextTick()

    expect(reparentSpy).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Cannot move a record under its own descendant.')

    unmount()
  })

  it('localizes hierarchy chrome and comment chip label while preserving record titles', async () => {
    useLocale().setLocale('zh-CN')
    const { container, unmount } = mountHierarchy({
      rows: [
        { id: 'rec_root', version: 1, data: { fld_title: 'Root' } },
      ],
      viewConfig: { parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 2 },
      canCreate: true,
      canComment: true,
    })
    await nextTick()

    expect(container.querySelector('.meta-hierarchy')?.getAttribute('aria-label')).toBe('层级视图')
    expect(container.textContent).toContain('父级字段')
    expect(container.textContent).toContain('标题字段')
    expect(container.textContent).toContain('默认展开层级')
    expect(container.textContent).toContain('孤立记录')
    expect(container.textContent).toContain('+ 添加根记录')
    expect(container.textContent).toContain('+ 子记录')
    expect(container.textContent).toContain('Root')
    expect(container.textContent).toContain('评论')
    expect(container.textContent).not.toContain('Comments')
    expect(container.querySelector('button[aria-label="打开 Root 的评论"]')).not.toBeNull()
    expect(container.querySelectorAll('[aria-label]')).toHaveLength(2)
    expect(container.querySelectorAll('[title]')).toHaveLength(0)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(0)

    unmount()
  })
})

// Owner decision 2026-12-24 follow-up: the settings a view component edits in place are the view's SHARED settings.
describe('MetaHierarchyView: in-place settings belong to one view and to a write that was accepted', () => {
  const base = { rows: [], fields, loading: false, canEdit: true }
  const viewA = () => ({ parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 1, orphanMode: 'root' })
  const viewB = () => ({ parentFieldId: 'fld_parent', titleFieldId: 'fld_title', defaultExpandDepth: 3, orphanMode: 'hidden' })
  const controls = (root: HTMLElement) => Array.from(root.querySelectorAll('.meta-hierarchy__control select, .meta-hierarchy__control input')) as HTMLInputElement[]

  it('locked member, nothing configured yet: the hint instead of a request to choose fields', async () => {
    const view = mountViewWithSettings(MetaHierarchyView, { ...base, fields: [fields[0]] }, { viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(view.container.querySelector('.meta-hierarchy__placeholder span')?.textContent?.trim()).toBe(VIEW_SETTINGS_LOCKED_HINT)
    view.unmount()
  })

  it.each([[false, 1], [true, 0]])('a drag in progress when the settings are reset (refused: %s) writes %i change', async (refused, writes) => {
    const onReparentRecord = vi.fn()
    const rows = [{ id: 'rec_a', version: 1, data: { fld_title: 'A' } }, { id: 'rec_b', version: 1, data: { fld_title: 'B' } }]
    const view = mountViewWithSettings(MetaHierarchyView, { ...base, rows, onReparentRecord }, { viewConfig: viewA() })
    await nextTick()
    const [a, b] = Array.from(view.container.querySelectorAll('.meta-hierarchy__row'))
    a.dispatchEvent(new Event('dragstart', { bubbles: true }))
    await nextTick()
    if (refused) view.state.viewConfigRefusals += 1
    await nextTick()
    b.dispatchEvent(new Event('drop', { bubbles: true }))
    expect(onReparentRecord).toHaveBeenCalledTimes(writes)
    view.unmount()
  })

  it('locked member: parent, title, depth and orphan mode are disabled under the hint, and nothing is emitted', async () => {
    const view = mountViewWithSettings(MetaHierarchyView, base, { viewConfig: viewA(), viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(controls(view.container)).toHaveLength(4)
    expect(controls(view.container).every((control) => isLockedWith(control, VIEW_SETTINGS_LOCKED_HINT))).toBe(true)
    await changeControl(controls(view.container)[2], '6')
    await changeControl(controls(view.container)[3], 'hidden')
    expect(view.emitted).toEqual([])
    view.unmount()
  })

  it('a refused write shows the stored settings again; the next view shows and saves its OWN settings', async () => {
    const view = mountViewWithSettings(MetaHierarchyView, base, { viewConfig: viewA() })
    await nextTick()
    expect(view.container.querySelectorAll('.meta-hierarchy__toolbar :disabled:not(option), .meta-hierarchy__toolbar [title]')).toHaveLength(0)
    await changeControl(controls(view.container)[2], '6')
    expect(view.emitted).toEqual([{ configPatch: { ...viewA(), defaultExpandDepth: 6 } }])
    view.state.viewConfigRefusals += 1
    await nextTick()
    expect(controls(view.container)[2].value).toBe('1')

    await changeControl(controls(view.container)[2], '5') // refused again, not reported yet
    view.state.viewId = 'view_b'
    view.state.viewConfig = viewB()
    await nextTick()
    expect(controls(view.container).slice(2).map((control) => control.value)).toEqual(['3', 'hidden'])
    await changeControl(controls(view.container)[3], 'root')
    expect(view.emitted[2]).toEqual({ configPatch: { ...viewB(), orphanMode: 'root' } })
    view.unmount()
  })
})
