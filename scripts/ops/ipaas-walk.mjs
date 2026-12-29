// Temporary: sections 7, 8 and 11 of the rollout manual in a real browser, against the installed package. Synthetic data only.
// usage: node ipaas-walk.mjs settings | project | first | branches | share | schedule | write | mssql | clean
// `settings` prints what a site needs in its settings file to pull projects; `project` pulls one, with the old version or the new one.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'

const part = process.argv[2]
const work = process.env.WALK_DIR ?? 'C:/kit'
const dist = process.env.WALK_DIST ?? 'C:/metasheet/apps/web/dist'
const psql = process.env.WALK_PSQL ?? 'C:/Program Files/PostgreSQL/17/bin/psql.exe'
const shots = `${work}/pages`
const PROJECT = 'SYM-PROJ-0001'
const PLM = 'site_plm'
const TARGET = 'plm_stock_preparation_sandbox_ipaas'

if (part === 'settings') {
  const { deriveTargetBinding } = await import('./stock-preparation-derive-target-binding.mjs')
  const { target } = deriveTargetBinding({ tenantId: 'default', objectId: TARGET })
  const action = { actionId: 'plm.stock-preparation.pull-bom.v1', source: { externalSystemId: PLM, kind: 'data-source:sql-readonly' }, target }
  console.log(['MULTITABLE_STOCK_PREP_TABLE_LABEL_LOCALE=zh-CN', 'STOCK_PREP_SANDBOX_MODE=true', `STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS=${TARGET}`, `INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON=${JSON.stringify([action])}`].join('\n'))
  process.exit(0)
}

const { chromium } = createRequire(`${work}/`)('playwright-core')
const state = JSON.parse(fs.readFileSync(`${work}/state.json`, 'utf8'))
const SITE = 'http://127.0.0.1:8080'
const TABLE = 'public.dn_pdm_partlibraryinfo'
fs.mkdirSync(shots, { recursive: true })

const ok = (what, right, seen = '') => {
  if (!right) throw new Error(`NOT AS THE MANUAL SAYS: ${what}${seen ? ` (seen: ${seen})` : ''}`)
  console.log(`OK  ${what}`)
}

// The site has a web server in front of the backend; this machine has none, so a small one stands in for it.
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url, SITE)
  if (/^\/(api|health|ws)\b/.test(url.pathname)) {
    const passed = http.request({ host: '127.0.0.1', port: 8900, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers)
      answer.pipe(res)
    })
    passed.on('error', () => { res.writeHead(502).end() })
    req.pipe(passed)
    return
  }
  const file = path.join(dist, decodeURIComponent(url.pathname))
  const found = path.resolve(file).startsWith(path.resolve(dist)) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html')
  res.writeHead(200, { 'content-type': types[path.extname(found)] ?? 'application/octet-stream' })
  fs.createReadStream(found).pipe(res)
})
await new Promise((resolve) => server.listen(8080, '127.0.0.1', resolve))

const call = async (method, url, body, token) => {
  const answer = await fetch(`http://127.0.0.1:8900${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await answer.text()
  if (!answer.ok) throw new Error(`${method} ${url} returns ${answer.status}: ${text.slice(0, 400)}`)
  return text ? JSON.parse(text) : null
}
const sql = (text, database = 'metasheet') => execFileSync(psql, ['-X', '-q', '-At', '-h', '127.0.0.1', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1'], {
  encoding: 'utf8', input: text, env: { ...process.env, PGPASSWORD: state.adminPassword, PGCLIENTENCODING: 'UTF8' },
}).trim()
const signedIn = async () => (await call('POST', '/api/auth/login', { email: state.login, password: state.secret })).data.token

if (part === 'project') {
  // The PLM of this site is made up as well. Its numbers differ from those of the practice database.
  const seed = (name) => fs.readFileSync(new URL(`../../plugins/plugin-integration-core/fixtures/stock-preparation-synthetic-sql-source/${name}`, import.meta.url), 'utf8').replaceAll('SYN-', 'SYM-')
  sql(`CREATE DATABASE ${PLM}; CREATE ROLE ${PLM}_reader LOGIN PASSWORD '${state.readerPassword}'`, 'postgres')
  sql(`SET client_min_messages = warning; ${seed('01-schema.sql')} ${seed('02-seed-pull-1.sql')} GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${PLM}_reader`, PLM)
  const token = await signedIn()
  await call('POST', '/api/data-sources', {
    id: `${PLM}_ds`, name: '备料 PLM', type: 'postgresql', connection: { host: '127.0.0.1', port: 5432, database: PLM, ssl: false },
    credentials: { username: `${PLM}_reader`, password: state.readerPassword }, options: { readOnly: true, autoConnect: true },
  }, token)
  await call('POST', '/api/integration/external-systems', { id: PLM, name: '备料 PLM', kind: 'data-source:sql-readonly', role: 'source', status: 'active', connectionId: `${PLM}_ds`, config: {} }, token)
  await call('POST', `/api/integration/stock-preparation/projects/${PROJECT}/target`, {}, token)
  const action = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1'
  const parameters = { projectNo: PROJECT }
  const plan = (await call('POST', `${action}/dry-run`, { parameters }, token)).data
  ok('the pull of the project can be written', plan.canApply === true && plan.counts.add === 7, JSON.stringify(plan.counts))
  const done = (await call('POST', `${action}/apply`, { parameters, confirm: { dryRunToken: plan.dryRunToken } }, token)).data
  ok('seven rows are written', done.status === 'succeeded' && done.apply.written === 7, JSON.stringify([done.status, done.apply?.written]))
  server.close()
  process.exit(0)
}
const [SHEET, VIEW] = sql(`SELECT t.sheet_id, (SELECT v.id FROM meta_views v WHERE v.sheet_id = t.sheet_id ORDER BY v.created_at, v.id LIMIT 1) FROM integration_stock_prep_project_target t WHERE t.project_no = '${PROJECT}'`).split('|')

const browser = await chromium.launch({ channel: 'chrome' })
const trouble = []
const asked = []
let shot = 0
const hourly = 'schedule.interval'

/** Somebody at a browser of their own. */
const person = async (login) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })).newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => trouble.push(`page error: ${error.message}`))
  // With YiDa off, a project sheet asks for its state and gets 503. The page is made for that; it is not part of this line.
  page.on('response', (answer) => { if (answer.status() >= 500 && !answer.url().endsWith('/api/integration/yida-owner-send/initialization')) trouble.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`) })
  page.on('dialog', (dialog) => { asked.push(dialog.message()); return dialog.accept() })
  const picture = (name) => page.screenshot({ path: `${shots}/${part}-${String(++shot).padStart(2, '0')}-${name}.png` })
  const id = (name) => page.locator(`[data-testid="${name}"]`)
  const field = (name, within = page) => within.locator(`[data-field="${name}"]`).first()
  const input = (name, within = page) => within.locator(`input[data-field="${name}"], [data-field="${name}"] input`).first()
  const seen = async (locator, text) => { await locator.filter({ hasText: text }).first().waitFor(); return true }
  /** A drop-down of the rule editor: open it, look at it, then take the option that is on screen. */
  const choose = async (box, option, look) => {
    await box.scrollIntoViewIfNeeded()
    await box.click()
    await look?.()
    const item = (typeof option === 'string' ? page.locator(`.el-select-dropdown__item[data-value="${option}"]:visible`) : page.locator('.el-select-dropdown__item:visible').filter({ hasText: option })).first()
    await item.waitFor()
    await item.dispatchEvent('click')
    await page.locator('.el-select-dropdown__item:visible').first().waitFor({ state: 'hidden' })
  }
  const card = (name) => page.locator('[data-automation-rule]').filter({ hasText: name })
  const action = (index) => page.locator(`[data-action-index="${index}"]`)
  const openRules = async () => {
    await page.goto(`${SITE}/multitable/${SHEET}/${VIEW}`)
    await page.locator('.mt-workbench__mgr-btn').filter({ hasText: '自动化' }).click()
    await page.locator('[data-automation-new-rule="advanced"]').waitFor()
  }
  const openConnections = async () => {
    await page.goto(SITE)
    await id('nav-more').click()
    await page.getByRole('menuitem', { name: '数据工厂' }).first().click()
    await id('connector-catalog-add').waitFor()
  }
  const theCard = async () => {
    const one = page.locator('[data-testid^="connector-card-connection-"]')
    await one.first().waitFor()
    const system = sql(`SELECT id FROM integration_external_systems WHERE name = '练习库'`)
    return { system, box: id(`connector-card-${system}`) }
  }
  /** An approved read, that of the practice database unless another is named, with the number typed in. */
  const read = async (within, key = 'SYN-A-1000', look, which = /练习库|dn_pdm_partlibraryinfo/) => {
    await choose(field('callConnectionRead', within), which, look)
    if (key === null) return
    if (await field('callConnectionKeyMode', within).count()) await choose(field('callConnectionKeyMode', within), 'literal')
    await input('callConnectionKey', within).fill(key)
  }
  const newRule = async (name, trigger = async () => {
    await choose(field('triggerType'), hourly)
    await input('intervalMinutes').fill('60')
  }) => {
    await page.locator('[data-automation-new-rule="advanced"]').filter({ hasText: '新建自动化' }).click()
    await input('name').fill(name)
    await trigger()
    await choose(action(0).locator('.meta-rule-editor__action-header .el-select'), 'call_connection')
  }
  const save = async (name) => {
    await picture(`rule-${name}`)
    await page.locator('[data-action="save"]').click()
    await page.locator('[data-action="save"]').waitFor({ state: 'hidden' })
    await card(name).waitFor()
  }
  const previewText = async (rule) => {
    if (await page.locator('[data-steps-preview-clear]').count()) await page.locator('[data-steps-preview-clear]').click()
    await page.locator('[data-steps-preview-rule]').selectOption({ label: rule })
    await page.locator('[data-steps-preview-run]').click()
    await page.locator('[data-steps-preview-result], [data-steps-preview-status="error"]').first().waitFor()
    return page.locator('[data-steps-preview]').innerText()
  }
  await page.goto(`${SITE}/login`)
  await page.locator('.login-form input[type="text"]').fill(login)
  await page.locator('.login-form input[type="password"]').fill(state.secret)
  await page.locator('.login-submit').click()
  await page.waitForURL((url) => !url.pathname.startsWith('/login'))
  return { page, picture, id, field, input, seen, choose, card, action, openRules, openConnections, theCard, read, newRule, save, previewText }
}
const owner = await person(state.login)
const { page, picture, id, field, input, seen, choose, card, action, openRules, openConnections, theCard, read, newRule, save, previewText } = owner
const others = (id = '') => sql(`SELECT count(*) || ' ' || md5(string_agg(id || version || data::text, ',' ORDER BY id)) FROM meta_records WHERE sheet_id = '${SHEET}' AND id <> '${id}'`)
const includes = (what, text, words) => ok(what, text.includes(words), text.slice(0, 900))

const walks = {
  // 7.3
  async first() {
    const token = await signedIn()
    await openConnections()
    await id('connector-catalog-add').click()
    await id('connector-wizard-kind-sql').click()
    await id('connector-wizard-sql-name').fill('练习库')
    await id('connector-wizard-sql-type').selectOption({ label: 'PostgreSQL' })
    await id('connector-wizard-sql-host').fill('127.0.0.1')
    await id('connector-wizard-sql-port').fill('5432')
    await id('connector-wizard-sql-database').fill('ipaas_practice')
    await id('connector-wizard-sql-username').fill('ipaas_practice_reader')
    await id('connector-wizard-sql-password').fill(state.readerPassword)
    const button = async () => (await id('connector-wizard-sql-submit').innerText()).trim()
    ok('the button says 测试并创建', (await button()) === '测试并创建', await button())
    await id('connector-wizard-sql-submit').click()
    await id('connector-wizard-object').selectOption(TABLE)
    ok('the button says 完成连接', (await button()) === '完成连接', await button())
    await picture('wizard')
    await id('connector-wizard-sql-submit').click()
    await id('connector-wizard').waitFor({ state: 'detached' })
    const { system, box } = await theCard()
    ok('the wizard closes and a card 练习库 says 连得上', await seen(box, '连得上') && (await box.innerText()).includes('练习库'))
    await picture('card')

    await id(`connector-card-read-setup-${system}`).filter({ hasText: '设置读取' }).click()
    await id('sql-object').selectOption(TABLE)
    for (const column of ['identityno', 'identityname', 'material']) await id(`sql-field-${column}`).check()
    await id('sql-mode').selectOption({ label: '按编号查一条' })
    await id('sql-key-field').selectOption('identityno')
    await id('sql-probe-key').fill('SYN-A-1000')
    await id('sql-probe').click()
    ok('the test read says 试读成功，读到 1 条', await seen(id('sql-probe-count'), '试读成功，读到 1 条'))
    await id('sql-save').click()
    await id('sql-approve').click()
    ok('已批准，流程可以使用它。', await seen(id('sql-approved'), '已批准，流程可以使用它。'))
    await picture('read')

    await openRules()
    await newRule('练习读取')
    await read(action(0))
    await save('练习读取')
    includes('the rule is in the list and says 已停用', await card('练习读取').innerText(), '已停用')
    const untouched = others()
    const shown = await previewText('练习读取')
    ok('A10: the preview changes nothing in the table', others() === untouched, untouched)
    includes('the preview says 读取完成：1 行，3 列', shown, '读取完成：1 行，3 列')
    includes('the data has Synthetic Root Assembly A', shown, 'Synthetic Root Assembly A')
    await picture('preview')
    const kept = sql(`SELECT count(*) FROM multitable_automation_executions WHERE triggered_by = 'steps_preview' AND status = 'success' AND steps::text NOT LIKE '%Synthetic Root%'`)
    ok('one preview is recorded, without what it read', kept === '1', kept)
    // The form of a rule that was opened from the list folds its action; one click unfolds it.
    await card('练习读取').locator('[data-automation-edit]').click()
    await field('actionSummary').click()
    await field('callConnectionKey').waitFor()
    ok('opened again, the action unfolds and has its key', (await input('callConnectionKey').inputValue()) === 'SYN-A-1000')

    // Somebody else changes the same rule while it is open here.
    const rule = await card('练习读取').getAttribute('data-automation-rule')
    await call('PATCH', `/api/multitable/sheets/${SHEET}/automations/${rule}`, { name: '练习读取，别人改过' }, token)
    await input('name').fill('练习读取，我也改了')
    await page.locator('[data-action="save"]').click()
    ok('the form says that the rule was changed and that nothing was saved', await seen(page.locator('[data-field="saveError"]'), '这条规则在你打开之后被改过，这次没有保存。请关掉重新打开，再改一遍。'))
    await page.waitForTimeout(500)
    await picture('changed-by-somebody-else')
    const name = () => sql(`SELECT name FROM automation_rules WHERE id = '${rule}'`)
    ok('the change of the other person is kept', name() === '练习读取，别人改过', name())
    await page.locator('.meta-rule-editor__footer button').filter({ hasText: '取消' }).click()
    await page.locator('.el-message-box').getByRole('button', { name: '放弃' }).click()
    await card('练习读取，别人改过').locator('[data-automation-edit]').click()
    await input('name').fill('练习读取')
    await save('练习读取')
    ok('opened again, it can be saved', name() === '练习读取', name())
  },

  // 8.1: switches 5, 6 and 7
  async branches() {
    const [me] = sql(`SELECT id FROM users WHERE email = '${state.login}'`).split('\n')
    const branchOf = async (rule, inTheBranch) => {
      await newRule(rule)
      await read(action(0))
      await input('callConnectionStepKey', action(0)).fill('part')
      const goOn = field('continueOnError', action(0))
      ok('the read step has 这一步失败后，继续后面的读取', await seen(page.locator('[data-field="continueOnError"]'), '这一步失败后，继续后面的读取'))
      await goOn.locator('.el-checkbox').click()
      await page.locator('[data-action="add-action"]').click()
      await choose(action(1).locator('.meta-rule-editor__action-header .el-select'), 'condition_branch')
      const found = action(1).locator('[data-branch-index="0"]')
      await input('branch-label', found).fill('找到了')
      await found.locator('[data-action="add-branch-condition"]').click()
      await choose(found.locator('[data-condition-field]').first(), /part · 行数/)
      await choose(found.locator('[data-condition-operator]').first(), 'greater_than')
      await found.locator('[data-branch-condition-index="0"] input').last().fill('0')
      await inTheBranch(found.locator('[data-branch-action-index="0"]'))
      await action(1).locator('[data-action="add-default-branch"]').click()
      const other = action(1).locator('[data-field="default-branch"]')
      await choose(other.locator('[data-default-branch-action-index="0"] .el-select').first(), 'send_notification')
      await input('branchNotificationUserIds', other).fill(me)
      await other.locator('[data-default-branch-action-index="0"] input').last().fill('没有找到')
      await save(rule)
    }
    await openRules()
    await branchOf('练习分支', async (box) => {
      await choose(box.locator('.el-select').first(), 'send_notification')
      await input('branchNotificationUserIds', box).fill(me)
      await box.locator('input').last().fill('找到了')
    })
    let shown = await previewText('练习分支')
    includes('switch 5: the preview says which branch it would take', shown, '第 2 步：会走分支「找到了」。预览不执行分支里的动作。')
    await picture('would-take')
    ok('and nothing was sent', sql(`SELECT count(*) FROM multitable_automation_executions WHERE triggered_by = 'steps_preview' AND steps::text LIKE '%send_notification%success%'`) === '0')

    await branchOf('练习分支读取', async (box) => {
      await choose(box.locator('.el-select').first(), 'call_connection')
      await read(box, 'SYN-A-1000')
    })
    shown = await previewText('练习分支读取')
    includes('switch 6: the preview says which branch it took', shown, '第 2 步走分支「找到了」。预览只执行读取和转换。')
    ok('and it read once more in the branch', shown.split('读取完成：1 行，3 列').length === 3, shown)
    await picture('took')

    // The other way: a number that is not there.
    await card('练习分支读取').locator('[data-automation-edit]').click()
    await field('actionSummary').click()
    await input('callConnectionKey', action(0)).fill('SYN-NOT-THERE')
    await save('练习分支读取')
    shown = await previewText('练习分支读取')
    includes('without a row it takes the other branch', shown, '第 2 步：会走分支「default」。预览不执行分支里的动作。')
    await picture('took-the-other')
  },

  // 8.2: switch 3
  async share() {
    sql(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active, activation_status, local_password_set, must_change_password)
        SELECT 'syn-admin-2', 'second@example.com', '第二位管理员', password_hash, role, permissions, is_active, activation_status, local_password_set, must_change_password FROM users WHERE email = '${state.login}';
      INSERT INTO user_orgs (user_id, org_id, is_active) SELECT 'syn-admin-2', o.org_id, true FROM user_orgs o JOIN users u ON u.id = o.user_id WHERE u.email = '${state.login}' AND o.is_active;
      INSERT INTO user_roles (user_id, role_id) SELECT 'syn-admin-2', r.role_id FROM user_roles r JOIN users u ON u.id = r.user_id WHERE u.email = '${state.login}' ON CONFLICT DO NOTHING;`)
    await openConnections()
    const { system, box } = await theCard()
    includes('the card lists what others could use', await box.innerText(), '有可用操作（')
    await id(`connector-card-share-${system}`).filter({ hasText: '共享' }).click()
    ok('the card says 已共享 and offers 取消共享', await seen(id(`connector-card-shared-${system}`), '已共享') && await seen(id(`connector-card-unshare-${system}`), '取消共享'))
    ok('it asked first, and named the database account', asked.some((text) => text.startsWith('开启共享「练习库」') && text.includes('你的数据库账号')), asked.join(' | '))
    await picture('shared')

    const other = await person('second@example.com')
    await other.openRules()
    await other.newRule('另一位的规则')
    await other.read(other.action(0), 'SYN-A-1000', async () => {
      ok('the other administrator finds it under 他人共享', await seen(other.page.locator('.el-select-group__title:visible'), '他人共享'))
      await other.picture('shared-reads')
    })
    await other.save('另一位的规则')
    includes('and the preview works', await other.previewText('另一位的规则'), '读取完成：1 行，3 列')

    await id(`connector-card-unshare-${system}`).click()
    await id(`connector-card-share-${system}`).waitFor()
    includes('after 取消共享 the rule stops', await other.previewText('另一位的规则'), '连接不可用，可能已删除，或所有者取消了共享')
    await other.picture('stopped')
    await id(`connector-card-share-${system}`).click()
    await id(`connector-card-unshare-${system}`).waitFor()
    includes('shared again, it has to be saved again', await other.previewText('另一位的规则'), '读取配置或连接的共享在规则保存后变了，请打开规则重新保存')
    await other.card('另一位的规则').locator('[data-automation-edit]').click()
    await other.save('另一位的规则')
    includes('then it goes on', await other.previewText('另一位的规则'), '读取完成：1 行，3 列')
    await id(`connector-card-unshare-${system}`).click()
    await id(`connector-card-share-${system}`).waitFor()
  },

  // 7.4, steps 1, 2 and 4, on a SQL Server as customers have it: Chinese collation, Chinese names of tables and columns
  async mssql() {
    const mssql = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))('mssql')
    const server = { server: '127.0.0.1', port: 1433, options: { encrypt: true, trustServerCertificate: true } }
    const pool = await new mssql.ConnectionPool({ ...server, user: 'sa', password: process.env.MSSQL_SA_PASSWORD, database: 'master' }).connect()
    const run = (text) => pool.request().batch(text)
    await run('CREATE DATABASE erp COLLATE Chinese_PRC_CI_AS')
    await run(`USE erp; CREATE TABLE dbo.物料 (内码 int NOT NULL PRIMARY KEY, 代码 varchar(40) NOT NULL, 名称 varchar(100) NOT NULL, 规格 nvarchar(100) NULL, 单价 decimal(18,4) NULL, 条码 bigint NULL, 修改时间 datetime NULL, 需求日期 date NULL, 禁用 bit NOT NULL)`)
    await run(`USE erp; WITH n AS (SELECT TOP 120 row_number() OVER (ORDER BY object_id) AS i FROM sys.all_objects)
      INSERT INTO dbo.物料 SELECT i, 'M-' + right('000' + cast(i AS varchar), 4), N'合成法兰 ' + cast(i AS nvarchar), CASE WHEN i % 2 = 1 THEN N'Φ50×' + cast(i AS nvarchar) END, i * 1.05, 9007199254740993 + i,
        dateadd(minute, i, '2026-12-25T16:30:05'), dateadd(day, i, '2026-12-25'), i % 2 FROM n`)
    await run(`USE erp; EXEC('CREATE VIEW dbo.v_material AS SELECT 代码 AS code, 名称 AS name, 规格 AS spec, 单价 AS price, 条码 AS barcode, 修改时间 AS changed_at, 需求日期 AS needed_on, 禁用 AS disabled FROM dbo.物料')`)
    await run(`CREATE LOGIN erp_reader WITH PASSWORD = '${state.secret}'`)
    await run('USE erp; CREATE USER erp_reader FOR LOGIN erp_reader; GRANT SELECT ON dbo.v_material TO erp_reader; GRANT SELECT ON dbo.物料 TO erp_reader')
    const shown = (await pool.request().query(`SELECT convert(varchar(19), changed_at, 120) AS changed_at, convert(varchar(10), needed_on, 23) AS needed_on, format(price, '0.####') AS price, cast(barcode AS varchar) AS barcode, name, spec FROM erp.dbo.v_material WHERE code = 'M-0007'`)).recordset[0]
    console.log('the server shows', JSON.stringify(shown))

    await openConnections()
    await id('connector-catalog-add').click()
    await id('connector-wizard-kind-sql').click()
    await id('connector-wizard-sql-name').fill('ERP 只读')
    await id('connector-wizard-sql-type').selectOption({ label: 'SQL Server' })
    for (const [name, text] of [['host', '127.0.0.1'], ['port', '1433'], ['database', 'erp'], ['username', 'erp_reader'], ['password', state.secret]]) await id(`connector-wizard-sql-${name}`).fill(text)
    await id('connector-wizard-sql-submit').click()
    await id('connector-wizard-object').selectOption('dbo.v_material')
    const listed = await id('connector-wizard-object').locator('option').allInnerTexts()
    ok('the wizard lists the view and the table, and nothing else', listed.length === 3 && listed.some((text) => text.startsWith('dbo.v_material')) && listed.some((text) => text.startsWith('dbo.物料')), listed.join('、'))
    await id('connector-wizard-sql-submit').click()
    await id('connector-wizard').waitFor({ state: 'detached' })
    await page.locator('[data-testid^="connector-card-connection-"]').first().waitFor()
    const system = sql(`SELECT id FROM integration_external_systems WHERE name = 'ERP 只读'`)
    ok('the card says 连得上', await seen(id(`connector-card-${system}`), '连得上'))

    await id(`connector-card-read-setup-${system}`).click()
    await id('sql-object').locator('option[value="dbo.v_material"]').waitFor({ state: 'attached' })
    const names = await id('sql-object').locator('option').allInnerTexts()
    ok('a table with a Chinese name is listed as not supported', names.some((text) => text.startsWith('dbo.物料') && text.includes('暂不支持')), names.join('、'))
    const columns = ['code', 'name', 'spec', 'price', 'barcode', 'changed_at', 'needed_on', 'disabled']
    await id('sql-object').selectOption('dbo.v_material')
    for (const column of columns) await id(`sql-field-${column}`).check()
    await id('sql-key-field').selectOption('code')
    await id('sql-probe-key').fill('M-0007')
    await id('sql-probe').click()
    ok('the test read says 试读成功，读到 1 条', await seen(id('sql-probe-count'), '试读成功，读到 1 条'))
    await picture('one-row')
    await id('sql-save').click()
    await id('sql-approve').click()
    await seen(id('sql-approved'), '已批准，流程可以使用它。')
    await id('sql-close').click()

    await id(`connector-card-read-setup-${system}`).click()
    await id('sql-object').selectOption('dbo.v_material')
    for (const column of columns) await id(`sql-field-${column}`).check()
    await id('sql-mode').selectOption({ label: '读出一批' })
    await id('sql-probe').click()
    await id('sql-probe-result').waitFor()
    console.log('a batch of 120 rows:', (await id('sql-probe-result').innerText()).trim())
    await id('sql-save').click()
    await id('sql-approve').click()
    await seen(id('sql-approved'), '已批准，流程可以使用它。')
    await picture('batch')

    await openRules()
    await newRule('ERP 查一条')
    await read(action(0), 'M-0007', undefined, /ERP 只读.*单条/)
    await save('ERP 查一条')
    const text = await previewText('ERP 查一条')
    includes('the preview says 读取完成：1 行，8 列', text, '读取完成：1 行，8 列')
    await picture('preview')
    console.log('the page shows', (await page.locator('[data-steps-preview-rows]').innerText()).replace(/\s+/g, ' '))
    for (const [name, value] of Object.entries(shown)) includes(`${name} is shown as the server shows it`, text, value)
    await newRule('ERP 读一批')
    await read(action(0), null, undefined, /ERP 只读.*列表/)
    await save('ERP 读一批')
    includes('120 rows are refused as a whole', await previewText('ERP 读一批'), '数据太多，超过一次读取的上限')
    await picture('too-many')
    // Somebody holds the table in the ERP, as a long posting does.
    const held = new mssql.Transaction(pool)
    await held.begin()
    await new mssql.Request(held).query('UPDATE erp.dbo.物料 WITH (TABLOCKX) SET 规格 = 规格')
    includes('while the table is locked, the read stops waiting', await previewText('ERP 查一条'), '没有在时限内读完，已停止等待')
    await held.rollback()
    includes('and after that it reads again', await previewText('ERP 查一条'), '读取完成：1 行，8 列')
    await run(`USE erp; EXEC('ALTER VIEW dbo.v_material AS SELECT 代码 AS code, 名称 AS title FROM dbo.物料')`)
    includes('a column that is gone is said so', await previewText('ERP 查一条'), '来源里找不到选用的列，可能改过名')
    await picture('column-gone')
    await pool.close()
  },

  // 8.3: a rule on the clock, at the minute after next
  async schedule() {
    await openRules()
    const due = new Date(Date.now() + 3 * 60_000)
    await newRule('练习定时', async () => {
      await choose(field('triggerType'), 'schedule.cron')
      await choose(field('cronPreset'), 'custom')
      await input('cronExpression').fill(`${due.getMinutes()} * * * *`)
    })
    await read(action(0))
    await save('练习定时')
    if ((await card('练习定时').innerText()).includes('已停用')) await card('练习定时').locator('[data-automation-toggle]').click()
    ok('the rule says 已启用', await seen(card('练习定时'), '已启用'))
    await picture('enabled')
    const rule = await card('练习定时').getAttribute('data-automation-rule')
    const runs = () => sql(`SELECT triggered_by || ' ' || status FROM multitable_automation_executions WHERE rule_id = '${rule}' ORDER BY triggered_at`).split('\n').filter(Boolean)
    ok('it has not run yet', runs().length === 0, runs().join(', '))
    due.setSeconds(0, 0)
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, due.getTime() + 25_000 - Date.now())))
    ok('at its minute it ran once, by the schedule, and succeeded', runs().length === 1 && /^schedule success$/.test(runs()[0]), runs().join(', '))
    await card('练习定时').locator('[data-automation-logs]').filter({ hasText: '查看日志' }).click()
    const entry = page.locator('[data-log-id]')
    await entry.first().click()
    ok('its log says 读取完成：1 行，3 列', await seen(page.locator('[data-detail]'), '读取完成：1 行，3 列'))
    ok('there is one entry', (await entry.count()) === 1, String(await entry.count()))
    await picture('log')
  },

  // 7.4, step 3, and 8.4: switch 8
  async write() {
    const column = (name) => sql(`SELECT id FROM meta_fields WHERE sheet_id = '${SHEET}' AND name = '${name}'`)
    const [number, title, amount, note] = ['图号', '名称', '总用量', '备注'].map(column)
    await page.goto(`${SITE}/multitable/${SHEET}/${VIEW}`)
    await page.locator('[data-testid="toolbar-add-manual-row"], [data-testid="grid-footer-add-manual-row"]').filter({ hasText: '新增人工补充行' }).first().click()
    const dialog = id('manual-row-dialog')
    const fill = (name, text) => dialog.locator(`[data-manual-row-field="${name}"] input`).fill(text)
    for (const [name, text] of [[number, 'SYN-A-1000'], [title, '练习件'], [amount, '1']]) await fill(name, text)
    await picture('new-row')
    await dialog.locator('[data-action="manual-row-dialog-submit"]').click()
    await dialog.waitFor({ state: 'hidden' })
    const row = () => JSON.parse(sql(`SELECT json_build_object('id', id, 'version', version, 'data', data) FROM meta_records WHERE sheet_id = '${SHEET}' AND data ->> '${number}' = 'SYN-A-1000'`))
    const before = row()
    const rest = others(before.id)
    ok('the new row is there', before.data[title] === '练习件')

    await openRules()
    await newRule('练习写回')
    await choose(field('callConnectionRead', action(0)), /练习库|dn_pdm_partlibraryinfo/)
    ok('the read step has 预览时用点选的那一行', await seen(page.locator('[data-field="callConnectionRowInput"]'), '预览时用点选的那一行'))
    await page.locator('[data-field="callConnectionRowAdd"]').filter({ hasText: '加一列' }).click()
    await input('callConnectionRowName').fill('code')
    await choose(field('callConnectionRowField'), number)
    await choose(field('callConnectionKeyMode'), 'row')
    if (await field('callConnectionKeyRow').count()) await choose(field('callConnectionKeyRow'), /code/)
    await page.locator('[data-field="callConnectionWriteBackAdd"]').filter({ hasText: '加一个要写的字段' }).click()
    await choose(field('callConnectionWriteBackColumn'), 'material')
    let offered = []
    await choose(field('callConnectionWriteBackField'), note, async () => {
      await page.locator(`.el-select-dropdown__item[data-value="${note}"]:visible`).waitFor()
      offered = await page.locator('.el-select-dropdown__item:visible').allInnerTexts()
    })
    ok('columns that people keep are offered, those of PLM are not', offered.some((text) => text.includes('备注')) && !offered.some((text) => /^(图号|名称|材料|总用量|单层用量)$/.test(text.trim())), offered.join('、'))
    await save('练习写回')

    await page.locator('[data-steps-preview-rule]').selectOption({ label: '练习写回' })
    await page.locator('[data-steps-preview-search]').fill('SYN-A-1000')
    await page.locator('[data-steps-preview-search]').press('Enter')
    await page.locator(`[data-steps-preview-record] option[value="${before.id}"]`).waitFor({ state: 'attached' })
    await page.locator('[data-steps-preview-record]').selectOption(before.id)
    await page.locator('[data-steps-preview-run]').click()
    ok('the preview says 读取完成：1 行，3 列', await seen(page.locator('[data-steps-preview-step]'), '读取完成：1 行，3 列'))
    const offer = await page.locator('[data-steps-preview-write]').innerText()
    ok('写回这一行 lists 现在的值 and 写入后', ['写回这一行', '现在的值', '写入后', '备注', 'SYN-MAT-STEEL'].every((words) => offer.includes(words)), offer)
    ok('nothing is written before that', row().version === before.version)
    await picture('write-offer')
    await page.locator('[data-steps-preview-confirm]').filter({ hasText: '确认写入' }).click()
    ok('已写入这一行。', await seen(page.locator('[data-steps-preview-written]'), '已写入这一行。'))
    const after = row()
    const changed = Object.keys(after.data).filter((name) => JSON.stringify(after.data[name]) !== JSON.stringify(before.data[name]))
    ok('only 备注 has changed', changed.length === 1 && changed[0] === note && after.data[note] === 'SYN-MAT-STEEL', JSON.stringify(changed))
    ok('A12: no other row has changed', others(before.id) === rest, rest)
    await picture('written')

    await page.goto(`${SITE}/multitable/${SHEET}/${VIEW}?recordId=${before.id}`)
    await page.getByRole('tab', { name: '历史' }).click()
    ok('the history of the row has the change', await seen(page.locator('[data-test="history-field-diff"]'), 'SYN-MAT-STEEL'))
    await picture('history')
  },

  async off() {
    await openRules()
    await page.locator('[data-steps-preview-rule]').selectOption({ label: '练习写回' })
    await page.locator('[data-steps-preview-search]').fill('SYN-A-1000')
    await page.locator('[data-steps-preview-search]').press('Enter')
    const option = page.locator('[data-steps-preview-record] option').filter({ hasText: 'SYN-A-1000' }).first()
    await option.waitFor({ state: 'attached' })
    await page.locator('[data-steps-preview-record]').selectOption(await option.getAttribute('value'))
    const before = others()
    await page.locator('[data-steps-preview-run]').click()
    ok('A14: the preview still reads', await seen(page.locator('[data-steps-preview-step]'), '读取完成：1 行，3 列'))
    await page.waitForTimeout(1000)
    ok('A14: writing is not offered any more', (await page.locator('[data-steps-preview-confirm]').count()) === 0)
    ok('A14: nothing has changed', others() === before)
    await picture('off')
  },

  // the ends of 7.4 and of 8.4: what was made to practise goes away again; the practice database itself is dropped outside
  async clean() {
    const left = () => sql(`SELECT r.id FROM meta_records r JOIN meta_fields f ON f.sheet_id = r.sheet_id AND f.name = '图号' WHERE r.sheet_id = '${SHEET}' AND r.data ->> f.id = 'SYN-A-1000'`)
    await page.goto(`${SITE}/multitable/${SHEET}/${VIEW}?recordId=${left()}`)
    await id('record-inspector-menu').click()
    await picture('menu-of-the-row')
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    await id('record-inspector-menu').waitFor({ state: 'hidden' })
    ok('the row of the test can be deleted', left() === '', left())

    await openRules()
    const count = () => Number(sql(`SELECT count(*) FROM automation_rules WHERE sheet_id = '${SHEET}'`))
    await page.locator('[data-automation-rule]').first().waitFor()
    const rules = count()
    for (let more = rules; more > 0; more--) {
      await page.locator('[data-automation-rule]').first().locator('[data-automation-delete]').click()
      if (more === rules) await picture('delete-a-rule')
      await page.locator('.el-message-box:visible').getByRole('button', { name: '删除', exact: true }).click()
      await page.waitForFunction((left) => document.querySelectorAll('[data-automation-rule]').length === left, more - 1)
      await page.locator('.el-overlay-message-box').last().waitFor({ state: 'hidden' })
    }
    ok(`the rules made to practise are gone, ${rules} of them`, rules > 0 && count() === 0, String(count()))

    await openConnections()
    const { system, box } = await theCard()
    await id(`connector-card-disable-${system}`).click()
    ok('the connection 练习库 is disabled', await seen(box, '已停用'))
    console.log(`the questions before that: ${asked.join(' | ')}`)
    await picture('disabled')
  },
}

try {
  await walks[part]()
  ok('no page error and no answer of 500 or more', trouble.length === 0, trouble.join('; '))
  console.log(`THE PAGES WORK AS WRITTEN (${part})`)
} catch (error) {
  let open = 0
  for (const context of browser.contexts()) for (const one of context.pages()) {
    await one.screenshot({ path: `${shots}/${part}-failed-${++open}.png` }).catch(() => {})
    console.log(`---- page ${open}: ${one.url()}\n${(await one.locator('body').innerText().catch(() => '')).slice(0, 4000)}`)
  }
  console.log(`trouble so far: ${trouble.join('; ') || 'none'}`)
  throw error
} finally {
  await browser.close()
  server.close()
  server.closeAllConnections()
}
