import { adminAccessRefusalMessage } from '../../utils/adminAccessRefusal'

type SyncReceipt = {
  ok?: unknown
  data?: {
    integration?: { id?: unknown }
    run?: { id?: unknown; integrationId?: unknown; status?: unknown; triggerSource?: unknown; errorMessage?: unknown }
    accepted?: unknown
    integrationId?: unknown
    runId?: unknown
  }
}

function syncRunId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.trim() === value ? value : null
}

// Only the synchronous response can carry one-time onboarding packets.
export function confirmedSyncRunId(
  mode: 'manual' | 'background',
  integrationId: string,
  status: number,
  body: SyncReceipt | null,
): string | null {
  if (body?.ok !== true || !body.data) return null
  const { data } = body
  if (mode === 'background') {
    if (status !== 202 || data.accepted !== true || data.integrationId !== integrationId) return null
    return syncRunId(data.runId)
  }
  const run = data.run
  if (status !== 200 || data.integration?.id !== integrationId || run?.integrationId !== integrationId
    || (run.triggerSource !== undefined && run.triggerSource !== 'manual')
    || run.status !== 'completed' || (run.errorMessage != null && run.errorMessage !== '')) return null
  return syncRunId(run.id)
}

export function syncRefusalMessage(status: number, code: string): string | null {
  if (status === 409) {
    if (code === 'DIRECTORY_SYNC_FROZEN_BY_TRANSFER') return '该集成正被进行中的组织迁移冻结，请先完成或取消该迁移再同步'
    if (code === 'DIRECTORY_CONNECTION_DISABLED') return '目录连接已停用，请刷新集成列表'
    if (code === 'RECOVERY_AUTHORITY_BUSY') return '系统正在恢复权限，请稍后重试'
    if (code === 'USER_ACCESS_BUSY' || code === 'USER_ACCESS_BATCH_CAPACITY_EXCEEDED') return adminAccessRefusalMessage({ code })
  }
  if (status === 503 && code === 'USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED') return adminAccessRefusalMessage({ code })
  if (status === 401 && code === 'UNAUTHENTICATED') return '请登录后重试'
  if (status === 403 && code === 'FORBIDDEN') return '仅系统管理员可同步目录'
  if (status === 400 && code === 'DIRECTORY_INTEGRATION_ID_INVALID') return '目录集成标识无效，请刷新列表'
  if (status === 404 && (code === 'DIRECTORY_CONNECTION_NOT_FOUND' || code === 'DIRECTORY_SYNC_FAILED')) return '目录集成不存在，请刷新列表'
  if ((status === 400 || status === 409) && code === 'DIRECTORY_SYNC_FAILED') return '目录同步请求被拒绝，请核对集成配置和运行记录'
  return null
}

export type OnboardingPacket = {
  accountLabel?: string
  acceptInviteUrl?: string
  inviteMessage?: string
}

export type AutoAdmissionOnboardingPacket = {
  userId: string
  name: string
  email: string | null
  username: string | null
  mobile: string | null
  temporaryPassword: string
  onboarding: OnboardingPacket | null
  integrationName?: string
}

function duplicateKeys(keys: string[]): Set<string> {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const key of keys) {
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  return duplicates
}

// This manual sync result only carries generated passwords for accounts without email.
// Neither a duplicate user nor a duplicate login identifies a single password to deliver.
export function checkAutoAdmissionPackets(
  packets: AutoAdmissionOnboardingPacket[],
  received: unknown,
  expected: unknown,
) {
  const duplicateIds = duplicateKeys(packets.map((packet) => packet.userId))
  const duplicateLogins = duplicateKeys(packets.map((packet) => packet.username?.trim().toLowerCase() ?? ''))
  const usable: AutoAdmissionOnboardingPacket[] = []
  let incomplete = false
  for (const packet of packets) {
    const { username, onboarding } = packet
    if (packet.email || !username?.trim() || !packet.temporaryPassword.trim()
      || duplicateIds.has(packet.userId) || duplicateLogins.has(username.trim().toLowerCase())) continue

    if (onboarding && (onboarding.acceptInviteUrl || onboarding.accountLabel !== username)) {
      incomplete = true
      usable.push({ ...packet, onboarding: null })
    } else {
      usable.push(packet)
    }
  }
  // Compare the raw length too, since decoding may already have discarded a bad entry.
  const receivedCount = received === undefined ? 0 : Array.isArray(received) ? received.length : null
  if (usable.length !== receivedCount || usable.length !== (expected === undefined ? 0 : expected)) incomplete = true
  return { usable, incomplete }
}

type IntakeIdentity = {
  id: string
  integrationId: string
  externalUserId: string
  corpId: string | null
  provider: string
}

export function matchIntakeAccount(
  items: readonly IntakeIdentity[],
  target: Omit<IntakeIdentity, 'provider'>,
): 'found' | 'missing' | 'conflict' {
  if (items.some((item) => !item || typeof item.id !== 'string' || !item.id
    || typeof item.externalUserId !== 'string' || !item.externalUserId
    || item.integrationId !== target.integrationId || item.provider !== 'dingtalk' || item.corpId !== target.corpId)) {
    return 'conflict'
  }
  const hits = items.filter((item) => item.id === target.id || item.externalUserId === target.externalUserId)
  if (!hits.length) return 'missing'
  return hits.length === 1 && hits[0]!.id === target.id && hits[0]!.externalUserId === target.externalUserId
    ? 'found' : 'conflict'
}
