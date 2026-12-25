/** MO-S2a: how a fixture set's directory connection and its provider members are named. Both are derived from the set's marker. */

export const FIXTURE_APP_SUFFIX = '-app'

export const directoryAppBinding = (marker: string): { corpId: string; appKey: string; corpName: string; appName: string } => ({
  corpId: `${marker}-corp`, appKey: `${marker}${FIXTURE_APP_SUFFIX}`, corpName: `${marker}-corp-name`, appName: `${marker}-app-name`,
})

/** The one DingTalk identity that can sign in, and the two codes the stand-in provider takes for it. */
export const DINGTALK_LOGIN = Object.freeze({
  code: 's2a-issued-oauth-code',
  authCode: 's2a-issued-container-code',
  staffId: 's2a-dingtalk-staff',
  unionId: 'union-s2a-dingtalk-staff',
  openId: 'open-s2a-dingtalk-staff',
})

/** The provider's members of a set's connection: one for single intake, one for batch intake, one nobody takes in. */
export const directoryMemberIds = (marker: string): { intake: string; batch: string; extra: string } => ({
  intake: `${marker}-intake`, batch: `${marker}-batch`, extra: `${marker}-extra`,
})
