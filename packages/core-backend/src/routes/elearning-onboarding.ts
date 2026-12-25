import { json, Router, type Request, type RequestHandler } from 'express'
import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { isActiveElearningMember } from '../services/elearning-active-member'
import type { ElearningAdminAccessDb, ElearningAdminAccessQueryable } from '../services/elearning-admin-access'
import { readOnboardingRecords } from '../services/elearning-assignment-results-source'
import {
  changeOnboardingState, configureOnboarding, onboardingOverview, OnboardingError, planOnboardingBatch, runOnboardingBatch, type OnboardingPlan,
} from '../services/elearning-onboarding'
import { ExportRequestError, readElearningResultActor } from './elearning-assignment-results'

const ROOT = '/api/elearning/onboarding'
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const STATUS = { invalid_input: 400, not_found: 404, conflict: 409, owner_unavailable: 409, course_unavailable: 409, unavailable: 503 }
type Actor = Awaited<ReturnType<typeof readElearningResultActor>>

function version(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new OnboardingError('invalid_input')
  return value.toLowerCase()
}

function checkBody(req: Request, keys: string[]) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
      || Object.keys(req.body).length !== keys.length || !keys.every(k => Object.hasOwn(req.body, k))) {
    throw new OnboardingError('invalid_input')
  }
}

export function createElearningOnboardingRouter(
  { db, env = process.env }: { db: Pick<ElearningAdminAccessDb, 'transaction'>; env?: NodeJS.ProcessEnv },
): Router | null {
  if (!isElearningOnboardingEnabled(env)) return null
  const router = Router()
  const parse = json({ limit: '2kb' })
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
    batch = false,
  ): RequestHandler => async (req, res) => {
    try {
      const result = await db.transaction(async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        let plan: OnboardingPlan | null = null
        const actor = await readElearningResultActor(tx, req, env, batch ? async orgId => {
          checkBody(req, [])
          plan = await planOnboardingBatch(tx, { orgId, courseVersionId: version(req.params.version) })
          return plan ? [plan.ownerId, ...plan.userIds] : []
        } : undefined)
        if (!actor.isGlobalAdmin || !actor.canExportExamResults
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
  router.get(ROOT, run((tx, actor) => onboardingOverview(tx, actor, env)))
  for (const mode of ['preview', 'create'] as const) {
    router.post(mode === 'preview' ? ROOT + '/preview' : ROOT, run((tx, actor, req) => {
      checkBody(req, ['courseVersionId', 'hireFrom', 'dueDays'])
      return configureOnboarding(tx, actor, {
        courseVersionId: version(req.body.courseVersionId),
        hireFrom: req.body.hireFrom,
        dueDays: req.body.dueDays,
      }, mode)
    }))
  }
  router.post(ROOT + '/:version/state', run((tx, actor, req) => {
    checkBody(req, ['enabled'])
    if (typeof req.body.enabled !== 'boolean') throw new OnboardingError('invalid_input')
    return changeOnboardingState(tx, actor, version(req.params.version), req.body.enabled)
  }))
  router.post(ROOT + '/:version/run', run((tx, _actor, _req, plan) => {
    if (!plan) throw new OnboardingError('conflict')
    return runOnboardingBatch(tx, plan)
  }, true))
  router.get(ROOT + '/:version/records', run((tx, actor, req) => {
    const { offset = '0' } = req.query
    if (Object.keys(req.query).some(key => key !== 'offset') || typeof offset !== 'string' || !/^\d{1,8}$/.test(offset)) {
      throw new OnboardingError('invalid_input')
    }
    return readOnboardingRecords(tx, { ...actor, courseVersionId: version(req.params.version), offset: Number(offset) })
  }))
  return router
}
