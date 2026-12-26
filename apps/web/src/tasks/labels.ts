// Label tables for the tasks surfaces — M4 frontend design §9 (`R20`, option (a): every
// task-surface string, including the M2 / M3 copy that used to be hard-coded in TasksView.vue,
// the nav badge component and tasksDateDisplay.ts, lives here).
// Shape: a flat `*_ZH` / `*_EN` pair,
// `EN: Record<keyof typeof ZH, string>` so vue-tsc enforces key parity, consumed as
// `computed(() => (isZh.value ? ZH : EN))` from `useLocale()` and read as `t.xxx` in templates.
// tests/tasks-labels.spec.ts pins the same parity at runtime plus: every ZH value contains CJK,
// no EN value does, and the two never coincide.
//
// RULED(2026-10-07): [R20] — option (a): every task string lives here, the M2 / M3 ones
// included, with the ZH / EN spec.
//
// Three tables:
//   - `TASKS_ZH` / `TASKS_EN`         plain strings (view chrome, states, inline error copy).
//   - `TASKS_FMT_ZH` / `TASKS_FMT_EN` sentences with an interpolated value, as functions.
//   - `TASKS_CODE_KEYS`               contract error code -> key of the plain-string table, read
//                                     through `codeMessage(code, t)`.
//
// The Chinese values of the retrofitted M2 / M3 strings are byte-identical to what the views
// rendered before this table existed — the existing specs pin them with `.toBe`.
//
// Not in these tables: `data-testid` values, `aria-*` attribute NAMES, and the route meta
// `title` / `titleZh` (the route table carries both languages itself).

export const TASKS_ZH = {
  // /tasks — list page chrome
  listTitle: '任务',
  viewSwitcherLabel: '任务视角',
  viewAssigned: '分配给我',
  viewFollowing: '关注中',
  viewCreated: '我创建的',
  viewDelegated: '我委派的',
  viewAnyRole: '任一角色',
  // G2-core: the status switch beside the view switcher (default 未完成).
  statusFilterLabel: '任务状态',
  statusFilterOpen: '未完成',
  statusFilterDone: '已完成',
  statusFilterAll: '全部',
  createTitlePlaceholder: '新建任务标题',
  createAssigneesLabel: '负责人',
  createAssignSelf: '我',
  createPeopleUnavailable: '暂时无法确认当前用户，不能选择其他负责人。请刷新后重试。',
  create: '创建',
  createInvalidTitle: '标题为空或包含无法保存的字符',
  createFailed: '创建任务失败，请稍后重试',
  // after a create while 已完成 is on: the new task is not completed, so this filter hides it
  createdHiddenByFilter: '任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。',
  // The chosen view and an active filter both leave the new task out.
  createdHiddenByViewAndFilter: '任务已创建。当前视图和筛选下，列表中不显示它。',
  createdHiddenByView: '任务已创建。当前视图下，列表中不显示它。',
  createdHiddenShowOpen: '查看未完成任务',
  createdHiddenOpenTask: '打开新任务',
  // the same, when the new task's title does not hold the search text
  createdHiddenBySearch: '任务已创建。当前搜索条件下，列表中不显示它。',
  // the list page's title search
  searchLabel: '按标题搜索任务',
  searchPlaceholder: '搜索任务标题',
  searchInvalid: '搜索内容无效，请修改后重试',
  listEmptySearch: '当前筛选下没有标题匹配的任务',
  listEmpty: '暂无任务',
  // G2-core: the empty line names the status filter it was read under.
  listEmptyOpen: '暂无未完成任务',
  listEmptyDone: '暂无已完成任务',
  listLoadFailed: '加载任务失败，请稍后重试',
  listLoadMoreFailed: '未能加载更多任务，已加载的任务仍保留。请重试「加载更多」。',
  loading: '加载中…',
  statusOpen: '进行中',
  statusDone: '已完成',
  rowOverdue: '已逾期',
  complete: '完成',
  reopen: '重启',
  // the detail page's complete / reopen buttons when the click would change nothing ("all" mode)
  completeNoopNotAssignee: '你不是此任务的负责人：「全部负责人完成」模式下由各负责人完成自己的部分',
  completeNoopOwnPartDone: '你已完成自己的部分，正在等待其他负责人完成',
  reopenSelfNoop: '你没有已完成的部分可以重启',
  // a done "all" mode task: reopen every assignee's part (scope all); `reopen` is one's own part
  reopenAll: '重启全部',
  // its inline confirmation: it reopens other assignees' finished parts too
  reopenAllConfirmPrompt: '确认重启全部负责人的部分？已完成的负责人需要重新完成。',
  reopenAllConfirm: '确认重启全部',
  // a list row of an "all" mode task: the row has no assignee state, so complete / reopen happen
  // on the task detail, which turns off a click that would change nothing
  rowCompleteInDetail: '在任务详情中完成',
  rowReopenInDetail: '在任务详情中重启',
  modeAll: '全部负责人完成',
  modeAny: '任一负责人完成',
  // the create form's optional due date: with a date, the server sets the default reminder
  createDueDateLabel: '截止日期（可选）',
  createDueTimeLabel: '截止时间（可选）',
  createDueRemindNote: '将按任务设置中的「新任务的缺省提醒」生成提醒',
  createDueZoneUnavailable: '无法读取浏览器时区：请先不填截止日期创建，再到任务详情中设置',

  // context states and the org-guidance block (shared by every task page)
  orgMissing: '请先选择一个组织后再查看任务',
  contextUnavailable: '任务功能未启用或当前服务不支持',
  contextForbidden: '您没有权限查看任务',
  contextError: '加载任务时出现错误，请稍后重试',

  // action banner (list row actions and every detail action share it)
  actionForbidden: '您没有权限修改此任务',
  actionFailed: '操作失败，请稍后重试',

  // /tasks/:id — detail page chrome
  detailTitle: '任务详情',
  backToList: '返回任务列表',
  backToTodos: '返回我的待办',
  detailNotFound: '未找到该任务',
  detailForbidden: '您没有权限查看此任务',
  detailLoadFailed: '加载任务详情失败，请稍后重试',
  assigneeNotDone: '未完成',
  remove: '移除',
  addAssigneePlaceholder: '添加负责人（用户ID）',
  addAssignee: '添加负责人',
  switchModeLabel: '切换完成模式：',
  subtasksHeading: '子任务',
  depthLabel: '层级深度：',
  parentLabel: '父任务：',
  noChildren: '暂无子任务',
  setParentPlaceholder: '设为子任务（填写父任务ID）',
  setParent: '设置父任务',
  makeIndependent: '取消父任务',
  // The task picker (TaskPicker.vue): the parent picked by title on the task page, a task picked by
  // title on the list page.
  pickParent: '选择父任务',
  setParentByIdToggle: '按任务 ID 设置',
  taskPickerSearchLabel: '搜索任务',
  taskPickerSearchPlaceholder: '输入任务标题',
  taskPickerTypeToSearch: '输入标题开始搜索',
  taskPickerNoMatch: '没有匹配的任务',
  taskPickerRefineSearch: '匹配的任务较多，请输入更完整的标题',
  taskPickerLoadFailed: '加载任务失败，请稍后重试',
  followersHeading: '关注人',
  followersUnknown: '关注人列表在有变更后才会显示',
  addFollowerPlaceholder: '添加关注人（用户ID）',
  addFollower: '添加关注人',
  // Package 1b — the people picker (TaskPeoplePicker.vue) and the names on the detail page.
  pickAssignee: '选择负责人',
  pickFollower: '选择关注人',
  pickListMember: '选择清单成员',
  addByIdToggle: '按用户 ID 添加',
  peopleSearchLabel: '搜索人员',
  peopleSearchPlaceholder: '输入姓名或用户 ID',
  peopleTypeToSearch: '输入姓名开始搜索',
  peopleRefineSearch: '匹配的人员较多，请输入更完整的姓名',
  peopleNoMatch: '没有匹配的人员',
  peopleCannotUseTasks: '还不能使用任务',
  peopleCannotUseTasksHint: '需管理员为其开通任务权限后才能被指派',
  peopleListMemberNoAccessHint: '加入清单不会自动开通任务权限',
  peopleAlreadyMember: '已是成员',
  peoplePendingMember: '待添加',
  peopleLoadFailed: '加载人员失败，请稍后重试',
  peopleRateLimited: '搜索过于频繁，请稍后再试',
  peopleSelectedLabel: '已选人数：',
  peopleConfirm: '确定',
  memberInactiveMark: '已停用',
  leave: '退出关注',
  commentsHeading: '评论',
  commentsLoadFailed: '加载评论失败，请稍后重试',
  commentsTruncated: '评论较多，未全部显示；较新的评论可能不在下方列表中',
  commentDeleted: '已删除',
  save: '保存',
  cancel: '取消',
  edit: '编辑',
  delete: '删除',
  postComment: '发表评论',
  deleteTask: '删除任务',
  deleteConfirmPrompt: '确认删除此任务？此操作无法撤销。',
  deleteConfirm: '确认删除',

  // /tasks list header — the entry to /tasks/settings (design §2.2)
  settingsLink: '设置',

  // /tasks/settings (design §4.5, §7.1). The page also reads `backToList`, `loading`, `save`, the
  // four context-state strings and the six settings codes below.
  // RULED(2026-10-07): [R02] — the four fields and the wording of their closed sets.
  // RULED(2026-10-07): [R07] — the daily reminder needs a time zone.
  settingsTitle: '任务设置',
  // ASSUMPTION(task-m4-fe): [own-19] (PR-3a) — the read is a 404 both for a missing route and for
  // a missing org, so the copy names both causes.
  settingsNotFound: '无法读取设置：当前服务不支持，或尚未选择组织',
  settingsForbidden: '您没有权限查看任务设置',
  settingsLoadFailed: '加载任务设置失败，请稍后重试',
  settingsBadgeScopeLegend: '红点统计范围',
  settingsBadgeScopeOff: '关闭',
  settingsBadgeScopeOverdue: '仅逾期',
  settingsBadgeScopeOverdueOrToday: '逾期与今天到期',
  settingsDailyReminder: '每日汇总提醒',
  settingsDailyReminderNote: '按你的时区每天固定时刻发送；是否实际发送取决于服务端配置',
  settingsRemindPolicyLabel: '新任务的缺省提醒',
  settingsRemindPolicyDefault: '按缺省规则',
  settingsRemindPolicyNone: '不提醒',
  settingsTimeZoneLabel: '时区',
  settingsTimeZonePlaceholder: 'IANA 时区名，例如 Asia/Shanghai',
  settingsUseBrowserTimeZone: '使用浏览器时区',
  settingsTimeZoneAutofilled: '已按浏览器时区填入，可修改',
  settingsSaved: '已保存',
  settingsSaveForbidden: '您没有权限修改任务设置',
  settingsSaveUnavailable: '无法保存设置：当前服务不支持',
  settingsSaveFailed: '保存设置失败，请稍后重试',

  // /tasks/:id — the read-only rows of the PR-3a S4 fields (design §7.2's display layer)
  detailStartLabel: '开始：',
  noStartDate: '无开始日期',
  detailDescriptionLabel: '描述：',
  noDescription: '无描述',
  detailRemindLabel: '提醒：',
  noReminder: '不提醒',
  // /tasks/:id — package 2: the record a dispatched task came from (a link when one can be built)
  detailSourceLabel: '来源：',
  detailSourceRecord: '多维表记录',

  // /tasks/:id — the editor (design §4.3, §7.2, §7.3). The submit button reads `save`.
  // RULED(2026-10-07): [R03] — editing through one PATCH, with a review prompt after a 409.
  editorHeading: '编辑任务',
  editorTitleLabel: '标题',
  editorDescriptionLabel: '描述',
  editorDueDateLabel: '截止日期',
  editorDueTimeLabel: '截止时间',
  editorStartDateLabel: '开始日期',
  editorStartTimeLabel: '开始时间',
  editorTimeZoneLabel: '时区',
  editorTimeZonePlaceholder: 'IANA 时区名，例如 Asia/Shanghai',
  editorUseBrowserTimeZone: '使用浏览器时区',
  editorReminderLegend: '提醒',
  editorReminderNone: '不提醒',
  editorReminderAt: '指定时刻',
  editorReminderTimeLabel: '提醒时刻',
  editorReminderFollowsDefault: '与默认时间一致的提醒会随截止日期调整。给原本没有截止日期和提醒的任务添加截止日期时，可能会按创建人的设置添加提醒。',
  editorKeepOriginalReminder: '保留原提醒',
  editorReminderKept: '保存时将保留原提醒时刻。',
  editorReminderKeptNone: '保存后仍不提醒。',
  editorReminderReloaded: '已保存的提醒已有变化，现显示最新设置。如需保留这一设置，请点「保留原提醒」。',
  editorDiscard: '放弃我的修改',
  editorServerUpdated: '服务端已更新；你未保存的修改仍保留',
  // `VERSION_CONFLICT` without a usable `currentVersion` in the 409 body; with one, the
  // `versionConflict` format entry renders instead.
  versionConflictUnknown: '任务已被他人修改，已载入最新内容，请核对后再保存',

  // /tasks/:id — the lists holding the task (design §4.3 `TaskDetailLists`)
  // RULED(2026-10-07): [R04] — the section does not assume the task shows in any list view.
  listsHeading: '所属清单',
  listsEmpty: '尚未加入任何清单',
  listsNotMember: '（你不是成员）',
  listsMineUnavailable: '暂时无法读取你的清单，清单以 ID 显示',
  listsAddLabel: '加入清单',
  listsAddPlaceholder: '选择清单',
  listsAdd: '加入',
  listsNoCandidates: '没有可加入的清单',
  listsRemove: '移出',
  listsRemoveConfirmPrompt: '确认将此任务移出该清单？',
  listsRemoveConfirm: '确认移出',
  // RULED(2026-10-07): [own-25] (PR-3a, R12 (a1)) — adding needs a direct role on the task;
  // the copy reads the folded 404 that way (`[fe-02]`).
  listsAddNotFound: '无法加入：你需要是该任务的创建人或负责人',

  // Shared by the lists sidebar and the list page's activity panel.
  loadMore: '加载更多',
  listRoleOwner: '所有者',
  listRoleEdit: '可编辑',
  listRoleRead: '只读',
  listArchivedMark: '已归档',

  // /tasks — the lists sidebar (design §4.1 `TaskListsSidebar`)
  sidebarHeading: '我的清单',
  sidebarShowArchived: '显示已归档',
  sidebarEmpty: '还没有清单',
  sidebarLoadFailed: '加载清单失败，请稍后重试',
  sidebarForbidden: '您没有权限查看任务清单',
  sidebarUnavailable: '清单功能暂不可用',
  sidebarLoadMoreFailed: '加载更多清单失败，请稍后重试',
  sidebarCreateLabel: '新清单名称',
  sidebarCreatePlaceholder: '清单名称',
  sidebarCreate: '新建清单',
  sidebarCreateForbidden: '您没有权限创建清单',
  sidebarCreateFailed: '创建清单失败，请稍后重试',

  // /task-lists/:id — the list page (design §2.4, §4.2). The page also reads `backToList`,
  // `loading`, `save`, `cancel`, `actionFailed`, `listsRemoveConfirm`, the four context-state
  // strings and the list / item codes below.
  listPageTitle: '任务清单',
  // ASSUMPTION(task-m4-fe): [own-09] (PR-3a) — a missing list, another org's list and a list the
  // viewer is not a member of are one 404, so the copy names both causes.
  listNotFound: '清单不存在或你不是成员',
  listForbidden: '您没有权限查看此清单',
  listPageLoadFailed: '加载清单失败，请稍后重试',
  listMyRoleLabel: '我的角色：',
  listRename: '改名',
  listRenameLabel: '清单名称',
  listArchive: '归档',
  listUnarchive: '取消归档',
  listWriteNotFound: '清单不可用或你已不是成员',
  listWriteForbidden: '您没有权限修改此清单',
  listItemsHeading: '清单内的任务',
  listItemsEmpty: '清单中还没有任务',
  listItemsUnavailable: '暂时无法读取清单中的任务',
  listItemsTruncated: '清单中的任务较多，未全部显示',
  listAddTaskLabel: '加入任务（任务 ID）',
  listAddTaskPlaceholder: '任务 ID',
  listAddTask: '加入任务',
  listPickTask: '选择任务',
  listCreateAndAdd: '创建并加入清单',
  listCreatedAddFailed: '任务已创建，但没有加入这个清单。',
  listRetryAdd: '重试加入',
  listAddTaskByIdToggle: '按任务 ID 加入',
  // RULED(2026-10-07): [own-25] (PR-3a, R12 (a1)) — adding needs a direct role on the task
  // (creator or assignee; an edit right that comes only from a list does not count), and the 404
  // folds that with a missing task and an unavailable list.
  listAddTaskNotFound: '任务不存在、你不是它的创建人或负责人，或清单不可用',
  listRemoveTask: '移出清单',
  listRemoveTaskConfirmPrompt: '确认将此任务移出清单？',
  // RULED(2026-10-07): [R19] — the list's activity, read on demand.
  listEventsToggle: '动态',
  listEventsHeading: '清单动态',
  listEventsEmpty: '暂无动态',
  listEventsLoadFailed: '加载动态失败，请稍后重试',
  // The words of the activity's closed event-type set (`TASKS_LIST_EVENT_KEYS` below).
  listEventCreated: '创建了清单',
  listEventRenamed: '重命名了清单',
  listEventArchived: '归档了清单',
  listEventUnarchived: '取消归档了清单',
  listEventOwnerTransferred: '转让了所有权',
  listEventMemberAdded: '添加了成员',
  listEventMemberRemoved: '移除了成员',
  listEventMemberRoleChanged: '更改了成员角色',
  listEventItemAdded: '加入了任务',
  listEventItemRemoved: '移出了任务',
  listEventGroupCreated: '新建了分组',
  listEventGroupRenamed: '重命名了分组',
  listEventGroupDeleted: '删除了分组',
  listEventFieldBound: '绑定了字段',
  listEventFieldUnbound: '解绑了字段',

  // /task-lists/:id — the members dialog (design §5.2) and the header button that opens it. The
  // dialog also reads `loading`, `remove`, `cancel`, `actionFailed`, the three role labels,
  // `listWriteNotFound`, `listWriteForbidden`, `listForbidden`, `codeLimitMembers` and the member
  // codes below.
  listMembers: '成员',
  membersTitle: '清单成员',
  membersEmpty: '暂无成员',
  membersLoadFailed: '加载成员失败，请稍后重试',
  membersCreatorMark: '创建人',
  membersTransfer: '设为所有者',
  membersTransferConfirm: '确认转让',
  membersPickByName: '按姓名选择',
  membersAddLabel: '添加成员（用户 ID）',
  membersAddPlaceholder: '用户 ID',
  membersAddRoleLabel: '角色',
  membersAdd: '添加成员',
  membersLeave: '退出清单',
  membersLeavePrompt: '确认退出此清单？',
  membersLeaveConfirm: '确认退出',
  membersClose: '关闭',

  // The grouping board (design §4.4, §6) — the list page's groups and the personal groups of the
  // assigned view. It also reads `save`, `cancel`, `listRename`, `actionFailed`, `codeLimitGroups`
  // and the group codes below.
  groupsUnavailable: '分组不可用',
  groupsRefresh: '刷新',
  groupsUnsorted: '未排序',
  groupsEmpty: '此分组暂无任务',
  groupsDragHandle: '拖动以排序',
  groupsMoveUp: '上移',
  groupsMoveDown: '下移',
  groupsAddToOrder: '加入排序',
  groupsSaving: '正在保存顺序',
  groupsReorderOff: '部分任务未显示，排序已停用',
  groupsCreateLabel: '新分组名称',
  groupsCreatePlaceholder: '分组名称',
  groupsCreate: '新建分组',
  groupsRenameLabel: '分组新名称',
  // ASSUMPTION(task-m4-fe): [own-24] (PR-3a) — the personal default group has no id before its row
  // exists, so it cannot be renamed yet.
  groupsDefaultRenameHint: '首次排序或新建分组后可改名',
  groupsDelete: '删除分组',
  groupsDeleteConfirm: '确认删除',
  groupsNotFound: '任务或分组已不可用',
  groupsForbidden: '您没有权限调整分组',

  // tasksDateDisplay.ts — the all-day form's placeholder and time-zone brackets (§9.1: the EN
  // brackets are ASCII because the fullwidth pair counts as CJK in the parity spec's class)
  noDueDate: '无截止日期',
  timeZoneOpen: '（',
  timeZoneClose: '）',

  // Contract error codes -> inline copy (design §9.2 / §5.3). Keyed by `TASKS_CODE_KEYS` below.
  // M3 contract (task-m3-backend-design-20260928.md):
  codeInvalidParent: '无效的父任务',
  codeDepthExceeded: '任务层级已达上限',
  codeInvalidAssignees: '无效的用户',
  codeLimit: '人数已达上限',
  codeInvalidMode: '无效的完成模式',
  codeCommentBlank: '评论内容不能为空',
  codeCommentTooLong: '评论内容过长',
  codeCommentInvalidChar: '评论包含无法保存的字符',
  codeHasChildren: '请先删除子任务',
  codeTaskBusy: '任务正在被修改，请稍后重试',
  // PR-3a contract, task editing (S4). `VERSION_CONFLICT` carries a version number and is the
  // `versionConflict` entry of the format table instead.
  codeInvalidVersion: '版本信息缺失，请刷新页面',
  codeInvalidTitle: '标题不能为空',
  codeInvalidDescription: '描述过长或包含无法保存的字符',
  codeInvalidDate: '日期或时间格式不正确',
  codeInvalidTimeZone: '无效的时区',
  codeTimeZoneRequired: '设置日期时必须指定时区',
  codeInvalidRemindAt: '提醒时刻格式不正确',
  // PR-3a contract, settings (S3).
  codeInvalidSettings: '设置格式不正确',
  codeInvalidBadgeScope: '无效的红点范围',
  codeInvalidDailyReminderEnabled: '无效的每日提醒开关',
  codeInvalidPolicy: '无效的提醒策略',
  codeDailyReminderRequiresTimeZone: '开启每日提醒需要先设置时区',
  // PR-3a contract, lists / items / groups (S5, S7, S8).
  codeInvalidName: '名称不能为空',
  codeNameTooLong: '名称过长',
  codeInvalidTask: '无效的任务',
  codeIsDefault: '默认分组不能删除',
  codeInvalidGroup: '分组不存在',
  codeInvalidPosition: '位置已变化，请刷新后重试',
  codeInvalidGroupOrder: '分组顺序无效，请刷新后重试',
  codeGroupOrderConflict: '分组顺序已被他人更改，已载入最新顺序，请核对后再试',
  // PR-3a contract, list members (S6); `INACTIVE_ORG_MEMBER` also answers the task create and the
  // assignee / follower adds (S9).
  codeInvalidMember: '无效的用户',
  codeInvalidRole: '无效的角色',
  codeInactiveOrgMember: '该用户不在当前组织或已停用',
  // Task create and assignee adds: the named person cannot use the task feature yet.
  codeAssigneeTaskAccessRequired: '对方还不能使用任务功能，请管理员先为其开通任务权限。',
  // Package 2, a create sent from a multitable record (the task page never sends a source). Each says
  // only that this request created nothing.
  codeInvalidSource: '来源记录信息无效，这次没有创建任务',
  codeInvalidDispatchKey: '派发标识无效，这次没有创建任务',
  codeSourceNotReadable: '无法确认来源记录，这次没有创建任务',
  codeOwnerMustTransfer: '请先转让所有权',
  codeCreatedByImmutable: '清单创建人不能被移除',
  codeTargetNotMember: '对方不是清单成员',
  // `LIMIT` is one code with three call-site readings on the M4 surfaces (§9.2); the call site
  // picks the key, `codeMessage('LIMIT', t)` keeps the M3 reading (`codeLimit`).
  // ASSUMPTION(task-m4-fe): [D14] — the "10 lists per task" figure.
  codeLimitMembers: '成员数已达上限',
  codeLimitTaskLists: '一个任务最多属于 10 个清单',
  codeLimitGroups: '分组数已达上限',
}

export type TasksText = typeof TASKS_ZH

export const TASKS_EN: Record<keyof typeof TASKS_ZH, string> = {
  listTitle: 'Tasks',
  viewSwitcherLabel: 'Task views',
  viewAssigned: 'Assigned to me',
  viewFollowing: 'Following',
  viewCreated: 'Created by me',
  viewDelegated: 'Delegated by me',
  viewAnyRole: 'Any role',
  statusFilterLabel: 'Task status',
  statusFilterOpen: 'Not completed',
  statusFilterDone: 'Completed',
  statusFilterAll: 'All',
  createTitlePlaceholder: 'New task title',
  createAssigneesLabel: 'Assignees',
  createAssignSelf: 'Me',
  createPeopleUnavailable: 'Could not identify the current user to choose other assignees. Please refresh and try again.',
  create: 'Create',
  createInvalidTitle: 'The title is empty or contains characters that cannot be saved',
  createFailed: 'Could not create the task. Please try again later.',
  createdHiddenByFilter: 'Task created. It is not completed yet, so the current "Completed" filter does not show it.',
  createdHiddenByViewAndFilter: 'Task created. The current view and filter do not show it.',
  createdHiddenByView: 'Task created. The current view does not show it.',
  createdHiddenShowOpen: 'Show tasks not completed',
  createdHiddenOpenTask: 'Open the new task',
  createdHiddenBySearch: 'Task created. The current search does not show it.',
  searchLabel: 'Search tasks by title',
  searchPlaceholder: 'Search task titles',
  searchInvalid: 'This search cannot be used. Please change it and try again.',
  listEmptySearch: 'No task titles match under the current filter',
  listEmpty: 'No tasks yet',
  listEmptyOpen: 'No incomplete tasks',
  listEmptyDone: 'No completed tasks',
  listLoadFailed: 'Could not load tasks. Please try again later.',
  listLoadMoreFailed: 'Could not load more tasks. Your loaded tasks are still here. Try Load more again.',
  loading: 'Loading…',
  statusOpen: 'In progress',
  statusDone: 'Completed',
  rowOverdue: 'Overdue',
  complete: 'Complete',
  reopen: 'Reopen',
  completeNoopNotAssignee: 'You are not an assignee: in "All assignees complete" mode each assignee completes their own part',
  completeNoopOwnPartDone: 'Your part is done; waiting for the other assignees',
  reopenSelfNoop: 'You have no completed part to reopen',
  reopenAll: 'Reopen for everyone',
  reopenAllConfirmPrompt: "Reopen every assignee's part? Assignees who are done will need to complete again.",
  reopenAllConfirm: 'Confirm reopen for everyone',
  rowCompleteInDetail: 'Complete on the task page',
  rowReopenInDetail: 'Reopen on the task page',
  modeAll: 'All assignees complete',
  modeAny: 'Any assignee completes',
  createDueDateLabel: 'Due date (optional)',
  createDueTimeLabel: 'Due time (optional)',
  createDueRemindNote: 'A reminder is set from "Default reminder for new tasks" in the task settings',
  createDueZoneUnavailable: 'The browser time zone could not be read: create the task without a due date, then set it on the task page',

  orgMissing: 'Select an organization to view tasks',
  contextUnavailable: 'Tasks are not enabled, or this service does not support them',
  contextForbidden: 'You do not have permission to view tasks',
  contextError: 'Something went wrong while loading tasks. Please try again later.',

  actionForbidden: 'You do not have permission to change this task',
  actionFailed: 'The action failed. Please try again later.',

  detailTitle: 'Task details',
  backToList: 'Back to task list',
  backToTodos: 'Back to my to-dos',
  detailNotFound: 'Task not found',
  detailForbidden: 'You do not have permission to view this task',
  detailLoadFailed: 'Could not load the task details. Please try again later.',
  assigneeNotDone: 'Not completed',
  remove: 'Remove',
  addAssigneePlaceholder: 'Add assignee (user ID)',
  addAssignee: 'Add assignee',
  switchModeLabel: 'Completion mode:',
  subtasksHeading: 'Subtasks',
  depthLabel: 'Depth: ',
  parentLabel: 'Parent task:',
  noChildren: 'No subtasks yet',
  setParentPlaceholder: 'Make this a subtask (parent task ID)',
  setParent: 'Set parent task',
  makeIndependent: 'Remove parent task',
  pickParent: 'Choose a parent task',
  setParentByIdToggle: 'Set by task ID',
  taskPickerSearchLabel: 'Search tasks',
  taskPickerSearchPlaceholder: 'Task title',
  taskPickerTypeToSearch: 'Type a title to search',
  taskPickerNoMatch: 'No task matches',
  taskPickerRefineSearch: 'Many tasks match. Type more of the title.',
  taskPickerLoadFailed: 'Could not load tasks. Try again later.',
  followersHeading: 'Followers',
  followersUnknown: 'The follower list appears after a change is made',
  addFollowerPlaceholder: 'Add follower (user ID)',
  addFollower: 'Add follower',
  pickAssignee: 'Choose assignees',
  pickFollower: 'Choose followers',
  pickListMember: 'Choose list members',
  addByIdToggle: 'Add by user ID',
  peopleSearchLabel: 'Search people',
  peopleSearchPlaceholder: 'Name or user ID',
  peopleTypeToSearch: 'Type a name to search',
  peopleRefineSearch: 'Many people match. Type more of the name.',
  peopleNoMatch: 'No one matches',
  peopleCannotUseTasks: "Can't use tasks yet",
  peopleCannotUseTasksHint: 'An administrator must give them task access before they can be assigned',
  peopleListMemberNoAccessHint: 'Joining the list does not automatically grant task access.',
  peopleAlreadyMember: 'Already a member',
  peoplePendingMember: 'Pending',
  peopleLoadFailed: 'Could not load people. Try again later.',
  peopleRateLimited: 'Too many searches. Try again in a moment.',
  peopleSelectedLabel: 'Selected: ',
  peopleConfirm: 'Confirm',
  memberInactiveMark: 'deactivated',
  leave: 'Unfollow',
  commentsHeading: 'Comments',
  commentsLoadFailed: 'Could not load comments. Please try again later.',
  commentsTruncated: 'There are many comments and not all are shown; newer comments may be missing from the list below',
  commentDeleted: 'Deleted',
  save: 'Save',
  cancel: 'Cancel',
  edit: 'Edit',
  delete: 'Delete',
  postComment: 'Post comment',
  deleteTask: 'Delete task',
  deleteConfirmPrompt: 'Delete this task? This cannot be undone.',
  deleteConfirm: 'Confirm delete',

  settingsLink: 'Settings',

  settingsTitle: 'Task settings',
  settingsNotFound: 'Settings could not be read: this service does not support them, or no organization is selected',
  settingsForbidden: 'You do not have permission to view task settings',
  settingsLoadFailed: 'Could not load task settings. Please try again later.',
  settingsBadgeScopeLegend: 'Badge count scope',
  settingsBadgeScopeOff: 'Off',
  settingsBadgeScopeOverdue: 'Overdue only',
  settingsBadgeScopeOverdueOrToday: 'Overdue and due today',
  settingsDailyReminder: 'Daily summary reminder',
  settingsDailyReminderNote: 'Sent at a fixed time each day in your time zone; whether it is actually sent depends on the server configuration',
  settingsRemindPolicyLabel: 'Default reminder for new tasks',
  settingsRemindPolicyDefault: 'Use the default rule',
  settingsRemindPolicyNone: 'No reminder',
  settingsTimeZoneLabel: 'Time zone',
  settingsTimeZonePlaceholder: 'IANA time zone name, for example Asia/Shanghai',
  settingsUseBrowserTimeZone: 'Use browser time zone',
  settingsTimeZoneAutofilled: 'Filled in from your browser time zone; you can change it',
  settingsSaved: 'Saved',
  settingsSaveForbidden: 'You do not have permission to change task settings',
  settingsSaveUnavailable: 'Settings could not be saved: this service does not support them',
  settingsSaveFailed: 'Could not save the settings. Please try again later.',

  detailStartLabel: 'Start: ',
  noStartDate: 'No start date',
  detailDescriptionLabel: 'Description: ',
  noDescription: 'No description',
  detailRemindLabel: 'Reminder: ',
  noReminder: 'No reminder',
  detailSourceLabel: 'Source: ',
  detailSourceRecord: 'Multitable record',

  editorHeading: 'Edit task',
  editorTitleLabel: 'Title',
  editorDescriptionLabel: 'Description',
  editorDueDateLabel: 'Due date',
  editorDueTimeLabel: 'Due time',
  editorStartDateLabel: 'Start date',
  editorStartTimeLabel: 'Start time',
  editorTimeZoneLabel: 'Time zone',
  editorTimeZonePlaceholder: 'IANA time zone name, for example Asia/Shanghai',
  editorUseBrowserTimeZone: 'Use browser time zone',
  editorReminderLegend: 'Reminder',
  editorReminderNone: 'No reminder',
  editorReminderAt: 'At a set time',
  editorReminderTimeLabel: 'Reminder time',
  editorReminderFollowsDefault: 'A reminder that matches the default follows the deadline. Adding a deadline to a task with no deadline or reminder can create a reminder, depending on the creator\'s settings.',
  editorKeepOriginalReminder: 'Keep original reminder',
  editorReminderKept: 'Saving will keep the original reminder time.',
  editorReminderKeptNone: 'No reminder will be set when you save.',
  editorReminderReloaded: 'The saved reminder has changed. The latest setting is shown. To keep this setting, select Keep original reminder.',
  editorDiscard: 'Discard my changes',
  editorServerUpdated: 'The task was updated on the server; your unsaved changes are kept',
  versionConflictUnknown: 'This task was changed by someone else. The latest content has been loaded; please review it before saving.',

  listsHeading: 'Lists',
  listsEmpty: 'Not in any list yet',
  listsNotMember: ' (you are not a member)',
  listsMineUnavailable: 'Your lists could not be loaded; lists are shown by ID',
  listsAddLabel: 'Add to list',
  listsAddPlaceholder: 'Choose a list',
  listsAdd: 'Add',
  listsNoCandidates: 'No list to add this task to',
  listsRemove: 'Remove from list',
  listsRemoveConfirmPrompt: 'Remove this task from the list?',
  listsRemoveConfirm: 'Confirm removal',
  listsAddNotFound: "Cannot add: you need to be this task's creator or an assignee",

  loadMore: 'Load more',
  listRoleOwner: 'Owner',
  listRoleEdit: 'Can edit',
  listRoleRead: 'Read only',
  listArchivedMark: 'Archived',

  sidebarHeading: 'My lists',
  sidebarShowArchived: 'Show archived',
  sidebarEmpty: 'No lists yet',
  sidebarLoadFailed: 'Could not load your lists. Please try again later.',
  sidebarForbidden: 'You do not have permission to view task lists',
  sidebarUnavailable: 'Task lists are not available on this service',
  sidebarLoadMoreFailed: 'Could not load more lists. Please try again later.',
  sidebarCreateLabel: 'New list name',
  sidebarCreatePlaceholder: 'List name',
  sidebarCreate: 'Create list',
  sidebarCreateForbidden: 'You do not have permission to create a list',
  sidebarCreateFailed: 'Could not create the list. Please try again later.',

  listPageTitle: 'Task list',
  listNotFound: 'This list does not exist, or you are not a member',
  listForbidden: 'You do not have permission to view this list',
  listPageLoadFailed: 'Could not load the list. Please try again later.',
  listMyRoleLabel: 'My role: ',
  listRename: 'Rename',
  listRenameLabel: 'List name',
  listArchive: 'Archive',
  listUnarchive: 'Unarchive',
  listWriteNotFound: 'The list is not available, or you are no longer a member',
  listWriteForbidden: 'You do not have permission to change this list',
  listItemsHeading: 'Tasks in this list',
  listItemsEmpty: 'No tasks in this list yet',
  listItemsUnavailable: 'The tasks in this list could not be loaded',
  listItemsTruncated: 'This list holds many tasks; not all of them are shown',
  listAddTaskLabel: 'Add a task (task ID)',
  listAddTaskPlaceholder: 'Task ID',
  listAddTask: 'Add task',
  listPickTask: 'Choose a task',
  listCreateAndAdd: 'Create and add to list',
  listCreatedAddFailed: 'The task was created, but it was not added to this list.',
  listRetryAdd: 'Retry adding to list',
  listAddTaskByIdToggle: 'Add by task ID',
  listAddTaskNotFound: 'The task does not exist, you are not its creator or an assignee, or the list is not available',
  listRemoveTask: 'Remove from list',
  listRemoveTaskConfirmPrompt: 'Remove this task from the list?',
  listEventsToggle: 'Activity',
  listEventsHeading: 'List activity',
  listEventsEmpty: 'No activity yet',
  listEventsLoadFailed: 'Could not load the activity. Please try again later.',
  listEventCreated: 'created the list',
  listEventRenamed: 'renamed the list',
  listEventArchived: 'archived the list',
  listEventUnarchived: 'unarchived the list',
  listEventOwnerTransferred: 'transferred ownership',
  listEventMemberAdded: 'added a member',
  listEventMemberRemoved: 'removed a member',
  listEventMemberRoleChanged: "changed a member's role",
  listEventItemAdded: 'added a task',
  listEventItemRemoved: 'removed a task',
  listEventGroupCreated: 'created a group',
  listEventGroupRenamed: 'renamed a group',
  listEventGroupDeleted: 'deleted a group',
  listEventFieldBound: 'bound a field',
  listEventFieldUnbound: 'unbound a field',
  listMembers: 'Members',
  membersTitle: 'List members',
  membersEmpty: 'No members yet',
  membersLoadFailed: 'Could not load the members. Please try again later.',
  membersCreatorMark: 'Creator',
  membersTransfer: 'Make owner',
  membersTransferConfirm: 'Confirm transfer',
  membersPickByName: 'Choose by name',
  membersAddLabel: 'Add a member (user ID)',
  membersAddPlaceholder: 'User ID',
  membersAddRoleLabel: 'Role',
  membersAdd: 'Add member',
  membersLeave: 'Leave list',
  membersLeavePrompt: 'Leave this list?',
  membersLeaveConfirm: 'Confirm leaving',
  membersClose: 'Close',
  groupsUnavailable: 'Groups are unavailable',
  groupsRefresh: 'Refresh',
  groupsUnsorted: 'Unsorted',
  groupsEmpty: 'No tasks in this group',
  groupsDragHandle: 'Drag to reorder',
  groupsMoveUp: 'Move up',
  groupsMoveDown: 'Move down',
  groupsAddToOrder: 'Add to order',
  groupsSaving: 'Saving the order',
  groupsReorderOff: 'Some tasks are not shown here, so reordering is turned off',
  groupsCreateLabel: 'New group name',
  groupsCreatePlaceholder: 'Group name',
  groupsCreate: 'New group',
  groupsRenameLabel: 'New name for this group',
  groupsDefaultRenameHint: 'This group can be renamed after the first move or after a group is created',
  groupsDelete: 'Delete group',
  groupsDeleteConfirm: 'Delete',
  groupsNotFound: 'The task or group is no longer available',
  groupsForbidden: 'You do not have permission to change groups',

  noDueDate: 'No due date',
  timeZoneOpen: ' (',
  timeZoneClose: ')',

  codeInvalidParent: 'Invalid parent task',
  codeDepthExceeded: 'The task nesting limit has been reached',
  codeInvalidAssignees: 'Invalid user',
  codeLimit: 'The people limit has been reached',
  codeInvalidMode: 'Invalid completion mode',
  codeCommentBlank: 'The comment cannot be empty',
  codeCommentTooLong: 'The comment is too long',
  codeCommentInvalidChar: 'The comment contains characters that cannot be saved',
  codeHasChildren: 'Delete the subtasks first',
  codeTaskBusy: 'The task is being changed. Please try again later.',
  codeInvalidVersion: 'Version information is missing. Please refresh the page.',
  codeInvalidTitle: 'The title cannot be empty',
  codeInvalidDescription: 'The description is too long or contains characters that cannot be saved',
  codeInvalidDate: 'The date or time format is not valid',
  codeInvalidTimeZone: 'Invalid time zone',
  codeTimeZoneRequired: 'A time zone is required when a date is set',
  codeInvalidRemindAt: 'The reminder time format is not valid',
  codeInvalidSettings: 'The settings format is not valid',
  codeInvalidBadgeScope: 'Invalid badge scope',
  codeInvalidDailyReminderEnabled: 'Invalid daily reminder switch',
  codeInvalidPolicy: 'Invalid reminder policy',
  codeDailyReminderRequiresTimeZone: 'Set a time zone before turning on the daily reminder',
  codeInvalidName: 'The name cannot be empty',
  codeNameTooLong: 'The name is too long',
  codeInvalidTask: 'Invalid task',
  codeIsDefault: 'The default group cannot be deleted',
  codeInvalidGroup: 'The group does not exist',
  codeInvalidPosition: 'The position has changed. Please refresh and try again.',
  codeInvalidGroupOrder: 'The group order is invalid. Please refresh and try again.',
  codeGroupOrderConflict: 'The group order changed elsewhere. The latest order is loaded; please review it and try again.',
  codeInvalidMember: 'Invalid user',
  codeInvalidRole: 'Invalid role',
  codeInactiveOrgMember: 'This user is not in the current organization or has been deactivated',
  codeAssigneeTaskAccessRequired: "This person can't use tasks yet. Ask an administrator to give them task access.",
  codeInvalidSource: 'The source record details are not valid, so no task was created this time',
  codeInvalidDispatchKey: 'The dispatch identifier is not valid, so no task was created this time',
  codeSourceNotReadable: 'The source record could not be confirmed, so no task was created this time',
  codeOwnerMustTransfer: 'Transfer ownership first',
  codeCreatedByImmutable: 'The list creator cannot be removed',
  codeTargetNotMember: 'That user is not a member of the list',
  codeLimitMembers: 'The member limit has been reached',
  codeLimitTaskLists: 'A task can belong to at most 10 lists',
  codeLimitGroups: 'The group limit has been reached',
}

// Sentences with an interpolated value. The badge's `aria-label` for the 'ready' state
// (`${label}${count}`) is not here: it is a prop and a number with no copy of its own.
export const TASKS_FMT_ZH = {
  subtaskProgress: (done: number, total: number): string => `子任务已完成 ${done}/${total}`,
  /** Detail page assignee row — `when` is the already-formatted viewer-local instant. */
  completedAt: (when: string): string => `已完成于 ${when}`,
  /** Accessible name of the assignee remove button using the displayed person label. */
  assigneeRemoveNamed: (name: string): string => `移除负责人「${name}」`,
  /** Accessible name of the follower remove button using the displayed person label. */
  followerRemoveNamed: (name: string): string => `移除关注人「${name}」`,
  /** Accessible name of the comment edit button using the displayed author label. */
  commentEditNamed: (name: string): string => `编辑「${name}」的评论`,
  /** Accessible name of the comment delete button using the displayed author label. */
  commentDeleteNamed: (name: string): string => `删除「${name}」的评论`,
  /** The nav badge's `aria-label` / `title` — `label` is the nav entry's own label. */
  badgeUnavailable: (label: string): string => `${label}(数据不可用)`,
  badgeLoading: (label: string): string => `${label}加载中`,
  /** The badge is switched off by the viewer's task settings (M4 design §8.1). */
  badgeOff: (label: string): string => `${label}红点已关闭`,
  /** PR-3a `VERSION_CONFLICT` (409) — design §4.3 / §9.2; `currentVersion` from the 409 body. */
  versionConflict: (currentVersion: number): string =>
    `任务已被他人修改（当前版本 ${currentVersion}），已载入最新内容，请核对后再保存`,
  /** The editor's description counter, in code points (design §7.2). */
  descriptionCount: (count: number, max: number): string => `${count} / ${max} 字`,
  /** Accessible name of a list row's remove button (design §4.3). */
  listsRemoveFrom: (name: string): string => `将此任务移出「${name}」`,
  /** Accessible name of a task row's remove button on the list page (design §4.2). */
  listRemoveTaskNamed: (title: string): string => `将「${title}」移出清单`,
  /** Members dialog (design §5.2): accessible names of a row's role select, remove and transfer
   *  buttons, and the transfer's confirmation prompt — `userId` is the row's member as the dialog
   *  shows it: the name, the id when there is none, or both when two rows share the name. */
  membersRoleFor: (userId: string): string => `「${userId}」的角色`,
  membersRemoveNamed: (userId: string): string => `移除成员「${userId}」`,
  membersTransferNamed: (userId: string): string => `将所有权转让给「${userId}」`,
  membersTransferPrompt: (userId: string): string => `确认将所有权转让给「${userId}」？转让后你将成为可编辑成员`,
  membersRemovePending: (name: string): string => `从待添加名单移除「${name}」`,
  membersAddResult: (count: number, remaining: number): string =>
    remaining === 0 ? `所选 ${count} 人都已在清单中` : `所选人员中 ${count} 人已在清单中，${remaining} 人未处理`,
  membersAddFailed: (count: number, name: string, remaining: number): string =>
    `所选人员中 ${count} 人已在清单中，添加「${name}」失败，${remaining} 人未处理`,
  membersAddUnknown: (count: number, name: string, remaining: number): string =>
    `所选人员中 ${count} 人已在清单中，「${name}」的添加结果未知，${remaining} 人未处理`,
  membersRoleKept: (count: number): string => `；${count} 人保留原有角色`,
  /** The grouping board (design §6): a group's row count, the accessible names of a row's move
   *  controls, the live-region sentences after a move and the group controls' names and prompt. */
  groupsItemCount: (count: number): string => `${count} 项`,
  groupsMoveUpNamed: (title: string): string => `将「${title}」上移一位`,
  groupsMoveDownNamed: (title: string): string => `将「${title}」下移一位`,
  groupsAddToOrderNamed: (title: string): string => `将「${title}」加入排序`,
  groupsMoveToNamed: (title: string): string => `将「${title}」移到分组`,
  groupsMovedTo: (place: number): string => `已移到第 ${place} 位`,
  groupsMovedToGroup: (name: string, place: number): string => `已移到「${name}」第 ${place} 位`,
  groupsRenameNamed: (name: string): string => `重命名分组「${name}」`,
  groupsDeleteNamed: (name: string): string => `删除分组「${name}」`,
  groupsDeletePrompt: (name: string): string => `确认删除分组「${name}」？其中的任务将回到默认分组`,
  groupsColumnMoveUpNamed: (name: string): string => `将分组「${name}」上移一位`,
  groupsColumnMoveDownNamed: (name: string): string => `将分组「${name}」下移一位`,
  groupsColumnMovedTo: (name: string, place: number): string => `分组「${name}」已移到第 ${place} 位`,
  /** G2-core (design §4.1): placed tasks the status filter leaves out; moves still count them. */
  groupsHiddenByFilter: (count: number): string => `另有 ${count} 项已分组任务不在当前状态筛选中，未显示`,
  groupsHiddenBySearch: (count: number): string => `另有 ${count} 项已分组任务不在当前搜索结果中，未显示`,
  /** Progress through the task list under the current filters. */
  listTruncated: (shown: number, total: number): string => `共 ${total} 条任务，已加载 ${shown} 条；可加载更多或按标题搜索`,
}

export type TasksFmt = typeof TASKS_FMT_ZH

function membersOnList(count: number): string {
  return `Of the people chosen, ${count} ${count === 1 ? 'is' : 'are'} on the list`
}

export const TASKS_FMT_EN: { [K in keyof TasksFmt]: (...args: Parameters<TasksFmt[K]>) => string } = {
  subtaskProgress: (done, total) => `Subtasks completed ${done}/${total}`,
  completedAt: (when) => `Completed at ${when}`,
  /** Accessible name of the assignee remove button using the displayed person label. */
  assigneeRemoveNamed: (name) => `Remove assignee "${name}"`,
  /** Accessible name of the follower remove button using the displayed person label. */
  followerRemoveNamed: (name) => `Remove follower "${name}"`,
  /** Accessible name of the comment edit button using the displayed author label. */
  commentEditNamed: (name) => `Edit comment by "${name}"`,
  /** Accessible name of the comment delete button using the displayed author label. */
  commentDeleteNamed: (name) => `Delete comment by "${name}"`,
  badgeUnavailable: (label) => `${label} (data unavailable)`,
  badgeLoading: (label) => `${label} loading`,
  badgeOff: (label) => `${label} badge off`,
  versionConflict: (currentVersion) =>
    `This task was changed by someone else (current version ${currentVersion}). The latest content has been loaded; please review it before saving.`,
  descriptionCount: (count, max) => `${count} / ${max} characters`,
  listsRemoveFrom: (name) => `Remove this task from "${name}"`,
  listRemoveTaskNamed: (title) => `Remove "${title}" from this list`,
  membersRoleFor: (userId) => `Role of "${userId}"`,
  membersRemoveNamed: (userId) => `Remove member "${userId}"`,
  membersTransferNamed: (userId) => `Transfer ownership to "${userId}"`,
  membersTransferPrompt: (userId) => `Transfer ownership to "${userId}"? You will stay on the list with the edit role.`,
  membersRemovePending: (name) => `Remove "${name}" from pending members`,
  membersAddResult: (count, remaining) =>
    remaining === 0 ? `${membersOnList(count)}.` : `${membersOnList(count)}, and ${remaining} ${remaining === 1 ? 'was' : 'were'} not processed.`,
  membersAddFailed: (count, name, remaining) =>
    `${membersOnList(count)}, "${name}" could not be added, and ${remaining} ${remaining === 1 ? 'was' : 'were'} not processed.`,
  membersAddUnknown: (count, name, remaining) =>
    `${membersOnList(count)}, the result for "${name}" is unknown, and ${remaining} ${remaining === 1 ? 'was' : 'were'} not processed.`,
  membersRoleKept: (count) => ` ${count} kept the role they already had.`,
  groupsItemCount: (count) => (count === 1 ? '1 task' : `${count} tasks`),
  groupsMoveUpNamed: (title) => `Move "${title}" up one place`,
  groupsMoveDownNamed: (title) => `Move "${title}" down one place`,
  groupsAddToOrderNamed: (title) => `Add "${title}" to the sorted order`,
  groupsMoveToNamed: (title) => `Move "${title}" to a group`,
  groupsMovedTo: (place) => `Moved to place ${place}`,
  groupsMovedToGroup: (name, place) => `Moved to place ${place} in "${name}"`,
  groupsRenameNamed: (name) => `Rename group "${name}"`,
  groupsDeleteNamed: (name) => `Delete group "${name}"`,
  groupsDeletePrompt: (name) => `Delete group "${name}"? Its tasks go back to the default group.`,
  groupsColumnMoveUpNamed: (name) => `Move group "${name}" up one place`,
  groupsColumnMoveDownNamed: (name) => `Move group "${name}" down one place`,
  groupsColumnMovedTo: (name, place) => `Group "${name}" moved to place ${place}`,
  groupsHiddenBySearch: (count) =>
    count === 1 ? '1 more grouped task is not in the current search results and is not shown' : `${count} more grouped tasks are not in the current search results and are not shown`,
  groupsHiddenByFilter: (count) =>
    count === 1
      ? '1 grouped task is outside the status filter and not shown'
      : `${count} grouped tasks are outside the status filter and not shown`,
  listTruncated: (shown, total) => `Loaded ${shown} of ${total} tasks. Load more or search by title.`,
}

/** Contract error code -> key of the plain-string table. Codes the M4 surfaces read with a
 *  call-site-specific message (`LIMIT` on lists / groups / members) keep the M3 reading here and
 *  pick their own key at the call site. */
export const TASKS_CODE_KEYS = {
  INVALID_PARENT: 'codeInvalidParent',
  DEPTH_EXCEEDED: 'codeDepthExceeded',
  INVALID_ASSIGNEES: 'codeInvalidAssignees',
  LIMIT: 'codeLimit',
  INVALID_MODE: 'codeInvalidMode',
  COMMENT_BLANK: 'codeCommentBlank',
  COMMENT_TOO_LONG: 'codeCommentTooLong',
  COMMENT_INVALID_CHAR: 'codeCommentInvalidChar',
  HAS_CHILDREN: 'codeHasChildren',
  TASK_BUSY: 'codeTaskBusy',
  INVALID_VERSION: 'codeInvalidVersion',
  INVALID_TITLE: 'codeInvalidTitle',
  INVALID_DESCRIPTION: 'codeInvalidDescription',
  INVALID_DATE: 'codeInvalidDate',
  INVALID_TIME_ZONE: 'codeInvalidTimeZone',
  TIME_ZONE_REQUIRED: 'codeTimeZoneRequired',
  INVALID_REMIND_AT: 'codeInvalidRemindAt',
  INVALID_SETTINGS: 'codeInvalidSettings',
  INVALID_BADGE_SCOPE: 'codeInvalidBadgeScope',
  INVALID_DAILY_REMINDER_ENABLED: 'codeInvalidDailyReminderEnabled',
  INVALID_POLICY: 'codeInvalidPolicy',
  DAILY_REMINDER_REQUIRES_TIME_ZONE: 'codeDailyReminderRequiresTimeZone',
  INVALID_NAME: 'codeInvalidName',
  NAME_TOO_LONG: 'codeNameTooLong',
  INVALID_TASK: 'codeInvalidTask',
  IS_DEFAULT: 'codeIsDefault',
  INVALID_GROUP: 'codeInvalidGroup',
  INVALID_POSITION: 'codeInvalidPosition',
  INVALID_GROUP_ORDER: 'codeInvalidGroupOrder',
  GROUP_ORDER_CONFLICT: 'codeGroupOrderConflict',
  INVALID_MEMBER: 'codeInvalidMember',
  INVALID_ROLE: 'codeInvalidRole',
  INACTIVE_ORG_MEMBER: 'codeInactiveOrgMember',
  ASSIGNEE_TASK_ACCESS_REQUIRED: 'codeAssigneeTaskAccessRequired',
  INVALID_SOURCE: 'codeInvalidSource',
  INVALID_DISPATCH_KEY: 'codeInvalidDispatchKey',
  SOURCE_NOT_READABLE: 'codeSourceNotReadable',
  OWNER_MUST_TRANSFER: 'codeOwnerMustTransfer',
  CREATED_BY_IMMUTABLE: 'codeCreatedByImmutable',
  TARGET_NOT_MEMBER: 'codeTargetNotMember',
} as const satisfies Record<string, keyof TasksText>

/** The inline message for a contract error code in the given language table. A code the table
 *  does not list (contract drift, or a code this surface does not read) renders the generic
 *  `actionFailed` copy of the same table. Own-property lookup only: a code that happens to spell
 *  an `Object.prototype` member is unknown, not a function. */
export function codeMessage(code: string, t: TasksText): string {
  if (!Object.prototype.hasOwnProperty.call(TASKS_CODE_KEYS, code)) return t.actionFailed
  return t[TASKS_CODE_KEYS[code as keyof typeof TASKS_CODE_KEYS]]
}

/** The closed event-type set of `GET /api/task-lists/:id/events` (PR-3a: `task_list_events`,
 *  fifteen words) -> key of the plain-string table. */
export const TASKS_LIST_EVENT_KEYS = {
  created: 'listEventCreated',
  renamed: 'listEventRenamed',
  archived: 'listEventArchived',
  unarchived: 'listEventUnarchived',
  owner_transferred: 'listEventOwnerTransferred',
  member_added: 'listEventMemberAdded',
  member_removed: 'listEventMemberRemoved',
  member_role_changed: 'listEventMemberRoleChanged',
  item_added: 'listEventItemAdded',
  item_removed: 'listEventItemRemoved',
  group_created: 'listEventGroupCreated',
  group_renamed: 'listEventGroupRenamed',
  group_deleted: 'listEventGroupDeleted',
  field_bound: 'listEventFieldBound',
  field_unbound: 'listEventFieldUnbound',
} as const satisfies Record<string, keyof TasksText>

/** The word for an activity event type in the given language table; a type outside the closed set
 *  is shown as the server sent it (design §3.2). Own-property lookup only, as in `codeMessage`. */
export function listEventLabel(eventType: string, t: TasksText): string {
  if (!Object.prototype.hasOwnProperty.call(TASKS_LIST_EVENT_KEYS, eventType)) return eventType
  return t[TASKS_LIST_EVENT_KEYS[eventType as keyof typeof TASKS_LIST_EVENT_KEYS]]
}
