import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import type { PinnedServer } from '../utils/pinned-server'
import { mountProjectPullHttp } from './stock-preparation-project-delete-delivery-realdb.cases'
import type { ProjectDeleteTestStack } from './stock-preparation-project-delete-realdb.cases'

type Scope = { actor: string; projectNo: string; tenantId: string }

export async function exerciseSharedTrashCleanup(pinned: PinnedServer, fixture: ProjectDeleteTestStack, scope: Scope, other: Scope) {
  await fixture.admitAdmins(scope.tenantId)
  const foreignRows = await fixture.shared(other)
  const { del, post, prefix, source, runSchedule, pullResponses, target } = await mountProjectPullHttp(pinned, fixture, scope)
  const { sheetId, fieldIdMap: fields } = target
  const q = (sql: string, values: unknown[]) => poolManager.get().query(sql, values)
  const flag = 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED'
  const previous = process.env[flag]
  delete process.env[flag]
  try {
    expect(await fixture.registry.get(scope)).toBeFalsy()
    const manual = await fixture.records.createRecord({ sheetId, data: { [fields.projectNo]: scope.projectNo } })
    const sibling = await fixture.records.createRecord({ sheetId, data: { [fields.projectNo]: 'sibling' } })
    const siblingTrash = await fixture.records.createRecord({ sheetId, data: { [fields.projectNo]: 'sibling' } })
    await del('/api/multitable/records/' + siblingTrash.id).expect(200)

    // Retained snapshots from older deployments can carry a PLM key. Current managed templates
    // protect live PLM rows from ordinary DELETE, so seed only the existing historical snapshot.
    const legacyId = 'legacy-' + randomUUID()
    await q('INSERT INTO meta_records_trash (sheet_id, record_id, data) VALUES ($1,$2,$3)', [sheetId, legacyId, {
      [fields.projectNo]: scope.projectNo,
      [fields.idempotencyKey]: JSON.stringify({ projectNo: scope.projectNo, componentSourceId: 'SYN-OLD' }),
    }])
    await del('/api/multitable/records/' + manual.id).expect(200)
    expect(await fixture.records.queryRecords({ sheetId, filters: { [fields.projectNo]: scope.projectNo } })).toEqual([])
    const ownTrash = () => q('SELECT record_id FROM meta_records_trash WHERE sheet_id=$1 AND record_id=ANY($2::text[]) ORDER BY record_id',
      [sheetId, [legacyId, manual.id]])
    expect((await ownTrash()).rows.map(row => row.record_id)).toEqual([legacyId, manual.id].sort())
    const controlIds = [sibling.id, ...foreignRows.map(row => row.recordId)]
    const controls = async () => ({
      records: (await q('SELECT * FROM meta_records WHERE id=ANY($1::text[]) ORDER BY id', [controlIds])).rows,
      trash: (await q('SELECT * FROM meta_records_trash WHERE sheet_id=$1 AND record_id=$2', [sheetId, siblingTrash.id])).rows,
    })
    const baseline = await controls()
    expect(baseline.records).toHaveLength(controlIds.length)
    expect(baseline.trash).toHaveLength(1)

    const preview = (await post(prefix + '/delete/preview').send({}).expect(200)).body.data
    expect(preview.counts).toMatchObject({ trashRows: 2, sharedPullRows: 0, projectRows: 0, projectTargets: 0, dedicatedSheets: 0 })
    expect(preview.tables).toContainEqual(expect.objectContaining({ sheetId, kind: 'shared' }))
    const deleted = (await post(prefix + '/delete/confirm').send({ challengeId: preview.challengeId, code: preview.verificationCode }).expect(200)).body.data
    expect(deleted.counts).toEqual(preview.counts)
    expect((await ownTrash()).rows).toEqual([])
    const projectId = scope.tenantId + ':integration-core'
    expect(await fixture.provisioning.findObjectSheet({ projectId, objectId: target.objectId })).toMatchObject({ id: sheetId })
    expect(await runSchedule()).toMatchObject({ dryRunHttpStatus: 409, action: 'skipped_project_sheet_absent' })
    expect(pullResponses).toEqual([{ path: 'dry-run', status: 409, code: 'STOCK_PREPARATION_PROJECT_ABSENT' }])
    expect(source.calls).toHaveLength(0)
    expect(await controls()).toEqual(baseline)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    await q('DELETE FROM meta_records_trash WHERE sheet_id=$1', [sheetId])
  }
}
