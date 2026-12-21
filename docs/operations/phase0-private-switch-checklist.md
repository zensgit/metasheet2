# Phase 0 仓库切换 `Private` 前置核查与操作手册

本手册针对 `zensgit/metasheet2` 从 `Public` 切换为 `Private` 的真实生产链路制定，涵盖 **GitHub 套餐与分支保护/Ruleset**、**GHCR 镜像可见性与部署宿主机拉取凭据**、**GitHub Actions 私有分钟数水位** 三大必检项。

> **重要顺序**：请务必先合并本分支（使降频后的定时 Actions 在 `main` 生效），并完成下方 **步骤 1 ～ 步骤 3** 的核验后，再在步骤 4 点击 `Change visibility -> Make private`。

---

## 1. GitHub 套餐、Ruleset 与分支保护核查（防保护规则静默失效）

在 GitHub 个人账户下，**免费版（GitHub Free）的私有仓库不支持 Branch Protection Rules 和 Repository Rulesets**（切换为 `Private` 的瞬间，规则会被挂起失效，且仓库内的合规巡检工作流会报错）：

- [ ] **确认账号套餐**：打开 `https://github.com/settings/billing`，确认 `zensgit` 账号已处于 **GitHub Pro**（或已将仓库迁入开通了 **GitHub Team / Enterprise** 的 Organization）。
- [ ] **记录当前生效的保护策略（切私有后逐项复核仍为 `Active`）**：
  1. **Repository Ruleset**：`Main pull request approvals`（ID: `30027102`，针对 `refs/heads/main`，要求至少 1 个 PR 审批且新推送自动撤销旧审批 `dismiss_stale_reviews_on_push`）。
  2. **Classic Branch Protection（`main`）**：仓库内 [`attendance-branch-protection-prod.yml`](../../.github/workflows/attendance-branch-protection-prod.yml) 与 [`attendance-branch-policy-drift-prod.yml`](../../.github/workflows/attendance-branch-policy-drift-prod.yml) 会使用 `ATTENDANCE_ADMIN_GH_TOKEN` 定期校验 `enforce_admins.enabled=true` 与必需状态检查。
- [ ] **复核命令**（切换后在本机终端使用管理员 Token 执行）：
  ```bash
  gh api repos/zensgit/metasheet2/rulesets/30027102 --jq '{name, enforcement}'
  gh api repos/zensgit/metasheet2/branches/main/protection --jq '{enforce_admins: .enforce_admins.enabled, checks: .required_status_checks.contexts}'
  ```

---

## 2. GHCR 容器镜像可见性与生产/测试宿主机鉴权核查（最关键防断流项）

生产发布工作流 [`docker-build.yml`](../../.github/workflows/docker-build.yml)（第 1653 行）和手工发布脚本 [`deploy-attendance-prod.sh`](../../scripts/ops/deploy-attendance-prod.sh)（第 99 行）在目标服务器上执行 `docker compose pull backend web` 时，**不会在部署窗口内自动执行 `docker login ghcr.io`**，而是依赖宿主机已保存的 Docker 凭据（或此前公开镜像的匿名拉取）。

同时，发布预检脚本 [`docker-publish-preflight.mjs`](../../scripts/ops/docker-publish-preflight.mjs) 会强制校验两个镜像包的实际可见性必须与手动触发参数 `expected_visibility` 一致：
- `ghcr.io/zensgit/metasheet2-backend`
- `ghcr.io/zensgit/metasheet2-web`

### 切换前必做动作：
- [ ] **2.1 生成专用只读拉取 Token（切勿使用高权限全量 Token）**：
  - 在 GitHub `Settings -> Developer settings -> Personal access tokens -> Tokens (classic)` 创建一枚仅勾选 **`read:packages`** 权限的专用 Token（建议不设过短有效期或纳入季度轮换日历）。
- [ ] **2.2 在所有生产及 Staging 部署宿主机登录 `ghcr.io`**：
  - 登录生产宿主机（`DEPLOY_USER@DEPLOY_HOST`）及所有钉钉/考勤 Staging 宿主机，在**实际运行 `docker compose` 的系统用户**（若脚本中带 `sudo docker`，则还需在 `root` 下执行）写入凭据：
    ```bash
    echo "<GHCR_READ_PACKAGES_PAT>" | docker login ghcr.io -u zensgit --password-stdin
    # 验证 ~/.docker/config.json 已记录 ghcr.io 认证项
    grep -n "ghcr.io" ~/.docker/config.json
    ```
- [ ] **2.3 宿主机 Git 远端拉取方式核查**：
  - 若任何宿主机上存在本地代码检出目录（如 `~/metasheet2`）并通过 `https://github.com/zensgit/metasheet2.git` 匿名执行 `git fetch` / `git pull`（例如 [`deploy-ghcr.sh`](../../scripts/deploy-ghcr.sh)），仓库转 `Private` 后匿名 HTTPS 拉取将直接报错失败。
  - **处理方式**：将该目录 remote 切换为配置了只读 Deploy Key 的 SSH 地址（`git@github.com:zensgit/metasheet2.git`），或改用纯镜像摘要部署（不依赖宿主机 `git pull`）。
- [ ] **2.4 切换 GHCR 镜像包可见性并对齐发布参数**：
  - 在 GitHub Packages 页面将 `metasheet2-backend` 与 `metasheet2-web` 的 Package Settings 可见性均设为 **`Private`**。
  - 在宿主机实测拉取当前线上 SHA 镜像确认返回成功：
    ```bash
    docker pull ghcr.io/zensgit/metasheet2-backend:<当前线上40位SHA>
    docker pull ghcr.io/zensgit/metasheet2-web:<当前线上40位SHA>
    ```
  - **注意**：此后手动触发 `Build and Push Docker Images`（`docker-build.yml`）发版时，`expected_visibility` 下拉框必须选择 **`private`**（选 `public` 会被 `docker-publish-preflight.mjs` 以 `PUBLISH_VISIBILITY_MISMATCH` 安全拦截）。

---

## 3. GitHub Actions 私有分钟数水位与进一步降本建议

本分支已将全部 24 个定时（`schedule`）工作流中的 19 个高频项完成安全收敛（其余 5 项原本即为每周一次），所有契约测试与手动 `workflow_dispatch` 保持 100% 兼容：

| 工作流类别 | 调整前频率 | 调整后频率 | 月均运行次数变化 |
| :--- | :--- | :--- | :--- |
| `prod-health-probe-monitor.yml` | 每 5 分钟（`*/5 * * * *`） | 每 2 小时（`7 */2 * * *`） | `8,640 次/月` → **`360 次/月`** |
| `dingtalk-oauth-stability-recording-lite.yml` | 每 2 小时（`15 */2 * * *`） | 每日 1 次（`15 1 * * *`） | `360 次/月` → **`30 次/月`** |
| 5 个 Phase 5 / `monitoring-alert` 巡检工作流 | 每日 1 次（含 `main` push 重复全量跑） | 每周日 1 次（移除冗余非阻断 push） | `150+ 次/月` → **`~22 次/月`** |
| 12 个 Attendance 生产巡检与性能基线工作流 | 每日 1 次（36h 回溯窗口） | 每周日按序执行（192h 回溯窗口） | `360 次/月` → **`~52 次/月`** |
| 5 个既有周度工作流 | 每周 1 次 | 保持每周 1 次 | `~22 次/月` → **`~22 次/月`** |
| **定时后台任务合计** | — | — | **`~9,532 次/月` → `~486 次/月`（降幅 94.9%）** |

### 关于 PR 触发工作流的补充建议：
- 目前每次对 `main` 发起 PR 时，仍会并发触发约 15～25 个守卫工作流（包括 9 个包含 `windows-*` 双倍计费节点的跨平台验证工作流，如 `stock-prep-powershell51.yml`、`windows-pm2-startup.yml`）。
- **建议**：切换 `Private` 后的首周，在 `Settings -> Billing and plans -> Plans and usage` 观察 Actions 分钟数消耗速度；若日常 PR 密集（每日 > 5 个 PR），建议挂载 1 台 Linux + 1 台 Windows `self-hosted` Runner，即可实现私有仓库 CI 零额外账单。

---

## 4. 正式切换 `Private` 操作与切后 10 分钟冒烟清单

完成步骤 1～3 并合并本分支到 `main` 后：

1. 打开 `https://github.com/zensgit/metasheet2/settings`，滚动到底部 **Danger Zone -> Change repository visibility -> Change to private**。
2. **切后立即执行 4 项冒烟确认**：
   - [ ] 外部未登录浏览器隐身窗口访问 `https://github.com/zensgit/metasheet2` 返回 `404`（确认源码已不再公开暴露）。
   - [ ] 执行步骤 1 中的 `gh api` 命令，确认 Ruleset `30027102` 与 `main` 分支保护依然处于 `active` / `enabled`。
   - [ ] 在 GitHub Actions 页面手动 `Run workflow` 触发一次 `Prod Health Probe Monitor`，确认 `GITHUB_TOKEN` 在私有仓下读取运行历史正常绿灯。
   - [ ] 在生产/Staging 宿主机执行一次 `docker compose pull backend web`（不重启容器），确认私有 GHCR 鉴权畅通无阻。
