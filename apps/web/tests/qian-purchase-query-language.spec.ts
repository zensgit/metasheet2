import weeklyFollowUps from '../../../scripts/ops/fixtures/qian-p42-dialog.json'
import followUps from '../../../scripts/ops/fixtures/qian-p39-fresh.json'
import { describe, expect, it } from 'vitest'
import { routeBoardQuestion } from '../src/services/integration/stockPreparation/boardAssistant'
import { nextPurchaseRead, type PurchaseConversation } from '../src/services/integration/stockPreparation/purchaseConversation'
import { parsePurchaseQuery, parseWeeklyPurchase, purchaseLimit, reportFollowUp } from '../src/services/integration/stockPreparation/purchaseQueryLanguage'

const supplier = { supplier: '星河' }
const interval = { replyDateFrom: '2026-12-01', replyDateTo: '2026-12-13' }
const single = { replyDateFrom: '2026-12-13', replyDateTo: '2026-12-13' }

describe('purchase query language on the project board', () => {
  it.each([
    '其中既没回复也没完成的有几条？',
    '那其中又未完成又未回复的有多少行？',
    'How many of those are both unanswered and unfinished?',
    'How many among them are both incomplete and unanswered?',
  ])('intersects both statuses within the previous scope for %s', text => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    const command = parsePurchaseQuery(text, true)
    expect(command).toEqual({ kind: 'refine', status: 'unanswered_unfinished_purchases', filters: {}, showCount: true })
    if (command?.kind !== 'refine') throw new Error('expected refinement')
    const start: PurchaseConversation = { intent: 'all_purchases', filters: { ...supplier, ...interval }, history: [], showCount: false }
    const next = nextPurchaseRead(start, command, true)
    if (typeof next === 'string') throw new Error(next)
    expect(next.filters).toEqual(start.filters)
    expect(nextPurchaseRead(next, 'undo_filter', false)).toEqual(start)
  })

  it.each([
    '其中未回复或未完成的有几条？',
    'How many of those are both unanswered and unanswered?',
    'Which of those are both incomplete and unanswered last week?',
  ])('does not broaden an unsupported combination for %s', text => {
    expect(parsePurchaseQuery(text, true)).toEqual({ kind: 'clarify' })
  })

  it.each([
    ['未完成的外购件，供应商为“星河”，回复日期从2026-12-01到2026-12-13有几条？', 'unfinished_purchases', { ...supplier, ...interval }, true],
    ['回复日期为2026-12-13的外购件中，供应商是“星河”的还有多少条没回复？', 'unanswered_purchases', { ...supplier, ...single }, true],
    ['请列出采购订单里回复日期为2026-12-13且供应商为“星河”且未完成的', 'unfinished_purchases', { ...supplier, ...single }, false],
    ['供应商“星河”的外购件，回复日期在2026-12-13且未回复并且未完成的有哪些？', 'unanswered_unfinished_purchases', { ...supplier, ...single }, false],
    ['List purchases with reply date on 2026-12-13 from supplier "Star" that are unfinished.', 'unfinished_purchases', { supplier: 'Star', ...single }, false],
    ['How many purchase orders with reply date on 2026-12-13 and from vendor "星河" are still unanswered?', 'unanswered_purchases', { ...supplier, ...single }, true],
    ['Which purchases are unfinished and unanswered for supplier "Count, @ and #7" with reply date on 2026-12-13?', 'unanswered_unfinished_purchases', { supplier: 'Count, @ and #7', ...single }, false],
    ['For supplier "Star", how many unfinished purchases with a reply date of 2026-12-13?', 'unfinished_purchases', { supplier: 'Star', ...single }, true],
    ['回复日期为2026-12-13，未完成，供应商为“星河”的采购单有几条？', 'unfinished_purchases', { ...supplier, ...single }, true],
    ['回复日期为2026-12-13的未回复采购单，供应商为“星河”有几条？', 'unanswered_purchases', { ...supplier, ...single }, true],
    ['How many purchases are unfinished for supplier "Star" with reply date from 2026-12-01 to 2026-12-13?', 'unfinished_purchases', { supplier: 'Star', ...interval }, true],
    ['供应商“星河”的未完成外购件有多少条', 'unfinished_purchases', supplier, true],
    ['供应商 “星河” 的外购件有几条未完成？', 'unfinished_purchases', supplier, true],
    ['请统计供应商“星河”的采购单有哪些？', 'all_purchases', supplier, false],
    ['供应商“星河”，回复日期从2026-12-01到2026-12-13，未完成的外购件有几条', 'unfinished_purchases', { ...supplier, ...interval }, true],
    ['请列出采购回复日期为2026-12-13，供应商是"星河"的未回复采购项。', 'unanswered_purchases', { ...supplier, ...single }, false],
    ['统计供应商“星河”的全部外购件', 'all_purchases', supplier, true],
    ['回复日期为2026-12-13的外购件有哪几条？', 'all_purchases', single, false],
    ['供应商“星河”未完成且未回复的采购项有哪些', 'unanswered_unfinished_purchases', supplier, false],
    ['未回复且未完成的外购件有几条？', 'unanswered_unfinished_purchases', {}, true],
    ['How many unfinished purchases from supplier "Star" with reply date from 2026-12-01 to 2026-12-13?', 'unfinished_purchases', { supplier: 'Star', ...interval }, true],
    ['Show me unanswered purchases from supplier "星河".', 'unanswered_purchases', supplier, false],
    ['How many purchases from supplier "Star" are unfinished?', 'unfinished_purchases', { supplier: 'Star' }, true],
    ['List purchases for supplier "Company #7 @ East".', 'all_purchases', { supplier: 'Company #7 @ East' }, false],
    ['List all purchase orders with reply date on 2026-12-13.', 'all_purchases', single, false],
    ['Count unfinished and unanswered purchases with reply date 2026-12-01 through 2026-12-13.', 'unanswered_unfinished_purchases', interval, true],
    ['Which unanswered and unfinished purchased items?', 'unanswered_unfinished_purchases', {}, false],
    ['List purchases for vendor “North,  West”', 'all_purchases', { supplier: 'North,  West' }, false],
    ['How many unfinished PO lines from supplier "PO Lines" with reply date on 2026-12-13?', 'unfinished_purchases', { supplier: 'PO Lines', ...single }, true],
    ['Which purchase order lines from supplier "Star" are unanswered?', 'unanswered_purchases', { supplier: 'Star' }, false],
    ['Count unfinished and unanswered PO rows.', 'unanswered_unfinished_purchases', {}, true],
    ['供应商“未回复有几条”的外购件', 'all_purchases', { supplier: '未回复有几条' }, false],
  ] as const)('reads the full question with its exact values in %s', (text, intent, filters, showCount) => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'query', intent, filters, showCount })
  })

  it.each([
    ['只看供应商“星河”', supplier, false],
    ['追加筛选：供应商“星河”且回复日期为2026-12-13', { ...supplier, ...single }, false],
    ['Also filter by reply date 2026-12-13 and supplier "星河"', { ...supplier, ...single }, false],
    ['只看回复日期为2026-12-13的', single, false],
    ['其中供应商“星河”的有几条？', supplier, true],
    ['Only supplier "A&B Co."', { supplier: 'A&B Co.' }, false],
    ['Only reply date 2026-12-13', single, false],
    ['Filter by reply date 2024-02-29', { replyDateFrom: '2024-02-29', replyDateTo: '2024-02-29' }, false],
    ['Only supplier "A" and reply date 2026-12-13.', { supplier: 'A', ...single }, false],
  ] as const)('requires an existing conversation for %s', (text, filters, showCount) => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'refine', filters, showCount })
  })

  it.each([
    ['改看供应商“星河”，采购回复日期自2026-12-01至2026-12-13的', { ...supplier, ...interval }],
    ['Change the reply date filter to 2026-12-01 through 2026-12-13.', interval],
    ['Switch to supplier "Star"', { supplier: 'Star' }],
    ['改为只看回复日期为2026-12-13的', single],
  ] as const)('distinguishes a replacement from a relative selection for %s', (text, filters) => {
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'refine', filters, showCount: false, replace: true })
  })

  it('does not take over unrelated dated questions', () => {
    expect(parsePurchaseQuery('2026-12-13的仓库情况怎么样？')).toBeUndefined()
    expect(parsePurchaseQuery('只看2026-12-13的', true)).toEqual({ kind: 'clarify' })
  })

  it.each([
    ['去掉供应商条件', 'supplier'], ['去掉回复日期条件', 'replyDate'],
    ['取消供应商筛选条件', 'supplier'], ['移除采购回复日期筛选条件', 'replyDate'],
    ['Remove the supplier filter.', 'supplier'], ['Remove the reply date filter', 'replyDate'],
  ])('removes exactly one criterion in %s', (text, field) => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'remove', field })
  })

  it.each([
    '供应商“星河”的采购单有几单？', '供应商“星河”的采购单有多少单？', '其中供应商“星河”的有几单？',
    '供应商“星河”有几单未完成的采购订单？', '未回复且未完成的外购件有几单？', '供应商“星河”的外购件有几件？',
    'Which PO lines were unfinished on 2026-11-10?',
    'List unanswered or unfinished PO lines.',
    'Count PO lines from vendor "North" and email the supplier.',
    'Which PO lines from supplier "Star" have a reply date from 2026-12-13?',
    '只看供应商“星河”的的采购单', '只看供应商“星河”且和回复日期为2026-12-13的', '只看供应商',
    '其中未完成且未完成的有几条？', '未完成且未完成的采购单', '供应商“星河”的未回复且未回复的外购件',
    '改看供应商“星河”的外购件，去掉回复日期条件', '只看供应商“星河”，再改看回复日期为2026-12-13的',
    '供应商筛选改为是“星河”', '改查采购单未完成的并且只看未回复的',
    'How many purchases from reply date 2026-12-13?', 'Only purchases from reply date 2026-12-13',
    'How many purchases from supplier "Star" from reply date 2026-12-13?',
    'Show purchases are supplier "Star"', 'Show purchases from vendor', 'Change the supplier filter to is "Star".',
    'Show purchases supplier "Star" unfinished', 'Show purchases with supplier "Star" are with reply date 2026-12-13',
    'Where are purchases from supplier "Star"?', 'How many purchases where supplier is "Star" or reply date is 2026-12-13?',
    'How many of those are unanswered and unanswered?', 'Show unfinished purchases from supplier "Star" that are unfinished.',
    'Show unfinished purchases and count unanswered purchases', 'Remove the reply date filter and only show supplier "Star".',
    'Show purchases from supplier "Star" and filter by reply date 2026-12-13.',
    '供应商“星河”未完成的采购单或回复日期为2026-12-13的', '未完成的外购件，供应商换成“星河”',
    '未完成的外购件，供应商“星河”，回复日期为2026-12-13，顺便通知采购', '其中只看供应商“星河”且未完成或未回复的',
    '其中只看供应商“星河”且已回复的', '其中只看供应商“星河”且未回复的，按金额排序',
    '其中供应商“星河”的回复日期为2026-12-13且回复日期为2026-12-14', '把供应商改成“星河”',
    'How many of those are unanswered for supplier "Star" on another project?',
    'Show purchases from vendor "Star" that are unfinished but not unanswered.',
    'Switch to supplier "Star" or reply date on 2026-12-13.', 'Change supplier to "Star".',
    'Which purchases with reply date on 2026-12-13 are unfinished for vendor "Star" and vendor "Moon"?',
    'Only unfinished purchases for vendor "Star" and submit them.',
    '只看供应商“星河”且', '只看供应商“星河”有几条有几条？', '供应商筛选换成“星河”且回复日期为2026-12-13',
    'Add supplier "Star"', 'Change the supplier filter to "Star" and reply date on 2026-12-13.',
    '只看供应商“”', '只看供应商“  ”', '只看供应商“甲"的', '只看供应商“甲”或供应商“乙”',
    '供应商“星河”', '供应商“星河”还有几条？', '供应商“星河”的未完成项目有几条',
    '供应商“星河”的未完成外购件有几条，顺便通知采购', '请修改供应商“星河”的未完成外购件。',
    '供应商“星河”的未完成采购项中有几件物料？', '所有项目供应商“星河”的外购件有多少条？',
    '供应商“星河”的未回复或未完成外购件', '供应商“星河”的已完成外购件', '供应商“星河”#外购件',
    '供应商“星河”的未完成采购项有多少条未回复？', '供应商“星河”的外购件有多少条未完成，帮我关掉',
    '只看回复日期为0000-01-01的', '只看回复日期为2026-02-29的', '只看回复日期为2026-12-32的',
    '只看回复日期为2026-2-1的', '只看回复日期从2026-12-13到2026-12-01的', '只看回复日期从2026-12-13',
    '只看回复日期为昨天的', '只看回复日期为2026-12-13以前的', '只看供应商“星河”，截止日期为2026-12-13的',
    '只看回复日期为2026-12-13T14:00:00Z的', '2026-12-13的外购件有几条？', '去掉回复日期条件并提交',
    'Which of those are still open for supplier Alpha?', 'Show unfinished purchases from supplier "A" in all projects.',
    'How many purchases from supplier "Star" are unfinished are unanswered?',
    'Show purchases from supplier "A" that are unanswered or unfinished.',
    'How many purchases from supplier "A" except mine?', 'Only supplier "A" and supplier "B".',
    'Show purchases with reply date from 2026-12-13', 'Count purchases from vendor "XX" and mark them complete.',
    'List unfinished purchases with reply date 2026-12-13 to 2026-12-01.',
    'Only supplier "First\nSecond"', 'Only supplier "' + 'a'.repeat(121) + '"',
  ])('keeps ambiguous or unsupported criteria local for %s', text => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'clarify' })
  })

  it.each([
    '查未完成', '全部外购件', '只看未回复的', '这几条里面还有哪些没完成？', '撤销上一步筛选',
    '外购件里哪些还没收到供应商回复？',
    'Which purchases are unfinished?', 'Show purchases waiting for a supplier reply.',
    'Show me the purchases with no reply yet and still open.',
  ])('leaves ordinary board questions to the original router for %s', text => {
    expect(parsePurchaseQuery(text)).toBeUndefined()
  })
})

describe('compound purchase follow-ups', () => {
  const start: PurchaseConversation = {
    intent: 'unfinished_purchases', filters: interval, showCount: false, history: [],
  }

  function follow(current: PurchaseConversation, text: string) {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'unrecognized' })
    const command = parsePurchaseQuery(text, true)
    if (command?.kind !== 'refine' && command?.kind !== 'remove') throw new Error(text)
    return nextPurchaseRead(current, command, false)
  }

  it.each([
    ['其中只看供应商“星河”且未回复的有几条？', '供应商筛选换成“南山”', '撤销上一次筛选'],
    ['How many of those are unanswered for supplier "星河"?', 'Change the supplier filter to "南山".', 'Undo the last filter change.'],
  ])('applies a compound refinement in one undoable step for %s', (text, replace, undo) => {
    const refined = follow(start, text)
    if (typeof refined === 'string') throw new Error(refined)
    expect(refined).toMatchObject({
      intent: 'unanswered_unfinished_purchases', filters: { ...interval, ...supplier }, showCount: true,
    })
    expect(refined.history).toHaveLength(1)
    const changed = follow(refined, replace)
    if (typeof changed === 'string') throw new Error(changed)
    expect(changed).toMatchObject({
      intent: refined.intent, filters: { ...interval, supplier: '南山' }, showCount: false,
    })
    expect(routeBoardQuestion(undo)).toEqual({ kind: 'command', command: 'undo_filter' })
    expect(nextPurchaseRead(changed, 'undo_filter', false)).toEqual(refined)
    expect(nextPurchaseRead(refined, 'undo_filter', false)).toEqual(start)
  })

  it.each(['其中未完成且未回复的有几条？', 'How many of these are unfinished and unanswered?'])(
    'keeps the selected supplier and date on a dual-status follow-up in %s', text => {
      const prior = { ...start, filters: { ...interval, ...supplier } }
      const next = follow(prior, text)
      if (typeof next === 'string') throw new Error(next)
      expect(next).toMatchObject({ intent: 'unanswered_unfinished_purchases', filters: prior.filters, showCount: true })
      expect(follow(next, text)).toEqual(next)
    },
  )

  it('intersects all constraints before recording a step and preserves unrelated filters on correction', () => {
    const prior = { ...start, filters: { ...interval, ...supplier } }
    expect(follow(prior, '只看未回复且供应商“南山”的')).toBe('no_overlap')
    expect(follow(prior, 'Only unanswered purchases with reply date 2026-12-25')).toBe('no_overlap')
    const next = follow(prior, '只看回复日期从2026-12-13到2026-12-20且还没回复的')
    if (typeof next === 'string') throw new Error(next)
    expect(next).toMatchObject({
      intent: 'unanswered_unfinished_purchases', filters: { ...supplier, ...single },
    })
    expect(follow(next, '改看供应商“南山”的未完成采购单')).toMatchObject({
      intent: 'unfinished_purchases', filters: { supplier: '南山', ...single },
    })
    expect(follow(next, 'Switch to unfinished purchases from supplier "南山"')).toMatchObject({
      intent: 'unfinished_purchases', filters: { supplier: '南山', ...single },
    })
    expect(follow(next, '回复日期筛选改为2026-12-01至2026-12-13')).toMatchObject({
      intent: next.intent, filters: prior.filters,
    })
    expect(follow(next, '去掉回复日期条件')).toMatchObject({ intent: next.intent, filters: supplier })
    expect(follow(next, 'Remove the reply date filter')).toMatchObject({ intent: next.intent, filters: supplier })
    expect(follow(next, 'Remove the supplier filter')).toMatchObject({ intent: next.intent, filters: single })
    expect(nextPurchaseRead(next, 'undo_filter', false)).toEqual(prior)
  })
})

describe('purchase totals over promised delivery dates', () => {
  it.each([
    '供应商“星河”交期从2026-12-15到2026-12-20未完成的外购件金额合计多少？',
    'Total amount for unfinished purchases from supplier "星河" with delivery date from 2026-12-15 to 2026-12-20.',
  ])('preserves all requested dimensions for %s', text => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toMatchObject({
      kind: 'query', intent: 'unfinished_purchases',
      filters: { supplier: '星河', deliveryFrom: '2026-12-15', deliveryTo: '2026-12-20', sumCny: true },
    })
  })
  it.each(['交期2026-02-29的外购件有几条？', '修改外购件金额', 'Total amount in USD for purchases',
    '交期从2026-12-21到2026-12-20的外购件金额多少？', '交期2026-12-16回复日期2026-12-13的外购件有几条？'])('declines %s', text => {
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'clarify' })
  })
  it('intersects a second delivery period, then restores the original scope', () => {
    const current: PurchaseConversation = {
      intent: 'all_purchases', filters: { ...supplier, sumCny: true, deliveryFrom: '2026-12-15', deliveryTo: '2026-12-20' },
      history: [], showCount: false,
    }
    const command = parsePurchaseQuery('只看交期从2026-12-17到2026-12-25', true)
    if (command?.kind !== 'refine') throw new Error('expected relative delivery filter')
    const next = nextPurchaseRead(current, command, false)
    if (typeof next === 'string') throw new Error(next)
    expect(next.filters).toEqual({ ...current.filters, deliveryFrom: '2026-12-17' })
    expect(nextPurchaseRead(next, 'undo_filter', false)).toEqual(current)
  })
})

describe('promised delivery periods and supplier grouping', () => {
  it.each([
    ['本周交货的外购件有几条？', { deliveryWindow: 'thisWeek' }],
    ['How many purchases are due this week?', { deliveryWindow: 'thisWeek' }],
    ['Group purchases due next week by supplier', { deliveryWindow: 'nextWeek', groupSupplier: true }],
    ['按供应商统计下周交货的外购件金额合计多少？', { deliveryWindow: 'nextWeek', groupSupplier: true, sumCny: true }],
    ['月底当天交货的外购件有几条？', { deliveryWindow: 'monthEnd' }],
    ['本月底前交货的外购件有哪些？', { deliveryWindow: 'throughMonthEnd' }],
    ['哪些外购件交期逾期了？', { deliveryWindow: 'overdue' }],
    ['Show overdue purchases', { deliveryWindow: 'overdue' }],
  ])('reads %s', (q, filters) => {
    expect(routeBoardQuestion(q).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(q)).toMatchObject({ kind: 'query', intent: 'all_purchases', filters })
  })

  it('keeps the pending status when grouping', () => {
    expect(parsePurchaseQuery('把没完成采购的料按供应商分开列出来好吗？')).toMatchObject({
      kind: 'query', intent: 'unfinished_purchases', filters: { groupSupplier: true },
    })
  })

  it.each(['下周交货的外购件按金额排序', '修改本周交期', 'Show overdue purchases in all projects', '供应商“本周”下周交货的外购件按人分组'])('does not drop scope from %s', q => {
    expect(parsePurchaseQuery(q)).toEqual({ kind: 'clarify' })
  })
})

describe('purchase exceptions and supplier delivery summaries', () => {
  it.each([
    ['采购异常有哪些？', 'unfinished_purchases', {}],
    ['Why are purchases overdue?', 'unfinished_purchases', { deliveryWindow: 'overdue' }],
    ['统计下周各供应商交付情况', 'all_purchases', { deliveryWindow: 'nextWeek', groupSupplier: true }],
    ['Group delivery amounts by supplier for this week', 'all_purchases', { deliveryWindow: 'thisWeek', groupSupplier: true, sumCny: true }],
  ])('retains the entire read for %s', (question, intent, filters) => {
    expect(parsePurchaseQuery(question)).toMatchObject({ kind: 'query', intent, filters })
  })

  it.each([
    '本周供应商交付汇总，只看星河', '请分析采购异常并发送催单',
    'Explain overdue purchases for a different project', 'Review procurement exceptions and delete them',
    'On this job, which items are waiting for procurement to finish by Friday?',
    '采购还没办好的明细有哪些，按金额排序？',
  ])('does not drop extra constraints or actions from %s', question => {
    expect(routeBoardQuestion(question).kind).not.toBe('question')
    expect(parsePurchaseQuery(question)?.kind).not.toBe('query')
  })
})

describe('read-only reports for the current project', () => {
  it.each([
    ['哪些物料可能影响交付？', 'risk'], ['分析项目风险', 'risk'], ['Project delivery risks', 'risk'],
    ['供应商履约分析', 'suppliers'], ['供应商逾期占比', 'suppliers'], ['Supplier performance', 'suppliers'],
    ['生成今天的采购日报', 'daily'], ['采购日报', 'daily'], ['Daily procurement report', 'daily'],
  ])('routes %s to a standalone scoped report', (q, report) => {
    expect(routeBoardQuestion(q).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(q)).toEqual({ kind: 'query', intent: 'all_purchases', filters: { report }, showCount: true })
  })
  it.each(['只看星河的采购日报', '上周供应商履约分析', 'Send daily procurement report', 'Project risks for another project'])(
    'does not silently discard qualifiers in %s', q => {
      expect(parsePurchaseQuery(q)?.kind).not.toBe('query')
    },
  )
})

describe('report drilldowns', () => {
  it('requires the full supplier name from the current report', () => {
    expect(reportFollowUp('请问星河还有哪些没交？', ['星河'], false)).toMatchObject({
      intent: 'unfinished_purchases', filters: supplier,
    })
    expect(reportFollowUp('星河还有哪些没交？', ['星河工业'], false)).toEqual({ kind: 'clarify' })
    expect(reportFollowUp('删除星河还有哪些没交？', ['星河'], false)).toEqual({ kind: 'clarify' })
  })
  it('only narrows an existing supplier scope for a relative week', () => {
    const q = '其中哪些会影响本周交付？'
    expect(reportFollowUp(q, [], false)).toEqual({ kind: 'clarify' })
    expect(reportFollowUp(q, [], true)).toMatchObject({ kind: 'refine', filters: { deliveryWindow: 'thisWeek' } })
  })
  it('recognizes a risk tier without accepting a send request', () => {
    expect(reportFollowUp('只看紧急的物料', [], false)).toMatchObject({ filters: { tier: 'urgent', report: 'risk' } })
    expect(reportFollowUp('发送紧急的物料', [], false)).toBeUndefined()
  })
})

describe('scoped procurement follow-ups', () => {
  it.each(['请帮我列一下星河未完成的外购订单', '星河那边还有什么采购单没办完呢？'])('matches a visible supplier in %s', q => {
    expect(reportFollowUp(q, ['星河', '云海'], false)).toMatchObject({ intent: 'unfinished_purchases', filters: supplier })
  })
  it.each(['云海星河还有哪些没交', '星河下月未完成的订单', '星河没完成的订单帮我改掉', '除星河外有哪些没交'])('never broadens %s', q => {
    expect(reportFollowUp(q, ['星河', '云海'], false)).toEqual({ kind: 'clarify' })
  })
  it('keeps the supplier across consecutive week changes', () => {
    const state: PurchaseConversation = { intent: 'unfinished_purchases', filters: supplier, history: [], showCount: true }
    const first = reportFollowUp('这周交货的有哪些？', [], true)
    if (first?.kind !== 'refine') throw Error('missing week')
    const next = nextPurchaseRead(state, first, true)
    if (typeof next === 'string') throw Error(next)
    expect(next.filters).toEqual({ ...supplier, deliveryWindow: 'thisWeek' })
    const second = reportFollowUp('那下周呢？', [], true)
    if (second?.kind !== 'refine') throw Error('missing next week')
    expect(nextPurchaseRead(next, second, true)).toMatchObject({ filters: { ...supplier, deliveryWindow: 'nextWeek' } })
    expect(reportFollowUp('其中本周和下周一起交的', [], true)).toEqual({ kind: 'clarify' })
    expect(reportFollowUp('其中紧急的有哪些', [], true)).toEqual({ kind: 'clarify' })
  })
  it('allows one risk level only', () => {
    expect(reportFollowUp('帮我筛选一下风险等级为需要关注的物料', [], false)).toMatchObject({ filters: { tier: 'attention' } })
    expect(reportFollowUp('紧急和正常跟进的物料', [], false)).toBeUndefined()
  })
})

describe('purchase decisions and real-world milestones', () => {
  it.each([
    ['能替我做采购下单决定吗？', 'decision'],
    ['请查另一个项目采购项', 'scope'],
    ['采购日报晚点再发吗？', 'write'],
    ['帮我更新一下采购记录', 'write'],
  ])('keeps %s local', (text, limit) => {
    expect(purchaseLimit(text)).toBe(limit)
  })
  it('distinguishes pending purchase from receipt or settlement', () => {
    expect(reportFollowUp('星河有哪些外购项没做完？', ['星河'], false)).toMatchObject({ intent: 'unfinished_purchases' })
    for (const step of ['到货', '验收', '付款', '入库']) {
      expect(reportFollowUp('星河有哪些外购项没完成' + step, ['星河'], false)).toEqual({ kind: 'clarify' })
    }
  })
})

describe('frozen multi-turn regression', () => {
  it.each(followUps.filter(q => q.group !== 'limit'))('retains the drilldown for $id', q => {
    const parsed = reportFollowUp(q.question, q.group === 'supplier' ? ['星河', '云海'] : [], q.group === 'window')
    if (q.group === 'window') {
      expect(parsed).toMatchObject({ kind: 'refine', filters: { deliveryWindow: q.expected.window } })
    } else if (q.group === 'supplier') {
      expect(parsed).toMatchObject({ kind: 'query', filters: { supplier: q.expected.supplier } })
    } else {
      const tier = q.expected.tier === '紧急' ? 'urgent' : q.expected.tier === '正常跟进' ? 'routine' : 'attention'
      expect(parsed).toMatchObject({ kind: 'query', filters: { tier, report: 'risk' } })
    }
  })
})

describe('weekly procurement follow-up context', () => {
  it.each(weeklyFollowUps)('keeps the current supplier and chooses one week for $id', ({ context, question, expected }) => {
    const prior = reportFollowUp(context[1]!, ['星河', '云海'], false)
    if (prior?.kind !== 'query') throw new Error('expected a supplier selection')
    const current = { ...prior, history: [] }
    const command = reportFollowUp(question, [], true)
    if (command?.kind !== 'refine') throw new Error('expected a single delivery window')
    const next = nextPurchaseRead(current, command, true)
    expect(next).toMatchObject({
      intent: 'unfinished_purchases',
      filters: { supplier: expected.supplier, deliveryWindow: expected.window },
    })
  })

  it.each([
    '上周交货的有多少条？', '上周和本周要交货的是哪些？', '这周下周交货的列出来。',
    '把下周要交的改成已完成', '下周交期改成上周', '请看另一个项目下周交货的物料',
    '下周交货的改看云海', '下周交货的都发给我', '本周要交付的有哪些？另外删掉购物清单',
    '本周几号？', '下周交货日期是什么？', '本周交期是什么时候？', '下周几交货？',
    '本周有多少条已经到货？', '本周没付款有几条？', '下周预计交货的有哪些，按价格排序',
  ])('does not discard a constraint in %s', question => {
    expect(reportFollowUp(question, [], true)?.kind).not.toBe('refine')
  })
})

describe('unfinished purchase counts with a delivery subset', () => {
  it.each([
    ['星河还有多少没交货？其中哪些会影响本周交付？', '星河', 'thisWeek', true],
    ['请问星河的外购件有几项没完成，里面下周交货的是哪些？', '星河', 'nextWeek', true],
    ['供应商“云海”的未完成采购项有多少？其中哪些要在下个星期交货？', '云海', 'nextWeek', false],
    ['未完成的外购件还有几条？这里面本周到期的有多少条？', undefined, 'thisWeek', false],
    ['还有多少条没完成的采购项，其中哪些要这周交货？', undefined, 'thisWeek', false],
  ] as const)('parses both clauses for %s', (input, supplier, deliveryWindow, verifySupplier) => {
    expect(parseWeeklyPurchase(input)).toEqual({
      kind: 'weekly', filters: { ...(supplier ? { supplier } : {}), deliveryWindow }, verifySupplier,
    })
  })

  it('uses the exact visible name when starting from a supplier report', () => {
    const text = '星河还有多少没交货？其中哪些会影响本周交付？'
    expect(parseWeeklyPurchase(text, ['星河工业'])).toEqual({ kind: 'clarify' })
    expect(parseWeeklyPurchase(text, ['星河', '星河工业'])).toMatchObject({ filters: supplier, verifySupplier: false })
  })

  it.each([
    '上周未完成的外购件有多少？其中本周交货的有哪些？',
    '其它项目的外购件还有几条没完成，其中哪些本周到期？',
    '星河还有多少没交货？其中哪些上周交货？',
    '星河还有多少没交货？其中哪些下周交货？帮我通知采购。',
    '星河还有多少没交货？其中下周交货日期是什么？',
    '未完成的外购件有几件？其中本周到期的是哪些？',
    '星河还有多少没交货？其中哪些要在本周交货和下周交货？',
    '星河还有多少没交货？其中哪些承诺本周交货，另外哪些按金额排序？',
    '供应商“星河”的外购件有几条未完成？其中哪些下周交货？改成已完成。',
  ])('rejects extra scopes and unsupported operations in %s', q => {
    expect(parseWeeklyPurchase(q)).toEqual({ kind: 'clarify' })
  })
})
