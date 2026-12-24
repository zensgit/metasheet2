/**
 * User-supplied arithmetic for the open review only. Line ids are local indexes, never
 * record ids. No result from this module is a change-plan decision or a write payload.
 */
export interface TrialLine {
  id: number
  quantity: number
  spec: string
  state: 'open' | 'completed' | 'unknown'
  included: boolean
}

export interface TrialInput {
  lines: TrialLine[]
  incoming: number
  incomingSpec: string
  /** The original change explicitly includes a model. Blank trial fields cannot erase that fact. */
  requireSpec?: boolean
  mode: 'compare' | 'independent'
  verified: boolean
  treatment: 'unset' | 'increment' | 'keep' | 'all'
  reductions: Record<number, number>
}

type Problem = 'invalid' | 'basis' | 'unknown' | 'verify' | 'spec' | 'protected' | 'reduction'
export interface QuantityTrialResult {
  problem: Problem | null
  basis: number | null
  delta: number | null
  total: number | null
  lines: (Pick<TrialLine, 'quantity' | 'spec' | 'state'> & { id: number | null })[]
}

function blocked(problem: Problem, basis: number | null = null, delta: number | null = null): QuantityTrialResult {
  return { problem, basis, delta, total: null, lines: [] }
}

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

// A fully deducted line has no model decision left. Already completed units of an
// older model may coexist with the incoming model, but they can never be converted.
export function trialModelChoice(retained: readonly TrialLine[], delta: number, incomingSpec: string): 'increase' | 'remaining' | null {
  const spec = incomingSpec.trim()
  if (!spec || retained.some(line => !line.spec.trim())) return null
  const different = retained.filter(line => line.spec.trim() !== spec)
  if (!different.length) return null
  if (delta > 0) return 'increase'
  if (different.some(line => line.state === 'open') || different.length === retained.length) return 'remaining'
  return null
}

export function previewQuantityTrial(input: TrialInput): QuantityTrialResult {
  const { lines, incoming, mode, treatment, reductions } = input
  const independent = mode === 'independent'
  if (!Array.isArray(lines) || !lines.length || !count(incoming)
    || (independent ? incoming === 0 : mode !== 'compare')
    || typeof input.incomingSpec !== 'string' || !['unset', 'increment', 'keep', 'all'].includes(treatment)
    || !reductions || typeof reductions !== 'object' || Array.isArray(reductions)) return blocked('invalid')

  let original = 0
  const ids = new Set<number>()
  for (const line of lines) {
    if (!line || !count(line.id) || ids.has(line.id) || !count(line.quantity) || line.quantity === 0
      || typeof line.spec !== 'string' || typeof line.included !== 'boolean'
      || !['open', 'completed', 'unknown'].includes(line.state)) return blocked('invalid')
    ids.add(line.id)
    original += line.quantity
  }
  if (!count(original)) return blocked('invalid')
  // Never infer the comparison basis from the most recent batch or a matching specification.
  const selected = independent ? [] : lines.filter(line => line.included)
  if (!independent && !selected.length) return blocked('basis')
  if (selected.some(line => line.state === 'unknown')) return blocked('unknown')
  if (input.verified !== true) return blocked('verify')
  const basis = selected.reduce((sum, line) => sum + line.quantity, 0)
  const delta = incoming - basis
  const total = original + delta
  if (!count(total)) return blocked('invalid')
  const spec = input.incomingSpec.trim()
  const protectedQty = selected.reduce((sum, line) => sum + (line.state === 'completed' ? line.quantity : 0), 0)
  if (incoming < protectedQty) return blocked('protected', basis, delta)
  if (incoming > 0 && ((input.requireSpec && !spec) || selected.some(line => !!line.spec.trim() !== !!spec))) {
    return blocked('spec', basis, delta)
  }

  // A negative difference must be allocated explicitly. No implicit FIFO, newest-first,
  // or proportional deduction. Reject stale allocations for a deselected or removed line.
  let deducted = 0
  const allocations = new Map<number, number>()
  for (const [key, quantity] of Object.entries(reductions)) {
    if (!count(quantity)) return blocked('reduction', basis, delta)
    if (!quantity) continue
    const line = selected.find(item => String(item.id) === key)
    if (!line || quantity > line.quantity || delta >= 0) return blocked('reduction', basis, delta)
    if (line.state === 'completed') return blocked('protected', basis, delta)
    allocations.set(line.id, quantity)
    deducted += quantity
  }
  if (deducted !== Math.max(-delta, 0)) return blocked('reduction', basis, delta)

  // Only use deductions that passed the checks above, including for the final breakdown.
  const remaining = (line: TrialLine) => line.quantity - (allocations.get(line.id) ?? 0)
  const retained = selected.filter(line => remaining(line) > 0)
  const choice = trialModelChoice(retained, delta, spec)
  if ((choice === 'increase' && treatment !== 'increment' && treatment !== 'all')
    || (choice === 'remaining' && treatment !== 'keep' && treatment !== 'all')) return blocked('spec', basis, delta)
  const updateAll = !independent && treatment === 'all'
  if (updateAll && retained.some(line => line.state === 'completed' && line.spec.trim() !== spec)) {
    return blocked('protected', basis, delta)
  }
  const result: QuantityTrialResult['lines'] = lines.map(line => {
    const quantity = remaining(line)
    const convert = updateAll && line.included && line.state === 'open' && quantity > 0 && line.spec.trim() !== spec
    return { id: line.id, quantity, spec: convert ? spec : line.spec, state: line.state }
  })
  if (delta > 0) result.push({ id: null, quantity: delta, spec, state: 'open' })
  return { problem: null, basis, delta, total, lines: result }
}
