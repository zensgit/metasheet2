import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import Panel from '../src/components/directory/DirectoryIntegrationIdentityPanel.vue'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', () => ({ apiFetch }))
const integration = { id: 'synthetic-integration', corpId: 'synthetic-corp', config: { appKey: 'synthetic-app' } }
const receipt = { ok: true, data: { integration } }
const props = () => ({ integration, corpName: '合成企业', appName: '合成应用', configurationChanged: false })
let container: HTMLDivElement
let app: ReturnType<typeof createApp>
async function flush() { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
async function mountPanel(configurationChanged = false) {
  const current = ref(integration)
  const draft = ref({ ...props(), configurationChanged })
  const onSaved = vi.fn()
  app = createApp({ render: () => h(Panel, { ...draft.value, integration: current.value, onSaved }) })
  app.mount(container)
  await flush()
  return { current, draft, onSaved }
}
function fill(testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!
  input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }))
}
beforeEach(() => { apiFetch.mockReset(); container = document.createElement('div'); document.body.append(container) })
afterEach(() => { app?.unmount(); container.remove() })

describe('administrator identity confirmation', () => {
  it('makes no writes on mount and saves only names unless confirmation is explicit', async () => {
    const { current, onSaved } = await mountPanel()
    expect(apiFetch).not.toHaveBeenCalled()
    fill('identity-owner-name', '未提交的归属名称')
    await flush()
    apiFetch.mockResolvedValue({ ok: true, json: async () => receipt })
    container.querySelector('button')!.click(); await flush()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch.mock.calls[0][0]).toBe('/api/admin/directory/integrations/synthetic-integration/identity')
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ corpId: integration.corpId, appKey: integration.config.appKey, corpName: '合成企业', appName: '合成应用', confirm: false })
    expect(onSaved).toHaveBeenCalledTimes(1)
    current.value = { ...integration }
    await flush()
    expect(container.querySelector('[role="status"]')?.textContent).toBe('身份信息已保存，请以列表中的核验状态为准。')
    current.value = { ...integration, id: 'another' }
    await flush()
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('requires independent owner fields and explicit confirmation, without supplying attribution', async () => {
    const { onSaved } = await mountPanel()
    const check = container.querySelector<HTMLInputElement>('[data-testid="identity-confirm"]')!
    check.click(); await flush()
    expect(container.querySelector('button')!.disabled).toBe(true)
    fill('identity-owner-id', 'other-synthetic-corp'); fill('identity-owner-name', '另一个合成企业'); await flush()
    expect(check.checked).toBe(false)
    check.click(); await flush()
    apiFetch.mockResolvedValue({ ok: true, json: async () => receipt })
    container.querySelector('button')!.click(); await flush()
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(check.checked).toBe(false)
    const body = JSON.parse(apiFetch.mock.calls[0][1].body)
    expect(body).toMatchObject({ confirm: true, appCorpId: 'other-synthetic-corp', appCorpName: '另一个合成企业' })
    expect(body).not.toHaveProperty('checkedBy'); expect(body).not.toHaveProperty('checkedAt')
    expect(body).not.toHaveProperty('syncEnabled'); expect(body).not.toHaveProperty('appSecret')
    expect(container.querySelector('[role="status"]')).not.toBeNull()
    fill('identity-owner-name', '已编辑的归属名称')
    await flush()
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it.each(['in-flight name', 'corp name', 'app name', 'app change', 'corp change', 'credentials'])('keeps the saved event but drops the stale receipt after %s', async (change) => {
    const { current, draft, onSaved } = await mountPanel()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    apiFetch.mockResolvedValue({ ok: true, json: async () => { await pending; return receipt } })
    container.querySelector('button')!.click(); await flush()
    if (change === 'in-flight name') draft.value.corpName = '编辑中'
    await flush()
    release()
    await flush()
    if (change !== 'in-flight name') expect(container.querySelector('[role="status"]')).not.toBeNull()
    if (change === 'corp name') draft.value.corpName = '编辑中'
    if (change === 'app name') draft.value.appName = '编辑中'
    if (change === 'credentials') draft.value.configurationChanged = true
    if (change === 'app change') current.value = { ...integration, config: { appKey: 'replaced' } }
    if (change === 'corp change') current.value = { ...integration, corpId: 'replaced' }
    await flush()
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('blocks metadata confirmation while credential edits are unsaved', async () => {
    await mountPanel(true)
    expect(container.querySelector('button')!.disabled).toBe(true)
    container.querySelector('button')!.click(); await flush()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a conflict', 409, '身份配置已变化，请刷新后重新核验。'],
    ['HTTP 403', 403, '保存身份信息失败，请重试。'],
  ])('reports %s without automatic retry', async (_, status, expected) => {
    const { onSaved } = await mountPanel()
    apiFetch.mockResolvedValue({ ok: false, status, json: async () => receipt })
    container.querySelector('button')!.click(); await flush()
    expect(container.querySelector('[role="status"]')?.textContent).toBe(expected)
    expect(onSaved).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['missing success flag', { data: { integration } }],
    ['failed envelope', { ok: false, data: { integration } }],
    ['non-boolean success', { ok: 'true', data: { integration } }],
    ['missing integration', { ok: true, data: {} }],
    ['missing id', { ok: true, data: { integration: {} } }],
    ['different id', { ok: true, data: { integration: { id: 'another' } } }],
  ])('does not acknowledge a 2xx response with %s', async (_, body) => {
    const { onSaved } = await mountPanel()
    apiFetch.mockResolvedValue({ ok: true, json: async () => body })
    container.querySelector('button')!.click(); await flush()
    expect(container.querySelector('[role="status"]')?.textContent).toBe('未收到保存结果，请刷新核对。')
    expect(onSaved).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['network', 'json'])('reports an unknown outcome on %s failure', async (failure) => {
    const { onSaved } = await mountPanel()
    if (failure === 'network') apiFetch.mockRejectedValue(new Error('synthetic transport detail'))
    else apiFetch.mockResolvedValue({ ok: true, json: async () => { throw new SyntaxError('synthetic parse detail') } })
    container.querySelector('button')!.click(); await flush()
    expect(container.querySelector('[role="status"]')?.textContent).toBe('未收到保存结果，请刷新核对。')
    expect(onSaved).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['switched', 'returned', 'returned after error', 'same id refresh'])('handles late results after selection changes (%s)', async (outcome) => {
    const { current, onSaved } = await mountPanel()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    apiFetch.mockResolvedValue({ ok: true, json: async () => {
      await pending
      if (outcome === 'returned after error') throw new SyntaxError('synthetic parse detail')
      return receipt
    } })
    container.querySelector('button')!.click(); await flush()
    if (outcome !== 'same id refresh') {
      current.value = { ...integration, id: 'another' }
      await flush()
    }
    if (outcome !== 'switched') {
      current.value = { ...integration }
      await flush()
    }
    release()
    await flush()
    const same = outcome === 'same id refresh'
    expect(onSaved).toHaveBeenCalledTimes(same ? 1 : 0)
    expect(container.querySelector('[role="status"]')?.textContent).toBe(same ? '身份信息已保存，请以列表中的核验状态为准。' : undefined)
    expect(container.querySelector('button')!.disabled).toBe(false)
  })
})
