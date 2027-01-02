import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { YidaInitializationError } from '../../src/integration/yida-initialization-bootstrap'
import type { VerifiedConnection } from '../../src/integration/yida-initialization-runtime'
import { createIntegrationYidaOwnerRouter, type YidaConnectionTestHttpPort, type YidaInitializationHttpPort,
  type YidaOwnerHttpPort, type YidaSavedConnectionHttpPort } from '../../src/routes/integration-yida-owner'
import { createYidaTargetSettings } from '../../src/integration/yida-target-settings'
import type { YidaSheetSourceBinding, YidaSheetSourceDependencies } from '../../src/integration/yida-sheet-source'

type Row = Record<string, unknown>
const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const scope = { targetRef: '00000000-0000-4000-8000-000000000001', sheetId: 'sheet' }
const connectionId = '00000000-0000-4000-8000-000000000002'
const target = { appType: 'APP_SYN', formUuid: 'FORM-SYN' }
const options = ['甲', '乙']
const raw = { mode: 'raw' }
const fixed = { mode: 'fixed', values: ['甲'] }
const mapped = { mode: 'map', entries: [{ from: '备料', values: ['乙', '甲'] }] }
function definition(control: string, extra: Row = {}) {
  return { name: '合成表', connectionId, columns: [{ fieldId: 'column', source: 'status' }], config: {
    version: 2, kind: 'yida-form-protocol-static', intent: 'create', target,
    fieldCatalog: [{ id: 'choice', control, required: false, options, ...extra } as Row],
    fieldMap: [{ source: 'status', target: 'choice', type: 'string', required: false }],
    businessKey: ['idempotencyKey'], emptyKeyFields: [],
  } }
}
// The 产品资料表 layout (slot 1): the seven identity fields and the quantity; `material` is the field under test.
const identity = ['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode']
function product(control: string, extra: Row = {}, slot = 1) {
  const sources = [...identity, 'quantity']
  return { name: '合成表', connectionId, columns: sources.map(source => ({ fieldId: 'f_' + source, source })), config: {
    version: 2, kind: 'yida-form-protocol-static', intent: 'create', target,
    fieldCatalog: sources.map(source => (source === 'material' ? { id: source, control, required: true, options, ...extra }
      : { id: source, control: source === 'quantity' ? 'number' : 'text', required: true }) as Row),
    fieldMap: sources.map(source => ({ source, target: source, type: source === 'quantity' ? 'number' : 'string', required: true })),
    businessKey: slot === 1 ? identity : ['idempotencyKey'], emptyKeyFields: [],
  } }
}

// Exercise the actual save/read projections against JSON storage. No network, external store or send port.
function fixture(type = 'string', slot = 2, stored?: Row, operator = actor) {
  const drafts = { flag: 'false', multi: true, active: true, initialized: true, registration: 'reg', history: 0, rows: new Map<string, Row>() }
  let operation: Row | undefined
  let delivery: Row = { status: 'prepared' }
  let receipt: unknown[] | undefined
  let generation = 1
  let recordVersion = 1
  const data = { key: 'synthetic-key', column: '备料' }
  const query: Queryable['query'] = async (sql, params = []) => {
    let rows: Row[] = []
    if (sql.includes('transaction_isolation')) rows = [{ isolation: 'read committed' }]
    else if (sql.includes('pg_current_xact_id')) rows = [{ xid: 'synthetic-xid' }]
    else if (sql.includes('pg_advisory_xact_lock')) rows = [{}]
    else if (/FROM user_roles\b/u.test(sql)) rows = [{ role_id: 'yida_members' }]
    else if (sql.includes('FROM role_permissions')) rows = [{ role_id: 'yida_members', permission_code: 'admin:yida-operate' }]
    else if (/FROM (user_permissions|user_namespace_admissions)\b/u.test(sql)) rows = []
    else if (sql.includes('subject_authorization_versions')) rows = [{ subject_id: operator.actorId, version: 1 }]
    else if (/FROM users\b/u.test(sql)) rows = [{ id: operator.actorId, role: 'admin', is_active: true, activation_status: 'activated', permissions: [] }]
    else if (/FROM user_orgs\b/u.test(sql)) rows = [{ user_id: operator.actorId, org_id: actor.tenantId, is_active: true }]
    else if (sql.includes('integration_yida_initialization_anchor')) rows = [{ command_id: 'synthetic-command',
      owner_id: actor.actorId, tenant_id: actor.tenantId }]
    else if (sql.includes('FROM public.integration_yida_initializations')) rows = drafts.initialized ? [{}] : []
    else if (sql.includes('FROM public.integration_stock_prep_project_target')) {
      expect(sql).toContain("WHERE tenant_id=$1 AND sheet_id=$2 AND status='active' FOR SHARE")
      expect(params[0]).toBe(actor.tenantId)
      rows = drafts.registration ? [{ id: drafts.registration }] : []
    }
    else if (sql.includes('FROM public.integration_yida_saved_connections')) rows = drafts.active ? [{ connection_id: connectionId }] : []
    else if (sql.includes('MAX(result_version)')) rows = [{ last_version: drafts.history }]
    else if (sql.includes('public.integration_yida_target_edit_drafts')) {
      const key = JSON.stringify(params.slice(0, 4))
      const current = drafts.rows.get(key)
      if (sql.startsWith('DELETE') && sql.includes('updated_at <')) return { rows, rowCount: 0 }
      if (sql.includes('ORDER BY')) rows = [...drafts.rows.values()].filter(row => row.sheet_id === params[2])
      else if (sql.startsWith('SELECT')) rows = current ? [current] : []
      else if (sql.startsWith('DELETE')) {
        if (current?.version === params[4] && current) { rows = [current]; drafts.rows.delete(key) }
      } else if (sql.startsWith('INSERT') ? !current : current?.version === params[6]) {
        rows = [{ sheet_id: params[2], target_ref: params[3], version: params[4], payload_encrypted: params[5] }]
        drafts.rows.set(key, rows[0])
      }
    }
    else if (sql.startsWith('INSERT INTO integration_yida_config_actions')) {
      if (params[4] === 'save_setup_draft') drafts.history = Math.max(drafts.history, Number(params[7]))
      return { rows, rowCount: 1 }
    }
    else if (sql.includes('JOIN public.integration_yida_credential_materials')) {
      expect(params).toEqual([scope.targetRef, slot, actor.tenantId, actor.actorId])
      rows = [{ generation }]
    }
    else if (sql.includes('FROM public.integration_yida_target_settings')) rows = stored ? [{ closed_reason: null, ...structuredClone(stored) }] : []
    else if (/^(INSERT INTO|UPDATE) public.integration_yida_target_settings/u.test(sql)) {
      stored = { target_ref: params[3], version: Number(stored?.version ?? 0) + 1, enabled: params[4],
        closed_reason: params.at(-1),
        definition: params[5] === null ? stored?.definition : JSON.parse(String(params[5])) }
      rows = [structuredClone(stored)]
    } else if (sql.includes('INSERT INTO public.integration_yida_setting_operations')) {
      operation = { sheet_id: params[2], version: params[4], record_id: params[5], operation_id: params[6], source_digest: params[7] }
    } else if (sql.includes('JOIN public.integration_yida_delivery_ledger')) {
      rows = [{ ...operation, id: 'synthetic-ledger', ...delivery, updated_at: new Date() }]
    } else if (sql.includes('INSERT INTO public.integration_yida_material_reviews')) {
      receipt = params.slice(0, 3)
    } else if (sql.includes('FROM public.integration_yida_material_reviews')) {
      if (receipt?.every((value, i) => value === params[i])) rows = [{ created_at: new Date(0) }]
    } else if (sql.includes('FROM public.integration_yida_setting_operations')) {
      rows = [{ ...operation, current_version: stored?.version, enabled: stored?.enabled, closed_reason: stored?.closed_reason, view_id: null }]
    } else if (sql.includes('FROM public.meta_records')) rows = [{ data, version: recordVersion }]
    else if (!sql.includes('SAVEPOINT yida_history')) throw new Error('Unexpected synthetic query')
    return { rows, rowCount: rows.length }
  }
  const verifyTargetConnection = vi.fn(async (): Promise<VerifiedConnection> => ({ connectionVersion: 1, credentialGeneration: generation }))
  const hasVerifiedFormRead = vi.fn(() => true)
  const recorded = vi.fn(query)
  const reauthorizeSourceBinding = vi.fn(async () => Object.freeze({ authorized: true }))
  const settings = createYidaTargetSettings({
    enabled: () => drafts.multi, readSetupDraftsEnablement: () => drafts.flag, database: { transaction: work => work({ query: recorded }) }, verifyTargetConnection, hasVerifiedFormRead,
    resolveSavedConnection: async () => ({ connectionId, appType: target.appType, version: 1,
      material: { appKey: 'synthetic', appSecret: 'synthetic', systemToken: 'synthetic', userId: 'synthetic' } }),
    security: { encrypt: async value => 'enc:' + value, decrypt: async value => value.slice(4) },
    reauthorizeSourceBinding,
  })
  type Prepare = Parameters<typeof settings.execute>[6]
  const prepare = vi.fn(async (_source: Parameters<Prepare>[0]) => ({ operationId: 'synthetic-operation' }))
  function acknowledge() {
    const [[source]] = prepare.mock.calls
    const { records, ...profile } = source.sourceBinding as YidaSheetSourceBinding
    const owner = { tenantId: actor.tenantId, workspaceId: null, ownerId: actor.actorId }
    const envelope = { ...owner, purpose: 'yida-send-approval', schemaVersion: 1, actorId: actor.actorId,
      grantId: 'synthetic-grant', executionPayloadDigest: 'payload', selection: { ...owner, source,
        sourceBinding: { ...profile, ...records[0] }, targetRef: scope.targetRef, operationId: 'synthetic-operation',
        rowKey: 'synthetic-row', planDigest: 'plan', sourceRecordDigest: 'record-digest' } }
    delivery = { status: 'acknowledged', grant_id: 'synthetic-grant', payload_digest: 'payload', row_key: 'synthetic-row',
      plan_revision: 'plan', source_record_digest: 'record-digest', snapshot_encrypted: 'enc:' + JSON.stringify(envelope) }
  }
  const sheet = {
    resolveAccess: async () => ({ userId: operator.actorId, live: true, canRead: true, canExport: true, bounded: false }),
    resolveProjectSheet: async () => ({ projectNo: 'SYN' }),
    loadFields: async () => [{ id: 'key', type: 'string', property: { stockPreparation: { key: true } } }, { id: 'column', type },
      ...identity.map(source => ({ id: 'f_' + source, type: 'string' })), { id: 'f_quantity', type: 'number' }],
    readableFieldIds: async () => new Set(['key', 'column', 'f_quantity', ...identity.map(source => 'f_' + source)]),
    loadRecord: async () => [{ id: 'record', data }], readableRecordIds: async () => new Set(['record']),
  } as unknown as YidaSheetSourceDependencies
  const execute = (action: Parameters<typeof settings.execute>[4]) => settings.execute({} as Request, operator, sheet,
    [{ slot, targetRef: scope.targetRef, ...target, credentialGeneration: generation }], action, new AbortController().signal, prepare)
  // The production router over the same settings and storage. Only the ports around it are synthetic.
  const post = async (path: 'list' | 'save' | 'state' | 'draft' | 'edit-drafts', body: Row) => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/target-settings/' + path, headers: {}, query: {}, body,
      user: { id: operator.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
    const headers: Row = {}
    let status = 0
    const router = createIntegrationYidaOwnerRouter(
      { sendEnabled: () => true, multiTargetEnabled: () => drafts.multi } as unknown as YidaOwnerHttpPort,
      { targets: async () => ({ targets: [{ slot: 1, targetRef: connectionId, appType: target.appType, formUuid: 'FORM-ONE', credentialGeneration: 1 },
        { slot: 2, targetRef: scope.targetRef, ...target, credentialGeneration: generation }], registered: null, canSend: false, tokenIssued: false,
      externalWriteAttempted: false }) } as unknown as YidaInitializationHttpPort,
      { connectionTestEnabled: () => true, formFieldsReadEnabled: () => true, savedConnectionsEnabled: () => true } as unknown as YidaConnectionTestHttpPort, sheet, undefined,
      { enabled: () => true } as unknown as YidaSavedConnectionHttpPort,
      { enabled: () => drafts.flag === 'true', read: vi.fn(), write: vi.fn(), discard: vi.fn() }, settings)
    const result = await new Promise<unknown>((resolve, reject) => {
      const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, headersSent: false,
        setHeader(key: string, value: unknown) { headers[key.toLowerCase()] = value },
        status(value: number) { status = value; return this }, json(sent: unknown) { this.writableEnded = true; resolve(sent) } })
      router(req as unknown as Request, res as unknown as Response, reject)
    })
    return { status, result, reason: headers['x-yida-setting-reason'] }
  }
  return { drafts, execute, post, prepare, verifyTargetConnection, hasVerifiedFormRead, recorded, sheet, reauthorizeSourceBinding, acknowledge,
    changeStatus(status: string) { data.column = status; recordVersion++ },
    changeCredentials() { generation++ },
    save: (input: unknown) => execute({ kind: 'save', ...scope, expectedVersion: 0, enabled: true, definition: input }) }
}

describe('YiDa target edit drafts', () => {
  const { sheetId, targetRef } = scope
  const row = { fieldId: 'column', target: 'choice', control: 'select', source: 'status', yidaRequired: true, optionsText: '', selection: raw }
  const draft = { ...target, connectionId, name: '合成名称', enabled: true, viewId: '', reviewRef: '', baseVersion: 0, rows: [row] }
  const registrationId = 'reg'
  const write = { kind: 'save', sheetId, registrationId, targetRef, draft, expectedVersion: 0 }
  const save = { ...definition('select'), ...scope, expectedVersion: 0, enabled: true, confirmRequired: true }
  const list = { kind: 'list', sheetId }
  const refresh = { status: 409, result: { error: { message: '请刷新页面后重试。' } } }

  it('keeps the previous HTTP contract and SQL when disabled and requires both switches for discovery', async () => {
    const f = fixture()
    for (const flag of ['false', 'TRUE', ' true', '1', 'true']) {
      f.drafts.flag = flag
      f.drafts.multi = flag !== 'true'
      for (const body of [list, write]) expect(await f.post('edit-drafts', body)).toMatchObject({ status: 404 })
    }
    f.drafts.flag = 'false'; f.drafts.multi = true
    expect(await f.post('save', { ...save, expectedDraftVersion: 0 })).toMatchObject(refresh)
    expect(await f.post('save', save)).toMatchObject({ status: 200 })
    expect(f.recorded.mock.calls.some(([sql]) => /target_edit_drafts|stock_prep_project_target/u.test(sql))).toBe(false)
  })

  it('requires an observation including zero on every save and re-read, also inside the slot lock', async () => {
    const f = fixture()
    f.drafts.flag = 'true'
    for (const body of [save, { ...save, reread: 'retry' }, { ...save, reread: 'failed' }, { ...save, reread: 'changed' }]) {
      expect(await f.post('save', body)).toMatchObject(refresh)
    }
    for (const kind of ['save', 'discard']) expect(await f.post('edit-drafts', { ...scope, kind })).toMatchObject(refresh)
    expect(await f.post('edit-drafts', { ...write, draft: { ...draft, baseVersion: undefined } })).toMatchObject(refresh)
    expect(await f.post('edit-drafts', { ...write, draft: { ...draft, registeredTargetRef: '' } })).toMatchObject(refresh)
    await expect(f.save(definition('select'))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_DRAFT_CHANGED' })
    expect(await f.post('save', { ...save, expectedDraftVersion: 0 })).toMatchObject(refresh)
    expect(await f.post('save', { ...save, registrationId, expectedDraftVersion: 1 })).toMatchObject(refresh)
    expect(await f.post('save', { ...save, registrationId, expectedDraftVersion: 0 })).toMatchObject({ status: 200 })
    const calls = f.recorded.mock.calls.map(([sql]) => sql)
    const lock = calls.map(sql => sql.includes('pg_advisory_xact_lock')).lastIndexOf(true)
    expect(lock).toBeGreaterThan(-1)
    expect(calls.slice(lock).some(sql => sql.includes('stock_prep_project_target'))).toBe(true)
    expect(calls.slice(lock).some(sql => sql.includes('target_edit_drafts') && sql.includes('FOR UPDATE'))).toBe(true)
  })

  it('pins even an empty list and rejects a missing, replaced or archived registration before mutation', async () => {
    const f = fixture()
    f.drafts.flag = 'true'
    const edit = (body: Row) => f.post('edit-drafts', body)
    expect(await edit(list)).toMatchObject({ result: { data: { registrationId, drafts: [] } } })
    const discard = { ...scope, registrationId, kind: 'discard', expectedVersion: 1 }
    for (const body of [write, discard]) expect(await edit({ ...body, registrationId: undefined })).toMatchObject(refresh)
    for (const current of ['replacement', '']) {
      f.drafts.registration = current
      for (const body of [write, { ...write, targetRef: '' }, discard]) expect(await edit(body)).toMatchObject(refresh)
      expect(await f.post('save', { ...save, registrationId, expectedDraftVersion: 0 })).toMatchObject(refresh)
    }
    expect(f.drafts.rows.size).toBe(0)
    expect(f.drafts.history).toBe(0)
  })

  it('restores only the closed mapping, clears inactive connections and verifies every envelope binding', async () => {
    const f = fixture()
    f.drafts.flag = 'true'
    const edit = (body: Row) => f.post('edit-drafts', body)
    const content = { ...draft, rows: [{ ...row, optionsEdited: true }, { ...row, target: 'mapped', selection: mapped }, { ...row, target: 'fixed',
      selection: { mode: 'fixed', values: [] } }] }
    for (const extra of [{ token: 'synthetic' }, { confirmed: true }, { fields: [] }, { rows: [{ ...row, label: 'field' }] },
      { rows: [{ ...row, optionsEdited: 'yes' }] },
      { rows: [{ ...row, selection: { ...raw, values: [] } }] }, { rows: Array(65).fill(row) },
      { rows: [{ ...row, optionsText: 'x'.repeat(56 * 1024) }] }]) {
      expect(await edit({ ...write, draft: { ...draft, ...extra } })).toMatchObject({ status: 400 })
    }
    expect(await edit({ ...write, draft: content })).toMatchObject({ status: 200 })
    const version = f.drafts.history
    expect(await edit(list)).toMatchObject({ result: { data: { drafts: [{ targetRef, version, draft: content }] } } })
    expect(await edit({ ...list, sheetId: 'other' })).toMatchObject({ result: { data: { drafts: [] } } })
    f.drafts.active = false
    expect(await edit(list)).toMatchObject({ result: { data: { drafts: [{ connectionRevoked: true, draft: { ...content, connectionId: '' } }] } } })
    const [stored] = f.drafts.rows.values()
    const envelope = JSON.parse(String(stored.payload_encrypted).slice(4))
    expect(envelope.registrationId).toBe(registrationId)
    for (const key of ['purpose', 'schemaVersion', 'tenantId', 'ownerId', 'sheetId', 'registrationId', 'targetRef', 'version', 'extra']) {
      stored.payload_encrypted = 'enc:' + JSON.stringify({ ...envelope, [key]: 'other' })
      expect(await edit(list)).toMatchObject({ status: 503 })
    }
    f.drafts.initialized = false
    expect(await edit(list)).toMatchObject({ status: 403 })
  })

  it('compares the version for write, discard and save across recreation and keeps the slots independent', async () => {
    const f = fixture()
    f.drafts.flag = 'true'
    const edit = (body: Row) => f.post('edit-drafts', body)
    expect(await edit(write)).toMatchObject({ status: 200 })
    const first = f.drafts.history
    expect(await edit({ ...write, expectedVersion: first })).toMatchObject({ result: { data: { version: first + 1 } } })
    const discard = { ...scope, registrationId, kind: 'discard', expectedVersion: first + 1 }
    expect(await edit(discard)).toMatchObject({ status: 200 })
    expect(await edit(write)).toMatchObject({ status: 200 })
    const current = f.drafts.history
    expect(current).toBeGreaterThan(first + 1)
    expect(await edit(discard)).toMatchObject({ status: 409 })
    expect(await edit({ ...write, expectedVersion: first })).toMatchObject({ status: 409 })
    for (const expectedDraftVersion of [0, first, first + 1]) {
      expect(await f.post('save', { ...save, registrationId, expectedDraftVersion })).toMatchObject(refresh)
    }
    expect(await edit({ ...write, targetRef: '' })).toMatchObject({ status: 200 })
    expect(await f.post('save', { ...save, registrationId, expectedDraftVersion: current })).toMatchObject({ status: 200 })
    expect(await edit(list)).toMatchObject({ result: { data: { drafts: [{ targetRef: '' }] } } })
  })
})

describe('YiDa target settings v2 choice catalogue', () => {
  it('keeps settings, selected drafts and delivery history under the fixed owner while checking the signed-in operator', async () => {
    const operator = { ...actor, actorId: 'synthetic-operator' }
    const f = fixture('string', 2, undefined, operator)
    const input = definition('select')
    await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_DENIED' })
    f.recorded.mockClear()
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    const fields = vi.spyOn(f.sheet, 'readableFieldIds')
    const records = vi.spyOn(f.sheet, 'readableRecordIds')
    try {
      await f.save(input)
      await f.execute({ kind: 'draft', ...scope, version: 1, recordId: 'record' })
      expect(await f.execute({ kind: 'history', ...scope, version: 1, recordIds: ['record'] }))
        .toMatchObject({ items: [{ ledgerId: 'synthetic-ledger', status: 'prepared' }] })
      expect(f.verifyTargetConnection).toHaveBeenCalledWith(operator, expect.anything(), expect.anything())
      expect(f.hasVerifiedFormRead).toHaveBeenCalledWith(operator, expect.anything())
      expect(f.reauthorizeSourceBinding).toHaveBeenCalledWith(expect.anything(), operator, expect.objectContaining({ recordId: 'record' }))
      for (const fn of [fields, records]) {
        expect(fn).toHaveBeenCalled()
        for (const [, userId] of fn.mock.calls) expect(userId).toBe(operator.actorId)
      }
      const calls = f.recorded.mock.calls
      expect(calls.filter(([sql]) => sql.includes('integration_yida_config_actions')).map(([, params]) => params)).toEqual([
        [expect.any(String), actor.tenantId, actor.actorId, operator.actorId, 'save_setting', scope.targetRef, null, 1, null, 'committed', null],
      ])
      expect(calls.filter(([sql]) => sql.includes('FROM users')).map(([, params]) => params))
        .toEqual(Array.from({ length: 5 }, () => [operator.actorId]))
      expect(calls.filter(([sql]) => sql.includes('FROM subject_authorization_versions')).map(([, params]) => params))
        .toEqual(Array.from({ length: 5 }, () => [operator.actorId]))
      for (const [sql, params] of calls) {
        if (sql.includes('integration_yida_initialization_anchor')) expect(params).toEqual([actor.tenantId])
        if (/integration_yida_(target_settings|setting_operations)/u.test(sql)) expect(params?.slice(0, 2)).toEqual([actor.tenantId, actor.actorId])
      }
      expect(calls.filter(([sql]) => sql.includes('FROM role_permissions'))).toHaveLength(5)
    } finally { vi.restoreAllMocks(); vi.unstubAllEnvs() }
  })

  it.each([{}, { selection: raw }])('compares acknowledged source values and review receipts for %j', async extra => {
    const operator = { ...actor, actorId: 'synthetic-operator' }
    const f = fixture('string', 2, undefined, operator)
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      const record = { ...scope, version: 1, recordId: 'record' }
      const history = () => f.execute({ kind: 'history', ...scope, version: 1, recordIds: ['record'] })
      await f.save(definition('select', extra))
      await f.execute({ kind: 'draft', ...record })
      f.acknowledge()
      f.changeStatus('齐套')
      const ledgerId = 'synthetic-ledger'
      const changes = [{ fieldId: 'column', before: '备料', after: '齐套' }]
      const reviewToken = createHash('sha256').update(JSON.stringify(['material-review-v1', actor.tenantId, actor.actorId,
        record.sheetId, record.targetRef, record.version, record.recordId, 2, ledgerId, changes])).digest('hex')
      expect(await history()).toMatchObject({ items: [{ status: 'acknowledged', comparison: 'changed', changes, reviewToken }] })
      const reviewed = { comparison: 'reviewed', changes, reviewToken: null, reviewedAt: new Date(0).toISOString() }
      expect(await f.execute({ kind: 'review', ...record, ledgerId, reviewToken })).toMatchObject({ item: reviewed })
      expect(f.recorded).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.integration_yida_material_reviews'),
        [ledgerId, reviewToken, actor.actorId, 1, 2])
      expect(await history()).toMatchObject({ items: [reviewed] })
    } finally { vi.unstubAllEnvs() }
  })

  it.each([
    ['select', {}], ['radio', { selection: fixed }], ['multiSelect', { selection: mapped }],
    ['checkbox', { selection: { mode: 'fixed', values: options } }], ['multiSelect', {}],
    ['select', { selection: raw }], ['multiSelect', { selection: raw }],
  ] as const)('retains %s %j through save, list, state and selected-row draft', async (control, extra) => {
    const f = fixture()
    const input = definition(control, extra)
    if (input.config.fieldCatalog[0].selection === raw) delete input.config.fieldCatalog[0].options
    const saved = await f.save(input)
    expect(saved).toEqual({ ...scope, ...input, version: 1, enabled: true })
    expect(f.verifyTargetConnection).toHaveBeenCalledWith(actor, { targetRef: scope.targetRef, connectionId, config: input.config }, expect.anything())
    expect(f.hasVerifiedFormRead).toHaveBeenCalledWith(actor, expect.objectContaining({ draft: { config: input.config } }))
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [saved] })
    expect(await f.execute({ kind: 'state', ...scope, expectedVersion: 1, enabled: false })).toMatchObject({ config: input.config, version: 2, enabled: false })
    await f.execute({ kind: 'state', ...scope, expectedVersion: 2, enabled: true })
    await f.execute({ kind: 'draft', ...scope, version: 3, recordId: 'record' })
    expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ config: input.config,
      rowsText: JSON.stringify([{ status: '备料', idempotencyKey: 'synthetic-key' }]) }))
  })

  it('drops option snapshots from raw settings and requires options for every other mode', async () => {
    for (const snapshot of [[], options]) {
      const input = definition('checkbox', { selection: raw, options: snapshot })
      const saved = await fixture().save(input)
      delete input.config.fieldCatalog[0].options
      expect(saved).toEqual({ ...scope, ...input, version: 1, enabled: true })
    }
    for (const extra of [{}, { selection: fixed }, { selection: mapped }]) {
      const input = definition('multiSelect', extra)
      delete input.config.fieldCatalog[0].options
      await expect(fixture().save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
    }
  })

  it('retains the inclusive bounds of 64 options, values and entries', async () => {
    const values = Array.from({ length: 64 }, (_, i) => String(i))
    const entries = values.map(from => ({ from, values }))
    const input = definition('multiSelect', { options: values, selection: { mode: 'map', entries } })
    expect(await fixture().save(input)).toMatchObject({ config: input.config })
  })

  it('asks for a fresh read before writing, then stores closed if the proof is lost again', async () => {
    const f = fixture()
    const input = definition('checkbox', { selection: mapped })
    f.hasVerifiedFormRead.mockReturnValueOnce(false)
    await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_FORM_READ_REQUIRED' })
    f.verifyTargetConnection.mockResolvedValueOnce({ connectionVersion: 2, credentialGeneration: 1 })
    await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CONFLICT' })
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [] })
    f.hasVerifiedFormRead.mockReturnValueOnce(false)
    const body = { ...scope, ...input, expectedVersion: 0, enabled: true, confirmRequired: true, reread: 'retry' }
    expect(await f.post('save', body)).toMatchObject({ status: 200, result: { data: {
      ...input, version: 1, enabled: false, closedReason: 'FORM_READ_REQUIRED',
    } } })
    f.verifyTargetConnection.mockResolvedValueOnce({ connectionVersion: 2, credentialGeneration: 1 })
    expect(await f.post('save', { ...body, expectedVersion: 1 })).toMatchObject({ status: 200, result: { data: {
      version: 2, enabled: false, closedReason: 'CONNECTION_CHANGED',
    } } })
    expect(f.recorded.mock.calls.filter(([sql]) => sql.includes('integration_yida_config_actions'))).toHaveLength(2)
  })

  it.each(['failed', 'changed'] as const)('never treats a %s re-read as approval even if another valid proof exists', async reread => {
    const f = fixture()
    const body = { ...scope, ...definition('select'), expectedVersion: 0, enabled: true, confirmRequired: true }
    for (const extra of [{ reread: true }, { reread: 'ok' }, { reread: null }, { closedReason: 'KEY_MISMATCH' }, { notice: 'CREDENTIAL_MISMATCH' }]) {
      expect(await f.post('save', { ...body, ...extra })).toMatchObject({ status: 400 })
    }
    expect(await f.post('save', { ...body, reread })).toMatchObject({ status: 200, result: { data: {
      version: 1, enabled: false, closedReason: 'FORM_READ_REQUIRED',
    } } })
    expect(f.hasVerifiedFormRead).not.toHaveBeenCalled()
  })

  it.each(['KEY_MISMATCH', 'ORGANIZATION_MISMATCH'] as const)('stores %s until the next checked save, with no switch or draft bypass', async difference => {
    const f = fixture('string', 1)
    const input = product('select')
    await f.save(input)
    f.verifyTargetConnection.mockResolvedValueOnce({ connectionVersion: 1, credentialGeneration: 1, difference })
    const update = { kind: 'save' as const, ...scope, expectedVersion: 1, enabled: true, definition: { ...input, name: '已修改' } }
    const saved = await f.execute(update)
    expect(saved).toEqual({ ...scope, ...update.definition, version: 2, enabled: false, closedReason: difference })
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [saved] })
    for (const action of [{ kind: 'state' as const, ...scope, expectedVersion: 2, enabled: true },
      { kind: 'draft' as const, ...scope, version: 2, recordId: 'record' }, update]) {
      await expect(f.execute(action)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CONFLICT' })
    }
    expect(f.prepare).not.toHaveBeenCalled()
    expect(await f.execute({ kind: 'state', ...scope, expectedVersion: 2, enabled: false })).toMatchObject({ closedReason: difference })
    expect(await f.execute({ ...update, expectedVersion: 3 })).toEqual({ ...scope, ...update.definition, enabled: true, version: 4 })
  })

  it.each([true, false])('keeps enabled=%s on a credential-only difference and returns only a one-time notice', async enabled => {
    const f = fixture()
    f.verifyTargetConnection.mockResolvedValueOnce({ connectionVersion: 1, credentialGeneration: 1, difference: 'CREDENTIAL_MISMATCH' })
    const input = definition('select')
    const saved = await f.execute({ kind: 'save', ...scope, expectedVersion: 0, enabled, definition: input })
    const expected = { ...scope, ...input, version: 1, enabled }
    expect(saved).toEqual({ ...expected, notice: 'CREDENTIAL_MISMATCH' })
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [expected] })
    expect(f.hasVerifiedFormRead).toHaveBeenCalledWith(actor, expect.objectContaining({ connectionId, connectionVersion: 1 }))
  })

  it('rechecks the verified generation on save, even when the saved connection version stays the same', async () => {
    const f = fixture(), input = definition('select')
    f.verifyTargetConnection.mockImplementationOnce(async () => {
      f.changeCredentials()
      return { connectionVersion: 1, credentialGeneration: 1 }
    })
    await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CONFLICT' })
    expect(f.hasVerifiedFormRead).not.toHaveBeenCalled()
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [] })
    // A successful verification at generation two works and stores the same definition.
    expect(await f.save(input)).toEqual({ ...scope, ...input, version: 1, enabled: true })
  })

  it('names the actionable causes of a refused save in a header, behind the unchanged generic conflict', async () => {
    const f = fixture()
    const input = definition('select')
    const body = (expectedVersion: number) => ({ ...scope, ...input, expectedVersion, enabled: true, confirmRequired: true })
    const conflict = (reason?: string) => ({ status: 409, result: { ok: false, error: { code: 'YIDA_INITIALIZATION_CONFLICT' } }, reason })
    f.verifyTargetConnection.mockRejectedValueOnce(new YidaInitializationError('CONFLICT'))
    expect(await f.post('save', body(0))).toEqual(conflict('YIDA_SETTING_TARGET_MISMATCH'))
    f.verifyTargetConnection.mockResolvedValueOnce({ connectionVersion: 2, credentialGeneration: 1 })
    expect(await f.post('save', body(0))).toEqual(conflict('YIDA_SETTING_CONNECTION_CHANGED'))
    // Nothing stored for a version the page claims to have edited: no more precise cause to give.
    expect(await f.post('save', body(3))).toEqual(conflict())
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [] })

    expect(await f.post('save', body(0))).toMatchObject({ status: 200, reason: undefined })
    expect(await f.post('save', body(0))).toEqual(conflict('YIDA_SETTING_EXISTS'))
    expect(await f.post('save', body(2))).toEqual(conflict('YIDA_SETTING_CHANGED'))
    expect(await f.post('state', { ...scope, expectedVersion: 2, enabled: false })).toEqual(conflict('YIDA_SETTING_CHANGED'))
    expect(await f.post('draft', { ...scope, version: 2, recordId: 'record' })).toEqual(conflict())
    expect(await f.post('draft', { ...scope, recordId: 'record' })).toMatchObject({
      status: 409, result: { ok: false, error: { code: 'YIDA_OWNER_HTTP_REFRESH_REQUIRED', message: '请刷新页面后重试。' } },
    })
    // The operator can still store a complete mapping when its connection is no longer available.
    f.verifyTargetConnection.mockRejectedValueOnce(new YidaInitializationError('CONNECTION_REVOKED'))
    expect(await f.post('save', body(1))).toMatchObject({ status: 200, reason: undefined,
      result: { ok: true, data: { version: 2, enabled: false, closedReason: 'CONNECTION_REVOKED' } } })
    for (const code of ['DENIED', 'APP_MISMATCH', 'INPUT', 'CANCELLED', 'UNAVAILABLE']) {
      f.verifyTargetConnection.mockRejectedValueOnce(new YidaInitializationError(code))
      expect((await f.post('save', { ...body(2), reread: 'failed' })).status).not.toBe(200)
    }
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toMatchObject({ settings: [{ version: 2 }] })
  })

  it('lists the columns this account can read only for a page that asks for them', async () => {
    const f = fixture()
    const { sheetId } = scope
    expect((await f.post('list', { sheetId })).result).toEqual({ ok: true, data: { settings: [] } })
    const asked = await f.post('list', { sheetId, withColumns: true })
    expect(asked).toMatchObject({ status: 200, result: { ok: true } })
    // Exactly what a save accepts: the same rule, not what a view happens to show.
    expect((asked.result as { data: unknown }).data).toEqual({ settings: [],
      columnIds: ['key', 'column', 'f_quantity', ...identity.map(source => 'f_' + source)] })
    for (const extra of [{ withColumns: false }, { withColumns: 'true' }, { withColumns: true, viewId: 'view' }]) {
      expect(await f.post('list', { sheetId, ...extra })).toMatchObject({ status: 400, result: { ok: false } })
    }
  })

  it('rejects unbound or untyped choices and malformed rules before verifying any target', async () => {
    const f = fixture()
    const inherited = Object.assign(Object.create({ values: ['甲'] }), { mode: 'fixed' })
    const getter = Object.defineProperty({ mode: 'fixed' }, 'values', { enumerable: true, get() { throw new Error('Never read') } })
    const invalid: unknown[] = [null, {}, { mode: 'other' }, { ...raw, values: [] }, { ...raw, entries: [] },
      { ...fixed, entries: [] }, { ...mapped, values: [] },
      inherited, getter, { ...fixed, [Symbol('extra')]: true }, new Proxy(fixed, {}),
      { ...fixed, extra: true }, { mode: 'map', entries: [] }, { mode: 'map', entries: [...mapped.entries, ...mapped.entries] },
      { mode: 'map', entries: Array.from({ length: 65 }, (_, i) => ({ from: String(i), values: ['甲'] })) },
      { mode: 'map', entries: [{ ...mapped.entries[0], extra: true }] },
      ...['', '  ', ' a', 'a ', 'a\nb', 'a\u200bb', 'a'.repeat(129), 2].map(from => ({ mode: 'map', entries: [{ from, values: ['甲'] }] })),
      ...[null, [], ['甲', '甲'], ['甲', '丙'], [[1]], [true], Array(1), [' 甲'], ['甲\n'], ['甲'.repeat(129)]].map(values => ({ mode: 'fixed', values }))]
    const unbound = definition('select')
    unbound.config.fieldCatalog.push({ id: 'unused', control: 'select', required: false, options, selection: fixed })
    const wrongType = definition('checkbox', { selection: fixed })
    wrongType.config.fieldMap[0].type = 'number'
    const textControl = definition('text', { selection: fixed })
    delete textControl.config.fieldCatalog[0].options
    for (const input of [...invalid.map(selection => definition('multiSelect', { selection })), textControl,
      definition('select', { selection: mapped }), definition('radio', { selection: { ...fixed, values: options } }),
      definition('checkbox', { options: ['甲', '甲'] }), definition('multiSelect', { options: [] }),
      definition('select', { selection: raw, options: ['甲', '甲'] }), unbound, wrongType]) {
      await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
    }
    expect(f.verifyTargetConnection).not.toHaveBeenCalled()
    await expect(fixture('number').save(definition('checkbox', { selection: fixed }))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
  })

  // The send authority refuses such a row on every push (the key of a record already in the form is its form values).
  const same = { mode: 'map', entries: options.map(from => ({ from, values: [from] })) }
  const altered: Array<[string, Row]> = [['select', { selection: { mode: 'map', entries: [{ from: '甲', values: ['乙'] }] } }],
    ['select', { selection: { mode: 'map', entries: [...same.entries.slice(0, 1), { from: '丙', values: ['乙'] }] } }],
    ['radio', { selection: fixed }], ['multiSelect', {}], ['checkbox', { selection: mapped }], ['checkbox', { selection: same }]]
  it('slot 1 refuses to save an identity field that is not sent as it is; a plain choice or a same-value map is saved', async () => {
    const f = fixture('string', 1)
    for (const [control, extra] of altered) {
      await expect(f.save(product(control, extra))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
    }
    expect(f.verifyTargetConnection).not.toHaveBeenCalled()
    expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [] })
    for (const [control, extra] of [['text', { options: undefined }], ['select', {}], ['radio', { selection: same }],
      ['radio', { options: undefined, selection: raw }]] as const) {
      const input = JSON.parse(JSON.stringify(product(control, extra)))
      expect(await fixture('string', 1).save(input)).toMatchObject({ config: input.config, version: 1 })
    }
  })

  it('rejects raw multi-choice identity fields and raw project searches on slot 1 only', async () => {
    const f = fixture('string', 1)
    await expect(f.save(product('checkbox', { selection: raw }))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
    const input = product('select')
    Object.assign(input.config.fieldCatalog[0], { control: 'select', selection: raw })
    await expect(f.save(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
    expect(f.verifyTargetConnection).not.toHaveBeenCalled()
    input.config.businessKey = ['idempotencyKey']
    expect(await fixture().save(input)).toMatchObject({ config: input.config, version: 1 })
  })

  it('the rule is for saving only: a stored slot-1 setting of that kind still lists and toggles, and a managed target is not restricted', async () => {
    for (const [control, extra] of altered) {
      const definition = product(control, extra)
      const f = fixture('string', 1, { target_ref: scope.targetRef, version: 1, enabled: true, definition })
      expect(await f.execute({ kind: 'list', sheetId: scope.sheetId })).toEqual({ settings: [{ ...scope, ...definition, version: 1, enabled: true }] })
      expect(await f.execute({ kind: 'state', ...scope, expectedVersion: 1, enabled: false })).toMatchObject({ config: definition.config, version: 2 })
      await expect(f.execute({ kind: 'save', ...scope, expectedVersion: 2, enabled: true, definition })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT' })
      // The same columns on a managed target: its key is the server's creation identity, so nothing is refused.
      const managed = product(control, extra, 2)
      expect(await fixture().save(managed)).toMatchObject({ config: managed.config, version: 1 })
    }
  })
})
