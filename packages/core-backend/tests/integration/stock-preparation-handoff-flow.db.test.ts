import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { db } from '../../src/db/db'
import { eventBus } from '../../src/integration/events/event-bus'
import { AutomationService } from '../../src/multitable/automation-service'
import type { QueryFn } from '../../src/multitable/record-write-service'
import {
  enqueueHandoffFlow,
  readHandoffFlows,
  reconcileHandoffFlows,
  startHandoffFlowRecovery,
  type HandoffEntryFlow,
  type HandoffFlowDeps,
} from '../../src/multitable/stock-preparation-handoff-flow'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { ApprovalBridgeService } from '../../src/services/ApprovalBridgeService'
import { canReadApprovalInstance } from '../../src/services/approval-instance-readability'
import {
  HandoffRefusal,
  loadBatch,
  recoverHandoffNotices,
  releaseHandoffEntry,
} from '../../src/multitable/stock-preparation-row-handoff'
import type { ApprovalNode, RuntimePolicy } from '../../src/types/approval-product'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) {
  throw new Error('The stock-preparation handoff flow DB gate requires DATABASE_URL')
}
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

suite('stock-preparation selected batch to native approval instance', () => {
  const seed = randomUUID().slice(0, 12)
  const sheetId = 'flow-sheet-' + seed
  const requester = 'flow-requester-' + seed
  const reviewer = 'flow-reviewer-' + seed
  const other = 'flow-other-' + seed
  const tenant = 'default'
  const templateIds: string[] = []
  const projectRole = 'flow-role-' + seed
  const product = new ApprovalProductService()
  const q: QueryFn = (sql, args) => poolManager.get().query(sql, args)
  const deps: HandoffFlowDeps = {
    query: q,
    transaction: async (work) => {
      await poolManager.get().transaction((client) => work(client.query))
    },
    authorize: async () => {},
    release: async (tx, flow) => {
      expect(flow.evidenceActorId).toBe(reviewer)
      const batch = await loadBatch(tx, flow.sheetId, flow.tenantId, flow.batchId)
      await releaseHandoffEntry(tx, batch, flow.id, flow.actorId)
    },
  }

  const reviewNode = (key: string, actor = reviewer): ApprovalNode => ({
    key,
    type: 'approval',
    name: key,
    config: {
      assigneeSources: [{ kind: 'static_user', userIds: [actor] }],
      approvalMode: 'single',
      emptyAssigneePolicy: 'error',
    },
  })
  const ccNode = (actor: string): ApprovalNode => ({
    key: 'notice',
    type: 'cc',
    name: 'notice',
    config: { targetType: 'user', targetIds: [actor] },
  })

  async function template(nodes: ApprovalNode[], policy: RuntimePolicy = { allowRevoke: true }) {
    const graph: ApprovalNode[] = [
      { key: 'start', type: 'start', name: 'start', config: {} },
      ...nodes,
      { key: 'end', type: 'end', name: 'end', config: {} },
    ]
    const created = await product.createTemplate({
      key: 'flow-' + randomUUID(),
      name: 'Selected materials',
      visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'summary', type: 'text', label: 'Selection' }] },
      approvalGraph: {
        nodes: graph,
        edges: graph.slice(1).map((node, i) => ({ key: 'edge' + i, source: graph[i].key, target: node.key })),
      },
    })
    templateIds.push(created.id)
    await product.publishTemplate(created.id, { policy })
    return created.id
  }

  async function batch() {
    const id = randomUUID()
    await q(
      `INSERT INTO stock_prep_row_handoffs(id,tenant_id,project_no,sheet_id,view_id,creator,steps,step_index)
      VALUES ($1,$2,$3,$3,'view',$4,$5::jsonb,1)`,
      [
        id,
        tenant,
        sheetId,
        requester,
        JSON.stringify([
          { key: 'prep_entry', handlerUserIds: [requester] },
          { key: 'process', handlerUserIds: [reviewer] },
        ]),
      ],
    )
    const ids = [3, 1, 8].map((n) => id + '-' + n)
    await q(
      `INSERT INTO stock_prep_row_handoff_items(batch_id,sheet_id,record_id,position,is_manual)
      SELECT $1,$2,r,i,false FROM unnest($3::text[]) WITH ORDINALITY t(r,i)`,
      [id, sheetId, ids],
    )
    return { id, ids }
  }
  async function enqueue(id: string, config: HandoffEntryFlow | { templateId: string }) {
    return poolManager.get().transaction(({ query: tx }) =>
      enqueueHandoffFlow(tx, {
        batchId: id,
        actorId: requester,
        phase: 'nodeKey' in config ? 'entry' : 'completion_cc',
        config,
      }),
    )
  }

  beforeAll(async () => {
    vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
    vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
    vi.stubEnv('PUBLIC_APP_URL', '')
    vi.stubEnv('APP_BASE_URL', '')
    await q('INSERT INTO roles(id,name,approval_usable) VALUES($1,$1,true)', [projectRole])
    for (const id of [requester, reviewer, other]) {
      await q(
        "INSERT INTO users(id,email,name,password_hash,role,is_active) VALUES($1,$2,$1,'test','user',true)",
        [id, id + '@example.invalid'],
      )
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [
        id,
        id === other ? 'other-' + seed : tenant,
      ])
      for (const code of ['approvals:write', 'approvals:act', 'approvals:read'])
        await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [id, code])
    }
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [sheetId])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$1,$1)', [sheetId])
  })
  afterAll(async () => {
    try {
      await poolManager.get().transaction(async ({ query: tx }) => {
        const batches = 'SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1'
        await tx(
          'DELETE FROM stock_prep_row_handoff_notices WHERE operation_id IN (SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id IN (' +
            batches +
            '))',
          [sheetId],
        )
        await tx('DELETE FROM stock_prep_row_handoff_events WHERE batch_id IN (' + batches + ')', [sheetId])
        await tx('DELETE FROM stock_prep_row_handoff_flows WHERE batch_id IN (' + batches + ')', [sheetId])
        await tx('DELETE FROM stock_prep_row_handoff_items WHERE batch_id IN (' + batches + ')', [sheetId])
        await tx('DELETE FROM stock_prep_row_handoffs WHERE sheet_id=$1', [sheetId])
        for (const table of ['approval_records', 'approval_assignments']) {
          await tx(
            'DELETE FROM ' +
              table +
              ' WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=ANY($1::uuid[]))',
            [templateIds],
          )
        }
        await tx('DELETE FROM approval_instances WHERE template_id=ANY($1::uuid[])', [templateIds])
        await tx('DELETE FROM approval_templates WHERE id=ANY($1::uuid[])', [templateIds])
        await tx('DELETE FROM meta_sheets WHERE id=$1', [sheetId])
        await tx('DELETE FROM meta_bases WHERE id=$1', [sheetId])
        for (const table of ['user_permissions', 'user_orgs'])
          await tx('DELETE FROM ' + table + ' WHERE user_id=ANY($1::text[])', [[requester, reviewer, other]])
        await tx('DELETE FROM user_roles WHERE role_id=$1', [projectRole])
        await tx('DELETE FROM roles WHERE id=$1', [projectRole])
        await tx('DELETE FROM users WHERE id=ANY($1::text[])', [[requester, reviewer, other]])
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each(['approve', 'reject'] as const)(
    'recovers committed creation and an offline %s decision across worker restarts',
    async (action) => {
      const templateId = await template([reviewNode('review')])
      const selected = await batch()
      const flowId = await enqueue(selected.id, {
        templateId,
        nodeKey: 'review',
        releaseOn: 'human_approved',
      })
      const report = vi.fn()
      let stop = startHandoffFlowRecovery(deps, report)
      try {
        await vi.waitFor(async () => {
          expect((await readHandoffFlows(q, selected.id)).entry?.status).toBe('pending')
        }, { timeout: 10_000 })
      } finally {
        await stop()
      }
      const bound = (await readHandoffFlows(q, selected.id)).entry!
      await product.dispatchAction(
        bound.instanceId!,
        { action, comment: 'Decision while recovery is stopped' },
        { userId: reviewer, permissions: ['approvals:act'], roles: ['user'] },
      )
      expect((await readHandoffFlows(q, selected.id)).entry?.status).toBe('pending')
      expect(
        (
          await q('SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id=$1', [
            selected.id,
          ])
        ).rows,
      ).toEqual([])
      stop = startHandoffFlowRecovery(deps, report)
      try {
        await vi.waitFor(async () => {
          expect((await readHandoffFlows(q, selected.id)).entry).toMatchObject({
            id: flowId,
            instanceId: bound.instanceId,
            attemptNo: 1,
            status: action === 'approve' ? 'released' : 'returned',
          })
        }, { timeout: 10_000 })
      } finally {
        await stop()
      }
      await startHandoffFlowRecovery(deps, report)()
      expect(report).not.toHaveBeenCalled()
      expect(
        (await q('SELECT id FROM approval_instances WHERE template_id=$1', [templateId])).rows,
      ).toEqual([{ id: bound.instanceId }])
      expect(
        (
          await q(
            'SELECT record_id FROM stock_prep_row_handoff_items WHERE batch_id=$1 ORDER BY position',
            [selected.id],
          )
        ).rows.map((row) => row.record_id),
      ).toEqual(selected.ids)
      expect(
        (await q('SELECT version FROM stock_prep_row_handoffs WHERE id=$1', [selected.id])).rows,
      ).toEqual([{ version: action === 'approve' ? 2 : 1 }])
      expect(
        (
          await q('SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id=$1', [
            selected.id,
          ])
        ).rows,
      ).toEqual(action === 'approve' ? [{ operation_id: flowId }] : [])
      expect(
        (
          await q('SELECT recipient FROM stock_prep_row_handoff_notices WHERE operation_id=$1', [
            flowId,
          ])
        ).rows,
      ).toEqual(action === 'approve' ? [{ recipient: reviewer }] : [])
    },
  )

  it('creates one completion CC from committed intent across worker restarts', async () => {
    const templateId = await template([ccNode(reviewer)])
    const selected = await batch()
    const flowId = await enqueue(selected.id, { templateId })
    const report = vi.fn()
    const stop = startHandoffFlowRecovery(deps, report)
    try {
      await vi.waitFor(async () => {
        expect((await readHandoffFlows(q, selected.id)).completionCc).toMatchObject({
          id: flowId,
          status: 'completed',
          attemptNo: 1,
        })
      }, { timeout: 10_000 })
    } finally {
      await stop()
    }
    await startHandoffFlowRecovery(deps, report)()
    expect(report).not.toHaveBeenCalled()
    const bound = (await readHandoffFlows(q, selected.id)).completionCc!
    expect(
      (await q('SELECT id FROM approval_instances WHERE template_id=$1', [templateId])).rows,
    ).toEqual([{ id: bound.instanceId }])
    expect(
      (
        await q(
          "SELECT metadata->>'targetId' AS recipient FROM approval_records WHERE instance_id=$1 AND action='cc'",
          [bound.instanceId],
        )
      ).rows,
    ).toEqual([{ recipient: reviewer }])
  })

  it('applies legacy material visibility to the shared summary and independent responses', async () => {
    const templateId = await template([{
      key: 'collect',
      type: 'handler',
      config: {
        assigneeSources: [{ kind: 'static_user', userIds: [requester, reviewer] }],
        handlerMode: 'all',
        handlerWorkMode: 'independent',
      },
    }])
    const selected = await batch()
    const flowId = await enqueue(selected.id, {
      templateId, nodeKey: 'collect', releaseOn: 'handler_completed', formDataMapping: { summary: 'batch.summary' },
    })
    await reconcileHandoffFlows(deps, flowId)
    const instanceId = (await readHandoffFlows(q, selected.id)).entry!.instanceId!
    await product.dispatchAction(instanceId,
      { action: 'handle', fieldWrites: { summary: 'Checked' } },
      { userId: reviewer, roles: ['user'] },
    )
    const bridge = new ApprovalBridgeService()
    expect((await bridge.getApproval(instanceId, requester))?.independentHandlerResults)
      .toMatchObject([{ actorId: reviewer, values: { summary: 'Checked' } }])

    // A legacy binding can contain row identifiers in every field mapped from batch.summary.
    await q("UPDATE approval_instances SET metadata=metadata-'stockPreparationMaterialIdsExcluded' WHERE id=$1", [instanceId])
    const masked = await bridge.getApproval(instanceId, requester)
    expect(masked?.formSnapshot).toEqual({})
    expect(masked).not.toHaveProperty('independentHandlerResults')
  })

  it('concurrent creation plus dropped response binds one instance, summarizes three rows, and releases only once', async () => {
    const templateId = await template([reviewNode('review'), reviewNode('later', requester)])
    const selected = await batch()
    const id = await enqueue(selected.id, {
      templateId,
      nodeKey: 'review',
      releaseOn: 'human_approved',
      formDataMapping: { summary: 'batch.summary' },
    })
    const read = vi
      .spyOn(ApprovalProductService.prototype, 'getApproval')
      .mockRejectedValueOnce(new Error('response lost after commit'))
    try {
      await Promise.all([reconcileHandoffFlows(deps, id), reconcileHandoffFlows(deps, id)])
    } finally {
      read.mockRestore()
    }
    const first = (await readHandoffFlows(q, selected.id)).entry!
    expect(first).toMatchObject({ status: 'pending', errorCode: null })
    const native = await q('SELECT id,form_snapshot,metadata FROM approval_instances WHERE template_id=$1', [
      templateId,
    ])
    expect(native.rows).toEqual([
      expect.objectContaining({
        id: first.instanceId,
        form_snapshot: { summary: '3 项物料' },
        metadata: expect.objectContaining({
          stockPreparationHandoffId: selected.id,
          stockPreparationFlowId: id,
          stockPreparationMaterialIdsExcluded: true,
        }),
      }),
    ])
    const decided = await product.dispatchAction(
      first.instanceId!,
      { action: 'approve' },
      { userId: reviewer, permissions: ['approvals:act'], roles: ['user'] },
    )
    expect(decided.status).toBe('pending')
    await Promise.all([reconcileHandoffFlows(deps, id), reconcileHandoffFlows(deps, id)])
    expect((await readHandoffFlows(q, selected.id)).entry?.status).toBe('released')
    await q(
      "UPDATE stock_prep_row_handoff_notices SET changed_at=now()-interval '1 minute' WHERE operation_id=$1",
      [id],
    )
    await recoverHandoffNotices(q)
    expect(
      (await q('SELECT recipient,status FROM stock_prep_row_handoff_notices WHERE operation_id=$1', [id]))
        .rows,
    ).toEqual([{ recipient: reviewer, status: 'not_configured' }])
    expect((await q('SELECT version FROM stock_prep_row_handoffs WHERE id=$1', [selected.id])).rows).toEqual([
      { version: 2 },
    ])
  })

  it('retains a native automatic approval as an audit result and keeps the human-only release closed', async () => {
    const templateId = await template([reviewNode('review', requester)], {
      allowRevoke: true,
      autoApproval: { mergeWithRequester: true, actorMode: 'original_approver' },
    })
    const selected = await batch()
    const id = await enqueue(selected.id, { templateId, releaseOn: 'human_approved', nodeKey: 'review' })
    await reconcileHandoffFlows(deps, id)
    await reconcileHandoffFlows(deps, id)
    expect((await readHandoffFlows(q, selected.id)).entry).toMatchObject({
      status: 'blocked',
      errorCode: 'HANDOFF_FLOW_NO_NODE_EVIDENCE',
    })
    expect((await q('SELECT version FROM stock_prep_row_handoffs WHERE id=$1', [selected.id])).rows).toEqual([
      { version: 1 },
    ])
  })

  it('binds two concurrent CC requests from the same user to their own batches and rejects a foreign recipient atomically', async () => {
    const templateId = await template([ccNode(reviewer)])
    const a = await batch(),
      b = await batch()
    const aId = await enqueue(a.id, { templateId }),
      bId = await enqueue(b.id, { templateId })
    await Promise.all([reconcileHandoffFlows(deps, aId), reconcileHandoffFlows(deps, bId)])
    const instances = await q(
      `SELECT i.metadata->>'stockPreparationHandoffId' AS batch_id,r.metadata->>'targetId' AS recipient
      FROM approval_instances i JOIN approval_records r ON r.instance_id=i.id AND r.action='cc' WHERE i.template_id=$1`,
      [templateId],
    )
    expect(instances.rows).toHaveLength(2)
    expect(instances.rows).toEqual(
      expect.arrayContaining([
        { batch_id: a.id, recipient: reviewer },
        { batch_id: b.id, recipient: reviewer },
      ]),
    )
    const invalid = await template([ccNode(other)])
    const denied = await batch()
    const deniedId = await enqueue(denied.id, { templateId: invalid })
    await reconcileHandoffFlows(deps, deniedId)
    expect((await readHandoffFlows(q, denied.id)).completionCc).toMatchObject({
      status: 'blocked',
      instanceId: null,
      errorCode: 'HANDOFF_FLOW_RECIPIENT_UNAVAILABLE',
    })
    expect((await q('SELECT id FROM approval_instances WHERE template_id=$1', [invalid])).rows).toHaveLength(
      0,
    )
  })
  function handler(key: string): ApprovalNode {
    return {
      key,
      type: 'handler',
      name: key,
      config: { assigneeSources: [{ kind: 'static_user', userIds: [reviewer] }] },
    }
  }

  const actor = { userId: reviewer, roles: ['user'], permissions: ['approvals:act'] }
  async function pending(
    nodes: ApprovalNode[],
    releaseOn: HandoffEntryFlow['releaseOn'],
    nodeKey: string,
    policy?: RuntimePolicy,
  ) {
    const templateId = await template(nodes, policy)
    const selected = await batch()
    const config = { templateId, nodeKey, releaseOn }
    const id = await enqueue(selected.id, config)
    await reconcileHandoffFlows(deps, id)
    const entry = (await readHandoffFlows(q, selected.id)).entry!
    expect(entry.status).toBe('pending')
    return { id, instanceId: entry.instanceId!, selected, config }
  }

  it('waits for a fresh node after a return, and ignores an approval that predates a later form edit', async () => {
    const ret = await pending([reviewNode('gate'), reviewNode('final')], 'human_approved', 'gate')
    await product.dispatchAction(ret.instanceId, { action: 'approve' }, actor)
    await product.dispatchAction(
      ret.instanceId,
      { action: 'return', targetNodeKey: 'gate', comment: 'Review again' },
      actor,
    )
    await reconcileHandoffFlows(deps, ret.id)
    expect((await readHandoffFlows(q, ret.selected.id)).entry?.status).toBe('pending')
    await product.dispatchAction(ret.instanceId, { action: 'approve' }, actor)
    await reconcileHandoffFlows(deps, ret.id)
    expect((await readHandoffFlows(q, ret.selected.id)).entry?.status).toBe('released')

    const edit = await pending([reviewNode('gate'), handler('revise')], 'human_approved', 'gate')
    await product.dispatchAction(edit.instanceId, { action: 'approve' }, actor)
    await product.dispatchAction(
      edit.instanceId,
      { action: 'handle', fieldWrites: { summary: 'Changed after approval' } },
      actor,
    )
    await reconcileHandoffFlows(deps, edit.id)
    expect((await readHandoffFlows(q, edit.selected.id)).entry).toMatchObject({
      status: 'blocked',
      errorCode: 'HANDOFF_FLOW_NO_NODE_EVIDENCE',
    })
  })

  it.each([false, true])('releases on the named handler completion (native dedup %s)', async (reuse) => {
    const gate = await pending(
      reuse ? [handler('first'), handler('gate')] : [handler('gate')],
      'handler_completed',
      'gate',
      { allowRevoke: true, handlerDedup: reuse ? 'adjacent' : 'none' },
    )
    await product.dispatchAction(gate.instanceId, { action: 'handle' }, actor)
    await reconcileHandoffFlows(deps, gate.id)
    expect((await readHandoffFlows(q, gate.selected.id)).entry?.status).toBe('released')
    const proof = await q(
      `SELECT r.action,r.metadata FROM stock_prep_row_handoff_flows f JOIN approval_records r ON r.id=f.evidence_record_id WHERE f.id=$1`,
      [gate.id],
    )
    expect(proof.rows).toEqual([
      expect.objectContaining({
        action: 'handle',
        metadata: expect.objectContaining({ nodeKey: 'gate', ...(reuse ? { autoHandled: true } : {}) }),
      }),
    ])
  })

  it('resumes an approved binding after its reviewer regains access without a second native approval', async () => {
    const gate = await pending([reviewNode('review')], 'human_approved', 'review')
    await product.dispatchAction(gate.instanceId, { action: 'approve' }, actor)
    await reconcileHandoffFlows(
      {
        ...deps,
        authorize: async () => {
          throw new HandoffRefusal(403, 'FORBIDDEN', 'Access changed')
        },
      },
      gate.id,
    )
    expect((await readHandoffFlows(q, gate.selected.id)).entry).toMatchObject({
      status: 'blocked',
      instanceId: gate.instanceId,
    })
    const retry = await poolManager.get().transaction(({ query: tx }) =>
      enqueueHandoffFlow(tx, {
        batchId: gate.selected.id,
        actorId: requester,
        phase: 'entry',
        retryOf: gate.id,
      }),
    )
    expect(retry).toBe(gate.id)
    await reconcileHandoffFlows(deps, retry)
    expect((await readHandoffFlows(q, gate.selected.id)).entry).toMatchObject({
      status: 'released',
      attemptNo: 1,
      instanceId: gate.instanceId,
    })
    expect(
      (await q('SELECT id FROM approval_instances WHERE template_id=$1', [gate.config.templateId])).rows,
    ).toEqual([{ id: gate.instanceId }])
  })

  it('pins the published definition until explicit retry and rejects unknown mapped form fields', async () => {
    const templateId = await template([reviewNode('review')])
    const selected = await batch()
    await expect(
      enqueue(selected.id, {
        templateId,
        nodeKey: 'review',
        releaseOn: 'human_approved',
        formDataMapping: { missing: 'batch.id' },
      }),
    ).rejects.toMatchObject({ code: 'HANDOFF_FLOW_FORM_MAPPING_INVALID' })
    const previous = await enqueue(selected.id, {
      templateId,
      nodeKey: 'review',
      releaseOn: 'human_approved',
    })
    await product.updateTemplate(templateId, {
      formSchema: {
        fields: [
          { id: 'summary', label: 'Summary', type: 'text' },
          { id: 'remark', label: 'Remark', type: 'text' },
        ],
      },
    })
    await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    await reconcileHandoffFlows(deps, previous)
    expect((await readHandoffFlows(q, selected.id)).entry).toMatchObject({
      status: 'blocked',
      errorCode: 'HANDOFF_FLOW_TEMPLATE_CHANGED',
      instanceId: null,
    })
    const retry = await poolManager.get().transaction(({ query: tx }) =>
      enqueueHandoffFlow(tx, {
        batchId: selected.id,
        actorId: requester,
        phase: 'entry',
        retryOf: previous,
        config: { templateId, nodeKey: 'review', releaseOn: 'human_approved' },
      }),
    )
    expect(retry).not.toBe(previous)
    await reconcileHandoffFlows(deps, retry)
    expect((await readHandoffFlows(q, selected.id)).entry).toMatchObject({ status: 'pending', attemptNo: 2 })
  })

  it('pins later seats, transfers, CC recipients and newly granted roles even with the global org pin disabled', async () => {
    const gate = await pending([reviewNode('gate'), ccNode(other)], 'human_approved', 'gate')
    await expect(
      product.dispatchAction(
        gate.instanceId,
        { action: 'transfer', targetUserId: other, comment: 'Transfer' },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'HANDOFF_FLOW_RECIPIENT_UNAVAILABLE' })
    await expect(product.dispatchAction(gate.instanceId, { action: 'approve' }, actor)).rejects.toMatchObject(
      { code: 'HANDOFF_FLOW_RECIPIENT_UNAVAILABLE' },
    )
    const preserved = await q('SELECT status,current_node_key FROM approval_instances WHERE id=$1', [
      gate.instanceId,
    ])
    expect(preserved.rows).toEqual([{ status: 'pending', current_node_key: 'gate' }])
    expect(
      (await q("SELECT id FROM approval_records WHERE instance_id=$1 AND action='cc'", [gate.instanceId]))
        .rows,
    ).toHaveLength(0)

    await q('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [reviewer, projectRole])
    const roleNode: ApprovalNode = {
      ...reviewNode('role'),
      config: { assigneeSources: [{ kind: 'static_role', roleIds: [projectRole] }], approvalMode: 'single' },
    }
    const roleGate = await pending([roleNode], 'human_approved', 'role')
    // A foreign user gains the same role after the native instance already exists.
    await q('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [other, projectRole])
    expect(await canReadApprovalInstance(poolManager.get(), other, roleGate.instanceId)).toBe(false)
    const bridge = new ApprovalBridgeService()
    expect(await bridge.getApproval(roleGate.instanceId, other, [projectRole])).toBeNull()
    expect(await product.getApproval(roleGate.instanceId, other, [projectRole])).toBeNull()
    const scoped = await bridge.listApprovals({
      actorId: other,
      actorRoles: [projectRole],
      actorPermissions: ['approvals:read'],
      limit: 100,
    })
    expect(scoped.data.map((row) => row.id)).not.toContain(roleGate.instanceId)
    await expect(
      product.dispatchAction(
        roleGate.instanceId,
        { action: 'approve' },
        { userId: other, roles: [projectRole], permissions: ['approvals:act'] },
      ),
    ).rejects.toMatchObject({ statusCode: 404 })
    expect(await canReadApprovalInstance(poolManager.get(), reviewer, roleGate.instanceId)).toBe(true)
  })
  it('dispatches bound completion and task rules only on the original live sheet and for an active project tenant member', async () => {
    const gate = await pending([reviewNode('gate')], 'human_approved', 'gate')
    const ordinary = await product.createApproval(
      { templateId: gate.config.templateId, formData: {} },
      { userId: requester, roles: ['user'], permissions: ['approvals:write'] },
    )
    const broken = await product.createApproval(
      { templateId: gate.config.templateId, formData: {} },
      { userId: requester, roles: ['user'], permissions: ['approvals:write'] },
    )
    const setFlowMarker = `UPDATE approval_instances
      SET metadata=metadata||jsonb_build_object('stockPreparationFlowId',$2::text) WHERE id=$1`
    // This marked instance has no binding of its own.
    await q(setFlowMarker, [broken.id, gate.id])
    const secondSheet = sheetId + '-second'
    const missingInstance = randomUUID()
    const ruleIds: string[] = []
    const service = new AutomationService(eventBus, db!, (sql, params) =>
      poolManager.get().query(sql, params),
    )
    const queries = vi.spyOn(pg.Client.prototype, 'query')
    const queriedStockTables = () =>
      queries.mock.calls.some(([query]) => /\bstock_prep_/i.test(typeof query === 'string' ? query : query.text))
    try {
      await q('INSERT INTO meta_sheets(id,name,base_id) VALUES($1,$1,$2)', [secondSheet, sheetId])
      for (const trigger of ['approval.completed', 'approval.task_created']) {
        const ids: string[] = []
        for (const [sheet, owner] of [
          [sheetId, requester],
          [secondSheet, requester],
          [sheetId, other],
        ]) {
          const id = randomUUID()
          ids.push(id)
          ruleIds.push(id)
          await q(
            `INSERT INTO automation_rules(id,sheet_id,name,trigger_type,trigger_config,action_type,action_config,enabled,created_by)
            VALUES($1,$2,'R87 scope',$3,$4::jsonb,'send_notification','{}',true,$5)`,
            [id, sheet, trigger, JSON.stringify({ templateId: gate.config.templateId }), owner],
          )
        }
        const load =
          trigger === 'approval.completed'
            ? service.loadEnabledApprovalCompletedRules.bind(service)
            : service.loadEnabledApprovalTaskCreatedRules.bind(service)
        expect(await load(gate.config.templateId, broken.id)).toEqual([])
        queries.mockClear()
        expect((await load(gate.config.templateId, gate.instanceId)).map((rule) => rule.id)).toEqual([ids[0]])
        expect(queriedStockTables()).toBe(true)
        queries.mockClear()
        for (const instanceId of [ordinary.id, missingInstance]) {
          expect((await load(gate.config.templateId, instanceId)).map((rule) => rule.id).sort()).toEqual(
            [...ids].sort(),
          )
        }
        expect(queriedStockTables()).toBe(false)
      }
      // A binding for this instance exists, but its ID disagrees with the marker.
      await q(setFlowMarker, [gate.instanceId, randomUUID()])
      expect(await service.loadEnabledApprovalCompletedRules(gate.config.templateId, gate.instanceId)).toEqual([])
      expect(await service.loadEnabledApprovalTaskCreatedRules(gate.config.templateId, gate.instanceId)).toEqual([])
      await q(setFlowMarker, [gate.instanceId, gate.id])
      await q('UPDATE stock_prep_row_handoffs SET project_sealed_at=now() WHERE id=$1', [gate.selected.id])
      expect(
        await service.loadEnabledApprovalCompletedRules(gate.config.templateId, gate.instanceId),
      ).toEqual([])
      expect(
        await service.loadEnabledApprovalTaskCreatedRules(gate.config.templateId, gate.instanceId),
      ).toEqual([])
    } finally {
      queries.mockRestore()
      await q('DELETE FROM automation_rules WHERE id=ANY($1::text[])', [ruleIds])
      await q('DELETE FROM meta_sheets WHERE id=$1', [secondSheet])
    }
  })
})
