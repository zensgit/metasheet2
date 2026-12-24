// @vitest-environment node
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'
import {
  createMaterialRulesApi, MaterialRulesHistoryChangedError, type MaterialChangeRules,
} from '../src/services/integration/stockPreparation/materialChangeRules'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

type Calls = { calls: unknown[] }
interface Harness {
  routes: unknown
  seedRegistryRow(projectNo: string): void
  registryRows(): Record<string, unknown>[]
  db: { calls: string[] }
  auditAppends: unknown[]
  records: Calls
  provisioning: Calls
  source: Calls
  restore(): void
}

const require = createRequire(import.meta.url)
const { mountProjectSheetRoutes, call }: {
  mountProjectSheetRoutes(input: { tenantId: string, projectNo: string }): Harness
  call(routes: unknown, method: string, path: string, request: object): Promise<{
    statusCode: number, body: { data?: unknown }
  }>
} = require('../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-project-sheet-harness.cjs')
const { STOCK_PREP_ADMIN, STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL }: Record<string, string> =
  require('../../../plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs')

const scope = { tenantId: 'tenant-contract', workspaceId: 'space / 1' }
const orderA = 'ORDER-A'
const orderB = 'ORDER-B'
const admin = { id: 'admin-contract', tenantId: scope.tenantId, permissions: [STOCK_PREP_ADMIN] }
const reader = { id: 'pull-contract', tenantId: scope.tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }

function setup(cleanup: (fn: () => void) => void) {
  const h = mountProjectSheetRoutes({ tenantId: scope.tenantId, projectNo: orderA })
  const fetch = vi.mocked(apiFetch)
  cleanup(() => {
    fetch.mockReset()
    h.restore()
  })
  h.seedRegistryRow(orderA)
  h.seedRegistryRow(orderB)
  for (const row of h.registryRows()) {
    Object.assign(row, { material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [] })
  }

  // Adapt transport only. The URL, request body, response envelope and error codes cross both real parsers.
  let actor = reader
  let lastData: unknown
  fetch.mockImplementation(async (path, init = {}) => {
    const url = new URL(path, 'https://synthetic.invalid')
    const match = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/target\/material-change-rules$/.exec(url.pathname)
    if (!match) throw new Error('Unexpected route')
    const query = Object.fromEntries(url.searchParams)
    expect(query).toMatchObject(scope)
    const method = init.method ?? 'GET'
    if (method === 'GET') expect(init.cache).toBe('no-store')
    const res = await call(h.routes, method, url.pathname.replace('/projects/' + match[1] + '/', '/projects/:projectNo/'), {
      user: actor, authenticatedTenantId: scope.tenantId, query,
      params: { projectNo: decodeURIComponent(match[1]) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
    })
    lastData = res.body.data
    return Response.json(res.body, { status: res.statusCode })
  })
  return {
    api: createMaterialRulesApi(scope), h, fetch,
    as(user: typeof reader) { actor = user },
    data: () => lastData,
  }
}

it('keeps revisions private to each registration across permission changes and stale writes', async ({ onTestFinished }) => {
  const { api, h, fetch, as, data } = setup(onTestFinished)
  const first: MaterialChangeRules = {
    active: { preset: 'custom', name: 'Synthetic A1', overrides: { version_changed: 'warn' } },
    saved: [{ ...defaultPlan('spare'), name: 'Private copy' }],
  }
  const second = { active: defaultPlan('spare'), saved: [] }
  const other = { active: defaultPlan('custom'), saved: [] }
  const initial = await api.read(orderA)
  expect(initial).toMatchObject({ version: 0, canSave: false })
  await expect(api.save(initial, first)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)

  as(admin)
  const a1 = await api.save(await api.read(orderA), first)
  const b1 = await api.save(await api.read(orderB), other)
  expect(b1.targetId).not.toBe(a1.targetId)
  expect(b1.sheetId).not.toBe(a1.sheetId)
  expect(await api.history!(a1)).toEqual([])
  const a2 = await api.save(a1, second)
  expect(a2).toMatchObject({ version: 2, rules: second })
  expect(data()).not.toHaveProperty('history')
  await expect(api.save(a1, other)).rejects.toMatchObject({ status: 409, code: 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT' })
  await expect(api.history!(a1)).rejects.toBeInstanceOf(MaterialRulesHistoryChangedError)

  as(reader)
  // A stale client with admin controls still meets the server's current permission check.
  await expect(api.save(a2, first)).rejects.toMatchObject({ status: 403 })
  const current = await api.read(orderA)
  expect(current).toEqual({ ...a2, canSave: false })
  const history = [{ version: 1, active: first.active }]
  expect(await api.history!(current)).toEqual(history)
  expect(data()).toEqual({ projectNo: orderA, targetId: a2.targetId, sheetId: a2.sheetId, status: 'active', version: 2, history })
  expect(await api.read(orderA)).toEqual(current)
  expect(data()).not.toHaveProperty('history')
  expect(JSON.stringify(data())).not.toMatch(/Synthetic A1|Private copy/)
  expect(await api.read(orderB)).toEqual({ ...b1, canSave: false })
  expect(await api.history!(b1)).toEqual([])
  expect(h.auditAppends).toHaveLength(3)
  expect(JSON.stringify(h.auditAppends)).not.toMatch(/Synthetic A1|Private copy/)
  expect(h.db.calls.filter(op => /^(insertOne|updateRow|upsertOne):/.test(op)))
    .toEqual(Array(3).fill('updateRow:integration_stock_prep_project_target'))
  expect(h.records.calls).toEqual([])
  expect(h.provisioning.calls).toEqual([])
  expect(h.source.calls).toEqual([])
})

it('round trips a renamed template, its separate active copy and prior order snapshots', async ({ onTestFinished }) => {
  const { api, as, h } = setup(onTestFinished)
  as(admin)
  const original = await api.read(orderA)
  const other = await api.read(orderB)
  const renamed = { ...defaultPlan('std'), name: 'Workshop A' }
  const templates = { std: renamed }
  const first = await api.save(original, { active: renamed, saved: [], builtinOverrides: templates })
  expect(first.version).toBe(1)
  expect((await api.read(orderA)).rules.builtinOverrides).toEqual({ std: renamed })
  const duplicate = { ...renamed, name: 'Workshop B' }
  const second = await api.save(first, { active: duplicate, saved: [duplicate], builtinOverrides: templates })
  expect((await api.read(orderA)).rules).toEqual({ active: duplicate, saved: [duplicate], builtinOverrides: templates })
  const updated = { ...renamed, name: 'Workshop C' }
  const third = await api.save(second, { ...second.rules, builtinOverrides: { std: updated } })
  expect(third.version).toBe(3)
  expect(await api.save(third, third.rules)).toEqual(third)
  expect(await api.history!(third)).toEqual([{ version: 2, active: duplicate }, { version: 1, active: renamed }])
  expect(await api.read(orderB)).toEqual(other)
  expect(h.auditAppends).toHaveLength(3)
  expect(JSON.stringify(h.auditAppends)).not.toContain('Workshop')
})

it('round trips only the last ten earlier active plans, newest first, without advancing on a no-op', async ({ onTestFinished }) => {
  const { api, as, h } = setup(onTestFinished)
  as(admin)
  let current = await api.read(orderA)
  const revisions = []
  for (let version = 1; version <= 12; version++) {
    const active = { ...defaultPlan('std'), name: 'Revision ' + version }
    current = await api.save(current, { active, saved: [] })
    revisions.push({ version, active })
  }
  expect(await api.save(current, current.rules)).toEqual(current)
  expect(current.version).toBe(12)
  expect(await api.history!(current)).toEqual(revisions.slice(1, 11).reverse())
  expect(h.auditAppends).toHaveLength(12)
})
