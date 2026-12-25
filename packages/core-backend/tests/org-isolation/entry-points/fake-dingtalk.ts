/**
 * MO-S2a: the DingTalk directory the matrix's connections read. Without it a connection's sync, preview and intake
 * cannot succeed for anyone, so a refusal of another organization would prove nothing. Each application key of the
 * fixture (`<marker>-app`) sees three members of its own, whose names carry the marker.
 */
import { directoryMemberIds, FIXTURE_APP_SUFFIX } from './directory-names'

const markerOf = (accessToken: string): string | null => {
  const appKey = accessToken.replace(/^token:/, '')
  return appKey.endsWith(FIXTURE_APP_SUFFIX) ? appKey.slice(0, -FIXTURE_APP_SUFFIX.length) : null
}

const member = (userId: string) => ({
  userId,
  name: `${userId}-person`,
  unionId: `union-${userId}`,
  email: `${userId}@s2a.test`,
  departmentIds: ['1'],
  source: { active: true },
})

/** Replaces the client's network calls; everything else of the module stays real. */
export const fakeDingTalkClient = {
  fetchDingTalkAppAccessToken: async (config: { appKey: string }) => `token:${config.appKey}`,
  listDingTalkDepartments: async () => [],
  getDingTalkDepartmentDetail: async () => ({ deptManagerUserIdList: [] }),
  listDingTalkDepartmentUsers: async (accessToken: string) => {
    const marker = markerOf(accessToken)
    return { users: marker ? Object.values(directoryMemberIds(marker)).map(member) : [], nextCursor: null, hasMore: false }
  },
  getDingTalkUserDetail: async (_accessToken: string, userId: string) => member(userId),
}
