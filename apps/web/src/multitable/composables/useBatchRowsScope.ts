import { computed, ref, watch, type Ref } from 'vue'

/** One pushed batch (its approval instance id) and the sheet and view its link opened. */
interface BatchRowsScope { instanceId: string; sheetId: string; viewId: string }

/**
 * `?batchRows=<approval id>`: the grid shows only that batch's records, in the view the link opened (or the one the
 * page opens when that view is gone). It lives in this page and its address only and is never written to a view.
 * Moving to another view or sheet ends it, and so does the page when it needs the whole table (`endBatchRows`).
 */
export function useBatchRowsScope(opts: {
  sheetId: Ref<string>
  viewId: Ref<string>
  /** What the route asks for. `batchRows` undefined means no batch. */
  route: () => { batchRows?: string; sheetId?: string; viewId?: string }
  /** The first sheet is still loading, so a view change is the page settling, not the user leaving. */
  opening: () => boolean
  /** The batch was left on this page: the address must stop naming it. */
  onEnd: () => void
}) {
  const fromRoute = (): BatchRowsScope | null => {
    const { batchRows, sheetId, viewId } = opts.route()
    return batchRows === undefined ? null : { instanceId: batchRows, sheetId: sheetId ?? '', viewId: viewId ?? '' }
  }
  const scope = ref<BatchRowsScope | null>(fromRoute())
  const covers = (sheetId: string, viewId: string) => scope.value?.sheetId === sheetId && scope.value.viewId === viewId
  const batchRows = computed(() => (covers(opts.sheetId.value, opts.viewId.value) ? scope.value?.instanceId : undefined))

  function endBatchRows() {
    if (!scope.value) return
    scope.value = null
    opts.onEnd()
  }

  watch([opts.sheetId, opts.viewId], ([sheetId, viewId], [previousSheetId, previousViewId]) => {
    // A scope that does not cover the page yet waits for the page to reach the route's view.
    if (!scope.value || !covers(previousSheetId, previousViewId) || covers(sheetId, viewId)) return
    // The linked view can be gone. The page then opens another view of the sheet, which must not show everything.
    if (opts.opening() && sheetId === scope.value.sheetId) scope.value = { ...scope.value, viewId }
    else endBatchRows()
  }, { flush: 'sync' })

  watch(() => { const next = opts.route(); return [next.batchRows, next.sheetId, next.viewId] }, () => { scope.value = fromRoute() })

  return { batchRows, endBatchRows }
}
