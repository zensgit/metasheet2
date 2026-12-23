// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { formatRecordRequestTime } from '../src/views/attendance/attendanceRecordRequestPrefill'
import AttendanceRequestTimezoneFields from '../src/views/attendance/AttendanceRequestTimezoneFields.vue'
import type { AttendanceTimezoneTarget } from '../src/views/attendance/attendanceTimezoneTarget'
import { resolveAttendanceWallTime } from '../src/views/attendance/attendanceWallTime'

// Execute the actual SFC caller in isolation. This verifies caller-side races,
// not rendered UI or server authorization (covered by their own suites).
const source = readFileSync('src/views/AttendanceView.vue', 'utf8')
const script = source.split('<script setup lang="ts">')[1].split('</script>')[0]
const ast = ts.createSourceFile('AttendanceView.ts', script, ts.ScriptTarget.Latest, true)
const prefill = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'applyRecordRequestPrefill')
if (!prefill) throw new Error('REAL_PREFILL_CALLER_REQUIRED')
const code = ts.transpileModule(prefill.getText(ast), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText
const build = new Function('clearRequestSubmitStatus', 'requestForm', 'recordRequestPrefill', 'requestTimezone',
  'attendanceSessionGuard', 'setStatus', 'tr', 'formatRecordRequestTime', 'scrollToOverviewSection',
  'ATTENDANCE_OVERVIEW_SECTION_IDS', code + '; return applyRecordRequestPrefill') as (...args: unknown[]) => (draft: Draft) => Promise<void>
type Draft = { workDate: string; requestType: string; requestedInAt: string; requestedOutAt: string }
const draft = (date: string): Draft => ({ workDate: date, requestType: 'time_correction',
  requestedInAt: date + 'T01:00:30.123Z', requestedOutAt: date + 'T10:00:40.456Z' })
function pending() {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}
function fixture() {
  const form = { workDate: '', requestType: '', requestedInAt: '', requestedOutAt: '' }
  const record = { value: null as Draft | null }
  const target = { value: null as { workDate: string; timezone: string } | null }
  const ready = { value: true }
  const waits = [pending(), pending()]
  let index = 0
  const refresh = vi.fn(() => waits[index++].promise)
  const status = vi.fn()
  const scroll = vi.fn(async () => {})
  const apply = build(vi.fn(), form, record, { refresh, target, ready },
    { isCurrent: () => true }, status, (_en: string, zh: string) => zh,
    formatRecordRequestTime, scroll, { anomalies: 'anomalies' })
  return { form, record, target, waits, status, scroll, apply }
}
describe('actual request target prefill caller', () => {
  it('fills the target timezone and retains historical precision on an unchanged draft', async () => {
    const f = fixture();const task = f.apply(draft('2026-01-07'))
    f.target.value = { workDate: '2026-01-07', timezone: 'Asia/Tokyo' };f.waits[0].resolve();await task
    expect(f.form).toEqual({ workDate: '2026-01-07', requestType: 'time_correction',
      requestedInAt: '2026-01-07T10:00:30.123', requestedOutAt: '2026-01-07T19:00:40.456' })
    expect(f.scroll).toHaveBeenCalledTimes(1)
  })
  it('does not let a late A prefill overwrite B times using B target context', async () => {
    const f = fixture();const a = f.apply(draft('2026-01-07'));const b = f.apply(draft('2026-01-08'))
    f.target.value = { workDate: '2026-01-08', timezone: 'Asia/Singapore' }
    f.waits[1].resolve();await b
    const before = { ...f.form }
    f.waits[0].resolve();await a
    expect(f.form).toEqual(before)
    expect(f.form).toEqual({ workDate: '2026-01-08', requestType: 'time_correction',
      requestedInAt: '2026-01-08T09:00:30.123', requestedOutAt: '2026-01-08T18:00:40.456' })
    expect(f.status).toHaveBeenCalledTimes(1)
    expect(f.scroll).toHaveBeenCalledTimes(1)
  })
  it('preserves a manual input edit made while target refresh is pending', async () => {
    const f = fixture();const task = f.apply(draft('2026-01-07'))
    f.form.requestedInAt = '2026-01-07T12:34'
    f.target.value = { workDate: '2026-01-07', timezone: 'Asia/Tokyo' };f.waits[0].resolve();await task
    expect(f.form.requestedInAt).toBe('2026-01-07T12:34')
    expect(f.form.requestedOutAt).toBe('')
    expect(f.status).not.toHaveBeenCalled()
    expect(f.scroll).not.toHaveBeenCalled()
  })
  it('reports the attendance timezone (not a target shift timezone) when the target cannot be confirmed', async () => {
    const f = fixture();const task = f.apply(draft('2026-01-07'))
    f.target.value = null;f.waits[0].resolve();await task
    expect(f.form.requestedInAt).toBe('')
    expect(f.status).toHaveBeenCalledWith('无法确认考勤时区。', 'error')
    expect(f.scroll).not.toHaveBeenCalled()
  })
  it.each(['workDate', 'requestType'] as const)('does not fill after the user changes %s', async field => {
    const f = fixture();const task = f.apply(draft('2026-01-07'))
    f.form[field] = field === 'workDate' ? '2026-01-08' : 'leave'
    f.target.value = { workDate: f.form.workDate, timezone: 'Asia/Tokyo' };f.waits[0].resolve();await task
    expect(f.form.requestedInAt).toBe('')
    expect(f.form.requestedOutAt).toBe('')
    expect(f.status).not.toHaveBeenCalled()
    expect(f.scroll).not.toHaveBeenCalled()
  })
})

let requestApp: App | null = null
let requestContainer: HTMLDivElement | null = null

afterEach(() => {
  requestApp?.unmount()
  requestApp = null
  requestContainer?.remove()
  requestContainer = null
  useLocale().setLocale('en')
})

function mountRequestFields(locale: string) {
  useLocale().setLocale(locale)
  const target: AttendanceTimezoneTarget = {
    orgId: 'org-a', userId: 'user-a', workDate: '2026-11-01', timezone: 'America/New_York',
    contextFingerprint: 'a'.repeat(64), frozen: false, referenceId: null, provenance: null,
    window: { startAt: '2026-11-01T05:00:00.000Z', endAt: '2026-11-01T17:00:00.000Z' },
    rule: {}, isWorkingDay: true,
  }
  const selections: Array<{ key: string; value: string }> = []
  requestContainer = document.createElement('div')
  document.body.appendChild(requestContainer)
  requestApp = createApp(AttendanceRequestTimezoneFields, {
    tr: (en: string, zh: string) => locale === 'zh-CN' ? zh : en,
    target,
    loading: false,
    failed: false,
    selected: { inAt: '', outAt: '' },
    resolved: {
      inAt: resolveAttendanceWallTime('2026-11-01T01:30', 'America/New_York'),
      outAt: resolveAttendanceWallTime('2026-11-01T03:00', 'America/New_York'),
    },
    onSelect: (key: 'inAt' | 'outAt', value: string) => { selections.push({ key, value }) },
  })
  requestApp.mount(requestContainer)
  return { root: requestContainer, selections }
}

describe('request repeated-time choices', () => {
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
  ])('labels and emits either New York repeated time in $locale', async ({ locale, placeholder, labels }) => {
    const f = mountRequestFields(locale)
    const select = f.root.querySelector<HTMLSelectElement>('.request-timezone__choice select')!
    const options = Array.from(select.querySelectorAll('option'))
    expect(options[0]?.textContent?.trim()).toBe(placeholder)
    expect(options.slice(1).map(option => option.textContent?.trim())).toEqual(labels)
    const instants = ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']
    expect(options.slice(1).map(option => option.value)).toEqual(instants)
    for (const instant of instants) {
      select.value = instant
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await nextTick()
    }
    expect(f.selections).toEqual(instants.map(value => ({ key: 'inAt', value })))
  })
})
