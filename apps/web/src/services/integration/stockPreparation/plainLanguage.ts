// BOM备料 工作台 — 人话层 / THE PLAIN-LANGUAGE LAYER.
//
// WHY THIS FILE EXISTS. The workbench shipped speaking to the people who BUILT it: the install page
// led with `plm_stock_preparation_confirmation_decision`, `ext-columns-written-human-band-untouched`,
// `installerMayModify=false` and raw route paths, and the queues rendered their server enums
// (`keep_multiple_rows`, `pending_confirm`, `missing_child_bom`) as the primary content. Owner's
// verdict on the live deployment: 「这些字都太工程化,就算那些实施人员都看不懂」.
//
// ONE PAGE, THREE READERS. The install page in particular was serving three audiences at once —
// the customer admin ("what will be installed, what am I confirming, did it work?"), the implementer
// ("which step failed and how do I fix it"), and us ("full technical state") — and only the third
// was served. This module is the first reader's half.
//
// THE RULE, and the one thing to keep in mind when editing this file:
//
//   PLAIN LANGUAGE IS THE DEFAULT; THE TECHNICAL DETAIL IS DEMOTED, NEVER DELETED.
//
// Every identifier this module translates STILL renders — inside the `技术详情(排障用)` disclosure
// (StockPrepTechnicalDetails.vue) that each panel now carries. An objectId, an env var NAME, a route
// path, a blocker code, a `fix.run` line: those are things a person COPIES in order to act, so they
// stay verbatim. What changes is which of the two a reader meets first.
//
// TRANSLATE MEANING, NEVER MECHANISM-BY-NAME. `k3ExternalWrite permanently_disabled` does not become
// "K3 外部写入 永久禁用" (that is the same sentence with the same problem); it becomes
// 「不向 K3 写入任何数据(永久,不可开启)」 — what it means for the reader's system.
//
// EVERY LOOKUP FAILS SOFT. Each function returns `null` for a key it does not know, and every caller
// falls back to the served text / raw token. A vocabulary added server-side therefore degrades to
// today's behaviour (the technical token, shown as before) instead of blanking a cell — the same
// posture installPlan.ts takes toward a manifest section its backend predates.
//
// VALUES-FREE. This module is a static table of constants. It holds no customer value, reads no
// response, and cannot introduce one: every string below is authored here and committed.
import { STOCK_PREP_KEPT_ROWS_COPY } from './confirmationOutcomeCopy'

/** One bilingual string. The views' own `bi(zh, en)` picks the side; this module never reads locale. */
export interface StockPrepPlainText {
  zh: string
  en: string
}

/** A translated identifier: what it means, and (where there is one) what to do about it. */
export interface StockPrepPlainEntry extends StockPrepPlainText {
  /** The next action a reader can take. Present only where there genuinely is one. */
  zhNext?: string
  enNext?: string
}

function lookup<T>(map: Record<string, T>, key: string | null | undefined): T | null {
  if (typeof key !== 'string' || key.length === 0) return null
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null
}

// ---------------------------------------------------------------------------
// The disclosure itself
// ---------------------------------------------------------------------------

/**
 * The label every 技术详情 disclosure carries. ONE constant, so the surface cannot end up with four
 * different names for the same affordance — a reader who learns to look for it on the install page
 * finds the identical words on the exception queue.
 */
export const STOCK_PREP_TECHNICAL_DETAILS_LABEL: StockPrepPlainText = Object.freeze({
  zh: '技术详情(排障用)',
  en: 'Technical details (for troubleshooting)',
})

// ---------------------------------------------------------------------------
// Install-run outcomes — 装好了吗?
// ---------------------------------------------------------------------------

/**
 * OK / SKIP / FAIL in words, so a person can answer 「装好了吗?」 without reading a code.
 *
 * SKIP is the one that most needed saying: it is human work still outstanding, NOT a broken install,
 * and the old `SKIP` badge said neither. It keeps the amber of the existing colour system; the
 * REASON that follows it (why this step was skipped, and whether that is a problem) is rendered with
 * the same weight as an OK line and must never be dropped.
 */
export const STOCK_PREP_STEP_OUTCOME: Record<string, StockPrepPlainText> = Object.freeze({
  ok: Object.freeze({ zh: '成功', en: 'Done' }),
  skip: Object.freeze({ zh: '跳过', en: 'Skipped' }),
  fail: Object.freeze({ zh: '失败', en: 'Failed' }),
  pending: Object.freeze({ zh: '待运行', en: 'Not run yet' }),
  // A write whose answer was lost: it may have been done, so it is neither 成功 nor 失败.
  unconfirmed: Object.freeze({ zh: '待核对', en: 'To be checked' }),
})

export function stockPrepStepOutcomeText(status: string): StockPrepPlainText {
  return lookup(STOCK_PREP_STEP_OUTCOME, status) ?? STOCK_PREP_STEP_OUTCOME.pending
}

// ---------------------------------------------------------------------------
// Permission codes — 谁能做什么
// ---------------------------------------------------------------------------

/**
 * The codes, led by WHAT THE HOLDER CAN DO rather than by the code. The code itself stays
 * visible next to the sentence — it is what an implementer greps for and what an admin types into
 * the role editor — but it is no longer the whole of what the page says.
 */
export const STOCK_PREP_PERMISSION_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  'stock-prep:read': Object.freeze({
    zh: '查看备料数据',
    en: 'View stock-preparation data',
    zhNext: '能打开备料工作台、看待确认清单和进度,不能修改任何内容。',
    enNext: 'Can open the workbench and read the pending list and progress; changes nothing.',
  }),
  'stock-prep:operate': Object.freeze({
    zh: '填写数据 / 做确认',
    en: 'Enter data and confirm',
    zhNext: '能对冲突做出决定并填写确认的值 —— 日常干活的人用这一个。',
    enNext: 'Can decide a conflict and fill in the confirmed value — this is the day-to-day one.',
  }),
  'stock-prep:admin': Object.freeze({
    zh: '管理表结构 / 安装应用',
    en: 'Manage tables and install the app',
    zhNext: '能打开安装页、看默认配置与体检结果。建表本身仍需平台管理员。',
    enNext: 'Can open the install page and read the defaults and the health check. Creating the tables themselves still needs a platform admin.',
  }),
  // R-33 (2026-10-08): the 拉取人员. Pulling left the operate tier; this is the code that carries it.
  'stock-prep:pull': Object.freeze({
    zh: '从PLM拉取数据(拉取人员)',
    en: 'Pull data from PLM (pull operator)',
    zhNext: '能对项目做试算、写入、对账;要和「查看」「填写数据 / 做确认」一起授予才生效。一线不再拉取,需要时请联系拉取人员。',
    enNext: 'Can dry-run, apply and reconcile a project. Only effective together with the view and the enter-and-confirm codes. The floor no longer pulls; it contacts a pull operator instead.',
  }),
})

export function stockPrepPermissionPlain(code: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_PERMISSION_PLAIN, code)
}

/**
 * What 「零自动持有」 means for the person reading it: nobody holds these yet, and that is the
 * install behaving correctly rather than a step that failed.
 */
export const STOCK_PREP_NO_AUTOMATIC_HOLDERS: StockPrepPlainEntry = Object.freeze({
  zh: '安装后暂无人持有这些权限,需要管理员在角色里逐个分配。',
  en: 'After installing, nobody holds any of them — an admin assigns each one in the role editor.',
  zhNext: '这是有意的:安装不会把任何现有角色悄悄变成备料角色。',
  enNext: 'That is deliberate: installing never turns an existing role into a stock-preparation role behind your back.',
})

// ---------------------------------------------------------------------------
// Managed tables
// ---------------------------------------------------------------------------

/** Keyed by the manifest object `id` (not the objectId — that is the technical handle). */
export const STOCK_PREP_OBJECT_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  confirmationDecisionLedger: Object.freeze({
    zh: '备料确认账本',
    en: 'Confirmation ledger',
    zhNext: '记录每一条需要人工拿主意的冲突:谁在什么时候定的、定成了什么。',
    enNext: 'Records every conflict a person had to decide: who decided, when, and what they decided.',
  }),
  sandboxTarget: Object.freeze({
    zh: '备料试运行表',
    en: 'Trial-run table',
    zhNext: '先在这张表上跑一遍,确认结果对了再谈正式表 —— 装错了只影响这一张。',
    enNext: 'The run happens here first; only once the result looks right does anything else come into it — a mistake stays inside this one table.',
  }),
})

export function stockPrepObjectPlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_OBJECT_PLAIN, id)
}

// ---------------------------------------------------------------------------
// The four fences — 系统绝对不会做的事
// ---------------------------------------------------------------------------

/**
 * §14's 「只展示,无开关」 posture entries. The old page printed `k3ExternalWrite
 * permanently_disabled` and left the reader to work out that this is a PROMISE, not a fault.
 *
 * These sentences all say the same structural thing on purpose — "the system does not do X" — because
 * that is the reassurance a customer admin is actually looking for on an install page.
 */
export const STOCK_PREP_POSTURE_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  productionApply: Object.freeze({
    zh: '不向正式表写入数据',
    en: 'Writes nothing to your production tables',
    zhNext: '当前部署没有开正式写入,只在试运行表里操作。',
    enNext: 'This deployment has production writes closed; everything happens in the trial-run table.',
  }),
  k3ExternalWrite: Object.freeze({
    zh: '不向 K3 写入任何数据(永久,不可开启)',
    en: 'Never writes anything into K3 (permanent, cannot be switched on)',
    zhNext: '可以拿 K3 的数据做对照,但一个字也不会写回去。',
    enNext: 'K3 data can be read for comparison; not one field is ever written back.',
  }),
  b2aTrialRegistry: Object.freeze({
    zh: '限定只能读取登记过的来源',
    en: 'Only registered sources may be read',
    zhNext: '平时不启用。要启用由负责人单独决定,安装过程碰不到它。',
    enNext: 'Normally not in use. Turning it on is a separate decision by the owner; installing never touches it.',
  }),
  outboundHttpWrite: Object.freeze({
    zh: '不向外部系统发送数据',
    en: 'Sends no data to any outside system',
    zhNext: '没有配置任何外发目标,这是正确状态,不是漏配。',
    enNext: 'No outbound target is configured — that is the correct state, not a missing setting.',
  }),
  carryTargetBinding: Object.freeze({
    zh: '目标表绑定的两半是否指向同一张表',
    en: 'Whether both halves of the target binding name the same table',
    zhNext: '体检里写着"不一致",本身不是故障——手工绑定的表是允许的;会不会拦住操作,看体检列出的问题。两半指向不同的表通常是改配置时手滑,所以摆出来看一眼。',
    enNext: '“They differ” in the health check is not a fault by itself — a hand-bound table is allowed; the problems it lists say whether anything is refused. It is shown because two halves naming different tables is usually a slip while editing the config.',
  }),
})

export function stockPrepPosturePlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_POSTURE_PLAIN, id)
}

/**
 * `installerMayModify=false` in words. The old page rendered the assignment itself, which reads as
 * debug output; what it MEANS is a promise about the install run.
 */
export const STOCK_PREP_INSTALLER_MAY_NOT_MODIFY: StockPrepPlainText = Object.freeze({
  zh: '安装过程不会改动上面这些设置 —— 本页也没有开关可改。',
  en: 'Installing changes none of the settings above — and this page has no switch to change them with.',
})

export const STOCK_PREP_INSTALLER_MAY_MODIFY_WARNING: StockPrepPlainText = Object.freeze({
  zh: '读到的清单声称安装过程可以改动这些设置 —— 这与设计不符,请先联系我们再安装。',
  en: 'The manifest we read claims the installer may change these settings — that contradicts the design; talk to us before installing.',
})

// ---------------------------------------------------------------------------
// Deployment-data config surfaces
// ---------------------------------------------------------------------------

export const STOCK_PREP_CONFIG_SURFACE_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  customerPack: Object.freeze({
    zh: '这套部署要装哪些列',
    en: 'Which columns this deployment installs',
    zhNext: '每家客户的列不一样,所以这份清单放在部署机上,不随程序发布。没配 = 一列都不装。',
    enNext: 'Every customer needs different columns, so the list lives on the deployment machine rather than in the release. Not configured means no column is installed at all.',
  }),
  extFieldMapping: Object.freeze({
    zh: '源系统的字段对应到哪一列',
    en: 'Which source field lands in which column',
    zhNext: '同样按客户放在部署机上。没对应上的字段不会被写入。',
    enNext: 'Also per-customer, also on the deployment machine. A field with no match is simply not written.',
  }),
  sandboxWriteAuthorization: Object.freeze({
    zh: '允许写入的试运行表清单',
    en: 'Which trial-run tables may be written',
    zhNext: '不在清单里的表写不进去 —— 装列会成功,写数据会被拦下。',
    enNext: 'A table not on the list cannot be written: installing columns still succeeds, writing rows is refused.',
  }),
})

export function stockPrepConfigSurfacePlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_CONFIG_SURFACE_PLAIN, id)
}

/** What "部署期数据 · 永不入库" is telling the reader. */
export const STOCK_PREP_DEPLOYMENT_DATA_TAG: StockPrepPlainText = Object.freeze({
  zh: '装在服务器上,不存进本系统',
  en: 'Set on the server, never stored in this system',
})

// ---------------------------------------------------------------------------
// Acceptance criteria — 怎么算装成功了
// ---------------------------------------------------------------------------

export const STOCK_PREP_ACCEPTANCE_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  'ext-columns-written-human-band-untouched': Object.freeze({
    zh: '从 PLM 拉来的列有值,您手工填写的内容一个字没变',
    en: 'The columns pulled from PLM have values, and nothing you typed by hand has changed',
  }),
  'second-refresh-all-skip': Object.freeze({
    zh: '同样的数据再同步一次,不会重复写入',
    en: 'Syncing the same data a second time writes nothing again',
  }),
})

export function stockPrepAcceptancePlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_ACCEPTANCE_PLAIN, id)
}

// ---------------------------------------------------------------------------
// Preflight blockers — 哪里卡住了,下一步做什么
// ---------------------------------------------------------------------------

/**
 * The codes from `PREFLIGHT_BLOCKER_CODES` (plugin-integration-core/lib/
 * stock-preparation-preflight.cjs). Each carries WHAT is missing and WHAT TO DO — the code and the
 * route's own paste-able `fix.run` line still render, verbatim, in the disclosure beside it.
 */
export const STOCK_PREP_BLOCKER_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY: Object.freeze({
    zh: '确认账本这张表还没建好',
    en: 'The confirmation ledger table is not in place yet',
    zhNext: '点下面的「开始安装」就会建 —— 这一条会自己消失。',
    enNext: 'Start install below creates it — this one clears itself.',
  }),
  STOCK_PREP_CUSTOMER_PACK_NOT_CONFIGURED: Object.freeze({
    zh: '还没告诉系统这套部署要装哪些列',
    en: 'Nobody has told the system which columns this deployment installs',
    zhNext: '需要在部署机上放好客户列清单文件并指向它,本页没有、也不应该有输入框。',
    enNext: 'The column list has to be placed on the deployment machine and pointed at. This page has no field for it and must never grow one.',
  }),
  STOCK_PREP_PACK_TARGET_MISSING: Object.freeze({
    zh: '列清单里没写要装到哪张表',
    en: 'The column list does not say which table to install into',
    zhNext: '请补上目标表,再重新预检。',
    enNext: 'Add the target table to the list, then re-run the check.',
  }),
  STOCK_PREP_PACK_TARGET_INCOMPLETE: Object.freeze({
    zh: '目标表存在,但还缺列',
    en: 'The target table exists but is missing columns',
    zhNext: '点「开始安装」补齐;重复运行是安全的。',
    enNext: 'Start install fills them in; running it again is safe.',
  }),
  STOCK_PREP_EXT_FIELD_MAPPING_NOT_CONFIGURED: Object.freeze({
    zh: '还没说明附加列的内容从源系统的哪个字段取',
    en: 'Nothing says which source fields fill the additional columns',
    zhNext: '同样是部署机上的一份文件。没有它照样能拉取数据,只是要靠它取值的附加列会空着。',
    enNext: 'Another file on the deployment machine. Data can be pulled without it; only the additional columns that take their value through it stay empty.',
  }),
  STOCK_PREP_SANDBOX_MODE_NOT_ENABLED: Object.freeze({
    zh: '试运行模式没打开',
    en: 'Trial-run mode is not switched on',
    zhNext: '在部署机上打开后重新预检。',
    enNext: 'Switch it on at the deployment machine, then re-run the check.',
  }),
  STOCK_PREP_SANDBOX_ALLOWLIST_MISSING_TARGET: Object.freeze({
    zh: '目标表不在允许写入的清单里',
    en: 'The target table is not on the list of tables that may be written',
    zhNext: '把这张表加进允许清单 —— 否则列装得上,数据写不进。',
    enNext: 'Add the table to the allowlist, or the columns install but no row can be written.',
  }),
  // Neither is reported on a site with one table per project, as long as the binding names the table of the column list.
  STOCK_PREP_CARRY_TARGET_NOT_OWNED: Object.freeze({
    zh: '系统没法确认服务器上绑定的备料主表属于您的工厂',
    en: 'The system cannot confirm that the stock-preparation table bound on the server belongs to your factory',
    zhNext: '所有项目共用这张主表时,结转、导出和通知下一步都会被拒绝。每个项目有自己的备料表时,这一条不影响这三项,但新建项目表和写入数据可能失败,新表也可能缺少客户自己的列。拉取不做这项检查,已有数据没有变化。请让部署人员核对服务器上备料主表的绑定,在本页点「开始安装」解决不了。',
    enNext: 'Where all projects share this table, carry-over, export and notifying the next person are refused. Where every project has its own sheet this does not affect these three, but creating a project sheet or writing to it may fail, and a new sheet may lack the customer’s own columns. A pull does not make this check, and existing data has not changed. Ask the people who run the server to check the table binding there — “Start install” on this page cannot fix it.',
  }),
  STOCK_PREP_CARRY_TARGET_HUMAN_FIELDS_UNBOUND: Object.freeze({
    zh: '有些人工填写的列,在服务器的配置里没有对应到备料主表',
    en: 'Some columns that people fill in are not matched to the stock-preparation table in the server configuration',
    zhNext: '拉取照常进行,已有数据没有变化。所有项目共用这张主表时,零件换了位置、变成新的一行,这些列里填好的内容就带不过去,结转也会被拒绝;每个项目有自己的备料表时不受影响。请先让部署人员在服务器的配置里补全这些列。',
    enNext: 'Pulls still run and existing data has not changed. Where all projects share this table, a part that moves and becomes a new row leaves behind what was filled into these columns, and carrying it over is refused; projects with their own sheets are not affected. Ask the people who run the server to add these columns to the configuration first.',
  }),
})

export function stockPrepBlockerPlain(code: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_BLOCKER_PLAIN, code)
}

// ---------------------------------------------------------------------------
// 源就绪预检 — the SOURCE side
//
// A separate register from the deployment blockers above, because the reader's next action is a
// different KIND of action. A deployment blocker is fixed on our machine, by us, usually by pressing
// the install button. A source blocker is a fact about the customer's system: the next line has to
// tell an implementer what to check over there, or who to ask, and must never pretend a button here
// will fix it.
//
// The sentence that earns this whole feature is `topology_mismatch`. Before it existed, that
// condition was invisible: the run "succeeded" and produced zero rows, and finding out why took a day
// of reading someone else's schema. It now says the thing out loud, in the words a person uses.
// ---------------------------------------------------------------------------

export const STOCK_PREP_SOURCE_BLOCKER_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  source_unreachable: Object.freeze({
    zh: '连不上对方的系统',
    en: 'The customer system cannot be reached',
    zhNext: '先确认网络、地址和账号能通 —— 这一步之前的所有判断都不作数。',
    enNext: 'Check the network, the address and the account first — nothing below this line means anything until it answers.',
  }),
  entry_table_missing: Object.freeze({
    zh: '找项目编号的那张表不在对方库里',
    en: 'The table project numbers are looked up in is not in that database',
    zhNext: '要么连错了库,要么这家的表名不一样。把下面「技术详情」里的表名拿给对方确认。',
    enNext: 'Either this is the wrong database, or this customer names that table differently. Take the table name from the technical details below and confirm it with them.',
  }),
  no_project_numbers: Object.freeze({
    zh: '表在,但里面一个项目编号都没有',
    en: 'The table is there, but it holds no project numbers at all',
    zhNext: '多半是连到了空的测试库。换成有数据的那套再试 —— 继续往下做只会白做。',
    enNext: 'This is usually an empty test database. Point at the populated one and re-run; going further would waste the afternoon.',
  }),
  bom_position_identities_unverified: Object.freeze({
    zh: 'BOM 样本无法区分安装位置',
    en: 'The BOM sample could not verify distinct mounting positions',
    zhNext: '核对只读明细中的关系行 ID 和关系配置 ID。样本需要包含明细，每行两项都有值，同一 BOM 下各自唯一。',
    enNext: 'Check the relationship ID and configuration ID in the read-only BOM details. The sample needs rows with both values, each unique within its BOM.',
  }),
  no_bom_rows: Object.freeze({
    zh: 'BOM 表是空的',
    en: 'The BOM tables are empty',
    zhNext: '同上:确认连的是不是那套真正在用的库。',
    enNext: 'Same as above: confirm this is the database they actually work in.',
  }),
  no_bom_bridge: Object.freeze({
    zh: '没找到从项目到 BOM 的那条路',
    en: 'No path from a project to its BOM was found',
    zhNext: '两种已知走法(订单模块 / 设计BOM)都没有数据。需要对方告诉我们他们的 BOM 挂在哪张表上。',
    enNext: 'Neither known route — the order module or the design BOM — carries any lines. We need them to tell us which table their BOM hangs off.',
  }),
  // The finding that came out of measuring the real customer PLM: the BIGGEST BOM table is not
  // necessarily the production one. Naming a winner on row count alone handed back the wrong table.
  bom_store_signals_conflict: Object.freeze({
    zh: '有两张表都像是放 BOM 的,几条线索指向不同的那一张 —— 系统不替你选',
    en: 'Two tables both look like the BOM store and the evidence points different ways — the system will not choose',
    zhNext: '下面列了每条线索各指向哪张表:「字段字典的声明」和「数量列的存放形态」是强线索,「行数多少」只能当参考 —— 行数最多的那张,不一定是生产在用的那张(设计稿、历史数据都会很大)。请对方确认他们的备料实际读哪一张,再按那张配置。',
    enNext: 'Below, each piece of evidence and the table it points at. The field dictionary’s declaration and the shape of the quantity column are the strong ones; row count is only a hint — the biggest table is often not the live one (design drafts and history are bulky). Ask them which table their own 备料 reads, and configure that one.',
  }),
  bridge_ambiguous: Object.freeze({
    zh: '两条路都有数据,数量也接近,系统不替你猜',
    en: 'Both routes carry data in comparable amounts, and the system will not guess between them',
    zhNext: '请对方确认业务上以哪一条为准,再按那条配置。',
    enNext: 'Ask them which one the business treats as authoritative, then configure that one.',
  }),
  // Deliberately a SEPARATE sentence from bridge_ambiguous. "We compared them and they came out
  // close" and "both are bigger than we looked" are different facts with different ways out, and an
  // operator who cannot tell them apart is stuck at a permanent blocker with no next step.
  bridge_undecidable_at_cap: Object.freeze({
    zh: '两条路都装满了抽样上限,光看抽样分不出哪条是主的',
    en: 'Both routes are full past the sample limit, so a sample cannot tell which one is the main one',
    zhNext: '预检每张表只抽读一小页(不会去全表扫描对方的库)。请对方确认业务上以哪一条为准,然后在下面直接指定 —— 指定之后本页会照那条继续检查,并且会一直标明「这条是人指定的,不是测出来的」。',
    enNext: 'The check reads only one small page per table — it will not scan their database. Ask them which route the business treats as authoritative and declare it below; the check then continues against that one, and the report keeps saying it was declared rather than measured.',
  }),
  declared_bridge_contradicts_measurement: Object.freeze({
    zh: '你指定的那条路,和实测出来的对不上',
    en: 'The route you declared is not the one the data shows',
    zhNext: '实测是有数据支撑的,所以这里以实测为准、不采纳指定。要么指定改成实测那条,要么先跟对方核对 —— 很可能是连错了库。',
    enNext: 'The measurement has data behind it, so it stands and the declaration is not applied. Either declare the measured route instead, or check with them first — this is often a sign of the wrong database.',
  }),
  // PRE-EXISTING GAP, found by the register-completeness guard this PR adds rather than by a
  // reviewer: the folder-tree root-discovery axis shipped a blocker with no plain-language line, so
  // an implementer who declared `project-subtree` against BOM heads that carry no folder-node column
  // met a bare English code.
  declared_subtree_contradicts_measurement: Object.freeze({
    zh: '你指定了「按项目目录树找根」,但这家的 BOM 头上没有(或没人填)目录节点那一列',
    en: 'You declared folder-tree root discovery, but this source’s BOM heads carry no folder-node column — or nothing populates it',
    zhNext: '下面写了看的是哪张表、哪一列、抽样里有几行填了。要么撤掉这个指定,要么请对方确认他们的 BOM 到底怎么挂到项目目录上。',
    enNext: 'Below it says which table and column were inspected and how many sampled rows populate it. Either withdraw the declaration, or ask them how their BOM actually hangs off the project folder tree.',
  }),
  topology_mismatch: Object.freeze({
    zh: '配置走的路,和这家实际的形状对不上 —— 照现在配置跑,会拉到 0 行',
    en: 'The configured route does not match this source’s actual shape — as configured, the run will return 0 rows',
    zhNext: '下面写了配置走哪条、实测是哪条。把读取配置改到实测那条上,再预检一次。',
    enNext: 'Below it says which route is configured and which one was measured. Point the read configuration at the measured one and check again.',
  }),
  // NOT a fact about the customer's system — the one blocker in this register that is about OUR
  // binding. A source can pass every check above and still be readable by exactly one person, which
  // is what "一线自助拉取" quietly stopped being true of. Said out loud, with the fix.
  pull_principal_delegation_unavailable: Object.freeze({
    zh: '这条数据源目前只有「当初绑定它的那个人」能拉 —— 一线和定时任务会 400',
    en: 'Only the person who originally bound this connection can pull through it — everyone else gets a 400',
    zhNext: '请由当初绑定该连接的管理员在外接系统页重新保存一次绑定;修好后 checks.pullDelegation 应为 available。',
    enNext: 'Ask the administrator who originally bound this connection to re-save the binding on the external systems page; once fixed, checks.pullDelegation should read available.',
  }),
})

export function stockPrepSourceBlockerPlain(code: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_SOURCE_BLOCKER_PLAIN, code)
}

/** Warnings: worth saying, never a reason to stop. */
export const STOCK_PREP_SOURCE_WARNING_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  no_preset_match: Object.freeze({
    zh: '这套库的表名不像我们已知的任何一家',
    en: 'These table names do not look like any vendor we already know',
    zhNext: '不影响继续 —— 只是没有现成的字段字典可以套,配置要多问几句。',
    enNext: 'Not a blocker — it only means there is no ready-made field dictionary to lean on, so configuration takes a few more questions.',
  }),
  preset_ambiguous: Object.freeze({
    zh: '这套库同时像好几家,系统不替你选',
    en: 'This database resembles more than one known vendor, and the system will not choose',
    zhNext: '按实际情况人工指定用哪一份字段字典。',
    enNext: 'Name the field dictionary to use, by hand.',
  }),
  quantity_field_mismatch: Object.freeze({
    zh: '数量列配错了位置',
    en: 'The quantity column is configured in the wrong slot',
    zhNext: '实测出来的那一列写在下面。照着改,否则数量会整列是空的。',
    enNext: 'The measured column is named below. Change it to that, or the quantity column comes through empty.',
  }),
  quantity_field_unresolved: Object.freeze({
    zh: '没能确定数量存在哪一列',
    en: 'Could not determine which column holds the quantity',
    zhNext: '需要对方指认。拉数据本身还能跑,但数量列大概率是空的。',
    enNext: 'They need to point it out. The pull still runs, but the quantity column will most likely be empty.',
  }),
  quantity_field_ambiguous: Object.freeze({
    zh: '有好几列都像数量(比如数量和重量都是数字),系统不替你选',
    en: 'Several columns all look like the quantity (quantity and weight are both numeric), and the system will not choose',
    zhNext: '候选列在下面列着。对方的字段字典读不到时,只能请他们指认哪一列是数量 —— 这里宁可说不知道,也不会挑一列写进去。',
    enNext: 'The candidates are listed below. With their field dictionary unreadable, they have to say which one is the quantity — this check would rather say it does not know than name one.',
  }),
  quantity_field_undetectable_on_this_carrier: Object.freeze({
    zh: '这张表根本没有数量列 —— 它的字段是塞在一个文本字段里的 JSON',
    en: 'This table has no quantity column at all — its fields are packed as JSON inside one text column',
    zhNext: '字段确实在(下面列了认出来的那几个槽名),只是现在的读取方式只会读「列」,读不到 JSON 里面。要用这张表就得先决定怎么解这个 JSON;这不是「没有数量」。',
    enNext: 'The fields are there (the slot names recognised are listed below) — but the current read addresses COLUMNS and cannot see inside JSON. Using this table means deciding how to unpack that blob first. This is not the same as "no quantity".',
  }),
  bridge_declared_not_measured: Object.freeze({
    zh: '这次的「走哪条路」是人指定的,不是测出来的',
    en: 'The route in this report was declared by a person, not measured',
    zhNext: '抽样分不出来时这是正常做法。但请记住:下面所有基于这条路的判断,都建立在这个指定正确的前提上。',
    enNext: 'That is the right move when the sample cannot decide. Just remember every finding below that depends on the route rests on the declaration being right.',
  }),
  quantity_readings_disagree: Object.freeze({
    zh: '两种判法给出了不同的数量列',
    en: 'The two readings disagree about which column holds the quantity',
    zhNext: '一种是读对方自己的字段字典,一种是看哪一列全是数字。两者不一致时以对方确认为准。',
    enNext: 'One reads their own field dictionary; the other looks for the column that is numeric throughout. When they disagree, their answer wins.',
  }),
  node_type_column_absent: Object.freeze({
    zh: '这套库没有「节点类型」这一列',
    en: 'This database has no node-type column',
    zhNext: '不影响判断 —— 只是「有几个是项目节点」这句话这次算不出来。',
    enNext: 'Harmless — it only means "how many of these are project nodes" could not be counted this time.',
  }),
  dictionary_unreadable: Object.freeze({
    zh: '对方的字段字典表读不到',
    en: 'Their field-dictionary table could not be read',
    zhNext: '可能是没授权。系统改用「看哪一列全是数字」来判断,准确度略低。',
    enNext: 'Possibly not granted. The system falls back to finding the column that is numeric throughout, which is slightly less certain.',
  }),
})

export function stockPrepSourceWarningPlain(code: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_SOURCE_WARNING_PLAIN, code)
}

/** The lines the panel leads with, and the words for each verdict. */
export const STOCK_PREP_SOURCE_CHECK_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  reachable: Object.freeze({
    zh: '能连上、能读到表',
    en: 'Reachable, and the tables answer',
  }),
  'has-data': Object.freeze({
    zh: '里面有真实的项目和 BOM 数据',
    en: 'It holds real project and BOM data',
  }),
  'bom-store': Object.freeze({
    zh: '确定了 BOM 存在哪张表(不是「哪张最大」)',
    en: 'Established which table holds the BOM — not merely which is biggest',
  }),
  topology: Object.freeze({
    zh: '实测的 schema 形状,和配置一致',
    en: 'The measured schema shape matches the configuration',
  }),
  preset: Object.freeze({
    zh: '认出了这是哪一家的 schema(按表名指纹,不是按公司名)',
    en: 'Recognised whose schema this is — by table-name fingerprint, not by company name',
  }),
  'pull-delegation': Object.freeze({
    zh: '一线和定时任务也能拉(不只有绑定这条连接的那个人)',
    en: 'The floor and scheduled jobs can pull too — not only whoever bound this connection',
  }),
})

export function stockPrepSourceCheckPlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_SOURCE_CHECK_PLAIN, id)
}

/** The bridges, in words. An implementer should not have to know what "order-module" means. */
export const STOCK_PREP_SOURCE_BRIDGE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  'order-module': Object.freeze({ zh: '走订单模块', en: 'through the order module' }),
  'design-bom': Object.freeze({ zh: '走设计BOM表', en: 'through the design-BOM table' }),
  ambiguous: Object.freeze({ zh: '两条都有数据,未定', en: 'both routes carry data — undecided' }),
  none: Object.freeze({ zh: '两条都没有数据', en: 'neither route carries data' }),
  unknown: Object.freeze({ zh: '未知', en: 'unknown' }),
})

export function stockPrepSourceBridgePlain(bridge: string): StockPrepPlainText | null {
  return lookup(STOCK_PREP_SOURCE_BRIDGE_PLAIN, bridge)
}

export const STOCK_PREP_SOURCE_VERDICT_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  go: Object.freeze({
    zh: '这个源可以接。',
    en: 'This source is ready to connect.',
  }),
  'no-go': Object.freeze({
    zh: '这个源现在还接不了。下面逐条写了卡在哪、该找谁。',
    en: 'This source is not ready yet. Each line below says what is in the way and who can clear it.',
  }),
})

export function stockPrepSourceVerdictPlain(verdict: string): StockPrepPlainText | null {
  return lookup(STOCK_PREP_SOURCE_VERDICT_PLAIN, verdict)
}

// ---------------------------------------------------------------------------
// Error codes reaching an operator surface
// ---------------------------------------------------------------------------

/** A session without a factory: an account without one, or with several and none chosen. Two server checks refuse it, each with its own code. */
const STOCK_PREP_NO_FACTORY_PLAIN: StockPrepPlainEntry = Object.freeze({
  zh: '这次登录没有确定是哪家工厂,所以看不到具体项目的数据。这不是故障,再试也一样。',
  en: 'This sign-in is not tied to one factory, so it cannot see a specific project’s data. This is not an outage and retrying will not change it.',
  zhNext: '页面顶部可以选组织的,请先选好;没有得选,就用您工厂发的账号重新登录。如果这就是工厂发给您的账号,请管理员给它指定所属组织。',
  enNext: 'If the top of the page lets you choose an organisation, choose it first. If not, sign in again with the account your factory issued you. If this is that account, ask an administrator to assign its organisation.',
})

/**
 * The server error vocabulary is OPEN (confirmApi clamps to an enum SHAPE, not to a fixed list), so
 * this map cannot be exhaustive and does not try to be: known codes get a sentence, everything else
 * gets the generic one. Either way the code itself stays on screen, subordinate to the sentence —
 * it is the thing a person quotes when they ask us for help.
 *
 * TWO LINES (2026-09-08 wave). `zh`/`en` answer 「发生了什么」 and stay EXACTLY what they were — every
 * existing assertion reads only that first line, so nothing here reworded it. `zhNext`/`enNext` are
 * NEW and answer 「该做什么(含找谁)」; the type widens from `StockPrepPlainText` to
 * `StockPrepPlainEntry` to carry them (F7: the same widening 11 other tables in this file already
 * use). A caller that has not been taught to render the second line simply never reads the new field
 * — nothing here can break by ADDING a field to an object literal.
 */
export const STOCK_PREP_ERROR_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  // 批次标识 BI-1b (design §15; register R-65): ONE entry per PULL_BATCH_ERROR_CODES code (the pure module's map; RS-COPY
  // reads it live). BI-7 adds only codes of its own. A run stop after earlier writes is `partial`, so no line here claims
  // that nothing at all was written unless the refusal comes before every write.
  STOCK_PREP_PULL_BATCH_STORE_FAILED: Object.freeze({
    zh: '批次记录暂时读写不了,这次拉取在新建行之前停了下来。',
    en: 'The batch record could not be read or written, so this pull stopped before creating rows.',
    zhNext: '稍后再试一次;如果一直如此,请联系系统管理员检查批次记录(数据库)。',
    enNext: 'Try again shortly; if it persists, ask the system administrator to check the batch record (database).',
  }),
  STOCK_PREP_PULL_BATCH_CONFLICT: Object.freeze({
    zh: '批次记录刚被另一次操作改动,这次拉取停了下来。',
    en: 'The batch record was just changed by another operation, so this pull stopped.',
    zhNext: '请重新试算后再写入。',
    enNext: 'Preview again, then write.',
  }),
  STOCK_PREP_PULL_BATCH_NOT_READY: Object.freeze({
    zh: '这张表的批次历史还没准备好,这次没有记入批次。',
    en: 'This sheet’s batch history is not ready yet, so this pull was not recorded as a batch.',
    zhNext: '请备料主管理员先完成批次列的安装。',
    enNext: 'Ask the stock-prep admin to finish installing the batch columns first.',
  }),
  STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS: Object.freeze({
    zh: '这张表正在安装批次列,安装完成前不能拉取;这次没有写入。',
    en: 'The batch columns of this sheet are being installed; pulls wait until it finishes. Nothing was written.',
    zhNext: '请等安装完成后再拉取;如果长时间未完成,请联系备料主管理员。',
    enNext: 'Pull again after the install finishes; if it takes long, ask the stock-prep admin.',
  }),
  STOCK_PREP_PULL_BATCH_EXECUTION_CLOSED: Object.freeze({
    zh: '这次拉取对应的批次已经结束,不能再接着写。',
    en: 'The batch this run opened has already closed, so it cannot continue.',
    zhNext: '请重新试算(大BOM请重新展开)后再写入。',
    enNext: 'Preview again (expand again, for a large BOM), then write.',
  }),
  STOCK_PREP_PULL_BATCH_JOB_REPLAN_REQUIRED: Object.freeze({
    zh: '这个大BOM任务是在批次列安装之前规划的,不能直接写入。',
    en: 'This large-BOM job was planned before the batch columns were installed, so it cannot be written as is.',
    zhNext: '请重新展开并重新规划后再批准。',
    enNext: 'Expand and plan again, then approve.',
  }),
  STOCK_PREP_PULL_BATCH_STAMP_INVALID: Object.freeze({
    zh: '批次标记的内部数据不完整,这次拉取停了下来。',
    en: 'The internal batch-stamp data was incomplete, so this pull stopped.',
    zhNext: '请联系系统管理员(这是程序问题)。',
    enNext: 'Ask the system administrator (this is a program defect).',
  }),
  STOCK_PREP_PULL_BATCH_DISABLED: Object.freeze({
    zh: '批次标识功能还没有开启。',
    en: 'The pull-batch feature is not turned on.',
    zhNext: '如需使用,请联系系统管理员。',
    enNext: 'Ask the system administrator if you need it.',
  }),
  STOCK_PREP_PULL_BATCH_INSTALL_REQUEST_INVALID: Object.freeze({
    zh: '安装批次列的请求不完整或格式不对;什么都没有改动。',
    en: 'The batch-column install request is incomplete or malformed; nothing was changed.',
    zhNext: '请按页面提示重新填写后再提交。',
    enNext: 'Fill it in again as the page asks, then submit.',
  }),
  STOCK_PREP_PULL_BATCH_INSTALL_CONFIRM_MISMATCH: Object.freeze({
    zh: '确认填写的内容与这次安装不一致;什么都没有改动。',
    en: 'The confirmation does not match this install; nothing was changed.',
    zhNext: '请重新核对项目号和预览,再确认一次。',
    enNext: 'Check the project number and the preview again, then confirm.',
  }),
  STOCK_PREP_PULL_BATCH_INSTALL_OBJECT_REFUSED: Object.freeze({
    zh: '这张表不能安装批次列;什么都没有改动。',
    en: 'Batch columns cannot be installed on this sheet; nothing was changed.',
    zhNext: '请确认选的是项目备料表;如有疑问请联系备料主管理员。',
    enNext: 'Make sure this is the project stock-prep sheet; ask the stock-prep admin if unsure.',
  }),
  STOCK_PREP_PULL_BATCH_INSTALL_ROWS_TOO_LARGE: Object.freeze({
    zh: '这张表的行数太多,不能一次安装批次列;什么都没有改动。',
    en: 'This sheet has too many rows to install the batch columns in one go; nothing was changed.',
    zhNext: '请联系系统管理员安排分步处理。',
    enNext: 'Ask the system administrator to arrange a stepwise install.',
  }),
  STOCK_PREP_PULL_BATCH_PLM_LOCK_REQUIRED: Object.freeze({
    zh: '这张表的PLM列还没有锁定,不能安装批次列;什么都没有改动。',
    en: 'The PLM columns of this sheet are not locked yet, so batch columns cannot be installed; nothing was changed.',
    zhNext: '请先完成PLM列锁定,再安装批次列。',
    enNext: 'Lock the PLM columns first, then install the batch columns.',
  }),
  STOCK_PREP_PULL_BATCH_PLAN_CHANGED: Object.freeze({
    zh: '预览之后表上的数据变了,这份安装计划不再有效。',
    en: 'The sheet changed after the preview, so this install plan is no longer valid.',
    zhNext: '请重新预览后再确认。',
    enNext: 'Preview again, then confirm.',
  }),
  STOCK_PREP_PULL_BATCH_PLAN_CONFLICT: Object.freeze({
    zh: '这份安装计划和已保存的计划不一致。',
    en: 'This install plan does not match the plan already saved.',
    zhNext: '请重新预览;如有疑问请联系备料主管理员。',
    enNext: 'Preview again; ask the stock-prep admin if unsure.',
  }),
  STOCK_PREP_PULL_BATCH_HISTORY_COUNT_MISMATCH: Object.freeze({
    zh: '填写的历史拉取次数与推算结果不一致;什么都没有改动。',
    en: 'The historical pull count entered does not match the inferred history; nothing was changed.',
    zhNext: '请核对实际拉取过几次后重新填写。',
    enNext: 'Check how many times this project was actually pulled, then enter it again.',
  }),
  STOCK_PREP_PULL_BATCH_PLACEMENT_REQUIRED: Object.freeze({
    zh: '还没有选择批次列放在表的哪一侧;什么都没有改动。',
    en: 'The side of the sheet for the batch columns has not been chosen; nothing was changed.',
    zhNext: '请选择放在左侧或右侧后再安装。',
    enNext: 'Choose left or right, then install.',
  }),
  STOCK_PREP_PULL_BATCH_CONFIG_INVALID: Object.freeze({
    zh: '批次设置里有不认识的选项;什么都没有改动。',
    en: 'The batch settings contain an option that is not recognised; nothing was changed.',
    zhNext: '请在设置页重新选择后保存。',
    enNext: 'Choose again on the settings page, then save.',
  }),
  STOCK_PREP_PULL_BATCH_CONFIG_LOCKED: Object.freeze({
    zh: '这项批次设置已经锁定,不能再改;什么都没有改动。',
    en: 'This batch setting is locked and cannot be changed; nothing was changed.',
    zhNext: '已写入的批次标签依赖它;如确需调整,请联系备料主管理员。',
    enNext: 'Labels already written depend on it; ask the stock-prep admin if it really must change.',
  }),
  // 批次标识 BI-7 (R-65): the settings routes' OWN codes — the two route-level ones and the store's two settings codes
  // (not in PULL_BATCH_ERROR_CODES, so BI-1b's block above does not carry them). One entry per code (critic M1).
  STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED: Object.freeze({
    zh: '批次标识设置在这台服务器上没有开启。',
    en: 'The pull-batch settings are not turned on on this server.',
    zhNext: '如需使用,请联系系统管理员。',
    enNext: 'Ask the system administrator if you need them.',
  }),
  STOCK_PREP_PULL_BATCH_STORE_UNAVAILABLE: Object.freeze({
    zh: '批次记录在这台服务器上不可用,批次设置读不出来也改不了;什么都没有改动。',
    en: 'The batch record is not available on this server, so the batch settings cannot be read or changed; nothing was changed.',
    zhNext: '请联系系统管理员检查部署。',
    enNext: 'Ask the system administrator to check the deployment.',
  }),
  STOCK_PREP_PULL_BATCH_SETTINGS_VERSION_CONFLICT: Object.freeze({
    zh: '批次设置刚被别人改过,这次没有保存。',
    en: 'The batch settings were just changed by someone else, so this was not saved.',
    zhNext: '请刷新后再改。',
    enNext: 'Reload, then change them again.',
  }),
  STOCK_PREP_PULL_BATCH_SETTINGS_NOT_CAPTURED: Object.freeze({
    zh: '这张表还没有记下批次设置,不能单独修改;什么都没有改动。',
    en: 'This sheet has not recorded its batch settings yet, so they cannot be changed here; nothing was changed.',
    zhNext: '请改默认值,安装批次列或新建表时会采用。',
    enNext: 'Change the default instead; the sheet takes it when its batch columns are installed or it is created.',
  }),
  // Batch-refresh phase 0 step 1 — the project write lock, as any surface that renders a server code
  // through `stockPrepErrorPlain` sees it (the large-BOM pull panel among them). Short, and never the raw
  // code as the headline.
  STOCK_PREP_PROJECT_WRITE_LOCKED: Object.freeze({
    zh: '这张备料表正忙(另一次同步正在写入,或系统一时繁忙)。',
    en: 'This stock-prep sheet is busy (another run is writing it, or the system is momentarily busy).',
    zhNext: '稍后再试一次。',
    enNext: 'Try again shortly.',
  }),
  STOCK_PREP_PROJECT_PLAN_SUPERSEDED: Object.freeze({
    zh: '已有更新的试算或批准,这份计划不再有效。',
    en: 'A newer preview or approval exists, so this plan is no longer valid.',
    zhNext: '请重新试算(大BOM请重新展开)后再写入。',
    enNext: 'Preview again (expand again, for a large BOM) before writing.',
  }),
  STOCK_PREP_PROJECT_WRITE_LEASE_LOST: Object.freeze({
    zh: '写入被另一次同步接管,这次已停止。',
    en: 'Another run took over, so this one stopped.',
    zhNext: '请重新试算;如果已写进一部分行,它们不会重复写。',
    enNext: 'Preview again; any rows that already landed will not be written twice.',
  }),
  STOCK_PREP_PROJECT_WRITE_LOCK_STORE_FAILED: Object.freeze({
    zh: '写入锁服务暂时不可用,写入没有继续。',
    en: 'The write-lock service is unavailable, so writing did not continue.',
    zhNext: '请联系平台管理员检查服务;如果已写进一部分行,它们不会重复写。',
    enNext: 'Ask the platform admin to check the service; any rows that already landed will not be written twice.',
  }),
  STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE: Object.freeze({
    zh: '写入锁服务没有接通,什么都没有写。',
    en: 'The write-lock service is not set up, so nothing was written.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  /**
   * 备料分批拉取第一期 step 4 PR-7b (PR-7 review: generic copy remained for step-4-adjacent codes). Each of these
   * reaches a page as a typed answer (a 4xx, or a 500 / 501 with a code-shaped code passes the route's typed
   * check), so each gets its own two lines instead of the generic sentence. The 500-class ones are defects or
   * unwired services: nothing was written, and the code goes to the platform admin.
   */
  STOCK_PREP_PROJECT_WRITE_GUARD_SCOPE_MISMATCH: Object.freeze({
    zh: '写入锁没有拿到要保护的表(系统内部问题),这一步没有继续,什么都没有写。',
    en: 'The write lock was not given the sheet it protects (an internal problem), so this step stopped and nothing was written.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  STOCK_PREP_CONTINUATION_INPUT_INVALID: Object.freeze({
    zh: '分批拉取的计算输入不完整(系统内部问题),这次没有继续,什么都没有写。',
    en: 'The batch-refresh computation got incomplete input (an internal problem), so it stopped and nothing was written.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  STOCK_PREP_CONTINUATION_POSTCONDITION_VIOLATED: Object.freeze({
    zh: '分批拉取的计划自检没有通过:计划会改动受沿用关系保护或正在挂起的行,所以整次被拒绝,什么都没有写。',
    en: 'The batch-refresh plan failed its self-check: it would have changed rows a relationship protects or a hold suspends, so the whole run was refused and nothing was written.',
    zhNext: '请把下面的代码交给平台管理员;不是重试能解决的。',
    enNext: 'Give the code below to the platform admin; retrying does not help.',
  }),
  STOCK_PREP_SHEET_DIGEST_RECORD_REF_MISSING: Object.freeze({
    zh: '备料表里有行缺少记录编号,没法核对整张表(系统内部问题);这一步没有继续。',
    en: 'A row of the stock-prep sheet has no record reference, so the whole sheet cannot be checked (an internal problem); this step stopped.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  STOCK_PREP_PILOT_STATE_MOVED: Object.freeze({
    zh: '启用试点的同时,这个项目的登记刚好被改动了;这次没有启用,什么都没有改动。',
    en: 'This project’s registration changed while the pilot was being enabled; it was not enabled and nothing was changed.',
    zhNext: '刷新页面重新读取这个项目,确认无误后再启用一次。',
    enNext: 'Refresh the page to read the project again, then enable it once more if it is still right.',
  }),
  LARGE_BOM_APPLY_JOB_SCAN_INVALID: Object.freeze({
    zh: '检查后台大 BOM 写入任务时没有拿到要检查的表(系统内部问题),这一步没有继续。',
    en: 'The check for background large-BOM write jobs was not given the sheet to check (an internal problem), so this step stopped.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  LARGE_BOM_JOB_STORE_UNAVAILABLE: Object.freeze({
    zh: '后台大 BOM 任务的存储没有接通,这一步没有继续。',
    en: 'The storage for background large-BOM jobs is not set up, so this step stopped.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  LARGE_BOM_PLAN_GOVERNANCE_VERDICT_INVALID: Object.freeze({
    zh: '大 BOM 规划没有拿到有效的分批拉取检查结果(系统内部问题),什么都没有规划。',
    en: 'The large-BOM plan was not given a valid batch-refresh check result (an internal problem), so nothing was planned.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY: Object.freeze({
    zh: '这批物料重新试算后还不能存档(还有冲突行,或试算结果不能应用),这次没有存档。',
    en: 'This batch cannot be archived after its preview (conflict rows remain, or the preview cannot be applied), so nothing was archived.',
    zhNext: '先处理「数据冲突确认」里的冲突,重新同步一次后再存档;一直这样请把代码交给平台管理员。',
    enNext: 'Work through the conflicts in “Data Conflicts”, sync again, then archive; if it keeps happening, give the code to the platform admin.',
  }),
  /**
   * The project-sheet registry's remaining refusals (projectTarget.ts STOCK_PREP_PROJECT_TARGET_ERROR_CODES lists them,
   * so StockPreparationProjectTarget.spec.ts PT-CODES pins each one's two lines).
   */
  STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID: Object.freeze({
    zh: '项目号不是一个有效的项目号(只能是普通的项目编号),什么都没有改动。',
    en: 'The project number is not a valid plain project number, so nothing was changed.',
    zhNext: '检查项目号后再试一次。',
    enNext: 'Check the project number and try again.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID: Object.freeze({
    zh: '项目备料表登记缺少必要的范围信息(系统内部问题),什么都没有改动。',
    en: 'The project-sheet registration is missing required scope information (an internal problem), so nothing was changed.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE: Object.freeze({
    zh: '项目备料表登记服务没有接通,这里不能创建、读取或存档项目备料表。',
    en: 'The project-sheet registry is not set up, so project sheets cannot be created, read or archived here.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_PLM_LOCK_OBJECT_REFUSED: Object.freeze({
    zh: '要检查的不是一张已登记的项目备料表,不能读它的 PLM 列锁定(系统内部问题);什么都没有改动。',
    en: 'The sheet asked about is not a registered project stock-prep sheet, so its PLM column lock cannot be read (an internal problem); nothing was changed.',
    zhNext: '请把下面的代码交给平台管理员。',
    enNext: 'Give the code below to the platform admin.',
  }),
  /**
   * 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4; R-68) — the per-sheet switch's own refusals
   * (projectManualRows.ts STOCK_PREP_MANUAL_ROWS_ERROR_CODES lists them; StockPreparationProjectTargetManualRows.spec.ts
   * MR-COPY pins each one's two lines). The archived / absent / mismatched-confirmation refusals are the project-target
   * codes above.
   */
  STOCK_PREP_MANUAL_ROWS_POLICY_INVALID: Object.freeze({
    zh: '「允许人工补充行」只能设为允许或关闭,这次的请求两者都不是,什么都没有改动。',
    en: 'The manual supplementary rows switch can only be set to allowed or turned off, and this request was neither; nothing was changed.',
    zhNext: '刷新页面后再试一次。',
    enNext: 'Refresh the page and try again.',
  }),
  STOCK_PREP_MANUAL_ROWS_KEY_COLUMN_MISSING: Object.freeze({
    zh: '这张项目表缺少唯一键列,「允许人工补充行」没法设置,什么都没有改动。',
    en: 'This project sheet has no unique-key column, so the manual supplementary rows switch cannot be set; nothing was changed.',
    zhNext: '请联系管理员核对本表的结构。',
    enNext: 'Ask an administrator to check this sheet’s structure.',
  }),
  STOCK_PREP_MANUAL_ROWS_SWITCH_UNCONFIRMED: Object.freeze({
    zh: '「允许人工补充行」已经写入,但写完回读时没能确认结果(这次修改已记入审计)。',
    en: 'The manual supplementary rows switch was written, but reading it back did not confirm the result (the change is in the audit trail).',
    zhNext: '请刷新页面看现在的状态,并把下面的代码交给平台管理员检查本表。',
    enNext: 'Refresh the page to see the current state, and give the code below to the platform admin to check this sheet.',
  }),
  STOCK_PREP_MANUAL_ROWS_HOST_UNSUPPORTED: Object.freeze({
    zh: '这个部署的主机读写不了表的列设置,「允许人工补充行」在这里用不了,什么都没有改动。',
    en: 'This deployment’s host cannot read or write a sheet’s column settings, so the manual supplementary rows switch is not available here; nothing was changed.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  STOCK_PREP_MANUAL_ROWS_NOT_SUPPORTED: Object.freeze({
    zh: '这张表是早先接管过来的旧备料表,系统在它上面不提供人工补充行,所以「允许人工补充行」没法设置,什么都没有改动。',
    en: 'This is an older stock-prep sheet that was taken over, and manual supplementary rows are not offered on it, so the switch cannot be set; nothing was changed.',
    zhNext: '如果这个项目需要人工补充行,请联系负责人决定是否改用新的项目备料表。',
    enNext: 'If this project needs manual supplementary rows, ask the owner whether to move it to a new project sheet.',
  }),
  /**
   * 备料分批拉取第一期 step 3 PR B — the pilot marker's own codes (plugin stock-preparation-pilot-gate.cjs). The
   * large-lane refusal reads 「试点项目不走大 BOM 通道」 on every large route; the over-cap refusal on the dry run;
   * NOT_READY lists the failing check ids beside the sentence (the board renders them); UNREADABLE fails closed.
   */
  STOCK_PREP_PILOT_LARGE_LANE_REFUSED: Object.freeze({
    zh: '这是试点项目,第一期不走后台大 BOM 通道,什么都没有写。',
    en: 'This is a pilot project: phase 1 never takes the background large-BOM channel, so nothing was written.',
    zhNext: '试点项目只走小车道;超过上限时请联系负责人决定怎么处理。',
    enNext: 'Pilot projects take the small lane only; if the cap is exceeded, ask the owner how to proceed.',
  }),
  STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED: Object.freeze({
    zh: '这个试点项目的 BOM 超过了小车道上限,这次拉取被拒绝了;什么都没有改动。',
    en: 'This pilot project’s BOM exceeds the small-lane cap, so this pull was refused; nothing was changed.',
    zhNext: '试点项目不走后台大 BOM 通道,也不会截断数据。请联系负责人决定怎么处理。',
    enNext: 'Pilot projects never take the background large-BOM channel and nothing is truncated. Ask the owner how to proceed.',
  }),
  STOCK_PREP_PILOT_STATE_UNREADABLE: Object.freeze({
    zh: '没能读到这个项目是不是试点项目,这一步没有继续。',
    en: 'Could not read whether this project is a pilot, so this step did not continue.',
    zhNext: '请联系平台管理员检查服务;什么都没有改动。',
    enNext: 'Ask the platform admin to check the service; nothing was changed.',
  }),
  STOCK_PREP_PILOT_NOT_READY: Object.freeze({
    zh: '这个项目还没有达到试点启用条件,没有启用。',
    en: 'This project does not meet the pilot readiness conditions yet, so it was not enabled.',
    zhNext: '下面列出的每一项都通过后才能启用;什么都没有改动。',
    enNext: 'Every listed check must pass before it can be enabled; nothing was changed.',
  }),
  /**
   * 备料分批拉取第一期 step 4 PR-4 — the puller's confirm / end routes (plugin stock-preparation-refresh-decisions.cjs
   * and the continuation store). Every one of these means "nothing was confirmed, nothing was ended": the decision
   * runs in one transaction and every refusal rolls it back. The page (PR-7) renders these beside the hold.
   */
  STOCK_PREP_CONTINUATION_CONFIRM_NOT_PILOT: Object.freeze({
    zh: '这个项目不是分批拉取的试点项目,不能在这里确认沿用关系;什么都没有改动。',
    en: 'This project is not a batch-refresh pilot, so a relationship cannot be confirmed here; nothing was changed.',
    zhNext: '请联系负责人确认项目是否应启用试点。',
    enNext: 'Ask the owner whether this project should be enabled as a pilot.',
  }),
  STOCK_PREP_REFRESH_DECISION_STALE: Object.freeze({
    zh: '备料表或待确认清单已变化，已隐藏旧明细。',
    en: 'The preparation sheet or pending list changed. The previous details are hidden.',
    zhNext: '请核对备料项目，再点「重新读取」。',
    enNext: 'Check the project, then select Read again.',
  }),
  STOCK_PREP_CONTINUATION_CONFIRM_STALE: Object.freeze({
    zh: '页面上的这条待确认项已经不是系统现在算出的结果,没有确认。',
    en: 'This item is no longer what the server computes now, so it was not confirmed.',
    zhNext: '请重新打开待确认列表后再确认。',
    enNext: 'Reopen the list of holds, then confirm again.',
  }),
  STOCK_PREP_CONTINUATION_CONFIRM_NOT_ALLOWED: Object.freeze({
    zh: '这条待确认项现在不能确认(需要专项处理或别的前置步骤);什么都没有改动。',
    en: 'This hold cannot be confirmed right now (it needs specialist handling or another step first); nothing was changed.',
    zhNext: '看页面上标出的原因;需要时联系负责人。',
    enNext: 'See the reason shown beside it; ask the owner if needed.',
  }),
  STOCK_PREP_CONTINUATION_CONFIRM_CONFLICT: Object.freeze({
    zh: '另一条确认已经占用了这些旧行或新位置,这次没有确认。',
    en: 'Another confirmation already claims these old rows or this new position, so this one was not recorded.',
    zhNext: '请重新试算并重新打开待确认列表。',
    enNext: 'Preview again and reopen the list of holds.',
  }),
  STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE: Object.freeze({
    zh: '还没有读完这条待确认项的全部对照页,不能确认。',
    en: 'Not every page of this hold has been read yet, so it cannot be confirmed.',
    zhNext: '把这条待确认项的每一页都看完后再确认。',
    enNext: 'Read every page of this hold, then confirm.',
  }),
  STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE: Object.freeze({
    zh: '按关系现在的状态,这个结束方式不允许;什么都没有改动。',
    en: 'This way of ending the relationship is not allowed in its current state; nothing was changed.',
    zhNext: '请重新试算后再看可用的处理方式。',
    enNext: 'Preview again, then see which outcomes are available.',
  }),
  // PR-7 (design §23.8 F-19): "awaiting recovery" — it is not a source-data problem and not a transient one; the
  // lanes (preview / apply / carry) and the decisions (confirm / end) all answer it, so the sentence names all three.
  STOCK_PREP_REFRESH_RECOVERY_PENDING: Object.freeze({
    zh: '上次写入没有正常结束,正在等待恢复;恢复之前这个项目不能写入、确认或结束沿用关系,这次什么都没有改动。',
    en: 'The last write did not finish cleanly and is awaiting recovery; until then this project cannot be written, confirmed or ended, and nothing was changed now.',
    // S6-3 (step-6 design §5.4, R-91): the puller recovers it on the recovery card; the runbook is the admin's escape.
    zhNext: '这不是数据源的问题。请拉取人员到「物料变更确认」核对上次写入并结束这次执行;核对不了时由平台管理员按手册处理。',
    enNext: 'This is not a data-source problem. A puller checks the last write on “Material Changes” and closes the execution; when the check cannot prove it, the platform admin handles it per the runbook.',
  }),
  STOCK_PREP_REFRESH_HOLD_NOT_FOUND: Object.freeze({
    zh: '这个项目下没有这条待确认项。',
    en: 'This project has no such hold.',
    zhNext: '请重新打开待确认列表。',
    enNext: 'Reopen the list of holds.',
  }),
  STOCK_PREP_CONTINUATION_NOT_FOUND: Object.freeze({
    zh: '这个项目下没有这条沿用关系。',
    en: 'This project has no such relationship.',
    zhNext: '请重新打开项目备料页。',
    enNext: 'Reopen the project page.',
  }),
  /**
   * 备料分批拉取第一期 step 6a-2 (S6-2; register R-91) — the recovery of an unfinished write (核对上次写入 / 结束这次执行).
   * Minimal copy so every new backend code has its own two lines (RS-COPY); the recovery card and its fuller wording are
   * S6-3's. A refused recovery changes nothing.
   */
  STOCK_PREP_REFRESH_EXECUTION_NOT_FOUND: Object.freeze({
    zh: '这个项目下没有这次执行记录。',
    en: 'This project has no such execution.',
    zhNext: '请重新打开「物料变更确认」查看执行记录。',
    enNext: 'Reopen “Material Changes” to see the executions.',
  }),
  STOCK_PREP_REFRESH_EXECUTION_NOT_UNFINISHED: Object.freeze({
    zh: '这次执行已经结束,不需要恢复;什么都没有改动。',
    en: 'This execution has already finished; there is nothing to recover and nothing was changed.',
    zhNext: '请重新试算后再继续。',
    enNext: 'Preview again before continuing.',
  }),
  STOCK_PREP_REFRESH_RECOVERY_UNPROVABLE: Object.freeze({
    zh: '无法从表格证明上次写入落了哪些行,这次执行仍保持未完成;正式导出继续暂停,什么都没有改动。',
    en: 'The sheet cannot prove which rows the last write landed, so the execution stays unfinished; the formal export stays paused and nothing was changed.',
    zhNext: '请平台管理员按手册处理。',
    enNext: 'Ask the platform admin to handle it per the runbook.',
  }),
  STOCK_PREP_REFRESH_RECOVERY_STALE: Object.freeze({
    zh: '核对之后表格或数据源又有变化,这次没有结束执行。',
    en: 'The sheet or the source changed after the check, so the execution was not closed.',
    zhNext: '请重新核对上次写入,再结束这次执行。',
    enNext: 'Check the last write again, then close the execution.',
  }),
  STOCK_PREP_REFRESH_RECOVERY_RECOMPUTE_INCOMPLETE: Object.freeze({
    zh: '核对时数据源没有完整读出,这次没有结束执行。',
    en: 'The source could not be read completely during the check, so the execution was not closed.',
    zhNext: '请等数据源能完整读取后再核对。',
    enNext: 'Check again once the source reads completely.',
  }),
  STOCK_PREP_REFRESH_RECOVERY_BUSY: Object.freeze({
    zh: '正在处理中,另一个操作暂时占用了这个项目;这次什么都没有改动。',
    en: 'Another operation is holding this project right now; nothing was changed.',
    zhNext: '请稍后重试。',
    enNext: 'Retry shortly.',
  }),
  /**
   * 备料分批拉取第一期 step 6d-1b (S6-5; register R-91) — the doubled-sheet census (双份表普查) and the remnant
   * acknowledgement (残留确认). Minimal copy so every new backend code has its own two lines (RS-COPY); S6-5 ships no page
   * (the runbook drives these admin routes). A refused acknowledgement records nothing.
   */
  STOCK_PREP_SHEET_CENSUS_REQUEST_INVALID: Object.freeze({
    zh: '普查或残留确认的请求内容不正确;什么都没有记录。',
    en: 'The census or acknowledgement request is not valid; nothing was recorded.',
    zhNext: '请按手册检查项目号、组件标识和工单号后重试。',
    enNext: 'Check the project number, the component handle and the ticket handle per the runbook, then retry.',
  }),
  STOCK_PREP_SHEET_CENSUS_PACK_UNREADABLE: Object.freeze({
    zh: '这张表的客户扩展列暂时读不出来,普查没有给出结果。',
    en: 'The customer pack columns of this sheet could not be read, so the census gave no result.',
    zhNext: '请稍后重试;仍失败请平台管理员检查扩展列安装记录。',
    enNext: 'Retry shortly; if it keeps failing, ask the platform admin to check the pack install ledger.',
  }),
  // S6-5b (R-91): the census refuses a sheet that lost a key column (项目号 / 唯一键 / PLM 物料ID / 父件源ID / 有效).
  STOCK_PREP_SHEET_CENSUS_FIELD_MISSING: Object.freeze({
    zh: '这张表缺少普查要读的关键列,普查没有给出结果。',
    en: 'This sheet is missing a key column the census reads, so the census gave no result.',
    zhNext: '请平台管理员按手册检查并补回这张表的关键列后再普查。',
    enNext: 'Ask the platform admin to check and restore the sheet\'s key columns per the runbook, then run the census again.',
  }),
  STOCK_PREP_SHEET_CENSUS_FIELDS_UNREADABLE: Object.freeze({
    zh: '这张表的关键列暂时无法从数据库确认,普查没有给出结果。',
    en: 'The key columns of this sheet could not be confirmed from the database, so the census gave no result.',
    zhNext: '请稍后重试;仍失败请平台管理员检查数据库连接。',
    enNext: 'Retry shortly; if it keeps failing, ask the platform admin to check the database connection.',
  }),
  STOCK_PREP_REMNANT_NOT_PRESENT: Object.freeze({
    zh: '重新读取后,这个组件已经不是旧根行残留,这次没有记录确认。',
    en: 'On a fresh read this component is no longer an inactive-root remnant, so no acknowledgement was recorded.',
    zhNext: '请重新打开该项目的普查结果再确认。',
    enNext: 'Reopen the project census before acknowledging.',
  }),
  STOCK_PREP_REMNANT_ALREADY_ACKNOWLEDGED: Object.freeze({
    zh: '这个组件已经有一条有效的残留确认,这次没有重复记录。',
    en: 'This component already carries an active acknowledgement; nothing was recorded again.',
    zhNext: '如需更正,请先撤销原确认。',
    enNext: 'To correct it, revoke the existing acknowledgement first.',
  }),
  STOCK_PREP_REMNANT_ACKNOWLEDGEMENT_NOT_FOUND: Object.freeze({
    zh: '这个项目下没有这条残留确认。',
    en: 'This project has no such acknowledgement.',
    zhNext: '请重新打开该项目的普查结果查看确认记录。',
    enNext: 'Reopen the project census to see its acknowledgements.',
  }),
  STOCK_PREP_REMNANT_ACKNOWLEDGEMENT_ALREADY_REVOKED: Object.freeze({
    zh: '这条残留确认已经撤销,什么都没有改动。',
    en: 'This acknowledgement is already revoked; nothing was changed.',
    zhNext: '请重新打开该项目的普查结果。',
    enNext: 'Reopen the project census.',
  }),
  STOCK_PREP_COMPONENT_RULING_STORE_UNAVAILABLE: Object.freeze({
    zh: '当前部署没有接上残留确认记录表,无法记录或撤销确认。',
    en: 'This deployment has no acknowledgement ledger wired, so nothing can be acknowledged or revoked.',
    zhNext: '请平台管理员按手册检查部署(迁移 107)。',
    enNext: 'Ask the platform admin to check the deployment per the runbook (migration 107).',
  }),
  STOCK_PREP_COMPONENT_RULING_STORE_FAILED: Object.freeze({
    zh: '残留确认记录暂时读写失败,这次什么都没有改动。',
    en: 'The acknowledgement ledger could not be read or written; nothing was changed.',
    zhNext: '请稍后重试;仍失败请平台管理员检查迁移 107。',
    enNext: 'Retry shortly; if it keeps failing, ask the platform admin to check migration 107.',
  }),
  STOCK_PREP_COMPONENT_RULING_INPUT_INVALID: Object.freeze({
    zh: '残留确认记录收到的内容不完整,这次什么都没有改动。',
    en: 'The acknowledgement ledger received an incomplete request; nothing was changed.',
    zhNext: '请平台管理员处理。',
    enNext: 'Ask the platform admin to handle it.',
  }),
  /**
   * 备料分批拉取第一期 step 5 PR-8 (register R-63) — the change plan (变更计划确认 / 受控更新) and the review (变更复核).
   * Minimal copy; the pages are PR-9's. A confirm / review refusal changes nothing.
   *
   * PR-8 review fix B1: STOCK_PREP_CHANGE_PLAN_STALE is ALSO the generic version fence's stop (register R-63 ①), live for
   * EVERY project's apply — including a stop AFTER rows were written (`details.partial: true`). So the code-level
   * sentence claims neither "nothing was written" nor anything about a 变更计划 (an ordinary project has none); the
   * `<code>/<reason>` readings below carry the specifics, and only the reasons a plan-bound run produces name the plan.
   */
  STOCK_PREP_CHANGE_PLAN_STALE: Object.freeze({
    zh: '试算之后,来源、待确认项或表里的内容又变了,这一步停了下来。',
    en: 'The source, the holds or the sheet moved after the preview, so this step stopped.',
    zhNext: '请重新试算后再试。',
    enNext: 'Preview again, then try again.',
  }),
  STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED: Object.freeze({
    zh: '这次的内容变更现在不能作为变更计划确认;什么都没有改动。',
    en: 'This content change cannot be confirmed as a change plan right now; nothing was changed.',
    zhNext: '看页面上标出的原因;需要时联系负责人。',
    enNext: 'See the reason shown on the page; ask the owner if needed.',
  }),
  STOCK_PREP_CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT: Object.freeze({
    zh: '这个项目同时有结构变化(换物料、增删子件、改挂或配对变化);内容变更计划不能借此放行,整次拉取保持挂起。',
    en: 'This project also has a structure change (another part, a child added or removed, a move or a pairing change); a content change plan cannot release it and the whole pull stays suspended.',
    zhNext: '先处理结构变化(第二期或专项处理);什么都没有改动。',
    enNext: 'Handle the structure change first (phase 2 or specialist handling); nothing was changed.',
  }),
  STOCK_PREP_CHANGE_PLAN_NOT_FOUND: Object.freeze({
    zh: '这个项目下没有这份变更计划。',
    en: 'This project has no such change plan.',
    zhNext: '请重新打开变更计划页。',
    enNext: 'Reopen the change plan page.',
  }),
  STOCK_PREP_CHANGE_REVIEW_STALE: Object.freeze({
    zh: '要复核的内容已经不是表里现在的内容(又有写入或计划已被替换),这次没有复核。',
    en: 'The content being reviewed is no longer what the sheet holds (something was written or the plan was replaced), so nothing was reviewed.',
    zhNext: '请重新打开复核页,看过当前差异后再复核。',
    enNext: 'Reopen the review page, read the current difference, then review again.',
  }),
  STOCK_PREP_CHANGE_REVIEW_BLOCKED: Object.freeze({
    zh: '这个项目还有别的待确认项、待执行的变更计划或未完成的写入,复核要等它们处理完;这次没有复核。',
    en: 'This project still has another hold, a confirmed change awaiting its update or an unfinished write; the review waits for them, and nothing was reviewed now.',
    zhNext: '先处理其他待办项,再回来复核。',
    enNext: 'Handle the other open items first, then come back to review.',
  }),
  STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE: Object.freeze({
    zh: '还没有看完当前差异的全部页,或差异在看完后又变了,不能完成复核。',
    en: 'Not every page of the current difference has been read, or it changed after it was read, so the review cannot be completed.',
    zhNext: '把复核页的每一页都看完后再完成复核。',
    enNext: 'Read every page of the review, then complete it.',
  }),
  TABLE_ACTION_CAPACITY_EXCEEDED: Object.freeze({
    zh: '本次未写入。算上已停用的行，新增后备料表将达到或超过 10 万行，系统无法完整读取。',
    en: 'Nothing was written. Including inactive rows, the additions would bring the sheet to 100,000 rows or more, and the system could no longer read it in full.',
    zhNext: '请联系备料管理员，等表容量问题解决后再拉取。',
    enNext: 'Ask the stock preparation administrator to resolve the capacity issue before pulling again.',
  }),
  STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED: Object.freeze({
    zh: '备料表已有按批次拆分下发的物料，本次自动同步已暂停。',
    en: 'Automatic sync paused because the preparation sheet already contains materials dispatched in separate batches.',
    zhNext: '请与备料负责人核对已下发批次和数量，再处理本次变化。',
    enNext: 'Check the dispatched batches and quantities with the stock preparation owner before handling this change.',
  }),
  STOCK_PREP_REFRESH_REVIEW_PENDING: Object.freeze({
    zh: '本项目有内容变更待复核。复核前只执行已确认的变更计划，暂停正式导出。本次未写入。',
    en: 'A content change awaits review. Until then only confirmed plans may run and formal export is paused. Nothing was written this time.',
    zhNext: '请拉取人员打开变更复核页完成复核。',
    enNext: 'Ask the puller to open the review page and complete the review.',
  }),
  /**
   * 备料分批拉取第一期 step 4 PR-3a / 3b / 5 / 6 and PR-4's remaining codes — copy added by PR-7 (the web
   * owns this file; server messages are untouched). Every code a governed project's pull, decision, export or
   * generic writer can answer has its own two lines here: RS-COPY (StockPreparationRefreshState.spec.ts) reads
   * the plugin's live vocabularies and reds when a code has none. Keyed on the CODE; the finer
   * `<code>/<details.reason>` readings live in STOCK_PREP_ERROR_REASON_PLAIN below.
   */
  STOCK_PREP_PULL_SUSPENDED: Object.freeze({
    zh: '这次拉取已整体挂起:有待拉取人员确认的项,什么都没有写。',
    en: 'This pull is suspended as a whole: some items await the puller’s confirmation, and nothing was written.',
    zhNext: '拉取人员在「物料变更确认」里处理完,再重新试算。',
    enNext: 'The puller decides them on the “Material Changes” page, then previews again.',
  }),
  STOCK_PREP_REFRESH_BINDING_STALE: Object.freeze({
    zh: '试算之后沿用关系变了,这份计划作废,什么都没有写。',
    en: 'The relationships changed after this preview, so the plan is void and nothing was written.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  STOCK_PREP_PULL_STATE_MOVED: Object.freeze({
    zh: '刚才项目状态变了(一次写入刚好结束,或有人刚确认/结束了沿用关系),这次试算作废,什么都没有写。',
    en: 'The project’s state moved just now (a write finished, or someone just confirmed or ended a relationship), so this preview is void and nothing was written.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  STOCK_PREP_REFRESH_LARGE_LANE_REFUSED: Object.freeze({
    zh: '这个项目受分批拉取保护(有沿用关系、待确认项或未完成的执行),不走后台大 BOM 通道;什么都没有写。',
    en: 'This project is protected by the batch refresh (relationships, holds or an unfinished execution), so it never takes the background large-BOM channel; nothing was written.',
    zhNext: '请联系负责人。',
    enNext: 'Ask the owner.',
  }),
  STOCK_PREP_REFRESH_TARGET_RETARGETED: Object.freeze({
    zh: '这个项目的分批拉取记录在另一张备料表上(目标表改指过),什么都没有读、没有写、没有导出。',
    en: 'This project’s batch-refresh records sit on another stock-prep sheet (the target was re-pointed), so nothing was read, written or exported.',
    zhNext: '请联系负责人核对项目表登记。',
    enNext: 'Ask the owner to check the project-sheet registration.',
  }),
  STOCK_PREP_REFRESH_TENANT_MISMATCH: Object.freeze({
    zh: '这个项目的分批拉取记录与当前租户不一致,什么都没有读、没有写、没有导出。',
    en: 'This project’s batch-refresh records do not match the current tenant, so nothing was read, written or exported.',
    zhNext: '请联系负责人核对项目表登记。',
    enNext: 'Ask the owner to check the project-sheet registration.',
  }),
  STOCK_PREP_REFRESH_SOURCE_BINDING_SPLIT: Object.freeze({
    zh: '这次要读的数据源和分批拉取记录绑定的数据源不一致,什么都没有写。',
    en: 'The source this run would read differs from the one the batch-refresh records are bound to, so nothing was written.',
    zhNext: '请联系负责人核对数据源绑定。',
    enNext: 'Ask the owner to check the source binding.',
  }),
  STOCK_PREP_REFRESH_GOVERNANCE_UNCONSULTED: Object.freeze({
    zh: '服务端没有完成分批拉取检查,什么都没有写。',
    en: 'The server did not complete the batch-refresh check, so nothing was written.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  // #6565 review N6 / pg 2f: a transient store failure (a lock wait, a dropped connection) or a missing migration.
  STOCK_PREP_REFRESH_STORE_FAILED: Object.freeze({
    zh: '分批拉取的状态存储暂时读写失败,什么都没有确认、没有写入。',
    en: 'The batch-refresh state store could not be read or written just now; nothing was confirmed or written.',
    zhNext: '稍后再试一次;一直这样请联系平台管理员(数据库可能缺迁移 102/103)。',
    enNext: 'Try again shortly; if it keeps happening, ask the platform admin (the database may lack migrations 102/103).',
  }),
  STOCK_PREP_REFRESH_STORE_UNAVAILABLE: Object.freeze({
    zh: '分批拉取的状态存储没有接通,什么都没有确认、没有写入。',
    en: 'The batch-refresh state store is not set up, so nothing was confirmed or written.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  STOCK_PREP_REFRESH_INPUT_INVALID: Object.freeze({
    zh: '系统内部检查没通过,什么都没有改动。',
    en: 'An internal check did not pass, so nothing was changed.',
    zhNext: '请把报错代码给平台管理员。',
    enNext: 'Give the platform admin the error code.',
  }),
  STOCK_PREP_CONTINUATION_HOLD_MALFORMED: Object.freeze({
    zh: '系统内部检查没通过,什么都没有改动。',
    en: 'An internal check did not pass, so nothing was changed.',
    zhNext: '请把报错代码给平台管理员。',
    enNext: 'Give the platform admin the error code.',
  }),
  STOCK_PREP_CONTINUATION_PROJECTION_INCONSISTENT: Object.freeze({
    zh: '系统内部检查没通过,什么都没有改动。',
    en: 'An internal check did not pass, so nothing was changed.',
    zhNext: '请把报错代码给平台管理员。',
    enNext: 'Give the platform admin the error code.',
  }),
  // PR-4's two codes without copy until now (#6565 bd note 15) and the audit store the decision routes need.
  STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID: Object.freeze({
    zh: '请求缺少或带错了字段,什么都没有改动。',
    en: 'The request was missing a field or carried a wrong one, so nothing was changed.',
    zhNext: '请重新打开「物料变更确认」再操作。',
    enNext: 'Reopen “Material Changes” and try again.',
  }),
  STOCK_PREP_REFRESH_READ_RECEIPT_STORE_UNAVAILABLE: Object.freeze({
    zh: '阅读记录服务没有接通,这一页不能显示,也不能确认。',
    en: 'The read-receipt service is not set up, so this page cannot be shown or confirmed.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  AUDIT_STORE_UNAVAILABLE: Object.freeze({
    zh: '审计记录服务没有接通,没有记录就不显示数据、也不做决定;什么都没有改动。',
    en: 'The audit service is not set up; without a record nothing is shown or decided, and nothing was changed.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  // PR-5 — the formal export gate (plugin stock-preparation-export-gate.cjs). Nothing is ever exported on any of them.
  STOCK_PREP_EXPORT_BLOCKED: Object.freeze({
    zh: '本项目的分批拉取还没完成核对,正式导出已暂停;什么都没有导出。',
    en: 'This project’s batch refresh is not checked yet, so the formal export is paused; nothing was exported.',
    zhNext: '请拉取人员处理完待确认项并核对(再试算一次)后再导出。',
    enNext: 'The puller decides the holds and runs the check (another preview), then export.',
  }),
  STOCK_PREP_EXPORT_STATE_UNREADABLE: Object.freeze({
    zh: '暂时看不到拉取进度，这次没有导出。',
    en: 'Pull progress could not be checked. Nothing was exported.',
    zhNext: '请稍后刷新再试。一直这样，请联系平台管理员。',
    enNext: 'Refresh and try again shortly. If this continues, contact the platform admin.',
  }),
  STOCK_PREP_EXPORT_SHEET_CHANGED_SINCE_SETTLEMENT: Object.freeze({
    zh: '上次核对之后,备料表的机器列被改动过,正式导出已拒绝;什么都没有导出。',
    en: 'A machine column of the sheet changed after the last check, so the formal export was refused; nothing was exported.',
    zhNext: '请拉取人员重新试算核对后再导出。',
    enNext: 'The puller previews again to re-check, then export.',
  }),
  STOCK_PREP_EXPORT_STATE_CHANGED: Object.freeze({
    zh: '导出过程中项目在写入或状态变了,没有交付半新半旧的文件。',
    en: 'The project was written or its state moved during the export, so no half-old, half-new file was delivered.',
    zhNext: '稍后再导出一次。',
    enNext: 'Export again shortly.',
  }),
  STOCK_PREP_EXPORT_GATE_INVALID: Object.freeze({
    zh: '系统内部检查没通过,什么都没有导出。',
    en: 'An internal check did not pass, so nothing was exported.',
    zhNext: '请把报错代码给平台管理员。',
    enNext: 'Give the platform admin the error code.',
  }),
  // PR-5 — the handoff's terminal hop.
  STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE: Object.freeze({
    zh: '本项目分批拉取还没完成,最后一步通知暂不能发出;什么都没有发送。',
    en: 'This project’s batch refresh is not finished, so the final notification cannot be sent yet; nothing was sent.',
    zhNext: '等拉取人员处理完并核对后再发。',
    enNext: 'Send it after the puller has finished and checked.',
  }),
  // PR-3b — the large lane's job-level refusals (also in STOCK_PREP_LARGE_BOM_ERROR_PLAIN, which the large panel reads first).
  LARGE_BOM_APPLY_PLAN_SUSPENDED: Object.freeze({
    zh: '这个大 BOM 作业的计划已挂起(有待拉取人员确认的项),没有写入。',
    en: 'This large-BOM job’s plan is suspended (items await the puller’s confirmation), so it was not written.',
    zhNext: '拉取人员在「物料变更确认」里处理完后,重新展开。',
    enNext: 'After the puller decides them on “Material Changes”, expand again.',
  }),
  LARGE_BOM_APPLY_GOVERNANCE_UNCONSULTED: Object.freeze({
    zh: '这个大 BOM 作业没有经过分批拉取检查,没有写入。',
    en: 'This large-BOM job was not checked by the batch refresh, so it was not written.',
    zhNext: '请重新展开;一直这样请联系平台管理员。',
    enNext: 'Expand again; if it keeps happening, ask the platform admin.',
  }),
  // PR-6 — a generic configured writer (pipeline, write-back) refused by a governed stock-prep sheet.
  METASHEET_MULTITABLE_STOCK_PREP_GOVERNED_SHEET: Object.freeze({
    zh: '这张备料表受分批拉取保护,通用写入(流水线/回写)被拒绝;什么都没有写。',
    en: 'This stock-prep sheet is protected by the batch refresh, so generic writes (pipelines, write-back) are refused; nothing was written.',
    zhNext: '备料表只由备料拉取写入;需要改写请联系负责人。',
    enNext: 'Only the stock-prep pull writes this sheet; ask the owner if it must be changed.',
  }),
  STOCK_PREP_GOVERNED_SHEET_PROBE_UNWIRED: Object.freeze({
    zh: '服务端没有接通备料表保护检查,通用写入没有进行;什么都没有写。',
    en: 'The server’s stock-prep sheet protection check is not wired, so the generic write did not run; nothing was written.',
    zhNext: '请联系平台管理员。',
    enNext: 'Ask the platform admin.',
  }),
  STOCK_PREPARATION_CONFIRM_REQUEST_FAILED: Object.freeze({
    zh: '这一步没有保存成功,数据没有变化。',
    en: 'That did not save; nothing was changed.',
    zhNext: '过一会儿再点一次;如果一直这样,把下面的报错代码给管理员。',
    enNext: 'Try again shortly; if it keeps happening, give an administrator the code below.',
  }),
  // A 200 whose body is not a queue at all — an unparseable payload, an envelope with no data, the
  // HTML an SPA-fallback proxy answers with. READ-SHAPED on purpose: nothing was being saved, so the
  // generic 「这一步没有保存成功」 would answer a question nobody asked. It exists so the queue view
  // can say 「读不出来」 instead of rendering a fabricated empty list as 「都清了」 (G4).
  STOCK_PREPARATION_DECISION_QUEUE_UNREADABLE: Object.freeze({
    zh: '这份待确认清单没读回来,所以下面暂时什么都不显示——不代表没有要处理的事。',
    en: 'The list of items to confirm did not come back, so nothing is shown below — that does not mean there is nothing waiting.',
    zhNext: '点上面的「刷新列表」再试一次;如果一直这样,把下面的报错代码给管理员。',
    enNext: 'Press 刷新列表 above to try again; if it keeps happening, give an administrator the code below.',
  }),
  // The decision was saved, only the list read right after it failed: 「没有保存成功」 would make people save again.
  STOCK_PREPARATION_DECISION_SAVED_LIST_UNREAD: Object.freeze({
    zh: '这一条已经保存好了,只是最新的列表没有读回来。',
    en: 'This one is saved; only the updated list did not come back.',
    zhNext: '不用再保存一次。点「刷新列表」看现在的情况。',
    enNext: 'There is no need to save it again. Press Refresh the list to see how things stand now.',
  }),
  FORBIDDEN: Object.freeze({
    zh: '当前账号没有做这件事的权限。',
    en: 'This account is not allowed to do that.',
    zhNext: '这要找管理员给您的角色加"备料操作"权限;权限只能按角色给,给个人不生效。',
    enNext: 'Ask an administrator to add stock-prep operate permission to your role — permissions are granted by role, never to an individual.',
  }),
  EXCEPTION_BULK_MIXED_TYPES: Object.freeze({
    zh: '选中的行不是同一类问题,批量处理要求同一类。',
    en: 'The selected rows are not the same kind of problem; a bulk action needs one kind.',
    zhNext: '按问题类型重新勾选,同一批只选一种。',
    enNext: 'Re-select by problem type — one kind per batch.',
  }),
  CONFIRM_UNIT_CANDIDATE_NOT_FOUND: Object.freeze({
    zh: '这条建议已经过期(数据在您查看期间变了),请刷新后重看。',
    en: 'This suggestion is out of date (the data changed while you were looking) — refresh and read it again.',
    zhNext: '刷新列表后再选一次;不是您操作错了。',
    enNext: 'Refresh the list and pick again — nothing you did was wrong.',
  }),
  // The 409 the ledger raises when the row moved under the reader. Not a fault of either person —
  // two people looked at the same queue, and one of them acted first.
  CONFIRMATION_DECISION_ACTION_CONFLICT_MISMATCH: Object.freeze({
    zh: '这条在您看的时候被别人处理过了。',
    en: 'Someone else handled this row while you had it open.',
    zhNext: '点一下「刷新」,按最新的再决定一次。',
    enNext: 'Press refresh and decide again against what it says now.',
  }),
  // Three answers to saving a decision on a row that changed after it was read. Not pending covers both a row
  // that somebody decided and one a sync closed; the row itself shows which.
  CONFIRMATION_DECISION_NOT_PENDING: Object.freeze({
    zh: '这一行已经定过了,或者因为数据变了已经作废。您这次选的没有保存,原来的结果没有变。',
    en: 'This row has already been decided, or was closed because the data changed. Your choice was not saved, and the earlier result is unchanged.',
    zhNext: '不用再点保存。看列表里这一行的「进展」就知道结果;如果还显示在等确认,点「刷新列表」。',
    enNext: 'There is no need to save again. "Where it stands" on this row shows the result; if it still says waiting, press Refresh the list.',
  }),
  CONFIRMATION_DECISION_REVISION_MISMATCH: Object.freeze({
    zh: '这一行的数据在您打开之后变了,您这次选的没有保存。',
    en: 'The data behind this row changed after you opened it, so your choice was not saved.',
    zhNext: '点「刷新列表」,按最新的情况重新定一次。',
    enNext: 'Press Refresh the list and decide again from what it shows now.',
  }),
  CONFIRMATION_DECISION_NOT_FOUND: Object.freeze({
    zh: '系统里找不到这一行了。如果您刚才点的是保存,没有存进去。',
    en: 'This row can no longer be found in the system. If you were saving it, it was not saved.',
    zhNext: '点「刷新列表」看现在还有哪些行;如果这一行还在、还是这样,把这条报错代码给管理员。',
    enNext: 'Press Refresh the list to see which rows are left; if this one is still there and this happens again, give an administrator this error code.',
  }),
  // The client-side code the export helper raises when the request itself did not come back. It is a
  // READ that produces a file: the important half is that no prep data moved.
  STOCK_PREPARATION_EXPORT_REQUEST_FAILED: Object.freeze({
    zh: '导出没有做完。',
    en: 'The export did not finish.',
    zhNext: '文件没有下载成功,数据没有变化。稍后再点一次;还是不行就把这条报错给管理员。',
    enNext: 'No file was downloaded and nothing in your data changed. Try again shortly; if it still fails, give an administrator this error.',
  }),
  // The 404 the export route raises when the project table itself has never had a stock-preparation
  // row written into it — a project that was pulled but never synced, or one whose 1137 rows are
  // still all sitting in the confirmation queue (2026-09-10 field report). This is a READ answer, not
  // a write failure: nothing was attempted and nothing changed. The generic export sentence above
  // ("导出没有做完") is a retry invitation that would never resolve here, so this gets its own words
  // naming the actual next step — clear the queue, then resync — instead of "try again".
  PREP_LINE_EXPORT_PROJECT_NOT_FOUND: Object.freeze({
    zh: '这个项目还没有写入过备料行,所以没有可导出的清单。',
    en: 'This project has never had a stock-preparation row written to it, so there is nothing to export yet.',
    zhNext: '先把「数据冲突确认」里待确认的行处理完,再请拉取人员从「项目列表」打开这个项目,点「从PLM拉取数据」把行写入,然后再导出。',
    enNext: 'Clear the pending rows in “Data Conflicts” first, then ask a puller to open this project from “Projects” and press “Pull data from PLM” to write the rows, and export again.',
  }),
  // The SAME 404, read off the status line instead of the body — raised by the export client when a
  // 404 comes back with no readable `error.code` (a proxy's own HTML 404, a stripped body). It cannot
  // claim the project-has-no-rows reading as fact, so it names it as the usual cause and names the
  // other one too; what it must NOT do is repeat 「稍后再点一次」, which is the one instruction that is
  // wrong under both readings. Still values-free, still claims nothing about a write.
  STOCK_PREPARATION_EXPORT_NOT_FOUND: Object.freeze({
    zh: '没有找到可以导出的清单,文件没有下载,数据也没有变化。',
    en: 'There was no list to export; no file was downloaded and nothing in your data changed.',
    zhNext: '最常见的原因是这个项目还没有写入过备料行:先把「数据冲突确认」里待确认的行处理完,再请拉取人员从「项目列表」打开这个项目,点「从PLM拉取数据」把行写入,然后再导出。如果这个项目确实已经写入过行,请把这条报错给管理员(可能是服务地址没通),重复点击不会有变化。',
    enNext: 'The usual cause is that this project has never had stock-preparation rows written to it: clear the pending rows in “Data Conflicts”, ask a puller to open this project from “Projects” and press “Pull data from PLM”, then export again. If this project definitely has rows already, give an administrator this error — the export address may not be reachable — and note that pressing the button again will not change the answer.',
  }),
  PREP_LINE_EXPORT_RECONCILIATION_INVALID: Object.freeze({
    zh: '无法核实项目行或对账列，未导出 BOM 对账明细。',
    en: 'The BOM reconciliation workbook could not be exported because the rows or columns could not be verified.',
    zhNext: '请让管理员核对项目范围和备料表的字段绑定。',
    enNext: 'Ask an administrator to check the project scope and field bindings.',
  }),
  // THE EXPORT'S TENANT WALL. The export now checks, before reading a single row, that the 备料主表
  // this deployment is bound to belongs to the caller's own factory (the same check 结转 runs). None
  // of these three is fixed by retrying and none of them is the operator's doing: the binding is
  // deployment configuration, so every sentence sends the person to an administrator and says plainly
  // that nothing was read, downloaded or changed. Values-free: no table id, no factory id.
  PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH: Object.freeze({
    zh: '这台系统绑定的备料主表不属于您的工厂,为保护数据没有导出;文件没有下载,数据也没有变化。',
    en: 'The stock-preparation table this system is bound to does not belong to your factory, so nothing was exported to protect the data; no file was downloaded and nothing changed.',
    zhNext: '这不是您操作的问题,再点也一样 —— 请把这条报错代码给管理员,请他们核对备料主表的绑定(先打开「数据来源与体检」，看「体检：这套部署缺什么」这一栏)。',
    enNext: 'This is not something you did, and pressing again will not change it — give an administrator this error code and ask them to check the stock-preparation table binding (open “Sources & Health Check” and see “Health check: what this deployment is missing” first).',
  }),
  PREP_LINE_EXPORT_TARGET_OWNER_UNKNOWN: Object.freeze({
    zh: '系统没法确认这台系统绑定的备料主表属于哪家工厂,为保护数据没有导出;文件没有下载,数据也没有变化。',
    en: 'The system could not establish which factory the bound stock-preparation table belongs to, so nothing was exported to protect the data; no file was downloaded and nothing changed.',
    zhNext: '再点也一样 —— 请把这条报错代码给管理员,请他们重新核对并登记备料主表的归属(先打开「数据来源与体检」，看「体检：这套部署缺什么」这一栏)。',
    enNext: 'Pressing again will not change it — give an administrator this error code and ask them to re-check and register who owns the stock-preparation table (open “Sources & Health Check” and see “Health check: what this deployment is missing” first).',
  }),
  PREP_LINE_EXPORT_PROVISIONING_UNAVAILABLE: Object.freeze({
    zh: '这台服务器缺少核对备料主表归属的功能,为保护数据没有导出;文件没有下载,数据也没有变化。',
    en: 'This server lacks the check that confirms who owns the stock-preparation table, so nothing was exported to protect the data; no file was downloaded and nothing changed.',
    zhNext: '这要平台管理员升级服务端,不是您这边能解决的;请把这条报错代码给管理员。',
    enNext: 'A platform administrator has to upgrade the server — this is not something you can fix; give an administrator this error code.',
  }),
  // 通知下一步. Each one says what happened to the CHAIN, because that is the only thing at stake —
  // none of these four touched a single prep row.
  STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER: Object.freeze({
    zh: '现在不是您这一步,所以不能通知下一步。',
    en: 'It is not your step right now, so you cannot hand it on.',
    zhNext: '看上面「轮到谁」,轮到您时这个按钮会自己亮。',
    enNext: 'Check "whose turn" above — the button lights up on its own once it is your turn.',
  }),
  STOCK_PREPARATION_HANDOFF_STEP_MISMATCH: Object.freeze({
    zh: '这一步已经有人往下交接过了,页面刷新后就是最新的。',
    en: 'Someone has already handed this step on; refresh the page and you will see where it stands.',
    zhNext: '刷新页面即可,不用重复操作。',
    enNext: 'Refresh the page — nothing further to do.',
  }),
  STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED: Object.freeze({
    zh: '这个部署还没有配置备料接力的步骤,通知下一步暂时用不了。',
    en: 'This deployment has no handoff chain set up yet, so notifying the next person is not available.',
    zhNext: '这要请平台管理员配置接力步骤,不是您这边能开的。',
    enNext: 'Ask a platform administrator to configure the handoff chain — this is not something you can turn on.',
  }),
  STOCK_PREPARATION_HANDOFF_STORE_UNAVAILABLE: Object.freeze({
    zh: '记录接力进度的地方现在读不到,交接没有发生,备料数据也没有变化。',
    en: 'The place that records the handoff could not be reached — the turn did not move, and nothing in your prep data changed.',
    zhNext: '过一会儿再试一次;还是不行就把报错代码给管理员。',
    enNext: 'Try again shortly; if it persists, give an administrator the code below.',
  }),
  // 通知下一步's TENANT WALL (#6121). Before it checks that the project exists, the advance now
  // checks that the 备料主表 this deployment is bound to belongs to the caller's own factory — the same
  // check 结转 and 按项目导出物料 run, so these three mirror the PREP_LINE_EXPORT_TARGET_* rows above in
  // tone and remedy. None of them is fixed by retrying and none is the operator's doing: the binding is
  // deployment configuration. Without a row here they fell through to the generic write sentence and
  // its 「过一会儿再点一次」, which is the one instruction that is wrong for all three. Each says what
  // happened to the CHAIN — the turn did not move, nobody was told — and that no prep row changed.
  // The admin's first step is 「体检：这套部署缺什么」 (the preflight on 数据来源与体检): it asks the
  // same ownership question (blocker STOCK_PREP_CARRY_TARGET_NOT_OWNED, whose detail quotes this
  // route's code), so the admin checks the fact the operator was refused on.
  // Values-free: no table id, no factory id.
  STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH: Object.freeze({
    zh: '这台系统绑定的备料主表不属于您的工厂,为保护数据没有通知下一步;交接没有发生,备料数据也没有变化。',
    en: 'The stock-preparation table this system is bound to does not belong to your factory, so the next person was not notified, to protect the data; the turn did not move and nothing in your prep data changed.',
    zhNext: '这不是您操作的问题,再点也一样 —— 请把这条报错代码给管理员,请他们核对备料主表的绑定(先打开「数据来源与体检」,看「体检：这套部署缺什么」这一栏)。',
    enNext: 'This is not something you did, and pressing again will not change it — give an administrator this error code and ask them to check the stock-preparation table binding (first look at "Health check: what this deployment is missing" under Sources & Health Check).',
  }),
  STOCK_PREPARATION_HANDOFF_TARGET_OWNER_UNKNOWN: Object.freeze({
    zh: '系统没法确认这台系统绑定的备料主表属于哪家工厂,为保护数据没有通知下一步;交接没有发生,备料数据也没有变化。',
    en: 'The system could not establish which factory the bound stock-preparation table belongs to, so the next person was not notified, to protect the data; the turn did not move and nothing in your prep data changed.',
    zhNext: '再点也一样 —— 请把这条报错代码给管理员,请他们重新核对并登记备料主表的归属(先打开「数据来源与体检」,看「体检：这套部署缺什么」这一栏)。',
    enNext: 'Pressing again will not change it — give an administrator this error code and ask them to re-check and register who owns the stock-preparation table (first look at "Health check: what this deployment is missing" under Sources & Health Check).',
  }),
  STOCK_PREPARATION_HANDOFF_PROVISIONING_UNAVAILABLE: Object.freeze({
    zh: '这台服务器缺少核对备料主表归属的功能,为保护数据没有通知下一步;交接没有发生,备料数据也没有变化。',
    en: 'This server lacks the check that confirms who owns the stock-preparation table, so the next person was not notified, to protect the data; the turn did not move and nothing in your prep data changed.',
    zhNext: '这要平台管理员升级服务端,不是您这边能解决的;请把这条报错代码给管理员。',
    enNext: 'A platform administrator has to upgrade the server — this is not something you can fix; give an administrator this error code.',
  }),
  // H13 — THE TENANCY REFUSALS, WHICH BOTH PLANES CAN RAISE AND NEITHER HAD WORDS FOR.
  //
  // These reach the queue AND the board, so they live in the shared table and are worded to claim
  // nothing about a write. Without a row here the board fell through to its read generic, 「没能读到
  // …请稍后再试一次」, which invites a person to retry forever a refusal that will never change:
  // a platform admin has no tenant this minute and will have none next minute either. The sentence
  // has to say the account is the reason, and that waiting is not the fix.
  OPERATOR_SCOPE_TENANT_REQUIRED: STOCK_PREP_NO_FACTORY_PLAIN,
  // The plugin's general tenant check says the same about the same account.
  TENANT_CONTEXT_REQUIRED: STOCK_PREP_NO_FACTORY_PLAIN,
  OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED: Object.freeze({
    // Not "it is not on the roster": the server also answers this when it could not read the roster.
    zh: '系统没能确认这个账号属于这家工厂,所以不显示这里的数据。请找管理员确认账号归属。',
    en: 'The system could not confirm that this account belongs to this factory, so the data here is not shown. Ask an administrator to check which factory the account belongs to.',
    zhNext: '找管理员确认这个账号该归到哪家工厂。',
    enNext: 'Ask an administrator which factory this account should belong to.',
  }),
  // W4 — THE OTHER TWO TENANCY REFUSALS, WHICH HAD NO WORDS OF THEIR OWN.
  //
  // The scope has raised these three as a family since #5445, but only TENANT_REQUIRED had a row
  // here; the other two fell through to the generic 「这一步没有保存成功,数据没有变化。」 — which is
  // a WRITE sentence, wrong on a read, and (worse) says nothing a person can act on. Both of these
  // have a specific, different remedy, and the copy is worth nothing if it does not name it: one is
  // fixed by signing in again, the other by asking for the right factory. Neither is fixed by
  // retrying, and neither is a fault to report to us.
  OPERATOR_SCOPE_TENANT_CONTRADICTED: Object.freeze({
    zh: '登录令牌里的工厂与请求里的不一致,请重新登录后再试。',
    en: 'The factory in your sign-in token does not match the one in the request — sign in again and retry.',
    zhNext: '退出后重新登录一次即可,不是数据出了问题。',
    enNext: 'Sign out and sign back in — nothing about your data is wrong.',
  }),
  OPERATOR_SCOPE_TENANT_MISMATCH: Object.freeze({
    zh: '请求指定的工厂与您的账号不一致,请切回您所属的工厂。',
    en: 'The request names a different factory from the one your account belongs to — switch back to your own factory.',
    zhNext: '切回您自己工厂的项目号再试一次。',
    enNext: 'Switch back to a project number under your own factory and try again.',
  }),
  // 一个项目一张备料表 (ADR adr-stock-prep-project-sheets-20261008 §4; S2, register R-36). The refusals
  // the project-sheet routes and the per-project resolution can answer. Each one names who acts next;
  // none of them is cleared by pressing again, so none of them says 「稍后再试」. Values-free: no
  // project number, no sheet id.
  STOCK_PREPARATION_PROJECT_SHEETS_DISABLED: Object.freeze({
    zh: '这套系统还没有开启「一个项目一张备料表」,所以这里没有每个项目自己的备料表。',
    en: 'This system has not switched on "one stock-preparation sheet per project", so there is no per-project sheet here.',
    zhNext: '照常用就行:拉取和填写都按原来的方式走。要开启请找平台管理员(这是部署设置,不是故障)。',
    enNext: 'Carry on as before — pulling and filling work the way they always have. To switch it on, ask a platform administrator (it is a deployment setting, not a fault).',
  }),
  STOCK_PREPARATION_PROJECT_ABSENT: Object.freeze({
    zh: '这个项目还没有自己的备料表,所以这一步没有做,什么都没有改动。',
    en: 'This project does not have its own stock-preparation sheet yet, so nothing was done and nothing changed.',
    zhNext: '首次拉取会先查询 PLM，找到可拉取的物料后自动建表。写入明细前会请您确认。',
    enNext: 'The first pull checks PLM and creates the sheet only when materials are found. You can review the rows before writing.',
  }),
  // S4 fix round 1: archiving stops the PULL, the decisions and the handoff — it does NOT freeze the
  // grid (grants are untouched; 「打开(已归档)」 still deep-links to the fill view), so no sentence may
  // say the sheet cannot be filled in.
  STOCK_PREPARATION_PROJECT_ARCHIVED: Object.freeze({
    zh: '这个项目的备料表已经归档,不能再拉取、确认裁决或通知下一步,所以这一步没有做,什么都没有改动。',
    en: 'This project’s stock-preparation sheet is archived, so it can no longer be pulled into and its decisions and handoff are paused; this step was not done and nothing changed.',
    zhNext: '表本身还在,有这张表权限的人仍可以打开并照常填写。要恢复拉取和裁决,请联系拉取人员恢复这张表;不会新建第二张表。',
    enNext: 'The sheet itself is still there, and anyone with access to it can still open it and fill it in. To pull or decide again, ask a pull operator to restore it; a second sheet is never created.',
  }),
  STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND: Object.freeze({
    zh: 'PLM 中未找到该项目，请核对完整项目号。',
    en: 'Project not found in PLM. Check the full project number.',
    zhNext: '未创建备料表。修改项目号后可重新拉取。',
    enNext: 'No sheet was created. Correct the number and try again.',
  }),
  STOCK_PREPARATION_PLM_PROJECT_EMPTY: Object.freeze({
    zh: 'PLM 中的项目没有可拉取的物料。请在物料就绪后再拉取。',
    en: 'This PLM project has no materials to pull. Try again when the materials are ready.',
    zhNext: '未创建备料表。请核对项目的物料清单。',
    enNext: 'No sheet was created. Check the project BOM.',
  }),
  STOCK_PREPARATION_PLM_PROJECT_INCOMPLETE: Object.freeze({
    zh: 'PLM 中这个项目有一份启用的物料清单还没有下级物料明细，暂时不能拉取。',
    en: 'An active BOM in this PLM project has no component rows yet, so the project cannot be pulled.',
    zhNext: '未创建备料表。请在 PLM 中补全这份物料清单后再拉取，直接重试不会有变化。',
    enNext: 'No sheet was created. Complete that BOM in PLM, then pull again. Retrying alone will not help.',
  }),
  STOCK_PREP_READ_PAGE_INCOMPLETE: Object.freeze({
    zh: '本次读取可能已达 PLM 的单次上限，无法确认物料清单是否完整。没有写入数据。',
    en: 'We could not verify the full BOM. PLM may have reached its read limit. No data was written.',
    zhNext: '请联系管理员检查数据源的分页设置或调高读取上限，然后重新拉取。通过桥接程序读取时，单次上限最高 500 行。同一父件的直接子件超过 500 个时，需要改用支持分页的数据源。',
    enNext: 'Ask an administrator to check paging or raise the read limit, then pull again. Through the bridge agent, the limit cannot exceed 500 rows. If one assembly has more than 500 direct children, use a data source that supports paging.',
  }),
  STOCK_PREPARATION_PLM_PROJECT_CHECK_DENIED: Object.freeze({
    zh: '没有查询该 PLM 项目的权限。',
    en: 'You do not have permission to check this PLM project.',
    zhNext: '未创建备料表。请联系管理员核对数据源权限。',
    enNext: 'No sheet was created. Ask an administrator to check source permissions.',
  }),
  STOCK_PREPARATION_PLM_PROJECT_CHECK_FAILED: Object.freeze({
    zh: '暂时无法查询 PLM，请稍后重试。',
    en: 'PLM could not be checked. Please try again later.',
    zhNext: '未创建备料表。若多次失败，请联系管理员核对数据源。',
    enNext: 'No sheet was created. If this persists, ask an administrator to check the source.',
  }),
  // The check ran out of its own time before PLM showed any material for the project; nothing else is known to be wrong.
  STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW: Object.freeze({
    zh: '核对这个项目的物料超时了，规定时间内还没有查到物料。',
    en: 'Checking the materials of this project took too long; none were found in the time allowed.',
    zhNext: '未创建备料表。请稍后再拉取一次；若多次如此，请联系管理员查看 PLM 是否繁忙。',
    enNext: 'No sheet was created. Pull again in a moment. If it keeps happening, ask an administrator whether PLM is busy.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_LIMIT: Object.freeze({
    zh: '这家工厂的项目备料表已经到上限(含已归档的),这次没有新建。',
    en: 'This factory has reached the limit of per-project stock-preparation sheets (archived ones included), so no new sheet was created.',
    zhNext: '归档不会腾出位置。请联系平台管理员处理;再点一次不会有变化。',
    enNext: 'Archiving a sheet does not free a place. Ask a platform administrator — pressing again will not change it.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_EXISTS: Object.freeze({
    zh: '这个项目的备料表刚刚已经被建好了(可能是同事同时在建)。',
    en: 'This project’s stock-preparation sheet was created a moment ago (perhaps by a colleague at the same time).',
    zhNext: '不用再建,直接打开或拉取即可;不会出现两张表。',
    enNext: 'No need to create it again — open it or pull into it. There will never be two sheets.',
  }),
  // S4 (ADR §6, register R-38): the archive / restore refusals. A transition whose starting state no
  // longer holds (a colleague got there first) and a typed confirmation that does not match — none of
  // them changed anything, and none is cleared by pressing again.
  STOCK_PREPARATION_PROJECT_TARGET_REPLACED: Object.freeze({
    zh: '项目已重新建立，这次没有改动。',
    en: 'The project was recreated. Nothing changed.',
    zhNext: '请重新打开项目，核对后再确认。',
    enNext: 'Reopen the project and check it before confirming again.',
  }),
  STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED: Object.freeze({
    zh: '当前页面无法核对项目登记，这次没有改动。',
    en: 'This page cannot verify the project registration. Nothing changed.',
    zhNext: '请刷新页面，重新打开项目后再确认。若仍无法操作，请联系管理员。',
    enNext: 'Reload the page and reopen the project before confirming. If this persists, contact an administrator.',
  }),
  STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED: Object.freeze({
    zh: '这个项目的备料表已经是归档状态了(可能同事刚刚归档过),这次没有改动。',
    en: 'This project’s stock-preparation sheet is already archived (perhaps a colleague just archived it); nothing changed.',
    zhNext: '不用再归档;表里仍可以照常填写。要恢复拉取和裁决,请拉取人员恢复这张表。',
    enNext: 'No need to archive it again; the sheet can still be filled in as usual. To pull or decide again, a pull operator restores it.',
  }),
  STOCK_PREPARATION_PROJECT_NOT_ARCHIVED: Object.freeze({
    zh: '这个项目的备料表没有归档(可能同事刚刚恢复过),这次没有改动。',
    en: 'This project’s stock-preparation sheet is not archived (perhaps a colleague just restored it); nothing changed.',
    zhNext: '不用恢复,直接打开或拉取即可。',
    enNext: 'No need to restore it — open it or pull into it.',
  }),
  STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH: Object.freeze({
    zh: '确认时输入的项目号和这个项目对不上,所以没有归档也没有恢复,什么都没有改动。',
    en: 'The project number typed to confirm does not match this project, so nothing was archived or restored and nothing changed.',
    zhNext: '请照页面上显示的项目号原样再输入一次(字母大小写也要一致)。',
    enNext: 'Type the project number exactly as the page shows it (letter case included) and try again.',
  }),
  // S3 (ADR §5, register R-37): the project-level columns and the overview refresh. The 422 names
  // the FIELD (the page adds which one), never the value; the three overview refusals are deployment
  // states a retry does not clear.
  STOCK_PREPARATION_PROJECT_FIELDS_INVALID: Object.freeze({
    zh: '负责人、备注、计划完成里有一项不符合要求,这次没有保存,什么都没有改动。',
    en: 'One of owner, note or planned finish does not meet the rules, so nothing was saved and nothing changed.',
    zhNext: '改一下再保存:负责人最多 80 个字,备注最多 500 个字,计划完成要填一个真实的日期。',
    enNext: 'Fix it and save again: owner is at most 80 characters, note at most 500, and planned finish must be a real date.',
  }),
  STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT: Object.freeze({
    zh: '有人改过您正在编辑的项目信息。这次没有保存，草稿已保留。',
    en: 'Someone changed the project details you were editing. Nothing was saved. Your draft is still here.',
    zhNext: '请逐项核对最新值。保留草稿后，需要再点「保存」。',
    enNext: 'Review the latest value for each field. If you keep your draft, click Save again to apply it.',
  }),
  STOCK_PREPARATION_PROJECT_OVERVIEW_NOT_STAMPED: Object.freeze({
    zh: '系统没能确认项目总览表是只读的,为保护数据这次没有刷新,什么都没有改动。',
    en: 'The system could not confirm the project overview sheet is read-only, so it was not refreshed, to protect the data; nothing changed.',
    zhNext: '这不是您操作的问题,再点也一样 —— 请把这条报错代码给平台管理员(服务器需要升级)。',
    enNext: 'This is not something you did, and pressing again will not change it — give a platform administrator this error code (the server needs an upgrade).',
  }),
  STOCK_PREPARATION_PROJECT_OVERVIEW_SCHEMA_INCOMPLETE: Object.freeze({
    zh: '项目总览表缺了几列,这次没有刷新,什么都没有改动。',
    en: 'The project overview sheet is missing some columns, so it was not refreshed; nothing changed.',
    zhNext: '再点也一样 —— 请把这条报错代码给平台管理员核对总览表。各项目自己的备料表不受影响。',
    enNext: 'Pressing again will not change it — give a platform administrator this error code to check the overview sheet. Each project’s own sheet is unaffected.',
  }),
  // S3 fix round 1 (R6 / R8 / E2).
  STOCK_PREPARATION_PROJECT_OVERVIEW_ABSENT: Object.freeze({
    zh: '项目总览表还没建,这次没有刷新,什么都没有改动。',
    en: 'The project overview has not been created yet, so nothing was refreshed and nothing changed.',
    zhNext: '请拉取人员点「建立项目总览」(建第一张项目表时也会自动建);建好之后再刷新。',
    enNext: 'Ask a pull operator to press "Create the project overview" (it is also created with the first project sheet), then refresh.',
  }),
  STOCK_PREPARATION_PROJECT_OVERVIEW_HOST_UNSUPPORTED: Object.freeze({
    zh: '这套服务器还不能把项目总览表设成只读,为保护数据这次什么都没有建、没有改。',
    en: 'This server cannot make the project overview read-only yet, so nothing was created or changed, to protect the data.',
    zhNext: '再点也一样 —— 需要平台管理员升级服务器;请把这条报错代码给管理员。',
    enNext: 'Pressing again will not change it — a platform administrator has to upgrade the server; give an administrator this error code.',
  }),
  // S3 fix round 2 (F4): the refresh never waits for another overview update; it says so and does nothing.
  // Follow-ups 2 fix round 2: the next step promises nothing about the running update's outcome — that run can
  // itself end 503 INCOMPLETE, so it only says to press again later and read the answer.
  STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY: Object.freeze({
    zh: '项目总览表正在被另一次更新改写,这次刷新没有做任何事,什么都没有改动。',
    en: 'The project overview is being updated by another run right now, so this refresh did nothing and nothing changed.',
    zhNext: '稍等一会儿再点「刷新项目总览」,看那次更新的结果;那次更新不一定能写完全部项目。',
    enNext: 'Wait a moment and press "Refresh the project overview" again to see how that update ended; it may not write every project.',
  }),
  // S3 follow-up C: the refresh wrote some rows but could not write every project — the overview is NOT current.
  // Follow-ups 2 (item 2): the next line promises only what is true across a server restart — a refresh redoes
  // every project (the server's in-process "still to retry" list is lost on restart, so it is never promised).
  STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE: Object.freeze({
    zh: '项目总览表这次只刷新了一部分,有的项目没能写进去,所以总览还不是最新的。',
    en: 'The project overview was only partly refreshed: some projects could not be written, so the overview is not current yet.',
    zhNext: '有项目没写进去,稍后再点「刷新项目总览」会重做全部项目。如果一直这样,请把这条报错代码给平台管理员。',
    enNext: 'Some projects were not written; pressing "Refresh the project overview" again a little later redoes every project. If it keeps happening, give a platform administrator this error code.',
  }),
  STOCK_PREPARATION_PROJECT_ROUTE_FAILED: Object.freeze({
    zh: '这一步没有完成,请稍后再试一次。',
    en: 'This step did not complete; try again in a moment.',
    zhNext: '如果一直这样,请把这条报错代码给平台管理员。',
    enNext: 'If it keeps happening, give a platform administrator this error code.',
  }),
  // 2026-10-10 audit: the ONE values-free 500 every other stock-prep / table-action route answers when something
  // untyped went wrong on the server. Deliberately does NOT say "nothing changed": a write route can fail part
  // way, so the reader is told to look before retrying. The server sentence behind it is fixed English and is
  // never shown; this is.
  STOCK_PREPARATION_ROUTE_FAILED: Object.freeze({
    zh: '这一步没能完成,服务器那边出了问题。',
    en: 'This step could not be completed — something went wrong on the server.',
    zhNext: '先刷新看一下结果再决定要不要重试;如果一直这样,请把这条报错代码给平台管理员。',
    enNext: 'Refresh and check the result before trying again; if it keeps happening, give a platform administrator this error code.',
  }),
  STOCK_PREPARATION_PROJECT_OVERVIEW_PROVISIONING_UNAVAILABLE: Object.freeze({
    zh: '这套系统还建不了项目总览表,这次没有刷新,什么都没有改动。',
    en: 'This system cannot create the project overview sheet yet, so nothing was refreshed and nothing changed.',
    zhNext: '需要平台管理员升级服务器;这不是您能修的,请把这条报错代码给管理员。',
    enNext: 'A platform administrator has to upgrade the server — this is not something you can fix; give an administrator this error code.',
  }),
  STOCK_PREPARATION_PROJECT_NO_REQUIRED: Object.freeze({
    zh: '这一步需要先填项目号。',
    en: 'This step needs a project number first.',
    zhNext: '填上项目号再试一次;什么都没有改动。',
    enNext: 'Enter the project number and try again; nothing was changed.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_PACK_INCOMPLETE: Object.freeze({
    zh: '这套系统的备料表带有客户自己的扩展列,但没有装过能把这些列带到新表的客户包,所以没有新建。',
    en: 'This system’s stock-preparation sheet carries the customer’s own extension columns, but no installed customer pack can bring them to a new sheet, so nothing was created.',
    zhNext: '请平台管理员先在「数据来源与体检」里给部署装上客户包,再回来新建;这不是您操作的问题。',
    enNext: 'Ask a platform administrator to install the customer pack on the deployment (under Sources & Health Check) first, then create the sheet — this is not something you did.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_PACK_INSTALL_FAILED: Object.freeze({
    zh: '新表上的客户扩展列没有装成,所以这张表还没有登记,也不能拉取。',
    en: 'The customer’s extension columns could not be added to the new sheet, so it has not been registered and cannot be pulled into yet.',
    zhNext: '可以再点一次(重试不会建出第二张表);还是不行就把报错代码给平台管理员,请他们看客户包。',
    enNext: 'You can press again (a retry never creates a second sheet); if it still fails, give a platform administrator the error code and ask them to check the customer pack.',
  }),
  // S2 fix round 1: the claim door for packs that govern column write permissions (the same door the
  // admin pack-install route has). Not a fault, and not fixed by pressing again — by a login whose
  // token carries the factory.
  STOCK_PREPARATION_PROJECT_TARGET_TENANT_CLAIM_REQUIRED: Object.freeze({
    zh: '这家工厂的客户包带有列写权限,建表或修复项目表需要用带工厂身份的登录;这次什么都没有建,也没有改动。',
    en: 'This factory’s customer pack carries column write permissions, so creating or repairing a project sheet needs a login that carries your factory; nothing was created or changed.',
    zhNext: '请用拉取人员自己工厂的账号重新登录(登录令牌里要带工厂)后再试;再点一次不会有变化。',
    enNext: 'Sign in again with the pull operator’s own factory account (the sign-in token must carry the factory), then try again — pressing again will not change it.',
  }),
  STOCK_PREPARATION_PROJECT_TARGET_PACK_TARGET_INVALID: Object.freeze({
    zh: '系统发现客户包要装到的不是这个项目自己的备料表,为保护数据没有装;什么都没有改动。',
    en: 'The system found the customer pack aimed at a sheet that is not this project’s own, so nothing was installed, to protect the data; nothing changed.',
    zhNext: '这不是您操作的问题,再点也一样 —— 请把这条报错代码给平台管理员。',
    enNext: 'This is not something you did, and pressing again will not change it — give a platform administrator this error code.',
  }),
  STOCK_PREPARATION_JOB_TARGET_STALE: Object.freeze({
    zh: '这个后台任务是按旧的备料表规划的,现在这个项目有了自己的表,所以没有继续,也没有写入。',
    en: 'This background job was planned against the old stock-preparation sheet; the project now has its own sheet, so the job stopped without writing.',
    zhNext: '回到上面重新拉取一次,系统会按新表重新规划;旧任务不用管。',
    enNext: 'Go back up and pull again — the system re-plans against the new sheet. Leave the old job alone.',
  }),
  TABLE_ACTION_TARGET_TENANT_MISMATCH: Object.freeze({
    zh: '这张备料表不属于您的工厂,为保护数据这一步没有做,什么都没有改动。',
    en: 'This stock-preparation sheet does not belong to your factory, so nothing was done, to protect the data; nothing changed.',
    zhNext: '这不是您操作的问题,再点也一样 —— 请把这条报错代码给平台管理员核对。',
    enNext: 'This is not something you did, and pressing again will not change it — give a platform administrator this error code.',
  }),
  TABLE_ACTION_TARGET_OWNER_UNKNOWN: Object.freeze({
    zh: '系统没法确认这张备料表属于哪家工厂,为保护数据这一步没有做,什么都没有改动。',
    en: 'The system could not establish which factory this stock-preparation sheet belongs to, so nothing was done, to protect the data; nothing changed.',
    zhNext: '再点也一样 —— 请把这条报错代码给平台管理员核对。',
    enNext: 'Pressing again will not change it — give a platform administrator this error code.',
  }),
  // The 503 the audit-vocabulary gate raises. It is a DEPLOYMENT state with a named fix, and the one
  // refusal on these routes that a retry genuinely does clear — after somebody runs the migration.
  STOCK_PREPARATION_AUDIT_VOCABULARY_UNAVAILABLE: Object.freeze({
    zh: '这套系统的数据库还差一次升级,所以这一步暂时不能记录、也就不能进行。请把这条报错给管理员,升级完再点一次就好。',
    en: 'This system’s database is one upgrade behind, so this step cannot be recorded and therefore cannot run. Show an administrator this message; once the upgrade is done, click again.',
    zhNext: '这不是您能修的;管理员升级完数据库,您再点一次就行。',
    enNext: 'This is not something you can fix — once an administrator finishes the upgrade, click again.',
  }),
})

export const STOCK_PREP_ERROR_GENERIC: StockPrepPlainEntry = Object.freeze({
  zh: '这一步没有保存成功,数据没有变化。',
  en: 'That did not save; nothing was changed.',
  zhNext: '过一会儿再点一次;如果一直这样,把下面的报错代码给管理员。',
  enNext: 'Try again shortly; if it keeps happening, give an administrator the code below.',
})

/**
 * 备料分批拉取第一期 step 4 PR-7 — the per-REASON readings of a code, keyed `<code>/<details.reason>` (the
 * `STOCK_PREP_LARGE_BOM_ERROR_REASON_PLAIN` precedent). One code covers states a person handles differently:
 * an export blocked by an in-flight lease is "wait, or have a puller preview to clear an abandoned one", one
 * blocked by an unchecked state is "the puller has to check first". Resolution: reason entry → code entry →
 * generic. Kept OUT of codeHelp.ts's table list on purpose: its keys are not bare codes a person copies.
 * VALUES-FREE: the reason is a clamped lower_snake token (confirmApi / projectSync clamp it), never a message.
 */
const RELOAD_THIS_ITEM: StockPrepPlainEntry = Object.freeze({
  zh: '这一项已经更新(新的计算换了记录),这次没有确认。',
  en: 'This item has been updated (a newer computation replaced the record), so it was not confirmed.',
  zhNext: '请重新阅读后再处理。',
  enNext: 'Read it again, then decide.',
})

const RUNBOOK_ONLY_OPEN: StockPrepPlainEntry = Object.freeze({
  zh: '这个项目有一条沿用关系已升级为专项修复,运行手册关闭之前不能确认、重新确认或放回普通刷新;什么都没有改动。',
  en: 'A relationship of this project was escalated to specialist repair; until the runbook closes it nothing can be confirmed, re-confirmed or released; nothing was changed.',
  zhNext: '请联系负责人按运行手册处理。',
  enNext: 'Ask the owner to handle it per the runbook.',
})

const PROTECTED_SPEC_WRITE_STOP: StockPrepPlainEntry = Object.freeze({
  zh: '规格更新已停止。有采购或仓库完成标记的物料，原规格保留在原行。',
  en: 'The specification update stopped. For materials marked complete by purchasing or the warehouse, the specification stays on the original row.',
  zhNext: '请先核对本次写入结果。若仍有待确认项，可继续核对或暂缓。',
  enNext: 'Check the write results first. You can review or defer any items still pending.',
})

export const STOCK_PREP_ERROR_REASON_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  // 批次标识 BI-1b (R-65): the per-sheet batch rule changed between this run's read and its first new row.
  'STOCK_PREP_PULL_BATCH_CONFLICT/settings_changed': Object.freeze({
    zh: '这张表的「首次批次」规则刚被修改,这次拉取停了下来。',
    en: 'The 首次批次 rule of this sheet was just changed, so this pull stopped.',
    zhNext: '请重新试算,按新规则再写入。',
    enNext: 'Preview again and write under the new rule.',
  }),
  // PR-5 pg review N1 — the one refusal an ORDINARY (not governed) project can meet: a write in flight, or an
  // abandoned lease of a crashed pull. Only a pull-tier preview clears an abandoned lease (the floor tier's is 403).
  'STOCK_PREP_EXPORT_BLOCKED/lease_in_flight': Object.freeze({
    // S6-3 (the S6-2 follow-up, R-91): holder-neutral — a recovery check also holds the write turn.
    zh: '这张表的写入正被占用(一次拉取正在写、一次恢复核对正在进行,或一次中断的拉取还占着写入);这时不导出,免得交出半新半旧的数据。什么都没有导出。',
    en: 'This sheet’s write turn is held (a pull is writing, a recovery check is running, or an interrupted pull still holds it); nothing is exported now, so no half-old, half-new data is delivered.',
    // PR-7b (PR-7 review N9): only an APPLICABLE preview clears it — the generation bump that clears an abandoned
    // lease runs only when the preview is about to issue a result that can be applied (http-routes.cjs
    // `projectWriteGenerationBinder`); a suspended or refused preview clears nothing.
    zhNext: '稍后再导出;如果一直如此,请拉取人员重新试算一次,而且要是一次能应用的试算(结果可以应用,没有被挂起或拒绝)——只有这样的试算才会清掉中断留下的占用(普通操作员的试算清不掉)。',
    enNext: 'Export again shortly; if it persists, ask a puller to preview once, and it must be a preview that can be applied (not suspended or refused) — only such a preview clears what an interrupted pull left (an operator’s cannot).',
  }),
  // The server notes "a write has started" before the first row changes; without that note it does not write on.
  'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE/write_mark': Object.freeze({
    zh: '系统没能记下这次写入已经开始，所以没有往下写。',
    en: 'The system could not record that this write had started, so it did not go on writing.',
    zhNext: '请稍后再拉取一次。一直这样，请联系平台管理员。',
    enNext: 'Pull again shortly. If it keeps happening, ask the platform admin.',
  }),
  'STOCK_PREP_EXPORT_BLOCKED/write_unfinished': Object.freeze({
    zh: '上次拉取没有写完,表里可能只有一部分数据,所以这次没有导出。',
    en: 'The last pull did not finish writing and the table may hold only part of the data, so nothing was exported.',
    zhNext: '请拉取人员再拉取一次,会接着写完,写完就可以导出;如果有人正在拉取,请等他写完再导出。再拉取后还是这样,请看拉取结果里没有写进去或要确认的行;处理不了请联系平台管理员。',
    enNext: 'Ask a puller to pull once more: the rest is then written and you can export. If someone is pulling right now, export when that is done. If this stays after another pull, look in the pull result for rows that were not written or need a decision; if you cannot settle them, contact the platform admin.',
  }),
  'STOCK_PREP_EXPORT_BLOCKED/state': Object.freeze({
    zh: '本项目的分批拉取还有未完成的状态(待确认、待执行、待恢复或待复核),正式导出已暂停;什么都没有导出。',
    en: 'This project’s batch refresh has an unfinished state (awaiting confirmation, execution, recovery or review), so the formal export is paused; nothing was exported.',
    zhNext: '请拉取人员处理完后再导出;不是重试能解决的。',
    enNext: 'The puller finishes it first; retrying does not help.',
  }),
  'STOCK_PREP_EXPORT_BLOCKED/not_settled': Object.freeze({
    zh: '本项目还没有核对过:需要拉取人员再试算一次,核对通过后才能正式导出。什么都没有导出。',
    en: 'This project has not been checked yet: a puller previews once more, and the formal export opens once the check passes. Nothing was exported.',
    zhNext: '请拉取人员点「核对」(再试算一次)。',
    enNext: 'Ask a puller to press “Check” (one more preview).',
  }),
  'STOCK_PREP_EXPORT_STATE_CHANGED/generation_moved': Object.freeze({
    zh: '导出过程中有一次写入或试算刚好结束,文件没有交付。',
    en: 'A write or preview finished while the export ran, so the file was not delivered.',
    zhNext: '稍后再导出一次。',
    enNext: 'Export again shortly.',
  }),
  'STOCK_PREP_EXPORT_STATE_CHANGED/lease_in_flight': Object.freeze({
    zh: '导出过程中这张表的写入被占用了(一次拉取开始写,或一次恢复核对开始),文件没有交付。',
    en: 'This sheet’s write turn was taken while the export ran (a pull started writing, or a recovery check started), so the file was not delivered.',
    zhNext: '等它结束后再导出。',
    enNext: 'Export again after it finishes.',
  }),
  'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE/write_unfinished': Object.freeze({
    zh: '上次拉取没有写完，这次没有交接。',
    en: 'The last pull did not finish writing, so nothing was handed over.',
    zhNext: '请拉取人员再拉取一次，写完后再交接。再拉取后还是这样，请看拉取结果里没有写进去或要确认的行；处理不了请联系平台管理员。',
    enNext: 'Ask a puller to pull once more. Hand over after the write finishes. If this stays after another pull, look in the pull result for rows that were not written or need a decision; if you cannot settle them, contact the platform admin.',
  }),
  // S6-3 (the S6-2 follow-up, R-91): the handoff's TERMINAL hop refused on a held write turn — holder-neutral: during a
  // recovery check (or right after its close, before the release) it is NOT a pull writing.
  'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE/lease_in_flight': Object.freeze({
    zh: '这张表的写入正被占用(一次拉取正在写、一次恢复核对正在进行,或一次中断的拉取还占着写入),最后一步通知暂不能发出;什么都没有发送。',
    en: 'This sheet’s write turn is held (a pull is writing, a recovery check is running, or an interrupted pull still holds it), so the final notification cannot be sent yet; nothing was sent.',
    zhNext: '稍后再发;如果一直如此,请拉取人员到「物料变更确认」看看有没有未结束的执行,或重新试算一次。',
    enNext: 'Send it again shortly; if it persists, ask a puller to look for an unfinished execution on “Material Changes”, or to preview once more.',
  }),
  'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE/state_changed': Object.freeze({
    zh: '检查最后一步时这张表的写入状态刚好变了,最后一步通知没有发出;什么都没有发送。',
    en: 'This sheet’s write state moved while the final step was being checked, so the final notification was not sent; nothing was sent.',
    zhNext: '稍后再发一次。',
    enNext: 'Send it again shortly.',
  }),
  // S6-3 (step-6 design §3.6 step 3): why an execution is not unfinished any more.
  'STOCK_PREP_REFRESH_EXECUTION_NOT_UNFINISHED/verified_closed': Object.freeze({
    zh: '这次执行已经核对并结束了(可能是别人刚结束的);什么都没有改动。',
    en: 'This execution has already been checked and closed (perhaps by someone else just now); nothing was changed.',
    zhNext: '请重新读取执行记录;结束之后要重新试算。',
    enNext: 'Read the executions again; preview again after a close.',
  }),
  'STOCK_PREP_REFRESH_EXECUTION_NOT_UNFINISHED/execution_finished': Object.freeze({
    zh: '这次执行其实已经正常结束了,不需要恢复;什么都没有改动。',
    en: 'This execution actually finished normally; there is nothing to recover and nothing was changed.',
    zhNext: '请重新读取执行记录,再重新试算。',
    enNext: 'Read the executions again, then preview again.',
  }),
  // F-19: 'preview again', with the reason shown — never 「没能连上取数」.
  'STOCK_PREP_PULL_STATE_MOVED/execution_finished_during_preview': Object.freeze({
    zh: '试算期间,这个项目的一次写入刚好结束;这次试算作废,什么都没有写。',
    en: 'A write of this project finished while this preview ran; the preview is void and nothing was written.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  'STOCK_PREP_PULL_STATE_MOVED/decision_version': Object.freeze({
    zh: '试算期间,有人刚确认或结束了沿用关系;这次试算作废,什么都没有写。',
    en: 'Someone just confirmed or ended a relationship while this preview ran; the preview is void and nothing was written.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  'STOCK_PREP_PULL_STATE_MOVED/projection_inconsistent': Object.freeze({
    zh: '试算期间沿用关系的记录刚好变动;这次试算作废,什么都没有写。',
    en: 'The relationship records moved while this preview ran; the preview is void and nothing was written.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  // The carry-confirm lane's O-15 refusal (the confirmation queue's carry confirm meets it).
  'STOCK_PREP_PULL_SUSPENDED/runbook_only_hold': Object.freeze({
    zh: '这个项目有一条沿用关系在做专项修复,人工填写的搬运暂停到运行手册关闭;什么都没有写。',
    en: 'A relationship of this project is under specialist repair, so carrying human entries is paused until the runbook closes it; nothing was written.',
    zhNext: '请联系负责人。',
    enNext: 'Ask the owner.',
  }),
  // 备料分批拉取第一期 step 5 PR-8: the change plan's finer readings.
  'STOCK_PREP_CHANGE_PLAN_STALE/hold_set_moved': Object.freeze({
    zh: '确认之前又有一次试算改变了待确认项;这次没有确认。',
    en: 'A newer preview changed the holds before this confirm; nothing was confirmed.',
    zhNext: '请重新打开变更计划再确认。',
    enNext: 'Reopen the change plan and confirm again.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/source_moved': Object.freeze({
    zh: '确认之前来源又变了;这次没有确认。',
    en: 'The source changed again before this confirm; nothing was confirmed.',
    zhNext: '请重新试算,再打开变更计划确认。',
    enNext: 'Preview again, then reopen the change plan and confirm.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/plan_fingerprint': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/hold_set_incomplete': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/hold_fingerprint': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/plan_invalidated': Object.freeze({
    zh: '已确认的变更计划因来源或表里的内容又变了而失效,这次没有写入任何内容。',
    en: 'The confirmed change plan was voided because the source or the sheet moved again; nothing was written.',
    zhNext: '请重新试算,看过新的变化后重新确认。',
    enNext: 'Preview again, read the new change and confirm it again.',
  }),
  // PR-8 review fix B1: plan_replaced / plan_written reach the APPLY of a run bound to a confirmed plan (never a confirm),
  // so they say what stopped — not RELOAD_THIS_ITEM's 「这次没有确认」.
  'STOCK_PREP_CHANGE_PLAN_STALE/plan_replaced': Object.freeze({
    zh: '这次试算绑定的变更计划已经被替换(又有新的确认或新的计算),这一步停了下来。',
    en: 'The change plan this preview was bound to has been replaced (a newer confirm or computation), so this step stopped.',
    zhNext: '请重新试算;如果内容又变了,请拉取人员重新确认变更计划。',
    enNext: 'Preview again; if the change moved, the puller confirms the change plan again.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/plan_written': Object.freeze({
    zh: '本次试算关联的计划已经进入复核流程，当前步骤已停止。',
    en: 'The plan linked to this preview has already entered review. This step stopped.',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  // PR-8 review fix B1: the version fence's remaining stops (register R-63 ①, ANY project's apply). Neutral about what
  // landed — rows written before the stop stay written (the result's counts say how many); no 变更计划 advice.
  'STOCK_PREP_CHANGE_PLAN_STALE/record_missing': Object.freeze({
    zh: '写入时发现试算时依据的一行已经不在表里了,写入已停止。',
    en: 'While writing, a row the preview was computed against was no longer in the sheet; writing stopped.',
    zhNext: '请重新试算后再应用;已写入的行数见结果。',
    enNext: 'Preview again, then apply; the rows already written are in the result.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/record_replaced': Object.freeze({
    zh: '写入时发现试算时依据的一行被删掉后又新建了一行,写入已停止。',
    en: 'While writing, a row the preview was computed against had been deleted and re-created; writing stopped.',
    zhNext: '请重新试算后再应用;已写入的行数见结果。',
    enNext: 'Preview again, then apply; the rows already written are in the result.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/duplicate_target_key': Object.freeze({
    zh: '写入时发现表里同一个键出现了两行,写入已停止。',
    en: 'While writing, the sheet held two rows under one key; writing stopped.',
    zhNext: '请重新试算;如果仍提示重复,请负责人处理表里的重复行。',
    enNext: 'Preview again; if the duplicate is still reported, ask the owner to resolve the duplicate rows.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/machine_columns_moved': Object.freeze({
    zh: '写入时发现系统维护的列在试算之后被改动了,写入已停止(不会盲目重试,也不会覆盖人工填写)。',
    en: 'While writing, a column the system maintains was found changed since the preview; the write stopped (no blind retry, no human entry overwritten).',
    zhNext: '请重新试算后再应用;已写入的行数见结果。',
    enNext: 'Preview again, then apply; the rows already written are in the result.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/version_conflict_repeated': Object.freeze({
    zh: '写入时同一行连续两次被别人改动,写入已停止,没有盲目重试。',
    en: 'The same row was changed by someone else twice during the write; the write stopped without a blind retry.',
    zhNext: '请稍后重新试算再应用。',
    enNext: 'Preview again a little later, then apply.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/protected_spec_change': PROTECTED_SPEC_WRITE_STOP,
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/runbook_only_hold_open': RUNBOOK_ONLY_OPEN,
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/protected_spec_change': Object.freeze({
    zh: '有物料带有采购或仓库完成标记，本次整批规格更新未放行，原规格保留在原行。',
    en: 'Some materials are marked complete by purchasing or the warehouse. The batch specification update was blocked, and the specification stays on the original row.',
    zhNext: '可继续核对规格变化或暂缓。',
    enNext: 'Review the specification changes or defer the items.',
  }),
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/reduction_requires_review': Object.freeze({
    zh: '未完成数量尚未核实，暂不能减量。计划未确认，原数量保留。',
    en: 'The unfinished quantity is unverified, so the reduction is on hold. The plan was not confirmed and quantities are unchanged.',
    zhNext: '请按型号核对完成情况和可减量，未核实的减量项先留待确认。',
    enNext: 'Check completion and the maximum reduction for each model. Leave unverified reductions pending.',
  }),
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/record_unbound': Object.freeze({
    zh: '有一行变化找不到对应的表记录,不能确认;什么都没有改动。',
    en: 'A changed row cannot be bound to its sheet record, so it cannot be confirmed; nothing was changed.',
    zhNext: '请联系负责人检查这张表。',
    enNext: 'Ask the owner to check this sheet.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_BLOCKED/hold_open': Object.freeze({
    zh: '这个项目又出现了新的待确认项,要先处理它,复核才能完成;这次没有复核。',
    en: 'A new hold appeared on this project; it must be handled before the review can complete, and nothing was reviewed now.',
    zhNext: '先处理新的待确认项(需要时一起确认为新的变更计划),再回来复核。',
    enNext: 'Handle the new hold first (confirm it into a new change plan if needed), then come back to review.',
  }),
  // 备料分批拉取第一期 step 5 PR-9: the finer readings the change-plan and review sections can meet (R-77).
  'STOCK_PREP_CHANGE_PLAN_STALE/no_content_hold': Object.freeze({
    zh: '这个项目现在没有待确认的内容变化了,这次没有确认。',
    en: 'This project has no open content change any more, so nothing was confirmed.',
    zhNext: '请重新读取变更计划。',
    enNext: 'Read the change plan again.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/candidate_set': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/candidate': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/continuation_moved': Object.freeze({
    zh: '确认之前,有一条相关的沿用关系变了;这次没有确认。',
    en: 'A related relationship changed before this confirm, so nothing was confirmed.',
    zhNext: '请重新读取变更计划后再确认。',
    enNext: 'Read the change plan again, then confirm.',
  }),
  'STOCK_PREP_CHANGE_PLAN_STALE/plan_moved': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_PLAN_STALE/state_row_absent': Object.freeze({
    zh: '找不到这个项目最近一次试算的记录,这次没有确认。',
    en: 'This project’s latest preview record was not found, so nothing was confirmed.',
    zhNext: '请重新试算,再打开变更计划确认。',
    enNext: 'Preview again, then reopen the change plan and confirm.',
  }),
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/too_many_records': Object.freeze({
    zh: '涉及的行超过 5000 行,不能作为一份变更计划确认;请联系负责人。',
    en: 'More than 5000 rows are involved, so this cannot be confirmed as one change plan; ask the owner.',
    zhNext: '什么都没有改动。',
    enNext: 'Nothing was changed.',
  }),
  'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED/reconfirm_not_admissible': Object.freeze({
    zh: '其中一条沿用关系的这种变化第一期不能确认;什么都没有改动。',
    en: 'Phase 1 cannot confirm this kind of change on one of the relationships; nothing was changed.',
    zhNext: '请联系负责人。',
    enNext: 'Ask the owner.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/echo_moved': Object.freeze({
    zh: '页面显示的内容与复核登记值不一致，本次未完成复核。',
    en: 'The displayed content differs from the values registered for review. The review was not completed.',
    zhNext: '请重新读取变更计划,看过当前差异后再复核。',
    enNext: 'Read the change plan again and the current difference, then review.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/plan_replaced': Object.freeze({
    zh: '这份变更已被新的变更计划合并,请复核新的计划。',
    en: 'This change was absorbed into a newer change plan; review the new plan.',
    zhNext: '请重新读取变更计划。',
    enNext: 'Read the change plan again.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/already_reviewed': Object.freeze({
    zh: '这份变更已经复核过了。',
    en: 'This change has already been reviewed.',
    zhNext: '请重新读取变更计划;如果写入后还没核对,请到项目备料页点「核对」。',
    enNext: 'Read the change plan again; if it was not checked after the write, press “Check” on the project page.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/not_written': Object.freeze({
    zh: '这份变更计划尚未进入待复核状态，暂不能复核。',
    en: 'This change plan is not ready for review.',
    zhNext: '请重新读取变更计划，核对执行历史后按当前状态处理。',
    enNext: 'Reload the plan and check execution history before acting on its current status.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/plan_moved': RELOAD_THIS_ITEM,
  'STOCK_PREP_CHANGE_REVIEW_BLOCKED/change_plan_pending': Object.freeze({
    zh: '还有一份已确认的变更计划，本次未完成复核。',
    en: 'Another confirmed plan is outstanding. The review was not completed.',
    zhNext: '请先核对该计划的执行结果，再按最新状态处理。',
    enNext: 'Check the execution result for that plan before proceeding.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE/pages_missing': Object.freeze({
    zh: '当前差异还有页没有打开过,不能完成复核。',
    en: 'Some pages of the current difference have not been opened yet, so the review cannot be completed.',
    zhNext: '把复核部分的每一页都打开看过后再完成复核。',
    enNext: 'Open every page of the review section, then complete it.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE/fingerprint_moved': Object.freeze({
    zh: '表里的内容在您阅读之后又变了,不能完成复核。',
    en: 'The sheet changed after you read it, so the review cannot be completed.',
    zhNext: '请从第一页重新看一遍当前差异。',
    enNext: 'Read the current difference again from the first page.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE/hold_not_in_receipt': Object.freeze({
    zh: '还没有打开过这份变更的当前差异,不能完成复核。',
    en: 'The current difference of this change has not been opened yet, so the review cannot be completed.',
    zhNext: '请重新读取变更计划,把每一页都看过。',
    enNext: 'Read the change plan again and open every page.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE/receipt_expired': Object.freeze({
    zh: '您这次阅读的记录已过期,不能完成复核。',
    en: 'The record of what you read has expired, so the review cannot be completed.',
    zhNext: '请重新读取变更计划,把每一页再看一遍。',
    enNext: 'Read the change plan again and every page of it.',
  }),
  'STOCK_PREP_CHANGE_REVIEW_STALE/content_moved': Object.freeze({
    zh: '表里的内容在写入之后又变了,复核没有完成。',
    en: 'The sheet changed after the write, so the review did not complete.',
    zhNext: '请重新试算;新的变化会作为待确认项出现。',
    enNext: 'Preview again; the new change shows up as a hold.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/hold_not_open': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/fingerprint': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/candidate': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/continuation': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/continuation_revision': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/continuation_ended': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/hold_fingerprint': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/hold_moved': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/continuation_moved': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE/facts_moved': Object.freeze({
    zh: '页面上的结束依据已经过时(最新一次计算换了记录),没有结束。',
    en: 'The facts this page showed for ending are out of date (the latest computation replaced the record), so nothing was ended.',
    zhNext: '请重新阅读后再处理。',
    enNext: 'Read it again, then decide.',
  }),
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/new_position_present': Object.freeze({
    zh: '最新一次计算显示这个零件在新位置上仍然存在,不能放回普通刷新;什么都没有改动。',
    en: 'The latest computation still finds this part at a new position, so it cannot be released to the normal refresh; nothing was changed.',
    zhNext: '请重新试算后再看可用的处理方式。',
    enNext: 'Preview again, then see which outcomes are available.',
  }),
  // Delta review N-5 / N-7: no count recorded — a release needs one.
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/facts_missing': Object.freeze({
    zh: '这次计算还没有记录新位置数,不能放回普通刷新;什么都没有改动。',
    en: 'This computation recorded no new-position count, so it cannot be released to the normal refresh; nothing was changed.',
    zhNext: '请重新试算后再结束。',
    enNext: 'Preview again, then end it.',
  }),
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/runbook_only_hold_open': RUNBOOK_ONLY_OPEN,
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/no_open_hold': Object.freeze({
    zh: '没有一次计算提到这条沿用关系,不能按计算结果结束;什么都没有改动。',
    en: 'No computation names this relationship, so it cannot be ended on a computation’s facts; nothing was changed.',
    zhNext: '请重新试算后再结束。',
    enNext: 'Preview again, then end it.',
  }),
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/last_verdict': Object.freeze({
    zh: '这条沿用关系最新的核验结论不允许这样结束;什么都没有改动。',
    en: 'The relationship’s latest verification verdict does not allow this ending; nothing was changed.',
    zhNext: '请重新试算后再看可用的处理方式。',
    enNext: 'Preview again, then see which outcomes are available.',
  }),
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/facts_ambiguous': Object.freeze({
    zh: '有不止一次计算同时提到这条沿用关系,不能确定按哪一次结束;什么都没有改动。',
    en: 'More than one computation names this relationship, so which one to end on is ambiguous; nothing was changed.',
    zhNext: '请重新试算后再结束。',
    enNext: 'Preview again, then end it.',
  }),
  'STOCK_PREP_CONTINUATION_END_OUTCOME_NOT_ADMISSIBLE/status': Object.freeze({
    zh: '这条沿用关系现在正常生效,不需要结束;什么都没有改动。',
    en: 'This relationship is active and needs no ending; nothing was changed.',
    zhNext: '请重新打开「物料变更确认」。',
    enNext: 'Reopen “Material Changes”.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/pages_missing': Object.freeze({
    zh: '这一项还有对照页没有打开过,不能确认。',
    en: 'Some comparison pages of this item have not been opened yet, so it cannot be confirmed.',
    zhNext: '把这一项的每一页都打开看过后再确认。',
    enNext: 'Open every page of this item, then confirm.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/receipt_absent': Object.freeze({
    zh: '找不到您这次阅读的记录(可能已过期),不能确认。',
    en: 'No record of what you read was found (it may have expired), so it cannot be confirmed.',
    zhNext: '请重新打开「物料变更确认」,把这一项再看一遍。',
    enNext: 'Reopen “Material Changes” and read the item again.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/receipt_expired': Object.freeze({
    zh: '您这次阅读的记录已过期,不能确认。',
    en: 'The record of what you read has expired, so it cannot be confirmed.',
    zhNext: '请重新打开「物料变更确认」,把这一项再看一遍。',
    enNext: 'Reopen “Material Changes” and read the item again.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/receipt_actor': Object.freeze({
    zh: '这份阅读记录不是您本人的,不能用来确认。',
    en: 'This read record is not yours, so it cannot be used to confirm.',
    zhNext: '请自己把这一项看一遍再确认。',
    enNext: 'Read the item yourself, then confirm.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/receipt_scope': Object.freeze({
    zh: '这份阅读记录属于另一个项目,不能用来确认。',
    en: 'This read record belongs to another project, so it cannot be used to confirm.',
    zhNext: '请重新打开本项目的「物料变更确认」。',
    enNext: 'Reopen “Material Changes” for this project.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/hold_not_in_receipt': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE/fingerprint_moved': RELOAD_THIS_ITEM,
  'STOCK_PREP_CONTINUATION_CONFIRM_NOT_ALLOWED/runbook_only_hold_open': RUNBOOK_ONLY_OPEN,
  'STOCK_PREP_CONTINUATION_CONFIRM_NOT_ALLOWED/kind': Object.freeze({
    zh: '这一类待确认项没有「确认」操作;什么都没有改动。',
    en: 'This kind of hold has no confirm action; nothing was changed.',
    zhNext: '看页面上标出的原因;需要时联系负责人。',
    enNext: 'See the reason shown beside it; ask the owner if needed.',
  }),
  // PR-7b: the archive refused because the project's batch refresh is suspended (table-actions `refresh_suspended`).
  'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY/refresh_suspended': Object.freeze({
    zh: '本项目的分批拉取正挂起着(有待拉取人员确认的项),这次没有存档。',
    en: 'This project’s batch refresh is suspended (items await the puller’s confirmation), so nothing was archived.',
    zhNext: '请拉取人员先处理「物料变更确认」,重新试算后再存档。',
    enNext: 'Ask a puller to work through “Material Changes” first, preview again, then archive.',
  }),
  'STOCK_PREP_CONTINUATION_CONFIRM_NOT_ALLOWED/not_confirmable': Object.freeze({
    zh: '这一项现在不能确认(证据不全或结构不对应);什么都没有改动。',
    en: 'This item cannot be confirmed right now (incomplete evidence or a structure that does not match); nothing was changed.',
    zhNext: '看页面上标出的原因;需要时联系负责人。',
    enNext: 'See the reason shown beside it; ask the owner if needed.',
  }),
})

/**
 * The plain-language entry for a server code. PR-7: an optional second argument, the server's clamped
 * `details.reason` token, picks a finer reading from STOCK_PREP_ERROR_REASON_PLAIN first; every existing
 * one-argument call resolves exactly as before.
 */
export function stockPrepErrorPlain(code: string, reason?: string | null): StockPrepPlainEntry {
  return (reason ? lookup(STOCK_PREP_ERROR_REASON_PLAIN, `${code}/${reason}`) : null)
    ?? lookup(STOCK_PREP_ERROR_PLAIN, code)
    ?? STOCK_PREP_ERROR_GENERIC
}

/** The project list was not read. Nothing was being saved, so the generic text about saving is not for this. */
export function stockPrepDirectoryErrorPlain(code: string): StockPrepPlainEntry {
  return (code === 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED' ? null : lookup(STOCK_PREP_ERROR_PLAIN, code)) ?? {
    zh: '项目清单没有读到,下面显示的可能不是最新的。什么都没有改动。',
    en: 'The project list could not be read, so what is shown below may be out of date. Nothing was changed.',
    zhNext: '过一会儿再点「刷新我的项目」;一直这样,就把下面的报错代码给管理员。',
    enNext: 'Press Refresh my projects again shortly; if it keeps happening, give an administrator the code below.',
  }
}

/**
 * The server refused the account itself, not this one request: no factory, or not one of this factory. Trying again or
 * opening a project by its number ends the same way. `null` for every other code.
 */
export function stockPrepAccountRefusalPlain(code: string | null | undefined): StockPrepPlainEntry | null {
  return code === 'OPERATOR_SCOPE_TENANT_REQUIRED' || code === 'TENANT_CONTEXT_REQUIRED' || code === 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'
    ? stockPrepErrorPlain(code)
    : null
}

/**
 * The large-BOM pull panel's few lane-specific readings of a server code (PR #6501, Codex review P1-b).
 * In the large lane a superseded plan can only be fixed by EXPANDING AGAIN: the generation is bound when
 * the expansion reads its source, so neither re-planning nor re-approving the old expansion is accepted.
 * Every other code reads exactly as `stockPrepErrorPlain`.
 */
export const STOCK_PREP_LARGE_BOM_ERROR_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  LARGE_BOM_APPLY_ALL_FAILED: Object.freeze({
    zh: '拉取失败，未能确认写入结果。',
    en: 'Pull failed. The write result could not be confirmed.',
    zhNext: '请先核对备料表。',
    enNext: 'Check the stock-preparation sheet first.',
  }),
  LARGE_BOM_APPLY_COUNTS_UNREADABLE: Object.freeze({
    zh: '写入行数有误，无法确认结果。',
    en: 'Missing or invalid counts. The write result is unclear.',
    zhNext: '请刷新页面，核对备料表后再决定是否重新拉取。',
    enNext: 'Refresh and check the sheet before pulling again.',
  }),
  LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED: Object.freeze({
    zh: '备料表中有之前拉取留下的重复行，行内已填写备料信息。本批没有写入任何数据。',
    en: 'A duplicate row from an earlier pull still has entries in the stock preparation sheet. Nothing was written.',
    zhNext: '请先把备料信息复制到要保留的行，核对后清空重复行中的备料信息，再重新拉取。',
    enNext: 'Copy the entries to the row that stays. Check the copy, clear the entries on the duplicate row, then pull again.',
  }),
  LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED: Object.freeze({
    zh: '有零件换了父件，后台分批写入时无法把旧行已填的备料信息安全转到新行。本批没有写入任何数据。',
    en: 'Some parts have a new parent. A background pull writes in batches and cannot safely transfer the entries to the new rows. Nothing was written.',
    zhNext: '请保留旧行的填写内容，联系平台管理员核对系统容量并调整普通拉取上限。调整后，重新从 PLM 完整拉取，再到「备料填写视图」核对新行的填写内容。',
    enNext: 'Keep the entries on the original rows. Ask a platform administrator to check system capacity and adjust the regular pull limit. Then run a full pull from PLM again and check the new rows in Stock Preparation Fill.',
  }),
  STOCK_PREP_PROJECT_PLAN_SUPERSEDED: Object.freeze({
    zh: 'BOM 已有更新的试算或写入，请重新展开后再规划。',
    en: 'This BOM has a newer preview or write; expand it again before planning.',
  }),
  /**
   * PR B: in the large lane the pilot refusal is final for this channel — not a retry, not 「重新展开」: the
   * project is a pilot and phase 1 refuses the background channel on every large route, approved jobs included.
   */
  STOCK_PREP_PILOT_LARGE_LANE_REFUSED: Object.freeze({
    zh: '这是试点项目，第一期不走后台大 BOM 通道；这个作业没有写入任何数据。',
    en: 'This is a pilot project: phase 1 never takes the background large-BOM channel; this job wrote nothing.',
  }),
  /**
   * PR-7 (step 4 PR-3b's job-level refusals, in the large panel's own register): the job is final for this
   * channel while the project is governed — the holds are decided on 「物料变更确认」, never by re-approving.
   */
  LARGE_BOM_APPLY_PLAN_SUSPENDED: Object.freeze({
    zh: '这个项目受分批拉取保护,作业的计划已挂起(有待拉取人员确认的项);这个作业没有写入任何数据。',
    en: 'This project is protected by the batch refresh and the job’s plan is suspended (items await the puller); this job wrote nothing.',
  }),
  LARGE_BOM_APPLY_GOVERNANCE_UNCONSULTED: Object.freeze({
    zh: '这个作业没有经过分批拉取检查;这个作业没有写入任何数据。',
    en: 'This job was not checked by the batch refresh; this job wrote nothing.',
  }),
  STOCK_PREP_REFRESH_LARGE_LANE_REFUSED: Object.freeze({
    zh: '这个项目受分批拉取保护,不走后台大 BOM 通道;这个作业没有写入任何数据。',
    en: 'This project is protected by the batch refresh and never takes the background large-BOM channel; this job wrote nothing.',
  }),
  /**
   * Refused at the start (nothing written yet) or at a later chunk of a job approved before this check existed (earlier
   * chunks stay in the sheet), so the sentence never says that nothing was written.
   */
  TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED: Object.freeze({
    zh: '有物料要按「几条都留着」写入,但系统没有收到您对这些行的确认,所以没有继续写入',
    en: 'Some materials are set to “keep them all”, but the system has no confirmation from you for those rows, so it did not go ahead with the write',
    zhNext: '请重新同步一次:重新展开后会先列出有几组、几行,您看过并点「确认写入」才会写;已经写进去的行不会重复写。如果没有出现这段说明又停在这里,请把这一页截图发给平台管理员。',
    enNext: 'Sync again: after a fresh expansion you are shown how many groups and rows there are, and they are written only when you press “Write it”; rows that landed will not be written twice. If that note does not appear and it stops here again, send a screenshot of this page to a platform administrator.',
  }),
})

/**
 * PR #6501 round 6 (N1): the large lane's per-REASON readings of a code, keyed `<code>/<details.reason>`.
 * `expansion_unbound` / `job_unbound` are not "a newer preview or write exists" — nothing newer happened;
 * the expansion or job was made before the sheet write lock existed (or without it) and cannot be bound
 * now. The remedy is the same (expand again), the sentence must not claim a newer write (same rule as the
 * small lane's WRITE_TOKEN_UNBOUND, review round 2 F6).
 */
export const STOCK_PREP_LARGE_BOM_ERROR_REASON_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  'STOCK_PREP_PROJECT_PLAN_SUPERSEDED/expansion_unbound': Object.freeze({
    zh: '这个作业是旧版本留下的，需要重新展开后再规划。',
    en: 'This job was left over by an older version; expand again before planning.',
  }),
  'STOCK_PREP_PROJECT_PLAN_SUPERSEDED/job_unbound': Object.freeze({
    zh: '这个作业是旧版本留下的，需要重新展开后再规划。',
    en: 'This job was left over by an older version; expand again before planning.',
  }),
})

export const STOCK_PREP_LARGE_BOM_WRITE_RESULT_UNKNOWN: StockPrepPlainEntry = Object.freeze({
  zh: '没有收到写入结果,可能已经写入一部分或全部行。',
  en: 'We didn’t receive the write result. Some or all rows may already be saved.',
  zhNext: '请先看项目里的数据,再决定要不要重新拉取。',
  enNext: 'Check the project data before deciding whether to pull again.',
})

export function stockPrepLargeBomErrorPlain(code: string, reason?: string | null): StockPrepPlainEntry {
  return (reason ? lookup(STOCK_PREP_LARGE_BOM_ERROR_REASON_PLAIN, `${code}/${reason}`) : undefined)
    ?? lookup(STOCK_PREP_LARGE_BOM_ERROR_PLAIN, code)
    // The page's own stops over 「几条都留着」 and renamed parts read as they do on the ordinary sync.
    ?? (/^WRITE_(KEPT_DUPLICATES|IDENTITY_CHANGES)_/.test(code) ? stockPrepSyncReasonPlain(code) : null)
    ?? stockPrepErrorPlain(code)
}

/**
 * The export's TENANT-WALL refusals (server: PREP_LINE_EXPORT_TARGET_OWNERSHIP_REFUSAL_CODES plus the
 * missing-port 501). A surface that otherwise answers every export failure with one generic
 * 「稍后再点一次」 line — 今天要处理's per-card export — must show these specific sentences instead,
 * because retrying is the one instruction that is wrong for all three.
 */
export const STOCK_PREP_EXPORT_TENANT_WALL_CODES: readonly string[] = Object.freeze([
  'PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH',
  'PREP_LINE_EXPORT_TARGET_OWNER_UNKNOWN',
  'PREP_LINE_EXPORT_PROVISIONING_UNAVAILABLE',
])

/** The plain-language entry for an export tenant-wall refusal, or `null` for any other code. */
export function stockPrepExportTenantWallPlain(code: unknown): StockPrepPlainEntry | null {
  if (typeof code !== 'string' || !STOCK_PREP_EXPORT_TENANT_WALL_CODES.includes(code)) return null
  return lookup(STOCK_PREP_ERROR_PLAIN, code)
}

/**
 * PR-7: the export refusals of the batch refresh (plugin stock-preparation-export-gate.cjs + the retarget wall).
 * A surface that otherwise answers every export failure with 「稍后再点一次」 — 今天要处理's per-card export —
 * must show these instead: for `not_settled` / `state` retrying is the one instruction that never works.
 */
export const STOCK_PREP_EXPORT_REFRESH_GATE_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_EXPORT_BLOCKED',
  'STOCK_PREP_EXPORT_STATE_UNREADABLE',
  'STOCK_PREP_EXPORT_SHEET_CHANGED_SINCE_SETTLEMENT',
  'STOCK_PREP_EXPORT_STATE_CHANGED',
  'STOCK_PREP_EXPORT_GATE_INVALID',
  'STOCK_PREP_REFRESH_TARGET_RETARGETED',
])

/** The plain-language entry for a refresh-gate export refusal (reason-aware), or `null` for any other code. */
export function stockPrepExportRefreshGatePlain(code: unknown, reason?: string | null): StockPrepPlainEntry | null {
  if (typeof code !== 'string' || !STOCK_PREP_EXPORT_REFRESH_GATE_CODES.includes(code)) return null
  return stockPrepErrorPlain(code, reason)
}

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 4 PR-7 — the board's refresh stanza in words (design §13; plan §8)
// ---------------------------------------------------------------------------
//
// THE BANNER (项目备料页, everyone who can open the board). One sentence per unfinished status, every one ending
// in 「正式导出已暂停」 because that is what the server's gate does about it. `{n}` is the ONLY interpolation —
// the open-hold count (a count of decisions, never a business quantity). Absent for a not-governed project, for a
// complete AND settled one, and for an older backend that sends no stanza (refreshState.ts decides that).
export const STOCK_PREP_REFRESH_BANNER_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  pending_confirmation: Object.freeze({
    zh: '本项目有 {n} 项待拉取人员确认,正式导出已暂停。',
    en: '{n} item(s) of this project await the puller’s confirmation; the formal export is paused.',
    zhNext: '拉取人员在「物料变更确认」里逐项处理;处理完要重新试算。',
    enNext: 'The puller decides them one by one on “Material Changes”, then previews again.',
  }),
  change_pending_review: Object.freeze({
    zh: '本项目有变更待复核,正式导出已暂停。',
    en: 'This project has a change awaiting review; the formal export is paused.',
    // PR-9 (R-77 ⑥ / ⑨): where the review happens, and that 复核 does not replace 核对.
    zhNext: '拉取人员在「物料变更确认」里看过当前差异后完成复核;复核后如果项目显示「已执行待核对」,还要核对一次(再试算)才能正式导出。',
    enNext: 'The puller reads the current difference on “Material Changes” and completes the review; if the project then shows “written, awaiting check”, one more check (a preview) opens the formal export.',
  }),
  // S6-3 (step-6 design §5.4, R-91): 「上次写入未完成,等待拉取人员核对;正式导出已暂停」 — the puller's recovery card.
  failed_pending_recovery: Object.freeze({
    zh: '本项目上次写入未完成,等待拉取人员核对;正式导出已暂停。',
    en: 'This project’s last write did not finish; it awaits the puller’s check, and the formal export is paused.',
    zhNext: '这不是数据源的问题。拉取人员在「物料变更确认」里核对上次写入并结束这次执行;核对不了时由平台管理员按手册处理。',
    enNext: 'This is not a data-source problem. The puller checks the last write on “Material Changes” and closes the execution; when the check cannot prove it, the platform admin handles it per the runbook.',
  }),
  executed_pending_settlement: Object.freeze({
    zh: '本项目已写入、待核对,正式导出已暂停。',
    en: 'This project was written and awaits its check; the formal export is paused.',
    zhNext: '拉取人员点「核对」(再试算一次),核对通过后即可导出。',
    enNext: 'The puller presses “Check” (one more preview); the export opens once it passes.',
  }),
  unsettled: Object.freeze({
    zh: '本项目已写入、待核对,正式导出已暂停。',
    en: 'This project was written and awaits its check; the formal export is paused.',
    zhNext: '拉取人员点「核对」(再试算一次),核对通过后即可导出。',
    enNext: 'The puller presses “Check” (one more preview); the export opens once it passes.',
  }),
  confirmed_pending_execution: Object.freeze({
    zh: '沿用关系或变更计划已确认、尚未写入,正式导出已暂停。',
    en: 'A relationship or change plan is confirmed but not written yet; the formal export is paused.',
    zhNext: '拉取人员重新试算并写入。',
    enNext: 'The puller previews again and writes.',
  }),
  executing: Object.freeze({
    zh: '本项目正在写入,正式导出暂停到写入结束。',
    en: 'This project is being written; the formal export is paused until the write ends.',
    zhNext: '稍后刷新本页。',
    enNext: 'Refresh this page shortly.',
  }),
  unreadable: Object.freeze({
    zh: '分批拉取状态读取失败,正式导出已暂停。',
    en: 'The batch-refresh state could not be read; the formal export is paused.',
    zhNext: '稍后刷新本页;一直这样请联系平台管理员。',
    enNext: 'Refresh this page shortly; if it persists, ask the platform admin.',
  }),
})

/**
 * THE THREE RENDERINGS (plan §8 「未启用 / 读取失败 / 无待处理」) — never one for another: an unreadable state is
 * not "nothing pending", and a project the batch refresh does not govern is not "nothing pending" either.
 * Plus the page's own 未选项目.
 */
export const STOCK_PREP_REFRESH_RENDERING_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  not_governed: Object.freeze({
    zh: '未启用:本项目没有启用分批拉取(没有沿用关系,也没有待确认项)。',
    en: 'Not enabled: this project does not use the batch refresh (no relationships and no holds).',
    zhNext: '这里没有需要您处理的事。',
    enNext: 'Nothing here needs you.',
  }),
  unreadable: Object.freeze({
    zh: '读取失败:读不出本项目的分批拉取状态;不能判断有没有待处理项,写入和正式导出都已暂停。',
    en: 'Unreadable: this project’s batch-refresh state could not be read; whether anything is pending is unknown, and writing and the formal export are paused.',
    zhNext: '稍后刷新;一直这样请联系平台管理员。',
    enNext: 'Refresh shortly; if it persists, ask the platform admin.',
  }),
  // PR-9 (R-77 ①): no hold, but a written content change awaits its review — the review section renders below.
  review_pending: Object.freeze({
    zh: '没有待确认项。下方有内容变更等您复核。',
    en: 'No holds are open. A content change awaits your review below.',
    zhNext: '复核前正式导出暂停;复核后如果项目显示「已执行待核对」,再核对一次(再试算)。',
    enNext: 'The formal export stays paused until the review; if the project then shows “written, awaiting check”, check once more (a preview).',
  }),
  // S6-3 (step-6 design §5.4, R-91): no hold, but the last write did not finish — the recovery card renders below,
  // never 「无待处理」.
  recovery_pending: Object.freeze({
    zh: '没有待确认项;本项目上次写入未完成,等您核对(见下面的「上次写入未完成」)。',
    en: 'No hold is open; this project’s last write did not finish and awaits your check (see “Last write unfinished” below).',
    zhNext: '核对并结束这次执行之前,写入、确认和正式导出都暂停。',
    enNext: 'Until the execution is checked and closed, writing, confirming and the formal export stay paused.',
  }),
  none_pending: Object.freeze({
    zh: '无待处理:没有等拉取人员确认的项。',
    en: 'Nothing pending: no item awaits the puller’s confirmation.',
    zhNext: '本项目的分批拉取状态见项目备料页。',
    enNext: 'The project page shows this project’s batch-refresh state.',
  }),
  no_project: Object.freeze({
    zh: '还没有打开项目。',
    en: 'No project is open yet.',
    zhNext: '先在「项目列表」里打开一个项目。',
    enNext: 'Open a project from Projects first.',
  }),
})

/** O-11 (design §23.3): the asymmetry of a governed project that left the pilot. */
export const STOCK_PREP_REFRESH_NON_PILOT_ASYMMETRY: StockPrepPlainText = Object.freeze({
  // PR-7b (PR-7 review N7): a structure / parent change still suspends too — the governed planner raises a
  // `structure_change` hold for a lineage change whether or not the project is a pilot (D-4).
  zh: '本项目已退出试点但仍受保护:图号、名称、材质、版本的变化,以及结构或上级(父项)的变化,仍会挂起整次拉取等确认;数量和规格等其他字段的变化按普通刷新直接写入,不再挂起。',
  en: 'This project left the pilot but stays protected: a change of drawing number, name, material or version, and a change of structure or parent, still suspends the whole pull for confirmation, while changes of quantity, spec and other fields are written by the normal refresh without suspending.',
})

/** Design §6.2's stated cost of a confirm: the legacy confirmation ledger is re-keyed. */
export const STOCK_PREP_REFRESH_LEDGER_REKEY_NOTE: StockPrepPlainText = Object.freeze({
  zh: '沿用确认后,本项目其他待确认项需要重新对账后再确认。',
  en: 'After a relationship is confirmed, this project’s other pending confirmations are reconciled again before they can be decided.',
})

/** #6565 residual: the read receipt proves pages were SERVED, not understood. */
export const STOCK_PREP_REFRESH_RECEIPT_NOTE: StockPrepPlainText = Object.freeze({
  zh: '确认按钮要等这一项的每一页对照都打开看过才可用;系统只记录"页面已送达",不代表已读懂。',
  en: 'The confirm button opens once every comparison page of this item has been opened; the system records only that a page was delivered, not that it was understood.',
})

/** After a confirm / end (E-4: `nextStep: 'preview_again'`). */
export const STOCK_PREP_REFRESH_PREVIEW_AGAIN: StockPrepPlainEntry = Object.freeze({
  zh: '已记录。必须重新试算,新的计划才会生效。',
  en: 'Recorded. Preview again — the new plan takes effect only then.',
  zhNext: '去项目备料页重新试算。',
  enNext: 'Preview again on the project page.',
})

/** Hold-id churn (#6565 residual): a newer computation re-opened the item under a new id. */
export const STOCK_PREP_REFRESH_ITEM_UPDATED: StockPrepPlainText = Object.freeze({
  zh: '这一项已经更新，请核对最新清单后再处理。',
  en: 'This item has changed. Check the latest list before you continue.',
})

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 4 PR-7b (PR-7 review N2 / N8; plan W7) — every server token the 「物料变更确认」 page shows,
// in words. The page used to print the raw token (「其他待确认项(candidate_ambiguous)」, 「历史: history_unknown」,
// 「沿用关系: needs_reconfirmation」, the comparison column's `equal`, a bare `notConfirmableReason`). Each map
// below covers one CLOSED server vocabulary; StockPreparationRefreshState.spec.ts RS-WORDS reads the plugin's live
// lists, so a new token without words reds CI (the RS-COPY pattern). A token outside the map (an older or newer
// server) reads as 「未识别」 with the token shown apart from the sentence, never inside it.
// ---------------------------------------------------------------------------

/** Hold kinds (plugin stock-preparation-continuation-pairing.cjs `HOLD_KINDS`). */
export const STOCK_PREP_REFRESH_HOLD_KIND_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  continuation_candidate: Object.freeze({ zh: '疑似同一份需求换了位置(待确认沿用)', en: 'Possibly the same demand at a new position (confirm the relationship)' }),
  candidate_ambiguous: Object.freeze({ zh: '疑似换了位置,但能配对的位置不止一处', en: 'Possibly moved, but more than one position could pair' }),
  candidate_target_occupied: Object.freeze({ zh: '疑似换了位置,但新位置上已经有记录', en: 'Possibly moved, but the new position already holds a record' }),
  candidate_old_duplicate: Object.freeze({ zh: '疑似换了位置,但原位置上有重复的记录', en: 'Possibly moved, but the old position holds duplicate records' }),
  candidate_keyless_rows: Object.freeze({ zh: '疑似换了位置,但有行缺少识别键', en: 'Possibly moved, but some rows have no identifying key' }),
  candidate_structure_differs: Object.freeze({ zh: '疑似换了位置,但新旧两处的下级结构对不上', en: 'Possibly moved, but the structure below the old and new positions does not match' }),
  candidate_incomplete_evidence: Object.freeze({ zh: '疑似换了位置,但需求依据不完整', en: 'Possibly moved, but the demand evidence is incomplete' }),
  candidate_content_differs: Object.freeze({ zh: '疑似换了位置,但新旧两处的内容不一致', en: 'Possibly moved, but the old and new positions differ in content' }),
  candidate_shape_unresolved: Object.freeze({ zh: '疑似换了位置,但这种 BOM 形态还没有客户规则', en: 'Possibly moved, but this BOM shape has no customer rule yet' }),
  dropped_order_head_unresolved: Object.freeze({ zh: '一个下了单的上级件不在这次的 BOM 根件里了,去向待定', en: 'An ordered top-level part is no longer a root of this BOM; where it went is unresolved' }),
  relationship_reconfirm: Object.freeze({ zh: '已有沿用关系需要重新确认', en: 'An existing relationship needs re-confirmation' }),
  // PR-9: content changes are confirmed together in the 「变更计划」 section below the holds (R-77 ①); a structure change
  // cannot be released here in phase 1 (#6579 residual: it used to read 「(待复核)」).
  relationship_content_change: Object.freeze({ zh: '已有沿用关系的机器列内容有变化(在下面的「变更计划」里确认)', en: 'A machine column of an existing relationship changed (confirm it in the change plan below)' }),
  content_change: Object.freeze({ zh: '机器列内容有变化(在下面的「变更计划」里确认)', en: 'A machine column changed (confirm it in the change plan below)' }),
  structure_change: Object.freeze({ zh: '结构或上级(父项)有变化(第一期不能在这里放行)', en: 'The structure or the parent changed (phase 1 cannot release it here)' }),
})

/** Why a hold has no confirm (plugin `NOT_CONFIRMABLE_REASONS`). Read after 「这一项现在不能确认:」. */
export const STOCK_PREP_REFRESH_NOT_CONFIRMABLE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  specialist_repair: Object.freeze({ zh: '需要专项修复,请联系负责人按运行手册处理', en: 'it needs specialist repair; ask the owner to follow the runbook' }),
  ambiguous_pairing: Object.freeze({ zh: '能配对的位置不止一处,系统不能替您选', en: 'more than one position could pair, and the system cannot choose for you' }),
  keyless_rows_present: Object.freeze({ zh: '有行缺少识别键,没法逐行对照', en: 'some rows have no identifying key, so they cannot be compared row by row' }),
  customer_rule_pending: Object.freeze({ zh: '这种情况还没有客户确认过的处理规则', en: 'there is no customer-approved rule for this case yet' }),
  phase_2: Object.freeze({ zh: '第一期不处理这类结构变化,留到第二期', en: 'phase 1 does not handle this kind of structural change; it waits for phase 2' }),
  evidence_incomplete: Object.freeze({ zh: '需求依据不完整', en: 'the demand evidence is incomplete' }),
  // PR-9: the change plan is here now (it used to say the review "is not available yet").
  needs_step5: Object.freeze({ zh: '这类内容变化不单项确认:在下面的「变更计划」里统一确认,写入后再完成变更复核', en: 'content changes are not confirmed one by one: confirm them together in the change plan below, then complete the change review after the write' }),
  reconfirm_not_admissible: Object.freeze({ zh: '这种变化第一期不能重新确认', en: 'phase 1 cannot re-confirm this kind of change' }),
})

/** BOM shapes a candidate could not be read as (plugin `SHAPE_TOKENS`). */
export const STOCK_PREP_REFRESH_SHAPE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  old_root_still_ordered: Object.freeze({ zh: '原来的上级件仍在订单需求里', en: 'the old top-level part is still ordered' }),
  sheet_metal_dual: Object.freeze({ zh: '钣金件的双重形态', en: 'a dual sheet-metal shape' }),
  no_dash_hierarchy: Object.freeze({ zh: '图号没有横线层级', en: 'drawing numbers without a dash hierarchy' }),
  root_selection_disabled: Object.freeze({ zh: '根件筛选没有启用', en: 'root selection is turned off' }),
  parent_before_child: Object.freeze({ zh: '上级件排在下级件前面', en: 'a parent listed before its child' }),
  dropped_other_rule: Object.freeze({ zh: '原来的根件被其他筛选规则去掉了', en: 'the old root was dropped by another selection rule' }),
})

/** Where a demand's history comes from (plugin store `EVIDENCE_HISTORY_STATUSES`). */
export const STOCK_PREP_REFRESH_HISTORY_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  history_unknown: Object.freeze({ zh: '无法查证', en: 'cannot be verified' }),
  relationship_snapshot: Object.freeze({ zh: '按沿用关系建立时的记录', en: 'as recorded when the relationship was made' }),
  demand_evidence_store: Object.freeze({ zh: '按需求依据记录', en: 'from the demand evidence record' }),
})

/** A relationship's status (plugin store `CONTINUATION_ROW_STATUSES`). */
export const STOCK_PREP_REFRESH_CONTINUATION_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  active: Object.freeze({ zh: '有效', en: 'active' }),
  needs_reconfirmation: Object.freeze({ zh: '待重新确认', en: 'needs re-confirmation' }),
  ended: Object.freeze({ zh: '已结束', en: 'ended' }),
})

/** One compared field's result (plugin pairing `compareSevenItems`; the spec scans its literals). */
export const STOCK_PREP_REFRESH_COMPARISON_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  equal: Object.freeze({ zh: '一致', en: 'same' }),
  differs: Object.freeze({ zh: '不同', en: 'differs' }),
  incomplete: Object.freeze({ zh: '缺数据,没法比较', en: 'missing data, not compared' }),
  not_compared_spec_undeclared: Object.freeze({ zh: '规格列没有声明,不比较', en: 'spec column not declared, not compared' }),
  excluded_root_order_quantity: Object.freeze({ zh: '根件的订单数量,不参与比较', en: 'the root’s order quantity, not compared' }),
})

/** A token outside its map: words for "not recognised"; the caller shows the token APART from the sentence. */
export const STOCK_PREP_REFRESH_TOKEN_UNKNOWN: StockPrepPlainText = Object.freeze({ zh: '未识别', en: 'not recognised' })

/** The words for `token` in `map`, or null when the map does not know it (the caller then says 「未识别」). */
export function stockPrepRefreshTokenPlain(map: Record<string, StockPrepPlainText>, token: string | null | undefined): StockPrepPlainText | null {
  if (typeof token !== 'string' || token.length === 0) return null
  return Object.prototype.hasOwnProperty.call(map, token) ? map[token] : null
}

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 5 PR-9 (design §10.3, §13; register R-77) — the 「变更计划」 / 「变更复核」 sections of
// 「物料变更确认」, in words. Each map below covers one closed server vocabulary; StockPreparationRefreshState.spec.ts
// RS-WORDS / RS-FIELDS read the plugin's live lists (or scan its source), so a new token without words reds CI.
// ---------------------------------------------------------------------------

/** Why no change-plan confirm can succeed right now (decisions.cjs `proposalOf`'s `blocked`, in its own order). */
export const STOCK_PREP_REFRESH_CHANGE_PLAN_BLOCKED_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  recovery_pending: Object.freeze({ zh: '上次写入没有正常结束,在等恢复;恢复之前不能确认变更计划', en: 'the last write did not finish cleanly and awaits recovery; no change plan can be confirmed until then' }),
  runbook_only_hold_open: Object.freeze({ zh: '有一条沿用关系在做专项修复,运行手册关闭之前不能确认变更计划', en: 'a relationship is under specialist repair; no change plan can be confirmed until the runbook closes it' }),
  structure_change_present: Object.freeze({ zh: '同时有结构或上级(父项)的变化,内容变更计划不能借此放行,整次拉取保持挂起', en: 'a structure or parent change is open too; a content change plan cannot release it, and the whole pull stays suspended' }),
  no_content_hold: Object.freeze({ zh: '现在没有待确认的内容变化', en: 'there is no open content change now' }),
  record_unbound: Object.freeze({ zh: '有一行变化找不到对应的表记录,不能确认;请联系负责人检查这张表', en: 'a changed row cannot be bound to its sheet record; ask the owner to check this sheet' }),
  records_malformed: Object.freeze({ zh: '这次变化的记录不完整,不能组成变更计划;请重新试算', en: 'the records of this change are incomplete and cannot form a change plan; preview again' }),
  source_unknown: Object.freeze({ zh: '系统还没有记下这次试算的来源,不能确认;请重新试算', en: 'the source of this preview was not recorded, so it cannot be confirmed; preview again' }),
})

/** The review's two conclusions (store `REVIEW_CONCLUSIONS`). */
export const STOCK_PREP_REFRESH_REVIEW_CONCLUSION_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  handled: Object.freeze({ zh: '已处理', en: 'Handled' }),
  handled_with_notes: Object.freeze({ zh: '已处理(附说明)', en: 'Handled (with notes)' }),
})

/** Why a content change was opened (a content hold's `detail.reason`, shown on the hold card). */
export const STOCK_PREP_REFRESH_CONTENT_REASON_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  plm_system_refresh: Object.freeze({ zh: 'PLM 里的数据变了', en: 'the data in PLM changed' }),
  component_identity_conflict: Object.freeze({ zh: '同一零件在 PLM 里的编码、名称、材质或版本有了变化', en: 'the code, name, material or version of the same part changed in PLM' }),
  reviewed_content_moved: Object.freeze({ zh: '复核过的内容又变了', en: 'content that was already reviewed changed again' }),
})

/** The role of one demand observation (需求依据; decisions.cjs `observationsOfDemand`). */
export const STOCK_PREP_REFRESH_OBSERVATION_ROLE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  old_root: Object.freeze({ zh: '原来的根件', en: 'the old root' }),
  new_parent: Object.freeze({ zh: '新的上级件', en: 'the new parent' }),
})

/**
 * Field ids → the template's own column names (labelZh / label): the content-trigger band and the human band of the
 * default template (RS-FIELDS pins each label against `STOCK_PREPARATION_MAIN_TABLE_TEMPLATE`). An id outside this map
 * (a customer pack `ext_` column) reads 「其他列」 with the id apart from the sentence.
 */
export const STOCK_PREP_REFRESH_FIELD_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  componentCode: Object.freeze({ zh: '图号', en: 'Component Code' }),
  componentName: Object.freeze({ zh: '名称', en: 'Component Name' }),
  componentSpec: Object.freeze({ zh: '组件规格', en: 'Component Specification' }),
  material: Object.freeze({ zh: '材料', en: 'Material' }),
  sourceVersion: Object.freeze({ zh: '源版本', en: 'PLM Source Version' }),
  rawQuantity: Object.freeze({ zh: '单层用量', en: 'Raw Quantity' }),
  totalQuantity: Object.freeze({ zh: '总用量', en: 'Total Quantity' }),
  materialType: Object.freeze({ zh: '材料类型', en: 'Material Type' }),
  blankType: Object.freeze({ zh: '毛胚类型', en: 'Blank Type' }),
  stockPreparationStatus: Object.freeze({ zh: '备料状态', en: 'Stock Preparation Status' }),
  demandDate: Object.freeze({ zh: '需求日期', en: 'Demand Date' }),
  leadTimeDays: Object.freeze({ zh: '提前周期(天)', en: 'Lead Time Days' }),
  notes: Object.freeze({ zh: '备注', en: 'Notes' }),
  procurementReply: Object.freeze({ zh: '采购回复', en: 'Procurement Reply' }),
  warehouseConfirmation: Object.freeze({ zh: '仓库确认', en: 'Warehouse Confirmation' }),
  makeOrBuy: Object.freeze({ zh: '自制/外购', en: 'Make or Buy' }),
  procurementDone: Object.freeze({ zh: '采购完成', en: 'Procurement Done' }),
  procurementReplyDate: Object.freeze({ zh: '采购回复日期', en: 'Procurement Reply Date' }),
  warehouseDone: Object.freeze({ zh: '仓库完成', en: 'Warehouse Done' }),
  actualArrivalDate: Object.freeze({ zh: '实际到货日期', en: 'Actual Arrival Date' }),
})

/** A field id outside STOCK_PREP_REFRESH_FIELD_PLAIN (a customer pack column): the words; the id is shown apart. */
export const STOCK_PREP_REFRESH_FIELD_OTHER: StockPrepPlainText = Object.freeze({ zh: '其他列', en: 'Other column' })

/** 「变更计划」's scope sentence (plan §3.4 step 2; R-77 ③). */
export const STOCK_PREP_REFRESH_CHANGE_PLAN_SCOPE: StockPrepPlainText = Object.freeze({
  zh: '确认变更计划只批准系统更新这些行的机器列(数量、材料、版本等):不改键、不搬结构、不覆盖人工填写;它不代表采购或仓库已经处理。写入后还要完成变更复核,正式导出才放行。',
  en: 'Confirming the change plan only approves the system updating these rows’ machine columns (quantity, material, version and the like): no key changes, no structure moves, no human entry overwritten; it does not mean procurement or the warehouse has handled anything. After the write, the change review must be completed before the formal export opens.',
})

/** The explicit act (R-77 ③). */
export const STOCK_PREP_REFRESH_CHANGE_PLAN_ACK: StockPrepPlainText = Object.freeze({
  zh: '我已看过上面每一项变化;我确认的只是让系统更新这些机器列',
  en: 'I have read every change above; I only confirm that the system updates these machine columns',
})

/** 「变更复核」's intro (design §10.3; C05). */
export const STOCK_PREP_REFRESH_REVIEW_INTRO: StockPrepPlainText = Object.freeze({
  zh: '本次待复核共 {n} 行。请核对当前表值，处理好对备料的影响后再完成复核。复核前暂停正式导出。',
  en: 'Review {n} row(s). Check the current sheet values and address the impact on stock preparation before completing the review. Formal export is paused until then.',
})

/** Plan §10: the system checks a technical permission only. */
export const STOCK_PREP_REFRESH_REVIEW_PERMISSION_NOTE: StockPrepPlainText = Object.freeze({
  zh: '系统只核对您有拉取权限;由谁代表客户确认备料业务已处理,以客户的指定为准。',
  en: 'The system only checks that you have the pull permission; who confirms for the customer that stock preparation has been handled is for the customer to appoint.',
})

/** C11: the same person may review what they confirmed — as a separate act. */
export const STOCK_PREP_REFRESH_REVIEW_SELF_NOTE: StockPrepPlainText = Object.freeze({
  zh: '这份变更计划是您确认的。复核是另一项独立操作:请重新看过下面的当前差异再完成复核。',
  en: 'You confirmed this change plan. The review is a separate act: read the current difference below again before completing it.',
})

/** C01 / C04: a human column holding a value is shown as present — it belongs to the state BEFORE the change. */
export const STOCK_PREP_REFRESH_BEFORE_CHANGE_NOTE: StockPrepPlainText = Object.freeze({ zh: '属于变更前状态', en: 'belongs to the state before the change' })

/** R-63 ⑥ (the S-root rule). */
export const STOCK_PREP_REFRESH_ROOT_NOTE: StockPrepPlainText = Object.freeze({
  zh: '根件的单层用量按根需求量写入',
  en: 'a root’s single-level quantity is written as the root demand quantity',
})

/** After a change-plan confirm (201, `nextStep: 'preview_again'`). */
export const STOCK_PREP_REFRESH_PLAN_CONFIRMED_NEXT: StockPrepPlainText = Object.freeze({
  zh: '变更计划已确认。必须重新试算并写入,新的内容才会写进备料表;写入后回到这里完成变更复核。',
  en: 'The change plan is confirmed. Preview again and write — only then does the new content reach the sheet; after the write, come back here to complete the change review.',
})

/** After a review (200). R-77 ⑨: 复核 does not replace 核对. */
export const STOCK_PREP_REFRESH_REVIEWED_NEXT: StockPrepPlainText = Object.freeze({
  zh: '复核已记录。复核不代替核对:如果写入之后还没有核对过,项目备料页会显示「已执行待核对」,请点「核对」(再试算一次);核对通过后才能正式导出。',
  en: 'The review is recorded. The review does not replace the check: if the write has not been checked yet, the project page shows “written, awaiting check” — press “Check” (one more preview); the formal export opens once it passes.',
})

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 6a-3 (S6-3; step-6 design §3.5, §3.8, §3.11, §5.4; register R-91) — the RECOVERY CARD of
// 「物料变更确认」. Every closed token the card shows has words (RC-WORDS reads the plugin's live lists); a token outside a
// map reads 「未识别」 with the token apart from the sentence (the RS-WORDS rule). Values-free: tokens and counts only.
// ---------------------------------------------------------------------------

/** The recovery's classification result (execution-intent.cjs `INTENT_RESULTS` + the store's `unknown`). */
export const STOCK_PREP_RECOVERY_RESULT_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  landed: Object.freeze({ zh: '全部已写入:表格证明上次计划写的每一行都写进去了', en: 'All landed: the sheet proves every row the last write planned landed' }),
  nothing_landed: Object.freeze({ zh: '都没写入:表格证明上次计划写的行一行都没写进去', en: 'Nothing landed: the sheet proves none of the planned rows landed' }),
  mixed: Object.freeze({ zh: '写入了一部分:表格证明哪些行写进去了、哪些没有', en: 'Partly landed: the sheet proves which rows landed and which did not' }),
  unprovable: Object.freeze({ zh: '证明不了:表格无法证明上次写入落了哪些行', en: 'Unprovable: the sheet cannot prove which rows the last write landed' }),
  unknown: Object.freeze({ zh: '结果未知:按手册结束,没有核对', en: 'Unknown: closed per the runbook without a check' }),
})

/** Why a close is refused (execution-recovery.cjs `RECOVERY_REFUSAL_REASONS`). */
export const STOCK_PREP_RECOVERY_REASON_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  intent_missing: Object.freeze({ zh: '这次执行没有留下写入计划记录(较早的版本写的)', en: 'This execution left no record of what it meant to write (an older build wrote it)' }),
  intent_corrupt: Object.freeze({ zh: '这次执行留下的写入计划记录不完整', en: 'The record of what this execution meant to write is incomplete' }),
  recompute_disagrees: Object.freeze({ zh: '重新计算的结果和表格对不上(系统自检发现的问题)', en: 'The recomputation disagrees with the sheet (a self-check found it)' }),
  duplicate_rows: Object.freeze({ zh: '表格里同一行出现了不止一次', en: 'The same row appears more than once in the sheet' }),
  record_vanished: Object.freeze({ zh: '要改的行在表格里已经不见了', en: 'A row the write meant to change is gone from the sheet' }),
  record_replaced: Object.freeze({ zh: '要改的行在表格里被换成了另一条记录', en: 'A row the write meant to change was replaced by another record' }),
  diverged: Object.freeze({ zh: '有的行既不是写入前的样子,也不是计划写成的样子(可能有人改过)', en: 'Some rows are neither as they were before nor as planned (someone may have edited them)' }),
  pull_batch_moved: Object.freeze({ zh: '这次执行关联的拉取批次不是它自己的(系统自检发现的问题)', en: 'The pull batch linked to this execution is not its own (a self-check found it)' }),
})

/** One intended row's class (execution-intent.cjs `INTENT_ENTRY_CLASSES`). */
export const STOCK_PREP_RECOVERY_CLASS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  landed: Object.freeze({ zh: '已写入', en: 'Landed' }),
  not_landed: Object.freeze({ zh: '没写入', en: 'Not landed' }),
  diverged: Object.freeze({ zh: '对不上', en: 'Diverged' }),
  duplicate: Object.freeze({ zh: '重复', en: 'Duplicate' }),
  vanished: Object.freeze({ zh: '已不见', en: 'Vanished' }),
  replaced: Object.freeze({ zh: '被替换', en: 'Replaced' }),
})

/** What the write meant to do to the row (the intent entry's kind). */
export const STOCK_PREP_RECOVERY_KIND_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  add: Object.freeze({ zh: '新增', en: 'Add' }),
  update: Object.freeze({ zh: '更新', en: 'Update' }),
  inactive: Object.freeze({ zh: '停用', en: 'Inactivate' }),
})

/** An execution's status (continuation-store.cjs `EXECUTION_STATUSES`). */
export const STOCK_PREP_EXECUTION_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  running: Object.freeze({ zh: '写入中', en: 'Writing' }),
  succeeded: Object.freeze({ zh: '已完成', en: 'Succeeded' }),
  partial: Object.freeze({ zh: '部分行已确认写入', en: 'Some writes confirmed' }),
  failed: Object.freeze({ zh: '失败', en: 'Failed' }),
  aborted: Object.freeze({ zh: '中途停止', en: 'Stopped part-way' }),
  verified_closed: Object.freeze({ zh: '已核对结束', en: 'Checked and closed' }),
})

/** How an execution was closed (continuation-store.cjs `CLOSED_MODES`). */
export const STOCK_PREP_EXECUTION_CLOSED_MODE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  self_verified: Object.freeze({ zh: '系统自动核对(一行都没写)', en: 'Self-checked (nothing was written)' }),
  puller_verified: Object.freeze({ zh: '拉取人员核对后结束', en: 'Closed after the puller’s check' }),
  runbook: Object.freeze({ zh: '平台管理员按手册结束', en: 'Closed by the platform admin per the runbook' }),
  legacy_runbook: Object.freeze({ zh: '升级前按旧手册结束', en: 'Closed per the old runbook before the upgrade' }),
})

/** What the close did to a bound change plan (continuation-store.cjs `closePlanCellWithin` outcomes). */
export const STOCK_PREP_RECOVERY_PLAN_OUTCOME_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  written: Object.freeze({ zh: '变更计划已登记，等待复核', en: 'The change plan has been registered for review' }),
  kept_confirmed: Object.freeze({ zh: '变更计划仍是已确认,重新试算后照常写入', en: 'The change plan stays confirmed; preview again and it is written as usual' }),
  invalidated: Object.freeze({ zh: '变更计划已作废,下次试算会重新列出变化', en: 'The change plan is void; the next preview lists the changes again' }),
  invalidated_recovered: Object.freeze({ zh: '原计划已作废，恢复时登记的行待复核。请核对当前表值', en: 'The original plan is void. Check current values for rows registered during recovery' }),
  recovered: Object.freeze({ zh: '恢复时登记的行待复核。请核对当前表值', en: 'Check current values for rows registered for review during recovery' }),
  unchanged: Object.freeze({ zh: '变更计划没有变化', en: 'The change plan is unchanged' }),
})

/** What the close did to 批次标识's batch (pull-batch-store.cjs `batchWithin` outcomes) — shown only while the switch is on. */
export const STOCK_PREP_RECOVERY_BATCH_OUTCOME_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  none: Object.freeze({ zh: '拉取批次没有变化', en: 'The pull batch is unchanged' }),
  kept_open: Object.freeze({ zh: '拉取批次保持未结束,下次写入继续用它', en: 'The pull batch stays open; the next write continues it' }),
  closed: Object.freeze({ zh: '拉取批次已结束', en: 'The pull batch is closed' }),
  already_closed: Object.freeze({ zh: '拉取批次早已结束', en: 'The pull batch was already closed' }),
})

/** The card's lead (a puller's work, not a fault; what the two buttons do). */
export const STOCK_PREP_RECOVERY_CARD_INTRO: StockPrepPlainText = Object.freeze({
  zh: '上次写入没有正常结束。先点「核对上次写入」:系统按表格现在的内容核对上次写进去了哪些行(不会写任何东西);核对能证明时,再输入项目号点「结束这次执行」。',
  en: 'The last write did not finish cleanly. First press “Check the last write”: the system checks the sheet as it is now for which rows landed (it writes nothing); when the check proves it, type the project number and press “Close this execution”.',
})

/**
 * The card with NOTHING unfinished in the list while the page says 失败待恢复. The server derives that state from an
 * abandoned lease alone (stock-preparation-refresh-state.cjs: a held, not live lease with no unfinished row) — a close
 * that committed while its release failed, or a crashed pull that left no execution row. No recovery control exists for
 * it, so the way out is named: re-read first (it may just have been closed); if it persists, ONE applicable pull-tier
 * preview clears the abandoned lease (the generation bump on mint, http-routes.cjs `projectWriteGenerationBinder`; the
 * preview's recovery answer counts unfinished ROWS only, stock-preparation-refresh-lanes.cjs `previewRecoveryOf`) —
 * the same wording as `STOCK_PREP_EXPORT_BLOCKED/lease_in_flight`; otherwise the platform admin.
 */
export const STOCK_PREP_RECOVERY_CARD_NONE: StockPrepPlainEntry = Object.freeze({
  zh: '执行记录里没有找到未完成的执行(可能刚被结束)。',
  en: 'No unfinished execution is in the list (it may have just been closed).',
  zhNext: '先点上面的「重新读取」。如果本项目仍显示「上次写入未完成」,可能是一次中断的写入还占着这张表的写入:请到项目备料页重新试算一次,而且要是一次能应用的试算(结果可以应用,没有被挂起或拒绝)——这样的试算会清掉中断留下的占用;还是这样,请联系平台管理员。',
  enNext: 'Press “Read again” above first. If this project still shows “Last write unfinished”, an interrupted write may still hold this sheet’s write turn: preview once on the project page, and it must be a preview that can be applied (not suspended or refused) — such a preview clears what the interruption left; if it still persists, ask the platform admin.',
})

/** UNPROVABLE (design §5.4). */
export const STOCK_PREP_RECOVERY_UNPROVABLE_HINT: StockPrepPlainText = Object.freeze({
  zh: '表格证明不了写进了哪些行,不能在这里结束。请平台管理员按手册处理。',
  en: 'The sheet cannot prove which rows landed, so it cannot be closed here. Ask the platform admin to handle it per the runbook.',
})

/** close-unverified's warning (design §3.8; admin only). */
export const STOCK_PREP_RECOVERY_UNVERIFIED_WARNING: StockPrepPlainText = Object.freeze({
  zh: '按手册结束不核对结果:结果记为「未知」,不算核对通过;变更计划要改的每一行都转为待复核,下次试算会重新挂起需要确认的行。',
  en: 'A runbook close does not check the result: it is recorded as “unknown” and is not a passed check; every row a change plan meant to change goes to review, and the next preview suspends again on whatever needs a decision.',
})

/** After a close (design §5.4 「请重新预览」). */
export const STOCK_PREP_REFRESH_RECOVERED_NEXT: StockPrepPlainText = Object.freeze({
  zh: '这次执行已结束。请重新试算:以新的试算为准,不要沿用结束之前的试算结果。',
  en: 'The execution is closed. Preview again: go by the new preview, never by one made before the close.',
})

/** RC-W5: the `recovery_closed` bump after the release did not land (T6-8) — the close itself stands. */
export const STOCK_PREP_RECOVERY_GENERATION_NOT_BUMPED: StockPrepPlainText = Object.freeze({
  zh: '结束已经记下了,但系统没能刷新写入标记(不影响结束本身)。更要重新试算一次,再写入。',
  en: 'The close is recorded, but the system could not refresh the write marker (the close itself stands). All the more reason to preview once more before writing.',
})

/**
 * The card's own readings of a refusal (the STOCK_PREP_LARGE_BOM_ERROR_PLAIN precedent): the generic copy of these
 * codes talks about previews and syncs; inside a recovery the same code means "the check / close did not happen —
 * check again". Resolution: card reason entry → card code entry → stockPrepErrorPlain (reason → code → generic).
 */
export const STOCK_PREP_RECOVERY_ERROR_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  STOCK_PREP_PROJECT_WRITE_LOCKED: Object.freeze({
    zh: '这张表的写入正被占用(一次拉取正在写,或另一次核对正在进行),这次没有核对也没有结束;什么都没有改动。',
    en: 'This sheet’s write turn is held (a pull is writing, or another check is running), so nothing was checked or closed; nothing was changed.',
    zhNext: '请稍后再点一次。',
    enNext: 'Press it again shortly.',
  }),
  'STOCK_PREP_PROJECT_WRITE_LOCKED/holder_in_write': Object.freeze({
    zh: '中断的那次写入还卡在一次表格写入里,这次没有核对也没有结束;什么都没有改动。',
    en: 'The interrupted write is still stuck inside one sheet write, so nothing was checked or closed; nothing was changed.',
    zhNext: '请稍后再点一次;一直这样请联系平台管理员。',
    enNext: 'Press it again shortly; if it persists, ask the platform admin.',
  }),
  STOCK_PREP_PROJECT_WRITE_LEASE_LOST: Object.freeze({
    zh: '核对期间这张表的写入被别的操作接管了,这次没有结束;什么都没有改动。',
    en: 'Another operation took this sheet’s write turn during the check, so nothing was closed; nothing was changed.',
    zhNext: '请重新核对上次写入。',
    enNext: 'Check the last write again.',
  }),
  STOCK_PREP_PULL_STATE_MOVED: Object.freeze({
    zh: '核对之后本项目的状态又变了(执行记录或变更计划刚被改动),这次没有结束;什么都没有改动。',
    en: 'This project’s state moved after the check (the execution or the change plan just changed), so nothing was closed; nothing was changed.',
    zhNext: '请重新核对上次写入。',
    enNext: 'Check the last write again.',
  }),
  'STOCK_PREP_PULL_STATE_MOVED/intent_moved': Object.freeze({
    zh: '核对之后这次执行的写入计划记录变了,这次没有结束;什么都没有改动。',
    en: 'The record of what this execution meant to write changed after the check, so nothing was closed; nothing was changed.',
    zhNext: '请重新核对上次写入。',
    enNext: 'Check the last write again.',
  }),
  STOCK_PREP_REFRESH_RECOVERY_UNPROVABLE: Object.freeze({
    zh: '结束时发现表格证明不了写进了哪些行,这次执行仍保持未完成;什么都没有改动。',
    en: 'At the close the sheet could not prove which rows landed, so the execution stays unfinished; nothing was changed.',
    zhNext: '请重新核对上次写入看原因;证明不了时请平台管理员按手册处理。',
    enNext: 'Check the last write again to see why; when it cannot be proven, ask the platform admin to handle it per the runbook.',
  }),
})

/** The card's reading of a refusal: its own entries first (reason, then code), then the shared lookup. */
export function stockPrepRecoveryErrorPlain(code: string, reason?: string | null): StockPrepPlainEntry {
  return (reason ? lookup(STOCK_PREP_RECOVERY_ERROR_PLAIN, `${code}/${reason}`) : null)
    ?? lookup(STOCK_PREP_RECOVERY_ERROR_PLAIN, code)
    ?? stockPrepErrorPlain(code, reason)
}

// ---------------------------------------------------------------------------
// Confirmation-queue conflict types — 什么情况 (2026-09-10 field report).
//
// The queue's 「什么情况」 column used to render `row.conflictType` verbatim — a server enum an
// operator has never been taught (`SOURCE_VALUE_NOT_A_STRING`, `carry_reattach_requires_confirm`)
// sitting next to a row whose 「我来定…」 button is greyed out for a reason the page never explained.
// Observed 2026-09-10: a materials admin saw six `SOURCE_VALUE_NOT_A_STRING` rows, all "等您确认",
// all undecidable, and no words on screen for why.
//
// Covers the full per-cell COERCION reason vocabulary (stock-preparation-ext-field-mapping.cjs
// STOCK_PREPARATION_EXT_FIELD_MAPPING_ERROR_REASONS' coercion slice, lines ~160-167), the one
// conflict type the confirm endpoint actually implements (`duplicate_expanded_key` —
// confirmable, kept here anyway so the column reads the same plain sentence whether or not the row
// happens to be actionable), the missing-component hold, and the carry-policy conflict family
// (`stock-preparation-carry-policy.cjs` CARRY_CONFLICT_TYPES) — every one of those is also refused by
// the confirm endpoint today (FIRST_CUT_CONFLICT_TYPE is the only accepted type) and so needed the
// same "what happened" treatment. EVERY LOOKUP FAILS SOFT: an unmapped/future conflict type renders
// as its raw token, exactly as before this map existed — never a blank cell.
// ---------------------------------------------------------------------------

export const STOCK_PREP_CONFLICT_TYPE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  duplicate_expanded_key: Object.freeze({
    zh: '同一个物料在这个项目里展开成了不止一行,系统认不出该保留哪一行',
    en: 'The same material expanded into more than one row for this project, and the system cannot tell which to keep',
  }),
  missing_component: Object.freeze({
    zh: 'BOM 里引用的零件在源系统的物料表里找不到',
    en: 'The BOM references a part that is missing from the source system\'s parts library',
  }),
  SOURCE_VALUE_NOT_A_STRING: Object.freeze({
    zh: '源值不是文本(多为数字型属性)',
    en: 'The source value is not text (often a numeric-looking field)',
  }),
  SOURCE_VALUE_NOT_A_NUMBER: Object.freeze({
    zh: '源值不是数字',
    en: 'The source value is not a number',
  }),
  SOURCE_VALUE_NOT_A_DATE: Object.freeze({
    zh: '源值不是日期',
    en: 'The source value is not a date',
  }),
  SOURCE_VALUE_NOT_A_BOOLEAN: Object.freeze({
    zh: '源值不是"是/否"这种类型',
    en: 'The source value is not a yes/no value',
  }),
  SOURCE_VALUE_NOT_AN_OPTION: Object.freeze({
    zh: '源值不在这个字段允许的选项里',
    en: 'The source value is not one of this field\'s allowed options',
  }),
  SOURCE_VALUE_SECRET_SHAPED: Object.freeze({
    zh: '源值形似密钥或密码,系统拒绝把它写进表里',
    en: 'The source value looks like a secret or password, and the system refused to write it into the sheet',
  }),
  carry_ambiguous_component_source: Object.freeze({
    zh: '这一行有不止一个可能延续的来源零件,分不清该接上哪一个',
    en: 'This row has more than one possible source component to carry forward from, and it is unclear which one',
  }),
  carry_reattach_requires_confirm: Object.freeze({
    zh: '这一行要不要接上一版数据,需要有人确认',
    en: 'Whether this row continues from the previous version needs a person to confirm',
  }),
  carry_conflicting_source_content: Object.freeze({
    zh: '这一行的内容和上一版的数据对不上',
    en: 'This row\'s content conflicts with the previous version\'s data',
  }),
})

/** `null` for anything outside the map — the caller falls back to the raw token, never a blank cell. */
export function stockPrepConflictTypePlain(conflictType: string | null | undefined): StockPrepPlainText | null {
  return lookup(STOCK_PREP_CONFLICT_TYPE_PLAIN, conflictType)
}

// ---------------------------------------------------------------------------
// 「复制这条报错」— the fixed, values-free copy payload every two-line error carries (P0-5, I-21).
//
// Deliberately NOT the zh/zhNext prose above: that prose is free text an implementer may one day want
// to reword, and letting a "copy" button serialise arbitrary prose is how a values-free surface
// eventually copies something it should not. What a person actually needs to hand to us is the CODE
// (what we grep support threads for) plus ONE fixed sentence saying what a blob like this is for.
// Nothing here is ever interpolated with response content — `code` is expected to already be the
// clamped, identifier-shaped string every caller renders beside the sentence.
// ---------------------------------------------------------------------------

export const STOCK_PREP_ERROR_COPY_SENTENCE: StockPrepPlainText = Object.freeze({
  zh: '这是备料工作台的一条报错,请把这段文字和发生的时间一起发给管理员。',
  en: 'This is an error from the stock-preparation workbench — send this text, with when it happened, to an administrator.',
})

export function stockPrepErrorCopyText(code: string | null | undefined, zh: boolean): string {
  const safeCode = typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN'
  const sentence = zh ? STOCK_PREP_ERROR_COPY_SENTENCE.zh : STOCK_PREP_ERROR_COPY_SENTENCE.en
  return `${safeCode} — ${sentence}`
}

// ---------------------------------------------------------------------------
// THE TWO PLATFORM-ADMIN BUTTONS ON THE CONFIRMATION QUEUE — WHAT HAPPENED
// ---------------------------------------------------------------------------
//
// 建账本 / 重新扫描 emitted an event nothing listened to, so pressing either did nothing at all and
// said nothing about it. Wiring them means the page now has to be able to say what happened, and
// these are those sentences. VALUES-FREE by construction: no interpolation, so no project number and
// no material can reach them — the counts a run produces are read in the 数据冲突确认 list below, which
// is the surface built to show them.
export const STOCK_PREP_ADMIN_ACTION_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  // Idempotent: the route creates the ledger table if it is missing and reports the mode otherwise.
  // The copy therefore does not promise "created" — it promises the END STATE, which is what an
  // admin pressing it twice needs to hear.
  ENSURE_OK: Object.freeze({
    zh: '确认账本已经就位。这个操作重复点也不会重复建表。',
    en: 'The confirmation ledger is in place. Pressing this again creates nothing twice.',
  }),
  // Reconcile RE-READS the source and rebuilds the SERVER's pending list; it decides nothing on the
  // operator's behalf, which is the half most worth saying out loud.
  //
  // IT NO LONGER SENDS ANYONE BACK TO A BUTTON (P0-8 / 验收 9). The old wording ended with 「请点上面
  // 的「刷新列表」看最新的待确认清单」, which was true only while the shell left the table stale after a
  // successful re-scan. The shell now re-reads the queue itself the moment this sentence appears
  // (StockPreparationWorkspace.vue's `handleAdminAction`), so that half was worse than redundant: the
  // screen would have said 「已经替您重读了」 and 「请您再点一次刷新」 at the same time.
  //
  // IT STILL DOES NOT PROMISE THE SCREEN'S CONTENT. The sentence describes the two things that DID
  // happen — the server re-scanned, and the list was re-read on the reader's behalf — not a claim
  // that the table below is now correct: a re-read that fails renders the queue's own error line
  // right beside this notice, and copy asserting 「下面就是最新的」 would be contradicted by it.
  RECONCILE_OK: Object.freeze({
    zh: '已经重新扫描过一遍,下面的清单也替您重读了一遍,不用再手动点刷新。系统没有替任何人做决定。',
    en: 'The re-scan is done, and the list below was re-read for you — no need to press refresh yourself. Nothing was decided on anyone’s behalf.',
  }),
  // The reconcile route is scoped to ONE project. Without a number there is nothing to scan, and
  // sending the request anyway would answer with a shapeless 400 the operator cannot act on.
  PROJECT_NO_REQUIRED: Object.freeze({
    zh: '请先填一个项目号,再点重新扫描。',
    en: 'Enter a project number first, then press re-scan.',
  }),
})

/** One of the three sentences above, or null for anything not in the table (fail-quiet). */
export function stockPrepAdminActionPlain(id: string): StockPrepPlainText | null {
  return lookup(STOCK_PREP_ADMIN_ACTION_PLAIN, id)
}

// ---------------------------------------------------------------------------
// 项目备料页 — READ-SHAPED FAILURE COPY
// ---------------------------------------------------------------------------
//
// WHY THIS IS A SECOND TABLE AND NOT MORE ROWS IN THE ONE ABOVE. Every entry above, and the generic
// it falls back to, says a variation of 「这一步没有保存成功,数据没有变化。」 — which is exactly
// right for the surface that table was built for, the confirmation queue, where every failure IS a
// failed write. The project board writes NOTHING. Telling an operator whose board read timed out
// that "nothing was saved" is not merely clumsy: it answers a question they did not ask and implies
// they lost work they never did.
//
// So a read surface gets read-shaped sentences, and the LOOKUP falls back to a read-shaped generic
// rather than the write one. The codes that genuinely belong to both planes (FORBIDDEN and friends)
// are still resolved out of the shared table first, so there is one place to change them.
// TWO LINES HERE TOO (P0-5). Widened to `StockPrepPlainEntry` alongside `STOCK_PREP_ERROR_PLAIN`,
// for the same reason and with the same guarantee: `zh`/`en` are byte-identical to what they were,
// so every existing assertion still reads the same first line; `zhNext`/`enNext` are additive.
// This table matters MORE than the write one for the second line, because this is the table the
// operator's own page reads — the confirmation queue is where an admin looks, the project board is
// where the floor lives.
export const STOCK_PREP_BOARD_ERROR_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  // The board's own 404. Deliberately DOES NOT say "this project does not exist" — the refusal is
  // shapeless by construction (a project of another tenant and a number nobody has are the same
  // answer), so the copy must not claim to know which it was. It says what the operator can do.
  STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND: Object.freeze({
    zh: '这个项目号在您这里还没有数据。',
    en: 'There is no data for this project number here yet.',
    zhNext: '号码没打错的话,用「从 PLM 拉取数据」把它拉进来。',
    enNext: 'If the number is right, use “Pull from PLM” to bring it in.',
  }),
  STOCK_PREPARATION_PROJECT_BOARD_REQUEST_INVALID: Object.freeze({
    zh: '请求里的项目号不对,请重新输入一次。',
    en: 'The project number in that request was not valid — type it again.',
    zhNext: '项目号只认字母、数字和短横线;去掉空格和中文标点再试。',
    enNext: 'A project number takes letters, digits and hyphens only — drop spaces and punctuation, then try again.',
  }),
  // PR-7 (PR-5 bd N4): the board READ itself refuses when the project's batch-refresh records sit elsewhere or
  // cannot be read (plugin stock-preparation-project-board.cjs rethrows the reader's refusals). READ-shaped.
  STOCK_PREP_REFRESH_TARGET_RETARGETED: Object.freeze({
    zh: '这个项目的分批拉取记录在另一张备料表上(目标表改指过),项目情况没有显示。',
    en: 'This project’s batch-refresh records sit on another stock-prep sheet (the target was re-pointed), so its status is not shown.',
    zhNext: '请联系负责人核对项目表登记;什么都没有改动。',
    enNext: 'Ask the owner to check the project-sheet registration; nothing was changed.',
  }),
  STOCK_PREP_REFRESH_TENANT_MISMATCH: Object.freeze({
    zh: '这个项目的分批拉取记录与当前租户不一致,项目情况没有显示。',
    en: 'This project’s batch-refresh records do not match the current tenant, so its status is not shown.',
    zhNext: '请联系负责人核对项目表登记;什么都没有改动。',
    enNext: 'Ask the owner to check the project-sheet registration; nothing was changed.',
  }),
  STOCK_PREP_REFRESH_STORE_FAILED: Object.freeze({
    zh: '分批拉取的状态存储暂时读不出,项目情况没有显示。',
    en: 'The batch-refresh state store could not be read just now, so this project’s status is not shown.',
    zhNext: '稍后再刷新;一直这样请联系平台管理员(数据库可能缺迁移 102/103)。',
    enNext: 'Refresh again shortly; if it persists, ask the platform admin (the database may lack migrations 102/103).',
  }),
})

/** The board's read-shaped generic: nothing was changed, because nothing was going to be. */
export const STOCK_PREP_BOARD_ERROR_GENERIC: StockPrepPlainEntry = Object.freeze({
  zh: '没能读到这个项目的情况,请稍后再试一次。什么都没有改动。',
  en: 'Could not read this project’s status — try again shortly. Nothing was changed.',
  zhNext: '过一会儿再刷新一次;一直这样就把下面的报错代码给管理员。',
  enNext: 'Refresh again shortly; if it keeps happening, give an administrator the code below.',
})

/**
 * The board's failure copy. Its OWN codes first, then the shared table (so FORBIDDEN and the other
 * cross-plane codes keep one definition), then a READ-shaped generic — never the write one.
 */
export function stockPrepBoardErrorPlain(code: string): StockPrepPlainEntry {
  return lookup(STOCK_PREP_BOARD_ERROR_PLAIN, code)
    ?? lookup(STOCK_PREP_ERROR_PLAIN, code)
    ?? STOCK_PREP_BOARD_ERROR_GENERIC
}

// The queue also uses this copy after withdrawing a plan on a failed access recheck.
// A directory timeout says nothing about whether the account belongs to the factory.
const REFRESH_ACCESS_ERRORS: Record<string, StockPrepPlainEntry> = {
  // The directory adapter can also return a negative membership verdict on a failed lookup.
  OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED: {
    zh: '未能确认当前账号所属的工厂，已隐藏明细。',
    en: 'We could not verify this account’s factory membership. Details are hidden.',
    zhNext: '请稍后点「重新读取」。如果仍然失败，请联系管理员核对账号归属。',
    enNext: 'Select Read again shortly. If this continues, ask an administrator to check your factory membership.',
  },
  OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE: {
    zh: '暂时无法核实你的备料权限，已隐藏明细。',
    en: 'We could not verify your stock preparation access. Details are hidden.',
    zhNext: '请稍后点「重新读取」，核对最新状态后再操作。如果仍然失败，请联系管理员。',
    enNext: 'Select Read again shortly and check the latest status before proceeding. Contact an administrator if this continues.',
  },
  OPERATOR_SCOPE_UNAUTHENTICATED: {
    zh: '登录状态已失效，已隐藏明细。',
    en: 'Your session has expired. Details are hidden.',
    zhNext: '请重新登录，再打开项目核对最新状态。',
    enNext: 'Sign in again and reopen the project to check its current status.',
  },
  OPERATOR_SCOPE_PRINCIPAL_UNKNOWN: {
    zh: '无法确认当前登录账号，已隐藏明细。',
    en: 'We could not verify the current account. Details are hidden.',
    zhNext: '请核对登录账号，再点「重新读取」。',
    enNext: 'Check the signed-in account, then select Read again.',
  },
  OPERATOR_SCOPE_TIER_REQUIRED: {
    zh: '当前账号缺少备料拉取权限，已隐藏明细。',
    en: 'This account lacks stock preparation pull access. Details are hidden.',
    zhNext: '请联系管理员核对角色权限，恢复权限后点「重新读取」。',
    enNext: 'Ask an administrator to check your role. Select Read again once access is restored.',
  },
}

/** Holds and plans share refusal codes with decisions, but their initial GET cannot fail a save. */
export function stockPrepRefreshReadErrorPlain(code: string, reason?: string | null): StockPrepPlainEntry {
  const refusal = lookup(REFRESH_ACCESS_ERRORS, code === 'UNAUTHORIZED' ? 'OPERATOR_SCOPE_UNAUTHENTICATED' : code)
  if (refusal) return refusal
  const entry = stockPrepErrorPlain(code, reason)
  return code === 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED' || entry === STOCK_PREP_ERROR_GENERIC
    ? STOCK_PREP_BOARD_ERROR_GENERIC : entry
}

/**
 * The HTTP read failures the install page surfaces. Status stays visible beside it (rendered as a
 * `<code>` token by every call site, never folded into this sentence). `zhNext` widened alongside
 * `STOCK_PREP_ERROR_PLAIN` (P0-5): the two render points that use this constant (the manifest/
 * deployment-preflight read and the source-preflight read) get the same two-line treatment.
 */
export const STOCK_PREP_READ_FAILED: StockPrepPlainEntry = Object.freeze({
  zh: '没能读到这套部署的信息,请稍后再试。',
  en: 'Could not read this deployment’s information — try again shortly.',
  zhNext: '过一会儿刷新重试;一直不行就把下面的 HTTP 状态码给管理员。',
  enNext: 'Refresh and try again shortly; if it persists, give an administrator the HTTP status code below.',
})

// ---------------------------------------------------------------------------
// 源就绪预检 (「检查这个源」) — THE FOUR REFUSALS THE CHECK ITSELF PRODUCES.
//
// WHY THESE ARE NOT THE GENERIC SENTENCES. The ops panel turned every 403 into 「需要对接读取权限」
// and every 400 into 「目标表配置不对」, and the install page answered all of them with
// 「请稍后再试」. The route now refuses for reasons none of those name: the account has no
// organisation membership, the request named another organisation, the connection will not let THIS
// account read it, or the lookup of the bound source did not answer. Telling a person who HOLDS the
// read permission that they need it, or telling them to wait out a refusal that will not change, sends
// them after the wrong fix. Each entry says what happened and what the person can do.
//
// KEYED BY STATUS AND CODE TOGETHER (see `stockPrepSourcePreflightRefusalKind`), so a code arriving
// with an unexpected status is not given a sentence it may not deserve — it falls back to the old
// generic wording, as every lookup in this file does. Values-free: nothing below names a tenant, an
// account, a connection or a source.
// ---------------------------------------------------------------------------

export type StockPrepSourcePreflightRefusal =
  | 'no-membership'
  | 'other-organisation'
  | 'not-connection-owner'
  | 'binding-unavailable'

export const STOCK_PREP_SOURCE_PREFLIGHT_REFUSAL_PLAIN: Record<StockPrepSourcePreflightRefusal, StockPrepPlainEntry> = Object.freeze({
  'no-membership': Object.freeze({
    zh: '这个账号还没有加入这家工厂的组织,所以不能在这里检查源。这不是故障,再点也一样。',
    en: 'This account has not been added to this organisation, so it cannot check the source here. This is not an outage, and pressing again will not change it.',
    zhNext: '请管理员把这个账号加入本工厂的组织,然后退出并重新登录一次,再来检查。',
    enNext: 'Ask an administrator to add this account to the organisation, then sign out, sign back in, and run the check again.',
  }),
  'other-organisation': Object.freeze({
    zh: '这次检查指定的工厂(组织)不是您账号所属的那一家,为保护数据什么都没有检查。',
    en: 'This check named a different organisation from the one your account belongs to, so nothing was checked, to protect the data.',
    zhNext: '回到您自己工厂的页面再检查,或者退出后重新登录一次;在当前页面再点也不会变。',
    enNext: 'Go back to your own organisation’s page and run the check there, or sign out and sign back in; pressing again on this page will not change it.',
  }),
  'not-connection-owner': Object.freeze({
    zh: '这个检查用您自己的账号去读源库,而这个连接没有让您的账号读 —— 最常见的原因是这个连接属于别人(当初建立或绑定它的人)。源本身不一定有问题。',
    en: 'This check reads the source with your own identity, and the connection did not let your account read it — most often because the connection belongs to someone else (whoever set it up or bound it). The source itself may be fine.',
    zhNext: '请这个连接的建立者来做这次检查,或请管理员核对连接归属;用您的账号重试不会变。',
    enNext: 'Ask the person who set up the connection to run the check, or ask an administrator to check who owns the connection; retrying from your account will not change it.',
  }),
  'binding-unavailable': Object.freeze({
    zh: '查找这台系统绑定了哪个源的那一步暂时没有应答,所以什么都没检查,源也没有被读。',
    en: 'The step that looks up which source this system is bound to did not answer just now, so nothing was checked and the source was not read.',
    zhNext: '过一会儿再检查一次;一直这样的话,把这条报错告诉管理员。',
    enNext: 'Run the check again in a little while; if it keeps happening, tell an administrator about this error.',
  }),
})

const STOCK_PREP_SOURCE_PREFLIGHT_REFUSAL_BY_STATUS_AND_CODE: Readonly<Record<string, StockPrepSourcePreflightRefusal>> = Object.freeze({
  '403 OPERATOR_SCOPE_TENANT_REQUIRED': 'no-membership',
  '403 OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED': 'no-membership',
  '403 OPERATOR_SCOPE_TENANT_MISMATCH': 'other-organisation',
  '403 OPERATOR_SCOPE_TENANT_CONTRADICTED': 'other-organisation',
  '400 CONNECTION_CANONICAL_UNAVAILABLE': 'not-connection-owner',
  '503 SOURCE_PREFLIGHT_BINDING_UNAVAILABLE': 'binding-unavailable',
})

/** Which of the four refusals a failed source-preflight read was, or `null` for anything else. */
export function stockPrepSourcePreflightRefusalKind(status: unknown, code: unknown): StockPrepSourcePreflightRefusal | null {
  if (typeof status !== 'number' || typeof code !== 'string' || code.length === 0) return null
  return lookup(STOCK_PREP_SOURCE_PREFLIGHT_REFUSAL_BY_STATUS_AND_CODE, `${status} ${code}`)
}

/** The plain-language entry for a source-preflight refusal, or `null` so the caller keeps its generic sentence. */
export function stockPrepSourcePreflightRefusalPlain(status: unknown, code: unknown): StockPrepPlainEntry | null {
  const kind = stockPrepSourcePreflightRefusalKind(status, code)
  return kind ? STOCK_PREP_SOURCE_PREFLIGHT_REFUSAL_PLAIN[kind] : null
}

// ---------------------------------------------------------------------------
// 五处诚实文案 (P0-7) — I-10 / I-11 / I-12 / I-13, plus the ledger_missing empty-state button above.
// Each is a standalone constant rather than a new key inside an existing table, because none of them
// answers a server code — they are structural narration the install/queue pages did not carry before.
// ---------------------------------------------------------------------------

/** I-10: the no-go verdict is a diagnosis, never a gate (G5) — said next to the verdict itself. */
export const STOCK_PREP_SOURCE_NO_GO_DISCLAIMER: StockPrepPlainText = Object.freeze({
  zh: '这是一份诊断,不是一道闸门 —— 它不会挡住后面的拉取,只是照现在的配置很可能拉到 0 行。',
  en: 'This is a diagnosis, not a gate — it does not block the pull that follows; it only means that, as configured, the pull is likely to return 0 rows.',
})

/**
 * I-11: said once, in the gap BETWEEN the deployment-preflight card and the source-readiness card.
 *
 * 上面/下面 ARE THE PAGE'S ACTUAL ORDER, not the design doc's. The design sentence was written
 * against P1-7's reordered page (source card first); on today's page the deployment preflight
 * (「先看看这套部署缺什么」) is above and the source readiness (「这家的库能不能接」) is below, so
 * copying it verbatim taught the split backwards — a sentence whose entire job is to stop two
 * similar-looking cards being confused for one another. If P1-7 swaps the cards, swap this too.
 */
export const STOCK_PREP_TWO_PREFLIGHT_RELATION: StockPrepPlainText = Object.freeze({
  zh: '上面查的是这台系统自己,下面查的是客户的库。两者互不替代。',
  en: 'The check above reads this system itself; the one below reads the customer’s database. Neither replaces the other.',
})

/** I-12: next to 「检查这个源」— it never runs on page load (D6), and this says so out loud. */
export const STOCK_PREP_SOURCE_PREFLIGHT_BUTTON_NOTE: StockPrepPlainText = Object.freeze({
  zh: '这会去读客户的库,按需跑,不会自动跑。',
  en: 'This reads the customer’s database — it runs only when you press it, never automatically.',
})

/** I-13: next to 「重新扫描待确认的事(管理员)」— reconcile is per-factory, not per-project. */
export const STOCK_PREP_RECONCILE_BUTTON_NOTE: StockPrepPlainText = Object.freeze({
  zh: '对账按工厂执行,不按项目 —— 它可能让同事正在排队的行作废。',
  en: 'Reconciling runs per factory, not per project — it can supersede rows a colleague already has queued.',
})

/** The `ledger_missing` empty state's new P0 button — the death-end fix (D2/§2.3). */
export const STOCK_PREP_LEDGER_MISSING_ACTION: StockPrepPlainText = Object.freeze({
  zh: '去「部署」',
  en: 'Go to Deployment',
})

/**
 * The `nothing_pending` empty state's new closure button (P0-9, 线框 D ④): "把『确认完要回来再同步一
 * 次』从词表句子变成控件" — turns the queue's OWN closure sentence into a click, back to the project
 * board for the SAME project number.
 *
 * IT IS THE BUTTON'S LABEL AND NOTHING ELSE. The missing-components card's bottom closure line (线框
 * D ③) is a SEPARATE constant, `STOCK_PREP_MISSING_COMPONENTS_RESYNC_HINT` below — same idea, but a
 * whole sentence rather than a four-character label, because that card has no button to attach one to.
 * An earlier draft of this comment claimed the two shared these words; they never did.
 */
export const STOCK_PREP_QUEUE_RESYNC_ACTION: StockPrepPlainText = Object.freeze({
  zh: '再同步一次',
  en: 'Sync once more',
})

/**
 * P1-2 (线框 D ④) — THE SAME BUTTON'S LABEL WHEN THE QUEUE IS COMPOSED IN PLACE (`embedded`).
 *
 * 线框 D writes it out as 「回到上面再同步一次 ▴」, and the extra four characters are the whole point:
 * in the tab this button LEAVES the page, so 「再同步一次」 describes where the operator lands. Inside
 * 项目备料页's 面板 2 it does not leave anything — it takes the operator back UP the same page and
 * runs the sync panel that is already sitting there. A label that only said 「再同步一次」 would be
 * true about the sync and silent about the journey; this one says both, which is what stops the
 * operator hunting for a second button after the page scrolls under them.
 */
export const STOCK_PREP_QUEUE_RESYNC_ACTION_EMBEDDED: StockPrepPlainText = Object.freeze({
  zh: '回到上面再同步一次',
  en: 'Go back up and sync once more',
})

/**
 * I-3 (线框 C 面板 2) — 面板 2「等您拿主意」's STANDING explanatory line, present in BOTH the collapsed
 * and the expanded state.
 *
 * 线框 C draws this sentence inside 面板 2 in both the P0 and the P1 rendering, and it carries the one
 * instruction the whole redesign says is lost most often: confirming is not the last step — the data
 * only reaches 多维表 after one more 同步. Without it the collapsed panel is a box with a count and a
 * toggle and no word about what it is for.
 */
export const STOCK_PREP_CONFIRM_PANEL_NOTE: StockPrepPlainText = Object.freeze({
  zh: '系统拿不准的事排在这里,处理完请拉取人员回到上面点「从PLM拉取数据」。',
  en: 'Anything the system cannot decide lands here. Once resolved, ask a pull operator to select “Pull data from PLM” above.',
})

/** I-4 (线框 D ③): 缺件卡's bottom closure line — there is no "mark done" button on this page; a
 *  later sync is what clears the row. */
export const STOCK_PREP_MISSING_COMPONENTS_RESYNC_HINT: StockPrepPlainText = Object.freeze({
  zh: '补好之后，请拉取人员回到上面点「从PLM拉取数据」,系统会自己发现,不用在这里标记完成。',
  en: 'Once it is fixed, ask a pull operator to select “Pull data from PLM” above — the system finds it on its own; there is no "mark done" button here.',
})

/**
 * 客户反馈 2026-10-21 9a — the sentence beside the 项目接入 panel's (and the large-BOM channel's)
 * open-the-multitable button when the parent holds NO sheet handle. Without a handle the shell pushes
 * the plain `/multitable` route, which is the multitable HOME page: a 「新建 Base」 form and template
 * cards. A customer reading those cards asked whether they had to choose a template for the project.
 * They do not — one project, one sheet, set up from a fixed template — so this says where the button
 * lands, that nothing there is theirs to choose, and where the reason for the missing link is shown.
 *
 * WHERE THE PANEL IS MOUNTED DECIDES THE LAST SENTENCE (review round 1). On 项目备料 (the only place a
 * puller or operator ever sees this panel) the page's own fill area further down already explains the
 * missing link next to its own 「打开多维表首页」 button — that explanation names the administrator and
 * 「数据来源与体检」 — so the panel points DOWN at it rather than sending the reader to the page they are
 * on. On 项目工作台 (platform-admin) it points at 项目列表. Neither tail promises that pulling again
 * creates a link, and the first half says "the system or an administrator" because on a deployment
 * without per-project sheets it is an administrator who builds the sheet.
 */
export type StockPrepNoSheetLinkHintContext = 'board' | 'workspace'

const STOCK_PREP_NO_SHEET_LINK_HINT_LEAD: StockPrepPlainText = Object.freeze({
  zh: '这个项目的备料表链接现在还拿不到,所以这个按钮只会打开多维表首页。备料表由系统或管理员按固定模板建立:不用在首页选模板,也不要在那里新建 Base。',
  en: 'This project’s stock-preparation sheet link is not available yet, so this button only opens the multitable home. The stock-preparation sheet is set up from a fixed template by the system or an administrator — do not pick a template or create a Base there.',
})

const STOCK_PREP_NO_SHEET_LINK_HINT_TAIL: Readonly<Record<StockPrepNoSheetLinkHintContext, StockPrepPlainText>> = Object.freeze({
  board: Object.freeze({
    zh: '为什么还没有链接,见本页下方另一个「打开多维表首页」按钮旁的说明。',
    en: 'Why there is no link yet is explained next to the other “Open the multitable home” button further down this page.',
  }),
  workspace: Object.freeze({
    zh: '请到「项目列表」打开这个项目:能跳就直接跳到备料表,不能会写明原因。',
    en: 'Open this project from Projects: it jumps straight to the sheet when it can, and says why when it cannot.',
  }),
})

export function stockPrepNoSheetLinkHint(context: StockPrepNoSheetLinkHintContext): StockPrepPlainText {
  const tail = STOCK_PREP_NO_SHEET_LINK_HINT_TAIL[context === 'board' ? 'board' : 'workspace']
  return Object.freeze({
    zh: `${STOCK_PREP_NO_SHEET_LINK_HINT_LEAD.zh}${tail.zh}`,
    en: `${STOCK_PREP_NO_SHEET_LINK_HINT_LEAD.en} ${tail.en}`,
  })
}

// ---------------------------------------------------------------------------
// I-20 — field-level tooltips (native `title`, the existing 最近变更(来自 PLM) pattern)
// ---------------------------------------------------------------------------

/** 表里有多少行 (项目工作区状态条). Verbatim from 设计稿 §4.1 I-20's own worked example. */
export const STOCK_PREP_TOOLTIP_ROWS_IN_TABLE: StockPrepPlainText = Object.freeze({
  zh: '拉取目标表里属于这个项目的行,不是 BOM 总行数。',
  en: "Rows in the pull-target table that belong to this project — not the BOM's total line count.",
})

/**
 * ADR §7 (S2, R-36): why the multitable toolbar's 「N 行」 can disagree with the board — the toolbar
 * counts the CURRENT VIEW (the 备料填写视图 shows live rows only), the board counts the table. The
 * toolbar itself is not changed; this sentence rides beside the board's own row count.
 */
export const STOCK_PREP_TOOLTIP_TOOLBAR_ROWS_ARE_VIEW_ROWS: StockPrepPlainText = Object.freeze({
  zh: '多维表工具栏上的「N 行」是当前视图的行数(填写视图只算有效行),所以可能和这里不一样。',
  en: 'The "N rows" on the multitable toolbar counts the current view (the fill view shows active rows only), so it can differ from this number.',
})

/** 待确认 (数据冲突确认「等您处理」计数). */
export const STOCK_PREP_TOOLTIP_PENDING_CONFIRM: StockPrepPlainText = Object.freeze({
  zh: '等您处理 = 还没被确认或挂起的行数,不是这个项目全部的行数。',
  en: 'Waiting for you = rows not yet confirmed or parked — not the project’s total row count.',
})

/** 缺件 (从PLM拉取面板缺件卡标题). */
export const STOCK_PREP_TOOLTIP_MISSING_COMPONENTS: StockPrepPlainText = Object.freeze({
  zh: '缺件种数 = 源系统里找不到的零件去重后的数量,不是出现的次数。',
  en: 'Missing-part count = the number of distinct parts not found in the source system — not how many times they occur.',
})

/** 可导出 (首页「可以导出」筛选). */
export const STOCK_PREP_TOOLTIP_READY_TO_EXPORT: StockPrepPlainText = Object.freeze({
  zh: '可以导出 = 数据已经写进多维表、且没有等您拿主意的事;不代表已经导出过。',
  en: 'Ready to export = the data is already written into the multitable and nothing is waiting on your decision — it does not mean it has already been exported.',
})

// ---------------------------------------------------------------------------
// 首页目录三句提示 (U2 契约 · P0 补项 5) — mutually exclusive, at most one shown, in this order.
// PRESENT ONLY when the matching directory field is the EXPLICIT boolean the sentence names — an
// older backend (or a caller that did not opt in) that OMITS the field must show none of these three;
// `undefined` is "unknown", never "false".
// ---------------------------------------------------------------------------

/**
 * `pullTargetReady === false`.
 *
 * Q8 (ADR adr-stock-prep-project-sheets-20261008 default (iii), S2 / R-36): the `mvp` source is called
 * 「平台登记」 on screen, never 「归档过 / Archived」 — 「已归档」 now belongs to the project-sheet
 * lifecycle (archive instead of delete). The code identifier `mvp` is unchanged.
 */
export const STOCK_PREP_HOME_PULL_TARGET_UNREADABLE: StockPrepPlainText = Object.freeze({
  zh: '自助拉取的项目这次读不到,目录只显示平台登记的项目;您仍可直接输入项目号打开。',
  en: 'Projects pulled by operators could not be read this time; the directory lists platform-registered projects only. You can still open a project by typing its number.',
})

/** Q8: the 「来源」 word for the `mvp` source, used by 项目列表 (code id stays `mvp`). */
export const STOCK_PREP_SOURCE_MVP_LABEL: StockPrepPlainText = Object.freeze({
  zh: '平台登记',
  en: 'Platform-registered',
})

/** `pullTargetScanCapped === true`. */
export const STOCK_PREP_HOME_PULL_TARGET_SCAN_CAPPED: StockPrepPlainText = Object.freeze({
  zh: '项目数超过一次扫描的上限,目录可能不全;找不到的项目请直接输入项目号。',
  en: 'The project count is past what one scan covers, so the list may be incomplete — if you cannot find a project, open it directly by its number.',
})

/** `directoryMayBeIncomplete === true`, and neither of the two more specific sentences above applied. */
export const STOCK_PREP_HOME_DIRECTORY_MAY_BE_INCOMPLETE: StockPrepPlainText = Object.freeze({
  zh: '目录本次可能不全;找不到的项目请直接输入项目号。',
  en: 'The list may be incomplete this time — if you cannot find a project, open it directly by its number.',
})

/** The subset of `StockPreparationOperatorDirectory` `resolveStockPrepPullBanner` reads. Declared as
 *  its own narrow shape (rather than importing the full directory type from confirmationQueue.ts) so
 *  this file — which every stock-prep view already imports for its plain-language text — does not
 *  gain a dependency on the directory service module just to name three optional booleans. */
export interface StockPrepPullBannerDirectory {
  pullTargetReady?: boolean
  pullTargetScanCapped?: boolean
  directoryMayBeIncomplete?: boolean
}

export interface StockPrepPullBanner {
  key: string
  text: StockPrepPlainText
}

/**
 * U2 契约 (P0 补项 5)'s priority chain, used by 项目列表.
 *
 * At most ONE of three sentences, mutually exclusive, in this priority order:
 *   1. `pullTargetReady === false` — the operator's own pull-target store could not be read at all.
 *   2. `pullTargetScanCapped === true` — the standing 「表太大」 scan cap, distinct from a broken read.
 *   3. `directoryMayBeIncomplete === true` and neither of the above already covered it — a shorter
 *      answer for a reason the first two do not name specifically.
 *
 * EVERY CHECK IS `=== true` / `=== false`, NEVER A TRUTHINESS COERCION. An older backend (or a caller
 * that somehow reached this page without opting in) OMITS these fields entirely — `undefined` is
 * "unknown", and the strict comparison is what keeps "unknown" from silently reading as "false" (which
 * would show the FIRST, most alarming sentence on every deployment that simply predates the contract).
 */
export function resolveStockPrepPullBanner(
  directory: StockPrepPullBannerDirectory | null | undefined,
): StockPrepPullBanner | null {
  if (!directory) return null
  if (directory.pullTargetReady === false) {
    return { key: 'pull_target_unreadable', text: STOCK_PREP_HOME_PULL_TARGET_UNREADABLE }
  }
  if (directory.pullTargetScanCapped === true) {
    return { key: 'pull_target_scan_capped', text: STOCK_PREP_HOME_PULL_TARGET_SCAN_CAPPED }
  }
  if (directory.directoryMayBeIncomplete === true) {
    return { key: 'directory_may_be_incomplete', text: STOCK_PREP_HOME_DIRECTORY_MAY_BE_INCOMPLETE }
  }
  return null
}

// ---------------------------------------------------------------------------
// 一线看得见自己工厂的项目 — the five HONEST empty states
// ---------------------------------------------------------------------------

/**
 * WHY THIS TABLE EXISTS. The confirmation queue had ONE empty state — 「都清了」 — and it was shown
 * for three completely different situations: the project had never been synced into this deployment,
 * the operator mistyped the number, and the project was genuinely up to date. Only the third of those
 * is good news, and telling a person "all clear" when the truth is "we have never heard of that
 * number" is the kind of wrong answer that costs a shift.
 *
 * The server now returns the two facts needed to tell them apart (`directoryReady`, `ledgerReady`)
 * plus the caller's own project directory, so each state below is DECIDABLE rather than guessed.
 *
 * …AND THE FIFTH, which is what happens when there is no directory to decide from at all. Three real
 * principals never get one: a `stock-prep:read`-only queue watcher (the client correctly never asks
 * for them), an operate-holder whose load failed, and a tenantless platform admin whom the server
 * refuses by design. The first version of this table had no state for them, so `emptyState` returned
 * null and the page rendered NOTHING where the pre-change page had at least said 「都清了」 — a
 * strictly worse answer than the wrong one it replaced. `directory_unavailable` says both halves of
 * what is actually known, and claims neither the good news nor the accusation.
 *
 * Keys are front-end state ids, not server enums — nothing server-side emits them — so this map is
 * exhaustive by construction and `stockPrepDirectoryEmptyPlain` has no generic fallback to hide a
 * missing case behind. A new state must be added here or it does not render.
 */
export const STOCK_PREP_DIRECTORY_EMPTY_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  /**
   * No directory at all: not permitted, not loaded, or not loadable. Deliberately VALUES-FREE and
   * deliberately NOT `nothing_synced` — we do not know that nothing was synced, and saying so would
   * send the operator to an administrator who has nothing to fix.
   */
  directory_unavailable: Object.freeze({
    zh: '这个项目号下当前没有待办;项目清单不可用,无法判断是否已同步。',
    en: 'Nothing is pending for this project number; the project list is unavailable, so we cannot tell you whether it was ever synced.',
  }),
  /** The project table is not provisioned, or holds nothing: nothing has ever been synced here. */
  nothing_synced: Object.freeze({
    zh: '这台系统里还没有任何项目。',
    en: 'No project has been brought into this system yet.',
    zhNext: '不是您的操作有问题 —— 需要管理员先把项目同步进来,同步完这里就会列出来。',
    enNext: 'Nothing you did is wrong — an administrator has to sync the projects in first; they will be listed here once that is done.',
  }),
  /** The directory has projects, but none matches the number the operator typed. */
  project_not_found: Object.freeze({
    zh: '这个项目号在系统里查不到。',
    en: 'That project number is not in this system.',
    zhNext: '可能是号码打错了,也可能这个项目还没同步进来。可以直接从下面的列表里挑,支持按号码或名称搜。',
    enNext: 'It may be a typo, or that project may not have been synced in yet. Pick from the list below instead — you can search it by number or by name.',
  }),
  /** The ledger table is not provisioned: pending counts are all zero because nothing can be recorded. */
  ledger_missing: Object.freeze({
    zh: '记录确认结果的表还没建好,所以现在看不到待办。',
    en: 'The table that records your decisions has not been created, so no pending work can show yet.',
    zhNext: '项目本身能看到,但要开始处理,得先请管理员建这张表。',
    enNext: 'You can still see the projects; an administrator has to create that table before you can start working through them.',
  }),
  /**
   * The good news case — and now it only shows when it is actually true. P0-9 (设计稿 §4.3): the
   * closure line names the ACTUAL next step (「再同步一次」, wired to the button below) rather than
   * leaving 「都清了」 as the whole sentence — a reader who just finished confirming everything is not
   * told that the job is actually done until the data has been written into the multitable.
   */
  nothing_pending: Object.freeze({
    zh: '没有要您拿主意的事。',
    en: 'Nothing here needs your decision.',
    zhNext: '可以回到上面再同步一次,把数据写进多维表;写不进去时,那里会写明原因。',
    enNext: 'You can go back up and sync once more to write the data into the multitable. If it cannot be written, the reason is shown there.',
  }),
})

export type StockPrepDirectoryEmptyState = keyof typeof STOCK_PREP_DIRECTORY_EMPTY_PLAIN

/** Fails soft to `null` like every other lookup here; the caller then renders nothing rather than a lie. */
export function stockPrepDirectoryEmptyPlain(state: string | null | undefined): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_DIRECTORY_EMPTY_PLAIN, state ?? null)
}

/**
 * THE DECISION, as a pure function so it can be tested without a component and cannot drift between
 * the copy above and the view below. Order matters and is the point:
 *
 *   0. directory_unavailable — checked FIRST, because every diagnosis below reads a directory. With
 *                         no directory in hand the honest answer is "the queue is empty and we cannot
 *                         say why", and guessing any of the other four would be a claim we cannot back.
 *   1. nothing_synced   — the deployment really is empty; every other diagnosis is then noise, and
 *                         the operator is not the person who can fix it either way.
 *   2. project_not_found— only meaningful once we know the directory has SOMETHING to not-find in.
 *   3. ledger_missing   — the project is real, but no pending work could exist to show.
 *   4. nothing_pending  — everything is provisioned and this project really is clear.
 *
 * Returns null when there IS pending work, i.e. when no empty state should render at all.
 */
export function stockPrepDirectoryEmptyState(input: {
  /**
   * Whether a directory response is in hand at all. Optional and defaulting to TRUE so the four
   * directory-derived states keep their exact previous behaviour for every existing caller; a caller
   * that can be without a directory passes it explicitly.
   */
  directoryAvailable?: boolean
  directoryReady: boolean
  ledgerReady: boolean
  projectCount: number
  /** The number currently typed/selected, or '' when the operator has not chosen one. */
  projectNo: string
  /** Whether that number matches a project in the caller's own directory. */
  projectKnown: boolean
  /** Rows the confirmation queue returned for it. */
  pendingRowCount: number
}): StockPrepDirectoryEmptyState | null {
  // Work waiting is never an empty state, whatever we do or do not know about the directory.
  if (input.pendingRowCount > 0) return null
  if (input.directoryAvailable === false) return 'directory_unavailable'
  if (!input.directoryReady || input.projectCount === 0) return 'nothing_synced'
  if (input.projectNo !== '' && !input.projectKnown) return 'project_not_found'
  if (!input.ledgerReady) return 'ledger_missing'
  if (input.pendingRowCount === 0) return 'nothing_pending'
  return null
}

// ---------------------------------------------------------------------------
// Operator vocabularies — the enums the queues used to render raw
// ---------------------------------------------------------------------------

/** Confirmation-queue decision status. */
export const STOCK_PREP_DECISION_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  pending: Object.freeze({ zh: '等您确认', en: 'Waiting for you' }),
  confirmed: Object.freeze({ zh: '已确认', en: 'Confirmed' }),
  superseded: Object.freeze({ zh: '已作废(数据变了)', en: 'Superseded (the data changed)' }),
})

/** Confirmation-queue resolution actions — the frozen three-word server vocabulary. */
export const STOCK_PREP_DECISION_ACTION_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  keep_multiple_rows: Object.freeze({
    zh: '几条都留着',
    en: 'Keep them all',
    zhNext: '这几行都是对的,一起保留。',
    enNext: 'All of these rows are correct — keep every one.',
  }),
  accept_current: Object.freeze({
    zh: '按现在这条算',
    en: 'Go with the current one',
    zhNext: '这次的新数据不采用,要去源系统里改。',
    enNext: 'The new data is not used; fix it in the source system.',
  }),
  manual_hold: Object.freeze({
    zh: '先挂起,回头再说',
    en: 'Park it for now',
    zhNext: '现在定不了,先放着。',
    enNext: 'Not decidable right now, so it is left as it is.',
  }),
})

/** Exception-queue resolution actions (a different, four-word vocabulary from the one above). */
export const STOCK_PREP_EXCEPTION_ACTION_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  mapping_confirmed: Object.freeze({ zh: '物料对应关系已确认', en: 'Material match confirmed' }),
  unit_rule_confirmed: Object.freeze({ zh: '单位换算已确认', en: 'Unit conversion confirmed' }),
  accepted_change: Object.freeze({ zh: '认可这次变化', en: 'Change accepted' }),
  manual_hold: Object.freeze({ zh: '先挂起,回头再说', en: 'Parked for now' }),
})

/** Exception types. */
export const STOCK_PREP_EXCEPTION_TYPE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  missing_mapping: Object.freeze({ zh: '找不到对应的 ERP 物料', en: 'No matching ERP material' }),
  multi_candidate: Object.freeze({ zh: '对应到了多个物料,要选一个', en: 'Several materials match — pick one' }),
  version_conflict: Object.freeze({ zh: '版本对不上', en: 'Versions disagree' }),
  erp_item_missing: Object.freeze({ zh: 'ERP 里没有这个物料', en: 'That material does not exist in ERP' }),
  unit_missing: Object.freeze({ zh: '没有单位换算规则', en: 'No unit-conversion rule' }),
  unit_conflict: Object.freeze({ zh: '单位换算规则互相矛盾', en: 'Unit-conversion rules contradict each other' }),
  invalid_qty: Object.freeze({ zh: '无法确定发料量', en: 'Cannot determine the issue quantity' }),
  missing_child_bom: Object.freeze({ zh: '下层 BOM 没拉到', en: 'A child BOM did not come through' }),
})

export const STOCK_PREP_QTY_GUIDANCE: StockPrepPlainText = Object.freeze({
  zh: '请核对数量和单位换算规则。下级物料如果没有总用量，请在来源补上，或改用能展开 BOM 的拉取方式。',
  en: 'Check the quantity and the unit conversion rule. If a child item has no total quantity, add it at the source or use an import that expands the BOM.',
})

export const STOCK_PREP_EXCEPTION_SEVERITY_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  info: Object.freeze({ zh: '提示', en: 'For information' }),
  warning: Object.freeze({ zh: '注意', en: 'Worth a look' }),
  blocking: Object.freeze({ zh: '拦路项(不处理就出不了料)', en: 'Blocking (nothing ships until it is handled)' }),
})

export const STOCK_PREP_EXCEPTION_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  open: Object.freeze({ zh: '待处理', en: 'Open' }),
  resolved: Object.freeze({ zh: '已处理', en: 'Handled' }),
  ignored: Object.freeze({ zh: '已忽略', en: 'Ignored' }),
  deferred: Object.freeze({ zh: '暂缓', en: 'Deferred' }),
})

/** Material-mapping match status. */
export const STOCK_PREP_MATCH_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  matched: Object.freeze({ zh: '已对上', en: 'Matched' }),
  pending_confirm: Object.freeze({ zh: '等人确认', en: 'Waiting for confirmation' }),
  multi_candidate: Object.freeze({ zh: '有多个候选', en: 'Several candidates' }),
  not_found: Object.freeze({ zh: '没找到', en: 'Not found' }),
  version_conflict: Object.freeze({ zh: '版本对不上', en: 'Versions disagree' }),
})

export const STOCK_PREP_VERSION_POLICY_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  drawing_and_version: Object.freeze({ zh: '图号 + 版本都要一致', en: 'Drawing and version must both match' }),
  drawing_only: Object.freeze({ zh: '只看图号,不看版本', en: 'Match on drawing only, ignore version' }),
  manual: Object.freeze({ zh: '人工指定', en: 'Set by hand' }),
})

export const STOCK_PREP_MATCH_METHOD_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  historical_confirmed: Object.freeze({ zh: '沿用以前确认过的', en: 'Reused an earlier confirmation' }),
  exact_code_candidate: Object.freeze({ zh: '编码完全相同', en: 'Codes are identical' }),
  normalized_code_candidate: Object.freeze({ zh: '编码格式化后相同', en: 'Codes match once tidied up' }),
  name_spec_candidate: Object.freeze({ zh: '名称与规格相近', en: 'Name and spec look alike' }),
  none: Object.freeze({ zh: '没匹配上', en: 'No match' }),
  manual_confirm: Object.freeze({ zh: '人工确认的', en: 'Confirmed by a person' }),
})

/** Prep-line statuses. */
export const STOCK_PREP_LINE_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  draft: Object.freeze({ zh: '可以用', en: 'Usable' }),
  held: Object.freeze({ zh: '卡住了', en: 'Held up' }),
  unknown: Object.freeze({ zh: '状态未知', en: 'Unknown' }),
})

export const STOCK_PREP_LINE_MAPPING_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  ...STOCK_PREP_MATCH_STATUS_PLAIN,
  unknown: Object.freeze({ zh: '状态未知', en: 'Unknown' }),
})

export const STOCK_PREP_LINE_UNIT_STATUS_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  converted: Object.freeze({ zh: '已换算', en: 'Converted' }),
  missing_rule: Object.freeze({ zh: '缺换算规则', en: 'No conversion rule' }),
  conflict: Object.freeze({ zh: '换算规则矛盾', en: 'Conversion rules contradict' }),
  unknown: Object.freeze({ zh: '状态未知', en: 'Unknown' }),
})

/** Unit-conversion engine outcomes and held reasons. */
export const STOCK_PREP_UNIT_OUTCOME_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  reused: Object.freeze({ zh: '沿用已有规则', en: 'Existing rule applies' }),
  candidate: Object.freeze({ zh: '有建议,等您确认', en: 'Suggested — waiting for you' }),
  held: Object.freeze({ zh: '定不了,缺东西', en: 'Cannot decide — something is missing' }),
  unknown: Object.freeze({ zh: '状态未知', en: 'Unknown' }),
})

export const STOCK_PREP_UNIT_REASON_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  missing_mapping: Object.freeze({ zh: '这行还没对上 ERP 物料', en: 'This row has no ERP material yet' }),
  missing_material: Object.freeze({ zh: '找不到物料信息', en: 'The material record is missing' }),
  missing_design_unit: Object.freeze({ zh: '设计单位是空的', en: 'The design unit is empty' }),
  missing_issue_unit: Object.freeze({ zh: '领用单位是空的', en: 'The issue unit is empty' }),
  rule_missing: Object.freeze({ zh: '没有可用的换算规则', en: 'No usable conversion rule' }),
  rule_conflict: Object.freeze({ zh: '有多条规则互相矛盾', en: 'Several rules contradict each other' }),
})

export const STOCK_PREP_UNIT_SCOPE_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  material: Object.freeze({ zh: '只对某个物料', en: 'One material only' }),
  category: Object.freeze({ zh: '对一类物料', en: 'A whole category' }),
  generic: Object.freeze({ zh: '对所有物料', en: 'Everything' }),
})

export const STOCK_PREP_ROUNDING_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  none: Object.freeze({ zh: '不取整', en: 'No rounding' }),
  ceil: Object.freeze({ zh: '往上进位', en: 'Round up' }),
  floor: Object.freeze({ zh: '往下舍去', en: 'Round down' }),
  nearest: Object.freeze({ zh: '四舍五入', en: 'Round to nearest' }),
  pack_size: Object.freeze({ zh: '按整包凑', en: 'Round to a whole pack' }),
})

/** Snapshot-diff change kinds, already plain in Chinese but worth the same treatment in English. */
export const STOCK_PREP_DIFF_KIND_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  added: Object.freeze({ zh: '新增的行', en: 'Rows added' }),
  removed: Object.freeze({ zh: '删掉的行', en: 'Rows removed' }),
  quantityChanged: Object.freeze({ zh: '数量改了', en: 'Quantity changed' }),
  unitChanged: Object.freeze({ zh: '单位改了', en: 'Unit changed' }),
  versionChanged: Object.freeze({ zh: '版本改了', en: 'Version changed' }),
  pathChanged: Object.freeze({ zh: '在 BOM 里挪了位置', en: 'Moved within the BOM' }),
  missingChildBom: Object.freeze({ zh: '下层 BOM 没拉到', en: 'A child BOM did not come through' }),
  fingerprintChanged: Object.freeze({ zh: '其他内容有改动', en: 'Something else changed' }),
  // Q3c: fingerprint-decomposition kinds, named separately from the catch-all above (docs/development/
  // platform-overall-design/stock-prep-change-adjudication-20260901.md).
  componentCodeChanged: Object.freeze({ zh: '原位换了零件号', en: 'Component code swapped in place' }),
  materialChanged: Object.freeze({ zh: '原位换了材质', en: 'Material substituted in place' }),
  specChanged: Object.freeze({ zh: '规格变化', en: 'Specification changed' }),
})

/** Snapshot-diff row review status / diff type. */
export const STOCK_PREP_DIFF_REVIEW_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  pending: Object.freeze({ zh: '待看', en: 'To review' }),
  reviewed: Object.freeze({ zh: '已看过', en: 'Reviewed' }),
  held: Object.freeze({ zh: '挂起', en: 'Parked' }),
})

/**
 * ONE lookup for every vocabulary above. Callers pass the map and the raw token; a token the map
 * does not know comes back as `null` and the caller renders the raw token exactly as it does today.
 */
export function stockPrepEnumPlain(
  map: Record<string, StockPrepPlainText>,
  token: string | null | undefined,
): StockPrepPlainText | null {
  return lookup(map, token)
}

// ---------------------------------------------------------------------------
// 项目接入 — the sync entry's four steps
// ---------------------------------------------------------------------------

/**
 * The owner's spec for this surface was one sentence — 「PLM系统接通后,在页面哪里可点击项目号,然后
 * 该项目号里的bom就自动导入到我们的多维表中」 — so the panel's own words have to be that plain. Each
 * entry below leads with WHAT HAPPENED and, where there is one, WHAT TO DO NEXT. The reason CODE
 * still renders, subordinate, inside the panel's 技术详情 disclosure, because it is what a person
 * quotes when they ask us for help.
 *
 * The register is the install page's, and the SKIP rule is the one that matters most here: a skipped
 * step is work still waiting for a person, NOT a broken import, and it is rendered with the same
 * weight as a successful line.
 */
export const STOCK_PREP_SYNC_REASON_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  SPLIT_BATCH_REVIEW_REQUIRED: STOCK_PREP_ERROR_PLAIN.STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED,
  READ_PAGE_INCOMPLETE: STOCK_PREP_ERROR_PLAIN.STOCK_PREP_READ_PAGE_INCOMPLETE,
  // 1. 试算
  PLAN_READY: Object.freeze({
    zh: '算好了,没有需要人拿主意的地方',
    en: 'Planned — nothing needs a person to decide',
  }),
  PLAN_HELD_FOR_CONFIRMATION: Object.freeze({
    zh: '算好了,但其中有几行系统拿不准',
    en: 'Planned, but the system is unsure about some rows',
    zhNext: '有这样的行在,整个项目这次都先不写。怎么处理,看第②、③步的说明。',
    enNext: 'While there are such rows, nothing in the project is written this time. Steps 2 and 3 say what to do.',
  }),
  PLAN_IDENTITY_CHANGES: Object.freeze({
    zh: '算好了,其中有几行在 PLM 里改了内容',
    en: 'Planned; some rows changed in PLM',
    zhNext: '写入前会先请您确认这几行,不用去「数据冲突确认」。',
    enNext: 'You are asked about these rows before anything is written; there is nothing to do in “Data Conflicts”.',
  }),
  PLAN_PROJECT_NOT_FOUND: Object.freeze({
    zh: 'PLM 里没有找到这个项目号',
    en: 'PLM has no project with that number',
    zhNext: '请核对项目号有没有打错;也可能这个项目还没到 PLM 里。这次没有写入数据。',
    enNext: 'Check the number for a typo — or the project may not be in PLM yet. No data was written this time.',
  }),
  /**
   * 一线自己拉数据 — THE PROMISE IN THE SECOND LINE, AND WHY IT IS NOW TRUE.
   *
   * 「不用重新点同步,也不用联系我们」 is a claim about who can finish the run, and for a while it was
   * false for the very tier this page is for: the split moved dry-run and apply only, so the moment
   * the panel switched itself to the bounded background channel, all eight of those routes 403'd a
   * stock-prep operator — directly under this sentence.
   *
   * The eight routes are now in STOCK_PREP_OPERATOR_PULL_STEPS (workbenchAccess.ts), so every tier
   * that can press 同步 at all — a platform admin, or the stock-prep operator conjunction; those are
   * the only two `canRunStockPrepProjectSync` admits — can also drive the channel to the end. The
   * promise is kept for every caller who can read it.
   */
  PLAN_LARGE_BOM_BOUNDED: Object.freeze({
    zh: '这个项目的 BOM 太大,没法当场展开',
    en: 'This project’s BOM is too large to expand on the spot',
    zhNext: '系统已经转去后台通道处理,下面能看到进度 —— 不用重新点同步,也不用联系我们。',
    enNext: 'The system has switched to the background channel — progress shows below. No need to sync again, and no need to contact us.',
  }),
  /**
   * R67 ④ — the background dry-run lane. BUSY: another person's trial of this same project is still
   * reading PLM, and the server runs one per project — starting a second would only double the load.
   * INTERRUPTED: the server restarted under a running trial; nothing was planned or written.
   */
  PLAN_DRY_RUN_BUSY: Object.freeze({
    zh: '这个项目正在由另一位同事在后台试算',
    en: 'Someone else is already running a trial of this project in the background',
    zhNext: '等一两分钟再点一次;同一个项目同时只跑一次试算,免得重复读取 PLM。这次没有写入数据。',
    enNext: 'Press again in a minute or two — one trial per project runs at a time so PLM is not read twice. No data was written this time.',
  }),
  PLAN_DRY_RUN_INTERRUPTED: Object.freeze({
    zh: '后台试算被中断了(服务重启)',
    en: 'The background trial was interrupted (the service restarted)',
    zhNext: '再点一次即可;这次没有写入数据。',
    enNext: 'Press again; no data was written this time.',
  }),
  /**
   * Batch-refresh phase 0 step 1 — the project write lock. A trial is refused while another run is
   * WRITING this project (a new plan would supersede the one being written); the store refusal is a
   * server matter, so it names who can fix it instead of promising that a retry will.
   */
  PLAN_PROJECT_WRITE_LOCKED: Object.freeze({
    zh: '另一次同步正在写入这张备料表',
    en: 'Another run is writing this stock-prep sheet right now',
    zhNext: '等它写完再试算一次;这次没有写入数据。',
    enNext: 'Try again once it finishes; no data was written this time.',
  }),
  PLAN_WRITE_LOCK_UNAVAILABLE: Object.freeze({
    zh: '写入锁服务暂时不可用',
    en: 'The write-lock service is unavailable',
    zhNext: '请联系平台管理员检查服务;这次没有写入数据。',
    enNext: 'Ask the platform admin to check the service; no data was written this time.',
  }),
  /** Review round 1: lost a race for the write lock while NO run holds it — busy, not "someone is writing". */
  PLAN_WRITE_LOCK_BUSY: Object.freeze({
    zh: '系统正忙,这次没有试算成',
    en: 'The system is busy, so this trial did not run',
    zhNext: '请稍后重试;这次没有写入数据。',
    enNext: 'Please try again shortly; no data was written this time.',
  }),
  /**
   * 备料分批拉取第一期 step 3 PR B (plan §5.1 「超过小车道上限时明确拒绝,不自动转大车道、不截断数据」). A
   * FAILURE, not the `large_bom_bounded` SKIP: the background channel is refused for pilot projects, so this
   * sentence must not promise it, and the next step is a person's decision, not a retry.
   */
  PLAN_PILOT_OVER_SMALL_LANE_LIMIT: Object.freeze({
    zh: '这个试点项目的 BOM 超过了小车道上限,这次拉取被拒绝了',
    en: 'This pilot project’s BOM exceeds the small-lane cap, so this pull was refused',
    zhNext: '试点项目不走后台大 BOM 通道,也不会截断数据;这次没有写入数据。请联系负责人决定怎么处理。',
    enNext: 'Pilot projects never take the background large-BOM channel and nothing is truncated; no data was written this time. Ask the owner how to proceed.',
  }),
  /** The server could not READ whether this project is a pilot — fail closed; a platform-admin matter. */
  PLAN_PILOT_STATE_UNREADABLE: Object.freeze({
    zh: '没能读到这个项目是不是试点项目,这次拉取没有继续',
    en: 'Could not read whether this project is a pilot, so this pull did not continue',
    zhNext: '请联系平台管理员检查服务;这次没有写入数据。',
    enNext: 'Ask the platform admin to check the service; no data was written this time.',
  }),
  PLAN_NOT_APPLYABLE: Object.freeze({
    zh: '这次试算没能得出可以写入的计划',
    en: 'This plan cannot be written',
    zhNext: '源数据里有拦路的问题。这次没有写入数据,可以稍后再试一次。',
    enNext: 'Something in the source data is blocking it. No data was written this time; you can try again later.',
  }),
  /**
   * 备料分批拉取第一期 step 4 PR-7 (design §13, §23.8 F-19). A governed project's preview: the plan was produced
   * and the pull is SUSPENDED — holds only a 拉取人员 decides. Not a fault, and never the source-data sentence above.
   */
  PLAN_SUSPENDED: Object.freeze({
    zh: '试算完成,这次拉取已整体挂起:有等拉取人员确认的项',
    en: 'The preview is done and this pull is suspended as a whole: some items await the puller’s confirmation',
    zhNext: '拉取人员在「物料变更确认」里逐项处理(确认沿用、暂不处理或结束沿用关系),处理完再重新试算;什么都没有写。',
    enNext: 'The puller decides them on “Material Changes” (confirm, keep for now, or end the relationship), then previews again; nothing was written.',
  }),
  /**
   * 备料分批拉取第一期 step 5 PR-9 (R-77 ⑦): a written content change awaits its review by a puller — the preview was
   * produced with no token. Not a fault, never the source-data sentence; 复核 and 核对 are both still needed.
   */
  PLAN_REVIEW_PENDING: Object.freeze({
    zh: '试算完成。本项目有内容变更待复核，本次不写入',
    en: 'Preview complete. A content change awaits review. Nothing will be written this time',
    zhNext: '拉取人员在「物料变更确认」里看过当前差异后完成变更复核,再重新试算;什么都没有写。这不是出错。',
    enNext: 'The puller reads the current difference on “Material Changes” and completes the change review, then previews again; nothing was written. This is not an error.',
  }),
  PLAN_RECOVERY_PENDING: Object.freeze({
    zh: '上次写入没有正常结束,这个项目在等恢复',
    en: 'The last write did not finish cleanly; this project awaits recovery',
    zhNext: '这不是数据源的问题,也不是重试能解决的。请到「物料变更确认」核对上次写入并结束这次执行;核对不了时由平台管理员按手册处理。什么都没有写。',
    enNext: 'This is not a data-source problem and retrying will not fix it. Check the last write on “Material Changes” and close the execution; when the check cannot prove it, the platform admin handles it per the runbook. Nothing was written.',
  }),
  PLAN_PROTECTED_SPEC_CHANGE: Object.freeze({
    zh: '有物料已标记完成，本次试算已停止，原行未改动。',
    en: 'A material was marked complete. The preview stopped and the original rows were left unchanged.',
    zhNext: '请与备料负责人核对已确认的变更计划，以及采购或仓库的完成标记。',
    enNext: 'Check the confirmed change plan and the purchasing or warehouse completion marks with the stock-preparation owner.',
  }),
  PLAN_PROTECTED_SPEC_UNVERIFIED: Object.freeze({
    zh: '暂时无法核实规格变更要修改的备料记录，本次试算已停止。',
    en: 'The target rows for the specification change could not be verified, so the preview stopped.',
    zhNext: '请与备料负责人核对已确认的变更计划和原物料记录。',
    enNext: 'Check the confirmed change plan and the original material records with the stock-preparation owner.',
  }),
  PLAN_STATE_MOVED: Object.freeze({
    zh: '试算期间项目状态变了(一次写入刚好结束,或有人刚确认/结束了沿用关系),这次试算作废',
    en: 'The project’s state moved during the preview (a write finished, or a relationship was just decided), so this preview is void',
    zhNext: '请重新试算;什么都没有写。下面的技术详情里有原因代码。',
    enNext: 'Preview again; nothing was written. The reason code is in the technical details below.',
  }),
  PLAN_REFRESH_STORE_UNAVAILABLE: Object.freeze({
    zh: '分批拉取的状态存储读写失败,这次试算没有继续',
    en: 'The batch-refresh state store could not be read or written, so this preview did not continue',
    zhNext: '稍后再试一次;一直这样请联系平台管理员(数据库可能缺迁移 102/103)。什么都没有写。',
    enNext: 'Try again shortly; if it persists, ask the platform admin (the database may lack migrations 102/103). Nothing was written.',
  }),
  PLAN_REFRESH_SCOPE_CHANGED: Object.freeze({
    zh: '这个项目的分批拉取记录不在这张备料表上(目标表改指过,或租户/数据源对不上),这次什么都没有读',
    en: 'This project’s batch-refresh records are not on this sheet (the target was re-pointed, or the tenant / source does not match), so nothing was read',
    zhNext: '请联系负责人核对项目表登记;什么都没有写。',
    enNext: 'Ask the owner to check the project-sheet registration; nothing was written.',
  }),
  /**
   * 客户反馈 2026-09-24 #2 (裁定见 PR #6074;后端诊断见 #6067) — THE FOUR ROWS BELOW, split out of what
   * used to be a single always-the-same sentence. `classifyPlanReadFailureReason` in projectSync.ts
   * is what decides WHICH of these five keys (this one plus the four below it) a failed dry run gets;
   * this row itself stays the TRANSIENT bucket (`SOURCE_UNAVAILABLE`, a network failure, any 5xx) —
   * the one case where 「稍后再试一次」 is actually true.
   */
  PLAN_READ_FAILED: Object.freeze({
    zh: '没能连上取数,试算没有跑起来',
    en: 'Could not reach the source, so nothing was planned',
    zhNext: '稍后再试一次。这次没有写入数据。',
    enNext: 'Try again shortly. No data was written this time.',
  }),
  PLAN_READ_FAILED_CONNECTION: Object.freeze({
    zh: '数据来源的连接配置失效(被删除、无权使用或未绑定属主)',
    en: 'The data source’s connection is unusable (deleted, not authorized to use it, or has no owner bound)',
    zhNext: '重试没用,请联系管理员在「数据来源与体检」处理。',
    enNext: 'Retrying will not help — ask an administrator to fix it under "Data sources & health check".',
  }),
  PLAN_READ_FAILED_FOREIGN_PROJECT: Object.freeze({
    zh: '这张备料表里已有其他项目的有效数据,按规定一张表只放一个项目',
    en: 'This stock-preparation sheet already holds another project’s active data — by rule, one sheet holds exactly one project',
    zhNext: '请联系管理员清理旧项目的数据,或为新项目准备新的备料表。',
    enNext: 'Ask an administrator to clear the old project’s data, or prepare a new stock-preparation sheet for the new project.',
  }),
  PLAN_READ_UNAUTHENTICATED: Object.freeze({
    zh: '登录已过期，请重新登录后再拉取',
    en: 'Your session has expired. Sign in again, then retry.',
  }),
  PLAN_READ_NOT_PERMITTED: Object.freeze({
    zh: '当前账号没有从 PLM 拉取这个项目数据的权限',
    en: 'This account is not allowed to pull this project’s data from PLM',
    // R-33 (2026-10-08): the missing code is the 拉取人员's `stock-prep:pull` (on top of operate and
    // read), not 「备料操作」 — a floor operator already holds that and must not be sent to get it twice.
    zhNext: '拉取由拉取人员负责:请联系拉取人员代为拉取,或请管理员把「从PLM拉取数据(拉取人员)」权限加到您的角色;重试本身不会自动获得权限。',
    enNext: 'Pulling is done by a pull operator (拉取人员): ask one to pull for you, or ask an administrator to add the stock-prep pull permission to your role — retrying alone will not grant it.',
  }),
  PLAN_READ_FAILED_UNKNOWN: Object.freeze({
    zh: '没能连上取数,原因暂时无法判断',
    en: 'Could not reach the source, and the cause could not be identified',
    zhNext: '请把下面的技术详情截图发给管理员;这次没有写入数据。',
    enNext: 'Please screenshot the technical details below and send them to an administrator; no data was written this time.',
  }),
  PLAN_MALFORMED_RESPONSE: Object.freeze({
    zh: '服务器回了一个看不懂的答复',
    en: 'The server answered with something we cannot read',
    zhNext: '通常是中间有一层网关拦了。请联系管理员;这次没有写入数据。',
    enNext: 'Usually a gateway in between. Ask an administrator; no data was written this time.',
  }),
  // 一个项目一张备料表 (S2, R-36) — `STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS` in projectSync.ts
  // routes the project-sheet codes here BY CODE. None of these is cleared by retrying.
  PLAN_PROJECT_SHEET_ABSENT: Object.freeze({
    zh: '这个项目还没有自己的备料表,所以没有试算',
    en: 'This project does not have its own stock-preparation sheet yet, so nothing was planned',
    zhNext: '首次拉取会先查询 PLM，找到可拉取的物料后自动建表。写入明细前会请您确认。',
    enNext: 'The first pull checks PLM and creates the sheet only when materials are found. You can review the rows before writing.',
  }),
  PLAN_PROJECT_SHEET_ARCHIVED: Object.freeze({
    zh: '这个项目的备料表已经归档,不能再拉取',
    en: 'This project’s stock-preparation sheet is archived, so it cannot be pulled into',
    zhNext: '表里仍可以照常填写;要再拉取,请联系拉取人员恢复这张表。这次没有写入数据。',
    enNext: 'The sheet can still be filled in as usual; to pull into it again, ask a pull operator to restore it. No data was written this time.',
  }),
  PLAN_TARGET_NOT_OURS: Object.freeze({
    zh: '系统核对不了这张备料表属于您的工厂,为保护数据没有试算',
    en: 'The system could not confirm this stock-preparation sheet belongs to your factory, so nothing was planned, to protect the data',
    zhNext: '再点也一样 —— 请把技术详情里的代码给平台管理员核对。这次没有写入数据。',
    enNext: 'Pressing again will not change it — give a platform administrator the code in the technical details. No data was written this time.',
  }),
  // Chosen ONLY for a run on a project sheet (projectSync.ts STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS).
  // The remedy is the project sheet's own repair — re-installing the customer pack through the
  // project-sheet route — never 「数据来源与体检」, which addresses the deployment's env sheet.
  PLAN_TARGET_SCHEMA_INCOMPLETE: Object.freeze({
    zh: '这个项目的备料表缺了客户的扩展列,试算没有跑',
    en: 'This project’s stock-preparation sheet is missing the customer’s extension columns, so nothing was planned',
    zhNext: '有拉取权限的人在下面按「修复项目表（重装客户包）」即可补上,再拉取一次;没有拉取权限请联系拉取人员修复。这次没有写入数据。',
    enNext: 'Someone with pull permission can press 修复项目表（重装客户包） below to put them back, then pull again; without that permission, contact a pull operator to repair it. No data was written this time.',
  }),

  // 2. 确认
  NOTHING_TO_CONFIRM: Object.freeze({
    zh: '这次没有需要确认的事',
    en: 'Nothing needed confirming this time',
  }),
  CONFIRMATIONS_QUEUED: Object.freeze({
    zh: '等人定的行已经放进「数据冲突确认」',
    en: 'The rows waiting for a decision are now in “Data Conflicts”',
    zhNext: '到「数据冲突确认」逐条拿主意,处理完再回来同步一次。',
    enNext: 'Work through them in “Data Conflicts”, then sync again.',
  }),
  CONFIRMATIONS_NONE_WAITING: Object.freeze({
    zh: '「数据冲突确认」里现在没有等人定的行',
    en: 'No row is waiting for a decision in “Data Conflicts”',
    zhNext: '为什么还没写入,看下一步的说明。',
    enNext: 'The next step says why nothing was written yet.',
  }),
  CONFIRMATIONS_ASKED_AT_WRITE: Object.freeze({
    zh: '在 PLM 里改了内容的行,写入前直接在这里问您',
    en: 'You are asked here, before the write, about the rows that changed in PLM',
  }),
  RECONCILE_UNAVAILABLE: Object.freeze({
    zh: '这次没能刷新「数据冲突确认」',
    en: '“Data Conflicts” was not refreshed this time',
    zhNext: '那一页原有的待办还在。可以直接去「数据冲突确认」看,或稍后再同步一次。',
    enNext: 'Anything already on that page is still there. Open it, or sync again later.',
  }),
  /**
   * 一线自己拉数据 — AND THE SENTENCE THAT WAS FALSE.
   *
   * This step is what puts HELD rows into the confirmation queue. The first cut of this copy said
   * 「跳过它不影响这次导入」, which is true only when the plan held nothing: on a plan with rows the
   * system is unsure about, skipping this step means those rows are never queued, the write step
   * then skips for want of a token, and the operator is sent to a queue that will never contain
   * their work. Three sentences, each locally plausible, forming a closed loop.
   *
   * Reconcile has since joined the operator split, so this reason is now reachable only where the
   * step genuinely cannot run for this caller. The copy therefore says what it costs — not that it
   * costs nothing.
   */
  RECONCILE_NOT_PERMITTED: Object.freeze({
    zh: '重新扫描待确认的事这一步没能跑',
    en: 'The step that queues rows for confirmation did not run',
    zhNext: '如果这次试算里有拿不准的行,它们就还没进「数据冲突确认」,这次也不会写入。请找平台管理员跑一次这一步;如果试算没有拿不准的行,这一步跳过不影响写入。',
    enNext: 'If this plan held any uncertain rows, they have NOT reached “Data Conflicts” and will not be written this time. Ask a platform administrator to run this step. If the plan held nothing uncertain, skipping it does not affect the write.',
  }),
  // PR-7 (R-62 ⑦): a suspended pull defers the ledger — the holds come first.
  RECONCILE_DEFERRED_SUSPENDED: Object.freeze({
    zh: '这次拉取已挂起,「数据冲突确认」这一步先不跑',
    en: 'This pull is suspended, so the “Data Conflicts” step waits',
    zhNext: '拉取人员处理完「物料变更确认」并重新试算后,拿不准的行才会进「数据冲突确认」(沿用确认后会重新对账,现在问您会白问)。',
    enNext: 'Uncertain rows reach “Data Conflicts” after the puller finishes “Material Changes” and previews again (a confirmed relationship re-reconciles these rows, so asking now would be asked again).',
  }),

  // PR-9 (R-77 ⑦): a review-pending pull defers the ledger too — nothing is written until the review is done.
  RECONCILE_DEFERRED_REVIEW_PENDING: Object.freeze({
    zh: '有变更待复核，暂不执行「数据冲突确认」这一步',
    en: 'A change awaits review. The “Data Conflicts” step is paused',
    zhNext: '拉取人员完成变更复核并重新试算后,拿不准的行才会进「数据冲突确认」。',
    enNext: 'Uncertain rows reach “Data Conflicts” after the puller completes the change review and previews again.',
  }),

  // 3. 写入
  IMPORTED: Object.freeze({
    zh: 'BOM 已经写进多维表',
    en: 'The BOM is in the multitable',
    zhNext: '可以到多维表里看数据了。',
    enNext: 'You can open the multitable and look at the data.',
  }),
  WRITE_SUCCEEDED_COUNTS_UNAVAILABLE: Object.freeze({
    zh: '写入请求成功，服务端未完整返回行数。',
    en: 'The write request succeeded. The server did not return complete row counts.',
  }),
  ALREADY_UP_TO_DATE: Object.freeze({
    zh: '表里已经是最新的,这次一行都不用改',
    en: 'The table was already current — not one row needed changing',
    zhNext: '同一份数据再同步一次不会重复写,这是正常的。',
    enNext: 'Syncing the same data again writes nothing twice; that is the expected result.',
  }),
  /**
   * THE SECOND LINE IS CONDITIONAL, and the condition is the step before it.
   *
   * 「到数据冲突确认定下来」 helps only if those rows actually REACHED the queue, which is what
   * reconcile does. When reconcile is refused they did not, and telling the operator to go and
   * clear a queue that is empty of their work is the middle sentence of a closed loop. So this now
   * names the precondition instead of assuming it; the run report shows the reconcile step
   * immediately above, so a reader can see for themselves which case they are in.
   */
  WRITE_HELD_FOR_CONFIRMATION: Object.freeze({
    zh: '先不写入 —— 等您把拿不准的那几行定下来',
    en: 'Not written yet — waiting for you to decide the uncertain rows',
    zhNext: STOCK_PREP_KEPT_ROWS_COPY.held.zh,
    enNext: STOCK_PREP_KEPT_ROWS_COPY.held.en,
  }),
  // The two ways a plan stays held with nothing left to answer on 「数据冲突确认」 (projectSync.ts).
  WRITE_HELD_ALREADY_DECIDED: Object.freeze({
    zh: '没有写入 ——「数据冲突确认」里的行都已经定过了,但按定好的办法还不能写',
    en: 'Not written — the rows in “Data Conflicts” are all decided, but what was decided does not let them be written yet',
    zhNext: '只要有一条选了「按现在这条算」或「先挂起」,整个项目就都先不写;选过的不能改,要等源系统的数据改了再同步。如果全部选的是「几条都留着」,请联系管理员。',
    enNext: 'If any row was set to “Go with the current one” or “Park it for now”, nothing in the project is written. A saved choice cannot be changed; sync again after the source data changes. If every row was set to “Keep them all”, contact an administrator.',
  }),
  WRITE_HELD_NO_PAGE: Object.freeze({
    zh: '没有写入 —— 有几行系统拿不准,现在还没有页面能处理它们',
    en: 'Not written — the system is unsure about some rows, and no page can settle them yet',
    zhNext: '有这样的行在,整个项目都先不写,数据没变就再同步也一样。请把这一页截图发给平台管理员。「数据冲突确认」里如果还有等您定的行,可以先定,但只定那些还是写不进去。',
    enNext: 'While there are such rows, nothing in the project is written, and syncing again on the same data changes nothing. Send a screenshot of this page to a platform administrator. If rows are still waiting in “Data Conflicts” you can decide them now, but that alone does not let the write through.',
  }),
  WRITE_NO_PLAN: Object.freeze({
    zh: '没有可以执行的计划,所以没有写入',
    en: 'There was no plan to carry out, so nothing was written',
    zhNext: '请重新试算一次。这次没有写入数据。',
    enNext: 'Run the plan again. No data was written this time.',
  }),
  WRITE_PARTIAL: Object.freeze({
    zh: '部分行已确认写入，其余待核对。',
    en: 'Some writes were confirmed. Check the remaining rows.',
    zhNext: '请先核对备料表，再决定是否重新同步。',
    enNext: 'Check the stock-preparation sheet before deciding whether to sync again.',
  }),
  WRITE_ROWS_UNCONFIRMED: STOCK_PREP_LARGE_BOM_ERROR_PLAIN.LARGE_BOM_APPLY_ALL_FAILED,
  WRITE_REDUCTION_REVIEW_REQUIRED: Object.freeze({
    zh: '未完成数量尚未核实，暂不能减量。本次拉取未写入，原数量保留。',
    en: 'The unfinished quantity is unverified, so the reduction is on hold. This pull wrote nothing and quantities are unchanged.',
    zhNext: '请在备料表中按型号核对完成情况，再复核可减量。',
    enNext: 'Check completion for each model in the stock-prep sheet, then review how much can be reduced.',
  }),
  WRITE_PROTECTED_SPEC_CHANGE: PROTECTED_SPEC_WRITE_STOP,
  WRITE_FAILED: Object.freeze({
    zh: '这一步没有写成,数据没有变化',
    en: 'That did not write; no data was changed',
    zhNext: STOCK_PREP_KEPT_ROWS_COPY.writeFailed.zh,
    enNext: STOCK_PREP_KEPT_ROWS_COPY.writeFailed.en,
  }),
  /** Batch-refresh phase 0 step 1 — the write refused or stopped by the project write lock. */
  // The run that is writing can be an earlier copy of this very write (the browser sends it again when the connection
  // drops), so neither this entry nor WRITE_LOCK_BUSY may say that nothing was written.
  WRITE_PROJECT_LOCKED: Object.freeze({
    zh: '这张备料表正在写入(可能就是刚才这一次),数据可能已经写进去',
    en: 'This stock-prep sheet is being written right now, possibly by this very pull; the rows may already be in it',
    zhNext: '请过几分钟刷新备料表核对,再同步一次;已经写进去的行不会重复写。',
    enNext: 'Refresh the sheet in a few minutes to check, then sync again; rows that landed will not be written twice.',
  }),
  WRITE_PLAN_SUPERSEDED: Object.freeze({
    zh: '已有更新的试算,这份计划不再有效,没有写入',
    en: 'A newer preview exists, so this plan was not written',
    zhNext: '请重新同步(重新试算)后再写入。',
    enNext: 'Sync again so the newest preview is the one written.',
  }),
  WRITE_INTERRUPTED: Object.freeze({
    zh: '写入中途被另一次同步接管,可能已写进一部分',
    en: 'Another run took over part-way; some rows may already have landed',
    zhNext: '请重新同步(重新试算);已写入的行不会重复写。',
    enNext: 'Sync again; rows that landed will not be written twice.',
  }),
  /** Review round 1: taken over before the first write — nothing landed, so it must not say rows may have. */
  WRITE_TAKEN_OVER: Object.freeze({
    zh: '这次写入还没开始就被另一次同步接管,没有写入任何行',
    en: 'Another run took over before this one wrote anything; no rows were written',
    zhNext: '请重新同步(重新试算)。',
    enNext: 'Sync again (preview again).',
  }),
  WRITE_LOCK_UNAVAILABLE: Object.freeze({
    zh: '写入锁服务不可用,这次没有写入',
    en: 'The write-lock service is unavailable, so nothing was written',
    zhNext: '请联系平台管理员检查服务后再同步。',
    enNext: 'Ask the platform admin to check the service, then sync again.',
  }),
  /** Review round 1: the lock store failed AFTER some rows landed — never "nothing was written". */
  WRITE_LOCK_FAILED_MIDWAY: Object.freeze({
    zh: '写入锁服务中途出错,写入已停止,可能已写进一部分',
    en: 'The write-lock service failed part-way; writing stopped and some rows may already have landed',
    zhNext: '请联系平台管理员检查服务,恢复后重新同步;已写入的行不会重复写。',
    enNext: 'Ask the platform admin to check the service, then sync again; rows that landed will not be written twice.',
  }),
  /** Review round 2 (F1): the stop did not report whether a host write was attempted — claim neither way. */
  WRITE_STOPPED_UNCONFIRMED: Object.freeze({
    zh: '写入被写入锁拦下或中途停止,无法确认是否已写进部分行',
    en: 'Writing was stopped by the write lock; it is not known whether any rows landed',
    zhNext: '请重新同步(重新试算);如果已写进一部分行,它们不会重复写。一直这样请联系平台管理员。',
    enNext: 'Sync again (preview again); any rows that already landed will not be written twice. If it keeps happening, ask the platform admin.',
  }),
  /** The write's answer never arrived (a dropped connection, or a gateway that gave up): the rows may be there. */
  WRITE_ANSWER_LOST: Object.freeze({
    zh: '没有等到写入结果,数据可能已经写进备料表',
    en: 'No answer to the write came back; the rows may already be in the sheet',
    zhNext: '请过几分钟刷新备料表核对,再同步一次;已经写进去的行不会重复写。',
    enNext: 'Refresh the sheet in a few minutes to check, then sync again; rows that landed will not be written twice.',
  }),
  /** Review round 2 (F6): the preview's token was unbound — its account cannot write (or it predates the lock). */
  WRITE_TOKEN_UNBOUND: Object.freeze({
    zh: '这次试算的账号没有写入权限,这份试算不能用来写入,没有写入',
    en: 'This trial was run by an account without write rights, so it cannot be written; nothing was written',
    zhNext: '请由有拉取权限的人重新试算后再写入。',
    enNext: 'Have someone with pull rights run the trial again, then write.',
  }),
  /** Review round 1: lost a race for the write lock while NO run holds it — busy, not "someone is writing". */
  WRITE_LOCK_BUSY: Object.freeze({
    zh: '系统正忙,还不知道数据是否已经写进备料表',
    en: 'The system is busy; it is not known whether the rows reached the sheet',
    zhNext: '请过几分钟刷新备料表核对,再同步一次;已经写进去的行不会重复写。',
    enNext: 'Refresh the sheet in a few minutes to check, then sync again; rows that landed will not be written twice.',
  }),
  // S2 (R-36, Q4): there is no 「撤销新建」 — the new sheet stays, empty, until somebody pulls into it.
  WRITE_NOT_CONFIRMED: Object.freeze({
    zh: '看完预览后您选择了先不写,这次什么都没写入',
    en: 'You chose not to write after the preview, so nothing was written',
    zhNext: '备料表已经建好;需要时再按「从PLM拉取数据」,不会再建第二张表。不要的空表由拉取人员归档。',
    enNext: 'The sheet exists. Press 从PLM拉取数据 whenever you are ready — no second sheet is created. A pull operator archives an empty sheet nobody needs.',
  }),
  // Kept duplicates (「几条都留着」): written only on the operator's yes to a prompt that names the groups and rows.
  WRITE_KEPT_DUPLICATES_DECLINED: Object.freeze({
    zh: '看完「几条都留着」的说明后您选择了先不写,这次什么都没写入',
    en: 'You read what “keep them all” would write and chose not to, so nothing was written',
    zhNext: '需要时再同步一次,看过说明后点「确认写入」就会写进备料表。',
    enNext: 'Sync again when you are ready, read the note, then press “Write it”.',
  }),
  WRITE_KEPT_DUPLICATES_NOT_SHOWN: Object.freeze({
    zh: '有物料要按「几条都留着」写入,但页面没有把这段说明给您看,所以没有写入,数据没有变化',
    en: 'Some materials are set to “keep them all”, but this page did not show you the note about them, so nothing was written and nothing changed',
    zhNext: '请刷新页面后再同步一次;还是这样,请把这一页截图发给平台管理员。',
    enNext: 'Refresh the page and sync again; if it stays like this, send a screenshot of this page to a platform administrator.',
  }),
  WRITE_KEPT_DUPLICATES_UNREADABLE: Object.freeze({
    zh: '有物料要按「几条都留着」写入,但系统没能算清是几组、几行,所以没有写入,数据没有变化',
    en: 'Some materials are set to “keep them all”, but the system could not tell how many groups and rows that is, so nothing was written and nothing changed',
    zhNext: '可以再同步一次重新试算;还是这样,请把这一页截图发给平台管理员,不用反复点。',
    enNext: 'Sync once more for a fresh preview; if it stays like this, send a screenshot of this page to a platform administrator instead of pressing again.',
  }),
  WRITE_KEPT_DUPLICATES_REVIEW_REQUIRED: Object.freeze({
    zh: '有物料要按「几条都留着」写入,但这次没有先请您确认,系统没有写入,数据没有变化',
    en: 'Some materials are set to “keep them all”, but you were not asked to confirm them this time, so the system wrote nothing and nothing changed',
    zhNext: '请重新同步一次:重新试算后会先列出有几组、几行,您看过并点「确认写入」才会写。如果没有出现这段说明又停在这里,请把这一页截图发给平台管理员。',
    enNext: 'Sync again: after a fresh preview you are shown how many groups and rows there are, and they are written only when you press “Write it”. If that note does not appear and it stops here again, send a screenshot of this page to a platform administrator.',
  }),
  // Parts renamed in PLM: written only on the operator's yes to a prompt that names the rows.
  WRITE_IDENTITY_CHANGES_DECLINED: Object.freeze({
    zh: '看完在 PLM 里改了内容的行后您选择了先不写,这次什么都没写入',
    en: 'You read which rows changed in PLM and chose not to write, so nothing was written',
    zhNext: '这个项目其他的新数据也都没有写。需要时再同步一次,看过说明后点「确认写入」。',
    enNext: 'The other new data of this project was not written either. Sync again when you are ready, read the note, then press “Write it”.',
  }),
  WRITE_IDENTITY_CHANGES_NOT_SHOWN: Object.freeze({
    zh: '有几行在 PLM 里改了内容,但页面没有先请您确认,所以没有写入,数据没有变化',
    en: 'Some rows changed in PLM, but this page did not ask you about them first, so nothing was written and nothing changed',
    zhNext: '请刷新页面后再同步一次;还是这样,请把这一页截图发给平台管理员。',
    enNext: 'Refresh the page and sync again; if it stays like this, send a screenshot of this page to a platform administrator.',
  }),
  // PR-7 — the apply's batch-refresh refusals (plugin stock-preparation-refresh-lanes.cjs).
  WRITE_PULL_SUSPENDED: Object.freeze({
    zh: '这次拉取已整体挂起,没有写入',
    en: 'This pull is suspended as a whole, so nothing was written',
    zhNext: '有等拉取人员确认的项;拉取人员在「物料变更确认」里处理完再重新试算。这不是出错。',
    enNext: 'Items await the puller’s confirmation; the puller decides them on “Material Changes” and previews again. This is not an error.',
  }),
  // PR-9 (R-77 ⑦): a SKIP — at the preview (no token) or refused at the apply before any write.
  WRITE_REVIEW_PENDING: Object.freeze({
    zh: '有内容变更待复核，本次没有写入',
    en: 'A content change awaits review. Nothing was written this time',
    zhNext: '拉取人员在「物料变更确认」里完成变更复核后再重新试算。这不是出错。',
    enNext: 'The puller completes the change review on “Material Changes”, then previews again. This is not an error.',
  }),
  WRITE_BINDING_STALE: Object.freeze({
    zh: '试算之后沿用关系变了,这份计划作废,没有写入',
    en: 'The relationships changed after the preview, so the plan is void and nothing was written',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  WRITE_RECOVERY_PENDING: Object.freeze({
    zh: '上次写入没有正常结束,这个项目在等恢复,没有写入',
    en: 'The last write did not finish cleanly; this project awaits recovery and nothing was written',
    zhNext: '这不是数据源的问题。请到「物料变更确认」核对上次写入并结束这次执行;核对不了时由平台管理员按手册处理。',
    enNext: 'This is not a data-source problem. Check the last write on “Material Changes” and close the execution; when the check cannot prove it, the platform admin handles it per the runbook.',
  }),
  WRITE_STATE_MOVED: Object.freeze({
    zh: '试算之后项目状态变了,这次没有写入',
    en: 'The project’s state moved after the preview, so nothing was written',
    zhNext: '请重新试算。',
    enNext: 'Preview again.',
  }),
  WRITE_REFRESH_STORE_UNAVAILABLE: Object.freeze({
    zh: '分批拉取的状态存储读写失败,写入没有继续',
    en: 'The batch-refresh state store could not be read or written, so writing did not continue',
    zhNext: '稍后再试一次;一直这样请联系平台管理员。技术详情里 partial 为 1 时可能已写进一部分行(不会重复写),为 0 时什么都没有写。',
    enNext: 'Try again shortly; if it persists, ask the platform admin. When the technical details show partial 1 some rows may have landed (never written twice); partial 0 means nothing was written.',
  }),
  WRITE_REFRESH_SCOPE_CHANGED: Object.freeze({
    zh: '这个项目的分批拉取记录不在这张备料表上,没有写入',
    en: 'This project’s batch-refresh records are not on this sheet, so nothing was written',
    zhNext: '请联系负责人核对项目表登记。',
    enNext: 'Ask the owner to check the project-sheet registration.',
  }),
  // PR-8 review fix B1 — 409 STOCK_PREP_CHANGE_PLAN_STALE at the apply, by the tri-state `details.partial` (WL-6's rule).
  /** `partial: true`: the version fence stopped the run AFTER a host write was attempted — rows may have landed. */
  WRITE_ROW_CHANGED_MIDWAY: Object.freeze({
    zh: '写入中途发现有行在试算之后被改动,写入已停止,可能已写进一部分',
    en: 'A row changed after the preview; writing stopped part-way and some rows may already have landed',
    zhNext: '请重新同步(重新试算);已写入的行不会重复写。',
    enNext: 'Sync again (preview again); rows that landed will not be written twice.',
  }),
  /** `partial: false` or unreported: neutral — neither "nothing was written" nor "rows landed". */
  WRITE_ROW_CHANGED: Object.freeze({
    zh: '写入时发现有行在试算之后被改动,写入已停止',
    en: 'A row changed after the preview, so writing stopped',
    zhNext: '请重新同步(重新试算)。',
    enNext: 'Sync again (preview again).',
  }),
  /** A reason only a run bound to a confirmed change plan produces (plan replaced / invalidated / already written). */
  WRITE_CHANGE_PLAN_STALE: Object.freeze({
    zh: '这次试算绑定的已确认变更计划已经不是当前的计划,写入已停止',
    en: 'The confirmed change plan this preview was bound to is no longer the current one, so writing stopped',
    zhNext: '请重新同步(重新试算);如果内容又变了,请拉取人员重新确认变更计划。',
    enNext: 'Sync again (preview again); if the change moved, the puller confirms the change plan again.',
  }),

  // 4. 批次存档
  BATCH_ARCHIVED: Object.freeze({
    zh: '这次的样子已经存了一份',
    en: 'A copy of what this sync saw has been kept',
    zhNext: '到「BOM 快照批次与差异」可以拿它和上一份比。',
    enNext: 'Compare it with the previous one on the snapshot-batch and diff tab.',
  }),
  BATCH_ALREADY_ARCHIVED: Object.freeze({
    zh: '这一批之前已经存过了,没有重复存',
    en: 'This batch was already kept; nothing was stored twice',
  }),
  BATCH_ARCHIVE_OUTCOME_UNKNOWN: Object.freeze({
    zh: '存档这一步跑完了,但服务器没说清这批是新存的还是原本就有',
    en: 'The archive step finished, but the server did not say whether this batch is new or was already there',
    zhNext: '到「BOM 快照批次与差异」看一眼就知道;导入本身不受影响。',
    enNext: 'The snapshot-batch and diff tab shows which; the import itself is unaffected.',
  }),
  BATCH_ARCHIVE_DISABLED: Object.freeze({
    zh: '这套部署没有开启批次存档',
    en: 'This deployment does not keep snapshot batches',
    zhNext: '数据已经写进多维表了,只是不会留历史批次用来做差异对比。这是设置,不是故障。',
    enNext: 'The data is in the multitable; there is just no historical batch to diff against. That is a setting, not a fault.',
  }),
  BATCH_ARCHIVE_NOT_ATTEMPTED: Object.freeze({
    zh: '这次没有写入数据,所以不用存档',
    en: 'Nothing was written this time, so there is nothing to keep',
  }),
  /**
   * 一线自己拉数据: the same shape as RECONCILE_NOT_PERMITTED, at the other end of the run. The
   * important half of this sentence is the FIRST clause — the operator's rows are in, and the line
   * they are reading is about a copy somebody else keeps, not about their import.
   */
  BATCH_ARCHIVE_NOT_PERMITTED: Object.freeze({
    zh: '数据已经写进去了;留存这一批快照不归您做',
    en: 'The data is in; keeping a copy of this batch is not your step',
    zhNext: '导入本身已经完成,可以照常用。留快照这一步由平台管理员来跑,少这一批只影响「BOM 快照批次与差异」。',
    enNext: 'The import itself is done and usable. A platform administrator keeps the snapshot; missing this batch only affects the diff view.',
  }),
  /**
   * THE BUCKET FOR WHAT THE PAGE DOES NOT RECOGNISE. It used to end 「再同步一次通常就补上了」, which
   * was false for most of what landed here (客户反馈 2026-10-21 9b): the page cannot know whether a
   * reason it does not recognise clears on its own, so it no longer says so, and it points at the two
   * tokens an administrator needs — the HTTP status is in the technical detail even when no code is.
   */
  BATCH_ARCHIVE_FAILED: Object.freeze({
    zh: '数据已经写进去了,但这次的存档没成功',
    en: 'The data is in, but keeping a copy of this sync did not work',
    zhNext: '导入本身不受影响,可以照常用,只是差异对比会少这一批。这个原因页面认不出来,再同步一次不一定能补上:请把技术详情里第④步的 HTTP 状态码(status)和错误码(code,有的话)交给平台管理员。',
    enNext: 'The import itself is fine and usable; the diff view will just be missing this batch. The page does not recognise this reason, so syncing again may not add it: give step 4’s HTTP status (status) and error code (code, if there is one) from the technical details to a platform administrator.',
  }),
  /**
   * #6475 — the archive's own refusals (projectSync.ts STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES). Every one
   * of them opens with the same first clause as BATCH_ARCHIVE_FAILED — the rows are in — because that
   * is what the operator most needs to hear; the second line is the step that actually unblocks the
   * archive. Only TABLES_NOT_PROVISIONED is a SKIP; every other entry here is a FAIL and its first
   * line says this sync was not kept. None of them promises that time alone fixes it: under the
   * creation-hour batch rule the batch id is the newest material's CREATION hour, not the clock, so
   * "wait for the next hour" is never a remedy this table may offer (#6475 review round 1).
   */
  BATCH_ARCHIVE_TABLES_NOT_PROVISIONED: Object.freeze({
    zh: '数据已经写进去了;快照表还没建,这次没有存档',
    en: 'The data is in; the snapshot tables have not been built yet, so nothing was kept',
    // 9b: there is no 「建快照表」 button anywhere in the UI — the old quotes made it read like one.
    zhNext: '页面上没有建表按钮,由平台管理员调用一次建快照表接口(给管理员看的接口名:mvp/ensure,每个租户一次),之后再同步就会存档。这套部署如果用不到批次存档,也可以请平台管理员把批次存档的部署开关关掉,这一步以后就显示「这套部署没有开启批次存档」。少这一批只影响「BOM 快照批次与差异」。',
    enNext: 'There is no button for this on the page: a platform administrator calls the snapshot-table build API once (the API name, for the administrator: mvp/ensure, once per tenant), and syncs after that keep their batch. A deployment that does not use batch archiving can instead have a platform administrator switch the batch-archive deployment flag off; this step then reads “This deployment does not keep snapshot batches”. Missing this one only affects the diff view.',
  }),
  BATCH_ARCHIVE_LEDGER_CONFLICT: Object.freeze({
    zh: '数据已经写进去了;快照账本里已有的记录和这次要存的对不上,这次没有存档',
    en: 'The data is in; records already in the snapshot ledger do not match what this sync would keep, so nothing was kept',
    zhNext: '已存的记录不会被改写;在平台管理员处理之前,再同步通常也会停在这里。请把错误码和技术详情里的 target/reason 交给平台管理员。按物料创建时间分批时,同一个批次号下已经存过不同的内容也会这样:没有新增物料的更正,或者物料改回了更早一个批次的样子、而更新的批次已经存过。只改了备注这类人工填写的列,不会停在这里。',
    enNext: 'Kept records are never rewritten; until a platform administrator looks at it, syncing again usually stops here too. Give the error code and the target/reason from the technical details to a platform administrator. When batches are split by material creation time, it also ends here when that batch is already kept with different lines: a correction that adds no newer material, or a BOM changed back to an earlier batch while a newer one is kept. Editing only the columns people fill in, such as notes, does not end here.',
  }),
  BATCH_ARCHIVE_PREVIOUS_INCOMPLETE: Object.freeze({
    zh: '数据已经写进去了;这一批之前的存档没写完整,这次没有存档',
    en: 'The data is in; an earlier copy of this batch was left incomplete, so nothing was kept this time',
    zhNext: '系统不会自己补写已有的存档;物料没变时这一批的批次号也不变,所以再同步会一直停在这里。请把错误码交给平台管理员,由管理员按修复流程补全一次(不是页面上的操作)。',
    enNext: 'The system never completes a kept copy on its own, and while the material is unchanged the batch stays the same, so syncing again keeps stopping here. Give the error code to a platform administrator, who completes it once through the repair procedure (not a page action).',
  }),
  BATCH_ARCHIVE_SCHEMA_INCOMPLETE: Object.freeze({
    zh: '数据已经写进去了;快照表缺了列,这次的存档没成功',
    en: 'The data is in; a snapshot table is missing columns, so keeping a copy did not work',
    zhNext: '页面上没有修复按钮,由平台管理员调用一次修复快照表接口(给管理员看的接口名:mvp/repair,只补缺的列,不动数据),之后再同步一次。',
    enNext: 'There is no repair button on the page: a platform administrator calls the snapshot-table repair API once (the API name, for the administrator: mvp/repair; it adds only the missing columns and touches no data), then sync again.',
  }),
  BATCH_ARCHIVE_SCHEMA_UNAVAILABLE: Object.freeze({
    zh: '数据已经写进去了;暂时读不到快照表的结构,这次的存档没成功',
    en: 'The data is in; the snapshot tables’ structure could not be read just now, so keeping a copy did not work',
    zhNext: '稍后再同步一次;一直这样请平台管理员检查服务器的元数据连接。',
    enNext: 'Sync again a little later; if it keeps happening, ask a platform administrator to check the server’s metadata connection.',
  }),
  /**
   * Since #6475 round 1 the archive refuses a source split BEFORE it loads the source, so this answer
   * is about the source step ③ itself read — which the trial and the write read even while disabled.
   * Whether that source should be re-enabled or the binding moved off it is an administrator's call;
   * the copy names both and refuses to tell anyone to revive a retired source just to get a batch.
   */
  BATCH_ARCHIVE_SOURCE_NOT_ACTIVE: Object.freeze({
    zh: '数据已经写进去了;这个项目绑定的数据来源现在是停用状态,存档不读停用的来源',
    en: 'The data is in; the data source this project is bound to is disabled, and the archive does not read a disabled source',
    zhNext: '试算和写入照样读了它,只有存档要求来源是启用的。请管理员先确认它还该不该用:是误停的就重新启用;是已经换掉的旧来源,就在「数据从哪里来」把绑定改到现在用的来源 —— 不要为了存档把旧来源重新启用。之后再同步一次。',
    enNext: 'The trial and the write still read it; only the archive requires an enabled source. Ask an administrator whether it should still be in use: if it was disabled by mistake, re-enable it; if it is a retired source, point the binding at the current one under “Where the data comes from” — do not re-enable a retired source just to get the archive to run. Then sync again.',
  }),
  /**
   * The archive's tenant is the principal's `user.tenantId`: the verified claim, or — on a token with
   * no tenant claim while the tenant-claim door is off (the default) — the `x-tenant-id` header the
   * browser sends from its stored tenant hint. This answer means the request carried neither. It does
   * NOT mean the page cannot influence the tenant, and the copy no longer says so.
   */
  BATCH_ARCHIVE_TENANT_REQUIRED: Object.freeze({
    zh: '数据已经写进去了;存档这一步没拿到租户,跑不了',
    en: 'The data is in; the archive step received no tenant, so it cannot run',
    zhNext: '存档认的是这次请求的租户:账号自带所属租户就用它;账号没有所属租户时,在没开启「租户声明强制」的部署上会用浏览器随请求带上的租户 —— 这次两样都没有。请用归属这个租户的管理员账号来同步,或请管理员给当前账号设置所属租户。',
    enNext: 'The archive uses the tenant this request is credited with: the account’s own tenant when it has one; for an account without one, on a deployment that does not enforce tenant claims, the tenant the browser sends along with the request — and this time there was neither. Sync with an administrator account that belongs to this tenant, or have an administrator give this account its tenant.',
  }),
  BATCH_ARCHIVE_SOURCE_BINDING_SPLIT: Object.freeze({
    zh: '数据已经写进去了;存档会读到另一个数据来源,为了不存错,这次没有存档',
    en: 'The data is in; the archive would have read a different data source, so to avoid keeping the wrong data nothing was kept',
    zhNext: '这个动作在不同工作区绑定的数据来源不一致(或一处绑了、另一处没绑),写入读的和存档读的不是同一个。请平台管理员把它们统一到同一个来源:「数据从哪里来」改的是当前工作区的绑定;交付时用脚本写的租户级绑定要用同一个脚本改。改好后再同步一次。绑定都一致却还这样,就是写入和存档认定的租户不同,请把错误码交给平台管理员。',
    enNext: 'This action is bound to different data sources in different workspaces (or bound in one place and not another), so the write and the archive do not read the same one. Ask a platform administrator to point them all at the same source: “Where the data comes from” changes the current workspace’s binding; a tenant-wide binding written by the delivery script is changed with the same script. Then sync again. If every binding already agrees, the write and the archive were credited to different tenants; give the error code to a platform administrator.',
  }),
  BATCH_ARCHIVE_SOURCE_PROJECT_NOT_FOUND: Object.freeze({
    zh: '数据已经写进去了;存档再读数据来源时没找到这个项目号,这次没有存档',
    en: 'The data is in; when the archive read the data source again it did not find this project number, so nothing was kept',
    zhNext: '写入时还读得到,说明这期间数据来源那边有变化。稍后再同步一次;如果第①步也说找不到这个项目号,就是来源里已经没有它了。一直这样请把错误码交给平台管理员核对数据来源。',
    enNext: 'The write could still read it, so something changed in the data source in between. Sync again a little later; if step 1 also says the project number is not found, the source no longer has it. If it keeps happening, give the error code to a platform administrator to check the data source.',
  }),
  /** Only on a run whose plan held kept duplicates: the write stands, and syncing again would not archive it. */
  BATCH_ARCHIVE_KEPT_DUPLICATES: Object.freeze({
    zh: '数据已经写进去了,只是这次没有存档:「几条都留着」的物料,存档现在还存不下',
    en: 'The data is in; only the archive copy is missing, because it cannot yet hold materials that were kept as several rows',
    zhNext: '不用为这个再同步,备料表里的数据不受影响。只是「BOM 快照批次与差异」里不会有这一次;需要留底请告诉平台管理员。',
    enNext: 'There is no need to sync again for this; the sheet’s data is not affected. This sync just will not appear under batches and differences; tell a platform administrator if you need a copy kept.',
  }),
  BATCH_ARCHIVE_PLAN_NOT_READY: Object.freeze({
    zh: '数据已经写进去了;存档时重新算出的这批物料里还有没解决的冲突行,快照存不下,这次没有存档',
    en: 'The data is in; when the archive recomputed this batch it still had unresolved conflict rows, which a snapshot cannot hold, so nothing was kept',
    zhNext: '存档会自己重新算一遍,不沿用已经确认过的决定(比如保留多行的重复件),这样的行快照存不下。再同步一次;如果第①步也提示要确认,先去「数据冲突确认」处理;一直这样请把错误码交给平台管理员。',
    enNext: 'The archive recomputes on its own and does not reuse decisions already confirmed (such as keeping several rows of a duplicated part), and a snapshot cannot hold such rows. Sync again; if step 1 also asks for confirmation, work through “Data Conflicts” first; if it keeps happening, give the error code to a platform administrator.',
  }),
  /**
   * #6475 round 2 — the archive re-reads the source after the write and refuses to keep anything that is
   * not what step ③ wrote. The technical detail's `reason` says which half failed; the copy names both,
   * because the next step is the same: one more sync, with any row step ③ keeps failing fixed first.
   */
  BATCH_ARCHIVE_SYNC_PARITY_MISMATCH: Object.freeze({
    zh: '数据已经写进去了;这次要存档的内容和第③步写进表里的对不上,为了不存错,这次没有存档',
    en: 'The data is in; what the archive would keep does not match what step 3 wrote to the sheet, so to avoid keeping the wrong data nothing was kept',
    zhNext: '要么写入之后数据来源那边又改了(技术详情 reason=source_changed_since_write),要么表里没有第③步读到的全部内容(reason=sheet_not_settled:有的行没写进去,或者写入之后有人手改了从 PLM 带过来的列)。再同步一次,让试算、写入和存档读到同一份数据;如果第③步一直有写不进去的行,先把那些行处理好。',
    enNext: 'Either the data source changed after the write (technical detail reason=source_changed_since_write), or the sheet does not hold everything step 3 read (reason=sheet_not_settled: rows that could not be written, or a column that comes from PLM edited by hand since). Sync again so the plan, the write and the archive read the same data; if step 3 keeps reporting rows it could not write, fix those first.',
  }),
  /**
   * 客户反馈 2026-10-21 9b — the refusals that used to fall through to BATCH_ARCHIVE_FAILED's re-sync
   * promise (projectSync.ts STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES / classifyArchiveFailure). Each says
   * what happened and who acts; none promises that a re-sync alone clears it.
   */
  BATCH_ARCHIVE_LARGE_BOM_BOUNDED: Object.freeze({
    zh: '数据已经写进去了;这个项目的 BOM 太大,存档这一步当场展开不完,这次没有存档',
    en: 'The data is in; this project’s BOM is too large for the archive step to expand on the spot, so nothing was kept',
    zhNext: '存档会自己把 BOM 重新展开一遍,只能存当场展开得完的 BOM;同一份 BOM 再同步还会停在这里。导入本身不受影响,少这一批只影响「BOM 快照批次与差异」。这个项目需要留历史批次的话,请把错误码交给平台管理员。',
    enNext: 'The archive expands the BOM again on its own and can only keep a BOM it can expand on the spot; syncing the same BOM again stops here too. The import itself is unaffected; missing this batch only affects the diff view. If this project needs its batch history kept, give the error code to a platform administrator.',
  }),
  BATCH_ARCHIVE_POINTER_STALE: Object.freeze({
    zh: '数据已经写进去了;快照账本里这个项目的「最新批次」记录和已存的批次对不上,为了不存错,这次没有存档',
    en: 'The data is in; the snapshot ledger’s “latest batch” entry for this project does not agree with the batches kept, so to avoid keeping the wrong data nothing was kept',
    zhNext: '系统不会自己去改这条记录;物料没变时这一批的批次号也不变,所以再同步会一直停在这里。请把错误码和技术详情里的 reason 交给平台管理员,由管理员按修复流程处理一次(不是页面上的操作)。',
    enNext: 'The system never corrects that entry on its own, and while the material is unchanged the batch stays the same, so syncing again keeps stopping here. Give the error code and the reason from the technical details to a platform administrator, who handles it once through the repair procedure (not a page action).',
  }),
  BATCH_ARCHIVE_VERSION_HISTORY: Object.freeze({
    zh: '数据已经写进去了;这个项目已存批次的版本顺序核对不了,为了不存错,这次没有存档',
    en: 'The data is in; the version order of this project’s kept batches could not be verified, so to avoid keeping the wrong data nothing was kept',
    zhNext: '存档要给新批次排一个比以前都大的版本号,这次以前的批次读不清或对不上(技术详情 reason=history_unprovable 或 not_monotonic)。再同步不会改动已存的记录。请把错误码和 reason 交给平台管理员核对快照账本。',
    enNext: 'The archive gives a new batch a version above every earlier one, and this time the earlier batches could not be read or did not line up (technical detail reason=history_unprovable or not_monotonic). Syncing again does not change the kept records. Give the error code and the reason to a platform administrator to check the snapshot ledger.',
  }),
  BATCH_ARCHIVE_SOURCE_SYSTEM_NOT_FOUND: Object.freeze({
    zh: '数据已经写进去了，存档时没找到这个项目的 PLM 数据源。',
    en: 'Data was written, but the archive could not find this project’s PLM source.',
    zhNext: '最常见的原因是工作区不一致（status=404）。再同步一般不会改变结果，请平台管理员检查数据源的工作区和绑定。',
    enNext: 'The most common cause is a workspace mismatch (status=404). Retrying usually won’t help. Ask a platform administrator to check the source workspace and binding.',
  }),
  BATCH_ARCHIVE_SERVICE_UNAVAILABLE: Object.freeze({
    zh: '数据已经写进去了;存档时服务器(或它前面的网关)没能正常答复,这次存档没有确认完成',
    en: 'The data is in; the server (or a gateway in front of it) did not answer the archive step normally, so this batch is not confirmed as kept',
    zhNext: '可以过一会儿再同步一次:如果其实已经存上了,会显示「这一批之前已经存过了」,不会重复存。如果每次都这样,多半是服务器缺少存档要用的功能或连接,等也等不好,请把技术详情里的 status 和错误码(有的话)交给平台管理员。少这一批只影响「BOM 快照批次与差异」。',
    enNext: 'You can sync again after a while: if the batch was in fact kept, the step says it was already kept and nothing is stored twice. If it happens every time, the server is most likely missing a feature or connection the archive needs and waiting will not fix it — give the status and error code (if any) from the technical details to a platform administrator. Missing this batch only affects the diff view.',
  }),
  /**
   * #6475 round 2 — step ③ was partial, so step ④ was not attempted. A SKIP, and deliberately NOT
   * BATCH_ARCHIVE_NOT_ATTEMPTED, whose sentence says nothing was written.
   */
  BATCH_ARCHIVE_WRITE_INCOMPLETE: Object.freeze({
    zh: '无法确认是否全部写入，这次没有存档。',
    en: 'The full write could not be confirmed, so this sync was not archived.',
    zhNext: '请按第③步的提示核对备料表，再同步一次。',
    enNext: 'Check the sheet as step 3 says, then sync again.',
  }),
  BATCH_ARCHIVE_WRITE_UNCONFIRMED: Object.freeze({
    zh: '还不知道写入有没有完成,所以这次没有存档',
    en: 'It is not known whether the write finished, so this sync was not kept as a batch',
    zhNext: '先按第③步的提示核对备料表,再同步一次。',
    enNext: 'Check the sheet as step 3 says, then sync again.',
  }),
})

export function stockPrepSyncReasonPlain(reason: string, code?: string | number): StockPrepPlainEntry | null {
  if (reason === 'WRITE_FAILED' && code === 'TABLE_ACTION_CAPACITY_EXCEEDED') return stockPrepErrorPlain(code)
  if (reason === 'WRITE_FAILED' && code === 'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH') return {
    zh: '预览后，PLM 或备料表里的数据有了变化。这次没有写入，请重新拉取。',
    en: 'The data in PLM or the sheet changed after the preview. Nothing was written. Pull again.',
  }
  if (reason === 'WRITE_FAILED' && code === 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID') return {
    zh: '这次预览已失效，没有写入。请重新拉取。',
    en: 'This preview is no longer valid. Nothing was written. Pull again.',
  }
  return lookup(STOCK_PREP_SYNC_REASON_PLAIN, reason)
}

export const STOCK_PREP_PROTECTED_SPEC_REOPENED: StockPrepPlainEntry = Object.freeze({
  zh: '旧确认已失效，原规格保留在原行。',
  en: 'The previous confirmation is no longer valid. The specification stays on the original row.',
  zhNext: '本批已回到待确认，可重新核对或暂缓。',
  enNext: 'This batch is pending again. Review the changes or defer the items.',
})

/** Headlines that depend on how the write step ended, where the verdict's own sentence would not be true. */
const STOCK_PREP_SYNC_WRITE_VERDICT_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  WRITE_ROWS_UNCONFIRMED: STOCK_PREP_SYNC_REASON_PLAIN.WRITE_ROWS_UNCONFIRMED,
  WRITE_KEPT_DUPLICATES_DECLINED: Object.freeze({
    zh: '这次没有写入:您看过「几条都留着」的说明后选择了先不写,表里什么都没有改动。',
    en: 'Nothing was written: you read the “keep them all” note and chose not to, and nothing in the table changed.',
    zhNext: '需要时再同步一次,看过说明后点「确认写入」。',
    enNext: 'Sync again when you are ready, read the note, then press “Write it”.',
  }),
  WRITE_IDENTITY_CHANGES_DECLINED: Object.freeze({
    zh: '这次没有写入:您看过在 PLM 里改了内容的行后选择了先不写,表里什么都没有改动。',
    en: 'Nothing was written: you read which rows changed in PLM and chose not to, and nothing in the table changed.',
    zhNext: '需要时再同步一次,看过说明后点「确认写入」。',
    enNext: 'Sync again when you are ready, read the note, then press “Write it”.',
  }),
  WRITE_HELD_ALREADY_DECIDED: Object.freeze({
    zh: '这次什么都没有写入:「数据冲突确认」里的行都已经定过了,不用再定,但按定好的办法还不能写。',
    en: 'Nothing was written: the rows in “Data Conflicts” are all decided and need no further answer, but what was decided does not let them be written yet.',
    zhNext: '这不是出错。原因和下一步,看下面第③步的说明。',
    enNext: 'This is not an error. Step 3 below says why and what to do next.',
  }),
  WRITE_HELD_NO_PAGE: Object.freeze({
    zh: '这次什么都没有写入:有几行系统拿不准,现在还没有页面能处理它们。',
    en: 'Nothing was written: the system is unsure about some rows, and no page can settle them yet.',
    zhNext: '请把这一页截图发给平台管理员,不用反复点。',
    enNext: 'Send a screenshot of this page to a platform administrator instead of pressing again.',
  }),
})

/**
 * 「导进去了吗?」 — answered in one sentence before any step is read, the way the install page
 * answers 「装好了吗?」. `held` is the one that had to be said out loud: it is the system waiting for
 * a person, and a page that renders it as a red failure teaches operators to ignore red.
 */
export const STOCK_PREP_SYNC_VERDICT_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  imported: Object.freeze({
    zh: '导入完成 —— 这个项目的 BOM 已经在多维表里了。',
    en: 'Imported — this project’s BOM is now in the multitable.',
  }),
  write_counts_unavailable: Object.freeze({
    zh: '写入请求成功，本次变更行数尚不明确。',
    en: 'The write request succeeded. The number of changed rows is unknown.',
  }),
  already_up_to_date: Object.freeze({
    zh: '已经是最新的 —— 表里的数据和 PLM 一致,这次没有需要改的行。',
    en: 'Already current — the table matches PLM and no row needed changing.',
  }),
  /**
   * A PARTIAL WRITE IS AN IMPORT. Rows are in the sheet. This sentence used to be the `blocked` one —
   * 「这次没有导入成功,数据没有变化」 — which was simply false, and false in the direction that costs
   * an operator the most: they go looking for data they are told is not there.
   */
  partial: STOCK_PREP_SYNC_REASON_PLAIN.WRITE_PARTIAL,
  held: Object.freeze({
    zh: '还差一步:有几行需要您先拿个主意,定完再同步一次就写进去了。',
    en: 'One step to go: a few rows need your decision. Decide them, sync again, and it writes.',
    zhNext: '这不是出错 —— 系统碰到拿不准的地方会停下来问您,而不是自己猜。',
    enNext: 'This is not an error — where the system is unsure it stops and asks you rather than guessing.',
  }),
  // S2: the operator declined after the preview — not a failure, so not the `blocked` sentence.
  not_written: Object.freeze({
    zh: '这次没有写入 —— 您在看完预览后选择了先不写,表里什么都没有改动。',
    en: 'Nothing was written — you chose not to after the preview, and nothing in the table changed.',
    zhNext: '备料表已经建好;需要时再按一次「从PLM拉取数据」。',
    enNext: 'The sheet exists; press 从PLM拉取数据 again whenever you are ready.',
  }),
  // PR-7: a governed project's pull, suspended for a puller's decision — work, not a fault.
  suspended: Object.freeze({
    zh: '这次拉取已整体挂起 —— 有等拉取人员先确认的项,什么都没有写。',
    en: 'This pull is suspended as a whole — some items await the puller’s confirmation, and nothing was written.',
    zhNext: '不是出错:拉取人员在「物料变更确认」里处理完再重新试算,就会照常写入。',
    enNext: 'This is not an error: once the puller decides them on “Material Changes” and previews again, it writes as usual.',
  }),
  // PR-9 (R-77 ⑦): a written content change awaits its review — work for a puller, not a fault.
  review_pending: Object.freeze({
    zh: '这次没有写入。本项目有内容变更在等拉取人员复核。',
    en: 'Nothing was written this time. A content change awaits the puller’s review.',
    zhNext: '不是出错:拉取人员在「物料变更确认」里完成变更复核;复核不代替核对——复核后以项目备料页为准,显示「已执行待核对」时再核对一次(再试算)才能正式导出。',
    enNext: 'This is not an error: the puller completes the change review on “Material Changes”; the review does not replace the check — after it the project page decides: when it shows “written, awaiting check”, one more check (a preview) opens the formal export.',
  }),
  // PR-7 (F-19): awaiting recovery — not the source, not a retry.
  // S6-3 (step-6 design §3.11, R-91): the recovery card is the way out; the runbook only when the check cannot prove it.
  awaiting_recovery: Object.freeze({
    zh: '上次写入未完成:请到「物料变更确认」核对并结束这次执行;这次什么都没有写。',
    en: 'The last write did not finish: check it and close the execution on “Material Changes”; nothing was written this time.',
    zhNext: '不是数据源的问题。核对不了(表格证明不了写进了哪些行)时,由平台管理员按手册处理。',
    enNext: 'It is not a data-source problem. When the check cannot prove which rows landed, the platform admin handles it per the runbook.',
  }),
  /**
   * PR-8 review fix B1: the write STOPPED after a host write was attempted (or it is not known whether one was). Rows
   * may already be in the sheet, so this is never the `blocked` sentence (G-4: 「数据没有变化」 only when nothing was
   * written) — and never the `partial` one either, which states rows DID land.
   */
  interrupted: Object.freeze({
    zh: '写入没有完成 —— 中途停了下来,可能已经写进了一部分行,表里的数据可能已经变了。',
    en: 'The write did not finish — it stopped part-way, some rows may already have landed, and the table may have changed.',
    zhNext: '已写进去的行不会重复写。请重新同步(重新试算);下面每一步都写了停在哪里。',
    enNext: 'Rows that landed will not be written twice. Sync again (preview again); each step below says where it stopped.',
  }),
  write_unconfirmed: Object.freeze({
    zh: '没有等到写入结果,数据可能已经写进备料表。',
    en: 'No answer to the write came back; the rows may already be in the sheet.',
    zhNext: '请过几分钟刷新备料表核对,再同步一次;已经写进去的行不会重复写。',
    enNext: 'Refresh the sheet in a few minutes to check, then sync again; rows that landed will not be written twice.',
  }),
  blocked: Object.freeze({
    zh: '这次没有导入成功,数据没有变化。',
    en: 'Nothing was imported this time, and no data was changed.',
  }),
  not_run: Object.freeze({
    zh: '还没有同步过。填上项目号,点「同步这个项目」。',
    en: 'Not synced yet. Type a project number and press sync.',
  }),
})

export function stockPrepSyncVerdictPlain(verdict: string, writeReason?: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_SYNC_WRITE_VERDICT_PLAIN, writeReason) ?? lookup(STOCK_PREP_SYNC_VERDICT_PLAIN, verdict)
}

// ---------------------------------------------------------------------------
// 大 BOM 后台通道 — the phases of largeBomPull.ts's run
// ---------------------------------------------------------------------------

/**
 * `PLAN_LARGE_BOM_BOUNDED` above says the ONE sentence that fires the moment the SKIP lands; these
 * cover every NON-FAILURE phase of the background channel after that, one entry per
 * non-`failed` `StockPreparationLargeBomPullPhase`. There is deliberately NO `failed` entry here: a
 * failure renders through `stockPrepErrorPlain` below instead — the SAME lookup every other failure
 * on this workbench uses (`FORBIDDEN`, a confirm-request failure, …) — rather than a second, bespoke
 * "something went wrong" sentence living in a different table than the one an operator's other
 * failures already come from.
 */
export const STOCK_PREP_LARGE_BOM_PHASE_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  queued: Object.freeze({
    zh: '排队中,准备展开这个项目的 BOM',
    en: 'Queued — about to expand this project’s BOM',
  }),
  expanding: Object.freeze({
    zh: '正在后台展开 BOM…',
    en: 'Expanding the BOM in the background…',
  }),
  planning: Object.freeze({
    zh: '展开完成,正在核对和现有数据的差异',
    en: 'Expansion done — checking for conflicts with what is already there',
  }),
  confirm_required: Object.freeze({
    zh: '有几行系统拿不准,需要人工确认',
    en: 'Some rows need a person to confirm',
    zhNext: '这条 BOM 太大,现在还不能在这个面板里帮您确认这些行;请联系我们安排处理。到目前为止什么都没有写入。',
    enNext: 'This BOM is too large for this panel to walk you through those rows yet — ask us to arrange it. Nothing has been written so far.',
  }),
  awaiting_answer: Object.freeze({
    zh: '已经核对好了,正在等您确认',
    en: 'The check is done — waiting for your answer',
    zhNext: '请在上面的确认框里选「确认写入」或「先不写」;您确认之前不会写入备料数据。',
    enNext: 'Choose “Write it” or “Not now” in the box above. No preparation rows are written until you confirm.',
  }),
  applying: Object.freeze({
    zh: '正在把展开出来的数据写进多维表…',
    en: 'Writing the expanded rows into the multitable…',
    zhNext: '写完之前请不要关闭、刷新或离开这一页,否则后面的数据写不进去。',
    enNext: 'Do not close, reload or leave this page until it is done, or the rest is not written.',
  }),
  write_declined: Object.freeze({
    zh: '已取消本次写入。需要时可以重新从 PLM 拉取。', en: 'This write was cancelled. You can pull from PLM again when ready.',
  }),
  done: Object.freeze({
    zh: 'BOM 已经写进多维表',
    en: 'The BOM is in the multitable',
    zhNext: '可以到多维表里看数据了。',
    enNext: 'You can open the multitable and look at the data.',
  }),
})

export function stockPrepLargeBomPhasePlain(phase: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_LARGE_BOM_PHASE_PLAIN, phase)
}

// ---------------------------------------------------------------------------
// 通知下一步 — the light multi-person handoff
//
// Several people each fill their own fields on a project's prep rows, in order; whoever finishes
// presses 通知下一步 and the group chat is told who is up. THE CHAIN IS A TURN SIGNAL, NOT A
// PERMISSION: nothing in this vocabulary decides who may write which column, and none of these
// sentences may imply that it does. Per-column write enforcement is a separate, deferred decision.
// ---------------------------------------------------------------------------

/**
 * The closed step vocabulary, in the words the floor already uses for these desks. Keys are the
 * server's; a step added server-side falls through `lookup` to null and the caller renders the raw
 * key exactly as every other vocabulary in this file degrades.
 */
export const STOCK_PREP_HANDOFF_STEP_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  prep_entry: Object.freeze({ zh: '备料填写', en: 'Filling in the prep list' }),
  process: Object.freeze({ zh: '工艺', en: 'Process engineering' }),
  planning: Object.freeze({ zh: '计划', en: 'Production planning' }),
  technical: Object.freeze({ zh: '技术', en: 'Engineering' }),
  production: Object.freeze({ zh: '生产', en: 'Production' }),
  final_review: Object.freeze({ zh: '终审', en: 'Final review' }),
})

export function stockPrepHandoffStepPlain(key: string): StockPrepPlainText | null {
  return lookup(STOCK_PREP_HANDOFF_STEP_PLAIN, key)
}

/**
 * What happened to the NOTIFICATION, as distinct from what happened to the turn. Keeping the two
 * apart is the whole point of this table: the turn and the DingTalk message are separate things that
 * can succeed separately, and `failed` is the entry that earns the distinction — the next person is
 * now up whether or not the group ever heard about it, so the sentence says both halves and hands
 * the reader the one action that closes the gap. Telling them "通知失败" alone would leave them
 * believing the handoff itself had not happened, and they would press the button again.
 */
export const STOCK_PREP_HANDOFF_OUTCOME_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  sent: Object.freeze({
    zh: '已经交给下一步,群里也通知到了。',
    en: 'Handed on to the next step, and the group has been told.',
  }),
  partial: Object.freeze({
    zh: '已经交给下一步了,但有一个群没发出去 —— 请您自己跟对方说一声。',
    en: 'Handed on to the next step, but one of the groups did not get the message — please tell them yourself.',
    zhNext: '交接本身是成功的,不用再点一次;再点也不会补发。',
    enNext: 'The handoff itself succeeded; pressing it again will not resend, so a word in person is the fix.',
  }),
  failed: Object.freeze({
    zh: '已经交给下一步了,但群里的消息没有发出去 —— 请您自己跟下一位说一声。',
    en: 'The turn has moved to the next step, but the group message did not go out — please tell the next person yourself.',
    zhNext: '交接本身是成功的,不用再点一次。',
    enNext: 'The handoff itself succeeded; there is no need to press it again.',
  }),
  skipped: Object.freeze({
    zh: '已经交给下一步,这次没有发群消息。',
    en: 'Handed on to the next step; no group message was sent this time.',
    zhNext: '下一位可能还不知道,顺手说一声更稳妥。',
    enNext: 'The next person may not know yet — a word to them does no harm.',
  }),
  no_destination: Object.freeze({
    zh: '已经交给下一步了;这条接力链没有配群通知,所以没有发出消息。',
    en: 'Handed on to the next step; this chain has no group destination for it, so no message went out.',
    zhNext: '这是配置本身的样子,不是出错 —— 下一位不会收到消息,请顺手说一声。',
    enNext: 'That is how this chain is configured, not a failure — the next person will not be messaged, so pass the word on.',
  }),
})

export function stockPrepHandoffOutcomePlain(outcome: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_HANDOFF_OUTCOME_PLAIN, outcome)
}

// ---------------------------------------------------------------------------
// 记录与排查 (P1-4/P1-5, 暗装) — 审计动作词表 + 三行免责 + 健康格的诚实态文案
//
// 「谁在什么时候动过这个项目」reads `audit.ts`'s values-free projection, and this table is what
// turns its closed `action` vocabulary into the sentence a person reads. An action with no entry
// here falls through `lookup` to `null`, same as every other table in this file — the CALLER (not
// this module) renders the `其他动作(${code})` fallback, because that fallback needs the raw code
// interpolated and this file never receives one it did not already look up.
//
// `StockPreparationOpsPanel.spec.ts` reads
// `STOCK_PREP_AUDIT_ACTIONS` straight out of `stock-preparation-audit-store.cjs` (the DB CHECK
// constraint's own source of truth, same anti-vacuity discipline as
// `StockPreparationPosturePlainLanguage.spec.ts`'s manifest read) and asserts `Object.keys(...).length`
// equals that count — a missing entry is exactly the failure this table exists to prevent: an admin
// mid-troubleshoot meeting a bare action code instead of a sentence.
// ---------------------------------------------------------------------------

export const STOCK_PREP_AUDIT_ACTION_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  mapping_candidates_sync: Object.freeze({ zh: '同步了一批字段映射候选', en: 'Synced a batch of field-mapping candidates' }),
  mapping_confirm: Object.freeze({ zh: '确认了一条字段映射', en: 'Confirmed a field mapping' }),
  mapping_retire: Object.freeze({ zh: '撤销了一条字段映射', en: 'Retired a field mapping' }),
  unit_confirm: Object.freeze({ zh: '确认了一条单位换算', en: 'Confirmed a unit conversion' }),
  unit_retire: Object.freeze({ zh: '撤销了一条单位换算', en: 'Retired a unit conversion' }),
  generation_run: Object.freeze({ zh: '对账了一次', en: 'Ran a reconcile' }),
  exception_resolve: Object.freeze({ zh: '确认了一条系统拿不准的行', en: 'Resolved a row the system could not decide on its own' }),
  exception_bulk_resolve: Object.freeze({ zh: '批量确认了一批系统拿不准的行', en: 'Bulk-resolved a batch of undecidable rows' }),
  persist_repair_once: Object.freeze({ zh: '做了一次一次性修复', en: 'Ran the one-shot repair' }),
  source_binding_set: Object.freeze({ zh: '换了这套部署读的数据源', en: 'Changed the source this deployment reads' }),
  prep_line_export: Object.freeze({ zh: '导出了物料清单(Excel)', en: 'Exported the materials list (Excel)' }),
  project_directory_read: Object.freeze({ zh: '打开了项目清单', en: 'Opened the project list' }),
  handoff_advance: Object.freeze({ zh: '通知了下一步', en: 'Advanced the handoff to the next step' }),
  project_board_read: Object.freeze({ zh: '打开了一个项目的备料页', en: "Opened a project's 备料 page" }),
  // 一个项目一张备料表 (migration 088; ADR adr-stock-prep-project-sheets-20261008 §1.2). S1 writes
  // the first and the fourth; S3 / S4 write the rest, listed now so the vocabulary and this table
  // move together exactly once.
  project_target_create: Object.freeze({ zh: '为一个项目建了备料表', en: 'Created the 备料 sheet for a project' }),
  project_target_archive: Object.freeze({ zh: '归档了一个项目的备料表', en: "Archived a project's 备料 sheet" }),
  project_target_restore: Object.freeze({ zh: '恢复了一个项目已归档的备料表', en: "Restored a project's archived 备料 sheet" }),
  project_target_grant: Object.freeze({ zh: '给备料角色授了一个项目备料表的写权限', en: "Granted the 备料 roles write access to a project's sheet" }),
  project_fields_update: Object.freeze({ zh: '改了一个项目的项目级信息', en: "Updated a project's project-level fields" }),
  project_overview_refresh: Object.freeze({ zh: '刷新了项目总览表', en: 'Refreshed the project overview sheet' }),
  // 备料分批拉取第一期 step 3 PR B (migration 101; register R-53 / R-54): the pilot enablement of one project sheet.
  project_pilot_enable: Object.freeze({ zh: '为一个项目的备料表启用了分批拉取试点', en: "Enabled the batch-refresh pilot on a project's 备料 sheet" }),
  project_delete: Object.freeze({ zh: '删除了项目及全部备料数据', en: 'Deleted the project and all its stock-preparation data' }),
})

// R68 (#6414 / #6454 follow-up): ONE action, two meanings. The options-sync REPAIR leg
// (`POST …/options/sync` with `projectNo`, http-routes.cjs `repairProjectSheetContractOptions`) writes its
// row under 088's `project_target_create` — a new action would need a new CHECK-constraint migration — with
// the closed mode `contract_options_synced` (STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_AUDIT_MODE); the
// same row carries the #6454 PLM-column lock counts, there is no separate lock mode. Read by action alone it
// said 「为一个项目建了备料表」 for a repair. So a row's sentence is chosen by (action, mode): an entry here
// wins, anything else — the create modes `sheet_created` / `sheet_adopted` / `customer_pack_installed`, a
// null or unknown mode, the action-only filter list — keeps the action's line above. Keyed by action, so
// the 词表 mirror (`STOCK_PREP_AUDIT_ACTION_PLAIN` keys = the store's actions) is untouched.
export const STOCK_PREP_AUDIT_ACTION_MODE_PLAIN: Record<string, Record<string, StockPrepPlainText>> = Object.freeze({
  project_target_create: Object.freeze({
    shared_recreated: Object.freeze({
      zh: '在共享备料表中重建了同号项目', en: 'Recreated the project number in the shared preparation sheet',
    }),
    contract_options_synced: Object.freeze({
      zh: '修补了一个项目的备料表（补齐选项 / 加锁 PLM 列）',
      en: "Repaired a project's stock-preparation sheet (filled in option lists / locked PLM columns)",
    }),
  }),
  // 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4; register R-68): the per-sheet switch writes its row
  // under 088's `project_fields_update` — the switch is a project-level setting of the sheet, and a new action would
  // need a new CHECK-constraint migration — with one closed mode per value it was SET to
  // (http-routes.cjs STOCK_PREPARATION_MANUAL_ROWS_AUDIT_MODES). Read by action alone it said 「改了一个项目的项目级信息」;
  // the S3 mode `updated` (负责人 / 备注 / 计划完成) keeps that line.
  project_fields_update: Object.freeze({
    material_change_rules: Object.freeze({
      zh: '更改了这张备料表的物料变更预览规则',
      en: 'Changed the material change preview rules for this preparation sheet',
    }),
    // 公共方案库: the library's four writes (no project) and the copy of one plan into a sheet.
    material_rule_plan_created: Object.freeze({ zh: '新建了一个公共规则方案', en: 'Created a shared rule plan' }),
    material_rule_plan_updated: Object.freeze({ zh: '修改了一个公共规则方案', en: 'Edited a shared rule plan' }),
    material_rule_plan_retired: Object.freeze({ zh: '停用了一个公共规则方案', en: 'Retired a shared rule plan' }),
    material_rule_plan_restored: Object.freeze({ zh: '恢复了一个公共规则方案', en: 'Restored a shared rule plan' }),
    material_rule_plan_applied: Object.freeze({
      zh: '把一个公共规则方案应用到了这张备料表',
      en: 'Applied a shared rule plan to this preparation sheet',
    }),
    manual_unnumbered_parents: Object.freeze({
      zh: '更改了这张备料表的无图号父组件设置',
      en: 'Changed the setting for parent components without drawing numbers on this preparation sheet',
    }),
    manual_rows_allowed: Object.freeze({
      zh: '为一个项目的备料表打开了「允许人工补充行」',
      en: "Allowed manual supplementary rows on a project's stock-preparation sheet",
    }),
    manual_rows_disabled: Object.freeze({
      zh: '为一个项目的备料表关闭了「允许人工补充行」',
      en: "Turned off manual supplementary rows on a project's stock-preparation sheet",
    }),
    default_warehouse_updated: Object.freeze({
      zh: '修改了默认发料仓库',
      en: 'Changed the default issuing warehouse',
    }),
    // 批次标识 BI-7 (R-65; ruling C8): the pull-batch settings write under the same 088 action with the store's two
    // closed modes (stock-preparation-pull-batch-store.cjs PULL_BATCH_STORE_AUDIT.modes).
    pull_batch_settings_tenant_updated: Object.freeze({
      zh: '改了批次标识的默认设置',
      en: 'Changed the pull-batch default settings',
    }),
    pull_batch_settings_sheet_updated: Object.freeze({
      zh: '改了一个项目表的批次标识设置',
      en: "Changed one project sheet's pull-batch settings",
    }),
  }),
})

export function stockPrepAuditActionPlain(action: string, mode?: string | null): StockPrepPlainText | null {
  const byMode = lookup(STOCK_PREP_AUDIT_ACTION_MODE_PLAIN, action)
  return (byMode ? lookup(byMode, mode) : null) ?? lookup(STOCK_PREP_AUDIT_ACTION_PLAIN, action)
}

// ---------------------------------------------------------------------------
// 一个项目一张备料表 — the project-sheet words (ADR adr-stock-prep-project-sheets-20261008 §4
// 「文案」 and §7; S2, register R-36)
// ---------------------------------------------------------------------------

/**
 * Every sentence the project-sheet flow says, in one table: the three states, the create / re-pull /
 * archive / restore confirmations, 「请联系拉取人员」, and the cancelled / result lines. Keys are
 * front-end ids (nothing server-side emits them), so the table is exhaustive by construction.
 *
 * TWO WORDING RULES the ADR fixes, and why they matter:
 *   * the re-pull is NOT called 「覆盖」 anywhere: it is the existing idempotent re-pull — PLM columns
 *     update, the columns people filled are kept, rows PLM deleted are marked inactive. It never
 *     clears the sheet, and a word that says it does would make a puller hesitate over a safe action.
 *   * there is no 「撤销新建」: a sheet created and then not pulled into stays (「还没拉过」); a
 *     puller archives an empty sheet nobody needs (S4). The cancel lines say so.
 *
 * VALUES-FREE like the rest of this file: the project number the operator typed is shown by the
 * panel next to these sentences, never baked into them.
 */
export const STOCK_PREP_PROJECT_TARGET_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  status_absent: Object.freeze({
    zh: '这个项目还没有自己的备料表。',
    en: 'This project does not have its own stock-preparation sheet yet.',
  }),
  status_active: Object.freeze({
    zh: '这个项目有自己的备料表。',
    en: 'This project has its own stock-preparation sheet.',
  }),
  status_archived: Object.freeze({
    zh: '这个项目的备料表已归档:不能再拉取、确认裁决或通知下一步;表里仍可以打开和照常填写。',
    en: 'This project’s stock-preparation sheet is archived: it can no longer be pulled into, and its decisions and handoff are paused; it can still be opened and filled in as usual.',
  }),
  absent_can_create: Object.freeze({
    zh: '首次拉取会先查询 PLM，找到可拉取的物料后自动建表。写入明细前会请您确认。',
    en: 'The first pull checks PLM and creates the sheet only when materials are found. You can review the rows before writing.',
  }),
  contact_puller_create: Object.freeze({
    zh: '这个项目还没建表,请联系拉取人员。',
    en: 'This project has no sheet yet — please contact a pull operator (拉取人员).',
  }),
  contact_puller_restore: Object.freeze({
    zh: '要继续拉取,请联系拉取人员恢复这张表。',
    en: 'To pull into it again, please contact a pull operator (拉取人员) to restore it.',
  }),
  // S4 (R-38): the restore entry exists now — 「恢复这张表」 on this line and 「恢复并重新拉取」 in the pull
  // panel, both for a pull operator only.
  restore_pending: Object.freeze({
    zh: '您可以恢复这张表,恢复后可以重新拉取、确认裁决和通知下一步;在那之前表里也照样可以打开和填写。',
    en: 'You can restore this sheet; after that it can be pulled into again and its decisions and handoff resume. Until then it can still be opened and filled in.',
  }),
  cancelled_recreate_shared: Object.freeze({
    zh: '已取消重建。项目号仍处于删除状态。', en: 'Recreation was cancelled. The project number is still deleted.',
  }),
  shared_recreation_unavailable: Object.freeze({
    zh: '无法确认该项目号的重建状态。此次手动拉取已停止。',
    en: 'The recreation status could not be verified. This manual pull has stopped.',
    zhNext: '请核对项目号和当前租户，再从 PLM 拉取。',
    enNext: 'Check the project number and current tenant, then pull from PLM again.',
  }),
  confirm_repull: Object.freeze({
    zh: '重新拉取只更新从 PLM 来的列,您填的列保留,PLM 已删掉的行会标成无效。',
    en: 'Pulling again only updates the columns that come from PLM: the columns people filled are kept, and rows PLM has deleted are marked inactive.',
    zhNext: '表不会被清空;同一份数据再拉一次不会重复写。',
    enNext: 'The sheet is never cleared, and pulling the same data again writes nothing twice.',
  }),
  confirm_repull_action: Object.freeze({ zh: '确认重新拉取', en: 'Pull again' }),
  confirm_repull_cancel: Object.freeze({ zh: '先不拉', en: 'Not now' }),
  cancelled_repull: Object.freeze({
    zh: '没有重新拉取,表里什么都没有改动。',
    en: 'Nothing was pulled, and nothing in the sheet changed.',
  }),
  confirm_write_action: Object.freeze({ zh: '确认写入', en: 'Write it' }),
  confirm_write_cancel: Object.freeze({ zh: '先不写', en: 'Not now' }),
  confirm_archive: Object.freeze({
    zh: '归档后这张表和里面的数据都还在,有表权限的人仍可以打开和照常填写;只是不能再拉取、确认裁决或通知下一步。拉取人员可以随时恢复。',
    en: 'After archiving, the sheet and its data stay and anyone with access can still open it and fill it in; it just can no longer be pulled into, and its decisions and handoff are paused. A pull operator can restore it at any time.',
  }),
  confirm_restore: Object.freeze({
    zh: '恢复后可以重新拉取、确认裁决和通知下一步;不会新建第二张表。',
    en: 'After restoring, the sheet can be pulled into again and its decisions and handoff resume; no second sheet is created.',
  }),
  remove_vs_archive: Object.freeze({
    zh: '「从列表移除」只在这台电脑上、不删数据;「归档项目」由拉取人员操作,可以恢复。',
    en: '"Remove from list" only affects this computer and deletes nothing; "Archive project" is a pull operator’s action and can be undone.',
  }),
  // S4 (ADR §6, register R-38) — the archive / restore controls and their typed confirmation. The
  // operator types the project number shown on the page; nothing is sent until it matches, and the
  // server checks it again.
  archive_action: Object.freeze({ zh: '归档项目', en: 'Archive project' }),
  restore_action: Object.freeze({ zh: '恢复这张表', en: 'Restore this sheet' }),
  restore_and_repull_action: Object.freeze({ zh: '恢复并重新拉取', en: 'Restore and pull again' }),
  restored_target_unverified: Object.freeze({
    zh: '恢复已完成，但无法确认当前备料表仍是刚恢复的那张表，未重新拉取。',
    en: 'The restore completed. We could not verify that this is still the same sheet, so the pull did not start.',
    zhNext: '请重新打开项目，核对备料表后再拉取。',
    enNext: 'Reopen the project and check the sheet before pulling again.',
  }),
  confirm_type_project_no: Object.freeze({
    zh: '请输入项目号确认:',
    en: 'Type the project number to confirm:',
  }),
  confirm_archive_action: Object.freeze({ zh: '确认归档', en: 'Archive it' }),
  confirm_restore_action: Object.freeze({ zh: '确认恢复', en: 'Restore it' }),
  confirm_lifecycle_cancel: Object.freeze({ zh: '先不改', en: 'Not now' }),
  archived_done: Object.freeze({
    zh: '已归档:表和里面的数据都还在,仍可以打开和照常填写;要再拉取、确认裁决或通知下一步,请先恢复。',
    en: 'Archived: the sheet and its data are all still there and can still be opened and filled in. To pull, decide or hand off again, restore it first.',
  }),
  restored_done: Object.freeze({
    zh: '已恢复:可以重新拉取、确认裁决和通知下一步,用的还是原来那张表。',
    en: 'Restored: it can be pulled into again and its decisions and handoff resume — it is the same sheet as before.',
  }),
  // S2 fix round 1 (refuter #5): the state read failed for a reason other than "switch off". The flow
  // STOPS — it never falls back to the old run on a guess — and offers to read again.
  probe_failed: Object.freeze({
    zh: '没能读到这个项目的备料表状态,这次没有拉取,什么都没有改动。',
    en: 'This project’s stock-preparation sheet state could not be read, so nothing was pulled and nothing changed.',
    // No button name: the home page shows this too and has no 「重试」.
    zhNext: '请再试一次;一直这样就把报错代码给管理员。',
    enNext: 'Try again; if it keeps happening, give an administrator the error code.',
  }),
  /** The create's answer never came, or it was EXISTS, and a second look found no sheet (yet). */
  create_unconfirmed: Object.freeze({
    zh: '没能确认建表是否完成,这个项目的备料表可能已经建好;这次没有拉取数据。',
    en: 'It could not be confirmed whether the sheet was created, so this project’s sheet may already exist; no data was pulled this time.',
    zhNext: '请过几分钟再拉取一次;不会建出第二张表。',
    enNext: 'Pull again in a few minutes; a second sheet is never created.',
  }),
  retry_action: Object.freeze({ zh: '重试', en: 'Try again' }),
  // S2 fix round 1 (refuter #1): the project sheet lacks the customer's extension columns. A puller
  // repairs it in place — the create route's replay re-installs the pack — and the pull runs again.
  repair_action: Object.freeze({ zh: '修复项目表（重装客户包）', en: 'Repair the project sheet (re-install the customer pack)' }),
  repair_contact_puller: Object.freeze({
    zh: '这个项目的备料表缺了客户的扩展列,请联系拉取人员修复。',
    en: 'This project’s stock-preparation sheet is missing the customer’s extension columns — please contact a pull operator (拉取人员) to repair it.',
  }),
  open_action: Object.freeze({ zh: '直接打开', en: 'Open it' }),
  open_archived_action: Object.freeze({ zh: '打开(已归档)', en: 'Open (archived)' }),
  home_one_sheet_per_project: Object.freeze({
    zh: '每个项目一张备料表。',
    en: 'One stock-preparation sheet per project.',
    zhNext: '首次拉取时先查 PLM，找到可拉取的物料后自动建表。核对预览后再确认写入。',
    enNext: 'The first pull checks PLM for materials before creating the sheet. Review the preview before writing.',
  }),
  // 备料分批拉取第一期 step 3 PR B (register R-53 / R-54) — the pilot line on 项目备料页 (ADMIN only). The
  // enable is SET-ONCE: no sentence here offers a way back, because there is none in the product (a mistaken
  // enable is an owner-approved runbook operation).
  pilot_status_enabled: Object.freeze({
    zh: '这张备料表已启用分批拉取试点:只走小车道,大 BOM 后台通道会被拒绝,通用网格导出(整表、选中行、CSV、Excel)已关闭。',
    en: 'This sheet is in the batch-refresh pilot: small lane only, the background large-BOM channel is refused, and generic grid export (whole sheet, selected rows, CSV, Excel) is closed.',
  }),
  pilot_status_ready: Object.freeze({
    zh: '这张备料表还没有启用分批拉取试点;启用条件已全部满足。',
    en: 'This sheet is not in the batch-refresh pilot yet; every readiness condition is met.',
  }),
  pilot_status_not_enabled: Object.freeze({
    zh: '这张备料表还没有启用分批拉取试点。',
    en: 'This sheet is not in the batch-refresh pilot yet.',
  }),
  pilot_not_ready: Object.freeze({
    zh: '以下启用条件尚未满足,或暂时无法核对:',
    en: 'These readiness conditions are not met, or could not be checked:',
  }),
  pilot_enable_action: Object.freeze({ zh: '启用分批拉取试点', en: 'Enable the batch-refresh pilot' }),
  pilot_confirm_enable: Object.freeze({
    zh: '启用后不能撤销:这个项目只走小车道,大 BOM 后台作业(包括已批准的)会被拒绝,通用网格导出会关闭,本表也不能再推送到宜搭。项目页的「导出物料清单(Excel)」仍保留,但要在启用后重新拉取并核对完成、没有待处理的变更时才能导出。请输入项目号确认。',
    en: 'Enabling cannot be undone: this project takes the small lane only, background large-BOM jobs (approved ones included) are refused, generic grid export closes, and this sheet can no longer be pushed to Yida. Export materials (Excel) on the project page stays, but works only after a new pull has been checked and nothing is left to handle. Type the project number to confirm.',
  }),
  pilot_confirm_enable_action: Object.freeze({ zh: '确认启用试点', en: 'Enable the pilot' }),
  pilot_confirm_enable_cancel: Object.freeze({ zh: '先不启用', en: 'Not now' }),
  pilot_enabled_done: Object.freeze({
    zh: '试点已启用;通用网格导出已关闭。',
    en: 'The pilot is enabled; generic grid export is closed.',
  }),
  pilot_already_enabled: Object.freeze({
    zh: '试点此前已经启用;这次只补齐了导出关闭,没有新的审计记录。',
    en: 'The pilot was already enabled; this request only re-applied the export closure and wrote no new audit row.',
  }),
  pilot_not_permitted: Object.freeze({
    zh: '只有备料管理员可以启用试点。',
    en: 'Only a stock-prep administrator can enable the pilot.',
  }),
})

/**
 * The pilot's readiness conditions, keyed by the server's closed check ids (`PILOT_READINESS_CHECK_IDS`,
 * stock-preparation-pilot-readiness.cjs). Each sentence states the condition as it reads when MET. A check also fails
 * when its fact could not be read, so the line above the list says 「尚未满足,或暂时无法核对」.
 */
export const STOCK_PREP_PILOT_CONDITION_PLAIN: Readonly<Record<string, StockPrepPlainEntry>> = Object.freeze({
  registry_row_active: Object.freeze({ zh: '项目登记有效,且指向这张备料表', en: 'The project registration is active and names this sheet' }),
  sheet_present: Object.freeze({ zh: '能找到登记的备料表', en: 'The registered sheet can be found' }),
  target_fields_present: Object.freeze({ zh: '备料表的标准列齐全', en: 'Every standard column is on the sheet' }),
  plm_column_lock: Object.freeze({ zh: 'PLM 维护的列已锁定,不能手工修改', en: 'Columns maintained by PLM are locked against manual edits' }),
  contract_option_sets: Object.freeze({ zh: '下拉列都已配置选项', en: 'Every select column has options' }),
  views_present: Object.freeze({ zh: '备料填写视图和待填写视图都在', en: 'The fill view and the to-fill view both exist' }),
  single_project_on_sheet: Object.freeze({ zh: '表里没有其他项目的有效物料', en: 'The sheet holds no active rows of another project' }),
  no_two_copy_component: Object.freeze({ zh: '没有物料同时出现在顶层和下级(两份)', en: 'No material is present both at the top level and nested' }),
  write_lock_store_readable: Object.freeze({ zh: '写入锁状态可以读取', en: 'The write lock can be read' }),
  write_lock_free: Object.freeze({ zh: '当前没有其他拉取或写入正在进行', en: 'No other pull or write is in progress' }),
  no_open_large_job: Object.freeze({ zh: '没有未结束的大 BOM 后台作业', en: 'No background large-BOM job is still open' }),
  export_closure_port: Object.freeze({ zh: '系统可以关闭这张表的通用导出', en: 'Generic export of this sheet can be closed' }),
  continuation_store_readable: Object.freeze({ zh: '沿用关系记录可以读取', en: 'The continuation records can be read' }),
  refresh_state_store_readable: Object.freeze({ zh: '拉取状态记录可以读取', en: 'The refresh state records can be read' }),
  spec_read_plan_slot: Object.freeze({ zh: '已配置规格列的读取方式,或服务器已声明没有规格列', en: 'How the specification column is read is configured, or the server declares there is none' }),
  pack_columns_installed: Object.freeze({ zh: '客户专用列已全部安装,或服务器已声明不使用客户专用列', en: 'Every customer-specific column is installed, or the server declares that none are used' }),
  no_generic_writer_names_sheet: Object.freeze({ zh: '没有其他集成任务会写入这张表', en: 'No other integration writes to this sheet' }),
  pull_batch_enabled: Object.freeze({ zh: '拉取批次功能已开启', en: 'Pull batches are switched on' }),
  pull_batch_columns_present: Object.freeze({ zh: '「首次批次」「本次拉取」两列都在', en: 'Both pull-batch columns are on the sheet' }),
  pull_batch_columns_locked: Object.freeze({ zh: '两个批次列已锁定,不能手工修改', en: 'Both pull-batch columns are locked against manual edits' }),
  pull_batch_columns_visible: Object.freeze({ zh: '两个批次列在备料视图中可见', en: 'Both pull-batch columns are visible in the sheet views' }),
  pull_batch_ledger_readable: Object.freeze({ zh: '拉取批次记录可以读取', en: 'The pull-batch records can be read' }),
  pull_batch_history_resolved: Object.freeze({ zh: '历史批次已补齐,没有缺口', en: 'Past pull batches are filled in with no gaps' }),
  change_plan_store_readable: Object.freeze({ zh: '内容变更计划记录可以读取', en: 'The change-plan records can be read' }),
  execution_recovery_ready: Object.freeze({ zh: '写入中断后的恢复功能可用', en: 'Recovery after an interrupted write is available' }),
  no_unacknowledged_inactive_root_remnant: Object.freeze({ zh: '停用的顶层重复物料都已处理', en: 'Every inactive duplicate at the top level has been dealt with' }),
  tenant_claim_required: Object.freeze({ zh: '服务器已开启组织身份强制校验', en: 'The server enforces the organization identity check' }),
  no_open_sheet_repair_run: Object.freeze({ zh: '没有未结束的备料表修复', en: 'No repair of this sheet is still open' }),
  continuation_support_version: Object.freeze({ zh: '当前程序版本支持分批拉取', en: 'This build supports batch refresh' }),
})

/** `known: false` — a newer server's id. The caller shows the id itself in the technical details. */
export function stockPrepPilotConditionPlain(id: string): StockPrepPlainEntry & { known: boolean } {
  const entry = lookup(STOCK_PREP_PILOT_CONDITION_PLAIN, id)
  return entry ? { ...entry, known: true } : { zh: '其他启用条件', en: 'Another readiness condition', known: false }
}

export function stockPrepProjectTargetPlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_PROJECT_TARGET_PLAIN, id)
}

// ---------------------------------------------------------------------------
// 人工补充行 B4 — the project sync panel's manual-rows section (ADR adr-stock-prep-manual-rows-20261030 §4 / §5.3 /
// §8 「B4」 3; OQ4, OQ6; register R-68)
// ---------------------------------------------------------------------------

/**
 * Every sentence StockPreparationProjectTargetManualRows.vue says, keyed by front-end ids (nothing server-side emits
 * them). THREE wording rules the ADR fixes:
 *   * the reminder NEVER promises a merge — 「永远不自动合并」 (OQ4): it says the system does not merge and leaves the
 *     decision to the reader;
 *   * the unbound-row guidance is the ADR §8 「B4」 3 text: rows with a creator may be deleted; rows without one need
 *     their key changed BEFORE the lock is completed; after the lock only an approved database operation remains;
 *   * turning the switch off stops 新增 and 复制为新行 ONLY — existing manual rows stay editable and deletable (§4
 *     「关闭的含义」).
 * VALUES-FREE: counts and record handles are rendered by the panel beside these sentences, never baked into them
 * (the count-bearing builders below put only a number in).
 */
export const STOCK_PREP_MANUAL_ROWS_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  title: Object.freeze({ zh: '人工补充行', en: 'Manual supplementary rows' }),
  status_allowed_default: Object.freeze({
    zh: '「允许人工补充行」:已允许(默认)。',
    en: '“Allow manual supplementary rows”: allowed (the default).',
  }),
  status_allowed: Object.freeze({ zh: '「允许人工补充行」:已允许。', en: '“Allow manual supplementary rows”: allowed.' }),
  status_disabled: Object.freeze({ zh: '「允许人工补充行」:已关闭。', en: '“Allow manual supplementary rows”: turned off.' }),
  meaning: Object.freeze({
    zh: '允许时,有权限的人可以在这张项目表上「新增人工补充行」和「复制为新行」;关闭后这两个入口不再出现,已有的人工补充行照旧可以修改、删除。',
    en: 'While allowed, people with access can “Add a manual supplementary row” and “Copy as a new row” on this project sheet; turned off, those two entries disappear, and existing manual supplementary rows can still be edited and deleted.',
  }),
  lock_missing: Object.freeze({
    zh: '这张表的 PLM 列锁还没有补齐:补锁之前,即使开关是允许,也不能新增人工补充行。',
    en: 'This sheet’s PLM column lock is not complete yet: until it is, no manual supplementary row can be added, even while the switch says allowed.',
    zhNext: '请联系管理员修复本表(补锁)。',
    enNext: 'Ask an administrator to repair this sheet (complete the lock).',
  }),
  key_column_missing: Object.freeze({
    zh: '这张表缺少唯一键列,没法设置这个开关。',
    en: 'This sheet has no unique-key column, so this switch cannot be set.',
    zhNext: '请联系管理员核对本表的结构。',
    enNext: 'Ask an administrator to check this sheet’s structure.',
  }),
  archived: Object.freeze({
    zh: '这个项目的备料表已归档,不能修改这个开关。',
    en: 'This project’s stock-preparation sheet is archived, so this switch cannot be changed.',
    zhNext: '请拉取人员先恢复这张表。',
    enNext: 'Ask a pull operator to restore the sheet first.',
  }),
  action_disable: Object.freeze({ zh: '关闭人工补充行', en: 'Turn off manual supplementary rows' }),
  action_allow: Object.freeze({ zh: '允许人工补充行', en: 'Allow manual supplementary rows' }),
  confirm_disable: Object.freeze({
    zh: '关闭后,这张表不能再新增人工补充行,也不能「复制为新行」;已有的人工补充行不受影响。',
    en: 'Once turned off, no manual supplementary row can be added to this sheet and “Copy as a new row” is gone; existing manual supplementary rows are not affected.',
  }),
  confirm_allow: Object.freeze({
    zh: '打开后,有权限的人可以在这张表上新增人工补充行和「复制为新行」。',
    en: 'Once allowed, people with access can add manual supplementary rows to this sheet and “Copy as a new row”.',
  }),
  confirm_action: Object.freeze({ zh: '确认修改', en: 'Confirm the change' }),
  confirm_cancel: Object.freeze({ zh: '取消', en: 'Cancel' }),
  result_disabled: Object.freeze({ zh: '已关闭「允许人工补充行」。', en: 'Manual supplementary rows are now turned off.' }),
  result_allowed: Object.freeze({ zh: '已允许人工补充行。', en: 'Manual supplementary rows are now allowed.' }),
  result_unchanged: Object.freeze({ zh: '开关本来就是这个状态,没有改动。', en: 'The switch was already in that state; nothing changed.' }),
  result_mismatch: Object.freeze({
    zh: '输入的项目号和这个项目对不上,没有修改。',
    en: 'The typed project number does not match this project, so nothing was changed.',
    zhNext: '请照页面上显示的项目号原样再输入一次(字母大小写也要一致)。',
    enNext: 'Type the project number exactly as shown (letter case included) and try again.',
  }),
  result_parents_allowed: Object.freeze({ zh: '本表允许先建父组件，之后再补录图号。', en: 'Parents on this sheet can receive a drawing number later.' }),
  result_parents_disabled: Object.freeze({ zh: '本表新建父组件须填写图号。', en: 'New parents on this sheet require a drawing number.' }),
  result_not_permitted: Object.freeze({
    zh: '只有备料主管理员(或平台管理员)可以修改这个开关。',
    en: 'Only a stock-prep administrator (or a platform administrator) can change this switch.',
  }),
  last_pull_none: Object.freeze({
    zh: '最近的拉取没有读到人工补充行,也没有需要处理的异常行。',
    en: 'The latest pulls read no manual supplementary row and no anomalous row to handle.',
  }),
  last_pull_unavailable: Object.freeze({
    zh: '最近一次拉取的人工补充行提醒暂时读不到。',
    en: 'The latest pull’s manual-row reminder cannot be read right now.',
    zhNext: '稍后再看;一直这样请联系平台管理员。',
    enNext: 'Look again later; if it keeps happening, ask the platform admin.',
  }),
  reminder_explain: Object.freeze({
    zh: '同一物料:图号相同;人工行没填图号时,名称、规格、材料都相同。系统不会自动合并,请核对后自己决定保留哪一行。',
    en: 'The same material: the same drawing number; or, where the manual row has none, the same name, specification and material. The system never merges them — check and decide yourself which row to keep.',
  }),
  unbound_explain: Object.freeze({
    zh: '这些行的唯一键以 manual: 开头,却不是这张表的人工补充行,拉取不再维护它们。',
    en: 'These rows have a unique key starting with manual: but are not manual supplementary rows of this sheet, so pulls no longer maintain them.',
  }),
  unbound_guidance: Object.freeze({
    zh: '处理办法:有建行人的,可以直接删除;没有建行人的,要在补锁之前把唯一键改掉;补锁之后,只能由负责人批准后做数据库处理。',
    en: 'What to do: rows with a creator can simply be deleted; rows without one need their unique key changed before the lock is completed; once the lock is complete, only a database operation approved by the person in charge remains.',
  }),
  view_rows: Object.freeze({ zh: '查看这些行', en: 'See these rows' }),
  /** For a reader below the PULL tier (B4 fix round 1, OQ4): who sees the reminder here, and who changes the switch. */
  admin_only: Object.freeze({
    zh: '人工补充行的拉取提醒和「允许人工补充行」开关的状态,拉取人员和备料主管理员在这里能看到;只有备料主管理员(或平台管理员)可以修改这个开关。',
    en: 'Pull operators and stock-prep administrators see the manual-row pull reminder and the state of the “Allow manual supplementary rows” switch here; only a stock-prep administrator (or a platform administrator) can change the switch.',
  }),
  /** For a reader who sees the section but does not hold the SET (B4 fix round 1, OQ6; R-11: the reason in words). */
  set_admin_only: Object.freeze({
    zh: '只有备料主管理员(或平台管理员)可以修改这个开关;需要调整请联系备料主管理员。',
    en: 'Only a stock-prep administrator (or a platform administrator) can change this switch; to change it, contact a stock-prep administrator.',
  }),
  /**
   * An ADOPTED older sandbox sheet (B4 fix round 1): the host never offers manual rows on it, so the switch would change
   * nothing and is not offered; every manual:-prefixed row a pull meets there is an unbound row.
   */
  not_supported: Object.freeze({
    zh: '这张表是早先接管过来的旧备料表,系统在它上面不提供人工补充行,所以这里没有「允许人工补充行」开关。',
    en: 'This is an older stock-prep sheet that was taken over; manual supplementary rows are not offered on it, so there is no “Allow manual supplementary rows” switch here.',
    zhNext: '如果这个项目需要人工补充行,请联系负责人决定是否改用新的项目备料表。',
    enNext: 'If this project needs manual supplementary rows, ask the owner whether to move it to a new project sheet.',
  }),
  read_failed: Object.freeze({
    zh: '人工补充行的设置暂时读不到。',
    en: 'The manual supplementary rows settings cannot be read right now.',
  }),
})

export function stockPrepManualRowsPlain(id: string): StockPrepPlainEntry {
  return lookup(STOCK_PREP_MANUAL_ROWS_PLAIN, id) ?? { zh: id, en: id }
}

/** 「月-日 时:分」 in the reader's local time; null when the stamp is not a time. */
function manualRowsClockText(iso: string | null): string | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

/** The reminder's first line: when the last pull ran and how many manual rows it read. Counts only. */
export function stockPrepManualRowsCountText(lastPull: { at: string | null; mode: 'dry_run' | 'apply' | null; rowCount: number | null }): StockPrepPlainText {
  const clock = manualRowsClockText(lastPull.at)
  const count = lastPull.rowCount ?? 0
  const kindZh = lastPull.mode === 'apply' ? '写入' : '试算'
  const kindEn = lastPull.mode === 'apply' ? 'write' : 'preview'
  return {
    zh: clock ? `最近一次拉取(${kindZh},${clock})时,这张表有 ${count} 行人工补充行。` : `最近一次拉取时,这张表有 ${count} 行人工补充行。`,
    en: clock ? `At the latest pull (${kindEn}, ${clock}) this sheet had ${count} manual supplementary row(s).` : `At the latest pull this sheet had ${count} manual supplementary row(s).`,
  }
}

/** 「其中 N 行和 PLM 本次新增的行是同一物料」 — the OQ4 reminder's count. */
export function stockPrepManualRowsMatchedText(count: number): StockPrepPlainText {
  return {
    zh: `其中 ${count} 行和 PLM 这次新增的行是同一物料。`,
    en: `${count} of them match a row PLM newly added in that pull.`,
  }
}

/** 「另有 N 行以 manual: 开头但不是本表的人工补充行」 — the unbound prefix rows' count (ADR §2.4). */
export function stockPrepManualRowsUnboundText(count: number): StockPrepPlainText {
  return {
    zh: `另有 ${count} 行的唯一键以 manual: 开头,但不是这张表的人工补充行。`,
    en: `${count} more row(s) have a unique key starting with manual: but are not manual supplementary rows of this sheet.`,
  }
}

/**
 * 行数句式 (ADR §7): 「共 N 行(有效 M 行)」, or 「超过 N 行」 when the server's count stopped at its bound
 * (`rowCountBounded`). `null` when the server could not count (the sentence would be a guess).
 */
export function stockPrepProjectTargetRowCountText(input: {
  rowCount: number | null
  activeRowCount: number | null
  rowCountBounded: boolean | null
}): StockPrepPlainText | null {
  const total = input.rowCount
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null
  if (input.rowCountBounded === true) {
    return { zh: `表里现在超过 ${total} 行`, en: `The sheet now has more than ${total} rows` }
  }
  const active = input.activeRowCount
  if (typeof active === 'number' && Number.isFinite(active) && active >= 0 && active !== total) {
    return { zh: `表里现在共 ${total} 行(有效 ${active} 行)`, en: `The sheet now has ${total} rows (${active} active)` }
  }
  return { zh: `表里现在共 ${total} 行`, en: `The sheet now has ${total} rows` }
}

/** The preview's one sentence (ADR §4: 「预览『将写入 N 行』」), from the plan's own counts. */
export function stockPrepProjectTargetWritePreviewText(planned: {
  add: number
  update: number
  inactive: number
  skip: number
}): StockPrepPlainText {
  const writes = planned.add + planned.update + planned.inactive
  // A skipped row may also be one that was left out on purpose, so nothing is said about what the sheet holds.
  if (writes === 0) return { zh: '这次没有要写入的行。', en: 'There are no rows to write this time.' }
  return {
    zh: `预览:这次将写入 ${writes} 行(新增 ${planned.add}、更新 ${planned.update}、标成无效 ${planned.inactive}),${planned.skip} 行已经是最新的。确认后才会写入。`,
    en: `Preview: this will write ${writes} rows (${planned.add} added, ${planned.update} updated, ${planned.inactive} marked inactive); ${planned.skip} rows are already current. Nothing is written until you confirm.`,
  }
}

/**
 * The write prompt's note about materials written under 「几条都留着」: how many groups, how many rows, and which
 * project's sheet. The answer that lets them be written is given only while this note is on screen.
 */
export function stockPrepKeptDuplicatesPromptText(
  kept: { groupCount: number; rowCount: number }, projectNo: string,
  planned: { add: number; update: number; inactive: number; skip: number },
): StockPrepPlainEntry {
  if (planned.add === 0 && planned.update === 0 && planned.inactive === 0) return {
    zh: `选了「几条都留着」的 ${kept.groupCount} 组物料共 ${kept.rowCount} 行，已在项目 ${projectNo} 的备料表里。`,
    en: `All ${kept.rowCount} rows in the ${kept.groupCount} “keep them all” groups are already in project ${projectNo}’s sheet.`,
  }
  // The preview has totals, not the line numbers of individual groups. Keep the advice conditional
  // and show it only when new lines can occur alongside an existing (even unchanged) row.
  const mayMatchExisting = planned.add > 0 && (planned.update > 0 || planned.skip > 0)
  const matchZh = mayMatchExisting ? '缺少行号时，系统会按数量等信息匹配旧行。如果同时新增了行又改了数量，请先核对已填内容对应哪一行。' : ''
  const matchEn = mayMatchExisting ? 'Without line numbers, the system uses quantities and other details to match existing rows. If lines were added and quantities changed together, check which line each previous entry belongs to before writing. ' : ''
  return {
    zh: `有 ${kept.groupCount} 组物料是按「几条都留着」写入的,共 ${kept.rowCount} 行,会写进项目 ${projectNo} 的备料表。`,
    en: `${kept.groupCount} group(s) of materials are written under “keep them all”: ${kept.rowCount} rows in total, into project ${projectNo}’s preparation sheet.`,
    zhNext: `各行数量分开算，表里已有的行不会重复写。请确认每行都要备料。${matchZh}拿不准就点「先不写」，这次什么都不会写入。`,
    enNext: `Each row keeps its own quantity. Existing rows are not written twice. Make sure every row is needed. ${matchEn}If you are unsure, press “Not now” and nothing will be written.`,
  }
}

/** Under the reason of a held write: renamed parts wait as well, and nobody has to look for them on another page. */
export function stockPrepIdentityChangesWaitText(rowCount: number): StockPrepPlainText {
  return {
    zh: `另外还有 ${rowCount} 行在 PLM 里改了内容,不用去别处找:等别的行不再拦着,拉取时会直接在这里问您。`,
    en: `Another ${rowCount} row(s) changed in PLM. You need not look for them elsewhere: once no other row holds the project, the pull asks you about them here.`,
  }
}

/**
 * The write prompt's note about old rows that nobody can pair with the lines PLM has now: what becomes of them and of what
 * people filled in there.
 */
export function stockPrepReplacedRowsPromptText(changes: { replacedRowCount: number; replacedLineCount: number }): StockPrepPlainEntry {
  const { replacedRowCount: rows, replacedLineCount: lines } = changes
  return {
    zh: `PLM 里有零件的行变了,系统分不清表里的 ${rows} 行现在对应 PLM 的哪一行。`,
    en: `The lines of some parts changed in PLM, and the system cannot tell which PLM line ${rows} row(s) in the sheet belong to now.`,
    zhNext: `确认后,这 ${rows} 行会标成无效,填过的内容还留在里面,要看请换一个能看到无效行的视图;另外新增 ${lines} 行空白的,由人填写的列要重新填。系统不会自己搬填过的内容。拿不准就点「先不写」,这次什么都不会写入。`,
    enNext: `If you confirm, these ${rows} row(s) are marked inactive. What people filled in stays in them; use a view that shows inactive rows to read it. ${lines} new row(s) are added, and the columns that people fill in have to be filled in again there. The system does not move any entry by itself. If you are not sure, press “Not now” and nothing is written this time.`,
  }
}

/** The write prompt's note about parts that kept their place but were renamed in PLM. Rows and columns only. */
export function stockPrepIdentityChangesPromptText(
  changes: { rowCount: number; fields: readonly { fieldId: string; rowCount: number }[]; clearedSpecCount?: number },
): StockPrepPlainEntry {
  const { rowCount, fields, clearedSpecCount = 0 } = changes
  const label = (fieldId: string): StockPrepPlainText => lookup(STOCK_PREP_REFRESH_FIELD_PLAIN, fieldId) ?? { zh: fieldId, en: fieldId }
  // With several rows and columns, not every row changed in every column, so each column gets its own count.
  const everyRow = fields.every((field) => field.rowCount === rowCount)
  return {
    zh: everyRow
      ? `有 ${rowCount} 行在 PLM 里改了${fields.map((field) => label(field.fieldId).zh).join('、')}。`
      : `有 ${rowCount} 行在 PLM 里改了内容:${fields.map((field) => `${label(field.fieldId).zh} ${field.rowCount} 行`).join('、')}(同一行可能改了几处)。`,
    en: everyRow
      ? `${rowCount} row(s) changed in PLM: ${fields.map((field) => label(field.fieldId).en).join(', ')}.`
      : `${rowCount} rows changed in PLM: ${fields.map((field) => `${label(field.fieldId).en} in ${field.rowCount}`).join(', ')} (one row can change in several columns).`,
    zhNext: `确认后按 PLM 的新内容更新这 ${rowCount} 行,由人填写的列保留不变。${clearedSpecCount > 0
      ? `其中 ${clearedSpecCount} 行的「${label('componentSpec').zh}」会清空,因为新名称里没有规格了。` : ''}拿不准就点「先不写」,这次什么都不会写入。`,
    enNext: `If you confirm, these ${rowCount} row(s) are updated with the new PLM content and the columns that people fill in stay as they are. ${clearedSpecCount > 0
      ? `In ${clearedSpecCount} of them “${label('componentSpec').en}” is emptied, because the new name no longer contains one. ` : ''}If you are not sure, press “Not now” and nothing is written this time.`,
  }
}

// ---------------------------------------------------------------------------
// 项目总览表 + 项目级列 (ADR adr-stock-prep-project-sheets-20261008 §5; S3, register R-37)
// ---------------------------------------------------------------------------

/**
 * Every sentence the S3 surfaces say: the three project-level fields on 项目备料页's sheet-state line
 * (labels, 保存, 已保存, the archived read-only line, the per-field 422 lines), the home page's
 * 刷新项目总览 / 打开项目总览 and its 「已归档（N）」 section with the 已归档 tag. Front-end ids only (nothing server-side emits them).
 *
 * TWO RULES. (1) The 422 lines name the FIELD and its rule — never the value the operator typed.
 * (2) S4's fix round 1 holds here too: archiving freezes these three columns (the route answers 409),
 * NOT the grid — the archived lines say the sheet can still be opened and filled in.
 */
export const STOCK_PREP_PROJECT_OVERVIEW_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  fields_title: Object.freeze({ zh: '项目级信息', en: 'Project-level details' }),
  field_responsibleLabel: Object.freeze({ zh: '负责人', en: 'Owner' }),
  field_note: Object.freeze({ zh: '备注', en: 'Note' }),
  field_plannedFinishOn: Object.freeze({ zh: '计划完成', en: 'Planned finish' }),
  fields_hint: Object.freeze({
    zh: '这三项只在这里改,项目总览表里只读显示;不会写进物料行。',
    en: 'These three are edited only here and shown read-only on the project overview; they are never written into the material rows.',
  }),
  fields_save_action: Object.freeze({ zh: '保存', en: 'Save' }),
  fields_saving: Object.freeze({ zh: '正在保存…', en: 'Saving…' }),
  fields_saved: Object.freeze({ zh: '已保存', en: 'Saved' }),
  fields_archived_readonly: Object.freeze({
    zh: '已归档，不能改这三项;表里仍可以打开和照常填写。',
    en: 'Archived — these three cannot be changed; the sheet itself can still be opened and filled in.',
  }),
  fields_archived_refused: Object.freeze({
    zh: '这个项目已归档,负责人、备注、计划完成不能再改,这次什么都没有改动。',
    en: 'This project is archived, so owner, note and planned finish can no longer be changed; nothing changed.',
    zhNext: '表里仍可以打开和照常填写;要改这三项,请拉取人员先恢复这张表。',
    enNext: 'The sheet can still be opened and filled in; to change these three, ask a pull operator to restore it first.',
  }),
  fields_invalid_responsibleLabel: Object.freeze({
    zh: '「负责人」最多 80 个字,这次没有保存。',
    en: '"Owner" is at most 80 characters; nothing was saved.',
  }),
  fields_invalid_note: Object.freeze({
    zh: '「备注」最多 500 个字,这次没有保存。',
    en: '"Note" is at most 500 characters; nothing was saved.',
  }),
  fields_invalid_plannedFinishOn: Object.freeze({
    zh: '「计划完成」要填一个真实的日期(年-月-日),这次没有保存。',
    en: '"Planned finish" must be a real date (year-month-day); nothing was saved.',
  }),
  overview_refresh_action: Object.freeze({ zh: '刷新项目总览', en: 'Refresh the project overview' }),
  // S3 fix round 1 (R6): only a pull operator creates the overview; a refresh inside the cooldown does nothing.
  overview_ensure_action: Object.freeze({ zh: '建立项目总览', en: 'Create the project overview' }),
  overview_ensuring: Object.freeze({ zh: '正在建立…', en: 'Creating…' }),
  overview_ensured: Object.freeze({ zh: '项目总览已建好。', en: 'The project overview is ready.' }),
  overview_absent_hint: Object.freeze({
    zh: '项目总览还没建;拉取人员建第一张项目表时会自动建,也可以由拉取人员点「建立项目总览」。',
    en: 'The project overview has not been created yet; it is created with the first project sheet, or a pull operator can press "Create the project overview".',
  }),
  overview_cooled: Object.freeze({
    zh: '刚刚刷新过,数字已经是最新的;过一会儿再刷新。',
    en: 'It was refreshed a moment ago and the numbers are current; refresh again in a little while.',
  }),
  // S3 follow-ups 2 (item 1): the cooldown after a refresh that could not write every project — never "current".
  overview_cooled_incomplete: Object.freeze({
    zh: '刚才那次刷新有项目没写进去,总览还不是最新的;这次没有再刷新,稍后再点「刷新项目总览」会重做全部项目。',
    en: 'The last refresh could not write every project, so the overview is not current yet; nothing was done this time — press "Refresh the project overview" again a little later to redo every project.',
  }),
  fields_invalid_control: Object.freeze({
    zh: '负责人和备注里不能有换行、制表符这类看不见的控制字符,这次没有保存。',
    en: 'Owner and note cannot contain invisible control characters such as line breaks or tabs; nothing was saved.',
  }),
  overview_refreshing: Object.freeze({ zh: '正在刷新…', en: 'Refreshing…' }),
  overview_open_action: Object.freeze({ zh: '打开项目总览', en: 'Open the project overview' }),
  overview_truncated: Object.freeze({
    zh: '项目太多,这次只刷新到上限。',
    en: 'There are too many projects; this refresh stopped at the limit.',
  }),
  archived_tag: Object.freeze({ zh: '已归档', en: 'Archived' }),
  home_archived_section: Object.freeze({ zh: '已归档', en: 'Archived' }),
})

export function stockPrepProjectOverviewPlain(id: string): StockPrepPlainEntry | null {
  return lookup(STOCK_PREP_PROJECT_OVERVIEW_PLAIN, id)
}

/** 「已归档（N）」 / "Archived (N)" — the home page's collapsed section heading. */
export function stockPrepHomeArchivedHeading(count: number): StockPrepPlainText {
  const base = STOCK_PREP_PROJECT_OVERVIEW_PLAIN.home_archived_section
  return { zh: `${base.zh}（${count}）`, en: `${base.en} (${count})` }
}

/** 「截至 hh:mm」's clock, in the reader's local time. Null when the stamp is not a time. */
export function stockPrepClockText(iso: string): string | null {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  const hh = String(parsed.getHours()).padStart(2, '0')
  const mm = String(parsed.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * The refresh's one result line: 「已刷新 N 个项目（截至 hh:mm）」, plus failed count read attempts and
 * a refresh that stopped at its bound. Failed attempts can later heal; they do not count distinct projects
 * or establish the final numbers' freshness. Counts only.
 */
export function stockPrepProjectOverviewRefreshText(result: {
  projectCount: number
  unreadableCount: number | null
  truncated: boolean
  countsAt: string
}): StockPrepPlainText {
  const clock = stockPrepClockText(result.countsAt)
  let zh = clock ? `已刷新 ${result.projectCount} 个项目（截至 ${clock}）` : `已刷新 ${result.projectCount} 个项目`
  let en = clock ? `Refreshed ${result.projectCount} project(s) (as of ${clock})` : `Refreshed ${result.projectCount} project(s)`
  const unreadable = result.unreadableCount ?? 0
  if (unreadable > 0) {
    zh += `;本次计数读取有 ${unreadable} 次未成功,请查看各项目的「截至」时间`
    en += `; ${unreadable} count read attempt(s) failed; check each project's "as of" time`
  }
  zh += '。'
  en += '.'
  if (result.truncated) {
    zh += STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_truncated.zh
    en += ` ${STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_truncated.en}`
  }
  return { zh, en }
}

/**
 * What a primary audit row may say about WHO. Never a name (F11) — and never a positive claim the
 * comparison could not actually support.
 *
 * The two 「不确定」 lines are not padding. `audit.ts`'s `who` is four-valued because both inputs to
 * the equality check can be absent — `getCurrentUserId()` is a network read that can fail, and the
 * store's append allows a null actor. Folding either absence into 「其他同事」 would make a page
 * whose whole job is attribution assert that someone else did it, on the strength of a read that
 * did not happen. Saying so plainly is the only honest option, and it is cheap: the row's 技术详情
 * already carries whatever the trail does know.
 */
export const STOCK_PREP_AUDIT_ACTOR_SELF: StockPrepPlainText = Object.freeze({ zh: '您', en: 'You' })
export const STOCK_PREP_AUDIT_ACTOR_OTHER: StockPrepPlainText = Object.freeze({ zh: '其他同事', en: 'A colleague' })
export const STOCK_PREP_AUDIT_ACTOR_UNKNOWN_VIEWER: StockPrepPlainText = Object.freeze({
  zh: '不确定是不是您(没读到当前账号)',
  en: "Can't tell whether this was you (your own account could not be read)",
})
export const STOCK_PREP_AUDIT_ACTOR_UNKNOWN_ACTOR: StockPrepPlainText = Object.freeze({
  zh: '这条记录没有留下操作者',
  en: 'This row records no actor',
})

/**
 * The three lines 线框 E calls "全套稿子里唯一一处'不写就会主动生产错误结论'的文案" — R6: without
 * them, "no rows found" reads as "nobody touched this project", which is false in three distinct,
 * independent ways (scope / cap / legacy id). Rendered together, always, never collapsed — see
 * `StockPreparationOpsPanel.vue`'s audit block, which places them as SIBLINGS of every search-result
 * branch rather than inside any one of them.
 */
export const STOCK_PREP_AUDIT_CAVEAT_SCOPE: StockPrepPlainText = Object.freeze({
  zh: '按项目号查关联的审计记录。确认、对账、导出、通知下一步和项目删除可以按动作筛选。查不到审计时，仍可能有过操作。试算和拉取写入请查运行记录。',
  en: 'Look up audit entries by project number. You can filter by confirmation, reconciliation, export, handoff, and project deletion. A project may have activity even when this search returns no audit entries. For trial runs and pull writes, check the run records.',
})
export const STOCK_PREP_AUDIT_CAVEAT_LIMIT: StockPrepPlainText = Object.freeze({
  zh: '只看了最近 100 条(最多 500,没有翻页)。项目多的时候,更早的动作会落在范围之外。',
  en: 'Only the most recent 100 rows are read (500 at most, no paging). On a busy tenant an earlier action can fall outside that window.',
})
export const STOCK_PREP_AUDIT_CAVEAT_LEGACY: StockPrepPlainText = Object.freeze({
  zh: '旧版本写下的记录用的是内部编号、不是项目号,按项目号查不到。',
  en: 'Rows written by an older version used an internal id instead of a project number, so a project-number search will not find them.',
})

/** The empty state's own sentence — never "no data", because that reads as "nothing happened". */
export const STOCK_PREP_AUDIT_EMPTY: StockPrepPlainEntry = Object.freeze({
  zh: '这个项目号在最近的记录里没有出现。',
  en: 'That project number does not appear in the recent trail.',
  zhNext: '这不等于没有人动过这个项目 —— 见下面的说明。',
  enNext: 'That does not mean nobody touched this project — see the notes below.',
})

/** The audit route's own gate (`requireAccess(req, 'admin')`) in one sentence. */
export const STOCK_PREP_AUDIT_FORBIDDEN: StockPrepPlainText = Object.freeze({
  zh: '这一格看不了:需要平台管理员。',
  en: 'This tile cannot be read here: needs a platform administrator.',
})

// ---------------------------------------------------------------------------
// 「记录与排查」健康六格 — the honest third/fourth states G4 requires: 未检查 is neither green nor
// red, and 未接入监控 is never allowed to render green (R5/F5: the scheduled task can be stopped for
// days and a page that shows green anyway is lying).
// ---------------------------------------------------------------------------

export const STOCK_PREP_OPS_CELL_UNCHECKED: StockPrepPlainText = Object.freeze({ zh: '未检查', en: 'Not checked yet' })

/**
 * §4.4's `? 看不到` mark. A THIRD neutral badge beside 未检查 and 未接入监控, because the three mean
 * different things and the table gives each its own token: 未检查 is `--ms-color-info` ("nobody has
 * asked yet"), `? 看不到` is `--ms-text-3` + a sentence ("we asked and are not allowed to know"), and
 * 未接入监控 is `--ms-text-3` ("nothing in this application can know"). None of the three may borrow
 * success/danger (G4).
 */
export const STOCK_PREP_OPS_CELL_UNKNOWN_BADGE: StockPrepPlainText = Object.freeze({ zh: '? 看不到', en: '? Cannot see' })

/**
 * The FIRST half of §6.2 P1-5's 「这一格看不了 + 谁能看」. It is a prefix rather than a whole
 * sentence so that both halves are always emitted together: the 403 wording used to say only the
 * second half ("需要平台管理员"), which in a six-tile grid reads as a fact about the DEPLOYMENT
 * ("this thing needs an admin") rather than about the READER ("you can't see it"), and the audit
 * block one section below already said both halves — same meaning, two different sentences.
 */
export const STOCK_PREP_OPS_CELL_LOCKED_PREFIX: StockPrepPlainText = Object.freeze({
  zh: '这一格看不了:',
  en: 'This tile cannot be read here: ',
})

export const STOCK_PREP_OPS_CELL_UNAVAILABLE: StockPrepPlainText = Object.freeze({
  zh: '这一格暂时看不了,请稍后再试。',
  en: 'This tile cannot be read right now — try again shortly.',
})

/**
 * A PERMANENT refusal, kept apart from the transient one above. A 400/422 is a statement about this
 * deployment's configuration, and "请稍后再试" is false advice for it — retrying at any hour returns
 * the same 422. The most likely producer is a customer pack whose declared `targetObjectId` is
 * neither the canonical target nor inside the sandbox namespace.
 */
export const STOCK_PREP_OPS_CELL_MISCONFIGURED: StockPrepPlainText = Object.freeze({
  zh: '这一格读不了:这套部署的目标表配置不对(重试也不会变)。请平台管理员核对客户列包声明的目标表。',
  en: 'This tile cannot be read: this deployment\'s target-table configuration is wrong (retrying will not change it). A platform administrator should check the target table the customer pack declares.',
})

export const STOCK_PREP_OPS_NEEDS_ADMIN: StockPrepPlainText = Object.freeze({ zh: '需要平台管理员', en: 'Needs a platform administrator' })

export const STOCK_PREP_OPS_NEEDS_INTEGRATION_READ: StockPrepPlainText = Object.freeze({
  zh: '需要对接读取权限或平台管理员',
  en: 'Needs integration read access or a platform administrator',
})

/**
 * The scheduled dry-run task's own row (P12 / D7). `owner` has not yet decided whether it may report
 * back (N5, P2), so THIS deployment cannot see whether it is alive — the sentence must stay exactly
 * this, not a colour, until that decision lands.
 */
export const STOCK_PREP_OPS_SCHEDULED_TASK_UNMONITORED: StockPrepPlainEntry = Object.freeze({
  zh: '未接入监控',
  en: 'Not wired into monitoring',
  zhNext: '这项在服务器的任务计划程序里,页面读不到它的运行结果。',
  enNext: "This runs in the server's own task scheduler; the page cannot read its result.",
})

/**
 * 建表/装包 names WHICH table it inspected. A pack that declares no `targetObjectId` normalizes to
 * the production canonical table server-side (`normalizePackTargetObjectId`), so "沙箱表已就绪" was
 * simply the wrong noun on every production deployment — and the two readiness routes answer about
 * two different tables, which a single 「已就绪」 could not distinguish.
 */
export const STOCK_PREP_OPS_TARGET_CANONICAL_READY: StockPrepPlainText = Object.freeze({ zh: '生产主表已就绪', en: 'Production main table ready' })
export const STOCK_PREP_OPS_TARGET_CANONICAL_NOT_READY: StockPrepPlainText = Object.freeze({ zh: '生产主表还没就绪', en: 'Production main table not ready' })
export const STOCK_PREP_OPS_TARGET_SANDBOX_READY: StockPrepPlainText = Object.freeze({ zh: '沙箱表已就绪', en: 'Sandbox table ready' })
export const STOCK_PREP_OPS_TARGET_SANDBOX_NOT_READY: StockPrepPlainText = Object.freeze({ zh: '沙箱表还没就绪', en: 'Sandbox table not ready' })

/**
 * The 建表/装包 tile's PARTIAL failure line. Two of its three reads can succeed while the readiness
 * one fails, and the tile then still has real information to show — so it shows it, and says plainly
 * which half is missing rather than silently rendering one sentence short. Without this the tile
 * stayed `data-cell-status="ready"` and simply omitted the readiness clause, which is the one
 * failure §6.2 P1-5 names by hand: 「每个失败格子渲染『这一格看不了 + 谁能看』」.
 */
export const STOCK_PREP_OPS_TARGET_READINESS_UNREADABLE: StockPrepPlainText = Object.freeze({
  zh: '表就绪度这一半没读到',
  en: 'the table-readiness half could not be read',
})

// ---------------------------------------------------------------------------
// 批次标识 BI-7 — THE PULL-BATCH SETTINGS PANEL of 数据来源与体检 (design §5.5 / §7.1 / §10.3 / §11; rulings C2 / C6 /
// C10; register R-65)
// ---------------------------------------------------------------------------
//
// Every sentence StockPreparationPullBatchSettingsPanel.vue says, keyed by front-end ids (nothing server-side emits
// them). The rule-help sentences (按物料 / 按位置, with C10's history caveat for 按位置) are NOT here: they come from the
// server's answer (`help`, the pure module's PULL_BATCH_SETTINGS_HELP), so the two can never disagree. VALUES-FREE:
// a version number and a time are put in by the builders below; nothing else is interpolated.

export const STOCK_PREP_PULL_BATCH_SETTINGS_PLAIN: Record<string, StockPrepPlainEntry> = Object.freeze({
  title: Object.freeze({ zh: '批次标识设置', en: 'Pull-batch settings' }),
  intro: Object.freeze({
    zh: '这里决定新建或安装批次列的项目表怎样标「首次批次」和「本次拉取」。默认值就是 10-27 方案。只有备料主管理员能改,每次修改都记审计。',
    en: 'This decides how project sheets that are created, or get their batch columns installed, label 首次批次 (first batch) and 本次拉取 (this pull). The defaults are the 10-27 design. Only the stock-prep admin can change them, and every change is audited.',
  }),
  source_built_in: Object.freeze({ zh: '当前:系统默认(10-27 方案)', en: 'Current: the system default (the 10-27 design)' }),
  default_mark: Object.freeze({ zh: '(默认)', en: ' (default)' }),
  rule_disclaimer: Object.freeze({
    zh: '首次批次不表示这一行已经备过料。',
    en: 'A first batch does not mean the row has already been prepared.',
  }),
  help_labelFormat: Object.freeze({
    zh: '本表一有批次标签,格式就锁定;已写的标签不会改写。',
    en: 'Once a sheet carries a batch label its format is locked; labels already written are never rewritten.',
  }),
  help_landing: Object.freeze({
    zh: '安装批次列时执行一次,执行后锁定:系统不会撤回默认视图。',
    en: 'Applied once when the batch columns are installed, then locked: the system never reverts the default view.',
  }),
  help_placement: Object.freeze({
    zh: '列位置在两列建好后锁定,系统不会再挪列。若放最左会让某些视图失去冻结列,安装时仍须逐表明确选择位置;这里的默认值不能代替那次选择。',
    en: 'The position is locked once the two columns exist; the system never moves them again. If placing them first would cost some views their frozen columns, the install still asks for an explicit choice per sheet; this default never stands in for that choice.',
  }),
  save: Object.freeze({ zh: '保存默认值', en: 'Save the defaults' }),
  save_scope: Object.freeze({
    zh: '改默认值只影响之后新建或安装的项目表;已经记下设置的表不变。',
    en: 'Changing the defaults affects only project sheets created or installed afterwards; sheets that already recorded their settings keep them.',
  }),
  version_conflict: Object.freeze({ zh: '设置刚被别人改过,请刷新后再改。', en: 'The settings were just changed by someone else; reload, then change them again.' }),
  read_refused: Object.freeze({
    zh: '批次设置暂时读不出来,请稍后再试或联系管理员。',
    en: 'The batch settings cannot be read right now; try again later or ask an administrator.',
  }),
  fixed_title: Object.freeze({ zh: '不可配置', en: 'Not configurable' }),
  fixed_pullBatchMeaning: Object.freeze({
    zh: '本次拉取 = 建立这一行的那次拉取(不是最近一次拉取)',
    en: '本次拉取 (this pull) = the pull that created the row (not the latest pull)',
  }),
  fixed_formalExport: Object.freeze({ zh: '正式导出不含这两列', en: 'The formal export never carries these two columns' }),
  fixed_trashedRowsAreEvidence: Object.freeze({ zh: '回收站里的行不算「出现过」', en: 'Rows in the recycle bin never count as having appeared' }),
  fixed_firstPullBatchColumn: Object.freeze({ zh: '首次批次列总是显示', en: 'The 首次批次 column is always shown' }),
  sheets_title: Object.freeze({ zh: '各项目表采用的值', en: 'The values each project sheet uses' }),
  sheets_empty: Object.freeze({ zh: '还没有登记的项目表。', en: 'No project sheet is registered yet.' }),
  col_projectNo: Object.freeze({ zh: '项目号', en: 'Project' }),
  col_rule: Object.freeze({ zh: '首次判定', en: 'First-batch rule' }),
  col_format: Object.freeze({ zh: '格式', en: 'Format' }),
  col_locale: Object.freeze({ zh: '语言', en: 'Language' }),
  col_placement: Object.freeze({ zh: '列位置', en: 'Position' }),
  col_landing: Object.freeze({ zh: '默认视图', en: 'Default view' }),
  col_state: Object.freeze({ zh: '状态', en: 'State' }),
  locale_zh: Object.freeze({ zh: '中文', en: '中文' }),
  locale_en: Object.freeze({ zh: 'English', en: 'English' }),
  not_captured: Object.freeze({ zh: '安装时采用', en: 'Taken at install' }),
  not_captured_hint: Object.freeze({
    zh: '这张表还没有记下设置,安装批次列或新建时会采用当时的默认值',
    en: 'This sheet has not recorded its settings yet; it takes the defaults of the moment its batch columns are installed or it is created',
  }),
  unlocked: Object.freeze({ zh: '未锁定:本表还没有批次,可改', en: 'Not locked: this sheet has no batch yet, so it can change' }),
  locked: Object.freeze({
    zh: '已锁定:本表已有批次标签,改了会让一张表混用两种含义',
    en: 'Locked: this sheet already carries batch labels; changing would mix two meanings in one sheet',
  }),
  not_applied: Object.freeze({ zh: '尚未应用(安装时按默认值)', en: 'Not applied yet (the install uses the default)' }),
  applied: Object.freeze({ zh: '已应用,已锁定', en: 'Applied, locked' }),
  archived: Object.freeze({ zh: '已归档', en: 'Archived' }),
  sheet_edit: Object.freeze({ zh: '修改本表设置', en: 'Change this sheet' }),
  sheet_save: Object.freeze({ zh: '保存本表设置', en: 'Save this sheet' }),
  cancel: Object.freeze({ zh: '取消', en: 'Cancel' }),
  sheet_mismatch: Object.freeze({ zh: '输入的项目号不一致,什么都没有发送。', en: 'The project number does not match; nothing was sent.' }),
  sheet_not_captured: Object.freeze({
    zh: '这张表还没有记下设置;请改默认值,安装时会采用。',
    en: 'This sheet has not recorded its settings yet; change the default instead, and the install takes it.',
  }),
  sheet_saved: Object.freeze({ zh: '本表设置已保存。', en: 'This sheet\'s settings were saved.' }),
  unchanged: Object.freeze({ zh: '没有变化,什么都没有改动。', en: 'Nothing changed; nothing was written.' }),
  not_permitted: Object.freeze({ zh: '只有备料主管理员能改批次设置。', en: 'Only the stock-prep admin can change the batch settings.' }),
  footer: Object.freeze({ zh: '改默认值只影响之后新建或安装的项目表', en: 'Changing the defaults affects only project sheets created or installed afterwards' }),
})

export function stockPrepPullBatchSettingsPlain(id: string): StockPrepPlainEntry {
  return lookup(STOCK_PREP_PULL_BATCH_SETTINGS_PLAIN, id) ?? { zh: id, en: id }
}

/** The four settings' labels (the server's closed keys). */
export const STOCK_PREP_PULL_BATCH_SETTING_KEY_PLAIN: Record<string, StockPrepPlainText> = Object.freeze({
  firstPullBatchRule: Object.freeze({ zh: '首次批次判定', en: 'How the first batch is decided' }),
  labelFormat: Object.freeze({ zh: '批次格式', en: 'Batch label format' }),
  landing: Object.freeze({ zh: '打开表时的默认视图', en: 'The default view when the sheet opens' }),
  placement: Object.freeze({ zh: '两列位置', en: 'Position of the two columns' }),
})

/** Each closed value's words (and, for the format, an example label). */
export const STOCK_PREP_PULL_BATCH_SETTING_VALUE_PLAIN: Record<string, Record<string, StockPrepPlainText>> = Object.freeze({
  firstPullBatchRule: Object.freeze({
    material: Object.freeze({ zh: '按物料', en: 'By material' }),
    predecessor_suffix: Object.freeze({ zh: '按位置', en: 'By position' }),
  }),
  labelFormat: Object.freeze({
    // The example is the literal label the ledger formats (full-width brackets, as formatPullBatchLabel writes them).
    ordinal_date: Object.freeze({ zh: '第N批(日期),例如「第2批（2026-11-07）」', en: '第N批 with the date, e.g. 「第2批（2026-11-07）」' }),
    ordinal: Object.freeze({ zh: '第N批,例如「第2批」', en: '第N批 only, e.g. 「第2批」' }),
  }),
  landing: Object.freeze({
    promote_prep_fill: Object.freeze({ zh: '改成备料填写视图', en: 'Switch to the prep-fill view' }),
    keep_current: Object.freeze({ zh: '保持现场现在的默认视图', en: 'Keep the default view the site uses now' }),
  }),
  placement: Object.freeze({
    left: Object.freeze({ zh: '最左', en: 'First (left)' }),
    right: Object.freeze({ zh: '最右', en: 'Last (right)' }),
  }),
})

export function stockPrepPullBatchSettingValuePlain(key: string, value: string | null | undefined): StockPrepPlainText {
  const byKey = lookup(STOCK_PREP_PULL_BATCH_SETTING_VALUE_PLAIN, key)
  return (byKey ? lookup(byKey, value) : null) ?? { zh: String(value ?? '—'), en: String(value ?? '—') }
}

/** 「当前:本租户设置(第 N 版)」. */
export function stockPrepPullBatchTenantSourceText(version: number): StockPrepPlainText {
  return { zh: `当前:本租户设置(第 ${version} 版)`, en: `Current: this tenant's settings (version ${version})` }
}

/** 「已保存(第 N 版)」. */
export function stockPrepPullBatchSavedText(version: number): StockPrepPlainText {
  return { zh: `已保存(第 ${version} 版)`, en: `Saved (version ${version})` }
}

/** 「请输入项目号 {projectNo} 以确认」 — the project number is the one the row shows (admin-visible). */
export function stockPrepPullBatchConfirmPrompt(projectNo: string): StockPrepPlainText {
  return { zh: `请输入项目号 ${projectNo} 以确认`, en: `Type the project number ${projectNo} to confirm` }
}

/** 「锁定于 {time}」 in the reader's local time (年-月-日 时:分); null when the stamp is not a time. */
export function stockPrepPullBatchLockedAtText(iso: string | null): StockPrepPlainText | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  const pad = (value: number) => String(value).padStart(2, '0')
  const at = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  return { zh: `锁定于 ${at}`, en: `Locked at ${at}` }
}

/** 「这张表刚有了批次标签,{keys in words} 已锁定,不能再改。」 */
export function stockPrepPullBatchLockedKeysText(keys: readonly string[]): StockPrepPlainText {
  const words = keys.map((key) => lookup(STOCK_PREP_PULL_BATCH_SETTING_KEY_PLAIN, key) ?? { zh: key, en: key })
  return {
    zh: `这张表刚有了批次标签,${words.map((word) => `「${word.zh}」`).join('、')} 已锁定,不能再改。`,
    en: `This sheet has just received batch labels; ${words.map((word) => word.en).join(', ')} ${words.length === 1 ? 'is' : 'are'} locked and can no longer change.`,
  }
}
