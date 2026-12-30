import { expect } from 'vitest'
import type { ActorKey, MultiOrgFixture, OrgKey, Reply } from '../../helpers/multi-org-fixture'
import { publishTrainingCourse } from './onboarding-course'
import { callWithOrg, NAMINGS } from './probes'

export const ONBOARDING_TIMER = 'timer plugins/plugin-elearning/lib/onboarding-runtime.cjs startOnboardingRuntime setInterval((function))'
const root = '/api/elearning/onboarding'
const sides = ['a', 'b'] as const
const admin = { a: 'aAdmin', b: 'bAdmin' } as const
const member = { a: 'aMember', b: 'bMember' } as const

async function installLearning({ db }: MultiOrgFixture, org: string) {
  await db.query(`INSERT INTO platform_app_instances(tenant_id,workspace_id,app_id,plugin_id,project_id,status,config_json)
    VALUES ($1,$1,'elearning','plugin-elearning',$1,'active','{"notificationsEnabled":false}')
    ON CONFLICT (workspace_id,app_id,instance_key) DO UPDATE SET status='active',config_json=excluded.config_json`, [org])
}

/** Publish before the move. A's courses are the mover's own work. Each mutation gets a distinct target. */
export async function publishOnboardingTargets(fx: MultiOrgFixture) {
  const { db } = fx
  await db.query("INSERT INTO permissions(code,name) VALUES ('elearning:admin','elearning:admin') ON CONFLICT DO NOTHING")
  await db.query("INSERT INTO roles(id,name) VALUES ('s2a_training','s2a_training')")
  await db.query("INSERT INTO role_permissions(role_id,permission_code) VALUES ('s2a_training','elearning:admin')")
  for (const side of sides) await installLearning(fx, fx.orgs[side])
  const client = await db.connect()
  async function publish(side: OrgKey) {
    const author = side === 'a' ? fx.users.moved : fx.users.bAdmin
    const course = (kind: string) => publishTrainingCourse(client, fx.orgs[side], author, `training-${side}-${kind}`)
    return {
      report: await course('report'), preview: await course('preview'), create: await course('create'),
      state: await course('state'), run: await course('run'),
    }
  }
  let targets: { a: Awaited<ReturnType<typeof publish>>; b: Awaited<ReturnType<typeof publish>> }
  try {
    await client.query('BEGIN')
    targets = { a: await publish('a'), b: await publish('b') }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  // Prove the original author can see the A courses before moving. Restore the common fixture's role set.
  await db.query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'s2a_training')", [fx.users.moved])
  try {
    const reply = await fx.call('moved', 'GET', root)
    expect(reply.status).toBe(200)
    for (const id of Object.values(targets.a)) {
      expect(reply.data.courses).toContainEqual(expect.objectContaining({ courseVersionId: id }))
    }
    return targets
  } finally {
    await db.query("DELETE FROM user_roles WHERE user_id=$1 AND role_id='s2a_training'", [fx.users.moved])
  }
}

type Targets = Awaited<ReturnType<typeof publishOnboardingTargets>>
const department = (side: OrgKey) => `s2a-training-${side}`
const rule = (courseVersionId: string, hireFrom: string) => ({ courseVersionId, hireFrom, dueDays: 7 })

/** Last in the scratch matrix. Both B callers also have the same training rights as A's administrator. */
export async function prepareOnboarding(fx: MultiOrgFixture, targets: Targets) {
  const { db } = fx
  await db.query("INSERT INTO user_roles(user_id,role_id) VALUES ($1,'s2a_training'),($2,'s2a_training')",
    [fx.users.bMember, fx.users.moved])
  const today: string = (await db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day")).rows[0].day
  for (const side of sides) {
    const org = fx.orgs[side]
    await db.query(`INSERT INTO elearning_credit_rules(org_id,id,version,behavior,points,daily_cap,time_zone,status)
      VALUES ($1,'training-pass',1,'pass_exam',10,10,'Asia/Shanghai','active') ON CONFLICT DO NOTHING`, [org])
    await db.query('UPDATE users SET hire_date=$1, department=$2 WHERE id=$3', [today, department(side), fx.users[member[side]]])
    const { report, state, run } = targets[side]
    for (const version of [report, state, run]) {
      expect(await fx.call(admin[side], 'POST', root, { body: rule(version, today) })).toMatchObject({ status: 200, data: { ok: true } })
    }
    expect(await fx.call(admin[side], 'POST', `${root}/${report}/run`, { body: {} }))
      .toMatchObject({ status: 200, data: { assignedCount: 1 } })
  }
  // A generic permissions refusal would not prove the original author is now scoped to B.
  for (const actor of ['bMember', 'moved'] as const) {
    expect(await fx.call(actor, 'GET', `${root}/${targets.b.report}/records`))
      .toMatchObject({ status: 200, data: { rows: [{ learnerName: fx.users.bMember }] } })
  }
  return { fx, targets, today }
}

type Context = Awaited<ReturnType<typeof prepareOnboarding>>
type Check = (ctx: Context, key: string) => Promise<void>
type Request = { url: string; body?: object }
type Target = (side: OrgKey) => Request

/** Include each tenant selector separately, so one rejected field cannot hide a different accepted one. */
async function crossOrg(
  ctx: Context, key: string, target: Target, check: (reply: Reply, side: OrgKey) => void,
  unchanged?: () => Promise<void>,
) {
  const { fx } = ctx
  async function ask(actor: ActorKey, side: OrgKey) {
    const { url, body } = target(side)
    const method = body ? 'POST' : 'GET'
    const pattern = Object.values(ctx.targets[side]).reduce((path, id) => path.replace(id, ':version'), url)
    expect(`${method} ${pattern}`).toBe(key)
    check(await fx.call(actor, method, url, { body }), side)
    await unchanged?.()
    if (actor !== 'bMember') return
    for (const naming of NAMINGS) {
      if (method === 'GET' && naming[0] === 'body') continue
      const reply = await callWithOrg(fx, actor, method, { url, headers: {}, body }, naming)
      await unchanged?.()
      if (naming[0] !== 'headers' && (method === 'POST' || url !== root)) {
        expect(reply).toMatchObject({ status: 400, data: { error: 'invalid_input' } })
      } else check(reply, side)
    }
  }
  await ask('bMember', 'a')
  await ask('aAdmin', 'b')
  await ask('moved', 'a')
}

function read(suffix: '' | 'records' | 'summary'): Check {
  return async (ctx, key) => {
    const { fx, targets } = ctx
    const target: Target = side => ({ url: suffix ? `${root}/${targets[side].report}/${suffix}` : root })
    const verify = (reply: Reply, side: OrgKey, own: boolean) => {
      expect(reply.status).toBe(200)
      if (!own) {
        expect(reply.text).not.toContain(department(side))
        expect(reply.text).not.toContain(fx.users[member[side]])
      }
      if (suffix === 'records') {
        expect(reply.data).toMatchObject({ rows: own ? [{ learnerName: fx.users[member[side]] }] : [], hasMore: false })
      } else if (suffix === 'summary') {
        expect(reply.data).toMatchObject({ total: { assigned: own ? 1 : 0 },
          departments: own ? [{ department: department(side), assigned: 1 }] : [] })
      } else {
        const visible = own ? side : side === 'a' ? 'b' : 'a'
        const hidden = visible === 'a' ? 'b' : 'a'
        expect(reply.data.rules).toContainEqual(expect.objectContaining({ courseVersionId: targets[visible].report }))
        expect(reply.data.courses).toContainEqual(expect.objectContaining({ courseVersionId: targets[visible].preview }))
        for (const version of Object.values(targets[hidden])) expect(reply.text).not.toContain(version)
        expect(reply.data.options.departments).toContain(department(visible))
        expect(reply.data.options.departments).not.toContain(department(hidden))
      }
    }
    for (const side of sides) verify(await fx.call(admin[side], 'GET', target(side).url), side, true)
    await crossOrg(ctx, key, target, (reply, side) => verify(reply, side, false))
  }
}

type Action = 'preview' | 'create' | 'state' | 'run' | 'work-type'
function write(action: Action): Check {
  return async (ctx, key) => {
    const { fx, targets, today } = ctx
    const target: Target = side => {
      if (action === 'work-type') return { url: root + '/work-type', body: { userId: fx.users[member[side]], workType: 'Technician' } }
      const version = targets[side][action]
      if (action === 'preview' || action === 'create') {
        return { url: action === 'create' ? root : root + '/preview', body: rule(version, today) }
      }
      return { url: `${root}/${version}/${action}`, body: action === 'state' ? { enabled: false } : {} }
    }
    // Compare persisted state in both organizations, not just response codes.
    const state = async () => (await fx.db.query(`SELECT
      (SELECT jsonb_agg(r ORDER BY course_version_id) FROM elearning_onboarding_rules r) AS rules,
      (SELECT jsonb_agg(p ORDER BY org_id,user_id) FROM elearning_onboarding_profiles p) AS profiles,
      (SELECT jsonb_agg(b ORDER BY assignment_id) FROM elearning_onboarding_batches b) AS batches,
      (SELECT jsonb_agg(a ORDER BY id) FROM elearning_assignments a) AS assignments,
      (SELECT jsonb_agg(m ORDER BY id) FROM elearning_assignment_members m) AS members,
      (SELECT jsonb_agg(n ORDER BY id) FROM meta_record_subscription_notifications n) AS inbox`)).rows[0]
    const before = await state()
    const error = action === 'work-type' ? 'not_found' : action === 'preview' || action === 'create' ? 'course_unavailable' : 'conflict'
    const unchanged = async () => { expect(await state()).toEqual(before) }
    await crossOrg(ctx, key, target, reply => {
      expect(reply).toMatchObject({ status: action === 'work-type' ? 404 : 409, data: { error } })
    }, unchanged)
    for (const side of sides) {
      const { url, body } = target(side)
      const prior = await state()
      const answer = await fx.call(admin[side], 'POST', url, { body })
      expect(answer.status).toBe(200)
      if (action !== 'preview') expect(await state()).not.toEqual(prior)
      const org = fx.orgs[side]
      const user = fx.users[member[side]]
      if (action === 'preview') {
        expect(answer.data.eligibleCount).toBe(1)
        const foreign = await fx.call(admin[side], 'POST', url, {
          body: { ...body, department: department(side === 'a' ? 'b' : 'a') },
        })
        expect(foreign).toMatchObject({ status: 200, data: { eligibleCount: 0 } })
        await unchanged()
      } else if (action === 'work-type') {
        expect((await fx.db.query('SELECT org_id,work_type FROM elearning_onboarding_profiles WHERE user_id=$1', [user])).rows)
          .toEqual([{ org_id: org, work_type: 'Technician' }])
      } else if (action === 'run') {
        expect(answer.data.assignedCount).toBe(1)
        expect((await fx.db.query(`SELECT m.org_id,m.user_id FROM elearning_assignment_members m
          JOIN elearning_onboarding_batches b USING(org_id,assignment_id,course_version_id)
          WHERE b.course_version_id=$1`, [targets[side].run])).rows).toEqual([{ org_id: org, user_id: user }])
      } else {
        expect((await fx.db.query('SELECT org_id,owner_id,enabled FROM elearning_onboarding_rules WHERE course_version_id=$1',
          [targets[side][action]])).rows).toEqual([{ org_id: org, owner_id: fx.users[admin[side]], enabled: action === 'create' }])
      }
    }
  }
}

export const ONBOARDING_HTTP_CASES: Readonly<Record<string, Check>> = {
  'GET /api/elearning/onboarding': read(''),
  'GET /api/elearning/onboarding/:version/records': read('records'),
  'GET /api/elearning/onboarding/:version/summary': read('summary'),
  'POST /api/elearning/onboarding/preview': write('preview'),
  'POST /api/elearning/onboarding': write('create'),
  'POST /api/elearning/onboarding/:version/state': write('state'),
  'POST /api/elearning/onboarding/:version/run': write('run'),
  'POST /api/elearning/onboarding/work-type': write('work-type'),
}
