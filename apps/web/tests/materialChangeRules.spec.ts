import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import {
  createMaterialRulesApi, listMaterialRulesUsage, MaterialRulesHistoryChangedError, parseMaterialChangeRules, sameRules, type MaterialChangeRules,
} from '../src/services/integration/stockPreparation/materialChangeRules'
import {
  allowedLevels, configuredLevel, defaultPlan, dispositionChangeTypes, levels, presetIds, type DispositionPlan,
} from '../src/services/integration/stockPreparation/materialDisposition'

import { actionChoices, manualChoices, suggestedActions, suggestedManual } from '../src/services/integration/stockPreparation/materialRuleOptions'
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const fetch = vi.mocked(apiFetch)
const require = createRequire(import.meta.url)
const plugin: { parseMaterialChangeRules(input: unknown): MaterialChangeRules | null } =
  require('../../../plugins/plugin-integration-core/lib/stock-preparation-material-change-rules.cjs')
const { __internals: { materialChangePlanAdjusted } }: { __internals: { materialChangePlanAdjusted(plan: DispositionPlan): boolean } } =
  require('../../../plugins/plugin-integration-core/lib/stock-preparation-project-target-store.cjs')
const project = 'QA/01 #A'
const scope = { tenantId: 'tenant & 1', workspaceId: 'space/2' }
const api = createMaterialRulesApi(scope)
const privateGet = expect.objectContaining({ cache: 'no-store', assertSession: expect.any(Function), signal: expect.any(AbortSignal) })
const empty = (): MaterialChangeRules => ({ active: defaultPlan('std'), saved: [] })
const revision = (): MaterialChangeRules => ({
  active: { ...defaultPlan('spare'), overrides: { version_changed: 'must' } },
  saved: [{ ...defaultPlan('custom'), name: 'Version check', overrides: { version_changed: 'warn' } }],
})
it('preserves each allowed action and manual instruction across both readers and rejects unknown choices', () => {
  for (const [group, choices] of Object.entries({ actions: actionChoices, manual: manualChoices })) {
    for (const [key, values] of Object.entries(choices)) {
      for (const value of [...values, 'invalid']) {
        const rules = { active: { ...defaultPlan('std'), [group]: { [key]: value } }, saved: [] }
        const accepted = value !== 'invalid'
        expect(plugin.parseMaterialChangeRules(rules)).toEqual(accepted ? rules : null)
        if (accepted) {
          expect(parseMaterialChangeRules(rules)).toEqual(rules)
          expect(sameRules(empty(), rules)).toBe(false)
        } else expect(() => parseMaterialChangeRules(rules)).toThrow('Invalid material change rules')
      }
    }
  }
})

const data = () => ({
  projectNo: project, targetId: 'target-a', sheetId: 'sheet-a', status: 'active',
  may: { set: true }, version: 7, rules: empty(),
})
function success(payload: unknown) {
  fetch.mockResolvedValueOnce(Response.json({ ok: true, data: payload }))
}
function fail(status: number, code: string) {
  fetch.mockResolvedValueOnce(Response.json({ ok: false, error: { code, message: 'raw server detail' } }, { status }))
}
beforeEach(() => { fetch.mockReset() })

describe('project material change rules validation', () => {
  it('validates each named built-in slot and reserves its original names in both languages', () => {
    const std = { ...defaultPlan('std'), name: 'Workshop' }
    const custom = { ...defaultPlan('custom'), name: 'Assembly' }
    const rules = { ...empty(), builtinOverrides: { std } }
    for (const input of [
      rules,
      { ...rules, builtinOverrides: { std, custom, spare: defaultPlan('spare') } },
      { ...rules, builtinOverrides: { std: { ...std, name: 'STANDARD EQUIPMENT' } } },
    ]) {
      expect(plugin.parseMaterialChangeRules(input)).toEqual(input)
      expect(parseMaterialChangeRules(input)).toEqual(input)
    }
    for (const slots of [null, [], undefined, new Date(), { std: custom }, { extra: std },
      { constructor: std }, { std: { ...std, revision: 1 } },
      { std: { ...std, overrides: { removed: 'log' } } },
      { std, custom: { ...custom, name: ' workshop ' } },
      { std: { ...std, name: ' 非标设备 ' } }, { std: { ...std, name: 'CUSTOM EQUIPMENT' } },
    ]) {
      const input = { ...empty(), builtinOverrides: slots }
      expect(plugin.parseMaterialChangeRules(input)).toBeNull()
      expect(() => parseMaterialChangeRules(input)).toThrow()
    }
    for (const name of [' workshop ', '标准设备', 'STANDARD EQUIPMENT']) {
      const conflict = { ...rules, saved: [{ ...std, name }] }
      expect(plugin.parseMaterialChangeRules(conflict)).toBeNull()
      expect(() => parseMaterialChangeRules(conflict)).toThrow()
    }
    const noSlots = { ...empty(), builtinOverrides: {} }
    expect(plugin.parseMaterialChangeRules(noSlots)).toEqual(empty())
    expect(parseMaterialChangeRules(noSlots)).toEqual(empty())
    expect(sameRules(noSlots, empty())).toBe(true)
    expect(sameRules(empty(), rules)).toBe(false)
    expect(sameRules(rules, parseMaterialChangeRules(rules))).toBe(true)
    expect(sameRules(rules, { ...rules, builtinOverrides: { std: { ...std, manual: { owner: 'reassign' } } } })).toBe(false)
  })

  it.each(presetIds)('matches the real plugin for every field/level in active and saved %s plans', preset => {
    for (const type of dispositionChangeTypes) {
      for (const level of levels) {
        const plan = { preset, name: ' QA plan ', overrides: { [type]: level } }
        for (const document of [{ active: plan, saved: [] }, { active: defaultPlan(preset), saved: [plan] }]) {
          const context = `${preset} ${type} ${level} ${document.saved.length ? 'saved' : 'active'}`
          const expected = plugin.parseMaterialChangeRules(document)
          expect(expected !== null, context).toBe(allowedLevels(type).includes(level))
          if (expected) expect(parseMaterialChangeRules(document), context).toEqual(expected)
          else expect(() => parseMaterialChangeRules(document), context).toThrow()
        }
      }
    }
  })

  it('rejects the whole document for illegal names, levels, extra fields and oversized libraries in both parsers', () => {
    const copy = (name: string) => ({ ...defaultPlan('custom'), name })
    const invalid: unknown[] = [
      null, [], {}, { active: defaultPlan('std') }, { ...empty(), apply: true },
      { ...empty(), active: { ...defaultPlan('std'), preset: 'other' } },
      { ...empty(), active: { ...defaultPlan('std'), apply: true } },
      { ...empty(), active: { ...defaultPlan('std'), overrides: { quantity_changed: 'auto' } } },
      { ...empty(), active: { ...defaultPlan('std'), overrides: { unrecognized_field: 'log' } } },
      { ...empty(), active: { ...defaultPlan('std'), overrides: { version_changed: 'approve' } } },
      { ...empty(), saved: [copy('ok'), { ...copy('illegal'), overrides: { removed: 'log' } }] },
      { ...empty(), saved: [copy('same'), copy(' SAME ')] },
      { ...empty(), saved: Array.from({ length: 21 }, (_, index) => copy(`Copy ${index}`)) },
      ...['', ' ', 'x'.repeat(33), '<plan>', 'line\nbreak', 'after\u2028break'].map(name => ({ ...empty(), active: copy(name) })),
      ...['标准设备', '非标设备', '售后备件', ' Standard Equipment ', 'CUSTOM EQUIPMENT', 'After-Sales Spares']
        .map(name => ({ ...empty(), saved: [copy(name)] })),
    ]
    for (const entry of invalid) {
      expect(plugin.parseMaterialChangeRules(entry)).toBeNull()
      expect(() => parseMaterialChangeRules(entry)).toThrow()
    }
    const full = { ...empty(), saved: Array.from({ length: 20 }, (_, i) => copy(`Copy ${i}`)) }
    expect(parseMaterialChangeRules(full)).toEqual(plugin.parseMaterialChangeRules(full))
    expect(parseMaterialChangeRules(full).saved).toHaveLength(20)
  })
})

describe('list of sheets and their plans', () => {
  const used = { projectNo: 'SYN-1', sheetId: 'sheet-a', status: 'active', shared: false, readable: true, version: 3,
    plan: { name: 'Workshop', preset: 'std', adjusted: true }, copies: ['Spare copy'] }
  const damaged = { projectNo: 'SYN-2', sheetId: 'sheet-b', status: 'archived', shared: true, readable: false,
    version: null, plan: null, copies: [] }
  const list = (items: unknown, count = Array.isArray(items) ? items.length : 0) => ({ count, items })

  it('reads the scoped list once and keeps an unreadable row beside the others', async () => {
    success(list([used, damaged]))
    const { readable: _used, ...first } = used
    const { readable: _damaged, ...second } = damaged
    const older = { targetId: null, origin: null }
    expect(await listMaterialRulesUsage(scope)).toEqual([{ ...first, ...older }, { ...second, ...older }])
    expect(fetch.mock.calls).toEqual([[
      '/api/integration/stock-preparation/material-change-rules/usage?tenantId=tenant+%26+1&workspaceId=space%2F2', privateGet,
    ]])
  })

  it('rejects a short or malformed list instead of showing a guessed plan', async () => {
    for (const payload of [
      null, list([used], 2), list(null), list([null]),
      ...[{ projectNo: '' }, { sheetId: 5 }, { status: 'deleted' }, { shared: 'no' }, { readable: undefined }, { copies: [1] },
        { plan: null }, { plan: { ...used.plan, preset: 'other' } }, { plan: { ...used.plan, name: ' ' } },
        { plan: { name: 'Workshop', preset: 'std' } }, { plan: { ...used.plan, adjusted: 'no' } }, { version: null }, { version: -1 },
      ].map(patch => list([{ ...used, ...patch }])),
    ]) {
      success(payload)
      await expect(listMaterialRulesUsage(scope)).rejects.toThrow()
    }
    fail(403, 'FORBIDDEN')
    await expect(listMaterialRulesUsage(scope)).rejects.toMatchObject({ status: 403 })
  })
})

it('calls a plan adjusted exactly where a choice differs from the default the editor shows', () => {
  for (const id of presetIds) {
    const plan = defaultPlan(id)
    expect(materialChangePlanAdjusted(plan)).toBe(false)
    for (const type of dispositionChangeTypes) for (const level of allowedLevels(type)) {
      expect(materialChangePlanAdjusted({ ...plan, overrides: { [type]: level } }), id + ' ' + type + ' ' + level)
        .toBe(level !== configuredLevel(plan, type))
    }
    for (const [group, choices, defaults] of [
      ['actions', actionChoices, suggestedActions(id)], ['manual', manualChoices, suggestedManual],
    ] as const) {
      for (const [key, values] of Object.entries(choices)) for (const value of values) {
        expect(materialChangePlanAdjusted({ ...plan, [group]: { [key]: value } }), id + ' ' + key + ' ' + value)
          .toBe(value !== (defaults as Record<string, string>)[key])
      }
    }
  }
})

describe('project material change rules API', () => {
  it('fetches recent active plans only on request, without mutating the default query or copying historical permissions', async () => {
    success({ ...data(), may: { set: false } })
    const current = await api.read(project)
    const { projectNo, targetId, sheetId, version } = current
    const history = [{ version: 6, active: revision().active }, { version: 5, active: defaultPlan('custom') }]
    success({ projectNo, targetId, sheetId, status: 'active', version, history })
    expect(await api.history!(current)).toEqual(history)
    expect(current.rules).toEqual(empty())
    expect(current.canSave).toBe(false)
    const base = '/api/integration/stock-preparation/projects/QA%2F01%20%23A/target/material-change-rules?tenantId=tenant+%26+1&workspaceId=space%2F2'
    expect(fetch.mock.calls[1]).toEqual([base + '&history=previous', privateGet])
    success(data())
    await api.read(project)
    expect(fetch.mock.calls[2]).toEqual([base, privateGet])
    success({ projectNo, targetId, sheetId, status: 'active', version, history: [] })
    expect(await api.history!(current)).toEqual([])
  })

  it.each(['current', 'history'])('discards a delayed %s refusal after switching accounts', async mode => {
    success(data())
    const current = await api.read(project)
    const response = new Response(null, { status: 403 })
    vi.spyOn(response, 'json').mockImplementationOnce(async () => {
      notifyAuthPrincipalChange()
      return { ok: false, error: { code: 'FORBIDDEN', message: '合成私有值' } }
    })
    fetch.mockResolvedValueOnce(response)
    const pending = mode === 'current' ? api.read(project) : api.history!(current)
    await expect(pending).rejects.toMatchObject({ message: 'Material rules session changed' })
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each(['tenantId', 'workspaceId'] as const)('withdraws history before body parsing when its bound %s changes', async key => {
    const editableScope = { ...scope }
    const bound = createMaterialRulesApi(editableScope)
    success(data())
    const current = await bound.read(project)
    const history = Response.json({ ok: true, data: { ...data(), history: [] } })
    const parse = vi.spyOn(history, 'json')
    fetch.mockImplementationOnce(async () => { editableScope[key] = 'changed'; return history })
    await expect(bound.history!(current)).rejects.toMatchObject({ message: 'Material rules session changed' })
    expect(parse).not.toHaveBeenCalled()
    await expect(bound.read(project)).rejects.toThrow('Material rules session changed')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reports a newer revision only for the same active registration', async () => {
    success(data())
    const current = await api.read(project)
    const response = { ...data(), version: 8, history: [] }
    success(response)
    await expect(api.history!(current)).rejects.toMatchObject({ change: 'version', observedVersion: 8 })
    success({ ...response, version: 6 })
    await expect(api.history!(current)).rejects.toMatchObject({ change: 'version', observedVersion: undefined })
    for (const changed of [
      { targetId: 'recreated' }, { projectNo: 'other' }, { sheetId: 'elsewhere' },
      { status: 'archived' }, { status: undefined },
    ]) {
      success({ ...response, ...changed })
      await expect(api.history!(current)).rejects.toMatchObject({ change: 'registration', observedVersion: undefined })
    }
  })

  it('rejects stale or malformed history as a whole instead of labeling the wrong version', async () => {
    success({ ...data(), version: 15 })
    const current = await api.read(project)
    const good = { version: 14, active: defaultPlan('spare') }
    const response = { ...current, history: [good] }
    const list = Array.from({ length: 11 }, (_, index) => ({ ...good, version: 14 - index }))
    for (const changed of [
      { targetId: 'recreated' }, { projectNo: 'other' }, { sheetId: 'elsewhere' }, { version: 16 },
      { status: 'archived' }, { status: undefined },
    ]) {
      success({ ...response, ...changed })
      await expect(api.history!(current)).rejects.toBeInstanceOf(MaterialRulesHistoryChangedError)
    }
    for (const payload of [
      data(),
      ...[undefined, null, {}, list, [good, good], [good, null], [good, { ...good, version: 12 }],
        [{ ...good, version: 15 }], [{ ...good, version: '14' }], [{ ...good, saved: [] }],
        [{ ...good, active: { ...good.active, overrides: { quantity_changed: 'auto' } } }],
      ].map(history => ({ ...response, history })),
    ]) {
      success(payload)
      await expect(api.history!(current)).rejects.toThrow()
    }
    success({ ...response, history: list.slice(0, 10) })
    expect(await api.history!(current)).toHaveLength(10)
    success({ ...response, version: 1, history: [{ ...good, version: 0 }] })
    await expect(api.history!({ ...current, version: 1 })).rejects.toThrow()
    fail(403, 'FORBIDDEN')
    await expect(api.history!(current)).rejects.toMatchObject({ status: 403 })
    expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true)
  })

  it('reads only the scoped registration, then posts only the version, target and validated rules', async () => {
    success({ ...data(), ignored: 'server-only metadata' })
    const current = await api.read(project)
    const url = '/api/integration/stock-preparation/projects/QA%2F01%20%23A/target/material-change-rules?tenantId=tenant+%26+1&workspaceId=space%2F2'
    expect(fetch).toHaveBeenCalledWith(url, privateGet)
    expect(current).toEqual({
      projectNo: project, targetId: 'target-a', sheetId: 'sheet-a', version: 7, status: 'active', rules: empty(), canSave: true,
    })
    const draft = revision()
    draft.saved[0].name = ' Version check '
    success({ ...data(), written: true, version: 8, rules: revision() })
    const result = await api.save(current, draft)
    expect(result.version).toBe(8)
    expect(result.rules).toEqual(revision())
    expect(current.version).toBe(7)
    expect(fetch).toHaveBeenCalledTimes(2)
    const [path, init] = fetch.mock.calls[1]
    expect(path).toBe(url)
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(String(init?.body))).toEqual({ expectedTargetId: 'target-a', expectedVersion: 7, rules: revision() })
    success({ ...data(), written: false, version: 8, rules: revision() })
    expect((await api.save(result, revision())).version).toBe(8)
  })

  it.each([
    { status: 'active', may: { set: false } },
    { status: 'archived', may: { set: true } },
  ])('does not issue a write for a read-only or archived registration', async restriction => {
    success({ ...data(), ...restriction })
    const current = await api.read(project)
    expect(current.canSave).toBe(false)
    await expect(api.save(current, revision())).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refuses an empty project or malformed write document before dispatch and leaves draft data intact', async () => {
    await expect(api.read(' ')).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    success(data())
    const current = await api.read(project)
    const bad: MaterialChangeRules = { ...revision(), saved: [{ ...defaultPlan('std'), name: '   ' }] }
    await expect(api.save(current, bad)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(bad.saved[0].name).toBe('   ')
    expect(current.rules).toEqual(empty())
  })

  it('rejects unreadable envelopes, wrong-project data, unrecognized status, permissions, revisions and invalid copies', async () => {
    fetch.mockResolvedValueOnce(new Response('invalid JSON'))
    await expect(api.read(project)).rejects.toThrow()
    const invalid: unknown[] = [
      null, [], {}, { ...data(), projectNo: 'different' }, { ...data(), version: 0.5 },
      { ...data(), version: -1 }, { ...data(), version: Number.MAX_SAFE_INTEGER + 1 },
      { ...data(), may: { set: 'true' } }, { ...data(), status: 'unknown' }, { ...data(), targetId: ' ' },
      { ...data(), sheetId: 5 }, { ...data(), rules: { ...empty(), saved: [defaultPlan('std')] } },
    ]
    for (const payload of invalid) {
      success(payload)
      await expect(api.read(project)).rejects.toThrow()
    }
  })

  it('propagates denied reads and stale-version conflicts without retrying a write', async () => {
    fail(403, 'FORBIDDEN')
    await expect(api.read(project)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
    success(data())
    const current = await api.read(project)
    fail(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
    await expect(api.save(current, revision())).rejects.toMatchObject({ status: 409, code: 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT' })
    expect(current.rules).toEqual(empty())
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('requires a write receipt matching the request, its project, registration, sheet and optimistic version', async () => {
    success(data())
    const current = await api.read(project)
    const receipt = { ...data(), rules: revision(), written: true, version: 8 }
    for (const patch of [
      { projectNo: 'different' }, { targetId: 'different' }, { sheetId: 'different' },
      { version: 7 }, { version: 9 }, { written: false }, { written: 'true' },
      { rules: { ...revision(), active: defaultPlan('custom') } },
      { rules: { ...revision(), saved: [] } }, { rules: { ...revision(), saved: [{ ...revision().saved[0], name: 'Other' }] } },
      { rules: { ...revision(), saved: [{ ...revision().saved[0], overrides: { version_changed: 'log' } }] } },
    ]) {
      success({ ...receipt, ...patch })
      await expect(api.save(current, revision())).rejects.toThrow()
    }
  })

  it('requires written and version to agree with changes to the active plan', async () => {
    success(data())
    const current = await api.read(project)
    const changed = { ...empty(), active: revision().active }
    success({ ...data(), rules: changed, written: false, version: 7 })
    await expect(api.save(current, changed)).rejects.toThrow()
    success({ ...data(), rules: empty(), written: true, version: 8 })
    await expect(api.save(current, empty())).rejects.toThrow()
  })

  it('counts reordering saved copies as a change and requires the same order in the receipt', async () => {
    const first = revision().saved[0]
    const second = { ...first, name: 'Second copy' }
    const original = { ...empty(), saved: [first, second] }
    const reordered = { ...empty(), saved: [second, first] }
    success({ ...data(), rules: original })
    const current = await api.read(project)
    success({ ...data(), rules: reordered, written: false, version: 7 })
    await expect(api.save(current, reordered)).rejects.toThrow()
    success({ ...data(), rules: original, written: true, version: 8 })
    await expect(api.save(current, reordered)).rejects.toThrow()
    success({ ...data(), rules: reordered, written: true, version: 8 })
    expect((await api.save(current, reordered)).rules.saved).toEqual([second, first])
  })

  it.each([
    { status: 'archived', may: { set: true } },
    { status: 'active', may: { set: false } },
  ])('rejects receipts for a registration that is no longer writable (%o)', async restriction => {
    success(data())
    const current = await api.read(project)
    for (const written of [false, true]) {
      const rules = written ? revision() : empty()
      success({ ...data(), ...restriction, rules, written, version: 7 + Number(written) })
      await expect(api.save(current, rules)).rejects.toThrow()
    }
  })

  it('accepts a semantically identical receipt whose JSON object keys are in a different order', async () => {
    success(data())
    const current = await api.read(project)
    const draft = revision()
    draft.active.overrides = { name_changed: 'log', version_changed: 'must' }
    draft.saved[0].overrides = { name_changed: 'log', version_changed: 'warn' }
    const responseRules = {
      saved: [{ overrides: { version_changed: 'warn', name_changed: 'log' }, preset: 'custom', name: 'Version check' }],
      active: { overrides: { version_changed: 'must', name_changed: 'log' }, preset: 'spare', name: draft.active.name },
    }
    success({ ...data(), rules: responseRules, written: true, version: 8 })
    const updated = await api.save(current, draft)
    expect(updated.rules).toEqual(draft)
    success({ ...data(), rules: draft, written: false, version: 8 })
    expect(await api.save(updated, draft)).toEqual(updated)
  })
})
