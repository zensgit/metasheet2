# 小千 P6.0 · 分开识别查询意图和当前看板范围

## 运行方式

保留原 495 默认提供方、E5、Qwen3 模型、旧分类器和超时。先在原问检查跨单、设备部位、命名对象、字段、写入和复合请求等限制。P5.10 复测发现的公司级汇总和机架局部查询也在此处拦下。

- 针对同一个 Qwen3 第 27 层向量，分别拟合多分类和二分类岭回归。多分类只用可支持的读请求识别 11 种意图，二分类使用全部样本判断当前整单查询能否覆盖所问范围。分数用于比较，不能解释为概率。只编码一次。
- 新的 TopicHint 代表语义线索，单独不能执行查询。原句必须有询问依据、单一主题并通过参数检查。新路径要求主题、旧分类器、E5 证据一致且范围得分足够高。若向量索引偏向澄清，还要最近邻支持该意图。两个具体意图冲突时不启用新路径。低范围得分可以否决查询。既有 495 复核仍只允许确认原候选或澄清。
- 仅输出看板查询建议。前端确认、后端数据权限和外部写开关保持原样。

## 离线构建与检查

在 P5.3 的离线运行环境中，用发布目录的同级新目录构建。沿用旧分类器对应的 3,100 条合成样本向量，再编码 P5.3 到 P5.10 的 4,000 个已公开合成问题及 268 个开发样本，共 7,368 条训练记录。构建不读取 P6.0 题库或客户数据。语料摘要和类别顺序由构建程序校验。运行时只需新增的 120 KiB 权重文件，不需要训练题。发布版本权重的 SHA-256 为 `5d0493edf3f699eef14df7deaa494e0f672b09a67a446347b64de48bbb1749a5`，不同运行环境重建后须复核摘要和回归结果。

```sh
HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false "$bundle/runtime/bin/python" -B scripts/ops/qian-p60-fit.py "$bundle" "$out/heads.npy"
/usr/bin/python3 -B scripts/ops/qian-p60-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p510-routing.test.py
node --test scripts/ops/qian-p60-report.test.mjs
node scripts/ops/qian-p60-report.mjs "$out"/release-?.ndjson
```

开发对照样本含 44 对中英文问题。另由两组各拟 250 道新题，独立审核、去重并封存。P5.10 与 P6.0 分别通过 staging 的 AiProviderClient 请求同一批 500 题。调度器只预估本地和模型分组，实际请求不包含标签，不复用答案。按题号配对，首次失败计错。后端、客户端单独计时。前端另用模拟数据回放。历史题独立列示。

## 部署与回退

将 heads.npy 安装到 qian-probe-v1 同级的 qian-read-v1 目录。核对 13 个桥接运行文件，备份再替换 qian-p51-probe、qian_probe_client、qian_board、qian_confidence、qian_evidence 和 qian_read_scope。启动前校验权重，损坏时拒绝启动。旧运行包没有新目录时只走原有分类路径。发布后检查新文件、默认模型、后端构建以及实际请求。回退使用对应版本的六个备份文件，移除本次新增的权重目录并重启桥接服务。无数据库变更。
