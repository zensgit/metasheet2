# 小千 P5.4 备料看板

## 识别与澄清

保留 P5.3 的 E5 索引、Qwen 分类器和词表。补充交班、开会、采购回复、移交和缺档问法。原始问句上的时间、指定人员、字段、物料范围、跨项目、复合问题与写操作检查优先。新增的汇报开场白只在剩余问句有独立主题和查询线索时移除。

在已有的低置信度投票之外，新增一条复核路径。E5 分类为澄清且置信度不足，局部邻居有支持或证据接近时，可以结合 Qwen 和完整问句的唯一查询候选请求 495。高置信度否决、第二种明确意图、筛选或未知查询参数继续澄清。发起请求前检查候选能通过现有解码规则。返回的字母只能确认同一个候选或澄清。分类器超时不触发远端调用。

## 验证

```sh
/usr/bin/python3 -B scripts/ops/qian-p54-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p53-routing.test.py
node --test scripts/ops/qian-p54-report.test.mjs
node scripts/ops/qian-p54-report.mjs "$out"/release-?.ndjson
```

用固定摘要的 P5.4 题包、题号和 blind54 标识校验分片，按题号比较 P5.3 与 P5.4。500 道合成题包括 330 道只读查询和 170 道应澄清的问题。两版各测一次，以首轮全部请求为分母。保留失败及超时。客户端统计包括测试传输，服务端统计覆盖 AiProviderClient 调用。前端面板使用这些结果和模拟业务数据回放。历史题的提示词比较与新版盲测单独统计。

## 部署及回退

仅更新 staging 桥接目录的 qian_board、qian_context、qian_evidence、qian_read_scope、qian_confidence、qian_models 六个 Python 模块。安装前核对旧版和分类文件，备份后替换并重启，再核对 13 个模块、后端构建和默认提供方。回退时恢复本次备份并重启。不改数据、模型权重或开关。
