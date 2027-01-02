/**
 * MO-S2a: the ways in that carry something other than a session — `mst_` API tokens, public-form tokens and signed
 * tickets. Each row is asked twice: with a credential nobody issued, which has to be refused for that reason, and with a
 * genuine one, which has to be taken. A refusal proves nothing about a credential the route never looks at.
 *
 * `taken` is as far as the suite can carry the genuine request. Forms, invites, sessions and both DingTalk sign-ins
 * (against a stand-in DingTalk) finish it. A playback ticket and an embed ticket are accepted and then stop for want of
 * course content or a PLM server, which is said next to each. An API token is known and then reaches nothing: it names no
 * organization until MO-H15.
 */
import crypto from 'node:crypto'
import type { MultiOrgFixture, Reply } from '../../helpers/multi-org-fixture'
import { DINGTALK_LOGIN, directoryAppBinding } from './directory-names'
import { concretePath } from './gate'
import { probeUrl } from './probes'

export interface Asked {
  reply: Reply
  /** The credential was accepted: the answer is the one only a genuine holder gets. */
  taken: boolean
}

export interface CredentialCase {
  /** What the credential nobody issued is answered: the status, and the reason the body gives. */
  refused: readonly [status: number, reason: string]
  forged: (fx: MultiOrgFixture) => Promise<Reply>
  /** The same request with a genuine credential. */
  genuine: (fx: MultiOrgFixture) => Promise<Asked>
}

/** The DingTalk sign-ins read their application per request: here that of `b`'s connection, and no other DingTalk setting. */
async function throughApplicationOfB<T>(fx: MultiOrgFixture, run: () => Promise<T>): Promise<T> {
  const settings: Record<string, string | undefined> = {
    DINGTALK_CLIENT_ID: directoryAppBinding(fx.objects.b.marker).appKey,
    DINGTALK_CLIENT_SECRET: 's2a-login-secret',
    DINGTALK_REDIRECT_URI: 'https://s2a.example.test/login/dingtalk/callback',
    DINGTALK_APP_KEY: undefined, DINGTALK_APP_SECRET: undefined, DINGTALK_CORP_ID: undefined, DINGTALK_ALLOWED_CORP_IDS: undefined,
  }
  const before = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(settings)
  try {
    return await run()
  } finally {
    apply(before)
  }
}

export const EMBED_ORIGIN = 'https://plm.s2a.example.test'
const EMBED_KEY_ID = 'embed-1'
const embedKeys = crypto.generateKeyPairSync('ed25519')

/** What the embed routes need to verify a ticket. No PLM data source is configured: a verified ticket stops there. */
export const EMBED_ENV: Readonly<Record<string, string>> = Object.freeze({
  YUANTUS_EMBED_PUBLIC_KEY: Buffer.from(embedKeys.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64'),
  YUANTUS_EMBED_KEY_ID: EMBED_KEY_ID,
  PLM_EMBED_ALLOWED_ORIGINS: EMBED_ORIGIN,
})

function embedTicket(): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const signed = `${part({ alg: 'EdDSA', kid: EMBED_KEY_ID })}.${part({
    typ: 'embed', aud: 'metasheet2.embed', feature_key: 'bom_multitable', embed_origin: EMBED_ORIGIN, sub: 's2a',
    tenant_id: 's2a', part_id: 'part-s2a', jti: crypto.randomUUID(), iat: now, exp: now + 120,
  })}`
  return `${signed}.${crypto.sign(null, Buffer.from(signed, 'ascii'), embedKeys.privateKey).toString('base64url')}`
}

const ok = (reply: Reply): boolean => reply.status >= 200 && reply.status < 300
const done = (reply: Reply): Asked => ({ reply, taken: ok(reply) })

/** What a genuine write leaves behind: one more, or one fewer, of the rows that carry what it asked for. */
interface Effect {
  rows: (fx: MultiOrgFixture, url: string) => readonly [sql: string, params: unknown[]]
  change: 1 | -1
}

/** The answer, and by how many the rows of the effect changed. */
async function counted(fx: MultiOrgFixture, url: string, effect: Effect, ask: () => Promise<Reply>): Promise<{ reply: Reply; change: number }> {
  const count = async (): Promise<number> => {
    const [sql, params] = effect.rows(fx, url)
    return (await fx.db.query(sql, params)).rowCount ?? 0
  }
  const before = await count()
  const reply = await ask()
  return { reply, change: await count() - before }
}
/** `done`, and the database says so too: a 2xx that wrote nothing is not a credential doing its work. */
async function written(fx: MultiOrgFixture, url: string, effect: Effect, ask: () => Promise<Reply>): Promise<Asked> {
  const { reply, change } = await counted(fx, url, effect, ask)
  return { reply, taken: ok(reply) && change === effect.change }
}

/** Records of `b`'s sheet, or its one fixture record, holding this value. */
const sheetHolds = (value: string): Effect => ({
  rows: fx => ['SELECT 1 FROM meta_records WHERE sheet_id = $1 AND data->>$2 = $3', [fx.objects.b.ids.sheet, fx.objects.b.ids.field, value]],
  change: 1,
})
const recordHolds = (value: string): Effect => ({
  rows: fx => ['SELECT 1 FROM meta_records WHERE id = $1 AND data->>$2 = $3', [fx.objects.b.ids.record, fx.objects.b.ids.field, value]],
  change: 1,
})
const commented: Effect = {
  rows: fx => ['SELECT 1 FROM meta_comments WHERE spreadsheet_id = $1 AND content = $2', [fx.objects.b.ids.sheet, 'left-by-token']],
  change: 1,
}
const deletedRecord: Effect = {
  rows: (_fx, url) => [`SELECT 1 FROM meta_records r WHERE r.id = $1 AND to_jsonb(r)->>'deleted_at' IS NULL`, [url.split('/').pop()!.split('?')[0]]],
  change: -1,
}

// ── API tokens: B's token, on B's objects ────────────────────────────────────────────────────────────

const FORGED_API_TOKEN = `mst_${'0'.repeat(48)}`

type Answer = readonly [status: number, reason: string]
/** A token without an organization is outside of every sheet's, also of the one its maker works on. */
const OUTSIDE: Answer = [404, 'Sheet not found']
const NO_RECORD: Answer = [404, 'Record not found']

function apiToken(
  method: string,
  path: string,
  write: {
    /** What the genuine token is answered; whatever `effect` counts stays as it was. */
    answer?: Answer
    body?: (fx: MultiOrgFixture) => unknown
    effect?: Effect
    /** The object the genuine request spends, when it has to be one nothing else needs. */
    spend?: (fx: MultiOrgFixture) => Promise<string>
  } = {},
): CredentialCase {
  const { answer: [status, reason] = OUTSIDE, body, effect, spend } = write
  const ask = (fx: MultiOrgFixture, token: string, url: string): Promise<Reply> =>
    fx.call(null, method, url, { headers: { authorization: `Bearer ${token}` }, body: body?.(fx) })
  const url = (fx: MultiOrgFixture): string => probeUrl(path, fx.objects.b)!.url
  return {
    refused: [401, 'INVALID_API_TOKEN'],
    forged: fx => ask(fx, FORGED_API_TOKEN, url(fx)),
    genuine: async (fx) => {
      const target = spend ? await spend(fx) : url(fx)
      const genuine = (): Promise<Reply> => ask(fx, fx.objects.b.ids.apiTokenSecret!, target)
      const { reply, change } = effect ? await counted(fx, target, effect, genuine) : { reply: await genuine(), change: 0 }
      return { reply, taken: reply.status === status && reply.text.includes(reason) && change === 0 }
    },
  }
}

const recordBody = (fx: MultiOrgFixture): unknown => ({ sheetId: fx.objects.b.ids.sheet, data: { [fx.objects.b.ids.field!]: 'written-by-token' } })
const commentBody = (fx: MultiOrgFixture): unknown =>
  ({ spreadsheetId: fx.objects.b.ids.sheet, rowId: fx.objects.b.ids.record, content: 'left-by-token' })

async function spareRecord(fx: MultiOrgFixture): Promise<string> {
  const made = await fx.call('bMember', 'POST', '/api/multitable/records', { body: recordBody(fx) })
  const id = made.data?.data?.record?.id as string | undefined
  if (!id) throw new Error(`preparing a record to delete: ${made.status} ${made.text.slice(0, 300)}`)
  return `/api/multitable/records/${id}`
}

const TOKEN_CASES: Readonly<Record<string, CredentialCase>> = {
  'TOKEN GET /api/comments': apiToken('GET', '/api/comments'),
  'TOKEN POST /api/comments': apiToken('POST', '/api/comments', { body: commentBody, effect: commented }),
  'TOKEN GET /api/comments/summary': apiToken('GET', '/api/comments/summary'),
  'TOKEN GET /api/multitable/:spreadsheetId/comments/presence': apiToken('GET', '/api/multitable/:spreadsheetId/comments/presence'),
  'TOKEN GET /api/multitable/fields': apiToken('GET', '/api/multitable/fields'),
  'TOKEN POST /api/multitable/patch': apiToken('POST', '/api/multitable/patch', {
    body: fx => ({
      sheetId: fx.objects.b.ids.sheet,
      changes: [{ recordId: fx.objects.b.ids.record, fieldId: fx.objects.b.ids.field, value: 'patched-by-token' }],
    }),
    effect: recordHolds('patched-by-token'),
  }),
  'TOKEN GET /api/multitable/records': apiToken('GET', '/api/multitable/records'),
  'TOKEN POST /api/multitable/records': apiToken('POST', '/api/multitable/records',
    { body: recordBody, effect: sheetHolds('written-by-token') }),
  'TOKEN GET /api/multitable/records-summary': apiToken('GET', '/api/multitable/records-summary'),
  'TOKEN DELETE /api/multitable/records/:recordId': apiToken('DELETE', '/api/multitable/records/:recordId',
    { answer: NO_RECORD, effect: deletedRecord, spend: spareRecord }),
  'TOKEN GET /api/multitable/records/:recordId': apiToken('GET', '/api/multitable/records/:recordId', { answer: NO_RECORD }),
  'TOKEN PATCH /api/multitable/records/:recordId': apiToken('PATCH', '/api/multitable/records/:recordId',
    { answer: NO_RECORD, body: recordBody, effect: recordHolds('written-by-token') }),
  'TOKEN GET /api/multitable/sheets/:sheetId/view-aggregate': apiToken('GET', '/api/multitable/sheets/:sheetId/view-aggregate'),
  'TOKEN GET /api/multitable/view': apiToken('GET', '/api/multitable/view'),
}

// ── Public forms: B's view, shared by B ──────────────────────────────────────────────────────────────

const shared = new WeakMap<MultiOrgFixture, string>()
async function formToken(fx: MultiOrgFixture): Promise<string> {
  let token = shared.get(fx)
  if (token) return token
  const { sheet, view } = fx.objects.b.ids
  const reply = await fx.call('bMember', 'PATCH', `/api/multitable/sheets/${sheet}/views/${view}/form-share`, { body: { enabled: true } })
  token = (reply.data?.data?.publicToken ?? reply.data?.publicToken) as string | undefined
  if (!token) throw new Error(`sharing the form: ${reply.status} ${reply.text.slice(0, 300)}`)
  shared.set(fx, token)
  return token
}

function publicForm(
  method: string,
  path: (fx: MultiOrgFixture, token: string) => string,
  write: { body?: (fx: MultiOrgFixture) => unknown; effect?: Effect } = {},
): CredentialCase {
  const { body, effect } = write
  const ask = (fx: MultiOrgFixture, token: string): Promise<Reply> => fx.call(null, method, path(fx, token), { body: body?.(fx) })
  return {
    refused: [401, 'Authentication required'],
    forged: async (fx) => {
      await formToken(fx)
      return ask(fx, 'never-issued')
    },
    genuine: async (fx) => {
      const token = await formToken(fx)
      const genuine = (): Promise<Reply> => ask(fx, token)
      return effect ? written(fx, path(fx, token), effect, genuine) : done(await genuine())
    },
  }
}

const FORM_CASES: Readonly<Record<string, CredentialCase>> = {
  'FORM GET /api/multitable/form-context': publicForm('GET',
    (fx, token) => `/api/multitable/form-context?viewId=${fx.objects.b.ids.view}&publicToken=${token}`),
  'FORM POST /api/multitable/views/:viewId/submit': publicForm('POST',
    (fx, token) => `/api/multitable/views/${fx.objects.b.ids.view}/submit?publicToken=${token}`,
    { body: fx => ({ data: { [fx.objects.b.ids.field!]: 'sent-by-the-public' } }), effect: sheetHolds('sent-by-the-public') }),
}

// ── Signed tickets ───────────────────────────────────────────────────────────────────────────────────

/** An account of `b` with a pending invite, issued and recorded the way the service does it. */
const invited = new WeakMap<MultiOrgFixture, Promise<string>>()
function inviteToken(fx: MultiOrgFixture): Promise<string> {
  let pending = invited.get(fx)
  if (pending) return pending
  pending = (async () => {
    const id = `s2a_invited_${crypto.randomUUID().slice(0, 8)}`
    const email = `${id}@s2a.test`
    // Made an hour ago: a token older than the account's last change counts as used.
    await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status, created_at, updated_at)
      VALUES ($1, $1, $2, $1, 'x', 'user', false, true, 'activated', now() - interval '1 hour', now() - interval '1 hour')`, [id, email])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, fx.orgs.b])
    // Loaded here: these read the server's environment and database, which exist only once the fixture is up.
    const { issueInviteToken } = await import('../../../src/auth/invite-tokens')
    const { recordInvite } = await import('../../../src/auth/invite-ledger')
    const token = issueInviteToken({ userId: id, email })
    const entry = await recordInvite({ userId: id, email, productMode: 'platform', invitedBy: fx.users.bAdmin, inviteToken: token })
    if (!entry) throw new Error('the invite was not recorded')
    return token
  })()
  invited.set(fx, pending)
  return pending
}

async function playbackTicket(fx: MultiOrgFixture): Promise<string> {
  const { signElearningMediaPlaybackToken } = await import('../../../src/services/elearning-media-playback')
  const now = Math.floor(Date.now() / 1000)
  return signElearningMediaPlaybackToken({
    v: 1, typ: 'elearning.media.playback', org: fx.orgs.b, sub: fx.users.bMember,
    item: crypto.randomUUID(), media: crypto.randomUUID(), jti: crypto.randomUUID(), iat: now, exp: now + 120,
  }, process.env.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET, process.env.JWT_SECRET)
}

/** An account of `b` for the DingTalk sign-ins. */
const members = new WeakMap<MultiOrgFixture, Promise<string>>()
function memberOfB(fx: MultiOrgFixture): Promise<string> {
  let pending = members.get(fx)
  if (pending) return pending
  pending = (async () => {
    const id = `s2a_dingtalk_${crypto.randomUUID().slice(0, 8)}`
    await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'x', 'user', false, true, 'activated')`, [id, `${id}@s2a.test`])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, fx.orgs.b])
    return id
  })()
  members.set(fx, pending)
  return pending
}

type DingTalkWay = 'POST /api/auth/dingtalk/callback' | 'POST /api/auth/login/dingtalk/container'

/** What each sign-in is asked with; the state of the callback is the server's own, from the launch. */
const DINGTALK_WAYS: Readonly<Record<DingTalkWay, (fx: MultiOrgFixture, issued: boolean) => Promise<Reply>>> = {
  'POST /api/auth/dingtalk/callback': async (fx, issued) => {
    const launch = issued ? await fx.call(null, 'GET', '/api/auth/dingtalk/launch') : undefined
    const state = launch ? launch.data?.data?.state : 'never-issued'
    return fx.call(null, 'POST', '/api/auth/dingtalk/callback', { body: { code: DINGTALK_LOGIN.code, state } })
  },
  'POST /api/auth/login/dingtalk/container': (fx, issued) => fx.call(null, 'POST', '/api/auth/login/dingtalk/container',
    { body: { authCode: issued ? DINGTALK_LOGIN.authCode : 'never-issued' } }),
}

/**
 * The stand-in DingTalk's one member signs in through `b`'s application, with their identity in `b`'s enterprise stored for
 * `account`. A sign-in that was taken answers with a session of that account.
 */
export async function dingtalkSignIn(fx: MultiOrgFixture, way: DingTalkWay, account: string): Promise<Asked> {
  await fx.db.query(`DELETE FROM user_external_identities WHERE provider = 'dingtalk' AND provider_union_id = $1`, [DINGTALK_LOGIN.unionId])
  await fx.db.query(`INSERT INTO user_external_identities (provider, external_key, provider_union_id, provider_open_id, corp_id, local_user_id)
    VALUES ('dingtalk', $1, $1, $2, $3, $4)`,
  [DINGTALK_LOGIN.unionId, DINGTALK_LOGIN.openId, directoryAppBinding(fx.objects.b.marker).corpId, account])
  const reply = await throughApplicationOfB(fx, () => DINGTALK_WAYS[way](fx, true))
  return { reply, taken: ok(reply) && reply.data?.data?.user?.id === account && typeof reply.data?.data?.token === 'string' }
}

const dingtalk = (way: DingTalkWay, refused: CredentialCase['refused']): CredentialCase => ({
  refused,
  forged: fx => throughApplicationOfB(fx, () => DINGTALK_WAYS[way](fx, false)),
  genuine: async fx => dingtalkSignIn(fx, way, await memberOfB(fx)),
})

/** A ticket that verifies gets as far as looking for the PLM data source, and this server has none. */
function embed(method: string, path: string): CredentialCase {
  const ask = (fx: MultiOrgFixture, token: string): Promise<Reply> =>
    fx.call(null, method, concretePath(path), { headers: { 'x-plm-embed-token': token }, body: method === 'GET' ? undefined : {} })
  return {
    refused: [401, 'INVALID_EMBED_TOKEN'],
    forged: fx => ask(fx, 'never.issued.ticket'),
    genuine: async (fx) => {
      const reply = await ask(fx, embedTicket())
      return { reply, taken: reply.status === 503 && reply.text.includes('embed data source not configured') }
    },
  }
}

const EMBED_ROWS: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/api/plm-embed/bom-review/context'],
  ['GET', '/api/plm-embed/discussion/threads'],
  ['POST', '/api/plm-embed/discussion/threads'],
  ['GET', '/api/plm-embed/discussion/threads/:threadId'],
  ['POST', '/api/plm-embed/discussion/threads/:threadId/comments'],
  ['DELETE', '/api/plm-embed/discussion/threads/:threadId/comments/:commentId'],
  ['PATCH', '/api/plm-embed/discussion/threads/:threadId/comments/:commentId'],
  ['POST', '/api/plm-embed/discussion/threads/:threadId/reopen'],
  ['POST', '/api/plm-embed/discussion/threads/:threadId/resolve'],
]

const TICKET_CASES: Readonly<Record<string, CredentialCase>> = {
  'POST /api/auth/refresh-token': {
    refused: [401, 'Invalid or expired token'],
    forged: fx => fx.call(null, 'POST', '/api/auth/refresh-token', { body: { token: 'never.issued.token' } }),
    genuine: async (fx) => {
      const reply = await fx.call(null, 'POST', '/api/auth/refresh-token', { body: { token: await fx.freshSession('bMember') } })
      return { reply, taken: ok(reply) && typeof reply.data?.data?.token === 'string' }
    },
  },
  'GET /api/auth/invite/preview': {
    refused: [400, 'Invite token is invalid or expired'],
    forged: fx => fx.call(null, 'GET', '/api/auth/invite/preview?token=never.issued.token'),
    genuine: async fx => done(await fx.call(null, 'GET', `/api/auth/invite/preview?token=${encodeURIComponent(await inviteToken(fx))}`)),
  },
  // After the preview: accepting spends the invite.
  'POST /api/auth/invite/accept': {
    refused: [400, 'Invite token is invalid or expired'],
    forged: fx => fx.call(null, 'POST', '/api/auth/invite/accept', { body: { token: 'never.issued.token', password: 'MoS2aAccept!2345' } }),
    genuine: async fx => done(await fx.call(null, 'POST', '/api/auth/invite/accept',
      { body: { token: await inviteToken(fx), password: 'MoS2aAccept!2345' } })),
  },
  'GET /api/elearning/media/playback': {
    refused: [401, 'invalid_token'],
    forged: fx => fx.call(null, 'GET', '/api/elearning/media/playback?token=never.issued'),
    // A verified ticket gets as far as looking for what it names, and there is no course content here.
    genuine: async (fx) => {
      const reply = await fx.call(null, 'GET', `/api/elearning/media/playback?token=${encodeURIComponent(await playbackTicket(fx))}`)
      return { reply, taken: ['not_found', 'assignment_unavailable'].includes(reply.data?.error) }
    },
  },
  'POST /api/auth/dingtalk/callback': dingtalk('POST /api/auth/dingtalk/callback', [400, 'Invalid or unknown state parameter']),
  'POST /api/auth/login/dingtalk/container': dingtalk('POST /api/auth/login/dingtalk/container', [401, 'invalid_auth_code']),
  ...Object.fromEntries(EMBED_ROWS.map(([method, path]) => [`${method} ${path}`, embed(method, path)])),
}

export const CREDENTIAL_CASES: Readonly<Record<string, CredentialCase>> = { ...TOKEN_CASES, ...FORM_CASES, ...TICKET_CASES }
