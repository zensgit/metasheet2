# Time Machine 依赖链验证与换机交接（2026-12-18）

[设计门槛](timemachine-main-sync-design-lock-20261218.md) · [主线同步与独立诊断复审](timemachine-main-sync-validation-20261218.md)

## 固定版本和依赖

以 `603aa74a161bea00a786ac4afa200b8c20f63e3d` 为主线。下表记录代码检查点，末端交接文档单独提交。同步使用原层提交作为第一父提交，更新后的上层作为第二父提交。#6314 的说明提交紧随同步提交。没有改写旧历史。

| Draft | 基线 | 原提交 | 本轮检查点 |
|---|---|---|---|
| #6314 | main | `564ca848db` | `ad60beb2b5920c4c4be780212549abd9ea55f896` |
| #6326 | #6314 | `55d2e5ca54` | `cc6aec8717c4202cf7d978e1bbbb4905bd70fccb` |
| #6334 | #6326 | `8f2d9eba61` | `1a9797c3a46dd77cc9c03058bbc893697353c6fc` |
| #6369 | #6334 | `b1d5d43c18` | `d521519d36cfa5b6b11ada8d83cca1cfd8e3e2cf` |
| #6370 | #6369 | `2e931d0da3` | `fee931d01feb2aba326e51104be09bccdf475191` |

逐层比对 #6326 至 #6370 的原始差异，分别涉及 20、2、7、3 个路径。工作流增删行与原增量完全一致，其他原文件的 Git 对象逐一相同。#6326、#6369 各额外调整一份并行工作流契约，保留 129 个原步骤的摘要。独立审阅通过的末端代码树为 `dcd9df36c2ac2723c395dc298139f832a2cd1600`，与 #6370 代码检查点的树一致。逐层祖先检查、父提交核对和 git diff --check 均通过。

## 本地验证

| 对象 | 证据 |
|---|---|
| #6326 | 新资源步骤使并行契约 9 项失败。要求五份测试和两个类型检查精确跟随后端步骤，修正后 30/30 |
| #6334 | OFF 见证 20/20，包含历史、序列、附件元数据和文件内容 |
| #6369 | 第六个文件使原五文件断言失败。新增 wire 文件并保留两项类型检查，补齐移除和改序反例，30/30 |
| #6370 | Node 20.20.2 和 24.14.1 各 6 文件 76/76，其中各 36 项 wire。两版各通过 OFF 见证及视图写入检查 61/61，两份独立类型检查均通过 |
| 末端组合 | Node 20 的五组 CI 契约 162/162，零跳过。pnpm validate:all 通过 |

在干净的末端检出中，按两个 Node 版本分别执行以下本地合成检查。仅使用测试夹具与回环连接。

```bash
unset DATABASE_URL TEST_DATABASE_URL REDIS_URL METRICS_URL METRICS_AUTH_HEADER MULTITABLE_RECOVERY_ARCHIVE_ENABLED MULTITABLE_ENABLE_WRITER_FENCE
export NODE_ENV=test
node -v
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 \
  tests/unit/multitable-recovery-openbao-custody.test.ts \
  tests/unit/multitable-recovery-archive-remote-object-store.test.ts \
  tests/unit/multitable-recovery-remote-composition.test.ts \
  tests/unit/multitable-recovery-resource-config.test.ts \
  tests/unit/multitable-recovery-resource-launchers.test.ts \
  tests/unit/multitable-recovery-archive-object-wire-contract.test.ts
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 tests/unit/multitable-recovery-local-rollback-attachment-witness.test.ts tests/unit/multitable-recovery-archive-view-mutation-census.guard.test.ts
pnpm --filter @metasheet/core-backend exec tsc --noEmit -p scripts/tsconfig.recovery-resources.json
pnpm --filter @metasheet/core-backend exec tsc --noEmit -p scripts/tsconfig.recovery-resource-transport.json
```

工作流与项目验证按主线同步记录执行。Node 24 的启动器修正位于 #6370，不能将末端双版本结果归给父分支。Plugin System Tests 只对以 main 或 develop 为目标的 PR 自动触发，不能用其他检查代替。未重复手动触发。

## 换机

完整组合在 `codex/tm-launcher-import-20261012`。换机后先核对 #6370 最新 head 及所有父分支。若需改某一层，从该层分支接续。#7275 和 #6366 保持独立。

```bash
git fetch origin
git switch codex/tm-launcher-import-20261012
git rev-parse HEAD
git merge-base --is-ancestor fee931d01feb2aba326e51104be09bccdf475191 HEAD
git diff --stat fee931d01feb2aba326e51104be09bccdf475191 HEAD
```

本次交接预期仅多出本文。新机器需自行安装锁定依赖。Git 不含旧机私有回执、授权、凭据、数据库、APFS 归档和本地测试日志。保留原机及证据。所有 PR 继续 Draft，真实采集归因、建表兼容性和原生及 staging 验收仍待核实。平台明确复核前维持 HOLD。
