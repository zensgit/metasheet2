import { tenantContext } from '../db/sharding/tenant-context'
import type { PluginSheetReadAuthority } from '../types/plugin'
import { loadFieldsForSheet } from './loaders'
import type { QueryFn } from './permission-service'
import { loadRowLevelReadDenyEnabledStrict } from './permission-service'
import { evaluateWebhookOwnerSheetAccess } from './webhook-delivery-authority'

export function createPluginSheetReadAuthority(query: QueryFn): PluginSheetReadAuthority {
  return {
    async authorize({ userId, sheetId, purpose }) {
      try {
        // Strict mode fences a sheet to one organization: the one this work is for, the request's or the job's. The fence
        // reaches nothing when none is named, so without this everybody was refused there.
        const admission = await evaluateWebhookOwnerSheetAccess(query, userId, sheetId, {
          requireManageAutomation: false,
          refuseHiddenSheet: true,
          actingOrgId: tenantContext.getTenantId() || undefined,
        })
        if (!admission.ok) return null
        const { access, capabilities } = admission
        if (!access.isAdminRole && (await loadRowLevelReadDenyEnabledStrict(query, sheetId))) return null
        const { hasFullTableReadAccess, loadReadableRecordFieldIdsForAccess } = await import('../routes/univer-meta')
        if (purpose !== 'target-lookup' && !(await hasFullTableReadAccess(undefined, query, sheetId, access, capabilities))) return null
        const readable = await loadReadableRecordFieldIdsForAccess(query, sheetId, access, capabilities)
        const columnIds = (await loadFieldsForSheet(query, sheetId)).map((field) => field.id)
        return { readableFieldIds: [...readable], hiddenFieldIds: columnIds.filter((id) => !readable.has(id)) }
      } catch {
        return null
      }
    },
  }
}
