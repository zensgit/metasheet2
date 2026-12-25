'use strict'

const { randomUUID } = require('node:crypto')
const { connectionOwnerIdFor } = require('./connection-read-principal.cjs')
const { EXTERNAL_SYSTEMS_TABLE, pinLockProtocolIsolation } = require('./external-system-pointer-lock.cjs')

const TABLE = 'integration_connection_shares'

function isConnectionSharingEnabled(env = process.env) {
  return env.INTEGRATION_CONNECTION_SHARING_ENABLED === 'true'
}

// A grant covers the connection it was given for. Only a canonical SQL binding can be read as its owner: a legacy
// pointer resolves for the requesting user only, and no other kind has an automation read yet.
function shareTarget(system) {
  if (system?.kind !== 'data-source:sql-readonly') return null
  const ownerId = connectionOwnerIdFor(system.kind, system.config)
  const connectionId = system.connectionId ?? system.connection_id
  return ownerId && typeof connectionId === 'string' && connectionId.trim() ? { ownerId, connectionId } : null
}

/** Would `open` accept this person for this system? Only decides what a screen offers; `open` checks again. */
function canShare(system, requesterId) {
  const target = shareTarget(system)
  return Boolean(target && requesterId && target.ownerId === requesterId)
}

function activeWhere(tenantId) {
  return { tenant_id: tenantId, scope: 'tenant', revoked_at: null }
}

function createConnectionShareStore({ db, env = process.env }) {
  const enabled = () => isConnectionSharingEnabled(env)

  // The registry supplies the current system, never a config from the caller.
  async function getActive(tenantId, system) {
    if (!enabled() || !tenantId || !system?.id) return null
    const target = shareTarget(system)
    if (!target) return null
    const row = await db.selectOne(TABLE, {
      ...activeWhere(tenantId), system_id: system.id, owner_id: target.ownerId, connection_id: target.connectionId,
    })
    return row && enabled() ? { grantId: row.id, ownerId: row.owner_id } : null
  }

  // The directory needs a boolean per visible system, without one query per card.
  async function sharedSystemIds(tenantId, systems, viewerId) {
    const shared = new Set()
    if (!enabled() || !tenantId || !systems.length) return shared
    if (systems.length === 1) {
      if (await getActive(tenantId, systems[0])) shared.add(systems[0].id)
      return shared
    }
    const targets = new Map(systems.map(s => [s.id, shareTarget(s)]))
    const where = activeWhere(tenantId)
    if (viewerId) where.owner_id = viewerId
    const limit = 1000
    for (let offset = 0; shared.size < targets.size; offset += limit) {
      const result = await db.select(TABLE, { where, orderBy: ['system_id', 'ASC'], limit, offset })
      const rows = Array.isArray(result) ? result : result.rows
      for (const row of rows) {
        const target = targets.get(row.system_id)
        if (target && target.ownerId === row.owner_id && target.connectionId === row.connection_id) shared.add(row.system_id)
      }
      if (rows.length < limit) break
    }
    return shared
  }

  async function change({ tenantId, workspaceId, id, requesterId, admin }, opening) {
    if (!tenantId || !id || !requesterId || (opening && !enabled())) return false
    return db.transaction(async (trx) => {
      // Lock the parent even for the first grant. This serializes both toggles with a rebind.
      await pinLockProtocolIsolation(trx)
      const system = await trx.selectOneForUpdate(EXTERNAL_SYSTEMS_TABLE, { tenant_id: tenantId, id })
      if (!system || (system.workspace_id != null && system.workspace_id !== workspaceId)) return false
      const ownerId = connectionOwnerIdFor(system.kind, system.config)
      if (requesterId !== ownerId && (opening || admin !== true)) return false
      const where = { ...activeWhere(tenantId), system_id: id }
      const revoke = () => trx.updateRow(TABLE, { revoked_at: new Date(), revoked_by: requesterId }, where)
      if (!opening) {
        await revoke()
        return true
      }
      const target = shareTarget(system)
      if (!target || !enabled()) return false
      const previous = await trx.selectOne(TABLE, where)
      if (previous && previous.owner_id === ownerId && previous.connection_id === target.connectionId) return true
      // A row for a former owner or connection is already ineffective but still occupies the partial unique index.
      if (previous) await revoke()
      await trx.insertOne(TABLE, { id: randomUUID(), ...where, owner_id: ownerId, connection_id: target.connectionId })
      return true
    })
  }

  return Object.freeze({
    enabled,
    canShare,
    getActive,
    sharedSystemIds,
    open: (input) => change(input, true),
    revoke: (input) => change(input, false),
  })
}

module.exports = { createConnectionShareStore, isConnectionSharingEnabled }
