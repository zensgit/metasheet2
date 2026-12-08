'use strict'
const { randomUUID, createHash } = require('node:crypto')
const {
  buildCompTimeShorteningPreview,
} = require('./comp-time-shortening-preview.cjs')
const {
  applyShorteningReduction,
} = require('./comp-time-shortening-ledger.cjs')
const { writeEnabled } = require('./comp-time-shortening-flags.cjs')
const WORKFLOW = 'attendance.comp-time-shortening'
const NODE = 'shortening:0'
const fail = (status, code) => {
  const error = new Error(code)
  error.status = status
  error.code = code
  throw error
}
const obj = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        )
      : value
const hash = (value) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
const uuid = (value) =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
function enabled() {
  if (!writeEnabled()) fail(404, 'NOT_FOUND')
}
function content(row) {
  const { compTimeShorteningEffectiveRevisionId: _marker, ...metadata } = obj(
    row.metadata,
  )
  return {
    workDate: row.work_date,
    minutes: metadata.minutes,
    requestedInAt: row.requested_in_at
      ? new Date(row.requested_in_at).toISOString()
      : null,
    requestedOutAt: row.requested_out_at
      ? new Date(row.requested_out_at).toISOString()
      : null,
    metadata,
  }
}
async function active(tx, input) {
  const rows = await tx.query(
    `SELECT u.id FROM users u JOIN user_orgs uo ON uo.user_id=u.id
    WHERE u.id=$1 AND uo.org_id=$2 AND u.is_active=true AND uo.is_active=true FOR SHARE OF u,uo`,
    [input.userId, input.orgId],
  )
  if (rows.length !== 1) fail(403, 'FORBIDDEN')
}
async function request(tx, input, locked = false) {
  const rows = await tx.query(
    `SELECT ar.*,to_char(ar.work_date,'YYYY-MM-DD') AS work_date
    FROM attendance_requests ar JOIN users subject ON subject.id=ar.user_id AND subject.is_active=true
    JOIN user_orgs membership ON membership.user_id=ar.user_id AND membership.org_id=ar.org_id AND membership.is_active=true
    WHERE ar.id=$1::uuid AND ar.org_id=$2 ${locked ? 'FOR UPDATE OF ar FOR SHARE OF subject,membership' : ''}`,
    [input.requestId, input.orgId],
  )
  if (rows.length !== 1) fail(404, 'NOT_FOUND')
  return rows[0]
}
async function cycles(tx, row) {
  const rows = await tx.query(
    `SELECT id,status FROM attendance_payroll_cycles WHERE org_id=$1
    AND $2::date BETWEEN start_date AND end_date ORDER BY id FOR SHARE`,
    [row.org_id, row.work_date],
  )
  if (
    rows.some((row) => ['closed', 'archived', 'settled'].includes(row.status))
  )
    fail(409, 'COMP_TIME_SHORTENING_PERIOD_CLOSED')
  if (rows.length) {
    const settled = await tx.query(
      `SELECT 1 FROM attendance_payroll_cycle_settlements
      WHERE org_id=$1 AND cycle_id=ANY($2::uuid[]) LIMIT 1 FOR SHARE`,
      [row.org_id, rows.map((row) => row.id)],
    )
    if (settled.length) fail(409, 'COMP_TIME_SHORTENING_PERIOD_CLOSED')
  }
}
async function authorizedRequest(tx, input, action) {
  await active(tx, input)
  const prior = await request(tx, input)
  if (action === 'launch' && prior.user_id !== input.userId)
    fail(404, 'NOT_FOUND')
  if (action === 'decision') {
    const entitlement = await tx.query(
      `SELECT r.engine_instance_id,
      (EXISTS(SELECT 1 FROM approval_assignments a WHERE a.instance_id=r.engine_instance_id
        AND a.assignment_type='user' AND a.assignee_id=$4 AND a.node_key=$5)
       OR EXISTS(SELECT 1 FROM approval_records rec WHERE rec.instance_id=r.engine_instance_id AND rec.actor_id=$4)) AS entitled
      FROM approval_rounds r JOIN attendance_document_revisions rev ON rev.round_id=r.id
      WHERE rev.org_id=$1 AND rev.request_id=$2::uuid AND r.id=$3 AND r.kind='comp_time_shorten'`,
      [input.orgId, input.requestId, input.roundId, input.userId, NODE],
    )
    if (entitlement.length !== 1) fail(404, 'NOT_FOUND')
    if (entitlement[0].entitled !== true) fail(403, 'FORBIDDEN')
  }
  return prior
}
async function lockedRequest(tx, input, action) {
  const prior = await authorizedRequest(tx, input, action)
  await cycles(tx, prior)
  const approval = await tx.query(
    `SELECT id,status,org_id FROM approval_instances WHERE id=$1 FOR UPDATE`,
    [prior.approval_instance_id],
  )
  if (
    approval.length !== 1 ||
    approval[0].org_id !== input.orgId ||
    approval[0].status !== 'approved'
  )
    fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
  const row = await request(tx, input, true)
  if (
    row.approval_instance_id !== prior.approval_instance_id ||
    row.work_date !== prior.work_date
  )
    fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
  return row
}
async function transaction(db, input, work) {
  enabled()
  if (!uuid(input.requestId) || !uuid(input.operationId))
    fail(400, 'COMP_TIME_SHORTENING_INPUT_INVALID')
  try {
    if (typeof db.transactionWithRolloutLock !== 'function')
      fail(503, 'COMP_TIME_SHORTENING_LOCK_UNAVAILABLE')
    return await db.transactionWithRolloutLock(input.orgId, 'shared', work)
  } catch (error) {
    if (error?.status) throw error
    if (['23505', '40001', '40P01'].includes(error?.code))
      fail(409, 'COMP_TIME_SHORTENING_CONFLICT')
    fail(503, 'COMP_TIME_SHORTENING_UNAVAILABLE')
  }
}
async function replay(tx, input, action, payload) {
  const rows = await tx.query(
    `SELECT actor_id,request_id,action,fingerprint,response_snapshot
    FROM attendance_comp_time_shortening_commands WHERE org_id=$1 AND operation_id=$2::uuid`,
    [input.orgId, input.operationId],
  )
  if (!rows.length) return null
  const row = rows[0]
  if (
    row.actor_id !== input.userId ||
    row.request_id !== input.requestId ||
    row.action !== action ||
    row.fingerprint !== hash(payload)
  )
    fail(409, 'COMP_TIME_SHORTENING_OPERATION_CONFLICT')
  return row.response_snapshot
}
async function receipt(tx, input, action, payload, response) {
  await tx.query(
    `INSERT INTO attendance_comp_time_shortening_commands
    (org_id,operation_id,request_id,actor_id,action,fingerprint,response_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [
      input.orgId,
      input.operationId,
      input.requestId,
      input.userId,
      action,
      hash(payload),
      JSON.stringify(response),
    ],
  )
}
async function latest(tx, input) {
  const rows = await tx.query(
    `SELECT rev.*,r.outcome,r.document_id AS approval_document_id,r.engine_instance_id,r.reason,
    COALESCE((SELECT sum(returned_minutes) FROM attendance_comp_time_shortening_receipts WHERE revision_id=rev.id),0)::int AS returned_minutes,
    COALESCE((SELECT sum(expired_minutes) FROM attendance_comp_time_shortening_receipts WHERE revision_id=rev.id),0)::int AS expired_minutes,
    source.content_snapshot AS original_content FROM attendance_document_revisions rev
    JOIN approval_rounds r ON r.id=rev.round_id AND r.kind='comp_time_shorten'
    JOIN attendance_document_revisions source ON source.id=rev.source_revision_id AND source.org_id=rev.org_id AND source.document_id=rev.document_id
    WHERE rev.org_id=$1 AND rev.request_id=$2::uuid ORDER BY rev.created_at DESC,rev.id DESC LIMIT 1`,
    [input.orgId, input.requestId],
  )
  return rows[0] ?? null
}
async function seated(tx, round, userId) {
  if (!round || round.outcome !== 'pending') return false
  const rows = await tx.query(
    `SELECT 1 FROM approval_assignments WHERE instance_id=$1 AND node_key=$2
    AND assignment_type='user' AND assignee_id=$3 AND is_active=true`,
    [round.engine_instance_id, NODE, userId],
  )
  return rows.length === 1
}
async function view(tx, input, row, round) {
  const canDecide = await seated(tx, round, input.userId)
  if (row.user_id !== input.userId && !canDecide) {
    const acted =
      round &&
      (await tx.query(
        `SELECT 1 FROM approval_records WHERE instance_id=$1 AND actor_id=$2 LIMIT 1`,
        [round.engine_instance_id, input.userId],
      ))
    if (!acted?.length) fail(404, 'NOT_FOUND')
  }
  let canSubmit =
    row.user_id === input.userId &&
    row.status === 'approved' &&
    row.request_type === 'leave' &&
    row.metadata?.leaveType?.code === 'comp_time' &&
    round?.outcome !== 'pending'
  if (canSubmit) {
    try {
      buildCompTimeShorteningPreview({
        request: row,
        actor: { userId: input.userId, orgId: input.orgId },
        minutes: 1,
      })
      await cycles(tx, row)
      await approvers(tx, row)
    } catch (error) {
      if ([409, 422].includes(error?.status)) canSubmit = false
      else throw error
    }
  }
  return {
    round: round
      ? {
          id: round.round_id,
          fingerprint: round.fingerprint,
          status: round.outcome,
          originalMinutes: round.original_content.minutes,
          proposedMinutes: round.content_snapshot.minutes,
          comment: round.reason ?? null,
          canDecide,
          ...(round.outcome === 'applied'
            ? {
                balanceAdjustment: {
                  returnedMinutes: Number(round.returned_minutes),
                  expiredMinutes: Number(round.expired_minutes),
                },
              }
            : {}),
        }
      : null,
    canSubmit,
  }
}
async function readShortening(db, input) {
  enabled()
  await active(db, input)
  const row = await request(db, input)
  return view(db, input, row, await latest(db, input))
}
async function approvers(tx, row) {
  const flowId = row.metadata?.approvalFlow?.id
  if (!uuid(flowId)) fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
  const flows = await tx.query(
    `SELECT id,steps FROM attendance_approval_flows WHERE id=$1 AND org_id=$2
    AND request_type='leave' AND is_active=true FOR SHARE`,
    [flowId, row.org_id],
  )
  const steps = flows[0]?.steps
  if (flows.length !== 1 || !Array.isArray(steps) || !steps.length)
    fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
  const ids = []
  for (const step of steps) {
    if (
      !step ||
      (step.kind !== undefined && step.kind !== 'static') ||
      (step.approverRoleIds?.length ?? 0) > 0 ||
      !Array.isArray(step.approverUserIds) ||
      !step.approverUserIds.length ||
      step.approverUserIds.some(
        (id) => typeof id !== 'string' || !id || id !== id.trim(),
      )
    )
      fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
    ids.push(...step.approverUserIds)
  }
  const prior = await tx.query(
    `SELECT DISTINCT actor_id FROM approval_records WHERE instance_id=$1 AND action='approve'`,
    [row.approval_instance_id],
  )
  if (!prior.length) fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
  const all = [
    ...new Set([...ids, ...prior.map((record) => record.actor_id)]),
  ].sort()
  if (all.includes(row.user_id))
    fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
  const members = await tx.query(
    `SELECT u.id FROM users u JOIN user_orgs uo ON uo.user_id=u.id
    WHERE u.id=ANY($1::text[]) AND u.is_active=true AND uo.org_id=$2 AND uo.is_active=true FOR SHARE OF u,uo`,
    [all, row.org_id],
  )
  if (members.length !== all.length)
    fail(409, 'COMP_TIME_SHORTENING_APPROVERS_UNRESOLVED')
  return { ids: all, flowId, flowFingerprint: hash(steps) }
}
async function notification(tx, input, revisionId, event, recipients) {
  for (const recipient of [...new Set(recipients)])
    await tx.query(
      `INSERT INTO attendance_notification_deliveries
    (org_id,source_type,source_id,source_key,recipient_user_id,recipient_role,channel,status,last_error,payload)
    VALUES($1,'comp_time_shortening',$2,$3,$4,'participant','work_notification','skipped',
      'COMP_TIME_SHORTENING_EXTERNAL_DELIVERY_DISABLED',$5::jsonb) ON CONFLICT(org_id,source_key) DO NOTHING`,
      [
        input.orgId,
        revisionId,
        `shortening:${revisionId}:${event}:${recipient}`,
        recipient,
        JSON.stringify({ event, requestId: input.requestId, revisionId }),
      ],
    )
}
async function launchShortening(db, input) {
  const payload = {
    requestId: input.requestId,
    minutes: input.minutes,
    expectedMinutes: input.expectedMinutes,
  }
  return transaction(db, input, async (tx) => {
    await authorizedRequest(tx, input, 'launch')
    const priorReceipt = await replay(tx, input, 'launch', payload)
    if (priorReceipt) return priorReceipt
    const row = await lockedRequest(tx, input, 'launch')
    if (row.user_id !== input.userId) fail(404, 'NOT_FOUND')
    const replayed = await replay(tx, input, 'launch', payload)
    if (replayed) return replayed
    if (row.metadata?.minutes !== input.expectedMinutes)
      fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
    const preview = buildCompTimeShorteningPreview({
      request: row,
      actor: { userId: input.userId, orgId: input.orgId },
      minutes: input.minutes,
    })
    if (typeof tx.checkShorteningDay !== 'function')
      fail(503, 'COMP_TIME_SHORTENING_PROJECTION_UNAVAILABLE')
    await tx.checkShorteningDay(row)
    const pending = await tx.query(
      `SELECT 1 FROM approval_rounds WHERE document_id=$1 AND outcome='pending'`,
      [row.approval_instance_id],
    )
    if (pending.length) fail(409, 'COMP_TIME_SHORTENING_ALREADY_PENDING')
    const responsibility = await approvers(tx, row)
    let effective = (
      await tx.query(
        `SELECT id,content_snapshot FROM attendance_document_revisions
      WHERE org_id=$1 AND document_id=$2 AND is_effective=true FOR UPDATE`,
        [input.orgId, input.requestId],
      )
    )[0]
    const original = content(row)
    if (!effective) {
      const baselineId = randomUUID()
      await tx.query(
        `INSERT INTO attendance_document_revisions
        (id,org_id,document_id,revision_id,operation_id,status,fingerprint,revision_kind,request_id,content_snapshot,source_fingerprint,is_effective)
        VALUES($1::uuid,$2,$3::text,'baseline',$4,'applied',$5,'baseline',$3::uuid,$6::jsonb,$5,true)`,
        [
          baselineId,
          input.orgId,
          input.requestId,
          randomUUID(),
          hash(original),
          JSON.stringify(original),
        ],
      )
      effective = { id: baselineId, content_snapshot: original }
    }
    if (hash(effective.content_snapshot) !== hash(original))
      fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
    const revisionId = randomUUID(),
      roundId = randomUUID(),
      engineId = randomUUID()
    const proposed = {
      ...original,
      minutes: input.minutes,
      requestedOutAt: preview.proposed.requestedOutAt,
      metadata: { ...original.metadata, minutes: input.minutes },
    }
    const fingerprint = hash({
      sourceRevisionId: effective.id,
      source: hash(original),
      proposed,
    })
    await tx.query(
      `INSERT INTO approval_instances
      (id,status,version,org_id,workflow_key,business_key,title,requester_snapshot,form_snapshot,current_node_key,current_step,total_steps,policy_snapshot)
      VALUES($1,'pending',0,$2,$3,$4,'Comp-time shortening',$5::jsonb,$6::jsonb,$7,0,1,$8::jsonb)`,
      [
        engineId,
        input.orgId,
        WORKFLOW,
        'attendance-request:' + input.requestId,
        JSON.stringify({ id: row.user_id }),
        JSON.stringify({ attendanceRequestId: input.requestId, revisionId }),
        NODE,
        JSON.stringify(responsibility),
      ],
    )
    await tx.query(
      `INSERT INTO approval_rounds(id,document_id,kind,engine_instance_id,requested_by,outcome,policy_snapshot_at_create)
      VALUES($1,$2,'comp_time_shorten',$3,$4,'pending',$5::jsonb)`,
      [
        roundId,
        row.approval_instance_id,
        engineId,
        input.userId,
        JSON.stringify({
          ...responsibility,
          requestId: input.requestId,
          revisionId,
          fingerprint,
        }),
      ],
    )
    await tx.query(
      `INSERT INTO attendance_document_revisions
      (id,org_id,document_id,revision_id,operation_id,status,fingerprint,revision_kind,request_id,source_revision_id,round_id,content_snapshot,source_fingerprint,is_effective)
      VALUES($1::uuid,$2,$3::text,$1::text,$4,'pending',$5,'comp_time_shortening',$3::uuid,$6,$7,$8::jsonb,$9,false)`,
      [
        revisionId,
        input.orgId,
        input.requestId,
        input.operationId,
        fingerprint,
        effective.id,
        roundId,
        JSON.stringify(proposed),
        hash(original),
      ],
    )
    for (const user of responsibility.ids)
      await tx.query(
        `INSERT INTO approval_assignments
      (instance_id,assignment_type,assignee_id,source_step,node_key,is_active,metadata)
      VALUES($1,'user',$2,0,$3,true,$4::jsonb)`,
        [
          engineId,
          user,
          NODE,
          JSON.stringify({ source: 'comp_time_shortening', revisionId }),
        ],
      )
    await notification(tx, input, revisionId, 'submitted', responsibility.ids)
    const response = await view(tx, input, row, await latest(tx, input))
    await receipt(tx, input, 'launch', payload, response)
    return response
  })
}
async function decideShortening(db, input) {
  if (
    !['approve', 'reject'].includes(input.decision) ||
    typeof input.roundId !== 'string' ||
    typeof input.fingerprint !== 'string' ||
    (input.decision === 'reject' &&
      (typeof input.comment !== 'string' || !input.comment.trim())) ||
    (input.comment !== undefined &&
      (typeof input.comment !== 'string' || input.comment.length > 500))
  )
    fail(400, 'COMP_TIME_SHORTENING_INPUT_INVALID')
  const payload = {
    requestId: input.requestId,
    roundId: input.roundId,
    fingerprint: input.fingerprint,
    decision: input.decision,
    comment: input.comment?.trim() ?? null,
  }
  return transaction(db, input, async (tx) => {
    await authorizedRequest(tx, input, 'decision')
    const priorReceipt = await replay(tx, input, input.decision, payload)
    if (priorReceipt) return priorReceipt
    const row = await lockedRequest(tx, input, 'decision')
    const replayed = await replay(tx, input, input.decision, payload)
    if (replayed) return replayed
    const round = await latest(tx, input)
    if (
      !round ||
      round.round_id !== input.roundId ||
      round.fingerprint !== input.fingerprint ||
      round.outcome !== 'pending'
    )
      fail(409, 'COMP_TIME_SHORTENING_ROUND_CHANGED')
    if (!(await seated(tx, round, input.userId))) fail(403, 'FORBIDDEN')
    const engines = await tx.query(
      `SELECT policy_snapshot FROM approval_instances WHERE id=$1 AND org_id=$2 AND workflow_key=$3 AND status='pending' FOR UPDATE`,
      [round.engine_instance_id, input.orgId, WORKFLOW],
    )
    if (
      engines.length !== 1 ||
      hash(await approvers(tx, row)) !== hash(engines[0].policy_snapshot)
    )
      fail(409, 'COMP_TIME_SHORTENING_APPROVERS_CHANGED')
    if (hash(content(row)) !== round.source_fingerprint)
      fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
    const effective = await tx.query(
      `SELECT id FROM attendance_document_revisions WHERE org_id=$1 AND document_id=$2 AND is_effective=true FOR UPDATE`,
      [input.orgId, input.requestId],
    )
    if (effective.length !== 1 || effective[0].id !== round.source_revision_id)
      fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
    await tx.query(
      `UPDATE approval_assignments SET is_active=false,updated_at=now()
      WHERE instance_id=$1 AND assignment_type='user' AND assignee_id=$2 AND node_key=$3 AND is_active=true`,
      [round.engine_instance_id, input.userId, NODE],
    )
    const remaining = await tx.query(
      `SELECT id FROM approval_assignments WHERE instance_id=$1 AND is_active=true`,
      [round.engine_instance_id],
    )
    const final = input.decision === 'reject' || remaining.length === 0
    const outcome = final
      ? input.decision === 'approve'
        ? 'applied'
        : 'rejected'
      : 'pending'
    if (final && input.decision === 'approve') {
      if (
        typeof tx.applyShorteningProjection !== 'function' ||
        typeof tx.checkShorteningDay !== 'function'
      )
        fail(503, 'COMP_TIME_SHORTENING_PROJECTION_UNAVAILABLE')
      await tx.checkShorteningDay(row)
      buildCompTimeShorteningPreview({
        request: row,
        actor: { userId: row.user_id, orgId: input.orgId },
        minutes: round.content_snapshot.minutes,
      })
      const baseline = await tx.query(
        `SELECT content_snapshot FROM attendance_document_revisions
        WHERE org_id=$1 AND document_id=$2 AND revision_kind='baseline'`,
        [input.orgId, input.requestId],
      )
      if (baseline.length !== 1)
        fail(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
      await applyShorteningReduction(tx, {
        orgId: input.orgId,
        userId: row.user_id,
        requestId: input.requestId,
        revisionId: round.id,
        baselineMinutes: baseline[0].content_snapshot.minutes,
        originalMinutes: row.metadata.minutes,
        proposedMinutes: round.content_snapshot.minutes,
      })
      const next = round.content_snapshot
      const metadata = {
        ...next.metadata,
        compTimeShorteningEffectiveRevisionId: round.id,
      }
      await tx.query(
        `UPDATE attendance_requests SET metadata=$3::jsonb,requested_out_at=$4,updated_at=now()
        WHERE id=$1::uuid AND org_id=$2 AND status='approved'`,
        [
          input.requestId,
          input.orgId,
          JSON.stringify(metadata),
          next.requestedOutAt,
        ],
      )
      await tx.query(
        `UPDATE attendance_document_revisions SET is_effective=false WHERE id=$1 AND org_id=$2`,
        [round.source_revision_id, input.orgId],
      )
      await tx.query(
        `UPDATE attendance_document_revisions SET status='applied',is_effective=true WHERE id=$1 AND org_id=$2`,
        [round.id, input.orgId],
      )
      await tx.applyShorteningProjection({
        ...row,
        metadata,
        requested_out_at: next.requestedOutAt,
      })
    }
    if (final) {
      await tx.query(
        `UPDATE approval_rounds SET outcome=$2,reason=$3,ended_at=now(),policy_snapshot_at_decision=$4::jsonb WHERE id=$1 AND kind='comp_time_shorten' AND outcome='pending'`,
        [
          round.round_id,
          outcome,
          payload.comment,
          JSON.stringify({
            operationId: input.operationId,
            fingerprint: round.fingerprint,
          }),
        ],
      )
      if (input.decision === 'reject')
        await tx.query(
          `UPDATE attendance_document_revisions SET status='rejected' WHERE id=$1`,
          [round.id],
        )
      await tx.query(
        `UPDATE approval_assignments SET is_active=false,updated_at=now() WHERE instance_id=$1`,
        [round.engine_instance_id],
      )
      await notification(tx, input, round.id, outcome, [row.user_id])
    }
    await tx.query(
      `UPDATE approval_instances SET status=$2,version=version+1,updated_at=now() WHERE id=$1`,
      [
        round.engine_instance_id,
        final
          ? input.decision === 'approve'
            ? 'approved'
            : 'rejected'
          : 'pending',
      ],
    )
    await tx.query(
      `INSERT INTO approval_records(instance_id,action,actor_id,comment,from_status,to_status,metadata)
      VALUES($1,$2,$3,$4,'pending',$5,$6::jsonb)`,
      [
        round.engine_instance_id,
        input.decision,
        input.userId,
        payload.comment,
        final
          ? input.decision === 'approve'
            ? 'approved'
            : 'rejected'
          : 'pending',
        JSON.stringify({
          operationId: input.operationId,
          revisionId: round.id,
        }),
      ],
    )
    const response = await view(
      tx,
      input,
      await request(tx, input),
      await latest(tx, input),
    )
    await receipt(tx, input, input.decision, payload, response)
    return response
  })
}
module.exports = {
  readShortening,
  launchShortening,
  decideShortening,
  WORKFLOW,
}
