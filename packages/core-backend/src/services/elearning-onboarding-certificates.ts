import { declareUserAccess } from '../auth/user-access-lock'
import type { ElearningBatchAssignmentDb, ElearningBatchAssignmentQueryable as Tx } from './elearning-batch-assignment'
import { parseElearningCertificateTemplateParameters } from './elearning-certificate-policy'
import { issueElearningCertificate, listActiveElearningCertificateTemplates } from './elearning-certificate-surface'
import { isElearningCreditSurfaceEnabled } from './elearning-credit-ledger'
import { verifyOnboardingOwner } from './elearning-onboarding-followup'
import { HR_DEPARTMENT } from './elearning-onboarding-access'

const PARAMETERS = new Map([
  ['name', 'name'], ['姓名', 'name'], ['plan', 'plan'], ['计划', 'plan'],
  ['completedAt', 'completed'], ['完成日期', 'completed'],
])

export async function listOnboardingCertificates(tx: Tx, orgId: string, env: NodeJS.ProcessEnv) {
  if (!isElearningCreditSurfaceEnabled(env)) return []
  return (await listActiveElearningCertificateTemplates(tx, orgId))
    .filter(t => t.placeholders.every(name => PARAMETERS.has(name)))
    .map(t => ({ key: t.certificateId, name: t.name }))
}

// Only the publication receipt identifies the two items to test. Count an
// earlier pass even if a later optional attempt was unsuccessful. A score
// awaiting publication contributes neither a pass nor a failed participant.
function attainment(lock: boolean) {
  return `WITH plan AS (
    SELECT r.* FROM elearning_onboarding_rules seed
    JOIN elearning_onboarding_rules r ON r.org_id = seed.org_id AND r.plan_key = seed.plan_key
    WHERE seed.org_id = $1 AND seed.course_version_id = $2
  ), memberships AS (
    SELECT r.org_id, r.plan_key, r.course_version_id, r.enabled, m.user_id,
           b.assignment_id IS NOT NULL AS automatic, p.course_id, p.video_item_id, p.exam_item_id, p.exam_id,
           ${HR_DEPARTMENT} AS department, coalesce(nullif(btrim(u.name), ''), m.user_id) AS name
      FROM plan r
      JOIN elearning_assignment_members m ON m.org_id = r.org_id AND m.course_version_id = r.course_version_id
      LEFT JOIN elearning_onboarding_batches b ON b.org_id = m.org_id
        AND b.course_version_id = m.course_version_id AND b.assignment_id = m.assignment_id
      JOIN elearning_course_publish_requests p ON p.org_id = r.org_id AND p.course_version_id = r.course_version_id
      JOIN user_orgs member ON member.org_id = r.org_id AND member.user_id = m.user_id AND member.is_active
      JOIN users u ON u.id = m.user_id AND u.is_active AND u.role <> 'disabled'
        AND u.deleted_at IS NULL AND u.purged_at IS NULL AND u.activation_status = 'activated'
     WHERE m.revoked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM user_orgs other WHERE other.user_id = m.user_id
         AND other.is_active AND other.org_id <> m.org_id)
       ${lock ? 'AND m.user_id = ANY($3::text[]) ORDER BY m.user_id, m.id FOR SHARE OF m, member, u' : ''}
  ), roster AS (
    -- Derive participation from the same rows locked for issuance. A manual
    -- assignment counts toward a plan only while an automatic one survives.
    SELECT DISTINCT ON (user_id, course_version_id) * FROM memberships
     WHERE user_id IN (SELECT user_id FROM memberships WHERE automatic)
  ), progress AS (
    SELECT r.*, video.watched, grades.attempted, grades.passed_at
    FROM roster r
    LEFT JOIN LATERAL (
      SELECT min(completed_at) AS watched FROM elearning_completion_evidence e
       WHERE e.org_id = r.org_id AND e.course_version_id = r.course_version_id
         AND e.user_id = r.user_id AND e.course_version_item_id = r.video_item_id AND e.item_type = 'video'
    ) video ON true
    LEFT JOIN LATERAL (
      SELECT count(*) > 0 AS attempted, min(a.graded_at) FILTER (WHERE a.passed) AS passed_at
        FROM elearning_exam_attempts a
        JOIN elearning_exams e ON e.org_id = a.org_id AND e.id = a.exam_id
       WHERE a.org_id = r.org_id AND a.course_version_id = r.course_version_id AND a.user_id = r.user_id
         AND a.exam_id = r.exam_id AND a.course_version_item_id = r.exam_item_id
         AND a.status = 'graded' AND a.graded_at IS NOT NULL AND e.status IN ('published','retired')
    ) grades ON true
  )`
}

export async function onboardingSummary(tx: Tx, orgId: string, courseVersionId: string) {
  const result = await tx.query(`${attainment(false)}
    SELECT department, count(*)::int AS assigned,
           count(*) FILTER (WHERE watched IS NOT NULL AND passed_at IS NOT NULL)::int AS completed,
           -- Withdrawal hides grades while preserving earned completion.
           count(*) FILTER (WHERE attempted AND c.status <> 'withdrawn')::int AS attempted,
           count(passed_at) FILTER (WHERE c.status <> 'withdrawn')::int AS passed
      FROM progress p JOIN elearning_courses c ON c.org_id = p.org_id AND c.id = p.course_id
     GROUP BY GROUPING SETS ((), (department))
     ORDER BY grouping(department) DESC, department`, [orgId, courseVersionId])
  return { total: result.rows[0], departments: result.rows.slice(1) }
}

function graduates(lock: boolean) {
  return `${attainment(lock)}, completed AS (
    SELECT org_id, user_id, name, plan_key,
      to_char(max(greatest(watched, passed_at)) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS completed,
      'onboarding:cert:v1:' || plan_key::text || ':' || encode(sha256(convert_to(user_id, 'UTF8')), 'hex') AS receipt
    FROM progress
    GROUP BY org_id, user_id, name, plan_key
    HAVING count(DISTINCT course_version_id) = (SELECT count(*) FROM plan)
      AND bool_and(enabled AND watched IS NOT NULL AND passed_at IS NOT NULL)
  )
  SELECT c.* FROM completed c WHERE NOT EXISTS (
    SELECT 1 FROM elearning_certificate_issues issued WHERE issued.org_id = c.org_id AND issued.source_key = c.receipt
  ) ORDER BY user_id LIMIT 50`
}

const PLAN = `SELECT r.owner_id, r.course_version_id, r.certificate_key, r.enabled, c.status AS course_status,
       coalesce(r.plan_title, v.title) AS title, rev.template_text
  FROM elearning_onboarding_rules seed
  JOIN elearning_onboarding_rules r ON r.org_id = seed.org_id AND r.plan_key = seed.plan_key
  JOIN elearning_course_versions v ON v.org_id = r.org_id AND v.id = r.course_version_id
  JOIN elearning_courses c ON c.org_id = v.org_id AND v.course_id = c.id
  JOIN elearning_certificate_heads h ON h.org_id = r.org_id AND h.certificate_key = r.certificate_key
  JOIN elearning_certificate_revisions rev ON rev.org_id = h.org_id AND rev.id = h.active_revision_id
  JOIN orgs tenant ON tenant.org_id = seed.org_id AND tenant.status = 'active'
  JOIN platform_app_instances app ON app.tenant_id = seed.org_id AND app.workspace_id = seed.org_id
    AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
    AND app.instance_key = 'primary' AND app.status = 'active'
  WHERE seed.org_id = $1 AND seed.course_version_id = $2
  ORDER BY r.course_version_id`

// Only the first rule in a plan issues. The existing certificate ledger's
// unique request key is the receipt, independent of inbox settings/retention.
export async function issueOnboardingCertificates(
  db: ElearningBatchAssignmentDb, key: { orgId: string; courseVersionId: string }, env: NodeJS.ProcessEnv,
) {
  if (!isElearningCreditSurfaceEnabled(env)) return
  const { orgId, courseVersionId } = key
  const params = [orgId, courseVersionId]
  await db.transaction(async tx => {
    const initial = (await tx.query(PLAN, params)).rows
    const seed = initial[0]
    if (!seed || seed.course_version_id !== courseVersionId) return
    const planned = (await tx.query(graduates(false), params)).rows.map(row => String(row.user_id))
    if (!planned.length) return
    const actorId = String(seed.owner_id)
    const owners = new Set(initial.map(row => String(row.owner_id)))
    await declareUserAccess(tx, { shared: [...owners, ...planned] })
    for (const owner of owners) {
      if (!await verifyOnboardingOwner(tx, orgId, owner)) return
    }
    const rules = (await tx.query(PLAN + ' FOR SHARE OF r, h, v, c, app, tenant', params)).rows
    const first = rules[0]
    if (!first || first.owner_id !== actorId || first.course_version_id !== courseVersionId
        || rules.some(r => !r.enabled || !owners.has(String(r.owner_id))
          || r.course_status === 'withdrawn' || r.certificate_key !== first.certificate_key)) return
    const fields = parseElearningCertificateTemplateParameters(first.template_text)
    if (fields.some(field => !PARAMETERS.has(field))) throw new Error('incompatible_certificate_template')
    const confirmed = await tx.query(graduates(true), [...params, planned])
    for (const row of confirmed.rows) {
      const values = new Map([['name', row.name], ['plan', first.title], ['completed', row.completed]])
      const parameters = Object.fromEntries(fields.map(field => [field, values.get(PARAMETERS.get(field)!)]))
      await issueElearningCertificate({ query: tx.query.bind(tx), transaction: fn => fn(tx) }, {
        orgId, actorId, userId: row.user_id, requestId: row.receipt, certificateId: first.certificate_key, parameters,
      })
    }
  })
}
