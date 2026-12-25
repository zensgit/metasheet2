# 钉钉目录集成与网页登录配置

适用范围：#6467 的配置提示、管理员配置指引和部署说明。目录连通性错误 `50004` 不在本次范围内。
本文不授权真实 UAT 或开通 Stream/lifecycle；这两个开关组继续保持 OFF。

## 管理员在网页开通扫码登录

升级并执行数据库迁移后，平台管理员在「目录管理」选择已保存的钉钉应用，展开「设置网页扫码登录」。
核对员工可访问的 HTTPS 回调地址，将相同地址登记到该应用的钉钉开放平台，然后点「使用此应用开通扫码登录」。
同一部署一次选择一个应用，保存后即时生效。已关联的员工沿用原身份和个人登录授权，不会按邮箱新绑或自动建号。
用「登录配置检查」核对配置，再请一名已绑定员工实际扫码，核对登录账号。应用发生变更时重新扫码。
关闭「停止使用此应用登录」后恢复原有服务端登录配置，不会删除员工绑定。
严格登录授权连接保留原有策略。容器免登与管理员激活不受此网页设置影响。

## 未选用目录应用时的服务端配置

| 功能 | 配置位置 | 用途 |
| --- | --- | --- |
| 目录集成 | 「目录同步」管理页，保存到 `directory_integrations` | 使用 Corp ID、App Key、App Secret 及目录范围拉取通讯录 |
| 网页 OAuth 登录 | 后端进程环境变量；仓库 Docker Compose 的 `backend.env_file` 指向 `docker/app.env` | 登录授权、回调及身份映射 |

保存目录集成不会更新 OAuth 登录环境变量。管理员可从目录配置区的「查看钉钉登录配置」
进入帮助页的服务端配置说明。该入口提供说明，不保存或回显 OAuth 密钥。
目录配置区的「登录配置检查」按钮调用与登录页相同的探测接口，只检查服务端登录配置项与企业白名单，显示配置是否齐全及缺少哪些变量名；
检查通过不代表实际扫码、身份关联或账号授权已验证。打开页面时不会自动检查。

## 登录必需项与提示

| 登录页原因 | 应配置的变量 | 说明 |
| --- | --- | --- |
| `missing_client_id` | `DINGTALK_CLIENT_ID`，别名 `DINGTALK_APP_KEY` | 登录应用的 App Key |
| `missing_client_secret` | `DINGTALK_CLIENT_SECRET`，别名 `DINGTALK_APP_SECRET` | 登录应用的 App Secret，仅在服务端保存 |
| `missing_redirect_uri` | `DINGTALK_REDIRECT_URI` | 完整 HTTPS 回调地址，路径 `/login/dingtalk/callback`，与开放平台配置一致 |
| `corp_not_allowed` | 检查 `DINGTALK_CORP_ID` 和 `DINGTALK_ALLOWED_CORP_IDS` | 配置的企业未被允许；修正企业配置或按企业策略维护白名单，不要清空白名单绕过限制 |

每组别名配置一种即可。若同时配置，非空的 `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET`
优先于对应别名。不要把实际凭据填入仓库示例文件、截图、问题单或日志。

`unavailableReason` 按 ID → Secret → 回调地址 → 企业白名单的顺序只给出**首个阻断原因**；
同一探测响应中的 `missingEnv` 给出**全部**缺失项（#6467 补充），因此可以一次补齐后只重建一次后端：

| 当前环境 | `unavailableReason` | `missingEnv` |
| --- | --- | --- |
| 三项都没配 | `missing_client_id` | `DINGTALK_CLIENT_ID\|DINGTALK_APP_KEY`、`DINGTALK_CLIENT_SECRET\|DINGTALK_APP_SECRET`、`DINGTALK_REDIRECT_URI` |
| 只缺 Secret 与回调地址 | `missing_client_secret` | `DINGTALK_CLIENT_SECRET\|DINGTALK_APP_SECRET`、`DINGTALK_REDIRECT_URI` |
| 只缺回调地址 | `missing_redirect_uri` | `DINGTALK_REDIRECT_URI` |
| 三项齐全但企业未放行 | `corp_not_allowed` | 空 |
| 全部可用 | `null` | 空 |

`missingEnv` 中带 `|` 的条目表示「任一名称配置即可」（主名在前、别名在后）。登录页缺两项及以上时列出全部变量名，
只缺一项时沿用该项的专门提示。`missingEnv` 只含上述固定变量名，从不包含配置值或值的片段；
探测接口本身无需登录（登录页要用），而它此前已对匿名调用方返回 `unavailableReason`、`corpId`、`allowedCorpIds`，
变量名是公开文档中的固定名称，不构成新的敏感信息。

## 部署与验证

1. 在后端实际加载的环境文件中填写上述配置。标准 Docker 部署使用 `docker/app.env`；
   使用考勤成品模板时也需要补充这些登录项。`docker/app.env.example` 提供了注释形式的入口。
2. 在同一文件中确认 `AUTH_TRUSTED_PROXY_COUNT`：只有随包 nginx 时保持默认值 `1`；所有访问都先经过另一层
   HTTPS 代理、再到随包 nginx（员工 → TLS 代理 → 随包 nginx → 后端）时设为 `2`。两层代理仍用 `1` 时，后端看到的
   都是外层代理的地址，全体员工共用一份钉钉免登次数限制，一个人反复失败就会让其他人也暂时无法登录。
   只要还能绕过外层代理直接访问随包 nginx 的端口，就保持 `1`：数值大于实际层数时，来访者可以伪造地址绕过次数限制。
3. 沿用当前部署的 Compose 文件、覆盖参数和镜像版本，仅重新创建后端容器，使 `env_file`
   被重新注入。单独执行 `docker compose restart` 不会更新容器环境变量。
   非容器部署应按其进程管理方式重新加载环境并重启后端。
4. 在普通浏览器中刷新登录页，检查提示是否消失。只读
   `GET /api/auth/dingtalk/launch?probe=1` 返回的 `configured`、`available`、
   `unavailableReason`、`missingEnv` 可用于排查；记录这四个字段即可，不要复制整个响应中的企业信息。
5. `available=true` 仅说明服务端配置和当前静态白名单检查通过，不能替代真实 OAuth
   登录、用户授权或回调验收。真实 UAT 仍需另行安排。

## 已有部署：升级前未设 `DINGTALK_CORP_ID` 时登录过的成员（现场第 3 项）

R66–R70 期间如果没有设置 `DINGTALK_CORP_ID`，当时用钉钉网页扫码登录成功的成员，其钉钉身份没有记录企业。
升级前这些成员无论再扫码多少次，目录同步页都一直显示「缺 openId」，在目录页开通钉钉登录返回 400，
而用户管理不显示「缺 OpenID」。

升级到包含此修复的版本（R73）后：

1. 让这些成员再用钉钉扫码登录一次。只有当该成员**恰好链接了一个**钉钉目录成员、且该目录成员有效、unionId
   与本次扫码一致时，登录才会按该目录成员的企业把 openId 补到目录成员上；没有链接、链接了多个、unionId
   不一致或目录成员已停用时不补，登录本身照常。
2. 在目录同步页对该成员点「刷新当前成员」，「缺 openId」消失后**在目录同步页**开通钉钉登录（绑定时同时开通）。
   这一步会按目录成员把身份改写到企业下；在用户管理开通不会改写。
3. 重新扫码只补目录成员的 openId，**不会**给钉钉身份补记企业。

**建议：已有这类成员的现有部署，不要设置 `DINGTALK_CORP_ID`。**

如果确实必须设置，设置之前每一位这类成员都必须先重新扫码，**并且**在目录同步页开通钉钉登录。
在用户管理开通的成员不安全：无论是否重新扫码，设置后扫码登录都返回 403。只重新扫码、尚未在目录页开通的成员，
设置后同样返回 403；未重新扫码就设置时返回 403，开启邮箱自动关联时返回 409。
目前没有任何列表能列出仍不安全的成员：用户管理的「缺 OpenID」不会列出他们；设置该变量后，
用户管理详情页对没有记录企业的身份会显示服务端配置的 corpId，反而把他们掩盖。
根本的修复是给这些身份补记企业的数据修复（后续项 3(ii)），不在本版范围内。
以上结果均用合成数据在 R72 及本修复上执行验证过，未读取客户数据。

本次配置指引不调整自动建号、账号授权或通知策略。Stream/lifecycle 保持 OFF。
