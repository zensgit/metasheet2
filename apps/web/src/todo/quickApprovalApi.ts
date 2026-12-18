import { apiFetch } from '../utils/api'

export type Decision = 'approve' | 'reject'
export type Preview = {
  title: string
  commentRequired: 'never' | 'reject_only' | 'always'
  expected: { version: number, definitionId: string, nodeKey: string, entryEpoch: number, assignmentId: string }
}

function approvalPath(id: string): string {
  return `/api/approvals/${encodeURIComponent(id)}/inbox-decision`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmed(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : ''
  return text ? text : null
}

function parsePreview(value: unknown): Preview | null {
  if (!isRecord(value) || !isRecord(value.expected)) return null
  const expected = value.expected
  const title = trimmed(value.title)
  const definitionId = trimmed(expected.definitionId)
  const nodeKey = trimmed(expected.nodeKey)
  const assignmentId = trimmed(expected.assignmentId)
  const commentRequired = value.commentRequired
  const { version, entryEpoch } = expected
  if (!title || !definitionId || !nodeKey || !assignmentId
    || definitionId !== expected.definitionId || nodeKey !== expected.nodeKey || assignmentId !== expected.assignmentId) return null
  if (commentRequired !== 'never' && commentRequired !== 'reject_only' && commentRequired !== 'always') return null
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0
    || typeof entryEpoch !== 'number' || !Number.isSafeInteger(entryEpoch) || entryEpoch < 1) return null
  return { title, commentRequired, expected: { version, definitionId, nodeKey, entryEpoch, assignmentId } }
}

async function request(id: string, guard: () => void, init: RequestInit): Promise<Response | null> {
  guard()
  let response: Response | null = null
  try { response = await apiFetch(approvalPath(id), { ...init, assertSession: guard }) } catch { response = null }
  guard()
  return response
}

async function readJson(response: Response, guard: () => void): Promise<unknown> {
  let body: unknown
  try { body = await response.json() } catch { body = undefined }
  guard()
  return body
}

export async function previewDecision(id: string, guard: () => void): Promise<Preview | null> {
  const response = await request(id, guard, { method: 'GET', cache: 'no-store' })
  if (!response || response.status !== 200) return null
  const body = await readJson(response, guard)
  return parsePreview(body)
}

export async function submitDecision(id: string, body: { action: Decision, comment?: string, expected: Preview['expected'] }, guard: () => void): Promise<'ok' | 'changed' | 'uncertain'> {
  const response = await request(id, guard, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response) return 'uncertain'
  if (response.status !== 200) {
    return [400, 401, 403, 404, 409, 422].includes(response.status) ? 'changed' : 'uncertain'
  }
  const payload = await readJson(response, guard)
  return isRecord(payload) && payload.ok === true ? 'ok' : 'uncertain'
}
