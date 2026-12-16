# R88 测试包 — 安装与验证说明

包内应用内容取自冻结提交 `b4e7855108d9dbdb431c9992d7c4c944d2da9d92`（2026-12-11 01:36 合入的 #7165，当时的 main）。打包期间及之后 main 上的新合并**不在**本包里，本包以这个冻结提交为准。本包只用于测试，不是客户正式版本。

- 发布标签：`onprem-r88-test-20261211-v15`（Pre-release）。**取代 `onprem-r88-test-20261211` 及 `-v2` 到 `-v14`，这十四版都不要装。** 应用内容仍只来自冻结提交；`payload/` 与 v8–v14 逐字相同（v1–v7 的 2089 个文件，加 81 个 SQL 迁移和 1 份说明，均与冻结提交和 R87 基线一致）。安装器和迁移执行器与 v11–v14 相同（PR #7174 第 1–9 轮审阅的修复），只装包和迁移，不碰宜搭开关（R-108）。第九节用随包工具 `r88-yida-switches.cjs` 手动打开宜搭开关：v13 起只认这套安装的后端并支持停机回退，v14 起 `/health` 须由刚重启的进程应答、拒绝配置文件里 7 个键的其它大小写写法；v15 让工具把 PM2 记录里残留的旧大小写写法也改成目标值（第 14 轮审阅）
- 适用对象：222 现场当前的 R87（部署清单 `r87-396b652651`，即提交 `396b65265`）；也可以装在 R87 测试包 v2（`f3e57be4b`）的测试机上
- 与 222 现场基线 `396b65265` 相比：116 个提交
- 依赖：与 `396b65265`、`f3e57be4b` 相比 `package.json` / `pnpm-lock.yaml` 均无变化，不需要重装 node_modules
- **数据库：有 5 个新迁移，`install` 不跑迁移。** 不执行迁移时多维表首页会报错。**装包前先做第二节 2.3 的只读预检**（`migrations --preflight`，不装包），Harold 按预检结果一次批准安装与迁移后，在同一窗口装包并用 `migrations --apply` 执行

## 一、本包包含什么

点名要带上的修复，均已在冻结提交上核对过（`git merge-base --is-ancestor`）：

| 合并 PR | 内容 | 222 现场 `396b65265` 里已有吗 |
| --- | --- | --- |
| #7081 | 宜搭组织 ID 选填 | 已有（本包第一次正式带上） |
| #7115 | 组织企业档案（表与读取/管理接口） | 已有（同上） |
| #7117 / #7118 | 顶栏分组菜单、账号菜单、考勤菜单 | 已有（同上） |
| #7119 / #7122 | 顶栏「最近」菜单、按登录用户记最近打开的多维表 | 新 |
| #7101 | 任务视图跟随当前账号，分页带总数 | 新 |
| #7047 | 考勤班次日期、夜班预览、时区导出、跨月加班 | 新 |
| #7126 | 安装器 PM2 在线判断以 `pm2_env.status` 为准（本包安装器已含） | 新 |
| #7163 | 宜搭「保存连接」走所有者发送根路由，修 404（#7066） | 新 |
| #7165 | 改拉上级 BOM 时沿用已填的备料人工字段（跨批次） | 新 |

同一区间里一起进来的其它合并（不必单独验，看到新行为属于预期）：

- 任务：#7135 #7136 #7140 #7142 #7147 #7148 #7149 #7152 #7153 #7154 #7157（截止时间提醒、逾期显示、子任务完成度、切换账号后的草稿与读者）
- 多维表：#7146 首页模板折叠、排列与收藏；#7150 点卡片直接打开
- 考勤：#7144 补卡引导与报表口径说明
- 目录与登录：#7145 管理员复用目录应用开通钉钉扫码登录；#6642 停用钉钉连接但保留本地访问；#7169 旧连接成员冲突隔离与逐人核验
- 协同编辑：#7151 第二阶段（仅在 `ENABLE_YJS_COLLAB=true` 时启用，现场默认关）
- 运维与文档：#7138 #7170 #7171

完整明细以 `manifest.json` 里 2171 个文件的哈希为准；应用内容只来自上面这一个冻结提交。

## 二、数据库迁移（`install` 不跑，先看这一节）

`install` 和 R87 一样只铺文件、重启，**不调用 `migrate.js`**。迁移另由 `migrations` 子命令在批准后执行（2.3）。

### 2.1 本包新增的 5 个迁移（`396b65265` → `b4e785510`）

| 迁移 | 来源 | 做什么 | 不执行会怎样 |
| --- | --- | --- | --- |
| `zzzz20261122190000_create_meta_record_yjs_control` | #7151 | 建 `meta_record_yjs_control`，给 `meta_record_yjs_states` / `meta_record_yjs_updates` 加 `epoch`、`seq` 列 | 只在打开协同编辑开关时用到；现场开关关着，不影响 |
| `zzzz20261122210000_create_yjs_instance_heartbeats` | #7151 | 建 `yjs_instance_heartbeats` 与索引 | 同上 |
| `zzzz20261209100000_multitable_base_creator` | #7146 | `meta_bases` 加 `created_by` 列 | **多维表首页列表（`GET /bases`）和新建多维表会报错** |
| `zzzz20261209120000_directory_web_login` | #7145 | 建 `directory_web_login` | 登录页的钉钉扫码探测和账号的钉钉绑定状态会报错；口令登录不受影响 |
| `zzzz20261210120000_directory_account_owner_reviews` | #7169 | 建 `directory_account_owner_reviews` | 目录同步遇到旧连接成员冲突时写核验记录会失败 |

5 个都是加表、加列、加索引，**不删数据、不改已有数据**。迁移名里的日期（11-22）早于 `396b65265` 里最新的迁移，这是正常的：Kysely 只按名字记账，没执行过的都会执行。

### 2.2 还没核实的 2 个（222 回执里已执行 7 个之外）

222 现场代码 `396b65265` 本来就带 #7081、#7115 的迁移，但 12-10 回执只确认了另外 7 个，这 2 个是否执行过**未知**：

- `zzzz20261205100000_allow_integration_yida_saved_connection_without_organization`（#7081）：没执行时，宜搭「保存并命名连接」不填组织 ID 会被数据库拒绝
- `zzzz20261205140000_create_org_profiles`（#7115）：没执行时企业档案接口报错，备料不用

### 2.3 现场怎么做：先只读预检，再分两步批准

整个流程分四步：**① 安装前只读预检 → ② Harold 批准「安装 + 迁移」窗口（含 `target` 与名单）→ ③ 窗口内装包并执行迁移 → ④ 验证**。没有先装后批的环节；预检不需要装包。

**① 安装前只读预检（必做，不装包、不写库、不重启）**

在解压后的包目录里执行（后端须在 PM2 里 `online`）：

```powershell
node .\metasheet-r88-test-package.mjs verify
node .\metasheet-r88-test-package.mjs migrations <安装根目录> --preflight
```

`--preflight` 用**本包自带的后端编译代码**（`verify` 已校验过哈希）和安装目录里现有的依赖（与 R87 相比 `package.json` / `pnpm-lock.yaml` 没有变化），按运行中后端的进程环境解析数据库连接，只读地列出本包相对该库的待执行迁移。它输出：

- `secretSource`：后端的 `DATABASE_URL` 从哪来。`env` 表示进程环境（222 预期是这种：部署操作单从 `pm2 env 0` 取 `DATABASE_URL`，现场模板里没有 `SECRET_PROVIDER`）；`file` 表示 `SECRET_PROVIDER=file` 加 `SECRET_FILE_PATH`。**这一项是安装前必须确认的**，结果原样报回。
- `target`：目标库指纹，由解析出的连接和服务端库名、地址、端口算出的 16 位摘要，不含连接值。
- `pending`：待执行迁移名。名单里出现本包 7 个以外的名字就停。迁移清单固定取自本包（后端编译产物加包内的 SQL 迁移，`migrations` 给出总数），安装前后完全相同；账本里有本包不认识的已执行迁移名时直接停。
- `backendConnectionConfirmed`：能否把运行中的后端进程绑定到这个库（见 ③ 第 4 步的进程连接核对）。**必须是 `true`**。是 `false` 时（`backendConnectionReason` 给原因，常见是后端与数据库之间有端口转发、Docker 端口映射或连接代理，或 PM2 没有进程号），本包在这台机器上无法执行迁移：**不要装**，把输出报回研发。

可以再用下面的只读 SQL 交叉核对一次，`applied` 为 `f` 的就是没执行的：

```sql
SELECT n AS migration, EXISTS (SELECT 1 FROM kysely_migration k WHERE k.name = n) AS applied
FROM unnest(ARRAY[
    'zzzz20261205100000_allow_integration_yida_saved_connection_without_organization',
    'zzzz20261205140000_create_org_profiles',
    'zzzz20261122190000_create_meta_record_yjs_control',
    'zzzz20261122210000_create_yjs_instance_heartbeats',
    'zzzz20261209100000_multitable_base_creator',
    'zzzz20261209120000_directory_web_login',
    'zzzz20261210120000_directory_account_owner_reviews'
  ]) AS n;
```

预期：后 5 个是 `f`；前 2 个以实际结果为准。`pending` 应正好等于 `f` 的那些。把 `secretSource`、`target`、`pending` 报回。

**② 批准（Harold）**

一次批两件事，写在同一条批准里：

1. **安装窗口**：时间段（避开 06:00 任务前后）、装 R88、窗口内允许重启后端；
2. **迁移执行**：预检的 `target` 和要执行的迁移名（即 `pending`）。

只批安装、不批迁移的话，**不要装**（R87 继续用）。原因见下面「对服务的影响」。

**③ 窗口内执行（按顺序，中间不要停太久）**

1. 备份数据库。
2. 按第五节装包（`check` → `install --dry-run` → `install`）。`install` 会重启后端一次。
3. 装完后再列一次（只读）：

   ```powershell
   node .\metasheet-r88-test-package.mjs migrations <安装根目录>
   ```

   `target` 和 `pending` 必须与预检**完全相同**，否则停下报回，不执行迁移。这一步会确认安装目录里的后端（`migrate.js`、连接与密钥相关的编译文件）就是本包铺的；取 PM2 里运行中进程的环境（PM2 记录的两处环境值互相矛盾就停）；通过后端自己的 `SecretManager` → 连接配置 → 连接池解析连接。
4. 执行已批准的迁移：

   ```powershell
   node .\metasheet-r88-test-package.mjs migrations <安装根目录> 8900 --target <target> --apply <名1>,<名2>,...
   ```

   执行前，以下任何一项不成立都**不写库**：后端现在解析出的库与 `--target` 不同；当时的待执行名单与 `--apply` 不**完全相同**（一个不多一个不少，顺序无所谓）。

   通过后，迁移执行器在**同一个数据库会话**里依次：开事务 → 取与 Kysely 迁移器相同的迁移锁 → 读迁移账本，待执行名单必须仍与批准名单完全相同 → 按名字顺序逐个执行获批迁移并写账本 → 提交。名单外的迁移不会被执行，名单对不上整批不做；全程只占一条数据库连接，`DB_POOL_MAX=1` 也能执行。

   **进程连接核对**（迁移前一次、提交后重启完成时再一次）：取 PM2 当前的后端进程号，用操作系统的连接表（Windows `Get-NetTCPConnection`，Linux `ss`）列出**这个进程自己**持有的、连到数据库服务器的 TCP 连接，再在批准的库里找对应会话：库名相同、数据库角色与本次解析出的相同、客户端地址和端口与该进程的连接一一相同。至少对上一条才算确认；最多等约 2 分钟，等后端有活动连接。只按进程号和实际连接判断，不按进程名，所以同名的其它进程或其它角色的会话都不算。冻结后端没有自报连接指纹的接口，这是能做到的、与进程绑定的证明。它要求后端直连数据库：中间有端口转发或代理时端口对不上，一律不确认（预检时已经能看出来）。迁移前核对不过：不写库。提交后核对不过：按「已提交、后端未确认」报告（退出码 3）。

   **绑定到已确认的那个进程**：每次核对前后各读一次 PM2，进程号、重启计数、在线状态任何一项变了，这次核对就不算。迁移前核对通过后、写入前再读一次 PM2：变了就对新进程重新核对一次，新进程也必须通过，且之后不能再变，否则不写库。执行器拿到的是已确认的进程号，在提交前的最后一刻（迁移锁仍持有、事务未提交）先检查该进程是否还在，再停下来请安装器现读一次 PM2：进程号、重启计数、在线状态必须与确认时完全相同，安装器回答 `COMMIT` 才提交。PM2 已切换实例（哪怕旧进程还活着）、安装器读不到 PM2、没有应答或应答不是 `COMMIT`，都整批回滚、库不变。提交后的核对同样绑定：核对期间 PM2 换了进程，按退出码 3 报告，`backendConfirmed` 为 `false`，并保留已提交清单。

   `secretSource` 为 `file` 时，执行前在同一把锁内还要多做几步，任何一步不符都不写库（看文件内容，不看修改时间）：

   1. 记下密钥文件内容的 SHA-256；
   2. 再列一次，当前文件必须仍解析到批准的 `target` 和名单，否则**不重启**、直接停；
   3. 重启后端，确认新进程 `/health` 正常；
   4. 文件内容必须与重启前完全相同；
   5. 用上面的进程连接核对确认新进程连在批准的库上；
   6. 执行器连库前、建好连接后各核一次文件内容。

   所以 `file` 型执行一次会重启后端两次：迁移前一次、提交后一次。
5. 第六节验证。

不要直接在安装目录里跑 `node packages\core-backend\dist\src\db\migrate.js`：它不带 PM2 的环境，而且会执行目标库里**全部**待执行迁移。

**对服务的影响**

- 重启：`install` 一次；`env` 型 `--apply` 提交后一次；`file` 型迁移前、提交后各一次。每次都要等新进程 `/health` 正常才算完成。
- 从 `install` 完成到 `--apply` 成功之间：多维表首页列表、新建多维表、钉钉扫码登录探测会报错；口令登录、备料工作台、宜搭配置等其它功能照常。所以第 2–4 步要连续做。
- 迁移没提交（退出码 1）时库没有变化：要么找研发后在同一窗口重试，要么用第七节 `rollback` 回到 R87，R87 不读新表新列。

**④ 结果怎么看（`--apply` 的输出与退出码）**

| 结果 | 输出 / 退出码 | 数据库 | 下一步 |
| --- | --- | --- | --- |
| 成功 | `"committed":true`、`"migrated":[…]`、`"restarted":true`、`"backendConfirmed":true`，退出码 0 | 已迁移 | 第六节验证 |
| 迁移没提交 | `Migrations not committed; the database is unchanged by this run: …`（`file` 型迁移前的检查不通过时是 `… nothing was migrated …`），退出码 1 | **没有变化** | 记下报错里的迁移名和原因（不要贴连接串），**不要重跑、不要手工建表**，找研发 |
| 提交状态未知 | `Commit state unknown: …`，同时输出 `"committed":"unknown"` 和 `"ledger"`，退出码 4 | 看 `ledger`：有 `executed` / `notExecuted` 时以它为准；是 `error` 时**仍然未知** | 执行器回执缺失、截断、格式不对，或回执里的目标库不是批准的那个。安装器会先确认后端仍指向批准的目标库，才只读核对账本里获批的名字。**不要重启、不要重跑**，把输出报回 |
| 已提交、服务待恢复 | `Migrations committed; the database is NOT rolled back. … Backend restart failed …`，`"restarted":false`，退出码 3（提交之后的任何异常，包括核对前 PM2 变成离线，都走退出码 3 并给出已提交清单，不会报成「库没有变化」） | **已迁移，不会回滚** | 不要重跑迁移、不要做迁移的 down；按 `pm2 logs metasheet-backend --lines 100` 恢复后端，把已提交清单报回 |
| 已提交、后端未确认在批准库上 | `Migrations committed; … The restarted backend is not confirmed on the approved database …`，`"backendConfirmed":false`，退出码 3 | **已迁移，不会回滚** | 后端可能连到了别的库：先确认后端当前用哪个库再对外服务；不要重跑迁移，报回 |

## 三、本包不做的事

- **跨批次人工字段的历史行恢复不在包内、不会自动执行。** #7165 只保证以后改拉上级 BOM 时沿用已填值；在此之前已经被停用、值没带过去的行，重拉也**不会**自动回填。恢复是现场操作，按 PR #7165「已受影响行的恢复」一节：先在经批准的只读窗口，用旧、新批次行标识、父子路径、图号、版本、材质、用量及修订历史核对配对，记录新有效行的记录版本；另获生产写入授权后，通过现有填写入口只补填确认遗漏且仍为空的值，提交前核对版本，版本变了或冲突就停下重新对照。**需 Harold 批准后人工执行**，本包和安装器都不碰这些数据。
- 不改任何开关：宜搭、项目删除、协同编辑等开关都保持现场原值。宜搭正式表单推送装完后按第九节手动打开。
- **安装器不往宜搭发送任何记录。**
- 冻结提交之后 main 上的合并不在本包里。

## 四、包内文件

```
manifest.json                     冻结提交与每个载荷文件的 SHA-256
payload/                          2171 个应用文件（前端 dist、后端 dist、SQL 迁移、插件、运维脚本）
metasheet-r88-test-package.mjs    安装器（verify / check / install / rollback / migrations）
metasheet-r88-migration-runner.cjs  迁移执行器（由 migrations 调用，不单独运行）
web-dist-retain-assets.mjs        安装器依赖的前端产物校验
r88-test-install-and-verify.zh-CN.md  本说明
r88-yida-switches.cjs             第九节用：只认这套安装的后端，只改它的 7 个宜搭开关并核对其它配置不变、/health 200；停机时也能回退（不随 install 运行）
```

安装器只动安装根目录下的这几处：`apps/web/dist`、`packages/core-backend/dist`、`packages/core-backend/migrations`（SQL 迁移，内容与现场相同）、`packages/core-backend/src/db/migrations` 下 2 个 SQL 文件、`packages/openapi/dist-sdk/index.d.ts`、`plugins/plugin-integration-core`、`plugins/plugin-attendance` 的 `index.cjs`/`package.json`/`plugin.json`/`app.manifest.json`/`lib`，以及 5 个运维脚本。

## 五、安装

### 5.1 准备

1. Node.js ≥ 18（安装机已跑后端，通常已满足）。
2. PM2 里后端实例名必须是 `metasheet-backend`，且其工作目录 = 安装根目录、入口脚本 = `<安装根目录>/packages/core-backend/dist/src/index.js`。安装器会自己核对，不一致直接拒绝。
3. 先做第二节 2.3 的 ① 只读预检，并已按 ② 获批（安装与迁移一起批）。
4. 核对 ZIP 的 SHA-256，再解压到**安装根目录之外**的新目录，例如 `D:\pkg\r88-test`。**不要**解压进安装根目录。

```powershell
Get-FileHash .\metasheet-r88-test-20261211-v8.zip -Algorithm SHA256
# 与 metasheet-r88-test-20261211-v8.zip.sha256 中的值逐字比对
```

### 5.2 步骤

以下命令都在解压后的目录里执行，`<安装根目录>` 换成实际路径（例如 `D:\metasheet`）。

1）离线自检（不碰安装目录）：

```powershell
node .\metasheet-r88-test-package.mjs verify
```

期望输出含 `"verified":true`、`"files":2171`、`"frozenCommit":"b4e7855108d9dbdb431c9992d7c4c944d2da9d92"`。

2）安装前检查（只读，不写任何文件）：

```powershell
node .\metasheet-r88-test-package.mjs check <安装根目录> 8900
```

期望：`"pm2":{"id":…,"pid":…,"online":true}`；`currentIndex` 与 `packagedIndex` 不同（说明前端入口确实会更新）。`online` 取自 PM2 的 `pm2_env.status`，与 `pm2 describe metasheet-backend` 的 `status` 一致；为 `false` 时 `install`（含 `--dry-run`）会直接拒绝，先让后端在 PM2 里恢复 `online` 再装。

3）演练（不落盘）：

```powershell
node .\metasheet-r88-test-package.mjs install <安装根目录> 8900 --dry-run
```

4）正式安装：

```powershell
node .\metasheet-r88-test-package.mjs install <安装根目录> 8900
```

安装器按这个顺序做，任何一步不合预期就停：

1. 重新校验包体哈希；
2. 核对 PM2 实例的工作目录与入口脚本；持锁后、写任何文件之前再读一次 PM2，实例变了或不是 `online` 就停；
3. 把将被覆盖的文件完整备份到 `<安装根目录>\output\r88-test-backup\<包摘要>\`（含 `backup.json`，记录原哈希或“原本不存在”）；
4. 先铺新的前端静态资源（同名不同内容会拒绝，旧资源保留，老页面不白屏）；
5. 覆盖后端、插件、运维脚本；
6. `pm2 restart` 同一个实例，等到**新进程 PID** 且 `restart_time` 增加，并确认该进程本机 `/health` 返回 2xx；
7. 最后一步才替换 `apps/web/dist/index.html`（前端入口）。

第 5–7 步之间失败时，安装器从备份恢复后端/插件/脚本、重启并确认健康，然后报 `restored the previous release`，退出码非 0。

5）装完立即按第二节 2.3 ③ 的第 3–4 步核对名单、执行已批准的迁移（`--apply` 会自己重启、确认健康并核对后端连在批准的库上；结果按 2.3 ④ 处理）。

## 六、装完验证

1. 进程：`pm2 jlist` 里 `metasheet-backend` 的 `pid` 变了、`restart_time` 比装前大。
2. 健康：`curl.exe http://127.0.0.1:8900/health` 返回 200。
3. 迁移：再跑一次 `node .\metasheet-r88-test-package.mjs migrations <安装根目录>`，`pending` 为 `[]`（或第二节核查 SQL 7 行全 `t`）。
4. 前端入口：`<安装根目录>\apps\web\dist\index.html` 引用的 `assets/index-*.js` 与 `check` 输出的 `packagedIndex` 对应。浏览器 Ctrl+F5 强制刷新。
5. 功能抽查（只看界面，不做生产写入）：
   - 多维表首页能列出多维表（验证 `created_by` 迁移）；顶栏有分组菜单、账号菜单和「最近」，换账号后「最近」不串（#7117 #7119 #7122）。
   - 宜搭配置：组织 ID 可以不填（#7081）。「保存连接」不再 404（#7163）**这一项不在这里验**：开关关着时这条路由本来就不生效，挪到第九节 9.2 第 6 步，在 Harold 批准、现场打开开关并核对生效之后再验。
   - 任务列表、任务详情切换账号后不残留上一个账号的数据（#7101）。
   - 考勤导出时区、夜班预览（#7047）。
   - 跨批次沿用（#7165）：只在合成/测试项目上验，先拉子组件、填材料类型等人工字段并保存，再改拉上级组件，已填值应仍在填写视图里。**不要在正式项目上重拉验证。**
6. 回读 `output\r88-test-backup\<摘要>\backup.json` 确认备份存在，别删。

### 6.1 装后单独开启云课堂（学习中心）

安装器保持原配置。统一新包打包时，将 `docs/operations/` 下的 `r88-elearning-switches.cjs` 和 `r88-elearning-readonly.sql` 与本说明放在同一目录。已发布的 R88 v15 另取这两份配套文件，无需重装。工具只将 `ELEARNING_ENABLED` 设为小写字面值 `true` 或 `false`，不修改宜搭、课程内容、通知等其他键。

**先做只读核对**

1. 等装包、迁移及装后验收结束。与协调者确认重启窗口，期间不要同时运行宜搭开关工具、安装、迁移或回退。在安装根目录用管理该服务的 Windows 账号打开 PowerShell，保存根目录后切到工具目录。以下假设后端健康端口为 `8900`，如有不同请填实际端口。

   ```powershell
   $root = (Get-Location).Path
   Set-Location -LiteralPath (Read-Host '输入工具目录的完整路径')
   node .\r88-elearning-switches.cjs show "$root"
   ```

2. 现场核对 `effectiveFile`。根目录的 `app.env` 优先，缺少时才用 `docker\app.env`。检查 `status=online`、`fileCaseConflicts` 为空、`fileSwitches.ELEARNING_ENABLED` 至多一项。工具只接受唯一的 `metasheet-backend`，工作目录及入口脚本都要属于该安装。发现重名、配置键大小写冲突、重复行或 `notifications.anyOn=true` 时先停下核实，不要绕过。通知可能触发外发。
3. 记录 `switches`、`switchCaseVariants`、`otherKeys` 和 `otherKeysDigest`。若总开关在配置和进程中都已为 `true` 且没有相反大小写值，直接验收。若 `content.running` 或 `content.configured` 为 `false`，分别表示进程或文件未确认 `ELEARNING_CONTENT_ENABLED=true`。**总开关可以单独打开，但学员课程列表要求内容开关也已生效。** 缺少时记录阻塞，另行确认变更范围。不要自行补开其他键。
4. 请现场数据库管理员在已核实为当前后端所用的 PostgreSQL 库执行 `r88-elearning-readonly.sql`，整份运行。脚本只读、最后回滚，只给总数。缺表、查询失败或仍有待迁移项时停下核查，不在此步骤迁移。`no_active_org` 是无有效组织的活跃账号数，`multiple_active_orgs` 是多组织账号数。角色计数只统计直接分配的角色。`enabled_orgs` 和 `self_study_candidates` 是全库汇总，不能证明某个账号已经可用。

**开启及回退**

经批准后，在上面的同一窗口执行。开关是整个后端的配置，课程和应用状态按组织核对。确保配置目录只有运维人员可读。

```powershell
node .\r88-elearning-switches.cjs apply on "$root" 8900
if ($LASTEXITCODE -ne 0) { throw '开启未确认，先核对现场状态及备份' }
node .\r88-elearning-switches.cjs show "$root"
```

工具先在生效文件旁独占创建 `app.env.before-elearning-<时间>-<进程号>`，逐字节核对备份，再写总开关。备份含敏感配置，仅留现场。工具按 PM2 数字 ID 重启后端，若 Windows PM2 记录里有旧大小写键，可能多次重启以统一值。要求最后一行 `OK`、新进程亲自应答 `/health` 200、文件及 PM2 各种拼写的总开关均为 `true`，其余键数量和摘要与开启前相同。

失败时先跑 `show`。若提示未改动，排除原因后再决定是否执行。若文件或 PM2 已改且开启前为关闭状态，先确认仍是原安装、备份可用且其他配置未变。用以下命令明确写入 `false` 并重启，后端已停机也可用。不要直接用整份旧备份覆盖后续改动，也不要只删除文件里的开关行。出现其他键变化、文件损坏或进程不匹配时保留备份，停止重试并报运维。

```powershell
node .\r88-elearning-switches.cjs apply off "$root" 8900
if ($LASTEXITCODE -ne 0) { throw '回退未确认，保留备份并报运维' }
node .\r88-elearning-switches.cjs show "$root"
```

确认开关各拼写均为 `false`、其他键摘要未变、健康检查 200，刷新后学习中心入口消失。回退不删除课程、账号、组织或学习记录。

**管理员与学员分别验收**

- 管理员和试用学员都要有有效的组织归属。平台管理员在「用户管理 → 所属组织」逐人核对，多组织账号切到课程所在组织后重新登录。缺归属、出现 `ORG_CONTEXT_REQUIRED` 或组织不明时，只记缺口。不要自动加入默认组织，这可能同时影响考勤名册。
- 管理员核对「插件」中 `plugin-elearning` 已激活，目标组织「应用 → 学习中心 → 云课堂安装」显示已启用。未安装或未启用时由获授权的管理员按「安装 → 启用」处理。已具备 `elearning:admin` 的管理员进入 `/admin/elearning`，确认标题「云课堂管理」。普通用户核对角色和「插件使用」均已开通，管理角色 `plugin_elearning_admin` 权限较大，学员使用 `plugin_elearning_viewer`（`elearning:read`）。此次开关操作不代办授权、安装或人员变更。
- 学员重新登录，在「我的应用 → 学习中心」进入 `/learn`。浏览器网络面板中核对 `GET /api/elearning/capabilities` 返回 200、`enabled` 和 `capabilities.content` 均为 `true`，`GET /api/elearning/me/courses` 返回 200。至少一门已发布课程的当前可见范围要覆盖该学员，界面显示「自学」，响应有 `access.kind=visibility`。只有指派课或空列表时，记录“自学未验过”。不要为验收在现场建课、指派或提交学习记录。
- 回报开关及内容状态、备份是否核验、健康检查状态、其他键摘要是否一致、SQL 汇总、两个角色的界面结果与接口状态码。不要回传配置文件、备份、原始日志、账号信息、地址或请求头。

## 七、回退

```powershell
node .\metasheet-r88-test-package.mjs rollback <安装根目录> 8900
```

回退做什么：持锁后、写任何文件之前逐个核对：当前文件必须仍是本包铺的（或已经是装前原样），有一个被改过、删掉就整体拒绝，报出文件名，什么都不写（`--dry-run` 也做同样核对）→ 从备份恢复后端/插件/脚本和 `index.html` → 重启并确认新进程 `/health` 正常。新铺的 `assets/*` 留着（不被引用，无害）。

**数据库不回退。** 已执行的迁移只加表、加列，回到 R87 的代码不读这些新表新列，照常运行。**不要**执行任何迁移的 down（其中 `create_meta_record_yjs_control` 的 down 会清空协同文档表）。

## 八、出问题怎么办

- `PM2 backend does not match the installation directory and entry script`：安装根目录选错，或这台机的后端不是从该目录启动的。用 `pm2 describe metasheet-backend` 核对 `script path` 与 `exec cwd`，不要绕过该检查。
- `Existing web asset collides with the package`：目标目录里有一个同名但内容不同的前端资源文件，安装器拒绝覆盖。先确认没有人工改动，再删除该文件后重试。
- `Could not confirm /health from the restarted PM2 backend`：后端没起来或健康检查不是本实例回的。看 `pm2 logs metasheet-backend --lines 100`，修复后重新 `install`（已恢复的上一个版本可继续用）。
- `PM2 backend is not online; install refused before any write`：后端在 PM2 里不是 `online`，没有写任何文件。先恢复后端再装。
- `Installed file changed after this package was installed; rollback refused before any write: <文件>`：装完后这个文件被改过或删掉了，回退没有写任何文件。先弄清是谁改的、要不要保留，找研发，不要手工绕过。
- `migrations` 报 `resolves a different database than the approved listing` / `target database cannot be confirmed` / `resolves no DATABASE_URL`：后端现在用的库与批准时列出的不是同一个，或确认不了后端用哪个库，没有写库。停下找研发，重新列名单、重新批准。
- `migrations` 报 `no longer resolves the approved target` / `secret file changed` / `not the one the backend was restarted with`（文件型密钥）：密钥文件指向的库与批准时不同，或在执行过程中被改动，没有写库。确认文件是对的之后重新列名单、重新批准。报 `restart before migrating failed; nothing was migrated`：迁移前的重启没成功，没有写库，先按 `pm2 logs metasheet-backend --lines 100` 恢复后端。
- `migrations` 报 `outside this package scope` 或 `do not match the approved list`：库里的待执行迁移与本包或批准名单不一致，没有写库。把输出里的名字报回来，等重新批准。
- 装完多维表首页报错：先看第六节第 3 条，多半是迁移还没执行。
- 装完页面白屏：用 `rollback` 先回到原版本，再带上 `install` 输出与 `pm2 logs` 报回来。

## 九、装完后手动打开宜搭正式表单推送（Harold 批准后，R-108）

owner 2026-12-11 决定：宜搭正式表单推送在 R88 装完、迁移完成之后，**经 Harold 批准，由现场手动打开**（决策登记册 R-108）。安装器不读写这些开关，也不往宜搭发送任何记录；每一条发送都由 owner 在界面里逐行确认、申请授权、单独提交。

### 9.1 要打开的 7 个开关（字面值 `true`）

| 开关 | 打开后能做什么 |
| --- | --- |
| `INTEGRATION_YIDA_OWNER_SEND_ENABLED` | 发送总开关：owner 在界面里依次「保存草稿 → 预览 → 确认并申请单次授权 → 提交此授权一次」，单行手动创建宜搭记录。关着时草稿、预览、授权、提交都会被拒绝。它不等于授权：仍要锚点 owner + 在岗集成管理员，一次授权只尝试一次，且有永久的创建去重。 |
| `INTEGRATION_YIDA_MULTI_TARGET_ENABLED` | 允许登记 1 号槽之外的目标（2 号槽起），用来绑报工、发料确认、项目号三张正式表单。每个槽各自封存凭据，**永久占用，不能改、删、换**（R-71：最多 6 个）。草稿可以从多维表或视图读取（按 owner 本人的读取与导出权限，最多扫描 2000 条、生成 100 行）。 |
| `INTEGRATION_YIDA_SHEET_SOURCE_ENABLED` | 1 号槽也能按多维表行建草稿。多目标打开时它不改变任何行为；打开它是为了让 1 号槽（物料表测试副本）也按表格行推。 |
| `INTEGRATION_YIDA_CONNECTION_TEST_ENABLED` | 「测试连接」：用填入的 appKey/appSecret 换一次令牌（只读，不保存）。绑新表必需。 |
| `INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED` | 测试连接时顺带读一次该表单的字段定义，字段映射两边都能下拉选。 |
| `INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED` | 「保存并命名这条连接」：同一宜搭应用的其它表单只填表单 ID（formUuid），凭据由服务器加密保管；可以更换、撤销。 |
| `INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED` | 宜搭配置面板自动保存没填完的内容，刷新后可以续填（不含任何凭据）。 |

**不打开**（不属于推送，保持现场原值，需要时另批）：

| 开关 | 是什么 | 为什么不开 |
| --- | --- | --- |
| `INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED` 和清单 `INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS` | 发料确认表的创建被宜搭确认后，把发料确认日期写回本地备料表 | 这是写客户生产表，与推送无关；按 `runbook-yida-issue-confirm-writeback-switch-20261108.md` 逐个目标另批 |
| `INTEGRATION_YIDA_RECONCILE_READ_ENABLED` | 切换前对账：只读分页查询一个目标里的旧记录，并登记为已存在 | 这是切换对账用的读取，不是推送；需要时按项目逐次另批 |
| `INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS` | 允许 2 号槽起的测试副本接收粘贴的（不绑表格行的）数据 | 正式表单只收绑定了表格行的数据，用不到它 |

### 9.2 怎么打开（现场操作员，Harold 批准之后）

前提：R88 已装好，第二节的迁移已执行（`migrations <安装根目录>` 的 `pending` 为 `[]`），第六节验证通过。以下命令都在安装根目录执行；`r88-yida-switches.cjs` 在解压后的包目录里（下面写成 `<包目录>`）。

**做法：** 运行中的后端用随包工具 `r88-yida-switches.cjs` 打开。它先核对 PM2 里的 `metasheet-backend` 确实是**这套安装**的：工作目录等于 `<安装根目录>`，入口脚本等于 `<安装根目录>\packages\core-backend\dist\src\index.js`，两者都对上才继续，否则什么都不动、退出码 1（PM2 里登记的若是另一套安装的同名后端，不会被重启）。然后从 PM2 读出这个实例自己的运行环境，只把 7 个键改掉，再 `pm2 restart <id> --update-env`；终端里的变量、配置文件里的其它键都不会带进后端。配置文件只是为了以后按现场脚本重启时开关不丢，所以只改实际生效的那一份。**不要**用现场启动脚本 `attendance-onprem-start-pm2.ps1` 来让开关生效：它会把整份配置文件连同当前终端的环境一起带进 PM2。

1. **记下当前状态（只读）**：

   ```powershell
   node <包目录>\r88-yida-switches.cjs show <安装根目录>
   ```

   输出里有：`switches`（后端进程里 7 个键现在的值，`null` 表示没设）、`otherKeys`（其它键的个数）、`otherKeysDigest`（其它键的摘要，不含任何值）、`effectiveFile`（现场启动脚本会读的那份配置文件）和 `fileSwitches`（文件里这 7 个键写的值）。把整段输出存下来。

2. **确认 222 上实际生效的是哪份配置文件**：

   ```powershell
   'rootAppEnv=' + (Test-Path .\app.env) + ' dockerAppEnv=' + (Test-Path .\docker\app.env)
   ```

   现场启动脚本先找安装根目录下的 `app.env`，没有才用 `docker\app.env`（`scripts/ops/attendance-onprem-start-pm2.ps1` 的 `Resolve-AppEnvFile`）。
   - `rootAppEnv=True`：生效的是根目录 `app.env`，改它。两份都在时，`docker\app.env` 不会被启动脚本读取，不要只改它。
   - `rootAppEnv=False dockerAppEnv=True`：改 `docker\app.env`。

   下面把要改的这份叫「生效文件」。

3. **先备份生效文件，再改**：

   ```powershell
   Copy-Item <生效文件> <生效文件>.before-yida-push
   ```

   用记事本打开生效文件，确保下面 7 个键**每个只有一行**、键名全部大写，值是小写的 `true`，不加引号、不加空格。文件里如果有这 7 个键的其它大小写写法（例如全小写），删掉那几行：Windows 上环境变量名不分大小写，现场启动脚本读到后面那行会覆盖前面的值。工具发现这种行会拒绝执行。已有这个键的改那一行，没有的加到文件末尾。按原编码（UTF-8）保存，不要动其它行。

   ```
   INTEGRATION_YIDA_OWNER_SEND_ENABLED=true
   INTEGRATION_YIDA_MULTI_TARGET_ENABLED=true
   INTEGRATION_YIDA_SHEET_SOURCE_ENABLED=true
   INTEGRATION_YIDA_CONNECTION_TEST_ENABLED=true
   INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED=true
   INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED=true
   INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED=true
   ```

4. **只重启后端，并且只让这 7 个键生效**：

   ```powershell
   node <包目录>\r88-yida-switches.cjs apply on <安装根目录> 8900
   ```

   工具先检查第 3 步：生效文件里 7 个键都已写成 `true`，否则不动、退出码 1。后端必须是 `online`。重启后等新进程 `online`，再逐项核对：7 个键都是 `true`；`otherKeys` 和 `otherKeysDigest` 都与重启前相同（也就是数据库连接等其它运行配置一个没变）；本机 `/health` 返回 200，并且这个应答必须来自刚重启的那个进程（工具通过系统连接表核对应答连接的进程号，应答后再读一次 PM2，必须仍是这个进程；本机别的进程在这个端口上应答 200 不算）。全部符合时最后一行是 `OK: only the seven YiDa switches changed (true); all … other keys unchanged; /health 200 from process <进程号>`，退出码 0。有任何一项不符就退出码 1：**停下，按 9.3 改回，报研发**（包括打开后后端起不来的情况）。

5. **再核对一遍**：

   ```powershell
   node <包目录>\r88-yida-switches.cjs show <安装根目录>
   curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:8900/health
   ```

   - `switches` 7 项都是 `true`；
   - `otherKeys`、`otherKeysDigest` 与第 1 步的输出完全相同；
   - 第二条命令输出 `200`。

   界面上：锚点账号退出后重新登录，按 Ctrl+F5 强制刷新，项目备料页的宜搭区应出现「打开单行 CREATE 确认（服务器已开通）」。

6. **开关生效后的验收**（原第六节「保存连接」一项挪到这里，因为开关关着时这条路由不生效）：在「宜搭表单配置」里用一张**测试**表单「测试连接」，再点「保存并命名这条连接」。应保存成功，不再出现 404（#7163）。用的凭据和表单按 Harold 的安排。

### 9.3 怎么改回去（后端在运行或已停机都适用）

后端打开开关后起不来（PM2 里是 `errored` / `stopped`、`/health` 不通），也按下面做；不要先用现场启动脚本重启，它会把整份配置和终端环境带进 PM2。

1. **先改生效文件**：把生效文件（9.2 第 2 步确认的那份）里这 7 行都改成 `=false`，并删掉这 7 个键的其它大小写写法的行（否则 Windows 上启动脚本下次重启时会被它改回 `true`，工具也会拒绝）；大写的 7 行本身**不要删**：现场启动脚本只读文件里写着的键，删掉的键在 PM2 里会保留旧值。也可以用 9.2 第 3 步的备份覆盖回去，再补上这 7 行 `=false`。
2. **再恢复后端**（只改这 7 个键，其它运行配置保留）：

   ```powershell
   node <包目录>\r88-yida-switches.cjs apply off <安装根目录> 8900
   ```

   工具同样先核对 PM2 后端属于这套安装，再检查第 1 步已做（文件里 7 个键都是 `false`，否则不动）。后端停机或崩溃时它也照做：用该实例原有的运行环境、只把 7 个键改成 `false`，执行 `pm2 restart <id> --update-env` 把同一实例拉起来（PM2 重启时是合并环境，删不掉一个键，所以写成 `false`；这几个开关只认字面值 `true`，`false` 就是关）。然后核对：新进程 `online`，7 个键都是 `false`，其它键个数和摘要不变，本机 `/health` 200 且由这个新进程应答。最后一行应为 `OK: only the seven YiDa switches changed (false); …; /health 200 from process <进程号>`。
   - Windows 上，如果 PM2 记录里还留着这 7 个键的旧的其它大小写写法（例如以前某次启动留下的小写 `…=true`），工具会再重启一次后端，专门把那条旧写法也改成 `false`（Windows 上一个进程环境里同名键只能带一种写法，所以要分两次）。这时会看到后端重启两次，属正常；`show` 输出的 `switchCaseVariants` 里这些旧写法应都是 `false`。`apply on` 同理。
   - 若输出 `the seven switches are recorded as false in PM2, but metasheet-backend did not come back online …`：开关在 PM2 记录里已经关了，但后端仍起不来，原因不在这 7 个开关。看 `pm2 logs metasheet-backend --lines 100`，报研发。
3. **核对**：按 9.2 第 5 步，`switches` 7 项都是 `false`，`fileSwitches` 7 项都是 `false`，`otherKeys`、`otherKeysDigest` 与打开之前（9.2 第 1 步）相同，`/health` 为 200。

### 9.4 在界面上绑三张正式表单（owner 本人，锚点账号）

规则（R-71）：
- 一个部署最多 6 个宜搭目标。
- 1 号槽是物料表（报工）的测试副本。2–6 号槽放项目号表、发料确认表的两张测试副本，以及报工、发料确认、项目号三张正式表单，按 owner 确认的先后入槽。
- **槽位永久，保存后不能改、删、换表单。**
- 每张正式表单第一次发送之前，先用它的测试副本发一次。

每张表单都在项目备料页「宜搭表单配置（不发送）」里走四步：

1. **表单信息与测试连接**：同一宜搭应用已经保存过连接的，选「使用已保存连接」，只填这张表单的 formUuid（表单 ID）；否则填 appType、formUuid、appKey、appSecret、systemToken、userId（组织 ID 选填）。点「测试连接」，通过后会自动读出这张表单的字段。需要复用时，点「保存并命名这条连接」。
2. **字段映射**：左边选备料字段，右边选宜搭字段。按表单类型对照仓库里的模板（`docs/development/takeover-beiliao-20260821/yida-legacy-templates/`）：
   - 报工（物料表）用 `material.json`：七项身份字段（项目号、图号、名称、规格、材质、版本、父组件）必须映射；
   - 发料确认用 `issue-confirm.json`：来源行标识、项目号；
   - 项目号用 `project-registry.json`：项目号。

   逐项核对组件 ID 与宜搭表单一致。
3. **预演**：看预演结果与宜搭表单字段一一对应。
4. **保存启用**：核对主要字段，勾选「我已对照宜搭表单逐项确认以上组件 ID」，点「确认并保存启用」。这一步会永久占用一个槽位。

三张都绑好后，在单行发送面板里点「读取目标列表」，应能看到各自的目标（应用 + 表单）。

### 9.5 第一条往正式表单真推（**每张表先请 Harold 当次确认**）

每张正式表单的第一条发送，都要先请 Harold 当次确认才能做；并按 R-71 先用这张表单的测试副本发一条、核对通过。确认后，由 owner 本人操作：

1. 在单行发送面板选这张正式表单的目标，数据来源选对应的多维表（或视图），点「保存服务端草稿（不发送）」。
2. 核对所选那一行和目标，勾选「我已核对目标与此行内容，知悉只尝试一次及结果未知不可重试的风险」，点「确认并申请单次授权（尚未发送）」。
3. 在 15 分钟内点「提交此授权一次」。提交后 30 秒内不刷新、不离开、不点别的。
4. 到宜搭里按业务键人工核对：
   - **恰有一条**新记录：成功；
   - 没有新记录：未成功，**不重试**，按授权号查看持久记录后报研发；
   - 多于一条：停下，报 Harold。
5. 结果不是 `acknowledged`（发送中或结果未知）时，这一行不再创建：先到宜搭核对，再按 `runbook-yida-first-send-20261104.md` S3 处理。
