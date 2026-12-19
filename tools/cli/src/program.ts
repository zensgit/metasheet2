import { Command, CommanderError } from 'commander'
import { StockCommandError } from './api/stock.js'
import { authorizedRead, login, logout, openProfile, whoami } from './commands/auth.js'
import { registerStockCommands } from './commands/stock/register.js'
import { TableCommandError } from './api/table.js'
import { registerTableCommands } from './commands/table/register.js'
import { addProfile, listProfiles, useProfile } from './commands/config.js'
import { doctor, formatChecks } from './commands/doctor.js'
import { listOrgs, useOrg } from './commands/org.js'
import type { CredentialStore } from './core/credentials.js'
import { ExitCode } from './core/errors.js'
import { writeJson, writeLine, type CliWriter } from './core/output.js'
import { CliError } from './core/transport.js'
import { readPackageVersion } from './core/version.js'

export interface CliDeps {
  stdout: CliWriter
  stderr: CliWriter
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean }
  isTTY?: boolean
  configDir?: string
  credentials?: CredentialStore
  fetch?: typeof globalThis.fetch
  prompt?: (message: string, secret?: boolean) => Promise<string>
}

export interface GlobalOptions {
  json: boolean
  quiet: boolean
  interactive: boolean
  timeout: number
  tokenStdin: boolean
  profile?: string
}

export interface CommandContext {
  deps: CliDeps
  opts: GlobalOptions
}

export interface CommandResult {
  data: unknown
  text: string
}

export interface RunOptions {
  from?: 'node' | 'user'
}

function userArguments(argv: readonly string[], from: 'node' | 'user'): string[] {
  return from === 'node' ? argv.slice(2) : [...argv]
}

function singleValue(value: string, previous?: string | number): string {
  if (previous !== undefined || !value.trim() || value.startsWith('-')) {
    throw new CliError('INVALID_ARGUMENT', 'arguments', '请为每个选项指定一个有效值。')
  }
  return value
}

function parseTimeout(value: string, previous?: number): number {
  const timeout = Number(singleValue(value, previous))
  if (!/^\d+$/.test(value) || timeout < 1000 || timeout > 120000) {
    throw new CliError('INVALID_ARGUMENT', 'arguments', '--timeout 要求 1000 至 120000 的整数。')
  }
  return timeout
}

function optionTakesValue(flags: string): boolean {
  return /<[^>]+>/.test(flags)
}

function rejectOptionValueFlags(command: Command, args: readonly string[]): void {
  const names = new Set<string>()
  const visit = (current: Command) => {
    for (const option of current.options) {
      if (!optionTakesValue(option.flags)) continue
      if (option.long) names.add(option.long)
      if (option.short) names.add(option.short)
    }
    current.commands.forEach(visit)
  }
  visit(command)
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ''
    const eq = token.indexOf('=')
    const name = eq === -1 ? token : token.slice(0, eq)
    if (!names.has(name)) continue
    const value = eq === -1 ? args[index + 1] : token.slice(eq + 1)
    if (value === undefined || value.startsWith('-')) {
      throw new CliError('INVALID_ARGUMENT', 'arguments', '选项的值不能是另一个选项。')
    }
  }
}

function isKnownOption(command: Command, arg: string): boolean {
  const options = command.createHelp().visibleOptions(command)
  return options.some(option => arg === option.short || arg === option.long ||
    (option.required && arg.startsWith(`${option.long}=`))) ||
    command.commands.some(child => isKnownOption(child, arg))
}

function reportError(deps: CliDeps, command: string, json: boolean, error: CliError): number {
  const { code, stage, message, retryAfter, checks, exitCode } = error
  if (json) {
    writeJson(deps.stdout, {
      schemaVersion: 1,
      ok: false,
      command,
      error: { code, stage, message, retryable: exitCode === ExitCode.unavailable, retryAfter, checks },
    })
  } else {
    if (checks) writeLine(deps.stderr, formatChecks(checks))
    writeLine(deps.stderr, retryAfter === undefined ? message : `${message}请在 ${retryAfter} 秒后重试。`)
  }
  return exitCode
}

export async function run(argv: readonly string[], deps: CliDeps, options: RunOptions = {}): Promise<number> {
  const args = userArguments(argv, options.from ?? 'user')
  const json = args.includes('--json')
  let command = 'metasheet'
  let version = ''
  try {
    version = readPackageVersion()
  } catch {
    return reportError(deps, command, json, new CliError('INVALID_RESPONSE', 'version', '无法读取命令版本。'))
  }

  let helpOutput = ''
  const program = new Command()
  program
    .name('metasheet')
    .description('MetaSheet 命令行。帮助和版本可以离线使用。')
    .version(version, '-V, --version', '显示版本')
    .helpOption('-h, --help', '显示帮助')
    .configureHelp({ showGlobalOptions: true })
    .configureOutput({
      writeOut: (text) => { helpOutput += text },
      // Commander diagnostics may echo command-line secrets. Render our own errors below.
      writeErr: () => {},
      getOutHelpWidth: () => 80,
      getErrHelpWidth: () => 80,
    })
    .allowExcessArguments(false)
    .allowUnknownOption(false)
    .exitOverride()
    .showHelpAfterError(false)
    .option('--json', '输出一个 JSON 对象，关闭交互', false)
    .option('--profile <name>', '本次使用的环境，优先于默认环境', singleValue)
    .option('--quiet', '仅显示结果和错误', false)
    .option('--no-interactive', '禁止交互输入')
    .option('--timeout <ms>', '网络总超时，1000 至 120000 毫秒，默认 15000', parseTimeout)
    .option('--token-stdin', '从管道读取单次会话。须显式指定 --profile；备料命令还要求该环境已绑定预期组织。令牌不写入凭据库。', false)
    .addHelpText('after', '\n示例\n  metasheet config add demo --org demo-org\n  metasheet auth login --profile demo\n  metasheet doctor --profile demo --json')

  async function execute(name: string, handler: (ctx: CommandContext) => Promise<CommandResult>) {
    command = name
    const opts = program.opts<GlobalOptions>()
    if (opts.tokenStdin) {
      if (!['auth whoami', 'org list', 'doctor'].includes(name)) {
        throw new CliError('INVALID_ARGUMENT', 'arguments', '此命令不支持 --token-stdin。')
      }
      if (!opts.profile) {
        throw new CliError('PROFILE_REQUIRED', 'arguments', '使用 --token-stdin 时请显式指定 --profile。')
      }
    }
    const tty = deps.isTTY ?? Boolean((deps.stdin ?? process.stdin).isTTY && process.stdout.isTTY && process.stderr.isTTY)
    const result = await handler({
      deps,
      opts: { ...opts, timeout: opts.timeout ?? 15000, interactive: opts.interactive && !json && tty },
    })
    if (json) writeJson(deps.stdout, { schemaVersion: 1, ok: true, command, data: result.data })
    else writeLine(deps.stdout, result.text)
  }

  const config = program.command('config').description('管理环境')
  config.command('add <name>').description('交互输入实例根地址并创建环境')
    .option('--org <orgId>', '预期组织', singleValue)
    .action((name: string, { org }: { org?: string }) => execute('config add', ctx => addProfile(ctx, name, org)))
  config.command('list').description('列出环境和默认项')
    .action(() => execute('config list', listProfiles))
  config.command('use <name>').description('设置默认环境')
    .action((name: string) => execute('config use', ctx => useProfile(ctx, name)))

  const auth = program.command('auth').description('管理当前环境的用户会话')
  auth.command('login').description('交互输入账号和密码并登录')
    .action(() => execute('auth login', login))
  auth.command('whoami').description('查看用户标识和当前组织')
    .action(() => execute('auth whoami', whoami))
  auth.command('logout').description('仅清除当前环境的本地凭据，服务端会话仍然有效')
    .action(() => execute('auth logout', logout))

  const org = program.command('org').description('管理会话组织')
  org.command('list').description('列出当前用户所属的组织')
    .action(() => execute('org list', listOrgs))
  org.command('use <orgId>').description('切换并验证当前组织')
    .action((orgId: string) => execute('org use', ctx => useOrg(ctx, orgId)))
  program.command('doctor').description('检查本地配置、会话、组织和确认台账')
    .action(() => execute('doctor', doctor))

  let stockExit: number | null = null
  let stockSession: ReturnType<typeof authorizedRead> | undefined
  registerStockCommands(program, {
    stdout: deps.stdout,
    stderr: deps.stderr,
    setExitCode: (code) => { stockExit = code },
    request: async (method, path) => {
      const opts = program.opts<GlobalOptions>()
      if (method !== 'GET') throw new StockCommandError('INVALID_ARGUMENT', 'command', false, '当前命令只发送只读请求。')
      try {
        const tty = deps.isTTY ?? Boolean((deps.stdin ?? process.stdin).isTTY && process.stdout.isTTY && process.stderr.isTTY)
        const ctx = {
          deps,
          opts: { ...opts, timeout: opts.timeout ?? 15000, interactive: Boolean(opts.interactive) && !json && tty },
        }
        stockSession ??= (async () => {
          if (opts.tokenStdin) {
            if (!opts.profile) {
              throw new StockCommandError('PROFILE_REQUIRED', 'command', false, '使用 --token-stdin 时请显式指定 --profile。')
            }
            const { profile } = await openProfile(ctx)
            if (profile.expectedOrgId === null) {
              throw new StockCommandError('ORG_REQUIRED', 'command', false, '请使用 metasheet org use <orgId> 绑定预期组织。')
            }
          }
          return authorizedRead(ctx)
        })()
        const { transport, token } = await stockSession
        return await transport.get(token, path, 'command')
      } catch (error) {
        if (error instanceof StockCommandError) throw error
        if (error instanceof CliError) {
          throw new StockCommandError(error.code, 'command', error.exitCode === ExitCode.unavailable, error.message)
        }
        throw error
      }
    },
  })
  registerTableCommands(program, {
    stdout: deps.stdout,
    stderr: deps.stderr,
    setExitCode: (code) => { stockExit = code },
    request: async (method, path) => {
      const opts = program.opts<GlobalOptions>()
      if (method !== 'GET') throw new TableCommandError('INVALID_ARGUMENT', 'command', false, '当前命令只发送只读请求。')
      try {
        const tty = deps.isTTY ?? Boolean((deps.stdin ?? process.stdin).isTTY && process.stdout.isTTY && process.stderr.isTTY)
        const ctx = {
          deps,
          opts: { ...opts, timeout: opts.timeout ?? 15000, interactive: Boolean(opts.interactive) && !json && tty },
        }
        stockSession ??= (async () => {
          if (opts.tokenStdin) {
            if (!opts.profile) {
              throw new TableCommandError('PROFILE_REQUIRED', 'command', false, '使用 --token-stdin 时请显式指定 --profile。')
            }
            const { profile } = await openProfile(ctx)
            if (profile.expectedOrgId === null) {
              throw new TableCommandError('ORG_REQUIRED', 'command', false, '请使用 metasheet org use <orgId> 绑定预期组织。')
            }
          }
          return authorizedRead(ctx)
        })()
        const { transport, token } = await stockSession
        return await transport.get(token, path, 'command')
      } catch (error) {
        if (error instanceof TableCommandError) throw error
        if (error instanceof CliError) {
          throw new TableCommandError(error.code, 'command', error.exitCode === ExitCode.unavailable, error.message, error.exitCode)
        }
        throw error
      }
    },
  })

  try {
    rejectOptionValueFlags(program, args)
    // Commander may exit on help or version before checking unknown options.
    if (args.some(arg => arg.startsWith('-') && arg !== '--' && !isKnownOption(program, arg))) {
      throw new CliError('INVALID_ARGUMENT', 'arguments', '选项无效，请使用 --help 查看帮助。')
    }
    await program.parseAsync(args.length ? args : ['--help'], { from: 'user' })
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) {
        command = error.code === 'commander.version' ? 'version' : 'help'
        const data = command === 'version' ? { version } : { text: helpOutput }
        if (json) writeJson(deps.stdout, { schemaVersion: 1, ok: true, command, data })
        else deps.stdout.write(helpOutput)
        return ExitCode.ok
      }
      return reportError(deps, command, json, new CliError('INVALID_ARGUMENT', 'arguments', '命令或参数无效，请使用 --help 查看帮助。'))
    }
    const failure = error instanceof CliError ? error : new CliError('INVALID_RESPONSE', 'command', '命令没有完成。')
    return reportError(deps, command, json, failure)
  }
  return stockExit ?? ExitCode.ok
}
