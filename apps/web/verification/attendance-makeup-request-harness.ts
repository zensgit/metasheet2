// Real parent, form state and submit path. Only HTTP is mocked by Playwright.
import { createApp, h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import AttendanceView from '../src/views/AttendanceView.vue'
import '../src/styles/tokens.css'

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/attendance', component: AttendanceView, props: { mode: 'overview' } },
    // The real employee workspace links to this named route while rendering.
    // Keep its destination available so the harness exercises the same links.
    {
      path: '/approvals/attendance',
      name: 'approval-attendance',
      component: () => import('../src/views/approval/AttendanceApprovalWorkspace.vue'),
    },
  ],
})
await router.push('/attendance')
await router.isReady()
createApp({ render: () => h(RouterView) }).use(router).mount('#app')
