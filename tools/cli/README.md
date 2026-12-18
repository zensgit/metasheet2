# MetaSheet CLI

`metasheet` 是备料实施人员使用的只读命令。它通过 MetaSheet HTTP API 查询确认台账、确认队列和交接进度。它不连接数据库、PLM 或 K3，也不推进交接、不初始化台账、不发送通知。

## 环境

- Node.js 20
- Windows 的登录会话保存在当前用户的系统凭据库。凭据库不可用时，登录在发出请求前失败，不会把令牌写成明文文件。
- 非敏感配置在用户主目录的 `metasheet/profiles.json`。每项保存实例根地址和预期组织。地址使用 HTTPS，不带 `/api`。

## 常用命令

```bash
metasheet config add demo --org demo-org
metasheet config use demo
metasheet auth login
metasheet org list
metasheet org use demo-org
metasheet auth whoami
metasheet doctor
metasheet stock status --project-no DEMO-01
metasheet stock queue list --project-no DEMO-01 --status pending
metasheet stock handoff status --project-no DEMO-01
metasheet stock handoff list --sheet demo-sheet
metasheet stock snapshot list --project-id demo-project
metasheet stock snapshot diff batch-002 --base batch-001
metasheet sheet list --base demo-base
metasheet field list --sheet demo-sheet
metasheet record list --sheet demo-sheet --limit 20 --filter fld_status=pending
metasheet record get rec_001 --sheet demo-sheet
```

`auth logout` 只删除当前环境的本地凭据，并说明服务端会话尚未撤销。

`projectNo`、`projectId` 和 `sheetId` 是不同标识。命令不会猜测它们的对应关系。记录筛选写成 `fld_` 开头的字段 ID 等于一个值，同一字段只能写一次，不使用字段的显示名称。`--base` 只在已经取回的数据表里筛选。

## 输出

`--json` 时标准输出只有一个 JSON 对象。诊断信息写到标准错误。脚本先看进程退出码、`schemaVersion` 和 `ok`。

交接未配置时，查询仍然成功，`handoff.state` 为 `not_configured`，步骤和「是否轮到我」为 `null`。确认台账未就绪时退出码是 6，不会把缺失报成零条。

「当前办理 / 轮到我」只表示交接游标上的办理人。它不表示字段可写，也不是审批结论。

## 退出码

| 码 | 含义 |
|---:|---|
| 0 | 查询完成。空队列、仍有待办、交接未配置都属于完成 |
| 1 | 本地或协议错误 |
| 2 | 参数或配置错误 |
| 3 | 未登录、会话失效或需要先改密码 |
| 4 | 权限不足或组织不符 |
| 5 | 资源不存在 |
| 6 | 台账未就绪、结果超限或不完整 |
| 7 | 超时、限流或服务不可用 |

## 开发

```bash
pnpm install --frozen-lockfile --filter @metasheet/cli...
pnpm --filter @metasheet/cli test
node tools/cli/dist/index.js --help
```
