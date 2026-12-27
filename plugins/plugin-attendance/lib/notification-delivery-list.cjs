'use strict'

function validPageNumber(value) {
  return value === undefined || (typeof value === 'string' && /^\d+$/.test(value)
    && Number.isSafeInteger(Number(value)) && Number(value) > 0)
}

function validDeliveryListQuery(query, offset) {
  if (query.consistency === undefined) return true
  return query.consistency === 'snapshot'
    && (query.status === undefined || typeof query.status === 'string')
    && validPageNumber(query.page) && validPageNumber(query.pageSize) && Number.isSafeInteger(offset)
}

async function readNotificationDeliveries(db, { orgId, status, pageSize, offset, consistency }) {
  if (consistency !== 'snapshot') {
    // Keep the original statements and binds for the legacy and shadow route contracts.
    const filterParams = status ? [orgId, status] : [orgId]
    const statusClause = status ? 'AND status = $2' : ''
    const countRows = await db.query(
      `SELECT COUNT(*)::int AS total
               FROM attendance_notification_deliveries
              WHERE org_id = $1 ${statusClause}`,
      filterParams,
    )
    const rows = await db.query(
      `SELECT *
               FROM attendance_notification_deliveries
              WHERE org_id = $1 ${statusClause}
              ORDER BY updated_at DESC, created_at DESC
              LIMIT $${filterParams.length + 1} OFFSET $${filterParams.length + 2}`,
      [...filterParams, pageSize, offset],
    )
    const counterRows = await db.query(
      `SELECT status, COUNT(*)::int AS count
               FROM attendance_notification_deliveries
              WHERE org_id = $1
              GROUP BY status`,
      [orgId],
    )
    return { rows, total: Number(countRows[0]?.total ?? 0), counterRows }
  }

  // One statement gives the page and counts the same snapshot. The aggregate always
  // yields a row, even when the page is empty or past the last matching item.
  const rows = await db.query(
    `SELECT page.*, summary.matched, summary.counter_rows
       FROM (
         SELECT COALESCE(SUM(count) FILTER (WHERE $2::text IS NULL OR status = $2), 0)::int AS matched,
                COALESCE(jsonb_agg(bucket), '[]'::jsonb) AS counter_rows
           FROM (
             SELECT status, COUNT(*)::int AS count
               FROM attendance_notification_deliveries
              WHERE org_id = $1
              GROUP BY status
           ) bucket
       ) summary
       LEFT JOIN (
         SELECT *
           FROM attendance_notification_deliveries
          WHERE org_id = $1 AND ($2::text IS NULL OR status = $2)
          ORDER BY updated_at DESC, created_at DESC, id DESC
          LIMIT $3 OFFSET $4
       ) page ON true
      ORDER BY page.updated_at DESC, page.created_at DESC, page.id DESC`,
    [orgId, status, pageSize, offset],
  )
  const { matched, counter_rows: counterRows } = rows[0]
  return { rows: rows[0].id == null ? [] : rows, total: matched, counterRows }
}

module.exports = { validDeliveryListQuery, readNotificationDeliveries }
