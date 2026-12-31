import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'

const choice = ref<'zh-CN' | 'en' | null>(null)
const state = ref<'idle' | 'loading' | 'ready' | 'saving' | 'load-error' | 'save-error'>('ready')
const isZh = ref(false)
let user: Record<string, unknown> | null = { name: 'Alex Chen', email: 'alex@example.test' }
const save = vi.fn<(value: 'zh-CN' | 'en' | null) => Promise<boolean>>()
const refresh = vi.fn<() => Promise<void>>()
const bootstrapSession = vi.fn()
const accountDisplayChange = ref(0)

vi.mock('../src/composables/useAccountLocale', () => ({ useAccountLocale: () => ({ choice, state, save, refresh }) }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh }) }))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({ getCurrentUser: () => user, accountDisplayChange, bootstrapSession }) }))

async function flush() { await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick() }

describe('AccountProfileView', () => {
  let app: App
  let root: HTMLDivElement
  beforeEach(async () => {
    choice.value = null
    state.value = 'ready'
    isZh.value = false
    user = { name: 'Alex Chen', email: 'alex@example.test' }
    save.mockReset().mockResolvedValue(true)
    refresh.mockReset().mockResolvedValue(undefined)
    bootstrapSession.mockReset().mockResolvedValue({ ok: true })
    root = document.createElement('div')
    document.body.append(root)
    const component = (await import('../src/views/AccountProfileView.vue')).default
    app = createApp(component)
    app.mount(root)
    await flush()
  })
  afterEach(() => { app?.unmount(); root?.remove() })

  const select = () => document.querySelector('select') as HTMLSelectElement
  const button = (name: string) => Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === name) as HTMLButtonElement
  async function choose(value: string) { select().value = value; select().dispatchEvent(new Event('change', { bubbles: true })); await flush() }

  it('shows the current account and saves an explicit choice even when it matches the browser language', async () => {
    expect(root.textContent).toContain('Alex Chen')
    expect(root.textContent).toContain('alex@example.test')
    expect(Array.from(select().options).map((option) => option.value)).toEqual(['browser', 'zh-CN', 'en'])
    await choose('en')
    button('Save changes').click()
    await flush()
    expect(save).toHaveBeenCalledWith('en')
  })

  it('saves follow browser as null', async () => {
    choice.value = 'zh-CN'
    await flush()
    await choose('browser')
    button('Save changes').click()
    await flush()
    expect(save).toHaveBeenCalledWith(null)
  })

  it('retains the pending selection on failed save and offers a retry without a success message', async () => {
    save.mockImplementation(async () => { state.value = 'save-error'; return false })
    await choose('zh-CN')
    button('Save changes').click()
    await flush()
    expect(select().value).toBe('zh-CN')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('could not be saved')
    expect(root.textContent).not.toContain('Changes saved')
    button('Save changes').click()
    await flush()
    expect(save).toHaveBeenCalledTimes(2)
    await choose('browser')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(button('Save changes').disabled).toBe(true)
  })

  it('blocks editing on load failure and retries the read', async () => {
    state.value = 'load-error'
    await flush()
    expect(select().disabled).toBe(true)
    button('Try again').click()
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()
  })

  it('clears a pending choice and success feedback when the session changes', async () => {
    await choose('en')
    button('Save changes').click()
    await flush()
    expect(root.textContent).toContain('Changes saved')
    await choose('zh-CN')
    user = null
    choice.value = null
    state.value = 'idle'
    await flush()
    expect(select().value).toBe('browser')
    expect(select().disabled).toBe(true)
    expect(root.textContent).not.toContain('Alex Chen')
    expect(root.textContent).not.toContain('Changes saved')
  })

  it('loads the new account name if another tab switches accounts on the open profile', async () => {
    expect(bootstrapSession).not.toHaveBeenCalled()
    user = null
    bootstrapSession.mockImplementationOnce(async () => {
      await Promise.resolve()
      user = { name: 'Sam Jones' }
      accountDisplayChange.value++
      return { ok: true }
    })
    state.value = 'idle'
    state.value = 'loading'
    state.value = 'ready'
    await flush()
    expect(bootstrapSession).toHaveBeenCalledWith(false, { keepSessionOnFailure: true })
    expect(root.textContent).toContain('Sam Jones')
    expect(root.textContent).not.toContain('Alex Chen')
  })

  it('does not carry a draft across a storage reset when neither account has a choice', async () => {
    await choose('zh-CN')
    state.value = 'idle'
    state.value = 'loading'
    state.value = 'ready'
    await flush()
    expect(select().value).toBe('browser')
    expect(button('Save changes').disabled).toBe(true)
  })

  it('uses Chinese labels when the confirmed interface language is Chinese', async () => {
    isZh.value = true
    await flush()
    expect(root.textContent).toContain('个人资料')
    expect(root.textContent).toContain('跟随浏览器')
    expect(root.textContent).toContain('保存更改')
  })
})
