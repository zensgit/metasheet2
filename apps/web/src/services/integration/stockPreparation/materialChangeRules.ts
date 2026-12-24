import type { IntegrationScope } from '../workbench'
import { samePreferences } from './materialRuleOptions'
import { parseStockPreparationConfirmResponse } from './confirmApi'
import { defaultPlan, dispositionChangeTypes, parsePlan, presetIds, type DispositionPlan, type PresetId } from './materialDisposition'
import { postPrivateDecision, readPrivatePage } from './privateRead'

export interface MaterialChangeRules {
  active: DispositionPlan
  saved: DispositionPlan[]
  builtinOverrides?: Partial<Record<PresetId, DispositionPlan>>
}

export interface MaterialRulesState {
  projectNo: string
  targetId: string
  sheetId: string
  status: 'active' | 'archived'
  version: number
  rules: MaterialChangeRules
  canSave: boolean
}

export interface MaterialRulesHistoryEntry {
  version: number
  active: DispositionPlan
}

export class MaterialRulesHistoryChangedError extends Error {
  readonly change: 'registration' | 'version'
  readonly observedVersion?: number

  constructor(change: 'registration' | 'version' = 'version', observedVersion?: number) {
    super('The order or material change configuration changed')
    this.name = 'MaterialRulesHistoryChangedError'
    this.change = change
    this.observedVersion = observedVersion
  }
}

/** The check that precedes the write could not be answered (network, server busy): nothing was sent. */
export class MaterialRulesNotSentError extends Error {
  constructor() {
    super('The project registration could not be checked; the rules were not sent')
    this.name = 'MaterialRulesNotSentError'
  }
}

export interface MaterialRulesApi {
  read(projectNo: string): Promise<MaterialRulesState>
  history?(current: MaterialRulesState): Promise<MaterialRulesHistoryEntry[]>
  save(current: MaterialRulesState, rules: MaterialChangeRules): Promise<MaterialRulesState>
}

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}

function invalid(): never {
  throw new Error('Invalid material change rules')
}

const englishPresetNames: Record<PresetId, string> = {
  std: 'standard equipment', custom: 'custom equipment', spare: 'after-sales spares',
}
const reservedNames = new Map<string, PresetId>()
for (const id of presetIds) {
  reservedNames.set(defaultPlan(id).name.toLowerCase(), id)
  reservedNames.set(englishPresetNames[id], id)
}

// The entire document is a single revision. Dropping an invalid copy would silently delete it
// on the next save. Keep the same vocabulary and name restrictions as the server.
export function parseMaterialChangeRules(input: unknown): MaterialChangeRules {
  if (!record(input) || !Object.prototype.hasOwnProperty.call(input, 'active') || !Object.prototype.hasOwnProperty.call(input, 'saved')
    || Object.keys(input).some(key => !['active', 'saved', 'builtinOverrides'].includes(key))
    || !Array.isArray(input.saved) || input.saved.length > 20) return invalid()
  const active = parsePlan(input.active)
  if (!active) return invalid()
  const names = new Set(reservedNames.keys())
  const builtinOverrides: Partial<Record<PresetId, DispositionPlan>> = {}
  if (Object.prototype.hasOwnProperty.call(input, 'builtinOverrides')) {
    const slots = input.builtinOverrides
    if (!record(slots) || ![Object.prototype, null].includes(Object.getPrototypeOf(slots))) return invalid()
    for (const [id, entry] of Object.entries(slots)) {
      const plan = parsePlan(entry)
      if (!plan || plan.preset !== id) return invalid()
      const name = plan.name.toLowerCase()
      if (names.has(name) && reservedNames.get(name) !== id) return invalid()
      names.add(name)
      builtinOverrides[plan.preset] = plan
    }
  }
  const saved: DispositionPlan[] = []
  for (const entry of input.saved) {
    const plan = parsePlan(entry)
    if (!plan || names.has(plan.name.toLowerCase())) return invalid()
    names.add(plan.name.toLowerCase())
    saved.push(plan)
  }
  return Object.keys(builtinOverrides).length ? { active, saved, builtinOverrides } : { active, saved }
}

function state(data: unknown, projectNo: string): MaterialRulesState {
  if (!record(data) || data.projectNo !== projectNo || !projectNo.trim()
    || typeof data.targetId !== 'string' || !data.targetId.trim()
    || typeof data.sheetId !== 'string' || !data.sheetId.trim()
    || (data.status !== 'active' && data.status !== 'archived')
    || !record(data.may) || typeof data.may.set !== 'boolean'
    || typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 0) return invalid()
  return {
    projectNo, targetId: data.targetId, sheetId: data.sheetId, version: data.version, status: data.status,
    rules: parseMaterialChangeRules(data.rules), canSave: data.status === 'active' && data.may.set,
  }
}

function samePlan(a: DispositionPlan, b: DispositionPlan) {
  return a.name === b.name && a.preset === b.preset && samePreferences(a, b)
    && dispositionChangeTypes.every(key => a.overrides[key] === b.overrides[key])
}

export function sameRules(a: MaterialChangeRules, b: MaterialChangeRules) {
  return samePlan(a.active, b.active) && a.saved.length === b.saved.length
    && a.saved.every((plan, index) => samePlan(plan, b.saved[index]))
    && presetIds.every(id => {
      const left = a.builtinOverrides?.[id]
      const right = b.builtinOverrides?.[id]
      return left && right ? samePlan(left, right) : left === right
    })
}

// This is a bounded list of earlier settings, never evidence of a decision on a batch.
// A registration that predates history may legitimately have only a short suffix.
function previousPlans(data: unknown, current: MaterialRulesState): MaterialRulesHistoryEntry[] {
  if (!record(data) || typeof data.projectNo !== 'string' || typeof data.targetId !== 'string'
    || typeof data.sheetId !== 'string' || typeof data.version !== 'number' || !Number.isSafeInteger(data.version)
    || !Number.isSafeInteger(current.version) || current.version < 0
    || !Array.isArray(data.history) || data.history.length > 10) return invalid()
  if (data.status !== current.status || data.projectNo !== current.projectNo || data.targetId !== current.targetId
    || data.sheetId !== current.sheetId) {
    throw new MaterialRulesHistoryChangedError('registration')
  }
  // Only this registration can advance the editor's revision floor. Never pass
  // another order's revision, identity or historical plan through the error.
  if (data.version !== current.version) {
    throw new MaterialRulesHistoryChangedError('version', data.version > current.version ? data.version : undefined)
  }
  return data.history.map((entry: unknown, index: number) => {
    const version = current.version - 1 - index
    if (!record(entry) || Object.keys(entry).length !== 2 || version < 1 || entry.version !== version) return invalid()
    const active = parsePlan(entry.active)
    if (!active) return invalid()
    return { version, active }
  })
}

export function createMaterialRulesApi(scope: IntegrationScope, ownerCurrent?: () => boolean): MaterialRulesApi {
  const { tenantId, workspaceId } = scope
  const scopeCurrent = () => tenantId === scope.tenantId && workspaceId === scope.workspaceId && (ownerCurrent?.() ?? true)
  const query = new URLSearchParams()
  if (tenantId) query.set('tenantId', tenantId)
  if (workspaceId) query.set('workspaceId', workspaceId)
  function path(projectNo: string, history = false) {
    if (!projectNo.trim()) return invalid()
    const base = `/api/integration/stock-preparation/projects/${encodeURIComponent(projectNo)}/target/material-change-rules`
    const params = new URLSearchParams(query)
    if (history) params.set('history', 'previous')
    return params.size ? `${base}?${params}` : base
  }
  function readRulesPage(projectNo: string, history = false) {
    return readPrivatePage(path(projectNo, history),
      response => parseStockPreparationConfirmResponse<unknown>(response, { interruptible: true }),
      'Material rules session changed', scopeCurrent)
  }
  return {
    async read(projectNo) {
      return state(await readRulesPage(projectNo), projectNo)
    },
    async history(current) {
      return previousPlans(await readRulesPage(current.projectNo, true), current)
    },
    async save(current, rules) {
      if (!current.canSave || current.status !== 'active') return invalid()
      const { projectNo, targetId, sheetId, version } = current
      const expected = parseMaterialChangeRules(rules)
      const expectedWritten = !sameRules(current.rules, expected)
      const receipt = await postPrivateDecision(path(projectNo), {
        expectedTargetId: targetId, expectedVersion: version, rules: expected,
      }, parseStockPreparationConfirmResponse<unknown>, scopeCurrent, 'Material rules session changed')
      if (!record(receipt) || receipt.written !== expectedWritten) return invalid()
      const updated = state(receipt, projectNo)
      if (!updated.canSave || updated.targetId !== targetId || updated.sheetId !== sheetId
        || updated.version !== version + Number(expectedWritten) || !sameRules(updated.rules, expected)) return invalid()
      return updated
    },
  }
}
