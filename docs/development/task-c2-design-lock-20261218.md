# C2 多维表跨账号和组织的拖动隔离

## 行为约定

- 看板、时间线、甘特图、层级视图沿用日历的 `rowsOwnerGeneration`。账号或组织切换时，重建当前视图，取消旧手势。即使新账号能读到相同 ID 和版本的行，也不能继续原手势。甘特图卸载时移除全局鼠标监听。
- 同一身份下的普通行刷新保留当前拖动。新手势只可提交一次。
- 层级视图的父组件必须持有同一条记录的活动拖动状态。子组件可以从 `text/plain` 读取记录 ID，单凭这段文本无法更改父记录。
- 同步处理 `dragstart` 时保持源行位置稳定。下一动画帧确认仍可编辑且拖动有效，才显示根节点投放区。放下、取消、切换身份或卸载后清理待执行帧和投放区。
- 写入日期或变更父记录前，记录原表、视图、身份和行归属。每次等待写入、刷新或回读后重新核对，丢弃已失效操作的回复和提示。
- 离页回读通过独立的 `isCurrentRead` 检查选中项、所在页和操作有效性。保留页内直接选中、常规未找到提示及原有 `isCurrentEvidence` 逻辑。

## 验收

- 使用真实组件覆盖账号和组织切换、同一身份刷新、迟到的成功与失败、切换选中项、切换视图及卸载。迟到的旧版本不能覆盖已回到页内的新版本。
- 用 Chromium、Firefox、WebKit 和真实数据库验证四个视图。旧手势零写入，新手势一次写入，版本只增加一。层级视图另验拖回根节点及快速结束拖动。
- 复核工作台、四视图、日历和外部上下文同步的既有用例。

```sh
pnpm --filter @metasheet/web exec vitest run --watch=false tests/multitable-workbench-view.spec.ts --maxWorkers=1 --minWorkers=1
pnpm --filter @metasheet/web exec vitest run --watch=false tests/multitable-hierarchy-view.spec.ts tests/multitable-gantt-view.spec.ts --maxWorkers=1 --minWorkers=1
pnpm --filter @metasheet/web exec vitest run --watch=false tests/multitable-external-context-sync.spec.ts --maxWorkers=1 --minWorkers=1
pnpm --filter @metasheet/web exec vitest run --watch=false tests/multitable-kanban-view.spec.ts tests/multitable-timeline-view.spec.ts --maxWorkers=1 --minWorkers=1
```
