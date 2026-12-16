# 小千 P5.0 备料看板意图盲测

## 运行方式

备料看板先执行范围检查。写操作、越权范围或歧义命中澄清后，向量和模型都不能将其改为查询。对于其余问题，本地 multilingual-e5-small 生成单位向量。RBF 核岭分类器结合最近邻标签、前五邻居投票和独立词义证据判断。分类器的分数不代表概率。

- 强证据要求余弦相似度至少 0.94、分数至少 0.70、相对第二名领先至少 0.25，最近邻同类且前五邻居中至少三票一致。
- 规则已识别的查询如与强证据冲突且缺少独立支持，返回澄清。向量不能直接改换查询类型。
- 规则未识别时，强证据还须通过整句语义核对。中等证据需要唯一且有据可查的候选，候选必须与分类器或最近邻一致，相似度至少 0.90。只有这种情况会向指定模型发起一次闭集投票，结果仍需再次核对。其余返回澄清。
- 模型和索引只见问题。查询确认、权限校验、取数和答案呈现仍由应用完成。此次不改语言模型权重，不采集线上问题。

## 校准和封存

`qian-p50-index.py` 只允许十份固定的历史样本，合计 1,600 条。另用旧的 184 题选择分类方法与阈值。线上索引不更新。P5.0 新题从未参与拟合或调参。

盲测包 `fixtures/qian-p50-blind.json` 的 SHA-256 为 `2e5c3254b441152ffb806cdba69ec502bf01c38ce5e13547eaa4880eb7ee6ff3`。三组独立出题，单独复核，中文 375 题、英文 125 题。11 类查询每类 30 题，另有 170 题应澄清。按规范化题干与历史问题去重，不排除语义近似。首测目标为正确率至少 95%、单题服务端 P95 小于 3 秒，误给查询、缺失和不可用均为零。

## 离线运行

`qian-e5-v1` 目录包含 Xenova/multilingual-e5-small 版本 `761b726dd34fb83930e26aab4e9ac3899aa1fa78` 的 `tokenizer.json` 和 `onnx/model_int8.onnx`。两者在运行前校验摘要。使用与桥接进程匹配的 Python 3.9，在独立运行目录安装依赖，构建一次后只读使用。

```sh
set -e
python3 -m pip install --no-deps --target "$bundle/runtime" numpy==1.26.4 onnxruntime==1.19.2 tokenizers==0.20.3 packaging==24.2 protobuf==5.29.5 flatbuffers==25.2.10
PYTHONPATH="$bundle/runtime" python3 scripts/ops/qian-p50-index.py "$bundle"
for suite in scripts/ops/qian-p[45]*-*.test.py
do
  python3 "$suite"
done
node --test scripts/ops/qian*.test.mjs
```

部署时先验证现有文件与上版一致。将索引目录和 `qian_vectors.py`、`qian_evidence.py`、`qian_confidence.py` 随原有模块安装在桥接目录。修正版的 qian_board.py 还要求一并安装 qian_context.py 和 qian_read_scope.py。先在隔离目录运行 `python3 bridge.py --check`，备份将更新的模块后成组替换，最后替换入口并重启。复查版本、默认模型和真实请求。回退时还原旧模块，移出新增模块与索引目录并重启。未安装索引目录的旧部署保持原路径，已安装但校验失败时禁止启动。

## 首轮与回归

首次部署使用 `fb4ce27dc4`。500 题中正确 408 题，17 题误给查询、74 题误澄清、1 题选错查询。服务端平均 455.3 毫秒，P95 为 529 毫秒，全部在本地结束。修正版在原句上先检查跨项目、隐含筛选、动作和决策，再识别会议或交接背景，补充状态描述与已完成事件的辨别。向量索引及语言模型权重不变。自首次计分后这 500 题只能用于修正版回归，不能再作为未见样本。

另封存 100 道新题，SHA-256 为 `91c426f3ff24148e6bd286ef8dcfc7de2507b80568cba29a44973989c5f6ddcb`。修正版在冻结之前不查看这批题或对应结果。三模型直测使用相同的固定提示和评分脚本，直测路径不调用业务识别器，规则改动不会改变其输入或答案。单题接入其他模型时还需要按相同候选集约束解码，保留 Z 选项。

## 三模型对照

模型直测在桥接机运行。495 使用已配置的本地服务。两种 Qwen 用隔离的 Python 3.11 与 mlx-lm 0.32.2，从本地缓存路径加载已校验的 4-bit 权重。模型目录按 `qian-p50-direct.py` 的 MODELS 中名称和修订号分层。给三者的用户消息、顺序和选项完全相同，使用各自聊天模板。每批 10 题，温度 0，输出受限于 A 至 K 及 Z。未发送题号、参考标签或业务数据。

```sh
set -e
out=$(mktemp -d)
python3 scripts/ops/qian-p50-direct.py --model 495 --output "$out/495.ndjson"
for key in qwen25 qwen3
do
  "$mlx/bin/python" scripts/ops/qian-p50-direct.py --model "$key" --output "$out/$key.ndjson"
done
node scripts/ops/qian-p50-compare.mjs "$out/495.ndjson" "$out/qwen25.ndjson" "$out/qwen3.ndjson"
```

另做逐题复核以区分语义错误和多题顺序错误。固定题包、菜单、题序和解码设置，改成单问题数组与单字母答案，先用一条额外的合成问题预热。三份逐题结果与批测结果分开封存。重现时运行以下命令。

```sh
set -e
python3 scripts/ops/qian-p50-direct.py --single --model 495 --output "$out/one-495.ndjson"
for key in qwen25 qwen3
do
  "$mlx/bin/python" scripts/ops/qian-p50-direct.py --single --model "$key" --output "$out/one-$key.ndjson"
done
node scripts/ops/qian-p50-compare.mjs --single "$out/one-495.ndjson" "$out/one-qwen25.ndjson" "$out/one-qwen3.ndjson"
```

逐题模式的 batchMs 包含 500 次单题计时，P95 取第 475 个有序值。读取 usage 以验证生成 token 数不超过输出预算。两种模式均只允许在相同题包、顺序和提示摘要下做配对比较。

中断可用 `--resume` 接续已封存批次，不选择性重跑错题。失败批次按全错统计。均摊耗时是 50 次整批推理耗时之和除以 500，排除权重加载、空闲等待和批间间隔。批次 P95 取第 48 个有序值。硬件和推理引擎不同，速度反映整套运行配置。

staging 单题评测使用已部署的 AiProviderClient 和 stockPreparationIntentPrompt，服务端计时包括到桥接服务的往返。P95 取 500 个时长中的第 475 个。模型调用以实际非零用量为准。前端回放单列。以上都不包含读取真实业务表，结果只说明当前意图识别范围。
