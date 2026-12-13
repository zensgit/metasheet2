import { describe, expect, it } from 'vitest'
import {
  BOARD_QUESTIONS,
  answerBoardQuestion,
  resolveBoardQuestion,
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
