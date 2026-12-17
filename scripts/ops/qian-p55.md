# 小千 P5.5 备料看板

## 查询和服务故障

保持 P5.4 的 495 默认模型、分类权重、词表和索引。单题分类预算仍为 2 秒，含排队时间。没有收到任何字节时，后台最多再等 5 秒，只验证并丢弃原序号的应答。部分响应或格式错误直接重启，旧进程尚未退出时禁止重复启动。冷启动预算为 50 秒。索引或分类器不可用时，桥接服务返回 HTTP 503，服务故障计错。正常澄清仍返回 200。

先检查完整问句的操作、范围、判断、反问和混合意图。扩展状态问法要求完整语句可解释，且只对应一个查询。缺档查询要有零件清单请求和明确的缺档证据。扩展路径要求 E5 类别、最近邻及本地分类结果一致，最近邻相似度至少 0.93，分类支持度至少 0.50、分差至少 0.15。只有 495 复核同一候选后才能放行。原来规则明确的只读路径仍可本地完成。

## 验证

```sh
/usr/bin/python3 -B scripts/ops/qian-p51-client.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-availability.test.py
/usr/bin/python3 -B scripts/ops/qian-p55-routing.test.py
node --test scripts/ops/qian-p55-report.test.mjs
node scripts/ops/qian-p55-report.mjs "$out"/release-?.ndjson
```

P5.5 合成盲测题按英文 125 道、中文 375 道封存。十一类看板只读各 30 道，应澄清 170 道。开发回归题另计。P5.4 和 P5.5 分别通过同一 staging 后端发起首轮请求，标准提示词只传问题。按题号配对，失败、超时和漏题计错。服务端时长采用 AiProviderClient 计时，客户端含测试传输。另用实测结果在本地面板回放，使用模拟业务数据。

## 部署及回退

只更新 staging 桥接目录中的 bridge、qian_board、qian_confidence、qian_context、qian_evidence、qian_models、qian_probe_client、qian_read_scope。替换前核对原版本和模型文件，备份差异文件。重启后校验 13 个模块、默认模型和后端版本，实测澄清和合法查询。失败时恢复本次备份并重启。权重、业务数据、开关和生产环境均保持不变。
