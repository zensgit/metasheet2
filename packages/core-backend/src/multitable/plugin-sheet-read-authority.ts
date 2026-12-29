import type { PluginSheetReadAuthority } from '../types/plugin'
import { loadFieldsForSheet } from './loaders'
import type { QueryFn } from './permission-service'
import { loadRowLevelReadDenyEnabledStrict } from './permission-service'
import { evaluateWebhookOwnerSheetAccess } from './webhook-delivery-authority'

/**
 * May this user read the WHOLE sheet: every row and every column that the sheet shows at all?
 *
 * The plugin records API reads as the plugin and has no user. A plugin that hands rows to a user, or moves them for
 * one, should ask this first. Composed from the readers the request paths use; every answer comes from the database, never
 * from a token. One column the user may not read refuses the sheet, administrators included; a sheet with row
 * restrictions is refused for everyone but administrators. `null` is the only refusal: it never says why, and a
 * check that fails is a refusal.
 *
 * `hiddenFieldIds` are the other columns of a readable sheet: the ones their definition hides from everyone and, with
 * ATTENDANCE_SESSION_ORG_ENFORCE_V1 on, the ones the attendance organization fence withholds. A stored key in neither
 * list is no column of the sheet (a restored row can carry one of a deleted column).
 */
export function createPluginSheetReadAuthority(query: QueryFn): PluginSheetReadAuthority {
  return {
    async authorize({ userId, sheetId }) {
      try {
        const admission = await evaluateWebhookOwnerSheetAccess(query, userId, sheetId, {
          requireManageAutomation: false,
          refuseHiddenSheet: true,
        })
        if (!admission.ok) return null
        const { access, capabilities } = admission
        // hasFullTableReadAccess reads the same switch but takes an unreadable one as off.
        if (!access.isAdminRole && (await loadRowLevelReadDenyEnabledStrict(query, sheetId))) return null
        const { hasFullTableReadAccess, loadReadableRecordFieldIdsForAccess } = await import('../routes/univer-meta')
        if (!(await hasFullTableReadAccess(undefined, query, sheetId, access, capabilities))) return null
        const readable = await loadReadableRecordFieldIdsForAccess(query, sheetId, access, capabilities)
        const columnIds = (await loadFieldsForSheet(query, sheetId)).map((field) => field.id)
        return { readableFieldIds: [...readable], hiddenFieldIds: columnIds.filter((id) => !readable.has(id)) }
      } catch {
        return null
      }
    },
  }
}
