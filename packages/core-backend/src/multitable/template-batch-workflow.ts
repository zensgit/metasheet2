/**
 * Whitelisted batch-workflow descriptor for a custom table template.
 *
 * Field ids inside a stored template are template-local (`f1`, `f2`, …). After install they are
 * the ids `ensureFields` actually returned. Workflow template ids and published definition ids are
 * references in this same instance; names, form values, assignees and source record/sheet/field ids
 * are never part of the descriptor.
 *
 * A descriptor is descriptive until an explicit native batch-result-config save. Parsing is strict:
 * version 1 only, and the same bounds the live settings route already enforces (20 fields, 50
 * handler nodes, 3 groups). Malformed metadata is rejected before any install write.
 */
import { z } from 'zod'
import { BatchPushError, BATCH_GROUP_TYPES } from './batch-push'
import { BATCH_RESULT_TYPES, type BatchResultField } from './batch-results'

const FIELD_ID = z.string().min(1).max(200)
const fieldRefSchema = z.object({
  id: FIELD_ID,
  type: z.string().min(1).max(64),
  required: z.boolean(),
}).strict()
const fieldListSchema = z.array(fieldRefSchema).max(20)

export const BATCH_WORKFLOW_DESCRIPTOR_VERSION = 1 as const
export const BATCH_WORKFLOW_MAX_FIELDS = 20
export const BATCH_WORKFLOW_MAX_HANDLERS = 50
export const BATCH_WORKFLOW_MAX_GROUPS = 3

export type BatchWorkflowFieldRef = { id: string; type: string; required: boolean }

export type BatchWorkflowDescriptor = {
  version: 1
  definitionId: string | null
  fields: BatchWorkflowFieldRef[]
  workflow: {
    templateId: string | null
    groupFieldIds: string[]
    ownerFieldId: string | null
  }
  handlerResults: {
    definitionId: string
    byNode: Record<string, BatchWorkflowFieldRef[]>
  } | null
}

const descriptorSchema = z.object({
  version: z.literal(1),
  definitionId: z.string().uuid().nullable(),
  fields: fieldListSchema,
  workflow: z.object({
    templateId: z.string().min(1).max(200).nullable(),
    groupFieldIds: z.array(FIELD_ID).max(BATCH_WORKFLOW_MAX_GROUPS),
    ownerFieldId: FIELD_ID.nullable(),
  }).strict(),
  handlerResults: z.object({
    definitionId: z.string().uuid(),
    byNode: z.record(FIELD_ID, fieldListSchema).refine(
      (value) => Object.keys(value).length <= BATCH_WORKFLOW_MAX_HANDLERS,
      'too many handler nodes',
    ),
  }).strict().nullable(),
}).strict()

export class MultitableTemplateBatchWorkflowError extends Error {
  constructor(message = 'Template batch workflow metadata is invalid') {
    super(message)
    this.name = 'MultitableTemplateBatchWorkflowError'
  }
}

function unique(ids: string[]): boolean {
  return new Set(ids).size === ids.length
}

function forbiddenKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

const DESCRIPTOR_TOP_KEYS = ['version', 'definitionId', 'fields', 'workflow', 'handlerResults'] as const
const DESCRIPTOR_FIELD_KEYS = ['id', 'type', 'required'] as const
const DESCRIPTOR_WORKFLOW_KEYS = ['templateId', 'groupFieldIds', 'ownerFieldId'] as const

function ownRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function hasForbiddenOwnKey(value: unknown): boolean {
  const record = ownRecord(value)
  return !!record && Object.keys(record).some(forbiddenKey)
}

function pickKeys(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) copy[key] = record[key]
  }
  return copy
}

function stripFieldList(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((field) => {
    const record = ownRecord(field)
    return record ? pickKeys(record, DESCRIPTOR_FIELD_KEYS) : field
  })
}

/**
 * Drop unknown keys so a stored descriptor can be whitelisted without keeping caller-supplied extras.
 * Forbidden keys are left in place so the strict parse still rejects them.
 */
export function stripUnknownBatchWorkflowKeys(value: unknown): unknown {
  const record = ownRecord(value)
  if (!record || hasForbiddenOwnKey(record)) return value
  const workflow = ownRecord(record.workflow)
  const handlerResults = ownRecord(record.handlerResults)
  const byNode = handlerResults ? ownRecord(handlerResults.byNode) : null
  if (hasForbiddenOwnKey(workflow) || hasForbiddenOwnKey(handlerResults) || hasForbiddenOwnKey(byNode)) return value
  if (Array.isArray(record.fields) && record.fields.some(hasForbiddenOwnKey)) return value
  if (byNode && Object.values(byNode).some((fields) => Array.isArray(fields) && fields.some(hasForbiddenOwnKey))) return value

  const copy = pickKeys(record, DESCRIPTOR_TOP_KEYS)
  if (Array.isArray(record.fields)) copy.fields = stripFieldList(record.fields)
  if (workflow) copy.workflow = pickKeys(workflow, DESCRIPTOR_WORKFLOW_KEYS)
  if (handlerResults) {
    const strippedHandler = pickKeys(handlerResults, ['definitionId', 'byNode'])
    if (byNode) {
      strippedHandler.byNode = Object.fromEntries(Object.entries(byNode).map(([key, fields]) => [key, stripFieldList(fields)]))
    }
    copy.handlerResults = strippedHandler
  }
  return copy
}

function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 8) return
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, depth + 1)
    return
  }
  for (const key of Object.keys(value as object)) {
    if (forbiddenKey(key)) throw new MultitableTemplateBatchWorkflowError()
    assertNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)
  }
}

/** Strict whitelist. Extra keys, wrong version and over-limit maps fail closed. */
export function parseBatchWorkflowDescriptor(value: unknown): BatchWorkflowDescriptor {
  assertNoForbiddenKeys(value)
  const parsed = descriptorSchema.safeParse(value)
  if (!parsed.success) throw new MultitableTemplateBatchWorkflowError()
  const descriptor = parsed.data
  if (!unique(descriptor.fields.map((field) => field.id))) throw new MultitableTemplateBatchWorkflowError()
  if (!unique(descriptor.workflow.groupFieldIds)) throw new MultitableTemplateBatchWorkflowError()
  if (descriptor.workflow.ownerFieldId && !descriptor.workflow.groupFieldIds.includes(descriptor.workflow.ownerFieldId)) {
    throw new MultitableTemplateBatchWorkflowError()
  }
  if (descriptor.handlerResults) {
    // A handler map bound to a different publication than the frozen definition would look like a
    // current binding. Refuse it instead of letting install copy the contradiction.
    if (descriptor.definitionId !== descriptor.handlerResults.definitionId) throw new MultitableTemplateBatchWorkflowError()
    for (const [key, fields] of Object.entries(descriptor.handlerResults.byNode)) {
      if (forbiddenKey(key) || !unique(fields.map((field) => field.id))) throw new MultitableTemplateBatchWorkflowError()
    }
  }
  const normalized: BatchWorkflowDescriptor = {
    version: 1,
    definitionId: descriptor.definitionId,
    fields: descriptor.fields.map(cloneField),
    workflow: {
      templateId: descriptor.workflow.templateId,
      groupFieldIds: [...descriptor.workflow.groupFieldIds],
      ownerFieldId: descriptor.workflow.ownerFieldId,
    },
    handlerResults: descriptor.handlerResults
      ? {
          definitionId: descriptor.handlerResults.definitionId,
          byNode: Object.fromEntries(Object.entries(descriptor.handlerResults.byNode).map(([key, fields]) => [key, fields.map(cloneField)])),
        }
      : null,
  }
  for (const field of allResultFields(normalized)) {
    if (!BATCH_RESULT_TYPES.has(field.type)) throw new MultitableTemplateBatchWorkflowError()
  }
  return normalized
}

export function tryParseBatchWorkflowDescriptor(value: unknown): BatchWorkflowDescriptor | null {
  try {
    return parseBatchWorkflowDescriptor(value)
  } catch (error) {
    if (error instanceof MultitableTemplateBatchWorkflowError) return null
    throw error
  }
}

function cloneField(field: BatchWorkflowFieldRef): BatchWorkflowFieldRef {
  return { id: field.id, type: field.type, required: field.required }
}

function allResultFields(descriptor: Pick<BatchWorkflowDescriptor, 'fields' | 'handlerResults'>): BatchWorkflowFieldRef[] {
  return [...descriptor.fields, ...Object.values(descriptor.handlerResults?.byNode ?? {}).flat()]
}

export function batchWorkflowBindingFieldIds(descriptor: BatchWorkflowDescriptor): string[] {
  return [
    ...descriptor.fields.map((field) => field.id),
    ...descriptor.workflow.groupFieldIds,
    ...(descriptor.workflow.ownerFieldId ? [descriptor.workflow.ownerFieldId] : []),
    ...Object.values(descriptor.handlerResults?.byNode ?? {}).flat().map((field) => field.id),
  ]
}

/**
 * Same disclosure rule as the active config: a field that still exists but is not readable
 * must hide the whole payload. A field that no longer exists stays visible so the reviewer
 * can repair it.
 */
export function batchWorkflowReferencesUnreadableField(
  descriptor: BatchWorkflowDescriptor,
  existingFieldIds: ReadonlySet<string>,
  readableFieldIds: ReadonlySet<string>,
): boolean {
  return batchWorkflowBindingFieldIds(descriptor).some((id) => existingFieldIds.has(id) && !readableFieldIds.has(id))
}

export function assertBatchWorkflowFitsSheet(
  descriptor: BatchWorkflowDescriptor,
  fields: ReadonlyArray<{ id: string; type: string }>,
): void {
  const byId = new Map(fields.map((field) => [field.id, field]))
  const requireField = (id: string, expectedType?: string) => {
    const field = byId.get(id)
    if (!field || (expectedType !== undefined && field.type !== expectedType)) {
      throw new MultitableTemplateBatchWorkflowError()
    }
    return field
  }
  for (const field of descriptor.fields) requireField(field.id, field.type)
  for (const id of descriptor.workflow.groupFieldIds) {
    const field = requireField(id)
    if (!BATCH_GROUP_TYPES.has(field.type)) throw new MultitableTemplateBatchWorkflowError()
  }
  if (descriptor.workflow.ownerFieldId) {
    const owner = requireField(descriptor.workflow.ownerFieldId, 'person')
    if (!BATCH_GROUP_TYPES.has(owner.type)) throw new MultitableTemplateBatchWorkflowError()
  }
  for (const selected of Object.values(descriptor.handlerResults?.byNode ?? {})) {
    for (const field of selected) requireField(field.id, field.type)
  }
}

export type CaptureFieldView = {
  sourceId: string
  currentType: string
  /** In the native readable field set (hidden and ungranted fields are false). */
  readable: boolean
  /** Result columns must also be mutable ordinary fields. Group/owner columns are visibility-only. */
  mutable: boolean
  /** Template-local id when this source field was kept in the extracted sheet. */
  localId: string | null
  extractedType: string | null
}

const bindingUnavailable = () => new BatchPushError(
  400,
  'BATCH_WORKFLOW_BINDING_UNAVAILABLE',
  '批量配置里的字段当前不可用，请检查字段、类型和权限后再存为模板',
)

/**
 * Build the template-local descriptor from the locked native config.
 * Missing fields, type changes and hidden/read-only result columns abort the capture.
 * They are not dropped. A handler map bound to any publication other than the one just
 * read under the template lock is refused rather than rewritten.
 */
export function captureBatchWorkflowDescriptor(input: {
  config: { fields?: unknown; workflow?: unknown; handlerResults?: unknown } | null
  publication: { definitionId: string; supportsOwners: boolean; handlerNodeKeys: readonly string[] } | null
  fields: readonly CaptureFieldView[]
}): BatchWorkflowDescriptor {
  const workflow = asRecord(input.config?.workflow)
  const templateId = typeof workflow?.templateId === 'string' && workflow.templateId.trim() ? workflow.templateId : null
  if (!templateId || !input.publication) {
    throw new BatchPushError(409, 'BATCH_TEMPLATE_UNAVAILABLE', '流程不可用，请重新选择已启用的流程')
  }
  const bySource = new Map(input.fields.map((field) => [field.sourceId, field]))
  const localOf = (sourceId: string, kind: 'result' | 'group' | 'owner', storedType?: string): string => {
    const field = bySource.get(sourceId)
    if (!field?.readable || !field.localId || field.extractedType == null || field.currentType !== field.extractedType) {
      throw bindingUnavailable()
    }
    if (kind === 'result') {
      if (!field.mutable || storedType !== field.currentType || !BATCH_RESULT_TYPES.has(field.currentType)) throw bindingUnavailable()
    } else if (kind === 'owner') {
      if (field.currentType !== 'person') throw bindingUnavailable()
    } else if (!BATCH_GROUP_TYPES.has(field.currentType)) {
      throw bindingUnavailable()
    }
    return field.localId
  }
  const storedFields = readStoredFields(input.config?.fields)
  const groupFieldIds = readIdList(workflow.groupFieldIds)
  if (groupFieldIds.length > BATCH_WORKFLOW_MAX_GROUPS || !unique(groupFieldIds)) throw bindingUnavailable()
  const ownerFieldId = workflow.ownerFieldId == null || workflow.ownerFieldId === ''
    ? null
    : (typeof workflow.ownerFieldId === 'string' ? workflow.ownerFieldId : null)
  if (workflow.ownerFieldId != null && workflow.ownerFieldId !== '' && ownerFieldId == null) throw bindingUnavailable()
  if (ownerFieldId && (!groupFieldIds.includes(ownerFieldId) || !input.publication.supportsOwners)) {
    throw new BatchPushError(400, 'BATCH_OWNER_CONFIG_INVALID', '请选择负责人列，并使用支持“来自批次负责人”的流程；默认分组需包含负责人列')
  }
  const handlerResults = readHandlerResults(input.config?.handlerResults, input.publication, bySource, localOf)
  const descriptor = {
    version: 1 as const,
    definitionId: input.publication.definitionId,
    fields: storedFields.map((field) => ({ id: localOf(field.id, 'result', field.type), type: field.type, required: field.required })),
    workflow: {
      templateId,
      groupFieldIds: groupFieldIds.map((id) => localOf(id, 'group')),
      ownerFieldId: ownerFieldId ? localOf(ownerFieldId, 'owner') : null,
    },
    handlerResults,
  }
  return parseBatchWorkflowDescriptor(descriptor)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  return null
}

function readStoredFields(value: unknown): BatchResultField[] {
  if (!Array.isArray(value)) throw bindingUnavailable()
  if (value.length > BATCH_WORKFLOW_MAX_FIELDS) throw bindingUnavailable()
  return value.map((item) => {
    const row = asRecord(item)
    if (!row || typeof row.id !== 'string' || typeof row.type !== 'string' || typeof row.required !== 'boolean') throw bindingUnavailable()
    return { id: row.id, type: row.type, required: row.required }
  })
}

function readIdList(value: unknown): string[] {
  if (value == null) return []
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) throw bindingUnavailable()
  return value as string[]
}

function readHandlerResults(
  value: unknown,
  publication: { definitionId: string; handlerNodeKeys: readonly string[] },
  bySource: Map<string, CaptureFieldView>,
  localOf: (sourceId: string, kind: 'result' | 'group' | 'owner', storedType?: string) => string,
): BatchWorkflowDescriptor['handlerResults'] {
  if (value == null) return null
  const row = asRecord(value)
  if (!row || typeof row.definitionId !== 'string' || !asRecord(row.byNode)) throw bindingUnavailable()
  if (row.definitionId !== publication.definitionId) {
    throw new BatchPushError(409, 'BATCH_HANDLER_CONFIG_CHANGED', '流程已变化，请在自动化设置中重新确认各环节的结果列')
  }
  const byNode = asRecord(row.byNode)!
  const keys = Object.keys(byNode)
  if (keys.length > BATCH_WORKFLOW_MAX_HANDLERS) throw bindingUnavailable()
  const handlerKeys = new Set(publication.handlerNodeKeys)
  if (keys.some((key) => !handlerKeys.has(key))) {
    throw new BatchPushError(400, 'BATCH_HANDLER_NODE_INVALID', '请选择当前已启用流程中的办理环节')
  }
  return {
    definitionId: row.definitionId,
    byNode: Object.fromEntries(keys.map((key) => {
      const selected = readStoredFields(byNode[key])
      // Touch the catalog so a handler field that is not even a known column fails the same way.
      for (const field of selected) if (!bySource.has(field.id)) throw bindingUnavailable()
      return [key, selected.map((field) => ({ id: localOf(field.id, 'result', field.type), type: field.type, required: field.required }))]
    })),
  }
}

/**
 * Remap template-local ids onto the ids `ensureFields` returned for those same descriptor ids.
 * Lookup is by the id we asked provisioning to create, never by field name.
 */
export function remapBatchWorkflowDescriptor(
  descriptor: BatchWorkflowDescriptor,
  installedByLocalId: ReadonlyMap<string, { id: string; type: string }>,
): BatchWorkflowDescriptor {
  const mapField = (field: BatchWorkflowFieldRef): BatchWorkflowFieldRef => {
    const actual = installedByLocalId.get(field.id)
    if (!actual?.id || actual.type !== field.type) throw new MultitableTemplateBatchWorkflowError()
    return { id: actual.id, type: actual.type, required: field.required }
  }
  const mapId = (localId: string): string => {
    const actual = installedByLocalId.get(localId)
    if (!actual?.id) throw new MultitableTemplateBatchWorkflowError()
    return actual.id
  }
  return parseBatchWorkflowDescriptor({
    version: 1,
    definitionId: descriptor.definitionId,
    fields: descriptor.fields.map(mapField),
    workflow: {
      templateId: descriptor.workflow.templateId,
      groupFieldIds: descriptor.workflow.groupFieldIds.map(mapId),
      ownerFieldId: descriptor.workflow.ownerFieldId ? mapId(descriptor.workflow.ownerFieldId) : null,
    },
    handlerResults: descriptor.handlerResults
      ? {
          definitionId: descriptor.handlerResults.definitionId,
          byNode: Object.fromEntries(Object.entries(descriptor.handlerResults.byNode).map(([key, fields]) => [key, fields.map(mapField)])),
        }
      : null,
  })
}
