// Core table chrome string table — single source for MetaToolbar.vue and
// MetaGridTable.vue (T3A1) localization.
//
// EN + ZH both explicit (same convention as workbench-labels.ts; unlike
// category-labels.ts where the data layer is English and we only translate).
// Components read `useLocale().isZh` and call `metaCoreLabel(key, isZh)` for
// static strings, or the interpolation helpers below for strings with
// counts / field names / type-driven variants.
//
// Scope: see docs/development/multitable-t3a-core-table-i18n-development-20260519.md.
// T3A1 = core table chrome only (toolbar + grid). Cell-editor strings are
// T3A2 and are intentionally absent here (no dead keys, per MD §7.6).
//
// NOT translated (user/data values): field names, option values, group
// values, view names, record values, ids, URLs, emails, phone examples,
// backend free-form errors. The only group label localized is the synthetic
// "(No value)" fallback (see groupNoValue / MetaGridTable __ungrouped__).

export type MetaCoreLabelKey =
  // --- Shared presence chrome (T3E-1) ---
  | 'presence.collaboratingNow'
  // --- MetaToolbar static ---
  | 'toolbar.aria'
  | 'toolbar.fields'
  | 'toolbar.sort'
  | 'toolbar.sortAsc' | 'toolbar.sortDesc'        // F1: sort-direction options
  | 'toolbar.addSort' | 'toolbar.apply'
  | 'toolbar.filter' | 'toolbar.where' | 'toolbar.all' | 'toolbar.any'
  | 'toolbar.conditionsMatch'
  | 'toolbar.filterField' | 'toolbar.filterOperator' | 'toolbar.filterValue'  // F4: filter aria
  | 'toolbar.noValueNeeded' | 'toolbar.chooseOption' | 'toolbar.noOptions'
  | 'toolbar.checkedTrue' | 'toolbar.uncheckedFalse'
  | 'toolbar.addFilter' | 'toolbar.clearAll'
  | 'toolbar.addCondition' | 'toolbar.addGroup' | 'toolbar.removeGroup' | 'toolbar.groupBadge'
  | 'toolbar.applyFilterChanges' | 'toolbar.applyFilters' | 'toolbar.stagedHint'
  | 'toolbar.group' | 'toolbar.none'
  | 'view.settingsLocked' | 'view.settingsLockedPersonal'
  // Nested / multi-level grouping picker (ordered 1-3 levels)
  | 'toolbar.groupThenBy' | 'toolbar.groupAddLevel' | 'toolbar.groupRemoveLevel'
  | 'toolbar.undo' | 'toolbar.undoTitle'          // F3: aria vs shortcut-bearing title
  | 'toolbar.redo' | 'toolbar.redoTitle'
  | 'toolbar.searchPlaceholder' | 'toolbar.searchAria' | 'toolbar.clearSearch'
  | 'toolbar.rowHeight' | 'toolbar.rows'
  | 'toolbar.autoFitColumns' | 'toolbar.fit'
  | 'toolbar.print' | 'toolbar.printGrid'
  | 'toolbar.importRecords' | 'toolbar.import'
  | 'toolbar.exportCsv' | 'toolbar.exportExcel' | 'toolbar.exportExcelXlsx' | 'toolbar.exportXlsx'
  | 'toolbar.newRecord'
  // --- Export options dialog (A2: column/row selection) ---
  | 'export.title' | 'export.close' | 'export.columns' | 'export.selectAll' | 'export.clearAll'
  | 'export.rowScope' | 'export.allRows' | 'export.selectedRows'
  | 'export.format' | 'export.formatCsv' | 'export.formatXlsx'
  | 'export.noColumns' | 'export.cancel' | 'export.confirm' | 'export.openAria'
  // --- Row density ---
  | 'density.compact' | 'density.normal' | 'density.expanded'
  // --- MetaGridTable static ---
  | 'grid.aria'
  | 'grid.setField' | 'grid.setFieldAria'
  | 'grid.clearField' | 'grid.clearFieldAria'
  | 'grid.deleteSelected' | 'grid.deleteSelectedAria'
  | 'grid.batchRestore' | 'grid.batchRestoreAria'
  | 'grid.clear' | 'grid.clearSelection'
  | 'grid.noRecordsTitle'
  | 'grid.noRecordsHintPrefix' | 'grid.noRecordsHintAction' | 'grid.noRecordsHintSuffix'
  | 'grid.addRecordInline'
  | 'grid.freezeUpToColumn' | 'grid.unfreezeColumns'
  | 'grid.freezeUpToRow' | 'grid.unfreezeRows'
  | 'grid.aggregateTooLarge'
  | 'grid.noMatchingTitle' | 'grid.noMatchingHint'
  | 'grid.collapseRow' | 'grid.expandRow'
  // --- Record inspector v3 (design 2026-09-05, §1.1 explicit-open): row-number expand icon that
  //     opens the record inspector — distinct from grid.expandRow above, which toggles the
  //     pre-existing inline row-detail preview and is unrelated to the inspector panel.
  | 'grid.openRecord'
  | 'grid.contextComments' | 'grid.contextCopyCell' | 'grid.contextCopyRange'
  | 'grid.contextEditCell' | 'grid.contextPaste' | 'grid.contextPasteRange'
  | 'grid.contextRowsCopied' | 'grid.contextRowsCopiedText' | 'grid.contextRowsCopiedInApp' | 'grid.contextRowsNotPasted'
  | 'grid.contextCopied' | 'grid.contextClipboardError' | 'grid.contextClipboardEmpty'
  | 'grid.contextCopyPending' | 'grid.contextCopyUncertain'
  | 'grid.contextPasteShortcut' | 'grid.contextTargetChanged' | 'grid.contextPasteInvalid'
  // --- Record locking (design #2278 follow-up) ---
  | 'grid.lockRow' | 'grid.unlockRow' | 'grid.lockedIndicator'
  | 'grid.errorLockRow' | 'grid.errorUnlockRow'
  | 'grid.prev' | 'grid.next' | 'grid.loading'
  | 'grid.pageSize' | 'grid.pageSizeAria'
  | 'grid.jumpToRow' | 'grid.jumpToRowAria' | 'grid.jumpToRowGo'
  | 'grid.jumpToLastRow' | 'grid.jumpToLastRowTitle' | 'grid.lastPageCollapsed'
  | 'grid.errorLoadViewData'
  | 'grid.errorEditRowBlocked' | 'grid.errorDeleteRowBlocked'
  | 'grid.errorContextRequired'
  | 'grid.copyUnconfirmed' | 'grid.errorCreateRecord' | 'grid.errorDeleteRecord' | 'grid.errorDuplicateRecord'
  | 'grid.errorCellUpdatedElsewhere' | 'grid.errorPatchCell' | 'grid.errorRequiredField' | 'grid.errorSessionChanged'
  | 'grid.errorReplayChangedElsewhere' | 'grid.errorReplayNotDone'
  | 'grid.errorRecordVersionUnavailable' | 'grid.errorPatchFailed'
  // --- MetaCellEditor static (T3A2) ---
  | 'cell.editing'
  | 'cell.barcodePlaceholder' | 'cell.qrcodePlaceholder' | 'cell.locationPlaceholder'
  // --- dateTime editor (客户反馈 2026-09-24 #4c): text-box placeholder + the values-free invalid-draft error ---
  | 'cell.dateTimePlaceholder' | 'cell.dateTimeInvalid' | 'cell.dateTimePick'
  | 'cell.yes' | 'cell.no' | 'cell.clear'
  | 'cell.noAttachments' | 'cell.clearAll'
  | 'cell.uploadFailed' | 'cell.removeFailed' | 'cell.clearFailed' | 'cell.clearPartial'
  // --- MetaCellEditor AI shortcut run button (A3-T6) ---
  | 'cell.aiRun' | 'cell.aiRunning'
  // --- Linked-record popover (A3): clickable link chip → foreign record peek ---
  | 'linkedRecord.title'
  | 'linkedRecord.loading'
  | 'linkedRecord.error'
  | 'linkedRecord.close'
  | 'linkedRecord.empty'
  // --- Rich-longText in-cell @mention (B5) ---
  | 'mention.suggestionsAria'
  // #5795: server-side, term-required mention search prompt.
  | 'mention.typeToSearch'
  // --- Rich-longText editor chrome aria (B5 i18n fix — was unconditional zh) ---
  | 'richText.toolbarAria' | 'richText.contentAria'
  // --- Auth chrome (file-location closure tightening per #1803) ---
  | 'auth.notAuthenticated'
  // --- Realtime record documents ---
  | 'yjs.clientOutdated'
  | 'yjs.recordLocked'
  | 'yjs.invalidChange'

const META_CORE_LABELS: Record<MetaCoreLabelKey, { en: string; zh: string }> = {
  'presence.collaboratingNow': { en: 'Collaborating now', zh: '正在协作' },

  'toolbar.aria': { en: 'Grid toolbar', zh: '表格工具栏' },
  'toolbar.fields': { en: 'Fields', zh: '字段' },
  'toolbar.sort': { en: 'Sort', zh: '排序' },
  // F1 + user-confirmed: en keeps the alphabet arrows, zh uses 升序/降序.
  'toolbar.sortAsc': { en: 'A → Z', zh: '升序' },
  'toolbar.sortDesc': { en: 'Z → A', zh: '降序' },
  'toolbar.addSort': { en: '+ Add sort', zh: '+ 添加排序' },
  'toolbar.apply': { en: 'Apply', zh: '应用' },
  'toolbar.filter': { en: 'Filter', zh: '筛选' },
  'toolbar.where': { en: 'Where', zh: '当' },
  'toolbar.all': { en: 'all', zh: '全部' },
  'toolbar.any': { en: 'any', zh: '任一' },
  'toolbar.conditionsMatch': { en: 'conditions match', zh: '条件匹配' },
  // F4: filter-control aria labels (§3.1 in-scope; absent from §5.1 key table).
  'toolbar.filterField': { en: 'Filter field', zh: '筛选字段' },
  'toolbar.filterOperator': { en: 'Filter operator', zh: '筛选运算符' },
  'toolbar.filterValue': { en: 'Filter value', zh: '筛选值' },
  'toolbar.noValueNeeded': { en: 'no value needed', zh: '无需填写值' },
  'toolbar.chooseOption': { en: 'Choose option...', zh: '选择选项...' },
  'toolbar.noOptions': { en: 'No options', zh: '无可用选项' },
  'toolbar.checkedTrue': { en: 'checked / true', zh: '已勾选 / true' },
  'toolbar.uncheckedFalse': { en: 'unchecked / false', zh: '未勾选 / false' },
  'toolbar.addFilter': { en: '+ Add filter', zh: '+ 添加筛选' },
  'toolbar.clearAll': { en: 'Clear all', zh: '全部清除' },
  'toolbar.addCondition': { en: '+ Add condition', zh: '+ 添加条件' },
  'toolbar.addGroup': { en: '+ Add condition group', zh: '+ 添加条件组' },
  'toolbar.removeGroup': { en: 'Remove group', zh: '删除条件组' },
  'toolbar.groupBadge': { en: 'group', zh: '条件组' },
  'toolbar.applyFilterChanges': { en: 'Apply filter changes', zh: '应用筛选更改' },
  'toolbar.applyFilters': { en: 'Apply filters', zh: '应用筛选' },
  'toolbar.stagedHint': {
    en: 'Filter changes are staged until applied.',
    zh: '筛选更改将在应用后生效。',
  },
  // Owner decision 2026-12-24: a member with a read grant on a view does not change its shared settings.
  'view.settingsLocked': {
    en: 'Only people with edit rights on this view can change its settings.',
    zh: '此视图的设置只能由对它有编辑权限的人修改。',
  },
  'view.settingsLockedPersonal': {
    en: 'Only people with edit rights on this view can change its settings. To filter, sort, group or hide columns for yourself, turn on "My view".',
    zh: '此视图的设置只能由对它有编辑权限的人修改。只想自己筛选、排序、分组或隐藏列，请开启「个人视图」。',
  },
  'toolbar.group': { en: 'Group', zh: '分组' },
  'toolbar.none': { en: 'None', zh: '无' },
  'toolbar.groupThenBy': { en: 'then by', zh: '然后按' },
  'toolbar.groupAddLevel': { en: '+ Add grouping level', zh: '+ 添加分组层级' },
  'toolbar.groupRemoveLevel': { en: 'Remove this level', zh: '移除此层级' },
  'toolbar.undo': { en: 'Undo', zh: '撤销' },
  // F3: keep the physical-key shortcut literal (workbench-labels.ts kbd.* convention).
  'toolbar.undoTitle': { en: 'Undo (Ctrl+Z)', zh: '撤销 (Ctrl+Z)' },
  'toolbar.redo': { en: 'Redo', zh: '重做' },
  'toolbar.redoTitle': { en: 'Redo (Ctrl+Y)', zh: '重做 (Ctrl+Y)' },
  'toolbar.searchPlaceholder': { en: 'Search records...', zh: '搜索记录...' },
  'toolbar.searchAria': { en: 'Search records', zh: '搜索记录' },
  'toolbar.clearSearch': { en: 'Clear search', zh: '清除搜索' },
  'toolbar.rowHeight': { en: 'Row height', zh: '行高' },
  // user-confirmed: button text en stays "Rows"; zh uses 行高 (单字 "行" 歧义).
  'toolbar.rows': { en: 'Rows', zh: '行高' },
  'toolbar.autoFitColumns': { en: 'Auto-fit columns', zh: '自动适应列宽' },
  'toolbar.fit': { en: 'Fit', zh: '适应' },
  'toolbar.print': { en: 'Print', zh: '打印' },
  'toolbar.printGrid': { en: 'Print grid', zh: '打印表格' },
  'toolbar.importRecords': { en: 'Import records', zh: '导入记录' },
  'toolbar.import': { en: 'Import', zh: '导入' },
  'toolbar.exportCsv': { en: 'Export CSV', zh: '导出 CSV' },
  'toolbar.exportExcel': { en: 'Export Excel', zh: '导出 Excel' },
  'toolbar.exportExcelXlsx': { en: 'Export Excel (.xlsx)', zh: '导出 Excel (.xlsx)' },
  'toolbar.exportXlsx': { en: 'Export XLSX', zh: '导出 XLSX' },
  'export.title': { en: 'Export options', zh: '导出选项' },
  'export.close': { en: 'Close', zh: '关闭' },
  'export.columns': { en: 'Columns', zh: '列' },
  'export.selectAll': { en: 'Select all', zh: '全选' },
  'export.clearAll': { en: 'Clear all', zh: '清空' },
  'export.rowScope': { en: 'Rows', zh: '行' },
  // A10 phase 1(客户反馈 2026-09-24 #8):这个选项走服务端路由(client.exportSheet),导出的
  // 是这个视图按当前视图筛选/排序过滤后的全量记录,不是「已加载到本地网格的那一页」——旧文案
  // 「全部已加载行」正好说反了(MultitableWorkbench.vue 的 openExportDialog 注释)。
  // S2(2026-09-26 对抗评审):不能写成「按当前筛选」——工具栏的搜索框(searchText)不会跟着
  // 发给导出路由(client.ts exportSheet 的参数只有 sheetId/viewId/fieldIds/format,没有 search;
  // export-xlsx 路由本身也不接收 search),所以文案必须明说「不含搜索」,否则用户会以为搜索词
  // 也筛过了。
  'export.allRows': {
    en: 'All rows in this view (view filter, search not applied)',
    zh: '当前视图的全部行（按视图筛选，不含搜索）',
  },
  'export.selectedRows': { en: 'Selected rows only', zh: '仅选中行' },
  'export.format': { en: 'Format', zh: '格式' },
  'export.formatCsv': { en: 'CSV', zh: 'CSV' },
  'export.formatXlsx': { en: 'Excel (.xlsx)', zh: 'Excel (.xlsx)' },
  'export.noColumns': { en: 'Select at least one column to export.', zh: '请至少选择一列导出。' },
  'export.cancel': { en: 'Cancel', zh: '取消' },
  'export.confirm': { en: 'Export', zh: '导出' },
  'export.openAria': { en: 'Export options', zh: '导出选项' },
  'toolbar.newRecord': { en: '+ New Record', zh: '+ 新建记录' },

  'density.compact': { en: 'Compact', zh: '紧凑' },
  'density.normal': { en: 'Normal', zh: '标准' },
  'density.expanded': { en: 'Expanded', zh: '宽松' },

  // W1 G-10: '数据表格' normalized to the dictionary noun '数据表' (Sheet) — avoids a second word
  // for the same concept next to 'rail.treeLabel' ('数据表与视图') and the workbench toasts.
  'grid.aria': { en: 'Data grid', zh: '数据表' },
  'grid.setField': { en: 'Bulk fill / edit', zh: '批量填写/修改' },
  'grid.setFieldAria': { en: 'Bulk fill or edit selected records', zh: '批量填写或修改所选记录' },
  'grid.clearField': { en: 'Clear field', zh: '清空字段' },
  'grid.clearFieldAria': { en: 'Clear field on selected records', zh: '清空所选记录的字段' },
  'grid.deleteSelected': { en: 'Delete selected', zh: '删除所选' },
  'grid.deleteSelectedAria': { en: 'Delete selected records', zh: '删除所选记录' },
  'grid.batchRestore': { en: 'Restore', zh: '恢复' },
  'grid.batchRestoreAria': { en: 'Restore selected records to an earlier version', zh: '将所选记录恢复到较早版本' },
  'grid.clear': { en: 'Clear', zh: '清除' },
  'grid.clearSelection': { en: 'Clear selection', zh: '清除选择' },
  'grid.noRecordsTitle': { en: 'No records yet', zh: '暂无记录' },
  // Empty hint is split so the inline <strong>+ New Record</strong> emphasis
  // is preserved while the surrounding sentence is localized (MD §5.5 note).
  'grid.noRecordsHintPrefix': { en: 'Below, click', zh: '点击下方的' },
  'grid.noRecordsHintAction': { en: '+ New Record', zh: '+ 新建记录' },
  'grid.noRecordsHintSuffix': { en: 'to add your first row', zh: '添加第一行' },
  'grid.addRecordInline': { en: 'New record', zh: '新建记录' },
  'grid.freezeUpToColumn': { en: 'Freeze up to this column', zh: '冻结到此列' },
  'grid.aggregateTooLarge': { en: 'Too many rows to aggregate', zh: '数据量过大，无法聚合' },
  'grid.unfreezeColumns': { en: 'Unfreeze columns', zh: '取消冻结' },
  'grid.freezeUpToRow': { en: 'Freeze up to this row', zh: '冻结到此行' },
  'grid.unfreezeRows': { en: 'Unfreeze rows', zh: '取消冻结行' },
  'grid.noMatchingTitle': { en: 'No matching records', zh: '没有匹配的记录' },
  'grid.noMatchingHint': { en: 'Try a different search term', zh: '试试其他搜索词' },
  'grid.collapseRow': { en: 'Collapse row', zh: '收起行' },
  'grid.expandRow': { en: 'Expand row', zh: '展开行' },
  'grid.openRecord': { en: 'Open record', zh: '打开记录' },
  'grid.contextComments': { en: 'Open comments', zh: '打开评论' },
  'grid.contextCopyCell': { en: 'Copy cell', zh: '复制单元格' },
  'grid.contextCopyRange': { en: 'Copy range', zh: '复制选区' },
  'grid.contextEditCell': { en: 'Edit cell', zh: '编辑单元格' },
  'grid.contextPaste': { en: 'Paste', zh: '粘贴' },
  'grid.contextPasteRange': { en: 'Paste into range', zh: '粘贴到选区' },
  'grid.contextRowsCopied': {
    en: 'Rows copied. Right-click a row’s checkbox or number and choose "Paste as new rows", or paste into a spreadsheet.',
    zh: '已复制整行。在行首的选择框或行号上右键选「粘贴为新行」，也可以直接粘贴到 Excel。',
  },
  'grid.contextRowsCopiedText': { en: 'Rows copied. Paste them into a spreadsheet.', zh: '已复制整行，可粘贴到 Excel。' },
  'grid.contextRowsCopiedInApp': {
    en: 'Rows copied for this sheet. Right-click a row’s checkbox or number and choose "Paste as new rows".',
    zh: '已复制整行，可在本表行首的选择框或行号上右键选「粘贴为新行」。浏览器未允许写入系统剪贴板，不能粘贴到 Excel。',
  },
  'grid.contextRowsNotPasted': {
    en: 'The clipboard holds whole rows and they cannot be added here, so nothing was changed.',
    zh: '剪贴板里是整行，这里不能新增行，内容没有改动。',
  },
  'grid.contextCopied': { en: 'Cell copied.', zh: '已复制单元格。' },
  'grid.contextCopyPending': { en: 'Copy in progress. Wait for it to finish before pasting.', zh: '正在复制，请等待复制完成后再粘贴。' },
  'grid.contextCopyUncertain': { en: 'Clipboard contents could not be confirmed. Copy again before pasting.', zh: '无法确认剪贴板内容，请重新复制后再粘贴。' },
  'grid.contextClipboardError': { en: 'Could not copy to the clipboard.', zh: '无法复制到剪贴板。' },
  'grid.contextClipboardEmpty': { en: 'The clipboard has no text to paste.', zh: '剪贴板没有可粘贴的文字。' },
  'grid.contextPasteShortcut': { en: 'Press Ctrl+V (⌘V on Mac) to paste here.', zh: '请按 Ctrl+V（Mac 为 ⌘V）粘贴。' },
  'grid.contextTargetChanged': { en: 'The cell changed. Select it again to paste.', zh: '目标单元格已变化，请重新选择后粘贴。' },
  'grid.contextPasteInvalid': { en: 'This value cannot be pasted into the field.', zh: '该值无法粘贴到此字段。' },
  'grid.lockRow': { en: 'Lock row', zh: '锁定此行' },
  'grid.unlockRow': { en: 'Unlock row', zh: '解锁此行' },
  'grid.lockedIndicator': { en: 'Row is locked', zh: '该行已锁定' },
  'grid.errorLockRow': { en: 'Failed to lock row', zh: '锁定行失败' },
  'grid.errorUnlockRow': { en: 'Failed to unlock row', zh: '解锁行失败' },
  'grid.prev': { en: 'Prev', zh: '上一页' },
  'grid.next': { en: 'Next', zh: '下一页' },
  'grid.pageSize': { en: 'Rows per page', zh: '每页行数' },
  'grid.pageSizeAria': { en: 'Rows per page', zh: '每页显示的行数' },
  // 客户反馈 2026-10-27 (R74): footer 「跳转到第 [ ] 行」. The zh unit after the box comes from jumpToRowSuffix (en has none).
  'grid.jumpToRow': { en: 'Go to row', zh: '跳转到第' },
  'grid.jumpToRowAria': { en: 'Row number to go to', zh: '要跳转到的行号' },
  'grid.jumpToRowGo': { en: 'Go', zh: '前往' },
  'grid.jumpToLastRow': { en: 'Last row', zh: '末行' },
  'grid.jumpToLastRowTitle': { en: 'Go to the last visible row on the final page', zh: '跳转到末页最后一条可见记录' },
  'grid.lastPageCollapsed': { en: 'Expand a group on the last page to see its rows.', zh: '末页分组已全部折叠，请先展开分组。' },
  'grid.loading': { en: 'Loading data', zh: '正在加载数据' },
  // Frontend-owned composable fallbacks. Backend/user messages still win via `e.message ?? fallback`.
  'grid.errorLoadViewData': { en: 'Failed to load view data', zh: '加载视图数据失败' },
  'grid.errorEditRowBlocked': {
    en: 'Record editing is not allowed for this row.',
    zh: '该行不允许编辑记录。',
  },
  'grid.errorDeleteRowBlocked': {
    en: 'Record deletion is not allowed for this row.',
    zh: '该行不允许删除记录。',
  },
  'grid.errorContextRequired': { en: 'sheetId or viewId is required', zh: '需要 sheetId 或 viewId' },
  'grid.copyUnconfirmed': {
    en: 'It is not certain whether the row was added. Check the sheet before copying it again.',
    zh: '不确定这一行是否已新增，请先在表中核对，避免重复。',
  },
  'grid.errorCreateRecord': { en: 'Failed to create record', zh: '创建记录失败' },
  'grid.errorDeleteRecord': { en: 'Failed to delete record', zh: '删除记录失败' },
  'grid.errorDuplicateRecord': { en: 'Failed to duplicate record', zh: '复制记录失败' },
  'grid.errorCellUpdatedElsewhere': {
    en: 'This cell was updated elsewhere. Reload and retry.',
    zh: '该单元格已在别处更新。请重新加载后重试。',
  },
  'grid.errorPatchCell': { en: 'Failed to patch cell', zh: '更新单元格失败' },
  'grid.errorRequiredField': { en: 'Required fields cannot be cleared.', zh: '必填字段不能清空。' },
  'grid.errorSessionChanged': { en: 'You switched accounts, so this change was not saved. Refresh the page and try again.', zh: '账号已切换，这次修改没有保存。请刷新页面后再改。' },
  // An undo or redo that was not applied (the grid's `onHistoryReplayFailed`).
  'grid.errorReplayChangedElsewhere': {
    en: 'This record changed after your edit. To avoid overwriting newer data, this step was not applied and was removed from the undo history.',
    zh: '这条记录在您编辑之后又有改动。为避免覆盖较新的内容，这一步没有执行，并已从撤销记录中移除。',
  },
  'grid.errorReplayNotDone': {
    en: 'This step could not be completed and was removed from the undo history.',
    zh: '这一步未能执行，并已从撤销记录中移除。',
  },
  'grid.errorRecordVersionUnavailable': {
    en: 'The latest record version is not available on this page anymore.',
    zh: '此页面已无法获取该记录的最新版本。',
  },
  'grid.errorPatchFailed': { en: 'Patch failed', zh: '更新失败' },

  // Auth chrome (#1803 file-location closure tightening).
  // Used by useYjsDocument.ts:126 when local auth.getToken() returns falsy.
  // Catch-time isZh capture (event-time semantics matching Slice E composables).
  'auth.notAuthenticated': { en: 'Not authenticated', zh: '未登录' },

  // Used by useYjsDocument.ts when the server refuses a subscription as CLIENT_OUTDATED: the page
  // was loaded before the server was updated.
  'yjs.clientOutdated': { en: 'This page is out of date. Refresh it to edit together in real time.', zh: '页面版本已过期，请刷新页面后再使用实时协作编辑。' },
  'yjs.invalidChange': { en: 'This change was not saved. Reopen the record.', zh: '本次修改未保存，请重新打开记录。' },
  'yjs.recordLocked': { en: 'This record is locked. Only the person who locked it and its creator can edit it.', zh: '该记录已锁定，只有加锁人和创建人可以编辑。' },

  // MetaCellEditor (T3A2): shallow chrome inside the grid cell editor.
  // Excludes user data (option values, format examples like https://example.com),
  // backend free-form errors, and link-button labels driven by formatLinkActionLabel
  // (those are queued for T3B).
  'cell.editing': { en: 'Editing', zh: '正在编辑' },
  'cell.barcodePlaceholder': { en: 'Scan or enter barcode', zh: '扫描或输入条码' },
  'cell.qrcodePlaceholder': { en: 'Enter text or URL for QR code', zh: '输入二维码文本或网址' },
  'cell.locationPlaceholder': { en: 'Enter address', zh: '输入地址' },
  // dateTime (客户反馈 2026-09-24 #4c): every remaining text box shows the format by example; the invalid-draft
  // error names the format, never the typed value (values-free).
  'cell.dateTimePlaceholder': { en: 'e.g. 2026-09-24 09:00', zh: '如 2026-09-24 09:00' },
  'cell.dateTimeInvalid': { en: 'Invalid date-time — use the form 2026-09-24 09:00', zh: '时间格式不正确，请按 2026-09-24 09:00 填写' },
  'cell.dateTimePick': { en: 'Pick a date and time', zh: '选择日期时间' },
  'cell.yes': { en: 'Yes', zh: '是' },
  'cell.no': { en: 'No', zh: '否' },
  'cell.clear': { en: 'Clear', zh: '清除' },
  'cell.noAttachments': { en: 'No attachments', zh: '无附件' },
  // Same en/zh as toolbar.clearAll but kept namespaced — different surface,
  // different reviewer audit path.
  'cell.clearAll': { en: 'Clear all', zh: '全部清除' },
  // Fallback-only: backend error.message is preferred when present (kept raw,
  // since it is user data); these are the frontend fallback for the `??` branch.
  'cell.uploadFailed': { en: 'Failed to upload attachment', zh: '附件上传失败' },
  'cell.removeFailed': { en: 'Failed to remove attachment', zh: '附件移除失败' },
  'cell.clearFailed': { en: 'Failed to clear attachments', zh: '附件清空失败' },
  'cell.clearPartial': { en: 'Some attachments could not be removed', zh: '部分附件未能移除' },
  // A3-T6: in-cell AI run trigger (host opt-in; RBAC rides the editor-open invariant).
  'cell.aiRun': { en: 'Run AI', zh: '运行 AI' },
  'cell.aiRunning': { en: 'Running AI...', zh: 'AI 处理中...' },

  // A3 linked-record popover: a clickable link chip expands the foreign record
  // read-only in a popover. Title is static chrome; `error` is a frontend
  // fallback only — a backend error.message wins via `e.message ?? fallback`.
  'linkedRecord.title': { en: 'Linked record', zh: '关联记录' },
  'linkedRecord.loading': { en: 'Loading record...', zh: '正在加载记录...' },
  'linkedRecord.error': { en: 'Failed to load linked record', zh: '加载关联记录失败' },
  'linkedRecord.close': { en: 'Close', zh: '关闭' },
  'linkedRecord.empty': { en: 'No fields to show', zh: '没有可显示的字段' },
  'mention.suggestionsAria': { en: 'Mention people', zh: '提及成员' },
  'mention.typeToSearch': { en: 'Type a name or email to mention someone', zh: '输入姓名或邮箱以提及成员' },
  // MetaRichLongTextEditor toolbar/content-surface aria labels. zh keeps the
  // exact pre-fix strings; en was previously missing (the consts were
  // unconditional Chinese — a screen reader in an English UI read Chinese).
  'richText.toolbarAria': { en: 'Rich text formatting toolbar', zh: '富文本格式工具栏' },
  'richText.contentAria': { en: 'Rich text content editor', zh: '富文本内容编辑区' },
}

export function metaCoreLabel(key: MetaCoreLabelKey, isZh: boolean): string {
  const entry = META_CORE_LABELS[key]
  return isZh ? entry.zh : entry.en
}

// --- Interpolation helpers (not keys) ---

// rowCount: toolbar row-count badge. Source was English-only `{n} rows`
// (no singular). en is fixed to be plural-correct; zh has no plural.
export function rowCount(n: number, isZh: boolean): string {
  if (isZh) return `${n} 行`
  return `${n} row${n === 1 ? '' : 's'}`
}

// jumpToRowSuffix / jumpToRowTotal: the footer row jump (客户反馈 2026-10-27). zh reads 「跳转到第 [ ] 行」, so the
// unit sits after the box; en reads "Go to row [ ]" and has none. The total shows when the typed row was clamped.
export function jumpToRowSuffix(isZh: boolean): string {
  return isZh ? '行' : ''
}
export function jumpToRowTotal(n: number, isZh: boolean): string {
  if (isZh) return `共 ${n} 行`
  return `${n} row${n === 1 ? '' : 's'} in total`
}

// Row context menu. The counts are the rows the command covers.
export function copyRowsLabel(n: number, isZh: boolean): string {
  if (n > 1) return isZh ? `复制选中的 ${n} 行` : `Copy selected rows (${n})`
  return isZh ? '复制此行' : 'Copy row'
}
export function copyAsNewRowsLabel(n: number, isZh: boolean): string {
  return isZh ? `复制为新行（${n} 行）` : `Copy as new rows (${n})`
}
export function pasteRowsLabel(n: number, isZh: boolean): string {
  return isZh ? `粘贴为新行（${n} 行）` : `Paste as new rows (${n})`
}
/** `selected` above `n`: some ticked rows cannot be deleted, so 「此行」 could name a row that stays. */
export function deleteRowsLabel(n: number, isZh: boolean, selected = n): string {
  if (selected > n) return isZh ? `删除选中行里可删除的 ${n} 行` : `Delete the deletable selected rows (${n} of ${selected})`
  if (n > 1) return isZh ? `删除选中的 ${n} 行` : `Delete selected rows (${n})`
  return isZh ? '删除此行' : 'Delete row'
}

// selectedCount: bulk-bar count. en "selected" does not inflect; zh uses 条.
export function selectedCount(n: number, isZh: boolean): string {
  return isZh ? `已选择 ${n} 条` : `${n} selected`
}

// commentForRow: row-comment aria label. Row number is UI-generated (1-based).
export function commentForRow(rowNumber: number, isZh: boolean): string {
  return isZh ? `第 ${rowNumber} 行评论` : `Comments for row ${rowNumber}`
}

// commentForField: field-comment aria label. The field name is user data and
// is interpolated raw — never translated.
export function commentForField(fieldName: string, isZh: boolean): string {
  return isZh ? `${fieldName} 的评论` : `Comments for ${fieldName}`
}

// groupNoValue: the synthetic "(No value)" group label only. Real group
// values are user data and must remain exactly as stored.
export function groupNoValue(isZh: boolean): string {
  return isZh ? '(无值)' : '(No value)'
}

// percentGaugeAria: accessible label for the read-only percent progress bar
// in MetaCellRenderer (r13 UI parity). `text` is the already-formatted percent
// string (e.g. "65%") — user-facing data, interpolated raw.
export function percentGaugeAria(text: string, isZh: boolean): string {
  return isZh ? `进度 ${text}` : `Progress ${text}`
}

// ratingGaugeAria: accessible label for the read-only rating segment display
// in MetaCellRenderer (r13 UI parity). Both numbers are UI-derived counts.
export function ratingGaugeAria(filled: number, max: number, isZh: boolean): string {
  return isZh ? `评分 ${filled} / ${max}` : `Rating ${filled} of ${max}`
}

// fieldTypeLabel: stable field-type display labels. F2 — used by BOTH the
// filter panel and the group panel so the two stay consistent (before T3A1
// the group panel showed the raw `f.type`; reusing this helper there also
// normalizes its English, e.g. `longText` → `long text`). Unknown/custom
// types fall back to the raw type string unchanged, in both locales.
const FIELD_TYPE_LABELS: Record<string, { en: string; zh: string }> = {
  string: { en: 'text', zh: '文本' },
  longText: { en: 'long text', zh: '长文本' },
  number: { en: 'number', zh: '数字' },
  boolean: { en: 'checkbox', zh: '复选框' },
  select: { en: 'select', zh: '单选' },
  multiSelect: { en: 'multi-select', zh: '多选' },
  date: { en: 'date', zh: '日期' },
  dateTime: { en: 'date time', zh: '日期时间' },
  link: { en: 'link', zh: '关联' },
  person: { en: 'person', zh: '人员' },
  lookup: { en: 'lookup', zh: '查找' },
  rollup: { en: 'rollup', zh: '汇总' },
  formula: { en: 'formula', zh: '公式' },
  attachment: { en: 'attachment', zh: '附件' },
  currency: { en: 'currency', zh: '货币' },
  percent: { en: 'percent', zh: '百分比' },
  rating: { en: 'rating', zh: '评分' },
  duration: { en: 'duration', zh: '时长' },
  url: { en: 'URL', zh: '网址' },
  email: { en: 'email', zh: '邮箱' },
  phone: { en: 'phone', zh: '电话' },
  barcode: { en: 'barcode', zh: '条码' },
  qrcode: { en: 'QR code', zh: '二维码' },
  location: { en: 'location', zh: '位置' },
  autoNumber: { en: 'auto number', zh: '自动编号' },
  createdTime: { en: 'created time', zh: '创建时间' },
  modifiedTime: { en: 'modified time', zh: '修改时间' },
  createdBy: { en: 'created by', zh: '创建人' },
  modifiedBy: { en: 'modified by', zh: '修改人' },
  button: { en: 'button', zh: '按钮' },
}
export function fieldTypeLabel(type: string, isZh: boolean): string {
  const entry = FIELD_TYPE_LABELS[type]
  if (!entry) return type
  return isZh ? entry.zh : entry.en
}

// filterValuePlaceholder: stable frontend placeholders for the filter value
// input, keyed by field type.
export function filterValuePlaceholder(type: string, isZh: boolean): string {
  if (type === 'number') return isZh ? '输入数字' : 'Enter a number'
  if (type === 'date') return isZh ? '选择日期' : 'Pick a date'
  // dateTime filter values are typed as the business wall clock the grid shows (客户反馈 2026-09-24 #4c).
  if (type === 'dateTime') return isZh ? '如 2026-09-24 09:00' : 'e.g. 2026-09-24 09:00'
  return isZh ? '输入筛选文本' : 'Enter filter text'
}

// --- T3A2: MetaCellEditor attachment helpers ---

// AttachmentActionMode (T3B1): selects the multi-file copy variant.
//   - `drop`  → "Drop files or click to browse" (MetaCellEditor — drop target chrome)
//   - `add`   → "Add files" (MetaRecordDrawer / MetaFormView — add-action chrome)
// Single-file branches are identical across modes (the mode only matters
// when allowsMultiple is true). Backwards compatible: legacy callers
// without an explicit mode keep T3A2 behavior via the default.
export type AttachmentActionMode = 'drop' | 'add'

// attachmentActionHint: drop-target hint for the MetaCellEditor attachment
// trigger (mode='drop', T3A2 default) or the add-files trigger used by
// MetaRecordDrawer / MetaFormView (mode='add', T3B1). Three variants chosen
// by capability + existing-attachment state:
//   multi-file allowed → mode='drop' "Drop files or click to browse" /
//                        mode='add'  "Add files"
//   single-file + already has an attachment → "Upload a new file to replace the current one"
//   single-file + empty → "Upload a file"
// `hasExisting` is a boolean — only >0-ness matters to copy, not the count.
// User-confirmed zh choices (T3A2 AskUserQuestion, 2026-05-19): 拖拽文件或点击选择 /
// 上传新文件以替换当前文件 / 上传文件. T3B1 add-mode zh: 添加文件.
export function attachmentActionHint(
  allowsMultiple: boolean,
  hasExisting: boolean,
  isZh: boolean,
  mode: AttachmentActionMode = 'drop',
): string {
  if (allowsMultiple) {
    if (mode === 'add') return isZh ? '添加文件' : 'Add files'
    return isZh ? '拖拽文件或点击选择' : 'Drop files or click to browse'
  }
  if (hasExisting) return isZh ? '上传新文件以替换当前文件' : 'Upload a new file to replace the current one'
  return isZh ? '上传文件' : 'Upload a file'
}

// attachmentActivityLabel: in-progress label below the attachment trigger.
// Source enum matches MetaCellEditor's `attachmentActivity` ref union.
export function attachmentActivityLabel(
  activity: 'uploading' | 'removing' | 'clearing',
  isZh: boolean,
): string {
  if (activity === 'removing') return isZh ? '正在移除...' : 'Removing...'
  if (activity === 'clearing') return isZh ? '正在清空...' : 'Clearing...'
  return isZh ? '正在上传...' : 'Uploading...'
}

// --- A3: AI shortcut per-run tokens (§2.4 user visibility) ---
// Shared by MetaRecordDrawer (run/preview result) and MetaFieldManager
// (config-time preview result). Lives HERE once — never redeclared in
// meta-record-labels / meta-manager-labels (cross-module reuse, documented).
export function aiTokensConsumed(tokens: number, isZh: boolean): string {
  return isZh ? `本次消耗 ~${tokens} tokens` : `~${tokens} tokens used`
}
