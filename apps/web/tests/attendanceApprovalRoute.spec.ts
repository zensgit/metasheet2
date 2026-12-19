const centerFlag = vi.hoisted(() => ({ enabled: false }))
vi.mock('../src/stores/featureFlags', async importOriginal => {
  const original = await importOriginal<typeof import('../src/stores/featureFlags')>()
  return { ...original, useFeatureFlags: () => {
    const flags = original.useFeatureFlags()
    return { ...flags, hasFeature: (key: Parameters<typeof flags.hasFeature>[0]) =>
      key === 'attendanceApprovalCenter' ? centerFlag.enabled : flags.hasFeature(key) }
  } }
})
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router'
import { appRoutes } from '../src/router/appRoutes'

// The real `/approvals/attendance` record and its real `beforeEnter`; only the page component is a
// stand-in, so a change to the guard or to the redirect target turns these cases red.
const Dummy = defineComponent({ render: () => h('div') })
const record = appRoutes.find(route => route.path === '/approvals/attendance') as RouteRecordRaw

function buildRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { ...record, component: Dummy } as RouteRecordRaw,
      { path: '/attendance', name: 'attendance', component: Dummy },
    ],
  })
}

describe('/approvals/attendance route', () => {
  it('is the guarded approval-center record', () => {
    expect(record).toBeTruthy()
    expect(record.name).toBe('approval-attendance')
    expect(typeof record.beforeEnter).toBe('function')
  })

  it('returns to the attendance workbench with the request id while the approval center is off', async () => {
    centerFlag.enabled = false
    const router = buildRouter()
    await router.push({ name: 'approval-attendance', query: { tab: 'pending', requestId: 'request-1' } })
    expect(router.currentRoute.value.name).toBe('attendance')
    expect(router.currentRoute.value.query).toEqual({ section: 'attendance-overview-requests', requestId: 'request-1' })
  })

  it('returns to the request section of the workbench without a request id while the approval center is off', async () => {
    centerFlag.enabled = false
    const router = buildRouter()
    await router.push({ name: 'approval-attendance', query: { tab: 'mine' } })
    expect(router.currentRoute.value.name).toBe('attendance')
    expect(router.currentRoute.value.query).toEqual({ section: 'attendance-overview-requests' })
  })

  it('opens the approval workspace while the approval center is on', async () => {
    centerFlag.enabled = true
    const router = buildRouter()
    await router.push({ name: 'approval-attendance', query: { tab: 'pending', requestId: 'request-1' } })
    expect(router.currentRoute.value.name).toBe('approval-attendance')
    expect(router.currentRoute.value.query).toEqual({ tab: 'pending', requestId: 'request-1' })
  })
})
