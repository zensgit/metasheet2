import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import AttendanceAuditLogsSection from '../src/views/attendance/AttendanceAuditLogsSection.vue'
import type {
  AttendanceAdminAuditLogItem,
  AttendanceAdminAuditSummaryRow,
} from '../src/views/attendance/useAttendanceAdminAuditLogs'

const deviceZone = vi.hoisted(() => ({ value: 'Asia/Tokyo' as string | null }))
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', () => ({
  readDeviceTimezone: () => deviceZone.value,
}))

let app: App | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'))
  useLocale().setLocale('en')
})

afterEach(() => {
  app?.unmount()
  app = null
  container?.remove()
  container = null
  useLocale().setLocale('en')
  vi.useRealTimers()
})

function mountSection(): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(AttendanceAuditLogsSection, {
    tr: (en: string, zh: string) => useLocale().isZh.value ? zh : en,
    audit: {
      auditLogActionPrefix: ref(''),
      auditLogErrorCode: ref(''),
      auditLogExporting: ref(false),
      auditLogFrom: ref(''),
      auditLogLoading: ref(false),
      auditLogPage: ref(1),
      auditLogQuery: ref(''),
      auditLogSelectedId: ref(''),
      auditLogStatusClass: ref(''),
      auditLogStatusKind: ref<'info' | 'error'>('info'),
      auditLogStatusMessage: ref(''),
      auditLogTo: ref(''),
      auditLogTotal: ref(0),
      auditLogTotalPages: ref(1),
      auditLogs: ref<AttendanceAdminAuditLogItem[]>([]),
      auditSummaryActions: ref<AttendanceAdminAuditSummaryRow[]>([]),
      auditSummaryErrors: ref<AttendanceAdminAuditSummaryRow[]>([]),
      auditSummaryLoading: ref(false),
      auditSummaryRowCount: ref(0),
      exportAuditLogsCsv: vi.fn(),
      loadAuditLogs: vi.fn(),
      loadAuditSummary: vi.fn(),
      reloadAuditLogs: vi.fn(),
      toggleAuditLogMeta: vi.fn(),
    },
    formatDateTime: (value: string | null | undefined) => value ?? '',
    formatJson: (value: unknown) => JSON.stringify(value) ?? '',
  })
  app.mount(container)
  return container
}

function hint(root: HTMLDivElement): HTMLElement | null {
  return root.querySelector<HTMLElement>('[data-audit-filter-timezone]')
}

describe('audit log filter timezone hint', () => {
  it.each([
    ['Asia/Tokyo', '+09:00 · Asia/Tokyo', '+09:00 · 东京'],
    ['America/New_York', '-04:00 · America/New_York', '-04:00 · 纽约'],
    ['Europe/Lisbon', '+01:00 · Europe/Lisbon', '+01:00 · Europe/Lisbon'],
  ])('identifies a device in %s in both languages', async (zone, enLabel, zhLabel) => {
    deviceZone.value = zone
    const root = mountSection()
    expect(hint(root)?.textContent?.trim()).toBe(`From and To are read in this device's timezone: ${enLabel}.`)
    expect(hint(root)?.textContent).not.toMatch(/utc|gmt/i)

    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(hint(root)?.textContent?.trim()).toBe(`“开始”和“结束”按这台设备的时区计算：${zhLabel}。`)
    expect(hint(root)?.textContent).not.toMatch(/utc|gmt/i)
  })

  it('shows only an offset without a place and hides the line when the zone becomes unreadable', async () => {
    deviceZone.value = 'Etc/GMT-7'
    const root = mountSection()
    expect(hint(root)?.textContent?.trim()).toBe('From and To are read in this device\'s timezone: +07:00.')
    expect(hint(root)?.textContent).not.toMatch(/utc|gmt/i)

    deviceZone.value = null
    useLocale().setLocale('zh-CN')
    await nextTick()
    expect(hint(root)).toBeNull()
  })
})
