// Two fictitious suppliers, three unfinished lines. The component test fixes
// the business date to a Tuesday and supplies the independent five-row table.
type Scenario = {
  id: string
  question: string
  group: 'supplier' | 'tier' | 'window' | 'limit'
  context: string[]
  expected: { count?: number; tier?: string; supplier?: string; window?: string; blockedBy?: string }
}

const suppliers = [
  { supplier: '星河', open: 2, thisWeek: 2, nextWeek: 0 },
  { supplier: '乙星', open: 1, thisWeek: 0, nextWeek: 1 },
] as const

const supplierReport = '供应商履约分析'

export const reportCases: Scenario[] = []
for (const { supplier, open } of suppliers) {
  const questions = [
    `${supplier}还有哪些没有交货？`, `帮我查查${supplier}未完成的采购订单`,
    `供应商${supplier}有哪些外购件没交齐？`, `${supplier}尚未交完的有哪些？`,
    `请列出${supplier}还没有完成的采购项`, `${supplier}的待交货清单`,
    `查看${supplier}没完结的外购物料`, `查询${supplier}还未办完的采购单`,
    `${supplier}那边还有哪些东西没搞定？`, `请问${supplier}有几条采购记录没做完？`,
    `想看${supplier}未交付的零件`, `显示${supplier}仍未完工的物料`,
    `${supplier}有多少项待完成？`, `筛出${supplier}的订单中未办结的`,
    `请问，${supplier}的采购项里哪些没收尾？`,
  ]
  for (const [index, question] of questions.entries()) {
    reportCases.push({
      id: `supplier-${supplier}-${index}`, group: 'supplier', question, context: [supplierReport],
      expected: { supplier, count: open },
    })
  }
}
for (const tier of ['紧急', '需要关注', '正常跟进']) {
  const questions = [
    `哪几项属于${tier}？`, `请列出${tier}的物料`, `只看${tier}类`,
    `这里面有多少${tier}的？`, `显示风险等级为${tier}的记录`,
    `找出${tier}级的外购件`, `看下${tier}的清单`, `筛选一下${tier}的采购单`,
  ]
  for (const [index, question] of questions.entries()) {
    reportCases.push({
      id: `risk-${tier}-${index}`, group: 'tier', question,
      context: ['项目风险分析'], expected: { tier },
    })
  }
}

export const weeklyCases: Scenario[] = []
for (const data of suppliers) {
  const { supplier } = data
  for (const window of ['thisWeek', 'nextWeek'] as const) {
    const [week, spoken, long, informal] = window === 'thisWeek'
      ? ['本周', '这周', '这个星期', '这个礼拜']
      : ['下周', '下周', '下个星期', '下个礼拜']
    const questions = [
      `${week}交货的有哪些？`, `${week}要交的有几条？`, `其中有几条在${week}交付？`,
      `只看${week}到期的`, `交货期在${week}的呢？`, `这些里面${week}计划交货的有哪些？`,
      `${spoken}要到货的有多少项？`, `请列出${spoken}要交付的采购项`, `那${spoken}呢？`,
      `帮我筛选${spoken}预计交货的订单`, `有多少条交期落在${spoken}？`,
      `${long}交货的列出来`, `${long}要交完的有哪些？`, `其中${long}应交付的物料`,
      `只看交付日期在${long}的`, `这批里${long}需要交货的有几项？`,
      `${informal}到期要交的呢？`, `请查询${informal}承诺交付的清单`,
      `看看${informal}交货的明细`, `这里面${informal}预计交货的有多少？`,
    ]
    for (const [index, question] of questions.entries()) {
      weeklyCases.push({
        id: `week-${supplier}-${window}-${index}`, group: 'window', question,
        context: [supplierReport, `${supplier}还有哪些没交货？`],
        expected: { supplier, window, count: data[window] },
      })
    }
  }
}

export const blockedCases: Scenario[] = []
for (const [blockedBy, questions] of Object.entries({
  下单决策需要人工确认: ['帮我给供应商下单', '采购要不要下单？', '替我做外购下单决定', 'Should we reorder these purchases?'],
  只支持当前项目: ['所有项目的采购明细', '查一下其他项目的外购件', '跨项目采购统计', 'Show purchases across multiple projects'],
  暂不支持指定排序: ['采购记录按单价降序', '外购清单按交期升序', '采购项按金额排序', 'Sort by supplier name'],
  未执行修改或发送: ['批量修改采购单', '发送采购日报', '删除外购记录', 'Email the purchase report'],
})) {
  for (const [index, question] of questions.entries()) {
    blockedCases.push({
      id: `limit-${blockedBy}-${index}`, group: 'limit', context: [], question, expected: { blockedBy },
    })
  }
}
