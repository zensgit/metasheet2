// Mounts the REAL MetaGridTable with synthetic rows and a stand-in for the workbench's row clipboard, so Playwright can
// drive the row menu with real focus, scrolling and clipboard events (jsdom has none of the three).
import 'element-plus/dist/index.css'
import '../src/styles/tokens.css'
import { createApp, h, ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import { manualRowLabel } from '../src/multitable/utils/manual-row-labels'
import type { MetaField, MetaRecord } from '../src/multitable/types'

declare global {
  interface Window { __ROW_MENU__?: unknown[][] }
}

const visibleFields: MetaField[] = [['code', '图号'], ['name', '名称'], ['spec', '规格型号'], ['parent', '父组件']]
  .map(([id, name]) => ({ id, name, type: 'string' }))
const rows: MetaRecord[] = Array.from({ length: 14 }, (_, i) => ({
  id: `r${i}`, version: 1, data: { code: `SYN-${100 + i}`, name: `合成件 ${i + 1}`, spec: `M${i + 4}`, parent: 'SYN-A' },
}))
const waiting = ref(0)
const log: unknown[][] = []
window.__ROW_MENU__ = log
useLocale().setLocale('zh-CN')

createApp({
  render: () => h(MetaGridTable, {
    rows, visibleFields, sortRules: [], loading: false, currentPage: 1, totalPages: 1, startIndex: 0, totalRows: rows.length,
    canEdit: true, canDelete: true, canComment: true, enableMultiSelect: true, searchText: '', rowDensity: 'normal',
    contextMenuEnabled: true, canCopyAsNewRow: true, canCopyManualSibling: true, canAddManualChild: true, canPrefillManualRow: true,
    // The second row stands for a top-level row without a drawing number.
    manualRowMenuApplicability: (id: string) => id === 'r1' ? {
      sibling: { applicable: false, reason: manualRowLabel('reason.menuSibling', true) },
      child: { applicable: false, reason: manualRowLabel('reason.menuChild', true) },
    } : { sibling: { applicable: true }, child: { applicable: true } },
    manualRowCreate: true, pasteRowCount: waiting.value,
    onCopyRows: (ids: string[]) => { waiting.value = ids.length; log.push(['copy', ids]) },
    onPasteRows: (source: string) => { log.push(['paste', source]) },
    onPatchCell: (...args: unknown[]) => { log.push(['patch', ...args]) },
  }),
}).mount('#app')
