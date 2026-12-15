import { Command, CommanderError } from 'commander'
import { ExitCode } from './core/errors.js'
import { writeLine, type CliWriter } from './core/output.js'
import { readPackageVersion } from './core/version.js'

export interface CliDeps {
  stdout: CliWriter
  stderr: CliWriter
}

export interface RunOptions {
  from?: 'node' | 'user'
}

function userArguments(argv: readonly string[], from: 'node' | 'user'): string[] {
  return from === 'node' ? argv.slice(2) : [...argv]
}

function exitCodeForCommander(error: CommanderError): number {
  if (error.exitCode === 0 || error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
    return ExitCode.ok
  }
  return ExitCode.usage
}

export async function run(argv: readonly string[], deps: CliDeps, options: RunOptions = {}): Promise<number> {
  const from = options.from ?? 'user'
  let version = ''
  try {
    version = readPackageVersion()
  } catch {
    writeLine(deps.stderr, '无法读取命令版本。')
    return ExitCode.internal
  }

  const program = new Command()
  program
    .name('metasheet')
    .description('MetaSheet 命令行。帮助和版本可以离线使用。')
    .version(version, '-V, --version', '显示版本')
    .configureOutput({
      writeOut: (text) => deps.stdout.write(text),
      writeErr: (text) => deps.stderr.write(text),
      getOutHelpWidth: () => 80,
      getErrHelpWidth: () => 80,
    })
    .allowExcessArguments(false)
    .allowUnknownOption(false)
    .exitOverride()
    .showHelpAfterError(false)
  program.addHelpText('after', '\n示例\n  metasheet --help\n  metasheet --version\n')

  const args = userArguments(argv, from)
  if (args.length === 0) {
    program.outputHelp()
    return ExitCode.ok
  }

  try {
    await program.parseAsync(args, { from: 'user' })
  } catch (error) {
    if (error instanceof CommanderError) return exitCodeForCommander(error)
    writeLine(deps.stderr, '命令没有完成。')
    return ExitCode.internal
  }
  return ExitCode.ok
}
