// R88 v15 · post-install acceptance (READ-ONLY).
//
//   node r88-v15-acceptance-readonly.mjs <package-dir> <installation-root> [health-port] [--upgrade <approved-file>]
//
// <package-dir> is the unpacked onprem-r88-test-20261211-v15 ZIP (the folder with
// metasheet-r88-test-package.mjs). Nothing here writes to the installation, PM2, app.env or the
// database: it reads files, `pm2 jlist`, GET /health, the installer's own read-only `check` and
// `migrations` listing, the YiDa switch tool's read-only `show`, Windows scheduled-task state, and runs
// a database probe inside BEGIN READ ONLY ... ROLLBACK. The only file it writes is its receipt
// (r88-v15-acceptance-<time>.json) in the CURRENT directory.
// Values-free: no connection string, credential, host or business value is printed or saved.
import { checkSwitches, consistentPm2Switches, switchVerdict } from './r88-v15-acceptance-switches.mjs'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const [bundleArg, rootArg, ...options] = process.argv.slice(2)
const port = /^\d+$/u.test(options[0] ?? '') ? Number(options.shift()) : 8900
if (!bundleArg || !rootArg || port < 1 || port > 65535) {
  console.error('usage: node r88-v15-acceptance-readonly.mjs <package-dir> <installation-root> [health-port] [--upgrade <approved-file>]')
  process.exit(2)
}
const bundle = path.resolve(bundleArg)
const root = fs.realpathSync.native(path.resolve(rootArg))
const windows = process.platform === 'win32'
const EXPECTED_FROZEN = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
const BACKEND = 'metasheet-backend'

const installer = await import(pathToFileURL(path.join(bundle, 'metasheet-r88-test-package.mjs')).href)

const receipt = { tool: 'r88-v15-acceptance-readonly', at: new Date().toISOString(), checks: {} }
const verdicts = []
const verdict = (id, level, text) => verdicts.push({ id, level, text })
async function step(name, fn) {
  try {
    receipt.checks[name] = await fn()
  } catch {
    // External tools can include sensitive values in their error messages.
    receipt.checks[name] = { error: 'CHECK_FAILED' }
  }
  return receipt.checks[name]
}
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function pm2Json() {
  const options = { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
  const result = windows ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 jlist'], options) : spawnSync('pm2', ['jlist'], options)
  if (result.status !== 0) throw new Error('pm2 jlist failed')
  return JSON.parse(result.stdout)
}

function get(pathname) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 10000 }, res => {
      res.resume()
      resolve({ code: res.statusCode })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve({ code: null }))
  })
}

// 1. Package and installed files
const pkg = await step('packageVerify', () => installer.verifyPackage(bundle))
if (!pkg.verified || pkg.frozenCommit !== EXPECTED_FROZEN) throw new Error('1a: R88 v15 package verification failed')
verdict('1a', 'PASS', '包自校验通过，冻结提交 b4e785510')
const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'))
const files = await step('installedFilesVsManifest', () => {
  const differ = []
  const missing = []
  let same = 0
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const live = path.join(root, rel)
    if (!fs.existsSync(live)) { missing.push(rel); continue }
    if (sha(live) === hash) same++
    else differ.push(rel)
  }
  return { manifestFiles: Object.keys(manifest.files).length, same, differ: differ.length, missing: missing.length,
    differSample: differ.slice(0, 30), missingSample: missing.slice(0, 30) }
})
if (files.manifestFiles > 0 && files.same === files.manifestFiles) verdict('1b', 'PASS', `安装目录 ${files.same}/${files.manifestFiles} 个文件与 v15 清单逐字一致`)
else verdict('1b', 'FAIL', `安装目录与 v15 清单不一致：不同 ${files.differ}、缺失 ${files.missing}（样例见回执 installedFilesVsManifest）`)

const check = await step('installerCheck', () => installer.applyPackage({ mode: 'check', bundle, root, port }))
if (check.checked) {
  if (check.currentIndex === check.packagedIndex) verdict('1c', 'PASS', '前端入口 index.html 与包内一致')
  else verdict('1c', 'FAIL', '前端入口 index.html 与包内不一致')
} else verdict('1c', 'FAIL', '安装器检查失败')
let installedAt = null
await step('installBackup', () => {
  const backupJson = check.backup ? path.join(check.backup, 'backup.json') : null
  if (!backupJson || !fs.existsSync(backupJson)) return { present: false }
  installedAt = fs.statSync(backupJson).mtime.toISOString()
  return { present: true, writtenAt: installedAt }
})
if (receipt.checks.installBackup?.present) verdict('1d', 'PASS', `装包备份在（写于 ${installedAt}），别删`)
else verdict('1d', 'FAIL', '找不到本包的装包备份 backup.json')

// 2. PM2 and health
const pm2 = await step('pm2', () => {
  const apps = pm2Json()
  const list = apps.filter(app => app.name === BACKEND).map(app => ({
    name: app.name, pmId: app.pm_id, pid: app.pid,
    status: app.pm2_env && Object.hasOwn(app.pm2_env, 'status') ? app.pm2_env.status : app.status,
    restarts: app.pm2_env?.restart_time, unstableRestarts: app.pm2_env?.unstable_restarts,
    startedAt: app.pm2_env?.pm_uptime ? new Date(app.pm2_env.pm_uptime).toISOString() : null,
  }))
  const instance = installer.readPm2Instance(root) // throws unless exactly one instance of THIS installation
  return { apps: list, otherOffline: apps.filter(app => app.name !== BACKEND && app.pm2_env?.status !== 'online').length,
    backendInstances: list.length, backendBelongsToRoot: true, backendOnline: instance.online }
})
const backendApp = pm2.apps?.find(app => app.name === BACKEND)
if (pm2.backendInstances === 1 && pm2.backendOnline) {
  verdict('2a', 'PASS', `PM2 ${BACKEND} 唯一、online、属于这套安装（重启计数 ${backendApp.restarts}，不稳定重启 ${backendApp.unstableRestarts ?? '?'}）`)
  if (installedAt && backendApp.startedAt && backendApp.startedAt >= installedAt) verdict('2b', 'PASS', '后端进程启动时间晚于装包，运行的是新文件')
  else if (installedAt) verdict('2b', 'FAIL', '后端进程启动时间早于装包备份时间：可能还在跑旧代码')
} else verdict('2a', 'FAIL', `PM2 ${BACKEND} 异常：${pm2.error || '不唯一或不在线'}`)
if (pm2.otherOffline) verdict('2c', 'INFO', '其它不在线的进程数 ' + pm2.otherOffline)

const health = await step('health', async () => ({ health: await get('/health'), apiHealth: await get('/api/health') }))
if (health.health?.code === 200) verdict('2d', 'PASS', '/health 200')
else verdict('2d', 'FAIL', `/health 不是 200（${health.health?.code ?? 'unavailable'}）`)

// 3. Migrations (installer's own read-only listing) + read-only database probe
const mig = await step('migrationsList', () => installer.migrations({ bundle, root, port }))
if (Array.isArray(mig.pending)) {
  if (mig.pending.length === 0) verdict('3a', 'PASS', `迁移账本无缺：本包 ${mig.migrations} 个迁移全部已执行，pending=[]，账本里无本包不认识的名字（secretSource=${mig.secretSource}）`)
  else verdict('3a', 'FAIL', '仍有未执行迁移：' + mig.pending.join(', '))
} else verdict('3a', 'FAIL', '迁移列表失败：' + (mig.error || 'unknown'))

const dbProbe = await step('database', () => {
  const instance = installer.readPm2Instance(root)
  const env = instance.processEnv
  if (!env) throw new Error('PM2 reports conflicting environment values for the backend')
  const modules = [path.join(root, 'packages', 'core-backend', 'node_modules'), path.join(root, 'node_modules')]
  const result = spawnSync(process.execPath, [path.join(here, 'r88-v15-acceptance-db.cjs'), ...(installedAt ? [installedAt] : [])], {
    cwd: root, env: { ...env, NODE_PATH: [...modules, env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    encoding: 'utf8', timeout: 5 * 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const line = String(result.stdout || '').split(/\r?\n/).reverse().find(text => text.startsWith('@@r88-v15-acceptance-db@@'))
  if (!line) throw new Error('database probe returned no result (exit ' + result.status + ')')
  return JSON.parse(line.slice('@@r88-v15-acceptance-db@@'.length))
})
if (dbProbe.ok) {
  const seven = Object.values(dbProbe.newSevenApplied || {})
  if (dbProbe.readOnlyTransaction && seven.length === 7 && seven.every(Boolean)) verdict('3b', 'PASS', '只读事务核对：7 个指定迁移全部登记（含 #7081、#7115 两个）')
  else verdict('3b', 'FAIL', '只读事务核对：7 个指定迁移未全部登记（见回执 database.newSevenApplied）')
  const tables = Object.values(dbProbe.newTables || {})
  if (dbProbe.metaBasesCreatedBy && tables.length === 5 && tables.every(Boolean)) verdict('3c', 'PASS', '新表 5 张与 meta_bases.created_by 列都在')
  else verdict('3c', 'FAIL', '新表或 meta_bases.created_by 缺失（见回执 database.newTables）')
} else verdict('3b', 'FAIL', '数据库只读核对失败：' + (dbProbe.reason || dbProbe.error))

// 4. Feature presence in the installed build
await step('features', () => {
  const assets = path.join(root, 'apps', 'web', 'dist', 'assets')
  const js = fs.readdirSync(assets).filter(name => name.endsWith('.js'))
  const has = marker => js.some(name => fs.readFileSync(path.join(assets, name), 'utf8').includes(marker))
  return {
    pr7165BackendFile: fs.existsSync(path.join(root, 'plugins', 'plugin-integration-core', 'lib', 'stock-preparation-reparented-prep-fields.cjs')),
    pr7191CopySiblingButton: has('toolbar-copy-manual-sibling'),
    pr7191AddChildButton: has('toolbar-add-manual-child'),
  }
})
const feat = receipt.checks.features
if (feat.pr7165BackendFile) verdict('4a', 'PASS', '#7165 跨批次沿用的后端代码在安装目录里')
else verdict('4a', 'FAIL', '#7165 后端文件不在安装目录里')
if (feat.pr7191CopySiblingButton || feat.pr7191AddChildButton) verdict('4b', 'INFO', '#7191 的按钮出现在前端里（R88 v15 本不该带，研发核对）')
else verdict('4b', 'INFO', '#7191（同级复制/指定父件新增/跨页人工行筛选）不在本次安装的前端里：它 12-11 23:27 才合入，晚于 R88 冻结提交，属预期')

// 5. YiDa switches (read-only show) and slots
// The bundled show tool checks process ownership and reads the effective app.env.
const sw = await checkSwitches(options, async () => {
  const switchesTool = createRequire(import.meta.url)(path.join(bundle, 'r88-yida-switches.cjs'))
  const apps = pm2Json()
  const app = apps.find(item => item.name === BACKEND)
  if (!backendApp || app?.pid !== backendApp.pid || app?.pm2_env?.status !== 'online') {
    throw new Error('backend changed')
  }
  if (!consistentPm2Switches(app.pm2_env)) throw new Error('ambiguous PM2 switch state')
  let text = ''
  await switchesTool.run({
    mode: 'show', root, caseInsensitive: true,
    pm2: () => JSON.stringify(apps), log: line => { text += line },
  })
  return JSON.parse(text)
})
receipt.checks.yidaSwitches = sw
const { level, text } = switchVerdict(sw)
verdict('5a', level, text)
await step('otherYidaKeys', () => {
  const env = installer.readPm2Instance(root).processEnv || {}
  const flag = key => Object.hasOwn(env, key) ? (env[key] === 'true' ? 'true' : 'not true') : null
  const list = key => Object.hasOwn(env, key) ? env[key].split(',').map(s => s.trim()).filter(Boolean).length : null
  return {
    INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED: flag('INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED'),
    INTEGRATION_YIDA_RECONCILE_READ_ENABLED: flag('INTEGRATION_YIDA_RECONCILE_READ_ENABLED'),
    INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS_count: list('INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS'),
    INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS_count: list('INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS'),
    ENABLE_YJS_COLLAB: flag('ENABLE_YJS_COLLAB'),
  }
})
if (dbProbe.ok && dbProbe.yida) {
  const y = dbProbe.yida
  const slots = Array.isArray(y.approvedTargets) ? y.approvedTargets.map(t => t.slot) : []
  verdict('5b', 'INFO', `宜搭目标槽：${slots.length ? slots.join('、') + ' 号' : '无'}；2 号槽起的登记 ${Array.isArray(y.extraSlotRegistrations) ? y.extraSlotRegistrations.length : y.extraSlotRegistrations} 个；已保存连接 ${JSON.stringify(y.savedConnections)}；草稿 ${y.setupDrafts}`)
  if (Array.isArray(y.extraSlotRegistrations) && y.extraSlotRegistrations.length === 0) verdict('5c', 'PASS', '报工、发料确认、项目号三张正式表单都还没绑（2 号槽起为空）')
  else verdict('5c', 'INFO', '2 号槽起已有登记，逐个核对是哪张表单')
  if (y.deliveryRowsTouchedSinceInstall !== undefined) {
    if (y.deliveryRowsTouchedSinceInstall === 0) verdict('5d', 'PASS', '装包以来宜搭投递账本无新增、无变动')
    else verdict('5d', 'FAIL', `装包以来宜搭投递账本有 ${y.deliveryRowsTouchedSinceInstall} 行新增或变动`)
  } else verdict('5d', 'FAIL', '无法验证装包后投递账本')
}

// 6. Daily 06:00 dry-run task (informational)
if (windows) {
  await step('scheduledTask', () => {
    const command = "$ErrorActionPreference='Stop'; $t = Get-ScheduledTask -TaskName 'metasheet-stock-prep-scheduled-dry-run'; $i = $t | Get-ScheduledTaskInfo; " +
      "[pscustomobject]@{ state = [string]$t.State; lastRun = $i.LastRunTime.ToString('s'); lastResult = $i.LastTaskResult; nextRun = if ($i.NextRunTime) { $i.NextRunTime.ToString('s') } else { $null } } | ConvertTo-Json -Compress"
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000, windowsHide: true })
    if (result.status !== 0) return { present: false }
    return { present: true, ...JSON.parse(result.stdout.trim()) }
  })
  const task = receipt.checks.scheduledTask
  verdict('6a', 'INFO', task.present ? `06:00 试算任务：${task.state}，上次 ${task.lastRun} 结果码 ${task.lastResult}` : '没找到 06:00 试算计划任务')
}

// Keep paths and raw installer output local to this process.
receipt.checks.installerCheck = { checked: check.checked, currentIndex: check.currentIndex, packagedIndex: check.packagedIndex }
receipt.checks.migrationsList = { listed: mig.listed, migrations: mig.migrations, pending: mig.pending, error: mig.error }
receipt.verdicts = verdicts
const out = path.resolve('r88-v15-acceptance-' + receipt.at.replace(/[:.]/g, '-') + '.json')
fs.writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
for (const v of verdicts) console.log(`[${v.level}] ${v.id} ${v.text}`)
const fails = verdicts.filter(v => v.level === 'FAIL').length
console.log(fails ? `\n有 ${fails} 项 FAIL。` : '\n自动核对项全部通过。', '回执：' + out)
process.exitCode = fails ? 1 : 0
