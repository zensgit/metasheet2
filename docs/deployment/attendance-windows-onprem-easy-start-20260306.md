# Attendance Windows 本地部署（极简照做版）

目标：按顺序复制命令即可完成部署（不使用 Docker，Windows Server + Ubuntu VM）。

## 1) 在 Ubuntu 安装依赖（一次性）

```bash
sudo apt-get update
sudo apt-get install -y curl git build-essential nginx redis-server postgresql postgresql-contrib
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pnpm pm2
```

## 2) 解压安装包并准备环境文件

```bash
sudo mkdir -p /opt/metasheet
sudo chown -R "$USER":"$USER" /opt/metasheet
# 把你们交付的安装包解压到 /opt/metasheet（示例）
tar -xzf metasheet-attendance-onprem-<version>.tgz -C /opt
# 如果拿到的是 Windows 友好的 zip 包：
# unzip metasheet-attendance-onprem-<version>.zip -d /opt
# 若解压后目录带版本号，重命名为 metasheet
mv /opt/metasheet-attendance-onprem-* /opt/metasheet 2>/dev/null || true
cd /opt/metasheet
cp docker/app.env.example docker/app.env
# 或直接用已准备好的考勤生产模板：
# cp docker/app.env.attendance-onprem.template docker/app.env
# 或直接用“只需改3项”的部署草案：
# cp docker/app.env.attendance-onprem.ready.env docker/app.env
# 然后把其中所有 change-me 替换为真实值
```

编辑 `docker/app.env`，至少填这些值（必须改成你自己的）：

```env
NODE_ENV=production
PRODUCT_MODE=attendance
DEPLOYMENT_MODEL=onprem
HOST=127.0.0.1
PORT=8900
JWT_SECRET=<strong-random-secret>
POSTGRES_PASSWORD=<strong-db-password>
DATABASE_URL=postgres://metasheet:<strong-db-password>@127.0.0.1:5432/metasheet
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
ATTENDANCE_IMPORT_REQUIRE_TOKEN=1
ATTENDANCE_IMPORT_UPLOAD_DIR=/opt/metasheet/storage/attendance-import
ATTENDANCE_IMPORT_CSV_MAX_ROWS=100000
```

如需可直接复用的生产模板（含校验命令）：

- [attendance-onprem-app-env-template-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-onprem-app-env-template-20260306.md)

创建上传目录：

```bash
mkdir -p /opt/metasheet/storage/attendance-import
```

## 3) 先创建数据库（必须）

部署不会自动创建数据库，只会 migration 建表。

```bash
sudo -u postgres psql <<'SQL'
CREATE USER metasheet WITH PASSWORD '<strong-db-password>';
CREATE DATABASE metasheet OWNER metasheet;
GRANT ALL PRIVILEGES ON DATABASE metasheet TO metasheet;
SQL
```

## 4) 配置 Nginx

```bash
cd /opt/metasheet
sudo cp ops/nginx/attendance-onprem.conf.example /etc/nginx/sites-available/metasheet-attendance.conf
sudo ln -sf /etc/nginx/sites-available/metasheet-attendance.conf /etc/nginx/sites-enabled/metasheet-attendance.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl restart nginx
```

## 5) 一键部署 + 初始化管理员 + 健康检查

```bash
cd /opt/metasheet
chmod +x scripts/ops/attendance-onprem-deploy-easy.sh

ENV_FILE=/opt/metasheet/docker/app.env \
API_BASE="http://127.0.0.1/api" \
ADMIN_EMAIL="admin@your-company.local" \
ADMIN_PASSWORD="<StrongPasswordAtLeast12Chars>" \
ADMIN_NAME="Administrator" \
scripts/ops/attendance-onprem-deploy-easy.sh
```

该命令会自动执行：

1. 环境检查
2. 安装依赖 + build
3. migration 建表
4. 启动后端（PM2）
5. 初始化管理员账号与权限
6. 健康检查

如果部署脚本没有把 migration 跑完，或者你手工覆盖安装包后想先单独补跑数据库迁移，就先在 Windows 侧执行：

```powershell
.\run-migrate.bat
```

常见需要补跑的情况：

- `POST /api/attendance/leave-types` 之类接口返回 `503`
- 健康检查能过，但考勤配置类接口提示表不存在

先跑一次 `run-migrate.bat`，再继续验收或重试部署。

## 5.1) 网络/网关自检（客户内网有安全网关时）

如果客户端到服务器之间隔了安全网关 / WAF / 代理，先按
`docs/deployment/multitable-windows-onprem-easy-start-20260319.md` 第 9a 节「网络/网关要求」确认
放行规则（原生 `DELETE`/`PATCH`、`/api/*` 不做 XSS/SQL 注入内容检测、不改写错误页也不给响应体
加 NUL 填充、`/socket.io` 与大文件上传不截断限速、透传 `X-Request-ID`）。

放行后用同一份自检脚本验证，脚本随 multitable on-prem 包发布，单文件、无需 Node：

```powershell
# Windows 终端（Windows PowerShell 5.1 自带）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  .\scripts\ops\multitable-onprem-network-selfcheck.ps1 -BaseUrl http://<你的服务器地址>
```

```bash
# Linux / WSL / Git Bash
bash scripts/ops/multitable-onprem-network-selfcheck.sh --base-url http://<你的服务器地址>
```

每项检查打印一行 `PASS|FAIL|SKIP|WARN <项号> <名称> status=<状态码> <原因>`，之后是
`SUMMARY pass=.. fail=.. warn=.. skip=.. exit=..`，最后一行是
`SIGNOFF checks1-5=PASS|NOT_MET auth=<anonymous|token> ...`；输出不含地址和令牌，可整段粘贴。
在客户内网机器上跑一次、在服务器本机再跑一次（或加 `-SelfTest` / `--selftest` 跑回环地址）：
只有内网路径 FAIL 的那几项就是网关拦截的项，把项号、时间和请求 id 交给网络管理员。

交付签收不能只看 `fail=0`：两侧都要带令牌（环境变量 `MULTITABLE_SELFCHECK_TOKEN`）运行，
第 1–5 项逐项 PASS、最后一行为 `SIGNOFF checks1-5=PASS auth=token`，并留存两次的完整逐项输出；
细则见 `docs/deployment/multitable-onprem-customer-delivery-checklist-20260319.md` 与上面 9b 节。

## 6) 打开系统

- 页面：`http://<你的服务器IP>/attendance`
- 登录：上一步 `ADMIN_EMAIL / ADMIN_PASSWORD`

## 7) 日常更新（照抄）

```bash
cd /opt/metasheet
ENV_FILE=/opt/metasheet/docker/app.env \
REQUIRE_ATTENDANCE_ONLY=1 \
scripts/ops/attendance-onprem-update.sh
```

`attendance-onprem-update.sh` 默认会自动跑 migration。只有在你显式设置 `RUN_MIGRATIONS=0`、跳过脚本，或遇到上面的 `503` / 表不存在情况时，才需要手工执行 `run-migrate.bat`。

## 8) 快速自检（照抄）

```bash
cd /opt/metasheet
SERVICE_MANAGER=auto \
CHECK_NGINX=1 \
scripts/ops/attendance-onprem-healthcheck.sh
```

如需“部署后 30 分钟完整验收命令”：

- [attendance-onprem-postdeploy-30min-verification-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-onprem-postdeploy-30min-verification-20260306.md)

---

如需完整版（含 systemd、回滚、扩展模块）见：

- [attendance-windows-onprem-no-docker-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-windows-onprem-no-docker-20260306.md)

如需 Windows Server + WSL2 专项部署步骤（含端口转发）见：

- [attendance-windows-wsl-onprem-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-windows-wsl-onprem-20260306.md)
  - 其中包含一键脚本：`scripts/ops/attendance-wsl-portproxy-refresh.ps1`
  - 以及开机自动刷新任务脚本：`scripts/ops/attendance-wsl-portproxy-task.ps1`
  - 复制执行命令版：`docs/deployment/attendance-windows-wsl-direct-commands-20260306.md`
  - 参数集中填写版：`docs/deployment/attendance-windows-wsl-customer-profiled-commands-20260306.md`

如需“只发安装包、不拉代码”的规范与升级命令，见：

- [attendance-onprem-package-layout-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-onprem-package-layout-20260306.md)

如需先在发布机生成 `.tgz` 安装包，再发客户现场部署，也用同一文档里的 `package-build` / `package-verify` 命令。

上线当天执行建议配套文档：

- [attendance-go-live-checklist-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-go-live-checklist-20260306.md)
- [attendance-uat-signoff-template-20260306.md](/Users/huazhou/Downloads/Github/metasheet2/docs/deployment/attendance-uat-signoff-template-20260306.md)
