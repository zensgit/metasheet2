'use strict'

// WHICH ORGANIZATION EACH CUSTOMER PACK BELONGS TO.
//
// The catalog (stock-preparation-customer-pack-catalog.cjs) is built once for the whole deployment, and a pack carries one
// customer's column and option dictionaries. In a deployment with several organizations, installing a pack writes those
// options into the caller's own table, so another organization must not see the pack at all. The pack format has closed
// keys and stays as it is: the binding is a deployment file of its own.
//
//   { "bindings": [ { "packId": "<a configured pack>", "orgId": "<an organization>" } ] }
//
// A list, not an object keyed by packId: JSON.parse keeps the last of two equal keys, and a pack bound twice has to be
// refused, not decided by position. A pack without a binding belongs to the `default` organization only.
//
// A binding that is wrong never reads as "not bound": a malformed file, a pack bound twice or a pack the server does not
// hold fails the plugin's registration, and an organization that does not exist refuses the request that needed the
// answer. Where the host requires no organization (compatibility mode) nothing here narrows anything.

const { StockPreparationCustomerPackCatalogError } = require('./stock-preparation-customer-pack-catalog.cjs')

const CUSTOMER_PACK_ORGS_CONFIG_KEY = 'stockPreparationCustomerPackOrgs'
const DEFAULT_ORG_ID = 'default'
const BINDING_KEYS = Object.freeze(['packId', 'orgId'])

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function invalid(reason, message, details = {}) {
  throw new StockPreparationCustomerPackCatalogError(500, 'CUSTOMER_PACK_ORG_BINDING_INVALID', message, { reason, ...details })
}

/** The configured bindings as packId -> orgId. Absent, `null` or `false` -> none. */
function resolveCustomerPackOrgBindings(config, packCatalog) {
  const raw = config ? config[CUSTOMER_PACK_ORGS_CONFIG_KEY] : undefined
  const bindings = new Map()
  if (raw === undefined || raw === null || raw === false) return bindings
  if (!isPlainObject(raw) || !Array.isArray(raw.bindings) || Object.keys(raw).some((key) => key !== 'bindings')) {
    invalid('shape', `${CUSTOMER_PACK_ORGS_CONFIG_KEY} must be an object with one list, "bindings"`)
  }
  raw.bindings.forEach((entry, index) => {
    const wellFormed = isPlainObject(entry)
      && Object.keys(entry).length === BINDING_KEYS.length
      && BINDING_KEYS.every((key) => typeof entry[key] === 'string' && entry[key].length > 0 && entry[key].trim() === entry[key])
    if (!wellFormed) invalid('entry', `${CUSTOMER_PACK_ORGS_CONFIG_KEY}.bindings[${index}] must name a packId and an orgId`, { index })
    if (bindings.has(entry.packId)) {
      invalid('duplicate_pack', `${CUSTOMER_PACK_ORGS_CONFIG_KEY} binds customer pack "${entry.packId}" twice`, { index, packId: entry.packId })
    }
    if (!packCatalog.has(entry.packId)) {
      invalid('unknown_pack', `${CUSTOMER_PACK_ORGS_CONFIG_KEY} binds customer pack "${entry.packId}", which is not configured`, { index, packId: entry.packId })
    }
    bindings.set(entry.packId, entry.orgId)
  })
  return bindings
}

/**
 * @param {object} options.config         server config (`context.config`)
 * @param {object} options.packCatalog    the deployment's whole catalog
 * @param {object} options.sheetAuthority the host's organization port; `requiresOrganization` is what narrows
 * @param {object} [options.extFieldMapping] the deployment's one normalized source->`ext_` mapping, or null
 * @param {string} [options.extFieldMappingPackId] the pack that mapping's targets come from
 * @param {object} [options.logger]
 */
function createCustomerPackOrgs({ config, packCatalog, sheetAuthority, extFieldMapping = null, extFieldMappingPackId = null, logger } = {}) {
  const bindings = resolveCustomerPackOrgBindings(config, packCatalog)
  const required = () => Boolean(sheetAuthority && sheetAuthority.requiresOrganization)
  /** Whether this organization may use the pack. Synchronous: it does not ask whether the bound organizations exist. */
  const allows = (orgId, packId) => !required() || (bindings.get(packId) || DEFAULT_ORG_ID) === orgId

  /** Refuses where a binding names an organization nobody has. The answer names neither it nor the pack. */
  async function assertBoundOrganizationsExist() {
    if (!required() || bindings.size === 0) return
    const missing = typeof sheetAuthority.missingOrganizations === 'function'
      ? await sheetAuthority.missingOrganizations([...new Set(bindings.values())])
      : null
    if (Array.isArray(missing) && missing.length === 0) return
    if (logger && typeof logger.error === 'function') {
      logger.error(`[plugin-integration-core] ${CUSTOMER_PACK_ORGS_CONFIG_KEY} names organizations that cannot be found`, { organizations: missing })
    }
    invalid(missing ? 'unknown_organization' : 'unverifiable_organization', 'the customer pack organization bindings name an organization that does not exist')
  }

  /** The catalog as this organization sees it: a pack of another one answers exactly as a pack nobody configured. */
  async function catalogFor(orgId) {
    if (!required()) return packCatalog
    await assertBoundOrganizationsExist()
    return packCatalog.subset((packId) => allows(orgId, packId))
  }

  /**
   * The sandbox table ids that only packs of other organizations declare. They name another customer's tables, so what
   * is reported to this organization leaves them out.
   */
  function foreignTargetObjectIds(orgId) {
    const own = new Set()
    const foreign = new Set()
    for (const packId of packCatalog.packIds) {
      const { targetObjectId } = packCatalog.get(packId)
      if (typeof targetObjectId === 'string') (allows(orgId, packId) ? own : foreign).add(targetObjectId)
    }
    return new Set([...foreign].filter((objectId) => !own.has(objectId)))
  }

  /**
   * The sandbox table ids the packs of this organization declare, or null where nothing narrows. Where organizations are
   * separate, an id no pack of this one declares may name anybody's table.
   */
  function ownTargetObjectIds(orgId) {
    if (!required()) return null
    return new Set(packCatalog.packIds
      .filter((packId) => allows(orgId, packId))
      .map((packId) => packCatalog.get(packId).targetObjectId)
      .filter((objectId) => typeof objectId === 'string'))
  }

  /** The `ext_` column ids only packs of other organizations declare. */
  function foreignExtensionFieldIds(orgId) {
    const own = new Set()
    const foreign = new Set()
    for (const packId of packCatalog.packIds) {
      for (const field of packCatalog.get(packId).extensionFields) (allows(orgId, packId) ? own : foreign).add(field.id)
    }
    return new Set([...foreign].filter((fieldId) => !own.has(fieldId)))
  }

  // THE FIELD MAPPING. There is one per deployment and it names one pack, so it is that pack's organization's: any other
  // one is refused where it would read through it. Dropping it instead would refresh with `ext_` columns left unwritten,
  // which reads like success.
  const mayUseExtFieldMapping = (orgId) => Boolean(extFieldMapping) && allows(orgId, extFieldMappingPackId)
  function extFieldMappingRefusal() {
    return new StockPreparationCustomerPackCatalogError(
      403,
      'CUSTOMER_PACK_NOT_ALLOWED',
      'the configured field mapping uses a customer pack that is not available to this organization',
      { reason: 'ext_field_mapping_pack' },
    )
  }
  /** The mapping this organization's reads expand with; with none configured, none. */
  async function extFieldMappingFor(orgId) {
    if (!extFieldMapping) return extFieldMapping
    await assertBoundOrganizationsExist()
    if (!mayUseExtFieldMapping(orgId)) throw extFieldMappingRefusal()
    return extFieldMapping
  }
  /**
   * A governed computation takes its mapping from the refresh handle, whatever its route passed. Where the mapping's
   * pack is another organization's, whoever reads the mapping is refused; the pack facts beside it are this sheet's own.
   */
  function guardRefreshHandle(orgId, handle) {
    if (!extFieldMapping) return handle
    return Object.freeze({
      ...handle,
      planningInputs: async (action) => {
        const inputs = await handle.planningInputs(action)
        await assertBoundOrganizationsExist()
        if (mayUseExtFieldMapping(orgId)) return inputs
        return Object.freeze({ pack: inputs.pack, get extFieldMapping() { throw extFieldMappingRefusal() } })
      },
    })
  }

  return {
    required,
    allows,
    assertBoundOrganizationsExist,
    catalogFor,
    foreignTargetObjectIds,
    ownTargetObjectIds,
    foreignExtensionFieldIds,
    mayUseExtFieldMapping,
    extFieldMappingFor,
    guardRefreshHandle,
  }
}

module.exports = {
  CUSTOMER_PACK_ORGS_CONFIG_KEY,
  createCustomerPackOrgs,
  resolveCustomerPackOrgBindings,
}
