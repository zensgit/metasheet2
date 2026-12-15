# MetaSheet CLI 开发方案补遗

实现基线是 `93696a29d`（2026-12-15，`#7224`）。方案正文的审阅基线 `29920e662` 到这个提交之间，下列文件没有变化，正文里的行号仍然有效：

- `plugins/plugin-integration-core/lib/http-routes.cjs`
- `plugins/plugin-integration-core/lib/stock-preparation-confirmation-decisions.cjs`
- `plugins/plugin-integration-core/lib/stock-preparation-snapshot-reads.cjs`
- `plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs`
- `packages/core-backend/src/routes/auth.ts`
- `packages/openapi/dist-sdk/client.ts`
- `packages/core-backend/src/routes/stock-preparation-row-handoffs.ts`

首版仍只做方案第 1 节的 P0 和 P1。下面六条覆盖正文里容易实现错的地方。

1. 台账、队列、项目交接请求不抄 Web 客户端。不传 `tenantId`、`workspaceId`，也不传 `x-tenant-id`。队列成功不能代替交接授权。
2. 交接返回 `configured: false` 时，命令输出把步骤和「是否轮到我」写成 `null`，状态为 `not_configured`。服务端此时的 `isCurrentHandler` 是 `false`，不能原样转发。这个 200 发生在交接存储的 501 检查之前。
3. 交接已配置但没有游标时，服务端默认第 0 步。这不表示项目存在。
4. 行交接的 `available` 表示配置可用，或者还能看见历史批次。为真不能标成功能已启用。空列表不能标成全部办结。
5. 确认队列的响应有两层 `ok`。`byStatus` 可以出现 `unknown`。`rowCount`、返回行数和 `pending` / `confirmed` / `superseded` 三种计数不守恒时，命令返回 `INVALID_RESPONSE`，退出码 1。不要删掉未知状态再补零。
6. 「当前办理」只表示交接游标上的办理人。它不表示字段可写，也不是审批。步骤中文名用服务端的「备料填写」。

已登录请求只用 SDK 的 `request`。登录请求不带 Bearer。`auth logout` 只删除本地凭据，不调用 `POST /api/auth/logout`。
