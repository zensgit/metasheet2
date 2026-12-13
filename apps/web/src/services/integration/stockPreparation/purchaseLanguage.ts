// Read-only language. A fresh query needs a purchase subject. Relative phrases can
// only refine an existing selection, so the panel can ask for missing context.
type Condition = 'unanswered' | 'unfinished'
type PurchaseRead = { kind: 'command'; command: Condition | 'count' }
  | { kind: 'question'; intent: 'unanswered_purchases' | 'unfinished_purchases' }

// These are static vocabulary fragments, never user input. They describe a single
// state. The surrounding words must separately match a whole question below.
function alternatives(...phrases: RegExp[]) {
  return phrases.map(phrase => phrase.source).join('|')
}

function chineseStatus(...phrases: RegExp[]) {
  return new RegExp('(?:还|仍然|仍|一直|到现在|至今)?(?:' + alternatives(...phrases) + ')')
}

function englishStatus(...phrases: RegExp[]) {
  return new RegExp('\\b(?:still )?(?:' + alternatives(...phrases) + ')(?: yet)?\\b')
}

const states: Record<Condition, { zh: RegExp; en: RegExp }> = {
  unanswered: {
    zh: chineseStatus(
      /(?:尚未|未|没(?:有)?)(?:收到|得到|等到|等来|给出|给|有)?(?:(?:采购|厂家|供应商)的?)?(?:任何)?(?:回复|答复|回应|回音|回信|回话|反馈|消息|回)/,
      /(?:在等(?:待)?|等待|等着|等|待)(?:供应商|厂家|采购)?(?:回复|答复|回音|回信|反馈|回话)/,
      /(?:回复|反馈)(?:栏|列)?(?:还是|仍然|还|仍)?(?:为空|空着|空白|缺失|没填|是空的)/,
      /(?:问了还)?(?:没人|无人)(?:回复|答复|回)|(?:一句)?(?:回复|答复|回音|消息)都没(?:有)?/,
    ),
    en: englishStatus(
      /unanswered|unreplied/,
      /(?:awaiting|waiting (?:on|for)|missing|need(?:ing)?) (?:a |the )?(?:supplier |vendor |procurement )?(?:reply|response|replies|responses|feedback)(?: from (?:the )?(?:supplier|vendor)| on$)?/,
      /(?:with |have |got |have had )?no (?:supplier |vendor |procurement )?(?:reply|response|feedback|replies|responses|word)(?: recorded| from (?:the )?(?:supplier|vendor))?/,
      /(?:without|lacking) (?:a |any )?(?:supplier |vendor )?(?:reply|response|feedback|replies|responses)/,
      /(?:we )?(?:haven't|have not) (?:yet )?(?:heard back|(?:had|got|gotten|received) (?:a |any )?(?:reply|response)|been (?:answered|replied to))(?: on| for| about| from)?/,
      /(?:the )?(?:supplier|vendor|purchasing) (?:hasn't|has not) (?:answered|responded|replied)(?: to| on)?/,
      /(?:we )?(?:have yet to|haven't yet) (?:hear back|receive (?:a |any )?(?:reply|response))(?: on| about)?/,
      /(?:we )?(?:are )?(?:still )?chasing (?:suppliers? |vendors? )?for (?:a |an )?(?:reply|response|answer)(?: on)?/,
      /(?:haven't we|have we not) heard back(?: on| about)?/,
      /(?:we )?(?:are )?(?:still )?waiting to hear back(?: on| from| about)?/,
      /(?:nobody's|nobody has|no one has) answered/,
      /on (?:the |our )?no[- ]reply list for (?:purchasing|procurement)/,
      /(?:have|with) (?:an? )?(?:empty|blank) (?:procurement |purchase )?(?:reply|response) (?:box|field)/,
    ),
  },
  unfinished: {
    zh: chineseStatus(
      /(?:尚未|未|没(?:有)?)(?:做完|办完|弄完|搞定|搞完|办结|收尾|完事|结束|完结|完成|处理完|办好|搞好|采完|采购完|结单|结|完)/,
      /(?:尚未|未|没(?:有)?)(?:勾(?:选|上)?|点(?:选)?|标记为|标为)[“"]?(?:采购)?完成[”"]?/,
      /完成(?:标记|栏)(?:尚未|未|没(?:有)?)勾(?:选|上)?/,
      /待(?:完成|办结)|(?:在|正在)(?:办理|处理中|进行中)/,
    ),
    en: englishStatus(
      /unfinished|incomplete|open|pending completion|outstanding|hanging open/,
      /not (?:yet )?(?:marked (?:as )?)?(?:done|complete|completed|finished|closed)/,
      /(?:we )?(?:haven't|have not|hasn't|has not) (?:yet )?(?:been )?(?:wrapped up|ticked off|finished|completed|closed|marked (?:as )?(?:done|complete|finished))/,
      /have yet to be (?:completed|finished|marked (?:as )?done)/,
      /awaiting completion by (?:the )?(?:purchasing|procurement)(?: team)?/,
      /left on (?:the |our )?(?:purchasing|procurement) to-do list/,
      /(?:without|missing|lack(?:ing)?) a completion mark|left to (?:finish|complete|wrap up)|on the to-do list|needs? (?:finishing|to be (?:finished|completed))/,
    ),
  },
}

const zhRelative = /^(?:其中|这里面|这些(?:里面|里|中|当中)?|这(?:批|几条|几项|几单|几件)(?:里面|里|中|当中)?|上面这些|刚才那些|刚才这批|只看)[，, ]*/
const enRelative = /^(?:(?:of|among|out of) (?:these|those|them)(?: items| purchases)?,? |(?:which|what|how many)(?: ones)? of (?:these|those|them) |(?:which|what) (?:ones|of the above) |(?:show |list )?(?:only |just )?(?:those|these) (?:that )?)/

// Match a single named column, then check its predicate. Empty reply cells and
// unchecked completion boxes are different filters. Dates and other columns
// must not leak through, even when they contain the same words.
const zhWhich = /(?:还|都)?(?:剩下?|有)?(?:哪些|哪几[个行条项单件笔]|什么|啥|多少[个行条项单笔件]?|几[个行条项单笔件])/
const enWhich = /^(?:which|what|where|what's|any|how many|(?:show|list|find|identify|give|pull up|display|include)(?: me)?|(?:have you )?got a list)(?: of)? /

function chineseField(text: string): Condition | undefined {
  const field = /[“"]?(?:外购|采购)(回复|反馈|完成)[”"]?(?:(?:这|那)?(?:一?[列栏]|字段|标记|复选框|勾选框))?/.exec(text)
  if (!field) return
  const done = field[1] === '完成'
  const predicate = done
    ? /(?:尚未|未|没(?:有)?)(?:打[勾钩]|勾(?:选|上)?|选中|打上[勾钩])/
    : /(?:是空的|是空白的?|为空|空着|空白|(?:尚未|未|没(?:有)?)填(?:写)?|缺失)/
  const frame = text.replace(field[0], '#').replace(zhWhich, '哪些')
    .replace(predicate, '@')
  if (/^#[，, ]*(?:哪些)?(?:还|仍|还是|仍然)?@的?(?:哪些)?$/.test(frame)
    || /^(?:哪些)?(?:采购项|外购件|物料|行|记录|明细)?的?#(?:还|仍|还是|仍然)?@的?(?:备料明细|行|记录|物料|外购件)?(?:哪些)?$/.test(frame)) {
    return done ? 'unfinished' : 'unanswered'
  }
}

function englishField(text: string): Condition | undefined {
  const field = /\b(?:purchase|procurement|purchasing) (reply|response|feedback|complete|completion|done)\b/.exec(text)
  if (!field) return
  const done = ['complete', 'completion', 'done'].includes(field[1])
  const quoted = text.replace(field[0], '#').replace(/[“"]#[”"]/, '#')
  const predicate = done
    ? /\b(?:unchecked|unticked|not (?:yet )?(?:checked|ticked)(?: off)?)\b/
    : /\b(?:blank|empty|missing|unfilled|blanks|not (?:yet )?filled (?:in|out))\b/
  const frame = quoted.replace(enWhich, '').replace(predicate, '@')
    .replace(/^(?:the )?(?:rows|items|lines|cells|parts|boxes|purchases|purchase orders) /, '')
    .replace(/^(?:that )?(?:are |have |with |is )?(?:a |an |the )?/, '')
    .replace(/#(?: (?:box|checkbox|field|column|cell|flag|mark))?/, '#')
  if (/^# (?:is |are )?(?:still )?@(?: yet)?$/.test(frame)
    || /^(?:still )?@ (?:(?:under|in) (?:the )?)?#$/.test(frame)
    || (done && /^(?:which|what|how many) boxes (?:are )?(?:still )?blank under (?:the )?#$/.test(quoted))) {
    return done ? 'unfinished' : 'unanswered'
  }
}

// # is an internal slot for exactly one recognized state. Replace the purchase
// subject and question word only once, leaving any extra clauses unmatched.
function chineseFrame(frame: string, relative: boolean, state: string): boolean {
  // Sending a reply to a supplier is not evidence of a reply from the supplier.
  if (/给(?:供应商|厂家|采购)/.test(state)) return false
  const normalized = frame
    .replace(/采购(?:明细|清单|进度|事项清单|事项|记录|物料|订单|单子|项|件|行|单|任务)?|外购(?:物料|零件|明细|项目|项|件|单|料)?|外采(?:件|项|物料)?|买的(?:这些)?件|买料/, '采购项')
    .replace(zhWhich, '哪些')
    .replace(/(?:都|也)?(?:给我)?(?:列(?:出来|一下|下)|看(?:一下|下|看)|列个清单)$/, '')
  // “标成” can also request a change. Only accept an explicit question about marked rows.
  if (normalized.includes('标成') && !normalized.includes('哪些')) return false
  if (relative && /^(?:只看|只剩|哪些)?(?:采购项|物料|零件|条目|单子)?#的?(?:哪些)?$/.test(normalized)) return true
  if (normalized !== '#' && /(?:采购|厂家|供应商)/.test(state)
    && /^(?:哪些)?(?:物料|零件|料|条目|单子)?#的?(?:物料|零件|料|条目|单子)?(?:哪些)?$/.test(normalized)) return true
  if (/^(?:供应商|厂家)#的是?哪些$/.test(normalized) && /(?:回|答复|反馈)/.test(state)) return true
  // “哪些外购件还没回复”, “采购还有哪些没办完的” and “还没办完的采购有哪些”.
  const subjectFirst = normalized.replace(/^(?:哪些(?:物料|料|零件)?)?采购项(?:里面|里|中|这块儿?|这边|那边|手头|跟进时)?[，, ]*/, '')
  return (subjectFirst !== normalized
    && /^(?:哪些)?(?:活|条目|物料|料|项|行)?(?:标成|状态为|的采购工作)?#的?(?:全部)?(?:备料明细|明细|项|条目|清单|物料)?(?:哪些)?$/.test(subjectFirst))
    || /^(?:哪些)?#的?(?:全部)?采购项(?:哪些)?$/.test(normalized)
}

function englishFrame(frame: string, relative: boolean, state: string): boolean {
  const normalized = frame
    .replace(/\b(?:purchase|procurement|purchasing|purchased|bought-in|outsourced) (?:items?|lines?|rows?|parts?|orders?|records?|materials?|requests?)\b/, 'purchases')
    .replace(/\b(?:parts|items|lines|rows) on (?:the |our )?(?:procurement|purchasing|purchase|buying) list\b/, 'purchases')
    .replace(enWhich, '')
    .replace(/^(?:all )?(?:the |our )?/, '')
  const grounded = /\b(?:suppliers?|vendors?|purchasing|procurement)\b/.test(state)
  const predicate = /^(?:(?:that|which) )?(?:are |have |are we |are marked |have been marked |still marked |whose status is |do we )?#$/
  if (relative && predicate.test(normalized.replace(/^(?:purchases|items|ones|parts|orders) /, ''))) return true
  if (grounded && predicate.test(normalized.replace(/^(?:items|parts|lines|orders|rows|stock-preparation rows) /, ''))) return true
  return (normalized.startsWith('purchases ') && predicate.test(normalized.slice('purchases '.length)))
    || /^# purchases$/.test(normalized)
    || /^(?:(?:items|parts|lines|rows) )?(?:are |are we )?#(?: stuff| items)? on (?:the|our) (?:procurement|purchasing|purchase|buying) (?:checklist|list|side)$/.test(normalized)
    || /^(?:purchasing|procurement|buyers|purchasing team) #$/.test(normalized)
}

function chineseRequest(text: string) {
  return text
    .replace(/^(?:请问|麻烦你?|请)?(?:帮我|帮忙|给我|替我|我想)?(?:查一下|查下|查查|看看|看一下|看下|看|列出|列一下|找出|找一下|找下|拉一下|拉下|查看|查|统计一下|统计|显示|提供一份|提供|想看一下)?[，, ]*/, '')
    .replace(/^(?:(?:咱们?这|这个|当前|本|这)项目|备料主表)(?:里|中|的)?[，, ]*/, '')
    .replace(/^(?:咱们|我们)(?=还有|有哪)/, '')
    .replace(/[呀啊嘛呢吧呗啦了]+$/, '')
    .replace(/^(?:还有|有)((?:外购|采购).+的)吗$/, '$1')
}

function englishRequest(text: string) {
  return text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').replace(/\baren't\b/, 'are not')
    .replace(/^(?:please )?(?:(?:could|would|can) you (?:please )?|(?:can|could) i see )?/, '').replace(/,? please$/, '')
    .replace(/^(?:for|in|on) (?:this|the current) project,? /, '')
    .replace(/ (?:in|for|on) (?:this|the current) project$/, '')
    .replace(/^anything (?:the )?/, 'what ')
    .replace(/^what (hasn't|has not) (?:the )?(purchasing|procurement)(?: team)? /, 'what $2 $1 ')
}

function parseSingleRead(text: string, zh: boolean): PurchaseRead | undefined {
  const request = zh ? chineseRequest(text) : englishRequest(text)
  // A leading verb can be a request to open records or have a box unchecked.
  // Keep these distinct from "show open purchases" and "which rows have …".
  const local = request.replace(zh ? zhRelative : enRelative, '')
  const relative = local !== request
  if (!zh && (/^(?:open|empty|blank) /.test(local) || (!relative && /^have /.test(local)))) return
  if (zh && /空着吧$/.test(text) && !zhWhich.test(text)) return
  if (zh ? /^(?:现在)?(?:一共|总共|总计|合计)?(?:还有|有|还剩下?|剩下?|算下来)(?:多少|几)(?:个|条|项|笔|单)?$/.test(local)
    : /^how many(?: of (?:these|them|those))?(?: are)? (?:there|left|remaining)$/.test(request)
      || /^how many(?: are)? (?:there|left|remaining)$/.test(local)) {
    return { kind: 'command', command: 'count' }
  }
  const field = zh ? chineseField(local) : englishField(local)
  if (field) return purchaseRead(field, relative)
  for (const condition of ['unanswered', 'unfinished'] as const) {
    const state = (zh ? states[condition].zh : states[condition].en).exec(local)
    if (!state) continue
    const frame = local.slice(0, state.index) + '#' + local.slice(state.index + state[0].length)
    if ((zh ? chineseFrame : englishFrame)(frame, relative, state[0])) return purchaseRead(condition, relative)
  }
}

function purchaseRead(condition: Condition, relative: boolean): PurchaseRead {
  if (relative) return { kind: 'command', command: condition }
  return { kind: 'question', intent: condition === 'unanswered' ? 'unanswered_purchases' : 'unfinished_purchases' }
}

// An inclusive qualifier is redundant only for the *other* filter. The list
// of missing replies already includes finished purchases and vice versa.
const inclusive = [
  {
    intent: 'unanswered_purchases',
    zh: /^(?:(?:不论|不管|无论)(?:采购)?(?:是否(?:已经)?(?:完成|办完)|(?:完成|办完)(?:了)?没有)|(?:完没完|做没做完)都算)[，,]\s*/,
    en: /^(?:done|finished|complete) or not, |, regardless of (?:the )?completion status$/,
  },
  {
    intent: 'unfinished_purchases',
    zh: /^(?:(?:不论|不管|无论)(?:是否(?:收到|有)?(?:答复|回复)|有没有回复)|(?:回没回|有没有回复)都算)[，,]\s*/,
    en: /^reply or no reply, |, regardless of (?:reply status|whether a reply was received)$/,
  },
] as const

export function parsePurchaseRead(text: string): PurchaseRead | undefined {
  // The board router has already folded case and removed terminal punctuation.
  if (!text || text.length > 240 || /[#@]/.test(text)) return
  const zh = /[\u3400-\u9fff]/.test(text)
  for (const qualifier of inclusive) {
    const rest = text.replace(zh ? qualifier.zh : qualifier.en, '')
    if (rest === text) continue
    const read = parseSingleRead(rest, zh)
    return read?.kind === 'question' && read.intent === qualifier.intent ? read : undefined
  }
  return parseSingleRead(text, zh)
}
