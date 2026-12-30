# B2 · 备料离线镜像包

仅验证 Linux amd64、Docker Engine 和 Compose v2，首个组合用 PostgreSQL 15 Alpine、Redis 7 Alpine、同一提交的 Backend 与 Web。保留预发文件。四项验收均需独立证据。

| 项目 | 验收 |
|---|---|
| 构建 | 在已准备四个镜像的构建机运行 `bash scripts/ops/stock-prep-offline-build.sh <完整镜像提交> <新目录>`。核对应用的 OCI revision、平台与四个镜像的内容 ID。拒绝缺件、错误版本、架构不符、覆盖原目录或导出失败。只导出指定镜像和运行文件，不能复制工作区环境或密钥。 |
| 交付 | 目标机核对从可信渠道取得的清单摘要，再以包内 `sha256sum -c --strict SHA256SUMS` 校验传输。摘要校验只用于完整性，不能代替发布方身份验证。必须验证清单项齐备。 |
| 编排 | 每个实例使用不同的 Compose 项目名、端口、凭据与持久卷。禁止镜像拉取或现场构建。卷覆盖数据库、Redis 与后端附件。Web 镜像已内置 nginx 配置，工具随后端镜像交付。 |
| 实测 | 断网且空缓存的独立环境，确认空间足够，加载后重新比对四个镜像 ID 和平台。验证工具可脱离源码运行，记录归档大小和步骤耗时。未取得实际镜像或只有模拟测试时不签交付。 |

B2 不启动服务。B3 单独负责安装、检查配置、迁移与业务就绪，B4 验证备份和还原。禁止在共享实例清缓存或重置数据。仅用合成输入，禁止现场访问和外部写入。

## 本地复演

1. 在独立构建环境用下方命令准备候选。核对镜像标签与 OCI revision。构建成功不代表已发布镜像。构建机再次比对本机内容 ID 只能证明本机标签未漂移。
2. 包目录只读，实例配置放包外。核对可信清单摘要和所有文件后，在包目录运行 `bash verify-images.sh --check`。单独传递 `SHA256SUMS` 的可信摘要，不能信任未经核对的脚本。禁止追加 .env 或 Compose 覆盖文件。
3. 仅在全新独立目标环境装载 `images.tar`。装载后运行 `bash verify-images.sh --loaded`，检查每个镜像的平台、内容 ID 和两端应用版本。旧实例有同名镜像时不能直接覆盖。
4. B3 需显式指定 `-p`、`-f compose.yml` 与独立实例配置，排除当前 shell 同名变量，核对最终四个镜像。检查端口、空间和凭据，数据库密码限定为独立生成的十六进制值。先迁移后启应用，备料来源、项目表及角色需要另行核准配置。

本包仅覆盖普通上传与多维表附件。生产模式下审批附件需要专用 S3 兼容存储，本地挂载不能代替该依赖。未配置时维持原有拒绝策略。


## 准备应用镜像

构建机另需 Git、Bash、GNU 工具和 Python 3。仅在专用构建机上操作，先确认目标标签未被使用。用完整提交导出构建上下文，避免将本地改动或已跟踪的环境文件带入镜像。预先准备并核准两个基础服务镜像。下面的两个应用构建可联网，离线目标只接收审核后的包。

```bash
set -euo pipefail
sha=$(git rev-parse --verify 'HEAD^{commit}')
for service in backend web; do
  file=backend
  if [[ $service == web ]]; then file=frontend; fi
  bash scripts/ops/stock-prep-offline-context.sh "$sha" |
    docker build -f "Dockerfile.$file" --build-arg VCS_REF="$sha" --build-arg BUILD_IMAGE_TAG="$sha" \
      --build-arg BUILD_IMAGE_SOURCE=https://github.com/zensgit/metasheet2 \
      --build-arg BUILD_CREATED="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      -t "ghcr.io/zensgit/metasheet2-$service:$sha" -
done
bash scripts/ops/stock-prep-offline-build.sh "$sha" "../offline-$sha"
```

构建上下文排除 `.env` 和 `.env.*`。打包时再用标准库读取 Docker save 的 manifest.json，对照四个镜像名并逐层检查文件名，连后来被删除的环境文件也要拦下。层压缩格式无法解析时停止。文件名检查不覆盖硬编码的值，也不能代替发布前的密钥审查。构建机的 Python 检查器无需随包交付。
