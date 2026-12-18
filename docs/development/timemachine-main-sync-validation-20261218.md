# Time Machine 主线同步验证（2026-12-18）

[同步约定](timemachine-main-sync-design-lock-20261218.md) · 验证环境为独立工作树、Node 20.20.2 和 pnpm 10.33.0。主线固定在 `603aa74a161bea00a786ac4afa200b8c20f63e3d`。

## 先复审 #7275

检查 `ec48ffb12b0b1af7c9ec1c2749d062e3409a7ef8`。GitHub 上 54 项成功、1 项跳过。与上述主线临时组合得到树 `beb3053c6f391ddd893340495687cf9d30703dca`，15 个变更文件的内容与原提交一致。合成回归为 12 个后端文件 173 项和 65 项 Node 测试。临时移除身份、额外标签、非安全整数及重复事件检查，各有相应反例失败。独立审阅未发现阻断项。

首个缓存采样和延迟采样分别判读。未取外部指标，未确定历史定时任务实际命中的后端实例或缺样根因。PR 验证不替代有采样的定时运行。将来如汇合两线，Git 树试算显示 `scripts/ops/phase5-required-samples-contract.test.mjs` 重叠，须保留两边案例并重新核对零跳过计数。本次未将 #7275 带入 #6314。

## #6314

代码提交 `edb0fd1eeafc9dedd4c461d21a050c5439ff0535` 的父提交依次是原 PR 和上述主线。七处冲突处理后没有未合并索引项。以下为分步验证，包含重叠测试，行间不累加。

| 门槛 | 实测 |
|---|---|
| 后端 | 45 个变动单测文件及视图落地测试共 955 项通过。另两组相邻回归 42、72 项通过 |
| 前端 | 7 个变动文件 351 项通过。出现 jsdom 导航及 Vite 端口提示，无失败 |
| Phase 5 | 14 项旧计数无法覆盖新增的 5 个缓存用例。改为严格核对 19 项全过，跳过、取消、待办和失败均为零。另 5 项缓存命中率用例及百分位脚本 NodeNext 类型检查通过，80% 不变 |
| 工作流 | 初次 9 项失败。按顺序验证 13 个归档测试及测试库别名后核对原摘要，五组 162 项通过。独立审阅指出撤回检查缺归档绑定表。补入 OWNED_RELATIONS 和专属缺项反例后，相关 44 项通过，静态复审通过 |
| 视图写入 | 首轮后端 4 项失败涉及写入清单和 Phase 5 计数。逐项核对后锁定 14 种写入、15 处出现、39 个调用形态，保留拒绝未知写入的断言 |
| 无库行为 | 缺数据库配置时应报错的哨兵通过。未在真实库运行迁移或恢复 |
| 项目校验 | pnpm validate:all 和 pnpm openapi:guard 通过，生成物无额外差异 |

## 复验

在干净的 #6314 检出中使用固定主线差异选取文件。清除外部连接配置，使用合成测试环境。各组在仓库根目录运行。

```bash
base=603aa74a161bea00a786ac4afa200b8c20f63e3d
code=edb0fd1eeafc9dedd4c461d21a050c5439ff0535
unset DATABASE_URL TEST_DATABASE_URL REDIS_URL METRICS_URL METRICS_AUTH_HEADER MULTITABLE_RECOVERY_ARCHIVE_ENABLED MULTITABLE_ENABLE_WRITER_FENCE
export NODE_ENV=test
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 $(git diff --name-only "$base" "$code" -- packages/core-backend/tests/unit | sed 's|^packages/core-backend/||') tests/unit/multitable-plugin-view-landing.test.ts
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 tests/unit/multitable-{default-view-provisioning,provisioning-writer-fence,recovery-archive-key-registry-ci-wiring,recovery-archive-source-pin-ci-wiring}.test.ts
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 tests/unit/{multitable-sheet-liveness-closure.guard,multitable-w13-write-path-layer3-gate.guard,recovery-archive-worker-authorization,recovery-explicit-read-authority,univer-meta-recovery-archive-database-wiring}.test.ts
pnpm --filter @metasheet/web exec vitest run --watch=false $(git diff --name-only "$base" "$code" -- apps/web/tests | sed 's|^apps/web/||')
node --test scripts/ops/{plugin-tests-parallel-contract,multitable-exact-anchor-ci-wiring,multitable-d2-archive-ci-wiring,ci-realdb-yaml-input,t2gate-collision-mechanism-ci-wiring}.test.mjs
node --test scripts/ops/{multitable-d2-archive-fail-not-skip,phase5-cache-hit-rate-contract}.test.mjs
pnpm exec tsc --noEmit --skipLibCheck --target ES2022 --module NodeNext --moduleResolution NodeNext scripts/phase5-metrics-percentiles.ts
pnpm openapi:guard
pnpm validate:all
```

#7275 的回归需在其独立分支与同一主线的组合中运行。

```bash
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 tests/unit/phase5-cache-producer.test.ts tests/unit/metrics-auth.test.ts tests/unit/metrics-stream.test.ts tests/unit/rbac-permission-freshness.test.ts tests/unit/rbac-namespace-admission.test.ts src/cache/__tests__ tests/unit/platform-role-assign-command.test.ts tests/unit/platform-role-unassign-command.test.ts tests/unit/build-info.test.ts src/metrics/__tests__/dingtalk-oauth-state-metrics.test.ts
node --test scripts/ops/plugin-tests-parallel-contract.test.mjs scripts/ops/phase5-*.test.mjs
```

## 仍有条件的项目

助手建表兼容性见同步约定。后续各层保留原父子关系，按每个新提交单独检查 CI。本记录不授予合入、部署或启用许可。原生恢复、同归档两段演练、staging、回滚与清理尚无本轮运行证据，仍待平台明确复核。
