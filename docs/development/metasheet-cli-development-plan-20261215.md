# MetaSheet CLI 开发方案

**首版目标**　让备料实施人员用一条命令看清某个项目的待确认项、人工暂挂项和交接进度，让脚本能可靠地区分“查到了零条”“功能未配置”和“查询失败”。

| 项目 | 约定 |
|---|---|
| 方案日期与状态 | 2026-12-15 · 开发建议稿，供排期、实现和评审使用 |
| 审阅基线 | [zensgit/metasheet2 · main · 29920e662][head] |
| 交付位置 | 复用 `tools/cli`、包名 `@metasheet/cli`、命令名 `metasheet` |
| 首版验收对象 | 备料实施人员、项目跟进人员、在用户会话下运行的本地脚本 |
| 工作量预估 | P0 + P1 共 5～8 人日，假设现有服务端接口可用，首批以内部安装和合成数据验收 |
| 变更边界 | 新增客户端和测试，按需补 OpenAPI 描述。首版不改业务路由、数据库结构、权限或生产开关 |

文中命令和 JSON 是**拟实现的产品契约**。代码链接指向冻结提交。实际开发前应对照最新 `main` 复查涉及文件，合并前更新基线并重跑验证。

**阅读顺序**　确认范围和估算可先看第 1、8 节，开发人员按第 3～7 节实现命令和接口，测试与交付人员按第 9、10 节验收和回退。

## 1. 首版交付什么

### 1.1 首次登录与查询

以下示例使用合成项目。`config add` 在终端交互读取实例地址，`auth login` 交互读取账号并隐藏密码。已绑定正确组织的用户可以跳过 `org use`。

```bash
metasheet config add demo
metasheet config use demo
metasheet auth login
metasheet org list
metasheet org use demo-org
metasheet auth whoami
metasheet doctor
metasheet stock status --project-no DEMO-01
```

期望的终端输出如下。

```text
生产备料    DEMO-01                      环境 demo

确认台账    已就绪
待确认      2 项
人工暂挂    1 项（已确认后暂挂）
交接进度    第 1 / 3 步 · 备料填写
当前办理    轮到我

查看待确认项
metasheet stock queue list --project-no DEMO-01 --status pending
```

这条命令回答三个问题。用户知道还要判断几项、哪些事项被人工搁置、交接是否轮到自己。它不判定项目是否存在、物料是否齐套或是否允许上线。

### 1.2 版本边界

| 阶段 | 交付内容 | 完成条件 |
|---|---|---|
| P0 · 可安装 | 可执行入口、环境配置、登录与组织切换、输出约定、`doctor` 基础检查 | 离开仓库后能运行命令，在模拟服务上验证身份与组织 |
| P1 · 可交付 | 确认台账检查、确认队列、按项目查交接、按表查交接批次、项目综合状态 | 合成演示跑通，权限拒绝和数据不全均能明确识别 |
| P1 扩展 · 管理员 | BOM 快照列表与指定基线比较 | 独立评审，管理员身份验证通过，缺少基线不能报告对账通过 |
| P2 及以后 | 有客户需求时扩展表格读取、受控写入与 Agent 集成 | 每项有明确业务使用人、权限范围和独立验收条件 |

P0、P1 属于备料交付。首版业务数据只读，认证和切换组织仍有正常的会话副作用。只访问已配置的 MetaSheet 服务，不连接数据库、PLM、K3 或宜搭，不发消息、不触发刷新、不调用台账初始化或交接推进。真实客户数据、生产写入、部署、开关、外部发布和发送继续按仓库规则单独授权。K3 写回永久排除。

## 2. 从现有代码出发

| 现状与证据 | 对实现的影响 |
|---|---|
| [工作区已包含 tools 和 SDK][workspace]。[CLI 清单][cli] 声明 `metasheet → ./dist/index.js`，使用 Commander 和 TypeScript | 直接在原包补 `src/index.ts`，不再创建同名包 |
| [编译配置][tsconfig] 使用 CommonJS，当前 [src 目录][cli-src] 只有 [插件创建命令][create]。[已有测试][oldtest] 只验证环境和简单运算 | 改为 ESM，保留脚手架源码并隔离。CI 必须启动编译后的入口和安装后的命令 |
| [SDK 包导出][sdkexport] 和 [生成脚本][sdkbuild] 区分类型与运行时 | 从 `@metasheet/sdk` 导入类型，从 `@metasheet/sdk/client` 导入 `createClient` |
| [SDK 请求实现][sdkrequest] 自动带 Bearer，JSON 解析失败回退为空对象。[重试方法][sdkretry] 遇到 409 会重新读取并再发一次 | 登录使用独立的无认证请求。已登录调用只用 `request`，逐接口验证状态、响应结构和必填字段 |
| [确认队列][queue-route]、[项目交接][handoff-route] 已有服务端实现。[批次列表][batch-schema] 和 [快照读取][snapshot-schema] 有 OpenAPI 描述 | 沿用 HTTP 业务接口。补齐台账、队列、项目交接三条 GET 契约，避免复制前端依赖和业务算法 |
| [全局认证][jwt] 和 [API Token 路径清单][allowlist] 对方法和路径有限制 | 备料使用用户会话。`mst_` 令牌不适用于这些备料命令及 `/api/auth/me`，不要自动换用高权限凭据 |

**前次可行性验证**　在 `7596ff8ac` 上干净编译仅生成 `dist/commands/create.js`。确认决策 23 项、项目交接 92 项、快照读取 23 项，共 138 项现有插件测试通过。临时验证使用 Commander、真实 SDK、实际插件路由与内存数据，覆盖成功、未配置、权限拒绝。到本次基线的[增量][delta]仅涉及多维表端到端测试及相关 CI。这些结果不计入新 CLI 的验收，也没有覆盖实际登录、凭据库和安装。

## 3. 命令契约

### 3.1 公开命令

下表均省略前缀 `metasheet`。尖括号中的内容为必填参数，方括号为可选项。

| 命令 | 返回或效果 |
|---|---|
| `--help`、`--version` | 本地执行，无配置、无凭据、无网络也可用 |
| `config add <name> [--org <orgId>]` | 交互创建环境，拒绝覆盖同名配置。可预设目标组织，配置本身不授予组织访问权 |
| `config list`、`config use <name>` | 列出环境别名和当前项，或设置默认环境。切换环境不会复制登录状态 |
| `auth login` | 隐藏密码输入，完成身份验证并按第 4 节保存会话 |
| `auth whoami` | 返回当前用户标识、当前组织和是否需要选择组织，隐藏个人联系方式 |
| `auth logout` | 清除指定环境的本地会话并明确提示服务端会话未撤销 |
| `org list`、`org use <orgId>` | 列出当前有效成员组织，或切换组织并验证新会话 |
| `doctor` | 检查配置、会话、组织和台账就绪性，输出每一步的结果与建议 |
| `stock status --project-no <no>` | 组合查询未过滤队列及项目交接，返回计数和当前步骤 |
| `stock queue list --project-no <no> [--status <state>] [--limit <n>]` | 返回筛选范围内的总数、分类计数与有限行摘要 |
| `stock handoff status --project-no <no>` | 读取项目交接进度和是否轮到当前用户 |
| `stock handoff list --sheet <sheetId>` | 仅列出服务端允许当前用户查看的交接批次 |
| `stock snapshot list --project-id <id>` | P1 扩展。管理员查看内部 BOM 快照的版本和完整性 |
| `stock snapshot diff <batchId> --base <baseId>` | P1 扩展。管理员对比两个明确指定的批次 |

`projectNo` 是业务项目号，`projectId` 是业务项目 ID，`sheetId` 是多维表 ID。项目交接、行交接批次和 BOM 快照又分别使用不同的对象与标识。命令不猜测转换关系，也不提供可自由拼接路径的 `api` 命令。

### 3.2 公共参数与优先级

| 参数 | 行为 |
|---|---|
| `--profile <name>` | 单次指定环境，优先于 `config use` 保存的默认项。两者均缺失时拒绝远程调用，禁止自动选择第一个环境 |
| `--json` | 标准输出只写一个 JSON 对象和换行。关闭颜色、动画、提示和交互 |
| `--quiet` | 关闭进度和建议文字，保留结果、错误和退出码 |
| `--no-interactive` | 缺少必要输入直接失败。无终端或 `--json` 时自动生效 |
| `--timeout <ms>` | 推荐默认 15000，允许 1000～120000 的整数。按一次命令的网络总预算计时，超时取消在途请求 |
| `--token-stdin` | 仅供 `auth whoami`、`org list`、`doctor` 和 `stock` 读取一次性传入的用户会话。要求显式 `--profile`，不写入凭据库，不回退到已保存的会话 |

CLI 不接受 `--password`、`--token`、`--tenant-id`、任意请求头或跳过证书校验的参数。无效命令、重复的单值参数、未知选项和参数冲突在网络请求前失败。帮助文本同时给出中文说明和可复制的合成示例。

## 4. 身份与组织

### 4.1 配置与凭据分开存放

- 建议将非敏感配置保存在用户配置目录下的 `metasheet/profiles.json`，字段为 `schemaVersion`、`activeProfile` 和按别名索引的 `profiles`。每项仅存实例根地址、预期组织及必要偏好。实例根地址不含 `/api` 后缀、账号、查询串或片段。日志、证据和示例不记录实际地址。
- 正式使用要求 HTTPS 和证书校验，禁止自动跟随重定向。地址与别名共同区分凭据。创建环境时可用 `--org` 设置预期组织，也可在首次成功选定组织后绑定。配置文件使用用户私有权限、临时文件加原子替换。并发改写时失败退出，禁止用旧令牌覆盖新组织。
- 通过 `CredentialStore.get/set/delete` 封装系统凭据库，Windows 优先验证。保存会话令牌及其绑定的用户、组织和环境。密码只在一次登录请求中使用。凭据库不可用时，交互登录在发请求前中止并提示单次输入方式，禁止降级到明文文件。
- `--token-stdin` 仅从管道读取一行，拒绝空输入、多行和 `mst_` 令牌。必须先配置预期组织才能以此方式运行备料查询。只在本进程使用该会话，输出、调试信息、崩溃报告和命令历史均不得带入凭据。长期自动化的机器身份另行设计。

### 4.2 会话时序

认证路径统一以 `/api/auth` 开头。这组接口的成功标志为 `success`，集成和多维表业务接口使用 `ok`。适配器分别解析，业务命令不接触原始响应。

| 顺序 | 请求 | 必须验证的结果 |
|---|---|---|
| 1 | [POST /login][login]，仅提交 `identifier`、`password` | 账号去首尾空格，长度 1～255。密码保持原样。检查 `data.token`、用户 ID、`data.passwordChangeRequired`。被限流时读取安全的 `retryAfter`，不重试 |
| 2 | [GET /me][me] | 用户与会话一致。若 `data.user.must_change_password` 或登录改密标志为真，停止并提示先完成改密，不保存该新令牌 |
| 3 | [GET /session-orgs][orgs] | 核验 `orgs` 和 `currentOrgId`。当前组织必须仍在成员列表中，业务请求还要求与环境预期组织相符 |
| 4 | 用户执行 `org use` 后 [POST /session-org][switch]，请求体只含 `orgId` | 校验返回用户、`currentOrgId` 和新令牌。用新令牌复查步骤 2、3，验证通过后再切换本地绑定 |
| 5 | `auth logout` | 仅清当前环境的本地凭据，返回 `localCleared: true`、`remoteRevoked: false`。清理失败须报错 |

**组织未选定时**，[服务端可能返回空组织][tenant]。允许保存处于“待选组织”的登录会话，允许 `whoami`、`org list`、`org use`、`logout`，禁止发送备料请求。组织可选时给出 `org use` 提示，零个成员组织时提示核实成员关系。不能按列表第一项代选，也不能通过请求头改变组织。

**每条远程业务命令**只读取一次配置和令牌，并先验证身份及当前组织。整个命令使用同一会话。只有用户明确执行 `org use` 且服务端复核成功，才允许改变已绑定的预期组织。401 要求重新认证，403 不提权，切换返回 409 或校验失败时停止并要求重新登录。首版不自动刷新令牌。`doctor` 遇到未选组织报告失败并跳过业务检查。

**退出语义**需写进帮助。通用 [POST /logout][logout] 在单会话撤销无结果时可能撤销全部会话，首版不调用。未来如支持远程撤销，只能针对可确认由 CLI 创建的当前会话，利用 [会话查询][sessions] 和 [指定会话撤销][revoke]，并核验返回的会话标识和撤销时间。不得回退到全局退出。

## 5. 业务接口及判定规则

### 5.1 请求清单

下表 `S` 表示 `/api/integration/stock-preparation`，`M` 表示 `/api/multitable`。业务请求只允许表列的 GET。权限判断由服务端完成，客户端不依据本地角色推断授权。

| 编号 | 路径及参数 | 使用场景与允许输出 |
|---|---|---|
| A | [`S/confirmation-decisions/readiness`][ready-route]，无查询参数 | 本组织的台账状态。只展示 `ready`、`present`、`mode`、缺失字段数，不输出内部字段清单 |
| B | [`S/confirmation-decisions`][queue-route]，必传 `projectNo`，可传 `status` | 项目的确认队列。汇总读取 `rowCount`、`byStatus`、`parkedCount`。明细仅投影决策 ID、冲突类别、状态、处理动作 |
| C | [`S/handoff`][handoff-route]，必传 `projectNo` | 项目交接。返回是否启用、步骤、是否结束、是否轮到本人。禁止拉取处理人名单 |
| D | [`M/sheets/{sheetId}/stock-prep-handoffs`][batch-routes] | 行交接批次。只展示 `available`、批次 ID、步骤和状态，不自动读取行明细或历史 |
| E | [`S/snapshot-batches`][snapshot-route]，必传 `projectId` | 管理员扩展。列出批次 ID、版本、行数和 `incomplete` |
| F | [`S/snapshot-batches/{batchId}/diff`][snapshot-route]，传 `baseSnapshotBatchId` | 管理员扩展。输出已核实的基线、分类差异数及阻断级别异常数量 |

- A、B、C 要求 [`stock-prep:read`][stock-perm] 或服务端认可的管理员权限。单持 `stock-prep:operate` 或 `integration:write` 均不足。C 还校验已认证租户及成员关系，故 B 成功不能代替 C 授权。
- D 还会验证[项目表登记、当前成员和参与关系][batch-scope]以及[表读取权限][batch-list]。`available: false` 表示功能不可用。`available: true` 且列表为空表示没有可见批次。两种情况都不能宣布全部办结。
- E、F 要求 `integration:admin` 或平台管理员。不得为查看项目进度要求普通操作员取得管理员权限。
- 首版所有 `--project-no` 统一采用[项目交接的严格格式][project]。长度 1～80，首位 ASCII 字母或数字，后续还允许 `. _ - /`，保留大小写和前导零。用 `URLSearchParams` 序列化查询参数，路径 ID 按单段验证和编码。拒绝空段和路径导航段。

### 5.2 `stock status` 如何组合

先验证会话和组织，再按 A → B → C 的顺序查询。首版采用顺序请求，便于在权限失败或台账缺失时立即停止。三个结果来自分开的请求，不能用作同一时点的对账证明。

| 观察到的结果 | CLI 处理 | 退出码 |
|---|---|---:|
| A 返回 [`ready: false`][ready-data] | 区分台账缺失、字段不全。跳过 B、C，报告 `LEDGER_NOT_READY`，不填零，不调用 `ensure` | 6 |
| A 正常，B 返回 409 | 台账可能在检查后改变。报告不可用，不重试，不输出上一次结果 | 6 |
| B 返回 413 | 超过[服务端读取上限][queue-bound]，报告查询无法完整返回，不截取前几页冒充总数 | 6 |
| B 成功，C 返回 [`configured: false`][handoff-off] | 队列计数有效，交接标为 `not_configured`，步骤和是否轮到本人均为 `null` | 0 |
| C 返回 [501][handoff-store] 或超时 | 报告失败阶段，`ok: false`。不把接口不可用解释为未配置 | 7 |
| A、B 或 C 的响应不符合契约 | 返回 `INVALID_RESPONSE` 和失败阶段，丢弃部分结果 | 1 |
| 任一请求返回 401 或 403 | 停止后续请求，丢弃已读的业务结果，输出脱敏错误 | 3 或 4 |
| 所有必需结果有效 | 返回汇总。待确认数量大于零也算查询成功 | 0 |

`stock queue list` 单独执行 A、B。`stock handoff status` 单独执行 C，不依赖台账。`stock handoff list` 只执行 D。`doctor` 逐步检查本地配置、会话、组织和 A，遇到失败标记剩余项为 `skipped`。它不需要项目号，也不证明项目或外部连接可用。

### 5.3 计数和交接语义

1. **查询全项目必须省略 `status`。** [服务端先筛选再计数][queue-data]。`--status` 只允许 `pending`、`confirmed`、`superseded`。已筛选的计数仅代表该筛选范围。`parkedCount` 是已确认且动作是 `manual_hold` 的子集，不能再加进总数。
2. **真实零值需要完整响应。** 校验所有计数为非负整数，`rowCount` 等于返回行数和三种已知状态计数之和，暂挂数不大于已确认数。仅在校验成立时将缺少的已知状态键补零。未知状态、矛盾计数、必填项缺失一律报告 `INVALID_RESPONSE`，禁止将服务端动态键直接拼入输出。
3. **限制展示不改变查询。** `queue list --limit` 默认 20，允许 1～200，仅截取展示行。JSON 另带 `matched`、`shown`、`truncated` 和筛选条件，计数基于截取前结果。服务端以每页 500 条、最多 50 页读取，最后一页仍满会拒绝请求。CLI 不增加后台分页参数或自动轮询。
4. **交接步骤从零开始。** [无游标时默认第 0 步][handoff-off]，不能据此认定项目存在。`terminal: true` 仅表示正在最后一步，只有 [`completed: true`][handoff-on] 才显示已完成交接。输出 `state` 为 `not_configured`、`in_progress` 或 `completed`。只在进行中将 `stepIndex + 1` 展示为第几步，中文名称对齐[服务端枚举][steps]。
5. **快照比较必须有依据。** 扩展版要求 `--base`，当前批次和基线必须不同，核对回传的两个 ID。[未建表的自动比较可能得到零计数][diff-empty]，[不完整批次应被拒绝][diff-invalid]。404、409、基线为空和 ID 不匹配都不能出具“无差异”结论。[阻断级别计数][blocking] 包含已解决项，不能改名为“未解决阻断数”。

## 6. 终端、脚本与 Agent 共用的结果

### 6.1 JSON v1

运行 `metasheet stock status --project-no DEMO-01 --json` 的成功示例如下。`stepIndex` 保留服务端的零基索引，`currentStep` 是 `currentStepKey` 的 CLI 字段名。`pending` 和 `parked` 来自同一份未筛选结果。

```json
{
  "schemaVersion": 1,
  "ok": true,
  "command": "stock status",
  "data": {
    "ledger": { "ready": true, "missingFieldCount": 0 },
    "pending": 2,
    "parked": 1,
    "handoff": {
      "state": "in_progress",
      "configured": true,
      "currentStep": "prep_entry",
      "stepIndex": 0,
      "stepCount": 3,
      "isCurrentHandler": true
    }
  }
}
```

交接阶段被拒绝时，进程返回 4，标准输出仅包含以下对象。

```json
{
  "schemaVersion": 1,
  "ok": false,
  "command": "stock status",
  "error": {
    "code": "FORBIDDEN",
    "stage": "handoff",
    "message": "当前会话无权查询项目交接。",
    "retryable": false
  }
}
```

- `ok` 表示所请求的查询是否按约定完成。只有 `ok: true` 才有业务 `data`。失败结果使用固定的 `error.code`、`stage`、本地化提示和 `retryable`，不转发服务端原始消息。`doctor` 失败时可附只含检查名和状态的 `error.checks`。
- 表格与 JSON 使用同一份字段白名单，避免输出原始用户对象、会话、地址、物料内容、备注、请求体和响应头。正常交互可展示查找对象所需的标识，CI、问题单和共享证据只保留合成标识或计数与错误码。
- JSON 模式的成功和失败均只写一个对象到 stdout。stderr 仅允许脱敏诊断，不重复 JSON。非 JSON 模式下错误写 stderr，禁用颜色时无 ANSI 转义序列。
- 同一 `schemaVersion` 允许增加可选字段，不改已有字段类型、含义和退出码。删除字段或改变语义需要升版。脚本先检查进程退出码、`schemaVersion` 和 `ok`，再读取 `data`。不得按中文提示做自动判定。

### 6.2 退出码

| 码 | 分类 | 典型错误与用户动作 |
|---:|---|---|
| 0 | 请求成功 | 空队列、存在待办、交接未配置均可为成功，继续读业务字段 |
| 1 | 本地或协议错误 | `INVALID_RESPONSE`、`CREDENTIAL_STORE_UNAVAILABLE`。检查版本或本机凭据库 |
| 2 | 命令或配置错误 | `INVALID_ARGUMENT`、`PROFILE_REQUIRED`、`INTERACTION_REQUIRED`。修正参数 |
| 3 | 会话不可用 | `AUTH_REQUIRED`、`PASSWORD_CHANGE_REQUIRED`。重新登录或先改密 |
| 4 | 授权或组织不符 | `FORBIDDEN`、`ORG_REQUIRED`、`ORG_MISMATCH`。检查组织和授权 |
| 5 | 资源不存在 | `NOT_FOUND`。核实表或批次标识，不能推断接口未部署时数据为空 |
| 6 | 业务条件不满足 | `LEDGER_NOT_READY`、`LIST_LIMIT_EXCEEDED`、`BATCH_INCOMPLETE`。核查业务条件 |
| 7 | 服务或通信异常 | `TIMEOUT`、`RATE_LIMITED`、`SERVICE_UNAVAILABLE`。检查服务或稍后重试 |

先按已审核的错误码映射特例，随后处理 HTTP 状态。其余 400、422 归入 2，401 归入 3，403 归入 4，404 归入 5，409、413 归入 6，429、5xx 及网络失败归入 7。组织切换时的 `authentication_changed` 特判为 3。未知成功结构归入 1。首版不自动重放请求，`retryable` 仅作为提示，限流、超时和临时不可用可标真。

## 7. 工程实现

### 7.1 模块与依赖

```text
tools/cli/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                 # 进程入口，设置 process.exitCode
│   ├── program.ts               # Commander 注册、解析与依赖注入
│   ├── commands/
│   │   ├── auth.ts
│   │   ├── config.ts
│   │   ├── org.ts
│   │   ├── doctor.ts
│   │   ├── create.ts            # 保留现有插件脚手架，首版不注册
│   │   └── stock/
│   │       ├── status.ts
│   │       ├── queue.ts
│   │       └── handoff.ts
│   ├── core/
│   │   ├── profile.ts
│   │   ├── credentials.ts
│   │   ├── session.ts
│   │   ├── transport.ts
│   │   ├── errors.ts
│   │   └── output.ts
│   └── api/
│       ├── auth.ts
│       ├── stock.ts
│       └── schemas.ts
└── test/
    ├── fixtures/
    ├── unit/
    ├── contract/
    └── smoke/
```

| 组件 | 开发要求 |
|---|---|
| 入口和构建 | `package.json` 设置 `type: module`、`bin.metasheet`、`files`、`private: true`。`index.ts` 第一行是 `#!/usr/bin/env node`。`module` 和 `moduleResolution` 使用 `NodeNext`，本地相对导入使用 `.js`，编译失败不发布残留产物 |
| 依赖 | 沿用 Commander、Inquirer 等已有库，增加 `@metasheet/sdk` 的 `workspace:*` 依赖以及运行时校验库 Zod，更新 `pnpm-lock.yaml`。锁定凭据库适配方案前验证受支持的 Windows 环境能写入、读取和删除测试会话 |
| `program.ts` | 导出可测试的 `run(argv, deps)`，注入标准流、凭据库、配置目录、时钟和 Fetch。集中处理 Commander 帮助、未知参数及异常，只有入口决定退出码 |
| `transport.ts` | 匿名登录和认证请求分开。认证走 SDK 的 `request`，注入带超时和重定向限制的 Fetch。仅接受预定义方法和相对路径。所有调用共用本次命令的组织与身份快照 |
| `api/*.ts` | 从生成类型提取请求和响应类型，Zod 校验运行时数据，统一处理 [集成响应][envelope] 与认证响应，字段投影后再交给命令 |
| `commands/stock/*.ts` | 只负责编排和展示所需的转换，不复制服务端权限判断、BOM 差异算法和流程推进逻辑 |
| `output.ts` | 输出函数只接受投影后的对象。过滤终端控制字符，控制列宽。JSON 不裁剪内容，不输出堆栈、底层 SDK 对象或任意错误文本 |

### 7.2 OpenAPI 与 Web 对齐

1. 在 `packages/openapi/src/paths/integration-stock-prep-workbench-read.yml` 新增 A、B、C 的 GET 描述。明确可选状态、未配置分支、字段可空性、权限、状态码和错误格式。不要重复定义现有 D、E、F。
2. [合并脚本][openapi-build] 读取 `paths/*.yml` 并按路径合并。新建文件前查重，复用组件放在 `packages/openapi/src/base.yml` 或使用内联 schema。不得直接手改生成的 `index.d.ts`。
3. 使用现有 [Web 队列调用][webqueue]、[Web 交接调用][webhandoff] 和插件真实路由作为对照，建立合成数据契约测试。不要导入 Vue、Pinia、浏览器存储或 Web 的 `apiFetch`。
4. 生成 SDK 后验证路径、查询字段和 200/4xx 合约。单独执行 CLI 测试，确认生成类型、运行时解析及命令输出一致。已有代码生成检查不能代替这些断言。

## 8. 开发任务拆分

每个任务都交付可运行代码和测试。下表按单人净开发时间估算，测试随实现提交。任务编号只用于本方案跟踪。

| 任务 | 依赖 | 主要改动 | 独立验收 | 人日 |
|---|---|---|---|---:|
| T1 · 命令入口 | 无 | `tools/cli` 清单、编译配置、`index.ts`、`program.ts`、基础输出 | 干净构建、离线帮助、未知参数、真实进程退出码 | 0.5～1 |
| T2 · 身份和环境 | T1 | `core`、`api/auth.ts`、`auth/config/org/doctor` | 合成账号登录、显式选组织、身份不符时零业务请求、单环境本地退出 | 1.5～2 |
| T3 · 读取契约 | 可与 T1、T2 并行 | OpenAPI、SDK 生成物及合成契约样例 | A、B、C 的成功与失败分支可被类型检查和运行时测试识别 | 0.5～1 |
| T4 · 台账与队列 | T2、T3 | `api/stock.ts`、`queue.ts`、`doctor` 台账检查 | 全量与筛选计数、台账缺失、413 限制、输出白名单 | 1～1.5 |
| T5 · 交接和项目汇总 | T4 | `handoff.ts`、`status.ts`、输出投影 | 区分两个交接入口，正常、未配置、权限拒绝、终步未完成均演示通过 | 1～1.5 |
| T6 · 交付验收 | T5 | CI、安装冒烟测试、`tools/cli/README.md` | Windows 与 Linux 干净安装可用，合成演示可复现，本地退出后不残留凭据 | 0.5～1 |

**合计**　P0 为 T1～T2，约 2～3 人日。P1 为 T3～T6，约 3～5 人日。建议先交付 P0 可安装包，再交付只读备料命令。估算不含管理员扩展、生产联调、独立二进制、跨平台原生凭据组件移植、审批等待或外部发布。若凭据库在目标系统不可用，应单列适配工作，不能把仅有内存模拟的演示标为登录验收完成。

## 9. 测试与交付门槛

### 9.1 自动化验收矩阵

所有测试使用合成身份、临时配置目录、假凭据库或测试专用的系统凭据项。业务契约测试将 SDK 的 Fetch 注入内存路由，记录实际请求方法、路径模板和次数。进程测试另用隔离的模拟 HTTP 服务，禁止访问真实业务系统。

| 用例 | 输入或条件 | 可自动断言的结果 |
|---|---|---|
| C01 | 全新安装，无配置 | `--help`、`--version` 退出 0，网络请求数为 0，版本与包一致 |
| C02 | 未知命令、非法项目号、重复参数、非交互登录缺输入 | 退出 2，不发请求。`--json` 下失败也能直接解析 |
| C03 | 先登录环境 A，再切换到 B | B 未登录时退出 3。A 的会话未被发送或覆盖 |
| C04 | 登录返回强制改密、既有会话被撤销、登录限流 | 分别返回 3、3、7。没有自动重试或保存改密期新会话 |
| C05 | 多组织未选、已退出组织、切换响应组织不匹配 | 未选或不符时业务请求为 0。切换失败不保存不一致的新令牌 |
| C06 | 本机退出，另一个环境仍登录 | 只移除当前项，无远程退出请求，另一环境继续可用 |
| C07 | 台账正常、2 条待确认、1 条已确认且人工暂挂、交接第 0 步 | 请求 A、B、C 各一次，B 不带 `status`。输出 `pending=2`、`parked=1`、第 1 步，退出 0 |
| C08 | 相同数据，筛选 `pending` 并限制 1 条 | `matched=2`、`shown=1`、`truncated=true`，筛选范围暂挂为 0。请求不附加 `limit` |
| C09 | 台账缺失或不完整、读取期间台账消失、队列超限 | 均退出 6，缺失时不查 B、C。409 或 413 后不继续，无初始化、无截断成功 |
| C10 | 无交接配置、交接在最后一步、已完成交接 | 分别为 `not_configured`、`in_progress`、`completed`。最后一步与完成有不同输出 |
| C11 | B 成功、C 返回 403 或 501 | 分别退出 4、7，不吐出部分计数。不得当作未配置或无待办 |
| C12 | 批次功能不可用、空列表、只返回本人参与的批次 | 保留可用性差异，不发批次详情请求，不推测不可见批次 |
| C13 | 200 但响应为 HTML、缺字段、未知状态、计数不守恒 | 退出 1，错误为 `INVALID_RESPONSE`，无伪造的零值 |
| C14 | 令牌、个人信息、材料值和控制字符测试标记出现在响应或异常里 | stdout、stderr、日志、快照、CI 证据均无测试标记或原始错误 |
| C15 | 请求超时、重定向、`mst_` 用于备料、凭据库不可用 | 取消超时请求，禁止转发凭据，令牌类型错误在本地中止，禁止明文兜底 |
| C16 | 空队列、没有交接游标，项目号以 0 开头且含 `/` | 原样传递项目号，真实零条与默认步骤可显示，绝不宣称项目存在或已完工 |
| C17 | 管理员扩展的比较基线缺失、跨项目或批次不完整 | 分别验证参数拒绝、服务端 404/409、无重试、无“对账通过”结论 |

C01～C16 是首版验收范围。C17 随管理员扩展进入 CI。新增 CLI 代码以行和函数覆盖率均达到 80% 为目标，组织不符、权限拒绝和凭据隔离必须各有反例。测试还要断言业务请求全部为登记过的 GET，模拟通知、外部读取和业务写入的调用次数均为零。

### 9.2 验证命令

以下是**实现完成后**在仓库根目录运行的验证步骤。版本可沿用现有 [集成 CI][ci] 的 Node 20.x 和 pnpm 10.16.1。变更依赖的开发提交先更新锁文件，CI 从干净检出开始。

```bash
pnpm install --frozen-lockfile
pnpm openapi:generate:sdk
pnpm openapi:validate
git diff --exit-code -- packages/openapi/dist packages/openapi/dist-sdk
pnpm --filter @metasheet/openapi guard:codegen

pnpm --filter @metasheet/cli build
pnpm --filter @metasheet/cli exec vitest run --watch=false
node tools/cli/dist/index.js --help
node tools/cli/dist/index.js --version

node plugins/plugin-integration-core/__tests__/stock-preparation-confirmation-decisions.test.cjs
node plugins/plugin-integration-core/__tests__/stock-preparation-handoff.test.cjs
node plugins/plugin-integration-core/__tests__/stock-preparation-snapshot-reads.test.cjs
pnpm --filter plugin-integration-core test
pnpm validate:all
```

生成物差异检查应在已提交对应合约和生成物的候选版本上执行。首次编写合约时先审阅生成差异。任一验证命令非零即停止该项流水线，不用后续命令的成功覆盖前面失败。

### 9.3 Windows 合成场景验收脚本

先按第 1 节创建已登录的 `demo` 环境，将它指向 C07 的隔离模拟服务。下方脚本供 CLI 实现后在 PowerShell 中验证实际安装命令。它会检查退出码和字段类型，避免缺失字段被当成零。脚本只打印合成用例的通过标记。

```powershell
$ErrorActionPreference = 'Stop'
$raw = & metasheet stock status --profile demo --project-no DEMO-01 --json
$cliExit = $LASTEXITCODE
if ($cliExit -ne 0) { throw "C07 failed with exit code $cliExit" }

$result = ($raw -join "`n") | ConvertFrom-Json -ErrorAction Stop
if ($result -is [array] -or ($result.schemaVersion -isnot [long] -and $result.schemaVersion -isnot [int]) -or
    $result.schemaVersion -ne 1 -or $result.ok -isnot [bool] -or -not $result.ok -or
    $result.command -cne 'stock status') {
  throw 'C07 invalid response'
}
foreach ($key in @('pending', 'parked')) {
  $count = $result.data.$key
  if ($count -isnot [long] -and $count -isnot [int]) { throw 'C07 invalid count' }
}
$turn = $result.data.handoff
if ($result.data.pending -ne 2 -or $result.data.parked -ne 1 -or
    $turn.state -cne 'in_progress' -or $turn.currentStep -cne 'prep_entry' -or
    $turn.isCurrentHandler -isnot [bool] -or -not $turn.isCurrentHandler) {
  throw 'C07 unexpected business result'
}
Write-Output 'C07 PASS'
```

### 9.4 独立安装与演示

1. 新增 `.github/workflows/metasheet-cli.yml`，覆盖 CLI、SDK、OpenAPI 源、备料读取代码、会话与相关权限、工作区清单、锁文件及工作流自身。PR 和合并队列都能触发，Windows、Linux 各跑一次真实进程测试。
2. 在临时目录分别打出 SDK、CLI 的本地 tarball。使用本地依赖覆盖将 CLI 的 SDK 依赖锁定到刚打出的包，验证实际解析路径不指向仓库或全局安装。通过安装生成的 `metasheet` 命令及 Windows 命令包装文件运行帮助和一条合成数据查询。
3. 合成服务提供两个组织、两种权限和 C07 数据。现场演示顺序为登录、核实组织、查综合状态、筛选队列、查询批次、切换到无权限用户、验证拒绝、本机退出。Windows 额外验证真实系统凭据库内的测试项已删除。
4. 验收证据仅保留提交号、包版本、构建摘要、平台、测试计数、退出码和合成输出。仓库内临时产物放在 `artifacts/` 或 `tmp/`。没有真实客户授权时不得把测试实例换成客户环境。

## 10. 交付、回退与后续扩展

### 首版交付清单

- [ ] 内部可安装包与对应 SDK 版本可追溯到同一提交，安装说明已在干净环境复现。
- [ ] `tools/cli/README.md` 写明受支持平台、配置路径、登录、组织、退出范围、退出码和常见故障。
- [ ] 所有公开命令有帮助、示例、允许输出字段和错误场景，C01～C16 通过。
- [ ] 未引入数据库迁移、权限扩大、新的服务端开关、客户连接或自动业务写入。
- [ ] 对外发布、客户安装和真实数据验证分别记录授权。本计划本身不构成执行授权。

**回退方法**　停止调用新命令的脚本，逐环境执行本机退出并确认凭据已清除，退回前一套匹配的 CLI 与 SDK，首次安装可直接卸载。保留非敏感配置备份。首版无业务数据迁移，不需要数据库回滚。若用户还要求撤销服务端会话，按第 4 节处理并单独确认结果。

### 后续需求进入条件

| 方向 | 建议命令 | 启动前要解决的问题 |
|---|---|---|
| 表格查询 | `field list`、`record list/get`、`view` | 先选一个客户实际要查的表。使用已允许的方法、路径、`fields:read` 或 `records:read`，验证表范围、行列权限和分页。筛选语法只能映射到已支持的查询能力 |
| 受控写入 | `record create/update/import` | 逐接口核对预览、幂等键、版本控制和审计支持。没有服务端保证时不承诺安全重试。生产写入单独授权 |
| Agent 和定时任务 | 复用 `--json --no-interactive` | 首先消费只读结果。无人值守备料必须另行设计受限、可撤销、有过期时间的机器身份，不长期保存个人会话 |
| 插件开发 | `plugin create` | 对原脚手架补名称与目标目录约束、模板验证、覆盖保护和临时目录测试后独立开放 |
| 审批、工作流、集成 | 只为已批准的具体业务动作设计命令 | 审批、通知和外部发送有业务副作用。逐项评审权限、重放风险和审计，不开放任意操作透传 |

**首个开发任务**　从 T1 开始。先补真实入口与安装后冒烟测试，使缺失 `dist/index.js` 时 CI 确实失败。随后以 C07 所示项目作为贯穿登录、查询和退出的同一组合成样例。

[head]: https://github.com/zensgit/metasheet2/commit/29920e662cdeb008f06af04afa64fb794e98ea45
[delta]: https://github.com/zensgit/metasheet2/compare/7596ff8acd8d1bbfb0d99a707d92e433389697d5...29920e662cdeb008f06af04afa64fb794e98ea45
[cli-src]: https://github.com/zensgit/metasheet2/tree/29920e662cdeb008f06af04afa64fb794e98ea45/tools/cli/src
[workspace]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/pnpm-workspace.yaml#L1-L6
[cli]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/tools/cli/package.json#L2-L19
[tsconfig]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/tools/cli/tsconfig.json#L1-L11
[create]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/tools/cli/src/commands/create.ts#L16-L47
[oldtest]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/tools/cli/test/cli.test.ts#L3-L16
[sdkexport]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/dist-sdk/package.json#L5-L17
[sdkbuild]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/dist-sdk/scripts/build.mjs#L71-L108
[sdkrequest]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/dist-sdk/client.ts#L496-L537
[sdkretry]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/dist-sdk/client.ts#L562-L577
[queue-route]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L14215-L14240
[handoff-route]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L14840-L14882
[batch-schema]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/src/paths/multitable.yml#L2507-L2538
[snapshot-schema]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/src/paths/integration-stock-prep-read.yml#L11-L34
[jwt]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/index.ts#L2153-L2167
[allowlist]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/multitable/oapi-read-allowlist.ts#L29-L91
[login]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L880-L925
[me]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L2327-L2356
[orgs]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L1542-L1554
[switch]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L1556-L1619
[tenant]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/auth/AuthService.ts#L452-L486
[logout]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L1507-L1529
[sessions]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L1625-L1643
[revoke]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/auth.ts#L1698-L1731
[ready-route]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L14176-L14193
[batch-routes]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L707-L712
[snapshot-route]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L11593-L11636
[stock-perm]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs#L849-L860
[batch-scope]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L123-L170
[batch-list]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/core-backend/src/routes/stock-preparation-row-handoffs.ts#L461-L499
[project]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-common.cjs#L51-L66
[ready-data]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-confirmation-decisions.cjs#L439-L462
[queue-bound]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-confirmation-decisions.cjs#L570-L614
[handoff-off]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L14887-L14921
[handoff-store]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L6288-L6298
[queue-data]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-confirmation-decisions.cjs#L1171-L1223
[handoff-on]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L14977-L14991
[steps]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs#L116-L137
[diff-empty]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-snapshot-reads.cjs#L466-L478
[diff-invalid]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-snapshot-reads.cjs#L502-L542
[blocking]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/stock-preparation-snapshot-reads.cjs#L554-L570
[envelope]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/plugins/plugin-integration-core/lib/http-routes.cjs#L1151-L1171
[openapi-build]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/packages/openapi/tools/build.ts#L10-L26
[webqueue]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/apps/web/src/services/integration/stockPreparation/confirmationQueue.ts#L394-L417
[webhandoff]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/apps/web/src/services/integration/stockPreparation/confirmationQueue.ts#L573-L585
[ci]: https://github.com/zensgit/metasheet2/blob/29920e662cdeb008f06af04afa64fb794e98ea45/.github/workflows/integration-guard.yml#L673-L708
