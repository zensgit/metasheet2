# 小千 P5.7 备料看板

## 识别范围

本轮保留 495 默认模型、E5 索引、Qwen 分类器、训练语料、超时与前端。整单查询不能按设备、工位、装配单元、经办人或时间范围筛选。先用完整问句检查这些限制，以及写操作、归因和额外任务。再识别有独立查询内容的会议用语和相邻两版对比。询问是否全数回复或完成时，可以用未回复或未完成清单回答。时效、付款、规则咨询和其他单据的改版不适用。

只对通过范围检查且有明确主题、谓词和查询对象的单个候选采用额外裁决。Qwen 始终读取原问，首选必须与候选相同。两个分类器给出不同的具体查询时不放行。原有状态复核路径保持独立。

| E5 条件 | Qwen 最低支持度 | 最小分差 |
| --- | ---: | ---: |
| 同类且相似度至少 0.86 | 0.40 | 0.12 |
| 同类且最近邻同类、相似度至少 0.90、至少 3 票、支持度至少 0.55、分差至少 0.20 | 0.40 | 0.05 |
| 倾向澄清，但支持度低于 0.70 且分差低于 0.25，最近邻同类且相似度至少 0.90 | 0.60 | 0.25 |

## 验证

```sh
/usr/bin/python3 -B scripts/ops/qian-p57-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p56-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-routing.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-availability.test.py
node --test scripts/ops/qian-p57-report.test.mjs
node scripts/ops/qian-p57-report.mjs "$out"/release-?.ndjson
```

开发集含 67 对问题，负例逐一模拟 11 个具体类别的高分一致票。另用独立封存的 500 道合成新题对比 P5.6 和 P5.7。中文 375 道，英文 125 道。整单只读 330 道，应澄清 170 道。按本地预判分流调度，所有题均实际调用 staging 后端的看板意图识别服务。后端只收到问题，不收到标签或预判结果。按题号配对首次返回，不可用计错，客户端计时含测试传输。前端回放使用模拟备料数据，无法证明真实业务数据答案正确。

## 发布和恢复

仅备份并替换 staging 桥接目录中的 qian_board、qian_confidence、qian_context、qian_evidence、qian_read_scope。重启及核验 13 个文件、模型和后端构建，失败时还原备份并重启。无数据库迁移，不更改生产环境或开关。
