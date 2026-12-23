import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, type App } from 'vue'
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), ensure: vi.fn(), labels: vi.fn(), update: vi.fn() }))
const names = reactive<Record<string, string>>({})
vi.mock('../src/utils/api', () => ({ apiFetch: mocks.fetch }))
vi.mock('../src/approvals/directoryResolve', () => ({
  ensureUserNamesResolved: mocks.ensure, getResolvedUserName: (id: string) => names[id] ?? null,
}))
import PeoplePicker from '../src/approvals/components/SimpleWorkflowPeoplePicker.vue'

let app: App; let host: HTMLDivElement
const props = reactive({ modelValue: ['existing-user'], placeholder: '负责人' })
async function flush() { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
async function mount() {
  host = document.createElement('div'); document.body.append(host)
  app = createApp({ setup: () => () => h(PeoplePicker, { ...props, onLabels: mocks.labels, 'onUpdate:modelValue': mocks.update }) })
  app.component('ElSelect', defineComponent({ props: ['remoteMethod'], emits: ['visible-change', 'update:modelValue'], setup(selectProps, { slots, emit }) {
    return () => h('div', [
      h('button', { 'data-action': 'search', onClick: () => selectProps.remoteMethod('姓名') }, 'search'),
      h('button', { 'data-action': 'select', onClick: () => emit('update:modelValue', ['existing-user', 'new-user']) }, 'select'),
      slots.default?.(),
    ])
  } }))
  app.component('ElOption', defineComponent({ props: ['label', 'value'], setup: option => () => h('span', { 'data-user': option.value }, option.label) }))
  app.mount(host); await flush()
}
beforeEach(() => { vi.clearAllMocks(); for (const id of Object.keys(names)) delete names[id]; props.modelValue = ['existing-user'] })
afterEach(() => { app?.unmount(); host?.remove() })

describe('simple workflow saved people', () => {
  it('resolves preselected people without searching and sends names to the flow preview', async () => {
    await mount()
    expect(mocks.ensure).toHaveBeenCalledWith(['existing-user'])
    expect(host.textContent).not.toContain('existing-user')
    names['existing-user'] = '维修负责人'; await flush()
    expect(host.querySelector('[data-user="existing-user"]')?.textContent).toBe('维修负责人')
    expect(mocks.labels).toHaveBeenLastCalledWith([{ id: 'existing-user', name: '维修负责人', email: '' }])
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('keeps exact saved selection on a missing name, then resolves newly loaded selections', async () => {
    await mount()
    expect(host.textContent).toContain('已选人员 1（待核对）')
    props.modelValue = ['different-user']; names['different-user'] = '项目负责人'; await flush()
    expect(host.querySelector('[data-user="existing-user"]')).toBeNull()
    expect(host.textContent).toContain('项目负责人')
    expect(mocks.ensure).toHaveBeenLastCalledWith(['different-user'])
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('preserves selected search results across pages while late resolution replaces placeholders', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ users: [{ id: 'new-user', name: '新负责人', email: '' }] }) })
    await mount()
    host.querySelector<HTMLButtonElement>('[data-action="search"]')!.click(); await flush()
    host.querySelector<HTMLButtonElement>('[data-action="select"]')!.click(); await flush()
    props.modelValue = ['existing-user', 'new-user']; names['existing-user'] = '原负责人'; await flush()
    mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ users: [] }) })
    host.querySelector<HTMLButtonElement>('[data-action="search"]')!.click(); await flush()
    expect(host.querySelector('[data-user="existing-user"]')?.textContent).toBe('原负责人')
    expect(host.querySelector('[data-user="new-user"]')?.textContent).toBe('新负责人')
  })
})
