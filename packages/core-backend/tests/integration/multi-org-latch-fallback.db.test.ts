/**
 * MO-A2b fallback acceptance (ADR v5 B.1 "回退验收用例"; review round 6, code review item 3), on a real database and real
 * servers: organization B has business data, the multi-organization latch falls, the switch is off
 * (MULTI_ORG_ENABLED is not 'true'), and reads of B's data from a session of organization A — by id and by list — are
 * answered 503, not 200 or 404.
 * - two replicas: one already running when the latch falls — a process of its own (tests/integration/fixtures/
 *   multi-org-replica.ts) that fences within the poll interval, stops and exits 75 so its supervisor restarts it fenced,
 *   and never answers B's data again — and one started after the latch in this process, fenced from its first request;
 * - two identities: a platform administrator of A (who reads B's users and B's directory before the latch) and an
 *   ordinary member of A (who reads their own sessions before the latch); after it, both get 503 on every business path,
 *   before any authorization, while sign-in, health and the platform organization endpoints still answer.
 * It latches the database for good, so it runs in a scratch database of its own, migrated with the production
 * `db:migrate`; the servers are imported after DATABASE_URL points there.
 */
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('multi-org-latch-fallback.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_latch_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const ENV_KEYS = ['DATABASE_URL', 'JWT_SECRET', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'DISABLE_EVENT_BUS', 'MULTI_ORG_ENABLED'] as const

type ServerLike = { start(): Promise<void>; stop(reason?: string): Promise<void>; getAddress(): unknown }
type Reply = { status: number; body: string } | { refused: true }

async function canListen(): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(0, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

function call(target: ServerLike | number, method: string, route: string, token?: string, body?: unknown): Promise<Reply> {
  const addr = typeof target === 'number' ? { port: target } : target.getAddress() as { port: number } | null
  if (!addr) return Promise.resolve({ refused: true })
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port: addr.port, method, path: route, headers: {
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
    })
    req.on('error', () => resolve({ refused: true }))
    if (payload) req.write(payload)
    req.end()
  })
}

suite('MO-A2b fallback acceptance: latched, switch off, B\'s data from A\'s session is 503', () => {
  let admin: Pool
  let db: Pool
  let MetaSheetServer: new (options: Record<string, unknown>) => ServerLike
  const saved: Record<string, string | undefined> = {}
  const servers: ServerLike[] = []
  const children: ChildProcess[] = []
  const orgA = `fb-a-${uid()}`, orgB = `fb-b-${uid()}`
  const password = 'Fallback!2345'
  const people = { adminA: `fb_admin_${uid()}`, memberA: `fb_member_${uid()}`, userB: `fb_user_b_${uid()}` }
  let integrationB = ''

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const url = parsed.toString()
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    db = new Pool({ connectionString: url, max: 4 })

    for (const key of ENV_KEYS) saved[key] = process.env[key]
    process.env.DATABASE_URL = url
    process.env.JWT_SECRET = 'mo-a2b-fallback-acceptance-secret-0123456789'
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.DISABLE_EVENT_BUS = 'true'
    process.env.MULTI_ORG_ENABLED = 'false'
    vi.resetModules()
    MetaSheetServer = (await import('../../src/index')).MetaSheetServer as never

    const hash = await bcrypt.hash(password, 4)
    await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
    for (const [id, role, org] of [[people.adminA, 'admin', orgA], [people.memberA, 'user', orgA], [people.userB, 'user', orgB]] as const) {
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated')`, [id, `${id}@fallback.test`, hash, role, role === 'admin'])
      await db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, role])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, org])
    }
    integrationB = String((await db.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
      VALUES ($1, 'dingtalk', 'B-directory', $2, 'active', false, '{}'::jsonb) RETURNING id`, [orgB, `corp-b-${uid()}`])).rows[0].id)
    await db.query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, union_id, external_key, name, email, is_active, raw)
      SELECT id, 'dingtalk', corp_id, 'b-ext', 'b-union', 'b-ext', 'B-Secret-Person', 'b-secret@fallback.test', true, '{}'::jsonb
        FROM directory_integrations WHERE id = $1`, [integrationB])
  }, 300_000)

  afterAll(async () => {
    for (const server of servers.splice(0)) await server.stop().catch(() => undefined)
    for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL')
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await db?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('multi-org-latch-fallback', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  async function signIn(server: ServerLike | number, id: string): Promise<string> {
    const reply = await call(server, 'POST', '/api/auth/login', undefined, { email: `${id}@fallback.test`, password })
    expect('status' in reply && reply.status, JSON.stringify(reply)).toBe(200)
    return JSON.parse((reply as { body: string }).body).data.token as string
  }

  const reads = () => ({
    admin: [
      ['list', '/api/admin/users'],
      ['by id', `/api/admin/users/${people.userB}/access`],
      ['list', '/api/admin/directory/integrations'],
      ['by id', `/api/admin/directory/integrations/${integrationB}/accounts`],
      ['list', '/api/auth/users'],
    ],
    member: [
      ['list', '/api/auth/sessions'],
      ['by id', `/api/admin/users/${people.userB}/access`],
    ],
  })

  it('a replica running when the latch falls stops serving B\'s data and exits 75; one started after it is fenced, for both identities', async () => {
    if (!await canListen()) throw new Error('cannot listen on 127.0.0.1')
    let exitCode: number | null | undefined
    const child: ChildProcess = spawn(path.join(backendDir, 'node_modules/.bin/tsx'), [path.join(__dirname, 'fixtures/multi-org-replica.ts')], {
      cwd: backendDir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    child.on('exit', code => { exitCode = code })
    const running = await new Promise<number>((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => reject(new Error(`the replica did not start: ${out.slice(-2000)}`)), 120_000)
      child.stdout!.on('data', chunk => {
        out += chunk
        const match = /REPLICA_PORT (\d+)/.exec(out)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
      })
      child.stderr!.on('data', chunk => { out += chunk })
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`the replica exited with ${code}: ${out.slice(-2000)}`)) })
    })

    // Before the latch (control): the administrator of A reads B's users and B's directory; the member reads their sessions.
    const adminToken = await signIn(running, people.adminA)
    const memberToken = await signIn(running, people.memberA)
    for (const [kind, route] of reads().admin) {
      const reply = await call(running, 'GET', route, adminToken)
      expect({ kind, route, status: 'status' in reply ? reply.status : 'refused' }).toEqual({ kind, route, status: 200 })
    }
    expect((await call(running, 'GET', `/api/admin/users/${people.userB}/access`, adminToken) as { body: string }).body).toContain(people.userB)
    expect((await call(running, 'GET', `/api/admin/directory/integrations/${integrationB}/accounts`, adminToken) as { body: string }).body).toContain('B-Secret-Person')
    expect((await call(running, 'GET', '/api/auth/sessions', memberToken) as { status: number }).status).toBe(200)

    // The owner step that makes B live: isolation enforced over two organizations latches multi-organization data.
    await db.query(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`)
    await db.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule IN ('single_home', 'directory_sources')`)
    await db.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`)
    expect((await db.query(`SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'`)).rows[0].mode).toBe('latched')

    // The running replica: a read may still answer within the poll interval (the documented residual, ≤ pollMs); after
    // that never 200 — 503 while it drains, then it stops and exits 75, and nothing answers at all.
    const latchedAt = Date.now()
    const late200: string[] = []
    for (let i = 0; i < 200 && exitCode === undefined; i++) {
      for (const [, route] of reads().admin) {
        const sentAt = Date.now()
        const reply = await call(running, 'GET', route, adminToken)
        if ('status' in reply && reply.status === 200 && sentAt - latchedAt > 400) late200.push(`${route} at +${sentAt - latchedAt}ms`)
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(exitCode).toBe(75)
    expect(late200, 'reads answered 200 past the poll interval').toEqual([])
    for (const [, route] of reads().admin) expect(await call(running, 'GET', route, adminToken)).toEqual({ refused: true })

    // The replica started after the latch (what the supervisor restarts): fenced from its first request.
    const fenced = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false, multiOrg: { pollMs: 60_000, exitOnLatch: () => undefined } })
    servers.push(fenced)
    await fenced.start()
    const adminAfter = await signIn(fenced, people.adminA)
    const memberAfter = await signIn(fenced, people.memberA)
    for (const [who, token] of [['admin', adminAfter], ['member', memberAfter]] as const) {
      for (const [kind, route] of reads()[who]) {
        const reply = await call(fenced, 'GET', route, token)
        expect({ who, kind, route, status: 'status' in reply ? reply.status : 'refused' }).toEqual({ who, kind, route, status: 503 })
        expect((reply as { body: string }).body).toContain('MULTI_ORG_LATCHED')
        expect((reply as { body: string }).body).not.toContain('B-Secret-Person')
      }
    }
    // What a fenced replica still answers: health, who am I, and the platform organization endpoints.
    expect((await call(fenced, 'GET', '/health') as { status: number }).status).not.toBe(503)
    expect((await call(fenced, 'GET', '/api/auth/me', adminAfter) as { status: number }).status).toBe(200)
    expect((await call(fenced, 'GET', '/api/admin/orgs', adminAfter) as { status: number }).status).not.toBe(503)
  }, 180_000)
})
