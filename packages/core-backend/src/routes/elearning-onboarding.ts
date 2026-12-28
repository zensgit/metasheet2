import { json, Router, type Request, type RequestHandler } from 'express'
import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { isActiveElearningMember } from '../services/elearning-active-member'
import type { ElearningAdminAccessDb, ElearningAdminAccessQueryable } from '../services/elearning-admin-access'
import { readOnboardingRecords } from '../services/elearning-assignment-results-source'
import {
  changeOnboardingState, configureOnboarding, onboardingOverview, OnboardingError, planOnboardingBatch, runOnboardingBatch,
  setOnboardingWorkType, type OnboardingPlan,
} from '../services/elearning-onboarding'
import { onboardingSummary } from '../services/elearning-onboarding-certificates'
import { ACTIVE_ORG_LOCK } from '../services/elearning-onboarding-access'
import { ExportRequestError, readElearningResultActor } from './elearning-assignment-results'

const ROOT = '/api/elearning/onboarding'
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const STATUS = {
  invalid_input: 400, not_found: 404, conflict: 409, owner_unavailable: 409, course_unavailable: 409,
  credit_rule_required: 409, unavailable: 503,
}
type Actor = Awaited<ReturnType<typeof readElearningResultActor>>

function version(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new OnboardingError('invalid_input')
  return value.toLowerCase()
}

function checkBody(req: Request, keys: string[], optional: string[] = []) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
      || Object.keys(req.body).some(k => !keys.includes(k) && !optional.includes(k)) || !keys.every(k => Object.hasOwn(req.body, k))) {
    throw new OnboardingError('invalid_input')
  }
}

export function createElearningOnboardingRouter(
  { db, env = process.env }: { db: Pick<ElearningAdminAccessDb, 'transaction'>; env?: NodeJS.ProcessEnv },
): Router | null {
  if (!isElearningOnboardingEnabled(env)) return null
  const router = Router()
  const parse = json({ limit: '6kb' })
  router.use(ROOT, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    if (!isElearningOnboardingEnabled(env)) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    parse(req, res, error => error ? res.status(400).json({ error: 'invalid_input' }) : next())
  })
  const run = (
    action: (tx: ElearningAdminAccessQueryable, actor: Actor, req: Request, plan: OnboardingPlan | null) => Promise<unknown>,
    target?: 'batch' | 'profile',
  ): RequestHandler => async (req, res) => {
    try {
      const result = await db.transaction(async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        let plan: OnboardingPlan | null = null
        const actor = await readElearningResultActor(tx, req, env, target ? async orgId => {
          if (target === 'profile') {
            checkBody(req, ['userId', 'workType'])
            const id = req.body.userId
            if (typeof id !== 'string' || !id || id.trim() !== id || id.length > 512 || id.includes('\0')) {
              throw new OnboardingError('invalid_input')
            }
            return [id]
          }
          checkBody(req, [])
          plan = await planOnboardingBatch(tx, { orgId, courseVersionId: version(req.params.version) })
          return plan ? [plan.ownerId, ...plan.userIds] : []
        } : undefined)
        if (!actor.isGlobalAdmin || !actor.canExportExamResults
            || !(await tx.query(`SELECT 1 WHERE ${ACTIVE_ORG_LOCK}`, [actor.orgId])).rows.length
            || !await isActiveElearningMember(tx, actor.orgId, actor.actorId)) {
          throw new ExportRequestError(403, 'forbidden')
        }
        if (req.method !== 'GET' && Object.keys(req.query).length) throw new OnboardingError('invalid_input')
        return action(tx, actor, req, plan)
      })
      res.status(200).json(result)
    } catch (error) {
      if (error instanceof ExportRequestError) res.status(error.status).json({ error: error.code })
      else if (error instanceof OnboardingError) res.status(STATUS[error.code]).json({ error: error.code })
      else res.status(503).json({ error: 'unavailable' })
    }
  }
  const configure = (mode: 'preview' | 'create') => run((tx, actor, req) => {
    checkBody(req, ['courseVersionId', 'hireFrom', 'dueDays'], [
      'planTitle', 'additionalCourseVersionIds', 'department', 'position', 'workType',
      'reminderDays', 'extraAttempts', 'certificateKey',
    ])
    const additional = req.body.additionalCourseVersionIds
    if (additional !== undefined && (!Array.isArray(additional) || additional.length > 9)) {
      throw new OnboardingError('invalid_input')
    }
    return configureOnboarding(tx, actor, {
      ...req.body, courseVersionId: version(req.body.courseVersionId),
      additionalCourseVersionIds: additional?.map(version),
    }, mode, env)
  })

  router.get(ROOT, run((tx, actor) => onboardingOverview(tx, actor, env)))
  router.post('/api/elearning/onboarding/preview', configure('preview'))
  router.post(ROOT, configure('create'))
  router.post('/api/elearning/onboarding/:version/state', run((tx, actor, req) => {
    checkBody(req, ['enabled'])
    if (typeof req.body.enabled !== 'boolean') throw new OnboardingError('invalid_input')
    return changeOnboardingState(tx, actor, version(req.params.version), req.body.enabled, env)
  }))
  router.post('/api/elearning/onboarding/:version/run', run((tx, _actor, _req, plan) => {
    if (!plan) throw new OnboardingError('conflict')
    return runOnboardingBatch(tx, plan, false, env)
  }, 'batch'))
  router.post('/api/elearning/onboarding/work-type', run((tx, actor, req) =>
    setOnboardingWorkType(tx, actor, req.body.userId, req.body.workType), 'profile'))
  router.get('/api/elearning/onboarding/:version/summary', run((tx, actor, req) => {
    if (Object.keys(req.query).length) throw new OnboardingError('invalid_input')
    return onboardingSummary(tx, actor.orgId, version(req.params.version))
  }))
  router.get('/api/elearning/onboarding/:version/records', run((tx, actor, req) => {
    const { offset = '0' } = req.query
    if (Object.keys(req.query).some(key => key !== 'offset') || typeof offset !== 'string' || !/^\d{1,8}$/.test(offset)) {
      throw new OnboardingError('invalid_input')
    }
    return readOnboardingRecords(tx, { ...actor, courseVersionId: version(req.params.version), offset: Number(offset) })
  }))
  return router
}
