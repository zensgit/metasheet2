'use strict'

// Batch-refresh phase 0 step 1 — the PROJECT WRITE LOCK module (lib/stock-preparation-project-write-lock.cjs)
// against a faithful fake of the scoped db helper (support/stock-preparation-project-write-lock-kit.cjs):
//
//   L1  scope key: deterministic golden literal, values-free, the target sheet only (R-52) — project and
//       tenant are not identity
//   L2  acquire / busy / release; the generation survives; the row is never deleted
//   L3  bump: free row, live lease (refused), abandoned lease (cleared + bumped + interruption recorded)
//   L4  a holder whose lease was taken over gets LEASE_LOST; a token-only change gets PLAN_SUPERSEDED
//   L5  every store failure is 503 STORE_FAILED — never a busy 409, never "proceed"
//   L6  takeover exactly at expiry + grace (1 ms before: still busy)
//   L7  a takeover CAS is pinned to the observed seq: a holder that renewed in between keeps its lease
//   L8  two concurrent bumps both land (+2), each with its own token; exhausted contention is "busy", not
//       "another run is writing"
//   L9  acquire vs bump: no bump ever commits while the lease is live
//   L10 the heartbeat keeps a long run's lease alive, and never overlaps the pre-write CAS
//   L11 the constants are pinned
//   L12–L16 (review rounds 3–5): expansion-time generation, host-fence half, lease-carrying expectations,
//       the observation's abandoned-lease clear
//   L17 (review round 6, S1): the BOUNDED row-lock wait — 55P03 on the takeover / abandoned clears is 409
//       WRITE_LOCKED holder_in_write (release: logged); those four statements run in one short transaction
//       that sets the bound first; the free-row CASes and the holder CAS stay single statements
//   L18 (round 6, N6): a heartbeat tick during a host write (guard.withHostWrite) is skipped, not a CAS
//   L19 (round 6, N7): the approval bump's INSERT losing to an acquire's INSERT -> re-read -> expansion_stale
//
// Every value is synthetic.

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')

const lockModule = require(path.join(__dirname, '..', 'lib', 'stock-preparation-project-write-lock.cjs'))
const {
  PROJECT_WRITE_BUMP_BACKOFF_MS,
  PROJECT_WRITE_BUMP_MAX_ATTEMPTS,
  PROJECT_WRITE_ERROR_CODES,
  PROJECT_WRITE_GENERATION_REASONS,
  PROJECT_WRITE_LEASE_HEARTBEAT_MS,
  PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS,
  PROJECT_WRITE_LEASE_TTL_MS,
  PROJECT_WRITE_LOCK_TABLE,
  PROJECT_WRITE_PURPOSES,
  assertWriteBindingMatchesGuard,
  sheetWriteScopeKey,
  writeBindingFromGeneration,
} = lockModule
const kit = require(path.join(__dirname, 'support', 'stock-preparation-project-write-lock-kit.cjs'))

const tests = []
const test = (name, fn) => tests.push([name, fn])

const SHEET = 'sheet_swl_lock'
const PROJECT = 'SYN-SWL-0002'
const TTL = PROJECT_WRITE_LEASE_TTL_MS
const GRACE = PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS

function setup(options = {}) {
  const clock = kit.createClock()
  const env = kit.createInMemoryProjectWriteLock({ clock, ...options })
  const scope = sheetWriteScopeKey(SHEET)
  const row = () => env.db.rows(PROJECT_WRITE_LOCK_TABLE).find((r) => r.scope_key === scope) || null
  return { ...env, clock, scope, row }
}

function rejectsWith(code, status) {
  return (error) => {
    assert.equal(error.code, code, `code (${error.code}: ${error.message})`)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  }
}

// ── L1 ────────────────────────────────────────────────────────────────────────────────────────────
test('L1 scope key: golden literal, values-free, the target sheet only (R-52)', () => {
  const key = sheetWriteScopeKey('sheet_swl_golden')
  assert.equal(key, 'spw2:d26fdc5170bf78a4749246cbaf60ec3619d0a9b636c57cdd712f5f267a3d9746')
  assert.equal(key, `spw2:${crypto.createHash('sha256').update(JSON.stringify(['stock-prep/sheet-write/v2', 'sheet_swl_golden'])).digest('hex')}`)
  assert.equal(key.includes('sheet_swl'), false, 'no sheet id in the key')
  assert.equal(sheetWriteScopeKey(' sheet_swl_golden '), key, 'trimmed')
  assert.notEqual(sheetWriteScopeKey('sheet_swl_other'), key, 'another sheet is another scope')
  assert.equal(sheetWriteScopeKey.length, 1, 'the identity takes exactly the sheet — no project, no tenant, no action')
  assert.throws(() => sheetWriteScopeKey(''), rejectsWith(PROJECT_WRITE_ERROR_CODES.GUARD_SCOPE_MISMATCH, 500))
  assert.throws(() => sheetWriteScopeKey('  '), rejectsWith(PROJECT_WRITE_ERROR_CODES.GUARD_SCOPE_MISMATCH, 500))
})

test('L1 two tenants naming one sheet share one row (tenant is audit-only)', async () => {
  const { lock, scope, db } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview', tenantId: 'tenant-swl-a' })
  await lock.bumpGeneration(scope, { reason: 'small_preview', tenantId: 'tenant-swl-b' })
  const rows = db.rows(PROJECT_WRITE_LOCK_TABLE)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].generation, 2)
  assert.equal(rows[0].tenant_id, 'tenant-swl-b', 'the last bumper, for audit')
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run', tenantId: 'tenant-swl-a' })
  await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run-2', tenantId: 'tenant-swl-b' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.equal(grant.generation, 2)
})

// ── L2 ────────────────────────────────────────────────────────────────────────────────────────────
test('L2 acquire -> busy -> release -> acquire; generation and token persist; the row is never deleted', async () => {
  const { lock, scope, db, row } = setup()
  const bumped = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  assert.equal(bumped.generation, 1)
  let inside = null
  await lock.withProjectWriteLease(scope, { purpose: 'small_apply', runId: 'swl-run-1' }, async (guard) => {
    inside = guard
    assert.equal(guard.generation, 1)
    assert.equal(guard.generationToken, bumped.generationToken)
    assert.equal(guard.fencingEpoch, 1)
    assert.equal(guard.priorFencingEpoch, 0)
    assert.equal(guard.takeover, false)
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run-2' }), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
      assert.equal(error.status, 409)
      assert.equal(error.details.holderPurpose, 'small_apply')
      assert.equal(typeof error.details.leaseExpiresAt, 'string')
      assert.equal(error.details.retryAfterMs, TTL + GRACE)
      assert.equal(error.details.interrupted, false)
      assert.equal(JSON.stringify(error.details).includes('swl-run-1'), false, 'no holder run id is answered')
      return true
    })
    await assert.rejects(() => lock.assertNoLiveWriter(scope), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
    await guard.beforeWrite()
  })
  assert.equal(row().lease_id, null, 'released')
  assert.equal(row().generation, 1)
  assert.equal(row().generation_token, bumped.generationToken)
  await lock.assertNoLiveWriter(scope)
  await assert.rejects(() => inside.beforeWrite(), rejectsWith(PROJECT_WRITE_ERROR_CODES.LEASE_LOST, 409), 'a released guard cannot write')
  const second = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run-3' })
  assert.equal(second.fencingEpoch, 2, 'every acquisition advances the epoch')
  assert.equal(second.generationToken, bumped.generationToken)
  assert.equal(db.log.filter(([method]) => method === 'deleteRows').length, 0, 'never deleted')
  assert.equal(db.rows(PROJECT_WRITE_LOCK_TABLE).length, 1)
})

test('L2 acquire on an absent row inserts generation 0 with its own token; a later bump moves it', async () => {
  const { lock, scope, row } = setup()
  const grant = await lock.acquire(scope, { purpose: 'large_apply_chunk', runId: 'swl-job' })
  assert.equal(grant.generation, 0)
  assert.equal(typeof grant.generationToken, 'string')
  assert.equal(row().fencing_epoch, 1)
  const guard = lock.createGuard(grant)
  await guard.release()
  const bumped = await lock.bumpGeneration(scope, { reason: 'large_approval' })
  assert.equal(bumped.generation, 1)
  assert.notEqual(bumped.generationToken, grant.generationToken)
})

// ── L3 ────────────────────────────────────────────────────────────────────────────────────────────
test('L3 bump on a free row: +1 and a fresh token; on a live lease (grace included): WRITE_LOCKED and nothing moves', async () => {
  const { lock, scope, row, clock } = setup()
  const first = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const second = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  assert.equal(second.generation, first.generation + 1)
  assert.notEqual(second.generationToken, first.generationToken)
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run' })
  const before = row()
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  clock.advance(TTL + GRACE - 1)
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409), 'still live inside the grace')
  assert.deepEqual(row(), before, 'a refused bump changes nothing')
  assert.equal(grant.generationToken, second.generationToken)
})

test('L3 bump on an ABANDONED lease (beyond expiry + grace): clears it, records the interruption, advances the epoch, bumps', async () => {
  const { lock, scope, row, clock } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run-abandoned' })
  clock.advance(TTL + GRACE)
  const bumped = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  assert.equal(bumped.generation, 2)
  const after = row()
  assert.equal(after.lease_id, null)
  assert.equal(after.lease_expires_at, null)
  assert.equal(after.fencing_epoch, grant.fencingEpoch + 1)
  assert.equal(after.last_interrupted_purpose, 'small_apply')
  assert.equal(after.last_interrupted_run_id, 'swl-run-abandoned')
  assert.equal(typeof after.last_interrupted_at, 'string')
  const state = await lock.readState(scope)
  assert.equal(state.lastInterruptedPurpose, 'small_apply')
  assert.equal(JSON.stringify(state).includes('swl-run-abandoned'), false, 'readState is values-free')
  const guard = lock.createGuard(grant)
  await assert.rejects(() => guard.beforeWrite(), rejectsWith(PROJECT_WRITE_ERROR_CODES.LEASE_LOST, 409))
})

test('L3 bindings compare the TOKEN, never the integer: a row reset to the same generation does not revive an old binding', async () => {
  const { lock, scope, db } = setup()
  const old = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const binding = writeBindingFromGeneration(old)
  // Simulate a reset row that happens to carry the same integer generation with a new token.
  const table = db.tables.get(PROJECT_WRITE_LOCK_TABLE)
  table.set(scope, { ...table.get(scope), generation_token: 'swl-reset-token' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-run' })
  assert.equal(grant.generation, old.generation, 'same integer')
  assert.throws(() => assertWriteBindingMatchesGuard(binding, grant), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
    assert.equal(error.details.reason, 'newer_plan')
    return true
  })
  assert.throws(() => assertWriteBindingMatchesGuard({}, grant), (error) => error.details.reason === 'token_unbound')
  assert.throws(() => assertWriteBindingMatchesGuard({}, grant, { unboundReason: 'job_unbound' }), (error) => error.details.reason === 'job_unbound')
  assert.throws(() => assertWriteBindingMatchesGuard({ ...binding, writeScope: 'spw1:other' }, grant), (error) => error.details.reason === 'scope_changed')
})

// ── L4 ────────────────────────────────────────────────────────────────────────────────────────────
test('L4 renew after a takeover -> LEASE_LOST (fence error); a token-only change under our own lease -> PLAN_SUPERSEDED', async () => {
  const a = setup()
  const grantA = await a.lock.acquire(a.scope, { purpose: 'small_apply', runId: 'swl-a' })
  const guardA = a.lock.createGuard(grantA)
  await guardA.beforeWrite()
  a.clock.advance(TTL + GRACE)
  const grantB = await a.lock.acquire(a.scope, { purpose: 'small_apply', runId: 'swl-b' })
  assert.equal(grantB.takeover, true)
  assert.equal(grantB.priorFencingEpoch, grantA.fencingEpoch)
  await assert.rejects(() => guardA.beforeWrite(), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
    assert.equal(error.status, 409)
    assert.equal(error.fence, true)
    return true
  })
  assert.equal(a.row().last_interrupted_run_id, 'swl-a')

  const b = setup()
  const grant = await b.lock.acquire(b.scope, { purpose: 'small_apply', runId: 'swl-c' })
  const guard = b.lock.createGuard(grant)
  const table = b.db.tables.get(PROJECT_WRITE_LOCK_TABLE)
  table.set(b.scope, { ...table.get(b.scope), generation_token: 'swl-moved-token', generation: 7 })
  await assert.rejects(() => guard.beforeWrite(), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
    assert.equal(error.details.reason, 'newer_plan')
    assert.equal(error.fence, true)
    return true
  })
  await assert.rejects(() => guard.beforeWrite(), rejectsWith(PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED), 'a lost guard stays lost')
})

// ── L5 ────────────────────────────────────────────────────────────────────────────────────────────
test('L5 every store failure is 503 STORE_FAILED (never busy, never proceed)', async () => {
  const sqlError = Object.assign(new Error('relation does not exist'), { code: '42P01' })
  {
    const { lock, scope, db } = setup()
    db.faults.selectOne = sqlError
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
      assert.equal(error.status, 503)
      assert.equal(error.details.operation, 'acquire')
      assert.equal(error.details.sqlState, '42P01')
      assert.equal(JSON.stringify(error.details).includes('relation'), false, 'no driver message')
      return true
    })
  }
  {
    const { lock, scope, db } = setup()
    db.faults.insertOne = Object.assign(new Error('connection reset'), { code: '08006' })
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503), 'a non-23505 insert failure is NOT busy')
  }
  {
    const { lock, scope, db } = setup()
    db.faults.insertOne = kit.uniqueViolation()
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503), '23505 then a re-read that finds no row')
  }
  {
    const { lock, scope, db } = setup()
    const grant = await lock.acquire(scope, { purpose: 'small_apply' })
    const guard = lock.createGuard(grant)
    db.faults.updateRow = new Error('timeout')
    await assert.rejects(() => guard.beforeWrite(), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
      assert.equal(error.status, 503)
      assert.equal(error.fence, true, 'a failed pre-write CAS stops the writer')
      return true
    })
  }
  {
    const { lock, scope, db } = setup()
    db.faults.selectOne = new Error('down')
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503))
    db.faults.selectOne = new Error('down')
    await assert.rejects(() => lock.assertNoLiveWriter(scope), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503))
    db.faults.updateRow = new Error('down')
    await lock.bumpGeneration(scope, { reason: 'small_preview' }) // insert path, no update
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503))
  }
})

test('L5 (review round 1) bump: a PRIMARY KEY conflict followed by a re-read that finds no row is STORE_FAILED row_vanished, never busy', async () => {
  const { lock, scope, db } = setup({ bumpBackoffMs: 0 })
  db.faults.insertOne = () => kit.uniqueViolation()
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
    assert.equal(error.status, 503)
    assert.equal(error.details.operation, 'bump')
    assert.equal(error.details.reason, 'row_vanished')
    return true
  })
  assert.equal(db.log.filter(([m]) => m === 'insertOne').length, 1, 'one insert, then the store fault — no retry loop ending in busy')
})

// ── L6 ────────────────────────────────────────────────────────────────────────────────────────────
test('L6 takeover: 1 ms before expiry + grace is still busy; at expiry + grace it is taken over', async () => {
  const { lock, scope, clock, row } = setup()
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-old' })
  clock.advance(TTL + GRACE - 1)
  await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-new' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  clock.advance(1)
  const taken = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-new' })
  assert.equal(taken.takeover, true)
  assert.equal(taken.fencingEpoch, grant.fencingEpoch + 1)
  assert.equal(row().last_interrupted_run_id, 'swl-old')
  assert.equal(row().lease_seq, 0)
})

// ── L7 ────────────────────────────────────────────────────────────────────────────────────────────
test('L7 a takeover is pinned to the observed seq: a holder that renews between the read and the CAS keeps its lease', async () => {
  const { lock, scope, clock, db } = setup()
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-holder' })
  const holder = lock.createGuard(grant)
  clock.advance(TTL + GRACE) // the holder LOOKS abandoned to a reader now
  let renewed = false
  db.pauses.updateRow = async (args) => {
    // Hold the TAKEOVER CAS (it records an interruption) until the holder has renewed.
    if (!renewed && args.set && args.set.last_interrupted_at !== undefined) {
      renewed = true
      await holder.beforeWrite()
    }
  }
  await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-taker' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.equal(renewed, true, 'calibration: the renew ran inside the takeover window')
  delete db.pauses.updateRow
  await holder.beforeWrite() // still ours
})

// ── L8 ────────────────────────────────────────────────────────────────────────────────────────────
test('L8 two concurrent bumps both land (+2), each with its own token', async () => {
  const { lock, scope, db, row } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  // Both read generation 1 before either updates.
  let reads = 0
  const bothRead = kit.deferred()
  db.pauses.updateRow = async () => {
    if (reads < 2) {
      reads += 1
      if (reads === 2) bothRead.resolve()
      await bothRead.promise
    }
  }
  const [x, y] = await Promise.all([
    lock.bumpGeneration(scope, { reason: 'small_preview' }),
    lock.bumpGeneration(scope, { reason: 'large_approval' }),
  ])
  assert.deepEqual([x.generation, y.generation].sort(), [2, 3])
  assert.notEqual(x.generationToken, y.generationToken)
  assert.equal(row().generation, 3)
})

test('L8 (review round 1) bumps that lose every CAS race on a FREE row give up as contention: no writer claimed, with backoff between attempts', async () => {
  const slept = []
  const { lock, scope, db, row } = setup({ sleep: async (ms) => { slept.push(ms) } })
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  // Before each of this bump's CASes another bump lands first (the token moves), so every CAS misses.
  db.pauses.updateRow = async (args) => {
    if (args.set && args.set.generation !== undefined && args.where && args.where.lease_id === null) {
      const table = db.tables.get(PROJECT_WRITE_LOCK_TABLE)
      const current = table.get(scope)
      table.set(scope, { ...current, generation: current.generation + 1, generation_token: `swl-other-${current.generation + 1}` })
    }
  }
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 'still a retryable 409')
    assert.equal(error.status, 409)
    assert.equal(error.details.reason, 'contention')
    assert.equal('holderPurpose' in error.details, false, 'no holder is named — none exists')
    assert.doesNotMatch(error.message, /another run is writing/)
    return true
  })
  assert.equal(row().lease_id, null, 'calibration: no lease was ever held')
  assert.deepEqual(slept, [1, 2, 3, 4].map((n) => n * PROJECT_WRITE_BUMP_BACKOFF_MS), 'a growing backoff between the five attempts')
})

test('L8 (review round 2) a bump that loses every race re-reads once: a holder that appeared meanwhile is named, not "contention"', async () => {
  const { lock, scope, db, clock } = setup({ bumpBackoffMs: 0 })
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  let bumpCas = 0
  db.pauses.updateRow = async (args) => {
    if (!(args.set && args.set.generation !== undefined && args.where && args.where.lease_id === null)) return
    bumpCas += 1
    const table = db.tables.get(PROJECT_WRITE_LOCK_TABLE)
    const current = table.get(scope)
    const moved = { ...current, generation: current.generation + 1, generation_token: `swl-other-${bumpCas}` }
    if (bumpCas === PROJECT_WRITE_BUMP_MAX_ATTEMPTS) {
      // While the last attempt is in flight, another process acquires the sheet.
      const at = clock.now()
      Object.assign(moved, {
        lease_id: 'swl-late-holder', lease_seq: 0, lease_purpose: 'small_apply', lease_run_id: 'swl-late',
        lease_acquired_at: at.toISOString(), lease_expires_at: new Date(at.getTime() + PROJECT_WRITE_LEASE_TTL_MS).toISOString(),
      })
    }
    table.set(scope, moved)
  }
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.details.holderPurpose, 'small_apply', 'the late holder is named')
    assert.notEqual(error.details.reason, 'contention')
    return true
  })
  assert.equal(bumpCas, PROJECT_WRITE_BUMP_MAX_ATTEMPTS, 'calibration: every attempt lost its race')
})

test('L8 (review round 2) acquire losing BOTH CAS races: no live holder after them -> contention; a holder that took the sheet -> named', async () => {
  for (const variant of ['contention', 'holder']) {
    const { lock, scope, db, clock } = setup()
    await lock.bumpGeneration(scope, { reason: 'small_preview' }) // a free row exists
    let acquireCas = 0
    db.pauses.updateRow = async (args) => {
      // acquire's free-row CAS: it sets a lease and pins lease_id IS NULL
      if (!(args.set && args.set.lease_id && args.where && args.where.lease_id === null)) return
      acquireCas += 1
      const table = db.tables.get(PROJECT_WRITE_LOCK_TABLE)
      const current = table.get(scope)
      const moved = { ...current, fencing_epoch: current.fencing_epoch + 1 } // someone acquired + released
      if (variant === 'holder' && acquireCas === 2) {
        const at = clock.now()
        Object.assign(moved, {
          lease_id: 'swl-racer', lease_seq: 0, lease_purpose: 'large_apply_chunk', lease_run_id: 'swl-racer',
          lease_acquired_at: at.toISOString(), lease_expires_at: new Date(at.getTime() + PROJECT_WRITE_LEASE_TTL_MS).toISOString(),
        })
      }
      table.set(scope, moved)
    }
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
      if (variant === 'contention') {
        assert.equal(error.details.reason, 'contention')
        assert.equal('holderPurpose' in error.details, false)
        assert.doesNotMatch(error.message, /another run is writing/)
      } else {
        assert.equal(error.details.holderPurpose, 'large_apply_chunk')
        assert.notEqual(error.details.reason, 'contention')
      }
      return true
    })
    assert.equal(acquireCas, 2, `calibration (${variant}): both CAS races were lost`)
  }
})

test('L8 (review round 1) acquire that loses both CAS races to a LIVE holder still names the writer', async () => {
  const { lock, scope } = setup()
  await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-holder' })
  await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), (error) => {
    assert.equal(error.details.holderPurpose, 'small_apply')
    assert.notEqual(error.details.reason, 'contention')
    return true
  })
})

// ── L9 ────────────────────────────────────────────────────────────────────────────────────────────
test('L9 acquire vs bump: the bump read a free row, the lease was granted before its CAS — the bump is refused, nothing moves', async () => {
  const { lock, scope, db, row } = setup()
  const start = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  let grant = null
  db.pauses.updateRow = async (args) => {
    // The bump's free-row CAS (it sets a generation): let the acquire in first.
    if (!grant && args.set && args.set.generation !== undefined) {
      grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-writer' })
    }
  }
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'small_preview' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.ok(grant, 'calibration: the acquire ran inside the bump window')
  assert.equal(row().generation, start.generation)
  assert.equal(row().generation_token, start.generationToken)
  assert.equal(grant.generationToken, start.generationToken)
  delete db.pauses.updateRow
  await lock.createGuard(grant).beforeWrite()
})

// ── L10 ───────────────────────────────────────────────────────────────────────────────────────────
test('L10 the heartbeat keeps a long run alive past TTL + GRACE, and is skipped while a pre-write CAS is in flight', async () => {
  const { lock, scope, clock, timers, db } = setup()
  await lock.withProjectWriteLease(scope, { purpose: 'small_apply', runId: 'swl-long' }, async (guard) => {
    assert.equal(timers.active.size, 1, 'one heartbeat timer while held')
    assert.equal(Array.from(timers.active.values())[0].ms, PROJECT_WRITE_LEASE_HEARTBEAT_MS)
    for (let i = 0; i < 6; i += 1) {
      clock.advance(PROJECT_WRITE_LEASE_HEARTBEAT_MS)
      await timers.fireAll()
    }
    // 180 s have passed (> TTL); without the heartbeat the lease would have expired at 120 s.
    await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-other' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
    // No overlap: hold a pre-write CAS mid-flight, fire the heartbeat — it must not issue its own.
    const gate = kit.deferred()
    let entered = kit.deferred()
    db.pauses.updateRow = async () => { entered.resolve(); await gate.promise }
    const write = guard.beforeWrite()
    await entered.promise
    const updatesBefore = db.log.filter(([m]) => m === 'updateRow').length
    await timers.fireAll()
    assert.equal(db.log.filter(([m]) => m === 'updateRow').length, updatesBefore, 'the heartbeat skipped')
    gate.resolve()
    await write
    delete db.pauses.updateRow
    await guard.beforeWrite()
  })
  assert.equal(timers.active.size, 0, 'the heartbeat stops on release')
})

test('L10 a failed heartbeat marks the guard lost: the next pre-write check aborts without writing', async () => {
  const { lock, scope, timers, db } = setup()
  await lock.withProjectWriteLease(scope, { purpose: 'small_apply', runId: 'swl-hb' }, async (guard) => {
    db.faults.updateRow = new Error('down')
    await timers.fireAll()
    assert.equal(guard.isLost(), true)
    const updates = db.log.filter(([m]) => m === 'updateRow').length
    await assert.rejects(() => guard.beforeWrite(), rejectsWith(PROJECT_WRITE_ERROR_CODES.STORE_FAILED, 503))
    assert.equal(db.log.filter(([m]) => m === 'updateRow').length, updates, 'aborted without another CAS')
  })
})

// ── L11 ───────────────────────────────────────────────────────────────────────────────────────────
test('L11 constants and vocabularies are pinned', () => {
  assert.equal(PROJECT_WRITE_LOCK_TABLE, 'integration_stock_prep_project_write_lock')
  assert.equal(PROJECT_WRITE_LEASE_TTL_MS, 120000)
  assert.equal(PROJECT_WRITE_LEASE_HEARTBEAT_MS, 30000)
  assert.equal(PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS, 120000)
  assert.equal(PROJECT_WRITE_BUMP_MAX_ATTEMPTS, 5)
  assert.equal(PROJECT_WRITE_BUMP_BACKOFF_MS, 10)
  // Round 6 (S1): the bounded row-lock wait — below the pool's 30 s statement_timeout, above a record write.
  assert.equal(lockModule.PROJECT_WRITE_ROW_LOCK_WAIT_MS, 5000)
  assert.ok(lockModule.PROJECT_WRITE_ROW_LOCK_WAIT_MS < 30000, 'the row-lock wait stays below statement_timeout')
  // PR-0 (batch-refresh phase 2 step 4): `carry_confirm` names the carry-confirm lease and its post-release bump.
  // Batch-refresh step 3 PR B: the pilot enable holds the lease (purpose) after bumping the generation (reason).
  // 批次标识 BI-2 (R-65): the per-sheet pull-batch install holds the lease (purpose) and bumps after its release (reason).
  // Batch-refresh step 6a-2 (R-91): the recovery verify-and-close holds the lease (purpose) and bumps after a close (reason).
  // Batch-refresh step 6d-2a (R-91): the doubled-sheet repair holds the lease (purpose) and bumps after its release (reason).
  // YiDa issue-confirm write-back (slice Y9a): holds the lease around its one patch (purpose only; R-96 Plan A, no bump).
  assert.deepEqual(PROJECT_WRITE_PURPOSES, ['small_apply', 'large_apply_chunk', 'carry_confirm', 'pilot_enable', 'pull_batch_install', 'recovery_verify', 'sheet_repair', 'issue_confirm_writeback', 'project_lifecycle', 'inventory_refresh'])
  // Batch-refresh step 4 PR-4: the continuation confirm / re-confirm and end bump INSIDE their transaction
  // (bumpGenerationWithin) — reasons only, never a purpose (a decision never holds the lease).
  // Batch-refresh step 5 PR-8: the change-plan confirm bumps INSIDE its transaction the same way (a reason, never a purpose).
  // 批次标识 BI-2 (R-65): the install's post-release bump.
  assert.deepEqual(PROJECT_WRITE_GENERATION_REASONS, ['small_preview', 'large_approval', 'carry_confirm', 'pilot_enable', 'continuation_confirm', 'continuation_end', 'change_plan_confirm', 'pull_batch_install', 'recovery_closed', 'sheet_repair', 'project_delete'])
  assert.deepEqual(PROJECT_WRITE_ERROR_CODES, {
    WRITE_LOCKED: 'STOCK_PREP_PROJECT_WRITE_LOCKED',
    PLAN_SUPERSEDED: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED',
    LEASE_LOST: 'STOCK_PREP_PROJECT_WRITE_LEASE_LOST',
    STORE_FAILED: 'STOCK_PREP_PROJECT_WRITE_LOCK_STORE_FAILED',
    UNAVAILABLE: 'STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE',
    GUARD_SCOPE_MISMATCH: 'STOCK_PREP_PROJECT_WRITE_GUARD_SCOPE_MISMATCH',
  })
  assert.ok(PROJECT_WRITE_LEASE_HEARTBEAT_MS * 2 < PROJECT_WRITE_LEASE_TTL_MS, 'at least two heartbeats per TTL')
})

test('L11 an unknown purpose / reason is refused before any IO', async () => {
  const { lock, scope, db } = setup()
  await assert.rejects(() => lock.acquire(scope, { purpose: 'something_else' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 500))
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'something_else' }), rejectsWith(PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 500))
  assert.equal(db.log.length, 0)
})

// PR-0 (batch-refresh phase 2 step 4): the carry-confirm tokens are LIVE vocabulary, not just pinned strings —
// the lease is granted under purpose `carry_confirm`, the row records it, a contender sees it as the holder's
// purpose, the bump under reason `carry_confirm` lands and readState reports it (readState filters through the
// closed lists, so a token missing from either list would read back as null).
test('L11c carry_confirm is an accepted purpose (acquire, holder details, readState) and an accepted reason (bump, readState)', async () => {
  const { lock, scope, db } = setup()
  const grant = await lock.acquire(scope, { purpose: 'carry_confirm', runId: 'swl-carry-1' })
  const row = db.rows(PROJECT_WRITE_LOCK_TABLE).find((r) => r.scope_key === scope)
  assert.equal(row.lease_purpose, 'carry_confirm')
  assert.equal(row.lease_run_id, 'swl-carry-1')
  await assert.rejects(() => lock.acquire(scope, { purpose: 'small_apply' }), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.status, 409)
    assert.equal(error.details.holderPurpose, 'carry_confirm', 'a contender is told the carry holds the sheet')
    return true
  })
  assert.equal((await lock.readState(scope)).leasePurpose, 'carry_confirm')
  await lock.createGuard(grant).release()
  const bumped = await lock.bumpGeneration(scope, { reason: 'carry_confirm' })
  assert.equal(bumped.generation, 1)
  const state = await lock.readState(scope)
  assert.equal(state.generationReason, 'carry_confirm')
  assert.equal(state.leaseHeld, false)
})


// ── L12–L14: Codex review P1-a / P1-b ─────────────────────────────────────────────────────────────────
test('L11b the superseded-reason and host-fence vocabularies are pinned', () => {
  assert.deepEqual(lockModule.PLAN_SUPERSEDED_REASONS, ['newer_plan', 'token_unbound', 'scope_changed', 'job_unbound', 'expansion_stale', 'expansion_unbound'])
  assert.deepEqual(lockModule.HOST_WRITE_FENCE_CODES, {
    NOT_ALLOWED: 'PLUGIN_WRITE_FENCE_NOT_ALLOWED',
    REJECTED: 'PLUGIN_WRITE_FENCE_REJECTED',
    UNAVAILABLE: 'PLUGIN_WRITE_FENCE_UNAVAILABLE',
  })
  for (const code of Object.values(lockModule.HOST_WRITE_FENCE_CODES)) assert.equal(lockModule.isHostWriteFenceError({ code }), true)
  assert.equal(lockModule.isHostWriteFenceError({ code: 'VALIDATION_ERROR' }), false)
  assert.equal(lockModule.isHostWriteFenceError(null), false)
})

test('L12 observeGeneration writes nothing for a free / absent row and refuses a LIVE writer; readGeneration never refuses', async () => {
  const { lock, scope, db, clock } = setup()
  const absent = await lock.observeGeneration(scope)
  assert.deepEqual({ ...absent }, { scopeKey: scope, present: false, generation: 0, generationToken: null, fencingEpoch: 0, leaseId: null, leaseSeq: null })
  assert.equal(db.rows(PROJECT_WRITE_LOCK_TABLE).length, 0, 'L12: observing writes nothing (a read-tier caller observes)')
  assert.deepEqual({ ...lockModule.writeObservationFromGeneration(absent) }, { writeScope: scope, generationToken: null, fencingEpoch: 0 })
  const bumped = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const seen = await lock.observeGeneration(scope)
  assert.equal(seen.generationToken, bumped.generationToken)
  assert.equal(seen.fencingEpoch, 0)
  const grant = await lock.acquire(scope, { purpose: 'small_apply' })
  await assert.rejects(() => lock.observeGeneration(scope), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  const read = await lock.readGeneration(scope)
  assert.equal(read.generationToken, bumped.generationToken, 'L12: readGeneration does not refuse a live lease')
  assert.equal(read.fencingEpoch, grant.fencingEpoch)
  // (an ABANDONED lease is cleared by the observation: L16)
  await lock.createGuard(grant).release()
})

test('L13 bumpGeneration(expect): bumps only while token AND epoch are what the expansion observed', async () => {
  const { lock, scope, row } = setup()
  // absent -> absent: the first bump of the sheet
  const first = await lock.bumpGeneration(scope, { reason: 'large_approval', expect: { generationToken: null, fencingEpoch: 0 } })
  assert.equal(first.generation, 1)
  // absent expected, row present -> stale
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: { generationToken: null, fencingEpoch: 0 } }), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
    assert.equal(error.details.reason, 'expansion_stale')
    assert.equal(error.details.partial, false)
    return true
  })
  // token moved -> stale, nothing bumped
  const observed = lockModule.writeObservationFromGeneration(await lock.observeGeneration(scope))
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const g = row().generation
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed }), (error) => error.details.reason === 'expansion_stale')
  assert.equal(row().generation, g)
  // epoch moved (a write run acquired + released; the token did not move) -> stale
  const observed2 = lockModule.writeObservationFromGeneration(await lock.observeGeneration(scope))
  const grant = await lock.acquire(scope, { purpose: 'small_apply' })
  await lock.createGuard(grant).release()
  assert.equal(row().generation_token, observed2.generationToken, 'calibration: token unchanged')
  await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed2 }), (error) => error.details.reason === 'expansion_stale')
  // unchanged -> bumps and returns the new token
  const observed3 = lockModule.writeObservationFromGeneration(await lock.observeGeneration(scope))
  const ok = await lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed3 })
  assert.equal(ok.generation, row().generation)
  assert.notEqual(ok.generationToken, observed3.generationToken)
  // malformed expectation -> 500 before any IO
  for (const bad of [{}, { generationToken: '', fencingEpoch: 0 }, { generationToken: null, fencingEpoch: 2 }, { generationToken: 't', fencingEpoch: -1 }, { generationToken: 't', fencingEpoch: 1.5 }]) {
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: bad }), (error) => error.status === 500 && error.details.reason === 'expectation_malformed')
  }
})

test('L13b the epoch is PINNED in the CAS: an acquire + release between the bump\'s read and its CAS makes it stale', async () => {
  const { lock, scope, db, row } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const observed = lockModule.writeObservationFromGeneration(await lock.observeGeneration(scope))
  const gate = kit.deferred()
  const entered = kit.deferred()
  let paused = false
  db.pauses.updateRow = async (args) => {
    if (!paused && args.set && args.set.generation_reason === 'large_approval') { paused = true; entered.resolve(); await gate.promise }
  }
  const bump = lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed })
  await entered.promise
  const grant = await lock.acquire(scope, { purpose: 'small_apply' })
  await lock.createGuard(grant).release()
  const generation = row().generation
  gate.resolve()
  await assert.rejects(() => bump, (error) => error.details.reason === 'expansion_stale')
  assert.equal(row().generation, generation, 'L13b: the in-flight CAS matched nothing')
})

test('L14 the guard\'s host-fence half: the fence it hands the host, the refusal mapping, the final re-assert', async () => {
  const { lock, scope, clock } = setup()
  const grant = await lock.acquire(scope, { purpose: 'small_apply' })
  const guard = lock.createGuard(grant)
  assert.deepEqual(guard.hostWriteFence(), { lock: PROJECT_WRITE_LOCK_TABLE, scopeKey: scope, leaseId: grant.leaseId, fencingEpoch: grant.fencingEpoch, generationToken: grant.generationToken })
  await guard.reassert()
  // NOT_ALLOWED -> 501, guard lost (no further write)
  const notAllowed = await guard.hostFenceRefused({ code: 'PLUGIN_WRITE_FENCE_NOT_ALLOWED' })
  assert.equal(notAllowed.status, 501)
  assert.equal(notAllowed.details.reason, 'host_fence_not_allowed')
  assert.equal(notAllowed.fence, true)
  await assert.rejects(() => guard.beforeWrite({ index: 0, operation: 'createRecord' }), (error) => error === notAllowed)
  await assert.rejects(() => guard.reassert(), (error) => error === notAllowed)
  await guard.release()
  // UNAVAILABLE -> STORE_FAILED (503)
  const g2 = lock.createGuard(await lock.acquire(scope, { purpose: 'small_apply' }))
  const unavailable = await g2.hostFenceRefused({ code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' })
  assert.equal(unavailable.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
  assert.equal(unavailable.status, 503)
  await g2.release()
  // REJECTED after a takeover -> LEASE_LOST; REJECTED after a bump under our own lease -> PLAN_SUPERSEDED
  const g3 = lock.createGuard(await lock.acquire(scope, { purpose: 'small_apply' }))
  clock.advance(TTL + GRACE)
  await lock.acquire(scope, { purpose: 'large_apply_chunk' })
  const rejected = await g3.hostFenceRefused({ code: 'PLUGIN_WRITE_FENCE_REJECTED' })
  assert.equal(rejected.code, PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
  assert.equal(rejected.fence, true)
  // the final re-assert sees a loss after the last write
  const { lock: lock2, scope: scope2, clock: clock2, db: db2 } = setup()
  const g4 = lock2.createGuard(await lock2.acquire(scope2, { purpose: 'small_apply' }))
  const current = db2.rows(PROJECT_WRITE_LOCK_TABLE)[0]
  await db2.updateRow(PROJECT_WRITE_LOCK_TABLE, { generation_token: 'tok-syn-moved' }, { scope_key: current.scope_key })
  const superseded = await g4.hostFenceRefused({ code: 'PLUGIN_WRITE_FENCE_REJECTED' })
  assert.equal(superseded.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
  assert.equal(superseded.details.reason, 'newer_plan')
  const g5 = lock2.createGuard(await (async () => { clock2.advance(TTL + GRACE); return lock2.acquire(scope2, { purpose: 'small_apply' }) })())
  clock2.advance(TTL + GRACE)
  await lock2.bumpGeneration(scope2, { reason: 'small_preview' })
  await assert.rejects(() => g5.reassert(), (error) => error.code === PROJECT_WRITE_ERROR_CODES.LEASE_LOST && error.fence === true)
})

// ── L15 (review round 4, defence in depth since round 5): an expectation that CARRIES a lease ──────────
// observeGeneration no longer produces one (L16), but an expectation carrying { leaseId, leaseSeq } is
// still enforced strictly. Built here from the row itself (readGeneration), the way any other producer would.
async function leaseCarryingExpectation(lock, scope) {
  const current = await lock.readGeneration(scope)
  assert.ok(current.leaseId, 'calibration: a lease is held')
  return lockModule.writeObservationFromGeneration(current)
}

test('L15a a lease-carrying expectation keeps the lease id + seq; its shape is validated', async () => {
  const { lock, scope } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const free = lockModule.writeObservationFromGeneration(await lock.readGeneration(scope))
  assert.equal('leaseId' in free, false, 'no lease -> no lease keys')
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l15a' })
  const observed = await leaseCarryingExpectation(lock, scope)
  assert.equal(observed.leaseId, grant.leaseId)
  assert.equal(observed.leaseSeq, grant.leaseSeq)
  for (const bad of [
    { generationToken: 't', fencingEpoch: 1, leaseId: 'x' },
    { generationToken: 't', fencingEpoch: 1, leaseSeq: 0 },
    { generationToken: 't', fencingEpoch: 1, leaseId: '', leaseSeq: 0 },
    { generationToken: 't', fencingEpoch: 1, leaseId: 'x', leaseSeq: -1 },
    { generationToken: null, fencingEpoch: 0, leaseId: 'x', leaseSeq: 0 },
  ]) {
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: bad }), (error) => error.status === 500 && error.details.reason === 'expectation_malformed')
  }
})

test('L15b a lease-carrying expectation: seq moved -> stale; lease released since (gone, same epoch) -> stale', async () => {
  {
    const { lock, scope, clock, row } = setup()
    await lock.bumpGeneration(scope, { reason: 'small_preview' })
    const guard = lock.createGuard(await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l15b' }))
    clock.advance(TTL + GRACE)
    const observed = await leaseCarryingExpectation(lock, scope)
    await guard.beforeWrite({ index: 0, operation: 'createRecord' })
    const g = row().generation
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed }), (error) => error.details.reason === 'expansion_stale')
    assert.equal(row().generation, g, 'nothing bumped')
    assert.equal(lockModule.generationMatchesObservation(await lock.readGeneration(scope), observed), false)
  }
  {
    const { lock, scope, clock, row } = setup()
    await lock.bumpGeneration(scope, { reason: 'small_preview' })
    const guard = lock.createGuard(await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l15b2' }))
    clock.advance(TTL + GRACE)
    const observed = await leaseCarryingExpectation(lock, scope)
    await guard.release()
    assert.equal(row().lease_id, null)
    assert.equal(row().fencing_epoch, observed.fencingEpoch, 'calibration: release leaves the epoch where it was')
    await assert.rejects(() => lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed }), (error) => error.details.reason === 'expansion_stale')
    assert.equal(lockModule.generationMatchesObservation(await lock.readGeneration(scope), observed), false)
  }
})

test('L15c a lease-carrying expectation whose lease was abandoned and untouched: the bump clears it and succeeds', async () => {
  const { lock, scope, clock, row } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l15c' })
  const guard = lock.createGuard(grant)
  clock.advance(TTL + GRACE)
  const observed = await leaseCarryingExpectation(lock, scope)
  assert.equal(lockModule.generationMatchesObservation(await lock.readGeneration(scope), observed), true)
  const bumped = await lock.bumpGeneration(scope, { reason: 'large_approval', expect: observed })
  assert.equal(bumped.generation, row().generation)
  assert.equal(row().lease_id, null)
  assert.equal(row().fencing_epoch, grant.fencingEpoch + 1)
  await assert.rejects(() => guard.beforeWrite({ index: 0, operation: 'createRecord' }), (error) => error.code === PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
})

// ── L16 (review round 5): observeGeneration CLEARS an abandoned lease before it records anything ─────
test('L16a an ABANDONED lease is cleared by the observation (pinned CAS: epoch + 1, last_interrupted_*); the stalled holder can no longer write', async () => {
  const { lock, scope, clock, row, db } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l16a' })
  const guard = lock.createGuard(grant)
  await guard.beforeWrite({ index: 0, operation: 'createRecord' }) // the holder passed its pre-write CAS…
  const seqAtStall = row().lease_seq
  clock.advance(TTL + GRACE) // …and stalls past TTL + GRACE; nobody takes over
  const before = row()
  const observed = await lock.observeGeneration(scope)
  assert.equal(observed.leaseId, null, 'L16a: an observation never carries a lease')
  assert.equal(observed.fencingEpoch, grant.fencingEpoch + 1)
  assert.equal(observed.generationToken, before.generation_token, 'the generation is not bumped')
  assert.equal(row().lease_id, null)
  assert.equal(row().fencing_epoch, grant.fencingEpoch + 1)
  assert.equal(row().last_interrupted_run_id, 'swl-l16a')
  assert.equal(row().last_interrupted_purpose, 'small_apply')
  // the clear was ONE CAS pinned to the observed lease / epoch / seq / token
  const clear = db.log.filter(([method, args]) => method === 'updateRow' && args.set && args.set.lease_id === null && args.set.fencing_epoch === grant.fencingEpoch + 1)
  assert.equal(clear.length, 1)
  assert.deepEqual(clear[0][1].where, { scope_key: scope, lease_id: grant.leaseId, fencing_epoch: grant.fencingEpoch, lease_seq: seqAtStall, generation_token: before.generation_token })
  // the holder resumes: its host write is refused (the fake host checks the same row) and its CAS fails
  assert.throws(() => kit.assertFakeHostWriteFence(guard.hostWriteFence(), { lockDb: db }), (error) => error.code === 'PLUGIN_WRITE_FENCE_REJECTED')
  await assert.rejects(() => guard.beforeWrite({ index: 1, operation: 'createRecord' }), (error) => error.code === PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
  // and the observation is what an approval can still match
  const bumped = await lock.bumpGeneration(scope, { reason: 'large_approval', expect: lockModule.writeObservationFromGeneration(observed) })
  assert.equal(bumped.generation, row().generation)
})

test('L16b a lease inside its GRACE window is LIVE to the observation: refused WRITE_LOCKED, nothing cleared', async () => {
  const { lock, scope, clock, row } = setup()
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l16b' })
  clock.advance(TTL + GRACE / 2) // expired, but within GRACE
  const before = row()
  await assert.rejects(() => lock.observeGeneration(scope), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.deepEqual(row(), before, 'nothing cleared')
  clock.advance(GRACE) // past TTL + GRACE now
  const observed = await lock.observeGeneration(scope)
  assert.equal(observed.fencingEpoch, grant.fencingEpoch + 1)
})

test('L16c a clear that loses its race is re-read once and REFUSED — never an observation over a held lease', async () => {
  // (1) the holder renews between the observation's read and its clear: the CAS matches nothing; the
  //     re-read finds a live holder -> WRITE_LOCKED; the lease stays.
  {
    const { lock, scope, clock, row, db } = setup()
    await lock.bumpGeneration(scope, { reason: 'small_preview' })
    const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l16c' })
    const guard = lock.createGuard(grant)
    clock.advance(TTL + GRACE)
    const gate = kit.deferred()
    const entered = kit.deferred()
    let paused = false
    db.pauses.updateRow = async (args) => {
      if (!paused && args.set && args.set.lease_id === null && args.set.last_interrupted_run_id === 'swl-l16c') { paused = true; entered.resolve(); await gate.promise }
    }
    const observing = lock.observeGeneration(scope)
    await entered.promise
    await guard.beforeWrite({ index: 0, operation: 'createRecord' }) // the holder renews (seq + 1, expiry moves)
    gate.resolve()
    await assert.rejects(() => observing, rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
    assert.equal(row().lease_id, grant.leaseId, 'the renewed lease is untouched')
    assert.equal(row().fencing_epoch, grant.fencingEpoch)
  }
  // (2) another observer clears first: the CAS matches nothing; the re-read finds no live holder ->
  //     contention (the caller retries; its retry observes the cleared row).
  {
    const { lock, scope, clock, row, db } = setup()
    await lock.bumpGeneration(scope, { reason: 'small_preview' })
    const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l16c2' })
    clock.advance(TTL + GRACE)
    const gate = kit.deferred()
    const entered = kit.deferred()
    let paused = false
    db.pauses.updateRow = async (args) => {
      if (!paused && args.set && args.set.lease_id === null && args.set.last_interrupted_run_id === 'swl-l16c2') { paused = true; entered.resolve(); await gate.promise }
    }
    const first = lock.observeGeneration(scope)
    await entered.promise
    delete db.pauses.updateRow
    const second = await lock.observeGeneration(scope)
    assert.equal(second.fencingEpoch, grant.fencingEpoch + 1)
    gate.resolve()
    await assert.rejects(() => first, (error) => error.code === PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED && error.details.reason === 'contention')
    assert.equal(row().fencing_epoch, grant.fencingEpoch + 1, 'cleared exactly once')
    const retry = await lock.observeGeneration(scope)
    assert.equal(retry.fencingEpoch, grant.fencingEpoch + 1)
  }
})

// ── L17 (review round 6, S1): the BOUNDED row-lock wait ──────────────────────────────────────────────
// A holder frozen INSIDE its fenced host write transaction holds the lease row FOR SHARE. The takeover, the
// abandoned-lease clears and the release are non-key UPDATEs of that row: each runs in one short db
// transaction that bounds its wait first; SQLSTATE 55P03 is "a holder is writing" (409 WRITE_LOCKED,
// reason holder_in_write), never STORE_FAILED.
function lockNotAvailable() {
  const error = new Error('canceling statement due to lock timeout')
  error.code = '55P03'
  return error
}

// The fake has no row locks, so the bound never fires by itself: 55P03 is injected on the ONE update whose
// SET clears or takes the lease (the bounded statement), leaving every other statement untouched.
function failBoundedUpdateWith55P03(db, predicate) {
  db.faults.updateRow = (args) => (args.set && predicate(args.set) ? lockNotAvailable() : null)
}

test('L17a 55P03 on the takeover / the abandoned clears -> 409 WRITE_LOCKED holder_in_write, the holder named, nothing moved; on release -> logged, the lease kept', async () => {
  const warnings = []
  const logger = { warn: (message, fields) => warnings.push([message, fields]) }
  // (1)–(3) acquire (takeover), bump (abandoned clear), observe (abandoned clear): each queues behind the
  // lapsed holder's in-flight write and gives up at the bound.
  for (const [label, run] of [
    ['acquire', async ({ lock, scope }) => lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17-b' })],
    ['bump', async ({ lock, scope }) => lock.bumpGeneration(scope, { reason: 'small_preview' })],
    ['observe', async ({ lock, scope }) => lock.observeGeneration(scope)],
  ]) {
    const env = setup({ logger })
    const { lock, scope, clock, row, db } = env
    await lock.bumpGeneration(scope, { reason: 'small_preview' })
    const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17-holder' })
    clock.advance(TTL + GRACE) // lapsed: the operation would take over / clear
    const before = row()
    failBoundedUpdateWith55P03(db, (set) => set.fencing_epoch === grant.fencingEpoch + 1)
    await assert.rejects(() => run(env), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, `${label}: code`)
      assert.equal(error.status, 409, `${label}: status`)
      assert.equal(error.details.reason, 'holder_in_write', `${label}: reason`)
      assert.equal(error.details.holderPurpose, 'small_apply', `${label}: the holder is named from the row`)
      assert.equal(error.details.retryAfterMs, lockModule.PROJECT_WRITE_ROW_LOCK_WAIT_MS, `${label}: retry after the bound`)
      assert.equal(error.details.partial, undefined, `${label}: no partial field on a busy refusal`)
      return true
    })
    assert.deepEqual(row(), before, `${label}: nothing moved`)
    delete db.faults.updateRow
  }
  // (4) release: best-effort — returns, warns with the reason, and the lease stays (it expires).
  {
    const { lock, scope, row, db } = setup({ logger })
    const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17-release' })
    const guard = lock.createGuard(grant)
    failBoundedUpdateWith55P03(db, (set) => set.lease_id === null)
    warnings.length = 0
    await guard.release()
    assert.equal(row().lease_id, grant.leaseId, 'release did not land; the lease expires instead')
    assert.equal(warnings.length, 1)
    assert.deepEqual(warnings[0][1], { sqlState: '55P03', reason: 'holder_in_write' })
    delete db.faults.updateRow
  }
})

test('L17b the bounded statements run inside ONE transaction that sets the row-lock wait FIRST; the free-row CASes and the holder CAS stay single statements', async () => {
  const { lock, scope, clock, db } = setup({ rowLockWaitMs: 1234 })
  const log = () => db.log.map(([method, args]) => (method === 'setLocalLockTimeout' ? `setLocalLockTimeout:${args.ms}` : method))
  // free-row CAS (acquire on a free row) and the bump on a free row: no transaction, no bound
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17b' })
  const guard = lock.createGuard(grant)
  await guard.beforeWrite({ index: 0, operation: 'createRecord' })
  await guard.reassert()
  assert.deepEqual(log().filter((m) => m === 'transaction' || m.startsWith('setLocalLockTimeout')), [], 'no bounded statement so far')
  // release: transaction -> setLocalLockTimeout -> updateRow
  db.log.length = 0
  await guard.release()
  assert.deepEqual(log(), ['transaction', 'setLocalLockTimeout:1234', 'updateRow'], 'release is bounded')
  // takeover: read -> transaction -> bound -> update
  await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17b-2' })
  clock.advance(TTL + GRACE)
  db.log.length = 0
  await lock.acquire(scope, { purpose: 'large_apply_chunk', runId: 'swl-l17b-3' })
  assert.deepEqual(log(), ['selectOne', 'transaction', 'setLocalLockTimeout:1234', 'updateRow'], 'the takeover is bounded')
  // abandoned clear by the bump
  clock.advance(TTL + GRACE)
  db.log.length = 0
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  assert.deepEqual(log(), ['selectOne', 'transaction', 'setLocalLockTimeout:1234', 'updateRow'], 'the bump clear is bounded')
  // abandoned clear by the observation
  await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l17b-4' })
  clock.advance(TTL + GRACE)
  db.log.length = 0
  await lock.observeGeneration(scope)
  assert.deepEqual(log(), ['selectOne', 'transaction', 'setLocalLockTimeout:1234', 'updateRow'], 'the observe clear is bounded')
  // the default bound is the pinned constant; a db helper without `transaction` is refused at construction
  const { db: db2, lock: lock2 } = setup()
  await lock2.createGuard(await lock2.acquire(scope, { purpose: 'small_apply' })).release()
  assert.ok(db2.log.some(([m, a]) => m === 'setLocalLockTimeout' && a.ms === lockModule.PROJECT_WRITE_ROW_LOCK_WAIT_MS), 'the default bound is PROJECT_WRITE_ROW_LOCK_WAIT_MS')
  const { transaction, ...withoutTransaction } = kit.createFakeLockDb()
  void transaction
  assert.throws(() => lockModule.createStockPreparationProjectWriteLock({ db: withoutTransaction }), /transaction/)
})

// ── L18 (review round 6, N6): the heartbeat never queues behind the holder's OWN host write ────────────
test('L18 a heartbeat tick during a host write (guard.withHostWrite) is skipped — no CAS, the guard not lost; the next tick renews', async () => {
  const { lock, scope, clock, timers, db } = setup()
  await lock.withProjectWriteLease(scope, { purpose: 'small_apply', runId: 'swl-l18' }, async (guard) => {
    await guard.beforeWrite({ index: 0, operation: 'createRecord' })
    const gate = kit.deferred()
    const entered = kit.deferred()
    const write = guard.withHostWrite(async () => { entered.resolve(); await gate.promise; return 'written' })
    await entered.promise
    const updatesBefore = db.log.filter(([m]) => m === 'updateRow').length
    clock.advance(PROJECT_WRITE_LEASE_HEARTBEAT_MS)
    await timers.fireAll()
    assert.equal(db.log.filter(([m]) => m === 'updateRow').length, updatesBefore, 'L18: no heartbeat CAS while the host write is in flight')
    assert.equal(guard.isLost(), false)
    gate.resolve()
    assert.equal(await write, 'written', 'the bracket returns the host call\'s value')
    clock.advance(PROJECT_WRITE_LEASE_HEARTBEAT_MS)
    await timers.fireAll()
    assert.equal(db.log.filter(([m]) => m === 'updateRow').length, updatesBefore + 1, 'L18: the next tick renews')
    // a host call that throws leaves the bracket closed: the following tick renews
    await assert.rejects(() => guard.withHostWrite(async () => { throw new Error('host refused') }), /host refused/)
    clock.advance(PROJECT_WRITE_LEASE_HEARTBEAT_MS)
    await timers.fireAll()
    assert.equal(db.log.filter(([m]) => m === 'updateRow').length, updatesBefore + 2)
    assert.equal(guard.isLost(), false)
  })
})

// ── L19 (review round 6, N7): the approval bump on an ABSENT row loses its INSERT to an acquire ───────
test('L19 bump with the absent-row expectation ({ null, 0 }): its INSERT loses to an acquire\'s INSERT (23505) -> re-read -> expansion_stale, nothing bumped', async () => {
  const { lock, scope, row, db } = setup()
  const other = kit.createInMemoryProjectWriteLock({ db }).lock
  const observed = await lock.observeGeneration(scope)
  assert.equal(observed.present, false)
  const expectation = lockModule.writeObservationFromGeneration(observed)
  assert.deepEqual({ ...expectation }, { writeScope: scope, generationToken: null, fencingEpoch: 0 })
  // Freeze the bump's INSERT; an apply acquires the sheet meanwhile (its INSERT lands first).
  let raced = false
  db.pauses.insertOne = async (args) => {
    if (!raced && args.row && args.row.generation_reason === 'large_approval') {
      raced = true
      delete db.pauses.insertOne
      await other.acquire(scope, { purpose: 'small_apply', runId: 'swl-l19-apply' })
    }
  }
  await assert.rejects(
    () => lock.bumpGeneration(scope, { reason: 'large_approval', expect: { generationToken: expectation.generationToken, fencingEpoch: expectation.fencingEpoch } }),
    (error) => error.code === PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED && error.status === 409 && error.details.reason === 'expansion_stale' && error.details.partial === false,
  )
  const inserts = db.log.filter(([m, a]) => m === 'insertOne' && a.row.generation_reason === 'large_approval')
  assert.equal(inserts.length, 1, 'the bump inserted once and did not retry the INSERT')
  assert.equal(row().generation, 0, 'nothing bumped: the row is the acquire\'s')
  assert.equal(row().lease_run_id, 'swl-l19-apply')
  assert.equal(row().generation_reason, null)
})

// ── L20 (batch-refresh step 4 PR-4, design §8.1 / O-17 / F-2): THE IN-TRANSACTION BUMP ─────────────────
// `bumpGenerationWithin(trx, scope, { reason, tenantId })` mirrors every branch of `bumpGeneration` on the
// caller's transaction handle: every statement runs on the handle (never in autocommit), the row-lock wait is
// bounded FIRST, and every refusal is a throw that rolls the caller back.

// Run the bump the way the continuation store does: inside the fake db's transaction, on its handle.
const bumpWithin = (env, reason = 'continuation_confirm', tenantId = 'tenant_swl_l20') => env.db.transaction((trx) => env.lock.bumpGenerationWithin(trx, env.scope, { reason, tenantId }))

test('L20a free row: +1, a fresh token, an INTEGER fencingEpoch (O-17), the reason and tenant recorded; every statement on the transaction handle, the bound set first', async () => {
  const env = setup({ rowLockWaitMs: 2345 })
  const { lock, scope, row, db } = env
  const first = await lock.bumpGeneration(scope, { reason: 'small_preview' })
  db.log.length = 0
  const bumped = await bumpWithin(env, 'continuation_confirm')
  assert.deepEqual(db.log.map(([m, a]) => (m === 'setLocalLockTimeout' ? `setLocalLockTimeout:${a.ms}` : m)), ['transaction', 'setLocalLockTimeout:2345', 'selectOne', 'updateRow'], 'bound first, then the read, then ONE CAS — all on the handle')
  assert.equal(bumped.scopeKey, scope)
  assert.equal(bumped.generation, first.generation + 1)
  assert.notEqual(bumped.generationToken, first.generationToken)
  assert.ok(Number.isInteger(bumped.fencingEpoch), 'fencingEpoch is an integer')
  assert.equal(bumped.fencingEpoch, row().fencing_epoch)
  assert.equal(row().generation_token, bumped.generationToken)
  assert.equal(row().generation_reason, 'continuation_confirm')
  assert.equal(row().tenant_id, 'tenant_swl_l20')
  const ended = await bumpWithin(env, 'continuation_end')
  assert.equal(ended.generation, bumped.generation + 1)
  assert.equal(row().generation_reason, 'continuation_end')
  assert.equal((await lock.readState(scope)).generationReason, 'continuation_end', 'readState admits the new reasons')
  // L20i (step 5 PR-8): `change_plan_confirm` is accepted by the in-transaction bump and admitted by readState.
  const planned = await bumpWithin(env, 'change_plan_confirm')
  assert.equal(planned.generation, ended.generation + 1)
  assert.equal(row().generation_reason, 'change_plan_confirm')
  assert.equal((await lock.readState(scope)).generationReason, 'change_plan_confirm')
  // The default bound is the pinned constant.
  const env2 = setup()
  await bumpWithin(env2)
  assert.ok(env2.db.log.some(([m, a]) => m === 'setLocalLockTimeout' && a.ms === lockModule.PROJECT_WRITE_ROW_LOCK_WAIT_MS))
})

test('L20b absent row: INSERT generation 1 / epoch 0 with the reason; a 23505 on that INSERT (another session created the row) is 409 contention, never busy and never a retry', async () => {
  const env = setup()
  const { scope, row, db } = env
  const bumped = await bumpWithin(env)
  assert.deepEqual({ generation: bumped.generation, fencingEpoch: bumped.fencingEpoch }, { generation: 1, fencingEpoch: 0 })
  assert.equal(row().generation_reason, 'continuation_confirm')
  assert.equal(row().lease_id, null)
  // A second session's INSERT wins the race: ours is 23505 inside the transaction.
  const fresh = setup()
  fresh.db.faults.insertOne = kit.uniqueViolation()
  await assert.rejects(() => bumpWithin(fresh), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.status, 409)
    assert.equal(error.details.reason, 'contention')
    return true
  })
  assert.equal(fresh.db.log.filter(([m]) => m === 'insertOne').length, 1, 'one INSERT, no retry inside the transaction')
  assert.equal(fresh.row(), null, 'nothing written by the loser')
  void scope
  void db
})

test('L20c a LIVE lease (grace included): 409 WRITE_LOCKED, the holder named, no statement after the read, nothing moved', async () => {
  const env = setup()
  const { lock, scope, row, clock, db } = env
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l20c' })
  const before = row()
  for (const advance of [0, TTL + GRACE - 1]) {
    clock.advance(advance)
    db.log.length = 0
    await assert.rejects(() => bumpWithin(env), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
      assert.equal(error.status, 409)
      assert.equal(error.details.holderPurpose, 'small_apply')
      assert.equal(error.details.reason, undefined, 'a live holder is a writer, not contention')
      return true
    })
    assert.deepEqual(db.log.map(([m]) => m), ['transaction', 'setLocalLockTimeout', 'selectOne'], 'refused after the read, before any write')
    assert.deepEqual(row(), before, 'nothing moved')
  }
})

test('L20d an ABANDONED lease (beyond expiry + grace): the pinned clear-and-bump CAS — lease columns NULL, epoch + 1, the interruption recorded, generation + 1 — and the stalled holder can no longer write', async () => {
  const env = setup()
  const { lock, scope, row, clock } = env
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'carry_confirm', runId: 'swl-l20d-holder' })
  clock.advance(TTL + GRACE)
  const bumped = await bumpWithin(env, 'continuation_confirm')
  const after = row()
  assert.equal(bumped.generation, 2)
  assert.equal(bumped.fencingEpoch, grant.fencingEpoch + 1)
  assert.equal(after.lease_id, null)
  assert.equal(after.lease_expires_at, null)
  assert.equal(after.lease_purpose, null)
  assert.equal(after.fencing_epoch, grant.fencingEpoch + 1)
  assert.equal(after.last_interrupted_purpose, 'carry_confirm')
  assert.equal(after.last_interrupted_run_id, 'swl-l20d-holder')
  assert.equal(typeof after.last_interrupted_at, 'string')
  assert.equal(after.generation_reason, 'continuation_confirm')
  const guard = lock.createGuard(grant)
  await assert.rejects(() => guard.beforeWrite(), rejectsWith(PROJECT_WRITE_ERROR_CODES.LEASE_LOST, 409))
  // The CAS is pinned to the observed seq: a holder that renewed between the read and the CAS keeps its lease.
  const env2 = setup()
  await env2.lock.bumpGeneration(env2.scope, { reason: 'small_preview' })
  const grant2 = await env2.lock.acquire(env2.scope, { purpose: 'small_apply', runId: 'swl-l20d-renewer' })
  env2.clock.advance(TTL + GRACE)
  const guard2 = env2.lock.createGuard(grant2)
  env2.db.pauses.updateRow = async (args) => {
    if (args.set && args.set.fencing_epoch === grant2.fencingEpoch + 1) {
      delete env2.db.pauses.updateRow
      await guard2.heartbeat()
    }
  }
  await assert.rejects(() => bumpWithin(env2), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.equal(env2.row().lease_id, grant2.leaseId, 'the renewed holder keeps its lease')
  assert.equal(env2.row().generation, 1, 'nothing bumped')
})

test('L20e 55P03 on the abandoned clear (the stalled holder\'s fenced write is in flight): 409 WRITE_LOCKED holder_in_write within the bound, nothing moved', async () => {
  const env = setup({ rowLockWaitMs: 1500 })
  const { lock, scope, row, clock, db } = env
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const grant = await lock.acquire(scope, { purpose: 'small_apply', runId: 'swl-l20e-holder' })
  clock.advance(TTL + GRACE)
  const before = row()
  failBoundedUpdateWith55P03(db, (set) => set.fencing_epoch === grant.fencingEpoch + 1)
  await assert.rejects(() => bumpWithin(env), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.status, 409)
    assert.equal(error.details.reason, 'holder_in_write')
    assert.equal(error.details.holderPurpose, 'small_apply')
    assert.equal(error.details.retryAfterMs, 1500)
    return true
  })
  assert.deepEqual(row(), before, 'nothing moved')
  delete db.faults.updateRow
})

test('L20e a decision never queues behind a pinned, expired lease', async () => {
  const env = setup()
  await env.lock.acquire(env.scope, { purpose: 'project_lifecycle', runId: 'expired' })
  env.clock.advance(TTL + GRACE)
  const before = env.row()
  env.db.faults.selectOneForUpdate = ({ options }) => options.nowait === true ? lockNotAvailable() : null
  await assert.rejects(() => bumpWithin(env), rejectsWith(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.deepEqual(env.row(), before)
})

test('L20f a CAS that matches nothing is re-read ONCE on the handle: a holder that took the sheet meanwhile is named (WRITE_LOCKED), anything else is contention — never a second CAS', async () => {
  // (1) free-row CAS lost to an acquire that landed between the read and the CAS -> WRITE_LOCKED, the holder named.
  const env = setup()
  const { lock, scope, row, db } = env
  await lock.bumpGeneration(scope, { reason: 'small_preview' })
  const other = kit.createInMemoryProjectWriteLock({ db, clock: env.clock }).lock
  let raced = false
  db.pauses.updateRow = async (args) => {
    if (!raced && args.where && args.where.lease_id === null) {
      raced = true
      delete db.pauses.updateRow
      await other.acquire(scope, { purpose: 'small_apply', runId: 'swl-l20f-apply' })
    }
  }
  await assert.rejects(() => bumpWithin(env), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.details.holderPurpose, 'small_apply')
    assert.equal(error.details.reason, undefined)
    return true
  })
  assert.equal(db.log.filter(([m]) => m === 'updateRow').length, 2, 'the bump\'s one CAS plus the acquire\'s')
  assert.equal(row().generation, 1, 'nothing bumped')
  assert.equal(row().lease_run_id, 'swl-l20f-apply')
  // (2) free-row CAS lost to a concurrent bump (token moved, no holder) -> contention.
  const env2 = setup()
  await env2.lock.bumpGeneration(env2.scope, { reason: 'small_preview' })
  const other2 = kit.createInMemoryProjectWriteLock({ db: env2.db, clock: env2.clock }).lock
  let raced2 = false
  env2.db.pauses.updateRow = async (args) => {
    if (!raced2 && args.set && args.set.generation_reason === 'continuation_end') {
      raced2 = true
      delete env2.db.pauses.updateRow
      await other2.bumpGeneration(env2.scope, { reason: 'small_preview' })
    }
  }
  await assert.rejects(() => bumpWithin(env2, 'continuation_end'), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED)
    assert.equal(error.details.reason, 'contention')
    return true
  })
  assert.equal(env2.row().generation, 2, 'only the other bump landed')
  assert.equal(env2.row().generation_reason, 'small_preview')
})

test('L20g an unknown reason, a missing handle and a blank scope are refused before any statement; bumpGeneration itself is unchanged by the new reasons', async () => {
  const env = setup()
  const { lock, scope, db } = env
  db.log.length = 0
  await assert.rejects(() => env.db.transaction((trx) => lock.bumpGenerationWithin(trx, scope, { reason: 'made_up' })), rejectsWith(PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 500))
  await assert.rejects(() => lock.bumpGenerationWithin({ selectOne() {} }, scope, { reason: 'continuation_confirm' }), (error) => error.code === PROJECT_WRITE_ERROR_CODES.UNAVAILABLE && error.details.reason === 'transaction_handle')
  await assert.rejects(() => lock.bumpGenerationWithin(db, scope, { reason: 'continuation_confirm' }), (error) => error.code === PROJECT_WRITE_ERROR_CODES.UNAVAILABLE && error.details.reason === 'transaction_handle', 'the autocommit helper is not a transaction handle')
  await assert.rejects(() => env.db.transaction((trx) => lock.bumpGenerationWithin(trx, '', { reason: 'continuation_confirm' })), rejectsWith(PROJECT_WRITE_ERROR_CODES.GUARD_SCOPE_MISMATCH, 500))
  assert.deepEqual(db.log.filter(([m]) => ['selectOne', 'insertOne', 'updateRow'].includes(m)), [], 'no statement')
  // The autocommit bump accepts the new reasons too (readState filters by the same closed list).
  const bumped = await lock.bumpGeneration(scope, { reason: 'continuation_end' })
  assert.equal(bumped.generation, 1)
  assert.equal((await lock.readState(scope)).generationReason, 'continuation_end')
})

test('L20h a store failure inside the bump is 503 STORE_FAILED (bump, partial:false) — the SET LOCAL, the read and the CAS each', async () => {
  for (const method of ['setLocalLockTimeout', 'selectOne', 'updateRow']) {
    const env = setup()
    await env.lock.bumpGeneration(env.scope, { reason: 'small_preview' })
    env.db.faults[method] = Object.assign(new Error('synthetic'), { code: '08006' })
    await assert.rejects(() => bumpWithin(env), (error) => {
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED, method)
      assert.equal(error.status, 503, method)
      assert.deepEqual(error.details, { operation: 'bump', sqlState: '08006', partial: false }, method)
      return true
    })
    assert.equal(env.row().generation, 1, `${method}: nothing moved`)
  }
})

async function main() {
  await require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('project write lease', tests)
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-project-write-lock.test.cjs', main)
