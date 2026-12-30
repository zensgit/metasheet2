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

export const englishPresetNames: Readonly<Record<PresetId, string>> = {
  std: 'Standard equipment', custom: 'Custom equipment', spare: 'After-sales spares',
}
const reservedNames = new Map<string, PresetId>()
for (const id of presetIds) {
  reservedNames.set(defaultPlan(id).name.toLowerCase(), id)
  reservedNames.set(englishPresetNames[id].toLowerCase(), id)
}

/** A built-in preset's own name, in either language: a shared plan may not take it. */
export function isReservedPlanName(name: string): boolean {
  return reservedNames.has(name.trim().toLowerCase())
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

export function parseMaterialRulesState(data: unknown, projectNo: string): MaterialRulesState {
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

export function samePlan(a: DispositionPlan, b: DispositionPlan) {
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

export function bindScope(scope: IntegrationScope, ownerCurrent?: () => boolean) {
  const { tenantId, workspaceId } = scope
  const scopeCurrent = () => tenantId === scope.tenantId && workspaceId === scope.workspaceId && (ownerCurrent?.() ?? true)
  const query = new URLSearchParams()
  if (tenantId) query.set('tenantId', tenantId)
  if (workspaceId) query.set('workspaceId', workspaceId)
  return { scopeCurrent, query }
}

/** Where a sheet stands against the shared plan last copied into it. */
export interface MaterialRulesOrigin {
  planId: string
  planVersion: number
  sheetChanged: boolean
  planState: 'same' | 'updated' | 'retired' | 'unreadable'
}

/** An absent origin is an older server; anything else must be complete. */
export function parseMaterialRulesOrigin(input: unknown): MaterialRulesOrigin | null {
  if (input === undefined || input === null) return null
  if (!record(input)) return invalid()
  const { planId, planVersion, sheetChanged, planState } = input
  if (typeof planId !== 'string' || !planId
    || typeof planVersion !== 'number' || !Number.isSafeInteger(planVersion) || planVersion < 1
    || typeof sheetChanged !== 'boolean'
    || (planState !== 'same' && planState !== 'updated' && planState !== 'retired' && planState !== 'unreadable')) return invalid()
  return { planId, planVersion, sheetChanged, planState }
}

/** One registered sheet and the plan it uses. The rules themselves stay in the single-project read. */
export interface MaterialRulesUsageRow {
  projectNo: string
  sheetId: string | null
  status: 'active' | 'archived' | null
  /** More than one registration names this sheet, so it does not identify a project. */
  shared: boolean
  /** 0 means the rules were never set. Null, with no plan, means this row could not be read. */
  version: number | null
  /** `adjusted`: the plan acts differently from the built-in it is based on. */
  plan: { name: string; preset: PresetId; adjusted: boolean } | null
  copies: string[]
  /** The registration, needed to apply a shared plan. Null from an older server. */
  targetId: string | null
  /** Null when the sheet's plan is its own. */
  origin: MaterialRulesOrigin | null
}

function isUsageStatus(value: unknown): value is MaterialRulesUsageRow['status'] {
  return value === null || value === 'active' || value === 'archived'
}

function usageRow(input: unknown): MaterialRulesUsageRow {
  if (!record(input) || typeof input.projectNo !== 'string' || !input.projectNo
    || (input.sheetId !== null && typeof input.sheetId !== 'string')
    || !isUsageStatus(input.status)
    || typeof input.shared !== 'boolean' || typeof input.readable !== 'boolean'
    || !Array.isArray(input.copies) || input.copies.some(name => typeof name !== 'string')) return invalid()
  const { projectNo, sheetId, status, shared, version, plan, copies } = input
  const targetId = input.targetId ?? null
  if (targetId !== null && (typeof targetId !== 'string' || !targetId)) return invalid()
  const row = { projectNo, sheetId, status, shared, copies: [...copies], targetId }
  if (!input.readable) return { ...row, version: null, plan: null, copies: [], origin: null }
  const preset = record(plan) && presetIds.find(id => id === plan.preset)
  if (!record(plan) || !preset || typeof plan.name !== 'string' || !plan.name.trim() || typeof plan.adjusted !== 'boolean'
    || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return invalid()
  return { ...row, version, plan: { name: plan.name, preset, adjusted: plan.adjusted }, origin: parseMaterialRulesOrigin(input.origin) }
}

export async function listMaterialRulesUsage(scope: IntegrationScope, ownerCurrent?: () => boolean): Promise<MaterialRulesUsageRow[]> {
  const { scopeCurrent, query } = bindScope(scope, ownerCurrent)
  const path = '/api/integration/stock-preparation/material-change-rules/usage'
  const data = await readPrivatePage(query.size ? `${path}?${query}` : path,
    response => parseStockPreparationConfirmResponse<unknown>(response, { interruptible: true }),
    'Material rules session changed', scopeCurrent)
  if (!record(data) || !Array.isArray(data.items) || data.count !== data.items.length) return invalid()
  return data.items.map(usageRow)
}

export function createMaterialRulesApi(scope: IntegrationScope, ownerCurrent?: () => boolean): MaterialRulesApi {
  const { scopeCurrent, query } = bindScope(scope, ownerCurrent)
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
      return parseMaterialRulesState(await readRulesPage(projectNo), projectNo)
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
        ...(current.rules.saved.length ? { editorVersion: 2 } : {}),
      }, parseStockPreparationConfirmResponse<unknown>, scopeCurrent, 'Material rules session changed')
      if (!record(receipt) || receipt.written !== expectedWritten) return invalid()
      const updated = parseMaterialRulesState(receipt, projectNo)
      if (!updated.canSave || updated.targetId !== targetId || updated.sheetId !== sheetId
        || updated.version !== version + Number(expectedWritten) || !sameRules(updated.rules, expected)) return invalid()
      return updated
    },
  }
}
