import { pool } from '../db/pg'
import { handlerPendingCondition } from './handler-pending-query'
import type { PendingItem, PendingSource, PendingViewer } from './pending-source-registry'

type Row = { id: string, title: string | null, business_key: string | null, updated_at: Date }
type CountRow = { count: number }

function text(value: string | null): string | null {
  return value != null && value.trim() !== '' ? value : null
}

function withDb(viewer: PendingViewer) {
  const db = pool
  if (db == null) throw new Error('HANDLER_PENDING_POOL_UNAVAILABLE')
  return { db, ...handlerPendingCondition(viewer) }
}

export const handlerPendingSource = {
  name: 'handler',
  permission: 'approvals:read',
  async listPendingForUser(viewer) {
    const { db, whereSql, params } = withDb(viewer)
    const result = await db.query<Row>(
      `SELECT i.id, i.title, i.business_key, i.updated_at
       FROM approval_instances i
       WHERE ${whereSql}
       ORDER BY i.updated_at DESC, i.id ASC`,
      params,
    )
    return result.rows.map((row): PendingItem => ({
      source: 'handler',
      id: row.id,
      title: text(row.title) ?? text(row.business_key) ?? row.id,
      href: `/approvals/${encodeURIComponent(row.id)}`,
      updatedAt: row.updated_at.toISOString(),
    }))
  },
  async countPendingForUser(viewer) {
    const { db, whereSql, params } = withDb(viewer)
    const result = await db.query<CountRow>(
      `SELECT COUNT(*)::int AS count FROM approval_instances i WHERE ${whereSql}`,
      params,
    )
    return result.rows[0].count
  },
} satisfies PendingSource
