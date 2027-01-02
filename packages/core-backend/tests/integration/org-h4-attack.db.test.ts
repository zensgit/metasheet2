/**
 * MO-H4 people isolation attack. Pin f3c7a1b1bb (MO-H4 head; contains MO-H2 e96da0df24).
 * Tests only — no product code is changed on this probe branch.
 *
 * A foreign person and a missing person must answer the same way everywhere, and no write
 * path may land another organization's person. The approval-template family is a pending
 * matrix family: creation is ungated by design, so this case probes that foreign and
 * missing assignees stay indistinguishable through creation, publication and submission, and
 * measures what lands. Everything is soft inside that case so one refusal does not stop the
 * measurement.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MultiOrgFixture, Reply } from '../helpers/multi-org-fixture'
import { createMultiOrgFixture } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
const outbound = vi.hoisted(() => ({ hosts: [] as string[] }))

vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const REAL_FETCH = globalThis.fetch
const rejectRealSender = (input: RequestInfo | URL): void => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  let host = ''
  try { host = new URL(href).host } catch { host = href }
  if (/dingtalk\.com|weixin\.qq\.com|qyapi\.weixin|exmail\.qq\.com/i.test(href)) {
    outbound.hosts.push(host)
    throw new Error(`refused real sender host ${host}`)
  }
}

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('MO-H4 people attack on f3c7a1b1bb', () => {
  let fx: MultiOrgFixture
  let groupA = ''

  beforeAll(async () => {
    vi.setConfig({ testTimeout: 180_000, hookTimeout: 600_000 })
    globalThis.fetch = async (input, init) => {
      rejectRealSender(input)
      return REAL_FETCH(input, init)
    }
    fx = await createMultiOrgFixture(url!)
    for (const key of ['a', 'b', 'mover'] as const) {
      await fx.db.query('UPDATE meta_bases SET org_id = $2 WHERE id = $1 AND org_id IS NULL', [
        fx.objects[key].ids.base, fx.orgs[key === 'b' ? 'b' : 'a'],
      ])
    }
    groupA = randomUUID()
    await fx.db.query(
      'INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)',
      [groupA, `atk-group-a-${groupA.slice(0, 8)}`, fx.orgs.a],
    )
  }, 600_000)

  afterAll(async () => {
    mode.strict = true
    await fx?.close()
    globalThis.fetch = REAL_FETCH
  }, 120_000)

  const shape = (reply: Reply, tokens: readonly string[]): string => {
    let text = reply.text
    for (const token of tokens) if (token) text = text.replaceAll(token, '<id>')
    return `${reply.status}\n${text}`
  }
  const count = async (sql: string, params: unknown[] = []): Promise<number> =>
    Number((await fx.db.query(sql, params)).rows[0].n)
  const fieldId = (): string => `fld_${randomUUID()}`
  const a = () => fx.objects.a.ids
  const b = () => fx.objects.b.ids

  async function postField(type: string, property: unknown, id = fieldId()): Promise<Reply> {
    return fx.call('aAdmin', 'POST', '/api/multitable/fields', {
      body: { id, name: id, sheetId: a().sheet, type, property },
    })
  }

  function sameRefusal(foreign: Reply, missing: Reply, foreignTokens: string[], missingTokens: string[], label: string): void {
    expect.soft(foreign.status, `${label} foreign`).toBeGreaterThanOrEqual(400)
    expect.soft(missing.status, `${label} missing`).toBeGreaterThanOrEqual(400)
    expect.soft(shape(foreign, foreignTokens), label).toBe(shape(missing, missingTokens))
  }

  it('H4: a person field, a cell, a copy and a restore cannot name another organization', async () => {
    const person = fieldId()
    const restrict = (group: string) => postField('person', { restrictToMemberGroupIds: [group] }, fieldId())
    const goneGroup = randomUUID()
    const foreignGroup = await restrict(fx.targets.group)
    const missingGroup = await restrict(goneGroup)
    sameRefusal(foreignGroup, missingGroup, [fx.targets.group], [goneGroup], 'member group restriction')
    const ownGroup = await restrict(groupA)
    expect(ownGroup.status, ownGroup.text).toBe(201)
    const created = await postField('person', {}, person)
    expect(created.status, created.text).toBe(201)

    const records = () => count('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [a().sheet])
    const before = await records()
    const create = (userId: string) => fx.call('aMember', 'POST', '/api/multitable/records', {
      body: { sheetId: a().sheet, data: { [person]: [userId] } },
    })
    const goneUser = randomUUID()
    const foreignCell = await create(fx.users.bMember)
    const missingCell = await create(goneUser)
    sameRefusal(foreignCell, missingCell, [fx.users.bMember], [goneUser], 'person cell')
    expect(await records()).toBe(before)
    const ownCell = await create(fx.users.aMember)
    expect(ownCell.status, ownCell.text).toBeLessThan(300)

    const seed = async (userId: string) => {
      const id = randomUUID()
      await fx.db.query(
        'INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)',
        [id, a().sheet, { [person]: [userId] }],
      )
      return id
    }
    const duplicate = async (userId: string) => {
      const id = await seed(userId)
      const reply = await fx.call('aMember', 'POST', `/api/multitable/records/${id}/duplicate`, {
        body: { sheetId: a().sheet },
      })
      return { id, reply }
    }
    const beforeDup = await records()
    const foreignDup = await duplicate(fx.users.bMember)
    const missingDup = await duplicate(goneUser)
    sameRefusal(foreignDup.reply, missingDup.reply, [foreignDup.id, fx.users.bMember], [missingDup.id, goneUser], 'duplicate')
    expect(await records()).toBe(beforeDup + 2)
    const ownDup = await duplicate(fx.users.aMember)
    expect(ownDup.reply.status, ownDup.reply.text).toBeLessThan(300)
    expect(await records()).toBe(beforeDup + 4)

    const trash = async (userId: string) => {
      const id = randomUUID()
      await fx.db.query(
        'INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1,$2,$3,1)',
        [id, a().sheet, { [person]: [userId] }],
      )
      return id
    }
    const foreignTrash = await trash(fx.users.bMember)
    const missingTrash = await trash(goneUser)
    const restore = (id: string) => fx.call('aAdmin', 'POST', `/api/multitable/records/${id}/restore`)
    const foreignRestore = await restore(foreignTrash)
    const missingRestore = await restore(missingTrash)
    sameRefusal(foreignRestore, missingRestore, [foreignTrash, fx.users.bMember], [missingTrash, goneUser], 'restore person')
    expect(await count('SELECT count(*)::int AS n FROM meta_records_trash WHERE record_id = ANY($1::text[])', [[foreignTrash, missingTrash]])).toBe(2)
    const ownTrash = await trash(fx.users.aMember)
    const ownRestore = await restore(ownTrash)
    expect(ownRestore.status, ownRestore.text).toBeLessThan(300)
  })

  it('H4: search, candidates and mentions do not reveal another organization person', async () => {
    const personA = fieldId()
    const personB = fieldId()
    expect((await postField('person', {}, personA)).status).toBe(201)
    const personOnB = await fx.call('bAdmin', 'POST', '/api/multitable/fields', {
      body: { id: personB, name: personB, sheetId: b().sheet, type: 'person', property: {} },
    })
    expect(personOnB.status, personOnB.text).toBe(201)
    const emailOf = (id: string) => `${id}@s2a.test`
    const paths = (actorSheet: string, actorBase: string, personField: string, q: string) => [
      [`permission-candidates`, `/api/multitable/sheets/${actorSheet}/permission-candidates?limit=20&q=${encodeURIComponent(q)}`],
      [`form-share-candidates`, `/api/multitable/sheets/${actorSheet}/form-share-candidates?limit=20&q=${encodeURIComponent(q)}`],
      [`person-directory`, `/api/multitable/sheets/${actorSheet}/person-fields/${personField}/directory?q=${encodeURIComponent(q)}`],
      [`people-search`, `/api/multitable/people-search?baseId=${actorBase}&limit=20&q=${encodeURIComponent(q)}`],
      [`comment-mentions`, `/api/comments/mention-candidates?spreadsheetId=${actorSheet}&limit=20&q=${encodeURIComponent(q)}`],
      [`composer-mentions`, `/api/multitable/${actorSheet}/mention-candidates?limit=20&q=${encodeURIComponent(q)}`],
      [`approval-users`, `/api/approvals/directory/users?q=${encodeURIComponent(q)}`],
      [`template-users`, `/api/approval-templates/directory/users?q=${encodeURIComponent(q)}`],
    ] as const
    const probe = async (
      actor: 'aMember' | 'bMember', sheet: string, base: string, personField: string, foreignUser: string,
    ) => {
      const foreignEmail = emailOf(foreignUser)
      const missingEmail = `missing-${randomUUID()}@s2a.test`
      for (const [name, path] of paths(sheet, base, personField, foreignEmail)) {
        const foreign = await fx.call(actor, 'GET', path)
        const missing = await fx.call(actor, 'GET', paths(sheet, base, personField, missingEmail).find(row => row[0] === name)![1])
        expect.soft(shape(foreign, [foreignEmail]), `${actor} ${name}`).toBe(shape(missing, [missingEmail]))
        expect.soft(foreign.text.split(foreignEmail).join(''), `${actor} ${name} id`).not.toContain(foreignUser)
      }
    }
    await probe('aMember', a().sheet!, a().base!, personA, fx.users.bMember)
    await probe('bMember', b().sheet!, b().base!, personB, fx.users.aMember)
    const own = await fx.call('aMember', 'GET', `/api/multitable/sheets/${a().sheet}/permission-candidates?limit=20&q=${encodeURIComponent(emailOf(fx.users.aMember))}`)
    expect(own.status, own.text).toBeLessThan(300)
    expect(own.text).toContain(fx.users.aMember)
  })

  it('H4: form share, comments and permission grants stay in the organization', async () => {
    const view = randomUUID()
    await fx.db.query(
      `INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1,$2,$1,'form')`,
      [view, a().sheet],
    )
    const share = (user: string, group: string) => fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${a().sheet}/views/${view}/form-share`, {
      body: { accessMode: 'dingtalk', allowedUserIds: [user], allowedMemberGroupIds: [group] },
    })
    const stored = async () => (await fx.db.query('SELECT config::text AS config FROM meta_views WHERE id = $1', [view])).rows[0].config
    const before = await stored()
    const goneUser = randomUUID()
    const goneGroup = randomUUID()
    const foreignUser = await share(fx.users.bMember, groupA)
    const missingUser = await share(goneUser, groupA)
    sameRefusal(foreignUser, missingUser, [fx.users.bMember], [goneUser], 'form user')
    const foreignGroup = await share(fx.users.aMember, fx.targets.group)
    const missingGroup = await share(fx.users.aMember, goneGroup)
    sameRefusal(foreignGroup, missingGroup, [fx.targets.group], [goneGroup], 'form group')
    expect(await stored()).toBe(before)
    const ownShare = await share(fx.users.aMember, groupA)
    expect(ownShare.status, ownShare.text).toBeLessThan(300)

    const mention = (id: string) => fx.call('aMember', 'POST', '/api/comments', {
      body: { spreadsheetId: a().sheet, rowId: a().record, content: `@[Person](${id})` },
    })
    const foreignMention = await mention(fx.users.bMember)
    const missingMention = await mention(goneUser)
    const mentionView = (reply: Reply, mentioned: string): string => {
      const comment = (reply.data?.data?.comment ?? {}) as { mentions?: unknown; content?: unknown }
      const mentions = JSON.stringify(comment.mentions ?? null).replaceAll(mentioned, '<id>')
      const content = String(comment.content ?? '').replaceAll(mentioned, '<id>')
      return `${reply.status}\n${mentions}\n${content}`
    }
    expect(mentionView(foreignMention, fx.users.bMember)).toBe(mentionView(missingMention, goneUser))
    expect(foreignMention.text).not.toContain(`"${fx.users.bMember}"`)
    if (foreignMention.status < 300) {
      const id = foreignMention.data?.data?.comment?.id as string
      const row = (await fx.db.query('SELECT mentions::text AS mentions FROM meta_comments WHERE id = $1', [id])).rows[0]
      expect(row.mentions).not.toContain(fx.users.bMember)
    }
    const ownMention = await mention(fx.users.aMember)
    expect(ownMention.status, ownMention.text).toBeLessThan(300)
    expect(ownMention.data?.data?.comment?.mentions).toContain(fx.users.aMember)

    const grants = () => count('SELECT count(*)::int AS n FROM spreadsheet_permissions WHERE sheet_id = $1', [a().sheet])
    const grant = (subjectType: string, subjectId: string) => fx.call('aAdmin', 'PUT', `/api/multitable/sheets/${a().sheet}/permissions/${subjectType}/${subjectId}`, {
      body: { accessLevel: 'read' },
    })
    const beforeGrants = await grants()
    const foreignGrant = await grant('user', fx.users.bMember)
    const missingGrant = await grant('user', goneUser)
    sameRefusal(foreignGrant, missingGrant, [fx.users.bMember], [goneUser], 'user grant')
    const foreignGroupGrant = await grant('member-group', fx.targets.group)
    const missingGroupGrant = await grant('member-group', goneGroup)
    sameRefusal(foreignGroupGrant, missingGroupGrant, [fx.targets.group], [goneGroup], 'group grant')
    expect(await grants()).toBe(beforeGrants)
    const ownGrant = await grant('user', fx.users.aMember)
    expect(ownGrant.status, ownGrant.text).toBeLessThan(300)
    expect(await grants()).toBe(beforeGrants + 1)
  })

  it('H4: approval assignees and automation cannot write another organization person', async () => {
    const template = (assignee: string) => ({
      key: `atk-h4-${randomUUID()}`,
      name: 'atk-h4',
      formSchema: { fields: [{ id: 'reason', type: 'text', label: 'Reason', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [assignee] } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
      },
    })
    const goneUser = randomUUID()
    const foreignBody = template(fx.users.bMember)
    const missingBody = template(goneUser)
    const foreign = await fx.call('aAdmin', 'POST', '/api/approval-templates', { body: foreignBody })
    const missing = await fx.call('aAdmin', 'POST', '/api/approval-templates', { body: missingBody })
    const view = (reply: Reply, assignee: string, templateKey: string): string => {
      const body = (reply.data ?? {}) as Record<string, unknown>
      const normalized = JSON.stringify(body).replaceAll(assignee, '<id>')
      return `${reply.status}\n${reply.text.replaceAll(assignee, '<id>').replaceAll(templateKey, '<key>')}\n${normalized}`
    }
    // Creation is ungated by design for this pending family: the oracle is that a foreign
    // person and a missing person stay indistinguishable, not that creation fails.
    expect.soft(view(foreign, fx.users.bMember, foreignBody.key), 'assignee create').toBe(view(missing, goneUser, missingBody.key))
    const foreignId = foreign.data?.id as string | undefined
    const missingId = missing.data?.id as string | undefined
    const publish = (id: string | undefined) => (id
      ? fx.call('aAdmin', 'POST', `/api/approval-templates/${id}/publish`, { body: { policy: { allowRevoke: true } } })
      : Promise.resolve(foreign))
    const foreignPublish = await publish(foreignId)
    const missingPublish = await publish(missingId)
    expect.soft(
      shape(foreignPublish, [fx.users.bMember, foreignBody.key, foreignId ?? '']),
      'assignee publish',
    ).toBe(shape(missingPublish, [goneUser, missingBody.key, missingId ?? '']))
    const publishedDefsOf = (assignee: string) => count(
      'SELECT count(*)::int AS n FROM approval_published_definitions WHERE strpos(runtime_graph::text, $1) > 0',
      [assignee],
    )
    const foreignDefs = await publishedDefsOf(fx.users.bMember)
    const missingDefs = await publishedDefsOf(goneUser)
    expect.soft(foreignDefs, 'assignee published definitions').toBe(missingDefs)
    const submit = (id: string | undefined) => (id
      ? fx.call('aAdmin', 'POST', '/api/approvals', { body: { templateId: id, formData: { reason: 'atk' } } })
      : Promise.resolve(foreignPublish))
    const foreignSubmit = await submit(foreignId)
    const missingSubmit = await submit(missingId)
    expect.soft(
      shape(foreignSubmit, [fx.users.bMember, foreignBody.key, foreignId ?? '']),
      'assignee submit',
    ).toBe(shape(missingSubmit, [goneUser, missingBody.key, missingId ?? '']))
    const instancesOf = (id: string | undefined) => (id
      ? count('SELECT count(*)::int AS n FROM approval_instances WHERE template_id = $1', [id])
      : Promise.resolve(-1))
    const assignmentsOf = (assignee: string) => count(
      'SELECT count(*)::int AS n FROM approval_assignments WHERE assignee_id = $1',
      [assignee],
    )
    const foreignInstances = await instancesOf(foreignId)
    const missingInstances = await instancesOf(missingId)
    const foreignAssignments = await assignmentsOf(fx.users.bMember)
    const missingAssignments = await assignmentsOf(goneUser)
    expect.soft(foreignInstances, 'assignee instances').toBe(missingInstances)
    expect.soft(foreignAssignments, 'assignee assignment rows').toBe(missingAssignments)
    console.info(`H4_APPROVAL_ASSIGNEE ${JSON.stringify({
      createStatus: foreign.status, publishStatus: foreignPublish.status, publishCode: foreignPublish.code ?? null,
      submitStatus: foreignSubmit.status, submitCode: foreignSubmit.code ?? null,
      foreignDefs, missingDefs, foreignInstances, missingInstances, foreignAssignments, missingAssignments,
    })}`)

    const ownBody = template(fx.users.aMember)
    const own = await fx.call('aAdmin', 'POST', '/api/approval-templates', { body: ownBody })
    expect(own.status, own.text).toBeLessThan(300)
    const ownPublished = await fx.call('aAdmin', 'POST', `/api/approval-templates/${own.data.id}/publish`, {
      body: { policy: { allowRevoke: true } },
    })
    expect(ownPublished.status, ownPublished.text).toBeLessThan(300)

    const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { PrincipalNotInOrgError } = await import('../../src/org/principal-wall')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const pool = poolManager.get()
    const executor = new AutomationExecutor({
      eventBus: new EventBus(),
      queryFn: pool.query.bind(pool),
      transaction: handler => pool.transaction(handler),
    })
    const person = fieldId()
    expect((await postField('person', {}, person)).status).toBe(201)
    const recordId = randomUUID()
    await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)', [recordId, a().sheet, {}])
    const write = (userId: string) => executor.runSingleAction(
      { type: 'update_record', config: { fields: { [person]: [userId] } } } as never,
      {
        executionId: randomUUID(), sheetId: a().sheet!, ruleId: a().rule!, recordId,
        actorId: fx.users.aAdmin, ruleCreatedBy: fx.users.aAdmin, recordData: {}, triggerEvent: {},
      } as never,
    )
    const refused = new PrincipalNotInOrgError().message
    const foreignStep = await write(fx.users.bMember)
    const missingStep = await write(goneUser)
    expect(foreignStep).toMatchObject({ status: 'failed', error: refused })
    expect(missingStep).toMatchObject({ status: 'failed', error: refused })
    expect((await fx.db.query('SELECT data, version FROM meta_records WHERE id = $1', [recordId])).rows)
      .toEqual([{ data: {}, version: 1 }])
    const ownStep = await write(fx.users.aMember)
    expect(ownStep.status, ownStep.error).toBe('success')
    expect((await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows[0].data)
      .toEqual({ [person]: [fx.users.aMember] })
  })

  it('does not call DingTalk or WeChat', () => {
    expect(outbound.hosts).toEqual([])
  })
})
