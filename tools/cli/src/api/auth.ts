import { isOrgId } from '../core/profile.js'
import { isSessionToken } from '../core/session.js'
import { CliError, type Transport } from '../core/transport.js'

type RecordValue = Record<string, unknown>

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidResponse(stage: string): never {
  throw new CliError('INVALID_RESPONSE', stage, '身份服务返回了无效的响应。')
}

function authData(response: unknown, stage: string): RecordValue {
  if (!isRecord(response) || response.success !== true || !isRecord(response.data)) {
    invalidResponse(stage)
  }
  return response.data
}

function requirePasswordChange(stage: string): never {
  throw new CliError('PASSWORD_CHANGE_REQUIRED', stage, '请先在网页完成密码修改，再重新登录。')
}

function readUser(data: RecordValue, stage: string) {
  const user = data.user
  if (!isRecord(user) || !isOrgId(user.id)) invalidResponse(stage)
  if (user.must_change_password === true) requirePasswordChange(stage)
  if (user.must_change_password !== undefined && user.must_change_password !== false) {
    invalidResponse(stage)
  }
  const orgId = user.tenantId
  if (orgId != null && !isOrgId(orgId)) invalidResponse(stage)
  return { userId: user.id, orgId }
}

function requireSameUser(actual: string, expected: string) {
  if (actual !== expected) {
    throw new CliError('AUTH_REQUIRED', 'session', '会话身份已变化，请重新登录。')
  }
}

function orgMismatch(): never {
  throw new CliError('ORG_MISMATCH', 'organization', '会话组织与成员关系或所选组织不符，请重新登录。')
}

export async function loginSession(transport: Transport, identifier: string, password: string) {
  const data = authData(await transport.login(identifier, password), 'login')
  if (data.passwordChangeRequired === true) requirePasswordChange('login')
  if (data.passwordChangeRequired !== false || !isSessionToken(data.token)) invalidResponse('login')
  const { userId, orgId } = readUser(data, 'login')
  const identity = await verifySession(transport, data.token, userId)
  if (orgId != null && orgId !== identity.currentOrgId) orgMismatch()
  return { token: data.token, identity }
}

export async function verifySession(transport: Transport, token: string, expectedUserId?: string) {
  const me = authData(await transport.request(token, 'GET', '/api/auth/me', 'session'), 'session')
  const { userId, orgId } = readUser(me, 'session')
  if (expectedUserId !== undefined) requireSameUser(userId, expectedUserId)

  const response = await transport.request(token, 'GET', '/api/auth/session-orgs', 'organization')
  const { orgs, currentOrgId } = authData(response, 'organization')
  if (!Array.isArray(orgs) || !orgs.every(isOrgId) || (currentOrgId !== null && !isOrgId(currentOrgId))) {
    invalidResponse('organization')
  }
  if (currentOrgId !== null && !orgs.includes(currentOrgId)) orgMismatch()
  if (orgId != null && orgId !== currentOrgId) orgMismatch()
  return { userId, currentOrgId, orgs }
}

export async function switchSessionOrg(transport: Transport, token: string, userId: string, orgId: string) {
  const response = await transport.request(token, 'POST', '/api/auth/session-org', 'organization', { orgId })
  const data = authData(response, 'organization')
  const user = readUser(data, 'organization')
  requireSameUser(user.userId, userId)
  if (data.currentOrgId !== orgId || (user.orgId != null && user.orgId !== orgId)) orgMismatch()
  if (!isSessionToken(data.token)) invalidResponse('organization')
  const identity = await verifySession(transport, data.token, userId)
  if (identity.currentOrgId !== orgId) orgMismatch()
  return { token: data.token, userId, currentOrgId: orgId }
}
