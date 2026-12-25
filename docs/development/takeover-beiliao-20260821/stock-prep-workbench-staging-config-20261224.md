# 预发配置说明：备料工作台验收

给预发服务器管理员。目的是让 [验收清单](stock-prep-workbench-staging-acceptance-20261224.md) 的 A 组能做。这套开关和数据已在本机用同一版本 `3bd8f8ff4` 走通。

本文不写主机、地址、账号、口令。

## 动手前

1. 改配置、灌数据要先得到 owner 批准。
2. 备料来源是整个预发共用的，**先问演示负责人**能不能切换、什么时候切回。已有的演示项目不要动。
3. 记下下面每一项的当前值，验收后按它恢复。

## 1. 新建合成库

单独新建一个 PostgreSQL 库，**不能用预发应用库**：种子会先清空同名的 7 张 `DN_PDM_*` 表。

在 `plugins/plugin-integration-core/fixtures/stock-preparation-synthetic-sql-source/` 里依次执行 `01-schema.sql`、`02-seed-pull-1.sql`，再补空项目：

```sql
INSERT INTO DN_PDM_PathExAttrInfo (FileCode, Parent_OBJ_ID) VALUES ('SYN-PROJ-EMPTY', 'SYN-PATH-EMPTY');
INSERT INTO DN_PDM_PathInfo (OBJ_ID) VALUES ('SYN-PATH-EMPTY');
```

再建一个只读账号，只给这个库的 `SELECT` 权限。`03-seed-pull-2.sql` **先不要跑**，等验收人做到 A7 时再跑。

## 2. 后端环境变量

| 变量 | 值 | 首次检查时 |
| --- | --- | --- |
| `MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED` | `true` | 已打开 |
| `MULTITABLE_STOCK_PREP_PROJECT_SHEET_GRANT_ROLE_IDS` | `stock-prep_frontline,stock-prep_puller` | 为空 |
| `STOCK_PREP_SANDBOX_MODE` | `true` | 未打开 |
| `STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS` | 下一节 `target` 里的 `objectId` | 为空 |
| `INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON` | 见下一节 | 指向离线占位来源 |
| `INTEGRATION_YIDA_OWNER_SEND_ENABLED` | 保持关闭，请确认不是 `true` | 未确认 |

开关只认小写 `true`。改完重启后端。

## 3. 备料动作

目标的 `objectId` 必须以 `plm_stock_preparation_sandbox` 开头，不能用生产用的 `plm_stock_preparation_main`。用脚本离线生成 `target`，不连数据库：

```bash
node scripts/ops/stock-preparation-derive-target-binding.mjs --tenant-id <预发租户> --object-id plm_stock_preparation_sandbox_acc --compact
```

动作配置的形状如下，`target` 填脚本输出：

```json
[{
  "actionId": "plm.stock-preparation.pull-bom.v1",
  "source": { "externalSystemId": "syn-plm-bom-source", "kind": "data-source:sql-readonly" },
  "target": {}
}]
```

如果预发现有动作已经指向沙箱目标，`target` 可以不改，把它的 `objectId` 填进允许列表即可。

## 4. 登记来源

由平台管理员登录后登记，请求体样例在上面夹具目录的 `README.md`：

1. 数据源 `syn-plm-bom-ds`：指向合成库，用只读账号，`readOnly: true`。
2. 外部系统 `syn-plm-bom-source`：类型 `data-source:sql-readonly`，`role` 为 `source`，`status` 为 `active`。用 `"connectionId": "syn-plm-bom-ds"` 关联上面的数据源，`config` 留空对象。

第 2 项和 README 样例不同：样例写的是 `config.dataSourceId`。预演验证过的是 `connectionId`，此时管理员登记的来源，拉取人员可以直接使用。

在工作台保存过的来源会优先于环境变量。如果当前占位来源是在页面上选的，还要由管理员在工作台把来源切到 `syn-plm-bom-source`。

## 5. 测试账号

| 用途 | 角色 |
| --- | --- |
| 管理员 | 平台管理员 |
| 拉取人员 | `stock-prep_puller` |
| 一线 | `stock-prep_frontline` |

三个账号都要开通 `stock-prep` 应用准入。请用新建的测试账号，口令不要写进文档或聊天。

## 6. 配好后自查

管理员只读访问 `GET /api/integration/stock-preparation/preflight` 和 `GET /api/integration/stock-preparation/source-binding`：

- `checks.projectSheets.enabled` 为 `true`，`grantRoleCount` 为 2。
- `checks.sandboxWriteAuthorization.allowlistedCount` 不小于 1。
- 来源绑定的 `effectiveSourceProblem` 为空，`eligibleSources` 至少 1 个。
- `ready` 仍会是 `false`，阻塞项是确认记录表、客户字段包、扩展字段映射这三个。**A 组不需要它们**。出现别的阻塞项再处理。

## 7. 验收后恢复

先由验收人归档合成项目，再按「动手前」记下的值恢复环境变量和来源绑定，停用测试账号。合成库确认没人用后再删。
