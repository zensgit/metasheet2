/**
 * What somebody took along from the organization they left, asked for with the session of the one they stay in: their
 * settings of a view, their batches and drafts, and what was shared with them or with a group they are in. Each request
 * is answered while they are a member there; afterwards it gets the answer of an object that does not exist, and
 * changes nothing.
 *
 * Runs in strict mode through the real server. The entry matrix asks the same about the objects somebody made; these
 * are requests it does not have.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => true,
}))
vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = url ? describe : describe.skip

suite('somebody who left an organization and works on in another one', () => {
  let fx: MultiOrgFixture

  beforeAll(async () => { fx = await createMultiOrgFixture(url!) }, 600_000)
  afterAll(async () => { await fx?.close() }, 120_000)

  it('reaches nothing there with the settings, batches, drafts, shares and mentions they still have', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'true')
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    const { users, orgs } = fx
    const [own, shared] = [fx.objects.mover.ids, fx.objects.a.ids]
    const call = (method: string, path: string, body?: unknown) =>
      fx.call('moved', method, path, { body, headers: { 'x-tenant-id': orgs.a } })
    const made = (reply: Reply) => {
      expect(reply.status, reply.text).toBeLessThan(300)
      return reply.data.data
    }
    const mt = '/api/multitable'
    try {
      const share = (type: string, id: string) => fx.db.query(
        `INSERT INTO spreadsheet_permissions (sheet_id, user_id, subject_type, subject_id, perm_code)
         VALUES ($1, $2, $3, $4, 'spreadsheet:write')`, [shared.sheet, type === 'user' ? id : null, type, id])
      const memberGroup = randomUUID()
      await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [memberGroup, `group-${memberGroup}`, orgs.a])
      await fx.db.query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [memberGroup, users.moved])
      await share('user', users.moved)
      await share('member-group', memberGroup)
      const plan = made(await call('POST', `${mt}/sheets/${own.sheet}/batch-pushes/preview`, { operationId: randomUUID(), recordIds: [own.record] }))
      const draft = async () => made(await call('POST', `${mt}/business-assistant/drafts`, {
        kind: 'emptyTable', baseId: own.base, name: 'Draft', fields: [{ type: 'string', name: 'Notes' }],
      })).draftId as string
      made(await fx.call('aAdmin', 'POST', '/api/comments', {
        body: { spreadsheetId: own.sheet, rowId: own.record, content: `${fx.objects.mover.marker}-mention`, mentions: [users.moved] },
      }))

      const held = {
        base: own.base!, sheet: own.sheet!, view: own.view!, push: String(plan.id), group: String(plan.groups[0].id),
        draft: await draft(), shared: shared.sheet!, sharedRecord: shared.record!,
      }
      const missing: typeof held = {
        base: 'base-none', sheet: 'sheet-none', view: 'view-none', push: randomUUID(), group: randomUUID(),
        draft: randomUUID(), shared: 'shared-none', sharedRecord: 'record-none',
      }
      const requests = (ids: typeof held): Array<[method: string, path: string, body?: unknown]> => [
        ['PUT', `${mt}/views/${ids.view}/personal-config`, { config: { hiddenFieldIds: [own.field] } }],
        ['GET', `${mt}/views/${ids.view}/personal-config`],
        ['GET', `${mt}/batch-pushes/${ids.push}`],
        ['POST', `${mt}/batch-pushes/${ids.push}/groups/${ids.group}/refresh`, {}],
        ['GET', `${mt}/records?sheetId=${ids.shared}`],
        ['PATCH', `${mt}/records/${ids.sharedRecord}`, { data: { [shared.field!]: 'changed by them' } }],
        ['GET', `${mt}/bases/${ids.base}/history/events`],
        ['GET', `${mt}/sheets/${ids.sheet}/business-assistant`],
        ['POST', `${mt}/business-assistant/drafts/${ids.draft}/commit`, { version: 1 }],
      ]
      /** The answers, with the ids that were asked for taken out. */
      const ask = async (ids: typeof held) => {
        const plain = (text: string) => Object.entries(ids).reduce((rest, [name, id]) => rest.replaceAll(id, `<${name}>`), text)
        const answers: Array<[request: string, status: number, text: string]> = []
        for (const [method, path, body] of requests(ids)) {
          const reply = await call(method, path, body)
          answers.push([`${method} ${plain(path)}`, reply.status, plain(reply.text)])
        }
        return answers
      }
      const stored = async () => (await fx.db.query(
        `SELECT (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.view_id) FROM meta_view_personal_configs c WHERE c.user_id = $1) AS settings,
                (SELECT to_jsonb(r) FROM meta_records r WHERE r.id = $2) AS shared_record,
                (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM multitable_batch_push_groups g WHERE g.push_id = $3) AS groups,
                (SELECT count(*)::int FROM meta_sheets WHERE base_id = $4) AS sheets`,
        [users.moved, held.sharedRecord, held.push, held.base])).rows

      const asMember = await ask(held)
      for (const [request, status, text] of asMember) expect.soft(status, `${request} ${text}`).toBeLessThan(300)
      const unread = () => call('GET', '/api/comments/unread-count').then((reply) => made(reply).mentionUnreadCount as number)
      expect(await unread()).toBe(1)
      held.draft = await draft()

      await fx.moveMover()
      const before = await stored()
      const [there, nowhere] = [await ask(held), await ask(missing)]
      expect(there).toEqual(nowhere)
      expect(await stored()).toEqual(before)
      for (const [index, answer] of there.entries()) expect.soft(answer).not.toEqual(asMember[index])
      expect(await unread()).toBe(0)
      expect((await call('GET', '/api/comments/inbox')).text).not.toContain(fx.objects.mover.marker)
    } finally {
      vi.unstubAllEnvs()
    }
  }, 120_000)
})
