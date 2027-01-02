import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { MultitableProvisioningQueryFn } from '../../src/multitable/provisioning'
import type { MultiOrgFixture } from './multi-org-fixture'

const modes = [
  { mode: 'strict, another organization', strict: true, target: 'b', refused: true },
  { mode: 'strict, same organization', strict: true, target: 'mover', refused: false },
  { mode: 'compatibility, another organization', strict: false, target: 'b', refused: false },
] as const
const gone = { mode: 'strict, gone', strict: true, target: null, refused: false } as const
const refusal = { code: 'CROSS_ORG_REFERENCE', statusCode: 422 }
const httpRefusal = { status: 422, data: { ok: false, error: { code: refusal.code } } }

/** What makes the ids of an installation: the base gets this one. In strict mode nobody else can name it. */
const named = (baseId: string) => (prefix: string): string => prefix === 'base' ? baseId : `${prefix}_${randomUUID()}`

async function transaction<T>(fixture: MultiOrgFixture, write: (query: MultitableProvisioningQueryFn) => Promise<T>) {
  const client = await fixture.db.connect()
  try {
    await client.query('BEGIN')
    const result = await write((sql, params) => client.query(sql, params))
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export function fieldWriterCases(get: () => MultiOrgFixture, setStrict: (strict: boolean) => void) {
  const provisioningCases = [
    ...['create', 'repair', 'patch'].flatMap(action => modes.map(mode => ({ ...mode, action }))),
    { ...gone, action: 'patch' },
  ]
  it.each(provisioningCases)('plugin field $action ($mode)', async ({ action, strict, target, refused }) => {
    const { ensureObject, ensureMissingObjectFields, getObjectFieldId, getObjectSheetId, patchObjectFieldProperty } =
      await import('../../src/multitable/provisioning')
    const fixture = get()
    const { db, objects, orgs } = fixture
    const projectId = `${orgs.a}:${randomUUID()}`
    const objectId = 'tasks'
    const sheetId = getObjectSheetId(projectId, objectId)
    const fieldId = getObjectFieldId(projectId, objectId, 'link')
    const property = { foreignDatasheetId: target ? objects[target].ids.sheet : randomUUID() }
    const link = { id: 'link', name: 'Link', type: 'link' as const, property }
    const install = () => transaction(fixture, query => ensureObject({
      query, projectId, baseId: objects.a.ids.base, descriptor: { id: objectId, name: 'Tasks', fields: [link] },
    }))
    if (action === 'patch') {
      setStrict(false)
      await install()
    } else if (action === 'repair') {
      await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, objects.a.ids.base])
    }
    setStrict(strict)
    const result = action === 'create' ? install() : transaction(fixture, async query => {
      if (action === 'repair') await ensureMissingObjectFields({ query, projectId, objectId, fields: [link] })
      else await patchObjectFieldProperty({ query, projectId, objectId, fieldId: 'link', propertyPatch: { limitSingleRecord: true } })
    })
    if (refused) await expect(result).rejects.toMatchObject(refusal)
    else await result
    const stored = await db.query('SELECT property FROM meta_fields WHERE id = $1', [fieldId])
    if (refused && action !== 'patch') {
      expect(stored.rows).toHaveLength(0)
      if (action === 'create') expect((await db.query('SELECT id FROM meta_sheets WHERE id = $1', [sheetId])).rows).toHaveLength(0)
    } else {
      expect(stored.rows[0]?.property).toMatchObject(property)
      expect(stored.rows[0]?.property.limitSingleRecord).toBe(action === 'patch' && !refused ? true : undefined)
    }
  })

  it('records what a plugin formula depends on with each write, and nothing of what it named before', async () => {
    const { ensureFields, ensureMissingObjectFields, ensureObject, getObjectFieldId, patchObjectFieldProperty } =
      await import('../../src/multitable/provisioning')
    const fixture = get()
    const projectId = `${fixture.orgs.a}:${randomUUID()}`
    const objectId = 'tasks'
    const id = (field: string) => getObjectFieldId(projectId, objectId, field)
    const formula = (field: string, ...named: string[]) =>
      ({ id: field, name: field, type: 'formula' as const, property: { expression: '=' + named.map(name => `{${id(name)}}`).join('+') } })
    const dependencies = async (field: string) => (await fixture.db.query(
      'SELECT depends_on_field_id AS field, depends_on_sheet_id AS sheet FROM formula_dependencies WHERE field_id = $1 ORDER BY 1', [id(field)])).rows
    const on = (sheet: string, ...named: string[]) => named.map(name => ({ field: id(name), sheet })).sort((a, b) => (a.field < b.field ? -1 : 1))
    const sheet = await transaction(fixture, async query => (await ensureObject({
      // The formula comes before one of the fields it names.
      query, projectId, baseId: fixture.objects.a.ids.base, descriptor: { id: objectId, name: 'Tasks', fields: [
        { id: 'one', name: 'One', type: 'number' }, formula('sum', 'one', 'two'), { id: 'two', name: 'Two', type: 'number' },
      ] },
    })).sheet.id)
    expect(await dependencies('sum')).toEqual(on(sheet, 'one', 'two'))

    await transaction(fixture, query => ensureMissingObjectFields({ query, projectId, objectId, fields: [formula('later', 'one')] }))
    expect(await dependencies('later')).toEqual(on(sheet, 'one'))

    await transaction(fixture, query => patchObjectFieldProperty({ query, projectId, objectId, fieldId: 'sum', propertyPatch: formula('sum', 'two').property }))
    expect(await dependencies('sum')).toEqual(on(sheet, 'two'))

    const overwrite = (field: Parameters<typeof ensureFields>[0]['fields'][number]) =>
      transaction(fixture, query => ensureFields({ query, sheetId: sheet, overwriteMode: 'overwrite', fields: [{ ...field, id: id('sum') }] }))
    await overwrite(formula('sum', 'one'))
    expect(await dependencies('sum')).toEqual(on(sheet, 'one'))
    // A refused write leaves the expression and what it depends on as they were.
    await expect(overwrite({ ...formula('sum'), property: { expression: `={${fixture.objects.b.ids.field}}` } })).rejects.toMatchObject(refusal)
    expect(await dependencies('sum')).toEqual(on(sheet, 'one'))
    await overwrite({ id: 'sum', name: 'sum', type: 'string' })
    expect(await dependencies('sum')).toEqual([])
  })

  it('finds an old setting that names a new sheet beyond the first read of the candidates', async () => {
    const { ensureSheet } = await import('../../src/multitable/provisioning')
    const fixture = get()
    const { db, objects } = fixture
    const sheetId = `sheet_${randomUUID()}`
    // Settings kept as a JSON string are candidates whatever they say.
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
      SELECT 'fld_candidate_' || lpad(n::text, 4, '0'), $1, 'Old', 'string', to_jsonb('{}'::text), n FROM generate_series(1, 1001) n`, [objects.b.ids.sheet])
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ('fld_candidate_9999', $1, 'Old link', 'link', to_jsonb($2::text), 1)`,
      [objects.b.ids.sheet, JSON.stringify({ foreignSheetId: sheetId })])
    try {
      const reads: string[] = []
      const write = transaction(fixture, query => ensureSheet({
        query: (sql, params) => { if (sql.includes('FROM meta_fields') && sql.includes('LIMIT')) reads.push(String(params?.[2])); return query(sql, params) },
        sheetId, baseId: objects.a.ids.base, name: 'New', access: { authenticatedTenantId: fixture.orgs.a },
      }))
      await expect(write).rejects.toMatchObject(refusal)
      expect(reads.length).toBeGreaterThan(2)
      expect(new Set(reads).size).toBe(reads.length)
      expect((await db.query('SELECT id FROM meta_sheets WHERE id = $1', [sheetId])).rows).toEqual([])
    } finally {
      await db.query("DELETE FROM meta_fields WHERE id LIKE 'fld\\_candidate\\_%'")
    }
  })

  it('does not update a field of another organization on a provisioning id conflict', async () => {
    const { ensureFields } = await import('../../src/multitable/provisioning')
    const fixture = get()
    const { db, objects } = fixture
    const id = `fld_${randomUUID()}`
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Text', 'string', '{}', 1)`,
      [id, objects.b.ids.sheet])
    const write = transaction(fixture, query => ensureFields({
      query, sheetId: objects.a.ids.sheet, overwriteMode: 'overwrite',
      fields: [{ id, name: 'Link', type: 'link', property: { foreignSheetId: objects.a.ids.sheet } }],
    }))
    await expect(write).rejects.toMatchObject({ code: 'FIELD_ID_TAKEN' })
    expect((await db.query('SELECT type, property FROM meta_fields WHERE id = $1', [id])).rows).toEqual([{ type: 'string', property: {} }])
  })

  it('rolls back a forward reference when another sheet takes the planned field id', async () => {
    const { ensureMissingObjectFields, getObjectFieldId, getObjectSheetId } = await import('../../src/multitable/provisioning')
    const fixture = get()
    const { db, objects } = fixture
    const projectId = `${fixture.orgs.a}:${randomUUID()}`
    const objectId = 'tasks'
    const sheetId = getObjectSheetId(projectId, objectId)
    const target = getObjectFieldId(projectId, objectId, 'later')
    await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, objects.a.ids.base])
    const write = transaction(fixture, query => ensureMissingObjectFields({
      projectId, objectId, fields: [
        { id: 'first', type: 'string', name: 'First', property: { requiredWhen: { fieldId: target } } },
        { id: 'later', type: 'string', name: 'Later' },
      ],
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO meta_fields') && params?.[0] === target) {
          await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
            VALUES ($1, $2, 'Other', 'string', '{}', 1)`, [target, objects.b.ids.sheet])
        }
        return query(sql, params)
      },
    }))
    await expect(write).rejects.toMatchObject(refusal)
    const retry = transaction(fixture, query => ensureMissingObjectFields({
      query, projectId, objectId, fields: [{ id: 'later', type: 'string', name: 'Later' }],
    }))
    await expect(retry).rejects.toMatchObject(refusal)
    expect((await db.query('SELECT id FROM meta_fields WHERE sheet_id = $1', [sheetId])).rowCount).toBe(0)
  })

  it('a new view of a plugin names fields of this organization only', async () => {
    setStrict(true)
    const { createView } = await import('../../src/multitable/provisioning')
    const { db, objects } = get()
    const viewId = randomUUID()
    const create = (fieldId: string) => createView({
      query: db.query.bind(db), sheetId: objects.a.ids.sheet!, viewId, name: 'Tasks', config: { fieldOrder: [fieldId] },
    })
    const stored = async () => (await db.query('SELECT config FROM meta_views WHERE id = $1', [viewId])).rows
    for (const fieldId of [objects.b.ids.field!, randomUUID()]) {
      await expect.soft(create(fieldId)).rejects.toMatchObject(refusal)
      expect.soft(await stored()).toEqual([])
    }
    await create(objects.a.ids.field!)
    expect(await stored()).toEqual([{ config: { fieldOrder: [objects.a.ids.field] } }])
    await db.query('DELETE FROM meta_views WHERE id = $1', [viewId])
  })

  it('additive provisioning and preserve skip discarded descriptors', async () => {
    const { ensureObject, ensureMissingObjectFields, getObjectFieldId, ensureFields } = await import('../../src/multitable/provisioning')
    const fixture = get()
    const projectId = `${fixture.orgs.a}:${randomUUID()}`
    const objectId = 'tasks'
    const field = { id: 'task', type: 'string' as const, name: 'Task' }
    const proposed = { ...field, type: 'link' as const, property: { foreignSheetId: fixture.objects.b.ids.sheet } }
    const id = getObjectFieldId(projectId, objectId, field.id)
    await transaction(fixture, async query => {
      const { sheet } = await ensureObject({ query, projectId, baseId: fixture.objects.a.ids.base, descriptor: {
        id: objectId, name: 'Tasks', fields: [field],
      } })
      const added = await ensureMissingObjectFields({ query, projectId, objectId, fields: [proposed] })
      expect(added).toEqual({ addedFieldIds: [], skippedExistingFieldIds: [id] })
      const preserved = await ensureFields({ query, sheetId: sheet.id, overwriteMode: 'preserve', fields: [{ ...proposed, id }] })
      expect(preserved[0]).toMatchObject({ type: 'string', property: {} })
    })
  })

  it('installs a template referring to a later sheet of the same new base', async () => {
    const { installMultitableTemplate, buildTemplateWouldCreate } = await import('../../src/multitable/template-library')
    const fixture = get()
    const baseId = `base_${randomUUID()}`
    const property = { foreignSheetId: '' }
    const template = {
      id: 'project', name: 'Project', icon: 'table', color: '', category: '', description: '',
      sheets: [
        { id: 'tasks', name: 'Tasks', views: [], fields: [{ id: 'link', name: 'Link', type: 'link' as const, property }] },
        { id: 'owners', name: 'Owners', views: [], fields: [] },
      ],
    }
    property.foreignSheetId = buildTemplateWouldCreate(template, { baseId, baseName: 'Project' }).sheets[1]!.id
    const installed = await transaction(fixture, query => installMultitableTemplate({
      query, access: { authenticatedTenantId: fixture.orgs.a }, idGenerator: named(baseId), ownerId: fixture.users.aAdmin, templateId: template.id, template,
    }))
    expect(installed.fields[0]?.property).toEqual({ foreignSheetId: installed.sheets[1]?.id })
    const base = await fixture.db.query('SELECT org_id FROM meta_bases WHERE id = $1', [baseId])
    expect(base.rows[0].org_id).toBe(fixture.orgs.a)
  })

  it.each(modes)('template fields are checked in the new base ($mode)', async ({ strict, target, refused }) => {
    const { installMultitableTemplate } = await import('../../src/multitable/template-library')
    const fixture = get()
    const baseId = `base_${randomUUID()}`
    const property = { datasheetId: fixture.objects[target].ids.sheet }
    setStrict(strict)
    const result = transaction(fixture, query => installMultitableTemplate({
      query, access: { authenticatedTenantId: fixture.orgs.a }, idGenerator: named(baseId), ownerId: fixture.users.aAdmin, templateId: 'project',
      template: {
        id: 'project', name: 'Project', icon: 'table', color: '', category: '', description: '',
        sheets: [{ id: 'tasks', name: 'Tasks', views: [], fields: [{ id: 'link', name: 'Link', type: 'link', property }] }],
      },
    }))
    if (refused) {
      await expect(result).rejects.toMatchObject(refusal)
      expect((await fixture.db.query('SELECT id FROM meta_bases WHERE id = $1', [baseId])).rows).toHaveLength(0)
    } else {
      expect((await result).fields[0]?.property).toEqual(property)
    }
  })

  it.each(modes)('copy checks final links and records resolved dependencies after remapping ($mode)', async ({ strict, target, refused }) => {
    const { db, objects, call } = get()
    const source = `sheet_${randomUUID()}`
    const link = `fld_${randomUUID()}`
    const { sheet, base, field } = objects[target].ids
    await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [source, objects.a.ids.base])
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
      ($1, $2, 'Count', 'formula', $3, 1), ($4, $2, 'Link', 'link', $5, 2)`,
    [`fld_${randomUUID()}`, source, { expression: `RELCOUNTIF("${link}", "${field}", "=", "x")` }, link,
      { foreignSheetId: sheet, foreignBaseId: base }])
    setStrict(strict)
    const copySheet = () => call('aAdmin', 'POST', `/api/multitable/sheets/${source}/copy`, {
      body: { withData: false, permissionMode: 'inherit' },
    })
    const reply = await copySheet()
    if (refused) {
      // A formula with an unreadable dependency fails the full-read gate before the copy can check the link.
      expect(reply, reply.text).toMatchObject({ status: 403, code: 'COPY_SOURCE_NOT_FULLY_READABLE' })
      await db.query("DELETE FROM meta_fields WHERE sheet_id = $1 AND type = 'formula'", [source])
      const foreign = await copySheet()
      expect(foreign, foreign.text).toMatchObject(httpRefusal)
      for (const property of [
        { foreignSheetId: randomUUID(), foreignBaseId: base },
        { foreignSheetId: sheet },
        { foreignSheetId: objects.mover.ids.sheet, foreignBaseId: base },
        { foreignSheetId: objects.mover.ids.sheet, foreignBaseId: randomUUID() },
      ]) {
        await db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [link, property])
        const refusedCopy = await copySheet()
        expect.soft([refusedCopy.status, refusedCopy.text]).toEqual([foreign.status, foreign.text])
      }
      expect((await db.query('SELECT id FROM meta_sheets WHERE copied_from_sheet_id = $1', [source])).rows).toHaveLength(0)
      return
    }
    expect(reply.status, reply.text).toBe(201)
    const copy = reply.data.data.sheet.id
    const fields = await db.query("SELECT id, property FROM meta_fields WHERE sheet_id = $1 AND type = 'link'", [copy])
    expect(fields.rows[0]?.property).toMatchObject({ foreignSheetId: sheet, foreignBaseId: base })
    const dependencies = await db.query('SELECT depends_on_field_id, depends_on_sheet_id FROM formula_dependencies WHERE sheet_id = $1', [copy])
    const copiedLink = fields.rows[0].id
    expect(copiedLink).not.toBe(link)
    expect(dependencies.rows).toContainEqual({ depends_on_field_id: copiedLink, depends_on_sheet_id: strict ? copy : null })
    if (strict) expect(dependencies.rows).toContainEqual({ depends_on_field_id: field, depends_on_sheet_id: sheet })
    else expect(dependencies.rows).toHaveLength(1)
  })

  it.each(modes)('checks sheet references retained in copied views ($mode)', async ({ strict, target, refused }) => {
    const { db, objects, call } = get()
    const source = `sheet_${randomUUID()}`
    const view = `view_${randomUUID()}`
    await db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [source, objects.a.ids.base])
    await db.query("INSERT INTO meta_views (id, name, sheet_id, type, config) VALUES ($1, $1, $2, 'grid', $3)",
      [view, source, { foreignSheetId: objects[target].ids.sheet }])
    setStrict(strict)
    const copy = () => call('aAdmin', 'POST', `/api/multitable/sheets/${source}/copy`, {
      body: { withData: false, permissionMode: 'inherit' },
    })
    let foreignSheetId = objects[target].ids.sheet
    let reply = await copy()
    if (refused) {
      expect(reply, reply.text).toMatchObject(httpRefusal)
      expect((await db.query('SELECT id FROM meta_sheets WHERE copied_from_sheet_id = $1', [source])).rows).toHaveLength(0)
      // The copy keeps a sheet that is gone as the view named it.
      foreignSheetId = randomUUID()
      await db.query('UPDATE meta_views SET config = $2 WHERE id = $1', [view, { foreignSheetId }])
      reply = await copy()
    }
    expect(reply.status, reply.text).toBe(201)
    const { rows } = await db.query('SELECT config FROM meta_views WHERE sheet_id = $1', [reply.data.data.sheet.id])
    expect(rows).toEqual([{ config: { foreignSheetId } }])
  })

  const conversionCases = ['convert', 'undo'].flatMap(action => [...modes, gone].map(mode => ({ ...mode, action })))
  it.each(conversionCases)('checks retained field properties on $action ($mode)', async ({ action, strict, target, refused }) => {
    const { db, objects, call } = get()
    const sheet = `sheet_${randomUUID()}`
    const field = `fld_${randomUUID()}`
    const property = { foreignBaseId: target ? objects[target].ids.base : randomUUID() }
    await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, objects.a.ids.base])
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Text', 'string', $3, 1)`,
      [field, sheet, property])
    const route = `/api/multitable/fields/${field}/retype-`
    vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    setStrict(action === 'convert' && strict)
    const preview = await call('aAdmin', 'POST', route + 'preview', { body: { targetType: 'select' } })
    expect(preview.status, preview.text).toBe(200)
    let reply = await call('aAdmin', 'POST', route + 'execute', {
      body: { previewToken: preview.data.data.previewToken, confirm: 'convert-field-type' },
    })
    if (action === 'undo') {
      expect(reply.status, reply.text).toBe(200)
      setStrict(strict)
      reply = await call('aAdmin', 'POST', route + 'undo', {
        body: { convertRevisionId: reply.data.data.convertRevisionId, confirm: 'undo-field-type-convert' },
      })
    }
    if (refused) expect(reply, reply.text).toMatchObject(httpRefusal)
    else expect(reply.status, reply.text).toBe(200)
    const stored = await db.query('SELECT type, property FROM meta_fields WHERE id = $1', [field])
    const converted = action === 'convert' ? !refused : refused
    expect(stored.rows[0]).toMatchObject({ type: converted ? 'select' : 'string', property })
    const jobs = await db.query('SELECT undone_at FROM meta_field_retype_conversions WHERE field_id = $1', [field])
    if (action === 'convert' && refused) expect(jobs.rows).toHaveLength(0)
    else expect(jobs.rows[0].undone_at === null).toBe(converted)
  })
}
