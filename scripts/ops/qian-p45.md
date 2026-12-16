# 小千 P4.5 验证与回退

## 查询边界

看板只建议当前项目的一项只读查询。多个请求、指定其它项目、需要写入或带额外筛选要求时应澄清。仓库状态与要求勾选、主数据缺档与实际缺货分别处理。仅识别含义明确的会议、汇报和交班背景，保留用户提出的业务条件。

`qian_concepts.ballot_domain` 对明确的单一主题生成候选集。495 用同一套候选生成提示与字母约束，始终保留 Z。题目仍然用完整的 JSON 字符串传递。未能确定唯一主题时保留原有词表。所有适配器在模型返回后仍按原问题复核，跨主题的票只能变成澄清。采购短提示、摘要和视图任务沿用各自的接口。

## 发布前验证

在仓库根目录执行本地测试。测试不需要模型服务或真实项目数据。

```sh
set -e
for suite in scripts/ops/qian-p4*-*.test.py
do
  python3 "$suite"
done
node --test scripts/ops/qian-p44-report.test.mjs scripts/ops/qian-p45-report.test.mjs
```

## 评分

`fixtures/qian-p45-blind.json` 由三组独立合成题合并后冻结，中文 225 题、英文 75 题。11 类只读意图各 18 题，另有 102 题需澄清。首次评测后，该题集只用于回归。独立验收题另行封存。调整规则后重跑旧题不能替代首次成绩。

每条输入仅发送合成问题，输出单独保存题号、可用性、意图、来源、后端与脚本耗时。staging 运行从已部署的 `AiProviderClient` 发起，以 `durationMs` 计后端耗时，含桥接往返。脚本往返另计，均不含用户登录、确认和业务查询。P95 取最近秩，300 题中为第 285 个耗时。缺失与不可用计错，不虚构缺失题耗时。门槛为至少 95% 正确，后端 P95 低于 3 秒，零误给查询、零缺失、零不可用。

给定同一轮本地证据分片，每行是 `["blind45",{"id":"q45-001","available":true,"intent":"clarify","source":"local","latencyMs":400,"clientMs":600}]` 格式的 JSON 数组。可用以下命令复算，换用 final 分片即可复算同题复测。

```sh
node --input-type=module - artifacts/qian-p45-20261216/first-*.ndjson <<'JS'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { scoreBlind } from './scripts/ops/qian-p45-report.mjs'
const packet = readFileSync('scripts/ops/fixtures/qian-p45-blind.json')
if (createHash('sha256').update(packet).digest('hex') !== '2c43a970db27ec97e83488078a1224e03e5e2f3ad309944a522ca3925cdcf7c2') {
  throw new Error('Unexpected question set')
}
const responses = process.argv.slice(2).flatMap(path =>
  readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    .filter(([suite]) => suite === 'blind45').map(([, row]) => row))
console.log(scoreBlind(JSON.parse(packet), responses))
JS
```

模型单独计时使用适配器的 `Gateway.complete`，跳过本地直接返回。比较时保持题目、顺序、模型与生成上限相同，记录实际输入 token、耗时和正确性。短样本受缓存与服务负载影响。

## staging 更新和恢复

在 [P4.4 桥接服务](qian-p44.md) 上先核对旧文件，成组备份并更新 `qian_concepts.py`、`qian_board.py` 和 `qian_models.py`。保留原入口、配置、适配器、应用镜像和数据库。重启前检查配置，重启后用合成问题验证真实调用。恢复时成组还原同一版本并重复检查。旧版 `qian_concepts.py` 与新版 `qian_models.py` 不能混用。
