// R88 v15 · post-install acceptance (READ-ONLY).
//
//   node r88-v15-acceptance-readonly.mjs <package-dir> <installation-root> [health-port] [--upgrade <approved-file>]
//
// <package-dir> is the unpacked onprem-r88-test-20261211-v15 ZIP (the folder with
// metasheet-r88-test-package.mjs). Nothing here writes to the installation, PM2, app.env or the
// database: it reads files, `pm2 jlist`, GET /health, the installer's own read-only `check` and
// `migrations` listing, the YiDa switch tool's read-only `show`, Windows scheduled-task state, and runs
// a database probe inside a repeatable read-only transaction. The only file it writes is its receipt
// (r88-v15-acceptance-<time>.json) in the CURRENT directory.
// Values-free: no connection string, credential, host or business value is printed or saved.
import { checkSwitches, switchVerdict } from './r88-v15-acceptance-switches.mjs'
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
const windows = process.platform === 'win32'
const EXPECTED_FROZEN = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
const BACKEND = 'metasheet-backend'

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

// Both v15 health routes return the same JSON liveness envelope. Never retain the response.
function get(pathname) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 10000 }, res => {
      const code = res.statusCode
      const fail = () => resolve({ code, valid: false })
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        body += chunk
        if (body.length > 256 * 1024) { fail(); res.destroy() }
      })
      res.on('error', fail)
      res.on('aborted', fail)
      res.on('end', () => {
        try {
          const data = JSON.parse(body)
          resolve({ code, valid: code === 200 && data.status === 'ok' && data.ok === true && data.success === true })
        } catch { fail() }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve({ code: null, valid: false }))
  })
}

function checkYida(y, backupWrittenAt) {
  const slots = Array.isArray(y?.approvedTargets) ? y.approvedTargets.map(t => t?.slot) : null
  const extras = y?.extraSlotRegistrations
  const valid = (values, min) => Array.isArray(values)
    && values.every((v, i) => Number.isInteger(v) && v >= min && v <= 16 && (i === 0 || values[i - 1] < v))
  const targetsRead = valid(slots, 1) && valid(extras, 2)
  if (targetsRead && y.savedConnections && typeof y.savedConnections === 'object'
      && !Array.isArray(y.savedConnections) && Number.isSafeInteger(y.setupDrafts)) {
    verdict('5b', 'INFO', `宜搭目标槽：${slots.join('、') || '无'}；额外登记 ${extras.length} 个；已保存连接 ${JSON.stringify(y.savedConnections)}；草稿 ${y.setupDrafts}`)
  } else verdict('5b', 'FAIL', '无法完整核对宜搭目标、登记、连接和草稿，检查数据库探针与表状态')
  if (targetsRead && y.registrationRefsMatch === true && (!slots.length || slots[0] === 1)
      && slots.length === extras.length + (slots.length ? 1 : 0)
      && extras.every((slot, i) => slots[i + 1] === slot)) {
    verdict('5c', 'PASS', `目标与额外登记一致（额外登记 ${extras.length} 个），实际表单和启用状态待人工核对`)
  } else verdict('5c', 'FAIL', '目标槽与额外登记缺失、不一致或无法核对')
  if (!backupWrittenAt || !Array.isArray(y?.deliveries) || y.backupNotAfterSnapshot !== true
      || !Number.isSafeInteger(y.deliveryRowsTouchedSinceBackup)) {
    verdict('5d', 'FAIL', '无法核对备份时间至只读快照间的投递账本，请检查表、备份和时钟')
  } else {
    const count = y.deliveryRowsTouchedSinceBackup
    verdict('5d', count === 0 ? 'PASS' : 'FAIL', `从备份文件修改时间起，快照内有 ${count} 行投递账本新增或更新。未核对宜搭实际写入`)
  }
}

async function recordSwitches(loadShow) {
  const sw = await checkSwitches(options, loadShow)
  receipt.checks.yidaSwitches = sw
  const { level, text } = switchVerdict(sw)
  verdict('5a', level, text)
}

async function run() {
  if (!bundleArg || !rootArg || port < 1 || port > 65535) {
    verdict('1a', 'FAIL', '用法：node r88-v15-acceptance-readonly.mjs <package-dir> <installation-root> [health-port] [--upgrade <approved-file>]')
    return
  }
  const bundle = path.resolve(bundleArg)
  let installer
  // 1. Package and installed files
  const pkg = await step('packageVerify', async () => {
    installer = await import(pathToFileURL(path.join(bundle, 'metasheet-r88-test-package.mjs')).href)
    const result = await installer.verifyPackage(bundle)
    if (result.verified !== true || result.frozenCommit !== EXPECTED_FROZEN) throw new Error()
    return { verified: true, frozenCommit: EXPECTED_FROZEN, files: result.files, digest: result.digest }
  })
  if (!pkg.verified) {
    verdict('1a', 'FAIL', '无法加载或核实 R88 v15 安装包，已停止读取现场')
    return
  }
  verdict('1a', 'PASS', '包自校验通过，冻结提交 b4e785510')
  let root
  try { root = fs.realpathSync.native(path.resolve(rootArg)) } catch {
    verdict('1b', 'FAIL', '无法读取安装目录')
    return
  }
  const files = await step('installedFilesVsManifest', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'))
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
  if (files.error) verdict('1b', 'FAIL', '安装目录或清单无法读取')
  else if (files.manifestFiles > 0 && files.same === files.manifestFiles) verdict('1b', 'PASS', `安装目录 ${files.same}/${files.manifestFiles} 个文件与 v15 清单逐字一致`)
  else verdict('1b', 'FAIL', `安装目录与 v15 清单不一致：不同 ${files.differ}、缺失 ${files.missing}（样例见回执 installedFilesVsManifest）`)

  let backup
  const check = await step('installerCheck', async () => {
    const result = await installer.applyPackage({ mode: 'check', bundle, root, port })
    backup = result.backup
    return { checked: result.checked, currentIndex: result.currentIndex, packagedIndex: result.packagedIndex }
  })
  if (check.checked) {
    if (check.currentIndex && check.currentIndex === check.packagedIndex) verdict('1c', 'PASS', '前端入口 index.html 与包内一致')
    else verdict('1c', 'FAIL', '前端入口 index.html 与包内不一致')
  } else verdict('1c', 'FAIL', '安装器检查失败')
  let backupWrittenAt = null
  await step('installBackup', () => {
    const backupJson = backup ? path.join(backup, 'backup.json') : null
    if (!backupJson || !fs.existsSync(backupJson)) return { present: false }
    const metadata = JSON.parse(fs.readFileSync(backupJson, 'utf8'))
    if (metadata.version !== 1 || !pkg.digest || metadata.id !== pkg.digest || !metadata.files
        || typeof metadata.files !== 'object' || !Object.keys(metadata.files).length || Array.isArray(metadata.files)) throw new Error()
    backupWrittenAt = fs.statSync(backupJson).mtime.toISOString()
    return { present: true, writtenAt: backupWrittenAt }
  })
  if (receipt.checks.installBackup?.present) verdict('1d', 'PASS', `本包备份元数据存在，修改时间 ${backupWrittenAt}`)
  else verdict('1d', 'FAIL', '本包备份元数据 backup.json 缺失或不匹配')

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
    const [backend] = list
    if (list.length !== 1 || !Number.isSafeInteger(instance.pid) || instance.pid <= 0 || instance.pid !== backend.pid
        || instance.id !== backend.pmId || instance.restarts !== backend.restarts || backend.status !== 'online') throw new Error()
    return { apps: list, otherOffline: apps.filter(app => app.name !== BACKEND && app.pm2_env?.status !== 'online').length,
      backendInstances: list.length, backendBelongsToRoot: true, backendOnline: instance.online }
  })
  const backendApp = pm2.apps?.find(app => app.name === BACKEND)
  if (pm2.backendInstances === 1 && pm2.backendOnline) {
    verdict('2a', 'PASS', `PM2 ${BACKEND} 唯一、online、属于这套安装（重启计数 ${backendApp.restarts}，不稳定重启 ${backendApp.unstableRestarts ?? '?'}）`)
    if (backupWrittenAt && backendApp.startedAt && backendApp.startedAt >= backupWrittenAt
        && Date.parse(backendApp.startedAt) <= Date.now()) verdict('2b', 'PASS', '进程启动时间不早于备份文件修改时间，运行版本另行核对')
    else verdict('2b', 'FAIL', '无法确认进程启动时间不早于备份文件修改时间')
  } else verdict('2a', 'FAIL', `PM2 ${BACKEND} 异常：${pm2.error || '不唯一或不在线'}`)
  if (pm2.otherOffline) verdict('2c', 'INFO', '其它不在线的进程数 ' + pm2.otherOffline)

  const health = await step('health', async () => ({ health: await get('/health'), apiHealth: await get('/api/health') }))
  if (health.health?.valid && health.apiHealth?.valid) verdict('2d', 'PASS', '/health 与 /api/health 均为 200 且健康响应正常')
  else verdict('2d', 'FAIL', `健康响应未通过：/health ${health.health?.code ?? '不可用'}，/api/health ${health.apiHealth?.code ?? '不可用'}（应为 200 且 JSON 状态正常）`)

  // 3. Migrations (installer's own read-only listing) + read-only database probe
  const mig = await step('migrationsList', async () => {
    const { listed, migrations, pending, secretSource } = await installer.migrations({ bundle, root, port })
    if (listed !== true || !Number.isSafeInteger(migrations) || migrations < 7 || !Array.isArray(pending)
        || !['file', 'env'].includes(secretSource)) throw new Error()
    return { listed, migrations, pending, secretSource }
  })
  if (mig.listed) {
    if (mig.pending.length === 0) verdict('3a', 'PASS', `安装器列举的数据库中，本包 ${mig.migrations} 项迁移无待执行项（secretSource=${mig.secretSource}）`)
    else verdict('3a', 'FAIL', '仍有未执行迁移：' + mig.pending.join(', '))
  } else verdict('3a', 'FAIL', '迁移列表读取失败')

  const dbProbe = await step('database', () => {
    const instance = installer.readPm2Instance(root)
    if (!instance.online || !backendApp || instance.pid !== backendApp.pid || instance.restarts !== backendApp.restarts) throw new Error()
    const env = instance.processEnv
    if (!env) throw new Error('PM2 reports conflicting environment values for the backend')
    const modules = [path.join(root, 'packages', 'core-backend', 'node_modules'), path.join(root, 'node_modules')]
    const result = spawnSync(process.execPath, [path.join(here, 'r88-v15-acceptance-db.cjs'), ...(backupWrittenAt ? [backupWrittenAt] : [])], {
      cwd: root, env: { ...env, NODE_PATH: [...modules, env.NODE_PATH].filter(Boolean).join(path.delimiter) },
      encoding: 'utf8', timeout: 5 * 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const prefix = '@@r88-v15-acceptance-db@@'
    if (result.error || result.signal || result.status !== 0) throw new Error()
    const lines = result.stdout.split(/\r?\n/).filter(line => line.startsWith(prefix))
    if (lines.length !== 1) throw new Error()
    const resultData = JSON.parse(lines[0].slice(prefix.length))
    if (resultData.ok !== true || resultData.readOnlyTransaction !== true) throw new Error()
    return resultData
  })
  if (dbProbe.ok) {
    const seven = Object.values(dbProbe.newSevenApplied || {})
    if (mig.listed && mig.pending.length === 0 && dbProbe.ledgerCount !== mig.migrations) {
      verdict('3b', 'FAIL', '迁移账本与安装器列举的迁移总数不同，请核对探针所连数据库')
    } else if (seven.length === 7 && seven.every(ok => ok === true)) {
      verdict('3b', 'PASS', '只读事务核对：7 个指定迁移全部登记（含 #7081、#7115 两个）')
    } else verdict('3b', 'FAIL', '只读事务核对：7 个指定迁移未全部登记（见回执 database.newSevenApplied）')
    const tables = Object.values(dbProbe.newTables || {})
    if (dbProbe.metaBasesCreatedBy === true && tables.length === 5 && tables.every(ok => ok === true)) verdict('3c', 'PASS', '新表 5 张与 meta_bases.created_by 列都在')
    else verdict('3c', 'FAIL', '新表或 meta_bases.created_by 缺失（见回执 database.newTables）')
  } else {
    verdict('3b', 'FAIL', '数据库只读探针未成功完成，无法核对迁移登记')
    verdict('3c', 'FAIL', '未取得可信的新表和列核对结果')
  }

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
  if (feat.error) verdict('4b', 'INFO', '无法检查 #7191 前端标记')
  else if (feat.pr7191CopySiblingButton || feat.pr7191AddChildButton) verdict('4b', 'INFO', '#7191 的按钮出现在前端里（R88 v15 本不该带，研发核对）')
  else verdict('4b', 'INFO', '未在前端资产中发现 #7191 按钮标记')

  // 5. YiDa switches (read-only show) and slots
  // The bundled show tool checks process ownership and reads the effective app.env.
  await recordSwitches(async () => {
    const switchesTool = createRequire(import.meta.url)(path.join(bundle, 'r88-yida-switches.cjs'))
    const apps = pm2Json()
    const app = apps.find(item => item.name === BACKEND)
    if (!pm2.backendOnline || !backendApp || app?.pid !== backendApp.pid || app?.pm2_env?.status !== 'online'
        || app.pm2_env.restart_time !== backendApp.restarts) {
      throw new Error('backend changed')
    }
    let text = ''
    await switchesTool.run({
      mode: 'show', root, caseInsensitive: true,
      pm2: () => JSON.stringify(apps), log: line => { text += line },
    })
    return { ...JSON.parse(text), pm2Env: app.pm2_env }
  })
  await step('otherYidaKeys', () => {
    const env = installer.readPm2Instance(root).processEnv || {}
    const flag = key => Object.hasOwn(env, key) ? (env[key] === 'true' ? 'true' : 'not true') : null
    const list = key => Object.hasOwn(env, key) ? env[key].split(',').map(s => s.trim()).filter(Boolean).length : null
    return {
      INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED: flag('INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED'),
      INTEGRATION_YIDA_RECONCILE_READ_ENABLED: flag('INTEGRATION_YIDA_RECONCILE_READ_ENABLED'),
      INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED: flag('INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED'),
      INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS_count: list('INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS'),
      INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS_count: list('INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS'),
      ENABLE_YJS_COLLAB: flag('ENABLE_YJS_COLLAB'),
    }
  })
  checkYida(dbProbe.yida, backupWrittenAt)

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
}

try {
  await run()
} catch {
  verdict('run', 'FAIL', '验收异常中止，部分检查未执行')
}
// A missing prerequisite must not yield a green summary, an absent 5a, or a raw stack trace.
if (!verdicts.some(v => v.id === '5a')) {
  await recordSwitches(() => { throw new Error() })
}
receipt.verdicts = verdicts
const out = 'r88-v15-acceptance-' + receipt.at.replace(/[:.]/g, '-') + '.json'
const fails = verdicts.filter(v => v.level === 'FAIL').length
for (const v of verdicts) console.log(`[${v.level}] ${v.id} ${v.text}`)
try {
  fs.writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(fails ? `\n有 ${fails} 项 FAIL。` : '\n自动核对项全部通过，U5 需另行走查。', '回执：' + out)
  process.exitCode = fails ? 1 : 0
} catch {
  console.error('无法新建回执。请检查当前目录写入权限和文件名冲突。')
  process.exitCode = 1
}
