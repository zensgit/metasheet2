type Translate = (en: string, zh: string) => string

/**
 * Where the default-rule timezone the server returned comes from.
 *
 * GET /api/attendance/rules/default never says "unset". When the organization has no saved
 * default rule it answers with the platform default organization's rule, or with the built-in
 * rule (timezone UTC, no id). The form used to show either one as "Current: UTC", so an
 * unset organization looked configured. The source is read from the response itself:
 * - no `id`: nothing is saved, the built-in rule is in effect (also what a missing table returns);
 * - an `id` from another organization: the platform default organization's rule is borrowed;
 * - an `id` from this organization: a saved default rule.
 */
export type AttendanceDefaultRuleSource = 'stored' | 'borrowed' | 'builtin'

export interface AttendanceDefaultRuleState {
  source: AttendanceDefaultRuleSource
  timezone: string
}

export function classifyAttendanceDefaultRule(
  rule: unknown,
  requestedOrgId: string | undefined,
): AttendanceDefaultRuleState | null {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null
  const value = rule as { id?: unknown; orgId?: unknown; timezone?: unknown }
  const timezone = typeof value.timezone === 'string' ? value.timezone.trim() : ''
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  if (!id) return { source: 'builtin', timezone }
  const ruleOrgId = typeof value.orgId === 'string' ? value.orgId.trim() : ''
  const requested = (requestedOrgId ?? '').trim()
  if (ruleOrgId && requested && ruleOrgId !== requested) return { source: 'borrowed', timezone }
  return { source: 'stored', timezone }
}

/**
 * The line under the default-rule timezone field. It describes what the server holds, not the
 * value currently picked in the form, so editing the field never makes an unsaved zone look saved.
 */
export function attendanceDefaultRuleTimezoneStatus(
  state: AttendanceDefaultRuleState | null,
  loadFailed: boolean,
  formatZone: (timezone: string) => string,
  tr: Translate,
): string {
  if (!state) {
    return loadFailed
      ? tr('The saved rule could not be read. The timezone below is not the saved value.', '未能读取已保存的规则，下方时区不是已保存的值。')
      : tr('The saved rule has not been read yet.', '尚未读取已保存的规则。')
  }
  const zone = state.timezone ? formatZone(state.timezone) : '--'
  if (state.source === 'stored') return `${tr('Saved', '已保存')}: ${zone}`
  if (state.source === 'borrowed') {
    return tr(
      `This organization has no saved default rule. Attendance currently uses the platform default organization's rule: ${zone}. Choose a timezone and save to set this organization's own.`,
      `本组织未保存默认规则，考勤当前沿用平台默认组织的规则：${zone}。请选择时区并保存，为本组织单独设置。`,
    )
  }
  return tr(
    `No saved default rule was found for this organization. Attendance currently falls back to the built-in timezone: ${zone}. Choose a timezone and save.`,
    `未找到本组织已保存的默认规则，考勤当前按系统内置时区兜底：${zone}。请选择时区并保存。`,
  )
}
