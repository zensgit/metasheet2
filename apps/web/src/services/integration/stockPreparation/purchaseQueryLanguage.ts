import type { AssistantPurchaseQuery } from '../../../multitable/api/client'
import { purchaseOrderRow } from './purchaseEnglish'

export type PurchaseFilters = AssistantPurchaseQuery['filters']
type PurchaseStatus = Exclude<AssistantPurchaseQuery['intent'], 'all_purchases'>
export type PurchaseFilterCommand =
  | { kind: 'refine'; filters: PurchaseFilters; showCount: boolean; status?: PurchaseStatus; replace?: true }
  | { kind: 'remove'; field: 'supplier' | 'replyDate' | 'delivery' | 'groupSupplier' }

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
const dateClause = /(?:(?:采购)?回复日期\s*(为|是|在|从|自|[:：])?|\b(?:a )?(?:purchase )?reply date(?: (on|is|of|from))?[: ]+)\s*(\d{4}-\d{2}-\d{2})(?:\s*(?:到|至|through |to )\s*(\d{4}-\d{2}-\d{2}))?/i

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
  // Only consume complete grouping requests, never sorting or a named buyer.
  input = input.replace(/^(?:把)?(没完成|未完成|没回复|未回复)采购的(?:料|物料|外购件)按供应商分开列出(?:来)?(?:好吗)?$/, '按供应商分组$1的外购件')
  const grouping = /^(?:请)?按供应商(?:分组(?:统计)?|汇总|统计)[，, ]*|[，, ]*按供应商(?:分组(?:统计)?|汇总|统计)$| (?:grouped )?by supplier$|^group (.+) by supplier$/i
  if (grouping.test(input)) {
    filters.groupSupplier = true
    input = input.replace(grouping, (_, body?: string) => body ?? '')
  }
  // Extract the quoted supplier before reading amounts or dates inside its name.
  const sum = /(?:的)?(?:采购)?金额(?:合计|总计|一共|总共)?(?:是|为|有)?多少(?:元|钱)?$|^(?:what is the |what's the |show the )?total (?:purchase )?amount (?:in cny )?(?:of|for) /i
  if (sum.test(input)) {
    filters.sumCny = true
    input = input.replace(sum, '')
  }
  input = input.replace(/^(哪些|有多少行|有几条)(外购件|采购项)(?:的)?交期(?:已经|已)?逾期了?$/, '交期逾期的$2$1')
    .replace(/^(?:采购|外购)(?:已)?逾期的(有哪些|有几条|有多少行)$/, '交期逾期的外购件$1')
    .replace(/^(?:其中|只看)(?:已)?逾期的?(有哪些|有几条|有多少行)?$/, '只看交期逾期$1')
    .replace(/^(本周|下周|本月底前|月底前|月底当天)(?:的)?(外购件|采购项)/, '$1交货的$2')
  const relative = /(?:承诺交期|交期|交货日期)(?:为|在|是)?(本周|这周|下周|本月底前|月底前|本月底当天|月底当天|本月底|月底|已?逾期)|(本周|这周|下周|本月底前|月底前|本月底当天|月底当天|本月底|月底)(?:交货|到期|交付)|\b(?:due |with (?:a )?(?:promised )?delivery date )(this week|next week|by (?:the )?end of (?:this|the) month|on the last day of (?:this|the) month|overdue)\b|\b(overdue)\b/i
  const match = relative.exec(input)
  if (match) {
    const term = (match[1] || match[2] || match[3] || match[4]).toLowerCase()
    filters.deliveryWindow = /逾期|overdue/.test(term) ? 'overdue'
      : /下周|next week/.test(term) ? 'nextWeek'
      : /本周|这周|this week/.test(term) ? 'thisWeek'
      : /当天|last day/.test(term) ? 'monthEnd' : 'throughMonthEnd'
    if (match[3] || match[4]) {
      input = input.replace(match[0], '').replace(/ +/g, ' ').trim().replace(/ (?:that )?are$/i, '')
      if (/^(?:only|of these|of those|among them|switch to)$/i.test(input)) input += ' #'
    } else input = input.replace(match[0], '#')
  }
  const delivery = /(?:承诺交期|交期|交货日期)|\b(?:promised )?delivery date\b/i
  const promised = delivery.test(input)
  if (promised) {
    if (dateClause.test(input)) return
    input = input.replace(delivery, value => /[a-z]/i.test(value) ? 'reply date' : '回复日期')
    if (!dateClause.test(input)) return
  }
  const date = dateClause.exec(input)
  if (date) {
    const [, zh, en, from, to] = date
    if (!to && (zh === '从' || zh === '自' || en?.toLowerCase() === 'from')) return
    if (!validDay(from) || (to && (!validDay(to) || from > to))) return
    if (promised) {
      filters.deliveryFrom = from
      filters.deliveryTo = to ?? from
    } else {
      filters.replyDateFrom = from
      filters.replyDateTo = to ?? from
    }
    input = input.replace(date[0], '#')
  }
  return input.toLowerCase().replace(/\s+/g, ' ').replace(/ ?[，,] ?/g, ',')
}

// Each part is bounded by a row noun or a question word. Accept only a
// single complete status phrase, so an extra predicate cannot disappear.
function readStatus(parts: string[]): AssistantPurchaseQuery['intent'] | undefined {
  const [value = '', extra] = parts.filter(Boolean)
  if (extra) return
  if (/^(?:全部|所有|all)?$/.test(value)) return 'all_purchases'
  // Paired conjunctions apply only to the two statuses. A disjunction,
  // repeated status or additional predicate must not become an intersection.
  const paired = value
    .replace(/^(?:既|又)((?:没(?:有)?|未)(?:回复|完成))(?:也|又)((?:没(?:有)?|未)(?:回复|完成))$/, '$1且$2')
    .replace(/^both (unanswered|unfinished|incomplete) and (unanswered|unfinished|incomplete)$/, '$1 and $2')
  const states = paired.split(/(?:并)?且| and /).map(state => state.replace(/^(?:还|仍然|仍)|^still /, ''))
  const unanswered = states.some(state => /^(?:(?:未|尚未|没(?:有)?)回复|unanswered)$/.test(state))
  const unfinished = states.some(state => /^(?:(?:未|尚未|没(?:有)?)完成|unfinished|incomplete)$/.test(state))
  if (states.length === 2 && unanswered && unfinished) return 'unanswered_unfinished_purchases'
  if (states.length !== 1) return
  if (unanswered) return 'unanswered_purchases'
  if (unfinished) return 'unfinished_purchases'
}

function selection(
  parts: string[], filters: PurchaseFilters, showCount: boolean, relative: boolean, replace: boolean,
): PurchaseQuery | undefined {
  const intent = readStatus(parts)
  if (!intent) return
  if (!relative) return { kind: 'query', filters, intent, showCount }
  // "All" in a relative clause could mean clearing existing status filters.
  if (intent === 'all_purchases' && parts.some(Boolean)) return
  return {
    kind: 'refine', filters, showCount,
    ...(intent !== 'all_purchases' ? { status: intent } : {}),
    ...(replace ? { replace: true } : {}),
  }
}

// A recognized field can precede or follow a status, but it must not
// splice together two fragments of an unrecognized word.
function chinesePredicate(part: string): string {
  return part.replace(/^(?:[@#](?:,|、|并且|且|和|的)?){1,2}/, '')
    .replace(/(?:(?:,|、|并且|且|和|的)?[@#]){1,2}的?$/, '')
    .replace(/的$/, '')
}

function chineseRead(frame: string, filters: PurchaseFilters): PurchaseQuery | undefined {
  frame = frame.replace(/ *([@#]) */g, '$1')
  const request = frame.replace(/^(?:请)?(?:帮我)?(?:列出|查询|查看|查一下|查|统计(?:一下)?)?/, '')
  const relative = /^(?:(?:那?其中|这些之中|这批里|这里面|这些里面),?(?:再?只看)?|再?只看|追加筛选[:：]?|再加上?|改为只看|改成只看|改看|改查)/.exec(request)
  const body = request.slice(relative?.[0].length ?? 0)
  // The answer counts visible rows, not distinct orders (单) or physical units (件).
  const question = /,?(?:有?哪些|有?哪几[条项行]|(?:一共|总共)?还?有(?:多少[条项行]?|几[条项行]))/.exec(body)
  const showCount = question ? !question[0].includes('哪') : /^请?(?:帮我)?统计/.test(frame)
  const subject = /(?:外购件|外购项|采购项|采购单|采购订单)(?:里|中)?,?/
  if (!relative && !subject.test(body)) return
  if (/(?:并?且|和|、|的|,){2}|,$/.test(body)) return
  const parts = body.split(subject)
  if (parts.length > 2) return
  const predicates = parts.flatMap(part => question ? part.split(question[0]) : part)
  if (predicates.length > parts.length + 1 || predicates.some(part => /^(?:并?且|和|、|的)|(?:且|和|、)的?$/.test(part))) return
  return selection(predicates.map(chinesePredicate), filters, showCount, !!relative, !!relative?.[0].startsWith('改'))
}

// A supplier may follow "from". A date range needs both endpoints inside
// the date clause, so "from reply date X" must never become one day.
const englishFields = /^(?:(?:from|for|with) @|with #)(?:(?: |,)(?:and )?(?:(?:from|for|with) @|with #|[@#]))?$/

function englishPredicate(part: string): string | undefined {
  if (englishFields.test(part)) return ''
  const fields = part.search(/ (?:from|for|with) /)
  if (fields < 0) return part
  if (englishFields.test(part.slice(fields + 1))) return part.slice(0, fields)
}

function englishRead(frame: string, filters: PurchaseFilters): PurchaseQuery | undefined {
  const request = frame.replace(/^please /, '')
    .replace(/^((?:from|for) @|with #),((?:how many|which|count|show|list) .+)$/, '$2 $1')
  const showCount = /^(?:how many|count) /.test(request)
  const body = request.replace(/^(?:(?:list|show)(?: me)?|count|how many|which) /, '')
  const relative = /^(?:only|(?:also )?filter by|add filter:|switch to|(?:of|among) (?:these|those|them)) /.exec(body)
  const subject = body.slice(relative?.[0].length ?? 0)
  const [before, after, extra] = subject.split(/\b(?:purchases|purchase orders|purchased items)\b/)
  if (extra !== undefined || (!relative && after === undefined)) return
  const replace = relative?.[0] === 'switch to '
  if (after === undefined && /^[@#](?: and [@#])?$/.test(before)) {
    return selection([], filters, showCount, true, replace)
  }
  const [fields, predicate, repeated] = (after ?? before).trim().split(/\b(?:that )?are /)
  if (repeated !== undefined || predicate?.startsWith('with ')) return
  // A post-noun status needs "are". A bare filter value is valid only as
  // a follow-up ("only supplier ..."), never as a complete predicate.
  const bareStatus = after === undefined && predicate === undefined
  if (!bareStatus && fields && !englishFields.test(fields.trim())) return
  const status = englishPredicate(predicate ?? (bareStatus ? fields : ''))
  if (status === undefined) return
  return selection([after === undefined ? '' : before.trim(), status], filters, showCount, !!relative, replace)
}

// Explicitly unsupported operations must not become a suggested unfiltered read.
export function purchaseLimit(question: string): 'scope' | 'write' | 'decision' | 'order' | undefined {
  const text = question.trim()
  if (!/采购|外购|供应商|日报|项目风险|\b(?:purchas\w*|procurement|supplier|project risk)\b/i.test(text)) return
  if (/跨项目|全部项目|所有项目|各项目|另一个项目|另一项目|别的项目|其他项目|其它项目|多个项目|不同项目|跨多个项目|跨几个项目|跨所有项目|全公司|所有的项目|全部的项目|\bacross (?:all |every |multiple )?projects?\b/i.test(text)) return 'scope'
  if (/下单(?:的)?(?:决定|决策|判断|选择|安排|确认|审核)|(?:替我|帮我|代我).{0,12}下单/.test(text)) return 'decision'
  if (/日报.{0,18}(?:发我|发一|发吗|再发|发吧|寄出)|采购记录.{0,18}(?:更新|补全|能改|改动|改掉)/.test(text)) return 'write'
  if (/删除|删掉|移除|清掉|清空|发给|发送|转发|群发|发出|寄给|发到|发一份|批量改|修改|更改|改成|改为|改下|改一下|更新(?:一下|下)?(?:采购|外购)|标记为|写入|\b(?:delete|send|email|erase|update|set all)\b/i.test(text)) return 'write'
  if (/该不该|应不应该|是否应该|要不要下单|决定下单|帮我下单|替我下单|是否下单|能不能下单|该下单|要下单吗|决定是否|\bshould (?:we|i)\b/i.test(text)) return 'decision'
  if (/降序|升序|排序|\b(?:sort by|show only the first)\b/i.test(text)) return 'order'
}

function reportKind(input: string): PurchaseFilters['report'] {
  const text = input.replace(/^(?:请|帮我)?(?:生成|查看|分析|汇总|出一份|看看)?(?:一下)?/, '')
  if (/^(?:(?:本|当前)?项目(?:采购)?(?:交付)?风险(?:分析|有哪些)?|采购风险(?:分析)?|哪些物料可能影响交付|(?:show |review )?project (?:delivery )?risks?)$/i.test(text)) return 'risk'
  if (/^(?:供应商履约(?:情况|分析|进度)?|供应商逾期占比|(?:show |review )?supplier performance)$/i.test(text)) return 'suppliers'
  if (/^(?:(?:今日|今天的?)?采购日报|(?:show )?(?:daily (?:purchase|procurement) report|procurement daily report))$/i.test(text)) return 'daily'
}

// Accept a complete, single-purpose follow-up only. Consume known words
// left to right instead of removing arbitrary text around a matched keyword.
const readWords = [
  '能不能', '可不可以', '麻烦', '请问', '帮忙', '帮我', '帮咱们', '给我', '让我', '能否', '可以', '请', '想知道', '想看',
  '查看', '查询', '看看', '看下', '找出', '查找', '查查', '列出', '列举', '列下', '筛选', '筛出', '显示', '统计', '数数',
  '汇总', '说说', '告诉我', '调出', '一下', '出来', '只', '看', '列', '查', '找', '筛', '把', '下',
  '现在', '目前', '当前', '还有', '要在', '于', '一共', '总共', '都', '还', '有', '是', '在', '的', '了', '呢', '吗', '啊', '吧',
  '哪些', '哪几', '多少', '什么', '几', '那些', '这些', '这批', '其中', '这里面', '这里', '里面', '当中', '里', '中', '那', '这', '个',
  '采购订单', '采购单', '外购物料', '采购物料', '外购件', '采购项', '外购项', '采购', '外购', '订单', '物料', '零件', '材料',
  '清单', '明细', '列表', '记录', '条目', '单子', '那边', '这边', '货物', '东西', '产品', '行', '条', '项', '单', '件', '货', '料',
].sort((a, b) => b.length - a.length)

function onlyReadWords(s: string, words = readWords) {
  while (s) {
    const word = words.find(w => s.startsWith(w))
    if (!word) return false
    s = s.slice(word.length)
  }
  return true
}

const pendingWord = /(?:尚未|仍未|还未|还没|没|未)(?:有)?(?:交付|交货|交齐|交完|完成|完工|完结|办完|做完|办结|收尾|搞定|结束|交)|待交货|待完成/
const weekWord = /[本这上下](?:周|个?星期|个?礼拜)/
const deliveryWords = [
  ...readWords, '得', '该', '先', '就', '要', '那部分', '之内', '内', '来着', '是啥', '呀', '呗',
  '安排', '排上', '排着', '排期', '落在', '那波', '这波', '整周', '紧接着', '剩下', '眼下', '列出来',
  '还欠着', '还挂着', '说',
].sort((a, b) => b.length - a.length)

// A spoken week replaces just the delivery window. Consume one delivery
// predicate and reject any remaining qualifications, dates or second week.
function deliveryWeek(input: string) {
  const week = input.match(weekWord)?.[0]
  if (!week || week.startsWith('上') || /几号|哪天|几交|何时|什么时候|什么日期|日期是什么|交期是什么|周几|星期几|礼拜几/.test(input)) return
  const rest = input.replace(week, '')
  if (weekWord.test(rest)) return
  const predicate = /(?:会影响|需要|要|应|计划|承诺|预计)?(?:交货日期|交付日期|到期要交|到期|交货期|交货|交付|交期|(?:没|未)?交(?:上来|完)?)|要到货/
  if (!/^(?:那|改看)?呢?$/.test(rest) && (!predicate.test(rest) || !onlyReadWords(rest.replace(predicate, ''), deliveryWords))) return
  return week.startsWith('下') ? 'nextWeek' : 'thisWeek'
}

const tierWord = /紧急|需要关注|正常跟进/

export type WeeklyPurchase = {
  kind: 'weekly'
  filters: { supplier?: string; deliveryWindow: 'thisWeek' | 'nextWeek' }
  verifySupplier: boolean
}

// The two clauses must ask for one unfinished count and one subset of
// that count. Never pass a leftover clause to a model or an unfiltered read.
export function parseWeeklyPurchase(text: string, suppliers?: (string | null)[]): WeeklyPurchase | { kind: 'clarify' } | undefined {
  if (text.length > 240 || !pendingWord.test(text) || !weekWord.test(text)) return
  const input = text.trim().replace(/[。.!！?？]+$/, '').trim()
  const clauses = input.split(/[？?。.！!，,；;]|(?=其中)/).map(part => part.trim()).filter(Boolean)
  if (clauses.length < 2 || !pendingWord.test(clauses[0])) return
  const clarify = { kind: 'clarify' } as const
  if (clauses.length !== 2 || weekWord.test(clauses[0]) || /[\p{Cc}\p{Cf}@#~]/u.test(input)) return clarify
  const second = clauses[1].replace(/ /g, '')
  const deliveryWindow = deliveryWeek(second)
  if (!deliveryWindow || !/交货|交期|交付|到期|要交/.test(second)) return clarify

  // Only the three placeholders may follow a supplier name. No arbitrary
  // operation, extra filter or second status may follow the first token.
  const first = clauses[0].replace(/^(?:请问|请帮我|帮我|麻烦|请)?(?:查一下|看看|统计一下)?/, '')
  const frame = first.replace(/(?:一共|总共)?还?有?(?:多少[条行项]?|几[条行项])/, '#')
    .replace(pendingWord, '~').replace(/外购件|外购项|采购订单|采购项|采购单|外购|采购/, '@')
  const start = frame.search(/[#~@]/)
  if (start < 0 || !frame.includes('#') || !frame.includes('~')
    || !/^[#~@](?:的?[#~@]){1,2}的?$/.test(frame.slice(start))) return clarify
  const name = frame.slice(0, start).replace(/的$/, '')
  if (!name) return frame.includes('@') ? { kind: 'weekly', filters: { deliveryWindow }, verifySupplier: false } : clarify
  const quoted = supplierClause.exec(name)
  const supplier = quoted ? (quoted[1] ?? quoted[2]).trim() : name.replace(/^供应商/, '')
  if (!supplier || supplier.length > 120 || (quoted && quoted[0] !== name)) return clarify
  if (!quoted && (!/^[\p{Script=Han}a-zA-Z0-9]{2,24}$/u.test(supplier)
    || /项目|公司所有|全部|所有|同时|或者|以及|和|与|其中|这些|另外|订单|物料|仓库|回复|付款|库存|到货|通知|提交|改|删|发给|确认|撤销|转交|下单|催|帮我|只看|去掉|不要|按/.test(supplier)
    || purchaseLimit('采购' + supplier))) return clarify
  if (!quoted && suppliers && !suppliers.includes(supplier)) return clarify
  return { kind: 'weekly', filters: { supplier, deliveryWindow }, verifySupplier: !quoted && !suppliers }
}

export function reportFollowUp(text: string, suppliers: (string | null)[], scoped: boolean): PurchaseQuery | undefined {
  if (text.length > 160) return
  const input = text.trim().replace(/[。.!！?？]+$/, '').replace(/[，,\s]/g, '')
  if (suppliers.length && pendingWord.test(input) && !/[“”"]/.test(input)) {
    const matches = suppliers.filter((s): s is string => !!s && input.includes(s))
    // Resolve only a unique, visible supplier. Never take a partial name.
    if (matches.length !== 1) return { kind: 'clarify' }
    const supplier = matches[0]
    const rest = input.replace(supplier, '').replace('供应商', '').replace(pendingWord, '')
    if (!onlyReadWords(rest)) return { kind: 'clarify' }
    return { kind: 'query', intent: 'unfinished_purchases', filters: { supplier }, showCount: true }
  }
  if (weekWord.test(input) && (scoped || /^(?:其中|这些|这里面|这批里|里面)/.test(input))) {
    const deliveryWindow = deliveryWeek(input)
    if (scoped && deliveryWindow) {
      return { kind: 'refine', filters: { deliveryWindow }, showCount: true, replace: true }
    }
    if (/^(?:其中|这些|这里面|这批里|里面)/.test(input) || !/本周|下周/.test(input)) return { kind: 'clarify' }
  }
  const level = input.match(tierWord)?.[0]
  if (level && scoped) return { kind: 'clarify' }
  if (level) {
    const rest = input.replace(level, '').replace(/风险等级|风险级别|风险|级别|等级/, '').replace(/属于|为/, '').replace(/类|档|级/, '')
    if (!onlyReadWords(rest)) return
    const tier = level === '紧急' ? 'urgent' : level === '需要关注' ? 'attention' : 'routine'
    return { kind: 'query', intent: 'all_purchases', filters: { report: 'risk', tier }, showCount: true }
  }
}

// Called after the ordinary board router. A concrete but malformed criterion
// must stay local. Never answer a less restrictive version of the question.
export function parsePurchaseQuery(text: string, inPurchaseConversation = false): PurchaseQuery | undefined {
  if (text.length > 240) return { kind: 'clarify' }
  const input = text.trim().replace(/[。.!！?？]+$/, '').trimEnd()
  const report = reportKind(input)
  if (report) return { kind: 'query', intent: 'all_purchases', filters: { report }, showCount: true }
  if (/采购日报|项目风险|采购风险|供应商履约|供应商逾期占比|project (?:delivery )?risks?|daily (?:purchase|procurement) report|supplier performance/i.test(input)
    && !supplierClause.test(input)) return { kind: 'clarify' }
  if (/^(?:(?:请)?分析(?:一下)?采购异常(?:情况)?|采购异常有哪些|(?:show|review) (?:purchasing|procurement) exceptions)$/i.test(input)) {
    return { kind: 'query', intent: 'unfinished_purchases', filters: {}, showCount: true }
  }
  if (/^(?:(?:请)?分析采购逾期原因|采购为什么逾期了?|哪些采购逾期了?[，,]原因是什么|why are purchases overdue|explain overdue purchases)$/i.test(input)) {
    return { kind: 'query', intent: 'unfinished_purchases', filters: { deliveryWindow: 'overdue' }, showCount: true }
  }
  const summary = /^(?:请统计|统计)?(本周|下周)(?:供应商交付汇总|各供应商交付情况|交货金额按供应商汇总)$|^按供应商汇总(本周|下周)交货金额$|^(?:summarize supplier deliveries|group delivery amounts by supplier for) (this week|next week)$/i.test(input)
  if (summary) {
    const deliveryWindow = /下周|next week/i.test(input) ? 'nextWeek' : 'thisWeek'
    const sum = /金额|amounts/i.test(input)
    return { kind: 'query', intent: 'all_purchases', showCount: !sum,
      filters: { deliveryWindow, groupSupplier: true, ...(sum ? { sumCny: true } : {}) } }
  }
  if (/采购异常|采购逾期|供应商交付|\b(?:purchasing exceptions|procurement exceptions|supplier deliveries|overdue purchases)\b/i.test(input)
    && !supplierClause.test(input) && !/^(?:show|list|which|how many|count) overdue purchases/i.test(input)) return { kind: 'clarify' }
  if (/^(?:(?:去掉|移除|取消)供应商(?:条件|筛选|筛选条件)|remove (?:the )?(?:supplier|vendor) filter)$/i.test(input)) {
    return { kind: 'remove', field: 'supplier' }
  }
  if (/^(?:(?:去掉|移除|取消)(?:采购)?回复日期(?:条件|筛选|筛选条件)|remove (?:the )?reply date filter)$/i.test(input)) {
    return { kind: 'remove', field: 'replyDate' }
  }
  if (/^(?:(?:去掉|移除|取消)(?:承诺)?交期(?:条件|筛选)|remove (?:the )?delivery date filter)$/i.test(input)) {
    return { kind: 'remove', field: 'delivery' }
  }
  if (/^(?:(?:其中|这些|这批|它们)(?:的)?(?:采购)?金额(?:合计|总计|一共|总共)?(?:是|为|有)?多少(?:元|钱)?|(?:what is the |what's the )?total amount (?:of|for) (?:these|those|them))$/i.test(input)) {
    return { kind: 'refine', filters: { sumCny: true }, showCount: false }
  }
  if (/^(?:取消供应商分组|去掉供应商分组|remove supplier grouping)$/i.test(input)) return { kind: 'remove', field: 'groupSupplier' }
  if (/^(?:(?:其中|这些)?按供应商(?:分组(?:统计)?|汇总|统计)|group (?:these|those|them) by supplier|group by supplier)$/i.test(input)) {
    return { kind: 'refine', filters: { groupSupplier: true }, showCount: true }
  }
  if (/\b(?:reminders?|follow-ups?)\b/i.test(input) && /\boverdue\b/i.test(input)) return
  const purchaseDate = (inPurchaseConversation || purchaseOrderRow.test(input) || /采购|外购|外采|\bpurchas\w*|procurement/i.test(input))
    && /\d{4}[-/年]\d{1,2}[-/月]\d/.test(input)
  const missingSupplier = /(?:\b(?:from|for|with|only|filter by) (?:supplier|vendor)|(?:只看|改看|其中|采购单|外购件),?供应商)$/i.test(input)
  const details = /本周|下周|月底|逾期|按供应商|交期|交货日期|金额|总价|多少钱|\b(?:amount|delivery date|total cost|this week|next week|overdue|by supplier|end of (?:this|the) month)\b/i.test(input) || purchaseDate || missingSupplier || /回复日期|\breply date\b|供应商(?!分(?:开|组)|还|回复|答复)\s*\S|\b(?:supplier|vendor)(?:[:="“]|\s+(?!reply\b|response\b)\S)/i.test(input)
  if (/[\p{Cc}\p{Cf}]/u.test(input)) return details ? { kind: 'clarify' } : undefined
  const filters: PurchaseFilters = {}
  // Explicitly changing a filter targets one field. Do not interpret a
  // request to change the supplier or date on the records as a filter.
  const replacement = input
    .replace(/^(?:把)?供应商筛选(?:条件)?(?:换成|改成|改为)\s*(?=["“])/, '改看供应商')
    .replace(/^(?:把)?((?:采购)?回复日期)筛选(?:条件)?(?:换成|改成|改为)\s*(?=从|自|\d)/, '改看$1')
    .replace(/^change (?:the )?(supplier|vendor) filter to (?=["“])/i, 'switch to $1 ')
    .replace(/^change (?:the )?reply date filter to (?=\d)/i, 'switch to reply date ')
  // Only fold line nouns after extracting the supplier verbatim.
  const frame = readConditions(replacement, filters)?.replace(purchaseOrderRow, 'purchases')
  if (!frame) return details ? { kind: 'clarify' } : undefined
  if (replacement !== input && !/^(?:改看|switch to )[@#]$/.test(frame)) return { kind: 'clarify' }
  const read = chineseRead(frame, filters) ?? englishRead(frame, filters)
  if (read && (filters.groupSupplier || filters.deliveryWindow || filters.supplier || filters.replyDateFrom || filters.deliveryFrom || filters.sumCny
    || (read.kind === 'query' && read.intent === 'unanswered_unfinished_purchases')
    || (read.kind === 'refine' && read.status === 'unanswered_unfinished_purchases'))) return read
  const statuses = frame.match(/(?:未|没(?:有)?)(?:完成|回复)|\b(?:unanswered|unfinished|incomplete)\b/g)
  const compound = statuses && statuses.length > 1
    && (inPurchaseConversation || /采购|外购|其中|只看|改看|改查|\bpurchas\w*|^(?:only|switch to|how many of)\b/.test(frame))
  if (compound || details || filters.supplier || filters.replyDateFrom) return { kind: 'clarify' }
}
