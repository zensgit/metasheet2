import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

// Closing is final, so these have an organization and a database of their own.
describe.skipIf(!url)('credentials issued before their organization is closed', () => {
  let fx: MultiOrgFixture
  const getRange = vi.fn(async () => Buffer.from('clip'))

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
  }, 600_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
  }, 120_000)

  it('takes none of a form link, an API token and a media ticket afterwards', async () => {
    const root = '/api/multitable'
    const { sheet, field, apiToken, apiTokenSecret } = fx.objects.b.ids
    const [view, publicToken] = [randomUUID(), randomUUID()]
    await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Shared', 'form', $3)`,
      [view, sheet, { publicForm: { enabled: true, publicToken } }])
    const { issuePlaybackTicket } = await import('../helpers/elearning-playback-ticket')
    const { getBootedElearningMediaRangeStore } = await import('../../src/services/elearning-media-runtime')
    const playback = '/api/elearning/media/playback?token=' + encodeURIComponent(await issuePlaybackTicket(fx))
    vi.spyOn(getBootedElearningMediaRangeStore()!, 'getRange').mockImplementation(getRange)

    const open = () => fx.call(null, 'GET', `${root}/form-context?viewId=${view}&publicToken=${publicToken}`)
    const submit = () => fx.call(null, 'POST', `${root}/views/${view}/submit`, { body: { publicToken, data: { [field!]: 'sent' } } })
    const read = () => fx.call(null, 'GET', `${root}/fields?sheetId=${sheet}`, { headers: { authorization: `Bearer ${apiTokenSecret}` } })
    const play = () => fx.call(null, 'GET', playback)
    const records = async () => (await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [sheet])).rows[0].n as number
    const lastUsed = async () => (await fx.db.query('SELECT last_used_at FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].last_used_at

    const before = await records()
    expect((await open()).status).toBe(200)
    expect((await submit()).status).toBe(200)
    expect(await records()).toBe(before + 1)
    expect((await read()).status).toBe(200)
    const used = await lastUsed()
    expect(used).not.toBeNull()
    expect(await play()).toMatchObject({ status: 200, text: 'clip' })
    expect(getRange).toHaveBeenCalledTimes(1)

    // The directory has to be detached first: the connection off, then the row the unbind command writes.
    await fx.db.query("UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE org_id = $1", [fx.orgs.b])
    await fx.db.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1 AND provider <> 'local'`, [fx.orgs.b])
    const closed = await fx.call('aAdmin', 'POST', `/api/admin/orgs/${fx.orgs.b}/close`)
    expect(closed.status, closed.text).toBe(200)
    expect((await fx.db.query('SELECT status FROM orgs WHERE org_id = $1', [fx.orgs.b])).rows).toEqual([{ status: 'closed' }])
    await expect(fx.db.query(`UPDATE orgs SET status = 'active', closed_at = NULL WHERE org_id = $1`, [fx.orgs.b]))
      .rejects.toMatchObject({ constraint: 'orgs_closed_final' })

    getRange.mockClear()
    const stored = await records()
    expect.soft(await open()).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect.soft(await submit()).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect.soft(await records()).toBe(stored)
    expect.soft(await read()).toMatchObject({ status: 401, code: 'INVALID_API_TOKEN' })
    expect.soft(await lastUsed()).toEqual(used)
    expect.soft(await play()).toMatchObject({ status: 404, data: { error: 'not_found' } })
    expect(getRange).not.toHaveBeenCalled()
  })
})
