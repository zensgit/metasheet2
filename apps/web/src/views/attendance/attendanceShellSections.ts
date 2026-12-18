// The sections of the attendance page, defined once for the two places that need them:
//   - the top bar (App.vue), which OFFERS them — as the 考勤 menu on the platform shell and as
//     direct links on the attendance-focused shell;
//   - the attendance page (AttendanceExperienceView.vue), which SHOWS them.
// The page used to carry its own row of tab buttons under the top bar. That row is gone; the
// sections are reached from the bar, and a section is still named by `/attendance?tab=<id>`.
//
// Two different sets, on purpose:
//   - what a URL may OPEN (`resolveAllowedAttendanceTabs`). `import` is in it: `?tab=import` is the
//     admin center opened on its import section, and existing links and bookmarks keep working.
//   - what the bar OFFERS (`resolveAttendanceMenuSections`). `import` is not in it: it is reached
//     from inside the admin center, so it no longer has an entry of its own.
// Deriving the offered set from the allowed one means the bar can never offer a section the page
// would refuse, and dropping an entry from the bar can never make its URL stop working.
//
// Plain data and pure functions only (no component, no store): the shell imports this module
// eagerly, and the attendance page is a separate lazy chunk.
import { isAttendanceGroupContextPath } from '../../router/attendanceGroupContextRoute'

export type AttendanceTab = 'overview' | 'reports' | 'admin' | 'import' | 'workflow'

/** A section the top bar offers. `import` is deliberately not one of them. */
export type AttendanceMenuSectionId = Exclude<AttendanceTab, 'import'>

/** The feature flags that gate attendance sections. `overview` and `reports` are never gated. */
export type AttendanceSectionFeature = 'attendanceAdmin' | 'workflow'
export type AttendanceSectionFeatureCheck = (feature: AttendanceSectionFeature) => boolean

export const ATTENDANCE_SHELL_PATH = '/attendance'

interface AttendanceTabDefinition {
  id: AttendanceTab
  /** The flag that must be on for a URL to open this tab; null when it is always available. */
  feature: AttendanceSectionFeature | null
  /** False for a tab that a URL may open but the top bar does not offer. */
  offeredInTopBar: boolean
  labelEn: string
  labelZh: string
}

// In the order the top bar shows them.
const ATTENDANCE_TABS: readonly AttendanceTabDefinition[] = Object.freeze([
  { id: 'overview', feature: null, offeredInTopBar: true, labelEn: 'Overview', labelZh: '总览' },
  { id: 'reports', feature: null, offeredInTopBar: true, labelEn: 'Reports', labelZh: '报表' },
  { id: 'admin', feature: 'attendanceAdmin', offeredInTopBar: true, labelEn: 'Admin Center', labelZh: '管理中心' },
  { id: 'import', feature: 'attendanceAdmin', offeredInTopBar: false, labelEn: 'Import', labelZh: '导入' },
  { id: 'workflow', feature: 'workflow', offeredInTopBar: true, labelEn: 'Workflow Designer', labelZh: '流程设计' },
])

/** Any value that is not exactly a known tab id is the overview — including a repeated `tab`. */
export function normalizeAttendanceTab(value: unknown): AttendanceTab {
  if (value === 'admin' || value === 'workflow' || value === 'overview' || value === 'reports' || value === 'import') return value
  return 'overview'
}

/** Every tab a URL may open for this account, `import` included. */
export function resolveAllowedAttendanceTabs(hasFeature: AttendanceSectionFeatureCheck): AttendanceTab[] {
  return ATTENDANCE_TABS
    .filter((tab) => tab.feature === null || hasFeature(tab.feature))
    .map((tab) => tab.id)
}

/** The tab itself when this account may open it, otherwise the overview. */
export function ensureAttendanceTabAllowed(
  tab: AttendanceTab,
  hasFeature: AttendanceSectionFeatureCheck,
): AttendanceTab {
  return resolveAllowedAttendanceTabs(hasFeature).includes(tab) ? tab : 'overview'
}

/** The sections the top bar offers this account: the allowed tabs that have an entry of their own. */
export function resolveAttendanceMenuSections(hasFeature: AttendanceSectionFeatureCheck): AttendanceMenuSectionId[] {
  const allowed = resolveAllowedAttendanceTabs(hasFeature)
  return ATTENDANCE_TABS
    .filter((tab) => tab.offeredInTopBar && allowed.includes(tab.id))
    .map((tab) => tab.id as AttendanceMenuSectionId)
}

export function attendanceSectionLabel(tab: AttendanceTab, isZh: boolean): string {
  const definition = ATTENDANCE_TABS.find((candidate) => candidate.id === tab)
  if (!definition) return ''
  return isZh ? definition.labelZh : definition.labelEn
}

/** The canonical link to a section. It names the tab explicitly, the overview included. */
export function attendanceSectionHref(tab: AttendanceTab): string {
  return `${ATTENDANCE_SHELL_PATH}?tab=${tab}`
}

/**
 * The tab the attendance page shows for a location, exactly as the page itself decides it:
 * a group-context path is the admin center, anything else is the `tab` query (the overview when
 * absent or unknown), and a tab this account may not open falls back to the overview.
 */
export function resolveAttendanceTabForLocation(
  location: { path?: unknown; query?: Record<string, unknown> | null },
  hasFeature: AttendanceSectionFeatureCheck,
): AttendanceTab {
  if (isAttendanceGroupContextPath(location.path)) return ensureAttendanceTabAllowed('admin', hasFeature)
  return ensureAttendanceTabAllowed(normalizeAttendanceTab(location.query?.tab), hasFeature)
}

function isAttendanceShellPath(path: unknown): boolean {
  if (typeof path !== 'string') return false
  if (isAttendanceGroupContextPath(path)) return true
  // The router matches this route without regard to case or a trailing slash, and keeps the path
  // as it was typed.
  return path.replace(/\/+$/, '').toLowerCase() === ATTENDANCE_SHELL_PATH
}

/**
 * The top-bar section that is current for a location, or null when the location is not the
 * attendance page at all. `?tab=import` and the group-context pages have no entry of their own:
 * both are the admin center, so 管理中心 is the current one there.
 */
export function resolveCurrentAttendanceSection(
  location: { path?: unknown; query?: Record<string, unknown> | null },
  hasFeature: AttendanceSectionFeatureCheck,
): AttendanceMenuSectionId | null {
  if (!isAttendanceShellPath(location.path)) return null
  const tab = resolveAttendanceTabForLocation(location, hasFeature)
  return tab === 'import' ? 'admin' : tab
}
