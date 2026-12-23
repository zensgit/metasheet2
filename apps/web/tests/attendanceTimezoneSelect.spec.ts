import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import AttendanceTimezoneSelect from '../src/views/attendance/AttendanceTimezoneSelect.vue'
import type { TimezoneChoice } from '../src/views/attendance/attendanceTimezones'

const mounted: Array<{ destroy: () => Promise<void> }> = []

const options: TimezoneChoice[] = [
  { value: 'Asia/Calcutta', label: '+05:30 · Asia/Calcutta', offsetMinutes: 330 },
  { value: 'Asia/Shanghai', label: '+08:00 · 北京', offsetMinutes: 480 },
  { value: 'Asia/Tehran', label: '+03:30 · 德黑兰', offsetMinutes: 210 },
  { value: 'Europe/Tirane', label: '+01:00 · Europe/Tirane', offsetMinutes: 60 },
  { value: 'Europe/Berlin', label: '+01:00 · 柏林', offsetMinutes: 60 },
  { value: 'Atlantic/Bermuda', label: '-04:00 · Atlantic/Bermuda', offsetMinutes: -240 },
  { value: 'America/New_York', label: '-05:00 · 纽约', offsetMinutes: -300 },
  { value: 'Australia/Sydney', label: '+11:00 · 悉尼', offsetMinutes: 660 },
  { value: 'Australia/Lord_Howe', label: '+11:00 · 豪勋爵岛', offsetMinutes: 660 },
]

function mount(modelValue: string, choices: readonly TimezoneChoice[] = options) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const model = ref(modelValue)
  const updates: string[] = []
  const Root = defineComponent({
    name: 'TimezoneSelectHarness',
    setup() {
      return () => h(AttendanceTimezoneSelect, {
        id: 'tz',
        modelValue: model.value,
        options: choices,
        'onUpdate:modelValue': (value: string) => {
          updates.push(value)
          model.value = value
        },
      })
    },
  })
  const app = createApp(Root)
  app.mount(container)
  let destroyed = false
  const input = () => container.querySelector<HTMLInputElement>('[data-attendance-timezone-query]')!
  const field = {
    container,
    app,
    model,
    updates,
    input,
    async destroy() {
      if (destroyed) return
      destroyed = true
      app.unmount()
      container.remove()
      await nextTick()
    },
  }
  mounted.push(field)
  return field
}

async function type(input: HTMLInputElement, text: string) {
  input.dispatchEvent(new Event('focus'))
  input.value = text
  input.dispatchEvent(new Event('input'))
  await nextTick()
}

async function enter(input: HTMLInputElement) {
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  await nextTick()
}

async function blur(input: HTMLInputElement) {
  input.dispatchEvent(new Event('blur'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

describe('AttendanceTimezoneSelect clock note, search and commit', () => {
  afterEach(async () => {
    while (mounted.length > 0) {
      const field = mounted.pop()
      if (field) await field.destroy()
    }
    document.body.innerHTML = ''
  })

  it('shows a one-line winter and summer note in both languages, and none without a change', async () => {
    useLocale().setLocale('zh-CN')
    const york = await mount('America/New_York')
    const yorkNote = york.container.querySelector('[data-attendance-timezone-clock-note]')
    expect(yorkNote?.textContent).toBe('有夏令时：冬季 -05:00，夏季 -04:00。')
    expect(york.input().getAttribute('aria-describedby')).toBe(yorkNote?.id)
    expect(yorkNote?.className).toContain('attendance-tz__note')
    expect(yorkNote?.textContent?.includes('\n')).toBe(false)
    useLocale().setLocale('en')
    await nextTick()
    expect(york.container.querySelector('[data-attendance-timezone-clock-note]')?.textContent)
      .toBe('Clocks change: -05:00 in winter, -04:00 in summer.')
    await york.destroy()

    useLocale().setLocale('en')
    const sydney = await mount('Australia/Sydney')
    expect(sydney.container.querySelector('[data-attendance-timezone-clock-note]')?.textContent)
      .toBe('Clocks change: +10:00 in winter, +11:00 in summer.')
    await sydney.destroy()

    const howe = await mount('Australia/Lord_Howe')
    expect(howe.container.querySelector('[data-attendance-timezone-clock-note]')?.textContent)
      .toBe('Clocks change: +10:30 in winter, +11:00 in summer.')
    await howe.destroy()

    useLocale().setLocale('zh-CN')
    const berlin = await mount('Europe/Berlin')
    expect(berlin.container.querySelector('[data-attendance-timezone-clock-note]')?.textContent)
      .toBe('有夏令时：冬季 +01:00，夏季 +02:00。')
    await berlin.destroy()
  })

  it('keeps an unknown saved id visible and shows no note for Shanghai or Tehran', async () => {
    useLocale().setLocale('en')
    const unknown = await mount('Not/AZone')
    expect(unknown.input().value).toBe('Not/AZone')
    expect(unknown.input().getAttribute('data-attendance-timezone-value')).toBe('Not/AZone')
    expect(unknown.container.querySelector('[data-attendance-timezone-clock-note]')).toBeNull()
    unknown.input().dispatchEvent(new Event('focus'))
    await blur(unknown.input())
    expect(unknown.updates).toEqual([])
    expect(unknown.input().value).toBe('Not/AZone')
    await unknown.destroy()

    const shanghai = await mount('Asia/Shanghai')
    expect(shanghai.container.querySelector('[data-attendance-timezone-clock-note]')).toBeNull()
    expect(shanghai.input().getAttribute('aria-describedby')).toBeNull()
    await shanghai.destroy()

    useLocale().setLocale('zh-CN')
    const tehran = await mount('Asia/Tehran', options.filter((option) => option.value !== 'Asia/Tehran'))
    expect(tehran.input().value).toBe('+03:30 · 德黑兰')
    expect(tehran.container.querySelector('[data-attendance-timezone-clock-note]')).toBeNull()
    await tehran.destroy()
  })

  it('stores the browser spelling when the full id is typed in lower case, on Enter and on blur', async () => {
    useLocale().setLocale('en')
    const byEnter = await mount('Asia/Shanghai')
    await type(byEnter.input(), 'asia/kolkata')
    await enter(byEnter.input())
    expect(byEnter.updates).toContain('Asia/Calcutta')
    expect(byEnter.updates.every((value) => value === 'Asia/Calcutta')).toBe(true)
    expect(byEnter.model.value).toBe('Asia/Calcutta')
    expect(byEnter.input().getAttribute('data-attendance-timezone-value')).toBe('Asia/Calcutta')
    await byEnter.destroy()

    const byBlur = await mount('Asia/Shanghai')
    await type(byBlur.input(), 'asia/kolkata')
    await blur(byBlur.input())
    expect(byBlur.model.value).toBe('Asia/Calcutta')
    expect(byBlur.updates.every((value) => value === 'Asia/Calcutta')).toBe(true)
    await byBlur.destroy()
  })

  it('stores Asia/Tehran for Iran on Enter and on blur, in both languages, and never Tirane', async () => {
    useLocale().setLocale('en')
    const byEnter = await mount('Asia/Shanghai')
    await type(byEnter.input(), 'Iran')
    await enter(byEnter.input())
    expect(byEnter.model.value).toBe('Asia/Tehran')
    expect(byEnter.updates.every((value) => value === 'Asia/Tehran')).toBe(true)
    expect(byEnter.updates).not.toContain('Europe/Tirane')
    expect(byEnter.container.querySelector('[data-attendance-timezone-unmatched]')).toBeNull()
    await byEnter.destroy()

    useLocale().setLocale('zh-CN')
    const byBlur = await mount('Asia/Shanghai')
    await type(byBlur.input(), 'Iran')
    await blur(byBlur.input())
    expect(byBlur.model.value).toBe('Asia/Tehran')
    expect(byBlur.updates).not.toContain('Europe/Tirane')
    await byBlur.destroy()
    useLocale().setLocale('en')
  })

  it('keeps the previous value when nothing matches, then emits empty when the field is cleared', async () => {
    useLocale().setLocale('en')
    const field = await mount('Europe/Berlin')
    await type(field.input(), 'zzz-no-such-zone')
    await enter(field.input())
    expect(field.updates).toEqual([])
    expect(field.model.value).toBe('Europe/Berlin')
    expect(field.container.querySelector('[data-attendance-timezone-unmatched]')?.textContent)
      .toContain('No unique match')

    field.input().value = ''
    field.input().dispatchEvent(new Event('change'))
    await nextTick()
    expect(field.updates).toEqual([''])
    expect(field.model.value).toBe('')
    expect(field.container.querySelector('[data-attendance-timezone-unmatched]')).toBeNull()
    await field.destroy()
  })

  it('lets arrow keys pick one of several matches, and Enter alone does not', async () => {
    useLocale().setLocale('en')
    const field = await mount('Asia/Shanghai')
    await type(field.input(), 'Ber')
    await enter(field.input())
    expect(field.updates).toEqual([])
    expect(field.model.value).toBe('Asia/Shanghai')

    await type(field.input(), 'Ber')
    field.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await enter(field.input())
    expect(field.model.value).toBe('Atlantic/Bermuda')
    expect(field.updates).toEqual(['Atlantic/Bermuda'])
    await field.destroy()
  })

  it('selects Kolkata with the mouse and keeps the listed id', async () => {
    useLocale().setLocale('zh-CN')
    const field = await mount('Asia/Shanghai')
    await type(field.input(), 'Kolkata')
    const option = field.container.querySelector<HTMLButtonElement>('[data-value="Asia/Calcutta"]')
    expect(option).not.toBeNull()
    option!.click()
    await nextTick()
    expect(field.model.value).toBe('Asia/Calcutta')
    expect(field.updates).toEqual(['Asia/Calcutta'])
    expect(field.container.querySelector('[data-attendance-timezone-menu]')).toBeNull()

    await type(field.input(), '加尔各答')
    expect(field.container.querySelector('[data-value="Asia/Calcutta"]')).not.toBeNull()
    await field.destroy()
    useLocale().setLocale('en')
  })

  it('does not take an abbreviation or a UTC name as a zone id', async () => {
    useLocale().setLocale('en')
    const choices: TimezoneChoice[] = [
      ...options,
      { value: 'America/Panama', label: '-05:00 · America/Panama', offsetMinutes: -300 },
    ]
    const field = await mount('Asia/Shanghai', choices)
    for (const text of ['EST', 'est', 'MST', 'HST', 'WET', 'CET', 'MET', 'EET', 'EST5EDT', 'CST6CDT', 'MST7MDT', 'PST8PDT', 'UTC', 'GMT']) {
      field.updates.length = 0
      await type(field.input(), text)
      await enter(field.input())
      expect(field.updates, text).toEqual([])
      expect(field.model.value, text).toBe('Asia/Shanghai')
      expect(field.container.querySelector('[data-attendance-timezone-unmatched]')?.textContent, text)
        .toContain('No unique match')
    }
    await type(field.input(), 'Japan')
    await enter(field.input())
    expect(field.model.value).toBe('Asia/Tokyo')
    await type(field.input(), 'Cuba')
    await enter(field.input())
    expect(field.model.value).toBe('America/Havana')
    await type(field.input(), 'Asia/Tokyo')
    await enter(field.input())
    expect(field.model.value).toBe('Asia/Tokyo')
    await field.destroy()

    const withUtc = await mount('Asia/Shanghai', [
      ...choices,
      { value: 'UTC', label: '+00:00', offsetMinutes: 0 },
    ])
    await type(withUtc.input(), 'UTC')
    expect(withUtc.updates).toEqual(['UTC'])
    expect(withUtc.model.value).toBe('UTC')
    await withUtc.destroy()
  })

  it('commits a recognized id on Enter, not while that id is being typed', async () => {
    useLocale().setLocale('en')
    const choices = options.filter((option) => option.value !== 'America/New_York')
    const field = await mount('Europe/Berlin', choices)
    await type(field.input(), 'Europe/Berlin')
    expect(field.updates).toEqual(['Europe/Berlin'])
    await type(field.input(), 'america/new_york')
    expect(field.updates).toEqual(['Europe/Berlin'])
    expect(field.model.value).toBe('Europe/Berlin')
    await enter(field.input())
    expect(field.model.value).toBe('America/New_York')
    expect(field.updates).toEqual(['Europe/Berlin', 'America/New_York'])
    await field.destroy()
  })

  it('takes the highlighted row for an offset query on Enter without an arrow key', async () => {
    useLocale().setLocale('en')
    const choices: TimezoneChoice[] = [
      { value: 'Asia/Shanghai', label: '+08:00 · Asia/Shanghai', offsetMinutes: 480 },
      { value: 'Asia/Singapore', label: '+08:00 · Asia/Singapore', offsetMinutes: 480 },
      { value: 'Europe/Berlin', label: '+01:00 · Europe/Berlin', offsetMinutes: 60 },
    ]
    const field = await mount('Europe/Berlin', choices)
    await type(field.input(), '+8')
    expect(field.updates).toEqual([])
    await enter(field.input())
    expect(field.model.value).toBe('Asia/Shanghai')
    expect(field.updates).toEqual(['Asia/Shanghai'])

    await type(field.input(), 'Asia')
    await enter(field.input())
    expect(field.model.value).toBe('Asia/Shanghai')
    expect(field.updates).toEqual(['Asia/Shanghai'])
    expect(field.container.querySelector('[data-attendance-timezone-unmatched]')?.textContent)
      .toContain('No unique match')
    await field.destroy()
  })
})
