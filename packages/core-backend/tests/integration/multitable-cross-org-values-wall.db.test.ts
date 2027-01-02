import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObjectOrgQuery } from '../../src/org/object-org'
import type { XlsxModule } from '../../src/multitable/xlsx-service'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.runIf(baseUrl)('multitable stored references', () => {
  let fx: MultiOrgFixture
  let owner: Readonly<Record<string, string>>
  let target: Readonly<Record<string, string>>

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    owner = fx.objects.a.ids
  }, 600_000)

  afterEach(() => {
    vi.unstubAllEnvs()
    mode.strict = true
  })
  afterAll(async () => { await fx?.close() }, 120_000)

  async function inTransaction<T>(run: (query: ObjectOrgQuery) => Promise<T>): Promise<T> {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    return poolManager.get().transaction(({ query }) => run(query))
  }

  async function addLinkField(alias = 'foreignSheetId', linked = target): Promise<string> {
    const fieldId = randomUUID()
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property)
      VALUES ($1, $2, $1, 'link', $3)`, [fieldId, owner.sheet, { [alias]: linked.sheet, foreignBaseId: linked.base }])
    return fieldId
  }

  async function addRecord(data: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID()
    await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)', [id, owner.sheet, data])
    return id
  }

  /** Brings back a deleted field that links to a sheet of this organization, with what was captured of the owner's record. */
  async function undeleteLinkField(captured: { cell?: string[]; edges?: string[] }) {
    vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
    const fieldId = randomUUID()
    const local = fx.objects.mover.ids
    const before = { name: fieldId, type: 'link', property: { foreignSheetId: local.sheet, foreignBaseId: local.base }, order: 40 }
    const { rows } = await fx.db.query(`INSERT INTO meta_config_revisions
      (sheet_id, entity_type, entity_id, action, before, changed_keys, batch_id, actor_id)
      VALUES ($1, 'field', $2, 'delete', $3, ARRAY['name','type','property','order'], gen_random_uuid(), $4) RETURNING id`,
    [owner.sheet, fieldId, before, fx.users.aAdmin])
    const revisionId = rows[0].id
    if (captured.cell) {
      await fx.db.query(`INSERT INTO meta_field_value_tombstones (sheet_id, field_id, record_id, value, reason, config_revision_id)
        VALUES ($1, $2, $3, $4, 'field_delete', $5)`, [owner.sheet, fieldId, owner.record, JSON.stringify(captured.cell), revisionId])
    }
    for (const linkedId of captured.edges ?? []) {
      await fx.db.query(`INSERT INTO meta_link_tombstones (sheet_id, field_id, record_id, foreign_record_id, reason, source_revision_id)
        VALUES ($1, $2, $3, $4, 'field_delete', $5)`, [owner.sheet, fieldId, owner.record, linkedId, revisionId])
    }
    const path = `/api/multitable/sheets/${owner.sheet}/config-restore`
    const preview = await fx.call('aAdmin', 'POST', `${path}-preview`, { body: { revisionId } })
    expect(preview.status, preview.text).toBe(200)
    const reply = await fx.call('aAdmin', 'POST', `${path}-execute`, {
      body: { revisionId, previewToken: preview.data.data.previewToken, confirm: 'undelete' },
    })
    return { fieldId, reply }
  }

  /** A record that was in the sheet and is in the bin. */
  async function addDeletedRecord(sheetId: string | undefined): Promise<string> {
    const id = randomUUID()
    await fx.db.query("INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1, $2, '{}', 1)", [id, sheetId])
    return id
  }

  async function importRows(linkFieldId: string, rows: string[][]) {
    const { buildXlsxBuffer } = await import('../../src/multitable/xlsx-service')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const xlsx = await import('xlsx') as unknown as XlsxModule
    const file = buildXlsxBuffer(xlsx, { sheetName: 'Rows', headers: ['Name', linkFieldId], rows })
    const app = express()
    app.use((req, _res, next) => {
      Object.assign(req, {
        user: { id: fx.users.aAdmin, roles: ['admin'], perms: ['multitable:read', 'multitable:write'] }, authenticatedTenantId: fx.orgs.a,
      })
      next()
    })
    app.use(univerMetaRouter())
    return request(app).post(`/sheets/${owner.sheet}/import-xlsx`)
      .field('mapping', JSON.stringify({ 0: owner.field, 1: linkFieldId })).attach('file', file, 'rows.xlsx')
  }

  async function checkStored(fieldId: string, count: number, edges = count) {
    const cells = await fx.db.query(`SELECT data -> $2::text AS value FROM meta_records
      WHERE sheet_id = $1 AND data ? $2 AND data -> $2::text <> '[]'::jsonb`,
      [owner.sheet, fieldId])
    expect(cells.rows).toEqual(Array(count).fill({ value: [target.record] }))
    const links = await fx.db.query('SELECT foreign_record_id FROM meta_links WHERE field_id = $1', [fieldId])
    expect(links.rows).toEqual(Array(edges).fill({ foreign_record_id: target.record }))
  }

  async function checkResponse(
    send: (id: string) => PromiseLike<{ status: number; text: string }>, id: string, status: number,
  ) {
    const reply = await send(id)
    expect(reply.status, reply.text).toBe(status)
    if (status < 400) return
    if (status === 400) expect(reply.text).toContain('Linked record')
    if (status === 422) expect(JSON.parse(reply.text).error.code).toBe('CROSS_ORG_REFERENCE')
    const unknown = randomUUID()
    const absent = await send(unknown)
    expect([absent.status, absent.text]).toEqual([status, reply.text.replaceAll(id, unknown)])
  }

  it.each(['aMember', 'aAdmin'] as const)('filters stored links in revisions and trash for %s without replacing historical data', async actor => {
    const foreign = fx.objects.b.ids
    const local = await addLinkField('foreignDatasheetId', owner)
    const outside = await addLinkField('datasheetId', foreign)
    const malformed = await addLinkField('unknown', owner)
    const gone = randomUUID()
    const historical = await addRecord()
    const current = await addRecord({ [local]: [owner.record] })
    const trash = randomUUID()
    const path = `/api/multitable/sheets/${owner.sheet}`
    // Include a hidden cross-organization id in a field declared LOCAL too. There are no current edges
    // to the historical record, so substituting live links for the before/after values would lose it.
    const patch = { [local]: [foreign.record, historical, gone, owner.record], [outside]: [foreign.record], [malformed]: [foreign.record] }
    const snapshot = { [local]: [owner.record, foreign.record, historical], [outside]: [historical], [owner.field!]: 'stored text' }
    const safePatch = { [local]: [historical, owner.record], [outside]: [], [malformed]: [] }
    const safeSnapshot = { [local]: [owner.record, historical], [outside]: [], [owner.field!]: 'stored text' }
    await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot)
      VALUES ($1, $2, 1, 'update', 'rest', $3, $4, $5)`, [owner.sheet, current, Object.keys(patch), patch, snapshot])
    await fx.db.query(`INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version, created_by, deleted_by)
      VALUES ($1, $2, $3, 1, $4, $4)`, [trash, owner.sheet, patch, fx.users[actor]])
    const read = async () => {
      const history = await fx.call(actor, 'GET', `${path}/records/${current}/history`)
      const bin = await fx.call(actor, 'GET', path + '/trash')
      expect(history.status, history.text).toBe(200)
      expect(bin.status, bin.text).toBe(200)
      const item = history.data.data.items[0]
      return {
        patch: item.patch, snapshot: item.snapshot,
        trash: bin.data.data.records.find((record: { recordId: string }) => record.recordId === trash).data,
      }
    }
    try {
      expect.soft(await read()).toEqual({ patch: safePatch, snapshot: safeSnapshot, trash: safePatch })
      mode.strict = false
      expect(await read()).toEqual({ patch, snapshot, trash: patch })
    } finally {
      await fx.db.query('DELETE FROM meta_records_trash WHERE record_id = $1', [trash])
      await fx.db.query('DELETE FROM meta_record_revisions WHERE record_id = $1', [current])
      await fx.db.query('DELETE FROM meta_records WHERE id = ANY($1)', [[current, historical]])
      await fx.db.query('DELETE FROM meta_fields WHERE id = ANY($1)', [[local, outside, malformed]])
    }
  })

  it('does not reveal other organizations through history search, batch detail or point-in-time reads', async () => {
    const field = await addLinkField('foreignSheetId', owner)
    const foreign = fx.objects.b.ids.record!
    const own = await addRecord()
    const record = await addRecord()
    const batch = randomUUID()
    const before = { [field]: [foreign, own] }
    const after = { [field]: [own, foreign] }
    await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot, batch_id)
      VALUES ($1, $2, 1, 'create', 'rest', $3, $4, $4, $6),
             ($1, $2, 2, 'update', 'rest', $3, $5, $5, $7)`, [owner.sheet, record, [field], before, after, randomUUID(), batch])
    const events = `/api/multitable/bases/${owner.base}/history/events`
    const get = async (path: string) => {
      const reply = await fx.call('aAdmin', 'GET', path)
      expect(reply.status, reply.text).toBe(200)
      return reply.data.data
    }
    const contains = async (q: string) => (await get(`${events}?fieldId=${field}&q=${q}`))
      .batches.some((entry: { batchId: string }) => entry.batchId === batch)
    const read = async (reveal = false) => {
      const audit = reveal ? 'reveal=1&reason=check' : ''
      const detail = await get(`${events}/${batch}?${audit}`)
      const revision = await get(`/api/multitable/sheets/${owner.sheet}/records/${record}/history?${audit}`)
      const view = await get(`/api/multitable/sheets/${owner.sheet}/point-in-time?asOf=${new Date(Date.now() + 10000).toISOString()}`)
      const sheet = `/api/multitable/sheets/${owner.sheet}`
      const one = await fx.call('aAdmin', 'POST', `${sheet}/records/${record}/restore-preview`, { body: { targetVersion: 1 } })
      const many = await fx.call('aAdmin', 'POST', sheet + '/restore-batch-preview', { body: { targetVersion: 1, recordIds: [record] } })
      expect([one.status, many.status], one.text + many.text).toEqual([200, 200])
      return {
        before: detail.changes[0].before,
        after: detail.changes[0].after,
        latest: revision.items[0].snapshot,
        data: view.records.find((row: { recordId: string }) => row.recordId === record).data,
        matches: [await contains(own), await contains(foreign)],
        restores: [one.data.data.changes, many.data.data.records[0].changes],
      }
    }
    try {
      const safe = { [field]: [own] }
      const restores = (value: string[]) => Array(2).fill([{ fieldId: field, op: 'set', value }])
      const redacted = { before: safe, after: safe, latest: safe, data: safe, matches: [true, false], restores: restores([own]) }
      expect.soft(await read()).toEqual(redacted)
      // A valid field audit grant lifts only the field permission. It can never grant another organization.
      const code = 'multitable:history-field-audit:grant'
      await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
      await fx.db.query("INSERT INTO role_permissions (role_id, permission_code) VALUES ('s2a_member', $1) ON CONFLICT DO NOTHING", [code])
      const authorization = 'Bearer ' + await fx.freshSession('aMember')
      const history = `/api/multitable/bases/${owner.base}/history-audit`
      const grant = await fx.call('aMember', 'POST', history + '-grants', {
        body: { subjectType: 'user', subjectId: fx.users.aAdmin }, headers: { authorization },
      })
      expect(grant.status, grant.text).toBe(201)
      try {
        expect(await read(true)).toEqual(redacted)
        const reveals = await fx.call('aMember', 'GET', history + '-log?kind=reveal', { headers: { authorization } })
        expect(reveals.data.data.entries).toHaveLength(2)
      } finally {
        await fx.call('aMember', 'DELETE', history + '-grants/' + grant.data.data.id, { headers: { authorization } })
        await fx.db.query("DELETE FROM role_permissions WHERE role_id = 's2a_member' AND permission_code = $1", [code])
      }
      mode.strict = false
      expect(await read()).toEqual({ before, after, latest: after, data: after, matches: [true, true], restores: restores(before[field]!) })
    } finally {
      await fx.db.query('DELETE FROM meta_record_revisions WHERE record_id = $1', [record])
      await fx.db.query('DELETE FROM meta_records WHERE id = ANY($1)', [[record, own]])
      await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [field])
    }
  })

  it.each(['outside', 'inside'] as const)('shows what a field had computed only if it always stayed in the organization: %s', async where => {
    const linked = where === 'outside' ? fx.objects.b.ids : owner
    const id = (name: string) => `fld_${name}_${randomUUID()}`
    const [link, lookup, changed, retyped, plain] = ['link', 'lookup', 'changed', 'retyped', 'plain'].map(id) as [string, string, string, string, string]
    const record = await addRecord()
    const trash = randomUUID()
    const data = { [changed]: 'computed', [retyped]: 'computed', [plain]: 'own' }
    const sheet = `/api/multitable/sheets/${owner.sheet}`
    // Today no field leads anywhere: the link and the lookup are deleted, one formula is another one, one is a text field.
    for (const [field, type, property] of [
      [changed, 'formula', { expression: '=1+1' }], [retyped, 'string', {}], [plain, 'formula', { expression: '=2+2' }],
    ]) await fx.db.query('INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, $3, $4)', [field, owner.sheet, type, property])
    for (const [field, action, before] of [
      [link, 'delete', { type: 'link', property: { foreignSheetId: linked.sheet } }],
      [lookup, 'delete', { type: 'lookup', property: { linkFieldId: link, targetFieldId: linked.field } }],
      [changed, 'update', { property: { expression: `={${lookup}}` } }],
      [retyped, 'update', { type: 'formula', property: { expression: `={${changed}}` } }],
      [plain, 'update', { property: { expression: '=3+3' } }],
    ] as const) await fx.db.query(`INSERT INTO meta_config_revisions (sheet_id, entity_type, entity_id, action, before, changed_keys)
      VALUES ($1, 'field', $2, $3, $4, $5)`, [owner.sheet, field, action, before, Object.keys(before)])
    await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot, batch_id)
      VALUES ($1, $2, 1, 'create', 'rest', $3, $4, $4, $5)`, [owner.sheet, record, Object.keys(data), data, trash])
    await fx.db.query('INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1, $2, $3, 1)', [trash, owner.sheet, data])
    const call = async (method: string, path: string, body?: unknown) => {
      const reply = await fx.call('aAdmin', method, path, body ? { body } : undefined)
      expect(reply.status, reply.text).toBe(200)
      return reply.data.data
    }
    const read = async () => {
      const [item] = (await call('GET', `${sheet}/records/${record}/history`)).items
      const [change] = (await call('GET', `/api/multitable/bases/${owner.base}/history/events/${trash}`)).changes
      const at = await call('GET', `${sheet}/point-in-time?asOf=${new Date(Date.now() + 10000).toISOString()}`)
      const bin = await call('GET', sheet + '/trash')
      const one = await call('POST', `${sheet}/records/${record}/restore-preview`, { targetVersion: 1 })
      const many = await call('POST', sheet + '/restore-batch-preview', { targetVersion: 1, recordIds: [record] })
      return {
        stored: [item.patch, item.snapshot, change.after, at.records.find((row: { recordId: string }) => row.recordId === record).data,
          bin.records.find((row: { recordId: string }) => row.recordId === trash).data],
        restores: [one.changes, many.records[0].changes ?? []],
      }
    }
    const all = { stored: Array(5).fill(data), restores: Array(2).fill([{ fieldId: retyped, op: 'set', value: 'computed' }]) }
    try {
      expect.soft(await read()).toEqual(where === 'inside' ? all : { stored: Array(5).fill({ [plain]: 'own' }), restores: [[], []] })
      if (where === 'outside') {
        const restored = await call('POST', `${sheet}/records/${record}/restore`, { targetVersion: 1, expectedVersion: 1 })
        expect.soft(restored).toMatchObject({ noop: true, restoredFieldIds: [] })
      }
      mode.strict = false
      expect(await read()).toEqual(all)
    } finally {
      await fx.db.query('DELETE FROM meta_records_trash WHERE record_id = $1', [trash])
      await fx.db.query('DELETE FROM meta_record_revisions WHERE record_id = $1', [record])
      await fx.db.query('DELETE FROM meta_config_revisions WHERE entity_id = ANY($1)', [[link, lookup, changed, retyped, plain]])
      await fx.db.query('DELETE FROM meta_records WHERE id = $1', [record])
      await fx.db.query('DELETE FROM meta_fields WHERE id = ANY($1)', [[changed, retyped, plain]])
    }
  })

  it.each(['outside', 'inside'] as const)('shows and finds what a lookup and a rollup had stored only if they always stayed in the organization: %s', async where => {
    const linked = where === 'outside' ? fx.objects.b.ids : owner
    const id = (name: string) => `fld_${name}_${randomUUID()}`
    const word = (name: string) => `${name}${randomUUID().slice(0, 8)}`
    const [link, lookup, rollup, still, plain] = ['link', 'lookup', 'rollup', 'still', 'plain'].map(id) as [string, string, string, string, string]
    const own = await addLinkField('foreignSheetId', owner)
    const record = await addRecord()
    const batch = randomUUID()
    const data = { [lookup]: word('looked'), [rollup]: word('rolled'), [still]: word('kept'), [plain]: word('own') }
    const read = { linkFieldId: link, targetFieldId: linked.field }
    // The lookup and the rollup are text fields today; one lookup goes through a link of the organization now.
    for (const [field, type, property] of [
      [lookup, 'string', {}], [rollup, 'string', {}], [still, 'lookup', { linkFieldId: own, targetFieldId: owner.field }], [plain, 'string', {}],
    ]) await fx.db.query('INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, $3, $4)', [field, owner.sheet, type, property])
    // More definitions than one read takes, all of one moment. Those that count are the first and the last of them by
    // the id of the revision, while the id of their field comes after the one the others have.
    const filler = id('a')
    await fx.db.query(`INSERT INTO meta_config_revisions (id, sheet_id, entity_type, entity_id, action, before, changed_keys, created_at)
      SELECT ('88888888' || substr(gen_random_uuid()::text, 9))::uuid, $1, 'field', $2, 'update', '{"property": {}}', '{property}', '2020-01-01'
        FROM generate_series(1, 1100)`, [owner.sheet, filler])
    for (const [index, [field, action, before]] of ([
      [link, 'delete', { type: 'link', property: { foreignSheetId: linked.sheet } }],
      [lookup, 'update', { type: 'lookup', property: read }],
      [rollup, 'update', { type: 'rollup', property: { ...read, aggregation: 'sum' } }],
      [still, 'update', { property: read }],
    ] as const).entries()) await fx.db.query(`INSERT INTO meta_config_revisions (id, sheet_id, entity_type, entity_id, action, before, changed_keys, created_at)
      VALUES ($1, $2, 'field', $3, $4, $5, $6, '2020-01-01')`,
    [(index % 2 ? 'ffffffff' : '00000000') + randomUUID().slice(8), owner.sheet, field, action, before, Object.keys(before)])
    await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot, batch_id)
      VALUES ($1, $2, 1, 'update', 'rest', $3, $4, $4, $5)`, [owner.sheet, record, Object.keys(data), data, batch])
    const get = async (path: string) => {
      const reply = await fx.call('aAdmin', 'GET', path)
      expect(reply.status, reply.text).toBe(200)
      return reply
    }
    const events = `/api/multitable/bases/${owner.base}/history/events`
    const history = async () => {
      const replies = [await get(`/api/multitable/sheets/${owner.sheet}/records/${record}/history`), await get(`${events}/${batch}`)]
      const found = []
      for (const [field, value] of Object.entries(data)) {
        for (const query of [`q=${value}`, `fieldId=${field}&q=${value}`]) {
          if ((await get(`${events}?${query}`)).data.data.batches.some((entry: { batchId: string }) => entry.batchId === batch)) found.push(value)
        }
      }
      return { replies: replies.map(reply => Object.values(data).filter(value => reply.text.includes(value))), found: new Set(found) }
    }
    try {
      const shown = await history()
      if (where === 'outside') expect.soft(shown).toEqual({ replies: Array(2).fill([data[plain]]), found: new Set([data[plain]]) })
      const all = [data[lookup], data[rollup], data[plain]]
      if (where === 'inside') {
        for (const reply of shown.replies) expect.soft(reply).toEqual(expect.arrayContaining(all))
        expect.soft([...shown.found]).toEqual(expect.arrayContaining(all))
      }
      mode.strict = false
      const before = await history()
      for (const reply of before.replies) expect(reply).toEqual(expect.arrayContaining(all))
      expect([...before.found]).toEqual(expect.arrayContaining(all))
    } finally {
      await fx.db.query('DELETE FROM meta_record_revisions WHERE record_id = $1', [record])
      await fx.db.query('DELETE FROM meta_config_revisions WHERE entity_id = ANY($1)', [[link, lookup, rollup, still, filler]])
      await fx.db.query('DELETE FROM meta_records WHERE id = $1', [record])
      await fx.db.query('DELETE FROM meta_fields WHERE id = ANY($1)', [[lookup, rollup, still, plain, own]])
    }
  })

  it.each(['base', 'sheet'] as const)('withholds a stored link when the target %s is soft-deleted', async kind => {
    const linked = fx.objects.mover.ids
    const field = await addLinkField('foreignSheetId', linked)
    const trash = randomUUID()
    const table = kind === 'sheet' ? 'meta_sheets' : 'meta_bases'
    const data = { [field]: [linked.record] }
    await fx.db.query('INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1, $2, $3, 1)',
      [trash, owner.sheet, data])
    const read = async () => {
      const bin = await fx.call('aAdmin', 'GET', `/api/multitable/sheets/${owner.sheet}/trash`)
      expect(bin.status, bin.text).toBe(200)
      return bin.data.data.records.find((record: { recordId: string }) => record.recordId === trash).data
    }
    try {
      expect(await read()).toEqual(data)
      await fx.db.query(`UPDATE ${table} SET deleted_at = now() WHERE id = $1`, [linked[kind]])
      expect(await read()).toEqual({ [field]: [] })
    } finally {
      await fx.db.query(`UPDATE ${table} SET deleted_at = null WHERE id = $1`, [linked[kind]])
      await fx.db.query('DELETE FROM meta_records_trash WHERE record_id = $1', [trash])
      await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [field])
    }
  })

  describe.each(['deleted', 'live in another organization'] as const)('retained link to a record %s', state => {
    beforeEach(() => {
      mode.strict = true
      target = fx.objects.mover.ids
    })

    it.each(['REST', 'batch', 'partial batch', 'form', 'SDK', 'automation', 'result writeback'] as const)(
      '%s patches only the neighbouring record’s text field', async path => {
        const sheetId = owner.sheet!
        const textId = owner.field!
        const fieldId = await addLinkField()
        const foreignId = state === 'deleted' ? randomUUID() : fx.objects.b.ids.record!
        const before = { [fieldId]: [foreignId], [textId]: 'before' }
        const recordId = await addRecord(before)
        if (state === 'deleted') {
          await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)",
            [foreignId, target.sheet])
          await fx.db.query('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1, $2, $3)',
            [fieldId, recordId, foreignId])
          const removed = await fx.call('aAdmin', 'DELETE', `/api/multitable/records/${foreignId}`)
          expect(removed.status, removed.text).toBe(200)
          expect((await fx.db.query('SELECT 1 FROM meta_records WHERE id = $1', [foreignId])).rows).toEqual([])
        }

        const data = { [textId]: 'after' }
        const actor = fx.users.aAdmin
        if (path === 'REST' || path === 'form') {
          const route = path === 'form' ? `views/${owner.view}/submit` : `records/${recordId}`
          const reply = await fx.call('aAdmin', path === 'form' ? 'POST' : 'PATCH', `/api/multitable/${route}`,
            { body: { sheetId, recordId, data } })
          expect(reply.status, reply.text).toBe(200)
        } else if (path === 'batch' || path === 'partial batch') {
          const second = await addRecord()
          const reply = await fx.call('aAdmin', 'POST', '/api/multitable/patch', {
            body: { sheetId, partialSuccess: path === 'partial batch', changes: [
              { recordId, fieldId: textId, value: 'after' }, { recordId: second, fieldId: textId, value: 'second' },
            ] },
          })
          expect(reply.status, reply.text).toBe(200)
          expect((await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [second])).rows)
            .toEqual([{ data: { [textId]: 'second' } }])
        } else if (path === 'SDK') {
          const { patchRecord } = await import('../../src/multitable/records')
          await expect(inTransaction(query => patchRecord({ query, sheetId, recordId, changes: data })))
            .resolves.toMatchObject({ data, version: 2 })
        } else if (path === 'automation') {
          const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
          const { EventBus } = await import('../../src/integration/events/event-bus')
          const executor = new AutomationExecutor({
            eventBus: new EventBus(),
            queryFn: (sql, params) => fx.db.query(sql, params),
            transaction: handler => inTransaction(query => handler({ query })),
          })
          const result = await executor.runSingleAction({ type: 'update_record', config: { fields: data } }, {
            executionId: randomUUID(), sheetId, ruleId: owner.rule!, recordId,
            actorId: actor, ruleCreatedBy: actor, recordData: before, triggerEvent: {},
          })
          expect(result.status, result.error).toBe('success')
        } else {
          const { db } = await import('../../src/db/db')
          const { EventBus } = await import('../../src/integration/events/event-bus')
          const { AutomationService } = await import('../../src/multitable/automation-service')
          const service = new AutomationService(new EventBus(), db, (sql, params) => fx.db.query(sql, params))
          await expect(service['applyResultWritebackPatch'](sheetId, recordId, data, {
            sourceSheetId: sheetId, lockActorId: actor, chainActorId: actor, realtimeActorId: actor, automationDepth: 1,
            lockedMessage: 'locked', onMissing: 'throw',
          })).resolves.toBe(true)
        }

        const { rows } = await fx.db.query(`SELECT r.data, r.version, h.changed_field_ids FROM meta_records r
          JOIN meta_record_revisions h ON h.record_id = r.id AND h.version = r.version
          WHERE r.id = $1`, [recordId])
        expect(rows).toEqual([{ data: { ...before, ...data }, version: 2, changed_field_ids: [textId] }])
        expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toEqual([])
      },
    )
  })

  describe('links whose targets may no longer exist', () => {
    beforeEach(() => {
      target = fx.objects.mover.ids
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
    })

    it.each((['deleted', 'unknown', 'live elsewhere', 'trashed elsewhere'] as const).flatMap(state => [{ state, fenced: false }, { state, fenced: true }]))(
      'restores a neighbour without creating a dormant edge ($state, writer fence $fenced)', async ({ state, fenced }) => {
        const fieldId = await addLinkField()
        const outside = state === 'trashed elsewhere' || state === 'live elsewhere'
        const foreignId = randomUUID()
        const recordId = await addRecord({ [fieldId]: [foreignId] })
        if (state !== 'unknown') {
          await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)",
            [foreignId, outside ? fx.objects.b.ids.sheet : target.sheet])
          if (!outside) {
            await fx.db.query('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1, $2, $3)',
              [fieldId, recordId, foreignId])
          }
          if (state !== 'live elsewhere') {
            const removed = await fx.call(outside ? 'bAdmin' : 'aAdmin', 'DELETE', `/api/multitable/records/${foreignId}`)
            expect(removed.status, removed.text).toBe(200)
          }
        }
        const removed = await fx.call('aAdmin', 'DELETE', `/api/multitable/records/${recordId}`)
        expect(removed.status, removed.text).toBe(200)
        vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', String(fenced))
        const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
        expect(reply.status, reply.text).toBe(200)
        // What the organization had stays in the cell. An id it never had goes, whoever has it.
        expect((await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows)
          .toEqual([{ data: { [fieldId]: state === 'deleted' ? [foreignId] : [] } }])
        expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toEqual([])
        if (state === 'trashed elsewhere') {
          const later = await fx.call('bAdmin', 'POST', `/api/multitable/records/${foreignId}/restore`)
          expect(later.status, later.text).toBe(200)
          const read = await fx.call('aAdmin', 'GET', `/api/multitable/records/${recordId}?sheetId=${owner.sheet}`)
          expect(read.status, read.text).toBe(200)
          expect(read.data.data.record.data[fieldId]).toEqual([])
        }
      },
    )

    it('compatibility mode still refuses a restore under the writer fence when a linked record is gone', async () => {
      mode.strict = false
      const fieldId = await addLinkField()
      const recordId = await addRecord({ [fieldId]: [await addDeletedRecord(target.sheet)] })
      const removed = await fx.call('aAdmin', 'DELETE', `/api/multitable/records/${recordId}`)
      expect(removed.status, removed.text).toBe(200)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
      expect(reply.status, reply.text).toBe(409)
      expect((await fx.db.query('SELECT 1 FROM meta_records WHERE id = $1', [recordId])).rows).toEqual([])
    })

    describe.each([false, true])('ids this organization never had, writer fence %s', fenced => {
      /** One run for a live record of another organization, a deleted one of it and a record nobody has: all end alike. */
      async function checkAlike(run: (id: string) => Promise<{ reply: { status: number; text: string }; shown: unknown }>) {
        const ends: unknown[] = []
        for (const id of [fx.objects.b.ids.record!, await addDeletedRecord(fx.objects.b.ids.sheet), randomUUID()]) {
          vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
          const { reply, shown } = await run(id)
          expect(reply.status, reply.text).toBe(200)
          expect(reply.text).not.toContain(id)
          ends.push([reply.text.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id'), shown])
        }
        expect(ends[1]).toEqual(ends[0])
        expect(ends[2]).toEqual(ends[0])
      }

      async function shownCell(recordId: string, fieldId: string, kept: string[]) {
        const stored = await fx.db.query('SELECT data -> $2::text AS cell FROM meta_records WHERE id = $1', [recordId, fieldId])
        expect(stored.rows).toEqual([{ cell: kept }])
        const revision = await fx.db.query(
          'SELECT patch -> $2::text AS patch, snapshot -> $2::text AS snapshot FROM meta_record_revisions WHERE record_id = $1 ORDER BY version DESC LIMIT 1',
          [recordId, fieldId])
        expect(revision.rows).toEqual([{ patch: kept, snapshot: kept }])
        expect((await fx.db.query('SELECT foreign_record_id FROM meta_links WHERE field_id = $1', [fieldId])).rows)
          .toEqual([{ foreign_record_id: target.record }])
        const read = await fx.call('aAdmin', 'GET', `/api/multitable/records/${recordId}?sheetId=${owner.sheet}`)
        expect(read.status, read.text).toBe(200)
        return read.data.data.record.data[fieldId]
      }

      it('leave the cell of a restored record', async () => {
        const fieldId = await addLinkField()
        const kept = [target.record!, await addDeletedRecord(target.sheet)]
        await checkAlike(async id => {
          await fx.db.query('DELETE FROM meta_links WHERE field_id = $1', [fieldId])
          const recordId = await addRecord({ [fieldId]: [id, ...kept] })
          const removed = await fx.call('aAdmin', 'DELETE', `/api/multitable/records/${recordId}`)
          expect(removed.status, removed.text).toBe(200)
          vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', String(fenced))
          const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
          return { reply, shown: reply.status === 200 && await shownCell(recordId, fieldId, kept) }
        })
      })

      it('leave the cell and the edges of a restored field', async () => {
        const kept = [target.record!, await addDeletedRecord(target.sheet)]
        await checkAlike(async id => {
          vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', String(fenced))
          const { fieldId, reply } = await undeleteLinkField({ cell: [id, ...kept], edges: [id, target.record!] })
          return { reply, shown: reply.status === 200 && await shownCell(owner.record!, fieldId, kept) }
        })
      })

      it('a record comes back without the links that records of another organization had to it', async () => {
        vi.stubEnv('MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND', 'true')
        const inbound = async (neighbourSheet: string | undefined, exists: boolean) => {
          vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'false')
          const [recordId, fieldId, neighbour, revisionId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
          if (exists) {
            await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $1, 'link', $3, 30)`,
              [fieldId, neighbourSheet, { foreignSheetId: owner.sheet, foreignBaseId: owner.base }])
            await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)',
              [neighbour, neighbourSheet, { [fieldId]: [recordId] }])
          }
          await fx.db.query(`INSERT INTO meta_link_tombstones (sheet_id, field_id, record_id, foreign_record_id, reason, source_revision_id)
            VALUES ($1, $2, $3, $4, 'record_delete', $5)`, [owner.sheet, fieldId, neighbour, recordId, revisionId])
          await fx.db.query(`INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version, delete_revision_id)
            VALUES ($1, $2, '{}', 1, $3)`, [recordId, owner.sheet, revisionId])
          vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', String(fenced))
          const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
          const edges = await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])
          return { status: reply.status, text: reply.text.replaceAll(recordId, 'id'), edges: edges.rowCount }
        }
        const gone = await inbound(undefined, false)
        expect(gone).toMatchObject({ status: 200, edges: 0 })
        expect(await inbound(fx.objects.b.ids.sheet, true)).toEqual(gone)
        expect(await inbound(target.sheet, true)).toMatchObject({ status: 200, edges: 1 })
      })
    })

    // The own sheet of a project is deleted with its row. A sheet deleted in the interface keeps it.
    describe.each([
      { state: 'gone', refused: false }, { state: 'now of another organization', refused: true },
    ])('a cell that links to a sheet that is $state', ({ refused }) => {
      let sheet: string
      let fieldId: string
      let cell: Record<string, unknown>

      beforeEach(async () => {
        const record = randomUUID()
        sheet = randomUUID()
        await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Project')", [sheet, owner.base])
        await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)", [record, sheet])
        fieldId = await addLinkField('foreignSheetId', { sheet, base: owner.base! })
        cell = { [fieldId]: [record] }
      })

      it.each(['bin', 'version history', 'deleted field'] as const)('comes back from the %s', async source => {
        const textId = owner.field!
        const recordId = await addRecord(source === 'deleted field' ? {} : { ...cell, [textId]: 'after' })
        const send = async (path: string, body?: unknown) => fx.call('aAdmin', 'POST', '/api/multitable/' + path, { body })
        let restore = () => send(`records/${recordId}/restore`)
        if (source === 'bin') {
          const removed = await fx.call('aAdmin', 'DELETE', `/api/multitable/records/${recordId}`)
          expect(removed.status, removed.text).toBe(200)
        } else if (source === 'version history') {
          // Only the text differs between the versions.
          await fx.db.query('UPDATE meta_records SET version = 2 WHERE id = $1', [recordId])
          await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot)
            VALUES ($1, $2, 1, 'create', 'rest', $3, '{}', $4)`, [owner.sheet, recordId, [textId], { ...cell, [textId]: 'before' }])
          restore = () => send(`sheets/${owner.sheet}/records/${recordId}/restore`, { targetVersion: 1, expectedVersion: 2 })
        } else {
          vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
          const { rows } = await fx.db.query('DELETE FROM meta_fields WHERE id = $1 RETURNING name, type, property, "order"', [fieldId])
          const revision = await fx.db.query(`INSERT INTO meta_config_revisions
            (sheet_id, entity_type, entity_id, action, before, changed_keys, batch_id, actor_id)
            VALUES ($1, 'field', $2, 'delete', $3, ARRAY['name','type','property','order'], gen_random_uuid(), $4) RETURNING id`,
          [owner.sheet, fieldId, rows[0], fx.users.aAdmin])
          const revisionId = revision.rows[0].id
          await fx.db.query(`INSERT INTO meta_field_value_tombstones (sheet_id, field_id, record_id, value, reason, config_revision_id)
            VALUES ($1, $2, $3, $4, 'field_delete', $5)`, [owner.sheet, fieldId, recordId, JSON.stringify(cell[fieldId]), revisionId])
          restore = async () => {
            const path = `sheets/${owner.sheet}/config-restore`
            const preview = await send(`${path}-preview`, { revisionId })
            return send(`${path}-execute`, { revisionId, previewToken: preview.data.data.previewToken, confirm: 'undelete' })
          }
        }
        const { rows: before } = await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])
        await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
        if (refused) await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Other')", [sheet, fx.objects.b.ids.base])

        const reply = await restore()
        expect(reply.status, reply.text).toBe(refused ? 422 : 200)
        if (refused) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
        const text = { bin: { [textId]: 'after' }, 'version history': { [textId]: 'before' }, 'deleted field': {} }[source]
        // The record went with its sheet, so nobody has it: what comes back does not name it. A cell the restore leaves alone does.
        const back = source === 'version history' ? cell : { [fieldId]: [] }
        expect((await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows)
          .toEqual(refused ? before : [{ data: { ...back, ...text } }])
        expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toEqual([])
      })

      it('takes no other id with it', async () => {
        const recordId = await addRecord(cell)
        await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
        if (refused) await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Other')", [sheet, fx.objects.b.ids.base])
        for (const id of [randomUUID(), fx.objects.b.ids.record!]) {
          const { assertLinkValueReferences } = await import('../../src/multitable/link-value-references')
          await expect(assertLinkValueReferences(fx.db.query.bind(fx.db), owner.sheet!, [{ [fieldId]: [...cell[fieldId] as string[], id] }], [], recordId, [cell]))
            .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
        }
      })
    })

    it.each(['create', 'patch', 'form create', 'form edit', 'batch', 'partial batch'])(
      'answers a link to a record nobody has like one of another organization, and writes nothing: %s', async kind => {
        const fieldId = await addLinkField()
        const [first, last] = [await addRecord(), await addRecord()]
        const send = (linked: string) => {
          const data = { [fieldId]: [linked] }
          if (kind.endsWith('batch')) {
            return fx.call('aAdmin', 'POST', '/api/multitable/patch', { body: {
              sheetId: owner.sheet, partialSuccess: kind.startsWith('partial'),
              changes: [{ recordId: first, fieldId, value: [target.record] }, { recordId: last, fieldId, value: [linked] }],
            } })
          }
          const recordId = kind === 'patch' || kind === 'form edit' ? last : undefined
          const route = kind.startsWith('form') ? `views/${owner.view}/submit` : kind === 'patch' ? `records/${recordId}` : 'records'
          return fx.call('aAdmin', kind === 'patch' ? 'PATCH' : 'POST', `/api/multitable/${route}`, { body: { sheetId: owner.sheet, recordId, data } })
        }
        // The last one is a record of the organization in another sheet than the field links to.
        const unknown = await send(randomUUID())
        expect([unknown.status, unknown.code], unknown.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
        for (const linked of [fx.objects.b.ids.record!, owner.record!]) {
          const { status, text } = await send(linked)
          expect.soft({ status, text }).toEqual({ status: 422, text: unknown.text })
        }
        await checkStored(fieldId, 0)
        mode.strict = false
        const before = await send(randomUUID())
        if (kind === 'partial batch') expect(before.data.data.failed, before.text).toHaveLength(1)
        else expect(before.status, before.text).toBe(400)
        expect(before.text).not.toContain('CROSS_ORG_REFERENCE')
      },
    )

    it.each(['partial batch', 'XLSX import'])(
      'refuses a null character in its own row only, and a link to another organization for the whole request: %s', async path => {
        const fieldId = await addLinkField()
        const [first, last] = [await addRecord(), await addRecord()]
        const send = async (...links: string[]) => {
          const { status, body } = path === 'XLSX import'
            ? await importRows(fieldId, links.map((link, row) => ['row ' + row, link]))
            : await fx.call('aAdmin', 'POST', '/api/multitable/patch', { body: {
              sheetId: owner.sheet, partialSuccess: true,
              changes: links.map((value, row) => ({ recordId: [first, last][row], fieldId, value })),
            } }).then(({ status, data }) => ({ status, body: data }))
          return { status, code: body.error?.code, failed: body.data?.failures ?? body.data?.failed, imported: body.data?.imported }
        }
        // A cell holds the ids as text, where the character is written as an escape sequence.
        const bad = JSON.stringify(['rec_' + String.fromCharCode(0)])
        expect(await send(bad, fx.objects.b.ids.record!)).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
        await checkStored(fieldId, 0)
        const reply = await send(bad, target.record!)
        // Which one failed, and what of the rest was done.
        expect(reply).toMatchObject({ status: 200, failed: [{ message: 'Value contains a null character',
          ...(path === 'XLSX import' ? { rowIndex: 0 } : { recordId: first }) }] })
        expect([reply.failed.length, reply.imported]).toEqual([1, path === 'XLSX import' ? 1 : undefined])
        await checkStored(fieldId, 1)
      },
    )

    it('refuses a null character in a cell of people in its own row of a partial batch only', async () => {
      const fieldId = randomUUID()
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, 'person', '{}')", [fieldId, owner.sheet])
      const send = async (...people: string[]) => {
        const changes = await Promise.all(people.map(async id => ({ recordId: await addRecord(), fieldId, value: [id] })))
        return fx.call('aAdmin', 'POST', '/api/multitable/patch', { body: { sheetId: owner.sheet, partialSuccess: true, changes } })
      }
      const bad = 'user_' + String.fromCharCode(0)
      const outside = await send(bad, fx.users.bMember)
      expect([outside.status, outside.code], outside.text).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
      const reply = await send(bad, fx.users.aMember)
      expect(reply.status, reply.text).toBe(200)
      expect(reply.data.data.failed).toEqual([expect.objectContaining({ message: 'Value contains a null character' })])
      const { rows } = await fx.db.query('SELECT data -> $2::text AS people FROM meta_records WHERE sheet_id = $1 AND data ? $2', [owner.sheet, fieldId])
      expect(rows).toEqual([{ people: [fx.users.aMember] }])
    })

    it.each(['create', 'patch'])('under the writer fence a plugin is told of a link to nothing, and to try again when the record went meanwhile: %s', async kind => {
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      const { createRecord, patchRecord } = await import('../../src/multitable/records')
      const { acquireCanonicalSheetFence } = await import('../../src/multitable/canonical-sheet-fence')
      const [sheetId, fieldId, recordId, gone] = [owner.sheet!, await addLinkField(), await addRecord(), randomUUID()]
      const write = (linked: string) => inTransaction<unknown>(query => kind === 'create'
        ? createRecord({ query, sheetId, data: { [fieldId]: [linked] } })
        : patchRecord({ query, sheetId, recordId, changes: { [fieldId]: [linked] } }))
      for (const linked of [randomUUID(), fx.objects.b.ids.record!, owner.record!]) {
        await expect(write(linked)).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      }
      await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)", [gone, target.sheet])
      const editor = await fx.db.connect()
      try {
        await editor.query('BEGIN')
        await acquireCanonicalSheetFence(editor.query.bind(editor), target.sheet!)
        const written = write(gone).then(() => null, (error: unknown) => error)
        await vi.waitFor(async () => {
          const waiting = await fx.db.query(`SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`)
          expect(waiting.rows).toHaveLength(1)
        }, { timeout: 10_000, interval: 100 })
        await editor.query('DELETE FROM meta_records WHERE id = $1', [gone])
        await editor.query('COMMIT')
        expect(await written).toMatchObject({ code: 'LINK_WRITER_FENCE_PLAN_CHANGED', statusCode: 409 })
      } finally {
        await editor.query('ROLLBACK')
        editor.release()
      }
      await checkStored(fieldId, 0)
    })

    it.each([
      { strict: true, editing: 'field' }, { strict: false, editing: 'field' },
      { strict: true, editing: 'target' }, { strict: false, editing: 'target' },
    ])('writes a link during a concurrent $editing edit (strict=$strict)', async ({ strict, editing }) => {
      mode.strict = strict
      const { patchRecord } = await import('../../src/multitable/records')
      const fieldId = await addLinkField()
      const recordId = await addRecord()
      const editor = await fx.db.connect()
      try {
        await editor.query('BEGIN')
        const edit = editing === 'field'
          ? await editor.query("UPDATE meta_fields SET name = name || ' edited' WHERE id = $1", [fieldId])
          : await editor.query('UPDATE meta_records SET version = version + 1 WHERE id = $1', [target.record])
        expect(edit.rowCount).toBe(1)
        await inTransaction(async query => {
          await query("SET LOCAL lock_timeout = '2s'")
          return patchRecord({ query, sheetId: owner.sheet!, recordId, changes: { [fieldId]: [target.record] } })
        })
      } finally {
        await editor.query('ROLLBACK')
        editor.release()
      }
      await checkStored(fieldId, 1)
    })

    it('replays a link while another session holds its tombstone and endpoints', async () => {
      const { replayInboundLinks } = await import('../../src/multitable/inbound-link-replay')
      const fieldId = await addLinkField()
      const recordId = await addRecord({ [fieldId]: [target.record] })
      const revisionId = randomUUID()
      await fx.db.query(`INSERT INTO meta_link_tombstones (sheet_id, field_id, record_id, foreign_record_id, reason, source_revision_id)
        VALUES ($1, $2, $3, $4, 'record_delete', $5)`, [target.sheet, fieldId, recordId, target.record, revisionId])
      const editor = await fx.db.connect()
      try {
        await editor.query('BEGIN')
        const locked = await editor.query(`SELECT t.id FROM meta_link_tombstones t
          JOIN meta_records n ON n.id = t.record_id
          JOIN meta_records r ON r.id = t.foreign_record_id
          JOIN meta_fields f ON f.id = t.field_id
          WHERE t.source_revision_id = $1 FOR NO KEY UPDATE`, [revisionId])
        expect(locked.rowCount).toBe(1)
        const replay = await inTransaction(async query => {
          await query("SET LOCAL lock_timeout = '2s'")
          return replayInboundLinks(query, revisionId)
        })
        expect(replay.replayed).toBe(1)
      } finally {
        await editor.query('ROLLBACK')
        editor.release()
      }
      await checkStored(fieldId, 1)
    })
  })

  it('a chart and a dashboard keep the name of something that was deleted', async () => {
    const gone = randomUUID(), chart = randomUUID(), dash = randomUUID()
    const foreign = fx.objects.b.ids
    await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $1, 'number')", [gone, owner.sheet])
    const dataSource = { groupByFieldId: gone, aggregation: { function: 'count', fieldId: owner.field } }
    const panels = [{ id: 'panel', chartId: chart, metricConfig: { valueFieldId: gone } }]
    await fx.db.query(`INSERT INTO multitable_charts (id, name, type, sheet_id, data_source)
      VALUES ($1, 'before', 'bar', $2, $3)`, [chart, owner.sheet, dataSource])
    await fx.db.query('INSERT INTO multitable_dashboards (id, name, sheet_id, panels) VALUES ($1, $1, $2, $3)',
      [dash, owner.sheet, JSON.stringify(panels)])
    await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [gone])
    const save = (kind: 'charts' | 'dashboards', id: string, body: unknown) =>
      fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${owner.sheet}/${kind}/${id}`, { body })
    const stored = async () => ({
      chart: (await fx.db.query('SELECT name, data_source FROM multitable_charts WHERE id = $1', [chart])).rows[0],
      dash: (await fx.db.query('SELECT name, panels FROM multitable_dashboards WHERE id = $1', [dash])).rows[0],
    })

    for (const [kind, id] of [['charts', chart], ['dashboards', dash]] as const) {
      const reply = await save(kind, id, { name: 'after' })
      expect(reply.status, reply.text).toBe(200)
    }
    const renamed = { chart: { name: 'after', data_source: dataSource }, dash: { name: 'after', panels } }
    expect(await stored()).toEqual(renamed)

    // One id more than what was stored: an unknown one and one of the other organization get the same answer.
    const refusal = { status: 422, code: 'CROSS_ORG_REFERENCE' }
    const more = [
      (id: string) => save('charts', chart, { dataSource: { ...dataSource, filterFieldId: id } }),
      (id: string) => save('dashboards', dash, { panels: [...panels, { id: 'more', filterConfig: { fieldId: id } }] }),
      (id: string) => save('dashboards', dash, { panels: [...panels, { id: 'more', chartId: id }] }),
    ]
    for (const [index, send] of more.entries()) {
      const unknown = await send(randomUUID())
      expect(unknown, unknown.text).toMatchObject(refusal)
      expect((await send(index === 2 ? foreign.chart : foreign.field)).text).toBe(unknown.text)
    }

    // What was stored and now belongs to the other organization is refused.
    await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, 'Other', 'string')", [gone, foreign.sheet])
    for (const [kind, id] of [['charts', chart], ['dashboards', dash]] as const) {
      const reply = await save(kind, id, { name: 'last' })
      expect(reply, reply.text).toMatchObject(refusal)
    }
    await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [gone])
    expect(await stored()).toEqual(renamed)

    // A panel outlives its chart when the chart's row is removed without the dashboard.
    await fx.db.query('DELETE FROM multitable_charts WHERE id = $1', [chart])
    const later = await save('dashboards', dash, { name: 'later' })
    expect(later.status, later.text).toBe(200)
    await fx.db.query("INSERT INTO multitable_charts (id, name, type, sheet_id) VALUES ($1, $1, 'bar', $2)", [chart, foreign.sheet])
    const last = await save('dashboards', dash, { name: 'last' })
    expect(last, last.text).toMatchObject(refusal)
    await fx.db.query('DELETE FROM multitable_charts WHERE id = $1', [chart])
  })

  // The rule was let through; then the sheet it writes to goes under a base of another organization, before the write has begun.
  describe('a target that changes hands between the check and the write', () => {
    beforeEach(async () => {
      const made = { base: randomUUID(), sheet: randomUUID(), field: randomUUID(), record: randomUUID() }
      // Base write authority is explicit even for the platform administrator.
      await fx.db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1, $1, $2, $3)', [made.base, fx.orgs.a, fx.users.aAdmin])
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [made.sheet, made.base])
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, 'string', '{}')", [made.field, made.sheet])
      await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)", [made.record, made.sheet])
      target = made
    })
    const into = (base: string | undefined) => fx.db.query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [target.sheet, base])
    const state = async () => (await fx.db.query(
      'SELECT id, data, version, locked FROM meta_records WHERE sheet_id = $1 ORDER BY id', [target.sheet])).rows
    const REFUSED = 'The referenced object is not available in this organization'

    it.each([
      ['update_record', 'fields', {}], ['create_record', 'data', {}], ['delete_record', '', {}], ['lock_record', '', { locked: true }], ['lock_record', '', { locked: false }],
    ] as const)('%s writes nothing (%s %j)', async (type, values, config) => {
      const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
      const { EventBus } = await import('../../src/integration/events/event-bus')
      const targetRecordId = randomUUID()
      await fx.db.query(`INSERT INTO meta_records (id, sheet_id, data, version, locked) VALUES ($1, $2, '{}', 1, $3)`,
        [targetRecordId, target.sheet, 'locked' in config && !config.locked])
      const run = async (moves: boolean) => {
        const executor = new AutomationExecutor({
          eventBus: new EventBus(),
          queryFn: (sql, params) => fx.db.query(sql, params),
          transaction: async handler => {
            if (moves) await into(fx.objects.b.ids.base)
            return inTransaction(query => handler({ query }))
          },
        })
        return executor.runSingleAction({ type, config: {
          ...config, ...(values ? { [values]: { [target.field!]: 'changed' } } : {}), targetBaseId: target.base, targetSheetId: target.sheet, ...(type === 'create_record' ? { sheetId: target.sheet } : { targetRecordId }),
        } }, {
          executionId: randomUUID(), sheetId: owner.sheet!, ruleId: owner.rule!, recordId: owner.record!,
          actorId: fx.users.aAdmin, ruleCreatedBy: fx.users.aAdmin, recordData: {}, triggerEvent: {},
        })
      }
      const before = await state()
      try {
        expect.soft(await run(true)).toMatchObject({ status: 'failed', error: REFUSED })
        expect(await state()).toEqual(before)
      } finally {
        await into(target.base)
      }
      // Where it stays it is written.
      expect(await run(false)).toMatchObject({ status: 'success' })
      expect(await state()).not.toEqual(before)
    })

    it('is a refused gate to whoever asks, and no error', async () => {
      const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
      const { EventBus } = await import('../../src/integration/events/event-bus')
      const gate = async (baseIsBeside: boolean) => {
        // The one statement of the wall that looks for the base among those of the organization.
        const queryFn = async (sql: string, params?: unknown[]) => baseIsBeside || !sql.startsWith('SELECT b.id FROM meta_bases b')
          ? fx.db.query(sql, params) : { rows: [] }
        return new AutomationExecutor({ eventBus: new EventBus(), queryFn })
          .evaluateCrossBaseWriteGate(queryFn, fx.users.aAdmin, owner.sheet!, target.sheet!, target.base)
      }
      await expect(gate(true)).resolves.toMatchObject({ crossBase: true, ok: true })
      // An answer, not an exception: the caller writes down the reason of the refused step.
      await expect(gate(false)).resolves.toEqual({ crossBase: true, ok: false, error: REFUSED })
    })

    it.each(['the sheet', 'a linked record'] as const)('a result is not written back to another organization: %s', async what => {
      const { db } = await import('../../src/db/db')
      const { EventBus } = await import('../../src/integration/events/event-bus')
      const { AutomationService } = await import('../../src/multitable/automation-service')
      const service = new AutomationService(new EventBus(), db, (sql, params) => fx.db.query(sql, params))
      const [foreign, actor] = [fx.objects.b.ids, fx.users.aAdmin]
      const [fieldId, recordId] = [randomUUID(), randomUUID()]
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, 'link', $3)`,
        [fieldId, target.sheet, { foreignSheetId: foreign.sheet, foreignBaseId: foreign.base }])
      await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)", [recordId, target.sheet])
      const before = await state()
      const write = (patch: Record<string, unknown>) => service['applyResultWritebackPatch'](target.sheet!, recordId, patch, {
        sourceSheetId: owner.sheet!, lockActorId: actor, chainActorId: actor, realtimeActorId: actor, automationDepth: 1,
        lockedMessage: 'locked', onMissing: 'throw',
      })
      try {
        if (what === 'the sheet') await into(foreign.base)
        await expect.soft(write(what === 'the sheet' ? { [target.field!]: 'approved' } : { [fieldId]: [foreign.record] }))
          .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
        expect(await state()).toEqual(before)
      } finally {
        await into(target.base)
      }
      await expect(write({ [target.field!]: 'approved' })).resolves.toBe(true)
    })
  })

  describe.each([
    { strict: true, other: true, refused: true },
    { strict: true, other: false, refused: false },
    { strict: false, other: true, refused: false },
  ])('strict=$strict other organization=$other', ({ strict, other, refused }) => {
    beforeEach(() => {
      mode.strict = strict
      target = fx.objects[other ? 'b' : 'mover'].ids
    })

    it.each(['create', 'patch', 'form create', 'form edit'])('checks record %s', async (kind) => {
      const fieldId = await addLinkField(kind === 'patch' ? 'foreignDatasheetId' : 'foreignSheetId')
      const recordId = kind === 'patch' || kind === 'form edit' ? await addRecord() : undefined
      const route = kind.startsWith('form') ? `views/${owner.view}/submit`
        : kind === 'patch' ? `records/${recordId}` : 'records'
      await checkResponse(id => fx.call('aAdmin', kind === 'patch' ? 'PATCH' : 'POST', `/api/multitable/${route}`, {
        body: { sheetId: owner.sheet, recordId, data: { [fieldId]: [id] } },
      }), target.record!, refused ? 422 : 200)
      await checkStored(fieldId, refused ? 0 : 1)
    })

    it.each([false, true])('checks a batch before committing any row (partialSuccess=%s)', async (partialSuccess) => {
      const fieldId = await addLinkField('datasheetId', strict ? fx.objects.mover.ids : target)
      const first = await addRecord()
      const last = await addRecord()
      await checkResponse(id => fx.call('aAdmin', 'POST', '/api/multitable/patch', {
        body: { sheetId: owner.sheet, partialSuccess, changes: [
          { recordId: first, fieldId: owner.field, value: 'first' },
          { recordId: last, fieldId, value: [id] },
        ] },
      }), target.record!, refused ? 422 : 200)
      const { rows } = await fx.db.query('SELECT version FROM meta_records WHERE id = ANY($1)', [[first, last]])
      expect(rows.map(row => row.version)).toEqual(refused ? [1, 1] : [2, 2])
      await checkStored(fieldId, refused ? 0 : 1)
    })

    it.each(['create', 'patch'])('checks SDK %s in the plugin transaction', async (kind) => {
      const { createRecord, patchRecord } = await import('../../src/multitable/records')
      const fieldId = await addLinkField()
      const sheetId = owner.sheet!
      const recordId = await addRecord()
      const write = (id: string) => inTransaction(async query => {
        const data = { [fieldId]: [id] }
        if (kind === 'patch') return patchRecord({ query, sheetId, recordId, changes: data })
        return createRecord({ query, sheetId, data })
      })
      if (refused) {
        for (const id of [target.record!, randomUUID()]) {
          await expect(write(id)).rejects.toMatchObject({ statusCode: 422, code: 'CROSS_ORG_REFERENCE' })
        }
      } else await expect(write(target.record!)).resolves.toMatchObject({ data: { [fieldId]: [target.record] } })
      await checkStored(fieldId, refused ? 0 : 1)
    })

    it.each(['create_record', 'update_record'] as const)('checks automation %s on the effective sheet', async (type) => {
      const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
      const { EventBus } = await import('../../src/integration/events/event-bus')
      const executor = new AutomationExecutor({
        eventBus: new EventBus(),
        queryFn: (sql, params) => fx.db.query(sql, params),
        transaction: handler => inTransaction(query => handler({ query })),
      })
      const fieldId = await addLinkField('foreignSheetId', strict ? fx.objects.mover.ids : target)
      const recordId = await addRecord()
      for (const id of refused ? [target.record!, randomUUID()] : [target.record!]) {
        const data = { [fieldId]: [id] }
        const result = await executor.runSingleAction({ type, config: type === 'create_record' ? { data } : { fields: data } }, {
          executionId: randomUUID(), sheetId: owner.sheet!, ruleId: owner.rule!, recordId,
          actorId: fx.users.aAdmin, ruleCreatedBy: fx.users.aAdmin, recordData: {}, triggerEvent: {},
        })
        expect(result.status, result.error).toBe(refused ? 'failed' : 'success')
        if (refused) expect(result.error).toBe('The referenced object is not available in this organization')
      }
      await checkStored(fieldId, refused ? 0 : 1, 0)
    })

    it('checks an XLSX import before creating the first row', async () => {
      const fieldId = await addLinkField('foreignSheetId', strict ? fx.objects.mover.ids : target)
      const marker = randomUUID()
      await checkResponse(id => importRows(fieldId, [[marker, ''], ['second', id]]), target.record!, refused ? 422 : 200)
      const { rows } = await fx.db.query('SELECT data -> $4::text AS link FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3', [owner.sheet, owner.field, marker, fieldId])
      expect(rows).toEqual(refused ? [] : [{ link: [] }])
      await checkStored(fieldId, refused ? 0 : 1)
    })

    it('checks the sheet a form field of an approval links to on publication and on submission', async () => {
      const post = (path: string, body: unknown) => fx.call('aAdmin', 'POST', path, { body })
      const props = { baseId: target.base, sheetId: target.sheet }
      const made = await post('/api/approval-templates', {
        key: randomUUID(), name: 'Linked', formSchema: { fields: [{
          id: 'linked', type: 'record-link', label: 'Linked', required: true, props: refused ? { baseId: owner.base, sheetId: owner.sheet } : props,
        }] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', config: {} },
            { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [fx.users.aMember] } },
            { key: 'end', type: 'end', config: {} },
          ],
          edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
        },
      })
      expect(made.status, made.text).toBe(201)
      const templateId = made.data.id
      const link = (stored: object) => fx.db.query(`UPDATE approval_template_versions SET form_schema = jsonb_set(form_schema, '{fields,0,props}', $2::jsonb) WHERE template_id = $1`,
        [templateId, JSON.stringify(stored)])
      // No draft names it any more, so this one was stored before the switch.
      if (refused) await link(props)
      const publish = () => post(`/api/approval-templates/${templateId}/publish`, { policy: { allowRevoke: true } })
      const published = await publish()
      expect(published.status, published.text).toBe(refused ? 422 : 200)
      if (refused) {
        // The same words for a sheet nobody has.
        await link({ baseId: owner.base, sheetId: randomUUID() })
        const absent = await publish()
        expect.soft([absent.status, absent.code, absent.text]).toEqual([422, 'CROSS_ORG_REFERENCE', published.text])
        await link(props)
        expect((await fx.db.query('SELECT active_version_id FROM approval_templates WHERE id = $1', [templateId])).rows).toEqual([{ active_version_id: null }])
        // Published before the switch: the submission is asked again.
        mode.strict = false
        expect((await publish()).status).toBe(200)
        mode.strict = true
      }
      const submit = (recordId: string) => post('/api/approvals', { templateId, formData: { linked: { recordId } } })
      const reply = await submit(target.record!)
      expect(reply.status, reply.text).toBe(refused ? 422 : 201)
      const absent = await submit(randomUUID())
      expect([absent.status, absent.code]).toEqual(strict ? [422, 'CROSS_ORG_REFERENCE'] : [400, 'VALIDATION_ERROR'])
      if (refused) expect(reply.text).toBe(absent.text)

      const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
      const product = new ApprovalProductService()
      const answer = strict ? { statusCode: 422, code: 'CROSS_ORG_REFERENCE' } : { statusCode: 400, code: 'VALIDATION_ERROR' }
      // A look that fails is answered like one that found nothing.
      await expect(product['assertRecordLinkTargetsReadableByCreator']({ fields: [{ id: 'linked', type: 'record-link', label: 'Linked', props }] },
        fx.users.aAdmin, async () => { throw new Error('unavailable') }, { authenticatedTenantId: fx.orgs.a })).rejects.toMatchObject(answer)
      if (!refused) {
        // Let through, and then its sheet is gone before the approval is written.
        const { loadAuthorizedApprovalActor } = await import('../../src/multitable/automation-approval-bridge-service')
        const requester = { ...await loadAuthorizedApprovalActor(fx.users.aAdmin), authenticatedTenantId: fx.orgs.a }
        const move = (base: string | undefined) => fx.db.query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [target.sheet, base])
        try {
          await expect(product.createApproval({ templateId, formData: { linked: { recordId: target.record } } }, requester, {
            multitableBatchGroupId: randomUUID(), lock: async () => { await move(fx.objects.b.ids.base === target.base ? owner.base : fx.objects.b.ids.base) }, bind: async () => {},
          })).rejects.toMatchObject(answer)
        } finally {
          await move(target.base)
        }
      }
      expect((await fx.db.query('SELECT count(*)::int AS made FROM approval_instances WHERE template_id = $1', [templateId])).rows)
        .toEqual([{ made: refused ? 0 : 1 }])
    })

    it.each(['view', 'aggregation', 'groupByFieldId', 'extraFieldId'] as const)('checks a chart’s %s on create', async (kind) => {
      const ref = other ? target : owner
      const name = randomUUID()
      const chart = (id: string) => ({
        name, type: 'bar', viewId: kind === 'view' ? id : owner.view,
        dataSource: {
          aggregation: { function: 'count', fieldId: kind === 'aggregation' ? id : owner.field },
          ...(kind.endsWith('FieldId') ? { [kind]: id } : {}),
        },
      })
      const reference = kind === 'view' ? ref.view! : ref.field!
      await checkResponse(id => fx.call('aAdmin', 'POST', `/api/multitable/sheets/${owner.sheet}/charts`, {
        body: chart(id),
      }), reference, refused ? 422 : 201)
      const { viewId, dataSource } = chart(reference)
      const { rows } = await fx.db.query('SELECT view_id, data_source FROM multitable_charts WHERE name = $1', [name])
      expect(rows).toEqual(refused ? [] : [{ view_id: viewId, data_source: dataSource }])
    })

    it('rechecks a chart’s stored fields when only the name changes', async () => {
      const id = randomUUID()
      await fx.db.query(`INSERT INTO multitable_charts (id, name, type, sheet_id, data_source)
        VALUES ($1, 'before', 'bar', $2, $3)`, [id, owner.sheet, { filterFieldId: (other ? target : owner).field }])
      const reply = await fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${owner.sheet}/charts/${id}`, {
        body: { name: 'after' },
      })
      expect(reply.status, reply.text).toBe(refused ? 422 : 200)
      if (refused) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
      expect((await fx.db.query('SELECT name FROM multitable_charts WHERE id = $1', [id])).rows)
        .toEqual([{ name: refused ? 'before' : 'after' }])
    })

    it.each(['chart', 'metric', 'filter', 'missing chart'] as const)('checks a dashboard panel’s %s on update', async (kind) => {
      const ref = other ? target : owner
      const panels = (key: string) => [{
        id: 'panel',
        ...(kind === 'metric' ? { metricConfig: { valueFieldId: key } }
          : kind === 'filter' ? { filterConfig: { fieldId: key } }
          : { chartId: key }),
      }]
      const id = randomUUID()
      await fx.db.query('INSERT INTO multitable_dashboards (id, name, sheet_id) VALUES ($1, $1, $2)', [id, owner.sheet])
      const reference = kind === 'missing chart' ? randomUUID() : kind === 'chart' ? ref.chart! : ref.field!
      const reject = refused || (strict && kind === 'missing chart')
      await checkResponse(key => fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${owner.sheet}/dashboards/${id}`, {
        body: { panels: panels(key) },
      }), reference, reject ? 422 : 200)
      expect((await fx.db.query('SELECT panels FROM multitable_dashboards WHERE id = $1', [id])).rows)
        .toEqual([{ panels: reject ? [] : panels(reference) }])
    })

    it('checks encoded panels and requires the same sheet even within one organization', async () => {
      const panels = [{ id: 'panel', chartId: target.chart }]
      const reply = await fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${owner.sheet}/dashboards/${owner.dashboard}`, {
        body: { panels: JSON.stringify(panels) },
      })
      expect(reply.status, reply.text).toBe(strict ? 422 : 200)
      if (strict) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
    })

    if (strict && !other) it('takes no settings of a chart or a dashboard in a shape that hides what they name', async () => {
      const { DashboardService } = await import('../../src/multitable/dashboard-service')
      const service = new DashboardService()
      const refusal = { code: 'CROSS_ORG_REFERENCE', statusCode: 422 }
      const name = randomUUID()
      const chart = (sheetId: string, dataSource: unknown, viewId?: string) => service.createChart(sheetId, { name, type: 'bar', viewId, dataSource } as never)
      // The database would take the number for the text.
      const digits = Date.now()
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, 'string', '{}')", [String(digits), owner.sheet])
      for (const source of [[{ groupByFieldId: owner.field }], JSON.stringify(JSON.stringify({ groupByFieldId: owner.field })), { groupByFieldId: digits }]) {
        await expect.soft(chart(owner.sheet!, source), JSON.stringify(source)).rejects.toMatchObject(refusal)
      }
      // A sheet that no organization has: nothing stands beside it, not even what is its own.
      const [sheet, view] = [randomUUID(), randomUUID()]
      await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, NULL, 'Detached')", [sheet])
      await fx.db.query("INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')", [view, sheet])
      await expect.soft(chart(sheet, {}, view)).rejects.toMatchObject(refusal)
      expect((await fx.db.query('SELECT id FROM multitable_charts WHERE name = $1', [name])).rows).toEqual([])

      const id = randomUUID()
      await fx.db.query('INSERT INTO multitable_dashboards (id, name, sheet_id) VALUES ($1, $1, $2)', [id, owner.sheet])
      const nested = [{ chartId: owner.chart }]
      for (const panels of [{ 0: nested[0] }, [nested], [{ id: 'panel', metricConfig: nested }], [{ id: 'panel', filterConfig: nested }]]) {
        await expect.soft(service.updateDashboard(id, { panels } as never), JSON.stringify(panels)).rejects.toMatchObject(refusal)
      }
      expect((await fx.db.query('SELECT panels FROM multitable_dashboards WHERE id = $1', [id])).rows).toEqual([{ panels: [] }])
    })

    it('rechecks the remaining panels when deleting a chart and rolls back the deletion on refusal', async () => {
      const id = randomUUID()
      const dash = randomUUID()
      const keep = { id: 'keep', chartId: (other ? target : owner).chart }
      const panels = [{ id: 'remove', chartId: id }, keep]
      await fx.db.query("INSERT INTO multitable_charts (id, name, type, sheet_id) VALUES ($1, $1, 'bar', $2)", [id, owner.sheet])
      await fx.db.query('INSERT INTO multitable_dashboards (id, name, sheet_id, panels) VALUES ($1, $1, $2, $3)',
        [dash, owner.sheet, JSON.stringify(panels)])
      const reply = await fx.call('aAdmin', 'DELETE', `/api/multitable/sheets/${owner.sheet}/charts/${id}`)
      expect(reply.status, reply.text).toBe(refused ? 422 : 204)
      if (refused) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
      expect((await fx.db.query('SELECT id FROM multitable_charts WHERE id = $1', [id])).rows).toEqual(refused ? [{ id }] : [])
      expect((await fx.db.query('SELECT panels FROM multitable_dashboards WHERE id = $1', [dash])).rows)
        .toEqual([{ panels: refused ? panels : [keep] }])
    })

    if (strict) it('cleans up dashboards on other sheets only in the chart’s organization', async () => {
      const id = randomUUID()
      const dash = randomUUID()
      const panels = [{ id: 'remove', chartId: id }]
      await fx.db.query("INSERT INTO multitable_charts (id, name, type, sheet_id) VALUES ($1, $1, 'bar', $2)", [id, owner.sheet])
      await fx.db.query('INSERT INTO multitable_dashboards (id, name, sheet_id, panels) VALUES ($1, $1, $2, $3)',
        [dash, target.sheet, JSON.stringify(panels)])
      const reply = await fx.call('aAdmin', 'DELETE', `/api/multitable/sheets/${owner.sheet}/charts/${id}`)
      expect(reply.status, reply.text).toBe(204)
      expect((await fx.db.query('SELECT id FROM multitable_charts WHERE id = $1', [id])).rows).toEqual([])
      expect((await fx.db.query('SELECT panels FROM multitable_dashboards WHERE id = $1', [dash])).rows)
        .toEqual([{ panels: other ? panels : [] }])
    })

    it(other ? 'rechecks a trash target that lost its base' : 'restores a self-link before the record exists again', async () => {
      const recordId = randomUUID()
      const fieldId = randomUUID()
      const sheetId = other ? randomUUID() : owner.sheet!
      const foreignId = other ? randomUUID() : recordId
      if (other) {
        await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, NULL, 'Detached')", [sheetId])
        await fx.db.query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, '{}', 1)", [foreignId, sheetId])
      }
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property)
        VALUES ($1, $2, $1, 'link', $3)`, [fieldId, owner.sheet, { foreignSheetId: sheetId }])
      await fx.db.query(`INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version)
        VALUES ($1, $2, $3, 1)`, [recordId, owner.sheet, { [fieldId]: [foreignId] }])
      const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
      expect(reply.status, reply.text).toBe(refused ? 422 : 200)
      if (refused) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
      expect((await fx.db.query('SELECT 1 FROM meta_records WHERE id = $1', [recordId])).rows).toHaveLength(refused ? 0 : 1)
      expect((await fx.db.query('SELECT foreign_record_id FROM meta_links WHERE field_id = $1', [fieldId])).rows)
        .toEqual(refused ? [] : [{ foreign_record_id: foreignId }])
    })

    it.each(['outbound', 'inbound'] as const)('restores the trash row and its %s links together', async direction => {
      const recordId = randomUUID()
      const revisionId = randomUUID()
      const inbound = direction === 'inbound'
      const fieldId = inbound ? randomUUID() : await addLinkField()
      if (inbound) {
        vi.stubEnv('MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND', 'true')
        await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
          VALUES ($1, $2, $1, 'link', $3, 30)`, [fieldId, target.sheet, { foreignSheetId: owner.sheet, foreignBaseId: owner.base }])
        const neighbor = randomUUID()
        await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)',
          [neighbor, target.sheet, { [fieldId]: [recordId] }])
        await fx.db.query(`INSERT INTO meta_link_tombstones (sheet_id, field_id, record_id, foreign_record_id, reason, source_revision_id)
          VALUES ($1, $2, $3, $4, 'record_delete', $5)`, [owner.sheet, fieldId, neighbor, recordId, revisionId])
      }
      await fx.db.query(`INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version, delete_revision_id)
        VALUES ($1, $2, $3, 1, $4)`, [recordId, owner.sheet, inbound ? {} : { [fieldId]: [target.record] }, revisionId])
      const reply = await fx.call('aAdmin', 'POST', `/api/multitable/records/${recordId}/restore`)
      // The field of the restored record is refused when it points outside. A link from outside is not this record's: it stays away.
      const held = refused && !inbound
      expect(reply.status, reply.text).toBe(held ? 422 : 200)
      if (held) expect(reply.code).toBe('CROSS_ORG_REFERENCE')
      expect((await fx.db.query('SELECT 1 FROM meta_records WHERE id = $1', [recordId])).rows).toHaveLength(held ? 0 : 1)
      expect((await fx.db.query('SELECT 1 FROM meta_records_trash WHERE record_id = $1', [recordId])).rows).toHaveLength(held ? 1 : 0)
      expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toHaveLength(refused ? 0 : 1)
    })

    it.each(['cell', 'edge'] as const)('a field comes back with the %s this organization can have', async captured => {
      // One of the linked records was deleted after the field.
      const linked = [target.record!, await addDeletedRecord(target.sheet)]
      const { fieldId, reply } = await undeleteLinkField(captured === 'cell' ? { cell: linked } : { edges: [target.record!] })
      expect(reply.status, reply.text).toBe(200)
      expect((await fx.db.query('SELECT 1 FROM meta_fields WHERE id = $1', [fieldId])).rows).toHaveLength(1)
      expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows)
        .toHaveLength(!refused && captured === 'edge' ? 1 : 0)
      expect((await fx.db.query('SELECT data -> $2::text AS cell FROM meta_records WHERE id = $1', [owner.record, fieldId])).rows)
        .toEqual([{ cell: captured === 'edge' ? null : refused ? [] : linked }])
    })

    it.each([true, false])('restores a batch only after checking its links (allOrNothing=%s)', async allOrNothing => {
      const fieldId = await addLinkField('foreignSheetId', strict ? fx.objects.mover.ids : target)
      // Other cells of both records name a record that is gone, and one whose sheet is gone too. The restore leaves them alone.
      const kept = {
        [await addLinkField('foreignSheetId', fx.objects.mover.ids)]: [randomUUID()],
        [await addLinkField('foreignSheetId', { sheet: randomUUID() })]: [randomUUID()],
      }
      await checkResponse(async linkedId => {
        const recordIds = [randomUUID(), randomUUID()].sort()
        for (const [index, recordId] of recordIds.entries()) {
          await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 2)', [recordId, owner.sheet, kept])
          const snapshot = index === 0 ? { [owner.field!]: 'previous' } : { [fieldId]: [linkedId] }
          await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot)
            VALUES ($1, $2, 1, 'create', 'rest', $3, '{}', $4), ($1, $2, 2, 'update', 'rest', $3, '{}', $5)`,
          [owner.sheet, recordId, Object.keys(snapshot), { ...kept, ...snapshot }, kept])
        }
        const path = `/api/multitable/sheets/${owner.sheet}/restore-batch`
        const body = { targetVersion: 1, recordIds }
        const preview = await fx.call('aAdmin', 'POST', `${path}-preview`, { body })
        expect(preview.status, preview.text).toBe(200)
        const reply = await fx.call('aAdmin', 'POST', `${path}-execute`, {
          body: { ...body, allOrNothing, expectedVersions: Object.fromEntries(recordIds.map(id => [id, 2])), previewIdentity: preview.data.data.previewIdentity },
        })
        expect((await fx.db.query('SELECT version FROM meta_records WHERE id = ANY($1)', [recordIds])).rows)
          .toEqual([{ version: refused ? 2 : 3 }, { version: refused ? 2 : 3 }])
        if (refused && allOrNothing) expect(reply.code).toBe('BATCH_RESTORE_BLOCKED')
        return reply
      }, target.record!, refused ? (allOrNothing ? 409 : 422) : 200)
      expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toHaveLength(refused ? 0 : 1)
    })

    it.each(['checkpoint', 'archive'] as const)('checks the projected links of a %s recovery before committing', async source => {
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      vi.stubEnv('MULTITABLE_HISTORY_CONTIGUITY_STRICT', 'true')
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
      const { applyExactAnchorRecovery, applyMaterializedExactArchiveRecoverySyncInternal } =
        await import('../../src/multitable/exact-anchor-recovery-execute')
      const { seedVerifiedArchive } = await import('../utils/recovery-archive-verified-fixture')
      const archive = source === 'archive' ? await seedVerifiedArchive({
        prefix: 'refs', label: 'links', query: fx.db.query.bind(fx.db), transaction: inTransaction, orgId: fx.orgs.a,
      }) : null
      const actorId = fx.users.aAdmin
      const sheetId = archive?.sheetId ?? randomUUID()
      const fieldId = randomUUID()
      const recordId = randomUUID()
      const property = { foreignSheetId: target.sheet, foreignBaseId: target.base }
      if (!archive) await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'History')", [sheetId, owner.base])
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
        VALUES ($1, $2, 'Relation', 'link', $3, 1)`, [fieldId, sheetId, property])
      const input = {
        sheetId, actorId,
        preliminaryFullRead: async () => true,
        stabilizeAuthorization: async () => 'ready' as const,
        finalLockedFullRead: async () => true,
        evaluatePlanAuthorization: async () => true,
      }
      // The cell of a read-only link names a record that is gone. The recovery leaves it alone.
      const live = { [fieldId]: [], ...(archive ? {} : { [randomUUID()]: [randomUUID()] }) }
      if (!archive) {
        await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
          VALUES ($1, $2, 'Kept', 'link', $3, 2)`,
        [Object.keys(live).find(id => id !== fieldId), sheetId, { ...property, readOnly: true }])
        const { activateCheckpoint } = await import('../../src/multitable/history-trust-checkpoint')
        await inTransaction(query => activateCheckpoint(query, { sheetId }))
      }
      await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 2)', [recordId, sheetId, live])

      const recover = async () => {
        if (!archive) {
          const { resolveExactAnchor } = await import('../../src/multitable/exact-anchor-recovery')
          const { mintOperation, sealOperation } = await import('../../src/multitable/operation-ledger')
          const { recordRecordRevision } = await import('../../src/multitable/record-history-service')
          const anchorOperationId = await inTransaction(async query => {
            const ledger = await mintOperation(query, sheetId)
            const common = { sheetId, recordId, actorId, source: 'rest' as const, changedFieldIds: [fieldId], patch: {} }
            await recordRecordRevision(query, { ...common, version: 1, action: 'create', snapshot: { ...live, [fieldId]: [target.record] }, ledger })
            await sealOperation(query, ledger)
            await recordRecordRevision(query, { ...common, version: 2, action: 'update', snapshot: live })
            return ledger.operationId!
          })
          const preview = await resolveExactAnchor(fx.db.query.bind(fx.db), {
            sheetId, actorId, request: { kind: 'exact-anchor', anchorOperationId }, mode: 'revert', evaluateFullReadAccess: input.preliminaryFullRead,
          })
          if (!preview.ok) throw new Error(preview.reason)
          return applyExactAnchorRecovery(inTransaction, { ...input, token: preview.token })
        }

        const { compileRecoveryArchiveSyncPlan } = await import('../../src/multitable/recovery-archive-sync-plan')
        const { hashAnchorRecoveryScope, hashExactAnchorLiveSet, hashExactAnchorSchema, hashRecoveryAuthorizationScope,
          mintExactArchiveRecoveryIdentity } = await import('../../src/multitable/restore-preview-identity')
        const { workspaceId, baseId, generationId, rootHash, sourceVectorHash, keyId, anchorOperationId, anchorSeq, checkpointId } = archive
        const archived = { recordId, exists: true, version: 1, data: live }
        const claim = {
          sheetId, actorId, scopeKind: 'whole_sheet' as const, scopeHash: hashAnchorRecoveryScope([archived]),
          archiveGenerationId: generationId, archiveRootHash: rootHash,
        }
        const selection = { workspaceId, baseId, selectedRecordIds: [], selectedFieldIds: [] }
        const plan = compileRecoveryArchiveSyncPlan({ ...claim, ...selection, recoveryMode: 'revert', sourceVectorHash, keyId })
        const token = mintExactArchiveRecoveryIdentity({
          ...claim, mode: 'revert', anchorOperationId, anchorSeq, checkpointId,
          liveSetHash: hashExactAnchorLiveSet([{ recordId, version: 2 }], []),
          schemaHash: hashExactAnchorSchema([{ id: fieldId, type: 'link', property }]),
          authorizedScopeHash: hashRecoveryAuthorizationScope({ sheetId, actorId }),
          archiveSourceVectorHash: sourceVectorHash, archiveKeyId: keyId, archivePlanHash: plan.planHash,
        }, '10m')
        // The archive's link section supersedes the empty cell stored in record JSON.
        return applyMaterializedExactArchiveRecoverySyncInternal(inTransaction, { ...input, token }, {
          ...selection, targetRecords: new Map([[recordId, archived]]), auditedReplayHorizonMs: 0,
          targetLinks: [{ fieldId, recordId, foreignRecordId: target.record! }],
        })
      }
      const result = await recover()
      expect(result).toMatchObject(refused ? { ok: false, reason: 'cross-org-reference' } : { ok: true, applied: { reverts: 1 } })
      if (!result.ok) {
        const { mapApplyRefusal } = await import('../../src/multitable/exact-anchor-recovery-route')
        expect(mapApplyRefusal(result.reason)).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
      }
      expect((await fx.db.query('SELECT data, version FROM meta_records WHERE id = $1', [recordId])).rows)
        .toEqual([{ data: refused ? live : { ...live, [fieldId]: [target.record] }, version: refused ? 2 : 3 }])
      expect((await fx.db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [fieldId])).rows).toHaveLength(refused ? 0 : 1)
      expect((await fx.db.query('SELECT 1 FROM meta_recovery_token_burns WHERE sheet_id = $1', [sheetId])).rows).toHaveLength(refused ? 0 : 1)
    })

    /** Everything else the view stores names the field of its own sheet: what decides is this column alone. */
    it.each([
      { column: 'sort_info', path: 'rules[*].fieldId', setting: 'sortInfo', naming: (id: string) => ({ rules: [{ fieldId: id, desc: true }] }) },
      { column: 'group_info', path: 'fieldIds[*]', setting: 'groupInfo', naming: (id: string) => ({ fieldIds: [id] }) },
      { column: 'group_info', path: 'fieldId', setting: 'groupInfo', naming: (id: string) => ({ fieldId: id }) },
    ])('checks the field that only $column $path of a shared view names', async ({ column, setting, naming }) => {
      const [sheetId, fieldId, second] = [randomUUID(), randomUUID(), randomUUID()]
      await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, owner.base])
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $3, $1, 'string'), ($2, $3, $2, 'string')", [fieldId, second, sheetId])
      const own = {
        filterInfo: { conditions: [{ fieldId, operator: 'is', value: 'x' }] }, sortInfo: { rules: [{ fieldId }] }, groupInfo: { fieldIds: [fieldId] },
        hiddenFieldIds: [fieldId], config: { aggregations: { [fieldId]: 'count' } },
      }
      const create = (name: string, named: string) =>
        fx.call('aAdmin', 'POST', '/api/multitable/views', { body: { sheetId, name, ...own, [setting]: naming(named) } })
      const patch = (named: string) => fx.call('aAdmin', 'PATCH', `/api/multitable/views/${viewId}`, { body: { [setting]: naming(named) } })
      const stored = async (idOrName: string) => (await fx.db.query(
        'SELECT filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE $1 IN (id, name)', [idOrName])).rows
      const revisions = async (id: string) => (await fx.db.query('SELECT action FROM meta_config_revisions WHERE entity_id = $1', [id])).rowCount
      const made = await create(randomUUID(), fieldId)
      expect(made.status, made.text).toBe(201)
      const viewId: string = made.data.data.view.id
      const before = await stored(viewId)
      expect(before).toMatchObject([{ [column]: naming(fieldId) }])

      const refusals: string[] = []
      for (const id of refused ? [target.field!, randomUUID()] : [target.field!]) {
        const about = `${id === target.field ? 'target field' : 'unknown field'} ${id}`
        const created = randomUUID()
        const posted = await create(created, id)
        expect.soft([posted.status, posted.code], `create with ${about}: ${posted.text}`).toEqual(refused ? [422, 'CROSS_ORG_REFERENCE'] : [201, undefined])
        expect.soft(await stored(created), `created with ${about}`).toEqual(refused ? [] : [{ ...before[0], [column]: naming(id) }])
        const known = await revisions(viewId)
        const patched = await patch(id)
        expect.soft([patched.status, patched.code], `patch to ${about}: ${patched.text}`).toEqual(refused ? [422, 'CROSS_ORG_REFERENCE'] : [200, undefined])
        expect.soft(await stored(viewId), `patched to ${about}`).toEqual(refused ? before : [{ ...before[0], [column]: naming(id) }])
        expect.soft(await revisions(viewId)).toBe(refused ? known : known! + 1)
        if (refused) refusals.push(posted.text, patched.text)
      }
      // A foreign id and an unknown one are refused in the same words.
      if (refused) expect.soft(new Set(refusals).size, refusals.join()).toBe(1)
      const saved = await patch(second)
      expect(saved.status, saved.text).toBe(200)
      expect(await stored(viewId)).toEqual([{ ...before[0], [column]: naming(second) }])
    })

    it('hides rows by people of the organization only, in a saved rule, a restored one and a copied one', async () => {
      vi.stubEnv('MULTITABLE_ENABLE_SHEET_CONFIG_REVERT', 'true')
      const [sheetId, people, gone] = [randomUUID(), randomUUID(), randomUUID()]
      const sheet = `/api/multitable/sheets/${sheetId}`
      const person = fx.users[other ? 'bMember' : 'aMember']
      await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, owner.base])
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $1, 'person')", [people, sheetId])
      const rulesFor = (value: unknown) => [{ id: 'hide', fieldId: people, operator: 'hasAny', value, effect: 'deny_read' }]
      const stored = async () => (await fx.db.query('SELECT conditional_read_rules AS rules FROM meta_sheets WHERE id = $1', [sheetId])).rows[0].rules
      const store = (value: unknown) => fx.db.query('UPDATE meta_sheets SET conditional_read_rules = $2::jsonb WHERE id = $1', [sheetId, JSON.stringify(rulesFor(value))])
      const save = (value: unknown) => fx.call('aAdmin', 'PUT', `${sheet}/conditional-rules`, { body: { rules: rulesFor(value) } })
      const restore = async (value: unknown) => {
        const { rows: [{ id: revisionId }] } = await fx.db.query(`INSERT INTO meta_config_revisions
          (sheet_id, entity_type, entity_id, action, before, after, changed_keys, batch_id, actor_id)
          VALUES ($1, 'sheet_config', $1, 'update', $2, '{"conditionalReadRules":[]}', ARRAY['conditionalReadRules'], gen_random_uuid(), $3) RETURNING id`,
        [sheetId, { conditionalReadRules: rulesFor(value) }, fx.users.aAdmin])
        const preview = await fx.call('aAdmin', 'POST', `${sheet}/config-restore-preview`, { body: { revisionId } })
        expect(preview.status, preview.text).toBe(200)
        return fx.call('aAdmin', 'POST', `${sheet}/config-restore-execute`, { body: { revisionId, previewToken: preview.data.data.previewToken } })
      }
      const copy = (name: string) => fx.call('aAdmin', 'POST', `${sheet}/copy`, { body: { name, withData: false, permissionMode: 'inherit' } })
      const answer = ({ status, code }: { status: number; code?: string }) => [status < 300 ? 200 : status, code]
      const refusal = [422, 'PRINCIPAL_NOT_IN_ORG']
      const known = refused ? refusal : [200, undefined]
      await store([])
      const saved = await save([person, fx.users.aAdmin])
      expect.soft(answer(saved), saved.text).toEqual(known)
      expect.soft(await stored()).toEqual(rulesFor(refused ? [] : [person, fx.users.aAdmin]))
      const unknown = await save([gone])
      expect.soft(answer(unknown), unknown.text).toEqual(strict ? refusal : [200, undefined])
      if (refused) expect.soft(saved.text).toBe(unknown.text)
      // What a rule names already may stay when it is gone, and never when it is there and another organization's.
      for (const [value, expected] of [[[person], known], [[gone], [200, undefined]], [gone, [200, undefined]]] as const) {
        await store(value)
        const again = await save(value)
        expect.soft(answer(again), `saved again: ${again.text}`).toEqual(expected)
        await store([])
        const back = await restore(value)
        expect.soft(answer(back), `restored: ${back.text}`).toEqual(expected)
        expect.soft(await stored()).toEqual(rulesFor(expected[0] === 200 ? value : []))
        await store(value)
        const name = randomUUID()
        const copied = await copy(name)
        expect.soft(answer(copied), `copied: ${copied.text}`).toEqual(expected)
        expect.soft((await fx.db.query('SELECT 1 FROM meta_sheets WHERE name = $1', [name])).rowCount).toBe(expected[0] === 200 ? 1 : 0)
      }
    })

    it('resolves shared and personal view settings only against fields of the selected sheet', async () => {
      vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'true')
      const sheetId = randomUUID()
      const fieldId = randomUUID()
      const name = randomUUID()
      let viewId = ''
      const recordId = randomUUID()
      const outside = strict ? [target.field!] : [target.field!, randomUUID()]
      await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheetId, owner.base])
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $1, 'string')", [fieldId, sheetId])
      await fx.db.query('INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3)', [recordId, sheetId, { [fieldId]: 'local' }])
      if (refused) {
        const views = '/api/multitable/views'
        const body = { sheetId, name }
        const refusal = { status: 422, code: 'CROSS_ORG_REFERENCE' }
        for (const id of [target.field!, randomUUID()]) {
          const create = await fx.call('aAdmin', 'POST', views, { body: { ...body, config: { aggregations: { [id]: 'count' } } } })
          expect(create, create.text).toMatchObject(refusal)
          expect((await fx.db.query('SELECT 1 FROM meta_views WHERE name = $1', [name])).rowCount).toBe(0)
        }
        const made = await fx.call('aAdmin', 'POST', views, { body })
        expect(made.status, made.text).toBe(201)
        viewId = made.data.data.view.id
        for (const id of [target.field!, randomUUID()]) {
          const patch = await fx.call('aAdmin', 'PATCH', `${views}/${viewId}`, { body: { hiddenFieldIds: [id] } })
          expect(patch, patch.text).toMatchObject(refusal)
          const personal = await fx.call('aAdmin', 'PUT', `${views}/${viewId}/personal-config`, { body: { config: { fieldOrder: [id] } } })
          expect(personal, personal.text).toMatchObject(refusal)
          const rules = await fx.call('aAdmin', 'PUT', `/api/multitable/sheets/${sheetId}/conditional-rules`, {
            body: { rules: [{ id: 'hide', fieldId: id, operator: 'isEmpty', effect: 'deny_read' }] },
          })
          expect(rules, rules.text).toMatchObject(refusal)
        }
        for (const foreignBaseId of [target.base!, randomUUID()]) {
          const patch = await fx.call('aAdmin', 'PATCH', `${views}/${viewId}`, { body: { config: { source: { foreignBaseId } } } })
          expect(patch, patch.text).toMatchObject(refusal)
        }
        for (const group of [fx.targets.group, randomUUID()]) {
          const share = await fx.call('aAdmin', 'PATCH', `/api/multitable/sheets/${sheetId}/views/${viewId}/form-share`, {
            body: { accessMode: 'dingtalk', allowedMemberGroupIds: [group] },
          })
          expect(share, share.text).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
        }
        const stored = async () => (await fx.db.query(
          "SELECT hidden_field_ids, config->'publicForm' AS form, config->'source' AS source FROM meta_views WHERE id = $1", [viewId])).rows
        expect(await stored()).toEqual([{ hidden_field_ids: [], form: null, source: null }])
        const local = { foreignBaseId: owner.base }
        expect((await fx.call('aAdmin', 'PATCH', `${views}/${viewId}`, { body: { config: { source: local } } })).status).toBe(200)
        expect(await stored()).toEqual([{ hidden_field_ids: [], form: null, source: local }])
        expect((await fx.db.query('SELECT 1 FROM meta_view_personal_configs WHERE view_id = $1', [viewId])).rowCount).toBe(0)
        expect((await fx.db.query("SELECT COALESCE(conditional_read_rules, '[]') AS rules FROM meta_sheets WHERE id = $1", [sheetId])).rows).toEqual([{ rules: [] }])
        return
      }
      const settings = {
        filterInfo: { conditions: outside.map(id => ({ fieldId: id, operator: 'is', value: 'excluded' })) },
        sortInfo: { rules: outside.map(id => ({ fieldId: id })) },
        hiddenFieldIds: outside,
      }
      const create = await fx.call('aAdmin', 'POST', '/api/multitable/views', {
        body: { sheetId, name, ...settings,
          config: { aggregations: { [fieldId]: 'count', [target.field!]: 'count' } } },
      })
      expect(create.status, create.text).toBe(201)
      viewId = create.data.data.view.id
      const params = `sheetId=${sheetId}&viewId=${viewId}`
      const grid = await fx.call('aAdmin', 'GET', `/api/multitable/view?${params}`)
      expect(grid.status, grid.text).toBe(200)
      expect(grid.data.data.meta).toMatchObject({ ignoredFilterFieldIds: outside, ignoredSortFieldIds: outside })
      expect(grid.data.data.rows).toMatchObject([{ id: recordId, data: { [fieldId]: 'local' } }])
      const aggregate = await fx.call('aAdmin', 'GET', `/api/multitable/sheets/${sheetId}/view-aggregate?viewId=${viewId}`)
      expect(aggregate.status, aggregate.text).toBe(200)
      expect(aggregate.data.data.aggregates).toEqual({ [fieldId]: { fn: 'count', value: 1 } })

      const personal = await fx.call('aAdmin', 'PUT', `/api/multitable/views/${viewId}/personal-config`, {
        body: { config: { ...settings, groupInfo: { fieldIds: outside }, fieldOrder: [...outside, fieldId] } },
      })
      expect(personal.status, personal.text).toBe(200)
      const context = await fx.call('aAdmin', 'GET', `/api/multitable/context?${params}`)
      expect(context.status, context.text).toBe(200)
      expect(context.data.data.personalOverrideViewIds).toContain(viewId)
      expect(context.data.data.views[0].filterInfo.conditions).toEqual(outside.map(id => ({ fieldId: id, operator: 'is' })))
      expect(context.data.data.fieldPermissions).toEqual({ [fieldId]: expect.objectContaining({ visible: true }) })
    })
  })
})
