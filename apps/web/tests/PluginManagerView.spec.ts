import { createApp, nextTick, type App } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import PluginManagerView from '../src/views/PluginManagerView.vue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const locale = vi.hoisted(() => ({ isZh: false }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => locale }))

const inactive = { name: 'plugin-elearning', status: 'inactive' }
const reason = { reasonCode: 'FEATURE_SWITCH_OFF', switchName: 'ELEARNING_ENABLED' }

function mockList(list: Record<string, string>[]) {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ list }))
    .mockResolvedValueOnce(Response.json({ data: { items: [] } }))
}

let app: App | undefined

async function flushView() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function mountView() {
  const root = document.createElement('div')
  app = createApp(PluginManagerView)
  app.mount(root)
  await flushView()
  return root
}

afterEach(() => {
  app?.unmount()
  app = undefined
  vi.resetAllMocks()
  locale.isZh = false
})

it('explains the switch only on inactive cards', async () => {
  mockList([{ ...inactive, ...reason }, { name: 'other', status: 'active', ...reason }])
  const root = await mountView()
  const cards = root.querySelectorAll('.plugin-card')
  expect(cards[0].textContent).toContain('ELEARNING_ENABLED is off')
  expect(cards[1].textContent).not.toContain('ELEARNING_ENABLED')
})

it.each([
  { isZh: false, instruction: 'After restarting, click Enable.' },
  { isZh: true, instruction: '重启后，请点击 Enable 启用插件。' },
])('adds the Enable step only for disabled registry entries (isZh=$isZh)', async ({ isZh, instruction }) => {
  locale.isZh = isZh
  mockList([
    { ...inactive, ...reason, registryStatus: 'disabled' },
    { ...inactive, ...reason, name: 'other', registryStatus: 'enabled' },
  ])
  const root = await mountView()
  const cards = root.querySelectorAll('.plugin-card')
  expect(cards[0].textContent).toContain(instruction)
  expect(cards[1].textContent).not.toContain(instruction)
})

it('keeps the localized Enable explanation when the refreshed inactive row lacks a reason', async () => {
  locale.isZh = true
  mockList([inactive])
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ runtime: { status: 'inactive', ...reason } }))
  mockList([inactive])
  const root = await mountView()
  expect(root.textContent).not.toContain('ELEARNING_ENABLED')
  root.querySelector<HTMLButtonElement>('.plugin-card__actions button')!.click()
  await flushView()
  expect(apiFetch).toHaveBeenCalledWith('/api/admin/plugins/plugin-elearning/enable', { method: 'POST' })
  expect(root.querySelector('.plugin-card')?.textContent).toContain('功能开关 ELEARNING_ENABLED 未开启')
})
