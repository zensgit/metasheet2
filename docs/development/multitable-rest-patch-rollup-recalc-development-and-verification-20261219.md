# 多维表 #6878 P0-2：单记录 REST PATCH 后的跨表公式重算

2026-12-19 至 12-20（台北）｜**本地修复与指定回归通过，未提交、未推送、未运行远端 CI、未合并、未部署。**

- 基线：[main 7e94d0ea98d5c8ff07a54a6bdc2367936696dfcd](https://github.com/zensgit/metasheet2/commit/7e94d0ea98d5c8ff07a54a6bdc2367936696dfcd)。本轮重新在该版本实测，不把 P0-1 的旧快照当作本轮证据。
- 在独立的 detached 副本上改动一个业务文件和两个既有测试文件；原 #6875 工作树的 23 项文件哈希保持不变。以 `git diff --binary --full-index --no-ext-diff --no-textconv` 导出的三文件补丁 SHA-256：`449d03d98e5bd32c60fba029f55fb1e479525765b269c6335a1c4c32e617676c`（不含本报告）。
- Grok 4.7 High 的连接未成功，未取得实现；依授权由 Codex 接手。可选 Kimi K3.1 Pro 别名未配置，未使用替代模型。Astra 6.2 Ultra 对上述补丁做了独立只读复核，最终通过。测试由执行方运行，不计作审阅方复跑。

## 复现和结论

初值为数量 2、单价 10、源总价 20。通过真实 Express 路由新建两表记录，单条 PATCH 后先查数据库，再读关联表 `/view`，最后用旧版本再次提交不同值。修复前源总价和动态 SUM 已正确，错误在于 **依赖 SUM 的下游持久化公式仍为旧值**。

| PATCH | 关联 SUM 的输入 | 修复前：源总价 / SUM / 下游 ×2 | 修复后：源总价 / SUM / 下游 ×2 |
| --- | --- | --- | --- |
| 数量改 3 | 数量（直连对照） | 30 / 3 / 6 | 30 / 3 / 6 |
| 数量改 3 | 总价公式 | 30 / 30 / **40** | 30 / 30 / **60** |
| 单价改 15 | 总价公式 | 30 / 30 / **40** | 30 / 30 / **60** |

修复后两组 60 都在 GET 前已落库。GET 不改变存储值。三组源记录版本 1 → 2、关联记录版本仍为 1，过期版本均 409、没有覆盖胜出值。另三组双请求使用相同 `expectedVersion=1`、不同内容，每组恰好一个 200、一个 409；以胜出请求计算期望值，数据库和 GET 均一致。这是并发提交验证，未强制指定事务交错顺序。

## 修复边界

1. [PATCH 回调](../../packages/core-backend/src/routes/univer-meta.ts#L20480) 先算源记录，之前是先算关联记录且只传原始 PATCH 键。[源侧](../../packages/core-backend/src/routes/univer-meta.ts#L3789) 将已物化的字段 ID 与经两次可读域交集过滤的回显值分离，不用候选公式列表假定已写成功。
2. [关联侧](../../packages/core-backend/src/routes/univer-meta.ts#L4594) 只扩展实际链接到该源记录、目标为已物化字段的 lookup/rollup；仍按写入者权限过滤不完整输入，通知只带失效元数据。RELSUMIF 目标和条件仍只匹配原始 PATCH 键。不改变创建、批量、恢复入口，也不引入递归。
3. [依赖发现与分组](../../packages/core-backend/src/routes/univer-meta.ts#L3468) 在有间接输入时补查表达式，防止部分依赖行缺失漏算。按每条记录的实际链接划分直接与仅间接公式，双命中归直接、只求值一次。两组分别走原有字段定义校验和写入保护；额外代价是混合记录可能多一次派生写。间接组失败不抹掉直连成功通知，失败目标不报成功。
4. [主写](../../packages/core-backend/src/multitable/record-service.ts#L1915) 的行锁、权限、版本判断和提交顺序未修改。源重算失败仍处理原始直连，反链读取异常也保留已经成功且允许回显的源结果。没有增加开关、迁移、重试、超时或白名单。

## 验证与反例

环境：本机专用副本、Node 20.20.2、pnpm 10.33.0、Vitest 1.6.1、PostgreSQL 15.17；按锁文件离线安装（952 复用、0 下载、禁安装脚本）。不加载业务 `.env`，仅私有 Unix socket、无 TCP 数据库监听。空库执行 539 项迁移，554 张 public 基表，初始 0 记录。分组从干净模板建库；仅合成 member、回环请求和测试夹具。关闭后确认 PID 文件、socket 均消失，已移除本轮一次性数据库和临时目录。

| 最终补丁验证 | 结果 | 本地证据文件 |
| --- | --- | --- |
| 14 个集成文件（真实 DB 与模拟路由混合） | 124/124 | `qualification.log:161` |
| 10 个单元和结构守卫文件 | 249/249 | `qualified-unit.log:321` |
| 原样 P0-1 探针，SQL 与 HTTP 对照 | 3/3 | `qualified-probe.log:6`、`qualified-sql.csv` |
| 双请求竞争探针 | 3/3 | `qualified-parallel.log:6` |
| 插件清单、仓库 lint 与类型检查 | 退出 0 | `qualified-validate.log` |
| 源码及证据绑定 | 通过 | `git diff --check`、`reviewed-files.sha256`、`implementation.patch` |

最终合计 **373 项仓库测试 + 6 项隔离探针**；重试 0，不将中间轮次相加。权限屏蔽、非完整输入、并发改名、错误隔离、混合依赖和通知分别见 [真实 DB 用例](../../packages/core-backend/tests/integration/multitable-formula-over-lookup-afull-view.test.ts#L430)、[模拟失败用例](../../packages/core-backend/tests/integration/multitable-record-patch.api.test.ts#L1105)。失败注入和定义漂移用例会出现通用错误或跳过写入告警，不是跳过测试。

- 原主干 `pre-main.log`：1 通过、2 失败；首组新增回归 `new-red.log`：50 通过、4 失败。首版两文件 54 通过后仍未放行。
- `review-red.log`：18 通过、4 失败。部分依赖缺失、目标改名会使直连 4 未到 6，且误扩展 RELSUMIF。随后 `review-green.log` 57 通过。
- `mixed-red.log`：21 通过、2 失败。双命中与间接组异常影响直连；修复后混合值 22 → 33，间接目标跳过时旧值 40 不被误报为已更新，已成功目标仅通知一次。
- 额外旧格式假设单独保留，**不计为通过**。`legacy-main.log` 总计 8 失败、`legacy-red.log` 总计 7 失败；双方同 7 个场景都未将数据字符串当作公式执行，原主干还有已知重算失败。关联字段[序列化](../../packages/core-backend/src/routes/univer-meta.ts#L4526)会把缺失表达式[规范成空串](../../packages/core-backend/src/routes/univer-meta.ts#L2871)，[裸引擎回退](../../packages/core-backend/src/multitable/formula-engine.ts#L324)要求键不存在。经差分复核撤销该阻断；未改旧格式策略，实验夹具保存在 `legacy-comparison-tests.patch`，未改动原有断言。
- 初次守卫 `unit.log` 248 通过、1 失败：隔离 HOME 下 Python 无法导入 PyYAML；指定现有 PyYAML 6.0.1 后原集全过。首个 `validate.log` 是离线 Corepack 找不到工具，未执行到门槛；改用已安装的 pnpm 10.33.0 后完整执行。数据库轮换曾遇到同名测试库，未覆盖旧库，换独立名后才启动下一组。

## 复验

在独立干净副本和新建的本地合成库中进行；预先核对数据库名称、私有 socket、数据目录和无其他连接，切勿使用现有业务库。依赖先 `pnpm install --offline --ignore-scripts --frozen-lockfile`。在 `packages/core-backend` 对空库运行 `node_modules/.bin/tsx src/db/migrate.ts`，各组使用其新副本。保持测试环境隔离，守卫需 Python 3 和 PyYAML。以下用 Bash 展开文件列表：

```bash
node_modules/.bin/vitest run --config vitest.integration.config.ts --no-file-parallelism --retry=0 --reporter=verbose \
  tests/integration/multitable-formula-over-lookup-afull-view.test.ts \
  tests/integration/multitable-record-patch.api.test.ts \
  tests/integration/multitable-fieldperm-write-gate-patch-realdb.test.ts \
  tests/integration/multitable-lookup-foreign-field-mask-write.test.ts \
  tests/integration/multitable-lookup-foreign-field-mask-convergence.test.ts \
  tests/integration/multitable-relation-aggregation.test.ts \
  tests/integration/multitable-write-echo-field-mask.test.ts \
  tests/integration/multitable-cross-sheet-related-echo-mask.test.ts \
  tests/integration/multitable-fol1-related-invalidation.test.ts \
  tests/integration/multitable-formula-over-lookup-create-view.test.ts \
  tests/integration/multitable-formula-over-lookup-view.test.ts \
  tests/integration/multitable-patch-batchid-echo-realdb.test.ts \
  tests/integration/multitable-patch-partial-success.api.test.ts \
  tests/integration/multitable-crossbase-relation-aggregation.test.ts
node_modules/.bin/vitest run --config vitest.config.ts --no-file-parallelism --retry=0 --reporter=verbose \
  tests/unit/record-service.test.ts \
  tests/unit/multitable-formula-engine.test.ts \
  tests/unit/multitable-egress-coverage-guard.test.ts \
  tests/unit/multitable-record-writer-classes.guard.test.ts \
  tests/unit/multitable-w13-write-path-layer3-gate.guard.test.ts \
  tests/unit/multitable-stored-data-taint-chokepoint.guard.test.ts \
  tests/unit/recovery-explicit-read-authority.test.ts \
  tests/unit/multitable-raw-record-data-projection.guard.test.ts \
  tests/unit/security-events-directory-closure.test.ts \
  tests/unit/record-write-service.test.ts
```

在仓库根目录运行 `pnpm validate:all` 与 `git diff --check`。本地证据包名 `p0-2-6878-20261219`，不提交原始日志。两份额外探针分别在独立库 `p0_6878_synthetic` 和 `p02_parallel` 上临时置于 `tests/integration/`，按上方集成配置单文件执行；原探针完成后用 `check.sql` 只读核对。证据包内 `SHA256SUMS` 用于离线检查。

**限制与回退：** 本次只验证单条 REST 写后的一跳传播，不回填历史陈旧记录，不承诺多跳或不同版本先后成功的派生写具备事务串行化；未新增派生数据版本 CAS，仍是提交后尽力重算。未验证真实登录、浏览器或线上环境。如需回退，仅撤销该三文件补丁，无数据库结构变更；回退代码不会逆转已发生的业务写入。发布前重新核对 main，若有漂移按影响补验。
