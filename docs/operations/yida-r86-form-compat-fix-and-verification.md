# R86 宜搭读表修复与验证

适用于已安装 #7062 热修的 R86 备料工作台。修复前，两张表都能取得钉钉令牌，但读取表单字段时遇到不同问题。现场验收需要分别测试两张表，并确认字段能进入映射步骤。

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

中文控件与混合字段结构使用合成数据验证。旧表曾返回 HTTP 200，仅凭该状态无法断定现场一定遇到了中文控件。#7066 跟踪跨次配置复用已验证的应用连接。关闭面板后重新进入，仍要按页面提示填写。

## 本地复核

从仓库根目录运行以下合成用例。插件用例验证已知与未知组件、子表和格式异常，后端用例核对保存门禁、新旧回执与日志，页面用例覆盖切表后的凭据状态和映射选项。安装器用例使用临时模拟安装目录。

```powershell
node --test plugins/plugin-integration-core/__tests__/yida-connection-probe-form.test.cjs
pnpm --filter @metasheet/core-backend exec vitest run tests/unit/yida-connection-test-form-fields.test.ts
pnpm --filter @metasheet/web exec vitest run tests/yidaInitializationClient.spec.ts tests/StockPreparationYidaPreview.spec.ts
node --test scripts/ops/yida-r86-hotfix.test.mjs
```

## 离线安装和回滚

构建者在包含已编译后端、插件和前端静态资源的发布树上制包。下例中的目录变量均由操作者按实际环境设置。交付目录须为尚未创建的目录。

```powershell
node scripts/ops/yida-r86-hotfix.mjs build "$CompiledTree" "$BundleDir"
```

现场将整包解压至同一目录，在该目录用原 PM2 运行账号和原 `PM2_HOME` 执行。Node 需要支持原生 `fetch`，命令行需要能找到 PM2。以下命令使用默认的本地健康检查端口 `8900`。如端口不同，在安装根目录参数后追加实际端口。

```powershell
node yida-r86-hotfix.mjs check "$InstallDir"
node yida-r86-hotfix.mjs install "$InstallDir" --dry-run
node yida-r86-hotfix.mjs install "$InstallDir"
```

`check` 核对现有插件、后端读表运行时、后端路由和前端入口的基线，以及静态资源的完整性。基线不匹配时应核实安装包版本。安装会备份控制文件，重启后端，通过本机健康检查后再切换前端入口。重启或入口发布失败时，安装器会尝试恢复原版本。需要手工回滚时，在同一交付目录运行以下命令。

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

## 现场验收记录

| 检查项 | 结果 |
| --- | --- |
| 热修包校验、安装与健康检查 | 待现场记录 |
| 旧表读表与字段映射 | 待现场记录 |
| 新表读表与字段映射 | 待现场记录 |
