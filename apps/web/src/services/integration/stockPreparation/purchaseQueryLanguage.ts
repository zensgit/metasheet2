import type { AssistantPurchaseQuery } from '../../../multitable/api/client'

export type PurchaseFilters = AssistantPurchaseQuery['filters']
export type PurchaseFilterCommand =
  | { kind: 'refine'; filters: PurchaseFilters; showCount: boolean; replace?: true }
  | { kind: 'remove'; field: 'supplier' | 'replyDate' }

type PurchaseQuery =
  | { kind: 'query'; intent: AssistantPurchaseQuery['intent']; filters: PurchaseFilters; showCount: boolean }
  | PurchaseFilterCommand
  | { kind: 'clarify' }

function validDay(value: string): boolean {
  if (value.startsWith('0000-')) return false
  const day = new Date(value + 'T00:00:00Z')
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value
}

// A supplier is an exact, case-sensitive value. Replace it before processing
// punctuation, count words or status words that could be part of its name.
const supplierClause = /(?:供应商(?:名称)?\s*(?:为|是|[:：=])?|\b(?:supplier|vendor)(?: is|[:=])?)\s*(?:"([^"“”]+)"|“([^"“”]+)”)/i
const dateClause = /(?:(?:采购)?回复日期\s*(为|是|在|从|自|[:：])?|\b(?:purchase )?reply date(?: (on|is|from))?[: ]+)\s*(\d{4}-\d{2}-\d{2})(?:\s*(?:到|至|through |to )\s*(\d{4}-\d{2}-\d{2}))?/i

function readConditions(input: string, filters: PurchaseFilters): string | undefined {
  const supplier = supplierClause.exec(input)
  // Only the parser can insert the two placeholders outside a quoted value.
  if (/[@#]/.test(supplier ? input.replace(supplier[0], '') : input)) return
  if (supplier) {
    const name = (supplier[1] ?? supplier[2]).trim()
    if (!name || name.length > 120) return
    filters.supplier = name
    input = input.replace(supplier[0], '@')
  }
  const date = dateClause.exec(input)
  if (date) {
    const [, zh, en, from, to] = date
    if (!to && (zh === '从' || zh === '自' || en?.toLowerCase() === 'from')) return
    if (!validDay(from) || (to && (!validDay(to) || from > to))) return
    filters.replyDateFrom = from
    filters.replyDateTo = to ?? from
    input = input.replace(date[0], '#')
  }
  return input.toLowerCase().replace(/\s+/g, ' ').replace(/ ?[，,] ?/g, ',')
}

function readStatus(value: string): AssistantPurchaseQuery['intent'] | undefined {
  if (/^(?:全部|所有|all)?$/.test(value)) return 'all_purchases'
  if (/^(?:未回复|没回复|unanswered)$/.test(value)) return 'unanswered_purchases'
  if (/^(?:未完成|没完成|unfinished)$/.test(value)) return 'unfinished_purchases'
  if (/^(?:未回复且未完成|未完成且未回复|unanswered and unfinished|unfinished and unanswered)$/.test(value)) {
    return 'unanswered_unfinished_purchases'
  }
}

function chineseRead(frame: string, filters: PurchaseFilters): PurchaseQuery | undefined {
  frame = frame.replace(/ *([@#]) */g, '$1')
  const request = frame.replace(/^(?:请)?(?:列出|查询|查看|查|统计)?/, '')
  const question = /,?(?:有哪些|有哪几条|(?:一共|总共)?有(?:多少[条项行]?|几[条项行]))(.*)$/.exec(request)
  const body = question ? request.slice(0, question.index) : request
  const showCount = question ? !question[0].includes('哪') : /^请?统计/.test(frame)
  const predicate = question?.[1] ?? ''
  if (/^(?:其中|只看|改为只看|改看)[@#](?:[,且和]?[@#])?的?$/.test(body)) {
    if (!predicate) return { kind: 'refine', filters, showCount, ...(/^改/.test(body) ? { replace: true } : {}) }
    return
  }
  const subject = body.replace(/^[@#](?:[,且和]?[@#])?[的,]?/, '')
  const status = /^(.*?)(?:的)?(?:外购件|外购项|采购项|采购单)$/.exec(subject)?.[1]
  if (status === undefined || (status && predicate)) return
  const intent = readStatus(status || predicate)
  if (intent) return { kind: 'query', filters, intent, showCount }
}

function englishRead(frame: string, filters: PurchaseFilters): PurchaseQuery | undefined {
  const request = frame.replace(/^please /, '')
  const showCount = /^(?:how many|count) /.test(request)
  const body = request.replace(/^(?:(?:list|show)(?: me)?|count|how many|which) /, '')
  if (/^(?:only|filter by|switch to) [@#](?: and [@#])?$/.test(body)) {
    return { kind: 'refine', filters, showCount, ...(body.startsWith('switch to ') ? { replace: true } : {}) }
  }
  const [selection, predicate = '', extra] = body.split(' are ')
  if (extra !== undefined) return
  const subject = selection.replace(/(?: (?:from|for|with) @)?(?: (?:and |with |and with )?#)?$/, '')
  const purchase = /^(?:(.+) )?(?:purchases|purchase orders|purchased items)$/.exec(subject)
  if (!purchase || (purchase[1] && predicate)) return
  const intent = readStatus(purchase[1] || predicate)
  if (intent) return { kind: 'query', filters, intent, showCount }
}

// Called after the ordinary board router. A concrete but malformed criterion
// must stay local. Never answer a less restrictive version of the question.
export function parsePurchaseQuery(text: string, inPurchaseConversation = false): PurchaseQuery | undefined {
  if (text.length > 240) return { kind: 'clarify' }
  const input = text.trim().replace(/[。.!！?？]+$/, '').trimEnd()
  if (/^(?:(?:去掉|移除|取消)供应商(?:条件|筛选|筛选条件)|remove (?:the )?(?:supplier|vendor) filter)$/i.test(input)) {
    return { kind: 'remove', field: 'supplier' }
  }
  if (/^(?:(?:去掉|移除|取消)(?:采购)?回复日期(?:条件|筛选|筛选条件)|remove (?:the )?reply date filter)$/i.test(input)) {
    return { kind: 'remove', field: 'replyDate' }
  }
  const purchaseDate = (inPurchaseConversation || /采购|外购|外采|\bpurchas\w*|procurement/i.test(input))
    && /\d{4}[-/年]\d{1,2}[-/月]\d/.test(input)
  const details = purchaseDate || /回复日期|\breply date\b|供应商(?!分(?:开|组)|还|回复|答复)\s*\S|\b(?:supplier|vendor)(?:[:="“]|\s+(?!reply\b|response\b)\S)/i.test(input)
  if (/[\p{Cc}\p{Cf}]/u.test(input)) return details ? { kind: 'clarify' } : undefined
  const filters: PurchaseFilters = {}
  const frame = readConditions(input, filters)
  if (!frame) return details ? { kind: 'clarify' } : undefined
  const read = chineseRead(frame, filters) ?? englishRead(frame, filters)
  if (read && (filters.supplier || filters.replyDateFrom
    || (read.kind === 'query' && read.intent === 'unanswered_unfinished_purchases'))) return read
  if (details || filters.supplier || filters.replyDateFrom) return { kind: 'clarify' }
}
