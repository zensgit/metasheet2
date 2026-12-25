import type { apiFetch } from '../utils/api'
import { ElearningApiError } from './elearning'

const BASE = '/api/elearning/onboarding'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface OnboardingCourse {
  courseVersionId: string
  title: string
}

export interface OnboardingInput {
  courseVersionId: string
  hireFrom: string
  dueDays: number
}

export interface OnboardingRule extends OnboardingInput, OnboardingCourse {
  enabled: boolean
  lastRunAt: string | null
  lastError: string | null
  assignedCount: number
}

export interface OnboardingOverview {
  today: string
  courses: OnboardingCourse[]
  rules: OnboardingRule[]
  notifications?: { inbox: boolean, dingTalk: boolean }
}

export interface OnboardingPreview {
  eligibleCount: number
  missingHireDateCount: number
}

export interface OnboardingRecord {
  learnerName: string
  assignedAt: string
  deadline: string
  assignmentStatus: 'assigned' | 'revoked'
  courseProgress: 'not_started' | 'in_progress' | 'completed'
  examStatus: 'not_started' | 'started' | 'pending_grading' | 'unpublished' | 'expired' | 'passed' | 'failed' | null
  score: number | null
  maxScore: number | null
  completedAt: string | null
}

function invalid(): never {
  throw new ElearningApiError('invalid_response', 200)
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function date(value: unknown): boolean {
  return text(value) && Number.isFinite(Date.parse(value))
}

function day(value: unknown): value is string {
  return text(value) && /^\d{4}-\d{2}-\d{2}$/.test(value) && date(value)
    && new Date(value).toISOString().slice(0, 10) === value
}

function course(value: unknown): value is OnboardingCourse {
  return object(value) && text(value.courseVersionId) && UUID.test(value.courseVersionId) && text(value.title)
}

function rule(value: unknown): value is OnboardingRule {
  return object(value) && course(value) && day(value.hireFrom)
    && count(value.dueDays) && value.dueDays >= 1 && value.dueDays <= 365
    && typeof value.enabled === 'boolean' && count(value.assignedCount)
    && (value.lastRunAt === null || date(value.lastRunAt))
    && (value.lastError === null || text(value.lastError))
}

function record(value: unknown): value is OnboardingRecord {
  if (!object(value) || !text(value.learnerName) || !date(value.assignedAt) || !date(value.deadline)
    || (value.completedAt !== null && !date(value.completedAt))
    || (value.assignmentStatus !== 'assigned' && value.assignmentStatus !== 'revoked')
    || (!text(value.courseProgress) || !['not_started', 'in_progress', 'completed'].includes(value.courseProgress))
    || (value.examStatus !== null && (!text(value.examStatus)
      || !['not_started', 'started', 'pending_grading', 'unpublished', 'expired', 'passed', 'failed'].includes(value.examStatus)))) return false
  return [value.score, value.maxScore].every(item => item === null || (typeof item === 'number' && Number.isFinite(item)))
}

function versionPath(id: string): string {
  if (!UUID.test(id)) throw new ElearningApiError('invalid_course_version', 400)
  return BASE + '/' + id
}

async function request(send: typeof apiFetch, path: string, body?: object) {
  const response = await send(path, {
    cache: 'no-store',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method: 'GET' }),
  })
  const payload: unknown = await response.json().catch(() => null)
  if (response.status !== 200) {
    const code = object(payload) && text(payload.error) ? payload.error : 'request_failed'
    throw new ElearningApiError(code, response.status)
  }
  if (!object(payload)) invalid()
  return payload
}

export async function getOnboardingOverview(send: typeof apiFetch): Promise<OnboardingOverview> {
  const { today, courses, rules, notifications } = await request(send, BASE)
  if (!day(today) || !Array.isArray(courses) || !courses.every(course)
    || !Array.isArray(rules) || !rules.every(rule)) invalid()
  if (notifications === undefined) return { today, courses, rules }
  if (!object(notifications) || typeof notifications.inbox !== 'boolean' || typeof notifications.dingTalk !== 'boolean') invalid()
  return { today, courses, rules, notifications: { inbox: notifications.inbox, dingTalk: notifications.dingTalk } }
}

export async function previewOnboarding(input: OnboardingInput, send: typeof apiFetch): Promise<OnboardingPreview> {
  const { eligibleCount, missingHireDateCount } = await request(send, BASE + '/preview', input)
  if (!count(eligibleCount) || !count(missingHireDateCount)) invalid()
  return { eligibleCount, missingHireDateCount }
}

export async function createOnboardingRule(input: OnboardingInput, send: typeof apiFetch): Promise<void> {
  if ((await request(send, BASE, input)).ok !== true) invalid()
}

export async function setOnboardingRuleState(id: string, enabled: boolean, send: typeof apiFetch): Promise<void> {
  if ((await request(send, versionPath(id) + '/state', { enabled })).ok !== true) invalid()
}

export async function runOnboardingRule(id: string, send: typeof apiFetch): Promise<number> {
  const { assignedCount } = await request(send, versionPath(id) + '/run', {})
  if (!count(assignedCount)) invalid()
  return assignedCount
}

export async function getOnboardingRecords(id: string, offset: number, send: typeof apiFetch): Promise<{ rows: OnboardingRecord[], hasMore: boolean }> {
  const { rows, hasMore } = await request(send, versionPath(id) + '/records?offset=' + offset)
  if (!Array.isArray(rows) || !rows.every(record) || typeof hasMore !== 'boolean'
    || (hasMore && rows.length === 0)) invalid()
  return { rows, hasMore }
}
