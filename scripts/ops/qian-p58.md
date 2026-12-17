# 小千 P5.8 备料看板

## 识别范围

维持 495 默认模型、E5 索引、Qwen 分类器及其权重、训练集、超时与前端。本轮调整问句解析和分类结果的使用方式。

- 完整问句先检查是否限定了紧急标记、经办人、交易阶段、附件、物料类别或时间范围。区分询问的计数对象，避免将有效订单、取数次数或检验任务计为看板明细。人名后的“工”仍表示经办人，“人工复核”不指特定员工。
- 采购总数的口语改写须匹配整句。汇报用语、有效行、改版、缺档和进度的扩展问法仍需明确查询对象及所求结果。Qwen 接收未精简的原始问题。
- 对单个可用候选，E5 首选和最近邻都须支持该候选，相似度至少 0.90、至少 3 票、支持度至少 0.55、分差至少 0.20，才允许 Qwen 在分差至少 0.12 时使用 0.35 的最低支持度。较低分差路径仍要求 0.40 的支持度。两项不能同时放宽。E5 倾向澄清和需要 495 复核的状态问句仍沿用原条件。

## 验证

```sh
/usr/bin/python3 -B scripts/ops/qian-p58-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p57-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-availability.test.py
node --test scripts/ops/qian-p58-report.test.mjs
node scripts/ops/qian-p58-report.mjs "$out"/release-?.ndjson
```

开发集含 48 对额外问题，负例逐一模拟 11 个具体类别的高分一致票。独立盲测使用另一批 500 道合成新题，中文 375 道，英文 125 道。11 种整单只读各 30 道，应澄清 170 道。标签仅用于评分，staging 后端只接收问句。两个版本均保留首次返回，按题号配对，失败计错。客户端计时包含测试传输，服务端计时取自 AiProviderClient。前端使用模拟备料数据回放意图，未覆盖真实业务数据及权限。

## 发布范围

仅备份并替换 staging 桥接目录的 qian_board、qian_confidence、qian_context、qian_evidence 和 qian_read_scope。发布前检查旧版本及模型资产，重启后检查 13 个文件、模型别名及后端构建，替换异常时还原备份并重启。本轮不改数据库、生产环境或开关。
