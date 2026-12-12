# R87 备料所选行交接、审批与自动化实施方案

2026-12-12。业务依据为 R87 ZIP《备料日期与批量交接彩排操作单》第三至五、七至九节。源码基线为 `dd3e23563`。本地候选另含直属父件日期计算 `fe86ae27e`、可证明的 BOM 替换承接 `cd560ac6f`、批准与驳回站内回执断言 `6e3e4ca11` 和授权行日期投影 `2cd04f8f6`。下文记录现有能力的验收，以及客户选用强制放行时的实施和测试计划。现场安装版本与结果另记。

## 先按客户流程选用通知和审批

按客户、业务表和办理环节确认完成信号、告知对象，以及该环节是否需要审批。完成告知和审批可以各自配置，也可以在同一业务流程中使用。审批的时间点由客户确定，既可以安排在办理前，也可以安排在办理结束后做确认。

**审批和复核统一使用系统的审批中心。** 业务表提供本次记录或清单，多维表可以按业务事件自动发起。审批中心负责待办、决定和历史。需要让收件人在中心查到完工知会时，可用独立的「完工知会」模板，在流程画布配置「开始 → 抄送 → 结束」，收件人在「抄送我的」看详情。只需发送消息的环节可以直接用表的通知规则。[发起审批配置](../../../apps/web/src/multitable/components/MetaAutomationRuleEditor.vue#L754) · [抄送我的](../../../apps/web/src/views/approval/ApprovalCenterView.vue#L439)

**办理节点。** 审批流程画布可以配置「办理人」节点。后端支持向指定人员分派、提交办理意见和填写获准的审批表单字段。本地候选已接上普通用户的「办理」按钮、意见和常用字段填写。R87 的逐行填写和完成确认目前使用备料工作台。本次支持文本、数值、日期、选项和用户等字段，明细子表编辑另验。需要从中心直接写入选中物料时，还要接备料工作台的批次和行权限。[画布入口](../../../apps/web/src/approvals/components/ApprovalFlowCanvas.vue#L394) · [办理待办与界面](../../../apps/web/src/views/approval/ApprovalCenterView.vue#L1028) · [实库提交用例](../../../packages/core-backend/tests/integration/approval-handler-node.db.test.ts#L549)

### 模板级办理人去重

模板编辑器的「更多设置」增加独立的「办理人去重」。设置随模板发布，供新发起的流程使用。

| 设置 | 例子与结果 |
|---|---|
| 每步分别办理 | A → A 或 A → B → A，各步分别提交。此项是默认值。 |
| 仅连续节点办理一次 | A 完成第一步后，紧邻的 A 办理节点自动完成。A → B → A 仍需 A 再次办理。中间的审批节点会中断连续判定。 |
| 同一人仅办理一次 | A → B → A 中，A、B 各完成自己的首次办理后，后续 A 节点可沿用 A 的人工办理记录。 |

判定依据为当前流程、当前有效轮次内的人工办理记录。自动办理在历史中标为「自动办理」，并保存来源节点、人工办理记录与实际办理人。退回或表单内容变更后，系统重新核对可沿用的历史。目标节点的必填内容须已具备，要求办理意见时，来源人工办理须有意见。具体人员的办理任务可参与去重，角色任务由实际人员提交。

审批人去重仍由原来的「审批人去重」单独配置。办理任务、审批决定和抄送可在同一模板中组合，分别留下历史。

本地验证通过 364 项前端测试、265 项后端单元测试和 96 项 PostgreSQL 集成测试。已核对三种办理设置、真实人工来源、会签与或签、必填内容、退回重办、重复提交、抄送时机，以及自动办理后接入并行审批。前后端类型检查及 OpenAPI/SDK 检查通过。该增量已完成本地开发，目标环境部署和浏览器验收另记。

| 客户流程 | 当前配置与交付边界 |
|---|---|
| 业务办完后告知 | 多维表的自动化监听「状态」字段变为「已完成」，向规则里选定的表成员发站内通知。每张表可以选自己的状态字段和收件人，办理完成后直接执行规则。R87 项目接力也支持在项目完结时向已配置的群发送交接消息。[状态触发配置](../../../apps/web/src/multitable/components/MetaAutomationRuleEditor.vue#L74) · [站内收件人](../../../apps/web/src/multitable/components/MetaAutomationRuleEditor.vue#L601) · [项目完结消息](../../../plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs#L604) |
| 需要审批和结果回执 | 使用现有记录送审和审批中心。以 R87 为例，A 在一条「交接申请」中关联物料 1、3、8 并送审一次，D 决定后系统通知实际提交人。需要交给 B 时，A 按本次审核清单人工确认交接。第 7 节记录已通过的真实 HTTP、PostgreSQL 和浏览器验收。 |
| 审批结果决定后续能否办理 | 客户明确要求系统拦截提前办理，并在批准后按原清单放行时，使用第 2–5 节的业务绑定方案。第 8 节从一份三行清单开始验收。 |

**通知验收。** 普通表用一条测试记录更新所监听的状态，核对指定成员的站内通知。再单独更改其他列，应无新的完成通知。现有字段触发器匹配本次更新携带的值，显式再次提交相同完成值也可能触发。客户若要求同一轮业务办理只告知一次，需要使用有去重保证的完工信号或补上按办理轮次去重。R87 选中行交接完成当前步骤时，若有下一岗位和有效行，会为该岗位生成通知。最后一步将清单结单。项目接力的完结群消息按项目接力自身的完成状态触发。[字段事件匹配](../../../packages/core-backend/src/multitable/automation-triggers.ts#L251) · [所选行完成处理](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L294)

**审批中心纯抄送验收。** 本机隔离 PostgreSQL 上通过真实审批 API 发布并发起了纯抄送模板。收件人的「抄送我的」接口列出该记录，详情可打开，待办列表没有该记录，非收件人的抄送列表也查不到。流程生成零条人工审批分派。现有引擎仍以 `approved` 结束，界面对应「已通过」。配置时使用独立的知会模板，并将业务放行动作只绑定到对应的正式审批流程。现场还需确认流程画布入口及业务完工触发。[终态实现](../../../packages/core-backend/src/services/ApprovalGraphExecutor.ts#L1571) · [状态标签](../../../apps/web/src/views/approval/approvalCenterLabels.ts#L28)

| 截至本地候选的状态 | 可核对的证据或下一项决定 |
|---|---|
| 已分套验证 | 审批、自动化、站内通知及模拟钉钉卡的 6 个真实 DB 套件合计 **53 项通过**，包括批准/驳回发给规则所配收件人。日期与所选行交接 HTTP 实库 **9 项通过**，日期 UI 相关套件 **145 项通过**。三个数字来自不同测试范围，不汇总为 R87 所选行审批端到端结果。[自动化回执](../../../packages/core-backend/tests/integration/automation-approval-completed-trigger.test.ts#L273) · [行交接实库](../../../packages/core-backend/tests/integration/stock-preparation-row-handoffs.db.test.ts) · [日期网格测试](../../../apps/web/tests/multitable-grid-stock-prep-demand-dates.spec.ts) |
| 本轮现成功能联测 | 同一模板、两个申请人、每份申请关联 3 行。批准与驳回两个本机真实 HTTP/DB 场景通过。结果各送回自己的申请人。批准后 A 手动发交接，B 的工作台清单只有这三行。未配置钉钉，未发送手机消息。[可重跑的联测](../../../packages/core-backend/tests/integration/stock-preparation-request-record-approval.db.test.ts) |
| 承接证据边界 | 新批次的稳定出现位置可证且符合已实现的替换条件时，才沿用旧人工值和日期/提前周期。比如原子树完整嵌入新父件，路径、来源与子树内容唯一且一致。同料号多处出现、历史缺路径/来源、两次批次无法证明是一行时，不能靠料号恢复旧值或替换已交接清单。现场须用第二批→第三批的真实对应证据另核这些旧项目。[承接判定](../../../plugins/plugin-integration-core/lib/stock-preparation-reparented-prep-fields.cjs#L181) |
| 需要自动放行时才开发 | S1–S5 落实批次与实例的原子绑定、域内放行、按实际申请人通知、权限重查和恢复，打通 local/staging 的一条业务链。S6/S7 分别是可选的逐行/部分放行和 B/C 并办。第 1 节记录现有入口，第 2–6 节是基于这些入口的设计、估算与待执行验收。 |
| 待客户决定 | 各环节办完后是否告知、告知谁、是否另需审批。需要强制放行时再确认负责岗位、整批或逐行、部分退回及下游顺序。现场按选定的通知渠道和实际业务数据验收。 |

## 1. 从哪些实现接起

| 已有入口 | 处理的业务和边界 | 接入方式 |
|---|---|---|
| 项目接力 `/api/integration/stock-preparation/handoff[/advance]` | `integration_stock_prep_handoff` 以租户、项目号保存一个游标。以 `fromStepKey` 比较推进，先写游标、审计，再认领群通知。完成可向采购、仓库群发项目导出入口。 | 保留项目接力及原有群通知。所选行按钮只进入下述清单 API。项目游标不能判定哪一行已办或已审批。[项目路由](../../../plugins/plugin-integration-core/lib/http-routes.cjs#L212) · [游标和认领](../../../plugins/plugin-integration-core/lib/stock-preparation-handoff-store.cjs#L189) |
| 多维表所选行交接 `/api/multitable/sheets/:sheetId/stock-prep-handoffs` | 网格交出记录 ID。创建事务保存 `stock_prep_row_handoffs`、有序 items、操作事件、给第二步办理人的通知。当前一个 `step_index` 依次办理。每步逐行 `saved/skipped`，有未处理行不能完成。旧入口可按清单重新定位，支持撤回、作废及带理由更正。当前 create 请求只有 `operationId/recordIds`，位置 1 的立即通知是审批前置要拆开的分支。 | 复用已验权的选中、创建、详情、行保存和完成事务。纯通知按原行为执行。审批前置选择在同一创建事务保存清单和送审意图，省去提前排 B 通知。审批插在 B 后时，在 B 完成事务保存意图并暂停 C。[工作台](../../../apps/web/src/multitable/components/StockPrepRowHandoffs.vue#L145) · [清单服务](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L157) · [API 和写边界](../../../packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L407) |
| 审批中心 `/approvals`、详情 `/approvals/:id`、发起 `/approvals/new/:templateId` | 平台模板创建走 `ApprovalProductService.createApproval`，详情决定走 `POST /api/approvals/:id/actions`。旧链接 `/approval/:id` 重定向。兼容接口 `/:id/approve`、`/:id/reject` 存在。非模板及 PLM 对象按其来源路由。 | 复用中心「待我处理」、详情、席位校验、批准、驳回、撤销和历史。R87 专用模板由备料按钮触发，详情加「查看本次物料」。老模板、旧接口及 PLM 镜像继续按原约定处理。[页面](../../../apps/web/src/router/appRoutes.ts#L378) · [动作分流](../../../packages/core-backend/src/routes/approvals.ts#L4394) · [兼容动作](../../../packages/core-backend/src/routes/approvals.ts#L1470) |
| 单记录送审 `POST /api/multitable/sheets/:sheetId/records/:recordId/approvals` | 按单记录、模板和状态占位，检查可读、`canSubmitApproval`、模板、`approvals:write`。先写 creating，创建实例后再绑定。可以直接晋升已终结实例，绑定后再读一次终态。超时 creating 可由下一次提交回收。 | 复用判权、终态分类、权威状态重读。整批不循环调此 API，也不把单记录的 creating TTL 用作重建实例的证明。受 R87 清单保护的行须与旧送审入口互斥。[单行 API](../../../packages/core-backend/src/routes/multitable-record-approvals.ts#L111) · [占位及补偿](../../../packages/core-backend/src/multitable/record-approval-submission-service.ts#L440) |
| 自动化 `start_approval` | `workflow_job_v1` 依据触发人或规则创建人发起，桥表以 rootExecutionId、stepIndex、templateId 防同一工作流步骤重复，保存实例并挂起或恢复作业。桥表创建、实例事务、绑定及作业写入存在提交间隔。另一次执行可有另一 root。 | 保留一般业务表的自动送审。R87 的同一清单不同时配置字段变化送审、自动化送审或自动写回放行。已有单记录工作流可单独演示。仅具名单据实例的备料结果处理器能改变行写权。[桥服务](../../../packages/core-backend/src/multitable/automation-approval-bridge-service.ts#L309) · [执行模式](../../../packages/core-backend/src/multitable/automation-executor.ts#L2481) |
| `approval.task_created` 与 `approval.completed` | 前者是一名 user 席位的一次进入，键含 instance、node、entryEpoch、assignee。后者是自动化触发器名称，源事件为 `approval.approved/rejected/revoked/cancelled`，含实例、终态和版本。桥作业恢复与 fresh rule 可以同时发生。通用规则选择器按模板跨表匹配，无租户谓词。默认 outcomes 只取 approved。 | 专用规则只订阅有 R87 业务绑定的实例，按归属表及租户筛选后才触发动作。卡片面向明确的 user 席位。批准和驳回分别指定 outcomes 和收件目的。源码里的两个站内回执验证了通用规则能力。批次放行需要本方案的业务接线。[待办事件](../../../packages/core-backend/src/services/ApprovalTaskCreatedEvent.ts#L80) · [终态事件](../../../packages/core-backend/src/services/ApprovalCompletionEvent.ts#L87) · [现有分发](../../../packages/core-backend/src/multitable/automation-service.ts#L6000) · [跨表行为与结果回执测试](../../../packages/core-backend/tests/integration/automation-approval-completed-trigger.test.ts#L273) |

## 2. 让每次审批指向可核对的清单

**发起、办理与配置。** A 在工具栏确认项目、所选数量、本步策略、负责人和下一岗位，客户端传 `operationId`、有序 `recordIds`、策略版本和所选合法模式。租户、正式表、正式视图、活动项目、发起人、模板和收件人由后端解析。发起时整组选中须通过现有行权限、活动状态和冲突校验，副本与跨表 ID 均拒绝。当前上限为 200 行。同一 operation、actor 和请求指纹返回原清单，同号改内容报 409。不靠筛选条件、行号、料号、BOM 路径或通知 URL 重建清单。失效的明细保留原位置及状态，同料号的另一明细留在清单外。[清单校验](../../../packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L60) · [操作指纹](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L80)

| 客户可选项 | 各自效果 | 推荐实施次序 |
|---|---|---|
| 纯通知、审批终结本环节、批准后通知 | 纯通知直接交接。审批终结只记录结果及完成状态。批准后通知通过放行事务解锁下一岗位并生成通知意图。受控点可在 A 交出前或 B 完成后。 | 先覆盖纯通知回归与 A 送审后通知 B，再覆盖批准即完成及 B 后审批。历史清单继续使用发起时的策略。 |
| 整批、逐行，逐行再选整批齐备或已批先走 | 整批一轮一个实例，一条退回则整批不放行。逐行按稳定 recordId 各开实例，整批齐备时统一放行，部分放行时仅批准且仍有效的行出现在该岗位的可办子集。原始清单及各行历史均可追溯。 | 先做整批。逐行和部分放行作为有明确客户选择的增量，前端只列当前实现并获准的选项。 |
| 只交 B、B 完成后交 C、B/C 同时办理 | 只交 B 一个岗位。串行时 B 完成才开 C。并行用两条独立步骤实例及各自的行完成状态、岗位白名单和版本，分别发一条消息，按配置汇合。把 B/C 都填进同一步的 handler 列表只会形成同岗共办。 | 先用现有单游标支持只交 B 和串行。并行作为独立切片，处理列重叠时要求互斥列或显式冲突重读，不能丢失先保存值。 |

**请求与返回。** 扩展现有创建路由兼容只含 operationId、recordIds 的旧请求，新请求可带 policyVersion 和已发布的 mode。建议新建 `POST …/stock-prep-handoffs/:batchId/approval-attempts` 用于显式送审和重提，body 带 operationId、expectedBatchVersion、gateKey、确认的策略/模板版本及上一轮 attemptId。重新加载与恢复都走既有清单详情，新增可空 approval 字段显示轮次、实例入口、审批事实与是否已放行，以及 canOpen/canSubmit/canCorrect。另加按实例查受审物料的只读路由，所有 ID 由后端绑定解析。前端按钮和可写列使用该次活读返回的能力。未知模式不落库，模板、收件人和候补范围不接受任意客户端值。

**新增持久化建议。** 给清单增加可空策略版本、流程模式、关卡阶段及当前轮次，旧行走现有串行解释。每个审批尝试保存租户、项目、sheet、batch、关卡、范围、attemptNo、主体状态、申请人、模板三元组（templateId、templateVersionId、publishedDefinitionId）、审批实例、终态版本和上轮引用。尝试明细保存有序的原 recordId/position、关键身份、送审白名单字段快照及其摘要、提交时行版本。快照保存在备料领域，禁止复制整行到通用审批表单或消息。整批 scope 固定为 batch，逐行 scope 含 recordId。使用唯一约束 `(tenant_id,sheet_id,batch_id,gate_key,scope_key,attempt_no)` 和 `UNIQUE(approval_instance_id)`，另用部分唯一约束保证每个 scope 最多一个在办尝试。每轮冻结提交清单和与判断有关的证据，例如活动身份、直属出现位置、需要审批的材料/毛坯字段和生效日期。记录版本用于定位及写入乐观锁。业务摘要只含本关真正审核的字段并固定字段集版本。

**业务 key 与审批创建的一致性。** 审批实例现有 `business_key` 存模板 key，`(workflow_key,business_key)` 是普通索引，不能据此找回这一次送审。推荐把上述唯一业务元组映射到一个服务端 attemptId，给审批产品新增仅供服务端用的 `createOrGetForStockPrepAttempt`，复用现有模板运行时。T1 在清单事务中冻结明细、占在办位、写 creating 和待创建命令后提交。T2 在审批产品原创建事务内，按统一锁序重验活动项目、租户和轮次，锁住此 attempt，已有绑定即取原实例。否则执行原审批权限、模板创建、席位和事件写入，并在同一连接同一事务把实例 ID、实际版本三元组及创建状态写回 attempt。任何一半失败整体回滚。T2 将该轮标为已绑定，终态的业务放行统一交由 T3。调用方超时只按 attemptId 查询或重试同一 T2。外部不可传实例 ID、orgId 或绑定键，保留原 `business_key/external_approval_id` 语义。若 T2 已提交但 DTO 读取/HTTP 返回失败，查询能恢复原绑定。租约过期只移交执行同一命令的权利。[实例创建与 org 派生](../../../packages/core-backend/src/services/ApprovalProductService.ts#L8732) · [索引定义](../../../packages/core-backend/src/db/migrations/zzzz20260404100000_extend_approval_tables_for_bridge.ts#L75) · [创建后 DTO 读](../../../packages/core-backend/src/services/ApprovalProductService.ts#L9045)

核对审批创建事务中由申请人的有效组织成员关系推出的 `approval_instances.org_id` 与已注册项目 target 的 `tenant_id` 一致。沿用当前「恰好一个有效组织」规则，多组织、组织不一致、无成员关系均关闭本次送审并给出可处理的原因。不猜测请求头、默认租户或模板所属组织。模板在选择时须已发布且本人可见。T2 通过原创建边界校验已冻结的版本及发布定义。选择后发生重发版或归档时，本轮进入「配置待核对」，回显变化，由 A 确认新尝试。已建实例继续按原发布图执行。新轮锁定当时经确认的版本，通知文案和收件策略也随尝试冻结。[组织派生](../../../packages/core-backend/src/services/approval-instance-org-derivation.ts#L65) · [模板提交边界](../../../packages/core-backend/src/services/ApprovalProductService.ts#L14335)

## 3. 决定如何改变行写权

本节适用于客户选用的强制放行。放行依据包括本轮绑定实例、冻结模板中指定的人工审批节点，以及该节点已提交且仍有效的人工批准记录。纯抄送和办理完成也会进入 `approved` 终态，办理完成事件的 action 也可能是 `approve`。仅按终态或事件 action 放行会混淆业务要求。验收应包含纯抄送、仅办理后抄送、跳过指定审批节点三个零放行反例。

| 输入和轮次状态 | 备料状态、通知和允许的操作 |
|---|---|
| A 提交，creating / pending | 当前受审集合冻结。审批人可查看受权清单、通过当前席位处理审批。申请人可按模板政策申请撤销。办理人员不能保存、skip、完成、撤回单行或普通删除。门户中显示「待审批」，B/C 还没有可办任务。 |
| approved，仍属当前轮次，复核通过 | T3 写审批事实及关卡放行，审计、行/步版本、下游待办和每个收件人的通知意图在一个业务事务提交。审批终结模式在此关闭关卡。批准后通知模式开 B，B 仅能在办理专用入口写其列。保存时用本次实时 recordVersion。其余七行不变。 |
| approved，但审定字段、父件/生效日期或活动身份已变 | 分开显示「审批已批准」与「物料待核对」。整批暂缓全部放行，逐行按已选策略暂缓受影响范围。A 核对、更正并发起新轮。原审批结果留存。只有审批相关证据发生变化才触发此处。同一行后续 B 保存自己获准的办理字段会增加 recordVersion，不应使本轮批准永久失效。 |
| rejected | 本轮终结，写退回和来源记录，站内提示 A。整批退回全部受审行。逐行退回该行，其余依上表策略。仅向本轮授权的申请/更正岗位开放规定列，须记录原因，B/C 不可借旧消息填写。 |
| revoked / cancelled | 使用审批中心允许的撤销/取消动作，以实例的真实终态关闭本轮。请求发出至终态确认期间仍冻结。退给 A 核对，可关闭业务清单或更正后重提。对运行中整批挑一行撤回须先终结该轮，再按新的明确清单送审。模板节点「退回上一步」若实例仍 pending，等待新的席位。只以真实终态判定退回放行。 |
| 同清单更正后重提 | 新 attemptNo、新审批实例、新证据摘要及新通知键，旧实例/卡片仅供历史。相同清单直接引用原 batch 和 items。增删行须在前一轮终结后显式生成有来源的新清单，原清单留在审计中。若要把原活动行转入新清单，在同一事务校验其无下游办理、登记撤回和重新占用，已办理/作废行不得用此途径重占。 |
| 下游已开放并保存、skip、完成 | 每步每行有结果或「本步无需填写」才算就绪，skip 不要求理由、不清空业务值，只对本岗位有效。已交接而尚无人办理的行允许有权人撤回。有人保存或 skip 后只许带原因更正/作废并通知受影响岗位，旧入口保留历史。同批其余合法行继续办理。审批过的关键事实发生更正时进入重新核对与重审，已发生的下游办理保留并标示影响。 |

**在服务端收紧写入口。** 复用办理事务的 sheet 活性锁、批次锁、按 recordId 稳定顺序锁行、item/batch expectedVersion、field ACL、列白名单与 RecordWriteService。审批相关原数据由明确的更正动作写，审批结果处理器只写领域状态。现有 DB 守卫拦截受管记录的普通修改/删除，对 PLM 系统字段和计算字段有区分。受控新清单增加关卡检查，覆盖网格 patch、批量/填充、人工行删除、自动化写回及旧单行送审。旧单行 creating/pending/approved 已被交接路由视为冲突。反方向须在旧入口的占位 INSERT 与 R87 创建/送审事务用同一 sheet/record 锁或数据库占位守卫。检查和写入要在同一事务，双向交叉比赛只允许一条路径成功。不要把 R87 批准复制到旧单行 submission 表，否则现有 `record.approval` 会连已批准的办理专用入口也封住。[DB 守卫](../../../packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts#L46) · [单行冲突与专用写](../../../packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L178)

**谁能看这三行。** 打开旧通知、审批中心、手机卡、明细和历史时均重查正式项目、租户成员、表/行/字段 ACL、流程参与关系。审批席位确需查看审核字段时，通过实例绑定和 `canReadApprovalInstance` 进入只读的「本次物料」投影，叠加项目、逐行可读及字段可见权限，不能给一个席位整个表的办理权。需要所有行才能决定的整批若有任何一行/必审列不可读，返回笼统「清单权限或内容已变化」，不回显被拒行 ID、名称、旧值或隐藏列。审批表单、列表、导出、自动化日志与卡片只带最少的编号/入口，原始材料值按当下权限在专用详情读取。展示「送审时证据」时也要按当前字段 ACL 投影，和「现在的值」分栏标注，用同一摘要检查两者差异。D 的审批席位只增加该实例上的审批能力，B 的业务列仍按 B 的权限办理。

在产品动作的共同事务边界上对具名 R87 实例再验决定人的活动席位、`approvals:act`、实例归属、完整受审可读性及关卡有效性，使中心普通动作、兼容动作和卡片动作得到同一结论。复用产品的专用卡包装器校验签名、登录人、delivery、实例、node、entryEpoch 和席位。旧卡不可代理新席位。办理人须另有 `stock-prep:operate`、本步骤 roster、实时行写权和可写列。批准不授予项目成员资格。调岗/转签、撤销成员或隐藏审批关键字段后拒绝旧授权，清单显示受影响步骤待重新指派。项目封存则停止业务读写与尚未发送的通知，后到结果仅保留核对依据。[实例可读性](../../../packages/core-backend/src/services/approval-instance-readability.ts#L214) · [办理授权](../../../packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L96) · [卡动作路由](../../../packages/core-backend/src/routes/approvals.ts#L4193) · [封存事务](../../../packages/core-backend/src/services/stock-preparation-project-delete-sheet-writes.ts#L78)

## 4. 事件、恢复、通知回执

1. **按实例收结果。** T3 接四种真实终态，以 instanceId 反查唯一 attempt，取已绑定的租户、project、sheet、关卡、模板三元组与当前轮次，再读实例的 org、状态和版本。消息本身没有租户或受审 recordIds。采用带锁比较更新，当前 attempt 才能放行。已消费的同一 `(instanceId,toVersion,outcome)` 无副作用。晚到的上一轮、旧版本及矛盾终态分别留痕、忽略或待查。普通审批、PLM、陌生实例均没有同一业务绑定。自动批准可在创建时产生终态。T2 的绑定和审批事件同事务提交，T2 返回后和重启扫描都可按 instanceId 再读。处于 creating 而本地命令尚未完成时保留待处理位，不凭一次空查询丢结果。
2. **让启动和掉线可恢复。** `AUTOMATION_DURABLE_DELIVERY_ENABLED=true` 时沿用审批事务内 outbox，为四种终态增加版本化的 R87 consumer 并保留旧 manifest/handler。关闭时使用提交后的 eventBus 唤醒同一 T3。两种模式都由后台分页扫描待创建命令、已绑定待审或待应用的尝试及待发效果。按稳定业务键查权威实例，按原键重做本地事务。即时完成、结果早于客户端返回、事件漏发、两个 worker、断电均可收敛。后台 claim 加有截止时间的租约和递增 fence，所有结算比对 fence。确定授权/模板错误进入有原因的待核对，短暂 DB 错误退避重试，超过上限提供按原键恢复入口。状态更新、通知意图及审计同事务。消息发送和最终回执在提交后另事务运行。[源事件事务](../../../packages/core-backend/src/services/ApprovalProductService.ts#L8970) · [现有 manifest](../../../packages/core-backend/src/multitable/automation-routing-manifest.ts#L141) · [桥续跑租约](../../../packages/core-backend/src/multitable/automation-approval-bridge-service.ts#L442)
3. **避免模板全库广播。** R87 试点用专用已发布模板及由策略登记的规则 ID，禁止通用页面或 `start_approval` 独立发起同一专用模板。对已登记模板，在 `handleApprovalTaskCreatedTrigger/handleApprovalCompletionTrigger` 选择并执行动作前强制服务端连接 attempt、实例 org、活动注册表 target、sheet、规则 ID、用途/版本。仅本 scope 且授权的启用规则可执行。绑定/映射查询暂时失败须重试，不降级成通用模板广播。非 R87 模板保留原分发。规则保存时、触发时再验规则创建者的审批读权、模板可见性、收件人有效成员关系及目标表权限。针对专用实例单独约束待办镜像、webhook 等外发消费者，外发用途由显式策略选定，默认不重复推同一审批任务。另保留审批中心正常的内部计数和平台待办。[模板规则分发](../../../packages/core-backend/src/multitable/automation-service.ts#L5225) · [可选钉钉待办镜像](../../../packages/core-backend/src/services/dingtalk-todo-mirror-service.ts)
4. **三个通知目的各有一个产生者。** 「请审批」由作用域匹配的 `approval.task_created → send_dingtalk_approval_card` 负责，一名实际 user 席位一张卡。规则无法指定别的收件人。首演用确定的 user 席位。纯角色席位现有 v1 无该事件，走中心待办。真实发送前按本次租户锁定唯一有效钉钉身份/集成，不能只取用户最近的另一个企业绑定。「审批结果」由 S4 新增的受控领域适配处理。现有 `send_notification` 从规则静态 `config.userIds` 取收件人，53 项通用验收只能证明所配置的人收到。R87 适配收到 `approval.completed` 后按可信实例找到 attempt，取已绑定的 `attempt.requester`（A1 或 A2），禁止从请求正文、事件快照、规则作者或静态名单取代该人。发给该人的消息模板区分批准、驳回修改和撤销，涉及漂移时表述为「审批已批准，物料待核对」。适配再次检查申请人活动租户成员关系、当前表/实例读取资格以及站内 sink 的 recipient 规则。用同一事务 queryFn 调用现有 `insertRecordSubscriptionNotifications` 并写效果收据，随后才发 realtime 提示，提示失败仅重读站内收据。普通规则继续按 admin 配置的静态 userIds 运行。[普通动作与收件人校验](../../../packages/core-backend/src/multitable/automation-executor.ts#L5759) · [站内通知写入点](../../../packages/core-backend/src/multitable/automation-executor.ts#L5797)「打开本次物料」由备料放行/步骤推进事务产生，仅通知本次下游岗位，深链使用正式 sheet、view 和 `stockPrepHandoff=batchId`。自动化不得并发再发同一办理消息，审批中心计数不会代替 B 的业务通知。[交接发送](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L318) · [钉钉卡执行器](../../../packages/core-backend/src/multitable/automation-executor.ts#L6128)
5. **把重复事件折叠到同一效果。** 审批卡业务键为租户、实例、节点、entryEpoch、收件人、用途和渠道。结果提示为租户、attempt、终态版本、收件人、用途和渠道。办理提醒为租户、batch、关卡/办理分支、开放轮次、收件人和渠道。给每类效果建唯一索引，记录所用文案/规则版本、是否发送及固定原因。模板版本记录在载荷，事后改文案或换规则 ID 不能改变逻辑效果键。站内通知插入与效果已落库标记同事务。外部消息先认领再发送。事件重读/重放即使越过通用 automation event-fire 保留期，仍依领域键查原收据。新入席 epoch、新尝试和明确新一轮办理可以各有自己的通知。
6. **补足关旗和不确定送达。** T3 同事务写预期站内结果及办理提醒键。受控规则读到已应用的业务状态才投结果，早到则延迟。扫描器将缺失的站内效果交回同一个受控自动化动作，已消费的 automation event-fire 记录不能把实际未落库的结果当作成功。待审扫描只为实例仍活跃的 user 席位按原 node/epoch 重建漏掉的卡意图，转签后旧人不再收卡。发送前复查租户成员与活动席位/办理步骤，已过时的 pending 意图结为 superseded。现有行通知以 operationId/recipient 认领，pending 可恢复，超时 sending 按 failed 展示且不会自动再发。新回执把明确失败、未配置、尚未尝试和「可能已送达」分开。发生外发超时或发送成功后断电，只核对回执，不盲重发。可在中心/工作台继续办理。人手重发须有权、留痕并作为单独明确的操作，传输仅能证明平台受理，不能证明本人已读。[行通知恢复](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L373) · [卡片交付账本](../../../packages/core-backend/src/integrations/dingtalk/approval-card-deliveries.ts#L194)
7. **并发时以提交顺序裁定。** 业务路径统一锁序为正式 sheet、batch、attempt、按 ID 的原记录，再申请实例锁。审批产品动作原先先锁实例，对 R87 在进入该既有锁之前取相同业务锁，并在实例锁内复读对应关系。两端不得持业务连接锁再跨连接调用 create/dispatch。旧单行占位也在取得相同行锁后的下一条 SQL 重读冲突状态。等待锁之前拍的快照不能做插入判断。两人决定、A 撤销与批准、A 撤回与 B 保存、B 完成与 C 旧页面提交，只允许第一笔合法决定/版本生效。上游批次确认与送审/放行涉及父件日期时，在相同项目写边界重读已提交批次修订或锁其相关祖先。预览批次始终不能改变既有送审。封存项目、撤权或席位变化也须在动作提交和效果发送前重查。[共同决定事务](../../../packages/core-backend/src/services/ApprovalProductService.ts#L11815) · [直属日期与待核对](../../../packages/core-backend/src/multitable/stock-preparation-effective-demand-dates.ts#L118) · [授权项目树投影](../../../packages/core-backend/src/multitable/stock-preparation-date-projection.ts#L41)

## 5. 切片、实施模型与工作量

优先按现有审批中心完成「办理 → 抄送」，客户需要审批时在模板中增加审批节点。以下估算以熟悉本仓库的实施者、可用的独立测试库和同日评审为前提。人日表示工作量，部署和现场窗口另计。

| 按复用路径交付 | 工作与验收 | 开发工作量 |
|---|---|---|
| 审批中心办理入口 | 复用办理接口，接详情页的提交、常用表单字段、权限和错误反馈。用普通账号验证提交后进入抄送或下一节点。当前已完成本地实现，文本、数值、日期和选择类字段为本次界面范围。明细子表编辑另验。 | 0.5–1.5 人日 |
| 已有流程配置 | 配置办理人、抄送人和可选审批节点。业务表按已有表单或状态事件发起，验证一条申请的记录、结果和实际收件人。 | 环境就绪时 1–2 小时，新建配置与多账号演示可预留半日 |
| R87 按批准清单一次确认交接 | 从原申请的提交快照读取三行，复用现有交接事务和深链。验证双击找回同批次、关联变化、权限变化和普通账号读回。 | 1.5–3 人日，独立选用 |
| R87 完结后进入中心知会 | 将实际批次完成接到独立知会模板，按原完成操作去重并支持重试，核对收件人和终态。 | 1–2 人日，独立选用 |

先完成办理入口并演示配置，再按客户实际需要选择 R87 的两项衔接。办理与审批共用现有中心、实例、节点、历史和通知逻辑。下表的 S1–S5 估算适用于客户另外选定的完整强制放行范围。

估算基于一名熟悉仓库的工程师、已有合成租户、PostgreSQL、三名办理账号及一名负责人。开发含有针对性的回归和修复，验收含独立复核、真实数据库和浏览器走查。人日是工作量，部署/本人到场等待不计入。模型为执行建议，方案由 GPT-6.2-Astra / ultra 拟定，各实现交给独立 Codex 复核。

| 顺序及依赖 | 可交付增量 | 推荐实现 / 审阅 | 开发人日 | 验收人日 |
|---|---|---|---:|---:|
| S1 | 建 10 行夹具、A/B/C/负责人和第二租户。复跑纯通知、skip、撤回/作废，录入作用域、策略和模板版本，默认关新模式。 | GPT-6.2-Sol high / Codex high | 1–1.5 | 0.5 |
| S2，依赖 S1 | 领域迁移、唯一键与权威创建/绑定、旧单行互斥、纯通知兼容。回归终态早到、提交后读失败、多租户、模板更新。 | GPT-6.2-Astra ultra / Codex xhigh | 3–4 | 1–1.5 |
| S3，依赖 S2 | T3 状态机、提交摘要、批准/驳回/撤销/重提，审批中心行详情、实时授权和办理专用写，支持只交 B / 串行。 | GPT-6.2-Astra xhigh / Codex xhigh | 3–4 | 1–1.5 |
| S4，依赖 S2/S3 契约 | 受控自动化规则、审批卡、按 attempt.requester 发结果的适配与唯一收据，办理提醒、outbox/关旗恢复，封存及 A1/A2 错账号检查。 | GPT-6.2-Astra xhigh / Codex xhigh | 2.5–3.5 | 1–1.5 |
| S5，依赖 S3/S4 | 合成数据在 local、staging 由不同账号走全链，覆盖旧方式、故障注入、证据和回退演练。 | GPT-6.2-Sol high / Codex xhigh | 1–1.5 | 1–1.5 |
| 后续可选 S6 | 逐行审批和「齐备/部分放行」、只重提退回行、按 scope 恢复部分失败、限制并发建实例并测试消息合并策略。 | GPT-6.2-Astra ultra / Codex xhigh | +3–5 | +1–2 |
| 后续可选 S7 | B/C 并行独立步骤、各自清单、skip、汇合、重放及列冲突。两条分支各自认领和恢复。可在已选整批策略下单独实现。 | GPT-6.2-Astra xhigh / Codex high | +2–3 | +1 |

**S6/S7 并发预算与部分失败。** S6 一次接受最多 200 条唯一记录，建议合成演示每清单至多 4 个并行建实例事务，并给每租户设可调整的总在途上限（演示值 4）。这些是技术限速值，业务策略另选。T1 原子保存全部 scope 意图，由数据库队列、租约与 fence 分配多 worker 容量。第 5 个起排队并显示进度，禁止浏览器对 200 行同时提交。若 3 项已创建而第 4 项超时，只重取第 4 项的业务键/绑定，其余已建实例不另起轮。授权、模板等确定失败按 scope 待核对。对已建实例仅重试读取和应用结果。只有经办人明确重提才新开 attemptNo。S7 只开放配置的 B、C 两个办理分支，各分支按原 scope 键重试未完成动作，B 已完成时 C 的失败不得重开 B，汇合使用一次性状态比较更新。

**R87 完整自动放行的 S1–S5 共 10.5–14.5 开发人日、4.5–6.5 验收人日。** 此估算在客户选定完整自动放行后适用。两项可选能力若均选，再加 5–8 开发人日与 2–3 验收人日。ZIP 第九节的 1 日演示、2–3 日现场排期对应人工行录入、过滤及填充，不可直接套用到审批接线。回退按业务启用范围操作，停止新发送/送审，继续按原尝试核对已生效实例与在途命令，旧清单纯通知继续可办，审计与已生成的历史保留。清单及尝试已有历史时禁止用降级删表回退。[现有迁移降级保护](../../../packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts#L82)

## 6. Local 和 staging 验收剧本

本地使用带迁移的可丢弃 PostgreSQL、Web 真实入口和独立浏览器会话。准备两个租户、主项目 10 行、另一项目同料号行、两个父件下相同物料号的 3/9、A/B/C 及审批人 D。另设与 A1 同职责的第二位发起人 A2。为 B/C 配置互异可写列，D 只有所需审批/数据读权。每条独立验收用全新项目清单或数据副本，避免已完成/作废记录的既有占用干扰重跑。本地钉钉使用留有收据的模拟传输，站内通知使用真实数据库。staging 记录运行前后端构建 SHA、迁移、模板三元组、流程策略、交付开关和账号角色，运行同一脚本，只使用合成项目。本人真实钉钉另项确认。未经真实发送授权时，staging 用测试传输核对目的地、模板和去重。

| 场景 | 操作 | 可核对的通过条件 |
|---|---|---|
| 1. 基线纯通知 | A 勾 1、3、8 发给 B，刷新并改变筛选。B 从清单链接打开，保存 1/3，先尝试完成，再对 8 勾「本步无需填写」后完成。C 处理自己的 8。 | B 起初仅收一条，三行 ID 和顺序固定，其他七行没有任务。首次完成返回待处理，C 无通知。再次完成 C 获一条，C 的 8 仍待办，原业务值保留。 |
| 2. 整批批准 | A 勾同样三行送审，双击并模拟响应丢失。D 打开中心待办与物料链接，B 在待审期间尝试保存、跳过、删除。D 批准。B 保存其列、重新打开页面，再保存第二行。 | 只有一个 attempt、一个 platform 实例、一个席位卡意图，B 在批准前不能写。批准后只有本轮三行放行，B 收一个办理提醒，A 有一条批准站内回执。B 正常多次保存且对 C 的列无权。 |
| 3. 驳回、撤销、重提 | 在另一清单 D 驳回并写理由。A 从站内提示更正一项，提交第二轮。再对允许撤销的待审清单由 A 在中心撤销，同时 D 尝试批准。重放第一轮旧事件、旧卡。 | 驳回回执和不同文案发给 A，B/C 没有办理任务。重提的新实例链接保持同样范围、引用旧轮，旧审批记录可查。竞态只认一个合法终态。撤销成功时无下游写权/通知。 |
| 3a. 同模板不同发起人 | A1、A2 分别在同一表上用不同的三行、同一模板送审。D 批准 A1 的清单，驳回 A2 的清单，交换结果再跑一组。并发重放各自事件，另撤销一人的租户成员关系。 | 第一组 A1 仅一条批准回执，A2 仅一条驳回回执。第二组仍各收本轮结果。收据用户、文案、instance/attempt、租户/表逐一相符。其他申请人、规则作者及静态配置用户均无额外回执。成员资格丧失后显示未发送原因，不改投别人。 |
| 4. 访问和内容变化 | B 失去第 3 行读取或可写列，D 失去一个必要字段、转签给另一负责人。第二租户放同 templateId 规则。让 PLM 合成新批次使第 3 行失效。另一轮只改不相关字段。 | 旧链接、中心与卡均不能越权，拒绝包中不带隐藏信息。跨租户规则运行及发送数为零。原清单中 3 标为待核对，9 不替补。相关摘要漂移暂缓，非关键字段不会令已批准清单无法办理。 |
| 5. 并发/恢复和回执 | 分别在 T1 后、T2 commit 后 DTO 前、T3 前后、送出后回执前终止进程，启动两个 worker。测试 auto-approve、终态早到、重放、durable 开/关、成员移除、项目封存、文案/模板更新。 | 每个业务键一实例、一终态事实、每种应发用途最多一条已确认收据。未知外发结果有可核对状态，没有自动再发。关旗丢事件仍由权威扫描收敛。已封项目无新放行/发信，模板版本变化需显式确认。 |
| 6. 旧路径、撤回和作废 | 两方向并发运行旧单行提交与 R87 交接。A 撤回 8 时 B 同时保存/skip。有办理记录后申请作废并打开旧清单。批准前通过通用网格、旧动作、卡、自动化尝试绕过。 | 冲突时只一条路径成功。先保存者结果留存，旧版本撤回失败。已作废留原因/历史，同批余行可办。普通删除与未授权写被拒。旧项目接力和不使用专用模板的单行送审仍能独立按原流程运行。 |
| 7. 客户选项扩展 | S6 若实施，三行中各做批准、驳回、pending，只重提被驳回的行。分别配置齐备/部分放行。S7 若实施，同时发 B/C，各自 skip 一行、并发完成。再以 10 行、两个 worker、4 个并行槽做逐行压力彩排，模拟其中一行建成后响应丢失、另一行暂时失败。令并行 B 已完成、C 保存暂时失败。 | 每行显示自己当前轮次和放行情况，齐备策略不提前通知。观测同租户创建在途峰值 ≤4。只按失败 scope 原键重试，最终 10 个 scope 各一个 instanceId 和各自收据，已建实例及已完成 B 的审计/通知不增加。B/C 最多两个独立在办分支，分别保存并仅汇合一次。未实施选项不显示为可用。 |

现有测试可在工作区执行如下命令作为开工基线。应确认 `DATABASE_URL` 指向已迁移的合成数据库，记录实际执行的 suites/tests 数量。无数据库时部分真实 DB 套件会 skip。S2–S5 还须新增跨域整链测试和真实页面操作，下面的通用套件单独通过仅证明各组件。

```sh
pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \
  tests/integration/stock-preparation-row-handoffs.db.test.ts \
  tests/integration/multitable-record-approval-realdb.test.ts \
  tests/integration/multitable-automation-start-approval-http.test.ts \
  tests/integration/automation-approval-task-created-trigger.test.ts \
  tests/integration/automation-approval-completed-trigger.test.ts \
  tests/integration/approval-card-delivery-wrapper.db.test.ts
```

验收单按场景记录稳定的合成记录位置、轮次/实例/模板版本、可办行数量、只读和可写操作、受控规则执行数、每用途收件人与回执数及失败原因。审批中心页面、备料清单、自动化历史与数据库收据应能按同一实例/轮次关联。截图隐藏企业身份、入口签名、业务原值及凭据。

**现场分开签收。** 本人钉钉项由各自账号在已批准的测试窗口核实实际企业绑定、真实审批卡、办理消息、点击后的身份和列权限，回执分「模拟通过」「平台受理」「本人打开」。PLM 实批项另取真实第二批→第三批的已授权样本，对照旧/新出现身份、父件、人工值、需求日期及清单失效行为。若客户选 PLM 来源审批，再按 PLM 适配器和授权窗口另验真实决定。平台合成审批、本人钉钉签收和真实 PLM 批次/审批各自记录构建与结论。真实样本或本人账号未验证时记「待现场复测」。

## 7. 配置一张交接申请表，批准后人工交接

已有多维表把关联目标保存为多个 recordId。已有记录送审能把**一条申请记录**送入审批中心，并在终态写一条发给 `submitted_by` 的站内通知。两者组合后，一份有三条物料的申请只需负责人决定一次。直接选择「记录送审」作为唯一发起方式即可。此路径已自带动态申请人回执，无需再配置 `start_approval` 或 `approval.completed → send_notification`。普通自动化的静态 `userIds` 不能自动识别本次申请人。[关联字段写入](../../../packages/core-backend/src/multitable/record-service.ts#L841) · [原生申请人回执](../../../packages/core-backend/src/multitable/record-approval-submission-service.ts#L1071)

**最小配置。** 在同一合成 base 新建「交接申请」表，建两列「申请编号」和「本次物料」。后者选关联记录、目标为本项目备料表，允许关联多条。发布一张简单审批模板，由固定负责人 D 审批，表单用文本/长文本保存「申请编号、送审时物料清单、申请记录入口」。A 有该表记录送审及审批发起权限，D 有审批权限和相应物料读权，A/B 在备料表有原有发起/办理权限。逐项核对三条物料时使用授权账号。普通多维表的关联列支持多选，审批表单的 record-link 只接受单条 ID，且现有记录送审对话框会拒绝含此复杂字段的模板。因此把关联列配在申请表，模板保留简单文本。[多选字段设置](../../../apps/web/src/multitable/components/MetaFieldManager.vue#L274) · [送审对话框支持的字段](../../../apps/web/src/multitable/components/MetaRecordApprovalSubmitDialog.vue#L23)

| 由谁操作 | 使用现有入口 | 到这一步可看到什么 |
|---|---|---|
| A 录入并送审 | 在一条申请记录的「本次物料」关联列选择 1、3、8。打开申请详情，复制记录链接。在该详情的审批面板选择模板，在摘要中**人工录入**三条可区分的业务明细标识和申请编号，可同时粘贴刚复制的链接，然后提交一次。 | 申请关联列显示三个目标。审批表单快照保存 A 输入的摘要。单有数据库记录快照不会把关联列自动填进审批表单。只填料号会混淆同料号的不同出现位置，应选能分辨同项目两条明细的标识。[复制申请入口](../../../apps/web/src/multitable/views/MultitableWorkbench.vue#L4318) |
| D 核对并决定 | 从审批中心「待我处理」打开该申请，看送审摘要。需核对当前材料时打开申请记录链接（文本不能点击时复制打开），在关联列分别点击三个物料，按各自权限加载只读详情。核对有疑问时驳回。 | 一份申请对应一个审批实例和一个负责人席位。三个关联项可逐条查看，原有工作台不会自动打开「审批中的本次三行办理」页面。[关联项只读入口](../../../apps/web/src/multitable/components/cells/MetaCellRenderer.vue#L84) · [目标记录可读检查](../../../packages/core-backend/src/routes/univer-meta.ts#L20186) |
| A 收结果并确认 | 批准时本次申请人收到「记录送审已通过」，驳回时收到「记录送审已驳回」。A 从申请记录的审批历史点申请编号，打开对应实例，核对当时填写的摘要，再与现有三个关联项及实际物料比对。编号无法对应、原料失效、关联变过或摘要错漏时，停下核对，必要时更正、重新送审。 | 记录送审在 DB 的 `record_snapshot` 固定了提交时申请记录字段和有序关联 ID。后续改变实时关联不会改掉该快照。普通审批历史 API 只回实例 ID、状态、版本与 drift，**不会把这份原始三行快照直接交给网页**。审批中心能看到送审时的人工摘要。工作台关联列显示当前值。摘要与关联由人核对一致。提交快照没有冻结三条目标物料的全部业务值。[送审时快照](../../../packages/core-backend/src/routes/multitable-record-approvals.ts#L152) · [对外 drift 投影](../../../packages/core-backend/src/multitable/record-approval-submission-service.ts#L891) · [申请编号链接](../../../apps/web/src/multitable/components/MetaRecordApprovalPanel.vue#L132) |
| A 批准后点交接，B 办理 | A 回到原项目备料表，按核对过的三个标识**重新勾选**，确认数量和每行归属后，点击「交接选中行」，在清单确认框点「确认发起交接」。B 从工作台交接列表打开已交清单，若本人钉钉通道已启用，按现场回执验其实际送达。驳回时 A 返回申请更正，不发交接。 | 正式手动发起后，行清单固定原 recordIds 和顺序，B 能按其可写列办理。审批本身不会调用交接接口，也不会阻止有权限的 A 提早发交接或错选四行。该人工核对是此配置与强制自动放行的业务区别。[现有交接按钮](../../../apps/web/src/multitable/components/StockPrepRowHandoffs.vue#L145) · [清单与通知落库](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L157) |

**本机合成验收记录。** 搭建一个有 10 条物料的受管项目表和一张交接申请表，用同一模板做两次独立送审。生产路由完成多记录关联录入、申请送审和审批决定，生产事件订阅把终态结果写回站内通知。本次使用测试会话/测试令牌和独立 PostgreSQL，未使用客户或钉钉数据。

| 真实 API/DB 所观察到的行为 | 回执 |
|---|---|
| 批准 | 第一个申请人提交含 3 条关联的申请，主管在中心动作 API 批准。一次正常提交得到一个实例，同一在途申请重复提交返回 409。第一个申请人收到一条批准站内回执。批准后交接项仍为零。A 明确调用已有交接接口，才产生一份三行清单，B 实际读回原三行并获准办理。 |
| 驳回与关联变化 | 第二个申请人提交另一组三条关联。待审时把实时关联改为一条，数据库的送审快照仍为原三条。主管驳回，站内回执只记在第二个申请人名下。该组没有交给 B。 |
| 通知渠道 | 审批回执为真实站内通知行。手动交接后 B 的办理任务可在工作台读取，页面返回 `notification.status=not_configured`。真实企业账号和手机送达留待现场确认。 |

**少抄一次清单。** 在申请表网格聚焦「本次物料」单元格，用系统复制快捷键复制，再粘贴到送审摘要。在本次 Chromium 实测中，粘贴结果是送审时所选的三个内部记录 ID，顺序与关联列一致。网格显示的组件名称未随 ID 复制。可补上负责人能辨认的明细名称或图号，并提供申请记录链接供核对。批准后的交接仍须回备料表勾选。

**隔离 staging 浏览器验收。** 在 `9740dfe31197` 构建上，用普通账号走通 7 项检查。申请人与备料表在同一 Base 的配置下，A 从 10 行中选 3 行，经记录详情送审一次。D 在审批中心批准，A 收到一条站内回执。A 在备料表重新勾选原三行并确认交接，B 读回相同的三行。跨 Base 配置需另有目标 Base 读取权限，试验中的普通申请人只有目标表读权，关联选择器返回 403。选择器显示第一列可读文本，在合成项目中把组件名称排在项目号之前，10 个选项才各有可区分的名称。现场配置时，应选择能分辨具体物料明细的显示列。钉钉通道在该实例为 `not_configured`。

重跑时将 `DATABASE_URL` 指向已迁移的、可用于测试的本地 PostgreSQL，从仓库根目录运行下列命令。应看到两个场景各执行一次。无数据库导致的 skip 不能记通过。[联测文件](../../../packages/core-backend/tests/integration/stock-preparation-request-record-approval.db.test.ts)

```sh
pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \
  tests/integration/stock-preparation-request-record-approval.db.test.ts
```

**实际排期。** 表、模板、账号权限和可用环境已就绪时，按上述配置演示预计 1–2 小时，置信度高。新建表模板并安排多账号走查可先预留半个工作日，环境窗口单计。若操作者主要负担只是「照着批准摘要重选三行」，下一项可以先做一个受权的“按本次批准清单发起交接”按钮，由 A 最终确认。服务端按已批准 submission 和提交快照取实际 IDs，再验活动项目、权限、摘要差异并将 submission 唯一绑定已有 batch。该按钮只消除重新选择，仍由 A 明确发起。只有必须无人点按或批准前各入口均有强制写禁令，才需要第 8 节的完整业务关口。

## 8. 如需强制自动放行，先做三行一单

审批中心已能建单、分配席位、批准和驳回。第 5 节 10.5–14.5 个开发人日覆盖五个切片，还包含业务清单放行、钉钉与自动化接线、恢复、多账号和 staging 回归。客户明确要求系统强制控制批准前后的办理权限时，先交付一个 R87 关口。**A 选三行，一次送 D，D 批准才允许 B 在本次办理入口填写。** 该关口一旦验通，沿用现有串行完成流程继续交 C。驳回示例用同样形状的另一清单。合成测试采用此配置，客户的生产配置另定。

| 见到结果的时间 | 交付物与现场可观察的证据 | 估算条件与置信度 |
|---|---|---|
| 已有单行审批，可当天演示 | 在已有合成表上选一条记录、选已发布模板，在审批中心分别演示批准/驳回，回原记录查申请历史。若顺带展示自动化发起，在另一条记录用现有规则，核对一个实例和一条静态配置收件人的回执。第 7 节已验证一条申请关联三行并人工交接；自动绑定和强制放行由下一项验收。 | 账号、模板、已迁移 DB 和可用 Web 均已就绪时，准备及演示约 **1–2 小时**，置信度高。当前环境需重建时，先计环境恢复时间。 |
| R87 三行一单，首次可用 | 10 选 3 只生成一份 batch、一个当轮 attempt、一个平台审批实例。D 看到原三行，B 在批准前无法保存，批准后可保存，模拟收件箱有一条「打开本次物料」。驳回不发 B，原审批记录可查。 | 以两名熟悉仓库的实施者、可并行的独立验收者、同日评审、已配置 DB/构建为前提。从开工到本地整链首次通过预计 **2–3 个工作日**，置信度中等。已有授权的 staging 窗口和合成租户就绪时，再用 **0.5–1 个工作日** 核对同一构建。创建事务锁、旧入口互斥或权限反例失败时，2–3 日只作为进展检查点。 |
| S1–S5 生产收口 | 在上项同一代码上补完两种 durable 模式、自定义受控结果规则、动态申请人回执、卡片与真实集成隔离、撤销重提、封存和完整故障矩阵。达到第 6 节全链验收条件后可交付候选，现场本人/实批另签收。 | 原人日不变。相同团队和窗口假设下，从开工到完整候选预计 **7–10 个工作日**，置信度中低。该区间含上项开发与测试，不能再累加 2–3 日。单人串行实施时按第 5 节原工作量安排。S6/S7 只在客户选用后排入。 |

### 首个三行切片只接四个点

1. **清单和申请。** 复用现有 `stock_prep_row_handoffs/items`、原 position 和客户端 operationId。服务端创建一种独立的申请记录 attempt，外键指向 batch，不再另造一张可由用户编辑的申请汇总表。冻结当轮审核字段、版本和有序成员，给 batch 的本轮标识建唯一约束。选择门控模式时，创建事务写申请意图、行保护和审计，暂缓原来会直接排给 B 的通知。[已有创建分支](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L157)
2. **一个能找回原实例的业务命令。** 复用已发布模板、审批中心建单和动作。按 attemptId 锁定，在审批产品创建事务中写绑定，只有本轮尚无绑定时才创建。一旦 HTTP 丢响应，重试同一个命令能查回原实例。申请页上出现三个记录号、以第一行代表整批、前端冻结 ID 数组或逐条调单行审批，只能帮助展示，无法提供相同行占用、权限、原子绑定和下游放行语义。[单行提交与绑定](../../../packages/core-backend/src/multitable/record-approval-submission-service.ts#L440) · [产品创建事务](../../../packages/core-backend/src/services/ApprovalProductService.ts#L8732)
3. **审批中心的只读清单和办理门。** 中心详情只加一个链接，按 instance→attempt→batch 实时验证租户、席位、活动项目、三行及审核列权限。共用决定事务中复验权限和审核字段摘要，普通网格/删除、旧单行送审及办理入口不能绕过。保留现有 step/行版本、列白名单和业务审计。首演只装一个模板和 A 前置关口。逐行决策、并行岗位和任意关口配置可后续增加。[所选行权限与锁](../../../packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L418) · [共同决定边界](../../../packages/core-backend/src/services/ApprovalProductService.ts#L11815)
4. **一个结果处理器和现有通知。** 小批后台扫描未绑定的 creating 和已绑定的待审 attempt。前者重试同一建单命令，后者按 instance PK 读已提交终态，按本轮业务键比较更新。批准时在同一业务事务开放 B、记审计、排现有行通知，提交后投递。驳回时关闭本轮、B 无写权。已有事件可唤醒同一个处理器以缩短等待，无人刷新也必须恢复。查询详情继续只读。首演在隔离的合成环境使用模拟传输，审批中心显示申请人真实结果，无需先接真实钉钉卡、模板级广播或新通用 outbox manifest。在不能隔离活动规则、租户或外发通道的共享 staging 上，须先实现第 4 节作用域守卫再安装演示配置。[办理通知与恢复](../../../packages/core-backend/src/multitable/stock-preparation-row-handoff.ts#L318) · [现有模板跨表用例](../../../packages/core-backend/tests/integration/automation-approval-completed-trigger.test.ts#L448)

**并行安排。** 半天内先固定 batch/attempt/instance 契约、唯一键、锁序和两套合成清单。实施者甲做创建、原子绑定和异常重试，乙同时用契约夹具完成审批详情、办理门、结果处理器及通知复用。独立验收者同时准备 A/B/D、第二租户、旧单行并发和断电检查。DB 联调以甲乙的真实接口代替夹具，最晚在第二个工作日末报告通过项、失败项和剩余工时。不同团队提交同一个审批服务文件或决定入口时应由一人整合，两组测试可同时运行在独立数据库。

**报出“三行已打通”的门槛。** 用两套不同的 10 行合成数据各跑一轮批准和驳回，查 DB 中 instance 与 batch 一一对应、三行 ID/顺序固定、另一七行无业务事件。双击及创建后丢响应仍只有一个实例。审批前直接调用 B 的保存和旧单行送审均被拦截。D 失去一行可读权后不能决定，另一租户零可见物料、零通知。批准后仅 B 的允许列可写，驳回则 B 无写权和消息。分别在 T1 之后及审批终态落库之后重启，均能在无人刷新时找回同一轮并应用结果，每项应发办理消息只形成一份领域收据。用同一构建在目标环境复测并记录结果，未过的测试保留为待修项。首次三行候选使用的模拟通知、单模板及尚未验收的生产项随演示结果一起列出。

## 独立审阅结论

2026-12-12，方案作者 GPT-6.2-Astra（ultra），审阅方 Codex。已核对审批实例创建事务、单记录送审占位、两种自动化事件分发、站内通知收件人配置及备料交接的写入和通知恢复路径。修订稿补充了按实例绑定定位实际申请人、同模板双申请人的收件隔离、逐行部分失败的原键重试，以及旧 PLM 明细缺少稳定身份时的承接边界。

**有送审需求的客户可先用第 7 节的现有功能配置。** Codex 在另一个已迁移的 PostgreSQL 测试库独立重跑批准和驳回，2/2 通过。每张申请关联三条物料，只创建一个审批实例。两位不同发起人各收到自己的站内回执。批准后的同三行交接由 A 在备料表重选并确认，这一步依靠岗位操作，现有交接按钮不会根据申请单审批状态自动禁止发起。经办人核对审批摘要中的清单，实时关联变化时按审批历史的版本提示处理。

客户明确要求批准自动放行并强制控制办理权限时，再启用 S1–S5 的开发计划。仅需免去批准后的重复勾选时，可按第 7 节的单次确认入口实施。现有 53 项平台集成用例提供各组件基线，整批或逐行、并行岗位和发送渠道分别按客户选择验收。

### 本次 Astra 6.2 Ultra 复审与实施结果

复审确认优先复用「办理 → 抄送」，按客户流程加入审批节点。复审指出的办理意见判断、旧页面跨节点重复提交及人工审批判据已分别落实到当前实现或上述强制放行验收范围。当前办理页面按冻结节点显示意见要求，提交携带所读版本，后端在既有事务锁内复核。连续两个节点都交给同一个人时，第一步的旧请求再次提交返回 409，第二步保持待办。

本地实库的办理与字段授权两套测试 45 项通过，覆盖普通办理人提交后抄送、只读字段、路由字段保护和上述版本冲突。前端新增办理页面及现有相关页面 113 项测试通过，前后端类型检查通过，OpenAPI 及 SDK 已同步。当前增量交付在本地分支，目标环境浏览器和真实钉钉送达仍待验收。
