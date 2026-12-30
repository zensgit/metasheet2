/**
 * MO-H14 attack probes, part 1 (PR #7767 head 2d839a4cab, increment over 8c4721fabb):
 * DingTalk group destinations and template installs. Cross-organization references carried in
 * request bodies, action configs and planted ledger rows — not in the path, which the entry matrix
 * covers by substitution. Every invariant is a database fact about B's objects.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { ROBOT } from '../org-isolation/entry-points/fake-dingtalk'
import {
  buildIntentScopeDigest, TEMPLATE_INSTALL_INTENT_KIND, TEMPLATE_INSTALL_LEDGER_TABLE,
} from '../../src/multitable/template-install-dedupe'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-h14-cross-org-attack-1.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

suite('MO-H14 attack 1: DingTalk destinations and template installs', () => {
  let fx: MultiOrgFixture
  const aSheet = (): string => fx.objects.a.ids.sheet
  const bSheet = (): string => fx.objects.b.ids.sheet
  const bBase = (): string => fx.objects.b.ids.base

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  const waitFor = async (probe: () => Promise<boolean>, ms = 10_000): Promise<boolean> => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await probe()) return true
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return false
  }

  it('refuses an organization-scoped DingTalk destination injected into B\'s organization', async () => {
    const reply = await fx.call('aMember', 'POST', '/api/multitable/dingtalk-groups', {
      body: { name: 'h14-attack-group', webhookUrl: ROBOT, scope: 'org', orgId: fx.orgs.b },
    })
    expect([400, 403, 404], `the destination was taken: ${reply.text.slice(0, 300)}`).toContain(reply.status)
    const { rows } = await fx.db.query(
      'SELECT count(*)::int AS n FROM dingtalk_group_destinations WHERE org_id = $1 AND created_by = ANY($2::text[])',
      [fx.orgs.b, [fx.users.aMember, fx.users.aAdmin]],
    )
    expect(rows[0].n, 'a destination row was written for B\'s organization').toBe(0)
  })

  it('an automation of A sending to B\'s destination delivers nothing there', async () => {
    // B's own member keeps a private destination; A's rule then names its id.
    const made = await fx.call('bMember', 'POST', '/api/multitable/dingtalk-groups', {
      body: { name: `${fx.objects.b.marker}-attack-dest`, webhookUrl: ROBOT, scope: 'private' },
    })
    expect(made.status, `B's destination could not be made: ${made.text.slice(0, 300)}`).toBeLessThan(300)
    const destinationId = made.data?.id ?? made.data?.data?.id
    expect(destinationId).toBeTruthy()

    const rule = await fx.call('aMember', 'POST', `/api/multitable/sheets/${aSheet()}/automations`, {
      body: {
        name: 'h14-attack-dingtalk-send', triggerType: 'record.created', triggerConfig: {},
        actionType: 'send_dingtalk_group_message',
        actionConfig: { destinationIds: [destinationId], titleTemplate: 'h14', bodyTemplate: 'h14 attack' },
        enabled: true,
      },
    })
    if (rule.status >= 200 && rule.status < 300) {
      const trigger = await fx.call('aMember', 'POST', '/api/multitable/records', {
        body: { sheetId: aSheet(), data: { [fx.objects.a.ids.field]: `h14-attack-trigger-${Date.now()}` } },
      })
      expect(trigger.status, `the trigger record could not be created: ${trigger.text.slice(0, 300)}`).toBe(200)
      await waitFor(async () => {
        const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM dingtalk_group_deliveries WHERE destination_id = $1', [destinationId])
        return rows[0].n > 0
      })
    } else {
      // A creation refusal is fail-closed too.
      expect([400, 403, 404], `unexpected refusal: ${rule.text.slice(0, 300)}`).toContain(rule.status)
    }
    const { rows } = await fx.db.query('SELECT count(*)::int AS n FROM dingtalk_group_deliveries WHERE destination_id = $1', [destinationId])
    expect(rows[0].n, 'a delivery was made to B\'s destination').toBe(0)
  })

  it('a stale install ledger row pointing into B neither replays nor discloses B', async () => {
    const templateId = fx.objects.a.ids.mtTemplate
    const baseName = 'h14-attack-installed'
    const digest = buildIntentScopeDigest({
      intentKind: TEMPLATE_INSTALL_INTENT_KIND, tenantId: fx.orgs.a, actorId: fx.users.aMember,
      intentKey: templateId, workspaceId: null, baseName,
    })
    // The legacy shape: a ledger row of A's exact install intent whose product base is B's.
    const planted = await fx.db.query(
      `INSERT INTO ${TEMPLATE_INSTALL_LEDGER_TABLE}
         (scope_digest, tenant_id, actor_id, template_id, workspace_id, base_id, sheet_ids, response, installed_at, owner_org_id)
       VALUES ($1, $2, $3, $4, NULL, $5, ARRAY[$6], $7::jsonb, now(), $8)`,
      [digest, fx.orgs.a, fx.users.aMember, templateId, bBase(), bSheet(),
        JSON.stringify({ ok: true, data: { base: { id: bBase(), name: `${fx.objects.b.marker}-stale` } } }), fx.orgs.b],
    )
    expect(planted.rowCount).toBe(1)

    const install = await fx.call('aMember', 'POST', `/api/multitable/templates/${templateId}/install`, { body: { baseName } })
    expect(install.status, `the install failed: ${install.text.slice(0, 300)}`).toBeLessThan(300)
    expect(install.text, `the install replayed B's ledger row: ${install.text.slice(0, 300)}`).not.toContain(fx.objects.b.marker)
    expect(install.text).not.toContain(bBase())
    // The stale row is gone, and B's base still belongs to B untouched.
    const { rows } = await fx.db.query(
      `SELECT owner_org_id::text AS owner FROM ${TEMPLATE_INSTALL_LEDGER_TABLE} WHERE scope_digest = $1`, [digest],
    )
    expect(rows[0]?.owner ?? null, 'the stale cross-organization ledger row survived').not.toBe(fx.orgs.b)
    const base = await fx.db.query('SELECT org_id::text AS org FROM meta_bases WHERE id = $1', [bBase()])
    expect(base.rows[0].org).toBe(fx.orgs.b)
  })
})
