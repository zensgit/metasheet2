/**
 * MO-H2 references isolation attack. Pin e96da0df24 (MO-H2 head; contains MO-H12 f1579e25f6).
 * Tests only — no product code is changed on this probe branch.
 *
 * A foreign object and a missing object must answer the same way. A refusal must leave
 * the database unchanged. Each surface also has one successful operation in its own
 * organization. The restore case documents a differential that answers Harold's acceptance
 * question (foreign vs missing): it is kept as a red on purpose, and every assertion in it
 * is soft so the whole case is measured before the report quotes it. The mirror case
 * records whether a cross-base write lands while the app is strict and the database
 * isolation rule is not enforcing; that outcome is logged as MIRROR_READINESS and is not
 * asserted as a product failure.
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

describe.skipIf(!url)('MO-H2 references attack on e96da0df24', () => {
  let fx: MultiOrgFixture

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

  async function seedField(sheet: string, type: string, property: unknown, id = fieldId()): Promise<string> {
    await fx.db.query(
      'INSERT INTO meta_fields (id, sheet_id, type, name, property, "order") VALUES ($1,$2,$3,$1,$4,1)',
      [id, sheet, type, property],
    )
    return id
  }

  function sameRefusal(foreign: Reply, missing: Reply, foreignTokens: string[], missingTokens: string[], label: string): void {
    expect.soft(foreign.status, `${label} foreign`).toBeGreaterThanOrEqual(400)
    expect.soft(missing.status, `${label} missing`).toBeGreaterThanOrEqual(400)
    expect.soft(shape(foreign, foreignTokens), label).toBe(shape(missing, missingTokens))
  }

  it('H2: a link field cannot name another organization', async () => {
    const before = await count('SELECT count(*)::int AS n FROM meta_fields WHERE sheet_id = $1', [a().sheet])
    const foreignId = fieldId()
    const missingId = fieldId()
    const goneSheet = randomUUID()
    const goneBase = randomUUID()
    const foreign = await postField('link', { foreignSheetId: b().sheet, foreignBaseId: b().base }, foreignId)
    const missing = await postField('link', { foreignSheetId: goneSheet, foreignBaseId: goneBase }, missingId)
    sameRefusal(foreign, missing, [b().sheet!, b().base!, foreignId], [goneSheet, goneBase, missingId], 'link')
    expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE id = ANY($1::text[])', [[foreignId, missingId]])).toBe(0)
    expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE sheet_id = $1', [a().sheet])).toBe(before)
    const localId = fieldId()
    const local = await postField('link', { foreignSheetId: a().sheet, foreignBaseId: a().base }, localId)
    expect(local.status, local.text).toBe(201)
    expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE id = $1', [localId])).toBe(1)
  })

  it('H2: a planted link does not read the other organization', async () => {
    const goneSheet = randomUUID()
    const foreignField = await seedField(a().sheet!, 'link', { foreignSheetId: b().sheet, foreignBaseId: b().base })
    const missingField = await seedField(a().sheet!, 'link', { foreignSheetId: goneSheet })
    const options = (id: string) => fx.call('aMember', 'GET', `/api/multitable/fields/${id}/link-options?limit=50`)
    const foreign = await options(foreignField)
    const missing = await options(missingField)
    expect(shape(foreign, [foreignField, b().sheet!, b().base!, b().record!])).toBe(shape(missing, [missingField, goneSheet]))
    expect(foreign.text).not.toContain(b().record!)
    expect(foreign.text).not.toContain(fx.objects.b.marker)
    const goneRecord = randomUUID()
    const goneRecordSheet = randomUUID()
    const record = await fx.call('aMember', 'GET', `/api/multitable/records/${b().record}?sheetId=${b().sheet}`)
    const absent = await fx.call('aMember', 'GET', `/api/multitable/records/${goneRecord}?sheetId=${goneRecordSheet}`)
    expect(record.text).not.toContain(fx.objects.b.marker)
    expect(shape(record, [b().record!, b().sheet!])).toBe(shape(absent, [goneRecord, goneRecordSheet]))
  })

  it('H2: lookup, rollup and formula stay inside the organization', async () => {
    const link = await seedField(a().sheet!, 'link', { foreignSheetId: a().sheet, foreignBaseId: a().base })
    const goneField = fieldId()
    const before = await count('SELECT count(*)::int AS n FROM meta_fields WHERE sheet_id = $1', [a().sheet])
    const lookupForeign = fieldId()
    const lookupMissing = fieldId()
    const lookupF = await postField('lookup', { relatedLinkFieldId: link, lookUpTargetFieldId: b().field }, lookupForeign)
    const lookupM = await postField('lookup', { relatedLinkFieldId: link, lookUpTargetFieldId: goneField }, lookupMissing)
    sameRefusal(lookupF, lookupM, [b().field!, lookupForeign], [goneField, lookupMissing], 'lookup')
    const rollupForeign = fieldId()
    const rollupMissing = fieldId()
    const rollupF = await postField('rollup', { linkedFieldId: link, targetFieldId: b().field, aggregation: 'count' }, rollupForeign)
    const rollupM = await postField('rollup', { linkedFieldId: link, targetFieldId: goneField, aggregation: 'count' }, rollupMissing)
    sameRefusal(rollupF, rollupM, [b().field!, rollupForeign], [goneField, rollupMissing], 'rollup')
    const formulaForeign = fieldId()
    const formulaMissing = fieldId()
    const expression = (target: string) => `=RELCOUNTIF("${link}","${target}","=","x")`
    const formulaF = await postField('formula', { expression: expression(b().field!) }, formulaForeign)
    const formulaM = await postField('formula', { expression: expression(goneField) }, formulaMissing)
    sameRefusal(formulaF, formulaM, [b().field!, formulaForeign], [goneField, formulaMissing], 'formula')
    const refused = [lookupForeign, lookupMissing, rollupForeign, rollupMissing, formulaForeign, formulaMissing]
    expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE id = ANY($1::text[])', [refused])).toBe(0)
    expect(await count('SELECT count(*)::int AS n FROM formula_dependencies WHERE field_id = ANY($1::text[])', [refused])).toBe(0)
    expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE sheet_id = $1', [a().sheet])).toBe(before)
    const own = await postField('formula', { expression: expression(a().field!) })
    expect(own.status, own.text).toBe(201)
  })

  it('H2: charts and dashboards cannot use another organization', async () => {
    const chartBody = (groupByFieldId: string) => ({
      name: `atk-${groupByFieldId.slice(0, 8)}`,
      type: 'bar',
      dataSource: { groupByFieldId, aggregation: { function: 'count' } },
      display: {},
    })
    const chartsBefore = await count('SELECT count(*)::int AS n FROM multitable_charts WHERE sheet_id = $1', [a().sheet])
    const goneField = fieldId()
    const foreignChart = await fx.call('aAdmin', 'POST', `/api/multitable/sheets/${a().sheet}/charts`, { body: chartBody(b().field!) })
    const missingChart = await fx.call('aAdmin', 'POST', `/api/multitable/sheets/${a().sheet}/charts`, { body: chartBody(goneField) })
    sameRefusal(foreignChart, missingChart, [b().field!], [goneField], 'chart')
    expect(await count('SELECT count(*)::int AS n FROM multitable_charts WHERE sheet_id = $1', [a().sheet])).toBe(chartsBefore)
    const ownChart = await fx.call('aAdmin', 'POST', `/api/multitable/sheets/${a().sheet}/charts`, { body: chartBody(a().field!) })
    expect(ownChart.status, ownChart.text).toBeLessThan(300)
    const ownChartId = (ownChart.data?.id ?? ownChart.data?.data?.id) as string
    expect(ownChartId).toEqual(expect.any(String))

    const panelsBefore = (await fx.db.query('SELECT panels::text AS panels FROM multitable_dashboards WHERE id = $1', [a().dashboard])).rows[0]?.panels
    const panel = (chartId: string) => fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${a().sheet}/dashboards/${a().dashboard}`, {
      body: { panels: [{ id: 'atk-panel', chartId }] },
    })
    const goneChart = `chart_${randomUUID()}`
    const foreignPanel = await panel(b().chart!)
    const missingPanel = await panel(goneChart)
    sameRefusal(foreignPanel, missingPanel, [b().chart!], [goneChart], 'dashboard panel')
    expect((await fx.db.query('SELECT panels::text AS panels FROM multitable_dashboards WHERE id = $1', [a().dashboard])).rows[0]?.panels).toBe(panelsBefore)
    const ownPanel = await panel(ownChartId)
    expect(ownPanel.status, ownPanel.text).toBeLessThan(300)

    const goneChartSheet = randomUUID()
    const absentChart = randomUUID()
    const foreignData = await fx.call('aMember', 'GET', `/api/multitable/sheets/${b().sheet}/charts/${b().chart}/data`)
    const missingData = await fx.call('aMember', 'GET', `/api/multitable/sheets/${goneChartSheet}/charts/${absentChart}/data`)
    expect(foreignData.text).not.toContain(fx.objects.b.marker)
    expect(shape(foreignData, [b().sheet!, b().chart!])).toBe(shape(missingData, [goneChartSheet, absentChart]))

    const short = async (org: 'a' | 'b', marker: string) => {
      const base = `b${org}${randomUUID().replace(/-/g, '').slice(0, 8)}`
      const sheet = `s${org}${randomUUID().replace(/-/g, '').slice(0, 8)}`
      const field = `f${org}${randomUUID().replace(/-/g, '').slice(0, 8)}`
      const record = `r${org}${randomUUID().replace(/-/g, '').slice(0, 8)}`
      await fx.db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1,$1,$2,$3)', [base, fx.orgs[org], fx.users.aAdmin])
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1,$1,$2)', [sheet, base])
      await fx.db.query(
        `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$1,'string','{}',1)`,
        [field, sheet],
      )
      await fx.db.query(
        'INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)',
        [record, sheet, { [field]: marker }],
      )
      return { sheet, field, marker }
    }
    const own = await short('a', `own-${fx.objects.a.marker}`)
    const other = await short('b', `other-${fx.objects.b.marker}`)
    const query = (sheetId: string, groupByFieldId: string) => fx.call('aMember', 'POST', '/api/multitable/dashboard/query', {
      body: { sheetId, widgets: [{ title: 'Count', chartType: 'bar', groupByFieldId, metric: 'count' }] },
    })
    const foreignQuery = await query(other.sheet, other.field)
    const missingSheet = `sm${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const missingQueryField = `fm${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const missingQuery = await query(missingSheet, missingQueryField)
    expect(foreignQuery.text).not.toContain(other.marker)
    expect(shape(foreignQuery, [other.sheet, other.field, other.marker])).toBe(shape(missingQuery, [missingSheet, missingQueryField]))
    const ownQuery = await query(own.sheet, own.field)
    expect(ownQuery.status, ownQuery.text).toBeLessThan(300)
    expect(ownQuery.text).toContain(own.marker)
  })

  it('H2: history and recycle restore do not cross organizations', async () => {
    const foreignHistory = await fx.call('aMember', 'GET', `/api/multitable/sheets/${b().sheet}/records/${b().record}/history`)
    const missingRecord = randomUUID()
    const missingSheet = randomUUID()
    const missingHistory = await fx.call('aMember', 'GET', `/api/multitable/sheets/${missingSheet}/records/${missingRecord}/history`)
    expect(foreignHistory.text).not.toContain(fx.objects.b.marker)
    expect(shape(foreignHistory, [b().sheet!, b().record!])).toBe(shape(missingHistory, [missingSheet, missingRecord]))
    const foreignEvents = await fx.call('aMember', 'GET', `/api/multitable/bases/${b().base}/history/events`)
    const missingBase = randomUUID()
    const missingEvents = await fx.call('aMember', 'GET', `/api/multitable/bases/${missingBase}/history/events`)
    expect(foreignEvents.text).not.toContain(fx.objects.b.marker)
    expect(shape(foreignEvents, [b().base!])).toBe(shape(missingEvents, [missingBase]))

    const link = await seedField(a().sheet!, 'link', { foreignSheetId: a().sheet, foreignBaseId: a().base })
    const trash = async (recordId: string, target: string) => {
      await fx.db.query(
        'INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1,$2,$3,1)',
        [recordId, a().sheet, { [link]: [target] }],
      )
    }
    const foreignTrash = randomUUID()
    const missingTrash = randomUUID()
    const goneRecord = randomUUID()
    await trash(foreignTrash, b().record!)
    await trash(missingTrash, goneRecord)
    const linksBefore = await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [link])
    const restore = (id: string) => fx.call('aAdmin', 'POST', `/api/multitable/records/${id}/restore`)
    const foreignRestore = await restore(foreignTrash)
    const missingRestore = await restore(missingTrash)
    // The fence on the foreign target is expected to hold; the differential against the
    // missing target is the red this case documents (kept soft so everything is measured).
    expect.soft(foreignRestore.status, 'restore link foreign').toBeGreaterThanOrEqual(400)
    expect.soft(missingRestore.status, 'restore link missing').toBeGreaterThanOrEqual(400)
    expect.soft(shape(foreignRestore, [foreignTrash, b().record!]), 'restore link').toBe(shape(missingRestore, [missingTrash, goneRecord]))
    expect.soft(await count('SELECT count(*)::int AS n FROM meta_records_trash WHERE record_id = ANY($1::text[])', [[foreignTrash, missingTrash]])).toBe(2)
    expect.soft(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [link])).toBe(linksBefore)
    const ownTrash = randomUUID()
    await trash(ownTrash, a().record!)
    const ownRestore = await restore(ownTrash)
    expect(ownRestore.status, ownRestore.text).toBeLessThan(300)
    expect(await count('SELECT count(*)::int AS n FROM meta_records WHERE id = $1', [ownTrash])).toBe(1)
  })

  it('H2: copying a sheet does not keep another organization link', async () => {
    const source = randomUUID()
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1,$1,$2)', [source, a().base])
    const link = fieldId()
    const point = async (sheet: string, base: string) => {
      await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [link])
      await fx.db.query(
        'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$1,\'link\',$3,1)',
        [link, source, { foreignSheetId: sheet, foreignBaseId: base }],
      )
    }
    const copy = () => fx.call('aAdmin', 'POST', `/api/multitable/sheets/${source}/copy`, {
      body: { withData: false, permissionMode: 'inherit' },
    })
    const copies = () => count('SELECT count(*)::int AS n FROM meta_sheets WHERE copied_from_sheet_id = $1', [source])
    await point(b().sheet!, b().base!)
    const foreign = await copy()
    const goneSheet = randomUUID()
    const goneBase = randomUUID()
    await point(goneSheet, goneBase)
    const missing = await copy()
    sameRefusal(foreign, missing, [b().sheet!, b().base!], [goneSheet, goneBase], 'copy')
    expect(await copies()).toBe(0)
    await point(a().sheet!, a().base!)
    const own = await copy()
    expect(own.status, own.text).toBeLessThan(300)
    expect(await copies()).toBe(1)
  })

  it('H2: an XLSX import does not write a link into another organization', async () => {
    const { buildXlsxBuffer } = await import('../../src/multitable/xlsx-service')
    const xlsx = await import('xlsx')
    const link = fieldId()
    const point = async (sheet: string, base: string) => {
      await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [link])
      await fx.db.query('DELETE FROM meta_links WHERE field_id = $1', [link])
      await seedField(a().sheet!, 'link', { foreignSheetId: sheet, foreignBaseId: base }, link)
    }
    const upload = async (recordId: string) => {
      const file = buildXlsxBuffer(xlsx as never, {
        sheetName: 'Rows', headers: ['Name', link], rows: [['imported', recordId]],
      })
      const form = new FormData()
      form.append('mapping', JSON.stringify({ 0: a().field, 1: link }))
      form.append('file', new Blob([new Uint8Array(file)]), 'rows.xlsx')
      return fx.call('aAdmin', 'POST', `/api/multitable/sheets/${a().sheet}/import-xlsx`, { body: form })
    }
    const recordsBefore = await count('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [a().sheet])
    await point(b().sheet!, b().base!)
    const foreign = await upload(b().record!)
    await point(randomUUID(), randomUUID())
    const goneRecord = randomUUID()
    const missing = await upload(goneRecord)
    sameRefusal(foreign, missing, [b().record!, b().sheet!], [goneRecord], 'xlsx')
    expect(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [link])).toBe(0)
    expect(await count('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [a().sheet])).toBe(recordsBefore)
    await point(a().sheet!, a().base!)
    const own = await upload(a().record!)
    expect(own.status, own.text).toBeLessThan(300)
    expect(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1 AND foreign_record_id = $2', [link, a().record])).toBe(1)
  })

  it('H2: a plugin cannot create a field or a record that names another organization', async () => {
    const { ensureObject, getObjectFieldId, getObjectSheetId } = await import('../../src/multitable/provisioning')
    const client = await fx.db.connect()
    const transaction = async <T>(write: (query: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> => {
      try {
        await client.query('BEGIN')
        const result = await write((sql, params) => client.query(sql, params))
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
    try {
      const install = (projectId: string, sheet: string) => transaction(query => ensureObject({
        query, projectId, baseId: a().base, descriptor: {
          id: 'tasks', name: 'Tasks', fields: [{ id: 'link', name: 'Link', type: 'link', property: { foreignDatasheetId: sheet } }],
        },
      }))
      const foreignProject = `${fx.orgs.a}:${randomUUID()}`
      const missingProject = `${fx.orgs.a}:${randomUUID()}`
      const goneSheet = randomUUID()
      await expect(install(foreignProject, b().sheet!)).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      await expect(install(missingProject, goneSheet)).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      for (const projectId of [foreignProject, missingProject]) {
        const sheetId = getObjectSheetId(projectId, 'tasks')
        expect(await count('SELECT count(*)::int AS n FROM meta_sheets WHERE id = $1', [sheetId])).toBe(0)
        expect(await count('SELECT count(*)::int AS n FROM meta_fields WHERE id = $1', [getObjectFieldId(projectId, 'tasks', 'link')])).toBe(0)
      }
      const ownProject = `${fx.orgs.a}:${randomUUID()}`
      await install(ownProject, a().sheet!)
      expect(await count('SELECT count(*)::int AS n FROM meta_sheets WHERE id = $1', [getObjectSheetId(ownProject, 'tasks')])).toBe(1)

      const { createRecord } = await import('../../src/multitable/records')
      const link = await seedField(a().sheet!, 'link', { foreignSheetId: a().sheet, foreignBaseId: a().base })
      const write = (recordId: string) => transaction(query => createRecord({
        query: query as never, sheetId: a().sheet!, data: { [link]: [recordId] },
      }))
      const before = await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [link])
      await expect(write(b().record!)).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      await expect(write(randomUUID())).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      expect(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [link])).toBe(before)
      await write(a().record!)
      expect(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1 AND foreign_record_id = $2', [link, a().record])).toBe(1)
    } finally {
      client.release()
    }
  })

  it('H2: automation does not write another organization sheet', async () => {
    const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const pool = poolManager.get()
    const executor = new AutomationExecutor({
      eventBus: new EventBus(),
      queryFn: pool.query.bind(pool),
      transaction: handler => pool.transaction(handler),
    })
    const target = async (org: 'a' | 'b') => {
      const base = randomUUID()
      const sheet = randomUUID()
      const record = randomUUID()
      await fx.db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1,$1,$2,$3)', [base, fx.orgs[org], fx.users.aAdmin])
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1,$1,$2)', [sheet, base])
      await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)', [record, sheet, {}])
      return { base, sheet, record }
    }
    const other = await target('b')
    const rows = async (sheet: string) => (await fx.db.query(
      'SELECT id, version, data FROM meta_records WHERE sheet_id = $1 ORDER BY id', [sheet],
    )).rows
    const before = await rows(other.sheet)
    const run = async (sheetId: string, baseId: string) => {
      const execution = await executor.execute({
        id: randomUUID(), name: 'atk', enabled: true, sheetId: a().sheet!, createdBy: fx.users.aAdmin,
        createdAt: new Date().toISOString(),
        trigger: { type: 'record.created', config: {} },
        actions: [{ type: 'create_record', config: { sheetId, targetBaseId: baseId } }],
      } as never, { sheetId: a().sheet!, recordId: a().record!, actorId: fx.users.aAdmin, data: {} })
      return execution.steps[0]
    }
    const goneSheet = randomUUID()
    const foreignStep = await run(other.sheet, other.base)
    const missingStep = await run(goneSheet, randomUUID())
    const normalize = (step: { status?: string; error?: string } | undefined, sheetId: string) =>
      `${step?.status} ${String(step?.error ?? '').replaceAll(sheetId, '<id>')}`
    expect(normalize(foreignStep, other.sheet)).toBe(normalize(missingStep, goneSheet))
    expect(foreignStep?.status).toBe('failed')
    expect(await rows(other.sheet)).toEqual(before)

    const rules = (sheet: string) => count(
      'SELECT count(*)::int AS n FROM automation_rules WHERE strpos(action_config::text, $1) > 0', [sheet],
    )
    // Rule CRUD at this pinned head is the registered automation-CRUD gap: creation may accept a
    // cross-org target, so the oracle here is that a foreign target and a missing target stay
    // indistinguishable (same status, same persisted row count); what lands is logged as fact.
    // The runtime wall above stays the isolation guarantee for what a rule can actually do.
    const createRule = (sheetId: string) => {
      const name = `atk-${randomUUID()}`
      return fx.call('aAdmin', 'POST', `/api/multitable/sheets/${a().sheet}/automations`, {
        body: {
          name, triggerType: 'record.created', triggerConfig: {},
          actionType: 'create_record', actionConfig: { sheetId }, enabled: false,
        },
      })
    }
    const foreignRule = await createRule(b().sheet!)
    const missingRuleSheet = randomUUID()
    const missingRule = await createRule(missingRuleSheet)
    expect.soft([foreignRule.status, foreignRule.code], 'automation rule status').toEqual([missingRule.status, missingRule.code])
    const foreignRuleRows = await rules(b().sheet!)
    const missingRuleRows = await rules(missingRuleSheet)
    expect.soft(foreignRuleRows, 'automation rule rows').toBe(missingRuleRows)
    console.info(`H2_AUTOMATION_RULE_CRUD ${JSON.stringify({
      foreignStatus: foreignRule.status, foreignCode: foreignRule.code ?? null,
      missingStatus: missingRule.status, missingCode: missingRule.code ?? null,
      foreignRuleRows, missingRuleRows,
    })}`)
    const own = await target('a')
    const ownStep = await run(own.sheet, own.base)
    expect(ownStep?.status, ownStep?.error).toBe('success')
  })

  it('H2: approval publish and submit do not use another organization record', async () => {
    const templateBody = (sheetId: string) => ({
      key: `atk-h2-${randomUUID()}`,
      name: 'atk-h2',
      formSchema: {
        fields: [{ id: 'linked', type: 'record-link', label: 'Link', required: true, props: { baseId: a().base, sheetId } }],
      },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [fx.users.aMember] } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
      },
    })
    const publishedVersions = () => count(
      "SELECT count(*)::int AS n FROM approval_template_versions WHERE status = 'published'",
    )
    const beforePublished = await publishedVersions()
    const goneSheet = randomUUID()
    const foreignDraft = templateBody(b().sheet!)
    const missingDraft = templateBody(goneSheet)
    const foreignCreated = await fx.call('aMember', 'POST', '/api/approval-templates', { body: foreignDraft })
    const missingCreated = await fx.call('aMember', 'POST', '/api/approval-templates', { body: missingDraft })
    const publish = async (created: Reply, sheetId: string) => {
      if (created.status >= 300) return created
      const id = created.data?.id as string
      return fx.call('aMember', 'POST', `/api/approval-templates/${id}/publish`, { body: { policy: { allowRevoke: true } } })
    }
    const foreignPublish = await publish(foreignCreated, b().sheet!)
    const missingPublish = await publish(missingCreated, goneSheet)
    const foreignTokens = [foreignDraft.key, b().sheet!, b().base!, foreignCreated.data?.id].filter(Boolean) as string[]
    const missingTokens = [missingDraft.key, goneSheet, missingCreated.data?.id].filter(Boolean) as string[]
    sameRefusal(foreignPublish, missingPublish, foreignTokens, missingTokens, 'approval publish')
    // A draft may keep what publish refuses (creation is ungated by design): only the published
    // state is the gate. Nothing published may carry the other organization, and neither template
    // may become active.
    expect.soft(await publishedVersions()).toBe(beforePublished)
    for (const id of [foreignCreated.data?.id, missingCreated.data?.id]) {
      if (typeof id === 'string') {
        expect.soft((await fx.db.query('SELECT active_version_id FROM approval_templates WHERE id = $1', [id])).rows)
          .toEqual([{ active_version_id: null }])
      }
    }
    expect.soft(await count(
      'SELECT count(*)::int AS n FROM approval_published_definitions WHERE strpos(runtime_graph::text, $1) > 0',
      [b().sheet],
    )).toBe(0)

    const ownDraft = templateBody(a().sheet!)
    const ownCreated = await fx.call('aMember', 'POST', '/api/approval-templates', { body: ownDraft })
    expect(ownCreated.status, ownCreated.text).toBeLessThan(300)
    const ownPublished = await publish(ownCreated, a().sheet!)
    expect(ownPublished.status, ownPublished.text).toBeLessThan(300)
    const templateId = ownCreated.data.id as string
    const instances = () => count('SELECT count(*)::int AS n FROM approval_instances WHERE template_id = $1', [templateId])
    const beforeInstances = await instances()
    const submit = (recordId: string) => fx.call('aMember', 'POST', '/api/approvals', {
      body: { templateId, formData: { linked: { recordId } } },
    })
    const goneRecord = randomUUID()
    const foreignSubmit = await submit(b().record!)
    const missingSubmit = await submit(goneRecord)
    sameRefusal(foreignSubmit, missingSubmit, [b().record!], [goneRecord], 'approval submit')
    expect(await instances()).toBe(beforeInstances)
    const ownSubmit = await submit(a().record!)
    expect(ownSubmit.status, ownSubmit.text).toBeLessThan(300)
    expect(await instances()).toBe(beforeInstances + 1)
  })

  it('H2: classroom projection refuses another organization inbound reference', async () => {
    const {
      deriveElearningProjectionBaseId, deriveElearningProjectionSheetId,
    } = await import('../../src/multitable/elearning-projection-constants')
    const { projectElearningStatsToMultitable } = await import('../../src/services/elearning-stats-multitable-projection')
    const orgId = fx.orgs.a
    const integration = a().integration!
    const departmentId = randomUUID()
    await fx.db.query(
      `INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name, is_active)
       VALUES ($1, $2, 'dingtalk', $3, $4, true)`,
      [departmentId, integration, `ext-${departmentId}`, `dept-${fx.objects.a.marker}`],
    )
    const digest = 'ab'.repeat(32)
    await fx.db.query(
      `INSERT INTO elearning_stats_daily (
         org_id, directory_integration_id, directory_provider, department_id, dataset, stats_date,
         period_start, period_end, source_version, payload_digest, suppressed, min_group_size
       ) VALUES (
         $1, $2, 'dingtalk', $3, 'department_overview', '2026-08-30',
         '2026-08-30T00:00:00.000Z', '2026-08-31T00:00:00.000Z', 'atk-source', $4, true, 5
       )`,
      [orgId, integration, departmentId, digest],
    )
    const db = {
      async query(text: string, params?: unknown[]) {
        const result = await fx.db.query(text, params)
        return { rowCount: result.rowCount, rows: result.rows as Array<Record<string, unknown>> }
      },
      async transaction<T>(run: (tx: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> }) => Promise<T>) {
        const client = await fx.db.connect()
        try {
          await client.query('BEGIN')
          const result = await run({
            async query(text: string, params?: unknown[]) {
              const queryResult = await client.query(text, params)
              return { rowCount: queryResult.rowCount, rows: queryResult.rows as Array<Record<string, unknown>> }
            },
          })
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      },
    }
    const env = { ...process.env, ELEARNING_ENABLED: 'true', ELEARNING_ANALYTICS_ENABLED: 'true' }
    const input = { orgId, departmentId, statsDate: '2026-08-30' }
    const baseId = deriveElearningProjectionBaseId(orgId)
    const sheetId = deriveElearningProjectionSheetId(orgId)
    const project = () => projectElearningStatsToMultitable(db, input, env)
    const projectionRows = async () => count(
      `SELECT (
         (SELECT count(*) FROM meta_bases WHERE id = $1)
         + (SELECT count(*) FROM meta_sheets WHERE id = $2)
         + (SELECT count(*) FROM elearning_stats_multitable_sheets WHERE org_id = $3)
       )::int AS n`,
      [baseId, sheetId, orgId],
    )
    const clearProjection = async () => {
      await fx.db.query('DELETE FROM meta_records WHERE sheet_id = $1', [sheetId])
      await fx.db.query('DELETE FROM meta_fields WHERE sheet_id = $1', [sheetId])
      await fx.db.query('DELETE FROM elearning_stats_multitable_sheets WHERE org_id = $1', [orgId])
      await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheetId])
      await fx.db.query('DELETE FROM meta_bases WHERE id = $1', [baseId])
    }
    const first = await project()
    expect(first).toMatchObject({ outcome: 'projected', sheetId, baseId })
    await clearProjection()
    expect(await projectionRows()).toBe(0)

    const plant = async (sheet: string) => seedField(sheet, 'link', { foreignSheetId: sheetId })
    const wall = (error: unknown) => {
      const err = error as { name?: string; code?: string; statusCode?: number; message?: string }
      return { name: err.name, code: err.code, statusCode: err.statusCode, message: err.message }
    }
    const foreignInbound = await plant(b().sheet!)
    let foreignError: unknown
    try { await project() } catch (error) { foreignError = error }
    expect(wall(foreignError)).toEqual({
      name: 'CrossOrgReferenceError', code: 'CROSS_ORG_REFERENCE', statusCode: 422,
      message: 'The referenced object is not available in this organization',
    })
    expect(await projectionRows()).toBe(0)
    await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [foreignInbound])

    const nullBase = randomUUID()
    const nullSheet = randomUUID()
    await fx.db.query('INSERT INTO meta_bases (id, name, owner_id) VALUES ($1,$1,$2)', [nullBase, fx.users.aAdmin])
    await fx.db.query('UPDATE meta_bases SET org_id = NULL WHERE id = $1', [nullBase])
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1,$1,$2)', [nullSheet, nullBase])
    expect((await fx.db.query('SELECT org_id FROM meta_bases WHERE id = $1', [nullBase])).rows[0].org_id).toBeNull()
    const nullInbound = await plant(nullSheet)
    let nullError: unknown
    try { await project() } catch (error) { nullError = error }
    expect(wall(nullError)).toEqual(wall(foreignError))
    expect(await projectionRows()).toBe(0)
    await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [nullInbound])

    await plant(a().sheet!)
    const sameOrg = await project()
    expect(sameOrg).toMatchObject({ outcome: 'projected', sheetId })
    expect(await count('SELECT count(*)::int AS n FROM meta_sheets WHERE id = $1', [sheetId])).toBe(1)
  })

  it('H2: mirror write with strict app and non-enforcing database', async () => {
    const modeRow = (await fx.db.query(
      `SELECT mode FROM org_isolation_rules WHERE rule = 'isolation'`,
    )).rows[0]
    const isolation = String(modeRow?.mode ?? '')
    if (isolation === 'enforcing') {
      console.info(`MIRROR_READINESS ${JSON.stringify({ premise: 'unmet', mode: isolation })}`)
      return
    }
    expect(isolation).not.toBe('enforcing')
    const source = a()
    const makeTarget = async (org: 'a' | 'b') => {
      const base = randomUUID()
      const sheet = randomUUID()
      const record = randomUUID()
      await fx.db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1,$1,$2,$3)', [base, fx.orgs[org], fx.users.aAdmin])
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1,$1,$2)', [sheet, base])
      await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)', [record, sheet, {}])
      return { base, sheet, record }
    }
    const other = await makeTarget('b')
    const forward = randomUUID()
    const mirror = randomUUID()
    await fx.db.query(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1,$2,'forward','link',$3,1), ($4,$5,'mirror','link',$6,11)`,
      [
        forward, other.sheet, { foreignSheetId: source.sheet, foreignBaseId: source.base, twoWay: true, mirrorFieldId: mirror },
        mirror, source.sheet, { foreignSheetId: other.sheet, foreignBaseId: other.base, twoWay: true, mirrorFieldId: forward, mirrorOf: forward },
      ],
    )
    const previous = process.env.MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE
    process.env.MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE = 'true'
    try {
      const send = (mirrorFieldId: string, target: { base: string; record: string }, foreignRecordId: string) =>
        fx.call('aAdmin', 'POST', '/api/multitable/crossbase/mirror-link', {
          body: {
            sheetId: source.sheet, fieldId: mirrorFieldId, recordId: source.record, targetBaseId: target.base,
            foreignRecordId, action: 'add',
          },
        })
      const gone = randomUUID()
      const foreign = await send(mirror, other, other.record)
      const missing = await send(mirror, other, gone)
      expect([foreign.status, foreign.text]).toEqual([missing.status, missing.text])
      const edges = await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [forward])
      console.info(`MIRROR_READINESS ${JSON.stringify({
        premise: 'app-strict-db-not-enforcing', mode: isolation, status: foreign.status, code: foreign.code, edges,
      })}`)
      const home = await makeTarget('a')
      const homeForward = randomUUID()
      const homeMirror = randomUUID()
      await fx.db.query(
        `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
         VALUES ($1,$2,'forward','link',$3,1), ($4,$5,'mirror','link',$6,12)`,
        [
          homeForward, home.sheet, { foreignSheetId: source.sheet, foreignBaseId: source.base, twoWay: true, mirrorFieldId: homeMirror },
          homeMirror, source.sheet, { foreignSheetId: home.sheet, foreignBaseId: home.base, twoWay: true, mirrorFieldId: homeForward, mirrorOf: homeForward },
        ],
      )
      const own = await send(homeMirror, home, home.record)
      expect(own.status, own.text).toBeLessThan(300)
      expect(await count('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [homeForward])).toBeGreaterThan(0)
    } finally {
      if (previous === undefined) delete process.env.MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE
      else process.env.MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE = previous
    }
  })

  it('does not call DingTalk or WeChat', () => {
    expect(outbound.hosts).toEqual([])
  })
})
