# R88 测试包 — 安装与验证说明

包内应用内容取自冻结提交 `b4e7855108d9dbdb431c9992d7c4c944d2da9d92`（2026-12-11 01:36 合入的 #7165，当时的 main）。打包期间及之后 main 上的新合并**不在**本包里，本包以这个冻结提交为准。本包只用于测试，不是客户正式版本。

- 发布标签：`onprem-r88-test-20261211-v6`（Pre-release）。**取代 `onprem-r88-test-20261211` 及 `-v2` 到 `-v5`，这五版都不要装。** 应用内容（`payload/`、`manifest.json`）六版逐字相同，只换安装器与本说明。v2–v5 修了回退、离线安装、只执行批准名单、单会话执行、回执与核账（PR #7174 第 1–4 轮审阅）；v6 让文件型密钥也能迁移：执行时先在锁内让后端按当前密钥文件重启，确认文件内容在重启前后和执行时完全一致再迁移（第 5 轮）
- 适用对象：222 现场当前的 R87（部署清单 `r87-396b652651`，即提交 `396b65265`）；也可以装在 R87 测试包 v2（`f3e57be4b`）的测试机上
- 与 222 现场基线 `396b65265` 相比：116 个提交
- 依赖：与 `396b65265`、`f3e57be4b` 相比 `package.json` / `pnpm-lock.yaml` 均无变化，不需要重装 node_modules
- **数据库：有 5 个新迁移，`install` 不跑迁移。** 不执行迁移时多维表首页会报错，见第二节。迁移要 Harold 批准后，用安装器的 `migrations --apply` 执行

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

完整明细以 `manifest.json` 里 2089 个文件的哈希为准；应用内容只来自上面这一个冻结提交。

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

### 2.3 现场怎么做

1. **安装前只读核查**（不写库）。在数据库里执行，`applied` 为 `f` 的就是没执行的：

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

   预期：后 5 个是 `f`；前 2 个以实际结果为准。把 7 行结果（只要名字和 t/f）报回来。
2. **装完后只读列出待执行名单**（不写库）：

   ```powershell
   node .\metasheet-r88-test-package.mjs migrations <安装根目录>
   ```

   它做的事，任何一项不对就停、退出码非 0：
   - 确认安装根目录里的后端（`migrate.js`、连接与密钥相关的编译文件）就是本包铺的（没装本包会拒绝）；
   - 后端必须在 PM2 里 `online`；取 PM2 里这个运行中进程的环境（PM2 启动它时用的那份，进程运行期间不变；不用本机 PowerShell 的环境，也不另读 `app.env`），PM2 记录的两处环境值互相矛盾就停；
   - 后端的数据库连接是它启动时由自己的 `SecretManager` 读 `DATABASE_URL` 建好的。执行器用同一份进程环境、在同一目录下，通过**后端自己的编译代码**（`SecretManager` → 连接配置 → 连接池）解析连接，所以得到的就是后端进程环境里的那个库；解析不出连接就停；
   - 输出里的 `secretSource` 说明后端的 `DATABASE_URL` 从哪来：`env`（进程环境，222 预期是这种）或 `file`（`SECRET_PROVIDER=file` 且设了 `SECRET_FILE_PATH`）。`file` 时，运行中的后端连的是它**启动那一刻**文件里的库，列出时只能按当前文件解析，所以会同时输出 `"applyRestartsBackendFirst":true`：第 3 步执行时安装器会先让后端按当前文件重启（见下）；
   - Pending 名单里出现本包 7 个以外的名字就停。

   输出只有 `target`（目标库指纹：由后端解析出的连接与服务端库名、地址、端口算出的 16 位摘要，不含连接值）和 `pending`（迁移名）。`pending` 应正好等于第 1 步里 `f` 的那些；对不上就停下报回来。
3. **执行迁移需要 Harold 另批**，批之前不要执行。批准时写明第 2 步输出的 `target` 和要执行的迁移名（就是 `pending`）。批了以后：先备份数据库，再执行：

   ```powershell
   node .\metasheet-r88-test-package.mjs migrations <安装根目录> 8900 --target <target> --apply <名1>,<名2>,...
   ```

   `secretSource` 为 `file` 时，执行前在同一把锁内多做几步：记下密钥文件内容的 SHA-256 → 再列一次，当前文件必须仍解析到批准的 `target` 和名单（否则**不重启**、直接停）→ 重启后端并确认新进程 `/health` 正常（这时后端按当前文件连库）→ 文件内容必须与重启前完全相同 → 执行器连库前、建好连接后各核一次文件内容仍是这份。任何一步不符都不写库；判断看文件内容，不看修改时间。所以文件型密钥执行一次会重启后端两次（迁移前一次、提交后一次）。

   不写库就停的情况：上面第 2 步的任何一项不成立；后端现在解析出的库与 `--target` 不同；当时的 Pending 与 `--apply` 名单不**完全相同**（一个不多一个不少，顺序无所谓）。都通过后，迁移执行器在**同一个数据库会话**里：开事务 → 取与 Kysely 迁移器相同的迁移锁 → 读迁移账本，Pending 必须仍与批准名单完全相同 → 按名字顺序逐个执行获批迁移并写账本 → 提交。名单外的迁移不会被执行，名单对不上整批不做；整个过程只占一条数据库连接（`DB_POOL_MAX=1` 也能执行）。
   - 迁移文件随本包的后端 `dist` 一起铺上，所以只能装完再执行；装完到执行完之间多维表首页会报错，这段时间尽量短，别安排在 06:00 任务前后。
   - 不要直接在安装目录里跑 `node packages\core-backend\dist\src\db\migrate.js`：它不带 PM2 的环境，而且会执行目标库里**全部**待执行迁移。

   结果分四种，看输出与退出码：

   | 结果 | 输出 / 退出码 | 数据库 | 下一步 |
   | --- | --- | --- | --- |
   | 成功 | `"committed":true`、`"migrated":[…]`、`"restarted":true`，退出码 0 | 已迁移 | 第六节验证 |
   | 迁移没提交 | `Migrations not committed; the database is unchanged by this run: …`，退出码 1 | **没有变化**（迁移在一个事务里，任何一个失败整批回滚） | 记下报错里的迁移名和原因（不要贴连接串），**不要重跑、不要手工建表**，找研发 |
   | 提交状态未知 | `Commit state unknown: …`，同时输出 `"committed":"unknown"` 和 `"ledger"`，退出码 4 | 看 `ledger`：有 `executed` / `notExecuted` 时以它为准；是 `error`（例如后端现在指向别的库）时**仍然未知** | 执行器的回执缺失、截断、格式不对，或回执里的目标库不是批准的那个。安装器会先确认后端仍指向批准的目标库（指纹一致），才只读核对账本里获批的名字；对不上就不报账本结果。**不要重启、不要重跑**，把这段输出报回来，由研发确认后再定下一步 |
   | 迁移已提交、服务待恢复 | `Migrations committed; the database is NOT rolled back. Committed: …`，同时输出 `"committed":true`、`"migrated":[…]`、`"restarted":false`，退出码 3 | **已迁移，不会回滚** | 不要重跑迁移、不要做迁移的 down；按 `pm2 logs metasheet-backend --lines 100` 恢复后端服务（`pm2 restart metasheet-backend` 后确认 `/health`），把已提交清单报回来 |

4. 批准之前不能执行迁移的话，**先不要装本包**（R87 继续用），避免多维表首页和钉钉登录探测报错。

## 三、本包不做的事

- **跨批次人工字段的历史行恢复不在包内、不会自动执行。** #7165 只保证以后改拉上级 BOM 时沿用已填值；在此之前已经被停用、值没带过去的行，重拉也**不会**自动回填。恢复是现场操作，按 PR #7165「已受影响行的恢复」一节：先在经批准的只读窗口，用旧、新批次行标识、父子路径、图号、版本、材质、用量及修订历史核对配对，记录新有效行的记录版本；另获生产写入授权后，通过现有填写入口只补填确认遗漏且仍为空的值，提交前核对版本，版本变了或冲突就停下重新对照。**需 Harold 批准后人工执行**，本包和安装器都不碰这些数据。
- 不改任何开关：宜搭发送、项目删除、协同编辑等开关保持现场原值。
- 冻结提交之后 main 上的合并不在本包里。

## 四、包内文件

```
manifest.json                     冻结提交与每个载荷文件的 SHA-256
payload/                          2089 个应用文件（前端 dist、后端 dist、插件、运维脚本）
metasheet-r88-test-package.mjs    安装器（verify / check / install / rollback / migrations）
metasheet-r88-migration-runner.cjs  迁移执行器（由 migrations 调用，不单独运行）
web-dist-retain-assets.mjs        安装器依赖的前端产物校验
r88-test-install-and-verify.zh-CN.md  本说明
```

安装器只动安装根目录下的这几处：`apps/web/dist`、`packages/core-backend/dist`、`packages/openapi/dist-sdk/index.d.ts`、`plugins/plugin-integration-core`、`plugins/plugin-attendance` 的 `index.cjs`/`package.json`/`plugin.json`/`app.manifest.json`/`lib`，以及 5 个运维脚本。

## 五、安装

### 5.1 准备

1. Node.js ≥ 18（安装机已跑后端，通常已满足）。
2. PM2 里后端实例名必须是 `metasheet-backend`，且其工作目录 = 安装根目录、入口脚本 = `<安装根目录>/packages/core-backend/dist/src/index.js`。安装器会自己核对，不一致直接拒绝。
3. 先做第二节第 1 步的只读核查，并确认迁移已获批（见 2.3 第 4 条）。
4. 核对 ZIP 的 SHA-256，再解压到**安装根目录之外**的新目录，例如 `D:\pkg\r88-test`。**不要**解压进安装根目录。

```powershell
Get-FileHash .\metasheet-r88-test-20261211-v6.zip -Algorithm SHA256
# 与 metasheet-r88-test-20261211-v6.zip.sha256 中的值逐字比对
```

### 5.2 步骤

以下命令都在解压后的目录里执行，`<安装根目录>` 换成实际路径（例如 `D:\metasheet`）。

1）离线自检（不碰安装目录）：

```powershell
node .\metasheet-r88-test-package.mjs verify
```

期望输出含 `"verified":true`、`"files":2089`、`"frozenCommit":"b4e7855108d9dbdb431c9992d7c4c944d2da9d92"`。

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

5）装完立即按第二节 2.3 第 2–3 步核对名单、执行已批准的迁移（`--apply` 会自己重启并确认健康；结果按 2.3 第 3 条的三种情况处理）。

## 六、装完验证

1. 进程：`pm2 jlist` 里 `metasheet-backend` 的 `pid` 变了、`restart_time` 比装前大。
2. 健康：`curl.exe http://127.0.0.1:8900/health` 返回 200。
3. 迁移：再跑一次 `node .\metasheet-r88-test-package.mjs migrations <安装根目录>`，`pending` 为 `[]`（或第二节核查 SQL 7 行全 `t`）。
4. 前端入口：`<安装根目录>\apps\web\dist\index.html` 引用的 `assets/index-*.js` 与 `check` 输出的 `packagedIndex` 对应。浏览器 Ctrl+F5 强制刷新。
5. 功能抽查（只看界面，不做生产写入）：
   - 多维表首页能列出多维表（验证 `created_by` 迁移）；顶栏有分组菜单、账号菜单和「最近」，换账号后「最近」不串（#7117 #7119 #7122）。
   - 宜搭配置：组织 ID 可以不填；「保存连接」不再 404（#7081 #7163，真宜搭凭据和发送开关照旧另批）。
   - 任务列表、任务详情切换账号后不残留上一个账号的数据（#7101）。
   - 考勤导出时区、夜班预览（#7047）。
   - 跨批次沿用（#7165）：只在合成/测试项目上验，先拉子组件、填材料类型等人工字段并保存，再改拉上级组件，已填值应仍在填写视图里。**不要在正式项目上重拉验证。**
6. 回读 `output\r88-test-backup\<摘要>\backup.json` 确认备份存在，别删。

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
