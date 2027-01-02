/**
 * Organizations with directory connections and people, on a migrated scratch database: what the suites on admitting and
 * linking people start from. The caller imports the modules of `src` after this has set DATABASE_URL.
 */
import { randomUUID } from 'node:crypto'
import express, { type Router } from 'express'
import { Client, Pool, type PoolClient } from 'pg'
import { vi } from 'vitest'
import { seedDirectorySource, type SeedDirectorySourceOptions, type SeededDirectorySource } from './directory-source-fixtures'
import { createMigratedScratchDatabase } from './migrated-scratch-database'

type Row = Record<string, unknown>

/** The actor of every request: a platform administrator, the only one these routes admit. */
export const DIRECTORY_ADMIN = 'directory-people-admin'

export interface Person { id: string; email: string; username: string; mobile: string }
export interface DirectoryMember { ext: string; name: string; unionId: string; openId: string; email?: string; mobile?: string }
export interface DirectoryAccount extends DirectoryMember { id: string; corpId: string }

const SETTINGS = ['DATABASE_URL', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'DIRECTORY_PENDING_ACTIVATION_ENABLED'] as const

export const uid = (): string => randomUUID().slice(0, 8)

/** Somebody in a directory; the e-mail address and the phone are theirs unless given. */
export function member(tag: string, extra: Partial<DirectoryMember> = {}): DirectoryMember {
  const base = `${tag}-${uid()}`
  return { ext: `${base}-ext`, name: `Member ${base}`, unionId: `${base}-union`, openId: `${base}-open`, email: `${base}@people.test`, ...extra }
}

/** The statements sent to the database while `run` works, each on one line. */
export async function statementsOf(run: () => PromiseLike<unknown>): Promise<string[]> {
  const sent = vi.spyOn(Client.prototype, 'query')
  try {
    await run()
    return (sent.mock.calls as unknown[][]).map(([first]) =>
      String(typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text).replace(/\s+/g, ' ').trim())
  } finally {
    sent.mockRestore()
  }
}

/** The organization of a connection, as the writers of links and memberships read it. */
export const CONNECTION_ORG_READ = 'SELECT org_id FROM directory_integrations WHERE id = $1::uuid LIMIT 1'

export async function createDirectoryPeople(baseUrl: string, label: string) {
  const saved = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]))
  const scratch = await createMigratedScratchDatabase(baseUrl, label)
  const pool = new Pool({ connectionString: scratch.url, max: 4 })
  Object.assign(process.env, { DATABASE_URL: scratch.url, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false' })
  delete process.env.DIRECTORY_PENDING_ACTIVATION_ENABLED

  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows

  async function org(): Promise<string> {
    const id = `people-${uid()}`
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')`, [id])
    return id
  }

  /** An activated account; with organizations, a member of each, at home in the first. */
  async function person(orgs: readonly string[], extra: Partial<Person> & { pending?: boolean } = {}): Promise<Person> {
    const id = extra.id ?? `user-${uid()}`
    const made = {
      id,
      email: extra.email ?? `mail-${uid()}@people.test`,
      username: extra.username ?? `name-${uid()}`,
      mobile: extra.mobile ?? `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    }
    await q(
      `INSERT INTO users (id, email, username, mobile, name, password_hash, is_active, activation_status)
       VALUES ($1, $2, $3, $4, $1, 'x', $5, $6)`,
      [made.id, made.email, made.username, made.mobile, extra.pending !== true, extra.pending ? 'pending_activation' : 'activated'],
    )
    for (const orgId of orgs) await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, orgId])
    return made
  }

  const connection = (orgId: string, options: SeedDirectorySourceOptions = {}, tenantKey = `corp-${uid()}`): Promise<SeededDirectorySource> =>
    seedDirectorySource(async (sql, params) => ({ rows: await q(sql, params) }), orgId, tenantKey, options)

  async function account(source: SeededDirectorySource, who: DirectoryMember = member('account')): Promise<DirectoryAccount> {
    const [row] = await q(
      `INSERT INTO directory_accounts
         (integration_id, corp_id, external_user_id, union_id, open_id, external_key, name, email, mobile, is_active, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $4, $6, $7, $8, true, now()) RETURNING id`,
      [source.integrationId, source.tenantKey, who.ext, who.unionId, who.openId, who.name, who.email ?? null, who.mobile ?? null],
    )
    return { ...who, id: String(row.id), corpId: source.tenantKey }
  }

  const link = (accountId: string, userId: string, status = 'linked', strategy = 'manual') =>
    q(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy) VALUES ($1, $2, $3, $4)`,
      [accountId, userId, status, strategy])

  /** The identity a person's own DingTalk sign-in stores. */
  const identity = (userId: string, who: Pick<DirectoryAccount, 'corpId' | 'unionId' | 'openId'>) =>
    q(`INSERT INTO user_external_identities (id, provider, external_key, local_user_id, corp_id, provider_open_id, provider_union_id)
       VALUES ($1, 'dingtalk', $2, $3, $4, $5, $6)`,
      [randomUUID(), `${who.corpId}:${who.openId}`, userId, who.corpId, who.openId, who.unionId])

  const grant = (userId: string, enabled: boolean) =>
    q(`INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by) VALUES ('dingtalk', $1, $2, 'test')`, [userId, enabled])

  /** Everything an admission or a link may write, as one value: equal before and after means that nothing was written. */
  async function written({ links = true } = {}): Promise<string> {
    const parts: unknown[] = []
    for (const sql of [
      'SELECT id, is_active, activation_status FROM users ORDER BY id',
      'SELECT * FROM user_orgs ORDER BY user_id, org_id',
      'SELECT user_id, org_id, revision FROM user_home_org ORDER BY user_id',
      'SELECT * FROM user_external_identities ORDER BY id',
      'SELECT * FROM user_external_auth_grants ORDER BY local_user_id',
      ...(links ? ['SELECT * FROM directory_account_links ORDER BY directory_account_id'] : []),
    ]) parts.push(await q(sql))
    return JSON.stringify(parts)
  }

  const homeOf = async (userId: string): Promise<string | null> =>
    ((await q('SELECT org_id FROM user_home_org WHERE user_id = $1', [userId]))[0]?.org_id as string | undefined) ?? null
  const orgsOf = async (userId: string): Promise<string[]> =>
    (await q('SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active ORDER BY org_id', [userId])).map((row) => String(row.org_id))
  const linkOf = async (accountId: string): Promise<Row | undefined> =>
    (await q('SELECT local_user_id, link_status, match_strategy, review_note FROM directory_account_links WHERE directory_account_id = $1', [accountId]))[0]

  /** Runs `work` while a transaction of its own holds the account; what that leaves uncommitted is undone. */
  async function whileHeld<T>(userId: string, work: (holder: PoolClient) => Promise<T>): Promise<T> {
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
      return await work(holder)
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
  }

  /** Returns once the request waits for a lock somebody else holds; one that is answered without does not do. */
  async function untilItWaits(request: Promise<unknown>): Promise<void> {
    let answered = false
    const done = () => { answered = true }
    void request.then(done, done)
    for (let i = 0; i < 400 && !answered; i += 1) {
      if ((await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length > 0) return
      await new Promise((next) => setTimeout(next, 10))
    }
    throw new Error('the request waits for no lock')
  }

  /** How often the rights of the person were noted as changed; a refusal leaves it as it is. */
  const versionOf = async (userId: string): Promise<unknown> =>
    (await q('SELECT version FROM subject_authorization_versions WHERE subject_id = $1', [userId]))[0]?.version

  /** The routers behind a session of the administrator in the organization that `x-org` names. */
  function app(mount: (use: (path: string, router: Router) => void) => void): express.Express {
    const server = express()
    server.use(express.json())
    server.use((req, _res, next) => {
      Object.assign(req, {
        user: { id: DIRECTORY_ADMIN, role: 'admin', roles: ['admin'] },
        authenticatedTenantId: req.header('x-org'),
      })
      next()
    })
    mount((path, router) => server.use(path, router))
    return server
  }

  async function close(): Promise<void> {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await pool.end()
    await scratch.drop()
  }

  await q(`INSERT INTO roles (id, name) VALUES ('admin', 'admin') ON CONFLICT (id) DO NOTHING`)
  await person([], { id: DIRECTORY_ADMIN })
  await q(`UPDATE users SET is_admin = true, role = 'admin' WHERE id = $1`, [DIRECTORY_ADMIN])
  await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')`, [DIRECTORY_ADMIN])

  return { q, org, person, connection, account, link, identity, grant, written, homeOf, orgsOf, linkOf, whileHeld, untilItWaits, versionOf, app, close }
}

export type DirectoryPeople = Awaited<ReturnType<typeof createDirectoryPeople>>
