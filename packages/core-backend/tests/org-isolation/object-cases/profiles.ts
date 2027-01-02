/** MX-10: the organization's profile and logo, and the employee directory with its phone settings. */
import { LOGO_JPEG, LOGO_PNG } from '../../fixtures/org-profile-logo'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'

const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)
const otherOrgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.a : fx.orgs.b)
/** A member of the set's organization, as its directory lists them. */
const personOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.users[set === 'b' ? 'bMember' : 'aMember']
const column = async (fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<unknown> =>
  Object.values((await fx.db.query(sql, params)).rows[0] ?? {})[0]

/** Carries the marker of the set whose organization it is: the moved person's set is `a`'s organization. */
const profileName = (fx: MultiOrgFixture, set: ObjectSet): string => `${fx.objects[set === 'b' ? 'b' : 'a'].marker}-profile`

async function putProfile(fx: MultiOrgFixture, set: ObjectSet): Promise<void> {
  await fx.db.query(`INSERT INTO org_profiles (org_id, name, short_name, version, updated_by) VALUES ($1, $2, NULL, 1, $3)
    ON CONFLICT (org_id) DO UPDATE SET name = EXCLUDED.name`, [orgOf(fx, set), profileName(fx, set), fx.users[set === 'b' ? 'bAdmin' : 'aAdmin']])
}
async function putLogo(fx: MultiOrgFixture, set: ObjectSet): Promise<void> {
  await putProfile(fx, set)
  const bytes = Buffer.from(LOGO_PNG, 'base64')
  await fx.db.query(`INSERT INTO org_profile_logos (org_id, content_type, bytes, sha256, width, height, updated_by)
    VALUES ($1, 'image/png', $2, encode(sha256($2), 'hex'), 16, 16, $3) ON CONFLICT (org_id) DO NOTHING`,
  [orgOf(fx, set), bytes, fx.users[set === 'b' ? 'bAdmin' : 'aAdmin']])
}
const versionOf = async (fx: MultiOrgFixture, set: ObjectSet): Promise<number> =>
  Number(await column(fx, 'SELECT version FROM org_profiles WHERE org_id = $1', [orgOf(fx, set)]) ?? 0)

const shown: ObjectRead['shows'] = (reply, objects) => reply.text.includes(objects.ids.shown!)
/** These routes refuse any query they do not know: the organization can only be named in a header. */
const headersOnly = (url: string): ObjectRead['url'] => () => ({ url, byId: false, closedQuery: true })
/** The administrator routes: a member is turned away for being no administrator, which says nothing about the organization. */
const ADMINS_ONLY: Partial<ObjectRead> = { leaks: ['b', 'injected', 'admin'], actors: { b: 'bAdmin', injected: 'bAdmin' } }
const ownProfile = { table: 'SELECT to_jsonb(t) AS row FROM org_profiles t WHERE t.org_id = $1' }
const ownLogo = 'SELECT to_jsonb(t) - \'bytes\' AS row FROM org_profile_logos t WHERE t.org_id = $1'
const orgIds = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => ({ orgRow: orgOf(fx, set) })

/** A write on the caller's own organization: the other one can only be named beside it. */
const onOwnProfile = (write: Partial<ObjectWrite> & Pick<ObjectWrite, 'state' | 'shows' | 'body' | 'url'>): ObjectWrite => ({
  names: 'nothing', owner: 'aAdmin', objects: orgIds, actors: { b: 'bAdmin' }, leaks: ['b', 'admin'], ...write,
})

const logoUpload = onOwnProfile({
  url: () => ({ url: '/api/admin/org-profile/logo', byId: false }),
  state: objects => [[ownLogo, objects.ids.orgRow]],
  prepare: putProfile,
  // A picture of its own for each side, so that the control's upload is a change after anything another side did.
  body: async (fx, set) => ({ base64: set === 'a' ? LOGO_PNG : LOGO_JPEG, expectedVersion: await versionOf(fx, set) }),
  shows: (rows, sent) => rows.some(row => row.content_type === (sent.base64 === LOGO_PNG ? 'image/png' : 'image/jpeg')),
})

const logoRemoval = (rank: number): ObjectWrite => onOwnProfile({
  url: () => ({ url: '/api/admin/org-profile/logo', byId: false }),
  rank,
  state: objects => [[ownLogo, objects.ids.orgRow]],
  prepare: putLogo,
  body: async (fx, set) => ({ expectedVersion: await versionOf(fx, set) }),
  // The administrator of `a` removes their own logo while being asked about `b`'s: it is put back for the control.
  seat: async (fx, actor) => async () => { if (actor === 'aAdmin') await putLogo(fx, 'a') },
  shows: rows => rows.length === 0,
})

const workEmail = (set: ObjectSet): string => `s3-${set}@example.test`
const phoneNumber = (set: ObjectSet): string => (set === 'a' ? '5550100101' : '5550100102')
const contactState: ObjectWrite['state'] = objects =>
  [['SELECT to_jsonb(t) AS row FROM directory_member_contacts t WHERE t.user_id = $1', objects.ids.person]]
const person = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => ({ person: personOf(fx, set) })

/**
 * The member once belonged to the organization that now asks about them: an ended membership there. The contact tables
 * only ask for a membership row, active or not, so the database would take a card for them in that organization: what
 * keeps the asker out is the application's own test for an active member of their organization.
 */
const formerlyTheAskers = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, false) ON CONFLICT DO NOTHING',
    [personOf(fx, set), otherOrgOf(fx, set)])
  return person(fx, set)
}

/** A card of the member, with a viewer of their own organization named on it: only a read of that card can show it. */
const viewerOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.users[set === 'b' ? 'bAdmin' : 'aAdmin']
const cardFor = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  // A card with a rule and no policy row is answered 503 for the whole organization.
  await fx.db.query(`INSERT INTO directory_phone_policies (org_id, version, default_level) VALUES ($1, 1, 'hidden')
    ON CONFLICT (org_id) DO NOTHING`, [orgOf(fx, set)])
  await fx.db.query(`INSERT INTO directory_member_contacts (org_id, user_id, phone_rule) VALUES ($1, $2, $3::jsonb)
    ON CONFLICT (user_id, org_id) DO UPDATE SET phone_rule = EXCLUDED.phone_rule`,
  [orgOf(fx, set), personOf(fx, set), JSON.stringify({ other: 'masked', viewers: [{ id: viewerOf(fx, set), level: 'full' }] })])
  return { ...await formerlyTheAskers(fx, set), shown: `"id":"${viewerOf(fx, set)}"` }
}

/** A write naming a member: someone else's member is nobody's. */
const onMember = (write: Partial<ObjectWrite> & Pick<ObjectWrite, 'url' | 'body'>): ObjectWrite => ({
  state: contactState, owner: 'aAdmin', objects: formerlyTheAskers, actors: { b: 'bAdmin' }, leaks: ['b', 'admin'],
  refusedAs: reply => reply.status === 404 && (reply.code ?? reply.data?.error) === 'MEMBER_NOT_FOUND',
  ...write,
})

const ruleFor = (set: ObjectSet, personId: string, version: number): Record<string, unknown> =>
  ({ version, memberId: personId, rule: { other: 'masked', viewers: [] }, phone: phoneNumber(set) })
const policyVersion = async (fx: MultiOrgFixture, set: ObjectSet): Promise<number> =>
  Number(await column(fx, 'SELECT version FROM directory_phone_policies WHERE org_id = $1', [orgOf(fx, set)]) ?? 0)

export const PROFILE_CASES: ObjectCases = {
  reads: {
    'GET /api/org-profiles/mine': {
      url: headersOnly('/api/org-profiles/mine'),
      objects: async (fx, set) => ({ shown: profileName(fx, set) }),
      prepare: putProfile,
      shows: shown,
    },
    'GET /api/admin/org-profile': {
      url: headersOnly('/api/admin/org-profile'),
      objects: async (fx, set) => ({ shown: profileName(fx, set) }),
      prepare: putProfile,
      shows: shown,
      ...ADMINS_ONLY,
    },
    'GET /api/employee-directory': {
      url: headersOnly('/api/employee-directory'),
      objects: async (fx, set) => ({ shown: `"id":"${personOf(fx, set)}"` }),
      shows: shown,
    },
    'GET /api/employee-directory/phone-settings': {
      url: (_fx, _set, objects) => ({ url: `/api/employee-directory/phone-settings?memberId=${objects.ids.person}`, byId: true, closedQuery: true }),
      objects: cardFor,
      shows: shown,
      ...ADMINS_ONLY,
    },
  },
  writes: {
    'PUT /api/admin/org-profile': onOwnProfile({
      url: () => ({ url: '/api/admin/org-profile', byId: false }),
      state: objects => [[ownProfile.table, objects.ids.orgRow]],
      prepare: putProfile,
      body: async (fx, set) => ({ name: `renamed-${set}`, shortName: null, expectedVersion: await versionOf(fx, set) }),
      shows: (rows, sent) => rows.some(row => row.name === sent.name),
    }),
    'PUT /api/admin/org-profile/logo': logoUpload,
    'DELETE /api/admin/org-profile/logo': logoRemoval(8),
    'OVERRIDE DELETE /api/admin/org-profile/logo': logoRemoval(9),
    'PUT /api/employee-directory/:id/work-email': onMember({
      url: (_fx, _set, objects) => ({ url: `/api/employee-directory/${objects.ids.person}/work-email`, byId: true }),
      strictInput: { query: 'INVALID_WORK_EMAIL', body: 'INVALID_WORK_EMAIL' },
      body: async (fx, set) => ({
        workEmail: workEmail(set),
        expected: await column(fx, 'SELECT work_email FROM directory_member_contacts WHERE user_id = $1 AND org_id = $2',
          [personOf(fx, set), orgOf(fx, set)]) ?? null,
      }),
      shows: (rows, sent) => rows.some(row => row.work_email === sent.workEmail),
    }),
    'POST /api/employee-directory/phone-settings/preview': onMember({
      url: () => ({ url: '/api/employee-directory/phone-settings/preview', byId: false }),
      strictInput: { query: 'INVALID_PHONE_SETTINGS', body: 'INVALID_PHONE_SETTINGS' },
      body: async (fx, set, objects) => ruleFor(set, objects.ids.person!, await policyVersion(fx, set)),
      // A preview stores nothing: what only the owner gets is the receipt that a save would take.
      answers: () => '"proof"',
    }),
    'PUT /api/employee-directory/phone-settings': onMember({
      url: () => ({ url: '/api/employee-directory/phone-settings', byId: false }),
      strictInput: { query: 'INVALID_PHONE_SETTINGS', body: 'INVALID_PHONE_SETTINGS' },
      // The owner saves what they previewed. Nobody else can preview it, so theirs carries a receipt of the right shape:
      // the member is looked at before the receipt is.
      body: async (fx, set, objects, actor: ActorKey) => {
        const edit = ruleFor(set, objects.ids.person!, await policyVersion(fx, set))
        const preview = await fx.call(actor, 'POST', '/api/employee-directory/phone-settings/preview', { body: edit })
        return { ...edit, proof: preview.data?.data?.proof ?? '0'.repeat(64) }
      },
      shows: (rows, sent) => rows.some(row => row.directory_phone === sent.phone),
    }),
  },
}
