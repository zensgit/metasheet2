# 小千 P4.6 评测与复现

## 评测范围

本轮针对备料看板单轮问题的意图选择，结合本地识别与 495 的闭集投票。识别器仅接收用户问题。当前项目的授权、查询确认和业务取数仍由看板负责。看板只给出有效行、待确认事项和归档批次的数量，要求逐项明细时不能用总数冒充明细。

`qian_concepts.nearest_read` 将双语近义表达映射到意图所需的概念，在精确匹配没有结果时比较余弦相似度。直接证据权重为 1，间接证据为 0.75。主题需要独立证据，候选得分至少 0.90 且需排除竞争意图。动作、跨项目、额外限定和复合请求沿用独立检查。模型投票保留澄清选项，提示词和解码约束使用同一份候选表。未训练模型权重，未引入向量数据库或外部依赖。

## 固定题集

本地预跑使用 `c873d77a1b`，切换 staging 时已记录 152 条，预跑未计分。基于分流和提示长度统计，在首次完整测评前收窄了泛指备料行、BOM 拉取和待确认计数的候选范围。题集 `fixtures/qian-p46-blind.json` 由三组独立合成后经第四方复核，SHA-256 为 `ec74c0fb7e46b82a5b448ae6e1205e8584e5cda3937c2c31be919882a53e7a16`。共 375 道中文、125 道英文。11 种查询各 30 题，另有 170 题需要澄清。NFKC 规范化、转小写并去掉空白和标点后，与历史样本没有相同题干。这项去重无法排除语义相近的提问。

首次完整评测后将题集用于回归，后续复测单独计分。每次运行保留题号、可用性、判断、来源与耗时。分片必须来自同一次运行。首次和复测分开存放，不能逐题择优拼接。误给查询指应澄清却给出了查询，查询类型错误另列。缺失、不可用均计错。首轮目标为准确率至少 95%、P95 严格低于 3 秒、零误给查询、零缺失和零不可用。

## 本地复现

在仓库根目录运行。以下检查仅使用本地数据及模拟服务。

```sh
set -e
for suite in scripts/ops/qian-p4*-*.test.py
do
  python3 "$suite"
done
node --test scripts/ops/qian*.test.mjs
pnpm --filter @metasheet/web exec vitest run --watch=false tests/qian- tests/StockPreparationBoardAssistant.spec.ts tests/stock-prep-board-assistant tests/stock-prep-procurement-assistant.spec.ts tests/stock-prep-change-assistant.spec.ts
```

以下命令会在配置了 495 服务的设备上发出真实模型请求。目标文件须为新文件。仅传输封存题中的合成问题，不含预期标签。

```sh
set -e
run=$(mktemp -d)
python3 scripts/ops/qian-p46-capture.py --live-495 "$run/capture.ndjson"
node scripts/ops/qian-p46-report.mjs "$run/capture.ndjson" > "$run/score.json"
```

本地 `latencyMs` 从网关收到任务起计时，`clientMs` 包含准备问题的时间。staging 单独用已部署的 `AiProviderClient` 和 `stockPreparationIntentPrompt` 发送合成问题，采用服务端返回的 `durationMs`，脚本另记往返时间。两者均不含实际取数和浏览器交互。P95 取 500 条计时中的第 475 个。模型调用比例与模型本身的延时要分开看。对同一批问题做本地分流比较时，交给模型的题目不算本地判对。

多轮追问另见 `apps/web/tests/qian-p42-scenarios.spec.ts`。场景从 Vue 表单提交，验证实际查询条件和合成数据行，覆盖改口、撤回、筛选交集、缺少先前查询、项目切换、权限撤销和写操作阻断。结果单列，不混入 500 题评分。

## staging 切换与回退

沿用 [P4.5 桥接流程](qian-p45.md)。先校验当前安装与基线，备份对应版本的模块，按同一提交更新有变化的桥接文件。检查配置、重启并核对文件及默认模型。回退时成组恢复原版本再复验。无需修改凭据、数据库、生产服务或外部系统开关。
