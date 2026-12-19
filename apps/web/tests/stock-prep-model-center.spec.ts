import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import type { AssistantModel, AssistantModelAdmin } from '../src/multitable/api/assistantModelCenter'
import { apiFetch } from '../src/utils/api'

const locale = ref('zh-CN')
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale }) }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({
  readStockPreparationProjectBoard: async () => ({
    projectNo: 'test-project', tenantId: 'test-tenant', pullTargetReady: true, assistantEnabled: true,
    fillTarget: { sheetId: 'test-sheet', viewId: 'test-view' },
  }),
}))

const path = '/api/multitable/business-assistant/model-center'
const api = vi.mocked(apiFetch)
const initial = {
  defaultModel: 'none', quickModel: null, chatModel: null, fallbackModel: null, dailyTokens: null, weeklyTokens: null,
}
const testBridge: AssistantModel = {
  id: 'qian-chat', label: '本地试用模型', provider: 'local', model: 'qian-chat-v1',
  quick: true, chat: true, ready: true, reason: null,
}
const grants = { history: false, results: false, details: false }
const internal = { ...grants, baseUrl: 'https://fixture.invalid/v1', timeoutSeconds: 60, hasKey: true, scope: 'private' } as const
const defaults: AssistantModelAdmin = {
  canManage: true, revision: 'initial', updatedAt: null, settings: initial, chatLabel: testBridge.label,
  managementScope: 'organization', testOwner: true, chatEnabled: true, cloudChat: false,
  cloudQuick: false, quickLabel: '—', cloudHistory: false, cloudResults: false, cloudDetails: false,
  chatFallbackLabel: null, limits: { dailyTokens: 5000, weeklyTokens: 20000 },
  models: [
    testBridge,
    { ...testBridge, id: 'qian-local', label: '本地', provider: 'local', model: 'qian-local-v1', chat: false },
    { ...testBridge, id: 'chat-only', label: '试用模型甲', provider: 'custom', model: 'test-chat-only', quick: false, custom: internal },
    { ...testBridge, id: 'private-fast', label: '企业本地', model: 'private-fast', chat: false, custom: internal },
    { ...testBridge, id: 'backup', label: '企业备用', model: 'private-backup', custom: internal },
    { ...testBridge, id: 'openai', provider: 'custom', label: 'OpenAI', model: null, ready: false, reason: 'not_configured' },
    { ...testBridge, id: 'blocked-model', provider: 'custom', label: '停用模型乙', model: 'test-blocked-model', ready: false, reason: 'blocked', custom: internal },
  ],
}

const ok = (data: unknown) => Response.json({ ok: true, data })
const fail = (status: number) => Response.json({ ok: false, error: { code: 'FAILED', message: 'private deployment details' } }, { status })
let dispose: (() => void) | undefined

async function mount(data: unknown = defaults) {
  api.mockReturnValueOnce(data instanceof Promise ? data : Promise.resolve(ok(data)))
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
  it.each(['local', 'public', 'unavailable'])('preserves the first draft until %s model settings settle', async mode => {
    let finish!: (value: Response) => void
    const { root, click, submit } = await mount(new Promise<Response>(resolve => { finish = resolve }))
    await click('通用问答')
    const input = root.querySelector('textarea')!
    expect(input.readOnly).toBe(false)
    input.value = '第一问'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(submit().disabled).toBe(true)
    expect(root.textContent).toContain('正在加载模型配置')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()
    expect(api).toHaveBeenCalledTimes(1)
    const cloud = mode === 'public'
    const cloudModelId = 'a'.repeat(64)
    finish(mode === 'unavailable' ? fail(404) : ok({
      ...defaults, canManage: false, cloudChat: cloud, cloudModelId, cloudHost: 'fixture.invalid',
    }))
    await until(() => expect(root.textContent).not.toContain('正在加载模型配置'))
    expect(input.value).toBe('第一问')
    expect(api).toHaveBeenCalledTimes(1)
    if (cloud) {
      expect(submit().disabled).toBe(true)
      root.querySelector<HTMLInputElement>('input[type=checkbox]')!.click()
      await nextTick()
    }
    expect(submit().disabled).toBe(false)
    api.mockResolvedValueOnce(ok({ available: true, answer: '首条回复' }))
    await click('发送')
    await until(() => expect(root.textContent).toContain('首条回复'))
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
      question: '第一问', history: [], ...(cloud ? { cloudConsent: true, cloudModelId } : {}),
    })
  })

  it('shows only server-supplied chat labels for non-admins, including a configured fallback', async () => {
    const { root, button, click } = await mount({ ...defaults, canManage: false, chatLabel: '试用模型甲', chatFallbackLabel: '备用测试' })
    await until(() => expect(api).toHaveBeenCalledWith(path, expect.objectContaining({ cache: 'no-store', suppressUnauthorizedRedirect: true })))
    await click('通用问答')
    await until(() => expect(root.textContent).toContain('试用模型甲'))
    expect(root.textContent).toContain('备用测试')
    expect(root.textContent).not.toContain(testBridge.label)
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

  it('keeps the tester bridge out of assignments, limits choices by task and tests only the selected id', async () => {
    const { root, button, select, submit } = await admin()
    expect(select('defaultModel').value).toBe('none')
    expect([...select('defaultModel').options].map(o => o.value)).toEqual(['none', 'chat-only', 'private-fast', 'backup'])
    expect(select('quickModel').textContent).toContain('本地')
    expect(select('quickModel').textContent).not.toContain('试用模型甲')
    expect(select('chatModel').textContent).not.toContain('本地')
    expect(select('chatModel').textContent).toContain('试用模型甲')
    expect(select('fallbackModel').textContent).not.toContain('OpenAI')
    expect(select('fallbackModel').textContent).not.toContain('停用模型乙')
    expect(button('qian-test-openai')).toBeNull()
    expect(root.textContent).not.toContain('等待服务端接入')
    expect(root.textContent).toContain('个人专属试用')
    expect(select('fallbackModel').textContent).not.toContain('本地试用模型')
    expect(root.textContent).toContain('不可用')
    expect(submit().disabled).toBe(true)
    api.mockResolvedValueOnce(ok({ connected: true, durationMs: 423 }))
    button('qian-test-qian-chat').click()
    await until(() => expect(root.textContent).toContain('连接成功'))
    expect(root.textContent).toContain('423 ms')
    expect(api.mock.calls[1][0]).toBe(path + '/test')
    expect(api.mock.calls[1][1]?.method).toBe('POST')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ modelId: 'qian-chat' })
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
    await choose('quickModel', 'private-fast')
    await choose('chatModel', 'chat-only')
    await choose('fallbackModel', 'backup')
    await set('dailyTokens', '1234')
    expect(api).toHaveBeenCalledTimes(1)
    const settings = { ...initial, quickModel: 'private-fast', chatModel: 'chat-only', fallbackModel: 'backup', dailyTokens: 1234 }
    api.mockResolvedValueOnce(ok({ ...defaults, settings, chatLabel: '试用模型甲', chatFallbackLabel: '企业备用', revision: 'r2' }))
    submit().click()
    await until(() => expect(root.textContent).toContain('配置已保存'))
    expect(api.mock.calls[1][0]).toBe(path)
    expect(api.mock.calls[1][1]?.method).toBe('PUT')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ revision: 'initial', settings })
    expect(select('chatModel').value).toBe('chat-only')
    expect(submit().disabled).toBe(true)
    await click('通用问答')
    expect(root.textContent).toContain('试用模型甲')
    expect(root.textContent).toContain('企业备用')
    await click('模型配置中心')
    await click('恢复默认')
    expect(root.textContent).not.toContain('首次保存后')
    expect(root.textContent).toContain('保留连接，不会重新启用原有的本地模型')
    expect(api).toHaveBeenCalledTimes(2)
    api.mockResolvedValueOnce(ok(defaults))
    submit().click()
    await until(() => expect(api).toHaveBeenCalledTimes(3))
    expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({ revision: 'r2', settings: initial })
  })

  it.each(['chat-only', 'private-fast'])('rejects duplicate task assignments for a %s fallback', async id => {
    const { root, submit, choose } = await admin()
    await choose('fallbackModel', id)
    expect(submit().disabled).toBe(false)
    await choose(id === 'chat-only' ? 'chatModel' : 'quickModel', id)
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
    api.mockResolvedValueOnce(ok({ ...defaults, settings: { ...initial, quickModel: 'private-fast' } }))
    await click('放弃修改并刷新')
    await until(() => expect(select('quickModel').value).toBe('private-fast'))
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
    expect(root.textContent).toContain('Organization model connections')
    expect(root.textContent).toContain('Quick queries')
    await click('Close')
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    open()
    await nextTick()
    await click('Close')
    expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true)
    finish(ok(defaults))
    api.mockResolvedValueOnce(ok({ canManage: false, chatLabel: testBridge.label, chatFallbackLabel: null }))
    open()
    await nextTick()
    expect(button('qian-open-model-center')).toBeNull()
  })
})

const enterprise: AssistantModelAdmin = {
  ...defaults, models: [], testOwner: false, chatEnabled: false, chatLabel: '—',
}
const custom: AssistantModel = {
  id: 'custom-a', label: '采购助理', model: 'fixture-a', provider: 'custom',
  chat: true, quick: false, ready: true, reason: null, custom: internal,
}
const inputProfile = {
  ...grants,
  label: custom.label, baseUrl: internal.baseUrl, model: custom.model, quick: false, chat: true, timeoutSeconds: 60,
}
const check = (root: HTMLElement, name: string) => root.querySelector<HTMLInputElement>('input[name="' + name + '"]')!
const secret = (root: HTMLElement) => root.querySelector<HTMLInputElement>('input[type=password]')!

describe('organization OpenAI-compatible models', () => {
  it('starts with no model or preinstalled provider list and allows admins to configure from chat', async () => {
    const { root, select, click, button } = await admin({ ...enterprise, models: [testBridge, defaults.models[1], defaults.models[5]] })
    expect(root.textContent).toContain('尚未配置企业模型')
    expect(root.textContent).not.toMatch(/本地试用模型|OpenAI ·|停用模型乙|试用模型甲|qian-local/)
    expect(button('qian-test-qian-chat')).toBeNull()
    expect(select('defaultModel').value).toBe('none')
    await click('通用问答')
    expect(root.textContent).toContain('还没有可用的问答模型')
    expect(root.querySelector('textarea')).toBeNull()
    await click('去配置模型')
    expect(button('qian-add-model')).toBeTruthy()
  })

  it('does not offer profile control or chat to an ordinary user without a model', async () => {
    const { root, click } = await mount({ ...enterprise, canManage: false })
    await click('通用问答')
    await until(() => expect(root.textContent).toContain('请联系本企业管理员配置模型'))
    expect(root.querySelector('textarea')).toBeNull()
    expect(root.querySelector('[data-testid="qian-open-model-center"]')).toBeNull()
    await click('看板查询')
    expect(root.textContent).toContain('常用问题')
  })

  it('posts a masked, write-only key once, clears the input immediately and leaves assignments unchanged', async () => {
    const { root, click, set, submit, select } = await admin(enterprise)
    await click('添加模型')
    await set('label', custom.label)
    await set('baseUrl', internal.baseUrl)
    await set('model', custom.model!)
    const box = secret(root)
    expect(box.autocomplete).toBe('new-password')
    submit().click()
    await nextTick()
    expect(root.textContent).toContain('请填写 API Key')
    expect(api).toHaveBeenCalledTimes(1)
    box.value = 'synthetic-one-time'
    submit().click()
    await nextTick()
    expect(root.textContent).toContain('请核对服务地址并确认企业授权')
    expect(api).toHaveBeenCalledTimes(1)
    check(root, 'cloudAuthorized').click()
    await nextTick()
    let finish!: (res: Response) => void
    api.mockImplementationOnce(() => new Promise(res => { finish = res }))
    submit().click()
    expect(box.value).toBe('')
    expect(root.innerHTML).not.toContain('synthetic-one-time')
    expect(api.mock.calls[1][0]).toBe(path + '/models')
    expect(api.mock.calls[1][1]).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error' })
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
      revision: 'initial', ...inputProfile, cloudAuthorized: true, apiKey: 'synthetic-one-time',
    })
    finish(ok({ ...enterprise, revision: 'r2', models: [custom] }))
    await until(() => expect(root.textContent).toContain('模型已保存'))
    expect(select('defaultModel').value).toBe('none')
    expect(select('chatModel').textContent).toContain(custom.label)
    expect(select('quickModel').textContent).not.toContain(custom.label)
    expect(api).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain('synthetic-one-time')
    await click('编辑')
    expect(secret(root).value).toBe('')
    await set('label', '新名称')
    api.mockResolvedValueOnce(ok({ ...enterprise, models: [{ ...custom, label: '新名称' }] }))
    await click('保存模型')
    expect(api.mock.calls[2][0]).toBe(path + '/models/' + custom.id)
    expect(api.mock.calls[2][1]?.method).toBe('PUT')
    expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({ revision: 'r2', ...inputProfile, label: '新名称' })
  })

  it.each([['baseUrl', 'https://changed.invalid/v1'], ['model', 'model-b']])(
    'never carries a stored key across a changed %s', async (name, value) => {
      const { root, set, click } = await admin({ ...enterprise, models: [custom] })
      await click('编辑')
      await set(name, value)
      await click('保存模型')
      expect(api).toHaveBeenCalledTimes(1)
      expect(root.textContent).toContain('请重新输入密钥')
      expect(check(root, 'chat').checked).toBe(false)
      check(root, 'chat').click()
      await nextTick()
      check(root, 'cloudAuthorized')?.click()
      await nextTick()
      secret(root).value = 'synthetic-replacement'
      api.mockResolvedValueOnce(fail(400))
      await click('保存模型')
      await until(() => expect(root.textContent).toContain('请检查模型资料'))
      expect(secret(root).value).toBe('')
      expect(root.innerHTML).not.toMatch(/private deployment|synthetic-replacement/)
    },
  )

  it('never posts credentials to a URL supplied as a profile and rejects credentials in URLs', async () => {
    const { root, set, click } = await admin({ ...enterprise, models: [custom] })
    await click('编辑')
    await set('baseUrl', 'https://test@example.invalid/v1')
    await click('保存模型')
    expect(root.textContent).toContain('请检查服务地址')
    await set('baseUrl', 'https://example.invalid/v1?key=fake')
    await click('保存模型')
    expect(root.textContent).toContain('请检查服务地址')
    expect(api).toHaveBeenCalledTimes(1)
    await set('baseUrl', internal.baseUrl)
    await set('timeoutSeconds', '121')
    await click('保存模型')
    expect(root.textContent).toContain('5 至 120')
  })

  it('accepts an internal HTTP address for server approval and handles stale revisions safely', async () => {
    const { root, click, set } = await admin(enterprise)
    await click('添加模型')
    await set('label', '内网模型')
    await set('baseUrl', 'http://test.internal/v1')
    await set('model', 'fixture-1')
    const box = secret(root)
    box.value = 'synthetic-send'
    api.mockResolvedValueOnce(fail(409))
    await click('保存模型')
    await until(() => expect(root.textContent).toContain('请刷新核对'))
    expect(box.value).toBe('')
    expect(api.mock.calls[1][0]).toBe(path + '/models')
    expect(root.textContent).not.toContain('synthetic-send')
    api.mockResolvedValueOnce(ok(enterprise))
    await click('放弃修改并刷新')
    await until(() => expect(root.querySelector('[data-testid=qian-add-model]:disabled')).toBeNull())
  })

  it('requires explicit confirmation to delete a custom model and sends only the revision', async () => {
    const { root, click } = await admin({ ...enterprise, models: [custom] })
    await click('删除')
    await click('取消')
    await click('删除')
    expect(api).toHaveBeenCalledTimes(1)
    api.mockResolvedValueOnce(ok(enterprise))
    await click('确认删除')
    await until(() => expect(root.textContent).toContain('模型已删除'))
    expect(api.mock.calls[1][0]).toBe(path + '/models/' + custom.id)
    expect(api.mock.calls[1][1]?.method).toBe('DELETE')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ revision: 'initial' })
    expect(root.textContent).not.toContain(custom.label)
  })

  it('prevents editing or deleting assigned models and protects uncommitted changes', async () => {
    const { button, choose, click } = await admin({
      ...enterprise, models: [custom], settings: { ...initial, chatModel: custom.id },
    })
    expect(button('qian-delete-custom-a').disabled).toBe(true)
    expect(button('qian-edit-custom-a').disabled).toBe(true)
    await choose('chatModel', 'none')
    expect(button('qian-add-model').disabled).toBe(true)
    await click('放弃修改')
    expect(button('qian-add-model').disabled).toBe(false)
  })

  it('limits organization profiles to twelve without counting trial models', async () => {
    const models = Array.from({ length: 12 }, (_, i) => ({ ...custom, id: 'custom-' + i, label: '内部' + i }))
    const { button, root } = await admin({ ...defaults, models: [testBridge, ...models] })
    expect(button('qian-add-model').disabled).toBe(true)
    expect(root.textContent).toContain('最多可添加 12 个模型')
    expect(button('qian-edit-custom-1').disabled).toBe(false)
  })

  it('drops secret input on session changes', async () => {
    const { root, click } = await admin(enterprise)
    await click('添加模型')
    const box = secret(root)
    box.value = 'synthetic-discard'
    localStorage.setItem('auth_token', 'synthetic-next')
    notifyAuthPrincipalChange()
    await until(() => expect(secret(root)).toBeNull())
    expect(box.value).toBe('')
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('refuses responses containing a returned API key', async () => {
    const { root } = await mount({ ...enterprise, models: [{ ...custom, custom: { ...internal, apiKey: 'synthetic-bad' } }] })
    await nextTick()
    expect(root.textContent).not.toContain('synthetic-bad')
    expect(root.querySelector('[data-testid="qian-open-model-center"]')).toBeNull()
  })

  it('lists authorized public profiles for business interpretation but never for automatic fallback', async () => {
    const { root, select, button } = await admin({ ...enterprise, models: [
      { ...custom, quick: true, custom: { ...internal, scope: 'cloud', cloudAuthorized: true } },
      { ...custom, id: 'legacy', label: '旧版', ready: false, reason: 'blocked', custom: { ...internal, scope: 'cloud' } },
      { ...custom, id: 'custom-b', label: '尚未批准', ready: false, reason: 'blocked', custom: { ...internal, scope: 'unapproved' } },
    ] })
    expect(root.textContent).toContain('尚未获批准')
    expect(button('qian-edit-custom-b')).toBeTruthy()
    expect(button('qian-test-custom-b')).toBeNull()
    expect(select('chatModel').textContent).toContain(custom.label)
    expect(select('chatModel').textContent).not.toContain('尚未批准')
    expect(select('fallbackModel').textContent).not.toContain(custom.label)
    expect(select('quickModel').textContent).toContain(custom.label)
    expect(select('quickModel').textContent).not.toContain('旧版')
    expect(root.textContent).toContain('编辑并确认企业公网授权')
  })

  it('requires fresh cloud consent after every change and send, without forwarding history or credentials', async () => {
    const cloudModelId = 'a'.repeat(64)
    const { root, click } = await admin({ ...enterprise, cloudChat: true, cloudModelId, cloudHost: 'fixture.invalid', chatEnabled: true, chatLabel: '外部服务' })
    await click('通用问答')
    const input = root.querySelector('textarea')!
    const agree = root.querySelector<HTMLInputElement>('input[type=checkbox]')!
    const update = async (q: string) => {
      input.value = q
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }
    await update('修改前')
    agree.click()
    await nextTick()
    expect(agree.checked).toBe(true)
    await update('修改后')
    expect(agree.checked).toBe(false)
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }))
    expect(api).toHaveBeenCalledTimes(1)
    for (const [i, question] of ['问题一', '问题二'].entries()) {
      await update(question)
      agree.click()
      await nextTick()
      api.mockResolvedValueOnce(ok({ available: true, answer: '结果' }))
      await click('发送')
      await until(() => expect(root.querySelectorAll('[data-testid=chat-answer]')).toHaveLength(i + 1))
      expect(JSON.parse(String(api.mock.calls[i + 1][1]?.body))).toEqual({ question, history: [], cloudConsent: true, cloudModelId })
      expect(agree.checked).toBe(false)
    }
  })
})

describe('organization-controlled public AI use', () => {
  const cloudModelId = 'b'.repeat(64)
  const quickCloudModelId = 'c'.repeat(64)
  const summary = {
    ...enterprise, chatEnabled: true, chatLabel: '采购顾问', cloudChat: true, cloudHost: 'chat.invalid',
    cloudModelId, cloudHistory: true, cloudQuick: true, quickLabel: '语义查询', quickCloudModelId,
    quickCloudHost: 'query.invalid', cloudResults: true, cloudDetails: true,
  }

  it('explains deployment and organization approval before adding a public model', async () => {
    const { click, root } = await admin(enterprise)
    expect(root.textContent).toContain('只改用量上限或只添加连接也会生效')
    await click('添加模型')
    expect(root.textContent).toContain('恢复默认或删除连接都不会重新启用原有模型')
    expect(root.textContent).toContain('公网模型默认关闭')
    expect(root.textContent).toContain('平台 AI')
    expect(root.textContent).toContain('企业授权')
    locale.value = 'en'
    await nextTick()
    expect(root.textContent).toContain('Public models are disabled by default')
    expect(root.textContent).toContain('platform AI')
  })

  it('clears the grant whenever the model, destination or chosen data scope changes', async () => {
    const { click, root, set } = await admin(enterprise)
    await click('添加模型')
    await set('label', '公共服务')
    await set('baseUrl', 'https://chat.invalid')
    await set('model', 'company/own-model:2026')
    const box = (name: string) => check(root, name)
    expect(box('details').disabled).toBe(true)
    for (const name of ['results', 'details', 'history', 'quick', 'cloudAuthorized']) {
      box(name).click()
      await nextTick()
      expect(box(name).checked).toBe(true)
    }
    box('results').click()
    await nextTick()
    expect(box('details').disabled).toBe(true)
    expect(box('details').checked).toBe(false)
    expect(box('cloudAuthorized').checked).toBe(false)
    box('cloudAuthorized').click()
    await nextTick()
    secret(root).value = 'synthetic-key'
    await set('model', 'company/another')
    for (const name of ['history', 'chat', 'quick', 'cloudAuthorized']) expect(box(name).checked, name).toBe(false)
    expect(secret(root).value).toBe('')
    box('chat').click()
    await nextTick()
    box('history').click()
    await nextTick()
    box('cloudAuthorized').click()
    await nextTick()
    secret(root).value = 'synthetic-key'
    await set('baseUrl', 'https://another.invalid')
    expect(box('cloudAuthorized').checked).toBe(false)
    expect(secret(root).value).toBe('')
    expect(root.textContent).toContain('another.invalid')
    for (const name of ['chat', 'quick', 'results', 'details', 'history', 'cloudAuthorized']) {
      box(name).click()
      await nextTick()
    }
    secret(root).value = 'synthetic-final'
    api.mockResolvedValueOnce(ok(enterprise))
    await click('保存模型')
    await until(() => expect(api).toHaveBeenCalledTimes(2))
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
      label: '公共服务', model: 'company/another', baseUrl: 'https://another.invalid', apiKey: 'synthetic-final',
      timeoutSeconds: 60, revision: 'initial', chat: true, quick: true, history: true, results: true, details: true, cloudAuthorized: true,
    })
  })

  it('includes at most three prior turns after each consent and clears history on a panel switch', async () => {
    const { click, root } = await mount({ ...summary, canManage: false })
    await click('通用问答')
    await until(() => expect(root.textContent).toContain('chat.invalid'))
    const history: Array<{ question: string; answer: string }> = []
    for (let i = 1; i <= 6; i++) {
      const question = '问题' + i
      const answer = '答案' + i
      const input = root.querySelector('textarea')!
      input.value = question
      input.dispatchEvent(new Event('input'))
      await nextTick()
      const agree = root.querySelector<HTMLInputElement>('input[type=checkbox]')!
      expect(agree.checked).toBe(false)
      if (history.length) expect(agree.parentElement?.textContent).toContain('最近 ' + Math.min(history.length, 3) + ' 轮对话')
      agree.click()
      await nextTick()
      api.mockResolvedValueOnce(ok({ available: true, answer }))
      await click('发送')
      await until(() => expect(root.textContent).toContain(answer))
      expect(JSON.parse(String(api.mock.calls[i][1]?.body))).toEqual({
        question, history: history.slice(-3), cloudConsent: true, cloudModelId,
      })
      history.push({ question, answer })
      if (i === 5) {
        await click('看板查询')
        await click('通用问答')
        history.length = 0
      }
    }
  })

  it('requests public interpretation only after confirmation of this question for this specific model', async () => {
    const { root, click } = await mount({ ...summary, canManage: false })
    const input = root.querySelector<HTMLInputElement>('input[type=text]')!
    const set = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }
    await set('什么是库存周转率？')
    await click('查询')
    await until(() => expect(root.textContent).toContain('query.invalid'))
    expect(api).toHaveBeenCalledTimes(1)
    const question = '作废行不算，咱还有多少行备料明细'
    await set(question)
    expect(root.querySelector('[data-testid=qian-public-query]')).toBeNull()
    await click('查询')
    await until(() => expect(root.textContent).toContain('同意发送问题'))
    await click('取消')
    expect(api).toHaveBeenCalledTimes(1)
    await click('查询')
    await until(() => expect(root.textContent).toContain('同意发送问题'))
    api.mockResolvedValueOnce(ok({ available: true, intent: 'active_rows' }))
    await click('同意发送问题')
    await until(() => expect(root.textContent).toContain('按这个问题查询'))
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][0]).toContain('stock-preparation-interpret')
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ question, cloudConsent: true, cloudModelId: quickCloudModelId })
    await click('当前项目有多少有效备料行？')
    expect(root.querySelector('[data-testid=qian-public-query]')).toBeNull()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('offers purchase analysis only for a verified query and sends its definition (details %s)', async cloudDetails => {
    const { root, click } = await mount({ ...summary, canManage: false, cloudDetails })
    const bindings = { projectNo: 'project', active: 'active', makeOrBuy: 'choice' }
    const target = { sheetId: 'test-sheet', viewId: 'test-view' }
    const ids = Object.values(bindings)
    const policy = { enabled: true, mode: 'inherit', canManage: false, purchaseQuery: true }
    api.mockResolvedValueOnce(ok(policy)).mockResolvedValueOnce(ok({
      id: target.sheetId, view: { id: target.viewId, sheetId: target.sheetId, name: 'Test', type: 'grid' },
      fields: ids.map(id => ({ id, name: id, type: id === 'choice' ? 'select' : 'string',
        options: id === 'choice' ? [{ value: '外购' }] : undefined })),
      rows: [], meta: {
        stockPreparationProcurementFields: bindings,
        permissions: { viewPermissions: { [target.viewId]: { canAccess: true } },
          fieldPermissions: Object.fromEntries(ids.map(id => [id, { visible: true, readOnly: true }])) },
      },
    })).mockResolvedValueOnce(ok(policy)).mockResolvedValueOnce(ok({
      ...target, projectNo: 'test-project', viewName: 'Test', reviewed: 3, matched: 1, distinctMaterials: 1,
      truncated: false, rows: [{ id: 'row', group: 'purchased', manual: false, label: 'part-name', replyDate: null }],
    }))
    await click('查看全部外购件')
    await until(() => expect(root.textContent).toContain('哪个选项代表外购'))
    expect(root.querySelector('[data-testid=qian-public-analysis]')).toBeNull()
    await click('外购')
    await until(() => expect(root.textContent).toContain('同意发送汇总'))
    expect(root.textContent?.includes('同意发送汇总和脱敏明细')).toBe(cloudDetails)
    expect(root.textContent).toContain('chat.invalid')
    expect(api).toHaveBeenCalledTimes(5)
    api.mockResolvedValueOnce(ok({ available: true, answer: '根据统计建议复核' }))
    await click(cloudDetails ? '同意发送汇总和脱敏明细' : '同意发送汇总')
    await until(() => expect(root.textContent).toContain('根据统计建议复核'))
    expect(api.mock.calls[5][0]).toContain('/business-assistant/purchase-analysis')
    const source = JSON.parse(String(api.mock.calls[4][1]?.body))
    expect(JSON.parse(String(api.mock.calls[5][1]?.body))).toEqual({
      source, mode: cloudDetails ? 'details' : 'summary', cloudConsent: true, cloudModelId,
    })
    expect(api.mock.calls[5][1]?.body).not.toContain('part-name')
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await click('同意发送汇总')
    await click('通用问答')
    expect(api.mock.calls[6][1]?.signal?.aborted).toBe(true)
    finish(ok({ available: true, answer: 'expired answer' }))
    await nextTick()
    expect(root.textContent).not.toContain('expired answer')
  })

  it.each([
    { cloudHost: undefined }, { quickCloudHost: undefined }, { quickCloudModelId: 'bad-id' },
    { cloudResults: false, cloudDetails: true }, { cloudChat: false, cloudHistory: true },
  ])('rejects invalid public authorization metadata %j', async patch => {
    const { button, click, root } = await mount({ ...summary, ...patch })
    await click('通用问答')
    expect(button('qian-open-model-center')).toBeNull()
    expect(root.querySelector('input[type=checkbox]')).toBeNull()
    expect(root.textContent).not.toContain('chat.invalid')
  })
})
