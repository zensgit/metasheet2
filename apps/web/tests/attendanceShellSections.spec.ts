/**
 * The attendance sections, as one definition shared by the top bar (which offers them) and the
 * attendance page (which shows them): src/views/attendance/attendanceShellSections.ts.
 *
 * The page used to draw its own row of section buttons, and that row was also the list of tabs a
 * URL was allowed to open. The row is gone and 导入 has no entry of its own any more, so the two
 * lists are separate now. What this file holds to:
 *   - what a URL may open still includes `import` for an administrator;
 *   - what the bar offers never includes it, and is never wider than what a URL may open;
 *   - the entry the bar marks as current is the section the page shows for the same location.
 */
import { describe, expect, it } from 'vitest'
import {
  ATTENDANCE_SHELL_PATH,
  attendanceSectionHref,
  attendanceSectionLabel,
  ensureAttendanceTabAllowed,
  normalizeAttendanceTab,
  resolveAllowedAttendanceTabs,
  resolveAttendanceMenuSections,
  resolveAttendanceTabForLocation,
  resolveCurrentAttendanceSection,
  type AttendanceSectionFeature,
  type AttendanceTab,
} from '../src/views/attendance/attendanceShellSections'

type Flags = { attendanceAdmin: boolean; workflow: boolean }

const FLAG_SETS: Array<[string, Flags]> = [
  ['neither flag', { attendanceAdmin: false, workflow: false }],
  ['attendanceAdmin only', { attendanceAdmin: true, workflow: false }],
  ['workflow only', { attendanceAdmin: false, workflow: true }],
  ['both flags', { attendanceAdmin: true, workflow: true }],
]

function check(flags: Flags) {
  const asked: AttendanceSectionFeature[] = []
  const hasFeature = (feature: AttendanceSectionFeature): boolean => {
    asked.push(feature)
    return flags[feature]
  }
  return { hasFeature, asked }
}

const ALL_TABS: AttendanceTab[] = ['overview', 'reports', 'admin', 'import', 'workflow']
const GROUP_PATH = '/attendance/admin/groups/11111111-2222-4333-8444-555555555555/schedule'

describe('attendance sections: which tab a value names', () => {
  it.each(ALL_TABS)('keeps the known tab %s', (tab) => {
    expect(normalizeAttendanceTab(tab)).toBe(tab)
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an empty string', ''],
    ['an unknown name', 'payroll'],
    ['a different case', 'Admin'],
    ['surrounding space', ' admin'],
    ['a repeated query value', ['admin', 'reports']],
    ['a one-element array', ['admin']],
    ['a number', 3],
    ['an object', { tab: 'admin' }],
  ])('treats %s as the overview', (_label, value) => {
    expect(normalizeAttendanceTab(value)).toBe('overview')
  })
})

describe('attendance sections: what a URL may open and what the bar offers', () => {
  it.each(FLAG_SETS)('with %s', (_label, flags) => {
    const allowed = resolveAllowedAttendanceTabs(check(flags).hasFeature)
    const offered = resolveAttendanceMenuSections(check(flags).hasFeature)

    // Written from the flags, not from the module.
    expect(allowed).toEqual([
      'overview',
      'reports',
      ...(flags.attendanceAdmin ? ['admin', 'import'] : []),
      ...(flags.workflow ? ['workflow'] : []),
    ])
    expect(offered).toEqual([
      'overview',
      'reports',
      ...(flags.attendanceAdmin ? ['admin'] : []),
      ...(flags.workflow ? ['workflow'] : []),
    ])
  })

  it.each(FLAG_SETS)('never offers a section a URL may not open, and never offers import (%s)', (_label, flags) => {
    const allowed = resolveAllowedAttendanceTabs(check(flags).hasFeature)
    const offered: string[] = resolveAttendanceMenuSections(check(flags).hasFeature)

    for (const section of offered) expect(allowed, section).toContain(section)
    expect(offered).not.toContain('import')
    // ...and the only allowed tab without an entry is import.
    expect(allowed.filter((tab) => !offered.includes(tab))).toEqual(flags.attendanceAdmin ? ['import'] : [])
  })

  it('opens import for an administrator and for nobody else: it follows attendanceAdmin, not workflow', () => {
    expect(ensureAttendanceTabAllowed('import', check({ attendanceAdmin: true, workflow: false }).hasFeature)).toBe('import')
    expect(ensureAttendanceTabAllowed('import', check({ attendanceAdmin: false, workflow: true }).hasFeature)).toBe('overview')
    expect(ensureAttendanceTabAllowed('import', check({ attendanceAdmin: false, workflow: false }).hasFeature)).toBe('overview')
  })

  it.each(FLAG_SETS)('falls back to the overview for exactly the tabs the flags do not open (%s)', (_label, flags) => {
    const expected: Record<AttendanceTab, AttendanceTab> = {
      overview: 'overview',
      reports: 'reports',
      admin: flags.attendanceAdmin ? 'admin' : 'overview',
      import: flags.attendanceAdmin ? 'import' : 'overview',
      workflow: flags.workflow ? 'workflow' : 'overview',
    }
    for (const tab of ALL_TABS) {
      expect(ensureAttendanceTabAllowed(tab, check(flags).hasFeature), tab).toBe(expected[tab])
    }
  })

  it('asks only about the two attendance flags', () => {
    const probe = check({ attendanceAdmin: true, workflow: true })
    resolveAllowedAttendanceTabs(probe.hasFeature)
    expect(new Set(probe.asked)).toEqual(new Set(['attendanceAdmin', 'workflow']))
  })
})

describe('attendance sections: labels and links', () => {
  it('names every tab in both languages', () => {
    expect(ALL_TABS.map((tab) => attendanceSectionLabel(tab, true))).toEqual(['总览', '报表', '管理中心', '导入', '流程设计'])
    expect(ALL_TABS.map((tab) => attendanceSectionLabel(tab, false)))
      .toEqual(['Overview', 'Reports', 'Admin Center', 'Import', 'Workflow Designer'])
  })

  it('links every section to /attendance with its tab named, the overview included', () => {
    expect(ATTENDANCE_SHELL_PATH).toBe('/attendance')
    expect(ALL_TABS.map((tab) => attendanceSectionHref(tab))).toEqual([
      '/attendance?tab=overview',
      '/attendance?tab=reports',
      '/attendance?tab=admin',
      '/attendance?tab=import',
      '/attendance?tab=workflow',
    ])
  })
})

describe('attendance sections: the tab the page shows for a location', () => {
  const everything = { attendanceAdmin: true, workflow: true }

  it.each([
    ['no query at all', { path: '/attendance' }, 'overview'],
    ['a null query', { path: '/attendance', query: null }, 'overview'],
    ['an empty query', { path: '/attendance', query: {} }, 'overview'],
    ['tab=overview', { path: '/attendance', query: { tab: 'overview' } }, 'overview'],
    ['tab=reports', { path: '/attendance', query: { tab: 'reports' } }, 'reports'],
    ['tab=admin', { path: '/attendance', query: { tab: 'admin' } }, 'admin'],
    ['tab=import', { path: '/attendance', query: { tab: 'import' } }, 'import'],
    ['tab=workflow', { path: '/attendance', query: { tab: 'workflow' } }, 'workflow'],
    ['an unknown tab', { path: '/attendance', query: { tab: 'payroll' } }, 'overview'],
    ['a group page', { path: GROUP_PATH, query: {} }, 'admin'],
    ['a group page whose query names another tab', { path: GROUP_PATH, query: { tab: 'reports' } }, 'admin'],
  ] as const)('%s', (_label, location, expected) => {
    expect(resolveAttendanceTabForLocation(location, check(everything).hasFeature)).toBe(expected)
  })

  it('falls back to the overview where the account may not open the tab', () => {
    const nothing = { attendanceAdmin: false, workflow: false }
    for (const tab of ['admin', 'import', 'workflow']) {
      expect(resolveAttendanceTabForLocation({ path: '/attendance', query: { tab } }, check(nothing).hasFeature), tab).toBe('overview')
    }
    expect(resolveAttendanceTabForLocation({ path: GROUP_PATH, query: {} }, check(nothing).hasFeature)).toBe('overview')
  })
})

describe('attendance sections: the entry the bar marks as current', () => {
  const everything = { attendanceAdmin: true, workflow: true }

  it.each([
    ['/attendance with no tab', { path: '/attendance', query: {} }, 'overview'],
    ['/attendance without a query object', { path: '/attendance' }, 'overview'],
    ['tab=reports', { path: '/attendance', query: { tab: 'reports' } }, 'reports'],
    ['tab=admin', { path: '/attendance', query: { tab: 'admin' } }, 'admin'],
    ['tab=workflow', { path: '/attendance', query: { tab: 'workflow' } }, 'workflow'],
    // No entry of their own: both are the admin center.
    ['tab=import', { path: '/attendance', query: { tab: 'import' } }, 'admin'],
    ['a group page', { path: GROUP_PATH, query: {} }, 'admin'],
    // The router matches the route this way too, and keeps the path as typed.
    ['a trailing slash', { path: '/attendance/', query: { tab: 'reports' } }, 'reports'],
    ['a different case', { path: '/Attendance', query: { tab: 'reports' } }, 'reports'],
  ] as const)('%s', (_label, location, expected) => {
    expect(resolveCurrentAttendanceSection(location, check(everything).hasFeature)).toBe(expected)
  })

  it.each([
    ['another page', '/apps'],
    ['the home page', '/'],
    ['a path that only starts the same', '/attendance-rules'],
    ['a path that only starts the same, no separator', '/attendancex'],
    ['a help page about attendance', '/help/attendance/dingtalk-microapp'],
    ['another page under /attendance', '/attendance/records'],
    ['an empty path', ''],
    ['no path', undefined],
    ['a path that is not a string', 7],
  ])('marks nothing on %s', (_label, path) => {
    expect(resolveCurrentAttendanceSection({ path, query: { tab: 'reports' } }, check(everything).hasFeature)).toBeNull()
  })

  it('never marks an entry the bar does not offer', () => {
    for (const [, flags] of FLAG_SETS) {
      const offered: string[] = resolveAttendanceMenuSections(check(flags).hasFeature)
      for (const tab of [...ALL_TABS, 'payroll']) {
        for (const path of ['/attendance', GROUP_PATH]) {
          const current = resolveCurrentAttendanceSection({ path, query: { tab } }, check(flags).hasFeature)
          expect(current, `${path} tab=${tab}`).not.toBeNull()
          expect(offered, `${path} tab=${tab} -> ${current}`).toContain(current)
        }
      }
    }
  })

  it('marks the section the page shows: the two answers agree for every location, import aside', () => {
    for (const [, flags] of FLAG_SETS) {
      for (const tab of [...ALL_TABS, 'payroll', undefined]) {
        for (const path of ['/attendance', GROUP_PATH]) {
          const location = { path, query: { tab } }
          const shown = resolveAttendanceTabForLocation(location, check(flags).hasFeature)
          const marked = resolveCurrentAttendanceSection(location, check(flags).hasFeature)
          expect(marked, `${path} tab=${String(tab)}`).toBe(shown === 'import' ? 'admin' : shown)
        }
      }
    }
  })
})
