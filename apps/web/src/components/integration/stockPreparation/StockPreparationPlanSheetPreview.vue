<template>
  <section class="sp-sheet-preview" data-testid="stock-prep-plan-sheet-preview" :aria-label="isZh ? '备料多维表预览' : 'Preparation sheet preview'">
    <header>
      <h5><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M10 4v16"/></svg>{{ isZh ? '备料多维表预览' : 'Preparation sheet preview' }}</h5>
      <span>{{ isZh ? `本页 ${rows.length} 行 · 尚未写入` : `${rows.length} rows on this page · not written` }}</span>
    </header>
    <div class="sp-sheet-scroll" tabindex="0" role="region" :aria-label="isZh ? '查看预览列' : 'Review preview columns'">
      <table>
        <thead><tr>
          <th scope="col">{{ isZh ? '物料 / 图号' : 'Material / drawing' }}</th>
          <th scope="col">{{ isZh ? '物料信息' : 'Material details' }}</th>
          <th scope="col">{{ isZh ? '原数量' : 'Original quantity' }}</th>
          <th scope="col">{{ isZh ? '本批变动' : 'Batch change' }}</th>
          <th scope="col">{{ isZh ? '预计数量' : 'Projected quantity' }}</th>
          <th scope="col">{{ isZh ? '变更记录' : 'Change note' }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key" :data-effect="row.tone" data-testid="stock-prep-plan-sheet-row">
            <td><StockPreparationPlanRecordKey :value="row.material" :project-no="projectNo" :is-zh="isZh" /></td>
            <td><span v-for="(field, i) in row.details" :key="i" class="sp-sheet-detail">{{ field }}</span><template v-if="!row.details.length">—</template></td>
            <td :data-label="isZh ? '原数量' : 'Original quantity'">{{ row.before }}</td>
            <td :data-label="isZh ? '本批变动' : 'Batch change'"><span class="sp-sheet-mark">{{ row.label }}</span></td>
            <td class="sp-sheet-quantity" :data-label="isZh ? '预计数量' : 'Projected quantity'">{{ row.quantity }}</td>
            <td>{{ row.note }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script lang="ts">
export interface SheetPreviewRow {
  number: number
  key: string
  material: string
  details: string[]
  before: string
  label: string
  quantity: string
  note: string
  tone: 'base' | 'update' | 'append' | 'defer' | 'review'
}
</script>
<script setup lang="ts">
import StockPreparationPlanRecordKey from './StockPreparationPlanRecordKey.vue'
defineProps<{ rows: SheetPreviewRow[]; projectNo: string; isZh: boolean }>()
</script>

<style scoped>
.sp-sheet-preview { container: sp-sheet-preview / inline-size; color: var(--ms-text-1); min-width: 0; }
header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin: 10px 0; }
h5 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 16px; }
svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; }
header span, .sp-sheet-detail { color: var(--ms-text-2); font-size: 12px; }
.sp-sheet-detail { display: block; overflow-wrap: anywhere; }
.sp-sheet-scroll { overflow: auto; border: 1px solid var(--ms-border-1, #e3e9f1); border-radius: 8px; }
table { width: 100%; min-width: 650px; border-collapse: collapse; font-size: 13px; background: var(--ms-bg-card); }
th, td { padding: 9px 12px; vertical-align: top; text-align: start; line-height: 1.55; border-bottom: 1px solid var(--ms-border-1, #e3e9f1); }
thead { color: var(--ms-text-2); background: var(--ms-bg-page); }
tbody tr:last-child td { border-bottom: 0; }
.sp-sheet-quantity { font-weight: 650; }
td:nth-child(3), td:nth-child(5) { font-variant-numeric: tabular-nums; }
tr[data-effect="append"] { background: var(--sp-selected, var(--ms-bg-page)); }
tr[data-effect="append"] .sp-sheet-mark, tr[data-effect="update"] .sp-sheet-mark { color: var(--sp-accent, var(--ms-color-primary)); }
tr[data-effect="defer"] .sp-sheet-mark, tr[data-effect="review"] .sp-sheet-mark { color: var(--ms-text-1); background: color-mix(in srgb, var(--ms-color-warning) 15%, transparent); border-radius: 4px; padding: 1px 5px; }
@container sp-sheet-preview (max-width: 650px) {
  table, tbody { display: block; width: 100%; min-width: 0; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  tr { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; padding: 10px; }
  tr + tr { border-top: 1px solid var(--ms-border-1, #e3e9f1); }
  td { min-width: 0; padding: 0; border: 0; overflow-wrap: anywhere; }
  td:nth-child(2) { grid-column: span 2; text-align: end; }
  td[data-label]::before { content: attr(data-label); display: block; color: var(--ms-text-2); font-size: 12px; font-weight: 400; }
  td:last-child { grid-column: 1 / -1; padding-top: 6px; border-top: 1px dashed var(--ms-border-1, #e3e9f1); }
}
</style>
