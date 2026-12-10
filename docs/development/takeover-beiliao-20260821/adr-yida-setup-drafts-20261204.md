# 宜搭：填写过程中刷新后继续（ADR 2026-12-04，issue #7066 新增场景）

> **状态**：实施随 PR 提交；owner 已选「A 服务端草稿表」（2026-12-04）。开关上机、真实凭据、客户环境读写仍逐项另批。
> **线别**：#7066 的延伸（与 `adr-yida-saved-connections-20261204.md` 同一 issue），不算第三条线。
> **基线**：main（含 #7074）。没有基于 #7085：那条链（#7075→#7081→#7083→#7085）基于 R86 `cdd1f7bcc`，不含 #7074 的已验证连接，
> 而本功能必须只引用服务端保管的连接；新表也按 #7074 §7 的口径随下一条维护线，不进 R86 热修。
> **values-free**：不含主机、地址、口令、appKey、appSecret、令牌或任何客户值，只指位置与字段名。

## 1. 问题与验收

管理员在「项目备料 → 宜搭表单配置」填了一部分资料，或已读字段、做完映射和预演，但还没「保存启用」时按了 F5，
页面全部清空。验收以 issue #7066「填写过程中刷新后继续」五条为准：

1. 同一账号、同一工作区，部分填写后 F5 能恢复，哪怕还没测试连接或映射。
2. 映射、控件、下拉选项、预演数据、数量分配都能恢复，并提示继续或丢弃；界面区分「草稿已保存」「尚未同步」与正式「已保存启用」。
3. 草稿按管理员、工作区、目标表单隔离；换账号/组织、失去权限看不到；正式保存成功或主动丢弃后不再恢复。
4. 只引用当前有权使用、服务端保管的已验证连接；没保存连接时恢复其余输入并提示重填凭据；浏览器持久存储、URL、日志、导出均不含凭据或临时令牌。
5. 恢复后重新校验连接、字段与预演；恢复不占槽、不代表负责人确认、不发起授权、不写宜搭。

## 2. 决策

| # | 决策 |
|---|---|
| D1 | 新表 `integration_yida_setup_drafts`（迁移 `zzzz20261204180000_create_integration_yida_setup_drafts.ts`）：主键 `(tenant_id, owner_id, command_id)`，`command_id` = 槽位的初始化命令（面板当前目标表单）。只有 `version` 与 `payload_encrypted`（`enc:` 信封）两列存内容；CHECK 钉住形状，PUBLIC 无表权限，不新增 public 函数。草稿可删（丢弃、保存启用后、30 天未动）。 |
| D2 | 内容是封闭结构 `YidaSetupDraftContent`：appType、formUuid、organizationId、connectionId、mappingRows（source/target/control/optionsText/yidaRequired）、rowsText、allocationMode、allocationProjectsText、reviewRef。**没有任何能装 appKey/appSecret/systemToken/userId 或令牌的键**；多一个键即 400。测试结果、字段列表、预演结果、确认勾选都不存。 |
| D3 | 加密：宿主 `security.encrypt`，信封绑定 tenantId/ownerId/commandId/version，解密时逐项比对，不符即 UNAVAILABLE。加入加密存储探针目录（`encrypted-store-probe.ts`）与清点守卫。 |
| D4 | 新运行时 `yida-setup-draft-runtime.ts`：`read / write / discard`，本地表读写，**无网络**。每次调用在自己的事务里重证与测试连接同样的授权（实时集成管理员 + 槽 1 锚点 owner/tenant），所以别的账号、别的租户、失去权限的管理员都是 DENIED。 |
| D5 | `read`：槽已保存启用 ⇒ 删掉并返回 null；只返回当前 command 的草稿；草稿里的 connectionId 若不是本租户的活跃连接 ⇒ 清空并标 `connectionDropped`。顺带删除本人旧 command 的草稿和本租户 30 天未动的草稿。 |
| D6 | `write`：`expectedVersion`（0 = 新建）乐观并发，另一窗口先存 ⇒ CONFLICT；command 不是槽的当前命令或槽已保存启用 ⇒ CONFLICT。 |
| D7 | 开关 `INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED`：只认原文 `true`、默认关、`danger: 'high'`、`dependsOn: []`。关时三个路由落回统一 404，初始化回包没有 `setupDraftsEnabled` 键（旧前端包不受影响）。 |
| D8 | 路由（owner 子树）：`GET /initialization/draft`、`POST /initialization/draft`、`POST /initialization/draft/discard`；请求体与回包都是闭合键集，回包内容再按 D2 校验一遍。 |
| D9 | 面板：读到状态后（有连接开关时先读连接列表）读草稿；有则自动填回并显示「继续填写 / 丢弃草稿」与「需重新测试、预演；恢复不占槽、不确认、不授权、不写宜搭」；按连接情况提示「已选回连接，请重新测试」或「请重新填写凭据」。之后每次修改 1.5 秒防抖自动保存，状态行显示「尚未同步」「草稿已保存（时间）」或冲突时「用本页内容覆盖草稿」。保存启用成功后删除草稿。浏览器不写 localStorage/sessionStorage/URL。 |
| D10 | 客户端：草稿请求不占用「同时只有一个请求」的锁（测试/保存/连接仍互斥），自动保存不会让操作员的点击被拒；`YIDA_SETUP_DRAFT_DENIED` 与其他 owner 拒绝一样结束会话，页面清空草稿带回的内容。 |
| D11 | 顺带修 #7074 接线：`index.ts` 原先没把连接运行时传给 owner 路由，开关打开后 `/connections` 仍是 404、面板不出连接区。现在与草稿端口一起传入，并有单测钉住。 |

## 3. 不变的

- 测试连接、读字段、初始化、发送、连接保存/更换/撤销的请求体、授权与回包都不变（开关关时逐键相同）。
- 初始化仍是一次性、不可逆的第 1 代封存；本切片不改初始化/目标/发送/连接表。
- 回包与日志 values-free；草稿内容不进日志，也不进规则存档下载。

## 4. 失败模式

| 情况 | 结果 |
|---|---|
| 另一窗口已更新草稿 | 409 CONFLICT，本页显示「尚未同步」+「用本页内容覆盖草稿」 |
| 槽已保存启用 / 槽换了命令 | 写入 409；读取返回 null 并删除旧草稿 |
| 非锚点 owner、非管理员、别的租户 | 403 DENIED，页面结束会话并清空 |
| 草稿里的连接被撤销 | 恢复其余内容，连接置空，提示重选连接或重填凭据 |
| 信封与行不符 / 解密失败 | 503 UNAVAILABLE，绝不返回别人的内容 |
| 草稿服务读不到 | 页面照旧可用，提示「这次不会自动保存」 |

## 5. 上线阶梯（每级 owner 逐项另批）

| 级 | 动作 |
|---|---|
| L0 | 合并休眠代码：开关未设 ⇒ 草稿路由 404、面板无草稿行为 |
| L1 | 随下一条维护线出包并跑迁移（`docker/app.env` 不打开开关） |
| L2 | 测试机打开开关，用合成值走「部分填写 → F5 → 恢复 → 丢弃 / 保存启用」 |
| L3 | 现场打开前，owner 确认草稿里会存预演数据（可能是真实物料行），并确认 30 天保留期 |
