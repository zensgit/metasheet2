import { expect, test } from '@playwright/test'

for (const outcome of ['approve', 'reject', 'forbidden', 'conflict', 'withdraw-swap'] as const) {
  test('attendance decision in the approval center: ' + outcome, async ({ page }, testInfo) => {
    const id = '01bad150-1111-4000-8888-000000000123'
    const user = { id: 'reviewer', roles: ['member'], permissions: ['approvals:read', 'attendance:read', 'attendance:approve'],
      features: { attendance: true, workflow: true, mode: 'platform' } }
    await page.addInitScript((token) => {
      localStorage.setItem('auth_token', token)
      localStorage.setItem('metasheet_locale', 'zh-CN')
      Object.assign(window, { __APPROVAL_MOCK__: false })
    }, 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ ...user, sub: user.id })).toString('base64url') + '.signature')
    let state = 'pending'
    const writes: unknown[] = []
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const url = new URL(route.request().url())
      const path = url.pathname
      if (path === '/api/auth/me') return route.fulfill({ json: { ok: true, data: { user } } })
      if (path === '/api/plugins') return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active' }] })
      if (path === '/api/approvals') {
        const rows = url.searchParams.get('workflowKey') === 'attendance.request' ? [{ id: 'a1', workflowKey: 'attendance.request', title: '补卡申请', formSnapshot: { attendanceRequestId: id } }] : []
        return route.fulfill({ json: { data: rows, total: rows.length } })
      }
      if (path === '/api/attendance/requests/' + id) return route.fulfill({ json: { ok: true, data: { request: {
        id, user_id: outcome === 'withdraw-swap' ? 'reviewer' : 'employee', request_type: outcome === 'withdraw-swap' ? 'shift_swap' : 'time_correction', status: state, metadata: state === 'rejected' ? { resolution: { comment: '请核对日期' } } : {}, reason: '更正上班时间', work_date: '2026-12-07',
      } } } })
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
      await page.getByRole('link', { name: '补卡申请' }).click()
    } else {
      await page.goto('/attendance?section=attendance-overview-requests&requestId=' + id)
    }
    await expect(page).toHaveURL(new RegExp('/approvals/attendance.*requestId=' + id))
    const reject = page.getByRole('button', { name: '驳回', exact: true })
    await expect(reject).toBeDisabled()
    if (outcome === 'withdraw-swap') {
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
