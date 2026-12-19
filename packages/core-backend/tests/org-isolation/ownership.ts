/**
 * MO-S2b: resolve which organization-owned row a written row belongs to, from the table-class manifest. A table's
 * `parent` chain decides by default; a registered `variant` decides the rows it matches. Review round 1: approval
 * reminder notifications live in the multitable notification table (event `notification.sent`) with an empty sheet and
 * record and carry the approval in the message's last line, so they are a variant of their own — backfill or scans that followed
 * `sheet_id -> meta_sheets` would miss the whole class.
 */
import { TABLE_CLASSES } from './manifests/table-classes'

export interface OwnershipBasis { table: string; kind: 'parent' | 'variant' | 'org-column'; name?: string; target: string; id: string | null }

const resolvers: Record<string, (row: Record<string, unknown>) => string | null> = {
  // Reminders and receipts use the approval detail path. A pending assignment ends in batchPostPath.
  'approval-path-in-message': row => {
    const last = String(row.message ?? '').split('\n').pop() ?? ''
    const m = last.match(/^\/approvals\/([^/\s]+)$/)
    if (!m) {
      const task = last.match(/^\/multitable\/([A-Za-z0-9%._~!*'()-]+)\/batch\?batchInstance=([A-Za-z0-9_-]{1,128})$/)
      if (!task) return null
      try {
        const sheet = decodeURIComponent(task[1])
        if (!sheet.trim() || sheet === '.' || sheet === '..' || sheet.includes(String.fromCharCode(0))
          || /[\\/?#%]/.test(sheet) || encodeURIComponent(sheet) !== task[1]) return null
        return task[2]
      } catch { return null }
    }
    // A malformed escape is an unresolved row (reported by the scan), not an exception that stops a backfill.
    try { return decodeURIComponent(m[1]) } catch { return null }
  },
}

export function ownershipBasis(table: string, row: Record<string, unknown>): OwnershipBasis {
  const entry = TABLE_CLASSES[table]
  if (!entry) throw new Error(`${table} has no table class`)
  for (const variant of entry.variants ?? []) {
    if (Object.entries(variant.when).every(([column, value]) => row[column] === value)) {
      const resolve = resolvers[variant.resolve]
      if (!resolve) throw new Error(`${table}: variant ${variant.name} names unknown resolver ${variant.resolve}`)
      return { table, kind: 'variant', name: variant.name, target: variant.target, id: resolve(row) }
    }
  }
  if (entry.orgColumn && !/to add/.test(entry.orgColumn)) return { table, kind: 'org-column', target: 'organization', id: (row[entry.orgColumn] as string) ?? null }
  const chain = entry.parent?.match(/^([a-z0-9_]+) -> ([a-z0-9_]+)/)
  if (!chain) throw new Error(`${table}: no parent chain`)
  const id = row[chain[1]]
  return { table, kind: 'parent', target: chain[2], id: typeof id === 'string' && id !== '' ? id : null }
}

export const OWNERSHIP_RESOLVERS: readonly string[] = Object.keys(resolvers)
