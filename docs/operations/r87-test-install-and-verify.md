# R87 测试包 — 安装与验证说明

本文仅适用于 2026-12-07 的冻结测试包。2026-12-13 可配置交接候选 `242b5223f-wc1` 已包含新增数据库迁移，不能使用本文的旧安装器或“无需迁移、无需安装依赖”步骤。该候选的安装入口和验收记录见 [当前交付说明](../development/takeover-beiliao-20260821/r87-configurable-handoff-delivery.md#当前候选的目标环境安装)。

包内应用内容取自冻结提交 `f3e57be4b27f20ccafff336cd4596eba0ffb8e4d`（2026-12-06 23:16，当日 main）。打包期间 main 上的新合并没有进来；本包只用于测试，不是客户正式版本。

- 发布标签：`onprem-r87-test-20261207-v2`（Pre-release，取代 `onprem-r87-test-20261207`）
- v2 只换安装器：PM2 在线状态改以 `pm2_env.status` 为准（与 `pm2 describe` 一致，#7125）。`payload/`、`manifest.json` 与第一版逐字相同，应用内容不变
- 适用对象：已装 R86 的备料测试机（装过 R86 宜搭修复包任一版也可以）
- 数据库：与 R86 相比**没有新增迁移**，本包不改库、不建表
- 依赖：与 R86 相比 `package.json` / `pnpm-lock.yaml` 无变化，不需要重装 node_modules

## 一、本包包含什么

相对 R86（`onprem-r86`，定版提交 `cdd1f7bcc`）的 185 个提交，本包带上它们的编译产物：

| 合并 PR | 内容 |
| --- | --- |
| #6940 | 集成核心里机器列写入方（D2） |
| #7096 / #7092 | 宜搭字段名识别、易混淆列标记、映射变更后撤销关键字段确认 |
| #7087 | 现场网关诊断（6867 / 6868） |
| #7088 / #7069 / #7004 | 备料批次诊断、备料项目删除 |
| #7090 / #7074 / #7085 / #7083 / #7063 / #7075 | 宜搭草稿续填、复用已验证连接、单次保存确认、行内必填标签、读取拒绝详情、（R86 修复包同源的）读表兼容 |
| #7056 / #7055 / #7054 / #7053 / #7052 / #7051 / #7048 / #7049 / #7012 | 任务线与前端相关修复 |
| #7095 / #7099 / #7084 | 考勤报表修正、首次登录口令会话、登记册更新 |

完整明细以 `manifest.json` 里 2059 个文件的哈希为准；应用内容只来自上面这一个冻结提交。

## 二、本包**不含**（别当成已修）

下面这些在冻结提交之后仍在改，测试时看到旧行为属于预期：

- **#7081** 组织 ID 选填
- **#7117 / #7119 / #7122 / #7101** 顶栏与账号
- **#7115** 组织企业档案
- **#7047** 考勤时区

## 三、包内文件

```
manifest.json                     本次冻结提交与每个载荷文件的 SHA-256
payload/                          2059 个应用文件（前端 dist、后端 dist、插件、运维脚本）
metasheet-r87-test-package.mjs    安装器（verify / check / install / rollback）
web-dist-retain-assets.mjs        安装器依赖的前端产物校验
r87-test-install-and-verify.zh-CN.md  本说明
```

安装器只动安装根目录下的这几处：`apps/web/dist`、`packages/core-backend/dist`、`packages/openapi/dist-sdk`、`plugins/plugin-integration-core`、`plugins/plugin-attendance` 的 `index.cjs`/`package.json`/`plugin.json`/`app.manifest.json`/`lib`，以及 5 个运维脚本。

## 四、安装前准备

1. Node.js ≥ 18（安装机已跑后端，通常已满足）。
2. PM2 里后端实例名必须是 `metasheet-backend`，且其工作目录 = 安装根目录、入口脚本 = `<安装根目录>/packages/core-backend/dist/src/index.js`。安装器会自己核对，不一致直接拒绝。
3. 把 ZIP 解压到**安装根目录之外**的临时目录，例如 `D:\pkg\r87-test`。**不要**解压进安装根目录。
4. 解压后先核对 ZIP 的 SHA-256（见 `.sha256` 文件），再往下走。

PowerShell 示例：

```powershell
Get-FileHash .\metasheet-r87-test-20261207-v2.zip -Algorithm SHA256
# 与 metasheet-r87-test-20261207-v2.zip.sha256 中的值逐字比对
```

## 五、安装

以下命令都在解压后的目录里执行，`<安装根目录>` 换成实际路径（例如 `D:\metasheet`）。

1）离线自检（不碰安装目录，校验包体完整性）：

```powershell
node .\metasheet-r87-test-package.mjs verify
```

期望输出含 `"verified":true`，`"files":2059`，`"frozenCommit":"f3e57be4b27f20ccafff336cd4596eba0ffb8e4d"`。

2）安装前检查（只读）：

```powershell
node .\metasheet-r87-test-package.mjs check <安装根目录> 8900
```

期望看到：`"pm2":{"id":…,"pid":…,"online":true}`、`"currentIndex"`（当前前端入口哈希）、`"packagedIndex"`（新入口哈希，两者不同说明确实会更新）、`"serverFiles"` 与 `"files"` 计数正常。这一步不写任何文件。`online` 取自 PM2 的 `pm2_env.status`，与 `pm2 describe metasheet-backend` 里的 `status` 一致；为 `false` 时先让后端在 PM2 里恢复 `online` 再装。

3）演练（不落盘）：

```powershell
node .\metasheet-r87-test-package.mjs install <安装根目录> 8900 --dry-run
```

4）正式安装：

```powershell
node .\metasheet-r87-test-package.mjs install <安装根目录> 8900
```

安装器按这个顺序做，任何一步不合预期就停：

1. 重新校验包体哈希；
2. 核对 PM2 实例的工作目录与入口脚本；
3. 把将被覆盖的文件完整备份到 `<安装根目录>\output\r87-test-backup\<包摘要>\`（含 `backup.json`，记录原哈希或“原本不存在”）；
4. 先铺新的前端静态资源（同名不同内容会拒绝，旧资源保留，老页面不白屏）；
5. 覆盖后端、插件、运维脚本；
6. `pm2 restart` 同一个实例，等到**新进程 PID** 且 `restart_time` 增加，并用这条连接确认 `/health` 返回 2xx；
7. 最后一步才替换 `apps/web/dist/index.html`（前端入口）。

若第 5–7 步之间失败，安装器会从备份恢复后端/插件/脚本、重启并确认健康，然后报 `restored the previous release`，退出码非 0。

## 六、装完验证

1. 进程：`pm2 jlist` 里 `metasheet-backend` 的 `pid` 变了、`restart_time` 比装前大 1 以上。
2. 健康：`curl.exe http://127.0.0.1:8900/health` 返回 200。
3. 前端入口已切换：`<安装根目录>\apps\web\dist\index.html` 里引用的 `assets/index-*.js` 文件名与 `check` 输出里的 `packagedIndex` 对应的新文件名一致。
4. 浏览器强制刷新（Ctrl+F5）后按测试清单过核心功能：备料工作台、宜搭配置四步、批次诊断、任务列表。装完仍看到旧界面的，先确认第 3 条，再清缓存。
5. 回读 `output\r87-test-backup\<摘要>\backup.json` 确认备份存在，别删。

## 七、回退

```powershell
node .\metasheet-r87-test-package.mjs rollback <安装根目录> 8900
```

回退做什么：校验当前文件仍是本包铺的（被人工改过会拒绝，不会盲覆盖）→ 从备份恢复后端/插件/脚本和 `index.html` → 重启并确认新进程 `/health` 正常。回退后新铺的 `assets/*` 文件会留着（不被引用，无害），下次安装会复用。

数据库没有迁移，回退不涉及库。备份目录 `output\r87-test-backup\` 保留成功安装后的原状，供再回退。

## 八、出问题怎么办

- `PM2 backend does not match the installation directory and entry script`：安装根目录选错，或这台机的后端不是从该目录启动的。用 `pm2 describe metasheet-backend` 核对 `script path` 与 `exec cwd`，不要绕过该检查。
- `Existing web asset collides with the package`：目标目录里有一个同名但内容不同的前端资源文件，安装器拒绝覆盖。先确认没有人工改动，再删除该文件后重试。
- `Could not confirm /health from the restarted PM2 backend`：后端没起来或健康检查不是本实例回的。看 `pm2 logs metasheet-backend --lines 100`，修复后重新 `install`（已恢复的上一个版本可继续用）。
- 装完页面白屏：用 `rollback` 先回到原版本，再带上 `install` 输出与 `pm2 logs` 报回来。
