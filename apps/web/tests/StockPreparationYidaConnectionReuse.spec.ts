import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ConnectionReuse from '../src/components/integration/stockPreparation/StockPreparationYidaConnectionReuse.vue'
import type { createYidaInitializationClient, YidaInitializationState } from '../src/services/integration/yidaInitialization'
import { commandId, connection, initialized } from './fixtures/yidaTargetSettings'

const preset = { appType: connection.appType, formUuid: 'FORM-SYN' }
const material = { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET', systemToken: 'SYN-TOKEN', userId: 'SYN-USER' }
const passed = { outcome: 'ok', formRead: { outcome: 'ok', fields: [
  { fieldId: 'SYN-PROJECT', label: '项目号', componentName: 'TextField', parentId: null },
] } }
let app: App | undefined

afterEach(() => { app?.unmount(); app = undefined })

async function flush() {
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function mount(options: Partial<YidaInitializationState> = {}, bound = true) {
  const root = document.createElement('div')
  const target = ref<typeof preset | undefined>(bound ? preset : undefined)
  const client = {
    listConnections: vi.fn().mockResolvedValue([]), assertCurrentSession: vi.fn(),
    testConnection: vi.fn().mockResolvedValue(passed), saveConnection: vi.fn().mockResolvedValue(connection),
  }
  const state = { ...initialized, ...options } as YidaInitializationState
  const catalog = vi.fn()
  app = createApp({ render: () => h(ConnectionReuse, {
    forTarget: true, preset: target.value, state, onCatalogChange: catalog,
    sessionClient: () => client as unknown as ReturnType<typeof createYidaInitializationClient>,
  }) })
  app.mount(root)
  await flush()
  const get = (id: string) => {
    const element = root.querySelector<HTMLInputElement>(`[data-testid="sp-yida-${id}"]`)
    if (!element) throw new Error(`Missing control ${id}`)
    return element
  }
  const input = async (id: string, value: string) => {
    const element = get(id); element.value = value
    element.dispatchEvent(new Event('input', { bubbles: true })); await nextTick()
  }
  const fill = async () => {
    get('new-open').click(); await nextTick()
    await input('new-name', connection.name)
    for (const [key, value] of Object.entries(material)) await input('new-' + key, value)
  }
  return { root, client, target, get, input, fill, catalog }
}

describe('新增宜搭连接', () => {
  it('先用绑定的表单测试一次，再保存并选中新连接', async () => {
    const { get, client, fill, catalog } = await mount()
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    try {
      await fill()
      const secret = get('new-appSecret')
      expect(secret.type).toBe('password')
      expect(secret.autocomplete).toBe('off')
      get('new-save').click(); get('new-save').click()
      expect(secret.value).toBe('')
      await flush()
      expect(client.testConnection).toHaveBeenCalledOnce()
      expect(client.testConnection).toHaveBeenCalledWith({ commandId, mode: 'candidate', purpose: 'add-connection',
        material: { appKey: material.appKey, appSecret: material.appSecret },
        form: { ...preset, systemToken: material.systemToken, userId: material.userId } }, expect.any(AbortSignal))
      expect(client.saveConnection).toHaveBeenCalledOnce()
      expect(client.saveConnection).toHaveBeenCalledWith({ name: connection.name, appType: preset.appType, material }, expect.any(AbortSignal))
      expect(get('reuse-select').value).toBe(connection.connectionId)
      expect(get('reuse-form').value).toBe(preset.formUuid)
      expect(catalog).toHaveBeenLastCalledWith({ ...preset, connectionId: connection.connectionId, fields: passed.formRead.fields })
      expect(storage).not.toHaveBeenCalled()
    } finally { storage.mockRestore() }
  })
  it('添加全新目标时使用刚输入的应用和表单，并复用测试读到的字段', async () => {
    const { get, input, client, fill, catalog } = await mount({}, false)
    await fill()
    expect(get('new-save').disabled).toBe(true)
    await input('new-app', 'APP-NEW')
    await input('new-form', 'FORM-NEW')
    await input('new-org', 'ORG-SYN')
    client.saveConnection.mockResolvedValue({ ...connection, appType: 'APP-NEW' })
    get('new-save').click(); await flush()
    expect(client.testConnection.mock.calls[0][0].form).toMatchObject({ appType: 'APP-NEW', formUuid: 'FORM-NEW' })
    expect(client.saveConnection.mock.calls[0][0]).toMatchObject({ appType: 'APP-NEW', organizationId: 'ORG-SYN' })
    expect(catalog).toHaveBeenLastCalledWith({ connectionId: connection.connectionId, appType: 'APP-NEW', formUuid: 'FORM-NEW',
      fields: passed.formRead.fields })
    expect(get('reuse-select').value).toBe(connection.connectionId)
  })

  it.each(['cancel', 'target', 'unmount'])('%s 清空输入并阻止未完成的表单测试继续保存', async mode => {
    const { get, client, root, target, fill } = await mount()
    let finish!: (result: typeof passed) => void
    client.testConnection.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await fill()
    const secret = get('new-systemToken')
    get('new-save').click(); await nextTick()
    const signal = client.testConnection.mock.calls[0][1] as AbortSignal
    if (mode === 'cancel') get('new-cancel').click()
    if (mode === 'target') target.value = { ...preset, formUuid: 'FORM-OTHER' }
    if (mode === 'unmount') { app?.unmount(); app = undefined }
    await nextTick()
    expect(signal.aborted).toBe(true)
    expect(secret.value).toBe('')
    finish(passed); await flush()
    expect(client.saveConnection).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="sp-yida-new"]')).toBeNull()
    if (mode !== 'unmount') {
      get('new-open').click(); await nextTick()
      expect(get('new-appSecret').value).toBe('')
      expect(get('new-name').value).toBe('')
    }
  })

  it('操作人员取消输入后立即擦除旧 DOM 中的凭据', async () => {
    const { get, client, fill } = await mount()
    await fill()
    const secret = get('new-appSecret')
    get('new-cancel').click(); await nextTick()
    expect(secret.value).toBe('')
    expect(client.testConnection).not.toHaveBeenCalled()
  })
  it('不保存无法读取指定表单的连接', async () => {
    const { get, client, fill } = await mount()
    client.testConnection.mockResolvedValue({ outcome: 'ok', formRead: { outcome: 'upstream_rejected' } })
    await fill(); get('new-save').click(); await flush()
    expect(client.saveConnection).not.toHaveBeenCalled()
    expect(get('reuse-error').textContent).toContain('测试未通过')
  })
  it('服务端返回其他应用时不选中该连接', async () => {
    const { get, client, fill } = await mount()
    client.saveConnection.mockResolvedValue({ ...connection, appType: 'APP-OTHER' })
    await fill(); get('new-save').click(); await flush()
    expect(get('reuse-select').value).toBe('')
    expect(get('reuse-error').textContent).toContain('应用不匹配')
  })
  it.each(['connectionTestEnabled', 'formFieldsReadEnabled'] as const)('%s 关闭时不允许输入凭据', async gate => {
    const { get, client } = await mount({ [gate]: false })
    expect(get('new-open').disabled).toBe(true)
    expect(client.testConnection).not.toHaveBeenCalled()
  })
})
