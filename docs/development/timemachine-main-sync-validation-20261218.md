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

## 2026-12-19

### 旧头的失败及归因

原 #6314 `ad60beb2b5920c4c4be780212549abd9ea55f896` 有 79 成功、9 失败、2 跳过。主线从 `603aa74a` 前进 8 个提交到 `a933175f`，与原分支有 12 条重叠路径。合并时逐项核对组织写入闭包，重新计算双方改动涉及的摘要。代码检查点为 `e0f5e7826`、`d339cb7f3` 和 `23f52f4b5`。下列本地结果按执行阶段记录，不能移作新头的远端结果。

- [Authorization Operation](https://github.com/zensgit/metasheet2/actions/runs/50251709079) 四个 PostgreSQL 版本均为 44 个 fence、17 个 fullschema、13 个 delegated、8 个 exception、1 个 role-provenance 失败。归档迁移 `zzzz20261001120000` 新增函数，`zzzz20261007120000` 改变预约保护函数体。实际目录与已登记目录不符，权限操作拒绝，浏览器也收到 503。逐版本回退两项后恢复原摘要。补入实测的五个完整目录摘要，覆盖 PG 14–17 的 UTF-8 C 和 PG 16 的 en_US.utf8/2.41。强制收集迁移中间态及漂移反例。
- [Plugin System Tests](https://github.com/zensgit/metasheet2/actions/runs/50251708572) 的四个子任务失败，汇总任务随之失败。六份单测暴露墓碑动态删除、手工 HTTP 脚本用户写入、加载关系、组织引用及安全事件登记差异。审批库同时检出组织清单及安全事件目录漂移。核对新增表、六个引用列、外键和 15 项写入摘要，助手变更后再核对其中三项。
- 归档三套夹具的 9 + 12 + 12 个失败已在隔离 PG 15 复现。21 个缺 `yjs_incarnation`，12 个缺 `sheet_permission_versions`。补真实迁移，纳入 Yjs 表快照，断言权限版本在变更、相同输入、仅改名时分别为 2、1、无行。
- 助手空表和跟进表在原逻辑下均返回 409。测试进程内的隔离合成用例现返回 201，并验证重放。独立审阅发现保存点回滚后外层事务号仍可能相同，修正后用竞争事务重建相同 ID，确认写入被拒绝。保留已有表、缺行、阻断、冲突、自动提交和隔离级别反例。

### 本地证据与复核

在隔离 Linux 工作副本使用冻结锁文件、pnpm 10.33.0、Node 20.20.2，双版本套件另用 24.14.1。使用独立的合成数据库。各组有交叉，不合计为唯一用例数。

| 范围 | 结果 |
| --- | --- |
| `node scripts/ops/permission-authorization-operation-realdb.mjs` | 修复阶段 PG 14、15、17 通过。并发运行时 PG 16 有一次返回 AUTHORIZATION_INPUT_BUSY，预期 STALE_PREVIEW。合入主线后使用全新 PG 16 单独完整运行通过。每个通过版本含 144 数据库、517 单元，并验证变体、反例及期限。运行器自身 `node --test scripts/ops/permission-authorization-operation-realdb.test.mjs` 8/8 |
| 浏览器、审批和归档 | PG 16 Chromium 2/2。安全事件模式 PG 14、15 各 12/12。合入主线后 PG 14 审批 47/47，归档原三套 149/149，相邻视图分享、保留和写入 137/137 |
| 助手与守卫 | PG 15 定向 43/43。PG 16 `node scripts/ops/business-assistant-realdb.mjs` 5 文件 71/71 零跳过。`23f52f4b5` 上六份失败守卫及六份相邻测试共 726/726 |
| 契约和构建 | 9 文件 196/196，含 Phase 5 两套 24/24。首次缺 jq，补本地工具后完整重测。`pnpm validate:all`、`pnpm openapi:guard` 通过 |
| 子分支 | 合入主线的 #6326、#6370 隔离预演各 408/408 守卫和 25/25 加载器测试。组合代码 Node 20、24 各 76/76 资源测试（含 36 项 wire）和 61/61 OFF 与视图检查。两套资源 TypeScript 配置通过，工作流 163/163 |

独立复核覆盖权限目录、组织写入、归档夹具、助手事务及子分支登记。#6326 增补远端启动器、TLS 工具的可达关系，以及五处只返回 HTTP 错误的调用。#6370 增补三个对象服务加载器引用。#6334、#6369 无额外登记。叠加 PR 的目标分支可能不触发完整 Plugin 测试，发布后按各自 SHA 查收。

### 自然调度与验收限制

下表为 UTC 定时任务。括号内为解压后 `phase5.json` 的 SHA-256 前 12 位，供定位原工件。

| 日期与采集器 | Nightly | External | Regression |
| --- | --- | --- | --- |
| 12-18 `2f5f35723` | [50206620124](https://github.com/zensgit/metasheet2/actions/runs/50206620124) (246b9f4e3e0a) | [50205859743](https://github.com/zensgit/metasheet2/actions/runs/50205859743) (9cb96a887541) | [50206084771](https://github.com/zensgit/metasheet2/actions/runs/50206084771) (e5880ea75a01) |
| 12-19 `a933175fd` | [50429356094](https://github.com/zensgit/metasheet2/actions/runs/50429356094) (4b86cd197f18) | [50428857594](https://github.com/zensgit/metasheet2/actions/runs/50428857594) (10d27cac08ec) | [50429005768](https://github.com/zensgit/metasheet2/actions/runs/50429005768) (0b1884f6dd6a) |

六次均为 4 通过、7 NA，整体失败。`cache_counter_evidence` 中通用命中与未命中仅有声明，RBAC 命中和两类未命中序列为零。可用请求总量为零，来源为 none。插件重载、快照创建和恢复的 P95/P99 均缺样。保留 80% 门槛，零请求继续阻断。

工件缺 `cache_producer`，无法关联实例、构建、运行时长和六类后端事件。现有证据不能区分真实请求不足、空实现、RBAC 旁路、Redis 状态或采集实例偏差。须等后端和采集器共同运行才可根据后续自然调度归因，且不能倒推历史。未部署、未预热、未补流。平台复核未确认，原生演练和 staging 继续 HOLD。未运行同一归档双场景，未获得真实恢复、回滚与清理证据。

### 同日追加同步 #7288

首次五层快进依次为 `455ff0613`、`985a1b84f`、`682f78646`、`834315f8c`、`117f6a9f6`。在 `455ff0613` 上本地串行完整重跑 PG 14–17，每版 144 项数据库、517 项单元和所有变体均符合运行器要求。[远端权限矩阵](https://github.com/zensgit/metasheet2/actions/runs/50433409978) 四版均成功，日志每版 11 组校验和 3 个被拒绝的变体。[Phase 5 契约](https://github.com/zensgit/metasheet2/actions/runs/50433409994) 24/24 零跳过，[外部指标校验](https://github.com/zensgit/metasheet2/actions/runs/50433410001) 的实际验证步骤跳过。

该轮 CI 期间，主线前进到 `0931ae0d1`，#6314 变为 CONFLICTING。20 个变动文件与 TM 重叠 4 个。`f2ec64d14` 合入考勤镜像的只读判定，保留两侧工作流、Vitest 排除和并行契约。唯一内容冲突在 `persisted-references.ts`。独立复算 379 行、237 个写入函数，较 `455ff0613` 仅 11 行摘要变化，涉及 7 个写入函数，其中 2 行沿用新主线，9 行使用合并后的摘要。相对新主线共 15 行摘要不同。独立比对 44 个记录写入点、172 个围栏持有点及视图登记未发现变化。

- PG 14 考勤镜像数据库 25/25，组织及安全事件数据库 47/47，六份归档数据库回归 286/286。PG 16 助手完整套件 71/71。
- 父层与组合层分别重跑 12 份守卫，各 726/726。静态组织与安全事件 73/73，写入与可达性 258/258。考勤相邻套件通过 139 项，按原有条件跳过两项仅生成基准快照的用例，OFF 快照比对已执行。
- 父层与组合层分别运行并行工作流、考勤接线、权限运行器及 Phase 5 契约，各 410/410。Node 20、24 各通过 76 项资源与 61 项 OFF 和视图测试。`pnpm validate:all` 和 `pnpm openapi:guard` 通过。

原运行结果仅归属于其启动提交，第二次快进必须重新查询对应 SHA。验收仍按上述 HOLD 执行。

### TM-01 普通建表

在 #6314 的 `fc053d166` 代码上，普通 `POST /sheets` 在归档与写围栏同时开启时于新表首次插入前调用已有表写入准入，合成 PG 14 的定向套件 19 项中 4 项因此返回 409。修复将双开新表路径绑定到同一 READ COMMITTED 事务内实际插入的表行，默认视图写入同时校验事务号、`xmin`、表与 Base 身份、存活和阻断状态。保留已有表拒绝、规范锁、跨 Base 链接约束和 OFF 路径。

隔离 PG 14 的既有 `multitable-cross-base-sheet-create-toctou.test.ts` 扩展后 21/21 通过、零跳过，包含相同 ID 并发竞争、软删和阻断行、跨 Base 链接、失败后的事务回滚及重试、隔离级别、两种 OFF 配置。新增的保存点反例在撤回首次插入后由另一连接提交相同 ID/Base 的替代表，核对不同 `xmin`，默认视图语句返回零行，HTTP 拒绝且没有残留视图或修订。`seed=true` 验证一个默认视图和配置修订、6 个字段、5 条记录、2 条公式依赖。测试清理后合成数据库无该批次的表、视图、修订、字段、记录或依赖残留，且无额外 PostgreSQL 会话。

后端 `type-check` 通过；字段围栏和视图写入清单两份守卫 92/92，通过后视图写入登记为 17 个位置、18 次写入、44 个调用方。独立审阅复核了数据库连接与事务生命周期、视图语句身份校验及两项新增反例。此处证据只覆盖普通建表入口；其余新表入口、远端新 SHA 的 CI、原生恢复和 staging 仍须分别验证。开关未启用，验收维持 HOLD。

主线再次前进到 `1ba6292c4ad4f961f41915f0357f9e79b5266a05` 后，#6314 的唯一文本冲突是组织引用登记表。保留主线新增的 `approval_records.metadata` 的 `$.targetId`，按合并后的写入闭包复核并重算 9 条摘要；登记检查全部匹配，组织引用守卫 18/18。合并后的合成 PG 14 定向回归仍为 21/21、零跳过，字段与视图守卫 92/92，Plugin CI 并行接线契约 32/32，`pnpm validate:all` 与 `pnpm openapi:guard` 通过。接线契约在 Windows 文件复制到 Linux 镜像后先因 CRLF 换行出现 13 项测试夹具失败；将镜像还原为源文件内容并规范为 LF 后重跑全部通过。远端新提交的 CI 结果须按各层新 SHA 单独收集。

### TM-01 复制数据表

在 #6314 的 `a2b1982f0` 源码上，以现有真实 HTTP 路由和全新合成 PostgreSQL 14 复现。两个开关均精确等于 `true`，含外链的源表在 `withData=false` 和 `withData=true` 下都返回 409 `RECOVERY_IN_PROGRESS`，均应返回 201。失败发生在首次写入新表前对新 ID 调用已有表准入时。依赖按冻结锁文件安装，使用 Node 20.20.2、pnpm 10.33.0 和现有 multitable-db 迁移排除项。

修复后，现有 `multitable-conditional-rule-enforce-realdb.test.ts` 入口 51/51 通过、零跳过，包含 11 项新增 G17。两个正例验证外链、数据及公式重算、排序锁集和去重重放。拒绝用例覆盖源表及外链目标阻断、已有目标 ID（有效、软删、阻断）、空置检查后发生的竞争插入，以及保存点撤回后的同 ID、同 Base 替代表。失效记录链接返回 422 后，新表、字段、视图、记录、权限、修订、成功审计和去重账本均无残留。晚期反例在第二条成功审计之后设置新表写阻断，确认视图、权限、两条成功审计和去重账本均无残留，保留独立的拒绝审计。相邻普通建表套件 `multitable-cross-base-sheet-create-toctou.test.ts` 21/21 通过、零跳过。

独立审阅在初版修复上发现两项 CI 守卫失败，本地复现。修订版将两种 INSERT 写成静态 SQL，并逐字校验 OFF 语句和既有审计载荷、写入参数。组织引用登记仅重算 `operation_audit_logs.meta` 与 `operation_audit_logs.metadata` 的复制事务闭包摘要。授权输入写入守卫 198/198，组织引用静态守卫 18/18，合成 PostgreSQL 14 的组织引用数据库对照 5/5，均零跳过。

复制单元测试及相邻写路径、准入、字段围栏和视图登记守卫共 10 份 298/298。后端 `type-check` 和额外纳入 G17 用例模块的 TypeScript 检查均通过。测试收尾时，合成夹具的 Base、用户、表、审计、账本及其他数据库会话均为零，随后清理了该批次的容器和数据卷。

这轮证据覆盖本地合成数据库上的复制入口及相邻普通建表。远端新 SHA 的 CI、原生归档恢复及 staging 验收继续分别验证，后两项维持 HOLD。

### TM-01 共享 provisioning 首建

在冻结 `a2b1982f0` 源码和独立合成 PostgreSQL 14 上，两个开关精确为 `true` 时，备料项目表／插件对象的首次 `ensureSheet` 在插入前因缺行被拒；内置模板实际 HTTP 安装返回 500。基线专用套件 7 项中 5 项失败，2 项事务与已有阻断控制通过。修复后的专用套件 8/8，通过真实模板 HTTP 201 和重复安装重放、插件对象创建及合法复用、系统种类与异插件拒绝、仅返回 `rows` 的适配器、规范锁等待和保存点后的行版本拒绝。

独立审阅指出锁内确认 ID 缺行后，若旧写者抢先插入一个未阻断的异 Base 行，初版可能在竞争落败后误复用。新增 `rowCount` 与仅 `rows` 两种适配器的真库反例均先在初版失败；改为竞争落败即拒绝后，最终专用 10 项与相邻模板真库 6 项共 16/16 通过、零跳过，赢家行不变且没有字段或插件认领。测试收尾按本批合成用户持有的 Base 先删除全部表，再删账本、Base 和用户；核对表、字段、视图、插件登记、账本与会话均无残留，并按身份清理隔离数据库、容器及匿名卷。

专用真库文件已加入 Plugin multitable-db 归档步骤、默认无数据库排除名单、缺库失败哨兵和严格工作流清单。最终源码的定向单元与权限写入守卫 341/341、组织引用守卫 18/18，均零跳过；工作流合同 56/56、后端类型检查通过。组织引用登记只重算受共享 provisioning 调用闭包影响的三项助手跟进摘要，JSON 引用路径未变。独立审阅初版提出的竞争复用及清理遗漏已在修订提交中关闭。此处证据来自共享 provisioning 和合成插件认领路径，未运行真实客户插件业务、原生恢复或 staging；远端新 SHA 的 CI 尚待验证。

### 三入口组合与夹具清理

组合源码 `8f22cdb2cbddee14d7809cf41ee5cd15c6b7d88a` 在另一份独立检出和全新 PostgreSQL 14.24 容器中应用 535 项迁移。按 CI 集成配置串行运行，复制入口 51/51、普通建表 21/21、共享 provisioning 10/10，合计 82/82，零失败、零跳过、零待办。538 张 public 表的测试前后行数差异均为空；数据库会话归零后普通删除数据库，并移除本批容器和匿名卷。清理只针对本批次身份创建的权限及版本行，受保护的操作历史通过现有清理函数处理。另一次预置共享权限与无关版本的对照运行保留了这些既有数据，同样 82/82 且行数无差异。

首次组合运行虽 82/82 通过，但全库行数审计发现 81 行夹具残留，其中部分属于原有测试。仅修改测试清理后，在相同范围复测得到上述零差异结果；这项修订未改生产运行代码。独立类型差分检查在补入项目 Express 声明后，修订前后均为同样的 11 项既有测试诊断，新增为零；项目正式 `pnpm validate:all` 在组合源码通过。组合层的 Node 20/24 资源与 OFF/视图测试及 `pnpm openapi:guard` 依据夹具清理前的相同运行代码；新远端提交仍须按实际 SHA 收集 CI。原生同归档两场景和 staging 回滚未执行，保持 HOLD。

### 2026-12-19 主线 Windows PG17 门槛

在 #6314 的 `ba0ae8ac7` 上，GitHub 对当时主线 `5ba4c2b25` 生成合并树 `f75100e3b`。[主线自身的 Windows PG17 作业](https://github.com/zensgit/metasheet2/actions/runs/50485903219/job/155777775136) 通过；[该合并树的作业](https://github.com/zensgit/metasheet2/actions/runs/50490689690/job/155792447916) 在三个合成库均完成 541 项迁移后，于首个授权全结构用例失败。主线的新守卫精确校验 Windows PG17 普通数据库所有者、完整目录指纹和 224 个扩展成员。TM 的两项归档迁移改变完整函数目录；已有 Windows 基线只覆盖迁移前的组合。

在隔离 PostgreSQL 17.12 合成库中，以普通数据库／public 所有者应用全部 541 项迁移，两个指定用例均复现预期 HTTP 200、实际 503。只读 repeatable-read 目录读取沿用生产查询及排序。将区域设置仅投影为已测的 Windows 值后，迁移前摘要和 224 成员摘要与主线原有固定值逐字匹配；双迁移的完整目录产生新的精确摘要。新增结构夹具同时复现既有 PG17 C 区域设置下双迁移摘要。守卫仅登记原 Windows 基线与双迁移完整基线，继续要求同一扩展成员证明、普通表所有权、完整 D21；单项迁移、函数体变化、所有权变化、成员缺失均被拒绝。新增正反例修复前 2 项失败，修复后授权守卫 193/193、相邻 6 文件 241/241。独立 C 区域设置的常规全结构集成 17/17 通过；3 项既有条件用例未纳入该运行。隔离库按身份清理。Windows 原生绿色仍须由新 head 的同名 CI 作业确认。

同期 #6326 的集成守卫在备料助手测试末尾见到加载提示，原因是测试等待裸字符串 `17` 时可能命中旧报告读取时间。两处断言改为完整的新查询答案，保留迟到 403 不能清除新答案的验证；没有改组件。Node 20 整文件 58/58，通过后目标用例在独立进程重复 20/20。该测试修复与主线同步一同进入父分支，再逐层同步四个子分支。

父分支合并 `5ba4c2b25` 时无文本冲突；合并树与 GitHub 的 `f75100e3b` 仅差上述备料助手测试。四份重叠的 OpenAPI 生成物经 `pnpm openapi:guard` 重生成后无差异。合成 Node 20 上，授权守卫 193/193、备料助手 58/58、`pnpm validate:all` 通过。此处不包含 Windows 原生通过、TM 原生归档恢复或 staging 验收证据。

首次发布的合并头 `b04a2766f` 在[原生 Windows PG17 作业](https://github.com/zensgit/metasheet2/actions/runs/50493450404/job/155800973292)通过：三个隔离数据库各应用 541 项迁移、零待执行，授权、审批、Web B7 60/60 和浏览器 B4 8/8 均通过，作业的停止清理步骤成功；日志未单列残留普查。Linux PostgreSQL 14–17 授权矩阵及 multitable 真库 4,436 通过、2 项既有跳过，其中三入口 82/82 和归档恢复 149/149 零跳过。单元任务的 Phase 5 嵌套守卫通过，约 106 秒；四组见证测试 99/99 通过，但整个单元任务在组织引用 E11 守卫检出一条摘要漂移后失败。

漂移仅在 `admin_login_grant_command_receipts.result` 的 `insertConsumedGrantBundle` 写入闭包：主线登记摘要 `682177c1…`，加入精确 Windows 目录守卫后实际为 `088c0b0a…`。独立闭包差分的 645 个声明里 644 个逐字相同，唯一变化是 `inspectAuthorizationOperationSchema`；JSON 写入仍为 `grants[{grantId,ordinal,userId}]`，引用路径不变。只更新这一条固定摘要，保留 E11 的新增引用字段变异反例。修复前定向守卫 17/18，修复后连同相邻授权文件 241/241、零跳过；后端类型检查、测试清单类型检查和定向 ESLint 通过。该新提交仍须按实际 SHA 收集完整远端 CI。

## 2026-12-20 恢复后刷新关联公式

父层 `214d37ad2` 与主线 `b9ae4cab3` 的合并检查点为 `0473cadbd`。唯一冲突在 `apps/web/tests/StockPreparationBoardAssistant.spec.ts`，采用主线对状态段落正文的两次精确断言。修复提交为 `659b43241`。所有数据库输入均为本地合成数据。

### 回归证据

`packages/core-backend/tests/integration/multitable-exact-anchor-route-wiring-realdb.test.ts` 的 `RECOVERY-FANOUT` 覆盖五个场景。首次运行中，后台重算、手动回退、阻断后重试都把源公式更新到 11，依赖它的关联行仍保留旧值，预期为 12。独立审阅补充两条反例，初次修复后都复现了错误。空表达式留下的旧值被传播，关联行从 888 变为 101。多行恢复中只修改备注的行被错误重算，77 变为 21。修复后五项通过，关联阻断时源值回滚且不发通知。第二轮独立复审通过。

| 核验范围 | 本地结果 |
| --- | --- |
| PostgreSQL 14、Node 20.20.2 | 精确锚点路由、公式与关联读写三个文件 85/85，含以上五项 |
| 归档恢复作业 | 默认 WSL 挂载下，改用隔离 Unix 套接字后 48/49 通过，包含提交前、后两个进程退出场景。唯一失败是托管目录挂载准入，原样选择该用例，在独立 ext4 文件系统通过 1/1。共覆盖 49 个用例，分两次取得 |
| 前端和后端 | 前端 8 文件 449/449，后端单测 13 文件 367/367，父层工作流契约 57/57 |
| #6370 组合预演 | 源码树 `35e4bfa29`。Node 20.20.2、24.14.1 各 142/142，工作流契约 100/100，另在隔离 ext4 下验证存储、清理及依赖闭包 146/146。两份资源类型配置通过 |
| 工程检查 | pnpm 10.33.0，冻结锁文件。`pnpm validate:all` 和 `pnpm openapi:guard` 通过，四份生成物不变。额外纳入 Express 声明的定向测试类型检查通过 |

独立 ESLint 全文件检查仍报四处既有错误。与 `0473cadbd` 逐文件核对规则和消息，`record-write-service.ts` 有三处 `no-useless-catch`，`univer-meta.ts` 有一处 `no-extra-semi`，本次没有新增错误或警告。首次通过端口转发运行的两个大样本子进程仅报告通用失败，无法由此确认根因。未调整租约、超时或挂载检查。两套套接字测试库退出前的归档作业、派生任务和其他客户端计数均为零。临时数据库容器和文件系统已释放。

上述结果仅覆盖本地代码与合成回归。远端新提交的 CI 须另行确认。指定设备上的同一份 5,001 条归档双场景、实际回滚和 staging 仍保持 HOLD。Phase 5 仍按自然工件及同窗口后端身份判定。

## 五层 Draft 更新前的逐行回归（2026-12-21 UTC）

基线 `b31191d96`，修复 `6f7ef78d5`。在隔离 PostgreSQL 14 上用合成记录复现并修正以下三项，均保留失败断言。

- `RESET PAIRS` 通过实际重置路由捕获删除事实并交给归档派生处理器。两行通过不同链接指向同一删除目标。原分组导致无关公式被重算。修正后两行各自仅更新命中公式，另一列分别保留 88 和 77。
- `RECOVERY-PARTIAL` 分别在源表和关联表的第二次公式写入注入失败。源表首行已写入 11 时，下游现在得到 12。关联表首行已成功时仍有只含标识的通知。两条路径都保留失败行的旧公式，不传播未写入值。
- 独立复核检查了同表多组的持久化和解码、逐行回调范围、单条 PATCH 及严格模式抛错。关联表补例在第一次修正后仍能复现，修正后复审通过。

| 本轮实际运行 | 结果 |
| --- | --- |
| 真实库路由及公式 | exact-anchor 路由和两个 formula-over-lookup 套件 88/88，含回滚和阻断重试 |
| 写入、权限和相邻回归 | 7 个文件 278/278，另 6 个文件 119/119。定向测试类型检查和 `pnpm validate:all` 通过 |
| 四层子分支组合 | 在修复上叠加原四层的 31 个差异文件。资源、启动器和回滚见证共 8 个文件，Node 20.20.2 和 24.14.1 分别 119/119。两份资源类型配置通过，Plugin 并行契约 32/32 |
| 归档恢复作业 | 全套 49/49 在独立 ext4 和隔离 PostgreSQL 14 上一次通过，无重试或跳过。包括提交前、提交后确认前的进程退出与重启，以及持久对象重新打开。临时挂载已释放 |

这是合成回归。指定设备上的原生双场景演练、受控 staging 和 Phase 5 同窗口运行证据仍待确认。远端 CI 以五层各自的新提交为准。

## 回滚回执下限回归（2026-12-21 UTC）

`3ca8f948f` 和 `cddcda106` 各自叠加 `6956e3540` 预演。两版的子进程原本已按本层清单核对表，但父进程与最终配对都接受 6。仅注入合成回执，未发现真实演练误判的证据。

- 在两版上，修改前各有三项失败。父进程收到少一张表的完成消息仍会接受，最终配对在进程退出场景或陈旧工作进程场景少一张表时都会给出 PASS。
- `e9b1194be` 统一读取清单下限。#6314 为 7，完整组合为 10。Node 20.20.2 和 24.14.1 各自执行 8 个相邻单测文件，父层各 131/131，完整组合各 142/142。每个版本和每层另做 84 次纯函数双向边界检查。两层验收脚本类型检查和父层 `pnpm validate:all` 通过。
- 独立审阅核对了模块加载、消息校验、两侧下限、失败退出和清理逻辑。实际 APFS、数据库演练及 staging 均未执行，原有 HOLD 保持。

## AOI-14 与组织引用检查（2026-12-21 UTC）

`078cb1110` 将主线 `b00512580` 合入 `ddebe79b6`。唯一冲突在 `persisted-references.ts`。用父分支原清单核验合并代码时，238 个绑定中有 3 个不匹配。复核实际写入后，仅重算 `approval_instances.metadata`、`approval_instances.policy_snapshot` 和 `multitable_automation_approval_bridges.trigger_event` 的摘要。独立复算与提交逐项一致，另 13 个文件与主线完全相同。

- 组合层的 E11 真实字段变异测试在 Node 24 上收到空输出。单独执行子进程确认该 CommonJS 模块没有可用的同名导出。`359a9283c` 通过当前 Node 和 tsx 加载真实模块，在解析结果前检查退出状态。独立审阅确认变异前后的输出断言和摘要拒绝断言均保留。
- 在父层和完整组合层，Node 20.20.2、24.14.1 各跑 6 个文件，每次 145/145。包含引用清单、取消轮次、恢复消息和双目标回执检查。定向 TypeScript 检查、组合层验收脚本类型检查及父层 `pnpm validate:all` 通过。
- 隔离 PostgreSQL 14 的组织引用及取消轮次两份集成测试 30/30。确认临时引用库余数为零，并关闭一次性合成数据库。主线带入的前端 4 个文件 107/107，开关清单 101/101。未启用 TM，原生演练及 staging 仍为 HOLD。

## 手动恢复回执和清理许可（2026-12-21 UTC）

在 `3a39cf0e5` 和 `b7b44e7b2` 上，父进程收到成功后又收到重复完成、其他代次完成或失败，仍可能按成功处理。两个版本各复现 3 项失败。反向验证还发现先收到附带清理进程标识的失败，再收到成功、重复失败或缺少关闭事件时，原清理判断不够严格。

- `6255856b2` 在两层各跑 9 个回归文件。Node 20.20.2 和 24.14.1 下父层各 145/145，完整组合各 156/156。两层验收脚本的类型检查、父层 6 个相邻文件 409/409 和 `pnpm validate:all` 均通过。
- 另用本地 Node 子进程发送合成消息。每个场景分别发送单次成功、单次失败和两条终态的四种排列。两层、两个 Node 版本共 48/48，验证返回值或拒绝、进程跟踪和缓冲区清零。独立复核覆盖了首条回执为失败的清理路径和跨事件循环的第二条回执。
- 这些检查只验证回执处理。没有使用真实归档、打开 TM 或执行 APFS 和 staging 验收，原有 HOLD 继续有效。

## PostgreSQL 15 异常审计回滚的偶发失败（2026-12-21 UTC）

#6326 的 `80d8ae1e7` 有两次自动检查，基线均为 `1891942cc`，实际检出均为 `0111583d2`。[首次运行](https://github.com/zensgit/metasheet2/actions/runs/50811393258/job/156810186767) 在前三个注入点后出现一次针对用户表的 NOWAIT 锁冲突，`exception-audit` 报一项失败。[另一次运行](https://github.com/zensgit/metasheet2/actions/runs/50811396661/job/156810201333) 执行到第四次注入并通过。未手工重跑。远端没有保留失败断言详情或持锁者信息，无法判定锁来自自动维护。

- 在合成 PostgreSQL 15 上跑原版驱动成功，单独观测到用户表的自动分析。另用测试连接在事务内执行 `ANALYZE public.users`，确认持有维护锁并延迟 650 毫秒释放。原版返回 409，未到注入点，索引为 −1。
- 只在本地叠加 `1b128feba` 的夹具调整。同一提前持锁的反例到达预定审计故障，返回 503，所有回滚断言通过。在准备完成后再持锁，命令仍返回 409 且测试失败。延长原持锁时间到 4.2 秒，准备阶段按 3 秒超时失败。去掉实验用持锁连接后，原测试通过。
- 四个独立合成实例分别使用 PostgreSQL 14、15、16、17。各自的防跳过检查 8/8，授权驱动完整通过。每版基线集成 138 项通过、6 项按契约条件跳过，单元基线 522 项通过。每个指定变体只执行其唯一目标，三项变异均按预期被拒绝。相邻事件表检查 12/12、目录检查 30/30，均无跳过。`pnpm validate:all` 通过。
- 独立复核确认变更仅涉及专用夹具，未改命令锁、超时策略、注入点或断言。五个本地临时数据库容器均确认无活动客户连接，只含预期测试库，已停止并移除。该本地验证不能替代远端结果、原生演练或 staging。

## 备料合入主线后的锁顺序和组织引用（2026-12-22 UTC）

主线 `5c058ff16` 与 #6314 的 `4e6e4fd73` 在表行锁清单和组织引用测试中冲突。合并提交 `a413b8bc4` 保留两边的判定。独立复核发现，持写租约的备料补量和扣减会在取得规范表锁之前锁定表行。归档所有者复核的顺序相反。修复提交为 `836258864`，对应[同步约定](timemachine-main-sync-design-lock-20261218.md)。

### 失败复现

- 以 Git 树 `e36156abd` 运行八份后端守卫，524 项通过，唯一失败是扣减凭据的 `execution_proofs`。分别展开主线与合并版本的 `verifyEvidence`，各有 473 个声明，仅 `provisioning.ts` 的 `loadActiveSheet` 不同。归档首建路径会额外校验事务、阻断状态、Base 和插入版本。复核 `stock-preparation-selected-reduction.ts` 的证明构造和落库后，仅重算此项摘要，保留记录及判定两个引用。Windows 默认导出的 CRLF 副本曾额外报错，以上数字仅取与 Git 树逐字节一致的副本。
- 新增单测在修复前有两项失败。项目共享锁之前没有规范锁和持久阻断查询，遇到 `archiving` 仍调用观察回调。隔离 PostgreSQL 14 的第二条连接也能在观察期间取得同一规范锁。修复后该连接在观察期间和事务提交前都取不到锁，提交后和无租约读取期间都能取得。此反例验证取锁条件和顺序，未人为制造生产死锁。

### 本地合成回归

| 范围 | 结果 |
| --- | --- |
| #6314 父层 | 原八份守卫 525/525。派发上下文 29/29，含跨表租约、归档阻断、只读和非精确开关值。相邻测试 556 项通过，6 个仅用于生成考勤基准的用例按条件跳过 |
| 真实数据库 | PostgreSQL 14 的备料选中派发 85/85，组织引用及考勤镜像 72/72。完整组合另用 PostgreSQL 15、16、17 分别定向跑新增的双连接用例，各 1/1。后者每版只选这一项 |
| 前端与工程 | 工作台、恢复和备料 13 个文件 968/968。`pnpm validate:all` 和 `pnpm openapi:guard` 通过，OpenAPI 再生成无差异 |
| 四个子层 | 逐层核对原有 23、4、8、5 个文件的增删内容，累计差异涉及 31 个文件。完整组合源码树 `8d8c17aaf` 在 Node 20.20.2 和 24.14.1 各跑 458/458，Node 24 另跑组织引用 18/18。Phase 5 和插件工作流契约 75/75，三份恢复脚本类型检查通过 |

额外把测试文件和它们跨包引用的前端代码纳入临时 TypeScript 配置。主线 11 条诊断，候选 10 条。按文件、源码行及错误消息对照，无新增，保留的数组判断消除一条 `writer.kind` 错误。该扩展检查仍有既有类型问题，未计入通过项。

独立复核确认双开路径先检查同表租约，再取规范锁并查阻断，最终写入仍复查。范围外仍需关注单开写围栏、紧急关停清理与派发并发的锁顺序，以及备料路由将阻断异常映射为通用 500 的行为。未修改运行环境开关、连接真实业务数据或执行原生演练。新提交的远端 CI、Phase 5 自然调度归因及受控 staging 均需另行核验。

## 单开写围栏、HTTP 拒绝和备料引用（2026-12-22 UTC，后续修复）

验证代码为 `381e3be93`、`e7b29fea4`。父层源码树 `8ebee1dbd`，与 `2467a36dc` 本地合成后的源码树 `049161134`。按两侧分别比较二进制补丁，新增 11 个文件的改动和四个子层合计 31 个文件的改动均保持原样。独立 Phase 5 组合不在这两棵树中。

- 单开围栏时，旧实现允许第二个连接在派发观察期间取得规范锁，跨表租约也未被提前拒绝。独立复核再用带空格的大写值复现旧写路径与派发锁序不一致。修复后分别验证单开、双开、旧写路径兼容值三组。普通读取期间和事务提交后，第二连接仍可取得锁。单测另核对 SQL 顺序、无租约、关闭写围栏和拒绝跨表租约。
- 先通过真实注册的补量和扣减路由复现通用 500。隔离库将合成表置于 applying，验证早期归档检查和后期写入检查均返回固定 409，且记录、待确认项、业务回执和相应审计不变。解除阻断后原命令仍可执行。另测吞掉异常仍无法提交、仿造同名同码异常不转换，以及布尔值缺失、非布尔值和服务端失败时保留核验入口。
- 对保留和选中暂缓写入的登记引用、委托事件和待确认项的行与根记录分别做变异。旧摘要漏报，绑定实际生产者后能检测改动，工厂成员缺失或重复均拒绝。只更新了三条 JSON 摘要和审计主体目标说明。

| 隔离回归 | 结果 |
| --- | --- |
| 父层 9 份后端测试 | 565/565，含派发上下文 36 项及组织引用 22 项 |
| PostgreSQL 14 | 选中派发全套 87/87，组织引用和考勤镜像 72/72 |
| PostgreSQL 15、16、17 | 每版从同一套件选取 6 项，分别 6/6，其余 81 项未选 |
| 前端 | `StockPreparationRefreshChangePlan` 和 `StockPreparationRefreshQueue` 合计 444/444 |
| 四个子层组合 | Node 20.20.2 和 24.14.1 各 465/465。Node 24 另验组织引用 22/22。采样与工作流契约 75/75，三份恢复脚本类型检查通过 |
| 工程检查 | 父层 `pnpm validate:all`、`pnpm openapi:guard` 均通过，OpenAPI 无再生成差异 |

额外将测试和跨包依赖纳入临时类型检查。前端用例零诊断，带 DOM 的后端定向配置在基线和候选上均有 10 条相同的既有诊断。仅后端环境及额外包含所有 src 测试的探查也有既有诊断，未出现候选新增错误。未将这些额外检查计为通过。关闭写围栏后的紧急清理并发不在本次取锁验证中。未启用实际开关、访问客户或执行原生及 staging 验收。

## 第二批自动检查与目录守卫（2026-12-22 UTC）

#6314 在 `cb65ed65a` 的[后端单测](https://github.com/zensgit/metasheet2/actions/runs/51049366339/job/157621961649)实际检出 `a5ea727b4`。主批次 38414 项通过、2178 项跳过、共收集 40677 项。安全事件目录守卫的 47 个结果缺失，日志中出现未处理拒绝和运行器错误，两处均为 `Timeout calling "onTaskUpdate"`。同一轮派发上下文 36 项和组织引用 22 项均有通过标记。汇总随单测失败，覆盖率未运行。

- 在隔离 Node 20.20.2、Vitest 1.6.1 的单工作进程中，旧版普通运行也能通过，但 50 毫秒心跳曾间隔 102114 毫秒。定时探针只记录事件循环调度间隔，不改变测试超时。
- 两组对照使用同一组 3896 个登记文件、同一清单和工具版本。临时 `beforeAll` 等待 25 毫秒，使起始任务更新送出。临时报告器在第一笔 `onTaskUpdate` 等待 100 毫秒后返回，其余即时返回。两组均确认首次上报在扫描开始之前、首次回执在扫描开始之后。临时探针未加入日常测试。
- 旧版复现两条同名错误，47 项无结果，工作进程心跳最大间隔 96336 毫秒。修复 `406dffe6e` 后，报告器完成 49 次更新，47/47 通过，最大间隔 8687 毫秒。该对照支持工作进程调度受阻的解释，未测量远端进程本身的调度延迟。
- 独立审阅确认断言和扫描范围不变。常规配置下相邻五套测试 493/493，其中目录守卫耗时 123 秒仍完整交回 47 项结果，`pnpm validate:all` 通过。每项额外等待 20 毫秒，全套合计 940 毫秒。单个用例内的同步工作仍占用事件循环。
