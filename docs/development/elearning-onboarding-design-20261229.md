# 新人培训如何指派课程、开放补考和通知负责人

**状态**　待评审。本文记录 [PR #7531](https://github.com/zensgit/metasheet2/pull/7531) 在 [`784def1f2`](https://github.com/zensgit/metasheet2/commit/784def1f23b7e5e620e72a61fbae1bdfafd47dcc) 的实现取舍。合并功能、部署、启用组织推送均需单独决定。

## 为什么由学习中心定时扫描

[学习插件总体设计](https://github.com/zensgit/metasheet2/blob/727c9497340c62805a11b0d6a728325eb31925dd/docs/development/elearning-plugin-design-lock-20260810.md#L99-L101) 把新人自动指派列入 L5，并设想用目录事件触发。现有建号、目录同步、未来入职、补录日期和补齐权限没有统一的入职事件。只在建号时触发会漏掉后续符合条件的学员。

学习插件每 5 分钟通过宿主服务 `elearningOnboarding.runDue` 扫描到期规则。每轮最多处理 100 条规则，每条最多指派 50 人。批量入职可能需要多轮。学习中心与多维表自动化模板使用相同的组织级规则。模板只提供配置入口，无需向工作表写入人事信息。周报、任意自定义工作流和新建账号均不在本次范围内。

## 八个管理操作和调度边界

[HTTP 路由](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/packages/core-backend/src/routes/elearning-onboarding.ts) 使用前缀 `/api/elearning/onboarding`。组织来自当前有效会话。管理员须有本组织有效成员资格和学习管理、考试结果访问能力。普通学员沿用已有学习和考试接口。自动指派不会授予学习权限。

| 操作 | 目的和写入范围 |
| --- | --- |
| `GET` 根路径 | 查看本组织的规则与可配置课程 |
| `POST /preview` | 预览候选人数与排除原因，不指派课程 |
| `POST` 根路径 | 一次保存 1 至 10 个课程版本的规则，任一冲突则整次回滚 |
| `POST /:version/state` | 暂停或恢复单课规则，恢复时由操作人接管 |
| `POST /:version/run` | 立即运行一批，与定时执行共用规则锁及去重逻辑 |
| `POST /work-type` | 设置或清除本组织成员的工种 |
| `GET /:version/summary` | 查询该课程版本所属计划的部门统计 |
| `GET /:version/records` | 分页查询本规则指派记录和可见成绩 |

[调度器](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/plugins/plugin-elearning/lib/onboarding-runtime.cjs) 只调用宿主提供的批处理入口，不接收任意组织或人员参数。服务端复核组织和应用状态、负责人资格、课程版本、考试窗口、学员有效成员资格和学习权限。按上海日历日判断入职时间，已填写的部门、岗位、工种须同时匹配。多活跃组织账号因日期归属不明确暂不自动指派。按组织及课程版本防止重复建规则，既有手工指派和已撤销记录都参与去重。

## 考试、完成和故障处理

学员有效观看进度达到 90% 后可开考。成绩已公布且未通过时先使用试卷剩余次数，用尽后依规则开放 0 至 3 次额外补考。学员主动开始才计时。待阅卷、已通过、已撤销或考试关闭时不新增补考。计划达标发证还依赖激励配置和可用模板。启用学分时应先发布 `pass_exam` 规则。

学员收到指派、催办、补考提醒，负责人收到完成、批次逾期、异常提醒。站内消息与对应跟进回执同事务提交。一次持续故障只告警一次，恢复后新故障可再次告警。发证和消息跟进独立重试。

在现有 `/api/elearning-app/installation` 上按组织保存六个钉钉分项。管理员保存完整分项时同时提交读取到的配置版本，遇到 409 重新读取并由管理员确认。新安装默认关闭。已开启学习通知但没有分项的存量组织仅继承新人指派。停用后恢复按启用时间处理，避免批量重放历史事件。

[钉钉投递](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/packages/core-backend/src/services/elearning-notification-dingtalk.ts) 复用投递记录、租约及事件标识，发送前复核组织、业务状态、开关和收件人。只推送通用提示，不携带姓名、分数或试题。确认未发送的临时故障可退避重试。服务商结果不明时保留 `outcome_unknown`，由负责人核实，避免重复投递。负责人自身的推送故障只走站内提醒，避免递归。

## 取舍和已知限制

- 采用组织级固定模板，避免将人事筛选、考试次数和发证权限交给通用工作表动作。允许通过模板进入同一配置流程，暂不支持自由组合培训节点。
- 采集、投递与学习事务分开执行，避免等待第三方响应阻塞交卷。结果不明时优先防止重复提醒，代价是可能需要人工核实漏送。停用组织或撤销任务无法收回已提交给服务商的请求。
- 复用现有安装设置和投递账本。设置分项只控制对应组织的新人钉钉消息。全局关闭学习外发也影响普通指派、报名和成绩发布，局部故障优先仅停相关分项。

## 验证与可逆性

- 合成双组织测试覆盖 [HTTP 对象](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/packages/core-backend/tests/org-isolation/entry-points/onboarding.ts) 和 [实际定时回调](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/packages/core-backend/tests/org-isolation/entry-points/onboarding-timer.ts)。[跟进测试](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/packages/core-backend/tests/integration/elearning-onboarding-followup.db.test.ts) 覆盖补考、恢复、重复扫描和模拟投递。模拟结果不能证明服务商真实送达或已读。
- [迁移与操作手册](https://github.com/zensgit/metasheet2/blob/784def1f23b7e5e620e72a61fbae1bdfafd47dcc/docs/development/elearning-new-hire-training.md#L93-L119) 列出六项顺序迁移。升级前停旧采集与投递进程，避免旧版忽略分项。先验证停用状态和合成数据，再独立审批是否启用。
- 发生错配、重复通知、成绩异常或积压时，先关闭相应分项或暂停规则。需要整体停用时，设 `ELEARNING_NOTIFICATIONS_ENABLED=false` 并停采集、投递进程，再设 `ELEARNING_ONBOARDING_ENABLED=false` 并重启后端。已排队和已提交给服务商的请求须另行核对。优先保留扩展表和投递回执，禁止清空历史来强制降级。
