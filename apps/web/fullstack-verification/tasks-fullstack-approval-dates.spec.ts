import { randomUUID } from 'node:crypto'
import { expect, test, type Locator } from '@playwright/test'
import { account, localOrigin, login, request, tokenKey } from './support'

test('approval dates survive a New York submit, including leap day, minutes and half days', async ({ browser, browserName, baseURL }, info) => {
  const origin = localOrigin(baseURL)
  const name = `decision_${browserName}` as const
  const viewer = account(name)
  const org = viewer.id.slice(0, -name.length - 1)
  const reviewer = account('admin')
  if (!/^tf_[a-f0-9]{12}$/.test(org) || viewer.id !== org + '_' + name || reviewer.id !== org + '_admin' ||
      [viewer, reviewer].some(user => user.email !== user.id + '@tasks-fullstack.test')) throw new Error('Expected disposable accounts')

  // Keep the administrator out of the page. Revoke this role before the decision walk.
  const admin = await login('admin')
  const post = <T>(path: string, body: object) => request<T>('POST', path, body, admin)
  const key = 'd5_' + randomUUID().replace(/-/g, '')
  const role = await post<{ id: string }>('/api/roles', {
    id: key, name: key, permissions: ['approvals:read', 'approvals:write'],
  })
  expect(role.id === key).toBe(true)
  const openContext = (value: string) => browser.newContext({
    baseURL: origin, locale: 'zh-CN', timezoneId: 'America/New_York',
    storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: tokenKey, value }] }] },
  })
  const fillInstant = async (group: Locator, date: string, time: string) => {
    await group.locator('.ms-date__input').fill(date)
    const input = group.locator('.ms-time-picker input')
    await input.fill(time)
    await input.press('Tab')
    await expect(input).toHaveValue(time)
  }
  let trialId = ''
  const grant = (action: 'assign' | 'unassign', roleId = key) =>
    post<{ roleHeld: boolean }>(`/api/admin/users/${encodeURIComponent(viewer.id)}/roles/${action}`, { roleId })
  expect((await grant('assign')).roleHeld).toBe(true)
  try {
    const body = {
      key, name: '日期核对',
      formSchema: { fields: [
        { id: 'day', type: 'date', label: '工作日期', required: true },
        { id: 'at', type: 'datetime', label: '约定时刻', required: true },
        { id: 'half', type: 'date_range', label: '半天区间', required: true,
          props: { dateType: 'date_half_day', startLabel: '开始', endLabel: '结束' } },
        { id: 'span', type: 'date_range', label: '分钟区间', required: true,
          props: { dateType: 'date_minute', startLabel: '开始', endLabel: '结束' } },
        { id: 'rows', type: 'detail', label: '明细', required: true, columns: [
          { id: 'due', type: 'date', label: '到期日', required: true },
          { id: 'arrival', type: 'datetime', label: '到达', required: true },
        ] },
      ] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '开始', config: {} },
          { key: 'review', type: 'approval', name: '核对', config: {
            assigneeSources: [{ kind: 'static_user', userIds: [reviewer.id] }], approvalMode: 'single', emptyAssigneePolicy: 'error',
          } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'review' }, { key: 'e2', source: 'review', target: 'end' }],
      },
    }
    const template = await post<{ id: string }>('/api/approval-templates', body)
    const draft = await post<{ id: string }>('/api/approval-templates', {
      ...body, key: key + '_draft', name: '日期试填',
      formSchema: { fields: [
        ...body.formSchema.fields.filter(field => field.type !== 'detail'),
        { id: 'days', type: 'date_range', label: '整日区间', required: true,
          props: { dateType: 'date', startLabel: '开始', endLabel: '结束' } },
      ] },
    })
    expect(Boolean(draft.id) && draft.id !== template.id).toBe(true)
    trialId = encodeURIComponent(draft.id)
    expect(Boolean(template.id)).toBe(true)
    const tid = encodeURIComponent(template.id)
    await post(`/api/approval-templates/${tid}/publish`, { policy: { allowRevoke: true }, orgId: org })

    const value = await login(name)
    const context = await openContext(value)
    try {
      await context.addInitScript(() => Object.defineProperty(globalThis, '__APPROVAL_MOCK__', { value: false }))
      const page = await context.newPage()
      let creates = 0
      page.on('request', r => {
        if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/approvals') creates++
      })
      await page.goto(`/approvals/new/${tid}`)
      const form = page.locator('.approval-new__form')
      const field = (label: string) => form.locator('.el-form-item').filter({ hasText: label })
      const day = field('工作日期').locator('.ms-date__input')
      await day.fill('20280228')
      await field('工作日期').locator('.ms-date__button').press('Enter')
      await expect(page.locator('[data-date="2028-02-28"]')).toBeFocused()
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('Enter')
      await expect(day).toHaveValue('2028-02-29')
      await day.fill('20270229')
      await day.press('Enter')
      await expect(day).toHaveAttribute('aria-invalid', 'true')
      await day.press('Escape')
      await expect(day).toHaveValue('2028-02-29')

      await fillInstant(field('约定时刻'), '2028-02-29', '23:37')
      const half = field('半天区间')
      const span = field('分钟区间')
      await fillInstant(half.locator('.ms-date-time-picker').first(), '2028-02-29', '09:00')
      await fillInstant(half.locator('.ms-date-time-picker').last(), '2028-02-29', '13:00')
      await expect(half.getByTestId('approval-date-range-duration-value')).toHaveText(/^4 (小时|h)$/)
      await fillInstant(span.locator('.ms-date-time-picker').first(), '2028-02-29', '23:58')
      await fillInstant(span.locator('.ms-date-time-picker').last(), '2028-03-01', '00:01')
      await expect(span.getByTestId('approval-date-range-duration-value')).toHaveText(/^3 (分钟|min)$/)
      await form.locator('.approval-new__detail-actions button').click()
      const row = form.locator('.approval-new__detail-table .el-table__body tbody tr')
      await row.locator('.ms-date__input').first().fill('2028-03-01')
      await fillInstant(row.locator('.ms-date-time-picker'), '2028-03-01', '10:30')
      const instant = field('约定时刻')
      await fillInstant(instant, '2026-03-08', '02:30')
      await expect(instant.locator('.ms-time-picker input')).toHaveAttribute('aria-invalid', 'true')
      await expect(instant.getByRole('alert')).toContainText('请改为实际存在的时刻')
      const submit = form.locator('.approval-new__submit .el-button--primary')
      if (await submit.isEnabled()) await submit.click()
      await expect(instant.locator('.ms-time-picker input')).toHaveValue('02:30')
      expect(creates).toBe(0)
      const clock = instant.locator('.ms-time-picker input')
      await clock.press('Escape')
      await expect(clock).toBeFocused()
      await expect(clock).toHaveValue('23:37')
      await expect(instant.locator('.ms-date__input')).toHaveValue('2026-03-08')
      await expect(clock).not.toHaveAttribute('aria-invalid', 'true')
      await expect(instant.getByRole('alert')).toHaveCount(0)
      expect(creates).toBe(0)
      await fillInstant(instant, '2028-02-29', '23:37')
      await expect(instant.getByRole('alert')).toHaveCount(0)
      expect(creates).toBe(0)
      await form.screenshot({ path: info.outputPath('tasks-fullstack-approval-dates.png') })

      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/approvals'),
        form.locator('.approval-new__submit .el-button--primary').click(),
      ])
      expect(response.status()).toBe(201)
      const expected = {
        day: '2028-02-29', at: '2028-03-01T04:37:00.000Z',
        half: { start: '2028-02-29T09:00:00', end: '2028-02-29T13:00:00' },
        span: { start: '2028-02-29T23:58:00', end: '2028-03-01T00:01:00' },
        rows: [{ due: '2028-03-01', arrival: '2028-03-01T15:30:00.000Z' }],
      }
      expect(response.request().postDataJSON().formData).toEqual(expected)
      const { id } = await response.json()
      expect(Boolean(id)).toBe(true)
      const path = '/approvals/' + encodeURIComponent(id)
      await page.waitForURL(url => url.pathname === path)
      const saved = await request<{ formSnapshot: unknown }>('GET', '/api' + path, undefined, value)
      expect(saved.formSnapshot).toEqual(expected)
      expect(creates).toBe(1)
    } finally {
      await context.close()
    }
  } finally {
    expect((await grant('unassign')).roleHeld).toBe(false)
  }

  // The try-run editor skips detail rows. Use a separate saved draft and a fresh author session.
  const authorKey = key + '_sample'
  const author = await post<{ id: string }>('/api/roles', {
    id: authorKey, name: authorKey, permissions: ['approvals:read', 'approval-templates:manage'],
  })
  expect(author.id === authorKey).toBe(true)
  const setAuthorAccess = async (enabled: boolean) => {
    const result = await request<{ namespaceAdmissions: {
      namespace: string; hasRole: boolean; effective: boolean
    }[] }>('PATCH', `/api/admin/users/${encodeURIComponent(viewer.id)}/namespaces/approval-templates/admission`, { enabled }, admin)
    const admission = result.namespaceAdmissions.find(item => item.namespace === 'approval-templates')
    expect(admission?.hasRole).toBe(true)
    expect(admission?.effective).toBe(enabled)
  }
  expect((await grant('assign', authorKey)).roleHeld).toBe(true)
  try {
    await setAuthorAccess(true)
    const value = await login(name)
    const context = await openContext(value)
    try {
      await context.addInitScript(() => Object.defineProperty(globalThis, '__APPROVAL_MOCK__', { value: false }))
      const page = await context.newPage()
      const endpoint = `/api/approval-templates/${trialId}/route-preview`
      const writes: boolean[] = []
      page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method()) && /^\/api\/approval(s|-templates)(\/|$)/.test(path)) {
          writes.push(req.method() === 'POST' && path === endpoint)
        }
      })
      const editor = `/approval-templates/${trialId}/edit`
      const [me] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/auth/me'),
        page.goto(editor),
      ])
      expect(me.status()).toBe(200)
      const { data } = await me.json()
      expect(data?.user?.id === viewer.id).toBe(true)
      expect(data.user.permissions.includes('approval-templates:manage')).toBe(true)
      expect(new URL(page.url()).pathname === editor).toBe(true)
      const review = page.getByTestId('approval-template-section-review')
      await expect(review).toBeVisible()
      await review.click()
      const panel = page.getByTestId('approval-template-tryrun-panel')
      const field = (label: string) => panel.getByTestId('approval-template-tryrun-field').filter({ hasText: label })
      const day = field('工作日期').locator('.ms-date__input')
      await day.fill('20280229')
      await fillInstant(field('约定时刻'), '2028-02-29', '23:37')
      const days = field('整日区间').locator('.ms-date__input')
      await expect(days).toHaveCount(2)
      await days.first().fill('2028-02-29')
      await days.last().fill('2028-03-01')
      const half = field('半天区间').locator('.ms-date-time-picker')
      const span = field('分钟区间').locator('.ms-date-time-picker')
      await expect(half).toHaveCount(2)
      await expect(span).toHaveCount(2)
      await fillInstant(half.first(), '2028-02-29', '09:00')
      await fillInstant(half.last(), '2028-02-29', '13:00')
      await fillInstant(span.first(), '2028-02-29', '23:58')
      await fillInstant(span.last(), '2028-03-01', '00:01')
      const run = panel.getByTestId('approval-template-tryrun-button')
      await expect(run).toBeEnabled()
      await day.fill('20270229')
      await day.press('Tab')
      await expect(day).toHaveAttribute('aria-invalid', 'true')
      if (await run.isEnabled()) await run.click()
      expect(writes).toEqual([])
      await day.press('Escape')
      await expect(day).toHaveValue('2028-02-29')
      const [preview] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === endpoint),
        run.click(),
      ])
      expect(preview.status()).toBe(200)
      expect(preview.request().postDataJSON()).toEqual({ sampleFormData: {
        day: '2028-02-29', at: '2028-03-01T04:37:00.000Z',
        days: { start: '2028-02-29', end: '2028-03-01' },
        half: { start: '2028-02-29T09:00:00', end: '2028-02-29T13:00:00' },
        span: { start: '2028-02-29T23:58:00', end: '2028-03-01T00:01:00' },
      } })
      expect(await preview.json()).toMatchObject({ route: [{ nodeKey: 'review' }], truncated: false })
      await expect(panel.getByTestId('approval-template-tryrun-node')).toHaveCount(1)
      await panel.locator('.template-authoring__grid').last().screenshot({ path: info.outputPath('tasks-fullstack-approval-tryrun.png') })
      await day.fill('2028-03-01')
      await expect(panel.getByTestId('approval-template-tryrun-result')).toHaveCount(0)
      expect(writes).toEqual([true])
    } finally {
      await context.close()
    }
  } finally {
    try {
      await setAuthorAccess(false)
    } finally {
      expect((await grant('unassign', authorKey)).roleHeld).toBe(false)
    }
  }
})
