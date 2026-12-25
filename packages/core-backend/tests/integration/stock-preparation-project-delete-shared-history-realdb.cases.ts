import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import type { ProjectDeleteTestStack } from './stock-preparation-project-delete-realdb.cases'

const require = createRequire(import.meta.url)
const { ensureStockPreparationSandboxTarget } = require('../../../../plugins/plugin-integration-core/lib/stock-preparation-target-provisioning.cjs')
const { wasProjectDeletedSince } = require('../../../../plugins/plugin-integration-core/lib/stock-preparation-project-delete.cjs')
const q = (sql: string, values: unknown[] = []) => poolManager.get().query(sql, values)
const ambiguous = { status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS' }
type Scope = { tenantId: string; projectNo: string; actor: string }

/** Shared sheets keep each record's snapshots after both the row and its recycle-bin copy are gone. */
export function registerProjectDeleteSharedHistoryCases(getFixture: () => ProjectDeleteTestStack, newScope: (name: string) => Scope) {
  describe('history on shared sheets', () => {
    // Off is the shipped default: a plugin delete then leaves a revision and no recycle-bin row.
    const trashFlag = 'MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED'
    let previous: string | undefined
    beforeEach(() => { previous = process.env[trashFlag]; delete process.env[trashFlag] })
    afterEach(() => { if (previous === undefined) delete process.env[trashFlag]; else process.env[trashFlag] = previous })

    const revisions = async (sheetId: string, ids: string[]) => (await q(
      'SELECT * FROM meta_record_revisions WHERE sheet_id=$1 AND record_id=ANY($2::text[]) ORDER BY id', [sheetId, ids])).rows

    async function sharedPull(name: string) {
      const fixture = getFixture()
      const scope = newScope(name)
      await fixture.admitAdmins(scope.tenantId)
      const objectId = 'plm_stock_preparation_sandbox_shared_history'
      const projectId = scope.tenantId + ':integration-core'
      const { target } = await ensureStockPreparationSandboxTarget({ context: fixture.context, projectId, objectId, permission: 'admin' })
      const sheetId: string = target.sheetId
      const field = (key: string) => fixture.provisioning.getFieldId(projectId, objectId, key)
      const bound = { ...scope, boundTarget: { sheetId, objectId, keyField: 'idempotencyKey',
        fieldIdMap: { projectNo: field('projectNo'), idempotencyKey: field('idempotencyKey') } } }
      const row = async (projectNo: string) => (await fixture.records.createRecord({ sheetId, data: {
        [field('projectNo')]: projectNo, [field('notes')]: 'synthetic note of ' + projectNo,
      } })).id
      const move = (recordId: string, projectNo: string) => fixture.records.patchRecord({ sheetId, recordId, changes: { [field('projectNo')]: projectNo } })
      return { fixture, scope, bound, sheetId, row, move }
    }

    test('a hard-deleted shared pull row keeps no snapshot after the project is deleted', async () => {
      const { fixture, scope, bound, sheetId, row } = await sharedPull('history-only')
      const mine = await row(scope.projectNo)
      const neighbor = await row('CONTROL')
      const neighborGone = await row('CONTROL')
      for (const recordId of [mine, neighborGone]) await fixture.records.deleteRecord({ sheetId, recordId })
      expect((await q('SELECT 1 FROM meta_records_trash WHERE sheet_id=$1', [sheetId])).rows).toEqual([])
      const left = await revisions(sheetId, [mine])
      expect(left.map(entry => entry.action).sort()).toEqual(['create', 'delete'])
      expect(JSON.stringify(left)).toContain('synthetic note of ' + scope.projectNo)
      const kept = await revisions(sheetId, [neighbor, neighborGone])
      expect(kept).toHaveLength(3)

      const preview = await fixture.service.preview(bound)
      expect(preview.counts).toMatchObject({ sharedPullRows: 0, trashRows: 0, sheetDependencies: 2 })
      expect(preview.tables).toEqual([{ sheetId, kind: 'shared', name: expect.any(String), rowCount: 0 }])
      const result = await fixture.service.confirm({ ...bound, challengeId: preview.challengeId, verificationCode: preview.verificationCode })
      expect(result.counts).toEqual(preview.counts)
      expect(await revisions(sheetId, [mine])).toEqual([])
      expect(await revisions(sheetId, [neighbor, neighborGone])).toEqual(kept)
      await expect(fixture.service.preview(bound)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_ABSENT' })

      // The committed receipt also refuses an operation that began before it, and only such an operation.
      const since = (offset: number) => wasProjectDeletedSince(fixture.context.api.database, { ...scope, since: new Date(Date.now() + offset).toISOString() })
      expect(await since(-60_000)).toBe(true)
      expect(await since(60_000)).toBe(false)
      expect(await wasProjectDeletedSince(fixture.context.api.database, { ...scope, projectNo: 'CONTROL', since: new Date(0).toISOString() })).toBe(false)
    }, 60000)

    test.each(['before preview', 'before confirmation'])('a row that changed projects blocks deleting either project %s', async when => {
      const { fixture, scope, bound, sheetId, row, move } = await sharedPull('history-moved')
      const other = { ...bound, projectNo: 'OTHER' }
      const stays = [await row(scope.projectNo), await row(other.projectNo)]
      const moved = await row(other.projectNo)
      // Both succeed while each row has one owner, so a later refusal can only come from history.
      const plans = [await fixture.service.preview(bound), await fixture.service.preview(other)]
      const early = when === 'before confirmation' ? plans : null
      await move(moved, scope.projectNo)
      const all = [...stays, moved]
      const state = async () => [await revisions(sheetId, all), (await q('SELECT * FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheetId])).rows]
      const before = await state()
      // Current owner: its cleanup would erase OTHER's past. Former owner: its past would survive.
      for (const [index, target] of [bound, other].entries()) {
        if (early) await expect(fixture.service.confirm({ ...target, ...early[index] })).rejects.toMatchObject(ambiguous)
        await expect(fixture.service.preview(target)).rejects.toMatchObject(ambiguous)
      }
      expect(await state()).toEqual(before)
      expect((await q("SELECT id FROM integration_stock_prep_audit WHERE tenant_id=$1 AND action='project_delete'", [scope.tenantId])).rows).toEqual([])
      // Hard-deleting the moved row does not make its mixed history anyone's.
      await fixture.records.deleteRecord({ sheetId, recordId: moved })
      for (const target of [bound, other]) await expect(fixture.service.preview(target)).rejects.toMatchObject(ambiguous)
    }, 60000)

    test('a past ledger whose internal id another project reused cannot reach that project', async () => {
      const fixture = getFixture()
      const scope = newScope('history-reused')
      const rows = await fixture.shared(scope)
      const { sheetId, recordId } = rows.find(entry => entry.kind === 'project')!
      const projectId = scope.tenantId + ':integration-core'
      const field = (key: string) => fixture.provisioning.getFieldId(projectId, 'plm_stock_preparation_project', key)
      const reused = await fixture.records.createRecord({ sheetId, data: {
        [field('sourceProjectNo')]: 'FORMER', [field('projectId')]: 'project-' + scope.projectNo,
      } })
      for (const id of [reused.id, recordId]) await fixture.records.deleteRecord({ sheetId, recordId: id })
      const remaining = rows.filter(entry => entry.recordId !== recordId).map(entry => entry.recordId)
      const live = async () => (await q('SELECT * FROM meta_records WHERE id=ANY($1::text[]) ORDER BY id', [remaining])).rows
      const before = await live()
      expect(before).toHaveLength(remaining.length)
      for (const projectNo of ['FORMER', scope.projectNo]) await expect(fixture.service.preview({ ...scope, projectNo })).rejects.toMatchObject(ambiguous)
      expect(await live()).toEqual(before)
    }, 60000)

    test('hard-deleted ledger and batch rows still lead cleanup to the rows and history below them', async () => {
      const fixture = getFixture()
      const scope = newScope('history-ledger')
      const control = { ...scope, projectNo: 'CONTROL' }
      const mine = await fixture.shared(scope)
      const other = await fixture.shared(control)
      for (const kind of ['project', 'bom_snapshot_batch', 'line']) {
        const { sheetId, recordId } = mine.find(entry => entry.kind === kind)!
        await fixture.records.deleteRecord({ sheetId, recordId })
      }
      const history = async (rows: typeof mine) => (await Promise.all(rows.map(entry => revisions(entry.sheetId, [entry.recordId])))).flat()
      const live = async (rows: typeof mine) => (await q('SELECT * FROM meta_records WHERE id=ANY($1::text[]) ORDER BY id', [rows.map(entry => entry.recordId)])).rows
      const kept = [await live(other), await history(other)]
      expect(kept[0]).toHaveLength(other.length)
      const preview = await fixture.service.preview(scope)
      expect(preview.counts).toMatchObject({ projectRows: 0, snapshotBatches: 0, preparationLines: 0, snapshotLines: 1, exceptions: 1, runRows: 2 })
      await fixture.service.confirm({ ...scope, challengeId: preview.challengeId, verificationCode: preview.verificationCode })
      expect(await live(mine)).toEqual([])
      expect(await history(mine)).toEqual([])
      expect([await live(other), await history(other)]).toEqual(kept)
    }, 60000)
  })
}
