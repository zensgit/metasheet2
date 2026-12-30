'use strict'

// ---------------------------------------------------------------------------
// Whose sheets a job uses - plugin-integration-core
//
// The records API only knows that the plugin owns a sheet, and it owns those of every tenant. Where the host requires an
// organization, it is asked whether the sheets of a job belong to the job's tenant, with or without an operator. Who may
// read a sheet is another question and is not answered here.
// ---------------------------------------------------------------------------

/** Every sheet the configuration of an external system names, also those the present job does not use. */
function configuredSheetIds(system) {
  const { objects, targets } = (system && system.config) || {}
  return [...Object.values(objects || {}), ...(Array.isArray(targets) ? targets : [])]
    .map((entry) => (entry && typeof entry.sheetId === 'string' ? entry.sheetId.trim() : ''))
    .filter(Boolean)
}

/**
 * Throws the host's refusal unless every sheet is the tenant's, or is gone and one of `storedSheetIds`, those a stored setting
 * names already. A host that requires no organization is not asked.
 */
async function assertSheetsOfTenant(authority, tenantId, sheetIds, storedSheetIds = []) {
  if (authority && authority.requiresOrganization) await authority.assertSheetsInOrganization({ tenantId, sheetIds, storedSheetIds })
}

/** The same for everything a pipeline can reach: the sheets of its two stored systems and its own staging sheet. */
function assertPipelineSheetsOfTenant(authority, tenantId, { source, target, stagingSheetId, storedStagingSheetId }) {
  const systemSheetIds = [...configuredSheetIds(source), ...configuredSheetIds(target)]
  return assertSheetsOfTenant(authority, tenantId, [...systemSheetIds, ...(stagingSheetId ? [stagingSheetId] : [])],
    [...systemSheetIds, ...(storedStagingSheetId ? [storedStagingSheetId] : [])])
}

/** The same for the stored external system an adapter was made for. */
function assertSystemSheetsOfTenant(context, system) {
  const authority = context && context.services && context.services.multitableSheetOrgAuthority
  const sheetIds = configuredSheetIds(system)
  return assertSheetsOfTenant(authority, system.tenantId, sheetIds, sheetIds)
}

/**
 * A write that names an object of another organization, or one that nobody has, where the host requires an organization:
 * both are answered so (rule X). Access by id is another matter and answers as not found.
 */
function crossOrgReference() {
  return Object.assign(new Error('The referenced object is not available in this organization'), {
    name: 'CrossOrgReferenceError', code: 'CROSS_ORG_REFERENCE', status: 422,
  })
}

function requiresOrganization(authority) {
  return Boolean(authority && authority.requiresOrganization)
}

module.exports = {
  crossOrgReference,
  requiresOrganization,
  assertPipelineSheetsOfTenant,
  assertSheetsOfTenant,
  assertSystemSheetsOfTenant,
  configuredSheetIds,
}
