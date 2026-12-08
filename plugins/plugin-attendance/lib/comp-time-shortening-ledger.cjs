'use strict'
const { randomUUID } = require('node:crypto')
const fail = () => {
  const error = new Error('COMP_TIME_SHORTENING_LEDGER_CONFLICT')
  error.status = 409
  error.code = error.message
  throw error
}

// Original approval consumes FIFO. Reductions release its tail first, retaining
// the original earliest-expiring lots for the still-effective leave minutes.
function planReduction(lots, minutes) {
  if (!Number.isSafeInteger(minutes) || minutes < 0) fail()
  let remaining = minutes
  const plan = []
  const returnedByBalance = new Map()
  for (const lot of [...lots].reverse()) {
    const outstanding = -Number(lot.delta_minutes) - Number(lot.processed ?? 0)
    if (!Number.isSafeInteger(outstanding) || outstanding < 0) fail()
    const take = Math.min(outstanding, remaining)
    if (!take) continue
    const expired =
      lot.expired === true ||
      lot.status === 'expired' ||
      lot.status === 'revoked'
    const credited = returnedByBalance.get(lot.balance_id) ?? 0
    if (
      !expired &&
      Number(lot.amount_minutes) - Number(lot.remaining_minutes) <
        take + credited
    )
      fail()
    if (!expired) returnedByBalance.set(lot.balance_id, credited + take)
    plan.push({
      lot,
      returned: expired ? 0 : take,
      expired: expired ? take : 0,
    })
    remaining -= take
  }
  if (remaining !== 0) fail()
  return plan
}

async function loadLots(tx, { orgId, userId, requestId }) {
  return tx.query(
    `SELECT e.id AS deduction_event_id,e.balance_id,e.delta_minutes,e.source_type,
      b.remaining_minutes,b.amount_minutes,b.status,
      (b.expires_at IS NOT NULL AND b.expires_at<=now()) AS expired,
      COALESCE((SELECT sum(r.returned_minutes+r.expired_minutes)
        FROM attendance_comp_time_shortening_receipts r
        WHERE r.org_id=e.org_id AND r.request_id=$3::uuid AND r.deduction_event_id=e.id),0)::int AS processed
    FROM attendance_leave_balance_events e JOIN attendance_leave_balances b
      ON b.id=e.balance_id AND b.org_id=e.org_id AND b.user_id=e.user_id
    WHERE e.org_id=$1 AND e.user_id=$2 AND e.source_id=$3::text AND e.event_type='deduct'
      AND b.leave_type_code='comp_time'
    ORDER BY b.expires_at ASC NULLS LAST,b.granted_at ASC,b.id ASC,e.occurred_at ASC,e.id ASC FOR UPDATE OF b`,
    [orgId, userId, requestId],
  )
}

async function credit(tx, input, entry, sourceId) {
  if (!entry.returned) return
  await tx.query(
    `UPDATE attendance_leave_balances SET remaining_minutes=remaining_minutes+$1,status='active',updated_at=now()
    WHERE id=$2 AND org_id=$3 AND user_id=$4`,
    [entry.returned, entry.lot.balance_id, input.orgId, input.userId],
  )
  await tx.query(
    `INSERT INTO attendance_leave_balance_events
    (org_id,user_id,balance_id,event_type,delta_minutes,source_type,source_id)
    VALUES($1,$2,$3,'reverse',$4,$5,$6)`,
    [
      input.orgId,
      input.userId,
      entry.lot.balance_id,
      entry.returned,
      entry.lot.source_type,
      sourceId,
    ],
  )
}

async function applyShorteningReduction(tx, input) {
  const lots = await loadLots(tx, input)
  const original = lots.reduce((sum, row) => sum - Number(row.delta_minutes), 0)
  const outstanding = lots.reduce(
    (sum, row) => sum - Number(row.delta_minutes) - Number(row.processed),
    0,
  )
  if (
    original !== input.baselineMinutes ||
    outstanding !== input.originalMinutes
  )
    fail()
  const plan = planReduction(
    lots,
    input.originalMinutes - input.proposedMinutes,
  )
  for (const entry of plan) {
    await tx.query(
      `INSERT INTO attendance_comp_time_shortening_receipts
      (id,org_id,request_id,revision_id,deduction_event_id,balance_id,returned_minutes,expired_minutes)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        randomUUID(),
        input.orgId,
        input.requestId,
        input.revisionId,
        entry.lot.deduction_event_id,
        entry.lot.balance_id,
        entry.returned,
        entry.expired,
      ],
    )
    await credit(tx, input, entry, 'shortening:' + input.revisionId)
  }
  return {
    returnedMinutes: plan.reduce((sum, row) => sum + row.returned, 0),
    expiredMinutes: plan.reduce((sum, row) => sum + row.expired, 0),
  }
}

async function reverseCompTimeShorteningRemainder(tx, input) {
  const already = await tx.query(
    `SELECT 1 FROM attendance_leave_balance_events
    WHERE org_id=$1 AND user_id=$2 AND source_id=$3 AND event_type='reverse' LIMIT 1`,
    [input.orgId, input.userId, input.requestId],
  )
  if (already.length)
    return {
      reversed: 0,
      lots: 0,
      unrecoverableExpired: 0,
      alreadyReversed: true,
    }
  const lots = await loadLots(tx, input)
  const outstanding = lots.reduce(
    (sum, row) => sum - Number(row.delta_minutes) - Number(row.processed),
    0,
  )
  const plan = planReduction(lots, outstanding)
  for (const entry of plan) await credit(tx, input, entry, input.requestId)
  return {
    reversed: plan.reduce((sum, row) => sum + row.returned, 0),
    lots: plan.filter((row) => row.returned > 0).length,
    unrecoverableExpired: plan.reduce((sum, row) => sum + row.expired, 0),
    alreadyReversed: false,
  }
}
module.exports = {
  planReduction,
  applyShorteningReduction,
  reverseCompTimeShorteningRemainder,
}
