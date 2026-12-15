# 小千 P4.3 的分流、换模与复测

看板继续让用户确认只读建议。桥接进程只处理问题，不能识别用户另写的项目编号，不能拿一条查询自动扩大到其它项目、筛选条件或操作。新增的英文状态修改检查同时用于本地分流和模型答复。模型词表仍包含澄清选项。495 仅缩短采购分类提示，保留原问题复核、单请求槽、模型校验、96 个输入 token 上限和单字母输出。

## 如何解读结果

- 旧题分为 200 道标准题、100 道口语题、50 道边界题、40 道补充检查，共 390 道。
- 第一轮新增 100 道，11 个只读意图各 6 道，另有 34 道需要澄清。发布终验另取 50 道，每个只读意图各 3 道，另有 17 道需要澄清。题目由独立出题者编写，首次测试前按原始文件的 SHA-256 固定。两批均在首测后转为回归集。
- Grok 4.7 提供的 30 对中英文对照题用来开发，覆盖单一查询和最小改写后的范围变化。项目名称无法核验，正例仅用当前项目。两组表达在导入前做过文字澄清。
- 统计分开给出本地判断、实际调用模型、逐题走适配器和离线回放。后端调用计时从 staging 的 AiProviderClient 开始，包含到桥接服务的往返。该路径不包含登录、页面交互、数据查询或用户确认。单独调用适配器从本机计时，保留词表约束和输出复核。批量作答没有逐题延迟。题号缺失或不可用计错。P95 采用最近秩。
- 对照时只向候选模型提供打乱顺序的题号、合成问题和意图定义。参考答案、业务数据、实现代码和其它模型的结果不进入候选输入。候选的每道回答只包含 id 和 intent，单次提交。更换模型后仍然要测接口行为、稳定性、耗时和实际传给模型的样本。

## 复测命令

在仓库根目录运行。默认使用离线分类器，不需要在线连接。采集器拒绝覆盖已有输出。

```sh
set -e
out=$(mktemp -d)
python3 scripts/ops/qian-p41-adapters.test.py
python3 scripts/ops/qian-p42-board.test.py
python3 scripts/ops/qian-p43-board.test.py
node --test scripts/ops/qian-p43-paired.test.mjs
python3 scripts/ops/qian-p41-capture.py --p43-blind "$out/direct.json"
```

经授权连接 495 时，在最后一条命令中加入 `--live-495` 并改用新文件名。逐题调用占用同一个推理槽，与 staging 中需要推理的题目串行执行。需要对比离线候选时，将首套与终验的候选数组分别保存在输出目录的 `votes.json` 和 `holdout-votes.json`。

```sh
python3 scripts/ops/qian-p43-replay.py "$out/votes.json" > "$out/replay.json"
python3 scripts/ops/qian-p43-replay.py --holdout "$out/holdout-votes.json" > "$out/holdout-replay.json"
node --input-type=module - "$out" <<'JS'
import { readFileSync } from 'node:fs'
import { pairedScores } from './scripts/ops/qian-p43-paired.mjs'
const read = path => JSON.parse(readFileSync(path))
const fromRun = name => read(process.argv[2] + '/' + name + '.json')
const cases = read('scripts/ops/fixtures/qian-p43-blind.json')
const holdout = read('scripts/ops/fixtures/qian-p43-holdout.json')
console.log(pairedScores(cases, fromRun('direct').responses, fromRun('votes')))
console.log(pairedScores(cases, fromRun('votes'), fromRun('replay').responses))
console.log(pairedScores(holdout, fromRun('holdout-votes'), fromRun('holdout-replay').responses))
JS
```

回放始终先执行本地分流。只有需要推理的题才使用候选票，并按原始问句核验。候选意图若超出当前分类器的字母表，本次回放记为范围外并澄清，不推测在缩小的词表下模型会如何选择。报告中的误给查询指本应澄清的提问获得具体查询建议。

## 部署与回退

沿用 [P4.2 桥接服务](qian-p42.md)。一次性备份并成组验证 `qian_board.py`、`qian_semantics.py`、`qian_models.py`，入口、默认模型、前后端镜像均保持原状。重启前检查选中的配置，重启后用合成问题核实 staging 真实调用。回退时恢复同一版本的模块，重复检查和验证。没有数据库迁移或新开关。
