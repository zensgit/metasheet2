/**
 * MO-S2b: resolve which organization-owned row a written row belongs to, from the table-class manifest. A table's
 * `parent` chain decides by default; a registered `variant` decides the rows it matches. Review round 1: approval
 * reminder notifications live in the multitable notification table (event `notification.sent`) with an empty sheet and
 * record and carry the approval in the message's last line, so they are a variant of their own — backfill or scans that followed
 * `sheet_id -> meta_sheets` would miss the whole class.
 *
 * Attack round 4 (2026-12-16): a parent chain may name a composite key (`connection_id,provider -> directory_integrations`,
 * the columns of the child's composite foreign key, the parent's identifying column first), and a key column may be an
 * integer (node-postgres returns int2/int4 as a JS number). The basis id is the parent's identifying value as text; it
 * is null only when the row has no parent (a key column null or empty) — never because of the value's type. A value of
 * any other type, or a column the row does not have, is an error, not an unresolved row.
 */
import { TABLE_CLASSES } from './manifests/table-classes'

export interface OwnershipBasis { table: string; kind: 'parent' | 'variant' | 'org-column'; name?: string; target: string; id: string | null }

function learningRecord(row: Record<string, unknown>): string | null {
  const id = String(row.record_id ?? '')
  return /\n\/(?:learn|admin\/elearning)$/.test(String(row.message ?? ''))
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null
}

const resolvers: Record<string, (row: Record<string, unknown>) => string | null> = {
  'learning-version-in-record': learningRecord,
  'learning-assignment-in-record': learningRecord,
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

/** A key value as the basis id: text as it is, an integer as its decimal text; null / empty means "no parent". */
function keyValue(table: string, column: string, row: Record<string, unknown>): string | null {
  if (!(column in row)) throw new Error(`${table}: the row has no column ${column}`)
  const value = row[column]
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string') return value
  if ((typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'bigint') return String(value)
  throw new Error(`${table}.${column}: a ${typeof value} key value cannot name a row`)
}

/** `column -> table` or `column,column,... -> table`: the child's key columns, the parent's identifying column first. */
const PARENT_CHAIN = /^([a-z0-9_]+(?:,[a-z0-9_]+)*) -> ([a-z0-9_]+)$/

export function parentChain(table: string): { columns: string[]; target: string } | null {
  const m = TABLE_CLASSES[table]?.parent?.match(PARENT_CHAIN)
  return m ? { columns: m[1].split(','), target: m[2] } : null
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
  if (entry.orgColumn && !/to add/.test(entry.orgColumn)) return { table, kind: 'org-column', target: 'organization', id: keyValue(table, entry.orgColumn, row) }
  const chain = parentChain(table)
  if (!chain) throw new Error(`${table}: no parent chain`)
  // Every column of a composite key must be there: the foreign key is not checked when one of them is null.
  const values = chain.columns.map(column => keyValue(table, column, row))
  return { table, kind: 'parent', target: chain.target, id: values.includes(null) ? null : values[0] }
}

export const OWNERSHIP_RESOLVERS: readonly string[] = Object.keys(resolvers)
