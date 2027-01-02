import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref } from 'vue'
import type { Ref } from 'vue'
import MsCalendarPanel from '../src/shared/date/MsCalendarPanel.vue'
import MsDatePicker from '../src/shared/date/MsDatePicker.vue'
import { calendarDayMarksKey } from '../src/shared/date/calendarDayMarks'
import calendarSource from '../src/shared/date/calendarDate.ts?raw'
import panelSource from '../src/shared/date/MsCalendarPanel.vue?raw'
import pickerSource from '../src/shared/date/MsDatePicker.vue?raw'
import timeSource from '../src/shared/date/MsTimePicker.vue?raw'
import dateTimeSource from '../src/shared/date/MsDateTimePicker.vue?raw'
import rangeSource from '../src/shared/date/MsDateRangePicker.vue?raw'
import {
  addCivilDays,
  civilWeekday,
  classifyCivilText,
  isValidCivilDate,
  isWithinCivilRange,
  localTodayIso,
  monthGrid,
  nextMonday,
} from '../src/shared/date/calendarDate'
import { useLocale } from '../src/composables/useLocale'

const localeApi = useLocale()
const initialLocale = localeApi.locale.value

beforeEach(() => localeApi.setLocale('zh-CN'))
afterEach(() => localeApi.setLocale(initialLocale))

async function flush(): Promise<void> {
  await nextTick()
  await nextTick()
}

function mountView(
  render: () => ReturnType<typeof h>,
  configure?: (app: ReturnType<typeof createApp>) => void,
) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render })
  configure?.(app)
  app.mount(container)
  return {
    container,
    dispose() {
      app.unmount()
      container.remove()
    },
  }
}

function mountPicker(initial: Record<string, unknown> = {}) {
  const updates: string[] = []
  const invalids: boolean[] = []
  const state = reactive({ modelValue: '', disabled: false, ...initial })
  const view = mountView(() => h(MsDatePicker, {
    ...state,
    'onUpdate:modelValue': (value: string) => {
      updates.push(value)
      state.modelValue = value
    },
    onInvalid: (value: boolean) => {
      invalids.push(value)
    },
  }))
  return {
    container: view.container,
    state,
    updates,
    invalids,
    input: () => view.container.querySelector('input') as HTMLInputElement,
    flush,
    dispose: () => view.dispose(),
  }
}

async function using(
  props: Record<string, unknown>,
  run: (mounted: ReturnType<typeof mountPicker>) => Promise<void>,
): Promise<void> {
  const mounted = mountPicker(props)
  try {
    await mounted.flush()
    await run(mounted)
  } finally {
    mounted.dispose()
  }
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await flush()
}

describe('civil dates', () => {
  it('keeps a civil day without UTC conversion', () => {
    expect(localTodayIso(new Date(2026, 11, 31, 23, 30))).toBe('2026-12-31')
    expect(localTodayIso(new Date(2026, 11, 31, 0, 30))).toBe('2026-12-31')
    expect(addCivilDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addCivilDays('2028-03-01', -1)).toBe('2028-02-29')
    expect(addCivilDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addCivilDays('2026-01-01', 365)).toBe('2027-01-01')
    expect(isValidCivilDate(1900, 2, 29)).toBe(false)
    expect(isValidCivilDate(2000, 2, 29)).toBe(true)
    expect(isValidCivilDate(2027, 2, 29)).toBe(false)
    expect(isValidCivilDate(2028, 2, 29)).toBe(true)
    expect(civilWeekday('1970-01-01')).toBe(4)
    expect(civilWeekday('2028-02-28')).toBe(1)
    expect(nextMonday('2028-02-28')).toBe('2028-03-06')
    expect(nextMonday('2028-02-27')).toBe('2028-02-28')
    expect(nextMonday('2026-12-31')).toBe('2027-01-04')
    expect(classifyCivilText('2026-12-25T00:00:00.000Z')).toBe('incomplete')
    expect(monthGrid(2026, 3, 1)[0]).toBe('2026-02-23')
    expect(monthGrid(2026, 3, 0)[0]).toBe('2026-03-01')
    expect(isWithinCivilRange('20280201', '2028-01-01', '2028-12-31')).toBe(true)
    expect(isWithinCivilRange('20290101', '2028-01-01', '2028-12-31')).toBe(false)
    expect(classifyCivilText(' ')).toBe('incomplete')
    expect(addCivilDays('0001-01-01', -1)).toBeNull()
    expect(addCivilDays('9999-12-31', 1)).toBeNull()
    expect(addCivilDays('0099-12-31', 1)).toBe('0100-01-01')
    for (const source of [calendarSource, panelSource, pickerSource, timeSource, dateTimeSource, rangeSource]) {
      expect(source).not.toMatch(/toISOString|Date\.UTC|getUTC/)
      expect(source).not.toMatch(/toJSON/)
    }
  })
})

describe('calendar panel', () => {
  function mountPanel(
    props: Record<string, unknown> = {},
    marks?: Readonly<Ref<ReadonlyMap<string, 'work' | 'rest'>>>,
  ) {
    const selects: string[] = []
    const navigations: Array<{ year: number, month: number }> = []
    let cancels = 0
    const view = mountView(() => h(MsCalendarPanel, {
      selected: '2026-03-15',
      today: '2026-03-20',
      ...props,
      onSelect: (iso: string) => selects.push(iso),
      onCancel: () => { cancels += 1 },
      onNavigate: (target: { year: number, month: number }) => navigations.push(target),
    }), (app) => {
      if (marks) app.provide(calendarDayMarksKey, marks)
    })
    return {
      container: view.container,
      selects,
      navigations,
      cancels: () => cancels,
      dispose: () => view.dispose(),
    }
  }

  it('moves by arrow keys, changes month without selecting, and cancels on Escape', async () => {
    const mounted = mountPanel()
    try {
      await flush()
      expect(mounted.container.textContent).toContain('2026年3月')
      expect(mounted.container.querySelector('[data-date="2026-03-01"]')?.getAttribute('aria-current')).toBeNull()
      expect(mounted.container.querySelector('[data-date="2026-03-20"]')?.getAttribute('aria-current')).toBe('date')
      expect(mounted.container.querySelector('[data-date="2026-03-15"]')?.getAttribute('aria-selected')).toBe('true')
      expect(mounted.container.querySelector('.ms-cal__mark')).toBeNull()
      expect(mounted.container.querySelector('[data-date="2026-03-15"]')?.getAttribute('aria-label')).toBe('2026年3月15日')
      const march1 = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-01"]')!
      march1.focus()
      march1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      await flush()
      expect(mounted.selects).toEqual([])
      expect(mounted.navigations).toEqual([{ year: 2026, month: 2 }])
      expect(mounted.container.textContent).toContain('2026年2月')
      expect(document.activeElement).toBe(mounted.container.querySelector('[data-date="2026-02-28"]'))
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      expect(mounted.cancels()).toBe(1)
      expect(mounted.selects).toEqual([])
    } finally {
      mounted.dispose()
    }
  })

  it('shows exact marks across months, keeps selection working, and reacts to revocation', async () => {
    const marks = ref<ReadonlyMap<string, 'work' | 'rest'>>(new Map<string, 'work' | 'rest'>([
      ['2026-02-27', 'rest'],
      ['2026-03-15', 'work'],
      ['2026-03-16T00:00:00', 'work'],
      ['2026-04-01', 'rest'],
    ]))
    const mounted = mountPanel({}, marks)
    try {
      await flush()
      const february = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-02-27"]')!
      const work = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-15"]')!
      const unmarked = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-16"]')!
      const april = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-04-01"]')!
      expect(february.querySelector('.ms-cal__mark')?.textContent).toBe('休')
      expect(february.getAttribute('aria-label')).toBe('2026年2月27日 休')
      expect(work.querySelector('.ms-cal__mark')?.textContent).toBe('班')
      expect(work.getAttribute('aria-label')).toBe('2026年3月15日 班')
      expect(work.firstChild?.textContent?.trim()).toBe('15')
      expect(unmarked.querySelector('.ms-cal__mark')).toBeNull()
      expect(unmarked.getAttribute('aria-label')).toBe('2026年3月16日')
      expect(april.querySelector('.ms-cal__mark')?.textContent).toBe('休')
      expect(april.getAttribute('aria-label')).toBe('2026年4月1日 休')
      work.focus()
      work.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await flush()
      expect(document.activeElement).toBe(unmarked)
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(mounted.selects).toEqual(['2026-03-16'])
      mounted.container.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click()
      await flush()
      expect(mounted.selects).toEqual(['2026-03-16'])
      mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-04-02"]')!.click()
      expect(mounted.selects).toEqual(['2026-03-16', '2026-04-02'])
      marks.value = new Map()
      await flush()
      expect(mounted.container.querySelector('.ms-cal__mark')).toBeNull()
      expect(mounted.container.querySelector('[data-date="2026-04-01"]')?.getAttribute('aria-label')).toBe('2026年4月1日')
    } finally {
      mounted.dispose()
    }
  })

  it('starts the English week on Sunday and ignores a disabled day', async () => {
    localeApi.setLocale('en')
    const mounted = mountPanel({ min: '2026-03-10', max: '2026-03-20' })
    try {
      await flush()
      const days = [...mounted.container.querySelectorAll<HTMLButtonElement>('[data-date]')]
      expect(days[0]?.getAttribute('data-date')).toBe('2026-03-01')
      expect(mounted.container.textContent).toContain('March 2026')
      expect(mounted.container.querySelector('[aria-label="Previous month"]')).not.toBeNull()
      const early = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-09"]')!
      expect(early.getAttribute('aria-disabled')).toBe('true')
      early.click()
      const boundary = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-10"]')!
      boundary.focus()
      boundary.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(mounted.selects).toEqual(['2026-03-10'])
      expect(boundary.getAttribute('aria-label')).toBe('March 10, 2026')
    } finally {
      mounted.dispose()
    }
  })

  it('appends English mark names only when a day has a mark', async () => {
    localeApi.setLocale('en')
    const marks = ref<ReadonlyMap<string, 'work' | 'rest'>>(new Map<string, 'work' | 'rest'>([
      ['2026-03-10', 'work'],
      ['2026-03-11', 'rest'],
    ]))
    const mounted = mountPanel({}, marks)
    try {
      await flush()
      const work = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-10"]')!
      const rest = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-11"]')!
      const unmarked = mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-12"]')!
      expect(work.querySelector('.ms-cal__mark')?.textContent).toBe('Work')
      expect(work.getAttribute('aria-label')).toBe('March 10, 2026 Work')
      expect(rest.querySelector('.ms-cal__mark')?.textContent).toBe('Rest')
      expect(rest.getAttribute('aria-label')).toBe('March 11, 2026 Rest')
      expect(unmarked.querySelector('.ms-cal__mark')).toBeNull()
      expect(unmarked.getAttribute('aria-label')).toBe('March 12, 2026')
    } finally {
      mounted.dispose()
    }
  })

  it('clamps a 31st onto the last day of a shorter month', async () => {
    const january = mountPanel({ selected: '2027-01-31', today: '2027-01-31' })
    try {
      await flush()
      const title = january.container.querySelector('.ms-cal__title')
      expect(title?.id).toBeTruthy()
      expect(january.container.querySelector('[role="grid"]')?.getAttribute('aria-labelledby')).toBe(title?.id)
      january.container.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click()
      await flush()
      expect(january.container.querySelector('[tabindex="0"]')?.getAttribute('data-date')).toBe('2027-02-28')
    } finally {
      january.dispose()
    }
    const march = mountPanel({ selected: '2027-03-31', today: '2027-03-31' })
    try {
      await flush()
      march.container.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click()
      await flush()
      expect(march.container.querySelector('[tabindex="0"]')?.getAttribute('data-date')).toBe('2027-04-30')
    } finally {
      march.dispose()
    }
  })
})

describe('date picker', () => {
  it('follows the civil entry path used by the date field', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    await using({ modelValue: '', today: '2028-02-28', quick: true }, async (mounted) => {
      await type(mounted.input(), '20280228')
      expect(mounted.updates).toEqual(['2028-02-28'])
      expect(mounted.input().value).toBe('2028-02-28')
      mounted.input().focus()
      mounted.input().dispatchEvent(new FocusEvent('focus'))
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      mounted.input().click()
      await mounted.flush()
      const tomorrow = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-quick="tomorrow"]')!
      expect(tomorrow.textContent?.trim()).toBe('明天')
      tomorrow.click()
      await mounted.flush()
      expect(mounted.input().value).toBe('2028-02-29')
      expect(mounted.updates).toEqual(['2028-02-28', '2028-02-29'])
      await type(mounted.input(), '20270229')
      expect(mounted.input().value).toBe('20270229')
      expect(mounted.updates).toEqual(['2028-02-28', '2028-02-29'])
      expect(mounted.invalids).toEqual([true])
      expect(mounted.container.querySelector('[data-ms-date-error]')).toBeNull()
      // Vue skips Enter if its capture and target listeners were just attached in this millisecond.
      vi.advanceTimersByTime(1)
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      mounted.input().dispatchEvent(enter)
      await mounted.flush()
      expect(enter.defaultPrevented).toBe(true)
      expect(mounted.updates).toEqual(['2028-02-28', '2028-02-29'])
      expect(mounted.container.querySelector('[data-ms-date-error]')?.textContent).toContain('日期无效')
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      let bubbled = 0
      mounted.container.addEventListener('keydown', () => { bubbled += 1 })
      mounted.input().dispatchEvent(escape)
      await mounted.flush()
      expect(escape.defaultPrevented).toBe(true)
      expect(bubbled).toBe(0)
      expect(mounted.input().value).toBe('2028-02-29')
      expect(mounted.invalids).toEqual([true, false])
      expect(mounted.container.querySelector('[data-ms-date-error]')).toBeNull()
    })
  })

  it('accepts slash and digit dates once, and keeps unfinished or impossible text', async () => {
    await using({ modelValue: '2026-12-24' }, async (mounted) => {
      await type(mounted.input(), '2026/12/25')
      await type(mounted.input(), '20261225')
      await type(mounted.input(), '2026-12-2')
      expect(mounted.input().value).toBe('2026-12-2')
      await type(mounted.input(), '2026-13-01')
      await type(mounted.input(), '2027/02/29')
      await type(mounted.input(), '2026-12-25T00:00:00.000Z')
      expect(mounted.updates).toEqual(['2026-12-25'])
      expect(mounted.input().value).toBe('2026-12-25T00:00:00.000Z')
      expect(mounted.invalids).toEqual([true])
      mounted.input().dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-error]')?.textContent).toContain('请输入完整日期')
      expect(mounted.updates).toEqual(['2026-12-25'])
      await type(mounted.input(), '20280229')
      expect(mounted.updates).toEqual(['2026-12-25', '2028-02-29'])
      expect(mounted.invalids).toEqual([true, false])
      expect(mounted.input().checkValidity()).toBe(true)
    })
  })

  it('keeps a non-empty blank draft instead of clearing it', async () => {
    await using({ modelValue: '2026-12-25' }, async (mounted) => {
      await type(mounted.input(), '   ')
      expect(mounted.input().value).toBe('   ')
      expect(mounted.updates).toEqual([])
      expect(mounted.invalids).toEqual([true])
      await type(mounted.input(), '')
      expect(mounted.updates).toEqual([''])
      expect(mounted.invalids).toEqual([true, false])
    })
  })

  it('emits an empty value only when the field is cleared', async () => {
    await using({ modelValue: '2026-12-25', quick: true }, async (mounted) => {
      mounted.input().click()
      await mounted.flush()
      await type(mounted.input(), '2027-02-29')
      expect(mounted.updates).toEqual([])
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-clear]')!.click()
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-clear]')!.click()
      await mounted.flush()
      expect(mounted.updates).toEqual([''])
      await type(mounted.input(), '2026-12-26')
      await type(mounted.input(), '')
      expect(mounted.updates).toEqual(['', '2026-12-26', ''])
    })
  })

  it('does not emit while the month changes, and returns focus after a day or Escape', async () => {
    await using({ modelValue: '2026-03-15', quick: true, today: '2026-03-16' }, async (mounted) => {
      mounted.input().click()
      await mounted.flush()
      const popup = mounted.container.querySelector('[data-ms-date-popup]')!
      expect(popup.textContent).toContain('2026年3月')
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      popup.dispatchEvent(down)
      expect(down.defaultPrevented).toBe(true)
      popup.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click()
      await mounted.flush()
      expect(popup.textContent).toContain('2026年4月')
      expect(mounted.updates).toEqual([])
      const outside = popup.querySelector<HTMLButtonElement>('[data-date="2026-03-30"]')!
      outside.click()
      await mounted.flush()
      expect(mounted.updates).toEqual(['2026-03-30'])
      expect(document.activeElement).toBe(mounted.input())
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      mounted.input().click()
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-quick="next-monday"]')!.click()
      await mounted.flush()
      expect(mounted.updates).toEqual(['2026-03-30', '2026-03-23'])
      mounted.input().click()
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-03-23"]')!.click()
      await mounted.flush()
      expect(mounted.updates).toEqual(['2026-03-30', '2026-03-23'])
      mounted.input().click()
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(document.activeElement).toBe(mounted.input())
      expect(mounted.updates).toEqual(['2026-03-30', '2026-03-23'])
    })
  })

  it('blocks disabled and readonly editing, and enforces inclusive min and max', async () => {
    await using({ modelValue: '2026-10-12', disabled: true, min: '2026-10-12', max: '2026-10-14' }, async (mounted) => {
      const button = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!
      expect(mounted.input().disabled).toBe(true)
      expect(button.disabled).toBe(true)
      button.click()
      await type(mounted.input(), '2026-10-13')
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(mounted.updates).toEqual([])
    })
    await using({ modelValue: '2026-10-12', readonly: true }, async (mounted) => {
      expect(mounted.input().readOnly).toBe(true)
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await type(mounted.input(), '2026-10-13')
      expect(mounted.updates).toEqual([])
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
    })
    await using({ modelValue: '2026-10-12', min: '2026-10-12', max: '2026-10-14' }, async (mounted) => {
      mounted.input().click()
      await mounted.flush()
      for (const iso of ['2026-10-11', '2026-10-15']) {
        const day = mounted.container.querySelector<HTMLButtonElement>(`[data-date="${iso}"]`)!
        expect(day.getAttribute('aria-disabled')).toBe('true')
        day.click()
      }
      mounted.container.querySelector<HTMLButtonElement>('[data-date="2026-10-14"]')!.click()
      await mounted.flush()
      await type(mounted.input(), '2026-10-11')
      expect(mounted.input().checkValidity()).toBe(false)
      await type(mounted.input(), '2026-10-12')
      await type(mounted.input(), '20261014')
      expect(mounted.updates).toEqual(['2026-10-14', '2026-10-12', '2026-10-14'])
      expect(mounted.input().checkValidity()).toBe(true)
      mounted.input().click()
      await mounted.flush()
      const tomorrow = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-quick="tomorrow"]')
      expect(tomorrow).toBeNull()
    })
  })

  it('closes on an outside pointer without restoring an invalid draft', async () => {
    await using({ modelValue: '2026-04-01' }, async (mounted) => {
      await type(mounted.input(), '2026-04')
      mounted.input().click()
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-popup]')).not.toBeNull()
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(mounted.input().value).toBe('2026-04')
      expect(mounted.updates).toEqual([])
      expect(mounted.container.querySelector('[data-ms-date-error]')?.textContent).toContain('请输入完整日期')
    })
  })

  it('keeps an invalid draft during a save and consumes only the Escape used to cancel it', async () => {
    await using({ modelValue: '2026-12-25' }, async (mounted) => {
      const input = mounted.input()
      await type(input, '2027-02-29')
      mounted.state.disabled = true
      await mounted.flush()
      await type(input, '2028-02-29')
      mounted.state.disabled = false
      await mounted.flush()
      expect(input.value).toBe('2027-02-29')
      expect(input.checkValidity()).toBe(false)
      const keys: string[] = []
      mounted.container.addEventListener('keydown', () => keys.push('down'))
      mounted.container.addEventListener('keyup', () => keys.push('up'))
      for (let i = 0; i < 2; i++) {
        for (const key of ['keydown', 'keyup']) {
          input.dispatchEvent(new KeyboardEvent(key, { key: 'Escape', bubbles: true, cancelable: true }))
        }
        await mounted.flush()
        expect(keys).toEqual(i ? ['down', 'up'] : [])
      }
      expect(input.value).toBe('2026-12-25')
      expect(mounted.updates).toEqual([])
    })
  })

  it('contains Escape after clicking the calendar button from outside the field', async () => {
    await using({}, async (mounted) => {
      const button = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      await mounted.flush()
      expect(mounted.container.contains(document.activeElement)).toBe(true)
      expect(mounted.container.querySelector('[data-ms-date-popup]')).not.toBeNull()
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await mounted.flush()
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(document.activeElement).toBe(mounted.input())
    })
  })

  it('lets a clean Escape reach a dialog, and replaces a draft when the value changes', async () => {
    await using({ modelValue: '2026-04-01' }, async (mounted) => {
      let escapes = 0
      mounted.container.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') escapes += 1
      })
      mounted.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      expect(escapes).toBe(1)
      mounted.state.modelValue = '2026-08-08'
      await mounted.flush()
      expect(mounted.input().value).toBe('2026-08-08')
      mounted.input().click()
      await mounted.flush()
      await type(mounted.input(), '2026-08')
      mounted.state.modelValue = '2026-09-01'
      await mounted.flush()
      expect(mounted.input().value).toBe('2026-09-01')
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(mounted.invalids.at(-1)).not.toBe(true)
    })
  })

  it('forwards native attributes to the real input and exposes focus', async () => {
    await using({
      modelValue: '',
      id: 'due',
      name: 'due-date',
      type: 'date',
      required: true,
      quick: true,
      placeholder: '选一天',
      'data-testid': 'due-input',
      'aria-label': '截止日期',
      'aria-describedby': 'due-hint',
    }, async (mounted) => {
      const input = mounted.input()
      expect(input.id).toBe('due')
      expect(input.name).toBe('due-date')
      expect(input.type).toBe('text')
      expect(input.required).toBe(true)
      expect(input.placeholder).toBe('选一天')
      expect(input.getAttribute('data-testid')).toBe('due-input')
      expect(input.getAttribute('aria-label')).toBe('截止日期')
      expect(input.getAttribute('aria-describedby')).toBe('due-hint')
      expect(input.checkValidity()).toBe(false)
      localeApi.setLocale('en')
      await mounted.flush()
      mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await mounted.flush()
      expect(mounted.container.querySelector('[aria-label="Open calendar"], [aria-label="Close calendar"]')).not.toBeNull()
      expect(mounted.container.textContent).toContain('Today')
      expect(mounted.container.textContent).toContain('Tomorrow')
      expect(mounted.container.textContent).toContain('Next Monday')
    })

    const picker = ref<{ focus: () => void } | null>(null)
    const view = mountView(() => h(MsDatePicker, { modelValue: '2026-05-01', id: 'focus-due', ref: picker }))
    try {
      await flush()
      picker.value?.focus()
      expect(document.activeElement).toBe(view.container.querySelector('#focus-due'))
    } finally {
      view.dispose()
    }
  })

  it('does not submit a form and flips the popup away from a short edge', async () => {
    let submitted = 0
    const original = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function () {
      const box = (left: number, top: number, width: number, height: number) => ({
        x: left,
        y: top,
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        toJSON() { return {} },
      })
      if (this.classList.contains('ms-date__field')) return box(800, 500, 180, 32) as DOMRect
      if (this.getAttribute('data-ms-date-popup') !== null) return box(0, 0, 280, 360) as DOMRect
      return original.call(this)
    }
    let view: ReturnType<typeof mountView> | undefined
    try {
      view = mountView(() => h('form', {
        onSubmit: (event: Event) => {
          event.preventDefault()
          submitted += 1
        },
      }, [
        h(MsDatePicker, { modelValue: '2026-05-01', id: 'form-due' }),
        h('button', { type: 'submit' }, 'Save'),
      ]))
      await flush()
      const input = view.container.querySelector('input')!
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      view.container.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await flush()
      const popup = view.container.querySelector('[data-ms-date-popup]')!
      expect(popup.getAttribute('data-placement')).toBe('top')
      expect(popup.getAttribute('data-align')).toBe('end')
      expect(popup.getAttribute('role')).toBe('dialog')
      expect(popup.getAttribute('aria-modal')).toBe('false')
      popup.querySelector<HTMLButtonElement>('[data-date="2026-05-02"]')!.click()
      expect(submitted).toBe(0)
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original
      view?.dispose()
    }
  })

  it('uses English copy and disables quick dates outside the range', async () => {
    localeApi.setLocale('en')
    await using({ modelValue: '', today: '2026-05-01', quick: true, max: '2026-05-01' }, async (mounted) => {
      mounted.input().click()
      await mounted.flush()
      const today = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-quick="today"]')!
      const tomorrow = mounted.container.querySelector<HTMLButtonElement>('[data-ms-date-quick="tomorrow"]')!
      expect(today.disabled).toBe(false)
      expect(tomorrow.disabled).toBe(true)
      tomorrow.click()
      today.click()
      await mounted.flush()
      expect(mounted.updates).toEqual(['2026-05-01'])
      expect(mounted.container.querySelector('[data-ms-date-popup]')).toBeNull()
    })
  })
})
