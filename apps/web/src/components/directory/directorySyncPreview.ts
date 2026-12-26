// Mirrors DirectorySyncPreview from packages/core-backend/src/directory/directory-sync.ts
// (DT-OPS-02 preview endpoint) — read-only dry-run counts + samples, nothing written.
const bindingStates = ['unbound', 'linked', 'manual_unbound', 'needs_review'] as const

export interface DirectoryIntakePreviewMember {
  externalUserId: string
  name: string
  departmentNames?: string[]
  bindingState?: (typeof bindingStates)[number]
  localAccountLabel?: string | null
}

export type DirectorySyncPreview = {
  integrationId: string
  integrationName: string
  departmentsSeen: number
  accountsSeen: number
  wouldCreateAccounts: number
  existingOwnerAccountCount?: number
  wouldDeactivateAccounts: number
  wouldDeactivateLinkedAccounts: number
  autoAdmissionMode: 'manual_only' | 'auto_for_scoped_departments'
  autoAdmissionCandidateCount: number
  autoAdmissionSkippedMissingEmailCount: number
  autoAdmissionExcludedCount: number
  sampledOwnedAccounts?: DirectoryIntakePreviewMember[]
  sampledNewAccounts: DirectoryIntakePreviewMember[]
  sampledDeactivations: Array<{ externalUserId: string; name: string; linked: boolean }>
}

export function validSyncPreview(value: unknown): value is DirectorySyncPreview {
  function isNonnegativeSafeInteger(count: unknown): count is number {
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
  }

  function validSamples(entries: unknown, deactivation: boolean): boolean {
    return Array.isArray(entries) && entries.every((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) return false
      const row = entry as Record<string, unknown>
      if (typeof row.externalUserId !== 'string' || typeof row.name !== 'string') return false
      if (deactivation) return typeof row.linked === 'boolean'
      return (row.departmentNames === undefined
          || (Array.isArray(row.departmentNames) && row.departmentNames.every(name => typeof name === 'string')))
        && (row.bindingState === undefined || bindingStates.some(state => state === row.bindingState))
        && (row.localAccountLabel === undefined || row.localAccountLabel === null || typeof row.localAccountLabel === 'string')
    })
  }

  if (typeof value !== 'object' || value === null) return false
  const preview = value as Record<string, unknown>
  const counts: readonly unknown[] = [
    preview.departmentsSeen,
    preview.accountsSeen,
    preview.wouldCreateAccounts,
    preview.wouldDeactivateAccounts,
    preview.wouldDeactivateLinkedAccounts,
    preview.autoAdmissionCandidateCount,
    preview.autoAdmissionSkippedMissingEmailCount,
    preview.autoAdmissionExcludedCount,
  ]
  if (typeof preview.integrationId !== 'string' || typeof preview.integrationName !== 'string') return false
  if (!counts.every(isNonnegativeSafeInteger)) return false
  if ('existingOwnerAccountCount' in preview && !isNonnegativeSafeInteger(preview.existingOwnerAccountCount)) return false
  if (preview.autoAdmissionMode !== 'manual_only' && preview.autoAdmissionMode !== 'auto_for_scoped_departments') return false
  return validSamples(preview.sampledNewAccounts, false)
    && (preview.sampledOwnedAccounts === undefined || validSamples(preview.sampledOwnedAccounts, false))
    && validSamples(preview.sampledDeactivations, true)
}
