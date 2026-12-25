/**
 * AOI-18 (attendance org isolation) — values that come from an attendance mirror in automation runs and in the messages
 * they send.
 *
 * WHAT A RUN MAY HAND ON. A rule's row records the verified organization of the session that last saved its actions
 * (`mirror_saved_org_id`, counted only while `mirror_saved_at` equals `updated_at`). Under ATTENDANCE_SESSION_ORG_ENFORCE_V1
 * a run about a record hands its conditions, templates and actions the values of the record's current fields that this
 * organization may read. A rule without a recorded organization reads no mirror. A rule whose trigger or condition names
 * a field it may not read does not run at all: such a check would judge a value the run is not given. The run stores its
 * event as it came.
 *
 * WHAT A CALLER READS of a run or of a sent message is judged for the caller's own session organization, never for the
 * rule's (`resolveAttendanceMirrorCallerView` in routes/univer-meta.ts): the stored event keeps the values the caller may
 * read, and texts a run produced from the record (errors, step results, messages) are shown only to a caller from whom
 * nothing of the sheet is withheld.
 *
 * Every caller reads the switch first; with it off nothing here is called. A failed read is never answered with "nothing
 * withheld": it propagates, and each caller says what a run or a view does then. No log line in this file.
 */
import {
  isAttendanceMirrorReadable,
  loadAttendanceMirrorVerdicts,
  type AttendanceMirrorQueryFn,
} from './attendance-mirror-access'
import type { AutomationRule } from './automation-executor'
import { isPlainObject } from './field-codecs'
import { loadFieldsForSheet } from './loaders'

/** The reason on each step of a run that was stopped because a trigger or condition names a withheld field. */
export const CONDITION_FIELD_UNAVAILABLE_REASON = 'condition_field_unavailable'

/** Why a rule may not read a field, the two causes the check cannot tell apart: a mirror, or a sheet that reads more other
 *  sheets than one source walk loads (ATTENDANCE_MIRROR_WALK_SHEET_CAP in routes/univer-meta.ts). Saving helps the first. */
const UNREADABLE_FIELD =
  'trigger or condition of this rule names a field the rule may not read: either its values come from an attendance mirror and the rule is not recorded as saved by an organization that may read them, or its sheet reads too many other sheets for all of them to be checked.'

/** The refusal of a retry or resume of such a rule. */
export const CONDITION_FIELD_UNAVAILABLE_MESSAGE =
  `A ${UNREADABLE_FIELD} This request ran nothing. In the first case an administrator of such an organization can save the rule again (twice if another organization changed it last), then try again.`

/** The error of a run stopped after its approval. The steps before it have run, the result may be on the record, and a run
 *  that started an approval is not retried as a whole. */
export const CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE =
  `The approval is complete, but the steps after it did not run: a ${UNREADABLE_FIELD} This run cannot be retried.`

/** The error of a run an event started and whose fields could not be checked: it is stopped before its first action. */
export const FIELD_SCOPE_UNAVAILABLE_MESSAGE =
  'FIELD_SCOPE_UNAVAILABLE: the fields this rule may send could not be checked. Nothing was sent or written.'

/** The current fields of a rule's sheet, split by whether the organization recorded on the rule may read their values. */
export type RuleMirrorScope = { allowed: ReadonlySet<string>; withheld: ReadonlySet<string> }

/** What a run is handed: the event its context is built from, or the reason it stops before its first action. */
export type ScopedRun = { contextEvent: unknown; stop?: 'skipped' | 'failed' }

/** The field types that read other fields; a sheet that is no mirror and has none of them holds no value from a mirror. */
const COMPUTED_FIELD_TYPES: ReadonlySet<string> = new Set(['lookup', 'rollup', 'formula'])

/** The recorded organization, for the version of the rule this run holds. An organization recorded on another version,
 *  or before the row's last change, does not count. */
const RECORDED_ORG_SQL = `SELECT mirror_saved_org_id FROM automation_rules
  WHERE id = $1 AND mirror_saved_at = updated_at
    AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $2::timestamptz)`

/** Is this event about a record? A schedule tick, an inbound request or an approval has none, and no record values. */
export function isRecordEvent(event: unknown): event is Record<string, unknown> & { recordId: string } {
  return isPlainObject(event) && typeof event.recordId === 'string' && event.recordId.length > 0
}

/**
 * The fields of the rule's sheet the organization recorded on the rule may read. Statements: the sheet's field list, and
 * the registry read when the sheet's id has a mirror's shape. A sheet that is no mirror and has no lookup, rollup or
 * formula field ends there. Otherwise the recorded organization, then the walk of the sheet's sources
 * (`resolveAttendanceMirrorWithheldFieldIds`). On a mirror the organization may not read, every field is withheld.
 */
export async function resolveRuleMirrorScope(
  query: AttendanceMirrorQueryFn,
  rule: Pick<AutomationRule, 'id' | 'sheetId' | 'updatedAt'>,
): Promise<RuleMirrorScope> {
  const own = (await loadAttendanceMirrorVerdicts(query, [rule.sheetId])).get(rule.sheetId)
  const fields = await loadFieldsForSheet(query, rule.sheetId)
  const ids = fields.map((field) => field.id)
  if (!own && !fields.some((field) => COMPUTED_FIELD_TYPES.has(field.type))) return { allowed: new Set(ids), withheld: new Set() }
  const rows = (await query(RECORDED_ORG_SQL, [rule.id, rule.updatedAt ?? null])).rows as Array<{ mirror_saved_org_id?: unknown }>
  const recorded = rows[0]?.mirror_saved_org_id
  const orgId = typeof recorded === 'string' && recorded.length > 0 ? recorded : undefined
  if (!isAttendanceMirrorReadable(own, orgId)) return { allowed: new Set(), withheld: new Set(ids) }
  // Loaded on first use, as in webhook-delivery-authority.ts: the source walk lives in the multitable route module.
  const { resolveAttendanceMirrorWithheldFieldIds } = await import('../routes/univer-meta')
  const withheld = await resolveAttendanceMirrorWithheldFieldIds(query, rule.sheetId, fields, orgId)
  return { allowed: new Set(ids.filter((id) => !withheld.has(id))), withheld }
}

/** Pure. The allowed fields of a record's values, as a new object. Anything that is not a value map has none. */
export function scopeRecordData(data: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (!isPlainObject(data)) return {}
  return Object.fromEntries(Object.entries(data).filter(([fieldId]) => allowed.has(fieldId)))
}

/**
 * Pure. A record event with only the allowed fields under `data` and `changes`, the two keys that hold a record's values
 * (the census in the AOI-18 unit suite lists every event and its keys). Every other key stays, and the event handed in is
 * not changed. An event that is not about a record comes back as it is.
 */
export function scopeRuleEvent(event: unknown, allowed: ReadonlySet<string>): unknown {
  if (!isRecordEvent(event)) return event
  const scoped: Record<string, unknown> = { ...event }
  for (const key of ['data', 'changes']) {
    if (scoped[key] !== undefined && scoped[key] !== null) scoped[key] = scopeRecordData(scoped[key], allowed)
  }
  return scoped
}

/**
 * Pure. Does the rule's trigger, one of its conditions (at any depth) or a branch condition of a `condition_branch`
 * action name a withheld field? Templates and action targets do not count: they are given the filtered values.
 */
export function ruleNamesWithheldField(
  rule: Pick<AutomationRule, 'trigger' | 'conditions' | 'actions'>,
  withheld: ReadonlySet<string>,
): boolean {
  if (withheld.size === 0) return false
  const named = (fieldId: unknown): boolean => typeof fieldId === 'string' && withheld.has(fieldId.trim())
  const inCondition = (node: unknown): boolean => {
    if (!isPlainObject(node)) return false
    return named(node.fieldId) || (Array.isArray(node.conditions) && node.conditions.some(inCondition))
  }
  const trigger: unknown = rule.trigger?.config
  if (isPlainObject(trigger) && (named(trigger.fieldId) || named(trigger.dateFieldId))) return true
  if (inCondition(rule.conditions)) return true
  return (rule.actions ?? []).some((action) => {
    const config: unknown = action?.type === 'condition_branch' ? action.config : null
    if (!isPlainObject(config) || !Array.isArray(config.branches)) return false
    return config.branches.some((branch: unknown) => isPlainObject(branch) && inCondition(branch.conditions))
  })
}

// ── What a caller reads of a run or of a sent message, when something of the record is withheld from the caller ──────

/** The step reasons that name no value: they say why a step did not run. */
const SHOWN_STEP_REASONS: ReadonlySet<string> = new Set([CONDITION_FIELD_UNAVAILABLE_REASON, 'target_record_missing'])

/** The fixed texts of this check hold no value either. */
const SHOWN_ERRORS: ReadonlySet<unknown> = new Set([
  CONDITION_FIELD_UNAVAILABLE_MESSAGE,
  CONDITION_FIELD_UNAVAILABLE_AFTER_APPROVAL_MESSAGE,
  FIELD_SCOPE_UNAVAILABLE_MESSAGE,
])

/**
 * Pure. A view of a run without the texts the run produced: how it and each step ended stays, the errors and the step
 * results go, except the fixed ones above. `run` is the runs API's shape (`error` null, a step's `result` null); `log` is
 * the rule log's, where an absent text is an absent key and a step's result is its `output`.
 */
export function withholdRunText<T extends object>(view: T, shape: 'run' | 'log' = 'run'): T & { textWithheld: true } {
  const resultKey = shape === 'run' ? 'result' : 'output'
  const withholdStep = (step: unknown): unknown => {
    if (!isPlainObject(step)) return {}
    const shown: Record<string, unknown> = { ...step }
    const result = shown[resultKey]
    const reason = isPlainObject(result) ? result.reason : undefined
    if (typeof reason === 'string' && SHOWN_STEP_REASONS.has(reason)) shown[resultKey] = { reason }
    else if (shape === 'run') shown[resultKey] = null
    else delete shown[resultKey]
    if (!SHOWN_ERRORS.has(shown.error)) delete shown.error
    return shown
  }
  const shown: Record<string, unknown> = { ...view, textWithheld: true }
  if (!SHOWN_ERRORS.has(shown.error)) {
    if (shape === 'run') shown.error = null
    else delete shown.error
  }
  if (Array.isArray(shown.steps)) shown.steps = shown.steps.map(withholdStep)
  return shown as T & { textWithheld: true }
}

/** Pure. A sent group message without its texts: that it was sent, when, to which group and how it ended stays. */
export function withholdGroupMessage<T extends object>(row: T): T & { textWithheld: true } {
  const shown: Record<string, unknown> = { ...row, subject: '', content: '', textWithheld: true }
  delete shown.responseBody
  delete shown.errorMessage
  return shown as T & { textWithheld: true }
}

/** Pure. The same for a message to a person, and without the recipient, who can be named by a field of the record. */
export function withholdPersonMessage<T extends object>(row: T): T & { textWithheld: true } {
  const shown: Record<string, unknown> = { ...withholdGroupMessage(row), localUserId: '' }
  for (const key of ['dingtalkUserId', 'localUserLabel', 'localUserSubtitle']) delete shown[key]
  return shown as T & { textWithheld: true }
}
