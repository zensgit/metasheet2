import type { PluginSheetOrgAuthority } from '../types/plugin'
import { tenantContext } from '../db/sharding/tenant-context'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { sheetsInsideFence } from '../org/object-org'
import { isOrgActive } from '../org/org-membership'
import { CrossOrgReferenceError } from '../org/reference-wall'
import type { QueryFn } from './permission-service'

/** The ids among these that no organization has: a deployment file that names organizations is checked with it. */
export interface PluginOrganizationLookup {
  missingOrganizations(orgIds: readonly string[]): Promise<string[]>
}

/**
 * Whose sheets does a job of a plugin use?
 *
 * The plugin records API reads as the plugin and knows only that the plugin owns a sheet, and one plugin can own sheets of
 * several organizations. A project id says only which one a sheet was made for. So the sheets are asked about, also where
 * no user is. Who may read a sheet is another question and is not answered here.
 *
 * It is also asked inside transactions of the plugin, so it has a query of its own, which uses their connection.
 */
export function createPluginSheetOrgAuthority(
  query: QueryFn, orgQuery: QueryFn = query,
): PluginSheetOrgAuthority & PluginOrganizationLookup {
  const canActFor = async (tenantId: string): Promise<boolean> => {
    const requestOrgId = tenantContext.getTenantId()
    return Boolean(tenantId) && (!requestOrgId || requestOrgId === tenantId) && isOrgActive(orgQuery, tenantId)
  }
  return {
    get requiresOrganization() { return isMultiOrgStrict() },
    async missingOrganizations(orgIds) {
      const { rows } = await orgQuery('SELECT org_id FROM orgs WHERE org_id = ANY($1::text[])', [[...orgIds]])
      const found = new Set((rows as Array<{ org_id: string }>).map((row) => row.org_id))
      return orgIds.filter((orgId) => !found.has(orgId))
    },
    async sheetsInOrganization({ tenantId, sheetIds }) {
      if (!isMultiOrgStrict()) return [...sheetIds]
      return (await canActFor(tenantId)) ? [...(await sheetsInsideFence(orgQuery, sheetIds, { actingOrgId: tenantId }))] : []
    },
    async assertSheetsInOrganization({ tenantId, sheetIds, storedSheetIds = [] }) {
      if (!isMultiOrgStrict()) return
      if (!(await canActFor(tenantId))) throw new CrossOrgReferenceError()
      const inside = await sheetsInsideFence(orgQuery, sheetIds, { actingOrgId: tenantId })
      const others = sheetIds.filter((id) => !inside.has(id))
      if (others.length === 0) return
      // A setting may keep the name of a sheet that is gone. Elsewhere an id no sheet has is refused like a foreign one: the
      // id of a plugin table follows from the names of its project and object, and the table may be made later.
      if (others.some((id) => !storedSheetIds.includes(id))) throw new CrossOrgReferenceError()
      const { rows } = await orgQuery('SELECT EXISTS (SELECT 1 FROM meta_sheets WHERE id = ANY($1::text[])) AS taken', [others])
      if ((rows[0] as { taken?: boolean } | undefined)?.taken !== false) throw new CrossOrgReferenceError()
    },
  }
}
