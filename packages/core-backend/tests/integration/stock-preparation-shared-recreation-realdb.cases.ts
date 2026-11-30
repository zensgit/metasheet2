import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import type { PinnedServer } from '../utils/pinned-server'
import { mountProjectPullHttp } from './stock-preparation-project-delete-delivery-realdb.cases'
import type { ProjectDeleteTestStack } from './stock-preparation-project-delete-realdb.cases'

type Scope = { actor: string; projectNo: string; tenantId: string }

export async function exerciseSharedRecreation(pinned: PinnedServer, f: ProjectDeleteTestStack, scope: Scope, other: Scope, pullOperator: string) {
  await f.admitAdmins(scope.tenantId)
  const foreignRows = await f.shared(other)
  const http = await mountProjectPullHttp(pinned, f, scope, { foreignTenant: other.tenantId, pullOperator })
  const { post, get, runSchedule, source, prefix, tableAction } = http
  const { sheetId, fieldIdMap: fields } = http.target
  const state = prefix + '/shared-recreation'
  const parameters = { projectNo: scope.projectNo }
  const rows = () => f.records.queryRecords({ sheetId, filters: { [fields.projectNo]: scope.projectNo } })
  const sibling = await f.records.createRecord({ sheetId, data: {
    [fields.projectNo]: 'shared-control', [fields.notes]: 'untouched sibling',
  } })
  const controlIds = [sibling.id, ...foreignRows.map(row => row.recordId)]
  const controls = async () => (await poolManager.get().query(
    'SELECT * FROM meta_records WHERE id = ANY($1::text[]) ORDER BY id', [controlIds],
  )).rows
  const baseline = await controls()
  expect(baseline).toHaveLength(controlIds.length)

  const remove = async () => {
    const preview = (await post(prefix + '/delete/preview').send({}).expect(200)).body.data
    const confirmation = { challengeId: preview.challengeId, code: preview.verificationCode }
    const receipt = (await post(prefix + '/delete/confirm').send(confirmation).expect(200)).body.data
    return { preview, confirmation, deletionId: receipt.auditId as string }
  }
  const held = async (expectedRowIds: string[] = []) => {
    const reads = source.calls.length
    const requests = http.pullResponses.length
    expect(await runSchedule()).toMatchObject({ dryRunHttpStatus: 409, action: 'skipped_project_sheet_absent' })
    expect(http.pullResponses.slice(requests)).toEqual([{ path: 'dry-run', status: 409, code: 'STOCK_PREPARATION_PROJECT_ABSENT' }])
    expect(source.calls).toHaveLength(reads)
    expect((await rows()).map(row => row.id)).toEqual(expectedRowIds)
  }
  const recreationMarks = async (deletionId: string) => (await poolManager.get().query(`SELECT actor, subject_id FROM integration_stock_prep_audit
    WHERE tenant_id = $1 AND project_id = $2 AND action = 'project_target_create' AND mode = 'shared_recreated' AND subject_id = $3`,
  [scope.tenantId, scope.projectNo, deletionId])).rows
  const flag = 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED'
  const original = process.env[flag]
  delete process.env[flag]
  try {
    expect(await f.registry.get(scope)).toBeFalsy()
    expect((await get(state).expect(200)).body.data).toMatchObject({ ...parameters, status: 'ready', deletionId: null })
    expect(await runSchedule()).toMatchObject({ action: 'applied' })
    const originalRows = await rows()
    expect(originalRows).toHaveLength(1)
    const manual = await f.records.createRecord({ sheetId, data: {
      [fields.projectNo]: scope.projectNo, [fields.componentCode]: 'SYN-MANUAL', [fields.notes]: 'old manual contents',
    } })
    await f.records.patchRecord({ sheetId, recordId: manual.id, changes: { [fields.idempotencyKey]: 'manual:v1:' + manual.id } })
    const dry = (await post(tableAction + '/dry-run').send({ parameters }).expect(200)).body.data
    const oldToken = { dryRunToken: dry.dryRunToken, dryRunRevision: dry.revision }
    expect(oldToken.dryRunToken).toBeTruthy()
    // A previous deletion was committed before the database clock moved back.
    const previousId = randomUUID()
    await poolManager.get().query(`INSERT INTO integration_stock_prep_audit
      (id, tenant_id, project_id, action, mode, subject_id, actor, detail, created_at)
      VALUES ($1,$2,$3,'project_delete','confirmed',$4,$5,'{"counts":{}}'::jsonb,clock_timestamp() + interval '1 day')`,
    [previousId, scope.tenantId, scope.projectNo, randomUUID(), scope.actor])
    const first = await remove()
    expect(first.preview.counts).toMatchObject({ sharedPullRows: 2, dedicatedSheets: 0 })
    const generation = { deletionId: first.deletionId }
    const identity = { ...parameters, tenantId: scope.tenantId }
    expect((await get(state, http.puller).expect(200)).body.data).toEqual({ ...identity, status: 'deleted', ...generation })
    const reads = source.calls.length
    await held()
    await post(state, http.reader).send(generation).expect(403)
    const membership = 'UPDATE user_orgs SET is_active=$3 WHERE user_id=$1 AND org_id=$2'
    await poolManager.get().query(membership, [pullOperator, scope.tenantId, false])
    try {
      await post(state, http.puller).send(generation).expect(403)
    } finally {
      await poolManager.get().query(membership, [pullOperator, scope.tenantId, true])
    }
    await get(state).query({ tenantId: other.tenantId }).expect(403)
    await post(state).query({ tenantId: other.tenantId }).send(generation).expect(403)
    const wrongTenant = await post(state, http.foreign).send(generation).expect(409)
    expect(wrongTenant.body.error.code).toBe('STOCK_PREPARATION_PROJECT_RECREATE_STALE')
    const stale = await post(state).send({ deletionId: previousId }).expect(409)
    expect(stale.body.error.code).toBe('STOCK_PREPARATION_PROJECT_RECREATE_STALE')
    await poolManager.get().transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(6991, hashtext($1))', [JSON.stringify([scope.tenantId, scope.projectNo])])
      const busy = await post(state).send(generation).expect(409)
      expect(busy.body.error.code).toBe('STOCK_PREPARATION_PROJECT_DELETE_BUSY')
    })
    await held()

    const ready = { ...identity, status: 'ready', ...generation }
    const attempts = await Promise.all([post(state, http.puller).send(generation), post(state, http.puller).send(generation)])
    expect(attempts.filter(r => r.status === 200).length).toBeGreaterThan(0)
    for (const response of attempts) {
      if (response.status === 200) expect(response.body.data).toEqual(ready)
      else expect([response.status, response.body.error.code]).toEqual([409, 'STOCK_PREPARATION_PROJECT_DELETE_BUSY'])
    }
    expect((await post(state).send(generation).expect(200)).body.data).toEqual(ready)
    expect((await get(state).expect(200)).body.data).toEqual(ready)
    expect(await recreationMarks(first.deletionId)).toEqual([{ actor: pullOperator, subject_id: first.deletionId }])
    const oldApply = await post(tableAction + '/apply').send({ parameters, confirm: oldToken }).expect(409)
    expect(oldApply.body.error.code).toBe('TABLE_ACTION_DRY_RUN_TOKEN_INVALID')
    const oldDelete = await post(prefix + '/delete/confirm').send(first.confirmation).expect(409)
    expect(oldDelete.body.error.code).toBe('STOCK_PREPARATION_PROJECT_DELETE_CHALLENGE_INVALID')
    expect(source.calls).toHaveLength(reads)
    expect(await rows()).toEqual([])

    // An operator can delete again before the first re-pull. The earlier permission to pull
    // belongs to the earlier deletion, including if an old browser resubmits that permission.
    const second = await remove()
    expect(second.preview.counts).toMatchObject({ sharedPullRows: 0, dedicatedSheets: 0 })
    expect(second.deletionId).not.toBe(first.deletionId)
    expect((await get(state).expect(200)).body.data).toEqual({ ...identity, status: 'deleted', deletionId: second.deletionId })
    const replay = await post(state).send(generation).expect(409)
    expect(replay.body.error.code).toBe('STOCK_PREPARATION_PROJECT_RECREATE_STALE')
    await held()
    await post(state, http.puller).send({ deletionId: second.deletionId }).expect(200)
    const fresh = (await post(tableAction + '/dry-run', http.puller).send({ parameters }).expect(200)).body.data
    expect(fresh.canApply).toBe(true)
    expect(fresh.dryRunToken).toBeTruthy()
    expect(fresh.dryRunToken).not.toBe(oldToken.dryRunToken)
    expect(await rows()).toEqual([])
    const result = (await post(tableAction + '/apply', http.puller).send({
      parameters, confirm: { dryRunToken: fresh.dryRunToken, dryRunRevision: fresh.revision },
    }).expect(200)).body.data
    expect(result.apply).toMatchObject({ ok: true, written: 1, counts: { created: 1, failed: 0 } })
    const repulled = await rows()
    expect(repulled).toHaveLength(1)
    expect(repulled[0].data[fields.componentCode]).toBe('SYN-0001')
    expect([originalRows[0].id, manual.id]).not.toContain(repulled[0].id)

    const last = await remove()
    expect(last.preview.counts.sharedPullRows).toBe(1)
    await held()
    // A normal grid edit after cleanup can reuse the number before anyone reopens the project.
    const edit = await post('/api/multitable/records', http.editor).send({ sheetId, data: {
      [fields.projectNo]: scope.projectNo, [fields.idempotencyKey]: 'manual:v1:new-entry',
      [fields.componentSourceId]: 'SYN-NEW-MANUAL', [fields.path]: 'manual', [fields.totalQuantity]: 1,
      [fields.active]: true, [fields.notes]: 'entered after cleanup',
    } }).expect(200)
    const editedId = edit.body.data.record.id
    const current = { deletionId: last.deletionId }
    await post(state, http.editor).send(current).expect(403)
    await held([editedId])
    expect((await get(state, http.puller).expect(200)).body.data).toEqual({ ...identity, status: 'deleted', ...current })
    expect(await recreationMarks(last.deletionId)).toEqual([])
    const readsBeforeRecreation = source.calls.length
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await post(state, http.puller).send(current).expect(200)).body.data).toEqual({ ...identity, status: 'ready', ...current })
    }
    expect(await recreationMarks(last.deletionId)).toEqual([{ actor: pullOperator, subject_id: last.deletionId }])
    expect(source.calls).toHaveLength(readsBeforeRecreation)
    const requests = http.pullResponses.length
    expect(await runSchedule()).toMatchObject({ action: 'applied', dryRunHttpStatus: 200, applyHttpStatus: 200 })
    expect(http.pullResponses.slice(requests).map(r => r.path)).toEqual(['dry-run', 'apply'])
    expect(source.calls.length).toBeGreaterThan(readsBeforeRecreation)
    const rebuilt = await rows()
    expect(rebuilt).toHaveLength(2)
    expect(rebuilt.find(row => row.id === editedId)?.data[fields.notes]).toBe('entered after cleanup')
    const imported = rebuilt.find(row => row.data[fields.componentCode] === 'SYN-0001')
    expect(imported).toBeDefined()
    expect([originalRows[0].id, manual.id, repulled[0].id, editedId]).not.toContain(imported?.id)
    expect(await f.registry.get(scope)).toBeFalsy()
    expect(await controls()).toEqual(baseline)
    expect((await get(state, http.foreign).expect(200)).body.data).toMatchObject({ ...parameters, status: 'ready', deletionId: null })
  } finally {
    if (original === undefined) delete process.env[flag]
    else process.env[flag] = original
  }
}
