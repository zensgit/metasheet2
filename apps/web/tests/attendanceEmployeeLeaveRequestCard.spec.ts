import { createApp, nextTick, reactive, ref, type App } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import AttendanceEmployeeLeaveRequestCard from '../src/views/attendance/AttendanceEmployeeLeaveRequestCard.vue'

describe('dedicated leave card derived duration', () => {
  let app: App<Element> | undefined
  let root: HTMLDivElement | undefined
  afterEach(() => { app?.unmount(); root?.remove() })

  function mountCard(
    resolveTimes?: () => { requestedInAt: string; requestedOutAt: string } | null,
    options: { locale?: 'en' | 'zh'; form?: Partial<{
      leaveTypeId: string
      workDate: string
      requestedInAt: string
      requestedOutAt: string
      minutes: string
      reason: string
      attachmentUrl: string
    }>; todayWorkDate?: string; canSubmit?: boolean; onInvalid?: (value: boolean) => void; onSubmit?: () => void } = {},
  ) {
    const form = reactive({
      leaveTypeId: 'annual', workDate: '2026-04-15',
      requestedInAt: '2026-04-15T09:00', requestedOutAt: '2026-04-15T18:00',
      minutes: '450', reason: 'keep', attachmentUrl: '', ...options.form,
    })
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(AttendanceEmployeeLeaveRequestCard, {
      tr: (en: string, zh: string) => options.locale === 'zh' ? zh : en,
      requestForm: form, todayWorkDate: options.todayWorkDate ?? '2026-04-15',
      leaveTypes: [{ id: 'annual', name: 'Annual' }, { id: 'sick', name: 'Sick' }],
      canQuickFill: true, submitting: false, canSubmit: options.canSubmit ?? true,
      resolveTimes, onInvalid: options.onInvalid, onSubmit: options.onSubmit,
    })
    app.mount(root)
    return form
  }

  function fieldInput(field: 'start' | 'end', part: 'date' | 'time' = 'date'): HTMLInputElement {
    const suffix = part === 'time' ? '-time' : ''
    return root!.querySelector<HTMLInputElement>(`[data-leave-card-${field}${suffix}]`)!
  }

  function setInput(input: HTMLInputElement, value: string): void {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  async function setDateTime(field: 'start' | 'end', value: string): Promise<void> {
    const [date, time] = value.split('T')
    setInput(fieldInput(field), date)
    await nextTick()
    setInput(fieldInput(field, 'time'), time)
  }

  it.each(['start', 'end'] as const)('clears derived minutes when %s is cleared', async field => {
    const form = mountCard()
    const input = fieldInput(field)
    setInput(input, '')
    await nextTick()
    expect(form.minutes).toBe('')
    expect(field === 'start' ? form.requestedInAt : form.requestedOutAt).toBe('')
    expect(fieldInput(field, 'time').value).toBe('')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(form.reason).toBe('keep')
  })

  it.each([
    ['en', ['Start date', 'Start time (required)', 'End date', 'End time (required)']],
    ['zh', ['开始日期', '开始时间（必填）', '结束日期', '结束时间（必填）']],
  ] as const)('distinguishes the start and end inputs for screen readers in %s', (locale, labels) => {
    mountCard(undefined, { locale })
    const fields = [fieldInput('start'), fieldInput('start', 'time'), fieldInput('end'), fieldInput('end', 'time')]
    expect(fields.map(input => input.getAttribute('aria-label'))).toEqual(labels)
  })

  it('allows a single complete endpoint and both empty endpoints', async () => {
    const invalid: boolean[] = []
    let submits = 0
    const form = mountCard(undefined, {
      onInvalid: value => invalid.push(value),
      onSubmit: () => { submits += 1 },
    })
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!
    expect(invalid.at(-1)).toBe(false)

    setInput(fieldInput('start'), '')
    await nextTick()
    expect(form.requestedInAt).toBe('')
    expect(form.requestedOutAt).toBe('2026-04-15T18:00')
    expect(root!.querySelector('[data-leave-range-error]')).toBeNull()
    expect(invalid.at(-1)).toBe(false)
    expect(submit.disabled).toBe(false)
    submit.click()
    expect(submits).toBe(1)

    setInput(fieldInput('end'), '')
    await nextTick()
    expect(form.requestedInAt).toBe('')
    expect(form.requestedOutAt).toBe('')
    expect(root!.querySelector('[data-leave-range-error]')).toBeNull()
    expect(invalid.at(-1)).toBe(false)
    expect(submit.disabled).toBe(false)
    submit.click()
    expect(submits).toBe(2)
  })

  it.each([
    ['spring gap crossing', '2026-03-08T06:30:00.000Z', '2026-03-08T07:30:00.000Z', '60'],
    ['fall fold crossing', '2026-11-01T05:30:00.000Z', '2026-11-01T08:30:00.000Z', '180'],
  ])('derives manual duration from confirmed UTC instants for %s', async (_label, start, end, minutes) => {
    const form = mountCard(() => ({ requestedInAt: start, requestedOutAt: end }))
    await setDateTime('end', '2026-04-15T17:30')
    await nextTick()
    expect(form.minutes).toBe(minutes)
  })

  it('keeps ambiguous input unavailable then recomputes when its UTC choice is confirmed', async () => {
    const resolved = ref<{ requestedInAt: string; requestedOutAt: string } | null>(null)
    const form = mountCard(() => resolved.value)
    await setDateTime('end', '2026-04-15T17:30')
    await nextTick()
    expect(form.minutes).toBe('')
    resolved.value = { requestedInAt: '2026-11-01T06:30:00.000Z', requestedOutAt: '2026-11-01T08:30:00.000Z' }
    await nextTick()
    expect(form.minutes).toBe('120')
    resolved.value = null
    await nextTick()
    expect(form.minutes).toBe('')
  })

  it('does not replace a full-day policy preset when UTC range availability changes', async () => {
    const resolved = ref<{ requestedInAt: string; requestedOutAt: string } | null>(null)
    const form = mountCard(() => resolved.value)
    root!.querySelector<HTMLButtonElement>('[data-leave-card-preset="full_day"]')!.click()
    form.minutes = '480'
    resolved.value = { requestedInAt: '2026-03-08T05:00:00.000Z', requestedOutAt: '2026-03-08T08:00:00.000Z' }
    await nextTick()
    expect(form.minutes).toBe('480')
  })

  it.each([
    { kind: 'full_day', end: '18:00', minutes: '450' },
    { kind: 'morning_half', end: '13:30', minutes: '225' },
  ])('restores the $kind preset and $minutes minutes after an invalid time and Escape', async ({ kind, end, minutes }) => {
    const form = mountCard()
    const preset = root!.querySelector<HTMLButtonElement>(`[data-leave-card-preset="${kind}"]`)!
    preset.click()
    form.requestedInAt = '2026-04-15T09:00'
    form.requestedOutAt = `2026-04-15T${end}`
    form.minutes = minutes
    await nextTick()
    const endTime = fieldInput('end', 'time')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(endTime, '24:15')
    await nextTick()
    expect(endTime.value).toBe('24:15')
    expect(form.requestedOutAt).toBe(`2026-04-15T${end}`)
    expect(form.minutes).toBe(minutes)
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(submit.disabled).toBe(true)

    endTime.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(endTime.value).toBe(end)
    expect(form.minutes).toBe(minutes)
    expect(preset.getAttribute('aria-pressed')).toBe('true')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).not.toBe('—')
    expect(submit.disabled).toBe(false)
  })

  it('reselecting the same preset resets both pickers without a parent value change', async () => {
    const form = mountCard()
    const preset = root!.querySelector<HTMLButtonElement>('[data-leave-card-preset="full_day"]')!
    preset.click()
    form.minutes = '450'
    await nextTick()
    const originalDate = fieldInput('start')
    const originalTime = fieldInput('start', 'time')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(originalDate, '2027-02-29')
    setInput(originalTime, '24:15')
    await nextTick()
    expect(submit.disabled).toBe(true)

    preset.click()
    await nextTick()
    const resetDate = fieldInput('start')
    const resetTime = fieldInput('start', 'time')
    expect(resetDate).not.toBe(originalDate)
    expect(resetTime).not.toBe(originalTime)
    expect(resetDate.value).toBe('2026-04-15')
    expect(resetTime.value).toBe('09:00')
    expect(resetDate.getAttribute('aria-invalid')).not.toBe('true')
    expect(resetTime.getAttribute('aria-invalid')).not.toBe('true')
    expect(form.requestedInAt).toBe('2026-04-15T09:00')
    expect(form.minutes).toBe('450')
    expect(preset.getAttribute('aria-pressed')).toBe('true')
    expect(submit.disabled).toBe(false)
  })

  it('clears derived minutes for a reversed range then recovers the exact duration', async () => {
    const form = mountCard()
    await setDateTime('end', '2026-04-15T08:00')
    await nextTick()
    expect(form.minutes).toBe('')
    await setDateTime('end', '2026-04-15T17:30')
    await nextTick()
    expect(form.minutes).toBe('510')
  })

  it('keeps the original ids/names on real date inputs and preserves stored seconds', async () => {
    const form = mountCard(undefined, { form: { requestedInAt: '2026-04-15T09:00:30' } })
    const startDate = fieldInput('start')
    const startTime = fieldInput('start', 'time')
    const endDate = fieldInput('end')
    const endTime = fieldInput('end', 'time')

    expect(startDate.id).toBe('attendance-leave-card-start')
    expect(startDate.name).toBe('leaveCardStart')
    expect(startDate.value).toBe('2026-04-15')
    expect(startTime.id).toBe('attendance-leave-card-start-time')
    expect(startTime.name).toBe('leaveCardStartTime')
    expect(startTime.value).toBe('09:00:30')
    expect(endDate.id).toBe('attendance-leave-card-end')
    expect(endDate.name).toBe('leaveCardEnd')
    expect(endTime.value).toBe('18:00')
    expect(startTime).not.toBe(endTime)

    setInput(startDate, '2026-04-14')
    await nextTick()
    expect(form.requestedInAt).toBe('2026-04-14T09:00:30')
    expect(startTime.value).toBe('09:00:30')
  })

  it('keeps an explicit canSubmit false blocking submission', () => {
    let submits = 0
    mountCard(undefined, { canSubmit: false, onSubmit: () => { submits += 1 } })
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    expect(submit.disabled).toBe(true)
    submit.click()
    expect(submits).toBe(0)
  })

  it('retains an invalid draft without stale duration or submit, then recovers and syncs workDate', async () => {
    let submits = 0
    const form = mountCard(undefined, { onSubmit: () => { submits += 1 } })
    const start = fieldInput('start')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(start, '2027-02-29')
    await nextTick()
    expect(start.value).toBe('2027-02-29')
    expect(form.requestedInAt).toBe('2026-04-15T09:00')
    expect(form.minutes).toBe('450')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(form.reason).toBe('keep')
    expect(submit.disabled).toBe(true)
    submit.click()
    expect(submits).toBe(0)

    setInput(start, '2026-04-14')
    await nextTick()
    expect(form.requestedInAt).toBe('2026-04-14T09:00')
    expect(form.workDate).toBe('2026-04-14')
    expect(form.minutes).toBe('1980')
    expect(submit.disabled).toBe(false)
  })

  it('keeps workDate unchanged until a changed start date has a valid time', async () => {
    const form = mountCard()
    const startDate = fieldInput('start')
    const startTime = fieldInput('start', 'time')

    setInput(startDate, '')
    await nextTick()
    expect(startTime.value).toBe('')
    expect(form.workDate).toBe('2026-04-15')

    setInput(startDate, '2026-04-16')
    await nextTick()
    expect(form.requestedInAt).toBe('2026-04-16T')
    expect(form.workDate).toBe('2026-04-15')

    setInput(startTime, '09:00')
    await nextTick()
    expect(form.requestedInAt).toBe('2026-04-16T09:00')
    expect(form.workDate).toBe('2026-04-16')
  })

  it('clears a required time without sending the old endpoint and recovers on correction', async () => {
    const form = mountCard()
    const endTime = fieldInput('end', 'time')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(endTime, '')
    await nextTick()
    expect(form.requestedOutAt).toBe('2026-04-15T')
    expect(form.minutes).toBe('')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(submit.disabled).toBe(true)

    setInput(endTime, '17:30')
    await nextTick()
    expect(form.requestedOutAt).toBe('2026-04-15T17:30')
    expect(form.minutes).toBe('510')
    expect(submit.disabled).toBe(false)
  })

  it('restores the accepted time and duration with Escape after an incomplete draft', async () => {
    const form = mountCard()
    const endTime = fieldInput('end', 'time')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(endTime, '17:')
    await nextTick()
    expect(endTime.value).toBe('17:')
    expect(form.requestedOutAt).toBe('2026-04-15T18:00')
    expect(form.minutes).toBe('450')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(submit.disabled).toBe(true)

    endTime.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(endTime.value).toBe('18:00')
    expect(form.requestedOutAt).toBe('2026-04-15T18:00')
    expect(form.minutes).toBe('450')
    expect(submit.disabled).toBe(false)
  })

  it('clears an invalid time draft by reselecting the accepted suggestion with zero invalid submits', async () => {
    let submits = 0
    const form = mountCard(undefined, { onSubmit: () => { submits += 1 } })
    const endTime = fieldInput('end', 'time')
    const submit = root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!

    setInput(endTime, '17:')
    await nextTick()
    expect(endTime.value).toBe('17:')
    expect(form.requestedOutAt).toBe('2026-04-15T18:00')
    expect(form.minutes).toBe('450')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    expect(submit.disabled).toBe(true)
    submit.click()
    expect(submits).toBe(0)

    const list = document.getElementById(endTime.getAttribute('list')!)!
    const accepted = list.querySelector<HTMLOptionElement>('option[value="18:00"]')!
    setInput(endTime, accepted.value)
    await nextTick()
    expect(endTime.value).toBe('18:00')
    expect(endTime.getAttribute('aria-invalid')).not.toBe('true')
    expect(form.requestedOutAt).toBe('2026-04-15T18:00')
    expect(form.minutes).toBe('450')
    expect(submit.disabled).toBe(false)
  })

  it('offers no local-day shortcuts until the attendance day resolves', async () => {
    const form = mountCard(undefined, { todayWorkDate: '' })
    for (const field of ['start', 'end'] as const) {
      const input = fieldInput(field)
      input.click()
      await nextTick()
      const picker = input.closest('[data-ms-date]')!
      expect(picker.querySelector('[data-ms-calendar]')).not.toBeNull()
      expect(picker.querySelector('[data-ms-date-quick]')).toBeNull()
    }
    setInput(fieldInput('end'), '20260416')
    await nextTick()
    expect(form.requestedOutAt).toBe('2026-04-16T18:00')
  })

  it('uses the attendance day and keeps an invalid time when only the date is corrected', async () => {
    const form = mountCard()
    const date = fieldInput('start')
    const time = fieldInput('start', 'time')
    setInput(date, '2027-02-29')
    setInput(time, '24:15')
    await nextTick()
    date.click()
    await nextTick()
    const picker = date.closest('.ms-date-time-picker')!
    expect(picker.querySelector('[aria-current="date"]')?.getAttribute('data-date')).toBe('2026-04-15')
    picker.querySelector<HTMLButtonElement>('[data-ms-date-quick="today"]')!.click()
    await nextTick()

    expect(fieldInput('start').value).toBe('2026-04-15')
    expect(fieldInput('start', 'time').value).toBe('24:15')
    expect(fieldInput('start', 'time').getAttribute('aria-invalid')).toBe('true')
    expect(form.requestedInAt).toBe('2026-04-15T09:00')
    expect(root!.querySelector<HTMLButtonElement>('[data-leave-card-submit]')!.disabled).toBe(true)
  })

  it('recovers when the accepted date is re-entered in another supported format', async () => {
    const form = mountCard()
    const start = fieldInput('start')

    setInput(start, '2027-02-29')
    await nextTick()
    expect(form.minutes).toBe('450')
    expect(root!.querySelector('[data-leave-card-duration-value]')!.textContent).toBe('—')
    setInput(start, '2026/04/15')
    await nextTick()

    expect(start.value).toBe('2026-04-15')
    expect(form.requestedInAt).toBe('2026-04-15T09:00')
    expect(form.minutes).toBe('450')
  })
})
