import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ConnectionReuse from '../src/components/integration/stockPreparation/StockPreparationYidaConnectionReuse.vue'
import { YidaInitializationClientError, type createYidaInitializationClient, type YidaInitializationState } from '../src/services/integration/yidaInitialization'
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
    revokeConnection: vi.fn().mockResolvedValue(connection.connectionId),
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

describe('首张表启用后撤销已保存的连接', () => {
  const other = { ...connection, connectionId: '44444444-4444-4444-8444-444444444444', name: '另一条连接', version: 5 }
  async function listed(bound = true) {
    const view = await mount({}, bound)
    view.client.listConnections.mockResolvedValue([connection, other])
    view.get('reuse-reload').click(); await flush()
    const select = view.get('reuse-select')
    select.value = connection.connectionId; select.dispatchEvent(new Event('change', { bubbles: true })); await nextTick()
    return { ...view, has: (id: string) => !!view.root.querySelector(`[data-testid="sp-yida-${id}"]`) }
  }

  it('先说明后果，确认后只按屏幕上的版本撤销选中的一条', async () => {
    const { get, has, client, root } = await listed()
    get('reuse-revoke').click(); await nextTick()
    expect(client.revokeConnection).not.toHaveBeenCalled()
    const panel = get('reuse-revoke-panel').textContent
    expect(panel).toContain(connection.name)
    expect(panel).toContain('撤销后仍可继续发送')
    const containment = '怀疑泄露时，立即并行处理两件事，哪项能先做就先做，不等另一项。关闭本地发送开关并重启后端，同时请客户管理员在钉钉或宜搭撤销或重置泄露的密钥。'
    expect(panel).toContain(containment)
    for (const file of ['adr-yida-credential-rotation-20261121.md', 'runbook-yida-credential-rotation-20261228.md']) {
      expect(readFileSync(resolve(__dirname, '../../../docs/development/takeover-beiliao-20260821', file), 'utf8')).toContain(containment)
    }
    expect(panel).toContain('不能恢复')
    get('reuse-revoke-confirm').click(); get('reuse-revoke-confirm').click(); await flush()
    expect(client.revokeConnection).toHaveBeenCalledOnce()
    expect(client.revokeConnection).toHaveBeenCalledWith(connection.connectionId, connection.version, expect.any(AbortSignal))
    expect([...root.querySelectorAll('[data-testid="sp-yida-reuse-select"] option')].map(item => (item as HTMLOptionElement).value))
      .toEqual(['', other.connectionId])
    expect(get('reuse-select').value).toBe('')
    expect(get('reuse-notice').textContent).toContain('已撤销连接')
    expect(has('reuse-revoke-panel')).toBe(false)
  })

  it('取消或改选另一条连接后，之前的确认失效', async () => {
    const { get, has, client } = await listed()
    get('reuse-revoke').click(); await nextTick()
    get('reuse-revoke-cancel').click(); await nextTick()
    expect(has('reuse-revoke-panel')).toBe(false)
    get('reuse-revoke').click(); await nextTick()
    const select = get('reuse-select')
    select.value = other.connectionId; select.dispatchEvent(new Event('change', { bubbles: true })); await nextTick()
    expect(has('reuse-revoke-panel')).toBe(false)
    expect(client.revokeConnection).not.toHaveBeenCalled()
  })

  it('已登记的表单在撤销后仍可保存原对应，改选另一连接时再清空目录', async () => {
    const { get, catalog } = await listed()
    get('reuse-read').click(); await flush()
    expect(catalog).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: connection.connectionId }))
    get('reuse-revoke').click(); await nextTick()
    expect(get('reuse-revoke-panel').textContent).toContain('可恢复仍适用的对应和选项')
    expect(catalog).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: connection.connectionId }))
    get('reuse-revoke-confirm').click(); await flush()
    expect(catalog).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: connection.connectionId }))
    expect(get('reuse-select').value).toBe('')
    const select = get('reuse-select')
    select.value = other.connectionId; select.dispatchEvent(new Event('change', { bubbles: true })); await nextTick()
    expect(catalog).toHaveBeenLastCalledWith(null)
  })

  it.each([
    ['YIDA_SAVED_CONNECTION_CONFLICT', '未撤销'],
    ['YIDA_INITIALIZATION_UNAVAILABLE', '撤销结果未确认'],
  ])('%s 时不说已撤销，也不从列表移除', async (code, message) => {
    const { get, has, client, root } = await listed()
    client.revokeConnection.mockRejectedValue(new YidaInitializationClientError(code))
    get('reuse-revoke').click(); await nextTick()
    get('reuse-revoke-confirm').click(); await flush()
    expect(get('reuse-error').textContent).toContain(message)
    expect(has('reuse-notice')).toBe(false)
    expect(root.querySelectorAll('[data-testid="sp-yida-reuse-select"] option')).toHaveLength(3)
  })

  it('填写新连接凭据时不提供撤销', async () => {
    const { get, has } = await listed()
    get('reuse-revoke').click(); await nextTick()
    get('new-open').click(); await nextTick()
    expect(has('reuse-revoke')).toBe(false)
    expect(has('reuse-revoke-panel')).toBe(false)
    get('new-cancel').click(); await nextTick()
    expect(has('reuse-revoke')).toBe(true)
    expect(has('reuse-revoke-panel')).toBe(false)
  })
})
