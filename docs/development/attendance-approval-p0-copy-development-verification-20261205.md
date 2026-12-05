# 考勤审批 P0 文案修正：开发与验证 — 2026-12-05

范围：只改提示文字，不改任何后端行为，不把任何提示改成阻断保存（提示仍是软提示，保存照常允许）。

## 1. 改了什么、为什么

### 1.1 「未配置步骤」与「某一步没填审批人」的提示

旧文案说「可能自动通过」，与代码不符。代码事实（均在 `plugins/plugin-attendance/index.cjs`）：

- 建单五处都把状态写成 `pending`；`approved` 只在决定事务里写（`:39414-39417`，`isFinalApproval` 与 `newStatus`）。
- 没有流程、启用的流程零步骤、静态步骤没有审批人时，指派走兜底：`admin` 角色，加 `attendance:approve`、`attendance:admin` 两个队列（`:24673-24678`）。零步骤流程在那里通过一次就办结（`:39414` 的 `flowSteps.length === 0`）。
- 动态步骤解析不到时返回 422 `APPROVAL_DYNAMIC_ASSIGNEE_UNRESOLVED`，不兜底。
- 调度（`schedule_dispatch`）零步骤是范围原生形态：跳过逐节点指派核对，改按调度范围判（`:39382-39394`）；全权管理员直接放行（`:33500-33501`），其余人按排班范围判（`:33502-33512`）。决定人资格的入口在 `:36450-36547`，其中排班范围一支允许只有排班范围的人进入。

新增纯函数模块 `apps/web/src/views/attendance/attendanceApprovalWarningCopy.ts`，返回 `[en, zh]`，供 `tr(en, zh)` 展开使用：

- `noStepsWarningCopy(requestType)`：`schedule_dispatch` 取调度一句，其余类型取通用一句。
- `emptyApproverStepWarningCopy(requestType?)`：某一步没填审批人的一句；不传或非调度类型取通用一句，`schedule_dispatch` 取调度一句（补上排班范围要求）。

接入点：

- `apps/web/src/views/AttendanceView.vue`：`no_steps` 一支改为 `tr(...noStepsWarningCopy(approvalFlowForm.requestType))`；`directory_not_ready` 与按级未配置审批人两支不变。
- `apps/web/src/views/attendance/AttendanceApprovalFlowStepsEditor.vue`：每步空审批人提示改为 `tr(...emptyApproverStepWarningCopy(requestType))`，新增可选 prop `requestType`（缺省空）；`AttendanceView.vue` 在编辑器上传 `:request-type="approvalFlowForm.requestType"`。所有 `data-testid` 不变。

### 1.2 管理指南

`apps/web/src/views/attendance/attendanceAdminGuideContent.ts`：两条步骤说明里引用的旧警告原文（中英各一处，共四处）换成新的通用中文句；问答改为「没有步骤的流程会自己批准申请吗？」，答案写明不会、进入考勤兜底审批、在那里通过一次就办结，静态步骤无人点名进入同一队列，解析不了的动态步骤被拒绝。其余条目不动。

### 1.3 审批中心考勤入口卡

旧文案「不计入平台 / PLM 待办列表」与实际口径不一致。事实：

- 考勤单以 `source_system = 'platform'`、`workflow_key = 'attendance.request'` 写入审批中心表（`plugins/plugin-attendance/index.cjs:24739-24741`）。
- 「待我处理」列表、页头待办数、顶栏角标、`/api/todo/*`、实时计数的查询里没有排除这类单（`packages/core-backend/src/routes/approvals.ts`、`services/approval-pending-source.ts`、`services/approval-realtime.ts` 内无针对 `attendance.request` 的排除）。
- 共用的待办 SQL `packages/core-backend/src/services/approval-pending-query.ts` 的四个条件（有效座位、`status = 'pending'`、三臂指派匹配、办理节点排除）与可选的 `source_system` 条件里，没有排除 `attendance.request`；列表「待我处理」页签用的 `packages/core-backend/src/services/ApprovalBridgeService.ts`（平台来源按有效指派匹配、`status = 'pending'`）同样没有排除，两个文件里都没有出现 `attendance.request`。考勤兜底指派用的是角色和权限队列，正好落在三臂匹配之内。
- 点行跳到考勤页，不提供行内通过 / 驳回（`apps/web/src/views/approval/ApprovalCenterView.vue` 的 `isAttendanceApproval`、`handleRowClick`）。

`apps/web/src/views/approval/approvalCenterLabels.ts` 的 `attendanceBody` 中英文改为：分给你的考勤审批也出现在「待我处理」（英文表中该页签叫 Waiting for me）并计入待办数，点开后到考勤模块处理。别的键不动。

## 2. 测试登记

- 新 spec `apps/web/tests/attendance-approval-warning-copy.spec.ts`：九个请求类型（照 `index.cjs` 的 `REQUEST_TYPES`）的无步骤提示、空审批人一步的提示，中文含「不会自动通过」且不含「可能自动通过」，英文含 `not auto-pass`、不含 `may auto-pass`、不含中日韩字符；调度一句与通用一句不同；指南内全部字串不含旧说法。
- `AttendanceApprovalFlowStepsEditor.spec.ts`：空审批人警告元素文字等于模块给出的那一句。
- `approval-center.spec.ts`：入口卡文字含「待我处理」、不含「不计入」。
- 登记：`apps/web/scripts/run-required-web-tests.sh` 的 `exec npx vitest run` 列表加 `attendance-approval-warning-copy`，用 `node scripts/ops/required-web-lane-token-manifest.mjs --write` 重出 `run-required-web-tests.tokens`；`.github/workflows/attendance-web-guard.yml` 的 `push.paths`、分类器与定向列表各加同一名字。

## 3. 读数

读数按 vitest JSON 报告里每条 `assertionResults[].status` 逐条统计。

| 项 | 读数 |
|---|---|
| 新 spec、两个改过的 spec、`attendance-approval-steps`、`attendanceAdminGuide`、`attendance-token-ratchet`、`templateCenterI18n`、`attendance-approval-option-hint` | 8 个文件，passed 200 / failed 0 / pending 0 / skipped 0（小修后重跑） |
| `attendance-web-guard-workflow`、`run-required-web-tests-shape`，加导入 `AttendanceView.vue` 的 `attendance-report-calendar-view`、`attendance-import-ops-summary` | 4 个文件，passed 55 / failed 0 / pending 0 / skipped 0（小修后重跑） |
| `vue-tsc --noEmit -p tsconfig.app.json` | 退出码 0，无输出 |
| `scripts/ops/attendance-verify-zh-copy-contract.mjs` | PASS（只读本仓文件，不联网、不起服务） |
| `scripts/ops/required-web-lane-token-manifest.mjs`（不带 `--write`） | MANIFEST MATCHES（673 个 token） |

## 4. 小修一轮（独立核验后）

- 调度零步骤一句：补上非全权管理员要先过决定人资格（持 `attendance:approve`，或排班范围的动作含 `approve`，`:36450-36547` 中 `resolveRequestDecisionActorAccess`），再过调度范围（`:33500-33512`、`:39382-39394`）。
- 空审批人一步按类型：调度类型多一句「处理人的排班范围须覆盖该调度」（调度的非空流程要求指派与调度范围同时成立，`:39395-39411`）。
- 指南 `attendanceAdminGuideContent.ts` 示例一条里「静态步骤没有点名时」补上 `attendance:admin` 队列（与 `:24673-24678` 一致）。
- 新 spec 的中日韩字符正则改用 `\u` 转义，覆盖假名与谚文；新增调度空审批人一句、无参照旧的用例；编辑器 spec 新增传 `requestType: 'schedule_dispatch'` 的用例。

## 5. 没做的

- P0 (2)「当前生效」标记：等默认审批目录的流程绑定修复落 main 后另片处理，本片不碰。
- 没有改任何后端行为，也没有把任何提示改成阻断保存。
