<template>
  <div class="range-toolbar" data-test="grid-range-toolbar">
    <label>{{ zh ? '填充方式' : 'Fill mode' }}
      <select :value="mode" :disabled="busy" data-test="range-mode" @change="changeMode">
        <option value="copy">{{ zh ? '复制' : 'Copy' }}</option>
        <option value="series">{{ zh ? '等差序列' : 'Series' }}</option>
      </select>
    </label>
    <button :disabled="busy || !selected" data-test="range-copy" @click="$emit('copy')">{{ zh ? '复制选区' : 'Copy range' }}</button>
    <button :disabled="busy || !selected" data-test="range-paste" @click="$emit('paste')">{{ zh ? '粘贴到选区' : 'Paste range' }}</button>
    <span>{{ zh ? '拖动或 Shift 选区，再拖右下角填充。最多 1,000 格；填充不支持撤销。' : 'Drag or Shift-select, then drag the corner to fill. Up to 1,000 cells; range writes cannot be undone here.' }}</span>
    <span v-if="hasDemandDates">{{ zh ? '填入的需求日期会保存为人工指定值。' : 'Filled demand dates are saved as manual overrides.' }}</span>
    <span v-if="busy && status === 'PASTE_BUSY'" role="status" data-test="range-status">{{ message }}</span>
    <span v-else-if="busy" role="status">{{ zh ? '处理中…' : 'Working…' }}</span>
    <span v-else-if="status" role="status" data-test="range-status">{{ message }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { FillMode } from '../utils/grid-range-fill'
const props = defineProps<{ mode: FillMode; busy: boolean; selected: boolean; status: string; zh: boolean; hasDemandDates?: boolean }>()
const emit = defineEmits<{ (e: 'update:mode', value: FillMode): void; (e: 'copy'): void; (e: 'paste'): void }>()
function changeMode(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'copy' || value === 'series') emit('update:mode', value)
}
const message = computed(() => {
  const pairs: Record<string, [string, string]> = {
    DONE: ['填充已保存（不支持选区撤销）。', 'Range saved (range undo is unavailable).'],
    COPIED: ['选区已复制。', 'Range copied.'],
    STALE: ['数据或视图已变化，请重新选择。', 'Data or view changed. Select the range again.'],
    RANGE_STALE: ['数据版本已变化，请刷新后重新选择。', 'Data changed. Refresh and select again.'],
    RANGE_REFRESH_REQUIRED: ['填充已保存，但显示刷新失败；请刷新核对，无需重复提交。', 'Range saved, but display refresh failed. Refresh to check; do not resubmit.'],
    READ_ONLY: ['选区含不可写单元格，未提交。', 'Range contains read-only cells; nothing submitted.'],
    RANGE_READ_ONLY: ['选区含不可写单元格，未提交。', 'Range contains read-only cells; nothing submitted.'],
    DONE_PLM_SKIPPED: ['已保存；PLM 系统列只读，已跳过（不支持选区撤销）。', 'Saved; PLM-system columns are read-only and were skipped (range undo is unavailable).'],
    DATES_SKIPPED: ['源需求日期无法确认，已跳过，未提交。', 'Unresolved demand dates were skipped. Nothing was submitted.'],
    PLM_DATES_SKIPPED: ['只读的 PLM 系统列和无法确认的需求日期均已跳过，未提交。', 'Read-only PLM-system columns and unresolved demand dates were skipped. Nothing was submitted.'],
    DONE_DATES_SKIPPED: ['其他单元格已保存，已跳过无法确认的需求日期（不支持选区撤销）。', 'Range saved. Unresolved demand dates were skipped (range undo is unavailable).'],
    DONE_PLM_DATES_SKIPPED: ['其他单元格已保存，已跳过只读的 PLM 系统列和无法确认的需求日期（不支持选区撤销）。', 'Range saved. Read-only PLM-system columns and unresolved demand dates were skipped (range undo is unavailable).'],
    READ_ONLY_PLM_SYSTEM: ['选区只含 PLM 系统列（只读），未提交。', 'Only read-only PLM-system columns selected; nothing submitted.'],
    REQUIRED_FIELD: ['必填字段不能清空，未提交。', 'Required fields cannot be cleared. Nothing submitted.'],
    REQUIRED_AND_PLM: ['必填字段不能清空，PLM 系统列只读，未提交。', 'Required fields cannot be cleared and PLM columns are read-only. Nothing submitted.'],
    DATES_REQUIRED_SKIPPED: ['必填字段不能清空，需求日期无法确认，均已跳过，未提交。', 'Blank entries in required fields and unresolved demand dates were skipped. Nothing was submitted.'],
    DONE_DATES_REQUIRED_SKIPPED: ['已跳过必填字段的空值和无法确认的需求日期，其余可写的修改已保存。', 'Blank entries in required fields and unresolved demand dates were skipped. Other writable changes were saved.'],
    DONE_REQUIRED_SKIPPED: ['必填字段不能清空，已跳过空值并保存其余修改。', 'Required fields cannot be cleared. Blank entries were skipped and other changes saved.'],
    DONE_REQUIRED_AND_PLM_SKIPPED: ['已跳过必填字段的空值和只读 PLM 系统列，其余修改已保存。', 'Skipped blank entries in required fields and read-only PLM columns. Other changes saved.'],
    TOO_LARGE: ['单次最多填写 1,000 格。', 'Limit: 1,000 destination cells.'],
    INVALID_SERIES: ['仅支持数字或日期的等差序列。', 'Use constant-step numeric or date series.'],
    INCOMPATIBLE_TYPE: ['源与目标字段类型不匹配。', 'Source and destination field types differ.'],
    INVALID_VALUE: ['有值不符合目标字段规则，未提交。', 'A value is invalid for its destination; nothing submitted.'],
    INVALID_CLIPBOARD: ['剪贴板不是有效的矩形表格。', 'Clipboard is not a valid rectangular table.'],
    PASTE_SIZE_MISMATCH: ['剪贴板的行列数与所选区域不匹配，请调整选区后重试。', 'Clipboard dimensions do not fit the selected range. Adjust the selection and try again.'],
    OUT_OF_BOUNDS: ['目标超出已加载的可见单元格。', 'Destination exceeds loaded visible cells.'],
    CLIPBOARD: ['无法访问剪贴板，请检查浏览器权限。', 'Clipboard unavailable. Check browser permissions.'],
    PASTE_BUSY: ['正在处理上一次操作，请稍候', 'Still working on the previous operation. Please wait.'],
    PASTE_NO_TARGET: ['请先选中要粘贴的单元格', 'Select the cells to paste into first.'],
    CLIPBOARD_EMPTY: ['剪贴板里没有可粘贴的文字，未做任何修改', 'The clipboard has no text to paste; nothing was changed.'],
    CLIPBOARD_USE_SHORTCUT: ['当前环境请直接按 Ctrl+V（Mac 为 ⌘V）粘贴到选区', 'Press Ctrl+V (⌘V on Mac) to paste into the range here.'],
  }
  const pair = pairs[props.status] ?? ['操作未确认成功，请刷新核对后再试。', 'Operation not confirmed. Refresh and check before retrying.']
  return pair[props.zh ? 0 : 1]
})
</script>

<style scoped>
.range-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; background: #f4f7ff; font-size: 12px; }
.range-toolbar label { display: flex; align-items: center; gap: 6px; }
.range-toolbar button, .range-toolbar select { border: 1px solid #b8c6e4; border-radius: 4px; padding: 4px 8px; background: white; }
.range-toolbar button:disabled { opacity: .5; }
</style>
