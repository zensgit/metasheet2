# 云课堂（学习中心）开启与验收单 · Windows / PM2

**先完成装后验收，再约重启。** 现场必须等 T-112 的脚本、界面复测和回执全部结束。Harold 批准本次开启后，现场负责人在执行前再向协调者确认目标版本、组织、人员和维护窗口。未确认就停在只读核对。不要在验收中途重启，不与宜搭、备料切换、升级、迁移或回退并行。

安装保留原配置，新装默认关闭。总开关作用于整个后端，会启动插件任务，也会让其他已启用组织和原有子开关重新生效。此次工具只写 `ELEARNING_ENABLED`，不改宜搭，不开通知，不做迁移、授权或数据导入。请运维、数据库管理员和平台管理员分别完成以下步骤。

## 1　先核对版本、数据库和账号

- **核对当前安装。** 以运行中后端和本次交付清单为准。R88 v15 的 `a5e52d008` 是安装工具版本，应用冻结在 `b4e785510`。v15 增量 ZIP 更新了前后端，未覆盖 `plugins/plugin-elearning/`。若已换审批包 `d9435c5f` 或统一新包，按实际安装版本验收。核对当前包的校验和、插件文件及「插件」中的 `plugin-elearning` 加载状态。缺件或版本不明，先交协调者安排匹配的完整包，勿从别的版本拼文件。
- **核对迁移。** 开关本身不新增迁移。仅对仍运行原版 v15 的现场，可在解压的 v15 包目录执行 `node .\metasheet-r88-test-package.mjs migrations "<安装根目录>"`，确认成功且 `pending=[]`。已升级的现场核对新包自己的迁移完成记录和当前库账本，勿用 v15 迁移器检查或修改新版。待迁移、结果不明或缺表均先停，走对应版本的备份、审批、迁移和复验流程。
- **只读盘点。** 由数据库管理员在确认属于该后端的 PostgreSQL 库整份执行同目录的 `r88-elearning-readonly.sql`。只读事务返回三组汇总，最后 `ROLLBACK`。查询失败先结束事务并核查。`enabled_orgs` 大于零时逐一确认受影响范围。`no_active_org`、`multiple_active_orgs` 和直接分配的角色数只用于排查，不能代替逐人核对。
- **逐人核对。** 在「用户管理 → 所属组织」核实经办平台管理员、云课堂管理员和每位学员的账号已激活、在目标组织内有效。多组织用户切到课程所在组织，重新确认当前组织。缺归属由有权限的人员按批准名单在「目录管理」补齐后复查，不批量加入默认组织，以免影响考勤。记录原有角色、插件使用状态及组织应用状态，便于回退。
- **课程准备。** 验入口和接口无须导入样例。要验证自学，预先选一门该组织已发布、当前可见范围覆盖测试学员的课程。只用已获准的测试账号和课程，勿为了验收建课、指派、报名、提交答卷或写学习记录。

## 2　只读检查开关

用管理该服务的 Windows 账号、原 `PM2_HOME` 和同一套 Node、PM2。在**安装根目录**打开 PowerShell，输入包含本单、工具和 SQL 的目录。下文沿用同一窗口，`8900` 按后端实际直连健康端口填写。自定义启动配置若与下述文件选择顺序不符，请停下核实。

```powershell
$root = (Get-Location).Path
$port = 8900
Set-Location -LiteralPath (Read-Host '输入本操作单所在目录的完整路径')
node .\r88-elearning-switches.cjs show "$root"
if ($LASTEXITCODE -ne 0) { throw '未确认目标，请停止' }
```

| 检查项 | 继续条件 |
| --- | --- |
| 目标及文件 | 唯一 `metasheet-backend`，工作目录和入口脚本匹配，`status=online`，`pluginFilesPresent=true`。`effectiveFile` 与实际启动文件一致。先取根目录 `app.env`，不存在才取 `docker\app.env`。文件检查只证明关键文件存在。 |
| 总开关 | 记下 `fileSwitches`、`switches`、`switchCaseVariants`、`otherKeys` 和 `otherKeysDigest`。文件里总开关至多一行，`fileCaseConflicts` 为空。若文件有重复或异形键，先备份，由运维核清原值再统一为唯一大写键，重新检查。若文件和运行值矛盾或原状态不明，先核清回退基线。 |
| 课程列表 | `content.configured` 与 `content.running` 均为 `true`。`GET /api/elearning/me/courses` 同时要求 `ELEARNING_CONTENT_ENABLED=true`。缺失时工具会在写入前停止。向协调者说明缺口，由 Harold 另行确认该子开关后，运维按批准范围同步生效文件和该实例的 PM2 配置，消除旧大小写冲突，再次执行 `show`。 |
| 影响范围 | `notifications.anyOn=false`。否则停下，避免触发外发。核对 `otherEnabled` 列出的其他能力和既有启用组织均在批准范围，超出则先请协调者确认。不要顺手打开媒体、考试、通知或宜搭开关。 |

## 3　确认窗口后开启

若文件、PM2 总开关和所有残留拼写都已是小写字面值 `true`，跳至第 4 步。否则确认原来关闭、配置目录与备份仅限运维访问，并**再次确认协调者已放行本次重启**。

```powershell
node .\r88-elearning-switches.cjs apply on "$root" $port
if ($LASTEXITCODE -ne 0) { throw '开启未确认，转第 5 步检查现场状态' }
node .\r88-elearning-switches.cjs show "$root"
if ($LASTEXITCODE -ne 0) { throw '未能复核，转第 5 步' }
```

工具在生效文件旁创建 `app.env.before-elearning-<时间>-<进程号>`，逐字节校验，再写 `ELEARNING_ENABLED=true`。按 PM2 数字 ID 用该实例原环境执行 `restart --update-env`。Windows 的 PM2 会合并旧键，旧的小写或混合拼写可能覆盖新值，工具必要时会分轮重启统一其值。勿只改文件、直接从当前终端刷新整个环境或重启全部服务。

须见 `Backup verified` 和最终 `OK`，新进程 `online` 且由它应答 `/health` 200。复核文件、PM2 总开关及所有拼写均为 `true`，其余键数量和摘要与开前一致。任何一项不符，转第 5 步。

## 4　组织启用、授权和验收

1. **平台管理员**用目标组织内有效的全局管理员账号进入「应用 → 学习中心 → 云课堂安装」（`/apps/elearning`）。已启用则保留。未安装时按批准范围点「安装」，安装后仍为停用，再点「启用」。不勾选通知。确认 `GET /api/elearning-app/installation` 为 200 且 `status=active`。仅有 `elearning:admin` 的业务管理员无法代办组织安装。
2. **按名单授权。** 平台管理员在「用户管理 → 选中用户 → 分配角色」给指定管理人员分配含 `elearning:admin` 的获准角色。内置 `E-learning Admin`（`plugin_elearning_admin`）还含读写、阅卷和统计权限，确认范围后使用。学员用 `E-learning Viewer`（`plugin_elearning_viewer`，`elearning:read`）。在「插件使用」核对云课堂对应项，需开通时点「开通插件使用」。已有权限不重复授予，不给学员管理权。
3. **管理员和学员各自重新登录并强制刷新。** 确认 `GET /api/auth/me` 中 `data.features.elearning=true`。管理员能打开 `/admin/elearning`，看到「云课堂管理」。普通学员从「我的应用 → 学习中心」进入 `/learn`，没有管理入口。全局管理员仅看到应用目录卡片不算通过。
4. **在学员浏览器的网络面板看实际请求。** `GET /api/elearning/capabilities` 返回 200，`enabled=true` 且 `capabilities.content=true`。`GET /api/elearning/me/courses` 返回 200，JSON 的 `courses` 是数组。空数组代表接口可用、尚未验证课程可见性。已有自学课时核对「自学」和 `access.kind=visibility`。只有指派课时单独记录。勿复制请求头、令牌或课程正文。
5. **异常定位。** 401 先重新登录。403 的 `ORG_CONTEXT_REQUIRED` 查组织，`app_not_enabled` 查组织安装，其余拒绝查角色与插件使用。404 分别查总开关、插件加载和内容开关。503 先核查数据库状态和课程范围查询是否超时，勿反复重启。健康、备料或宜搭出现异常，立即停止验收，按第 5 步处理。

## 5　回退和收尾

- 失败先执行第 2 步的 `show`。确认没改动时不要重启。原本已开启且本次未改总开关时，不要关掉原有服务。若安装目标、备份或其他配置不符，或文件损坏，保留现场请运维处理，不拿整份旧文件覆盖后续改动。
- 原本关闭、本次已修改时，先在服务可用且授权范围允许的情况下撤销仅本次新增的角色或插件使用，并将仅本次启用的组织应用恢复停用。若服务异常，先回退总开关，记录待处理的授权和组织状态。关闭后安装管理接口也会关闭。不要删除任何数据、组织、课程或学习记录。
- 在同一维护窗口执行下列命令。该 PM2 实例仍在但已停机也可回退。原键缺省时显式设为 `false`，防止 PM2 保留开启值。

```powershell
node .\r88-elearning-switches.cjs apply off "$root" $port
if ($LASTEXITCODE -ne 0) { throw '回退未确认，保留备份并报告运维' }
node .\r88-elearning-switches.cjs show "$root"
if ($LASTEXITCODE -ne 0) { throw '未能复核回退，请报告运维' }
```

确认 `ELEARNING_ENABLED=false`，文件与 PM2 各拼写一致，其他键数量和摘要不变，新进程健康检查 200。重新登录后 `data.features.elearning=false`，普通用户入口消失，原有业务可用。开或退的最终状态确认后，使用 PM2 快照自启的现场还须按原流程持久化最终状态。工具不执行 `pm2 save`，该命令会保存同一 PM2 下所有进程，运维须先核对范围。

**回执只填状态、数量和错误类别。** 记录版本、窗口、备份校验、开关前后、健康、组织与授权、两类用户的页面和接口、课程可见性、是否回退及遗留项。配置、备份、原始日志、摘要原值、地址、人员信息和截图都留在现场。
