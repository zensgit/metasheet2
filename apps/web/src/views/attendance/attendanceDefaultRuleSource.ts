import { isAttendanceInternalTimezone } from './attendanceTimezones'

type Translate = (en: string, zh: string) => string

/**
 * Where the default-rule timezone the server returned comes from.
 *
 * GET /api/attendance/rules/default never says "unset". When the organization has no saved
 * default rule it answers with the platform default organization's rule, or with the built-in
 * rule (timezone UTC, no id). The source is read from the response itself so an unset
 * organization cannot look configured:
 * - no `id`: no saved rule was read. Either nothing is saved, or the attendance tables are not
 *   upgraded yet; the server answers both with the built-in rule;
 * - an `id` from another organization: the platform default organization's rule is borrowed;
 * - an `id` from this organization: a saved default rule;
 * - an `id` while this page does not know its organization: unconfirmed. The server resolves the
 *   organization from the session, so a borrowed row cannot be told apart here.
 */
export type AttendanceDefaultRuleSource = 'stored' | 'borrowed' | 'builtin' | 'unconfirmed'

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
  const requested = (requestedOrgId ?? '').trim()
  if (!requested) return { source: 'unconfirmed', timezone }
  const ruleOrgId = typeof value.orgId === 'string' ? value.orgId.trim() : ''
  if (ruleOrgId && ruleOrgId !== requested) return { source: 'borrowed', timezone }
  return { source: 'stored', timezone }
}

export function isAttendanceDefaultRulePlaceholderTimezone(value?: string | null): boolean {
  return !value?.trim() || isAttendanceInternalTimezone(value)
}

export function resolveAttendanceDefaultRuleTimezonePrefill(
  state: AttendanceDefaultRuleState,
  browserTimezone?: string | null,
): string {
  if (state.source === 'unconfirmed' && isAttendanceDefaultRulePlaceholderTimezone(state.timezone)) return ''
  if ((state.source !== 'builtin' && state.source !== 'borrowed')
    || !isAttendanceDefaultRulePlaceholderTimezone(state.timezone)) {
    return state.timezone
  }
  const candidate = browserTimezone?.trim() ?? ''
  if (isAttendanceDefaultRulePlaceholderTimezone(candidate)) return ''
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format()
    return candidate
  } catch {
    return ''
  }
}

/**
 * The line under the default-rule timezone field. It describes what the server holds, not the
 * value currently picked in the form, so editing the field never makes an unsaved zone look saved.
 * A borrowed or built-in rule only prefills the form. An unconfirmed UTC-like zone stays empty
 * because it may be this organization's own saved value. The line never says attendance "uses" it.
 */
export function attendanceDefaultRuleTimezoneStatus(
  state: AttendanceDefaultRuleState | null,
  loadFailed: boolean,
  formatZone: (timezone: string) => string,
  tr: Translate,
  prefilledTimezone?: string,
): string {
  if (!state) {
    return loadFailed
      ? tr('The saved rule could not be read. The timezone below is not the saved value.', '未能读取已保存的规则，下方时区不是已保存的值。')
      : tr('The saved rule has not been read yet.', '尚未读取已保存的规则。')
  }
  if (state.source === 'unconfirmed' && isAttendanceDefaultRulePlaceholderTimezone(state.timezone)) {
    return tr(
      "This organization's default-rule timezone cannot be confirmed. Choose the timezone of its location and save.",
      '本组织的默认规则时区无法确认。请选择组织所在地的时区后保存。',
    )
  }
  if ((state.source === 'builtin' || state.source === 'borrowed')
    && isAttendanceDefaultRulePlaceholderTimezone(state.timezone)) {
    const prefilled = prefilledTimezone?.trim() ?? ''
    if (!prefilled) {
      return tr(
        'This organization has no saved default rule yet. Choose the timezone of its location and save.',
        '本组织还没有保存默认规则。请选择组织所在地的时区后保存。',
      )
    }
    const label = formatZone(prefilled)
    return tr(
      `This organization has no saved default rule yet. The timezone is prefilled from your computer's location (${label}); check it and save.`,
      `本组织还没有保存默认规则。时区已按你电脑所在地预填为 ${label}，请确认后保存。`,
    )
  }
  const zone = state.timezone ? formatZone(state.timezone) : '--'
  if (state.source === 'stored') return `${tr('Saved', '已保存')}: ${zone}`
  if (state.source === 'unconfirmed') {
    return tr(
      `Rule read: ${zone}. This page cannot confirm that it is this organization's own saved rule.`,
      `已读取规则：${zone}。本页无法确认它是本组织自己保存的规则。`,
    )
  }
  if (state.source === 'borrowed') {
    return tr(
      `This organization has no saved default rule. The form below is prefilled from the platform default organization's rule (${zone}). New punches need this organization's own default rule: choose a timezone and save.`,
      `本组织未保存默认规则，下方表单按平台默认组织的规则预填（${zone}）。新打卡需要本组织自己的默认规则，请选择时区并保存。`,
    )
  }
  return tr(
    `No saved default rule was read for this organization: none is saved, or the database upgrade is not finished. The form below is prefilled with the built-in timezone (${zone}). New punches need this organization's own default rule: choose a timezone and save.`,
    `未读取到本组织已保存的默认规则（尚未保存，或数据库升级未完成），下方表单按系统内置时区预填（${zone}）。新打卡需要本组织自己的默认规则，请选择时区并保存。`,
  )
}
