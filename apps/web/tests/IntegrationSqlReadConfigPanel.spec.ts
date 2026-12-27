import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App as VueApp, type Component } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import IntegrationSqlReadConfigPanel from '../src/components/integration/IntegrationSqlReadConfigPanel.vue'
import {
  buildSqlReadConfig,
  isSupportedSqlObjectName,
  isSupportedSqlSourceName,
  isSupportedSqlTargetName,
  normalizeSqlReadSchema,
  SQL_LARGE_READ_MAX_ROWS,
  SQL_READ_MAX_ROWS,
  validateSqlReadConfig,
} from '../src/services/integration/sqlReadConfig'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(status: number, code: string, message: string, details: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message, details } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const DEFAULT_OBJECTS = [
  { name: 'material', label: '物料表', kind: 'table' },
  { name: 'inventory.stock', label: '库存视图', kind: 'view' },
  { name: 'bad-table', label: '特殊表', kind: 'table' },
]

const DEFAULT_SCHEMAS: Record<string, unknown[]> = {
  material: [
    { name: 'id', type: 'text', nullable: false },
    { name: 'name', type: 'text', nullable: true },
    { name: 'bad-column', type: 'text', nullable: true },
  ],
  'inventory.stock': [
    { name: 'sku', type: 'text', nullable: false },
    { name: 'quantity', type: 'number', nullable: true },
  ],
  'bad-table': [{ name: 'id', type: 'text', nullable: false }],
}

interface ApiOverrides {
  objects?: unknown[] | Response
  schemas?: Record<string, unknown[] | Response>
  probe?: unknown | Response
  save?: unknown | Response
  approve?: unknown | Response
}

function installApi(overrides: ApiOverrides = {}): void {
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.includes('/objects')) {
      return overrides.objects instanceof Response || overrides.objects instanceof Promise
        ? overrides.objects
        : jsonResponse(overrides.objects ?? DEFAULT_OBJECTS)
    }
    if (url.includes('/schema?')) {
      const object = new URLSearchParams(url.split('?')[1]).get('object') ?? ''
      const schema = overrides.schemas?.[object] ?? DEFAULT_SCHEMAS[object] ?? []
      return schema instanceof Response ? schema : jsonResponse({ object, fields: schema })
    }
    if (url.includes('/read-source-probe')) {
      return overrides.probe instanceof Response || overrides.probe instanceof Promise
        ? overrides.probe
        : jsonResponse(overrides.probe ?? { ok: true, recordCount: 1, capReached: false })
    }
    if (url.endsWith('/read-source-configs?workspaceId=workspace_1') && options?.method === 'POST') {
      const body = JSON.parse(String(options.body)) as { config: unknown }
      return overrides.save instanceof Response || overrides.save instanceof Promise
        ? overrides.save
        : jsonResponse(overrides.save ?? {
          id: 'cfg_1',
          version: 1,
          status: 'draft',
          config: body.config,
          reused: false,
          contentKey: 'content_1',
        })
    }
    if (url.includes('/read-source-configs/') && url.includes('/approve')) {
      return overrides.approve instanceof Response
        ? overrides.approve
        : jsonResponse(overrides.approve ?? {
          id: 'cfg_1',
          systemId: 'sys_sql',
          object: 'material',
          mode: 'single_record',
          version: 1,
          status: 'approved',
          contentKey: 'content_1',
          createdBy: null,
          updatedAt: null,
        })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
}

async function flushUi(cycles = 5): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

function q<T extends HTMLElement>(root: HTMLElement, testid: string): T {
  const element = root.querySelector<T>(`[data-testid="${testid}"]`)
  if (!element) throw new Error(`Missing ${testid}`)
  return element
}

function maybe<T extends HTMLElement>(root: HTMLElement, testid: string): T | null {
  return root.querySelector<T>(`[data-testid="${testid}"]`)
}

function setInput(root: HTMLElement, testid: string, value: string): void {
  const input = q<HTMLInputElement>(root, testid)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function setSelect(root: HTMLElement, testid: string, value: string): void {
  const select = q<HTMLSelectElement>(root, testid)
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function setField(root: HTMLElement, source: string, checked: boolean): void {
  const input = q<HTMLInputElement>(root, `sql-field-${source}`)
  input.checked = checked
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

interface MountedPanel {
  root: HTMLDivElement
  props: { systemId: string; systemName: string; canWrite: boolean; workspaceId: string }
  saved: ReturnType<typeof vi.fn>
  approved: ReturnType<typeof vi.fn>
  closed: ReturnType<typeof vi.fn>
  unmount: () => void
}

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null

function mountPanel(canWrite = true): MountedPanel {
  container = document.createElement('div')
  document.body.appendChild(container)
  const props = reactive({
    systemId: 'sys_sql',
    systemName: '合成 SQL 连接',
    canWrite,
    workspaceId: 'workspace_1',
  })
  const saved = vi.fn()
  const approved = vi.fn()
  const closed = vi.fn()
  app = createApp({
    render: () => h(IntegrationSqlReadConfigPanel as unknown as Component, {
      ...props,
      onSaved: saved,
      onApproved: approved,
      onClose: closed,
    }),
  })
  app.mount(container)
  return {
    root: container,
    props,
    saved,
    approved,
    closed,
    unmount: () => {
      app?.unmount()
      app = null
      container?.remove()
      container = null
    },
  }
}

async function chooseMaterial(root: HTMLElement): Promise<void> {
  await flushUi()
  expect(q(root, 'sql-object').querySelector('option[value="material"]')).not.toBeNull()
  setSelect(root, 'sql-object', 'material')
  expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('material')
  await flushUi()
  expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('material')
}

async function prepareSingle(root: HTMLElement): Promise<void> {
  await chooseMaterial(root)
  setField(root, 'id', true)
  setSelect(root, 'sql-key-field', 'id')
  await nextTick()
  setInput(root, 'sql-probe-key', '  SYNTH-001  ')
  await flushUi()
}

async function runSuccessfulProbe(root: HTMLElement): Promise<void> {
  q<HTMLButtonElement>(root, 'sql-probe').click()
  await flushUi()
}

async function prepareProbed(root: HTMLElement): Promise<void> {
  await prepareSingle(root)
  await runSuccessfulProbe(root)
}

function requestBody(test: RegExp): Record<string, unknown> {
  const call = [...apiFetchMock.mock.calls].reverse().find(([url]) => test.test(String(url)))
  if (!call) throw new Error(`No request matching ${test}`)
  return JSON.parse(String(call[1]?.body)) as Record<string, unknown>
}

describe('SQL read config pure helpers', () => {
  it('builds the exact trimmed shape and omits keyField only when no key is chosen', () => {
    const single = buildSqlReadConfig({
      systemId: ' sys_sql ',
      object: ' inventory.stock ',
      mode: 'single_record',
      keyField: ' id ',
      fieldMap: [{ source: ' id ', target: ' record_id ' }],
    })
    expect(single).toEqual({
      version: 1,
      systemId: 'sys_sql',
      requiredKind: 'data-source:sql-readonly',
      object: 'inventory.stock',
      mode: 'single_record',
      operations: ['read'],
      keyField: 'id',
      fieldMap: [{ source: 'id', target: 'record_id' }],
    })
    expect(Object.keys(single).sort()).toEqual([
      'fieldMap', 'keyField', 'mode', 'object', 'operations', 'requiredKind', 'systemId', 'version',
    ])
    const list = buildSqlReadConfig({
      systemId: 'sys_sql', object: 'material', mode: 'list_page', keyField: '  ', fieldMap: [{ source: 'id', target: 'id' }],
    })
    expect('keyField' in list).toBe(false)
    expect(JSON.stringify(list)).not.toContain('null')
  })

  it('enforces table, source, target, uniqueness, and 1–50 mapping rules', () => {
    expect(isSupportedSqlObjectName('table_1')).toBe(true)
    expect(isSupportedSqlObjectName('schema_1.table_1')).toBe(true)
    expect(isSupportedSqlObjectName('a'.repeat(64))).toBe(true)
    for (const invalid of ['', 'a.b.c', '.table', 'table.', 'bad-table', '物料表', 'my table', '1table', 'a'.repeat(65)]) {
      expect(isSupportedSqlObjectName(invalid)).toBe(false)
    }
    expect(isSupportedSqlSourceName(`_${'a'.repeat(127)}`)).toBe(true)
    expect(isSupportedSqlSourceName(`_${'a'.repeat(128)}`)).toBe(false)
    for (const target of ['valid_name', '_valid2']) expect(isSupportedSqlTargetName(target)).toBe(true)
    for (const target of ['', '2bad', 'bad-name', '__proto__', 'prototype', 'constructor', `_${'a'.repeat(64)}`]) {
      expect(isSupportedSqlTargetName(target)).toBe(false)
    }
    const base = buildSqlReadConfig({
      systemId: 'sys_sql', object: 'material', mode: 'single_record', keyField: 'id', fieldMap: [{ source: 'id', target: 'id' }],
    })
    expect(validateSqlReadConfig(base, ['id'])).toEqual([])
    expect(validateSqlReadConfig({ ...base, keyField: undefined }, ['id'])).toContain('key_required')
    expect(validateSqlReadConfig({ ...base, fieldMap: [] }, ['id'])).toContain('fields_required')
    expect(validateSqlReadConfig({
      ...base,
      fieldMap: [
        { source: 'missing', target: '__proto__' },
        { source: 'id', target: 'duplicate' },
        { source: 'id', target: 'duplicate' },
      ],
    }, ['id'])).toEqual(expect.arrayContaining(['source_not_listed', 'target_reserved', 'target_duplicate']))
    expect(validateSqlReadConfig({
      ...base,
      fieldMap: Array.from({ length: 51 }, (_, index) => ({ source: 'id', target: `target_${index}` })),
    }, ['id'])).toContain('fields_too_many')
  })

  it('keeps every column the server lists and reports the marker of a list that was cut short', () => {
    const columns = Array.from({ length: 60 }, (_, index) => ({ name: `column_${index}`, type: 'text', nullable: false }))
    expect(normalizeSqlReadSchema({ fields: columns })).toEqual({ fields: columns, truncated: false })
    expect(normalizeSqlReadSchema({ fields: [...columns, '[3 more items truncated]'] })).toEqual({ fields: columns, truncated: true })
  })
})

describe('IntegrationSqlReadConfigPanel', () => {
  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    installApi()
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    useLocale().setLocale('en')
    vi.restoreAllMocks()
  })

  it('R1: loads searchable objects, loads columns, and clears all dependent state on table change', async () => {
    const { root } = mountPanel()
    await flushUi()
    expect(apiFetchMock.mock.calls[0][0]).toContain('/external-systems/sys_sql/objects?workspaceId=workspace_1')
    const badOption = q(root, 'sql-object').querySelector<HTMLOptionElement>('option[value="bad-table"]')
    expect(badOption?.disabled).toBe(true)
    expect(badOption?.textContent).toContain('表名太长、以数字开头，或含中文、空格等特殊字符，暂不支持')
    setInput(root, 'sql-object-search', '库存')
    await flushUi()
    expect(q(root, 'sql-object').querySelector('option[value="material"]')).toBeNull()
    expect(q(root, 'sql-object').querySelector('option[value="inventory.stock"]')).not.toBeNull()
    setInput(root, 'sql-object-search', '')
    await prepareProbed(root)
    expect(maybe(root, 'sql-probe-result')).not.toBeNull()
    setSelect(root, 'sql-object', 'inventory.stock')
    await flushUi()
    expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('inventory.stock')
    expect(maybe(root, 'sql-target-0')).toBeNull()
    expect(q<HTMLSelectElement>(root, 'sql-key-field').value).toBe('')
    expect(maybe(root, 'sql-probe-result')).toBeNull()
    expect(maybe(root, 'sql-field-sku')).not.toBeNull()
    expect(maybe(root, 'sql-field-id')).toBeNull()
    expect(requestBody(/read-source-probe/)).not.toHaveProperty('records')
  })

  it('R2: starts with no selected columns, defaults targets, and disables unsupported columns', async () => {
    const { root } = mountPanel()
    await chooseMaterial(root)
    expect(root.querySelectorAll('[data-testid^="sql-target-"]')).toHaveLength(0)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    expect(q<HTMLInputElement>(root, 'sql-field-id').checked).toBe(false)
    expect(q<HTMLInputElement>(root, 'sql-field-name').checked).toBe(false)
    const invalid = q<HTMLInputElement>(root, 'sql-field-bad-column')
    expect(invalid.disabled).toBe(true)
    expect(invalid.closest('li')?.textContent).toContain('列名以数字开头，或含中文、空格等特殊字符，暂不支持')
    setField(root, 'id', true)
    await flushUi()
    expect(q<HTMLInputElement>(root, 'sql-target-0').value).toBe('id')
    expect(q(root, 'sql-target-0').closest('label')?.textContent).toContain('在流程里叫什么')
    expect(root.querySelectorAll('[data-testid^="sql-source-"]')).toHaveLength(0)
  })

  it('R3: accepts only returned columns, including when a disabled input is programmatically changed', async () => {
    const { root } = mountPanel()
    await chooseMaterial(root)
    setField(root, 'bad-column', true)
    await flushUi()
    expect(root.querySelectorAll('[data-testid^="sql-target-"]')).toHaveLength(0)
    setField(root, 'id', true)
    await flushUi()
    const built = buildSqlReadConfig({
      systemId: 'sys_sql', object: 'material', mode: 'list_page', fieldMap: [{ source: 'manual_column', target: 'manual_column' }],
    })
    expect(validateSqlReadConfig(built, ['id', 'name'])).toContain('source_not_listed')
  })

  it('R4: requires a successful current probe and invalidates it after target or mode changes', async () => {
    const { root } = mountPanel()
    await prepareSingle(root)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    await runSuccessfulProbe(root)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(false)
    setInput(root, 'sql-target-0', 'renamed_id')
    await flushUi()
    expect(maybe(root, 'sql-probe-result')).toBeNull()
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    await runSuccessfulProbe(root)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(false)
    setSelect(root, 'sql-mode', 'list_page')
    await flushUi()
    expect(maybe(root, 'sql-probe-result')).toBeNull()
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
  })

  it('R5: shows counts only, explains capped and empty reads, and allows saving an empty read', async () => {
    installApi({ probe: { ok: true, recordCount: 20, capReached: true, records: [{ value: 'DO_NOT_SHOW' }] } })
    const first = mountPanel()
    await prepareSingle(first.root)
    setSelect(first.root, 'sql-mode', 'list_page')
    setSelect(first.root, 'sql-key-field', '')
    await runSuccessfulProbe(first.root)
    const caps = createRequire(import.meta.url)('../../../plugins/plugin-integration-core/lib/connection-call-admission.cjs')
    expect(SQL_READ_MAX_ROWS).toBe(caps.CONFIGURED_READ_AUTOMATION_ROW_CAP - 1)
    expect(SQL_LARGE_READ_MAX_ROWS).toBe(caps.CONFIGURED_READ_AUTOMATION_LARGE_ROW_CAP - 1)
    expect(q(first.root, 'sql-probe-capped').textContent).toContain('试读只读前 20 条，数据可能更多。流程默认一次最多读 99 条。管理员开启大批量读取后，列表上限为 1000 条，写回行的规则仍为 99 条。超过上限会整次失败')
    expect(first.root.textContent).not.toContain('DO_NOT_SHOW')
    expect(q<HTMLButtonElement>(first.root, 'sql-save').disabled).toBe(false)
    first.unmount()

    installApi({ probe: { ok: true, recordCount: 0, capReached: false } })
    const second = mountPanel()
    await prepareProbed(second.root)
    expect(q(second.root, 'sql-probe-empty').textContent).toContain('能连上，但没有读到数据')
    expect(q<HTMLButtonElement>(second.root, 'sql-save').disabled).toBe(false)
  })

  it.each([
    ['refused by the server', { ok: false, errorCode: 'READ_SOURCE_PROBE_SHAPE_MISMATCH', containers: { primary: { type: 'array', arrayLength: 2 } } }],
    ['counted by the server', { ok: true, recordCount: 2, capReached: false }],
  ])('R5: blocks single-record mode when an ID matches multiple rows (%s)', async (_label, probe) => {
    installApi({ probe })
    const { root } = mountPanel()
    await prepareProbed(root)
    expect(q(root, 'sql-multiple-warning').textContent).toContain('这个编号对应多条数据，请换一个能唯一确定一条的列')
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('/read-source-configs?'))).toBe(false)
  })

  it('R5: treats HTTP 200 with data.ok=false as a failed read and keeps the code secondary', async () => {
    installApi({ probe: { ok: false, errorCode: 'READ_SOURCE_PROBE_AUTH_FAILED', recordCount: 0 } })
    const { root } = mountPanel()
    await prepareProbed(root)
    expect(q(root, 'sql-probe-failed').textContent).toContain('这次试读没有成功')
    expect(q(root, 'sql-probe-error-code').textContent).toContain('READ_SOURCE_PROBE_AUTH_FAILED')
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    expect(maybe(root, 'sql-probe-count')).toBeNull()
  })

  it('R6: saves the exact config, emits saved/approved rows, and handles a reused draft', async () => {
    installApi({
      save: { id: 'cfg_1', version: 3, status: 'draft', reused: true, contentKey: 'content_1' },
    })
    const { root, saved, approved } = mountPanel()
    await prepareProbed(root)
    setInput(root, 'sql-target-0', '  record_id  ')
    await runSuccessfulProbe(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    const probeBody = requestBody(/read-source-probe/)
    expect(probeBody).toMatchObject({ boundedSmoke: true, inputs: { key: 'SYNTH-001' } })
    expect(probeBody.config).toMatchObject({ keyField: 'id', fieldMap: [{ source: 'id', target: 'record_id' }] })
    const saveBody = requestBody(/read-source-configs\?/)
    expect(saveBody.config).toEqual({
      version: 1,
      systemId: 'sys_sql',
      requiredKind: 'data-source:sql-readonly',
      object: 'material',
      mode: 'single_record',
      operations: ['read'],
      keyField: 'id',
      fieldMap: [{ source: 'id', target: 'record_id' }],
    })
    expect(q(root, 'sql-reused').textContent).toContain('已有内容相同的配置，直接沿用')
    expect(q(root, 'sql-draft').textContent).toContain('草稿，尚未批准')
    expect(q(root, 'sql-saved-row').textContent).toContain('批准后流程才能使用它')
    expect(saved).toHaveBeenCalledTimes(1)
    expect(saved.mock.calls[0][0]).toMatchObject({ id: 'cfg_1', status: 'draft', config: saveBody.config })
    q<HTMLButtonElement>(root, 'sql-approve').click()
    await flushUi()
    expect(q(root, 'sql-approved').textContent).toContain('已批准')
    expect(maybe(root, 'sql-approve')).toBeNull()
    expect(approved).toHaveBeenCalledTimes(1)
    expect(approved.mock.calls[0][0]).toMatchObject({ id: 'cfg_1', status: 'approved', config: saveBody.config })
  })

  it('R6: cannot approve while another save is still out', async () => {
    installApi()
    const { root } = mountPanel()
    await prepareProbed(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(q<HTMLButtonElement>(root, 'sql-approve').disabled).toBe(false)
    installApi({ save: new Promise<Response>(() => {}) })
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(q<HTMLButtonElement>(root, 'sql-approve').disabled).toBe(true)
  })

  it('R6: accepts an already-approved save response without offering approval again', async () => {
    installApi({ save: { id: 'cfg_approved', version: 1, status: 'approved', reused: false, contentKey: 'content_2' } })
    const { root, approved } = mountPanel()
    await prepareProbed(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(q(root, 'sql-approved').textContent).toContain('已批准')
    expect(maybe(root, 'sql-approve')).toBeNull()
    expect(approved).not.toHaveBeenCalled()
  })

  it('R6: list mode without an ID omits keyField and probe inputs entirely', async () => {
    const { root } = mountPanel()
    await prepareSingle(root)
    setSelect(root, 'sql-mode', 'list_page')
    setSelect(root, 'sql-key-field', '')
    await flushUi()
    expect(maybe(root, 'sql-probe-key')).toBeNull()
    await runSuccessfulProbe(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(requestBody(/read-source-probe/)).not.toHaveProperty('inputs')
    expect(requestBody(/read-source-probe/).config).not.toHaveProperty('keyField')
    expect(requestBody(/read-source-configs\?/).config).not.toHaveProperty('keyField')
  })

  it('R7: view-only access keeps tables/columns visible and disables probe, save, and approve with a reason', async () => {
    const mounted = mountPanel(true)
    await prepareProbed(mounted.root)
    q<HTMLButtonElement>(mounted.root, 'sql-save').click()
    await flushUi()
    mounted.props.canWrite = false
    await flushUi()
    expect(maybe(mounted.root, 'sql-field-id')).not.toBeNull()
    expect(q<HTMLButtonElement>(mounted.root, 'sql-probe').disabled).toBe(true)
    expect(q<HTMLButtonElement>(mounted.root, 'sql-save').disabled).toBe(true)
    expect(q<HTMLButtonElement>(mounted.root, 'sql-approve').disabled).toBe(true)
    expect(q(mounted.root, 'sql-readonly-reason').textContent).toContain('只有查看权限')
    expect(q(mounted.root, 'sql-readonly-reason').textContent).toContain('请联系有编辑权限的人')
  })

  it('R7: a fresh view-only panel cannot issue probe or save requests', async () => {
    const { root } = mountPanel(false)
    await prepareSingle(root)
    expect(q<HTMLButtonElement>(root, 'sql-probe').disabled).toBe(true)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    q<HTMLButtonElement>(root, 'sql-probe').click()
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('read-source-probe'))).toBe(false)
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('/read-source-configs?'))).toBe(false)
  })

  it('R8: a late schema response cannot overwrite the newly selected table', async () => {
    let resolveMaterial!: (response: Response) => void
    const materialResponse = new Promise<Response>((resolve) => { resolveMaterial = resolve })
    apiFetchMock.mockReset()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/objects')) return jsonResponse(DEFAULT_OBJECTS)
      if (url.includes('/schema?')) {
        const object = new URLSearchParams(url.split('?')[1]).get('object')
        if (object === 'material') return materialResponse
        return jsonResponse({ object, fields: DEFAULT_SCHEMAS[object ?? ''] ?? [] })
      }
      return jsonResponse({ ok: true, recordCount: 1 })
    })
    const { root } = mountPanel()
    await flushUi()
    setSelect(root, 'sql-object', 'material')
    setSelect(root, 'sql-object', 'inventory.stock')
    await flushUi()
    expect(maybe(root, 'sql-field-sku')).not.toBeNull()
    resolveMaterial(jsonResponse({ object: 'material', fields: DEFAULT_SCHEMAS.material }))
    await flushUi()
    expect(maybe(root, 'sql-field-sku')).not.toBeNull()
    expect(maybe(root, 'sql-field-id')).toBeNull()
    expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('inventory.stock')
  })

  it('R8: a late probe response is discarded after a column/target change', async () => {
    let resolveProbe!: (response: Response) => void
    installApi({ probe: new Promise<Response>((resolve) => { resolveProbe = resolve }) as unknown as Response })
    const { root } = mountPanel()
    await prepareSingle(root)
    q<HTMLButtonElement>(root, 'sql-probe').click()
    setInput(root, 'sql-target-0', 'changed_after_probe')
    resolveProbe(jsonResponse({ ok: true, recordCount: 1, capReached: false }))
    await flushUi()
    expect(maybe(root, 'sql-probe-result')).toBeNull()
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
    expect(q<HTMLButtonElement>(root, 'sql-probe').disabled).toBe(false)
    setField(root, 'name', true)
    await flushUi()
    expect(maybe(root, 'sql-probe-result')).toBeNull()
  })

  it('R8: unmount prevents late saves from writing state, emitting events, or starting more requests', async () => {
    let resolveSave!: (response: Response) => void
    installApi({ save: new Promise<Response>((resolve) => { resolveSave = resolve }) as unknown as Response })
    const mounted = mountPanel()
    await prepareProbed(mounted.root)
    q<HTMLButtonElement>(mounted.root, 'sql-save').click()
    const requestCount = apiFetchMock.mock.calls.length
    mounted.unmount()
    resolveSave(jsonResponse({ id: 'cfg_late', version: 1, status: 'draft', reused: false, contentKey: 'late' }))
    await flushUi()
    expect(mounted.saved).not.toHaveBeenCalled()
    expect(mounted.approved).not.toHaveBeenCalled()
    expect(mounted.closed).not.toHaveBeenCalled()
    expect(apiFetchMock).toHaveBeenCalledTimes(requestCount)
  })

  it('R9: HTTP 400 probe errors use actionable Chinese and never render server prose', async () => {
    installApi({
      probe: errorResponse(400, 'READ_SOURCE_PROBE_CONTRACT_INVALID', 'raw example.test server message', { reason: 'invalid_key' }),
    })
    const { root } = mountPanel()
    await prepareProbed(root)
    expect(root.textContent).toContain('请检查连接、表和编号，改正后再试')
    expect(root.textContent).not.toContain('raw example.test server message')
    expect(q(root, 'sql-probe-error-code').textContent).toContain('READ_SOURCE_PROBE_CONTRACT_INVALID')
  })

  it('R9: a disabled connection is named as the reason', async () => {
    installApi({ probe: errorResponse(409, 'READ_SOURCE_SYSTEM_INACTIVE', 'raw server message') })
    const { root } = mountPanel()
    await prepareProbed(root)
    expect(q(root, 'sql-probe-failed').textContent).toContain('这个连接已停用。请先启用它')
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(true)
  })

  it('R9: save validation errors explain the next step without exposing server messages', async () => {
    installApi({
      save: errorResponse(400, 'READ_SOURCE_CONFIG_INVALID', 'raw validation prose on example.test', {
        errors: [{ code: 'INVALID_TARGET', field: 'fieldMap[0].target', reason: 'invalid_name' }],
      }),
    })
    const { root, saved } = mountPanel()
    await prepareProbed(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(q(root, 'sql-action-error').textContent).toContain('请检查所选列和流程名称后再试')
    expect(q(root, 'sql-action-error').textContent).toContain('READ_SOURCE_CONFIG_INVALID')
    expect(root.textContent).not.toContain('raw validation prose on example.test')
    expect(saved).not.toHaveBeenCalled()
  })

  it.each([
    ['zh-CN', 'content_retired', '同样内容的读取以前停用过，不能再用。请改动一处（例如换一列或改列名）后再保存。'],
    ['en', 'content_retired', 'A read with the same content was retired before and cannot be used again. Change one thing (for example, choose another column or rename one), then save again.'],
    // The same code for another reason: somebody else saved at the same moment.
    ['zh-CN', 'mint_conflict', '配置还没有保存。请检查所选列和流程名称后再试；如果仍然失败，请联系管理员。'],
  ] as const)('R9: a refused save says what to do, until something is changed (%s, %s)', async (locale, reason, sentence) => {
    useLocale().setLocale(locale)
    installApi({ save: errorResponse(409, 'READ_SOURCE_CONFIG_STATUS_CONFLICT', 'raw conflict prose', { reason }) })
    const { root, saved } = mountPanel()
    await prepareProbed(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(q(root, 'sql-action-error').querySelector('p')?.textContent).toBe(sentence)
    expect(root.textContent).not.toContain('raw conflict prose')
    expect(saved).not.toHaveBeenCalled()
    setInput(root, 'sql-target-0', 'renamed_id')
    await flushUi()
    expect(maybe(root, 'sql-action-error')).toBeNull()
  })

  it('R9: object-list failures provide a retry action and only a small machine code', async () => {
    installApi({ objects: errorResponse(500, 'OBJECT_LIST_FAILED', 'raw object-list prose'), schemas: { 'other.orders': [{ name: 'id', type: 'text' }] } })
    const { root } = mountPanel()
    await flushUi()
    expect(q(root, 'sql-objects-error').textContent).toContain('请检查连接是否可用，然后重试')
    expect(q(root, 'sql-objects-error').querySelector('small')?.textContent).toBe('OBJECT_LIST_FAILED')
    expect(root.textContent).not.toContain('raw object-list prose')
    expect(maybe(root, 'sql-objects-retry')).not.toBeNull()

    // Nothing to pick from, and still a way on: the name typed by hand.
    setInput(root, 'sql-object-search', 'other.orders')
    await flushUi()
    setSelect(root, 'sql-object', 'other.orders')
    await flushUi()
    expect(maybe(root, 'sql-field-id')).not.toBeNull()
  })

  it('R1: offers a typed name when the list has no match or was cut short, and keeps the chosen table visible', async () => {
    const optionValues = (root: HTMLElement) => [...q<HTMLSelectElement>(root, 'sql-object').options].map((option) => option.value)
    const complete = mountPanel()
    await flushUi()
    setInput(complete.root, 'sql-object-search', 'mat')
    await flushUi()
    expect(optionValues(complete.root)).toEqual(['', 'material'])
    expect(maybe(complete.root, 'sql-objects-truncated')).toBeNull()
    setInput(complete.root, 'sql-object-search', 'other.orders')
    await flushUi()
    expect(optionValues(complete.root)).toEqual(['', 'other.orders'])
    // Found inside a listed name, or spelled in other capitals, it is still a name of its own; the start of a listed one is not.
    for (const [typed, offered] of [
      ['ory.stock', ['', 'ory.stock', 'inventory.stock']],
      ['Inventory.stock', ['', 'Inventory.stock', 'inventory.stock']],
      ['inventory.st', ['', 'inventory.stock']],
    ] as const) {
      setInput(complete.root, 'sql-object-search', typed)
      await flushUi()
      expect(optionValues(complete.root)).toEqual(offered)
    }
    // A typed name that cannot be used says how to write it.
    for (const name of ['orders', 'erp.dbo.orders', '2024.orders']) {
      setInput(complete.root, 'sql-object-search', name)
      await flushUi()
      expect(optionValues(complete.root)).toEqual(['', name])
      const refused = q<HTMLSelectElement>(complete.root, 'sql-object').options[1]
      expect(refused.disabled).toBe(true)
      expect(refused.textContent).toContain(`按输入的名称使用：${name} — 请写成“前缀.表名”，如 dbo.orders；`)
    }
    complete.unmount()

    installApi({
      objects: [...DEFAULT_OBJECTS, { name: 'dbo.materials', label: 'dbo.materials', kind: 'table' }, '[201 more items truncated]'],
      schemas: { 'dbo.mat': [{ name: 'code', type: 'text' }] },
    })
    const cut = mountPanel()
    await flushUi()
    const listedText = (name: string) => q(cut.root, 'sql-object').querySelector(`option[value="${name}"]`)?.textContent?.trim()
    expect([listedText('material'), listedText('dbo.materials')]).toEqual(['物料表（material）', 'dbo.materials'])
    expect(q(cut.root, 'sql-objects-truncated').textContent).toContain('只列出了前 4 个')
    setInput(cut.root, 'sql-object-search', 'dbo.mat')
    await flushUi()
    setSelect(cut.root, 'sql-object', 'dbo.mat')
    await flushUi()
    expect(maybe(cut.root, 'sql-field-code')).not.toBeNull()
    setInput(cut.root, 'sql-object-search', '')
    await flushUi()
    expect(q<HTMLSelectElement>(cut.root, 'sql-object').value).toBe('dbo.mat')
    setSelect(cut.root, 'sql-object', 'material')
    setInput(cut.root, 'sql-object-search', '库存')
    await flushUi()
    expect(q<HTMLSelectElement>(cut.root, 'sql-object').value).toBe('material')
  })

  it('R1: a typed table can be chosen before the list arrives, then test read and saved like a listed one', async () => {
    let resolveObjects!: (response: Response) => void
    installApi({
      objects: new Promise<Response>((resolve) => { resolveObjects = resolve }) as unknown as Response,
      schemas: { 'other.orders': [{ name: 'code', type: 'text' }] },
    })
    const { root } = mountPanel()
    await flushUi()
    expect(maybe(root, 'sql-objects-loading')).not.toBeNull()
    const chooseTyped = async (name: string) => {
      setInput(root, 'sql-object-search', name)
      await flushUi()
      expect(q<HTMLSelectElement>(root, 'sql-object').disabled).toBe(false)
      setSelect(root, 'sql-object', name)
      await flushUi()
    }
    await chooseTyped('other.missing')
    expect(q(root, 'sql-fields-empty').textContent).toContain('没有找到这张表的列。请检查表名，或换一张表。')
    expect(q<HTMLButtonElement>(root, 'sql-probe').disabled).toBe(true)

    await chooseTyped('other.orders')
    setField(root, 'code', true)
    resolveObjects(jsonResponse(DEFAULT_OBJECTS))
    await flushUi()
    expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('other.orders')
    setSelect(root, 'sql-mode', 'list_page')
    await flushUi()
    await runSuccessfulProbe(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(maybe(root, 'sql-draft')).not.toBeNull()
    const { config } = requestBody(/read-source-configs\?/)
    expect(config).toMatchObject({ object: 'other.orders', fieldMap: [{ source: 'code', target: 'code' }] })
    expect(requestBody(/read-source-probe/).config).toEqual(config)
  })

  it.each(['CONNECTION_CANONICAL_UNAVAILABLE', 'CONNECTION_LEGACY_UNAVAILABLE'])('R9: says who can set up the read when the connection does not let this account read it (%s)', async (code) => {
    const refused = () => errorResponse(400, code, 'raw resolver prose')
    installApi({ objects: refused(), schemas: { 'other.orders': refused() } })
    const { root } = mountPanel()
    await flushUi()
    setInput(root, 'sql-object-search', 'other.orders')
    await flushUi()
    setSelect(root, 'sql-object', 'other.orders')
    await flushUi()
    for (const id of ['sql-objects-error', 'sql-fields-error']) {
      expect(q(root, id).querySelector('p')?.textContent).toBe('你的账号读不了这个连接，多半是因为它属于别人。请连接的所有者来设置读取；如果它就是你的，请联系管理员。')
    }
    expect(root.textContent).not.toContain('raw resolver prose')
  })

  it('R9: a failed column list offers a retry and does not also claim there are no columns', async () => {
    const schemas: NonNullable<ApiOverrides['schemas']> = { material: errorResponse(500, 'SCHEMA_FAILED', 'raw schema prose') }
    installApi({ schemas })
    const { root } = mountPanel()
    await chooseMaterial(root)
    expect(q(root, 'sql-fields-error').textContent).toContain('暂时没有拿到列清单')
    expect(maybe(root, 'sql-fields-empty')).toBeNull()
    schemas.material = [{ name: 'id', type: 'text', nullable: false }]
    q<HTMLButtonElement>(root, 'sql-fields-retry').click()
    await flushUi()
    expect(maybe(root, 'sql-fields-error')).toBeNull()
    expect(maybe(root, 'sql-field-id')).not.toBeNull()
  })

  it('starts over when the workspace changes, so an earlier test read cannot be saved into the new one', async () => {
    installApi({ objects: [...DEFAULT_OBJECTS, '[201 more items truncated]'] })
    const { root, props } = mountPanel()
    await prepareProbed(root)
    expect(q<HTMLButtonElement>(root, 'sql-save').disabled).toBe(false)
    expect(maybe(root, 'sql-objects-truncated')).not.toBeNull()
    installApi({ objects: new Promise<Response>(() => {}) as unknown as Response })
    props.workspaceId = 'workspace_2'
    await flushUi()
    expect(maybe(root, 'sql-objects-truncated')).toBeNull()
    expect(q<HTMLSelectElement>(root, 'sql-object').value).toBe('')
    const save = maybe(root, 'sql-save') as HTMLButtonElement | null
    expect(!save || save.disabled).toBe(true)
    expect(String(apiFetchMock.mock.calls.at(-1)?.[0])).toContain('workspace_2')
  })

  it('R10: provides Chinese and English copy, with no technical jargon in Chinese', async () => {
    const { root, closed } = mountPanel()
    await prepareSingle(root)
    expect(root.textContent).toContain('选表 → 选列 → 试读 → 保存 → 批准')
    expect(root.textContent).toContain('按编号查一条')
    expect(root.textContent).toContain('搜索表，或输入完整的表名（如 dbo.orders），再从下面选用')
    expect(root.textContent).not.toMatch(/upsert|payload|schema|probe|fieldMap/i)
    useLocale().setLocale('en')
    await flushUi()
    expect(root.textContent).toContain('SQL read-only setup')
    expect(root.textContent).toContain('Choose a table → choose columns → test read → save → approve')
    expect(root.textContent).toContain('Find one record by ID')
    expect(root.textContent).toContain('Search tables, or type a full table name (such as dbo.orders), then choose it below')
    q<HTMLButtonElement>(root, 'sql-close').click()
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('R10: offers every column of a wide table, and says so when the server had to cut the list', async () => {
    const columns = Array.from({ length: 60 }, (_, index) => ({ name: `column_${index}`, type: 'text', nullable: false }))
    const schemas: NonNullable<ApiOverrides['schemas']> = { material: columns, 'inventory.stock': [...columns, 'additional columns omitted'] }
    installApi({ schemas })
    const { root } = mountPanel()
    await chooseMaterial(root)
    expect(root.querySelectorAll('input[data-testid^="sql-field-"]')).toHaveLength(60)
    expect(maybe(root, 'sql-schema-truncated')).toBeNull()
    setField(root, 'column_59', true)
    setSelect(root, 'sql-key-field', 'column_58')
    await flushUi()
    expect(root.querySelector('[data-testid="sql-validation"]')).toBeNull()

    setSelect(root, 'sql-object', 'inventory.stock')
    await flushUi()
    expect(q(root, 'sql-schema-truncated').textContent).toContain('只能从前 60 列里选')
    expect(root.textContent).not.toContain('additional columns omitted')
  })

  it('R11: never writes browser storage or logs the synthetic test ID', async () => {
    const originalSetItem = window.localStorage.setItem
    const storageWrite = vi.fn(function (this: Storage, key: string, value: string) {
      return originalSetItem.call(this, key, value)
    })
    Object.defineProperty(window.localStorage, 'setItem', { configurable: true, value: storageWrite })
    const consoleSpies = ['log', 'info', 'debug', 'warn', 'error'].map((method) => (
      vi.spyOn(console, method as 'log' | 'info' | 'debug' | 'warn' | 'error').mockImplementation(() => undefined)
    ))
    const { root } = mountPanel()
    await prepareProbed(root)
    q<HTMLButtonElement>(root, 'sql-save').click()
    await flushUi()
    expect(storageWrite).not.toHaveBeenCalled()
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled()
      expect(JSON.stringify(spy.mock.calls)).not.toContain('SYNTH-001')
    }
  })
})
