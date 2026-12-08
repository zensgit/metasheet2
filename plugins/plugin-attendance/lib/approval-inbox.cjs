// Only inputs derived from the authenticated principal enter the assignment predicate.
async function listApprovalInbox(db, { orgId, actorId, roles, permissions, tab, pageSize, offset, dispatchScopeSql, shorteningEnabled = false }) {
  const params = [orgId, actorId]
  let predicate
  if (tab === 'mine') {
    predicate = 'ar.user_id = $2'
  } else if (tab === 'processed') {
    predicate = `EXISTS (SELECT 1 FROM approval_records rec
      WHERE rec.instance_id = ai.id AND rec.actor_id = $2 AND rec.action IN ('approve', 'reject'))`
  } else if (tab === 'pending') {
    params.push(roles, permissions)
    const assigned = `EXISTS (
      SELECT 1 FROM approval_assignments a
      WHERE a.instance_id = ai.id AND a.is_active AND a.node_key = ai.current_node_key
        AND ((a.assignment_type = 'user' AND a.assignee_id = $2)
          OR (a.assignment_type = 'role' AND a.assignee_id = ANY($3::text[]))
          OR (a.assignment_type = 'source_queue' AND a.assignee_id = ANY($4::text[]))))`
    // Zero-step dispatches use scheduler scope alone. A string-encoded legacy flow may contain seats.
    predicate = `ar.status = 'pending' AND ai.status = 'pending'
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
  if (shorteningEnabled && tab !== 'mine') {
    const recipient = tab === 'pending'
      ? `round.outcome = 'pending' AND EXISTS (
          SELECT 1 FROM approval_assignments seat
          JOIN approval_instances engine ON engine.id = seat.instance_id AND engine.status = 'pending'
          WHERE seat.instance_id = round.engine_instance_id AND seat.node_key = engine.current_node_key
            AND seat.assignment_type = 'user' AND seat.assignee_id = $2 AND seat.is_active)`
      : `EXISTS (SELECT 1 FROM approval_records vote
          WHERE vote.instance_id = round.engine_instance_id AND vote.actor_id = $2
            AND vote.action IN ('approve', 'reject'))`
    predicate = `((${predicate}) OR (ar.request_type = 'leave' AND EXISTS (
      SELECT 1 FROM approval_rounds round
      JOIN user_orgs member ON member.org_id = ar.org_id AND member.user_id = $2 AND member.is_active
      JOIN users principal ON principal.id = member.user_id AND principal.is_active
      WHERE round.document_id = ai.id AND round.kind = 'comp_time_shorten' AND ${recipient})))`
  }
  const instanceJoin = tab === 'mine' ? 'LEFT JOIN' : 'JOIN'
  const from = `FROM attendance_requests ar ${instanceJoin} approval_instances ai
    ON ai.id = ar.approval_instance_id AND ai.workflow_key = 'attendance.request'
    LEFT JOIN users requester_user ON requester_user.id = ar.user_id AND EXISTS (
      SELECT 1 FROM user_orgs requester_org
      WHERE requester_org.user_id = requester_user.id AND requester_org.org_id = ar.org_id)
    WHERE ar.org_id = $1 AND (ar.request_type <> 'business_trip' OR EXISTS (
      SELECT 1 FROM users u JOIN user_orgs uo ON uo.user_id = u.id
      WHERE u.id = $2 AND u.is_active AND uo.is_active AND uo.org_id = ar.org_id))
      AND ${predicate}`
  const [page] = await db.query(`WITH matched AS NOT MATERIALIZED (
      SELECT ar.id, ar.user_id, NULLIF(BTRIM(requester_user.name), '') AS user_name,
             ar.request_type, ar.work_date, ar.created_at ${from}
    )
    SELECT COALESCE((SELECT json_agg(p) FROM (
      SELECT id, user_id, user_name, request_type, to_char(work_date, 'YYYY-MM-DD') AS work_date
      FROM matched ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    ) p), '[]'::json) AS items, (SELECT count(*)::int FROM matched) AS total`, [...params, pageSize, offset])
  return page
}

module.exports = { listApprovalInbox }
