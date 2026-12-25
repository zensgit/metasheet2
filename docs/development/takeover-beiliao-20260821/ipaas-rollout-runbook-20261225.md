# 在自动化里读取外部数据库：上线操作手册（2026-12-25）

给操作 Windows 服务器的人看，不需要会编程。每一步都写了做什么、应该看到什么、不一样时怎么办。
规则怎么配、代码在哪，见[开发与使用说明](./ipaas-first-release-dev-guide-20261223.md)。

> **先得到同意，再动手。** 每次部署、每打开一个开关、每次读取真实数据，都要先得到 owner（项目负责人）的同意。这条管整篇，后面不再重复。

- 看到的和本文不一样，就停在那一步，把看到的内容告诉开发人员。不要跳过，也不要自己改数据库。
- 配置文件里有口令，不要发给任何人。检查结果里有内部编号，不要贴到公开的地方。
- 每做完一步，记下日期、谁同意的、看到了什么。

## 1. 准备窗口

命令都在 Windows PowerShell 里运行。用平时运行后端的那个 Windows 账户登录。

**操作窗口**：改开关、启动后端用。打开 PowerShell，粘贴这几行，路径先改成实际的：

```powershell
$root    = 'C:\metasheet'                        # 安装目录
$envFile = "$root\docker\app.env"                # 配置文件，要和升级时 -EnvFile 用的是同一份
$port    = 8900                                  # 后端端口
$pgbin   = 'C:\Program Files\PostgreSQL\17\bin'  # psql.exe 所在的目录
$backup  = 'D:\metasheet-backup\20261225'        # 放备份的目录，空间要够
```

安装目录里和它的 `docker` 目录里都有 `app.env` 时，先向开发人员问清楚后端用的是哪一份。

**检查窗口**：检查和备份用。另开一个 PowerShell，先粘贴上面几行，再粘贴这一段，它把后端的设置读进这个窗口：

```powershell
foreach ($line in [IO.File]::ReadAllLines($envFile)) {
  $name, $value = $line.Trim() -split '=', 2
  if ($null -eq $value -or $name.StartsWith('#')) { continue }
  Set-Item -Path "Env:$($name.Trim())" -Value $value.Trim().Trim('"').Trim("'")
}
$env:NODE_ENV = 'production'
$env:PGCLIENTENCODING = 'UTF8'
chcp 65001
[bool]$env:DATABASE_URL
```

最后应该看到 `True`。看到 `False`，是配置文件选错了，或者数据库地址不在这份文件里：停下。
不要在检查窗口里启动后端，它带着临时设置，后端会把这些设置记住。检查完就关掉它。

**查数据库**：本文里的 SQL 都这样运行。在检查窗口里输入：

```powershell
& "$pgbin\psql.exe" -X -P pager=off -d $env:DATABASE_URL
```

然后先粘贴这一行，应该看到 `SET`。有了它，后面粘错了也改不了数据。查完输入 `\q` 退出。

```sql
SET default_transaction_read_only = on;
```

## 2. 八个开关

八个都默认关着。只有小写的 `true` 算打开，写成 `True` 或 `1` 都算关。升级不会替你加上它们，也不会打开它们。

| 编号 | 开关 | 打开后 |
|---|---|---|
| 1 | `INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED` | 规则可以读取外部连接。只读，不往外写 |
| 2 | `AUTOMATION_STEP_OUTPUTS_ENABLED` | 可以给步骤起名、转换读到的数据、预览 |
| 3 | `INTEGRATION_CONNECTION_SHARING_ENABLED` | 连接的主人可以把它共享给别人 |
| 4 | `INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED` | 含读取步骤的规则可以启用，到点自己读 |
| 5 | `INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED` | 条件分支可以看读到了几行，或读到的那一行是什么值 |
| 6 | `INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED` | 分支里面也可以读取和转换 |
| 7 | `INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED` | 一次读取失败后，后面的读取继续。这次运行仍算失败，不会再写入或发送 |
| 8 | `INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED` | 人看过预览并点确认后，结果写回点选的那一行。**会改业务数据** |

**打开的顺序：1 和 2 一起；5、6、7 需要时再开；然后是 3；然后是 4；8 放最后。**
只开 1 不开 2，什么都预览不了。8 会写业务数据，所以最后开。

还有两个名字会碰到：

- `MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED`（一个项目一张备料表）必须早就开着，否则含读取步骤的规则存不下来。它没开就停下：它会改变整个备料的用法，要按[它自己的手册](./runbook-stock-prep-project-sheets-switch-on-20261014.md)单独决定。
- `INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED` 不用管，代码不读它。

## 3. 升级之前

### 3.1 取出两个检查文件

两个检查都只读，不改任何东西。它们在新版安装包里，要先放到现在的安装目录。

1. 按 [Windows 安装指南](../../deployment/R89-Windows.zh-CN.md)第一节，把新版应用包解压到一个单独的目录，只用来看和取文件。不要解压到安装目录。
2. 在操作窗口里运行。第一行改成实际的目录，在里面能看到 `scripts` 和 `docker`：

```powershell
$ref = 'C:\ref\metasheet-multitable-onprem-版本号'
Copy-Item "$ref\scripts\ops\data-source-upgrade-precheck.mjs", "$ref\scripts\ops\ipaas-predeploy-checks.sql" "$root\scripts\ops\"
```

没有任何提示就是成功。提示找不到文件，是目录不对，或者这个安装包里还没有这两个文件。

### 3.2 第一个检查

在检查窗口里运行：

```powershell
node "$root\scripts\ops\data-source-upgrade-precheck.mjs"; "返回码：$LASTEXITCODE"
```

| 返回码 | 意思 | 怎么办 |
|---|---|---|
| 0 | 没有发现问题 | 继续 |
| 1 | 有几项要人看，编号在 `Items needing review:` 那一行 | 按下表逐项处理，处理完再继续 |
| 2 | 没有查完 | 停下，不要升级。屏幕上是 `PRECHECK_DATABASE_URL_REQUIRED` 时，先确认是在检查窗口里运行的 |

| 项 | 查的是什么 | 怎么办 |
|---|---|---|
| 1 | 后端的时区 | 只是给下面三项作参考。写着 `UTC`，而且第 2 项最后一个数是 0，第 2 到 4 项就不用处理。中国的服务器一般写着 `NON_UTC` |
| 2 | PostgreSQL 和 MySQL 数据源 | 以前从这些数据源读日期列，会比数据库里早一天，升级后就一致了。告诉用这些数据的人 |
| 3 | 从这些数据源读的同步 | 问同步的负责人：用来判断重复的字段里有没有日期列。有就先停掉这条同步再升级，再请开发人员看怎么恢复，否则会多出重复的行 |
| 4 | 备料用的建立时间 | 问备料的负责人：它是不是日期列。是的话，等正在进行的拉取全部成功后再升级 |
| 5 | 上次测试没有通过的连接 | 不该再用的点「停用」。还在用的，请连接的主人用自己的账号点「测试连接」：SQL 连接别人点都不会成功，这不说明连接坏了 |
| 6 | 已经停用、但还有地方在用的连接 | 还需要的点「启用」。确实不用的不用管 |

第 5、6 项在「数据工厂」页面上处理。旧版页面上找不到这些按钮，就记下编号，升级之后、恢复业务之前处理。

**按钮是灰的**，卡片上写着「这条连接属于整个组织…」：点页面右上的「实施设置」，把「Workspace ID」那一格清空，点「已配置连接」那一行展开，在里面找到它，点「停用」或「启用」。在这里点「停用」不会再问一次，先看清楚是哪一条。备料用的连接一般就是这种。旧版没有「实施设置」，「数据工厂」打开的就是这一页，做法一样。

第 6 项每个连接一行，`used by=` 后面写着谁在用：

- `APPROVED_READ`：它有已批准的读取。升级后，用到这些读取的地方都会被拒绝，备料的也一样。
- `STOCK_PREP_BINDING`、`STOCK_PREP_SETTINGS`：备料的拉取指定了它。拉取还能做，但不会留下归档快照，也不能重新扫描待确认的事。
- `UNKNOWN`：检查窗口里没有备料的设置，或者设置读不出来，程序判断不了。先确认 `$envFile` 选对了，重跑一次；还是这样，就请开发人员对照。

检查只给编号。要知道是哪个连接、主人是谁，查数据库（`owner` 是主人的登录邮箱，只有 SQL 连接才有）：

```sql
SELECT s.id, s.name, s.kind, s.status, u.email AS owner
FROM integration_external_systems s
LEFT JOIN data_sources d ON d.id = COALESCE(to_jsonb(s) ->> 'connection_id', s.config ->> 'dataSourceId')
LEFT JOIN users u ON u.id = COALESCE(s.config ->> 'dataSourceOwnerId', d.owner_id)
WHERE s.id = '<编号>';
```

### 3.3 第二个检查

在检查窗口里运行：

```powershell
& "$pgbin\psql.exe" -X -P pager=off -d $env:DATABASE_URL -f "$root\scripts\ops\ipaas-predeploy-checks.sql"
```

应该看到四段，每段开头有中文说明，最后一行是 `ROLLBACK`。出现 `ERROR` 就停下。

- 前三段和上面的第 2、3、5 项是同一回事，只是多列了字段名，问负责人时用得上。
- 第四段是用老办法存的定时规则。`already_diverged` 是 `t` 的，页面上写的时间和实际运行的时间不一样。记下 `rule_id`，请开发人员处理。

### 3.4 后端只能有一个进程

在操作窗口里运行：

```powershell
$pm2 = "$root\node_modules\.bin\pm2.cmd"
if (-not (Test-Path $pm2)) { $pm2 = 'pm2.cmd' }
& $pm2 list
Select-String -LiteralPath $envFile -Pattern '^\s*ENABLE_SCHEDULER_LEADER_LOCK\s*='
```

应该看到 `metasheet-backend` 只有一行，`mode` 是 `fork`，`status` 是 `online`。最后一条命令没有输出，或者值是 `false`。

- `metasheet-backend` 有两行以上：停下。每个进程都会把定时规则各跑一遍。
- `ENABLE_SCHEDULER_LEADER_LOCK` 是 `true`：停下。它要靠 Redis，Redis 一出问题，定时规则可能从此不再运行。只有一个进程时用不着它。

### 3.5 备份

备份做两次：提前一天做一次，用来试恢复；升级当天暂停业务写入之后再做一次，真要退回时用这一份。第二次把 `$backup` 换成另一个目录。

1. 在检查窗口里备份数据库：

   ```powershell
   New-Item -ItemType Directory -Force $backup | Out-Null
   & "$pgbin\pg_dump.exe" --version; & "$pgbin\psql.exe" -X -At -d $env:DATABASE_URL -c 'SHOW server_version'
   & "$pgbin\pg_dump.exe" -Fc -f "$backup\metasheet.dump" -d $env:DATABASE_URL; if ($?) { '备份做完了' } else { '备份没有做成' }
   & "$pgbin\pg_restore.exe" -f NUL "$backup\metasheet.dump"; if ($?) { '备份从头到尾都能读' } else { '备份是坏的' }
   ```

   先是两个版本号，小数点前面的数要一样，例如都是 17。不一样，就把 `$pgbin` 换成和数据库同一版本的目录，重新做。然后应该看到 `备份做完了` 和 `备份从头到尾都能读`。少一句，这份备份就不能用。
2. 安装目录（连同依赖）、附件、配置文件和 PM2 启动信息，要在同一时刻一起备份。给整台服务器做快照最省事。附件目录看配置文件里的 `ATTACHMENT_PATH`，它可能不在安装目录里。

### 3.6 把备份试着恢复一次

用提前做的那一份，恢复到一个**新的数据库**里。**没有试成功，不要升级。** 现在的数据库不会动。恢复时服务器会忙一些，挑用的人少的时候做。

1. 在检查窗口里粘贴这几行，然后输入 `postgres` 的密码：

   ```powershell
   $new = 'metasheet_restore_test'
   $env:PGHOST, $env:PGPORT, $live = (& "$pgbin\psql.exe" -X -d $env:DATABASE_URL -c '\echo :HOST :PORT :DBNAME') -split ' ', 3
   $env:PGPASSWORD = [Net.NetworkCredential]::new('', (Read-Host 'postgres 的密码' -AsSecureString)).Password
   ```

2. 把下面整段一次粘贴进去。它先核对名字、版本和硬盘空间，再开始恢复。哪一步不对就停在那一步，后面的不会再做。

```powershell
& {
  function Step($what, $do) {
    $global:LASTEXITCODE = 99
    & $do
    if ($LASTEXITCODE -ne 0) { throw "停在「$what」，没有恢复成功" }
    "做完了：$what"
  }
  if (!$live) { throw '第 1 步没有成功：连不上现在的数据库。什么都没有改动' }
  $about = "SELECT pg_get_userbyid(datdba), pg_encoding_to_char(encoding), datcollate, datctype, current_setting('server_version_num')::int / 10000, pg_database_size(oid), current_setting('data_directory') FROM pg_database WHERE datname = current_database()"
  $owner, $encoding, $collate, $ctype, $major, $size, $data = (& "$pgbin\psql.exe" -X -At -U postgres -d $live -c $about) -split '\|'
  $tool = & "$pgbin\pg_restore.exe" --version
  if (!$data) { throw '用 postgres 连不上，多半是密码不对。什么都没有改动，从第 1 步重来' }
  if ($new -cnotmatch '^[a-z][a-z0-9_]*$' -or $new -eq $live) { throw "不能用「$new」这个名字。什么都没有改动" }
  if ($tool -notmatch "\) $major\.") { throw "`$pgbin 要换成 PostgreSQL $major 的目录。什么都没有改动" }
  if ($env:PGHOST -in 'localhost', '127.0.0.1', '::1' -and (Get-PSDrive $data[0]).Free -lt 3 * [long]$size) { throw "$($data[0]) 盘的空间不够，至少要空出 $([math]::Ceiling(3 * $size / 1GB)) GB。什么都没有改动" }

  # 考勤的几个检查函数会按名字去找别的函数。恢复期间要告诉它们去哪里找，恢复完再还原。
  $pin = @'
SELECT format('ALTER FUNCTION %s SET search_path = pg_catalog, public, restore_shim', p.oid::regprocedure)
FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
  AND p.prokind = 'f' AND l.lanname IN ('sql', 'plpgsql')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') \gexec
'@
  $unpin = @'
SELECT format('ALTER FUNCTION %s RESET search_path', p.oid::regprocedure)
FROM pg_proc p WHERE EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%restore_shim') \gexec
'@

  Step '新建数据库' { & "$pgbin\createdb.exe" -U postgres -O $owner -T template0 -E $encoding "--lc-collate=$collate" "--lc-ctype=$ctype" $new }
  Step '恢复表结构' { & "$pgbin\pg_restore.exe" -U postgres -d $new --exit-on-error --section=pre-data "$backup\metasheet.dump" }
  Step '准备函数' { $pin | & "$pgbin\psql.exe" -X -q -U postgres -d $new -v ON_ERROR_STOP=1 }
  Step '恢复数据和索引' { & "$pgbin\pg_restore.exe" -U postgres -d $new --exit-on-error --section=data --section=post-data "$backup\metasheet.dump" }
  Step '还原函数' { $unpin | & "$pgbin\psql.exe" -X -q -U postgres -d $new -v ON_ERROR_STOP=1 }
  "恢复完成：$new"
}
```

最后一行应该是 `恢复完成：metasheet_restore_test`。记下用了多久，真要退回时也要等这么久。没有这一行就是没有成功，把红字告诉开发人员。要重来，先做第 4 步删掉它，再从第 1 步开始。

3. 比较两个数据库，应该什么都不显示：

   ```powershell
   $rows = "SELECT format('%I.%I ', table_schema, table_name) || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1] FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') UNION ALL SELECT 'database ' || concat_ws(' ', pg_encoding_to_char(encoding), datcollate, datctype, to_jsonb(d) ->> 'datlocprovider', coalesce(datacl, acldefault('d', datdba))) FROM pg_database d WHERE datname = current_database() UNION ALL SELECT 'setting ' || setrole::regrole || ' ' || c FROM pg_db_role_setting, unnest(setconfig) c WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1"
   Compare-Object (& "$pgbin\psql.exe" -X -At -U postgres -d $live -c $rows) (& "$pgbin\psql.exe" -X -At -U postgres -d $new -c $rows) | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" }
   ```

   显示出来的，`<=` 是现在的，`=>` 是恢复出来的：

   - 表名和行数：备份之后有人用过系统，个别表差几行是正常的。差得多，或者恢复出来是 0，就停下。
   - `database` 或 `setting` 开头：有人给现在的数据库单独做过设置，备份里不带这些。告诉开发人员，真要退回时得在新数据库上补。

4. 试完删掉它，只删这个试验用的：

   ```powershell
   & "$pgbin\dropdb.exe" -U postgres metasheet_restore_test
   ```

不要用一条 `pg_restore` 直接恢复。有几张考勤的表会报错，整张表的数据都没有了。

## 4. 升级

按 [Windows 安装指南](../../deployment/R89-Windows.zh-CN.md)第一到第三节做。它开头写着适用于哪几个版本；更新的版本没有另附指南时，也照它做。这里只提醒三件事：

1. **宜搭的七个开关。** 安装程序默认会把它们全部打开，原来关着的也会打开。要保持关闭，预检和执行两条命令的末尾都要加 `-NoYidaPush`，少一条都不行。升级前先问清楚 owner 要哪一种。
2. 预检只出计划，不会升级。计划得到同意后，才运行执行那一条。
3. 看到 `PACKAGE_MIGRATION_RECOVERY_REQUIRED`，说明数据库已经升级、后面的步骤出了错。留在新版本，不要换回旧程序，找开发人员。

## 5. 升级之后：八个开关先都关着

1. 在操作窗口里看后端是否正常，应该看到 `status` 是 `ok`：

   ```powershell
   Invoke-RestMethod "http://localhost:$port/health"
   ```

2. 看这些开关现在的值：

   ```powershell
   Select-String -LiteralPath $envFile -Pattern '^\s*(INTEGRATION_AUTOMATION_(CALL|STEP|BRANCH|ROW)_|INTEGRATION_CONNECTION_SHARING_|AUTOMATION_STEP_OUTPUTS_|MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED)' | ForEach-Object Line
   ```

   应该只有 `MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED=true` 一行，另外八个没有出现，或者是 `false`。以前打开过又删掉那一行的，后端可能还在用旧值，按第 6 节第 5 步再看一眼。
3. 打开备料工作台、一张项目表和一条已有的自动化规则，应该都能正常用。

八个开关都关着，下面这些也会变，都是正常的。这里只写和外部连接、自动化有关的；备料等其他页面的改动，看那个版本的发布说明。

**「数据工厂」页面**

- 打开后是新的连接列表。原来的清洗、映射、推送、监控、K3 预设、编辑和复制连接都还在，点右上角的「实施设置」进去。
- 每张连接卡片上都写着「暂不可在流程中使用」。开关没开时都是这样，不是连接坏了。
- 连接的状态写成「连得上」「连不上」「未测试」。上次测试的时间改成当地时间，比以前显示的晚 8 小时。
- 卡片上可以直接测试、改名、停用、启用、删除。按钮是灰的，见第 3.2 节。
- 「新增连接」换成了向导。数据库连接要先测试通过才会保存；K3、PLM、宜搭只给出去各自页面的链接。
- 只读 SQL 连接的卡片上多了「设置读取」，K3 的 SQL Server 通道没有。开关没开也能用，试读会真的去读数据库。这种连接的读取以后只能在这里设置，「实施设置」里的「读取源配置」不再接受；以前批准的照常能用。
- 「外接数据源」的旧书签会打开新增数据库连接的表单。要看已登记的数据源，点「实施设置」，看「连接管理」。
- 读不出外部数据库的表时会直接报错，不再显示成没有表。

**连接**

- 停用的连接上，已批准的读取都会被拒绝，备料用到这些读取的接口也一样；备料页面上的拉取照旧能读。从来没有启用过的连接也算停用，例如复制出来还没启用的。第 3.2 节第 6 项查的就是这些。
- 停用的连接只有人去启用才会变回来。不管测试通没通过，它都仍然是停用的；在「K3 WISE 预设配置」页点保存，也不再顺便启用它。K3 的 WebAPI 连接到「数据工厂」点「启用」，SQL Server 通道在「K3 WISE 预设配置」页改成「启用」再保存。
- 上次测试没有通过的 K3 连接，要再测试通过一次，用它的同步才能跑。以前在那一页保存一下就行。
- 已登记的 SQL 连接一般不能再换成另一个数据源。要换数据库就新建连接，读取也要重新批准，见 7.4 第 5 步。
- 带认证信息的 HTTP 连接，在页面上不能改到另一个地址（域名、端口或 http/https），要为新地址新建一条。
- 在「数据工厂」新建连接时，名称已被占用会请你换一个。在「实施设置」里用已有的名称保存，仍然会改到原来那条连接，要小心。
- 连接配置里会有更多密钥显示成 `[redacted]`，原来的值还在。复制这样的连接会存不了，密钥要重新填。

**数据**

- PostgreSQL 和 MySQL 的日期列和数据库里一致，不再早一天。以前同步过来的旧日期不会自动改，下次拉取可能显示有变化。第 3.2 节第 2 到 4 项查的就是它。
- 上次测试没有通过、但没有停用的连接，备料存归档快照和重新扫描待确认的事时，会照常读取它。

**自动化规则**

- 「查看日志」里，条件分支用一句话写明走了哪个分支，怎么触发的也改成中文。
- 用 cron 定时的规则，不再隔一秒左右又跑一次。后端有两个进程时仍会跑两次，见第 3.4 节。
- 在规则编辑窗口里点「保存」，按钮会变灰并写着「正在保存...」，保存完才能再点。离开以后才保存失败的，会弹出提示说明是哪条规则。「快速旧版表单」没有变。

有人自己写程序调用数据工厂的接口时，请开发人员先核对两处：表清单里不再附带每张表的列；按已批准的 SQL 读取取数时，默认返回的内容和接受的参数都变了。

## 6. 怎样改一个开关

都在操作窗口里做。下面以开关 1 为例。

1. 先留一份配置文件：

   ```powershell
   New-Item -ItemType Directory -Force $backup | Out-Null
   Copy-Item -LiteralPath $envFile -Destination "$backup\app.env.$(Get-Date -Format yyyyMMdd-HHmmss)"
   ```

2. 粘贴这个小工具，每个新窗口粘贴一次。它去掉这个开关原来的行，在末尾写一行新的，别的内容和文件的编码都不动：

   ```powershell
   function Set-Switch($Name, $Value) {
     $bytes = [Text.Encoding]::GetEncoding(28591)
     $text = $bytes.GetString([IO.File]::ReadAllBytes($envFile)) -replace "(?m)(^|(?<=\A\xEF\xBB\xBF))[ \t]*$Name[ \t]*=.*(\n|\z)"
     if ($text -and -not $text.EndsWith("`n")) { $text += "`r`n" }
     [IO.File]::WriteAllBytes($envFile, $bytes.GetBytes("$text$Name=$Value`r`n"))
   }
   ```

3. 改值，再用第 5 节第 2 步的命令看一眼：

   ```powershell
   Set-Switch 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED' 'true'
   ```

4. 让后端读到新的值。页面大约半分钟打不开：

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\scripts\ops\attendance-onprem-start-pm2.ps1" -RootDir $root -EnvFile $envFile
   ```

   最后一行应该是 `[attendance-onprem-start-pm2] pm2 service is ready: metasheet-backend`。
   只运行 `pm2 restart` 没有用，它不会重新读配置文件。
5. 在网页上核对：登录后按 F12，点「网络」，刷新页面，点名字是 `me` 的那个请求，再点「响应」，在 `data` 里找到 `features`。打开的是 `true`，没打开的是 `false`：

   | 编号 | 在 `features` 里的名字 |
   |---|---|
   | 1 | `integrationAutomationCallConnection` |
   | 2 | `automationStepOutputs` |
   | 3 | 不在这里。看自己建的 SQL 连接，卡片上有没有「共享」按钮 |
   | 4 | `integrationAutomationCallConnectionSchedule` |
   | 5 | `integrationAutomationStepConditions` |
   | 6 | `integrationAutomationBranchSteps` |
   | 7 | `integrationAutomationStepOnError` |
   | 8 | `integrationAutomationRowWriteBack` |

6. 告诉正在用的人刷新页面，不刷新看不到变化。

**关掉一个开关**：第 3 步的值写成 `'false'`，其余一样。**不要删掉那一行**，删掉之后后端会继续用原来的值。

**用记事本改也可以**，要保证两点：一个开关只有一行；改完直接按 Ctrl+S 保存，不要用「另存为」换编码，否则后端会读错里面的中文路径。

**手工改过配置文件之后**，Windows 安装指南第四节里按编号回退宜搭开关的命令会拒绝执行。那时要关掉宜搭，运行下面这一条，再做第 4 步：

```powershell
'OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST', 'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS' | ForEach-Object { Set-Switch "INTEGRATION_YIDA_$($_)_ENABLED" 'false' }
```

## 7. 第一条规则

先按第 6 节打开开关 1 和 2，两个一起改，启动一次就行。

### 7.1 选对账号

建规则的账号要同时满足两条：是平台管理员；只属于一个在用的组织。普通账号现在不行，因为页面上还没有地方给它集成权限。
查一下，换成登录用的邮箱：

```sql
SELECT u.id,
       EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role_id = 'admin') AS is_admin,
       (SELECT count(*) FROM user_orgs o WHERE o.user_id = u.id AND o.is_active) AS active_orgs
  FROM users u WHERE u.email = '<登录邮箱>';
```

应该看到一行，`is_admin` 是 `t`，`active_orgs` 是 `1`。不是这样就换一个账号，或者找开发人员。
从建连接到预览，都用这一个账号：连接只有主人能用，规则只有建它的人能预览。

### 7.2 准备练习库

安装包里有一份编造的数据，可以放心练。需要一个 PostgreSQL 12 以上的服务，和它的管理员账号 `postgres`。

另开一个 PowerShell，粘贴第 1 节最前面那几行，再一条一条运行：

```powershell
$env:PGCLIENTENCODING = 'UTF8'
$src = "$root\plugins\plugin-integration-core\fixtures\stock-preparation-synthetic-sql-source"
& "$pgbin\createdb.exe" -U postgres ipaas_practice
& "$pgbin\psql.exe" -X -U postgres -d ipaas_practice -v ON_ERROR_STOP=1 -f "$src\01-schema.sql"
& "$pgbin\psql.exe" -X -U postgres -d ipaas_practice -v ON_ERROR_STOP=1 -f "$src\02-seed-pull-1.sql"
& "$pgbin\createuser.exe" -U postgres -P ipaas_practice_reader
& "$pgbin\psql.exe" -X -U postgres -d ipaas_practice -c "GRANT SELECT ON ALL TABLES IN SCHEMA public TO ipaas_practice_reader"
```

**`-d` 后面一定是 `ipaas_practice`。** 第一个 SQL 文件会先删表再建表，绝不能对着正式数据库运行。

- 每条命令都会问 `postgres` 的密码。`createuser` 会先让你给新账号 `ipaas_practice_reader` 定一个密码，输两遍。
- 应该看到：第一个文件打出 7 个 `CREATE TABLE`；第二个文件最后一行是 `INSERT 0 7`；最后一条命令打出 `GRANT`。哪一条出现 `ERROR` 就停下。
- 数据库不在这台机器上，或者端口不是 5432，就在每条命令的 `-U` 前面加上 `-h 地址 -p 端口`。

### 7.3 从连接到预览

1. **新增连接。** 「更多」→「数据工厂」→「新增连接」→「SQL 数据库」。名称填 `练习库`，类型选 PostgreSQL，数据库填 `ipaas_practice`，用户名填 `ipaas_practice_reader`，Host、Port 和密码照实填。点「测试并创建」，选表 `public.dn_pdm_partlibraryinfo`，点「完成连接」。向导会自己关掉，页面上多出一张卡片「练习库」，写着「连得上」。
2. **设置读取。** 在这张卡片上点「设置读取」：
   - 表选 `public.dn_pdm_partlibraryinfo`，列勾 `identityno`、`identityname`、`material`。
   - 「读取方式」选「按编号查一条」，「编号列」选 `identityno`，「试读编号」填 `SYN-A-1000`。
   - 点「试读」，应该看到「试读成功，读到 1 条」。
   - 点「保存」，再点「批准」，应该看到「已批准，流程可以使用它。」
3. **建规则。** 打开一张项目表，点「自动化」→「+ 新建自动化」：
   - 名称填 `练习读取`，触发器选「定时计划（间隔）」，间隔填 60 分钟。
   - 动作选「读取外部连接」，「已批准的读取」选刚才那一个，「编号」选「直接填写」，填 `SYN-A-1000`。
   - 保存。规则出现在列表里，写着「已停用」。定时开关还没打开，这是正常的。
4. **预览。** 在同一个侧栏的「预览读取结果」里，「规则」选 `练习读取`，点「开始预览」。应该看到「读取完成：1 行，3 列」，数据里有 `Synthetic Root Assembly A`。

结果只显示在页面上，不会写进表格。看到别的提示，查第 13 节。

### 7.4 换成真实的数据库

1. 向那个数据库的管理员要一个**只读账号**，问清楚读哪张表或视图、哪些列、哪一列的编号不会重复。最好请对方建一个只含这些列的视图。
2. 照 7.3 重新做一遍，新建连接、读取和规则，不要改练习用的。
3. 想按表里的某一行去查，就在「读取外部连接」里，点「预览时用点选的那一行」下面的「加一列」：「名称」填一个短的英文名，例如 `code`；「本表字段」选存着编号的那一列，项目表上一般是「图号」；「编号」改成「用点选的那一行」。预览时会多出「查找行」和「选一行」：在「查找行」里输入编号，按回车，再选那一行。
4. 挑三行，和原系统逐列对一遍，特别是日期和很长的编号。对不上就停用这个连接，找开发人员。SQL Server 只核对过取出来的值，没有从页面走过一遍，要多对几行。
5. 以后要换数据库，就新建一个连接。**不要在「实施设置」里把数据源改到另一个数据库**：已批准的读取会跟着去读新的库，不会再请人批准。

以后再点「编辑」打开规则时，动作是收起来的，点一下动作的名称就展开。

练习用的连接和规则先留着，后面试别的开关还用得上。全部试完，再删掉规则 `练习读取`，停用「练习库」，最后删掉练习用的数据库：

```powershell
& "$pgbin\dropdb.exe" -U postgres ipaas_practice
```

建库时加过 `-h 地址 -p 端口` 的，这里也要加。提示数据库正在被使用，就等后端下次重新启动之后再删。

## 8. 其余的开关

一次只开一组，用练习库试过，再用到真实的连接上。改法都按第 6 节。

### 8.1 开关 5、6、7：需要时再开

| 编号 | 在页面上多出什么 | 怎样算正常 |
|---|---|---|
| 5 | 读取步骤起了「步骤名」之后，「条件分支」的条件里可以选「步骤名 · 行数」或「步骤名 · 列名」 | 预览后看到「第 N 步：会走分支「…」。预览不执行分支里的动作。」，走的是该走的那一支 |
| 6 | 分支的「+ 动作」里有「读取外部连接」和「转换读到的数据」 | 预览后看到「第 N 步走分支「…」。预览只执行读取和转换。」 |
| 7 | 读取步骤里有「这一步失败后，继续后面的读取」 | 勾上后能保存。连接被停用、取消共享或正忙时，规则仍会停下 |

### 8.2 开关 3：把连接共享给别人

共享之后，同一个组织（页面上写作「本租户」）里有集成读权限的人，可以在自己的规则里使用这个连接。目前能建规则的只有平台管理员，所以现在能用到的，也只有另一位平台管理员。

共享前先看清楚两件事：

- **别人能用的，是由你批准的读取，以后你新批准的也算在内。** 先看卡片上「有可用操作（N）」列出的每一条，有一条不该给别人，就不要共享。别人在你的连接上批准的读取，经共享用不了。
- 别人读取时，用的是你的数据库账号，但不能自己写查询。

做法：在自己的 SQL 连接卡片上点「共享」，确认。请另一位管理员建一条规则，在「他人共享」里选这个读取，预览成功就算正常。

点「取消共享」后，别人用到它的规则会停下。重新共享后，那些规则要各自打开、重新保存一次才能继续。

**要收回共享，就点「取消共享」，不要只关开关 3。** 只关开关，共享只是暂停，卡片上也看不到它；下次打开开关，原来的共享马上又生效。

### 8.3 开关 4：到点自己读

1. 确认第 3.4 节：后端只有一个进程。
2. 用了「点选的那一行」的规则只能预览，不能启用。要启用的规则，「编号」选「直接填写」或「用前面步骤的结果」；「读出一批」的读取，设置时没有选编号列的，不用填编号。
3. 在规则卡片上勾选名称旁边的框，让它变成「已启用」。两次运行至少隔 15 分钟，更密的存不下来。
4. 等它跑一次，点「查看日志」。触发器是「定时计划（间隔）」、间隔 60 分钟的，启用后满 60 分钟才第一次跑，在那之前日志是空的；后端每重新启动一次，或者规则重新保存一次，就重新算起。应该看到一条成功的记录，点开它，写着「读取完成：N 行，M 列」。同一个时间点有两条，说明后端有两个进程，回到第 3.4 节。

- 几条规则用同一个连接时，把时间错开几分钟。一个连接一次只给一条规则读，后来的会等，等太久就算失败。要错开，触发器用「定时计划（cron）」，「预设」选「自定义」，每条规则填不同的分钟，例如 `5 * * * *` 和 `20 * * * *`（每小时的第 5 分和第 20 分）。现成的预设都在整点跑，错不开；间隔相同的「定时计划（间隔）」规则，后端重新启动之后会一起跑。
- 后端停着的时候错过的，不会补跑。
- 读取失败不会通知任何人，要自己看日志。
- 建规则的人停用或离开后，规则会停下。连接不能转给别人，由接手的人重新建，步骤见 [ADR §15.5](./adr-ipaas-steps-s1-s4-20261116.md)。

### 8.4 开关 8：写回点选的那一行

**它会把读到的内容写进业务数据。** 只有人点了确认才写，只写点选的那一行，只写规则里列出的字段。

1. 挑一张测试用的项目表，没有就请负责人指定一张。点「新增人工补充行」加一行：「图号」填 `SYN-A-1000`；「名称」和「总用量」是必填的，随便填。
2. 按 7.4 第 3 步的办法，建一条用「点选的那一行」的规则。在「预览后，把结果写回这一行」里点「加一个要写的字段」，选「结果列」和「写到本表字段」，保存。「写到本表字段」里只有人能改的列，例如「备注」；从 PLM 带来的列（图号、名称、材料、用量等）不会出现。
3. 预览这一行。读到的正好是一条时，下面会出现「写回这一行」，列出「现在的值」和「写入后」。核对无误，点「确认写入」。
4. 应该看到「已写入这一行。」打开这一行的「历史」，能看到这次修改。

看到「不确定有没有写入。」时，先看这一行有没有变，再决定要不要重试。
测试完删掉那一行，再用到真实的行上。

## 9. 一次能读多少

- 一次最多 99 行。更多就整次失败，不会给一部分。
- 对方 5 秒内没有答复，就算超时。
- 同一个连接一次只给一个自动化读取。定时的会排队，连等带读一共最多 30 秒；预览不排队，会直接请你稍后再试。
- 每人每分钟最多预览 20 次。

更细的见[开发与使用说明](./ipaas-first-release-dev-guide-20261223.md)第 4 节。

## 10. 平时看一看

每周一次：

1. **有没有失败的。** 「更多」→「自动化运行」。
2. **谁预览过。** 预览也有记录，只记结果和行列数，不记读到的内容。它不在规则的日志里，要查数据库：

   ```sql
   SELECT triggered_at, rule_id, initiated_by, status, error, duration
     FROM multitable_automation_executions
    WHERE triggered_by = 'steps_preview'
    ORDER BY triggered_at DESC LIMIT 50;
   ```

3. **这张表有多大。** 没有任何程序会清理它。记下行数和大小，比上次大很多就告诉开发人员，不要自己删：

   ```sql
   SELECT count(*), pg_size_pretty(pg_total_relation_size('multitable_automation_executions'))
     FROM multitable_automation_executions;
   ```

## 11. 怎样停下来

| 想停什么 | 怎么做 | 什么时候停 |
|---|---|---|
| 一个连接 | 先问清楚备料是不是也在用它：停用之后，备料经已批准读取的取数会被拒绝；备料的拉取仍会读它，只是不再留归档快照、也不能重新扫描待确认的事，要一起停就先停掉拉取。然后在「数据工厂」里点它的「停用」；按钮是灰的，见 3.2 | 正在跑的规则，到下一次读取就停下 |
| 别人用我的连接 | 点「取消共享」 | 同上 |
| 一条规则 | 在「自动化」里取消勾选，让它变成「已停用」 | 不会再有新的运行。正在跑的那一次按原来的设置跑完，最长约四分钟。改规则、删规则也是这样 |
| 定时、写回等某一项 | 按第 6 节把它的开关改成 `false`。共享先看 8.2 | 后端重新启动之后 |
| **所有规则的「读取外部连接」，马上停** | 按第 6 节把开关 1 改成 `false` | 后端重新启动之后，正在跑的也停下 |

关掉开关之后，已经存下的规则都还在。没有停用的定时规则到点还会触发，每次记一条失败，所以把它们也停用。找出这些规则：

```sql
SELECT id, name, sheet_id, enabled
  FROM automation_rules
 WHERE action_type = 'call_connection'
    OR jsonb_path_exists(action_config, '$.** ? (@.type == "call_connection")')
    OR jsonb_path_exists(actions, '$.** ? (@.type == "call_connection")')
 ORDER BY enabled DESC, id;
```

## 12. 退回去

**平常的做法：留在新版本，把开关关掉。** 开关 1 关着，「读取外部连接」这一步就不会执行。

**不能只换回旧程序。** 升级改过数据库，旧版安装程序会拒绝它，看到的是 `PACKAGE_MIGRATION_LEDGER_UNKNOWN` 或 `corrupted migrations`。也不要去撤销数据库的改动。

真的要退回旧版本时，由 owner 决定，请开发人员一起做：

1. 告诉业务的人：升级之后录入的数据不在旧备份里，退回后就看不到了。
2. 停用第 11 节查出来的所有规则，把开关 1 改成 `false`，运行启动脚本。
3. 停掉后端，再按第 3.5 节把现在的样子也备份一份，换一个目录。先停再备份，后台自己做的改动才不会漏。
4. 把升级前的备份恢复到一个新的数据库里：`$backup` 换成那份备份的目录，照第 3.6 节做第 1、2 步，`$new` 换成一个没有用过的名字，例如 `metasheet_old`。看到 `恢复完成` 才能往下做。第 3 步不用比较，第 4 步的删除不要做。中途停下了，就再换一个名字重来，没做完的那个先留着。
5. 把同一时刻的安装目录、依赖、附件和配置文件一起放回去，配置文件里的数据库地址改成新建的那个。
6. 用旧版本自己的启动脚本启动，按第 5 节第 1、3 步检查。

不要对正式数据库运行 `pg_restore --clean`：它会先删表，中途出错就两头都没有了。升级后的数据库先留着，确认不再需要才删。

## 13. 看到什么，怎么办

| 看到 | 怎么办 |
|---|---|
| 启动脚本报 `PACKAGE_PM2_CONFIG_UNVERIFIED` | 后端没有重新启动，还在用原来的值。先确认登录的是平时运行后端的那个 Windows 账户；还是这样，就找开发人员 |
| 启动脚本成功，网页上的值没有变 | 刷新页面。还是没变，检查 `$envFile` 是不是后端用的那一份、这个开关是不是只有一行 |
| 「连接测试未通过，尚未保存。」 | 核对 Host、Port、数据库、用户名和密码，改好再点「测试并创建」 |
| 动作里没有「读取外部连接」 | 开关 1 没有打开，或者页面没有刷新，或者点的是「快速旧版表单」。要点「+ 新建自动化」 |
| 没有「预览读取结果」 | 开关 1 和 2 都要打开，并且这张表上已经有一条含读取步骤的规则 |
| 「本部署没有开启…」 | 按第 2 节看是哪个开关，再决定要不要打开 |
| 「本部署没有开启定时读取，只能手动预览」 | 开关 4 没有打开时是正常的。把规则停用，用预览来读 |
| 「规则没有保存：带读取步骤的规则只能放在本组织已登记、在用的项目表上。」 | 这张表不是项目表：换到用「拉一个新项目」建出来的那张 |
| 「本部署没有开启备料项目表，规则没有保存。」 | `MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED` 没有打开，见第 2 节 |
| 「规则没有保存：规则创建人必须只属于一个在用的组织。」 | 账号不属于任何组织，或者属于好几个，见 7.1 |
| 「规则没有保存：暂时无法核实这张表或规则创建人的组织，请稍后再试。」 | 过几分钟再保存。一直这样，找开发人员 |
| 「规则没有保存：规则创建人用不了其中一个读取（…）」 | 看括号里写的原因，在这张表里找对应的那一行 |
| 「你看不到读取配置，请联系集成管理员。」 | 换成 7.1 的账号 |
| 「只有规则的创建者、并且有权使用这个连接，才能预览。」 | 用建规则的账号预览。连接是别人的，请对方共享 |
| 「使用点选行的规则只能预览，请存为停用。」 | 正常。要定时跑，见 8.3 |
| 「规则所在的表不是在用的项目表」 | 项目表被归档了，或者规则建在了普通表上 |
| 「读取配置或连接的共享在规则保存后变了，请打开规则重新保存」 | 打开规则，看一遍，重新保存 |
| 「这个读取配置已不再是批准状态」 | 停用的读取不能恢复。在「设置读取」里保存并批准一个有改动的新版本（例如改一个列名），再打开规则选它，重新保存 |
| 「这个读取不是连接的所有者批准的…」 | 请连接的主人改动其中一处，自己保存并批准，再打开规则选它，重新保存 |
| 「连接自身的设置会改变这次读取…」 | 重新做「设置读取」，从清单里选表并批准，再打开规则选它。还是这样，找开发人员 |
| 「你的账号读不了这个连接，多半是因为它属于别人。…」 | 请连接的主人来做「设置读取」 |
| 「连接已停用」 | 还要用就在「数据工厂」里点「启用」；按钮是灰的，见 3.2。先问清楚是谁停的 |
| 「连接不可用，可能已删除，或所有者取消了共享」 | 问连接的主人 |
| 「同一个连接正在读取，请稍后再试」 | 等一会儿再预览。定时规则常出现，就把时间错开，见 8.3 |
| 「没有在时限内读完，已停止等待」 | 对方太慢。改用「按编号查一条」，或者请对方的管理员给编号列加索引 |
| 「数据太多，超过一次读取的上限」 | 改用「按编号查一条」，或者请对方提供更小的视图 |
| 「来源里找不到选用的列，可能改过名，请重新设置这个读取」 | 重新做「设置读取」并批准，再打开规则选新的读取 |
| 「你不能修改这一行，或其中要写入的字段，所以不能写回。」 | 先看自己能不能改这一行。能改，就是其中有一列你不能改：PLM 带来的列谁都不能改，别的列可能对你的账号是只读的。打开规则换一列（见 8.4），或者请管理员放开那一列 |
| 「选中的那一行不可用」 | 看这一行还在不在、编号有没有填、自己能不能看和导出它 |
| 「预览太频繁，请一分钟后再试。」 | 等一分钟 |
