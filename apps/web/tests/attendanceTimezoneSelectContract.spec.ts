import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { buildTimezoneOptions } from '../src/utils/timezones'
import AttendanceTimezoneSelect from '../src/views/attendance/AttendanceTimezoneSelect.vue'
import {
  formatTimezoneOptionLabel,
  type TimezoneChoice,
} from '../src/views/attendance/attendanceTimezones'

type ContractLocale = 'en' | 'zh-CN'
type ProductLocale = 'en' | 'zh'
type CommitMethod = 'enter' | 'blur'

type ZoneExpectation = {
  id: string
  enPlace: string
  zhPlace?: string
  juneOffset: string
  winterOffset?: string
  summerOffset?: string
}

type AliasExpectation = {
  id: string
  enLabel: RegExp
  enQuery: string
  zhLabel: string
  zhQuery: string
}

const LABEL_DATE = new Date('2026-06-15T12:00:00Z')
const locales: readonly ContractLocale[] = ['en', 'zh-CN']
const commitMethods: readonly CommitMethod[] = ['enter', 'blur']
const intlWithSupportedValues = Intl as typeof Intl & {
  supportedValuesOf: (key: 'timeZone') => string[]
}
const browserZoneIds = intlWithSupportedValues.supportedValuesOf('timeZone')

const zoneExpectations: readonly ZoneExpectation[] = [
  {
    id: 'Europe/Berlin',
    enPlace: 'Europe/Berlin',
    zhPlace: '柏林',
    juneOffset: '+02:00',
    winterOffset: '+01:00',
    summerOffset: '+02:00',
  },
  {
    id: 'America/New_York',
    enPlace: 'America/New_York',
    zhPlace: '纽约',
    juneOffset: '-04:00',
    winterOffset: '-05:00',
    summerOffset: '-04:00',
  },
  {
    id: 'Australia/Sydney',
    enPlace: 'Australia/Sydney',
    zhPlace: '悉尼',
    juneOffset: '+10:00',
    winterOffset: '+10:00',
    summerOffset: '+11:00',
  },
  {
    id: 'Australia/Lord_Howe',
    enPlace: 'Australia/Lord_Howe',
    zhPlace: '豪勋爵岛',
    juneOffset: '+10:30',
    winterOffset: '+10:30',
    summerOffset: '+11:00',
  },
  {
    id: 'Asia/Calcutta',
    enPlace: 'Kolkata',
    zhPlace: '加尔各答',
    juneOffset: '+05:30',
  },
  {
    id: 'Asia/Shanghai',
    enPlace: 'Asia/Shanghai',
    zhPlace: '北京',
    juneOffset: '+08:00',
  },
  {
    id: 'Asia/Tehran',
    enPlace: 'Asia/Tehran',
    zhPlace: '德黑兰',
    juneOffset: '+03:30',
  },
  {
    id: 'Africa/Casablanca',
    enPlace: 'Africa/Casablanca',
    zhPlace: '卡萨布兰卡',
    juneOffset: '+01:00',
  },
]

const aliasExpectations: readonly AliasExpectation[] = [
  {
    id: 'Asia/Calcutta',
    enLabel: /Asia\/Kolkata|Kolkata/,
    enQuery: 'Kolkata',
    zhLabel: '加尔各答',
    zhQuery: '加尔各答',
  },
  {
    id: 'Asia/Saigon',
    enLabel: /Asia\/Ho_Chi_Minh|Ho Chi Minh/,
    enQuery: 'Ho Chi Minh',
    zhLabel: '胡志明市',
    zhQuery: '胡志明市',
  },
  {
    id: 'Asia/Katmandu',
    enLabel: /Asia\/Kathmandu|Kathmandu/,
    enQuery: 'Kathmandu',
    zhLabel: '加德满都',
    zhQuery: '加德满都',
  },
  {
    id: 'Asia/Rangoon',
    enLabel: /Asia\/Yangon|Yangon/,
    enQuery: 'Yangon',
    zhLabel: '仰光',
    zhQuery: '仰光',
  },
  {
    id: 'Europe/Kiev',
    enLabel: /Europe\/Kyiv|Kyiv/,
    enQuery: 'Kyiv',
    zhLabel: '基辅',
    zhQuery: '基辅',
  },
  {
    id: 'America/Buenos_Aires',
    enLabel: /America\/Argentina\/Buenos_Aires/,
    enQuery: 'Argentina/Buenos_Aires',
    zhLabel: '布宜诺斯艾利斯',
    zhQuery: '布宜诺斯艾利斯',
  },
]

const controlledZones = [
  {
    id: 'Asia/Shanghai',
    enLabel: '+08:00 · Asia/Shanghai',
    zhLabel: '+08:00 · 北京',
    offsetMinutes: 480,
  },
  {
    id: 'America/New_York',
    enLabel: '-05:00 · America/New_York',
    zhLabel: '-05:00 · 纽约',
    offsetMinutes: -300,
  },
  {
    id: 'America/Los_Angeles',
    enLabel: '-08:00 · America/Los_Angeles',
    zhLabel: '-08:00 · 洛杉矶',
    offsetMinutes: -480,
  },
  {
    id: 'Europe/Tirane',
    enLabel: '+01:00 · Europe/Tirane',
    zhLabel: '+01:00 · 地拉那',
    offsetMinutes: 60,
  },
  {
    id: 'Asia/Tehran',
    enLabel: '+03:30 · Asia/Tehran',
    zhLabel: '+03:30 · 德黑兰',
    offsetMinutes: 210,
  },
] as const

const realOptionsCache = new Map<ContractLocale, readonly TimezoneChoice[]>()
const cleanups: Array<() => void> = []

function productLocale(locale: ContractLocale): ProductLocale {
  return locale === 'zh-CN' ? 'zh' : 'en'
}

function realOptions(locale: ContractLocale): readonly TimezoneChoice[] {
  const cached = realOptionsCache.get(locale)
  if (cached) return cached
  const options = buildTimezoneOptions([], LABEL_DATE, productLocale(locale)).map(option => ({
    ...option,
    label: formatTimezoneOptionLabel(option.value, LABEL_DATE, productLocale(locale)),
  }))
  realOptionsCache.set(locale, options)
  return options
}

function realOptionsFor(ids: readonly string[], locale: ContractLocale): readonly TimezoneChoice[] {
  const options = realOptions(locale)
  return ids.map((id) => {
    const option = options.find(item => item.value === id)
    if (!option) throw new Error(`The browser-provided option ${id} is missing`)
    return option
  })
}

function controlledOptions(locale: ContractLocale): readonly TimezoneChoice[] {
  return controlledZones.map(zone => ({
    value: zone.id,
    label: locale === 'zh-CN' ? zone.zhLabel : zone.enLabel,
    offsetMinutes: zone.offsetMinutes,
  }))
}

function offsetMinutesAt(zone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  const wallClock = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  )
  return Math.round((wallClock - at.getTime()) / 60000)
}

const clockChangingZones = browserZoneIds.filter((zone) => {
  const offsets = new Set<number>()
  for (const year of [2026, 2027]) {
    for (let month = 0; month < 12; month += 1) {
      offsets.add(offsetMinutesAt(zone, new Date(Date.UTC(year, month, 15, 12))))
    }
  }
  return offsets.size > 1
})

function normalizedText(element: Element): string {
  return (element.textContent || '').replace(/\s+/g, ' ').trim()
}

function optionElements(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'))
}

function mountPicker(
  modelValue: string,
  options: readonly TimezoneChoice[],
  locale: ContractLocale,
) {
  useLocale().setLocale(locale)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const selectedValue = ref(modelValue)
  const renderVersion = ref(0)
  const updates: string[] = []
  const Root = defineComponent({
    setup() {
      return () => {
        void renderVersion.value
        return h(AttendanceTimezoneSelect, {
          id: 'attendance-timezone-contract',
          modelValue: selectedValue.value,
          options,
          'onUpdate:modelValue': (value: string) => {
            updates.push(value)
            selectedValue.value = value
          },
        })
      }
    },
  })
  const app = createApp(Root)
  app.mount(container)
  cleanups.push(() => {
    app.unmount()
    container.remove()
  })
  const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')
  if (!input) throw new Error('Timezone combobox is missing')
  return {
    container,
    input,
    updates,
    setValue(value: string) {
      selectedValue.value = value
    },
    rerender() {
      renderVersion.value += 1
    },
  }
}

async function typeText(input: HTMLInputElement, text: string): Promise<void> {
  input.focus()
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

async function pressEnter(input: HTMLInputElement): Promise<void> {
  input.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  }))
  await nextTick()
}

async function leaveField(input: HTMLInputElement, dispatchChange = true): Promise<void> {
  if (dispatchChange) {
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
  }
  input.blur()
  await vi.runAllTimersAsync()
  await nextTick()
}

async function commitText(input: HTMLInputElement, method: CommitMethod): Promise<void> {
  if (method === 'enter') {
    await pressEnter(input)
    return
  }
  await leaveField(input)
}

function expectedNote(
  locale: ContractLocale,
  winterOffset: string,
  summerOffset: string,
): string {
  if (locale === 'zh-CN') return `有夏令时：冬季 ${winterOffset}，夏季 ${summerOffset}。`
  return `Clocks change: ${winterOffset} in winter, ${summerOffset} in summer.`
}

function expectDescribedNote(
  container: HTMLElement,
  input: HTMLInputElement,
  expected: string,
): void {
  const note = Array.from(container.querySelectorAll<HTMLElement>('[id]'))
    .find(element => normalizedText(element) === expected)
  expect(note).toBeDefined()
  if (!note) return
  expect(note.id).not.toBe('')
  expect(input.getAttribute('aria-describedby')?.split(/\s+/) || []).toContain(note.id)
  expect(note.querySelector('br')).toBeNull()
  expect(note.getAttribute('aria-hidden')).not.toBe('true')
  expect(normalizedText(note)).not.toMatch(/UTC|GMT/i)
}

function expectNoClockNote(container: HTMLElement): void {
  expect(normalizedText(container)).not.toContain('Clocks change:')
  expect(normalizedText(container)).not.toContain('有夏令时：')
}

function expectCommitMessage(container: HTMLElement, locale: ContractLocale): void {
  expect(container.querySelector('[role="listbox"]')).toBeNull()
  const message = normalizedText(container)
  expect(message.length).toBeGreaterThan(0)
  expect(message.length).toBeLessThanOrEqual(120)
  expect(message).not.toMatch(/UTC|GMT/i)
  if (locale === 'zh-CN') {
    expect(message).toMatch(/[一-龥]/)
  } else {
    expect(message).toMatch(/[A-Za-z]/)
    expect(message).not.toMatch(/[一-龥]/)
  }
}

function isRecognizedZoneId(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format()
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(LABEL_DATE)
  useLocale().setLocale('en')
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  useLocale().setLocale('en')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('timezone option contract', () => {
  it('keeps exactly the browser-provided zone ids in the rendered list', async () => {
    const options = realOptions('en')
    expect(options.map(option => option.value).sort()).toEqual([...browserZoneIds].sort())
    const { container, input } = mountPicker('Asia/Shanghai', options, 'en')
    input.focus()
    await nextTick()
    expect(optionElements(container)).toHaveLength(browserZoneIds.length)
  })

  it('uses a Chinese place name for every zone that changes clocks in 2026 or 2027', async () => {
    const options = realOptions('zh-CN')
    const { container, input } = mountPicker('Asia/Shanghai', options, 'zh-CN')
    input.focus()
    await nextTick()
    const renderedOptions = optionElements(container)
    expect(renderedOptions).toHaveLength(options.length)
    const labels = new Map(options.map((option, index) => [
      option.value,
      normalizedText(renderedOptions[index]!),
    ]))
    const missingNames = clockChangingZones.filter((zone) => {
      const label = labels.get(zone) || ''
      const place = label.split('·').slice(1).join('·').trim()
      return !place || place.includes('/') || place === zone
    })
    expect(clockChangingZones.length).toBeGreaterThan(0)
    // Small places without a settled Chinese name. They keep their id; a new gap fails here.
    expect(missingNames.filter((zone) => ![
      'America/Glace_Bay',
      'America/Indiana/Knox',
      'America/Indiana/Marengo',
      'America/Indiana/Petersburg',
      'America/Indiana/Tell_City',
      'America/Indiana/Vevay',
      'America/Indiana/Vincennes',
      'America/Indiana/Winamac',
      'America/Kentucky/Monticello',
      'America/Menominee',
      'America/Metlakatla',
      'America/North_Dakota/Beulah',
      'America/North_Dakota/Center',
      'America/North_Dakota/New_Salem',
      'America/Ojinaga',
      'America/Rankin_Inlet',
      'America/Resolute',
      'America/Scoresbysund',
      'America/Yakutat',
      'Europe/Busingen',
    ].includes(zone))).toEqual([])
    for (const label of labels.values()) expect(label).not.toMatch(/UTC|GMT/i)
  })
})

describe.each(locales)('AttendanceTimezoneSelect in %s', (locale) => {
  it.each(zoneExpectations)('$id has a stable seasonal explanation and literal June offset', async (zone) => {
    const { container, input } = mountPicker(zone.id, realOptionsFor([zone.id], locale), locale)
    expect(input.value).toContain(`${zone.juneOffset} · `)
    expect(input.value).toContain(locale === 'zh-CN' && zone.zhPlace ? zone.zhPlace : zone.enPlace)
    expect(input.value).not.toMatch(/UTC|GMT/i)
    if (zone.winterOffset && zone.summerOffset) {
      expectDescribedNote(
        container,
        input,
        expectedNote(locale, zone.winterOffset, zone.summerOffset),
      )
    } else {
      expectNoClockNote(container)
    }
  })

  it.each(aliasExpectations)('$id keeps its id while showing and finding modern names', async (alias) => {
    const { container, input, updates } = mountPicker(
      alias.id,
      realOptionsFor([alias.id, 'Asia/Shanghai'], locale),
      locale,
    )
    if (locale === 'zh-CN') {
      expect(input.value).toContain(alias.zhLabel)
      expect(input.value).not.toContain(alias.id)
    } else {
      expect(input.value).toMatch(alias.enLabel)
    }

    await typeText(input, alias.enQuery)
    expect(optionElements(container)).toHaveLength(1)
    await pressEnter(input)
    expect(updates.at(-1)).toBe(alias.id)

    if (locale === 'zh-CN') {
      await typeText(input, alias.zhQuery)
      expect(optionElements(container)).toHaveLength(1)
      await pressEnter(input)
      expect(updates.at(-1)).toBe(alias.id)
    }
    expect(updates.every(value => value === alias.id)).toBe(true)
  })

  it.each(['Asia/Kolkata', 'asia/kolkata'])('%s commits only a recognized zone id through Enter, change, and blur', async (typedId) => {
    const { input, updates } = mountPicker(
      'Asia/Shanghai',
      realOptionsFor(['Asia/Shanghai', 'Asia/Calcutta'], locale),
      locale,
    )
    await typeText(input, typedId)
    await pressEnter(input)
    await leaveField(input)
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.every(isRecognizedZoneId)).toBe(true)
    expect(updates.every(value => !value.includes('·'))).toBe(true)
    expect(['Asia/Kolkata', 'Asia/Calcutta']).toContain(updates.at(-1))
  })

  it.each(commitMethods)('Iran resolves to Tehran rather than a middle-of-word match on %s', async (method) => {
    const { input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    await typeText(input, 'Iran')
    await commitText(input, method)
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.at(-1)).toBe('Asia/Tehran')
    expect(updates).not.toContain('Europe/Tirane')
  })

  it.each(commitMethods)('unmatched text emits nothing and explains the unchanged value on %s', async (method) => {
    const { container, input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    const previousLabel = input.value
    await typeText(input, 'no-such-timezone')
    await commitText(input, method)
    expect(updates).toEqual([])
    expect(input.value).toBe(previousLabel)
    expectCommitMessage(container, locale)
  })

  it.each(commitMethods)('several matches emit nothing and explain the unchanged value on %s', async (method) => {
    const { container, input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    const previousLabel = input.value
    await typeText(input, 'America/')
    await commitText(input, method)
    expect(updates).toEqual([])
    expect(input.value).toBe(previousLabel)
    expectCommitMessage(container, locale)
  })

  it.each(commitMethods)('a single middle-of-word match is not a choice on %s', async (method) => {
    const { container, input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    const previousLabel = input.value
    await typeText(input, 'anghai')
    await commitText(input, method)
    expect(updates).toEqual([])
    expect(input.value).toBe(previousLabel)
    expectCommitMessage(container, locale)
  })

  it.each(commitMethods)('a single word-start match is chosen on %s', async (method) => {
    const { input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    await typeText(input, 'Shang')
    await commitText(input, method)
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.at(-1)).toBe('Asia/Shanghai')
  })

  it('clearing the field still emits an empty value', async () => {
    const { container, input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    await typeText(input, '')
    await leaveField(input)
    expect(updates).toEqual([''])
    expect(input.value).toBe('')
    expect(normalizedText(container)).toBe('')
  })

  it('keeps an already saved unknown id visible', () => {
    const { container, input, updates } = mountPicker('Not/AZone', controlledOptions(locale), locale)
    expect(input.value).toBe('Not/AZone')
    expect(updates).toEqual([])
    expect(normalizedText(container)).toBe('')
  })

  it.each([
    { query: '+8', expected: 'Asia/Shanghai' },
    { query: '-5', expected: 'America/New_York' },
  ])('keeps offset query $query working', async ({ query, expected }) => {
    const { input, updates } = mountPicker('Europe/Tirane', controlledOptions(locale), locale)
    await typeText(input, query)
    await pressEnter(input)
    expect(updates.at(-1)).toBe(expected)
  })

  it('keeps arrow-key selection working', async () => {
    const { input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    await typeText(input, 'America/')
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    }))
    await nextTick()
    await pressEnter(input)
    expect(updates.at(-1)).toBe('America/Los_Angeles')
  })

  it('keeps mouse selection working', async () => {
    const { container, input, updates } = mountPicker('Asia/Shanghai', controlledOptions(locale), locale)
    await typeText(input, 'New')
    const options = optionElements(container)
    expect(options).toHaveLength(1)
    options[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(updates.at(-1)).toBe('America/New_York')
  })
})
