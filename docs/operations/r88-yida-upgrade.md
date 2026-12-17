# R88 v15 宜搭离线升级与回退

本包用于已完整安装 Windows R88 v15 且 512 项迁移均已登记的站点。沿用现有 Node.js 20、PM2、PostgreSQL、应用依赖和服务账号。不要用于空目录、早期审批包、带有未核对本地补丁的站点或其他版本。保留原包、原安装目录和全部历史备份。

| 核对点 | 依据 |
| --- | --- |
| 起点 | `b4e7855108d9dbdb431c9992d7c4c944d2da9d92`，官方 v15 ZIP SHA-256 为 `3dbff22c21c50cdb8f11d6489b895f42a7db77f01d0d465ab87ad93e1c955b40` |
| 新版应用 | `24295c9a0e2873dfe37945b833eeda8ac1c1b050`。安装器和新版验收工具随包独立校验。以交付时单独提供的 ZIP SHA-256 核对整个包 |
| #7282 | `1a79398632`，4c 静态核对批量确认授权、独立发送和后端逐项校验入口。检查本身不授权、不发送 |
| #7260 | `ab1d46d9c`，前端 `sp-yida-reuse-save` 与后端 `/connections/from-initialized` |
| #7261 | `dd0dc5936`，前端 `sp-target-send-approved`、后端 `createYidaTargetSettings`、目标配置与重试事件迁移 |
| #7255 | `5c586980f`，原版三个验收程序和 `r88-v15-post-install-acceptance.md` 原样保留。原版只核验 v15，新版使用 `r88-yida-acceptance-readonly.mjs` |

冻结版本包含同期主干改动，文末列出全部 23 项增量。逐项授权仍可用。本版使用表格勾选框选行，尚未包含 #7293 的面板独立选行。后端新增的 `jpeg-js@0.4.4` 和许可文件随 `dist/node_modules` 交付，无需在现场联网安装依赖。

批量授权时，先在表格中勾选来源行，再选择目标、预览并核对每个「来源行 × 目标」的字段和值。确认授权不会发送。仅在确认授权结果和发送清单后，单独执行「发送已授权项」。遇到结果未知的项目，先按授权号核实，不要直接重发。

## 1. 进入维护窗口并只读预检

暂停用户访问、定时写入和业务发送，保持唯一的后端实例在线。核对服务账号、数据库、已有目标和启停状态。单独保存七个开关的批准值及其摘要。安装、迁移和验收均不需要切换开关。若现场有排队发送、结果未知的投递或已被覆盖的原版文件，先停止升级并核对。

在 Windows PowerShell 中按实际路径设置下列变量。将新 ZIP 放到短路径，先用 `Get-FileHash -Algorithm SHA256` 对照独立交付的摘要。解压到新的本地目录，禁止覆盖安装目录或原包。使用运行后端的同一账号，从独立的空回执目录执行。示例中的目录须事先准备好。每一步都检查退出码和输出，出错即停。

```powershell
$bundle = 'C:\R88\upgrade'
$v15 = 'C:\R88\v15'
$root = 'C:\MetaSheet'
$port = 8900
$kit = Join-Path $bundle 'metasheet-r88-test-package.mjs'
$approved = 'C:\R88\approval\switches.txt'
node $kit verify
node $kit check $root $port
node $kit install $root $port --dry-run
node $kit migrations $root $port --preflight
```

核对 `frozenCommit`、文件数量、包摘要、PM2 的目录和在线状态。保留预检的数据库指纹 `target`。要求 `backendConnectionConfirmed=true`、总迁移 535、待执行名称与文末逐项相同。预检不会执行迁移。若身份、进程连接、待执行清单、已有备份或任意文件状态不符，停止操作。不要改写清单、迁移登记或备份来通过检查。

原版复核只在升级前运行。使用新包内的原版脚本，首个参数必须是原 v15 解压目录。部分开关已开启时加 `--upgrade $approved`。若以前已有业务投递，原工具从上次备份算起的账本检查可能有差异，须与历史记录核对并留存，不能清空账本。

```powershell
node (Join-Path $bundle 'r88-v15-acceptance-readonly.mjs') $v15 $root $port --upgrade $approved
```

## 2. 备份、安装和迁移

1. 在同一停写窗口为预检指向的数据库做一致性备份，包含结构、数据、迁移登记、角色权限、目标、授权、投递账本与审计。用已核准的本地服务配置执行 `pg_dump -Fc -f <独立备份文件>`，核对 `pg_restore --list`，在独立库验证可还原。另行保护角色、加密材料及其恢复方法。不要在命令、截图或回执中粘贴连接串或密钥。
2. 将安装树、运行依赖、配置文件和 PM2 启动配置另存到访问受限的独立位置。记录前端入口与后端版本、开关清单、原目标 A 映射和视图。校验磁盘空间、备份摘要和恢复步骤。安装器的局部文件备份不能替代完整备份。
3. 执行以下第一组命令。安装器备份将被修改的文件到 `output\r88-test-backup\<包摘要>\backup.json` 所在目录。保留旧静态资源，重启原后端并核实健康，再切换前端入口。安装不会迁移数据库。已完整安装的同一包再次安装不会重启或延长备份窗口。

```powershell
node $kit install $root $port
node $kit check $root $port
node $kit migrations $root $port
```

4. 复核备份、入口哈希、指纹和全部待执行项。由获批的运维人员将批准的 16 位指纹和迁移名清单独立录入。清单每行一个完整名称，无标题，禁止直接把未经核对的实时输出当作批准输入。仅在指纹和 23 项一一相符、备份可恢复后执行。

```powershell
$target = Read-Host '输入已核准的数据库指纹'
$names = (Get-Content 'C:\R88\approval\migrations.txt' -Encoding UTF8) -join ','
node $kit migrations $root $port --target $target --apply $names
if ($LASTEXITCODE -ne 0) { throw '停止操作，保留输出并核实数据库提交状态' }
node $kit migrations $root $port
```

执行器在迁移锁内再次核对清单和后台进程。提交后自动重启并确认后端仍连接原库。复核 `pending=[]`、535 项登记、重启后的进程和两个健康端点。提交状态未知时，先检查数据库、进程、账本和日志。已提交但重启失败时，维持停写并恢复服务。不得盲目重跑、删除登记或自动执行降级。

## 3. 装后只读验收

二选一运行。默认模式要求七项全关。已有部分开关的升级现场按事前批准值运行第二条。清单的七个键、UTF-8 格式和 `true`、`false`、`unset` 的区别见随包 `r88-v15-post-install-acceptance.md`。清单必须独立存放，并与事前保存的 SHA-256 相符。

```powershell
$verify = Join-Path $bundle 'r88-yida-acceptance-readonly.mjs'
node $verify $bundle $root $port
# 已核准保留部分开关时改用
node $verify $bundle $root $port --upgrade $approved
```

逐项核对安装文件、备份、重启、`/health`、`/api/health`、迁移、表列、不可改写触发器、功能入口、目标清单和投递账本。将原目标、启停状态、视图和字段逐项与升级前记录比对。保留当前目录生成的独立 JSON 回执，限制访问。退出 0 只代表自动项通过。已有部分开关时默认模式应报 5a 差异，同样数量但键不同也应失败。不能为通过检查而改开关。

### 开关与权限

默认保留现场全部配置与已启用目标。以下键统一以 `INTEGRATION_YIDA_` 开头。需要增加能力时另行批准，并复核生效文件与进程值。禁止批量打开全部开关来试错。

| 后缀 | 作用 |
| --- | --- |
| `SAVED_CONNECTIONS_ENABLED` | 从已初始化目标复用同应用凭据，保存命名连接。服务端须具备可用的加密材料 |
| `CONNECTION_TEST_ENABLED` 和 `FORM_FIELDS_READ_ENABLED` | 测试连接和读取表单字段，可能访问令牌及字段接口，不创建业务记录 |
| `MULTI_TARGET_ENABLED` | 多目标配置、按表单独立保存映射、来源范围与启停状态 |
| `SHEET_SOURCE_ENABLED` | 单目标使用表格来源，多目标模式沿用对应的来源核权 |
| `OWNER_SEND_ENABLED` | 负责人发送链路。逐项预览、授权及发送受此开关和服务端权限控制 |
| `SETUP_DRAFTS_ENABLED` | 配置草稿续填，按需审批 |

U5 双账号检查单列。使用锚点负责人兼在岗集成管理员和无权账号分别重新登录。检查目标、来源表、视图、行与字段读取及导出权限。按批准策略核对入口可见性、可点击性和拒绝行为。走查期间不读外部字段、不改配置、不授权、不提交。缺账号或测试条件时保留 PENDING。

功能复测仅使用隔离副本、合成数据和模拟接收端。保留 A 八项映射，从 A 创建命名连接，核对凭据不回显。只填同应用 B 的表单 ID 读取字段，将项目号、图号、名称、规格、材质各映射到 B 的文本字段。刷新后核实 A、B 两组配置。仅选 B 时 A 无新增。选 A、B 后分别授权，确认授权阶段接收端仍为零，再点「发送已授权项」。仅对服务端判定可重试的 B 确认一次重试，A 不重复，结果未知时先核对，禁止重发。真实表单及业务发送须另行批准。

## 4. 文件回退和数据库边界

在停写状态下核对原备份、当前文件和数据库提交状态。安装时健康检查失败会尝试恢复原文件。若提示恢复失败，保留备份并排查。确认没有新增业务、设置或审计写入且数据库与 v15 兼容，或已独立验证完整恢复方案后，才可先预演再执行文件回退。

```powershell
node $kit rollback $root $port --dry-run
# 核对数据库、文件与回退批准记录后再执行
node $kit rollback $root $port
```

回退只恢复原文件并重启，保留旧、新静态资源和备份，不撤销已提交的迁移。若发生新的目标设置、操作、重试事件、账本、审计或其他业务写入，优先向前修复。目标设置和重试迁移对已使用的数据有降级保护。禁止清空表、关闭保护、删除账本或直接覆盖恢复。需要数据库恢复时，先保存现状和审计链，在独立环境核对新增数据与恢复点，由数据库负责人批准恢复和对账方案。恢复后核对 v15 入口、原目标、开关和健康，再决定是否恢复访问。

## 相对 v15 的全部待执行迁移

```text
109_add_stock_prep_bom_review_receipts
zzzz20261207090000_create_attendance_session_org_shadow_v2
zzzz20261208120000_create_org_profile_logos
zzzz20261211093000_manual_row_parent_identities
zzzz20261211120000_sheet_business_assistant_policy
zzzz20261211120100_org_directory_sources
zzzz20261211120500_business_assistant_empty_table_drafts
zzzz20261211121500_business_assistant_follow_up
zzzz20261211122500_business_assistant_shared_view_drafts
zzzz20261211123500_create_stock_prep_row_handoffs
zzzz20261211144500_seal_stock_prep_handoffs_at_project_delete
zzzz20261212160000_stock_prep_handoff_flows
zzzz20261212160100_stock_prep_handoff_flow_recipients
zzzz20261213070000_multitable_batch_push
zzzz20261213080000_multitable_batch_results
zzzz20261213090000_business_assistant_follow_up_due_date
zzzz20261213090000_multitable_batch_workflow_config
zzzz20261213100000_multitable_batch_handler_results
zzzz20261213110000_multitable_batch_config_proposals
zzzz20261215110000_create_integration_yida_target_settings
zzzz20261215120000_create_integration_yida_send_retry_events
zzzz20261215154000_create_elearning_private_grade_tables
zzzz20261216150000_create_elearning_grade_table_members
```

## 维护者构建

在完整历史和冻结锁文件对应的依赖环境中使用 Node.js 20、Git 和 tar。核对官方原包 SHA-256 并解压。运行 `node scripts/ops/r88-yida-upgrade-build.mjs <v15目录> <全新输出目录>`。构建器从冻结提交归档应用源码，隔离编译环境，独立校验旧清单、包含关系、运行依赖、迁移和功能入口。将环境变量 `R88_TEST_V15_DIR` 与 `R88_TEST_UPGRADE_DIR` 指向两个经过验证的解压目录，运行 `node --test scripts/ops/r88-yida-upgrade.test.mjs` 可对临时副本演练安装、故障恢复和回退。打包和验收使用可信输入。
