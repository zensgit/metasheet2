import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, expect, test, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { authorizeStockPreparationProjectDeleteWithin } from '../../src/services/stock-preparation-project-delete-authority'
import { db } from '../../src/db/db'
import { PostgresYjsDocumentStore, type YjsOpenOutcome } from '../../src/collab/yjs-document-store'
import { seedOf } from '../helpers/yjs-document-store-contract'
import type { ProjectDeleteTestStack } from './stock-preparation-project-delete-realdb.cases'

const { createStockPreparationProjectDelete } = createRequire(import.meta.url)(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-project-delete.cjs',
)
type Scope = { tenantId: string; projectNo: string; actor: string }
const busy = { status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY' }
const query = (sql: string, args: unknown[] = []) => poolManager.get().query(sql, args)
const insertRecord = 'INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, $3::jsonb)'
function deferred() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

// Stop a real pinned service transaction immediately after its chosen statement. Race the
// callback against the service result so a failed prerequisite cannot leave the fixture hanging.
export async function whilePaused<T>(fixture: ProjectDeleteTestStack, startsWith: string,
  run: (service: ProjectDeleteTestStack['service']) => Promise<T>, act: (blockerPid: number) => Promise<void>): Promise<T> {
  let blockerPid: number
  const held = deferred()
  const resume = deferred()
  const db = fixture.context.api.database
  const service = createStockPreparationProjectDelete({ auditStore: fixture.auditStore, authorizeWithin: authorizeStockPreparationProjectDeleteWithin,
    database: { transaction: (callback: (tx: { query(text: string, args?: unknown[]): Promise<unknown[]> }) => Promise<T>) => db.transaction(async tx => callback({
      async query(sql, args) {
        const rows = await tx.query(sql, args)
        if (sql.startsWith(startsWith)) {
          const [backend] = await tx.query('SELECT pg_backend_pid() AS pid')
          blockerPid = Number(backend.pid)
          held.release()
          await resume.promise
        }
        return rows
      },
    })) },
  })
  const pending = run(service)
  try {
    await Promise.race([held.promise, pending.then(() => { throw new Error('expected transaction pause was not reached') })])
    await act(blockerPid!)
  } finally { resume.release(); await pending.catch(() => {}) }
  return pending
}

export function defineProjectDeleteConcurrencyRealDbCases(getFixture: () => ProjectDeleteTestStack, newScope: (no: string) => Scope) {
  describe('scoped PostgreSQL project-cleanup fences', () => {
    test('confirmed project deletion fences a first seed and leaves neither a snapshot nor a delta', async () => {
      const f = getFixture(), target = newScope('delete-before-seed')
      const { ids: [id] } = await f.dedicated(target)
      const plan = await f.service.preview(target)
      const store = new PostgresYjsDocumentStore(db)
      const owner = randomUUID()
      await store.beat(owner)
      const options = { encodeSeed: seedOf, mustRebuild: false }
      let opening: Promise<YjsOpenOutcome> | undefined
      try {
        await whilePaused(f, 'SELECT id FROM meta_records WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE NOWAIT',
          service => service.confirm({ ...target, ...plan }), async blockerPid => {
            const bounded = new PostgresYjsDocumentStore(db, { lockTimeoutMs: 100 })
            await expect(bounded.open(id, owner, options)).rejects.toMatchObject({ code: '55P03' })
            const control = await query('SELECT record_id FROM meta_record_yjs_control WHERE record_id=$1', [id])
            expect(control.rows).toEqual([])
            opening = store.open(id, owner, options)
            void opening.catch(() => undefined)
            await vi.waitFor(async () => {
              const wait = await query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT version FROM meta_records%FOR KEY SHARE%' AND datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))", [blockerPid])
              expect(wait.rows).toHaveLength(1)
            })
          })
        await expect(opening).resolves.toEqual({ kind: 'record-missing' })
        for (const table of ['meta_record_yjs_control', 'meta_record_yjs_states', 'meta_record_yjs_updates']) {
          expect((await query(`SELECT record_id FROM ${table} WHERE record_id=$1`, [id])).rows).toEqual([])
        }
      } finally { await opening?.catch(() => undefined); await store.endHeartbeat(owner) }
    })

    test('an ongoing first seed refuses confirmation and a fresh project inventory removes the committed seed', async () => {
      const f = getFixture(), target = newScope('seed-before-delete')
      const { ids: [id] } = await f.dedicated(target)
      const plan = await f.service.preview(target)
      const store = new PostgresYjsDocumentStore(db)
      const owner = randomUUID()
      await store.beat(owner)
      const gate = await poolManager.get().getInternalPool().connect()
      let opening: Promise<YjsOpenOutcome> | undefined
      try {
        await gate.query('BEGIN')
        await gate.query('LOCK TABLE meta_record_yjs_states IN SHARE MODE')
        opening = store.open(id, owner, { encodeSeed: seedOf, mustRebuild: false })
        void opening.catch(() => undefined)
        const pid = (await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        await vi.waitFor(async () => {
          const wait = await query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%INSERT INTO meta_record_yjs_states%'", [pid])
          expect(wait.rows).toHaveLength(1)
        })
        await expect(f.service.confirm({ ...target, ...plan })).rejects.toMatchObject(busy)
        await gate.query('COMMIT')
        await expect(opening).resolves.toMatchObject({ kind: 'opened', rebuilt: true })
        expect((await query('SELECT record_id FROM meta_record_yjs_states WHERE record_id=$1', [id])).rows).toEqual([{ record_id: id }])
        await f.service.confirm({ ...target, ...await f.service.preview(target) })
        for (const table of ['meta_record_yjs_states', 'meta_record_yjs_updates']) {
          expect((await query(`SELECT record_id FROM ${table} WHERE record_id=$1`, [id])).rows).toEqual([])
        }
      } finally {
        await gate.query('ROLLBACK')
        gate.release()
        await opening?.catch(() => undefined)
        await store.endHeartbeat(owner)
      }
    })

    test('an already-open grid edit in a different tenant admits both preview and confirmation', async () => {
      const f = getFixture(), target = newScope('lock-target'), other = newScope('lock-target')
      await f.dedicated(target)
      const foreign = await f.dedicated(other)
      await poolManager.get().transaction(async tx => {
        await tx.query('UPDATE meta_records SET version = version + 1 WHERE id = $1', [foreign.ids[0]])
        const preview = await f.service.preview(target)
        expect(await f.service.confirm({ ...target, ...preview })).toMatchObject({ counts: preview.counts })
      })
      expect((await query('SELECT id FROM meta_records WHERE id = $1', [foreign.ids[0]])).rowCount).toBe(1)
    })

    test('paused preview leaves another tenant and a sibling project on the same shared sheet writable', async () => {
      const f = getFixture(), target = newScope('snapshot-target'), other = newScope('snapshot-target')
      const sibling = { ...target, projectNo: 'snapshot-sibling' }
      await f.shared(target)
      const neighbor = (await f.shared(sibling))[0], foreign = await f.dedicated(other)
      await whilePaused(f, 'INSERT INTO integration_stock_prep_project_delete_challenges', s => s.preview(target), async () => {
        await poolManager.get().transaction(async tx => {
          await tx.query("SET LOCAL lock_timeout = '300ms'")
          const rows = await tx.query('UPDATE meta_records SET version = version + 1 WHERE id = ANY($1::text[]) RETURNING id', [[neighbor.recordId, foreign.ids[0]]])
          expect(rows.rowCount).toBe(2)
        })
      })
    })

    test('an open target insert refuses confirmation and its committed phantom requires a new preview', async () => {
      const f = getFixture(), scope = newScope('phantom')
      const sheet = await f.dedicated(scope), preview = await f.service.preview(scope)
      const input = { ...scope, ...preview }
      await poolManager.get().transaction(async tx => {
        await tx.query(insertRecord, [randomUUID(), sheet.sheetId, { [sheet.fields.projectNo]: scope.projectNo }])
        await expect(f.service.confirm(input)).rejects.toMatchObject(busy)
      })
      await expect(f.service.confirm(input)).rejects.toMatchObject({ status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_STALE' })
      expect((await query('SELECT id FROM meta_records WHERE sheet_id = $1', [sheet.sheetId])).rowCount).toBe(3)
    })

    test('a held confirmation refuses target and foreign-reference phantoms but admits an unrelated grid edit', async () => {
      const f = getFixture(), target = newScope('held-target'), other = newScope('held-target')
      const sheet = await f.dedicated(target), foreign = await f.dedicated(other), preview = await f.service.preview(target)
      await whilePaused(f, 'SELECT id FROM meta_records WHERE id = ANY', s => s.confirm({ ...target, ...preview }), async () => {
        await expect(query(insertRecord, [randomUUID(), sheet.sheetId, {}])).rejects.toMatchObject({ code: '55P03' })
        await expect(query(`UPDATE meta_fields SET property = coalesce(property, '{}'::jsonb) || jsonb_build_object('foreignSheetId', $2::text)
          WHERE id = $1`, [foreign.fields.notes, sheet.sheetId])).rejects.toMatchObject({ code: '55P03' })
        const receipt = 'integration:stock-prep:refresh-read-receipt:' + randomUUID()
        const insertReceipt = "INSERT INTO plugin_kv (plugin, key, value) VALUES ('plugin-integration-core', $1, $2::jsonb)"
        await expect(query(insertReceipt, [receipt, target])).rejects.toMatchObject({ code: '55P03' })
        try {
          expect((await query(insertReceipt, [receipt, other])).rowCount).toBe(1)
        } finally {
          await query("DELETE FROM plugin_kv WHERE plugin = 'plugin-integration-core' AND key = $1", [receipt])
        }
        const updated = await query('UPDATE meta_records SET version = version + 1 WHERE id = $1 RETURNING id', [foreign.ids[0]])
        expect(updated.rows).toEqual([{ id: foreign.ids[0] }])
      })
      expect((await query('SELECT id FROM meta_records WHERE sheet_id = $1', [sheet.sheetId])).rowCount).toBe(0)
    })

    test('a D21 admission holder fences cleanup and committed versions only advance for affected sheets', async () => {
      const f = getFixture(), target = newScope('d21'), other = newScope('d21')
      const adjacent = { ...target, projectNo: 'neighbor' }
      const owned = await f.dedicated(target)
      const shared = (await f.shared(target))[0], sibling = (await f.shared(adjacent))[0], foreign = (await f.shared(other))[0]
      const subjects = [shared, sibling, foreign]
      for (const row of subjects) {
        await query(`INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level)
          VALUES ($1,$2,'user',$3,'read')`, [row.sheetId, row.recordId, target.actor])
      }
      const version = async (id: string) => Number((await query('SELECT version FROM sheet_permission_versions WHERE sheet_id = $1', [id])).rows[0]?.version || 0)
      const grants = async () => (await query('SELECT record_id FROM record_permissions WHERE record_id = ANY($1::text[]) ORDER BY record_id',
        [subjects.map(s => s.recordId)])).rows.map(r => r.record_id)
      try {
        const before = await Promise.all([owned.sheetId, shared.sheetId, foreign.sheetId].map(version))
        const old = await f.service.preview(target)
        await query('UPDATE meta_records SET version = version + 1 WHERE id = $1', [owned.ids[0]])
        await expect(f.service.confirm({ ...target, ...old })).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_STALE' })
        expect(await Promise.all([owned.sheetId, shared.sheetId, foreign.sheetId].map(version))).toEqual(before)
        const current = await f.service.preview(target)
        await poolManager.get().transaction(async tx => {
          await tx.query('SELECT version FROM sheet_permission_versions WHERE sheet_id = $1 FOR SHARE', [shared.sheetId])
          // The deletion reached its sheet lock but hasn't acquired the sheet version. A D21
          // admission holder must still acquire its next subject and user rows immediately.
          await expect(whilePaused(f, 'SELECT s.id FROM public.meta_sheets s', service => service.confirm({ ...target, ...current }), async () => {
            const subject = await tx.query('SELECT subject_id FROM subject_authorization_versions WHERE subject_id = $1 FOR SHARE NOWAIT', [target.actor])
            const user = await tx.query('SELECT id FROM users WHERE id = $1 FOR SHARE NOWAIT', [target.actor])
            expect(subject.rowCount).toBe(1)
            expect(user.rowCount).toBe(1)
          })).rejects.toMatchObject(busy)
          expect(await grants()).toEqual(subjects.map(s => s.recordId).sort())
        })
        // Revocation after initial authorization wins the final subject-locked recheck. Its
        // tentative version changes roll back and the same challenge remains retryable.
        try {
          await expect(whilePaused(f, 'SELECT s.id FROM public.meta_sheets s', service => service.confirm({ ...target, ...current }), async () => {
            await query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2', [target.actor, target.tenantId])
          })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })
          expect(await Promise.all([owned.sheetId, shared.sheetId, foreign.sheetId].map(version))).toEqual(before)
        } finally {
          await query('UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1 AND org_id = $2', [target.actor, target.tenantId])
        }
        await f.service.confirm({ ...target, ...current })
        expect(await grants()).toEqual([sibling.recordId, foreign.recordId].sort())
        expect(await version(shared.sheetId)).toBeGreaterThanOrEqual(before[1] + 2)
        expect(await version(owned.sheetId)).toBeGreaterThanOrEqual(before[0] + 2)
        expect(await version(foreign.sheetId)).toBe(before[2])
      } finally {
        await query('DELETE FROM record_permissions WHERE record_id = ANY($1::text[])', [subjects.map(s => s.recordId)])
      }
    })

    test('a multi-row grid edit takes one shared scope lock and permits a simultaneous edit on the same sheet', async () => {
      const f = getFixture(), scope = newScope('ordinary-edit'), sheet = await f.dedicated(scope)
      await poolManager.get().transaction(async tx => {
        await tx.query(`INSERT INTO meta_records (id, sheet_id, data)
          SELECT $1::text || n::text, $2, '{}'::jsonb FROM generate_series(1, 64) n`, [randomUUID(), sheet.sheetId])
        const locks = await tx.query(`SELECT mode FROM pg_catalog.pg_locks WHERE pid = pg_backend_pid()
          AND locktype = 'advisory' AND classid = 16991::oid`)
        expect(locks.rows).toEqual([{ mode: 'ShareLock' }])
        const update = await query('UPDATE meta_records SET version = version + 1 WHERE id = $1', [sheet.ids[0]])
        expect(update.rowCount).toBe(1)
      })
    })

    test('a column-limited grid writer needs no new SELECT grants on the recycle bin', async () => {
      const f = getFixture(), scope = newScope('role-scope'), sheet = await f.dedicated(scope)
      const role = 'scope_test_' + randomUUID().replaceAll('-', '')
      const client = await poolManager.get().getInternalPool().connect()
      try {
        await client.query('BEGIN')
        await client.query(`CREATE ROLE ${role}`)
        await client.query(`GRANT INSERT (id, sheet_id, data) ON meta_records TO ${role}`)
        await client.query(`SET LOCAL ROLE ${role}`)
        const grants = await client.query("SELECT has_table_privilege(current_user, 'meta_records_trash', 'SELECT') AS allowed")
        expect(grants.rows).toEqual([{ allowed: false }])
        expect((await client.query(insertRecord, [randomUUID(), sheet.sheetId, {}])).rowCount).toBe(1)
      } finally { try { await client.query('ROLLBACK') } finally { client.release() } }
    })
  })
}
