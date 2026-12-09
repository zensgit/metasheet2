import { expect, test } from '@playwright/test'

for (const enabled of [false, true]) {
  test(`delegated attendance administrator with attendanceAdmin=${enabled}`, async ({ page }, testInfo) => {
    const permissions = ['approvals:read', 'attendance:read', 'attendance:admin']
    const user = {
      id: 'delegated-member',
      tenantId: 'example-org',
      roles: ['member'],
      permissions,
      features: { attendance: true, attendanceAdmin: enabled, workflow: true, mode: 'platform' },
    }
    const payload = Buffer.from(JSON.stringify({ ...user, sub: user.id })).toString('base64url')
    await page.addInitScript((token) => {
      Object.assign(window, { __APPROVAL_MOCK__: false })
      localStorage.setItem('auth_token', token)
      localStorage.setItem('metasheet_locale', 'zh-CN')
    }, `eyJhbGciOiJub25lIn0.${payload}.signature`)
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const { pathname } = new URL(route.request().url())
      if (pathname === '/api/auth/me') return route.fulfill({ json: { ok: true, data: { user } } })
      if (pathname === '/api/plugins') return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active' }] })
      if (pathname === '/api/approvals') return route.fulfill({ json: { data: [], total: 0 } })
      return route.fulfill({ json: { ok: true, data: { items: [], total: 0 } } })
    })
    // With attendanceAdmin off the entry is not offered, so its endpoint probe is never sent.
    const probes: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/attendance/approval-flows') probes.push(request.url())
    })
    const probe = enabled
      ? page.waitForResponse((response) =>
        response.url().includes('/api/attendance/approval-flows?page=1&pageSize=1') && response.status() === 200)
      : null
    const listed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/approvals')
    await page.goto('/approvals')
    await listed
    if (probe) await probe
    const entry = page.getByTestId('approval-attendance-flows-entry')
    if (!enabled) {
      await expect(entry).toHaveCount(0)
      expect(probes).toEqual([])
      return
    }
    await entry.click()
    await expect(page).toHaveURL(/\/attendance\?tab=admin&section=attendance-admin-approval-flows$/)
    await expect(page.locator('#attendance-approval-name')).toBeVisible()
    await expect(page.locator('#attendance-approval-name')).toBeEditable()
    const screenshot = testInfo.outputPath('attendance-flow-editor.png')
    await page.screenshot({ path: screenshot })
    await testInfo.attach('流程编辑区', { path: screenshot, contentType: 'image/png' })
  })
}
