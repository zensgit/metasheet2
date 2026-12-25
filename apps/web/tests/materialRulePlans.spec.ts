import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'
import { isReservedPlanName, listMaterialRulesUsage } from '../src/services/integration/stockPreparation/materialChangeRules'
import { defaultPlan, type DispositionPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import {
  applyRulePlan, listRulePlans, saveRulePlan, type RulePlanApply, type RulePlanSave,
} from '../src/services/integration/stockPreparation/materialRulePlans'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const fetch = vi.mocked(apiFetch)
const require = createRequire(import.meta.url)
const plugin: { isReservedPlanName(name: unknown): boolean } =
  require('../../../plugins/plugin-integration-core/lib/stock-preparation-material-change-rules.cjs')

const scope = { tenantId: 'tenant & 1', workspaceId: 'space/2' }
const query = '?tenantId=tenant+%26+1&workspaceId=space%2F2'
const plans = '/api/integration/stock-preparation/material-change-rules/plans'
const planId = 'srp_00000000-0000-4000-8000-000000000001'
const shared = (): DispositionPlan => ({ ...defaultPlan('custom'), name: 'Shared check', overrides: { version_changed: 'warn' } })
const item = () => ({ id: planId, version: 3, status: 'active', plan: shared(), updatedAt: '2026-01-02T03:04:05.000Z' })
function success(payload: unknown) {
  fetch.mockResolvedValueOnce(Response.json({ ok: true, data: payload }))
}
function fail(status: number, code: string) {
  fetch.mockResolvedValueOnce(Response.json({ ok: false, error: { code, message: 'raw server detail' } }, { status }))
}
const sent = () => JSON.parse(String(fetch.mock.calls[0][1]?.body))
beforeEach(() => { fetch.mockReset() })

it('reserves the same plan names as the plugin', () => {
  for (const name of ['标准设备', ' 非标设备 ', '售后备件', 'STANDARD EQUIPMENT', 'custom equipment', 'After-sales spares',
    'Standard', '标准设备 2', 'Shared check', '']) {
    expect(isReservedPlanName(name), name).toBe(plugin.isReservedPlanName(name))
  }
  expect(isReservedPlanName(' Standard Equipment ')).toBe(true)
})

describe('shared rule plan list', () => {
  it('reads the list in the caller scope, keeping an unreadable plan as null', async () => {
    const unreadable = { id: 'srp_b', version: 1, status: 'retired', plan: null, updatedAt: null }
    success({ count: 2, limit: 100, items: [item(), unreadable], may: { set: false } })
    expect(await listRulePlans(scope)).toEqual({ items: [item(), unreadable], limit: 100, canSet: false })
    expect(fetch).toHaveBeenCalledWith(plans + query, expect.objectContaining({ cache: 'no-store' }))
  })

  it('refuses the whole list when any part of it is malformed', async () => {
    const list = { count: 1, limit: 100, items: [item()], may: { set: true } }
    for (const bad of [
      { ...list, count: 2 }, { ...list, limit: 0 }, { ...list, may: {} }, { ...list, items: null },
      ...[{ id: '' }, { version: 0 }, { status: 'deleted' }, { updatedAt: 1 }, { plan: undefined }, { plan: { name: 'x' } }]
        .map(change => ({ ...list, items: [{ ...item(), ...change }] })),
    ]) {
      success(bad)
      await expect(listRulePlans(scope)).rejects.toThrow('Invalid shared rule plan')
    }
  })
})

describe('shared rule plan save', () => {
  const edit: RulePlanSave = { planId, expectedVersion: 2, status: 'active', plan: shared() }

  it('sends exactly the four keys and accepts the matching receipt', async () => {
    success({ item: item(), written: true })
    expect(await saveRulePlan(scope, edit)).toEqual({ item: item(), written: true })
    expect(fetch.mock.calls[0][0]).toBe(plans + query)
    expect(sent()).toEqual(edit)
  })

  it('accepts a create, an unchanged save and the retirement of an unreadable plan', async () => {
    success({ item: { ...item(), version: 1 }, written: true })
    await saveRulePlan(scope, { ...edit, planId: null, expectedVersion: 0 })
    success({ item: item(), written: false })
    expect((await saveRulePlan(scope, { ...edit, expectedVersion: 3 })).written).toBe(false)
    success({ item: { ...item(), status: 'retired', plan: null }, written: true })
    expect((await saveRulePlan(scope, { ...edit, status: 'retired', plan: null })).item.plan).toBeNull()
  })

  it('rejects a receipt that does not answer the request', async () => {
    for (const receipt of [
      { item: item() },
      { item: { ...item(), id: 'srp_other' }, written: true },
      { item: { ...item(), version: 4 }, written: true },
      { item: { ...item(), status: 'retired' }, written: true },
      { item: { ...item(), plan: { ...shared(), name: 'Other' } }, written: true },
    ]) {
      success(receipt)
      await expect(saveRulePlan(scope, edit)).rejects.toThrow('Invalid shared rule plan')
    }
  })

  it('sends nothing for a reserved name or an impossible request', async () => {
    for (const bad of [
      { ...edit, plan: { ...shared(), name: 'Custom equipment' } },
      { ...edit, plan: { ...shared(), name: ' ' } },
      { ...edit, status: 'retired' as const },
      { ...edit, expectedVersion: 0 },
      { ...edit, planId: null },
      { ...edit, planId: null, expectedVersion: 0, plan: null },
    ]) await expect(saveRulePlan(scope, bad)).rejects.toThrow('Invalid shared rule plan')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('passes a refusal on with its status and code, and never resends', async () => {
    fail(409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN')
    await expect(saveRulePlan(scope, edit)).rejects.toMatchObject({ status: 409, code: 'STOCK_PREP_RULE_PLAN_NAME_TAKEN' })
    fetch.mockRejectedValueOnce(new Error('lost'))
    await expect(saveRulePlan(scope, edit)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('shared rule plan apply', () => {
  const project = 'QA/01 #A'
  const request: RulePlanApply = {
    projectNo: project, expectedTargetId: 'target-a', expectedVersion: 0, planId, expectedPlanVersion: 3, replaceExisting: false,
  }
  const origin = { planId, planVersion: 3, sheetChanged: false, planState: 'same' }
  const applied = () => ({
    projectNo: project, targetId: 'target-a', sheetId: 'sheet-a', status: 'active', version: 1, may: { set: true },
    rules: { active: shared(), saved: [shared()] }, written: true, replaced: false, origin,
  })

  it('posts the five keys to the sheet and returns its new state', async () => {
    success(applied())
    expect(await applyRulePlan(scope, request)).toMatchObject({ version: 1, written: true, replaced: false, origin })
    expect(fetch.mock.calls[0][0]).toBe(`/api/integration/stock-preparation/projects/${encodeURIComponent(project)}/target/material-change-rules/apply-plan${query}`)
    const { projectNo: _projectNo, ...body } = request
    expect(sent()).toEqual(body)
  })

  it('keeps the sheet version when nothing was written', async () => {
    success({ ...applied(), version: 4, written: false })
    expect((await applyRulePlan(scope, { ...request, expectedVersion: 4 })).version).toBe(4)
  })

  it('rejects a receipt for another sheet, version or plan', async () => {
    for (const change of [
      { projectNo: 'other' }, { targetId: 'target-b' }, { version: 2 }, { written: false }, { replaced: undefined },
      { status: 'archived' }, { origin: null }, { origin: { ...origin, planId: 'srp_other' } },
      { origin: { ...origin, planVersion: 2 } },
    ]) {
      success({ ...applied(), ...change })
      await expect(applyRulePlan(scope, request)).rejects.toThrow()
    }
  })
})

describe('usage rows and the library', () => {
  const base = { projectNo: 'QA-1', sheetId: 'sheet-a', status: 'active', shared: false, readable: true, version: 1, copies: [] }
  const plan = { name: 'Shared check', preset: 'custom', adjusted: true }
  const origin = { planId, planVersion: 3, sheetChanged: true, planState: 'updated' }

  it('reads the registration and origin, and null from an older server', async () => {
    success({ count: 3, items: [
      { ...base, plan, targetId: 'target-a', origin },
      { ...base, plan },
      { ...base, readable: false, version: null, plan: null, targetId: 'target-c', origin: null },
    ] })
    expect((await listMaterialRulesUsage(scope)).map(row => [row.targetId, row.origin]))
      .toEqual([['target-a', origin], [null, null], ['target-c', null]])
  })

  it('refuses a half-formed origin or registration', async () => {
    for (const change of [{ targetId: 7 }, { origin: {} }, { origin: { ...origin, planState: 'gone' } }]) {
      success({ count: 1, items: [{ ...base, plan, ...change }] })
      await expect(listMaterialRulesUsage(scope)).rejects.toThrow('Invalid material change rules')
    }
  })
})
