// What saving a confirmation-queue decision leads to, said in one place for the queue page, the sync
// report (plainLanguage.ts) and the project page's next step (operatorNextStep.ts).
import type { StockPrepPlainText } from './plainLanguage'

const text = (zh: string, en: string): StockPrepPlainText => Object.freeze({ zh, en })

/**
 * 「几条都留着」 is written by the next sync, but never silently: the puller first sees how many groups and rows it is
 * and presses 「确认写入」 (projectSync.ts `keptDuplicatesOf`). A row handled either other way holds the whole project
 * back (the sync skips the write while the plan holds any row), so every sentence here carries that condition.
 * The planner can also keep holding a kept group (stock-preparation-conflict-planner.cjs `resolveDuplicateExpandedRows`:
 * its plain key is already in the sheet, or nothing tells the rows apart), and a saved choice is final: hence the way out.
 */
export const STOCK_PREP_KEPT_ROWS_COPY = Object.freeze({
  /** In the decision form, before saving. */
  choice: text(
    '全部定完后再同步，拉取人员看过要写几行并确认，才会写进项目表。项目里有一条选了别的办法，就都先不写。同步后仍没写进去，请联系管理员。',
    'Once everything is decided, the next sync shows a pull operator how many rows there are and writes them after they confirm. If any row in the project was handled another way, nothing is written. If it is still not written after that sync, contact an administrator.',
  ),
  /** Nothing is left to decide. */
  settled: text(
    '选了「几条都留着」的，由拉取人员再同步一次，看过要写几行并确认后写进项目表；项目里有一条选了别的办法，就都先不写。同步后仍没写进去，请联系管理员。',
    'Rows you chose to keep are written when a pull operator syncs again and confirms how many rows there are. If any row in the project was handled another way, nothing is written. If it is still not written after that sync, contact an administrator.',
  ),
  /** The queue page's notes. */
  note: text(
    '选「几条都留着」，表示这几行都要：再同步时，拉取人员看过要写几行并确认后才写。写入后或表里改过这几行后，再同步可能会再问一次。',
    'Keep them all means you want every row: on the next sync a pull operator sees how many rows there are and confirms before they are written. After the write, or after someone edits these rows, a later sync may ask again.',
  ),
  /** Sync report, step 3: the plan still holds rows. */
  held: text(
    '先到「数据冲突确认」逐条定下来。全部选「几条都留着」的,再同步一次,看过要写几行并确认后就会写入;有一条选了另外两种,要等源系统的数据改了再同步。都定完了还是停在这里,请联系管理员。如果上面那步「拿不准的交给人」没有跑成,这些行还没列到那一页,得先让它跑起来。',
    'Decide them one by one in Data Conflicts. If every row is kept, sync again and confirm how many rows there are to write them. If any row is handled another way, sync again only after the source data changes. If it still stops here once everything is decided, contact an administrator. If the step above (the one that hands them to a person) did not run, they are not on that page yet — that step has to run first.',
  ),
  /** Sync report, step 3: the write was refused or failed. */
  writeFailed: text(
    '可以再试一次,不会弄乱数据;还是没写成就不要再点,请联系管理员。',
    'Try once more, which cannot scramble your data; if it still does not write, stop and contact an administrator.',
  ),
  /** Project page, next step after the last decision. */
  justDecided: text(
    '都定完了。全部选「几条都留着」的,再同步一次,看过要写几行并确认后就会写入;有一条选了另外两种,要等源系统的数据改了再同步。同步后仍没写进去,请联系管理员。',
    'All decided. If every row was kept, sync again and confirm how many rows there are to write them. If any row was handled another way, sync again only after the source data changes. If it is still not written after that sync, contact an administrator.',
  ),
  /** The same, for someone who cannot sync. */
  justDecidedNoPull: text(
    '都定完了。全部选「几条都留着」的,请联系拉取人员再同步一次,由对方确认后写入;有一条选了另外两种,要等源系统的数据改了再同步。同步后仍没写进去,请联系管理员。',
    'All decided. If every row was kept, ask a pull operator (拉取人员) to sync again and confirm the write. If any row was handled another way, the sync has to wait until the source data changes. If it is still not written after that sync, contact an administrator.',
  ),
})

/** The other two choices hold back the whole project until the source data itself changes. */
export function stockPrepHeldProjectCopy(canSync: boolean): StockPrepPlainText {
  return canSync
    ? text(
      '整个项目的新数据都先不写入，要等源系统的数据改了再同步。',
      'None of this project\'s new data is written until the source data changes and you sync again.',
    )
    : text(
      '整个项目的新数据都先不写入，要等源系统的数据改了，再请拉取人员同步。',
      'None of this project\'s new data is written until the source data changes and a pull operator syncs again.',
    )
}

/**
 * The same two choices once saved. The ledger keeps them as confirmed after the conflict is gone and the project
 * has been written, and nothing the page reads tells the two apart, so the sentence has to hold for both.
 */
export function stockPrepStandingDecisionCopy(canSync: boolean): StockPrepPlainText {
  return canSync
    ? text(
      '源系统里的冲突还没改掉的话，整个项目的新数据都先不写入，要等改好再同步；已经改好并同步过的，不用再管。',
      'While the conflict is still in the source system, none of this project\'s new data is written; sync again once it is fixed there. If it has been fixed and synced already, there is nothing more to do about it.',
    )
    : text(
      '源系统里的冲突还没改掉的话，整个项目的新数据都先不写入，要等改好，再请拉取人员同步；已经改好并同步过的，不用再管。',
      'While the conflict is still in the source system, none of this project\'s new data is written; once it is fixed there, ask a pull operator to sync again. If it has been fixed and synced already, there is nothing more to do about it.',
    )
}

/** A saved decision is final: the server confirms pending rows only. */
export const STOCK_PREP_DECISION_FINAL = text('保存后不能改。', 'A saved choice cannot be changed.')

/** Nothing was ever decided here, so an ordinary sync works; only some people can run it. */
export const STOCK_PREP_ASK_PULLER_TO_SYNC = text(
  '需要最新数据时，请拉取人员再同步一次。',
  'When you need newer data, ask a pull operator to sync again.',
)
export const STOCK_PREP_MAY_SYNC = text(
  '需要最新数据时，可以再同步一次。',
  'When you need newer data, you can sync again.',
)
