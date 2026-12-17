import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createYidaOwnerClient } from '../src/services/integration/yidaOwner'
import { buildTargetMapping, registrationRows, sourceColumnType, targetMappingRows } from '../src/services/integration/yidaTargetSettings'
import { buildYidaStaticPlan, parseYidaStaticRows } from '../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { catalog, connection, draft, fields, id, list, observation, ok, setting, submitted, token } from './fixtures/yidaTargetSettings'

describe('#7251 sheet mappings', () => {
  it('keeps the seven legacy identity fields and requires quantity on A', () => {
    const result = setting(1)
    expect(result.config.businessKey).toEqual(['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode'])
    expect(result.config.emptyKeyFields).toEqual(['parentCode'])
    const rows = targetMappingRows(catalog(1), fields, true)
    rows[7].fieldId = ''
    expect(() => buildTargetMapping(catalog(1), rows, fields, true)).toThrow('数量')
  })
  it('supports five arbitrarily labelled text fields, keeping server identity out of the payload', () => {
    const form = catalog(2)
    form.fields.forEach((f, i) => { f.label = '列' + (i + 1) })
    const rows = targetMappingRows(form, fields, false)
    expect(rows.every(row => !row.fieldId)).toBe(true)
    rows.forEach((row, i) => { row.fieldId = fields[i].id })
    const mapped = buildTargetMapping(form, rows, fields, false)
    expect(mapped.config.businessKey).toEqual(['idempotencyKey'])
    expect(mapped.config.emptyKeyFields).toEqual([])
    expect(mapped.columns.map(item => item.source)).toEqual(['col1', 'col2', 'col3', 'col4', 'col5'])
    const text = registrationRows(mapped.config, id(14))
    const plan = buildYidaStaticPlan({ config: mapped.config, rows: parseYidaStaticRows(text, mapped.config) })
    expect(plan.rows[0].status).toBe('planned_create')
    expect(Object.keys(plan.rows[0].payload ?? {})).toEqual(form.fields.map(item => item.fieldId))
    rows[0].fieldId = ''
    expect(buildTargetMapping(form, rows, fields, false).config.fieldCatalog).toHaveLength(5)
    rows[0].yidaRequired = true
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('必填')
    rows[0].fieldId = fields[7].id
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('类型不符')
  })
  it('does not offer the internal key or computed columns and restores earlier assignments by component id', () => {
    expect(sourceColumnType({ ...fields[0], property: { stockPreparation: { key: true } } })).toBeNull()
    expect(sourceColumnType({ ...fields[0], type: 'formula' })).toBeNull()
    const form = catalog(2)
    form.fields.reverse()
    const restored = targetMappingRows(form, fields, false, setting(2))
    expect(restored[0]).toMatchObject({ target: 'component4', fieldId: 'column4', source: 'col5' })
  })
})

describe('#7251 owner settings client', () => {
  const fetchSpy = vi.fn()
  let client: ReturnType<typeof createYidaOwnerClient>
  beforeEach(() => {
    localStorage.setItem('auth_token', token); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockReset()
    client = createYidaOwnerClient()
  })
  afterEach(() => { client.dispose(); vi.unstubAllGlobals() })
  it('requires both preview digests and an explicit target when binding approvals', () => {
    const command = { operationId: id(21), rowKey: id(31), confirmationId: id(67), acknowledgeOnce: true }
    const planDigest = 'a'.repeat(64), rowPayloadDigest = 'b'.repeat(64), targetRef = id(1)
    for (const partial of [{ planDigest }, { targetRef, planDigest }, { targetRef, rowPayloadDigest },
      { planDigest, rowPayloadDigest }, { targetRef, planDigest, rowPayloadDigest: 'bad' }]) {
      expect(() => client.approve({ ...command, ...partial } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('registers a new slot once using only the saved connection and a synthetic draft', async () => {
    const commandId = id(72)
    fetchSpy.mockResolvedValueOnce(ok(list([1, 2], { commandId, slot: 2, targetRef: id(2), draft: draft(2) }), 201))
    const result = await client.registerTarget({ commandId, connectionId: connection.connectionId, reviewRef: 'R1', config: setting(2).config })
    expect(result.target.slot).toBe(2)
    const [url, req] = fetchSpy.mock.calls[0]
    expect(url).toMatch(/owner-send\/targets$/u)
    expect(req.method).toBe('POST')
    expect(JSON.parse(req.body)).toEqual({ commandId, connectionId: connection.connectionId,
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'R1' },
      draft: { config: setting(2).config, allocation: { mode: 'original' }, rowsText: registrationRows(setting(2).config, commandId) } })
  })
  it('saves, lists, disables and reads a single filtered record through closed endpoints', async () => {
    const initial = setting(2, { viewId: 'view1' })
    const { version, ...definition } = initial
    const body = { ...definition, expectedVersion: 0, confirmRequired: true as const }
    fetchSpy.mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce(ok({ settings: [initial] }))
      .mockResolvedValueOnce(ok({ matched: false, draft: null })).mockResolvedValueOnce(ok({ ...initial, version: 2, enabled: false }))
    expect(await client.saveSetting(body)).toEqual(initial)
    expect(await client.listSettings('sheet1')).toEqual([initial])
    const query = { sheetId: 'sheet1', targetRef: id(2), version, recordId: 'record1' }
    expect(await client.settingDraft(query)).toBeNull()
    expect(await client.setSettingState({ sheetId: 'sheet1', targetRef: id(2), expectedVersion: version, enabled: false }))
      .toMatchObject({ version: 2, enabled: false })
    expect(fetchSpy.mock.calls.map(([url, req]) => req.method + ' ' + url.split('/').at(-1))).toEqual(['POST save', 'POST list', 'POST draft', 'POST state'])
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual(body)
    expect(JSON.parse(fetchSpy.mock.calls[2][1].body)).toEqual(query)
  })
  it('refuses stale, mixed or unconfirmed settings and malformed draft matches', async () => {
    const { version: _version, ...base } = setting(2)
    for (const extra of [{ confirmRequired: false }, { material: {} }, { columns: [] }]) {
      expect(() => client.saveSetting({ ...base, expectedVersion: 0, confirmRequired: true, ...extra } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    for (const settings of [[setting(2, { sheetId: 'different' })], [setting(1), setting(1)], [{ ...setting(1), material: {} }]]) {
      fetchSpy.mockResolvedValueOnce(ok({ settings }))
      await expect(client.listSettings('sheet1')).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(ok({ matched: false, draft: draft(2) }))
    await expect(client.settingDraft({ sheetId: 'sheet1', targetRef: id(2), version: 1, recordId: 'record1' }))
      .rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
  })
  it('admits only explicit prepared failure proof and a separately confirmed retry', async () => {
    const grantId = id(42), submissionId = id(88)
    expect(() => client.retry({ grantId, submissionId, acknowledgeOnce: false } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'outcome_unknown', true)))
    await expect(client.observe(grantId)).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(ok({ ...submitted(2, 'prepared', true), externalWriteAttempted: true }))
    await expect(client.submit({ grantId, submissionId })).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'prepared', true)))
    expect((await client.observe(grantId)).retryAvailable).toBe(true)
    fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'acknowledged')))
    expect((await client.retry({ grantId, submissionId, acknowledgeOnce: true })).status).toBe('acknowledged')
    expect(fetchSpy.mock.calls.at(-1)![0]).toMatch(/submissions\/retry$/u)
  })
})
