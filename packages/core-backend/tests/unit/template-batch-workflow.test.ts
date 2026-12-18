/**
 * Batch-workflow descriptor, proposal rows, install remap, and record-free capture.
 * The real-database lock queue and install round-trip live in
 * tests/integration/multitable-batch-config-proposals.db.test.ts and are not run here.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Request } from 'express'

import {
  BATCH_PROPOSAL_INVALID_CODE,
  BATCH_PROPOSAL_INVALID_MESSAGE,
  deletePendingBatchConfigProposal,
  insertBatchConfigProposal,
  InvalidStoredBatchConfigProposalError,
  readPendingBatchWorkflowProposal,
} from '../../src/multitable/batch-config-proposals'
import {
  assertBindingsCoveredByLockedFields,
  assertFrozenBatchConfig,
  captureIncludedBatchWorkflow,
  createCaptureRecordFreeQuery,
  intersectReadableStructuralFields,
  lockSharedBatchConfig,
} from '../../src/multitable/batch-config-capture'
import { BatchPushError } from '../../src/multitable/batch-push'
import {
  customTemplateBatchWorkflowRejected,
  getCustomTemplate,
} from '../../src/multitable/custom-template-store'
import { buildRecordPatchContext, loadReadableRecordFieldIdsForAccess } from '../../src/routes/univer-meta'
import { installMultitableTemplate, type MultitableTemplate } from '../../src/multitable/template-library'
import {
  captureBatchWorkflowDescriptor,
  MultitableTemplateBatchWorkflowError,
  parseBatchWorkflowDescriptor,
  remapBatchWorkflowDescriptor,
  type BatchWorkflowDescriptor,
} from '../../src/multitable/template-batch-workflow'

const DEF = '11111111-1111-4111-8111-111111111111'
const OTHER_DEF = '22222222-2222-4222-8222-222222222222'
const SHEET = 'sheet_orders'
const TEMPLATE = 'tmpl_capture'
const MOVED = 'tmpl_moved'

const workflow = { templateId: 'approval-template', groupFieldIds: [] as string[], ownerFieldId: null }
const descriptor: BatchWorkflowDescriptor = {
  version: 1,
  definitionId: DEF,
  fields: [{ id: 'f1', type: 'string', required: true }],
  workflow,
  handlerResults: null,
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

function field(id: string, type = 'string', required = true) {
  return { id, type, required }
}

describe('batch workflow descriptor', () => {
  it('keeps template and definition ids and drops source field ids', () => {
    const captured = captureBatchWorkflowDescriptor({
      config: {
        fields: [field('fld_source_title')],
        workflow: { templateId: TEMPLATE, groupFieldIds: ['fld_source_status'], ownerFieldId: null },
        handlerResults: null,
      },
      publication: { definitionId: DEF, supportsOwners: false, handlerNodeKeys: ['handle'] },
      fields: [
        { sourceId: 'fld_source_title', currentType: 'string', readable: true, mutable: true, localId: 'f1', extractedType: 'string' },
        { sourceId: 'fld_source_status', currentType: 'select', readable: true, mutable: false, localId: 'f2', extractedType: 'select' },
      ],
    })
    const json = JSON.stringify(captured)
    expect(json).not.toContain('fld_source_title')
    expect(json).not.toContain('fld_source_status')
    expect(json).toContain(TEMPLATE)
    expect(json).toContain(DEF)
    expect(captured.fields).toEqual([field('f1')])
    expect(captured.workflow).toEqual({ templateId: TEMPLATE, groupFieldIds: ['f2'], ownerFieldId: null })
    expect(Object.keys(captured.workflow).sort()).toEqual(['groupFieldIds', 'ownerFieldId', 'templateId'])
  })

  it('rejects a hidden or missing binding instead of dropping it', () => {
    const input = {
      config: {
        fields: [field('fld_hidden')],
        workflow: { templateId: TEMPLATE, groupFieldIds: [], ownerFieldId: null },
        handlerResults: null,
      },
      publication: { definitionId: DEF, supportsOwners: false, handlerNodeKeys: [] },
      fields: [
        { sourceId: 'fld_hidden', currentType: 'string', readable: false, mutable: false, localId: null, extractedType: null },
      ],
    }
    expect(() => captureBatchWorkflowDescriptor(input)).toThrow(BatchPushError)
    try {
      captureBatchWorkflowDescriptor(input)
    } catch (error) {
      expect(error).toMatchObject({ status: 400, code: 'BATCH_WORKFLOW_BINDING_UNAVAILABLE' })
    }
  })

  it('rejects a stored type that no longer matches the extracted column', () => {
    expect(() => captureBatchWorkflowDescriptor({
      config: {
        fields: [field('fld_title', 'number')],
        workflow: { templateId: TEMPLATE, groupFieldIds: [], ownerFieldId: null },
        handlerResults: null,
      },
      publication: { definitionId: DEF, supportsOwners: false, handlerNodeKeys: [] },
      fields: [
        { sourceId: 'fld_title', currentType: 'string', readable: true, mutable: true, localId: 'f1', extractedType: 'string' },
      ],
    })).toThrow(expect.objectContaining({ code: 'BATCH_WORKFLOW_BINDING_UNAVAILABLE' }))
  })

  it('refuses a stale handler publication and an unknown handler node', () => {
    const fields = [
      { sourceId: 'fld_title', currentType: 'string', readable: true, mutable: true, localId: 'f1', extractedType: 'string' },
    ]
    const base = {
      fields: [] as unknown[],
      workflow: { templateId: TEMPLATE, groupFieldIds: [], ownerFieldId: null },
    }
    expect(() => captureBatchWorkflowDescriptor({
      config: { ...base, handlerResults: { definitionId: OTHER_DEF, byNode: { handle: [] } } },
      publication: { definitionId: DEF, supportsOwners: false, handlerNodeKeys: ['handle'] },
      fields,
    })).toThrow(expect.objectContaining({ status: 409, code: 'BATCH_HANDLER_CONFIG_CHANGED' }))
    expect(() => captureBatchWorkflowDescriptor({
      config: { ...base, handlerResults: { definitionId: DEF, byNode: { retired: [] } } },
      publication: { definitionId: DEF, supportsOwners: false, handlerNodeKeys: ['handle'] },
      fields,
    })).toThrow(expect.objectContaining({ status: 400, code: 'BATCH_HANDLER_NODE_INVALID' }))
  })

  it('requires a published workflow and a valid owner column', () => {
    expect(() => captureBatchWorkflowDescriptor({
      config: { fields: [], workflow: { templateId: null, groupFieldIds: [], ownerFieldId: null }, handlerResults: null },
      publication: null,
      fields: [],
    })).toThrow(expect.objectContaining({ code: 'BATCH_TEMPLATE_UNAVAILABLE' }))
    expect(() => captureBatchWorkflowDescriptor({
      config: {
        fields: [],
        workflow: { templateId: TEMPLATE, groupFieldIds: [], ownerFieldId: 'fld_owner' },
        handlerResults: null,
      },
      publication: { definitionId: DEF, supportsOwners: true, handlerNodeKeys: [] },
      fields: [
        { sourceId: 'fld_owner', currentType: 'person', readable: true, mutable: false, localId: 'f1', extractedType: 'person' },
      ],
    })).toThrow(expect.objectContaining({ code: 'BATCH_OWNER_CONFIG_INVALID' }))
  })

  it('rejects version, bounds, forbidden keys, mismatched handlers, and non-result types', () => {
    const reject = (value: unknown) => expect(() => parseBatchWorkflowDescriptor(value)).toThrow(MultitableTemplateBatchWorkflowError)
    reject({ ...descriptor, version: 2 })
    reject({ ...descriptor, definitionId: 'not-a-uuid' })
    reject({ ...descriptor, extra: true })
    reject({ ...descriptor, fields: Array.from({ length: 21 }, (_, index) => field(`f${index}`)) })
    reject({
      ...descriptor,
      workflow: { ...workflow, groupFieldIds: ['f1', 'f2', 'f3', 'f4'] },
    })
    reject({ ...descriptor, definitionId: null, handlerResults: { definitionId: DEF, byNode: {} } })
    reject({ ...descriptor, handlerResults: { definitionId: OTHER_DEF, byNode: {} } })
    reject({ ...descriptor, fields: [field('f1', 'person')] })
    const manyNodes = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`n${index}`, []]))
    reject({ ...descriptor, handlerResults: { definitionId: DEF, byNode: manyNodes } })
    const polluted = JSON.parse(JSON.stringify({
      ...descriptor,
      handlerResults: { definitionId: DEF, byNode: { handle: [] } },
    })) as { handlerResults: { byNode: Record<string, unknown> } }
    Object.defineProperty(polluted.handlerResults.byNode, 'constructor', { value: [], enumerable: true })
    reject(polluted)
    const proto = JSON.parse(`{"version":1,"definitionId":"${DEF}","fields":[],"workflow":{"templateId":"approval-template","groupFieldIds":[],"ownerFieldId":null},"handlerResults":{"definitionId":"${DEF}","byNode":{"__proto__":[]}}}`)
    reject(proto)
  })

  it('accepts an inherited handler map and a per-node override', () => {
    expect(parseBatchWorkflowDescriptor(descriptor).handlerResults).toBeNull()
    const custom = parseBatchWorkflowDescriptor({
      ...descriptor,
      handlerResults: { definitionId: DEF, byNode: { handle: [] } },
    })
    expect(custom.handlerResults).toEqual({ definitionId: DEF, byNode: { handle: [] } })
    expect(parseBatchWorkflowDescriptor({ ...descriptor, fields: [] }).fields).toEqual([])
  })

  it('remaps by the id provisioning returned, never by name', () => {
    const remapped = remapBatchWorkflowDescriptor(descriptor, new Map([
      ['f1', { id: 'fld_dest_actual', type: 'string' }],
    ]))
    expect(remapped.fields[0]?.id).toBe('fld_dest_actual')
    expect(JSON.stringify(remapped)).not.toContain('"f1"')
    expect(JSON.stringify(remapped)).not.toContain('Title')
    expect(() => remapBatchWorkflowDescriptor(descriptor, new Map())).toThrow(MultitableTemplateBatchWorkflowError)
    expect(() => remapBatchWorkflowDescriptor(descriptor, new Map([
      ['f1', { id: 'fld_dest_actual', type: 'number' }],
    ]))).toThrow(MultitableTemplateBatchWorkflowError)
  })

  it('fails a changed template or version without treating that as success', () => {
    expect(() => assertFrozenBatchConfig(
      { templateId: TEMPLATE, version: 4 },
      { templateId: MOVED, version: 4 },
    )).toThrow(expect.objectContaining({ code: 'BATCH_CONFIG_CHANGED' }))
    expect(() => assertFrozenBatchConfig(
      { templateId: TEMPLATE, version: 4 },
      { templateId: TEMPLATE, version: 5 },
    )).toThrow(expect.objectContaining({ code: 'BATCH_CONFIG_CHANGED' }))
  })

  it('intersects every selected structural field with the readable set before local ids exist', () => {
    const rows = [{ id: 'visible' }, { id: 'hidden-unrelated' }, { id: 'requested-but-hidden' }, { id: '' }]
    expect(intersectReadableStructuralFields(rows, new Set(['visible']), new Set(['visible', 'requested-but-hidden']))
      .map((row) => row.id)).toEqual(['visible'])
  })
})

describe('proposal persistence', () => {
  it('inserts a plain row and does not resurrect on conflict', async () => {
    const sql: string[] = []
    await insertBatchConfigProposal(async (statement) => {
      sql.push(statement)
      return { rows: [], rowCount: 1 }
    }, { sheetId: SHEET, proposal: descriptor, templateId: 'mtpl_test', definitionId: DEF })
    expect(sql[0]).toContain('INSERT INTO multitable_batch_config_proposals')
    expect(sql[0]).not.toContain('ON CONFLICT')
    expect(sql[0]).not.toContain('approval_definitions')
  })

  it('probes with to_regclass and skips read and delete when the table is absent', async () => {
    const sql: string[] = []
    const query = async (statement: string) => {
      sql.push(statement)
      if (statement.includes('to_regclass')) return { rows: [{ name: null }], rowCount: 1 }
      throw Object.assign(new Error('relation does not exist'), { code: '42P01' })
    }
    await expect(readPendingBatchWorkflowProposal(query, SHEET)).resolves.toBeNull()
    await expect(deletePendingBatchConfigProposal(query, SHEET)).resolves.toBeUndefined()
    expect(sql.length).toBe(2)
    expect(sql.every((statement) => statement.includes("to_regclass('multitable_batch_config_proposals')"))).toBe(true)
    expect(sql.some((statement) => statement.includes('SELECT proposal') || statement.includes('DELETE FROM'))).toBe(false)

    const missing = Object.assign(new Error('undefined table'), { code: '42P01' })
    await expect(insertBatchConfigProposal(async (statement) => {
      expect(statement).not.toContain('to_regclass')
      throw missing
    }, {
      sheetId: SHEET, proposal: descriptor, templateId: 'mtpl_test', definitionId: DEF,
    })).rejects.toBe(missing)

    const other = Object.assign(new Error('unique'), { code: '23505' })
    await expect(readPendingBatchWorkflowProposal(async () => { throw other }, SHEET)).rejects.toBe(other)
    await expect(deletePendingBatchConfigProposal(async (statement) => {
      if (statement.includes('to_regclass')) return { rows: [{ name: 'multitable_batch_config_proposals' }], rowCount: 1 }
      throw other
    }, SHEET)).rejects.toBe(other)
  })

  it('returns a stored descriptor and reports a missing row separately from malformed JSON', async () => {
    const leak = 'LEAK_TOKEN'
    const read = (proposal: unknown | 'none') => async (statement: string) => {
      if (statement.includes('to_regclass')) return { rows: [{ name: 'public.multitable_batch_config_proposals' }], rowCount: 1 }
      expect(statement).toContain('SELECT proposal FROM multitable_batch_config_proposals')
      return proposal === 'none' ? { rows: [], rowCount: 0 } : { rows: [{ proposal }], rowCount: 1 }
    }
    await expect(readPendingBatchWorkflowProposal(read(descriptor), SHEET)).resolves.toEqual(descriptor)
    await expect(readPendingBatchWorkflowProposal(read('none'), SHEET)).resolves.toBeNull()

    try {
      await readPendingBatchWorkflowProposal(read({ ...descriptor, leak }), SHEET)
      throw new Error('malformed proposal was treated as readable')
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidStoredBatchConfigProposalError)
      const invalid = error as InvalidStoredBatchConfigProposalError
      expect(invalid.status).toBe(409)
      expect(invalid.code).toBe(BATCH_PROPOSAL_INVALID_CODE)
      expect(invalid.message).toBe(BATCH_PROPOSAL_INVALID_MESSAGE)
      const text = `${invalid.message}\n${JSON.stringify(invalid)}`
      expect(text).not.toContain(leak)
      expect(text).not.toContain(DEF)
      expect(text).not.toContain('42P01')
    }
  })

  it('refuses to drop the proposal table while a row exists', () => {
    const source = readFileSync(
      new URL('../../src/db/migrations/zzzz20261213110000_multitable_batch_config_proposals.ts', import.meta.url),
      'utf8',
    )
    expect(source).toContain('LOCK TABLE multitable_batch_config_proposals IN ACCESS EXCLUSIVE MODE')
    expect(source).toContain('Cannot drop multitable_batch_config_proposals while pending proposals exist')
    expect(source).toContain('definition_id text')
    expect(source).not.toContain('definition_id text REFERENCES')
  })
})

describe('stored template whitelist', () => {
  async function load(sheet: Record<string, unknown>) {
    return getCustomTemplate(async () => ({
      rows: [{
        id: 'mtpl_whitelist',
        name: 'Named',
        description: '',
        category: 'Custom',
        icon: 'table',
        color: '#2563eb',
        definition: { sheets: [sheet] },
        created_by: 'user_tpl',
        created_at: '2026-12-13T00:00:00.000Z',
        visibility: 'private',
      }],
      rowCount: 1,
    }), 'tenant_a', 'mtpl_whitelist', 'user_tpl')
  }

  it('drops extra keys from a valid descriptor', async () => {
    const found = await load({
      id: 's1', name: 'S', fields: [], views: [],
      batchWorkflow: { ...descriptor, leak: 'LEAK_TOKEN_EXTRA' },
    })
    expect(found?.sheets[0]?.batchWorkflow).toEqual(descriptor)
    expect(JSON.stringify(found)).not.toContain('LEAK_TOKEN_EXTRA')
    expect(customTemplateBatchWorkflowRejected(found!)).toBe(false)
  })

  it('strips an invalid descriptor without throwing or leaking it', async () => {
    const found = await load({
      id: 's1', name: 'S', fields: [], views: [],
      batchWorkflow: { version: 2, leak: 'LEAK_TOKEN_INVALID' },
    })
    expect(found?.sheets[0]).not.toHaveProperty('batchWorkflow')
    expect(customTemplateBatchWorkflowRejected(found!)).toBe(true)
    expect(JSON.stringify(found)).not.toContain('LEAK_TOKEN_INVALID')
    expect(Object.keys(found!)).not.toContain('invalidBatchWorkflowSheets')
  })

  it('leaves a sheet without the key untouched', async () => {
    const sheet = { id: 's1', name: 'S', fields: [], views: [] }
    const found = await load(sheet)
    expect(found?.sheets[0]).toBe(sheet)
    expect(customTemplateBatchWorkflowRejected(found!)).toBe(false)
  })
})

function templateWith(batchWorkflow?: unknown): MultitableTemplate {
  return {
    id: 'mtpl_install',
    name: 'Installed',
    description: '',
    category: 'Custom',
    icon: 'table',
    color: '#2563eb',
    sheets: [{
      id: 's1',
      name: 'Orders',
      description: null,
      fields: [{ id: 'f1', name: 'Title', type: 'string', order: 0 }],
      views: [{ id: 'v1', name: 'All', type: 'grid' }],
      ...(batchWorkflow === undefined ? {} : { batchWorkflow: batchWorkflow as BatchWorkflowDescriptor }),
    }],
  }
}

function installQuery(log: string[], mode: 'ok' | 'missing-id' = 'ok') {
  const fields: Array<{ id: string; sheet_id: string; name: string; type: string; order: number }> = []
  const views = new Map<string, Record<string, unknown>>()
  const sheets = new Map<string, Record<string, unknown>>()
  return async (sql: string, params: unknown[] = []) => {
    const n = norm(sql)
    log.push(n)
    if (n.includes('meta_records')) throw new Error('meta_records')
    if (n.includes('multitable_batch_result_configs')) throw new Error('active config write')
    if (n.startsWith('SELECT id FROM meta_bases') || n.startsWith('SELECT id FROM meta_sheets') || n.startsWith('SELECT id FROM meta_views')) {
      return { rows: [], rowCount: 0 }
    }
    if (n.includes('INSERT INTO meta_bases')) {
      return {
        rows: [{ id: params[0], name: params[1], icon: params[2], color: params[3], owner_id: params[4], workspace_id: params[5] }],
        rowCount: 1,
      }
    }
    if (n.includes('INSERT INTO meta_sheets')) {
      sheets.set(String(params[0]), { id: params[0], base_id: params[1], name: params[2], description: params[3], system_kind: null })
      return { rows: [], rowCount: 1 }
    }
    if (n.includes('FROM meta_sheets') && n.includes('deleted_at IS NULL')) {
      const row = sheets.get(String(params[0]))
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (n.includes('FROM meta_fields') && n.includes('id = $1 AND sheet_id = $2')) return { rows: [], rowCount: 0 }
    if (n.includes('INSERT INTO meta_fields')) {
      fields.push({
        id: String(params[0]), sheet_id: String(params[1]), name: String(params[2]),
        type: String(params[3]), order: Number(params[5]),
      })
      return { rows: [], rowCount: 1 }
    }
    if (n.includes('FROM meta_fields') && n.includes('ANY')) {
      if (mode === 'missing-id') {
        return { rows: [{ id: 'not-the-planned-id', sheet_id: params[0], name: 'X', type: 'string', property: {}, order: 0 }], rowCount: 1 }
      }
      const ids = params[1] as string[]
      const rows = fields.filter((row) => ids.includes(row.id)).map((row) => ({ ...row, property: {} }))
      return { rows, rowCount: rows.length }
    }
    if (n.includes('INSERT INTO meta_views')) {
      views.set(String(params[0]), { id: params[0], sheet_id: params[1], name: params[2], type: params[3] })
      return { rows: [], rowCount: 1 }
    }
    if (n.includes('FROM meta_views') && n.includes('WHERE id = $1')) {
      const row = views.get(String(params[0]))
      return {
        rows: row ? [{ ...row, filter_info: null, sort_info: null, group_info: null, hidden_field_ids: [], config: {} }] : [],
        rowCount: row ? 1 : 0,
      }
    }
    if (n.includes('multitable_batch_config_proposals')) return { rows: [], rowCount: 1 }
    throw new Error(`Unhandled install SQL: ${n}`)
  }
}

describe('template install proposals', () => {
  it('writes one proposal from the installed field id and does not activate config', async () => {
    const log: string[] = []
    const result = await installMultitableTemplate({
      query: installQuery(log),
      templateId: 'mtpl_install',
      template: templateWith(descriptor),
      baseId: 'base_fixed',
      baseName: 'Installed',
    })
    expect(result.sheets[0]?.batchWorkflowPending).toBe(true)
    const proposalSql = log.filter((sql) => sql.includes('multitable_batch_config_proposals'))
    expect(proposalSql).toHaveLength(1)
    expect(proposalSql[0]).not.toContain('ON CONFLICT')
    expect(log.some((sql) => sql.includes('multitable_batch_result_configs'))).toBe(false)
    const inserted = log.find((sql) => sql.includes('INSERT INTO meta_fields'))
    expect(inserted).toBeTruthy()
  })

  it('throws before the proposal insert when ensureFields does not return the planned id', async () => {
    const log: string[] = []
    await expect(installMultitableTemplate({
      query: installQuery(log, 'missing-id'),
      templateId: 'mtpl_install',
      template: templateWith(descriptor),
      baseId: 'base_fixed',
      baseName: 'Installed',
    })).rejects.toBeInstanceOf(MultitableTemplateBatchWorkflowError)
    expect(log.some((sql) => sql.includes('multitable_batch_config_proposals'))).toBe(false)
  })

  it('rejects a malformed descriptor before any insert', async () => {
    let calls = 0
    const query = async () => {
      calls += 1
      return { rows: [], rowCount: 0 }
    }
    await expect(installMultitableTemplate({
      query,
      templateId: 'mtpl_install',
      template: templateWith({ version: 2 }),
      baseId: 'base_fixed',
    })).rejects.toBeInstanceOf(MultitableTemplateBatchWorkflowError)
    expect(calls).toBe(0)
  })
})

describe('capture lock order and readable intersection', () => {
  const fieldRows = [
    { id: 'fld_title', sheet_id: SHEET, name: '订单号', type: 'string', property: {}, order: 0 },
    { id: 'fld_status', sheet_id: SHEET, name: '状态', type: 'select', property: { options: [{ value: '待处理' }] }, order: 1 },
    {
      id: 'fld_secret', sheet_id: SHEET, name: 'HIDDEN_FIELD_NAME', type: 'select',
      property: { hidden: true, options: [{ value: 'HIDDEN_OPTION_TOKEN' }] }, order: 2,
    },
  ]
  const viewRows = [{ id: 'viw_1', sheet_id: SHEET, name: '全部', type: 'grid', group_info: {}, hidden_field_ids: [], config: {} }]
  const publication = {
    id: DEF,
    name: 'Flow',
    active_version_id: 'ver-1',
    latest_version_id: 'ver-1',
    form_schema: { fields: [] },
    runtime_graph: {
      nodes: [{ key: 'start', type: 'start', name: 'Start' }, { key: 'handle', type: 'handler', name: 'Handle' }],
      edges: [],
    },
  }

  function captureQuery(options: {
    user?: Record<string, unknown> | null
    projection?: boolean
    movedTemplate?: boolean
    bindSecret?: boolean
  } = {}) {
    const log: Array<{ sql: string; params: unknown[] }> = []
    let configReads = 0
    const query = async (sql: string, params: unknown[] = []) => {
      const n = norm(sql)
      log.push({ sql: n, params })
      if (n.includes('meta_records')) throw new Error(`meta_records SQL: ${n}`)
      if (n.startsWith('SAVEPOINT') || n.startsWith('RELEASE SAVEPOINT') || n.startsWith('ROLLBACK TO SAVEPOINT')) {
        return { rows: [], rowCount: 0 }
      }
      if (n.includes('COALESCE(is_active') && n.includes('FROM users')) {
        return { rows: options.user === undefined
          ? [{ role: 'admin', permissions: [], is_active: true, rbac_admin: false }]
          : (options.user ? [options.user] : []), rowCount: options.user === null ? 0 : 1 }
      }
      if (n.includes('SELECT role, department, is_admin FROM users')) {
        return { rows: [{ role: 'admin', department: null, is_admin: true }], rowCount: 1 }
      }
      if (n.includes('SELECT id FROM users')) return { rows: [{ id: params[0] }], rowCount: 1 }
      if (n.includes('user_permissions') || n.includes('role_permissions') || n.includes('permission_code')) {
        return { rows: [{ code: 'approvals:read', permission_code: 'approvals:read' }], rowCount: 1 }
      }
      if (n.includes('FROM user_roles')) return { rows: [], rowCount: 0 }
      if (n.includes('platform_member_group_members')) return { rows: [], rowCount: 0 }
      if (n.includes('FROM meta_bases')) {
        return { rows: [{ id: 'base_source', name: 'Ops', icon: 'table', color: '#111111' }], rowCount: 1 }
      }
      if (n.includes('LIMIT 50') && n.includes('FROM meta_sheets')) {
        return { rows: [{ id: SHEET, base_id: 'base_source', name: '订单', description: null, system_kind: null }], rowCount: 1 }
      }
      if (n.includes('base_id = $2') && n.includes('FROM meta_sheets')) {
        return { rows: options.projection ? [{ id: SHEET }] : [], rowCount: options.projection ? 1 : 0 }
      }
      if (n.includes('deleted_at FROM meta_sheets')) return { rows: [{ deleted_at: null }], rowCount: 1 }
      if (n.includes('spreadsheet_permissions') || n.includes('field_permissions')) return { rows: [], rowCount: 0 }
      if (n.includes('SELECT fields, version, workflow, handler_results')) {
        configReads += 1
        const templateId = options.movedTemplate && configReads > 1 ? MOVED : TEMPLATE
        const fields = options.bindSecret
          ? [field('fld_secret', 'select')]
          : [field('fld_title')]
        return {
          rows: [{
            fields,
            version: 4,
            workflow: { templateId, groupFieldIds: ['fld_status'], ownerFieldId: null },
            handler_results: null,
          }],
          rowCount: 1,
        }
      }
      if (n.includes('FOR SHARE') && n.includes('FROM approval_templates') && n.startsWith('SELECT id')) {
        return { rows: [{ id: params[0] }], rowCount: 1 }
      }
      if (n.includes('FOR SHARE') && n.includes('FROM meta_sheets') && n.startsWith('SELECT id')) {
        return { rows: [{ id: params[0] }], rowCount: 1 }
      }
      if (n.includes('FOR SHARE') && n.includes('FROM meta_fields')) return { rows: fieldRows, rowCount: fieldRows.length }
      if (n.includes('pg_advisory_xact_lock')) return { rows: [{}], rowCount: 1 }
      if (n.includes('FOR UPDATE')) throw new Error(`unexpected FOR UPDATE: ${n}`)
      if (n.includes('SELECT 1 FROM approval_templates')) return { rows: [{ ok: 1 }], rowCount: 1 }
      if (n.includes('runtime_graph')) return { rows: [publication], rowCount: 1 }
      if (n.includes('FROM meta_fields')) return { rows: fieldRows, rowCount: fieldRows.length }
      if (n.includes('FROM meta_views')) return { rows: viewRows, rowCount: viewRows.length }
      throw new Error(`Unhandled capture SQL: ${n}`)
    }
    return { log, query }
  }

  async function capture(options?: Parameters<typeof captureQuery>[0]) {
    const fake = captureQuery(options)
    const result = await captureIncludedBatchWorkflow({
      req: {} as Request,
      query: fake.query,
      requestAccess: { userId: 'user_admin', permissions: ['workflow:write'], isAdminRole: true },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: loadReadableRecordFieldIdsForAccess,
      buildPatchContext: buildRecordPatchContext,
    })
    return { ...fake, result }
  }

  it('locks the template before the advisory lock and keeps a hidden field out of the template', async () => {
    const { log, result } = await capture()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const json = JSON.stringify(result.sheets)
    expect(json).not.toContain('HIDDEN_FIELD_NAME')
    expect(json).not.toContain('HIDDEN_OPTION_TOKEN')
    expect(json).not.toContain('fld_secret')
    expect(json).not.toContain('fld_title')
    expect(json).toContain(TEMPLATE)
    expect(json).toContain(DEF)
    expect(log.some((entry) => entry.sql.includes('meta_records'))).toBe(false)
    const shareAt = log.findIndex((entry) => entry.sql.includes('FOR SHARE NOWAIT') && entry.sql.includes('approval_templates'))
    const fieldsAt = log.findIndex((entry) => entry.sql.includes('FOR SHARE NOWAIT') && entry.sql.includes('FROM meta_fields'))
    const advisoryAt = log.findIndex((entry) => entry.sql.includes('pg_advisory_xact_lock'))
    expect(shareAt).toBeGreaterThanOrEqual(0)
    expect(shareAt).toBeLessThan(fieldsAt)
    expect(fieldsAt).toBeLessThan(advisoryAt)
    expect(log[shareAt]?.params).toEqual([TEMPLATE])
    expect(log.some((entry) => entry.sql.includes('FOR UPDATE'))).toBe(false)
    expect(log.some((entry) => entry.sql.includes('FROM meta_fields') && entry.sql.includes('ANY($1'))).toBe(false)
  })

  it('fails a changed template after the lock and does not lock the new template', async () => {
    const seen = captureQuery({ movedTemplate: true })
    await expect(captureIncludedBatchWorkflow({
      req: {} as Request,
      query: seen.query,
      requestAccess: { userId: 'user_admin', permissions: [], isAdminRole: true },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: loadReadableRecordFieldIdsForAccess,
      buildPatchContext: buildRecordPatchContext,
    })).rejects.toMatchObject({ code: 'BATCH_CONFIG_CHANGED' })
    const shares = seen.log.filter((entry) => entry.sql.includes('FOR SHARE') && entry.sql.includes('approval_templates'))
    expect(shares.map((entry) => entry.params[0])).toEqual([TEMPLATE])
    expect(JSON.stringify(shares)).not.toContain(MOVED)
  })

  it('rejects a binding to a field the readable set excluded', async () => {
    await expect(capture({ bindSecret: true })).rejects.toMatchObject({
      status: 400,
      code: 'BATCH_WORKFLOW_BINDING_UNAVAILABLE',
    })
  })

  it('refuses an approval-projection sheet for a non-admin before any record probe', async () => {
    const seen = captureQuery({
      user: { role: 'user', permissions: [], is_active: true, rbac_admin: false },
      projection: true,
    })
    const result = await captureIncludedBatchWorkflow({
      req: {} as Request,
      query: seen.query,
      requestAccess: { userId: 'user_member', permissions: ['workflow:write'], isAdminRole: false },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: loadReadableRecordFieldIdsForAccess,
      buildPatchContext: buildRecordPatchContext,
    })
    expect(result).toMatchObject({ ok: false, status: 404 })
    expect(seen.log.some((entry) => entry.sql.includes('meta_records'))).toBe(false)
    expect(seen.log.some((entry) => entry.sql.includes('spreadsheet_permissions'))).toBe(false)
  })

  it('stops before the base lookup when the fresh user row is gone', async () => {
    const seen = captureQuery({ user: null })
    await expect(captureIncludedBatchWorkflow({
      req: {} as Request,
      query: seen.query,
      requestAccess: { userId: 'user_missing', permissions: ['workflow:write'], isAdminRole: false },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: loadReadableRecordFieldIdsForAccess,
      buildPatchContext: buildRecordPatchContext,
    })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
    expect(seen.log.some((entry) => entry.sql.includes('FROM meta_bases'))).toBe(false)
    expect(seen.log.some((entry) => entry.sql.includes('meta_records'))).toBe(false)
  })

  it('takes authority shares, the template share, the field snapshot, then the advisory lock', async () => {
    const seen: string[] = []
    const query = async (sql: string) => {
      seen.push(norm(sql))
      return { rows: [], rowCount: 0 }
    }
    await lockSharedBatchConfig(query, { userId: 'user_admin', baseId: 'base_source', sheetId: SHEET, templateId: TEMPLATE })
    const markers = seen.flatMap((sql) => {
      if (sql.includes('FROM meta_bases') && sql.includes('FOR SHARE')) return ['base-share']
      if (sql.includes('FROM meta_sheets') && sql.includes('FOR SHARE')) return ['sheet-share']
      if (sql.includes('approval_templates') && sql.includes('FOR SHARE NOWAIT')) return ['template-nowait']
      if (sql.includes('meta_fields') && sql.includes('FOR SHARE NOWAIT') && sql.includes('ORDER BY id')) return ['fields-nowait']
      if (sql.includes('pg_advisory_xact_lock')) return ['advisory']
      return []
    })
    expect(markers).toEqual(['base-share', 'sheet-share', 'template-nowait', 'fields-nowait', 'advisory'])
    expect(seen.some((sql) => sql.includes('FOR UPDATE'))).toBe(false)

    const bare: string[] = []
    await lockSharedBatchConfig(async (sql) => {
      bare.push(norm(sql))
      return { rows: [] }
    }, { userId: 'user_admin', baseId: 'base_source', sheetId: SHEET, templateId: null })
    expect(bare.some((sql) => sql.includes('approval_templates'))).toBe(false)
    expect(bare.some((sql) => sql.includes('FOR SHARE NOWAIT') && sql.includes('meta_fields'))).toBe(true)
    expect(bare.some((sql) => sql.includes('pg_advisory_xact_lock'))).toBe(true)
  })

  it('rejects a result, handler, group, or owner id that is outside the locked field snapshot', () => {
    const locked = [{ id: 'fld_title' }, { id: 'fld_status' }]
    expect(() => assertBindingsCoveredByLockedFields(locked, ['fld_title', 'fld_status'])).not.toThrow()
    for (const bindingIds of [
      ['fld_added'],
      ['fld_title', 'fld_handler_added'],
      ['fld_group_added'],
      ['fld_owner_added'],
    ]) {
      try {
        assertBindingsCoveredByLockedFields(locked, bindingIds)
        throw new Error(`accepted an unlocked field: ${bindingIds.join(',')}`)
      } catch (error) {
        expect(error).toBeInstanceOf(BatchPushError)
        expect(error).toMatchObject({ status: 409, code: 'BATCH_CONFIG_CHANGED' })
      }
    }
  })

  it('maps template lock contention to a retryable 409 and does not take the advisory lock', async () => {
    const seen: string[] = []
    const query = async (sql: string) => {
      const n = norm(sql)
      seen.push(n)
      if (n.includes('approval_templates') && n.includes('NOWAIT')) {
        throw Object.assign(new Error('could not obtain lock'), { code: '55P03' })
      }
      return { rows: [], rowCount: 0 }
    }
    await expect(lockSharedBatchConfig(query, {
      userId: 'user_admin', baseId: 'base_source', sheetId: SHEET, templateId: TEMPLATE,
    })).rejects.toMatchObject({ status: 409, code: 'BATCH_CONFIG_BUSY' })
    expect(seen.some((sql) => sql.includes('pg_advisory_xact_lock'))).toBe(false)
    expect(seen.some((sql) => sql.includes('FOR UPDATE'))).toBe(false)
  })

  const recordProbe = {
    status: 400,
    code: 'VALIDATION_ERROR',
    message: '当前字段需要查询业务记录才能核对，暂不能同时保存批次办理设置。请取消勾选该选项后重试。',
  }

  it('throws after a swallowed record probe and does not read the fallback mask', async () => {
    const seen = captureQuery()
    let patchCalled = false
    await expect(captureIncludedBatchWorkflow({
      req: {} as Request,
      query: seen.query,
      requestAccess: { userId: 'user_admin', permissions: ['workflow:write'], isAdminRole: true },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: async (query) => {
        try {
          await query('SELECT 1 FROM "public"."META_RECORDS"')
        } catch {
          // The native participant helper catches every error and returns an empty set.
        }
        return new Set(['fld_title', 'fallback-mask'])
      },
      buildPatchContext: async () => {
        patchCalled = true
        return { readableEchoFields: [], fieldPermissions: {} }
      },
    })).rejects.toMatchObject(recordProbe)
    expect(patchCalled).toBe(false)
    expect(seen.log.some((entry) => entry.sql.includes('meta_records'))).toBe(false)
  })

  it('throws after the patch callback swallows a record probe and does not use that mask', async () => {
    const seen = captureQuery()
    await expect(captureIncludedBatchWorkflow({
      req: {} as Request,
      query: seen.query,
      requestAccess: { userId: 'user_admin', permissions: ['workflow:write'], isAdminRole: true },
      baseId: 'base_source',
      sheetId: SHEET,
      requestedFieldIds: null,
      filterVisibleSheets: (rows) => rows,
      loadReadableFieldIds: async () => new Set(['fld_title', 'fld_status']),
      buildPatchContext: async (_req, query) => {
        try {
          await query('SELECT 1 FROM public."meta_records"')
        } catch {
          // Swallowed, then a full echo would let capture save.
        }
        return {
          readableEchoFields: [{ id: 'fld_title', type: 'string' }],
          fieldPermissions: { fld_title: { visible: true, readOnly: false } },
        }
      },
    })).rejects.toMatchObject(recordProbe)
    expect(seen.log.some((entry) => entry.sql.includes('meta_records'))).toBe(false)
  })
})

describe('capture record-free query wrapper', () => {
  const message = '当前字段需要查询业务记录才能核对，暂不能同时保存批次办理设置。请取消勾选该选项后重试。'
  const probes = [
    'SELECT 1 FROM meta_records',
    'SELECT 1 FROM META_RECORDS',
    'SELECT 1 FROM "meta_records"',
    'SELECT 1 FROM "META_RECORDS"',
    'SELECT 1 FROM public.meta_records',
    'SELECT 1 FROM "public"."meta_records"',
    'SELECT 1 FROM "Public" . "Meta_Records"',
    'SELECT 1\nFROM\nmeta_records r',
    // This capture-only boundary fails closed on ambiguous mentions too.
    "SELECT 'meta_records' AS label FROM meta_fields",
    'SELECT 1 FROM meta_fields -- meta_records',
    'SELECT 1 FROM meta_fields /* meta_records */',
    `SELECT "odd'identifier" FROM meta_records`,
  ]
  const allowed = [
    'SELECT id FROM meta_sheets',
    'SELECT 1 FROM meta_records_trash',
    'SELECT 1 FROM "meta_records_trash"',
  ]

  it('rejects quoted and schema-qualified record probes before delegating, and stays sticky', async () => {
    for (const sql of probes) {
      const delegated: string[] = []
      const guard = createCaptureRecordFreeQuery(async (statement) => {
        delegated.push(statement)
        return { rows: [] }
      })
      await expect(guard.query(sql)).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR', message })
      expect(guard.recordProbeAttempted()).toBe(true)
      await expect(guard.query('SELECT id FROM meta_sheets')).rejects.toMatchObject({ message })
      expect(delegated).toEqual([])
    }
  })

  it('delegates schema reads and distinct table identifiers', async () => {
    const delegated: string[] = []
    const guard = createCaptureRecordFreeQuery(async (statement) => {
      delegated.push(statement)
      return { rows: [{ id: 'row' }], rowCount: 1 }
    })
    for (const sql of allowed) {
      const result = await guard.query(sql)
      expect(result.rows).toEqual([{ id: 'row' }])
    }
    expect(delegated).toEqual(allowed)
    expect(guard.recordProbeAttempted()).toBe(false)
  })
})
