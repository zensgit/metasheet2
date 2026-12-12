import type { StockPreparationProjectBoard } from './projectBoard'

export const BOARD_QUESTIONS = [
  {
    id: 'active_rows',
    zh: '当前项目有多少有效备料行？',
    en: 'How many active stock-preparation rows are there?',
  },
  {
    id: 'pending_decisions',
    zh: '当前项目有多少待确认事项？',
    en: 'How many decisions are pending?',
  },
  {
    id: 'archive_batches',
    zh: '当前项目有多少个归档批次？',
    en: 'How many archive batches are there?',
  },
  {
    id: 'unanswered_purchases',
    zh: '哪些外购项还没回复？',
    en: 'Which purchased items are awaiting a reply?',
  },
  {
    id: 'unfinished_purchases',
    zh: '哪些采购还没完成？',
    en: 'Which purchases are unfinished?',
  },
  {
    id: 'bom_review_candidates',
    zh: 'BOM 改版后，哪些备料行需要复核？',
    en: 'Which stock-preparation rows should I review after a BOM change?',
  },
  {
    id: 'live_changes',
    zh: '现场刷新有哪些变化？',
    en: 'What changed in the live stock-preparation project?',
  },
  {
    id: 'archive_changes',
    zh: '最近两次归档快照有什么变化？',
    en: 'What changed between the latest archived snapshots?',
  },
  {
    id: 'missing_components',
    zh: '哪些 BOM 零件缺失，阻塞了拉取？',
    en: 'Which missing BOM components block the pull?',
  },
  {
    id: 'handoff_status',
    zh: '当前项目轮到哪个部门？',
    en: 'Which department has the current project handoff?',
  },
  {
    id: 'warehouse_status',
    zh: '仓库完成了吗？',
    en: 'Has warehouse work been completed?',
  },
] as const satisfies readonly { id: string; zh: string; en: string }[]

export type BoardQuestionId = typeof BOARD_QUESTIONS[number]['id']

export type ProcurementQuestionId = Extract<BoardQuestionId, 'unanswered_purchases' | 'unfinished_purchases'>
export type ChangeQuestionId = Extract<BoardQuestionId, 'live_changes' | 'archive_changes'>
export type OperationsQuestionId = Extract<BoardQuestionId, 'missing_components' | 'handoff_status' | 'warehouse_status'>
export type ProjectSummaryQuestionId = Exclude<BoardQuestionId, ProcurementQuestionId | ChangeQuestionId | OperationsQuestionId | 'bom_review_candidates'>

export function isOperationsQuestion(id: BoardQuestionId): id is OperationsQuestionId {
  return id === 'missing_components' || id === 'handoff_status' || id === 'warehouse_status'
}

export function isChangeQuestion(id: BoardQuestionId): id is ChangeQuestionId {
  return id === 'live_changes' || id === 'archive_changes'
}

export function isProcurementQuestion(id: BoardQuestionId): id is ProcurementQuestionId {
  return id === 'unanswered_purchases' || id === 'unfinished_purchases'
}

const EXTRA_ALIASES: Record<BoardQuestionId, readonly string[]> = {
  active_rows: [
    '有多少有效备料行',
    '这个项目有多少有效备料行',
    '有效备料行有多少',
    'How many active stock preparation rows are there',
    'How many active rows are there',
  ],
  pending_decisions: [
    '有多少待确认事项',
    '待确认事项有多少',
    'How many pending decisions are there',
    'How many items need confirmation',
  ],
  bom_review_candidates: ['BOM 改版复核', '按图号查备料', 'Review a BOM change'],
  live_changes: ['上次变了什么', '当前刷新计划是什么', '上次刷新变了什么'],
  archive_changes: ['上次归档变了什么', '有哪些归档变化'],
  unanswered_purchases: ['查未回复', '哪些采购项还没回复', '哪些外购项未回复', '哪些外购项还没有采购回复'],
  unfinished_purchases: ['哪些外购项未完成', '哪些采购尚未完成'],
  missing_components: ['缺哪些件', 'BOM 缺哪些件', '哪些零件找不到', 'Which components are missing', 'Which BOM parts are missing'],
  handoff_status: ['轮到谁', '现在轮到谁', '项目轮到哪个部门', 'Who is next', 'Whose turn is it'],
  warehouse_status: ['仓库完成情况', '仓库处理完了吗', '仓库还有多少没完成', 'Is warehouse work complete', 'What is the warehouse completion status'],
  archive_batches: [
    '有多少归档批次',
    '归档批次有多少',
    'How many archived batches are there',
    'How many snapshot batches have been archived',
  ],
}

function normalizeQuestion(text: string): string {
  return text.trim().toLowerCase().replace(/[?？]+$/, '').trimEnd()
}

const EXACT_QUESTIONS = new Map<string, BoardQuestionId>()
for (const question of BOARD_QUESTIONS) {
  for (const alias of [question.zh, question.en, ...EXTRA_ALIASES[question.id]]) {
    EXACT_QUESTIONS.set(normalizeQuestion(alias), question.id)
  }
}

export function resolveBoardQuestion(text: string): BoardQuestionId | null {
  if (text.length === 0 || text.length > 240) return null
  const normalized = normalizeQuestion(text)
  if (!normalized) return null
  return EXACT_QUESTIONS.get(normalized) ?? null
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm
}

export function answerBoardQuestion(
  id: ProjectSummaryQuestionId,
  board: StockPreparationProjectBoard,
  locale: string,
): string {
  const zh = locale === 'zh-CN'

  if (id === 'active_rows') {
    if (board.pullTargetReady !== true) {
      return zh
        ? '备料主表当前不可用，无法确定有效备料行数。'
        : 'The stock-preparation table is unavailable, so the active row count cannot be determined.'
    }
    const count = board.activePulledRowCount
    if (!validCount(count) || typeof board.pulledRowCountBounded !== 'boolean') {
      return zh ? '当前无法确认有效备料行数。' : 'The active stock-preparation row count is currently unavailable.'
    }
    const lowerBound = board.pulledRowCountBounded === true
    return zh
      ? `当前项目${lowerBound ? '至少有' : '有'} ${count} 行有效备料记录。`
      : `This project has ${lowerBound ? 'at least ' : ''}${count} active stock-preparation ${plural(count, 'row', 'rows')}.`
  }

  if (id === 'pending_decisions') {
    if (board.ledgerReady !== true) {
      return zh
        ? '确认账本当前不可用，无法确定待确认事项数。'
        : 'The confirmation ledger is unavailable, so the pending decision count cannot be determined.'
    }
    const count = board.pendingDecisionCount
    if (!validCount(count)) {
      return zh ? '当前无法确认待确认事项数。' : 'The pending decision count is currently unavailable.'
    }
    return zh
      ? `当前项目有 ${count} 个待确认事项。`
      : `This project has ${count} pending ${plural(count, 'decision', 'decisions')}.`
  }

  if (board.directoryReady !== true) {
    return zh
      ? '项目目录当前不可用，无法确定归档批次数。'
      : 'The project directory is unavailable, so the archive batch count cannot be determined.'
  }
  if (board.archivedSnapshotPresent === false) {
    return zh
      ? '管理员尚未为当前项目留存归档快照。'
      : 'No archived snapshot has been saved for this project yet.'
  }
  const count = board.snapshotBatchCount
  if (board.archivedSnapshotPresent !== true || !validCount(count)) {
    return zh ? '当前无法确认归档批次数。' : 'The archive batch count is currently unavailable.'
  }
  return zh
    ? `当前项目有 ${count} 个归档批次。`
    : `This project has ${count} archive ${plural(count, 'batch', 'batches')}.`
}
