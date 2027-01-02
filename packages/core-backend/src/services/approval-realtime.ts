import type { Injector } from '@wendellhu/redi'
import { ICollabService, type ICollabService as CollabServicePort, type ILogger } from '../di/identifiers'
import { pool } from '../db/pg'
import { buildApprovalPendingConditions } from './approval-pending-query'
import { buildAuthenticatedUserRoom } from './CollabService'
import { fromOrganization } from './comment-push-recipients'

export type ApprovalCountSourceSystem = 'all' | 'platform' | 'plm'

export interface ApprovalCounts {
  count: number
  unreadCount: number
}

export interface ApprovalCountsUpdatedPayload extends ApprovalCounts {
  sourceSystem: ApprovalCountSourceSystem
  countsBySourceSystem: Record<ApprovalCountSourceSystem, ApprovalCounts>
  reason: string
  updatedAt: string
}

export type ApprovalCountQuery = <T = { count: string; unread_count: string }>(
  sql: string,
  params: unknown[],
) => Promise<{ rows: T[] }>

/** The counts of one user, for a caller that reads those of many users together. */
export type ApprovalCountsReader = () => Promise<ApprovalCountsUpdatedPayload['countsBySourceSystem']>

export async function computeApprovalPendingCounts(
  query: ApprovalCountQuery,
  input: {
    userId: string
    roles?: string[]
    permissions?: string[]
    sourceSystem?: ApprovalCountSourceSystem
    organizationId?: string
  },
): Promise<ApprovalCounts> {
  const sourceSystem = input.sourceSystem === 'platform' || input.sourceSystem === 'plm'
    ? input.sourceSystem
    : null
  const roles = input.roles?.filter((role) => role.trim().length > 0) ?? []
  const permissions = input.permissions?.filter((permission) => permission.trim().length > 0) ?? []
  const { whereSql, params } = buildApprovalPendingConditions(
    { actorId: input.userId, roles, permissions, organizationId: input.organizationId },
    sourceSystem,
  )
  const result = await query<{ count: string | number; unread_count: string | number }>(
    `SELECT COUNT(DISTINCT a.instance_id)::text AS count,
            COUNT(DISTINCT a.instance_id) FILTER (WHERE r.instance_id IS NULL)::text AS unread_count
     FROM approval_assignments a
     INNER JOIN approval_instances i ON i.id = a.instance_id
     LEFT JOIN approval_reads r ON r.instance_id = a.instance_id AND r.user_id = $1
     WHERE ${whereSql}`,
    params,
  )

  return {
    count: Number.parseInt(String(result.rows[0]?.count ?? '0'), 10),
    unreadCount: Number.parseInt(String(result.rows[0]?.unread_count ?? '0'), 10),
  }
}

export async function buildApprovalCountsUpdatedPayload(
  input: {
    userId: string
    roles?: string[]
    permissions?: string[]
    reason: string
    organizationId?: string
    query?: ApprovalCountQuery
    readCounts?: ApprovalCountsReader
  },
): Promise<ApprovalCountsUpdatedPayload | null> {
  let countsBySourceSystem: ApprovalCountsUpdatedPayload['countsBySourceSystem']
  if (input.readCounts) {
    countsBySourceSystem = await input.readCounts()
  } else {
    const query = input.query ?? pool?.query.bind(pool)
    if (!query) return null

    const viewer = { userId: input.userId, roles: input.roles, permissions: input.permissions, organizationId: input.organizationId }
    const [all, platform, plm] = await Promise.all([
      computeApprovalPendingCounts(query, { ...viewer, sourceSystem: 'all' }),
      computeApprovalPendingCounts(query, { ...viewer, sourceSystem: 'platform' }),
      computeApprovalPendingCounts(query, { ...viewer, sourceSystem: 'plm' }),
    ])
    countsBySourceSystem = { all, platform, plm }
  }

  return {
    ...countsBySourceSystem.all,
    sourceSystem: 'all',
    countsBySourceSystem,
    reason: input.reason,
    updatedAt: new Date().toISOString(),
  }
}

export async function publishApprovalCountsUpdate(
  input: {
    injector?: Injector
    collabService?: Pick<CollabServicePort, 'broadcastTo'>
    logger?: Pick<ILogger, 'warn'>
    userId: string
    roles?: string[]
    permissions?: string[]
    reason: string
    /** Where the event comes from. The push is for its connections, and its numbers count only its approvals. */
    organizationId: string | undefined
    query?: ApprovalCountQuery
    readCounts?: ApprovalCountsReader
  },
): Promise<void> {
  try {
    const collabService = input.collabService ?? input.injector?.get(ICollabService)
    if (!collabService) return
    const payload = await buildApprovalCountsUpdatedPayload(input)
    if (!payload) return
    collabService.broadcastTo(
      buildAuthenticatedUserRoom(input.userId), 'approval:counts-updated', payload, ...fromOrganization(input.organizationId),
    )
  } catch (error) {
    input.logger?.warn(
      'Failed to publish approval count update',
      error instanceof Error ? error : undefined,
    )
  }
}
