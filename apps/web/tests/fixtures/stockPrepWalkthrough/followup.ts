// Only the two synthetic source records below have a later PLM example. The
// comparison rows themselves must come from this run's confirmed split.
const nextReceipts = new Map([
  ['rec_syn_7', { batch: 3, code: 'WL-07', spec: 'Ø25', quantities: [6] }],
  ['rec_syn_8', { batch: 4, code: 'WL-08', spec: 'H25', quantities: [8, 5] }],
])

interface Source {
  id: string
  code: string
  name: string
  completed: boolean
  priorQuantity: number
  quantity: number
  priorUnit: string
  unit: string
  priorSpec: string
  spec: string
  issue?: {
    id: string
    sourceId: string
    code: string
    unit: string
    spec: string
    completed: boolean
    mode: string
    quantity: number
    total: number
  }
}

interface ProgressRow {
  id: string
  status: string
  done: boolean
}

export function followupFor(source: Source, progress: readonly ProgressRow[]) {
  const receipt = nextReceipts.get(source.id)
  const issue = source.issue
  if (!receipt || source.code !== receipt.code || source.spec !== receipt.spec || !issue
    || issue.sourceId !== source.id || issue.id !== 'extra-2-' + source.id || issue.code !== source.code
    || issue.spec !== source.spec || source.unit !== '件' || source.priorUnit !== source.unit || issue.unit !== source.unit
    || source.completed !== true || issue.completed !== false || !source.priorSpec?.trim()
    || !['independent', 'supplement'].includes(issue.mode)) return null
  const independent = issue.mode === 'independent'
  const total = source.priorQuantity + issue.quantity
  if (![source.priorQuantity, issue.quantity, source.quantity, total].every(value => Number.isSafeInteger(value) && value > 0)
    || source.quantity <= source.priorQuantity || total !== issue.total
    || source.quantity !== (independent ? issue.quantity : total)) return null
  const matches = progress.filter(row => row.id === issue.id)
  const active = matches[0]
  if (matches.length !== 1 || active?.status !== 'active' || typeof active.done !== 'boolean') return null

  const first = { quantity: source.priorQuantity, spec: source.priorSpec }
  const second = { quantity: issue.quantity, spec: issue.spec }
  // A separate demand must never get folded into the same total by default.
  // A supplement with a new model may have a model-only or an overall target.
  const options = []
  if (independent) options.push({ value: 'first', title: '第 1 批独立需求 · ' + first.quantity + ' 件' })
  if (independent || first.spec !== second.spec) {
    const title = independent ? '第 2 批独立需求' : '仅 ' + second.spec + ' 型号'
    options.push({ value: 'second', title: title + ' · ' + second.quantity + ' 件' })
  }
  if (!independent) options.push({ value: 'both', title: '两批同一需求 · ' + total + ' 件' })
  options.push({ value: 'new', title: '另有新需求，独立追加' })
  return {
    ...receipt, name: source.name, first, second, independent, total, options,
    // Saving or skipping a role is insufficient evidence of material completion.
    roleDone: active.done,
  }
}

export type Followup = NonNullable<ReturnType<typeof followupFor>>
