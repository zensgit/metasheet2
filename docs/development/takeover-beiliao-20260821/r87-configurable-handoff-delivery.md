# R87 可配置交接与审批中心复用

本增量把原选中行交接与原生审批实例绑定。业务办理仍使用备料工作台，办理节点、审批节点和抄送节点使用现有审批中心。没有配置 `entryFlow` 时维持直接交接。配置后，系统只认指定节点的有效办理或人工审批记录，整个流程的 `approved` 状态不能代替该记录。

## 配置

配置入口沿用 `INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH` 指向的交接 JSON。以下 UUID 和人员 ID 应替换为本组织已发布模板与有效人员。模板在审批中心配置和发布，不需要另建流程引擎。

```json
{
  "tenantId": "default",
  "steps": [
    { "key": "prep_entry", "handlerUserIds": ["requester-id"] },
    { "key": "process", "handlerUserIds": ["handler-id"], "editableFieldKeys": ["quantity"] }
  ],
  "entryFlow": {
    "templateId": "11111111-1111-4111-8111-111111111111",
    "releaseOn": "handler_completed",
    "nodeKey": "release_gate",
    "formDataMapping": { "summary": "batch.summary", "project": "batch.projectNo" }
  },
  "completionCc": {
    "templateId": "22222222-2222-4222-8222-222222222222",
    "formDataMapping": { "summary": "batch.summary", "project": "batch.projectNo" }
  }
}
```

| 客户选择 | 配置 |
|---|---|
| 直接办理 | 省略 `entryFlow` |
| 指定人员办理后交接 | `releaseOn: handler_completed`，`nodeKey` 指向办理节点 |
| 指定节点人工批准后交接 | `releaseOn: human_approved`，`nodeKey` 指向审批节点 |
| 完工后在中心知会 | `completionCc` 指向「开始 → 抄送 → 结束」的已发布模板 |
| 完工不发中心知会 | 省略 `completionCc` |

映射沿用自动化模板解释器，可读取 `batch.id`、`batch.projectNo`、`batch.recordCount`、`batch.summary` 和 `batch.url`。`batch.summary` 显示物料数量，`batch.recordIds` 已撤下。原行标识和字段值由审批详情的物料面板按当前表、行和字段权限读取。旧包映射过行标识的摘要字段在审批读取和变更回显中隐藏，原审批的执行记录保留。请同步更新引用 `batch.recordIds` 的模板映射和审批条件。

## 状态与恢复

创建交接时固定原始记录 ID 与顺序，并保留完工知会配置。启用入口流程时，原始行立即占用，下一办理人的行操作和通知等待指定节点放行。原生实例创建与绑定在同一数据库事务完成，丢失 HTTP 返回不会再建同一实例。后台每五秒扫描待创建和待处理流程，重启后继续。

放行前重新读取发起人的当前业务权限和有效决定人的原始行读取权限。拒绝、撤销和取消均禁止放行。入口流程退回、阻塞且未绑定实例、或阻塞且绑定实例已结束时，发起人可撤回有操作权限的原物料。撤回任一行后需要重新选料发起。重试先恢复仍可继续的原实例。需要新尝试时，使用当前同组织配置，并保留原选中行和顺序。服务器同时检查版本和尝试 ID。

首次完工知会使用创建批次时保留的配置。无效或下线模板会将知会标为阻塞，已完成的业务继续生效。修正当前部署配置后，可重试阻塞的知会。成功绑定实例后，同批最多生成一次完工抄送。下一办理人通知继续使用原通知账本与恢复工作器。

所有绑定实例强制校验本组织成员身份，独立于普通审批的可选组织开关。原始物料面板另行校验当前表、行和字段权限。审批席位没有附带备料写权限。模板级办理人去重仍支持逐步办理、连续去重和历史去重，审批人去重单独配置。

绑定实例的审批待办与完成事件只分发给原业务表上的自动化规则，并再次核对规则创建人的活动组织成员身份。其他表即使复用同一审批模板，也不会接收这批物料的流程事件。未绑定的普通审批保留原来的规则行为。

## 升级与验证

本增量包含两项数据库迁移，部署前需要执行现有迁移工具。

- `zzzz20261212160000_stock_prep_handoff_flows`，保存绑定、尝试、配置与恢复状态。
- `zzzz20261212160100_stock_prep_handoff_flow_recipients`，为绑定流程的后续分派和抄送执行组织校验。

迁移回退会拒绝删除已有业务流程记录。测试应覆盖直接交接、指定办理节点放行、指定人工审批节点放行、拒绝重试、完工抄送、并发/丢返回、权限撤销及跨组织读取。正式部署证据以最终提交和隔离验收回执为准。

真实企业个人钉钉送达、现场 PLM 数据与后续批次对照属于现场验收。隔离验收使用合成数据和受控通知设施。

从 R88 v12 升级和故障恢复见[现场升级说明](r88-v12-to-approval-package-upgrade.md)。
