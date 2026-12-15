import { ProfileStore } from '../core/profile.js'
import { CliError } from '../core/transport.js'
import type { CommandContext, CommandResult } from '../program.js'

export async function promptInput(ctx: CommandContext, message: string, secret = false): Promise<string> {
  if (!ctx.opts.interactive) {
    throw new CliError('INTERACTION_REQUIRED', 'input', '此命令需要在交互式终端中输入。')
  }
  if (ctx.deps.prompt) return ctx.deps.prompt(message, secret)
  const { createPromptModule } = await import('inquirer')
  const prompt = createPromptModule({ output: process.stderr })
  const { value } = await prompt<{ value: string }>({
    type: secret ? 'password' : 'input',
    name: 'value',
    message,
  })
  return value
}

export async function addProfile(ctx: CommandContext, name: string, orgId?: string): Promise<CommandResult> {
  const baseUrl = await promptInput(ctx, '实例根地址（HTTPS）')
  await new ProfileStore(ctx.deps.configDir).add(name, baseUrl.trim(), orgId)
  return { data: { name, expectedOrgId: orgId ?? null }, text: `已添加环境 ${name}。` }
}

export async function listProfiles(ctx: CommandContext): Promise<CommandResult> {
  const { activeProfile, profiles } = await new ProfileStore(ctx.deps.configDir).read()
  const names = Object.keys(profiles)
  const text = names.map((name) => `${activeProfile === name ? '*' : ' '} ${name}`).join('\n')
  return { data: { activeProfile, profiles: names }, text: text || '暂无环境。' }
}

export async function useProfile(ctx: CommandContext, name: string): Promise<CommandResult> {
  await new ProfileStore(ctx.deps.configDir).use(name)
  return { data: { activeProfile: name }, text: `已切换默认环境至 ${name}。` }
}
