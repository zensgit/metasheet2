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
      /(?:在等(?:待)?|等待|等着|等|待)(?:供应商|采购)?(?:回复|答复|回音|反馈)/,
      /(?:回复|反馈)(?:栏|列|这一列)?(?:还是|仍然|还|仍)?(?:为空|空着|空白|缺失|没填|是空的)/,
      /(?:没人|无人)(?:回复|答复|回)/,
    ),
    en: englishStatus(
      /unanswered|unreplied/,
      /(?:awaiting|waiting (?:on|for)|missing|need(?:ing)?) (?:a |the )?(?:supplier |vendor |procurement )?(?:reply|response|replies|responses|feedback)(?: from (?:the )?(?:supplier|vendor)| on)?/,
      /(?:with |have |got |have had )?no (?:supplier |vendor |procurement )?(?:reply|response|feedback|replies|responses)(?: recorded| from (?:the )?(?:supplier|vendor))?/,
      /(?:without|lacking) (?:a |any )?(?:supplier |vendor )?(?:reply|response|feedback|replies|responses)/,
      /(?:we )?(?:haven't|have not|haven't yet) (?:heard back|(?:had|got|gotten|received) (?:a |any )?(?:reply|response)|been (?:answered|replied to))(?: on| for| about| from)?/,
      /(?:the )?(?:supplier|vendor|purchasing) (?:hasn't|has not) (?:answered|responded|replied)(?: to)?/,
      /(?:we )?(?:are )?(?:still )?waiting to hear back(?: on| from| about)?/,
      /(?:nobody's|nobody has|no one has) answered/,
      /(?:have|with) (?:an? )?(?:empty|blank) (?:procurement |purchase )?(?:reply|response) (?:box|field)/,
    ),
  },
  unfinished: {
    zh: chineseStatus(
      /(?:尚未|未|没(?:有)?)(?:做完|办完|弄完|搞定|搞完|办结|收尾|完事|结束|完结|完成|处理完|办好|搞好|完)/,
      /(?:尚未|未|没(?:有)?)勾(?:选|上)[“"]?采购完成[”"]?/,
      /完成(?:标记|栏)(?:尚未|未|没(?:有)?)勾选/,
      /待(?:完成|办结)|(?:在|正在)(?:办理|处理中|进行中)/,
    ),
    en: englishStatus(
      /unfinished|incomplete|open|pending completion|outstanding|hanging open/,
      /not (?:yet )?(?:marked (?:as )?)?(?:done|complete|completed|finished|closed)/,
      /(?:we )?(?:haven't|have not) (?:been )?(?:wrapped up|ticked off|finished|completed|closed|marked (?:as )?(?:done|complete))/,
      /have yet to be (?:completed|finished|marked (?:as )?done)/,
      /(?:without|missing) a completion mark|left to (?:finish|complete)|on the to-do list|need finishing/,
    ),
  },
}

const zhRelative = /^(?:其中|这里面|这些(?:里面|里|中|当中)?|这(?:批|几条|几项|几单|几件)(?:里面|里|中|当中)?|上面这些|刚才那些|刚才这批|只看)[，, ]*/
const enRelative = /^(?:(?:of|among|out of) (?:these|those|them)(?: items| purchases)?,? |(?:which|what)(?: ones)? of (?:these|those|them) |(?:which|what) (?:ones|of the above) |(?:show |list )?(?:only |just )?(?:those|these) (?:that )?)/

// # is an internal slot for exactly one recognized state. Replace the purchase
// subject and question word only once, leaving any extra clauses unmatched.
function chineseFrame(frame: string, relative: boolean): boolean {
  const normalized = frame
    .replace(/采购(?:明细|清单|进度|事项清单|事项|记录|物料|项|件|行|单|任务)?|外购(?:物料|零件|明细|项目|项|件|单|料)?|外采(?:件|项|物料)?|买的件|买料/, '采购项')
    .replace(/(?:还|都)?有?(?:哪些|哪几[个行条项单件笔]|什么|啥|(?:多少|几)[条项单笔件])/, '哪些')
    .replace(/(?:都|也)?(?:给我)?(?:列(?:出来|一下)|看(?:一下|看)|列个清单)$/, '')
  if (relative && /^(?:只看|只剩|哪些)?(?:采购项|物料|零件|条目|单子)?#的?(?:哪些)?$/.test(normalized)) return true
  // “哪些外购件还没回复”, “采购还有哪些没办完的” and “还没办完的采购有哪些”.
  const subjectFirst = normalized.replace(/^(?:哪些)?采购项(?:里面|里|中|这块儿?|这边|那边|手头|跟进时)?[，, ]*/, '')
  return (subjectFirst !== normalized
    && /^(?:哪些)?(?:活|条目|物料|项|行)?(?:标成|状态为|的采购工作)?#的?(?:全部)?(?:备料明细|明细|项|条目|清单|物料)?(?:哪些)?$/.test(subjectFirst))
    || /^(?:哪些)?#的?(?:全部)?采购项(?:哪些)?$/.test(normalized)
}

function englishFrame(frame: string, relative: boolean): boolean {
  const normalized = frame
    .replace(/\b(?:purchase|procurement|purchasing|purchased|bought-in|outsourced) (?:items?|lines?|parts?|orders?|records?|materials?|requests?)\b/, 'purchases')
    .replace(/\b(?:parts|items|lines) on the (?:procurement|purchasing|purchase) list\b/, 'purchases')
    .replace(/^(?:which|what|any|how many|(?:show|list|find|identify|give|pull up|display)(?: me)?|(?:have you )?got a list)(?: of)? /, '')
    .replace(/^(?:all )?(?:the |our )?/, '')
  if (relative && /^(?:(?:purchases|items|ones) )?(?:are |have |are we )?#$/.test(normalized)) return true
  return /^purchases (?:(?:that|which) )?(?:are |were |have |are we |are marked |whose status is |do we )?#$/.test(normalized)
    || /^# purchases$/.test(normalized)
    || /^(?:items|parts|lines) (?:are )?# on the (?:procurement|purchasing|purchase) (?:checklist|list)$/.test(normalized)
}

function chineseRequest(text: string) {
  return text
    .replace(/^(?:请问|麻烦你?|请)?(?:帮我|给我|替我)?(?:查一下|查查|看看|看一下|列出|找出|查看|查|显示|提供一份|提供|想看一下)?[，, ]*/, '')
    .replace(/^(?:(?:咱们?这|这个|当前|本|这)项目|备料主表)(?:里|中|的)?[，, ]*/, '')
    .replace(/[呀啊嘛呢吧呗啦了]+$/, '')
    .replace(/(?:采购|外购)回复(?:这一列|栏|列)[，, ]*(哪几行|哪些|有几条)(还|仍)?(?:是空的|空着|没填)$/, '采购项$1回复为空')
}

function englishRequest(text: string) {
  return text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').replace(/\baren't\b/, 'are not')
    .replace(/^(?:please )?(?:(?:could|would|can) you (?:please )?)?/, '').replace(/,? please$/, '')
    .replace(/^(?:for|in|on) (?:this|the current) project,? /, '')
    .replace(/ (?:in|for|on) (?:this|the current) project$/, '')
    .replace(/\b(?:items|lines|parts) (?:with|that have) (?:an? )?(?:blank|empty) (?:procurement|purchase) reply field$/, 'purchases with no reply')
}

export function parsePurchaseRead(text: string): PurchaseRead | undefined {
  // The board router has already folded case and removed terminal punctuation.
  if (!text || text.length > 240 || text.includes('#')) return
  const zh = /[\u3400-\u9fff]/.test(text)
  const request = zh ? chineseRequest(text) : englishRequest(text)
  const local = request.replace(zh ? zhRelative : enRelative, '')
  const relative = local !== request
  if (zh ? /^(?:现在)?(?:一共|总共|总计|合计)?(?:还有|有|还剩下?|剩下?|算下来)(?:多少|几)(?:个|条|项|笔|单)?$/.test(local)
    : /^how many(?: of (?:these|them|those))?(?: are)? (?:there|left|remaining)$/.test(local)) {
    return { kind: 'command', command: 'count' }
  }
  for (const condition of ['unanswered', 'unfinished'] as const) {
    const frame = local.replace(zh ? states[condition].zh : states[condition].en, '#')
    if (frame === local || !(zh ? chineseFrame(frame, relative) : englishFrame(frame, relative))) continue
    if (relative) return { kind: 'command', command: condition }
    return { kind: 'question', intent: condition === 'unanswered' ? 'unanswered_purchases' : 'unfinished_purchases' }
  }
}
