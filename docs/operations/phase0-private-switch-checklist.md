# MetaSheet 主仓切换为私有仓库

本清单适用于个人账户下的 `zensgit/metasheet2`。合并代码只会更新文件和工作流。仓库、后端镜像和前端镜像各有独立的可见性设置。变更前分别取得负责人批准，安排有回退能力的维护窗口。

## 1. 确认主线和权限

- [ ] 将准备改动合入 `main`，确认根目录的 [LICENSE](../../LICENSE) 和[生产健康检查](../../.github/workflows/prod-health-probe-monitor.yml) 已更新。保留当前部署版本及上一个可回退的镜像摘要。
- [ ] 在 [GitHub 计费设置](https://github.com/settings/billing) 确认账号套餐支持私有仓库的保护分支和规则集。个人仓库需要 GitHub Pro 或支持这些能力的更高套餐。
- [ ] 核对协作者、部署密钥和 GitHub App 对私有仓库的访问范围。此前公开的提交、已有副本和公开分叉不会随切换消失。
- [ ] 核对 Actions 的工作流权限和自动创建 PR 的仓库设置。Phase 5 基线轮换使用仓库默认权限，回归任务使用工作流声明的权限。若策略不允许自动创建 PR，请先确认维护方案，勿直接放宽仓库默认权限。
- [ ] 核对 `Main pull request approvals` 规则集只作用于 `main`，要求 1 个审批、推送后撤销旧审批、最后一次推送者之外的人批准，无绕过人员。记录传统分支保护的管理员强制执行状态及[必需检查清单](../../scripts/ops/attendance-main-required-checks.txt)。

在已检出候选版本的可信终端运行以下只读检查。需要 Node.js、Bash、jq 和已登录的 GitHub CLI。使用能读取仓库管理设置和两个包元数据的账号。不要把凭据或完整 CLI 调试日志贴到工单。

```sh
node scripts/ops/private-repo-preflight.mjs before
```

脚本只读取 GitHub，比较同一个 `main` 提交里的授权声明与监控工作流，复用[分支策略检查](../../scripts/ops/attendance-check-branch-protection.sh)和[发布包检查](../../scripts/ops/docker-publish-preflight.mjs)。`before` 要求仓库仍为公开，两个镜像均已私有。可在准备过程中多次运行。任一 `blocked` 或 `unknown` 都返回退出码 1，参数错误返回 2。读取权限不足时请有权限的负责人复核。退出码 0 仅表示自动检查通过，仍须完成手工检查。

## 2. 确保主机仍能拉取代码和镜像

- [ ] 在生产和预发布环境逐台确认实际执行部署的系统用户。依赖 `git fetch` 的主机需要只读 Deploy Key 或已授权的私有仓库读权限。确认 `git ls-remote origin HEAD` 使用的是授权身份。匿名拉取在公开时也可能成功。
- [ ] 使用凭据管理器向实际的 Docker 用户配置 GHCR 只读权限。若采用 GitHub 经典令牌，只授予必要的 `read:packages` 权限，通过 `docker login ghcr.io --password-stdin` 输入。不要输出 Docker 配置文件或令牌。
- [ ] 经批准后，在 GitHub Packages 中分别将 `metasheet2-backend`、`metasheet2-web` 设为私有。检查包与仓库的权限继承、发布工作流访问权限。后续手动发布的 `expected_visibility` 选 `private`。
- [ ] 在各主机用实际部署用户拉取两个线上镜像和上一个可回退版本，核对摘要，保持现有容器运行。任一拉取失败，先恢复读取权限并重新验证，暂停后续切换。

## 3. 保留告警并核对 Actions 预算

按 30 天估算，当前 24 个定时工作流中，17 个从每天改为每周，钉钉稳定性检查从每 2 小时改为每天，原有 5 个周任务保持不变。考勤看板回溯 192 小时。定时触发约从 9,531 次降至 8,764 次。手工触发、PR 检查、重试及每次运行的计费分钟需另算。

- [ ] 生产健康检查保持每 5 分钟一次，连续 3 次失败后告警，正常调度下约需 10–15 分钟。每 12 次连续失败发送一次心跳，连续 2 次成功后关闭告警。调度延迟可能延长时间。
- [ ] 单此工作流每 30 天约调度 8,640 次。切换前核对私有 Actions 预算和用量告警，保证切换期间有独立监控。未确认预算或替代执行能力时暂停。
- [ ] 默认使用 `ubuntu-latest`。可为私有仓库的 `main` 配置专用外部 Linux 运行机，按[健康检查手册](../development/prod-health-probe-monitor-runbook-20260714.md)设置 `MS2_PROD_HEALTH_RUNNER`。确认运行机在线、隔离、可访问所需服务。标签不可用时作业会排队。
- [ ] 再次运行 `before`，检查全部自动项及手工项，记录结果和时间。

## 4. 切换与复核

由负责人在 [仓库设置](https://github.com/zensgit/metasheet2/settings) 的 Danger Zone 中选择 Change repository visibility → Change to private。切换后立即运行以下命令。

```sh
node scripts/ops/private-repo-preflight.mjs after
```

- [ ] 确认登录的授权成员能读取仓库，未登录窗口不能读取。确认规则集、管理员保护和必需检查仍生效。
- [ ] 在 `main` 手动触发一次 `Prod Health Probe Monitor`，确认本次与下次定时作业均正常结束，能读取运行历史。
- [ ] 复核各环境 Git 与镜像拉取、发布应用和正常 PR 检查。切换首周查看计费用量与失败告警。

若复核失败，暂停发版并保持现有服务运行。先修复权限、保护规则或运行机配置，再重跑检查。恢复公开可见性会再次公开源码，须另行取得明确批准。
