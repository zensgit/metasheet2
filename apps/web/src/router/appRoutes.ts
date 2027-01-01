import { useFeatureFlags } from '../stores/featureFlags'
import { guardPluginView } from '../composables/usePlugins'
import { accountLocaleEnabled } from '../utils/localePreference'
import type { RouteRecordRaw } from 'vue-router'
import { AppRouteNames, ROUTE_PATHS } from './types'
import { ATTENDANCE_RECORDS_PATH, ATTENDANCE_RECORDS_REDIRECT_TARGET } from './attendanceRecordsRedirect'
import { buildMultitableRoute, buildPublicMultitableFormRoute } from './multitableRoute'
import KanbanView from '../views/KanbanView.vue'
import CalendarView from '../views/CalendarView.vue'
import GalleryView from '../views/GalleryView.vue'
import FormView from '../views/FormView.vue'
import PlmProductView from '../views/PlmProductView.vue'
import SpreadsheetsView from '../views/SpreadsheetsView.vue'
import SpreadsheetDetailView from '../views/SpreadsheetDetailView.vue'
import MultitableHomeView from '../views/MultitableHomeView.vue'
import MultitableCommentInboxView from '../views/MultitableCommentInboxView.vue'
import PluginManagerView from '../views/PluginManagerView.vue'
import PluginViewHost from '../views/PluginViewHost.vue'
import PlatformAppLauncherView from '../views/PlatformAppLauncherView.vue'
import PlatformAppShellView from '../views/PlatformAppShellView.vue'
import DingTalkAuthCallbackView from '../views/DingTalkAuthCallbackView.vue'
import HomeRedirect from '../views/HomeRedirect.vue'
import MyAppsLandingView from '../views/MyAppsLandingView.vue'
import LoginView from '../views/LoginView.vue'

// Route-level code split: AttendanceExperienceView chains in the attendance
// monolith (~29k lines of view + per-tab data loading). A static import pulled
// it into the entry chunk, so every surface — including multitable sheet
// opens — downloaded and parsed it. Lazy-load it like the other heavy routes;
// attendance users pay one chunk fetch on first navigation instead.
const AttendanceExperienceView = () => import('../views/attendance/AttendanceExperienceView.vue')

function requireLegacySurface() {
  const flags = useFeatureFlags()
  return !flags.hasFeature('multiOrgStrict') || flags.resolveHomePath()
}

export const appRoutes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'home',
    component: HomeRedirect,
    meta: { title: 'Home', hideNavbar: true, requiresAuth: true }
  },
  {
    // #5392: the post-login / unknown-deep-link default landing page (see
    // featureFlags.ts#resolveHomePath and the '/:pathMatch(.*)*' catch-all below, which both
    // route here now instead of '/attendance'). App cards from the platform apps catalog +
    // 最近打开的 Base — deliberately NOT a nav-IA change: no top-nav entry points here, it is
    // reached only as the default/fallback destination.
    path: '/home',
    name: 'my-apps-landing',
    component: MyAppsLandingView,
    meta: { title: 'My Apps', titleZh: '我的应用', requiresAuth: true }
  },
  {
    path: ROUTE_PATHS.LOGIN,
    name: 'login',
    component: LoginView,
    meta: { title: 'Sign In', ...(accountLocaleEnabled() ? { titleZh: '登录' } : {}), hideNavbar: true, requiresGuest: true }
  },
  {
    path: ROUTE_PATHS.DINGTALK_AUTH_CALLBACK,
    name: AppRouteNames.DINGTALK_AUTH_CALLBACK,
    component: DingTalkAuthCallbackView,
    meta: { title: 'DingTalk Sign In', titleZh: '钉钉登录', hideNavbar: true, requiresAuth: false, requiresGuest: true }
  },
  {
    path: '/accept-invite',
    name: 'accept-invite',
    component: () => import('../views/AcceptInviteView.vue'),
    meta: { title: 'Accept Invite', hideNavbar: true, requiresAuth: false }
  },
  {
    path: ROUTE_PATHS.FORCE_PASSWORD_CHANGE,
    name: AppRouteNames.FORCE_PASSWORD_CHANGE,
    component: () => import('../views/ForcePasswordChangeView.vue'),
    meta: { title: 'Change Password', titleZh: '修改密码', hideNavbar: true, requiresAuth: true, skipShellBootstrap: true }
  },
  {
    path: '/grid',
    redirect: '/multitable',
    meta: { title: 'Grid View', deprecated: true, retireBy: '2026-06-30' }
  },
  {
    path: '/kanban',
    name: 'kanban',
    beforeEnter: requireLegacySurface,
    component: KanbanView,
    meta: { title: 'Kanban View', requiresAuth: true, deprecated: true }
  },
  {
    path: '/calendar',
    name: 'calendar',
    beforeEnter: requireLegacySurface,
    component: CalendarView,
    meta: { title: 'Calendar View', requiresAuth: true, deprecated: true }
  },
  {
    path: '/gallery',
    name: 'gallery',
    beforeEnter: requireLegacySurface,
    component: GalleryView,
    meta: { title: 'Gallery View', requiresAuth: true, deprecated: true }
  },
  {
    path: '/form',
    name: 'form',
    beforeEnter: requireLegacySurface,
    component: FormView,
    meta: { title: 'Form View', requiresAuth: true, deprecated: true }
  },
  {
    path: '/attendance',
    name: 'attendance',
    component: AttendanceExperienceView,
    meta: { title: 'Attendance', titleZh: '考勤', requiresAuth: true, requiredFeature: 'attendance' }
  },
  // #4711 R0 (design lock docs/development/attendance-4711-group-context-routes-design-lock-20260801.md,
  // OD-4711-1/-2): canonical group-context routes. Permission-neutral: requiresAuth plus the
  // attendanceAdmin feature gate (design lock §3.2 — v1 audience is attendance administrators),
  // with NO permissions/roles/requiresAdmin additions. R0 mounts NO group-scoped content and
  // loads NO group data: the attendance shell hosts the URL until the R1 route-context host
  // lands. The step union is closed by these three literal paths — unknown steps fall through
  // to the not-found catch-all. Closed step/surface/returnTo parsing lives in
  // src/router/attendanceGroupContextRoute.ts; attendance-focus reachability in
  // src/router/guardPolicy.ts (isAttendanceFocusAllowedPath).
  {
    path: '/attendance/admin/groups/:groupId/schedule',
    name: 'attendance-admin-group-schedule',
    component: AttendanceExperienceView,
    meta: { title: 'Group Schedule', titleZh: '班组排班', requiresAuth: true, requiredFeature: 'attendanceAdmin' }
  },
  {
    path: '/attendance/admin/groups/:groupId/calendar',
    name: 'attendance-admin-group-calendar',
    component: AttendanceExperienceView,
    meta: { title: 'Group Calendar', titleZh: '班组日历', requiresAuth: true, requiredFeature: 'attendanceAdmin' }
  },
  {
    path: '/attendance/admin/groups/:groupId/rules',
    name: 'attendance-admin-group-rules',
    component: AttendanceExperienceView,
    meta: { title: 'Group Rules', titleZh: '班组规则', requiresAuth: true, requiredFeature: 'attendanceAdmin' }
  },
  {
    // Self-service tail UX fix: /attendance/records had no route (fell through to the
    // catch-all -> '/'). The Reports tab inside AttendanceExperienceView.vue is reached
    // via `tab=reports` (see normalizeTab / availableTabs there) — redirect there instead
    // of dropping the deep link on the floor. Target lives in attendanceRecordsRedirect.ts
    // (single source of truth shared with the behavior spec — GATE-5047 P3-1).
    path: ATTENDANCE_RECORDS_PATH,
    name: 'attendance-records-redirect',
    redirect: ATTENDANCE_RECORDS_REDIRECT_TARGET
  },
  {
    path: ROUTE_PATHS.MULTITABLE_COMMENT_INBOX,
    name: AppRouteNames.MULTITABLE_COMMENT_INBOX,
    component: MultitableCommentInboxView,
    meta: { title: 'Comment Inbox', titleZh: '评论收件箱', requiresAuth: true }
  },
  {
    path: '/apps',
    name: 'platform-app-launcher',
    component: PlatformAppLauncherView,
    meta: { title: 'Apps', titleZh: '应用', requiresAuth: true }
  },
  {
    path: '/apps/:appId',
    name: 'platform-app-shell',
    component: PlatformAppShellView,
    meta: { title: 'App Shell', titleZh: '应用壳', requiresAuth: true }
  },
  {
    path: '/p/plugin-attendance/attendance',
    name: 'plugin-attendance-legacy-view',
    redirect: '/attendance',
    meta: { title: 'Attendance', titleZh: '考勤', requiresAuth: true, requiredFeature: 'attendance' },
  },
  {
    path: ROUTE_PATHS.MULTITABLE_HOME,
    name: AppRouteNames.MULTITABLE_HOME,
    component: MultitableHomeView,
    meta: { title: 'Multitable', titleZh: '多维表', requiresAuth: true },
  },
  {
    path: '/multitable/my-grades',
    name: 'multitable-my-grades',
    component: () => import('../views/ElearningGradebookSection.vue'),
    props: route => ({ workspace: true, initialTableId: typeof route.query.tableId === 'string' ? route.query.tableId : undefined }),
    meta: { title: 'My grade tables', titleZh: '我的成绩表', requiresAuth: true, requiredFeature: 'elearning', permissions: ['elearning:admin'] },
  },
  {
    path: '/multitable/shared-grades',
    name: 'multitable-shared-grades',
    component: () => import('../views/ElearningSharedGradeTable.vue'),
    props: route => ({ tableId: typeof route.query.tableId === 'string' ? route.query.tableId : '' }),
    meta: { title: 'Shared grade table', titleZh: '协作成绩表', requiresAuth: true, requiredFeature: 'elearning' },
  },
  {
    path: ROUTE_PATHS.MULTITABLE_LEARNING_RESULTS,
    name: AppRouteNames.MULTITABLE_LEARNING_RESULTS,
    component: () => import('../multitable/views/MultitableLearningResultsView.vue'),
    props: true,
    meta: { title: 'Learning Results', titleZh: '学习结果', requiresAuth: true, requiredFeature: 'elearning' },
  },
  {
    path: ROUTE_PATHS.MULTITABLE_TEMPLATES,
    name: AppRouteNames.MULTITABLE_TEMPLATES,
    component: () => import('../views/MultitableTemplateCenterView.vue'),
    meta: { title: 'Templates', titleZh: '模板中心', requiresAuth: true },
  },
  {
    path: ROUTE_PATHS.MULTITABLE_TEMPLATE_DETAIL,
    name: AppRouteNames.MULTITABLE_TEMPLATE_DETAIL,
    component: () => import('../views/MultitableTemplateDetailView.vue'),
    meta: { title: 'Template Details', titleZh: '模板详情', requiresAuth: true },
  },
  {
    // 整合切片 (2026-09-09): the standalone 外接数据源 page was folded into 数据工厂's 连接管理
    // section, so this path is now a REDIRECT that keeps every existing bookmark, doc link and
    // in-app hint working. The hash is the workbench's own section anchor — the view resolves it
    // via resolveWorkbenchLandingGroupId() and scrolls there (views/integrationWorkbenchLanding.ts).
    //
    // The target carries the workbench's `integration:write` gate, which the old page did not.
    // That is a TIGHTENING and deliberate. Scoped to what is actually true: no principal loses a
    // NAVIGATION entry point — the shell's 外接数据源 nav link was itself gated on
    // integration:write (App.vue's `canUseIntegration`), so everyone who could SEE that link can
    // still open the target. The other entry points do change for a principal without
    // integration:write, and this comment names them rather than claiming they do not exist:
    //   * a bookmark / printed runbook on '/data-sources' now meets the workbench guard and is
    //     bounced to the home path instead of rendering the page;
    //   * 备料向导①'s link is exactly that case — 交付指南 lists 「部署」 as a surface a
    //     `stock-prep:admin` holder sees (customer-delivery-guide-20260904.md 的可见项表格; the
    //     harness's `stockadmin` actor holds stock-prep:admin and nothing else), and that holder
    //     has no integration:write. StockPreparationGettingStarted.vue therefore renders that
    //     link ONLY when the host says the principal can open 数据工厂, and a plain-text
    //     「联系实施」 sentence otherwise — a bounce is not an entry point.
    // The target path also sits under the '/integrations' prefix that PLM_WORKBENCH_ALLOWED_PREFIXES
    // already allows (router/guardPolicy.ts), so PLM-focused orgs are not bounced by the fold.
    path: '/data-sources',
    name: 'data-sources',
    redirect: { path: '/integrations/workbench', query: { connect: 'sql' } },
    meta: { title: 'Data Sources', titleZh: '外接数据源', requiresAuth: true },
  },
  buildPublicMultitableFormRoute(() => import('../views/PublicMultitableFormView.vue')),
  buildMultitableRoute(() => import('../multitable/views/MultitableEmbedHost.vue')),
  {
    path: '/p/:plugin/:viewId',
    name: 'plugin-view',
    beforeEnter: to => guardPluginView(to),
    component: PluginViewHost,
    meta: { title: 'Plugin', requiresAuth: true }
  },
  {
    path: '/spreadsheets',
    name: 'spreadsheet-list',
    beforeEnter: requireLegacySurface,
    component: SpreadsheetsView,
    meta: { title: 'Spreadsheets', requiresAuth: true }
  },
  {
    path: '/spreadsheets/:id',
    name: 'spreadsheet-detail',
    beforeEnter: requireLegacySurface,
    component: SpreadsheetDetailView,
    meta: { title: 'Spreadsheet', requiresAuth: true }
  },
  {
    path: '/plm',
    name: 'plm',
    component: PlmProductView,
    meta: { title: 'PLM', titleZh: 'PLM', requiresAuth: true, requiredFeature: 'plm' }
  },
  {
    path: '/plm/audit',
    name: 'plm-audit',
    component: () => import('../views/PlmAuditView.vue'),
    meta: { title: 'PLM Audit', titleZh: 'PLM 审计', requiresAuth: true, requiredFeature: 'plm' }
  },
  {
    // PLM-COLLAB P3-D2: token-bound BOM-review embed. Bare page (no shell, no metasheet session) --
    // it is authed by a PLM-minted embed token delivered via postMessage from an allowlisted parent,
    // NOT by a metasheet session. Mirrors the public-form route's no-session meta.
    path: '/plm-embed/bom-review',
    name: 'plm-embed-bom-review',
    beforeEnter: requireLegacySurface,
    component: () => import('../views/PlmEmbedBomReviewView.vue'),
    meta: { title: 'BOM Review', titleZh: 'BOM 评审（嵌入）', hideNavbar: true, requiresAuth: false, skipShellBootstrap: true }
  },
  ...(accountLocaleEnabled() ? [{
    path: ROUTE_PATHS.USER_PROFILE,
    name: AppRouteNames.USER_PROFILE,
    strict: true,
    sensitive: true,
    component: () => import('../views/AccountProfileView.vue'),
    meta: { title: 'Personal profile', titleZh: '个人资料', requiresAuth: true },
  }] : []),
  {
    path: '/settings',
    name: 'user-settings',
    component: () => import('../views/SessionCenterView.vue'),
    meta: { title: 'My Sessions', titleZh: '我的会话', requiresAuth: true }
  },
  {
    path: '/settings/notifications',
    name: 'notification-preferences',
    component: () => import('../views/NotificationPreferencesView.vue'),
    meta: { title: 'Notification Settings', titleZh: '通知设置', requiresAuth: true }
  },
  {
    path: '/employee-directory',
    name: 'employee-directory',
    component: () => import('../views/EmployeeDirectoryView.vue'),
    meta: { title: 'Employee Directory', titleZh: '内部通讯录', requiresAuth: true },
  },
  {
    path: '/admin/users',
    name: 'user-management',
    component: () => import('../views/UserManagementView.vue'),
    meta: { title: 'Members and Authorization', titleZh: '成员与授权', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/org-profile',
    name: 'org-profile',
    component: () => import('../views/OrgProfileView.vue'),
    meta: { title: 'Enterprise Profile', titleZh: '企业信息', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/role-delegation',
    name: 'role-delegation',
    component: () => import('../views/RoleDelegationView.vue'),
    meta: { title: 'Management Scope', titleZh: '管理范围', requiresAuth: true }
  },
  {
    path: '/admin/directory',
    name: AppRouteNames.DIRECTORY_MANAGEMENT,
    component: () => import('../components/directory/SessionBoundDirectory.vue'),
    meta: { title: 'Directory Management', titleZh: '目录同步', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/roles',
    name: 'role-management',
    component: () => import('../views/RoleManagementView.vue'),
    meta: { title: 'Roles', titleZh: '角色', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/permissions',
    name: 'permission-management',
    component: () => import('../views/PermissionManagementView.vue'),
    meta: { title: 'Permission Sources and Exceptions', titleZh: '权限来源与例外', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/automation-executions',
    name: 'automation-executions',
    component: () => import('../views/AutomationExecutionsView.vue'),
    meta: { title: 'Automation Runs', titleZh: '自动化运行记录', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/audit',
    name: 'admin-audit',
    component: () => import('../views/AdminAuditView.vue'),
    meta: { title: 'Admin Audit', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/integrations/workbench',
    name: AppRouteNames.INTEGRATION_WORKBENCH,
    component: () => import('../views/IntegrationConnectorCatalogView.vue'),
    meta: { title: 'Data Factory', titleZh: '数据工厂', requiresAuth: true, permissions: ['integration:write'] }
  },
  {
    path: '/integrations/workbench/advanced',
    name: AppRouteNames.INTEGRATION_WORKBENCH_ADVANCED,
    component: () => import('../views/IntegrationWorkbenchView.vue'),
    meta: { title: 'Data Factory Settings', titleZh: '实施设置', requiresAuth: true, permissions: ['integration:write'] }
  },
  {
    // IU-6c (design-lock docs/development/integration-ux-workbench-redesign-design-lock-20260706.md,
    // #3739): read-only help center for the Data Factory / integration surface. No write path, no
    // integration:write gate — mirrors the /data-sources info-page pattern (requiresAuth only) rather
    // than the workbench's write-tier gate, since the content here (when-to-use guidance, error-code
    // reference, FAQ) is useful to any authenticated user who hits an error, including someone without
    // integration:write who is just trying to understand a failure.
    path: '/help/integration',
    name: 'integration-help',
    component: () => import('../views/IntegrationHelpView.vue'),
    meta: { title: 'Integration Help', titleZh: '集成帮助中心', requiresAuth: true },
  },
  {
    path: '/help/attendance/dingtalk-microapp',
    name: 'attendance-dingtalk-microapp-help',
    component: () => import('../views/AttendanceDingTalkMicroappHelpView.vue'),
    meta: { title: 'DingTalk Microapp Help', titleZh: '钉钉微应用配置帮助', requiresAuth: true },
  },
  {
    path: '/integrations/k3-wise',
    name: AppRouteNames.INTEGRATION_K3_WISE,
    component: () => import('../views/IntegrationK3WiseSetupView.vue'),
    meta: { title: 'K3 WISE Preset', titleZh: 'K3 WISE 预设', requiresAuth: true, permissions: ['integration:write'] }
  },
  {
    // Stock Preparation (#3751; narrowed by the O1' ruling of 2026-08-29 to THE CONFIRMATION-QUEUE
    // WORKBENCH). Deliberately a SEPARATE routed shell (not crammed into the admin
    // IntegrationWorkbenchView).
    //
    // O2 / R-11 — the gate is the workbench's own code, not integration:write.
    //
    // It used to reuse the Data Factory's integration:write gate, and that was the live
    // front/back misalignment this route change closes: every endpoint the page reads is gated
    // server-side ABOVE integration:write, so an integration:write holder could reach the page and
    // then 403 on everything in it — "visible but not actionable", exactly what R-11 forbids.
    //
    // stock-prep:read is STRICTLY NARROWER than what stood here: R-11's mapping is zero-automatic, so
    // integration:write does not become a stock-prep code and no one gains reachability from this
    // edit. Platform admin keeps it (useAuth's admin short-circuit), and a customer operator gets it
    // by being granted the code explicitly. See services/integration/stockPreparation/workbenchAccess.ts.
    path: '/stock-prep',
    name: AppRouteNames.INTEGRATION_STOCK_PREPARATION,
    component: () => import('../components/integration/stockPreparation/StockPreparationWorkspace.vue'),
    meta: { title: 'Stock Preparation', titleZh: '备料工作台', requiresAuth: true, permissions: ['stock-prep:read'] }
  },
  {
    path: '/workflows',
    name: 'workflow-list',
    component: () => import('../views/WorkflowHubView.vue'),
    meta: { title: 'Workflows', titleZh: '流程', requiresAuth: true, requiredFeature: 'workflow' }
  },
  {
    path: '/workflows/designer/:id?',
    name: 'workflow-designer',
    component: () => import('../views/WorkflowDesigner.vue'),
    meta: { title: 'Workflow Designer', titleZh: '流程设计', requiresAuth: true, requiredFeature: 'workflow' }
  },
  {
    path: '/approvals',
    name: 'approval-list',
    component: () => import('../views/approval/ApprovalCenterView.vue'),
    meta: { title: 'Approvals', titleZh: '审批中心', requiresAuth: true, permissions: ['approvals:read'] }
  },
  {
    // B-2 (todo-center-design-lock v2.14 §4) — the cross-source aggregation page. Reachable with
    // the read permission of any source it lists; the server decides per source which of them the
    // viewer sees (`routes/todo.ts`).
    path: '/todo',
    name: 'todo-center',
    component: () => import('../todo/views/TodoCenterView.vue'),
    props: to => ({ dueLink: typeof to.query.due === 'string' ? to.query.due : undefined }),
    meta: { title: 'Todo Center', titleZh: '待办中心', requiresAuth: true, permissionsAnyOf: ['approvals:read', 'tasks:read'] }
  },
  {
    path: '/approvals/attendance',
    name: 'approval-attendance',
    beforeEnter: to => useFeatureFlags().hasFeature('attendanceApprovalCenter') || {
      name: 'attendance',
      query: { section: 'attendance-overview-requests', ...(to.query.requestId ? { requestId: to.query.requestId } : {}) },
      replace: true,
    },
    component: () => import('../views/approval/AttendanceApprovalWorkspace.vue'),
    meta: { title: 'Attendance approvals', titleZh: '考勤审批', requiresAuth: true, requiredFeature: 'attendance' },
  },
  {
    path: '/approvals/new/:templateId',
    name: 'approval-create',
    component: () => import('../views/approval/ApprovalNewView.vue'),
    meta: { title: 'New Approval', titleZh: '发起审批', requiresAuth: true }
  },
  {
    // A-3 (one-tap lock #3594 §5): the card deep-link decision page. Query carries ONLY
    // d=<deliveryId> + t=<HMAC token>; everything else resolves server-side via the
    // card-delivery endpoints — this page never calls raw /api/approvals/:id/actions.
    path: '/m/approval-decision',
    name: 'approval-card-decision',
    component: () => import('../views/approval/ApprovalCardDecisionView.vue'),
    // requiresAuth is deliberately FALSE: the generic guard would bounce to /login, but lock §5
    // requires the card deep link to drive the DingTalk launch flow directly — the view detects
    // the missing session itself and redirects to /api/auth/dingtalk/launch?redirect=<self>.
    meta: { title: 'Approval Decision', titleZh: '审批处理', hideNavbar: true, requiresAuth: false }
  },
  {
    path: '/approvals/:id',
    name: 'approval-detail',
    component: () => import('../views/approval/ApprovalDetailView.vue'),
    meta: { title: 'Approval Detail', titleZh: '审批详情', requiresAuth: true }
  },
  {
    // Retain links already sent by the SLA breach notifier.
    path: '/approval/:id',
    redirect: ({ params, query, hash }) => ({ name: AppRouteNames.APPROVAL_DETAIL, params, query, hash })
  },
  {
    path: '/approval-templates',
    name: 'approval-template-list',
    component: () => import('../views/approval/TemplateCenterView.vue'),
    meta: { title: 'Approval Templates', titleZh: '审批表单', requiresAuth: true }
  },
  {
    path: '/approval-delegations',
    name: 'approval-delegations',
    component: () => import('../views/approval/DelegationSettingsView.vue'),
    meta: { title: 'Delegation Management', titleZh: '委托管理', requiresAuth: true, permissions: ['approval-templates:manage'] }
  },
  {
    // Self-service: any authenticated user manages THEIR OWN delegation (delegator forced
    // to the actor server-side). No manage permission — only requiresAuth.
    path: '/my-delegation',
    name: 'my-delegation',
    component: () => import('../views/approval/MyDelegationView.vue'),
    meta: { title: 'My Delegation', titleZh: '我的委托', requiresAuth: true }
  },
  {
    path: '/approval-templates/new',
    name: 'approval-template-create',
    component: () => import('../views/approval/TemplateAuthoringView.vue'),
    meta: { title: 'New Approval Template', titleZh: '新建审批表单', requiresAuth: true, permissions: ['approval-templates:manage'] }
  },
  {
    path: '/approval-templates/quick-start',
    name: 'approval-simple-workflow',
    component: () => import('../views/approval/SimpleWorkflowView.vue'),
    meta: { title: 'Simple Workflow Setup', titleZh: '简易流程配置', requiresAuth: true, permissions: ['approval-templates:manage'] }
  },
  {
    path: '/approval-templates/:id/simple-edit',
    name: 'approval-simple-workflow-edit',
    component: () => import('../views/approval/SimpleWorkflowView.vue'),
    meta: { title: 'Edit Simple Workflow', titleZh: '修改简易流程', requiresAuth: true, permissions: ['approval-templates:manage'] }
  },
  {
    path: '/approval-templates/:id/edit',
    name: 'approval-template-edit',
    component: () => import('../views/approval/TemplateAuthoringView.vue'),
    meta: { title: 'Edit Approval Template', titleZh: '编辑审批表单', requiresAuth: true, permissions: ['approval-templates:manage'] }
  },
  {
    path: '/approval-templates/:id',
    name: 'approval-template-detail',
    component: () => import('../views/approval/TemplateDetailView.vue'),
    meta: { title: 'Template Detail', titleZh: '表单详情', requiresAuth: true }
  },
  {
    path: '/approvals/metrics',
    name: 'approval-metrics',
    component: () => import('../views/approval/ApprovalMetricsView.vue'),
    meta: { title: 'Approval Metrics', titleZh: '审批耗时与 SLA', requiresAuth: true, requiresAdmin: true }
  },
  {
    // P1b slice 3: the web surface for the existing POST /api/approvals/admin/reassign endpoint.
    // Gated exactly like its sibling admin approval route above (`requiresAdmin`, resolved by
    // `resolveAdminRouteRedirect` → `resolveHomePath()`), whose backend counterpart is likewise
    // `rbacGuard('approvals:admin')`. No extra `permissions` conjunct: adding one would make this
    // route stricter than that sibling and could lock out an admin principal whose permission set
    // does not carry the literal code.
    path: '/approvals/batch-transfer',
    name: 'approval-batch-transfer',
    component: () => import('../views/approval/ApprovalBatchTransferView.vue'),
    meta: { title: 'Batch Transfer', titleZh: '批量转交', requiresAuth: true, requiresAdmin: true }
  },
  {
    path: '/admin/plugins',
    name: 'plugin-manager',
    component: PluginManagerView,
    meta: { title: 'Plugins', requiresAuth: true, requiresAdmin: true, requiredFeature: 'attendanceAdmin' }
  },
  // E-learning V0.1 named pilot. Learner is elearning:read (never admin-only).
  // Admin is elearning:admin only — do not infer requiresAdmin from /admin/.
  {
    path: '/learn',
    name: 'elearning-learner',
    component: () => import('../views/ElearningLearnerView.vue'),
    meta: { title: 'Learning Center', titleZh: '学习中心', requiresAuth: true, requiredFeature: 'elearning', permissions: ['elearning:read'] }
  },
  {
    path: '/admin/elearning',
    name: 'elearning-admin',
    component: () => import('../views/ElearningAdminView.vue'),
    meta: { title: 'Cloud Classroom Admin', titleZh: '云课堂管理', requiresAuth: true, requiredFeature: 'elearning', permissions: ['elearning:admin'] }
  },
  // L3 initial manual-grading queue/detail/submit UI over the already-present
  // manual-grading endpoints. Standalone surface gated ONLY by elearning:grade —
  // deliberately NOT nested under /admin/elearning and NOT permissions:
  // ['elearning:admin'], so a grader without admin access can still reach it
  // (backend gradeGuard accepts elearning:grade OR elearning:admin).
  {
    path: '/elearning/grading',
    name: 'elearning-manual-grading',
    component: () => import('../views/ElearningManualGradingView.vue'),
    meta: { title: 'Manual Grading', titleZh: '人工阅卷', requiresAuth: true, requiredFeature: 'elearning', permissions: ['elearning:grade'] }
  },
  // Task feature line M2 skeleton (design lock §5.2), gated on the tasks feature AND tasks:read.
  // The M2 skeleton had tasks:read only and relied on §13-38 缺省乙 (TasksView renders "not enabled"
  // off a 404 from GET /api/tasks/context). After R61 that left an administrator on a server with
  // TASKS_ENABLED unset looking at a nav entry that led nowhere; the session now carries `tasks`
  // (true only when TASKS_ENABLED is exactly 'true'), so with it off /tasks redirects home like the
  // other feature-gated routes. The 缺省乙 rendering still covers a feature-on session whose
  // backend nevertheless answers 404.
  {
    path: '/tasks',
    name: 'tasks',
    component: () => import('../views/tasks/TasksView.vue'),
    meta: { title: 'Tasks', titleZh: '任务', requiresAuth: true, requiredFeature: 'tasks', permissions: ['tasks:read'] }
  },
  // Task settings (M4 frontend design §2.1): the same gate as /tasks. Listed before /tasks/:id. The
  // order is defensive: vue-router 4 ranks a static segment above a parameter wherever the records
  // sit, and a task id never reads `settings` (task ids carry the `tsk_` prefix).
  // RULED(2026-10-07): [R02] — the settings surface; the path is [fe-07].
  {
    path: '/tasks/settings',
    name: 'tasks-settings',
    component: () => import('../views/tasks/TasksSettingsView.vue'),
    meta: { title: 'Task Settings', titleZh: '任务设置', requiresAuth: true, requiredFeature: 'tasks', permissions: ['tasks:read'] }
  },
  {
    path: '/tasks/:id',
    name: 'task-detail',
    component: () => import('../views/tasks/TasksView.vue'),
    meta: { title: 'Tasks', titleZh: '任务', requiresAuth: true, requiredFeature: 'tasks', permissions: ['tasks:read'] }
  },
  // One task list (M4 frontend design §2.1): the same gate as /tasks. There is no /task-lists index
  // page — the viewer's lists are the /tasks sidebar, which links here. The path, and the absence of
  // an index page, are [fe-07] (design §12-Q2).
  {
    path: '/task-lists/:id',
    name: 'task-list-detail',
    component: () => import('../views/tasks/TaskListView.vue'),
    meta: { title: 'Task Lists', titleZh: '任务清单', requiresAuth: true, requiredFeature: 'tasks', permissions: ['tasks:read'] }
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    redirect: '/'
  }
]
