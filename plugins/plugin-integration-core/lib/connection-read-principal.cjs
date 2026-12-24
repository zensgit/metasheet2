'use strict'

function connectionOwnerIdFor(kind, systemConfig) {
  const key = kind === 'data-source:sql-readonly' ? 'dataSourceOwnerId'
    : kind === 'http' ? 'connectionOwnerId' : null
  if (!key || !systemConfig || !Object.hasOwn(systemConfig, key)) return null
  const ownerId = systemConfig[key]
  return typeof ownerId === 'string' && ownerId.trim() ? ownerId : null
}

// Only the store supplies a current grant. The owner's own reads never depend on its lifetime.
function resolveReadPrincipal({ kind, systemConfig, requesterId, grant }) {
  const ownerId = connectionOwnerIdFor(kind, systemConfig)
  if (ownerId && requesterId === ownerId) {
    return { ok: true, principalId: requesterId, runAs: 'user', grantId: null }
  }
  if (ownerId && typeof requesterId === 'string' && requesterId.trim()
    && grant && grant.ownerId === ownerId && typeof grant.grantId === 'string' && grant.grantId.trim()) {
    return { ok: true, principalId: ownerId, runAs: 'owner', grantId: grant.grantId }
  }
  return { ok: false, reason: 'system_unavailable' }
}

module.exports = { connectionOwnerIdFor, resolveReadPrincipal }
