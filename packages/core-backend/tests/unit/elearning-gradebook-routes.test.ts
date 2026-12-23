import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createElearningGradebookRouter } from '../../src/routes/elearning-gradebook'
import { compileGradeFormula } from '../../src/services/elearning-grade-formula'
import { usePinnedServer } from '../utils/pinned-server'

const pinned = usePinnedServer()
const base = '/api/elearning/admin/gradebook'
const versionId = '11111111-1111-4111-8111-111111111111'
const results = base + '/' + versionId
const download = results + '/export'

function setup() {
  const app = express()
  const context = {
    actor: 'teacher', org: 'course-org', admin: true, count: 1, audit: true,
    env: { ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true', ELEARNING_ASSESSMENT_ENABLED: 'true' } as NodeJS.ProcessEnv,
  }
  const queries: string[] = []
  async function query(sql: string, params?: unknown[]) {
    queries.push(sql)
    if (sql.includes('FOR SHARE')) return { rows: [{}], rowCount: 1 }
    if (sql.includes('AS "attemptCount"')) {
      expect(params).toEqual([context.org, null, ['graded', 'awaiting_manual'], context.actor])
      const rows = sql.includes('elearning_grade_table_members')
        ? [{ courseVersionId: versionId, title: 'Empty', version: 1, privateTableId: versionId, attemptCount: 0 }]
        : []
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: context.audit ? 1 : 0 }
    expect(params).toEqual([context.org, null, ['graded', 'awaiting_manual'], versionId])
    return {
      rowCount: context.count,
      rows: Array(context.count).fill({
        title: 'Course', version: 1, learnerName: 'Sample', examTitle: 'Quiz',
        submittedAt: new Date(0), attemptNo: 2, autoScore: 0, manualScore: 0, earnedScore: 0,
        paperMaxScore: 5, status: 'graded', passed: false, answers: 'never included',
      }),
    }
  }
  app.use(createElearningGradebookRouter({
    db: { query, transaction: run => run({ query }) },
    env: context.env, viewerId: () => context.actor, orgId: () => context.org,
    isGlobalAdmin: () => true,
    adminGuard: (_req, res, next) => {
      if (context.admin) next()
      else res.status(403).json({ error: 'forbidden' })
    },
  })!)
  pinned.setApp(app)
  return { context, api: request(pinned.url()), queries }
}

describe('gradebook HTTP boundary', () => {
  it('checks flags, identity, org, permission and rejects client overrides before querying', async () => {
    const { api, context, queries } = setup()
    await api.get(base + '/invalid').expect(400)
    await api.get(results + '?orgId=other').expect(400)
    await api.post(download).send({ isGlobalAdmin: true }).expect(400)
    await api.get(base + '/private-tables/bad').expect(400)
    await api.get(base + '/private-tables/' + versionId + '?ownerId=other').expect(400)
    await api.post(results + '/private-table').send({ public: true }).expect(400)
    await api.post(base + '/private-tables/' + versionId + '/share').expect(404)
    const patch = () => api.patch(base + '/private-tables/' + versionId)
    const add = { op: 'addColumn', type: 'text', name: 'Note', revision: 0 }
    await patch().send({ ...add, ownerId: 'other' }).expect(400, { error: 'invalid_input' })
    await patch().send({ ...add, type: 'attachment' }).expect(400)
    await patch().send({ ...add, revision: -1 }).expect(400)
    await patch().send({ ...add, op: 'share' }).expect(400)
    await patch().send({ ...add, expression: '1' }).expect(400)
    await patch().type('text').send('{}').expect(400)
    await patch().type('json').send('{').expect(400)
    context.admin = false
    await patch().send(add).expect(403)
    await api.get(base + '/private-tables/' + versionId).expect(403)
    await api.post(results + '/private-table').expect(403)
    await api.post(download).expect(403)
    context.org = ''
    await api.get(results).expect(403, { error: 'ORG_CONTEXT_REQUIRED' })
    context.actor = ''
    await api.get(results).expect(401)
    context.env.ELEARNING_ASSESSMENT_ENABLED = 'TRUE'
    await api.get(results).expect(404)
    expect(queries).toEqual([])
  })

  it('offers revocation only to administrators with sharing explicitly enabled', async () => {
    const { api, context, queries } = setup()
    const path = base + '/courses'
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'TRUE'
    await api.get(path).expect(200, { items: [] })
    expect(queries.some(sql => sql.includes('elearning_grade_table_members'))).toBe(false)
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'true'
    await api.get(path).expect('Cache-Control', 'private, no-store').expect(200, {
      items: [], revocable: [{ courseVersionId: versionId, title: 'Empty', version: 1, privateTableId: versionId }],
    })
    context.admin = false
    await api.get(path).expect(403, { error: 'forbidden' })
  })

  it('preserves zero and failed attempts, returns only grades and sends a non-cacheable workbook', async () => {
    const { api } = setup()
    await api.get(results).expect('Cache-Control', /no-store/).expect(200, { items: [{
      learnerName: 'Sample', examTitle: 'Quiz', submittedAt: new Date(0).toISOString(), attemptNo: 2,
      autoScore: 0, manualScore: 0, earnedScore: 0, paperMaxScore: 5, status: 'graded', passed: false,
    }] })
    await api.post(download).expect(200).expect('Content-Type', /spreadsheetml/)
      .expect('Content-Disposition', /attachment/).expect('Cache-Control', /no-store/)
  })

  it('never sends a partial result or file after overflow or failed audit', async () => {
    const { api, context, queries } = setup()
    context.count = 5001
    await api.get(results).expect(413, { error: 'too_many_rows' })
    await api.post(download).expect(413, { error: 'too_many_rows' })
    await api.post(results + '/private-table').expect(413, { error: 'too_many_rows' })
    expect(queries.some(q => q.includes('audit_logs'))).toBe(false)
    context.count = 1
    context.audit = false
    const res = await api.post(download).expect(500, { error: 'internal_error' })
    expect(res.headers['content-disposition']).toBeUndefined()
  })
})

describe('grade table collaboration HTTP boundary', () => {
  const members = base + '/private-tables/' + versionId + '/members'
  const shared = '/api/elearning/grade-tables'
  const table = shared + '/' + versionId
  const grant = { revision: 0, userId: 'peer', role: 'viewer' }
  const edit = { revision: 0, op: 'setCell', columnId: versionId, attemptId: versionId, value: 'ok' }

  it('requires exact feature gates, identity and org on all five routes before querying', async () => {
    const { api, context, queries } = setup()
    async function denied(status: number, error: string) {
      for (const path of [members, shared, table]) {
        await api.get(path).expect('Cache-Control', 'private, no-store').expect(status, { error })
      }
      await api.patch(members).send(grant).expect(status, { error })
      await api.patch(table).send(edit).expect(status, { error })
    }
    await denied(404, 'not_found')
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'TRUE'
    await denied(404, 'not_found')
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'true'
    for (const flag of ['ELEARNING_ENABLED', 'ELEARNING_CONTENT_ENABLED', 'ELEARNING_ASSESSMENT_ENABLED']) {
      context.env[flag] = 'false'
      await denied(404, 'not_found')
      context.env[flag] = 'true'
    }
    context.org = ''
    await denied(403, 'ORG_CONTEXT_REQUIRED')
    context.actor = ''
    await denied(401, 'unauthenticated')
    expect(queries).toEqual([])
  })

  it('requires admin permission for member management but allows invitees to reach shared input validation', async () => {
    const { api, context, queries } = setup()
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'true'
    context.admin = false
    await api.get(members).expect(403, { error: 'forbidden' })
    await api.patch(members).send(grant).expect(403, { error: 'forbidden' })
    await api.get(shared + '?actorId=other').expect(400, { error: 'invalid_input' })
    await api.get(shared + '/bad').expect(400, { error: 'invalid_input' })
    await api.patch(table).send({ ...edit, actorId: 'other' }).expect(400, { error: 'invalid_input' })
    expect(queries).toEqual([])
  })

  it('rejects identity overrides, malformed bodies and unsupported roles or operations before querying', async () => {
    const { api, context, queries } = setup()
    context.env.ELEARNING_GRADE_SHARING_ENABLED = 'true'
    const invalid = { error: 'invalid_input' }
    for (const path of [members, shared, table]) {
      await api.get(path + '?orgId=other').expect(400, invalid)
      await api.get(path).send({ userId: 'other' }).expect(400, invalid)
    }
    for (const [path, body] of [[members, grant], [table, edit]] as const) {
      await api.patch(path.replace(versionId, 'bad')).send(body).expect(400, invalid)
      await api.patch(path + '?ownerId=other').send(body).expect(400, invalid)
      await api.patch(path).type('text').send('{}').expect(400, invalid)
      await api.patch(path).type('json').send('{').expect(400, invalid)
      await api.patch(path).send({}).expect(400, invalid)
      for (const extra of [{ ownerId: 'other' }, { orgId: 'other' }, { isGlobalAdmin: true }, { revision: -1 }]) {
        await api.patch(path).send({ ...body, ...extra }).expect(400, invalid)
      }
    }
    for (const role of ['admin', 'owner', 'EDITOR', '']) {
      await api.patch(members).send({ ...grant, role }).expect(400, invalid)
    }
    for (const userId of ['', ' peer', 'a'.repeat(257), 'a\0b']) {
      await api.patch(members).send({ ...grant, userId }).expect(400, invalid)
    }
    for (const change of [
      { revision: 0, op: 'addColumn', name: 'Note', type: 'text' },
      { revision: 0, op: 'removeColumn', columnId: versionId },
      { ...edit, op: 'share' }, { ...edit, role: 'editor' }, { ...edit, columnId: 'earnedScore' },
    ]) await api.patch(table).send(change).expect(400, invalid)
    expect(queries).toEqual([])
  })
})

describe('private grade formulas', () => {
  const custom = '22222222-2222-4222-8222-222222222222'
  const allowed = new Set(['earnedScore', 'paperMaxScore', 'autoScore', 'manualScore', 'attemptNo', custom])
  const compile = (expression: string) => compileGradeFormula(expression, allowed)

  it('uses per-row numbers, normal precedence, left associativity and unary minus', () => {
    const formula = compile(` ({autoScore} + {manualScore}) / {paperMaxScore} * 100 - -{${custom}} * .5 `)
    expect(formula?.references).toEqual(['autoScore', 'manualScore', 'paperMaxScore', custom])
    expect(formula?.calculate({ autoScore: 3, manualScore: 5, paperMaxScore: 10, [custom]: 2 })).toBe(81)
    expect(formula?.calculate({ autoScore: 0, manualScore: 0, paperMaxScore: 8, [custom]: 0 })).toBe(0)
    const repeated = compile('-({earnedScore} - 1.5) + {earnedScore} / 2 / 3 - 2 - {attemptNo}')
    expect(repeated?.references).toEqual(['earnedScore', 'attemptNo'])
    expect(repeated?.calculate({ earnedScore: 6, attemptNo: 2 })).toBe(-7.5)
  })

  it('leaves absent, pending, nonfinite and division-by-zero results blank even in subexpressions', () => {
    const formula = compile('1 / (1 / {manualScore})')!
    for (const manualScore of [null, NaN, Infinity, -Infinity, 0, -0, Number.MIN_VALUE]) {
      expect(formula.calculate({ manualScore })).toBeNull()
    }
    expect(formula.calculate({})).toBeNull()
    expect(compile('{earnedScore} * 2')?.calculate({ earnedScore: Number.MAX_VALUE })).toBeNull()
    expect(compile('{earnedScore}')?.calculate({ earnedScore: null })).toBeNull()
  })

  it('rejects unapproved references, constants alone, broken syntax and non-arithmetic expressions', () => {
    for (const source of [
      '', ' ', '1 + 2', '{}', '{foreign}', '{attemptNo} + {other}', '{attemptNo}{autoScore}',
      '({attemptNo}', '{attemptNo})', '{attemptNo} /', '+{attemptNo}', '{attemptNo} * ()',
      '{attemptNo} 1', '2{attemptNo}', '{attemptNo} + 1.2.3', '{attemptNo} + 1e2', '{attemptNo} % 2',
      'SUM({attemptNo})', '{attemptNo} + A1', 'sheet!{attemptNo}', '"{attemptNo}"', '{attemptNo}; alert(1)',
    ]) expect(compile(source), source).toBeNull()
    expect(compile('{attemptNo}'.padEnd(300))?.calculate({ attemptNo: 1 })).toBe(1)
    expect(compile('{attemptNo}'.padEnd(301))).toBeNull()
  })
})
