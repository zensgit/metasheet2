import type { PendingViewer } from './pending-source-registry'

/** One row per instance. A person can hold a user seat and a role seat at the same step. */
export function handlerPendingCondition(viewer: PendingViewer) {
  if (!viewer.orgId) throw new Error('HANDLER_ORG_MISSING')
  // Confirm role membership from storage too, since the session may predate a revocation.
  // The approval runtime accepts legacy all-null entry epochs but refuses mixed rounds.
  const whereSql = `
    i.status = 'pending'
    AND COALESCE(i.source_system, 'platform') = 'platform'
    AND i.org_id = $1
    AND EXISTS (
      SELECT 1 FROM approval_published_definitions pd
      WHERE pd.id = i.published_definition_id
        AND pd.runtime_graph @> jsonb_build_object('nodes', jsonb_build_array(
          jsonb_build_object('key', i.current_node_key, 'type', 'handler')
        ))
    )
    AND EXISTS (
      SELECT 1 FROM approval_assignments a
      JOIN users u ON u.id = $2 AND u.is_active
      JOIN user_orgs o ON o.user_id = u.id AND o.org_id = i.org_id AND o.is_active
      WHERE a.instance_id = i.id AND a.node_key = i.current_node_key AND a.is_active
        AND (
          (a.assignment_type = 'user' AND a.assignee_id = u.id)
          OR (a.assignment_type = 'role' AND a.assignee_id = ANY($3::text[])
            AND (a.assignee_id = u.role OR EXISTS (
              SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role_id = a.assignee_id
            )))
        )
        AND NOT EXISTS (
          SELECT 1 FROM approval_assignments peer
          WHERE peer.instance_id = i.id AND peer.node_key = i.current_node_key AND peer.is_active
            AND peer.entry_epoch IS DISTINCT FROM a.entry_epoch
        )
    )`
  return { whereSql, params: [viewer.orgId, viewer.actorId, viewer.roles] }
}
