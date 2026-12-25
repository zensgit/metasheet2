# 备料(stock-preparation)客户交付说明(2026-09-04)

> 读者:客户 IT + 我方现场实施。
> 值面纪律:本文**不含任何账号 / 密码 / token / 内部 IP**。测试 PLM 地址仅保留 `<测试实例地址>`(客户已知悉的测试库),其余主机一律用占位符 `<部署主机>` / `<PLM主机>`。账号、密码全部由客户/实施在界面当场输入,本文不记录。
> 来源纪律:本文每一步均核对自 `222-deploy-window-runbook-20260901.md`(含文末"2026-09-03 r7 实际执行记录与订正"一节,**订正优先于正文**)、`222-rehearsal-full-run-20260904.md`、`222-rehearsal-day-checklist-20260903.md`、`scripts/ops/multitable-onprem-package-upgrade-inplace.ps1`、`scripts/ops/stock-preparation-sandbox-add-missing-template-fields.cjs`,以及 `plugins/plugin-integration-core/lib/http-routes.cjs`、`packages/core-backend/src/routes/{admin-users,permissions}.ts` 的路由定义。不确定处标"待核对",不猜测、不编造。

---

## v2(2026-09-06)变更摘要

本次更新基于 48 小时自主开发窗口(W2–W4)在 222 上的实证与随后的对抗审查、r11 部署,新增/订正以下七项。逐条详情见文中对应小节,这里只列摘要,不重复正文。

1. **子树桥接(§3.1,已有,本次核对无遗漏)**:项目没有订单时,靠"项目目录子树"找根件的机制与 222 实测数字(6 张表头 / 135 行展开 / 225 项挂起)已在 §3.1,本次复核未发现需要订正之处。
2. **每日 06:00 只试算计划任务(新增 §3.2)**:此前本文未记录这条计划任务,本次补上——账号策略、令牌租户声明要求、日志 values-free、退出码、以及用 `Start-ScheduledTask` 触发验证的方法。
3. **缺件清单(§6.2,已有,本次核对无遗漏)**:试算卡在 `manual_confirm_required` 时怎么拿到缺件清单、怎么处理,已在 §6.2。
4. **租户声明硬门(§5-5,已有)**:补一句总纲——**运维 mint 令牌必须带 `--tenant-id`,UI 账号需要恰好一条活跃 `user_orgs` 记录**,否则签发出的令牌不带租户声明,flag 打开后会被相关路由 403。详细前置顺序见 §5-5 表格。
5. **源绑定 workspace 回退(新增 §3.3,W3b)**:无 workspace 参数的调用方(典型如定时任务)在租户下若恰好存在一条非 null 绑定,现在会回退取用该绑定;存在 ≥2 条候选时拒绝(fail-closed),精确匹配优先,带 workspace 提示但未命中时不回退。
6. **拉取委派修复(#5505)**:§5-② 已按此修复改写——一线操作员、定时任务服务账号能否拉取 PLM 数据,取决于外接源上有没有服务端归属戳,不再是"一线一律不能拉取"。**222 现状(截至本文核对时)是两条外接源都还没有归属戳,一线拉取仍会 400**,需要绑定者重新保存一次绑定补写(修法见现场连接测试 runbook §1.1)。PR 正文(`gh pr view 5505`)记录了完整根因(读身份委派顺序错误 + canonical 绑定结构上不可能带戳)与裁定;**注意契约变更**——"canonical 绑定不保留归属戳"是此前的既有不变式,#5505 有意将其反转为"canonical 绑定在校验通过后由服务端写入归属戳",不是缺陷修复的副作用。
7. **行级错误条目封顶(新增,见 §7.1)**:单次试算的行级错误条目封到 5000 条(可配置,硬顶 20000),**计数保真**(`rowErrorsTotal` / 按类型计数 / `errorTypes` 不失真),硬阻断类型即便条目被丢弃也照样挡写入。5000 条以内的项目字节级不变;**只有真的超限的项目其试算 revision 会变**,在飞的试算令牌 409、待确认项 SUPERSEDED,重跑一次即可。

---

## v3(2026-09-07)变更摘要

本次更新基于 2026-09-07 18:18–18:24 在 222 上的清库重建实测,以及随之而来的"222 直接转正"决定,新增/订正以下四项。

1. **全新安装的零起点迁移与启动 —— 从"未验证"转为"已验证"(§2.2)**:此前(2026-09-06)止步于"建库需要 DBA、本次不经手口令";这次借 222 清库重建的机会补验了"库已建好之后"的迁移与启动:398 条迁移从零全部成功、建出 407 张表、health 200、前端 smoke PASS。**唯一仍需 DBA 的步骤是建库本身**,建好之后的步骤已证明不需要 DBA。
2. **首个管理员(新增 §2.2 子节)**:全新安装后第一个管理员账号怎么产生——自助注册只给表格类权限,提升为平台管理员需要有数据库访问权限的人执行三条 SQL(`user_roles`/`users.is_admin`/`user_orgs`)。
3. **每日自动备份(新增 §8)**:222 已注册每日 03:30 的 `pg_dump -Fc` 计划任务,保留 14 天,首跑成功;补充对应的 `pg_restore` 恢复方法。
4. **清库重建对两个计划任务的影响(§3.2)**:`metasheet-stock-prep-scheduled-dry-run` 与令牌轮换计划任务因服务账号随库消失而停用,需重建服务账号后重新启用。

详见 `48h-autonomous-run-record-20260906.md` 中 2026-09-07 16:2x / 18:18–18:24 两条时间线记录与新增的"222 转正剩余步骤"清单。

---

## 1. 交付物

| 交付物 | 说明 |
|---|---|
| 部署包(`.zip` + `.zip.sha256` + `SHA256SUMS`) | 由 CI workflow `multitable-onprem-package-build.yml` 打包(**不要用本地检出打包**,尤其 Windows 检出会在包校验的 provenance 步骤失败)。**本次交付**:`metasheet-multitable-onprem-v2.5.0-r8-20260904.zip`,SHA256 `1fe052fcc92be512f5d41081d156e7accaed359ac4c6584bde89f95a7838a922`,钉在 main `45cca21eec86f15a565e10745cb443d1bf308213`(CI run 33880564195);已于 2026-09-04 就地升级到 222 并复验通过。**包标签与 SHA256 由本次实施填写**:标签 `<PACKAGE_TAG>`,SHA256 `<PACKAGE_SHA256>`,对应源码提交 `<SOURCE_COMMIT>`。 |
| `deploy-bootstrap`(`.ps1` / `.bat`) | 与部署包同一次 CI run 的产物(本次为 `metasheet-multitable-onprem-v2.5.0-r8-20260904-deploy-bootstrap.ps1` / `.bat`,各带 `.sha256`)。**2026-09-06 订正**:这是**升级 / 首跳修复入口**(`multitable-onprem-deploy-launcher.ps1`,要求已存在的部署根目录),不是全新安装入口;全新安装应直接用包内 `scripts/ops/multitable-onprem-apply-package.ps1`,2026-09-06 已在 222 隔离目录实测(见 §2.2)。 |
| 就地升级脚本 `scripts/ops/multitable-onprem-package-upgrade-inplace.ps1` | **不在部署包内**,需从与部署包同一提交的仓库检出单独复制到部署主机;调用时必须显式传 `-RootDir`(默认值指向脚本自身所在目录,不是部署根目录)。 |
| 补字段脚本 `scripts/ops/stock-preparation-sandbox-add-missing-template-fields.cjs` | 旧模板建的沙箱表缺新增模板字段时,用它增量补字段(只增不改不删,幂等)。 |
| 本说明文档 | `docs/development/takeover-beiliao-20260821/customer-delivery-guide-20260904.md` |

---

## 2. 部署 / 升级步骤

### 2.1 已有 222 类部署:就地升级(已验证路径)

**Step A ‒ 备份**(SSH 到部署主机后;交互式会话内 `$` 不用转义,一次性 `ssh host "..."` 单条命令要转义):

```powershell
$l = (pm2 env 0 | Select-String '^DATABASE_URL:').Line
$env:DATABASE_URL = $l -replace '^DATABASE_URL:\s*',''
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = "<部署根目录>\output\backups\upgrade-backup-$ts"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
& '<PostgreSQL bin 目录>\pg_dump.exe' $env:DATABASE_URL -Fc -f "$backupDir\pre-upgrade-db.dump"
```

- PATH 里若没有 `pg_dump`/`psql`,用完整路径(222 上是 `C:\Program Files\PostgreSQL\17\bin\pg_dump.exe`,本地环境路径以实际安装为准)。
- `postgresql-x64-17` 之类服务在服务列表里显示 Stopped 属正常(外部管理的实例仍在监听),不要去"启动"它——先用 `psql`/`pg_dump` 实测连通性再下结论。
- 记下 `$backupDir`;升级脚本自己会**另打印**一个 `BACKUP_PATH=...`(代码/插件/dist 备份),两个都要记进操作报告。

**Step B ‒ 执行原地升级脚本**(它已编排:校验包 → 停服 → 备份 → 替换 → F22 断言 → 迁移 → 重启 → 健康检查):

```powershell
.\scripts\ops\multitable-onprem-package-upgrade-inplace.ps1 `
  -PackageArchive <path-to-package>.zip `
  -RootDir '<部署根目录>' `
  -Pm2AppName metasheet-backend
```

8 步(脚本全部打印到终端):① SHA-256 校验(不匹配直接拒绝)② 停 pm2 ③ 备份(打印 `BACKUP_PATH=`)④ 解包并逐文件替换(不用 `-Exclude`,这是既有 F22 教训的修复)⑤ 必存在文件断言 + 逐文件哈希核对 + node_modules 泄漏检查 ⑥ 从 `docker\app.env` 加载 env 后跑迁移(pm2 不会自动重读 env)⑦ `pm2 restart --update-env` + 轮询健康检查(默认 `http://127.0.0.1/api/health`,12 次 × 5 秒)⑧ 打印最终报告。

**健康检查**:

| 检查项 | 期望 |
|---|---|
| 脚本"final report" | `health: OK` |
| `pm2 list` | `metasheet-backend` 为 `online` |
| `Invoke-RestMethod http://127.0.0.1/api/health` | 正常返回 |
| 版本号 | `node -e "console.log(require('<部署根目录>/packages/core-backend/dist/src/version.js'))"` 对应这次打包的提交,不是升级前旧值(没变说明升级没真正生效) |

**`/api/health` 里的 `build` 字段(addresses #6463)**:本地 Windows 起法不设 `METASHEET_BUILD_*` 环境变量时,`build.commit` / `build.imageTag` / `build.created` 现在取自部署根目录的 `BUILD_PROVENANCE.json`(`gitCommit` / `gitRef` / `builtAt`),此时 `build.source` 显示 `provenance-file`、`build.imageDigest` 仍为 null。只要设了任何一个 `METASHEET_BUILD_*` 变量,就只用环境变量、不读文件。文件从工作目录与后端模块目录向上最多找 6 层;要钉死路径就设 `METASHEET_BUILD_PROVENANCE_PATH`(绝对路径;设了就只认这一个路径,不再向上找,也就不会读到部署根目录上层意外放置的文件)。文件缺失、损坏或超过 1 MB(按文件大小判断,不读内容)时各字段保持 null,不影响健康检查。后端按文件的大小与修改时间判断是否变化,所以升级后按 ① 把新的 `BUILD_PROVENANCE.json` 拷到部署根目录,下一次健康检查(一个轮询周期内)就会显示新值,不需要再重启后端。

**失败处理**:脚本第 4-7 步之间任何异常,会**自动**停 pm2、打印"RESTORE REQUIRED"框(备份路径 + 每个被替换路径的精确恢复命令),照抄执行即可,不用自己回忆回退步骤。若尚未开始执行就失败(如 SHA-256 校验不过),说明包传输损坏,重新传一次,不要跳过校验。

**升级后必做**:①`BUILD_PROVENANCE.json` 不会被脚本自动刷新,需要手动从包根目录拷到部署根目录;②确认备料所在 base 能正常打开、四张受管表都能点开(零默认视图的表会拖累整个 base 打不开);③挑 1-2 张与备料无关的既有业务表(如考勤/审批)比对升级前后行数,必须一致,不一致立即停止并评估数据库级回滚。


**升级后必查:前端 smoke(2026-09-07 新增,血的教训)**:后端 `health` 200、接口全绿,**不等于**网页能打开。2026-09-06 r12 到 r16 五个包的前端资源路径被打包参数写错(`index.html` 里的脚本路径以 `/C:/Program Files/Git/` 开头而不是 `/assets/`),nginx 对这种路径回落成 `index.html`,浏览器把 JS 当 HTML 加载,结果是**白屏但接口全部正常**,一整天没被 API 级验证发现。每次升级后请照做:
1. 在服务器上取首页:`curl -s http://127.0.0.1/ | findstr assets`(或 PowerShell `Invoke-WebRequest http://127.0.0.1/`),`index.html` 里每个 `<script src>` / `<link href>` 都必须以 `/assets/` 开头;出现盘符或其它前缀就是包坏了,不要交付、不要继续。
2. 逐个请求这些资源,响应头 `Content-Type` 必须是 `application/javascript` / `text/css`;如果是 `text/html`,说明 nginx 回落成了首页,前端一定白屏。
3. 浏览器打开首页,Ctrl+F5 强刷一次,看到登录页才算通过。
包侧的兜底:打包工作流的 `base_path` 参数默认就是 `/`,**不要在 Git Bash 里显式传 `-f base_path=/`**(MSYS 会把它改写成 Git 安装目录);打包完成后先解开 `apps/web/dist/index.html` 检查资源前缀,再上传。

**r17 升级验证记录(2026-09-08,222,main `61ecc67d1`,包 12.49 MB)**:

- **04:55 就地升级**:pg_dump 备份完成、442 个文件哈希核对通过、迁移 0 条(无新增迁移)、health 200。
- **前端 smoke PASS**(经 nginx,资源文件 `index-CFl7s7Vf.js`)。
- **U2、P0 两批标记全部为 True**;§5-5 租户声明硬门 flag 实测有效:无声明令牌 403、有声明令牌 200。
- **操作员权限链**:清库重建后新建的测试操作员通过 `POST /api/permissions/grant` 直接拿到权限码,`GET /api/auth/me` 仍读不到、备料接口一律 403——根因见 §6.3「谁能用」小节的命名空间过滤说明;按正路建角色 `stock-prep-operator` 并分配后立即生效:目录 200、确认队列 200;看板/拉取/导出/对账因外接源尚未在界面上新建而 404(`ExternalSystemNotFoundError` / `PROJECT_NOT_FOUND`,属预期,不是权限问题);建确认账本 / 切换数据源 403(正确拒绝,留给平台管理员)。
- **P0 目录接口验收**(`GET /api/integration/stock-preparation/operator/projects`):默认(不带参数)响应键与升级前完全一致;`includePullTargets=1` 返回 `pullTargetReady=true`/`directoryMayBeIncomplete=false`/`pullTargetScanCapped=false`/`lastExportAtMayBeIncomplete=false`;`includePendingCounts=1` 返回顶层 `pendingCountsByProjectNo`;传字面字符串 `"true"`(而非严格的 `"1"`)不会打开并集扫描,与 §7.1 记录的严格值匹配规则一致。四种请求响应时间均在 20–160 毫秒。

**r18 升级验证记录(2026-09-08,222,main `33b9cc5c2`,包 12.54 MB)**:

- **11:49 就地升级**:pg_dump 备份完成、443 个文件哈希核对通过、迁移 0 条(无新增迁移)、health 200。
- **前端 smoke PASS**(经 nginx,资源文件 `index-DfsVHxMd.js`)。
- **U2、P0、P1 三批代码标记全部为 True**——含「记录与排查」面板、错误码对照、左栏 rail、竖向 tablist 四项 P1 标记;§5-5 租户声明硬门 flag 实测仍然有效。
- **操作员权限链**(角色 `stock-prep-operator`):目录 200、确认队列 200;看板/拉取/导出/对账 404(外接源尚未在界面上新建,属预期,不是权限问题);建确认账本 / 切换数据源 403(正确拒绝,留给平台管理员)。
- **P0 接口验收 PASS**:默认(不带参数)目录响应与升级前一致;四个 opt-in 查询标志核对无误;传字面字符串 `"true"` 不会打开并集扫描。
- 详见 §6.4「备料工作台 P1 界面」与 `48h-autonomous-run-record-20260906.md` 2026-09-08 时间线。

**r19 升级验证记录(2026-09-08,222,main `2794494f0`,包 12.55 MB)**:

- **17:03 就地升级**:pg_dump 备份完成、443 个文件哈希核对通过、迁移 0 条(无新增迁移)、health 200。
- **前端 smoke PASS**(经 nginx,资源文件 `index-COZgEh9X.js`)。
- **U2、P0、P1、P2 四批代码标记全部为 True**(P2 = §6.5「项目查询面板」);§5-5 租户声明硬门 flag 实测仍然有效。
- **操作员权限链**(角色 `stock-prep-operator`):目录 200、确认队列 200;看板/拉取/导出/对账 404(外接源尚未在界面上新建,属预期,不是权限问题);建确认账本 / 切换数据源 403(正确拒绝,留给平台管理员)。
- **P0 接口验收 PASS**:默认(不带参数)目录响应与升级前一致;四个 opt-in 查询标志核对无误;传字面字符串 `"true"` 不会打开并集扫描。
- 详见 §6.5「项目查询面板」、§6.6「验收方式」与 `48h-autonomous-run-record-20260906.md` 2026-09-08 时间线。

**r20 升级验证记录(2026-09-08,222,main `db13f7b6a`,包 12.55 MB)**:

- **19:42 就地升级**:pg_dump 备份完成、443 个文件哈希核对通过、迁移 0 条、health 200(第 3 次探测)。
- **前端 smoke PASS**(经 nginx,资源文件 `index-CpDeNWOD.js`)。
- **U2、P0、P1、P2 四批代码标记全部为 True**;本波(收尾小修 #5565)标记——左栏 `data-rail-key`、`sp-rail__tablist`、新导航项名「数据来源与体检」(按 UTF-8 读 dist 复核:新名命中 1 个文件、旧名 0 个)全部为 True;§5-5 租户声明硬门 flag 实测仍然有效。
- **操作员权限链**(角色 `stock-prep-operator`):与 r19 一致——目录 200、确认队列 200;看板/拉取/导出/对账 404(外接源尚未在界面上新建,属预期);建确认账本 / 切换数据源 403(正确拒绝)。
- **P0 接口验收 PASS**:默认目录响应与 r19 一致;四个 opt-in 查询标志核对无误;传字面字符串 `"true"` 不会打开并集扫描。
- 本波变化全部是前端:导航项改名、左栏键盘可用(方向键只移焦点,回车/空格切换)、无项目号时两入口高亮收敛、状态词表合一、matchMedia change;无迁移、无开关、无接口、权限口径不变。详见 §6.4 与 `48h-autonomous-run-record-20260906.md` 2026-09-08 时间线。

**r21 / r22 升级验证记录(2026-09-08,222)**:

- **r21(main `fd7cd2b28`,22:17)**:只含后端改动(#5569 源预检拒绝日志),前端包与 r20 相同;就地升级 8 步全过、迁移 0、health 200;U2/P0/P1/P2 及本波标记全部 True;web smoke PASS;P0 接口验收 PASS。重跑源预检仍 500,但后端日志给出了被拒叶子(`probes[10].columns[27]`,observed-row-value,length 4),据此定位根因(§7 ⑩)。
- **r22(main `97dc5cefa`,23:37)**:含 #5570(源预检自检修复)与他人合入的 #5544(自动化整段重跑控制,与备料无关);就地升级 8 步全过、迁移 0、health 200;全部标记 True;租户声明硬门有效;操作员链与 r19 一致;web smoke PASS(资源文件 `index-DAx1hEIf.js`);P0 接口验收 PASS;**源预检 200、`verdict: go`、blockers 空**,pm2 无新的拒绝 warn;一线操作员与管理员试算均 200(`add 211 / manual_confirm 211`)。

### 2.2 全新安装(无既有部署)

**2026-09-06 实测结论**:2026-09-06 05:23–05:30 在 222 上另开一个隔离目录(独立 RootDir、独立库名、独立端口)用包内 `scripts/ops/multitable-onprem-apply-package.ps1`(`-InstallDeps 1 -RunMigrations 1 -RestartService 0 -CheckNginx 0 -RunHealthcheck 0`)实跑了一次纯 Windows 全新安装。

- **已验证通过**:解包;从生产 `app.env` 派生新 env(26 个变量加载);依赖冻结安装 —— corepack 固定 pnpm 9.15.9,staging 预检 50 秒 + 离线激活 30 秒,exit 0(在 SYSTEM 账户下也能跑通)。
- **当时未验证**:零起点数据库迁移与服务启动。原因:建库需要 `CREATEDB` 或超级用户权限;应用角色 `metasheet` 两者皆无(PostgreSQL 报"创建数据库权限不够"),`postgres` 超级用户按 `pg_hba`(scram-sha-256)需要口令,本次不经手口令,因此迁移在"数据库不存在"上失败退出。

**2026-09-07 实测结论(补齐上面缺的一段,已验证通过)**:2026-09-07 18:18–18:24,owner 决定 222 直接转正、旧数据不要,借这次清库重建的机会补验了"库已经建好之后"的零起点迁移与启动。核实 222 的库与 `public` 模式的所有者本来就是应用角色 `metasheet`(`super=false`、`createdb=false`),扩展 `pgcrypto`/`btree_gist` 也归 `metasheet`(迁移用 `CREATE EXTENSION IF NOT EXISTS` 自建,PG13+ 上这两个是 trusted 扩展,不需要超级用户)。流程:`pg_dump -Fc` 备份 + 复制 `app.env` → 停用两个计划任务 → `pm2 stop` → 以应用角色执行 `DROP SCHEMA public CASCADE`(级联 615 对象)→ `CREATE SCHEMA public AUTHORIZATION metasheet` → `GRANT USAGE ON SCHEMA public TO PUBLIC` → 把 `app.env` 装进当前进程环境后在 `C:\metasheet` 下跑 `node packages\core-backend\dist\src\db\migrate.js`(与就地升级用的是同一段迁移调用)。**结果:398 条迁移从零全部成功(exit 0),建出 407 张表,函数归属与升级前一致**;`pm2 restart --update-env` 后 30 秒 health 200;启动时自动建出了 `audit_logs_2026_09`/`2026_10` 分区;PG 错误日志无新错;经 nginx 的前端 smoke PASS;用户表 0 行(全新库应有状态)。**全程只用应用角色 `metasheet`,不需要 DBA 或超级用户参与**——前提只有一个:库和 `public` 模式的所有者已经是应用角色(即下面步骤 3 那个建库动作已经做完)。

**结论(取代上面"当时未验证"的说法)**:全新安装唯一还需要 DBA 的步骤是**建库**本身(`CREATE DATABASE <名> OWNER <应用角色>`)——这一步仍然需要持有 `CREATEDB` 或超级用户权限的账号来做,应用角色做不到。**建好之后**的依赖安装、迁移、服务启动全部已验证通过,不需要 DBA 再参与。

据此,§2.2 的步骤应为:

1. 解包到新的部署根目录。
2. `docker/app.env` 从模板生成(`PORT` / `DATABASE_URL` / `JWT_SECRET`、附件与上传路径等)。
3. **客户侧前置,必须先做**:DBA 用持有 `CREATEDB` 或超级用户权限的账号建库,并把所有权授给应用角色 —— 纯 Windows 环境没有 `sudo -u postgres`,用 pgAdmin 或 `psql -U postgres` 代替。**这是全新安装唯一还需要 DBA 的一步**(见上方 2026-09-07 结论);做完这一步之后的全部步骤已在 222 实测通过。
4. 跑 `multitable-onprem-apply-package.ps1`(deps + 迁移;`-RestartService 0` 时脚本不碰 pm2)。**已验证**(见上方 2026-09-07 实测)。
5. 以**实际运行服务的那个 Windows 用户**启动 pm2(`pm2 start packages\core-backend\dist\src\index.js --name metasheet-backend --cwd <部署根目录>`;SYSTEM 账户下没有 pm2),再跑健康检查(标准同 §2.1)。**已验证**。

随后直接进入 §3(接入客户 PLM)。

#### 首个管理员

全新安装完成、库里还没有任何用户时,第一个管理员账号需要人工走完以下三步——自助注册本身只给表格类权限,不会自动成为管理员:

1. **注册首个账号**:由客户/owner 在登录页点"注册"完成,密码全程由客户/owner 自己输入,不经我方之手。
2. **提升为平台管理员**(需要有数据库访问权限的人执行,`<用户 id>` 替换为上一步注册出的账号 id):

   ```sql
   -- 管理员身份:user_roles 里挂一条 role_id='admin' 的行
   INSERT INTO user_roles (user_id, role_id) VALUES ('<用户 id>', 'admin') ON CONFLICT DO NOTHING;
   -- 平台另有 users.is_admin 标志,一并置位
   UPDATE users SET is_admin = true WHERE id = '<用户 id>';
   -- 租户成员身份:user_orgs 恰一条活跃行,租户为 default
   INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('<用户 id>', 'default', true) ON CONFLICT DO NOTHING;
   ```

3. **重新登录**:该账号退出后重新登录,即成为平台管理员。随后用这个管理员账号按 §5 建角色、挂权限码、开命名空间准入,才能授出备料权限。

**关于 `deploy-bootstrap`**:§1 交付物里的 `deploy-bootstrap`(`.ps1`/`.bat`,即 `multitable-onprem-deploy-launcher.ps1`)是**升级 / 首跳修复入口**——它要求一个已存在的部署根目录(`-RootDir` 指向"已安装根"),用途是解决"用旧 apply 助手升级到带修复的新包时,第一次 apply 仍执行包内旧版助手"这个先有鸡还是先有蛋的问题,**不是全新安装的入口**。全新安装应直接用上面验证过的 `multitable-onprem-apply-package.ps1`。

---

## 3. 接入客户 PLM

**前提**:映射与读取计划**不用改**。读取链已核实与客户给的 SQL 逐跳一致:

```
PathExAttrInfo.FileCode(NodeType=2 项目节点) → PathInfo → OrderHeadInfo → OrderDetailInfo → PartLibraryInfo → BomHeadInfo → BomDetailsInfo
```

| # | 步骤 | 动作 |
|---|---|---|
| 1 | 新建外接数据源(SQL Server 只读) | 顶部导航「**外接数据源**」页新建一个只读 SQL Server 连接,地址、账号、密码**由客户/实施在界面当场输入**,本文不记录、不留存。测试库地址为 `<测试实例地址>`(生产库地址由客户提供,现场输入,不写入任何文档)。**具体菜单入口待核对**(本次复核的源文档未截图此界面,只核实了其后端约束,见下一步)。 |
| 2 | 外部系统绑定该连接 | 该连接对应的"外部系统"记录,`kind` 必须是 `data-source:sql-readonly`,且其 `connectionId` 必须非空并指向第 1 步新建的连接(#5452 起的约束)。若沿用一条历史遗留的外部系统记录(未打 `dataSourceOwnerId` 标记),source-preflight 会报 `CONNECTION_LEGACY_FALLBACK_DENIED`;修法:`GET /api/integration/external-systems/:id` 取出原样公开字段(`id`/`tenantId`/`name`/`kind`/`role`/`status`/`config`/`capabilities`),补上 `connectionId = config.dataSourceId` 后 `POST /api/integration/external-systems` 回写(需 admin token + `x-tenant-id` 请求头)。 |
| 3 | 源绑定切换 | `POST /api/integration/stock-preparation/source-binding`,body 只能带一个字段:<br>`{ "externalSystemId": "<第 2 步的外部系统 id>" }`<br>需要 `integration:admin` 权限。响应 `takesEffectWithoutRestart: true`,**不需要 `pm2 restart`**,立即生效。 |
| 4 | 验证绑定生效 | `GET /api/integration/stock-preparation/source-binding` 应读到新值;`GET /api/integration/stock-preparation/audit` 应能看到一条 `action: 'source_binding_set'` 的记录。 读审计时**不要带 `workspaceId`**:审计行的 workspace 一律为空,带了就按等值过滤成 0 行(界面本来就不带,只有手写探针会踩)。 |
| 5 | 源预检 | `GET /api/integration/stock-preparation/source-preflight?externalSystemId=<同上>`。**对本客户的 PLM,预期就是 `verdict: 'no-go'` 且带一条 `bom_store_signals_conflict` —— 这不是故障,也不阻断拉取**,原因与处置见 §7 ⑤。其它拦截码(如 `source_unreachable`、`entry_table_missing`、`no_project_numbers`、`CONNECTION_LEGACY_FALLBACK_DENIED`)才是真问题,须逐条修掉。 **2026-09-08 更新**:客户补订单数据之后,222 上实测为 `verdict: go`、blockers 空(两套 BOM 存储的抽样信号不再冲突),所以"必然 no-go"这句已不再成立;`go` 与 `no-go+bom_store_signals_conflict` 都是正常结果,只有其它拦截码才是真问题。 |

**source-binding 请求体的窄接口纪律**:body 只接受 `externalSystemId` 一个键,不能带 `kind`/`readPlan`/`target` 等字段(400 `SOURCE_BINDING_REQUEST_INVALID`)——选源只能换"读哪个源",不能顺带改"怎么读"。绑定目标必须是**已存在、kind 落在只读集合**(`data-source:sql-readonly` / `bridge:legacy-sql-readonly`)的外部系统。

**源预检结果解读**:

| `checks.*` | 期望 |
|---|---|
| `reachability` | 能连上 |
| `projectData` | 项目号入口表非空,`NodeType=2` 采样行存在 |
| `bomData` | BOM 头 / 明细非空 |
| `topology` | 实测桥接与配置的读取计划一致(`matchesConfigured=true`) |
| `presetMatch` | 命中厂商字段字典 preset |
| `quantityField` | 数量槽位与配置一致 |

已知 blocker code(任一出现即 `no-go`):`source_unreachable`、`entry_table_missing`、`no_project_numbers`、`no_bom_rows`、`no_bom_bridge`、`bridge_ambiguous`、`topology_mismatch`。看到 `topology_mismatch` 或任何"无数据"类 blocker,**先停下核对配置,不要往下一步走**。

---

### 3.1 项目没有订单时:开启"项目目录子树"找根(r10 起)

客户测试 PLM 里大多数项目没有订单头,拉取结果为 0 行。r10 起可在拉取动作的 `source.readPlan` 里加一个可选块,让系统沿项目目录节点向下找挂在子目录上的 BOM 表头作为根件(根件数量按 1 计;有订单的项目仍以订单为准,重复的根只算一次):

```json
"maxReadCount": 30000,
"projectSubtree": {
  "pathInfo": { "parentIdField": "Parent_OBJ_ID" },
  "bomHead":  { "pathIdField": "path_id" },
  "maxSubtreeDepth": 1, "maxSubtreeNodes": 200, "maxSubtreeRoots": 200, "includeSelf": true
}
```

- `maxReadCount` 在启用该块时必填,否则后端拒绝整份动作配置;三个 `maxSubtree*` 有代码硬顶(深度 4、节点 2000、根 500)。
- 改完按 §7.1 的写法重载 env 再重启;试算证据里出现 `expansion.summary.subtree`(nodesVisited / rootsDiscovered / rootsExpanded)即生效。
- 222 实测(2026-09-06,项目 <项目号B>):开启前 0 行,开启后 6 张表头全部发现、135 行展开、225 项因缺件挂起。详见 `222-w2-subtree-evidence-20260906.md`。
- 关闭方法:从这份动作配置 JSON 里删掉该块,按 §7.1 的写法重载 env 再重启(Windows 现场用 `scripts/ops/attendance-onprem-start-pm2.ps1 -RootDir <安装根目录>`),行为与 r9 逐字节相同。这里删的是一个 env 值里面的块,不是删 env 行:这个键仍在 `app.env` 里,重载时新值覆盖旧值,所以没有 §5-5 回滚和 §7.1 memo 开关那种「删掉一行不生效」的问题(只有把整行动作配置删掉时才会有)。核对:再试算一次,证据里不再出现 `expansion.summary.subtree`(这个键只在启用了该块时才写,`plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs:1906-1909`,基线 89617a418)。

### 3.2 每日定时拉取(只试算,不写入)

W2 起 222 上注册了一个每日 **06:00** 的 Windows 计划任务 `metasheet-stock-prep-scheduled-dry-run`,只做 **dry-run(试算)**,不带 `--apply`,不写沙箱表——发现"有变化"由人工看日志/看板决定要不要真正点一次同步。

**账号策略**:计划任务本身在 Windows 任务计划程序里以 `SYSTEM` 身份运行(操作系统层面),但它调用的备料接口用的是一个**应用层 bearer 令牌**,该令牌属于哪个账号是关键:
- **设计意图是专用服务账号**(`svc-stockprep-scheduler`,`role=admin`,登录禁用哨兵 hash,`user_orgs` 恰一条 `default`)——已在 222 建好,但截至本文核对时**尚未启用**,原因见下条。
- **当前实际使用绑定者本人的管理员令牌**:W2 执行期间发现拉取的读身份委派机制(`resolveTableActionReadPrincipal` 委派给外接系统 `config.dataSourceOwnerId`)对 canonical 绑定从未生效,专用服务账号不是绑定者本人,调用一律 `400 CONNECTION_CANONICAL_UNAVAILABLE`;临时改签给绑定者 admin 的令牌后计划任务才跑通。**#5505 已修复委派机制本身**(见 v2 摘要第 6 条与 §5-②),但 222 上的外接源目前还没有归属戳,修复生效前还需绑定者重新保存一次绑定——因此"计划任务切回专用服务账号"是否已具备条件,需要在归属戳补齐后重新验证,已记入 `48h-autonomous-run-record-20260906.md` 的待拍板清单。
- **令牌须带租户声明**:不论用哪个账号,签发令牌都必须用 `--tenant-id`(`scripts/ops/attendance-window-runner-mint-token.mjs`),否则打开 §5-5 的租户声明硬门后计划任务会被 403。222 上验证过的令牌 claims 含 `tenantId`(与脚本读取的 `MS_TENANT_ID` 一致),到期时间写入文件供轮换参考。

**日志与退出码**:
- 脚本日志 **values-free**——不打印令牌、不打印任何凭据,只打印结构化结果(状态码、`rowsExpanded`/`add`/`manual_confirm` 等计数)。
- 包装脚本(`.cmd`)首次生成时因路径被自动换行拆成多行,执行报 `exit 255` 且不留日志;改成路径不换行的字面单行写法后恢复正常。
- 进程正常退出应为 `exit 0`;此前存在一个与本任务无关的通用问题——Node 进程退出时偶发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`(表现为 `exit 0xC0000409`),根因是用了 `process.exit` 而未清理定时器句柄,已在 #5493 修复(改用 `AbortController` 清理、补真实子进程验证退出码)。**升级到含 #5493 的构建之后再核对这条计划任务**,若仍看到该断言退出码,说明构建版本不对,不是配置问题。

**验证方式(不等到第二天 06:00)**:用 `Start-ScheduledTask` 手动触发一次,而不是靠"调个接口通不通"来验:
```powershell
Start-ScheduledTask -TaskName 'metasheet-stock-prep-scheduled-dry-run'
```
核对两件事:①`(Get-ScheduledTaskInfo -TaskName 'metasheet-stock-prep-scheduled-dry-run').LastTaskResult` 必须是 `0`;②脚本日志新增的那几行必须是 values-free 的试算结果(如 `200 manual_confirm_required`、`add`/`manual_confirm` 计数、`summary failed 0`),不是错误堆栈。222 上按此方法验证通过:`LastTaskResult=0`,日志新增两行,试算 200、`add 135 / manual_confirm 225`、`summary failed 0`。

**2026-09-07 清库重建后的注意**:18:18–18:24 对 222 执行的清库重建(见 §2.2「2026-09-07 实测结论」与运行记录时间线)把整个 `public` 模式连同其中的服务账号一起清空,`svc-stockprep-scheduler` 的 `users` 行随之消失。因此清库后 `metasheet-stock-prep-scheduled-dry-run` 与令牌轮换计划任务 `metasheet-stock-prep-token-rotate` 均已在 Windows 任务计划程序里**停用**,避免它们拿一个不存在的服务账号令牌反复失败。**重新启用前须先按上面「账号策略」重建服务账号**(建 `users` 行、`role=admin`、登录禁用哨兵 hash、恰一条 `user_orgs` 的 `default` 记录),再签发新令牌、更新计划任务读取的令牌文件,最后用 `Start-ScheduledTask` 手动触发验证一次(见上方「验证方式」),确认 `LastTaskResult=0` 且日志 values-free 之后,再把两个任务状态改回启用。

**2026-09-08 已恢复**:服务账号已按上面「账号策略」重建(固定 id、`role=admin`、登录禁用哨兵 hash、`user_orgs` 恰一条 `default`、`user_roles` 含 admin),令牌重新签发(带租户声明,7 天),两条计划任务已重新启用;手动触发一次:`LastTaskResult=0`,日志新增两行(试算 200、`manual_confirm_required`、`summary failed 0`)。委派已生效——外部系统由绑定者本人(admin)在清库后重建时服务端自动写入归属戳,服务账号令牌与一线操作员的试算均为 200,不再需要"改签给绑定者本人"。

### 3.3 源绑定切换后,定时任务/无工作区参数的调用能不能读到同一条绑定(W3b)

§7 已知问题 ⑥ 描述的"切源必须写两次"问题(界面切源带工作区参数,对账/定时任务这类不带参数的调用方推出 `workspace=null`,两边读不到同一条绑定)有了修复方向 B:

- **回退规则**:调用方**没有带工作区提示**(`workspace=null`,典型场景是定时任务、对账)时,若该租户下**恰好存在一条**非 null 的源绑定,系统回退取用这一条;若存在 **≥2 条**候选,拒绝回退(fail-closed,不猜);带工作区提示且精确命中的绑定优先于回退结果;带工作区提示但**未命中**任何绑定时,不触发回退(保住既有测试的边界)。
- **对下游的影响**:同一次回退命中时,外接系统查找也会以回退命中的 `matchedWorkspaceId` 作为 hint,不需要额外配置。
- **222 落地(2026-09-06)**:清理了历史遗留的 `workspace_id IS NULL` 那条绑定(备份表 `integration_stock_prep_source_binding_bak_20260906-030732`),现在只剩一条 `default` 作用域绑定指向客户 PLM(`104e9bad`)。管理员带工作区提示试算:200(135 行 / 6 张表头 / 6 个根)。定时任务(无工作区提示)靠单候选回退命中同一条绑定:200(`add 135 / manual_confirm 225`,`summary failed 0`)。W3b 的判据(只写一处、两边都读到同一条绑定)在 222 上已满足。
- 根因(为什么会有两套推导)记为 owner 决策项:Web 端把"租户"当"工作区"来推导绑定作用域,是设计遗留,不是这次改动引入的新问题。

## 4. 数据前置(客户侧必做)

**测试库现状**(2026-09-03 现场核实):`<测试实例地址>` 上的测试库只有 1 张订单,其明细指向的零件全部不在物料表(`PartLibraryInfo`)——这不是映射或配置问题,是测试库数据本身残缺:该库里另有几个零件挂着完整 BOM 树(例如某零件有 2 张 BOM 表头、118 行明细),但没有任何订单引用它们。因此**任何项目号在测试库上现状都走不完整链**,第 2 步(从 PLM 拉取)演不出效果。

客户在测试环境验证前,需二选一:

**(a)在测试库插入一张订单,指向已有 BOM 的零件**(推荐,风险最低,不涉及生产数据):

```sql
-- 项目 <项目号A> 的节点 <节点ID-1>;零件 <零件ID-1> 有 2 个 BOM 表头、118 行明细
INSERT INTO DN_PDM_OrderHeadInfo (OBJ_ID, path_id) VALUES (<新订单ID>, <节点ID-1>);
INSERT INTO DN_PDM_OrderDetailInfo (order_id, part_id, quantity, sort_id) VALUES (<新订单ID>, <零件ID-1>, 1, 1);
```

**表头可能还有其它非空列,以客户实际表结构为准,上面两条 INSERT 只给出本方案必须的最小字段集。**

插入后对项目号 `<项目号A>` 跑一次拉取(§6),预计能展开出该 BOM 下的行。**预告**:2026-09-03 对测试库的只读枚举显示,该零件的一张 BOM(bom_id <BOM-ID-1>)59 行明细里有 33 行的子件不在测试库物料表(其它有 BOM 的根零件也普遍缺 40–60%),拉取后这些行会被系统**挂起待人工确认**(`manual_confirm_required`),这是**设计行为,不是故障**——系统对拿不准的行选择停下来问人,不自己猜。具体挂起的子件笔数(任务书口径为"59 个子件里 33 个不在测试库物料表")**待核对**:本次复核的源文档中未找到这一具体计数的逐字出处,已核实的是同一零件"2 张 BOM 表头 / 118 行明细"这组数字(见 `222-deploy-window-runbook-20260901.md` 第 116 条)。

**(b)提供生产 PLM 只读账号**:凭据由客户/实施在界面当场输入,用后按客户内部安全策略轮换;本文及其他任何交付文档都不记录凭据。选这条需要客户明确同意接入生产库。

**无论选哪条**,第 3、4 步(多维表填报、导出)都在已有的备料行上验证,不依赖这次新拉的数据。

---

## 5. 账号与权限

> **2026-09-05 实测订正(重要,照旧文档做会让一线全部 403)**
>
> **①权限必须通过「角色」授予,直接授给个人无效。** 备料权限受「命名空间准入」约束,而准入过滤器判定一个用户是否"受控于 stock-prep 命名空间"时,**只看该用户的角色**(`user_roles` → `role_permissions`),不看直接授予个人的权限。所以只调 `POST /api/permissions/grant` 把 `stock-prep:operate`/`stock-prep:read` 授给某个人,权限确实入库、也确实被读出来,但随后被准入过滤器丢弃,该用户在所有备料接口上得到 403。**正确做法**:建一个备料角色、把两个权限码挂到角色上、再把用户指派到该角色,最后开启命名空间准入。三个权限码(`stock-prep:read`/`stock-prep:operate`/`stock-prep:admin`)由迁移预置为可授予项,但**故意不预绑任何角色**(设计要求"零自动",角色绑定必须是一次显式的运维动作)。
>
> ```sql
> -- 一次性:建角色并挂权限(角色名可自定)
> INSERT INTO roles (id, name) VALUES ('stock_prep_operator', '备料一线操作员') ON CONFLICT (id) DO NOTHING;
> INSERT INTO role_permissions (role_id, permission_code) VALUES
>   ('stock_prep_operator', 'stock-prep:operate'),
>   ('stock_prep_operator', 'stock-prep:read') ON CONFLICT DO NOTHING;
> -- 每个一线人员:指派角色
> INSERT INTO user_roles (user_id, role_id) VALUES ('<用户 id>', 'stock_prep_operator') ON CONFLICT DO NOTHING;
> ```
> 随后仍需开启命名空间准入(见 5-2)。核对方式:以该用户身份调 `GET /api/auth/me`,返回的 `permissions` 里必须能看到这两个码;看不到就是角色没挂上或准入没开。
>
> **②"从 PLM 拉取"能不能由一线执行,取决于外接源上有没有服务端归属戳。** 数据源的访问判定是**属主或平台管理员二选一**(`DataSourceManager.assertAccess`),存储里的作用域字段不参与判定;PLM 连接由管理员创建。为此拉取这一个动作(`plm.stock-preparation.pull-bom.v1`,冻结 id,等值比较)设计了**读身份委派**:读以外接源上服务端写入的**绑定者**身份进行,请求者身份不变、也无法指定委派对象。
>
> **委派成立的两个前提(缺一即 `400 CONNECTION_CANONICAL_UNAVAILABLE`)**:
>
> 1. **部署包含 2026-09-06 的委派修复。** 在此之前,委派在 `data-source:sql-readonly` 的**两种绑定形态上都从未生效**:读身份是在外接源加载**之后**才算的,而加载内部已经用请求者身份去解析连接并失败了。所以修复前的实测结论"一线一律 400"是准确的。
> 2. **该外接源携带服务端归属戳(`config.dataSourceOwnerId`)。** 新建绑定、或绑定者重新提交一次 `connectionId` 的更新,服务端会在校验通过后自动写入(值来自被主机校验为连接属主的那个已认证身份,客户端无法伪造、也无法指定)。**cutover 之后创建的既有 canonical 行没有这个戳**,需要绑定者重新保存一次绑定来补写。
>
> **222 现状(2026-09-06)**:两条 `data-source:sql-readonly` 外接源(客户 PLM、合成源)都是 canonical 绑定且**无归属戳**,因此**一线拉取仍然 400**,直到绑定者(admin `8100a911`)重新保存一次绑定。源就绪预检会把这件事作为 blocker `pull_principal_delegation_unavailable` 明确报出来(带 `bindingShape`,不含任何连接 id / 属主 id),修法见现场连接测试 runbook §1.1。
>
> **222 现状(2026-09-08 更新)**:清库重建后 owner 在界面重新录入 PLM 连接(测试库),外部系统由绑定者本人重建,服务端自动写入归属戳;一线操作员试算实测 200(`add 211 / manual_confirm 211`),前提 1、2 均已满足,"一线拉取仍然 400"不再成立。
>
> **实测确定的可行运作模式(2026-09-05 在 222 上以真实非管理员账号逐条验证;拉取一行按 2026-09-06 的机制订正)**:
>
> | 环节 | 一线操作员 | 管理员 |
> |---|---|---|
> | 从 PLM 拉取(试算/写入) | 有归属戳 ✓;无归属戳 ✗ 400(222 现状) | ✓ |
> | 我的项目目录 | ✓ 200 | ✓ |
> | 项目看板 | ✓ 200 | ✓ |
> | 确认队列(查看) | ✓ 200 | ✓ |
> | 到多维表填报 | ✓ | ✓ |
> | 导出物料清单 | ✓ 200 | ✓ |
> | 交接链状态 / 通知下一步 | ✓ 200 | ✓ |
> | 建确认账本 / 切换数据源 | ✗ 403(正确拒绝) | ✓ |
> | 重新扫描对账(`confirmation-decisions/reconcile`) | ✓(操作员可用;09-05 观测到的拒绝其实是 #5505 委派修复之前的 400 连接错误,与 403 无关;2026-09-06 r12 在 222 实测 201) | ✓ |
>
> 即:**归属戳补齐之前,管理员负责"把 BOM 拉进来",一线负责其余全部环节**;补齐之后,拉取也归一线,分工里只剩"建确认账本 / 切换数据源"留给管理员。请按当前所处的状态安排人员与培训,不要照着"一线自助拉取"直接培训一个还没补戳的部署。

**5-1 两个权限码**(由平台管理员通过 `POST /api/permissions/grant` 授予,`stock-prep:operate` **不隐含** `stock-prep:read`,两个都要单独授予):

```
POST /api/permissions/grant
{ "userId": "<用户 id>", "permission": "stock-prep:read" }
```
```
POST /api/permissions/grant
{ "userId": "<用户 id>", "permission": "stock-prep:operate" }
```

需要请求方本身是管理员(`isAdmin` 校验),否则 403。

**5-2 命名空间准入**(少这一步,权限授了也会被过滤掉——fail-closed):

```
PATCH /api/admin/users/<用户 id>/namespaces/stock-prep/admission
{ "enabled": true }
```

**5-3 管理员与一线操作员各自能做的事**

| 角色 | 能做 | 不能做(留给 `integration:admin`) |
|---|---|---|
| 一线操作员(`stock-prep:operate` **且** `stock-prep:read`,已开命名空间准入) | 搜自己租户的项目、开项目备料页;跑拉取(试算/写入,含大 BOM 后台通道);确认队列的 `confirmation-decisions/reconcile`(**不做按项目限制**,同租户内任意项目号都能对账——设计如此,见下) | 落快照批次(`mvp-persist`);装表/装 pack/`sandbox-target/ensure`;选源(`source-binding`);跨租户读任何东西;生产写 canonical(本期任何角色都不能,见 §7④) |
| 平台管理员(`role:admin` / `integration:admin`) | 上述"不能做"里的全部;授权限、开命名空间准入 | — |

> **对账不做按项目限制(设计如此,不是缺口未补)**:一线操作员调 `confirmation-decisions/reconcile` 时,项目号**只校验租户,不校验项目**——同一租户内任何持 `stock-prep:operate` + `stock-prep:read` 的账号,都可以对本租户的任意项目号发起对账,包括作废该项目下别人已经排队的待确认行(孤儿清扫会把它们改判 superseded)。**边界是租户,不是项目**。
>
> **为什么不做**:2026-09-06 owner 拍板。曾经做过一版按「我的项目目录」收窄的门(env 门控、默认关),这一版**已在本次删除**,原因有两条,都是结构性的,换个实现也绕不过去:(a) 项目目录本身是**按租户**给的(见 `stock-preparation-operator-scope.cjs`:作用域"不是按行的"),同一家工厂的两个操作员看到同一批项目,这道门**分不开同事**,而"分开同事"正是当初提这个需求的原因;(b) 它唯一的放行口是"本租户一个归档项目都没有",一旦本租户归档过任何项目,这个口就反转成"**从未归档过的新项目,一线对它的第一次对账被 403**",而归档(`mvp-persist`)是平台管理员 + 开关双限、一线自己的四步拉取第 4 步本来就 SKIP。真正按人归属需要一张**目前不存在**的项目归属表。设计稿:`design-project-ownership-20260906.md` §2 方案 B。
>
> **那争议怎么办 —— 靠审计反查,但要知道这条链路今天有多细**:对账**执行到落库前**会写一行审计(动作 `generation_run`,mode `confirmation_reconcile_requested`,detail.operation `confirmation_decisions_reconcile`),带操作人、时间,**以及项目号**(`project_id`,取调用方请求里带的那个 projectNo;同一本账本上的"确认"那条也一并带上了——由 `decisionId` 反查账本行拿到,见 §9)。所以"这个项目的待确认队列被谁动过"**可以直接按项目号过滤**,查询语句与四种正常留空的情形见 §9。**但还有两条限制**,免得把这条反查当成比它更强的保证:
> - 被作废的账本行本身**只写 `status: SUPERSEDED` 与 `supersededAt`,不写操作人、也不写运行号**。所以"谁作废了哪些行"**不是一次查询**,而是拿 `supersededAt` 去和同租户同一时间窗内的审计行对撞;同租户并发对账时无法判别是哪一次干的。
> - 写审计**排在源读与 BOM 展开之后**,所以在读源阶段就失败的对账不留任何审计行(那种运行也没有作废任何行)。会造成损害的那一次(成功清扫)必然留有审计行,反查故事因此成立,但"每次都会写"这句话要收紧成"每次执行到落库前"。
>
> **一条始终生效的请求格式校验(与上面无关)**:项目号写成 JSON 数字(不是字符串)一律 400 `TABLE_ACTION_PARAMETERS_INVALID`,发生在读源之前(不读 PLM、不解密连接、不写审计)。这是"请求写错了"的答复(与下游参数校验同码、同字段),不是权限收窄。它是随那道门一起加的,但**不随门一起删**。
>
> **一条与本门无关、仍然存在的排查线索**:项目表里某一行如果缺 `projectId`(主键),目录侧会直接跳过它(`stock-preparation-operator-project-directory.cjs` 对没有主键的行 `continue`,fail-closed)。门删掉之后症状**变了但没消失**:不再是"对账 403",而是"**这个项目根本不出现在一线的『我的项目』列表里**"。项目号明明对得上却搜不到时,先看项目表该行的 `projectId` 是不是空的。
>
> **同一本确认账本的另外两条路由同样是租户级**:`GET …/confirmation-decisions?projectNo=<任意本租户项目>`(读档 `stock-prep:read`)会返回该项目的全部待确认行,`POST …/confirmation-decisions/confirm`(操作档)只按 `decisionId` 改判、不看项目。所以"按项目保护账本"这句话在本期任何一条路由上都不成立。

**5-4 项目备料页 tab 的落地行为**:登录后访问 `/stock-prep`(路由不带 tab 参数)。一线操作员账号自动落在"项目备料"tab;平台管理员账号自动落在"确认队列"tab,需手动点开"项目备料"。也可以直接带 `?projectNo=<项目号>` 深链到某个项目。

**5-5 租户声明硬门(feature flag,默认关)**

`MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED=true` 打开后,令牌里没有租户声明、靠 `x-tenant-id` 请求头补出来的租户,一律 403(`OPERATOR_SCOPE_TENANT_REQUIRED` / `_CONTRADICTED` / `_MISMATCH`)。默认关闭。

**覆盖面比"备料"大,这一点必须说清楚**:门装在 integration 插件的三个共享入口上(`requireTableActionAccess` 的 legacy 分支、`resolveTenantId`、`resolveAuthUserTenantId`),所以它覆盖的是**整个 integration 插件面**——备料的四十多条路由,以及同样走这三个入口的外接系统、数据源、模板、管道等路由,都一并要求租户声明。222 上只跑备料线,这个范围可接受;**跑了其它 integration 能力的通用部署应当保持 flag 关闭**,否则那些路由也会对无声明令牌 403。

**关闭时是今天的行为**,逐字节相同 —— **一处例外**:确认写接口(`confirmation-decisions/confirm`)在同一次改动里换成了与其读半边一致的 operator-scope(要求宿主为"账号属于该工厂"背书),这是**无条件**的修复,关 flag 也不回到旧行为;它比旧行为更严,不会放宽任何人。

**它解决什么**:登录中间件在令牌**没有**租户声明时,会把请求头 `x-tenant-id` 的值抄到 `user.tenantId` 上。于是所有拿 `user.tenantId` 判租户的地方,比较的其实是"请求头 vs 请求头"——调用方自己写的值。开了这个门,路由取到的租户**只可能来自验签后的令牌载荷,或来自宿主已证明该主体所属的租户**(operator-scope 的成员校验)——两者都不是请求头。后一种是设计上的:已经走 operator-scope 的那几条路由(值面读、结转确认、交接、确认写)对"没有声明但有自己的租户、且宿主背书"的账号本来就放行,这个 flag 不改变它。

**它不解决什么**:握有 JWT 签名密钥的人可以自己签一个带任意租户声明的令牌,这个门信它。这一层挡的是"请求头冒充租户",不是"密钥泄露"。

**开启前置(顺序不可换,少一步就是全员 403)**:

| # | 动作 | 校验方式 |
|---|---|---|
| 1 | 补 `user_orgs`:每个要用系统的账号,恰好 **1 条活跃行**(0 条不会回填、≥2 条也不会回填,两种情况签发出来的令牌都没有租户声明) | 逐账号查 `user_orgs`;签发链见 `AuthService.resolveSessionTenantId` |
| 2 | 运维/脚本令牌用 `--tenant-id` 重新换发(`scripts/ops/attendance-window-runner-mint-token.mjs`);订正 runbook 与彩排表里"靠 `x-tenant-id: default`"的说法 | 解开新令牌的 payload,里面必须有租户字段 |
| 3 | **全员重新登录**(旧令牌不会自己长出声明,重登才会) | 抽查:把重登后拿到的令牌 payload 解开(JWT 中段 base64),里面必须有非空租户字段。**不要用"调个接口通不通"来验**——flag 还没开的时候,有声明和没声明的令牌都会通,那是一次空校验 |
| 4 | 最后才写入 env 并重载重启 | 两条都要:①`pm2 env 0` 里看到 `MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED=true`;②用一个**没有**租户声明的旧令牌打 `GET /api/integration/stock-preparation/confirmation-decisions/readiness`,得到 403 `OPERATOR_SCOPE_TENANT_REQUIRED` |

**回滚**:**不要只删 env 里那一行**——`pm2 restart --update-env` 不会因为某个变量从 `app.env` 里删掉就把它从运行中的进程里清掉(§7.1 memo 开关那一段记的实测),删行重启之后开关可能仍然开着。按这个顺序做:①把这一行改成 `MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED=false`(读取方去空格、不分大小写后只认 `true`,`plugins/plugin-integration-core/lib/http-routes.cjs:1887`,基线 89617a418;`false` 就是关),按 §7.1 的写法重载 env 再重启(Windows 现场用 `scripts/ops/attendance-onprem-start-pm2.ps1 -RootDir <安装根目录>`);②核两条:`pm2 env 0` 里这个键是 `false`;用开启时第 4 步那个**没有**租户声明的旧令牌再打同一个 readiness 接口,不再得到 403 `OPERATOR_SCOPE_TENANT_REQUIRED`;③两条都对了再删这一行(删不删不影响关闭状态,只是让配置文件干净)。没有数据迁移、没有落库状态,回滚即刻恢复今天的行为。**例外(带 S6-9 的包,登记 R-91 ㉘):只要有任何一个备料试点已启用,就不得关这个开关——改成 `false` 不行,删这一行也不行。** 试点就绪只在「启用」那一下要求这个开关打开;启用之后开关一读成关,这张试点表上无租户平台管理员的旧路径就会重新打开(只删行时进程可能暂时还带着旧值,但一旦 pm2 的应用定义被删掉重建,它就关了)。有试点时要回滚,先由 owner 裁定,按 `runbook-stock-prep-batch-refresh-pilot-20261111.md` §1.6 与 §3「退出试点」处理每个试点之后,再按上面三步关。

**开了之后一线会看到什么**:如果某个账号的令牌仍然没有租户声明,页面上是一句专门写给它的话——「当前账号不属于任何一家工厂,所以看不到具体项目的数据。这不是故障,再试也一样 —— 请用您工厂的账号登录。」——**不要让人反复刷新**,重试不会变好,要么补 `user_orgs` 要么换账号重登。

---

## 6. 验收路径(客户自测)

一线操作员用自己账号登录 → `/stock-prep`(自动落在"项目备料"tab,也可用 `?projectNo=<项目号>` 深链)。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 搜索框输项目号 → 点"打开这个项目" | 新项目出现空状态提示 + 下方"项目接入"面板 |
| 2 | 点"同步这个项目(可以重复点,不会重复写)" | 四行逐行翻成成功/跳过/失败:①试算:看看会写入什么 ②确认:拿不准的交给人 ③写入:BOM 落到多维表 ④批次存档:留一份这次的样子(**这一行对一线正常是"跳过"**,存档是管理员的动作,不是故障)。有需要人工确认的行时,顶部结论会写"还差一步:有几行需要您先拿个主意"——这也不是故障。 |
| 3 | 点"到多维表填写这个项目" → 在多维表里填人工列(材料类型、备料状态、需求日期、提前周期、自制/外购、领料节点、备料日期、毛坯长度、采购完成/回复日期、仓库完成/到货日期、备注等) | 记录更新成功;人工列由人填,系统的拉取/写入从不覆盖它们 |
| 4 | 点"导出物料清单(Excel)" | 直接下载 xlsx(下载即成功,无额外提示) |

**导出的 17 列表头(顺序固定)**:

1. 父组件图号 2. 父组件名称 3. 图号 4. 名称 5. 规格 6. 材料 7. 总数量 8. 备料情况 9. 需求日期 10. 领料节点 11. 备料日期 12. 毛坯长度 13. 自制/外购 14. 采购完成 15. 采购回复日期 16. 仓库完成 17. 实际到货日期

### 6.2 缺件清单:项目卡在 manual_confirm_required 时怎么办

① **为什么整个项目一行都写不进去**:BOM 展开时,只要有一行子件在物料表(`PartLibraryInfo`)里找不到对应零件,这一条就判为"缺件"(`missing_component`),规划器把它标成需要人工确认。试算的结论因此不是"这几行进不去、其他行照写"——**是整个项目这次一行都不写**,顶部结论显示"还差一步:有几行需要您先拿个主意"(即 `manual_confirm_required`)。这不是故障,是系统按设计"宁可整批不写,也不做半成的导入"。

② **怎么拿到缺件清单**:点"同步这个项目"/"从PLM拉取数据"跑完试算后,如果这次试算命中了缺件,"这次试算:…"那一句下面会多出一个可展开的"缺件"区块,默认是展开的。里面按零件号列出每个缺件:它挂在哪个父件下、在哪张 BOM、第几层、探测到几次;同一个零件缺在多个父件下时,父件那一列会带"(+N 处)"角标。**客户端最多保留 200 种缺件**,超过时只显示前 200 种并提示实际共有多少种;"导出 CSV"导出的也是这同样的 200 种,**不是全量**——把这一批补完后再同步一次,下一次试算会露出还没处理的那部分。区块自带"复制"(整段以制表符分隔,可直接粘进 Excel 表格;比屏幕上多两列——涉及父件数与完整路径)和"导出 CSV"(文件名 `missing-components-项目号-日期.csv`)两个按钮。

③ **拿到清单之后做什么**:按"零件号"去 PLM/ERP 的物料库里把这些零件补建出来,或者修正现有物料记录上对不上的编号;清单里"次数"高、父件角标数多的零件优先处理——这些零件卡住的行更多。

④ **补完之后怎么办**:回到这个页面,对同一个项目号再点一次"同步"/"拉取",不需要做任何别的操作——重新试算会自动看到源端刚补好的零件,原来卡住的行如果确实补齐了,这次就不会再判成缺件,需要人工确认的行数应该往下降,直到清空为止。如果清单还是超过 200 种,重复这个过程:每一轮补完当前显示的这批,下一轮试算会露出下一批。

⑤ **谁能看到清单里的零件号**:清单里的零件号是这个项目所在租户的真实业务数据,门槛比"看试算结果"更高一层——要同时满足①有备料的**操作**权限(不是只读)②这个账号绑定在**自己的租户**下。只有"只读"权限的人能看到试算跑没跑、跑到第几步,但看不到缺件区块里的零件号——这是刻意的设计,不是遗漏(呼应 §5 的权限模型:操作权限之外还要过租户这一关)。不满足②(比如没绑定租户的平台管理员账号硬要看)会在页面上看到一行提示"当前账号看不到缺件清单",而不是静默地什么都不显示——这行提示只在"确实被拒绝"时出现,和"这次试算根本没有缺件"是两回事。

### 6.3 备料工作台 P0 界面(r17 起)

> **以下描述的界面 r17 才出现在 222;r16b 没有。** r17 起,`/stock-prep` 新增两块界面,做法都是"寄生"在既有 tab 内——零 tab 结构改动、零路由改动、零接口改动,既有卡片的 testid 与顺序一个字节没动。**r17 已于 2026-09-08 上 222(main `61ecc67d1`)。**

**接入向导(寄生在「安装」tab 顶部,平台管理员可见)**

- 六步地图(数据源 → 源预检 → 绑定 → 装包 → 谁能用 → 首个项目试算),每步六态徽标之一:`done`(已完成)/`pending_items`(还差几件事)/`not_checked`(未检查——手动探测项从没跑过)/`held`(需要别人做)/`unknown`(? 看不到——当前账号读不到答案)/`blocked`(有阻塞)。「未检查」与「? 看不到」是两回事:前者是手动探测项从没人手动跑过,后者是跑过但这个账号得不到答案。
- 九步安装计划**提前**渲染:没点任何按钮之前就能看到一行摘要(几步系统自己跑、几步要人做,跳过不等于失败)以及五个"需要人工做"的步骤的解释文字。
- blocker 按类型分两种渲染:`fix.kind='http'`(界面能自己补)的一行指向卡片底部**唯一**的「开始安装」按钮,并注明"重复点是安全的";`fix.kind='env'`(需要运维在部署机上做,比如放好客户列清单文件)的一行**没有**「立即修复」按钮,只有 [复制这条给运维],复制内容带逐字修复命令。
- 第⑤步「谁能用」是纯静态说明(不做实时角色检测):列出三个权限码组合起来"谁能做什么",两条直链(角色管理 / 用户管理)各带一句兜底,打不开时用 [复制一份待办给平台管理员]。

  > **权限码必须通过「角色」授予,直接给账号本人勾权限不生效。** 正确做法:在「角色管理」建一个角色(例如「备料一线操作员」),把 `stock-prep:read` 与 `stock-prep:operate` 两个权限码都勾到这个角色上,再到「用户管理」把角色分配给一线账号。**只在用户身上直接勾这两个权限码、不建角色分配,权限会被命名空间准入过滤掉,账号打开备料会一律提示无权限(403)**——这是平台的命名空间准入规则(见 §5 开头"2026-09-05 实测订正"一节),不是备料本身的缺陷。**2026-09-08 222 清库重建后按此正路实测确认**:清库后新建的测试操作员账号即便直接通过 `POST /api/permissions/grant` 拿到了两个权限码(数据库里确实有),`GET /api/auth/me` 仍读不到 stock-prep 权限,备料相关接口一律 403;按上面的正路在「角色管理」建角色 `stock-prep-operator`(备料一线操作员,权限 `stock-prep:read` + `stock-prep:operate`)并在「用户管理」分配给该账号后,权限立即生效。
- 装完之后出现一张完成交接卡:标题只说明"该建的都建好了、还剩几步要人做",**不宣称**"真的跑通了一次"——那需要拿一个项目实际跑一遍试算才能验证,这一点向导本身说明白,不含糊。
- **stepper 是地图,不是闸机**:`no-go` 状态不锁第⑥步,`ledger-not-ready` 状态不锁第④步——「只检查」是读操作,不受安装闸门限制。

**错误两行化(全站,含确认队列 / 安装页 / 源预检 / 项目备料页)**

- 遇到错误码时改成两行渲染:第一行"发生了什么",第二行"该做什么(含找谁)";错误码降级为可复制小字,旁边一个 [复制这条报错] 按钮。
- 复制内容**只含**错误码本身与一句固定的话,不含项目号 / 零件号 / 人名等客户数据(values-free)。

**五处诚实文案 + `ledger_missing` 空态按钮**

- 源预检 `no-go` 判定旁补一句免责声明(这是一份诊断,不是一道闸门,不阻断拉取);两张预检卡之间补一句关系说明(上面查的是客户的库,下面查的是这台系统自己);源预检按钮旁补"这会去读客户的库,按需跑,不会自动跑";对账按钮旁补"对账按工厂执行,不按项目"(可能让同事正在排队的行作废)。
- 确认队列空态 `ledger_missing`("记录确认结果的表还没建好")新增 **[去装:开始使用]** 按钮,一击跳转到「安装」tab 的接入向导——按钮带权限门(与壳过滤 `install` tab 用的是同一个判据),只有能打开安装页的账号才看得到这个按钮。

**任务首页(寄生在「项目看板」tab,`?projectNo=` 不带值时渲染,操作员日常入口)**

- 四个计数筛选 chip(等您拿主意 / 卡住了 / 可以导出 / 还没拉过)加一个"全部",项目卡片一卡一个主按钮 + 次按钮「打开」;兜底沿用既有那一个搜索输入框,不新增第二个输入框。
- 空态四态,文案互不共享:`no_projects`(这里还没有您的项目)/ `nothing_today`(今天没有等您的事)/ `directory_unavailable`(项目清单暂时读不到)/ `filter_empty`(当前筛选下没有项目);首页目录还在读取时不出任何空态,只出一句 values-free 的"正在读取您的项目清单…"。
- 卡片来源是「项目目录」与「本机记忆」的**并集**:待确认计数永远取目录(权威的活账本),拉取与否取本机记忆(这台电脑最近一次同步/拉取的结论);两者都没有时卡片显示第三态"看不到进度"。**本机记忆只存三个字段**:项目号、更新时间、结论(枚举值),不存零件号 / 数量等业务值;按租户 + 登录账号分桶,换租户或换账号读不到上一个的记忆。
- 「‹ 返回今天要处理」随时能从项目工作区回到首页。

**四步 stepper + 全页唯一「下一步」条**

- 项目工作区内的四步同步面板换成连接式 stepper 皮肤,既有 testid(`stock-prep-project-sync-step` / `data-step` / `data-status` 等)逐字未变,只是外观换皮。
- 顶部新增「下一步」条,按一张纯前端规则表(输入只有既有计数与枚举,**零新接口**)给出一句诊断 + 一个主按钮,是**全页唯一**的强调色填充按钮——面板自己的运行按钮在「下一步」条出按钮时降级为次级样式。

**状态徽标三处同词**

- 首页卡片 / 工作区标题 / stepper 三处状态徽标用**同一个纯函数**判定(等您拿主意 N 件 / 卡住了:缺件 N 种 / 正在跑 / 可以导出 / 已就绪 / 还没拉过 等),保证三处同色同词,不会出现同一个状态在不同地方描述不一致。

**C 线(队列自动带项目号、动作后自动重读、闭环句)**

- **队列自动带项目号**:从项目工作区进入确认队列时,队列自动带上当前项目号;切换到另一个项目号,队列跟着变,不需要手动在队列里重新输入。
- **动作后自动重读**:对账成功后,确认队列自动重新读取一遍——不用手动点刷新;对账失败时队列不重读、不弹二次错误,维持失败前的画面。建立确认账本成功后,首页/项目目录也会自动重读一遍(避免"账本刚修好、页面上还显示成没建"这种一次动作后原样立回来的情况)。
- **确认队列空态的闭环句**:队列里"没有要您拿主意的事"这句空态下方新增 [再同步一次] 按钮,点击后带着当前项目号跳回项目看板;**这个按钮带权限门,只对能打开项目看板的账号显示**。
- **缺件卡的顶部后果句 + 底部闭环句**:缺件区块顶部补一句"为什么整个项目一行都写不进去"的后果说明,底部补一句"补完之后怎么办"的闭环说明(§6.2 已有文字口径,r17 把它做进界面)。
- **四处原生 `title` 提示**:表里有多少行(项目工作区状态条)、待确认(队列"等您处理"计数)、缺件(拉取面板缺件卡标题)、可以导出(首页筛选 chip)四处补了原生浏览器 `title` 悬停提示,解释这个数字/状态是什么意思。
- **首页目录接拉取目标并集,带节流与三句互斥中性提示**:首页(任务首页 tab)读取项目目录时带 `includePullTargets=1`(不带 `includePendingCounts`);同一作用域 5 秒内的重复请求会被节流,不重复打后端。返回的信号按互斥关系最多显示一句,后端没有这些字段(旧版本)时一句都不显示:
  - `pullTargetReady=false`——「自助拉取的项目这次读不到,目录只显示归档过的项目;您仍可直接输入项目号打开」;
  - `pullTargetScanCapped=true`——「项目数超过一次扫描的上限,目录可能不全;找不到的项目请直接输入项目号」;
  - `directoryMayBeIncomplete=true`(且以上两者都不是)——「目录本次可能不全;找不到的项目请直接输入项目号」。
- **队列读不出来时说"读不出来",不说"没有"**:确认队列读到一个看不懂的响应(如错误页 HTML、形状不对的信封)时,页面显示"读不出来"这类错误提示,不会把它当成空队列渲染成"没有要您拿主意的事"——避免把读取失败伪装成"皆大欢喜"。

### 6.4 备料工作台 P1 界面(r18 起)

> **r18 已于 2026-09-08 上 222(main `33b9cc5c2`);r17 及以前没有。** P1 是一次性的结构性改动——横向 tab 换成左栏 rail,同时把落地页裁决(D2)一次做完;不像 P0 那样"寄生"在既有 tab 里做到零改动,而是按设计把既有的九处断言(tab 计数四处、落地页五处)一次动完。以下按客户管理员与一线两类读者写,每一项都按账号的权限逐项过滤——看不到的项不会出现在导航里,不是出现了点了才发现没权限。

**左栏导航(取代横向 tab)**

登录后 `/stock-prep` 页左侧变成一条分组的竖排导航;窄屏下自动折成横排。底层结构没变:容器仍然是同一个 tablist,每一项仍然是一个 tab,只是换了方向和分组。三组,外加一个默认收起的折叠区:

- **【工作】**:今天要处理(一线的落地页)/ 项目备料 / 项目查询 / 确认队列。
- **【部署与接入】**:开始使用(接入向导,独立成一页,不再挤在安装页顶部)/ 数据来源与体检(装完之后回来复查的地方,不再重复渲染向导内容)/ 记录与排查(新面板,见下)。
- **【帮助】**:怎么用这个页面(同一页里含错误码对照)。
- **深度工具 ▾**:旧版 tab 折进这个可展开分组,**默认收起**,渲染在整条左栏的最下面(三组之下)。r18 时是七个;2026-10-27 owner 裁定「不用就去掉」后下线了「仪表盘」「备料行」「异常队列」三个,现在是**四个**:项目工作台 / BOM 快照批次与差异 / 物料映射确认 / 单位换算确认(`apps/web/src/services/integration/stockPreparation/workbenchAccess.ts` 的 `advanced` 列表)。

> **2026-11-11 订正(左栏现状)**:【工作】组最后多了一项「拉取待确认」(只给拉取人员档,见 §6.7);【部署与接入】组多了「成员与权限」(开关关着时不出现)。

> **2026-12-24 订正(导航去重)**:【工作】组的「今天要处理」改名「项目列表」;「项目备料」只在打开一个项目后才出现在菜单里,回到项目列表就收起——没打开项目时这两项本来就是同一页。顶部的导航按钮写当前页名,不再固定写「项目备料」。深度工具四项的页顶写明是旧版页面,并有「返回项目列表」按钮。旧链接照常:`?tab=home`、`?tab=project-board`(带不带项目号)打开的页面都没变。拉取完成后不再有跳到「BOM 快照批次与差异」的按钮;项目有自己的备料表时,用「按批次查看」。本文其他地方的「今天要处理」今后读作「项目列表」。

> **2026-12-24 订正(深度工具只剩两项)**:「物料映射确认」「单位换算确认」两个入口已下线,深度工具现在是**两个**:项目工作台 / BOM 快照批次与差异。这两页确认的结果只有旧的「生成备料行」会用,而它的界面入口 2026-10-27 已下线;现在的拉取、备料表和导出都不读,所以下线不影响备料数据。旧链接 `?tab=material-mapping`、`?tab=unit-conversion` 落到这个账号的落地页(不报错);后端路由、表和已有数据没有删。本节其他地方写的「深度工具四项」今后读作「两项」。

> **2026-12-24 订正(深度工具整组下线,待负责人确认)**:本条与登记册 R-91 ⑬/㉔ 对「BOM 快照批次与差异」页的安排不一致,负责人确认之前不作为交付口径;不同意时,不合并这一项即可;已经合并的,把这次合并整体撤销就能恢复。确认后:「项目工作台」「BOM 快照批次与差异」两个入口下线,菜单里不再有「深度工具」这一组;本节上文写的展开方式、下文写的键盘操作里,有关「深度工具」的部分不再适用。
>
> - **去哪里做**:拉取、看项目在「项目备料」;逐批看收到什么、和上一批差什么,在「项目备料」点「按批次查看」。
> - **旧链接**:`?tab=project-workspace`、`?tab=bom-snapshot-diff` 和其他已下线的页面一样,落到这个账号的落地页(不报错);带 `projectNo` 时,能看项目备料的账号打开该项目。地址里的 `projectId` 不再使用。
> - **什么时候「按批次查看」里没有批次**(存档还在,只是没有页面能看)。它只列有「接收记录」的批次,下面任何一条都会让批次不出现:
>   - 这套系统不是按沙箱方式部署的。要同时打开沙箱模式、批次存档、预览存档三个开关,还要把沙箱备料表写进允许名单;少一样,新批次就没有接收记录。
>   - 项目没有启用分批拉取,或启用后还没有成功写入过(试算查到变化、等人确认时,也可能留下接收记录)。启用之前存的批次一般不会补上。
>   - 那一批的数据有行级问题(例如缺下层 BOM、缺数量或单位、同一位置重复),或系统合并过重复项。
>   - 项目没有自己的备料表,或备料表已归档:页面上没有「按批次查看」按钮。
>   - 账号是不属于任何租户的平台管理员:看不了。
> - **和上一批对比还要求**:上一批的批次号正好连续,而且也有接收记录。不满足时不比较,页面会写明原因(例如找不到上一批的归档、上一批没有接收登记)。旧页在批次号有缺口时,仍可能拿更早的一批来比。
> - **下线后少了什么**:
>   - 换了零件号:「按批次查看」显示为移除一件、新增一件,不会说是替换。(版本、材料、单位、BOM 位置、来源内容的变化,2026-12-25 起「按批次查看」都会逐行列出,不算少了;分不清是哪一行的,列在「待核对」里并写明原因。)
>   - 缺下层 BOM 的批次:新页不列出,整批不能对比。
>   - 看不到批次状态、「不完整」标记和归档运行编号。明细行数要点「查看原始接收明细」才看得到。
>   - 没有阻断级异常件数、按变化类别筛选、「仅看挂起」、按快照做规则试算、导出对账摘要。变化只有按类别的件数,逐行表不能筛选。
>   - 没有跨项目总表(一张表看所有项目的存档批次数、待处理件数、可用和卡着的行数)。单个项目的合计仍写在「项目备料」页。
>   - 例外:开了助手的项目,平台管理员仍可以问最近两批归档有什么变化,助手会报各类变化的件数。
> - **上线前要在现场逐个项目核对**:「项目备料」页写着「管理员留存的快照:N 批」,这是旧存档的批次数;再点「按批次查看」,翻完所有页,数一共列出几批(没有这个按钮的算 0 批)。两个数不一样,说明有批次下线后没有页面可以看,这种现场先不要上这一项,交负责人决定。
> - 后端路由、表和已有数据都没有删。

> **2026-12-25 订正(两个确认页改名)**:【工作】组的「确认队列」改名「数据冲突确认」(英文 Data Conflicts),「拉取待确认」改名「物料变更确认」(英文 Material Changes);项目列表上方的「只看拉取待确认」跟着改成「只看物料变更确认」。只改名字:还是两页,各自做什么、谁能看、谁能处理都没变,旧链接照常打开(`?tab=confirmation-queue`、`?tab=refresh-queue`)。两页的「说明」里各写了一句原来叫什么。本文其他地方(含 §6.7)的「确认队列」今后读作「数据冲突确认」,「拉取待确认」读作「物料变更确认」。

> **2026-12-25 订正(项目查询并入项目列表)**:【工作】组去掉「项目查询」这一项,找项目只有一个地方:「项目列表」。原来两页是同一批账号能打开(`stock-prep:operate` 且 `stock-prep:read`,及以上),所以谁能看什么没有变。原来在项目查询里做的事现在在哪里,见 §6.5 开头的订正。旧链接照常:`?tab=project-query` 连同后面的筛选参数打开项目列表,带着同样的搜索、状态、来源和选中的项目;打不开项目列表的只读账号仍然落在「数据冲突确认」。

**键盘怎么走这条左栏**:Tab 键进来停在当前那一项上;**方向键(上下左右都行)只移动焦点,不切换页面**,到头会绕回另一头;Home / End 跳到第一项 / 最后一项;真正切换页面的是**回车或空格**。这样一来,用方向键"路过"某一项不会把当前打开的项目关掉。折起来的深度工具四项(r18 时为七项)不参与方向键漫游,展开之后才进;「深度工具 ▾」这个折叠按钮本身用回车或空格展开,方向键在它上面不做任何事。

**落地页(登录后 `/stock-prep` 自动停在哪一页)**:

- 一线(持 `stock-prep:operate` 且 `stock-prep:read`,即 222 上的 `stock-prep-operator` 角色)落在「今天要处理」;带项目号的链接,或在项目工作区里刷新,直接打开该项目,不会被弹回首页。
- 备料管理员与平台管理员:这套部署还没装完,或者当前账号读不到部署状态(权限不够、接口暂时不可用等),落在「开始使用」;已经装完,落在「记录与排查」。
- 只有 `stock-prep:read` 的纯只读账号仍然落在确认队列,这一档没变。
- **旧的 `?tab=` 链接仍然能打开对应的页面**,不会因为换了导航就失效。例外是 2026-10-27 下线的三个旧版 tab:`?tab=dashboard`、`?tab=prep-line`、`?tab=exception-queue` 不再打开任何页面,而是落到这个账号的落地页(不报错);它们背后的后端路由和表没有删。(2026-12-24 起 `?tab=material-mapping`、`?tab=unit-conversion` 也一样,见上面的订正。`?tab=project-workspace`、`?tab=bom-snapshot-diff` 待负责人确认后也一样,同见上面的订正。)

**权限口径对齐(重要)**

自 r18 起,浏览器侧判断"这个账号能看见备料工作台哪些内容"改成与服务端**完全一致的字面匹配**,不再借用平台里那套会把权限码展开的通用判断逻辑——备料这边的服务端从来不认那套展开。判定口径:

- **平台管理员** = 持有 `admin` 角色,或者持有 `integration:admin` 权限码,两者任一满足即可。**裸的 `integration:admin`(没有 `admin` 角色)现在也算平台管理员,r18 之前不算。**
- **备料三码**:`stock-prep:read`(看队列和状态)/ `stock-prep:operate`(拉数据、确认、导出)/ `stock-prep:admin`(工作台范围内的上限,同时满足 read 与 operate,能打开【部署与接入】,但打不开建表装包这类平台级动作)。
- **通配码(`*:*`、`stock-prep:*`)与 `stock-prep:write` 不算备料权限。** 持有这些码、但没有字面三码之一的账号,只会看到确认队列,并且队列里没有任何可用控件——这不是缺陷,是刻意的:服务端本来就按字面拒绝这些码,界面显示出一颗控件只会做出一个服务端随后就会拒绝的承诺。

这条和 §6.3 已经写明的「权限码必须通过角色授予,直接给账号本人勾权限不生效」是同一套授权规则的两个层面:一个是"权限码能不能落到账号上"(命名空间准入),一个是"落上去的码算不算数"(字面匹配)。

| 主体 | 可见项 | 落地页 |
|---|---|---|
| 纯 `stock-prep:read` | 确认队列、帮助 | 确认队列 |
| `operate` 且 `read`(222 上的 `stock-prep-operator` 角色) | 今天要处理、项目备料、确认队列、帮助 | 今天要处理;带项目号时 → 项目备料 |
| `stock-prep:admin` | 上面四项 + 开始使用、数据来源与体检、记录与排查 | 装完 → 记录与排查;未装完或读不到 → 开始使用 |
| 平台管理员(持 `admin` 角色) | 全部导航项(r18 时含深度工具七项,现在是两项;负责人确认整组下线后,平台管理员也不再有深度工具,见上面 2026-12-24 的订正) | 同上 |
| 裸 `integration:admin`(没有 `admin` 角色) | 全部导航项——r18 之前这一档只看得到深度工具那一格折叠标题 | 同平台管理员 |
| 通配持有者(`stock-prep:*` / 没有 `admin` 角色的 `*:*` / `stock-prep:write`) | 只剩确认队列,且队列内没有可用控件 | 确认队列 |

> 上表以合并到 main 的权限矩阵回归结果为准(逐主体、逐导航项、逐落地姿态的全称对拍全绿)。222 上验证过前五行:`stock-prep-operator` 角色与平台管理员两档一个 tab 都没变;最后两行(裸 `integration:admin`、通配持有者)r18 之前与服务端相反,现已对齐。

> **2026-10-13 订正（演示机现状）**：旧一线角色 `stock-prep-operator` 已于 2026-10-13 在演示机上删除；一线角色现为「操作人员」（`stock-prep_frontline`）+「审批与提交」（`approvals_operator`），见 `runbook-operator-merge-20261012.md`「执行记录」。上文「222 上的 `stock-prep-operator` 角色」两处今后读作「操作人员」。

**就地确认**

打开一个项目的工作区之后,「等您拿主意」这一块(面板 2)不用再跳到确认队列 tab——有待确认的行时,面板 2 直接就地展开,带一条进度条(已确认 / 待确认)。逐条确认之后,项目看板会自动重新读取一遍,不用手动刷新;确认到 0 之后,「回到上面再同步一次」按钮**直接在原地完成同步**,不切页、不跳转。确认队列作为独立页打开时,行为和以前完全一样,没有变化。

**记录与排查**

【部署与接入】新增「记录与排查」,平台管理员与 `stock-prep:admin` 都能打开,分三块:

- **六格健康**:数据源 / 建表装包 / 部署自检(手动,点「现在检查」才跑)/ 源就绪预检(手动,**会读客户的库**,不会自动跑)/ 四条硬边界(读的是部署自检那一次的结果,不单独发请求)/ 计划任务(恒显示"未接入监控"——这一项不在应用能看到的范围内,不会因为任务其实在正常跑就误显示成绿色)。**没检查过的格子既不是绿也不是红**,是专门的"未检查"状态;某一格读不到(权限不够、接口暂时故障等),只影响这一格,不拖累其它五格。
- **审计反查**:按项目号查最近的操作记录。主行只标「您」或「其他同事」,不显示具体人名;当记录本身没留下操作人、或者当前账号一时读不到自己是谁,会分别显示成另外两种"不确定"的状态,不会被误判成某个具体人做的。**三行免责说明常驻显示,不会被折叠或关闭**:①这份记录只涵盖确认、对账、导出、通知下一步四类动作,**试算和写入不在里面**——记录里没有,不代表没人动过;②只看最近 100 条(上限 500 条,没有翻页),项目多的部署可能查不到更早的动作;③旧版本写下的记录用的是内部编号、不是项目号,按项目号查不到。
- **数据落在哪**:说明备料主表里哪些列是人工在多维表里填的、拉取与写入从不覆盖这些列;表的内部编号、装了哪个包版本等放在技术详情里。

**错误码对照**

把界面上散落的错误码词表**倒过来铺成一张可搜索的表**:输入一个大写英文码,或搜文案里的几个字,能看到"这是什么意思 / 该怎么办"。默认收起(原生折叠控件,不是弹出式抽屉),点开才占地方;入口在安装页③区底部,以及左栏【帮助】里,两处复用同一个组件。这张表**不是全系统所有错误码的全集**——只收了几张既有词表(另收了确认队列里会裸露成英文码的同步失败原因词表),表格自己会报出收了多少条,页面上写明这一点,避免让人误以为搜不到就是系统没这个错。

**安装页三分区**

向导独立成「开始使用」页之后,「数据来源与体检」页重新分成三块:

- 「即将安装的内容」——原来一长条文字,现在拆成几个可折叠的小节,**默认只展开第一节**(会建哪几张表),其余收起。
- 「装完之后回来复查」区——包住部署自检、两卡关系说明、源预检、「开始安装」按钮、列映射副驾、错误码对照入口。**源绑定卡仍然在向导正下方**,还没有搬进向导本身(见下方待裁决项)。
- 不管界面当前是向导态、复查态还是完整态,**读取失败的报错条都会显示**——此前只有非向导模式才显示,新部署的管理员第一次打开就落在向导态,即便这时候连管理员目录都读不到,也要看得见报错码、下一步该做什么,以及「复制这条报错」按钮。

**向导第⑤步真实检测**

向导第⑤步「谁能用」不再是纯静态说明,改成读一次平台角色目录:**只显示角色名与成员计数,不显示任何具体用户身份**。三种结果,**都不是「没完成」**:

- **✔** 已就绪——存在至少一个角色同时持有 `stock-prep:read` 与 `stock-prep:operate`,显示"有 N 个角色…成员共 M 人"。
- **⚠** 需要别人做——存在这样的角色但成员为 0(即"0 成员"判为 ⚠),或者压根还不存在这样的角色。
- **?** 看不到——当前账号没有权限读角色目录(比如登录的是只有 `stock-prep:admin` 的账号;角色目录本身是平台级的,需要平台管理员权限才能读),这一态明确不等于"没完成",不会推着人去重做已经做过的事。

**这一步能看到的只是"权限挂没挂到角色上"**,真正让一线打开页面还差第三个动作——「用户管理 → 该用户 → 插件使用 → 开通 stock-prep 命名空间」这一步在本页看不到、也测不出来。所以正确的做法是三步:①在角色管理建角色、把 `stock-prep:read` 与 `stock-prep:operate` 都勾上;②在用户管理把人放进这个角色;③给这些用户开通"插件使用"里的 stock-prep 命名空间。少做第③步,账号在角色目录里看着"已就绪",一线打开页面仍然是无权限。

**待 owner 拍板 / 已替 owner 假设(P1 波新增)**

- **源绑定卡的落点**:本波留在向导正下方(main 上的原位);设计稿最终线框要求"整体搬进向导第③步"。为避免这张卡被搬两次,请 owner 在下一波开工前定死选哪个。
- **「系统绝对不会做的事」是否作为第二个常开分节**:安装页②区默认只展开第一节,其余(含边界承诺清单)折叠;这份"绝对不做什么"的清单是不是应该像只读边界横幅一样常开、不许折叠,待 owner 拍板。
- **四条硬边界与部署自检是否共用同一次预检**:当前实现里两格读的是同一份数据(省一次请求),但设计线框把"部署自检"画成默认"未检查"、"四条硬边界"画成已经有结果——同一屏理论上不该一格未检查、一格已经出结果。是按当前实现(两格共用一次预检)继续,还是把部署自检改成挂载时自动跑一次(会让"未检查"这个第三态从这一格上消失,转由「源就绪预检」单独承担),待 owner 确认。
- ~~**安装页 tab 名**:仍显示"安装 / 体检"这个旧标签,没有改成设计稿里的"数据来源与体检"——纯文案改动,留给下一波统一处理。~~ **已在 2026-09-08 hardening 波完成**:标签改为「数据来源与体检」/ "Sources & Health Check",key 仍是 `install`,导航项集合与既有 `?tab=install` 深链均未变;两处按名引用它的文案(项目备料页「找不到填写位置」提示、帮助卡「怎么用」段)与本文件同步改了名。
- ~~**无项目号时的落地目的地**:「今天要处理」与「项目备料」在没有指定项目号时渲染的是同一个组件、同一屏画面。2026-09-08 hardening 波修了其中会读成 bug 的那半——点左栏「项目备料」且当前没有打开项目号时,壳现在把**高亮**折回「今天要处理」(不再出现"高亮项目备料却显示今天要处理"这种"选中的和看到的对不上"的读法);带项目号时行为不变,仍高亮「项目备料」。**两个导航项本身还是分开的两条**,是否要真正合并成一个入口(涉及导航项集合与既有深链的兼容性)仍待 owner 拍板——这条待裁决项只是把"面板内容一直是对的,高亮曾经是错的"这半修掉,没有替 owner 做合并的决定。~~ **已在 2026-12-24 导航去重完成**:没打开项目时菜单里只有「项目列表」(原「今天要处理」),「项目备料」打开项目后才出现;深链不变。见 §6.4 左栏一节的 2026-12-24 订正。

### 6.5 项目查询面板(r19 起)

> **r19 已于 2026-09-08 上 222(main `2794494f0`);r18 及以前没有。**

> **2026-12-25 订正(并入项目列表)**:「项目查询」不再是单独一页,下面写的是 r19 起到合并前的样子。现在都在「项目列表」里:
>
> - **搜索、状态**:列表上方原有的搜索框和状态筛选。搜索现在也找已归档的项目,有匹配时「已归档」自动展开;从列表移除过的项目如果符合搜索,会提示有几个,点「一起显示」就能看到。
> - **来源、最近导出**:点搜索框旁边的「更多筛选」。可以按来源筛选,也可以勾上「每行显示来源和最近导出」。
> - **含已归档的开关**:换成列表下方的「已归档」折叠区,展开就看得到。
> - **选中项目的摘要**(表里有多少行、待确认、存档里卡着的行、最近变更):每行「更多操作」里的「项目摘要」,已归档的项目在行内直接有这个按钮。摘要里仍有「打开项目备料」和「去「数据冲突确认」」。
> - **能转发的筛选链接**:项目列表的筛选条件现在写进网址(`?tab=home&q=&status=&source=&sel=`,另有 `pull`、`detail`、`removed` 三个选项),刷新或转发还是同一屏;离开项目列表时清掉。
> - **有一处分类不同**:项目查询只按项目进度分类;项目列表把还有内容没填的项目单独放在「待填写」,把等人确认或复核物料变更的放在「待确认」。旧链接带的状态因此可能少几个项目,这时列表上方会写明少了几个、在哪里找。

设计稿 §6.3 第一行「项目查询面板」(P2-1)。左栏【工作】组新增一项「项目查询」,排在「项目备料」之后;可见性门与「项目备料」同一层(`canOpenStockPrepProjectQuery` 直接委派给项目备料的门)——能打开项目备料的账号(持 `stock-prep:operate` **且** `stock-prep:read`,即 222 上的 `stock-prep-operator` 角色,及以上)才看得到这一项,平台管理员、`stock-prep:admin` 均可打开。

**左栏:两级筛选 + 搜索**

- 一级「姿态」chip:待确认 / 缺件 / 可导出 / 未拉取 / 全部(与首页「今天要处理」用的是同一组键)。
- 二级「来源」:归档过 / 自助拉取 / 两者都有 / 全部——**只有当后端至少有一行答得出来源时才启用**;后端未提供来源(旧版本部署,或没有传 `includePullTargets=1`)时,这一级筛选整体禁用并说明原因,不会把「没人告诉我来源」的行悄悄算进某一类,也不会让清单假装是空的。
- 项目号 / 名称子串搜索框。三者是 AND 关系。
- **chip 上的数字是一个承诺**:等于在当前「来源」筛选与搜索词下,按下这颗 chip 会看到的行数——不是全量未过滤的计数。

**诚实说明**:「缺件 / 可以导出 / 还没拉过」三档只认这台电脑打开过的项目(目录只带得回「待确认」这一档的实时计数),其余项目落在「看不到进度」——这句提示只在清单里确实存在这样的记忆行时才出现。

**右栏:选中项目的摘要**

选中一行后读一次既有看板路由(不轮询,重复点同一行不再重复读),显示:

- **表里有多少行**——与项目备料页逐字同词的三分支:表未建好时说「备料主表还没建好」(不是显示成 0);ready 且行数在界内时正常显示;超过展示上限时说「超过 N 行」。
- **待确认**计数。
- **存档里卡着的行**——没有管理员存档快照时说「管理员还没有留存快照」,不是一个让人安心的 0。
- **最近变更**(来自 PLM,三态,同 §7.1「操作员项目目录的两个查询参数」里的两个时间戳)。

底部两个动作:「打开项目备料」(整屏唯一的主色填充按钮)与「去确认队列」,都带着当前项目号跳转。

**URL 状态位** `?tab=project-query&q=&status=&source=&sel=`:进入时按这四个键恢复筛选与选中(第一帧就是那一屏),刷新或转发这条链接可以复现同一屏;操作时面板自己 `router.replace` 回写(不进历史、默认值不落地——`?q=&status=all` 这种什么都没说的长链接不会出现);**离开这一屏时,壳会把这几个键从地址栏清掉**,不会带着「项目查询」的筛选状态残留在别的 tab 的链接里。

**空态,四种,互不共享文案**:目录读不到(≠没有)、筛选/搜索后为空(≠暂无数据)、目录本身为空、右栏未选中。链接里带的「来源」筛选,若打开这条链接的部署答不出来源,不会生效,并有提示说明。

**已替 owner 假设(P2-1 新增)**

- **右栏「存档里卡着的行」用的是看板契约里已有的那个计数,不是发明一个新的「缺件种数」**。真正的缺件种数(按零件号去重的种类数)只存在于一次活的同步报告里(§6.2 的缺件清单),看板契约里没有这个数;把「存档里卡着的行」当缺件种数显示会是这一屏编造一个它没有的事实,所以文案明说是「存档里卡着的行」。
- **`?tab=project-query` 由面板自己写回 URL,壳依旧不镜像 `?tab=`**,只负责在离开时把它与另外三个键一起清理——这处不对称写在两侧的代码注释里,不是遗漏。
- **一级「姿态」筛选里,「缺件 / 可以导出 / 还没拉过」三档只认本机记忆**,这是 §6.3 已有的数据源属性(操作员项目目录今天只答得出「待确认」与「看不到进度」两类),本波未改数据源,只在 chip 行旁边把这一点说清楚。要让这三档对目录行也有意义,需要目录接口带回更多字段,留给下一波,待 owner 定。

### 6.6 验收方式(r19 起)

自 r19 起,备料工作台的界面验收已经进入 CI 的**真浏览器验收 lane**「Stock-prep browser verify (chromium)」(仿 `approval-browser-verify.yml` 先例):**29 条 Playwright 用例**,覆盖设计稿 P0 十一条验收里的九条(浏览器直接证明,含折叠层叠、解析后填充色按钮数、真实点击路径)、P1 七条验收里的五条、两条 jsdom 证不到的形态/层叠回归(向导态报错条、安装页折叠样式真的生效)、D2 落地页裁决的四种落地姿态、三档主体(一线 / 工作台管理员 / 平台管理员)的左栏 rail 组成、以及本波新增的「项目查询面板」深链用例(`?tab=project-query&sel=…` 刷新后选中仍在、右栏只读一次看板、整屏解析后只有一个主色填充按钮、搜索词不落本机存储)、以及收尾小修加的左栏键盘用例(方向键 / Home / End 只移焦点不切面板、回车或空格才激活、折叠内的 tab 不进漫游、焦点在「深度工具」按钮上按方向键什么都不发生)。

**触发方式**:每一支改到备料前端组件、验证用例(`apps/web/verification/stock-prep-*.spec.ts`)或权限镜像文件的 PR 会自动跑这条 lane;不命中这些路径的 PR 不触发,直接绿——job 内的分类器从 harness + fixtures 的 import 闭包与两支 spec 里的落盘读路径推导出真正的依赖集合,不是手打清单(手打清单会漏记 lane 自己读到的新文件,这是这条 lane 立项时的对抗核验教训)。

**零后端、零密码**:harness 是一个迷你 router,身份按 `?actor=` 在挂载前直接铸进 localStorage,不连真实登录;后端接口全部用 `page.route` 按合成 fixture(`SYN-PROJ-000x`、`syn-tenant` 等,values-free)回放,未 mock 的路由返回 404 让漏 mock 的用例显形,不会静默通过。

**不能自动化、由人工/流程保证的两条**(写在两支 spec 的文件头,不只写在这里):

- §6.2 验收 3 后半「确认队列 tab 独立打开时逐像素一致」——没有基线截图,lane 不做视觉回归。
- §6.2 验收 7「这一期只改一次」——这是关于 PR 数量的陈述,lane 测不了;lane 能测的是相关 jsdom 套件还在、各自还钉着自己的锚点。

**因此**,交付前"人工把 §6 那几步点一遍"这件事,从必须动作改为**可选**——真浏览器 lane 已经覆盖了绝大多数可自动化的验收点,人工点一遍主要用来兜住上面这两条 lane 证不到的部分,以及任何 lane 覆盖范围之外的现场观感问题。

### 6.7 分批拉取第一期:拉取待确认、试点与正式导出(main 基线包起;2026-11-11)

> 这一节写的是 main 基线包装上之后的样子。客户机现在跑的 R83 还没有这些。**试点现在还开不了**:要等开发侧最后一步(把沿用支持标记翻成 1,S6-9)合入、新包装上,而且 owner 逐表批准之后才行。下文凡是写「试点」的地方,都是到那时才生效。现场怎么装、怎么准备、怎么恢复、怎么回退,见 `runbook-stock-prep-batch-refresh-pilot-20261111.md`。

**什么是试点项目**:owner 逐个批准、由备料管理员在项目备料页「确认启用试点」开启的项目(第一期只开一两个;开启前就绪清单必须全过)。试点项目的每次拉取都要先和上一次写进表里的内容对一遍:发现「这一批里有沿用上一批的部件」「内容要改」这类需要人拿主意的情况,这次拉取**整次挂起**,一行都不写,等拉取人员处理。没有开启试点的项目,拉取照旧。

**「拉取待确认」页(左栏【工作】组最后一项,只给拉取人员档)**:

- 整次挂起的拉取在这里逐项列出新旧对照和需求依据;拉取人员可以确认沿用、确认内容变更计划、完成变更复核、暂不处理,或者结束沿用关系。处理完要**重新试算**。
- 上一次写入没有正常结束(进程没了、中途停止)时,项目显示「上次写入未完成」,页上出现**恢复卡片**:先在卡片上输入项目号,点「核对上次写入」(只读,不写任何东西;没输入项目号时这个按钮是灰的);核对能证明时再点「结束这次执行」,然后重新试算。表格证明不了写进了哪些行时,拉取人员不能结束,由平台管理员按手册处理。
- 每日定时拉取遇到这几种项目:整次挂起记「跳过」(`skipped_suspended`),变更待复核记「跳过」(`skipped_review_pending`),都不算失败;上次写入未完成记失败(`STOCK_PREP_REFRESH_RECOVERY_PENDING`),要有人去恢复。定时拉取自己从不恢复、也从不确认。

**正式导出的拦截(服务端拦,不只是藏按钮)**:

- 试点项目:有待确认、上次写入未完成、变更待复核,或者状态读不出来时,正式导出被拒;只有完整成功并核对过的结果才放行。导出期间表被写过(执行代次变了),也拒绝,不交付新旧混合的文件。试点表的多维表通用导出同时由服务端关闭(被拒时提示 `MULTITABLE_GRID_EXPORT_CLOSED`),其他表不受影响。
- **所有项目**:表正被一次拉取写入,或一次中断的写入还占着表时,正式导出被拒(`STOCK_PREP_EXPORT_BLOCKED`,原因 `lease_in_flight`)。等写入结束,或由拉取人员做一次能应用的试算清掉中断留下的占用,再导出。非试点项目的导出文件内容和审计与以前相同。

**沿用说明**:试点项目有沿用关系时,正式导出的最后多一列「沿用说明」,只填在沿用的那些行上,写明由哪个新父件沿用、父边用量和一个简短的关系编号;不伪造父件或路径。没有沿用关系的项目,导出的列和每一行都与以前相同。这一列的措辞是暂定的,要等客户回答「采购 / 仓库在这一行上需要读到什么」(Q4)之后定稿。

**哪些不算正式交接(必须如实告知)**:打印、复制选区、API 读取、自动化 webhook 外发,以及通过其他表的关联 / 查找 / 公式派生出来的值,第一期都**不拦**,它们**不是正式交接依据**。正式交接以正式导出为准。导出关闭是正式交接口径的控制,不是防数据外泄的控制。

**两张历史表(同一部件既有旧行又有新副本)**:第一期先只读普查、出计数;要不要修、保留哪一份、人工填写怎么处理,逐表问客户、逐表由 owner 批准。第一期上线**不宣称**已经修好这些表。

---

## 7. 已知问题与注意

| # | 问题 | 说明 |
|---|---|---|
| ① | HTTP 站点下载导出文件被 Chrome 标"未确认" | 站点若是 HTTP(非 HTTPS),浏览器会把导出的 xlsx 拦在下载栏并标"未确认",需点"保留"。演示/验收前先告知客户这个提示是正常的,或给部署主机配 HTTPS 以避免。 |
| ② | 旧模板建的表缺新字段 | 用旧模板(早期版本)建的沙箱备料表,遇到新版本模板新增字段时,`sandbox-target/ensure` 只解析已有字段、不补新增字段,会在写入子件行时报"未知字段"类错误。**用补字段脚本修**(`scripts/ops/stock-preparation-sandbox-add-missing-template-fields.cjs`,先不带 `--execute` 看计划,确认无误后再加 `--execute`),**不要手工建列**(手工建的列 id 与系统生成的稳定 id 不一致,会导致写入器仍然找不到字段)。 |
| ③ | `x-tenant-id` 请求头在无租户声明 token 下可定租户 | 部分早期 token 不带租户声明时,系统会用请求头 `x-tenant-id` 来判定租户身份,理论上存在跨租户泄漏风险。系统性修复正在推进中。**单租户内网部署下该风险可控**(部署内只有一个租户,请求头无论传什么都落在同一个租户),但仍建议客户环境按最小暴露原则配置(不对外网开放管理类接口),交付时应向客户说明这一状态,不隐瞒。 |
| ④ | 钉钉待办、宜搭推送、"通知下一步"接力链的通知投递本期不交付 | "通知下一步"按钮本身若配置了接力链(可选功能)可以推进"轮到谁"的状态,但钉钉待办、宜搭消息推送、以及接力链更完整的通知下一环功能均**不在本期交付范围**,客户若需要这类集成需另行排期。若不配置接力链,"通知下一步"按钮直接不出现,不影响拉取/填报/导出主线。 |
| ⑤ | **源预检对本客户 PLM 必然报 `bom_store_signals_conflict`(no-go),但不阻断拉取** | 客户 PLM 里有**两套** BOM 存储:`DN_PDM_BomDetailsInfo`(约 1319 行)与 `DN_PDM_DesignBom`(约 2570 行)。预检对每套只抽样 200 行,两边都抽满,因此"哪套行数更多"这一信号**无法判定**;虽然"权威"和"列形状"两个信号都指向 `BomDetailsInfo`,预检仍按设计拒绝下结论,以免用抽样上限制造出虚假的一致。**2026-09-04 在 222 上对客户测试库实测**:不声明、声明 `declaredBridge=order-module` 两种情况都是 `no-go` 且拦截码不变;声明 `design-bom` 反而多一条 `declared_bridge_contradicts_measurement`。**当前没有"声明 BOM 存储"的入口可以消掉这条拦截。** 处置:①**照常继续**——同一时间实测的试算(dry-run)返回 HTTP 200 正常工作,预检是建议性报告而非拉取的闸门;②我方选用 `BomDetailsInfo` 是有依据的:客户旧备料系统的 mapper 只用 `BomHeadInfo`/`BomDetailsInfo`、从不引用 `DesignBom`,客户自己给出的 SQL 走法也走这一套;③若客户希望预检转 `go`,需要产品侧增加"声明权威 BOM 存储"的入口或提高抽样上限,已记录为待办。 |
| ⑥ | **切换源绑定后必须写两次,否则"重新扫描待确认的事"会报"找不到源项目"** | 切源接口按"租户+工作区+动作"三元组存储,而**确认队列的对账**这一步不接受请求参数、只从登录身份推出工作区(为空)。若只从界面切源(界面会带工作区参数),对账读不到该绑定,会**回退到部署默认源**并对客户项目报 404「找不到源项目」——拉取明明正常,对账却说项目不存在。**2026-09-04 在 222 上实测复现并确认。** 处置:切源时**用带工作区参数与不带工作区参数各调用一次** `POST /api/integration/stock-preparation/source-binding`,使两个作用域一致;切完用同样两种方式各 `GET` 一次核对,`effectiveExternalSystemId` 必须都是新值。产品侧修复(让绑定解析与对账使用一致的作用域)已列入下一波。 |
| ⑦ | **缺件行在确认队列里可见但当期无法确认,唯一解法是补源数据** | BOM 明细引用的零件不在物料表(`PartLibraryInfo`)时,这些行判为 `missing_component` 并挂起;跑一次对账后,它们会作为 `pending` 条目出现在确认队列里(多行同因会折叠成一条)。**但当期无法在界面上确认掉**:服务端的确认接口目前只实现了"同一键重复展开"这一种冲突的处理动作,对缺件类一律拒绝(409)。**已知缺陷:界面仍会对这些行显示"我来定…"按钮和三个下拉选项,操作员选任何一个都会失败,且错误提示会误导其更换选项——换哪个都一样。** 正确处置:**不要在队列里反复尝试**,去源端补齐缺失的零件(或修正其 `OBJ_ID`),补好后再拉取一次并对账,系统会自动关闭这些旧的挂起条目。前端按冲突类型收窄可选项/禁用按钮,已列入下一波。 |
| ⑧ | 源绑定的读回受工作区作用域影响 | 切换源绑定后复核时,`GET /api/integration/stock-preparation/source-binding` 请**带上与写入时相同的 `workspaceId` 查询参数**。若写入与读回所带的工作区参数不一致,读回可能显示 `persistedBinding: null`、`origin: "deploy_default"`,看起来像"绑定没生效",实际已写入。以界面操作为准时两侧一致,不受影响。 |
| ⑨ | **多租户共用一张部署级拉取目标表时,`includePullTargets=1` 会枚举到其他租户 apply 写入的项目号** | 备料主表(`plm_stock_preparation_main`)没有租户列,行级作用域只有 `projectNo`。此前只能"拿一个已知项目号去确认它存在";开启并集扫描后(见 §6.3、§7.1「操作员项目目录的两个查询参数」),**拥有**该目标表的租户在 `includePullTargets=1` 下会枚举出这张共享表里全部 distinct 项目号——包括**其他租户 `apply` 写入的项目号**。**非拥有者租户零查询,不受影响**;staging 项目所有权证明(注册表 / 确定性哈希)与 staging 前缀 tripwire 均不变,读不到任何行内容,只是"项目号本身"的枚举面变宽。**222 是单租户部署,今天无实际影响。** 长期修法是"每租户一个目标表"——导出路由与 carry 路由同样需要这个修法,未排期。 |
| ⑩ | ~~**源预检对客户 PLM 返回 500 `SOURCE_PREFLIGHT_FAILED`(reason `SOURCE_PREFLIGHT_VALUES_FREE_SELF_CHECK_FAILED`)**~~(**r22 起已修**) | 2026-09-08 在 222 上,绑定切到客户 PLM(客户已补订单数据)后源预检 500。根因(r21 加了拒绝日志后定位):报告的 values-free 自检对"标识符类叶子"(表名 / 列名)的包含检查查错了边——按"行值是否为标识符"豁免,而不是按设计与注释写的"叶子值本身是否为本轮观测到的标识符"豁免;列名只要包含一个 ≥4 字符的采样行值(字典表标签里的 Code / Name / Type / Unit 这类词几乎必然出现)就整份报告被拒,且客户数据一变就随机触发。**修法(#5570,r22)**:标识符类叶子按叶子值豁免(列名本身就是报告明文里的 schema,不增加信息面),原有按行值的豁免保留;复现用例修前红、修后绿,三个变异体均被既有断言抓住。**r22 实测**:同一 PLM 源预检 200,`verdict: go`,blockers 空,pm2 无新的拒绝 warn。附带:r21 起路由会把自检拒绝的 path / kind / length / mask(按构造不含值,<5 字符只打 `**`)记到后端 warn 日志,以后再有同类问题可直接定位。 |

---

## 7.1 规模:能拉多少行

以下为代码与部署配置读出的确切数值,非估算。

> **试点项目不走大 BOM 分批(分批拉取第一期,main 基线包起)**:一个项目开启试点后,小车道试算撞到任何上限时直接被拒(`STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED`),**不会**转入大 BOM 分批;大 BOM 的每一条路由对它都答 `STOCK_PREP_PILOT_LARGE_LANE_REFUSED`,什么都不写。所以超过上限的项目不能做试点。下表"超过 `maxRows` 时"那一行只说非试点项目。

| 项 | 数值 | 性质 |
|---|---|---|
| 单次拉取展开上限 | **10000 行**(222 已于 2026-09-04 由 5000 上调) | 部署配置项 `INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON` 的 `maxRows`;代码默认值即 10000,无硬上限,可继续上调 |
| BOM 层数上限 | 20 层 | 同上,配置项 `maxDepth` |
| 单次拉取翻页上限 | 100 页 | **每次读表内部**的分页数,每次调用归零,不是总量;222 已显式写入配置 `maxPages:100` |
| 单次拉取总读次数上限 | **30000 次**(222 于 2026-09-05 写入) | 配置项 `maxReadCount`;**不设即无上限**——代码默认 undefined,预算检查直接跳过 |
| 单次拉取总耗时上限 | **600000 毫秒**(222 于 2026-09-05 写入) | 配置项 `maxElapsedMs`;同上,不设即无上限 |
| 单次拉取同时在途的 PLM 读 | **4 条**(R67 起的代码默认) | 动作配置 `readConcurrency`(与 `maxReadCount` 同一份 JSON);取值 1–8,**越界按边界执行而不是拒绝**(0→1、99→8),非数字按默认 4;**写 1 = R67 之前的逐条串行**。只改"同时发几条读",不改读什么、不改计划与 revision;见下方「读并发」 |
| Excel 导出上限 | 20000 行 | 代码常量 |
| 单次试算的**行级错误条目**上限 | **5000 条**(2026-09-06 起) | 代码常量 `ROW_ERROR_LIMIT`;可由动作配置 `rowErrorLimit` 覆盖,硬顶 20000(`ROW_ERROR_LIMIT_CEILING`),**写超过硬顶的值会被拒绝(422)而不是按硬顶执行**。此旋钮**仅对前台交互式试算通道生效**,大 BOM 后台展开通道恒用默认 5000 |
| 超过 `maxRows` 时 | **不报错、不截断**,转入"大 BOM 分批"路径(**试点项目除外**,见表上方说明) | 界面有专门面板;后端按每批 100–1000 行写入 |

**读并发(R67 起)**:试算 / 应用 / 内部持久化在展开 BOM 时,会按展开顺序提前读取后面要读的节点(子件、BOM 头、明细),最多 `readConcurrency` 条同时在途(默认 4)。展开结果、证据(evidence)、试算 revision 与逐条串行时**逐字节相同**——提前读到的结果仍按原顺序被消费。大 BOM **后台**展开作业不受影响,仍逐条串行。

- **读次数的两个口径**:证据 / 审计里的 `readCount`(`evidence.expansion.readCount`)是**展开实际消费**的查询条数(与逐条串行时相同);试算响应里 `plmReadPhase.queriesIssued` 才是 **PLM 实际收到**的查询条数。正常完成时两者相等;提前中止时后者可能更大(见下)。
- **客户 PLM 侧的变化**:同一次试算会同时占用最多 `readConcurrency` 条查询 / 连接(原来恒为 1 条)。数据源连接池上限是数据源自身的 `poolConfig.max`(未设为 20),它须 ≥ `readConcurrency` + 同时在用这条数据源的其它请求数;不够时多出的读在连接池里排队,排队超过取连接超时(30 秒:mssql 10 不设、连接池库 tarn 的默认值)的那条读失败,整次试算判为 `read_failed`,causeClass 为驱动给出的超时类名(tarn 的取连接超时没有设置类名,实际显示为通用的 `Error`)。
- **提前中止的代价**:遇到循环、超上限、读失败而提前结束时,可能已经多发了一些最终没用上的读——单页读最多 16 × N 条(N = `readConcurrency`,默认 64 条);多页读会读完已开始那条读的剩余页,上限 16 × N + N × (`maxPages` − 1)。失败 / 中止的试算**不等待**仍在途的提前读:错误一确定就返回;那几条读在后台跑完后被丢弃(最长占用连接到单次读超时为止),返回之后不会再向 PLM 发任何新的查询(包括多页读的下一页)。
- **行自检(所有宽度,包括 1)**:每次读回来的行必须满足这次读自己的等值条件(列名取自读计划的配置)。比较规则:按大小写不敏感、去尾空格比较,数值形态按数值比较('0010' = 10);不做全半角 / Unicode 折叠。有一行不满足,即视为传输串线(一次读拿到了另一次读的结果),整次试算判失败,错误码 `read_row_mismatch`(`canApply: false`,不发令牌,应用拒绝,不写任何行)。数据源**声明**未过滤(`filtersApplied: false`,桥接只读源可以合法地返回整表)的读,改为按同一规则在本地过滤后再使用:整表返回仍然合法,串线拿到的别的件的行会被滤掉,不会被悄悄展开成这个件的子件。
- **怎么核对**:试算响应在 `evidence` 旁边新增 `plmReadPhase`(五个整数,不含任何业务值):`readConcurrency`(本次宽度)、`maxReadsInFlight`(实际最多同时在途)、`queriesIssued`(PLM 实际收到的查询数)、`queriesNotConsumed`(其中没用上的,正常完成时为 0)、`wallMs`(读阶段耗时,毫秒)——下次现场报告可直接对比。

**行级错误条目封顶(2026-09-06 起)**:一个源数据很差的项目(零件库整块缺、数量列写成文字)以前会按 BOM 位置数一条一条累计行级错误,数万条撑爆响应、revision 哈希与确认账本。现在数组封到 5000 条,**但计数不封顶**:试算结果的 `summary` / evidence 会给出 `rowErrorsTotal`(真实总数)、`rowErrorsTruncated: true` 与按类型的真实计数,`errorTypes` 也照样列出"每一条都被丢掉"的那种类型;`missing_child_bom` 这类硬阻断类型即便条目全被丢掉,也照样挡住写入(fail-closed)。**5000 条以内的项目一切照旧**——条目内容与顺序、试算 revision、evidence、待确认项身份全部字节级不变,没有任何在飞的试算令牌或待确认项受影响。**只有真的超过 5000 条的项目**,其试算 revision 会变:在飞的 `dryRunToken` 会 409 MISMATCH、已发起的人工确认会 SUPERSEDED 重开,重跑一次试算即可。这可以接受——这类项目在封顶之前本来就跑不出可用结果。

超限项目在界面上还有两点要知道:**一、缺件清单的"共 N 处引用"报的是真实探测总数**(不是保留下来的条目数),所以它永远 ≥ "缺件 N 种";**二、超限项目的 BOM 快照同步会标成"部分完成"(partial)而不是"成功"**,因为被丢弃的条目里可能有"父件有 BOM 头但没有明细"这类缺陷,系统宁可如实说这份快照可能短缺,也不谎报完整。两者都是有意的保守取值。

**必须如实告知的一点(2026-09-06 更新为实测结论,不再是"未实测")**:上限以内走的是本说明 §6 描述、且已实测验证的那条路径。**超过上限后的"大 BOM 分批"路径,2026-09-05 在 222 上首次实测走不通;修复(#5501)落地并升级到 r11 后,2026-09-06 用同一个 13151 行合成项目复测,走通了完整链路(试算 → 后台展开 → 规划 → 分批写入)。**

- **首次实测(2026-09-05,修复前)**:试算返回 `large_bom_bounded`(`rowsExpanded=10000`、`readCount=20502`、`errorTypes=[max_rows_exceeded]`)→ 创建后台展开作业 → run 返回 `status=failed`、`errorTypes=[max_rows_exceeded]`、`authoritative=false`,`budgets={maxRows:10000, maxPages:100, maxReadCount:30000, maxElapsedMs:600000, maxDepth:20, maxArtifactChunks:1}` → plan 必然 422 `LARGE_BOM_ARTIFACT_NOT_AUTHORITATIVE`。
- **根因**:后台展开作业当时复用了交互试算的**同一套上限**。进入这条路径的唯一方式就是超过交互上限,后台再撞同一个数字,于是任何大到需要这条路径的项目都必然在这条路径里失败——按构造不可能成功。
- **修法**(#5501):后台展开作业改用自己的一套独立上限,交互试算行为**不变**。
- **复测通过(2026-09-06,r11,合成 13151 行项目)**:交互试算 `large_bom_bounded`(10000 行封顶,`readCount=20502`,`canApply=false`)→ 后台展开作业 `completed`(`rowsExpanded=13151`、`readCount=26959`、`frontierRemaining=0`,预算 `maxRows=200000`/`maxPages=1000`/`maxReadCount=600000`/`maxElapsedMs=3600000`,`errorTypes` 为空)→ 规划 `valid`(`add=13151`、`existingRows=0`、`manual_confirm=0`)→ 分批写入作业 `succeeded`:132 批 × 100,`created=13151`、`failed=0`,`hitGuardLimit=false`。用时:试算 6.7s、展开 8.5s、规划 2.3s、写入循环 453.6s(≈3.4s/批,主要是 HTTP 往返 + 每批落库),驱动脚本总耗时 472.8s。
- **唯一的坑,必须提前check**:动作配置里的 `projectSubtree` 块(§3.1)是**为客户 PLM 的列名写的**(`pathInfo.parentIdField=Parent_OBJ_ID`、`bomHead.pathIdField=path_id`)。如果切到的源(例如验证用的合成源)**没有这两列**,订单展开完成后一进入子树阶段,第一次读 `bomHead` 就会 SQL 报错,整份后台作业判 `status=failed`、`errorTypes=[read_failed]`(**不是规模类错误**),`authoritative=false`,plan 同样 422——现象和"规模超限"很像,但根因完全不同,不能按 §7.1 的预算表去调。2026-09-05 首次实测大 BOM 时就踩了这个坑(合成源当时缺这两列),交互试算的 10000 行上限在进入子树阶段之前就已经 `large_bom_bounded` 早退,所以这个坑此前从未暴露。**接手排查时先看是不是切换到了缺这两列的源**,不要先怀疑预算配置。222 上当时是手工 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 补的这两列;永久修法是合成 PLM 生成器本身补齐这两列(PR #5508,截至 2026-09-06 04:30 为 ready 状态,rebase 后 pin 已重算完,等 CI,head `54f10f8c1`),合入后新生成的合成源不会再缺这两列。
- **诊断缺口(#5507,截至 2026-09-06 04:30 为 ready 状态,复核判定可合,等 CI 自动合,head `f15d774a9`)**:此前作业证据把 `readDiagnostics` 砍成布尔值、失败对象与错误码不落库也不打日志,任何 `read_failed` 都无法事后诊断,只能翻 PG 服务端日志(见新增的"运维排障"一节)。#5507 合入后,`GET` 作业记录会带上 `evidence.readFailures` / `errorDetails`(至多 20 条,**只含对象名、错误码、原因类**,永不含原始 `message`,保持 values-free)。

**写入慢在哪里(2026-09-06 实测)与一个默认关闭的加速开关**:上面那条 453.6s 的写入循环,2026-09-06 在 222 上用同一个 13151 行合成项目重测并逐项拆开了:整段几乎全在服务端(回环下客户端调度只占 2.11ms/chunk),**每写一行服务端花 47.07ms**;`pg_stat_user_tables` 差分显示每建一行,表元数据被重复读取 `meta_fields` ≈2 次全表顺扫、权限注册表 ≈2 次全表顺扫、`meta_sheets` ≈3 次索引查——同一张表、同一个 sheetId,一行读一遍。新增开关 **`MULTITABLE_ENABLE_REQUEST_METADATA_CACHE`(默认关闭)**:打开后,**同一次分批写入请求(一个 chunk)内**这些表元数据只加载一次,行为、返回体、审计证据、失败语义(一批里坏 1 行仍写进其余行)全部不变。**默认关闭是有意的**——一批的多行不在同一个事务里,理论上有人在一批写到一半时改表结构,那么这一批余下的行会按本批开头看到的快照走(下一批会重新读)。具体会漏看的有:**加/删字段**(删掉的那一列,余下的行仍会往库里写这一列的值,页面和导出都看不见,但数据留在库里;新加的那一列,余下的行不填)、**改字段类型或选项**(余下的行按旧规则写)、**把这张表删掉**(备料表是软删,余下的行会继续写进这张刚删掉的表,而不是报错)。这些在正常运行中都不会发生——改表结构和写入不会同时做——但既然证不出"不可能",就不默认打开。另外程序内部还有一道 **120 秒的硬上限**:一批写超过 120 秒,这个加速会自动失效、退回逐行读取(只是变慢,结果不变),不需要人工干预。**开启方式**:在 `app.env` 里加 `MULTITABLE_ENABLE_REQUEST_METADATA_CACHE=true` 后重启后端;**回滚方式**:不需要回退版本,但**不要只删这一行**(只删不可靠,见下文「关闭 memo 开关时的正确步骤」):先把这一行改成 `MULTITABLE_ENABLE_REQUEST_METADATA_CACHE=false`(读取方去空格、不分大小写后只认 `true`,`packages/core-backend/src/multitable/request-metadata-cache.ts:133-134`,基线 89617a418;`false` 就是关),按下文的写法重载 env 再重启;核对 `pm2 env 0` 里这个键是 `false`;然后再删这一行。**怎么确认这台机器开没开**:程序不打这条日志,开关本身也不改任何返回体或审计证据,所以唯一的核对是看后端进程实际读到的值(`pm2 env 0` 里这个键);只看 `app.env` 里有没有这一行不够(见下文)。

**性能事实与开关(2026-09-07 更新:主因已定位并修复,r16 起生效)**:2026-09-04~06 的追加测试发现一个和直觉相反的现象——每写一行的服务端耗时不是固定的,会随目标表里已经写入的行数增长而变慢:同一台机器上,目标表从约 1.3 万行涨到约 4 万行的过程中,每行耗时从约 47ms 一路涨到 80ms 以上;这个现象开着上面这个 memo 开关、不开都会发生,经对照测试确认与 memo 开关本身无关。**根因已定位并修复**:真正原因出在写入前"这一行是否已经存在"的查重步骤——此前是逐行对整表做一次扫描,目标表越大、这一步要过一遍的既有行就越多,耗时随之线性增长;修复后改成每一批(chunk)只查一次、一次性覆盖整批要查的键,不再逐行整表扫描。**验收数字(2026-09-07,同一台机器,目标表写到约 5.3 万行时实测)**:每行服务端耗时约 **22ms**(修复前,按同等规模的增长趋势推算约 101ms/行);一次性写入 13151 行的整批总耗时约 **6 分钟**。**改的是耗时,不是正确性**:不管下面这个新开关开着还是关着,写入结果(哪些行建成功、字段值、审计证据)完全一样,变化的只是每行花多少毫秒。

新增开关 **`MULTITABLE_STOCK_PREP_BATCH_KEY_LOOKUP`(默认开)**:

- **关闭方法**:在 `app.env` 里把这一项设为 `false`/`0`/`off`/`no` 中任一值,重启后端。**关闭只是让查重退回逐行模式、变慢,不影响写入结果的正确性**——正常情况下不需要关闭,只在需要排查对比时临时用。
- **自动回落(不需要人工干预)**:以下情形系统会对当次那一批自动退回逐行查重,效果与逐行完全一致:宿主环境不支持批量查询能力、单批要查的键数超过 1000、批量查询结果撞到上限、键值不是字符串、写入落库后发生异常。
- **怎么核对这台机器批量查重是否真的生效**:对一次导入,比较导入前后 `pg_stat_user_indexes` 里 `idx_meta_records_sheet_id_id` 索引的 `idx_scan` 增量——生效时这个增量约等于本次写入分了多少批(chunk 数);若未生效或已回落逐行,增量会约等于写入的总行数,两者数量级差异很大,一眼能看出来。

**与 memo 开关并列**:上一段的 `MULTITABLE_ENABLE_REQUEST_METADATA_CACHE`(表元数据 memo)**仍然默认关闭**,与这里的批量查重开关各自独立、互不依赖。批量查重开关默认开、一般不需要客户操心;memo 开关是否要打开,取决于上一段说明的省下来的收益与并发窗口代价,目前判断收益有限,建议维持默认关闭。**关闭 memo 开关时的正确步骤(重要)**:实测发现"只删掉 `app.env` 里那一行再重启"**不可靠**——`pm2 restart --update-env` 只会把重启时当前环境里存在的变量合并进去,并**不会**因为某个变量从 `app.env` 里被删掉就把它从已经在跑的进程里清掉,进程可能仍带着旧值继续运行。正确做法分两步:①先把这一行**显式**改成 `MULTITABLE_ENABLE_REQUEST_METADATA_CACHE=false` 并重启一次;②确认已经生效后,再把这一行从 `app.env` 里删掉(删不删这一行不影响关闭状态,只是让配置文件保持干净)。**怎么确认现在到底开没开(两个开关通用做法)**:不要只看 `app.env` 里有没有这一行,要看后端进程实际读到的值——查一下 pm2 里该进程当前的环境变量,核对对应键的值,那才是真正生效的状态(批量查重开关另有上面那条更直接的 `idx_scan` 核对法)。

### 后台上限:缺省推导公式与 222 现行值

不写配置时,**后台上限 = 交互上限 × 倍数,再钳到代码硬顶**:

| 键 | 倍数 | 硬顶 | 222 现行交互值 | 推导出的后台值 |
|---|---|---|---|---|
| `maxRows` | ×20 | 1000000 | 10000 | **200000** |
| `maxPages` | ×10 | 100000 | 100 | **1000** |
| `maxReadCount` | ×20 | 5000000 | 30000 | **600000** |
| `maxElapsedMs` | ×6 | 21600000(6 小时) | 600000 | **3600000**(1 小时) |

`maxRows`/`maxPages` 交互侧不写时按代码默认(10000/100)作基数;`maxReadCount`/`maxElapsedMs` 交互侧不写即**无上限**,后台继承这一点(作业记录里显示为 `null`,不是 0),要设界就写进下面的 `largeBom` 块。`pageLimit`/`maxDepth` 后台仍用交互值——页大小与 BOM 树深度不是规模预算。

需要另行指定时,在动作配置里加可选的 `largeBom` 块(仅这四个键,值必须是正整数,超硬顶直接拒绝配置):

```json
{ "largeBom": { "maxRows": 200000, "maxPages": 1000, "maxReadCount": 600000, "maxElapsedMs": 3600000 } }
```

> **注意**:`largeBom` 里的值**允许低于**交互值——那会让后台比试算**更严**(试算能出 10000 行,后台却只让出 5000 行,于是这条路径照样失败)。这是允许的配置,但请知情:除非有意为之,`largeBom` 的每个值都应当 ≥ 对应的交互值。

### 怎么核对配置真的生效

`largeBom` 块**只影响后台展开作业**,交互试算的证据里看不到它——所以不能靠试算来核对。正确做法:对一个会超上限的项目**创建并运行一次后台展开作业**,然后看作业记录的 `budgets`,四个键 `maxRows`/`maxPages`/`maxReadCount`/`maxElapsedMs` 是否等于上表(或你写的显式值)。作业 run 之后返回体里就有 `budgets`,`GET .../large-bom/expansion-jobs/{jobId}` 也能读到;`budgets` 在作业**开始读源之前**就写好,所以即使这次 run 失败,它显示的也是本次真正生效的那组数字。

若客户单个项目展开后可能超过 10000 行,请在正式使用前告知我方,由我方按上述配置先行验证该路径,或据实际规模继续上调 `maxRows`。

调整方法(需重启后端,约一分钟):改 `dockerpp.env` 中该 JSON 的对应键(`maxRows`/`maxReadCount`/`maxElapsedMs`),然后重启。**注意 `pm2 restart --update-env` 不会重读 `app.env`**,它只把当前 shell 的环境合并进去;直接 restart 进程仍带旧值(2026-09-05 实测踩坑)。正确做法是在**同一个 PowerShell 进程**里先装载再重启:

```powershell
Get-Content 'C:\metasheet\dockerpp.env' | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' } | ForEach-Object {
  $kv = $_ -split '=', 2; [System.Environment]::SetEnvironmentVariable($kv[0], $kv[1], 'Process')
}
pm2 restart metasheet-backend --update-env
```

生效核对:`pm2 env 0` 里该 JSON 已含新值;再任跑一次试算,响应 `evidence.expansion.summary` 的 `maxRows`/`maxReadCount`/`maxElapsedMs` 即为当前生效值(未设的键不会出现)。

**新装部署请一开始就把这三个预算键写进配置**:不写等于对 PLM 的总读次数与总耗时没有任何刹车,唯一止损是 `maxRows`。

### 操作员项目目录的两个查询参数(#5540)

`GET /api/integration/stock-preparation/operator/projects` 新增两个**查询参数**——**这不是运维开关,是接口调用方(前端)在请求 URL 上显式传的东西,不写进 `app.env`、不需要重启**,后端按参数值即时生效:

- **`includePullTargets=1`**:只有严格等于字符串 `"1"`(`true`/`yes`/`0`/空字符串都不算开)才会把"拉取目标表里出现过的项目号"并入目录返回,顶层追加 `pullTargetReady`、`directoryMayBeIncomplete`、`pullTargetScanCapped`、`lastExportAt`、`lastExportAtMayBeIncomplete`,行内追加 `sources`(该项目号是 `['mvp']` / `['pull_target']` / 两者都有)、`lastChangedFromPlmAt`、`lastChangedFromPlmBounded`。
- **`includePendingCounts=1`**:只有传这个值才返回顶层键 `pendingCountsByProjectNo`(每个项目号的待确认计数)。
- **两者相互独立**:可以单独带一个、都不带、或都带,互不牵连——带了 `includePendingCounts` 不会顺带把并集扫描一起打开,反之亦然。
- **不带任何参数时,响应与审计 `detail` 与升级前(main)逐键相同,绑定表零查询、审计窗口零调用**——首页/看板挂载时若不传这两个参数,这套能力对原有调用方是**零成本**的。项目备料页(`StockPreparationProjectBoardView.vue`)mount 时刻意不传这两个参数,保持零成本。
- **前端首页只带 `includePullTargets=1`;`includePendingCounts` 目前无前端消费方,保留为接口能力**——首页卡片的待确认计数用的是目录行内本来就有的 `pendingDecisionCount`,不需要再拿 `includePendingCounts=1` 换一份顶层 `pendingCountsByProjectNo`。这个查询参数在后端仍然有效、可被其它调用方按需使用,只是当前 web 端没有任何页面传它。

**扫描上限**:`includePullTargets=1` 时的并集扫描受分页上限约束(页数 × 每页,与导出共用同一组代码常量,当前为 100 页 × 500 行 = 5 万行,数字以代码常量 `PULL_TARGET_MAX_PAGES`/`PULL_TARGET_PAGE_LIMIT` 为准)。命中该上限后,`directoryMayBeIncomplete=true` 且新增顶层键 **`pullTargetScanCapped=true`**,前端据此提示"目录可能不全,请直接输入项目号"而不是让人反复重试。`pullTargetScanCapped`(表太大被截断)、`pullTargetReady=false`(这次读挂了)、"合并撞总行数上限"是三种可区分的情形,响应里不共用同一对布尔,不会说反。

---

## 8. 回退

**优先(代码/插件级,覆盖绝大多数失败——构建坏、健康检查不过、文件丢失)**:升级脚本失败时会**自动**逐路径打印精确恢复命令,照抄执行即可:

```powershell
Remove-Item -LiteralPath <live-path> -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -LiteralPath (Join-Path $BACKUP_PATH <rel-path>) -Destination <live-path> -Recurse -Force
pm2 restart metasheet-backend --update-env
```

**迁移可以留着不回滚**:本期迁移都是纯新增(建表、放宽某条 CHECK 约束的取值清单),单事务、失败即整体回滚,不残留半迁移状态,旧构建照常跑——代码级回滚**不需要动数据库**。

**分批拉取第一期(main 基线包)之后的回退另有停止条件**:上面的"迁移可以留着不回滚"仍然成立,但回到旧包之前要先跑停止条件查询,全为 0 才能回;第一个试点开启并拉过一次之后,就不能再回到 R83 这一类旧包。做法与查询见 `runbook-stock-prep-batch-refresh-pilot-20261111.md` §7。

**顺手清理的配置**:`STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS` 这份 env 允许清单**没有过期机制**,回退或窗口结束后需要人工清理;接力链回退也是去掉对应的 env 路径键。**清理和关掉都不能只删行再重启**:启动脚本只把 `app.env` 里写着的键装进进程(`scripts/ops/attendance-onprem-start-pm2.ps1:51-71`),常规路径是 `pm2 restart … --update-env`(`:378`),从文件里删掉的键会留在运行中的进程里(本指南 :717 的实测)。所以要按这个顺序做:先把这两个键改成"空"——只写 `KEY=` 不行:Windows PowerShell 5.1 下启动脚本的 `Set-Item Env:KEY ''` 不会建这个变量,效果等于删行(开发机 PS 5.1 实测,`r61-release-checklist-draft-20260928.md:407`)。要写成英文双引号包一个空格 `KEY=" "`:启动脚本会去掉两边的引号、留下一个空格(`scripts/ops/attendance-onprem-start-pm2.ps1:57-71`),读取方去空格后就当没配。必须用启动脚本重启,不要用 §7.1 那种手工把 `app.env` 装进当前 shell 的写法(它不去引号)。这一整套在现场没有从头到尾试过:重启后 `pm2 env <后端 id>` 里这个键如果还是旧值,就停下报 owner,不要改用 `pm2 delete`(首次启动在 PS 5.1 下会失败,见 R-91 [52] (c))。要整体关掉沙箱写入,同时把 `STOCK_PREP_SANDBOX_MODE` 改成 `false`(它只认精确的 `true`,`plugins/plugin-integration-core/lib/stock-preparation-table-actions.cjs:3193`;这一项不是空值,PS 5.1 下照常生效)。读取方:接力链路径去空格后为空就当没配(`packages/core-backend/src/plugin-runtime-config.ts:72`),允许清单去空格并丢掉空项(`stock-preparation-table-actions.cjs:3196-3199`)。再用 `attendance-onprem-start-pm2.ps1` 重启,用 `pm2 env <后端 id>` 核对这几个键已是空格或 `false`;接力链再用**配置时那个绑定本租户的令牌**请求一次 `GET /api/integration/stock-preparation/handoff?projectNo=<项目号>`,应返回 `configured:false`(换了租户也会答 `configured:false`,所以要用同一个令牌)。都对了,最后才从 `app.env` 里删掉这几行。

**每日自动备份(常规运维,不同于上面升级前的一次性手工备份)**:222 上已注册 Windows 计划任务 `metasheet-daily-pg-dump`(以 `SYSTEM` 身份运行,每日 03:30 触发,脚本 `C:\metasheet\secrets\daily-pg-dump.ps1`,所在目录 ACL 仅 `Administrators`/`SYSTEM` 可读),执行 `pg_dump -Fc` 把整库导出到 `C:\metasheet\output\backups\daily\metasheet-<时间戳>.dump`,保留最近 14 天(超过的自动清理),日志写 `daily-pg-dump.log`。首次运行已验证成功。恢复方法与下面「最后手段」相同,把路径换成要恢复的那个 `.dump` 文件:

```powershell
pg_restore --clean --if-exists -d $env:DATABASE_URL "C:\metasheet\output\backups\daily\metasheet-<时间戳>.dump"
```

同样只在确认要接受"备份时间点之后所有模块的新数据被抹掉"这个代价时才用,必须先经 owner/客户方确认。

**最后手段(数据库级,慎用)**:只在"迁移本身跑成功了,但之后发现数据被破坏"这种场景使用,**必须先经 owner/客户方确认**——若该部署上同时运行其他业务模块(如考勤、审批),`pg_restore --clean` 类操作会把备份时间点之后**所有模块**的新数据一并抹掉:

```powershell
pg_restore --clean --if-exists -d $env:DATABASE_URL "$backupDir\pre-upgrade-db.dump"
```

---

## 9. 运维排障

**对账/确认的审计行带项目号,可按项目反查是谁动过。** 备料审计表 `integration_stock_prep_audit` 的 `project_id` 列一直可空,多数操作本来就填:导出 Excel、通知下一步,以及物料匹配/单位/异常那一族(`mapping_candidates_sync` / `mapping_confirm` / `mapping_retire` / `unit_confirm` / `unit_retire` / `generation_run` / `exception_resolve` / `exception_bulk_resolve`)。**过去空着的是确认队列上的那两条**:对账与确认——恰好是会改动别人待确认行的两个动作。现在两条也填上了:**对账**(`generation_run` / `confirmation_reconcile_requested`)取调用方请求里带的项目号,**确认**(`exception_resolve` / `confirmation_decision_requested`)由 `decisionId` 反查账本行拿到。于是"某个项目的待确认队列被谁、在什么时候动过"可以直接按项目号查:

```sql
SELECT created_at, action, mode, actor, subject_id
FROM integration_stock_prep_audit
WHERE tenant_id = '<租户 id>' AND project_id = '<项目号>'
ORDER BY created_at DESC;
```

审计行**本身仍然是 values-free 的**:只有项目号、操作人、动作/模式枚举与计数,永远不含物料名、数量、填写的值或备注。

`project_id` 为 NULL 的正常情形有四种,都不是故障:

1. **"项目备料页"与"我的项目目录"两条读路由刻意不填**(`project_board_read` / `project_directory_read`,理由见迁移 086 的注释:那条读的命中/未命中若带上项目号,审计表本身就成了"这个项目号存不存在"的探测器)。
2. **选源(`source_binding_set`)不填**——这是一条**写**,但它改的是"这个动作连哪个外部系统",不是某个项目的事。**所以"谁改过源"按项目号是查不到的**,要按 `action = 'source_binding_set'` 直接查。
3. 确认请求的 `decisionId` 在账本里**找不到唯一一行**(不存在、或重复),或者找到了但那一行的"项目号"格是空的、或填的不像一个项目号(超过 64 字符、或含换行等控制字符——那格在多维表里是可以被人手输的),该列留空,请求本身照原样继续(该报的 404/409 照报)。
4. 确认时那次**反查账本本身失败**(多维表不可用等)时,也留空,请求照原样继续。这一种最容易被误判成"没人动过"——同一时刻多维表侧应该有别的报错,交叉看一眼即可。

还有一个口径提醒:上面那一族物料匹配/单位/异常的动作,项目号来自请求里的 `projectId` 字段(快照批次口径);对账/确认/导出/通知下一步来自备料动作参数里的 `projectNo`。客户口径下两者都是"项目号",但由不同请求字段送来——按项目号查不到时,先确认查的是哪条线,而不是先怀疑没记录。

**9.1 PG 服务端日志:位置与编码**

222 的 PostgreSQL 17 服务端日志在 `C:\Program Files\PostgreSQL\17\data\log\`。**应用连接用的数据库账号没有 `SHOW data_directory` 权限**(不是应用账号该有的权限),这个路径要靠运维直接在机器上确认,不能指望从应用侧的连接查出来。

日志文件在中文 locale 下是 **GBK 编码**,直接用 `Get-Content` 按默认编码读会出现乱码,正确做法:

```powershell
[IO.File]::ReadAllLines('C:\Program Files\PostgreSQL\17\data\log\<当天日志文件名>', [Text.Encoding]::GetEncoding(936))
```

排查任何"作业莫名其妙失败""SQL 报错但接口只给了一个笼统错误码"的场景,先按上面的方法把当天日志翻出来,搜时间戳附近的条目——2026-09-06 W3c 复测时,后台展开作业失败的真正原因(合成源缺 `path_id`/`Parent_OBJ_ID` 两列,见 §7.1)就是靠这条日志里一条"字段 \"path_id\" 不存在"的中文报错定位的,应用层的作业记录当时只给了一个 `read_failed` 的类型码。

大 BOM 后台展开作业进入 `failed` 时,现在还会在 pm2 日志里打一条 values-free 的 `warn`(payload 固定含 jobId/actionId/tenantId/workspaceId/status/errorTypes/scaleErrorTypes,readFailuresTotal 与至多 20 条的 readFailures〔仅 object/errorCode〕、errorDetails〔仅 type/object/causeClass〕视该次失败是否留有对应证据而定是否出现,不含 message/cursor/行值/principal)。排查时可以先看 pm2 日志定位是哪张表、哪个错误码,但报错原文(如上面 `path_id` 那条中文报错)这条 warn 不带 message,仍要去 PG 服务端日志翻。

**9.2 `audit_logs` 按月分区:自愈在中文 locale 下会失效**

`audit_logs` 表按月分区(`audit_logs_YYYY_MM`),数据库里有一个 `create_audit_partition()` 函数负责建**下个月**的分区,应用代码里还有一段自愈逻辑(`AuditRepository.ensureCurrentMonthPartition`)——写入时如果撞上"当月分区不存在",会自动尝试建当月分区再重试一次。

**这个自愈逻辑在中文 locale 的部署上从未真正触发过**:它靠一段英文正则(`/no partition of relation "audit_logs" found/i`)匹配 PostgreSQL 抛出的错误信息来判断"是不是缺分区这个原因",但中文 locale 下 PostgreSQL 返回的是中文报错文案,英文正则永远不命中,于是每一条本该触发自愈的写入都直接失败退出,不会自动建分区。**产品修复 PR #5506 已合入 main**(`66d40c2fb`,2026-09-06 04:20):改成按 PostgreSQL 的 SQLSTATE(`23514`)识别"缺分区"这类错误,不再依赖报错文案的语言,中英文正则作为兜底(9 例测试绿)。

另外,`create_audit_partition()` 这个函数**目前没有任何调用者**——不在应用启动流程里,也没有接到每日调度上,纯手工才会被执行到;是否要把它接到启动检查或每日调度,记入 `48h-autonomous-run-record-20260906.md` 的待拍板清单。

**手工补分区的 SQL**(在自愈没接好、或需要提前把未来月份的分区建出来时用,`FOR VALUES FROM`/`TO` 按需改成对应月份的第一天):

```sql
CREATE TABLE IF NOT EXISTS audit_logs_2026_09 PARTITION OF audit_logs FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
CREATE TABLE IF NOT EXISTS audit_logs_2026_10 PARTITION OF audit_logs FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
```

**已在 222 上实证有效**(2026-09-06):手工建好 2026_09/2026_10 两个分区后,重跑一次会写 `audit_logs` 的操作(两次 RBAC 授权 + 命名空间准入),`audit_logs_2026_09` 从 0 行变成 3 行,PG 服务端日志从此再没有新的 `audit_logs` 相关报错;补分区之前的两个时间点(当天 03:06:59 / 03:18:10)各有 3 条报错,与同一类授权写入一一对应。

**运维建议**:即使 #5506 已合入,自愈依然是"撞上缺分区错误后才建",不是提前预建;建议**每月检查一次下一个月的分区是否已存在**(`SELECT to_regclass('audit_logs_<下月 YYYY_MM>')` 不为空即已存在),提前手工建好,不要等到写入失败才发现——这仍是唯一的保险手段。

**后续修复(feat/audit-partition-ensure-schedule)**:上面"没有任何调用者"的待拍板项已给出一个小而可回滚的选项——`AuditRepository` 新增 `ensurePartitionsForCurrentAndNextMonth()`,一次事务内建**当月与下月**两个分区(与 `ensureCurrentMonthPartition` 同一套 `pg_advisory_xact_lock` + `to_regclass` + `CREATE TABLE IF NOT EXISTS ... PARTITION OF` 写法,月份由数据库端 `CURRENT_DATE` 计算,避免应用与库时区不一致),失败只记一条 `logger.warn`(不含连接串)、返回 `false`,绝不让应用启动失败。是否在启动时调用受环境变量 `AUDIT_LOG_PARTITION_ENSURE` 门控,三个取值:
- `off`(**默认**):零调用,行为与今天完全一致;
- `startup`:进程启动时确保一次;
- `daily`:启动时确保一次,此后每 24 小时再确保一次(`setInterval` 已 `unref()`,不会阻止进程退出)。

**222 建议开 `daily`**——本节记录的这次丢分区就是"只在写失败那一刻才自愈、且只建当月"造成的,`daily` 能在月份滚动前就把下个月的分区提前建好,不再依赖手工 `SELECT to_regclass(...)` 巡检。**回滚**:先把 `AUDIT_LOG_PARTITION_ENSURE` 改回 `off`(除 `startup`、`daily` 以外的任何值都是关,`packages/core-backend/src/audit/audit-partition-schedule.ts:9-13`),用 `attendance-onprem-start-pm2.ps1` 重启,用 `pm2 env <后端 id>` 核对进程里已是 `off`,再删掉这一行,即可完全恢复到 #5506 之前的行为,不需要回滚代码。不要只删行再重启:删掉的键会留在运行中的进程里(本指南 :717 的实测)。

---

**网页白屏(空白页)但 `/api/health` 与接口都正常(2026-09-07 新增)**:几乎一定是前端包的资源路径前缀错了——`index.html` 里的 `src` 不以 `/assets/` 开头,nginx 把 JS 请求回落成首页。在服务器上 `curl -s http://127.0.0.1/` 看 `src` 前缀;若不是 `/assets/`,换用资源前缀正确的包重新就地升级(2026-09-07 的 r16b 起已修),再让浏览器 Ctrl+F5。这不是后端故障,不要重启数据库或回滚迁移。详见 §2.1「升级后必查:前端 smoke」。

## 待核对条目汇总

初稿标了 4 条,2026-09-04 晚复核后只剩 1 条:

1. **§2.2 全新安装:零起点数据库迁移与服务启动 —— 已实测通过(2026-09-07 结论)** —— 2026-09-06 已在 222 隔离目录用 `multitable-onprem-apply-package.ps1` 实跑,解包/派生 env/依赖冻结安装均通过;当时迁移卡在"数据库不存在"(建库需要 `CREATEDB` 或超级用户权限,本次不经手数据库口令),服务启动(pm2)未验证。**2026-09-07 18:18–18:24 借 222 清库重建补验**:库和 `public` 模式所有者已是应用角色时,迁移(398 条从零全部成功)与服务启动(pm2 health 200)全部通过,不需要 DBA 参与;**唯一仍需 DBA 的步骤是建库本身**。交付前若客户是全新装机,只需 DBA 建好库并授权给应用角色,§2.2 剩余步骤已验证可由非 DBA 人员走完。

已补实的三条:§1 的包标签/SHA256/钉住提交(r8-20260904,见 §1 表);§3 步骤 1 的界面入口(顶部导航「外接数据源」);§4 的 59/33 计数出处(2026-09-03 对测试库的只读枚举,记录在 `222-rehearsal-full-run-20260904.md` §1 与 memory)。

历史记录(初稿原文,已处理):
1. §1:部署包的具体包标签与 SHA256(占位 `<PACKAGE_TAG>` / `<PACKAGE_SHA256>`),由本次实施填写。
2. §1 / §2.2:`deploy-bootstrap`(`.ps1`/`.bat`)全新安装的具体调用方式与前置依赖,本次复核的源文档未记录逐步流程。
3. §3 步骤 1:新建外接数据源的具体界面菜单入口,本次复核的源文档未截图/记录此界面,只核实了其后端约束。
4. §4:任务书口径"该 BOM 的 59 个子件里 33 个不在测试库物料表"这一具体计数,本次复核的源文档中未找到逐字出处(已核实的是同一零件"2 张 BOM 表头 / 118 行明细"这组数字)。
