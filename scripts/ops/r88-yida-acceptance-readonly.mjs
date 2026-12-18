// Post-install acceptance for the R88 v15 → YiDa upgrade. Run the packaged
// copy from a verified release. The repository template cannot approve any build.
// node r88-yida-acceptance-readonly.mjs <package-dir> <installation-root> [health-port] [--upgrade <approved-file>]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Filled once by buildYidaAcceptance, independently of the operator's arguments.
const release = null
const here = dirname(fileURLToPath(import.meta.url))
const [bundleArg, rootArg, ...args] = process.argv.slice(2)
const port = /^\d+$/.test(args[0] ?? '') ? Number(args.shift()) : 8900
const probe = 'r88-yida-acceptance-db.cjs'
const checks = {}
const verdicts = []
const receipt = { tool: 'r88-yida-acceptance-readonly', at: new Date().toISOString(), checks, verdicts }
const verdict = (id, ok, text) => verdicts.push({ id, level: ok ? 'PASS' : 'FAIL', text })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const count = n => Number.isSafeInteger(n) && n >= 0
const read = file => {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== resolve(file)) throw new Error()
  return readFileSync(file)
}
const json = file => JSON.parse(read(file).toString('utf8'))
const options = { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
let failedStep = '1a'

function verifyKit() {
  // Check every script we will load BEFORE importing anything from the kit.
  if (!release || !bundleArg || !rootArg || port < 1 || port > 65535 || realpathSync.native(bundleArg) !== here) throw new Error()
  for (const [name, expected] of Object.entries(release.hashes)) {
    if (sha(read(join(here, name))) !== expected) throw new Error()
  }
  const manifest = json(join(here, 'manifest.json'))
  if (manifest.version !== 1 || manifest.frozenCommit !== release.frozen) throw new Error()
  return manifest.files
}

function verifyBackup(root, backup, digest, paths) {
  if (backup !== join(root, 'output', 'r88-test-backup', digest)) throw new Error()
  const file = join(backup, 'backup.json')
  const data = json(file)
  const touched = paths.filter(name => !name.startsWith('apps/web/dist/assets/'))
  if (data.version !== 1 || data.id !== digest || !touched.length || Array.isArray(data.files)
      || Object.keys(data.files).length !== touched.length) throw new Error()
  for (const name of touched) {
    if (!Object.hasOwn(data.files, name)) throw new Error()
    const hash = data.files[name]
    if (hash !== null && sha(read(join(backup, name))) !== hash) throw new Error()
  }
  return { writtenAt: lstatSync(file).mtime.toISOString(), files: touched.length }
}

function backend(installer, root) {
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 jlist'], options)
    : spawnSync('pm2', ['jlist'], options)
  if (result.status !== 0) throw new Error()
  const instance = installer.readPm2Instance(root, () => result.stdout)
  const [app] = JSON.parse(result.stdout).filter(row => row.name === 'metasheet-backend')
  if (!instance.online || !Number.isSafeInteger(instance.pid) || instance.pid <= 0
      || !count(instance.id) || !count(instance.restarts) || app.pm2_env?.status !== 'online') throw new Error()
  return { instance, app, raw: result.stdout }
}

async function health(path) {
  const response = await fetch('http://127.0.0.1:' + port + path, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  const data = await response.json()
  return response.status === 200 && data.status === 'ok' && data.ok === true && data.success === true
}

// The DB child uses the running backend environment. Only let fixed names,
// numbers and booleans from its one read-only snapshot into the receipt.
function inventory(root, env, writtenAt) {
  const result = spawnSync(process.execPath, [join(here, probe), writtenAt], {
    ...options, cwd: root, env, timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const prefix = '@@r88-yida-acceptance-db@@'
  const lines = result.stdout.split(/\r?\n/).filter(line => line.startsWith(prefix))
  if (result.status !== 0 || result.error || result.signal || lines.length !== 1) throw new Error()
  const db = JSON.parse(lines[0].slice(prefix.length))
  if (db.ok !== true || db.readOnlyTransaction !== true || !count(db.ledgerCount)) throw new Error()
  return db
}

function checkInventory(db, total) {
  const all = (map, size) => map && Object.keys(map).length === size && Object.values(map).every(flag => flag === true)
  const missing = release.migrations.filter(name => db.upgradeApplied?.[name] !== true)
  checks.database = { readOnlyTransaction: true, ledgerCount: db.ledgerCount, missing }
  verdict('3b', db.ledgerCount === total && all(db.newSevenApplied, 7) && !missing.length,
    '账本总数、v15 原七项与升级迁移。缺少升级登记 ' + missing.length + ' 项')
  verdict('3c', all(db.newTables, 8) && db.metaBasesCreatedBy === true && db.upgradeColumns === true && db.retryGuards === true,
    '原五张表、三张宜搭新表、必要列和重试记录保护触发器')
  const y = db.yida
  const slots = y.approvedTargets.map(item => item.slot)
  const extras = y.extraSlotRegistrations
  const valid = (list, min) => Array.isArray(list) && list.every((n, i) => count(n) && n >= min && n <= 16 && (!i || n > list[i - 1]))
  if (!valid(slots, 1) || !valid(extras, 2)) throw new Error()
  const connections = y.savedConnections
  const known = connections && typeof connections === 'object' && !Array.isArray(connections)
    && Object.entries(connections).every(([status, n]) => ['active', 'revoked'].includes(status) && count(n))
  if (!known || !count(y.setupDrafts)) throw new Error()
  checks.yida = { slots, extraSlotRegistrations: extras, savedConnections: connections, setupDrafts: y.setupDrafts }
  verdict('5b', true, '目标、登记、连接和草稿已盘点，需对照升级前清单核实原目标')
  verdict('5c', y.registrationRefsMatch === true && (!slots.length || slots[0] === 1)
    && slots.length === extras.length + (slots.length ? 1 : 0) && extras.every((slot, i) => slot === slots[i + 1]),
  '目标与额外登记逐项匹配')
  const touched = y.deliveryRowsTouchedSinceBackup
  if (count(touched)) checks.yida.deliveryRowsTouchedSinceBackup = touched
  verdict('5d', Array.isArray(y.deliveries) && y.backupNotAfterSnapshot === true && touched === 0,
    '从本次备份到数据库快照，投递账本应无新增或更新。远端写入须另行核对')
}

async function run() {
  const files = verifyKit()
  const paths = Object.keys(files)
  const installer = await import('./metasheet-r88-test-package.mjs')
  const pkg = await installer.verifyPackage(here)
  if (pkg.verified !== true || pkg.frozenCommit !== release.frozen || pkg.files !== paths.length
      || pkg.digest !== sha(JSON.stringify(files)).slice(0, 12)) throw new Error()
  checks.packageVerify = { frozenCommit: release.frozen, files: paths.length, manifestSha256: release.hashes['manifest.json'] }
  verdict('1a', true, '升级包组件与冻结清单核对通过 ' + release.frozen)

  failedStep = '1b'
  const root = realpathSync.native(rootArg)
  for (const name of paths) {
    if (sha(read(join(root, name))) !== files[name]) throw new Error()
  }
  verdict('1b', true, '安装目录与清单逐文件一致，共 ' + paths.length + ' 项')
  failedStep = '1c'
  const checked = await installer.applyPackage({ mode: 'check', bundle: here, root, port })
  if (checked.checked !== true || !checked.currentIndex || checked.currentIndex !== checked.packagedIndex) throw new Error()
  verdict('1c', true, '安装器检查与前端入口核对通过')
  failedStep = '1d'
  const backup = verifyBackup(root, checked.backup, pkg.digest, paths)
  checks.installBackup = backup
  verdict('1d', true, '本包备份清单、文件和摘要核对通过')

  failedStep = '2a'
  const { instance, app, raw } = backend(installer, root)
  const { id, pid, restarts, processEnv } = instance
  checks.pm2 = { id, pid, restarts }
  verdict('2a', true, '运行的唯一后端属于本安装目录')
  const started = app.pm2_env.pm_uptime
  verdict('2b', count(started) && started >= Date.parse(backup.writtenAt) && started <= Date.now(), '后端须在本次备份后启动')

  failedStep = '5a'
  const { checkSwitches, switchVerdict } = await import('./r88-v15-acceptance-switches.mjs')
  const show = createRequire(import.meta.url)('./r88-yida-switches.cjs')
  const sw = await checkSwitches(args, async () => {
    let text = ''
    await show.run({ mode: 'show', root, caseInsensitive: true, pm2: () => raw, log: line => { text += line } })
    return { ...JSON.parse(text), pm2Env: app.pm2_env }
  })
  checks.yidaSwitches = sw
  verdicts.push({ id: '5a', ...switchVerdict(sw) })

  failedStep = '2d'
  const healthy = await health('/health') && await health('/api/health')
  verdict('2d', healthy, '后端两个本地健康端点均应返回正常状态')
  failedStep = '3a'
  if (!processEnv) throw new Error()
  const listed = await installer.migrations({ bundle: here, root, port })
  if (listed.listed !== true || !count(listed.migrations) || listed.migrations !== 512 + release.migrations.length
      || !Array.isArray(listed.pending) || !listed.pending.every(name => release.migrations.includes(name))) throw new Error()
  checks.migrationsList = { total: listed.migrations, pending: listed.pending }
  verdict('3a', !listed.pending.length, '迁移总数 ' + listed.migrations + '，待执行 ' + listed.pending.length + ' 项')
  failedStep = '3b'
  const current = backend(installer, root).instance
  if (id !== current.id || pid !== current.pid || restarts !== current.restarts || !current.processEnv) throw new Error()
  const db = inventory(root, current.processEnv, backup.writtenAt)
  checkInventory(db, listed.migrations)

  failedStep = '4a'
  const assets = paths.filter(name => name.startsWith('apps/web/dist/assets/') && name.endsWith('.js'))
  const marker = text => assets.some(name => readFileSync(join(root, name), 'utf8').includes(text))
  const contains = (name, text) => Object.hasOwn(files, name) && readFileSync(join(root, name), 'utf8').includes(text)
  const src = 'packages/core-backend/dist/src/'
  verdict('4a', marker('sp-yida-reuse-save') && contains(src + 'routes/integration-yida-owner.js', '/connections/from-initialized'),
    '#7260 旧连接复用界面和后端入口')
  failedStep = '4b'
  verdict('4b', marker('sp-target-send-approved') && contains(src + 'integration/yida-target-settings.js', 'createYidaTargetSettings'),
    '#7261 目标设置和发送已授权项入口')
  failedStep = '4c'
  const { checkBatchAuthorization } = await import('./r88-yida-upgrade-contract.mjs')
  const { batchWeb, batchBackend } = checkBatchAuthorization(marker, contains)
  checks.batchAuthorization = { batchWeb, batchBackend }
  verdict('4c', batchWeb && batchBackend, '#7282 批量核对、确认授权、独立发送及后端逐项校验入口')
}

try {
  await run()
} catch {
  verdict(failedStep, false, '无法安全完成检查，后续未执行项不得视为通过')
}
if (!verdicts.some(row => row.id === '5a')) verdict('5a', false, '前置核验未通过，无法核对宜搭开关')
verdicts.push({ id: 'U5', level: 'PENDING', text: '双账号权限检查须单独人工走查。未向宜搭发送' })
for (const row of verdicts) console.log('[' + row.level + '] ' + row.id + ' ' + row.text)
const out = 'r88-yida-acceptance-' + receipt.at.replace(/[:.]/g, '-') + '.json'
try {
  writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log('回执 ' + out)
  process.exitCode = verdicts.some(row => row.level === 'FAIL') ? 1 : 0
} catch {
  console.error('无法在当前目录新建回执')
  process.exitCode = 1
}
