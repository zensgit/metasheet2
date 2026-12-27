import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import DirectoryWebLogin from '../src/components/directory/DirectoryWebLogin.vue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
let app: App | undefined
afterEach(() => { app?.unmount(); vi.resetAllMocks() })
const response = (data: object) => new Response(JSON.stringify({
  ok: true,
  data: { otherSelected: false, redirectUri: 'enabled' in data && data.enabled ? uri : null, ...data },
}))
const uri = 'https://staff.example.org/login/dingtalk/callback'
async function openDetails(root: ParentNode) {
  const panel = root.querySelector('details')!
  await new Promise<void>(resolve => {
    panel.addEventListener('toggle', () => resolve(), { once: true })
    panel.open = true
  })
}

function mountLogin(selected = ref('saved-app')) {
  const root = document.createElement('div')
  app = createApp(() => h(DirectoryWebLogin, { key: `web-login-${selected.value}`, integrationId: selected.value }))
  app.mount(root)
  return root
}

async function open(data: object) {
  vi.mocked(apiFetch).mockResolvedValueOnce(response(data))
  const root = mountLogin()
  await openDetails(root)
  await vi.waitFor(() => expect(root.textContent).toContain('当前应用'))
  return root
}
describe('directory web login settings', () => {
  const putCalls = () => vi.mocked(apiFetch).mock.calls.filter(call => (call[1] as { method?: string } | undefined)?.method === 'PUT')
  const findButton = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].find(button => button.textContent?.includes(text)) as HTMLButtonElement | undefined
  function gate() {
    let resolve!: (value: Response) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<Response>((ok, bad) => { resolve = ok; reject = bad })
    return { promise, resolve, reject }
  }
  function expectUnknown(root: HTMLElement) {
    const items = [...root.querySelectorAll('button')] as HTMLButtonElement[]
    expect(items.some(item => item.textContent?.includes('重新读取') && !item.disabled)).toBe(true)
    for (const item of items) expect(item.disabled).toBe(!item.textContent?.includes('重新读取'))
    expect(root.textContent).not.toContain('raw-detail')
    expect(root.textContent).not.toContain('当前应用已用于网页登录')
    expect(root.textContent).not.toContain('当前应用未用于网页登录')
    expect(root.querySelector('input')?.disabled).toBe(true)
  }
  function settle(fault: string, enabled: boolean, pending: ReturnType<typeof gate>) {
    if (fault === 'thrown') pending.reject(new Error('raw-detail'))
    else if (fault === 'contradictory') pending.resolve(response({ enabled: true, otherSelected: true }))
    else if (fault === 'malformed') pending.resolve(new Response('{"ok":true,"data":{"enabled":"bad"},"error":{"message":"raw-detail"}}', { status: 200 }))
    else if (fault === 'gateway 502') pending.resolve(new Response('raw-detail', { status: 502 }))
    else pending.resolve(new Response(JSON.stringify({ ok: true, data: { enabled: !enabled, otherSelected: false, redirectUri: enabled ? null : uri }, error: { message: 'raw-detail' } }), { status: Number(fault) }))
  }

  it.each([false, true].flatMap(enabled =>
    (['503', 'gateway 502', 'thrown', 'malformed', 'contradictory'] as const).map(fault => ({ enabled, fault })),
  ))('enabled=$enabled fails closed on $fault', async ({ enabled, fault }) => {
    const root = await open({ enabled })
    const input = root.querySelector('input')!
    input.value = uri
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const pending = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(pending.promise)
    const write = findButton(root, enabled ? '停止' : '开通')!
    write.click()
    write.click()
    findButton(root, '更新')?.click()
    findButton(root, '停止')?.click()
    expect(putCalls()).toHaveLength(1)
    expect(putCalls()[0]![0]).toBe('/api/admin/directory/integrations/saved-app/web-login')
    expect(putCalls()[0]![1]).toEqual(expect.objectContaining({ method: 'PUT', body: JSON.stringify({ redirectUri: enabled ? null : uri }) }))
    settle(fault, enabled, pending)
    await vi.waitFor(() => expectUnknown(root))
    const retry = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(retry.promise)
    findButton(root, '重新读取')!.click()
    findButton(root, '重新读取')!.click()
    await vi.waitFor(() => expect(findButton(root, '重新读取')!.disabled).toBe(true))
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(3)
    expect(putCalls()).toHaveLength(1)
    retry.resolve(new Response('raw-detail', { status: 503 }))
    await vi.waitFor(() => expect(findButton(root, '重新读取')!.disabled).toBe(false))
    expectUnknown(root)
    const read = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(read.promise)
    if (fault === '503') {
      const panel = root.querySelector('details')!
      panel.open = false
      await new Promise<void>((resolve) => panel.addEventListener('toggle', () => resolve(), { once: true }))
      panel.open = true
    } else {
      findButton(root, '重新读取')!.click()
    }
    await vi.waitFor(() => {
      expect(findButton(root, '重新读取')!.disabled).toBe(true)
      expect(findButton(root, enabled ? '停止' : '开通')!.disabled).toBe(true)
    })
    expect(putCalls()).toHaveLength(1)
    const saved = fault === '503' ? !enabled : enabled
    read.resolve(response({ enabled: saved }))
    await vi.waitFor(() => expect(root.textContent).toContain(saved ? '当前应用已用于网页登录' : '当前应用未用于网页登录'))
    await nextTick()
    expect(findButton(root, '重新读取')).toBeUndefined()
    expect(findButton(root, saved ? '停止' : '开通')!.disabled).toBe(false)
    if (saved) expect(findButton(root, '更新')!.disabled).toBe(false)
    expect(putCalls()).toHaveLength(1)
    expect(root.textContent).not.toContain('raw-detail')
    expect(vi.mocked(apiFetch).mock.calls.every(call => call[0] === '/api/admin/directory/integrations/saved-app/web-login')).toBe(true)
  })

  it('reads authoritative status on reopen after an unsuccessful get', async () => {
    const first = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(first.promise)
    const root = mountLogin()
    const panel = root.querySelector('details')!
    panel.open = true
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1))
    expect(putCalls()).toHaveLength(0)
    first.resolve(new Response('raw-detail', { status: 502 }))
    await vi.waitFor(() => expectUnknown(root))
    const input = root.querySelector('input')!
    input.value = uri
    input.dispatchEvent(new Event('input'))
    await nextTick()
    findButton(root, '开通')!.click()
    findButton(root, '停止')?.click()
    expect(putCalls()).toHaveLength(0)
    panel.open = false
    await new Promise<void>((resolve) => panel.addEventListener('toggle', () => resolve(), { once: true }))
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1)
    const second = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(second.promise)
    panel.open = true
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    expect(putCalls()).toHaveLength(0)
    second.resolve(response({ enabled: false, otherSelected: true }))
    await vi.waitFor(() => expect(root.textContent).toContain('另一个目录应用'))
    expect(findButton(root, '开通')!.disabled).toBe(true)
    expect(findButton(root, '重新读取')).toBeUndefined()
    findButton(root, '开通')!.click()
    await nextTick()
    expect(putCalls()).toHaveLength(0)
    expect(root.textContent).not.toContain('raw-detail')
    expect(vi.mocked(apiFetch).mock.calls.every(call => call[0] === '/api/admin/directory/integrations/saved-app/web-login' && (call[1] as { method?: string }).method !== 'PUT')).toBe(true)
  })

  it.each([
    [400, '回调地址无效'],
    [409, '网页登录已被占用'],
  ] as const)('allows an explicit correction after %s', async (status, feedback) => {
    const root = await open({ enabled: false })
    const input = root.querySelector('input')!
    input.value = uri
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const pending = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(pending.promise)
    const save = () => findButton(root, '开通')!.click()
    save()
    save()
    expect(putCalls()).toHaveLength(1)
    expect(putCalls()[0]![1]).toEqual(expect.objectContaining({ method: 'PUT', body: JSON.stringify({ redirectUri: uri }) }))
    pending.resolve(new Response(JSON.stringify({ ok: false, error: { message: feedback } }), { status }))
    await vi.waitFor(() => expect(root.textContent).toContain(feedback))
    await nextTick()
    expect(findButton(root, '重新读取')).toBeUndefined()
    expect(findButton(root, '开通')!.disabled).toBe(false)
    expect((root.querySelector('input') as HTMLInputElement).disabled).toBe(false)
    expect(putCalls()).toHaveLength(1)
    input.value = uri
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const corrected = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(corrected.promise)
    save()
    expect(putCalls()).toHaveLength(2)
    corrected.resolve(response({ enabled: true, redirectUri: uri }))
    await vi.waitFor(() => expect(root.textContent).toContain('当前应用已用于网页登录'))
    await nextTick()
    expect(putCalls()).toHaveLength(2)
    expect(putCalls()[1]![1]).toEqual(expect.objectContaining({ method: 'PUT', body: JSON.stringify({ redirectUri: uri }) }))
    expect(root.textContent).not.toContain('重新读取')
  })

  it('keyed remount waits for the pending write, then reads once', async () => {
    const selected = ref('A')
    const root = mountLogin(selected)
    vi.mocked(apiFetch).mockResolvedValueOnce(response({ enabled: true, otherSelected: false, redirectUri: uri }))
    await openDetails(root)
    await vi.waitFor(() => expect(findButton(root, '停止')).toBeTruthy())
    const put = gate()
    vi.mocked(apiFetch).mockReturnValueOnce(put.promise)
    findButton(root, '停止')!.click()
    expect(putCalls()).toHaveLength(1)
    try {
      selected.value = 'B'
      await nextTick()
      await openDetails(root)
      findButton(root, '开通')!.click()
      findButton(root, '停止')?.click()
      expect(root.textContent).not.toContain('当前应用已用于网页登录')
      expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2)
      selected.value = 'A'
      await nextTick()
      await openDetails(root)
      await nextTick()
      findButton(root, '开通')!.click()
      findButton(root, '更新')?.click()
      findButton(root, '停止')?.click()
      expect(findButton(root, '开通')!.disabled).toBe(true)
      expect(findButton(root, '停止')?.disabled ?? true).toBe(true)
      expect(putCalls()).toHaveLength(1)
      expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2)
      vi.mocked(apiFetch).mockResolvedValueOnce(response({ enabled: true, otherSelected: false, redirectUri: uri }))
    } finally {
      put.resolve(new Response(JSON.stringify({ ok: false }), { status: 503 }))
    }
    await put.promise
    await vi.waitFor(() => expect(findButton(root, '停止')!.disabled).toBe(false))
    expect(findButton(root, '更新')!.disabled).toBe(false)
    expect(findButton(root, '重新读取')).toBeUndefined()
    expect(root.textContent).toContain('当前应用已用于网页登录')
    expect((root.querySelector('input') as HTMLInputElement).value).toBe(uri)
    await nextTick()
    expect(putCalls()).toHaveLength(1)
    expect(vi.mocked(apiFetch).mock.calls.map(call => call[0])).toEqual([
      '/api/admin/directory/integrations/A/web-login',
      '/api/admin/directory/integrations/A/web-login',
      '/api/admin/directory/integrations/A/web-login',
    ])
    expect(vi.mocked(apiFetch).mock.calls[2]![1]).toEqual({})
  })

  it.each<[string, object]>([
    ['missing otherSelected', { enabled: false, redirectUri: null }],
    ['null redirectUri', { enabled: true, otherSelected: false, redirectUri: null }],
    ['blank redirectUri', { enabled: true, otherSelected: false, redirectUri: '  ' }],
    ['missing redirectUri', { enabled: true, otherSelected: false }],
    ['leftover redirectUri', { enabled: false, otherSelected: false, redirectUri: uri }],
  ])('blocks writes until %s is reread', async (_name, data) => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data }), { status: 200 }))
    const root = mountLogin()
    await openDetails(root)
    await vi.waitFor(() => expectUnknown(root))
    expect(root.querySelector('input')!.value).not.toBe(uri)
    findButton(root, '开通')!.click()
    findButton(root, '停止')?.click()
    expect(putCalls()).toHaveLength(0)
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1)
    vi.mocked(apiFetch).mockResolvedValueOnce(response({ enabled: false, otherSelected: false, redirectUri: null }))
    findButton(root, '重新读取')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('当前应用未用于网页登录'))
    expect(findButton(root, '重新读取')).toBeUndefined()
    expect(findButton(root, '开通')!.disabled).toBe(false)
    await nextTick()
    expect(putCalls()).toHaveLength(0)
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2)
  })

  it('enables and disables using only the redirect address', async () => {
    const root = await open({ enabled: false, otherSelected: false })
    const input = root.querySelector('input')!
    input.value = uri
    input.dispatchEvent(new Event('input'))
    await nextTick()
    vi.mocked(apiFetch).mockResolvedValueOnce(response({ enabled: true, redirectUri: uri }))
    root.querySelector('button')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('停止使用此应用登录'))
    expect(apiFetch).toHaveBeenLastCalledWith('/api/admin/directory/integrations/saved-app/web-login',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ redirectUri: uri }) }))
    vi.mocked(apiFetch).mockResolvedValueOnce(response({ enabled: false }))
    root.querySelectorAll('button')[1].click()
    await vi.waitFor(() => expect(root.textContent).toContain('当前应用未用于网页登录'))
    expect(apiFetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: '{"redirectUri":null}' }))
  })

  it('prevents replacing a different selected app', async () => {
    const root = await open({ enabled: false, otherSelected: true })
    expect(root.querySelector('button')!.disabled).toBe(true)
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })
})
