import { localMemberProfileEnabled } from '../directory/local-member-profile-flag'

// Embed in the directory statement so the actor, cards and relationships use one snapshot.
// Count all primary assignments and manager flags before filtering invalid links.
export function phoneRelations(): string {
  // A profile can supply a primary department, never a manager or an authorization binding.
  const profile = localMemberProfileEnabled() ? ` OR (
        $1 = 'default' AND l.link_status = 'profile' AND l.match_strategy = 'local_member_profile'
        AND a.provider = 'local' AND a.corp_id IS NULL AND a.external_key = 'default:' || m.id
      )` : ''
  return `WITH source AS (
    SELECT id FROM directory_integrations WHERE org_id=$1 AND provider='local' AND status='active'
  ), departments AS (
    SELECT d.id,d.name FROM directory_departments d JOIN source s ON d.integration_id=s.id
    WHERE d.is_active AND d.provider='local' AND (SELECT count(*) FROM source)=1
  ), linked AS (
    SELECT m.id AS uid, a.id AS aid, a.provider, a.external_user_id, l.link_status,
      count(*) OVER (PARTITION BY m.id) AS links
    FROM members m JOIN directory_account_links l ON l.local_user_id=m.id
    JOIN directory_accounts a ON a.id=l.directory_account_id AND a.is_active
      AND (l.link_status='linked'${profile})
    JOIN source s ON s.id=a.integration_id
  ), assignments AS (
    SELECT l.uid, l.aid, l.link_status, ad.directory_department_id AS did, count(*) OVER (PARTITION BY l.uid) AS primaries
    FROM linked l JOIN directory_account_departments ad ON ad.directory_account_id=l.aid AND ad.is_primary
    WHERE l.links=1 AND l.provider='local' AND l.external_user_id=l.uid
  ), verified AS (
    SELECT a.* FROM assignments a JOIN departments d ON d.id=a.did WHERE a.primaries=1
  ), managers AS (
    SELECT d.id AS did,min(v.uid) AS uid FROM departments d
    JOIN directory_account_departments ad ON ad.directory_department_id=d.id AND ad.is_manager
    LEFT JOIN verified v ON v.aid=ad.directory_account_id AND v.did=d.id AND v.link_status='linked'
    GROUP BY d.id HAVING count(*)=1 AND count(v.uid)=1
  )
  SELECT json_build_object(
    'source',(SELECT id FROM source WHERE (SELECT count(*) FROM source)=1),
    'departments',ARRAY(SELECT json_build_object('id',id,'name',name) FROM departments ORDER BY id),
    'people',ARRAY(SELECT json_build_object('id',m.id,'name',m.name,'department',v.did,'manager',g.uid)
      FROM members m LEFT JOIN verified v ON v.uid=m.id
      LEFT JOIN managers g ON g.did=v.did AND g.uid<>m.id ORDER BY m.id),
    'roles',ARRAY(SELECT json_build_object('id',r.id,'name',r.name,'user',m.id,
        'stamp',json_build_array(extract(epoch FROM r.created_at),extract(epoch FROM ur.created_at),
          extract(epoch FROM uo.created_at),extract(epoch FROM uo.updated_at))::text)
      FROM members m JOIN user_roles ur ON ur.user_id=m.id JOIN roles r ON r.id=ur.role_id
      JOIN user_orgs uo ON uo.user_id=m.id AND uo.org_id=$1 AND uo.is_active
      ORDER BY r.id,m.id)
  )`
}
