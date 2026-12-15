import { loginSession, verifySession } from '../api/auth.js'
import { systemCredentialStore } from '../core/credentials.js'
import { ProfileStore } from '../core/profile.js'
import { readTokenStdin, SessionStore } from '../core/session.js'
import { CliError, Transport } from '../core/transport.js'
import type { CommandContext, CommandResult } from '../program.js'
import { promptInput } from './config.js'

export async function openProfile({ deps, opts }: CommandContext) {
  const profiles = new ProfileStore(deps.configDir)
  const profile = await profiles.resolve(opts.profile)
  const sessions = new SessionStore(profiles, deps.credentials ?? systemCredentialStore)
  return { profile, sessions }
}

export async function currentIdentity(ctx: CommandContext) {
  const { profile, sessions } = await openProfile(ctx)
  const { deps, opts } = ctx
  const saved = opts.tokenStdin ? undefined : await sessions.load(profile)
  const token = saved ? saved.token : await readTokenStdin(deps.stdin ?? process.stdin)
  const transport = new Transport(profile.baseUrl, opts.timeout, deps.fetch)
  const identity = await verifySession(transport, token, saved?.userId)
  if (saved && saved.currentOrgId !== identity.currentOrgId) {
    throw new CliError('ORG_MISMATCH', 'organization', '会话绑定的组织已变化，请重新登录。')
  }
  return { ...identity, expectedOrgId: profile.expectedOrgId, token, transport }
}

export async function authorizedRead(ctx: CommandContext) {
  const identity = await currentIdentity(ctx)
  if (identity.currentOrgId === null) {
    const message = identity.orgs.length ? '请使用 metasheet org use <orgId> 选择组织。' : '请核实组织成员关系。'
    throw new CliError('ORG_REQUIRED', 'organization', message)
  }
  if (identity.expectedOrgId === null) {
    throw new CliError('ORG_REQUIRED', 'organization', '请使用 metasheet org use <orgId> 绑定预期组织。')
  }
  if (identity.expectedOrgId !== identity.currentOrgId) {
    throw new CliError('ORG_MISMATCH', 'organization', '当前会话与环境预期组织不符。')
  }
  return identity
}

type Identity = {
  userId: string
  currentOrgId: string | null
  orgs: string[]
  expectedOrgId: string | null
}

export function orgHint({ currentOrgId, orgs, expectedOrgId }: Identity, quiet: boolean): string {
  if (quiet || (currentOrgId && (!expectedOrgId || expectedOrgId === currentOrgId))) return ''
  if (!orgs.length) return '\n请核实组织成员关系。'
  return '\n请使用 metasheet org use <orgId> 选择组织。'
}

function identityResult(identity: Identity, quiet: boolean): CommandResult {
  const { userId, currentOrgId, expectedOrgId } = identity
  const needsOrgSelection = currentOrgId === null || (expectedOrgId !== null && expectedOrgId !== currentOrgId)
  return {
    data: { userId, currentOrgId, needsOrgSelection },
    text: `用户 ${userId}\n当前组织 ${currentOrgId ?? '未选择'}${orgHint(identity, quiet)}`,
  }
}

export async function login(ctx: CommandContext): Promise<CommandResult> {
  if (!ctx.opts.interactive) {
    throw new CliError('INTERACTION_REQUIRED', 'login', '请在交互式终端中登录。')
  }
  const { profile, sessions } = await openProfile(ctx)
  await sessions.checkAvailable(profile)
  const identifier = (await promptInput(ctx, '账号')).trim()
  if (!identifier || identifier.length > 255) {
    throw new CliError('INVALID_ARGUMENT', 'login', '账号长度应为 1 至 255 个字符。')
  }
  const password = await promptInput(ctx, '密码', true)
  if (!password) throw new CliError('INVALID_ARGUMENT', 'login', '请输入密码。')

  const transport = new Transport(profile.baseUrl, ctx.opts.timeout, ctx.deps.fetch)
  const { token, identity } = await loginSession(transport, identifier, password)
  const { userId, currentOrgId } = identity
  const expectedOrgId = profile.expectedOrgId ?? currentOrgId
  await sessions.save(profile, { token, userId, currentOrgId }, expectedOrgId)
  return identityResult({ ...identity, expectedOrgId }, ctx.opts.quiet)
}

export async function whoami(ctx: CommandContext): Promise<CommandResult> {
  return identityResult(await currentIdentity(ctx), ctx.opts.quiet)
}

export async function logout(ctx: CommandContext): Promise<CommandResult> {
  const { profile, sessions } = await openProfile(ctx)
  await sessions.logout(profile)
  return {
    data: { localCleared: true, remoteRevoked: false },
    text: '已清除当前环境的本地凭据。服务端会话未撤销。',
  }
}
