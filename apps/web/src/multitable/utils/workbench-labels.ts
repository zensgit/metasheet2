// Workbench UI string table — single source for MultitableWorkbench.vue (T2)
// localization, plus MetaTemplateCard's count/button strings.
//
// EN + ZH both explicit (unlike category-labels.ts, where the data layer is
// English and we only translate). Components read `useLocale().isZh` and call
// `workbenchLabel(key, isZh)` for static strings, or the interpolation helpers
// below for strings with counts / ids / optional segments.
//
// Scope: see docs/development/multitable-workbench-i18n-t2-development-20260519.md.
// `<kbd>` physical key names are NOT translated and are NOT in this table.
// Dynamic helpers and fallback toasts are added incrementally in T3E.

import type { FormulaBulkRecomputeResult } from '../api/client'

export type WorkbenchLabelKey =
  // §3.0 script-computed shell (interpolated variants live in the helpers)
  | 'conflict.fieldFallback'
  // §3.1 conflict banner
  | 'conflict.title' | 'conflict.reload' | 'conflict.retry' | 'conflict.dismiss'
  | 'viewLoad.denied' | 'viewLoad.failed' | 'viewLoad.staleRows' | 'viewLoad.retry'
  | 'access.sharedTitle'
  | 'access.sharedMessage'
  | 'access.adminTitle' | 'access.adminMessage' | 'access.roleTitle' | 'access.roleMessage'
  | 'access.limitedTitle'
  // §3.2 toolbar
  | 'toolbar.commentInbox' | 'toolbar.fields' | 'toolbar.access' | 'toolbar.views'
  | 'toolbar.workflow' | 'toolbar.automations' | 'toolbar.templates'
  | 'toolbar.dashboard' | 'toolbar.shareForm' | 'toolbar.apiWebhooks' | 'toolbar.trash'
  | 'toolbar.mentions'
  // §3.1b UI-P2-2b rail collapse toggle
  | 'rail.collapse' | 'rail.expand'
  // §3.3 template library modal
  | 'tpl.title' | 'tpl.subtitle' | 'tpl.loading' | 'tpl.more' | 'tpl.errorLoad'
  // §3.4 keyboard shortcuts modal (explanatory text only)
  | 'kbd.title' | 'kbd.navigateCells' | 'kbd.editCell' | 'kbd.cancelClose'
  | 'kbd.nextCell' | 'kbd.copy' | 'kbd.paste' | 'kbd.undo' | 'kbd.redo'
  | 'kbd.toggleHelp'
  // --- Record inspector v3 (design 2026-09-05, PR-A §1.5): prev/next record chord ---
  | 'kbd.recordPrev' | 'kbd.recordNext'
  // §3.5 static (non-interpolated) toast subset
  | 'toast.recordCreateBlocked' | 'toast.recordEditBlocked' | 'toast.recordDeleteBlocked'
  // R68 (#6454 judge note): status note + toast when /context reports `recordCreateBlockedByLock`
  | 'notice.recordCreateBlockedByLock'
  // 备料分批拉取第一期 step 3: reason on the disabled export buttons + toast when /context reports `gridExportClosure`
  | 'notice.gridExportClosed'
  | 'toast.datesUpdated' | 'toast.hierarchyUpdated' | 'toast.recordDeleted' | 'toast.recordDuplicated'
  | 'toast.recordLocked' | 'toast.recordUnlocked' | 'toast.recordLockFailed'
  | 'toast.loadedLatest' | 'toast.changeReapplied' | 'toast.recordUpdated' | 'toast.viewInHistory'
  | 'toast.commentUpdated' | 'toast.commentAdded'
  | 'toast.commentResolved' | 'toast.commentDeleted' | 'toast.linkedRecordsUpdated' | 'toast.pickerSaveSessionChanged'
  | 'toast.viewSettingsSaved'
  // T3E-1 template-library fallback/toast residuals
  | 'toast.templateInstallBlocked' | 'toast.templateRefreshFailed'
  | 'toast.templateInstallFailed'
  // T3E-2 Workbench dynamic fallback/confirm residuals
  | 'toast.timelineDatesUpdateFailed' | 'toast.hierarchyParentUpdateFailed'
  | 'toast.formSubmitFailed'
  | 'toast.commentUpdateFailed' | 'toast.commentAddFailed'
  | 'toast.commentResolveFailed' | 'toast.commentDeleteFailed'
  | 'toast.commentReactFailed'
  | 'toast.buttonRunSuccess' | 'toast.buttonRunFailed'
  | 'toast.linkedRecordsUpdateFailed'
  | 'toast.fieldCreateFailed' | 'toast.fieldUpdateFailed' | 'toast.fieldDeleteFailed'
  // #5707 follow-up: DELETE /api/multitable/fields/:fieldId answers a CODED 409
  // MANAGED_FIELD_DELETE_REFUSED when the field sits on a plugin-managed sheet. The server prose
  // is English and values-free; this is the localized copy the field manager shows instead --
  // picked by CODE, exactly like the sheet-level toast.sheetPluginManaged above.
  | 'toast.fieldManagedRefused'
  | 'toast.viewCreateFailed' | 'toast.viewUpdateFailed' | 'toast.viewDeleteFailed'
  // #6075 round 3 (S2): the toolbar's sort/filter write was rejected (403 without canManageViews, 400 hidden-filter
  // mismatch, network) — values-free on purpose: no rules, no field names, no server prose.
  | 'toast.sortFilterSaveFailed' | 'toast.viewSettingSaveFailed' | 'toast.fieldOrderSaveFailed' | 'toast.fieldOrderUnconfirmed'
  | 'toast.sheetAccessRefreshFailed'
  | 'toast.sheetCreateBlocked' | 'toast.sheetRefreshFailed' | 'toast.sheetCreateFailed'
  | 'toast.baseLoadFailed' | 'toast.contextSyncFailed'
  | 'toast.externalContextBusy' | 'toast.externalContextUnsaved'
  // F5: the template library's "More templates ->" entry navigates programmatically; when the
  // page-leave guard (unsaved drafts) aborts that navigation the panel stays open and says why.
  | 'toast.templateCenterBlocked'
  | 'toast.baseCreateBlocked' | 'toast.baseCreateFailed'
  // feat/multitable-rename: sheet/base rename failure toasts (server e.message takes priority —
  // these are only the generic fallback when the response carried no message).
  | 'toast.sheetRenameFailed' | 'toast.baseRenameFailed'
  // Sheet delete (workbench onDeleteSheet): success toast + the generic failure fallback, plus the
  // three CODED refusals the server can answer with — picked by `error.code`, never by status text:
  //   409 SHEET_PLUGIN_MANAGED  → the sheet is provisioned by a plugin (deleting would break its ensure)
  //   409 SHEET_SYSTEM_MANAGED  → server-owned system sheet (People directory / projections)
  //   404 SHEET_DELETED         → already soft-deleted (stale list); restorable by an admin via the API
  | 'toast.sheetDeleted' | 'toast.sheetDeleteFailed'
  | 'toast.sheetPluginManaged' | 'toast.sheetSystemManaged' | 'toast.sheetAlreadyDeleted'
  | 'toast.importCancelled' | 'toast.importFailed'
  | 'toast.excelExportFailed' | 'toast.csvExportFailed' | 'toast.bulkDeleteFailed'
  | 'toast.workbenchInitFailed'
  | 'confirm.discardContextChanges' | 'confirm.discardRecordChanges'
  // #5813: the header Comments button ends an in-progress comment edit (see onToggleComments).
  | 'confirm.discardCommentEdit'
  // Customer feedback 2026-10-27: the drawer's 复制 asks first; /context `recordDuplicateBlocked` reason.
  | 'toast.pasteRowsFailed'
  | 'confirm.duplicateRecord' | 'notice.recordDuplicateBlocked'
  // R-66: PLM rows of a stock-preparation template sheet cannot be deleted (rowActions.deleteBlockedReason) and a
  // deleted one cannot be restored while its key is live / unresolvable (trash restoreBlocked).
  | 'notice.plmRowDeleteBlocked' | 'notice.plmRowRestoreBlocked' | 'notice.plmKeyColumnMissing'
  | 'confirm.pageLeaveBusy' | 'confirm.pageLeaveDirty'
  // B1-S1 D0-A: default confirm copy for a side-effecting button run (used when
  // the button's own confirm.message is blank).
  | 'confirm.buttonRun'
  // §3.6 MetaTemplateCard button (counts use the card* helpers below)
  | 'card.install' | 'card.installing'
  // 自定义模板(把这张 Base 存为模板)——角标与删除入口
  | 'card.customBadge' | 'card.delete' | 'card.privateBadge'
  // S2 template detail + dry-run (design 20260611 §2.2)
  | 'card.viewDetail'
  | 'detail.back' | 'detail.loading' | 'detail.notFound'
  | 'detail.fieldsTitle' | 'detail.viewsTitle'
  | 'detail.colFieldName' | 'detail.colFieldType' | 'detail.groupBy'
  | 'detail.checkInstallable' | 'detail.checking' | 'detail.dryRunFailed'
  | 'detail.installableYes' | 'detail.installableNo'
  | 'detail.wouldCreateTitle' | 'detail.conflictsTitle' | 'detail.conflictHint'
  // F7 工作台「把当前数据表存为模板」对话框(G-10:zh 里 Sheet 一律叫「数据表」)
  | 'saveTpl.open' | 'saveTpl.title' | 'saveTpl.hint'
  | 'saveTpl.nameLabel' | 'saveTpl.fieldsLabel' | 'saveTpl.selectAll' | 'saveTpl.selectNone'
  | 'saveTpl.shareLabel' | 'saveTpl.shareHint'
  | 'saveTpl.batchLabel' | 'saveTpl.batchHint' | 'saveTpl.batchLoading' | 'saveTpl.batchSavedNote'
  | 'saveTpl.errorBatchWorkflow' | 'saveTpl.errorBatchUnread'
  | 'saveTpl.submit' | 'saveTpl.saving' | 'saveTpl.cancel' | 'saveTpl.close'
  | 'saveTpl.errorNoName' | 'saveTpl.errorNoFields' | 'saveTpl.failed'
  | 'saveTpl.successTitle' | 'saveTpl.warningsTitle' | 'saveTpl.openCenter'
  | 'batchSetup.denied'
  // A10 phase 1(客户反馈 2026-09-24 #8):对话框说清楚存的是哪张表/哪些视图,
  // 且成功后给一句「装出来是什么」的说明。
  | 'saveTpl.viewsLabel' | 'saveTpl.viewsNote' | 'saveTpl.installNote'
  // final audit closure follow-up: composable fallback messages (backend e.message remains raw)
  | 'error.loadSheets' | 'error.loadSheetMetadata' | 'error.loadBaseMetadata'

const WORKBENCH_LABELS: Record<WorkbenchLabelKey, { en: string; zh: string }> = {
  'conflict.fieldFallback': { en: 'cell', zh: '单元格' },

  'conflict.title': { en: 'Update conflict', zh: '更新冲突' },
  'conflict.reload': { en: 'Reload latest', zh: '重新加载最新' },
  'conflict.retry': { en: 'Retry change', zh: '重试本次修改' },
  'conflict.dismiss': { en: 'Dismiss', zh: '忽略' },
  'viewLoad.denied': { en: 'You do not have permission to view this view.', zh: '你没有权限查看此视图。' },
  'viewLoad.failed': { en: 'This view could not be loaded.', zh: '此视图加载失败。' },
  'viewLoad.staleRows': { en: 'The rows shown are from the last successful load.', zh: '当前显示的是上次成功加载的数据。' },
  'viewLoad.retry': { en: 'Retry', zh: '重试' },
  'access.sharedTitle': { en: 'Shared sheet access', zh: '共享数据表权限' },
  'access.sharedMessage': {
    en: 'This sheet is available through a direct sheet share, not just your workspace role.',
    zh: '您可以通过直接共享访问此数据表，权限不只取决于您的工作区角色。',
  },
  'access.adminTitle': { en: 'Admin access', zh: '管理员权限' },
  'access.adminMessage': {
    en: 'This sheet is available through your administrator role.',
    zh: '您以管理员身份访问此数据表。',
  },
  'access.roleTitle': { en: 'Workspace role access', zh: '工作区角色权限' },
  'access.roleMessage': {
    en: 'This sheet follows your workspace multitable permissions.',
    zh: '您在此数据表的权限由工作区角色决定。',
  },
  'access.limitedTitle': { en: 'Restricted sheet access', zh: '此数据表的权限受限' },

  'toolbar.commentInbox': { en: 'Comment Inbox', zh: '评论收件箱' },
  'toolbar.fields': { en: 'Fields', zh: '字段' },
  'toolbar.access': { en: 'Access', zh: '权限' },
  'toolbar.views': { en: 'Views', zh: '视图' },
  'toolbar.workflow': { en: 'Workflow', zh: '工作流' },
  'toolbar.automations': { en: 'Automations', zh: '自动化' },
  'toolbar.templates': { en: 'Templates', zh: '模板' },
  'toolbar.dashboard': { en: 'Dashboard', zh: '仪表盘' },
  'toolbar.shareForm': { en: 'Share Form', zh: '分享表单' },
  'toolbar.apiWebhooks': { en: 'API & Webhooks', zh: 'API 与 Webhook' },
  'toolbar.trash': { en: 'Trash', zh: '回收站' },
  'toolbar.mentions': { en: 'Mentions', zh: '提及' },
  'rail.collapse': { en: 'Collapse sidebar', zh: '折叠侧栏' },
  'rail.expand': { en: 'Expand sidebar', zh: '展开侧栏' },

  'tpl.title': { en: 'Template Library', zh: '模板库' },
  // W1 G-10 terminology dictionary (ratified 2026-07-13, display layer only): Base = 工作区,
  // Sheet = 数据表 in all zh strings below. English values are unchanged (out of dictionary scope).
  'tpl.subtitle': {
    en: 'Start a new base from a built-in workspace pattern.',
    zh: '从内置工作区模板新建一个工作区',
  },
  'tpl.loading': { en: 'Loading templates...', zh: '正在加载模板...' },
  'tpl.more': { en: 'More templates →', zh: '更多模板 →' },
  'tpl.errorLoad': { en: 'Failed to load templates', zh: '加载模板失败' },

  'kbd.title': { en: 'Keyboard Shortcuts', zh: '键盘快捷键' },
  'kbd.navigateCells': { en: 'Navigate cells', zh: '导航单元格' },
  'kbd.editCell': { en: 'Edit cell', zh: '编辑单元格' },
  'kbd.cancelClose': { en: 'Cancel edit / close', zh: '取消编辑 / 关闭' },
  'kbd.nextCell': { en: 'Next cell', zh: '下一个单元格' },
  'kbd.copy': { en: 'Copy cell value', zh: '复制单元格值' },
  'kbd.paste': { en: 'Paste into cell', zh: '粘贴到单元格' },
  'kbd.undo': { en: 'Undo', zh: '撤销' },
  'kbd.redo': { en: 'Redo', zh: '重做' },
  'kbd.toggleHelp': { en: 'Toggle this help', zh: '切换此帮助' },
  'kbd.recordPrev': { en: 'Previous record (inspector open)', zh: '上一条记录（检查器打开时）' },
  'kbd.recordNext': { en: 'Next record (inspector open)', zh: '下一条记录（检查器打开时）' },

  'notice.recordCreateBlockedByLock': {
    en: 'Required columns on this sheet are maintained by PLM, so rows cannot be added by hand.',
    zh: '此表的必填列由 PLM 维护，不能手工加行。',
  },
  // The zh text is the server's MULTITABLE_GRID_EXPORT_CLOSED copy verbatim (multitable/sheet-grid-export-closure.ts).
  'notice.gridExportClosed': {
    en: 'This is a pilot stock-preparation sheet: generic export (whole sheet, selected rows, CSV, Excel) is closed. Use the project material export for a formal hand-off; printing and copying a selection are not a hand-off basis.',
    zh: '这是试点备料表，通用导出（整表、选中行、CSV、Excel）已关闭。正式交接请用「项目物料导出」；打印和复制选区不能作为交接依据。',
  },
  'toast.recordCreateBlocked': {
    en: 'Record creation is not allowed in this view.',
    zh: '当前视图不允许创建记录。',
  },
  'toast.recordEditBlocked': {
    en: 'Record editing is not allowed for this row.',
    zh: '该行不允许编辑记录。',
  },
  'toast.recordDeleteBlocked': {
    en: 'Record deletion is not allowed for this row.',
    zh: '该行不允许删除记录。',
  },
  'toast.datesUpdated': { en: 'Dates updated', zh: '日期已更新' },
  'toast.hierarchyUpdated': { en: 'Hierarchy updated', zh: '层级已更新' },
  'toast.recordDeleted': { en: 'Record deleted', zh: '记录已删除' },
  // Customer feedback 2026-10-27: 「记录已复制」 read as "copied to the clipboard"; the record is already added.
  'toast.recordDuplicated': { en: 'Added 1 duplicated record', zh: '已新增 1 条复制的记录' },
  'toast.pasteRowsFailed': { en: 'Could not paste the row', zh: '粘贴为新行失败' },
  'confirm.duplicateRecord': {
    en: 'Add a new record to this sheet with the same content as this row? (This does not copy to the clipboard.)',
    zh: '将在本表新增一条与此行内容相同的记录（不是复制到剪贴板），确定吗？',
  },
  // The zh text is the server's RECORD_DUPLICATE_REFUSED_PLUGIN_MAINTAINED_SHEET copy verbatim
  // (core-backend multitable/record-duplicate-guard.ts).
  'notice.recordDuplicateBlocked': {
    en: 'Rows on this sheet are maintained by the stock-preparation plugin (PLM pull) and cannot be duplicated.',
    zh: '这张表的行由备料插件（PLM 拉取）维护，不能复制为新行。',
  },
  // R-66: the zh texts are the server's RECORD_DELETE_REFUSED_PLM_ROW / RECORD_RESTORE_REFUSED_PLM_KEY_ACTIVE /
  // key_column_missing copy verbatim (core-backend multitable/plm-row-delete-guard.ts).
  'notice.plmRowDeleteBlocked': {
    en: 'This row is maintained by the stock-preparation plugin (PLM pull) and cannot be deleted; handle it in PLM and pull again.',
    zh: '这一行由备料插件（PLM 拉取）维护，不能删除；请在 PLM 里处理后重新拉取。',
  },
  'notice.plmRowRestoreBlocked': {
    en: 'A live row with the same unique key already exists, so this deleted PLM row cannot be restored (two rows with one key would hold the pull).',
    zh: '表里已有同一唯一键的有效行，这条已删除的 PLM 行不能恢复（恢复会造成同键两行，拉取会被卡住）。',
  },
  'notice.plmKeyColumnMissing': {
    en: 'This sheet is maintained by the stock-preparation plugin, but its unique-key column cannot be identified, so rows cannot be deleted or restored.',
    zh: '这张表由备料插件维护，但识别不出唯一键列，为安全起见不能删除 / 恢复行。',
  },
  'toast.recordLocked': { en: 'Record locked', zh: '记录已锁定' },
  'toast.recordUnlocked': { en: 'Record unlocked', zh: '记录已解锁' },
  'toast.recordLockFailed': { en: 'Failed to update record lock', zh: '更新锁定状态失败' },
  'toast.loadedLatest': { en: 'Loaded the latest row state', zh: '已加载最新行状态' },
  'toast.changeReapplied': { en: 'Change reapplied', zh: '修改已重新应用' },
  'toast.recordUpdated': { en: 'Record updated', zh: '记录已更新' },
  'toast.viewInHistory': { en: 'View in history', zh: '在历史记录中查看' },
  'toast.commentUpdated': { en: 'Comment updated', zh: '评论已更新' },
  'toast.commentAdded': { en: 'Comment added', zh: '评论已添加' },
  'toast.commentResolved': { en: 'Comment resolved', zh: '评论已解决' },
  'toast.commentDeleted': { en: 'Comment deleted', zh: '评论已删除' },
  'toast.pickerSaveSessionChanged': {
    en: 'Refresh the current record to see whether your changes were saved.',
    zh: '请刷新当前记录，确认刚才的修改是否已保存。',
  },
  'toast.linkedRecordsUpdated': { en: 'Linked records updated', zh: '关联记录已更新' },
  'toast.viewSettingsSaved': { en: 'View settings saved', zh: '视图设置已保存' },
  'toast.templateInstallBlocked': {
    en: 'Template installation requires multitable write access.',
    zh: '安装模板需要多维表写入权限。',
  },
  'toast.templateRefreshFailed': {
    en: 'Installed template but failed to refresh workbench context',
    zh: '模板已安装，但刷新工作台上下文失败',
  },
  'toast.templateInstallFailed': {
    en: 'Failed to install template',
    zh: '安装模板失败',
  },
  'toast.timelineDatesUpdateFailed': { en: 'Failed to update timeline dates', zh: '更新时间线日期失败' },
  'toast.hierarchyParentUpdateFailed': { en: 'Failed to update hierarchy parent', zh: '更新层级父记录失败' },
  'toast.formSubmitFailed': { en: 'Form submit failed', zh: '表单提交失败' },
  'toast.commentUpdateFailed': { en: 'Failed to update comment', zh: '更新评论失败' },
  'toast.commentAddFailed': { en: 'Failed to add comment', zh: '添加评论失败' },
  'toast.commentResolveFailed': { en: 'Failed to resolve comment', zh: '解决评论失败' },
  'toast.commentDeleteFailed': { en: 'Failed to delete comment', zh: '删除评论失败' },
  'toast.commentReactFailed': { en: 'Failed to update reaction', zh: '更新表情失败' },
  'toast.buttonRunSuccess': { en: 'Button action ran', zh: '按钮已执行' },
  'toast.buttonRunFailed': { en: 'Button action failed', zh: '按钮执行失败' },
  'toast.linkedRecordsUpdateFailed': { en: 'Failed to update linked records', zh: '更新关联记录失败' },
  'toast.fieldCreateFailed': { en: 'Failed to create field', zh: '创建字段失败' },
  'toast.fieldUpdateFailed': { en: 'Failed to update field', zh: '更新字段失败' },
  'toast.fieldDeleteFailed': { en: 'Failed to delete field', zh: '删除字段失败' },
  // Values-free on purpose: no plugin id, no sheet/field name, no server prose -- the same
  // discipline the backend message keeps, so the copy cannot leak what the refusal is about.
  'toast.fieldManagedRefused': {
    en: "This table is managed by an application; its fields cannot be deleted here. Use the application's own flow.",
    zh: '这张表由应用托管，字段不能在这里删除；请通过应用侧流程处理。',
  },
  'toast.viewCreateFailed': { en: 'Failed to create view', zh: '创建视图失败' },
  'toast.viewUpdateFailed': { en: 'Failed to update view', zh: '更新视图失败' },
  'toast.viewDeleteFailed': { en: 'Failed to delete view', zh: '删除视图失败' },
  'toast.sortFilterSaveFailed': { en: 'Sort/filter could not be saved to the view', zh: '排序/筛选未能保存到视图' },
  'toast.viewSettingSaveFailed': { en: 'The change could not be saved to the view', zh: '更改未能保存到视图' },
  'toast.fieldOrderSaveFailed': { en: 'The column order could not be saved', zh: '列顺序未能保存' },
  'toast.fieldOrderUnconfirmed': { en: 'Could not confirm that the column order was saved', zh: '未能确认列顺序是否已保存' },
  'toast.sheetAccessRefreshFailed': { en: 'Failed to refresh sheet access', zh: '刷新数据表权限失败' },
  'toast.sheetCreateBlocked': {
    en: 'Sheet creation requires multitable write access.',
    zh: '创建数据表需要多维表写入权限。',
  },
  'toast.sheetRefreshFailed': {
    en: 'Created sheet but failed to refresh workbench context',
    zh: '数据表已创建，但刷新工作台上下文失败',
  },
  'toast.sheetCreateFailed': { en: 'Failed to create sheet', zh: '创建数据表失败' },
  'toast.baseLoadFailed': { en: 'Failed to load base', zh: '加载工作区失败' },
  'toast.contextSyncFailed': { en: 'Failed to sync workbench context', zh: '同步工作台上下文失败' },
  'toast.externalContextBusy': {
    en: 'Host multitable context change is waiting for the current save or import to finish.',
    zh: '宿主多维表上下文变更正在等待当前保存或导入完成。',
  },
  'toast.externalContextUnsaved': {
    en: 'Host multitable context changed while unsaved drafts are open. Resolve or discard changes to continue.',
    zh: '宿主多维表上下文已变更。请处理或放弃未保存草稿后继续。',
  },
  'toast.templateCenterBlocked': {
    en: 'Unsaved changes are still open. Resolve them before opening the template center.',
    zh: '有未保存的更改，请先处理',
  },
  'toast.baseCreateBlocked': {
    en: 'Base creation requires multitable write access.',
    zh: '创建工作区需要多维表写入权限。',
  },
  'toast.baseCreateFailed': { en: 'Failed to create base', zh: '创建工作区失败' },
  'toast.sheetRenameFailed': { en: 'Failed to rename sheet', zh: '重命名数据表失败' },
  'toast.baseRenameFailed': { en: 'Failed to rename base', zh: '重命名工作区失败' },
  'toast.sheetDeleted': { en: 'Sheet deleted', zh: '数据表已删除' },
  'toast.sheetDeleteFailed': { en: 'Failed to delete sheet', zh: '删除数据表失败' },
  // A6 (customer feedback 2026-09-24 #1b): the old copy said the sheet "cannot be deleted" and
  // stopped there, with no next step. The trash icon is now HIDDEN for a managed sheet
  // (MetaCapabilities.canDeleteSheet, see /context), so a caller only reaches this 409 through a
  // stale client or a direct API call.
  //
  // Adversarial-review round (#6089 S2/S3) removed three claims the first draft made that the
  // product does not back: "uninstall or reconfigure the owning plugin" does not remove the sheet
  // (the `plugin_multitable_object_registry` row survives an uninstall — nothing in this repo deletes
  // it), "per-project cleanup is planned" is an unapproved roadmap promise, and "contact an
  // administrator" is circular — the toast is shown to the actor with lifecycle authority, i.e.
  // already an administrator by this route's own gate. The copy now names the path that WORKS TODAY,
  // in terms generic enough for any plugin-managed sheet (stock-prep, staging, after-sales): filter
  // and bulk-delete the rows in the grid (MetaGridTable.vue's `grid.deleteSelected`), and restore a
  // mistaken delete from the toolbar's History → Deleted records (HistoryCenterModal.vue's
  // '已删除的记录' / 'Deleted records' tab).
  'toast.sheetPluginManaged': {
    en: 'This sheet is maintained by a plugin and cannot be deleted as a whole table. To clean up its data, filter the rows you want and delete them in bulk from the grid; rows deleted by mistake can be restored from the toolbar’s History → Deleted records.',
    zh: '这张表由插件维护，不能整表删除。要清理其中的数据，可以在表格里筛选后批量删除行；删错的行可在工具栏「历史 → 已删除的记录」中恢复。',
  },
  'toast.sheetSystemManaged': {
    en: 'This sheet is managed by the system and cannot be deleted.',
    zh: '该表由系统托管，不能删除。',
  },
  'toast.sheetAlreadyDeleted': {
    en: 'This sheet was already deleted. An authorized administrator can restore it from the recycle bin.',
    zh: '该数据表已被删除，有权限的管理员可从回收站恢复整表。',
  },
  'toast.importCancelled': { en: 'Import cancelled', zh: '导入已取消' },
  'toast.importFailed': { en: 'Import failed', zh: '导入失败' },
  'toast.excelExportFailed': { en: 'Excel export failed', zh: 'Excel 导出失败' },
  'toast.csvExportFailed': { en: 'CSV export failed', zh: 'CSV 导出失败' },
  'toast.bulkDeleteFailed': { en: 'Bulk delete failed', zh: '批量删除失败' },
  'toast.workbenchInitFailed': { en: 'Failed to initialize workbench', zh: '初始化工作台失败' },

  'confirm.discardContextChanges': {
    en: 'Discard unsaved changes before leaving the current sheet or view?',
    zh: '离开当前数据表或视图前放弃未保存的更改吗？',
  },
  'confirm.discardRecordChanges': {
    en: 'Discard unsaved record changes?',
    zh: '放弃未保存的记录更改吗？',
  },
  'confirm.discardCommentEdit': {
    en: 'Discard your unsaved edit to this comment?',
    zh: '放弃对这条评论未保存的修改吗？',
  },
  'confirm.buttonRun': {
    en: 'Run this button action?',
    zh: '确定执行此按钮操作吗？',
  },
  'confirm.pageLeaveBusy': {
    en: 'Leave the multitable while the current save or import is still running?',
    zh: '当前保存或导入仍在进行，确定离开多维表吗？',
  },
  'confirm.pageLeaveDirty': {
    en: 'Discard unsaved multitable changes before leaving this page?',
    zh: '离开此页面前放弃未保存的多维表更改吗？',
  },

  'card.install': { en: 'Use template', zh: '使用模板' },
  'card.installing': { en: 'Installing...', zh: '创建中...' },

  'card.customBadge': { en: 'Custom', zh: '自定义' },
  'card.delete': { en: 'Delete', zh: '删除模板' },
  // 私有模板(默认):只有建它的人看得见 —— 角标是为了让人知道同事看不到它。
  'card.privateBadge': { en: 'Only you', zh: '仅自己可见' },

  'card.viewDetail': { en: 'View details', zh: '查看详情' },
  'detail.back': { en: '← Back to template center', zh: '← 返回模板中心' },
  'detail.loading': { en: 'Loading template...', zh: '正在加载模板...' },
  'detail.notFound': { en: 'Template not found.', zh: '未找到该模板。' },
  'detail.fieldsTitle': { en: 'Fields', zh: '字段' },
  'detail.viewsTitle': { en: 'Views', zh: '视图' },
  'detail.colFieldName': { en: 'Field', zh: '字段名称' },
  'detail.colFieldType': { en: 'Type', zh: '类型' },
  'detail.groupBy': { en: 'Grouped by', zh: '分组字段' },
  'detail.checkInstallable': { en: 'Check installability', zh: '检查可安装性' },
  'detail.checking': { en: 'Checking...', zh: '检查中...' },
  'detail.dryRunFailed': { en: 'Installability check failed', zh: '可安装性检查失败' },
  'detail.installableYes': {
    en: 'Ready to install — no conflicts detected.',
    zh: '可以安装——未检测到冲突。',
  },
  'detail.installableNo': {
    en: 'Conflicts detected — install is blocked.',
    zh: '检测到冲突——安装已被阻止。',
  },
  'detail.wouldCreateTitle': { en: 'Will create', zh: '将创建' },
  'detail.conflictsTitle': { en: 'Conflicts', zh: '冲突' },
  // Review 2026-06-11 F4: truthful copy — baseName never enters id
  // derivation (and the detail page has no baseName input), so the hint must
  // not suggest renaming; a re-check is what can change the outcome.
  'detail.conflictHint': {
    en: 'Existing objects conflict with this template. Re-check before installing.',
    zh: '存在与模板冲突的对象，安装前请重新检查。',
  },

  // F7「把当前数据表存为模板」。G-10 术语词典:zh 里 Sheet = 数据表、Base = 工作区。
  'saveTpl.open': { en: 'Save as Template', zh: '存为模板' },
  'saveTpl.title': { en: 'Save this table as a template', zh: '把当前数据表存为模板' },
  'saveTpl.hint': {
    en: 'Only the structure is saved — the fields you pick and their views. No records are ever included.',
    zh: '只保存结构:你勾选的字段和它们的视图。任何记录都不会被保存。',
  },
  'saveTpl.nameLabel': { en: 'Template name', zh: '模板名称' },
  'saveTpl.fieldsLabel': { en: 'Fields to include', zh: '包含的字段' },
  'saveTpl.selectAll': { en: 'Select all', zh: '全选' },
  'saveTpl.selectNone': { en: 'Clear all', zh: '全不选' },
  // A10 phase 1(客户反馈 2026-09-24 #8):视图清单只读展示,说清楚保存/不保存的边界。
  // N1(2026-09-26 对抗评审):上一版文案说"与实际抽取范围逐字对应"是假话——custom-template-store.ts
  // 的 extractTemplateSheets 只认 groupInfo.fieldId / groupInfo.fieldIds[0](嵌套分组的第 2/3 级
  // 一律丢),而且日历/看板会用到 dateFieldId/titleFieldId/groupByFieldId,旧文案一个字都没提。
  // 这里按实际抽取逻辑逐项列出,不再用一句空泛的"分组"糊弄过去。
  // N-5(第二轮对抗评审):「不保存」也要列全——extractTemplateSheets 从 view.config 只读
  // dateFieldId/titleFieldId,时间轴/甘特的起止字段、层级视图的 parentFieldId、列顺序/列宽
  // 全部不进模板,旧文案只说了筛选和排序。
  'saveTpl.viewsLabel': { en: 'Views included', zh: '包含的视图' },
  'saveTpl.viewsNote': {
    en: 'Views save name, type, grouping (first level only), hidden columns, and the calendar/kanban fields. Not saved: filters, sort, column order and widths, timeline/gantt start and end fields, hierarchy parent field.',
    zh: '视图保存名称、类型、分组（仅第一级）、隐藏列及日历/看板所用字段；不保存筛选、排序、列顺序与列宽、时间轴/甘特的起止字段、层级的父级字段',
  },
  // N3(2026-09-26 对抗评审):旧文案"表头和视图相同的空表"过度承诺——link/lookup/rollup/formula/
  // button 这些字段会被降级成文本列(DOWNGRADED_FIELD_TYPES,custom-template-store.ts),装出来的
  // 表头**不是**逐字一样。用"关联/公式等列会变成文本列"说清楚这一半真相。
  // N-5(第二轮对抗评审):英文版原来漏了 button(以及模板不支持的其它类型,同样降级为文本),
  // 中英两版都点名按钮。
  'saveTpl.installNote': {
    en: 'Using this template creates a new base with an empty table. Link, lookup, rollup, formula, button and other unsupported columns become plain text columns.',
    zh: '使用模板会新建工作区，其中是空表；关联/公式/按钮等列会变成文本列',
  },
  'saveTpl.shareLabel': { en: 'Share with this tenant', zh: '共享给本租户' },
  'saveTpl.shareHint': {
    en: 'Unchecked: only you can see this template.',
    zh: '不勾选时只有你自己看得见这个模板。',
  },
  'saveTpl.batchLabel': { en: 'Include batch workflow settings', zh: '同时保存批次办理设置' },
  'saveTpl.batchHint': {
    en: 'Optional. Saves the batch workflow for review after install. It does not copy records, people, or permissions, and it does not run the workflow. Leave unchecked to save the table structure only.',
    zh: '可选。把批次办理设置一并保存，安装后需要核对才能使用。不复制记录、人员或权限，也不会启动流程。不勾选则只保存表结构。',
  },
  'saveTpl.batchLoading': { en: 'Reading batch settings…', zh: '正在读取批次办理设置…' },
  'saveTpl.batchSavedNote': {
    en: 'Batch workflow settings were saved with this template. After install they still need review. This is not a copy of the whole application.',
    zh: '批次办理设置已写入模板。安装后仍需核对，这不是整套应用的复制。',
  },
  'saveTpl.errorBatchWorkflow': {
    en: 'Batch settings need a saved, published default workflow before they can be included.',
    zh: '要保存批次办理设置，请先在自动化里保存一个已发布的常用流程。',
  },
  'saveTpl.errorBatchUnread': {
    en: 'Could not read the current batch settings. Check automation access and try again.',
    zh: '读不到当前的批次办理设置。请核对自动化权限后重试。',
  },
  'batchSetup.denied': {
    en: 'This table has batch workflow settings waiting for review. You need automation management permission to open them. Ask someone with that permission to review the imported settings.',
    zh: '这张表有待核对的批次办理设置。你没有自动化管理权限，无法打开设置。请让有权限的人核对导入的方案。',
  },
  'saveTpl.submit': { en: 'Save as template', zh: '保存为模板' },
  'saveTpl.saving': { en: 'Saving...', zh: '正在保存...' },
  'saveTpl.cancel': { en: 'Cancel', zh: '取消' },
  'saveTpl.close': { en: 'Close', zh: '关闭' },
  'saveTpl.errorNoName': { en: 'Enter a template name.', zh: '请填写模板名称。' },
  'saveTpl.errorNoFields': { en: 'Pick at least one field.', zh: '请至少勾选一个字段。' },
  'saveTpl.failed': { en: 'Failed to save as template', zh: '存为模板失败' },
  'saveTpl.successTitle': { en: 'Template saved', zh: '模板已保存' },
  'saveTpl.warningsTitle': {
    en: 'Some fields were downgraded in the template:',
    zh: '以下字段在模板里做了降级:',
  },
  'saveTpl.openCenter': { en: 'View in Template Center', zh: '去模板中心查看' },

  'error.loadSheets': { en: 'Failed to load sheets', zh: '加载数据表失败' },
  'error.loadSheetMetadata': { en: 'Failed to load sheet metadata', zh: '加载数据表元数据失败' },
  'error.loadBaseMetadata': { en: 'Failed to load base metadata', zh: '加载工作区元数据失败' },
}

export function workbenchLabel(key: WorkbenchLabelKey, isZh: boolean): string {
  const entry = WORKBENCH_LABELS[key]
  return isZh ? entry.zh : entry.en
}

// --- Interpolation helpers (not keys) ---

// saveTplSource: A10 phase 1(客户反馈 2026-09-24 #8)——「把当前数据表存为模板」对话框的
// 来源行,baseName/sheetName 都是用户数据,原样拼进去不翻译。
// N7(2026-09-26 对抗评审):bases 列表是异步加载的(loadBases() 在 onMounted 里跑),对话框在
// 那次请求落地前打开时 baseName 会是空串——`来源：/ 订单`(空前缀 + 斜杠)比不写工作区名更难看、
// 更像是坏了。工作区名未知时只显示数据表名,不留一个空的 "/" 前缀。
export function saveTplBatchFields(names: string[], isZh: boolean, unavailableCount = 0): string {
  const known = names.map((name) => name.trim()).filter((name) => name.length > 0)
  const count = Number.isFinite(unavailableCount) && unavailableCount > 0 ? Math.floor(unavailableCount) : 0
  const knownText = known.length === 0 ? '' : isZh
    ? `批次办理设置引用了这些字段，请勾选后再保存：${known.join('、')}`
    : `Batch settings use these fields. Select them before saving: ${known.join(', ')}`
  const unavailableText = count === 0 ? '' : isZh
    ? `有 ${count} 列已不可用。这些列不在当前表中，请先处理后再保存。`
    : `${count} bound ${count === 1 ? 'column is' : 'columns are'} unavailable. ${count === 1 ? 'It is' : 'They are'} not on this table; resolve ${count === 1 ? 'it' : 'them'} before saving.`
  return [knownText, unavailableText].filter(Boolean).join(' ')
}

export function saveTplSource(baseName: string, sheetName: string, isZh: boolean): string {
  const trimmedBase = baseName.trim()
  const trimmedSheet = sheetName.trim()
  if (!trimmedBase) return isZh ? `来源：${trimmedSheet}` : `Source: ${trimmedSheet}`
  return isZh ? `来源：${trimmedBase} / ${trimmedSheet}` : `Source: ${trimmedBase} / ${trimmedSheet}`
}

// conflictMessage: `{field} changed elsewhere.[ Latest version is {v}.] Reload
// the row or retry your edit.` — the version segment is OPTIONAL (omitted when
// version is not a finite number). Output never contains literal `[` / `]`.
export function conflictMessage(field: string, version: number | null | undefined, isZh: boolean): string {
  const hasVersion = typeof version === 'number' && Number.isFinite(version)
  if (isZh) {
    const versionPart = hasVersion ? ` 最新版本为 ${version}。` : ''
    return `${field} 已在别处被修改。${versionPart} 请重新加载该行或重试你的修改。`
  }
  const versionPart = hasVersion ? ` Latest version is ${version}.` : ''
  return `${field} changed elsewhere.${versionPart} Reload the row or retry your edit.`
}

// presenceLabel: en pluralizes ("1 active collaborator" / "N active
// collaborators"); zh has no plural.
export function presenceLabel(n: number, isZh: boolean): string {
  if (isZh) return `${n} 位活跃协作者`
  return `${n} active collaborator${n === 1 ? '' : 's'}`
}

// presenceTitle: ids joined as-is (user ids are not translated); empty -> a
// "no collaborators" message.
export function presenceTitle(ids: string[], isZh: boolean): string {
  if (ids.length === 0) return isZh ? '无活跃协作者' : 'No active collaborators'
  return isZh ? `当前在线：${ids.join(', ')}` : `Active now: ${ids.join(', ')}`
}

// commentInboxTitle: n>0 -> "{n} comment updates need attention"; n===0 ->
// "Open comment inbox" (the no-badge title).
export function commentInboxTitle(n: number, isZh: boolean): string {
  if (n > 0) return isZh ? `${n} 条评论待处理` : `${n} comment updates need attention`
  return isZh ? '打开评论收件箱' : 'Open comment inbox'
}

export function mentionsUnread(n: number, isZh: boolean): string {
  return isZh ? `${n} 条未读` : `${n} unread`
}

export function mentionsRecords(n: number, isZh: boolean): string {
  return isZh ? `${n} 条记录` : `${n} record${n === 1 ? '' : 's'}`
}

// Template names are user/data values and pass through raw.
export function templateInstalled(templateName: string, isZh: boolean): string {
  return isZh ? `已安装 ${templateName}` : `Installed ${templateName}`
}

export function formSubmitSuccess(mode: 'create' | 'update', isZh: boolean): string {
  if (mode === 'create') return isZh ? '记录已创建' : 'Record created'
  return isZh ? '更改已保存' : 'Changes saved'
}

export function recordsImported(n: number, isZh: boolean): string {
  return isZh ? `${n} 条记录已导入` : `${n} record${n === 1 ? '' : 's'} imported`
}

export function recordsFailedToImport(
  n: number,
  rowNumbers: number[],
  firstError: string,
  isZh: boolean,
): string {
  const errorPart = firstError.trim()
  if (isZh) {
    const rows = rowNumbers.length > 0 ? `（${rowNumbers.map((row) => `第 ${row} 行`).join('，')}）` : ''
    const error = errorPart ? `。${errorPart}` : ''
    return `${n} 条记录导入失败${rows}${error}`.trim()
  }
  const rows = rowNumbers.length > 0 ? ` (${rowNumbers.map((row) => `row ${row}`).join(', ')})` : ''
  const error = errorPart ? `. ${errorPart}` : ''
  return `${n} record${n === 1 ? '' : 's'} failed to import${rows}${error}`.trim()
}

export function duplicateRowsSkipped(n: number, isZh: boolean): string {
  return isZh ? `${n} 条重复行已跳过` : `${n} duplicate row${n === 1 ? '' : 's'} skipped`
}

// Row clipboard (右键「复制此行」/「粘贴为新行」).
/** `manual`: 备料 manual rows, which take over only part of the source row. */
export function pasteRowsConfirm(n: number, manual: boolean, isZh: boolean): string {
  const rows = `${n} new row${n === 1 ? '' : 's'}`
  if (manual) {
    return isZh
      ? `将在本表新增 ${n} 行，带入可以复制的内容（进度与回复、PLM 身份列不复制），父组件能带上的一并带上。确定吗？`
      : `Add ${rows} to this sheet with the values that can be copied (not progress, replies or PLM identity), and the parent component where it can be kept?`
  }
  return isZh ? `将根据复制的行在本表新增 ${n} 行，带入可以复制的内容。确定吗？` : `Add ${rows} to this sheet from the copied rows?`
}
export function pasteRowsLimit(limit: number, isZh: boolean): string {
  return isZh ? `一次最多新增 ${limit} 行，请减少勾选后重试。` : `Add at most ${limit} rows at a time. Tick fewer rows and try again.`
}
export function rowsPasted(n: number, isZh: boolean): string {
  return isZh ? `已新增 ${n} 行` : `Added ${n} row${n === 1 ? '' : 's'}`
}
/** Goes before the result of a paste that ended after the user moved to another sheet. */
export function rowsPastedElsewhere(sheetName: string, isZh: boolean): string {
  return isZh ? `「${sheetName}」：` : `"${sheetName}": `
}
export function rowsPastePartial(done: number, left: number, unknown: number, reason: string | null, isZh: boolean): string {
  const parts = isZh
    ? [`已新增 ${done} 行`, left ? `${left} 行未新增` : '', unknown ? `${unknown} 行结果不明，请先在表中核对，避免重复` : '']
    : [`Added ${done}`, left ? `${left} not added` : '', unknown ? `${unknown} unconfirmed: check the sheet before adding it again` : '']
  const text = parts.filter(Boolean).join(isZh ? '，' : '; ') + (isZh ? '。' : '.')
  return reason ? `${text}${isZh ? '原因：' : ' Reason: '}${reason}` : text
}
/** What this sheet takes away from the caller's workspace permissions, in the order the notice lists it. */
export type LimitedSheetAction = 'create' | 'edit' | 'delete' | 'fields' | 'access' | 'views'
const LIMITED_SHEET_ACTIONS: Record<LimitedSheetAction, { en: string; zh: string }> = {
  create: { en: 'record creation', zh: '新增记录' },
  edit: { en: 'editing', zh: '编辑' },
  delete: { en: 'deletion', zh: '删除' },
  fields: { en: 'field changes', zh: '修改字段' },
  access: { en: 'sheet access changes', zh: '修改数据表权限' },
  views: { en: 'view configuration', zh: '配置视图' },
}
export function limitedSheetAccessMessage(actions: LimitedSheetAction[], isZh: boolean): string {
  if (isZh) {
    return actions.length
      ? `此数据表限制了您的工作区权限，不能使用：${actions.map((action) => LIMITED_SHEET_ACTIONS[action].zh).join('、')}。`
      : '此数据表限制了您的工作区权限，部分操作不能使用。'
  }
  const names = actions.map((action) => LIMITED_SHEET_ACTIONS[action].en)
  const listed = names.length > 2 ? `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}` : names.join(' and ')
  const scope = names.length
    ? `${listed} ${names.length === 1 ? 'is' : 'are'} limited on this sheet.`
    : 'Some actions are intentionally limited on this sheet.'
  return `This sheet narrows your workspace permissions. ${scope}`
}
export function deleteRowsConfirm(n: number, isZh: boolean, selected = n): string {
  if (selected > n) {
    return isZh ? `选中的 ${selected} 行里有 ${n} 行可以删除，其余保留。确定删除这 ${n} 行吗？`
      : `${n} of the ${selected} selected rows can be deleted; the others stay. Delete ${n === 1 ? 'it' : 'them'}?`
  }
  return isZh ? `确定删除 ${n} 行吗？` : `Delete ${n} row${n === 1 ? '' : 's'}?`
}

export function recordsDeleted(n: number, isZh: boolean): string {
  return isZh ? `${n} 条记录已删除` : `${n} record${n === 1 ? '' : 's'} deleted`
}

export function recordNotFound(recordId: string, isZh: boolean): string {
  return isZh ? `未找到记录：${recordId}` : `Record not found: ${recordId}`
}

// Sheet-delete confirm (workbench onDeleteSheet). Names the sheet the user is about to delete and
// states the consequence honestly: records are hidden with the sheet (soft delete), and only an
// authorized administrator can bring it back from the sheet recycle bin.
export function sheetDeleteConfirm(sheetName: string, isZh: boolean): string {
  return isZh
    ? `删除数据表「${sheetName}」？记录会一并隐藏，有权限的管理员可从回收站恢复整表。`
    : `Delete sheet "${sheetName}"? Its records are hidden with it; an authorized administrator can restore the table from the recycle bin.`
}

// Sheet-delete failure copy, chosen by the server's error CODE (the codes are stable contracts;
// the status alone cannot tell "plugin-managed" from a generic conflict). Unknown codes fall back to
// the server's own message when it sent one, else the generic failure toast.
export function sheetDeleteErrorMessage(
  error: { code?: string; message?: string } | null | undefined,
  isZh: boolean,
): string {
  switch (error?.code) {
    case 'SHEET_PLUGIN_MANAGED': return workbenchLabel('toast.sheetPluginManaged', isZh)
    case 'SHEET_SYSTEM_MANAGED': return workbenchLabel('toast.sheetSystemManaged', isZh)
    case 'SHEET_DELETED': return workbenchLabel('toast.sheetAlreadyDeleted', isZh)
    default: return error?.message || workbenchLabel('toast.sheetDeleteFailed', isZh)
  }
}

export function formulaRecomputeNotice(report: FormulaBulkRecomputeResult, isZh: boolean): string | null {
  if (report.failed) {
    return isZh
      ? '公式已保存，重算未完成。请刷新页面，核对当前公式后重新保存。'
      : 'Formula saved. Recalculation did not finish. Refresh and check the current formula before saving again.'
  }
  const count = report.taintSkipped
  if (!Number.isSafeInteger(count) || count < 1) return null
  return isZh
    ? `公式已保存，${count} 条记录保留了原值。请确认有权读取相关数据后重新保存。`
    : `Formula saved. ${count} ${count === 1 ? 'row kept its previous value' : 'rows kept their previous values'}. Check your read access to the source data before saving again.`
}

// Field-delete failure copy, chosen by the server's error CODE, mirroring sheetDeleteErrorMessage.
// #5707 made DELETE /api/multitable/fields/:fieldId answer 409 MANAGED_FIELD_DELETE_REFUSED for a
// field on a plugin-managed sheet; its message is English (and values-free), so surfacing it raw
// left zh-CN users reading English. Unknown codes keep the previous behaviour: the server's own
// message when it sent one, else the generic failure toast.
export function fieldDeleteErrorMessage(
  error: { code?: string; message?: string } | null | undefined,
  isZh: boolean,
): string {
  switch (error?.code) {
    case 'MANAGED_FIELD_DELETE_REFUSED': return workbenchLabel('toast.fieldManagedRefused', isZh)
    default: return error?.message || workbenchLabel('toast.fieldDeleteFailed', isZh)
  }
}

// S2 dry-run conflicts: the server emits English messages plus a stable
// `kind`; the client localizes by kind (formula dry-run convention) and may
// show the raw message as secondary detail. Unknown kinds pass through raw.
export function templateConflictKindLabel(kind: string, isZh: boolean): string {
  switch (kind) {
    case 'base_exists': return isZh ? '工作区已存在' : 'Base already exists'
    case 'sheet_exists': return isZh ? '数据表已存在' : 'Sheet already exists'
    case 'view_exists': return isZh ? '视图已存在' : 'View already exists'
    case 'template_duplicate_id': return isZh ? '模板内部 id 重复' : 'Duplicate id inside template'
    default: return kind
  }
}

// MetaTemplateCard counts: zh "{n} 个数据表/字段/视图"; en pluralized.
export function cardSheets(n: number, isZh: boolean): string {
  return isZh ? `${n} 个数据表` : `${n} sheet${n === 1 ? '' : 's'}`
}

export function cardFields(n: number, isZh: boolean): string {
  return isZh ? `${n} 个字段` : `${n} field${n === 1 ? '' : 's'}`
}

export function cardViews(n: number, isZh: boolean): string {
  return isZh ? `${n} 个视图` : `${n} view${n === 1 ? '' : 's'}`
}
