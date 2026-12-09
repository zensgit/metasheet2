# R86 宜搭读表修复与验证

适用于已安装 #7062 热修的 R86 备料工作台。2026-12-04 现场只读复测，旧备料表成功读取 26 个字段，19 个可映射。新表用原参数取得钉钉令牌，宜搭仍以 HTTP 400 拒绝读取。新应用专属令牌尚未取得，使用正确凭据时的结果待验证。

[GitHub 修复包 v2、校验文件和本文下载](https://github.com/zensgit/metasheet2/releases/tag/r86-yida-form-compat-20261204-v2) · [源代码 PR #7075](https://github.com/zensgit/metasheet2/pull/7075) · [组织 ID 选填后续包](yida-r86-optional-org-verification.md)

## 修复前的结果

| 目标 | 钉钉令牌 | 宜搭读取表单定义 | 现场判断 |
| --- | --- | --- | --- |
| 旧备料表 | 已签发 | HTTP 200，MetaSheet 记录 `unexpected_response` | 上游已应答，旧解析器未能交付字段列表。修复前的日志不足以识别触发失败的字段或组件。 |
| 新表 | 已签发 | HTTP 400，`invalidParameter.parameter.accessKeyNotMatch` | 优先核对目标 `appType` 与该宜搭应用自己的 `systemToken`。错误码能定位到凭证匹配环节，无法从脱敏记录还原当时填写了哪一个值。 |

旧备料代码通过宜搭实例接口办理业务，工作台的“测试连接并读取表单字段”调用表单定义接口。旧程序曾对接成功和本次字段定义读取失败可以同时成立。截图中留空的 `organizationId` 用于后续保存时的审核信息，此次字段定义请求使用目标应用、表单、执行人、应用级令牌和刚签发的钉钉访问令牌。

两次测试在浏览器端都显示 `YIDA_INITIALIZATION_RESPONSE_INVALID`。反向代理记录的两次 MetaSheet 响应均为 HTTP 200，响应大小分别吻合对应的脱敏回执。用旧浏览器校验器重放这两种合成回执，都能复现该错误。旧工作台只接受 `outcome`、`fields` 两个键，#7062 的后端会附带 `rejection`。访问记录能看到同一来源下载过旧工作台资源，无法单凭这条记录确认发生失败的具体标签页使用了哪个版本。

## 改动与基线

R86 基线为 `cdd1f7bcc`，现场 #7062 热修对应 `94e0632b0`，通用分支对应 `7f77010d2`。下列提交号属于通用修复分支。核对现场安装版本时以离线包对四个控制文件的 SHA-256 校验为准。

| 提交 | 行为与可观察结果 |
| --- | --- |
| `568a84304` | 同一打开的面板切换同一宜搭应用内的表单时保留本次输入。更换宜搭应用后清除已绑定旧应用的 `systemToken`。页面针对 `accessKeyNotMatch` 提示从目标应用重新取值。 |
| `568a84304` | 解析器识别明确的中文控件类型，如“单行文本”“数字”“下拉单选”。未知展示名可计入读取结果，映射清单只列出支持的顶层控件。支持的五种为单行文本、多行文本、数字、下拉单选和单选。保存时服务端复核字段 ID、控件类型和映射值类型。 |
| `719d9d2de` | 新页面只在读表的请求中声明回执版本 `2`，可显示具体错误。无版本或未知版本的请求收到旧结构，也能正常显示拒绝结果。两种客户端都经过完整的服务端校验。 |
| `e55c97c2e` | 后端日志 `YIDA_CONNECTION_TEST_RESULT` 在成功时记录 `fieldCount`。识别到字段格式问题时记录固定枚举 `parseFailure`，例如 `component_type`、`duplicate_field_id` 或 `result_type`。运维人员可据此定位环节，无需复制原始应答。 |
| `1ea594bcc` | 旧版定义接口可以返回缺少 `fieldId` 的条目。读取时跳过这些条目，保留有合法 ID 的字段与原有父级信息。如果非空列表里没有可用字段，仍报告解析失败。 |
| `7e4e03194` | 工作台的测试按钮改用宜搭的 `GET /v1.0/yida/forms/formFields`。一次换令牌、一次读取同一表单的控件信息。原插件调用方式继续支持原定义接口。新路径从控件声明取机器类型，只将允许类型且状态为 `NORMAL` 的顶层控件列为候选。服务端同时记录字段总数和可映射数。 |
| `c697366fe` | 某字段同时出现在子表的 `children` 和顶层列表时，排除它的顶层映射。服务端可以按数量区分缺少编辑状态和明确不可编辑的控件。 |

现场诊断把旧表此前的 HTTP 200 解析失败定位到 `field_id_missing`。修正后，同一旧表通过原定义接口读出 27 个字段，页面显示可映射 0 个。两项计数的含义不同，后者要求同时具有受支持的控件类型和顶层字段身份。

旧程序按已知组件 ID 为每条物料直接构造一组顶层字段。数量使用数字控件，项目号使用下拉控件，多项身份信息使用文本控件。工作台需要从目标表读取字段类型，才能在切换表单后继续校验映射。宜搭的组件信息接口使用“宜搭表单数据读权限”。[官方组件信息接口](https://open.dingtalk.com/document/development/get-form-field-information-based-on-form-uuid) · [跨次配置复用 issue #7066](https://github.com/zensgit/metasheet2/issues/7066)

## 本地复核

从仓库根目录运行以下合成用例。插件用例验证已知与未知组件、子表和格式异常，后端用例核对保存门禁、新旧回执与日志，页面用例覆盖切表后的凭据状态和映射选项。安装器用例使用临时模拟安装目录。

通用修复分支的专项回归共 565 项通过。前端 158 项、后端 374 项、插件与安装器 33 项。下列命令可复跑核心读表场景。

```powershell
node --test plugins/plugin-integration-core/__tests__/yida-connection-probe-form.test.cjs
pnpm --filter @metasheet/core-backend exec vitest run tests/unit/yida-connection-test-form-fields.test.ts
pnpm --filter @metasheet/web exec vitest run tests/yidaInitializationClient.spec.ts tests/StockPreparationYidaPreview.spec.ts
node --test scripts/ops/yida-r86-hotfix.test.mjs
```

## 离线安装和回滚

构建者在包含已编译后端、插件和前端静态资源的发布树上制包。下例中的目录变量均由操作者按实际环境设置。交付目录须为尚未创建的目录。

```powershell
node scripts/ops/yida-r86-hotfix-build.mjs "$CompiledTree" "$BundleDir"
```

从发布页下载 ZIP 及同名 `.sha256` 文件。当前发布为 v2，ZIP SHA-256 为 `a7fcf03eb6bc4706fea799264c395d2831951c7c7e4751e36c0e65cacccadecd`。首版已由 v2 替代，下文首版验收记录中的哈希保留原值。在下载目录运行以下 PowerShell 校验，再解压。

```powershell
$Zip = 'metasheet-r86-yida-form-compat.zip'
$Expected = ((Get-Content -LiteralPath "$Zip.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash -ne $Expected) {
  throw '修复包 SHA-256 不匹配'
}
Expand-Archive -LiteralPath $Zip -DestinationPath "$BundleDir"
Set-Location -LiteralPath "$BundleDir"
```

在解压目录用原 PM2 运行账号和原 `PM2_HOME` 执行。安装和回滚使用 Windows PowerShell 的 `Get-NetTCPConnection` 或 Linux 的 `ss` 核对连接进程。以下命令使用默认的本地健康检查端口 `8900`。如端口不同，在安装根目录参数后追加实际端口。

```powershell
node yida-r86-hotfix.mjs check "$InstallDir"
node yida-r86-hotfix.mjs install "$InstallDir" --dry-run
node yida-r86-hotfix.mjs install "$InstallDir"
```

`check` 核对现有插件、后端读表运行时、后端路由和前端入口的基线，以及静态资源的完整性。基线不匹配时应核实安装包版本。安装和回滚在写盘前核对 PM2 后端的工作目录和入口脚本。安装重启该后端后，确认同一 PM2 实例的新进程直接响应本机健康检查，再切换前端入口。重启或入口发布失败时，安装器会尝试恢复原版本。需要手工回滚时，在同一交付目录运行以下命令。

```powershell
node yida-r86-hotfix.mjs rollback "$InstallDir" --dry-run
node yida-r86-hotfix.mjs rollback "$InstallDir"
```

回滚完成后查看本机健康检查结果，从工作台入口重新打开页面。交付包与安装器生成的备份应保留至验收完成。

## 两张表的现场复测

1. 从工作台入口重新打开配置面板。先选择旧表所属宜搭应用，使用该应用对应的 `systemToken`、钉钉应用凭据和有该应用访问权限的执行人。点一次“测试连接并读取表单字段”。
2. 记录旧表的令牌结果、字段总数和可映射数。展开字段映射，确认所需的备料字段有合适的顶层目标，数量对应数字控件。读到了字段、可映射数却不足时，记录缺少的控件类别。
3. 切换到新表。如果 `appType` 改变，确认旧的 `systemToken` 已清空，再从新宜搭应用复制其令牌。若仅更换同一应用下的 `formUuid`，可保留当次凭据。再次点击读表，记录新表自己的结果。
4. 两张表各自以“令牌已签发、读到字段、所需字段可映射”为业务验收标准。复测止于字段映射，不需要保存启用或发送记录。若仍失败，按时间和 `correlation_id` 对应 `YIDA_CONNECTION_TEST_RESULT`，记录 `outcome`、`formReadOutcome`，以及存在时的 `upstreamHttpStatus`、`upstreamCode`、`parseFailure`。证据中只写旧表或新表的代称、结果枚举和数量。

## 首版修复包的现场验收记录

日期为 2026-12-04，时间使用 UTC+8。现场使用与 GitHub 发布文件相同的 ZIP，SHA-256 为 `031ca1ae44109de3dd069e17a03b4de2503e014582356ffa54b7b51d5434a5da`。R86 功能源提交为 `a94ff0bf8`。前端按 R86 原有根路径和 range-fill 编译配置构建，复建旧基线时 166 个文件与原包逐字节匹配。

| 检查项 | 结果 |
| --- | --- |
| 热修包校验、安装与健康检查 | ZIP 传输前后 SHA-256 相同。现场回退过中间版本，经四文件基线检查后安装最终包。79 个交付文件哈希匹配，现场完整前端 166/166 匹配。前端入口和后端健康检查均为 HTTP 200。 |
| 新表 · 11:24 | 钉钉签发令牌；宜搭读表返回 HTTP 400，`invalidParameter.parameter.accessKeyNotMatch`。旧页面能显示读表被拒，未再触发回执校验错误。用新应用自己当前的令牌复测后，才能确认该表的可映射字段。 |
| 旧表 · 11:28 | 同一旧备料表成功返回 26 个字段，其中 19 个可映射。已打开的旧页面和服务端计数一致。服务端另记录 4 个顶层控件状态为非可编辑。 |

27/0 和 26/19 来自同一旧表的两个不同元数据接口。前者是中间版本的组件定义列表，后者是最终版本的控件信息结果。这两次均仅读取元数据。现场验证止于获得可选映射目标，尚未逐项验收全部业务字段，也未保存配置、写入宜搭记录或触发发送。
