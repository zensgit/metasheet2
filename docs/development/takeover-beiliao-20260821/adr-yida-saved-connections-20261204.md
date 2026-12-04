# 宜搭：同一应用新增表单时复用已验证连接（ADR 2026-12-04，issue #7066）

> **状态**：实施随 PR 提交；T 层默认按章程前进，owner 24h 内可否决。开关上机、真实凭据、客户环境读写仍逐项另批。
> **线别**：R-50 解封的宜搭交付项（#6315）的延伸，不算第三条线。
> **基线**：main `14eac95fe`。新增文件只写路径；改动文件的结论不引行号（main 前进后 rebase 重核）。
> **values-free**：不含主机、地址、口令、appKey、appSecret、令牌或任何客户值，只指位置与字段名。
> **关联**：#7066（本 ADR）、#7062 与 PR #7063（读字段被拒的分类，基于 main、尚未合入）、#6687（入口可发现性）、
> `adr-yida-connection-test-20261028.md`（测试连接）、`adr-yida-credential-rotation-20261121.md`（目标凭据轮换，另案）。

## 1. 问题与验收

现场按「项目备料 → 宜搭表单配置」逐张配置同一宜搭应用的表单。测试连接成功、读字段成功之后，离开页面再配第二张表，
管理员仍需重新粘贴 appKey/appSecret/systemToken/userId；重复粘贴也容易把不同宜搭应用的秘钥混用。

验收以 issue #7066 为准：只读验证成功后可选保存并命名这条应用连接；之后有权限的管理员可选择它，并看到所属组织、
宜搭应用和默认执行人；同一应用新增表单通常只填表单 ID，由选定连接重读字段；切换应用要求选择匹配连接或重新输入该应用
凭据验证；切换组织只列当前组织可用连接；浏览器只接收连接标识与脱敏摘要，密钥由服务端保管并可更换或撤销；测试始终只读，
发送仍单独启用。

## 2. 决策

| # | 决策 | 层 |
|---|---|---|
| D1 | 新表 `integration_yida_saved_connections`（迁移 `packages/core-backend/src/db/migrations/zzzz20261204100000_create_integration_yida_saved_connections.ts`）：一行 = 本租户到一张宜搭应用的一条连接。`version` 只由运行时 +1；撤销后行保留为证据、密文清空；活跃名称按租户唯一。表结构由 CHECK 约束钉住（活跃行必有密文、撤销行必无密文），代码里没有任何 DELETE/TRUNCATE 路径，PUBLIC 无表权限。**不新增任何 public 函数/触发器**：授权围栏把 public 下全部函数按摘要钉死，新函数要按 14–17 四个大版本实测登记，超出本切片边界。 | T |
| D2 | 四项凭据只存 `material_encrypted`：`enc:` 信封，绑定 `connection_id`、`tenant_id`、`app_type`、`version`，用宿主 `security.encrypt`（与初始化封存同一服务）。解密时逐项比对绑定，不符即 UNKNOWN，绝不返回错误材料。 | T |
| D3 | 新运行时 `packages/core-backend/src/integration/yida-saved-connection-runtime.ts`：`list / save / replace / revoke`，本地表读写，**无任何网络**。授权与测试连接同构：锚点 slot 1 的 owner/tenant + 实时集成管理员。回包只有 `connectionId / name / appType / organizationId / appKeyHint / executorHint / version`。 | T |
| D4 | 新开关 `INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED`：boolean、只认原文 `true`、默认关、`danger: 'high'`、`dependsOn: []`。任何 DB 工作之前判一次；测试连接的 `saved` 体、初始化的 `connectionId` 体、四个 `/connections*` 路由与显示位都受它控制。关时路由落回统一 404，请求体保持原有闭合键集。 | T |
| D5 | 测试连接新增 `mode: 'saved'`：请求只有 `{commandId, mode, connectionId, form: {appType, formUuid}}`。服务端在已授权的 RC 事务内解密该连接；**已初始化的槽也允许**（这不变更任何封存）。连接属于别的宜搭应用 → `APP_MISMATCH`；撤销/不存在/别的租户 → `CONNECTION_REVOKED`；两者都在任何出网之前。之后仍是原先的一次换令牌 + 一次读表单定义。 | T |
| D6 | 保存启用新增 `{commandId, connectionId, draft, attestation: {kind, reviewRef}}`：服务端在同一授权事务内解密连接、核对 `draft.config.target.appType === connection.appType`（否则 `APP_MISMATCH`），并用连接的 `organizationId` 与 `material.userId` 组装出与手填完全相同的闭合输入。浏览器不再传组织与执行人。 | T |
| D7 | 「刚验证过」的证据来自宿主的候选测试本身：候选测试（手填凭据 + 读字段成功）为同一 owner/租户、同一 `appType` 与完全相同的四项值留下指纹，15 分钟内有效（`YIDA_CONNECTION_TEST_SAVE_WINDOW_MS`）。保存或更换时指纹不符 → `VERIFY_REQUIRED`。浏览器不提供任何「已验证」声明。 | T |
| D8 | 保存/更换沿用初始化的加密材料检查（`getEncryptionMaterialIssues` + `getYidaSealMaterialIssues`），不满足 → `ENCRYPTION_NOT_READY`；两者都在任何写入之前。更换需要 `expectedVersion`，并发只有一方成功（其余 `CONFLICT`）。 | T |
| D9 | 面板：第 1 步新增「应用连接」选择（`不使用已保存连接` / 列出连接名 · 应用 · appKey 摘要）；选中后隐藏四项凭据输入、appType 取自连接、组织与执行人显示在摘要里；应用被改到与连接不一致时提示改选匹配连接或为该应用重新输入凭据。候选测试通过后出现「保存并命名这条连接」。选中连接时可「更换凭据」（需先用新值通过一次候选测试）与「撤销」（两步确认）。 | T |
| D10 | 发送不动：本切片不读、不隐含 `INTEGRATION_YIDA_OWNER_SEND_ENABLED`，不建发送授权；封存目标时仍把材料复制进该目标自己的第 1 代记录。 | T |

## 3. 不变的

- 测试连接的原有候选模式、四类结果、单次换令牌、限流（同时 1 次、5 秒冷却）、12 秒预算、2 秒起始窗口都不变。
- 初始化仍是一次性、不可逆的第 1 代封存；本切片不新增迁移到已有表，也不改初始化/目标/发送表。
- 回包与日志仍是 values-free：无凭据、无令牌、无组织/执行人以外的客户值；日志沿用 owner 子树的私有观测面。
- 旧前端包：关掉开关时初始化回包键集与此前逐键相同（`savedConnectionsEnabled` 不出现），旧包不受影响。

## 4. 失败模式

| 情况 | 结果 |
|---|---|
| 保存时手填值不是刚测试过的那组 | `VERIFY_REQUIRED`（409），不写、不加密 |
| 名称已被同租户的活跃连接占用 | `CONFLICT`（409）；撤销它或换名 |
| 两个窗口同时更换同一连接 | 只有一个按 `expectedVersion` 成功，其余 `CONFLICT` |
| 连接属于别的宜搭应用 | `APP_MISMATCH`（409），测试与保存都在出网/办理前拒绝 |
| 连接已撤销 / 不存在 / 别的租户 | `CONNECTION_REVOKED`（测试）或 `CONNECTION_REVOKED`（初始化），零出网 |
| 服务器 `ENCRYPTION_KEY/SALT` 未就绪 | `ENCRYPTION_NOT_READY`（503），不落库 |
| 解密出的信封与行不符 | `UNAVAILABLE`（503），绝不用错误材料发起测试或封存 |
| 数据库提交回执丢失 | 拒绝以 UNKNOWN 结束，不自动重试写入 |

## 5. 上线阶梯（每级 owner 逐项另批）

| 级 | 动作 |
|---|---|
| L0 | 合并休眠代码：开关未设 ⇒ `/connections*` 为 404、`saved` 体与 `connectionId` 体为 403 DISABLED、面板无连接区 |
| L1 | 随下一条维护线出包（`docker/app.env` 不打开新开关），跑迁移；对 R86 现场**不出**单独热修包（见 §7） |
| L2 | owner 批准后在测试机打开开关并重启后端；先以合成值走「测试 → 保存连接 → 用连接读第二张表」 |
| L3 | 现场用客户测试应用凭据再走一遍；确认真实凭据离开机器的只有既有的换令牌与读字段 |
| L4 | 切到正式表单前，由 owner 核对「新增表单只用连接 ID」的实际路径与字段映射 |

## 6. 验收与测试

- `node --test plugins/plugin-integration-core/__tests__/yida-connection-probe*.test.cjs`（探针未改，回归）。
- `pnpm --filter @metasheet/core-backend exec vitest run tests/unit/yida-saved-connection.test.ts tests/unit/yida-saved-connection-reuse.test.ts`：
  开关每个非字面量值零事务；非锚点/非管理员 DENIED；未验证 VERIFY_REQUIRED；加密未就绪不写；保存/列表/更换/撤销；
  信封绑定不符 UNAVAILABLE；跨租户 DENIED；路由闭合体与 404；`saved` 模式的 APP_MISMATCH / CONNECTION_REVOKED 零出网；
  已初始化槽仍可读新表；`connectionId` 保存启用用连接的组织与执行人。
- `pnpm --filter @metasheet/web exec vitest run --watch=false tests/yidaInitializationClient.spec.ts tests/StockPreparationYidaPreview.spec.ts`。
- `node --test scripts/ops/global-history-flag-manifest.test.mjs`（新开关登记与迁移在盘唯一）。
- 全部值为合成；CI 不连钉钉，不读任何客户数据。

## 7. 与 #7063 / R86 热修的关系

- #7063（读字段被拒的原因分类）基于 main 且尚未合入。两处改动的重叠文件是 `integration-yida-owner.ts`、
  `yida-connection-test-runtime.ts`、`apps/web/src/services/integration/yidaInitialization.ts` 与面板及其两份 spec。
  建议先合 #7063，本 PR rebase 后按「两边的键都保留」解冲突：`rejection` 与 `saved` / `connectionId` 是独立字段，
  `connectionTestResult` 的闭合键集取并集，`connectionTestInput` 先判 `mode`。
- R86 现场只带 #7062 的热修（`hotfix/r86-yida-form-read-7062`），本切片的开关默认关、迁移随下一条维护线；
  **不需要为 R86 另出热修包**。若现场要提前用「复用连接」，按 §5 L2–L4 另批，并把迁移与开关一并纳入那次包。
