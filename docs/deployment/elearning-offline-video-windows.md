# Windows 测试机离线安装云课堂视频存储

适用于已经部署 MetaSheet、对应 Node 运行依赖、PM2、反向代理和 PostgreSQL 的 Windows x64 测试机。选择带有 `install-cloud-course-video.bat` 的应用包。包内提供 PGSTY Silo、管理客户端 mcli、视频探测工具 ffprobe 和校验清单。内网 DNS、已有组织和测试账号沿用现场配置。

## 首次设置

1. 将 ZIP 和同名的 `.zip.sha256` 放在同一目录，校验 SHA-256，然后完整解压 ZIP。保留原 ZIP 与校验文件。
2. 用本机管理员终端进入解压后的包目录，把下面两个参数换成已安装的 MetaSheet 目录、实际 ZIP 路径。命令先走现有原地升级流程，校验包、应用数据库迁移、启动应用，然后配置视频存储。

   ```bat
   install-cloud-course-video.bat "C:\MetaSheet" "D:\Packages\实际包名.zip"
   ```

   已经升级到同一应用版本时，只传第一个参数即可配置或复查视频存储。

3. 在应用目录中由组织管理员安装、启用「学习中心」。老师发布一个 H.264 MP4 课程，开放报名，再用学员账号报名并播放。播放由应用授权，Silo 只监听本机回环地址。

安装器负责本机专用服务、私有桶、云课堂应用账号、HTTPS 信任和视频配额。已有外部 S3 存储的站点继续使用原来的桶。已存在但配置不完整的服务需要先由管理员辨认，避免把已有课程指向另一个空桶。

默认数据根目录为 `%ProgramData%\MetaSheet\CloudClassroomMedia`，其中的 `data` 保存视频对象，PostgreSQL 保存课程与视频对象的关联。首次安装默认每段视频上限 100 MiB，每个组织 5 GiB，沿用已配置的正整数配额。调高单段上限时，还需给反向代理的 `client_max_body_size` 预留表单开销。安装器从正在监听的后端进程识别 PM2 服务账号。若无法识别，可直接调用 `scripts\ops\install-elearning-silo.ps1` 并指定 `-AppRoot`、`-PayloadRoot` 和 `-BackendIdentity`，确保服务可以读取专用 CA 和媒体配置。若脚本提示存储已配置、需要重启，请由原 PM2 服务账号加载应用环境并重启后端。打开课程完成一次上传和播放后再交给老师使用。

## 升级和恢复

保留 PostgreSQL 数据库和安装器建立的独立持久目录，继续用原应用目录执行正常升级。重新运行视频安装器时复用既有桶、身份和证书。验收时从原学员账号进入升级前的同一门课程，重新播放原视频，核对文件大小和 SHA-256。新建课程或重新上传只能证明新写入可用，不能验证历史视频留存。

应用代码回退包覆盖应用与配置。制作可恢复备份时，按一致时间点保存 PostgreSQL、Silo 完整数据、专用凭据、证书及应用环境配置，限制备份访问。恢复时需要保留原应用路径、存储路径、服务账号的 Windows SID 和 NTFS 权限。换机器、盘符或账号需要单独迁移身份和权限。恢复后用原课程验证播放。不要在脚本、工单或截图中粘贴密钥。

## 在一次性测试机上验收升级

准备两个不同应用版本的 ZIP、相邻的 SHA-256 文件、测试 MP4，以及已启用学习中心的合成老师和学员账号。账号文件只保留在测试机。断开测试机对外联网，保留回环接口、应用本机反向代理和数据库。在提升权限的终端使用解压包内的 `scripts/ops/__tests__/elearning-offline-media.windows.tests.ps1`；参数和账号文件格式在脚本开头。

验收脚本通过安装入口应用第一个版本，让老师上传视频、发布课程，学员报名并播放；接着执行原地升级。升级后重新登录同一个学员，核对原课程、报名记录、对象引用和完整播放字节，再复查存储组件能重复安装。

## 构建测试包

在打包机用 `bash scripts/ops/elearning-offline-media-build.sh <新的组件输出目录>` 准备组件。将 `ELEARNING_OFFLINE_MEDIA_PAYLOAD_DIR` 指向该目录，再运行现有的 `pnpm build:multitable-onprem-package`。前端、后端和云课堂插件均须来自所选发布提交。包内的 Windows 安装命令只使用本地文件。

## 测试包维护

测试包使用 PGSTY Silo 20261112 的 Windows x64 发行版。Silo 和 mcli 的版本、来源以及发布归档的 SHA-256 在 `media-runtime/windows-amd64/PROVENANCE.json`，随附材料在同级的 `source` 目录。应用常规升级时沿用已经安装的 Silo 服务。要单独升级存储引擎，请先做一致备份，并在恢复副本上验证旧课程回放。[PGSTY Silo 发行说明](https://github.com/pgsty/silo/releases/tag/RELEASE.2026-11-12T00-00-00Z)
