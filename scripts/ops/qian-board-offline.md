# 小千备料看板离线验证

这组工具验证当前项目的中英文只读问法，覆盖未回复、未完成、有效行、待确认、归档批次、BOM 复核、现场和归档变更、缺档件、交接与仓库进度。分类器只返回约定的意图或 `clarify`。实际查询仍由应用执行权限检查。工具不连接业务数据库，不会执行审批、交接或写入。

## 运行检查

在仓库根目录运行 `bash scripts/ops/qian-board-offline.sh`。需要 Bash、Python 3.9+ 和 Node.js 20。默认使用内置合成样例和离线 TF-IDF 分类器。测试用模拟对象验证模型接口，无需配置服务或凭据。

`qian-board-synthetic.py --check` 逐字节复核生成的题目，验证编号、去重、类别与语言分布。若要独立查看生成内容，给脚本指定空目录 `--fixtures`。合成题用于检查程序行为，模板化样本的分数不能代表用户现场的准确率。

| 阶段 | 用途 |
| --- | --- |
| P4.3 | 100 题回放、50 题独立检查和 30 对只读与受限问法 |
| P4.4 和 P4.5 | 200 题和 300 题的分级计分。将预期意图与观测结果按 ID 对齐，保留缺失和不可用的差异 |
| P4.6 | 500 题采集与分片计分，分别统计客户端、处理端耗时和错误类型 |

## 复现离线采集

以下指令从仓库根目录开始。输出保存在新建的本机临时目录中，请勿将采集文件、配置或日志加入版本库。

```bash
cd scripts/ops
out="$(mktemp -d)"
python3 -B qian-p41-capture.py "$out/direct.json" --p43-blind
python3 -B qian-p43-replay.py --p41-capture "$out/direct.json" > "$out/replay.json"
python3 -B qian-p46-capture.py "$out/observations.ndjson"
node qian-p46-report.mjs "$out/observations.ndjson"
```

P4.3 回放也接受仅含 `id` 和 `intent` 的 JSON 数组。使用 `--holdout` 选择独立的 50 题。回放复用已有预测，不估算推理耗时。P4.6 每条观测携带题库摘要。计分命令可以读入多个无重叠分片，缺少摘要或题库版本不符时请重新采集。退出码用于检查输入完整性，质量目标见报告中的 `meetsTarget`。

## 可选适配器

`python3 -B qian-local-adapter.py --check` 只检查配置。如需启用本机 Unix 套接字，使用 `--socket` 指定当前用户独占目录中的新路径。默认的离线分类器仅支持看板。操作员可通过 `--profile` 显式指定本地配置，其字段为 `adapter`（取值 `loopback`）、`model`（本机别名）和 `port`（非特权端口）。该模式只允许回环地址，不接受调用方提供的地址、令牌或任意模型切换。请仅使用已批准的本机服务与合成输入。
