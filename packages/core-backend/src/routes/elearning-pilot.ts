/**
 * E-learning HTTP surface: scope, assignment, watch, playback ticket, exams,
 * composite course publish, and learner available-course list.
 *
 * Unmounted factory. Registers nothing unless master+CONTENT are exact 'true'.
 * Every route rechecks its independent capability flags. Identity,
 * authoritative org, then RBAC run before JSON/service. Learner/actor/org are injected —
 * never taken from the client. Publish uses a dedicated 1 MiB JSON parser and exam
 * answer save/submit use a dedicated 8 MiB parser; bodies just over those limits get
 * a values-free 413. Other JSON routes stay at 16 KiB. Learner GET has no JSON parser.
 * Errors are values-free. Ticket/exam JSON never includes storage keys or paper secrets.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { json, Router } from 'express'

import {
  isElearningAssignmentSurfaceEnabled,
  isElearningContentSurfaceEnabled,
  isElearningExamSurfaceEnabled,
  isElearningWatchSurfaceEnabled,
  isElearningWatchChallengeSurfaceEnabled,
} from '../elearning/feature-flags'
import {
  createElearningAdminAccessRouter,
  isElearningGlobalAdminRequest,
} from './elearning-admin-access'
import { createElearningAssessmentAdminRouter } from './elearning-assessment-admin'
import { createElearningGradebookRouter } from './elearning-gradebook'
import { createElearningManualGradingReadRouter } from './elearning-manual-grading-read'
import { createElearningManualGradingRouter } from './elearning-manual-grading'
import type { ElearningAdminAccessDb } from '../services/elearning-admin-access'
import type { ElearningAssessmentCatalogDb } from '../services/elearning-assessment-catalog'
import {
  ElearningCoursePublishError,
  publishElearningCourse,
  type ElearningCoursePublishDb,
  type ElearningCoursePublishErrorCode,
  type PublishElearningCourseInput,
} from '../services/elearning-course-publish'
import {
  ElearningTrainingPlanError,
  getElearningTrainingPlan,
  publishElearningTrainingPlan,
  type ElearningTrainingPlanDb,
  type ElearningTrainingPlanErrorCode,
  type PublishElearningTrainingPlanInput,
} from '../services/elearning-training-plan'
import {
  ElearningTrainingPlanAssignmentError,
  type ElearningTrainingPlanAssignmentDb,
  type ElearningTrainingPlanAssignmentErrorCode,
} from '../services/elearning-training-plan-assignment'
import {
  ElearningTrainingPlanRevocationError,
  type ElearningTrainingPlanRevocationDb,
  type ElearningTrainingPlanRevocationErrorCode,
} from '../services/elearning-training-plan-revocation'
import {
  ElearningBatchAssignmentError,
  type ElearningBatchAssignmentDb,
  type ElearningBatchAssignmentErrorCode,
} from '../services/elearning-batch-assignment'
import {
  ElearningAssignmentLifecycleError,
  type ElearningAssignmentLifecycleDb,
  type ElearningAssignmentLifecycleErrorCode,
} from '../services/elearning-assignment-lifecycle'
import {
  ElearningDirectAssignmentError,
  type ElearningDirectAssignmentDb,
  type ElearningDirectAssignmentErrorCode,
} from '../services/elearning-direct-assignment'
import {
  ElearningExamError,
  saveElearningExamAnswers,
  startElearningExam,
  submitElearningExam,
  type ElearningExamDb,
  type ElearningExamErrorCode,
} from '../services/elearning-exam'
import { getElearningExamReview } from '../services/elearning-exam-review'
import type { ElearningPaperExamDb } from '../services/elearning-paper-exam'
import type {
  submitElearningManualGrade,
  ElearningManualGradingDb,
} from '../services/elearning-manual-grading'
import type {
  getElearningManualGradingDetail,
  listElearningManualGradingQueue,
  ElearningManualGradingReadDb,
} from '../services/elearning-manual-grading-read'
import {
  ElearningLearnerCoursesError,
  ELEARNING_LEARNER_COURSES_LIMIT,
  listElearningLearnerCoursePage,
  type listElearningLearnerCourses,
  type ElearningLearnerCoursesDb,
  type ElearningLearnerCoursesErrorCode,
} from '../services/elearning-learner-courses'
import {
  ELEARNING_MEDIA_PLAYBACK_SECRET_ENV,
  ElearningPlaybackError,
  issueElearningMediaPlaybackTicket,
  type ElearningPlaybackErrorCode,
  type ElearningPlaybackDb,
} from '../services/elearning-media-playback'
import { parseElearningSearchParams, readElearningSearchQuery } from './elearning-content'
import {
  ElearningScopeError,
  type ElearningScopeDb,
  type ElearningScopeErrorCode,
} from '../services/elearning-scope'
import {
  assignElearningBatchAuthorized,
  assignElearningDirectAuthorized,
  assignElearningTrainingPlanAuthorized,
  listElearningAssignmentProgressAuthorized,
  getElearningCourseScopeAuthorized,
  listElearningScopeCourses,
  searchElearningCourseScopeAssignees,
  searchElearningCourseScopeOptions,
  revokeElearningAssignmentMemberAuthorized,
  revokeElearningTrainingPlanAssignmentAuthorized,
  setElearningCourseScopeAuthorized,
  type ElearningAdminOperationDb,
} from '../services/elearning-admin-operations'
import {
  ElearningAdminAccessError,
  type ElearningAdminAccessErrorCode,
} from '../services/elearning-admin-access'
import {
  ElearningWatchError,
  acknowledgeElearningWatchChallenge,
  recordElearningHeartbeat,
  startElearningWatch,
  type ElearningWatchDb,
  type ElearningWatchErrorCode,
} from '../services/elearning-watch-progress'

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ASSIGN_KEYS = new Set([
  'targetUserId',
  'courseVersionId',
  'sourceKey',
  'deadline',
])
const BATCH_ASSIGN_KEYS = new Set([
  'courseVersionId',
  'sourceKey',
  'deadline',
  'rules',
])
const HEARTBEAT_KEYS = new Set(['sequence', 'positionMs', 'playing'])
const WATCH_CHALLENGE_ACK_KEYS = new Set(['requestId', 'selections'])
const SUBMIT_KEYS = new Set(['answers'])
const PUBLISH_KEYS = new Set([
  'existingExamId',
  'requestId',
  'title',
  'mediaId',
  'passScore',
  'maxAttempts',
  'questions',
])
const SCOPE_KEYS = new Set(['reason', 'rules', 'expectedRevision'])
const REVOKE_KEYS = new Set(['reason'])
const TRAINING_PLAN_PUBLISH_KEYS = new Set(['requestId', 'title', 'items'])
const TRAINING_PLAN_ASSIGN_KEYS = new Set(['sourceKey', 'deadline', 'rules'])
const EMPTY_KEYS = new Set<string>()

const ASSIGNMENT_STATUS: Record<ElearningDirectAssignmentErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  target_unavailable: 409,
  course_unavailable: 409,
  conflict: 409,
  unavailable: 503,
}

const BATCH_ASSIGNMENT_STATUS: Record<ElearningBatchAssignmentErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  course_unavailable: 409,
  subject_not_found: 422,
  unsupported_subject: 422,
  empty_audience: 422,
  audience_too_large: 422,
  conflict: 409,
  unavailable: 503,
}

const WATCH_STATUS: Record<ElearningWatchErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  assignment_unavailable: 403,
  course_withdrawn: 409,
  unsupported_item: 400,
  unsupported_policy: 400,
  conflict: 409,
  sequence_gap: 409,
  session_inactive: 409,
  challenge_mismatch: 409,
  challenge_incorrect: 409,
  challenge_stale: 409,
  unavailable: 503,
}

const PLAYBACK_STATUS: Record<ElearningPlaybackErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  assignment_unavailable: 403,
  course_withdrawn: 409,
  unsupported_item: 400,
  unavailable: 503,
  invalid_token: 401,
  token_expired: 401,
  invalid_range: 400,
  unsatisfiable_range: 416,
}

const EXAM_STATUS: Record<ElearningExamErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  assignment_unavailable: 403,
  course_withdrawn: 409,
  unsupported_item: 400,
  prerequisite_incomplete: 409,
  max_attempts: 409,
  exam_not_open: 409,
  exam_closed: 409,
  attempt_expired: 409,
  review_unavailable: 409,
  conflict: 409,
  unavailable: 503,
}

const PUBLISH_STATUS: Record<ElearningCoursePublishErrorCode, number> = {
  invalid_input: 400,
  media_unavailable: 409,
  exam_unavailable: 409,
  conflict: 409,
  unavailable: 503,
}

const LEARNER_STATUS: Record<ElearningLearnerCoursesErrorCode, number> = {
  invalid_input: 400,
  unavailable: 503,
}

const SCOPE_STATUS: Record<ElearningScopeErrorCode, number> = {
  scope_conflict: 409,
  scope_busy: 409,
  invalid_input: 400,
  not_found: 404,
  subject_not_found: 404,
  unsupported_subject: 422,
  unavailable: 503,
}

const LIFECYCLE_STATUS: Record<ElearningAssignmentLifecycleErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
}

const TRAINING_PLAN_STATUS: Record<ElearningTrainingPlanErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  course_unavailable: 409,
  conflict: 409,
  unavailable: 503,
}

const TRAINING_PLAN_ASSIGNMENT_STATUS: Record<
  ElearningTrainingPlanAssignmentErrorCode,
  number
> = {
  invalid_input: 400,
  not_found: 404,
  plan_unavailable: 409,
  course_unavailable: 409,
  subject_not_found: 422,
  unsupported_subject: 422,
  empty_audience: 422,
  audience_too_large: 422,
  conflict: 409,
  unavailable: 503,
}

const TRAINING_PLAN_REVOCATION_STATUS: Record<
  ElearningTrainingPlanRevocationErrorCode,
  number
> = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
}

const ADMIN_ACCESS_STATUS: Record<ElearningAdminAccessErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  forbidden: 403,
  scope_required: 403,
  target_out_of_scope: 403,
  unavailable: 503,
}

const jsonParser = json({ limit: 16 * 1024 })
const publishJsonParser = json({ limit: 1024 * 1024 })
export const ELEARNING_EXAM_ANSWERS_JSON_LIMIT_BYTES = 8 * 1024 * 1024
const examAnswersJsonParser = json({
  limit: ELEARNING_EXAM_ANSWERS_JSON_LIMIT_BYTES,
})

export interface ElearningPilotRouteDeps {
  db: ElearningDirectAssignmentDb &
    ElearningBatchAssignmentDb &
    ElearningWatchDb &
    ElearningPlaybackDb &
    ElearningExamDb &
    ElearningCoursePublishDb &
    ElearningLearnerCoursesDb &
    ElearningScopeDb &
    ElearningAssignmentLifecycleDb &
    ElearningTrainingPlanDb &
    ElearningTrainingPlanAssignmentDb &
    ElearningTrainingPlanRevocationDb &
    ElearningAdminAccessDb &
    ElearningAdminOperationDb &
    ElearningAssessmentCatalogDb &
    ElearningPaperExamDb &
    ElearningManualGradingDb &
    ElearningManualGradingReadDb
  viewerId(req: Request): string | null
  orgId(req: Request): string | null
  /** Production wiring: rbacGuard('elearning','admin'). Injected in tests. */
  adminGuard: RequestHandler
  /** Production wiring: rbacGuardAny(['elearning:read', 'elearning:write', 'elearning:admin']). Injected in tests. */
  readGuard: RequestHandler
  /** Production wiring: rbacGuardAny(['elearning:write', 'elearning:admin']). */
  writeGuard?: RequestHandler
  /** Production wiring: rbacGuardAny(['elearning:grade', 'elearning:admin']). */
  gradeGuard?: RequestHandler
  isGlobalAdmin?(req: Request): boolean
  env?: NodeJS.ProcessEnv
  assignElearningDirect?: typeof assignElearningDirectAuthorized
  assignElearningBatch?: typeof assignElearningBatchAuthorized
  listElearningAssignmentProgress?: typeof listElearningAssignmentProgressAuthorized
  revokeElearningAssignmentMember?: typeof revokeElearningAssignmentMemberAuthorized
  publishElearningTrainingPlan?: typeof publishElearningTrainingPlan
  getElearningTrainingPlan?: typeof getElearningTrainingPlan
  assignElearningTrainingPlan?: typeof assignElearningTrainingPlanAuthorized
  revokeElearningTrainingPlanAssignment?:
    typeof revokeElearningTrainingPlanAssignmentAuthorized
  startElearningWatch?: typeof startElearningWatch
  recordElearningHeartbeat?: typeof recordElearningHeartbeat
  acknowledgeElearningWatchChallenge?: typeof acknowledgeElearningWatchChallenge
  issueElearningMediaPlaybackTicket?: typeof issueElearningMediaPlaybackTicket
  startElearningExam?: typeof startElearningExam
  saveElearningExamAnswers?: typeof saveElearningExamAnswers
  submitElearningExam?: typeof submitElearningExam
  getElearningExamReview?: typeof getElearningExamReview
  publishElearningCourse?: typeof publishElearningCourse
  listElearningLearnerCourses?: typeof listElearningLearnerCourses
  listElearningScopeCourses?: typeof listElearningScopeCourses
  searchElearningCourseScopeOptions?: typeof searchElearningCourseScopeOptions
  getElearningCourseScope?: typeof getElearningCourseScopeAuthorized
  setElearningCourseScope?: typeof setElearningCourseScopeAuthorized
  createElearningQuestionBank?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['createElearningQuestionBank']
  listElearningReusableExams?: Parameters<typeof createElearningAssessmentAdminRouter>[0]['listElearningReusableExams']
  listElearningQuestionBanks?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['listElearningQuestionBanks']
  listElearningBankQuestions?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['listElearningBankQuestions']
  createElearningBankQuestion?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['createElearningBankQuestion']
  importElearningBankQuestions?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['importElearningBankQuestions']
  parseElearningQuestionWorkbook?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['parseElearningQuestionWorkbook']
  appendElearningQuestionRevision?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['appendElearningQuestionRevision']
  publishElearningFixedPaper?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['publishElearningFixedPaper']
  publishElearningPaperExam?: Parameters<
    typeof createElearningAssessmentAdminRouter
  >[0]['publishElearningPaperExam']
  submitElearningManualGrade?: typeof submitElearningManualGrade
  listElearningManualGradingQueue?: typeof listElearningManualGradingQueue
  getElearningManualGradingDetail?: typeof getElearningManualGradingDetail
}

function envOf(deps: ElearningPilotRouteDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env
}

function parseJson(req: Request, res: Response, next: NextFunction): void {
  jsonParser(req, res, (error?: unknown) => {
    if (!error) return next()
    res.status(400).json({ error: 'invalid_input' })
  })
}

function parsePublishJson(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  publishJsonParser(req, res, (error?: unknown) => {
    if (!error) return next()
    if (!req.readableEnded) req.resume()
    const parseError = error as { status?: unknown; type?: unknown }
    if (parseError.status === 413 || parseError.type === 'entity.too.large') {
      res.status(413).json({ error: 'payload_too_large' })
      return
    }
    res.status(400).json({ error: 'invalid_input' })
  })
}

function parseExamAnswersJson(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  examAnswersJsonParser(req, res, (error?: unknown) => {
    if (!error) return next()
    if (!req.readableEnded) req.resume()
    const parseError = error as { status?: unknown; type?: unknown }
    if (parseError.status === 413 || parseError.type === 'entity.too.large') {
      res.status(413).json({ error: 'payload_too_large' })
      return
    }
    res.status(400).json({ error: 'invalid_input' })
  })
}

function readObject(body: unknown): Record<string, unknown> | null {
  if (body === undefined) return {}
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  return body as Record<string, unknown>
}

function rejectUnknownKeys(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(body).some((key) => !allowed.has(key))
}

function readRequiredString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.trim() === '') return null
  return value
}

function readUuid(value: unknown): string | null {
  if (typeof value !== 'string' || !UUID_RE.test(value)) return null
  return value
}

function uuidParam(req: Request, name: string): string | null {
  const value = (req.params as Record<string, unknown>)[name]
  return readUuid(value)
}

function readQueryValue(
  query: Request['query'],
  name: string,
): string | undefined | null {
  if (!Object.prototype.hasOwnProperty.call(query, name)) return undefined
  const value = query[name]
  if (typeof value !== 'string') return null
  return value
}

function invalid(res: Response): void {
  res.status(400).json({ error: 'invalid_input' })
}

function sendAdminAccessError(res: Response, error: unknown): boolean {
  if (!(error instanceof ElearningAdminAccessError)) return false
  res.status(ADMIN_ACCESS_STATUS[error.code]).json({ error: error.code })
  return true
}

export function createElearningPilotRouter(
  deps: ElearningPilotRouteDeps,
): Router | null {
  if (!isElearningContentSurfaceEnabled(envOf(deps))) return null

  const assignDirect = deps.assignElearningDirect ?? assignElearningDirectAuthorized
  const assignBatch = deps.assignElearningBatch ?? assignElearningBatchAuthorized
  const listProgress =
    deps.listElearningAssignmentProgress
    ?? listElearningAssignmentProgressAuthorized
  const revokeMember =
    deps.revokeElearningAssignmentMember
    ?? revokeElearningAssignmentMemberAuthorized
  const publishTrainingPlan =
    deps.publishElearningTrainingPlan ?? publishElearningTrainingPlan
  const getTrainingPlan =
    deps.getElearningTrainingPlan ?? getElearningTrainingPlan
  const assignTrainingPlan =
    deps.assignElearningTrainingPlan ?? assignElearningTrainingPlanAuthorized
  const revokeTrainingPlanAssignment =
    deps.revokeElearningTrainingPlanAssignment
    ?? revokeElearningTrainingPlanAssignmentAuthorized
  const startWatch = deps.startElearningWatch ?? startElearningWatch
  const heartbeat = deps.recordElearningHeartbeat ?? recordElearningHeartbeat
  const acknowledgeChallenge =
    deps.acknowledgeElearningWatchChallenge ?? acknowledgeElearningWatchChallenge
  const issuePlayback = deps.issueElearningMediaPlaybackTicket ?? issueElearningMediaPlaybackTicket
  const startExam = deps.startElearningExam ?? startElearningExam
  const saveExamAnswers = deps.saveElearningExamAnswers ?? saveElearningExamAnswers
  const submitExam = deps.submitElearningExam ?? submitElearningExam
  const reviewExam = deps.getElearningExamReview ?? getElearningExamReview
  const publishCourse = deps.publishElearningCourse ?? publishElearningCourse
  const setCourseScope =
    deps.setElearningCourseScope ?? setElearningCourseScopeAuthorized
  const writeGuard = deps.writeGuard ?? deps.adminGuard
  const gradeGuard = deps.gradeGuard ?? deps.adminGuard
  const isGlobalAdmin = deps.isGlobalAdmin ?? isElearningGlobalAdminRequest
  const router = Router()
  const adminAccessRouter = createElearningAdminAccessRouter({
    db: deps.db,
    env: deps.env,
    adminGuard: deps.adminGuard,
    writeGuard,
    viewerId: deps.viewerId,
    orgId: deps.orgId,
    isGlobalAdmin,
  })
  if (adminAccessRouter) router.use(adminAccessRouter)
  const assessmentAdminRouter = createElearningAssessmentAdminRouter({
    db: deps.db,
    env: deps.env,
    adminGuard: deps.adminGuard,
    viewerId: deps.viewerId,
    orgId: deps.orgId,
    listElearningQuestionBanks: deps.listElearningQuestionBanks,
    listElearningReusableExams: deps.listElearningReusableExams,
    listElearningBankQuestions: deps.listElearningBankQuestions,
    createElearningQuestionBank: deps.createElearningQuestionBank,
    createElearningBankQuestion: deps.createElearningBankQuestion,
    importElearningBankQuestions: deps.importElearningBankQuestions,
    parseElearningQuestionWorkbook: deps.parseElearningQuestionWorkbook,
    appendElearningQuestionRevision: deps.appendElearningQuestionRevision,
    publishElearningFixedPaper: deps.publishElearningFixedPaper,
    publishElearningPaperExam: deps.publishElearningPaperExam,
  })
  if (assessmentAdminRouter) router.use(assessmentAdminRouter)
  const manualGradingRouter = createElearningManualGradingRouter({
    db: deps.db,
    env: deps.env,
    gradeGuard,
    viewerId: deps.viewerId,
    orgId: deps.orgId,
    isGlobalAdmin,
    submitElearningManualGrade: deps.submitElearningManualGrade,
  })
  if (manualGradingRouter) router.use(manualGradingRouter)
  const manualGradingReadRouter = createElearningManualGradingReadRouter({
    db: deps.db,
    env: deps.env,
    gradeGuard,
    viewerId: deps.viewerId,
    orgId: deps.orgId,
    isGlobalAdmin,
    listElearningManualGradingQueue: deps.listElearningManualGradingQueue,
    getElearningManualGradingDetail: deps.getElearningManualGradingDetail,
  })
  if (manualGradingReadRouter) router.use(manualGradingReadRouter)
  const gradebookRouter = createElearningGradebookRouter({ ...deps, isGlobalAdmin })
  if (gradebookRouter) router.use(gradebookRouter)

  const asyncHandler =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response): void => {
      void fn(req, res).catch(() => {
        if (!res.headersSent) res.status(500).json({ error: 'internal_error' })
      })
    }

  const requireWatchFlags = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!isElearningWatchSurfaceEnabled(envOf(deps))) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    next()
  }

  const requireWatchChallengeFlags = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!isElearningWatchChallengeSurfaceEnabled(envOf(deps))) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    next()
  }

  const requireContentFlags = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!isElearningContentSurfaceEnabled(envOf(deps))) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    next()
  }

  const requireAssignmentFlags = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!isElearningAssignmentSurfaceEnabled(envOf(deps))) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    next()
  }

  const requireExamFlags = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!isElearningExamSurfaceEnabled(envOf(deps))) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    next()
  }

  const requireIdentity = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!deps.viewerId(req)) {
      res.status(401).json({ error: 'unauthenticated' })
      return
    }
    next()
  }

  const requireOrg = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!deps.orgId(req)) {
      res.status(403).json({ error: 'ORG_CONTEXT_REQUIRED' })
      return
    }
    next()
  }

  const gate = (
    guard: RequestHandler,
    surface: 'content' | 'assignment' | 'watch' | 'challenge' | 'exam' = 'watch',
    parser: RequestHandler | null = parseJson,
  ): RequestHandler[] => [
    surface === 'content'
      ? requireContentFlags
      : surface === 'assignment'
        ? requireAssignmentFlags
        : surface === 'exam'
          ? requireExamFlags
          : surface === 'challenge'
            ? requireWatchChallengeFlags
          : requireWatchFlags,
    requireIdentity,
    requireOrg,
    guard,
    ...(parser ? [parser] : []),
  ]

  const recheck = (
    req: Request,
    res: Response,
    surface: 'content' | 'assignment' | 'watch' | 'challenge' | 'exam' = 'watch',
  ): { actorId: string; orgId: string } | null => {
    const enabled =
      surface === 'content'
        ? isElearningContentSurfaceEnabled(envOf(deps))
        : surface === 'assignment'
          ? isElearningAssignmentSurfaceEnabled(envOf(deps))
          : surface === 'exam'
            ? isElearningExamSurfaceEnabled(envOf(deps))
            : surface === 'challenge'
              ? isElearningWatchChallengeSurfaceEnabled(envOf(deps))
            : isElearningWatchSurfaceEnabled(envOf(deps))
    if (!enabled) {
      res.status(404).json({ error: 'not_found' })
      return null
    }
    const actorId = deps.viewerId(req)
    if (!actorId) {
      res.status(401).json({ error: 'unauthenticated' })
      return null
    }
    const orgId = deps.orgId(req)
    if (!orgId) {
      res.status(403).json({ error: 'ORG_CONTEXT_REQUIRED' })
      return null
    }
    return { actorId, orgId }
  }

  router.post(
    '/api/elearning/assignments/direct',
    ...gate(writeGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const body = readObject(req.body)
      if (!body || rejectUnknownKeys(body, ASSIGN_KEYS)) {
        invalid(res)
        return
      }
      const targetUserId = readRequiredString(body.targetUserId)
      const courseVersionId = readUuid(body.courseVersionId)
      const sourceKey = readRequiredString(body.sourceKey)
      if (!targetUserId || !courseVersionId || !sourceKey) {
        invalid(res)
        return
      }
      let deadline: string | null | undefined
      if (Object.prototype.hasOwnProperty.call(body, 'deadline')) {
        const rawDeadline = body.deadline
        if (typeof rawDeadline === 'string') {
          deadline = rawDeadline
        } else if (rawDeadline === null) {
          deadline = null
        } else {
          invalid(res)
          return
        }
      }
      try {
        const result = await assignDirect(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          targetUserId,
          courseVersionId,
          sourceKey,
          deadline,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(201).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningDirectAssignmentError) {
          res.status(ASSIGNMENT_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/assignments/batch',
    ...gate(writeGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const body = readObject(req.body)
      if (
        !body
        || rejectUnknownKeys(body, BATCH_ASSIGN_KEYS)
        || !Object.prototype.hasOwnProperty.call(body, 'rules')
      ) {
        invalid(res)
        return
      }
      const courseVersionId = readUuid(body.courseVersionId)
      const sourceKey = readRequiredString(body.sourceKey)
      if (!courseVersionId || !sourceKey) {
        invalid(res)
        return
      }
      let deadline: string | null | undefined
      if (Object.prototype.hasOwnProperty.call(body, 'deadline')) {
        const rawDeadline = body.deadline
        if (typeof rawDeadline === 'string') {
          deadline = rawDeadline
        } else if (rawDeadline === null) {
          deadline = null
        } else {
          invalid(res)
          return
        }
      }
      try {
        const result = await assignBatch(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          courseVersionId,
          sourceKey,
          deadline,
          rules: body.rules,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(201).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningBatchAssignmentError) {
          res.status(BATCH_ASSIGNMENT_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.get(
    '/api/elearning/assignments/:assignmentId',
    ...gate(writeGuard, 'assignment', null),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const assignmentId = uuidParam(req, 'assignmentId')
      if (!assignmentId) {
        invalid(res)
        return
      }
      const rawCursor = readQueryValue(req.query, 'cursor')
      if (rawCursor === null) {
        invalid(res)
        return
      }
      let cursor: string | undefined
      if (rawCursor !== undefined) {
        const parsed = readUuid(rawCursor)
        if (!parsed) {
          invalid(res)
          return
        }
        cursor = parsed
      }
      const rawLimit = readQueryValue(req.query, 'limit')
      if (rawLimit === null) {
        invalid(res)
        return
      }
      let limit: number | undefined
      if (rawLimit !== undefined) {
        if (!/^[1-9]\d*$/.test(rawLimit)) {
          invalid(res)
          return
        }
        const parsed = Number(rawLimit)
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
          invalid(res)
          return
        }
        limit = parsed
      }
      try {
        const result = await listProgress(deps.db, {
          orgId: ctx.orgId,
          assignmentId,
          cursor,
          limit,
          actorId: ctx.actorId,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(200).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningAssignmentLifecycleError) {
          res.status(LIFECYCLE_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.put(
    '/api/elearning/assignments/:assignmentId/members/:memberId/revocation',
    ...gate(writeGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const assignmentId = uuidParam(req, 'assignmentId')
      const memberId = uuidParam(req, 'memberId')
      const body = readObject(req.body)
      if (
        !assignmentId
        || !memberId
        || !body
        || rejectUnknownKeys(body, REVOKE_KEYS)
        || !Object.prototype.hasOwnProperty.call(body, 'reason')
      ) {
        invalid(res)
        return
      }
      if (typeof body.reason !== 'string') {
        invalid(res)
        return
      }
      try {
        const result = await revokeMember(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          assignmentId,
          memberId,
          reason: body.reason,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(200).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningAssignmentLifecycleError) {
          res.status(LIFECYCLE_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/training-plans/publish',
    ...gate(deps.adminGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const body = readObject(req.body)
      if (!body || rejectUnknownKeys(body, TRAINING_PLAN_PUBLISH_KEYS)) {
        invalid(res)
        return
      }
      try {
        const result = await publishTrainingPlan(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          requestId: body.requestId,
          title: body.title,
          items: body.items,
        } as PublishElearningTrainingPlanInput)
        res.status(201).json(result)
      } catch (error) {
        if (error instanceof ElearningTrainingPlanError) {
          res.status(TRAINING_PLAN_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/training-plans/:planId/assign',
    ...gate(writeGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const planId = uuidParam(req, 'planId')
      const body = readObject(req.body)
      if (
        !planId
        || !body
        || rejectUnknownKeys(body, TRAINING_PLAN_ASSIGN_KEYS)
        || !Object.prototype.hasOwnProperty.call(body, 'rules')
      ) {
        invalid(res)
        return
      }
      const sourceKey = readRequiredString(body.sourceKey)
      if (!sourceKey) {
        invalid(res)
        return
      }
      let deadline: string | null | undefined
      if (Object.prototype.hasOwnProperty.call(body, 'deadline')) {
        if (typeof body.deadline === 'string') {
          deadline = body.deadline
        } else if (body.deadline === null) {
          deadline = null
        } else {
          invalid(res)
          return
        }
      }
      try {
        const result = await assignTrainingPlan(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          planId,
          sourceKey,
          deadline,
          rules: body.rules,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(201).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningTrainingPlanAssignmentError) {
          res.status(TRAINING_PLAN_ASSIGNMENT_STATUS[error.code]).json({
            error: error.code,
          })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.put(
    '/api/elearning/training-plan-assignments/:planAssignmentId/revocation',
    ...gate(writeGuard, 'assignment'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const planAssignmentId = uuidParam(req, 'planAssignmentId')
      const body = readObject(req.body)
      if (
        !planAssignmentId
        || !body
        || rejectUnknownKeys(body, REVOKE_KEYS)
        || !Object.prototype.hasOwnProperty.call(body, 'reason')
        || typeof body.reason !== 'string'
      ) {
        invalid(res)
        return
      }
      try {
        const result = await revokeTrainingPlanAssignment(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          planAssignmentId,
          reason: body.reason,
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(200).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningTrainingPlanRevocationError) {
          res.status(TRAINING_PLAN_REVOCATION_STATUS[error.code]).json({
            error: error.code,
          })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.get(
    '/api/elearning/training-plans/:planId',
    ...gate(deps.adminGuard, 'assignment', null),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'assignment')
      if (!ctx) return
      const planId = uuidParam(req, 'planId')
      if (!planId) {
        invalid(res)
        return
      }
      try {
        const result = await getTrainingPlan(deps.db, {
          orgId: ctx.orgId,
          planId,
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningTrainingPlanError) {
          res.status(TRAINING_PLAN_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.get(
    '/api/elearning/admin/scope-courses',
    ...gate(writeGuard, 'content', null),
    asyncHandler(async (req, res) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const search = readElearningSearchQuery(req)
      if (!search) return invalid(res)
      const list = deps.listElearningScopeCourses ?? listElearningScopeCourses
      const result = await list(deps.db, { ...ctx, ...search, isGlobalAdmin: isGlobalAdmin(req) })
      res.json(result)
    }),
  )

  router.get(
    '/api/elearning/courses/:courseId/scope/options',
    ...gate(writeGuard, 'content', null),
    asyncHandler(async (req, res) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const courseId = uuidParam(req, 'courseId')
      const { type, offset, ...params } = req.query
      if (offset !== undefined && (typeof offset !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(offset) || !Number.isSafeInteger(Number(offset)))) return invalid(res)
      const search = parseElearningSearchParams(params)
      if (!courseId || !search || (type !== 'user' && type !== 'department' && type !== 'position')) return invalid(res)
      const lookup = deps.searchElearningCourseScopeOptions ?? searchElearningCourseScopeOptions
      try {
        res.json(await lookup(deps.db, { ...ctx, ...search, ...(offset === undefined ? {} : { offset: Number(offset) }), courseId, type, isGlobalAdmin: isGlobalAdmin(req) }))
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        throw error
      }
    }),
  )

  router.get(
    '/api/elearning/courses/:courseId/scope/assignees',
    ...gate(writeGuard, 'content', null),
    asyncHandler(async (req, res) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const courseId = uuidParam(req, 'courseId')
      const search = readElearningSearchQuery(req)
      if (!courseId || !search) return invalid(res)
      try {
        res.json(await searchElearningCourseScopeAssignees(deps.db, {
          ...ctx, ...search, courseId, isGlobalAdmin: isGlobalAdmin(req),
        }))
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        throw error
      }
    }),
  )

  router.get(
    '/api/elearning/courses/:courseId/scope',
    ...gate(writeGuard, 'content', null),
    asyncHandler(async (req, res) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const courseId = uuidParam(req, 'courseId')
      const includeLabels = req.query.includeLabels
      if (!courseId || Object.keys(req.query).some(key => key !== 'includeLabels')
          || (includeLabels !== undefined && includeLabels !== 'true' && includeLabels !== 'false')) {
        return invalid(res)
      }
      const read = deps.getElearningCourseScope ?? getElearningCourseScopeAuthorized
      try {
        const result = await read(deps.db, {
          ...ctx, courseId, isGlobalAdmin: isGlobalAdmin(req),
          ...(includeLabels === 'true' ? { includeLabels: true } : {}),
        })
        res.json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        throw error
      }
    }),
  )

  router.put(
    '/api/elearning/courses/:courseId/scope',
    ...gate(writeGuard, 'content'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const courseId = uuidParam(req, 'courseId')
      const body = readObject(req.body)
      if (
        !courseId ||
        !body ||
        rejectUnknownKeys(body, SCOPE_KEYS) ||
        (body.expectedRevision !== undefined && (
          typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision)
          || body.expectedRevision < 0
        )) ||
        !Object.prototype.hasOwnProperty.call(body, 'reason') ||
        !Object.prototype.hasOwnProperty.call(body, 'rules')
      ) {
        invalid(res)
        return
      }
      try {
        const result = await setCourseScope(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          courseId,
          reason: body.reason as string,
          rules: body.rules as never,
          ...(typeof body.expectedRevision === 'number' ? { expectedRevision: body.expectedRevision } : {}),
          isGlobalAdmin: isGlobalAdmin(req),
        })
        res.status(200).json(result)
      } catch (error) {
        if (sendAdminAccessError(res, error)) return
        if (error instanceof ElearningScopeError) {
          res.status(SCOPE_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/watch/items/:itemId/start',
    ...gate(deps.readGuard),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res)
      if (!ctx) return
      const itemId = uuidParam(req, 'itemId')
      const body = readObject(req.body)
      if (!itemId || !body || rejectUnknownKeys(body, EMPTY_KEYS)) {
        invalid(res)
        return
      }
      try {
        const result = await startWatch(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          itemId,
          ...(isElearningWatchChallengeSurfaceEnabled(envOf(deps))
            ? { challengeEnabled: true as const }
            : {}),
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningWatchError) {
          res.status(WATCH_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/watch/sessions/:sessionId/heartbeat',
    ...gate(deps.readGuard),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res)
      if (!ctx) return
      const sessionId = uuidParam(req, 'sessionId')
      const body = readObject(req.body)
      if (!sessionId || !body || rejectUnknownKeys(body, HEARTBEAT_KEYS)) {
        invalid(res)
        return
      }
      const sequence = body.sequence
      const positionMs = body.positionMs
      const playing = body.playing
      if (
        typeof sequence !== 'number' ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        typeof positionMs !== 'number' ||
        !Number.isSafeInteger(positionMs) ||
        positionMs < 0 ||
        (playing !== true && playing !== false)
      ) {
        invalid(res)
        return
      }
      try {
        const result = await heartbeat(deps.db, {
          sessionId,
          orgId: ctx.orgId,
          userId: ctx.actorId,
          sequence,
          positionMs,
          playing,
          ...(isElearningWatchChallengeSurfaceEnabled(envOf(deps))
            ? { challengeEnabled: true as const }
            : {}),
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningWatchError) {
          res.status(WATCH_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/watch/sessions/:sessionId/challenges/:challengeId/ack',
    ...gate(deps.readGuard, 'challenge'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'challenge')
      if (!ctx) return
      const sessionId = uuidParam(req, 'sessionId')
      const challengeId = uuidParam(req, 'challengeId')
      const body = readObject(req.body)
      if (
        !sessionId || !challengeId || !body
        || rejectUnknownKeys(body, WATCH_CHALLENGE_ACK_KEYS)
      ) {
        invalid(res)
        return
      }
      const requestId = readUuid(body.requestId)
      const selections = Array.isArray(body.selections) && body.selections.length === 2
        ? body.selections.map(readUuid)
        : []
      if (
        !requestId
        || selections.length !== 2
        || !selections[0]
        || !selections[1]
        || selections[0] === selections[1]
      ) {
        invalid(res)
        return
      }
      try {
        const result = await acknowledgeChallenge(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          sessionId,
          challengeId,
          requestId,
          selections: [selections[0], selections[1]],
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningWatchError) {
          res.status(WATCH_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/watch/items/:itemId/playback-ticket',
    ...gate(deps.readGuard),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res)
      if (!ctx) return
      const itemId = uuidParam(req, 'itemId')
      const body = readObject(req.body)
      if (!itemId || !body || rejectUnknownKeys(body, EMPTY_KEYS)) {
        invalid(res)
        return
      }
      try {
        const env = envOf(deps)
        const result = await issuePlayback(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          itemId,
          playbackSigningSecret: env[ELEARNING_MEDIA_PLAYBACK_SECRET_ENV],
          jwtSecret: env.JWT_SECRET,
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningPlaybackError) {
          res.status(PLAYBACK_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/exams/items/:itemId/start',
    ...gate(deps.readGuard, 'exam'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'exam')
      if (!ctx) return
      const itemId = uuidParam(req, 'itemId')
      const body = readObject(req.body)
      if (!itemId || !body || rejectUnknownKeys(body, EMPTY_KEYS)) {
        invalid(res)
        return
      }
      try {
        const result = await startExam(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          itemId,
        }, envOf(deps))
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningExamError) {
          res.status(EXAM_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.put(
    '/api/elearning/exams/attempts/:attemptId/answers',
    ...gate(deps.readGuard, 'exam', parseExamAnswersJson),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'exam')
      if (!ctx) return
      const attemptId = uuidParam(req, 'attemptId')
      const body = readObject(req.body)
      if (!attemptId || !body || rejectUnknownKeys(body, SUBMIT_KEYS)) {
        invalid(res)
        return
      }
      if (!Object.prototype.hasOwnProperty.call(body, 'answers')) {
        invalid(res)
        return
      }
      try {
        const result = await saveExamAnswers(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          attemptId,
          answers: body.answers,
        }, envOf(deps))
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningExamError) {
          res.status(EXAM_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/exams/attempts/:attemptId/submit',
    ...gate(deps.readGuard, 'exam', parseExamAnswersJson),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'exam')
      if (!ctx) return
      const attemptId = uuidParam(req, 'attemptId')
      const body = readObject(req.body)
      if (!attemptId || !body || rejectUnknownKeys(body, SUBMIT_KEYS)) {
        invalid(res)
        return
      }
      if (!Object.prototype.hasOwnProperty.call(body, 'answers')) {
        invalid(res)
        return
      }
      try {
        const result = await submitExam(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          attemptId,
          answers: body.answers,
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningExamError) {
          res.status(EXAM_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.get(
    '/api/elearning/exams/attempts/:attemptId/review',
    ...gate(deps.readGuard, 'exam'),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'exam')
      if (!ctx) return
      const attemptId = uuidParam(req, 'attemptId')
      if (!attemptId) {
        invalid(res)
        return
      }
      try {
        const result = await reviewExam(deps.db, {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          attemptId,
        })
        res.status(200).json(result)
      } catch (error) {
        if (error instanceof ElearningExamError) {
          res.status(EXAM_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.post(
    '/api/elearning/courses/publish',
    ...gate(deps.adminGuard, 'exam', parsePublishJson),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'exam')
      if (!ctx) return
      const body = readObject(req.body)
      if (!body || rejectUnknownKeys(body, PUBLISH_KEYS) || (
        'existingExamId' in body && ['passScore', 'maxAttempts', 'questions'].some(key => key in body)
      )) {
        invalid(res)
        return
      }
      try {
        const result = await publishCourse(deps.db, {
          orgId: ctx.orgId,
          actorId: ctx.actorId,
          requestId: body.requestId,
          title: body.title,
          mediaId: body.mediaId,
          ...('existingExamId' in body ? { existingExamId: body.existingExamId } : {
            passScore: body.passScore, maxAttempts: body.maxAttempts, questions: body.questions,
          }),
        } as PublishElearningCourseInput, {
          watchChallengeEnabled: isElearningWatchChallengeSurfaceEnabled(envOf(deps)),
        })
        res.status(201).json(result)
      } catch (error) {
        if (error instanceof ElearningCoursePublishError) {
          res.status(PUBLISH_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  router.get(
    '/api/elearning/me/courses',
    ...gate(deps.readGuard, 'content', null),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = recheck(req, res, 'content')
      if (!ctx) return
      const remaining = readQueryValue(req.query, 'includeAttemptsRemaining')
      if (remaining !== undefined && remaining !== 'true' && remaining !== 'false') return invalid(res)
      const gradedScore = readQueryValue(req.query, 'includeGradedScore')
      if (gradedScore !== undefined && gradedScore !== 'true' && gradedScore !== 'false') return invalid(res)
      const rawOffset = readQueryValue(req.query, 'offset')
      if (rawOffset !== undefined && (rawOffset === null || !/^(0|[1-9]\d{0,7})$/.test(rawOffset))) return invalid(res)
      const offset = Number(rawOffset ?? 0)
      try {
        const input = {
          orgId: ctx.orgId,
          userId: ctx.actorId,
          ...(remaining === 'true' ? { includeAttemptsRemaining: true } : {}),
          ...(gradedScore === 'true' ? { includeGradedScore: true } : {}),
        }
        // Older hosts may inject a complete, already authorized list.
        const limit = ELEARNING_LEARNER_COURSES_LIMIT
        const result = deps.listElearningLearnerCourses
          ? await deps.listElearningLearnerCourses(deps.db, input, envOf(deps)).then(all => ({
            courses: all.slice(offset, offset + limit), hasMore: all.length > offset + limit,
          }))
          : await listElearningLearnerCoursePage(deps.db, input, envOf(deps), offset)
        // Preserve the closed legacy JSON shape. New clients opt into page metadata.
        if (result.hasMore) {
          const next = new URLSearchParams({ offset: String(offset + limit) })
          if (remaining === 'true') next.set('includeAttemptsRemaining', 'true')
          if (gradedScore === 'true') next.set('includeGradedScore', 'true')
          res.links({ next: '/api/elearning/me/courses?' + next.toString() })
        }
        res.status(200).json(rawOffset === undefined ? { courses: result.courses } : result)
      } catch (error) {
        if (error instanceof ElearningLearnerCoursesError) {
          res.status(LEARNER_STATUS[error.code]).json({ error: error.code })
          return
        }
        res.status(500).json({ error: 'internal_error' })
      }
    }),
  )

  return router
}
