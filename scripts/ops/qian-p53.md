# 小千 P5.3 备料看板意图识别

## 交付范围

- 只部署 staging 的只读桥接层和本地分类文件，继续使用 495 作为默认提供方。权限、数据读取和写入边界不变。
- 本地分类器沿用冻结的 Qwen 编码器和 E5 索引。版本 2 使用 3100 条已结束评测的合成样本，新增 P5.1 和 P5.2 各 500 条，未使用 P5.3。没有微调 DeepSeek。
- 词表只补充上下文，查询仍要具备对象和谓词证据。遇到未识别的部门、人名、物料等限定条件优先澄清。分类器超过 2 秒时放弃当前预测，后台核对并丢弃迟到结果，必要时重启一次。
- 旧版分类包仍可读。新包的语料版本、文件摘要和形状都要通过校验。

## 本地构建和回退

在已有运行时和相同 model 文件的独立候选目录构建。保留现网目录中的运行时、模型和 E5 文件。候选包预检成功后再替换桥接代码与 probe.npz、probe.json、read-lexicon.json，并重启 staging 桥。回退时恢复备份的桥接代码与旧版 probe.npz、probe.json，移除本次新增的词表模块及词表，重启后再核对默认模型。

```sh
HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false "$bundle/runtime/bin/python" -I -B scripts/ops/qian-p51-probe.py build53 "$bundle"
/usr/bin/python3 -B scripts/ops/qian_read_lexicon.py "$bundle"
/usr/bin/python3 -B scripts/ops/qian-p53-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p51-client.test.py
node --test scripts/ops/qian-p53-report.test.mjs
```

## 盲测

500 道中英文合成题中，11 个只读意图各 30 题，另有 170 道需要澄清。用 qian-p53-report.mjs 固定的题包摘要对照 P5.2 修正版与 P5.3。两版均按题号对齐，全部请求结束后再评分。比较首轮结果，保留失败和超时。可用性不足时即使回退为澄清也按错题计。

```sh
node scripts/ops/qian-p53-report.mjs "$out"/release-?.ndjson
/usr/bin/python3 -B scripts/ops/qian-p50-direct.py --p53 --single --model 495 --output "$out/single-495.ndjson"
```

单模型测量独立进行，使用固定选项逐题发给 495，每题一次请求，输入只含菜单和问题。可用 --resume 核对已有记录后续跑。用 parseSingle495 校验完整输出，再用 scoreBlind 评分。单题耗时不含预热、等待空闲和题间让行。staging 默认分流会在本地解决多数问题，端到端耗时按客户端实测值报告。两项均衡量意图命中与澄清，未验证真实客户业务数据的数值。
