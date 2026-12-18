import { shallowRef, watch } from 'vue'
import type { StockPrepDemandDate, StockPrepDemandDateResult } from '../api/client'

export interface GridDemandDates {
  fieldId: string
  byRecord: Map<string, StockPrepDemandDate>
}

export function useStockPrepDemandDates(
  scope: () => { sheetId: string; recordIds: string[] } | null,
  captureSession: () => () => boolean,
  load: (sheetId: string, recordIds: string[], signal: AbortSignal) => Promise<StockPrepDemandDateResult>,
) {
  const result = shallowRef<GridDemandDates | null>(null)
  watch(scope, async (current, _, onCleanup) => {
    result.value = null
    if (!current?.recordIds.length) return
    const controller = new AbortController()
    const sessionCurrent = captureSession()
    onCleanup(() => controller.abort())
    const byRecord = new Map<string, StockPrepDemandDate>()
    let fieldId: string | null = null
    try {
      for (let start = 0; start < current.recordIds.length; start += 200) {
        if (controller.signal.aborted || !sessionCurrent()) return
        const ids = current.recordIds.slice(start, start + 200)
        const batch = await load(current.sheetId, ids, controller.signal)
        if (!batch.available || !batch.manualDateFieldId || (fieldId && batch.manualDateFieldId !== fieldId)) return
        fieldId = batch.manualDateFieldId
        const requested = new Set(ids)
        for (const date of batch.dates) {
          if (requested.has(date.recordId)) byRecord.set(date.recordId, date)
        }
      }
      if (fieldId && !controller.signal.aborted && sessionCurrent()) result.value = { fieldId, byRecord }
    } catch {
      // A failed or superseded read leaves raw manual cells available for editing.
    }
  }, { immediate: true })
  return result
}
