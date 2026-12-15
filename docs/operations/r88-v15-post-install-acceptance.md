# R88 v15 装后只读验收

本工具适用于冻结提交 `b4e785510` 的 v15 安装包。它配合随包的安装器和宜搭开关工具运行，替代单独交付的旧验收脚本。无需改动安装包、数据库或应用配置。

## 准备

从 `scripts/ops` 将下列三个文件放在同一个独立目录中。使用运行后端 PM2 的账号，从该目录执行命令。先核对交付包来源和校验和，仅使用受信任的包，脚本会加载其中的 Node 模块。

- `r88-v15-acceptance-readonly.mjs`
- `r88-v15-acceptance-db.cjs`
- `r88-v15-acceptance-switches.mjs`

以下 PowerShell 示例中，`$bundle` 是解压后包含 `metasheet-r88-test-package.mjs` 和 `r88-yida-switches.cjs` 的目录，`$root` 是安装根目录。健康端口可省略，默认 8900。

## 5a 默认全关验收

```powershell
node ./r88-v15-acceptance-readonly.mjs $bundle $root 8900
```

适用于新装或明确要求全关的现场。七项均须关闭。每项可以是未设置或显式 `false`，但同一项在进程和生效配置文件中必须一致。任一开关开启时 5a 失败。

## 5a 已有业务的升级验收

按安装说明第 9.2 节第 1 步，升级前记录开关。用事先核准的配置和单独获批的变更编制清单，随变更记录保存其 SHA-256。不要复制本次验收读取的值来生成预期。验收脚本只比对清单，无法确认提交清单的人是否获得授权。

使用 UTF-8 纯文本，每行一个键，值限小写 `true`、`false` 或 `unset`（未设置）。下面是全部未设置的格式示例，请按批准记录逐项填写。不要传入应用的环境文件。

```text
INTEGRATION_YIDA_OWNER_SEND_ENABLED=unset
INTEGRATION_YIDA_MULTI_TARGET_ENABLED=unset
INTEGRATION_YIDA_SHEET_SOURCE_ENABLED=unset
INTEGRATION_YIDA_CONNECTION_TEST_ENABLED=unset
INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED=unset
INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED=unset
INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED=unset
```

```powershell
Get-FileHash ./approved.txt -Algorithm SHA256
node ./r88-v15-acceptance-readonly.mjs $bundle $root 8900 --upgrade ./approved.txt
```

核对屏幕和 JSON 中的模式、清单摘要及每行的预期、进程和文件状态。缺清单、缺项、多项、重复键、非规范值、大小写冲突、读数失败和任一不一致都不能通过。不要为通过验收而自动开关功能。保留失败回执，核对批准记录后再决定是否另行变更。

两种模式均保留文件、服务、迁移、目标登记及投递账本检查。脚本只在当前目录新建带时间标记的 JSON，数据库探针使用只读事务并回滚。非零退出码表示核对失败或无法完成。自动检查通过仍需完成现场业务验收。历史回执不追溯修改。

## U5 手工走查

1. 以获准的验收账号重新登录，强制刷新，打开批准使用的测试项目和宜搭配置。按业务登记核对目标槽及启用状态。
2. 如负责人发送开关应关闭，核实单行 CREATE 确认入口隐藏。如应开启，以满足当前功能和权限条件的锚点负责人核实入口可用，再用无权账号核实不能进入发送流程。仅查看，不点测试连接、不保存、不发送。
3. 记录账号角色、入口状态及是否符合预期。缺少相应账号、项目或前置条件时记为待验。5a 通过不能替代 U5。

## 本机回归

在仓库根目录执行 `node --test scripts/ops/r88-v15-acceptance-switches.test.mjs`，只使用合成数据。
