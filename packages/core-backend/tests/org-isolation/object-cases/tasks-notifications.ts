/**
 * MX-17: the caller's own notification endpoints and preferences. An endpoint is the caller's, on a connection of the
 * caller's organization, so there are two walls: whose it is and which organization's it is. Before each refused request
 * the caller is made the endpoint's user, so that only the organization is left.
 */
import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { sha256Hex } from '../../../src/notifications/witness'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import { creatorOf } from '../entry-points/sealed-writes'
import { rowsOf, type StateQuery } from '../entry-points/state'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'
import { orgOf, send, strangerOf } from './tasks'

const TOPIC = 'task_reminder'
const ENDPOINTS = '/api/me/notification-endpoints'
const PREFERENCES = '/api/me/notification-preferences'
/** Every provider-side id of these cases starts with this: what has been sent to one of them is on the list below. */
const ADDRESS = 'mo-s3-addressee-'
const AGENT_ID = '100001'
const zoneOf = (set: ObjectSet): string => (set === 'b' ? 'Asia/Tokyo' : 'Pacific/Auckland')

/** The connection of the set's organization. The moved person's set is `a`'s. */
const connectionOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.objects[set === 'b' ? 'b' : 'a'].ids.integration!

// ── DingTalk ────────────────────────────────────────────────────────────────────────────────────────────

const sent: string[] = []
/** The DingTalk these cases talk to: nothing leaves the machine, and what would have been sent is kept. */
export function answerForDingTalk(): () => void {
  const network = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!/^https:\/\/[a-z]+\.dingtalk\.com\//.test(url)) return network(input, init)
    if (url.includes('/gettoken')) return Response.json({ errcode: 0, access_token: 'mo-s3-token', expires_in: 7200 })
    sent.push(String(init?.body ?? ''))
    return Response.json({ errcode: 0, errmsg: 'ok', task_id: 1, request_id: 'mo-s3' })
  }
  return () => { globalThis.fetch = network }
}
const sentToOurs = (): number => sent.filter(body => body.includes(ADDRESS)).length

// ── Objects ─────────────────────────────────────────────────────────────────────────────────────────────

const links = new WeakMap<MultiOrgFixture, Map<string, Promise<void>>>()
/** The person's account in that connection's directory, linked to them: what an endpoint is made from. */
function link(fx: MultiOrgFixture, actor: ActorKey, connection: string): Promise<void> {
  const byName = links.get(fx) ?? new Map<string, Promise<void>>()
  links.set(fx, byName)
  const name = `${actor} ${connection}`
  const found = byName.get(name) ?? (async () => {
    const account = randomUUID()
    const external = `${ADDRESS}${actor}-${account.slice(0, 8)}`
    await fx.db.query(`INSERT INTO directory_accounts
        (id, integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
      VALUES ($1, $2, 'dingtalk', (SELECT corp_id FROM directory_integrations WHERE id = $3), $4, $5, $4, true)`,
    [account, connection, connection, external, `key-${account}`])
    await fx.db.query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status)
      VALUES ($1, $2, 'linked')`, [account, fx.users[actor]])
  })()
  byName.set(name, found)
  return found
}

/** The set creator's endpoint, made (or made active again) by themselves through the server. */
async function endpoint(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  const creator = creatorOf(set)
  const connection = connectionOf(fx, set)
  await link(fx, creator, connection)
  const data = await send(fx, creator, 'POST', ENDPOINTS, { connectionId: connection, proofKind: 'directory_link' })
  return data.endpoint.id as string
}

/** What a move out of the set's organization would leave the stranger: an endpoint there that is theirs. */
async function plantEndpoint(fx: MultiOrgFixture, set: ObjectSet, from: string): Promise<void> {
  const stranger = strangerOf(set)
  if (!stranger) return
  await link(fx, stranger, connectionOf(fx, set))
  await fx.db.query(`INSERT INTO user_notification_endpoints (org_id, user_id, connection_id, provider, address_kind,
      proof_kind, proof_id, proof_witness, address_witness, tenant_address_witness, bound_tenant, bound_app_scope, status)
    SELECT org_id, $2, connection_id, provider, address_kind, proof_kind, proof_id, proof_witness, address_witness,
      tenant_address_witness, bound_tenant, bound_app_scope, 'stale' FROM user_notification_endpoints WHERE id = $1
    ON CONFLICT DO NOTHING`, [from, fx.users[stranger]])
}

const revisionOf = async (fx: MultiOrgFixture, org: string, actor: ActorKey): Promise<number> =>
  Number((await fx.db.query('SELECT revision FROM user_notification_preferences WHERE org_id = $1 AND user_id = $2 AND topic = $3',
    [org, fx.users[actor], TOPIC])).rows[0]?.revision ?? 0)

/**
 * Makes the caller the user of the set creator's endpoint. Their own row on the same connection in that organization,
 * and what hangs on the endpoint (preferences, earlier test sends), are out of the way.
 */
async function asEndpointUser(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, id: string): Promise<() => Promise<void>> {
  const owner = fx.users[creatorOf(set)]
  const me = fx.users[actor]
  if (me === owner) return async () => {}
  const parked = `parked-${randomUUID()}`
  const own = (await fx.db.query(`UPDATE user_notification_endpoints SET user_id = $4
    WHERE user_id = $1 AND org_id = $2 AND connection_id = $3 RETURNING id`,
  [me, orgOf(fx, set), connectionOf(fx, set), parked])).rows as Array<{ id: string }>
  await fx.db.query('DELETE FROM user_notification_preferences WHERE primary_endpoint_id = $1 OR fallback_endpoint_id = $1', [id])
  await fx.db.query('DELETE FROM notification_test_sends WHERE endpoint_id = $1', [id])
  const give = async (which: string[], user: string): Promise<void> => {
    await fx.db.query('UPDATE user_notification_endpoints SET user_id = $2 WHERE id = ANY($1::uuid[])', [which, user])
  }
  await give([id], me)
  return async () => {
    await give([id], owner)
    await give(own.map(row => row.id), me)
  }
}

/** The connection may send test messages: the capability is on and its credentials have been verified by a send. */
async function readyToSend(fx: MultiOrgFixture, connection: string): Promise<void> {
  await fx.db.query(`UPDATE directory_integrations SET config = config || jsonb_build_object('workNotificationAgentId', $2::text)
    WHERE id = $1`, [connection, AGENT_ID])
  await fx.db.query(`INSERT INTO directory_integration_capabilities
      (integration_id, bound_provider, bound_org_id, notification_enabled, notification_bound_tenant,
       notification_bound_app_scope, revision, created_by, updated_by)
    SELECT id, provider, org_id, true, corp_id, config->>'appKey', 1, 'test:mo-s3', 'test:mo-s3'
      FROM directory_integrations WHERE id = $1
    ON CONFLICT (integration_id) DO UPDATE SET notification_enabled = true,
      notification_bound_tenant = EXCLUDED.notification_bound_tenant,
      notification_bound_app_scope = EXCLUDED.notification_bound_app_scope`, [connection])
  const row = (await fx.db.query('SELECT corp_id, config FROM directory_integrations WHERE id = $1', [connection]))
    .rows[0] as { corp_id: string; config: { appKey: string; appSecret: string } }
  const fingerprint = sha256Hex('mx.notif.tuple.v1', {
    provider: 'dingtalk', appKey: row.config.appKey, agentId: AGENT_ID, baseUrl: 'https://oapi.dingtalk.com',
    secret: row.config.appSecret,
  })
  await fx.db.query(`INSERT INTO notification_connection_verifications
      (connection_id, provider, reached_level, tuple_fingerprint, bound_tenant, bound_app_scope, verified_by, verified_at)
    VALUES ($1, 'dingtalk', 'send', $2, $3, $4, 'test:mo-s3', now())
    ON CONFLICT (connection_id) DO UPDATE SET tuple_fingerprint = $2, verified_at = now(), invalidated_at = NULL`,
  [connection, fingerprint, row.corp_id, row.config.appKey])
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────────────

const fixed = (url: string): ObjectRead['url'] => () => ({ url, byId: false })

const NOTIFICATION_READS: Record<string, ObjectRead> = {
  'GET /api/me/notification-endpoints': {
    url: fixed(ENDPOINTS),
    objects: async (fx, set) => {
      const id = await endpoint(fx, set)
      await plantEndpoint(fx, set, id)
      return { connection: connectionOf(fx, set) }
    },
    // Endpoints and candidates both name their connection.
    shows: (reply, objects) => reply.text.includes(objects.ids.connection!),
  },
  'GET /api/me/notification-preferences': {
    url: fixed(PREFERENCES),
    objects: async (fx, set) => {
      const creator = creatorOf(set)
      const quietHours = { start: '22:00', end: '07:00', timeZone: zoneOf(set) }
      await send(fx, creator, 'PATCH', PREFERENCES,
        { topic: TOPIC, expectedRevision: await revisionOf(fx, orgOf(fx, set), creator), quietHours })
      const stranger = strangerOf(set)
      if (stranger) {
        await fx.db.query(`INSERT INTO user_notification_preferences
            (org_id, user_id, topic, quiet_start, quiet_end, quiet_timezone, updated_by)
          VALUES ($1, $2, $3, '22:00', '07:00', $4, $2) ON CONFLICT (org_id, user_id, topic) DO NOTHING`,
        [orgOf(fx, set), fx.users[stranger], TOPIC, zoneOf(set)])
      }
      return { shown: `"timeZone":"${zoneOf(set)}"` }
    },
    shows: (reply, objects) => reply.text.includes(objects.ids.shown!),
  },
}

// ── Writes ──────────────────────────────────────────────────────────────────────────────────────────────

const endpointRow = rowsOf('user_notification_endpoints', 'id', 'endpoint')

/** These bodies are closed lists: an organization named in one is refused as an unknown field, before anything. */
const orOrganizationNamedInBody = (refused: NonNullable<ObjectWrite['refusedAs']>): ObjectWrite['refusedAs'] => reply =>
  refused(reply) || (reply.status === 422 && reply.data?.error?.code === 'INVALID_REQUEST'
    && (reply.data.error.fields as string[]).some(field => field === 'orgId' || field === 'tenantId'))

const onEndpoint = (write: Pick<ObjectWrite, 'shows' | 'url'> & Partial<ObjectWrite>): ObjectWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  objects: async (fx, set) => ({ endpoint: await endpoint(fx, set) }),
  state: endpointRow,
  seat: (fx, actor, set, _body, objects) => asEndpointUser(fx, actor, set, objects.ids.endpoint!),
  ...write,
})

const endpointRevoked = onEndpoint({
  url: (_fx, _set, objects) => ({ url: `${ENDPOINTS}/${objects.ids.endpoint}`, byId: true }),
  shows: rows => rows.some(row => row.status === 'revoked'),
  rank: 3,
})

const byConnection: StateQuery = objects =>
  [['SELECT to_jsonb(t) AS row FROM user_notification_endpoints t WHERE t.connection_id::text = $1', objects.ids.connection]]

const NOTIFICATION_WRITES: Record<string, ObjectWrite> = {
  'POST /api/me/notification-endpoints': {
    owner: 'aMember',
    // Each caller has an account in the directory they reach for, so the account is no reason to refuse them.
    objects: async (fx, set) => {
      const connection = connectionOf(fx, set)
      const stranger = strangerOf(set)
      if (stranger) await link(fx, stranger, connection)
      await link(fx, creatorOf(set), connection)
      return { connection }
    },
    url: () => ({ url: ENDPOINTS, byId: false }),
    state: byConnection,
    body: async (fx, _set, objects, actor) => {
      // The owner's endpoint of an earlier case is taken back first, so that the control has something to make.
      if (actor === 'aMember') {
        const held = (await fx.db.query(`SELECT id FROM user_notification_endpoints
          WHERE connection_id = $1 AND user_id = $2 AND status = 'active'`, [objects.ids.connection, fx.users.aMember])).rows
        for (const row of held) await send(fx, 'aMember', 'DELETE', `${ENDPOINTS}/${row.id}`)
      }
      return { connectionId: objects.ids.connection, proofKind: 'directory_link' }
    },
    refusedAs: orOrganizationNamedInBody(reply => reply.status === 409 && reply.data?.error?.code === 'PROOF_NOT_FOUND'),
    shows: (rows, _sent, fx) => rows.some(row => row.user_id === fx.users.aMember && row.status === 'active'),
    rank: 0,
  },
  'POST /api/me/notification-endpoints/:id/test': onEndpoint({
    url: (_fx, _set, objects) => ({ url: `${ENDPOINTS}/${objects.ids.endpoint}/test`, byId: true }),
    objects: async (fx, set) => {
      const id = await endpoint(fx, set)
      if (set === 'a') await readyToSend(fx, connectionOf(fx, set))
      return { endpoint: id }
    },
    state: rowsOf('notification_test_sends', 'endpoint_id', 'endpoint'),
    seat: async (fx, actor, set, _body, objects) => {
      const undo = await asEndpointUser(fx, actor, set, objects.ids.endpoint!)
      const before = sentToOurs()
      return async () => {
        await undo()
        expect(sentToOurs(), 'a refused test send reached the provider').toBe(before)
      }
    },
    body: () => ({ confirm: true, idempotencyKey: `mo-s3-${randomUUID().slice(0, 13)}` }),
    refusedAs: orOrganizationNamedInBody(reply => reply.status === 404 && reply.data?.error?.code === 'NOT_FOUND'),
    refusal: undefined,
    // The owner's request is taken as far as the provider and leaves its record. How the provider call ends is not
    // this row's question: on this base the strict send guard is still missing the organization (see the report).
    shows: rows => rows.length > 0,
    rank: 1,
  }),
  'PATCH /api/me/notification-preferences': onEndpoint({
    url: () => ({ url: PREFERENCES, byId: false }),
    objects: async (fx, set) => ({ endpoint: await endpoint(fx, set), orgRow: orgOf(fx, set) }),
    // Nothing of the set's organization moves, and nothing anywhere comes to point at its endpoint.
    state: objects => [
      ['SELECT to_jsonb(t) AS row FROM user_notification_preferences t WHERE t.org_id = $1', objects.ids.orgRow],
      ['SELECT to_jsonb(t) AS row FROM user_notification_preferences t WHERE t.primary_endpoint_id::text = $1', objects.ids.endpoint],
    ],
    body: async (fx, _set, objects, actor) => ({
      topic: TOPIC,
      // The revision of the caller's own row, in the organization their session is in.
      expectedRevision: await revisionOf(fx, ['bMember', 'bAdmin', 'moved'].includes(actor) ? fx.orgs.b : fx.orgs.a, actor),
      primaryEndpointId: objects.ids.endpoint,
    }),
    refusal: undefined,
    refusedAs: orOrganizationNamedInBody(reply => reply.status === 409 && reply.data?.error?.code === 'ENDPOINT_NOT_USABLE'
      && reply.data.error.reason === 'endpoint_not_found'),
    shows: (rows, sent, fx) => rows.some(row => row.user_id === fx.users.aMember
      && row.primary_endpoint_id === sent.primaryEndpointId),
    rank: 2,
  }),
  'DELETE /api/me/notification-endpoints/:id': endpointRevoked,
  'OVERRIDE DELETE /api/me/notification-endpoints/:id': endpointRevoked,
}

export const NOTIFICATION_CASES: ObjectCases = { reads: NOTIFICATION_READS, writes: NOTIFICATION_WRITES }
