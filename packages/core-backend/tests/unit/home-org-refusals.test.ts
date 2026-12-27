/**
 * MO-A3a: every database refusal of the home organization commands maps to its own status and code by constraint name;
 * anything else is passed through untouched (the route answers its fixed 500).
 */
import { describe, expect, it } from 'vitest'
import { asHomeOrgRefusal, HomeOrgCommandError } from '../../src/org/home-org'
import { IsolationRuleChangedError, IsolationRuleMissingError } from '../../src/org/isolation-rules'

const EXPECTED: ReadonlyArray<readonly [string, number, string]> = [
  ['uho_active_membership', 409, 'HOME_ORG_ACTIVE_MEMBERSHIP'],
  ['uho_grants_remain', 409, 'HOME_ORG_GRANTS_REMAIN'],
  ['org_not_registered', 422, 'ORG_NOT_REGISTERED'],
  ['user_home_org_org_fk', 422, 'ORG_NOT_REGISTERED'],
  ['org_closed', 409, 'ORG_CLOSED'],
  ['oir_home_dual_member', 409, 'SINGLE_HOME_DUAL_MEMBER'],
  ['oir_home_mismatch', 409, 'SINGLE_HOME_MISMATCH'],
  ['oir_home_multi_needs_per_org', 409, 'SINGLE_HOME_MULTI_NEEDS_PER_ORG'],
  ['oir_isolation_depends', 409, 'SINGLE_HOME_ISOLATION_DEPENDS'],
  ['oir_latched', 409, 'SINGLE_HOME_LATCHED'],
  ['oir_one_way', 409, 'SINGLE_HOME_ONE_WAY'],
]

const answerOf = (error: unknown) => {
  const mapped = asHomeOrgRefusal(error)
  return mapped instanceof HomeOrgCommandError ? [mapped.status, mapped.code] : mapped
}

describe('home organization refusals', () => {
  it.each(EXPECTED)('%s', (constraint, status, code) => {
    expect(answerOf({ constraint, message: 'database text that must not be shown' })).toEqual([status, code])
    expect((asHomeOrgRefusal({ constraint }) as HomeOrgCommandError).message).not.toContain('database text')
  })

  it('maps the two switch errors', () => {
    expect(answerOf(new IsolationRuleMissingError())).toEqual([503, 'SINGLE_HOME_RULE_MISSING'])
    expect(answerOf(new IsolationRuleChangedError(3))).toEqual([409, 'SINGLE_HOME_REVISION_CHANGED'])
  })

  it('passes anything else through, a property of Object included', () => {
    for (const error of [new Error('other'), { constraint: 'unknown_constraint' }, { constraint: 'toString' }, null]) {
      expect(answerOf(error)).toBe(error)
    }
  })
})
