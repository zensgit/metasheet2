import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { eventBus } from '../../src/integration/events/event-bus'
import { getObjectFieldId, getObjectViewId } from '../../src/multitable/provisioning'
import {
  createPoolTransactionRunner,
  createRecordApprovalCompletionSink,
  subscribeRecordApprovalCompletionBus,
} from '../../src/multitable/record-approval-submission-service'
import { MANUAL_ROW_KEY_V1_PREFIX } from '../../src/multitable/stock-preparation-manual-rows'
import { approvalsRouter } from '../../src/routes/approvals'
import { authRouter } from '../../src/routes/auth'
import { createMultitableRecordApprovalRoutes } from '../../src/routes/multitable-record-approvals'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { usePinnedServer } from '../utils/pinned-server'

const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

suite('Stock-preparation request record with three links and a manual handoff after approval', () => {
  const seed = randomUUID().slice(0, 8)
  const tenant = 'default'
  const base = 'r87-request-base-' + seed
  const project = 'synthetic-' + seed
  const object = 'plm_stock_preparation_sandbox_p_' + seed.repeat(3)
  const materials = 'r87-materials-' + seed
  const requests = 'r87-requests-' + seed
  const linkField = 'r87-request-materials-' + seed
  const actors = ['A1', 'A2', 'B', 'D'].map((role) => role + '-' + seed)
  const [firstSubmitter, secondSubmitter, handler, approver] = actors
  const submitPermissions = [
    'multitable:read',
    'multitable:write',
    'multitable:submit-approval',
    'approvals:read',
    'approvals:write',
    'stock-prep:read',
    'stock-prep:operate',
  ]
  const permissions = new Map([
    [firstSubmitter, submitPermissions],
    [secondSubmitter, submitPermissions],
    [handler, ['multitable:read', 'multitable:write', 'stock-prep:read', 'stock-prep:operate']],
    [approver, ['multitable:read', 'approvals:act', 'approvals:read']],
  ])
  const materialIds = Array.from({ length: 10 }, (_, index) => materials + '-' + (index + 1))
  const handoffPath = '/api/multitable/sheets/' + materials + '/stock-prep-handoffs'
  const api = usePinnedServer()
  const query = (sql: string, params: unknown[] = []) => poolManager.get().query(sql, params)
  const asActor = (actor: string) => ({ 'x-test-actor': actor })
  const sinkErrors: unknown[] = []
  let tempDirectory: string | undefined
  let templateId: string | undefined
  let approvalAuthorization: string
  let subscription: ReturnType<typeof subscribeRecordApprovalCompletionBus> | undefined

  beforeAll(async () => {
    tempDirectory = mkdtempSync(join(tmpdir(), 'stock-prep-request-'))
    const configPath = join(tempDirectory, 'handoff.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        tenantId: tenant,
        steps: [
          { key: 'prep_entry', handlerUserIds: [firstSubmitter] },
          { key: 'process', handlerUserIds: [handler], editableFieldKeys: ['material'] },
        ],
      }),
    )
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', configPath)
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
    // No app link means deliverHandoffNotices finishes before invoking DingTalk transport.
    vi.stubEnv('PUBLIC_APP_URL', '')
    vi.stubEnv('APP_BASE_URL', '')

    const app = express()
    app.use(express.json())
    app.use('/api/auth', authRouter)
    app.use(approvalsRouter())
    app.use(
      '/api/multitable',
      (req, res, next) => {
        const id = req.header('x-test-actor') ?? ''
        if (!permissions.has(id)) return res.sendStatus(401)
        req.user = { id, perms: permissions.get(id) } as typeof req.user
        req.authenticatedTenantId = tenant
        next()
      },
      createMultitableRecordApprovalRoutes(),
      univerMetaRouter(),
    )
    api.setApp(app)

    for (const [actor, grants] of permissions) {
      await query(
        "INSERT INTO users (id,email,name,password_hash,role,is_active) VALUES ($1,$2,$1,'test','user',true)",
        [actor, actor + '@example.invalid'],
      )
      await query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [actor, tenant])
      for (const code of grants) {
        await query('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [actor, code])
      }
    }
    await query('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [base])
    await query('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$3,$1),($2,$3,$2)', [
      materials,
      requests,
      base,
    ])
    await query("INSERT INTO meta_views(id,sheet_id,name,type) VALUES($1,$2,$2,'grid')", [
      getObjectViewId(project, object, 'default'),
      materials,
    ])
    await query(
      "INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name) VALUES($1,$2,$3,'plugin-integration-core')",
      [materials, project, object],
    )
    await query(
      'INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id) VALUES($1,$2,$3,$4,$5)',
      [seed, tenant, project, materials, object],
    )
    const fieldId = (key: string) => getObjectFieldId(project, object, key)
    for (const key of ['material', 'active', 'idempotencyKey']) {
      await query('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [
        fieldId(key),
        materials,
        key,
        key === 'active' ? 'boolean' : 'string',
        JSON.stringify(key === 'material' ? {} : { humanWriteLock: 'plm_system' }),
      ])
    }
    for (const [index, id] of materialIds.entries()) {
      await query(
        'INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)',
        [
          id,
          materials,
          JSON.stringify({
            [fieldId('material')]: '合成明细 ' + (index + 1),
            [fieldId('active')]: true,
            [fieldId('idempotencyKey')]: MANUAL_ROW_KEY_V1_PREFIX + id,
          }),
          firstSubmitter,
        ],
      )
    }
    await query(
      "INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,'本次物料','link',$3::jsonb)",
      [linkField, requests, JSON.stringify({ foreignSheetId: materials, limitSingleRecord: false })],
    )

    const product = new ApprovalProductService()
    const template = await product.createTemplate({
      key: 'r87-request-' + seed,
      name: '合成交接申请',
      visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'summary', type: 'text', label: '送审说明', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '申请人', config: {} },
          {
            key: 'review',
            type: 'approval',
            name: '审核人',
            config: {
              assigneeSources: [{ kind: 'static_user', userIds: [approver] }],
              approvalMode: 'single',
              emptyAssigneePolicy: 'error',
            },
          },
          { key: 'end', type: 'end', name: '完成', config: {} },
        ],
        edges: [
          { key: 'submit', source: 'start', target: 'review' },
          { key: 'settle', source: 'review', target: 'end' },
        ],
      },
    })
    templateId = template.id
    await product.publishTemplate(template.id, { policy: { allowRevoke: true } })
    const pool = poolManager.get()
    const sink = createRecordApprovalCompletionSink(query, {
      runInTransaction: createPoolTransactionRunner(pool),
    })
    subscription = subscribeRecordApprovalCompletionBus(eventBus, sink, (_type, error) => {
      sinkErrors.push(error)
    })
    const token = await request(api.url())
      .get('/api/auth/dev-token')
      .query({ userId: approver, roles: 'user', perms: 'approvals:act,approvals:read' })
      .expect(200)
    expect(token.body.token).toEqual(expect.any(String))
    approvalAuthorization = 'Bearer ' + token.body.token
  })

  afterAll(async () => {
    try {
      subscription?.detach()
      await subscription?.drain()
      const pool = poolManager.get()
      await pool.transaction(async ({ query: tx }) => {
        const batches = 'SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1'
        await tx(
          'DELETE FROM stock_prep_row_handoff_notices WHERE operation_id IN (SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id IN (' +
            batches +
            '))',
          [materials],
        )
        await tx('DELETE FROM stock_prep_row_handoff_events WHERE batch_id IN (' + batches + ')', [materials])
        await tx('DELETE FROM stock_prep_row_handoff_items WHERE batch_id IN (' + batches + ')', [materials])
        await tx('DELETE FROM stock_prep_row_handoffs WHERE sheet_id=$1', [materials])
        await tx('DELETE FROM integration_stock_prep_project_target WHERE sheet_id=$1', [materials])
        await tx('DELETE FROM plugin_multitable_object_registry WHERE sheet_id=$1', [materials])
        await tx(
          "DELETE FROM audit_logs WHERE action='multitable.record.approval.submitted' AND action_details->>'sheetId'=$1",
          [requests],
        )
        await tx('DELETE FROM multitable_record_approval_submissions WHERE sheet_id=$1', [requests])
        await tx('DELETE FROM meta_record_subscription_notifications WHERE sheet_id=$1', [requests])
        if (templateId) {
          await tx(
            'DELETE FROM approval_records WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)',
            [templateId],
          )
          await tx('DELETE FROM approval_instances WHERE template_id=$1', [templateId])
          await tx('DELETE FROM approval_templates WHERE id=$1', [templateId])
        }
        await tx('DELETE FROM meta_sheets WHERE id=ANY($1::text[])', [[materials, requests]])
        await tx('DELETE FROM meta_bases WHERE id=$1', [base])
        await tx('DELETE FROM user_sessions WHERE user_id=ANY($1::text[])', [actors])
        await tx('DELETE FROM user_permissions WHERE user_id=ANY($1::text[])', [actors])
        await tx('DELETE FROM user_orgs WHERE user_id=ANY($1::text[])', [actors])
        await tx('DELETE FROM users WHERE id=ANY($1::text[])', [actors])
      })
      expect(sinkErrors).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      if (tempDirectory) rmSync(tempDirectory, { recursive: true, force: true })
    }
  })

  it.each(['approve', 'reject'] as const)('records D’s %s decision on the request', async (decision) => {
    const submitter = decision === 'approve' ? firstSubmitter : secondSubmitter
    const numbers = decision === 'approve' ? [1, 3, 8] : [2, 5, 9]
    const ids = numbers.map((n) => materialIds[n - 1])
    const manualSummary =
      decision === 'approve' ? 'A1 手工填写：请核对明细 1、3、8' : 'A2 手工填写：请核对明细 2、5、9'
    const created = await request(api.url())
      .post('/api/multitable/records')
      .set(asActor(submitter))
      .send({ sheetId: requests, data: { [linkField]: ids } })
      .expect(200)
    const recordId: string = created.body.data.record.id
    const recordPath = '/api/multitable/records/' + recordId
    const historyPath = '/api/multitable/sheets/' + requests + '/records/' + recordId + '/approvals'
    const readLinks = async () => {
      const response = await request(api.url()).get(recordPath).set(asActor(approver)).expect(200)
      return response.body.data.linkSummaries[linkField].map((item: { id: string }) => item.id).sort()
    }
    expect(await readLinks()).toEqual([...ids].sort())

    const posted = await request(api.url())
      .post(historyPath)
      .set(asActor(submitter))
      .send({ templateId, formData: { summary: manualSummary } })
      .expect(201)
    const instanceId: string = posted.body.data.submission.approvalInstanceId
    const instancePath = '/api/approvals/' + instanceId
    const snapshot = async () => {
      const saved = await query(
        'SELECT approval_instance_id,record_snapshot FROM multitable_record_approval_submissions WHERE sheet_id=$1 AND record_id=$2',
        [requests, recordId],
      )
      expect(saved.rows).toHaveLength(1)
      expect(saved.rows[0].approval_instance_id).toBe(instanceId)
      return saved.rows[0].record_snapshot[linkField]
    }
    expect(await snapshot()).toEqual(ids)
    const seats = await query(
      'SELECT assignee_id FROM approval_assignments WHERE instance_id=$1 AND is_active=true',
      [instanceId],
    )
    expect(seats.rows).toEqual([{ assignee_id: approver }])
    await request(api.url())
      .post(historyPath)
      .set(asActor(submitter))
      .send({ templateId, formData: { summary: manualSummary } })
      .expect(409)
    const readApproval = async () =>
      (await request(api.url()).get(instancePath).set('Authorization', approvalAuthorization).expect(200))
        .body
    expect((await readApproval()).formSnapshot).toEqual({ summary: manualSummary })

    if (decision === 'reject') {
      await request(api.url())
        .patch(recordPath)
        .set(asActor(submitter))
        .send({ sheetId: requests, data: { [linkField]: [ids[0]] } })
        .expect(200)
      expect(await readLinks()).toEqual([ids[0]])
      expect(await snapshot()).toEqual(ids)
      expect((await readApproval()).formSnapshot).toEqual({ summary: manualSummary })
    }
    const history = await request(api.url()).get(historyPath).set(asActor(submitter)).expect(200)
    expect(history.body.data.submissions).toHaveLength(1)
    const [submission] = history.body.data.submissions
    expect(submission.drift).toMatchObject({
      changed: decision === 'reject',
      changedFieldIds: decision === 'reject' ? [linkField] : [],
    })
    expect(submission).not.toHaveProperty('recordSnapshot')
    expect(submission).not.toHaveProperty('record_snapshot')
    for (const materialId of ids) expect(JSON.stringify(submission)).not.toContain(materialId)

    const status = decision === 'approve' ? 'approved' : 'rejected'
    const response = await request(api.url())
      .post(instancePath + '/actions')
      .set('Authorization', approvalAuthorization)
      .send({ action: decision, comment: '合成样例核对完成' })
      .expect(200)
    expect(response.body.status).toBe(status)
    await vi.waitFor(async () => {
      const outcome = await query(
        'SELECT status FROM multitable_record_approval_submissions WHERE sheet_id=$1 AND record_id=$2',
        [requests, recordId],
      )
      expect(outcome.rows).toEqual([{ status }])
      const notices = await query(
        "SELECT user_id,message FROM meta_record_subscription_notifications WHERE sheet_id=$1 AND record_id=$2 AND event_type='notification.sent'",
        [requests, recordId],
      )
      expect(notices.rows).toEqual([
        {
          user_id: submitter,
          message: decision === 'approve' ? '记录送审已通过' : '记录送审已驳回',
        },
      ])
    })

    const released = await query(
      'SELECT record_id FROM stock_prep_row_handoff_items WHERE sheet_id=$1 AND record_id=ANY($2::text[])',
      [materials, ids],
    )
    expect(released.rows).toEqual([])
    if (decision === 'approve') {
      const queue = await request(api.url()).get(handoffPath).set(asActor(handler)).expect(200)
      expect(queue.body.data.batches).toHaveLength(0)
      const handoff = await request(api.url())
        .post(handoffPath)
        .set(asActor(submitter))
        .send({ operationId: randomUUID(), recordIds: ids })
        .expect(200)
      const batchId: string = handoff.body.data.id
      const opened = await request(api.url())
        .get(handoffPath + '/' + batchId)
        .set(asActor(handler))
        .expect(200)
      expect(opened.body.data.rows.map((item: { recordId: string }) => item.recordId)).toEqual(ids)
      expect(opened.body.data.rows.every((item: { canHandle: boolean }) => item.canHandle)).toBe(true)
      expect(opened.body.data.notification.status).toBe('not_configured')
      const ledger = await query(
        `SELECT n.recipient,n.status FROM stock_prep_row_handoff_notices n
        JOIN stock_prep_row_handoff_events e ON e.operation_id=n.operation_id WHERE e.batch_id=$1`,
        [batchId],
      )
      expect(ledger.rows).toEqual([{ recipient: handler, status: 'not_configured' }])
    }
  })
})
