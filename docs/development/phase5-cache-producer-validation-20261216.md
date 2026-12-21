# Phase 5 缓存采样诊断验证（2026-12-16）

本地实现与回归通过。定时任务的后端进程和缺样根因尚未确认。设计见[采样诊断约定](phase5-cache-producer-design-lock-20261216.md)。

| 项目 | 固定版本 |
|---|---|
| 分支 | `codex/phase5-cache-producer-20261216` |
| 开发基线 | `39a3417a6fbe0a0521ac886ccb41b0ac2572e70d` |
| 本地代码与测试 | `fb3208c0ff7bf6c50ec133d0011a300ac6e87f2f` |
| 12 月 16 日首批定时采集器 | `a02031740700dc865d7850b307eec0400489944c` |

## 既有定时证据

此前已核实 [Nightly](https://github.com/zensgit/metasheet2/actions/runs/49698506832)、[Validation](https://github.com/zensgit/metasheet2/actions/runs/49697765298) 和 [Regression](https://github.com/zensgit/metasheet2/actions/runs/49697940978) 均为自动调度，在同一检出版本结束并失败。三份工件摘要已核对，本次未重取或重跑。RSS 为正，HTTP 检查通过，通用缓存只有声明，RBAC 三项为零，缓存断言与六项延迟断言均不可用。该批报告没有此次新增的进程信息。采集器 SHA 不能确定后端镜像，延迟由另一次抓取计算。

## 本地验证

使用 pnpm 10.33.0 和冻结锁文件安装依赖。Vitest 禁用重试，数据库与 Redis 使用测试替身。采集测试使用独立 Node 子进程、真实 Express 指标路由和 prom-client 注册表，只通过本地合成响应执行校验脚本。

| 门槛 | 结果 |
|---|---|
| Node 20.20.2 后端定向回归 | 12 个文件，173/173 通过 |
| Node 24.14.1 后端定向回归 | 12 个文件，173/173 通过 |
| Node 20 工作流契约及全部 Phase 5 脚本测试 | 64/64 通过，零跳过 |
| Node 24 缓存及必需样本契约 | 16/16 通过，零跳过 |
| Node 20 `pnpm validate:all` | 插件校验、lint、前后端类型检查通过 |
| 静态检查 | bash 语法、Node 语法、git diff --check 通过 |
| 独立审阅 | 两项兼容问题和失败路径脱敏已修复，复审及启动事件增量审阅通过 |
| 远端 CI、后端运行镜像、真实定时验证 | 未执行，未发布或部署，原生与 staging 继续等待复核 |

### 对照结果

1. 未读取的内存实现和读取一次的空实现均重现 #7240 的缓存证据形态，分母为零。前者六种事件全零，后者的 `null_bypass` 为 1。两种行为可产生相同旧证据，不能由该证据辨认历史根因。这里只复现缓存形态，未复刻历史请求流量。
2. 真实内存读覆盖未命中、写入后命中和切换空实现。Redis 同步初始化按实际回退记录为内存。独立 Redis 适配器模拟断连、正常未命中和读取拒绝，三次旧 miss 均保留，另记一次不可用和一次异常。RBAC 注入查询只记旁路，默认路径仍记单数 miss。
3. 三个本地进程分别生成指标。将空实现与内存实现的响应交换先后，每次校验仅有两次请求。报告始终绑定第一份缓存响应，独立进程代号不同，同构建摘要一致。启动事件与指标代号对应，重复注册稳定，构建读取异常返回 unknown。
4. 旧端、缺项、多个身份、重复事件、非法计数、额外标签不会合成计数。空分母仍为 NA 并阻断，五次全未中为实测 0% 并失败。79999/100000 即使显示四舍五入为 80% 仍失败，4/5 通过。延迟缺样仍阻断。
5. 仅在临时副本分别移除重复身份、额外标签、非安全整数和重复事件检查。四次均被断言捕获，原始解析器通过。阈值文件、原命中率计算脚本和工作流与基线一致。

### 先失败后修复

- 未实现时三项后端测试缺少身份及事件序列，旧采集脚本未脱敏目标地址。新增启动日志断言在记录事件前也先失败。
- 首版在导入指标模块时读取构建信息，使角色分配、撤销两组既有测试无法收集。现改为安装 HTTP 指标路由时读取一次，并验证异常回退。相邻测试已纳入上述 12 个文件。
- 目录别名下 CLI 曾输出空串，第二次请求失败曾回显正文。两项回归均先红后绿。当前校验报告中的来源地址固定脱敏，失败输出不含上游正文。未扩大到其他工作流的日志治理。
- 独立复审覆盖四个隔离进程、36 份合成采样，含并发、重复安装与身份混合。额外验证启动日志不可用时指标仍可用。

## 复验命令

在仓库根目录选择对应 Node 版本并使用 pnpm 10.33.0。Node 24 的脚本回归只执行下列两份缓存契约，Node 20 则执行完整组合。

```sh
pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 tests/unit/phase5-cache-producer.test.ts tests/unit/metrics-auth.test.ts tests/unit/metrics-stream.test.ts tests/unit/rbac-permission-freshness.test.ts tests/unit/rbac-namespace-admission.test.ts src/cache/__tests__ tests/unit/platform-role-assign-command.test.ts tests/unit/platform-role-unassign-command.test.ts tests/unit/build-info.test.ts src/metrics/__tests__/dingtalk-oauth-state-metrics.test.ts
node --test scripts/ops/plugin-tests-parallel-contract.test.mjs scripts/ops/phase5-*.test.mjs
node --test scripts/ops/phase5-cache-hit-rate-contract.test.mjs scripts/ops/phase5-required-samples-contract.test.mjs
bash -n scripts/phase5-full-validate.sh
node --check scripts/phase5-cache-producer.mjs
pnpm validate:all
```

## 后续真实归因

需在后端和采集器均已按授权更新之后，检查自然调度生成的 `phase5.json`。用进程代号和构建摘要关联同窗口的脱敏启动记录，只对同进程的可比样本求增量。无法匹配、版本未知或证据不完整时保留未确认状态。不能将新进程上的观察倒推至 12 月 5 日或 16 日，也不能用本地绿色代替 TM 验收。

## 两份响应的进程关联回归（2026-12-21 UTC）

基于 `ec48ffb12`。缓存与延迟使用两次独立响应，同一采集器版本无法证明两个响应来自同一进程。保留首次响应的诊断，第二次响应仅用于比较，报告增加 `cache_latency_sampling.process`。不增加抓取，不用关联结果替换原有 SLO 断言。

- 两个独立的合成后端使用相同构建，交换响应时均判为 `different`，报告不保留第二个进程代号。相同进程的两次有效响应判为 `same`。身份缺失、构建未知、运行时长或事件计数倒退均为 `unknown`。
- Node 20.20.2 与 24.14.1 分别运行原有缓存与必需样本契约，均为 16/16。每个双响应场景只请求两次。零缓存请求保持 NA，80% 边界与缺延迟阻断维持不变。后端生产者单测 4/4，`pnpm validate:all` 通过。
- 另用 `fe6238194` 与 #6314 的 `3ca8f948f` 在隔离目录组合预演，保留两侧用例并适配双响应测试辅助函数。Node 20 完整契约 28/28。Node 24 后端两文件 5/5，含严格检查 21 个必需样本用例且无跳过的守卫。未把任一分支合入另一分支。
- 独立复核检查身份、运行时长与六项计数的单调性。最近三份自然报告仍缺少后端进程标识，不能据此判断缺样来自空闲、旁路、异常还是采集实例不同。

## 不完整响应与缓存输入回归（2026-12-21 UTC）

`6f67f94bf` 上的合成输入中，带多余字符的计数可被当成合法数字，HTTP 204 也未在首次抓取时被拒绝。解析器和端到端报告均先复现失败。独立审阅又发现空标签与无该标签、显式 `__name__` 两组输入可把 2 次命中和 1 次未命中误报为 4/5。

- `aba2f2c51` 在 Node 20.20.2 和 24.14.1 上分别运行缓存与必需样本契约，均为 16/16，无跳过。覆盖标签转义、整值指数、重复系列、精度、下溢、计数溢出、错误状态码与报告说明。独立复核确认两组 80% 误报均改为无效且阻断。
- Node 20 上的 Phase 5 和并行工作流契约 64/64，后端 12 个相关文件 173/173。三个 shell 脚本语法检查、计数器模块语法检查与 `pnpm validate:all` 均通过。
- 未部署后端或采集器，也未补流量。合成输入只能证明采集行为，不能归因历史自然调度的缺样。
