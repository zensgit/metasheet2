import {
  ReadSourceApiError,
  approveReadSourceConfig,
  probeReadSourceConfig,
  saveReadSourceConfigVersion,
  type ReadSourceConfigPayload,
  type ReadSourceProbeEvidence,
  type ReadSourceStatus,
} from './readSourceConfigs'
import {
  getExternalSystemSchema,
  integrationApiErrorCode,
  listExternalSystemObjects,
  type IntegrationScope,
} from './workbench'

export const SQL_READ_REQUIRED_KIND = 'data-source:sql-readonly' as const
export const SQL_READ_MAX_FIELDS = 50
/** Published list rows. The server reserves one more row to detect an incomplete result. */
export const SQL_READ_MAX_ROWS = 99
export const SQL_LARGE_READ_MAX_ROWS = 1000

const OBJECT_SEGMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const SOURCE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const TARGET_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const RESERVED_TARGETS = new Set(['__proto__', 'prototype', 'constructor'])

export type SqlReadMode = 'single_record' | 'list_page'

export interface SqlReadObject {
  name: string
  label?: string
  kind?: 'table' | 'view'
}

export interface SqlReadField {
  name: string
  type?: string
  nullable?: boolean
}

export interface SqlReadFieldMapEntry {
  source: string
  target: string
}

export interface SqlReadConfigInput {
  systemId: string
  object: string
  mode: SqlReadMode
  keyField?: string
  fieldMap: SqlReadFieldMapEntry[]
}

export interface SqlReadConfig {
  version: 1
  systemId: string
  requiredKind: typeof SQL_READ_REQUIRED_KIND
  object: string
  mode: SqlReadMode
  operations: ['read']
  keyField?: string
  fieldMap: SqlReadFieldMapEntry[]
}

export interface SqlReadConfigRow {
  id: string
  version: number
  status: ReadSourceStatus
  reused: boolean
  contentKey: string
  config: SqlReadConfig
}

export type SqlReadValidationCode =
  | 'system_required'
  | 'object_required'
  | 'object_invalid'
  | 'mode_invalid'
  | 'key_required'
  | 'key_invalid'
  | 'key_not_listed'
  | 'fields_required'
  | 'fields_too_many'
  | 'source_invalid'
  | 'source_not_listed'
  | 'target_required'
  | 'target_invalid'
  | 'target_reserved'
  | 'target_duplicate'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function isSupportedSqlObjectName(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false
  const segments = value.split('.')
  return segments.length >= 1
    && segments.length <= 2
    && segments.every((segment) => OBJECT_SEGMENT_PATTERN.test(segment))
}

export function isSupportedSqlSourceName(value: string): boolean {
  return SOURCE_PATTERN.test(value)
}

export function isSupportedSqlTargetName(value: string): boolean {
  return TARGET_PATTERN.test(value) && !RESERVED_TARGETS.has(value)
}

export function buildSqlReadConfig(input: SqlReadConfigInput): SqlReadConfig {
  const keyField = input.keyField?.trim() ?? ''
  return {
    version: 1,
    systemId: input.systemId.trim(),
    requiredKind: SQL_READ_REQUIRED_KIND,
    object: input.object.trim(),
    mode: input.mode,
    operations: ['read'],
    ...(keyField ? { keyField } : {}),
    fieldMap: input.fieldMap.map((entry) => ({
      source: entry.source.trim(),
      target: entry.target.trim(),
    })),
  }
}

export function validateSqlReadConfig(
  config: SqlReadConfig,
  allowedSources?: readonly string[],
): SqlReadValidationCode[] {
  const problems: SqlReadValidationCode[] = []
  if (!config.systemId) problems.push('system_required')
  if (!config.object) problems.push('object_required')
  else if (!isSupportedSqlObjectName(config.object)) problems.push('object_invalid')
  if (config.mode !== 'single_record' && config.mode !== 'list_page') problems.push('mode_invalid')
  if (config.mode === 'single_record' && !config.keyField) problems.push('key_required')
  if (config.keyField) {
    if (!isSupportedSqlSourceName(config.keyField)) problems.push('key_invalid')
    else if (allowedSources && !allowedSources.includes(config.keyField)) problems.push('key_not_listed')
  }
  if (config.fieldMap.length === 0) problems.push('fields_required')
  if (config.fieldMap.length > SQL_READ_MAX_FIELDS) problems.push('fields_too_many')
  const targets = new Set<string>()
  for (const entry of config.fieldMap) {
    if (!isSupportedSqlSourceName(entry.source)) problems.push('source_invalid')
    else if (allowedSources && !allowedSources.includes(entry.source)) problems.push('source_not_listed')
    if (!entry.target) problems.push('target_required')
    else if (!TARGET_PATTERN.test(entry.target)) problems.push('target_invalid')
    else if (RESERVED_TARGETS.has(entry.target)) problems.push('target_reserved')
    if (targets.has(entry.target)) problems.push('target_duplicate')
    targets.add(entry.target)
  }
  return problems
}

/** A list the server cut short ends with a sentence instead of one more entry. */
function hasCutMarker(entries: readonly unknown[]): boolean {
  return entries.some((entry) => typeof entry === 'string')
}

export function normalizeSqlReadSchema(value: unknown): { fields: SqlReadField[]; truncated: boolean } {
  const rawFields = isPlainObject(value) && Array.isArray(value.fields) ? value.fields : []
  const fields = rawFields.flatMap((entry): SqlReadField[] => {
    if (!isPlainObject(entry) || typeof entry.name !== 'string') return []
    return [{
      name: entry.name,
      ...(typeof entry.type === 'string' ? { type: entry.type } : {}),
      ...(typeof entry.nullable === 'boolean' ? { nullable: entry.nullable } : {}),
    }]
  })
  return { fields, truncated: hasCutMarker(rawFields) }
}

export async function loadSqlReadObjects(
  systemId: string,
  scope: IntegrationScope,
): Promise<{ objects: SqlReadObject[]; truncated: boolean }> {
  const rows = await listExternalSystemObjects(systemId, scope)
  const objects = rows.flatMap((row): SqlReadObject[] => {
    if (!row || typeof row.name !== 'string') return []
    const kind = (row as typeof row & { kind?: unknown }).kind
    return [{
      name: row.name,
      ...(typeof row.label === 'string' ? { label: row.label } : {}),
      ...(kind === 'table' || kind === 'view' ? { kind } : {}),
    }]
  })
  return { objects, truncated: hasCutMarker(rows) }
}

export async function loadSqlReadFields(
  systemId: string,
  object: string,
  scope: IntegrationScope,
): Promise<{ fields: SqlReadField[]; truncated: boolean }> {
  const schema = await getExternalSystemSchema(systemId, { ...scope, object })
  return normalizeSqlReadSchema(schema)
}

export async function probeSqlReadConfig(
  systemId: string,
  config: SqlReadConfig,
  key: string,
  scope: IntegrationScope,
): Promise<ReadSourceProbeEvidence | null> {
  return probeReadSourceConfig(systemId, {
    config: config as ReadSourceConfigPayload,
    boundedSmoke: true,
    key: config.keyField ? key : undefined,
  }, scope)
}

export async function saveSqlReadConfig(
  config: SqlReadConfig,
  scope: IntegrationScope,
): Promise<SqlReadConfigRow> {
  const saved = await saveReadSourceConfigVersion(config as ReadSourceConfigPayload, scope)
  return { ...saved, config }
}

export async function approveSqlReadConfig(
  row: SqlReadConfigRow,
  scope: IntegrationScope,
): Promise<SqlReadConfigRow> {
  const approved = await approveReadSourceConfig(row.id, scope)
  return {
    ...row,
    status: approved?.status ?? 'approved',
  }
}

export function sqlReadErrorCode(error: unknown): string {
  if (error instanceof ReadSourceApiError) return error.code
  return integrationApiErrorCode(error) ?? 'SQL_READ_CONFIG_REQUEST_FAILED'
}

export function sqlReadErrorReason(error: unknown): string {
  return error instanceof ReadSourceApiError ? error.reason : ''
}
