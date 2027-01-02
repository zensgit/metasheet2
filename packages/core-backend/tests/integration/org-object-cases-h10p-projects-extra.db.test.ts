/**
 * MO-H10-P, group `projects`: what the shared runner cannot say. Both organizations use the same project numbers, so
 * here `b` really does what it asks under a number `a` also has, and it has to land in `b`'s own sheet, ledgers and
 * overview; plus the routes whose answers are binary, that delete, or that need another switch position.
 *
 * The cases run in the order written.
 */
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { BUSINESS_PROJECT, N, ROOT, insert, lib, projectsEnv, world, type World } from '../org-isolation/object-cases/h10p-projects-world'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('MO-H10-P object cases: stock-preparation projects, under the shared number', () => {
  let fx: MultiOrgFixture
  let made: World

  beforeAll(async () => {
    for (const [key, value] of Object.entries(projectsEnv())) vi.stubEnv(key, value)
    fx = await createMultiOrgFixture(url!)
    made = await world(fx)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  const call = (actor: ActorKey, method: string, path: string, body?: unknown): Promise<Reply> => fx.call(actor, method, ROOT + path, { body })
  const rows = async (sql: string, ...params: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const done = async (actor: ActorKey, method: string, path: string, body?: unknown): Promise<any> => {
    const reply = await call(actor, method, path, body)
    expect(reply.status, `${actor} ${method} ${path} ${reply.text.slice(0, 400)}`).toBeLessThan(300)
    return reply.data?.data
  }
  /** Refused, and answered the same as the request about something nobody has. */
  const refusedAsNobodys = (theirs: Reply, nobodys: Reply, what: Record<string, string> = {}): void => {
    let text = theirs.text
    for (const [from, to] of Object.entries(what)) text = text.split(from).join(to)
    expect([403, 404, 409], `${theirs.status} ${theirs.text.slice(0, 300)}`).toContain(theirs.status)
    expect(`${theirs.status} ${text}`).toBe(`${nobodys.status} ${nobodys.text}`)
  }

  const registration = (target: string): Promise<any[]> =>
    rows('SELECT to_jsonb(t) AS row FROM integration_stock_prep_project_target t WHERE t.id = $1', target)
  const fields = (sheet: string): Promise<any[]> => rows('SELECT to_jsonb(t) AS row FROM meta_fields t WHERE t.sheet_id = $1 ORDER BY t.id', sheet)
  const records = (sheet: string): Promise<any[]> =>
    rows('SELECT id, version, data::text AS data FROM meta_records WHERE sheet_id = $1 ORDER BY id', sheet)
  const batchSettings = (sheet: string): Promise<any[]> =>
    rows('SELECT to_jsonb(t) AS row FROM integration_stock_prep_pull_batch_sheet t WHERE t.sheet_id = $1', sheet)

  it('archives, restores and changes b\'s own project under a number a also has', async () => {
    const { a, b } = made
    const sheetOf = (set: 'a' | 'b', number: string): string => made[set].sheets[number]!.sheetId
    const targetOf = (set: 'a' | 'b', number: string): string => made[set].sheets[number]!.targetId
    const theirs = async (): Promise<unknown> => [
      await registration(targetOf('a', N.archive)), await registration(targetOf('a', N.restore)), await registration(targetOf('a', N.shared)),
      await registration(targetOf('a', N.rules)), await registration(targetOf('a', N.plan)), await fields(sheetOf('a', N.shared)),
      await batchSettings(sheetOf('a', N.shared)), await records(sheetOf('a', N.shared)),
    ]
    const before = await theirs()

    await done('bMember', 'POST', `/projects/${N.archive}/target/archive`, { confirmProjectNo: N.archive, expectedTargetId: b.ids.archiveTarget })
    expect((await registration(b.ids.archiveTarget!))[0].row.status).toBe('archived')
    await done('bMember', 'POST', `/projects/${N.restore}/target/restore`, { confirmProjectNo: N.restore, expectedTargetId: b.ids.restoreTarget })
    expect((await registration(b.ids.restoreTarget!))[0].row.status).toBe('active')

    await done('bAdmin', 'POST', `/projects/${N.shared}/target/manual-rows`, { confirmProjectNo: N.shared, policy: 'allowed' })
    expect((await fields(b.ids.sharedSheet!)).some(found => found.row.property?.stockPreparationManualRows === 'allowed')).toBe(true)

    const [{ row: shown }] = await registration(b.ids.sharedTarget!)
    await done('bMember', 'PATCH', `/projects/${N.shared}/target/project-fields`, {
      note: `${b.marker}-note`, expected: { note: shown.note },
      expectedRegistrationVersion: createHash('sha256').update('project-fields:').update(b.ids.sharedTarget!).digest('hex'),
    })
    expect((await registration(b.ids.sharedTarget!))[0].row.note).toBe(`${b.marker}-note`)

    const plan = { preset: 'custom', name: `${b.marker}-r`, overrides: {} }
    await done('bAdmin', 'POST', `/projects/${N.rules}/target/material-change-rules`, {
      expectedTargetId: b.ids.rulesTarget, expectedVersion: 0, rules: { active: plan, saved: [plan] },
    })
    expect((await registration(b.ids.rulesTarget!))[0].row.material_change_rules_version).toBe(1)

    // A shared plan of `a` on b's own registration is refused; b's own plan is copied.
    const apply = (planId: string): Promise<Reply> => call('bAdmin', 'POST', `/projects/${N.plan}/target/material-change-rules/apply-plan`,
      { expectedTargetId: b.ids.planTarget, expectedVersion: 0, planId, expectedPlanVersion: 1, replaceExisting: false })
    const own = await registration(b.ids.planTarget!)
    const foreign = await apply(a.ids.planId!)
    expect([404, 409], foreign.text).toContain(foreign.status)
    refusedAsNobodys(foreign, await apply(`srp_${randomUUID()}`))
    expect(await registration(b.ids.planTarget!)).toEqual(own)
    const applied = await apply(b.ids.planId!)
    expect(applied.status, applied.text).toBe(200)
    expect(JSON.stringify(await registration(b.ids.planTarget!))).toContain(`${b.marker}-plan`)

    await done('bAdmin', 'POST', `/projects/${N.shared}/target/pull-batch/settings`,
      { confirmProjectNo: N.shared, expectedVersion: 0, labelFormat: 'ordinal' })
    expect((await batchSettings(b.ids.sharedSheet!))[0].row.label_format).toBe('ordinal')

    // One line fewer than a's sheet of the same number: the dry run counted b's.
    const dryRun = { mode: 'dry_run', confirmProjectNo: N.shared }
    const mine = await done('bAdmin', 'POST', `/projects/${N.shared}/target/pull-batch`, dryRun)
    const other = await done('aAdmin', 'POST', `/projects/${N.shared}/target/pull-batch`, dryRun)
    expect(mine.classes).not.toEqual(other.classes)

    expect(await theirs()).toEqual(before)
  }, 300_000)

  it('reads b\'s own receipts under the shared number', async () => {
    const { a, b } = made
    for (const [actor, set] of [['bMember', b], ['aMember', a]] as const) {
      const found = await done(actor, 'POST', `/projects/${N.shared}/refresh/change-plans/recover-my-reductions`, { page: 0 })
      expect(found.registeredTarget).toEqual({ projectNo: N.shared, sheetId: set.ids.sharedSheet, registrationId: set.ids.sharedTarget })
    }
  })

  // The answer is a workbook; the audit row of the export says how many lines were read.
  it('exports the lines of b\'s own sheet under the shared number', async () => {
    const { a, b } = made
    const exported = (org: string): Promise<any[]> => rows(`SELECT project_id, detail->>'totalRowCount' AS total
      FROM integration_stock_prep_audit WHERE tenant_id = $1 AND action = 'prep_line_export' ORDER BY created_at`, org)
    const ask = (actor: ActorKey, query: string): Promise<Reply> => call(actor, 'GET', `/prep-lines/export?${query}`)

    const first = await ask('bMember', `projectNo=${N.shared}`)
    expect(await exported(a.org), 'b\'s export read a\'s project').toEqual([])
    expect(first.status).toBe(200)
    expect(await exported(b.org)).toEqual([{ project_id: N.shared, total: '4' }])
    expect((await ask('aMember', `projectNo=${N.shared}`)).status).toBe(200)
    expect(await exported(a.org)).toEqual([{ project_id: N.shared, total: '5' }])

    for (const actor of ['bMember', 'bAdmin'] as const) {
      refusedAsNobodys(await ask(actor, `projectNo=${N.aOnly}`), await ask(actor, 'projectNo=H10P-NOBODY'), { [N.aOnly]: 'H10P-NOBODY' })
      expect((await ask(actor, `projectNo=${N.shared}&tenantId=${a.org}`)).status).toBe(403)
    }
    expect(await exported(a.org)).toEqual([{ project_id: N.shared, total: '5' }])
  })

  const overviewOf = (org: string): string => {
    const objectId = lib('stock-preparation-templates').STOCK_PREPARATION_PROJECT_OVERVIEW_TABLE_TEMPLATE.objectId as string
    return `sheet_${createHash('sha1').update(`${org}:integration-core:${objectId}`).digest('hex').slice(0, 24)}`
  }
  const overviewExists = async (org: string): Promise<boolean> =>
    (await rows('SELECT id FROM meta_sheets WHERE id = $1', overviewOf(org))).length === 1
  /** Which of the three telling numbers an organization's overview lists. */
  const listed = async (org: string): Promise<string[]> => {
    const text = (await records(overviewOf(org))).map(found => found.data).join('\n')
    return [N.shared, N.aOnly, N.bOnly].filter(number => text.includes(`"${number}"`))
  }

  it('creates the project overview of the session\'s organization only', async () => {
    const { a, b } = made
    await done('bMember', 'POST', '/project-overview/ensure', {})
    expect([await overviewExists(a.org), await overviewExists(b.org)]).toEqual([false, true])
    const named = await call('bMember', 'POST', '/project-overview/ensure', { tenantId: a.org })
    expect([named.status, named.code]).toEqual([403, 'TENANT_MISMATCH'])
    expect(await overviewExists(a.org)).toBe(false)
    await done('aMember', 'POST', '/project-overview/ensure', {})
    expect(await overviewExists(a.org)).toBe(true)
  }, 120_000)

  it('refreshes the overview of b from b\'s own projects and leaves a\'s as it was', async () => {
    const { a, b } = made
    for (const actor of ['aMember', 'bMember'] as const) await done(actor, 'POST', '/project-overview/ensure', {})
    expect((await done('aMember', 'POST', '/project-overview/refresh', {})).fresh).toBe(true)
    expect(await listed(a.org)).toEqual([N.shared, N.aOnly])
    // Changed since a looked, so that a refresh that reached a's overview would write it: unchanged rows are not written.
    const note = (text: string | null): Promise<any[]> => rows(`UPDATE integration_stock_prep_project_target t SET note = $3
      FROM (SELECT id, note AS before FROM integration_stock_prep_project_target WHERE tenant_id = $1 AND project_no = $2) o
      WHERE t.id = o.id RETURNING o.before`, a.org, N.aOnly, text)
    const [{ before }] = await note('h10p-changed-since-a-looked')
    const theirs = await records(overviewOf(a.org))
    const refreshed = await done('bMember', 'POST', '/project-overview/refresh', {})
    expect(await records(overviewOf(a.org)), 'b\'s refresh wrote a\'s overview').toEqual(theirs)
    expect(refreshed.fresh).toBe(true)
    expect(await listed(b.org)).toEqual([N.shared, N.bOnly])
    await note(before)
  }, 300_000)

  // GET /project-delete/access: the caller's own right, read from their membership of the session's organization.
  it('answers whether one may delete from the membership in the session\'s organization', async () => {
    const may = async (actor: ActorKey): Promise<unknown> => (await done(actor, 'GET', '/project-delete/access')).mayDelete
    for (const actor of ['aAdmin', 'bAdmin'] as const) expect(await may(actor), actor).toBe(true)
    for (const actor of ['aMember', 'bMember'] as const) expect(await may(actor), actor).toBe(false)
    const named = await call('bAdmin', 'GET', `/project-delete/access?tenantId=${made.a.org}`)
    expect([named.status, named.code], named.text).toEqual([403, 'TENANT_MISMATCH'])
  })

  const deletion = `/projects/${N.del}/delete`
  const preview = (actor: ActorKey, number: string): Promise<Reply> => call(actor, 'POST', `/projects/${number}/delete/preview`, {})
  const confirm = (actor: ActorKey, challengeId: string, code: string): Promise<Reply> =>
    call(actor, 'POST', `${deletion}/confirm`, { challengeId, code })
  const receipt = (actor: ActorKey, challengeId: string): Promise<Reply> => call(actor, 'GET', `${deletion}/receipt/${challengeId}`)
  const projectOfA = async (): Promise<unknown> => [
    await registration(made.a.sheets[N.del]!.targetId),
    await rows('SELECT id FROM meta_sheets WHERE id = $1', made.a.sheets[N.del]!.sheetId),
  ]

  it('previews the deletion of b\'s own project only, under a number a also has', async () => {
    const { a, b } = made
    // A number only `a` has.
    refusedAsNobodys(await preview('bAdmin', N.aOnly), await preview('bAdmin', 'H10P-NOBODY'), { [N.aOnly]: 'H10P-NOBODY' })
    const mine = await done('bAdmin', 'POST', `${deletion}/preview`, {})
    const listed = mine.tables.map((table: any) => table.sheetId)
    expect(listed).toContain(b.sheets[N.del]!.sheetId)
    expect(listed).not.toContain(a.sheets[N.del]!.sheetId)
  }, 120_000)

  it('deletes b\'s own project on confirmation, and takes no challenge of a', async () => {
    const { a, b } = made
    const before = await projectOfA()
    const mine = await done('bAdmin', 'POST', `${deletion}/preview`, {})
    const theirs = await done('aAdmin', 'POST', `${deletion}/preview`, {})
    // What the same person would still hold had they previewed in `a` before being moved to `b`.
    const former = { id: randomUUID(), code: '0123ABCD' }
    await insert(fx, 'integration_stock_prep_project_delete_challenges', {
      id: former.id, tenant_id: a.org, project_no: N.del, actor: fx.users.bAdmin, fingerprint: 'a'.repeat(64),
      code_digest: createHash('sha256').update(JSON.stringify([former.id, former.code])).digest('hex'),
      expires_at: new Date(Date.now() + 240_000),
    })

    for (const [id, code] of [[former.id, former.code], [theirs.challengeId, theirs.verificationCode]] as const) {
      refusedAsNobodys(await confirm('bAdmin', id, code), await confirm('bAdmin', randomUUID(), code))
    }
    expect(await projectOfA()).toEqual(before)

    await done('bAdmin', 'POST', `${deletion}/confirm`, { challengeId: mine.challengeId, code: mine.verificationCode })
    expect(await registration(b.sheets[N.del]!.targetId)).toEqual([])
    expect(await projectOfA()).toEqual(before)
    // The owner's challenge is still good.
    await done('aAdmin', 'POST', `${deletion}/confirm`, { challengeId: theirs.challengeId, code: theirs.verificationCode })
    expect(await registration(a.sheets[N.del]!.targetId)).toEqual([])
  }, 300_000)

  // The receipts are read from the audit trail alone, so they are written as a confirmation writes them.
  it('answers for a deletion receipt of the session\'s organization only', async () => {
    const { a, b } = made
    const recorded = async (org: string, actor: ActorKey): Promise<string> => {
      const challengeId = randomUUID()
      await insert(fx, 'integration_stock_prep_audit', {
        id: randomUUID(), tenant_id: org, project_id: N.del, action: 'project_delete', subject_id: challengeId, mode: 'confirmed',
        actor: fx.users[actor], detail: { counts: {} },
      })
      return challengeId
    }
    const own = await recorded(b.org, 'bAdmin')
    const theirs = await recorded(a.org, 'aAdmin')
    // The same person's, from before they were moved from `a` to `b`.
    const former = await recorded(a.org, 'bAdmin')

    for (const challengeId of [theirs, former]) {
      refusedAsNobodys(await receipt('bAdmin', challengeId), await receipt('bAdmin', randomUUID()))
    }
    const mine = await receipt('bAdmin', own)
    expect(mine.status, mine.text).toBe(200)
    expect(mine.data.data.tenantId).toBe(b.org)
    expect((await receipt('aAdmin', theirs)).status).toBe(200)
  })

  // Shared-table mode: a number of `a` was deleted there and may be recreated. `b` has no such deletion.
  const recreation = `/projects/${N.recreate}/shared-recreation`
  const sharedMode = async (work: (deletionId: string) => Promise<void>): Promise<void> => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'false')
    try {
      const deletionId = randomUUID()
      await insert(fx, 'integration_stock_prep_audit', {
        id: deletionId, tenant_id: made.a.org, project_id: N.recreate, action: 'project_delete', subject_id: randomUUID(), mode: 'confirmed',
        actor: fx.users.aAdmin, detail: { counts: {} },
      })
      await work(deletionId)
    } finally {
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    }
  }

  it('reads the deletion state of a shared project of the session\'s organization only', () => sharedMode(async (deletionId) => {
    const theirs = await done('aMember', 'GET', recreation)
    expect([theirs.status, theirs.deletionId]).toEqual(['deleted', deletionId])
    const mine = await done('bMember', 'GET', recreation)
    expect(mine).toEqual({ tenantId: made.b.org, projectNo: N.recreate, status: 'ready', deletionId: null })
  }))

  it('reopens a deleted shared project of the session\'s organization only', () => sharedMode(async (deletionId) => {
    const marks = (): Promise<any[]> => rows(`SELECT tenant_id, subject_id FROM integration_stock_prep_audit
      WHERE project_id = $1 AND mode = 'shared_recreated'`, N.recreate)
    const reopen = (id: string): Promise<Reply> => call('bMember', 'POST', recreation, { deletionId: id })
    refusedAsNobodys(await reopen(deletionId), await reopen(randomUUID()))
    expect(await marks()).toEqual([])

    expect((await done('aMember', 'POST', recreation, { deletionId })).status).toBe('ready')
    expect(await marks()).toEqual([{ tenant_id: made.a.org, subject_id: deletionId }])
  }))

  // The business project of the MVP archive is a name too: both organizations persisted under the same one.
  it('lists the batches of b\'s own business project under a name a also has', async () => {
    const { a, b } = made
    const found = await call('bAdmin', 'GET', `/snapshot-batches?projectId=${BUSINESS_PROJECT}`)
    expect(found.status, found.text).toBe(200)
    expect(found.text).toContain(b.ids.batch2)
    expect(found.text).not.toContain(a.ids.batch2)
  })
})
