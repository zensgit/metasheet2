// YiDa standardization Y2: prepare a draft from a multitable sheet/view (owner's own permissions).
// Synthetic in-memory dependencies only; the plan builder is the actual plugin compiler.
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Request } from 'express'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
// Exercise the same mapping that the target settings page submits.
// eslint-disable-next-line import/no-relative-packages
import { buildTargetMapping, targetMappingRows } from '../../../../apps/web/src/services/integration/yidaTargetSettings'
import {
  parseYidaSheetSourceInput, readYidaHistoryPage, readYidaSelectedRow, readYidaSheetSourceRows, selectedSourceDigest, YIDA_SHEET_SOURCE_LIMITS,
  type YidaSheetSourceAccess, type YidaSheetSourceDependencies, type YidaSheetSourceField,
} from '../../src/integration/yida-sheet-source'
import { checkYidaSetting } from '../../src/integration/yida-target-settings'
import { projectYidaHistory } from '../../src/integration/yida-material-history'
import { yidaSheetViewFilter } from '../../src/integration/yida-sheet-source-host'
import { createYidaSourceBindingReauthorizer, createYidaSourceReauthorizationHostDependencies } from '../../src/integration/yida-source-reauthorization-host'

const root = path.resolve(__dirname, '..', '..', '..', '..')
const importNative = createRequire(import.meta.url)('../utils/yida-native-module-import.cjs') as (url: string) => Promise<Record<string, unknown>>
type Data = Record<string, unknown>
type Compiled = { planDigest: string; locatorDigest: string; plan: { rows: Array<{ payload: Data; localBusinessKey: string }> }; rowSpecs: unknown }
let compile: (input: { config: Data; rowsText: string; allocation: Data }) => Compiled
let compileSend: (input: Data) => Compiled & { rowSpecs: Data[]; source: Data }

const config = () => ({ version: 2, kind: 'yida-form-protocol-static', intent: 'create',
  target: { appType: 'synthetic_sheet_app', formUuid: 'synthetic_sheet_form' },
  businessKey: ['projectNo', 'lineId', 'parentCode'], emptyKeyFields: ['parentCode'],
  fieldCatalog: [{ id: 'project', control: 'text', required: true }, { id: 'line', control: 'text', required: true },
    { id: 'parent', control: 'text', required: false }, { id: 'qty', control: 'number', required: true },
    { id: 'description', control: 'text', required: false }],
  fieldMap: [{ source: 'projectNo', target: 'project', type: 'string', required: true },
    { source: 'lineId', target: 'line', type: 'string', required: true },
    { source: 'parentCode', target: 'parent', type: 'string', required: false },
    { source: 'quantity', target: 'qty', type: 'number', required: true },
    { source: 'description', target: 'description', type: 'string', required: false }] })
const columns = [{ fieldId: 'fld_project', source: 'projectNo' }, { fieldId: 'fld_line', source: 'lineId' },
  { fieldId: 'fld_parent', source: 'parentCode' }, { fieldId: 'fld_qty', source: 'quantity' },
  { fieldId: 'fld_desc', source: 'description' }]
const fields: YidaSheetSourceField[] = [
  { id: 'fld_project', type: 'string' }, { id: 'fld_line', type: 'string' }, { id: 'fld_parent', type: 'string' },
  { id: 'fld_qty', type: 'number' }, { id: 'fld_desc', type: 'string' }, { id: 'fld_status', type: 'select' },
  { id: 'fld_formula', type: 'formula' }, { id: 'fld_secret', type: 'string' }, { id: 'fld_link', type: 'link' },
]
function record(id: string, line: string, qty: number, extra: Data = {}) {
  return { id, data: { fld_project: 'SYN-P1', fld_line: line, fld_qty: qty, fld_desc: 'synthetic part ' + line,
    fld_status: 'open', fld_secret: 'synthetic-unreadable', ...extra } }
}
type Leaf = { fieldId: string; value: unknown }
type Node = { conjunction: 'and'; conditions: Leaf[] }
function harness(patch: Partial<{ access: Partial<YidaSheetSourceAccess>; records: Array<{ id: string; data: unknown }>
  readableFields: string[]; readableRecords: string[] | null; view: { sheetId: string; filterInfo: unknown } | null }> = {}) {
  const calls: string[] = []
  const records = patch.records ?? [record('rec_1', 'SYN-L1', 6), record('rec_2', 'SYN-L2', 4), record('rec_3', 'SYN-L3', 2)]
  const dependencies: YidaSheetSourceDependencies = {
    async resolveAccess(_req, sheetId) {
      calls.push('access:' + sheetId)
      return { userId: 'synthetic-owner', isAdminRole: false, canRead: true, canExport: true, live: true, bounded: false,
        capabilities: { canRead: true }, ...patch.access }
    },
    async loadFields() { calls.push('fields'); return fields },
    async readableFieldIds(_sheet, userId) {
      calls.push('field-permissions:' + userId)
      return new Set(patch.readableFields ?? fields.filter(field => field.id !== 'fld_secret').map(field => field.id))
    },
    async loadView(viewId) { calls.push('view:' + viewId); return patch.view === undefined ? null : patch.view },
    async loadRecords(_sheet, limit) { calls.push('records:' + limit); return records.slice(0, limit) },
    async readableRecordIds(_sheet, userId, _admin, ids) {
      calls.push('record-permissions:' + userId)
      return new Set(patch.readableRecords === null || patch.readableRecords === undefined ? ids : patch.readableRecords)
    },
    filter: {
      parse: filterInfo => (filterInfo ?? null) as Node | null,
      prune: (node, keep) => {
        const kept = (node as Node).conditions.filter(leaf => keep(leaf))
        return kept.length ? { conjunction: 'and', conditions: kept } : null
      },
      leaves: node => (node as Node).conditions,
      evaluate: (node, leaf) => (node as Node).conditions.every(condition => leaf(condition)),
      leafMatches: (_type, value, leaf) => value === (leaf as Leaf).value,
      effectiveType: field => field.type,
    },
  }
  return { dependencies, calls }
}
const req = {} as Request
const source = (extra: Data = {}) => parseYidaSheetSourceInput({ kind: 'sheet', sheetId: 'sheet_synthetic', columns, ...extra })
async function code(promise: Promise<unknown>) {
  try { await promise } catch (error) {
    expect(Object.keys(error as object).sort()).toEqual(['code', 'name'])
    expect((error as Error).message).toBe((error as { code: string }).code)
    return (error as { code: string }).code
  }
  return 'NO_ERROR'
}

beforeAll(async () => {
  const compiler = await importNative(pathToFileURL(path.join(root, 'plugins/plugin-integration-core/lib/yida-draft-plan.mjs')).href)
  compile = compiler.compileYidaDraft as typeof compile
  compileSend = compiler.compileYidaSendDraft as typeof compileSend
})

describe('YiDa sheet/view source (Y2)', () => {
  it('parity: the plan built from sheet rows equals the plan built from the equivalent pasted rowsText', async () => {
    const { dependencies } = harness()
    const read = await readYidaSheetSourceRows(req, source(), dependencies)
    expect(read.rowCount).toBe(3)
    // What an owner would paste for the same three rows (empty parent omitted, as the grid shows it).
    const pasted = JSON.stringify([
      { projectNo: 'SYN-P1', lineId: 'SYN-L1', quantity: 6, description: 'synthetic part SYN-L1' },
      { projectNo: 'SYN-P1', lineId: 'SYN-L2', quantity: 4, description: 'synthetic part SYN-L2' },
      { projectNo: 'SYN-P1', lineId: 'SYN-L3', quantity: 2, description: 'synthetic part SYN-L3' },
    ])
    expect(read.rowsText).toBe(pasted)
    const fromSheet = compile({ config: config(), rowsText: read.rowsText, allocation: { mode: 'original' } })
    const fromPaste = compile({ config: config(), rowsText: pasted, allocation: { mode: 'original' } })
    expect(fromSheet.planDigest).toBe(fromPaste.planDigest)
    expect(fromSheet.plan).toEqual(fromPaste.plan)
    expect(fromSheet.rowSpecs).toEqual(fromPaste.rowSpecs)
    // Allocation consumes the same rows shape too.
    const allocation = { mode: 'equal_integer', projects: ['SYN-P1', 'SYN-P2'], projectField: 'projectNo', quantityField: 'quantity' }
    expect(compile({ config: config(), rowsText: read.rowsText, allocation }).planDigest)
      .toBe(compile({ config: config(), rowsText: pasted, allocation }).planDigest)
  })

  it('reads only with the owner permissions: no read/export, a dead or People sheet, an unreadable column are refused', async () => {
    for (const [access, expected] of [[{ canRead: false }, 'YIDA_SHEET_SOURCE_DENIED'], [{ canExport: false }, 'YIDA_SHEET_SOURCE_DENIED'],
      [{ userId: null }, 'YIDA_SHEET_SOURCE_DENIED'], [{ live: false }, 'YIDA_SHEET_SOURCE_NOT_FOUND'],
      [{ bounded: true }, 'YIDA_SHEET_SOURCE_DENIED']] as const) {
      const { dependencies, calls } = harness({ access })
      expect(await code(readYidaSheetSourceRows(req, source(), dependencies))).toBe(expected)
      expect(calls.some(call => call.startsWith('records:'))).toBe(false)
    }
    // A column the owner cannot read looks exactly like an unknown column.
    for (const fieldId of ['fld_secret', 'fld_missing']) {
      const { dependencies, calls } = harness()
      const input = parseYidaSheetSourceInput({ kind: 'sheet', sheetId: 'sheet_synthetic', columns: [...columns.slice(0, 4), { fieldId, source: 'description' }] })
      expect(await code(readYidaSheetSourceRows(req, input, dependencies))).toBe('YIDA_SHEET_SOURCE_INPUT')
      expect(calls.some(call => call.startsWith('records:'))).toBe(false)
    }
    for (const fieldId of ['fld_formula', 'fld_link']) {
      const { dependencies } = harness()
      const input = parseYidaSheetSourceInput({ kind: 'sheet', sheetId: 'sheet_synthetic', columns: [...columns.slice(0, 4), { fieldId, source: 'description' }] })
      expect(await code(readYidaSheetSourceRows(req, input, dependencies))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
    }
  })

  it('records the owner cannot read never reach rowsText; the read is the owner request actor', async () => {
    const { dependencies, calls } = harness({ readableRecords: ['rec_1', 'rec_3'] })
    const read = await readYidaSheetSourceRows(req, source(), dependencies)
    expect(read.rowCount).toBe(2)
    expect(read.rowsText.includes('SYN-L2')).toBe(false)
    expect(read.rowsText.includes('synthetic-unreadable')).toBe(false)
    expect(calls).toEqual(['access:sheet_synthetic', 'fields', 'field-permissions:synthetic-owner',
      'records:' + (YIDA_SHEET_SOURCE_LIMITS.maxScan + 1), 'record-permissions:synthetic-owner'])
  })

  it('a view filter narrows the rows; a view of another sheet is 404; a computed filter leaf is refused', async () => {
    const filtered = harness({ view: { sheetId: 'sheet_synthetic', filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_line', value: 'SYN-L2' }] } } })
    const read = await readYidaSheetSourceRows(req, source({ viewId: 'view_synthetic' }), filtered.dependencies)
    expect(read.rowCount).toBe(1)
    expect(JSON.parse(read.rowsText)).toEqual([{ projectNo: 'SYN-P1', lineId: 'SYN-L2', quantity: 4, description: 'synthetic part SYN-L2' }])
    // A leaf on an unreadable field is dropped (grid parity), never used as an oracle.
    const hidden = harness({ view: { sheetId: 'sheet_synthetic', filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_secret', value: 'x' }] } } })
    expect((await readYidaSheetSourceRows(req, source({ viewId: 'view_synthetic' }), hidden.dependencies)).rowCount).toBe(3)
    const foreign = harness({ view: { sheetId: 'sheet_other', filterInfo: null } })
    expect(await code(readYidaSheetSourceRows(req, source({ viewId: 'view_synthetic' }), foreign.dependencies))).toBe('YIDA_SHEET_SOURCE_NOT_FOUND')
    const missing = harness({ view: null })
    expect(await code(readYidaSheetSourceRows(req, source({ viewId: 'view_synthetic' }), missing.dependencies))).toBe('YIDA_SHEET_SOURCE_NOT_FOUND')
    const computed = harness({ view: { sheetId: 'sheet_synthetic', filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_formula', value: 1 }] } } })
    expect(await code(readYidaSheetSourceRows(req, source({ viewId: 'view_synthetic' }), computed.dependencies))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
  })

  it('reads are bounded and refused past a bound, never truncated; empty and non-scalar cells are closed', async () => {
    const scan = Array.from({ length: YIDA_SHEET_SOURCE_LIMITS.maxScan + 1 }, (_, index) => record('rec_' + index, 'L' + index, 1))
    expect(await code(readYidaSheetSourceRows(req, source(), harness({ records: scan }).dependencies))).toBe('YIDA_SHEET_SOURCE_LIMIT')
    const many = Array.from({ length: YIDA_SHEET_SOURCE_LIMITS.maxRows + 1 }, (_, index) => record('rec_' + index, 'L' + index, 1))
    expect(await code(readYidaSheetSourceRows(req, source(), harness({ records: many }).dependencies))).toBe('YIDA_SHEET_SOURCE_LIMIT')
    const exact = many.slice(0, YIDA_SHEET_SOURCE_LIMITS.maxRows)
    expect((await readYidaSheetSourceRows(req, source(), harness({ records: exact }).dependencies)).rowCount).toBe(YIDA_SHEET_SOURCE_LIMITS.maxRows)
    const wide = Array.from({ length: 40 }, (_, index) => record('rec_' + index, 'L' + index, 1, { fld_desc: 'x'.repeat(4000) }))
    expect(await code(readYidaSheetSourceRows(req, source(), harness({ records: wide }).dependencies))).toBe('YIDA_SHEET_SOURCE_LIMIT')
    expect(await code(readYidaSheetSourceRows(req, source(), harness({ records: [] }).dependencies))).toBe('YIDA_SHEET_SOURCE_INPUT')
    for (const value of [['a'], { nested: true }, Number.NaN]) {
      const rows = [record('rec_1', 'SYN-L1', 1, { fld_desc: value })]
      expect(await code(readYidaSheetSourceRows(req, source(), harness({ records: rows }).dependencies))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
    }
  })

  it('errors are values-free fixed codes; a dependency failure closes to UNAVAILABLE', async () => {
    const { dependencies } = harness()
    const broken: YidaSheetSourceDependencies = { ...dependencies, async loadRecords() { throw new Error('SYNTHETIC SYN-L1 synthetic part') } }
    let caught: unknown
    try { await readYidaSheetSourceRows(req, source(), broken) } catch (error) { caught = error }
    expect((caught as Error).message).toBe('YIDA_SHEET_SOURCE_UNAVAILABLE')
    expect(JSON.stringify(caught).includes('SYN-L1')).toBe(false)
    expect('cause' in (caught as object)).toBe(false)
  })

  it('the source body is a closed shape: kind sheet, sheetId, optional viewId, 1..64 unique columns', () => {
    for (const bad of [null, [], { kind: 'sql', sheetId: 's', columns }, { kind: 'sheet', columns },
      { kind: 'sheet', sheetId: 's', columns: [] }, { kind: 'sheet', sheetId: 's', columns, extra: 1 },
      { kind: 'sheet', sheetId: ' s', columns }, { kind: 'sheet', sheetId: 's', columns: [{ fieldId: 'a', source: 'b', x: 1 }] },
      { kind: 'sheet', sheetId: 's', columns: [{ fieldId: 'a', source: 'b' }, { fieldId: 'a', source: 'c' }] },
      { kind: 'sheet', sheetId: 's', columns: [{ fieldId: 'a', source: 'b' }, { fieldId: 'c', source: 'b' }] },
      { kind: 'sheet', sheetId: 's', columns: [{ fieldId: 'a', source: 'has space' }] },
      { kind: 'sheet', sheetId: 's', columns: Array.from({ length: 65 }, (_, index) => ({ fieldId: 'f' + index, source: 's' + index })) }]) {
      expect(() => parseYidaSheetSourceInput(bad)).toThrow('YIDA_SHEET_SOURCE_INPUT')
    }
    expect(parseYidaSheetSourceInput({ kind: 'sheet', sheetId: 's', viewId: 'v', columns: [{ fieldId: 'a', source: 'b' }] }))
      .toEqual({ sheetId: 's', viewId: 'v', columns: [{ fieldId: 'a', source: 'b' }] })
  })

  // ---- Source binding (design baseline v2.3 §7.2): only a registered project sheet yields a binding ----
  const keyed: YidaSheetSourceField[] = fields.map(field => field.id === 'fld_line'
    ? { ...field, property: { stockPreparation: { ownership: 'plm_system', preserveOnRefresh: true, required: true, key: true } } } : field)
  function registered(patch: Parameters<typeof harness>[0] = {}, keyFields = keyed) {
    const { dependencies, calls } = harness(patch)
    const bound: YidaSheetSourceDependencies = { ...dependencies,
      async loadFields() { calls.push('fields'); return keyFields },
      async resolveProjectSheet(_req, sheetId) { calls.push('registry:' + sheetId); return { projectNo: 'SYN-P1' } } }
    return { dependencies: bound, calls }
  }
  describe('date columns', () => {
    const day = '2026-09-18', iso = '2026-09-17T16:00:00.000Z'
    const actor = { fixedOwnerId: 'synthetic-owner', tenantId: 'synthetic-tenant', operatorId: 'synthetic-operator' }
    const scope = { sheetId: 'sheet_synthetic', version: 1, targetRef: 'target' }
    const allocation = { mode: 'original' }
    afterEach(() => vi.unstubAllEnvs())

    function dated(value: unknown, from?: string[], type: 'date' | 'string' = 'date') {
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
      const catalog = { appType: 'APP', formUuid: 'FORM', connectionId: 'connection',
        fields: [{ fieldId: 'due', label: 'Day', parentId: null, componentName: from ? 'SelectField' : 'TextField' }] }
      const available = [{ id: 'fld_desc', name: 'Day', type }]
      const rows = targetMappingRows(catalog, available, false)
      if (from) {
        rows[0].optionsText = 'A\nB'
        rows[0].selection = { mode: 'map', entries: from.map(key => ({ from: key, values: [key === day ? 'B' : 'A'] })) }
      }
      const mapping = buildTargetMapping(catalog, rows, available, false)
      const input = { ...scope, ...mapping }
      const alias = input.columns[0].source
      const row = record('rec_1', 'SYN-L1', 1, { fld_desc: value })
      const { dependencies } = registered({ records: [row] }, keyed.map(f => f.id === 'fld_desc' ? available[0] : f))
      const read = () => readYidaSelectedRow(req, input, dependencies, row.id, 1, input.config)
      const history = () => readYidaHistoryPage(req, input, dependencies, [row.id], 1)
      return { input, alias, row, dependencies, read, history }
    }

    it('compiles the grid day into text and option payloads for all three stored forms', async () => {
      for (const from of [undefined, [day]]) {
        for (const raw of [day, iso, Date.parse(iso)]) {
          const { read, history, input, alias, row } = dated(raw, from)
          const result = (await read())!
          expect(JSON.parse(result.rowsText)[0][alias]).toBe(day)
          expect(JSON.parse((await history())[0].read!.rowsText)[0][alias]).toBe(raw)
          expect(row.data.fld_desc).toBe(raw)
          expect(result.sourceDigest).toBe(selectedSourceDigest(row.data, null))
          expect(result.binding!.profileDigest).toBe(result.sourceDigest)
          const compiled = compileSend({ config: input.config, rowsText: result.rowsText, sourceBinding: result.binding, allocation })
          expect(compiled.plan.rows[0].payload).toEqual({ due: from ? 'B' : day })
          expect(compileSend(compiled.source).planDigest).toBe(compiled.planDigest)
        }
      }
    })

    it('uses the instance zone in bulk and single reads and leaves string cells unchanged', async () => {
      const { dependencies, read, alias, input } = dated(iso)
      const bulk = () => readYidaSheetSourceRows(req, source({ columns: [...input.columns, columns[1]] }), dependencies)
      expect(JSON.parse((await bulk()).rowsText)[0][alias]).toBe(day)
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'America/New_York')
      for (const result of [await bulk(), await read()]) expect(JSON.parse(result!.rowsText)[0][alias]).toBe('2026-09-17')
      const unchanged = dated(iso, [iso, day], 'string')
      expect(JSON.parse((await unchanged.read())!.rowsText)[0][alias]).toBe(iso)
    })

    it('keeps a fresh sheet day when two days send the same option', async () => {
      const earlier = '2026-09-17'
      const { dependencies, row, alias, input, read } = dated(earlier, [earlier, day])
      input.config.fieldCatalog[0] = { id: 'due', control: 'select', required: false, options: ['A', 'B'],
        selection: { mode: 'map', entries: [earlier, day].map(from => ({ from, values: ['B'] })) } }
      const sheet = source({ columns: [...input.columns, { fieldId: 'fld_line', source: 'idempotencyKey' }] })
      const prepare = async () => {
        const { rowsText, binding } = await readYidaSheetSourceRows(req, sheet, dependencies, input.config)
        return compileSend({ config: input.config, rowsText, sourceBinding: binding, allocation })
      }
      const first = await prepare()
      Object.assign(row.data, { fld_desc: day })
      const next = await prepare()
      expect(next.planDigest).not.toBe(first.planDigest)
      expect(next.rowSpecs).toEqual(first.rowSpecs)
      expect((await read())!.binding!.dateAliases).toEqual([alias])
    })

    it('uses the day shown by the grid for full-width times and keeps the original in history', async () => {
      for (const raw of ['2026-09-17T16：00Z', '2026-09-17T１６:００Z', '2026-09-17 16：00:00+00']) {
        const { dependencies, read, history, alias, input } = dated(raw)
        const bulk = await readYidaSheetSourceRows(req, source({ columns: [...input.columns, columns[1]] }), dependencies)
        for (const result of [bulk, (await read())!]) expect(JSON.parse(result.rowsText)[0][alias]).toBe('2026-09-17')
        expect(JSON.parse((await history())[0].read!.rowsText)[0][alias]).toBe(raw)
      }
    })

    it('keeps blank dates empty and rejects invalid dates without echoing cells', async () => {
      for (const raw of [null, undefined, '']) {
        const { read, alias } = dated(raw)
        expect(JSON.parse((await read())!.rowsText)[0][alias] ?? '').toBe('')
      }
      for (const raw of ['invalid', '\u000b', '2026-02-30', '2026-09-17T16:00:00+99:00', 0.5, 9e15, true, {}]) {
        expect(await code(dated(raw).read())).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
      }
    })

    it('keeps the literal day option when a timestamp also maps to that day', async () => {
      const { input, read } = dated(day, [day, iso])
      for (const exact of [false, true]) {
        if (exact) input.config.fieldCatalog[0] = { id: 'due', control: 'select', required: false, options: [day, iso] }
        const { rowsText, binding } = (await read())!
        const compiled = compileSend({ config: input.config, rowsText, sourceBinding: binding, allocation })
        expect(compiled.plan.rows[0].payload.due).toBe(exact ? day : 'B')
      }
    })

    it('refuses legacy and mixed raw-date options before drafting, without blocking history', async () => {
      for (const from of [[iso], [day, iso]]) {
        const { input, alias, read, history } = dated(iso, from)
        const old = (await history())[0].read!
        const rowsText = JSON.stringify([{ [alias]: iso, idempotencyKey: old.binding!.records[0].keyValue }])
        const sourceBinding = old.binding!
        expect(compileSend({ config: input.config, rowsText, sourceBinding, allocation }).plan.rows[0].payload.due).toBe('A')
        expect(await code(read())).toBe('YIDA_SHEET_SOURCE_DATE_MAPPING')
      }
    })

    it('checks every v3 copy of a date before choosing a different option', async () => {
      const { input, dependencies, alias, row } = dated(iso)
      const sheet = source({ columns: [...input.columns, columns[1]] })
      const choice = { id: 'choice', control: 'select', required: false, options: [iso, day] }
      const copy = { transform: 'copy', copyOf: 'due', type: 'string', required: false }
      const v3 = { ...config(), version: 3, businessKey: ['line'], emptyKeyFields: [],
        fieldMap: [
          { ...copy, target: 'other' }, { ...copy, target: 'choice' },
          { transform: 'direct', source: alias, target: 'due', type: 'string', required: false },
          { transform: 'direct', source: 'lineId', target: 'line', type: 'string', required: true },
        ],
        fieldCatalog: [
          { id: 'line', control: 'text', required: true }, { id: 'due', control: 'text', required: false },
          { id: 'other', control: 'radio', required: false, options: [day] }, choice,
        ] }
      const read = () => readYidaSheetSourceRows(req, sheet, dependencies, v3)
      for (const control of ['select', 'radio']) {
        choice.control = control
        expect(await code(read())).toBe('YIDA_SHEET_SOURCE_DATE_MAPPING')
      }
      const payload = async () => {
        const { rowsText, binding } = await read()
        return compileSend({ config: v3, rowsText, sourceBinding: binding, allocation }).plan.rows[0].payload
      }
      choice.options = [day]
      expect(await payload()).toMatchObject({ due: day, choice: day, other: day })
      choice.options = [iso, day]
      Object.assign(row.data, { fld_desc: day })
      expect(await payload()).toMatchObject({ due: day, choice: day, other: day })
    })

    it('refuses to change a v2 or v3 business key when reading a sheet draft', async () => {
      const { input, dependencies, alias } = dated(iso)
      const sheet = source({ columns: [...input.columns, columns[1]] })
      const v2 = { ...input.config, businessKey: [alias] }
      const v3 = { ...v2, version: 3, businessKey: ['due'], fieldMap: [{ ...v2.fieldMap[0], transform: 'direct' }] }
      for (const config of [v2, v3]) {
        expect(await code(readYidaSheetSourceRows(req, sheet, dependencies, config))).toBe('YIDA_SHEET_SOURCE_DATE_MAPPING')
      }
    })

    it('keeps both create fences and the source binding across upgrade, but detects a same-day raw edit under lock', async () => {
      const { input, read, alias, row } = dated(iso)
      const current = (await read())!
      const { rawDates: _raw, dateAliases: _aliases, ...sourceBinding } = current.binding!
      const rowsText = JSON.stringify([{ [alias]: iso, idempotencyKey: sourceBinding.records[0].keyValue }])
      const before = compileSend({ config: input.config, sourceBinding, rowsText, allocation })
      const after = compileSend({ config: input.config, sourceBinding: current.binding, rowsText: current.rowsText, allocation })
      for (const digest of ['businessKeyDigest', 'creationIdentityDigest', 'sourceRecordDigest']) {
        expect(after.rowSpecs[0][digest]).toMatch(/^[0-9a-f]{64}$/u)
        expect(after.rowSpecs[0][digest]).toBe(before.rowSpecs[0][digest])
      }
      expect(after.rowSpecs[0].payloadDigest).not.toBe(before.rowSpecs[0].payloadDigest)
      expect(after.planDigest).not.toBe(before.planDigest)
      const trx = { async query(sql: string) {
        const rows = sql.includes('integration_yida_setting_operations')
          ? [{ sheet_id: scope.sheetId, record_id: row.id, enabled: true, closed_reason: null, version: 1, current_version: 1,
            view_id: null, source_digest: current.sourceDigest }] : [{ data: row.data }]
        return { rows, rowCount: 1 }
      } }
      const check = () => checkYidaSetting(trx, actor, scope.targetRef, 'op', { sheetId: scope.sheetId, recordId: row.id }, true)
      expect(await check()).toBe(true)
      Object.assign(row.data, { fld_desc: Date.parse(iso) })
      const edited = (await read())!
      expect(edited.rowsText).toBe(current.rowsText)
      expect(edited.sourceDigest).not.toBe(current.sourceDigest)
      expect(await check()).toBe(false)
    })

    it('compares the original date cell for both legacy and upgraded acknowledged snapshots', async () => {
      const { input, row, alias, history, dependencies, read } = dated(iso)
      const original = (await read())!
      const { rawDates: _raw, dateAliases: _aliases, ...legacy } = original.binding!
      const prior = { ...legacy.records[0], sheetId: input.sheetId, keyFieldId: legacy.keyFieldId, fieldBindings: legacy.fieldBindings }
      const context = { tenantId: actor.tenantId, workspaceId: null, ownerId: actor.fixedOwnerId }
      const delivery = { record_id: row.id, version: 1, status: 'acknowledged', updated_at: new Date(0), id: 'delivery',
        snapshot_encrypted: 'enc:synthetic', source_digest: original.sourceDigest, grant_id: 'grant', operation_id: 'op',
        row_key: 'row', plan_revision: 'revision', source_record_digest: 'record', payload_digest: 'payload' }
      const trx = { async query(sql: string) {
        const rows = sql.includes('integration_yida_delivery_ledger') ? [delivery]
          : sql.includes('meta_records') ? [{ data: row.data, version: 1 }]
            : sql.includes('integration_yida_material_reviews') ? [] : [{ version: 1 }]
        return { rows, rowCount: 1 }
      } }
      for (const snapshot of [
        { sourceBinding: legacy, rowsText: JSON.stringify([{ [alias]: iso, idempotencyKey: prior.keyValue }]) },
        { sourceBinding: original.binding, rowsText: original.rowsText },
      ]) {
        const envelope = { ...context, purpose: 'yida-send-approval', schemaVersion: 1, actorId: actor.fixedOwnerId,
          grantId: 'grant', executionPayloadDigest: 'payload', selection: { ...context, targetRef: scope.targetRef,
            operationId: 'op', rowKey: 'row', planDigest: 'revision', sourceRecordDigest: 'record', sourceBinding: prior,
            source: { ...snapshot, allocation, config: input.config } } }
        const compare = async () => projectYidaHistory(trx, {
          security: { decrypt: async () => JSON.stringify(envelope) }, reauthorizeSourceBinding: async () => ({ authorized: true }),
        }, actor, input, dependencies.filter, { ...scope, kind: 'history', recordIds: [row.id] }, await history())
        row.data.fld_desc = iso
        expect(await compare()).toMatchObject({ items: [{ comparison: 'unchanged', changes: [] }] })
        row.data.fld_desc = '2026-09-17T17:00:00.000Z'
        expect(await compare()).toMatchObject({ items: [{ changes: [{ fieldId: 'fld_desc', before: iso, after: row.data.fld_desc }] }] })
      }
    })
  })
  const visible = { fieldId: 'fld_status', operator: 'is', value: 'open' }
  const viewFilter = { conjunction: 'and', conditions: [visible] }
  function selected(filterInfo: unknown, readableFields?: string[]) {
    const sheetId = 'sheet_synthetic'
    const { dependencies } = registered({ readableFields, view: { sheetId, filterInfo } })
    return readYidaSelectedRow(req, source({ viewId: 'view_synthetic', columns: columns.filter(c => c.fieldId !== 'fld_line') }), {
      ...dependencies, filter: yidaSheetViewFilter,
      async loadRecord(sheet, id) {
        expect([sheet, id]).toEqual([sheetId, 'rec_1'])
        return [record(id, 'SYN-L1', 6)]
      },
      async loadRecords() { throw new Error('unexpected full scan') },
    }, 'rec_1', 1)
  }
  it('reads a bounded history page once, checks every id, and never reuses decisions on refresh', async () => {
    const input = source({ viewId: 'view_synthetic', columns: columns.filter(c => c.fieldId !== 'fld_line') })
    const ids = ['rec_1', 'rec_2']
    const access = { readableRecords: [...ids], view: { sheetId: input.sheetId, filterInfo: viewFilter } }
    const { dependencies, calls } = registered(access)
    const query = () => readYidaHistoryPage(req, input, {
      ...dependencies, filter: yidaSheetViewFilter,
      async loadSelectedRecords(sheetId, selected) {
        calls.push('page')
        expect([sheetId, selected]).toEqual([input.sheetId, ids])
        return [record('rec_2', 'SYN-L2', 7, { fld_status: 'closed' }), record('rec_1', 'SYN-L1', 6)]
      },
      async loadRecords() { throw new Error('unexpected full scan') },
    }, ids, 1)
    const page = await query()
    expect(page.map(item => [item.recordId, item.read?.rowCount ?? 0])).toEqual([['rec_1', 1], ['rec_2', 0]])
    for (const key of ['page', 'fields', 'view:view_synthetic', 'record-permissions:synthetic-owner']) {
      expect(calls.filter(item => item === key)).toHaveLength(1)
    }
    access.readableRecords.pop()
    expect(await code(query())).toBe('YIDA_SHEET_SOURCE_DENIED')
    expect(calls.filter(item => item === 'page')).toHaveLength(2)
    expect(await code(readYidaHistoryPage(req, input, dependencies, Array.from({ length: 21 }, (_, i) => String(i)), 1)))
      .toBe('YIDA_SHEET_SOURCE_INPUT')
  })
  it('a missing or unreadable selected row gets one denial, distinct from a readable filtered row', async () => {
    const input = source({ columns: columns.filter(c => c.fieldId !== 'fld_line') })
    for (const records of [[], [record('rec_1', 'SYN-L1', 6)]]) {
      const { dependencies } = registered({ readableRecords: [] })
      expect(await code(readYidaSelectedRow(req, input, { ...dependencies, async loadRecord() { return records } }, 'rec_1', 1)))
        .toBe('YIDA_SHEET_SOURCE_DENIED')
    }
    expect(await selected({ conditions: [{ ...visible, value: 'closed' }] })).toBeNull()
  })
  it('managed views reject dropped conditions, incompatible operators and unreadable filter-only columns', async () => {
    for (const filter of [{}, { conditions: [] }, viewFilter, { conditions: [viewFilter, { fieldId: 'fld_qty', operator: 'between', value: [5, 7] }] }]) {
      const result = await selected(filter)
      expect(result?.rowCount).toBe(1)
      expect(Object.values(result!.binding!.fieldBindings)).not.toContain('fld_status')
      expect(result?.rowsText).not.toContain('open')
    }
    expect(await selected({ conditions: [{ ...visible, value: 'closed' }] })).toBeNull()
    expect(await code(selected(viewFilter, fields.filter(f => f.id !== 'fld_status').map(f => f.id)))).toBe('YIDA_SHEET_SOURCE_DENIED')
    const invalid = [
      { fieldId: 'fld_qty' }, { ...visible, operator: 'unsupported' }, { fieldId: 'fld_formula', operator: 'isEmpty' },
      { fieldId: 'fld_qty', operator: 'contains', value: '6' }, { fieldId: 'fld_qty', operator: 'between', value: [5, 'invalid'] },
      { ...visible, operator: 'isAnyOf', value: [] }, { ...visible, operator: 'contains', value: '' },
      { conditions: [visible, { fieldId: 'fld_qty' }] },
    ]
    for (const leaf of invalid) {
      expect(await code(selected({ conditions: [visible, leaf] }))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
    }
    expect(await code(selected({ conditions: [{ fieldId: 'fld_qty' }] }))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
  })
  it('D21 rechecks an unmapped view field and evaluates its current type and locked value without changing legacy bindings', async () => {
    const actor = { tenantId: 'tenant', actorId: 'operator', workspaceId: null }
    const fixedOwnerId = 'owner'
    const binding = { sheetId: 'sheet_synthetic', recordId: 'rec_1', keyFieldId: 'fld_line', keyValue: 'SYN-L1',
      projectNo: 'SYN-P1', fieldBindings: { line: 'fld_line', quantity: 'fld_qty' }, fieldDependencies: { qty: ['fld_qty'] } }
    let readable = true, type = 'select', value = 'open', enabled = true, current = true, queries = 0, withView = true
    const trx = { async query(sql: string, params?: unknown[]) {
      queries++
      expect(sql).toContain('integration_yida_setting_operations')
      expect(params).toEqual(['op', actor.tenantId, fixedOwnerId, binding.sheetId, binding.recordId])
      return { rows: [{ enabled, current_version: current, view_id: 'v', found_id: 'v', filter_info: withView ? viewFilter : null }] }
    } }
    const authorize = createYidaSourceBindingReauthorizer({
      ...createYidaSourceReauthorizationHostDependencies(),
      async sessionReplicationRole() { return 'origin' },
      async lockProjectRegistration() { return { sheetId: binding.sheetId, status: 'active' } },
      async lockAuthority(_trx, { actorId }) {
        expect(actorId).toBe(actor.actorId)
        return { permissionCodes: [], isAdmin: false, record: {
          sheetId: binding.sheetId, recordId: binding.recordId, deletedAt: null,
          data: record('rec_1', 'SYN-L1', 6, { fld_status: value }).data,
        } }
      },
      async resolveSheetAccess(_trx, { userId }) {
        expect(userId).toBe(actor.actorId)
        return { canRead: true, canExport: true, bounded: false, live: true, capabilities: {} }
      },
      async loadFields() { return keyed.map(field => field.id === 'fld_status' ? { ...field, type } : field) },
      async readableFieldIds(_trx, _sheetId, userId) {
        expect(userId).toBe(actor.actorId)
        return new Set(keyed.filter(f => readable || f.id !== 'fld_status').map(f => f.id))
      },
      async readableRecordIds(_trx, _sheetId, userId) {
        expect(userId).toBe(actor.actorId)
        return new Set([binding.recordId])
      },
    })
    const check = () => authorize(trx, actor, binding, { operationId: 'op', fixedOwnerId })
    expect(await check()).toEqual({ authorized: true })
    readable = false
    expect(await check()).toEqual({ authorized: false, code: 'FIELD' })
    expect(await authorize(trx, actor, binding)).toEqual({ authorized: true })
    expect(queries).toBe(2)
    readable = true
    withView = false
    type = 'date'
    value = '2026-09-18'
    const dated = { ...binding, fieldBindings: { ...binding.fieldBindings, day: 'fld_status' },
      fieldDependencies: { ...binding.fieldDependencies, due: ['fld_status'] } }
    const replay = (day: string) => authorize(trx, actor, dated, { operationId: 'op', fixedOwnerId, selectedRow: { day } })
    expect(await replay('2026-09-17T16:00:00.000Z')).toEqual({ authorized: false, code: 'CONFLICT' })
    expect(await replay(value)).toEqual({ authorized: true })
    const previous = { operationId: 'op', fixedOwnerId, selectedRow: { day: '2026-09-17T16:00:00.000Z' } }
    expect(await authorize(trx, actor, { ...dated, keyFieldId: 'fld_status', keyValue: value }, previous))
      .toEqual({ authorized: false, code: 'CONFLICT' })
    expect(await authorize(trx, actor, dated, { ...previous, config: { fieldMap: [{ source: 'day', target: 'due' }],
      fieldCatalog: [{ id: 'due', selection: { mode: 'fixed', values: ['holiday'] } }] } })).toEqual({ authorized: true })
    const matchingDay = await replay(value)
    value = '2026-09-17T16：00Z'
    expect(await replay('2026-09-17')).toEqual(matchingDay)
    expect(await replay('2026-09-18')).toMatchObject({ code: 'CONFLICT' })
    withView = true
    value = 'open'
    type = 'number'
    expect(await check()).toEqual({ authorized: false, code: 'FIELD' })
    type = 'select'
    value = 'closed'
    expect(await check()).toEqual({ authorized: false, code: 'RECORD' })
    current = false
    expect(await check()).toEqual({ authorized: false, code: 'CONFLICT' })
    current = true
    enabled = false
    expect(await check()).toEqual({ authorized: false, code: 'CONFLICT' })
  })
  it('a registered sheet read yields the binding: key column, alias map and one record per row; rowsText is unchanged', async () => {
    const { dependencies, calls } = registered({ readableRecords: ['rec_1', 'rec_3'] })
    const read = await readYidaSheetSourceRows(req, source(), dependencies)
    const plain = await readYidaSheetSourceRows(req, source(), harness({ readableRecords: ['rec_1', 'rec_3'] }).dependencies)
    expect(read.rowsText).toBe(plain.rowsText)
    expect(read.binding).toEqual({ sheetId: 'sheet_synthetic', keyFieldId: 'fld_line',
      fieldBindings: { projectNo: 'fld_project', lineId: 'fld_line', parentCode: 'fld_parent', quantity: 'fld_qty', description: 'fld_desc' },
      records: [{ recordId: 'rec_1', keyValue: 'SYN-L1', projectNo: 'SYN-P1' }, { recordId: 'rec_3', keyValue: 'SYN-L3', projectNo: 'SYN-P1' }] })
    expect(Object.isFrozen(read.binding) && Object.isFrozen(read.binding!.records) && Object.isFrozen(read.binding!.records[0])).toBe(true)
    expect(calls).toContain('registry:sheet_synthetic')
    // The compiler accepts exactly this shape and binds every row.
    const compiled = compile({ config: config(), rowsText: read.rowsText, allocation: { mode: 'original' }, sourceBinding: read.binding } as Parameters<typeof compile>[0])
    expect((compiled.rowSpecs as Array<{ creationIdentityDigest?: string }>).every(spec => /^[0-9a-f]{64}$/.test(String(spec.creationIdentityDigest)))).toBe(true)
    // An unregistered sheet, or a host without the registry dependency, reads unbound (no binding key at all).
    const unregistered = { ...dependencies, async resolveProjectSheet() { return null } }
    expect(Object.hasOwn(await readYidaSheetSourceRows(req, source(), unregistered), 'binding')).toBe(false)
    expect(Object.hasOwn(plain, 'binding')).toBe(false)
  })
  it('a registered sheet is never drafted unbound: a missing or doubled key column and a row without a key are refused before rowsText', async () => {
    // The key column must be among the read columns.
    const withoutKey = parseYidaSheetSourceInput({ kind: 'sheet', sheetId: 'sheet_synthetic', columns: columns.filter(column => column.fieldId !== 'fld_line') })
    expect(await code(readYidaSheetSourceRows(req, withoutKey, registered().dependencies))).toBe('YIDA_SHEET_SOURCE_INPUT')
    // Exactly one key column.
    expect(await code(readYidaSheetSourceRows(req, source(), registered({}, fields).dependencies))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
    const doubled = keyed.map(field => field.id === 'fld_project' ? { ...field, property: { stockPreparation: { key: true } } } : field)
    expect(await code(readYidaSheetSourceRows(req, source(), registered({}, doubled).dependencies))).toBe('YIDA_SHEET_SOURCE_UNSUPPORTED')
    // Every bound row needs a non-empty, trimmed key cell.
    for (const bad of [undefined, '', ' SYN-L2', 7]) {
      const records = [record('rec_1', 'SYN-L1', 6), { id: 'rec_2', data: { ...record('rec_2', 'SYN-L2', 4).data, fld_line: bad } }]
      expect(await code(readYidaSheetSourceRows(req, source(), registered({ records }).dependencies))).toBe('YIDA_SHEET_SOURCE_INPUT')
    }
    // The same rows on an unregistered sheet are read unbound; the key column is then an ordinary column.
    expect((await readYidaSheetSourceRows(req, withoutKey, harness().dependencies)).rowCount).toBe(3)
  })
})
