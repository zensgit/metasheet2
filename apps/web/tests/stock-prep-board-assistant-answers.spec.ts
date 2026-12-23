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

describe('purchase filter corrections', () => {
  it.each([
    ['刚才说错了，只看没回复的，不管是否完成。', 'replace_unanswered'],
    ['我刚才说错了, 只看未回复的', 'replace_unanswered'],
    ['去掉未完成，只看没回复的', 'replace_unanswered'],
    ['改查未回复', 'replace_unanswered'],
    ['不是未完成，是未回复', 'replace_unanswered'],
    ['I meant unanswered purchases.', 'replace_unanswered'],
    ['Actually, show only unanswered purchases regardless of completion.', 'replace_unanswered'],
    ['Show only unanswered purchases, regardless of completion status.', 'replace_unanswered'],
    ['改查未完成', 'replace_unfinished'],
    ['不是未回复，是未完成', 'replace_unfinished'],
    ['改成只看没完成的', 'replace_unfinished'],
    ['I meant unfinished purchases.', 'replace_unfinished'],
    ['改为只看还没完成的', 'replace_unfinished'],
    ['去掉未回复条件，只看未完成的。', 'replace_unfinished'],
    ['只看没完成的，不管有没有回复', 'replace_unfinished'],
    ['Actually, show only unfinished purchases, regardless of reply status.', 'replace_unfinished'],
    ['Switch to unfinished purchases.', 'replace_unfinished'],
    ['去掉未完成条件', 'remove_unfinished'],
    ['Remove the unfinished filter', 'remove_unfinished'],
    ['取消未回复筛选条件', 'remove_unanswered'],
    ['Remove the unanswered filter', 'remove_unanswered'],
    ['撤销刚才的筛选', 'undo_filter'],
    ['撤销上一步筛选', 'undo_filter'],
    ['撤销筛选', 'undo_filter'],
    ['Undo last filter', 'undo_filter'],
    ['  UNDO the previous filter!  ', 'undo_filter'],
    ['刚才说错了，改查全部外购件', 'all_purchases'],
    ['全部外购件', 'all_purchases'],
    ['全部外购件有多少？', 'all_purchases'],
    ['一共有多少外购件？', 'all_purchases'],
    ['Count all purchases.', 'all_purchases'],
    ['How many purchases are there?', 'all_purchases'],
    ['查看所有外购项', 'all_purchases'],
    ['Show all purchases', 'all_purchases'],
    ['Actually, show me all purchased items.', 'all_purchases'],
  ])('routes the whole correction locally without introducing a model intent for %s', (text, command) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'command', command })
    expect(resolveBoardQuestion(text)).toBeNull()
  })

  it.each([
    ['只看未回复', 'unanswered'], ['只看没回复的', 'unanswered'], ['其中没回复的呢？', 'unanswered'],
    ['只看未完成', 'unfinished'], ['只看未完成的', 'unfinished'], ['只看外购项', 'purchased'],
    ['Which of these are unfinished?', 'unfinished'], ['Only purchased items', 'purchased'],
  ])('keeps the existing scope when there is no correction in %s', (text, command) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'command', command })
  })

  it.each([
    '去掉未完成的外购件', '把未完成条件改成已完成', '取消未回复的订单', '撤销上一步审批',
    '刚才说错了，改查其他项目的全部外购件', '改查全部外购件，按供应商分组', '全部外购件，顺便保存视图',
    '撤销刚才的筛选并提交', '去掉未完成，只看未完成的', '只看没回复的，不管是否回复',
    '改查未完成且未回复', '刚才说错了，只看没回复的，不管是否完成，只限今天',
    '不是改查未完成', '改查不是未回复的', '不要撤销刚才的筛选', '不要去掉未回复条件',
    '不是未完成，是未回复和未完成', 'I meant unfinished purchases for this week.',
    'Remove unanswered purchases.', 'Undo last filter and delete those items.',
    'Show all purchases across projects.', 'Show all purchases except mine.',
    '全部外购件有多少没回复？', '一共有多少逾期外购件？', 'How many purchases are there for vendor A?',
    'Actually, show only unanswered purchases regardless of reply status.',
    'Actually, show only unfinished purchases regardless of completion.',
    'Actually, show only unanswered and unfinished purchases.',
    'Show only unanswered purchases regardless of completion, and notify purchasing.',
    'Switch to not unfinished purchases.', 'Do not remove the unfinished filter.',
    'Actually, 改查未回复', '刚才说错了，show all purchases',
  ])('rejects conflicting conditions, edits and extra scope in %s', text => {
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
