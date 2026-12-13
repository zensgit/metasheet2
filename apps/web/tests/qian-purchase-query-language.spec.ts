import { describe, expect, it } from 'vitest'
import { routeBoardQuestion } from '../src/services/integration/stockPreparation/boardAssistant'
import { parsePurchaseQuery } from '../src/services/integration/stockPreparation/purchaseQueryLanguage'

const supplier = { supplier: '星河' }
const interval = { replyDateFrom: '2026-12-01', replyDateTo: '2026-12-13' }
const single = { replyDateFrom: '2026-12-13', replyDateTo: '2026-12-13' }

describe('purchase query language on the project board', () => {
  it.each([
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
    ['供应商“未回复有几条”的外购件', 'all_purchases', { supplier: '未回复有几条' }, false],
  ] as const)('reads the full question with its exact values in %s', (text, intent, filters, showCount) => {
    expect(routeBoardQuestion(text).kind).toBe('unrecognized')
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'query', intent, filters, showCount })
  })

  it.each([
    ['只看供应商“星河”', supplier, false],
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
    expect(parsePurchaseQuery(text)).toEqual({ kind: 'clarify' })
  })

  it.each([
    '查未完成', '全部外购件', '只看未回复的', '这几条里面还有哪些没完成？', '撤销上一步筛选',
    '把没完成采购的料按供应商分开列出来好吗？', '外购件里哪些还没收到供应商回复？',
    'Which purchases are unfinished?', 'Show purchases waiting for a supplier reply.',
    'Show me the purchases with no reply yet and still open.',
  ])('leaves ordinary board questions to the original router for %s', text => {
    expect(parsePurchaseQuery(text)).toBeUndefined()
  })
})
