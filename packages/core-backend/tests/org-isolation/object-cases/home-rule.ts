/**
 * The one-home rule as MO-S3 will find it. Isolation cannot be enforced while `single_home` only watches, so the object
 * cases ask their questions with the rule enforcing. The migrations ship it watching, and the shared fixture leaves it so:
 * `MO_S3_SINGLE_HOME=shadow` runs the same cases that way, where a second membership still counts and only the
 * application's own organization filter is left.
 */
import type { MultiOrgFixture } from '../../helpers/multi-org-fixture'

export const ONE_HOME: 'enforcing' | 'shadow' = process.env.MO_S3_SINGLE_HOME === 'shadow' ? 'shadow' : 'enforcing'

export async function oneHomeMode(fx: MultiOrgFixture): Promise<string> {
  return (await fx.db.query(`SELECT mode FROM org_isolation_rules WHERE rule = 'single_home'`)).rows[0].mode as string
}
const setMode = async (fx: MultiOrgFixture, mode: 'enforcing' | 'shadow'): Promise<void> => {
  await fx.db.query(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test:mo-s3' WHERE rule = 'single_home'`, [mode])
}

/**
 * The moved person's home follows their membership (the fixture's move changes memberships only), and the rule is set as
 * this run says. Call after `moveMover`; the database refuses to enforce while anybody is a member outside their home.
 */
export async function settleHomes(fx: MultiOrgFixture): Promise<void> {
  await fx.db.query(`UPDATE user_home_org h SET org_id = o.org_id, set_by = 'test:mo-s3'
    FROM user_orgs o WHERE o.user_id = h.user_id AND h.user_id = $1 AND o.is_active AND o.org_id <> h.org_id`, [fx.users.moved])
  await setMode(fx, ONE_HOME)
}

/**
 * Makes what is left from before the rule, or from before a move: records of somebody who was then a member elsewhere.
 * The rule only watches while `run` does its work, and `run` has to end every membership it opened.
 */
export async function asHistory<T>(fx: MultiOrgFixture, run: () => Promise<T>): Promise<T> {
  if (await oneHomeMode(fx) === 'shadow') return run()
  await setMode(fx, 'shadow')
  try {
    return await run()
  } finally {
    await setMode(fx, 'enforcing')
  }
}
