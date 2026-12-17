# 小千 P5.6 备料看板

## 识别策略

保持 495 默认模型、E5 索引、Qwen 本地分类器、训练语料和超时设置。先检查完整问句的范围、动作、组合操作及选择条件。只在查询本身有独立主题时识别封闭的会议或汇报开场白。整单查询不支持按物料类别、个人、时间窗口或其他项目筛选。

新增的 ReadCandidate 只用于传递一个待验证的查询意图。必须符合一个查询的主题、谓词和返回内容，同时通过范围检查。Qwen 仍读取完整问题。它的首选类别必须一致，支持度至少 0.40，和第二名的分差至少 0.12。E5 也需给出同一类别，最近邻相似度至少 0.86。若 E5 仅弱倾向澄清，最近邻须支持候选且相似度至少 0.92，Qwen 支持度至少 0.60、分差至少 0.30。两个模型支持不同的具体类别时，本分支不能放行。原有 495 复核路径保留。

## 检查方法

```sh
/usr/bin/python3 -B scripts/ops/qian-p56-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-availability.test.py
node --test scripts/ops/qian-p56-report.test.mjs
node scripts/ops/qian-p56-report.mjs "$out"/release-?.ndjson
```

开发对照题与盲测题独立。自动化测试使用合成的高分投票，逐一检查 11 种候选能否越过范围限制。P5.6 盲测冻结 500 道新题，中文 375 道、英文 125 道，含 330 道只读查询和 170 道应澄清题。staging 后端仅接收问句。首次结果按题号配对，保留超时、失败和模型调用，所有题均进入分母。客户端计时包括测试传输。前端另用模拟备料数据回放两版结果。

## 发布范围

仅替换 staging 桥接目录的 qian_board、qian_confidence、qian_context、qian_evidence、qian_read_scope。核对原版本、模型、后端构建，逐个备份后替换。重启后验证 13 个文件、默认模型及合法和越界查询。异常时恢复备份并重启。不更改数据、开关或生产环境。
