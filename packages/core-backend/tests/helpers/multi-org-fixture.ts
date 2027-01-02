/**
 * MO-S2a: two organizations on a scratch database, behind a server in strict multi-organization mode.
 *
 * - `a` is `default`; `b` is a second organization; `c` is suspended. `b` is registered the way a backfill registers it:
 *   the interface cannot create a second organization before isolation is enforced (MO-S3), and enforcing it here would
 *   refuse the organization-less inserts that the open rows exist to show.
 * - People: an ordinary member of each, a platform administrator homed in each, a member of `a` who will be moved to
 *   `b`, a member of `a` who is a delegated (not platform) administrator, a member of the suspended organization, and an
 *   account with no membership. Every ordinary account holds the same broad permission codes, the ones over roles and
 *   permissions included, short of platform administration: a refusal can only come from the organization or from being
 *   no platform administrator.
 * - Targets: members of `b` that nothing else uses, for the writes that change another organization's people.
 * - Objects: each organization gets its own set, created through the server's own endpoints by its own member, and the
 *   person to be moved makes a set of their own while still in `a`. Every set carries a marker string that no other
 *   object has, so a probe that reads another set's marker has read it.
 *
 * Strict mode: the switch plus the server factory's build override. The directory administration routers take no part in
 * that override, so the matrix also opens the seal in the mode module for its own file (see the matrix test).
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { Pool } from 'pg'
import { vi } from 'vitest'
import type { PluginContext } from '../../src/types/plugin'
import type { MetaSheetServerOptions } from '../../src/index'
import {
  assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome, scratchDatabaseProfile, type ScratchDatabaseOptions,
} from './scratch-database'
import { INVENTORY_ENV } from '../org-isolation/entry-points/collect-runtime'
import { directoryAppBinding } from '../org-isolation/entry-points/directory-names'

export type OrgKey = 'a' | 'b'
export type ActorKey = 'aMember' | 'bMember' | 'aAdmin' | 'bAdmin' | 'moved' | 'delegate' | 'suspended' | 'noOrg'

/** What the writes on people need: members of `b` to reach for, and `a`'s own records to reach from. */
export interface Targets {
  /** Members of `b`, one per case so that no case spoils another. */
  readonly users: Readonly<Record<'bind' | 'batchBind' | 'localAccount' | 'delegated', string>>
  readonly group: string
  readonly scopeTemplate: string
  /** Unlinked accounts of `a`'s directory connection. */
  readonly directoryAccounts: readonly [string, string]
}

export interface Reply { status: number; code?: string; text: string; data: any }

export interface OrgObjects {
  /** Present in every object of this organization and in no other. */
  marker: string
  ids: Readonly<Record<string, string>>
}

/** `a` and `b` are the organizations' own sets; `mover` is what the moved person made while in `a`. */
export type ObjectSet = OrgKey | 'mover'

export interface MultiOrgFixture {
  db: Pool
  pluginContext(name: string): PluginContext
  orgs: Readonly<Record<OrgKey | 'c', string>>
  users: Readonly<Record<ActorKey, string>>
  objects: Readonly<Record<ObjectSet, OrgObjects>>
  targets: Targets
  /** Ends the mover's membership of `a`, gives them `b`, and signs them in again. Irreversible; call it once. */
  moveMover(): Promise<void>
  /** A second session of the actor's, for a request that spends the token it is given; `call` keeps using the first. */
  freshSession(actor: ActorKey): Promise<string>
  call(actor: ActorKey | null, method: string, route: string, options?: { body?: unknown; headers?: Record<string, string> }): Promise<Reply>
  /** What the running server hands a plugin of this name: some objects are only ever made through a plugin. */
  pluginContext(name: string): any
  close(): Promise<void>
}

const BACKEND_DIR = path.resolve(__dirname, '../..')
export const PASSWORD = 'MoS2aFixture!2345'

/** Ordinary codes: everything the server's guards ask for that a capable non-administrator may hold. */
export const MEMBER_PERMISSIONS: readonly string[] = [
  'after_sales:read', 'after_sales:write', 'approval-templates:manage', 'approvals:act', 'approvals:analytics',
  'approvals:read', 'approvals:write', 'attendance:approve', 'attendance:read', 'attendance:write', 'audit:read',
  'comments:read', 'comments:write', 'data_sources:execute', 'data_sources:read', 'data_sources:write',
  'elearning:read', 'elearning:write', 'federation:read', 'federation:write', 'integration:read', 'integration:write',
  'multitable:history-field-audit:grant', 'multitable:manage-schema', 'multitable:read', 'multitable:share',
  'multitable:submit-approval', 'multitable:write',
  'permissions:read', 'permissions:write', 'roles:read', 'roles:write',
  'spreadsheet-permissions:read', 'spreadsheet-permissions:write',
  'spreadsheet:read', 'spreadsheet:write', 'spreadsheets:read', 'spreadsheets:write', 'stock-prep:operate',
  'stock-prep:pull', 'stock-prep:read', 'tasks:read', 'tasks:write', 'workflow:write',
]

const FIXTURE_ENV: Readonly<Record<string, string>> = (() => {
  // Every mounting switch of the inventory, minus the two that only matter to it: the unsafe-admin override (it would
  // change what an administrator may do) and the unreachable database port.
  const { ALLOW_UNSAFE_ADMIN: _unsafe, PGHOST: _host, PGPORT: _port, ...mounting } = INVENTORY_ENV
  return {
    ...mounting,
    JWT_SECRET: 'mo-s2a-matrix-secret-0123456789-abcdefghij',
    RBAC_BYPASS: 'false',
    RBAC_TOKEN_TRUST: 'false',
    DISABLE_EVENT_BUS: 'true',
    MULTI_ORG_ENABLED: 'true',
    EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
    DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'true',
    // Surfaces that answer "disabled" before they look at the organization would prove nothing.
    DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED: 'true',
  }
})()

type ServerLike = {
  start(): Promise<void>; stop(reason?: string): Promise<void>; getAddress(): unknown
  createPluginContext(loaded: unknown): unknown
}

function pluginDirectories(): string[] {
  const root = path.resolve(BACKEND_DIR, '../../plugins')
  return readdirSync(root).map(name => path.join(root, name)).filter(dir => statSync(dir).isDirectory()).sort()
}

/** What the process that starts the server hands it besides, and the database some suites need. */
export async function createMultiOrgFixture(
  baseUrl: string,
  { authorizationOperations, beforeStart, ...options }: ScratchDatabaseOptions
    & Pick<MetaSheetServerOptions, 'createRecoveryArchiveComposition'>
    // For a deployment file that names an organization: the ids are made here and the server reads its files on start.
    & { beforeStart?: (orgs: MultiOrgFixture['orgs']) => Promise<void> } = {},
): Promise<MultiOrgFixture> {
  const scratchName = `ms2_s2a_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const suffix = randomUUID().slice(0, 8)
  assertSafeScratchDatabaseName(scratchName)
  const administration = new Pool({ connectionString: baseUrl, max: 2 })
  await administration.query(`CREATE DATABASE ${scratchName}${scratchDatabaseProfile({ authorizationOperations })}`)
  const parsed = new URL(baseUrl)
  parsed.pathname = `/${scratchName}`
  const url = parsed.toString()

  const saved: Record<string, string | undefined> = {}
  let db: Pool | undefined
  let server: ServerLike | undefined
  const close = async (): Promise<void> => {
    await server?.stop().catch(() => undefined)
    if (server) {
      // The server does not close the pool of the stock preparation writers.
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      await poolManager.getStockPreparationActivityPool().getInternalPool().end()
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await db?.end().catch(() => undefined)
    console.info(formatScratchDropOutcome('org-entry-points', await dropScratchDatabase(administration, scratchName)))
    await administration.end()
  }

  try {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: BACKEND_DIR, env, encoding: 'utf8', timeout: 300_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    db = new Pool({ connectionString: url, max: 4 })
    // PostgreSQL 14 lets everybody create objects in this schema; the fence of the authorization operations does not.
    if (authorizationOperations) await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')

    for (const key of [...Object.keys(FIXTURE_ENV), 'DATABASE_URL']) saved[key] = process.env[key]
    Object.assign(process.env, FIXTURE_ENV, { DATABASE_URL: url })

    const orgs = { a: 'default', b: `s2a-b-${suffix}`, c: `s2a-c-${suffix}` }
    const named = Object.fromEntries((['aAdmin', 'bAdmin', 'delegate', 'suspended', 'noOrg'] as const)
      .map(actor => [actor, `s2a_${actor.toLowerCase()}_${suffix}`])) as Record<ActorKey, string>
    // Those who make the objects have an id as the server gives one: who asked for an archive is stored as a uuid.
    const users = { ...named, aMember: randomUUID(), bMember: randomUUID(), moved: randomUUID() }
    await seedPeople(db, orgs, users)
    await beforeStart?.(orgs)

    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    server = new MetaSheetServer({
      ...options,
      port: 0, host: '127.0.0.1', pluginDirs: pluginDirectories(), manageProcessSignals: false,
      multiOrg: { buildCompleteOverride: true, pollMs: 60_000, exitOnLatch: () => undefined },
    }) as unknown as ServerLike
    await server.start()
    const { port } = server.getAddress() as { port: number }

    const tokens = new Map<ActorKey, string>()
    const send = async (route: string, method: string, headers: Record<string, string>, body?: unknown): Promise<Reply> => {
      // A form brings its own content type, with the boundary in it.
      const asIs = body === undefined || body instanceof FormData
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { ...(asIs ? {} : { 'content-type': 'application/json' }), ...headers },
        body: asIs ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      let data: any
      try { data = text ? JSON.parse(text) : undefined } catch { data = undefined }
      return { status: response.status, code: data?.error?.code ?? data?.code, text, data }
    }
    const freshSession = async (actor: ActorKey): Promise<string> => {
      const reply = await send('/api/auth/login', 'POST', {}, { email: `${users[actor]}@s2a.test`, password: PASSWORD })
      if (reply.status !== 200) throw new Error(`${actor} could not sign in: ${reply.status} ${reply.text}`)
      return reply.data.data.token as string
    }
    const signIn = async (actor: ActorKey): Promise<void> => {
      tokens.set(actor, await freshSession(actor))
    }
    const call: MultiOrgFixture['call'] = (actor, method, route, options = {}) => {
      const token = actor ? tokens.get(actor) : undefined
      return send(route, method, { ...(token ? { authorization: `Bearer ${token}` } : {}), ...options.headers }, options.body)
    }
    for (const actor of Object.keys(users) as ActorKey[]) await signIn(actor)

    // Suspended after sign-in: the session still names it, which is what assertion 8 is about.
    const suspend = await call('aAdmin', 'POST', `/api/admin/orgs/${orgs.c}/suspend`)
    if (suspend.status !== 200) throw new Error(`could not suspend: ${suspend.status} ${suspend.text}`)

    const approvers = { a: users.aAdmin, b: users.bAdmin }
    const objects = {
      a: await createObjects(call, db, { org: orgs.a, member: 'aMember', approver: approvers.a, marker: `mkA${suffix}`, directory: true }),
      b: await createObjects(call, db, { org: orgs.b, member: 'bMember', approver: approvers.b, marker: `mkB${suffix}`, directory: true }),
      mover: await createObjects(call, db, { org: orgs.a, member: 'moved', approver: approvers.a, marker: `mkM${suffix}`, directory: false }),
    }
    const connection = db
    const moveMover = async (): Promise<void> => {
      await connection.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [users.moved, orgs.a])
      await connection.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [users.moved, orgs.b])
      await signIn('moved')
    }
    const targets = await seedTargets(db, orgs, users.delegate, objects.a.ids.integration!, suffix)
    const running = server
    const pluginContext = (name: string): PluginContext => running.createPluginContext(
      { manifest: { name, version: '0.0.0' }, plugin: { activate: async () => undefined }, path: name, loadedAt: new Date() }) as PluginContext
    return { db, orgs, users, objects, targets, moveMover, freshSession, call, pluginContext, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function seedPeople(db: Pool, orgs: Record<OrgKey | 'c', string>, users: Record<ActorKey, string>): Promise<void> {
  const hash = await bcrypt.hash(PASSWORD, 4)
  await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User') ON CONFLICT DO NOTHING`)
  // One role carries the codes: codes outside the platform namespaces also need that role and an admission row.
  await db.query(`INSERT INTO roles (id, name) VALUES ('s2a_member', 'S2a member') ON CONFLICT DO NOTHING`)
  for (const code of MEMBER_PERMISSIONS) {
    await db.query('INSERT INTO permissions (code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
    await db.query(`INSERT INTO role_permissions (role_id, permission_code) VALUES ('s2a_member', $1) ON CONFLICT DO NOTHING`, [code])
  }
  const admitted = [...new Set(MEMBER_PERMISSIONS.map(code => code.split(':')[0]).filter((ns): ns is string => ns !== undefined))]
  for (const org of [orgs.b, orgs.c]) {
    await db.query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'backfill', 'active', 'test:mo-s2a')
      ON CONFLICT (org_id) DO NOTHING`, [org])
  }
  const membership: Record<ActorKey, Array<[org: string, active: boolean]>> = {
    aMember: [[orgs.a, true]], bMember: [[orgs.b, true]], aAdmin: [[orgs.a, true]], bAdmin: [[orgs.b, true]],
    moved: [[orgs.a, true]], delegate: [[orgs.a, true]], suspended: [[orgs.c, true]], noOrg: [],
  }
  for (const [actor, id] of Object.entries(users) as Array<[ActorKey, string]>) {
    const role = actor === 'aAdmin' || actor === 'bAdmin' ? 'admin' : 'user'
    await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated')`, [id, `${id}@s2a.test`, hash, role, role === 'admin'])
    await db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, role])
    for (const [org, active] of membership[actor]) {
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)', [id, org, active])
    }
    await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 's2a_member') ON CONFLICT DO NOTHING`, [id])
    for (const namespace of admitted) {
      await db.query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, $2, true)
        ON CONFLICT DO NOTHING`, [id, namespace])
    }
  }
}

/**
 * Members of `b` to be reached for, `a`'s unlinked directory accounts, and the delegation: a stale grant to the delegate of `a`
 * names a member group in `b`, with a member of `b`.
 */
async function seedTargets(
  db: Pool, orgs: Record<OrgKey | 'c', string>, delegate: string, integration: string, suffix: string,
): Promise<Targets> {
  const users = Object.fromEntries((['bind', 'batchBind', 'localAccount', 'delegated'] as const)
    .map(name => [name, `s2a_target_${name.toLowerCase()}_${suffix}`])) as Targets['users']
  for (const id of Object.values(users)) {
    await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'x', 'user', false, true, 'activated')`, [id, `${id}@s2a.test`])
    await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, orgs.b])
  }

  const directoryAccounts: [string, string] = [randomUUID(), randomUUID()]
  for (const id of directoryAccounts) {
    await db.query(`INSERT INTO directory_accounts
        (id, integration_id, provider, corp_id, external_user_id, external_key, name, open_id, union_id, is_active)
      VALUES ($1, $2, 'dingtalk', (SELECT corp_id FROM directory_integrations WHERE id = $3), $4, $5, $4, $6, $7, true)`,
    [id, integration, integration, `ext-${id}`, `key-${id}`, `open-${id}`, `union-${id}`])
  }

  const group = randomUUID()
  await db.query(`INSERT INTO roles (id, name) VALUES ('stock-prep_admin', 'stock-prep admin') ON CONFLICT DO NOTHING`)
  await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'stock-prep_admin') ON CONFLICT DO NOTHING`, [delegate])
  await db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, `s2a-group-${suffix}`, orgs.b])
  await db.query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [group, users.delegated])
  await db.query(`INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id)
    VALUES ($1, 'stock-prep', $2)`, [delegate, group])
  const scopeTemplate = randomUUID()
  await db.query('INSERT INTO delegated_role_scope_templates (id, name) VALUES ($1, $2)', [scopeTemplate, `s2a-scope-${suffix}`])
  await db.query('INSERT INTO delegated_role_scope_template_member_groups (template_id, group_id) VALUES ($1, $2)', [scopeTemplate, group])
  return { users, directoryAccounts, group, scopeTemplate }
}

/**
 * One set of objects, made by one member through the server's endpoints. A step that fails fails the whole fixture: a
 * probe against an object that was never made would pass for the wrong reason.
 */
async function createObjects(call: MultiOrgFixture['call'], db: Pool, set: {
  org: string; member: ActorKey; approver: string; marker: string; directory: boolean
}): Promise<OrgObjects> {
  const { org, member, marker } = set
  const ids: Record<string, string> = {}
  const make = async (name: string, route: string, body: unknown, pick: (data: any) => unknown): Promise<string> => {
    const reply = await call(member, 'POST', route, { body })
    let id: unknown
    try { id = reply.status >= 200 && reply.status < 300 ? pick(reply.data) : undefined } catch { id = undefined }
    if (typeof id !== 'string' || !id) throw new Error(`fixture ${name} for ${org}: POST ${route} -> ${reply.status} ${reply.text.slice(0, 600)}`)
    ids[name] = id
    return id
  }
  const tag = (kind: string): string => `${marker}-${kind}`

  const base = await make('base', '/api/multitable/bases', { name: tag('base') }, d => d.data.base.id)
  await db.query('UPDATE meta_bases SET org_id = $2 WHERE id = $1 AND org_id IS NULL', [base, org])
  const sheet = await make('sheet', '/api/multitable/sheets', { baseId: base, name: tag('sheet') }, d => d.data.sheet.id)
  const field = await make('field', '/api/multitable/fields', { sheetId: sheet, name: tag('field'), type: 'string' }, d => d.data.field.id)
  await make('view', '/api/multitable/views', { sheetId: sheet, name: tag('view'), type: 'grid' }, d => d.data.view.id)
  const record = await make('record', '/api/multitable/records', { sheetId: sheet, data: { [field]: tag('record') } }, d => d.data.record.id)
  await make('comment', '/api/comments', { spreadsheetId: sheet, rowId: record, content: tag('comment') }, d => d.data.comment.id)
  await make('dashboard', `/api/multitable/sheets/${sheet}/dashboards`, { name: tag('dashboard') }, d => d.id)
  await make('chart', `/api/multitable/sheets/${sheet}/charts`, {
    name: tag('chart'), type: 'bar', dataSource: { groupByFieldId: field, aggregation: { function: 'count' } }, display: {},
  }, d => d.id)
  await make('rule', `/api/multitable/sheets/${sheet}/automations`, {
    name: tag('rule'), triggerType: 'record.created', triggerConfig: {}, actionType: 'update_record',
    actionConfig: { fields: { [field]: tag('rule-value') } }, enabled: false,
  }, d => d.data.rule.id)
  await make('mtTemplate', '/api/multitable/templates', { baseId: base, name: tag('mt-template'), visibility: 'tenant' }, d => d.data.template.id)
  await make('apiToken', '/api/multitable/api-tokens', {
    name: tag('api-token'), scopes: ['records:read', 'records:write', 'fields:read', 'comments:read', 'comments:write'],
  }, (d) => {
    // The secret is shown once, on creation: the TOKEN rows are asked with it.
    ids.apiTokenSecret = d.data.plaintext
    return d.data.token.id
  })
  await make('webhook', '/api/multitable/webhooks', {
    name: tag('webhook'), url: 'https://example.invalid/hook', events: ['record.created'], sheetId: sheet,
  }, d => d.data.id)

  const template = await make('approvalTemplate', '/api/approval-templates', {
    key: tag('tpl'), name: tag('approval-template'), description: tag('approval-template-description'),
    formSchema: { fields: [{ id: 'reason', type: 'text', label: tag('form-label'), required: true }] },
    approvalGraph: {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'approve', type: 'approval', config: { assigneeType: 'user', assigneeIds: [set.approver] } },
        { key: 'end', type: 'end', config: {} },
      ],
      edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
    },
  }, d => d.id)
  const published = await call(member, 'POST', `/api/approval-templates/${template}/publish`, { body: { policy: { allowRevoke: true } } })
  if (published.status !== 200) throw new Error(`fixture publish for ${org}: ${published.status} ${published.text.slice(0, 600)}`)
  await make('approval', '/api/approvals', { templateId: template, formData: { reason: tag('approval-reason') } }, d => d.id)
  await make('templateGroup', '/api/approval-template-groups', { name: tag('template-group') }, d => d.group.id)

  await make('task', '/api/tasks', { title: tag('task') }, d => d.id)
  await make('taskList', '/api/task-lists', { name: tag('task-list') }, d => d.id ?? d.data?.id)
  await make('dataSource', '/api/data-sources', {
    id: `ds-${marker}-${randomUUID()}`, name: tag('data-source'), type: 'postgres', connection: { host: '127.0.0.1', port: 1, database: tag('db') },
  }, d => d.data?.id ?? d.id)

  if (!set.directory) return { marker, ids }
  // A directory connection has no endpoint that does not reach the provider: the row is written the way the server
  // stores one, application credentials and a confirmed identity included, and the organization's source row follows
  // from the migration's trigger.
  const integration = randomUUID()
  const binding = directoryAppBinding(marker)
  const config = {
    appKey: binding.appKey, appSecret: tag('secret'), corpName: binding.corpName, appName: binding.appName,
    identityVerification: {
      ...binding, source: 'admin_console', appCorpId: binding.corpId, appCorpName: binding.corpName,
      checkedAt: new Date().toISOString(), checkedBy: set.approver,
    },
  }
  await db.query(`INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status, config)
    VALUES ($1, $2, 'dingtalk', $3, $4, 'active', $5::jsonb)`, [integration, org, tag('integration'), binding.corpId, JSON.stringify(config)])
  ids.integration = integration
  return { marker, ids }
}
