import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import Card from '../src/views/attendance/AttendanceBusinessTripRequestCard.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const send = vi.mocked(apiFetch)
const operationId = '00000000-0000-4000-8000-000000000001'
let app: App | null = null
let container: HTMLDivElement | null = null
const refresh = vi.fn(async () => {})
function fixture(translate: (en: string, zh: string) => string = (_en, zh) => zh) {
  const guard = createAttendanceSessionGuard('org-a', () => 'principal-a')
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(Card, { tr: translate, refreshRequests: refresh })
  app.provide(attendanceSessionGuardKey, guard)
  app.mount(container)
  const root = container
  const edit = async (selector: string, value: string) => {
    const input = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector)!
    input.value = value
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    await nextTick()
  }
  const open = async () => { root.querySelector<HTMLButtonElement>('[data-trip-open]')!.click(); await nextTick() }
  const fill = async (zone = 'Asia/Singapore', start = '2026-10-15T09:00', end = '2026-10-15T18:00') => {
    await open()
    await edit('[data-trip-zone]', zone)
    await edit('[data-trip-local="startAt"]', start)
    await edit('[data-trip-local="endAt"]', end)
  }
  const submit = async () => {
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await nextTick()
  }
  return { guard, root, fill, edit, submit }
}
function reply(orgId = 'org-a'): Response {
  return new Response(JSON.stringify({ ok: true, data: {
    request: { id: 'request-a' },
    businessTrip: { requestId: 'request-a', orgId, destinationTimezone: 'Asia/Singapore',
      startAt: '2026-10-15T01:00:00.000Z', endAt: '2026-10-15T10:00:00.000Z' },
  } }))
}
function body(): Record<string, string> {
  return JSON.parse(String(send.mock.calls[0][1]?.body))
}
beforeEach(() => {
  send.mockReset()
  refresh.mockClear()
  vi.stubGlobal('crypto', { randomUUID: () => operationId })
})
afterEach(() => {
  app?.unmount(); app = null; container?.remove(); container = null
  useLocale().setLocale('en')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('business trip destination timezone form', () => {
  it('does not read or write before explicit submission', () => {
    fixture()
    expect(send).not.toHaveBeenCalled()
  })
  it('shows both unique destination offsets before submitting', async () => {
    const f = fixture()
    await f.fill()
    expect(f.root.querySelector('[data-trip-offset="startAt"]')?.textContent).toContain('+08:00')
    expect(f.root.querySelector('[data-trip-offset="endAt"]')?.textContent).toContain('+08:00')
    expect(f.root.querySelector('[data-trip-offset="startAt"]')?.textContent).not.toMatch(/utc|gmt/i)
    expect(f.root.querySelector('[data-trip-offset="endAt"]')?.textContent).not.toMatch(/utc|gmt/i)
    expect(send).not.toHaveBeenCalled()
  })
  it('shows the actual offset independently at each endpoint across a DST change', async () => {
    const f = fixture()
    await f.fill('America/New_York', '2026-07-01T09:00', '2026-12-01T18:00')
    expect(f.root.querySelector('[data-trip-offset="startAt"]')?.textContent).toContain('-04:00')
    expect(f.root.querySelector('[data-trip-offset="endAt"]')?.textContent).toContain('-05:00')
    expect(f.root.querySelector('[data-trip-offset="startAt"]')?.textContent).not.toMatch(/utc|gmt/i)
    expect(send).not.toHaveBeenCalled()
  })
  it('labels the selected zone with the confirmed later fold offset', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-01T15:00:00Z'))
    const f = fixture()
    await f.fill('America/New_York', '2026-11-01T01:30', '2026-11-01T03:00')
    await f.edit('[data-trip-fold="startAt"]', '2026-11-01T06:30:00.000Z')
    const ny = f.root.querySelector<HTMLOptionElement>('[data-trip-zone] option[value="America/New_York"]')
    expect(ny?.textContent).toContain('-05:00')
    expect(ny?.textContent).not.toContain('-04:00')
    expect(ny?.textContent).not.toMatch(/utc|gmt/i)
    vi.useRealTimers()
  })
  it('anchors option labels at the entered start and sorts by offset, then place', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-14T15:00:00Z'))
    const f = fixture()
    f.root.querySelector<HTMLButtonElement>('[data-trip-open]')!.click()
    await nextTick()
    const values = () => Array.from(f.root.querySelectorAll<HTMLOptionElement>('[data-trip-zone] option')).map(option => option.value)
    const opened = values()
    expect(opened.indexOf('America/St_Johns')).toBeGreaterThanOrEqual(0)
    expect(opened.indexOf('America/Sao_Paulo')).toBeGreaterThan(opened.indexOf('America/St_Johns'))
    await f.edit('[data-trip-local="startAt"]', '2026-07-01T09:00')
    const ny = f.root.querySelector<HTMLOptionElement>('[data-trip-zone] option[value="America/New_York"]')
    expect(ny?.textContent).toContain('-04:00')
    expect(ny?.textContent).not.toContain('-05:00')
    expect(ny?.textContent).not.toMatch(/utc|gmt/i)
    expect(ny?.value).toBe('America/New_York')
    vi.useRealTimers()
  })
  it('sorts one offset by the zh place name', async () => {
    useLocale().setLocale('zh-CN')
    const f = fixture()
    f.root.querySelector<HTMLButtonElement>('[data-trip-open]')!.click()
    await nextTick()
    const values = Array.from(f.root.querySelectorAll<HTMLOptionElement>('[data-trip-zone] option')).map(option => option.value)
    const shanghai = values.indexOf('Asia/Shanghai')
    const hongKong = values.indexOf('Asia/Hong_Kong')
    expect(shanghai).toBeGreaterThanOrEqual(0)
    expect(shanghai).toBeLessThan(hongKong)
    expect(f.root.querySelector('[data-trip-zone] option[value="Asia/Shanghai"]')?.textContent).toContain('北京')
    expect(f.root.querySelector('[data-trip-zone] option[value="Asia/Hong_Kong"]')?.textContent).toContain('香港')
    useLocale().setLocale('en')
  })
  it('posts exact destination UTC endpoints through the dedicated route', async () => {
    send.mockResolvedValueOnce(reply())
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledOnce() })
    expect(send.mock.calls[0][0]).toBe('/api/attendance/business-trip-requests')
    expect(body()).toEqual({ destinationTimezone: 'Asia/Singapore', startAt: '2026-10-15T01:00:00.000Z',
      endAt: '2026-10-15T10:00:00.000Z', operationId })
    expect(f.root.textContent).toContain('出差申请已提交，审批通过后生效。')
  })
  it('requires an explicit choice for a repeated destination time', async () => {
    send.mockRejectedValueOnce(new Error('network'))
    const f = fixture()
    await f.fill('America/New_York', '2026-11-01T01:30', '2026-11-01T03:00')
    await f.submit()
    expect(send).not.toHaveBeenCalled()
    await f.edit('[data-trip-fold="startAt"]', '2026-11-01T06:30:00.000Z')
    await f.submit()
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce() })
    expect(body().startAt).toBe('2026-11-01T06:30:00.000Z')
    expect(body().endAt).toBe('2026-11-01T08:00:00.000Z')
  })
  it.each([
    {
      locale: 'en',
      placeholder: 'Which of the two repeated times do you mean?',
      labels: [
        'First time (before the clocks go back, -04:00)',
        'Second time (after the clocks go back, -05:00)',
      ],
    },
    {
      locale: 'zh-CN',
      placeholder: '这个时间出现两次，你指的是哪一次？',
      labels: ['第一次（拨回之前，-04:00）', '第二次（拨回之后，-05:00）'],
    },
  ])('labels and submits either New York repeated time in $locale', async ({ locale, placeholder, labels }) => {
    useLocale().setLocale(locale)
    send.mockRejectedValue(new Error('network'))
    const f = fixture((en, zh) => locale === 'zh-CN' ? zh : en)
    await f.fill('America/New_York', '2026-11-01T01:30', '2026-11-01T03:00')
    const options = Array.from(f.root.querySelectorAll<HTMLOptionElement>('[data-trip-fold="startAt"] option'))
    expect(options[0]?.textContent?.trim()).toBe(placeholder)
    expect(options.slice(1).map(option => option.textContent?.trim())).toEqual(labels)
    const instants = ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']
    expect(options.slice(1).map(option => option.value)).toEqual(instants)
    for (const [index, instant] of instants.entries()) {
      await f.edit('[data-trip-fold="startAt"]', instant)
      await f.submit()
      await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(index + 1) })
      const submitted = JSON.parse(String(send.mock.calls[index][1]?.body)) as { startAt: string }
      expect(submitted.startAt).toBe(instant)
    }
  })
  it('rejects nonexistent destination times without shifting them', async () => {
    const f = fixture()
    await f.fill('America/New_York', '2026-03-08T02:30', '2026-03-08T04:00')
    await f.submit()
    expect(send).not.toHaveBeenCalled()
    expect(f.root.textContent).toContain('该当地时间不存在')
  })
  it('rejects an end before the start', async () => {
    const f = fixture()
    await f.fill('Asia/Singapore', '2026-10-15T18:00', '2026-10-15T09:00')
    await f.submit()
    expect(send).not.toHaveBeenCalled()
  })
  it.each([403, 409, 422, 503])('uses a fixed error for server refusal %s', async status => {
    send.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'synthetic-sensitive-value' } }), { status }))
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(f.root.querySelector('[role="alert"]')).not.toBeNull() })
    expect(f.root.textContent).not.toContain('synthetic-sensitive-value')
    expect(refresh).not.toHaveBeenCalled()
  })
  it('reuses the same operation identity after an uncertain network result', async () => {
    send.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(reply())
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(f.root.querySelector('[role="alert"]')).not.toBeNull() })
    await f.submit()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledOnce() })
    expect(send.mock.calls[1][1]?.body).toBe(send.mock.calls[0][1]?.body)
  })
  it('uses secure random bytes when the native UUID API is unavailable and retains that identity on retry', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(0))
    const insecureRandom = vi.spyOn(Math, 'random')
    vi.stubGlobal('crypto', { getRandomValues })
    send.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(reply())
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(f.root.querySelector('[role="alert"]')).not.toBeNull() })
    await f.submit()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledOnce() })
    const expected = { destinationTimezone: 'Asia/Singapore', startAt: '2026-10-15T01:00:00.000Z',
      endAt: '2026-10-15T10:00:00.000Z', operationId: '00000000-0000-4000-8000-000000000000' }
    expect(send.mock.calls.map(call => JSON.parse(String(call[1]?.body)))).toEqual([expected, expected])
    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(insecureRandom).not.toHaveBeenCalled()
  })
  it('does not send or fall back when secure UUID generation throws', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(0))
    const insecureRandom = vi.spyOn(Math, 'random')
    vi.stubGlobal('crypto', { randomUUID: () => { throw new Error('secure generation failed') }, getRandomValues })
    const f = fixture()
    await f.fill()
    await f.submit()
    expect(send).not.toHaveBeenCalled()
    expect(getRandomValues).not.toHaveBeenCalled()
    expect(insecureRandom).not.toHaveBeenCalled()
    expect(f.root.textContent).toContain('无法生成申请标识')
  })
  it('creates a fresh operation identity after a confirmed successful submission', async () => {
    const nextId = '00000000-0000-4000-8000-000000000002'
    const nonce = vi.fn().mockReturnValueOnce(operationId).mockReturnValueOnce(nextId)
    vi.stubGlobal('crypto', { randomUUID: nonce })
    send.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply())
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(2) })
    expect(JSON.parse(String(send.mock.calls[0][1]?.body)).operationId).toBe(operationId)
    expect(JSON.parse(String(send.mock.calls[1][1]?.body)).operationId).toBe(nextId)
  })
  it('refuses a foreign organization acknowledgement', async () => {
    send.mockResolvedValueOnce(reply('org-b'))
    const f = fixture()
    await f.fill()
    await f.submit()
    await vi.waitFor(() => { expect(f.root.querySelector('[role="alert"]')).not.toBeNull() })
    expect(refresh).not.toHaveBeenCalled()
  })
  it('discards in-flight acknowledgements after the session changes', async () => {
    let finish!: (response: Response) => void
    send.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    const f = fixture()
    await f.fill()
    await f.submit()
    f.guard.invalidate()
    await nextTick()
    finish(reply())
    await nextTick()
    await nextTick()
    expect(refresh).not.toHaveBeenCalled()
    expect(f.root.textContent).not.toContain('出差申请已提交')
    expect(f.root.querySelector('form')).toBeNull()
  })
  it('fails without sending when secure UUID generation is unavailable', async () => {
    const insecureRandom = vi.spyOn(Math, 'random')
    vi.stubGlobal('crypto', {})
    const f = fixture()
    await f.fill()
    await f.submit()
    expect(send).not.toHaveBeenCalled()
    expect(f.root.textContent).toContain('无法生成申请标识')
    expect(insecureRandom).not.toHaveBeenCalled()
  })
})
