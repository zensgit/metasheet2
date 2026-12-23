# 宜搭：填写过程中刷新后继续 — 开发验证（2026-12-04，issue #7066）

> 设计见 `adr-yida-setup-drafts-20261204.md`。全部为合成值；CI 不连钉钉，不读客户数据。

## 1. 验收条目与对应测试

| issue 条目 | 测试 |
|---|---|
| 1 部分填写（未测试、未映射）后 F5 能恢复 | 前端 `StockPreparationYidaPreviewDraft.spec.ts`「1 · a half-filled form…」；后端 `yida-setup-draft.test.ts`「saves a half-finished form before any test or mapping」 |
| 2 恢复映射、控件、选项、预演数据、数量分配；提示继续/丢弃；区分三种状态 | 前端「2 · after F5 the mapping…」「1 · …尚未同步, then 草稿已保存」「another window saved first…」；后端「restores mapping, controls…」 |
| 3 按管理员/工作区/目标表单隔离；失权看不到；保存启用或丢弃后不再恢复 | 后端「isolation: another admin, a non-admin and another tenant are DENIED」「a draft for another command, or for a slot already saved and enabled…」「discard deletes it」；前端「3 · 丢弃草稿…」「3 · 保存启用 succeeding drops the draft」「3 · the server refuses the draft for this account…」；客户端「a DENIED draft reply ends the session」 |
| 4 只引用服务端保管的连接；无连接时提示重填凭据；存储/URL 不含凭据 | 后端「has no key that could carry a credential or a token」「only an active saved connection of this tenant is restored」「the stored row is one sealed envelope…」；HTTP「a reply carrying a credential-shaped key is refused」；前端「4 · credentials and tokens never reach the draft, browser storage or the URL」「4 · a draft naming a saved connection…」；客户端「refuses to send a credential-shaped key and refuses one in a reply」 |
| 5 恢复后重新校验；不占槽、不确认、不授权、不写宜搭 | 前端「2 · …the test and preview do not」（恢复只发 GET 状态与 GET 草稿）；后端「never touches YiDa, a slot, an approval or a credential table」 |
| 开关默认关 | 后端「switch …: DISABLED before any transaction」「every path is the generic 404 while the switch is off」；前端「switch off: no draft request」；`global-history-flag-manifest.test.mjs` |
| #7074 接线修复 | 后端「the owner router receives the saved-connection and setup-draft ports」 |

## 2. 命令与结果（WSL，Node 20）

| 命令 | 结果 |
|---|---|
| `pnpm --filter @metasheet/core-backend exec vitest run tests/unit/yida-setup-draft.test.ts tests/unit/yida-saved-connection.test.ts tests/unit/yida-saved-connection-reuse.test.ts` | 63 通过 |
| `pnpm --filter @metasheet/core-backend exec vitest run tests/unit/encrypted-store-probe.test.ts tests/unit/encrypted-store-census.guard.test.ts` | 65 通过 |
| `pnpm --filter @metasheet/core-backend exec tsc --noEmit -p tsconfig.json` | 通过 |
| `node --test scripts/ops/global-history-flag-manifest.test.mjs` | 96 通过 |
| `node --test scripts/ops/integration-guard-required-wiring-contract.test.mjs` | 64 通过 |
| `pnpm --filter @metasheet/web exec vitest run --watch=false tests/StockPreparationYidaPreviewDraft.spec.ts tests/StockPreparationYidaPreview.spec.ts tests/yidaInitializationClient.spec.ts tests/StockPreparationYidaOwnerSend.spec.ts` | 173 通过（新增草稿面板 9 项、客户端 4 项） |
| `vue-tsc -b`（apps/web） | 通过 |
| 后端 `tests/unit` 全量 | 本机 WSL 中途无响应，未取得结果；以 CI 为准 |

## 3. 没有做的

- 真库（PostgreSQL）集成测试本轮未跑：迁移只建表与索引，运行时 SQL 走单测的查询模型；`data-source-reseal-load-failed-realdb.test.ts` 已更新计数，由 CI 的真库工作流执行。
- 新前端草稿用例 `StockPreparationYidaPreviewDraft.spec.ts` 尚未加入 `scripts/ops/integration-guard-run-web-specs.sh`（其过滤词 `StockPreparationYidaPreview` 已能匹配到它）。
- 没有真浏览器走查，没有上机、没有部署。
