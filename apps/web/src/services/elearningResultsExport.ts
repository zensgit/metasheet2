import type { MetaField, MetaRecord } from '../multitable/types'
import { isValidTimeZone } from '../multitable/utils/business-timezone'
import type { apiFetch } from '../utils/api'
import { ElearningApiError } from './elearning'

export interface ElearningResultsCohort {
  assignmentId: string
  courseVersionId: string
  courseVersionTitle: string
  assignedAt: string
  memberCount: number
}

export interface ElearningResultsCohortPage {
  cohorts: ElearningResultsCohort[]
  nextCursor: string | null
  businessTimezone?: string
}

export interface ElearningResultsExportReceipt {
  baseId: string
  sheetId: string
  total: number
  created: number
  updated: number
  unchanged: number
}

interface ResultsField extends MetaField {
  type: 'string' | 'number' | 'dateTime'
}

interface ResultsRecord extends MetaRecord {
  createdAt: string
  updatedAt: string
}

export interface ElearningResultsExport {
  courseVersionTitle: string
  assignedAt: string
  total: number
  fields: ResultsField[]
  records: ResultsRecord[]
  businessTimezone?: string
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function date(value: unknown): value is string {
  return text(value) && Number.isFinite(Date.parse(value))
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function invalidResponse(): never {
  throw new ElearningApiError('invalid_response', 200)
}

function readBusinessTimezone(value: unknown): { businessTimezone?: string } {
  if (value === undefined) return {}
  if (!isValidTimeZone(value)) invalidResponse()
  return { businessTimezone: value }
}

async function request(
  send: typeof apiFetch,
  path: string,
  options: RequestInit = {},
): Promise<unknown> {
  const response = await send(path, options)
  const value: unknown = await response.json().catch(() => null)
  if (response.status !== 200) {
    const code = response.status === 409 && object(value) && value.error === 'ROSTER_CHANGED'
      ? 'ROSTER_CHANGED'
      : 'request_failed'
    throw new ElearningApiError(code, response.status)
  }
  return value
}

function cohort(value: unknown): ElearningResultsCohort {
  if (!object(value)) invalidResponse()
  const { assignmentId, courseVersionId, courseVersionTitle, assignedAt, memberCount } = value
  if (!text(assignmentId) || !text(courseVersionId) || !text(courseVersionTitle)
    || !date(assignedAt) || !count(memberCount)) invalidResponse()
  return { assignmentId, courseVersionId, courseVersionTitle, assignedAt, memberCount }
}

export async function listElearningResultsCohorts(
  cursor: string | null,
  send: typeof apiFetch,
): Promise<ElearningResultsCohortPage> {
  const query = cursor === null ? '' : '?' + new URLSearchParams({ cursor })
  const value = await request(send, '/api/elearning/assignment-results/cohorts' + query)
  if (!object(value) || !Array.isArray(value.cohorts) || !(value.nextCursor === null || text(value.nextCursor))) invalidResponse()
  const cohorts = value.cohorts.map(cohort)
  if (cursor !== null && value.nextCursor === cursor) invalidResponse()
  return { cohorts, nextCursor: value.nextCursor, ...readBusinessTimezone(value.businessTimezone) }
}

export async function exportElearningResults(
  assignmentId: string,
  expectedMemberCount: number,
  send: typeof apiFetch,
): Promise<ElearningResultsExportReceipt> {
  const value = await request(send, `/api/elearning/assignments/${encodeURIComponent(assignmentId)}/result-export`, {
    method: 'POST',
    body: JSON.stringify({ expectedMemberCount }),
  })
  if (!object(value)) invalidResponse()
  const { baseId, sheetId, total, created, updated, unchanged } = value
  if (!text(baseId) || !text(sheetId) || !count(total) || !count(created) || !count(updated) || !count(unchanged)
    || total !== expectedMemberCount || total !== created + updated + unchanged) invalidResponse()
  return { baseId, sheetId, total, created, updated, unchanged }
}

function resultField(value: unknown): ResultsField {
  if (!object(value)) invalidResponse()
  const { id, name, type } = value
  if (!text(id) || !text(name) || (type !== 'string' && type !== 'number' && type !== 'dateTime')) invalidResponse()
  return { id, name, type }
}

function resultRecord(value: unknown, fields: ResultsField[]): ResultsRecord {
  if (!object(value)) invalidResponse()
  const { id, data, version, createdAt, updatedAt } = value
  if (!text(id) || !object(data) || !count(version) || !date(createdAt) || !date(updatedAt)) invalidResponse()
  const cells = fields.flatMap((field): Array<[string, string | number | null]> => {
    if (!Object.hasOwn(data, field.id)) return []
    const cell = data[field.id]
    if (cell === null || (field.type === 'number' && typeof cell === 'number' && Number.isFinite(cell))
      || (field.type === 'string' && typeof cell === 'string')
      || (field.type === 'dateTime' && date(cell))) return [[field.id, cell]]
    return invalidResponse()
  })
  return { id, data: Object.fromEntries(cells), version, createdAt, updatedAt }
}

export async function getElearningResultsExport(
  sheetId: string,
  send: typeof apiFetch,
): Promise<ElearningResultsExport> {
  const value = await request(send, `/api/elearning/assignment-results/exports/${encodeURIComponent(sheetId)}`)
  if (!object(value)) invalidResponse()
  const { courseVersionTitle, assignedAt, total } = value
  if (!text(courseVersionTitle) || !date(assignedAt) || !count(total)
    || !Array.isArray(value.fields) || !Array.isArray(value.records) || value.records.length !== total) invalidResponse()
  const fields = value.fields.map(resultField)
  const records = value.records.map(record => resultRecord(record, fields))
  if (new Set(fields.map(field => field.id)).size !== fields.length
    || new Set(records.map(record => record.id)).size !== records.length) invalidResponse()
  return { courseVersionTitle, assignedAt, total, fields, records, ...readBusinessTimezone(value.businessTimezone) }
}
