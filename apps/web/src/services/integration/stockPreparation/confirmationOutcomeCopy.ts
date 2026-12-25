// What saving a confirmation-queue decision leads to, said in one place for the queue page, the sync
// report (plainLanguage.ts) and the project page's next step (operatorNextStep.ts).
import type { StockPrepPlainText } from './plainLanguage'

const text = (zh: string, en: string): StockPrepPlainText => Object.freeze({ zh, en })

/**
 * TEMPORARY WORDING: 「几条都留着」 cannot be written by the workbench sync yet. The server answers 409
 * TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED (stock-preparation-table-actions.cjs) unless the apply
 * carries `acceptDuplicateResolution`, and `projectSync.ts` sends the dry-run token only. The change that
 * makes the sync send it must rewrite THIS object; every sentence that depends on that gap is here.
 */
export const STOCK_PREP_KEPT_ROWS_COPY = Object.freeze({
  /** In the decision form, before saving. */
  choice: text(
    '目前再同步也写不进项目表，请联系管理员。',
    'Syncing cannot write them to the project sheet yet; contact an administrator.',
  ),
  /** Nothing is left to decide. */
  settled: text(
    '选了「几条都留着」的，目前再同步也写不进去，请联系管理员。',
    'Rows you chose to keep cannot be written by syncing yet; contact an administrator.',
  ),
  /** The queue page's notes. */
  note: text(
    '选「几条都留着」，表示这几行都要，但目前再同步也写不进去，要请管理员处理。',
    'Keep them all means you want every row, but syncing cannot write them yet; an administrator has to handle it.',
  ),
  /** Sync report, step 3: the plan still holds rows. */
  held: text(
    '先到「确认队列」逐条定下来。选「几条都留着」的,目前再同步也写不进去,请联系管理员;选另外两种的,要等源系统的数据改了再同步。如果上面那步「拿不准的交给人」没有跑成,这些行还没进队列,得先让它跑起来。',
    'Decide them one by one in the confirmation queue. Rows you keep cannot be written by syncing yet; contact an administrator. With either other choice, sync again only after the source data changes. If the step above (the one that queues them) did not run, they are not in the queue yet — that step has to run first.',
  ),
  /** Sync report, step 3: the write was refused or failed. */
  writeFailed: text(
    '如果在「确认队列」里选过「几条都留着」,目前写不进去,请联系管理员。其他情况可以再试一次,不会弄乱数据;还是没写成就不要再点,请联系管理员。',
    'If someone chose Keep them all in the confirmation queue, this cannot be written yet; contact an administrator. Otherwise try once more, which cannot scramble your data; if it still does not write, stop and contact an administrator.',
  ),
  /** Project page, next step after the last decision. */
  justDecided: text(
    '都定完了。选了「几条都留着」的,目前再同步也写不进去,请联系管理员;选了另外两种的,要等源系统的数据改了再同步。',
    'All decided. Rows you kept cannot be written by syncing yet; contact an administrator. With either other choice, sync again only after the source data changes.',
  ),
  /** The same, for someone who cannot sync. */
  justDecidedNoPull: text(
    '都定完了,请联系拉取人员。选了「几条都留着」的,目前同步还写不进去,要请管理员处理;选了另外两种的,要等源系统的数据改了再同步。',
    'All decided. Please contact a pull operator (拉取人员). Rows you kept cannot be written by syncing yet and need an administrator; with either other choice, the sync has to wait until the source data changes.',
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
