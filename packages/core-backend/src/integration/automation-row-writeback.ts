/**
 * iPaaS step 2 (register R-115 ②) — a preview's result written back to the row it was read for, once a person confirms.
 *
 * Nothing that was read is kept between the two requests and no value is taken from the browser. A preview offers the
 * write with the row's version and a digest of exactly what would be written; the confirmation runs the preview AGAIN
 * and writes only when it comes to the same digest. The row's version is in the digest and is the version the record
 * write expects, so a second confirmation, or a row changed in between, writes nothing.
 *
 * The write is the person's own edit: the capabilities, field rights, human write lock, record lock and revision of
 * the grid's PATCH route, never an elevated or automation write.
 */
import { createHash } from 'node:crypto'
import type { Request } from 'express'
import type { RunValueScalar } from '../multitable/automation-step-outputs'
import type { QueryFn } from '../multitable/permission-service'
import { canonicalizeConfig } from '../multitable/automation-action-idempotency'
import { dateText } from '../multitable/automation-transform-records'
import { resolveMultitableBusinessTimezone } from '../multitable/business-timezone'
import { cellInputError } from '../multitable/cell-input'
import { formatDateOnlyValue } from '../multitable/date-time-wall-clock'
import { BATCH1_FIELD_TYPES, classifySelectCellValue, coerceBatch1Value, extractSelectOptions } from '../multitable/field-codecs'
import { listHumanWriteLockedFieldIds } from '../multitable/human-write-lock'
import { isFieldWriteForbidden } from '../multitable/permission-derivation'
import { ensureRecordNotLocked } from '../multitable/record-lock'
import { ensureRecordWriteAllowed, resolveSheetCapabilities } from '../multitable/permission-service'
import { VersionConflictError } from '../multitable/record-write-service'
import type { StepsPreviewResult } from './automation-steps-preview'

export type RowWriteBackCode = 'DISABLED' | 'INPUT' | 'NOT_CONFIGURED' | 'NOT_ONE_ROW' | 'FORBIDDEN' | 'CHANGED' | 'REFUSED' | 'UNAVAILABLE'

export class RowWriteBackError extends Error {
  constructor(readonly writeBackCode: RowWriteBackCode) {
    super(`ROW_WRITEBACK_${writeBackCode}`)
    this.name = 'RowWriteBackError'
  }
}
const fail = (code: RowWriteBackCode): never => { throw new RowWriteBackError(code) }

export type RowChange = Readonly<{ fieldId: string; value: RunValueScalar }>
export type RowWriteBackOffer = Readonly<
  | {
    ready: true
    recordVersion: number
    digest: string
    /** The picked row's own values, by which the person knows it is the right one. */
    row: ReadonlyArray<{ fieldId: string; value: RunValueScalar }>
    changes: ReadonlyArray<RowChange & { column: string; current: RunValueScalar }>
  }
  | { ready: false; reason: 'not_one_row' | 'not_writable' }
  | { ready: false; reason: 'wrong_kind'; fieldIds: readonly string[] }
>

/** What the finished preview would write; a refusal when the rule names nothing or there is not exactly one row. */
export function changesOf(result: StepsPreviewResult): Array<RowChange & { column: string }> {
  if (!result.writeBack || !result.rows) return fail('NOT_CONFIGURED')
  if (result.rows.length !== 1) return fail('NOT_ONE_ROW')
  const [row] = result.rows
  return Object.entries(result.writeBack).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([fieldId, column]) => ({ fieldId, column, value: row[column] as RunValueScalar }))
}

const NUMBER_TYPES: ReadonlySet<string> = new Set(['number', 'currency', 'percent', 'rating'])

/**
 * The value as the record write will store it, so that what is shown is what lands; undefined when the field would
 * have to guess (text for a number or a checkbox) or has no such choice. A rule puts that right in a convert step.
 */
export function storedValue(field: { id: string; type: string; property?: unknown }, value: RunValueScalar): RunValueScalar | undefined {
  // An empty choice is the empty text; the record write takes nothing else for it.
  if (value === null) return field.type === 'select' ? '' : null
  if (field.type === 'boolean' || NUMBER_TYPES.has(field.type)) {
    if (typeof value !== (field.type === 'boolean' ? 'boolean' : 'number')) return undefined
  } else if (typeof value === 'boolean') return undefined
  const kept = field.type === 'boolean' || NUMBER_TYPES.has(field.type) ? value : field.type === 'date' ? dateText(value) : String(value)
  if (cellInputError(field.type, kept)) return undefined
  if (field.type === 'date') {
    const day = kept === '' ? null : formatDateOnlyValue(kept, resolveMultitableBusinessTimezone()) ?? undefined
    return cellInputError('date', day) ? undefined : day
  }
  if (field.type === 'select') {
    const options = extractSelectOptions(field.property)?.map((option) => option.value) ?? []
    return classifySelectCellValue(kept, options) === 'ok' ? kept : undefined
  }
  if (!BATCH1_FIELD_TYPES.has(field.type)) return kept
  try {
    return coerceBatch1Value(field.type, field.property as Record<string, unknown> | undefined, field.id, kept) as RunValueScalar
  } catch {
    return undefined
  }
}

/** The changes with stored values, and the fields that do not take theirs. */
function toStored<T extends RowChange>(fields: ReadonlyArray<{ id: string; type: string; property?: unknown }>, changes: readonly T[]) {
  const wrong: string[] = []
  const stored = changes.map((change) => {
    const field = fields.find(({ id }) => id === change.fieldId)
    const value = field && storedValue(field, change.value)
    if (value === undefined) wrong.push(change.fieldId)
    return { ...change, value: value ?? null }
  })
  return { stored, wrong }
}

export function digestOf(target: { ruleId: string; recordId: string; recordVersion: number }, changes: readonly RowChange[]): string {
  const { ruleId, recordId, recordVersion } = target
  return createHash('sha256')
    .update(canonicalizeConfig([ruleId, recordId, recordVersion, changes.map(({ fieldId, value }) => [fieldId, value])]))
    .digest('hex')
}

export type RowWriteBackConfirmation = Readonly<{ recordId: string; recordVersion: number; digest: string }>

export function parseConfirmation(body: unknown): RowWriteBackConfirmation {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>
  const { recordId, recordVersion, digest } = input
  if (Object.keys(input).sort().join() !== 'digest,recordId,recordVersion'
    || typeof recordId !== 'string' || !recordId || recordId.length > 256 || recordId.trim() !== recordId
    || !Number.isSafeInteger(recordVersion) || (recordVersion as number) < 1
    || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return fail('INPUT')
  return { recordId, recordVersion: recordVersion as number, digest }
}

export interface RowWriteBackDeps {
  query: QueryFn
  /** The fields' present values, read with the person's own rights; null when any of them may not be read. */
  readCurrent(recordId: string, fieldIds: readonly string[]): Promise<Readonly<Record<string, RunValueScalar>> | null>
  buildPatchContext: typeof import('../routes/univer-meta').buildRecordPatchContext
  writer: typeof import('../routes/univer-meta').createManualRecordWriter
}

export type RowState = Readonly<{ version: number; created_by: string | null; locked: unknown; locked_by: unknown }>

/** Read BEFORE the preview: any later change to the row then fails the write. */
export async function readRowState(query: QueryFn, sheetId: string, recordId: string): Promise<RowState | null> {
  const { rows } = await query('SELECT version, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2', [sheetId, recordId])
  const row = rows[0] as { version?: unknown; created_by?: unknown; locked?: unknown; locked_by?: unknown } | undefined
  const version = Number(row?.version)
  if (!row || !Number.isSafeInteger(version) || version < 1) return null
  return { version, created_by: typeof row.created_by === 'string' ? row.created_by : null, locked: row.locked, locked_by: row.locked_by }
}

/** The person's right to edit these fields as it is now, with what the record write needs. */
async function writeContext(req: Request, sheetId: string, fieldIds: readonly string[], deps: RowWriteBackDeps) {
  const { access, capabilities, sheetScope, sheetLiveness } = await resolveSheetCapabilities(req, deps.query, sheetId)
  if (!access.userId || !capabilities.canEditRecord || sheetLiveness !== 'live') return null
  const context = await deps.buildPatchContext(req, deps.query, sheetId, access, capabilities)
  if (!context) return null
  const { fields, fieldPermissions } = context
  if (listHumanWriteLockedFieldIds(fields, [...fieldIds], () => true).length > 0) return null
  if (fieldIds.some((fieldId) => isFieldWriteForbidden(fieldPermissions[fieldId]))) return null
  return { access, capabilities, sheetScope, context }
}

/** The row's own rules, as the write checks them again under its lock: write-own scope and a locked record. */
function mayEditRow({ access, capabilities, sheetScope }: NonNullable<Awaited<ReturnType<typeof writeContext>>>, row: RowState): boolean {
  if (!ensureRecordWriteAllowed(capabilities, sheetScope, access, row.created_by, 'edit')) return false
  try {
    ensureRecordNotLocked(access.userId, row as never, () => new Error('locked'))
    return true
  } catch {
    return false
  }
}

export async function offerRowWriteBack(
  req: Request,
  target: { sheetId: string; ruleId: string; recordId: string; row: RowState },
  result: StepsPreviewResult,
  deps: RowWriteBackDeps,
): Promise<RowWriteBackOffer> {
  let changes: ReturnType<typeof changesOf>
  try {
    changes = changesOf(result)
  } catch {
    return { ready: false, reason: 'not_one_row' }
  }
  const fieldIds = changes.map(({ fieldId }) => fieldId)
  const allowed = await writeContext(req, target.sheetId, fieldIds, deps)
  if (!allowed || !mayEditRow(allowed, target.row)) return { ready: false, reason: 'not_writable' }
  const rowFields = result.rowFields ?? []
  const current = await deps.readCurrent(target.recordId, [...new Set([...rowFields, ...fieldIds])])
  if (!current) return { ready: false, reason: 'not_writable' }
  const { stored, wrong } = toStored(allowed.context.fields, changes)
  if (wrong.length > 0) return { ready: false, reason: 'wrong_kind', fieldIds: wrong }
  const recordVersion = target.row.version
  return {
    ready: true,
    recordVersion,
    digest: digestOf({ ruleId: target.ruleId, recordId: target.recordId, recordVersion }, stored),
    row: rowFields.map((fieldId) => ({ fieldId, value: current[fieldId] ?? null })),
    changes: stored.map((change) => ({ ...change, current: current[change.fieldId] ?? null })),
  }
}

/** `result` is a preview run for THIS confirmation. Returns the row's new version. */
export async function writeRowBack(
  req: Request,
  target: { sheetId: string; ruleId: string; actorId: string },
  confirmation: RowWriteBackConfirmation,
  result: StepsPreviewResult,
  deps: RowWriteBackDeps,
): Promise<{ recordVersion: number }> {
  const { recordId, recordVersion, digest } = confirmation
  if (result.reason !== 'ok') fail('CHANGED')
  const read = changesOf(result)
  const allowed = await writeContext(req, target.sheetId, read.map(({ fieldId }) => fieldId), deps)
  if (!allowed) return fail('FORBIDDEN')
  const { stored: changes, wrong } = toStored(allowed.context.fields, read)
  if (wrong.length > 0 || digestOf({ ruleId: target.ruleId, recordId, recordVersion }, changes) !== digest) fail('CHANGED')
  const { access, capabilities, sheetScope, context } = allowed
  try {
    const { updated } = await deps.writer(req).patchRecords({
      sheetId: target.sheetId,
      changesByRecord: new Map([[recordId, changes.map(({ fieldId, value }) => ({ fieldId, value, expectedVersion: recordVersion }))]]),
      actorId: target.actorId,
      fields: context.fields,
      visiblePropertyFields: context.readableEchoFields,
      visiblePropertyFieldIds: context.readableEchoFieldIds,
      attachmentFields: context.attachmentFields,
      fieldById: context.fieldById,
      capabilities,
      sheetScope,
      access,
    })
    const version = updated.find((row) => row.recordId === recordId)?.version
    return typeof version === 'number' ? { recordVersion: version } : fail('UNAVAILABLE')
  } catch (error) {
    if (error instanceof RowWriteBackError) throw error
    if (error instanceof VersionConflictError) return fail('CHANGED')
    // The service's own messages can quote a value (a choice that is not in the list): only its kind leaves here.
    const name = error instanceof Error ? error.name : ''
    return fail(name === 'RecordFieldForbiddenError' ? 'FORBIDDEN' : name === 'RecordValidationError' ? 'REFUSED' : name === 'RecordNotFoundError' ? 'CHANGED' : 'UNAVAILABLE')
  }
}
