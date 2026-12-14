import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import DirectoryMemberComparison from '../src/components/directory/DirectoryMemberComparison.vue'
import {
  directoryManagementKey,
  type DirectoryManagementContext,
} from '../src/components/directory/useDirectoryManagement'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const selectedIntegration = ref({
  id: 'a',
  provider: 'dingtalk',
  status: 'active',
  config: { identityStatus: 'verified' },
})
let app: App | undefined
function mount() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(DirectoryMemberComparison)
  app.provide(directoryManagementKey, {
    selectedIntegration,
    formatDateTime: (v: string) => v,
  } as unknown as DirectoryManagementContext)
  app.mount(host)
  return host
}
const flush = async () => {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
  await nextTick()
}
const click = async (host: Element, label: string) => {
  const el = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(label))
  expect(el, label).toBeTruthy()
  el!.click()
  await flush()
}
function snapshot(count = 24) {
  return {
    rootDepartmentId: 'A',
    lastSuccessAt: '2026-12-01',
    departments: [
      { id: 'A', name: '工厂', path: '工厂', localDepartment: '一厂' },
      { id: 'B', name: '办公室', path: '办公室', localDepartment: null },
    ],
    members: Array.from({ length: count }, (_, i) => ({
      externalUserId: 'person-' + i,
      name: '员工 ' + i,
      selectionKey: String(i).padStart(64, '0'),
      departmentIds: i === 23 ? ['B'] : ['A'],
      category: i === 22 ? 'bound_pending' : i === 21 ? 'historical' : 'create',
      action: i === 22 ? 'grant' : i === 21 ? null : 'create',
      synced: i === 22,
      linked: i === 22,
      localAccount: i === 22 ? 'existing-user' : null,
      grantEnabled: false,
      reason: null,
    })),
  }
}
function response(data: unknown) {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
}
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  vi.resetAllMocks()
  selectedIntegration.value = {
    id: 'a',
    provider: 'dingtalk',
    status: 'active',
    config: { identityStatus: 'verified' },
  }
})
describe('directory member comparison', () => {
  it('drills into counts across pages and submits exactly the confirmed filtered creation with no grant', async () => {
    const data = snapshot()
    const post = vi.fn()
    vi.mocked(apiFetch).mockImplementation(async (_url, opts) => {
      if (opts?.method === 'POST') {
        const body = JSON.parse(String(opts.body))
        post(body)
        return response({
          items: body.members.map((m: { externalUserId: string }) => ({
            externalUserId: m.externalUserId,
            status: 'changed',
            message: '已创建',
          })),
        })
      }
      return response(data)
    })
    const host = mount()
    expect(apiFetch).not.toHaveBeenCalled()
    await click(host, '读取成员对照')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(20)
    const department = host.querySelector('select')!
    department.value = 'A'
    department.dispatchEvent(new Event('change'))
    await flush()
    expect(host.textContent).toContain('对应的本地部门为 一厂')
    await click(host, '可新建账号 21')
    await click(host, '下一页')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    await click(host, '核对批量操作')
    expect(host.textContent).toContain('创建并关联账号 21 人')
    expect(post).not.toHaveBeenCalled()
    await click(host, '确认提交')
    expect(post.mock.calls[0][0]).toEqual({
      action: 'create',
      members: data.members.slice(0, 21).map(({ externalUserId, selectionKey }) => ({ externalUserId, selectionKey })),
    })
    expect(host.textContent).toContain('批量结果 · 21 人')
  })
  it('filters by local account and requires a distinct explicit grant selection and confirmation', async () => {
    const data = snapshot()
    const calls: unknown[] = []
    vi.mocked(apiFetch).mockImplementation(async (_url, opts) => {
      if (opts?.method === 'POST') {
        calls.push(JSON.parse(String(opts.body)))
        return response({ items: [{ externalUserId: 'person-22', status: 'already_done', message: '无需重复操作' }] })
      }
      return response(data)
    })
    const host = mount()
    await click(host, '读取成员对照')
    const search = host.querySelector('input')!
    search.value = 'existing-USER'
    search.dispatchEvent(new Event('input'))
    await flush()
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    const select = host.querySelectorAll('select')[1]
    select.value = 'grant'
    select.dispatchEvent(new Event('change'))
    await flush()
    await click(host, '核对批量操作')
    await click(host, '取消')
    expect(calls).toEqual([])
    await click(host, '核对批量操作')
    await click(host, '确认提交')
    expect(calls).toEqual([
      { action: 'grant', members: [{ externalUserId: 'person-22', selectionKey: data.members[22].selectionKey }] },
    ])
    expect(host.textContent).toContain('无需重复操作')
  })
  it('discards a late response after the selected integration changes', async () => {
    let finish: (r: Response) => void = () => {}
    vi.mocked(apiFetch).mockImplementation(
      () =>
        new Promise((r) => {
          finish = r
        }),
    )
    const host = mount()
    await click(host, '读取成员对照')
    selectedIntegration.value = { ...selectedIntegration.value, id: 'b' }
    finish(response(snapshot()))
    await flush()
    expect(host.querySelector('table')).toBeNull()
  })
})
