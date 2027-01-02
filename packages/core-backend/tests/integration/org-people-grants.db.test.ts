import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL required for organization grants')

function expectOk(reply: Reply) {
  expect(reply.status, reply.text).toBeGreaterThanOrEqual(200)
  expect(reply.status, reply.text).toBeLessThan(300)
}

function expectRefused(reply: Reply) {
  expect(reply.status, reply.text).toBe(422)
  expect(reply.data).toEqual({ ok: false, error: {
    code: 'PRINCIPAL_NOT_IN_ORG', message: 'A person or member group named here does not belong to this organization',
  } })
}

describe.runIf(baseUrl)('people named by a platform administrator', () => {
  let fx: MultiOrgFixture
  const groupA = randomUUID()
  let auditAuthorization: string
  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [groupA, 'Local', fx.orgs.a])
    const code = 'multitable:history-field-audit:grant'
    await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
    await fx.db.query("INSERT INTO role_permissions (role_id, permission_code) VALUES ('admin', $1) ON CONFLICT DO NOTHING", [code])
    auditAuthorization = 'Bearer ' + await fx.freshSession('aAdmin')
  }, 600_000)
  afterAll(async () => { await fx?.close() }, 120_000)
  afterEach(() => {
    mode.strict = true
    vi.unstubAllEnvs()
  })

  const admin = (method: string, route: string, body?: unknown) => fx.call('aAdmin', method, route, { body })
  /** A view made by a request, under the id the server gives it. */
  async function newView(body: Record<string, unknown>): Promise<string> {
    const reply = await admin('POST', '/api/multitable/views', body)
    expectOk(reply)
    return reply.data.data.view.id
  }

  /** The answer to a request that finds the row locked and goes on once the other write is there. */
  async function overtaken(statement: string, params: readonly unknown[], ask: () => Promise<Reply>): Promise<Reply> {
    const holder = await fx.db.connect()
    try {
      await holder.query('BEGIN')
      const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await holder.query(statement, [...params])
      const reply = ask()
      await vi.waitFor(async () => {
        const { rows } = await fx.db.query(
          'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))', [pid],
        )
        expect(rows.length).toBeGreaterThan(0)
      }, { timeout: 5000 })
      await holder.query('COMMIT')
      return await reply
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
  }

  /** The restore itself, to be asked for after its preview. */
  async function previewConfig(sheet: string, revisionId: string, confirm?: 'revert-permission' | 'undelete'): Promise<() => Promise<Reply>> {
    const path = `/api/multitable/sheets/${sheet}/config-restore`
    const preview = await admin('POST', `${path}-preview`, { revisionId })
    expectOk(preview)
    return () => admin('POST', `${path}-execute`, { revisionId, previewToken: preview.data.data.previewToken, confirm })
  }
  const restoreConfig = async (...revision: Parameters<typeof previewConfig>) => (await previewConfig(...revision))()

  function permission(scope: string, subjectType: string, subjectId: string, ids = fx.objects.a.ids) {
    const prefix = '/api/multitable'
    const path = `${prefix}/sheets/${ids.sheet}`
    const subject = `${subjectType}/${subjectId}`
    const records = `${path}/records/${ids.record}/permissions`
    const history = `${prefix}/bases/${ids.base}/history-audit-grants`
    const audit = (method: string, suffix: string) => fx.call('aAdmin', method, history + suffix, {
      body: method === 'POST' ? { subjectType, subjectId } : undefined, headers: { authorization: auditAuthorization },
    })
    const rows = async () => {
      const [sql, owner] = scope === 'history' ? ['SELECT id FROM meta_history_audit_grants WHERE revoked_at IS NULL AND base_id', ids.base]
        : scope === 'view' ? ['SELECT permission FROM meta_view_permissions WHERE view_id', ids.view]
          : scope === 'field' ? ['SELECT visible FROM field_permissions WHERE field_id', ids.field]
            : scope === 'record' ? ['SELECT id FROM record_permissions WHERE record_id', ids.record]
              : ['SELECT perm_code FROM spreadsheet_permissions WHERE sheet_id', ids.sheet]
      return (await fx.db.query(`${sql} = $1 AND subject_type = $2 AND subject_id = $3`, [owner, subjectType, subjectId])).rows
    }
    const write = async (remove = false) => {
      if (scope === 'history') return remove ? audit('DELETE', '/' + (await rows())[0].id) : audit('POST', '')
      if (scope === 'record') return remove
        ? admin('DELETE', `${records}/${(await rows())[0].id}`)
        : admin('PUT', records, { subjectType, subjectId, accessLevel: 'none' })
      if (scope === 'view') return admin('PUT', `${prefix}/views/${ids.view}/permissions/${subject}`, { permission: remove ? 'none' : 'read' })
      if (scope === 'field') return admin('PUT', `${path}/field-permissions/${ids.field}/${subject}`, remove ? { remove } : { visible: false })
      return admin('PUT', `${path}/permissions/${subject}`, { accessLevel: remove ? 'none' : 'read' })
    }
    return { rows, write }
  }

  describe.each(['sheet', 'view', 'field', 'record', 'history'])('%s rights', scope => {
    it.each(['user', 'member-group'])('checks a %s only on grant', async kind => {
      const foreign = permission(scope, kind, kind === 'user' ? fx.users.bMember : fx.targets.group)
      const local = permission(scope, kind, kind === 'user' ? fx.users.aMember : groupA)
      expectRefused(await foreign.write())
      expectRefused(await permission(scope, kind, randomUUID()).write())
      expect(await foreign.rows()).toHaveLength(0)
      expectOk(await local.write())
      expect(await local.rows()).toHaveLength(1)
      expectOk(await local.write(true))
      mode.strict = false
      expectOk(await foreign.write())
      expect(await foreign.rows()).toHaveLength(1)
      mode.strict = true
      expectOk(await foreign.write(true))
      expect(await foreign.rows()).toHaveLength(0)
    })

    it('leaves role grants unchanged', async () => {
      const role = permission(scope, 'role', 'user')
      expectOk(await role.write())
      expect(await role.rows()).toHaveLength(1)
      expectOk(await role.write(true))
    })
  })

  it.each(['sheet', 'view', 'field', 'record'])('checks inherited %s rights before committing a copy', async scope => {
    const ids = fx.objects.mover.ids
    const kind = scope === 'view' || scope === 'field' ? 'member-group' : 'user'
    const foreign = permission(scope, kind, kind === 'user' ? fx.users.bMember : fx.targets.group, ids)
    const local = permission(scope, kind, kind === 'user' ? fx.users.aMember : groupA, ids)
    const name = randomUUID()
    const copy = () => admin('POST', `/api/multitable/sheets/${ids.sheet}/copy`, {
      name, withData: true, permissionMode: 'inherit',
    })
    mode.strict = false
    expectOk(await foreign.write())
    try {
      mode.strict = true
      expectRefused(await copy())
      expect((await fx.db.query('SELECT id FROM meta_sheets WHERE name = $1', [name])).rows).toEqual([])
      mode.strict = false
      expectOk(await copy())
    } finally {
      mode.strict = true
      expectOk(await foreign.write(true))
    }
    expectOk(await local.write())
    expectOk(await admin('POST', `/api/multitable/sheets/${ids.sheet}/copy`, {
      name: randomUUID(), withData: true, permissionMode: 'inherit',
    }))
    expectOk(await local.write(true))
  })

  it.each([true, false])('gives nobody who has left a right in a copy, strict=%s', async strict => {
    const { base } = fx.objects.a.ids
    const ids = { sheet: randomUUID(), view: randomUUID(), field: randomUUID(), record: randomUUID() }
    const shared = { ...ids, view: randomUUID(), record: randomUUID() }
    await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Rights')", [ids.sheet, base])
    await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, 'Title', 'string')", [ids.field, ids.sheet])
    await fx.db.query("INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $3, 'closed view', 'grid'), ($2, $3, 'shared view', 'grid')",
      [ids.view, shared.view, ids.sheet])
    await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $3, '{}', 1), ($2, $3, '{}', 1)",
      [ids.record, shared.record, ids.sheet])
    const { delegate, aMember } = fx.users
    const group = randomUUID()
    await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, group, fx.orgs.a])
    for (const [subjectType, subjectId] of [['user', delegate], ['member-group', group]] as const) {
      for (const scope of ['sheet', 'view', 'field', 'record']) expectOk(await permission(scope, subjectType, subjectId, ids).write())
      expectOk(await permission('view', subjectType, subjectId, shared).write())
      expectOk(await admin('PUT', `/api/multitable/sheets/${ids.sheet}/records/${shared.record}/permissions`, { subjectType, subjectId, accessLevel: 'write' }))
    }
    for (const scope of ['sheet', 'view']) expectOk(await permission(scope, 'user', aMember, shared).write())
    await fx.db.query('DELETE FROM platform_member_groups WHERE id = $1', [group])
    const setMember = (active: boolean) => fx.db.query('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [delegate, fx.orgs.a, active])
    await setMember(false)
    mode.strict = strict
    const reply = await admin('POST', `/api/multitable/sheets/${ids.sheet}/copy`, { withData: true, permissionMode: 'inherit' })
    await setMember(true)
    expectOk(reply)

    const { sheet, summary } = reply.data.data
    const { rows } = await fx.db.query(`SELECT 'sheet' AS scope, subject_id AS id FROM spreadsheet_permissions WHERE sheet_id = $1
      UNION ALL SELECT v.name, p.subject_id FROM meta_view_permissions p JOIN meta_views v ON v.id = p.view_id WHERE v.sheet_id = $1
      UNION ALL SELECT 'field', subject_id FROM field_permissions WHERE sheet_id = $1
      UNION ALL SELECT 'record ' || access_level, subject_id FROM record_permissions WHERE sheet_id = $1`, [sheet.id])
    const holders = (scope: string) => rows.filter(row => row.scope === scope).map(row => row.id).sort()
    const left = [delegate, group].sort()
    const everybody = [...left, aMember].sort()
    expect(holders('sheet')).toEqual(strict ? [aMember] : everybody)
    expect(holders('shared view')).toEqual(strict ? [aMember] : everybody)
    expect(holders('record write')).toEqual(strict ? [] : left)
    // These rows take something away, and a view without any row would be open to everybody who reads the copy.
    for (const scope of ['closed view', 'field', 'record none']) expect(holders(scope)).toEqual(left)
    expect(summary).toMatchObject(strict
      ? { permissionRowCount: 1, viewPermissionRowCount: 3, fieldPermissionRowCount: 2, recordPermissionRowCount: 2 }
      : { permissionRowCount: 3, viewPermissionRowCount: 5, fieldPermissionRowCount: 2, recordPermissionRowCount: 4 })
  })

  it('rechecks a restored right but permits revocation after the holder leaves', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERMISSION_REVERT', 'true')
    const { sheet } = fx.objects.a.ids
    const user = fx.users.moved
    const path = `/api/multitable/sheets/${sheet}`
    const grant = permission('sheet', 'user', user)
    expectOk(await grant.write())
    expectOk(await admin('PUT', `${path}/permissions/user/${user}`, { accessLevel: 'write' }))
    const { rows } = await fx.db.query(
      `SELECT id, action FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'permission' AND entity_id = $2`,
      [sheet, 'sheet:' + JSON.stringify(['user', user])],
    )
    const restore = (action: string) =>
      restoreConfig(sheet, String(rows.find(row => row.action === action)!.id), 'revert-permission')
    expectOk(await restore('update'))
    expect(await grant.rows()).toEqual([{ perm_code: 'spreadsheet:read' }])
    expectOk(await admin('PUT', `${path}/permissions/user/${user}`, { accessLevel: 'write' }))
    await fx.moveMover()
    expectRefused(await restore('update'))
    expect(await grant.rows()).toEqual([{ perm_code: 'spreadsheet:write' }])
    mode.strict = false
    expectOk(await restore('update'))
    mode.strict = true
    expectOk(await restore('create'))
    expect(await grant.rows()).toEqual([])
  })

  it('checks legacy sheet grants and permits revoking an out-of-organization grant', async () => {
    const sheetId = fx.objects.mover.ids.sheet
    const permission = 'spreadsheet:read'
    // The application closes this route in strict mode. Its own check stands behind that.
    const { spreadsheetPermissionsRouter } = await import('../../src/routes/spreadsheet-permissions')
    const app = express().use(express.json(), (req, _res, next) => {
      Object.assign(req, { authenticatedTenantId: fx.orgs.a, user: { id: fx.users.aAdmin, roles: ['admin'] } })
      next()
    }, spreadsheetPermissionsRouter())
    const change = async (action: string, userId: string): Promise<Reply> => {
      const { status, text, body } = await request(app).post(`/api/spreadsheets/${sheetId}/permissions/${action}`).send({ userId, permission })
      return { status, text, data: body }
    }
    const grants = async () => (await fx.db.query(
      'SELECT user_id FROM spreadsheet_permissions WHERE sheet_id = $1 AND perm_code = $2 AND user_id = ANY($3::text[])',
      [sheetId, permission, [fx.users.aMember, fx.users.bMember]],
    )).rows
    expectRefused(await change('grant', fx.users.bMember))
    expect(await grants()).toEqual([])
    expectOk(await change('grant', fx.users.aMember))
    expect(await grants()).toEqual([{ user_id: fx.users.aMember }])
    expectOk(await change('revoke', fx.users.aMember))
    mode.strict = false
    expectOk(await change('grant', fx.users.bMember))
    expect(await grants()).toEqual([{ user_id: fx.users.bMember }])
    mode.strict = true
    expectOk(await change('revoke', fx.users.bMember))
    expect(await grants()).toEqual([])
  })

  it('limits an explicit base owner to active members and keeps the rename route name-only', async () => {
    const name = randomUUID()
    const create = (ownerId: string) => admin('POST', '/api/multitable/bases', { name, ownerId })
    const owner = async () => (await fx.db.query('SELECT owner_id FROM meta_bases WHERE name = $1', [name])).rows
    expect(await create(fx.users.bMember)).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(await owner()).toEqual([])
    const made = await create(fx.users.aMember)
    expectOk(made)
    expect(await admin('PATCH', `/api/multitable/bases/${made.data.data.base.id}`, { name: 'Rename', ownerId: fx.users.bMember }))
      .toMatchObject({ status: 400, code: 'INVALID_NAME' })
    expect(await owner()).toEqual([{ owner_id: fx.users.aMember }])
    mode.strict = false
    const legacy = await admin('POST', '/api/multitable/bases', { name: 'Legacy base', ownerId: fx.users.bMember })
    expectOk(legacy)
    expect(legacy.data.data.base.ownerId).toBe(fx.users.bMember)
  })

  it.each(['create', 'patch', 'share'])('checks new form users and member groups on view %s', async (path) => {
    const sheetId = fx.objects.a.ids.sheet!
    const views = '/api/multitable/views'
    const id = randomUUID()
    const create = { sheetId, id, name: 'Form', type: 'form' }
    if (path !== 'create') expectOk(await admin('POST', views, create))
    const save = (user: string, group: string, viewId = id) => {
      const publicForm = { accessMode: 'dingtalk', allowedUserIds: [user], allowedMemberGroupIds: [group] }
      if (path === 'share') return admin('PATCH', `/api/multitable/sheets/${sheetId}/views/${id}/form-share`, publicForm)
      if (path === 'patch') return admin('PATCH', `${views}/${id}`, { config: { publicForm } })
      return admin('POST', views, { ...create, id: viewId, config: { publicForm } })
    }
    const stored = async () => (await fx.db.query('SELECT config FROM meta_views WHERE id = $1', [id])).rows
    const before = await stored()
    expectRefused(await save(fx.users.bMember, groupA))
    expectRefused(await save(fx.users.aMember, fx.targets.group))
    expectRefused(await save(randomUUID(), groupA))
    expect(await stored()).toEqual(before)
    expectOk(await save(fx.users.aMember, groupA))
    expect(await stored()).toMatchObject([{ config: { publicForm: { allowedUserIds: [fx.users.aMember], allowedMemberGroupIds: [groupA] } } }])
    mode.strict = false
    expectOk(await save(fx.users.bMember, fx.targets.group, randomUUID()))
    mode.strict = true
    if (path !== 'create') {
      expectOk(await admin('PATCH', `${views}/${id}`, { name: 'Renamed' }))
      expectOk(await save(fx.users.bMember, groupA))
      expectOk(await save(fx.users.aMember, groupA))
      expectRefused(await save(fx.users.bMember, groupA))
    }
  })

  it.each([
    ['update', 'aMember'], ['delete', 'aMember'], ['update', 'moved'], ['delete', 'moved'], ['update', 'bMember'], ['delete', 'bMember'],
  ] as const)('checks the whole sharing list when restoring a view %s naming %s', async (action, user) => {
    if (action === 'delete') vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
    const sheetId = fx.objects.a.ids.sheet!
    const id = randomUUID()
    const views = '/api/multitable/views'
    mode.strict = user === 'aMember'
    const group = randomUUID()
    await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, group, fx.orgs.a])
    const publicForm = { accessMode: 'dingtalk', allowedUserIds: [fx.users[user]], allowedMemberGroupIds: [group] }
    expectOk(await admin('POST', views, { id, sheetId, name: 'Form', type: 'form', config: { publicForm } }))
    mode.strict = true
    await fx.db.query('DELETE FROM platform_member_groups WHERE id = $1', [group])
    if (user === 'moved') await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [fx.users.moved, fx.orgs.a])
    if (action === 'delete') expectOk(await admin('DELETE', `${views}/${id}`))
    else expectOk(await admin('PATCH', `${views}/${id}`, { config: { publicForm: { ...publicForm, enabled: true } } }))
    const rows = await fx.db.query('SELECT id FROM meta_config_revisions WHERE entity_id = $1 AND action = $2', [id, action])
    const revisionId = String(rows.rows[0].id)
    const restore = () => restoreConfig(sheetId, revisionId, 'undelete')
    const stored = async () => (await fx.db.query('SELECT config FROM meta_views WHERE id = $1', [id])).rows
    if (user === 'bMember') {
      const before = await stored()
      expectRefused(await restore())
      expect(await stored()).toEqual(before)
      mode.strict = false
    }
    expectOk(await restore())
    expect(await stored()).toEqual([{ config: { publicForm } }])
  })

  it.each(['createView', 'ensureView'])('checks the stored form settings in provisioning %s', async (writer) => {
    const { createView, ensureView, getObjectViewId } = await import('../../src/multitable/provisioning')
    const sheetId = fx.objects.a.ids.sheet!
    const projectId = `${fx.orgs.a}:${randomUUID()}`
    const descriptor = { objectId: 'forms', id: 'form', name: 'Form', type: 'form' }
    const viewId = getObjectViewId(projectId, descriptor.objectId, descriptor.id)
    const save = async (user: string, group: string) => {
      const config = { publicForm: { allowedUserIds: [user], allowedMemberGroupIds: [group] } }
      const query = fx.db.query.bind(fx.db)
      if (writer === 'ensureView') return ensureView({ query, sheetId, projectId, descriptor: { ...descriptor, config } })
      return createView({ query, sheetId, viewId, name: 'Form', config })
    }
    await expect(save(fx.users.bMember, groupA)).rejects.toMatchObject({ code: 'PRINCIPAL_NOT_IN_ORG' })
    await expect(save(fx.users.aMember, fx.targets.group)).rejects.toMatchObject({ code: 'PRINCIPAL_NOT_IN_ORG' })
    expect((await fx.db.query('SELECT id FROM meta_views WHERE id = $1', [viewId])).rows).toEqual([])
    await save(fx.users.aMember, groupA)
    expect((await fx.db.query('DELETE FROM meta_views WHERE id = $1', [viewId])).rowCount).toBe(1)
    mode.strict = false
    await save(fx.users.bMember, fx.targets.group)
    expect((await fx.db.query('SELECT config FROM meta_views WHERE id = $1', [viewId])).rows[0].config.publicForm.allowedUserIds).toEqual([fx.users.bMember])
    if (writer === 'ensureView') {
      mode.strict = true
      await save(fx.users.bMember, groupA)
      await save(fx.users.aMember, groupA)
      await expect(save(fx.users.bMember, groupA)).rejects.toMatchObject({ code: 'PRINCIPAL_NOT_IN_ORG' })
    }
  })

  it('stores member mentions from text and keeps only previously named outsiders on edit', async () => {
    const { sheet, record } = fx.objects.a.ids
    const { aMember, bMember, bAdmin, delegate } = fx.users
    const content = `@[Other](${bMember}) @[Member](${aMember})`
    const created = await admin('POST', '/api/comments', { spreadsheetId: sheet, rowId: record, content })
    expectOk(created)
    const { id } = created.data.data.comment
    expect.soft(created.data.data.comment).toMatchObject({ content, mentions: [aMember] })

    mode.strict = false
    const legacy = await admin('PATCH', `/api/comments/${id}`, { content, mentions: [bMember] })
    expectOk(legacy)
    expect(legacy.data.data.comment.mentions).toEqual([bMember])
    mode.strict = true
    const edited = await admin('PATCH', `/api/comments/${id}`, {
      content, mentions: [delegate, bMember, bAdmin, aMember, delegate],
    })
    expectOk(edited)
    expect((await fx.db.query('SELECT content, mentions FROM meta_comments WHERE id = $1', [id])).rows)
      .toEqual([{ content, mentions: [delegate, bMember, aMember] }])
  })

  it('sends mention messages only to newly added members even when everyone can read', async () => {
    const { CommentService } = await import('../../src/services/CommentService')
    const sendTo = vi.fn()
    const comments = new CommentService(
      { sendTo, broadcastTo: vi.fn() } as unknown as import('../../src/services/CollabService').CollabService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    )
    comments.setCommentTargetReadChecker(async () => true)
    const { aMember, bMember, aAdmin, delegate } = fx.users
    const target = { spreadsheetId: fx.objects.a.ids.sheet!, rowId: fx.objects.a.ids.record!, authorId: aAdmin }
    const token = await admin('POST', '/api/multitable/api-tokens', { name: 'Comments', scopes: ['comments:write'] })
    expectOk(token)
    const tokenId = token.data.data.token.id
    const created = await comments.createComment({
      ...target, content: 'First', mentions: [bMember, aMember],
      oapiAudit: { tokenId, actorId: aAdmin, operation: 'create', scope: 'comments:write', sheetId: target.spreadsheetId },
    })
    expect((await fx.db.query(
      "SELECT detail FROM oapi_write_audit WHERE token_id = $1 AND outcome = 'committed'", [tokenId],
    )).rows).toEqual([{ detail: { commentId: created.id } }])
    expect.soft(created.mentions).toEqual([aMember])
    const content = `@[Other](${bMember}) @[Existing](${aMember}) @[New](${delegate})`
    const edited = await comments.updateComment(created.id, aAdmin, { content })
    expect.soft(edited).toMatchObject({ content, mentions: [aMember, delegate] })
    expect(sendTo.mock.calls.map(([id, event]) => [id, event])).toEqual([
      [aMember, 'comment:mention'], [delegate, 'comment:mention'],
    ])

    mode.strict = false
    const legacy = await comments.createComment({ ...target, content })
    expect(legacy.mentions).toEqual([bMember, aMember, delegate])
    expect(sendTo).toHaveBeenCalledWith(bMember, 'comment:mention', expect.anything())
  })

  it('rolls back template installation when a stored view names another organization', async () => {
    const path = '/api/multitable/templates'
    const template = await admin('POST', path, { baseId: fx.objects.a.ids.base, name: 'Forms' })
    expectOk(template)
    const id = template.data.data.template.id
    const install = async (user: string, baseName: string) => {
      const config = { publicForm: { accessMode: 'dingtalk', allowedUserIds: [user] } }
      await fx.db.query(
        `UPDATE meta_multitable_custom_templates SET definition = jsonb_set(definition, '{sheets,0,views,0,config}', $2::jsonb) WHERE id = $1`,
        [id, JSON.stringify(config)],
      )
      return admin('POST', `${path}/${id}/install`, { baseName })
    }
    const name = randomUUID()
    expectRefused(await install(fx.users.bMember, name))
    expect((await fx.db.query('SELECT id FROM meta_bases WHERE name = $1', [name])).rows).toEqual([])
    const local = await install(fx.users.aMember, name)
    expectOk(local)
    expect(local.data.data.views[0].config.publicForm.allowedUserIds).toEqual([fx.users.aMember])
    mode.strict = false
    const legacy = await install(fx.users.bMember, randomUUID())
    expectOk(legacy)
    expect(legacy.data.data.views[0].config.publicForm.allowedUserIds).toEqual([fx.users.bMember])
  })

  it('names and counts only members in the stored sharing list of a form', async () => {
    const sheetId = fx.objects.a.ids.sheet!
    const id = randomUUID()
    const mixed = randomUUID()
    const { aMember, bMember } = fx.users
    await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [mixed, mixed, fx.orgs.a])
    await fx.db.query('INSERT INTO platform_member_group_members (group_id, user_id) SELECT $1, unnest($2::text[])', [mixed, [aMember, bMember]])
    mode.strict = false
    const publicForm = { accessMode: 'dingtalk', allowedUserIds: [aMember, bMember], allowedMemberGroupIds: [mixed, fx.targets.group] }
    expectOk(await admin('POST', '/api/multitable/views', { id, sheetId, name: 'Form', type: 'form', config: { publicForm } }))
    const list = async () => {
      const reply = await admin('GET', `/api/multitable/sheets/${sheetId}/views/${id}/form-share`)
      expectOk(reply)
      return [...reply.data.data.allowedUsers, ...reply.data.data.allowedMemberGroups].map(({ subjectId, subtitle }) => [subjectId, subtitle])
    }
    const all = await list()
    expect(all.map(([subject]) => subject)).toEqual([aMember, bMember, mixed, fx.targets.group])
    expect(all[2]).toEqual([mixed, '2 members'])
    mode.strict = true
    expect(await list()).toEqual([all[0], [mixed, '1 member']])
  })

  it('does not restore a removed form recipient while regenerating the share token', async () => {
    const sheetId = fx.objects.a.ids.sheet!
    const id = randomUUID()
    const path = `/api/multitable/sheets/${sheetId}/views/${id}/form-share/regenerate`
    mode.strict = false
    const config = { publicForm: { accessMode: 'dingtalk', allowedUserIds: [fx.users.bMember] } }
    expectOk(await admin('POST', '/api/multitable/views', { id, sheetId, name: 'Form', type: 'form', config }))
    expectOk(await admin('POST', path))
    mode.strict = true
    expectRefused(await overtaken("UPDATE meta_views SET config = '{}'::jsonb WHERE id = $1", [id], () => admin('POST', path)))
    expect((await fx.db.query('SELECT config FROM meta_views WHERE id = $1', [id])).rows).toEqual([{ config: {} }])
    expectOk(await admin('PATCH', `/api/multitable/views/${id}`, {
      config: { publicForm: { accessMode: 'dingtalk', allowedUserIds: [fx.users.aMember] } },
    }))
    expectOk(await admin('POST', path))
  })

  it.each(['a saved list', 'a new token'])('refuses %s of a form whose view went to another sheet meanwhile', async what => {
    const sheetId = fx.objects.a.ids.sheet!
    const config = { publicForm: { accessMode: 'dingtalk', allowedUserIds: [fx.users.aMember] } }
    const id = await newView({ sheetId, name: 'Form', type: 'form', config })
    const path = `/api/multitable/sheets/${sheetId}/views/${id}/form-share`
    const save = () => what === 'a new token' ? admin('POST', path + '/regenerate')
      : admin('PATCH', path, { allowedMemberGroupIds: [groupA] })
    expectOk(await save())
    const stored = async () => (await fx.db.query('SELECT sheet_id, config FROM meta_views WHERE id = $1', [id])).rows[0]
    const before = await stored()
    const move = ['UPDATE meta_views SET sheet_id = $2 WHERE id = $1', [id, fx.objects.b.ids.sheet]] as const
    expect(await overtaken(...move, save)).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
    expect(await stored()).toEqual({ ...before, sheet_id: fx.objects.b.ids.sheet })
  })

  it('refuses restored view settings when the view goes to another sheet meanwhile', async () => {
    const { sheet, field } = fx.objects.a.ids
    const view = await newView({ sheetId: sheet, name: 'Grid', type: 'grid', config: { columnWidths: { [field!]: 80 } } })
    expectOk(await admin('PATCH', `/api/multitable/views/${view}`, { config: { columnWidths: { [field!]: 120 } } }))
    const { rows } = await fx.db.query(
      `SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'view' AND entity_id = $2 AND action = 'update'`, [sheet, view])
    const width = async () => (await fx.db.query('SELECT config FROM meta_views WHERE id = $1', [view])).rows[0].config.columnWidths[field!]
    const move = 'UPDATE meta_views SET sheet_id = $2 WHERE id = $1'
    expect(await overtaken(move, [view, fx.objects.b.ids.sheet], await previewConfig(sheet!, String(rows[0].id))))
      .toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
    expect(await width()).toBe(120)
    await fx.db.query(move, [view, sheet])
    expectOk(await restoreConfig(sheet!, String(rows[0].id)))
    expect(await width()).toBe(80)
  })

  it.each([
    ['view', 'local'], ['field', 'local'], ['view', 'foreign'], ['field', 'foreign'],
  ])('checks a restored %s grant to a %s group even with a partial before image', async (scope, origin) => {
    vi.stubEnv('MULTITABLE_ENABLE_PERMISSION_REVERT', 'true')
    const { sheet, view, field } = fx.objects.a.ids
    const path = `/api/multitable/sheets/${sheet}`
    const group = origin === 'local' ? groupA : fx.targets.group
    const grant = permission(scope, 'member-group', group)
    mode.strict = origin === 'local'
    expectOk(await grant.write())
    const raise = scope === 'view'
      ? admin('PUT', `/api/multitable/views/${view}/permissions/member-group/${group}`, { permission: 'write' })
      : admin('PUT', `${path}/field-permissions/${field}/member-group/${group}`, { visible: true })
    expectOk(await raise)
    const { rows } = await fx.db.query(
      `SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'permission' AND entity_id = $2 AND action = 'update'`,
      [sheet, scope + ':' + JSON.stringify([scope === 'view' ? view : field, 'member-group', group])],
    )
    const revisionId = String(rows[0].id)
    const restore = () => restoreConfig(sheet, revisionId, 'revert-permission')
    if (group !== groupA) {
      mode.strict = true
      expectRefused(await restore())
      expect(await grant.rows()).toEqual([scope === 'view' ? { permission: 'write' } : { visible: true }])
      mode.strict = false
    }
    expectOk(await restore())
    expect(await grant.rows()).toEqual([scope === 'view' ? { permission: 'read' } : { visible: false }])
  })

  it('refuses a restored grant when a view id has been reused on another sheet', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERMISSION_REVERT', 'true')
    const { sheet } = fx.objects.a.ids
    const user = fx.users.aMember
    const view = await newView({ sheetId: sheet, name: 'Grid', type: 'grid' })
    const path = `/api/multitable/views/${view}/permissions/user/${user}`
    expectOk(await admin('PUT', path, { permission: 'read' }))
    expectOk(await admin('PUT', path, { permission: 'write' }))
    const { rows } = await fx.db.query(
      `SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_type = 'permission' AND entity_id = $2 AND action = 'update'`,
      [sheet, 'view:' + JSON.stringify([view, 'user', user])],
    )
    await fx.db.query('UPDATE meta_views SET sheet_id = $2 WHERE id = $1', [view, fx.objects.b.ids.sheet])
    expect(await restoreConfig(sheet, String(rows[0].id), 'revert-permission'))
      .toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
    expect((await fx.db.query('SELECT permission FROM meta_view_permissions WHERE view_id = $1', [view])).rows)
      .toEqual([{ permission: 'write' }])
  })
})
