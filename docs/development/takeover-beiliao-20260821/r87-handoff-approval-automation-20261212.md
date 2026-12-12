# R87 备料所选行交接、审批与自动化实施方案

2026-12-12。业务依据为 R87 ZIP《备料日期与批量交接彩排操作单》第三至五、七至九节。源码基线为 `dd3e23563`。本地候选另含直属父件日期计算 `fe86ae27e`、可证明的 BOM 替换承接 `cd560ac6f`、批准与驳回站内回执断言 `6e3e4ca11` 和授权行日期投影 `2cd04f8f6`。下文的切片及验收剧本是开发交付项，现场安装版本与结果另记。

**推荐先交付整批送审、批准后串行办理的合成演示。** A 勾选 10 行里的 1、3、8，送负责人审批。负责人从审批中心打开这三行。批准后 B 才能填写，B 完成后 C 才收到办理通知。驳回时 A 获得更正入口，B/C 的写入口保持关闭。另用一套清单演示目前已有的纯通知路径。产品上由备料域独占该清单的送审、放行与办理通知责任，审批中心执行模板和决定，自动化承担受范围约束的审批待办卡与站内结果提示。客户决定每一步的模式及粒度，合成演示配置单独保存。

| 截至本地候选的状态 | 可核对的证据或下一项决定 |
|---|---|
| 已分套验证 | 审批、自动化、站内通知及模拟钉钉卡的 6 个真实 DB 套件合计 **53 项通过**，包括批准/驳回发给规则所配收件人。日期与所选行交接 HTTP 实库 **9 项通过**，日期 UI 相关套件 **145 项通过**。三个数字来自不同测试范围，不汇总为 R87 所选行审批端到端结果。[自动化回执](../../../packages/core-backend/tests/integration/automation-approval-completed-trigger.test.ts#L273) · [行交接实库](../../../packages/core-backend/tests/integration/stock-preparation-row-handoffs.db.test.ts) · [日期网格测试](../../../apps/web/tests/multitable-grid-stock-prep-demand-dates.spec.ts) |
| 承接证据边界 | 新批次的稳定出现位置可证且符合已实现的替换条件时，才沿用旧人工值和日期/提前周期。比如原子树完整嵌入新父件，路径、来源与子树内容唯一且一致。同料号多处出现、历史缺路径/来源、两次批次无法证明是一行时，不能靠料号恢复旧值或替换已交接清单。现场须用第二批→第三批的真实对应证据另核这些旧项目。[承接判定](../../../plugins/plugin-integration-core/lib/stock-preparation-reparented-prep-fields.cjs#L181) |
| 仍要开发 | S1–S5 落实批次与实例的原子绑定、域内放行、按实际申请人通知、权限重查和恢复，打通 local/staging 的一条业务链。S6/S7 分别是可选的逐行/部分放行和 B/C 并办。第 1 节记录现有入口，第 2–6 节是基于这些入口的设计、估算与待执行验收。 |
| 待客户决定 | 各关卡是否审批、谁负责、整批还是逐行、部分退回是否放行、只交 B/串行/并行。审批模板和本人钉钉/真实 PLM 验收窗口分别确认。 |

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

**推荐首条端到端链 S1–S5 共 10.5–14.5 开发人日、4.5–6.5 验收人日。** 两项可选能力若均选，再加 5–8 开发人日与 2–3 验收人日。ZIP 第九节的 1 日演示、2–3 日现场排期对应人工行录入、过滤及填充，不可直接套用到审批接线。回退按业务启用范围操作，停止新发送/送审，继续按原尝试核对已生效实例与在途命令，旧清单纯通知继续可办，审计与已生成的历史保留。清单及尝试已有历史时禁止用降级删表回退。[现有迁移降级保护](../../../packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts#L82)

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

## 独立审阅结论

2026-12-12，方案作者 GPT-6.2-Astra（ultra），审阅方 Codex。已核对审批实例创建事务、单记录送审占位、两种自动化事件分发、站内通知收件人配置及备料交接的写入和通知恢复路径。修订稿补充了按实例绑定定位实际申请人、同模板双申请人的收件隔离、逐行部分失败的原键重试，以及旧 PLM 明细缺少稳定身份时的承接边界。

**审阅结论为可按 S1–S5 开工。** 首个整链验收必须由真实 API 创建审批实例，在审批中心完成决定，由另一账号读回可办理清单和对应通知收据。现有 53 项平台集成用例提供各组件的基线。整批审批与串行办理用于合成演示，正式审批粒度、并行岗位及收件策略由客户配置确认。
