import type { FollowUpItem } from '../api/businessAssistantFollowUp'
import type { FollowUpFilter } from './follow-up-reminders'

export const followUpFilterLabels = {
  all: ['全部', 'All'],
  open: ['待办', 'Open'],
  overdue: ['已逾期', 'Overdue'],
  today: ['今日到期', 'Due today'],
  undated: ['未设截止日', 'No due date'],
} as const satisfies Record<FollowUpFilter, readonly [string, string]>

export type FollowUpFormat = 'count' | 'list' | 'owners'
export type FollowUpRead = 'ready' | 'busy' | 'editing' | 'unavailable' | 'missing' | 'empty'

// The panel owns the permission-checked rows. The conversation only retains the filter and format.
export interface FollowUpPanel {
  selected: FollowUpFilter
  summary: {
    count: number
    rows: Pick<FollowUpItem, 'label' | 'owner' | 'dueDate'>[]
  } | null
  queryFollowUps: (filter: FollowUpFilter, isCurrent: () => boolean) => Promise<FollowUpRead>
}

type FollowUpRequest =
  | { kind: 'query'; filter: FollowUpFilter; format: FollowUpFormat }
  | { kind: 'disjoint' | 'unsupported' }

const questions: Record<FollowUpFilter, readonly string[]> = {
  all: ['查看全部', '显示全部', '全部事项', '清除筛选', '重新开始', 'show all', 'all items', 'clear filters', 'start over'],
  open: ['还有哪些待办', '哪些还没完成', '还有哪些没完成', '只看待办', '查看待办', 'open items', 'show open items', 'which are open'],
  overdue: ['哪些已逾期', '哪些已经逾期', '哪些已经过期了', '哪些逾期了', '哪些逾期', '只看逾期', '逾期的呢', 'show overdue items', 'which are overdue', 'which ones are overdue'],
  today: ['哪些今天到期', '今天有哪些到期', '今天到期的有哪些', '今天到期的呢', '只看今天到期的', 'which are due today', 'show items due today'],
  undated: ['哪些还没设截止日', '哪些还没设截止日期', '哪些没有截止日', '未设截止日的呢', 'which have no due date', 'show items without a due date'],
}

const countQuestions = new Set([
  '还有几条', '有几条', '多少条', '有多少条', '还有多少条', '一共几条', '这几条里有多少条', '统计当前事项',
  'how many', 'how many are left', 'how many of these are left', 'how many items', 'count these',
])
const ownerQuestions = new Set([
  '谁负责', '由谁负责', '负责人是谁', '这些谁负责', '分别由谁负责', '这几条分别谁在跟', '这些都谁管',
  'who is responsible', 'who owns these', 'who is looking after these', 'who is in charge of these', 'show owners',
])

/** Only explicit local commands can change a follow-up filter. No record values enter the interpreter. */
export function resolveFollowUpQuestion(question: string, selected: FollowUpFilter): FollowUpRequest {
  const text = question.trim().toLowerCase().replace(/[?.!。？！]+$/, '').trim().replace(/\s+/g, ' ')
  const local = text.replace(/^(?:(?:其中|这些里面|这些中)[，, ]*|(?:of these|among those|of those),? )/, '')
    .replace(/^which of these are /, 'which are ')
  if (countQuestions.has(local)) {
    return { kind: 'query', filter: selected, format: 'count' }
  }
  if (['列出来', '具体有哪些', '有哪些', '查看这些事项', 'list them', 'show these items', 'which ones'].includes(local)) {
    return { kind: 'query', filter: selected, format: 'list' }
  }
  if (ownerQuestions.has(local)) {
    return { kind: 'query', filter: selected, format: 'owners' }
  }
  const target = (Object.keys(questions) as FollowUpFilter[]).find(key =>
    questions[key].includes(local) || followUpFilterLabels[key].some(label => label.toLowerCase() === local),
  )
  if (!target) return { kind: 'unsupported' }
  if (text !== local && selected !== 'all' && target !== selected) {
    // Date groups are disjoint subsets of open work. “Of these” must never broaden a selection.
    if (target === 'all' || target === 'open') return { kind: 'query', filter: selected, format: 'list' }
    if (selected !== 'open') return { kind: 'disjoint' }
  }
  return { kind: 'query', filter: target, format: 'list' }
}
