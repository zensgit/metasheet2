# 考勤审批 P0 文案修正：开发与验证 — 2026-12-05

范围：只改提示文字，不改任何后端行为，不把任何提示改成阻断保存（提示仍是软提示，保存照常允许）。

## 1. 改了什么、为什么

### 1.1 「未配置步骤」与「某一步没填审批人」的提示

旧文案说「可能自动通过」，与代码不符。代码事实（均在 `plugins/plugin-attendance/index.cjs`）：

- 建单五处都把状态写成 `pending`；`approved` 只在决定事务里写（`:39414-39417`，`isFinalApproval` 与 `newStatus`）。
- 启用的流程零步骤、静态步骤没有审批人时，指派走兜底：`admin` 角色，加 `attendance:approve`、`attendance:admin` 两个队列（`:24673-24678`）。零步骤流程在那里通过一次就办结（`:39414` 的 `flowSteps.length === 0`）。
- 动态步骤解析不到时返回 422 `APPROVAL_DYNAMIC_ASSIGNEE_UNRESOLVED`，不兜底。
- 「没有流程」时走兜底只对实际成立的几类：通用五类（`missed_check_in`、`missed_check_out`、`time_correction`、`leave`、`overtime`）、不带 `approvalFlowId` 的换班（`:35314-35326`，带了而流程不存在或已停用才 422）。其余没有流程会被拒：调度（`:33536-33546`，`SCHEDULE_DISPATCH_APPROVAL_FLOW_REQUIRED`）、出差（`plugins/plugin-attendance/lib/attendance-business-trip-request-adapter.cjs:21`，`APPROVAL_FLOW_REQUIRED`）、外出（配置的流程缺失或停用 `:34792-34795`；没有指定流程时启用的外勤流程不是恰好一条也被拒，`:34803-34809`，均为 `OUTDOOR_APPROVAL_FLOW_REQUIRED`）。
- 调度（`schedule_dispatch`）零步骤是范围原生形态：跳过逐节点指派核对，改按调度范围判（`:39382-39394`）；全权管理员直接放行（`:33500-33501`），其余人按排班范围判（`:33502-33512`）。决定人资格的入口在 `:36450-36547`，其中排班范围一支允许只有排班范围的人进入。

新增纯函数模块 `apps/web/src/views/attendance/attendanceApprovalWarningCopy.ts`，返回 `[en, zh]`，供 `tr(en, zh)` 展开使用：

- `noStepsWarningCopy(requestType)`：`schedule_dispatch` 取调度一句，其余类型取通用一句。
- `emptyApproverStepWarningCopy(requestType?)`：某一步没填审批人的一句；不传或非调度类型取通用一句，`schedule_dispatch` 取调度一句（补上排班范围要求，考勤管理员除外）。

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
| 新 spec、两个改过的 spec、`attendance-approval-steps`、`attendanceAdminGuide`、`attendance-token-ratchet`、`templateCenterI18n`、`attendance-approval-option-hint` | 8 个文件，passed 209 / failed 0 / pending 0 / skipped 0（第三轮后重跑；已被 §6 的读数取代） |
| `attendance-web-guard-workflow`、`run-required-web-tests-shape`，加导入 `AttendanceView.vue` 的 `attendance-report-calendar-view`、`attendance-import-ops-summary` | 4 个文件，passed 55 / failed 0 / pending 0 / skipped 0（第三轮后重跑；已被 §6 的读数取代） |
| `vue-tsc --noEmit -p tsconfig.app.json` | 退出码 0，无输出 |
| `scripts/ops/attendance-verify-zh-copy-contract.mjs` | PASS（只读本仓文件，不联网、不起服务） |
| `scripts/ops/required-web-lane-token-manifest.mjs`（不带 `--write`） | MANIFEST MATCHES（673 个 token） |
| 第三轮两次突变（临时拷贝里做，工作树不动）：去掉 `:request-type`；`no_steps` 一支改回旧句 | 前者新 spec 红 1 条（passed 23 / failed 1）；后者红 2 条（passed 22 / failed 2） |

## 4. 小修一轮（独立核验后）

- 调度零步骤一句：补上非全权管理员要先过决定人资格（持 `attendance:approve`，或排班范围的动作含 `approve`，`:36450-36547` 中 `resolveRequestDecisionActorAccess`），再过调度范围（`:33500-33512`、`:39382-39394`）。
- 空审批人一步按类型：调度类型多一句「处理人的排班范围须覆盖该调度」（调度的非空流程要求指派与调度范围同时成立，考勤管理员除外，`:39395-39411`，管理员放行在 `:33501`、`:39388`）。
- 指南 `attendanceAdminGuideContent.ts` 示例一条里「静态步骤没有点名时」补上 `attendance:admin` 队列（与 `:24673-24678` 一致）。
- 新增调度空审批人一句、无参照旧的用例；编辑器 spec 新增传 `requestType: 'schedule_dispatch'` 的用例。（本节原先还写了「中日韩字符正则改用 `\u` 转义」，该项当时并未做，见第 5 节。）

## 5. 第三轮（复核判 FAIL 后）

复核未通过的原因：上一轮写明「新 spec 的中日韩字符正则改用 `\u` 转义，覆盖假名与谚文」，但该项没有做，spec 里仍是直接写入字符的字符类（`　-〿`、`㐀-鿿` 等），没有假名与谚文的断言；上面第 4 节原来的那句话写成做了，是不实的。本轮改为：

- 新 spec 的 `CJK` 改成全 `\u` 转义的字符类（U+3000–303F、3040–30FF、3400–9FFF、AC00–D7AF、F900–FAFF、FF00–FFEF），并断言 `あ`、`ア`、`한`、`中` 为真、`a` 为假。
- 调度空审批人一句补「考勤管理员除外」：管理员不需要调度范围（`:39388` 传 `fullAdmin`、`:33501` 直接放行、`:39403-39406`）。中文：`调度申请除考勤管理员外，处理人还要求排班范围覆盖该调度`；英文：`anyone other than an attendance admin must also have a scheduling scope`。文件头注与上面 1.1 里同样的句子同步补上。
- 调度零步骤一句的中文与英文同口径：`由考勤管理员，或能审批考勤申请且排班范围覆盖该调度的人处理`（英文不变）。
- 新 spec 增加只读源码的接线断言：`no_steps` 一支调用 `noStepsWarningCopy(approvalFlowForm.requestType)`；`<AttendanceApprovalFlowStepsEditor` 标签带 `:request-type="approvalFlowForm.requestType"`；`AttendanceView.vue` 全文不含「可能自动通过」与 `may auto-pass`。
- 新 spec 用 `toBe` 钉全文：通用与调度的零步骤、通用与调度的空审批人（中英各一）；并从 `approvalCenterLabels` 的中英表取 `attendanceBody` 钉全文，英文不含 `not counted`。
- 决定登记行里的括号改为「调度类型另要排班范围覆盖，考勤管理员除外」。

更正：第三个提交的提交信息有两处说法不准。（1）「零步骤提示现在说考勤管理员不需要排班范围」：零步骤那句在第二个提交里已有管理员一支，第三个提交只改了中文措辞；（2）「钉了六句」：实为四句中英共八条。提交不改写，以本节为准。

## 6. 第四轮（复核 PASS_WITH_NITS 后）

复核两条 P3 都在管理指南：指南的新文字没有正向测试（把引句改成「会直接通过」、把问答改成「会，直接批准」，spec 仍全绿）；指南只讲通用零步骤，漏了调度的例外（零步骤调度只核调度范围，`:39381-39394`、`:33500-33512`，只持 `attendance:approve` 而没有排班范围的人会被拒，所以「在兜底队列里通过一次就办结」对调度不成立）。本轮在第三轮之上另加一个提交：

- 指南「审批步骤」一条：英文里引的页面警告改引英文原句（`noStepsWarningCopy('leave')[0]`）；中英各加调度的页面警告一句，并在静态步骤兜底那句之后加「调度申请除考勤管理员外，处理人还要排班范围覆盖该调度」。
- 指南「请假示例」一条：英文里引的页面警告改引英文原句；中文不动。
- 指南问答的答：在「在那里通过一次就办结」之后加调度例外一句（无步骤时由考勤管理员，或能审批考勤申请且排班范围覆盖该调度的人处理；有步骤时除考勤管理员外还要排班范围覆盖）。问不动。
- 新 spec 钉住以上三条：按 `path` 与问句找条目，不按下标；步骤一条钉中英引句原文与调度例外句；请假示例钉通用一句；问答的答中英 `toBe` 钉全文。
- 模块里调度空审批人一句的中文语序改为「……调度申请除考勤管理员外，还要求处理人的排班范围覆盖该调度。」（英文不动），spec 的 `toBe` 同改。
- 限定语：模块头注与 §1.1 原先写「没有流程时走考勤兜底分配」，改成只对实际成立的几类。通用五类与不带 `approvalFlowId` 的换班（`:35314-35326`）在没有流程时走兜底；调度（`:33536-33546`）、出差（`plugins/plugin-attendance/lib/attendance-business-trip-request-adapter.cjs:21`）、外出（配置的流程缺失或停用 `:34792-34795`；没有指定流程时启用的外勤流程不是恰好一条，`:34803-34809`）没有流程时会被拒。这里与任务文的设想有一处不同：任务文把「未配置流程的外出」列为走兜底，但 `:34803-34809` 在没有指定流程且启用的外勤流程不是恰好一条时同样抛 `OUTDOOR_APPROVAL_FLOW_REQUIRED`，故按代码把外出整体归入「会被拒」。

读数（按 `assertionResults` 逐条数）：

| 项 | 读数 |
|---|---|
| 新 spec、两个改过的 spec、`attendance-approval-steps`、`attendanceAdminGuide`、`attendance-token-ratchet`、`templateCenterI18n`、`attendance-approval-option-hint` | 8 个文件，passed 212 / failed 0 / pending 0 / skipped 0 |
| `attendance-web-guard-workflow`、`run-required-web-tests-shape`、`attendance-report-calendar-view`、`attendance-import-ops-summary` | 4 个文件，passed 55 / failed 0 / pending 0 / skipped 0 |
| `vue-tsc --noEmit -p tsconfig.app.json` | 退出码 0，无输出 |
| `scripts/ops/attendance-verify-zh-copy-contract.mjs` | PASS，退出码 0 |
| `scripts/ops/required-web-lane-token-manifest.mjs`（不带 `--write`） | MANIFEST MATCHES（673 个 token） |
| 突变 M6（临时拷贝里把步骤一条的中文引句改成「未配置任何步骤——该类型申请会直接通过。」） | 新 spec 红 1 条（passed 26 / failed 1）；`attendanceAdminGuide.spec.ts` 仍绿（9 passed），该 spec 不钉这些字句 |
| 突变 M7（临时拷贝里把问答的答改成 `Yes. The request is approved at once.` / `会。申请直接批准。`） | 新 spec 红 1 条（passed 26 / failed 1）；`attendanceAdminGuide.spec.ts` 仍绿（9 passed） |

## 7. 第五轮（复核小修后）

上一轮核验 PASS_WITH_NITS。本轮在第四轮之上另加一个提交，只改以下四处：

- 指南问答的答：「在那里通过一次就办结」之后加换班的前置条件，EN `(a shift swap also needs the other employee to accept first)`，ZH `（换班还要对方先同意）`。依据：换班最终批准时对方未接受则抛 `SHIFT_SWAP_COUNTERPARTY_CONSENT_REQUIRED`（`plugins/plugin-attendance/index.cjs:33297-33298`）。新 spec 里钉这段答的 `toBe` 同改。
- 审批中心英文入口卡 `attendanceBody`：页签名加英文双引号，写成 `"Waiting for me"`（值与同文件英文表 `tabPending` 一致）；中文不动；新 spec 的 `toBe` 同改。
- `AttendanceApprovalFlowStepsEditor.spec.ts`：加一条，传 `requestType: 'leave'` 时警告文字等于通用空审批人一句，且不等于调度那一句。
- 本文档：§3 里第三轮的读数行标为已被 §6 的读数取代，并加本节。

读数（按 `assertionResults` 逐条数）：

| 项 | 读数 |
|---|---|
| 新 spec、两个改过的 spec、`attendance-approval-steps`、`attendanceAdminGuide`、`attendance-token-ratchet`、`templateCenterI18n`、`attendance-approval-option-hint` | 8 个文件，passed 213 / failed 0 / pending 0 / skipped 0 |
| `attendance-web-guard-workflow`、`run-required-web-tests-shape`、`attendance-report-calendar-view`、`attendance-import-ops-summary` | 4 个文件，passed 55 / failed 0 / pending 0 / skipped 0 |
| `vue-tsc --noEmit -p tsconfig.app.json` | 退出码 0，无输出 |
| `scripts/ops/attendance-verify-zh-copy-contract.mjs` | PASS，退出码 0 |
| `scripts/ops/required-web-lane-token-manifest.mjs`（不带 `--write`） | MANIFEST MATCHES（673 个 token） |

## 8. 没做的

- P0 (2)「当前生效」标记：等默认审批目录的流程绑定修复落 main 后另片处理，本片不碰。
- 没有改任何后端行为，也没有把任何提示改成阻断保存。

## 2026-12-16

#7134 之后，待办列表有五个条件（新增了考勤当事人排除：考勤申请的员工本人、换班对方和填报人不会把它当作待办看到）。点开考勤行时，旗标 `attendanceApprovalCenter` 打开进入审批中心的考勤分类，关闭进入考勤模块。信息卡在旗标打开时显示 `attendanceBodyCenter`，关闭时显示 `attendanceBody`。
