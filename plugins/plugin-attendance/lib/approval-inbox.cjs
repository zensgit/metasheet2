// The first calculation snapshot records the creator. Later versions record editors.
const delegateJoin = `LEFT JOIN attendance_request_calculation_snapshots creation
  ON creation.org_id = ar.org_id AND creation.request_id = ar.id AND creation.version = 1
  AND creation.subject_user_id = ar.user_id
  LEFT JOIN attendance_result_operations receipt ON creation.request_id IS NULL AND receipt.org_id = ar.org_id
    AND receipt.entrypoint = 'request_create' AND receipt.state = 'completed' AND receipt.resolved_request_id = ar.id
    AND receipt.response_snapshot #>> '{data,request,user_id}' = ar.user_id
  LEFT JOIN users delegate_user ON delegate_user.id = NULLIF(COALESCE(creation.created_by, receipt.actor_id), ar.user_id) AND EXISTS (
    SELECT 1 FROM user_orgs membership WHERE membership.org_id = ar.org_id AND membership.user_id = delegate_user.id)`
const delegateFields = `NULLIF(COALESCE(creation.created_by, receipt.actor_id), ar.user_id) AS delegate_id, NULLIF(BTRIM(delegate_user.name), '') AS delegate_name`

// True when the actor is a party to the request: its employee, the shift-swap counterparty, or the
// person who filed it (first calculation snapshot or completed creation receipt).
function attendanceRequestPartySql(alias, actorParam) {
  return `(${alias}.user_id = ${actorParam}
    OR EXISTS (SELECT 1 FROM attendance_shift_swap_requests party_swap
      WHERE party_swap.request_id = ${alias}.id AND party_swap.counterparty_user_id = ${actorParam})
    OR EXISTS (SELECT 1 FROM attendance_request_calculation_snapshots party_creation
      WHERE party_creation.org_id = ${alias}.org_id AND party_creation.request_id = ${alias}.id
        AND party_creation.version = 1 AND party_creation.created_by = ${actorParam})
    OR EXISTS (SELECT 1 FROM attendance_result_operations party_receipt
      WHERE party_receipt.org_id = ${alias}.org_id AND party_receipt.entrypoint = 'request_create'
        AND party_receipt.state = 'completed' AND party_receipt.resolved_request_id = ${alias}.id
        AND party_receipt.actor_id = ${actorParam}))`
}

// Only inputs derived from the authenticated principal enter the assignment predicate.
async function listApprovalInbox(db, { orgId, actorId, roles, permissions, tab, pageSize, offset, dispatchScopeSql, fullAdmin }) {
  const params = [orgId, actorId]
  let predicate
  if (tab === 'mine') {
    predicate = 'ar.user_id = $2'
  } else if (tab === 'dispatch') {
    predicate = `ar.request_type = 'schedule_dispatch' AND ar.status = 'pending' AND EXISTS (
      SELECT 1 FROM attendance_schedule_dispatch_requests d
      WHERE d.org_id = ar.org_id AND d.request_id = ar.id ${dispatchScopeSql(params)})`
  } else if (tab === 'processed') {
    predicate = `EXISTS (SELECT 1 FROM approval_records rec
      WHERE rec.instance_id = ai.id AND rec.actor_id = $2 AND rec.action IN ('approve', 'reject'))`
  } else if (tab === 'pending') {
    if (!fullAdmin) params.push(roles, permissions)
    const assigned = fullAdmin ? 'TRUE' : `EXISTS (
      SELECT 1 FROM approval_assignments a
      WHERE a.instance_id = ai.id AND a.is_active AND a.node_key = COALESCE(ai.current_node_key, 'attendance_request_step_' || GREATEST(ai.current_step, 0)::text)
        AND ((a.assignment_type = 'user' AND a.assignee_id = $2)
          OR (a.assignment_type = 'role' AND a.assignee_id = ANY($3::text[]))
          OR (a.assignment_type = 'source_queue' AND a.assignee_id = ANY($4::text[]))))`
    // Zero-step dispatches use scheduler scope alone. A string-encoded legacy flow may contain seats.
    predicate = `ar.status = 'pending' AND ai.status = 'pending' AND NOT ${attendanceRequestPartySql('ar', '$2')}
      AND (ar.request_type <> 'schedule_dispatch' OR EXISTS (
        SELECT 1 FROM attendance_schedule_dispatch_requests d
        WHERE d.org_id = ar.org_id AND d.request_id = ar.id ${dispatchScopeSql(params)}))
      AND (${assigned} OR (ar.request_type = 'schedule_dispatch'
        AND jsonb_typeof(ar.metadata) IS DISTINCT FROM 'string'
        AND jsonb_typeof(ar.metadata->'approvalFlow') IS DISTINCT FROM 'string'
        AND COALESCE(ar.metadata #> '{approvalFlow,steps}', '[]'::jsonb) IN ('[]'::jsonb, 'null'::jsonb)))`
  } else {
    throw new Error('INVALID_APPROVAL_INBOX_TAB')
  }
  const instanceJoin = tab === 'mine' || tab === 'dispatch' ? 'LEFT JOIN' : 'JOIN'
  const from = `FROM attendance_requests ar ${instanceJoin} approval_instances ai
    ON ai.id = ar.approval_instance_id AND ai.workflow_key = 'attendance.request'
    LEFT JOIN users requester_user ON requester_user.id = ar.user_id AND EXISTS (
      SELECT 1 FROM user_orgs requester_org
      WHERE requester_org.user_id = requester_user.id AND requester_org.org_id = ar.org_id)
    ${delegateJoin}
    WHERE ar.org_id = $1 AND (ar.request_type <> 'business_trip' OR EXISTS (
      SELECT 1 FROM users u JOIN user_orgs uo ON uo.user_id = u.id
      WHERE u.id = $2 AND u.is_active AND uo.is_active AND uo.org_id = ar.org_id))
      AND ${predicate}`
  const [page] = await db.query(`WITH matched AS NOT MATERIALIZED (
      SELECT ar.id, ar.user_id, NULLIF(BTRIM(requester_user.name), '') AS user_name, ${delegateFields},
             ar.request_type, ar.work_date, ar.created_at ${from}
    )
    SELECT COALESCE((SELECT json_agg((to_jsonb(p) - 'created_at') ORDER BY created_at DESC, id DESC) FROM (
      SELECT id, user_id, user_name, delegate_id, delegate_name, created_at, request_type, to_char(work_date, 'YYYY-MM-DD') AS work_date
      FROM matched ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    ) p), '[]'::json) AS items, (SELECT count(*)::int FROM matched) AS total`, [...params, pageSize, offset])
  return page
}

module.exports = { listApprovalInbox, delegateJoin, delegateFields, attendanceRequestPartySql }
