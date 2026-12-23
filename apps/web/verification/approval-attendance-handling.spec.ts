import { expect, test, type Page } from '@playwright/test'

async function openSession(page: Page, permissions: string[]) {
  const user = { id: 'handler', roles: ['member'], permissions, features: { attendanceApprovalCenter: true, attendance: true, workflow: true, mode: 'platform' } }
  await page.addInitScript(token => {
    localStorage.setItem('auth_token', token)
    localStorage.setItem('metasheet_locale', 'zh-CN')
    Object.assign(window, { __APPROVAL_MOCK__: false })
  }, 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ ...user, sub: user.id })).toString('base64url') + '.signature')
  return user
}

for (const outcome of ['approve', 'reject', 'forbidden', 'conflict', 'withdraw-swap'] as const) {
  test('attendance decision in the approval center: ' + outcome, async ({ page }, testInfo) => {
    const id = '01bad150-1111-4000-8888-000000000123'
    const user = await openSession(page, ['approvals:read', 'attendance:read', 'attendance:approve'])
    const owner = outcome === 'withdraw-swap' ? { user_id: user.id, user_name: '程珂' } : { user_id: 'employee-b', user_name: outcome === 'forbidden' ? null : '周宁' }
    const requestType = outcome === 'withdraw-swap' ? 'shift_swap' : 'time_correction'
    const otherId = '01bad150-1111-4000-8888-000000000456'
    let state = 'pending'
    const writes: unknown[] = []
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const url = new URL(route.request().url())
      const path = url.pathname
      if (path === '/api/auth/me') return route.fulfill({ json: { ok: true, data: { user } } })
      if (path === '/api/plugins') return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active' }] })
      if (path === '/api/attendance/approval-inbox') {
        const at = { request_type: requestType, work_date: '2026-12-07' }
        const items = [{ id: otherId, user_id: 'employee-a', user_name: '沈舟', ...at }, { id, ...owner, ...at }]
        const visible = items.filter(item => item.user_id !== user.id || url.searchParams.get('tab') === 'mine')
        return route.fulfill({ json: { ok: true, data: { items: visible, total: visible.length } } })
      }
      if (path === '/api/attendance/requests/' + id) return route.fulfill({ json: { ok: true, data: { request: {
        id, ...owner, request_type: requestType, status: state, metadata: state === 'rejected' ? { resolution: { comment: '请核对日期' } } : {}, reason: '更正上班时间', work_date: '2026-12-07',
      } } } })
      if (path === '/api/attendance/shift-swap-requests/' + id) {
        return route.fulfill({ json: { ok: true, data: { shiftSwap: { requestId: id, counterpartyStatus: 'pending' } } } })
      }
      if (route.request().method() === 'POST' && path.startsWith('/api/attendance/')) {
        writes.push([path, route.request().postDataJSON()])
        if (outcome === 'forbidden' || outcome === 'conflict') return route.fulfill({ status: outcome === 'forbidden' ? 403 : 409, json: { ok: false } })
        state = outcome === 'withdraw-swap' ? 'cancelled' : outcome === 'approve' ? 'approved' : 'rejected'
        return route.fulfill({ json: { ok: true } })
      }
      return route.fulfill({ json: { ok: true, data: { items: [], total: 0 } } })
    })
    if (outcome === 'approve') {
      await page.goto('/approvals/attendance')
      const workspace = page.locator('main.attendance-approvals')
      const first = page.getByRole('link', { name: '沈舟 (employee-a) · 时间更正 · 2026-12-07', exact: true })
      const selected = page.getByRole('link', { name: '周宁 (employee-b) · 时间更正 · 2026-12-07', exact: true })
      await expect(first).toHaveAttribute('href', new RegExp('requestId=' + otherId))
      await expect(selected).toHaveAttribute('href', new RegExp('requestId=' + id))
      await workspace.screenshot({ path: testInfo.outputPath('applicants.png') })
      await selected.click()
    } else {
      await page.goto('/attendance?section=attendance-overview-requests&requestId=' + id)
    }
    await expect(page).toHaveURL(new RegExp('/approvals/attendance.*requestId=' + id))
    await expect(page.getByRole('article')).toContainText('员工 · ' + (owner.user_name ?? '用户 ' + owner.user_id))
    if (outcome === 'approve') await page.locator('main.attendance-approvals').screenshot({ path: testInfo.outputPath('applicant-detail.png') })
    const reject = page.getByRole('button', { name: '驳回', exact: true })
    if (outcome !== 'withdraw-swap') await expect(reject).toBeDisabled()
    if (outcome === 'withdraw-swap') {
      await expect(page.getByRole('article').locator('form')).toHaveCount(0)
      await expect(page.getByText('不能办理与本人有关的考勤单', { exact: true })).toBeVisible()
      page.once('dialog', dialog => dialog.accept())
      await page.getByRole('button', { name: '撤回申请' }).click()
    } else if (outcome === 'reject') {
      await page.getByLabel('办理意见').fill('请核对日期')
      await reject.click()
    } else {
      await page.getByRole('button', { name: '批准', exact: true }).click()
    }
    if (outcome === 'forbidden' || outcome === 'conflict') {
      await expect(page.getByRole('alert').first()).toContainText(outcome === 'forbidden' ? '没有办理权限' : '单据状态已变更')
    } else {
      await expect(page.getByRole('article')).toContainText(outcome === 'withdraw-swap' ? '已取消' : outcome === 'approve' ? '已批准' : '已驳回')
      await expect(reject).toHaveCount(0)
      if (outcome === 'reject') await expect(page.getByRole('article')).toContainText('驳回说明 · 请核对日期')
    }
    const path = outcome === 'withdraw-swap' ? '/api/attendance/shift-swap-requests/' + id + '/cancel'
      : '/api/attendance/requests/' + id + '/' + (outcome === 'reject' ? 'reject' : 'approve')
    expect(writes).toEqual([[path, outcome === 'reject' ? { comment: '请核对日期' } : {}]])
    if (outcome === 'approve') await page.screenshot({ path: testInfo.outputPath('handled.png') })
  })
}

test('platform approval rows identify the attendance employee when a delegate filed the request', async ({ page }) => {
  const user = await openSession(page, ['approvals:read'])
  const day = '2026-12-07'
  const rows = [
    { id: 'approval-one', subject: { userId: 'employee-a', userName: '沈舟' }, requester: { id: 'employee-a', name: '沈舟' } },
    { id: 'approval-two', subject: { userId: 'employee-b', delegateId: 'scheduler', delegateName: '沈舟' }, requester: { id: 'employee-b', name: '代办人' } },
  ].map(row => ({ ...row, workflowKey: 'attendance.request', title: '时间更正 · ' + day,
    formSnapshot: { attendanceRequestId: 'request-' + row.subject.userId, userId: row.subject.userId } }))
  const reads: string[] = []
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/auth/me') return route.fulfill({ json: { ok: true, data: { user } } })
    if (url.pathname === '/api/plugins') return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active' }] })
    if (url.pathname === '/api/approvals') {
      reads.push(url.searchParams.get('workflowKey') ?? '')
      return route.fulfill({ json: { ok: true, data: rows, total: rows.length } })
    }
    return route.fulfill({ json: { ok: true, data: { items: [], total: 0 } } })
  })
  await page.goto('/approvals/attendance?tab=pending')
  await expect(page.getByRole('link', { name: '沈舟 (employee-a) · 时间更正 · ' + day, exact: true })).toHaveAttribute('href', /requestId=request-employee-a/)
  await expect(page.getByRole('link', { name: '用户 employee-b · 时间更正 · ' + day + ' · 代办人：沈舟 (scheduler)', exact: true })).toHaveAttribute('href', /requestId=request-employee-b/)
  await expect(page.getByText('代办人：沈舟 (scheduler)', { exact: false })).toBeVisible()
  expect(reads).toEqual(['attendance.request'])
})
