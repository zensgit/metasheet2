# 小千 P5.1 备料看板意图识别

## 识别流程

保留 [P5.0](qian-p50.md) 的 E5 运行包和默认 495 提供方。明确的越界、写操作和歧义优先澄清。其余问题由本地 Qwen3 第 27 层末位置向量与 RBF 核岭分类器提供第二个判断。它读取原问句，E5 读取去除有限交接背景的问句。已有规则命中的查询遇到强冲突会转为澄清，分类器不能切换查询类型。

规则未命中时，必须有唯一的整句词义证据，且 E5 同类或相似度至少 0.93 的最近邻同类。Qwen 分数至少 0.50 且领先至少 0.25 时本地确认。分数至少 0.40 且领先至少 0.10 时可以让 495 在允许的标签内投一次票，返回后再核验原问题。达不到条件、子进程失败或超时均澄清。分数不代表概率。问句不持久化，模型权重不变，分类器没有在线学习。

## 离线构建和切换

- Apple Silicon 环境使用 Python 3.11.18，固定 mlx-lm 0.32.2、mlx 0.32.5、mlx-metal 0.32.5、tokenizers 0.23.3、transformers 5.27.1、numpy 2.4.6。在新的 `qian-probe-v1/runtime` 虚拟环境安装依赖。保留解释器所引用的基础运行时。
- 在 `qian-probe-v1/model` 放入 mlx-community/Qwen3-4B-Instruct-2507-4bit 的 `50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b` 版本的 config.json、tokenizer.json 和 model.safetensors。脚本校验三个文件的 SHA-256，拒绝额外文件与远程代码。
- 从仓库根目录运行以下命令。将 `bundle` 设为上述新目录的绝对路径。构建拒绝覆盖已有索引。

```sh
HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false \
  "$bundle/runtime/bin/python" -I -B scripts/ops/qian-p51-probe.py build "$bundle"
/usr/bin/python3 -B scripts/ops/qian-p51-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p51-client.test.py
node --test scripts/ops/qian-p51-report.test.mjs
```

在隔离目录中把新运行包、原来的 `qian-e5-v1`、桥接脚本和同版本 Python 模块放在同一级，包含 qian_probe_client.py 和 qian-p51-probe.py。用系统 Python 运行桥接脚本的 `--check`，确认启动、模型预热及默认别名。子进程首次启动预算 35 秒，正常请求包含排队在内限时 2 秒。替换前核对旧文件并备份，获授权后切换并重启 staging 桥接服务，核验套接字、文件和实际调用。回退时移出新运行包及两个新增脚本，恢复备份、重启并复核。无需数据库变更或提供方切换。

## 盲测

分类头使用固定的 11 份合成样本，共 2,100 题，包含已公开的 P5.0 旧题。另有 284 道历史题用于开发回归。P5.1 的 500 道合成题单独封存，SHA-256 为 `8cd894534513b644e939cf3d878d95aa2f48f65d1017c52c7a8381041371ca3c`。中文 375 题、英文 125 题，11 类受支持的查询各 30 题，应澄清 170 题。题干去重不能排除语义近似。

在 staging 使用相同的 AiProviderClient 和 stockPreparationIntentPrompt 向两个版本分别发送同一批题。按 ID 配对，缺失、不可用都计错。基线结果在切换前封存，两版完成后运行 `node scripts/ops/qian-p51-report.mjs <各分片路径>`，每次只传一个版本。只统计返回意图的耗时，服务端包含桥接往返，客户端另含测试传输。P95 为排序后的第 475 个。按实际用量区分提供方投票和本地判断。验收目标为准确率至少 95%、服务端 P95 小于 3 秒，误给查询、不可用、缺失均为零。未读取业务表，未测浏览器渲染。
