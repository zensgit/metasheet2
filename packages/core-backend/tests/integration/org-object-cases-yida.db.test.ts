/**
 * MO-S3 preparation: object cases of the YiDa owner send stack (MX-26), every row of it, against one live server in
 * strict multi-organization mode. See tests/org-isolation/object-cases/yida.ts for who asks and what is asserted.
 *
 * The rows run in the order the stack is used: each later one reaches for objects the earlier ones made.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { entryRows } from '../org-isolation/entry-points/rows'
import {
  APP_TYPE, CONFIG_A, CONFIG_B, FORM_A, FORM_B, KEY_TARGETS, PROJECT_NO, ROLE_HEADER, SETUP_DRAFT_HEADER, SOURCES_B,
  installFakeDingTalk, material, onlyTheOwnersOrganization, owner, rowsText, send, type Ask, type FakeDingTalk, type Refusal,
  type World,
} from '../org-isolation/object-cases/yida'
import { ONE_HOME, oneHomeMode, settleHomes } from '../org-isolation/object-cases/home-rule'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const TITLE = 'MO-S3 object cases: YiDa owner send stack (MX-26)'
const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error(`${TITLE}: DATABASE_URL is required when EXPECT_DB=1`)
const suite = baseUrl ? describe : describe.skip

const SWITCHES: Readonly<Record<string, string>> = {
  INTEGRATION_YIDA_OWNER_SEND_ENABLED: 'true',
  INTEGRATION_YIDA_OWNER_ROLE_ENABLED: 'true',
  INTEGRATION_YIDA_MULTI_TARGET_ENABLED: 'true',
  INTEGRATION_YIDA_CONNECTION_TEST_ENABLED: 'true',
  INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED: 'true',
  INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED: 'true',
  INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED: 'true',
  INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED: 'true',
  INTEGRATION_YIDA_RECONCILE_READ_ENABLED: 'true',
  INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED: 'true',
}

const NOT_FOUND: Refusal = [404, 'YIDA_SEND_APPROVAL_NOT_FOUND']
const TEST_DENIED: Refusal = [403, 'YIDA_CONNECTION_TEST_DENIED']
const DRAFT_DENIED: Refusal = [403, 'YIDA_SETUP_DRAFT_DENIED']
const SAVED_DENIED: Refusal = [403, 'YIDA_SAVED_CONNECTION_DENIED']
const INIT_DENIED: Refusal = [403, 'YIDA_INITIALIZATION_DENIED']
const RECONCILE_DENIED: Refusal = [403, 'YIDA_RECONCILE_DENIED']

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const covered: string[] = []
const MX26 = entryRows().filter(row => row.family === 'MX-26')

suite(TITLE, () => {
  let fx: MultiOrgFixture
  let fake: FakeDingTalk
  let world: World
  const envBefore: Record<string, string | undefined> = {}
  /** The anchor's command: names the one registration of the deployment. */
  let anchor = ''
  let draftCount = 0

  const setEnv = (key: string, value: string | undefined): void => {
    if (!(key in envBefore)) envBefore[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const transaction = async <T>(work: (trx: Queryable) => Promise<T>): Promise<T> => {
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      const result = await work({
        isTransaction: true,
        query: async (sql: string, params?: unknown[]) => client.query(sql, params),
      } as unknown as Queryable)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  const one = async <T = any>(sql: string, params: unknown[] = []): Promise<T> => (await fx.db.query(sql, params)).rows[0] as T
  const count = async (table: string): Promise<number> => Number((await one(`SELECT count(*) AS n FROM ${table}`)).n)
  const keep = <T extends string>(value: T): T => {
    expect(value, 'an object of a that the cases reach for').toBeTruthy()
    world.secrets.add(value)
    return value
  }

  const post = (path: string, body: unknown, headers?: Record<string, string>) => ({ method: 'POST' as const, path, body, headers })
  const get = (path: string, headers?: Record<string, string>) => ({ method: 'GET' as const, path, headers })

  // ── Objects of `a`, read from the database so that a case does not depend on what an earlier reply carried ──
  const targetRef = async (slot: number): Promise<string> =>
    keep((await one('SELECT target_ref FROM integration_yida_approved_target WHERE slot = $1', [slot]))?.target_ref)
  const connection = async (name: string): Promise<{ id: string; version: number }> => {
    const row = await one('SELECT connection_id, version FROM integration_yida_saved_connections WHERE name = $1 ORDER BY version DESC', [name])
    return { id: keep(row?.connection_id), version: Number(row.version) }
  }
  const setupDraftVersion = async (): Promise<number> =>
    Number((await one('SELECT version FROM integration_yida_setup_drafts WHERE command_id = $1', [anchor]))?.version ?? 0)

  /** One token exchange per five seconds per process; only requests that got past authorization count. */
  const cooled = async (): Promise<void> => {
    const wait = fake.lastTokenAt + 5_400 - Date.now()
    if (wait > 0) await sleep(wait)
  }
  const candidate = (n: number, formUuid: string, extra: Record<string, unknown> = {}) => {
    const { appKey, appSecret, systemToken, userId } = material(n)
    return { commandId: anchor, mode: 'candidate', material: { appKey, appSecret },
      form: { appType: APP_TYPE, formUuid, systemToken, userId }, ...extra }
  }
  /** `a`'s administrator reads a form with material `n`: what saving or initializing with it then needs. */
  const tested = async (n: number, formUuid: string, extra: Record<string, unknown> = {}): Promise<void> => {
    await cooled()
    const view = await owner(world, post('/initialization/connection-test', candidate(n, formUuid, extra)))
    expect([view.outcome, view.formRead?.outcome]).toEqual(['ok', 'ok'])
  }
  const testedSaved = async (connectionId: string, formUuid: string): Promise<void> => {
    await cooled()
    const view = await owner(world, post('/initialization/connection-test',
      { commandId: anchor, mode: 'saved', connectionId, form: { appType: APP_TYPE, formUuid } }))
    expect([view.outcome, view.formRead?.outcome]).toEqual(['ok', 'ok'])
  }

  /** An outsider asks for the same read of the form that the owner had, then sends the owner's request. */
  const readingFirst = (ask: Ask, body: () => unknown) => async (actor: ActorKey): Promise<Ask> => {
    await cooled()
    await send(world, actor, post('/initialization/connection-test', body()))
    return ask
  }

  type Selection = { operationId: string; rowKey: string; targetRef: string }
  /**
   * Only the one who authorized may send, so an outsider has to get a row of their own as far as a grant: a draft on
   * `a`'s form, its preview and an authorization. Undefined where any of it is refused.
   */
  const theirGrant = async (actor: ActorKey, draft: Awaited<ReturnType<typeof draftBody>>): Promise<string | undefined> => {
    const made = (await send(world, actor, post('/drafts', draft))).data?.data
    if (!made?.operationId) return undefined
    const selection = { operationId: made.operationId, rowKey: made.rows[0].rowKey, targetRef: draft.targetRef }
    const previewDigest = (await send(world, actor, post('/preview', selection))).data?.data?.planDigest
    const grant = await send(world, actor, post('/approvals',
      { ...selection, confirmationId: randomUUID(), acknowledgeOnce: true, previewDigest }, ROLE_HEADER))
    return grant.data?.data?.grantId
  }
  const draftBody = async (code: string) =>
    ({ config: CONFIG_A, rowsText: rowsText(code), allocation: { mode: 'original' }, targetRef: await targetRef(1) })
  const drafted = async (): Promise<Selection> => {
    const body = await draftBody(`A-${++draftCount}`)
    const draft = await owner(world, post('/drafts', body), 201)
    return { operationId: keep(draft.operationId), rowKey: draft.rows[0].rowKey, targetRef: body.targetRef }
  }
  const approvalBody = async (selection: Selection) => {
    const preview = await owner(world, post('/preview', selection))
    return { ...selection, confirmationId: randomUUID(), acknowledgeOnce: true, previewDigest: preview.planDigest }
  }
  const granted = async (selection: Selection): Promise<string> => {
    const grant = await owner(world, post('/approvals', await approvalBody(selection), ROLE_HEADER), 201)
    return keep(grant.grantId)
  }

  // ── The managed sheet of `a`, which feeds the second form ──
  let sheet: { id: string; columns: Array<{ fieldId: string; source: string }>; records: string[] } | undefined
  const managedSheet = async (): Promise<NonNullable<typeof sheet>> => {
    if (sheet) return sheet
    const make = async (route: string, body: unknown): Promise<any> => {
      const reply = await fx.call('aAdmin', 'POST', route, { body })
      expect(reply.status < 300, `${route}: ${reply.status} ${reply.text.slice(0, 400)}`).toBe(true)
      return reply.data.data
    }
    const base = (await make('/api/multitable/bases', { name: 's3-a-yida-base' })).base.id as string
    await fx.db.query('UPDATE meta_bases SET org_id = $2 WHERE id = $1 AND org_id IS NULL', [base, fx.orgs.a])
    const id = keep((await make('/api/multitable/sheets', { baseId: base, name: 's3-a-yida-sheet' })).sheet.id as string)
    const field = async (name: string): Promise<string> =>
      (await make('/api/multitable/fields', { sheetId: id, name, type: 'string' })).field.id as string
    const columns: Array<{ fieldId: string; source: string }> = []
    for (const source of SOURCES_B) columns.push({ fieldId: await field(source), source })
    const key = await field('line-key')
    await fx.db.query(`UPDATE meta_fields SET property = '{"stockPreparation":{"key":true}}'::jsonb WHERE id = $1`, [key])
    const records: string[] = []
    for (const n of [1, 2]) {
      const data = Object.fromEntries(columns.map(c => [c.fieldId, c.source === 'projectNo' ? PROJECT_NO : `${c.source}-${n}`]))
      records.push(keep((await make('/api/multitable/records', { sheetId: id, data: { ...data, [key]: `s3-a-line-${n}` } })).record.id as string))
    }
    await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
      VALUES ($1, $2, $3, $4, 's3-a-object')`, [`s3-a-registry-${randomUUID()}`, fx.orgs.a, PROJECT_NO, id])
    sheet = { id, columns, records }
    return sheet
  }
  const IMPORTED = 's3-a-imported'
  const imported = async (): Promise<string> => {
    const found = await one('SELECT connection_id FROM integration_yida_saved_connections WHERE name = $1', [IMPORTED])
    if (!found) await owner(world, post('/connections/from-initialized', { commandId: anchor, name: IMPORTED, confirm: true }))
    return (await connection(IMPORTED)).id
  }
  const exampleB = { ...Object.fromEntries(SOURCES_B.map(source => [source, source === 'projectNo' ? PROJECT_NO : `example-${source}`])),
    idempotencyKey: 's3-a-registration' }
  const registrationBody = async () => ({ commandId: randomUUID(), connectionId: await imported(),
    draft: { config: CONFIG_B, rowsText: JSON.stringify([exampleB]), allocation: { mode: 'original' } },
    attestation: { kind: 'owner-reviewed-target', reviewRef: 's3-a-review-b' } })

  const setting = async (): Promise<{ version: number; enabled: boolean }> => {
    const row = await one('SELECT version, enabled FROM integration_yida_target_settings WHERE sheet_id = $1', [(await managedSheet()).id])
    return { version: Number(row?.version), enabled: row?.enabled === true }
  }
  const saveBody = async () => {
    const { id, columns } = await managedSheet()
    return { sheetId: id, targetRef: await targetRef(2), enabled: true, expectedVersion: 0, name: 's3-a-setting',
      config: CONFIG_B, columns, connectionId: await imported(), confirmRequired: true }
  }
  const scopeOfSetting = async (): Promise<{ sheetId: string; targetRef: string; version: number }> => {
    let current = await setting()
    const sheetId = (await managedSheet()).id, target = await targetRef(2)
    if (!current.enabled) {
      await owner(world, post('/target-settings/state', { sheetId, targetRef: target, enabled: true, expectedVersion: current.version }))
      current = await setting()
    }
    return { sheetId, targetRef: target, version: current.version }
  }
  /** A row of the sheet sent to the second form and acknowledged, then changed in the sheet. */
  let sentAndEdited: Promise<void> | undefined
  const deliveredThenEdited = (): Promise<void> => sentAndEdited ??= (async () => {
    const scope = await scopeOfSetting()
    const { records, columns } = await managedSheet()
    const { draft } = await owner(world, post('/target-settings/draft', { ...scope, recordId: records[0] }))
    const grantId = await granted({ operationId: keep(draft.operationId), rowKey: draft.rows[0].rowKey, targetRef: scope.targetRef })
    const sent = await owner(world, post('/submissions', { grantId, submissionId: randomUUID() }))
    expect(sent.status).toBe('acknowledged')
    await fx.db.query(`UPDATE meta_records SET version = version + 1, data = data || jsonb_build_object($2::text, 'edited-after-send')
      WHERE id = $1`, [records[0], columns.find(c => c.source === 'material')!.fieldId])
  })()
  const historyItem = async (): Promise<any> => {
    const { records } = await managedSheet()
    const found = await owner(world, post('/target-settings/history', { ...await scopeOfSetting(), recordIds: [records[0]] }))
    return found.items[0]
  }

  const runOf = async (): Promise<string> =>
    keep((await one('SELECT id FROM integration_yida_reconciliation_runs ORDER BY started_at DESC LIMIT 1'))?.id)
  const reconcileBody = async (commandId: string = randomUUID()) => ({ commandId, mode: 'register', projectNo: PROJECT_NO,
    projectKeyTarget: 'project', expectedKeyTargets: KEY_TARGETS, targetRef: await targetRef(1), pageSize: 1, pagesPerStep: 1 })

  beforeAll(async () => {
    for (const [key, value] of Object.entries(SWITCHES)) setEnv(key, value)
    // The seal of the first credentials refuses the public built-in material.
    setEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    setEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    setEnv('INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS', undefined)
    setEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', undefined)
    fake = installFakeDingTalk()
    fx = await createMultiOrgFixture(baseUrl!)
    world = { fx, fake, secrets: new Set([APP_TYPE, FORM_A, FORM_B, PROJECT_NO]) }

    // The operator role, with integration administration, for one person or another of both organizations.
    await fx.db.query(`INSERT INTO roles (id, name) VALUES ('s3_yida_operator', 'S3 YiDa operator')`)
    for (const code of ['integration:admin', 'admin:yida-operate']) {
      await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
      await fx.db.query(`INSERT INTO role_permissions (role_id, permission_code) VALUES ('s3_yida_operator', $1)`, [code])
    }
    for (const actor of ['aAdmin', 'bAdmin', 'bMember', 'moved'] as const) {
      await fx.db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 's3_yida_operator')`, [fx.users[actor]])
    }

    // The deployment's registration, as an operator provisions it: the person who will be moved, in `a`.
    const { provisionYidaInitializationAnchor } = await import('../../src/integration/yida-initialization-bootstrap')
    anchor = keep((await provisionYidaInitializationAnchor({ database: { transaction } },
      { ownerId: fx.users.moved, tenantId: fx.orgs.a })).commandId)
    // While still in `a` they operate it; then they leave.
    const seen = await fx.call('moved', 'GET', '/api/integration/yida-owner-send/initialization')
    expect([seen.status, seen.data?.data?.commandId], seen.text.slice(0, 400)).toEqual([200, anchor])
    await fx.moveMover()
    await settleHomes(fx)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    fake?.restore()
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }, 120_000)

  it('everyone who is to be refused is a full YiDa operator of organization b', async () => {
    const { lockYidaOperator } = await import('../../src/integration/yida-owner-identity')
    for (const actor of ['bAdmin', 'bMember', 'moved'] as const) {
      const membership = await transaction(trx => lockYidaOperator(trx,
        { actorId: fx.users[actor], tenantId: fx.orgs.b, workspaceId: null }))
      expect([actor, membership?.member]).toEqual([actor, true])
    }
  })

  const row = (key: string, run: () => Promise<void>): void => {
    covered.push(key)
    const found = MX26.find(entry => entry.key === key)
    it(found?.caseId ?? `no such row: ${key}`, run, 180_000)
  }

  // ── Before the first form is saved: connection test, saved connections, setup draft ──
  row('POST /api/integration/yida-owner-send/initialization/connection-test', async () => {
    await cooled()
    const ask = post('/initialization/connection-test', candidate(2, FORM_A))
    await onlyTheOwnersOrganization(world, ask, TEST_DENIED, async () => {
      const sent = fake.calls.length
      await tested(2, FORM_A)
      expect(fake.calls.slice(sent)).toEqual([
        'POST https://api.dingtalk.com/v1.0/oauth2/accessToken', 'GET https://api.dingtalk.com/v1.0/yida/forms/formFields'])
    }, async () => { await cooled(); return ask })
  })

  const MAIN = 's3-a-connection'
  row('POST /api/integration/yida-owner-send/connections', async () => {
    await tested(2, FORM_A)
    const body = { name: MAIN, appType: APP_TYPE, material: material(2) }
    const ask = post('/connections', body)
    await onlyTheOwnersOrganization(world, ask, SAVED_DENIED, async () => {
      await tested(2, FORM_A)
      const saved = await owner(world, ask, 201)
      expect(saved).toMatchObject({ name: MAIN, appType: APP_TYPE, version: 1 })
      expect(keep(saved.connectionId)).toBe((await connection(MAIN)).id)
    }, readingFirst(ask, () => candidate(2, FORM_A)))
  })

  row('GET /api/integration/yida-owner-send/connections', async () => {
    const { id } = await connection(MAIN)
    await onlyTheOwnersOrganization(world, get('/connections'), SAVED_DENIED, async () => {
      const listed = await owner(world, get('/connections'))
      expect(listed.connections.map((c: any) => c.connectionId)).toContain(id)
    })
  })

  row('POST /api/integration/yida-owner-send/connections/:connectionId/replace', async () => {
    await tested(3, FORM_A)
    const { id, version } = await connection(MAIN)
    const ask = post(`/connections/${id}/replace`, { expectedVersion: version, material: material(3) })
    await onlyTheOwnersOrganization(world, ask, SAVED_DENIED, async () => {
      await tested(3, FORM_A)
      expect(await owner(world, ask)).toMatchObject({ connectionId: id, version: version + 1 })
      expect((await connection(MAIN)).version).toBe(version + 1)
    }, readingFirst(ask, () => candidate(3, FORM_A)))
  })

  row('POST /api/integration/yida-owner-send/connections/:connectionId/revoke', async () => {
    const { id, version } = await connection(MAIN)
    const ask = post(`/connections/${id}/revoke`, { expectedVersion: version })
    await onlyTheOwnersOrganization(world, ask, SAVED_DENIED, async () => {
      expect(await owner(world, ask)).toEqual({ connectionId: id, revoked: true })
      expect((await one('SELECT status FROM integration_yida_saved_connections WHERE connection_id = $1', [id])).status).toBe('revoked')
    })
  })

  const setupContent = { appType: APP_TYPE, formUuid: FORM_A, connectionId: '', mappingRows: [], rowsText: 's3-a-typed-rows',
    allocationMode: 'original', allocationProjectsText: '', reviewRef: 's3-a-typed-review' }
  const writeDraft = async () => post('/initialization/draft',
    { commandId: anchor, expectedVersion: await setupDraftVersion(), content: setupContent }, SETUP_DRAFT_HEADER)
  const withDraft = async (): Promise<number> => {
    if (!await setupDraftVersion()) await owner(world, await writeDraft())
    return setupDraftVersion()
  }

  row('POST /api/integration/yida-owner-send/initialization/draft', async () => {
    const ask = await writeDraft()
    await onlyTheOwnersOrganization(world, ask, DRAFT_DENIED, async () => {
      const written = await owner(world, ask)
      expect(written.version).toBe(await setupDraftVersion())
      expect(written.version).toBeGreaterThan(0)
    })
  })

  row('GET /api/integration/yida-owner-send/initialization/draft', async () => {
    await withDraft()
    await onlyTheOwnersOrganization(world, get('/initialization/draft'), DRAFT_DENIED, async () => {
      const read = await owner(world, get('/initialization/draft'))
      expect(read.draft.content).toMatchObject({ reviewRef: 's3-a-typed-review', rowsText: 's3-a-typed-rows' })
    })
  })

  row('POST /api/integration/yida-owner-send/initialization/draft/discard', async () => {
    const ask = post('/initialization/draft/discard', { commandId: anchor, expectedVersion: await withDraft() }, SETUP_DRAFT_HEADER)
    await onlyTheOwnersOrganization(world, ask, DRAFT_DENIED, async () => {
      expect(await owner(world, ask)).toEqual({ commandId: anchor, discarded: true })
      expect(await setupDraftVersion()).toBe(0)
    })
  })

  // ── The first form ──
  row('POST /api/integration/yida-owner-send/initialization', async () => {
    await tested(1, FORM_A)
    const { userId } = material(1)
    const ask = post('/initialization', { commandId: anchor, material: material(1),
      draft: { config: CONFIG_A, rowsText: rowsText('A-INIT'), allocation: { mode: 'original' } },
      attestation: { kind: 'owner-reviewed-target', reviewRef: 's3-a-review', executionIdentity: userId },
      expectedDraftVersion: await setupDraftVersion() })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      await tested(1, FORM_A)
      expect(await owner(world, ask, 201)).toMatchObject({ commandId: anchor, status: 'initialized' })
      expect((await one('SELECT tenant_id FROM integration_yida_approved_target WHERE slot = 1')).tenant_id).toBe(fx.orgs.a)
    }, readingFirst(ask, () => candidate(1, FORM_A)))
  })

  row('GET /api/integration/yida-owner-send/initialization', async () => {
    await targetRef(1)
    const operationId = keep((await one('SELECT operation_id FROM integration_yida_initializations WHERE slot = 1')).operation_id)
    await onlyTheOwnersOrganization(world, get('/initialization'), INIT_DENIED, async () => {
      const status = await owner(world, get('/initialization'))
      expect([status.status, status.draft.operationId]).toEqual(['initialized', operationId])
    })
  })

  // ── Drafts, approvals, sends ──
  row('POST /api/integration/yida-owner-send/drafts', async () => {
    const body = await draftBody('A-DRAFTS')
    await onlyTheOwnersOrganization(world, post('/drafts', body), NOT_FOUND, async () => {
      const before = await count('integration_yida_draft_operations')
      expect(await owner(world, post('/drafts', body), 201)).toMatchObject({ rowCount: 1, reused: false })
      expect(await count('integration_yida_draft_operations')).toBe(before + 1)
    })
  })

  row('POST /api/integration/yida-owner-send/preview', async () => {
    const ask = post('/preview', await drafted())
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      expect((await owner(world, ask)).payload).toMatchObject({ project: PROJECT_NO, part_code: `A-${draftCount}` })
    })
  })

  row('POST /api/integration/yida-owner-send/approvals', async () => {
    const selection = await drafted()
    const body = await approvalBody(selection)
    const ask = post('/approvals', body, ROLE_HEADER)
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      const before = await count('integration_yida_send_approvals')
      expect(await owner(world, ask, 201)).toMatchObject({ status: 'approved', reused: false })
      expect(await count('integration_yida_send_approvals')).toBe(before + 1)
    }, async (actor) => {
      const preview = await send(world, actor, post('/preview', selection))
      const digest = preview.data?.data?.planDigest
      return digest ? { ...ask, body: { ...body, previewDigest: digest } } : ask
    })
  })

  row('GET /api/integration/yida-owner-send/approvals/:grantId', async () => {
    const grantId = await granted(await drafted())
    const ask = get(`/approvals/${grantId}`)
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      expect((await owner(world, ask)).approval).toMatchObject({ grantId, status: 'approved' })
    })
  })

  row('POST /api/integration/yida-owner-send/approvals/:grantId/revoke', async () => {
    const grantId = await granted(await drafted())
    const ask = post(`/approvals/${grantId}/revoke`, {})
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      expect(await owner(world, ask)).toMatchObject({ grantId, revoked: true })
      expect(Number((await one('SELECT count(*) AS n FROM integration_yida_send_revocations WHERE grant_id = $1', [grantId])).n)).toBe(1)
    })
  })

  row('POST /api/integration/yida-owner-send/submissions', async () => {
    const ask = post('/submissions', { grantId: await granted(await drafted()), submissionId: randomUUID() })
    const theirDraft = await draftBody('B-THROUGH-A')
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      const sent = fake.calls.length
      expect(await owner(world, ask)).toMatchObject({ status: 'acknowledged', externalWriteAttempted: true })
      expect(fake.calls.slice(sent)).toContain('POST https://api.dingtalk.com/v1.0/yida/forms/instances')
    }, async (actor) => {
      const grantId = await theirGrant(actor, theirDraft)
      return grantId ? post('/submissions', { grantId, submissionId: randomUUID() }) : ask
    })
  })

  row('POST /api/integration/yida-owner-send/submissions/retry', async () => {
    const grantId = await granted(await drafted())
    fake.rejectTokens = true
    try {
      expect(await owner(world, post('/submissions', { grantId, submissionId: randomUUID() })))
        .toMatchObject({ status: 'prepared', retryAvailable: true, externalWriteAttempted: false })
    } finally { fake.rejectTokens = false }
    const ask = post('/submissions/retry', { grantId, submissionId: randomUUID(), acknowledgeOnce: true })
    const theirDraft = await draftBody('B-RETRY-THROUGH-A')
    await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
      expect(await owner(world, ask)).toMatchObject({ status: 'acknowledged', externalWriteAttempted: true })
    }, async (actor) => {
      const own = await theirGrant(actor, theirDraft)
      if (!own) return ask
      // A send of their own that stops before the form, which is what there is to retry.
      fake.rejectTokens = true
      try { await send(world, actor, post('/submissions', { grantId: own, submissionId: randomUUID() })) } finally { fake.rejectTokens = false }
      return post('/submissions/retry', { grantId: own, submissionId: randomUUID(), acknowledgeOnce: true })
    })
  })

  row('GET /api/integration/yida-owner-send/owner-activity', async () => {
    const ask = get('/owner-activity', ROLE_HEADER)
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      const activity = await owner(world, ask)
      expect(activity.isMember).toBe(true)
      expect(activity.entries.map((entry: any) => entry.action)).toContain('initialize')
    })
  })

  // ── More forms, and settings over a managed sheet ──
  row('POST /api/integration/yida-owner-send/connections/from-initialized', async () => {
    const ask = post('/connections/from-initialized', { commandId: anchor, name: IMPORTED, confirm: true })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      const saved = await owner(world, ask)
      expect(saved).toMatchObject({ name: IMPORTED, appType: APP_TYPE, version: 1 })
      expect(keep(saved.connectionId)).toBe((await connection(IMPORTED)).id)
    })
  })

  row('POST /api/integration/yida-owner-send/targets', async () => {
    const ask = post('/targets', await registrationBody())
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      const view = await owner(world, ask, 201)
      expect(view.registered.slot).toBe(2)
      expect(view.registered.targetRef).toBe(await targetRef(2))
    })
  })

  row('GET /api/integration/yida-owner-send/targets', async () => {
    const refs = [await targetRef(1), await targetRef(2)]
    await onlyTheOwnersOrganization(world, get('/targets'), INIT_DENIED, async () => {
      expect((await owner(world, get('/targets'))).targets.map((t: any) => t.targetRef)).toEqual(refs)
    })
  })

  row('POST /api/integration/yida-owner-send/target-settings/save', async () => {
    const body = await saveBody()
    await testedSaved(body.connectionId, FORM_B)
    const ask = post('/target-settings/save', body)
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      await testedSaved(body.connectionId, FORM_B)
      expect(await owner(world, ask)).toMatchObject({ targetRef: body.targetRef, version: 1, enabled: true })
      expect(await setting()).toEqual({ version: 1, enabled: true })
    }, readingFirst(ask, () => ({ commandId: anchor, mode: 'saved', connectionId: body.connectionId,
      form: { appType: APP_TYPE, formUuid: FORM_B } })))
  })

  row('POST /api/integration/yida-owner-send/target-settings/list', async () => {
    const { sheetId, targetRef: target } = await scopeOfSetting()
    const ask = post('/target-settings/list', { sheetId })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      expect((await owner(world, ask)).settings).toMatchObject([{ targetRef: target, name: 's3-a-setting' }])
    })
  })

  row('POST /api/integration/yida-owner-send/target-settings/state', async () => {
    const { sheetId, targetRef: target, version } = await scopeOfSetting()
    const ask = post('/target-settings/state', { sheetId, targetRef: target, enabled: false, expectedVersion: version })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      expect(await owner(world, ask)).toMatchObject({ version: version + 1, enabled: false })
      expect(await setting()).toEqual({ version: version + 1, enabled: false })
    })
  })

  row('POST /api/integration/yida-owner-send/target-settings/draft', async () => {
    const scope = await scopeOfSetting()
    const { records } = await managedSheet()
    const ask = post('/target-settings/draft', { ...scope, recordId: records[1] })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      const before = await count('integration_yida_setting_operations')
      expect(await owner(world, ask)).toMatchObject({ matched: true, draft: { rowCount: 1 } })
      expect(await count('integration_yida_setting_operations')).toBe(before + 1)
    })
  })

  row('POST /api/integration/yida-owner-send/target-settings/history', async () => {
    await deliveredThenEdited()
    const { records } = await managedSheet()
    const ask = post('/target-settings/history', { ...await scopeOfSetting(), recordIds: [records[0]] })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      expect((await owner(world, ask)).items).toMatchObject([{ recordId: records[0], status: 'acknowledged', comparison: 'changed' }])
    })
  })

  row('POST /api/integration/yida-owner-send/target-settings/review', async () => {
    await deliveredThenEdited()
    const item = await historyItem()
    const { records } = await managedSheet()
    const ask = post('/target-settings/review', { ...await scopeOfSetting(), recordId: records[0],
      ledgerId: keep(item.ledgerId), reviewToken: item.reviewToken, confirmReviewed: true })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      const before = await count('integration_yida_material_reviews')
      expect((await owner(world, ask)).item).toMatchObject({ recordId: records[0], comparison: 'reviewed' })
      expect(await count('integration_yida_material_reviews')).toBe(before + 1)
    })
  })

  row('POST /api/integration/yida-owner-send/issue-confirm-writeback', async () => {
    await deliveredThenEdited()
    // The second form: the first one is the test copy, which may not be listed for write-back.
    const target = await targetRef(2)
    const ledgerId = keep((await one(`SELECT id FROM integration_yida_delivery_ledger
      WHERE status = 'acknowledged' AND target_ref = $1 ORDER BY id LIMIT 1`, [target]))?.id)
    const ask = post('/issue-confirm-writeback', { ledgerIds: [ledgerId] })
    // Listed only now, so that the run after each send found nothing to do with the row.
    setEnv('INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS', target)
    try {
      await onlyTheOwnersOrganization(world, ask, NOT_FOUND, async () => {
        const run = await owner(world, ask)
        // The managed mapping sends no identity column, so there is no cell to write: the run records that for the row.
        expect(run.results).toMatchObject([{ ledgerId, kind: 'outcome', outcome: 'payload_unmapped', recorded: true }])
        expect(Number((await one('SELECT count(*) AS n FROM integration_yida_issue_confirm_writeback WHERE ledger_id = $1', [ledgerId])).n)).toBe(1)
      })
    } finally { setEnv('INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS', undefined) }
  })

  // ── Cut-over reconciliation ──
  row('POST /api/integration/yida-owner-send/reconciliations', async () => {
    const ask = post('/reconciliations', await reconcileBody())
    await onlyTheOwnersOrganization(world, ask, RECONCILE_DENIED, async () => {
      const run = await owner(world, ask)
      expect(run).toMatchObject({ status: 'running', pagesDone: 1 })
      expect(keep(run.runId)).toBe(await runOf())
    })
  })

  row('GET /api/integration/yida-owner-send/reconciliations/:runId', async () => {
    const runId = await runOf()
    const ask = get(`/reconciliations/${runId}`)
    await onlyTheOwnersOrganization(world, ask, RECONCILE_DENIED, async () => {
      expect(await owner(world, ask)).toMatchObject({ runId, pagesDone: 1 })
    })
  })

  row('POST /api/integration/yida-owner-send/reconciliations/abandon', async () => {
    // The run the first case left running; a target has at most one.
    if (!await one("SELECT 1 FROM integration_yida_reconciliation_runs WHERE status = 'running'")) {
      await owner(world, post('/reconciliations', await reconcileBody()))
    }
    const runId = keep((await one("SELECT id FROM integration_yida_reconciliation_runs WHERE status = 'running'")).id)
    const ask = post('/reconciliations/abandon', { targetRef: await targetRef(1) })
    await onlyTheOwnersOrganization(world, ask, RECONCILE_DENIED, async () => {
      expect(await owner(world, ask)).toMatchObject({ runId, status: 'failed', lastErrorCode: 'ABORTED' })
    })
  })

  // ── Last: it moves the first form to another generation of credentials ──
  row('POST /api/integration/yida-owner-send/credential-rotation', async () => {
    const NEXT = 's3-a-next-connection'
    await tested(4, 'FORM-S3-ADD', { purpose: 'add-connection' })
    await owner(world, post('/connections', { name: NEXT, appType: APP_TYPE, material: material(4) }), 201)
    const { id } = await connection(NEXT)
    await testedSaved(id, FORM_A)
    const target = await targetRef(1)
    const ask = post('/credential-rotation', { commandId: randomUUID(), targetRef: target, connectionId: id,
      expectedGeneration: 1, executor: material(4).userId, confirm: true })
    await onlyTheOwnersOrganization(world, ask, INIT_DENIED, async () => {
      await testedSaved(id, FORM_A)
      expect(await owner(world, ask)).toMatchObject({ targetRef: target, credentialGeneration: 2 })
      expect(Number((await one(`SELECT m.generation FROM integration_yida_approved_target t
        JOIN integration_yida_credential_materials m USING (credential_ref) WHERE t.slot = 1`)).generation)).toBe(2)
    }, readingFirst(ask, () => ({ commandId: anchor, mode: 'saved', connectionId: id, form: { appType: APP_TYPE, formUuid: FORM_A } })))
  })

  it('the one-home rule stands as this run says', async () => {
    expect(await oneHomeMode(fx)).toBe(ONE_HOME)
  })

  it('every row of the family has its case, once', () => {
    expect([...covered].sort()).toEqual(MX26.map(entry => entry.key).sort())
    expect(MX26.filter(entry => entry.status !== 'sealed')).toEqual([])
  })
})
