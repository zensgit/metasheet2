import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { ownSheet } from '../org-isolation/entry-points/multitable-writes'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('multitable organization fence over HTTP', () => {
  let fx: MultiOrgFixture
  const root = '/api/multitable'
  const outsiders = ['aAdmin', 'aMember', 'noOrg'] as const
  const attachment = randomUUID()
  const absentAttachments: Reply[] = []
  const base = randomUUID()
  const headers = new Map<ActorKey, Record<string, string>>()
  const request = (actor: ActorKey, method: string, route: string, body?: unknown) =>
    fx.call(actor, method, route, { body, headers: headers.get(actor) })

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    const permission = 'multitable:history-field-audit:grant'
    await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [permission])
    await fx.db.query("INSERT INTO role_permissions (role_id, permission_code) VALUES ('s2a_member', $1) ON CONFLICT DO NOTHING", [permission])
    for (const actor of [...outsiders, 'bMember'] as const) {
      headers.set(actor, { authorization: 'Bearer ' + await fx.freshSession(actor), 'x-tenant-id': fx.orgs.b })
    }
    const { getAttachmentStorageService } = await import('../../src/routes/univer-meta')
    vi.spyOn(getAttachmentStorageService(), 'downloadByKey').mockResolvedValue(Buffer.from(fx.objects.b.marker))
    const route = root + '/attachments/' + attachment
    absentAttachments.push(...await Promise.all(outsiders.map(actor => request(actor, 'GET', route))))
    const { sheet, record } = fx.objects.b.ids
    await fx.db.query(`INSERT INTO multitable_attachments
      (id, sheet_id, record_id, storage_file_id, filename, mime_type, storage_path)
      VALUES ($1, $2, $3, $1, 'sample.txt', 'text/plain', $1)`, [attachment, sheet, record])
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at)
      SELECT 'early-' || n, $1, 'early', now() - interval '1 day' FROM generate_series(1, 201) n`, [fx.objects.b.ids.base])
  }, 600_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
  }, 120_000)

  function sameResponse(actual: Reply, missing: Reply, route: string) {
    expect(missing.status, route).toBeLessThan(500)
    expect.soft([actual.status, actual.text], route).toEqual([missing.status, missing.text])
  }

  it('returns the same bytes for an unknown attachment and one on a foreign sheet', async () => {
    const route = root + '/attachments/' + attachment
    for (const [i, actor] of outsiders.entries()) {
      sameResponse(await request(actor, 'GET', route), absentAttachments[i]!, route)
    }
    expect((await request('bMember', 'GET', route)).text).toBe(fx.objects.b.marker)
  })

  it('checks a base before rename and audit grant, including for a platform administrator with the grant permission', async () => {
    const route = root + '/bases/' + base
    const rename = (actor: ActorKey) => request(actor, 'PATCH', route, { name: 'renamed' })
    const grant = (actor: ActorKey) => request(actor, 'POST', route + '/history-audit-grants', {
      subjectType: 'user', subjectId: fx.users.bAdmin, reason: 'review',
    })
    // These two endpoints echo the requested id. Capture the absent answer before the very same id is allocated.
    const missing = await Promise.all(outsiders.map(async actor => [await rename(actor), await grant(actor)] as const))
    await fx.db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1, $1, $2, $3)', [base, fx.orgs.b, fx.users.bMember])
    for (const [i, actor] of outsiders.entries()) {
      sameResponse(await rename(actor), missing[i]![0], route)
      sameResponse(await grant(actor), missing[i]![1], route)
    }
    expect((await fx.db.query('SELECT name FROM meta_bases WHERE id = $1', [base])).rows).toEqual([{ name: base }])
    expect((await rename('bMember')).status).toBe(200)
    expect((await grant('bMember')).status).toBe(201)
  })

  function reads() {
    const { sheet, base, record, chart } = fx.objects.b.ids
    return [
      [root + '/bases/' + base + '/history/events', base!, sheet!],
      [root + '/sheets/' + sheet + '/records/' + record + '/history', sheet!, record!],
      ['/api/comments?spreadsheetId=' + sheet, sheet!, fx.objects.b.ids.comment!],
      [root + '/sheets/' + sheet + '/charts/' + chart, sheet!, chart!],
      [root + '/sheets/' + sheet + '/export-xlsx?format=csv', sheet!, fx.objects.b.marker],
    ] as const
  }

  it.each(outsiders)('gives %s the exact missing response for history, comments, charts and exports', async actor => {
    for (const [route, id] of reads()) {
      const missing = await request(actor, 'GET', route.replace(id, randomUUID()))
      const reply = await request(actor, 'GET', route)
      sameResponse(reply, missing, route)
      expect(reply.text).not.toContain(fx.objects.b.marker)
    }
  })

  it('serves the owner’s history, comments, charts and export', async () => {
    for (const [route, , marker] of reads()) {
      const reply = await request('bMember', 'GET', route)
      expect.soft(reply.status, route).toBe(200)
      expect.soft(reply.text, route).toContain(marker)
    }
  })

  it('shows the messages of a rule without rows, people or links of another organization', async () => {
    const { a, b } = fx.objects
    const { aMember, bAdmin } = fx.users
    const list = (rule: string, sheet = b.ids.sheet!) => `${root}/sheets/${sheet}/automations/${rule}/dingtalk-person-deliveries`
    const deliveries = async () => {
      const reply = await request('bMember', 'GET', list(b.ids.rule!))
      expect(reply.status, reply.text).toBe(200)
      return new Map<string, any>(reply.data.data.deliveries.map((row: any) => [row.id, row]))
    }
    for (const [id, recipient, rule, org] of [
      ['own', bAdmin, b.ids.rule, fx.orgs.b], ['old', bAdmin, b.ids.rule, null], ['elsewhere', bAdmin, b.ids.rule, fx.orgs.a],
      ['foreign', aMember, b.ids.rule, fx.orgs.b], ['unknown', 'nobody', b.ids.rule, fx.orgs.b],
      ['rule-deleted', aMember, 'deleted', fx.orgs.a],
    ]) {
      await fx.db.query(`INSERT INTO dingtalk_person_deliveries
        (id, local_user_id, dingtalk_user_id, source_type, subject, content, success, status, automation_rule_id, org_id, response_body, error_message)
        VALUES ($1, $2, 'account', 'automation', 'T', 'B', true, 'success', $3, $4, 'reply for account', 'refused for account')`, [id, recipient, rule, org])
    }
    // A link that is left from a connection of the other organization.
    const account = fx.targets.directoryAccounts[1]
    await fx.db.query("INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')", [account, bAdmin])
    try {
      const shown = await deliveries()
      // One that does not say whose it is, is shown to nobody.
      expect.soft([...shown.keys()].sort()).toEqual(['foreign', 'own', 'unknown'])
      const { email } = (await fx.db.query('SELECT email FROM users WHERE id = $1', [bAdmin])).rows[0]
      const contact = { dingtalkUserId: 'account', localUserSubtitle: email, errorMessage: 'refused for account' }
      expect.soft(shown.get('own')).toMatchObject(contact)
      for (const row of shown.values()) expect.soft(row, row.id).not.toHaveProperty('responseBody')
      // Who left, or whose account is switched off: the name of the earlier message stays, the ways to reach them do not.
      for (const [change, back, isActive] of [
        ['UPDATE user_orgs SET is_active = false WHERE user_id = $1', 'UPDATE user_orgs SET is_active = true WHERE user_id = $1', true],
        ['UPDATE users SET is_active = false WHERE id = $1', 'UPDATE users SET is_active = true WHERE id = $1', false],
      ] as const) {
        await fx.db.query(change, [bAdmin])
        const left = (await deliveries()).get('own')
        await fx.db.query(back, [bAdmin])
        expect.soft(left, change).toMatchObject({ localUserLabel: bAdmin, localUserExists: true, localUserIsActive: isActive, status: 'success' })
        for (const field of Object.keys(contact)) expect.soft(left, change).not.toHaveProperty(field)
      }
      expect.soft(shown.get('own')).toMatchObject({ localUserLabel: bAdmin, localUserExists: true, localUserDingTalkLinked: false })
      const withoutIds = ({ id: _id, localUserId: _user, createdAt: _at, ...rest }: any) => rest
      expect.soft(withoutIds(shown.get('foreign'))).toEqual(withoutIds(shown.get('unknown')))
      // The rows of a deleted rule and of a rule elsewhere are asked for like those of a rule that never was.
      for (const rule of ['deleted', a.ids.rule!]) {
        sameResponse(await request('bMember', 'GET', list(rule)), await request('bMember', 'GET', list('never')), list(rule))
      }
      for (const actor of outsiders) {
        sameResponse(await request(actor, 'GET', list(b.ids.rule!)), await request(actor, 'GET', list('never', 'never')), list(b.ids.rule!))
      }
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      const everything = await deliveries()
      expect([...everything.keys()].sort()).toEqual(['elsewhere', 'foreign', 'old', 'own', 'unknown'])
      expect(everything.get('foreign')).toMatchObject({
        localUserLabel: aMember, dingtalkUserId: 'account', responseBody: 'reply for account', errorMessage: 'refused for account',
      })
      expect(everything.get('own')).toMatchObject({ localUserDingTalkLinked: true })
    } finally {
      vi.unstubAllEnvs()
      await fx.db.query('DELETE FROM directory_account_links WHERE directory_account_id = $1', [account])
    }
  })

  it('delivers comment mentions and inbox activity only to readers in the sheet organization', async () => {
    const { CollabService } = await import('../../src/services/CollabService')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const { aAdmin, bAdmin, aMember, bMember, noOrg, moved } = fx.users
    const recipients = [aAdmin, bAdmin, bMember, noOrg]
    const subscribers = vi.spyOn(CollabService.prototype, 'getCommentInboxSubscriberIds').mockReturnValue(recipients)
    const sends = vi.spyOn(CollabService.prototype, 'sendTo')
    const broadcasts = vi.spyOn(CollabService.prototype, 'broadcastTo')
    const queries = vi.spyOn(poolManager.get(), 'query')
    try {
      const { sheet, record } = fx.objects.a.ids
      const body = { spreadsheetId: sheet, rowId: record, content: 'new', mentions: recipients }
      const create = await request('aMember', 'POST', '/api/comments', body)
      expect(create.status).toBe(201)
      const edit = await request('aMember', 'PATCH', '/api/comments/' + create.data.data.comment.id, {
        content: 'edited', mentions: [...recipients, aMember, moved],
      })
      expect(edit.status).toBe(200)
      const activity = broadcasts.mock.calls.filter(([, event]) => event === 'comment:activity')
      expect.soft(activity.map(([room, , , org]) => [room, org])).toEqual([
        ['comments-inbox:' + aAdmin, fx.orgs.a], ['comments-inbox:' + aAdmin, fx.orgs.a],
      ])
      expect.soft(sends.mock.calls.filter(([, event]) => event === 'comment:mention').map(([id, , , org]) => [id, org]))
        .toEqual([[aAdmin, fx.orgs.a], [moved, fx.orgs.a]])
      const batches = queries.mock.calls.filter(([sql, args]) =>
        sql.includes('user_orgs') && Array.isArray(args?.[0]) && args[1] === sheet)
      // A comment keeps the mentions of members only, so nobody else is asked about when they are sent.
      expect(batches.map(([, args]) => args?.[0])).toEqual([recipients, [aAdmin], recipients, [moved]])
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      sends.mockClear()
      broadcasts.mockClear()
      queries.mockClear()
      expect((await request('aMember', 'POST', '/api/comments', body)).status).toBe(201)
      expect(sends.mock.calls).toContainEqual([bAdmin, 'comment:mention', expect.anything()])
      expect(broadcasts.mock.calls).toContainEqual(['comments-inbox:' + bAdmin, 'comment:activity', expect.anything()])
      expect(queries.mock.calls.some(([sql, args]) =>
        sql.includes('user_orgs') && Array.isArray(args?.[0]) && args[1] === sheet)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      subscribers.mockRestore()
      sends.mockRestore()
      broadcasts.mockRestore()
      queries.mockRestore()
    }
  })

  it('filters approval mentions in one batch by the active organization of the instance', async () => {
    const { CollabService } = await import('../../src/services/CollabService')
    const { notifyApprovalCommentMentions } = await import('../../src/services/approval-comment-service')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const { aAdmin, bAdmin, bMember, noOrg } = fx.users
    const input = {
      instanceId: fx.objects.b.ids.approval!, commentId: randomUUID(), authorId: bMember,
      mentions: [aAdmin, bAdmin, noOrg, fx.targets.users.bind],
    }
    const sends = vi.spyOn(CollabService.prototype, 'sendTo')
    const queries = vi.spyOn(poolManager.get(), 'query')
    try {
      vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
      await notifyApprovalCommentMentions(input)
      expect.soft(sends.mock.calls.map(([id, , , org]) => [id, org])).toEqual([[bAdmin, fx.orgs.b]])
      const batches = () => queries.mock.calls.filter(([sql, args]) =>
        sql.includes('user_orgs') && Array.isArray(args?.[0]) && args[1] === input.instanceId)
      expect.soft(batches()).toHaveLength(1)
      sends.mockClear()
      await fx.db.query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [fx.orgs.b])
      try {
        await notifyApprovalCommentMentions(input)
        expect.soft(sends).not.toHaveBeenCalled()
      } finally {
        await fx.db.query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [fx.orgs.b])
      }
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      sends.mockClear()
      queries.mockClear()
      await notifyApprovalCommentMentions(input)
      expect(sends.mock.calls.map(([id]) => id)).toEqual([aAdmin, bAdmin])
      expect(batches()).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
      sends.mockRestore()
      queries.mockRestore()
    }
  })

  it('fences bulk preview and cached commits before reading fields or cached values', async () => {
    const { sheet, field, record } = fx.objects.b.ids
    const check = (actor: ActorKey, id: string) => {
      const path = root + '/sheets/' + id + '/ai/shortcut/'
      return Promise.all([
        request(actor, 'POST', path + 'bulk-preview', { fieldId: field, scope: 'sheet' }),
        request(actor, 'POST', path + 'bulk-commit', { runId: 'absent', recordIds: [record] }),
      ])
    }
    for (const actor of outsiders) {
      const absent = await check(actor, randomUUID())
      const foreign = await check(actor, sheet!)
      for (const [i, reply] of foreign.entries()) {
        expect(reply.status).toBe(actor === 'noOrg' ? 403 : 404)
        sameResponse(reply, absent[i]!, actor)
      }
    }
    const [preview, commit] = await check('bMember', sheet!)
    expect(preview.text).toContain('no persisted aiShortcut config')
    expect(commit.data.outcomes).toEqual([{ recordId: record, outcome: 'not_in_cache' }])
  })

  it('fences single-record shortcuts and formula prompts before provider preflight', async () => {
    const { AiProviderClient } = await import('../../src/services/ai-provider-client')
    const preflight = vi.spyOn(AiProviderClient.prototype, 'preflight').mockReturnValue({ ok: false, message: 'offline' })
    const { sheet, field, record } = fx.objects.b.ids
    const check = (actor: ActorKey, id: string) => {
      const path = root + '/sheets/' + id + '/ai/'
      return Promise.all([
        request(actor, 'POST', path + 'shortcut/preview', { fieldId: field, recordId: record }),
        request(actor, 'POST', path + 'shortcut/run', { fieldId: field, recordId: record }),
        request(actor, 'POST', path + 'suggest-formula', { instruction: 'Sum the amounts' }),
      ])
    }
    try {
      for (const actor of outsiders) {
        const absent = await check(actor, randomUUID())
        const foreign = await check(actor, sheet!)
        for (const [i, reply] of foreign.entries()) {
          expect(reply.status).toBe(actor === 'noOrg' ? 403 : 404)
          sameResponse(reply, absent[i]!, actor)
        }
      }
      expect(preflight).not.toHaveBeenCalled()
      const [preview, run, formula] = await check('bMember', sheet!)
      expect(preview.text).toContain('no persisted aiShortcut config')
      expect(run.text).toContain('no persisted aiShortcut config')
      expect(formula.text).toContain('AI_BLOCKED')
      expect(preflight).toHaveBeenCalledOnce()
    } finally {
      preflight.mockRestore()
    }
  })

  it('looks up earlier entries for a sheet of another organization as for one that is not there', async () => {
    const { base, sheet, record } = fx.objects.b.ids
    const id = `sheet-${randomUUID()}`
    const lookup = (actor: ActorKey, sheetId: string) =>
      request(actor, 'POST', `${root}/sheets/${sheetId}/stock-prep-fill-history`, { recordIds: [record] })
    // The refusal names the sheet that was asked for: one id, before and after the other organization has a sheet with it.
    const answers = async () => Promise.all(outsiders.map(async actor => {
      const { status, code, text } = await lookup(actor, id)
      return { actor, status, code, text }
    }))
    const missing = await answers()
    // A session without an organization is told so before any sheet is looked up.
    expect(missing.map(({ actor, status, code }) => [actor, status, code]))
      .toEqual(outsiders.map(actor => actor === 'noOrg' ? [actor, 403, 'SESSION_ORG_REQUIRED'] : [actor, 404, 'NOT_FOUND']))
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [id, base])
    try {
      expect(await answers()).toEqual(missing)
      // The sheets are there for their own organization, and are no stock-preparation sheets.
      for (const own of [id, sheet!]) expect((await lookup('bMember', own)).status).toBe(403)
    } finally {
      await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [id])
    }
  })

  it('applies the sheet limit after the fence', async () => {
    const list = await request('aAdmin', 'GET', root + '/sheets')
    expect(list.data.data.sheets).toContainEqual(expect.objectContaining({ id: fx.objects.a.ids.sheet }))
    expect(list.text).not.toContain(fx.objects.b.ids.base)
    expect((await request('bMember', 'GET', root + '/sheets')).data.data.sheets).toHaveLength(200)
  })

  it('retains deployment-wide administrator responses in compatibility mode', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try {
      for (const [route, , marker] of [...reads(), [root + '/attachments/' + attachment, attachment, fx.objects.b.marker] as const]) {
        const reply = await request('aAdmin', 'GET', route)
        expect.soft(reply.status, route).toBe(200)
        expect.soft(reply.text, route).toContain(marker)
      }
      const list = await request('aAdmin', 'GET', root + '/sheets')
      expect(list.data.data.sheets).toHaveLength(200)
      expect(list.text).toContain(fx.objects.b.ids.base)
      const route = root + '/bases/' + fx.objects.b.ids.base
      expect((await request('aAdmin', 'PATCH', route, { name: 'compatibility' })).status).toBe(200)
      expect((await request('aAdmin', 'POST', route + '/history-audit-grants', {
        subjectType: 'user', subjectId: fx.users.bAdmin, reason: 'review',
      })).status).toBe(201)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('binds cached sheet and field metadata to the caller even when the cache is warm', async () => {
    const { loadFieldsForSheet, loadSheetRow } = await import('../../src/multitable/loaders')
    const query = fx.db.query.bind(fx.db)
    const { sheet, field } = fx.objects.b.ids
    const sheets = new Map(), fields = new Map()
    const owner = { actingOrgId: fx.orgs.b }
    expect(await loadSheetRow(query, sheet!, sheets, owner)).toMatchObject({ id: sheet })
    expect(await loadFieldsForSheet(query, sheet!, fields, owner)).toContainEqual(expect.objectContaining({ id: field }))
    for (const scope of [{ authenticatedTenantId: fx.orgs.a }, {}]) {
      expect.soft(await loadSheetRow(query, sheet!, sheets, scope)).toBeNull()
      expect.soft(await loadFieldsForSheet(query, sheet!, fields, scope)).toEqual([])
    }
  })

  it('requires both the project registration and the organization of the actual plugin sheet', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { assertPluginOwnsObject, assertPluginOwnsSheet, isSheetOwnedByProject, readSheetChangeTimes } =
      await import('../../src/multitable/plugin-scope')
    const { getObjectSheetId } = await import('../../src/multitable/provisioning')
    const query = fx.db.query.bind(fx.db)
    const projectId = fx.orgs.b + ':integration-core'
    const pluginName = 'plugin-integration-core'
    const sheetIds: string[] = []
    for (const org of ['a', 'b'] as const) {
      const sheetId = getObjectSheetId(projectId, org)
      sheetIds.push(sheetId)
      await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, fx.objects[org].ids.base])
      await query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
        VALUES ($1, $2, $3, $4)`, [sheetId, projectId, org, pluginName])
    }
    const [other, own] = sheetIds as [string, string]
    const changes = (includeRowStats?: boolean) => readSheetChangeTimes(query, { projectId, sheetIds, includeRowStats })
    expect.soft(await changes()).toEqual([{ sheetId: own, changedAt: null }])
    expect.soft(await changes(true)).toEqual([{ sheetId: own, changedAt: null, rowCount: 0, versionSum: '0' }])
    expect.soft(await isSheetOwnedByProject(query, other, projectId)).toBe(false)
    expect.soft(await assertPluginOwnsObject(query, { pluginName, projectId, objectId: 'a' })).toBe(false)
    expect(await assertPluginOwnsObject(query, { pluginName, projectId, objectId: 'b' })).toBe(true)
    expect(await assertPluginOwnsSheet(query, { pluginName, sheetId: own })).toBe(true)
    await tenantContext.runAsync(fx.orgs.a, async () => {
      expect.soft(await changes()).toEqual([])
      expect.soft(await changes(true)).toEqual([])
      expect.soft(await isSheetOwnedByProject(query, own, projectId)).toBe(false)
      expect.soft(await assertPluginOwnsObject(query, { pluginName, projectId, objectId: 'b' })).toBe(false)
      expect.soft(await assertPluginOwnsSheet(query, { pluginName, sheetId: own })).toBe(false)
    })
  })

  it('hands a plugin the ordinary sheets of the organization of the session, and no sheet of another one', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { getObjectSheetId } = await import('../../src/multitable/provisioning')
    const pluginName = 'plugin-integration-core'
    const { records } = fx.pluginContext(pluginName).api.multitable
    const { base, sheet, record } = fx.objects.b.ids
    // Made for a project of the other organization, although its base is here: no ordinary sheet of either.
    const projectId = fx.orgs.a + ':integration-core'
    const mixed = getObjectSheetId(projectId, 'mixed')
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [mixed, base])
    await fx.db.query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
      VALUES ($1, $2, 'mixed', $3)`, [mixed, projectId, pluginName])
    // The snapshot of a plugin's sheet has a refusal of its own, which only its organization gets.
    const snapshot = 'sheet-snapshot'
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, copied_from_kind)
      VALUES ($1, $2, 'snapshot', 'plugin-managed')`, [snapshot, fx.objects.a.ids.base])

    const list = (sheetId: string) => records.listRecords({ sheetId }) as Promise<Array<{ id: string }>>
    expect((await tenantContext.runAsync(fx.orgs.b, () => list(sheet!))).map(row => row.id)).toContain(record)
    for (const [org, sheetId] of [
      ['a', sheet], ['b', fx.objects.a.ids.sheet], ['b', snapshot], ['b', mixed], ['b', 'sheet-nobody-has'], [null, sheet],
    ] as const) {
      for (const work of [() => list(sheetId!), () => records.createRecord({ sheetId, data: {} })]) {
        await expect.soft(org ? tenantContext.runAsync(fx.orgs[org], work) : work()).rejects.toMatchObject({
          message: `Plugin ${pluginName} cannot access multitable sheet ${sheetId}; owned by unregistered`,
        })
      }
    }
  })

  it('does not read or stamp a grid-export closure outside the initiating project', async () => {
    const { getObjectSheetId } = await import('../../src/multitable/provisioning')
    const { closeSheetGridExport, readSheetGridExportClosure } = await import('../../src/services/sheet-grid-export-closure-service')
    const client = await fx.db.connect()
    try {
      const query = client.query.bind(client)
      await query('BEGIN')
      const sheetId = getObjectSheetId(fx.orgs.b + ':integration-core', 'closure')
      await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, fx.objects.b.ids.base])
      for (const access of [{ actingOrgId: fx.orgs.a }, {}]) {
        expect.soft(await readSheetGridExportClosure(query, { sheetId, access })).toMatchObject({ present: false })
        await expect.soft(closeSheetGridExport(query, { sheetId, access })).rejects.toMatchObject({ liveness: 'absent' })
      }
      const target = { sheetId, access: { actingOrgId: fx.orgs.b } }
      expect(await closeSheetGridExport(query, target)).toMatchObject({ alreadyClosed: false })
      expect(await readSheetGridExportClosure(query, target)).toMatchObject({ present: true, closure: 'stock_prep_pilot' })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('keeps field permission inspection and writes in the operator’s organization', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { StockPreparationFieldPermissionsService } = await import('../../src/services/stock-preparation-field-permissions')
    const service = new StockPreparationFieldPermissionsService()
    const sheetId = fx.objects.b.ids.sheet!, fieldId = fx.objects.b.ids.field!
    const input = { sheetId, entries: [{ fieldId, roleId: 'user' }], packId: 'sample' }
    const region = { ...input, reconcile: { fieldIds: [fieldId], roleIds: ['user'] } }
    await tenantContext.runAsync(fx.orgs.b, async () => {
      expect(await service.applyRoleWriteScopes(input)).toMatchObject({ applied: 1 })
      expect((await service.listRoleWriteScopes({ sheetId })).entries).toHaveLength(1)
      expect(await service.findMissingFieldIds({ sheetId, fieldIds: [fieldId] })).toEqual({ missing: [] })
    })
    await tenantContext.runAsync(fx.orgs.a, async () => {
      expect.soft((await service.listRoleWriteScopes({ sheetId })).entries).toEqual([])
      expect.soft(await service.findMissingFieldIds({ sheetId, fieldIds: [fieldId] })).toEqual({ missing: [fieldId] })
      const absent = await service.classifyRoleWriteScopeRegion({ ...region, sheetId: 'missing' })
      expect.soft(await service.classifyRoleWriteScopeRegion(region)).toEqual({ ...absent, sheetId })
      await expect.soft(service.applyRoleWriteScopes(input)).rejects.toMatchObject({ reason: 'SHEET_NOT_FOUND' })
    })
  })

  it('keeps a conflicting field or view id on its original sheet', async () => {
    const { ensureFields, ensureView, findObjectView, getObjectSheetId, getObjectViewId } = await import('../../src/multitable/provisioning')
    const query = fx.db.query.bind(fx.db)
    const projectId = fx.orgs.a + ':integration-core', objectId = 'layout'
    const sheetId = getObjectSheetId(projectId, objectId)
    const viewId = getObjectViewId(projectId, objectId, 'grid')
    await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, fx.objects.a.ids.base])
    await query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, 'original', 'grid')", [viewId, fx.objects.b.ids.sheet])
    const fieldId = fx.objects.b.ids.field!
    const descriptor = { id: 'grid', objectId, name: 'replacement', type: 'grid' as const }
    expect.soft(await findObjectView({ query, projectId, objectId, viewId: 'grid' })).toBeNull()
    await expect.soft(ensureView({ query, projectId, sheetId, descriptor })).rejects.toThrow('Failed to ensure view')
    await expect.soft(ensureFields({ query, sheetId, fields: [{ id: fieldId, name: 'replacement', type: 'string' }] })).rejects.toMatchObject({ code: 'FIELD_ID_TAKEN' })
    // Some provisioning ports return rows alone. A skipped insert must still fail the entire ensure.
    const rowsOnly = async (sql: string, params?: unknown[]) => ({ rows: (await query(sql, params)).rows })
    await expect.soft(ensureFields({
      query: rowsOnly, sheetId, fields: [{ id: fieldId, name: 'replacement', type: 'string' }], overwriteMode: 'preserve',
    })).rejects.toMatchObject({ code: 'FIELD_ID_TAKEN' })
    expect.soft((await query('SELECT name FROM meta_views WHERE id = $1', [viewId])).rows[0].name).toBe('original')
    expect((await query('SELECT name FROM meta_fields WHERE id = $1', [fieldId])).rows[0].name).not.toBe('replacement')
  })

  it('starts one approval for merged rows in the organization of their sheet, and none for a suspended one or a rule whose creator left it or moved to another', async () => {
    const { eventBus } = await import('../../src/integration/events/event-bus')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const { AutomationBatchWorker } = await import('../../src/multitable/automation-batch-worker')
    const { readBatchApprovalChoice } = await import('../../src/multitable/automation-batch-approval')
    const query = fx.db.query.bind(fx.db)
    // The first organization of an installation is never suspended, so this happens in the other one.
    const { sheet, record } = await ownSheet(fx, 'b')
    const creator = fx.users.bMember
    const made = await request('bMember', 'POST', '/api/approval-templates', {
      key: 'merged-' + randomUUID(), name: 'merged', formSchema: { fields: [] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [fx.users.bAdmin] } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
      },
    })
    expect(made.status, made.text).toBeLessThan(300)
    const templateId = made.data.id as string
    const published = await request('bMember', 'POST', `/api/approval-templates/${templateId}/publish`, { policy: { allowRevoke: true } })
    expect(published.status, published.text).toBe(200)
    await query(`INSERT INTO multitable_batch_result_configs (sheet_id, updated_by, workflow) VALUES ($1, $2, $3)`,
      [sheet, creator, JSON.stringify({ templateId })])
    const { pin } = await readBatchApprovalChoice(query, sheet!, creator, templateId)
    const config = JSON.stringify({ mergeRows: { templateId, quietSeconds: 60 }, batchApprovalPin: pin })
    const ruleId = 'merged-' + randomUUID()
    await query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by, execution_mode)
      VALUES ($1, $2, 'merged', 'record.created', 'start_approval', $3, true, $4, 'workflow_job_v1')`, [ruleId, sheet, config, creator])
    const worker = new AutomationBatchWorker({
      eventBus, queryFn: query, transaction: work => poolManager.get().transaction(({ query: tx }) => work({ query: tx })),
    })
    const deliver = async (recordId: string) => {
      const id = randomUUID()
      await query(`INSERT INTO meta_automation_batches (id, sheet_id, rule_id, action_key, action_type, status, due_at, row_count, approval_plan_id, approval_revision)
        SELECT $1, sheet_id, id, '0', 'start_approval', 'open', now() + interval '1 hour', 1, gen_random_uuid(), date_trunc('milliseconds', updated_at)
          FROM automation_rules WHERE id = $2`, [id, ruleId])
      await query('INSERT INTO meta_automation_batch_rows (batch_id, record_id, live_record_id, root_hash) VALUES ($1, $2, $2, $3)', [id, recordId, id])
      await query("UPDATE meta_automation_batches SET status = 'sealed', due_at = now() WHERE id = $1", [id])
      return vi.waitFor(async () => {
        await worker.scan()
        const { rows } = await query('SELECT status, reason, approval_instance_id AS approval FROM meta_automation_batches WHERE id = $1 AND finished_at IS NOT NULL', [id])
        expect(rows).toHaveLength(1)
        return rows[0]
      }, { timeout: 20_000, interval: 200 })
    }
    const approvals = async () => (await query(
      `SELECT id, org_id, requester_snapshot ->> 'id' AS requester FROM approval_instances WHERE template_id = $1`, [templateId])).rows

    const sent = await deliver(record!)
    expect(sent).toEqual({ status: 'sent', reason: null, approval: expect.any(String) })
    const started = [{ id: sent.approval, org_id: fx.orgs.b, requester: creator }]
    expect(await approvals()).toEqual(started)

    const another = async () => {
      const id = randomUUID()
      await query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, '{}')", [id, sheet])
      return id
    }
    const waiting = await another()
    await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [fx.orgs.b])
    try {
      expect.soft(await deliver(waiting)).toEqual({ status: 'failed', reason: 'creator_unauthorized', approval: null })
      expect.soft(await approvals()).toEqual(started)
    } finally {
      await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [fx.orgs.b])
    }
    await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [creator, fx.orgs.b])
    try {
      expect.soft(await deliver(await another())).toEqual({ status: 'failed', reason: 'creator_unauthorized', approval: null })
      expect.soft(await approvals()).toEqual(started)
      // The permissions of the creator are still there, and an approval goes to the one organization its requester is in.
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [creator, fx.orgs.a])
      expect.soft(await deliver(await another())).toEqual({ status: 'failed', reason: 'creator_unauthorized', approval: null })
      expect(await approvals()).toEqual(started)
    } finally {
      await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [creator, fx.orgs.a])
      await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2', [creator, fx.orgs.b])
    }
  }, 60_000)

  it('sends a batch for the organization of its sheet: its linked record is read there, and an approval of another is not kept', async () => {
    const { previewBatchPush, sendBatchPushGroup } = await import('../../src/multitable/batch-push-service')
    const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
    const query = fx.db.query.bind(fx.db), product = new ApprovalProductService()
    const { sheet, record } = await ownSheet(fx, 'a')
    const userId = fx.users.aMember
    const made = await request('aMember', 'POST', '/api/approval-templates', {
      key: 'linked-' + randomUUID(), name: 'linked',
      formSchema: { fields: [{ id: 'linked', type: 'record-link', label: 'linked', required: true, props: { baseId: fx.objects.a.ids.base, sheetId: sheet } }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [fx.users.aAdmin] } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
      },
    })
    expect(made.status, made.text).toBeLessThan(300)
    const templateId = made.data.id as string
    const published = await request('aMember', 'POST', `/api/approval-templates/${templateId}/publish`, { policy: { allowRevoke: true } })
    expect(published.status, published.text).toBe(200)
    const definitionId = (await query(`SELECT d.id FROM approval_published_definitions d JOIN approval_templates t
      ON t.active_version_id = d.template_version_id WHERE t.id = $1 AND d.is_active`, [templateId])).rows[0].id as string
    const send = async (org: { authenticatedTenantId?: string; actingOrgId?: string }, before = async () => {}, by = product) => {
      const access = { userId, ...org }
      const plan = await previewBatchPush(access, sheet!, { operationId: randomUUID(), recordIds: [record!], groupFieldIds: [] })
      await before()
      return sendBatchPushGroup(query, by, access, plan.id, plan.groups[0]!.id, { templateId, definitionId, formData: { linked: { recordId: record } } })
    }
    const approvals = async () => (await query('SELECT id, org_id FROM approval_instances WHERE template_id = $1 ORDER BY id', [templateId])).rows

    // With a session, and as work without one that acts for the organization of the sheet.
    const sent = [await send({ authenticatedTenantId: fx.orgs.a }), await send({ actingOrgId: fx.orgs.a })].map(group => group!.instance_id as string)
    const started = sent.sort().map(id => ({ id, org_id: fx.orgs.a }))
    expect(await approvals()).toEqual(started)

    // One that says it came out in another organization than the sheet's.
    const elsewhere = Object.create(product, { createApproval: { value: (...[request, requester, binding]: Parameters<typeof product.createApproval>) =>
      product.createApproval(request, requester, { ...binding!, bind: (q, created) => binding!.bind(q, { ...created, orgId: fx.orgs.b }) }) } }) as typeof product
    await expect(send({ authenticatedTenantId: fx.orgs.a }, undefined, elsewhere)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
    expect(await approvals()).toEqual(started)

    try {
      await expect(send({ authenticatedTenantId: fx.orgs.a }, async () => {
        await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [userId, fx.orgs.a])
        await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, fx.orgs.b])
      })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
      expect(await approvals()).toEqual(started)
    } finally {
      await query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [userId, fx.orgs.b])
      await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2', [userId, fx.orgs.a])
    }
  }, 60_000)
})
