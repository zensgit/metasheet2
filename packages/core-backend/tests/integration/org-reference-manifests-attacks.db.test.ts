/**
 * MO-S2b 攻击测试第 4 轮（2026-12-16）的 3 处红项收进仓库，用例体与断言未改；只有第 3 例的临时源码副本多拷一份
 * 行绑定的插件文件（审批快照两行现在也绑了售后与考勤插件的载荷构造函数，副本里没有它们会算不出摘要）。修复：tests/org-isolation/ownership.ts 认复合父键
 * 与整型键；persisted-references.ts 把两列审批快照和 meta_records.data 的真实 SQL 写库器绑进 writer，另有写库点闭世界守卫
 * （tests/org-isolation/json-writer-sites.ts）。
 *
 * 主干（39a3417a6、228dbc14f）上的红：
 *
 *  1. ownershipBasis 对登记为复合父键的 O-parent 表（notification_connection_verifications）直接抛错；
 *  2. ownershipBasis 对 PostgreSQL 整型（int4）父键列（integration_yida_approved_target_audit.slot）返回 null，
 *     将明确有父行归属的子表行误判成无归属行；
 *  3. E11 漏绑真实生产 SQL 写库路径：AfterSalesApprovalBridgeService.submitRefundApproval（写 approval_instances）
 *     和 RecordWriteService.patchRecords（写 meta_records.data）向数据库写入未登记人员/组织引用字段时，
 *     checkPayloadWriters 全部静默绿过。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AfterSalesApprovalBridgeService } from '../../src/services/AfterSalesApprovalBridgeService'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'
import { ownershipBasis } from '../org-isolation/ownership'
import { checkPayloadWriters } from '../org-isolation/payload-digest'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-reference-manifests-attacks.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const backend = path.resolve(__dirname, '../..')
const repo = path.resolve(backend, '../..')

suite('MO-S2b cross-organization ownership and E11 writer closure attacks (reproducible reds on main)', () => {
  let pool: Pool

  async function inRollbackTx(fn: (c: Client) => Promise<void>): Promise<void> {
    const c = new Client({ connectionString: baseUrl, application_name: 'mo-s2b-atk-red' })
    await c.connect()
    try {
      await c.query('BEGIN')
      await fn(c)
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      await c.end()
    }
  }

  function scratchBackend(): string {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-s2b-atk-e11-'))
    const be = path.join(scratch, 'packages/core-backend')
    fs.mkdirSync(be, { recursive: true })
    fs.cpSync(path.join(backend, 'src'), path.join(be, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) {
      fs.copyFileSync(path.join(backend, file), path.join(be, file))
    }
    fs.symlinkSync(path.join(backend, 'node_modules'), path.join(be, 'node_modules'))
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(scratch, 'node_modules'))
    // Every plugin file a row binds (the approval snapshot rows bind the after-sales and attendance payload builders).
    const pluginFiles = new Set(Object.values(PERSISTED_REFERENCES).flatMap(row => row.writer ? ([] as Array<{ file: string }>).concat(row.writer as never) : [])
      .map(binding => binding.file).filter(file => file.startsWith('plugins/')))
    // The whole plugin (what its files require is in their closures), without node_modules.
    for (const plugin of new Set([...pluginFiles].map(file => file.split('/').slice(0, 2).join('/')))) {
      fs.cpSync(path.join(repo, plugin), path.join(scratch, plugin), { recursive: true, filter: source => !source.includes(`${path.sep}node_modules`) })
    }
    return scratch
  }

  function patch(root: string, file: string, from: string, to: string): void {
    const full = path.join(root, file)
    const source = fs.readFileSync(full, 'utf8')
    expect(source.includes(from), `${file} missing anchor: ${from}`).toBe(true)
    fs.writeFileSync(full, source.replace(from, to))
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: baseUrl, max: 4 })
    const ready = await pool.query(`SELECT to_regclass('public.notification_connection_verifications') AS t`)
    if (!ready.rows[0]?.t) throw new Error('notification_connection_verifications is missing; temporary DB not migrated')
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('resolves ownershipBasis for O-parent table notification_connection_verifications with composite parent key', async () => {
    await inRollbackTx(async c => {
      const org = `o-${uid()}`
      const corp = `corp-${uid()}`
      const connRes = await c.query(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, $3, 'active', false) RETURNING id`,
        [org, `conn-${uid()}`, corp],
      )
      const connId = String(connRes.rows[0].id)

      await c.query(
        `INSERT INTO notification_connection_verifications (
           connection_id, provider, reached_level, tuple_fingerprint, bound_tenant, bound_app_scope, verified_by, verified_at
         ) VALUES ($1, 'dingtalk', 'send', $2, $3, 'app-1', 'admin-1', now())`,
        [connId, 'a'.repeat(64), corp],
      )

      const row = (await c.query(
        `SELECT * FROM notification_connection_verifications WHERE connection_id = $1`,
        [connId],
      )).rows[0] as Record<string, unknown>

      console.info('S2B_COMPOSITE_PARENT', JSON.stringify({
        manifest: TABLE_CLASSES.notification_connection_verifications,
        rowKeys: Object.keys(row),
      }))

      expect(ownershipBasis('notification_connection_verifications', row)).toEqual({
        table: 'notification_connection_verifications',
        kind: 'parent',
        target: 'directory_integrations',
        id: connId,
      })
    })
  })

  it('resolves non-null ownershipBasis id for integer parent key on real pg rows (integration_yida_approved_target_audit)', async () => {
    await inRollbackTx(async c => {
      const fks = (await c.query(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = 'public.integration_yida_approved_target'::regclass AND contype = 'f'`,
      )).rows as Array<{ conname: string }>
      for (const fk of fks) {
        await c.query(`ALTER TABLE integration_yida_approved_target DROP CONSTRAINT "${fk.conname}"`)
      }

      const targetRef = randomUUID()
      const auditId = randomUUID()
      const digest = 'b'.repeat(64)
      await c.query(
        `INSERT INTO integration_yida_approved_target (
           slot, target_ref, tenant_id, workspace_id, owner_id, evidence_version, status,
           operation_id, draft_target_ref, plan_digest, locator_digest, key_definition_digest,
           credential_ref, credential_generation, evidence_encrypted
         ) VALUES (1, $1, 'org-a', NULL, 'owner-a', 1, 'manually_confirmed',
                   'op-1', $2, $3, $3, $3, 'cred-1', 1, 'enc:test')`,
        [targetRef, randomUUID(), digest],
      )
      await c.query(
        `INSERT INTO integration_yida_approved_target_audit (
           id, slot, target_ref, actor_id, evidence_version, event
         ) VALUES ($1, 1, $2, 'actor-a', 1, 'register_target')`,
        [auditId, targetRef],
      )

      const auditRow = (await c.query(
        `SELECT * FROM integration_yida_approved_target_audit WHERE id = $1`,
        [auditId],
      )).rows[0] as Record<string, unknown>

      const oParentFirstCols = Object.entries(TABLE_CLASSES)
        .filter(([, entry]) => entry.class === 'O-parent' && typeof entry.parent === 'string')
        .map(([table, entry]) => ({
          table,
          column: entry.parent!.split(' -> ')[0].split(',')[0].trim(),
        }))
      const intParentCols = (await c.query(
        `SELECT c.relname AS table, a.attname AS column, t.typname AS type
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
           JOIN pg_type t ON t.oid = a.atttypid
          WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
            AND t.typname IN ('int2', 'int4')
            AND EXISTS (
              SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS x("table" text, "column" text)
               WHERE x."table" = c.relname AND x."column" = a.attname
            )
          ORDER BY c.relname, a.attname`,
        [JSON.stringify(oParentFirstCols)],
      )).rows

      const basis = ownershipBasis('integration_yida_approved_target_audit', auditRow)
      console.info('S2B_INT_PARENT', JSON.stringify({
        slotType: typeof auditRow.slot,
        slotValue: auditRow.slot,
        intParentCols,
        basis,
      }))

      expect(intParentCols).toEqual([
        { table: 'integration_yida_approved_target_audit', column: 'slot', type: 'int4' },
      ])
      expect(basis.id).not.toBeNull()
    })
  })

  it('detects new cross-org reference fields written by unpinned SQL writers (AfterSalesApprovalBridgeService and RecordWriteService)', async () => {
    const tag = uid()
    const businessKey = `after-sales:atk-e11:${tag}`
    const service = new AfterSalesApprovalBridgeService()
    const submitted = await service.submitRefundApproval({
      bridge: 'after-sales-refund',
      sourceSystem: 'after-sales',
      topic: 'ticket.refundRequested',
      title: `ATK E11 ${tag}`,
      businessKey,
      requester: { id: `req-${tag}`, name: 'OrgA Requester' },
      subject: {
        projectId: `proj-${tag}`,
        ticketId: `tkt-${tag}`,
        ticketNo: `TK-${tag}`,
        title: 'Refund',
        refundAmount: 10,
      },
      policy: { sourceOfTruth: 'after-sales', escalationApproverUserId: 'user-org-b' },
      metadata: { projectId: `proj-${tag}`, ticketId: `tkt-${tag}`, escalationApproverUserId: 'user-org-b' },
    })

    try {
      const persisted = (await pool.query(
        `SELECT policy_snapshot, metadata FROM approval_instances WHERE id = $1`,
        [submitted.approvalId],
      )).rows[0] as { policy_snapshot: Record<string, unknown>; metadata: Record<string, unknown> }
      expect(persisted.policy_snapshot.escalationApproverUserId).toBe('user-org-b')
      expect(persisted.metadata.escalationApproverUserId).toBe('user-org-b')

      const scratch = scratchBackend()
      try {
        const subset = {
          'approval_instances.policy_snapshot': PERSISTED_REFERENCES['approval_instances.policy_snapshot'],
          'approval_instances.metadata': PERSISTED_REFERENCES['approval_instances.metadata'],
          'meta_records.data': PERSISTED_REFERENCES['meta_records.data'],
        }
        expect(checkPayloadWriters(scratch, subset)).toEqual([])

        // 1) AfterSalesApprovalBridgeService writes approval_instances.policy_snapshot & metadata directly via INSERT.
        patch(
          scratch,
          'packages/core-backend/src/services/AfterSalesApprovalBridgeService.ts',
          `          JSON.stringify(command.policy || {}),`,
          `          JSON.stringify({ ...(command.policy || {}), escalationApproverUserId: 'user-org-b' }),`,
        )
        patch(
          scratch,
          'packages/core-backend/src/services/AfterSalesApprovalBridgeService.ts',
          `            topic: command.topic,`,
          `            topic: command.topic,\n            escalationApproverUserId: 'user-org-b',`,
        )
        // 2) RecordWriteService.patchRecords writes meta_records.data directly via UPDATE (bulk / Yjs / automation path).
        patch(
          scratch,
          'packages/core-backend/src/multitable/record-write-service.ts',
          `              [JSON.stringify(patch), sheetId, recordId, actorId],`,
          `              [JSON.stringify({ ...patch, crossOrgReviewerUserId: 'user-org-b' }), sheetId, recordId, actorId],`,
        )

        const mismatches = checkPayloadWriters(scratch, subset).map(m => m.key)
        console.info('S2B_E11_UNBOUND_WRITERS', JSON.stringify({
          mismatches,
          boundPolicyWriter: subset['approval_instances.policy_snapshot'].writer,
          boundMetadataWriter: subset['approval_instances.metadata'].writer,
          boundRecordDataWriter: subset['meta_records.data'].writer,
        }))

        expect(mismatches).toEqual(expect.arrayContaining([
          'approval_instances.policy_snapshot',
          'approval_instances.metadata',
          'meta_records.data',
        ]))
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true })
      }
    } finally {
      await pool.query('DELETE FROM approval_assignments WHERE instance_id = $1', [submitted.approvalId])
      await pool.query('DELETE FROM approval_instances WHERE id = $1', [submitted.approvalId])
    }
  }, 120_000)
})
