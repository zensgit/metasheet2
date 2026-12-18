// Browser-verification harness for issue #4355 first-viewport contract.
// Mounts the real AttendanceEmployeeWorkspace plus representative parent
// chrome (the app top bar, the compact overview header) so the 1440x900 /
// 390x844 measurements include the same stacked chrome the employee overview
// actually sits under. Not part of the app build.
//
// The chrome is the application top bar and nothing else: the attendance page
// no longer draws a row of section buttons of its own (总览 / 报表 are entries
// of the bar's 考勤 menu). The bar is drawn at the height measured in the real
// shell for an employee account (2026-12-05, Chromium, after the top-bar
// refresh): 58px on a desktop, and 145px at 390px wide, where the entries
// wrap onto a line of their own under the brand and the account trigger. The
// stylesheet floors the narrow bar at 145px so this harness cannot draw
// less chrome than the page really has. The entries are an employee's: the
// app catalog (应用) is a member of 更多, not an entry of its own.
import { createApp, h, ref } from 'vue'
import '../src/styles/tokens.css'
import AttendanceEmployeeWorkspace from '../src/views/attendance/AttendanceEmployeeWorkspace.vue'
import {
  buildEmployeeWorkspaceProps,
  type OverviewHarnessState,
} from './attendance-employee-overview-first-viewport-fixtures'

const STATES: OverviewHarnessState[] = ['normal', 'late', 'missing', 'pending', 'empty']

function readState(): OverviewHarnessState {
  const raw = new URLSearchParams(window.location.search).get('state') ?? 'missing'
  return (STATES as string[]).includes(raw) ? raw as OverviewHarnessState : 'missing'
}

createApp({
  setup() {
    const state = ref<OverviewHarnessState>(readState())

    function setState(next: OverviewHarnessState) {
      state.value = next
      const url = new URL(window.location.href)
      url.searchParams.set('state', next)
      window.history.replaceState({}, '', url)
    }

    return () => h('div', { class: 'harness-app' }, [
      h('nav', { class: 'app-nav', 'data-harness-nav': '' }, [
        h('span', { class: 'brand-text' }, 'MetaSheet'),
        h('div', { class: 'nav-links' }, [
          h('span', { class: 'nav-link nav-link--current' }, '考勤 ▾'),
          h('span', { class: 'nav-link' }, '多维表'),
          h('span', { class: 'nav-link' }, '审批中心'),
          h('span', { class: 'nav-link' }, '待办中心'),
          h('span', { class: 'nav-link' }, '更多 ▾'),
        ]),
        h('span', { class: 'nav-account' }, '示例用户'),
      ]),
      h('main', { class: 'app-main' }, [
        h('div', { class: 'attendance-shell' }, [
          h('div', { class: 'attendance attendance--overview' }, [
            h('header', { class: 'attendance__header', 'data-attendance-overview-header': '' }, [
              h('div', { class: 'attendance__header-copy' }, [
                h('h2', { class: 'attendance__title' }, 'MetaSheet 考勤'),
                h('p', { class: 'attendance__subtitle' }, '跟踪打卡、汇总和补卡调整。'),
              ]),
              h('div', {
                class: 'attendance__header-aside',
                'data-attendance-overview-header-aside': '',
              }),
            ]),
            h(AttendanceEmployeeWorkspace, buildEmployeeWorkspaceProps(state.value)),
            h('div', { class: 'harness-state-row', 'data-harness-states': '' }, STATES.map((item) =>
              h('button', {
                type: 'button',
                'data-harness-state': item,
                class: state.value === item ? 'harness-state-row__btn harness-state-row__btn--active' : 'harness-state-row__btn',
                onClick: () => setState(item),
              }, item),
            )),
          ]),
        ]),
      ]),
    ])
  },
}).mount('#app')
