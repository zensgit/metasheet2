import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import type { MetaBase } from '../src/multitable/types'
import { getBusinessTimezone, setBusinessTimezone } from '../src/multitable/utils/business-timezone'
import MultitableHomeView from '../src/views/MultitableHomeView.vue'

const listBases = vi.hoisted(() => vi.fn())
vi.mock('vue-router', async () => ({
  ...await vi.importActual<typeof import('vue-router')>('vue-router'),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('../src/multitable/api/client', () => ({
  multitableClient: { listBases, listTemplates: async () => ({ templates: [] }) },
}))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({ hasPermission: () => true }) }))
vi.mock('../src/stores/featureFlags', () => ({ useFeatureFlags: () => ({ hasFeature: () => true }) }))
vi.mock('../src/services/elearningGradebook', () => ({
  listGradebookCourses: async () => [{ privateTableId: 'private', title: '课程', version: 1, attemptCount: 1 }],
  listSharedGradeTables: async () => [{ tableId: 'shared', title: '分享', version: 1, ownerName: '测试组', role: 'editor' }],
}))

const { locale, setLocale } = useLocale()
const originalLocale = locale.value
const originalZone = getBusinessTimezone()
const layoutKey = 'metasheet:multitable:home:layout'
let app: App

async function renderCard(fields: Partial<MetaBase>) {
  setLocale('zh-CN')
  setBusinessTimezone('Asia/Shanghai')
  listBases.mockResolvedValue({ bases: [{ id: 'ordinary', name: '测试表', ...fields }] })
  const root = document.createElement('div')
  app = createApp(MultitableHomeView)
  app.component('router-link', { setup: (_, { slots }) => () => h('a', slots.default?.()) })
  app.mount(root)
  await nextTick()
  await nextTick()
  return root
}

afterEach(() => {
  app.unmount()
  localStorage.removeItem(layoutKey)
  setBusinessTimezone(originalZone)
  setLocale(originalLocale)
})

describe('MultitableHomeView creation metadata', () => {
  it('shows the business day and creator under the ordinary title in both layouts, excluding both grade cards', async () => {
    const root = await renderCard({ createdAt: '2026-01-31T17:00:00Z', creatorName: ' 测试组 ' })
    expect(root.querySelectorAll('.multitable-home__card')).toHaveLength(3)
    for (const list of [false, true]) {
      expect(root.querySelector('.multitable-home__grid--list') !== null).toBe(list)
      expect(root.querySelectorAll('.multitable-home__card-meta')).toHaveLength(1)
      expect(root.querySelector('.multitable-home__card-title + .multitable-home__card-meta')?.textContent)
        .toBe('创建于 2026-02-01 · 创建人 测试组')
      if (!list) {
        root.querySelector<HTMLButtonElement>('[aria-label="显示方式"] button:last-child')!.click()
        await nextTick()
      }
    }
    setLocale('en')
    await nextTick()
    expect(root.querySelector('.multitable-home__card-meta')?.textContent).toBe('Created on 2026-02-01 · Created by 测试组')
  })

  it.each([
    { fields: {}, zh: '创建于 未知 · 创建人 未知', en: 'Created on Unknown · Created by Unknown' },
    {
      fields: { createdAt: 'not-a-date', creatorName: '测试组' },
      zh: '创建于 未知 · 创建人 测试组', en: 'Created on Unknown · Created by 测试组',
    },
    {
      fields: { createdAt: '2026-02-01', creatorName: '  ' },
      zh: '创建于 2026-02-01 · 创建人 未知', en: 'Created on 2026-02-01 · Created by Unknown',
    },
  ])('falls back independently for $fields', async ({ fields, zh, en }) => {
    const root = await renderCard(fields)
    const meta = root.querySelector('.multitable-home__card-meta')
    expect(meta?.textContent).toBe(zh)
    setLocale('en')
    await nextTick()
    expect(meta?.textContent).toBe(en)
  })
})
