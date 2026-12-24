import fs from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backend, check, hash, pathKey, Refusal, samePath, transition } from './yida-profile.mjs'

const self = fileURLToPath(import.meta.url)
const worker = fileURLToPath(new URL('./replace-env.ps1', import.meta.url))
const policy = fileURLToPath(new URL('./yida-profile.mjs', import.meta.url))
const helper = 'scripts/ops/metasheet-r88-test-package.mjs'
export const releaseFiles = Object.freeze([
  'BUILD_PROVENANCE.json',
  'PACKAGE-METADATA.json',
  backend,
  'packages/core-backend/dist/src/integration/yida-connection-test-runtime.js',
  'packages/core-backend/dist/src/integration/yida-owner-runtime.js',
  'packages/core-backend/dist/src/integration/yida-initialization-runtime.js',
  'packages/core-backend/dist/src/routes/integration-yida-owner.js',
  'apps/web/dist/index.html',
  'plugins/plugin-integration-core/index.cjs',
  'scripts/ops/attendance-onprem-start-pm2.ps1',
  'scripts/ops/multitable-onprem-yida.mjs',
  'scripts/ops/multitable-onprem-apply-package.ps1',
  helper,
  'scripts/ops/web-dist-retain-assets.mjs',
])

function exactPath(file, directory = false) {
  check(typeof file === 'string' && path.isAbsolute(file) &&
    (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(file)), 'LOCAL_PATH_REQUIRED')
  const full = path.resolve(file)
  const stat = fs.lstatSync(full)
  const real = fs.realpathSync.native(full)
  check((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    pathKey(full) === pathKey(real), 'LINK_OR_TYPE')
  return real
}
const read = file => fs.readFileSync(exactPath(file))
const json = file => JSON.parse(read(file).toString('utf8').replace(/^\uFEFF/, ''))

// The reference must be a separately verified, pristine inner archive.
// Never load executable code from the installation being checked.
export function releaseIdentity(release, root, commit) {
  check(/^[a-f0-9]{40}$/.test(commit), 'FULL_COMMIT_REQUIRED')
  const source = exactPath(release, true)
  const live = exactPath(root, true)
  for (const [a, b] of [[source, live], [live, source]]) {
    const rel = path.relative(a, b)
    check(path.isAbsolute(rel) || rel.startsWith('..' + path.sep), 'SEPARATE_REFERENCE_REQUIRED')
  }
  const hashes = releaseFiles.map(name => {
    const reference = hash(read(path.join(source, name)))
    check(hash(read(path.join(live, name))) === reference, 'R90_FILE_CHANGED')
    return reference
  })
  const meta = json(path.join(source, 'PACKAGE-METADATA.json'))
  check(json(path.join(source, 'BUILD_PROVENANCE.json')).gitCommit === commit &&
    typeof meta.tag === 'string' && /^r90(?:-|$)/i.test(meta.tag) &&
    meta.windowsYidaPolicy === 'force-off' && meta.windowsYidaPush === false, 'R90_POLICY')
  return hash(JSON.stringify([hashes, ...[self, policy, worker].map(file => hash(read(file)))]))
}

export function supportedNode(version) {
  return /^20\.\d+\.\d+$/.test(version) || version === '24.14.0'
}

// Windows may append variables such as LOGONSERVER even when a custom env
// was supplied. Remove these inside the child before PM2 merges its CLI env.
export function childCommand(cli, args, custom) {
  if (!custom) return { argv: [cli, ...args] }
  const bootstrap = [
    "const allow = new Set(JSON.parse(require('node:fs').readFileSync(0, 'utf8')))",
    "for (const name of Object.keys(process.env)) if (!allow.has(name.toUpperCase())) delete process.env[name]",
    "require(process.argv[1])",
  ].join(';')
  return {
    argv: ['-e', bootstrap, cli, ...args],
    input: JSON.stringify(Object.keys(custom).map(k => k.toUpperCase())),
  }
}

export function replaceConfig(file, original, next) {
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', worker, '-Target', exactPath(file)]
  const result = spawnSync(executable, args, {
    windowsHide: true,
    timeout: 30000,
    input: Buffer.concat([Buffer.from(hash(original) + hash(next), 'ascii'), next]),
  })
  check(!result.error && result.status === 0 && read(file).equals(next), 'ATOMIC_REPLACE_FAILED')
}

function platform(ctx) {
  check(!process.env.PM2_HOME || samePath(process.env.PM2_HOME, ctx.home), 'SHELL_PM2_HOME')
  function daemon() {
    const pid = Number(read(path.join(ctx.home, 'pm2.pid')).toString('utf8').trim())
    check(Number.isSafeInteger(pid) && pid > 0, 'PM2_DAEMON')
    process.kill(pid, 0)
    return pid
  }
  const initialDaemon = daemon()
  const cliHash = () => hash(read(ctx.cli))
  const initialCli = cliHash()
  function pm2(...args) {
    const custom = typeof args.at(-1) === 'object' ? args.pop().env : undefined
    check(daemon() === initialDaemon && cliHash() === initialCli, 'PM2_DAEMON_CHANGED')
    const ordinary = ['jlist', 'save'].includes(args[0]) && args.length === 1 && !custom
    const restart = args[0] === 'restart' && args.length === 3 && /^\d+$/.test(args[1]) && args[2] === '--update-env' && custom
    check(ordinary || restart, 'PM2_COMMAND')
    const env = custom ?? { ...process.env, PM2_HOME: ctx.home }
    check(samePath(env.PM2_HOME, ctx.home) &&
      !Object.keys(env).some(k => /^PM2_(?:RPC|PUB|INTERACTOR|DAEMON_RPC|DAEMON_PUB).*(?:SOCK|PORT)/i.test(k)), 'PM2_ENV')
    const child = childCommand(ctx.cli, args, custom)
    const result = spawnSync(process.execPath, child.argv, {
      input: child.input, encoding: 'utf8', windowsHide: true, env,
      timeout: restart ? 180000 : 60000, maxBuffer: 16 * 1024 * 1024,
    })
    check(!result.error && result.status === 0 && daemon() === initialDaemon, 'PM2_COMMAND_FAILED')
    return result.stdout
  }

  function verifyPort(port, pid) {
    process.kill(pid, 0)
    const command = path.join(process.env.SystemRoot, 'System32', 'netstat.exe')
    const result = spawnSync(command, ['-ano', '-p', 'tcp'], {
      encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    })
    check(!result.error && result.status === 0, 'PORT_INSPECTION')
    const listeners = result.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .filter(row => row[0] === 'TCP' && row[1]?.endsWith(':' + port) && row[3] === 'LISTENING')
    check(listeners.length && listeners.every(row => row.length === 5 && Number(row[4]) === pid), 'PORT_OWNER')
  }
  const backup = path.join(ctx.home, 'dump.pm2.bak')
  return {
    pm2, daemon, cliHash, verifyPort, read,
    backup: () => fs.existsSync(backup) ? read(backup) : null,
    replace: (original, next) => replaceConfig(ctx.file, original, next),
    verifyRelease: () => check(releaseIdentity(ctx.release, ctx.root, ctx.commit) === ctx.identity, 'RELEASE_CHANGED'),
  }
}

async function main(args) {
  check(args.length === 8 || args.length === 10, 'USAGE_MODE_RELEASE_COMMIT_ROOT_ENV_HOME_CLI_PORT_OPTIONAL_TICKET_APPROVAL')
  const [action, release, commit, root, file, home, cli, port, ticket, phrase] = args
  check(['status', 'setup', 'manual-send', 'off'].includes(action) && (action !== 'status' || args.length === 8), 'MODE')
  check(process.platform === 'win32' && supportedNode(process.versions.node), 'WINDOWS_NODE20_OR_24_14_0_REQUIRED')
  check(/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535, 'PORT')
  const ctx = {
    release: exactPath(release, true), root: exactPath(root, true), file: exactPath(file),
    home: exactPath(home, true), cli: exactPath(cli), port: Number(port), commit,
    node: process.execPath, version: process.versions.node, identity: releaseIdentity(release, root, commit),
    operator: hash(JSON.stringify([userInfo().username, userInfo().homedir])),
  }
  check(path.basename(ctx.cli) === 'pm2' && path.basename(path.dirname(ctx.cli)) === 'bin' &&
    json(path.resolve(path.dirname(ctx.cli), '../package.json')).name === 'pm2', 'PM2_CLI')
  const ops = await import(pathToFileURL(path.join(ctx.release, helper)).href)
  const io = platform(ctx)
  const lock = await ops.acquireLock(ctx.root)
  try {
    return await transition({ action, ticket, phrase }, ctx, ops, io)
  } finally {
    await new Promise(resolve => lock.close(resolve))
  }
}

if (process.argv[1] && pathKey(process.argv[1]) === pathKey(self)) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))))
  } catch (error) {
    // Suppress CLI output, file paths, configuration and database details.
    console.error('R90 STOP | ' + (error instanceof Refusal ? error.message : 'UNREADABLE_OR_INVALID_INPUT'))
    process.exitCode = 1
  }
}
