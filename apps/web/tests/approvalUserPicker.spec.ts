import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { createApp, defineComponent, h, nextTick, type App as VueApp } from 'vue'

// B3-04 D-2 — ApprovalUserPicker is the ONE reusable remote participant picker wired into
// transfer / add-sign / fill-form user field / delegation delegatee, replacing the hardcoded
// 李四/王五/赵六/张三 fake option lists (see approvalDetailViewFakePickers / approvalNewViewFakePickers
// / myDelegationViewFakePickers site-level specs for the per-site tripwire + presence assertions).
// This file covers the component's OWN contract in isolation.
const searchSpy = vi.fn()
vi.mock('../src/approvals/api', () => ({
  searchApprovalDirectoryUsers: (...args: unknown[]) => searchSpy(...args),
}))

import ApprovalUserPicker from '../src/approvals/components/ApprovalUserPicker.vue'

// Minimal el-select/el-option stubs exposing JUST the surface ApprovalUserPicker depends on:
// `remote-method` invoked on typed input (a plain <input>, since a native <select> has no
// search-box concept), `update:modelValue` on pick (a plain <select> change), `loading`/
// `disabled`/`placeholder` as fallthrough-visible attrs. Real Element Plus renders far more
// (popper, keyboard nav) — this stub only proves ApprovalUserPicker wires the CONTRACT correctly.
const ElSelect = defineComponent({
  name: 'ElSelect',
  props: {
    modelValue: { type: [String, Array], default: undefined },
    loading: Boolean,
    disabled: Boolean,
    placeholder: String,
    multiple: Boolean,
    multipleLimit: Number,
    filterable: Boolean,
    remote: Boolean,
    clearable: Boolean,
    remoteMethod: { type: Function, default: undefined },
  },
  emits: ['update:modelValue', 'visible-change'],
  render() {
    const remoteMethod = this.remoteMethod as ((q: string) => void) | undefined
    return h('div', { 'data-el-select-stub': 'true', 'data-loading': String(this.loading) }, [
      h('button', { 'data-open': '', onClick: () => this.$emit('visible-change', true) }),
      h('button', { 'data-close': '', onClick: () => this.$emit('visible-change', false) }),
      h('input', {
        'data-testid': 'stub-query-input',
        onInput: (e: Event) => remoteMethod?.((e.target as HTMLInputElement).value),
      }),
      h('select', {
        'data-testid': 'stub-select',
        multiple: this.multiple,
        value: this.modelValue ?? (this.multiple ? [] : ''),
        'data-multiple-limit': String(this.multipleLimit ?? 0),
        onChange: (e: Event) => {
          const target = e.target as HTMLSelectElement
          const value = this.multiple
            ? Array.from(target.selectedOptions).map((option) => option.value)
            : target.value
          this.$emit('update:modelValue', value)
        },
      }, this.$slots.default?.()),
    ])
  },
})

const ElOption = defineComponent({
  name: 'ElOption',
  props: { label: String, value: String, disabled: Boolean },
  render() { return h('option', { value: this.value, disabled: this.disabled }, this.label) },
})

async function flushUi(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

// O-8 / F8-1: the approval member surfaces follow the shell locale (useLocale); this suite asserts
// their zh-CN copy, so pin zh-CN before every test (a describe that needs English sets it itself).
beforeEach(() => {
  useLocale().setLocale('zh-CN')
})

describe('ApprovalUserPicker', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    searchSpy.mockReset()
    searchSpy.mockResolvedValue([])
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    vi.useRealTimers()
  })

  async function mountPicker(props: Record<string, unknown> = {}, nativeSelect = false) {
    const events: {
      'update:modelValue': unknown[]
      'update:multipleModelValue': unknown[]
      select: unknown[]
    } = {
      'update:modelValue': [],
      'update:multipleModelValue': [],
      select: [],
    }
    const Host = defineComponent({
      setup() {
        return () =>
          h(ApprovalUserPicker, {
            ...props,
            'onUpdate:modelValue': (value: unknown) => events['update:modelValue'].push(value),
            'onUpdate:multipleModelValue': (value: unknown) =>
              events['update:multipleModelValue'].push(value),
            onSelect: (option: unknown) => events.select.push(option),
          })
      },
    })
    app = createApp(Host)
    const components = nativeSelect ? await import('element-plus') : { ElSelect, ElOption }
    app.component('ElSelect', components.ElSelect)
    app.component('ElOption', components.ElOption)
    app.mount(container!)
    await flushUi()
    return events
  }

  it('renders with the canonical testid and shows the returned options on mount (eager empty-query search)', async () => {
    searchSpy.mockResolvedValue([
      { id: 'u1', name: 'Alice', email: 'a@x.io' },
      { id: 'u2', name: 'Bob', email: '' },
    ])
    await mountPicker()

    expect(container!.querySelector('[data-testid="approval-user-picker"]')).toBeTruthy()
    expect(searchSpy).toHaveBeenCalledWith('')
    const options = Array.from(container!.querySelectorAll('option'))
    expect(options.map((o) => o.textContent)).toEqual(['Alice · a@x.io', 'Bob'])
  })

  it('debounces remote-method (~300ms): rapid typing fires exactly one search, for the LAST query', async () => {
    vi.useFakeTimers()
    await mountPicker()
    searchSpy.mockClear() // drop the mount-time eager call; this test is about the typed path

    const input = container!.querySelector('[data-testid="stub-query-input"]') as HTMLInputElement
    input.value = 'a'
    input.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(100)
    input.value = 'al'
    input.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(100)
    input.value = 'ali'
    input.dispatchEvent(new Event('input'))

    // Still inside the 300ms settle window since the last keystroke — no search yet.
    await vi.advanceTimersByTimeAsync(200)
    expect(searchSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(150)
    expect(searchSpy).toHaveBeenCalledTimes(1)
    expect(searchSpy).toHaveBeenCalledWith('ali')
  })

  function typeQuery(query: string): void {
    const input = container!.querySelector<HTMLInputElement>('[data-testid="stub-query-input"]')!
    input.value = query
    input.dispatchEvent(new Event('input'))
  }

  function labels(): (string | null)[] {
    return Array.from(container!.querySelectorAll('option'), (option) => option.textContent)
  }

  function pendingSearch() {
    type User = { id: string, name: string, email: string }
    let resolve!: (users: User[]) => void
    let reject!: () => void
    searchSpy.mockReturnValueOnce(new Promise<User[]>((accept, fail) => {
      resolve = accept
      reject = fail
    }))
    return { resolve, reject }
  }

  it.each(['success', 'failure'])('keeps the latest pinyin match after an older %s', async (outcome) => {
    vi.useFakeTimers()
    await mountPicker()
    const older = pendingSearch()
    typeQuery('zh')
    await vi.advanceTimersByTimeAsync(300)
    const latest = pendingSearch()
    typeQuery('ls')
    await vi.advanceTimersByTimeAsync(300)
    latest.resolve([{ id: 'li', name: '李四', email: '' }])
    await flushUi()
    expect(labels()).toEqual(['李四'])

    if (outcome === 'success') older.resolve([{ id: 'zhang', name: '张三', email: '' }])
    else older.reject()
    await flushUi()
    expect(labels()).toEqual(['李四'])
  })

  it('invalidates the previous page on the real Element Plus input event before its debounce', async () => {
    vi.useFakeTimers()
    const older = pendingSearch()
    await mountPicker({}, true)
    const input = container!.querySelector<HTMLInputElement>('input[role="combobox"]')!
    input.value = 'ls'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    older.resolve([{ id: 'formerly', name: '张三', email: '' }])
    await flushUi()
    expect(document.body.textContent).not.toContain('张三')
    expect(searchSpy.mock.calls).toEqual([['']])

    searchSpy.mockResolvedValueOnce([{ id: 'current', name: '李四', email: '' }])
    await vi.advanceTimersByTimeAsync(300)
    expect(searchSpy.mock.calls).toEqual([[''], ['ls']])
    expect(document.body.textContent).toContain('李四')
  })

  it('clearing a query immediately invalidates the pending search during debounce', async () => {
    vi.useFakeTimers()
    await mountPicker()
    const older = pendingSearch()
    typeQuery('zhangsan')
    await vi.advanceTimersByTimeAsync(300)
    typeQuery('')
    older.resolve([{ id: 'zhang', name: '张三', email: '' }])
    await flushUi()
    expect(labels()).toEqual([])
    expect(container!.querySelector('[data-el-select-stub]')?.getAttribute('data-loading')).toBe('true')

    searchSpy.mockResolvedValueOnce([{ id: 'first', name: '首页成员', email: '' }])
    await vi.advanceTimersByTimeAsync(300)
    expect(searchSpy.mock.calls).toEqual([[''], ['zhangsan'], ['']])
    expect(labels()).toEqual(['首页成员'])
  })

  it('closes a pending debounce and ignores the previous open session after reopening', async () => {
    vi.useFakeTimers()
    const older = pendingSearch()
    await mountPicker()
    typeQuery('zh')
    container!.querySelector<HTMLButtonElement>('[data-close]')!.click()
    searchSpy.mockResolvedValueOnce([{ id: 'current', name: '新成员', email: '' }])
    container!.querySelector<HTMLButtonElement>('[data-open]')!.click()
    await flushUi()
    older.resolve([{ id: 'former', name: '旧成员', email: '' }])
    await vi.advanceTimersByTimeAsync(300)
    expect(searchSpy.mock.calls).toEqual([[''], ['']])
    expect(labels()).toEqual(['新成员'])
  })

  it('discards an old organization response before a storage event and clears completed hits on a session switch', async () => {
    vi.useFakeTimers()
    const storedToken = localStorage.getItem('auth_token')
    const priorOrg = localStorage.getItem('tenantId')
    try {
      localStorage.setItem('auth_token', 'picker-session-a')
      localStorage.setItem('tenantId', 'picker-org-a')
      const oldOrg = pendingSearch()
      await mountPicker()
      localStorage.setItem('tenantId', 'picker-org-b')
      oldOrg.resolve([{ id: 'former', name: '旧企业成员', email: '' }])
      await flushUi()
      expect(labels()).toEqual([])

      searchSpy.mockResolvedValueOnce([{ id: 'current', name: '当前企业成员', email: '' }])
      typeQuery('dq')
      await vi.advanceTimersByTimeAsync(300)
      expect(labels()).toEqual(['当前企业成员'])
      localStorage.setItem('tenantId', 'picker-org-c')
      window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
      await flushUi()
      expect(labels()).toEqual([])

      typeQuery('dq')
      localStorage.setItem('tenantId', 'picker-org-d')
      await vi.advanceTimersByTimeAsync(300)
      expect(searchSpy.mock.calls).toEqual([[''], ['dq']])

      searchSpy.mockResolvedValueOnce([{ id: 'last', name: '本次会话成员', email: '' }])
      typeQuery('bc')
      await vi.advanceTimersByTimeAsync(300)
      expect(labels()).toEqual(['本次会话成员'])
      localStorage.setItem('auth_token', 'picker-session-b')
      notifyAuthPrincipalChange()
      await flushUi()
      expect(labels()).toEqual([])
    } finally {
      if (storedToken === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', storedToken)
      if (priorOrg === null) localStorage.removeItem('tenantId')
      else localStorage.setItem('tenantId', priorOrg)
    }
  })

  it('selecting an option emits the id via update:modelValue and the full option via select', async () => {
    searchSpy.mockResolvedValue([{ id: 'u1', name: 'Alice', email: 'a@x.io' }])
    const events = await mountPicker()

    const select = container!.querySelector('[data-testid="stub-select"]') as HTMLSelectElement
    select.value = 'u1'
    select.dispatchEvent(new Event('change'))
    await flushUi()

    expect(events['update:modelValue']).toEqual(['u1'])
    expect(events.select).toEqual([{ id: 'u1', name: 'Alice', email: 'a@x.io' }])
  })

  it('multi-select emits the complete id array through its typed multi event and carries the max limit', async () => {
    searchSpy.mockResolvedValue([
      { id: 'u1', name: 'Alice', email: '' },
      { id: 'u2', name: 'Bob', email: '' },
    ])
    const events = await mountPicker({
      modelValue: ['u1'],
      multiple: true,
      maxSelections: 2,
    })

    const select = container!.querySelector('[data-testid="stub-select"]') as HTMLSelectElement
    expect(select.multiple).toBe(true)
    expect(select.dataset.multipleLimit).toBe('2')
    for (const option of Array.from(select.options)) {
      option.selected = option.value === 'u1' || option.value === 'u2'
    }
    select.dispatchEvent(new Event('change'))
    await flushUi()

    expect(events['update:multipleModelValue']).toEqual([['u1', 'u2']])
    expect(events['update:modelValue']).toEqual([])
    expect(events.select).toEqual([null])
  })

  it('excluded requester ids are disabled while a selected id remains usable', async () => {
    searchSpy.mockResolvedValue([
      { id: 'requester-1', name: '申请人', email: '' },
      { id: 'u2', name: '审批人', email: '' },
    ])
    await mountPicker({
      modelValue: ['u2'],
      multiple: true,
      excludedUserIds: ['requester-1'],
    })

    const options = Array.from(container!.querySelectorAll('option')) as HTMLOptionElement[]
    expect(options.find((option) => option.value === 'requester-1')?.disabled).toBe(true)
    expect(options.find((option) => option.value === 'u2')?.disabled).toBe(false)
  })

  it('keeps an excluded requester disabled when a restored draft already selected it', async () => {
    searchSpy.mockResolvedValue([
      { id: 'requester-1', name: '申请人', email: '' },
    ])
    await mountPicker({
      modelValue: ['requester-1'],
      multiple: true,
      excludedUserIds: ['requester-1'],
    })

    const option = container!.querySelector('option') as HTMLOptionElement
    expect(option.value).toBe('requester-1')
    expect(option.disabled).toBe(true)
  })

  it('unresolved initial multi selections stay values-free and distinguishable', async () => {
    searchSpy.mockResolvedValue([])
    await mountPicker({
      modelValue: ['opaque-a', 'opaque-b'],
      multiple: true,
      initialOptions: [
        { id: 'opaque-a', name: '', email: '' },
        { id: 'opaque-b', name: '', email: '' },
      ],
    })

    const options = Array.from(container!.querySelectorAll('option')) as HTMLOptionElement[]
    expect(options.map((option) => option.textContent)).toEqual(['成员 1', '成员 2'])
    expect(options.map((option) => option.textContent).join('|')).not.toContain('opaque-')
    expect(options.every((option) => option.disabled === false)).toBe(true)
  })

  it('api failure degrades to empty options — no throw, no crash', async () => {
    searchSpy.mockRejectedValue(new Error('boom'))

    await expect(mountPicker()).resolves.toBeTruthy()
    expect(container!.querySelectorAll('option').length).toBe(0)
    expect(container!.querySelector('[data-testid="approval-user-picker"]')).toBeTruthy()
  })

  it('initialOption stays visible until a fetched page includes a matching id', async () => {
    searchSpy.mockResolvedValue([{ id: 'u9', name: 'Nina', email: '' }])
    await mountPicker({ initialOption: { id: 'u-preset', name: 'Preset Person', email: '' } })

    let labels = Array.from(container!.querySelectorAll('option')).map((o) => o.textContent)
    expect(labels).toEqual(['Preset Person', 'Nina'])

    // Once a fetched page DOES include the same id, the fetched (authoritative) entry wins —
    // no duplicate option for that id.
    searchSpy.mockResolvedValue([{ id: 'u-preset', name: 'Real Name', email: 'real@x.io' }])
    const input = container!.querySelector('[data-testid="stub-query-input"]') as HTMLInputElement
    input.value = 'preset'
    input.dispatchEvent(new Event('input'))
    await new Promise((resolve) => setTimeout(resolve, 320))
    await flushUi()

    labels = Array.from(container!.querySelectorAll('option')).map((o) => o.textContent)
    expect(labels).toEqual(['Real Name · real@x.io'])
  })

  // Discriminating negative (raw-id-exposure-fix follow-up, 20260819): `optionLabel()` used to
  // fall back to the raw `option.id` whenever `option.name` was blank/absent -- the exact shape
  // `searchApprovalDirectoryUsers` (api.ts) produces for a real backend directory record with a
  // missing/non-string `name` (defaulted to `''`, not omitted, and not filtered out). Component-
  // level coverage of the SAME defect the site-level `approval-e2e-lifecycle.spec.ts` negatives
  // (加签/转交 dropdowns) exercise through ApprovalDetailView's wiring.
  it('a directory user with no name never renders the raw id as option text (discriminating negative)', async () => {
    searchSpy.mockResolvedValue([
      { id: 'u1', name: 'Alice', email: 'a@x.io' },
      { id: 'user_9', name: '', email: '' },
    ])
    await mountPicker()

    const options = Array.from(container!.querySelectorAll('option'))
    const labels = options.map((o) => o.textContent)
    expect(labels).toEqual(['Alice · a@x.io', '成员 2'])
    expect(labels.join('|')).not.toContain('user_9')
    // The option VALUE (the real submit payload) is unaffected -- only the visible TEXT changed.
    expect(options.map((o) => o.value)).toEqual(['u1', 'user_9'])
  })

  // Distinguishability: two nameless directory users must not collapse into one indistinguishable
  // label -- an admin picking between them needs to be able to tell them apart.
  it('two nameless directory users get mutually distinguishable ordinal labels', async () => {
    searchSpy.mockResolvedValue([
      { id: 'user_9', name: '', email: '' },
      { id: 'user_42', name: '', email: '' },
    ])
    await mountPicker()

    const labels = Array.from(container!.querySelectorAll('option')).map((o) => o.textContent)
    expect(labels).toEqual(['成员 1', '成员 2'])
    expect(new Set(labels).size).toBe(2)
  })

  // member-display-identity (2026-08-19) — owner directive: this picker backs FLOW-CHANGING
  // selections (transfer/add-sign/fill-form-user/delegatee), so an unidentifiable directory entry
  // must be more than relabelled -- it must be unselectable.
  it('a directory user with no name is rendered DISABLED (cannot be selected for a flow-changing action)', async () => {
    searchSpy.mockResolvedValue([
      { id: 'u1', name: 'Alice', email: 'a@x.io' },
      { id: 'user_9', name: '', email: '' },
    ])
    await mountPicker()

    const options = Array.from(container!.querySelectorAll('option')) as HTMLOptionElement[]
    const alice = options.find((o) => o.value === 'u1')!
    const nameless = options.find((o) => o.value === 'user_9')!
    expect(alice.disabled, 'a resolved (named) option must stay selectable').toBe(false)
    expect(nameless.disabled, 'an unresolvable option must be disabled').toBe(true)
  })

  // POSITIVE CONTROL for the disabled-state test above: proves it is name-selected, not "every
  // option is disabled" -- two named options both stay selectable.
  it('POSITIVE CONTROL: every option with a real name stays selectable (not disabled)', async () => {
    searchSpy.mockResolvedValue([
      { id: 'u1', name: 'Alice', email: 'a@x.io' },
      { id: 'u2', name: 'Bob', email: '' },
    ])
    await mountPicker()

    const options = Array.from(container!.querySelectorAll('option')) as HTMLOptionElement[]
    expect(options).toHaveLength(2)
    for (const option of options) expect(option.disabled).toBe(false)
  })

  // The field must never reject its OWN current selection as unidentifiable, even if that
  // selection's `initialOption` carries no name (a preselected id whose display name genuinely
  // could not be recovered) -- otherwise a form field would appear to invalidate its own value.
  it('the CURRENT modelValue is never rendered disabled, even if its initialOption has no name', async () => {
    searchSpy.mockResolvedValue([])
    await mountPicker({ modelValue: 'u-preset', initialOption: { id: 'u-preset', name: '', email: '' } })

    const option = container!.querySelector('option') as HTMLOptionElement
    expect(option.value).toBe('u-preset')
    expect(option.disabled).toBe(false)
  })
})
