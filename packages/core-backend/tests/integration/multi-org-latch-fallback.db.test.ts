/**
 * MO-A2b fallback acceptance (ADR v5 B.1 "回退验收用例"; review round 6, code review item 3), on a real database and real
 * servers: organization B has business data, the multi-organization latch falls, the switch is off
 * (MULTI_ORG_ENABLED is not 'true'), and reads of B's data from a session of organization A — by id and by list — are
 * answered 503, not 200 or 404.
 * - two replicas, both started before the latch, each a process of its own (tests/integration/fixtures/
 *   multi-org-replica.ts): each fences within the poll interval, stops and exits 75 so its supervisor restarts it, and
 *   never answers B's data again; the replica restarted after the latch (in this process) is fenced from its first
 *   request;
 * - two identities: a platform administrator of A (who reads B's users and B's directory before the latch) and an
 *   ordinary member of A (who reads B's approval template, visible to every reader today) — by list and by id; after the
 *   latch both get 503 on every business path, before any authorization, while sign-in, health and the platform
 *   organization endpoints still answer.
 * It latches the database for good, so it runs in a scratch database of its own, migrated with the production
 * `db:migrate`; the servers are imported after DATABASE_URL points there.
 *
 * Final review of 1d6223dd4 (item 2), two more cases with replicas in processes of their own:
 * - what a fenced replica does, recorded rather than listed: every statement it sends through the pg driver and every
 *   connection it opens, from its first line on (tests/integration/fixtures/statement-recorder.cjs), with the BPMN
 *   runtime and its timer poller on and every timer of a second or more run 60 times sooner. Only the latch read may
 *   appear. The control is the same replica, same recorder and settings, made strict: its recording shows the retry of
 *   webhook deliveries coming up again and again, and the other consumers. Strict mode keeps the BPMN engine closed.
 * - the production latch reader (no reader passed): a replica whose configured database cannot be reached starts fenced;
 *   one with no database configured at all does not.
 */
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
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
type Recorded = { pid: number; kind: 'sql'; text: string } | { pid: number; kind: 'connect'; host: string | null; port: number | string | null; path: string | null }

/** The latch read (src/org/multi-org-mode.ts readMultiOrgLatch), whitespace collapsed: the only statements a fenced replica may send. */
const LATCH_READ = [
  "SELECT to_regclass('public.orgs') IS NOT NULL AS registry, to_regclass('public.org_isolation_rules') IS NOT NULL AS rules",
  "SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'",
]

async function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

function readRecording(file: string): Recorded[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Recorded)
}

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
  let templateB = ''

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
    // B's business data an ordinary member of A can read today: an approval template visible to all (B published it).
    templateB = String((await db.query(`INSERT INTO approval_templates (key, name, status, visibility_scope, org_id, org_attribution)
      VALUES ($1, 'B-Secret-Template', 'published', '{"type": "all", "ids": []}'::jsonb, $2, 'org') RETURNING id`, [`b-secret-${uid()}`, orgB])).rows[0].id)
    const formSchema = { fields: [{ id: 'amount', type: 'number', label: 'Amount', required: true, props: { min: 0 } }] }
    const approvalGraph = {
      nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, { key: 'end', type: 'end', name: 'End', config: {} }],
      edges: [{ key: 'edge-start-end', source: 'start', target: 'end' }],
    }
    const versionB = String((await db.query(`INSERT INTO approval_template_versions (template_id, version, status, form_schema, approval_graph)
      VALUES ($1, 1, 'draft', $2, $3) RETURNING id`, [templateB, JSON.stringify(formSchema), JSON.stringify(approvalGraph)])).rows[0].id)
    await db.query('UPDATE approval_templates SET latest_version_id = $2 WHERE id = $1', [templateB, versionB])
    // It is B's: filed in organization B's template group, which B's user created and linked it into.
    await db.query(`INSERT INTO approval_template_groups (id, org_id, name, sort_order, created_by) VALUES ('fb-group-b', $1, 'B templates', 1, $2)`, [orgB, people.userB])
    await db.query(`INSERT INTO approval_template_group_links (org_id, template_id, group_id, linked_by, linked_at) VALUES ($1, $2, 'fb-group-b', $3, now())`,
      [orgB, templateB, people.userB])
    await db.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:read')`, [people.memberA])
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
    // B's approval template (filed in organization B's template group by B's user) is visible to every reader of
    // approvals today: no organization predicate before MO-S3.
    member: [
      ['list', '/api/approval-templates'],
      ['by id', `/api/approval-templates/${templateB}`],
    ],
  })
  /** The B data each read returns before the latch (the directory list is `default`'s in compatibility mode: no B row). */
  const leaks: Record<'admin' | 'member', Array<string | null>> = {
    admin: [people.userB, people.userB, null, 'B-Secret-Person', people.userB],
    member: ['B-Secret-Template', 'B-Secret-Template'],
  }

  function startReplica(label: string, overrides: Record<string, string | undefined> = {}): { child: ChildProcess; port: Promise<number>; exit: () => number | null | undefined } {
    let exitCode: number | null | undefined
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [key, value] of Object.entries(overrides)) { if (value === undefined) delete env[key]; else env[key] = value }
    // Node itself with the tsx loader (not the tsx command, which runs the server in a grandchild a kill does not reach).
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, 'fixtures/multi-org-replica.ts')], {
      cwd: backendDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    child.on('exit', code => { exitCode = code })
    const port = new Promise<number>((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => reject(new Error(`replica ${label} did not start: ${out.slice(-2000)}`)), 150_000)
      child.stdout!.on('data', chunk => {
        out += chunk
        const match = /REPLICA_PORT (\d+)/.exec(out)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
      })
      child.stderr!.on('data', chunk => { out += chunk })
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`replica ${label} exited with ${code}: ${out.slice(-2000)}`)) })
    })
    return { child, port, exit: () => exitCode }
  }

  /** The owner step that makes B live (idempotent): isolation enforced over two organizations latches the database. */
  async function latch(): Promise<void> {
    if ((await db.query(`SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'`)).rows[0].mode !== 'latched') {
      await db.query(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`)
      await db.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule IN ('single_home', 'directory_sources')`)
      await db.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`)
    }
    expect((await db.query(`SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'`)).rows[0].mode).toBe('latched')
  }

  it('two replicas running when the latch falls stop serving B\'s data and exit 75; the restarted replica is fenced, for both identities', async () => {
    if (!await canListen()) throw new Error('cannot listen on 127.0.0.1')
    // What the member is about to read is organization B's, and the member is not a member of B.
    expect((await db.query(`SELECT l.org_id, l.linked_by, g.created_by FROM approval_template_group_links l
      JOIN approval_template_groups g ON g.org_id = l.org_id AND g.id = l.group_id WHERE l.template_id = $1`, [templateB])).rows)
      .toEqual([{ org_id: orgB, linked_by: people.userB, created_by: people.userB }])
    expect((await db.query('SELECT org_id FROM user_orgs WHERE user_id = $1', [people.memberA])).rows).toEqual([{ org_id: orgA }])

    // Both replicas start before the latch, each in a process of its own.
    const replicas = [startReplica('one'), startReplica('two')]
    const ports = await Promise.all(replicas.map(replica => replica.port))

    // Before the latch (control), on each replica: the administrator of A reads B's users and B's directory, and the
    // member of A reads B's approval template — by list and by id.
    const tokens = await Promise.all(ports.map(async port => ({ admin: await signIn(port, people.adminA), member: await signIn(port, people.memberA) })))
    for (const [n, port] of ports.entries()) {
      for (const who of ['admin', 'member'] as const) {
        for (const [i, [kind, route]] of reads()[who].entries()) {
          const reply = await call(port, 'GET', route, tokens[n][who])
          expect({ replica: n, who, kind, route, status: 'status' in reply ? reply.status : 'refused' }).toEqual({ replica: n, who, kind, route, status: 200 })
          if (leaks[who][i]) expect((reply as { body: string }).body, `${who} ${route}`).toContain(leaks[who][i])
        }
      }
    }

    // The owner step that makes B live: isolation enforced over two organizations latches multi-organization data.
    await latch()

    // Both running replicas: a read may still answer within the poll interval (the documented residual, ≤ pollMs);
    // after that never 200 — 503 while they drain, then each stops and exits 75, and nothing answers at all.
    const latchedAt = Date.now()
    const late200: string[] = []
    for (let i = 0; i < 300 && replicas.some(replica => replica.exit() === undefined); i++) {
      for (const [n, port] of ports.entries()) {
        for (const who of ['admin', 'member'] as const) {
          for (const [, route] of reads()[who]) {
            const sentAt = Date.now()
            const reply = await call(port, 'GET', route, tokens[n][who])
            if ('status' in reply && reply.status === 200 && sentAt - latchedAt > 400) late200.push(`replica ${n} ${who} ${route} at +${sentAt - latchedAt}ms`)
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(replicas.map(replica => replica.exit())).toEqual([75, 75])
    expect(late200, 'reads answered 200 past the poll interval').toEqual([])
    for (const port of ports) for (const [, route] of reads().admin) expect(await call(port, 'GET', route, tokens[0].admin)).toEqual({ refused: true })

    // The replica the supervisor restarts after the latch: fenced from its first request.
    const fenced = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false, multiOrg: { pollMs: 60_000, exitOnLatch: () => undefined } })
    servers.push(fenced)
    await fenced.start()
    const adminAfter = await signIn(fenced, people.adminA)
    const memberAfter = await signIn(fenced, people.memberA)
    for (const [who, token] of [['admin', adminAfter], ['member', memberAfter]] as const) {
      for (const [i, [kind, route]] of reads()[who].entries()) {
        const reply = await call(fenced, 'GET', route, token)
        expect({ who, kind, route, status: 'status' in reply ? reply.status : 'refused' }).toEqual({ who, kind, route, status: 503 })
        expect((reply as { body: string }).body).toContain('MULTI_ORG_LATCHED')
        if (leaks[who][i]) expect((reply as { body: string }).body).not.toContain(leaks[who][i])
      }
    }
    // What a fenced replica still answers: health, who am I, and the platform organization endpoints.
    expect((await call(fenced, 'GET', '/health') as { status: number }).status).not.toBe(503)
    expect((await call(fenced, 'GET', '/api/auth/me', adminAfter) as { status: number }).status).toBe(200)
    expect((await call(fenced, 'GET', '/api/admin/orgs', adminAfter) as { status: number }).status).not.toBe(503)
  }, 300_000)

  it('a fenced replica sends no statement but the latch read and opens no connection but the database\'s, with the BPMN runtime on and timers 60x sooner; the strict control shows its consumers', async () => {
    if (!await canListen()) throw new Error('cannot listen on 127.0.0.1')
    await latch()
    const dir = os.tmpdir()
    const files = { fenced: path.join(dir, `${scratchName}-fenced.jsonl`), control: path.join(dir, `${scratchName}-control.jsonl`) }
    for (const file of Object.values(files)) rmSync(file, { force: true })
    const recorder = (file: string) => ({
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${path.join(__dirname, 'fixtures/statement-recorder.cjs')}`.trim(),
      STATEMENT_RECORDER_OUT: file,
      STATEMENT_RECORDER_BACKEND: backendDir,
      STATEMENT_RECORDER_TIME_FACTOR: '60',
      // The database driver keeps its limits for connecting (10 s) and for a query (30 s) with such timers: set 60 times longer.
      DB_CONNECT_TIMEOUT: '600000',
      DB_QUERY_TIMEOUT: '1800000',
      ENABLE_BPMN_RUNTIME: 'true',
      ENABLE_BPMN_TIMER_POLLER: 'true',
    })
    const fenced = startReplica('fenced-recorded', { ...recorder(files.fenced), MULTI_ORG_ENABLED: 'false' })
    const control = startReplica('strict-control', {
      ...recorder(files.control), MULTI_ORG_ENABLED: 'true', MULTI_ORG_REPLICA_STRICT: 'true',
      EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
      DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'true',
    })
    const [fencedPort, controlPort] = await Promise.all([fenced.port, control.port])
    // A business request on the fenced replica is answered by the fence alone; then both run for 4 s (4 min of timers).
    const business = await call(fencedPort, 'GET', '/api/approval-templates')
    expect('status' in business && business.status).toBe(503)
    expect((business as { body: string }).body).toContain('MULTI_ORG_LATCHED')
    await new Promise(resolve => setTimeout(resolve, 4000))
    expect([fenced.exit(), control.exit()]).toEqual([undefined, undefined])
    fenced.child.kill('SIGKILL')
    control.child.kill('SIGKILL')

    const dbPort = Number(new URL(process.env.DATABASE_URL!).port || 5432)
    const fencedRecording = readRecording(files.fenced)
    const controlRecording = readRecording(files.control)
    const statements = (recording: Recorded[]) => recording.filter((r): r is Extract<Recorded, { kind: 'sql' }> => r.kind === 'sql').map(r => r.text)
    // The database's port (or socket) is the only destination; the tsx loader's own pipe to its parent process
    // (tsx-<uid>/<pid>.pipe, how tsx reports loaded files) belongs to the test runner, not to the server.
    const foreignConnects = (recording: Recorded[]) => recording.filter(r => r.kind === 'connect'
      && !(Number(r.port) === dbPort || (r.path ?? '').includes('.s.PGSQL') || /\/tsx-\d+\/\d+\.pipe$/.test(r.path ?? '')))

    // The fenced replica: the latch read, once, and nothing else; no connection but the database's.
    expect(statements(fencedRecording)).toEqual(LATCH_READ)
    expect(foreignConnects(fencedRecording)).toEqual([])
    // The control (strict, same recorder and settings): a consumer that wakes every minute came up more than once within
    // the run, and other consumers sent their own statements. The BPMN engine is closed in strict mode (MO-H13).
    const seen = statements(controlRecording)
    expect(seen.slice(0, 2)).toEqual(LATCH_READ)
    expect(seen.filter(text => text.startsWith('select * from "multitable_webhook_deliveries"')).length, 'control: webhook retries').toBeGreaterThan(1)
    expect(new Set(seen.filter(text => !LATCH_READ.includes(text))).size, 'control: distinct statements of its consumers').toBeGreaterThan(20)
    for (const file of Object.values(files)) rmSync(file, { force: true })
  }, 300_000)

  it('the production latch reader: a replica whose configured database cannot be reached starts fenced; one with no database configured does not', async () => {
    if (!await canListen()) throw new Error('cannot listen on 127.0.0.1')
    const port = await closedPort()
    const unreachable = startReplica('unreachable-database', { DATABASE_URL: `postgres://nobody:nothing@127.0.0.1:${port}/nowhere` })
    const none = startReplica('no-database', { DATABASE_URL: undefined, PGHOST: '127.0.0.1', PGPORT: String(port) })
    const [unreachablePort, nonePort] = await Promise.all([unreachable.port, none.port])
    const fencedReply = await call(unreachablePort, 'GET', '/api/approval-templates')
    expect({ status: 'status' in fencedReply ? fencedReply.status : 'refused', latched: 'body' in fencedReply && fencedReply.body.includes('MULTI_ORG_LATCHED') })
      .toEqual({ status: 503, latched: true })
    const openReply = await call(nonePort, 'GET', '/api/approval-templates')
    expect('status' in openReply, JSON.stringify(openReply)).toBe(true)
    expect((openReply as { body: string }).body).not.toContain('MULTI_ORG_LATCHED')
    // Still fenced a moment later (the provisional fence keeps reading and keeps failing); neither exits.
    await new Promise(resolve => setTimeout(resolve, 500))
    const again = await call(unreachablePort, 'GET', '/api/approval-templates')
    expect('status' in again && again.status).toBe(503)
    expect([unreachable.exit(), none.exit()]).toEqual([undefined, undefined])
    unreachable.child.kill('SIGKILL')
    none.child.kill('SIGKILL')
  }, 300_000)
})
