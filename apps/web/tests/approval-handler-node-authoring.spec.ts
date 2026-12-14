/**
 * Lock-3 — handler-node authoring PURE-function acceptance (no mount):
 *  - G-13: the handler assignee-source registry equals the DECLARED HANDLER_ASSIGNEE_SOURCE_KINDS
 *          set (base seven + Lock-2's two contact rows + Lock-3 §1.5's three forward rows, W1-1d)
 *          by exact-set equality (not count, not subset, not the full ApprovalAssigneeSourceKind
 *          union); mutations (drop an admitted kind, add continuous_managers / a "do NOT" kind)
 *          each fail.
 *  - G-20: a `handlerx` graph forces the template read-only; a `handler` graph is recognised and
 *          complex-preserved (never flattened).
 *  - edit-model round-trip: a handler graph seeds a handler edit and rebuilds byte-identically; the
 *    validate preview rejects an unadmitted kind on a handler and a bad handlerMode.
 *  - graphTopologyEdit.appendHandlerNode inserts a valid, roster-admissible handler.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
  assigneeSourceRoster,
  type ApprovalCapabilityRegistry,
} from '../src/approvals/approvalCapabilityRegistry'
import {
  approvalNodeEditsFromGraph,
  applyApprovalNodeEditsToGraph,
  validateApprovalNodeEdits,
} from '../src/approvals/approvalNodeEdit'
import {
  buildUpdateTemplatePayload,
  draftFromTemplate,
  isComplexApprovalGraph,
  unsupportedTemplateAuthoringReason,
  validateTemplateApprovalFlow,
} from '../src/approvals/templateAuthoring'
import { buildSimpleWorkflow, newSimpleWorkflow, SIMPLE_WORKFLOW_POLICY } from '../src/approvals/simpleWorkflow'
import { appendHandlerNode } from '../src/approvals/graphTopologyEdit'
import {
  HANDLER_ASSIGNEE_SOURCE_KINDS,
  type ApprovalGraph,
  type ApprovalTemplateDetailDTO,
} from '../src/types/approval'

const FORM_SCHEMA = { fields: [{ id: 'amount', type: 'number' as const, label: '金额' }] }

function handlerGraph(config: Record<string, unknown>): ApprovalGraph {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 's', config: {} },
      { key: 'handler_h', type: 'handler', name: '办理', config: config as any },
      { key: 'end', type: 'end', name: 'e', config: {} },
    ],
    edges: [
      { key: 's2h', source: 'start', target: 'handler_h' },
      { key: 'h2e', source: 'handler_h', target: 'end' },
    ],
  }
}
function template(graph: ApprovalGraph): ApprovalTemplateDetailDTO {
  return {
    id: 't', key: 'k', name: 'n', description: null, category: null,
    visibilityScope: { type: 'all', ids: [] }, slaHours: null, status: 'draft',
    activeVersionId: null, latestVersionId: null, createdAt: '', updatedAt: '',
    formSchema: FORM_SCHEMA as any, approvalGraph: graph,
  }
}

describe('independent handler authoring', () => {
  const graph = handlerGraph({
    assigneeSources: [{ kind: 'static_user', userIds: ['a', 'b'] }],
    handlerMode: 'all', handlerWorkMode: 'independent',
    fieldPermissions: [{ fieldId: 'amount', access: 'editable' }],
  })

  it.each([false, true])('keeps a simple independent template intact on an advanced rename (dynamic owners %s)', batchOwners => {
    const simple = newSimpleWorkflow(batchOwners)
    simple.name = '项目验收'
    simple.steps[0].workMode = 'independent'
    if (!batchOwners) simple.steps[0].userIds = ['one', 'two']
    const input = { ...template(graph), ...buildSimpleWorkflow(simple), policy: SIMPLE_WORKFLOW_POLICY }
    expect(unsupportedTemplateAuthoringReason(input)).toBeNull()
    const draft = draftFromTemplate(input)
    draft.name = '设备验收'
    expect(validateTemplateApprovalFlow(draft)).toEqual([])
    const output = buildUpdateTemplatePayload(draft)
    expect(output.approvalGraph).toEqual(input.approvalGraph)
    expect(output.formSchema).toMatchObject(input.formSchema)
  })

  it('retains independent results through advanced editing, rejecting any submission and deduplication', () => {
    expect(unsupportedTemplateAuthoringReason(template(graph))).toBeNull()
    const draft = draftFromTemplate(template(graph))
    const edits = draft.approvalNodeEdits!
    expect(edits.handler_h.handlerWorkMode).toBe('independent')
    expect(validateTemplateApprovalFlow(draft)).toEqual([])
    expect(applyApprovalNodeEditsToGraph(graph, edits)).toEqual(graph)
    edits.handler_h.opinionRequired = true
    expect(applyApprovalNodeEditsToGraph(graph, edits).nodes[1].config).toMatchObject({
      handlerWorkMode: 'independent', opinionRequired: true, handlerMode: 'all',
    })
    edits.handler_h.handlerMode = 'any'
    expect(validateApprovalNodeEdits(edits).join(' ')).toContain('需全员提交')
    edits.handler_h.handlerMode = 'all'
    draft.handlerDedup = 'adjacent'
    expect(validateTemplateApprovalFlow(draft).join(' ')).toContain('每步分别办理')
  })

  it('allows one form-user source and protects it, or one group of distinct fixed users', () => {
    const edits = approvalNodeEditsFromGraph(graph)
    const edit = edits.handler_h
    edit.assigneeSources = [{ kind: 'form_field_user', fieldId: 'owner' }]
    expect(validateApprovalNodeEdits(edits)).toEqual([])
    for (const access of ['required', 'editable'] as const) {
      edit.fieldPermissions = [{ fieldId: 'owner', access }]
      expect(validateApprovalNodeEdits(edits).join(' ')).toContain('不能修改办理人来源字段')
    }
    edit.fieldPermissions = [{ fieldId: 'owner', access: 'readonly' }]
    expect(validateApprovalNodeEdits(edits)).toEqual([])
    edit.assigneeSources.push({ kind: 'static_user', userIds: ['a', 'b'] })
    expect(validateApprovalNodeEdits(edits).join(' ')).toContain('独立并行办理只能选择')
    edit.assigneeSources = [{ kind: 'requester' }]
    expect(validateApprovalNodeEdits(edits).join(' ')).toContain('独立并行办理只能选择')
    for (const userIds of [['a'], ['a', 'a'], ['a', ' '], ['a', 'b', 'a']]) {
      edit.assigneeSources = [{ kind: 'static_user', userIds }]
      expect(validateApprovalNodeEdits(edits).join(' ')).toContain('独立并行办理只能选择')
    }
  })
})

describe('Lock-3 G-13 — handler assignee-source registry exact set', () => {
  it('the registry roster for `handler` equals the declared HANDLER_ASSIGNEE_SOURCE_KINDS constant by exact set equality', () => {
    const roster = assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler').map((c) => c.kind)
    expect(new Set(roster)).toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
    expect(roster).toHaveLength(HANDLER_ASSIGNEE_SOURCE_KINDS.length)
    // NOT the full approval union: strictly fewer kinds than the approval roster.
    const approvalRoster = assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'approval').map((c) => c.kind)
    expect(roster.length).toBeLessThan(approvalRoster.length)
    expect(roster).not.toContain('continuous_managers')
    // W1-1d — Lock-3 §1.5 forward rows (RATIFIED), quoted: "`user_group` (K1), `requester_choice`
    // (K2) and `dept_head_at_level` (K5-b) ADMIT (corpus C-2 lists 用户组 / 提交人自选);
    // `prior_node_approver` (K3) and `continuous_dept_heads` (K4) do NOT". The three ADMIT rows
    // are IN the handler roster (each landed together with its backend create/publish collector
    // arm — the kind alone would resolve EMPTY at dispatch); the two "do NOT" kinds stay out.
    expect(roster).toContain('user_group')
    expect(roster).toContain('requester_choice')
    expect(roster).toContain('dept_head_at_level')
    expect(roster).not.toContain('prior_node_approver')
    expect(roster).not.toContain('continuous_dept_heads')
  })

  it('mutation 1 — dropping an admitted kind fails the exact-set check', () => {
    const dropped: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { handler: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler').filter((c) => c.kind !== 'requester') },
      operationPoliciesByNodeType: {},
    }
    const roster = assigneeSourceRoster(dropped, 'handler').map((c) => c.kind)
    expect(new Set(roster)).not.toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
  })

  it('mutation 2 — adding continuous_managers fails the exact-set check', () => {
    const added: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { handler: [...assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler'), { kind: 'continuous_managers', label: '连续多级上级' }] },
      operationPoliciesByNodeType: {},
    }
    const roster = assigneeSourceRoster(added, 'handler').map((c) => c.kind)
    expect(new Set(roster)).not.toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
  })

  // Lock-1 §K4 `continuous_dept_heads`: Lock-3 §1.5 names it "do NOT" for `handler` — so
  // "adding" it must fail the exact-set check exactly like mutation 2's continuous_managers, not
  // be silently accepted as a legitimate widening. (Before W1-1d this slot probed
  // dept_head_at_level, which the ratified forward row now admits — see the roster test above.)
  it('mutation 3 — adding continuous_dept_heads (Lock-1 §K4, Lock-3 §1.5 "do NOT") fails the exact-set check', () => {
    const added: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { handler: [...assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler'), { kind: 'continuous_dept_heads', label: '连续多级部门负责人' }] },
      operationPoliciesByNodeType: {},
    }
    const roster = assigneeSourceRoster(added, 'handler').map((c) => c.kind)
    expect(new Set(roster)).not.toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
  })

  // W1-1d: G-13's "drop one admitted kind" over the forward rows — dropping any one of the three
  // W1-1d kinds must fail the exact-set check (the roster test above pins their presence; this
  // pins that the exact-set check, not merely a toContain, is what guards them).
  it('mutation 5 — dropping a W1-1d forward kind (requester_choice / user_group / dept_head_at_level) fails the exact-set check', () => {
    for (const kind of ['requester_choice', 'user_group', 'dept_head_at_level'] as const) {
      const dropped: ApprovalCapabilityRegistry = {
        assigneeSourcesByNodeType: { handler: assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler').filter((c) => c.kind !== kind) },
        operationPoliciesByNodeType: {},
      }
      const roster = assigneeSourceRoster(dropped, 'handler').map((c) => c.kind)
      expect(new Set(roster), kind).not.toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
    }
  })

  // Lock-1 §K3: prior_node_approver has NO handler row in Lock-3 §1.5 (not even forward) —
  // "adding" it must fail the exact-set check exactly like the probes above.
  it('mutation 4 — adding prior_node_approver (Lock-1 §K3, no handler row exists) fails the exact-set check', () => {
    const added: ApprovalCapabilityRegistry = {
      assigneeSourcesByNodeType: { handler: [...assigneeSourceRoster(DEFAULT_APPROVAL_CAPABILITY_REGISTRY, 'handler'), { kind: 'prior_node_approver', label: '节点审批人' }] },
      operationPoliciesByNodeType: {},
    }
    const roster = assigneeSourceRoster(added, 'handler').map((c) => c.kind)
    expect(new Set(roster)).not.toEqual(new Set(HANDLER_ASSIGNEE_SOURCE_KINDS))
  })
})

describe('Lock-3 G-20 — handler recognised vs unknown type', () => {
  it('positive control: a `handler` graph is NOT unsupported (editable) and IS complex (canvas-preserved)', () => {
    const graph = handlerGraph({ assigneeSources: [{ kind: 'requester' }] })
    expect(unsupportedTemplateAuthoringReason(template(graph))).toBeNull()
    expect(isComplexApprovalGraph(graph)).toBe(true)
  })

  it('a `handlerx` (unknown) node forces the whole template read-only (fail-closed)', () => {
    const graph = handlerGraph({ assigneeSources: [{ kind: 'requester' }] })
    ;(graph.nodes[1] as { type: string }).type = 'handlerx'
    expect(unsupportedTemplateAuthoringReason(template(graph))).not.toBeNull()
  })
})

describe('Lock-3 — handler edit-model round-trip + validate', () => {
  it('seeds a handler edit (nodeType/handlerMode/opinionRequired) and rebuilds byte-identically', () => {
    const graph = handlerGraph({ assigneeSources: [{ kind: 'static_user', userIds: ['u1'] }], handlerMode: 'any', opinionRequired: true, fieldPermissions: [{ fieldId: 'amount', access: 'readonly' }] })
    const edits = approvalNodeEditsFromGraph(graph)
    expect(edits.handler_h.nodeType).toBe('handler')
    expect(edits.handler_h.handlerMode).toBe('any')
    expect(edits.handler_h.opinionRequired).toBe(true)
    // untouched round-trip is byte-identical.
    expect(applyApprovalNodeEditsToGraph(graph, edits)).toEqual(graph)
  })

  it('a handler edit NEVER emits approval-node keys even when the seed carries none', () => {
    const graph = handlerGraph({ assigneeSources: [{ kind: 'requester' }], handlerMode: 'all' })
    const rebuilt = applyApprovalNodeEditsToGraph(graph, approvalNodeEditsFromGraph(graph))
    const cfg = rebuilt.nodes[1].config as Record<string, unknown>
    expect(cfg.approvalMode).toBeUndefined()
    expect(cfg.emptyAssigneePolicy).toBeUndefined()
    expect(cfg.autoApprovalPolicy).toBeUndefined()
    expect(cfg.assigneeSources).toBeTruthy()
  })

  it('validate flags an unadmitted kind and a bad handlerMode on a handler edit; a valid handler passes', () => {
    const bad = validateApprovalNodeEdits({ handler_h: { nodeKey: 'handler_h', nodeType: 'handler', assigneeSources: [{ kind: 'continuous_managers', levels: 2 } as any], handlerMode: 'sequential' as any } })
    expect(bad.length).toBeGreaterThan(0)
    const ok = validateApprovalNodeEdits({ handler_h: { nodeKey: 'handler_h', nodeType: 'handler', assigneeSources: [{ kind: 'requester' }], handlerMode: 'all' } })
    expect(ok).toEqual([])
  })

  // Fix-round follow-up (gate P2-2's handler/nodeType note): §1.2 forbids `timeout`/`approvalThreshold`
  // on a handler config outright — backend `APPROVAL_HANDLER_CONFIG_INVALID`
  // (ApprovalProductService.ts :2449). A stray value on the edit model (no current producer — the
  // render gate is `v-if="node.type === 'approval'"` and the setters are approval-node-only in
  // practice today) must fail this preview rather than silently pass it as `ok` above does.
  it('validate rejects a timeout / approvalThreshold on a handler edit (approval-node-only keys)', () => {
    const withTimeout = validateApprovalNodeEdits({
      handler_h: { nodeKey: 'handler_h', nodeType: 'handler', assigneeSources: [{ kind: 'requester' }], handlerMode: 'all', timeout: { afterMinutes: 30, effect: 'remind' } },
    })
    expect(withTimeout.some((e) => e.includes('不支持节点超时'))).toBe(true)
    const withThreshold = validateApprovalNodeEdits({
      handler_h: { nodeKey: 'handler_h', nodeType: 'handler', assigneeSources: [{ kind: 'requester' }], handlerMode: 'all', approvalThreshold: 2 },
    })
    expect(withThreshold.some((e) => e.includes('不支持门槛会签人数'))).toBe(true)
  })
})

describe('Lock-3 — graphTopologyEdit.appendHandlerNode', () => {
  it('inserts a handler node on a linear edge with a roster-admissible default roster', () => {
    const base: ApprovalGraph = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [{ key: 's2e', source: 'start', target: 'end' }],
    }
    const next = appendHandlerNode(base, 'start')
    const handler = next.nodes.find((n) => n.type === 'handler')
    expect(handler).toBeTruthy()
    const sources = (handler!.config as { assigneeSources: Array<{ kind: string }> }).assigneeSources
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.every((s) => (HANDLER_ASSIGNEE_SOURCE_KINDS as readonly string[]).includes(s.kind))).toBe(true)
    // the original edge is spliced: start → handler → end (single-out preserved).
    expect(next.edges).toHaveLength(2)
  })
})
