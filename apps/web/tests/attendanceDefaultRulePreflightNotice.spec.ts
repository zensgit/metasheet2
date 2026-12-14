import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, type App } from 'vue'
import Notice from '../src/views/attendance/AttendanceDefaultRulePreflightNotice.vue'
import type { AttendanceDefaultRulePreflightCounts } from '../src/views/attendance/useAttendanceDefaultRulePreflight'

const zh = (_en: string, zhText: string) => zhText
const en = (enText: string) => enText

function counts(partial: Partial<AttendanceDefaultRulePreflightCounts> = {}): AttendanceDefaultRulePreflightCounts {
  return {
    evaluatedUsers: 8,
    conflictingUsers: 6,
    startedContext: 3,
    tripContext: 2,
    invalidTargetContext: 1,
    ...partial,
  }
}

let app: App<Element> | null = null
let container: HTMLDivElement | null = null

function mount(value: AttendanceDefaultRulePreflightCounts | null, tr: (en: string, zhText: string) => string) {
  const recheck = vi.fn()
  const dismiss = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(Notice, {
    tr,
    counts: value,
    onRecheck: recheck,
    onDismiss: dismiss,
  })
  app.mount(container)
  return { recheck, dismiss }
}

function text(selector: string): string | null {
  return container!.querySelector(selector)?.textContent?.trim() ?? null
}

afterEach(() => {
  app?.unmount()
  container?.remove()
  app = null
  container = null
})

describe('AttendanceDefaultRulePreflightNotice', () => {
  it('renders the fixed Chinese copy, every positive detail line, and the checked total', () => {
    mount(counts(), zh)
    const alert = container!.querySelector('[data-default-rule-preflight]')
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(text('[data-default-rule-preflight-title]')).toBe('暂不能保存：6 名员工受影响')
    expect(text('[data-default-rule-preflight-body]')).toBe('这些员工的班次已经开始（按当前规则或修改后的规则计算），保存会改变进行中的班次，系统会拒绝保存。打卡与否不影响判断。请在这些班次结束后再保存，例如没有排班的夜间或周末。')
    expect(text('[data-default-rule-preflight-extra]')).toBe('另有员工的出差安排或时区配置与这项修改冲突，需单独处理。')
    expect(text('[data-default-rule-preflight-started]')).toBe('班次进行中：3 人')
    expect(text('[data-default-rule-preflight-trip]')).toBe('出差安排冲突：2 人')
    expect(text('[data-default-rule-preflight-invalid]')).toBe('时区配置冲突：1 人')
    expect(text('[data-default-rule-preflight-evaluated]')).toBe('共检查 8 名员工')
    expect(container!.textContent).not.toContain('server')
  })

  it('renders the fixed English copy', () => {
    mount(counts(), en)
    expect(text('[data-default-rule-preflight-title]')).toBe('Cannot save now: 6 employees affected')
    expect(text('[data-default-rule-preflight-body]')).toBe('Their shifts have already started (under the current or the edited rule). Saving would change shifts in progress, so the server refuses it. Punches do not matter. Save again after those shifts end, for example at night or at the weekend when nobody is scheduled.')
    expect(text('[data-default-rule-preflight-extra]')).toBe('Some employees\' business trips or timezone settings also conflict with this change and need separate attention.')
    expect(text('[data-default-rule-preflight-started]')).toBe('Shift in progress: 3')
    expect(text('[data-default-rule-preflight-trip]')).toBe('Business-trip conflict: 2')
    expect(text('[data-default-rule-preflight-invalid]')).toBe('Timezone configuration conflict: 1')
    expect(text('[data-default-rule-preflight-evaluated]')).toBe('8 employees checked')
  })

  it('omits detail lines whose count is zero and renders nothing without counts', () => {
    mount(counts({
      conflictingUsers: 2,
      startedContext: 2,
      tripContext: 0,
      invalidTargetContext: 0,
      evaluatedUsers: 0,
    }), zh)
    expect(text('[data-default-rule-preflight-started]')).toBe('班次进行中：2 人')
    expect(container!.querySelector('[data-default-rule-preflight-trip]')).toBeNull()
    expect(container!.querySelector('[data-default-rule-preflight-invalid]')).toBeNull()
    expect(container!.querySelector('[data-default-rule-preflight-evaluated]')).toBeNull()
    expect(container!.querySelector('[data-default-rule-preflight-extra]')).toBeNull()
    app?.unmount()
    container?.remove()
    mount(null, zh)
    expect(container!.querySelector('[role="alert"]')).toBeNull()
  })

  it('uses the trip and configuration body when no shift has started', () => {
    mount(counts({
      evaluatedUsers: 4,
      conflictingUsers: 2,
      startedContext: 0,
      tripContext: 1,
      invalidTargetContext: 1,
    }), zh)
    expect(text('[data-default-rule-preflight-title]')).toBe('暂不能保存：2 名员工受影响')
    expect(text('[data-default-rule-preflight-body]')).toBe('这项修改会与已批准的出差安排或员工时区配置冲突，系统会拒绝保存。请调整规则（例如上下班时间），或先处理相关的出差安排或时区配置，也可以在相关出差结束后再保存。')
    expect(text('[data-default-rule-preflight-body]')).not.toContain('等待不能解决')
    expect(text('[data-default-rule-preflight-body]')).not.toContain('班次已经开始')
    expect(container!.querySelector('[data-default-rule-preflight-started]')).toBeNull()
    expect(container!.querySelector('[data-default-rule-preflight-extra]')).toBeNull()
    expect(text('[data-default-rule-preflight-trip]')).toBe('出差安排冲突：1 人')
    expect(text('[data-default-rule-preflight-invalid]')).toBe('时区配置冲突：1 人')
  })

  it('keeps the started body and adds one line when trips or settings also conflict', () => {
    mount(counts({
      evaluatedUsers: 8,
      conflictingUsers: 6,
      startedContext: 3,
      tripContext: 2,
      invalidTargetContext: 1,
    }), zh)
    expect(text('[data-default-rule-preflight-body]')).toBe('这些员工的班次已经开始（按当前规则或修改后的规则计算），保存会改变进行中的班次，系统会拒绝保存。打卡与否不影响判断。请在这些班次结束后再保存，例如没有排班的夜间或周末。')
    expect(text('[data-default-rule-preflight-body]')).not.toContain('等待不能解决')
    expect(text('[data-default-rule-preflight-extra]')).toBe('另有员工的出差安排或时区配置与这项修改冲突，需单独处理。')
  })

  it('emits recheck and dismiss from the buttons', async () => {
    const { recheck, dismiss } = mount(counts(), zh)
    expect(text('[data-default-rule-preflight-recheck]')).toBe('重新检查')
    expect(text('[data-default-rule-preflight-dismiss]')).toBe('关闭')
    container!.querySelector<HTMLButtonElement>('[data-default-rule-preflight-recheck]')!.click()
    container!.querySelector<HTMLButtonElement>('[data-default-rule-preflight-dismiss]')!.click()
    expect(recheck).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})
