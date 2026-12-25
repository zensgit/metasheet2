// 公共方案库: the tenant's shared material change rule plans. A plan reaches a sheet only as a copy,
// so nothing here changes a sheet except applyRulePlan, one sheet per call.
import type { IntegrationScope } from '../workbench'
import { parseStockPreparationConfirmResponse } from './confirmApi'
import {
  bindScope, isReservedPlanName, parseMaterialRulesOrigin, parseMaterialRulesState, samePlan,
  type MaterialRulesOrigin, type MaterialRulesState,
} from './materialChangeRules'
import { parsePlan, type DispositionPlan } from './materialDisposition'
import { postPrivateDecision, readPrivatePage } from './privateRead'

export type RulePlanStatus = 'active' | 'retired'

export interface RulePlanItem {
  id: string
  version: number
  status: RulePlanStatus
  /** Null when the stored plan cannot be read: it can still be edited or retired. */
  plan: DispositionPlan | null
  updatedAt: string | null
}

export interface RulePlanList {
  items: RulePlanItem[]
  limit: number
  canSet: boolean
}

/**
 * Create: planId null, expectedVersion 0, status active and a plan. Edit: planId, status active and a plan.
 * Retire: status retired, plan null. Restore: status active, plan null.
 */
export interface RulePlanSave {
  planId: string | null
  expectedVersion: number
  status: RulePlanStatus
  plan: DispositionPlan | null
}

export interface RulePlanApply {
  projectNo: string
  expectedTargetId: string
  expectedVersion: number
  planId: string
  expectedPlanVersion: number
  replaceExisting: boolean
}

export interface RulePlanApplied extends MaterialRulesState {
  written: boolean
  replaced: boolean
  origin: MaterialRulesOrigin
}

const plansPath = '/api/integration/stock-preparation/material-change-rules/plans'
const sessionError = 'Material rules session changed'

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}

function invalid(): never {
  throw new Error('Invalid shared rule plan')
}

function withQuery(path: string, query: URLSearchParams): string {
  return query.size ? `${path}?${query}` : path
}

function planItem(input: unknown): RulePlanItem {
  if (!record(input)) return invalid()
  const { id, version, status, updatedAt } = input
  if (typeof id !== 'string' || !id
    || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
    || (status !== 'active' && status !== 'retired')
    || (updatedAt !== null && typeof updatedAt !== 'string')) return invalid()
  const plan = input.plan === null ? null : parsePlan(input.plan)
  if (input.plan !== null && !plan) return invalid()
  return { id, version, status, plan, updatedAt }
}

export async function listRulePlans(scope: IntegrationScope, ownerCurrent?: () => boolean): Promise<RulePlanList> {
  const { scopeCurrent, query } = bindScope(scope, ownerCurrent)
  const data = await readPrivatePage(withQuery(plansPath, query),
    response => parseStockPreparationConfirmResponse<unknown>(response, { interruptible: true }),
    sessionError, scopeCurrent)
  if (!record(data) || !Array.isArray(data.items) || data.count !== data.items.length
    || typeof data.limit !== 'number' || !Number.isSafeInteger(data.limit) || data.limit < 1
    || !record(data.may) || typeof data.may.set !== 'boolean') return invalid()
  return { items: data.items.map(planItem), limit: data.limit, canSet: data.may.set }
}

/** Sent once. A lost reply leaves the outcome unknown: read the list again before offering a retry. */
export async function saveRulePlan(
  scope: IntegrationScope, request: RulePlanSave, ownerCurrent?: () => boolean,
): Promise<{ item: RulePlanItem; written: boolean }> {
  const { scopeCurrent, query } = bindScope(scope, ownerCurrent)
  const { planId, expectedVersion, status } = request
  const plan = request.plan === null ? null : parsePlan(request.plan)
  if (request.plan !== null && (!plan || isReservedPlanName(plan.name))) return invalid()
  if (status === 'retired' && plan) return invalid()
  if (planId === null ? expectedVersion !== 0 || status !== 'active' || !plan
    : !planId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return invalid()
  const receipt = await postPrivateDecision(withQuery(plansPath, query), { planId, expectedVersion, status, plan },
    parseStockPreparationConfirmResponse<unknown>, scopeCurrent, sessionError)
  if (!record(receipt) || typeof receipt.written !== 'boolean') return invalid()
  const item = planItem(receipt.item)
  const written = receipt.written
  if ((planId === null ? !written : item.id !== planId) || item.status !== status
    || item.version !== expectedVersion + Number(written)
    || (plan && (!item.plan || !samePlan(item.plan, plan)))) return invalid()
  return { item, written }
}

/** Copy one shared plan into one sheet. The server reads the plan content itself. Sent once, like a save. */
export async function applyRulePlan(
  scope: IntegrationScope, request: RulePlanApply, ownerCurrent?: () => boolean,
): Promise<RulePlanApplied> {
  const { scopeCurrent, query } = bindScope(scope, ownerCurrent)
  const { projectNo, expectedTargetId, expectedVersion, planId, expectedPlanVersion, replaceExisting } = request
  if (!projectNo.trim() || !expectedTargetId || !planId
    || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0
    || !Number.isSafeInteger(expectedPlanVersion) || expectedPlanVersion < 1) return invalid()
  const path = `/api/integration/stock-preparation/projects/${encodeURIComponent(projectNo)}/target/material-change-rules/apply-plan`
  const receipt = await postPrivateDecision(withQuery(path, query), {
    expectedTargetId, expectedVersion, planId, expectedPlanVersion, replaceExisting,
  }, parseStockPreparationConfirmResponse<unknown>, scopeCurrent, sessionError)
  if (!record(receipt) || typeof receipt.written !== 'boolean' || typeof receipt.replaced !== 'boolean') return invalid()
  const updated = parseMaterialRulesState(receipt, projectNo)
  const origin = parseMaterialRulesOrigin(receipt.origin)
  const { written, replaced } = receipt
  if (!updated.canSave || updated.targetId !== expectedTargetId
    || updated.version !== expectedVersion + Number(written)
    || !origin || origin.planId !== planId || origin.planVersion !== expectedPlanVersion) return invalid()
  return { ...updated, written, replaced, origin }
}
