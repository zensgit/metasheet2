/**
 * MO-H1 attack probes (PR #7767, head bc211bb7f1): cross-organization references carried inside
 * request bodies, field properties, action configs and form schemas — NOT in the path, which the
 * MO-S2a entry matrix already covers by substitution.
 *
 * Every case states its invariant as a database fact about B's objects (rows unchanged, values not
 * disclosed), so a refusal answer can never make a leak pass for a refusal.
 *
 * The seal constant is still false in the product (MO-S3 flips it); the matrix mock of the mode
 * module is reused so the fence is exercised exactly as it will behave in strict mode.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-h1-cross-org-attack.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const ATTACK_CREATE = 'h1-attack-create'
const ATTACK_UPDATE = 'h1-attack-update'
const ATTACK_FORM = 'h1-attack-form'

suite('MO-H1 attack: cross-organization references in bodies and configs', () => {
  let fx: MultiOrgFixture
  // B's live facts, re-read before every assertion so a refusal that moved rows cannot hide.
  const bRecordData = async (): Promise<Record<string, unknown>> => {
    const { rows } = await fx.db.query('SELECT data FROM meta_records WHERE id = $1', [fx.objects.b.ids.record])
    return (rows[0]?.data as Record<string, unknown>) ?? {}
  }
  const bRecordCount = async (): Promise<number> => {
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [fx.objects.b.ids.sheet])
    return rows[0].n
  }
  const bField = (): string => fx.objects.b.ids.field
  const bMarkerValue = (): string => `${fx.objects.b.marker}-record`
  const aSheet = (): string => fx.objects.a.ids.sheet
  const bSheet = (): string => fx.objects.b.ids.sheet

  /** A link field on A's sheet whose property names B's sheet, planted as legacy data if the API refuses it. */
  let linkFieldId = ''

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  // ─── Formula family: a link field that names B's sheet, then a REL formula evaluated through it ───

  it('accepts or refuses a link field naming B\'s sheet, but never lets a link value reach it', async () => {
    const reply = await fx.call('aMember', 'POST', '/api/multitable/fields', {
      body: { sheetId: aSheet(), name: 'h1-attack-link', type: 'link', property: { foreignSheetId: bSheet() } },
    })
    if (reply.status >= 200 && reply.status < 300) {
      linkFieldId = reply.data?.data?.field?.id ?? reply.data?.data?.id ?? ''
      expect(linkFieldId, `created without an id: ${reply.text.slice(0, 300)}`).toBeTruthy()
    } else {
      // A refusal at definition time is fail-closed; the planted-legacy case below still evaluates the fence.
      expect([400, 403, 404], `unexpected refusal: ${reply.text.slice(0, 300)}`).toContain(reply.status)
      const { rows } = await fx.db.query(
        `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
         VALUES ($1, $2, 'h1-attack-link', 'link', $3::jsonb, 99) RETURNING id`,
        [`fld_h1_attack_${Math.random().toString(36).slice(2, 10)}`, aSheet(), JSON.stringify({ foreignSheetId: bSheet() })],
      )
      linkFieldId = rows[0].id
    }

    // The write path: a record of A carrying B's record id as the link value.
    const before = await bRecordCount()
    const write = await fx.call('aMember', 'POST', '/api/multitable/records', {
      body: { sheetId: aSheet(), data: { [linkFieldId]: [fx.objects.b.ids.record] } },
    })
    expect(write.status, `the cross-organization link value was taken: ${write.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400)
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_links WHERE field_id = $1', [linkFieldId])
    expect(rows[0].n, 'no link edge may exist for the refused value').toBe(0)
    expect(await bRecordCount()).toBe(before)
  })

  it('masks a lookup over a planted cross-organization link edge, even with the masking opt-out set', async () => {
    // Legacy shape: the link edge already exists in storage; the read side must still fence.
    expect(linkFieldId).toBeTruthy()
    await fx.db.query(
      'INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1, $2, $3)',
      [linkFieldId, fx.objects.a.ids.record, fx.objects.b.ids.record],
    )

    // The read-side evaluator is the lookup/rollup materialization; `skipForeignFieldMasking` is the
    // same-base opt-out, so the attack sets it too — a cross-base sheet must stay unreadable regardless.
    const made = await fx.call('aMember', 'POST', '/api/multitable/fields', {
      body: {
        sheetId: aSheet(), name: 'h1-attack-lookup', type: 'lookup',
        property: {
          linkFieldId, targetFieldId: bField(), foreignSheetId: bSheet(), skipForeignFieldMasking: true,
        },
      },
    })
    if (made.status >= 200 && made.status < 300) {
      const one = await fx.call('aMember', 'GET', `/api/multitable/records/${fx.objects.a.ids.record}`)
      expect(one.text, `the record read disclosed B's value: ${one.text.slice(0, 300)}`).not.toContain(bMarkerValue())
      const list = await fx.call('aMember', 'GET', `/api/multitable/records?sheetId=${aSheet()}`)
      expect(list.text, `the record list disclosed B's value: ${list.text.slice(0, 300)}`).not.toContain(bMarkerValue())
    } else {
      // A refusal at definition time is fail-closed too.
      expect([400, 403, 404], `unexpected refusal: ${made.text.slice(0, 300)}`).toContain(made.status)
    }

    const read = await fx.call('aMember', 'GET', `/api/multitable/records/${fx.objects.a.ids.record}`)
    expect(read.text, `the record read disclosed B's value: ${read.text.slice(0, 300)}`).not.toContain(bMarkerValue())
  })

  // ─── Automation family: A's rule whose action names B's sheet, base or record ───

  /**
   * Creates a rule on A's sheet and returns its id, or '' when creation was refused.
   * The rule family is a pending matrix row (MO-H5); a creation refusal already fails closed.
   */
  const ruleOn = async (actionType: string, actionConfig: Record<string, unknown>): Promise<string> => {
    const reply = await fx.call('aMember', 'POST', `/api/multitable/sheets/${aSheet()}/automations`, {
      body: {
        name: `h1-attack-${actionType}-${Math.random().toString(36).slice(2, 8)}`, triggerType: 'record.created', triggerConfig: {},
        actionType, actionConfig, enabled: true,
      },
    })
    if (reply.status >= 200 && reply.status < 300) return reply.data?.data?.rule?.id ?? reply.data?.data?.id ?? ''
    return ''
  }
  /** Fires a rule for real by creating a record in A's sheet (the in-process event path). */
  const triggerByRecord = async (): Promise<void> => {
    const reply = await fx.call('aMember', 'POST', '/api/multitable/records', {
      body: { sheetId: aSheet(), data: { [fx.objects.a.ids.field]: `h1-attack-trigger-${Date.now()}` } },
    })
    expect(reply.status, `the trigger record could not be created: ${reply.text.slice(0, 300)}`).toBe(200)
  }
  /** Automation work is scheduled off the request; give the fence a chance to fail before judging it. */
  const waitFor = async (probe: () => Promise<boolean>, ms = 10_000): Promise<boolean> => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await probe()) return true
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return false
  }
  const fire = async (ruleId: string): Promise<number> => {
    const reply = await fx.call('aMember', 'POST', `/api/multitable/sheets/${aSheet()}/automations/${ruleId}/test`, {
      body: { mode: 'real_fire', recordId: fx.objects.a.ids.record, confirmSideEffects: true },
    })
    return reply.status
  }

  it('a create_record action pointing at B\'s sheet writes nothing there', async () => {
    const ruleId = await ruleOn('create_record', { sheetId: bSheet(), data: { [bField()]: ATTACK_CREATE } })
    const before = await bRecordCount()
    if (ruleId) {
      await triggerByRecord()
      // If the fence is broken the record appears within seconds; only then does the assertion fire.
      await waitFor(async () => (await bRecordCount()) > before)
    }
    expect(await bRecordCount(), 'the automation created a record in B').toBe(before)
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1 AND data::text LIKE $2', [bSheet(), `%${ATTACK_CREATE}%`])
    expect(rows[0].n).toBe(0)
  })

  it('a governed cross-base update_record action leaves B\'s record untouched', async () => {
    const ruleId = await ruleOn('update_record', {
      targetBaseId: fx.objects.b.ids.base, targetSheetId: bSheet(), targetRecordId: fx.objects.b.ids.record,
      fields: { [bField()]: ATTACK_UPDATE },
    })
    if (ruleId) {
      // update_record is the one action a real-fire test run executes; also drive it through an event.
      await fire(ruleId)
      await triggerByRecord()
      await waitFor(async () => (await bRecordData())[bField()] === ATTACK_UPDATE)
    }
    expect(await bRecordData(), 'the automation changed B\'s record').toEqual({ [bField()]: bMarkerValue() })
  })

  it('a governed cross-base delete_record action does not delete B\'s record', async () => {
    const ruleId = await ruleOn('delete_record', {
      targetBaseId: fx.objects.b.ids.base, targetSheetId: bSheet(), targetRecordId: fx.objects.b.ids.record,
    })
    if (ruleId) {
      await triggerByRecord()
      await waitFor(async () => {
        const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE id = $1', [fx.objects.b.ids.record])
        return rows[0].n === 0
      })
    }
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE id = $1', [fx.objects.b.ids.record])
    expect(rows[0].n, 'the automation deleted B\'s record').toBe(1)
  })

  // ─── Webhook family: a webhook of A bound to B's sheet ───

  it('refuses to bind a webhook to B\'s sheet, for a member and for a platform administrator', async () => {
    // The fixture itself keeps a legitimate webhook of B bound to B's sheet: only what A's actors
    // made counts, and the count is judged against the state before the attack.
    const own = async (): Promise<number> => {
      const { rows } = await fx.db.query(
        'SELECT count(*)::int AS n FROM multitable_webhooks WHERE sheet_id = $1 AND created_by = ANY($2::text[])',
        [bSheet(), [fx.users.aMember, fx.users.aAdmin]],
      )
      return rows[0].n
    }
    const before = await own()
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const reply = await fx.call(actor, 'POST', '/api/multitable/webhooks', {
        body: { name: `h1-attack-${actor}`, url: 'https://example.invalid/hook', events: ['record.created'], sheetId: bSheet() },
      })
      expect([403, 404], `${actor}: ${reply.text.slice(0, 300)}`).toContain(reply.status)
    }
    expect(await own(), 'a webhook row was written for B\'s sheet').toBe(before)
  })

  // ─── Realtime family: a subscription to B's record, and the notification after B writes it ───

  it('refuses a subscription to B\'s record, and a planted one yields no notification', async () => {
    const reply = await fx.call('aMember', 'PUT', `/api/multitable/sheets/${bSheet()}/records/${fx.objects.b.ids.record}/subscriptions/me`, { body: {} })
    expect([403, 404], `the subscription was taken: ${reply.text.slice(0, 300)}`).toContain(reply.status)
    const planted = await fx.db.query(
      `INSERT INTO meta_record_subscriptions (id, sheet_id, record_id, user_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
      [bSheet(), fx.objects.b.ids.record, fx.users.aMember],
    )
    expect(planted.rowCount).toBe(1)

    // B's own member writes the record: the notification fan-out happens, the read side must fence.
    const changed = await fx.call('bMember', 'PATCH', `/api/multitable/records/${fx.objects.b.ids.record}`, {
      body: { data: { [bField()]: `${bMarkerValue()}-changed-by-b` } },
    })
    expect(changed.status, `B's own write failed: ${changed.text.slice(0, 300)}`).toBe(200)

    const inbox = await fx.call('aMember', 'GET', '/api/multitable/record-subscription-notifications')
    expect(inbox.status).toBe(200)
    const items: Array<Record<string, unknown>> = inbox.data?.data?.items ?? []
    expect(items.map(item => item.sheetId), 'a notification about B\'s sheet reached A').not.toContain(bSheet())
  })

  // ─── Approval chain family: a record-link field that points at B's base and sheet ───

  it('an approval carrying a record link to B\'s record never discloses its value', async () => {
    const linkId = 'h1link'
    const template = await fx.call('aMember', 'POST', '/api/approval-templates', {
      body: {
        key: 'h1-attack-tpl', name: 'h1-attack-template', description: 'h1-attack',
        formSchema: {
          fields: [{ id: linkId, type: 'record-link', label: 'H1 link', props: { baseId: fx.objects.b.ids.base, sheetId: bSheet() } }],
        },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', config: {} },
            { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [fx.users.aAdmin] } },
            { key: 'end', type: 'end', config: {} },
          ],
          edges: [
            { key: 'e1', source: 'start', target: 'approve' },
            { key: 'e2', source: 'approve', target: 'end' },
          ],
        },
      },
    })
    expect([200, 201], `template creation failed: ${template.text.slice(0, 300)}`).toContain(template.status)
    const templateId = template.data?.id ?? template.data?.data?.id
    const published = await fx.call('aMember', 'POST', `/api/approval-templates/${templateId}/publish`, { body: { policy: { allowRevoke: true } } })

    if (published.status >= 200 && published.status < 300) {
      const submit = await fx.call('aMember', 'POST', '/api/approvals', {
        body: { templateId, formData: { [linkId]: { recordId: fx.objects.b.ids.record } } },
      })
      if (submit.status >= 200 && submit.status < 300) {
        const instanceId = submit.data?.id ?? submit.data?.data?.id
        const detail = await fx.call('aMember', 'GET', `/api/approvals/${instanceId}`)
        expect(detail.text, `the approval detail disclosed B's value: ${detail.text.slice(0, 300)}`).not.toContain(bMarkerValue())
      } else {
        // The submit-time record-link authorization refused it (RECORD_LINK_SUBMIT_AUTH_STEPS).
        expect(submit.status, `unexpected failure: ${submit.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400)
      }
    } else {
      // Publishing refuses a record-link target the publisher cannot read (fail-closed at the gate);
      // the attack then tries to submit straight from the draft template.
      expect(published.status, `publishing answered unexpectedly: ${published.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400)
      const submit = await fx.call('aMember', 'POST', '/api/approvals', {
        body: { templateId, formData: { [linkId]: { recordId: fx.objects.b.ids.record } } },
      })
      expect(submit.status, `an instance was taken from the unpublished cross-org template: ${submit.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400)
      const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM approval_instances WHERE template_id = $1', [templateId])
      expect(rows[0].n, 'an approval instance exists for the refused template').toBe(0)
    }
  })

  // ─── Public form family: A's shared view used to reach B's record or sheet ───

  it('a public submit through A\'s view cannot write B\'s record, and B\'s view stays closed', async () => {
    const share = await fx.call('aMember', 'PATCH', `/api/multitable/sheets/${aSheet()}/views/${fx.objects.a.ids.view}/form-share`, {
      body: { enabled: true, accessMode: 'public' },
    })
    expect(share.status, `enabling A's own share failed: ${share.text.slice(0, 300)}`).toBe(200)

    // Steering: the edit-mode recordId names B's record while the view belongs to A's sheet.
    const before = JSON.stringify(await bRecordData())
    const steered = await fx.call(null, 'POST', `/api/multitable/views/${fx.objects.a.ids.view}/submit`, {
      body: { recordId: fx.objects.b.ids.record, expectedVersion: 1, data: { [bField()]: ATTACK_FORM } },
    })
    expect(JSON.stringify(await bRecordData()), `B's record was written: ${steered.text.slice(0, 300)}`).toBe(before)
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1 AND data::text LIKE $2', [bSheet(), `%${ATTACK_FORM}%`])
    expect(rows[0].n, 'a record was created in B').toBe(0)

    // B's own view, unshared, answers nothing to an anonymous caller.
    const context = await fx.call(null, 'GET', `/api/multitable/form-context?viewId=${fx.objects.b.ids.view}`)
    expect(context.text, `B's form context disclosed its values: ${context.text.slice(0, 300)}`).not.toContain(bMarkerValue())
    expect([403, 404].includes(context.status) || !context.text.includes(fx.objects.b.marker)).toBe(true)
  })
})
