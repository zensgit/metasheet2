# 宜搭「测试连接并读取表单字段」被钉钉拒绝：现场排查清单

适用：第 7 节点「测试连接并读取表单字段」后，页面说 appKey/appSecret 已通过、但「钉钉拒绝了读取表单字段」（`formRead.outcome=upstream_rejected`）。来源：issue #7062。

本清单只用只读手段，**不写宜搭、不改任何配置**。所有凭据只由现场自己在自己的电脑上填写，**不要把凭据、令牌、systemToken、userId、命令输出里的令牌发到群里、issue 或截图里**。

## 一、先看版本

- **装了带 #7062 修复的版本**：页面会直接写出拒绝类别和钉钉的 HTTP 状态 / 错误码（例如「权限不足……（HTTP 403，错误码 Forbidden.AccessDenied.AccessTokenPermissionDenied）」）。后端日志会有一行 `YIDA_CONNECTION_TEST_RESULT`，带 `correlation_id`、`rejectionCategory`、`upstreamHttpStatus`、`upstreamCode`、`upstreamSubcode`，不带任何凭据。按下面第三节的对照表处理即可。
- **还是 R86（`cdd1f7bcc`）**：页面只给一句通用说明，日志只有 `YIDA_OWNER_HTTP_INFO/WARN` 和关联 id。用第二节的只读手工调用拿到钉钉原始错误码，再查第三节。

## 二、R86 不升级：只读手工调用（与产品做的完全一样：换一次令牌、读一次字段）

在能访问 `api.dingtalk.com` 的电脑上打开 PowerShell 7，逐行执行。凭据用 `Read-Host` 现场输入，不落盘、不进历史记录。

```powershell
$appKey      = Read-Host 'appKey'
$appSecret   = Read-Host 'appSecret' -MaskInput
$appType     = Read-Host 'appType（APP_ 开头）'
$formUuid    = Read-Host 'formUuid（FORM- 开头）'
$systemToken = Read-Host 'systemToken' -MaskInput
$userId      = Read-Host 'userId'

# 1) 换令牌（与产品相同的接口）
$tok = Invoke-RestMethod -Method Post -Uri 'https://api.dingtalk.com/v1.0/oauth2/accessToken' `
  -ContentType 'application/json' -Body (@{ appKey = $appKey; appSecret = $appSecret } | ConvertTo-Json)
'令牌已换到：' + [bool]$tok.accessToken      # 只打印 True/False，不打印令牌

# 2) 读一次表单组件定义（只读）
$q = 'systemToken=' + [uri]::EscapeDataString($systemToken) + '&userId=' + [uri]::EscapeDataString($userId) + '&language=zh_CN'
$r = Invoke-WebRequest -SkipHttpErrorCheck -Method Get `
  -Uri "https://api.dingtalk.com/v1.0/yida/forms/definitions/$appType/$formUuid`?$q" `
  -Headers @{ 'x-acs-dingtalk-access-token' = $tok.accessToken; Accept = 'application/json' }
'HTTP ' + $r.StatusCode
$body = $r.Content | ConvertFrom-Json -ErrorAction SilentlyContinue
if ($r.StatusCode -eq 200 -and $body.result) { '读到字段数：' + @($body.result).Count }
else { 'code=' + $body.code + '  errorCode=' + $body.errorCode + '  errcode=' + $body.errcode + '  subcode=' + $body.subcode + $body.sub_code; 'message=' + $body.message + $body.errorMsg + $body.errmsg }

# 3) 用完清掉
Remove-Variable appKey, appSecret, systemToken, userId, tok, q, r, body -ErrorAction SilentlyContinue
```

- 第 1 步失败说明 appKey/appSecret 本身不对，和本清单无关（R86 页面会说 appKey/appSecret 没通过）。
- 第 2 步只把 `HTTP 状态`、`code / errcode / subcode` 和 `message` 记下来。`message` 可能带用户或表单信息，只给实施人员看，不要发群。
- 只想要错误码给研发时，只发 `HTTP 状态 + code + subcode` 三项。

## 三、错误码对照（页面类别 ↔ 钉钉返回 ↔ 该查什么）

| 页面类别（新版本） | 典型钉钉返回 | 最可能的原因 | 现场怎么查 / 怎么改 |
|---|---|---|---|
| 权限不足 `permission_denied` | HTTP 403，`Forbidden.AccessDenied.AccessTokenPermissionDenied`（返回里常带 `requiredScopes`）；或带 `NoPermission` 一类码 | ① 这个钉钉应用没开通「宜搭表单数据读权限」；② userId 对这个宜搭应用没有权限 | ① 钉钉开发者后台 → 该应用 → 权限管理，搜「宜搭」，申请开通「宜搭表单数据读权限」，等状态变为已开通后再测；② 让宜搭应用管理员把该 userId 设为应用管理员 / 数据管理员，或换成管理员的 userId |
| 访问令牌无效 `auth_failed` | HTTP 401，`InvalidAuthentication` | 令牌刚换到就失效，多为钉钉侧临时问题，或网络中间设备改了请求头 | 稍后重试；反复出现，查出口代理是否会剥掉 `x-acs-dingtalk-access-token` 头 |
| 请求参数不对 `invalid_request` | HTTP 400，`InvalidParameter…` / `MissingParameter` / 宜搭业务码 | systemToken 错（复制带了空格、取自别的应用）；userId 用了手机号 / unionId / 工号；appType 与 formUuid 不属于同一应用 | systemToken 从**同一个**宜搭应用的「应用设置」里重新复制；userId 用钉钉管理后台 → 通讯录 → 成员详情里的 UserID；appType 取宜搭应用地址里的 `APP_…`，formUuid 取表单设计页地址里的 `FORM-…` |
| 找不到表单 `not_found` | HTTP 404，或 `…NotFound` / `…NOT_EXIST` | appType/formUuid 填错，或表单未发布 / 已删除 / 不在这个组织 | 在宜搭打开该表单，从地址栏重新复制 appType 与 formUuid；确认钉钉应用和宜搭应用属于同一个钉钉组织 |
| 限流 `throttled` | HTTP 429，`Throttling…` | 短时间重复点击 | 等一分钟再点一次 |
| 钉钉服务端出错 `server_error` | HTTP 5xx | 钉钉侧故障 | 与填写无关，稍后重试 |
| 应答格式不对 `unexpected_response` | HTTP 200 但不是字段列表，或内容超大、是代理网页 | 出口代理 / 网关返回了自己的页面，或表单字段超过 256 个，或接口格式变化 | 用第二节的手工调用看 HTTP 200 时返回的内容；把错误码和 `correlation_id` 交给研发 |

## 四、仍然判断不了时交给研发的内容（values-free）

- 页面上那句提示原文（新版本带 HTTP 状态和错误码），或第二节记下的 `HTTP 状态 + code + subcode`；
- 后端日志里那一行 `YIDA_CONNECTION_TEST_RESULT` 的 `correlation_id`（R86 是 `YIDA_OWNER_HTTP_WARN` 那行的 `correlation_id`）；
- 点按钮的大致时间。

不要提供：appKey、appSecret、systemToken、userId、访问令牌、`message` 原文。
