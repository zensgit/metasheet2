import type { HandoffBatch, HandoffRow } from './api/stock-prep-row-handoffs'

export type HandoffRowFilter = 'all' | 'mine' | 'pending' | 'saved' | 'skipped' | 'missing' | 'withdrawn' | 'voided'

export interface HandoffProgress {
  counts: Record<HandoffRowFilter, number>
  active: number
  steps: Array<{
    stepKey: string
    phase: 'past' | 'current' | 'future' | 'waiting' | 'closed'
    pending: number
    saved: number
    skipped: number
  }>
  matches: (row: HandoffRow, filter: HandoffRowFilter) => boolean
}

type RowCategory = Exclude<HandoffRowFilter, 'all' | 'mine'>

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

/** The detail endpoint omits unreadable rows. Progress describes this visible snapshot only. */
export function handoffProgress(batch: HandoffBatch): HandoffProgress | null {
  if (!Array.isArray(batch?.rows) || !validKey(batch.stepKey) ||
    (batch.status !== 'open' && batch.status !== 'completed')) return null

  const entry = batch.flows?.entry
  if (batch.flows !== undefined && entry !== null &&
    (entry?.phase !== 'entry' || !['creating', 'pending', 'released', 'returned', 'blocked', 'completed'].includes(entry.status))) return null
  const waiting = !!entry && entry.status !== 'released'
  const currentPhase = batch.status === 'completed' ? 'closed' : waiting ? 'waiting' : 'current'

  // The API repeats the ordered handling steps on every row, excluding the initiator.
  const sequence = batch.rows.length ? batch.rows[0]?.steps : []
  if (!Array.isArray(sequence)) return null
  const current = sequence.findIndex(step => step?.stepKey === batch.stepKey)
  if (batch.rows.length && current < 0) return null

  const keys = new Set<string>()
  const steps: HandoffProgress['steps'] = []
  for (const step of sequence) {
    if (!validKey(step?.stepKey) || keys.has(step.stepKey)) return null
    keys.add(step.stepKey)
    const phase = steps.length < current ? 'past' : steps.length > current ? 'future' : currentPhase
    steps.push({ stepKey: step.stepKey, phase, pending: 0, saved: 0, skipped: 0 })
  }

  const counts = { all: batch.rows.length, mine: 0, pending: 0, saved: 0, skipped: 0, missing: 0, withdrawn: 0, voided: 0 }
  const ids = new Set<string>()
  const visible = new WeakMap<HandoffRow, { category: RowCategory; mine: boolean }>()
  let active = 0
  for (const row of batch.rows) {
    if (!validKey(row?.recordId) || ids.has(row.recordId) ||
      !['active', 'withdrawn', 'voided'].includes(row.status) || typeof row.missing !== 'boolean' ||
      !Array.isArray(row.steps) || row.steps.length !== steps.length) return null
    ids.add(row.recordId)

    const available = row.status === 'active' && !row.missing
    if (available) active++
    for (const [i, step] of row.steps.entries()) {
      if (step?.stepKey !== steps[i].stepKey || !['pending', 'saved', 'skipped'].includes(step.status)) return null
      if (available) steps[i][step.status]++
    }

    const category = row.status !== 'active' ? row.status : row.missing ? 'missing' : row.steps[current].status
    const mine = currentPhase === 'current' && category === 'pending' && row.canHandle === true
    counts[category]++
    if (mine) counts.mine++
    visible.set(row, { category, mine })
  }

  return {
    counts, active, steps,
    matches(row, filter) {
      const item = visible.get(row)
      return !!item && (filter === 'all' || filter === item.category || (filter === 'mine' && item.mine))
    },
  }
}
