import { readConnectionLoginScope } from './strict-login-grant-store'
import { query, transaction } from '../db/pg'
import { isDingTalkCorpAllowed } from '../integrations/dingtalk/runtime-policy'
import { decryptStoredSecretValue } from '../security/encrypted-secrets'

export class DirectoryWebLoginError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function callbackUri(value: unknown): string {
  try {
    const url = new URL(typeof value === 'string' ? value : '')
    if (url.protocol === 'https:' && !url.username && !url.password &&
      url.origin + '/login/dingtalk/callback' === value) return value
  } catch { /* fixed response below */ }
  throw new DirectoryWebLoginError(400, '请输入完整的 HTTPS 回调地址，路径为 /login/dingtalk/callback。')
}

// Keep the selected organization, corporation and app pinned even if a directory row is edited.
type LoginReader = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

export async function readDirectoryWebLogin(exchange = false, reader: LoginReader = { query }) {
  const { rows } = await reader.query(`SELECT w.integration_id, w.revision, w.redirect_uri, w.corp_id, w.app_key,
    i.status, COALESCE(i.config->>'appSecret','') <> '' AS has_secret,
    CASE WHEN $1::boolean THEN i.config->>'appSecret' END AS secret, i.id IS NOT NULL AS matches
    FROM directory_web_login w LEFT JOIN directory_integrations i ON i.id=w.integration_id
      AND i.provider='dingtalk' AND i.org_id=w.org_id AND i.corp_id=w.corp_id AND i.config->>'appKey'=w.app_key
    WHERE w.singleton`, [exchange])
  const row = rows[0]
  if (!row) return null
  if (!row.matches || row.status !== 'active' || !row.has_secret || !isDingTalkCorpAllowed(String(row.corp_id))) {
    throw new DirectoryWebLoginError(409, '所选目录应用已变更、停用或未获企业白名单放行。')
  }
  return {
    id: String(row.integration_id), revision: String(row.revision),
    config: { clientId: String(row.app_key), corpId: String(row.corp_id), redirectUri: callbackUri(row.redirect_uri),
      clientSecret: exchange ? decryptStoredSecretValue(String(row.secret)) : '' },
  }
}

export function webLoginStatus<T extends { available: boolean }>(legacy: T, selected: Awaited<ReturnType<typeof readDirectoryWebLogin>>) {
  return selected ? { ...legacy, configured: true, available: true, corpId: selected.config.corpId,
    requireGrant: true, autoLinkEmail: false, autoProvision: false, unavailableReason: null, missingEnv: [] } : legacy
}

export async function webLoginSelection(id: string) {
  const { rows } = await query('SELECT integration_id, redirect_uri FROM directory_web_login WHERE singleton')
  return { enabled: rows[0]?.integration_id === id, otherSelected: !!rows[0] && rows[0].integration_id !== id,
    redirectUri: rows[0]?.integration_id === id ? String(rows[0].redirect_uri) : null }
}

export async function saveWebLoginSelection(id: string, redirect: unknown, actor: string) {
  return transaction(async client => {
    if (redirect === null) {
      await client.query('DELETE FROM directory_web_login WHERE integration_id=$1', [id])
      return
    }
    const uri = callbackUri(redirect)
    const { rows } = await client.query(`SELECT org_id, corp_id, config->>'appKey' AS key, config->>'appSecret' AS secret
      FROM directory_integrations WHERE id=$1 AND provider='dingtalk' AND status='active' FOR SHARE`, [id])
    const row = rows[0]
    if (!row?.org_id || !row.corp_id || !row.key || !row.secret || !decryptStoredSecretValue(row.secret) ||
        !isDingTalkCorpAllowed(row.corp_id)) throw new DirectoryWebLoginError(409, '请检查已保存的应用凭据、企业白名单和集成状态。')
    if ((await readConnectionLoginScope(client, id)).scope) {
      throw new DirectoryWebLoginError(409, '此连接已使用严格登录授权，请保留该连接原有的登录配置。')
    }
    const matching = await client.query(`SELECT id FROM directory_integrations
      WHERE provider='dingtalk' AND corp_id=$1 AND config->>'appKey'=$2 LIMIT 2`, [row.corp_id, row.key])
    if (matching.rows.length !== 1) throw new DirectoryWebLoginError(409, '同一企业存在重复的应用配置，请核对。')
    const { rows: saved } = await client.query(`INSERT INTO directory_web_login
      (integration_id,org_id,corp_id,app_key,redirect_uri,updated_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (singleton) DO UPDATE SET revision=gen_random_uuid(),org_id=EXCLUDED.org_id,
      corp_id=EXCLUDED.corp_id,app_key=EXCLUDED.app_key,redirect_uri=EXCLUDED.redirect_uri,updated_by=EXCLUDED.updated_by
      WHERE directory_web_login.integration_id=EXCLUDED.integration_id RETURNING singleton`, [id,row.org_id,row.corp_id,row.key,uri,actor])
    if (!saved.length) throw new DirectoryWebLoginError(409, '已有其他目录应用用于网页登录，请先在原应用关闭。')
  })
}
