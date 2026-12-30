/**
 * Chinese shown for admin account and authorization refusals.
 * The server message stays English; callers use this text when the code is known.
 */
export const ADMIN_ACCESS_REFUSAL_TEXT: Readonly<Record<string, string>> = {
  USER_ACCESS_BUSY: '相关账号正在处理另一项变更，请稍后重试。',
  AUTHORIZATION_INPUT_BUSY: '权限数据正在被另一项操作修改，请稍后重试。',
  AUTHORIZATION_INPUT_PLAN_STALE: '处理过程中受影响的账号发生了变化，请刷新页面后重试。',
  AUTHORIZATION_INPUT_FANOUT_LIMIT: '这次变更涉及的账号过多，无法一次完成，请拆分后再试。',
  USER_ACCESS_BATCH_CAPACITY_EXCEEDED: '这次操作涉及的账号数超过单次允许的上限，重试不会成功。请拆分成较小的批次，或联系系统管理员。',
  USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED: '系统尚未配置批量操作的容量上限，此操作暂不可用，重试不会成功。请联系系统管理员。',
  USER_ACCESS_OUTCOME_UNKNOWN: '操作结果未确认，可能已经生效。请先刷新页面核对，再决定是否重试。',
  PRINCIPAL_NOT_IN_ORG: '所选的人员、成员组或角色不在本组织，或已不存在，请重新搜索后选择。',
  LINK_TARGET_PRIVILEGED: '该本地用户拥有管理权限，不能在这里绑定目录成员。',
  LOGIN_IDENTITY_CONFIRMATION_REQUIRED: '此操作会改变该用户的钉钉登录方式，需要本人确认，不能由管理员代为完成。',
}

function refusalRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function refusalCode(error: unknown): string {
  const record = refusalRecord(error)
  if (!record) return ''
  // A full response body carries the refusal on error.code. Use that when it is
  // non-empty. Otherwise a top-level code still applies, including when the caller
  // already unwrapped the body and there is no error object.
  const nested = refusalRecord(record.error)
  if (nested && typeof nested.code === 'string' && nested.code) return nested.code
  return typeof record.code === 'string' && record.code ? record.code : ''
}

/**
 * Chinese for a known refusal code. Returns null when the code is absent or unknown
 * so the caller can keep its own mapping or the server message.
 */
export function adminAccessRefusalMessage(error: unknown): string | null {
  const code = refusalCode(error)
  if (!Object.prototype.hasOwnProperty.call(ADMIN_ACCESS_REFUSAL_TEXT, code)) return null
  return ADMIN_ACCESS_REFUSAL_TEXT[code] ?? null
}
