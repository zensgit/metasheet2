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
import { listHumanWriteLockedFieldIds } from '../multitable/human-write-lock'
import { isFieldWriteForbidden } from '../multitable/permission-derivation'
import { resolveSheetCapabilities } from '../multitable/permission-service'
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
  | { ready: true; recordVersion: number; digest: string; changes: ReadonlyArray<RowChange & { column: string; current: RunValueScalar }> }
  | { ready: false; reason: 'not_one_row' | 'not_writable' }
>

/** What the finished preview would write; a refusal when the rule names nothing or there is not exactly one row. */
export function changesOf(result: StepsPreviewResult): Array<RowChange & { column: string }> {
  if (!result.writeBack || !result.rows) return fail('NOT_CONFIGURED')
  if (result.rows.length !== 1) return fail('NOT_ONE_ROW')
  const [row] = result.rows
  return Object.entries(result.writeBack).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([fieldId, column]) => ({ fieldId, column, value: row[column] as RunValueScalar }))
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
  buildContext: typeof import('../routes/univer-meta').buildRecordPatchContext
  writer: typeof import('../routes/univer-meta').createManualRecordWriter
}

/** Read BEFORE the preview: any later change to the row then fails the write. */
export async function readRowVersion(query: QueryFn, sheetId: string, recordId: string): Promise<number | null> {
  const { rows } = await query('SELECT version FROM meta_records WHERE sheet_id = $1 AND id = $2', [sheetId, recordId])
  const version = Number((rows[0] as { version?: unknown } | undefined)?.version)
  return Number.isSafeInteger(version) && version >= 1 ? version : null
}

/** The person's right to edit these fields as it is now, with what the record write needs. */
async function writeContext(req: Request, sheetId: string, fieldIds: readonly string[], deps: RowWriteBackDeps) {
  const { access, capabilities, sheetScope, sheetLiveness } = await resolveSheetCapabilities(req, deps.query, sheetId)
  if (!access.userId || !capabilities.canEditRecord || sheetLiveness !== 'live') return null
  const context = await deps.buildContext(req, deps.query, sheetId, access, capabilities)
  if (!context) return null
  const { fields, fieldPermissions } = context
  if (listHumanWriteLockedFieldIds(fields, [...fieldIds], () => true).length > 0) return null
  if (fieldIds.some((fieldId) => isFieldWriteForbidden(fieldPermissions[fieldId]))) return null
  return { access, capabilities, sheetScope, context }
}

export async function offerRowWriteBack(
  req: Request,
  target: { sheetId: string; ruleId: string; recordId: string; recordVersion: number },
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
  const current = await writeContext(req, target.sheetId, fieldIds, deps) && await deps.readCurrent(target.recordId, fieldIds)
  if (!current) return { ready: false, reason: 'not_writable' }
  return {
    ready: true,
    recordVersion: target.recordVersion,
    digest: digestOf(target, changes),
    changes: changes.map((change) => ({ ...change, current: current[change.fieldId] ?? null })),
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
  const changes = changesOf(result)
  if (digestOf({ ruleId: target.ruleId, recordId, recordVersion }, changes) !== digest) fail('CHANGED')
  const allowed = await writeContext(req, target.sheetId, changes.map(({ fieldId }) => fieldId), deps)
  if (!allowed) return fail('FORBIDDEN')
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
