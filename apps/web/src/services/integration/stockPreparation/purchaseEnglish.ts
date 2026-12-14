export type PurchaseCondition = 'unanswered' | 'unfinished'

export const enWhich = /^(?:which|what|where|what's|any|how many|(?:show|list|find|identify|give|pull up|display|bring up|include|count)(?: me)?|(?:have you )?got a list)(?: of)? /
const enCurrent = /^(?:for|in|on) (?:this|the current) (?:project|job|board),? /

// Counts refer to visible lines. A PO number or a count of distinct POs
// cannot be answered by counting these rows.
export const purchaseOrderRow = /\b(?:po|purchase order) (?:line items?|lines?|rows?)\b/i

// Match one complete line subject after the request verb. A bare "items" or
// "orders" still needs a purchase-specific predicate. Leave unknown modifiers
// in the frame so a query for a subset never becomes a project-wide read.
const lineNoun = /(?:items?|lines?|parts?|rows?|order lines?|orders?|records?|materials?|requests?)/
const buying = /(?:purchase|purchasing|procurement)/
const external = /(?:external|outside|outsourced)/
const sourced = /(?:externally (?:sourced|purchased)|bought-in|buy-in|outside-buy|purchased|outsourced)/
const purchaseSubject = new RegExp("^(?:this (?:project|job)'s |the current (?:project|job)'s |"
  + '(?:all |every )?(?:the |our )?(?:current-project )?)'
  + '(?:(?:' + external.source + ' )?(?:purchases|purchase work|' + buying.source + ' ' + lineNoun.source + ')'
  + '|' + sourced.source + ' ' + lineNoun.source
  + "|outside buys|" + lineNoun.source + " (?:we're buying(?: in)?|we source from outside))"
  + '(?: (?:for|in|on) (?:this|the current) (?:job|project))?(?= |$)')

// Only the current board may be implicit. Preserve named projects, other
// sheets, dates, and personal subsets for a more specific query or clarification.
function boardScope(text: string) {
  return text.replace(enCurrent, '')
    .replace(/^(where )?(?:on|in) (?:the |this |this project's )(?:materials|prep) (?:sheet|list),? /, '$1')
    .replace(/\b(items|parts|lines|rows) (?:on|in|for) (?:this|the current) (?:project|job) /, '$1 ')
    .replace(/\b(items|parts|lines|rows) (?:on|in) (?:the |this |this project's )(?:materials|prep) (?:sheet|list) /, '$1 ')
    .replace(/\b(?:material(?: prep)?|stock[ -]prep) (rows|lines|items)\b/, '$1')
    .replace(/\b(items|parts|lines|rows) on this (?:sheet|list) /, '$1 ')
    .replace(/ (?:in|for|on) (?:this|the current) (?:project|job|board|sheet)$/, '')
    .replace(/ on this project's (?:purchase|purchasing|procurement) list$/, '')
}

function requestVerb(text: string) {
  return text
    .replace(/^on (?=how many |which )/, '')
    .replace(/^(?:i|we) just need a number[.,] (?=how many )/, '')
    .replace(/^(?:please )?(?:(?:could|would|can) you (?:please )?)?/, '').replace(/,? please$/, '')
    .replace(/^(?:(?:can|could|may) i see|point me to|let me see) /, 'show ')
    .replace(/^(?:i'd like|i would like|i want|i need) to (?:see|know|check) /, 'show ')
    .replace(/^(?:i need|i'd like|i want|give me|(?:can|could) i (?:get|have)) (?:a |the )?(?:list|rundown) of /, 'list ')
    .replace(/^tally(?: up)? /, 'count ')
    .replace(/^(?:tell me|show(?: me)?|give me) (how many|which|what|what's|where) /, '$1 ')
    .replace(/^(?:(?:what is|what's|give me|tell me|show me|i (?:just )?need|just|show|(?:can|could) i (?:get|have)) )?(?:the |a )?(?:total |quick )?(?:number|(?:row |line )?count) (?:of|for) /, 'how many ')
    .replace(/^(?:give me )?(?:a |the )?total for (?=(?:rows|lines|entries) )/, 'how many ')
    .replace(/^(?:show|count) how many /, 'how many ')
    .replace(/^what are the /, 'which ')
    .replace(/^anything (?:the )?/, 'what ')
}

// Normalize names for the purchasing team and the board's two fields.
// Do not replace a bare buyer, a personal name or any other department.
function officeTerms(text: string) {
  return text
    .replace(/\b(?:the |our )?(?:buying|procurement|purchasing) (?:team|department|office)\b/, 'purchasing')
    .replace(/\b(?:the |our )?(?:buyer's|buyers'|purchasing's|procurement's) (?=reply|response|completion|done|work|part)/, 'purchasing ')
    .replace(/\bno (answer|reply|response) yet from /, 'no $1 from ')
    .replace(/\bevery entry\b/, 'all rows')
    .replace(/\b(?:reply|response|word|answer) from (?:(?:the|our) )?buyers?\b/, 'reply from purchasing')
    .replace(/\bentries\b/, 'rows')
    .replace(/\bprep (rows?|lines?)\b/, '$1')
    .replace(/\bevery (row|line|item)\b/, 'all $1s')
    .replace(/\b(?:procurement|purchasing) (?:part|work) as (incomplete|unfinished)$/, 'purchasing as $1')
}

export function englishRequest(text: string) {
  const clean = text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ')
    .replace(/^(?:right now|currently|at the moment),? |,? (?:right now|at the moment)$/, '')
    .replace(/\? (?:show me|i'd like to see) (?:those(?: lines| rows| items)?|the rows)$/, '')
  const request = officeTerms(boardScope(requestVerb(boardScope(clean))))
    .replace(purchaseOrderRow, 'purchases')
    .replace(/ (?:here|on this board)$/, '')
    .replace(/\baren't\b/, 'are not')
    .replace(/\bisn't\b/, 'is not')
    .replace(/\b(?:the|our) buy list\b/, 'the purchasing list')
    .replace(/\bheard back from (?:the )?buyers?\b/, 'heard back from purchasing')
    .replace(/\bbuyer (reply|response) (box|field|column)\b/, 'purchasing $1 $2')
    .replace(/\ban answer from (purchasing|procurement)\b/, 'a reply from $1')
    .replace(/\bno answer from (purchasing|procurement)\b/, 'no reply from $1')
    .replace(/\bno (purchasing|procurement) answer(?: on record)?$/, 'no $1 reply')
    .replace(/\bno (reply|response) recorded by (purchasing|procurement)$/, 'no $2 $1')
    .replace(/^(?:buying|purchasing|procurement) (hasn't|has not) (replied|responded) (?:on|to) (which|how many) (rows|items|lines|parts)$/, '$3 $4 purchasing $1 $2 to')
    .replace(/\bnothing entered for the (purchasing|procurement) (reply|response)$/, 'nothing in the $1 $2')
    .replace(/\bstill are not marked\b/, 'are not marked')
    .replace(/\b(?:haven't we|have we not) /, 'we have not ')
    .replace(/\bwe still (?=haven't|have not)/, 'we ')
    .replace(/\b(ticked off) as (?:complete|done)(?= yet$|$)/, '$1')
    .replace(/\bmarked (incomplete|unfinished) for (?:procurement|purchasing)$/, 'marked $1')
    .replace(/^what (hasn't|has not) (?:the )?(purchasing|procurement)(?: team)? /, 'what $2 $1 ')
  const prefix = enWhich.exec(request)?.[0] ?? ''
  const body = request.slice(prefix.length).replace(purchaseSubject, 'purchases')
  // "Buy" without a leading question or read verb is an action.
  if (!prefix) return body
  return prefix + body.replace(/^(?:the |our )?(?:buys|buy (?:items|lines|rows|orders|parts))(?= )/, 'purchases')
}

// In a question the auxiliary can precede the team instead of following it.
// Match the row, actor and predicate separately, keeping every other restriction
// in the input. "Which buyers" and "how many units" are never row subjects.
const buyer = /(?:the |our )?(?:purchasing|procurement|buyers?)/
const negative = /(?:hasn't|haven't|(?:has|have) (?:still )?not)/
// Keep the team and the negation together even when the auxiliary moves
// to the front of a question. Preserve all text after the action.
const buyerHasNot = '(?:' + negative.source + ' ' + buyer.source + '|' + buyer.source + ' (?:still )?' + negative.source
  + '|(?:has|have) ' + buyer.source + ' (?:still )?not) (?:yet )?'
const buyerYetTo = '(?:' + buyer.source + ' (?:has|have)|(?:has|have) ' + buyer.source + ') yet to '
const replyAction = /(?:answered|replied(?: to)?|responded(?: to)?|got(?:ten)? back to us (?:on|about)|(?:left|given|sent) a (?:reply|response))/
const missingReply = new RegExp('^(?:'
  + buyerHasNot + replyAction.source
  + '|' + buyerYetTo + '(?:answer|(?:respond|reply) to(?: us)?|get back to us)(?: on| about)?'
  + '|' + buyer.source + ' (?:has|have) left unanswered'
  + '|' + buyer.source + ' (?:still )?owes? us (?:an answer|a reply|a response)(?: on| about)?'
  + '|(?:do )?we (?:still )?need to chase ' + buyer.source + ' for (?:an answer|a reply|a response)(?: on)?'
  + '|(?:have we|we have) (?:still )?heard nothing(?: back)? from ' + buyer.source + '(?: on| about| for)?'
  + '|(?:still )?need ' + buyer.source + ' to (?:reply|respond|answer)'
  + '|(?:has|have) ' + buyer.source + ' left without a (?:reply|response)(?: so far)?'
  + '|nobody from ' + buyer.source + ' has (?:answered|responded to|replied to)'
  + '|(?:are we |we are |are )?(?:still )?waiting (?:for|on) ' + buyer.source + ' for (?:an answer|a reply|a response)'
  + '|(?:are we |we are |are )?(?:still )?waiting (?:for|on) ' + buyer.source + ' to (?:answer|respond|reply|get back to us)(?: on| about)?'
  + ')(?: yet)?$')
// "Hasn't marked", "has yet to mark" and "left for purchasing to mark"
// take different verb forms. Match a complete action so "paid", "shipped"
// and a second condition are never interpreted as a completion check.
const workObject = /(?:(?:their|its) (?:part|work)|them|the purchase) /
const done = /(?:as )?(?:done|complete|finished)/
const markDone = '(?:mark|flag|check off|tick off) (?:' + workObject.source + ')?' + done.source
const markAction = new RegExp('^(?:' + markDone + '|(?:tick|check) (?:the )?(?:done|completion) (?:box|checkbox)|finish|complete|wrap up)(?: yet)?$')
const awaitingBuyer = new RegExp('^(?:' + buyerYetTo
  + '|(?:still )?need ' + buyer.source + ' to '
  + '|(?:are )?(?:still )?(?:left|remaining) for ' + buyer.source + ' to '
  + '|' + buyer.source + ' (?:still )?(?:has|have|needs?) to '
  + '|(?:has|have) ' + buyer.source + ' (?:still )?got to )')
const notMarked = new RegExp('^' + buyerHasNot
  + '(?:(?:marked|flagged) (?:' + workObject.source + ')?' + done.source
  + '|(?:checked|ticked) off(?: (?:' + workObject.source + ')?' + done.source + ')?|finished|completed)(?: yet)?$')
const incompleteWork = new RegExp('^' + buyer.source + ' (?:work )?(?:still )?is not (?:marked (?:as )?)?(?:done|complete)(?: yet)?$')

// The buyer may be the subject of a question about an empty field. Require
// a past-tense question so an instruction to leave it blank is never a read.
const emptyBuyerField = new RegExp('^(?:did ' + buyer.source + ' leave|(?:has|have) ' + buyer.source
  + ' left) (?:the )?(?:reply|response) (?:field|column|box|cell) (?:blank|empty|unfilled)$')
// "Purchased" can describe sourcing or completion. Offer the completion
// filter for confirmation without reading rows on the user's behalf.
export function suggestsPurchaseCompletion(input: string): boolean {
  const text = englishRequest(input.trim().toLowerCase().replace(/[?.!]$/, ''))
  const subject = /^(?:which|what|how many|list|show)(?: of)? (?:the )?(?:items|rows|lines|parts|purchases) /
  if (!subject.test(text)) return false
  return /^(?:we haven't|we have not|haven't been|have not been|are not|aren't) (?:yet )?(?:marked|flagged) as purchased(?: yet)?$/.test(text.replace(subject, ''))
}

export function spokenEnglishCondition(text: string, relative: boolean): PurchaseCondition | undefined {
  const prefix = enWhich.exec(text)?.[0]
  if (prefix === 'where ' && emptyBuyerField.test(text.slice(prefix.length))) return 'unanswered'
  if ((!relative && !prefix) || prefix === 'where ') return
  const body = text.slice(prefix?.length ?? 0)
  const row = /^(?:all )?(?:the |our )?(purchases|items|parts|lines|rows|materials|records) (?:that |which |where )?/.exec(body)
  if (!row && !relative && prefix !== 'what ' && prefix !== "what's ") return
  const predicate = body.slice(row?.[0].length ?? 0)
  // Elliptical replies require a purchase subject. Keep dates, named
  // suppliers and additional predicates outside the accepted grammar.
  if (row?.[1] === 'purchases') {
    if (/^(?:are we |we are )(?:still )?waiting (?:on|for) (?:a |an |the )?(?:reply|response|answer) (?:for|on|about)$/.test(predicate)
      || /^(?:still )?lack(?:ing)? (?:a |the )?(?:reply|response)(?: from (?:purchasing|procurement))?$/.test(predicate)) return 'unanswered'
    if (/^(?:still )?(?:marked|flagged) (?:as )?(?:incomplete|unfinished)$/.test(predicate)) return 'unfinished'
  }
  if (row && emptyBuyerField.test(predicate)) return 'unanswered'
  if (missingReply.test(predicate)
    || /^(?:still )?(?:have|with) (?:a )?(?:blank|empty) (?:reply|response) from (?:purchasing|procurement)$/.test(predicate)) return 'unanswered'
  const waiting = awaitingBuyer.exec(predicate)
  if ((waiting && markAction.test(predicate.slice(waiting[0].length))) || notMarked.test(predicate)
    || incompleteWork.test(predicate)
    || /^(?:are )?(?:still )?marked (?:incomplete|unfinished) on the (?:purchasing|procurement) side$/.test(predicate)
    || /^(?:are )?(?:still )?missing (?:the )?(?:purchasing|procurement) (?:completion|done) (?:(?:check ?)?mark|tick)$/.test(predicate)) return 'unfinished'
  if (row && /^(?:haven't|have not) been (?:checked|ticked) off by (?:purchasing|procurement)(?: yet)?$/.test(predicate)) return 'unfinished'
  if (/^(?:are |is )?(?:still )?(?:left |remaining )to (?:buy|purchase)$/.test(predicate)
    || /^(?:are |is )?(?:still )?to be (?:bought|purchased)$/.test(predicate)
    || /^(?:(?:do )?we )?(?:still )?(?:need|have) to (?:buy|purchase|be bought|be purchased)$/.test(predicate)
    || /^(?:are |is )?(?:still )?(?:left|remaining) for (?:purchasing|procurement)(?: to (?:finish|wrap up))?$/.test(predicate)
    || /^(?:still )?have (?:some )?(?:purchasing|procurement) left to do$/.test(predicate)) return 'unfinished'

  // A reply or completion predicate without a buyer requires a purchase row.
  if (row?.[1] !== 'purchases' && !relative) return
  if (/^(?:have|has) yet to (?:get|receive) (?:a |any )?(?:response|reply)$/.test(predicate)
    || /^(?:have we|we have) (?:still )?heard nothing(?: back)?(?: from (?:purchasing|procurement|the buyer))?(?: on| about| for)?$/.test(predicate)
    || /^(?:with |have )?(?:the )?(?:reply|response) (?:field|column|box) (?:is |left )?(?:still )?(?:empty|blank)$/.test(predicate)) return 'unanswered'
  if (/^(?:are )?(?:still )?(?:missing|without) (?:the |a )?completion (?:check ?mark|tick)$/.test(predicate)
    || /^(?:have not|haven't) (?:yet )?been signed off as (?:purchase|purchasing|procurement) complete(?: yet)?$/.test(predicate)
    || /^(?:do we |we )?(?:still )?(?:need|have) to (?:finish(?: up)?|wrap up|be (?:finished|completed|(?:checked|ticked) off as done))$/.test(predicate)
    || /^(?:are |(?:do )?we (?:still )?have )?(?:still )?left to (?:finish|close|complete|wrap up)$/.test(predicate)
    || /^(?:with )?(?:the )?(?:done|complete) (?:box )?(?:still )?(?:unchecked|unticked)$/.test(predicate)
    || /^(?:the )?(?:completion|done) (?:check)?box (?:is )?(?:still )?(?:empty|unticked|unchecked)$/.test(predicate)
    || /^(?:have not|haven't|are not|aren't) (?:yet )?(?:been )?closed out(?: yet)?$/.test(predicate)) return 'unfinished'
}
