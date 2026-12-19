import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { buildMultitableRoute } from '../src/router/multitableRoute'
import MultitableEmbedHost from '../src/multitable/views/MultitableEmbedHost.vue'

const startGrid = vi.hoisted(() => vi.fn())
vi.mock('../src/multitable/views/MultitableWorkbench.vue', () => ({
  default: defineComponent({ setup() { startGrid(); return () => h('div', 'grid') } }),
}))
vi.mock('../src/views/approval/BatchRoleFillPanel.vue', () => ({
  __esModule: true,
  default: defineComponent({
    props: {
      instanceId: { type: String, required: true },
      sheetId: { type: String, required: true },
      isZh: Boolean,
    },
    emits: ['close'],
    setup: (props, { emit }) => () => h('button', { onClick: () => emit('close') }, props.sheetId + '/' + props.instanceId),
  }),
}))

let app: App | undefined
async function open(query: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    buildMultitableRoute(MultitableEmbedHost),
    { path: '/approvals/:id', name: 'approval-detail', component: { render: () => h('span', 'approval') } },
  ] })
  await router.push('/multitable/items/batch?' + query)
  const host = document.createElement('div')
  document.body.append(host)
  app = createApp({ render: () => h(RouterView) })
  app.use(router).mount(host)
  return router
}

describe('role-scoped batch route', () => {
  afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.clearAllMocks() })
  it('mounts the scoped panel without starting the full sheet, then closes to the same approval', async () => {
    const router = await open('batchInstance=case-1')
    await vi.waitFor(() => expect(document.querySelector('button')?.textContent).toBe('items/case-1'))
    expect(startGrid).not.toHaveBeenCalled()
    document.querySelector('button')!.click()
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/approvals/case-1'))
    expect(startGrid).not.toHaveBeenCalled()
  })
  it.each(['batchInstance', 'batchInstance=one&batchInstance=two', 'batchInstance=a%2Fb'])('fails closed for %s', async query => {
    await open(query)
    expect(document.querySelector('[role=alert]')).not.toBeNull()
    expect(startGrid).not.toHaveBeenCalled()
  })
})
