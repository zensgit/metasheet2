import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App as VueApp } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import MsDatePicker from '../src/shared/date/MsDatePicker.vue'
import MsDateTimePicker from '../src/shared/date/MsDateTimePicker.vue'
import MsDateRangePicker from '../src/shared/date/MsDateRangePicker.vue'
import MsTimePicker from '../src/shared/date/MsTimePicker.vue'

const mounted: Array<{ app: VueApp<Element>; container: HTMLDivElement }> = []
const { setLocale } = useLocale()

async function flushUi(): Promise<void> {
  await Promise.resolve()
  await nextTick()
}

function mountHost(render: () => ReturnType<typeof h>): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render })
  app.mount(container)
  // createInvoker ignores a key at the same Date.now() as attach, including direct Escape.
  vi.advanceTimersByTime(1)
  mounted.push({ app, container })
  return container
}

function input(container: HTMLElement, testid: string): HTMLInputElement {
  const element = container.querySelector(`[data-testid="${testid}"]`)
  if (!(element instanceof HTMLInputElement)) throw new Error(`${testid} is not an input`)
  return element
}

async function type(element: HTMLInputElement, value: string): Promise<void> {
  element.value = value
  element.dispatchEvent(new Event('input', { bubbles: true }))
  await flushUi()
}

async function key(element: HTMLInputElement, value: string): Promise<void> {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
  await flushUi()
}

function mountTime(initial = '', props: Record<string, unknown> = {}) {
  const value = ref(initial)
  const updates: string[] = []
  const reconfirms: string[] = []
  const invalid: boolean[] = []
  const picker = ref<{ focus: () => void; reset: () => void } | null>(null)
  const container = mountHost(() => h(MsTimePicker, {
    ref: picker,
    modelValue: value.value,
    'data-testid': 'time',
    ...props,
    'onUpdate:modelValue': (next: string) => {
      updates.push(next)
      value.value = next
    },
    onReconfirm: (next: string) => reconfirms.push(next),
    onInvalid: (next: boolean) => invalid.push(next),
  }))
  return { container, value, updates, reconfirms, invalid, picker }
}

function mountDate(initial = '', props: Record<string, unknown> = {}) {
  const value = ref(initial)
  const updates: string[] = []
  const invalid: boolean[] = []
  const container = mountHost(() => h(MsDatePicker, {
    modelValue: value.value,
    'data-testid': 'date',
    ...props,
    'onUpdate:modelValue': (next: string) => {
      updates.push(next)
      value.value = next
    },
    onInvalid: (next: boolean) => invalid.push(next),
  }))
  return { container, updates, invalid }
}

function mountDateTime(initialDate = '', initialTime = '', props: Record<string, unknown> = {}) {
  const date = ref(initialDate)
  const time = ref(initialTime)
  const dates: string[] = []
  const times: string[] = []
  const invalid: boolean[] = []
  const container = mountHost(() => h(MsDateTimePicker, {
    date: date.value,
    time: time.value,
    dateAttrs: { id: 'due-date', 'data-testid': 'due-date' },
    timeAttrs: { id: 'due-time', 'data-testid': 'due-time' },
    ...props,
    'onUpdate:date': (next: string) => {
      dates.push(next)
      date.value = next
    },
    'onUpdate:time': (next: string) => {
      times.push(next)
      time.value = next
    },
    onInvalid: (next: boolean) => invalid.push(next),
  }))
  return { container, date, time, dates, times, invalid }
}

function mountRange(initialStart = '', initialEnd = '', props: Record<string, unknown> = {}) {
  const start = ref(initialStart)
  const end = ref(initialEnd)
  const starts: string[] = []
  const ends: string[] = []
  const invalid: boolean[] = []
  const container = mountHost(() => h(MsDateRangePicker, {
    start: start.value,
    end: end.value,
    startAttrs: { id: 'range-start', 'data-testid': 'range-start' },
    endAttrs: { id: 'range-end', 'data-testid': 'range-end' },
    ...props,
    'onUpdate:start': (next: string) => {
      starts.push(next)
      start.value = next
    },
    'onUpdate:end': (next: string) => {
      ends.push(next)
      end.value = next
    },
    onInvalid: (next: boolean) => invalid.push(next),
  }))
  return { container, start, end, starts, ends, invalid }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  setLocale('en')
})

afterEach(() => {
  while (mounted.length) {
    const { app, container } = mounted.pop()!
    app.unmount()
    container.remove()
  }
  setLocale('en')
  vi.useRealTimers()
})

describe('rejected drafts after a limit changes', () => {
  for (const [kind, initial, limit, typed, relaxed] of [
    ['date', '2026-01-05', '2026-01-10', '2026-01-12', '2026-01-15'],
    ['time', '09:00', '10:00', '11:00', '12:00'],
  ]) {
    it(`keeps the ${kind} blocked until the displayed value is confirmed`, async () => {
      const max = ref(limit)
      const value = ref(initial)
      const updates: string[] = []
      const invalid: boolean[] = []
      const container = mountHost(() => {
        const props = {
          modelValue: value.value,
          max: max.value,
          'data-testid': kind,
          'onUpdate:modelValue': (next: string) => {
            value.value = next
            updates.push(next)
          },
          onInvalid: (next: boolean) => invalid.push(next),
        }
        return kind === 'date' ? h(MsDatePicker, props) : h(MsTimePicker, props)
      })
      const field = input(container, kind)
      await type(field, typed)
      max.value = relaxed
      await flushUi()
      expect(invalid).toEqual([true])
      expect(updates).toEqual([])
      expect(field.value).toBe(typed)
      expect(field.checkValidity()).toBe(false)
      field.focus()
      field.dispatchEvent(new Event('change', { bubbles: true }))
      field.blur()
      await flushUi()
      expect(invalid).toEqual([true])
      expect(updates).toEqual([])
      expect(field.value).toBe(typed)
      expect(field.checkValidity()).toBe(false)
      await key(field, 'Enter')
      expect(updates).toEqual([typed])
      expect(invalid).toEqual([true, false])
      expect(field.checkValidity()).toBe(true)
      field.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
      expect(updates).toEqual([typed])
      expect(invalid).toEqual([true, false])
    })
  }
})

describe('context identity', () => {
  async function checkSwitch(
    props: { contextKey: string },
    state: { container: HTMLElement, invalid: boolean[] },
    fields: Record<string, string>,
    ...updates: string[][]
  ) {
    const { container, invalid } = state
    const initial = Object.keys(fields).length === 2 ? [false] : []
    expect(invalid).toEqual([...initial, true])
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    if (!('time' in fields)) {
      expect(container.querySelector('[data-ms-date-popup]')).not.toBeNull()
    }

    // A rejected draft must be discarded, then even valid -> valid must report once.
    const expected = [...initial, true]
    for (const context of ['B', 'C']) {
      props.contextKey = context
      await flushUi()
      expected.push(false)
      expect(invalid).toEqual(expected)
      for (const [id, value] of Object.entries(fields)) expect(input(container, id).value).toBe(value)
      for (const writes of updates) expect(writes).toEqual([])
      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(container.querySelector('[data-ms-date-popup]')).toBeNull()
    }
  }

  async function rejectDate(field: HTMLInputElement) {
    await type(field, '2026-12')
    await key(field, 'Enter')
    field.click()
    await flushUi()
  }

  it.each(['', '2026-12-25'])('resets a draft and popup across equal dates "%s"', async initial => {
    const props = reactive({ contextKey: 'A' })
    const state = mountDate(initial, props)
    await rejectDate(input(state.container, 'date'))
    await checkSwitch(props, state, { date: initial }, state.updates)
  })

  it.each(['', '09:00:45'])('resets a draft across equal times "%s"', async initial => {
    const props = reactive({ contextKey: 'A' })
    const state = mountTime(initial, props)
    await type(input(state.container, 'time'), '09:')
    await checkSwitch(props, state, { time: initial }, state.updates)
  })

  it.each([['', ''], ['2026-12-25', '09:00:45']])('resets both fields across equal date-times "%s %s"', async (date, time) => {
    const props = reactive({ contextKey: 'A' })
    const state = mountDateTime(date, time, props)
    const field = input(state.container, 'due-date')
    if (date) {
      await type(input(state.container, 'due-time'), '09:')
      field.click()
      await flushUi()
    } else {
      await rejectDate(field)
    }
    await checkSwitch(props, state, { 'due-date': date, 'due-time': time }, state.dates, state.times)
  })

  it.each([['', ''], ['2026-12-25', '2026-12-26']])('resets both endpoints across equal ranges "%s – %s"', async (start, end) => {
    const props = reactive({ contextKey: 'A' })
    const state = mountRange(start, end, props)
    await rejectDate(input(state.container, start ? 'range-end' : 'range-start'))
    await checkSwitch(props, state, { 'range-start': start, 'range-end': end }, state.starts, state.ends)
  })

  it('treats null and undefined values as empty without implicit writes', async () => {
    for (const empty of [null, undefined]) {
      const date = mountDate('', { modelValue: empty })
      const time = mountTime('', { modelValue: empty })
      const dateTime = mountDateTime('', '', { date: empty, time: empty })
      const range = mountRange('', '', { start: empty, end: empty })
      await flushUi()

      expect(input(date.container, 'date').value).toBe('')
      expect(input(time.container, 'time').value).toBe('')
      expect(input(dateTime.container, 'due-date').value).toBe('')
      expect(input(dateTime.container, 'due-time').value).toBe('')
      expect(input(range.container, 'range-start').value).toBe('')
      expect(input(range.container, 'range-end').value).toBe('')
      expect(date.updates).toEqual([])
      expect(time.updates).toEqual([])
      expect(dateTime.dates).toEqual([])
      expect(dateTime.times).toEqual([])
      expect(range.starts).toEqual([])
      expect(range.ends).toEqual([])
      expect(date.invalid).toEqual([])
      expect(time.invalid).toEqual([])
      expect(dateTime.invalid).toEqual([false])
      expect(range.invalid).toEqual([false])
      for (const state of [date, time, dateTime, range]) {
        expect(state.container.querySelector('[role="alert"]')).toBeNull()
      }
    }
  })
})

describe('MsTimePicker', () => {
  it('accepts manual, pasted, and datalist input without duplicate native change writes', async () => {
    const { container, updates } = mountTime()
    const field = input(container, 'time')
    expect(field.type).toBe('text')
    expect(field.getAttribute('inputmode')).toBe('numeric')
    expect(container.querySelector('datalist option[value="00:00"]')).not.toBeNull()
    expect(container.querySelector('datalist option[value="23:30"]')).not.toBeNull()

    await type(field, '09:05')
    field.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    await type(field, '17:45')
    expect(updates).toEqual(['09:05', '17:45'])
  })

  it('accepts numeric-keyboard HHmm input and rejects invalid compact values', async () => {
    const { container, updates, invalid } = mountTime()
    const field = input(container, 'time')
    await type(field, '0930')
    expect(updates).toEqual(['09:30'])
    await type(field, '2360')
    expect(field.value).toBe('2360')
    expect(updates).toEqual(['09:30'])
    expect(invalid).toEqual([true])
  })

  it('normalizes zero seconds and leaves existing nonzero seconds untouched', async () => {
    const zero = mountTime()
    await type(input(zero.container, 'time'), '23:59:00')
    expect(zero.updates).toEqual(['23:59'])

    const seconds = mountTime('12:34:56')
    const field = input(seconds.container, 'time')
    expect(field.value).toBe('12:34:56')
    field.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(seconds.updates).toEqual([])
    expect(seconds.invalid).toEqual([])
  })

  it('rejects explicitly entered nonzero seconds instead of truncating them', async () => {
    const { container, updates, invalid } = mountTime('12:34')
    const field = input(container, 'time')
    await type(field, '12:34:56')
    expect(field.value).toBe('12:34:56')
    expect(updates).toEqual([])
    expect(invalid).toEqual([true])
  })

  it('keeps incomplete and invalid drafts visible and blocks the model', async () => {
    const { container, updates, invalid } = mountTime('10:15')
    const field = input(container, 'time')
    await type(field, '10:')
    expect(field.value).toBe('10:')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/24-hour/i)
    await type(field, '24:00')
    expect(field.value).toBe('24:00')
    expect(updates).toEqual([])
    expect(invalid).toEqual([true])

    await type(field, '10:30')
    expect(updates).toEqual(['10:30'])
    expect(invalid).toEqual([true, false])
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('enforces minute bounds without discarding the rejected text', async () => {
    const { container, updates, invalid } = mountTime('09:00', { min: '09:00', max: '17:00' })
    await type(input(container, 'time'), '17:01')
    expect(updates).toEqual([])
    expect(invalid).toEqual([true])
    expect(input(container, 'time').value).toBe('17:01')
  })

  it('clears only on explicit empty input and restores the last accepted value on Escape', async () => {
    const { container, updates, invalid } = mountTime('10:15')
    const field = input(container, 'time')
    await type(field, '11:20')
    await type(field, 'bad')
    await key(field, 'Escape')
    expect(field.value).toBe('11:20')
    expect(updates).toEqual(['11:20'])
    expect(invalid).toEqual([true, false])

    await type(field, '   ')
    expect(field.value).toBe('   ')
    expect(updates).toEqual(['11:20'])
    expect(invalid).toEqual([true, false, true])
    await key(field, 'Escape')
    expect(invalid).toEqual([true, false, true, false])

    await type(field, '')
    field.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(updates).toEqual(['11:20', ''])
  })

  it('forwards native attributes, exposes focus, and ignores disabled input', async () => {
    const enabled = mountTime('', {
      id: 'clock',
      name: 'clock',
      'aria-label': 'Due time',
      'aria-describedby': 'clock-help',
    })
    const field = input(enabled.container, 'time')
    expect(field.id).toBe('clock')
    expect(field.name).toBe('clock')
    expect(field.getAttribute('aria-label')).toBe('Due time')
    enabled.picker.value?.focus()
    expect(document.activeElement).toBe(field)

    const disabled = mountTime('08:00', { disabled: true, readonly: true })
    const blocked = input(disabled.container, 'time')
    expect(blocked.disabled).toBe(true)
    expect(blocked.readOnly).toBe(true)
    await type(blocked, '09:00')
    expect(disabled.updates).toEqual([])
    expect(blocked.value).toBe('08:00')
    blocked.value = '09:30'
    blocked.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(blocked.value).toBe('08:00')
  })

  it('restores readonly DOM drafts on synthetic input and change', async () => {
    const { container, updates } = mountTime('08:00', { readonly: true })
    const field = input(container, 'time')
    expect(field.disabled).toBe(false)
    expect(field.readOnly).toBe(true)
    await type(field, '09:00')
    expect(field.value).toBe('08:00')
    field.value = '09:30'
    field.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(field.value).toBe('08:00')
    expect(updates).toEqual([])
  })

  it('preserves an invalid draft across a temporary disabled state', async () => {
    const value = ref('09:00')
    const disabled = ref(false)
    const updates: string[] = []
    const invalid: boolean[] = []
    const container = mountHost(() => h(MsTimePicker, {
      modelValue: value.value,
      disabled: disabled.value,
      'data-testid': 'time',
      'onUpdate:modelValue': (next: string) => {
        updates.push(next)
        value.value = next
      },
      onInvalid: (next: boolean) => invalid.push(next),
    }))
    const field = input(container, 'time')
    await type(field, '09:')
    disabled.value = true
    await flushUi()
    expect(field.value).toBe('09:')
    expect(field.disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    disabled.value = false
    await flushUi()
    expect(field.value).toBe('09:')
    expect(invalid).toEqual([true])
    expect(updates).toEqual([])
    await type(field, '09:30')
    expect(updates).toEqual(['09:30'])
    expect(invalid).toEqual([true, false])
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('keeps an incomplete clock on IME Escape %j', async (ime) => {
    const { container, updates, reconfirms, invalid } = mountTime('09:30')
    const field = input(container, 'time')
    await type(field, '09:3')
    const dismiss = vi.fn()
    container.addEventListener('keydown', dismiss)
    container.addEventListener('keyup', dismiss)
    const down = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...ime })
    field.dispatchEvent(down)
    field.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true, ...ime }))
    await flushUi()
    expect(dismiss).not.toHaveBeenCalled()
    expect([down.defaultPrevented, field.value, updates, reconfirms, invalid]).toEqual([false, '09:3', [], [], [true]])
  })

  it('intercepts Escape keydown and keyup only while a draft exists', async () => {
    const value = ref('10:15')
    const parentKeys: string[] = []
    const container = mountHost(() => h('div', {
      onKeydown: (event: KeyboardEvent) => parentKeys.push(`down:${event.key}`),
      onKeyup: (event: KeyboardEvent) => parentKeys.push(`up:${event.key}`),
    }, [h(MsTimePicker, {
      modelValue: value.value,
      'data-testid': 'time',
    })]))
    const field = input(container, 'time')
    await type(field, 'bad')
    const down = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    field.dispatchEvent(down)
    field.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(field.value).toBe('10:15')
    expect(down.defaultPrevented).toBe(true)
    expect(parentKeys).toEqual([])

    const cleanDown = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    field.dispatchEvent(cleanDown)
    field.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(cleanDown.defaultPrevented).toBe(false)
    expect(parentKeys).toEqual(['down:Escape', 'up:Escape'])
  })

  it('reacts to changing bounds and external ARIA attributes', async () => {
    const model = ref('09:00')
    const min = ref('09:00')
    const externalInvalid = ref(false)
    const description = ref('clock-help-a')
    const invalid: boolean[] = []
    const container = mountHost(() => h(MsTimePicker, {
      modelValue: model.value,
      min: min.value,
      'data-testid': 'time',
      'aria-invalid': externalInvalid.value ? 'true' : 'false',
      'aria-describedby': description.value,
      onInvalid: (next: boolean) => invalid.push(next),
    }))
    const field = input(container, 'time')

    min.value = '10:00'
    await flushUi()
    expect(invalid).toEqual([true])
    expect(field.getAttribute('aria-describedby')).toContain('clock-help-a')

    min.value = '08:00'
    externalInvalid.value = true
    description.value = 'clock-help-b'
    await flushUi()
    expect(invalid).toEqual([true, false])
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(field.getAttribute('aria-describedby')).toBe('clock-help-b')

    externalInvalid.value = false
    await flushUi()
    expect(field.getAttribute('aria-invalid')).toBe('false')
  })

  it('uses localized validation text', async () => {
    setLocale('zh-CN')
    const { container } = mountTime()
    await type(input(container, 'time'), '25:00')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('时间')
  })

  it.each(['09:30', '0930'])('reconfirms %s once when an invalid clock returns to the accepted minute', async (typed) => {
    const { container, updates, reconfirms, invalid } = mountTime('09:30')
    const field = input(container, 'time')
    await type(field, '09:3')
    expect([field.value, updates, reconfirms, invalid]).toEqual(['09:3', [], [], [true]])
    await type(field, typed)
    expect([updates, reconfirms]).toEqual([[], ['09:30']])
    field.dispatchEvent(new Event('change', { bubbles: true }))
    field.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await flushUi()
    expect([field.value, updates, reconfirms, invalid]).toEqual(['09:30', [], ['09:30'], [true, false]])
  })

  it('keeps normal time updates separate from reconfirmation and ignores cancelled drafts', async () => {
    const clock = mountTime('09:30')
    const field = input(clock.container, 'time')
    const trace = () => [clock.updates, clock.reconfirms, clock.invalid]
    for (const name of ['input', 'change']) field.dispatchEvent(new Event(name, { bubbles: true }))
    field.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await flushUi()
    await type(field, '09:30')
    await type(field, '0930')
    expect(trace()).toEqual([[], [], []])
    await type(field, '09:3')
    await key(field, 'Escape')
    expect(field.value).toBe('09:30')
    await type(field, '09:3')
    clock.picker.value?.reset()
    await flushUi()
    expect(field.value).toBe('09:30')
    expect(trace()).toEqual([[], [], [true, false, true, false]])
    await type(field, '09:3')
    await type(field, '09:31')
    field.dispatchEvent(new Event('change', { bubbles: true }))
    field.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await flushUi()
    expect(field.value).toBe('09:31')
    expect(trace()).toEqual([['09:31'], [], [true, false, true, false, true, false]])
    const entered = mountTime()
    await type(input(entered.container, 'time'), '09:3')
    await type(input(entered.container, 'time'), '09:30')
    expect([entered.updates, entered.reconfirms, entered.invalid]).toEqual([['09:30'], [], [true, false]])
  })
})

describe('MsDatePicker composition contract', () => {
  it('accepts a real leap day and preserves an invalid leap-day draft', async () => {
    const valid = mountDate()
    await type(input(valid.container, 'date'), '20240229')
    expect(valid.updates).toEqual(['2024-02-29'])

    const invalid = mountDate('2027-02-28')
    const field = input(invalid.container, 'date')
    await type(field, '2027-02-29')
    expect(field.value).toBe('2027-02-29')
    expect(invalid.updates).toEqual([])
    expect(invalid.invalid).toEqual([true])
    await key(field, 'Escape')
    expect(field.value).toBe('2027-02-28')
    expect(invalid.invalid).toEqual([true, false])
  })
})

describe('MsDateTimePicker', () => {
  it('reports orphaned seconds on readonly or disabled mount without emitting a write', async () => {
    for (const props of [{ readonly: true }, { disabled: true }]) {
      const state = mountDateTime('', '12:34:56', props)
      await flushUi()
      const field = input(state.container, 'due-time')
      const alert = state.container.querySelector('[role="alert"]')
      expect(state.times).toEqual([])
      expect(state.dates).toEqual([])
      expect(state.invalid.at(-1)).toBe(true)
      expect(field.value).toBe('12:34:56')
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(alert?.textContent).toMatch(/date/i)
      expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(alert?.id)
    }
  })

  it('reports externally injected time without a date and never clears it automatically', async () => {
    const state = mountDateTime()
    expect(state.invalid.at(-1)).toBe(false)
    state.time.value = '12:34:56'
    await flushUi()
    expect(state.invalid.at(-1)).toBe(true)
    expect(state.times).toEqual([])
    expect(input(state.container, 'due-time').value).toBe('12:34:56')
    expect(state.container.querySelector('[role="alert"]')?.textContent).toMatch(/date/i)
    state.date.value = '2026-12-25'
    await flushUi()
    expect(state.invalid.at(-1)).toBe(false)
    expect(state.times).toEqual([])
  })

  it('resets an invalid time draft when the date is cleared while time is already empty', async () => {
    const state = mountDateTime('2026-12-25', '')
    const time = input(state.container, 'due-time')
    await type(time, '09:')
    expect(time.value).toBe('09:')
    expect(state.invalid.at(-1)).toBe(true)

    await type(input(state.container, 'due-date'), '')
    expect(state.dates).toEqual([''])
    expect(state.times).toEqual([])
    expect(time.value).toBe('')
    expect(state.invalid.at(-1)).toBe(false)
    expect(state.container.querySelector('[role="alert"]')).toBeNull()
  })

  it('keeps the accepted time when the date changes and clears both together', async () => {
    const state = mountDateTime('2026-12-01', '17:30')
    const date = input(state.container, 'due-date')
    await type(date, '20261225')
    expect(state.dates).toEqual(['2026-12-25'])
    expect(state.times).toEqual([])

    await type(date, '')
    expect(state.dates).toEqual(['2026-12-25', ''])
    expect(state.times).toEqual([''])
    expect(state.invalid.at(-1)).toBe(false)

    await key(date, 'Escape')
    expect(date.value).toBe('')
    expect(input(state.container, 'due-time').value).toBe('')
    expect(state.dates).toEqual(['2026-12-25', ''])
    expect(state.times).toEqual([''])
    expect(state.invalid.at(-1)).toBe(false)
  })

  it('supports optional time and reports a missing required time', async () => {
    const optional = mountDateTime('2026-12-25', '')
    expect(optional.invalid.at(-1)).toBe(false)

    const required = mountDateTime('2026-12-25', '', { requireTime: true })
    const requiredInput = input(required.container, 'due-time')
    expect(required.invalid.at(-1)).toBe(true)
    expect(requiredInput.getAttribute('aria-label')).toBe('Time (required)')
    expect(requiredInput.getAttribute('aria-invalid')).toBe('true')
    expect(required.container.querySelector('[role="alert"]')?.textContent).toMatch(/time/i)
    await type(input(required.container, 'due-time'), '09:00')
    expect(required.times).toEqual(['09:00'])
    expect(required.invalid.at(-1)).toBe(false)
  })

  it('propagates a time draft error without replacing the accepted value', async () => {
    const state = mountDateTime('2026-12-25', '09:00')
    await type(input(state.container, 'due-time'), '09:')
    expect(state.times).toEqual([])
    expect(state.time.value).toBe('09:00')
    expect(state.invalid.at(-1)).toBe(true)
  })

  it('forwards disabled state and bilingual accessible names to real inputs', async () => {
    setLocale('zh-CN')
    const state = mountDateTime('2026-12-25', '09:00', { disabled: true })
    const date = input(state.container, 'due-date')
    const time = input(state.container, 'due-time')
    expect(date.disabled).toBe(true)
    expect(time.disabled).toBe(true)
    expect(date.getAttribute('aria-label')).toContain('日期')
    expect(time.getAttribute('aria-label')).toContain('时间')
    await type(time, '10:00')
    expect(state.times).toEqual([])
  })
})

describe('MsDateRangePicker', () => {
  it('normalizes supported endpoint formats before checking reverse order', async () => {
    const ordered = mountRange('2026/12/26', '2026-12-27')
    await flushUi()
    expect(ordered.invalid.at(-1)).toBe(false)
    expect(ordered.starts).toEqual([])
    expect(ordered.ends).toEqual([])
    expect(ordered.container.querySelector('[role="alert"]')).toBeNull()

    const state = mountRange('20261225', '2026/12/24')
    await flushUi()
    expect(state.invalid.at(-1)).toBe(true)
    expect(state.starts).toEqual([])
    expect(state.ends).toEqual([])
    expect(state.container.querySelector('[role="alert"]')?.textContent).toMatch(/before start/i)
  })

  it('accepts ordered endpoints and reports reverse order without swapping them', async () => {
    const state = mountRange('2026-12-20', '2026-12-21')
    await type(input(state.container, 'range-end'), '2026-12-19')
    expect(state.start.value).toBe('2026-12-20')
    expect(state.end.value).toBe('2026-12-19')
    expect(state.ends).toEqual(['2026-12-19'])
    expect(state.invalid.at(-1)).toBe(true)
    expect(state.container.querySelector('[role="alert"]')?.textContent).toMatch(/before start/i)

    await type(input(state.container, 'range-end'), '2026-12-22')
    expect(state.invalid.at(-1)).toBe(false)
    expect(state.container.querySelector('[role="alert"]')).toBeNull()
  })

  it('allows clearing either endpoint and resets stale order errors', async () => {
    const state = mountRange('2026-12-20', '2026-12-19')
    expect(state.invalid.at(-1)).toBe(true)
    await type(input(state.container, 'range-start'), '')
    expect(state.starts).toEqual([''])
    expect(state.invalid.at(-1)).toBe(false)
    expect(state.ends).toEqual([])
  })

  it('keeps endpoint ids distinct and forwards readonly and disabled state', async () => {
    const state = mountRange('2026-12-20', '2026-12-21', { readonly: true, disabled: true })
    const start = input(state.container, 'range-start')
    const end = input(state.container, 'range-end')
    expect(start.id).toBe('range-start')
    expect(end.id).toBe('range-end')
    expect(start.readOnly).toBe(true)
    expect(end.readOnly).toBe(true)
    expect(start.disabled).toBe(true)
    expect(end.disabled).toBe(true)
    await type(end, '2026-12-22')
    expect(state.ends).toEqual([])
  })
})
