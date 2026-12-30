/**
 * MO-H14 attack probes, part 2 (PR #7767 head 2d839a4cab, increment over 8c4721fabb): task source
 * links and the stale delegated grant. Cross-organization references in request bodies and planted
 * legacy rows; every invariant is a database fact or an absence of B's identifiers.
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
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-h14-cross-org-attack-2.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

suite('MO-H14 attack 2: task sources and the stale delegated grant', () => {
  let fx: MultiOrgFixture
  const bSheet = (): string => fx.objects.b.ids.sheet
  const bRecord = (): string => fx.objects.b.ids.record

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  it('refuses a task whose source is B\'s record, and writes no link', async () => {
    const before = await fx.db.query('SELECT count(*)::int AS n FROM tasks')
    const reply = await fx.call('aMember', 'POST', '/api/tasks', {
      body: { title: 'h14-attack-task', source: { sheetId: bSheet(), recordId: bRecord() } },
    })
    expect(reply.status, `the cross-organization source was taken: ${reply.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400)
    const links = await fx.db.query('SELECT count(*)::int AS n FROM task_source_links WHERE sheet_id = $1', [bSheet()])
    expect(links.rows[0].n, 'a source link to B\'s record was written').toBe(0)
    const after = await fx.db.query('SELECT count(*)::int AS n FROM tasks')
    expect(after.rows[0].n).toBe(before.rows[0].n)
  })

  it('a planted source link to B\'s record is not disclosed on the task read', async () => {
    const taskId = fx.objects.a.ids.task
    const planted = await fx.db.query(
      `INSERT INTO task_source_links (task_id, org_id, source_type, sheet_id, record_id, created_by)
       VALUES ($1, $2, 'multitable_record', $3, $4, $5)`,
      [taskId, fx.orgs.a, bSheet(), bRecord(), fx.users.aMember],
    )
    expect(planted.rowCount).toBe(1)

    const read = await fx.call('aMember', 'GET', `/api/tasks/${taskId}`)
    expect(read.status, `the task could not be read: ${read.text.slice(0, 300)}`).toBeLessThan(300)
    expect(read.text, `the task read disclosed B's record or sheet: ${read.text.slice(0, 300)}`).not.toContain(bSheet())
    expect(read.text).not.toContain(bRecord())
  })

  it('the stale delegated grant of A naming B\'s group shows nothing of B', async () => {
    // The fixture seeds the delegate of A with a grant over a member group that lives in B.
    const summary = await fx.call('delegate', 'GET', '/api/admin/role-delegation/summary')
    if (summary.status >= 200 && summary.status < 300) {
      expect(summary.text, `the summary disclosed B's group: ${summary.text.slice(0, 300)}`).not.toContain(fx.targets.group)
      expect(summary.text).not.toContain(fx.targets.users.delegated)
    } else {
      // A refusal for the delegate is fail-closed too.
      expect([401, 403, 404], `unexpected answer: ${summary.text.slice(0, 300)}`).toContain(summary.status)
    }

    const users = await fx.call('delegate', 'GET', '/api/admin/role-delegation/users')
    if (users.status >= 200 && users.status < 300) {
      expect(users.text, `the delegated user list disclosed B's member: ${users.text.slice(0, 300)}`).not.toContain(fx.targets.users.delegated)
      expect(users.text).not.toContain(fx.targets.group)
    } else {
      expect([401, 403, 404], `unexpected answer: ${users.text.slice(0, 300)}`).toContain(users.status)
    }
  })
})
