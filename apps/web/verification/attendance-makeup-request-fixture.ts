import type { Page } from '@playwright/test'

export const proof = 'https://example.com/synthetic-proof.png'
export const targetFingerprint = 'a'.repeat(64)

export async function mockAttendance(page: Page, withLeave = false, clock: { serverAt?: string; browserAt?: string; timezone?: string; unavailable?: boolean } = {}) {
  const posts: Record<string, unknown>[] = []
  const unexpected: string[] = []
  const rulesRequests: string[] = []
  const serverAt = clock.serverAt ?? '2026-04-15T02:00:00.000Z'
  const timezone = clock.timezone ?? 'Asia/Shanghai'
  const localDateParts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(serverAt)).map(part => [part.type, part.value]))
  const currentLocalDate = [localDateParts.year, localDateParts.month, localDateParts.day].join('-')
  await page.clock.setFixedTime(new Date(clock.browserAt ?? '2026-04-15T10:00:00+08:00'))
  await page.addInitScript(() => {
    localStorage.setItem('auth_token', 'synthetic-browser-test-token')
    localStorage.setItem('tenantId', 'synthetic-org')
    localStorage.setItem('metasheet_locale', 'zh-CN')
  })
  const emptyLists = new Set([
    '/api/attendance/records', '/api/attendance/requests',
    '/api/attendance/reports/requests', '/api/attendance/holidays',
    '/api/attendance/leave-types', '/api/attendance/overtime-rules',
    '/api/attendance/shift-swap-requests',
  ])
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const reply = (body: unknown, status = 200) => route.fulfill({ status, json: body })
    if (path === '/api/attendance/requests' && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>
      posts.push(body)
      if (!body.attachmentUrl) {
        return reply({ ok: false, error: { code: 'MAKEUP_PUNCH_ATTACHMENT_REQUIRED', message: 'Attachment required' } }, 422)
      }
      return reply({ ok: true, data: { id: 'synthetic-request', status: 'pending' } })
    }
    if (request.method() !== 'GET') {
      unexpected.push(`${request.method()} ${path}`)
      return route.abort()
    }
    if (path === '/api/auth/me') {
      return reply({ ok: true, data: { user: { id: 'synthetic-employee', tenantId: 'synthetic-org', roles: ['user'], permissions: ['attendance:read', 'attendance:write'] } } })
    }
    if (path === '/api/plugins') return reply([{ name: 'plugin-attendance', status: 'active' }])
    if (path === '/api/auth/session-orgs') {
      return reply({ success: true, data: { orgs: ['synthetic-org'], currentOrgId: 'synthetic-org' } })
    }
    if (path === '/api/attendance/anomalies') {
      return reply({ ok: true, data: { items: [
        { recordId: 'today-in', workDate: '2026-04-15', state: 'open', status: 'partial', suggestedRequestType: 'missed_check_in', request: null },
        { recordId: 'yesterday-in', workDate: '2026-04-14', state: 'open', status: 'partial', suggestedRequestType: 'missed_check_in', request: null },
        { recordId: 'yesterday-out', workDate: '2026-04-14', state: 'open', status: 'partial', suggestedRequestType: 'missed_check_out', request: null },
      ] } })
    }
    if (withLeave && path === '/api/attendance/leave-types') {
      return reply({ ok: true, data: { items: [{ id: 'annual', name: 'Annual', code: 'annual', defaultMinutesPerDay: 450, requiresAttachment: true, isActive: true }] } })
    }
    if (emptyLists.has(path)) return reply({ ok: true, data: { items: [], total: 0 } })
    if (path === '/api/attendance/summary') {
      return reply({ ok: true, data: { total_days: 0, total_minutes: 0 } })
    }
    if (path === '/api/attendance/employee-quick-action-icons') {
      return reply({ ok: true, data: { makeup: 'clock-plus', leave: 'calendar', overtime: 'moon', swap: 'swap' } })
    }
    if (path === '/api/attendance/rules/me') {
      rulesRequests.push(new URL(request.url()).search)
      return reply({ ok: true, data: {
        userId: 'synthetic-employee', orgId: 'synthetic-org',
        resolvedForDate: new URL(request.url()).searchParams.get('asOf') ?? serverAt.slice(0, 10),
        resolvedAt: clock.unavailable ? undefined : serverAt,
        attendanceTimeContext: {
          resolvedForInstant: serverAt, effectiveTimezone: timezone, timezoneSource: 'system_default',
          mode: 'default_only', policyVersion: 0, referenceId: 'synthetic-default-rule', version: 1,
          currentLocalDate, nextEffectiveBoundary: null,
        },
        assignment: { attendanceGroups: [], scheduleGroups: [] },
        runtimeRule: { timezone: clock.timezone ?? 'Asia/Shanghai', ...(withLeave ? { workStartTime: '09:00', workEndTime: '18:00' } : {}) }, punchPolicy: { merge: {} }, warnings: [],
      } })
    }
    if (path === '/api/attendance/timezone-context/me') {
      const workDate = new URL(request.url()).searchParams.get('workDate')
      if (!workDate || !/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
        unexpected.push(`${request.method()} ${path}`)
        return route.abort()
      }
      return reply({ ok: true, data: {
        orgId: 'synthetic-org', userId: 'synthetic-employee', workDate, timezone,
        contextFingerprint: targetFingerprint, frozen: false, referenceId: 'synthetic-default-rule',
        provenance: {
          timezone, source: 'system_default', mode: 'default_only',
          referenceId: 'synthetic-default-rule', version: 1, policyVersion: 0, calculationGroupMembership: null,
        },
        // Both fixture zones use UTC+08; the target window is the same 09:00–18:00 shift.
        window: { startAt: workDate + 'T01:00:00.000Z', endAt: workDate + 'T10:00:00.000Z' },
        rule: { workStartTime: '09:00', workEndTime: '18:00' }, isWorkingDay: true,
      } })
    }
    if (path === '/api/attendance/effective-calendar') {
      return reply({ ok: true, data: { mode: 'userId', from: '2026-04-01', to: '2026-04-30', timezone: 'Asia/Shanghai', items: [] } })
    }
    if (path === '/api/attendance/leave-balances/me') {
      return reply({ ok: true, data: { summary: { grantedMinutes: 0, usedMinutes: 0, remainingMinutes: 0 }, ledger: [] } })
    }
    unexpected.push(`${request.method()} ${path}`)
    return route.abort()
  })
  return { posts, unexpected, rulesRequests }
}
