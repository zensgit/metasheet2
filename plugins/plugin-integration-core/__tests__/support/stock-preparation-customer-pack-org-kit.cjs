'use strict'

// A deployment with several organizations, as the route suites need it: the host's organization port, and one field
// mapping whose customer pack is bound to `ownerOrgId`.

const KIT_PACK_ID = 'org-kit-pack'
const KIT_FIELD_ID = 'ext_orgKitNote'

const hostServices = Object.freeze({
  multitableSheetOrgAuthority: Object.freeze({
    requiresOrganization: true,
    async missingOrganizations() { return [] },
    async assertSheetsInOrganization() {},
    async sheetsInOrganization({ sheetIds }) { return [...sheetIds] },
  }),
})

const packs = Object.freeze({
  [KIT_PACK_ID]: {
    packId: KIT_PACK_ID,
    packVersion: 1,
    extensionFields: [{ id: KIT_FIELD_ID, label: 'kit note', type: 'string', ownership: 'plm_system' }],
  },
})

function mappingOwnedBy(ownerOrgId) {
  return {
    packs,
    hostServices,
    configExtras: {
      stockPreparationExtFieldMapping: {
        packId: KIT_PACK_ID, mappingId: 'org-kit-mapping', mappingVersion: 1,
        mappings: [{ sourceColumn: 'Designer', target: KIT_FIELD_ID }],
      },
      stockPreparationCustomerPackOrgs: { bindings: [{ packId: KIT_PACK_ID, orgId: ownerOrgId }] },
    },
  }
}

module.exports = { KIT_PACK_ID, KIT_FIELD_ID, hostServices, mappingOwnedBy }
