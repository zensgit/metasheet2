export interface ReviewBindingsOutcome {
  complete: boolean
  appliedCount: number
  failedCount: number
  failed: unknown[]
  confirmedIds: string[]
}

type BindingAccount = {
  id?: unknown
  integrationId?: unknown
  linkStatus?: unknown
  localUser?: { id?: unknown } | null
}

export function readDirectoryBindingReceipt(
  body: { ok?: unknown; data?: Record<string, unknown> } | null,
  bindings: readonly { accountId: string; localUserRef: string }[],
  integrationId: string,
  expectedUsers: ReadonlyMap<string, string>,
): ReviewBindingsOutcome {
  const data = body?.data
  const processedItems = Array.isArray(data?.items) ? data.items : []
  const failed = Array.isArray(data?.failed) ? data.failed : []
  const failedIds = new Set(failed.flatMap((row) => {
    const accountId = row && typeof row === 'object' ? (row as { accountId?: unknown }).accountId : undefined
    return typeof accountId === 'string' ? [accountId] : []
  }))
  const submittedIds = new Set(bindings.map(binding => binding.accountId))
  const confirmedIds = body?.ok === true ? processedItems.flatMap((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return []
    const { id, integrationId: itemIntegrationId, linkStatus, localUser } = row as BindingAccount
    const localId = localUser?.id
    if (
      typeof id !== 'string' || !id || !submittedIds.has(id) || failedIds.has(id)
      || itemIntegrationId !== integrationId || linkStatus !== 'linked'
      || typeof localId !== 'string' || localId.trim() === ''
      || (expectedUsers.has(id) && expectedUsers.get(id) !== localId)
    ) return []
    return [id]
  }) : []
  const distinctCount = new Set(confirmedIds).size
  const complete = Array.isArray(data?.items)
    && Array.isArray(data.failed)
    && data.updatedCount === confirmedIds.length
    && processedItems.length === confirmedIds.length
    && data.failedCount === failed.length
    && failedIds.size === failed.length
    && confirmedIds.length > 0
    && distinctCount === confirmedIds.length
    && confirmedIds.length + failedIds.size === submittedIds.size
    && submittedIds.size === bindings.length
    && [...failedIds].every(id => submittedIds.has(id))
  return {
    complete,
    appliedCount: distinctCount,
    failedCount: failed.length,
    failed,
    confirmedIds,
  }
}
