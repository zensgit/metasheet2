import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import type { AssistantModel, AssistantModelAdmin } from '../src/multitable/api/assistantModelCenter'
import { apiFetch } from '../src/utils/api'

const locale = ref('zh-CN')
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale }) }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

const path = '/api/multitable/business-assistant/model-center'
const api = vi.mocked(apiFetch)
const initial = {
  defaultModel: 'deepseek-495', quickModel: null, chatModel: null, fallbackModel: null, dailyTokens: null, weeklyTokens: null,
}
const deepseek: AssistantModel = {
  id: 'deepseek-495', label: 'DeepSeek · 495', provider: 'deepseek', model: 'deepseek-test',
  quick: true, chat: true, ready: true, reason: null,
}
const defaults: AssistantModelAdmin = {
  canManage: true, revision: 'initial', updatedAt: null, settings: initial, chatLabel: deepseek.label,
  chatFallbackLabel: null, limits: { dailyTokens: 5000, weeklyTokens: 20000 },
  models: [
    deepseek,
    { ...deepseek, id: 'qian-local', label: '本地', provider: 'local', model: 'qian-local-v1', chat: false },
    { ...deepseek, id: 'kimi', label: 'Kimi', provider: 'kimi', model: 'test-kimi', quick: false },
    { ...deepseek, id: 'openai', provider: 'openai', label: 'OpenAI', model: null, ready: false, reason: 'not_configured' },
    { ...deepseek, id: 'grok', provider: 'grok', label: 'Grok', model: null, ready: false, reason: 'blocked' },
  ],
}

const ok = (data: unknown) => Response.json({ ok: true, data })
const fail = (status: number) => Response.json({ ok: false, error: { code: 'FAILED', message: 'private deployment details' } }, { status })
let dispose: (() => void) | undefined

async function mount(data: unknown = defaults) {
  api.mockResolvedValueOnce(ok(data))
  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, {
    scope: {}, projectNo: 'test-project', target: { sheetId: 'test-sheet', viewId: 'test-view' },
  }) })
  document.body.appendChild(root)
  app.mount(root)
  dispose = () => {
    app.unmount()
    root.remove()
  }
  const button = (id: string) => root.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!
  const open = () => button('open-stock-prep-assistant').click()
  const click = async (name: string) => {
    const item = [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
    expect(item).toBeDefined()
    item!.click()
    await nextTick()
  }
  const select = (name: string) => root.querySelector<HTMLSelectElement>('select[name="' + name + '"]')!
  const choose = async (name: string, id: string) => {
    const el = select(name)
    el.value = id
    el.dispatchEvent(new Event('change'))
    await nextTick()
  }
  const set = async (name: string, value: string) => {
    const el = root.querySelector<HTMLInputElement>('input[name="' + name + '"]')!
    el.value = value
    el.dispatchEvent(new Event('input'))
    await nextTick()
  }
  const submit = () => root.querySelector<HTMLButtonElement>('button[type=submit]')!
  open()
  await nextTick()
  return { root, button, open, click, choose, select, set, submit }
}

const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 })
async function admin(data: AssistantModelAdmin = defaults) {
  const ui = await mount(data)
  await until(() => expect(ui.button('qian-open-model-center')).toBeTruthy())
  ui.button('qian-open-model-center').click()
  await nextTick()
  return ui
}

beforeEach(() => {
  vi.resetAllMocks()
  locale.value = 'zh-CN'
  localStorage.setItem('auth_token', 'synthetic-session')
})
afterEach(() => {
  dispose?.()
  localStorage.removeItem('auth_token')
})

describe('Qian model center', () => {
  it('shows only server-supplied chat labels for non-admins, including a configured fallback', async () => {
    const { root, button, click } = await mount({ ...defaults, canManage: false, chatLabel: 'Kimi', chatFallbackLabel: '备用测试' })
    await until(() => expect(api).toHaveBeenCalledWith(path, expect.objectContaining({ cache: 'no-store', suppressUnauthorizedRedirect: true })))
    await click('通用问答')
    await until(() => expect(root.textContent).toContain('Kimi'))
    expect(root.textContent).toContain('备用测试')
    expect(root.textContent).not.toContain(deepseek.label)
    expect(button('qian-open-model-center')).toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
  })

  it.each([null, { ...defaults, canManage: 'yes' }, { ...defaults, limits: {} }, { ...defaults, models: null }])(
    'denies malformed grants without breaking chat or disclosing details',
    async data => {
      const { root, button, click } = await mount(data)
      await click('通用问答')
      await nextTick()
      expect(button('qian-open-model-center')).toBeNull()
      expect(root.querySelector('textarea')).toBeTruthy()
      expect(root.textContent).not.toContain('OpenAI')
    },
  )

  it('defaults to 495, limits choices by task, and only tests the selected model with its id', async () => {
    const { root, button, select, submit } = await admin()
    expect(select('defaultModel').value).toBe('deepseek-495')
    expect(select('defaultModel').options).toHaveLength(1)
    expect(select('quickModel').textContent).toContain('本地')
    expect(select('quickModel').textContent).not.toContain('Kimi')
    expect(select('chatModel').textContent).not.toContain('本地')
    expect(select('chatModel').textContent).toContain('Kimi')
    expect(select('fallbackModel').textContent).not.toContain('OpenAI')
    expect(select('fallbackModel').textContent).not.toContain('Grok')
    expect(button('qian-test-openai')).toBeNull()
    expect(root.textContent).toContain('等待服务端接入')
    expect(root.textContent).toContain('不可用')
    expect(submit().disabled).toBe(true)
    api.mockResolvedValueOnce(ok({ connected: true, durationMs: 423 }))
    button('qian-test-deepseek-495').click()
    await until(() => expect(root.textContent).toContain('连接成功'))
    expect(root.textContent).toContain('423 ms')
    expect(api.mock.calls[1][0]).toBe(path + '/test')
    expect(api.mock.calls[1][1]?.method).toBe('POST')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ modelId: 'deepseek-495' })
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('does not show a false connection result as successful', async () => {
    const { root, button } = await admin()
    api.mockResolvedValueOnce(ok({ connected: false, durationMs: 100 }))
    button('qian-test-qian-local').click()
    await until(() => expect(root.textContent).toContain('连接失败'))
    expect(root.textContent).not.toContain('连接成功')
  })

  it('stores the revision and chosen routes only on submit, then updates chat labels', async () => {
    const { root, select, choose, click, set, submit } = await admin()
    await choose('quickModel', 'qian-local')
    await choose('chatModel', 'kimi')
    await choose('fallbackModel', 'deepseek-495')
    await set('dailyTokens', '1234')
    expect(api).toHaveBeenCalledTimes(1)
    const settings = { ...initial, quickModel: 'qian-local', chatModel: 'kimi', fallbackModel: 'deepseek-495', dailyTokens: 1234 }
    api.mockResolvedValueOnce(ok({ ...defaults, settings, chatLabel: 'Kimi', chatFallbackLabel: deepseek.label, revision: 'r2' }))
    submit().click()
    await until(() => expect(root.textContent).toContain('配置已保存'))
    expect(api.mock.calls[1][0]).toBe(path)
    expect(api.mock.calls[1][1]?.method).toBe('PUT')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ revision: 'initial', settings })
    expect(select('chatModel').value).toBe('kimi')
    expect(submit().disabled).toBe(true)
    await click('通用问答')
    expect(root.textContent).toContain('Kimi')
    expect(root.textContent).toContain(deepseek.label)
    await click('模型配置中心')
    await click('恢复默认')
    expect(api).toHaveBeenCalledTimes(2)
    api.mockResolvedValueOnce(ok(defaults))
    submit().click()
    await until(() => expect(api).toHaveBeenCalledTimes(3))
    expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({ revision: 'r2', settings: initial })
  })

  it.each(['kimi', 'qian-local'])('rejects duplicate task assignments for a %s fallback', async id => {
    const { root, submit, choose } = await admin()
    await choose('fallbackModel', id)
    expect(submit().disabled).toBe(false)
    await choose(id === 'kimi' ? 'chatModel' : 'quickModel', id)
    expect(root.textContent).toContain('不能与对应的主模型相同')
    expect(submit().disabled).toBe(true)
  })

  it.each(['0', '-2', '1.5', '2e3', '5001'])('rejects daily token value %s before saving', async raw => {
    const { root, set, submit } = await admin()
    await set('dailyTokens', raw)
    expect(root.textContent).toContain('每日上限须为')
    expect(submit().disabled).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('requires weekly >= daily only when both are explicit', async () => {
    const { set, submit } = await admin()
    await set('weeklyTokens', '1000')
    expect(submit().disabled).toBe(false)
    await set('dailyTokens', '1001')
    expect(submit().disabled).toBe(true)
    await set('weeklyTokens', '')
    expect(submit().disabled).toBe(false)
  })

  it('requires manual reload on conflict and never displays server exception contents', async () => {
    const { root, set, submit, click, select } = await admin()
    await set('weeklyTokens', '1234')
    api.mockResolvedValueOnce(fail(409))
    submit().click()
    await until(() => expect(root.textContent).toContain('配置已变更'))
    expect(root.textContent).not.toContain('private deployment details')
    expect(submit().disabled).toBe(true)
    expect(api).toHaveBeenCalledTimes(2)
    api.mockResolvedValueOnce(ok({ ...defaults, settings: { ...initial, quickModel: 'qian-local' } }))
    await click('放弃修改并刷新')
    await until(() => expect(select('quickModel').value).toBe('qian-local'))
    expect(api.mock.calls[2][0]).toBe(path)
    expect(api.mock.calls[2][1]?.method).toBeUndefined()
  })

  it('drops admin state when permission is lost', async () => {
    const { root, button } = await admin()
    api.mockResolvedValueOnce(fail(403))
    button('qian-test-qian-local').click()
    await until(() => expect(root.textContent).toContain('权限已变更'))
    expect(button('qian-open-model-center')).toBeNull()
    expect(root.querySelector('select')).toBeNull()
  })

  it('discards a model test result on session switch', async () => {
    const { root, button } = await admin()
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    button('qian-test-qian-local').click()
    await until(() => expect(api).toHaveBeenCalledTimes(2))
    localStorage.setItem('auth_token', 'synthetic-next-session')
    notifyAuthPrincipalChange()
    await until(() => expect(button('qian-open-model-center')).toBeNull())
    expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true)
    finish(ok({ connected: true, durationMs: 12 }))
    await nextTick()
    expect(root.textContent).not.toContain('连接成功')
  })

  it('renders localized controls and cancels an in-flight read on close', async () => {
    locale.value = 'en-US'
    const { root, click, open, button } = await admin()
    expect(root.textContent).toContain('Model connections')
    expect(root.textContent).toContain('Quick queries')
    await click('Close')
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    open()
    await nextTick()
    await click('Close')
    expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true)
    finish(ok(defaults))
    api.mockResolvedValueOnce(ok({ canManage: false, chatLabel: deepseek.label, chatFallbackLabel: null }))
    open()
    await nextTick()
    expect(button('qian-open-model-center')).toBeNull()
  })
})
