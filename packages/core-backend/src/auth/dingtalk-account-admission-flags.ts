/**
 * The DingTalk sign-in switches that say who is admitted, created or asked for a permission, with the loose boolean reader they have always used
 * (trimmed, case-folded; unrecognised text keeps the fallback). A module of its own, without imports, so the
 * readiness report can ask the same reader without loading the sign-in code (MO-S1).
 */
export function parseDingTalkBooleanEnv(name: string, fallback: boolean): boolean {
  const raw = String(process.env[name] ?? '').trim().toLowerCase()
  if (!raw) return fallback
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(raw)) return true
  if (['0', 'false', 'no', 'off', 'disabled'].includes(raw)) return false
  return fallback
}

export function shouldAutoLinkEmail(): boolean {
  return parseDingTalkBooleanEnv('DINGTALK_AUTH_AUTO_LINK_EMAIL', false)
}

export function shouldAutoProvision(): boolean {
  return parseDingTalkBooleanEnv('DINGTALK_AUTH_AUTO_PROVISION', false)
}

/** Off, the default: an account without a record of the permission to sign in with DingTalk signs in. */
export function shouldRequireGrant(): boolean {
  return parseDingTalkBooleanEnv('DINGTALK_AUTH_REQUIRE_GRANT', false)
}
