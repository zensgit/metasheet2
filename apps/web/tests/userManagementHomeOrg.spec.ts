import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import UserHomeOrgLine from '../src/components/UserHomeOrgLine.vue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const fetchMock = vi.mocked(apiFetch)

const answer = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ ok: status === 200, data }), { status, headers: { 'Content-Type': 'application/json' } })
const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

describe('UserHomeOrgLine (user detail)', () => {
  let app: App | null = null
  let root: HTMLDivElement
  const userId = ref('u1')

  const mount = async () => {
    app = createApp({ render: () => h(UserHomeOrgLine, { userId: userId.value }) })
    app.mount(root)
    await settle()
  }
  const text = () => root.querySelector('[data-testid="user-home-org"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? null

  beforeEach(() => {
    userId.value = 'u1'
    fetchMock.mockReset()
    root = document.createElement('div')
    document.body.appendChild(root)
  })
  afterEach(() => {
    app?.unmount()
    app = null
    root.remove()
  })

  it('shows the home organization and how many sync memberships were skipped', async () => {
    fetchMock.mockResolvedValue(answer({ home: { orgId: 'org-a' }, skippedBySync: [{}, {}] }))
    await mount()
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/users/u1/home-org')
    expect(text()).toContain('所属公司（组织）：org-a')
    expect(text()).toContain('2 条成员资格因归属其他公司被跳过')
  })

  it('says it is not set for a user without a home', async () => {
    fetchMock.mockResolvedValue(answer({ home: null, skippedBySync: [] }))
    await mount()
    expect(text()).toBe('所属公司（组织）：未确定')
  })

  it('shows nothing when the reader is refused or the request fails', async () => {
    fetchMock.mockResolvedValueOnce(answer(null, 403))
    await mount()
    expect(text()).toBeNull()
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    userId.value = 'u2'
    await settle()
    expect(text()).toBeNull()
  })

  it('drops a late answer for the user that was selected before', async () => {
    let release: (response: Response) => void = () => undefined
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    fetchMock.mockResolvedValueOnce(answer({ home: { orgId: 'org-b' }, skippedBySync: [] }))
    await mount()
    userId.value = 'u2'
    await settle()
    release(answer({ home: { orgId: 'org-a' }, skippedBySync: [] }))
    await settle()
    expect(text()).toBe('所属公司（组织）：org-b')
  })
})
