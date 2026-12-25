# 新人视频培训与考试

培训管理员在云课堂管理页发布一门视频课，预览新人范围并启用规则。之后，新员工入职或补录入职日期时，学习中心会自动指派课程。管理员可在同一页查看未开始、学习中、待阅卷、通过、未通过及撤销记录。

[管理端示例](../../artifacts/elearning-onboarding/training-admin.png) · [手机端示例](../../artifacts/elearning-onboarding/training-mobile.png) · 两张截图均使用合成数据。

## 培训人员怎样操作

1. 确认本组织已启用学习中心。培训管理员需要 `elearning:admin`，学员需要 `elearning:read` 和相应的应用访问权限。规则不授予角色或修改人员资料。
2. 在 `/admin/elearning` 上传 MP4，设置及格分、尝试次数和题目，或选用已发布的考试。参加方式选「新人培训」，点击「发布并设置新人培训」。已有的有效视频考试课程可以直接在「新人培训」中选择。
3. 选择入职起始日和指派后的完成天数。默认今天和 7 天。按上海日历日筛选，起始日当天包含在内，首次配置最多回看 90 天，期限可设 1 到 365 天。期限从实际指派时起算，每天 24 小时。仅已开放且未结束的考试可用于指派，考试本身的开放时间仍然有效，长期培训应避免选即将结束的考试。
4. 预览可指派人数，核对缺少入职日的人数，然后确认启用。发布课程本身不会自动指派。启用后等待下一轮扫描，或点击「立即指派一批」。
5. 学员在 `/learn` 打开课程。服务端按现有视频策略核算有效观看时长，达到 90% 后允许开考。客观题自动计分，包含主观题时沿用人工阅卷。成绩未公布时记录只显示状态。
6. 培训管理员打开「培训记录」查看学员、指派时间、截止时间、完成时间、进度和成绩。该列表只展示本规则产生的批次。学习进度按用户和课程版本共享，沿用已有的成绩发布与历史通过规则。已有的指派成绩导出功能可按批次使用。

## 名单与异常处理

- 按 `users.hire_date` 和当前会话组织的有效成员关系确定名单。已激活、未回收、未禁用，且只属于一个活跃组织的账号才会入选。多组织账号的入职日归属不明确，需另行确认后走现有定向指派。
- 入职日期缺失时跳过。管理员在用户资料中补录后，符合条件的学员会在后续扫描中加入。不能用账号创建时间推断入职日。批量建号路径会留空该字段，接入前应抽查资料完整性。
- 一个组织的每个课程版本限一条规则。自动指派检查该版本的全部历史指派，包括手动指派和已撤销记录。对同一版本重新入职或需要重新培训时，请单独指派或使用新课程版本。
- 规则暂停后不撤销已指派的任务。恢复后继续按原起始日补发，由恢复操作的管理员接管。负责人离职、失去权限或考试失效时停止该轮指派，管理页显示原因。应用停用时后台跳过该组织。
- 本版每轮最多扫描 100 条到期规则，每条最多指派 50 人。大批量或多组织场景可能需要多轮。规则按上次执行时间排队，新规则优先。课程版本、起始日和期限在创建后固定。

## 自动化和通知边界

- [多维表自动化触发器](../../packages/core-backend/src/multitable/automation-triggers.ts)支持记录、计划、表单和审批等事件。现有用户资料和目录同步没有统一的「新人入职」事件。首版在学习插件内每 5 分钟扫描，覆盖未来入职、晚激活和迟补资料。规则行锁串行化同一规则的人工与定时执行。指派、冻结名单、批次关联和站内消息同事务提交。
- 租户已有的 `notificationsEnabled` 开启时，学员在多维表工作台铃铛收到新任务提醒，点击进入学习中心。站内消息仅含通用提示。应用通知设置默认关闭，本页只显示状态。
- 钉钉沿用已有的个人工作通知。还需部署侧明确启用学习通知、设置有效的 UTC 起始时间、配置组织应用和个人绑定。学习任务与已发布成绩通过现有事件收集器进入通知队列。状态指示不代表送达，本功能不打开任何外部发送开关。
- 如需接企业微信、飞书或其他平台，建议复用同一事件的幂等标识，在经过授权的接收端适配用户映射、失败重试和送达回执。首版不向第三方 webhook 发送人事资料或成绩。

## 验收与回退

在隔离环境执行 `zzzz20261225160000_elearning_onboarding` 迁移。该迁移会在既有指派成员表建立索引，大表应在维护窗口执行，或提前并发建立同名同列索引。学习插件及 `ELEARNING_ENABLED`、`ELEARNING_CONTENT_ENABLED`、`ELEARNING_ASSIGNMENT_ENABLED`、`ELEARNING_MEDIA_ENABLED`、`ELEARNING_ASSESSMENT_ENABLED` 均启用后，另设 `ELEARNING_ONBOARDING_ENABLED=true` 并重启后端。既有能力响应保持不变。未开启时不装载新接口或定时器。

以下命令用于仅含合成数据、已迁移的测试数据库。保持外部发送关闭。

```sh
pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \
  tests/integration/elearning-assignment-results-http.db.test.ts \
  tests/integration/elearning-assignment-results-source.db.test.ts \
  tests/integration/elearning-assignment-results-snapshot.db.test.ts \
  tests/integration/elearning-online-training-loop.db.test.ts
pnpm --filter @metasheet/web exec vitest run tests/elearning-onboarding.spec.ts tests/elearning-admin-view.spec.ts
node --test plugins/plugin-elearning/__tests__/onboarding-runtime.test.cjs
```

停用单条规则请在管理页暂停。整体验证回退时关闭 `ELEARNING_ONBOARDING_ENABLED` 并重启后端，保留已有规则、指派与学习记录。已有规则时数据库降级脚本拒绝删除表。停用规则或功能不会撤回已入队的通知。
