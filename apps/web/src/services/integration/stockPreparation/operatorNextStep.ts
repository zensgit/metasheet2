// 「下一步」条的规则表 (P0-3) — 设计稿 §4.2, a pure, front-end-only rule engine.
//
// WHY A PURE FUNCTION. The workspace's "下一步" bar is, by design (G1: 每屏一个主操作位), the ONLY
// place on the project workspace that renders a filled primary button. Seven situations compete for
// that one slot, and if the priority order lived inline in the component template it would drift the
// first time somebody reordered a `v-if` chain without reading the other six. This module is the one
// place that order is decided, so a spec can pin it directly without mounting a component.
//
// ZERO NEW INTERFACE. Every field below is already on screen somewhere on this page today:
// `board.pulledRowCount` / `board.pendingDecisionCount` (project board), `report.missingComponents`
// (the composed sync panel), `handoff.isCurrentHandler` (通知下一步). This module adds no fetch of
// its own — see 设计稿 §4.2's own note: "状态全部由既有数据反推 … 零新接口。"
import { STOCK_PREP_KEPT_ROWS_COPY } from './confirmationOutcomeCopy'
import type { StockPrepPullGap } from './projectPosture'

export type OperatorNextStepAction =
  | 'pull'
  | 'view-missing'
  | 'go-confirm'
  | 'resync'
  | 'open-fill'
  | 'notify-next'
  // 备料分批拉取第一期 step 4 PR-7: open 「物料变更确认」 (PULL tier only), and 「核对」 (one more preview).
  | 'go-refresh-queue'
  | 'check'
  | null

export interface OperatorNextStepInput {
  /** False on a 404 / a project that has never been opened successfully. */
  boardFound: boolean
  /** Rows already written into the sheet for this project. */
  pulledRowCount: number
  /** The sheet could not be read: `pulledRowCount` is only a placeholder. */
  rowsUnread?: boolean
  /** Distinct missing parts the latest dry-run/report found; 0 when none or unknown. */
  missingComponentsCount: number
  /** Rows in the confirmation ledger still waiting on a human, for this project. */
  pendingDecisionCount: number
  /**
   * SESSION-LOCAL: the last sync report this browser saw for this project ended `held`, and
   * `pendingDecisionCount` has since dropped to 0 — i.e. the operator went and confirmed everything
   * and has not yet pressed sync again. Never derived from anything persisted across a reload.
   */
  justConfirmed: boolean
  /** `board.lastExportAt` is present. */
  hasExported: boolean
  /**
   * The signed-in operator may press 通知下一步 right now — the caller passes the SAME rule its button
   * uses. That includes the LAST step: `terminal` means the last step is current, not that it is done.
   */
  isCurrentHandler: boolean
  /**
   * The press rule 6 offers completes the LAST step, so it tells 仓库/采购 rather than "the next
   * person" — the caller passes the same fact its own 通知下一步 button is labelled by, so the bar and
   * the button name one press in one set of words. Optional: absent reads as "not the last step".
   */
  handoffLastStep?: boolean
  /**
   * R-33 (2026-10-08): whether the signed-in viewer may run the pull themselves — the caller passes
   * the SAME predicate its pull button renders on (`canRunStockPrepProjectSync`). `false` keeps the
   * rule (the step is still the next step) but rewrites the two pull-driving sentences to name the
   * 拉取人员 and strips their action, so the bar never tells a floor operator to press a button they
   * do not have. Optional: absent reads as `true`, so callers that have no principal in hand (and
   * specs written before the ruling) keep today's words.
   */
  canPull?: boolean
  /**
   * 备料分批拉取第一期 step 4 PR-7 — the board's refresh stanza, as values-free inputs (refreshState.ts). Absent /
   * `not_governed` / complete ∧ settled: rule 3b never fires, so every not-governed project reads exactly as before.
   * `refreshSettled` is the stanza's `settled` — NEVER `exportAllowed` (#6566 review N5).
   */
  refreshStatus?: string | null
  refreshSettled?: boolean
  /** The stanza's open-hold count (`counts.pendingConfirm`). */
  refreshPendingConfirmCount?: number | null
  /**
   * Whether the viewer may open 「物料变更确认」 — the caller passes `canOpenStockPrepRefreshQueue` (PULL tier exactly,
   * the six routes' gate). `false`/absent: rule 3b names the 拉取人员 and carries no action (R-11).
   */
  canOpenRefreshQueue?: boolean
  /** Why the table does not hold what the last pull should have written (`stockPrepPullGap`); null or absent: nothing says so. */
  pullGap?: StockPrepPullGap | null
  /** THIS page is driving a background pull right now. It stops when the page goes away, and a second pull replaces it. */
  backgroundPullRunning?: boolean
}

/** The last step's press, in the words the button and the bar share (the queue's own label, H-09). */
export const STOCK_PREP_NOTIFY_LAST_STEP_LABEL = Object.freeze({
  zh: '通知仓库和采购',
  en: 'Notify warehouse & purchasing',
})

export interface OperatorNextStepResult {
  key: 'pull' | 'missing' | 'pending' | 'refresh' | 'check' | 'resync' | 'fill' | 'notify' | 'clear' | 'running' | 'pull-gap'
  zh: string
  en: string
  /** Empty string on the one rule (`clear`) that has no primary button (G1: absent, not disabled). */
  actionZh: string
  actionEn: string
  action: OperatorNextStepAction
}

/**
 * Rule 3b (PR-7). Fires only for a governed project whose refresh is unfinished: not for an absent stanza, not for
 * `not_governed`, not for complete ∧ settled. A FLOOR operator (no PULL) gets the sentence that names the 拉取人员
 * and NO action — 「物料变更确认」 is a pull-tier page (R-11: visible must be actionable).
 */
function refreshNextStep(input: OperatorNextStepInput, canPull: boolean): OperatorNextStepResult | null {
  const status = typeof input.refreshStatus === 'string' ? input.refreshStatus : null
  if (status === null || status === 'not_governed') return null
  if (status === 'complete' && input.refreshSettled === true) return null
  const puller = input.canOpenRefreshQueue === true
  const raw = input.refreshPendingConfirmCount
  const n = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0
  const sentenceOnly = (zh: string, en: string): OperatorNextStepResult => ({ key: 'refresh', zh, en, actionZh: '', actionEn: '', action: null })
  if (status === 'pending_confirmation') {
    if (puller) {
      return {
        key: 'refresh',
        zh: `本项目的分批拉取已整体挂起:有 ${n} 项等您确认沿用关系或变更,确认后再重新试算。`,
        en: `This project’s batch refresh is suspended: ${n} item(s) await your confirmation of a relationship or change; preview again afterwards.`,
        actionZh: `去确认(${n} 项)`,
        actionEn: `Decide them (${n})`,
        action: 'go-refresh-queue',
      }
    }
    return sentenceOnly(
      `本项目有 ${n} 项待拉取人员确认,正式导出已暂停。请联系拉取人员。`,
      `${n} item(s) of this project await the puller’s confirmation; the formal export is paused. Please contact a pull operator (拉取人员).`,
    )
  }
  if (status === 'executed_pending_settlement' || status === 'complete') {
    if (canPull && puller) {
      return {
        key: 'check',
        zh: '已写入,还没核对:核对(再试算一次)通过后才能正式导出。',
        en: 'Written but not checked yet: the formal export opens once the check (one more preview) passes.',
        actionZh: '核对',
        actionEn: 'Check',
        action: 'check',
      }
    }
    return sentenceOnly(
      '已写入,还没核对;正式导出已暂停。请联系拉取人员核对。',
      'Written but not checked yet; the formal export is paused. Please ask a pull operator (拉取人员) to check it.',
    )
  }
  // PR-9: a confirmed change plan reads this status too (RS `confirmedPendingExecution`), so the words name both.
  if (status === 'confirmed_pending_execution') {
    if (canPull && puller) {
      return {
        key: 'resync',
        zh: '沿用关系或变更计划已确认、还没写入:重新试算并写入。',
        en: 'A relationship or change plan is confirmed but not written yet: preview again and write.',
        actionZh: '再同步一次',
        actionEn: 'Sync again',
        action: 'resync',
      }
    }
    return sentenceOnly(
      '沿用关系或变更计划已确认、还没写入;正式导出已暂停。请联系拉取人员重新同步。',
      'A relationship or change plan is confirmed but not written yet; the formal export is paused. Please ask a pull operator (拉取人员) to sync again.',
    )
  }
  if (status === 'executing') {
    return sentenceOnly('本项目正在写入,正式导出暂停到写入结束;稍后刷新本页。', 'This project is being written; the formal export is paused until it ends. Refresh shortly.')
  }
  // S6-3 (step-6 design §5.4, R-91): the recovery card is a section of 「物料变更确认」, so a puller gets the action (the
  // PULL tier recovers with its own account, G1); the floor keeps the sentence that names the 拉取人员 (R-11).
  if (status === 'failed_pending_recovery') {
    if (puller) {
      return {
        key: 'refresh',
        zh: '本项目上次写入没有正常结束:请到「物料变更确认」核对上次写入并结束这次执行;正式导出暂停到那时。',
        en: 'This project’s last write did not finish cleanly: check the last write on “Material Changes” and close the execution; the formal export is paused until then.',
        actionZh: '去核对',
        actionEn: 'Check it',
        action: 'go-refresh-queue',
      }
    }
    return sentenceOnly(
      '本项目上次写入未完成,等待拉取人员核对;正式导出已暂停。请联系拉取人员。',
      'This project’s last write did not finish and awaits the puller’s check; the formal export is paused. Please contact a pull operator (拉取人员).',
    )
  }
  // PR-9 (R-77 ⑥): the review is a section of 「物料变更确认」, so a puller gets the action; the floor keeps the sentence.
  if (status === 'change_pending_review') {
    if (puller) {
      return {
        key: 'refresh',
        zh: '本项目有内容变更等您复核。复核前暂停正式导出。',
        en: 'This project has a content change awaiting your review. Formal export is paused until then.',
        actionZh: '去复核',
        actionEn: 'Review it',
        action: 'go-refresh-queue',
      }
    }
    return sentenceOnly('本项目有变更待复核,正式导出已暂停。请联系拉取人员。', 'This project has a change awaiting review; the formal export is paused. Please contact a pull operator (拉取人员).')
  }
  // `unreadable` and any token this build does not know: fail closed, never 「没有等您的事」.
  return sentenceOnly('读不出本项目的分批拉取状态,正式导出已暂停;稍后刷新本页,一直这样请联系平台管理员。', 'This project’s batch-refresh state could not be read; the formal export is paused. Refresh shortly; if it persists, ask the platform admin.')
}

const PULL_GAP_TEXT: Readonly<Record<StockPrepPullGap, { zh: string; en: string; filledZh?: string; filledEn?: string; emptyZh?: string; emptyEn?: string; pullZh: string; pullEn: string; askZh: string; askEn: string }>> = {
  // 「可能」: the mark also stands while a colleague's write runs, and when a write broke off after its last row.
  unfinished: {
    zh: '上次拉取没有写完,表里可能只有一部分数据,请先不要导出。',
    en: 'The last pull did not finish writing. The table may hold only part of the data, so please do not export yet.',
    pullZh: '再拉取一次,会接着写完;如果同事正在拉取这个项目,请等他写完再看。再拉取后还是这样,请看拉取结果里没有写进去或要确认的行;处理不了请联系平台管理员。',
    pullEn: 'Pull once more and the rest is written; if a colleague is pulling this project right now, wait until that is done. If this stays after another pull, look in the pull result for rows that were not written or need a decision; if you cannot settle them, contact the platform admin.',
    askZh: '请联系拉取人员再拉取一次,会接着写完。',
    askEn: 'Ask a pull operator (拉取人员) to pull once more; the rest is then written.',
  },
  partial: {
    zh: '上次拉取有些行没有写进表里。',
    en: 'The last pull could not write some of the rows.',
    pullZh: '再拉取一次,会补写没有写成的行;还是写不进去的话,请联系平台管理员。',
    pullEn: 'Pull once more to write the missing ones; if they still cannot be written, contact the platform admin.',
    askZh: '请联系拉取人员再拉取一次,会补写没有写成的行。',
    askEn: 'Ask a pull operator (拉取人员) to pull once more to write the missing ones.',
  },
  held: {
    zh: '上次拉取有几行要先确认,所以没有写入。',
    en: 'Some rows of the last pull need a decision first, so nothing was written.',
    filledZh: '上次拉取有几行要先确认,所以没有写入。表里还是之前拉取的数据,可能不是最新的。',
    filledEn: 'Some rows of the last pull need a decision first, so nothing was written. The table still holds the earlier data and may be out of date.',
    emptyZh: '上次拉取有几行要先确认,所以没有写入,表里还没有数据。',
    emptyEn: 'Some rows of the last pull need a decision first, so nothing was written and the table is still empty.',
    pullZh: '再拉取一次,结果里会写明原因和下一步。',
    pullEn: 'Pull once more; the result says why and what to do next.',
    askZh: '请联系拉取人员处理。',
    askEn: 'Ask a pull operator (拉取人员) to look at it.',
  },
}

/**
 * What to do about a pull gap. The project list shows the same sentence beside the card's own 拉取 button.
 * `rowCount` null: not known, and then nothing is said about what the table holds.
 */
export function stockPrepPullGapStep(gap: StockPrepPullGap, canPull: boolean, rowCount: number | null): OperatorNextStepResult {
  const text = PULL_GAP_TEXT[gap]
  const [zh = text.zh, en = text.en] = rowCount === null ? [] : rowCount > 0 ? [text.filledZh, text.filledEn] : [text.emptyZh, text.emptyEn]
  return {
    key: 'pull-gap',
    zh: `${zh}${canPull ? text.pullZh : text.askZh}`,
    en: `${en} ${canPull ? text.pullEn : text.askEn}`,
    ...(canPull
      ? { actionZh: '再拉取一次', actionEn: 'Pull again', action: 'resync' as const }
      : { actionZh: '', actionEn: '', action: null }),
  }
}

/**
 * THE seven rules, read top to bottom exactly as 设计稿 §4.2 lists them — the first one whose
 * condition is true wins, and it is the ONLY one that renders. PR-7 inserts rule 3b (an unfinished batch refresh).
 */
export function operatorNextStep(input: OperatorNextStepInput): OperatorNextStepResult {
  const canPull = input.canPull !== false
  // 0. No button: pressing pull now would cut off the pull this page is driving.
  if (input.backgroundPullRunning) {
    return {
      key: 'running',
      zh: '正在拉取这个项目。写完之前请不要关闭、刷新或离开这一页,否则后面的数据写不进去。',
      en: 'This project is being pulled. Do not close, reload or leave this page until it is done, or the rest is not written.',
      actionZh: '',
      actionEn: '',
      action: null,
    }
  }
  // 1. 看板 404 / 从没拉过 (a pull that was stopped or broke off has its own words below)
  const emptyTable = !input.boardFound || input.pulledRowCount <= 0
  const rowCount = input.rowsUnread ? null : emptyTable ? 0 : input.pulledRowCount
  if (emptyTable && !input.pullGap && input.pendingDecisionCount <= 0) {
    if (!canPull) {
      return {
        key: 'pull',
        zh: '这个项目号在您这里还没有数据。请联系拉取人员把它从 PLM 拉进来。',
        en: 'There is no data for this project number here yet. Please contact a pull operator (拉取人员) to pull it in from PLM.',
        actionZh: '',
        actionEn: '',
        action: null,
      }
    }
    return {
      key: 'pull',
      zh: '这个项目号在您这里还没有数据。先把它从 PLM 拉进来。',
      en: 'There is no data for this project number here yet. Pull it in from PLM first.',
      actionZh: '从 PLM 拉取数据',
      actionEn: 'Pull data from PLM',
      action: 'pull',
    }
  }
  // 2. 缺件 > 0
  if (input.missingComponentsCount > 0) {
    const n = input.missingComponentsCount
    return {
      key: 'missing',
      zh: `有 ${n} 种零件在源系统里找不到,补齐之前整个项目一行都写不进去。`,
      en: `${n} part(s) cannot be found in the source system — not one row of this project can be `
        + 'written until they are fixed.',
      actionZh: '看缺哪些件',
      actionEn: 'See which parts are missing',
      action: 'view-missing',
    }
  }
  // 3. pendingDecisionCount > 0
  if (input.pendingDecisionCount > 0) {
    const n = input.pendingDecisionCount
    return {
      key: 'pending',
      // R-33: what follows the decisions is a pull, so that clause follows `canPull` like rules 1 and
      // 4; the action (go and decide) is the floor's own and stays. It does not promise that a sync
      // then writes: that depends on what was chosen (confirmationOutcomeCopy.ts).
      zh: `有 ${n} 件系统拿不准的事等您拿主意;没定完之前,新数据不会写进项目表。${canPull ? '' : '定完请告知拉取人员。'}`,
      en: `${n} thing(s) need your call; until they are settled, no new data is written to the project sheet.`
        + (canPull ? '' : ' Once you are done, tell a pull operator (拉取人员).'),
      actionZh: `现在就处理这 ${n} 件事`,
      actionEn: `Handle these ${n} now`,
      action: 'go-confirm',
    }
  }
  // 3b. 备料分批拉取第一期 step 4 PR-7 — an unfinished batch refresh (the posture's rank: after the two count badges).
  const refresh = refreshNextStep(input, canPull)
  if (refresh) return refresh
  // 3c. The last write broke off or left rows out: before rule 4, whose words are about decisions only.
  if (input.pullGap === 'unfinished' || input.pullGap === 'partial') return stockPrepPullGapStep(input.pullGap, canPull, rowCount)
  // 4. 刚确认完(本次会话内 pending 归零且上次 verdict=held)
  // This rule cannot see WHICH choices were saved, so the sentence covers all three (confirmationOutcomeCopy.ts).
  // A sync is safe after any of them: it asks before writing kept rows and writes nothing while a row is held.
  if (input.justConfirmed) {
    const copy = canPull ? STOCK_PREP_KEPT_ROWS_COPY.justDecided : STOCK_PREP_KEPT_ROWS_COPY.justDecidedNoPull
    return { key: 'resync', zh: copy.zh, en: copy.en, ...(canPull
      ? { actionZh: '再同步一次', actionEn: 'Sync again', action: 'resync' as const }
      : { actionZh: '', actionEn: '', action: null }) }
  }
  // 4b. The last pull stopped at rows that need a decision, and nobody has decided them on this page.
  if (input.pullGap === 'held') return stockPrepPullGapStep('held', canPull, rowCount)
  // 5. 已写入 且 未导出 (pulledRowCount > 0 is guaranteed: rule 1 and the pull-gap rules took every empty table)
  if (!input.hasExported) {
    return {
      key: 'fill',
      zh: '数据都在多维表里了。可以去填采购/仓库进度,或者导出给别人。',
      en: 'The data is in the multitable. Fill in purchasing/warehouse progress, or export it for '
        + 'someone else.',
      actionZh: '到多维表填写这个项目',
      actionEn: 'Open the multitable for this project',
      action: 'open-fill',
    }
  }
  // 6. handoff.isCurrentHandler
  if (input.isCurrentHandler) {
    if (input.handoffLastStep) {
      // The same press, on the last step: the server's message asks 仓库/采购 to export this
      // project's materials list, so that is what the sentence says the press is for.
      return {
        key: 'notify',
        zh: '这是最后一步。填完了就通知仓库和采购,他们才知道可以按项目导出物料清单了。',
        en: 'This is the last step. Once you are done, notify warehouse & purchasing — that is how they '
          + 'know they can export this project’s materials list.',
        actionZh: STOCK_PREP_NOTIFY_LAST_STEP_LABEL.zh,
        actionEn: STOCK_PREP_NOTIFY_LAST_STEP_LABEL.en,
        action: 'notify-next',
      }
    }
    return {
      key: 'notify',
      zh: '填完了就通知下一步,后面的人才知道该他了。',
      en: 'Once you are done, tell the next person — that is how they know it is their turn.',
      actionZh: '通知下一步',
      actionEn: 'Tell the next person',
      action: 'notify-next',
    }
  }
  // 7. 全清
  return {
    key: 'clear',
    zh: '这个项目现在没有等您的事。',
    en: 'Nothing on this project is waiting on you right now.',
    actionZh: '',
    actionEn: '',
    action: null,
  }
}
