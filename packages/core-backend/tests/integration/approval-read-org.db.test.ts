/**
 * Approvals are read by the organization of the session: every list, count, badge, export and single read, through the
 * running server, for the instances of two organizations and for instances that name none.
 *
 * A reader is tied to an instance in every way the read predicates know (ARMS). The same ties exist on an instance of
 * each organization and on one without an organization, so what separates them can only be the organization.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from 'pg'
import type { Socket } from 'socket.io-client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { getAccessPreset } from '../../src/auth/access-presets'
import { approvalInstanceOrgCondition } from '../../src/org/object-org'
import { LocalFsApprovalAttachmentStore } from '../../src/services/approval-attachment-storage'
import { canReadApprovalInstance, readableApprovalInstances } from '../../src/services/approval-instance-readability'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { collect, connectClient, once, settle, until } from '../helpers/realtime-protection-harness'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

/** The organization the session is taken to name, for one case; otherwise the session says it. */
const session = vi.hoisted(() => ({ org: undefined as string | undefined }))
vi.mock('../../src/org/acting-org', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/acting-org')>()
  return { ...actual, actingOrgOf: (req: Parameters<typeof actual.actingOrgOf>[0]) => session.org ?? actual.actingOrgOf(req) }
})

const adapter = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('../../src/data-adapters/PLMAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/data-adapters/PLMAdapter')>()
  const offline = (name: string) => async () => {
    adapter.calls.push(name)
    throw new Error('Offline adapter')
  }
  return { ...actual, PLMAdapter: class extends actual.PLMAdapter {
    connect = offline('connect')
    getApprovals = offline('getApprovals')
    getApprovalById = offline('getApprovalById')
    getApprovalHistory = offline('getApprovalHistory')
    approveApproval = offline('approveApproval')
  } }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

type Owner = 'a' | 'b' | 'none'
const OWNERS: readonly Owner[] = ['a', 'b', 'none']
const ARMS = ['own', 'seat', 'role', 'queue', 'copy', 'copyRole', 'acted', 'external', 'decided'] as const
type Arm = typeof ARMS[number]
/** The ties a single read accepts: the list also shows permission queues and records of other systems. */
const READABLE_ARMS: readonly Arm[] = ['own', 'seat', 'role', 'copy', 'copyRole', 'acted']
const SECRET = 'approval-read-org-card-secret'
const suffix = randomUUID().slice(0, 8)
const idOf = (owner: Owner, arm: Arm): string => `read-${suffix}-${owner}-${arm}`
const UNKNOWN = `read-${suffix}-unknown`
const attachmentOf = (instance: string): string => `att-${instance}`
const deliveryOf = (instance: string): string => `card-${instance}`

describe.skipIf(!url)('approvals are read by the organization of the session', () => {
  let fx: MultiOrgFixture
  let files: string
  const sockets: Socket[] = []

  beforeAll(async () => {
    files = mkdtempSync(path.join(tmpdir(), 'approval-read-org-'))
    for (const [key, value] of Object.entries({
      APPROVAL_ATTACHMENT_STORAGE_DIR: files, APPROVAL_CARD_LINK_SECRET: SECRET,
      APPROVAL_CC_UNREAD_BADGE_ENABLED: 'true', APPROVAL_MINE_OUTCOME_BADGE_ENABLED: 'true',
    })) vi.stubEnv(key, value)
    fx = await createMultiOrgFixture(url!)
    for (const owner of OWNERS) for (const arm of ARMS) await seed(owner, arm)
  }, 600_000)

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close()
    // Who reminds or comments has then acted on the instance, and would see it in the lists below.
    await fx.db.query(`DELETE FROM approval_records WHERE action IN ('remind', 'comment')`)
    await fx.db.query(`DELETE FROM approval_instances WHERE source_system = 'plm'`)
  })

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
    if (files) rmSync(files, { recursive: true, force: true })
  }, 120_000)

  async function seed(owner: Owner, arm: Arm, id = idOf(owner, arm)): Promise<void> {
    const reader = fx.users.bMember
    const own = arm === 'own' || arm === 'decided'
    await fx.db.query(
      `INSERT INTO approval_instances (id, status, version, source_system, workflow_key, title, requester_snapshot, current_node_key, org_id)
       VALUES ($1, $2, 1, $3, 'approval-read-org', $1, $4::jsonb, 'approve', $5)`,
      [id, arm === 'acted' || arm === 'decided' ? 'approved' : 'pending', arm === 'external' ? 'other-system' : 'platform',
        JSON.stringify({ id: own ? reader : `requester-${id}`, name: `Name ${id}`, department: `Department ${id}` }),
        owner === 'none' ? null : fx.orgs[owner]],
    )
    const seats: Partial<Record<Arm, [string, string]>> = {
      seat: ['user', reader], role: ['role', 's2a_member'], queue: ['source_queue', 'approvals:act'],
    }
    const seat = seats[arm]
    if (seat) {
      await fx.db.query(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, entry_epoch)
        VALUES ($1, $2, $3, 'approve', 1)`, [id, ...seat])
    }
    const record = (action: string, actor: string, metadata: object) => fx.db.query(
      `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version, metadata)
       VALUES ($1, $2, $3, 'pending', 'approved', 1, $4::jsonb)`, [id, action, actor, JSON.stringify(metadata)])
    if (arm === 'copy') await record('cc', 'someone', { targetType: 'user', targetId: reader })
    if (arm === 'copyRole') await record('cc', 'someone', { targetType: 'role', targetId: 's2a_member' })
    if (arm === 'acted') await record('approve', reader, {})
    if (arm === 'decided') await record('approve', 'someone', {})
    await fx.db.query(
      `INSERT INTO approval_metrics (instance_id, tenant_id, started_at, terminal_at, terminal_state, duration_seconds, sla_hours, sla_breached, sla_breached_at)
       VALUES ($1, 'default', now() - interval '3 days', $2, $3, $4, 1, true, now())`,
      arm === 'decided' ? [id, new Date(), 'approved', 60] : [id, null, null, null])
    if (!READABLE_ARMS.includes(arm)) return
    // The attachment names the reader's organization itself: only its instance tells whose it is.
    await fx.db.query(
      `INSERT INTO approval_attachments (id, org_id, uploader_id, instance_id, storage_key, file_name, mime_type, size_bytes, status, scan_state, bind_kind, node_key)
       VALUES ($1, $2, 'someone', $3, $1, $1, 'text/plain', 4, 'bound', 'clean', 'process', 'approve')`,
      [attachmentOf(id), fx.orgs.b, id])
    await new LocalFsApprovalAttachmentStore(files).put(attachmentOf(id), Buffer.from('text'))
    await fx.db.query(
      `INSERT INTO dingtalk_approval_card_deliveries (id, instance_id, node_key, recipient_user_id, recipient_dingtalk_user_id, delivery_kind, send_status, entry_epoch)
       VALUES ($1, $2, 'approve', $3, 'external', 'work_notice_action_card', 'sent', 1)`, [deliveryOf(id), id, reader])
  }

  /** Runs it and answers the statements sent meanwhile, without their parameter numbers. */
  const sent = async (run: () => Promise<unknown>): Promise<string[]> => {
    const texts: string[] = []
    const query = Client.prototype.query
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
      texts.push(String(args[0]?.text ?? args[0]).replace(/\$\d+/g, '$'))
      return (query as any).apply(this, args)
    } as never)
    try {
      await run()
    } finally {
      spy.mockRestore()
    }
    return texts
  }

  /** Runs it while the database refuses the statements `lookup` names, all of them or only the first. */
  const failing = async <T>(lookup: RegExp, which: 'all' | 'first', run: () => Promise<T>): Promise<{ answer: T; refused: number }> => {
    const query = Client.prototype.query
    let refused = 0
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
      const text = String(args[0]?.text ?? args[0])
      if (lookup.test(text) && (which === 'all' || refused === 0)) {
        refused += 1
        const broken = `${text} AND 1 / 0 = 1`
        args[0] = typeof args[0] === 'string' ? broken : { ...args[0], text: broken }
      }
      return (query as any).apply(this, args)
    } as never)
    try {
      return { answer: await run(), refused }
    } finally {
      spy.mockRestore()
    }
  }

  /** Whose seeded instances an answer names. */
  const seen = (text: string): string[] => [...new Set([...text.matchAll(new RegExp(`read-${suffix}-(?:a|b|none)-[A-Za-z]+`, 'g'))]
    .map(([id]) => id.slice(`read-${suffix}-`.length)))].sort()
  const named = (owners: readonly Owner[], arms: readonly Arm[]): string[] => owners.flatMap(owner => arms.map(arm => `${owner}-${arm}`)).sort()
  const get = async (actor: ActorKey, route: string): Promise<Reply> => {
    const reply = await fx.call(actor, 'GET', route)
    expect(reply.status, `${route} ${reply.text.slice(0, 300)}`).toBe(200)
    return reply
  }
  const compatible = async <T>(run: () => Promise<T>, pin = 'false'): Promise<T> => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', pin)
    try {
      return await run()
    } finally {
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
      vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
    }
  }

  const NOT_FOUND = [404, 'APPROVAL_NOT_FOUND'] as const
  /** The attachment routes answer with a bare code. */
  const refusalOf = ({ status, code, data }: Reply): readonly [number, string | undefined] => [status, code ?? data?.error]
  const metricsOf = (id: string) => fx.call('bMember', 'GET', `/api/approvals/metrics/instances/${id}`)
  const markRead = (id: string) => fx.call('bMember', 'POST', `/api/approvals/${id}/mark-read`, { body: {} })
  const attachmentsOf = (id: string) => fx.call('bMember', 'POST', '/api/approval/attachments/refs', { body: { instanceId: id, ids: [attachmentOf(id)] } })
  const upload = (id: string) => {
    const body = new FormData()
    body.set('stagedInstanceId', id)
    body.set('file', new Blob(['text'], { type: 'text/plain' }), 'note.txt')
    return fx.call('bMember', 'POST', '/api/approval/attachments/process', { body })
  }

  const all = 'sourceSystem=all&pageSize=200'
  /** [what, route, the ties it shows to a member, the ties it shows to an administrator] */
  const LISTS: ReadonlyArray<readonly [string, string, readonly Arm[], readonly Arm[]]> = [
    ['the whole pending scope', `/api/approvals?${all}&status=pending`, ['own', 'seat', 'role', 'queue', 'copy', 'copyRole', 'external'],
      ['own', 'seat', 'role', 'queue', 'copy', 'copyRole', 'external']],
    ['the decided scope', `/api/approvals?${all}&status=approved`, ['acted', 'decided'], ['acted', 'decided']],
    ['the pending tab', '/api/approvals?tab=pending&pageSize=200', ['seat', 'role', 'queue'], ['role', 'queue']],
    ['the own tab', '/api/approvals?tab=mine&pageSize=200', ['own', 'decided'], []],
    ['the copy tab', '/api/approvals?tab=cc&pageSize=200', ['copy', 'copyRole'], ['copyRole']],
    ['the completed tab', `/api/approvals?tab=completed&${all}`, ['acted', 'decided'], []],
    ['the processed tab', `/api/approvals?tab=processed&${all}`, ['acted'], []],
    ['the export', `/api/approvals?${all}&format=csv&status=pending&limit=500`, ['own', 'seat', 'role', 'copy', 'copyRole'],
      ['own', 'seat', 'role', 'queue', 'copy', 'copyRole', 'external']],
    ['the pending feed', '/api/approvals/pending?limit=200', ['own', 'seat', 'role', 'queue', 'copy', 'copyRole'],
      ['own', 'seat', 'role', 'queue', 'copy', 'copyRole']],
    ['the todo list', '/api/todo/items?sources=approval', ['seat', 'role', 'queue'], ['role', 'queue']],
  ]

  describe('the readability of many instances', () => {
    it('is what each of them answers alone', async () => {
      const ids = [...OWNERS.flatMap(owner => ARMS.map(arm => idOf(owner, arm))), UNKNOWN, `plm:${UNKNOWN}`, '', idOf('b', 'own')]
      const sizes = new Set<number>()
      const compare = async (what: string, orgs: ReadonlyArray<string | undefined>) => {
        for (const viewer of [fx.users.bMember, fx.users.bAdmin, fx.users.aAdmin, 'nobody', '']) {
          for (const authenticatedTenantId of orgs) {
            const alone: string[] = []
            for (const id of new Set(ids)) if (await canReadApprovalInstance(fx.db, viewer, id, { authenticatedTenantId })) alone.push(id)
            const together = await readableApprovalInstances(fx.db, viewer, ids, { authenticatedTenantId })
            expect.soft([...together].sort(), `${what} ${viewer} ${authenticatedTenantId}`).toEqual(alone.sort())
            sizes.add(together.size)
          }
        }
      }
      await compare('strict', [fx.orgs.a, fx.orgs.b, undefined])
      for (const pin of ['false', 'true']) await compatible(() => compare(`compatibility, pin ${pin}`, [undefined]), pin)
      // From nobody, who reads none, to an administrator in compatibility mode, who reads all.
      expect([sizes.has(0), sizes.has(OWNERS.length * ARMS.length), sizes.size > 3]).toEqual([true, true, true])
    })

    it('costs an export of all rows the statements of an export of one', async () => {
      const exported = async (limit: number) => {
        let rows = 0
        const texts = await sent(async () => {
          rows = (await get('bAdmin', `/api/approvals?${all}&format=csv&status=pending&limit=${limit}`)).text.trim().split('\n').length - 1
        })
        // The two lookups of the roles, and what reads an instance by its id.
        return { rows, statements: texts.filter(text =>
          /FROM user_roles ur LEFT JOIN roles|SELECT role FROM users|FROM approval_instances i\s+WHERE i\.id = /.test(text)).length }
      }
      const compare = async () => {
        const one = await exported(1)
        const every = await exported(500)
        expect([one.rows, one.statements > 0]).toEqual([1, true])
        expect(every.rows).toBeGreaterThan(5)
        expect(every.statements).toBe(one.statements)
      }
      await compare()
      await compatible(compare)
    })

    const ROLE = /^SELECT role FROM users WHERE id = \$1 AND is_active = TRUE$/
    const ROLES = /^SELECT ur\.role_id, r\.name FROM user_roles ur LEFT JOIN roles r ON r\.id = ur\.role_id WHERE ur\.user_id = \$1$/
    const INSTANCES = /^SELECT i\.id FROM approval_instances i\s+WHERE i\.id = ANY/
    const csv = (filter = '') => `/api/approvals?${all}&format=csv&status=pending&limit=500${filter}`
    /** What an export is as a file: its type and the headers only a file has. */
    const file = async (route: string) => {
      const fetched = vi.spyOn(globalThis, 'fetch')
      try {
        const { status, code, text } = await fx.call('bMember', 'GET', route)
        const { headers } = await (fetched.mock.results.at(-1)!.value as Promise<Response>)
        return { status, code, text, type: headers.get('content-type')?.split(';')[0], named: headers.get('content-disposition') !== null,
          rows: headers.get('x-approval-export-row-count') }
      } finally {
        fetched.mockRestore()
      }
    }

    it.each([
      ['the role of the person', ROLE, 'all'], ['the roles given to the person', ROLES, 'all'], ['the instances', INSTANCES, 'all'],
      // The scope of the list asks for the roles before the export does: a file without the rows of a role is no export either.
      ['the role of the person, once', ROLE, 'first'], ['the roles given to the person, once', ROLES, 'first'],
    ] as const)('fails an export when %s cannot be read, and hands out no file', async (_what, lookup, which) => {
      const check = async () => {
        const { answer, refused } = await failing(lookup, which, () => file(csv()))
        expect(refused).toBeGreaterThan(0)
        expect.soft({ ...answer, text: undefined }).toEqual(
          { status: 500, code: 'APPROVAL_EXPORT_FAILED', type: 'application/json', named: false, rows: null })
      }
      await check()
      await compatible(check)
    })

    it('hands out an empty file when the person may read none of what the list shows, or the list shows nothing', async () => {
      const check = async (mine: Owner) => {
        // The queue is in the list and not among what a single read accepts.
        for (const filter of [`&search=${idOf(mine, 'queue')}`, '&search=nothing-of-this-name']) {
          const { status, type, text, rows } = await file(csv(filter))
          expect.soft([status, type, text.trim().split('\n').length, rows], filter).toEqual([200, 'text/csv', 1, '0'])
        }
        expect.soft((await get('bMember', `/api/approvals?${all}&status=pending&search=${idOf(mine, 'queue')}`)).data.total).toBe(1)
      }
      await check('b')
      await compatible(() => check('b'))
    })

    it('shows less in a list when the roles cannot be read, as before', async () => {
      const { answer } = await failing(ROLES, 'all', () => get('bMember', `/api/approvals?${all}&status=pending`))
      expect(seen(answer.text)).toEqual(named(['b'], ['own', 'seat', 'queue', 'copy', 'external']))
    })
  })

  describe('strict mode', () => {
    it.each(LISTS)('%s holds only the own organization, also for an administrator', async (_name, route, member, administrator) => {
      for (const pin of ['false', 'true']) {
        vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', pin)
        expect.soft(seen((await get('bMember', route)).text), `member, pin ${pin}`).toEqual(named(['b'], member))
        expect.soft(seen((await get('bAdmin', route)).text), `administrator of b, pin ${pin}`).toEqual(named(['b'], administrator))
        expect.soft(seen((await get('aAdmin', route)).text), `administrator of a, pin ${pin}`).toEqual(named(['a'], administrator))
      }
      vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
    })

    it('a reader without an organization reads none, and the statement says so', async () => {
      const params: unknown[] = ['before']
      expect(approvalInstanceOrgCondition(null, 'i', params)).toBe(' AND i.org_id = $2')
      expect(params).toEqual(['before', null])
      const listed = (org: string | null) => {
        const own: unknown[] = [`read-${suffix}-%`]
        return fx.db.query(`SELECT i.id FROM approval_instances i WHERE i.id LIKE $1${approvalInstanceOrgCondition(org, 'i', own)}`, own)
      }
      expect((await listed(null)).rows).toEqual([])
      expect((await listed(fx.orgs.b)).rows).toHaveLength(ARMS.length)
      const ids = OWNERS.flatMap(owner => READABLE_ARMS.map(arm => idOf(owner, arm)))
      for (const access of [{}, { actingOrgId: '' }]) {
        expect([...await readableApprovalInstances(fx.db, fx.users.bMember, ids, access)]).toEqual([])
        for (const id of ids) expect(await canReadApprovalInstance(fx.db, fx.users.bMember, id, access), id).toBe(false)
      }
      expect([...await readableApprovalInstances(fx.db, fx.users.bMember, ids, { actingOrgId: fx.orgs.b })].sort())
        .toEqual(READABLE_ARMS.map(arm => idOf('b', arm)).sort())
    })

    it('takes no organization from the request', async () => {
      for (const key of ['tenantId', 'orgId', 'organizationId']) {
        const route = `/api/approvals?${all}&status=pending&${key}=${fx.orgs.a}`
        const reply = await fx.call('bMember', 'GET', route, { headers: { 'x-tenant-id': fx.orgs.a, 'x-org-id': fx.orgs.a } })
        expect(seen(reply.text).filter(name => !name.startsWith('b-'))).toEqual([])
      }
      for (const route of ['summary', 'report', 'people', 'teams', 'breaches']) {
        const reply = await fx.call('bAdmin', 'GET', `/api/approvals/metrics/${route}?tenantId=${fx.orgs.a}`, { headers: { 'x-tenant-id': fx.orgs.a } })
        expect(reply.status).toBe(200)
        expect(seen(reply.text).filter(name => !name.startsWith('b-'))).toEqual([])
      }
    })

    it('counts what the lists hold', async () => {
      const own = await fx.db.query(`SELECT count(*)::int AS n FROM approval_assignments a JOIN approval_instances i ON i.id = a.instance_id
        WHERE i.org_id = $1 AND i.status = 'pending' AND a.is_active AND a.assignee_id = ANY($2)`,
      [fx.orgs.b, [fx.users.bMember, 's2a_member', 'approvals:act']])
      expect(own.rows[0].n).toBe(3)
      expect((await get('bMember', '/api/approvals/pending-count?sourceSystem=all')).data).toEqual({ count: 3, unreadCount: 3 })
      expect((await get('bMember', '/api/todo/count?sources=approval')).data.count).toBe(3)
      expect((await get('bMember', '/api/approvals/cc-unread-count?sourceSystem=all')).data).toEqual({ count: 2 })
      expect((await get('bMember', '/api/approvals/mine-outcomes/unseen-count?sourceSystem=all')).data).toEqual({ count: 1 })
    })

    it('computes the metrics of the own organization', async () => {
      for (const [actor, owner] of [['aAdmin', 'a'], ['bAdmin', 'b']] as const) {
        const { rows } = await fx.db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE m.terminal_at IS NULL AND m.sla_breached)::int AS active
          FROM approval_metrics m JOIN approval_instances i ON i.id = m.instance_id WHERE i.org_id = $1`, [fx.orgs[owner]])
        const read = async (name: string) => (await get(actor, `/api/approvals/metrics/${name}`)).data.data
        expect((await read('summary')).total).toBe(rows[0].total)
        const report = await read('report')
        expect(report.summary.total).toBe(rows[0].total)
        expect(seen(JSON.stringify(report.slowestInstances))).toEqual([`${owner}-decided`])
        expect(report.breachedTemplates.reduce((sum: number, row: { total: number }) => sum + row.total, 0)).toBe(ARMS.length)
        const active = await read('breaches')
        expect(active).toHaveLength(rows[0].active)
        expect(seen(JSON.stringify(active))).toEqual(named([owner], ARMS.filter(arm => arm !== 'decided')))
        // The reader asked for several of the instances: one line, under one of the names they have there.
        const people = await read('people')
        const theirs = await fx.db.query(`SELECT count(*)::int AS n FROM approval_metrics m JOIN approval_instances i ON i.id = m.instance_id
          WHERE i.org_id = $1 AND i.requester_snapshot->>'id' = $2`, [fx.orgs[owner], fx.users.bMember])
        expect(people.filter((row: { key: string }) => row.key === fx.users.bMember)).toMatchObject([{ total: theirs.rows[0].n }])
        const others = people.filter((row: { key: string }) => row.key !== fx.users.bMember)
        expect(seen(JSON.stringify(others))).toEqual(named([owner], ARMS.filter(arm => arm !== 'own' && arm !== 'decided')))
        expect(seen(JSON.stringify(await read('teams')))).toEqual(named([owner], ARMS))
      }
    })

    it('counts the live badge for the organization of the connection and delivers no other', async () => {
      const socket = connectClient(fx.origin, await fx.freshSession('bMember'))
      sockets.push(socket)
      await once(socket, 'connect', 5000)
      const approvals = collect<{ count: number; unreadCount: number; reason: string }>(socket, 'approval:counts-updated')
      const todos = collect<{ count: number; reason: string }>(socket, 'todo:counts-updated')
      // The reader holds a seat on this one, so its reminder is told to them by the organization that sent it.
      expect((await fx.call('aAdmin', 'POST', `/api/approvals/${idOf('a', 'seat')}/remind`, { body: {} })).status).toBe(200)
      expect((await fx.call('bMember', 'POST', `/api/approvals/${idOf('b', 'copy')}/mark-read`, { body: {} })).status).toBe(200)
      await until(() => approvals.length > 0 && todos.length > 0)
      await settle()
      // The seat and the role: a pushed number leaves out what waits for a permission.
      expect(approvals).toMatchObject([{ count: 2, unreadCount: 2, reason: 'mark-read' }])
      expect(todos).toMatchObject([{ count: 2, reason: 'mark-read' }])
      await fx.db.query('DELETE FROM approval_reads WHERE user_id = $1', [fx.users.bMember])
    })

    const card = (id: string): string => createHmac('sha256', SECRET).update(id).digest('hex').slice(0, 32)
    /** [what, how it is asked for one instance, how an unknown one is refused] */
    const SINGLE: ReadonlyArray<readonly [string, (id: string) => Promise<Reply>, readonly [number, string]]> = [
      ['the detail', id => fx.call('bMember', 'GET', `/api/approvals/${id}`), NOT_FOUND],
      ['the history', id => fx.call('bMember', 'GET', `/api/approvals/${id}/history`), NOT_FOUND],
      ['the comments', id => fx.call('bMember', 'GET', `/api/approvals/${id}/comments`), NOT_FOUND],
      ['the people to mention', id => fx.call('bMember', 'GET', `/api/approvals/${id}/comments/mention-candidates?q=s2a`), NOT_FOUND],
      ['the metrics', metricsOf, NOT_FOUND],
      ['the attachment list', attachmentsOf, [422, 'CROSS_ORG_REFERENCE']],
      ['an attachment', id => fx.call('bMember', 'GET', `/api/approval/attachments/${attachmentOf(id)}/download`), [404, 'not_found']],
      ['the card', id => fx.call('bMember', 'GET', `/api/approval-card-deliveries/${deliveryOf(id)}?t=${card(deliveryOf(id))}`),
        [404, 'APPROVAL_CARD_DELIVERY_NOT_FOUND']],
      ['marking as read', markRead, NOT_FOUND],
    ]
    const answer = ({ status, text }: Reply, id: string): readonly [number, string] => [status, text.replaceAll(id, '<id>')]

    it.each(SINGLE)('%s of a foreign instance answers like an unknown id', async (_name, ask, refused) => {
      const refusal = await ask(UNKNOWN)
      expect(refusalOf(refusal)).toEqual(refused)
      const unknown = answer(refusal, UNKNOWN)
      for (const arm of READABLE_ARMS) {
        const own = await ask(idOf('b', arm))
        expect.soft(own.status, `${arm} ${own.text.slice(0, 200)}`).toBe(200)
        expect.soft(answer(own, idOf('b', arm)), arm).not.toEqual(unknown)
        for (const owner of ['a', 'none'] as const) {
          expect.soft(answer(await ask(idOf(owner, arm)), idOf(owner, arm)), `${owner} ${arm}`).toEqual(unknown)
        }
      }
      const { rows } = await fx.db.query('DELETE FROM approval_reads WHERE user_id = $1 RETURNING instance_id', [fx.users.bMember])
      expect(rows.map(row => row.instance_id).filter(id => !id.startsWith(`read-${suffix}-b-`))).toEqual([])
    })

    it('refuses an own instance the person has no part in as before', async () => {
      expect(refusalOf(await metricsOf(idOf('b', 'queue')))).toEqual([403, 'FORBIDDEN'])
      expect(refusalOf(await attachmentsOf(idOf('b', 'queue')))).toEqual([404, 'not_found'])
      expect(refusalOf(await upload(idOf('b', 'own')))).toEqual([403, 'forbidden'])
    })

    it('refuses an administrator the instances of another organization', async () => {
      // The flow context answers for the approval of a hand-over only (MO-H10). Each of these is one, so that what refuses a
      // foreign one is its organization.
      const handOvers = [fx.objects.a.ids.approval!, idOf('b', 'seat'), idOf('none', 'seat'), fx.objects.b.ids.approval!]
      const marked = (metadata: string) => fx.db.query(`UPDATE approval_instances SET metadata = ${metadata} WHERE id = ANY($1::text[])`, [handOvers])
      await marked(`COALESCE(metadata, '{}'::jsonb) || '{"stockPreparationFlowId":"read-org"}'::jsonb`)
      try {
        for (const [method, route] of [['GET', '/api/approvals/<id>'], ['GET', '/api/approvals/<id>/history'], ['POST', '/api/approvals/<id>/remind'],
          ['GET', '/api/multitable/stock-prep-flow-context/<id>']] as const) {
          const ask = (id: string) => fx.call('aAdmin', method, route.replace('<id>', id), method === 'POST' ? { body: {} } : {})
          expect.soft((await ask(fx.objects.a.ids.approval!)).status, `${method} ${route}`).toBe(200)
          const unknown = answer(await ask(UNKNOWN), UNKNOWN)
          for (const id of [idOf('b', 'seat'), idOf('none', 'seat'), fx.objects.b.ids.approval!]) {
            expect.soft(answer(await ask(id), id), `${method} ${route} ${id}`).toEqual(unknown)
          }
        }
      } finally {
        await marked(`metadata - 'stockPreparationFlowId'`)
      }
    })

    it('shows the batch of an own instance only', async () => {
      const { sheet, record } = fx.objects.b.ids
      const push = randomUUID()
      await fx.db.query(`INSERT INTO multitable_batch_pushes (id, sheet_id, actor_id, selection_hash, group_field_ids)
        VALUES ($1, $2, $3, 'selection', '[]')`, [push, sheet, fx.users.bMember])
      for (const [position, owner] of OWNERS.entries()) {
        await fx.db.query(`INSERT INTO multitable_batch_push_groups (id, push_id, position, group_values, records, instance_id)
          VALUES ($1, $2, $3, '[]', $4::jsonb, $5)`, [randomUUID(), push, position, JSON.stringify([{ id: record, version: 1 }]), idOf(owner, 'own')])
      }
      for (const route of ['/api/multitable/batch-push-context/<id>', `/api/multitable/view?sheetId=${sheet}&batchRows=<id>`]) {
        const ask = (id: string) => fx.call('bMember', 'GET', route.replace('<id>', id))
        const own = await ask(idOf('b', 'own'))
        expect.soft([own.status, own.text.includes(record!)], `${route} ${own.text.slice(0, 200)}`).toEqual([200, true])
        const unknown = answer(await ask(UNKNOWN), UNKNOWN)
        for (const owner of ['a', 'none'] as const) {
          expect.soft(answer(await ask(idOf(owner, 'own')), idOf(owner, 'own')), `${route} ${owner}`).toEqual(unknown)
        }
      }
      await fx.db.query('DELETE FROM multitable_batch_push_groups WHERE push_id = $1', [push])
      await fx.db.query('DELETE FROM multitable_batch_pushes WHERE id = $1', [push])
    })

    it('tells a former handler the new version of an own instance only', async () => {
      for (const owner of ['a', 'b'] as const) {
        const id = fx.objects[owner].ids.approval!
        const { rows } = await fx.db.query(`INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, to_version)
          VALUES ($1, 'handle', $2, 'pending', 'pending', 0) RETURNING id`, [id, fx.users.bMember])
        const conflict = async () => (await fx.call('bMember', 'POST', `/api/approvals/${id}/actions`, { body: { action: 'handle', expectedVersion: 99 } })).code
          === 'APPROVAL_VERSION_CONFLICT'
        expect.soft([await conflict(), await compatible(conflict)], owner).toEqual([owner === 'b', true])
        await fx.db.query('DELETE FROM approval_records WHERE id = $1', [rows[0].id])
      }
    })

    it('opens the decision form in the own organization only', async () => {
      const id = fx.objects.b.ids.approval!
      const form = (actor: ActorKey, instance: string) => fx.call(actor, 'GET', `/api/approvals/${instance}/inbox-decision`)
      expect((await form('bAdmin', id)).status).toBe(200)
      expect(answer(await form('aAdmin', id), id)).toEqual(answer(await form('aAdmin', UNKNOWN), UNKNOWN))
    })

    it('writes no comment on a foreign instance', async () => {
      const commentOf = (owner: Owner) => `comment-${idOf(owner, 'own')}`
      for (const owner of OWNERS) {
        await fx.db.query(`INSERT INTO approval_comments (id, instance_id, author_id, body) VALUES ($1, $2, $3, 'text')`,
          [commentOf(owner), idOf(owner, 'own'), fx.users.bMember])
      }
      const writes = [['POST', ''], ['PATCH', '/<comment>'], ['DELETE', '/<comment>']] as const
      for (const [method, route] of writes) {
        const write = (id: string, comment: string) => fx.call('bMember', method,
          `/api/approvals/${id}/comments${route.replace('<comment>', comment)}`, method === 'DELETE' ? {} : { body: { body: 'other' } })
        for (const owner of ['a', 'none'] as const) {
          const id = idOf(owner, 'own')
          expect.soft(answer(await write(id, commentOf(owner)), id), `${method} ${owner}`)
            .toEqual(answer(await write(UNKNOWN, commentOf(owner)), UNKNOWN))
        }
        expect.soft((await write(idOf('b', 'own'), commentOf('b'))).status, method).toBe(method === 'POST' ? 201 : 200)
      }
      const { rows } = await fx.db.query(
        `DELETE FROM approval_comments WHERE author_id = $1 RETURNING instance_id, body, deleted_at IS NULL AS live`, [fx.users.bMember])
      expect(rows.filter(row => !row.instance_id.includes('-b-')).map(row => [row.instance_id, row.body, row.live]).sort())
        .toEqual([[idOf('a', 'own'), 'text', true], [idOf('none', 'own'), 'text', true]])
    })

    it('reads the document of a cancellation in the organization of its request', async () => {
      const read = async (owner: Owner, orgId: string) => {
        const id = randomUUID()
        await fx.db.query(
          `INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type, status, approval_instance_id, approval_workflow_key)
           VALUES ($1, $2, $3, CURRENT_DATE, 'leave', 'approved', $4, 'approval-read-org')`,
          [id, orgId, fx.users.bMember, idOf(owner, 'own')])
        const ask = () => fx.call('bMember', 'GET', `/api/attendance/requests/${id}/cancel-round?orgId=${orgId}`)
        const status = [(await ask()).status, (await compatible(ask)).status]
        await fx.db.query('DELETE FROM attendance_requests WHERE id = $1', [id])
        return status
      }
      expect(await read('b', fx.orgs.b)).toEqual([200, 200])
      expect(await read('a', fx.orgs.b)).toEqual([404, 200])
      expect(await read('none', fx.orgs.b)).toEqual([404, 200])
    })

    it('shows an attendance request to the same people with the attendance switch off and on', async () => {
      const arms = ARMS.filter(arm => arm !== 'external')
      const ids = (['a', 'b'] as const).flatMap(owner => arms.map(arm => [owner, idOf(owner, arm), randomUUID()] as const))
      for (const [owner, id, request] of ids) {
        await fx.db.query(`UPDATE approval_instances SET workflow_key = 'attendance.request', business_key = $2 WHERE id = $1`,
          [id, `attendance-request:${request}`])
        await fx.db.query(
          `INSERT INTO attendance_requests (id, org_id, user_id, work_date, request_type, status, approval_instance_id, approval_workflow_key)
           SELECT $1, $2, i.requester_snapshot->>'id', CURRENT_DATE, 'leave', i.status, i.id, i.workflow_key FROM approval_instances i WHERE i.id = $3`,
          [request, fx.orgs[owner], id])
      }
      try {
        for (const enforced of ['false', 'true']) {
          vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', enforced)
          for (const [name, route, member, administrator] of LISTS) {
            for (const [actor, owner, shown] of [['bMember', 'b', member], ['bAdmin', 'b', administrator], ['aAdmin', 'a', administrator]] as const) {
              expect.soft(seen((await get(actor, route)).text), `${name} for ${actor}, switch ${enforced}`)
                .toEqual(named([owner], shown))
            }
          }
          for (const [name, ask] of SINGLE) {
            for (const arm of READABLE_ARMS) {
              const status = [(await ask(idOf('b', arm))).status, (await ask(idOf('a', arm))).status]
              expect.soft(status, `${name} of ${arm}, switch ${enforced}`).toEqual([200, (await ask(UNKNOWN)).status])
            }
          }
          await fx.db.query('DELETE FROM approval_reads WHERE user_id = $1', [fx.users.bMember])
          expect.soft((await get('bMember', '/api/approvals/pending-count?sourceSystem=all')).data.count, `switch ${enforced}`).toBe(3)
          expect.soft((await get('bMember', '/api/approvals/cc-unread-count?sourceSystem=all')).data.count, `switch ${enforced}`).toBe(2)
          const inbox = (await get('bMember', `/api/attendance/approval-inbox?tab=pending&orgId=${fx.orgs.b}`)).data.data
          expect.soft(ids.filter(([, , request]) => inbox.items.some((item: { id: string }) => item.id === request)).map(([, id]) => id).sort(),
            `switch ${enforced}`).toEqual((['queue', 'role', 'seat'] as const).map(arm => idOf('b', arm)))
        }
      } finally {
        vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
        await fx.db.query('DELETE FROM approval_reads WHERE user_id = $1', [fx.users.bMember])
        await fx.db.query('DELETE FROM attendance_requests WHERE id = ANY($1::uuid[])', [ids.map(([, , request]) => request)])
        await fx.db.query(`UPDATE approval_instances SET workflow_key = 'approval-read-org', business_key = NULL WHERE id = ANY($1)`, [ids.map(([, id]) => id)])
      }
    })

    it.each(SINGLE)('%s gives the same answer to the letter for one id before and after the other organization has it', async (_name, ask, refused) => {
      const id = `read-once-${randomUUID()}`
      const say = async () => { const { status, text } = await ask(id); return { status, text } }
      const nobodys = await say()
      expect(nobodys.status).toBe(refused[0])
      try {
        // The reader has a seat on it, which would do in the own organization.
        await seed('a', 'seat', id)
        expect(await say()).toEqual(nobodys)
        await fx.db.query('DELETE FROM approval_instances WHERE id = $1', [id])
        rmSync(path.join(files, attachmentOf(id)))
        await seed('b', 'seat', id)
        expect((await say()).status).toBe(200)
      } finally {
        await fx.db.query('DELETE FROM approval_instances WHERE id = $1', [id])
      }
    })

    it('uploads nothing to a foreign instance', async () => {
      const stored = () => readdirSync(files, { recursive: true }).length
      const before = stored()
      for (const id of [UNKNOWN, idOf('a', 'seat'), idOf('none', 'seat')]) {
        const reply = await upload(id)
        expect.soft([reply.status, reply.text], id).toEqual([422, '{"error":"CROSS_ORG_REFERENCE"}'])
      }
      expect(stored()).toBe(before)
      expect((await fx.db.query('SELECT id FROM approval_attachments WHERE staged_instance_id IS NOT NULL')).rows).toEqual([])
      const own = await upload(idOf('b', 'seat'))
      expect(own.status).toBe(201)
      const { rows } = await fx.db.query('SELECT org_id FROM approval_attachments WHERE id = $1', [own.data.id])
      expect(rows).toEqual([{ org_id: fx.orgs.b }])
    })

    it('uploads nothing for a template of another organization', async () => {
      const stored = () => readdirSync(files, { recursive: true }).length
      const before = stored()
      for (const templateId of [randomUUID(), fx.objects.a.ids.approvalTemplate!]) {
        const body = new FormData()
        body.set('templateId', templateId)
        body.set('fieldId', 'file')
        body.set('file', new Blob(['text'], { type: 'text/plain' }), 'note.txt')
        const reply = await fx.call('bMember', 'POST', '/api/approval/attachments', { body })
        expect.soft([reply.status, reply.text], templateId).toEqual([422, '{"error":"CROSS_ORG_REFERENCE"}'])
      }
      expect(stored()).toBe(before)
    })

    /** A published template with a field for a file. */
    async function fileTemplate(actor: ActorKey, approver: string): Promise<string> {
      const template = await fx.call(actor, 'POST', '/api/approval-templates', { body: {
        key: `read-${randomUUID()}`, name: `read-${suffix}`,
        formSchema: { fields: [{ id: 'file', type: 'attachment', label: 'File', required: false }] },
        approvalGraph: {
          nodes: [{ key: 'start', type: 'start', config: {} },
            { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [approver] } },
            { key: 'end', type: 'end', config: {} }],
          edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
        },
      } })
      expect(template.status, template.text).toBe(201)
      expect((await fx.call(actor, 'POST', `/api/approval-templates/${template.data.id}/publish`, { body: { policy: { allowRevoke: true } } })).status).toBe(200)
      return template.data.id
    }
    const uploadDraft = (templateId: string) => {
      const body = new FormData()
      body.set('templateId', templateId)
      body.set('fieldId', 'file')
      body.set('file', new Blob(['text'], { type: 'text/plain' }), 'note.txt')
      return fx.call('bMember', 'POST', '/api/approval/attachments', { body, headers: { 'x-tenant-id': fx.orgs.a } })
    }

    it('reads and keeps files for the organization the session names, not for the tenant written on the user', async () => {
      const [ofA, ofB] = [await fileTemplate('aMember', fx.users.aAdmin), await fileTemplate('bMember', fx.users.bAdmin)]
      const before = await uploadDraft(ofB)
      expect(before.status, before.text).toBe(201)
      const draft = async (id: string) => (await fx.call('bMember', 'POST', '/api/approval/attachments/refs', { body: { ids: [id] } })).data.attachments
      const download = (id: string) => fx.call('bMember', 'GET', `/api/approval/attachments/${id}/download`)
      expect(await draft(before.data.id)).toMatchObject([{ id: before.data.id, stale: false }])
      // The user still carries `b` as the tenant. Who asks has to be a member of the organization the session names.
      await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [fx.users.bMember, fx.orgs.a])
      session.org = fx.orgs.a
      try {
        expect.soft(await draft(before.data.id)).toEqual([{ id: before.data.id, stale: true }])
        expect.soft(answer(await download(before.data.id), before.data.id)).toEqual(answer(await download(UNKNOWN), UNKNOWN))
        const made = await uploadDraft(ofA)
        expect(made.status, made.text).toBe(201)
        expect.soft((await fx.db.query('SELECT org_id FROM approval_attachments WHERE id = $1', [made.data.id])).rows).toEqual([{ org_id: fx.orgs.a }])
      } finally {
        session.org = undefined
        await fx.db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [fx.users.bMember, fx.orgs.a])
      }
    })

    it('keeps an uploaded file in the organization of the session until it is sent', async () => {
      const sent = await uploadDraft(await fileTemplate('bMember', fx.users.bAdmin))
      expect(sent.status, sent.text).toBe(201)
      const { id } = sent.data
      const move = (from: string, to: string) => fx.db.query('UPDATE approval_attachments SET org_id = $3 WHERE id = $1 AND org_id = $2 RETURNING id', [id, from, to])
      const draft = async (file: string) => (await fx.call('bMember', 'POST', '/api/approval/attachments/refs', { body: { ids: [file] } })).data.attachments[0]
      const remove = (file: string) => fx.call('bMember', 'DELETE', `/api/approval/attachments/${file}`)
      expect(await draft(id)).toMatchObject({ id, stale: false })
      expect((await move(fx.orgs.b, fx.orgs.a)).rows).toHaveLength(1)
      expect(await draft(id)).toEqual({ id, stale: true })
      expect(answer(await remove(id), id)).toEqual(answer(await remove(UNKNOWN), UNKNOWN))
      expect((await move(fx.orgs.a, fx.orgs.b)).rows).toHaveLength(1)
      expect((await remove(id)).status).toBe(204)
    })

    it('marks everything as read in the own organization only', async () => {
      expect((await fx.call('bMember', 'POST', '/api/approvals/mark-all-read', { body: { sourceSystem: 'all' } })).data).toEqual({ markedCount: 3 })
      const { rows } = await fx.db.query('DELETE FROM approval_reads WHERE user_id = $1 RETURNING instance_id', [fx.users.bMember])
      expect(seen(JSON.stringify(rows))).toEqual(named(['b'], ['queue', 'role', 'seat']))
    })

    it('shows a person with an access preset no record of another system from elsewhere', async () => {
      const person = fx.users.delegate
      const preset = getAccessPreset('plm-collaborator')!
      expect(preset.permissions).toContain('approvals:read')
      await fx.db.query('DELETE FROM user_roles WHERE user_id = $1', [person])
      for (const code of preset.permissions) {
        await fx.db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
        await fx.db.query('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [person, code])
      }
      expect(seen((await get('delegate', `/api/approvals?${all}&status=pending`)).text)).toEqual(['a-external'])
    })

    it('closes the adapter of the external system and shows none of its records', async () => {
      const id = `plm:read-${suffix}-none-own`
      await fx.db.query(`INSERT INTO approval_instances (id, status, source_system, external_approval_id, title, requester_snapshot)
        VALUES ($1, 'pending', 'plm', $1, $1, $2::jsonb)`, [id, JSON.stringify({ id: fx.users.bMember })])
      adapter.calls.length = 0
      for (const [route, body] of [['/api/approvals/sync/plm', {}], [`/api/approvals/${id}/actions`, { action: 'approve' }]] as const) {
        const reply = await fx.call('bAdmin', 'POST', route, { body })
        expect.soft([reply.status, reply.code], route).toEqual([404, 'SURFACE_DISABLED_IN_MULTI_ORG'])
      }
      expect.soft((await get('bMember', '/api/approvals?sourceSystem=plm')).data).toMatchObject({ data: [], total: 0 })
      for (const [method, route] of [['GET', ''], ['GET', '/history'], ['POST', '/remind'], ['POST', '/mark-read']] as const) {
        const ask = (instance: string) => fx.call('bMember', method, `/api/approvals/${instance}${route}`, method === 'POST' ? { body: {} } : {})
        expect.soft(answer(await ask(id), id), `${method} ${route}`).toEqual(answer(await ask(UNKNOWN), UNKNOWN))
      }
      expect(adapter.calls).toEqual([])
    })
  })

  describe('instances without an organization', () => {
    const route = '/api/admin/approvals/unattributed'

    it('are listed for a platform administrator only, with four fields', async () => {
      for (const actor of ['bMember', 'delegate'] as const) expect((await fx.call(actor, 'GET', route)).status).toBe(403)
      const { data } = (await get('bAdmin', `${route}?pageSize=200`)).data
      expect(data).toMatchObject({ total: ARMS.length, page: 1, pageSize: 200 })
      expect(data.items.map((item: { id: string }) => item.id).sort()).toEqual(ARMS.map(arm => idOf('none', arm)).sort())
      for (const item of data.items) expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'sourceSystem', 'status'])
      const pages = await Promise.all([1, 2].map(async page => (await get('aAdmin', `${route}?page=${page}&pageSize=5`)).data.data.items))
      expect(pages.map(items => items.length)).toEqual([5, ARMS.length - 5])
      expect(new Set(pages.flat().map((item: { id: string }) => item.id)).size).toBe(ARMS.length)
      expect((await fx.call('bAdmin', 'POST', route, { body: {} })).status).toBe(404)
    })

    it('are counted in the readiness report', async () => {
      const report = (await get('aAdmin', '/api/admin/directory/sources/readiness')).data.data
      expect(report.approvalsWithoutOrganization).toBe(ARMS.length)
    })
  })

  describe('compatibility mode', () => {
    /** With the pin: records of other systems are exempt, the export asks again for its rows, the todo list has no pin. */
    const pinned = (route: string, owner: Owner, arms: readonly Arm[]): string[] => {
      if (route.startsWith('/api/todo')) return named(OWNERS, arms)
      const exempt = route.includes('format=csv') ? [] : arms.filter(arm => arm === 'external')
      return [...named([owner], arms.filter(arm => !exempt.includes(arm))), ...named(OWNERS, exempt)].sort()
    }

    it.each(LISTS)('%s is what it was, with the pin off and on', async (_name, route, member, administrator) => {
      for (const [actor, owner, arms] of [['bMember', 'b', member], ['aAdmin', 'a', administrator]] as const) {
        const shown = async (pin: string) => seen((await compatible(() => get(actor, route), pin)).text)
        expect.soft(await shown('false'), actor).toEqual(named(OWNERS, arms))
        expect.soft(await shown('true'), `${actor}, pin`).toEqual(pinned(route, owner, arms))
      }
    })

    it('has no condition of strict mode in its statements, and strict mode none of the pin', async () => {
      const condition = / AND (?:i|approval_instances)\.org_id = \$/g
      const statements = async (route: string): Promise<string[]> => {
        const texts = await sent(() => get('bMember', route))
        return [...new Set(texts.filter(text => /\bapproval_(?:instances|assignments|records|reads)\b/.test(text)))]
      }
      const own = `/api/approvals/${idOf('b', 'own')}`
      try {
        for (const route of [...LISTS.map(([, list]) => list), '/api/approvals/pending-count', '/api/todo/count?sources=approval',
          '/api/approvals/cc-unread-count', '/api/approvals/mine-outcomes/unseen-count', own, `${own}/history`, `${own}/comments`]) {
          const compatibility = await compatible(() => statements(route))
          expect(compatibility.length, route).toBeGreaterThan(0)
          expect.soft(compatibility.filter(text => text.search(condition) >= 0 || text.includes('org_id = ANY(')), route).toEqual([])
          for (const pin of ['false', 'true']) {
            vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', pin)
            const strict = await statements(route)
            expect.soft(strict.map(text => text.replace(condition, '')), `${route}, pin ${pin}`).toEqual(compatibility)
            expect.soft(strict.some(text => text.search(condition) >= 0), `${route}, pin ${pin}`).toBe(true)
          }
        }
      } finally {
        vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
      }
    })

    it('answers a single read of any organization', async () => {
      for (const owner of OWNERS) {
        const id = idOf(owner, 'own')
        for (const read of ['', '/history', '/comments']) {
          expect((await compatible(() => fx.call('bMember', 'GET', `/api/approvals/${id}${read}`))).status, `${id}${read}`).toBe(200)
        }
        expect((await compatible(() => fx.call('bMember', 'GET', `/api/approvals/${id}`), 'true')).status).toBe(owner === 'b' ? 200 : 404)
      }
    })

    it('answers for an unknown instance as before', async () => {
      expect(refusalOf(await compatible(() => metricsOf(UNKNOWN)))).toEqual([403, 'FORBIDDEN'])
      const marked = await compatible(() => markRead(UNKNOWN))
      expect([marked.status, marked.data]).toEqual([200, { ok: true, skipped: true, reason: 'instance_not_materialized' }])
      expect(refusalOf(await compatible(() => attachmentsOf(UNKNOWN)))).toEqual([404, 'not_found'])
      expect(refusalOf(await compatible(() => upload(UNKNOWN)))).toEqual([403, 'forbidden'])
    })

    it('leaves the section out of the readiness report', async () => {
      const report = (await compatible(() => get('aAdmin', '/api/admin/directory/sources/readiness'))).data.data
      expect(report).not.toHaveProperty('approvalsWithoutOrganization')
    })
  })
})
