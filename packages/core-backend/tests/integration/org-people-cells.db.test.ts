import { randomUUID } from 'node:crypto'
import express from 'express'
import supertest from 'supertest'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObjectOrgQuery } from '../../src/org/object-org'
import type { XlsxModule } from '../../src/multitable/xlsx-service'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.runIf(baseUrl)('people in cells and field settings as a platform administrator', () => {
  let fx: MultiOrgFixture
  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    await fx.moveMover()
  }, 600_000)
  beforeEach(() => { mode.strict = true })
  afterEach(() => { vi.unstubAllEnvs() })
  afterAll(async () => { await fx?.close() }, 120_000)

  const request = (method: string, path: string, body?: unknown) =>
    fx.call('aAdmin', method, '/api/multitable' + path, { body })
  function ok(reply: Reply) {
    expect(reply.status, reply.text).toBeGreaterThanOrEqual(200)
    expect(reply.status, reply.text).toBeLessThan(300)
    return reply.data.data
  }
  function refused(reply: Reply) {
    expect(reply.status, reply.text).toBe(422)
    expect(reply.data).toEqual({ ok: false, error: {
      code: 'PRINCIPAL_NOT_IN_ORG', message: 'A person or member group named here does not belong to this organization',
    } })
  }
  async function transaction<T>(run: (query: ObjectOrgQuery) => Promise<T>): Promise<T> {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    return poolManager.get().transaction(({ query }) => run(query))
  }
  async function makeSheet() {
    const baseId = fx.objects.a.ids.base!
    const sheetId = 'sheet_' + randomUUID()
    const personId = 'fld_' + randomUUID()
    const textId = 'fld_' + randomUUID()
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$1)', [sheetId, baseId])
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
      ($1,$2,'Person','person','{"limitSingleRecord":false}',1), ($3,$2,'Title','string','{}',2)`, [personId, sheetId, textId])
    return { baseId, sheetId, personId, textId }
  }
  async function seedRecord(sheetId: string, data: Record<string, unknown>) {
    const id = 'rec_' + randomUUID()
    await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3,1)', [id, sheetId, data])
    return id
  }
  const recordData = async (id: string) => (await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [id])).rows[0]?.data

  // Somebody who left (`moved`) cannot be named again, but stays where a value of this organization is copied or restored.
  const people = [
    { strict: true, who: 'bMember', rejected: true, stays: false },
    { strict: true, who: 'moved', rejected: true, stays: true },
    { strict: true, who: 'aMember', rejected: false, stays: true },
    { strict: false, who: 'bMember', rejected: false, stays: true },
  ] as const

  describe.each(people)('record writes, strict=$strict person=$who', ({ strict, who, rejected, stays }) => {
    beforeEach(() => { mode.strict = strict })
    const check = (reply: Reply) => rejected ? refused(reply) : ok(reply)

    it.each(['create', 'patch', 'form create', 'form edit', 'duplicate'])('checks %s', async kind => {
      const { sheetId, personId } = await makeSheet()
      const data = { [personId]: [fx.users[who]] }
      const duplicate = kind === 'duplicate'
      const edit = kind === 'patch' || kind === 'form edit'
      const recordId = edit || duplicate ? await seedRecord(sheetId, duplicate ? data : {}) : undefined
      const viewId = randomUUID()
      if (kind.startsWith('form')) {
        await fx.db.query("INSERT INTO meta_views (id,sheet_id,name,type) VALUES ($1,$2,$1,'form')", [viewId, sheetId])
      }
      const route = kind.startsWith('form') ? `/views/${viewId}/submit` : duplicate ? `/records/${recordId}/duplicate`
        : edit ? `/records/${recordId}` : '/records'
      check(await request(kind === 'patch' ? 'PATCH' : 'POST', route, { sheetId, recordId, data }))
      const rows = await fx.db.query('SELECT data FROM meta_records WHERE sheet_id = $1 AND id IS DISTINCT FROM $2',
        [sheetId, duplicate ? recordId : null])
      expect(rows.rows).toEqual(rejected ? (edit ? [{ data: {} }] : []) : [{ data }])
    })

    it('checks a submitted person prefill and accepts the current administrator', async () => {
      const { sheetId, personId } = await makeSheet()
      const viewId = randomUUID()
      await fx.db.query("INSERT INTO meta_views (id,sheet_id,name,type) VALUES ($1,$2,$1,'form')", [viewId, sheetId])
      const submit = (id: string) => request('POST', '/views/' + viewId + '/submit', { data: { [personId]: [id] } })
      const named = fx.users[who]
      await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, { defaultValue: [named] }])
      check(await submit(named))
      await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, { defaultMode: 'requester' }])
      ok(await submit(fx.users.aAdmin))
      const rows = await fx.db.query('SELECT data -> $2::text ->> 0 AS uid FROM meta_records WHERE sheet_id = $1', [sheetId, personId])
      expect(rows.rows.map(row => row.uid).sort()).toEqual(rejected ? [fx.users.aAdmin] : [fx.users.aAdmin, named].sort())
    })

    it('checks the User ID when duplicating a row of the People sheet', async () => {
      const sheetId = ok(await request('POST', '/person-fields/prepare', { sheetId: fx.objects.mover.ids.sheet })).targetSheet.id
      const field = await fx.db.query("SELECT id FROM meta_fields WHERE sheet_id = $1 AND name = 'User ID'", [sheetId])
      const data = { [field.rows[0].id]: fx.users[who] }
      const id = await seedRecord(sheetId, data)
      const count = async () => (await fx.db.query('SELECT 1 FROM meta_records WHERE sheet_id = $1', [sheetId])).rowCount!
      const before = await count()
      check(await request('POST', '/records/' + id + '/duplicate', { sheetId }))
      expect(await count()).toBe(before + (rejected ? 0 : 1))
    })

    it.each([true, false])('checks the batch before the first write (partialSuccess=%s)', async partialSuccess => {
      const { sheetId, textId, personId } = await makeSheet()
      const first = await seedRecord(sheetId, {})
      const last = await seedRecord(sheetId, {})
      const value = [fx.users[who]]
      check(await request('POST', '/patch', { sheetId, partialSuccess, changes: [
        { recordId: first, fieldId: textId, value: 'Changed' },
        { recordId: last, fieldId: personId, value },
      ] }))
      expect(await recordData(first)).toEqual(rejected ? {} : { [textId]: 'Changed' })
      expect(await recordData(last)).toEqual(rejected ? {} : { [personId]: value })
    })

    it('checks copied records under the new sheet and rolls back the sheet on refusal', async () => {
      const { sheetId, personId } = await makeSheet()
      await seedRecord(sheetId, { [personId]: [fx.users.aAdmin] })
      await seedRecord(sheetId, { [personId]: [fx.users[who]] })
      const reply = await request('POST', `/sheets/${sheetId}/copy`, { withData: true, permissionMode: 'inherit' })
      if (stays) ok(reply)
      else refused(reply)
      const copies = await fx.db.query(`SELECT r.data -> f.id AS value FROM meta_sheets s
        LEFT JOIN meta_fields f ON f.sheet_id = s.id AND f.type = 'person'
        LEFT JOIN meta_records r ON r.sheet_id = s.id WHERE s.copied_from_sheet_id = $1`, [sheetId])
      expect(copies.rows.map(row => row.value[0]).sort()).toEqual(stays ? [fx.users.aAdmin, fx.users[who]].sort() : [])
    })

    it('checks a complete bin snapshot and retains the trash row on refusal', async () => {
      const { sheetId, personId } = await makeSheet()
      const id = randomUUID()
      const data = { [personId]: [fx.users[who]] }
      await fx.db.query('INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version) VALUES ($1,$2,$3,1)', [id, sheetId, data])
      const reply = await request('POST', `/records/${id}/restore`)
      if (stays) ok(reply)
      else refused(reply)
      expect(await recordData(id)).toEqual(stays ? data : undefined)
      expect((await fx.db.query('SELECT 1 FROM meta_records_trash WHERE record_id = $1', [id])).rowCount).toBe(stays ? 0 : 1)
    })

    it.each([true, false])('keeps a retained person in an edit, also with an option the route does not know (partialSuccess=%s)', async partialSuccess => {
      const { sheetId, personId } = await makeSheet()
      const value = [fx.users[who], fx.users.aAdmin]
      const ids = [await seedRecord(sheetId, { [personId]: [fx.users[who]] }), await seedRecord(sheetId, { [personId]: [fx.users[who]] })]
      const changes = ids.map(recordId => ({ recordId, fieldId: personId, value }))
      ok(await request('POST', '/patch', { sheetId, partialSuccess, replayPersonCell: true, changes }))
      for (const id of ids) expect(await recordData(id)).toEqual({ [personId]: value })
    })
  })

  it.each(['PATCH', 'POST'])('checks additions per cell on %s, including a person removed and added again', async method => {
    const { sheetId, textId, personId } = await makeSheet()
    const old = fx.users.bMember
    const local = fx.users.aMember
    const recordId = await seedRecord(sheetId, { [personId]: [old] })
    const change = (fieldId: string, value: unknown) => method === 'PATCH'
      ? request(method, '/records/' + recordId, { sheetId, data: { [fieldId]: value } })
      : request(method, '/patch', { sheetId, changes: [{ recordId, fieldId, value }] })
    ok(await change(textId, 'New title'))
    ok(await change(personId, [local, old]))
    refused(await change(personId, [local, old, fx.users.bAdmin]))
    ok(await change(personId, [local]))
    refused(await change(personId, [local, old]))
    expect(await recordData(recordId)).toEqual({ [textId]: 'New title', [personId]: [local] })
  })

  it('preserves a partial patch validation failure for a local member outside the restriction group', async () => {
    const { sheetId, personId } = await makeSheet()
    const id = await seedRecord(sheetId, {})
    const group = await memberGroup(fx.orgs.a)
    await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, { restrictToMemberGroupIds: [group] }])
    const reply = await request('POST', '/patch', { sheetId, partialSuccess: true, changes: [
      { recordId: id, fieldId: personId, value: [fx.users.aMember] },
    ] })
    expect(ok(reply).failed).toMatchObject([{ recordId: id, code: 'VALIDATION_ERROR' }])
    expect(await recordData(id)).toEqual({})
  })

  it('answers alike for an inactive membership and an unknown id', async () => {
    const { sheetId, personId } = await makeSheet()
    await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [fx.users.moved])
    for (const id of [fx.users.moved, randomUUID()]) {
      refused(await request('POST', '/records', { sheetId, data: { [personId]: [id] } }))
    }
    expect((await fx.db.query('SELECT 1 FROM meta_records WHERE sheet_id = $1', [sheetId])).rowCount).toBe(0)
  })

  it('lets a replay name who left or is unknown, and asks the roster only about those who are here', async () => {
    const { assertPersonCells, PersonFieldRestrictionError } = await import('../../src/multitable/person-cell-wall')
    const { sheetId, personId } = await makeSheet()
    const { moved, aMember, bMember } = fx.users
    const cell = (...ids: string[]) => ({ [personId]: ids })
    const replay = (...ids: string[]) => ({ data: cell(...ids), stored: cell(...ids) })
    const check = (...writes: Parameters<typeof assertPersonCells>[2]) =>
      assertPersonCells(fx.db.query.bind(fx.db), sheetId, writes, [{ id: personId, type: 'person' }], async () => new Set([aMember]))
    const refusal = { code: 'PRINCIPAL_NOT_IN_ORG' }
    await check(replay(moved, randomUUID(), aMember))
    await expect(check(replay(moved, fx.users.aAdmin))).rejects.toBeInstanceOf(PersonFieldRestrictionError)
    await expect(check(replay(moved, bMember))).rejects.toMatchObject(refusal)
    // Only what the cell itself held before.
    await expect(check({ data: cell(moved, aMember), stored: cell(aMember) })).rejects.toMatchObject(refusal)
    await expect(check(replay(moved), { data: cell(moved) })).rejects.toMatchObject(refusal)
  })

  it('checks one distinct person once for 200 records', async () => {
    const { sheetId, personId } = await makeSheet()
    const ids = Array.from({ length: 200 }, () => randomUUID())
    await fx.db.query(`INSERT INTO meta_records (id,sheet_id,data,version) SELECT id,$1,'{}',1 FROM unnest($2::text[]) id`, [sheetId, ids])
    const user = fx.users.aMember
    const spy = vi.spyOn(Client.prototype, 'query')
    try {
      const changes = ids.map(recordId => ({ recordId, fieldId: personId, value: [user] }))
      expect(ok(await request('POST', '/patch', { sheetId, changes })).updated).toHaveLength(200)
      const checks = spy.mock.calls.flatMap(([input]: readonly unknown[]) => {
        if (!input || typeof input !== 'object' || !('text' in input) || !('values' in input)) return []
        return String(input.text).includes('SELECT uo.user_id AS id FROM user_orgs uo') ? [input.values] : []
      })
      expect(checks).toEqual([[[user], sheetId]])
    } finally { spy.mockRestore() }
  }, 60_000)

  it('syncs the People sheet from the base organization and keeps compatibility mode global', async () => {
    const prepare = async () => ok(await request('POST', '/person-fields/prepare', { sheetId: fx.objects.a.ids.sheet })).targetSheet.id
    const people = async (sheet: string) => (await fx.db.query(`SELECT data ->> f.id AS uid FROM meta_records r
      JOIN meta_fields f ON r.sheet_id = f.sheet_id AND f.name = 'User ID' WHERE r.sheet_id = $1`, [sheet])).rows.map(row => row.uid)
    const sheet = await prepare()
    expect(await people(sheet)).toContain(fx.users.aMember)
    expect(await people(sheet)).not.toContain(fx.users.bMember)
    mode.strict = false
    expect(await people(await prepare())).toContain(fx.users.bMember)
  })

  it('keeps person fields out of batch-push result columns', async () => {
    const { sheetId, personId } = await makeSheet()
    const reply = await request('PUT', `/sheets/${sheetId}/batch-result-config`, { version: 0, fields: [{ id: personId, required: false }] })
    expect(reply, reply.text).toMatchObject({ status: 400, code: 'BATCH_RESULT_FIELD_INVALID' })
  })

  it.each(people)('checks a mapped XLSX person before importing any row, strict=$strict person=$who', async ({ strict, who, rejected }) => {
    mode.strict = strict
    const { sheetId, personId, textId } = await makeSheet()
    const { buildXlsxBuffer } = await import('../../src/multitable/xlsx-service')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const xlsx = await import('xlsx') as unknown as XlsxModule
    const app = express()
    app.use((req, _res, next) => {
      Object.assign(req, { authenticatedTenantId: fx.orgs.a, user: { id: fx.users.aAdmin, roles: ['admin'], perms: ['multitable:read', 'multitable:write'] } })
      next()
    })
    app.use(univerMetaRouter())
    const file = buildXlsxBuffer(xlsx, { sheetName: 'Rows', headers: ['Title', 'Person'], rows: [['first', ''], ['second', fx.users[who]]] })
    const reply = await supertest(app).post(`/sheets/${sheetId}/import-xlsx`)
      .field('mapping', JSON.stringify({ 0: textId, 1: personId })).attach('file', file, 'rows.xlsx')
    if (rejected) {
      expect(reply.status, reply.text).toBe(422)
      expect(reply.body.error.code).toBe('PRINCIPAL_NOT_IN_ORG')
    } else {
      // XLSX supplies a scalar. The existing array validator rejects that row and imports the blank one.
      expect(reply.status, reply.text).toBe(200)
      expect(reply.body.data).toMatchObject({ attempted: 2, imported: 1, failed: 1 })
    }
    expect((await fx.db.query('SELECT 1 FROM meta_records WHERE sheet_id = $1', [sheetId])).rowCount).toBe(rejected ? 0 : 1)
  })

  it.each(['create_record', 'update_record'] as const)('checks automation %s before the record and revision are written', async type => {
    const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { PrincipalNotInOrgError } = await import('../../src/org/principal-wall')
    const executor = new AutomationExecutor({
      eventBus: new EventBus(),
      queryFn: (sql, params) => fx.db.query(sql, params),
      transaction: handler => transaction(query => handler({ query })),
    })
    const { sheetId, personId } = await makeSheet()
    const recordId = await seedRecord(sheetId, {})
    const actorId = fx.users.aAdmin
    const write = (userId: string) => {
      const data = { [personId]: [userId] }
      return executor.runSingleAction({ type, config: type === 'create_record' ? { data } : { fields: data } }, {
        executionId: randomUUID(), sheetId, ruleId: fx.objects.a.ids.rule!, recordId,
        actorId, ruleCreatedBy: actorId, recordData: {}, triggerEvent: {},
      })
    }
    expect(await write(fx.users.bMember)).toMatchObject({ status: 'failed', error: new PrincipalNotInOrgError().message })
    expect((await fx.db.query('SELECT data, version FROM meta_records WHERE sheet_id = $1', [sheetId])).rows)
      .toEqual([{ data: {}, version: 1 }])
    expect((await fx.db.query('SELECT 1 FROM meta_record_revisions WHERE sheet_id = $1', [sheetId])).rows).toHaveLength(0)
    for (const user of ['aMember', 'bMember'] as const) {
      mode.strict = user === 'aMember'
      const step = await write(fx.users[user])
      expect(step.status, step.error).toBe('success')
      const id = type === 'create_record' ? (step.output as { recordId: string }).recordId : recordId
      expect(await recordData(id)).toEqual({ [personId]: [fx.users[user]] })
    }
  })

  it('checks the effective field type inside the approval result writeback transaction', async () => {
    const { db } = await import('../../src/db/db')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { AutomationService } = await import('../../src/multitable/automation-service')
    const service = new AutomationService(new EventBus(), db, (sql, params) => fx.db.query(sql, params))
    const { sheetId, personId } = await makeSheet()
    const recordId = await seedRecord(sheetId, {})
    const actor = fx.users.aAdmin
    // The mapper checks for text before the transaction. The stored type at the write is authoritative.
    const write = (userId: string) => service['applyResultWritebackPatch'](sheetId, recordId, { [personId]: userId }, {
      sourceSheetId: sheetId, lockActorId: actor, chainActorId: actor, realtimeActorId: actor,
      automationDepth: 1, lockedMessage: 'locked', onMissing: 'throw',
    })
    await expect(write(fx.users.bMember)).rejects.toMatchObject({ code: 'PRINCIPAL_NOT_IN_ORG' })
    expect(await recordData(recordId)).toEqual({})
    await expect(write(fx.users.aMember)).resolves.toBe(true)
    expect(await recordData(recordId)).toEqual({ [personId]: fx.users.aMember })
    mode.strict = false
    await expect(write(fx.users.bMember)).resolves.toBe(true)
    expect(await recordData(recordId)).toEqual({ [personId]: fx.users.bMember })
  })

  describe.each(people)('record replay and plugins, strict=$strict person=$who', ({ strict, who, rejected, stays }) => {
    beforeEach(() => { mode.strict = strict })

    it.each(['create', 'patch'])('checks the plugin SDK %s inside its transaction', async kind => {
      const { createRecord, patchRecord } = await import('../../src/multitable/records')
      const { sheetId, personId } = await makeSheet()
      const data = { [personId]: [fx.users[who]] }
      const id = kind === 'patch' ? await seedRecord(sheetId, {}) : undefined
      const result = transaction(async query => id
        ? patchRecord({ query, sheetId, recordId: id, changes: data })
        : createRecord({ query, sheetId, data }))
      if (rejected) await expect(result).rejects.toMatchObject({ statusCode: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
      else await expect(result).resolves.toMatchObject({ data })
      expect((await fx.db.query('SELECT data FROM meta_records WHERE sheet_id = $1', [sheetId])).rows)
        .toEqual(rejected ? (id ? [{ data: {} }] : []) : [{ data }])
    })

    it.each(['direct', 'preview', 'atomic batch', 'partial batch'])('checks the entire person value on %s version restore', async kind => {
      const { sheetId, personId, textId } = await makeSheet()
      const batch = kind.endsWith('batch')
      const ids = (batch ? [randomUUID(), randomUUID()] : [randomUUID()]).sort()
      const personRecordId = ids[ids.length - 1]!
      const live = { [personId]: [fx.users[who]] }
      const target = { [personId]: [fx.users[who], fx.users.aAdmin] }
      for (const id of ids) {
        const data = id === personRecordId ? live : {}
        const snapshot = id === personRecordId ? target : { [textId]: 'prior' }
        await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 2)', [id, sheetId, data])
        await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action, source, changed_field_ids, patch, snapshot)
          VALUES ($1, $2, 1, 'create', 'rest', $3, '{}', $4), ($1, $2, 2, 'update', 'rest', $3, '{}', $5)`,
        [sheetId, id, Object.keys(snapshot), snapshot, data])
      }
      const path = `/sheets/${sheetId}/${batch ? 'restore-batch' : `records/${personRecordId}/restore`}`
      const previewBody = { targetVersion: 1, ...(batch ? { recordIds: ids } : {}) }
      const body = batch
        ? { ...previewBody, allOrNothing: kind === 'atomic batch', expectedVersions: Object.fromEntries(ids.map(id => [id, 2])) }
        : { ...previewBody, expectedVersion: 2 }
      const reply = kind === 'direct'
        ? await request('POST', path, body)
        : await request('POST', `${path}-execute`, {
            ...body, previewIdentity: ok(await request('POST', `${path}-preview`, previewBody)).previewIdentity,
          })
      if (stays) ok(reply)
      else refused(reply)
      expect(await recordData(personRecordId)).toEqual(stays ? target : live)
      if (batch) expect(await recordData(ids[0]!)).toEqual(stays ? { [textId]: 'prior' } : {})
    })

    it('checks the stored cells of a column that becomes a person column', async () => {
      const { sheetId, textId, personId } = await makeSheet()
      const person = fx.users[who]
      await fx.db.query("UPDATE meta_fields SET type = 'attachment' WHERE id = $1", [textId])
      await seedRecord(sheetId, { [textId]: [fx.users.aAdmin], [personId]: [person] })
      await seedRecord(sheetId, { [textId]: person })
      const reply = await request('PATCH', '/fields/' + textId, { type: 'person' })
      if (rejected) refused(reply)
      else ok(reply)
      expect((await fx.db.query('SELECT type FROM meta_fields WHERE id = $1', [textId])).rows)
        .toEqual([{ type: rejected ? 'attachment' : 'person' }])
      // A person column stays editable while a cell names somebody who left.
      ok(await request('PATCH', '/fields/' + personId, { type: 'person', name: 'Owner' }))
    })

    it('checks captured cells before undeleting a person field', async () => {
      vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
      const { sheetId } = await makeSheet()
      const recordId = await seedRecord(sheetId, {})
      const fieldId = randomUUID()
      const before = { name: fieldId, type: 'person', property: {}, order: 5 }
      const { rows } = await fx.db.query(`INSERT INTO meta_config_revisions
        (sheet_id, entity_type, entity_id, action, before, changed_keys, batch_id, actor_id)
        VALUES ($1, 'field', $2, 'delete', $3, ARRAY['name','type','property','order'], gen_random_uuid(), $4) RETURNING id`,
      [sheetId, fieldId, before, fx.users.aAdmin])
      const revisionId = rows[0].id
      await fx.db.query(`INSERT INTO meta_field_value_tombstones (sheet_id, field_id, record_id, value, reason, config_revision_id)
        VALUES ($1, $2, $3, $4, 'field_delete', $5)`, [sheetId, fieldId, recordId, JSON.stringify([fx.users[who]]), revisionId])
      const path = `/sheets/${sheetId}/config-restore`
      const { previewToken } = ok(await request('POST', `${path}-preview`, { revisionId }))
      const reply = await request('POST', `${path}-execute`, { revisionId, previewToken, confirm: 'undelete' })
      if (stays) ok(reply)
      else refused(reply)
      expect((await fx.db.query('SELECT 1 FROM meta_fields WHERE id = $1', [fieldId])).rows).toHaveLength(stays ? 1 : 0)
      expect(await recordData(recordId)).toEqual(stays ? { [fieldId]: [fx.users[who]] } : {})
    })

    it('uses the stored source type when undoing a conversion', async () => {
      vi.stubEnv('MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'true')
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      vi.stubEnv('MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA', 'false')
      const { sheetId, textId } = await makeSheet()
      const live = { [textId]: 'converted' }
      const recordId = await seedRecord(sheetId, live)
      const convertRevisionId = randomUUID()
      await fx.db.query(`INSERT INTO meta_field_retype_conversions
        (convert_revision_id, sheet_id, field_id, source_type, source_property, target_type, target_property, record_count)
        SELECT $2, sheet_id, id, 'person', '{}', type, property, 1 FROM meta_fields WHERE id = $1`, [textId, convertRevisionId])
      await fx.db.query(`INSERT INTO meta_field_value_tombstones (sheet_id, field_id, record_id, value, reason, config_revision_id)
        VALUES ($1, $2, $3, $4, 'retype_convert', $5)`,
      [sheetId, textId, recordId, { k: true, v: [fx.users[who]], post: live[textId] }, convertRevisionId])
      const reply = await request('POST', `/fields/${textId}/retype-undo`, { convertRevisionId, confirm: 'undo-field-type-convert' })
      if (stays) ok(reply)
      else refused(reply)
      expect((await fx.db.query('SELECT type FROM meta_fields WHERE id = $1', [textId])).rows)
        .toEqual([{ type: stays ? 'person' : 'string' }])
      expect(await recordData(recordId)).toEqual(stays ? { [textId]: [fx.users[who]] } : live)
    })

    it.each(['checkpoint', 'archive'])('checks projected person cells before committing %s recovery', async source => {
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
      vi.stubEnv('MULTITABLE_HISTORY_CONTIGUITY_STRICT', 'true')
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
      const { applyExactAnchorRecovery, applyMaterializedExactArchiveRecoverySyncInternal } =
        await import('../../src/multitable/exact-anchor-recovery-execute')
      const { seedVerifiedArchive } = await import('../utils/recovery-archive-verified-fixture')
      const archive = source === 'archive' ? await seedVerifiedArchive({
        prefix: 'people', label: 'cells', query: fx.db.query.bind(fx.db), transaction, orgId: fx.orgs.a,
      }) : null
      const actorId = fx.users.aAdmin
      const sheetId = archive?.sheetId ?? randomUUID()
      const fieldId = randomUUID()
      const recordId = randomUUID()
      if (!archive) await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'History')", [sheetId, fx.objects.a.ids.base])
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
        VALUES ($1, $2, 'Person', 'person', '{}', 1)`, [fieldId, sheetId])
      const input = {
        sheetId, actorId,
        preliminaryFullRead: async () => true,
        stabilizeAuthorization: async () => 'ready' as const,
        finalLockedFullRead: async () => true,
        evaluatePlanAuthorization: async () => true,
      }
      const live = { [fieldId]: [] }
      const target = { [fieldId]: [fx.users[who]] }
      if (!archive) {
        const { activateCheckpoint } = await import('../../src/multitable/history-trust-checkpoint')
        await transaction(query => activateCheckpoint(query, { sheetId }))
      }
      await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 2)', [recordId, sheetId, live])

      const recover = async () => {
        if (!archive) {
          const { resolveExactAnchor } = await import('../../src/multitable/exact-anchor-recovery')
          const { mintOperation, sealOperation } = await import('../../src/multitable/operation-ledger')
          const { recordRecordRevision } = await import('../../src/multitable/record-history-service')
          const anchorOperationId = await transaction(async query => {
            const ledger = await mintOperation(query, sheetId)
            const common = { sheetId, recordId, actorId, source: 'rest' as const, changedFieldIds: [fieldId], patch: {} }
            await recordRecordRevision(query, { ...common, version: 1, action: 'create', snapshot: target, ledger })
            await sealOperation(query, ledger)
            await recordRecordRevision(query, { ...common, version: 2, action: 'update', snapshot: live })
            return ledger.operationId!
          })
          const preview = await resolveExactAnchor(fx.db.query.bind(fx.db), {
            sheetId, actorId, request: { kind: 'exact-anchor', anchorOperationId }, mode: 'revert', evaluateFullReadAccess: input.preliminaryFullRead,
          })
          if (!preview.ok) throw new Error(preview.reason)
          return applyExactAnchorRecovery(transaction, { ...input, token: preview.token })
        }

        const { compileRecoveryArchiveSyncPlan } = await import('../../src/multitable/recovery-archive-sync-plan')
        const { hashAnchorRecoveryScope, hashExactAnchorLiveSet, hashExactAnchorSchema, hashRecoveryAuthorizationScope,
          mintExactArchiveRecoveryIdentity } = await import('../../src/multitable/restore-preview-identity')
        const { workspaceId, baseId, generationId, rootHash, sourceVectorHash, keyId, anchorOperationId, anchorSeq, checkpointId } = archive
        const archived = { recordId, exists: true, version: 1, data: target }
        const claim = {
          sheetId, actorId, scopeKind: 'whole_sheet' as const, scopeHash: hashAnchorRecoveryScope([archived]),
          archiveGenerationId: generationId, archiveRootHash: rootHash,
        }
        const selection = { workspaceId, baseId, selectedRecordIds: [], selectedFieldIds: [] }
        const plan = compileRecoveryArchiveSyncPlan({ ...claim, ...selection, recoveryMode: 'revert', sourceVectorHash, keyId })
        const token = mintExactArchiveRecoveryIdentity({
          ...claim, mode: 'revert', anchorOperationId, anchorSeq, checkpointId,
          liveSetHash: hashExactAnchorLiveSet([{ recordId, version: 2 }], []),
          schemaHash: hashExactAnchorSchema([{ id: fieldId, type: 'person', property: {} }]),
          authorizedScopeHash: hashRecoveryAuthorizationScope({ sheetId, actorId }),
          archiveSourceVectorHash: sourceVectorHash, archiveKeyId: keyId, archivePlanHash: plan.planHash,
        }, '10m')
        return applyMaterializedExactArchiveRecoverySyncInternal(transaction, { ...input, token }, {
          ...selection, targetRecords: new Map([[recordId, archived]]), auditedReplayHorizonMs: 0, targetLinks: [],
        })
      }
      const result = await recover()
      expect(result).toMatchObject(stays ? { ok: true, applied: { reverts: 1 } } : { ok: false, reason: 'principal-not-in-org' })
      if (!result.ok) {
        const { mapApplyRefusal } = await import('../../src/multitable/exact-anchor-recovery-route')
        expect(mapApplyRefusal(result.reason)).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
      }
      expect(await recordData(recordId)).toEqual(stays ? target : live)
      expect((await fx.db.query('SELECT 1 FROM meta_recovery_token_burns WHERE sheet_id = $1', [sheetId])).rows)
        .toHaveLength(stays ? 1 : 0)
    })

    it('authorizes a recovery that writes the person', async () => {
      const { resolveDatabaseRecoverySheetAuthority } = await import('../../src/multitable/recovery-authorization-stability')
      const { createRecoveryPlanAuthorization } = await import('../../src/multitable/recovery-plan-authorization')
      const { sheetId, personId, textId } = await makeSheet()
      const actorId = fx.users.aAdmin
      const recordId = await seedRecord(sheetId, {})
      const authorize = createRecoveryPlanAuthorization(sheetId,
        (query, id) => resolveDatabaseRecoverySheetAuthority(query, id, actorId, { actingOrgId: fx.orgs.a }), async () => true)
      const allowed = (patch: Record<string, unknown>) => authorize(fx.db.query.bind(fx.db), {
        mode: 'revert', sheetId, actorId, deleteRecordIds: [],
        plan: { reverts: [], resurrects: [], deletedAtAnchorLiveNow: [], createdAfterAnchor: [], driftCount: 0, unchangedCount: 0 },
        revertWrites: [{ recordId, liveVersion: 1, changedFieldIds: Object.keys(patch), patch, projectedData: patch, linkUpdates: [] }],
      })
      expect(await allowed({ [textId]: 'prior', [personId]: [fx.users.aAdmin, fx.users[who]] })).toBe(stays)
      // A cell that is no list of people is refused here too, before its value is looked at.
      expect(await allowed({ [personId]: fx.users.aAdmin })).toBe(false)
    })
  })

  const fieldProperty = async (id: string) => (await fx.db.query('SELECT property FROM meta_fields WHERE id = $1', [id])).rows[0]?.property
  const notify = (...userIds: string[]) => ({ actionType: 'send_notification', actionConfig: { userIds, message: 'Review' } })

  async function memberGroup(orgId: string) {
    const id = randomUUID()
    await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [id, 'Review ' + id, orgId])
    return id
  }

  describe.each([
    { strict: true, named: 'foreign' },
    { strict: true, named: 'gone' },
    { strict: true, named: 'local' },
    { strict: false, named: 'foreign' },
  ] as const)('field settings with strict=$strict, naming what is $named', ({ strict, named }) => {
    const local = named === 'local'
    const gone = named === 'gone'
    const blocked = strict && !local
    const check = (reply: Reply) => blocked ? refused(reply) : ok(reply)
    const user = () => local ? fx.users.aMember : gone ? fx.users.moved : fx.users.bMember
    const group = async () => gone ? randomUUID() : memberGroup(local ? fx.orgs.a : fx.orgs.b)
    const stays = !blocked || gone

    it.each(['restriction', 'default', 'recipient'])('checks a %s at field creation', async kind => {
      const { sheetId } = await makeSheet()
      const id = 'fld_' + randomUUID()
      const property = kind === 'restriction' ? { restrictToMemberGroupIds: [await group()] }
        : kind === 'default' ? { defaultValue: [user()] } : notify(user())
      mode.strict = strict
      // POST accepts a stored actionConfig on a string field. Button is not a creatable type here.
      check(await request('POST', '/fields', { id, sheetId, name: kind, type: kind === 'recipient' ? 'string' : 'person', property }))
      expect(Boolean(await fieldProperty(id))).toBe(!blocked)
    })

    it.each(['restriction', 'default', 'recipient'])('checks a changed %s under the field lock', async kind => {
      const { sheetId, personId } = await makeSheet()
      const id = kind === 'recipient' ? 'fld_' + randomUUID() : personId
      if (kind === 'recipient') {
        await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
          VALUES ($1,$2,'Notify','button',$3,3)`, [id, sheetId, notify(fx.users.aAdmin)])
      }
      const before = await fieldProperty(id)
      const property = kind === 'restriction' ? { restrictToMemberGroupIds: [await group()] }
        : kind === 'default' ? { defaultValue: user() } : notify(fx.users.aAdmin, user())
      mode.strict = strict
      check(await request('PATCH', '/fields/' + id, { property }))
      if (blocked) expect(await fieldProperty(id)).toEqual(before)
      else if (kind !== 'default') expect(await fieldProperty(id)).toMatchObject(property)
    })

    it.skipIf(gone)('scopes the restriction group even if it contains a local user', async () => {
      const { sheetId, personId } = await makeSheet()
      const id = await group()
      await fx.db.query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [id, fx.users.aMember])
      await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, { restrictToMemberGroupIds: [id] }])
      mode.strict = strict
      const directory = ok(await request('GET', `/sheets/${sheetId}/person-fields/${personId}/directory`))
      expect(directory.items.map((item: { userId: string }) => item.userId)).toEqual(blocked ? [] : [fx.users.aMember])
    })

    it('only offers active members of the sheet organization from a local restriction group', async () => {
      const { sheetId, personId } = await makeSheet()
      const id = await memberGroup(fx.orgs.a)
      await fx.db.query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [id, user()])
      await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, { restrictToMemberGroupIds: [id] }])
      mode.strict = strict
      const directory = ok(await request('GET', `/sheets/${sheetId}/person-fields/${personId}/directory`))
      expect(directory.items.map((item: { userId: string }) => item.userId)).toEqual(blocked ? [] : [user()])
    })

    it.each(['restriction', 'default'])('checks a copied %s before committing the sheet', async kind => {
      const { sheetId, personId } = await makeSheet()
      const property = kind === 'restriction' ? { restrictToMemberGroupIds: [await group()] } : { defaultValue: [user()] }
      await fx.db.query('UPDATE meta_fields SET property = $2 WHERE id = $1', [personId, property])
      mode.strict = strict
      const reply = await request('POST', '/sheets/' + sheetId + '/copy', { withData: false, permissionMode: 'inherit' })
      if (stays) ok(reply)
      else refused(reply)
      const copies = await fx.db.query(`SELECT f.property FROM meta_sheets s JOIN meta_fields f ON f.sheet_id = s.id
        WHERE s.copied_from_sheet_id = $1 AND f.type = 'person'`, [sheetId])
      expect(copies.rows).toEqual(stays ? [{ property: expect.objectContaining(property) }] : [])
    })

    it.each(['undelete', 'revert'])('checks the full field configuration on %s', async action => {
      const undelete = action === 'undelete'
      vi.stubEnv(undelete ? 'MULTITABLE_ENABLE_CONFIG_UNDELETE' : 'MULTITABLE_ENABLE_FIELD_RETYPE_REVERT', 'true')
      const { sheetId, textId } = await makeSheet()
      const id = undelete ? 'fld_' + randomUUID() : textId
      const original = await fieldProperty(id)
      const property = undelete ? { restrictToMemberGroupIds: [await group()] } : { defaultValue: [user()] }
      const before = { type: 'person', property, ...(undelete ? { name: 'Review', order: 2 } : {}) }
      const after = undelete ? null : { type: 'string', property: original }
      const { rows } = await fx.db.query(`INSERT INTO meta_config_revisions
        (sheet_id, entity_type, entity_id, action, before, after, changed_keys, actor_id)
        VALUES ($1,'field',$2,$3,$4,$5,$6,$7) RETURNING id`,
      [sheetId, id, undelete ? 'delete' : 'update', before, after, Object.keys(before), fx.users.aAdmin])
      mode.strict = strict
      const revisionId = rows[0].id
      const path = '/sheets/' + sheetId + '/config-restore-'
      const { previewToken } = ok(await request('POST', path + 'preview', { revisionId }))
      const reply = await request('POST', path + 'execute', { revisionId, previewToken, ...(undelete ? { confirm: 'undelete' } : {}) })
      if (stays) ok(reply)
      else refused(reply)
      expect(await fieldProperty(id)).toEqual(stays ? property : original)
      expect((await fx.db.query('SELECT 1 FROM meta_config_revisions WHERE restored_from_id = $1', [revisionId])).rowCount).toBe(stays ? 1 : 0)
    })

    it.each(['install', 'repair', 'patch', 'overwrite'])('checks plugin field %s', async action => {
      const { ensureFields, ensureMissingObjectFields, ensureObject, getObjectFieldId, getObjectSheetId, patchObjectFieldProperty } =
        await import('../../src/multitable/provisioning')
      const projectId = `${fx.orgs.a}:${randomUUID()}`
      const objectId = 'tasks'
      const sheetId = getObjectSheetId(projectId, objectId)
      const id = getObjectFieldId(projectId, objectId, 'review')
      const field = { id: 'review', type: 'person' as const, name: 'Review' }
      const property = action === 'repair' ? { defaultUserIds: [user()] } : { restrictToMemberGroupIds: [await group()] }
      if (action !== 'install') {
        await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$1)', [sheetId, fx.objects.a.ids.base])
        if (action !== 'repair') await transaction(query => ensureFields({ query, sheetId, fields: [{ ...field, id }] }))
      }
      mode.strict = strict
      const result = transaction(async query => {
        if (action === 'install') await ensureObject({
          query, projectId, baseId: fx.objects.a.ids.base, descriptor: { id: objectId, name: 'Tasks', fields: [{ ...field, property }] },
        })
        else if (action === 'repair') await ensureMissingObjectFields({ query, projectId, objectId, fields: [{ ...field, property }] })
        else if (action === 'patch') await patchObjectFieldProperty({ query, projectId, objectId, fieldId: field.id, propertyPatch: property })
        else await ensureFields({ query, sheetId, fields: [{ ...field, id, property }], overwriteMode: 'overwrite' })
      })
      if (blocked) {
        await expect(result).rejects.toMatchObject({ statusCode: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
        expect(await fieldProperty(id)).toEqual(action === 'patch' || action === 'overwrite' ? {} : undefined)
        if (action === 'install') expect((await fx.db.query('SELECT 1 FROM meta_sheets WHERE id = $1', [sheetId])).rowCount).toBe(0)
      } else {
        await result
        expect(await fieldProperty(id)).toMatchObject(property)
      }
    })

    it('delivers a button notification only to remaining recipients', async () => {
      const { sheetId } = await makeSheet()
      const recordId = await seedRecord(sheetId, {})
      const id = 'fld_' + randomUUID()
      const users = [fx.users.aAdmin, user()]
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
        VALUES ($1,$2,'Notify','button',$3,3)`, [id, sheetId, notify(...users)])
      mode.strict = strict
      const path = `/sheets/${sheetId}/records/${recordId}/fields/${id}/button/run`
      expect(ok(await request('POST', path, { requestId: randomUUID() })).status).toBe('succeeded')
      const sent = await fx.db.query(`SELECT user_id FROM meta_record_subscription_notifications
        WHERE record_id = $1 AND event_type = 'notification.sent'`, [recordId])
      expect(sent.rows.map(row => row.user_id).sort()).toEqual(blocked ? [fx.users.aAdmin] : users.sort())
    })
  })

  it('retains an existing recipient through a rename and checks only new recipients on edit', async () => {
    const { sheetId } = await makeSheet()
    const id = 'fld_' + randomUUID()
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
      VALUES ($1,$2,'Notify','button',$3,3)`, [id, sheetId, notify(fx.users.bMember)])
    ok(await request('PATCH', '/fields/' + id, { name: 'Renamed' }))
    const property = notify(fx.users.bMember, fx.users.aMember)
    ok(await request('PATCH', '/fields/' + id, { property }))
    refused(await request('PATCH', '/fields/' + id, { property: notify(fx.users.bMember, fx.users.bAdmin) }))
    expect(await fieldProperty(id)).toMatchObject(property)
  })
})
