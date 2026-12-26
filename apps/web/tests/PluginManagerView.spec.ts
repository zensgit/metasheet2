import { flushPromises, mount } from '@vue/test-utils'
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

afterEach(() => {
  vi.resetAllMocks()
  locale.isZh = false
})

it('explains the switch only on inactive cards', async () => {
  mockList([{ ...inactive, ...reason }, { name: 'other', status: 'active', ...reason }])
  const wrapper = mount(PluginManagerView)
  await flushPromises()
  const cards = wrapper.findAll('.plugin-card')
  expect(cards[0].text()).toContain('ELEARNING_ENABLED is off')
  expect(cards[1].text()).not.toContain('ELEARNING_ENABLED')
  wrapper.unmount()
})

it('keeps the localized Enable explanation when the refreshed inactive row lacks a reason', async () => {
  locale.isZh = true
  mockList([inactive])
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ runtime: { status: 'inactive', ...reason } }))
  mockList([inactive])
  const wrapper = mount(PluginManagerView)
  await flushPromises()
  expect(wrapper.text()).not.toContain('ELEARNING_ENABLED')
  await wrapper.get('.plugin-card__actions button').trigger('click')
  await flushPromises()
  expect(apiFetch).toHaveBeenCalledWith('/api/admin/plugins/plugin-elearning/enable', { method: 'POST' })
  expect(wrapper.get('.plugin-card').text()).toContain('功能开关 ELEARNING_ENABLED 未开启')
  wrapper.unmount()
})
