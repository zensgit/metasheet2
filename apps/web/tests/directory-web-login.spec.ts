import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import DirectoryWebLogin from '../src/components/directory/DirectoryWebLogin.vue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
let app: App | undefined
afterEach(() => { app?.unmount(); vi.resetAllMocks() })
const response = (data: object) => new Response(JSON.stringify({ ok: true, data }))
const uri = 'https://staff.example.org/login/dingtalk/callback'
async function open(data: object) {
  vi.mocked(apiFetch).mockResolvedValueOnce(response(data))
  const root = document.createElement('div')
  app = createApp(DirectoryWebLogin, { integrationId: 'saved-app' })
  app.mount(root)
  const panel = root.querySelector('details')!
  panel.open = true
  panel.dispatchEvent(new Event('toggle'))
  await vi.waitFor(() => expect(root.textContent).toContain('当前应用'))
  return root
}
describe('directory web login settings', () => {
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
