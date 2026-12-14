import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import net from 'net'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import { ensureApprovalSchemaReady, grantApprovalWriteForIntegrationActor } from '../helpers/approval-schema-bootstrap'

/**
 * L6-P1 (docs/development/approval-lock6-requester-global-policy-20260817.md §1) — real-DB,
 * whole-HTTP-stack proof that the template-authoring policy carrier round-trips SERVER-TRUTHFULLY,
 * not merely inside an FE-local pure function. Two shipped bugs made this NOT hold before this fix:
 *
 *   (1) `ApprovalTemplateDetailDTO` carried no `policy` field at all, so the authoring editor had
 *       nothing to hydrate `allowRevoke` from and hardcoded `true`;
 *   (2) `updateTemplate` (the PATCH `persistDraft()` calls before every publish) hardcoded its
 *       response's `publishedDefinition: null` REGARDLESS of the template's actual active
 *       published definition — so even a correct FE merge would have been handed a `null`
 *       `originalPolicy` to merge onto, one PATCH before the republish that needed it.
 *
 * This suite replays the REAL `confirmPublish` sequence — publish, GET (hydrate), PATCH
 * (persistDraft, unconditionally sent with formSchema+approvalGraph exactly like the FE's
 * `buildUpdateTemplatePayload`, so it takes the SAME "create a new draft version" branch the real
 * editor takes on every save), merge (the FE's `buildPublishPolicy` logic reproduced verbatim),
 * republish — and asserts an API-set `policy.autoApproval` (unreachable from any UI in this slice)
 * survives untouched while the editor-owned `allowRevoke` changes exactly when the editor changes
 * it (gates P-1 and P-2, docs/development/approval-lock6-requester-global-policy-20260817.md §3).
 */
const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const TS = Date.now()
const REQ = `l6p1-req-${TS}`

async function canListen(): Promise<boolean> {
  return await new Promise((r) => {
    const s = net.createServer()
    s.once('error', () => r(false))
    s.listen(0, '127.0.0.1', () => s.close(() => r(true)))
  })
}
async function tok(base: string, userId: string): Promise<string> {
  await grantApprovalWriteForIntegrationActor(userId)
  const res = await fetch(`${base}/api/auth/dev-token?userId=${encodeURIComponent(userId)}&roles=admin&perms=${encodeURIComponent('*:*')}`)
  return ((await res.json()) as { token: string }).token
}
async function req(base: string, path: string, token: string, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

const FORM_SCHEMA = { fields: [{ id: 'reason', type: 'text', label: 'r', required: true }] }
const LINEAR_GRAPH = {
  nodes: [
    { key: 'start', type: 'start', name: 's', config: {} },
    { key: 'approval_1', type: 'approval', name: 'a', config: { assigneeSources: [{ kind: 'static_user', userIds: [REQ] }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
    { key: 'end', type: 'end', name: 'e', config: {} },
  ],
  edges: [
    { key: 's2a', source: 'start', target: 'approval_1' },
    { key: 'a2e', source: 'approval_1', target: 'end' },
  ],
}

type PolicyBody = { allowRevoke: boolean; revokeBeforeNodeKeys?: string[]; autoApproval?: Record<string, unknown> }
type TemplateDetailBody = { id: string; name: string; revision: string; latestVersionId: string; activeVersionId: string | null; policy: PolicyBody | null; formSchema: unknown; approvalGraph: unknown }

// Reproduces `buildPublishPolicy` (apps/web/src/approvals/templateAuthoring.ts) exactly: MERGE
// onto the persisted policy, overlay only the editor-owned `allowRevoke`. This is the FE-side half
// of the fix, replayed here so the real-DB test proves the FULL round trip, not just the backend
// half in isolation.
function buildPublishPolicyFromDetail(detail: TemplateDetailBody, allowRevoke: boolean): PolicyBody {
  return { ...(detail.policy ?? {}), allowRevoke }
}

const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

describeIfDatabase('L6-P1 policy carrier — real-DB publish/hydrate/PATCH/republish round trip', () => {
  let server: MetaSheetServer | undefined
  let base = ''
  let reqTok = ''

  async function createTemplate(key: string): Promise<string> {
    const created = await req(base, '/api/approval-templates', reqTok, {
      method: 'POST',
      body: { key, name: key, formSchema: FORM_SCHEMA, approvalGraph: LINEAR_GRAPH },
    })
    expect(created.status, await created.clone().text()).toBe(201)
    return ((await created.json()) as { id: string }).id
  }
  async function publish(tid: string, policy: PolicyBody): Promise<Response> {
    return req(base, `/api/approval-templates/${tid}/publish`, reqTok, { method: 'POST', body: { policy } })
  }
  async function getDetail(tid: string): Promise<TemplateDetailBody> {
    const res = await req(base, `/api/approval-templates/${tid}`, reqTok)
    expect(res.status, await res.clone().text()).toBe(200)
    return (await res.json()) as TemplateDetailBody
  }
  // Mirrors the real FE's `persistDraft()` → PATCH with buildUpdateTemplatePayload, which ALWAYS
  // includes formSchema+approvalGraph (buildUpdateTemplatePayload = buildCreateTemplatePayload) —
  // so this always takes updateTemplate's "create a new draft version" branch, exactly like a real
  // editor save, never the version-unchanged branch.
  async function patchNoOp(tid: string, detail: TemplateDetailBody): Promise<TemplateDetailBody> {
    const res = await req(base, `/api/approval-templates/${tid}`, reqTok, {
      method: 'PATCH',
      body: { formSchema: detail.formSchema, approvalGraph: detail.approvalGraph },
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return (await res.json()) as TemplateDetailBody
  }

  beforeAll(async () => {
    expect(await canListen()).toBe(true)
    await ensureApprovalSchemaReady()
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    await server.start()
    base = `http://127.0.0.1:${server.getAddress()!.port}`
    reqTok = await tok(base, REQ)
  })

  afterAll(async () => {
    try {
      const pool = poolManager.get()
      const tids = (await pool.query(`SELECT id FROM approval_templates WHERE key LIKE $1 OR key LIKE $2`, [`l6p1-${TS}-%`, `simple-edit-${TS}-%`])).rows.map((r) => r.id as string)
      if (tids.length > 0) {
        for (const table of ['approval_records', 'approval_assignments']) await pool.query(`DELETE FROM ${table} WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id = ANY($1::uuid[]))`, [tids])
        await pool.query(`DELETE FROM approval_instances WHERE template_id = ANY($1::uuid[])`, [tids])
        await pool.query(`DELETE FROM approval_published_definitions WHERE template_id = ANY($1::uuid[])`, [tids])
        await pool.query(`DELETE FROM approval_templates WHERE id = ANY($1::uuid[])`, [tids])
      }
      await pool.query(`DELETE FROM users WHERE id = $1`, [REQ])
    } catch {
      /* best effort */
    }
    if (server) await server.stop()
  })

  it('P-1: GET reflects the PERSISTED allowRevoke — false stays false, true stays true (value-selected, not a constant)', async () => {
    const tidFalse = await createTemplate(`l6p1-${TS}-p1-false`)
    const pubFalse = await publish(tidFalse, { allowRevoke: false })
    expect(pubFalse.status, await pubFalse.clone().text()).toBe(200)
    const detailFalse = await getDetail(tidFalse)
    expect(detailFalse.policy?.allowRevoke).toBe(false)

    // Positive control: the SAME flow with `true` stays `true`.
    const tidTrue = await createTemplate(`l6p1-${TS}-p1-true`)
    const pubTrue = await publish(tidTrue, { allowRevoke: true })
    expect(pubTrue.status, await pubTrue.clone().text()).toBe(200)
    const detailTrue = await getDetail(tidTrue)
    expect(detailTrue.policy?.allowRevoke).toBe(true)
  })

  it('P-1: republish through the editor WITHOUT touching the control keeps allowRevoke:false', async () => {
    const tid = await createTemplate(`l6p1-${TS}-p1-roundtrip`)
    await publish(tid, { allowRevoke: false })

    // "reload the editor" — GET hydrates the draft's originalPolicy.
    const hydrated = await getDetail(tid)
    expect(hydrated.policy?.allowRevoke).toBe(false)

    // "republish without touching the control" — the merge overlays the SAME hydrated value.
    const merged = buildPublishPolicyFromDetail(hydrated, hydrated.policy!.allowRevoke)
    const republished = await publish(tid, merged)
    expect(republished.status, await republished.clone().text()).toBe(200)

    const final = await getDetail(tid)
    expect(final.policy?.allowRevoke).toBe(false)
  })

  it('P-2: an API-set policy.autoApproval survives PATCH (persistDraft) then a republish untouched, while allowRevoke DOES change when the editor changes it', async () => {
    const tid = await createTemplate(`l6p1-${TS}-p2-preserve`)
    const apiSetPolicy: PolicyBody = { allowRevoke: true, autoApproval: { dedupeHistoricalApprover: true } }
    const published = await publish(tid, apiSetPolicy)
    expect(published.status, await published.clone().text()).toBe(200)

    // "reload the editor" (hydrate).
    const hydrated = await getDetail(tid)
    expect(hydrated.policy?.autoApproval).toEqual({ dedupeHistoricalApprover: true })

    // "save" (persistDraft → PATCH) — no policy in the PATCH body at all (policy is publish-only);
    // this is the exact seam `updateTemplate`'s hardcoded-null bug lived in. Its OWN response must
    // still carry the active policy forward, because the FE re-hydrates `draft.value` from it.
    const patched = await patchNoOp(tid, hydrated)
    expect(patched.policy?.allowRevoke).toBe(true)
    expect(patched.policy?.autoApproval).toEqual({ dedupeHistoricalApprover: true })
    const reopenedDraft = await getDetail(tid)
    expect(reopenedDraft.latestVersionId).not.toBe(reopenedDraft.activeVersionId)
    expect(reopenedDraft.policy).toEqual(patched.policy)
    expect(reopenedDraft.revision).toBe(patched.revision)

    // The editor toggles the ONE field it owns — allowRevoke — and republishes via the merge.
    const merged = buildPublishPolicyFromDetail(patched, false)
    expect(merged).toEqual({ allowRevoke: false, autoApproval: { dedupeHistoricalApprover: true } })
    const republished = await publish(tid, merged)
    expect(republished.status, await republished.clone().text()).toBe(200)

    const final = await getDetail(tid)
    // Preserved: the sibling field the editor does not own.
    expect(final.policy?.autoApproval).toEqual({ dedupeHistoricalApprover: true })
    // Positive control: allowRevoke DID change — preservation above is not merge-is-globally-inert.
    expect(final.policy?.allowRevoke).toBe(false)
  })

  it('P-3: omitting policy.allowRevoke at publish still 400s (no invented default)', async () => {
    const tid = await createTemplate(`l6p1-${TS}-p3-required`)
    const res = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, {
      method: 'POST',
      body: { policy: { autoApproval: { dedupeHistoricalApprover: true } } },
    })
    expect(res.status, await res.clone().text()).toBe(400)

    // Positive control: a present boolean publishes fine on the SAME template.
    const ok = await publish(tid, { allowRevoke: true })
    expect(ok.status, await ok.clone().text()).toBe(200)
  })

  it('serializes concurrent edits and rejects a stale publish before changing the active version', async () => {
    const tid = await createTemplate(`simple-edit-${TS}-race`)
    await publish(tid, { allowRevoke: true })
    const original = await getDetail(tid)
    const results = await Promise.all(['First edit', 'Second edit'].map(name => req(base, `/api/approval-templates/${tid}`, reqTok, {
      method: 'PATCH', body: { name, formSchema: FORM_SCHEMA, approvalGraph: LINEAR_GRAPH, expectedRevision: original.revision },
    })))
    expect(results.map(result => result.status).sort()).toEqual([200, 409])
    const winner = await results.find(result => result.status === 200)!.json() as TemplateDetailBody
    const latest = await getDetail(tid)
    expect(latest.revision).toBe(winner.revision)
    expect(latest.name).toBe(winner.name)
    expect(latest.latestVersionId).not.toBe(original.latestVersionId)
    expect(latest.activeVersionId).toBe(original.activeVersionId)
    const stalePublish = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, {
      method: 'POST', body: { policy: { allowRevoke: true }, expectedRevision: original.revision },
    })
    expect(stalePublish.status, await stalePublish.clone().text()).toBe(409)
    expect(await stalePublish.text()).toContain('APPROVAL_TEMPLATE_REVISION_CONFLICT')
    expect((await getDetail(tid)).activeVersionId).toBe(original.activeVersionId)
    const validPublish = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, {
      method: 'POST', body: { policy: { allowRevoke: true }, expectedRevision: winner.revision },
    })
    expect(validPublish.status, await validPublish.clone().text()).toBe(200)
    expect((await getDetail(tid)).activeVersionId).toBe(winner.latestVersionId)
  })

  it('roundtrips simple stage hints for every supported field type without changing runtime required flags', async () => {
    const tid = await createTemplate(`simple-edit-${TS}-stages`)
    const formSchema = { fields: ['text', 'textarea', 'number', 'date', 'select'].map(type => ({
      id: type, type, label: type, required: false, simpleWorkflowStage: 'handling',
      ...(type === 'select' ? { options: [{ label: 'One', value: 'One' }, { label: 'Two', value: 'Two' }] } : {}),
    })) }
    const result = await req(base, `/api/approval-templates/${tid}`, reqTok, { method: 'PATCH', body: { formSchema } })
    expect(result.status, await result.clone().text()).toBe(200)
    expect((await getDetail(tid)).formSchema).toEqual(formSchema)
    const invalid = await req(base, `/api/approval-templates/${tid}`, reqTok, { method: 'PATCH', body: { formSchema: { fields: [{ ...formSchema.fields[0], simpleWorkflowStage: 'invalid' }] } } })
    expect(invalid.status).toBe(400)
  })

  it('detects metadata changes and same-version policy republish, and rejects malformed revision tokens', async () => {
    const tid = await createTemplate(`simple-edit-${TS}-policy-race`)
    await publish(tid, { allowRevoke: true })
    const first = await getDetail(tid)
    await publish(tid, { allowRevoke: false })
    const second = await getDetail(tid)
    expect(second.latestVersionId).toBe(first.latestVersionId)
    expect(second.revision).not.toBe(first.revision)
    const stale = await req(base, `/api/approval-templates/${tid}`, reqTok, { method: 'PATCH', body: { name: 'Stale', expectedRevision: first.revision } })
    expect(stale.status).toBe(409)
    const patched = await req(base, `/api/approval-templates/${tid}`, reqTok, { method: 'PATCH', body: { name: 'Metadata edit', expectedRevision: second.revision } })
    expect(patched.status).toBe(200)
    expect((await getDetail(tid)).revision).not.toBe(second.revision)
    for (const expectedRevision of [null, 123, '', 'invalid']) {
      for (const path of ['', '/publish']) {
        const result = await req(base, `/api/approval-templates/${tid}${path}`, reqTok, {
          method: path ? 'POST' : 'PATCH', body: { name: 'Invalid', policy: { allowRevoke: true }, expectedRevision },
        })
        expect(result.status, await result.clone().text()).toBe(400)
      }
    }
  })

  it('keeps an in-flight instance on its frozen graph and form after publishing an edited version', async () => {
    const tid = await createTemplate(`simple-edit-${TS}-frozen`)
    await publish(tid, { allowRevoke: true })
    const created = await req(base, '/api/approvals', reqTok, { method: 'POST', body: { templateId: tid, formData: { reason: 'Old request' } } })
    expect(created.status, await created.clone().text()).toBe(201)
    const instance = await created.json() as { id: string }
    const before = await poolManager.get().query('SELECT published_definition_id FROM approval_instances WHERE id=$1', [instance.id])
    const oldDefinitionId = before.rows[0].published_definition_id
    const original = await getDetail(tid)
    const formSchema = { fields: [...FORM_SCHEMA.fields, { id: 'new_required', type: 'text', label: 'New information', required: true }] }
    const approvalGraph = structuredClone(LINEAR_GRAPH)
    approvalGraph.nodes[1].name = 'Updated approval step'
    const edited = await req(base, `/api/approval-templates/${tid}`, reqTok, { method: 'PATCH', body: { formSchema, approvalGraph, expectedRevision: original.revision } })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const draft = await edited.json() as TemplateDetailBody
    const published = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, { method: 'POST', body: { policy: { allowRevoke: true }, expectedRevision: draft.revision } })
    expect(published.status, await published.clone().text()).toBe(200)
    const newDefinition = await published.json() as { publishedDefinitionId: string }
    expect(newDefinition.publishedDefinitionId).not.toBe(oldDefinitionId)
    const definitions = await poolManager.get().query('SELECT id, runtime_graph FROM approval_published_definitions WHERE id=ANY($1::uuid[])', [[oldDefinitionId, newDefinition.publishedDefinitionId]])
    expect(definitions.rows.find(row => row.id === oldDefinitionId).runtime_graph.nodes[1].name).toBe('a')
    expect(definitions.rows.find(row => row.id === newDefinition.publishedDefinitionId).runtime_graph.nodes[1].name).toBe('Updated approval step')
    const after = await poolManager.get().query('SELECT published_definition_id FROM approval_instances WHERE id=$1', [instance.id])
    expect(after.rows[0].published_definition_id).toBe(oldDefinitionId)
    const completed = await req(base, `/api/approvals/${instance.id}/actions`, reqTok, { method: 'POST', body: { action: 'approve' } })
    expect(completed.status, await completed.clone().text()).toBe(200)
    const status = await poolManager.get().query('SELECT status FROM approval_instances WHERE id=$1', [instance.id])
    expect(status.rows[0].status).toBe('approved')
    const incomplete = await req(base, '/api/approvals', reqTok, { method: 'POST', body: { templateId: tid, formData: { reason: 'New request' } } })
    expect(incomplete.status, await incomplete.clone().text()).toBe(400)
    expect(await incomplete.text()).toContain('new_required is required')
  })
})
