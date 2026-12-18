import { apiFetch } from '../utils/api'
import { ElearningApiError } from './elearning'
import { ELEARNING_ASSESSMENT_XLSX_MIME } from './elearningAssessmentAdmin'

const BASE = '/api/elearning/admin/gradebook'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface GradebookCourse {
  courseVersionId: string
  title: string
  version: number
  attemptCount: number
  privateTableId: string | null
}

export interface GradebookAttempt {
  learnerName: string
  examTitle: string
  attemptNo: number
  submittedAt: string
  autoScore: number
  manualScore: number | null
  earnedScore: number | null
  paperMaxScore: number | null
  status: 'graded' | 'awaiting_manual'
  passed: boolean | null
}

function invalid(): never {
  throw new ElearningApiError('invalid_response', 200)
}

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function score(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function course(value: unknown): value is GradebookCourse {
  return record(value, ['courseVersionId', 'title', 'version', 'attemptCount', 'privateTableId'])
    && (value.privateTableId === null || (text(value.privateTableId) && UUID.test(value.privateTableId)))
    && text(value.courseVersionId) && UUID.test(value.courseVersionId) && text(value.title)
    && score(value.version) && Number.isSafeInteger(value.version) && value.version > 0
    && score(value.attemptCount) && Number.isSafeInteger(value.attemptCount) && value.attemptCount > 0
}

function attempt(value: unknown): value is GradebookAttempt {
  if (!record(value, [
    'learnerName', 'examTitle', 'attemptNo', 'submittedAt', 'autoScore', 'manualScore',
    'earnedScore', 'paperMaxScore', 'status', 'passed',
  ]) || !text(value.learnerName) || !text(value.examTitle) || !text(value.submittedAt)
    || !Number.isFinite(Date.parse(value.submittedAt))
    || new Date(value.submittedAt).toISOString() !== value.submittedAt
    || !score(value.attemptNo) || !Number.isSafeInteger(value.attemptNo) || !value.attemptNo
    || !score(value.autoScore)) return false
  if (value.status === 'awaiting_manual') {
    return value.manualScore === null && value.earnedScore === null
      && value.paperMaxScore === null && value.passed === null
  }
  return value.status === 'graded' && typeof value.passed === 'boolean'
    && score(value.manualScore) && score(value.earnedScore) && score(value.paperMaxScore)
    && value.earnedScore === value.autoScore + value.manualScore
    && value.earnedScore <= value.paperMaxScore
}

function path(id: string) {
  if (!UUID.test(id)) throw new ElearningApiError('invalid_course_version', 400)
  return `${BASE}/${id}`
}

async function request(url: string, method: 'GET' | 'POST' | 'PATCH', send: typeof apiFetch, data?: object) {
  const response = await send(url, {
    method, cache: 'no-store',
    ...(data ? { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } } : {}),
  })
  if (response.status !== 200) {
    const body = await response.json().catch(() => null)
    const code = body?.error === 'too_many_rows' ? 'too_many_rows' : 'request_failed'
    throw new ElearningApiError(code, response.status)
  }
  return response
}

async function list<T>(url: string, validate: (row: unknown) => row is T, send: typeof apiFetch): Promise<T[]> {
  const response = await request(url, 'GET', send)
  const body: unknown = await response.json()
  if (!record(body, ['items']) || !Array.isArray(body.items) || !body.items.every(validate)) invalid()
  return body.items
}

export async function listGradebookCourses(send: typeof apiFetch, includeRevocable = false): Promise<GradebookCourse[]> {
  const response = await request(`${BASE}/courses`, 'GET', send)
  const body: unknown = await response.json()
  if (!(record(body, ['items']) || record(body, ['items', 'revocable']))
    || !Array.isArray(body.items) || !body.items.every(course)) invalid()
  if (!('revocable' in body)) return body.items
  if (!Array.isArray(body.revocable)) invalid()
  const versions = new Set(body.items.map(item => item.courseVersionId))
  const tables = new Set(body.items.map(item => item.privateTableId))
  const empty = body.revocable.map((item): GradebookCourse => {
    if (!record(item, ['courseVersionId', 'title', 'version', 'privateTableId'])
      || !isGradeTableId(item.courseVersionId) || !isGradeTableId(item.privateTableId)
      || !text(item.title) || !score(item.version) || !Number.isSafeInteger(item.version) || item.version < 1
      || versions.has(item.courseVersionId) || tables.has(item.privateTableId)) invalid()
    versions.add(item.courseVersionId)
    tables.add(item.privateTableId)
    return { courseVersionId: item.courseVersionId, title: item.title, version: item.version,
      privateTableId: item.privateTableId, attemptCount: 0 }
  })
  return includeRevocable ? [...body.items, ...empty] : body.items
}

export async function listGradebookAttempts(id: string, send: typeof apiFetch): Promise<GradebookAttempt[]> {
  const rows = await list(path(id), attempt, send)
  if (rows.length > 5000) invalid()
  return rows
}

export async function savePrivateGradeTable(versionId: string, send: typeof apiFetch): Promise<string> {
  const response = await request(`${path(versionId)}/private-table`, 'POST', send)
  const body: unknown = await response.json()
  if (!record(body, ['tableId']) || !text(body.tableId) || !UUID.test(body.tableId)) invalid()
  return body.tableId
}

export interface GradeColumn {
  id: string
  name: string
  type: 'number' | 'text' | 'formula'
  expression?: string
}
export interface PrivateGradeRow extends GradebookAttempt {
  attemptId: string
  cells: Record<string, string | number | null>
}
export interface PrivateGradeTable {
  courseVersionId: string
  revision: number
  columns: GradeColumn[]
  items: PrivateGradeRow[]
}
export type GradeTableChange =
  | ({ op: 'addColumn' } & Omit<GradeColumn, 'id'>)
  | { op: 'setCell'; columnId: string; attemptId: string; value: number | string | null }
  | { op: 'removeColumn'; columnId: string }

function isColumn(c: unknown): c is GradeColumn {
  const base = ['id', 'name', 'type']
  const valid = (record(c, base) && (c.type === 'text' || c.type === 'number'))
    || (record(c, [...base, 'expression']) && c.type === 'formula' && text(c.expression) && c.expression.length <= 300)
  return valid && text(c.id) && UUID.test(c.id) && text(c.name) && c.name.length <= 40
}

function privateRow(row: unknown, columns: GradeColumn[]): row is PrivateGradeRow {
  if (!row || typeof row !== 'object' || !('attemptId' in row) || !('cells' in row)) return false
  const { attemptId, cells, ...item } = row
  if (!text(attemptId) || !UUID.test(attemptId) || !attempt(item) || !record(cells, columns.map(c => c.id))) return false
  return columns.every(c => {
    const value = cells[c.id]
    return value === null || (c.type === 'text' ? typeof value === 'string' && value.length <= 500 : Number.isFinite(value))
  })
}

export async function readPrivateGradeTable(
  tableId: string, versionId: string, send: typeof apiFetch, edit?: GradeTableChange & { revision: number },
): Promise<PrivateGradeTable> {
  if (!UUID.test(tableId) || !UUID.test(versionId)) throw new ElearningApiError('invalid_id', 400)
  const response = await request(`${BASE}/private-tables/${tableId}`, edit ? 'PATCH' : 'GET', send, edit)
  const table = parseGradeTable(await response.json(), edit?.revision)
  if (table.courseVersionId !== versionId) invalid()
  return table
}

function parseGradeTable(body: unknown, previous?: number): PrivateGradeTable {
  if (!record(body, ['courseVersionId', 'revision', 'columns', 'items']) || !isGradeTableId(body.courseVersionId)
    || !score(body.revision) || !Number.isSafeInteger(body.revision) || (previous !== undefined && body.revision !== previous + 1)
    || !Array.isArray(body.columns) || body.columns.length > 20 || !body.columns.every(isColumn)) invalid()
  const columns = body.columns
  if (new Set(columns.map(c => c.id)).size !== columns.length
    || !Array.isArray(body.items) || body.items.length > 5000 || !body.items.every(row => privateRow(row, columns))
    || new Set(body.items.map(row => row.attemptId)).size !== body.items.length) invalid()
  return { courseVersionId: body.courseVersionId, revision: body.revision, columns, items: body.items }
}

export type GradeTableRole = 'viewer' | 'editor'
export interface GradeTableMember {
  userId: string
  name: string
  department?: string
  role: GradeTableRole
}
export interface SharedGradeTable {
  tableId: string
  courseVersionId: string
  title: string
  version: number
  ownerName: string
  role: GradeTableRole
}

export function gradeTableHeaders(isZh: boolean): string[] {
  return isZh
    ? ['学员', '总分', '结果', '满分', '客观分', '人工分', '次数', '试卷', '交卷时间']
    : ['Learner', 'Score', 'Result', 'Max', 'Auto', 'Manual', 'Attempt', 'Exam', 'Submitted']
}

export function isGradeTableId(id: unknown): id is string {
  return text(id) && UUID.test(id)
}

function isRole(role: unknown): role is GradeTableRole {
  return role === 'viewer' || role === 'editor'
}

function isMember(value: unknown): value is GradeTableMember {
  const keys = ['userId', 'name', 'role']
  return (record(value, keys) || (record(value, [...keys, 'department']) && text(value.department)))
    && text(value.userId) && value.userId.length <= 256
    && text(value.name) && isRole(value.role)
}

export async function gradeTableMembers(
  tableId: string, send: typeof apiFetch, change?: { revision: number; userId: string; role: GradeTableRole | 'revoke' },
): Promise<{ revision: number; members: GradeTableMember[] }> {
  if (!isGradeTableId(tableId) || (change && (!text(change.userId) || change.userId.length > 256
    || (!isRole(change.role) && change.role !== 'revoke')))) throw new ElearningApiError('invalid_input', 400)
  const response = await request(`${BASE}/private-tables/${tableId}/members`, change ? 'PATCH' : 'GET', send, change)
  const body: unknown = await response.json()
  if (!record(body, ['revision', 'members']) || !score(body.revision) || !Number.isSafeInteger(body.revision)
    || !Array.isArray(body.members) || !body.members.every(isMember)
    || new Set(body.members.map(m => m.userId)).size !== body.members.length) invalid()
  if (change) {
    const target = body.members.find(m => m.userId === change.userId)
    if ((body.revision !== change.revision && body.revision !== change.revision + 1)
      || target?.role !== (change.role === 'revoke' ? undefined : change.role)) invalid()
  }
  return { revision: body.revision, members: body.members }
}

const SHARED = '/api/elearning/grade-tables'

export async function listSharedGradeTables(send: typeof apiFetch): Promise<SharedGradeTable[]> {
  const tables = await list(SHARED, (row): row is SharedGradeTable =>
    record(row, ['tableId', 'courseVersionId', 'title', 'version', 'ownerName', 'role'])
    && isGradeTableId(row.tableId) && isGradeTableId(row.courseVersionId)
    && text(row.title) && text(row.ownerName) && isRole(row.role)
    && score(row.version) && Number.isSafeInteger(row.version) && row.version > 0, send)
  if (new Set(tables.map(t => t.tableId)).size !== tables.length) invalid()
  return tables
}

export async function readSharedGradeTable(
  tableId: string, send: typeof apiFetch, edit?: GradeTableChange & { revision: number },
): Promise<{ role: GradeTableRole; table: PrivateGradeTable }> {
  if (!isGradeTableId(tableId) || (edit && edit.op !== 'setCell')) throw new ElearningApiError('invalid_input', 400)
  const response = await request(`${SHARED}/${tableId}`, edit ? 'PATCH' : 'GET', send, edit)
  const body: unknown = await response.json()
  if (!record(body, ['role', 'table']) || !isRole(body.role) || (edit && body.role !== 'editor')) invalid()
  return { role: body.role, table: parseGradeTable(body.table, edit?.revision) }
}

export async function exportGradebook(id: string, send: typeof apiFetch): Promise<Blob> {
  const response = await request(`${path(id)}/export`, 'POST', send)
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (mime !== ELEARNING_ASSESSMENT_XLSX_MIME) invalid()
  const file = await response.blob()
  if (!file.size) invalid()
  return file
}
