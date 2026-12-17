# 小千 P5.10 备料看板

本版沿用 495 的 DeepSeek、E5 索引、Qwen 分类器、词表和超时设置。分类结果只用于建议当前看板的一种只读查询，前端执行查询仍需业务权限。

- 合入 P5.9 复测后的范围修正。原问指向特定机械单元、材料类别或仅某字段的变化时，先澄清。补充采购方向、紧急程度、跨对象复合问题与办结指令检查。
- 区分采购未回复和未完成。仅在买方和单一否定谓词明确、整句词义可解释、两个分类器支持同一意图时，允许从状态问法识别整单清单。已有复核路径继续拒绝不同采购意图之间的切换。
- 缺档查询需要零件对象、主档、缺失、取数和询问五个要素。会议背景中的代词须有明确采购对象。没有建档与要求建档分别处理。
- 新增 36 对开发样例。逐一把 11 个具体意图设为两个分类器共同的高分预测，检查所有负例均澄清。另含历史错误回归与模型确认、拒绝和冲突测试。

## 验证与复现

```sh
/usr/bin/python3 -B scripts/ops/qian-p510-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p59-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p54-routing.test.py
node --test scripts/ops/qian-p510-report.test.mjs
node scripts/ops/qian-p510-report.mjs "$out"/release-?.ndjson
```

两组各 250 道合成题经独立复核、归一化去重和 SHA-256 封存后用于 P5.9 与 P5.10 对比。中文 375 道、英文 125 道，11 种整单查询各 30 道，应澄清 170 道。评测输入不含标签，预估分流只用于调度。每题向 staging 后端 AiProviderClient 请求一次，按首个响应计分，失败计错。测试端耗时包括请求往返。前端组件回放用模拟数据。历史错题单独回归，不合入新题得分。

## 发布和恢复

仅更新 staging 桥接目录中的 qian_board、qian_confidence、qian_context、qian_evidence、qian_read_scope 五个 Python 模块。发布前校验旧版本、模型和候选启动检查，逐文件备份再替换。重启异常还原备份，发布后核对 13 个运行文件、后端构建、默认模型及实际请求。无数据库迁移或生产开关变化。
