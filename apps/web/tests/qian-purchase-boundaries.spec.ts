import { describe, expect, it } from 'vitest'
import { routeBoardQuestion } from '../src/services/integration/stockPreparation/boardAssistant'
import { isPurchaseCountRequest } from '../src/services/integration/stockPreparation/purchaseLanguage'

describe('purchase reads on the current project board', () => {
  it.each([
    ['采购哪些还没回复？', 'unanswered_purchases'],
    ['Which purchase orders have no reply?', 'unanswered_purchases'],
    ['采购进度里还有哪些标成未完成的？', 'unfinished_purchases'],
    ['Which purchase lines are marked incomplete?', 'unfinished_purchases'],
    ['不管采购是否已经完成，查一下还有几项外购件没有答复。', 'unanswered_purchases'],
    ['Which purchases lack a completion mark, regardless of reply status?', 'unfinished_purchases'],
    ['Reply or no reply, show me unfinished purchase orders.', 'unfinished_purchases'],
    ['Done or not, how many purchased items are still unanswered?', 'unanswered_purchases'],
    ['无论有没有回复，帮我查下采购还有几行未完成。', 'unfinished_purchases'],
    ['“采购回复”那一栏，哪几行还是空的？', 'unanswered_purchases'],
    ['Which lines have an empty purchasing response field?', 'unanswered_purchases'],
    ['还有几行的采购完成没打勾？', 'unfinished_purchases'],
    ['Show rows with an unticked procurement completion checkbox.', 'unfinished_purchases'],
    ['Please show open purchase orders.', 'unfinished_purchases'],
    ['外购件里哪些还没收到供应商回复？', 'unanswered_purchases'],
  ])('recognizes the requested current status in %s', (text, intent) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'question', intent })
  })

  it.each([
    ['这些采购单还没回复的有哪些？', 'unanswered'],
    ['Among these purchases, which are still waiting for a reply?', 'unanswered'],
    ['这几项里，还有哪些没办完？', 'unfinished'],
    ['Which of those purchases are still unfinished?', 'unfinished'],
    ['其中还有多少条？', 'count'],
    ['How many of them are left?', 'count'],
    ['How many of these are still unfinished?', 'unfinished'],
    ['其中哪些采购完成还没打勾？', 'unfinished'],
    ['Of those, how many have a blank procurement reply field?', 'unanswered'],
  ])('keeps the prior selection for %s', (text, command) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'command', command })
  })

  it.each([
    ['帮我数下采购还没完成的有几条。', 'unfinished_purchases', true],
    ['麻烦数一下还没回复的外购件。', 'unanswered_purchases', true],
    ['Count the purchase rows with a blank reply field.', 'unanswered_purchases', true],
    ['What is the number of unfinished purchases?', 'unfinished_purchases', true],
    ['What’s the total number of purchase lines whose reply field is empty?', 'unanswered_purchases', true],
    ['Could you tell me how many purchased items we haven’t finished yet?', 'unfinished_purchases', true],
    ['这个项目，麻烦算一下还没收到回复的采购项。', 'unanswered_purchases', true],
    ['采购完成没打勾的记录，一共还有多少条？', 'unfinished_purchases', true],
    ['请统计采购未完成的条数。', 'unfinished_purchases', true],
    ['Show me where “Purchase complete” is still unchecked.', 'unfinished_purchases', false],
    ['采购没回复的明细给我瞅一眼。', 'unanswered_purchases', false],
    ['How many purchase orders have not yet been completed?', 'unfinished_purchases', true],
    ['How many rows have an unchecked procurement completion checkbox?', 'unfinished_purchases', true],
    ['请问“采购回复”那一栏，哪几行还是空的？', 'unanswered_purchases', false],
    ['还没办完的采购单有哪几条？', 'unfinished_purchases', false],
    ['请帮我统计一下采购还没完成的有哪几条？', 'unfinished_purchases', false],
    ['统计一下哪些外购件还没回复？', 'unanswered_purchases', false],
    ['Could you list the purchase rows with a blank reply field?', 'unanswered_purchases', false],
    ['Which of the purchase orders are not yet complete?', 'unfinished_purchases', false],
  ] as const)('distinguishes a row count from a list for %s', (text, intent, count) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'question', intent })
    expect(isPurchaseCountRequest(text)).toBe(count)
  })

  it.each([
    ['其中还有几条没回音？', 'unanswered', true],
    ['How many of these are still unfinished?', 'unfinished', true],
    ['这几条里哪几条没办完？', 'unfinished', false],
    ['Which of these have no reply?', 'unanswered', false],
  ] as const)('keeps the filter and count wording separate in %s', (text, command, count) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'command', command })
    expect(isPurchaseCountRequest(text)).toBe(count)
  })

  it.each([
    // Only matching lines can be counted. People, units and totals need different data.
    '帮我数下还有几个采购员没回复。',
    'How many buyers have unfinished purchases?',
    '未完成的采购单一共要买多少件物料？',
    'Count the units on unfinished purchase orders.',
    '采购单还没完成的总金额是多少？',
    '请列出前几条没回复的采购单。',
    'Show me five unfinished purchase orders.',
    'Count the purchase rows with a blank reply field for my team.',
    '其中还剩几条没回音，只看加急的？',
    'How many of these had no reply before the last refresh?',
    '采购完成的勾刚被去掉的有几条？',
    'Count the purchase completion checkboxes that were just unchecked.',
    '请把这几条采购完成取消勾选。',
    'Count the open purchase orders and mark them complete.',
    'How many purchase orders have no feedback from supplier Alice?',
    'How many purchase lines are there with no reply apart from mine?',
    '前天采购没回复的条数是多少？',
    '这项目的采购没完成的有多少种物料？',
    '采购回复日期为空的行数是多少？',
    '把未完成的采购项列出来并通知采购。',
    'I need the purchase complete box ticked.',
    'Tell me the number of completed purchases to reopen.',
    // A blank purchase reply and an unchecked purchase completion flag are distinct.
    '采购回复日期还没填的有哪些？',
    'Which purchases have a blank reply date?',
    '外购件里哪些还没勾选仓库完成？',
    'Which purchase lines are missing a warehouse completion mark?',
    '采购回复列为空的只看上周的。',
    'Empty purchase reply column.',
    'Blank the procurement response field.',
    'Please have the purchase reply field blank.',
    'Could you have the procurement completion box unticked?',
    'Could you open purchase rows?',
    'Please open purchase orders.',
    'Can you open items on the buying list?',
    '采购回复这一栏空着吧。',
    '哪些物料没给供应商回复？',
    '采购单里还有哪些还没有给厂家答复？',
    'Show rows with an empty procurement completion date.',
    'How many lines have “Purchase complete” checked?',
    'How many purchase replies are blank under the warehouse column?',
    '哪些采购完成的勾被取消了？',
    '采购完成那一列，帮我勾上。',
    '采购回复那一栏，哪些是 @？',
    '采购回复那一列，空白的采购项都给我填上。',
    '采购回复这一列，哪些又没填了？',
    // “Regardless” cannot negate the requested status or silently remove a real filter.
    '不管是否完成，列出没完成的采购项。',
    '回没回都算，采购未回复的有几条？',
    '不论是否收到回复，列出我的未完成采购项。',
    '不管采购是否完成，其中还没回的有哪些？',
    'Done or not, show unfinished purchases.',
    'Reply or no reply, which purchases are still waiting for a reply?',
    'Show unfinished purchases from last month, regardless of reply status.',
    'Which purchase lines have no response, regardless of the project?',
    '采购回复有内容、但还没办完的有几条？',
    'Which purchases have no response but are marked complete?',
    '外购件里哪些既没回复也没办完？',
    'Which purchases are unfinished or awaiting a reply?',
    // Today's board cannot establish an earlier state or its duration.
    '上个批次里哪些采购单没办完？',
    'Which purchases were unfinished?',
    'Which purchase lines were awaiting a reply?',
    '哪些采购已经三天没回音了？',
    'Which purchase lines still had no reply yesterday?',
    // Do not silently discard a restriction on either a fresh or a relative read.
    '当前项目里哪些加急采购还没办完？',
    'Which purchase orders over 500 are still open?',
    '这批里哪些外购件没回音，只算今天的？',
    'Of those, which unfinished purchases are assigned to me?',
    '两个项目的采购单各有几条没回复？',
    'How many purchases in the other project are still open?',
    '按供应商统计还没回复的外购项。',
    'List unfinished purchase lines by due date.',
    // Negated and positive states must not collapse to their inverse.
    '不要列出还没回复的采购项。',
    'Exclude purchases awaiting a response.',
    '外购件里哪些不是未完成的？',
    'Which purchases are no longer unfinished?',
    '采购单里哪些已经办完了？',
    'Which purchased items have received a response?',
    // A requested edit, inventory check or recommendation cannot be answered by a status list.
    '采购单标成未完成吧。',
    '这批采购单标成未完成吧。',
    '外购件标成未回复吧。',
    'Mark these purchases as incomplete.',
    '给没回复的外购件催一下。',
    'Send reminders for all purchases awaiting replies.',
    '外购件没办完的还缺多少库存？',
    'Are we short of stock for any open purchases?',
    '哪些还没回复的外购件应该换供应商？',
    'Which unfinished purchases should we expedite?',
  ])('declines to infer a local read or command from %s', (text) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'unrecognized' })
  })
})
