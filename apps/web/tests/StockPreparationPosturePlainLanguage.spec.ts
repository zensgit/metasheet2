import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  STOCK_PREP_BOARD_ERROR_GENERIC,
  STOCK_PREP_BOARD_ERROR_PLAIN,
  STOCK_PREP_BLOCKER_PLAIN,
  STOCK_PREP_CONFLICT_TYPE_PLAIN,
  STOCK_PREP_ERROR_COPY_SENTENCE,
  STOCK_PREP_ERROR_GENERIC,
  STOCK_PREP_ERROR_PLAIN,
  STOCK_PREP_POSTURE_PLAIN,
  STOCK_PREP_READ_FAILED,
  STOCK_PREP_SOURCE_BLOCKER_PLAIN,
  STOCK_PREP_SOURCE_WARNING_PLAIN,
  stockPrepBoardErrorPlain,
  stockPrepConflictTypePlain,
  stockPrepErrorCopyText,
  stockPrepErrorPlain,
  stockPrepPosturePlain,
  stockPrepSyncReasonPlain,
  stockPrepSourceBlockerPlain,
  stockPrepProjectTargetWritePreviewText,
} from '../src/services/integration/stockPreparation/plainLanguage'

// THE FOURTH SITE OF THE POSTURE FENCE, made mechanical.
//
// A posture fence ("围栏") is declared in FOUR places, and three of them already fail loudly when
// they fall out of step:
//   1. plugins/plugin-integration-core/lib/stock-preparation-preflight.cjs  buildPosture()
//   2. plugins/plugin-integration-core/app.manifest.json                    posture.entries[]
//   3. packages/core-backend/tests/platform-app-registry.test.ts            the id list
//   4. THIS table — the operator-facing plain-language line on the install page
//
// (4) had no guardrail, and CI proved the consequence rather than the theory: at commit 11dbe5bf2
// the manifest already declared `carryTargetBinding` while this table had no entry for it, and the
// whole web gate passed. `stockPrepPosturePlain` returns null for an unknown id — it does not throw
// — so the failure mode is silent: the install page renders a bare English state token to an
// on-site operator, in the middle of a deploy window, and nothing anywhere says so.
//
// The manifest is read FROM THE REPO, the way the plugin's own app-manifest.test.cjs reads it, so
// this cannot drift by copying the id list into the test.
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MANIFEST_PATH = path.resolve(
  HERE,
  '..',
  '..',
  '..',
  'plugins',
  'plugin-integration-core',
  'app.manifest.json',
)

// The SOURCE preflight's own closed vocabularies, read from the module that emits them. Same
// discipline as the manifest read above and for the same reason: the register below is the fourth
// site of a fact declared elsewhere, and a hand-kept copy cannot notice its own omissions. This
// guard exists because it did not: `pull_principal_delegation_unavailable` shipped server-side while
// this table had no entry, so the install page would have rendered a bare English code to an
// implementer mid-deploy — exactly the failure the posture guard above was written to stop.
const SOURCE_PREFLIGHT_PATH = path.resolve(
  HERE,
  '..',
  '..',
  '..',
  'plugins',
  'plugin-integration-core',
  'lib',
  'stock-preparation-source-preflight.cjs',
)

/**
 * The string literals of one `Object.freeze({ … })` register in that module.
 *
 * Deliberately a TEXT read rather than a `require`: the module pulls the vendor-preset catalog and
 * the BOM read plan behind it, and a spec that had to load all of that to learn six words would be
 * a spec nobody could keep hermetic. The line shape (`NAME: 'value',`) is narrow enough that a
 * comment — which is where every quote and CJK character in that file lives — cannot match it.
 */
function sourcePreflightCodes(constName: string): string[] {
  const text = fs.readFileSync(SOURCE_PREFLIGHT_PATH, 'utf8')
  const start = text.indexOf(`const ${constName} = Object.freeze({`)
  if (start === -1) throw new Error(`${constName} not found in stock-preparation-source-preflight.cjs`)
  // The register body holds only `NAME: 'value',` lines, so the first `})` after the declaration
  // is its own close.
  const end = text.indexOf('})', start)
  if (end === -1) throw new Error(`${constName} is not closed`)
  const body = text.slice(start, end)
  // Two literal spaces, and a tolerated CR: the file ships LF but checks out CRLF on Windows, and
  // a bare \s class would happily eat the newline itself.
  return [...body.matchAll(/^ {2}[A-Z0-9_]+: '([a-z0-9_]+)',\r?$/gm)].map((match) => match[1]).sort()
}

interface PostureEntry {
  id: string
  expectedState?: string
  what?: string
}

function manifestPostureEntries(): PostureEntry[] {
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8')
  const manifest = JSON.parse(raw) as { posture?: { entries?: PostureEntry[] } }
  return manifest.posture?.entries ?? []
}

describe('stock-prep posture plain language', () => {
  it('reads the shipped manifest (anti-vacuity: the fences really are declared there)', () => {
    const entries = manifestPostureEntries()
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) expect(typeof entry.id).toBe('string')
  })

  it('carries a plain-language line for EVERY posture fence the manifest declares', () => {
    const declared = manifestPostureEntries().map((entry) => entry.id).sort()
    const translated = Object.keys(STOCK_PREP_POSTURE_PLAIN).sort()
    const missing = declared.filter((id) => !translated.includes(id))
    expect(
      missing,
      `these posture fences ship to the install page with no plain-language line: ${missing.join(', ')}. `
        + 'Add an entry to STOCK_PREP_POSTURE_PLAIN — an operator reading a deploy window should never '
        + 'meet a bare state token.',
    ).toEqual([])
  })

  it('carries a plain-language line for EVERY deployment blocker the server can emit', () => {
    const text = fs.readFileSync(path.join(path.dirname(SOURCE_PREFLIGHT_PATH), 'stock-preparation-preflight.cjs'), 'utf8')
    const start = text.indexOf('const PREFLIGHT_BLOCKER_CODES = Object.freeze({')
    expect(start).toBeGreaterThan(0)
    const codes = [...text.slice(start, text.indexOf('\n})', start)).matchAll(/'(STOCK_PREP_[A-Z_]+)'/g)].map((match) => match[1])
    expect(codes).toContain('STOCK_PREP_CARRY_TARGET_NOT_OWNED')
    expect(Object.keys(STOCK_PREP_BLOCKER_PLAIN).sort()).toEqual([...codes].sort())
  })

  it('does not claim that a pull needs the field mapping file', () => {
    const plain = STOCK_PREP_BLOCKER_PLAIN.STOCK_PREP_EXT_FIELD_MAPPING_NOT_CONFIGURED
    expect(plain.zhNext).toContain('照样能拉取数据')
    expect(plain.zhNext).not.toContain('拉不到数据')
    expect(plain.enNext).not.toContain('no data arrives')
  })

  it('says that a moved part loses what was filled into a column the binding does not name', () => {
    const plain = STOCK_PREP_BLOCKER_PLAIN.STOCK_PREP_CARRY_TARGET_HUMAN_FIELDS_UNBOUND
    expect(plain.zhNext).toContain('带不过去')
    expect(plain.zhNext).not.toContain('拉取不受影响')
    expect(plain.enNext).toContain('leaves behind what was filled')
    expect(plain.zhNext).toContain('每个项目有自己的备料表时不受影响')
  })

  // THE SAME GUARANTEE, ON THE SOURCE PREFLIGHT'S REGISTERS.
  //
  // These are the fourth site of a fact declared in the plugin, and they had no guardrail at all —
  // which is how `pull_principal_delegation_unavailable` shipped server-side with no line here, and
  // how `declared_subtree_contradicts_measurement` had been missing since the folder-tree axis
  // landed. `stockPrepSourceBlockerPlain` returns null rather than throwing, so the failure mode is
  // silent: a bare English code on the install page, mid-deploy, to an on-site implementer.
  it('reads the shipped source-preflight vocabularies (anti-vacuity)', () => {
    expect(sourcePreflightCodes('SOURCE_PREFLIGHT_BLOCKER_CODES').length).toBeGreaterThan(5)
    expect(sourcePreflightCodes('SOURCE_PREFLIGHT_WARNING_CODES').length).toBeGreaterThan(5)
    // The code this PR added must really be in the register the guard reads, or the guard below is
    // asserting about a vocabulary that does not contain the thing it was written for.
    expect(sourcePreflightCodes('SOURCE_PREFLIGHT_BLOCKER_CODES'))
      .toContain('pull_principal_delegation_unavailable')
  })

  it('carries a plain-language line for EVERY source blocker and warning the server can emit', () => {
    const blockers = sourcePreflightCodes('SOURCE_PREFLIGHT_BLOCKER_CODES')
    const missingBlockers = blockers.filter((code) => !(code in STOCK_PREP_SOURCE_BLOCKER_PLAIN))
    expect(
      missingBlockers,
      `these source blockers reach the install page with no plain-language line: ${missingBlockers.join(', ')}. `
        + 'Add an entry to STOCK_PREP_SOURCE_BLOCKER_PLAIN — an implementer meeting a refusal should '
        + 'never be handed a bare code with no next step.',
    ).toEqual([])

    const warnings = sourcePreflightCodes('SOURCE_PREFLIGHT_WARNING_CODES')
    const missingWarnings = warnings.filter((code) => !(code in STOCK_PREP_SOURCE_WARNING_PLAIN))
    expect(missingWarnings, `source warnings with no plain-language line: ${missingWarnings.join(', ')}`).toEqual([])
  })

  it('every source blocker resolves through the lookup, in both languages, with a next step', () => {
    for (const code of sourcePreflightCodes('SOURCE_PREFLIGHT_BLOCKER_CODES')) {
      const plain = stockPrepSourceBlockerPlain(code)
      expect(plain, `stockPrepSourceBlockerPlain('${code}') must resolve`).toBeTruthy()
      expect(String(plain?.zh ?? '').trim().length, `${code}.zh`).toBeGreaterThan(0)
      expect(String(plain?.en ?? '').trim().length, `${code}.en`).toBeGreaterThan(0)
      // A source blocker without a NEXT line is the failure this whole register exists to prevent:
      // it names a problem on somebody else's machine and stops.
      expect(String(plain?.zhNext ?? '').trim().length, `${code}.zhNext`).toBeGreaterThan(0)
      expect(String(plain?.enNext ?? '').trim().length, `${code}.enNext`).toBeGreaterThan(0)
    }
  })

  it('every declared fence resolves through the lookup, in both languages', () => {
    for (const entry of manifestPostureEntries()) {
      const plain = stockPrepPosturePlain(entry.id)
      expect(plain, `stockPrepPosturePlain('${entry.id}') must resolve`).toBeTruthy()
      // Both languages, and a NEXT line: the install page renders all three, so a half-filled entry
      // is the same silent gap as a missing one.
      expect(String(plain?.zh ?? '').trim().length, `${entry.id}.zh`).toBeGreaterThan(0)
      expect(String(plain?.en ?? '').trim().length, `${entry.id}.en`).toBeGreaterThan(0)
      expect(String(plain?.zhNext ?? '').trim().length, `${entry.id}.zhNext`).toBeGreaterThan(0)
      expect(String(plain?.enNext ?? '').trim().length, `${entry.id}.enNext`).toBeGreaterThan(0)
    }
  })

  // -------------------------------------------------------------------------
  // P0-5: THE SECOND LINE, on the error vocabulary.
  //
  // `STOCK_PREP_ERROR_PLAIN` widened from `StockPrepPlainText` to `StockPrepPlainEntry` (F7) so every
  // code could carry a `zhNext`/`enNext` alongside its unchanged first line. This is the anti-vacuity
  // half for THAT table: every entry — including the shared generic and the install page's HTTP-status
  // read-failure line — must carry a non-empty second line, or the widening bought nothing.
  //
  // Deliberately no "reads the codes from an external register" step here, unlike the two guards
  // above: `STOCK_PREP_ERROR_PLAIN`'s own header comment says the server vocabulary is OPEN (a clamp
  // to a shape, not to a fixed list), so this table is not — and does not try to be — exhaustive.
  // -------------------------------------------------------------------------
  it('every STOCK_PREP_ERROR_PLAIN entry carries a second line — 发生了什么 is never alone', () => {
    for (const code of Object.keys(STOCK_PREP_ERROR_PLAIN)) {
      const plain = STOCK_PREP_ERROR_PLAIN[code]
      expect(String(plain.zh ?? '').trim().length, `${code}.zh`).toBeGreaterThan(0)
      expect(String(plain.en ?? '').trim().length, `${code}.en`).toBeGreaterThan(0)
      expect(String(plain.zhNext ?? '').trim().length, `${code}.zhNext`).toBeGreaterThan(0)
      expect(String(plain.enNext ?? '').trim().length, `${code}.enNext`).toBeGreaterThan(0)
    }
    // The fallback every unrecognised code renders through — a blank second line there would be the
    // one gap no per-code loop above could ever catch.
    expect(String(STOCK_PREP_ERROR_GENERIC.zhNext ?? '').trim().length).toBeGreaterThan(0)
    expect(String(STOCK_PREP_ERROR_GENERIC.enNext ?? '').trim().length).toBeGreaterThan(0)
    // ...and the lookup function itself hands the second line back, for a code nobody wrote a row for.
    const unknown = stockPrepErrorPlain('SOME_CODE_NOBODY_REGISTERED')
    expect(String(unknown.zhNext ?? '').trim().length).toBeGreaterThan(0)

    // The install page's other error surface — an HTTP status, no code — widened alongside it.
    expect(String(STOCK_PREP_READ_FAILED.zhNext ?? '').trim().length).toBeGreaterThan(0)
    expect(String(STOCK_PREP_READ_FAILED.enNext ?? '').trim().length).toBeGreaterThan(0)
  })

  it('the existing first-line assertions are untouched by the widening (F7: additive only)', () => {
    // The two sentences the pre-P0-5 suites already pinned, verbatim — proof the widening did not
    // reword what a caller that has not been taught to read `zhNext` still shows.
    expect(stockPrepErrorPlain('FORBIDDEN').zh).toBe('当前账号没有做这件事的权限。')
    expect(stockPrepErrorPlain('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER').zh).toBe('现在不是您这一步,所以不能通知下一步。')
  })

  // -------------------------------------------------------------------------
  // SOURCE_UNAVAILABLE — the 503 DataSourceManager.connectDataSource raises when the source library
  // itself (PLM / K3's SQL Server, etc.) cannot be reached (#5586). Source precheck, an operator's
  // dry-run and a pull all read through that one chokepoint, so this code reaches the stock-prep
  // surfaces too, not just the raw data-sources routes.
  // -------------------------------------------------------------------------
  it('SOURCE_UNAVAILABLE has a dedicated row naming the 503 and the source library, not the driver text', () => {
    const plain = STOCK_PREP_ERROR_PLAIN.SOURCE_UNAVAILABLE
    expect(plain, 'SOURCE_UNAVAILABLE must have a row in the shipped plain-language table').toBeTruthy()
    // 「发生了什么」: the status and what kind of thing is down — never the driver's raw connect text.
    expect(plain.zh).toContain('503')
    expect(plain.zh).toContain('源库')
    expect(plain.en).toContain('503')
    // 「该怎么办」: #5588 review — a bare 503 cannot prove "not a permission problem" or "retrying
    // never helps" (a source-account permission refusal and a transient fault both land on this same
    // code), so the copy must not make either claim. What it CAN say, and what these assertions pin,
    // is the narrower and provable half: adding a permission to the MetaSheet account will not fix
    // this, because the account this route touches is on the source side.
    expect(plain.zh).toContain('不是直接给 MetaSheet 账号加权限')
    expect(plain.en).toContain('This is not fixed by adding a permission')
    expect(plain.zhNext, 'zhNext').toBeTruthy()
    expect(plain.zhNext).toContain('不是给账号加权限')
    expect(plain.enNext, 'enNext').toBeTruthy()
    expect(plain.enNext).toContain('This is not fixed by adding a permission')
    // The lookup function a caller actually uses agrees with the table read directly.
    expect(stockPrepErrorPlain('SOURCE_UNAVAILABLE').zh).toBe(plain.zh)
    expect(stockPrepErrorPlain('SOURCE_UNAVAILABLE')).not.toEqual(STOCK_PREP_ERROR_GENERIC)
  })

  // -------------------------------------------------------------------------
  // P0-5 (second half): THE BOARD'S OWN TABLE — the one the FLOOR reads.
  //
  // The confirmation queue is where an administrator looks; the project board is where an operator
  // lives. A wave that widened only the write table would have delivered the second line to the
  // surface that needed it least.
  // -------------------------------------------------------------------------
  it('every STOCK_PREP_BOARD_ERROR_PLAIN entry carries a second line, and so does its READ-shaped generic', () => {
    for (const code of Object.keys(STOCK_PREP_BOARD_ERROR_PLAIN)) {
      const plain = STOCK_PREP_BOARD_ERROR_PLAIN[code]
      expect(String(plain.zh ?? '').trim().length, `${code}.zh`).toBeGreaterThan(0)
      expect(String(plain.zhNext ?? '').trim().length, `${code}.zhNext`).toBeGreaterThan(0)
      expect(String(plain.enNext ?? '').trim().length, `${code}.enNext`).toBeGreaterThan(0)
    }
    expect(String(STOCK_PREP_BOARD_ERROR_GENERIC.zhNext ?? '').trim().length).toBeGreaterThan(0)
    expect(String(STOCK_PREP_BOARD_ERROR_GENERIC.enNext ?? '').trim().length).toBeGreaterThan(0)
    // The board's own 404 keeps its first line and gains the sentence §4.5 asked for.
    const notFound = stockPrepBoardErrorPlain('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND')
    expect(notFound.zh).toBe('这个项目号在您这里还没有数据。')
    expect(notFound.zhNext).toContain('从 PLM 拉取数据')
    // A cross-plane code still resolves through the shared table, second line included — one
    // definition, two surfaces. This is the sentence whose only render point is the board.
    expect(stockPrepBoardErrorPlain('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER').zhNext).toContain('轮到')
  })

  // -------------------------------------------------------------------------
  // 「复制这条报错」的载荷 (§6.1 acceptance #8: 复制内容 values-free)
  //
  // The payload is built by a pure function precisely so it can be asserted here rather than only
  // through a clipboard nobody reads back. It is the code plus one committed sentence — never the
  // prose beside it, and never anything a server said.
  // -------------------------------------------------------------------------
  it('the copy-this-error payload is the code plus one fixed sentence, in both locales', () => {
    const zh = stockPrepErrorCopyText('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER', true)
    expect(zh).toContain('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER')
    expect(zh).toContain(STOCK_PREP_ERROR_COPY_SENTENCE.zh)
    const en = stockPrepErrorCopyText('FORBIDDEN', false)
    expect(en).toContain('FORBIDDEN')
    expect(en).toContain(STOCK_PREP_ERROR_COPY_SENTENCE.en)
  })

  it('the copy payload never carries a value, whatever it is handed', () => {
    // A caller that passed a server message, a project number or a part code instead of a clamped
    // enum would be the one way this button could leak — so the payload is built from a code-shaped
    // argument and one constant, and nothing else. These are the shapes that must never appear from
    // the CONSTANT half; the code half is the caller's own clamped token.
    const payload = stockPrepErrorCopyText('FORBIDDEN', true)
    expect(payload).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/)
    expect(payload).not.toMatch(/\d{6,}/)
    // An absent/blank code degrades to a placeholder rather than emitting a dangling separator.
    expect(stockPrepErrorCopyText('', true)).toContain('UNKNOWN')
    expect(stockPrepErrorCopyText(null, true)).toContain('UNKNOWN')
  })

  // -------------------------------------------------------------------------
  // 2026-09-10 field report (a): 数据冲突确认的导出按钮在 1137 行全在数据冲突确认、尚未写入任何备料行时答
  // 404 PREP_LINE_EXPORT_PROJECT_NOT_FOUND — a READ answer with a specific, actionable next step,
  // which the generic write-shaped `STOCK_PREPARATION_EXPORT_REQUEST_FAILED` sentence ("导出没有
  // 做完...稍后再点一次") would have misdescribed (retrying changes nothing until the queue clears).
  // -------------------------------------------------------------------------
  it('PREP_LINE_EXPORT_PROJECT_NOT_FOUND names the actual next step, not "try again"', () => {
    const plain = stockPrepErrorPlain('PREP_LINE_EXPORT_PROJECT_NOT_FOUND')
    expect(plain.zh).toContain('没有写入过备料行')
    expect(plain.zhNext).toContain('数据冲突确认')
    expect(plain.zhNext).toContain('「项目列表」')
    expect(plain.zhNext).toContain('「从PLM拉取数据」')
    expect(plain.zhNext, 'no such page on the menu').not.toContain('项目接入')
    // It must NOT be the generic write-shaped fallback — that would be the bug this entry closes.
    expect(plain).not.toBe(STOCK_PREP_ERROR_GENERIC)
    expect(plain.zh).not.toBe(STOCK_PREP_ERROR_GENERIC.zh)
  })

  // The status-derived twin of the entry above, for the 404 that reaches the client with no readable
  // `error.code` — which is what field report (a) actually observed (the screen showed the client's
  // own generic, a code no server sends). It may not claim the project-has-no-rows reading as fact,
  // but it must not repeat 「稍后再点一次」 either: retrying is wrong under BOTH readings.
  it('STOCK_PREPARATION_EXPORT_NOT_FOUND names both readings and never invites a retry', () => {
    const plain = stockPrepErrorPlain('STOCK_PREPARATION_EXPORT_NOT_FOUND')
    expect(plain).not.toBe(STOCK_PREP_ERROR_GENERIC)
    expect(plain.zh).not.toBe(STOCK_PREP_ERROR_GENERIC.zh)
    // Reading 1 — nothing written yet — with the same next step as the code-carrying 404.
    expect(plain.zhNext).toContain('数据冲突确认')
    expect(plain.zhNext).toContain('「项目列表」')
    expect(plain.zhNext).toContain('「从PLM拉取数据」')
    expect(plain.zhNext, 'no such page on the menu').not.toContain('项目接入')
    // Reading 2 — the request never reached the export route — which only an admin can settle.
    expect(plain.zhNext).toContain('管理员')
    // The one instruction that is wrong either way.
    expect(String(plain.zhNext), 'retrying changes nothing under either reading').not.toContain('稍后再点一次')
    // Still a READ answer: it must claim nothing moved, and carry no value.
    expect(plain.zh).toContain('数据也没有变化')
    expect(`${plain.zh}${plain.zhNext ?? ''}`).not.toMatch(/\d{6,}/)
  })

  // -------------------------------------------------------------------------
  // 通知下一步's TENANT WALL (#6121 follow-up). The advance now refuses, before it checks the project
  // exists, when the bound 备料主表 is not the caller's factory's — in three codes of its own. With no
  // row here each one fell through to STOCK_PREP_ERROR_GENERIC and its 「过一会儿再点一次」, which
  // invites a retry that can never succeed: the binding is deployment configuration.
  //
  // The code family is read FROM THE SERVER MODULES, the same discipline as the manifest and source
  // preflight reads above: the two refusal codes from the handoff's ownership register, the 501 from
  // the handoff wall's `portUnavailableCode`. A code the server adds to that family later without a
  // row here turns this red instead of silently rendering the generic retry sentence.
  // -------------------------------------------------------------------------
  const PLUGIN_LIB = path.resolve(HERE, '..', '..', '..', 'plugins', 'plugin-integration-core', 'lib')

  function serverHandoffWallCodes(): string[] {
    const provisioning = fs.readFileSync(path.join(PLUGIN_LIB, 'stock-preparation-target-provisioning.cjs'), 'utf8')
    const registerStart = provisioning.indexOf('const STOCK_PREPARATION_HANDOFF_TARGET_OWNERSHIP_REFUSAL_CODES = Object.freeze({')
    expect(registerStart, 'the handoff ownership register is where this spec expects it').toBeGreaterThan(0)
    const register = provisioning.slice(registerStart, provisioning.indexOf('})', registerStart))
    const routes = fs.readFileSync(path.join(PLUGIN_LIB, 'http-routes.cjs'), 'utf8')
    const wallStart = routes.indexOf('  handoffAdvance: Object.freeze({')
    expect(wallStart, 'the handoff wall vocabulary is where this spec expects it').toBeGreaterThan(0)
    const wall = routes.slice(wallStart, routes.indexOf('}),', wallStart))
    const codes = [...`${register}\n${wall}`.matchAll(/'(STOCK_PREPARATION_HANDOFF_[A-Z_]+)'/g)].map((m) => m[1])
    return [...new Set(codes)].sort()
  }

  it('names the snapshot menu when explaining a missing archive', () => {
    expect(stockPrepSyncReasonPlain('BATCH_ARCHIVE_KEPT_DUPLICATES')?.zhNext).toContain('「BOM 快照批次与差异」')
  })

  it('the handoff tenant-wall codes each have their own sentence, send the reader to an admin, and never invite a retry', () => {
    const codes = serverHandoffWallCodes()
    // Anti-vacuity: the text read found exactly the family the server raises today.
    expect(codes).toEqual([
      'STOCK_PREPARATION_HANDOFF_PROVISIONING_UNAVAILABLE',
      'STOCK_PREPARATION_HANDOFF_TARGET_OWNER_UNKNOWN',
      'STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH',
    ])
    for (const code of codes) {
      expect(Object.prototype.hasOwnProperty.call(STOCK_PREP_ERROR_PLAIN, code), `${code} has a row of its own`).toBe(true)
      const plain = stockPrepErrorPlain(code)
      expect(plain, code).not.toBe(STOCK_PREP_ERROR_GENERIC)
      expect(plain.zh, code).not.toBe(STOCK_PREP_ERROR_GENERIC.zh)
      // What happened to the CHAIN, the way the other handoff rows say it — and that no prep row moved.
      expect(plain.zh, `${code} says the next person was not told`).toContain('没有通知下一步')
      expect(plain.zh, `${code} says nothing changed`).toContain('备料数据也没有变化')
      // Never a retry invitation, in either half.
      const both = `${plain.zh}${plain.zhNext ?? ''}`
      expect(both, `${code} is not a retry invitation`).not.toContain('过一会儿再')
      expect(both, `${code} is not a retry invitation`).not.toContain('稍后再')
      expect(String(plain.enNext ?? ''), `${code} is not a retry invitation (en)`).not.toMatch(/try again/i)
      expect(plain.zhNext, `${code} sends the reader to an administrator`).toContain('管理员')
      expect(String(plain.en ?? '').trim().length, `${code}.en`).toBeGreaterThan(0)
      expect(String(plain.enNext ?? '').trim().length, `${code}.enNext`).toBeGreaterThan(0)
      // Values-free.
      expect(`${plain.zh}${plain.zhNext}${plain.en}${plain.enNext}`).not.toMatch(/\d{6,}/)
      // The board resolves the same row (no board-only override shadows it) — one definition, two surfaces.
      expect(stockPrepBoardErrorPlain(code), `${code} on the board`).toBe(plain)
      // Its own words, not the export's: a handoff click is never described as an export.
      expect(plain.zh, `${code} is not the export sentence`).not.toContain('导出')
    }
    // The binding refusals name the admin's first check — the preflight step, by its on-screen name.
    for (const code of ['STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH', 'STOCK_PREPARATION_HANDOFF_TARGET_OWNER_UNKNOWN',
      'PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH', 'PREP_LINE_EXPORT_TARGET_OWNER_UNKNOWN']) {
      expect(stockPrepErrorPlain(code).zhNext, `${code} names the preflight step`).toContain('体检：这套部署缺什么')
      expect(stockPrepErrorPlain(code).enNext, `${code} names the preflight step (en)`).toContain('Health check: what this deployment is missing')
    }
    // The 501 is a server upgrade, which the preflight cannot fix; it says so instead.
    expect(stockPrepErrorPlain('STOCK_PREPARATION_HANDOFF_PROVISIONING_UNAVAILABLE').zhNext).toContain('升级服务端')
  })

  // -------------------------------------------------------------------------
  // 2026-09-10 field report (b): the confirmation queue's 「什么情况」 column used to render
  // `row.conflictType` verbatim — a materials admin saw six `SOURCE_VALUE_NOT_A_STRING` rows with no
  // words for what that meant or why 「我来定…」 was greyed out. `stockPrepConflictTypePlain` covers
  // the full per-cell coercion vocabulary (stock-preparation-ext-field-mapping.cjs lines ~160-167)
  // plus `duplicate_expanded_key` / `missing_component` / the carry-conflict family, and fails soft
  // (`null`) for anything outside that set so an unmapped/future token still renders as itself.
  // -------------------------------------------------------------------------
  it('stockPrepConflictTypePlain covers the full COERCION_REASON set plus duplicate_expanded_key/missing_component', () => {
    const required = [
      'SOURCE_VALUE_NOT_A_STRING',
      'SOURCE_VALUE_NOT_A_NUMBER',
      'SOURCE_VALUE_NOT_A_DATE',
      'SOURCE_VALUE_NOT_A_BOOLEAN',
      'SOURCE_VALUE_NOT_AN_OPTION',
      'SOURCE_VALUE_SECRET_SHAPED',
      'duplicate_expanded_key',
      'missing_component',
    ]
    for (const conflictType of required) {
      const plain = stockPrepConflictTypePlain(conflictType)
      expect(plain, conflictType).not.toBeNull()
      expect(String(plain?.zh ?? '').trim().length, `${conflictType}.zh`).toBeGreaterThan(0)
      expect(String(plain?.en ?? '').trim().length, `${conflictType}.en`).toBeGreaterThan(0)
    }
    // The one sentence the field report actually quoted, pinned verbatim.
    expect(STOCK_PREP_CONFLICT_TYPE_PLAIN.SOURCE_VALUE_NOT_A_STRING.zh).toBe('源值不是文本(多为数字型属性)')
    // EVERY LOOKUP FAILS SOFT: a future/unknown conflict type degrades to null, never a thrown error
    // or a fabricated sentence — the caller is what falls back to the raw token.
    expect(stockPrepConflictTypePlain('some_future_conflict_type')).toBeNull()
    expect(stockPrepConflictTypePlain(null)).toBeNull()
    expect(stockPrepConflictTypePlain(undefined)).toBeNull()
    expect(stockPrepConflictTypePlain('')).toBeNull()
  })

  it.each([0, 2])('a preview that writes nothing does not say what the sheet holds (%i skipped)', (skip) => {
    expect(stockPrepProjectTargetWritePreviewText({ add: 0, update: 0, inactive: 0, skip }).zh).toBe('这次没有要写入的行。')
  })
})
