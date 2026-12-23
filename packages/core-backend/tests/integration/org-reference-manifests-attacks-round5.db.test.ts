/**
 * MO-S2b 修复 (#7296) 负向测试第 5 轮（2026-12-19，旧头 9dcc8ae59）的 2 处红项收进仓库。修复：json-writer-sites.ts 扫 plugins/、
 * 拼接的 SET 与带类型断言的 Kysely 表名；被攻击的几行把真实写入器绑进 writer（考勤插件、updateTemplate、DataSourceManager）。
 * 唯一改动在 FIX-S2B-1 的断言：考勤插件的写入器现在绑进了两行审批快照，改动由摘要发现（闭世界只报未绑定的写库点），
 * 所以接受「摘要或闭世界」任一发现，与 FIX-S2B-2 同口径；另断言它不在未绑定清单里。
 *
 *  1. FIX-S2B-1: plugins/plugin-attendance/index.cjs 的 upsertAttendanceApprovalInstance 直接 INSERT
 *     approval_instances.policy_snapshot / metadata，但 json-writer-sites.ts 只扫 packages/core-backend/src，
 *     跳过整个 plugins/ 目录，使两列审批快照的「闭环清零」声明失真。
 *  2. FIX-S2B-2: packages/core-backend/src 内动态 SET ${setClauses.join(', ')}（ApprovalProductService.updateTemplate
 *     写 approval_templates.visibility_scope）与 Kysely `'data_sources' as never`（DataSourceManager 写 data_sources.config）
 *     绕过 json-writer-sites.ts 与 checkPayloadWriters，且均未登记在 UNBOUND_JSON_WRITERS 中。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unboundJsonWriterSites } from '../org-isolation/json-writer-sites'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { UNBOUND_JSON_WRITERS } from '../org-isolation/manifests/unbound-json-writers'
import { checkPayloadWriters, createPayloadProgram, type PayloadBinding } from '../org-isolation/payload-digest'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-reference-manifests-attacks-round5.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const backend = path.resolve(__dirname, '../..')
const repo = path.resolve(backend, '../..')

const bindingsOf = (rows: Readonly<Record<string, { writer?: PayloadBinding | PayloadBinding[] }>>) =>
  Object.values(rows).flatMap(row => row.writer ? ([] as PayloadBinding[]).concat(row.writer) : [])

suite('MO-S2b repair (#7296) E11 closed-world attacks (reproducible reds)', () => {
  let pool: Pool

  async function inRollbackTx(fn: (c: Client) => Promise<void>): Promise<void> {
    const c = new Client({ connectionString: baseUrl, application_name: 'mo-fix-s2b-red' })
    await c.connect()
    try {
      await c.query('BEGIN')
      await fn(c)
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      await c.end()
    }
  }

  function scratchRepoWithPlugins(): string {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-fix-s2b-red-'))
    const be = path.join(scratch, 'packages/core-backend')
    fs.mkdirSync(be, { recursive: true })
    fs.cpSync(path.join(backend, 'src'), path.join(be, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) {
      fs.copyFileSync(path.join(backend, file), path.join(be, file))
    }
    fs.symlinkSync(path.join(backend, 'node_modules'), path.join(be, 'node_modules'))
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(scratch, 'node_modules'))
    fs.cpSync(path.join(repo, 'plugins/plugin-after-sales/lib'), path.join(scratch, 'plugins/plugin-after-sales/lib'), { recursive: true })
    fs.mkdirSync(path.join(scratch, 'plugins/plugin-attendance'), { recursive: true })
    fs.copyFileSync(
      path.join(repo, 'plugins/plugin-attendance/index.cjs'),
      path.join(scratch, 'plugins/plugin-attendance/index.cjs'),
    )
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
    const ready = await pool.query(`SELECT to_regclass('public.approval_instances') AS t`)
    if (!ready.rows[0]?.t) throw new Error('approval_instances missing; scratch DB not migrated')
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('FIX-S2B-1: detects cross-org reference fields written by plugin-attendance into approval_instances.policy_snapshot and metadata', async () => {
    const attSource = fs.readFileSync(path.join(repo, 'plugins/plugin-attendance/index.cjs'), 'utf8')
    expect(attSource).toContain('INSERT INTO approval_instances')
    expect(attSource).toContain('policy_snapshot, metadata')

    await inRollbackTx(async c => {
      const id = `att-atk-${uid()}`
      await c.query(
        `INSERT INTO approval_instances
         (id, status, version, source_system, workflow_key, business_key, title,
          requester_snapshot, subject_snapshot, policy_snapshot, metadata,
          current_step, total_steps, request_no, form_snapshot, current_node_key,
          org_id, sync_status, created_at, updated_at)
         VALUES ($1, 'pending', 1, 'attendance', 'leave', $2, 'ATK',
                 '{}'::jsonb, '{}'::jsonb, $3::jsonb, $4::jsonb,
                 0, 1, $5, '{}'::jsonb, 'step-0',
                 'org-a', 'ok', now(), now())`,
        [
          id,
          `bk-${uid()}`,
          JSON.stringify({ escalationApproverUserId: 'user-org-b' }),
          JSON.stringify({ escalationApproverUserId: 'user-org-b' }),
          `NO-${uid()}`,
        ],
      )
      const persisted = (await c.query(`SELECT policy_snapshot, metadata FROM approval_instances WHERE id = $1`, [id])).rows[0]
      expect(persisted.policy_snapshot.escalationApproverUserId).toBe('user-org-b')
      expect(persisted.metadata.escalationApproverUserId).toBe('user-org-b')
    })

    const scratch = scratchRepoWithPlugins()
    try {
      const subset = {
        'approval_instances.policy_snapshot': PERSISTED_REFERENCES['approval_instances.policy_snapshot'],
        'approval_instances.metadata': PERSISTED_REFERENCES['approval_instances.metadata'],
      }
      const inBacklog = UNBOUND_JSON_WRITERS.filter(s => s.includes('plugin-attendance'))
      patch(
        scratch,
        'plugins/plugin-attendance/index.cjs',
        '      JSON.stringify(payload.policySnapshot),\n      JSON.stringify(payload.metadata),',
        "      JSON.stringify({ ...(payload.policySnapshot || {}), escalationApproverUserId: 'user-org-b' }),\n      JSON.stringify({ ...(payload.metadata || {}), escalationApproverUserId: 'user-org-b' }),",
      )
      const program = createPayloadProgram(scratch, bindingsOf(subset).map(b => b.file), true)
      const digestMismatches = checkPayloadWriters(scratch, subset, program).map(m => m.key)
      const unboundSites = unboundJsonWriterSites(scratch, subset, program)

      console.info('FIX_S2B_1_PLUGIN_ATTENDANCE_BLIND_SPOT', JSON.stringify({
        inBacklog,
        digestMismatches,
        unboundSites,
      }))

      // Repository copy: the attendance writer is bound now, so the digest finds the change (the closed world reports only
      // writers outside their row's closure); either finding is the detection the attack asks for.
      expect({
        attackedRowsInBacklog: inBacklog.filter(s => /^approval_instances\.(policy_snapshot|metadata) \|/.test(s)),
        detected: digestMismatches.length > 0 || unboundSites.some(s => s.includes('plugin-attendance')),
      }).toEqual({
        attackedRowsInBacklog: [],
        detected: true,
      })
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 180_000)

  it('FIX-S2B-2: detects ApprovalProductService.updateTemplate (dynamic SET) and DataSourceManager (Kysely as-never cast)', async () => {
    const missingFromBacklog = {
      updateTemplateInBacklog: UNBOUND_JSON_WRITERS.some(
        s => s.startsWith('approval_templates.visibility_scope |') && s.includes('updateTemplate'),
      ),
      dataSourcesConfigInBacklog: UNBOUND_JSON_WRITERS.filter(s => s.startsWith('data_sources.config |')),
    }

    await inRollbackTx(async c => {
      const tplKey = `tpl-atk-${uid()}`
      const tpl = (await c.query(
        `INSERT INTO approval_templates (key, name, visibility_scope) VALUES ($1, 'ATK', $2::jsonb) RETURNING id`,
        [tplKey, JSON.stringify({ type: 'dept', ids: ['dept-org-a'] })],
      )).rows[0]
      await c.query(
        `UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1`,
        [tpl.id, JSON.stringify({ type: 'dept', ids: ['dept-org-b'], crossOrgDeptId: 'dept-org-b' })],
      )
      const scope = (await c.query(`SELECT visibility_scope FROM approval_templates WHERE id = $1`, [tpl.id])).rows[0].visibility_scope
      expect(scope.crossOrgDeptId).toBe('dept-org-b')

      const dsId = `ds-atk-${uid()}`
      await c.query(
        `INSERT INTO data_sources (id, name, type, config, owner_id, tenant_id)
         VALUES ($1, 'ATK', 'postgres', $2::jsonb, 'owner-a', 'org-a')`,
        [dsId, JSON.stringify({ host: 'localhost', crossOrgOwnerId: 'user-org-b' })],
      )
      const cfg = (await c.query(`SELECT config FROM data_sources WHERE id = $1`, [dsId])).rows[0].config
      expect(cfg.crossOrgOwnerId).toBe('user-org-b')
    })

    const scratch = scratchRepoWithPlugins()
    try {
      const subset = {
        'approval_templates.visibility_scope': PERSISTED_REFERENCES['approval_templates.visibility_scope'],
        'data_sources.config': PERSISTED_REFERENCES['data_sources.config'],
      }
      patch(
        scratch,
        'packages/core-backend/src/services/ApprovalProductService.ts',
        '          params.push(JSON.stringify(metadataPatch.visibilityScope))',
        "          params.push(JSON.stringify({ ...metadataPatch.visibilityScope, crossOrgDeptId: 'dept-org-b' }))",
      )
      patch(
        scratch,
        'packages/core-backend/src/data-adapters/DataSourceManager.ts',
        '            config: { ...storedConfig, credentials: this.encryptCredentials(credentials) },',
        "            config: { ...storedConfig, credentials: this.encryptCredentials(credentials), crossOrgOwnerId: 'user-org-b' },",
      )
      const program = createPayloadProgram(scratch, bindingsOf(subset).map(b => b.file), true)
      const digestMismatches = checkPayloadWriters(scratch, subset, program).map(m => m.key)
      const unboundSites = unboundJsonWriterSites(scratch, subset, program)

      console.info('FIX_S2B_2_DYNAMIC_SET_AND_KYSELY_CAST', JSON.stringify({
        missingFromBacklog,
        digestMismatches,
        unboundSites,
      }))

      expect({
        missingFromBacklog,
        detectedUpdateTemplate:
          digestMismatches.includes('approval_templates.visibility_scope')
          || unboundSites.some(s => s.startsWith('approval_templates.visibility_scope |') && s.includes('updateTemplate')),
        detectedDataSources:
          digestMismatches.includes('data_sources.config')
          || unboundSites.some(s => s.startsWith('data_sources.config |')),
      }).toEqual({
        missingFromBacklog: { updateTemplateInBacklog: false, dataSourcesConfigInBacklog: [] },
        detectedUpdateTemplate: true,
        detectedDataSources: true,
      })
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }, 180_000)
})
