/**
 * MO-S2a: the DingTalk the matrix talks to. Without it a connection's sync, preview and intake cannot succeed for
 * anyone, so a refusal of another organization would prove nothing; and neither DingTalk sign-in could be shown to take
 * a genuine code. Each application key of the fixture (`<marker>-app`) sees three members of its own, whose names carry
 * the marker. Sign-in knows one identity and one code per route, and rejects every other code as DingTalk does.
 */
import { DINGTALK_LOGIN, directoryMemberIds, FIXTURE_APP_SUFFIX } from './directory-names'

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

/** The robot of a group. Its messages end here from the moment this is called; every other request goes on as before. */
export const ROBOT = 'https://oapi.dingtalk.com/robot/send?access_token=s2a'
export function answerForRobot(): () => void {
  const network = globalThis.fetch
  globalThis.fetch = async (input, init) => String(input).startsWith(ROBOT) ? Response.json({ errcode: 0, errmsg: 'ok' }) : network(input, init)
  return () => { globalThis.fetch = network }
}

/** Replaces the client's network calls; everything else of the module stays real. `rejected` is DingTalk's refusal. */
export const fakeDingTalkClient = (rejected: () => Error) => ({
  exchangeCodeForUserAccessToken: async (code: string) => {
    if (code !== DINGTALK_LOGIN.code) throw rejected()
    return { accessToken: 's2a-user-token', refreshToken: 's2a-refresh-token', expireIn: 600 }
  },
  fetchDingTalkCurrentUser: async () => ({ openId: DINGTALK_LOGIN.openId, unionId: DINGTALK_LOGIN.unionId, nick: 's2a dingtalk' }),
  getDingTalkUserInfoByAuthCode: async (_accessToken: string, authCode: string) => {
    if (authCode !== DINGTALK_LOGIN.authCode) throw rejected()
    return { userId: DINGTALK_LOGIN.staffId, unionId: DINGTALK_LOGIN.unionId }
  },
  fetchDingTalkAppAccessToken: async (config: { appKey: string }) => `token:${config.appKey}`,
  listDingTalkDepartments: async () => [],
  getDingTalkDepartmentDetail: async () => ({ deptManagerUserIdList: [] }),
  listDingTalkDepartmentUsers: async (accessToken: string) => {
    const marker = markerOf(accessToken)
    return { users: marker ? Object.values(directoryMemberIds(marker)).map(member) : [], nextCursor: null, hasMore: false }
  },
  getDingTalkUserDetail: async (_accessToken: string, userId: string) => member(userId),
})
