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
      /(?:未|没(?:有)?)填(?:写)?(?:回复|反馈)/,
      /(?:回复|反馈)(?:栏|列)?(?:还是|仍然|还|仍)?(?:为空|空着|空白|缺失|没填|是空的)/,
      /(?:没(?:有)?|尚未|未)填(?:写)?采购(?:回复|反馈)/,
      /采购(?:回复|反馈)(?:栏|列)?留白(?=的)/,
      /(?:问了还)?(?:没人|无人)(?:回复|答复|回)|(?:一句)?(?:回复|答复|回音|消息)都没(?:有)?/,
    ),
    en: englishStatus(
      /unanswered|unreplied/,
      /(?:awaiting|waiting (?:on|for)|missing|need(?:ing)?) (?:a |the )?(?:supplier |vendor |procurement |purchasing )?(?:reply|response|replies|responses|feedback)(?: from (?:the )?(?:supplier|vendor|purchasing|procurement)(?: for$)?| on$)?/,
      /(?:with |has |have |got |have had )?no (?:supplier |vendor |procurement |purchasing )?(?:reply|response|feedback|replies|responses|word)(?: recorded)?(?: from (?:the )?(?:supplier|vendor|purchasing|procurement))?/,
      /(?:without|lacking) (?:a |any )?(?:supplier |vendor |procurement )?(?:reply|response|feedback|replies|responses)(?: from (?:the )?(?:supplier|vendor|purchasing|procurement))?/,
      /(?:we )?(?:haven't|have not) (?:yet )?(?:heard back|(?:had|got|gotten|received) (?:a |any )?(?:reply|response)|been (?:answered|replied to))(?: from (?:the )?(?:supplier|vendor|purchasing|procurement))?(?: on| for| about| from)?/,
      /(?:the )?(?:supplier|vendor|buyer|purchasing|procurement) (?:hasn't|has not) (?:answered|responded|replied)(?: to| on)?/,
      /(?:the )?(?:buyers?|purchasing|procurement) (?:hasn't|has not|haven't|have not) (?:yet )?(?:got(?:ten)? back to us|responded|replied) (?:on|about|to)/,
      /(?:we )?(?:have yet to|haven't yet) (?:hear back|receive (?:a |any )?(?:reply|response))(?: on| about)?/,
      /(?:we )?(?:are )?(?:still )?chasing (?:suppliers? |vendors? )?for (?:a |an )?(?:reply|response|answer)(?: on)?/,
      /(?:we )?(?:are )?(?:still )?waiting to hear back(?: from (?:the )?(?:supplier|vendor|purchasing|procurement))?(?: on| from| about)?/,
      /(?:nobody's|nobody has|no one has|no one's) (?:answered|replied to|responded to)/,
      /on (?:the |our )?no[- ]reply list for (?:purchasing|procurement)/,
      /(?:have|with) (?:an? )?(?:empty|blank) (?:procurement |purchase )?(?:reply|response) (?:box|field|column)/,
      /(?:reply|response) (?:box|field|column) (?:is )?(?:still )?(?:empty|blank|missing)/,
    ),
  },
  unfinished: {
    zh: chineseStatus(
      /(?:尚未|未|没(?:有)?)(?:做完|办完|弄完|搞定|搞完|办结|收尾|完事|结束|完结|完成(?:采购)?|处理完|办好|搞好|采完|采购完|结单|结|完)/,
      /(?:尚未|未|没(?:有)?)(?:打上采购完成的[勾钩]|打(?:采购)?完成[勾钩])/,
      /(?:尚未|未|没(?:有)?)(?:勾(?:选|上)?|打[勾钩]|点(?:选)?|标记(?:为)?|标为|标成?)[“"]?(?:采购|已)?完成[”"]?/,
      /完成(?:标记|栏)(?:尚未|未|没(?:有)?)勾(?:选|上)?/,
      /待(?:完成|办结)|(?:在|正在)(?:办理|处理中|进行中)/,
    ),
    en: englishStatus(
      /unfinished|incomplete|open|pending completion|outstanding|hanging open/,
      /not (?:yet )?(?:marked (?:as )?)?(?:done|complete|completed|finished|closed)/,
      /(?:we )?(?:haven't|have not|hasn't|has not) (?:yet )?(?:been )?(?:wrapped up|ticked off|finished|completed|closed|marked (?:as )?(?:done|complete|completed|finished))/,
      /have yet to be (?:completed|finished|marked (?:as )?done)/,
      /(?:we )?(?:haven't|have not) (?:yet )?(?:been )?checked off(?: as (?:done|complete))?(?: on (?:our|the) (?:purchasing|procurement) (?:sheet|list))?/,
      /(?:don't|do not) have (?:purchasing|procurement) checked off/,
      /(?:show|list) (?:procurement|purchasing) as (?:unfinished|incomplete)/,
      /(?:awaiting completion by (?:the )?|in the middle of )(?:purchasing|procurement)(?: team)?/,
      /left on (?:the |our )?(?:purchasing|procurement) to-do list/,
      /(?:without|missing|lack(?:ing)?) a completion mark|left to (?:finish|complete|wrap up)|on the to-do list|needs? (?:finishing|to be (?:finished|completed))/,
    ),
  },
}

const zhRelative = /^(?:其中|这里面|这些(?:里面|里|中|当中)?|这(?:批|几条|几项|几单|几件)(?:里面|里|中|当中)?|上面这些|刚才那些|刚才这批|只看)[，, ]*/
const enRelative = /^(?:(?:of|among|out of) (?:these|those|them)(?: items| purchases)?,? |(?:which|what|how many)(?: ones)? of (?:these|those|them) |(?:which|what) (?:ones|of the above) |(?:show |list |count )?(?:only |just )?(?:those|these) (?:that )?)/

// Match a single named column, then check its predicate. Empty reply cells and
// unchecked completion boxes are different filters. Dates and other columns
// must not leak through, even when they contain the same words.
const zhWhich = /(?:一共|总共|总计|合计)?(?:还|都)?(?:剩下?|有)?(?:哪些|哪几[个行条项单件笔]|什么|啥|多少[个行条项单笔件]?|几[个行条项单笔件])/
const enWhich = /^(?:which|what|where|what's|any|how many|(?:show|list|find|identify|give|pull up|display|bring up|include|count)(?: me)?|(?:have you )?got a list)(?: of)? /

// Presentation only, after the router has checked the full request and scope.
// “哪几条” requests a list, and “这几条” refers to the existing selection.
export function isPurchaseCountRequest(text: string): boolean {
  if (/哪些|哪几/.test(text)) return false
  return /多少|(?:^|[^哪这那])几[个行条项单笔件]|数(?:一数|数|一下|下)|统计|算(?:一下|下)|行数|条数|记录数|(?:报|给我)个数/.test(text)
    || /\b(?:how\s+many|count|tally|number\s+of|just\s+need\s+a\s+number)\b/i.test(text)
}

function chineseField(text: string): Condition | undefined {
  const field = /[“"]?(?:外购|采购)(回复|反馈|完成)[”"]?(?:(?:这|那)?(?:一?[列栏格]|字段|标记|复选框|勾选框|个框))?/.exec(text)
  if (!field) return
  const done = field[1] === '完成'
  const predicate = done
    ? /(?:尚未|未|没(?:有)?)(?:打[勾钩]|勾(?:选|上)?|选[中上]|打上[勾钩])/
    : /(?:是空的|是空白的?|为空|空着|空白|留空(?=的|有多少)|(?:尚未|未|没(?:有)?)(?:填(?:写)?|写东西)|缺失|没有内容)/
  const frame = text.replace(field[0], '#').replace(predicate, '@')
    .replace(/的(?:那几条|所有行)$/, '的行').replace(zhWhich, '哪些')
    .replace(/的?(?:备料明细|记录|明细|行)(?=哪些$)/, '')
    .replace(/^采购清单(?:里|中)[，, ]*/, '')
    .replace(/^#状态(?=@)/, '#')
    .replace(/的是哪些$/, '的哪些')
  if ((!done && /^(?:还|仍)?@哪些#$/.test(frame))
    || /^#[，, ]*(?:哪些)?(?:还|仍|还是|仍然)?@的?(?:哪些)?$/.test(frame)
    || /^(?:哪些)?(?:采购项|外购件|物料|行|记录|明细)?的?#(?:还|仍|还是|仍然)?@的?(?:备料明细|行|记录|物料|外购件)?(?:哪些)?$/.test(frame)) {
    return done ? 'unfinished' : 'unanswered'
  }
}

function englishField(text: string): Condition | undefined {
  const field = /\b(?:purchase|procurement|purchasing) (reply|response|feedback|complete|completion|done)\b/.exec(text)
  if (!field) return
  const done = ['complete', 'completion', 'done'].includes(field[1])
  const quoted = text.replace(field[0], '#').replace(/[“"]#[”"]/, '#')
  // Only a question about rows that still need a tick describes an unchecked
  // box. "I need the box ticked" would be an edit.
  if (done && /^(?:which|what|how many) (?:items|lines|parts|rows|purchases) (?:still )?need (?:the )?# (?:box|checkbox) (?:checked|ticked)$/.test(quoted)) {
    return 'unfinished'
  }
  if (enWhich.test(quoted)) {
    const rows = quoted.replace(enWhich, '').replace(/^(?:the )?(?:items|lines|parts|rows|purchases) /, '')
    if (!done && /^(?:where |that )?no # (?:has been|is) (?:entered|recorded)$/.test(rows)) return 'unanswered'
    if (done && (/^(?:are )?(?:still )?missing (?:the |a )?(?:check ?mark|tick) under (?:the )?#$/.test(rows)
      || /^(?:still )?need (?:a |the )?(?:tick|check ?mark) in (?:the )?# (?:column|box)$/.test(rows)
      || /^(?:that )?(?:still )?(?:don't|do not) have (?:the )?# (?:box|checkbox) (?:ticked|checked)$/.test(rows)
      || /^(?:where |that )?(?:nobody|no one) (?:ticked|checked) (?:the )?# (?:box|checkbox)$/.test(rows))) return 'unfinished'
  }
  const predicate = done
    ? /\b(?:unchecked|unticked|not (?:yet )?(?:checked|ticked)(?: off)?)\b/
    : /\b(?:blank|empty|missing|unfilled|blanks|nothing in(?: the)?|not (?:yet )?filled (?:in|out))\b/
  const frame = quoted.replace(enWhich, '').replace(predicate, '@')
    .replace(/^(?:the )?(?:(?:purchase|procurement) )?(?:rows|items|lines|cells|parts|boxes|purchases|orders) /, '')
    .replace(/^(?:where |that )?(?:still )?(?:are |have |with |is )?(?:a |an |the )?/, '')
    .replace(/^# left @$/, '# @')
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
  // Without a row noun, the person or supplier filling in a reply can be the
  // subject. Do not convert their headcount into the number of purchase lines.
  if (/填(?:写)?采购(?:回复|反馈)/.test(state)
    && !/(?:外购|明细|物料|零件|记录|[行条项件笔]|采购单|采购清单)/.test(frame)) return false
  const normalized = frame
    .replace(/采购(?:明细|清单|进度|事项清单|事项|记录|物料|订单|单子|项|件|行|单|任务)?|外购件|外采(?:件|项|物料)?|买的(?:这些)?件|买料/, '采购项')
    .replace(zhWhich, '哪些')
    .replace(/(?:都|也)?(?:给我)?(?:列(?:出来|一下|下)|看(?:一下|下|看)|瞅一眼|列个清单)$/, '')
    .replace(/的是哪些$/, '的哪些')
    .replace(/的那些(?=物料|明细|料|项|行|采购项)/, '的')
  // “标成” can also request a change. Only accept an explicit question about marked rows.
  if (normalized.includes('标成') && !normalized.includes('哪些')) return false
  if (relative && /^(?:只看|只剩|哪些)?(?:采购项|物料|零件|条目|单子)?#的?(?:哪些)?$/.test(normalized)) return true
  if (normalized !== '#' && /(?:采购|厂家|供应商)/.test(state)
    && /^(?:哪些)?(?:物料|零件|明细|料|条目|单子)?#的?(?:物料|零件|明细|料|条目|单子)?(?:哪些)?$/.test(normalized)) return true
  if (/^(?:供应商|厂家)#的是?哪些$/.test(normalized) && /(?:回|答复|反馈)/.test(state)) return true
  // “哪些外购件还没回复”, “采购还有哪些没办完的” and “还没办完的采购有哪些”.
  const subjectFirst = normalized.replace(/^(?:哪些(?:物料|料|零件)?)?采购项(?:里面|里|中|这块儿?|这边|那边|手头|跟进时)?[，, ]*/, '')
  return (subjectFirst !== normalized
    && (/^(?:哪些)?(?:活|条目|物料|料|项|行)?(?:标成|状态为|的采购工作)?#的?(?:全部)?(?:备料明细|明细|项|行|料|条目|清单|物料|记录|外购件)?(?:哪些)?$/.test(subjectFirst)
      || /^#哪些(?:物料|零件|外购件)$/.test(subjectFirst)))
    || /^(?:哪些)?#的?(?:全部)?采购项(?:哪些)?$/.test(normalized)
}

function englishFrame(frame: string, relative: boolean, state: string): boolean {
  const normalized = frame
    .replace(/\b(?:purchase|procurement|purchasing|purchased|bought-in|outsourced) (?:items?|lines?|rows?|parts?|orders?|records?|materials?|requests?)\b/, 'purchases')
    .replace(/\b(?:parts|items|lines|rows) on (?:the |our )?(?:procurement|purchasing|purchase|buying) list\b/, 'purchases')
    .replace(enWhich, '')
    .replace(/^(?:all )?(?:the |our )?/, '')
  // "Show procurement as unfinished" alone can be a change request.
  if (/^(?:still )?(?:show |list |don't have |do not have )/.test(state) && !relative
    && !/^(?:items|parts|lines|rows|purchases) /.test(normalized)) return false
  const grounded = /\b(?:suppliers?|vendors?|purchasing|procurement)\b/.test(state)
    || (/\bbuyers?\b/.test(state) && /^(?:items|parts|lines|rows) /.test(normalized))
  const predicate = /^(?:(?:that|which|whose|where) )?(?:are |have |are we |are there |are (?:still )?marked |have been marked |still marked |whose status is |do we )?#$/
  if (relative && predicate.test(normalized.replace(/^(?:purchases|items|ones|parts|orders) /, ''))) return true
  if (grounded && predicate.test(normalized.replace(/^(?:items|parts|lines|orders|rows|stock-preparation rows) /, ''))) return true
  return (normalized.startsWith('purchases ') && predicate.test(normalized.slice('purchases '.length)))
    || /^# purchases$/.test(normalized)
    || /^(?:(?:items|parts|lines|rows) (?:that |which )?)?(?:are |are we )?#(?: stuff| items)? on (?:the|our) (?:procurement|purchasing|purchase|buying) (?:checklist|list|side)$/.test(normalized)
    || /^(?:purchasing|procurement|purchasing team) #$/.test(normalized)
    || /^what (?:the )?buyers #$/.test(frame)
}

const zhCurrent = /^(?:(?:咱们?|我们)?(?:这个|当前|本|这)项目|备料主表|(?:这块)?看板上|(?:咱们?|我们)?这单(?=里|中|的|[，,]))(?:里|中|的)?[，, ]*/
const zhNow = /^(?:现在|目前|眼下|到现在为止|这儿)[，, ]*/
const enCurrent = /^(?:for|in|on) (?:this|the current) (?:project|job|board),? /

// Fold only the row noun, not a supplier, a date or another project's scope.
// Keep one purchase subject even if both the row and its field name refer to it.
const zhExternal = /外购(?!回复|反馈|完成|项目)(?:物料(?:记录)?|零件|明细|记录|清单|项|件|单|料|表)?/
function normalizeExternalRows(text: string) {
  return text.replace(zhExternal, '外购件')
    .replace(/^外购件(?:里|中|这块儿?)?[，, ]*/, '外购件')
    .replace(/^外购件(?=(?:哪些|哪几[项行条])?采购(?:那边|回复|反馈|完成)|还?空着(?:几|多少))/, '')
}

function chineseRequest(text: string) {
  const request = text
    .replace(/^(?:我想对一下明细|我看下进度|我报个数就行|给我个数|给我拉个清单)[，, ]+/, '')
    .replace(zhNow, '').replace(zhCurrent, '')
    .replace(/^(?:请问|麻烦你?|请)?(?:能不能|能否|能|可以)?(?:帮我|帮忙|给我|替我|我想要?)?[，, ]*/, '')
    .replace(/^(?:数(?:一下|一数|数|下)|统计(?:一下|下)?|算(?:一下|下)|查(?:一下|下|查|看)?|看(?:一看|一下|下|看)?|列(?:出来|出|一下|下)|找(?:出|一下|下)|拉(?:一下|下)|筛出|展示|显示|提供一份|提供|想看一下)[，, ]*/, '')
    .replace(zhNow, '').replace(zhCurrent, '')
    .replace(/^(?:咱们|我们)(?=还有|有哪)/, '')
    .replace(/^这边的(?=采购|外购)/, '')
    .replace(/(?:物料|零件|料)的采购状态(?:还是|仍是|是|为)(?=未完成)/, '采购')
    .replace(/[呀啊嘛呢吧呗啦了]+$/, '')
    .replace(/[，, ]+列(?:一下|下|出来)$/, '')
    .replace(/^把(.+?)(?:列(?:一下|出来|给我看(?:看|下))|(?:调|拉|找)出来(?:给我)?看(?:看|下))$/, '$1')
    .replace(zhCurrent, '').replace(/^所有(?=尚未|未|没|外购)/, '')
    .replace(/[，, ]+(?=(?:一共|总共|总计|合计)?还?(?:有|剩下?)?(?:多少|几)[行条项单笔个件]?$)/, '')
    .replace(/(有多少|有几)([行条项单笔个件])吗$/, '$1$2')
    .replace(/((?:多少|几)[行条项单笔个件](?:还)?没(?:打[勾钩]|勾选|填))吗$/, '$1')
    .replace(/(?:的)?(?:总行数|行数|总条数|条数|记录数)(?:是多少)?$/, '有多少条')
    .replace(/^(?:还有|有)((?:外购|采购).+的)吗$/, '$1')
  return normalizeExternalRows(request)
    .replace(/的(外购件|物料|记录)吗$/, '的$1')
}

// Match one complete line subject after the request verb. A bare "items" or
// "orders" still needs a purchase-specific predicate. Leave unknown modifiers
// in the frame so a query for a subset never becomes a project-wide read.
const lineNoun = /(?:items?|lines?|parts?|rows?|order lines?|orders?|records?|materials?|requests?)/
const buying = /(?:purchase|purchasing|procurement)/
const external = /(?:external|outside|outsourced)/
const sourced = /(?:externally (?:sourced|purchased)|bought-in|buy-in|purchased|outsourced)/
const purchaseSubject = new RegExp("^(?:this (?:project|job)'s |the current (?:project|job)'s |"
  + '(?:all |every )?(?:the |our )?(?:current-project )?)'
  + '(?:(?:' + external.source + ' )?(?:purchases|' + buying.source + ' ' + lineNoun.source + ')'
  + '|' + sourced.source + ' ' + lineNoun.source
  + "|outside buys|" + lineNoun.source + " we're buying in)"
  + '(?: (?:for|in|on) (?:this|the current) (?:job|project))?(?= |$)')

function englishRequest(text: string) {
  const request = text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').replace(/\baren't\b/, 'are not')
    .replace(/^(?:i|we) just need a number[.,] (?=how many )/, '')
    .replace(/\b(items|parts|lines|rows) (?:on|for) (?:this|the current) (?:project|job) /, '$1 ')
    .replace(/\b(reply|response) from (?:the )?buyers?\b/, '$1 from purchasing')
    .replace(/\bbuyer (reply|response) (box|field|column)\b/, 'purchasing $1 $2')
    .replace(/\bthe buying team (?=hasn't|has not)/, 'purchasing ')
    .replace(enCurrent, '')
    .replace(/^(?:please )?(?:(?:could|would|can) you (?:please )?)?/, '').replace(/,? please$/, '')
    .replace(/^(?:can|could) i see /, 'show ')
    .replace(/^(?:(?:i'd like|i would like|i want) to (?:see|know|check)|let me see) /, 'show ')
    .replace(/^(?:i need|i'd like|i want|(?:can|could) i get) (?:a |the )?list of /, 'list ')
    .replace(/^tally(?: up)? /, 'count ')
    .replace(/^(?:tell|show|give) me (how many|which|what|where) /, '$1 ')
    .replace(/^(?:(?:what is|what's|give me|tell me|show me|i need|show) )?(?:the |a )?(?:total |quick )?(?:number of|count (?:of|for)) /, 'how many ')
    .replace(/^(?:show|count) how many /, 'how many ')
    .replace(/^(?:right now|currently|at the moment),? |,? (?:right now|at the moment)$/, '')
    .replace(enCurrent, '')
    .replace(/ (?:in|for|on) (?:this|the current) (?:project|job)$/, '')
    .replace(/^anything (?:the )?/, 'what ')
    .replace(/\b(?:haven't we|have we not) /, 'we have not ')
    .replace(/\bwe still (?=haven't|have not)/, 'we ')
    .replace(/\b(ticked off) as (?:complete|done)(?= yet$|$)/, '$1')
    .replace(/\bmarked (incomplete|unfinished) for (?:procurement|purchasing)$/, 'marked $1')
    .replace(/^what (hasn't|has not) (?:the )?(purchasing|procurement)(?: team)? /, 'what $2 $1 ')
  const prefix = enWhich.exec(request)?.[0] ?? ''
  return prefix + request.slice(prefix.length).replace(purchaseSubject, 'purchases')
}

// In a question the auxiliary can precede the team instead of following it.
// Match the row, actor and predicate separately, keeping every other restriction
// in the input. "Which buyers" and "how many units" are never row subjects.
const buyer = /(?:the |our )?(?:(?:purchasing|procurement)(?: team)?|buying team|buyers?)/
const negative = /(?:hasn't|haven't|(?:has|have) (?:still )?not)/
const replyAction = /(?:answered|replied(?: to)?|responded(?: to)?|got(?:ten)? back to us (?:on|about))/
const missingReply = new RegExp('^(?:'
  + '(?:' + negative.source + ' ' + buyer.source + '|' + buyer.source + ' (?:still )?' + negative.source + ') (?:yet )?' + replyAction.source
  + '|(?:has|have) ' + buyer.source + ' (?:still )?not (?:yet )?' + replyAction.source
  + '|' + buyer.source + ' (?:has|have) yet to (?:answer|respond to|reply to)'
  + '|(?:are we |we are |are )?(?:still )?waiting (?:for|on) ' + buyer.source + ' to (?:answer|respond|reply|get back to us)(?: on| about)?'
  + ')(?: yet)?$')
const pendingCompletion = new RegExp('^' + buyer.source
  + ' (?:still )?(?:has|have|needs?) to mark (?:as )?(?:done|complete)$')

function spokenEnglishCondition(text: string, relative: boolean): Condition | undefined {
  const prefix = enWhich.exec(text)?.[0]
  if (!relative && !prefix) return
  const body = text.slice(prefix?.length ?? 0)
  const row = /^(?:all )?(?:the |our )?(purchases|items|parts|lines|rows|materials|records) (?:that |which )?/.exec(body)
  if (!row && !relative && prefix !== 'what ' && prefix !== "what's ") return
  const predicate = body.slice(row?.[0].length ?? 0)
  if (missingReply.test(predicate)) return 'unanswered'
  if (pendingCompletion.test(predicate)) return 'unfinished'
  if (/^(?:are |is )?(?:still )?(?:left |remaining )to (?:buy|purchase)$/.test(predicate)
    || /^(?:are |is )?(?:still )?to be (?:bought|purchased)$/.test(predicate)
    || /^(?:(?:do )?we )?(?:still )?(?:need|have) to (?:buy|purchase|be bought|be purchased)$/.test(predicate)
    || /^(?:are |is )?(?:still )?(?:left|remaining) for (?:purchasing|procurement)$/.test(predicate)) return 'unfinished'

  // A reply or completion predicate without a buyer requires a purchase row.
  if (row?.[1] !== 'purchases' && !relative) return
  if (/^(?:have|has) yet to (?:get|receive) (?:a |any )?(?:response|reply)$/.test(predicate)) return 'unanswered'
  if (/^(?:are )?(?:still )?(?:missing|without) (?:the |a )?completion (?:check ?mark|tick)$/.test(predicate)
    || /^(?:have not|haven't|are not|aren't) (?:yet )?(?:been )?closed out(?: yet)?$/.test(predicate)) return 'unfinished'
}

function parseSingleRead(text: string, zh: boolean): PurchaseRead | undefined {
  // 个采购 may refer to people. A row noun such as 采购单 disambiguates it.
  if (zh && /(?:几|多少)个采购(?!单|项|件|记录|明细|物料|订单|任务)/.test(text)) return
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
  if (!zh) {
    const spoken = spokenEnglishCondition(local, relative)
    if (spoken) return purchaseRead(spoken, relative)
  }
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
