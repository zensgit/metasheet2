import { computed, watch } from 'vue'

/**
 * Shared by the view components that edit their own settings in place (gallery, kanban, calendar, timeline, gantt,
 * hierarchy). Each keeps a local draft and a `pendingConfigKey` for the write it emitted; both belong to ONE view and
 * to a write the server accepted.
 *
 * - `viewId` changes ⇒ `resetDraft(true)`: the next view's stored config is shown, never the previous view's draft.
 * - `viewConfigRefusals` changes (the parent counts every settings write that was refused or failed) ⇒
 *   `resetDraft(false)`: the stored config is shown again instead of the value that was not saved.
 * - Either reset can change the field a drag or resize writes to, so `resetDraft` also cancels one in progress: it was
 *   started on the other field's dates.
 * - `viewSettingsLockedHint` (owner decision 2026-12-24, non-empty): this member may not change the view's shared
 *   settings — the component disables those controls with the hint as title and emits nothing.
 */
export function useViewConfigDraftGuard(
  props: Readonly<{ viewId?: string | null; viewSettingsLockedHint?: string | null; viewConfigRefusals?: number }>,
  resetDraft: (viewChanged: boolean) => void,
) {
  watch(() => props.viewId, () => resetDraft(true))
  watch(() => props.viewConfigRefusals, () => resetDraft(false))
  return {
    settingsLocked: computed(() => !!props.viewSettingsLockedHint),
    settingsLockedTitle: computed(() => props.viewSettingsLockedHint || undefined),
  }
}
