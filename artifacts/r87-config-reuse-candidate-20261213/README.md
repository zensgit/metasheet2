# 通用批量配置复用 v1：本地候选交付

验收完成，未部署、未推送或合并。源码提交：`a67605d5911a65d6cb9b310b1cdc866c3ddc501b`；基线：`afd121174`。

现有「存为模板」可选保存批次办理设置。新表安装后先保留待核对方案，经人员、已发布流程和字段核对后启用。仅适用于同一实例，不复制业务记录、历史批次或权限。

## 文件

- [ZIP 安装包](metasheet-config-reuse-candidate-v2.5.0-20261213-a67605d59.zip)
- [TGZ 安装包](metasheet-config-reuse-candidate-v2.5.0-20261213-a67605d59.tgz)
- [结构化交付回执](DELIVERY-RECEIPT.json)
- [包内运行与内容校验](evidence/package-runtime-receipt.json)
- [现场操作说明](../../docs/operations/multitable-batch-configuration-reuse.md)（包内也提供）
- [完整交付 SHA-256 清单](DELIVERY_SHA256SUMS)

| 包 | SHA-256 |
| --- | --- |
| TGZ | `42eb3a6f25cf72b0788b553be8fe3967d1ea23704454471abc83de4ec2761cdd` |
| ZIP | `4775dbd802279cace7cd29de7be93f260f726702a02647922f7b02a0ae68f8aa` |

## 验收

- 后台单元 120 项、实库 62 项通过；前端必跑通道 20 轮共 19,302 次用例执行通过。前端运行前后 2,213 个来源文件校验一致。
- CI 合同 31 项、前端清单 29 项、安装包合同 95 项通过；OpenAPI 校验、接口一致性及 SDK 构建通过。
- 升级从 523 项迁移至 524 项，23 张原有业务/配置表逐行校验一致；空库和解压包内编译后的迁移程序均完成 524 项迁移。待核对记录存在时禁止破坏性回退。
- TGZ 和 ZIP 内容逐文件匹配本次构建。独立解压目录通过 pnpm 9.15.9 frozen-lockfile 全量依赖安装；浏览器只访问本机合成环境。
- 采购、按负责人派发、两环节巡检均完成「存为模板 → 空表安装 → 核对启用 → 批量填写 → 试跑 → 正式下推 → 结果回写」：7 条新记录、4 个完成实例、9 条结果记录；来源表记录保持不变。
- 桌面及 390px 宽度的核对界面截图已检查。浏览器页面错误和外部请求均为零。

ZIP 使用真实 PowerShell 的 .NET ZipFile 解压检查，运行平台为 macOS；本轮未在 Windows 主机执行安装或启动服务。

## 证据与复核

`evidence/browser/` 保留各场景截图与原始回执；`evidence/logs/` 为 gzip 压缩日志；`evidence/runner/` 是实际使用的浏览器和内容校验脚本。原始回执中的绝对路径记录本次执行位置，交付回执同时提供可移交的相对路径。

复跑脚本需要隔离的合成数据库、已准备的同实例来源表与已发布流程，并设置 `R87_PACKAGE_ROOT`、`R87_APP_ORIGIN`。`evidence/r87-self-service-20261213/prepared-tables.json` 记录本次来源表；它不是客户数据导入脚本。所有账号和口令仅为本地合成验收夹具。

Grok 4.7（实际运行显示 high）承担主体实现，Codex 集成并独立验证，Astra ultra 审查权限、锁、迁移及最后边界修正。复审范围内无剩余具体 P1/P2。

验收完成后已停止本次后台、网页和 PostgreSQL 测试服务，关闭 Grok 会话并恢复原运行时范围；数据目录和交付产物保留。
