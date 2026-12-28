import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { useFeatureFlags } from '../../stores/featureFlags'
import type { MultitableApiClient, RowFillRule } from '../api/client'

export function useRowFills(client: MultitableApiClient, sheetId: Ref<string>) {
  const flags = useFeatureFlags()
  const rowFills = shallowRef<RowFillRule[]>([])
  const revision = ref(0)
  const enabledSheet = computed(() => (
    flags.hasFeature('integrationAutomationRowFill')
    && flags.hasFeature('integrationAutomationCallConnection')
    && flags.hasFeature('automationStepOutputs')
    && flags.hasFeature('integrationAutomationRowWriteBack')
      ? sheetId.value : ''
  ))
  watch([enabledSheet, revision], async ([sheet], _, onCleanup) => {
    rowFills.value = []
    if (!sheet) return
    let current = true
    onCleanup(() => { current = false })
    try {
      const listed = await client.listRowFills(sheet)
      if (current) rowFills.value = listed
    } catch {
      // A missing list just leaves the menu entry out.
    }
  }, { immediate: true })
  return { rowFills, refreshRowFills: () => { revision.value += 1 } }
}
