# 小千 P4.2 问句分流与回归

## 谁负责判断

用户选择归档快照或现场拉取后，页面沿用项目看板的读取权限。采购复合问句支持一个供应商或当前项目的未完成总量，以及其中本周或下周的明细。两次读取分别核验权限、项目、字段、视图和业务周。可检测到数据冲突时放弃组合结果。两次读取之间没有数据库事务快照。

后台的看板意图建议继续校验原始请求模板、模型标识、会话与额度。桥接程序先判断问题范围，明确的单项只读问题可直接给出候选意图，多重条件、需要确认的操作和来源不清的比较优先澄清。未识别的业务表达才交给模型。模型建议需要用户确认，建议本身不执行请求。模型在忙或暂停期间仍可处理本地建议。本地建议的提示和生成用量均为零，不占用推理槽，不重置故障计数。

桥接程序部署时在 P4.1 的三个文件旁加入 `qian_board.py`，保留默认适配器。恢复时成组回退入口和依赖，并重新启动。其余步骤见 [模型切换与回退](qian-p41.md)。P4.1 的直接推理评测仍然使用 `Gateway.complete`，P4.2 另计本地判断与模型推理两条路径。

## 如何复测

以下命令在仓库根目录运行，只使用合成题。默认模型路径使用离线分类器。需要实测默认 495 时，在对应采集命令中添加 `--live-495`，选择新的输出目录，单请求顺序执行。通过隔离的配置接入其他模型时，保持题集和同一套评分口径。

```sh
set -e
out=$(mktemp -d)
python3 scripts/ops/qian-p41-adapters.test.py
python3 scripts/ops/qian-p42-board.test.py
node --test scripts/ops/qian-p42-stats.test.mjs
for suite in regression limits blind
do
  python3 scripts/ops/qian-p42-capture.py "$suite" "$out/$suite.json"
done
node scripts/ops/qian-p42-report.mjs "$out/regression.json" "$out/limits.json" "$out/blind.json"
pnpm --filter @metasheet/web exec vitest run --watch=false tests/qian-p42-scenarios.spec.ts tests/qian-batch-clarification.spec.ts tests/StockPreparationBoardAssistant.spec.ts
```

- 单轮回归 200 题和边界 50 题用于开发，另 100 题在首次评测前隔离。三组分别以 SHA-256 固定。新题由独立 AI 生成并自审，首次评测之后用于回归，下一轮泛化能力需要新题。
- 前端另有 150 个场景，覆盖原问题 100 道及新供应商多轮 50 道。固定上海业务日 2026-12-15，使用合成记录和实际采购过滤逻辑，模拟授权与数据源。原题中 16 个风险期望随业务日改变，测试按明细重算。组件测试耗时不能作为线上响应耗时。
- 评分按题号对齐，未返回或不可用计错，缺测不计入延迟。P95 使用最近秩。分组的 model 表示调用配置的适配器，只有设置 `--live-495` 才是 495 推理。脚本计时包括处理与等待适配器的时间。staging 后端测量还包括到桥接服务的往返。两者都不包括用户阅读、确认或加载业务行的耗时。
- 不把单轮意图准确率、页面场景通过率或模型纯推理准确率合并成一个分数。换模时既要检查整体结果，也要检查实际交给模型的样本数、单独耗时、错分和应澄清却给出查询建议的案例。
