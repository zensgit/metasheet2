# 小千 P4.4 复测

小千在用户确认前只建议一个当前项目的只读查询。分流器先检查写入、指定项目、额外条件和混合问题，再根据中英文主语和谓词收集可能的查询类型。多种解释同时成立时请求澄清。语义不足但主题明确时才交给当前适配器推理。换模型后需要重新评测这些推理请求。

## 题集与统计

`fixtures/qian-p44-blind.json` 含 150 道中文题和 50 道英文题。11 类查询各 12 题，另有 68 道需澄清。首次运行前固定文件摘要。首次运行后题集转为回归集。首测和调整后复测分别保留，不能用复测替换首测。

staging 通过已部署的 `AiProviderClient.complete` 调用 `stockPreparationIntentPrompt(question)`。仅提交问题，评测器在收到返回值后按 ID 对照答案。服务端耗时为调用返回的 `durationMs`，脚本耗时为逐题提交至收到结果的往返时间。两者都不含页面登录、用户确认或业务数据查询。标记为 local 的请求由桥接服务本地处理，标记为 model 的成功请求经过推理。题目缺失或服务不可用都计错。P95 采用最近秩，200 题取按耗时升序的第 190 题。

从仓库根目录运行以下命令检查本地逻辑及评分器。

```sh
set -e
for test_file in scripts/ops/qian-p4*-*.test.py
do
  python3 "$test_file"
done
node --test scripts/ops/qian-p44-report.test.mjs
```

给定一轮或多份同轮分片，每行是 JSON 数组 `["blind44", { "id": "q44-001", "available": true, "source": "local", "intent": "clarify", "latencyMs": 400, "clientMs": 610 }]`。以下示例只读取本地证据，可将首轮路径替换为同题复测路径。重复和未知 ID 会触发报错。

```sh
node --input-type=module - artifacts/qian-p44-20261216/first-*.ndjson <<'JS'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { scoreBlind } from './scripts/ops/qian-p44-report.mjs'
const packet = readFileSync('scripts/ops/fixtures/qian-p44-blind.json')
if (createHash('sha256').update(packet).digest('hex') !== '4415c7de0566803c70fd11daf0da589c29d9f114809031739b2e6b8643033f09') {
  throw new Error('Unexpected fixture')
}
const results = process.argv.slice(2).flatMap(path =>
  readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const [suite, result] = JSON.parse(line)
    if (suite !== 'blind44') throw new Error('Unexpected suite')
    return result
  }))
console.log(scoreBlind(JSON.parse(packet), results))
JS
```

## staging 部署与恢复

在 [P4.3 服务](qian-p43.md) 的桥接目录中先放入 `qian_concepts.py`，再更新依赖它的 `qian_board.py`。更新前先核对现有版本并保存备份。入口、默认 495 适配器、凭据、数据库和应用镜像保持原样。检查配置并重启服务后，用合成问题验证 staging 真实调用。回退时先恢复原有 `qian_board.py`，再恢复同版本的 `qian_concepts.py`。若退回 P4.3，此前版本不需要后一个模块。重新检查配置、重启并验证服务。
