import { switchSessionOrg } from '../api/auth.js'
import { isOrgId } from '../core/profile.js'
import { CliError, Transport } from '../core/transport.js'
import type { CommandContext, CommandResult } from '../program.js'
import { currentIdentity, openProfile, orgHint } from './auth.js'

export async function listOrgs(ctx: CommandContext): Promise<CommandResult> {
  const identity = await currentIdentity(ctx)
  const { orgs, currentOrgId } = identity
  const list = orgs.map((orgId) => `${orgId === currentOrgId ? '*' : ' '} ${orgId}`).join('\n')
  return {
    data: { orgs, currentOrgId },
    text: (list || '暂无可用组织。') + orgHint(identity, ctx.opts.quiet),
  }
}

export async function useOrg(ctx: CommandContext, orgId: string): Promise<CommandResult> {
  if (!isOrgId(orgId)) throw new CliError('INVALID_ARGUMENT', 'organization', '请选择有效的组织。')
  const { profile, sessions } = await openProfile(ctx)
  const { token, userId } = await sessions.load(profile, { forWrite: true })
  const transport = new Transport(profile.baseUrl, ctx.opts.timeout, ctx.deps.fetch)
  const session = await switchSessionOrg(transport, token, userId, orgId)
  await sessions.save(profile, session, orgId)
  return { data: { currentOrgId: orgId }, text: `已切换组织至 ${orgId}。` }
}
