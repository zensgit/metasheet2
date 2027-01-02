import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = url ? describe : describe.skip
const outsiders = ['bAdmin', 'bMember'] as const

suite('Multitable bases in strict mode', () => {
  let fx: MultiOrgFixture
  let base: string
  let sheet: string
  let batch: string
  const call = (actor: ActorKey, method: string, path: string, body?: unknown) =>
    fx.call(actor, method, '/api/multitable' + path, { body, headers: { 'x-tenant-id': fx.orgs.a } })

  /** What a request can say about the id of something new: nothing, no id at all, one nobody has, and two that are taken. */
  const asked: ReadonlyArray<readonly [string, (kind: 'base' | 'sheet' | 'field' | 'view' | 'dataSource') => unknown]> = [
    ['no id', () => undefined], ['an empty one', () => ''], ['a number', () => 7], ['one that is too long', () => 'x'.repeat(51)],
    ['a free one', () => `free-${randomUUID()}`], ['one the other organization has', kind => fx.objects.a.ids[kind]], ['one its own organization has', kind => fx.objects.b.ids[kind]],
  ]
  const source = { name: 'Made by b', type: 'postgres', connection: { host: '127.0.0.1', port: 1, database: 'nowhere' } }
  const newBase = { kind: 'base', status: 201, body: () => ({ name: 'Made by b' }), pick: (data: any) => data.base.id, table: 'meta_bases', org: 'org_id' } as const
  const newSheet = {
    kind: 'sheet', status: 200, body: () => ({ name: 'Made by b', baseId: fx.objects.b.ids.base }), pick: (data: any) => data.sheet.id,
    table: 'meta_sheets', org: '(SELECT org_id FROM meta_bases WHERE id = base_id)',
  } as const
  const orgOfSheet = '(SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = sheet_id)'
  const newField = {
    kind: 'field', status: 201, body: () => ({ name: 'Made by b', sheetId: fx.objects.b.ids.sheet, order: 1000 }), pick: (data: any) => data.field.id,
    table: 'meta_fields', org: orgOfSheet,
  } as const
  const newView = {
    kind: 'view', status: 201, body: () => ({ name: 'Made by b', sheetId: fx.objects.b.ids.sheet }), pick: (data: any) => data.view.id,
    table: 'meta_views', org: orgOfSheet,
  } as const
  const creations = {
    '/api/multitable/bases': newBase, '/api/univer-meta/bases': newBase, '/api/multitable/sheets': newSheet, '/api/univer-meta/sheets': newSheet,
    '/api/multitable/fields': newField, '/api/univer-meta/fields': newField, '/api/multitable/views': newView, '/api/univer-meta/views': newView,
    '/api/data-sources': { kind: 'dataSource', status: 201, body: () => source, pick: (data: any) => data.id, table: 'data_sources', org: 'tenant_id' },
  } as const

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    await fx.db.query(`INSERT INTO platform_app_instances
        (tenant_id, workspace_id, app_id, plugin_id, instance_key, project_id, display_name, status, config_json)
      SELECT org, org, 'elearning', 'plugin-elearning', 'primary', org, 'Learning', 'active', '{"notificationsEnabled":false}'
      FROM unnest($1::text[]) org`, [[fx.orgs.a, fx.orgs.b]])
    base = fx.objects.a.ids.base!
    sheet = fx.objects.a.ids.sheet!
    const revision = await fx.db.query('SELECT COALESCE(batch_id, id::text) AS batch FROM meta_record_revisions WHERE sheet_id = $1 LIMIT 1', [sheet])
    batch = revision.rows[0].batch
    await fx.db.query("UPDATE meta_bases SET workspace_id = 'workspace-a' WHERE id = $1", [base])
    await fx.db.query("INSERT INTO meta_sheets (id, base_id, name, deleted_at) VALUES ('deleted-a', $1, 'Deleted A', now())", [base])
  }, 600_000)

  afterAll(async () => { await fx?.close() }, 120_000)

  it('answers direct object requests exactly as before the foreign objects existed', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'true')
    const revisionId = randomUUID()
    const view = '/views/direct-view'
    const share = '/sheets/direct-sheet/views/direct-view/form-share'
    const field = '/fields/direct-field'
    const record = '/records/direct-record'
    const requests: Array<[string, string, unknown?]> = [
      ['GET', view + '/permissions'],
      ['PUT', view + '/permissions/user/' + fx.users.bMember, { permission: 'read' }],
      ['PATCH', view, { name: 'updated' }],
      ['GET', share], ['PATCH', share, { enabled: false }], ['POST', share + '/regenerate'],
      ['GET', '/sheets/' + fx.objects.b.ids.sheet + '/views/direct-view/form-share'],
      ['GET', view + '/personal-config'], ['PUT', view + '/personal-config', {}], ['DELETE', view + '/personal-config'],
      ['POST', view + '/submit', { data: {} }], ['DELETE', view],
      ['GET', field + '/link-options'], ['PATCH', field, { name: 'updated' }],
      ['POST', field + '/retype-preview', { targetType: 'select' }],
      ['POST', field + '/retype-execute', { previewToken: 'preview' }],
      ['POST', field + '/retype-undo', { convertRevisionId: randomUUID() }], ['DELETE', field],
      ['GET', '/sheets/direct-sheet/config-history'],
      ['POST', '/sheets/direct-sheet/config-restore-preview', { revisionId }],
      ['POST', '/sheets/direct-sheet/config-restore-execute', { revisionId, previewToken: 'preview' }],
      ['POST', '/sheets/direct-sheet/records/direct-record/restore-preview', { targetVersion: 1 }],
      ['GET', record], ['PATCH', record, { data: {} }], ['POST', record + '/duplicate', {}],
      ['POST', record + '/lock', { locked: true }], ['POST', record + '/manual-copy', {}],
      ['PATCH', record + '/manual-fields', { data: { 'direct-field': 'test' } }],
      ['GET', record + '/manual-parent-dependents'], ['DELETE', record],
      ['POST', '/records/direct-trash/restore'], ['DELETE', '/attachments/direct-file'],
    ]
    const answers = async (actor: ActorKey) => {
      const replies = []
      for (const [method, path, body] of requests) {
        const reply = await call(actor, method, path, body)
        expect(reply.status, method + ' ' + path + ' ' + reply.text).toBe(404)
        replies.push([reply.status, reply.text])
      }
      return replies
    }
    try {
      const missing = await answers('bAdmin')
      await fx.db.query("INSERT INTO meta_sheets (id, name, base_id) VALUES ('direct-sheet', 'Direct', $1)", [base])
      await fx.db.query("INSERT INTO meta_config_revisions (id, sheet_id, entity_type, entity_id, action) VALUES ($1, 'direct-sheet', 'field', 'direct-field', 'create')", [revisionId])
      await fx.db.query("INSERT INTO meta_views (id, name, sheet_id, type) VALUES ('direct-view', 'View', 'direct-sheet', 'grid')")
      await fx.db.query("INSERT INTO meta_fields (id, name, sheet_id, type) VALUES ('direct-field', 'Field', 'direct-sheet', 'string')")
      await fx.db.query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ('direct-record', 'direct-sheet', 1, '{}')")
      await fx.db.query("INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ('direct-trash', 'direct-sheet', '{}', 1)")
      await fx.db.query(`INSERT INTO multitable_attachments
        (id, sheet_id, storage_file_id, filename, original_name, mime_type, size, storage_path)
        VALUES ('direct-file', 'direct-sheet', 'direct-file', 'test', 'test', 'text/plain', 1, 'test')`)
      for (const actor of outsiders) {
        for (const [index, [method, path, body]] of requests.entries()) {
          const reply = await call(actor, method, path, body)
          expect.soft([reply.status, reply.text], actor + ' ' + method + ' ' + path).toEqual(missing[index])
        }
      }
      for (const path of [view + '/permissions', field + '/link-options', record]) {
        expect((await call('noOrg', 'GET', path)).code).toBe('SESSION_ORG_REQUIRED')
      }
      for (const path of [view + '/permissions', share, view + '/personal-config', record, '/sheets/direct-sheet/config-history']) {
        const owner = await call('aMember', 'GET', path)
        expect.soft(owner.status, path + ' ' + owner.text).toBe(200)
      }
      expect((await call('aMember', 'PATCH', field, { name: 'Owned' })).status).toBe(200)
    } finally {
      vi.unstubAllEnvs()
    }
  }, 90_000)

  it('does not advance a permission version outside the session organization', async () => {
    const path = '/sheets/' + sheet + '/records/' + fx.objects.a.ids.record + '/permissions'
    const versions = async () => (await fx.db.query('SELECT version FROM sheet_permission_versions WHERE sheet_id = $1', [sheet])).rows
    const before = await versions()
    for (const actor of outsiders) {
      const put = await call(actor, 'PUT', path, { subjectType: 'user', subjectId: fx.users.bMember, accessLevel: 'read' })
      expect.soft([put.status, put.code]).toEqual([404, 'NOT_FOUND'])
      expect.soft(await versions()).toEqual(before)
      const drop = await call(actor, 'DELETE', path + '/' + randomUUID())
      expect.soft([drop.status, drop.code]).toEqual([404, 'NOT_FOUND'])
      expect.soft(await versions()).toEqual(before)
    }
    const own = await call('aAdmin', 'PUT', path, { subjectType: 'user', subjectId: fx.users.aMember, accessLevel: 'read' })
    expect(own.status, own.text).toBe(200)
    expect(await versions()).not.toEqual(before)
  })

  it('treats a view from another organization as missing when paired with an owned sheet', async () => {
    for (const actor of outsiders) {
      const own = fx.objects.b.ids
      for (const path of ['/view', '/form-context', '/records/' + own.record]) {
        const prefix = path + '?sheetId=' + own.sheet + '&viewId='
        const missing = await call(actor, 'GET', prefix + 'missing')
        const foreign = await call(actor, 'GET', prefix + fx.objects.a.ids.view)
        expect.soft(missing.status, path + ' ' + missing.text).toBe(200)
        expect.soft([foreign.status, foreign.text], actor + ' ' + path).toEqual([missing.status, missing.text])
      }
    }
  })

  it('validates link fields and target records in the organization of an owned sheet', async () => {
    const source = 'local-sheet'
    const target = 'linked-sheet'
    const property = { foreignSheetId: target, foreignBaseId: base }
    const data = { 'local-link': ['linked-record'] }
    const addLink = { sheetId: source, name: 'Link', type: 'link', property }
    const lookup = { sheetId: source, name: 'Lookup', type: 'lookup', property: { relatedLinkFieldId: 'local-link', lookUpTargetFieldId: 'linked-field' } }
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [source, fx.objects.b.ids.base])
    await fx.db.query("INSERT INTO meta_views (id, name, sheet_id, type) VALUES ('local-view', 'View', $1, 'grid')", [source])
    await fx.db.query("INSERT INTO meta_fields (id, name, sheet_id, type, property) VALUES ('local-link', 'Old', $1, 'link', $2)", [source, property])
    await fx.db.query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ('local-record', $1, 1, '{}')", [source])
    const cases: Array<[string, string, unknown?]> = [
      ['POST', '/fields', addLink], ['PATCH', '/fields/local-link', { property }],
      ['GET', '/fields/local-link/link-options'], ['POST', '/fields', lookup],
      ['POST', '/records', { sheetId: source, data }], ['PATCH', '/records/local-record', { data }],
      ['POST', '/views/local-view/submit', { data }],
      ['POST', '/patch', { sheetId: source, changes: [{ recordId: 'local-record', fieldId: 'local-link', value: data['local-link'] }] }],
    ]
    const missing = []
    for (const [method, path, body] of cases) {
      const reply = await call('bAdmin', method, path, body)
      expect.soft(reply.status, path + ' ' + reply.text).toBeGreaterThanOrEqual(400)
      missing.push([reply.status, reply.text])
    }
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [target, base])
    await fx.db.query("INSERT INTO meta_fields (id, name, sheet_id, type) VALUES ('linked-field', 'Target', $1, 'string')", [target])
    await fx.db.query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ('linked-record', $1, 1, '{}')", [target])
    for (const [index, [method, path, body]] of cases.entries()) {
      const reply = await call('bAdmin', method, path, body)
      expect.soft([reply.status, reply.text], method + ' ' + path).toEqual(missing[index])
    }
    const { createRecord, patchRecord } = await import('../../src/multitable/records')
    const query = fx.db.query.bind(fx.db)
    await expect.soft(createRecord({ query, sheetId: source, data })).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    await expect.soft(patchRecord({ query, sheetId: source, recordId: 'local-record', changes: data })).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    expect.soft((await query("SELECT id FROM meta_links WHERE field_id = 'local-link'")).rows).toEqual([])
    await query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [target, fx.objects.b.ids.base])
    const local = await call('bMember', 'POST', '/records', { sheetId: source, data })
    expect(local.status, local.text).toBe(200)
    expect((await query("SELECT foreign_record_id FROM meta_links WHERE field_id = 'local-link'")).rows).toEqual([{ foreign_record_id: 'linked-record' }])
  })

  it('refuses to make another organization’s dangling link resolve when creating a sheet', async () => {
    await fx.db.query(`INSERT INTO meta_fields (id, name, type, sheet_id, property) VALUES
      ('old-dangling-link', 'Forward', 'link', $1, '{"foreignSheetId":"future-target"}')`, [sheet])
    try {
      // The server names the sheet, so nobody makes the one another organization's link points at.
      const created = await call('bAdmin', 'POST', '/sheets', { id: 'future-target', name: 'Target', baseId: fx.objects.b.ids.base })
      expect(created.status, created.text).toBe(200)
      expect(created.data.data.sheet.id).not.toBe('future-target')
      expect((await fx.db.query("SELECT id FROM meta_sheets WHERE id = 'future-target'")).rows).toEqual([])
    } finally {
      await fx.db.query("DELETE FROM meta_fields WHERE id = 'old-dangling-link'")
    }
  })

  it('checks both ends of an existing link before returning ids or resolving its mirror', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE', 'true')
    const own = fx.objects.b.ids
    try {
      const mirror = { foreignSheetId: sheet, foreignBaseId: base, mirrorOf: 'outside-link' }
      await fx.db.query(`INSERT INTO meta_fields (id, name, type, sheet_id, property)
        VALUES ('inside-mirror', 'Mirror', 'link', $1, $2)`, [own.sheet, mirror])
      const body = { sheetId: own.sheet, recordId: own.record, fieldId: 'inside-mirror', action: 'add',
        foreignRecordId: fx.objects.a.ids.record, targetBaseId: base }
      const missing = await call('bAdmin', 'POST', '/crossbase/mirror-link', body)
      expect(missing.code).toBe('CROSS_ORG_REFERENCE')
      const forward = { foreignSheetId: own.sheet, foreignBaseId: own.base, twoWay: true, mirrorFieldId: 'inside-mirror' }
      await fx.db.query(`INSERT INTO meta_fields (id, name, type, sheet_id, property)
        VALUES ('outside-link', 'Forward', 'link', $1, $2)`, [sheet, forward])
      const foreign = await call('bAdmin', 'POST', '/crossbase/mirror-link', body)
      expect.soft([foreign.status, foreign.text]).toEqual([missing.status, missing.text])
      await fx.db.query(`INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
        VALUES ('old-edge', 'outside-link', $1, $2)`, [fx.objects.a.ids.record, own.record])
      const record = await call('aAdmin', 'GET', '/records/' + fx.objects.a.ids.record)
      expect(record.status, record.text).toBe(200)
      expect(record.text).not.toContain(own.record)
    } finally {
      vi.unstubAllEnvs()
      await fx.db.query("DELETE FROM meta_fields WHERE id IN ('inside-mirror', 'outside-link')")
    }
  })

  it('reads link, mirror, formula and export metadata only inside the session organization', async () => {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const target = fx.objects.b.ids
    await fx.db.query("INSERT INTO meta_sheets (id, name, base_id) VALUES ('metadata-source', 'Source', $1)", [base])
    await fx.db.query(`INSERT INTO meta_fields (id, name, type, sheet_id, property) VALUES
      ('metadata-link', 'Link', 'link', 'metadata-source', $1),
      ('metadata-lookup', 'Lookup', 'lookup', 'metadata-source', $2),
      ('metadata-formula', 'Formula', 'formula', 'metadata-source', '{"expression":"={metadata-lookup}"}')`,
    [{ foreignSheetId: target.sheet, mirrorOf: 'outside-link' }, { linkFieldId: 'metadata-link', targetFieldId: target.field }])
    await fx.db.query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ('metadata-row', 'metadata-source', 1, '{}')")
    const reads = vi.spyOn(poolManager.get(), 'query')
    try {
      for (const [path, status] of [
        ['/fields/metadata-link/link-options', 404], ['/records/metadata-row', 200],
        ['/sheets/metadata-source/export-xlsx?format=csv', 200],
      ] as const) {
        reads.mockClear()
        const reply = await call('aAdmin', 'GET', path)
        expect.soft(reply.status, path).toBe(status)
        const metadata = reads.mock.calls.filter(([sql]) => /FROM meta_fields WHERE sheet_id = \$1|FROM meta_sheets WHERE id = \$1 AND deleted_at IS NULL/.test(sql))
        expect.soft(metadata.filter(([, params]) => params?.[0] === target.sheet), path).toEqual([])
      }
    } finally {
      reads.mockRestore()
    }
  })

  it('computes the formulas of a record from a public form in the organization of its sheet', async () => {
    const config = { publicForm: { enabled: true, accessMode: 'public', publicToken: 'form-token' } }
    const own = fx.objects.a.ids
    const other = fx.objects.b.ids
    await fx.db.query("INSERT INTO meta_sheets (id, name, base_id) VALUES ('form-source', 'Form', $1)", [base])
    await fx.db.query("INSERT INTO meta_views (id, name, sheet_id, type, config) VALUES ('form-view', 'Form', 'form-source', 'form', $1)", [config])
    for (const [side, target] of [['own', own], ['other', other]] as const) {
      await fx.db.query(`INSERT INTO meta_fields (id, name, type, sheet_id, property) VALUES
        ($1, $1, 'link', 'form-source', $4), ($2, $2, 'rollup', 'form-source', $5), ($3, $3, 'formula', 'form-source', $6)`,
      [`fld_link_${side}`, `fld_count_${side}`, `fld_formula_${side}`, { foreignSheetId: target.sheet },
        { linkedFieldId: `fld_link_${side}`, targetFieldId: target.field, aggregation: 'count' }, { expression: `={fld_count_${side}}+1` }])
    }
    const reply = await fx.call(null, 'POST', '/api/multitable/views/form-view/submit', { body: { publicToken: 'form-token', data: {} } })
    expect(reply.status, reply.text).toBe(200)
    const { id, data } = reply.data.data.record
    expect(data).toMatchObject({ fld_formula_own: 1 })
    expect(data).not.toHaveProperty('fld_formula_other')
    expect((await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [id])).rows[0].data).toEqual({ fld_formula_own: 1 })
  })

  it('keeps dependent metadata inside the recovery organization', async () => {
    const { createRecoveryComputedHelpers } = await import('../../src/routes/univer-meta')
    const query = vi.fn((sql: string, params?: unknown[]) => fx.db.query(sql, params))
    const target = fx.objects.b.ids
    const source = fx.objects.a.ids
    await query(`INSERT INTO meta_fields (id, name, type, sheet_id, property)
      VALUES ('metadata-reverse', 'Reverse', 'link', $1, $2)`, [target.sheet, { foreignSheetId: sheet }])
    try {
      await query(`INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
        VALUES ('metadata-edge', 'metadata-reverse', $1, $2)`, [target.record, source.record])
      const helpers = createRecoveryComputedHelpers({ userId: fx.users.aAdmin, permissions: [], isAdminRole: true, actingOrgId: fx.orgs.a })
      expect(await helpers.computeDependentLookupRollupRecords(query, sheet, [source.record!], [source.field!])).toEqual([])
      expect(query.mock.calls.filter(([sql, params]) =>
        (sql.includes('FROM meta_fields WHERE sheet_id = ANY') && (params?.[0] as string[]).includes(target.sheet!))
        || (sql.includes('FROM meta_sheets WHERE id = $1') && params?.[0] === target.sheet))).toEqual([])
    } finally {
      await query("DELETE FROM meta_fields WHERE id = 'metadata-reverse'")
    }
  })

  it('marks out-of-organization attendance dependencies unloaded', async () => {
    const { resolveAttendanceMirrorSourceWalkForRequest } = await import('../../src/routes/univer-meta')
    const query = fx.db.query.bind(fx.db)
    const other = fx.objects.b.ids
    const own = fx.objects.mover.ids
    const fields = [other, own].map(({ sheet, field }) => ({
      id: 'lookup-' + sheet, type: 'lookup', property: { linkFieldId: 'link', targetFieldId: field, foreignSheetId: sheet },
    }))
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    try {
      const walk = await resolveAttendanceMirrorSourceWalkForRequest(undefined, query, [sheet], new Map([[sheet, fields]]))
      expect(walk.unloadedSheetIds).toEqual(new Set([other.sheet]))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('counts only attendance readers inside the organization when dropping a lookup', async () => {
    const { deriveAttendanceMirrorSheetId } = await import('../../src/multitable/attendance-mirror-access')
    const project = fx.orgs.a + ':attendance'
    const object = 'attendance_report_records'
    const mirror = deriveAttendanceMirrorSheetId(project, object)
    const query = fx.db.query.bind(fx.db)
    await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Attendance')", [mirror, base])
    await query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
      VALUES ($1, $2, $3, 'plugin-attendance')`, [mirror, project, object])
    await query(`INSERT INTO meta_fields (id, name, type, sheet_id, property) VALUES
      ('attendance-source', 'Source', 'lookup', $1, $2),
      ('attendance-reader', 'Reader', 'lookup', $3, $4)`,
    [sheet, { linkFieldId: 'link', targetFieldId: 'item', foreignSheetId: mirror },
      fx.objects.mover.ids.sheet, { linkFieldId: 'link', targetFieldId: 'attendance-source', foreignSheetId: sheet }])
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    try {
      const drop = () => call('aAdmin', 'DELETE', '/fields/attendance-source')
      expect((await drop()).status).toBe(403)
      await query("UPDATE meta_fields SET sheet_id = $1 WHERE id = 'attendance-reader'", [fx.objects.b.ids.sheet])
      const removed = await drop()
      expect(removed.status, removed.text).toBe(200)
    } finally {
      vi.unstubAllEnvs()
      await query("DELETE FROM meta_fields WHERE id IN ('attendance-source', 'attendance-reader')")
      await query('DELETE FROM plugin_multitable_object_registry WHERE sheet_id = $1', [mirror])
      await query('DELETE FROM meta_sheets WHERE id = $1', [mirror])
    }
  })

  it('chooses the newest trash entry within the session organization before restoring it', async () => {
    await fx.db.query(`INSERT INTO meta_records_trash (record_id, sheet_id, data, deleted_at) VALUES
      ('shared-trash', $1, '{}', now() - interval '1 day'), ('shared-trash', $2, '{}', now())`, [sheet, fx.objects.b.ids.sheet])
    const own = await call('aMember', 'POST', '/records/shared-trash/restore')
    expect(own.status, own.text).toBe(200)
    expect(own.data.data.sheetId).toBe(sheet)
    expect((await fx.db.query("SELECT sheet_id FROM meta_records_trash WHERE record_id = 'shared-trash'")).rows)
      .toEqual([{ sheet_id: fx.objects.b.ids.sheet }])
  })

  it.each([
    ['view', 'update', 'name'], ['field', 'update', 'name'],
    ['view', 'create', 'name'], ['field', 'create', 'name'], ['field', 'update', 'property'],
  ])('treats a reused %s id outside the revision sheet as absent for %s of %s', async (kind, action, key) => {
    vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNCREATE', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_REVERT', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY', 'true')
    try {
      const entityId = 'reused-' + randomUUID()
      const revisionId = randomUUID()
      await fx.db.query(`INSERT INTO meta_config_revisions (id, sheet_id, entity_type, entity_id, action, before, after, changed_keys)
        VALUES ($1, $2, $3, $4, $5, '{"name":"Old"}', '{"name":"New"}', ARRAY[$6]::text[])`, [revisionId, sheet, kind, entityId, action, key])
      const path = '/sheets/' + sheet + '/config-restore-preview'
      const missing = await call('aAdmin', 'POST', path, { revisionId })
      expect(missing.code, missing.text).toBe('ENTITY_GONE')
      const table = kind === 'view' ? 'meta_views' : 'meta_fields'
      const type = kind === 'view' ? 'grid' : 'string'
      await fx.db.query(`INSERT INTO ${table} (id, name, sheet_id, type) VALUES ($1, 'New', $2, $3)`, [entityId, fx.objects.b.ids.sheet, type])
      const reused = await call('aAdmin', 'POST', path, { revisionId })
      expect(reused.status).toBe(missing.status)
      expect(reused.text).toBe(missing.text)
      await fx.db.query(`UPDATE ${table} SET sheet_id = $1 WHERE id = $2`, [sheet, entityId])
      expect((await call('aAdmin', 'POST', path, { revisionId })).status).toBe(200)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('takes the organization from the verified session on creation', async () => {
    const created = await call('bMember', 'POST', '/bases?orgId=default', { name: 'B', orgId: fx.orgs.a })
    expect(created.status, created.text).toBe(201)
    expect((await fx.db.query('SELECT name, org_id FROM meta_bases WHERE id = $1', [created.data.data.base.id])).rows).toEqual([{ name: 'B', org_id: fx.orgs.b }])
    expect((await call('noOrg', 'POST', '/bases', { name: 'unbound' })).code).toBe('SESSION_ORG_REQUIRED')
    const assigned = await call('aAdmin', 'POST', '/bases', { name: 'Assigned', ownerId: fx.users.aMember })
    expect(assigned.status).toBe(201)
    const foreign = await call('aAdmin', 'POST', '/bases', { name: 'Assigned', ownerId: fx.users.bMember })
    expect(foreign.status).toBe(404)
  })

  // One case for each, so that what one of them answers does not hide what the next one does.
  describe.each(Object.entries(creations))('POST %s in strict mode', (route, { kind, status, body, pick, table, org }) => {
    const make = (id: unknown) => fx.call('bMember', 'POST', route, { body: { ...(id === undefined ? {} : { id }), ...body() } })
    it.each(asked)('names what it makes itself when it is asked for %s', async (_what, idFor) => {
      const taken = [fx.objects.a.ids[kind]!, fx.objects.b.ids[kind]!]
      const stored = async () => (await fx.db.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE id = ANY($1) ORDER BY id`, [taken])).rows
      const before = await stored()
      const wanted = idFor(kind)
      const reply = await make(wanted)
      expect([reply.status, reply.code], reply.text).toEqual([status, undefined])
      const id = pick(reply.data.data)
      expect([...taken, wanted]).not.toContain(id)
      expect((await fx.db.query(`SELECT ${org} AS org FROM ${table} WHERE id = $1`, [id])).rows).toEqual([{ org: fx.orgs.b }])
      expect(await stored()).toEqual(before)
      // But for the id the server gave, the answer is that to a request that asked for none.
      const unasked = await make(undefined)
      expect(reply.text.replaceAll(id, '<id>')).toBe(unasked.text.replaceAll(pick(unasked.data.data), '<id>'))
    })
  })

  it.each(asked)('tries a data source that is not saved without a word about its id when it is asked for %s', async (_what, idFor) => {
    const id = idFor('dataSource')
    const reply = await fx.call('bMember', 'POST', '/api/data-sources/test', { body: { ...(id === undefined ? {} : { id }), ...source } })
    expect([reply.status, reply.data?.data?.success], reply.text).toEqual([200, false])
  })

  it('installs a template under an id of its own, whatever id the code that installs it is given', async () => {
    const theirs = fx.objects.a.ids.base!
    const stored = async () => (await fx.db.query('SELECT to_jsonb(b) AS row FROM meta_bases b WHERE id = $1', [theirs])).rows
    const before = await stored()
    const { installMultitableTemplate } = await import('../../src/multitable/template-library')
    const installed = await installMultitableTemplate({
      query: (statement, params) => fx.db.query(statement, params), access: { authenticatedTenantId: fx.orgs.b }, templateId: 'project-tracker',
      baseId: theirs, baseName: 'Installed',
    }).then(({ base }) => base.id, (error: Error) => error.message)
    expect((await fx.db.query('SELECT name, org_id FROM meta_bases WHERE id = $1', [installed])).rows, installed).toEqual([{ name: 'Installed', org_id: fx.orgs.b }])
    expect(installed).not.toBe(theirs)
    expect(await stored()).toEqual(before)
  })

  it.each(Object.entries(creations))('keeps the id a request asks for in compatibility mode, and says when it is taken: POST %s', async (route, { kind, status, body, pick }) => {
    const make = (id: unknown) => fx.call('bMember', 'POST', route, { body: { id, ...body() } })
    const id = `asked-${randomUUID()}`
    mode.strict = false
    try {
      const made = await make(id)
      expect([made.status, made.status === status ? pick(made.data.data) : made.text]).toEqual([status, id])
      const again = await make(id)
      // A view never had words of its own for it.
      expect([again.status, again.code]).toEqual(kind === 'view' ? [500, 'INTERNAL_ERROR'] : [409, 'CONFLICT'])
      const malformed = await make('')
      expect([malformed.status, malformed.code]).toEqual([400, 'VALIDATION_ERROR'])
    } finally {
      mode.strict = true
    }
  })

  it('needs an id for a data source in compatibility mode, saved or not', async () => {
    mode.strict = false
    try {
      for (const route of ['/api/data-sources', '/api/data-sources/test']) expect((await fx.call('bMember', 'POST', route, { body: source })).status, route).toBe(400)
    } finally {
      mode.strict = true
    }
  })

  it('uses one organization default for two simultaneous first sheets and reuses it on the next request', async () => {
    const results = await Promise.all(outsiders.map(actor => call(actor, 'POST', '/sheets', { name: actor })))
    const next = await call('bMember', 'POST', '/sheets', { name: 'next', seed: true })
    const own = await call('aMember', 'POST', '/sheets', { name: 'own' })
    for (const reply of [...results, next, own]) expect(reply.status, reply.text).toBe(200)
    const id = next.data.data.sheet.baseId
    expect(results.map(reply => reply.data.data.sheet.baseId)).toEqual([id, id])
    expect(id).not.toBe('base_legacy')
    expect(own.data.data.sheet.baseId).not.toBe(id)
    expect((await fx.db.query('SELECT id FROM meta_bases WHERE is_org_default AND org_id = $1', [fx.orgs.b])).rows).toEqual([{ id }])
  })

  it('starts a new default for the next sheet when the default base was deleted', async () => {
    const live = 'SELECT id FROM meta_bases WHERE org_id = $1 AND is_org_default AND deleted_at IS NULL'
    const first = await call('bMember', 'POST', '/sheets', { name: 'before' })
    expect(first.status, first.text).toBe(200)
    const deleted = first.data.data.sheet.baseId
    expect((await fx.db.query(live, [fx.orgs.b])).rows).toEqual([{ id: deleted }])
    await fx.db.query('UPDATE meta_bases SET deleted_at = now() WHERE id = $1', [deleted])
    const results = await Promise.all(outsiders.map(actor => call(actor, 'POST', '/sheets', { name: `after ${actor}` })))
    for (const reply of results) expect(reply.status, reply.text).toBe(200)
    const [id, ...others] = results.map(reply => reply.data.data.sheet.baseId)
    expect(id).not.toBe(deleted)
    expect(others).toEqual(others.map(() => id))
    expect((await fx.db.query(live, [fx.orgs.b])).rows).toEqual([{ id }])
  })

  it.each(outsiders)('%s cannot rename or add to another base', async (actor) => {
    const name = 'changed'
    const rename = await call(actor, 'PATCH', '/bases/' + base, { name })
    expect.soft([rename.status, rename.data.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Base not found: ' + base }])
    const add = await call(actor, 'POST', '/sheets', { baseId: base, name })
    expect.soft([add.status, add.data.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Base not found: ' + base }])
    expect((await fx.db.query('SELECT name FROM meta_bases WHERE id = $1', [base])).rows[0].name).not.toBe(name)
    expect((await fx.db.query('SELECT id FROM meta_sheets WHERE base_id = $1 AND name = $2', [base, name])).rows).toEqual([])
  })

  it('prevents seeded reads from adding fields or records to an occupied foreign sheet', async () => {
    const count = async () => (await fx.db.query('SELECT count(*) FROM meta_fields WHERE sheet_id = $1', [sheet])).rows[0].count
    const before = await count()
    const reply = await call('bAdmin', 'GET', '/view?seed=true&sheetId=' + sheet)
    expect([reply.status, await count()]).toEqual([404, before])
    expect((await call('noOrg', 'GET', '/view?seed=true&sheetId=new-sheet')).code).toBe('SESSION_ORG_REQUIRED')
  })

  it('the owner can rename and add to a base', async () => {
    const name = fx.objects.a.marker + '-renamed'
    expect((await call('aMember', 'PATCH', '/bases/' + base, { name })).data.data.base.name).toBe(name)
    expect((await call('aMember', 'POST', '/sheets', { name, baseId: base })).data.data.sheet.baseId).toBe(base)
  })

  it.each(outsiders)('%s gets the same context, trash, history and archive answers as for missing ids', async (actor) => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    try {
      for (const path of [
        '/context?baseId=' + base, '/context?sheetId=' + sheet, '/context?viewId=' + fx.objects.a.ids.view,
        '/context?sheetId=' + fx.objects.b.ids.sheet + '&viewId=' + fx.objects.a.ids.view,
        '/bases/' + base + '/trash', '/bases/' + base + '/history/events', '/bases/' + base + '/history/events/' + batch,
        '/sheets/' + sheet + '/records/' + fx.objects.a.ids.record + '/history',
        '/sheets/' + sheet + '/recovery-archive/catalog', '/sheets/' + sheet + '/recovery-archive/jobs',
      ]) {
        const missing = await call(actor, 'GET', path.replace(base, 'missing').replace(sheet, 'missing').replace(fx.objects.a.ids.view!, 'missing'))
        const foreign = await call(actor, 'GET', path)
        expect.soft([foreign.status, foreign.data], path).toEqual([missing.status, missing.data])
        expect(missing.status).toBeLessThan(500)
      }
      expect((await call(actor, 'POST', '/sheets/deleted-a/restore')).status).toBe(404)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('checks the sheet organization before reading row policy for record trash', async () => {
    const policy = vi.spyOn(await import('../../src/multitable/permission-service'), 'loadRowLevelReadDenyEnabled')
    try {
      for (const actor of [...outsiders, 'noOrg'] as const) {
        const missing = await call(actor, 'GET', '/sheets/missing/trash')
        const foreign = await call(actor, 'GET', '/sheets/' + sheet + '/trash')
        expect([foreign.status, foreign.data]).toEqual([missing.status, missing.data])
        // The gate turns a session without an organization away before the route is reached.
        expect([missing.status, missing.code]).toEqual(actor === 'noOrg' ? [403, 'SESSION_ORG_REQUIRED'] : [404, 'NOT_FOUND'])
      }
      expect(policy).not.toHaveBeenCalled()
      expect((await call('aMember', 'GET', '/sheets/' + sheet + '/trash')).status).toBe(200)
      expect(policy).toHaveBeenCalledWith(expect.any(Function), sheet)
    } finally {
      policy.mockRestore()
    }
  })

  it('treats a deleted record outside the organization as missing on restore', async () => {
    const id = randomUUID()
    const path = '/records/' + id + '/restore'
    const missing = await call('bAdmin', 'POST', path)
    expect(missing.status).toBe(404)
    await fx.db.query('INSERT INTO meta_records_trash (record_id, sheet_id, base_id) VALUES ($1, $2, $3)', [id, sheet, base])
    for (const actor of outsiders) {
      const foreign = await call(actor, 'POST', path)
      expect.soft([foreign.status, foreign.data]).toEqual([missing.status, missing.data])
    }
    expect((await call('noOrg', 'POST', path)).code).toBe('SESSION_ORG_REQUIRED')
    expect((await call('aAdmin', 'POST', path)).status).toBe(200)
    expect((await fx.db.query('SELECT sheet_id FROM meta_records WHERE id = $1', [id])).rows).toEqual([{ sheet_id: sheet }])
  })

  it('the owner can read the base, its history and its trash, and restore a sheet', async () => {
    expect((await call('aMember', 'GET', '/context?baseId=' + base)).data.data.base.id).toBe(base)
    const events = '/bases/' + base + '/history/events'
    expect((await call('aMember', 'GET', events)).text).toContain(batch)
    expect((await call('aMember', 'GET', events + '/' + batch)).data.data.batchId).toBe(batch)
    expect((await call('aMember', 'GET', '/sheets/' + sheet + '/records/' + fx.objects.a.ids.record + '/history')).status).toBe(200)
    expect((await call('aMember', 'GET', '/bases/' + base + '/trash')).text).toContain('deleted-a')
    expect((await call('aMember', 'POST', '/sheets/deleted-a/restore')).status).toBe(200)
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    try {
      for (const route of ['catalog', 'jobs']) {
        const reply = await call('aAdmin', 'GET', '/sheets/' + sheet + '/recovery-archive/' + route)
        expect(reply.status, reply.text).toBe(200)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('only the owner can prepare and search the people directory of the base', async () => {
    const path = '/people-search?baseId=' + base
    const prepared = await call('aMember', 'POST', '/person-fields/prepare', { sheetId: sheet })
    expect(prepared.status, prepared.text).toBe(200)
    for (const actor of outsiders) {
      expect.soft((await call(actor, 'GET', path)).data.data.items).toEqual([])
      expect.soft((await call(actor, 'POST', '/person-fields/prepare', { sheetId: sheet })).status).toBe(404)
    }
    expect((await call('aMember', 'GET', path + '&q=' + fx.users.aMember)).text).toContain(fx.users.aMember)
    expect((await call('aMember', 'GET', path + '&q=' + fx.users.bMember)).data.data.items).toEqual([])
    // The search asks for members again, so what the sync wrote is read from the directory itself.
    const written = await fx.db.query(`SELECT r.data ->> f.id AS person FROM meta_sheets s
      JOIN meta_fields f ON f.sheet_id = s.id AND f.name = 'User ID'
      JOIN meta_records r ON r.sheet_id = s.id
      WHERE s.base_id = $1 AND s.system_kind = 'people_directory'`, [base])
    const people = written.rows.map(row => row.person)
    expect(people).toContain(fx.users.aMember)
    for (const actor of outsiders) expect.soft(people).not.toContain(fx.users[actor])
  })

  it('saves and installs only templates of the session organization', async () => {
    const id = fx.objects.a.ids.mtTemplate!
    for (const actor of outsiders) {
      expect((await call(actor, 'GET', '/templates')).text).not.toContain(id)
      expect((await call(actor, 'POST', '/templates/' + id + '/install')).status).toBe(404)
      for (const includeBatchWorkflow of [false, true]) {
        const save = await call(actor, 'POST', '/templates', { baseId: base, sheetIds: [sheet], includeBatchWorkflow })
        expect.soft([save.status, save.data.error?.message]).toEqual([404, 'Base not found: ' + base])
      }
    }
    const installed = await call('aMember', 'POST', '/templates/' + id + '/install')
    expect(installed.status, installed.text).toBe(201)
    const installedId = installed.data.data.base.id
    expect((await fx.db.query('SELECT org_id FROM meta_bases WHERE id = $1', [installedId])).rows[0].org_id).toBe(fx.orgs.a)
    const replay = await call('aMember', 'POST', '/templates/' + id + '/install')
    expect(replay.data.data.base.id).toBe(installedId)
  })

  it('confines grant decisions, grant and audit lists, and revocation even with the audit permission', async () => {
    const code = 'multitable:history-field-audit:grant'
    await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
    await fx.db.query("INSERT INTO role_permissions (role_id, permission_code) VALUES ('s2a_member', $1) ON CONFLICT DO NOTHING", [code])
    const grants = '/bases/' + base + '/history-audit-grants'
    const log = '/bases/' + base + '/history-audit-log'
    const requestAs = async (actor: ActorKey) => {
      const authorization = 'Bearer ' + await fx.freshSession(actor)
      return (method: string, route: string, body?: unknown) =>
        fx.call(actor, method, '/api/multitable' + route, { body, headers: { authorization } })
    }
    const owner = await requestAs('aMember')
    const wrongSubject = await owner('POST', grants, { subjectType: 'user', subjectId: fx.users.bMember })
    expect.soft(wrongSubject).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
    const issued = await owner('POST', grants, { subjectType: 'user', subjectId: fx.users.aAdmin, reason: 'test grant' })
    expect(issued.status, issued.text).toBe(201)
    const id = issued.data.data.id
    expect((await owner('GET', grants)).text).toContain(id)
    expect((await owner('GET', log)).text).toContain('test grant')
    for (const actor of outsiders) {
      const foreign = await requestAs(actor)
      const attempt = await foreign('POST', grants, { subjectType: 'user', subjectId: fx.users.moved })
      expect.soft([attempt.status, attempt.data.error?.message]).toEqual([404, 'Base not found: ' + base])
      expect.soft((await foreign('GET', grants)).data.data?.grants).toEqual([])
      expect.soft((await foreign('GET', log)).data.data?.entries).toEqual([])
      expect.soft((await foreign('DELETE', grants + '/' + id)).status).toBe(404)
    }
    expect((await owner('DELETE', grants + '/' + id)).status).toBe(200)
    const grant = await owner('POST', grants, { subjectType: 'user', subjectId: fx.users.moved })
    expect(grant.status).toBe(201)
    const reveal = '/bases/' + base + '/history/events/' + batch + '?reveal=1&reason=check'
    expect((await call('moved', 'GET', reveal)).status).toBe(200)
    await fx.moveMover()
    expect.soft((await call('moved', 'GET', reveal)).status).toBe(404)
    const stale = await call('aMember', 'GET', '/people-search?baseId=' + base + '&q=' + fx.users.moved)
    expect(stale.data.data.items).toEqual([])
    const reveals = await owner('GET', log + '?kind=reveal')
    expect(reveals.data.data.entries).toHaveLength(1)
  })

  it('filters subscription notifications before pagination, unread counts and marking read', async () => {
    const path = '/record-subscription-notifications'
    for (const actor of outsiders) {
      const notifications = await fx.db.query(`INSERT INTO meta_record_subscription_notifications
        (user_id, sheet_id, record_id, event_type, created_at) VALUES
        ($1, $2, $3, 'record.updated', now()), ($1, $4, $5, 'record.updated', now() - interval '1 day') RETURNING id`,
      [fx.users[actor], sheet, fx.objects.a.ids.record, fx.objects.b.ids.sheet, fx.objects.b.ids.record])
      expect.soft((await call(actor, 'GET', path + '?limit=1')).data.data.items[0].sheetId).toBe(fx.objects.b.ids.sheet)
      expect.soft((await call(actor, 'GET', path + '/unread-count')).data.data.count).toBe(1)
      expect.soft((await call(actor, 'POST', path + '/mark-read', { ids: [notifications.rows[0].id] })).data.data.updated).toBe(0)
      expect((await call(actor, 'POST', path + '/mark-all-read')).data.data.updated).toBe(1)
      expect.soft((await fx.db.query('SELECT read_at FROM meta_record_subscription_notifications WHERE id=$1', [notifications.rows[0].id])).rows[0].read_at).toBeNull()
    }
  })

  it('counts and names only bases of the current organization in the comment inbox', async () => {
    await fx.db.query('UPDATE meta_comments SET field_id = $1 WHERE id = $2', [fx.objects.a.ids.field, fx.objects.b.ids.comment])
    const owner = await fx.call('aAdmin', 'GET', '/api/comments/inbox')
    expect(owner.data.data.items).toContainEqual(expect.objectContaining({ baseId: base, sheetId: sheet }))
    for (const actor of outsiders) {
      const inbox = await fx.call(actor, 'GET', '/api/comments/inbox?limit=1')
      const unread = await fx.call(actor, 'GET', '/api/comments/unread-count')
      const count = actor === 'bAdmin' ? 1 : 0
      expect.soft(inbox.data.data.total).toBe(count)
      expect.soft(unread.data.data.unreadCount).toBe(count)
      expect.soft(inbox.text).not.toContain(fx.objects.a.marker)
      if (count) expect(inbox.data.data.items[0].baseId).toBe(fx.objects.b.ids.base)
    }
  })

  it('requires the record and field of a new comment to belong to its readable sheet', async () => {
    const own = fx.objects.a.ids, other = fx.objects.b.ids
    const post = (rowId: string, fieldId: string) => fx.call('aAdmin', 'POST', '/api/comments', {
      body: { containerId: sheet, targetId: rowId, targetFieldId: fieldId, content: 'Scoped note' },
    })
    const absent = await post('missing', own.field!)
    for (const reply of [await post(other.record!, own.field!), await post(own.record!, other.field!), await post(own.record!, 'missing')]) {
      expect.soft([reply.status, reply.text]).toEqual([404, absent.text])
    }
    expect((await post(own.record!, own.field!)).status).toBe(201)
  })

  it('checks the chart view on create and update and cleans up panels only in the chart organization', async () => {
    const own = fx.objects.a.ids, other = fx.objects.b.ids
    const route = '/sheets/' + sheet + '/charts'
    const create = (viewId: string) => call('aMember', 'POST', route, {
      name: 'Scoped chart', type: 'bar', viewId, dataSource: { groupByFieldId: own.field, aggregation: { function: 'count' } },
    })
    const created = await create(own.view!)
    expect(created.status, created.text).toBe(201)
    const id = created.data.id
    const update = (viewId: string) => call('aAdmin', 'PATCH', route + '/' + id, { viewId })
    for (const save of [create, update]) {
      const absent = await save('missing')
      const foreign = await save(other.view!)
      expect.soft([foreign.status, foreign.text]).toEqual([422, absent.text])
    }
    expect((await update(own.view!)).status).toBe(200)
    const panels = [{ id: 'panel', chartId: id }]
    await fx.db.query('UPDATE multitable_dashboards SET panels = $1::jsonb WHERE id IN ($2, $3)',
      [JSON.stringify(panels), own.dashboard, other.dashboard])
    const deleted = await call('aAdmin', 'DELETE', route + '/' + id)
    expect(deleted.status, deleted.text).toBe(204)
    const read = async (dashboard: string) => (await fx.db.query('SELECT panels FROM multitable_dashboards WHERE id = $1', [dashboard])).rows[0].panels
    expect.soft(await read(other.dashboard!)).toEqual(panels)
    expect(await read(own.dashboard!)).toEqual([])
  })

  it.each(['aAdmin', 'aMember', 'noOrg'] as const)('binds bulk job review, commit and cancellation to the current organization of %s', async actor => {
    const job = randomUUID()
    const ids = fx.objects.b.ids
    const route = '/sheets/' + ids.sheet + '/ai/shortcut/bulk-job/' + job
    const inspect = async () => [
      await call(actor, 'GET', route), await call(actor, 'GET', route + '/rows'),
      await call(actor, 'POST', route + '/commit', { recordIds: [ids.record] }), await call(actor, 'POST', route + '/cancel'),
    ]
    const absent = await inspect()
    await fx.db.query(`INSERT INTO multitable_ai_bulk_job
      (job_id, actor_id, sheet_id, field_id, scope_fingerprint, status, expires_at)
      VALUES ($1, $2, $3, $4, 'test', 'queued', now() + interval '1 day')`, [job, fx.users[actor], ids.sheet, ids.field])
    const foreign = await inspect()
    for (const [i, reply] of foreign.entries()) {
      expect.soft(absent[i]!.status).toBe(actor === 'noOrg' ? 403 : 404)
      expect.soft([reply.status, reply.text]).toEqual([absent[i]!.status, absent[i]!.text])
    }
    expect.soft((await fx.db.query('SELECT status FROM multitable_ai_bulk_job WHERE job_id = $1', [job])).rows[0].status).toBe('queued')
    await fx.db.query('UPDATE multitable_ai_bulk_job SET actor_id = $2 WHERE job_id = $1', [job, fx.users.bMember])
    expect((await call('bMember', 'GET', route)).status).toBe(200)
    expect((await call('bMember', 'POST', route + '/cancel')).status).toBe(200)
  })

  it('checks the base before evaluating sheet context for self or a target', async () => {
    const check = async (actor: ActorKey, userId?: string) => {
      const reply = await fx.call(actor, 'POST', '/api/permissions/v2/business-check', { body: {
        subject: userId ? { kind: 'target', userId } : { kind: 'self' },
        policyId: 'multitable.context.sheet', resource: { kind: 'sheet', baseId: base, sheetId: sheet },
      } })
      expect(reply.status, reply.text).toBe(200)
      return reply.data.result
    }
    expect(await check('aMember')).toBe('allow')
    expect(await check('aAdmin', fx.users.aMember)).toBe('allow')
    for (const actor of outsiders) expect.soft(await check(actor)).toBe('unknown')
    expect(await check('aAdmin', fx.users.bAdmin)).toBe('unknown')
  })

  it('knows of somebody of another organization no more than of nobody when it is asked what they may do', async () => {
    const policies = [
      { policyId: 'approval-templates.list', mode: 'single', permissions: ['approvals:read'] },
      { policyId: 'attendance.decision-trace', mode: 'single', permissions: ['attendance:read'] },
      { policyId: 'approval-templates.directory.roles', mode: 'any', permissions: ['approval-templates:manage', 'approvals:admin-templates'] },
      { policyId: 'multitable.context.sheet', resource: { kind: 'sheet', baseId: fx.objects.b.ids.base, sheetId: fx.objects.b.ids.sheet } },
      { policyId: 'multitable.context.sheet', resource: { kind: 'sheet', baseId: fx.objects.a.ids.base, sheetId: fx.objects.a.ids.sheet } },
      // Refused before anybody is looked up.
      { policyId: 'approval-templates.list', mode: 'single', permissions: ['approvals:write'] },
    ]
    const ask = async (userId: string, policy: object, actor: ActorKey = 'bAdmin') => {
      const reply = await fx.call(actor, 'POST', '/api/permissions/v2/business-check', { body: { subject: { kind: 'target', userId }, ...policy } })
      return [reply.status, { ...reply.data, evaluatedAt: undefined }]
    }
    for (const policy of policies) {
      const nobody = await ask(randomUUID(), policy)
      for (const userId of [fx.users.aMember, fx.users.aAdmin]) expect.soft(await ask(userId, policy), JSON.stringify(policy)).toEqual(nobody)
    }
    // Of the own people it says what they may do, and of oneself without asking whose one is.
    expect(await ask(fx.users.bMember, policies[0]!)).toMatchObject([200, { result: 'allow' }])
    expect(await ask(fx.users.bAdmin, policies[0]!)).toMatchObject([200, { result: 'allow' }])
    mode.strict = false
    try {
      expect(await ask(fx.users.aMember, policies[0]!)).toMatchObject([200, { result: 'allow' }])
    } finally {
      mode.strict = true
    }
  })

  it('checks the destination before previewing a draft and preserves it through confirmation', async () => {
    const path = '/business-assistant/drafts'
    const draft = { kind: 'emptyTable', baseId: base, name: 'Draft', fields: [{ type: 'string', name: 'Notes' }] }
    const saved = process.env.BUSINESS_ASSISTANT_ENABLED
    process.env.BUSINESS_ASSISTANT_ENABLED = 'true'
    try {
      for (const actor of outsiders) {
        const reply = await call(actor, 'POST', path, draft)
        expect.soft([reply.status, reply.code]).toEqual([404, 'NOT_FOUND'])
      }
      const preview = await call('aMember', 'POST', path, draft)
      expect(preview.status, preview.text).toBe(201)
      const confirm = await call('aMember', 'POST', path + '/' + preview.data.data.draftId + '/commit', { version: 1 })
      expect(confirm.status, confirm.text).toBe(201)
      expect(confirm.data.data.baseId).toBe(base)
    } finally {
      if (saved === undefined) delete process.env.BUSINESS_ASSISTANT_ENABLED
      else process.env.BUSINESS_ASSISTANT_ENABLED = saved
    }
  })

  it('discards an install ledger entry when its base or one of its sheets is outside the organization', async () => {
    const install = async () => {
      const reply = await call('bMember', 'POST', '/templates/project-tracker/install', { baseName: 'Ledger example' })
      expect(reply.status, reply.text).toBe(201)
      return reply.data.data.base.id as string
    }
    const first = await install()
    await fx.db.query('UPDATE meta_multitable_template_installs SET base_id = $2, sheet_ids = ARRAY[$3]::text[] WHERE base_id = $1',
      [first, base, sheet])
    const second = await install()
    expect(second).not.toBe(first)
    await fx.db.query('UPDATE meta_multitable_template_installs SET sheet_ids = ARRAY[$2]::text[] WHERE base_id = $1',
      [second, sheet])
    expect(await install()).not.toBe(second)
  })

  it('creates the stock preparation base in the plugin project organization and refuses foreign adoption', async () => {
    const route = '/api/integration/stock-preparation/target/ensure'
    const reply = await fx.call('aAdmin', 'POST', route, { body: {} })
    expect(reply.status, reply.text).toBe(201)
    const projectId = `${fx.orgs.a}:integration-core`
    const { rows } = await fx.db.query(
      `SELECT b.id, b.org_id, b.is_org_default FROM plugin_multitable_object_registry r
       JOIN meta_sheets s ON s.id = r.sheet_id JOIN meta_bases b ON b.id = s.base_id
       WHERE r.project_id = $1 AND r.object_id = 'plm_stock_preparation_main'`,
      [projectId],
    )
    expect(rows).toEqual([{ id: expect.stringMatching(/^base_integration-core_sp_/), org_id: fx.orgs.a, is_org_default: false }])

    const { ensureSystemBase } = await import('../../src/multitable/provisioning')
    const baseId = rows[0].id as string
    const input = { query: (sql: string, params?: unknown[]) => fx.db.query(sql, params), baseId, name: 'Stock preparation' }
    await expect(ensureSystemBase({ ...input, projectId })).resolves.toEqual({ baseId, created: false })
    for (const other of [`${fx.orgs.b}:integration-core`, 'integration-core']) {
      await expect(ensureSystemBase({ ...input, projectId: other })).rejects.toMatchObject({
        code: 'MULTITABLE_BASE_ADOPTION_REFUSED', reason: 'missing',
      })
    }
  })

  it('uses the project default for plugin sheets and does not adopt a foreign base or sheet', async () => {
    const { createSheet, ensureObject, findObjectSheet, getObjectSheetId } = await import('../../src/multitable/provisioning')
    const query = (sql: string, params?: unknown[]) => fx.db.query(sql, params)
    const projectId = `${fx.orgs.a}:attendance`
    const descriptor = { id: 'org_default_sample', name: 'Sample' }
    const own = await ensureObject({ query, projectId, descriptor })
    expect((await query('SELECT id FROM meta_bases WHERE org_id = $1 AND is_org_default', [fx.orgs.a])).rows)
      .toEqual([{ id: own.sheet.baseId }])
    await expect(findObjectSheet(query, projectId, descriptor.id)).resolves.toMatchObject({ id: own.sheet.id, isOrgDefault: true })

    const baseId = fx.objects.b.ids.base!
    const foreign = { id: 'other_sample', name: 'Sample' }
    await expect(ensureObject({ query, projectId, baseId, descriptor: foreign })).rejects.toMatchObject({
      code: 'MULTITABLE_BASE_ADOPTION_REFUSED', reason: 'missing',
    })
    const sheetId = getObjectSheetId(projectId, foreign.id)
    await expect(createSheet({ query, sheetId, baseId, name: foreign.name })).resolves.toEqual({ created: false, sheet: null })
    await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [sheetId, baseId, foreign.name])
    await expect(findObjectSheet(query, projectId, foreign.id)).resolves.toBeNull()
    await expect(ensureObject({ query, projectId, descriptor: foreign })).rejects.toThrow('Failed to ensure sheet')
  })

  it('requires the base organization even for a registered project cleanup target', async () => {
    const { prepareProjectDeleteSheetWrites } = await import('../../src/services/stock-preparation-project-delete-sheet-writes')
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      const { sheet, record } = fx.objects.a.ids
      await client.query(
        `INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
         VALUES ($1, $2, 'cleanup', 'plugin-integration-core')`, [sheet, `${fx.orgs.b}:integration-core`],
      )
      const tx = { query: async (sql: string, args?: unknown[]) => (await client.query(sql, args)).rows }
      const selected = new Map([[sheet!, { recordIds: [record!] }]])
      const prepare = (org: string) => prepareProjectDeleteSheetWrites(tx, org, 'sample', { selected, dedicatedSheetId: null })
      await expect(prepare(fx.orgs.b)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS' })
      await client.query(
        `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level)
         VALUES ($1, $2, 'user', $3, 'read')`, [sheet, record, fx.users.aAdmin],
      )
      await expect(prepare(fx.orgs.b)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS' })
      await client.query('UPDATE plugin_multitable_object_registry SET project_id = $1 WHERE sheet_id = $2', [`${fx.orgs.a}:integration-core`, sheet])
      await expect(prepare(fx.orgs.a)).resolves.toHaveProperty('deleteDependency')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('materializes approvals into a base of their organization, not into a shared one', async () => {
    const { rows } = await fx.db.query<{ instance_id: string; org_id: string }>(
      `SELECT p.instance_id, b.org_id FROM approval_record_projection p
         JOIN meta_records r ON r.id = p.record_id
         JOIN meta_sheets s ON s.id = r.sheet_id
         JOIN meta_bases b ON b.id = s.base_id`)
    expect(Object.fromEntries(rows.map(row => [row.instance_id, row.org_id]))).toMatchObject({
      [fx.objects.a.ids.approval!]: fx.orgs.a, [fx.objects.b.ids.approval!]: fx.orgs.b,
    })
  })

  it('projects statistics into the source organization and refuses an occupied base even with the system owner', async () => {
    const { deriveElearningProjectionBaseId, ELEARNING_PROJECTION_SYSTEM_OWNER } = await import('../../src/multitable/elearning-projection-constants')
    const sync = async (org: 'a' | 'b') => {
      const { rows } = await fx.db.query<{ department_id: string }>(
        `WITH department AS (
           INSERT INTO directory_departments (integration_id, provider, external_department_id, name)
           VALUES ($1, 'dingtalk', 'stats', 'Statistics') RETURNING id, integration_id, provider
         )
         INSERT INTO elearning_stats_daily
           (org_id, directory_integration_id, directory_provider, department_id, dataset, stats_date,
            period_start, period_end, source_version, payload_digest, suppressed, min_group_size)
         SELECT $2, integration_id, provider, id, 'department_overview', '2026-08-30',
                '2026-08-30T00:00:00Z', '2026-08-31T00:00:00Z', '1', repeat('a', 64), true, 5
           FROM department RETURNING department_id`,
        [fx.objects[org].ids.integration, fx.orgs[org]],
      )
      const url = `/api/elearning/admin/analytics/departments/${rows[0]!.department_id}/daily/2026-08-30/multitable`
      return fx.call(org === 'a' ? 'aAdmin' : 'bAdmin', 'POST', url, { body: {} })
    }
    const projected = await sync('b')
    expect(projected.status, projected.text).toBe(200)
    expect.soft((await fx.db.query('SELECT org_id FROM meta_bases WHERE id = $1', [projected.data.baseId])).rows)
      .toEqual([{ org_id: fx.orgs.b }])
    const occupied = deriveElearningProjectionBaseId(fx.orgs.a)
    await fx.db.query('INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, $1, $2, $3)',
      [occupied, ELEARNING_PROJECTION_SYSTEM_OWNER, fx.orgs.b])
    expect((await sync('a')).data).toEqual({ error: 'unavailable' })
    expect((await fx.db.query('SELECT id FROM meta_sheets WHERE base_id = $1', [occupied])).rows).toEqual([])
  })

  it('binds assignment exports to their source organization and ignores a registry pointing outside it', async () => {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const { storeElearningContentRevision } = await import('../../src/services/elearning-content-revision-postgres')
    const { publishElearningContentCourse } = await import('../../src/services/elearning-content-course-publish')
    const { deriveAssignmentResultsTarget, ASSIGNMENT_RESULTS_SYSTEM_OWNER, ASSIGNMENT_RESULTS_SYSTEM_KIND, loadAssignmentResultsBinding } =
      await import('../../src/multitable/elearning-assignment-results-identity')
    const actor = { orgId: fx.orgs.b, actorId: fx.users.bAdmin }
    const revision = await storeElearningContentRevision(poolManager.get(), {
      ...actor, requestId: randomUUID(), itemType: 'article', title: 'Article', articleHtml: '<p>Article</p>', externalUrl: null,
    })
    const course = await publishElearningContentCourse(poolManager.get(), {
      ...actor, requestId: randomUUID(), title: 'Course', items: [{ itemType: 'article', contentRevisionId: revision.contentRevisionId }],
    })
    const assignment = randomUUID()
    await fx.db.query(
      `INSERT INTO elearning_assignments (id, org_id, course_version_id, assigned_by, source_key, request_hash, request_hash_version)
       VALUES ($1, $2, $3, $4, $5, repeat('d', 64), 1)`, [assignment, actor.orgId, course.courseVersionId, actor.actorId, randomUUID()],
    )
    await fx.db.query(
      `INSERT INTO elearning_assignment_members (org_id, assignment_id, course_version_id, user_id, source)
       VALUES ($1, $2, $3, $4, 'manual')`, [actor.orgId, assignment, course.courseVersionId, fx.users.bMember],
    )
    const path = `/api/elearning/assignments/${assignment}/result-export`
    const request = () => fx.call('bAdmin', 'POST', path, { body: { expectedMemberCount: 1 } })
    const result = await request()
    expect(result.status, result.text).toBe(200)
    expect.soft((await fx.db.query('SELECT org_id FROM meta_bases WHERE id = $1', [result.data.baseId])).rows)
      .toEqual([{ org_id: actor.orgId }])
    expect((await request()).data.unchanged).toBe(1)

    const other = { ...actor, assignmentId: randomUUID() }
    const { baseId, sheetId } = deriveAssignmentResultsTarget(other)
    await fx.db.query('INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, $1, $2, $3)',
      [baseId, ASSIGNMENT_RESULTS_SYSTEM_OWNER, fx.orgs.a])
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id, system_kind) VALUES ($1, $1, $2, $3)',
      [sheetId, baseId, ASSIGNMENT_RESULTS_SYSTEM_KIND])
    await fx.db.query(
      `INSERT INTO elearning_assignment_result_sheets (org_id, actor_id, assignment_id, base_id, sheet_id, learner_ids)
       VALUES ($1, $2, $3, $4, $5, $6)`, [actor.orgId, actor.actorId, other.assignmentId, baseId, sheetId, [fx.users.bMember]],
    )
    expect(await loadAssignmentResultsBinding(fx.db.query.bind(fx.db), { sheetId })).toBeNull()
  })

  it('retires archive recomputation for a link to another organization and keeps it while a linked sheet is in the trash', async () => {
    const { runRecoveryArchiveDerivedTransaction } = await import('../../src/multitable/recovery-archive-derived-processor')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const authority = await import('../../src/multitable/recovery-authorization-stability')
    const trashed = randomUUID()
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name, deleted_at) VALUES ($1, $2, $1, now())', [trashed, base])
    const lease = vi.spyOn(authority, 'acquireRecoveryAuthorityLease').mockResolvedValue('ready')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    try {
      const write = vi.fn(async () => true)
      const run = (linked: string) => runRecoveryArchiveDerivedTransaction(
        fn => poolManager.get().transaction(({ query }) => fn(query)),
        {
          identity: { jobId: randomUUID(), baseId: base, sheetId: sheet, workspaceId: 'workspace-a', actorId: fx.users.aAdmin },
          recordId: fx.objects.a.ids.record!, revisionId: randomUUID(), fieldIds: [],
          linkInvalidations: [{ sheetId: linked, recordIds: [], fieldIds: [] }],
        },
        write,
      )
      await expect(run(sheet)).resolves.toBe(true)
      await expect(run(fx.objects.b.ids.sheet!)).resolves.toBe(true)
      await expect(run('unknown-sheet')).resolves.toBe(true)
      // The sheet can come back, and then its values are needed: the entry waits, as it does in compatibility mode.
      await expect(run(trashed)).rejects.toThrow('RECOVERY_DERIVED_SCOPE_CHANGED')
      expect(write).toHaveBeenCalledTimes(1)
      expect(lease).toHaveBeenCalledTimes(1)
    } finally {
      lease.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('counts only visible rows towards the base and sheet limits, including for administrators', async () => {
    await fx.db.query(`INSERT INTO meta_bases (id, name, org_id, created_at)
      SELECT 'early-' || n, 'Early', CASE WHEN n <= 201 THEN $1 ELSE $2 END, now() - interval '2 days'
      FROM generate_series(1,402) n`, [fx.orgs.a, fx.orgs.b])
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at, system_kind)
      SELECT 'early-sheet-' || n, 'early-' || n, 'Early', now() - interval '2 days',
        CASE WHEN n > 201 THEN 'people_directory' END FROM generate_series(1,402) n`)
    for (const actor of outsiders) {
      const bases = await call(actor, 'GET', '/bases?includeRecordCounts=true')
      const sheets = await call(actor, 'GET', '/sheets')
      expect.soft(bases.text).toContain(fx.objects.b.ids.base)
      expect.soft(sheets.text).toContain(fx.objects.b.ids.sheet)
      expect.soft(bases.text).not.toContain('early-')
      expect.soft(sheets.text).not.toContain('early-')
    }
    for (const list of ['bases', 'sheets']) {
      const reply = await call('aAdmin', 'GET', '/' + list)
      expect(reply.data.data[list]).toHaveLength(200)
    }
  })

  it('reads on from batch to batch without losing or repeating a sheet, and no further than it has to', async () => {
    // Hidden sheets a microsecond apart, three to a moment, with a readable one on both sides of every batch's end and one without a time.
    const baseId = fx.objects.b.ids.base!
    const visible = [1, 200, 201, 400, 401, 450]
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at, system_kind)
      SELECT 'batch-' || lpad(n::text, 4, '0'), $1, 'Batch', '2001-01-01 00:00:00+00'::timestamptz + ((n + 2) / 3) * interval '1 microsecond',
        CASE WHEN n = ANY($2::int[]) THEN NULL ELSE 'people_directory' END FROM generate_series(1, 450) n`, [baseId, visible])
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at) VALUES ('batch-timeless', $1, 'Batch', NULL)`, [baseId])
    const expected = [...visible.map(n => 'batch-' + String(n).padStart(4, '0')), 'batch-timeless']
    try {
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      const asked = vi.spyOn(poolManager.get(), 'query')
      const batches = () => asked.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('AS listed_at')).length
      for (const actor of outsiders) {
        const listed = await call(actor, 'GET', '/sheets')
        const ids = listed.data.data.sheets.map((row: { id: string }) => row.id).filter((id: string) => id.startsWith('batch-'))
        expect(ids).toEqual(expected)
      }
      asked.mockClear()
      // Every sheet of this organization can be read, and one batch fills the list.
      expect((await call('aAdmin', 'GET', '/sheets')).data.data.sheets).toHaveLength(200)
      expect(batches()).toBe(1)
      asked.mockRestore()
    } finally {
      await fx.db.query(`DELETE FROM meta_sheets WHERE id LIKE 'batch-%'`)
    }
  })

  it('lists a base for one readable sheet and counts the records of all of them, a batch of sheets at a time', async () => {
    const visible = [1, 350, 1500]
    await fx.db.query(`INSERT INTO meta_bases (id, name, org_id, created_at) VALUES
      ('counted', 'Counted', $1, '2000-01-01'), ('counted-hidden', 'Hidden', $1, '2000-01-02'), ('', 'Counted without an id', $1, '2000-01-03')`, [fx.orgs.b])
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at, system_kind)
      SELECT 'counted-' || lpad(n::text, 4, '0'), 'counted', 'Counted', '2000-01-01'::timestamptz + n * interval '1 microsecond',
        CASE WHEN n = ANY($1::int[]) THEN NULL ELSE 'people_directory' END FROM generate_series(1, 1500) n`, [visible])
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, system_kind) VALUES
      ('counted-other', 'counted-hidden', 'Hidden', 'people_directory'), ('counted-without', '', 'Readable', NULL)`)
    await fx.db.query(`INSERT INTO meta_records (id, sheet_id, version, data)
      SELECT 'counted-' || s || '-' || n, 'counted-' || lpad(s::text, 4, '0'), 1, '{}'::jsonb FROM unnest($1::int[]) s, generate_series(1, 2) n`, [visible])
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const asked = vi.spyOn(poolManager.get(), 'query')
    try {
      const listed = async (actor: ActorKey, query = '') => {
        const reply = await call(actor, 'GET', '/bases' + query)
        expect(reply.status, reply.text).toBe(200)
        return (reply.data.data.bases as Array<{ id: string; recordCount?: number }>).filter(row => row.id === '' || row.id.startsWith('counted'))
      }
      for (const actor of outsiders) {
        expect((await listed(actor, '?includeRecordCounts=true')).map(({ id, recordCount }) => ({ id, recordCount })))
          .toEqual([{ id: 'counted', recordCount: 6 }])
        asked.mockClear()
        expect((await listed(actor)).map(row => row.id)).toEqual(['counted'])
        const statements = asked.mock.calls.filter(([sql]) => typeof sql === 'string' && /FROM meta_sheets\s+WHERE/.test(sql) && sql.includes('row_level_read_permissions_enabled'))
        expect(statements.length).toBeGreaterThan(0)
        for (const [sql, params] of statements) {
          expect(sql).toContain('CROSS JOIN LATERAL')
          const [bases, , , each] = params as [string[], string[], string[], number]
          expect(bases.length * each).toBeLessThanOrEqual(3200)
        }
      }
    } finally {
      asked.mockRestore()
      await fx.db.query(`DELETE FROM meta_records WHERE id LIKE 'counted-%'`)
      await fx.db.query(`DELETE FROM meta_sheets WHERE id LIKE 'counted-%'`)
      await fx.db.query(`DELETE FROM meta_bases WHERE id = '' OR id LIKE 'counted%'`)
    }
  })

  it('filters system sheets before limiting template capture to fifty sheets', async () => {
    const baseId = fx.objects.b.ids.base!
    await fx.db.query(`INSERT INTO meta_sheets (id, base_id, name, created_at, system_kind)
      SELECT 'hidden-' || n, $1, 'Hidden', now() - interval '1 day', 'people_directory'
      FROM generate_series(1,250) n`, [baseId])
    const saved = await call('bMember', 'POST', '/templates', { baseId })
    expect(saved.status, saved.text).toBe(201)
    expect(saved.text).toContain(fx.objects.b.marker)
    expect(saved.text).not.toContain('Hidden')
  })

  it('filters automation runs before limits and counts, and resolves only names in the session organization', async () => {
    const a = fx.objects.a, b = fx.objects.b
    // 'run-old' ran on a sheet of B for a rule that is on a sheet of A now: it is a run of neither.
    await fx.db.query(`INSERT INTO multitable_automation_executions
      (id, rule_id, sheet_id, triggered_by, triggered_at, status, steps, created_at) VALUES
      ('run-a', $1, $2, 'event', now(), 'success', '[]', now() - interval '3 minutes'),
      ('run-b', $3, $4, 'event', now(), 'success', '[]', now() - interval '2 minutes'),
      ('run-old', $1, $4, 'event', now(), 'success', '[]', now() - interval '1 minute'),
      ('run-unbound', $1, NULL, 'event', now(), 'success', '[]', now())`,
    [a.ids.rule, a.ids.sheet, b.ids.rule, b.ids.sheet])
    const list = '/automation-executions'
    const own = await call('aAdmin', 'GET', list + '?limit=1')
    expect(own.status, own.text).toBe(200)
    expect.soft(own.data.executions).toMatchObject([
      { id: 'run-a', sheetName: a.marker + '-sheet', ruleName: a.marker + '-rule' },
    ])
    const other = await call('bAdmin', 'GET', list + '?limit=2')
    expect.soft(other.data.executions).toHaveLength(1)
    expect.soft(other.data.executions).toMatchObject([{ id: 'run-b', sheetName: b.marker + '-sheet', ruleName: b.marker + '-rule' }])
    expect.soft((await call('aAdmin', 'GET', list + '?sheetId=' + b.ids.sheet)).text)
      .toBe((await call('aAdmin', 'GET', list + '?sheetId=missing')).text)
    const rule = '/sheets/' + sheet + '/automations/' + a.ids.rule
    for (const actor of ['aMember', 'aAdmin'] as const) {
      expect.soft((await call(actor, 'GET', rule + '/logs?limit=1')).data.executions).toMatchObject([{ id: 'run-a' }])
      expect.soft((await call(actor, 'GET', rule + '/stats')).data.total).toBe(1)
    }
    const { db } = await import('../../src/db/db')
    const { resolveExecutionNameMaps } = await import('../../src/multitable/automation-execution-names')
    const names = (authenticatedTenantId?: string) =>
      resolveExecutionNameMaps(db, [a.ids.rule, b.ids.rule], [a.ids.sheet, b.ids.sheet], { authenticatedTenantId })
    expect.soft(await names(fx.orgs.a)).toEqual({
      ruleNames: new Map([[a.ids.rule, a.marker + '-rule']]), sheetNames: new Map([[a.ids.sheet, a.marker + '-sheet']]),
    })
    expect.soft(await names()).toEqual({ ruleNames: new Map(), sheetNames: new Map() })
  })
})
