/**
 * DingTalk in-container login switch, as routes/auth.ts has read it since it shipped: trimmed, case-folded,
 * 'true' / '1' / 'yes'. Extracted so the readiness report asks the same reader (MO-S1).
 */
export function isDingTalkContainerLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['true', '1', 'yes'].includes(String(env.DINGTALK_CONTAINER_LOGIN_ENABLED ?? '').trim().toLowerCase())
}
