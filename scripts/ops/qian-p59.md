# 小千 P5.9 备料看板

## 查询与限定条件

P5.9 保持 495 默认模型、E5 索引、训练语料、Qwen 分类器及超时配置。只处理当前备料看板上可执行的单个只读查询。

1. read_limit 在完整原问上识别不支持的限定条件。返回条件类别，避免携带单号、人员等内容。筛选零件家族、引用其他单据、要求代做判断、附加操作等先行澄清。
2. 仍不确定时，complete_read 按可用查询检查必需成分。例如缺档查询须有零件对象、主档、缺失、取数和询问依据。候选必须唯一，未识别的额外文字可阻止此路径。查询证据不能覆盖原问的限制。
3. E5 和 Qwen 仍须支持同一查询才能在本地采用候选。两者给出不同的具体意图时不进入新增复核路径。若 E5 仅弱倾向澄清而最近邻支持候选，或同类投票的支持度略低，且文本独立支持一个候选，可请求 495 复核。已有状态查询保留其原有条件。
4. 发出前验证解码范围，收到答复后重新从原问题确定候选和范围。模型只能确认同一个候选或要求澄清。查询识别成功不代表用户已获数据权限。

## 验证

```sh
/usr/bin/python3 -B scripts/ops/qian-p59-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p58-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-availability.test.py
node --test scripts/ops/qian-p59-report.test.mjs
node scripts/ops/qian-p59-report.mjs "$out"/release-?.ndjson
```

新增 50 对独立开发样本。负例逐一模拟 11 个具体意图获得一致的高分。另有两组独立拟题、交叉复核、去重后封存的 500 道合成新题，中文 375 道、英文 125 道。11 种整单查询各 30 道，应澄清 170 道。P5.8 与 P5.9 的首次响应按题号配对，失败计错。测试端仅预估分组，不复用答案。所有请求通过 staging 后端的 AiProviderClient，输入不含标签。服务端与测试端分别计时，前端组件使用模拟业务数据回放。

## 发布与恢复

仅备份并替换 staging 桥接目录的 qian_board、qian_confidence、qian_context、qian_evidence 和 qian_read_scope。发布前检查旧版本及模型资产，重启后验证 13 个运行文件、模型别名、后端构建和查询。替换异常时还原备份并重启。无需数据库迁移，不修改生产环境或开关。
