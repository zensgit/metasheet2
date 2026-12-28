import type { apiFetch } from '../utils/api'
import { ElearningApiError } from './elearning'

const BASE = '/api/elearning/onboarding'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface OnboardingCourse {
  courseVersionId: string
  title: string
}

interface OnboardingTiming {
  hireFrom: string
  dueDays: number
}

export interface OnboardingSettings {
  planTitle: string
  certificateKey: string
  additionalCourseVersionIds: string[]
  department: string
  position: string
  workType: string
  reminderDays: number
  extraAttempts: number
}

export interface OnboardingInput extends OnboardingTiming, Partial<OnboardingSettings> {
  courseVersionId: string
}

export interface OnboardingOptions {
  departments: string[]
  positions: string[]
  workTypes: string[]
}

export interface OnboardingMetrics {
  department: string | null
  assigned: number
  completed: number
  attempted: number
  passed: number
}

export interface OnboardingSummary {
  total: OnboardingMetrics
  departments: OnboardingMetrics[]
}

export interface OnboardingRule extends OnboardingTiming, OnboardingCourse {
  planKey?: string
  planTitle?: string | null
  certificateKey?: string | null
  department?: string | null
  position?: string | null
  workType?: string | null
  reminderDays?: number
  extraAttempts?: number
  enabled: boolean
  completionOnly?: boolean
  lastRunAt: string | null
  lastError: string | null
  assignedCount: number
}

export interface OnboardingOverview {
  today: string
  courses: OnboardingCourse[]
  rules: OnboardingRule[]
  creditRuleMissing?: boolean
  options?: OnboardingOptions
  certificates?: { key: string, name: string }[]
  notifications?: { inbox: boolean, dingTalk: boolean }
}

export interface OnboardingPreview {
  eligibleCount: number
  missingHireDateCount: number
  missingLearningAccessCount?: number
  priorAssignmentCount?: number
}

export interface OnboardingRecord {
  userId?: string
  learnerName: string
  assignedAt: string
  deadline: string
  assignmentStatus: 'assigned' | 'revoked'
  courseProgress: 'not_started' | 'in_progress' | 'completed'
  examStatus: 'not_started' | 'started' | 'pending_grading' | 'unpublished' | 'expired' | 'passed' | 'failed' | null
  timedOutAttempts?: number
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
    && (value.completionOnly === undefined || typeof value.completionOnly === 'boolean')
    && (value.planKey === undefined || text(value.planKey))
    && [value.planTitle, value.certificateKey, value.department, value.position, value.workType].every(item => item == null || text(item))
    && (value.reminderDays === undefined || (count(value.reminderDays) && value.reminderDays > 0 && value.reminderDays <= 30))
    && (value.extraAttempts === undefined || (count(value.extraAttempts) && value.extraAttempts <= 3))
    && (value.lastRunAt === null || date(value.lastRunAt))
    && (value.lastError === null || text(value.lastError))
}

function record(value: unknown): value is OnboardingRecord {
  if (!object(value) || !text(value.learnerName) || !date(value.assignedAt) || !date(value.deadline)
    || (value.userId !== undefined && !text(value.userId))
    || (value.completedAt !== null && !date(value.completedAt))
    || (value.assignmentStatus !== 'assigned' && value.assignmentStatus !== 'revoked')
    || (value.timedOutAttempts !== undefined && !count(value.timedOutAttempts))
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
  const { today, courses, rules, notifications, options, certificates, creditRuleMissing } = await request(send, BASE)
  if (!day(today) || !Array.isArray(courses) || !courses.every(course)
    || !Array.isArray(rules) || !rules.every(rule)) invalid()
  const result: OnboardingOverview = { today, courses, rules }
  if (creditRuleMissing !== undefined) {
    if (typeof creditRuleMissing !== 'boolean') invalid()
    result.creditRuleMissing = creditRuleMissing
  }
  if (certificates !== undefined) {
    if (!Array.isArray(certificates) || !certificates.every(item => object(item) && text(item.key) && text(item.name))) invalid()
    result.certificates = certificates
  }
  if (options !== undefined) {
    if (!object(options)) invalid()
    const { departments, positions, workTypes } = options
    if (!Array.isArray(departments) || !departments.every(text) || !Array.isArray(positions)
      || !positions.every(text) || !Array.isArray(workTypes) || !workTypes.every(text)) invalid()
    result.options = { departments, positions, workTypes }
  }
  if (notifications !== undefined) {
    if (!object(notifications) || typeof notifications.inbox !== 'boolean' || typeof notifications.dingTalk !== 'boolean') invalid()
    result.notifications = { inbox: notifications.inbox, dingTalk: notifications.dingTalk }
  }
  return result
}

export async function previewOnboarding(input: OnboardingInput, send: typeof apiFetch): Promise<OnboardingPreview> {
  const { eligibleCount, missingHireDateCount, missingLearningAccessCount, priorAssignmentCount } =
    await request(send, BASE + '/preview', input)
  if (!count(eligibleCount) || !count(missingHireDateCount)
    || (priorAssignmentCount !== undefined && (!count(priorAssignmentCount) || priorAssignmentCount > eligibleCount))
    || (missingLearningAccessCount !== undefined && !count(missingLearningAccessCount))) invalid()
  return { eligibleCount, missingHireDateCount, missingLearningAccessCount, priorAssignmentCount }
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

function metrics(value: unknown): value is OnboardingMetrics {
  return object(value) && (value.department === null || text(value.department))
    && count(value.assigned) && count(value.completed) && value.completed <= value.assigned
    && count(value.attempted) && value.attempted <= value.assigned
    && count(value.passed) && value.passed <= value.attempted
}

export async function getOnboardingSummary(id: string, send: typeof apiFetch): Promise<OnboardingSummary> {
  const { total, departments } = await request(send, versionPath(id) + '/summary')
  if (!metrics(total) || !Array.isArray(departments) || !departments.every(metrics)) invalid()
  return { total, departments }
}

export async function setOnboardingWorkType(userId: string, workType: string, send: typeof apiFetch): Promise<void> {
  if ((await request(send, BASE + '/work-type', { userId, workType })).ok !== true) invalid()
}
