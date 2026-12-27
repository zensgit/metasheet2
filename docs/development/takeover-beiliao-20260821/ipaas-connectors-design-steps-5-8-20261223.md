# iPaaS 线第 5–8 步设计：HTTP 只读进规则、连接器清单、表达力、多人与凭据

> **日期**：2026-12-23。**状态**：owner 2026-12-26 同意合入。正文是 12 月 23 日的设计原稿，没有逐条改写；做了哪些以下面的「落地情况」为准。
> **性质**：R-94 线内的 ADR 级交付，§4 每一行是一张任务卡的出处；不是平台设计的新版本（v9.1 冻结不变）。
> **基线**：工作树 HEAD `4f8ecde976`（本地合成树）。文中 `path:line` 都在这棵树上逐条核过；main 前进后以 rebase 后重核为准。插件路径省略前缀 `plugins/plugin-integration-core/`，core 路径省略 `packages/core-backend/src/`，前端路径省略 `apps/web/src/`；`multitable/` 两边都有，连字符文件名在 core，驼峰文件名在前端。同一段里第二次提到同一个文件时只写文件名或 `:行号`。
> **相关**：`adr-ipaas-steps-s1-s4-20261116.md`（下称 ADR）、`connector-consolidation-plan-20261223.md`（下称收敛计划）、`decision-register.md` R-42（`:51`）、R-76（`:81`）、R-87（`:92`）、R-94（`:99`）、R-95（`:100`）、R-99（`:104`）。**R-114 不在本树的登记册里**（本树止于 R-113），内容读自分支 `claude/register-ipaas-connector-rulings-20261223`。

**落地情况（2026-12-26）**

| 步 | 已在 `main` | 没有做 |
|---|---|---|
| 5 HTTP 只读进规则 | H1（#7413）、H2（#7416）、H3（#7426，还没有接线）、H5（#7418） | H4a、H4b、H6：目前没有客户要接 HTTP，等有了再做 |
| 6 连接器清单 | M1（#7454） | M2（草稿 #7414）、M3、M4、M5：同上 |
| 7 表达力 | E1（#7415）、E2（#7419）、E3（#7423） | E4、E6：等第一条真实规则说明要逐行读还是翻页；E5 随第 5 步 |
| 8 多人与凭据 | C1、C2（#7437、#7458）、C3（#7441）、C4（#7457、#7473）、C5（#7436，还没有接线） | C6、C7：随第 5 步；C8：等宜搭首发稳定，另批 |

新开关都默认关。

**固定边界（全文适用，各节不再重复）**

- K3 的保存、提交、审核永久禁止；对外写入默认关；宜搭发送只走现有审批入口。**本文四步都不新增对外写入。**
- 读到的值不进数据库、日志、指标、报错；失败原因是闭合清单，本文不往 `STEP_OUTPUT_REASON_OUTCOME`（`multitable/automation-step-outputs.ts:478-516`）里加新原因，只加闭合的 `errorClass` 常量。
- 每个新开关默认关、只认原文 `true`、登记到 `scripts/ops/global-history-flag-manifest`；一个开关只管引入它的那个切片的行为，后续切片要扩大「开关已开」时的行为就另加开关。
- 规则只能建在登记的备料项目表上（`multitable/automation-call-connection-run.ts:219-220`），本轮不放开。
- 不嵌入 n8n 代码；不引入新的运行时依赖（本文没有一处需要）。
- 备料线在用的行为不能变；会碰到共用代码的切片在 §4 标「备料会签」，并要求「开关关时字节不变」的回归证明。

**前置步骤（别处设计，本文只写依赖）**

| 前置步骤 | 本文对它的依赖 |
|---|---|
| 第 2 步「读到的结果写回本表，先由人点确认」 | 第 7 步的逐行只定义在读步骤上；写回动作是否接受 `each`、一次确认多少行，由第 2 步自己定。第 7 步的 `onError: continue` 之后**不再执行任何写或发送**，所以对写回是安全的缺省。 |
| 第 3 步「失败通知与补跑」 | 第 6 步的 429 退避只在一步之内；一步之外的重试全部交给补跑，本文不做步骤级重试。逐行与翻页都是「整步成功或整步失败」，补跑重读整步（读是幂等的）。 |
| 第 4 步「规则调管道真跑」 | 第 8 步把「这次读用哪个主体」收进一个函数；管道真跑如果经同一批连接读，必须走这同一个函数。本文不设计管道一侧。 |

本树的接管目录里没有找到这三步的设计稿（§6），上表是按步骤名做的假设；它们的设计出来后要回头核这张表。收敛计划的编号与本文不同：它的「第 5 步」是这里的前置第 2 步，它的「第 4 步：抽出宜搭连接层」（`connector-consolidation-plan-20261223.md:89`）是本文 C8 的开工条件。

## 1. 目标与非目标

**第 5 步：HTTP 只读进规则。** 目标：已登记的通用 HTTP 连接能在规则的「调用连接」步骤里读，读的只能是集成管理员批准过的那一个请求；交付 ADR 已锁定而未落地的三件事——严格传输（不跟随跳转、只去登记的地址、实际请求等于批准的请求）、系统侧配置不得改写已批准的请求、换地址必须重填凭据——再加响应大小上限、目录里的 HTTP 读取设置面板和「谁能用」的规则。非目标：POST 读、路径参数（键只能作查询参数）、跨源的令牌端点、把「不跟随跳转」改成适配器对所有调用方的缺省行为（ADR `:928` 的拉入条件未满足）、K3 与桥两个种类的准入。

**第 6 步：连接器清单。** 目标：加一个只读 REST 系统只需要一份声明式清单、一份测试夹具和索引里的一行；清单随产品发布，由它生成连接预设与读取配置**草稿**（草稿仍由人批准）；连接目录与规则编辑器对「这个种类能做什么」的判断改读服务端描述，不再各自写种类字面量。非目标：用户上传清单、连接器市场、清单里出现任何代码或表达式、写操作、宜搭清单（R-76 不做服务端模板库）、守卫代码里的种类字面量收敛（写闸、K3 永久围栏、封存导出、授权名册故意保持字面量）。

**第 7 步：表达力。** 目标：四个互相独立的能力——每步出错策略、分支条件引用步骤输出与分支内的读步骤、对上一步的每一行再读一次、一步读完多页；编辑器仍是自上而下的线性步骤（R-99）。非目标：自由画布、子流程、代码步骤、并行分支里的读、步骤级重试、逐行里「跳过失败的行」、既有动作引用步骤输出（ADR `:923`，属前置第 2 步）。

**第 8 步：多人与凭据。** 目标：连接的所有者可以把连接共享给同租户内有集成读权限的成员，别人的规则经它读时用所有者的数据面身份；把宜搭专用的令牌缓存的内核抽成通用的「应用凭据换令牌」，供清单连接使用；连接密钥轮换做成「先测后换」。非目标：工作区成员模型（本树没有，见 §2.4）、按人授权、加密主密钥与盐的重加密（宜搭轮换 ADR `adr-yida-credential-rotation-20261121.md:3` 已写明另立方案）、授权码式 OAuth、现在就改动 `lib/yida-*`。

## 2. 逐步设计

### 2.1 第 5 步：HTTP 只读进规则

**现状**

- 准入表只有 SQL 只读源（`lib/connection-call-admission.cjs:16-18`），`http` 得到 `kind_not_admitted`（`:49`）；向导据服务端的 `automationCallable` 显示「暂不可在流程中使用」（`lib/http-routes.cjs:4676`，`components/integration/IntegrationConnectorWizard.vue:132-136`）。
- 传输：适配器调 `fetch` 不带 `redirect`，即跟随跳转（`lib/adapters/http-adapter.cjs:292-297`）；响应整包读入、没有大小上限；非 2xx 的错误对象带着响应体（`:329-335`）；配置读的超时只是赛跑，不中止底层请求（`lib/read-source-read-runtime.cjs:430-434`）。
- 系统侧能改写请求：叠加是「存量在前、批准在后」的合并（`lib/read-smoke.cjs:348-352`），而适配器先取对象条目自己的 `path` / `method`，再并入它的 `query` / `headers`（`http-adapter.cjs:409-423`）；「读完没有」取自对象条目的 `nextCursorPath` / `donePath`（`:427-431`）。这些键都在登记系统里，不在批准的配置里。
- 换地址不要求重填凭据：更新分支只查种类与角色不可变、SQL 连接不可变（`lib/external-systems.cjs:888-907`），不带 `credentials` 就保留旧密文（`:986-988`）。在 `plugins/`、`packages/core-backend/src`、`apps/web/src` 里搜 `CREDENTIAL_REBIND` 无结果，ADR §7.5（`:667-688`）的规则没有落地。
- 入口的闭合选项里没有 `transport`（`lib/http-routes.cjs:2218`），建适配器时只传主体（`:9380-9392`）；适配器工厂本身接受注入的 `fetchImpl`（`lib/contracts.cjs:223-234`，`http-adapter.cjs:228`）。
- 谁能用：登记表没有创建者列（`packages/core-backend/migrations/057_create_integration_core_tables.sql:19-35`），`external-systems.cjs` 里搜 `created_by|createdBy` 无结果。SQL 的归属靠服务端盖的 `dataSourceOwnerId`（`external-systems.cjs:34`），准入时比对（`connection-call-admission.cjs:63`）。HTTP 的已批准读今天对同租户所有读档用户开放——工作台读入口只要求读档（`http-routes.cjs:9876-9877`）。
- 目录卡片的「设置读取」只对 SQL 显示（`components/integration/IntegrationConnectorCard.vue:94-101`）；规则编辑器按种类字面量筛可选的读（`multitable/callConnectionAuthoring.ts:873`）。
- 原因词表已为 HTTP 留好位置（`automation-step-outputs.ts:478-516`），前端标签也有（`multitable/callConnectionStepView.ts:21-60`）。

**方案**（1–3 交付 ADR 已锁定的契约，4–7 是本文新增）

1. **严格读传输。** 新文件 `lib/strict-read-transport.cjs` 包一层 `fetch`，对每次出站做四件事：`redirect: 'manual'`，见到 3xx 即拒；请求的 origin 必须等于登记系统的有效 origin（请求头里若带 `Host`，也必须是登记的主机）；方法、规范化后的路径、查询参数名必须落在由**批准的配置**算出的那一组里；响应体按字节计数读，超过上限即取消。入口的闭合选项加 `transport`，只认原文 `'strict'`（`http-routes.cjs:2208-2210` 的注释已预告这次加宽要带自己的拒绝测试）；服务固定传它；入口对 `http` 的自动化读没有 `'strict'` 就不建适配器。包装把一份新的 `Response` 交给适配器，适配器代码一行不改。
2. **系统侧不得改写已批准的请求。** 被批准的读引用的那个对象，在登记系统里的条目只允许带 `label`、`operations`、`schema` 三个键；多出任何键即 `skipped(system_overrides_request)`，`describeRead` 查一次、每次调用再查一次，拒绝而不是替换。这比 ADR `:225` 的黑名单（`path` / `method` / `query` / `headers`）更紧，是有意的：`recordsPath` / `nextCursorPath` / `donePath` 不改请求，但能让一次没读完的读看起来读完了。
3. **换地址须重填凭据（ADR §7.5，原切片名 S1-c）。** 有效 origin（协议、主机、端口）变了，同一次请求必须带 `credentials`，并对库里已有的每个认证材料键（`http` 是 `headers`、`apiKeyHeader`）逐项表态，否则 409 `EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED`。**本文只交付 `http` 一行**；K3 与桥两行会改变备料在用的更新行为，随各自种类准入另开切片并会签（§5 Q6）。
4. **「批准的配置」成为这次读的完整描述。** 读取配置加两个可选键 `nextCursorPath`、`donePath`（仅 `http`，形状同容器路径），由叠加带给适配器；它们进内容键，改了就是新版本，规则得到 `operation_changed`。
5. **谁能用：给 HTTP 连接盖所有者。** `http` 系统新建时由服务端把请求主体盖成 `config.connectionOwnerId`（登记处已经拿得到主体，`http-routes.cjs:9657`）；此后任何一次提供 `credentials` 或改动认证材料键的更新，都把所有者改盖成这次的请求主体——**所有者就是最后一个提供认证材料的人**，别人替你换了密钥或认证头，你的规则会停下来等你确认。准入沿用现有那一行比对：规则创建者不是所有者即 `system_unavailable`。没有戳的存量 `http` 连接在规则里不可用，直到有人重填一次凭据。
6. **响应上限与真正的中止。** 上限是常量 4 MiB，不可配置：先看 `content-length`，再边读边数（做法同 `lib/yida-token-exchange.cjs:184-190`）；包装自带截止时间并与入口的 `signal` 合并，到点中止请求，在途名额才会真的释放（`http-routes.cjs:9417-9420` 写明名额在源调用落定时才放）。
7. **HTTP 读取设置面板。** 仿 SQL 面板的「选表 → 选列 → 试读 → 保存 → 批准」（`components/integration/IntegrationSqlReadConfigPanel.vue:11`）：路径 → 单条或列表 → 键字段 → 容器路径 → 列 → 试读 → 保存 → 批准。方法只给 GET。开关开着时试读走同一个严格传输，「试读看到的」就是「规则里读到的」。地址是明文 `http:` 时给醒目提示，不拒绝。

**数据结构与接口**

```js
// lib/strict-read-transport.cjs（新，纯库）
createStrictReadFetch({
  fetchImpl,                 // 真实 fetch；只有入口能传
  origin,                    // new URL(config.baseUrl || config.url).origin
  allowed: { method: 'GET', pathname, queryKeys },   // queryKeys = [keyField?, 'limit', 'cursor']
  maxResponseBytes,          // 常量 4 * 1024 * 1024
  deadlineMs, signal,
}) // → { fetch, facts }；facts = { outbound: number,
   //      refusal: null | 'redirect_refused' | 'origin_refused' | 'request_not_allowed' | 'response_too_large' }

// lib/http-routes.cjs:2218 —— 闭合选项加一项，值只认 'strict'
GOVERNED_CONFIGURED_READ_OPTION_KEYS = ['signal', 'checkpoint', 'readPurpose', 'readRun', 'rowCap', 'transport']

// lib/connection-call-admission.cjs:16-18 —— 准入表加一行；ownerBound 改成指明用哪个键
'data-source:sql-readonly': { rowSource: 'adapter_records', pages: false, ownerKey: 'dataSourceOwnerId' },
'http':                     { rowSource: 'raw_containers',  pages: false, ownerKey: 'connectionOwnerId', methods: ['GET'] },

// lib/external-systems.cjs:34 —— 服务端自有键加一项；客户端送来的值在归一化处丢弃
SERVER_OWNED_CONFIG_KEYS = new Set(['dataSourceOwnerId', 'connectionOwnerId'])

// lib/read-source-config.cjs:66-77 —— 允许键加两项；normalizeReadSourceConfig 同步（两处缺一不可，见 :70-73）
'nextCursorPath', 'donePath'      // 仅 requiredKind === 'http'；缺省时归一化输出不得多出键
```

结果映射（都落在已有原因上）：`facts.refusal` 的前三个值映射到同名原因；`response_too_large` → `failed(output_too_large)` 加 `errorClass: 'HTTP_RESPONSE_TOO_LARGE'`；配置的 `readMethod` 不是 GET → 准入时即 `skipped(write_gate_refused)`，不建适配器；所有者不符或没有戳 → `skipped(system_unavailable)`。入口把 `facts` 作为不可枚举成员挂在结果上（ADR `:205`），整包序列化不会带出它。本文新增的 `errorClass` 常量（`HTTP_RESPONSE_TOO_LARGE`、§2.2 的 `HTTP_RATE_LIMITED`、§2.4 的 `APP_TOKEN_*`）集中在服务里的一张闭合表，表外的值发不出去。

**失败与边界**

- 3xx 一律拒，同源的也拒：批准的是一个请求，不是一条跳转链。依赖跳转的源要把登记地址改成最终地址（那是一次换地址，走第 3 条）。
- 路径比较在 URL 规范化之后做，批准的路径和实际请求用同一个 `new URL(path, base)` 算；末尾斜杠、点段、大小写不同都算不同。
- 响应顶层不是对象（比如直接是数组）时行面拿不到容器，结果是 `source_error`；面板的试读把这一点直接显示成「响应不是对象」。
- 列表读的完整性：一页满 100 行、带游标、或 `donePath` 为假，都是失败（`connection-call-admission.cjs:78-85`）。源自己分了页、又既不用顶层 `nextCursor` 也没在配置里声明路径的，仍会被当成完整——这个残余 ADR §4.6 已照实写过；面板在批准按钮旁写明「批准即断言该端点一次给全，或已在此声明它如何表示还有后续」。
- 键只能作查询参数（`lib/read-source-probe-runtime.cjs:229`）。`/orders/{id}` 这类路径参数形态本步不支持（§5 Q9）。
- 存量 `http` 连接的对象条目若带着 `path` 等键（给管道用的），管道照旧；只有当它被规则里的已批准读引用时才拒绝，管理员要把请求描述搬进读取配置。
- 测试连接仍会跟随跳转并接受调用方给的路径（`http-adapter.cjs:350-356`）；它不在本步范围，记为残余（§6）。

**安全不变量**

1. `http` 的自动化读，实际出站的（origin、方法、路径、查询参数名）恒等于由批准的配置与登记 origin 算出的那一组；不等就不出站，出站次数由 `facts.outbound` 可查。
2. 认证材料只会被送到登记它时所在的 origin：换 origin 必须重填，跳转一律不跟。
3. 批准之后，凡影响「发什么请求」或「怎么判断读完」的东西变了，规则必须停：要么内容键变（`operation_changed`），要么系统侧多出键（`system_overrides_request`），要么所有者变（`system_unavailable`）。
4. 源返回的任何文本（含错误体）不出包装：非 2xx 时交给适配器的是不带体的响应；适配器日志只有方法与去掉查询串的路径（`http-adapter.cjs:307-308`）。
5. 开关关时，入口、适配器、试读对所有种类的行为与今天字节相同。

**否决的替代**

- **把 `redirect: 'manual'` 直接写进适配器**：会改变管道、试连、工作台读的行为，ADR `:928` 要求先有现场对「有无依赖跳转的源」的计数。包装只作用于带 `transport: 'strict'` 的调用。
- **只按权限档放行、不设所有者**：最省事，也与工作台读入口今天的做法一致；但 R-114 ④ 定的是「首发只给创建者本人用，共享下一步做」，不设所有者等于第 5 步一上线就是全租户共享，第 8 步的共享开关没有东西可管（§5 Q3）。
- **在规则步骤里直接写地址与请求**：ADR §13 已否决（绕过出站闸与批准）。
- **沿用 ADR 的黑名单、把完成标志留在系统配置里**：批准之外还留着两个能改变读的含义的键，与不变量 3 冲突。

**为什么不能更简单。** 最小的做法是只在准入表加一行。那样规则会带着认证头跟随跳转、能被系统配置改写请求、换地址能带走凭据、一个大响应能占满内存并长期占着在途名额——ADR `:932-937` 把前几项列为该种类准入的随行条件，不是可选项。本步新增的三样（所有者戳、上限、两个完整性键）各对应一个不加就答不出的问题：谁能用、读多大、读没读完。

### 2.2 第 6 步：连接器清单

**现状**

- 一个种类 = 一个适配器工厂加元数据，注册是九处代码调用（`index.cjs:452-460`）；元数据只有 `label` / `roles` / `advanced`（`lib/adapters/http-adapter.cjs:503-507`），服务端描述种类时输出的也只有这些加 `automationCallable`（`lib/http-routes.cjs:4667-4680`）。
- 种类字面量散在多处。前端：`multitable/callConnectionAuthoring.ts:21`（`:873` 用它筛读）、`services/integration/connectorWizard.ts:31-32`、`services/integration/sqlReadConfig.ts:17`，卡片用 `kindToken.includes('sql')` 判断（`components/integration/IntegrationConnectorCard.vue:271`）。插件：`lib/external-systems.cjs:22-23`、`lib/read-source-config.cjs:82`、`lib/connection-call-admission.cjs:17`、`lib/outbound-http-write-gate.cjs:213` 等。
- 本树没有清单：搜 `connectorManifest|connector-manifest|connector_manifest` 无结果，`lib/` 下没有 `connectors/` 目录。名字相近的三个文件都不是它：`lib/connector-action-contracts.cjs` 是未接线的动作契约，建模了 `upsert`（`:11`、`:19`）；`lib/gip-connector-kind-registry.cjs` 是另一条线的种类名册，同样未接线（`:6-8`）；`lib/connector-template-derive.cjs` 是 K3 写模板的推导。
- HTTP 适配器已有的认证方式：Bearer、API Key（头名可配）、Basic（`http-adapter.cjs:143-159`），向导选项与之一致（`connectorWizard.ts:27`）。
- 没有限速与 429 处理：`http-adapter.cjs`、`read-source-*.cjs`、`connection-call-*.cjs` 里搜 `429|retry-after` 无结果。
- 打包事实：插件的每个测试文件都必须在 `test-chain.txt` 里有一行（`__tests__/test-chain-completeness.test.cjs`）；`index.cjs`、`lib/http-routes.cjs`、`package.json` 的摘要被钉住（`lib/sealed-export/vectors/s6a-package-provenance-pins.json` 的 `runtimeFiles`），改它们的切片要重算并且彼此串行。

**方案**

1. 清单是数据，不是代码：`lib/connectors/manifests/<id>.json`，由 `lib/connectors/index.cjs` 用静态 `require` 逐个列出（显式索引，不扫目录）。加载时过手写的闭合键校验器 `lib/connectors/manifest-schema.cjs`；校验不过的清单整份不可用。
2. 清单不产生新的适配器种类：清单连接就是 `kind: 'http'` 的登记系统，外加服务端盖的 `config.connector = { id, version }`。运行时走的仍是第 5 步那一条路（严格传输、批准、所有者），清单只是替人把表填好。
3. 由清单生成两样东西：(a) 连接预设——向导据它显示该填哪些认证字段、地址要满足什么；(b) 读取配置**草稿**——服务端把每个操作推导成一份能直接过 `normalizeReadSourceConfig` 的模板，前端只补 `systemId` 后走现有保存接口（`http-routes.cjs:31`），之后照旧由人试读、批准。不新增写接口。
4. 一个新的读接口 `GET /api/integration/connectors`（读档）返回清单的公开描述。
5. 限速与退避放在传输层：清单声明 `rateLimit`，严格传输在一步的时限内对 429 做有上限的等待重试，并在逐行读（§2.3）的两次请求之间留最小间隔。没有清单的 HTTP 连接不重试。
6. 字面量收敛只收「能力判断」这一类：适配器元数据加 `readSetup`（`'sql_table' | 'http_path'`），随种类描述输出；前端的卡片按钮、规则编辑器的可选读列表改读它与 `automationCallable`。守卫里的字面量不动。

**清单格式**

```jsonc
{
  "manifestVersion": 1,            // 格式版本；校验器只认它认识的值
  "id": "sample-rest",             // ^[a-z][a-z0-9-]{1,47}$，全局唯一
  "version": 1,                    // 清单内容版本，整数，只增
  "label": { "zh": "…", "en": "…" },
  "sample": false,                 // true = 只供测试，接口不列出
  "connection": {
    "requireHttps": true,
    "auth": { "type": "bearer" },  // none | bearer | api_key（另带 headerName）| basic | app_token（§2.4）
    "healthPath": "/ping"          // 可选；规则同 path
  },
  "rateLimit": { "maxRetries": 1, "maxWaitMs": 5000, "minIntervalMs": 200 },   // 上限 2 / 10000 / 1000
  "operations": [{
    "id": "list_orders",           // ^[a-z][a-z0-9_]{1,47}$
    "label": { "zh": "…", "en": "…" },
    "mode": "list_page",           // list_page | single_record
    "method": "GET",               // 只认 GET
    "path": "/api/orders",         // 过 isSafeRelativeReadPath（lib/read-source-config.cjs:126-146）
    "keyField": null,              // single_record 必填；作查询参数名
    "containerPath": "data.items", // 过 isValidContainerPath（同文件 :118-120）
    "completeness": { "nextCursorPath": "data.next", "donePath": null },
    "fields": [{ "source": "order_no", "target": "order_no", "label": { "zh": "…", "en": "…" }, "type": "string" }]
  }]
}
```

- 校验器的硬规则：每一层都是闭合键；`method` 只认 GET；路径与容器路径复用现有两个判定函数；`fields[].target` 过列名规则（`connection-call-admission.cjs:21-22`），至多 50 列；全文不允许出现 `headers`、`query`、`body` 键，不允许任何带协议头的字符串值与花括号模板；一份清单至多 32 个操作、64 KiB。
- 版本：登记系统上的 `connector.version` 是建连接时的清单版本，只作显示与比对。已批准的读取配置自带全部内容，**清单升级或下架都不改变它**；面板把「由当前清单重新推导的模板」与已批准内容对比，不同就提示「清单已更新，可重新生成草稿」。
- 测试夹具 `__tests__/fixtures/connectors/<id>.fixture.json`：每个操作一组（输入、期望的出站请求、一份合成响应、期望的行）。通用的一致性测试 `__tests__/connector-manifests-conformance.test.cjs` 遍历索引，把每个夹具经严格传输与假 `fetch` 回放一遍；它是整个清单机制唯一的测试文件，新增系统不需要再往 `test-chain.txt` 加行。

**失败与边界**

- 清单目录里有文件而索引没列、清单没有夹具、夹具里的请求与清单推导的不一致：一致性测试变红，合并前拦住。运行时某份清单校验失败：那一份不出现在接口里，其余照常；固定码 `CONNECTOR_MANIFEST_INVALID`，不带清单内容。
- 连接上的 `connector.id` 在新版本里已下架：连接与已批准的读照常工作，限速策略退回「不重试」，目录显示「清单已下架」。
- 429：只认 `Retry-After` 的秒数形式且不超过 `maxWaitMs`，否则不重试；用尽后是 `failed(source_error)` 加 `errorClass: 'HTTP_RATE_LIMITED'`。5xx 不重试。已武装授权的部署上重试次数强制为 0，保持「一条登记一次出站读」字面成立（`lib/b2a-trial-registry.cjs:63-69`）。
- 加一个系统实际要动三处：清单、夹具、索引里一行。做不到字面上的「两个文件」，原因见下面「扫描目录」一条。

**安全不变量**

1. 清单里没有可执行的东西，也没有地址与密钥；地址与密钥只来自登记系统，清单至多约束它们的形状。
2. 清单生成的只有草稿与表单预设；出站的权限仍只来自人批准的读取配置与第 5 步的严格传输。清单错了，最坏结果是草稿不对、试读失败。
3. `config.connector` 是服务端自有键：客户端只能给 `connectorId`，服务端核对它在索引里并盖上版本。
4. 重试不会让一步超过自己的时限，也不会对非 GET 发生。

**否决的替代**

- **每份清单注册成一个新种类**：种类名会进准入表、写闸名册、前端判断，正是要收敛的东西在增殖。
- **扫描目录自动发现**：打包是否带上未被引用的文件没有核实（§6）；显式索引也是评审时看得见的名册。代价是多一行。
- **复用 `connector-action-contracts.cjs` 作清单格式**：它建模了写操作与请求体分组，把写的形状带进只读清单没有好处；它被接线的那天再谈合并。
- **用 JSON Schema 库校验**：是新的运行时依赖；闭合键校验手写不过百余行，与本仓库其它契约文件同一写法。
- **按源做令牌桶限速**：需要跨请求的共享状态；而自动化读已经是每个系统同一时刻一个在途，规则间隔不小于 15 分钟（`multitable/automation-call-connection.ts:46`）。

**为什么不能更简单。** 更简单的做法是不要清单，只在向导里放几个写死的预设。那样每加一个系统都要改前后端代码，也没有地方声明限速与完整性。再往简单走（不做校验器、信任清单）等于把「随产品发布」当成安全边界，一份写错的清单会直接变成对外请求。

### 2.3 第 7 步：表达力

**现状**

- 执行器遇到失败的步骤即停，其余标为跳过（`multitable/automation-executor.ts:2661-2666`）；读与转换步骤的任何非 `completed` 结果都记成失败（`:1576-1581`），这是 ADR §4.4 有意定的。读与转换的几个模块里按整词搜 `onError`、`continueOnError` 无结果。
- 读与转换步骤只能在顶层（`multitable/automation-call-connection.ts:283-287`）。分支条件对触发记录求值（`automation-executor.ts:2818-2825`），定时触发的记录是空的，所以读规则里的分支今天没有可判断的东西；带读步骤的规则不许有顶层条件（`automation-call-connection.ts:358-362`）。`condition_branch` 要求规则是 `workflow_job_v1`（`multitable/automation-service.ts:1406-1407`），嵌套分支被拒（`automation-executor.ts:2949-2952`），分支内步骤的结构路径是 `<i>.branch.<key>.<j>`（`:2880`）。
- 步骤输出的计划只认顶层位置（`multitable/automation-step-outputs.ts:178-247`），读步骤运行时要求路径是纯数字（`multitable/automation-call-connection-run.ts:214`），预览只挑顶层的读与转换（`integration/automation-steps-preview.ts:152-154`）。
- 没有逐行：引用只有 `{{steps.<key>.output.…}}` 与预览专用的 `{{row.<列>}}`（`automation-call-connection.ts:62`）。
- 一步只读一页，至多 99 行：上限 100，恰好 100 即算触顶（`lib/connection-call-admission.cjs:13`、`:78-79`）；准入表里 `pages: false`；入口只把行面与行上限交给执行（`lib/http-routes.cjs:9394-9397`），执行层本身接受游标并有自己的上限（1000 行、10 页，`lib/read-source-read-runtime.cjs:47-48`）。SQL 适配器的翻页是偏移量游标，只有水位模式才带排序（`lib/adapters/data-source-sql-readonly-source-adapter.cjs:613`、`:654-656`）。
- ADR `:922` 把翻页、逐行、分支内步骤列在本线之外，拉入条件是「一个真实的读超过单页行上限」或「一个真实场景需要对上一步的每一行再读一次」。

**方案**（四项互相独立，各有开关，可分开上线）

**(a) 每步出错策略。** 读与转换步骤的配置加 `onError: 'stop' | 'continue'`，缺省 `stop` 即今天的行为。`continue` 收得很窄：

- 只对一张闭合的「可继续原因」表生效：`timeout`、`source_error`、`source_incomplete`、`row_cap_reached`、`output_not_scalar`、`output_too_large`、`transform_failed`、`input_unresolved`。开关、授权、主体、配置、停机，以及传输层的三种拒绝（跳转、origin、请求不符），照旧停规则。
- 继续之后**只再执行读与转换步骤**；其它任何动作（记录写、通知、webhook、审批、前置第 2 步的写回）一律标为跳过。这保住 ADR §4.4 那条规定的用意：读失败之后，后面的发送不会像读成功了一样发出去。
- 失败的步骤不发布输出，引用它的步骤得到 `not_started(input_unresolved)`（`multitable/automation-run-values.ts:195-197`）；执行的总状态仍是失败（`automation-executor.ts:2207-2213` 不改）。

它解决的是「一条规则里两路互不相干的读，一路坏了另一路照常出预览」。

**(b) 分支里的引用。** 分两片：

- *条件引用步骤输出*：`condition_branch` 的条件字段可以写 `steps.<key>.count` 或 `steps.<key>.first.<列>`。求值前先把用到的引用全部解析出来，叠在记录数据上交给现有求值器（选项接口 `multitable/automation-conditions.ts:175-186` 不变，求值器一行不改）。**任何一个引用解析不出，整个分支步骤失败，不求值**——否则「为空」会把一次失败的读判成真。
- *分支内的读与转换*：`condition_branch`（不含 `parallel_branch`）的分支里可以放读与转换步骤。可见性：分支内的步骤能引用它之前的顶层步骤和同一分支里排在它前面的步骤；分支之后的步骤不能引用分支内的输出（那个分支可能没走）。步数与步骤键的上限（各 8，`automation-call-connection.ts:44`、`automation-step-outputs.ts:47`）按整条规则计。预览同步支持：显示走了哪个分支并只运行它——首版只有预览，不带预览的分支内步骤等于没做。

**(c) 逐行。** 读步骤加 `each: { fromStep }`：对来源步骤的每一行执行一次本步，本步的 `inputs.key` 写 `{{item.<列>}}`。顺序执行，结果按来源行序拼成本步的输出。

- 来源行数超过 50 即 `row_cap_reached`，一个请求都不发；整步总时限 120 秒；拼接后的行数与字节仍受单步上限。
- 任何一次迭代失败，整步失败、不发布，后面的迭代不再发出。不提供「跳过失败的行」——半份结果违背「不完整即失败」。
- 首版只允许 `single_record` 的读。每次迭代有自己的运行标识（步骤路径加后缀 `.each.<n>`；插件的标识形状允许点号，`lib/connection-call-service.cjs:24`），所以已武装授权的部署上每一行都要各自的登记，等于不可用，照实写进界面说明。
- 不带来源列：要把结果对回来源行，就让读取配置把键列也映射出来。

**(d) 翻页。** 规则配置里不出现页号与游标。读取配置声明自己可翻页；入口在**同一次受治理的调用、同一个在途名额**里把它读完：每页之前过一次检查点，游标必须变化，至多 10 页、总共至多 1000 行（沿用上面执行层两个既有常量），时限 120 秒。任何一条触限即整步失败。这与授权名册「翻页发生在一次受保护的调用之内」的模型一致（`lib/b2a-trial-registry.cjs:63-69`）。

- 先做 HTTP 的游标翻页。游标与每页大小的参数名今天写死为 `cursor` / `limit`（`lib/adapters/http-adapter.cjs:416-417`），本片加两个可选的批准键 `cursorParam` / `limitParam`，不给时字节不变。按页号翻页必须同时声明 `donePath`，不靠「这一页没满」推断。这回答 ADR 附注 5（`:1148`）留下的问题：通用 HTTP 只支持游标与「页号加完成标志」两种。
- SQL 翻页列为待拉入（E6）：偏移量翻页在变化的表上会重会漏，要先让读取配置的排序键 `orderingKeySpec` 真正用于排序并改成键集翻页（今天配置读的执行路径与 SQL 适配器都不读它，读它的只有另一条线的 `lib/gip-*` 模块），而那是备料在用的适配器。

**数据结构与接口**

```ts
// multitable/automation-call-connection.ts —— CONFIG_KEYS（:49）加两项
interface CallConnectionConfig {
  // …现有字段不变（:73-83）…
  onError?: 'stop' | 'continue'              // (a)；转换步骤的配置同样加这一项
  each?: { fromStep: string }                // (c)；有它时 inputs.key 必须是 {{item.<列>}}
}
// (b) 条件引用：AutomationCondition.fieldId 可取 'steps.<key>.count' | 'steps.<key>.first.<列>'
// (b) 输出计划的作用域：每个步骤 = { ordinal, scope }，scope = 'top' | '<i>.branch.<key>'
//     producer 对 consumer 可见 ⇔ producer.ordinal < consumer.ordinal 且 producer.scope ∈ { 'top', consumer.scope }
// (d) lib/read-source-config.cjs 允许键加：'paging'（'cursor' | 'page_number'）、'cursorParam'、'limitParam'
//     lib/http-routes.cjs 闭合选项加 'pages'，只认 'all'；准入表的 pages 由布尔改为 false | 'all'
```

**失败与边界**

- (a) 新增原因而没有归类（可继续或不可继续）时分类测试变红；`onError` 写在其它动作上，保存 400。
- (b) 作业模式下执行如果被恢复重入，内存里的运行值已经没有了，分支内的引用得到 `input_unresolved`，不重读。
- (c) 来源 0 行：本步成功、0 行。键为空或超过 128 字符：该次迭代 `input_unresolved`，整步失败。
- (d) 两页之间别的执行拿不到这个系统的名额，得到 `busy`；这是有意的，不让两次读交错。翻页读的一步最长占 120 秒，规则间隔下限 15 分钟不变。

**安全不变量**

1. 一次执行里只要有步骤失败，就不再有任何写或发送发生，无论 `onError` 怎么配。
2. 条件的真假只由成功发布的值决定；读不到值是失败，不是「空」。
3. 逐行与翻页的每一次出站都各自过第 5 步的严格传输与入口的全部检查；循环只是重复调用，不是旁路。
4. 逐行、翻页的上限都是常量，触限即失败；不存在「读了一部分就往下走」。

**否决的替代**

- **步骤级重试**：补跑是前置第 3 步的事，一步之内的 429 由传输层处理；两处都做会出现乘法。
- **给每步加 `when` 条件代替分支**：要新增一个「跳过但不停」的结果语义，与 ADR §4.4 冲突，还会形成第二套分支机制。
- **新增「循环」容器动作或子流程**：新动作类型要加数据库约束迁移（本线两个动作各带一个，如 `db/migrations/zzzz20261223120000_add_call_connection_automation_action.ts`），子流程在 R-99 里要 owner 改裁。做成读步骤的一个属性，编辑器仍是一列。
- **把页号、游标暴露给规则作者**：作者会写出只读第一页的规则而不自知。

**为什么不能更简单。** 四项里最想省的是 (b) 的第二片与 (d)，它们要动值通道和入口。但只许条件引用而不许分支里读，分支就只能决定「发不发通知」；只做单页则逐行与清单里的列表读都卡在 99 行。可以省的是顺序：ADR `:922` 的拉入条件仍然有效，(c)(d) 在有真实场景点名之前不开工（§5 Q5）。

### 2.4 第 8 步：多人与凭据

**现状**

- 「工作区」只是请求自带的一个标签：`lib/http-routes.cjs:1866-1868` 从请求体、查询串、路径参数里取它，没有任何地方核对请求者属于这个工作区。在 core 源码、core 迁移、插件 `lib/` 里搜 `workspace_members|workspaceMembers|workspace_member|user_workspaces` 无结果。真正的成员边界是租户（`integration/automation-run-authority.ts:72`、`:97` 查 `user_orgs`）加集成权限档。
- SQL 数据源的数据面只认所有者（`data-adapters/DataSourceManager.ts:791-801`）；`workspace` 这个范围种类存了但不参与判断（`:339`）。插件经门面读时，传什么主体就按什么主体查（`data-adapters/data-source-plugin-facade.ts:605-617`）。
- 「这次读用哪个主体」没有收在一个函数里：入口两处直接取请求主体（`http-routes.cjs:9381`、`:9384-9385`），描述时一处（`:9497`），所有者比对在准入表那一行。ADR `:1116` 要求的那个函数在本树不存在。
- core 的数据源更新可以就地改地址、不要求重给凭据（`routes/data-sources.ts:818`），ADR `:687` 写明「工作区共享之前必须先定这里的规则」。SQL 凭据轮换有专门的接口（`:925`）。
- 令牌缓存是宜搭专用的：绑定键含工作区、所有者、凭据代次（`lib/yida-token-client.cjs:9`），错误码都是 `YIDA_TOKEN_*`（`:12-15`），交换写死一个固定端点与两个字段（`lib/yida-token-exchange.cjs:6`、`:169-175`）。它在宜搭发送路径上在用（`lib/yida-owner-send-port.mjs:134`、`:144`）。`lib/` 里搜 `tokenCache|cachedToken|accessTokenCache` 无结果；K3 适配器只在实例内缓存自己的登录上下文（`lib/adapters/k3-wise-webapi-adapter.cjs:1880`），没有可复用的通用实现。
- 集成凭据的密文没有密钥标识（`lib/credential-store.cjs:20-22` 的两种格式），也没有重加密路径；core 的重加密只覆盖 `system_configs`（`integration/yida-initialization-runtime.ts:275` 的注释）。HTTP 连接换密钥今天是带 `credentials` 的一次更新（`lib/external-systems.cjs:986-988`），先存后测。

**方案**

1. **先把主体收进一个函数（无行为变化）。** 新文件 `lib/connection-read-principal.cjs`：输入种类、系统配置、请求者、共享授权，输出「以谁的身份读」或拒绝。准入与入口都只调它。
2. **共享是所有者对一条连接的显式授权，存成一行。** 新表 `integration_connection_shares`。授权有效要三条同时成立：没有被撤销；授权人仍是这条连接当前的所有者（SQL 看 `dataSourceOwnerId`，HTTP 看第 5 步的 `connectionOwnerId`）；共享开关开着。只有所有者本人能开，所有者或集成管理员能关。
3. **共享给谁。** 同一租户内、通过了现有规则授权检查（自动化能力、租户成员、集成读档）的人。**不是「工作区成员」**——这个边界不存在。界面文字写「共享给本租户内有集成读权限的成员」（§5 Q2）。
4. **共享之后读用谁的身份。** SQL：数据面主体换成所有者（门面的 `runAs: 'owner'` 加所有者标识），`DataSourceManager.assertAccess` 不改，所以原始查询接口对非所有者仍然关着；别人能做的只有「经已批准的读取配置、在规则里读」。HTTP 没有数据面主体，只过准入。所有者若已不是租户的有效成员，共享读得到 `principal_unauthorized`（core 用检查规则创建者的同一个函数再查一次所有者）。
5. **换地址不能悄悄带走别人的规则。** 规则保存时把所用授权的标识盖进配置（`connection.grantId`），运行时当前有效授权的标识与它不同即 `operation_changed`。于是取消再重开共享、HTTP 连接被别人重填凭据（所有者变了，旧授权自动失效）之后，别人的规则都要各自重新保存一次才继续。SQL 的地址在 core 的数据源里：**有有效共享时，数据源的连接字段不许就地改**（先取消共享）；凭据轮换与改名不受影响。
6. **通用的「应用凭据换令牌」。** 内核 `lib/app-token-cache.cjs`（单飞、带安全余量的过期、有界的绑定数与等待数、闭合的 `APP_TOKEN_*` 码、只在内存）加声明式的交换执行器 `lib/app-token-exchange.cjs`。交换请求的路径与字段**只来自清单**（`auth.type: 'app_token'`），发往登记的同一个 origin，`redirect: 'error'`，响应体限 16 KiB。令牌只在内存里，作为 Bearer 交给适配器，不落库。
7. **宜搭那一份现在不动。** 新内核先只服务清单连接；宜搭客户端收敛到内核是单独的一片（C8），开工条件是宜搭首发成功并稳定、owner 另批。在那之前两份实现并存，用同一张行为表的对照测试防止走样。
8. **密钥轮换「先测后换」。** 新接口只收新凭据：用候选凭据对已登记的地址做一次连接测试（经严格传输，不跟随跳转），通过才替换密文；不通过什么都不写，也不改 `status`（ADR `:1110-1112` 已指出测试失败改状态会挡住备料）。所有者本人轮换不换所有者、不动授权，规则不用重存；别人来轮换则所有者改盖成他（§2.1 第 5 条），原所有者的规则与共享授权停下等确认。令牌缓存按凭据指纹自动失效。加密主密钥与盐的轮换不在本文范围（§5 Q7）。

**数据结构与接口**

```sql
-- 新迁移（编号取合并时的下一个；本树最新是 109）
CREATE TABLE integration_connection_shares (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  system_id   TEXT NOT NULL REFERENCES integration_external_systems(id) ON DELETE CASCADE,
  owner_id    TEXT NOT NULL,                              -- 授权时的连接所有者
  scope       TEXT NOT NULL CHECK (scope = 'tenant'),     -- 闭合；按人授权以后加值
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at  TIMESTAMPTZ,
  revoked_by  TEXT
);
CREATE UNIQUE INDEX integration_connection_shares_active
  ON integration_connection_shares (tenant_id, system_id) WHERE revoked_at IS NULL;
```

```js
// lib/connection-read-principal.cjs（新）
resolveReadPrincipal({ kind, systemConfig, requesterId, grant })
// → { ok: true, principalId, runAs: 'user' | 'owner', grantId: string | null } | { ok: false, reason: 'system_unavailable' }

// core/connection-call-port.ts —— 描述结果加一项；规则配置的 connection 加一项（缺省 null，旧规则兼容）
//   described.share: { grantId, ownerId } | null        connection: { systemId, grantId: string | null }

// lib/app-token-cache.cjs（新）
createAppTokenCache({ exchange, monotonicNow, limits, codePrefix })
getToken({ tenantId, systemId, credentialFingerprint }, material, signal) // → { accessToken, expiresAtMs }

// 清单的 connection.auth（type: 'app_token'）；path 的规则同读路径，只能同源
// { "type": "app_token",
//   "exchange": { "method": "POST", "path": "/oauth/token", "format": "json",
//                 "fields": { "client_id": { "from": "credential", "key": "appKey" },
//                             "grant_type": { "literal": "client_credentials" } },
//                 "tokenPath": "access_token", "expiresInPath": "expires_in" },
//   "send": { "as": "bearer" } }
```

**失败与边界**

- 所有者离开租户：共享读停在 `principal_unauthorized`；恢复办法仍是 ADR §15.5（`:1116`）的「接手人新建」，本文不做所有权转移。
- 同一条连接同一时刻只有一条有效授权（唯一索引）；撤销不删行，留作审计。
- 令牌交换失败、响应里没有令牌、过期时间不是正数：读得到 `adapter_refused`，`errorClass` 是 `APP_TOKEN_*` 之一；令牌文本不出现在任何错误里。读得到 401 时丢弃缓存的令牌，本次失败，不自动重试。
- 交换请求是一次 POST。它不经通用写闸（写闸管的是适配器的请求，`lib/outbound-http-write-gate.cjs:203`、`:213`）；先例是宜搭的令牌交换在发送开关关着时也照常进行（连接探测 `lib/yida-connection-probe.cjs:352`）。它算不算「对外写」需要 owner 明确（§5 Q4）。
- 单进程部署的假设不变（`lib/http-routes.cjs:9417-9420`）：多进程时各换各的令牌，结果正确，只是多换几次。

**安全不变量**

1. 共享不放宽任何原始访问：非所有者能触达的只有已批准的读取配置，而且只在规则里。
2. 授权的有效性靠运行时比对（所有者、撤销、授权标识），不靠级联更新；任何一项对不上就停。
3. 共享之后，连接指向哪里变了，用它的每条规则都要有人重新确认一次。
4. 令牌、候选凭据、指纹的原始材料不进数据库、日志、错误与指标；令牌交换只去登记的 origin，路径与字段用户填不了。
5. 共享开关关着时一切与今天相同：授权表里有行也不看。

**否决的替代**

- **把共享存成系统配置里的一个键**：最省事，没有迁移。但回滚到不认识这个键的版本时，有写档的人可以自己把它写进去，再前滚就成了伪造的授权——对 SQL 这等于拿到所有者的数据面身份。单独一张表旧代码写不到，也天然有审计。
- **放宽 `assertAccess` 认 `workspace` 范围**：原始查询接口会一起对「工作区」开放，而工作区没有成员边界。
- **按权限档自动共享、不设授权**：所有者没有同意过，自己的库就成了全租户可读。
- **直接改 `yida-token-client.cjs` 让它通用**：它在宜搭发送路径上；收敛计划把这件事排在首发稳定之后（`connector-consolidation-plan-20261223.md:89`）。
- **轮换沿用「先存后测」**：共享之后，一次填错会立刻弄停别人的规则，而旧密文已经没了。

**为什么不能更简单。** 最简单的共享是一个全局开关，它答不了三个问题：所有者是否同意、别人读时用谁的身份、连接变了谁来确认——授权行、主体函数、授权标识各答一个。令牌一侧最简单的是给每个系统写一个专用客户端，那正是宜搭现在的样子，也是这一步要改掉的。

### 2.5 三个角度自审后并入正文的改动

- **攻击者**：(1) 回滚窗口里伪造共享键可以冒用所有者的数据面身份，所以共享授权改成独立的表（§2.4）；(2) 把 `donePath` 指到一个恒为真的字段能让截断的读看起来完整，所以对象条目改成白名单、完整性键搬进批准的配置（§2.1）；(3) 「为空」会把失败的读判成真，所以引用解析不出时分支步骤直接失败（§2.3）；(4) 慢响应能长期占住在途名额，所以包装自带中止（§2.1）；(5) 源的错误体会进适配器的错误对象，所以非 2xx 时包装不交出响应体（§2.1）；(6) 有写档的非所有者可以替别人的连接换密钥、加认证头或塞一个别的 `Host`，所以所有者定义成「最后一个提供认证材料的人」，包装也核对 `Host`（§2.1）；(7) 传输层的拒绝意味着配置被动过或源在跳转，所以配了 `continue` 也照样停（§2.3）；(8) 规则里的授权标识只由服务端盖（C2）。
- **备料操作员**：(1) 换地址重填只先落 `http` 一行，K3 与桥的更新行为不变（§2.1）；(2) 候选凭据测试失败不改 `status`，不会挡住备料落库（§2.4）；(3) 读取配置加键后旧配置的内容键必须逐字节不变，否则所有在用的规则会得到 `operation_changed`（H5 的必红测试）；(4) 界面不出现「工作区成员」这个并不存在的承诺（§2.4）；(5) 失败后「只继续读、不再写不再发」是一句操作员记得住的规则（§2.3）。
- **维护者**：(1) 清单用显式索引加一个通用一致性测试，加系统不用碰 `test-chain.txt`（§2.2）；(2) 改 `index.cjs` / `lib/http-routes.cjs` / `package.json` 的切片要重算摘要并串行，§4 逐片标出；(3) 新逻辑一律放新文件，被钉住的文件里只留接线；(4) 两份令牌实现并存期间用对照测试拴住（§2.4）；(5) 一个开关只管一片的行为，避免「已开的开关被后续切片悄悄加宽」（文首）；(6) 不加新原因，新的 `errorClass` 收在一张闭合表里，前后端的原因对照测试不用跟着改（§2.1）。

## 3. 迁移与回滚、开关、旧数据兼容

**开关。** 全部默认关、只认原文 `true`。登记形状同 `scripts/ops/global-history-flag-manifest.mjs:1390` 那一条；插件一侧读取的新开关要同片更新族扫描测试（`scripts/ops/global-history-flag-manifest.test.mjs:1846`），并在 `.env.example` 加 `# KEY=false` 行。

| 开关 | 引入切片 | 读它的一侧 | 依赖 | 管什么 |
|---|---|---|---|---|
| `INTEGRATION_AUTOMATION_CALL_CONNECTION_HTTP_ENABLED` | H4b | 插件 | `INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED` | `http` 准入；试读走严格传输 |
| `INTEGRATION_CONNECTOR_MANIFESTS_ENABLED` | M3 | 插件 | — | 清单接口；连接上的清单戳 |
| `AUTOMATION_STEP_ON_ERROR_ENABLED` | E1 | core | `AUTOMATION_STEP_OUTPUTS_ENABLED` | 保存与执行 `onError` |
| `AUTOMATION_STEP_BRANCH_CONDITIONS_ENABLED` | E2 | core | 同上 | 分支条件引用步骤输出 |
| `AUTOMATION_STEP_BRANCH_STEPS_ENABLED` | E3 | core | 上一行 | 分支内的读与转换 |
| `AUTOMATION_STEP_EACH_ENABLED` | E4 | core | `AUTOMATION_STEP_OUTPUTS_ENABLED` | 逐行 |
| `INTEGRATION_AUTOMATION_CALL_CONNECTION_PAGING_ENABLED` | E5 | 插件 | HTTP 开关 | HTTP 一步读完多页 |
| `INTEGRATION_CONNECTION_SHARING_ENABLED` | C2 | 插件 | — | 共享授权生效；共享接口 |
| `INTEGRATION_HTTP_APP_TOKEN_ENABLED` | C6 | 插件 | 清单开关、HTTP 开关 | 清单连接的换令牌认证 |

没有开关的片：H1（换地址须重填，有意的收紧）、H2（盖所有者，只经 HTTP 开关起作用）、C1（重构）、C3（没有授权时无效果）、C7（新接口，不改既有路径）。它们的回滚是回退 PR。

**迁移。** 只有 C2 一个：纯新增一张表，`down` 直接删表（授权可以重建）。没有新动作类型，不动 `action_type` 约束。其余新状态都是既有 JSON 列里的服务端自有键（`connectionOwnerId`、`connector`），没有 DDL。

**旧数据**

- 存量 `http` 连接没有所有者戳：管道、工作台读、试连照旧；在规则里不可用，直到重填一次凭据。
- 存量 `http` 连接的对象条目带着请求键：只在被规则里的已批准读引用时才拒绝。
- 存量已批准的读取配置：内容键逐字节不变（H5、E5 的必红测试）；不带新键即旧行为。
- 存量规则：没有 `onError` 即 `stop`；没有 `each` 即单次；`connection.grantId` 缺省视为 `null`，所有者自己的规则不受共享影响。
- H1 上线后，不带凭据改 `http` 连接地址的调用得到 409。这是有意的破坏性收紧；目录里改地址的界面随 H1 同片改好，现场若有脚本这样调用要先点出来（§6）。

**回滚**

- 每片独立可回退；带开关的先关开关再回退代码。
- 回退 H1 等于重新打开「换地址带走凭据」；回退期间改过地址的 `http` 连接，前滚后按 `updated_at` 人工复核。
- 回退 H2 之后，旧代码不再保护 `connectionOwnerId`，有写档的人可以改它。这不构成越权（HTTP 的已批准读本来就对读档开放，§2.1 现状），但前滚后要把回退窗口内更新过的 `http` 连接的戳清掉，让所有者重填。共享授权不受这个问题影响（独立的表，旧代码写不到）。
- 回退 C2：先关共享开关（别人的规则停在 `system_unavailable`），再回退代码；表可以留着。
- 清单升级、下架都不改变已批准的读（§2.2），不需要数据回滚。

## 4. 切片表

每片是一个能单独评审的 PR，本表不指定由谁来做。通用要求：

- **钉** = 这一片改了被钉住摘要的文件（`index.cjs` / `lib/http-routes.cjs` / `package.json`），要重算 `lib/sealed-export/vectors/s6a-package-provenance-pins.json`，并与其它带「钉」的片串行合并。建议的串行顺序：M1 → H4a → H4b → M3 → C1 → C2 → C7 → C6 → E5。
- **开关片** = 同时改 `scripts/ops/global-history-flag-manifest.mjs`、它的测试、`.env.example`。
- 插件每个新测试文件在 `test-chain.txt` 加一行（`__tests__/test-chain-completeness.test.cjs` 会查）。
- 每条新守卫、新断言要亲眼见过红：PR 描述里写明改掉了哪一行、哪条测试因此变红。「必红」栏列的是不能少的反向测试，不是全部测试。
- 标了「备料会签」的片，PR 里要带「开关关着 / 不传新选项时结果逐字节不变」的证明。
- 不碰守卫、凭据、锁、迁移判定、开关清单的片只有 H6、M5、C4（M1 的前端部分若拆出也是）。

### 4.1 第 5 步

| 编号 | 做什么 | 动哪些文件 | 依赖 | 验收与必红的反向测试 | 难度（难在哪） | 守卫 / 凭据 / 锁 / 迁移 | 备料会签 | 并行 |
|---|---|---|---|---|---|---|---|---|
| H1 | 换地址须重填凭据（`http` 一行） | 新 `lib/external-system-rebind.cjs`；`lib/external-systems.cjs`（更新分支 `:885` 起）；新测试；前端改地址的表单 | 无 | 同源改路径、只换密文：通过。**必红**：换主机、协议或端口而不带 `credentials` → 409 固定码；带了 `credentials` 但没对库里的 `headers` 表态 → 拒；库里没有密文、认证头只在 `config.headers` → 同样拒；清空 `baseUrl` 让 `url` 生效算换地址；K3、桥、SQL 的更新结果与基线逐字节相同；删掉 origin 比较，测试必须红 | 3：合并更新里「表态」的语义（键出现，含显式 `null`）；origin 归一要与适配器实际拨出的一致（缺省端口、大小写） | 凭据 | 否（只 `http`；K3、桥另片会签） | 可与 H3、H5、M2、C5、E1 并行；与 H2 串行 |
| H2 | HTTP 连接盖所有者 | `lib/external-systems.cjs`（`:34` 与盖章处）；新测试 | H1 | 新建时盖请求主体；提供 `credentials` 或改动认证材料键的更新改盖成提供者。**必红**：客户端送来的 `connectionOwnerId` 在新建与更新时都被丢弃；所有者自己轮换密钥 → 戳不变；非所有者只改 `headers` → 戳改成他；不带认证材料的更新（改名、同源改路径）保留戳；SQL 行永远不带这个键；存量无戳的行在重填前保持无戳 | 2：合并更新里「保留、改盖、丢弃」三种情况 | 凭据 | 否 | 与 H1、M3 串行（同一文件） |
| H3 | 严格读传输（纯库，无接线） | 新 `lib/strict-read-transport.cjs`；新测试，含一组进程内回环服务的用例 | 无 | **必红**：302 到别的 origin → 拒，且第二个请求没有发出（回环服务计数）；同源 307 → 拒；绝对地址指向别处、或请求头带着别的 `Host` → `origin_refused` 且零出站；方法、路径、查询参数名不符 → `request_not_allowed` 且零出站；只差末尾斜杠、点段、大小写的路径 → 拒；GET 带请求体 → 拒；`content-length` 超限 → 读之前就拒；分块响应超限 → 取消读取；慢响应 → 到点中止且服务端看到连接关闭；非 2xx → 适配器的错误对象里没有响应体；删掉 `redirect: 'manual'`，回环用例必须红 | 4：流式计数、中止、跳转在真实 `fetch` 上的行为，假 `fetch` 测不出 | 守卫（出站） | 否（休眠） | 可并行 |
| H4a | 入口接受 `transport: 'strict'`（休眠，无调用方） | `lib/http-routes.cjs`（`:2218`、`:2227-2241`、`:9313-9415`、`:9481-9500`）；新 `lib/configured-read-strict.cjs`（由批准的配置算允许的请求；对象条目白名单）；新测试；钉 | H3 | **必红**：`transport` 传别的字符串、函数、对象 → 拒（它自己的拒绝测试）；不传时，建适配器的入参与今天逐键相同（四个种类各一条）；`http` 加 `'strict'` 时，对象条目带 `path` / `method` / `query` / `headers` / `recordsPath` / `nextCursorPath` / `donePath` 任一 → 描述与执行两处都拒；`facts` 不出现在结果的 JSON 里；摘要重算后来源测试通过 | 4：九千行的被钉文件；闭合选项加宽；描述与执行两处必须给出同一结论 | 守卫 | 是（共用入口） | 钉，串行 |
| H4b | 准入 `http`、开关、试读走严格传输 | `lib/connection-call-admission.cjs`；`lib/connection-call-service.cjs`；`lib/http-routes.cjs`（试读 `:9746` 起）；开关片；钉 | H2、H4a | **必红**：开关缺省、`'1'`、`'TRUE'`、`' true'` → `kind_not_admitted` 且 `automationCallable` 为假；无戳的存量连接、非所有者 → `system_unavailable`；`readMethod: 'POST'` → `write_gate_refused` 且不建适配器；三种传输拒绝各映射到同名原因；超限 → `output_too_large` 加固定 `errorClass`；满 100 行 → `row_cap_reached`；带游标 → `source_incomplete`；把服务里的 `transport: 'strict'` 去掉，`http` 的读必须被入口拒绝；闭合表之外的 `errorClass` 发不出去；SQL 的既有用例全部不变 | 3：两处映射要与 core 的原因表逐项对上 | 守卫；开关清单 | 否（SQL 回归证明） | 钉，串行 |
| H5 | 读取配置承载完整性声明 | `lib/read-source-config.cjs`（`:66-77` 与归一化）；`lib/read-source-probe-runtime.cjs`（`:158-187`）；测试 | 无 | **必红**：非 `http` 配置带这两个键 → 校验失败；值不是容器路径 → 失败；现有 SQL、K3 夹具配置的内容键与基线摘要逐字节相同；只加进允许键而漏了归一化 → 红（键被静默丢弃）；带 `nextCursorPath` 且响应里有游标 → `source_incomplete` | 3：两个执行点；内容键稳定性 | 守卫（配置校验所在文件） | 是（共用归一化） | 可并行 |
| H6 | HTTP 读取设置面板 | 新 `components/integration/IntegrationHttpReadConfigPanel.vue`、新 `services/integration/httpReadConfig.ts`；`views/IntegrationConnectorCatalogView.vue`（`:64-73`）；`components/integration/IntegrationConnectorCard.vue`（`:94-101`）；新 spec | M1、H5；在 H4b 之后合并 | 路径 → 键 → 容器路径 → 列 → 试读 → 保存 → 批准走通；没有写权限时只读。**必红**：面板发出的配置里没有 `headers`、`query`、绝对地址；没有 POST 选项；试读之后草稿被改动 → 批准按钮禁用，直到重新试读；试读的值只在面板内存里；地址是 `http:` 时显示提示；没有所有者戳或所有者不是自己的连接，卡片写明「重新填写凭据后才能在流程中使用」 | 3：状态多（草稿、已试读、已保存、已批准） | 否 | 否 | 可并行 |

### 4.2 第 6 步

| 编号 | 做什么 | 动哪些文件 | 依赖 | 验收与必红的反向测试 | 难度（难在哪） | 守卫 / 凭据 / 锁 / 迁移 | 备料会签 | 并行 |
|---|---|---|---|---|---|---|---|---|
| M1 | 种类能力进描述，前端去字面量 | `lib/adapters/http-adapter.cjs`（`:503-507`）与 SQL 只读适配器的元数据；`lib/http-routes.cjs`（`:4667-4680`）；`multitable/callConnectionAuthoring.ts`（`:21`、`:873`）；`components/integration/IntegrationConnectorCard.vue`（`:271`）；`services/integration/workbench.ts`（`:29`）；spec；钉 | 无 | SQL 卡片与规则编辑器的表现与今天相同。**必红**：这三个前端文件里再出现种类字面量比较 → 守卫 spec 红；描述里没有 `readSetup` → 不显示按钮；`automationCallable` 为假 → 不进可选读列表 | 2 | 否 | 否（只加字段） | 钉，串行 |
| M2 | 清单格式、校验器、索引、样例（纯库） | 新 `lib/connectors/manifest-schema.cjs`、`lib/connectors/index.cjs`、`lib/connectors/manifests/sample-rest.json`；新夹具；两份新测试 | 无（一致性回放用 H3） | **必红**：任一层多一个键；`method` 不是 GET；路径是绝对地址、以 `//` 开头、含 `..` 或 `%`；认证类型在枚举外；出现 `headers` / `query` / `body`；列名是 `__proto__`；标识重复；清单文件在目录里而不在索引 → 红；清单没有夹具 → 红；夹具里的出站请求与清单推导的不一致 → 红 | 3：手写的闭合校验容易漏层 | 守卫（输入边界） | 否 | 可并行 |
| M3 | 清单接口与连接上的清单戳 | `lib/http-routes.cjs`（路由表 `:23-44` 与处理函数）；新 `lib/connectors/describe.cjs`；`lib/external-systems.cjs`（服务端自有键 `connector`）；开关片；钉 | M2、H5、H2 | **必红**：开关关 → 接口返回空、请求里的 `connectorId` 被拒；不在索引里的标识 → 校验失败；客户端送来的版本被忽略；每份清单的每个模板过 `normalizeReadSourceConfig` 后不变（往返测试）；`sample: true` 的清单不出现在接口里 | 3 | 凭据文件；开关清单 | 否 | 钉，串行 |
| M4 | 限速与 429 退避 | `lib/strict-read-transport.cjs`；`lib/configured-read-strict.cjs`；测试 | H3、H4a、M3 | **必红**（假时钟）：`Retry-After: 2` → 等一次再试，总次数不超过 `maxRetries`；`Retry-After` 超过上限或是日期形式 → 不重试，`source_error` 加 `HTTP_RATE_LIMITED`；重试不越过一步的时限；5xx 不重试；已武装的部署上重试为 0；`facts.outbound` 计入重试 | 3 | 守卫（传输） | 否 | 与 H3、H4a 的后续改动串行 |
| M5 | 前端：从清单新建连接、生成读取草稿 | `components/integration/IntegrationConnectorWizard.vue`；`services/integration/connectorWizard.ts`；新 `services/integration/connectorManifests.ts`；目录视图；面板预填；spec | M3、H6 | 从清单建连接时只显示清单声明的认证字段；生成的是草稿。**必红**：生成后状态不是草稿 → 红；清单要求 `https` 而填了 `http:` → 不能保存；接口返回空时入口不显示 | 2 | 否 | 否 | 可并行 |

### 4.3 第 7 步

| 编号 | 做什么 | 动哪些文件 | 依赖 | 验收与必红的反向测试 | 难度（难在哪） | 守卫 / 凭据 / 锁 / 迁移 | 备料会签 | 并行 |
|---|---|---|---|---|---|---|---|---|
| E1 | 每步出错策略 | `multitable/automation-call-connection.ts`（`:49`）；`multitable/automation-transform-records.ts`（`:114`）；`multitable/automation-executor.ts`（`:2661-2666`）；`integration/automation-steps-preview.ts`；`routes/auth.ts`（`:197-200`）；编辑器的步骤配置组件；开关片 | 无 | **必红**：不带 `onError` 的规则，执行结果与基线逐项相同；写在其它动作上或取别的值 → 保存 400；继续之后紧跟的 `send_webhook`、`update_record`、通知被标为跳过且零调用；`principal_unauthorized`、`action_disabled`、`redirect_refused`、`shutdown` 即使配了 `continue` 也停；只要有失败，执行总状态是失败；原因表里每一项都被归类，新增而未归类 → 红；开关关 → 带 `onError` 的配置保存被拒 | 4：共用的主循环；作业模式的跳过回调；预览与真跑一致 | 否（主循环，不是守卫） | 是 | 与 E2–E4 串行（同一段执行器） |
| E2 | 分支条件引用步骤输出 | `multitable/automation-service.ts`（保存校验）；`automation-executor.ts`（`:2818-2825`）；新 `multitable/automation-step-condition-values.ts`；`automation-step-outputs.ts`（计划把条件算作消费者）；预览；编辑器的条件字段选择；开关片 | 无 | **必红**：引用的步骤失败或未发布 → 分支步骤失败、零个分支动作执行（「为空」不得为真）；前向、自身、未知引用 → 保存 400；规则顶层条件里写引用 → 仍被拒；`first` 遇到 0 行或多行 → 失败；不含步骤引用的规则，分支求值与基线相同；步骤结果里只有分支键，没有值 | 4：不改求值器而把值叠上去；保存期校验要认新的字段形状 | 值通道（按守卫对待） | 是 | 串行 |
| E3 | 分支内的读与转换 | `automation-call-connection.ts`（`:283-287`）；`automation-step-outputs.ts`（`:178-247`）；`automation-run-values.ts`（`:187-197`）；`automation-call-connection-run.ts`（`:214`）；`automation-executor.ts`（`:2880` 一带）；`integration/automation-steps-preview.ts`（`:152-154`）；编辑器；开关片 | E2 | **必红**：分支之后的步骤引用分支内输出 → 保存 400；跨分支引用 → 400；放进 `parallel_branch` → 400；分支内每步的运行标识互不相同；8 步、8 个键的上限跨分支合计；恢复重入而没有内存值 → `input_unresolved` 且零出站；预览只运行被选中的分支 | 5：值通道的位置模型从一维改成带作用域；作业模式的恢复路径；预览 | 值通道 | 是 | 串行 |
| E4 | 逐行 `each` | `automation-call-connection.ts`；`automation-step-outputs.ts`；`automation-call-connection-run.ts`（循环与路径后缀）；预览；步骤配置组件；开关片 | 无（用于 HTTP 需 H4b，请求间隔需 M4） | **必红**：来源 51 行 → `row_cap_reached` 且零出站；第 k 次失败 → 整步失败、不发布、第 k+1 次没有发出；`{{item.x}}` 用在没有 `each` 的步骤或未声明的列 → 保存 400；键为空或超长 → 出站前失败；拼接超过单步上限 → `row_cap_reached`；超过总时限 → `timeout` 且在途请求被中止；循环中途停机 → 不再发；`each` 配在列表读上 → 400；一条登记不能覆盖两次迭代 | 4：循环里每一次都要完整过检查点、时限与授权 | 否 | 否（本线自有模块；不带 `each` 的规则回归不变） | 与 E1–E3 串行 |
| E5 | HTTP 一步读完多页 | 新 `lib/configured-read-paging.cjs`；`lib/http-routes.cjs`（选项 `pages`、名额内循环）；准入与服务；`lib/read-source-config.cjs`；`lib/adapters/http-adapter.cjs`（`:411-417`）；core 的单步行上限与时限常量；开关片；钉 | H4b、H5 | **必红**：游标不变 → `source_incomplete`；需要第 11 页 → 失败且不发布；总行数到上限 → `row_cap_reached`；任一页失败 → 整步失败；两页之间停机 → 不再发下一页；名额跨页持有（第二个执行得到 `busy`，不交错）；每一页的请求都过白名单（多出的参数名 → 拒）；不带 `paging` 的配置只发一个请求、与基线相同；按页号翻页而没有 `donePath` → 配置校验失败 | 5：被钉的入口、授权名册「同一次调用」的语义、两个包里的上限、共用适配器 | 守卫 | 是（共用适配器与入口） | 钉，串行 |
| E6 | SQL 翻页（待拉入） | `lib/adapters/data-source-sql-readonly-source-adapter.cjs`（`read` 从 `:602` 起）；读取配置的排序键 | E5；一个超过 99 行的真实 SQL 读 | 先定不变量再开工：排序键唯一且真正用于排序；键集翻页；没有排序键的配置不得翻页 | 5 | 守卫 | 是 | — |

### 4.4 第 8 步

| 编号 | 做什么 | 动哪些文件 | 依赖 | 验收与必红的反向测试 | 难度（难在哪） | 守卫 / 凭据 / 锁 / 迁移 | 备料会签 | 并行 |
|---|---|---|---|---|---|---|---|---|
| C1 | 读主体收进一个函数（无行为变化） | 新 `lib/connection-read-principal.cjs`；`lib/connection-call-admission.cjs`（`:60-63`）；`lib/http-routes.cjs`（`:9381`、`:9384-9385`、`:9497`）；测试；钉 | H2 | 既有用例全部不变。**必红**：读路径上除这个函数外再有别处读取两个所有者键 → 守卫测试红；非自动化调用方拿到的主体与基线相同 | 2 | 守卫（授权判定） | 是（共用入口） | 钉，串行 |
| C2 | 共享授权：表、接口、规则盖授权标识 | 新迁移；新 `lib/connection-share-store.cjs`；`lib/http-routes.cjs`（两个接口）；主体函数、准入、服务；`core/connection-call-port.ts`；`multitable/automation-call-connection.ts`（`:183` 起）；`multitable/automation-call-connection-run.ts`（`:233-243`）；开关片；钉 | C1 | **必红**：非所有者开共享 → 拒；集成管理员能关不能开；所有者戳变了 → 旧授权无效；撤销 → 别人的规则 `system_unavailable`；重开 → 旧规则 `operation_changed`；客户端自己送来的 `grantId` 被忽略；别的租户用同名工作区标签 → 拒；没有自动化能力或读档 → 拒；所有者不再是有效成员 → `principal_unauthorized`；非所有者调原始查询接口仍被拒；开关关 → 表里有行也按今天的所有者规则；迁移的 `down` 可执行 | 5：跨插件与 core 的授权变更；以所有者身份读的那条路径 | 守卫；迁移 | 是 | 钉，串行 |
| C3 | 有共享时数据源不许就地改地址 | `routes/data-sources.ts`（`:818` 起）；`data-adapters/DataSourceManager.ts`；测试 | C2 | **必红**：有有效授权时改连接字段 → 409 且什么都没写；没有授权时结果与基线逐字节相同；有授权时只轮换凭据、只改名 → 通过 | 3 | 守卫 | 是（共用路由） | 可并行 |
| C4 | 前端：共享开关与归属显示 | 目录卡片与视图；`services/integration/workbench.ts`；规则编辑器的读列表分「我的」与「他人共享」；spec | C2 | **必红**：非所有者看不到开关；文案里出现「工作区成员」→ 文案测试红；取消共享前有「别人的规则会停」的确认 | 2 | 否 | 否 | 可并行 |
| C5 | 通用换令牌内核（纯库，无接线） | 新 `lib/app-token-cache.cjs`、`lib/app-token-exchange.cjs`；测试，含与 `lib/yida-token-client.cjs` 同一张行为表的对照 | 无 | **必红**：N 个并发调用只换一次；一个等待者取消不会取消正在进行的交换；进入到期前的安全余量 → 重新换；凭据指纹变了 → 旧令牌不再返回；响应没有令牌、过期时间非正、响应超限、被跳转 → 各自的闭合码，且抛出的错误里搜不到令牌文本；绑定数、等待数到上限 → 闭合码；交换路径是绝对地址或跨源 → 拒 | 4：并发与取消语义；任何路径都不能把令牌带进错误 | 凭据 | 否（不碰宜搭文件） | 可并行 |
| C6 | 清单的 `app_token` 认证接进 HTTP 读 | `lib/connectors/manifest-schema.cjs`；`lib/configured-read-strict.cjs`；入口接线；开关片；钉 | C5、M3、H4b | **必红**：读前后登记行不变（令牌没有落库）；交换只发往登记的 origin 与清单的路径；开关关 → 这类连接的读 `adapter_refused`；读到 401 → 缓存作废、本次失败、不自动重试；重填凭据后旧缓存取不到 | 4 | 凭据；开关清单 | 否 | 钉，串行 |
| C7 | 密钥轮换「先测后换」 | `lib/http-routes.cjs`（新接口）；新 `lib/external-system-rotation.cjs`；`lib/external-systems.cjs`；卡片上的入口；测试；钉 | H2、H3 | **必红**：候选测试失败 → 密文逐字节不变，`status` 与 `last_tested_at` 不变；所有者轮换成功 → 密文替换、规则不用重存；非所有者轮换成功 → 所有者改盖、旧授权失效；请求里带地址、路径、方法或其它配置键 → 400；响应与错误里搜不到候选密钥；对 SQL 连接调用 → 400，并指向数据源的凭据接口 | 3 | 凭据 | 否（只 `http`） | 钉，串行 |
| C8 | 宜搭令牌客户端收敛到内核（待拉入） | `lib/yida-token-client.cjs` 及其调用方 | C5；宜搭首发成功并稳定；owner 另批 | 现有宜搭测试一条不改且全部通过；`YIDA_TOKEN_*` 码与时序行为不变 | 4 | 凭据；宜搭文件 | 是 | — |

**起步建议。** 第一批互不相交、可同时开：H1、H3、H5、M2、C5、E1。其中 H3、M2、C5 不依赖 §5 的任何裁定，也不改变用户可见的行为；H1 只取决于 Q6（先落一行还是三行）；H5、E1 要先有 Q10 的记录与备料会签。

## 5. 需要 owner 裁定的问题

| # | 问题 | 与哪条既有裁定有关 | 建议 |
|---|---|---|---|
| Q1 | 没有点名的客户 HTTP 场景时，第 5 步开不开工 | ADR `:932` 的拉入条件是「有客户出处的点名场景，加 owner 对形态的裁定」；收敛计划把它列在「以后再做」（`:113` 起） | 请 owner 点一个场景。没有的话只做 H1、H3、M2 三片（各自有独立价值，不改变可见行为），H4a 之后的片等场景 |
| Q2 | 「工作区内共用」的实际边界只能是「同租户内有集成读权限的成员」，可否接受 | R-114 ④ 写的是「工作区共享」；本树没有工作区成员（§2.4 现状） | 接受，界面照实写。不为此先建工作区成员模型（章程：通用平台能力不预先建设） |
| Q3 | HTTP 首发是否只给盖了戳的所有者用 | R-114 ④「首发只给创建者本人」针对的是数据源；HTTP 没有创建者 | 是，按 §2.1 第 5 条。并请知悉：工作台读入口对读档用户本来就开放，本文不动它 |
| Q4 | 清单连接的令牌交换（一次 POST）算不算「对外写」 | 章程 owner 层第 ③ 项；ADR `:931` 把 OAuth2 划在线外 | 不算业务写。只允许「应用凭据换令牌」这一种，路径与字段只来自清单；授权码式流程仍在线外。请 owner 明确记入登记册，否则 C6 不开工 |
| Q5 | 逐行与翻页等不等真实场景 | ADR `:922` 的拉入条件 | 等。E1、E2 不依赖场景，可先做；E3–E5 有点名场景再开 |
| Q6 | 换地址须重填是否先只落 `http` | ADR §7.5 写的是三个种类一起（ADR `:683`） | 是。K3、桥两行会改变备料在用的更新行为，随各自准入另开片并会签 |
| Q7 | 加密主密钥与盐的轮换是否不在本线 | R-102 的 ADR 写明另立方案（`adr-yida-credential-rotation-20261121.md:3`） | 不在。本文只做连接级的密钥轮换（C7） |
| Q8 | HTTP 读取面板算不算已解封 | R-114 ③ 只解封了「SQL 读取配置」；R-42 的封存栈 | 需要 owner 加一条登记，把 HTTP 读取面板（H6）列入本线 |
| Q9 | 路径参数（`/orders/{id}` 这类读）做不做 | 无既有裁定 | 第一份真实清单需要时再做：批准的路径带一个占位段，键值按严格字符集代入，包装按模板比对。在那之前键只作查询参数 |
| Q10 | 本文对 ADR 的四处修订能否按技术负责人层默认前进 | ADR §4.4（非 `ok` 一律停；读步骤只能在顶层）、§4.6 的残余（完整性键留在系统配置）、ADR `:225`（黑名单） | 按「默认前进加 24 小时否决」记入登记册：`onError`、分支内步骤、完整性键进批准的配置、对象条目白名单。H5、E1、E3 开工前要有这条记录 |
| Q11 | 宜搭令牌客户端何时收敛到通用内核 | 收敛计划第 4 步的开工条件（`:89`）；R-87 | 宜搭首发成功并稳定之后，owner 另批；在那之前两份并存 |

**与其它裁定的关系（无冲突，照实列出）。** R-76：清单不含宜搭，不做服务端宜搭模板库。R-94 ⑤ 与 R-99：不做画布、子流程、代码步骤；逐行是读步骤的属性，编辑器仍是线性的。R-42 与 R-94 ③：本文四步都在 iPaaS 步骤化线内，不开第三条线。R-95：§4 标了守卫、凭据、迁移、开关清单的片，以及 C8（宜搭文件），不在其可接范围内。章程 owner 层 ①④：对真实系统的读、打开任何开关、部署，仍逐项批；本文的验收全部用合成数据与假 `fetch`。

## 6. 没有验证的事

- **没有运行任何测试，没有起服务，没有连数据库或外部系统。** 全部结论来自读代码；难度与依赖是估计，不是实测。
- R-114 读自另一个分支，不在本树的登记册里。前置第 2、3、4 步的设计稿在本树的接管目录里没有找到，文首那张依赖表是按步骤名做的假设。
- 真实 `fetch` 在 `redirect: 'manual'` 下返回的 3xx 响应是什么形态（状态码可见，还是不透明的跳转响应）没有在生产用的 Node 版本上核过；H3 的回环用例就是为它设的。包装用到的全局 `Response` 构造同样只按 Node 18 及以上假设。
- 带读步骤的规则能不能运行在 `workflow_job_v1`（`condition_branch` 的前提）没有核：两个读模块里搜不到 `executionMode`，既没有拒绝，也没有测试证明可行；作业模式的恢复重入路径没有读。E2、E3 开工的第一件事是把它核清楚。
- `http` 在 `raw_containers` 行面上的实际表现只读了执行层代码，没有用夹具跑；ADR 附注 5 说插件里 `requiredKind: 'http'` 的测试只有两处。
- 现场计数一个都没有：存量 `http` 连接数、其中对象条目带请求键的、依赖跳转的源、是否有脚本不带凭据改地址、授权是否已武装、工作区标签的实际取值。
- 打包是否携带 `lib/` 下的 JSON 文件、`require` JSON 在现场安装包里的行为，没有核。
- 通用令牌内核与宜搭客户端能否做到行为对齐没有原型。`yida-token-client.cjs` 与 `yida-token-exchange.cjs` 通读了，调用方只看了引用点。
- C3 假设 core 可以像现有的引用计数那样查询插件的表（先例在 `data-adapters/DataSourceManager.ts:1145-1150` 的说明），具体查询没有写出来验证。
- 前端只细读了目录、向导、SQL 面板和读步骤的编写模块；`multitable/components/MetaAutomationRuleEditor.vue`（七千余行）、`multitable/automationFlowView.ts`、`stores/featureFlags.ts` 只看了结构，E1–E4 的前端工作量是估计。前端必跑测试清单的登记位置在本树没有找到。
- 没有读：`multitable/automation-execution-ledger.ts`、`multitable/automation-outbound-intent.ts`、桥与 K3 两个适配器、`lib/connection-resolver.cjs`、`lib/external-system-config-projection.cjs`。H2 假设所有者戳可以像 `dataSourceOwnerId` 一样出现在公开投影里，没有核投影函数。
- 已知而本文不处理的残余：测试连接、管道、工作台读仍会跟随跳转（ADR OQ5 (b)）；不加回环与内网地址过滤（ADR OQ5 (c) 已裁）；在途名额与令牌缓存都假设单进程部署（ADR `:927`）。
