import type { StockPreparationDiffChangeType, StockPreparationSnapshotDiffRow } from './bomSnapshotDiff'

export const snapshotDiffGroupIds = [
  'all', 'added', 'removed', 'quantity', 'spec', 'parameters', 'structure', 'source', 'issues', 'unchanged',
] as const
export type SnapshotDiffGroup = (typeof snapshotDiffGroupIds)[number]

const changeGroups: Record<StockPreparationDiffChangeType, Exclude<SnapshotDiffGroup, 'all' | 'unchanged'>> = {
  added: 'added',
  removed: 'removed',
  quantity_changed: 'quantity',
  spec_changed: 'spec',
  unit_changed: 'parameters',
  version_changed: 'parameters',
  material_changed: 'parameters',
  component_code_changed: 'parameters',
  path_changed: 'structure',
  parent_changed: 'structure',
  source_fingerprint_changed: 'source',
  invalid_qty: 'issues',
  missing_child_bom: 'issues',
  duplicate_path_key: 'issues',
  missing_path_key: 'issues',
}

function groupsForRow(row: StockPreparationSnapshotDiffRow): Set<SnapshotDiffGroup> {
  const groups = new Set<SnapshotDiffGroup>(row.changeTypes.map(type => changeGroups[type]))
  if (groups.has('spec')) groups.add('parameters')
  // The engine emits one record for an ambiguous group of duplicate paths.
  if (row.rowCount !== 1) groups.add('issues')
  switch (row.diffType) {
    case 'held':
      groups.add('issues')
      break
    case 'added':
    case 'removed':
      // The engine includes a matching token. Keep the type visible even if the tokens disagree.
      if (!groups.has(row.diffType) || groups.size > 1) groups.add('issues')
      groups.add(row.diffType)
      break
    case 'changed':
      if (!groups.size || groups.has('added') || groups.has('removed')) groups.add('issues')
      break
    case 'unchanged':
      groups.add(groups.size === 0 && row.reviewStatus === 'ready' ? 'unchanged' : 'issues')
      break
  }
  return groups
}

export function groupSnapshotDiffRows(
  rows: readonly StockPreparationSnapshotDiffRow[],
  group: SnapshotDiffGroup,
  heldOnly: boolean,
) {
  const counts: Record<SnapshotDiffGroup, number> = {
    all: rows.length, added: 0, removed: 0, quantity: 0, spec: 0, parameters: 0,
    structure: 0, source: 0, issues: 0, unchanged: 0,
  }
  let heldCount = 0
  const visible: StockPreparationSnapshotDiffRow[] = []
  for (const row of rows) {
    const groups = groupsForRow(row)
    for (const id of groups) counts[id]++
    const held = row.reviewStatus === 'held'
    if (held) heldCount++
    if ((group === 'all' || groups.has(group)) && (!heldOnly || held)) visible.push(row)
  }
  return { counts, visible, heldCount }
}
