function normalizedQuestion(question: string) {
  return question.trim().toLowerCase().replace(/[?.!。？！]+$/, '').trim().replace(/\s+/g, ' ')
}

export function isProcurementTableRequest(question: string) {
  return /^(create (a )?procurement (follow-up|follow up|tracking) table|(新建|创建)(一张|一个)?采购跟进表)$/.test(normalizedQuestion(question))
}

// Only exact, supported requests can run without asking the person to verify an interpretation.
export function exactBusinessAssistantIntent(question: string): 'view_count' | 'blank_table' | 'ai_fields' | 'ai_summary' | null {
  const normalized = normalizedQuestion(question)
  if (/^(how many (records|rows) (are (there )?)?in (the current|this) view|count (records|rows) in (the current|this) view|当前视图有多少(条记录|行|条|行记录)|当前视图记录数|统计当前视图记录数)$/.test(normalized)) return 'view_count'
  if (/^(create (a |an )?(blank|empty) table|(新建|创建)(一张|一个)?空表)$/.test(normalized) || isProcurementTableRequest(question)) return 'blank_table'
  if (/^(how do i use (this|the) ai field|explain (this|the) ai field|这个\s*ai\s*字段怎么用|ai\s*字段怎么用)$/.test(normalized)) return 'ai_fields'
  if (/^((create|configure|add) an? ai summary (field|column)|(配置|创建|添加)\s*ai\s*摘要(列|字段))$/.test(normalized)) return 'ai_summary'
  return null
}
