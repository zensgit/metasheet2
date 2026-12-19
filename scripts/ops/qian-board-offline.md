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

## P5.0 置信度与对比

`qian_p50_training.py` 生成 12 类共 576 条训练样例。测试验证训练集与七套评测题归一化后无重叠。安装 NumPy 后，离线检查还会以合成向量验证建索引、加载和查询。CI 包含这项检查。

如需启用可选的本地向量检索，请预先准备 NumPy、ONNX Runtime 和 tokenizers。在独立目录内放置可信的 384 维 E5 编码器 `onnx/model_int8.onnx`、`tokenizer.json`，以及包含独立校验值 `model_sha256` 和 `tokenizer_sha256` 的 `encoder.json`。运行 `python3 -B qian-p50-index.py 目录`，然后在启动本地适配器时指定 `--index-dir 目录`。索引绑定编码器、训练内容和标签顺序。更换输入须在新目录构建。规则已要求澄清时，向量结果不能解除限制。

在 `scripts/ops` 中运行以下命令可以查看 500 道合成题的执行计划。这两条命令不加载模型。

```bash
python3 -B qian-p50-direct.py --model baseline
python3 -B qian-p50-direct.py --model baseline --single
```

实际采集需指定独立的 `--output` 路径，以及明确的 `--profile` 或本机 MLX 模型的 `--model-dir` 与 `--bundle-sha256`。MLX 使用已安装的 mlx-lm 和经过核对的本地文件。目录摘要算法见 `directory_digest`。三组匿名槽位分别为 `baseline`、`candidate-a` 和 `candidate-b`。使用 `--resume` 时必须保持题库、槽位、批大小及本机配置一致。回环接口无法识别同一别名背后的权重更换，换权重后请新建输出文件。

`node qian-p50-compare.mjs baseline.ndjson candidate-a.ndjson candidate-b.ndjson` 比较三组同批大小的完整结果。默认每次十题。单题测量需在采集与比较命令中同时使用 `--single`，预热不计入测量。分批耗时不能作为单次请求延迟。请将索引、模型和断点文件保存在版本库外。

## P5.1 本地语义复核

默认仍使用规则和 TF-IDF。单独启用向量索引时沿用 P5.0。只有同时指定 `--index-dir` 和 `--probe-dir` 才会启动第二个分类器，邻近目录不会触发加载。第二个分类器通过本机子进程接收原始单轮问题，不读取表格数据。输入范围和操作限制优先。强冲突、超时或非法回包会要求澄清。只有问句本身支持所选查询，且两种本机分类结果相符时，才允许补充判断。

在 `scripts/ops` 下用新目录采集独立的 500 道合成题并查看分项结果。

```bash
out="$(mktemp -d)"
python3 -B qian-p51-capture.py "$out/observations.ndjson"
node qian-p51-report.mjs "$out/observations.ndjson"
```

每行绑定题库摘要和题号。计分器拒绝不同题库、重复题号和额外字段。本地分类器故障时，适配器返回 HTTP 503，离线报告记为不可用。范围不明确时仍返回澄清。计分成功表示输入完整，质量目标见 `meetsTarget`。默认命令的分数仅反映离线基线。

### 可选的第二个本地分类器

使用兼容的本机因果解码器，并预装 MLX、mlx-lm、tokenizers 和 NumPy。操作员在版本库外准备独立目录。子目录 `model` 仅含 `config.json`、`tokenizer.json` 和 `model.safetensors` 三个普通文件。在其上级放置来自可信独立渠道的 `probe-model.json`，包含正整数 `layer`（使用的前若干层）和 `size`（隐藏层维度），以及以这三个文件名为键、以小写 SHA-256 值为内容的 `files` 对象。

运行 `python3 -B qian-p51-probe.py build "$bundle"`，从独立的 576 条合成训练样例生成 `probe.npz` 与 `probe.json`。适配器和采集脚本都接受 `--index-dir "$index" --probe-dir "$bundle"`。两套索引须分别准备。启用前可用 `python3 -B qian-local-adapter.py --check --index-dir "$index" --probe-dir "$bundle"` 核对本地加载。更换模型或训练样本后请在新目录重建。模型和观测文件保留在本机。

需要额外核对问题主题和查询范围时，在新的模型目录运行 `python3 -B qian-p51-probe.py build-read "$bundle"`。它复用同一批合成样例和向量，生成带两项评分的分类包。原有 `build` 和旧版分类包仍可用。两种模式的词表都从已校验的训练样例生成，不采集用户问题。

整表采购未回复和未完成的统计分开处理。遇到跨表、指定人员、额外筛选或要求写入时，小千会请用户澄清。分类请求连同排队最多等待两秒，超时回复不会用于下一次提问。

CI 用模拟输出验证投票、独立子进程、错误恢复、索引校验和计分逻辑。真实模型的准确率与时延需要在对应运行环境单独测量。
