import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import { attendanceRequesterLabel, platformAttendanceRequester } from '../src/views/attendance/attendanceRequester'
import Details from '../src/views/approval/AttendanceApprovalRequestDetails.vue'
import { apiFetch } from '../src/utils/api'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: { value: true } }) }))
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async importOriginal => ({
  ...await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>(),
  readDeviceTimezone: () => 'America/New_York',
}))
const send = vi.mocked(apiFetch)
let app: App | null = null
let root: HTMLDivElement
let principal = 'person-a'
const request = (type: string, metadata: unknown = {}) => ({ id: 'request-a', request_type: type, metadata })
function mount(item = request('leave'), companyZone?: string | null, companyZoneState?: string) {
  const props = reactive({ request: item })
  root = document.createElement('div')
  document.body.appendChild(root)
  const zone = { ...(companyZone === undefined ? {} : { companyZone }), ...(companyZoneState ? { companyZoneState } : {}) }
  app = createApp({ render: () => h(Details as any, { request: props.request, ...zone }) })
  app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-a', () => principal))
  app.mount(root)
  return props
}
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); await nextTick() }
function reply(detail: object, status = 200) {
  return new Response(JSON.stringify({ ok: status === 200, data: { shiftSwap: detail } }), { status })
}
function swap(extra: object = {}) {
  return { requestId: 'request-a', orgId: 'org-a', requesterUserId: 'employee-a', counterpartyUserId: 'employee-b',
    requesterWorkDate: '2026-12-08', counterpartyWorkDate: '2026-12-09', requesterShiftLabel: '早班', counterpartyShiftLabel: '晚班',
    requesterSlotIndex: 0, counterpartySlotIndex: 2, counterpartyStatus: 'accepted', ...extra }
}
const values = () => Array.from(root.querySelectorAll('dd')).map(node => node.textContent)
beforeEach(() => {
  send.mockReset()
  principal = 'person-a'
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:private-photo')
    static revokeObjectURL = vi.fn()
  })
})
afterEach(() => { app?.unmount(); app = null; root?.remove(); vi.unstubAllGlobals() })

describe('attendance approval business details', () => {
  it.each(['missed_check_in', 'missed_check_out', 'time_correction', 'leave', 'overtime'])('keeps %s on its existing detail surface', (type) => {
    mount(request(type))
    expect(root.innerHTML).not.toContain('data-attendance-business-details')
    expect(send).not.toHaveBeenCalled()
  })

  it('shows outdoor decision facts while keeping coordinates and arbitrary metadata out of the DOM', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_out', occurredAt: '2026-12-07T20:00:00Z', timezone: 'Asia/Shanghai', detection: 'outside_geofence',
      location: { latitude: 'private-coordinate' }, photoFileId: 'photo-a', secret: 'private-extra' } }))
    expect(values()).toEqual(['下班卡', '2026/12/8 04:00:00 (+08:00 · 北京)', '+08:00 · 北京', '围栏外', '已附照片'])
    expect(root.textContent).not.toContain('private-coordinate')
    expect(root.textContent).not.toContain('private-extra')
    expect(root.querySelector('img')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('reads authorized trip facts and shows the entire itinerary window in the destination timezone', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', userId: 'traveller-a', destinationTimezone: 'Asia/Singapore',
        startAt: '2026-12-08T01:00:00.000Z', endAt: '2026-12-10T10:00:00.000Z', arrangement: { effectiveEndAt: '2026-12-09T10:00:00.000Z' } } } })))
    mount(request('business_trip', { businessTrip: { destinationTimezone: 'untrusted-metadata' } })); await flush()
    expect(send.mock.calls).toEqual([['/api/attendance/business-trip-requests/request-a?orgId=org-a']])
    expect(values()).toEqual(['traveller-a', '+08:00 · 新加坡', '2026-12-08 09:00:00', '2026-12-10 18:00:00', '2026-12-09 18:00:00'])
    expect(root.textContent).not.toContain('untrusted-metadata')
  })

  it('shows outdoor punch times in the company zone with the differing punch zone as a labeled secondary value', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-07T20:00:00Z', timezone: 'Asia/Tokyo', detection: 'marker' } }), 'Asia/Shanghai')
    const [direction, instant, zone] = Array.from(root.querySelectorAll('dd'))
    expect(direction.textContent).toBe('上班卡')
    expect(instant.querySelector('[data-attendance-zone-primary]')?.textContent).toBe('2026/12/8 04:00:00 (+08:00 · 北京)')
    expect(instant.querySelector('[data-attendance-zone-secondary]')?.textContent).toBe('申请时区 2026/12/8 05:00:00（+09:00 · 东京）')
    expect(zone.textContent).toBe('+09:00 · 东京')
    expect(root.textContent).not.toMatch(/utc|gmt|T20:00/i)
  })

  it('gives the secondary zone value a line of its own', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-07T20:00:00Z', timezone: 'Asia/Tokyo', detection: 'marker' } }), 'Asia/Shanghai')
    expect(getComputedStyle(root.querySelector('[data-attendance-zone-secondary]')!).display).toBe('block')
  })

  it('shows a placeholder for the outdoor punch while the company zone is loading, never another zone', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-07T20:00:00Z', timezone: 'Asia/Tokyo', detection: 'marker' } }), null, 'loading')
    expect(values()[1]).toBe('…')
    expect(root.querySelector('[data-attendance-zone-secondary]')).toBeNull()
  })

  it('shows the outdoor punch in the labeled device zone when the company zone is not set', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-07T20:00:00Z', timezone: 'UTC', detection: 'marker' } }), null, 'unset')
    expect(values()[1]).toBe('2026/12/7 15:00:00 (-05:00 · 纽约)')
  })

  it('shows trip times in the labeled device zone, destination time second, when the company zone is not set', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', userId: 'traveller-a', destinationTimezone: 'Asia/Tokyo',
        startAt: '2026-07-07T20:00:00Z', endAt: '2026-12-07T20:00:00Z' } } })))
    mount(request('business_trip'), null, 'unset'); await flush()
    expect(Array.from(root.querySelectorAll('[data-attendance-zone-primary]')).map(node => node.textContent))
      .toEqual(['2026/7/7 16:00:00 (-04:00 · 纽约)', '2026/12/7 15:00:00 (-05:00 · 纽约)'])
    expect(Array.from(root.querySelectorAll('[data-attendance-zone-secondary]')).map(node => node.textContent))
      .toEqual(['目的地时间 2026/7/8 05:00:00（+09:00 · 东京）', '目的地时间 2026/12/8 05:00:00（+09:00 · 东京）'])
  })

  it('keeps the trip rows in place with a placeholder while the company zone is loading', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', userId: 'traveller-a', destinationTimezone: 'Asia/Tokyo',
        startAt: '2026-12-08T01:00:00.000Z', endAt: '2026-12-10T10:00:00.000Z' } } })))
    mount(request('business_trip'), null, 'loading'); await flush()
    expect(Array.from(root.querySelectorAll('dt')).map(node => node.textContent)).toEqual(['出差员工', '目的地时区', '行程开始', '行程结束'])
    expect(values()).toEqual(['traveller-a', '+09:00 · 东京', '…', '…'])
  })

  it('hides the outdoor secondary value when the punch zone has the company offset', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-07T20:00:00Z', timezone: 'Asia/Taipei', detection: 'marker' } }), 'Asia/Shanghai')
    expect(root.querySelector('[data-attendance-zone-secondary]')).toBeNull()
    expect(values()[1]).toBe('2026/12/8 04:00:00 (+08:00 · 北京)')
  })

  it.each([
    ['Asia/Tokyo', ['目的地时间 2026/12/8 10:00:00（+09:00 · 东京）', '目的地时间 2026/12/10 19:00:00（+09:00 · 东京）', '目的地时间 2026/12/9 19:00:00（+09:00 · 东京）']],
    ['Asia/Singapore', []],
  ])('shows trip times in the company zone, with the %s destination time only when it differs', async (destination, secondary) => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', userId: 'traveller-a', destinationTimezone: destination,
        startAt: '2026-12-08T01:00:00.000Z', endAt: '2026-12-10T10:00:00.000Z', arrangement: { effectiveEndAt: '2026-12-09T10:00:00.000Z' } } } })))
    mount(request('business_trip'), 'Asia/Shanghai'); await flush()
    expect(Array.from(root.querySelectorAll('dt')).map(node => node.textContent)).toEqual(['出差员工', '目的地时区', '行程开始', '行程结束', '生效截止'])
    expect(Array.from(root.querySelectorAll('[data-attendance-zone-primary]')).map(node => node.textContent))
      .toEqual(['2026/12/8 09:00:00 (+08:00 · 北京)', '2026/12/10 18:00:00 (+08:00 · 北京)', '2026/12/9 18:00:00 (+08:00 · 北京)'])
    expect(Array.from(root.querySelectorAll('[data-attendance-zone-secondary]')).map(node => node.textContent)).toEqual(secondary)
    expect(root.textContent).not.toMatch(/utc|gmt/i)
  })

  it.each([{ orgId: 'org-b' }, { requestId: 'request-b' }])('rejects a mismatched trip detail %j', async (extra) => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', userId: 'wrong-trip-secret', ...extra } } })))
    mount(request('business_trip')); await flush()
    expect(root.textContent).not.toContain('wrong-trip-secret')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('最新详情不可用')
  })

  it('does not guess local trip times for an invalid destination timezone', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { request: { id: 'request-a', request_type: 'business_trip' },
      businessTrip: { requestId: 'request-a', orgId: 'org-a', destinationTimezone: 'invalid', startAt: '2026-12-08T01:00:00Z', endAt: 'invalid' } } })))
    mount(request('business_trip')); await flush()
    expect(values()).toEqual(['不可用', 'invalid', '不可用', '不可用'])
  })

  it('keeps denied trip details unavailable without falling back to unverified metadata', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 403 }))
    mount(request('business_trip', { businessTrip: { userId: 'unverified-trip-secret', destinationTimezone: 'Asia/Singapore' } })); await flush()
    expect(values()).toEqual(['不可用', '不可用', '不可用', '不可用'])
    expect(root.textContent).not.toContain('unverified-trip-secret')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('最新详情不可用')
  })

  it('renders unknown outdoor enums as unavailable instead of a valid direction or detection', () => {
    mount(request('outdoor_punch', { outdoorPunch: { eventType: 'unknown', detection: 'unknown', photoFileId: '../other' } }))
    expect(values()).toEqual(['不可用', '不可用', '不可用', '不可用', '未附照片'])
    expect(root.querySelector('button')).toBeNull()
  })

  it('shows a full dispatch window, employee, target context and one-based slot from the original request', () => {
    mount(request('schedule_dispatch', { scheduleDispatch: { userId: 'employee-a', targetScheduleGroupId: 'group-a', targetDepartmentRef: 'department-a',
      targetShiftLabel: '晚班', startDate: '2026-12-08', endDate: '2026-12-12', slotIndex: 1, sourceKey: 'private-source-key' } }))
    expect(values()).toEqual(['employee-a', 'group-a', 'department-a', '晚班', '2026-12-08', '2026-12-12', '2'])
    expect(root.textContent).not.toContain('private-source-key')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([-1, 3, '1', null])('never silently substitutes a valid slot for %s', (slotIndex) => {
    mount(request('schedule_dispatch', { scheduleDispatch: { slotIndex } }))
    expect(values().at(-1)).toBe('不可用')
  })

  it('loads current swap consent and both labelled source shifts within the captured organization', async () => {
    send.mockResolvedValue(reply(swap()))
    mount(request('shift_swap'))
    await flush()
    expect(send.mock.calls).toEqual([['/api/attendance/shift-swap-requests/request-a?orgId=org-a']])
    expect(values()).toEqual(['employee-a', '2026-12-08', '早班', '1', 'employee-b', '2026-12-09', '晚班', '3', '已同意'])
  })

  it.each(['pending', 'rejected', 'invalid'])('shows exact consent enum %s', async (status) => {
    send.mockResolvedValue(reply(swap({ counterpartyStatus: status })))
    mount(request('shift_swap')); await flush()
    expect(values().at(-1)).toBe(status === 'pending' ? '待对方确认' : status === 'rejected' ? '已拒绝' : '不可用')
  })

  it.each([{ orgId: 'org-b' }, { requestId: 'request-b' }])('rejects a mismatched detail response %j', async (extra) => {
    send.mockResolvedValue(reply(swap({ ...extra, counterpartyShiftLabel: 'mismatched-secret' })))
    mount(request('shift_swap')); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('最新详情不可用')
    expect(root.textContent).not.toContain('mismatched-secret')
    expect(values().at(-1)).toBe('不可用')
  })

  it('discards a previous request response after navigation', async () => {
    let finish!: (response: Response) => void
    send.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const props = mount(request('shift_swap'))
    props.request = request('schedule_dispatch', { scheduleDispatch: { userId: 'current-employee' } })
    await nextTick()
    finish(reply(swap({ counterpartyShiftLabel: 'old-secret' }))); await flush()
    expect(values()[0]).toBe('current-employee')
    expect(root.textContent).not.toContain('old-secret')
  })

  it('discards detail responses when the captured principal changes', async () => {
    let finish!: (response: Response) => void
    send.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    mount(request('shift_swap'))
    principal = 'person-b'
    finish(reply(swap({ counterpartyShiftLabel: 'old-principal-secret' }))); await flush()
    expect(root.textContent).not.toContain('old-principal-secret')
  })

  it('shows a denied detail read without claiming counterparty consent', async () => {
    send.mockResolvedValue(reply({}, 403))
    mount(request('shift_swap')); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('最新详情不可用')
    expect(values().at(-1)).toBe('不可用')
  })

  it('uses the authenticated file endpoint on demand, then revokes the private image URL on navigation', async () => {
    send.mockResolvedValue(new Response(new Blob(['image'], { type: 'image/png' }), { headers: { 'Content-Type': 'image/png' } }))
    const props = mount(request('outdoor_punch', { outdoorPunch: { photoFileId: 'photo-a' } }))
    root.querySelector<HTMLButtonElement>('button')!.click(); await flush()
    expect(send.mock.calls).toEqual([['/api/files/photo-a/download']])
    expect(root.querySelector('img')?.getAttribute('src')).toBe('blob:private-photo')
    props.request = request('leave'); await nextTick()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-photo')
    expect(root.querySelector('img')).toBeNull()
  })

  it.each([403, 404, 200])('keeps denied or unsafe photo evidence inaccessible (%s)', async (status) => {
    send.mockResolvedValue(new Response('<script>unsafe</script>', { status, headers: { 'Content-Type': 'text/html' } }))
    mount(request('outdoor_punch', { outdoorPunch: { photoFileId: 'photo-a' } }))
    root.querySelector<HTMLButtonElement>('button')!.click(); await flush()
    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('没有查看权限')
  })
})

describe('attendance applicant labels', () => {
  const zh = (_en: string, chinese: string) => chinese
  it.each([
    [' 沈舟 ', 'employee-a', '沈舟 (employee-a)'],
    [null, ' employee-b ', '用户 employee-b'],
    [' ', 'employee-c', '用户 employee-c'],
    [null, null, '--'],
  ])('formats the scoped display name or available identity', (name, id, expected) => {
    expect(attendanceRequesterLabel(name, id, zh)).toBe(expected)
  })
  it.each([
    [{ subject: { userId: 'a', userName: '员工甲' }, requester: { id: 'delegate', name: '代办人' } }, { id: 'a', name: '员工甲' }],
    [{ formSnapshot: { userId: 'b', userName: '员工乙' }, requester: { id: 'a', name: '员工甲' } }, { id: 'b', name: '' }],
    [{ formSnapshot: { userId: 'b' }, requester: { id: 'a', name: '员工甲' } }, { id: 'b', name: '' }],
    [{ subject: { userId: 'b' }, formSnapshot: { userId: 'a', userName: '员工甲' }, requester: { name: '代办人' } }, { id: 'b', name: '' }],
    [{ requester: { id: 'a', name: '员工甲' } }, { id: 'a', name: '' }],
    [{ requester: { id: 'a', name: 'a' } }, { id: 'a', name: '' }],
  ] as const)('binds the name to the attendance employee across platform snapshots', (row, expected) => {
    expect(platformAttendanceRequester(row)).toEqual(expected)
  })
})
