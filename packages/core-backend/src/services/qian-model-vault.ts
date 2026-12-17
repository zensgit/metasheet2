import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { redactString } from '../multitable/automation-log-redact'
import type { QueryFn } from '../multitable/permission-service'
import {
  STORED_SECRET_PREFIX, decryptSecretPayloadWithKey, deriveEncryptionKeyFromMaterial,
  encryptStoredSecretValue, getEncryptionMaterialIssues, resolveEncryptionMaterial,
} from '../security/encrypted-secrets'
import { qianSettingsSchema, type QianSettings } from './stock-prep-model-settings'

const publicText = (v: string) => {
  const normalized = v.normalize('NFKC')
  return normalized.trim() === normalized && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(normalized)
    && !/(?:^|[^\w])(?:sk-|xai-|bearer\s)|(?:api[_-]?key|password|secret|token|密钥|密码)\s*[:=]/i.test(normalized)
    && redactString(normalized) === normalized
}

function validBaseUrl(value: string): boolean {
  // Syntax only. The request dispatcher must independently authorize its destination.
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s@\\?#%]/.test(value) || !publicText(value)) return false
  try {
    const url = new URL(value)
    return !!url.hostname && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

const key = z.string().min(1).max(2048).regex(/^[!-~]+$/)
const id = z.string().regex(/^byo-[0-9a-f]{32}$/)
// A missing grant in a legacy record or an edit is a denial. In particular,
// old HTTPS profiles must not become public connections on upgrade.
const grants = {
  cloudAuthorized: z.boolean().default(false),
  history: z.boolean().default(false),
  results: z.boolean().default(false),
  details: z.boolean().default(false),
}
const fields = z.object({
  label: z.string().min(1).max(40).refine(publicText),
  baseUrl: z.string().min(1).max(512).refine(validBaseUrl),
  model: z.string().max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/).refine(publicText),
  quick: z.boolean(),
  chat: z.boolean(),
  ...grants,
  timeoutSeconds: z.number().int().min(5).max(120),
}).strict()

function validCapabilities(p: z.infer<typeof fields>): boolean {
  return (p.quick || p.chat) && (!p.history || p.chat) && (!p.results || p.chat) && (!p.details || p.results)
}

function containsKey(value: string, apiKey: string): boolean {
  const normalized = value.normalize('NFKC')
  return normalized === apiKey || (apiKey.length >= 6 && normalized.includes(apiKey))
}

const input = fields.extend({ apiKey: key.optional() })
type ProfileInput = Required<z.infer<typeof fields>> & { apiKey?: string }
export const qianProfileInput = input.refine((p): p is ProfileInput =>
  validCapabilities(p) && (!p.apiKey || ![p.label, p.baseUrl, p.model].some(text => containsKey(text, p.apiKey))),
)

const storedProfile = fields.extend({ id, apiKey: key })
export type QianProfile = Required<z.infer<typeof storedProfile>>
export type QianVault = {
  revision: string
  updatedAt: string | null
  profiles: QianProfile[]
  settings: QianSettings
}

const checkedProfile = storedProfile.refine((p): p is QianProfile =>
  validCapabilities(p) && ![p.id, p.label, p.baseUrl, p.model].some(text => containsKey(text, p.apiKey)),
)

export function editQianProfile(raw: z.input<typeof qianProfileInput>, previous?: QianProfile): QianProfile | null {
  const parsed = qianProfileInput.safeParse(raw)
  if (!parsed.success) return null
  const profile = parsed.data
  if (profile.apiKey === undefined && (!previous || profile.baseUrl !== previous.baseUrl || profile.model !== previous.model)) {
    return null
  }
  if (previous && [profile.label, profile.model, profile.baseUrl].some(text => containsKey(text, previous.apiKey))) return null
  const checked = checkedProfile.safeParse({
    ...profile,
    id: previous?.id ?? 'byo-' + randomUUID().replaceAll('-', ''),
    apiKey: profile.apiKey ?? previous?.apiKey,
  })
  return checked.success ? checked.data : null
}

const scopeSchema = z.string().min(1).max(1024).refine(value => value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value))
const envelope = z.object({
  purpose: z.literal('qian-model-vault-v1'),
  scope: scopeSchema,
  actorId: z.string().trim().min(1).max(255),
  revision: z.string().uuid(),
  updatedAt: z.string().datetime(),
  profiles: z.array(checkedProfile).max(12),
  settings: qianSettingsSchema,
}).strict().refine(({ profiles }) => {
  if (new Set(profiles.map(p => p.id)).size !== profiles.length) return false
  // Keep every returned display field free of other profiles' credentials too.
  const visible = profiles.flatMap(p => [p.id, p.label, p.model, p.baseUrl])
  return profiles.every(p => !visible.some(text => containsKey(text, p.apiKey)))
})

function storageKey(scope: string): string {
  return 'qian_model_vault:v1:' + createHash('sha256').update(scopeSchema.parse(scope)).digest('hex')
}

function requireMaterial() {
  if (getEncryptionMaterialIssues().length || (process.env.ENCRYPTION_KEY ?? '').trim().length < 32) {
    throw new Error('Encryption unavailable')
  }
  return resolveEncryptionMaterial()
}

async function readCurrent(query: QueryFn, scope: string) {
  const { rows } = await query('SELECT value, is_encrypted FROM system_configs WHERE key = $1', [storageKey(scope)])
  if (rows.length === 0) return null
  const row = rows[0] as { value?: unknown; is_encrypted?: unknown } | null
  const raw = row?.value
  if (rows.length !== 1 || row?.is_encrypted !== true || typeof raw !== 'string'
    || raw.length > 131072 || Buffer.from(raw, 'base64').toString('base64') !== raw) {
    throw new Error('Invalid encrypted row')
  }
  const derived = await deriveEncryptionKeyFromMaterial(requireMaterial())
  try {
    const data = envelope.parse(JSON.parse(decryptSecretPayloadWithKey(raw, derived)))
    if (data.scope !== scope) throw new Error('Incorrect scope')
    const { revision, updatedAt, profiles, settings } = data
    return { raw, vault: { revision, updatedAt, profiles, settings } }
  } finally {
    derived.fill(0)
  }
}

// Internal only. The caller derives scope from authenticated server state.
// Never serialize the returned vault into an HTTP response or log.
export async function readQianVault(query: QueryFn, scope: string, defaults: QianSettings): Promise<QianVault> {
  try {
    const current = await readCurrent(query, scope)
    return current?.vault ?? { revision: 'initial', updatedAt: null, profiles: [], settings: qianSettingsSchema.parse(defaults) }
  } catch {
    throw new Error('Assistant model vault unavailable')
  }
}

export async function writeQianVault(
  query: QueryFn, scope: string, expectedRevision: string,
  next: Pick<QianVault, 'profiles' | 'settings'>, actorId: string,
): Promise<QianVault | null> {
  try {
    const storage = storageKey(scope)
    const data = envelope.parse({
      purpose: 'qian-model-vault-v1', scope, actorId, profiles: next.profiles, settings: next.settings,
      revision: randomUUID(), updatedAt: new Date().toISOString(),
    })
    const current = expectedRevision === 'initial' ? null : await readCurrent(query, scope)
    if (expectedRevision !== 'initial' && current?.vault.revision !== expectedRevision) return null

    // rotateKey() expects bare base64 AES-GCM in is_encrypted system_configs rows.
    requireMaterial()
    const value = encryptStoredSecretValue(JSON.stringify(data)).slice(STORED_SECRET_PREFIX.length)
    const result = current === null
      ? await query(
        `INSERT INTO system_configs (key, value, is_encrypted) VALUES ($1, $2, TRUE)
         ON CONFLICT (key) DO NOTHING RETURNING key`, [storage, value],
      )
      : await query(
        `UPDATE system_configs SET value = $2, updated_at = CURRENT_TIMESTAMP
         WHERE key = $1 AND value = $3 AND is_encrypted IS TRUE RETURNING key`, [storage, value, current.raw],
      )
    if (result.rows.length !== 1) return null
    const { revision, updatedAt, profiles, settings } = data
    return { revision, updatedAt, profiles, settings }
  } catch {
    throw new Error('Assistant model vault unavailable')
  }
}
