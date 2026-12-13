import { describe, expect, it } from 'vitest'
import {
  BOARD_QUESTIONS,
  answerBoardQuestion,
  resolveBoardQuestion,
  resolvePurchaseCommand,
  routeBoardQuestion,
} from '../src/services/integration/stockPreparation/boardAssistant'
import type { StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

function board(overrides: Partial<StockPreparationProjectBoard> = {}): StockPreparationProjectBoard {
  return {
    tenantId: 'tenant-a',
    projectId: 'project-a',
    projectNo: 'P-001',
    projectName: 'Example',
    projectStatus: 'active',
    lastSyncRunId: 'run-a',
    snapshotBatchCount: 3,
    openExceptionCount: 0,
    heldLineCount: 0,
    readyLineCount: 17,
    archivedSnapshotPresent: true,
    pullTargetReady: true,
    pulledRowCount: 20,
    activePulledRowCount: 17,
    pulledRowCountBounded: false,
    lastChangedFromPlmAt: null,
    lastChangedFromPlmBounded: false,
    pendingDecisionCount: 4,
    lastExportAt: null,
    fillTarget: null,
    directoryReady: true,
    ledgerReady: true,
    ...overrides,
  }
}

describe('board question resolution', () => {
  it('exposes the supported questions in both languages', () => {
    expect(BOARD_QUESTIONS.map(question => question.id)).toEqual([
      'active_rows',
      'pending_decisions',
      'archive_batches',
      'unanswered_purchases',
      'unfinished_purchases',
      'bom_review_candidates',
      'live_changes',
      'archive_changes',
      'missing_components',
      'handoff_status',
      'warehouse_status',
    ])
    for (const question of BOARD_QUESTIONS) {
      expect(resolveBoardQuestion(question.zh)).toBe(question.id)
      expect(resolveBoardQuestion(question.en)).toBe(question.id)
    }
  })

  it.each([
    ['  有多少有效备料行？  ', 'active_rows'],
    ['how many ACTIVE rows are there?', 'active_rows'],
    ['待确认事项有多少？', 'pending_decisions'],
    ['How many items need confirmation?', 'pending_decisions'],
    ['归档批次有多少？', 'archive_batches'],
    ['How many snapshot batches have been archived?', 'archive_batches'],
    ['缺哪些件？', 'missing_components'],
    ['Which BOM parts are missing?', 'missing_components'],
    ['轮到谁？', 'handoff_status'],
    ['Whose turn is it?', 'handoff_status'],
    ['仓库处理完了吗？', 'warehouse_status'],
    ['Is warehouse work complete?', 'warehouse_status'],
  ])('matches only the complete registered alias %s', (text, id) => {
    expect(resolveBoardQuestion(text)).toBe(id)
  })

  it('rejects partial, compound, empty, and over-limit requests', () => {
    expect(resolveBoardQuestion('有效备料行')).toBeNull()
    expect(resolveBoardQuestion(`${BOARD_QUESTIONS[0].zh}${BOARD_QUESTIONS[1].zh}`)).toBeNull()
    expect(resolveBoardQuestion('How many active rows are there, and how many decisions are pending?')).toBeNull()
    expect(resolveBoardQuestion('   ')).toBeNull()
    expect(resolveBoardQuestion('x'.repeat(241))).toBeNull()
  })

  it('distinguishes a fresh purchase query, a scoped follow-up and an ambiguous batch', () => {
    expect(routeBoardQuestion('还没收到回复的外购件有哪些？')).toEqual({ kind: 'question', intent: 'unanswered_purchases' })
    expect(routeBoardQuestion('Which purchased items are still unfinished?')).toEqual({ kind: 'question', intent: 'unfinished_purchases' })
    expect(routeBoardQuestion('这批里还有哪些没做完？')).toEqual({ kind: 'command', command: 'unfinished' })
    expect(routeBoardQuestion('上一批有什么变化？')).toEqual({ kind: 'batch' })
    expect(routeBoardQuestion('What changed since the previous batch?')).toEqual({ kind: 'batch' })
  })

  it.each([
    '别的项目哪些外购件还没回复？', '哪些采购项还没办完？帮我改成完成。',
    '这批里还有哪些没做完？按供应商分组。', 'Which purchase lines are unfinished in all projects?',
    'Which purchases are awaiting a reply and incomplete?',
  ])('keeps qualifiers out of the local query and follow-up routes for %s', text => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'unrecognized' })
  })
})

describe('spoken purchase queries', () => {
  it('preserves the complete previously registered purchase vocabulary', () => {
    const groups = [
      ['unanswered_purchases', ['未回复', '没回复', '还没回复', '还没收到回复', '还没回音', '尚未收到回复'],
        ['are awaiting a reply', 'have no reply', 'are still waiting for a reply']],
      ['unfinished_purchases', ['未完成', '尚未完成', '还没完成', '没做完', '还没做完', '还没办完'],
        ['are unfinished', 'are still unfinished', 'are marked incomplete']],
    ] as const
    for (const [intent, zh, en] of groups) {
      for (const item of ['采购项', '外购项', '外购件', '采购']) {
        for (const state of zh) {
          for (const text of [`哪些${item}${state}`, `${item}有哪些${state}`, `${state}的${item}有哪些`]) {
            expect(resolveBoardQuestion(text), text).toBe(intent)
          }
        }
      }
      for (const item of ['purchases', 'purchased items', 'purchase lines']) {
        for (const state of en) expect(resolveBoardQuestion(`Which ${item} ${state}?`)).toBe(intent)
      }
    }
  })

  it.each([
    ['麻烦帮我看看当前项目外购件里哪些还没收到厂家答复呀？', 'unanswered_purchases'],
    ['请问采购回复栏哪几行还没填？', 'unanswered_purchases'],
    ['咱们这项目的外购料还有几件没办好？', 'unfinished_purchases'],
    ['请找出未办结的采购记录。', 'unfinished_purchases'],
    ['Could you show me the purchase orders we haven’t heard back on yet?', 'unanswered_purchases'],
    ['Please list all the bought-in parts with no vendor response.', 'unanswered_purchases'],
    ['What purchased parts aren’t marked as done yet?', 'unfinished_purchases'],
    ['Which    procurement records have not been completed?', 'unfinished_purchases'],
  ])('recognizes a complete read request %s', (text, intent) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'question', intent })
  })

  it.each([
    ['这几项当中，哪些还没人回？', 'unanswered'],
    ['麻烦帮我看看其中还没搞定的有哪些？', 'unfinished'],
    ['只看还没回话的', 'unanswered'],
    ['这里面还剩下几项呢？', 'count'],
    ['Out of these, which ones are still waiting for a response?', 'unanswered'],
    ['Of those, which purchase lines are still unfinished?', 'unfinished'],
    ['How many of those are remaining?', 'count'],
  ])('never turns a relative read into a new project search %s', (text, command) => {
    expect(resolvePurchaseCommand(text)).toBe(command)
    expect(resolveBoardQuestion(text)).toBeNull()
  })

  it('never drops a restriction or second clause from a recognized phrase', () => {
    for (const query of ['帮我看看哪些采购单还没回复', '这批里哪些还没办完', '哪些外购件还没收尾', '还剩几条']) {
      for (const prefix of ['其他项目', '不要查', '昨晚的', '刚归档的', '#']) {
        expect(routeBoardQuestion(prefix + query).kind).toBe('unrecognized')
      }
      for (const suffix of ['，只看今天的', '或未回复', '并提交', '，按金额排', '？顺便发给采购', '，仅甲厂']) {
        expect(routeBoardQuestion(query + suffix).kind).toBe('unrecognized')
      }
    }
    for (const query of ['Show unfinished purchases', 'Which of these are open', 'List purchases awaiting a reply']) {
      for (const suffix of [' and delete them', ' from last week', ' for all projects', ' and unanswered', ' except mine']) {
        expect(routeBoardQuestion(query + suffix).kind).toBe('unrecognized')
      }
    }
  })

  it.each([
    '外购件哪些还没回款？', '哪些供应商没有回复？', '采购还没勾选的有哪些？', '哪些采购已经完成？',
    '采购回复已填的有哪些？', '采购回复为空且未完成的有哪些？', '哪些外购件没到货？',
    'Whose purchase orders are unfinished?', 'Which replies are missing?', 'Cancel all unfinished purchases.',
    'Which parts have no reply?', 'Which purchases are not unanswered?', 'Show the purchases with no # reply.',
  ])('does not infer a supported status from %s', text => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'unrecognized' })
  })
})

describe('board answers', () => {
  it('answers exact active row counts bilingually, including zero and singular', () => {
    expect(answerBoardQuestion('active_rows', board(), 'zh-CN')).toBe('当前项目有 17 行有效备料记录。')
    expect(answerBoardQuestion('active_rows', board(), 'en-US')).toBe('This project has 17 active stock-preparation rows.')
    expect(answerBoardQuestion('active_rows', board({ activePulledRowCount: 0, pulledRowCount: 0 }), 'zh-CN')).toBe('当前项目有 0 行有效备料记录。')
    expect(answerBoardQuestion('active_rows', board({ activePulledRowCount: 1, pulledRowCount: 1 }), 'en-US')).toBe('This project has 1 active stock-preparation row.')
  })

  it('reports an unknown scope when an older response omits its coverage flags', () => {
    expect(answerBoardQuestion('active_rows', board({ pulledRowCountBounded: undefined }), 'zh-CN')).toBe('当前无法确认有效备料行数。')
    expect(answerBoardQuestion('archive_batches', board({ archivedSnapshotPresent: undefined }), 'zh-CN')).toBe('当前无法确认归档批次数。')
  })

  it('reports a bounded active row count as a lower bound', () => {
    expect(answerBoardQuestion('active_rows', board({ pulledRowCountBounded: true }), 'zh-CN')).toBe('当前项目至少有 17 行有效备料记录。')
    expect(answerBoardQuestion('active_rows', board({ pulledRowCountBounded: true }), 'en-US')).toBe('This project has at least 17 active stock-preparation rows.')
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])('does not present invalid active count %s as data', count => {
    const answer = answerBoardQuestion('active_rows', board({ activePulledRowCount: count }), 'en-US')
    expect(answer).toBe('The active stock-preparation row count is currently unavailable.')
  })

  it('does not turn an unreadable pull target into zero rows', () => {
    expect(answerBoardQuestion('active_rows', board({ pullTargetReady: false, activePulledRowCount: 0 }), 'zh-CN')).toBe('备料主表当前不可用，无法确定有效备料行数。')
    expect(answerBoardQuestion('active_rows', board({ pullTargetReady: false, activePulledRowCount: 0 }), 'en-US')).toBe('The stock-preparation table is unavailable, so the active row count cannot be determined.')
  })

  it('answers the union pending count only when the ledger is ready', () => {
    expect(answerBoardQuestion('pending_decisions', board(), 'zh-CN')).toBe('当前项目有 4 个待确认事项。')
    expect(answerBoardQuestion('pending_decisions', board(), 'en-US')).toBe('This project has 4 pending decisions.')
    expect(answerBoardQuestion('pending_decisions', board({ pendingDecisionCount: 0 }), 'zh-CN')).toBe('当前项目有 0 个待确认事项。')
    expect(answerBoardQuestion('pending_decisions', board({ ledgerReady: false, pendingDecisionCount: 0 }), 'en-US')).toBe('The confirmation ledger is unavailable, so the pending decision count cannot be determined.')
  })

  it.each([Number.NaN, Number.NEGATIVE_INFINITY, -1, 2.5])('rejects invalid pending count %s', count => {
    expect(answerBoardQuestion('pending_decisions', board({ pendingDecisionCount: count }), 'zh-CN')).toBe('当前无法确认待确认事项数。')
  })

  it('answers exact archive counts, including zero and singular', () => {
    expect(answerBoardQuestion('archive_batches', board(), 'zh-CN')).toBe('当前项目有 3 个归档批次。')
    expect(answerBoardQuestion('archive_batches', board(), 'en-US')).toBe('This project has 3 archive batches.')
    expect(answerBoardQuestion('archive_batches', board({ snapshotBatchCount: 0 }), 'en-US')).toBe('This project has 0 archive batches.')
    expect(answerBoardQuestion('archive_batches', board({ snapshotBatchCount: 1 }), 'en-US')).toBe('This project has 1 archive batch.')
  })

  it('distinguishes a missing snapshot from an unavailable directory', () => {
    expect(answerBoardQuestion('archive_batches', board({ archivedSnapshotPresent: false, snapshotBatchCount: 0 }), 'zh-CN')).toBe('管理员尚未为当前项目留存归档快照。')
    expect(answerBoardQuestion('archive_batches', board({ archivedSnapshotPresent: false, snapshotBatchCount: 0 }), 'en-US')).toBe('No archived snapshot has been saved for this project yet.')
    expect(answerBoardQuestion('archive_batches', board({ directoryReady: false, archivedSnapshotPresent: false }), 'zh-CN')).toBe('项目目录当前不可用，无法确定归档批次数。')
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])('rejects invalid archive count %s', count => {
    expect(answerBoardQuestion('archive_batches', board({ snapshotBatchCount: count }), 'en-US')).toBe('The archive batch count is currently unavailable.')
  })
})
