/** MO-S2a: how a fixture set's directory connection and its provider members are named. Both are derived from the set's marker. */

export const FIXTURE_APP_SUFFIX = '-app'

export const directoryAppBinding = (marker: string): { corpId: string; appKey: string; corpName: string; appName: string } => ({
  corpId: `${marker}-corp`, appKey: `${marker}${FIXTURE_APP_SUFFIX}`, corpName: `${marker}-corp-name`, appName: `${marker}-app-name`,
})

/** The provider's members of a set's connection: one for single intake, one for batch intake, one nobody takes in. */
export const directoryMemberIds = (marker: string): { intake: string; batch: string; extra: string } => ({
  intake: `${marker}-intake`, batch: `${marker}-batch`, extra: `${marker}-extra`,
})
