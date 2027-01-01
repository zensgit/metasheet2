import { describe, expect, it, vi } from 'vitest'
import { readBatchApprovalChoice } from '../../src/multitable/automation-batch-approval'
import { approvalFailure } from '../../src/multitable/automation-batch-approval-worker'
import { BatchPushError } from '../../src/multitable/batch-push'

vi.mock('../../src/multitable/automation-approval-template-access', () => ({
  canReadApprovalTemplateForAutomation: async () => true,
}))

const templateId = '6cbe67ee-153c-4473-98c2-906e0b0a16d3'
const definitionId = 'e088d766-bf78-4883-845d-10732c2e4f12'

function fixture() {
  const data = {
    version: 1, linked: true, published: true, definitionId,
    workflow: { templateId } as { templateId: string; ownerFieldId?: string },
    fields: [] as unknown[], sources: [] as unknown[], posts: [] as unknown[],
  }
  const query = async (sql: string) => {
    if (sql.includes('FROM multitable_batch_workflow_links')) return { rows: data.linked ? [{
      version: data.version, links: [{ templateId, definitionId, posts: data.posts }],
    }] : [] }
    if (sql.includes('FROM multitable_batch_result_configs')) return { rows: [{
      version: data.version, workflow: data.workflow, handler_results: null,
    }] }
    if (sql.includes('FROM approval_templates')) return { rows: data.published ? [{
      id: data.definitionId, form_schema: { fields: data.fields },
      runtime_graph: { nodes: [{ key: 'review', type: 'approval', config: { assigneeSources: data.sources } }] },
    }] : [] }
    throw new Error('Unexpected query')
  }
  return { data, choose: (id = templateId) => readBatchApprovalChoice(query, 'sheet', 'creator', id) }
}

describe('合并审批的流程选择', () => {
  it('pins the current publication and link version, with no fallback while links exist', async () => {
    const { data, choose } = fixture()
    const initial = await choose()
    expect(initial.templateLink).toEqual({ templateId, definitionId, version: 1 })
    await expect(choose('other')).rejects.toThrow('关联')
    expect((await choose()).pin).toBe(initial.pin)
    data.version++
    expect((await choose()).pin).not.toBe(initial.pin)
    data.version--
    data.definitionId = '9ac2ffa7-fd2d-498c-807f-8c30e59766bb'
    expect((await choose()).pin).not.toBe(initial.pin)
    data.published = false
    await expect(choose()).rejects.toMatchObject({ code: 'BATCH_TEMPLATE_UNAVAILABLE' })
  })

  it('rejects post assignments and only permits the configured default when there are no links', async () => {
    const { data, choose } = fixture()
    data.posts.push({ nodeKey: 'review', userId: 'user', label: '审核',
      fields: [{ id: 'name', type: 'string', required: true }] })
    await expect(choose()).rejects.toThrow('岗位')
    data.linked = false
    await expect(choose('other')).rejects.toThrow('默认流程')
    expect((await choose()).templateLink).toBeUndefined()
    data.workflow.ownerFieldId = 'owner'
    await expect(choose()).rejects.toThrow('负责人')
  })

  it('requires an empty form to be valid without any requester choices', async () => {
    const { data, choose } = fixture()
    data.fields.push({ type: 'text', id: 'summary', label: '说明', required: true })
    await expect(choose()).rejects.toThrow('填写表单')
    data.fields = [{ type: 'text', id: 'summary', label: '说明', required: false }]
    expect((await choose()).definitionId).toBe(definitionId)
    data.sources.push({ kind: 'requester_choice' })
    await expect(choose()).rejects.toThrow('手动选择')
  })
})

describe('合并审批失败分类', () => {
  it('allows retries only for transient failures or a proven deletion, keeping raw errors out of the log', () => {
    for (const code of ['40P01', '40001', 'BATCH_BUSY', 'ETIMEDOUT']) {
      expect(approvalFailure({ code }, false)).toEqual({ status: 'failed', reason: 'internal_error', retry: true })
    }
    const stale = new BatchPushError(409, 'BATCH_RECORD_DELETED', 'record detail')
    expect(approvalFailure(stale, false)).toEqual({ status: 'failed', reason: 'approval_rows_changed' })
    expect(approvalFailure(stale, true)).toMatchObject({ retry: true })
    expect(approvalFailure(new BatchPushError(403, 'FORBIDDEN', 'denied'), true))
      .toEqual({ status: 'failed', reason: 'creator_unauthorized' })
    expect(approvalFailure({ code: 'BATCH_LINK_CHANGED' }, false))
      .toEqual({ status: 'failed', reason: 'approval_template_changed' })
    expect(approvalFailure({ code: 500, message: 'internal detail' }, false))
      .toEqual({ status: 'failed', reason: 'approval_failed' })
  })
})
