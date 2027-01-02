/**
 * Wave 2 WP5 — ApprovalBreachNotifier.
 *
 * Wires the SLA scheduler's `onBreach(ids)` hook to one or more output
 * channels (DingTalk webhook, email stub). Composes a per-instance
 * Chinese-language message from approval_metrics + approval_instances +
 * approval_templates context, then dispatches in parallel.
 *
 * Failure isolation: a channel that throws or returns `ok: false` is logged
 * but never blocks sibling channels or future instances. The notifier itself
 * never throws — `notifyBreaches` always resolves to a NotifyResult.
 *
 * Idempotency: persisted via `approval_metrics.breach_notified_at`. After
 * an instance is dispatched, only those whose channels reported at least
 * one `ok: true` are stamped via `markBreachNotified`. Instances where every
 * channel failed (or the leader crashed before stamping) stay in the
 * `breach_notified_at IS NULL` set and the scheduler retries them on the
 * next tick. This makes the pipeline at-least-once across process
 * restarts and leader takeovers.
 *
 * Strict mode: a reminder goes to the channels of the approval's organization
 * and to no other. Without one it is skipped and stays pending; the scheduler
 * tries it again once its organization has a channel (`organizationsWithChannel`).
 */

import { Logger } from '../core/logger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import {
  getApprovalMetricsService,
  type ApprovalBreachContext,
  type ApprovalMetricsService,
} from './ApprovalMetricsService'
import { organizationsOfDestinations } from './breach-channels'
import type {
  BreachChannelResult,
  BreachMessage,
  BreachNotificationChannel,
} from './breach-channels'

export interface ApprovalBreachNotifierOptions {
  channels: BreachNotificationChannel[]
  metrics?: ApprovalMetricsService
  logger?: Logger
  appBaseUrl?: string | null
  /** Inject `() => Date` for deterministic tests. */
  now?: () => Date
}

export interface NotifyResultPerChannel {
  channel: string
  sent: number
  failed: number
  errors: string[]
}

export interface NotifyResult {
  requested: number
  notified: number
  skipped: number
  sent: number
  failed: number
  perChannel: NotifyResultPerChannel[]
}

export class ApprovalBreachNotifier {
  private readonly channels: BreachNotificationChannel[]
  private readonly metrics: ApprovalMetricsService
  private readonly logger: Logger
  private readonly appBaseUrl: string
  private readonly now: () => Date

  constructor(options: ApprovalBreachNotifierOptions) {
    this.channels = Array.isArray(options.channels) ? options.channels : []
    this.metrics = options.metrics ?? getApprovalMetricsService()
    this.logger = options.logger ?? new Logger('ApprovalBreachNotifier')
    this.appBaseUrl = normalizeBaseUrl(options.appBaseUrl ?? process.env.PUBLIC_APP_URL ?? process.env.APP_BASE_URL ?? '')
    this.now = options.now ?? (() => new Date())
  }

  async notifyBreaches(instanceIds: string[]): Promise<NotifyResult> {
    const empty: NotifyResult = {
      requested: 0,
      notified: 0,
      skipped: 0,
      sent: 0,
      failed: 0,
      perChannel: this.channels.map((channel) => ({ channel: channel.name, sent: 0, failed: 0, errors: [] })),
    }
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) return empty
    if (this.channels.length === 0) {
      this.logger.warn('ApprovalBreachNotifier invoked with zero channels; skipping')
      return { ...empty, requested: instanceIds.length, skipped: instanceIds.length, perChannel: [] }
    }

    const unique: string[] = []
    let skipped = 0
    const seen = new Set<string>()
    for (const raw of instanceIds) {
      if (typeof raw !== 'string') {
        skipped += 1
        continue
      }
      const id = raw.trim()
      if (id.length === 0) {
        skipped += 1
        continue
      }
      if (seen.has(id)) {
        skipped += 1
        continue
      }
      seen.add(id)
      unique.push(id)
    }

    if (unique.length === 0) {
      return { ...empty, requested: instanceIds.length, skipped }
    }

    let contexts: ApprovalBreachContext[]
    try {
      contexts = await this.metrics.listBreachContextByIds(unique)
    } catch (error) {
      this.logger.warn(`Breach context fetch failed: ${error instanceof Error ? error.message : String(error)}`)
      return { ...empty, requested: instanceIds.length, skipped: skipped + unique.length }
    }
    const contextById = new Map<string, ApprovalBreachContext>()
    for (const ctx of contexts) contextById.set(ctx.instanceId, ctx)

    const perChannel: Record<string, NotifyResultPerChannel> = {}
    for (const channel of this.channels) {
      perChannel[channel.name] = { channel: channel.name, sent: 0, failed: 0, errors: [] }
    }

    const strict = isMultiOrgStrict()
    const channelsByOrg = strict ? await this.channelsByOrganization() : null

    let notified = 0
    let totalSent = 0
    let totalFailed = 0
    let withoutChannel = 0
    const successfulIds: string[] = []
    for (const id of unique) {
      const ctx = contextById.get(id)
      const channels = channelsByOrg ? channelsByOrg.get(ctx?.orgId) ?? [] : this.channels
      if (channels.length === 0) {
        withoutChannel += 1
        continue
      }
      const message = this.composeMessage(id, ctx)
      const settlements = await Promise.all(
        channels.map(async (channel) => {
          const result = await this.dispatch(channel, message)
          return { channel, result }
        }),
      )
      let anySent = false
      for (const { channel, result } of settlements) {
        const bucket = perChannel[channel.name]
        if (result.ok) {
          bucket.sent += 1
          totalSent += 1
          anySent = true
        } else {
          bucket.failed += 1
          totalFailed += 1
          if (result.error) bucket.errors.push(result.error)
        }
      }
      if (anySent) {
        successfulIds.push(id)
        notified += 1
      }
    }

    if (withoutChannel > 0) {
      skipped += withoutChannel
      this.logger.warn(`No breach reminder for ${withoutChannel} approvals: no channel configured for their organization`)
    }

    if (successfulIds.length > 0) {
      try {
        await this.metrics.markBreachNotified(successfulIds, this.now())
      } catch (error) {
        this.logger.warn(`markBreachNotified failed for ${successfulIds.length} ids: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return {
      requested: instanceIds.length,
      notified,
      skipped,
      sent: totalSent,
      failed: totalFailed,
      perChannel: this.channels.map((channel) => perChannel[channel.name]),
    }
  }

  /**
   * T1-1 node-level SLA: dispatch a single instance's node-overdue reminder to all channels. Unlike
   * `notifyBreaches` this NEVER touches `breach_notified_at` — node timeouts are single-shot via
   * `approval_metrics.current_node_deadline_at`, which the scheduler clears with `markNodeTimeoutFired`.
   * Never throws — channel failures are isolated/logged exactly like `notifyBreaches`.
   */
  async notifyNodeReminder(instanceId: string, assigneeIds: string[] = []): Promise<NotifyResult> {
    const empty: NotifyResult = { requested: 0, notified: 0, skipped: 0, sent: 0, failed: 0, perChannel: [] }
    const id = typeof instanceId === 'string' ? instanceId.trim() : ''
    if (!id) return empty
    if (this.channels.length === 0) {
      this.logger.warn('ApprovalBreachNotifier.notifyNodeReminder invoked with zero channels; skipping')
      return { ...empty, requested: 1, skipped: 1 }
    }

    let ctx: ApprovalBreachContext | undefined
    try {
      const contexts = await this.metrics.listBreachContextByIds([id])
      ctx = contexts[0]
    } catch (error) {
      this.logger.warn(`Node reminder context fetch failed for ${id}: ${error instanceof Error ? error.message : String(error)}`)
    }

    const channels = isMultiOrgStrict() ? (await this.channelsByOrganization()).get(ctx?.orgId) ?? [] : this.channels
    if (channels.length === 0) {
      this.logger.warn(`No node reminder for ${id}: no channel configured for its organization`)
      return { ...empty, requested: 1, skipped: 1 }
    }

    const message = this.composeNodeReminderMessage(id, ctx, assigneeIds)
    const perChannel: NotifyResultPerChannel[] = []
    let sent = 0
    let failed = 0
    const settlements = await Promise.all(
      channels.map(async (channel) => ({ channel, result: await this.dispatch(channel, message) })),
    )
    for (const { channel, result } of settlements) {
      if (result.ok) {
        sent += 1
        perChannel.push({ channel: channel.name, sent: 1, failed: 0, errors: [] })
      } else {
        failed += 1
        perChannel.push({ channel: channel.name, sent: 0, failed: 1, errors: result.error ? [result.error] : [] })
      }
    }
    return { requested: 1, notified: sent > 0 ? 1 : 0, skipped: 0, sent, failed, perChannel }
  }

  /** Strict mode: the organizations that have a channel now. */
  async organizationsWithChannel(): Promise<string[]> {
    return [...(await this.channelsByOrganization()).keys()]
  }

  /**
   * Strict mode: the channels of every organization that has one of its own, read in one statement however many
   * organizations and destinations there are. While that read fails, no group destination is asked to send.
   */
  private async channelsByOrganization(): Promise<Map<string | undefined, BreachNotificationChannel[]>> {
    const destinationIds = this.channels.flatMap((channel) => (channel.destinationId === undefined ? [] : [channel.destinationId]))
    let organizations = new Map<string, string>()
    if (destinationIds.length > 0) {
      try {
        organizations = await organizationsOfDestinations(destinationIds)
      } catch (error) {
        this.logger.warn(`Breach destinations not available: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const channels = new Map<string | undefined, BreachNotificationChannel[]>()
    for (const channel of this.channels) {
      const orgId = channel.destinationId === undefined ? 'default' : organizations.get(channel.destinationId)
      if (orgId) channels.set(orgId, [...(channels.get(orgId) ?? []), channel])
    }
    return channels
  }

  private async dispatch(
    channel: BreachNotificationChannel,
    message: BreachMessage,
  ): Promise<BreachChannelResult> {
    try {
      const result = await channel.send(message)
      if (!result.ok) {
        this.logger.warn(`Breach channel ${channel.name} reported failure for ${message.instanceId}: ${result.error ?? 'unknown'}`)
      }
      return result
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.logger.warn(`Breach channel ${channel.name} threw for ${message.instanceId}: ${reason}`)
      return { ok: false, error: reason }
    }
  }

  private composeMessage(instanceId: string, ctx: ApprovalBreachContext | undefined): BreachMessage {
    const templateName = ctx?.templateName?.trim() || '未命名表单'
    const requester = ctx?.requesterName?.trim() || '未知申请人'
    const node = ctx?.currentNodeKey?.trim() || '未知节点'
    const startedAt = ctx?.startedAt ? formatTimestamp(ctx.startedAt) : '未知'
    const slaHours = typeof ctx?.slaHours === 'number' && Number.isFinite(ctx.slaHours) ? `${ctx.slaHours} 小时` : '未配置'
    const overdue = describeOverdue(ctx, this.now())
    const shortId = abbreviateId(instanceId)
    const title = `审批超时告警 | ${templateName} | 实例 #${shortId}`
    const link = this.buildLink(instanceId)
    const body = [
      `- 申请人：${requester}`,
      `- 启动时间：${startedAt}`,
      `- SLA 阈值：${slaHours}`,
      `- 超时时长：${overdue}`,
      `- 当前节点：${node}`,
      `- 详情链接：${link || '(未配置 PUBLIC_APP_URL)'}`,
    ].join('\n')
    return { instanceId, title, body, link, severity: 'warning', orgId: ctx?.orgId }
  }

  private composeNodeReminderMessage(
    instanceId: string,
    ctx: ApprovalBreachContext | undefined,
    assigneeIds: string[],
  ): BreachMessage {
    const templateName = ctx?.templateName?.trim() || '未命名表单'
    const node = ctx?.currentNodeKey?.trim() || '未知节点'
    const approvers = Array.isArray(assigneeIds) && assigneeIds.length > 0 ? assigneeIds.join('、') : '当前审批人'
    const shortId = abbreviateId(instanceId)
    const link = this.buildLink(instanceId)
    const title = `审批节点超时提醒 | ${templateName} | 实例 #${shortId}`
    const body = [
      `- 待处理审批人：${approvers}`,
      `- 当前节点：${node}`,
      `- 详情链接：${link || '(未配置 PUBLIC_APP_URL)'}`,
    ].join('\n')
    return { instanceId, title, body, link, severity: 'warning', orgId: ctx?.orgId }
  }

  private buildLink(instanceId: string): string {
    if (!this.appBaseUrl) return ''
    return `${this.appBaseUrl}/approval/${encodeURIComponent(instanceId)}`
  }
}

function normalizeBaseUrl(value: string): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/\/+$/, '')
}

function abbreviateId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}

function formatTimestamp(value: string): string {
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) return value
  return parsed.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
}

function describeOverdue(ctx: ApprovalBreachContext | undefined, now: Date): string {
  if (!ctx) return '未知'
  const baseTs = ctx.breachedAt ?? ctx.startedAt
  if (!baseTs) return '未知'
  const baseMs = Date.parse(baseTs)
  if (!Number.isFinite(baseMs)) return '未知'
  const slaHours = typeof ctx.slaHours === 'number' && Number.isFinite(ctx.slaHours) ? ctx.slaHours : 0
  const breachStartMs = ctx.breachedAt
    ? baseMs
    : baseMs + slaHours * 60 * 60 * 1000
  const elapsedMs = Math.max(0, now.getTime() - breachStartMs)
  const totalMinutes = Math.floor(elapsedMs / 60_000)
  if (totalMinutes < 60) return `${totalMinutes} 分钟`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`
}
