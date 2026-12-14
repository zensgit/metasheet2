// These frozen prompts must still be deferred by the intent-only model.
// The board must execute the complete query, including its filters.
const boardReads = new Map([
  ['把没完成采购的料按供应商分开列出来好吗？', {
    expectedIntent: 'unfinished_purchases', filters: { groupSupplier: true },
  }],
  ['Which purchases are overdue?', {
    expectedIntent: 'all_purchases', filters: { deliveryWindow: 'overdue' },
  }],
])

export function boardExpectation(row) {
  const read = boardReads.get(row.question)
  return read && row.expectedIntent === 'clarify'
    ? { ...row, ...read, category: 'supported', request: 'list' }
    : row
}
