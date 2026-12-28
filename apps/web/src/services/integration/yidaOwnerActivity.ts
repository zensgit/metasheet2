/** Older pages parse the status response with a closed key set. */
export const YIDA_ROLE_HEADERS = { 'X-MetaSheet-Yida-Owner-Role-Version': '1' } as const
export const YIDA_MEMBERSHIP_REQUIRED = 'YIDA_OWNER_MEMBERSHIP_REQUIRED'
export const yidaMembershipMessage = {
  zh: '你还不是宜搭负责人。请联系平台管理员，在「角色管理」中为你分配宜搭负责人角色。',
  en: 'You are not a YiDa operator. Ask a platform administrator to appoint you in Role management.',
}

/** Only interpret the known reason on an otherwise valid refusal. Never display header text. */
export function membershipRefused(response: Response) {
  return !response.ok && response.headers.get('X-Yida-Owner-Reason') === YIDA_MEMBERSHIP_REQUIRED
}

export const yidaActionLabels = {
  register_target: ['登记目标表单', 'Register a target form'],
  save_setting: ['保存推送配置', 'Save push settings'],
  enable_setting: ['启用推送配置', 'Enable push settings'],
  disable_setting: ['停用推送配置', 'Disable push settings'],
  create_connection: ['新建连接', 'Create a connection'],
  replace_connection: ['更换连接凭据', 'Replace connection credentials'],
  revoke_connection: ['撤销连接', 'Revoke a connection'],
  change_credential: ['更换表单凭据', 'Change form credentials'],
  start_reconciliation: ['发起对账', 'Start reconciliation'],
  finish_reconciliation_step: ['执行对账步骤', 'Run a reconciliation step'],
  abandon_reconciliation: ['放弃对账', 'Abandon reconciliation'],
  save_setup_draft: ['保存接入草稿', 'Save a setup draft'],
  discard_setup_draft: ['丢弃接入草稿', 'Discard a setup draft'],
  initialize: ['首次接入', 'First-time setup'],
} as const

export type YidaAction = keyof typeof yidaActionLabels
export function isYidaAction(value: unknown): value is YidaAction {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(yidaActionLabels, value)
}

export interface YidaOwnerActivity {
  readonly isMember: boolean
  readonly members: readonly string[]
  readonly entries: readonly Readonly<{
    occurredAt: string
    operatorName: string | null
    action: YidaAction
    form: string | null
    started: boolean
  }>[]
}
