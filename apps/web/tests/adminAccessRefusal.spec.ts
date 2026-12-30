import { describe, expect, it } from 'vitest'
import { adminAccessRefusalMessage } from '../src/utils/adminAccessRefusal'

const ENGLISH_MESSAGE = 'The server refused this admin change'

const REFUSAL_COPY: ReadonlyArray<readonly [string, string]> = [
  ['USER_ACCESS_BUSY', '相关账号正在处理另一项变更，请稍后重试。'],
  ['AUTHORIZATION_INPUT_BUSY', '权限数据正在被另一项操作修改，请稍后重试。'],
  ['AUTHORIZATION_INPUT_PLAN_STALE', '处理过程中受影响的账号发生了变化，请刷新页面后重试。'],
  ['AUTHORIZATION_INPUT_FANOUT_LIMIT', '这次变更涉及的账号过多，无法一次完成，请拆分后再试。'],
  ['USER_ACCESS_BATCH_CAPACITY_EXCEEDED', '这次操作涉及的账号数超过单次允许的上限，重试不会成功。请拆分成较小的批次，或联系系统管理员。'],
  ['USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED', '系统尚未配置批量操作的容量上限，此操作暂不可用，重试不会成功。请联系系统管理员。'],
  ['USER_ACCESS_OUTCOME_UNKNOWN', '操作结果未确认，可能已经生效。请先刷新页面核对，再决定是否重试。'],
  ['PRINCIPAL_NOT_IN_ORG', '所选的人员、成员组或角色不在本组织，或已不存在，请重新搜索后选择。'],
  ['LINK_TARGET_PRIVILEGED', '该本地用户拥有管理权限，不能在这里绑定目录成员。'],
  ['LOGIN_IDENTITY_CONFIRMATION_REQUIRED', '此操作会改变该用户的钉钉登录方式，需要本人确认，不能由管理员代为完成。'],
]

describe('admin access refusal copy', () => {
  it.each(REFUSAL_COPY)('maps %s to Chinese and ignores the English message', (code, text) => {
    expect(adminAccessRefusalMessage({ code, message: ENGLISH_MESSAGE })).toBe(text)
    expect(adminAccessRefusalMessage({ error: { code, message: ENGLISH_MESSAGE } })).toBe(text)
    expect(adminAccessRefusalMessage({ code, message: ENGLISH_MESSAGE })).not.toBe(ENGLISH_MESSAGE)
  })

  it('prefers the nested error code over a different top-level code', () => {
    expect(adminAccessRefusalMessage({
      code: 'USER_ACCESS_OUTCOME_UNKNOWN',
      error: { code: 'USER_ACCESS_BUSY', message: ENGLISH_MESSAGE },
    })).toBe('相关账号正在处理另一项变更，请稍后重试。')
  })

  it('uses the top-level code when the nested error has no code', () => {
    expect(adminAccessRefusalMessage({
      code: 'USER_ACCESS_BUSY',
      error: { message: 'busy' },
    })).toBe('相关账号正在处理另一项变更，请稍后重试。')
  })

  it('returns null when the refusal code is unknown or missing', () => {
    expect(adminAccessRefusalMessage({ code: 'ROLE_ID_INVALID', message: ENGLISH_MESSAGE })).toBeNull()
    expect(adminAccessRefusalMessage({ error: { message: ENGLISH_MESSAGE } })).toBeNull()
    expect(adminAccessRefusalMessage(null)).toBeNull()
    expect(adminAccessRefusalMessage({})).toBeNull()
  })
})
