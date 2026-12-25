import { isGatewayInterferenceError, isWriteRefused } from '../../../utils/networkErrors'
import { englishPresetNames, type MaterialRulesOrigin } from '../../../services/integration/stockPreparation/materialChangeRules'
import { defaultPlan, type DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'

/** Chinese, English. */
export type RulePlanText = readonly [string, string]

type NamedPlan = Pick<DispositionPlan, 'name' | 'preset'>

/** Has this plan a name of its own, or still the built-in's? */
export function isRenamedPlan(plan: NamedPlan): boolean {
  return plan.name !== defaultPlan(plan.preset).name
}

export function planDisplayName(plan: NamedPlan): RulePlanText {
  return [plan.name, isRenamedPlan(plan) ? plan.name : englishPresetNames[plan.preset]]
}

export function planBasis(plan: NamedPlan): RulePlanText {
  return ['基于' + defaultPlan(plan.preset).name, 'Based on ' + englishPresetNames[plan.preset]]
}

/** Where a sheet stands against the shared plan last copied into it. */
export function originText(origin: MaterialRulesOrigin | null): RulePlanText {
  if (!origin) return ['本表自有方案', 'The sheet’s own plan']
  const changed = origin.sheetChanged
  switch (origin.planState) {
    case 'unreadable': return ['公共方案暂时无法读取', 'The shared plan cannot be read right now']
    case 'retired': return changed
      ? ['公共方案已停用，本表规则不受影响；本表已改', 'The shared plan is retired. This sheet keeps its rules, which were changed here']
      : ['公共方案已停用，本表规则不受影响', 'The shared plan is retired. This sheet keeps its rules']
    case 'updated': return changed
      ? ['本表已改，公共方案也已更新', 'Changed on this sheet, and the shared plan was updated']
      : ['公共方案已更新，本表仍是应用时的版本', 'The shared plan was updated. This sheet still has the version applied to it']
    default: return changed ? ['本表已改', 'Changed on this sheet'] : ['与公共方案一致', 'Same as the shared plan']
  }
}

export function failureOf(error: unknown): { status?: number; code: string } {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
  return { status: typeof status === 'number' ? status : undefined, code: typeof code === 'string' ? code : '' }
}

/** The server answered that it wrote nothing. Everything else leaves the outcome of a write unknown. */
export function planWriteRefused(error: unknown): boolean {
  return isWriteRefused(error) || (failureOf(error).status === 501 && !isGatewayInterferenceError(error))
}

const outdated: RulePlanText = ['服务器还没有升级，公共方案暂不可用。', 'This server has not been upgraded yet, so shared plans are unavailable.']
const switchedOff: RulePlanText = ['服务器没有开启项目备料表，公共方案不可用。', 'Project sheets are switched off on this server, so shared plans are unavailable.']

/** A refusal about the server or the session, not about one plan or one sheet. */
export function serverRefusalText(error: unknown): RulePlanText | undefined {
  const { status, code } = failureOf(error)
  if (status === 401) return ['登录已失效，请重新登录。', 'Your session ended. Sign in again.']
  if (status === 403) return ['你没有权限进行这个操作。', 'You do not have permission to do this.']
  if (status === 404 && code === 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED') return switchedOff
  return status === 404 || status === 501 ? outdated : undefined
}

export const planNameTaken: RulePlanText = ['已有同名的公共方案，请换一个名称。', 'A shared plan with this name exists. Choose another name.']
export const planRetired: RulePlanText = ['该方案已停用，请先恢复。', 'This plan is retired. Restore it first.']

const libraryRefusals = new Map<string, RulePlanText>([
  ['STOCK_PREP_RULE_PLAN_NAME_TAKEN', planNameTaken],
  ['STOCK_PREP_RULE_PLAN_LIMIT', ['公共方案已达 100 个。', 'There are already 100 shared plans.']],
  ['STOCK_PREP_RULE_PLAN_CONFLICT', ['方案刚被别人改过。你的修改还在，请重新载入后再保存。', 'Someone else just changed this plan. Your edits are still here. Reload the plan before saving.']],
  ['STOCK_PREP_RULE_PLAN_ABSENT', ['该公共方案已不存在。', 'This shared plan no longer exists.']],
  ['STOCK_PREP_RULE_PLAN_RETIRED', planRetired],
  ['STOCK_PREP_RULE_PLAN_REQUEST_INVALID', ['方案内容无效，未保存。', 'The plan is not valid and was not saved.']],
])

export function libraryRefusalText(error: unknown): RulePlanText {
  return libraryRefusals.get(failureOf(error).code) ?? serverRefusalText(error)
    ?? ['服务器没有接受这次修改，未保存。', 'The server did not accept the change. Nothing was saved.']
}

/** Refusals that hold for every sheet: the plan the user confirmed is no longer the plan on the server. */
const planRefusals = new Map<string, RulePlanText>([
  ['STOCK_PREP_RULE_PLAN_CONFLICT', ['公共方案刚被别人改过，请核对最新内容后再应用。', 'Someone else just changed the shared plan. Check the latest version before applying it.']],
  ['STOCK_PREP_RULE_PLAN_ABSENT', ['该公共方案已不存在。', 'This shared plan no longer exists.']],
  ['STOCK_PREP_RULE_PLAN_RETIRED', ['该公共方案已停用，请先恢复。', 'This shared plan is retired. Restore it first.']],
])

interface SheetRefusal { text: RulePlanText; override?: true }
const sheetRefusals = new Map<string, SheetRefusal>([
  ['STOCK_PREP_RULE_PLAN_SHEET_CHANGED', { override: true, text: ['本表有自己的修改。勾选“覆盖本表的修改”后可重试。',
    'This sheet has its own changes. Tick “Overwrite this sheet’s changes” to try again.'] }],
  ['STOCK_PREP_RULE_PLAN_SHEET_NAME_CLASH', { override: true, text: ['本表已有同名但内容不同的方案。覆盖后无法找回该副本。',
    'This sheet has a different plan with the same name. Once overwritten, that copy cannot be recovered.'] }],
  ['STOCK_PREP_RULE_PLAN_SHEET_BUILTIN_CLASH', { text: ['本表有一个改过名的内置方案与公共方案同名。请先在该表恢复默认，或给公共方案换名。',
    'A renamed built-in plan on this sheet has the shared plan’s name. Restore its default on the sheet, or rename the shared plan.'] }],
  ['STOCK_PREP_RULE_PLAN_SHEET_FULL', { text: ['本表已有 20 个副本，无法再添加。请联系管理员处理。',
    'This sheet already has 20 saved copies, so no more can be added. Contact your administrator.'] }],
  ['STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', { text: ['本表规则刚被别人改过，请刷新清单后重试。',
    'Someone else just changed this sheet’s rules. Refresh the list and try again.'] }],
  ['STOCK_PREPARATION_PROJECT_ARCHIVED', { text: ['该表已归档。', 'This sheet is archived.'] }],
  ['STOCK_PREPARATION_PROJECT_ABSENT', { text: ['该项目已不存在。', 'This project no longer exists.'] }],
])

/** What a refused copy means for this sheet, and whether the remaining sheets would meet the same answer. */
export function applyRefusal(error: unknown): SheetRefusal & { stop: boolean } {
  const { code } = failureOf(error)
  const sheet = sheetRefusals.get(code)
  if (sheet) return { ...sheet, stop: false }
  const all = planRefusals.get(code) ?? serverRefusalText(error)
  return all ? { text: all, stop: true }
    : { text: ['服务器没有接受这次请求，未写入。', 'The server did not accept the request. Nothing was written.'], stop: false }
}
