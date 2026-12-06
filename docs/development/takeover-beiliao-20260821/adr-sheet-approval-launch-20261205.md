# ADR：多维表「发起流程」S1a——表与流程关联、批次发起与冻结（#7094）

- 状态：T 层默认前进（登记册 R-108，`Ratified-by-default-20261205`，owner 24h 内可否决）
- 范围：只做后端 S1a。前端入口、本批填写（S2）、进度与回执（S3）不在本片。
- 代码：`src/services/SheetApprovalLaunchService.ts`、`src/routes/sheet-approval-launch.ts`；迁移 `zzzz20261205113000`、`zzzz20261205113100`。

## 1. API 与表形态

- API 挂在 `/api/multitable` 前缀下，与同类多维表路由一致：`GET/PUT /api/multitable/sheets/:sheetId/approval-flows`（关联列表与全量替换）、`POST /api/multitable/sheets/:sheetId/approval-launches`（发起；首次 201，重放 200 + `replayed:true`）、`GET /api/multitable/sheets/:sheetId/approval-launches/:launchId`（行集合与冻结信息）。

- `sheet_approval_flows`：一张表可以关联多个已发布模板，`UNIQUE(sheet_id, approval_template_id)`，用 `sort_order` 排序。`position_field_map` 存「岗位 → { 席位标签, nodeKey, sourceIndex, 必填字段 ids }」。PUT 是全量替换，按唯一键 upsert，保留下来的关联 id 不变。
- `sheet_approval_launches`：一次发起对应一个审批实例。`UNIQUE(sheet_id, client_request_id)` 是幂等裁决；`approval_instance_id` 也 UNIQUE。冻结列有 `frozen_template_version_id`、`frozen_published_definition_id`、`frozen_position_assignments`。CHECK 约束保证实例和冻结信息要么全空（在途），要么全有，没有中间态。`flow_id` 设为 ON DELETE SET NULL：解除关联后历史批次仍然可查。
- `sheet_approval_launch_rows`：记录行集合，`UNIQUE(launch_id, record_id)`，`ordinal` 保留勾选顺序。
- 作用域：`base_id` / `workspace_id` 在事务内从 `meta_sheets` → `meta_bases` 派生，不读任何请求头或 token 声明。表本身没有 tenant 列，所以不存 tenant。

## 2. 幂等在 DB 索引上裁决（三步，不是一个事务）

`createApproval` 自己开连接和事务；表单含 record-link 时，它还会取与本模块相同的行级 advisory 锁和 `meta_records FOR UPDATE`。如果跨它持有事务或锁，可能互相等待且 PG 检测不到；外层 COMMIT 失败时，重试还会造出第二个实例。所以沿用自动化桥和记录送审的样板：

- A. 一个短事务：先按 record-link 建单的顺序加锁（base → sheet → 发起人权限行 → 表授权 → 行 advisory + `FOR UPDATE`）。在锁内只经 DB 复读表可读、行是否存在、行级拒读；关联行加 `FOR SHARE`。然后 `INSERT … ON CONFLICT ON CONSTRAINT uniq_sheet_approval_launches_request DO NOTHING` 写入占位行和行集合，提交。任何拒绝都整体回滚，不留残留。
- B. 不持有事务或锁，调用 `createApproval`（`formData: {}`）。只有明确的拒绝（4xx，发生在它 COMMIT 之前）才删除占位，同一 clientRequestId 可以重试。其他失败可能发生在 COMMIT 之后（投影、提交后事件、返回前的读取都可能报 500），实例可能已经建成，所以保留占位，返回 502 `SHEET_APPROVAL_LAUNCH_CREATE_UNVERIFIED`。
- C. 由占位的唯一持有者用一条 UPDATE 写入实例 id 和冻结信息。
- 重放：两个同 key 请求都会走到 INSERT，只有一个插入成功。另一个读赢家的那行，最多等 5 秒等赢家完成 C，然后返回同一个 `{launchId, instanceId}`（200 + `replayed:true`）。只有发起人、模板和行集合都相同才算重放；否则返回 409 `SHEET_APPROVAL_LAUNCH_KEY_CONFLICT`，不会把别人的批次交出去。

## 3. 岗位 ↔ 席位 ↔ 字段集：存在关联行上，发起时冻结

- 席位 = 模板中 handler 节点的 `assigneeSources[sourceIndex]`。约定每个岗位单独写一个来源，派发时由 `resolvedFrom.sourceIndex` 带到 assignment 上。「采购与仓库并行填写」写成一个 handler 节点、两个来源、会签（all）；并行分支不允许放 handler（发布校验）。
- PUT 时校验：模板对管理员可读，且已发布；岗位指向当前发布图里 handler 节点的现有来源；必填字段属于本表。
- 发起时按实例自己钉住的发布定义冻结：版本号取自建单返回的 DTO，不重读 `active_version_id`，以免与新发布赛跑。每个岗位冻结为 `{positionKey, seatLabel, nodeKey, sourceIndex, requiredFieldIds, resolved, assigneeIds}`。之后发布新版本时，在途批次不变，新的发起使用新版本。

## 4. 权限

- 关联（GET/PUT）：`canManageAutomation && canManageSheetAccess`，与现有「表 ↔ 审批模板绑定」路由（automation.ts 的 FWB confirm）用同一对权限。不新增权限码。
- 发起：表 `canRead`；然后从 DB 判 `approvals:write`（`loadAuthorizedApprovalActor`），在加锁、占位之前；再在步骤 A 的锁内复读。这里复读的是网格使用的表读权限，不是 record-link 那道 base + sheet 双门（那道门会拒绝没有 base 级权限码的表读者）。`createApproval` 在自己的事务里再判一次写权限和模板可见性。
- 读批次：表 `canRead`，批次必须属于该表，有行级拒读的行不返回。

## 5. 已知窗口

如果 B 已提交、C 还没写入时进程崩溃，或者 B 在提交后才报错，实例已经存在，但没有批次指向它，占位一直停在在途状态。同 key 重试会得到 409 IN_FLIGHT。这里故意不做 TTL 回收：回收会造出重复实例。彻底关闭这个窗口需要让 `createApproval` 接受调用方事务，本片不改该文件。

## 6. 绕过面声明（S2 必须做到）

「提交本岗位」的必填校验如果只放在新端点上，就等于没有守住：经办人可以直接调用实例的 `POST /api/approvals/:id/actions {action:'handle'}` 绕过它。S2 必须让「绑定了批次的实例」走 handle 的同一条必填校验，可以放在 actions 路由内部，也可以由它调用的服务层来做。只守新端点，不算完成。

## 7. 不做

自定义条件圈选整批；新的通知通道；行级权限强制（S1 只校验发起人能读这些行）；新权限码；发起表单 `formData`（请求体用 strict，带 formData 返回 400）；在途占位的自动回收。

## 8. 与任务卡的偏离（已在回报中列出）

- 「行鉴权 → claim → createApproval → 回填」按 §2 拆成三步，不放在一个事务里。
- 锁内复读的是表读权限，不是 record-link 的 base + sheet 双门（§4）。
- 发起弹窗需要的「本表可发起的流程列表」没有开放给非管理员：GET 按任务卡只给管理员。这个缺口留给 S1b 另裁，本片不放宽。
