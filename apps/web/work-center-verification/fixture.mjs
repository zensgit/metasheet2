import { expect, test as base } from '@playwright/test'

const userId = 'usr_synthetic'
const orgId = 'org_synthetic'
const updatedAt = '2031-05-25T11:00:00.000Z'

function rows(total) {
  const approvals = ['出差申请', '采购申请', '用印申请'].map((title, index) => {
    const id = 'apv_mock_' + (index + 1)
    return { source: 'approval', id, title, href: '/approvals/' + id, updatedAt, actionable: index !== 2 }
  })
  const tasks = Array.from({ length: total }, (_, index) => {
    const id = 'tsk_mock_' + (index + 1)
    const dueDate = index === 104 ? '2021-02-03' : index === 1 ? '2022-10-07' : '2031-05-06'
    return {
      source: 'task', id, href: '/tasks/' + id, title: index ? '例行工作 ' + (index + 1) : '核对交付清单',
      dueDate, dueTime: null, dueAt: dueDate + 'T15:59:59.999Z',
      updatedAt: new Date(Date.parse(updatedAt) - (index + 1) * 60000).toISOString(),
    }
  })
  return [...approvals, ...tasks]
}

function taskDetail(item) {
  return {
    id: item.id, title: item.title, status: 'open', completionMode: 'all', createdBy: userId,
    dueAt: item.dueAt, dueDate: item.dueDate, dueTime: null, timeZone: 'Asia/Taipei',
    assignees: [{ userId, completedAt: null }], canComplete: false, canReopen: false, followers: [],
    canEdit: false, canManageMembers: false, canDelete: false, canComment: false, canLeave: false,
    version: 1, parentId: null, depth: 0, children: [], description: null,
    startDate: null, startTime: null, remindAt: null, listIds: [],
  }
}

function approvalDetail(item) {
  return {
    id: item.id, title: item.title, sourceSystem: 'platform', externalApprovalId: null, workflowKey: null,
    businessKey: null, status: 'pending', requester: { id: 'usr_requester', name: '申请成员' },
    subject: null, policy: { rejectCommentRequired: true }, currentStep: 1, totalSteps: 2,
    templateId: null, templateVersionId: null, publishedDefinitionId: null, requestNo: 'TEST-01',
    formSnapshot: {}, currentNodeKey: 'approval_1', version: 1, createdAt: updatedAt, updatedAt,
    assignments: [{ id: 'asgn_1', type: 'approval', assigneeId: userId, sourceStep: 1, nodeKey: 'approval_1', isActive: true, metadata: {} }],
    metadata: {}, canDecideCurrentNode: false,
  }
}

export const test = base.extend({
  openWork: async ({ page, context, baseURL, browser }, use, testInfo) => {
    expect(browser.browserType().name()).toBe(testInfo.project.name)
    let unexpected = 0
    page.on('pageerror', () => { unexpected++ })
    await context.routeWebSocket('**/*', socket => socket.close())
    await context.addInitScript(({ userId, orgId }) => {
      globalThis.__APPROVAL_MOCK__ = false
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('auth_token', 'h.' + btoa(JSON.stringify({ sub: userId, tenantId: orgId })).replaceAll('=', '') + '.s')
      localStorage.setItem('metasheet_locale', 'zh-CN')
    }, { userId, orgId })

    await use(async ({ total = 5, partial = false, taskOnly = false, holdCount = false, handler = false } = {}) => {
      const permissions = taskOnly ? ['tasks:read'] : ['approvals:read', 'tasks:read']
      const user = { id: userId, tenantId: orgId, role: 'user', permissions, name: '演示成员' }
      const features = { mode: 'platform', attendance: true, plm: false, workflow: true, tasks: true }
      const state = { items: rows(total), offsets: [], reads: 0, waiting: false }
      if (handler) state.items.push({
        source: 'handler', id: 'apv_mock_4', href: '/approvals/apv_mock_4', title: '归档材料', updatedAt,
      })
      const release = new Promise(resolve => { state.resume = resolve })

      await context.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        const path = url.pathname
        const reply = (json, status = 200) => route.fulfill({ json, status })
        const reject = () => { unexpected++; return route.abort() }
        if (url.origin !== baseURL) return reject()
        if (path === '/api/method-probe' && request.method() === 'DELETE') {
          return reply({ ok: true, method: 'DELETE', overridden: false })
        }
        if (path === '/socket.io/') return route.abort()
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/approvals/apv_mock_1/mark-read' && request.method() === 'POST') return reply({ ok: true })
        if (request.method() !== 'GET') return reject()
        if (path === '/api/auth/me') return reply({ success: true, data: { user, features } })
        if (path === '/api/admin/access-capabilities') return reply({ ok: true, data: { isPlatformAdmin: false, canManageScope: false, delegableNamespaces: [] } })
        if (path === '/api/plugins') return reply([])
        if (path === '/api/org-profiles/mine') return reply({ ok: true, data: [] })
        if (path === '/api/task-settings') return reply({ badgeScope: 'overdue', dailyReminderEnabled: false, defaultRemindPolicy: { mode: 'none' }, timeZone: 'Asia/Taipei' })
        if (path === '/api/tasks/context') return reply({ orgId })
        if (path === '/api/tasks/pending-count') return reply({ count: 1 })
        if (path === '/api/approvals/directory/resolve') return reply({ users: [] })
        if (path === '/api/approvals/pending-count') return reply({ count: 3, unreadCount: 1 })
        if (['/api/tasks', '/api/task-lists', '/api/task-groups', '/api/task-groups/items'].includes(path)) {
          return reply({ items: [], total: 0, nextCursor: null })
        }
        if (/^\/api\/tasks\/tsk_mock_\d+\/comments$/.test(path)) return reply({ items: [], nextCursor: null })
        if (/^\/api\/tasks\/tsk_mock_\d+\/people$/.test(path)) return reply({ people: {} })
        if (/^\/api\/approvals\/apv_mock_\d+\/history$/.test(path)) return reply([])
        const detail = state.items.find(item => path === '/api' + item.href)
        if (detail) return reply(detail.source === 'task' ? taskDetail(detail) : approvalDetail(detail))

        const selected = (url.searchParams.get('sources') || 'approval,task,handler').split(',')
        const sources = {}
        if (!taskOnly && selected.includes('approval')) sources.approval = 'ok'
        if (handler && !taskOnly && selected.includes('handler')) sources.handler = 'ok'
        if (selected.includes('task')) sources.task = partial ? 'unavailable' : 'ok'
        const items = state.items.filter(item => sources[item.source] === 'ok')
        if (path === '/api/todo/count') {
          if (holdCount && selected.join() === 'task') {
            holdCount = false
            state.waiting = true
            await release
            return reply({ code: 'UNAUTHORIZED' }, 401)
          }
          return reply({ count: items.length, sources })
        }
        const tasks = items.filter(item => item.source === 'task')
        if (path === '/api/todo/items') {
          state.reads++
          return reply({ items: [...items.filter(item => item.source !== 'task'), ...tasks.slice(0, 100)], sources })
        }
        if (path === '/api/tasks/pending') {
          const offset = Number(url.searchParams.get('offset'))
          state.offsets.push(offset)
          return reply({ items: tasks.slice(offset, offset + 100), total: tasks.length })
        }
        return reject()
      })
      await page.goto(taskOnly ? '/tasks' : '/todo', { waitUntil: 'domcontentloaded' })
      // A phone keeps only the to-do shortcut on the bar; the rest is behind the menu button.
      await expect(page.getByTestId(page.viewportSize().width > 768 ? 'nav-work-center' : 'nav-mobile-todo')).toBeVisible()
      return state
    })
    expect(unexpected, 'unhandled request or page error').toBe(0)
  },
})
