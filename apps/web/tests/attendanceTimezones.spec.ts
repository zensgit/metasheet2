import { describe, expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import AttendanceTimezoneSelect from '../src/views/attendance/AttendanceTimezoneSelect.vue'
import { formatTimezoneLabel } from '../src/utils/timezones'
import {
  attendanceZoneDisplayId,
  attendanceZoneHasNoPlace,
  buildTimezoneOptionEntries,
  buildTimezoneOptionGroups,
  buildTimezoneOptions,
  formatTimezoneOffsetLabel,
  formatTimezoneOptionLabel,
  isAttendanceInternalTimezone,
  parseTimezoneOffsetQuery,
  timezoneChoiceMatchesQuery,
} from '../src/views/attendance/attendanceTimezones'

describe('attendanceTimezones', () => {
  it('uses Chinese place names only when the locale asks for them', () => {
    const at = new Date('2026-06-01T00:00:00Z')
    expect(formatTimezoneLabel('Asia/Shanghai', at)).toBe('UTC+08:00 · Asia/Shanghai')
    expect(formatTimezoneLabel('Asia/Shanghai', at, 'zh')).toBe('UTC+08:00 · 北京')
    expect(formatTimezoneLabel('Asia/Taipei', at, 'zh')).toBe('UTC+08:00 · 台北')
    expect(formatTimezoneLabel('Europe/Berlin', at, 'zh')).toBe('UTC+02:00 · 柏林')
  })

  it('formats offsets without UTC or GMT letters', () => {
    expect(formatTimezoneOffsetLabel('UTC')).toBe('+00:00')
    expect(formatTimezoneOffsetLabel('Etc/UTC')).toBe('+00:00')
    expect(formatTimezoneOffsetLabel('Etc/GMT-7')).toBe('+07:00')
    expect(formatTimezoneOffsetLabel('Asia/Shanghai')).toBe('+08:00')
  })

  it('builds offset-first timezone labels, and offset-only labels when the id has no place', () => {
    expect(formatTimezoneOptionLabel('Asia/Shanghai')).toBe('+08:00 · Asia/Shanghai')
    expect(formatTimezoneOptionLabel('Asia/Shanghai', new Date('2026-06-01T00:00:00Z'), 'zh')).toBe('+08:00 · 北京')
    expect(formatTimezoneOptionLabel('Asia/Taipei', new Date('2026-06-01T00:00:00Z'), 'zh')).toBe('+08:00 · 台北')
    expect(formatTimezoneOptionLabel('UTC')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('Etc/GMT-7', new Date('2026-06-01T00:00:00Z'), 'zh')).toBe('+07:00')
    expect(formatTimezoneOptionLabel('utc', new Date('2026-06-01T00:00:00Z'), 'zh')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('etc/GMT-7', new Date('2026-06-01T00:00:00Z'), 'en')).toBe('+07:00')
    expect(formatTimezoneOptionLabel('Etc/gmt+5', new Date('2026-06-01T00:00:00Z'), 'zh')).toBe('-05:00')
    expect(attendanceZoneHasNoPlace('utc')).toBe(true)
    expect(attendanceZoneHasNoPlace('Not/AZone')).toBe(false)
    expect(formatTimezoneOptionLabel('utc', new Date('2026-06-01T00:00:00Z'), 'en')).not.toMatch(/utc|gmt/i)

    const options = buildTimezoneOptionEntries('Asia/Shanghai')
    const selected = options.find((item) => item.value === 'Asia/Shanghai')
    expect(selected).toEqual({
      value: 'Asia/Shanghai',
      label: '+08:00 · Asia/Shanghai',
    })
  })

  it('does not offer UTC-like values merely because they are in an unsaved form', () => {
    expect(buildTimezoneOptions('UTC')).not.toContain('UTC')
    expect(buildTimezoneOptions('Etc/GMT')).not.toContain('Etc/GMT')
    expect(buildTimezoneOptionEntries('UTC').map((item) => item.value)).not.toContain('UTC')
    expect(buildTimezoneOptionGroups('UTC').flatMap((group) => group.options).map((item) => item.value)).not.toContain('UTC')
  })

  it('offers only the UTC-like value that belongs to the saved record', () => {
    expect(buildTimezoneOptions('UTC', 'UTC')).toContain('UTC')
    expect(buildTimezoneOptions('Etc/GMT', 'Etc/GMT')).toContain('Etc/GMT')
    expect(buildTimezoneOptions('Etc/GMT', 'UTC')).toContain('UTC')
    expect(buildTimezoneOptions('Etc/GMT', 'UTC')).not.toContain('Etc/GMT')
  })

  it('recognizes every IANA UTC alias case-insensitively without hiding place zones', () => {
    const aliases = ['UTC', 'uct', 'GmT', 'GMT0', 'gmt+0', 'GMT-0', 'Greenwich', 'universal', 'ZuLu', 'eTc/gMt', 'Etc/GMT+8']
    for (const alias of aliases) expect(isAttendanceInternalTimezone(alias)).toBe(true)
    expect(isAttendanceInternalTimezone('Asia/Tokyo')).toBe(false)
  })

  it('parses offset queries used by the shared timezone field', () => {
    expect(parseTimezoneOffsetQuery('+0')).toBe(0)
    expect(parseTimezoneOffsetQuery('-8')).toBe(-480)
    expect(parseTimezoneOffsetQuery('+08')).toBe(480)
    expect(parseTimezoneOffsetQuery('UTC+8')).toBe(480)
    expect(parseTimezoneOffsetQuery('UTC-5')).toBe(-300)
    expect(parseTimezoneOffsetQuery('0')).toBe(0)
    expect(parseTimezoneOffsetQuery('+5:30')).toBe(330)
    expect(parseTimezoneOffsetQuery('Shanghai')).toBeNull()
  })

  it('matches a timezone choice by offset equality or by city and IANA text', () => {
    const shanghai = { value: 'Asia/Shanghai', label: '+08:00 · 北京' }
    const kolkata = { value: 'Asia/Kolkata', label: '+05:30 · 加尔各答' }
    expect(timezoneChoiceMatchesQuery(shanghai, '+8')).toBe(true)
    expect(timezoneChoiceMatchesQuery(shanghai, 'UTC+8')).toBe(true)
    expect(timezoneChoiceMatchesQuery(shanghai, '8')).toBe(true)
    expect(timezoneChoiceMatchesQuery(kolkata, '+5:30')).toBe(true)
    expect(timezoneChoiceMatchesQuery(shanghai, '8')).toBe(true)
    expect(timezoneChoiceMatchesQuery({ value: 'Pacific/Kiritimati', label: '+14:00' }, '8')).toBe(false)
    expect(timezoneChoiceMatchesQuery(shanghai, '北京')).toBe(true)
    expect(timezoneChoiceMatchesQuery(shanghai, 'shanghai')).toBe(true)
    expect(timezoneChoiceMatchesQuery(shanghai, 'Not/AZone')).toBe(false)
  })

  it('maps legacy Intl alias ids onto zh city names and keeps the stored id in English', () => {
    const at = new Date('2026-06-01T06:00:00Z')
    expect(formatTimezoneOptionLabel('Asia/Calcutta', at, 'zh')).toBe('+05:30 · 加尔各答')
    expect(formatTimezoneOptionLabel('Asia/Saigon', at, 'zh')).toBe('+07:00 · 胡志明市')
    expect(formatTimezoneOptionLabel('America/Buenos_Aires', at, 'zh')).toBe('-03:00 · 布宜诺斯艾利斯')
    expect(formatTimezoneOptionLabel('Asia/Calcutta', at, 'en')).toBe('+05:30 · Asia/Calcutta')
    expect(formatTimezoneOptionLabel('Asia/Katmandu', at, 'zh')).toBe('+05:45 · Asia/Katmandu')
    expect(attendanceZoneDisplayId('Asia/Katmandu')).toBe('Asia/Kathmandu')
    expect(attendanceZoneDisplayId('Asia/Rangoon')).toBe('Asia/Yangon')
    expect(attendanceZoneDisplayId('Europe/Kiev')).toBe('Europe/Kyiv')
    expect(formatTimezoneOptionLabel('Asia/Calcutta', at, 'zh')).not.toMatch(/utc|gmt/i)
  })

  it('groups timezone options into common and regional buckets', () => {
    const groups = buildTimezoneOptionGroups('America/New_York')

    expect(groups[0]?.id).toBe('common')
    expect(groups[0]?.labelEn).toBe('Common timezones')
    expect(groups[0]?.options.some((item) => item.value === 'America/New_York')).toBe(true)
    expect(groups.some((group) => group.id === 'Asia')).toBe(true)
    expect(groups.some((group) => group.id === 'Europe')).toBe(true)
  })
})

describe('AttendanceTimezoneSelect', () => {
  const options = [
    { value: 'Asia/Shanghai', label: '+08:00 · 北京', offsetMinutes: 480 },
    { value: 'America/New_York', label: '-05:00 · 纽约', offsetMinutes: -300 },
  ]

  async function mount(modelValue = 'Asia/Shanghai') {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updates: string[] = []
    const app = createApp(AttendanceTimezoneSelect, {
      id: 'policy-timezone',
      modelValue,
      options,
      'onUpdate:modelValue': (value: string) => updates.push(value),
    })
    app.mount(container)
    await nextTick()
    return { container, app, updates }
  }

  it('shows the selected zone in one field and filters suggestions from that field', async () => {
    const { container, app, updates } = await mount()
    const field = container.querySelector<HTMLElement>('[data-attendance-timezone-field]')!
    const input = container.querySelector<HTMLInputElement>('#policy-timezone')!
    expect(field.querySelector('select')).toBeNull()
    expect(field.querySelectorAll('input')).toHaveLength(1)
    expect(input.value).toBe('+08:00 · 北京')
    expect(input.getAttribute('data-attendance-timezone-value')).toBe('Asia/Shanghai')

    input.dispatchEvent(new Event('focus'))
    input.value = '+8'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const labels = Array.from(container.querySelectorAll('[data-attendance-timezone-option]')).map(item => item.textContent?.trim())
    expect(labels).toEqual(['+08:00 · 北京'])
    ;(container.querySelector('[data-attendance-timezone-option]') as HTMLButtonElement).click()
    await nextTick()
    expect(updates).toContain('Asia/Shanghai')
    expect(input.value).toBe('+08:00 · 北京')
    expect(container.querySelector('[data-attendance-timezone-menu]')).toBeNull()

    app.unmount()
    container.remove()
  })

  it('shows No matches only when a typed query filters every timezone', async () => {
    useLocale().setLocale('en')
    const { container, app } = await mount()
    const input = container.querySelector<HTMLInputElement>('#policy-timezone')!

    input.dispatchEvent(new Event('focus'))
    await nextTick()
    expect(container.querySelector('[data-attendance-search-empty]')).toBeNull()
    expect(container.querySelectorAll('[data-attendance-timezone-option]').length).toBeGreaterThan(0)

    input.value = 'zzz-no-such-zone'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(container.querySelector('[data-attendance-search-empty]')?.textContent).toContain('No matches')
    expect(container.querySelector('[data-attendance-timezone-option]')).toBeNull()

    input.value = ''
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(container.querySelector('[data-attendance-search-empty]')).toBeNull()
    expect(container.querySelectorAll('[data-attendance-timezone-option]').length).toBeGreaterThan(0)

    app.unmount()
    container.remove()
  })

  it('clears the saved zone when the field change event is empty, and a focus blur does not', async () => {
    const { container, app, updates } = await mount()
    const input = container.querySelector<HTMLInputElement>('#policy-timezone')!
    input.value = ''
    input.dispatchEvent(new Event('change'))
    await nextTick()
    expect(updates.at(-1)).toBe('')

    input.dispatchEvent(new Event('focus'))
    input.dispatchEvent(new Event('blur'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(updates).toEqual([''])

    app.unmount()
    container.remove()
  })

  it('labels a recognized zone missing from the options, and keeps an invalid id raw', async () => {
    useLocale().setLocale('en')
    const utc = await mount('UTC')
    const utcInput = utc.container.querySelector<HTMLInputElement>('#policy-timezone')!
    expect(utcInput.value).toBe('+00:00')
    expect(utcInput.value).not.toMatch(/utc|gmt/i)
    expect(utcInput.getAttribute('data-attendance-timezone-value')).toBe('UTC')
    utc.app.unmount()
    utc.container.remove()

    const invalid = await mount('Not/AZone')
    const invalidInput = invalid.container.querySelector<HTMLInputElement>('#policy-timezone')!
    expect(invalidInput.value).toBe('Not/AZone')
    invalid.app.unmount()
    invalid.container.remove()
    useLocale().setLocale('en')
  })
})
