# 考勤审批 P1：入口并入审批中心（开发与验证记录，2026-12-05）

决议登记：R-110（`docs/development/takeover-beiliao-20260821/decision-register.md`）。后端零改动。

## 改了什么

### 1. 考勤审批流程入口（审批中心页头）
- `apps/web/src/views/approval/useAttendanceFlowsEntry.ts`（新）：挂载时调一次 `GET /api/attendance/approval-flows?page=1&pageSize=1`（`apiFetch`，`suppressUnauthorizedRedirect: true`，不读响应体）。状态 `unknown | allowed | denied | error`：200 为 `allowed`，403 为 `denied`，其余（401、5xx、网络错）为 `error`。不读 `useAuth()` 的任何管理员标志，也不读 `hasFeature()`；组合式函数自身不重试。
- `ApprovalCenterView.vue` 页头 `#actions` 槽，紧挨「发起审批」按钮：仅 `allowed` 且目标页 `attendanceAdmin` 特性可用时渲染 `data-testid="approval-attendance-flows-entry"` 的按钮，点击 `router.push({ name: 'attendance', query: { tab: 'admin', section: 'attendance-admin-approval-flows' } })`。路由名与 query 约定同 `router/appRoutes.ts:102-106` 与 `views/UserManagementView.vue` 的 `buildAttendanceAdminSectionLocation`。
- 文案进 `approvalCenterLabels.ts` 中英两表：`attendanceFlowsEntry`（考勤审批流程 / Attendance approval flows）。`attendanceBody` 未动。
- 依据：该接口由 `withPermission('attendance:admin', …)` 守门（`plugins/plugin-attendance/index.cjs` 的 `GET /api/attendance/approval-flows` 路由），200 等价于平台管理员或持 `attendance:admin`；会话里的平台管理员标志（`hasAdminAccess()`）看不到只被委派 `attendance:admin` 的人，两者会不一致。

### 2. 「考勤」筛选
- `approvals/api.ts`：`ApprovalListQuery` 加 `workflowKey?: string`；`approvalListSearchParams` 加 `workflowKey`。该函数同时供列表与 CSV 导出使用。
- `ApprovalCenterView.vue`：主筛选区（来源下拉旁）加 `data-testid="approval-attendance-filter"` 下拉（全部类型 / 考勤）；选「考勤」时 `loadCurrentTab()` 带 `workflowKey: 'attendance.request'`，换筛选回到第 1 页；计入「已启用 N 项筛选」；「清空筛选」复位。
- 服务端：`routes/approvals.ts` 在 `req.query.workflowKey` 读参并传给 `listApprovals`（精确相等 `workflow_key = $n`），先 COUNT 再分页且用同一 where，所以总数与分页对该筛选一致。
- 导出：CSV 导出走同一路由 `GET /api/approvals?format=csv`，`workflowKey` 在 CSV 分支之前读取并在同一处传入，因此导出认该参数；导出用 `appliedListFilters`（屏上列表的筛选快照），筛考勤时导出的就是考勤行。

### 3. 考勤行的类型与进度（桌面表格与手机卡片）
- `apps/web/src/views/approval/attendanceRowDisplay.ts`（新）：`isAttendanceApprovalRow`（与原 `isAttendanceApproval` 同判据，原函数改为转调）、`attendanceTypeTagText`、`stepProgressDisplay`。
- 类型标签：考勤行按 `subject.requestType` 显示九类内置类型的中英文标签；未知或历史类型沿用记录的 label，两者都缺失时只显示「考勤」或 Attendance，`data-testid="approval-attendance-type-tag"`。`subject.label` 由考勤插件写入中心表（`subject_snapshot.label`）。桌面在 `ApprovalCenterTable.vue` 标题列，手机在 `ApprovalMobileList.vue` 元信息行。
- 步数基数：考勤写中心表时 `currentStep: 0`（`plugins/plugin-attendance/index.cjs` 的 `upsertAttendanceApprovalInstance` 载荷，约 24773 行），平台引擎的 `current_step` 来自 `ApprovalGraphExecutor.stepIndexForNode`（`index + 1`，约 1848-1850 行），即从 1 起。因此只对考勤行显示 `currentStep + 1`；平台行一字不变（含 0 仍显示 0）。考勤插件写中心表时总步数下限为 1（`plugins/plugin-attendance/index.cjs`），无流程的申请在列表里显示「第 1/1 步」，列表不另作区分；`totalSteps <= 0` 的考勤行造不出来，输出与平台行相同（不 +1）。手机卡片原本没有步数展示，本片没有新增。
- `ApprovalCenterTable.vue` 的 `stepProgressText` 移入 helper；`tests/templateCenterI18n.spec.ts` 里该文件的 ternary 钉数 2 改为 1，并为新 helper 登记 `ternary: 3`，条目按路径排序放在 `approvalNewLabels.ts` 之后。

## 测试与登记
- 新 spec `apps/web/tests/approval-center-attendance-entry.spec.ts`（23 例）：探测 200 显示 / 403、500、401、网络错不显示且不重试；会话为平台管理员但探测 403 不显示；会话非管理员但探测 200 显示；点击入口的路由 push；筛选带与不带 `workflowKey`、计数与清空、导出查询带 `workflowKey`；探测以 `suppressUnauthorizedRedirect: true` 发出；考勤行标签与「第 1/2 步」、无 label、无流程考勤行「第 1/1 步」、平台行不变（含 0）、PLM 行（0/0 步）显示「第 0/0 步」且无考勤标签、英文、点行仍跳考勤页；手机卡片 `ApprovalMobileList` 上考勤行显示类型标签。api 层：`approvalApiErrorSurfacing.spec.ts` 的筛选集与「列表与导出共用映射」用例都带 `workflowKey`，列表与导出两条线上查询串都断言到它。
- 登记：`apps/web/scripts/run-required-web-tests.sh`（token `approval-center-attendance-entry`，字母序在 `approval-center` 之后，附注释）、`run-required-web-tests.tokens`（`--write` 重出，不带参数核对为 MATCHES）、`.github/workflows/approval-web-guard.yml` 三处（`pull_request.paths` 与 `push.paths` 各加 spec 与两个新源文件，定向 vitest 行加 token）。选 approval-web-guard 的理由：该工作流的 `paths` 已列 `ApprovalCenterView.vue`、`ApprovalCenterTable.vue`、`ApprovalMobileList.vue` 及全部 `approval-center-*` spec；attendance-web-guard 列的是 `views/attendance/**`。

## 已知限制
- 无流程的考勤申请：考勤插件写中心表时总步数下限为 1（`plugins/plugin-attendance/index.cjs` 的 `flowSteps.length > 0 ? flowSteps.length : 1` 及两处 upsert），这类申请在列表里显示「第 1/1 步」，列表不另作区分。
- 页签与待办徽标的计数不跟「考勤」筛选：计数路由只收 `sourceSystem`（`routes/approvals.ts` 的待办计数处），仍是全量。
- 嵌入审批流编辑器不在本片；入口只是跳转到考勤管理台审批流分区。落地要求目标用户有 `attendanceAdmin` 特性，否则考勤页会把 tab 改回概览。
- 考勤专注模式下 `/approvals` 被路由守卫拦走，入口不会出现；PLM 工作台专注下可达，显隐仍取决于探测。
- 探测请求经 `apiFetch` 发出，传输层对幂等 GET 在网络错误时有自带的退避重试（最多 2 次，与本组合式函数无关）；探测期间入口不显示。
- 平台行的步数显示、点行跳考勤页、批量/内联操作排除考勤行、入口卡与 `attendanceBody` 均未改。

## 12 月 7 日入口修订验收

主干基线 `396b652651`，叠加 #7109 的 `e3a9750cfe`。修订前用两条断言分别复现功能关闭时误显入口、英文标签出现中文。修订后入口、审批中心、目标页、API 和双语五份 Vitest 规格通过 213 项。Chromium 通过两组委派管理员验收，接口使用合成响应，覆盖功能关闭时隐藏入口以及开启时从真实审批中心路由点进可编辑的流程名称。浏览器规格由现有 approval-browser-verify 工作流运行。

```sh
cd apps/web
pnpm exec vitest run tests/{approval-center-attendance-entry,approvalApiErrorSurfacing,templateCenterI18n,attendance-experience-entrypoints,approval-center}.spec.ts
pnpm exec playwright test --config playwright.approval-verification.config.ts approval-attendance-flows-entry
```
