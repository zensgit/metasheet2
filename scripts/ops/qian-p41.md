# 小千 P4.1 模型切换与回归

看板、采购和视图请求沿用现有会话、权限、开关与额度检查。模型只能提出候选意图或从每日建议中选择一句。数字、项目范围、供应商和交期条件仍由业务代码核对。模型输出不能直接执行查询或写入。

## 配置

保留现有入口 `qian-deepseek-495.py`。部署时同目录放置 `qian_semantics.py` 和 `qian_models.py`。运行时配置由管理员从命令行通过 `--profile` 指定，未传时使用 495。配置文件必须在受控目录内，不能来自浏览器请求。每次只启用一个适配器。

| 配置 | 适用范围 | 后端 MULTITABLE_AI_MODEL |
|---|---|---|
| `{"adapter":"deepseek-495"}` | 现有 495 服务，需本机已配置的钥匙串代理 | `deepseek-v4.1-flash-495` |
| `{"adapter":"tfidf"}` | 单轮意图基线，仅支持看板。需同目录下 `fixtures/qian-assistant-model-cases.json` | `qian-tfidf-v1` |
| `{"adapter":"loopback","model":"example/local:1.0","port":12345}` | 同机运行、无需密钥的 OpenAI 兼容服务。示例中的模型和端口需要按部署填写 | 与配置中的 model 完全相同 |

兼容服务须实现 `POST /v1/chat/completions`，原样返回所选模型标识、用量及单条答案。路由答案为一个许可字母，摘要为所选建议的首字。适配器不跟随重定向，不读取 495 密钥。候选服务必须自行满足本地处理要求。不要配置转发到外部的代理。切换前先在隔离环境验证。

## 复现 200 题对照

固定单轮、无上下文，11 种意图各 12 题，另有 68 题应澄清。两名 AI 分别编写和复核，未由真人审核。与本地分类器旧样本按规范化文本去重。仅评估模型适配后的意图建议，不能代表页面数据查询或真实用户问题。题库一旦用于调优，只应作为回归集。

以下命令从仓库根目录运行。第一组测试与 CI 离线运行，采集仅使用固定的合成题。每次使用新目录，避免覆盖已有记录。

```sh
set -e
out=$(mktemp -d)
python3 scripts/ops/qian-p41-adapters.test.py
node --test scripts/ops/qian-deepseek-495.test.mjs scripts/ops/qian-p41-compare.test.mjs
python3 scripts/ops/qian-p41-capture.py "$out/local.json"
```

以下实测需要对应服务的授权。495 逐题推理会占用唯一推理槽，宜在空闲时运行。兼容模型可用 `--loopback-profile` 加配置文件路径替代 `--live-495`。比较时可追加多份 `--responses`。

```sh
python3 scripts/ops/qian-p41-capture.py --live-495 "$out/495.json"
node scripts/ops/qian-p41-compare.mjs \
  --cases scripts/ops/fixtures/qian-p41-standard.json \
  --sha256 a3979b7cc7c8c0d5669d86a5cacd69344687c3109a6bca68375666fced86b0b4 \
  --responses "$out/495.json" --responses "$out/local.json" > "$out/comparison.json"
```

完整性校验独立于质量。报告按题号对齐，缺题和不可用均计入总数，列出误接收、误拒绝和延迟分位数。采集文件绑定题库摘要，但来源未签名。不同执行路径的延迟不作直接差值。报告不能授权自动换模。CI 使用离线分类器，不调用 495。

## 切换和恢复

1. 记录原有服务启动参数、代码版本和后端模型配置。运行 `python3 scripts/ops/qian-deepseek-495.py --profile "$profile" --check` 做静态校验。兼容服务只输出脱敏别名。另行完成与基线同题实测，核查应澄清的请求和模型可用性。
2. 得到该环境的变更授权后，停止旧桥接实例，保留原套接字目录，以相同服务身份和新配置启动。通过现有部署机制同步后端模型标识，保留原有本地供应商、额度和权限设置。模型名不匹配时请求会被拒绝。
3. 在演示项目核对普通查询、含供应商的多轮交期追问、拒绝下单、管理摘要。轻量分类器不支持摘要或视图，页面仍应显示已核对数据。失败时按原启动参数和后端配置成对恢复，验证原模型与上述操作。
4. 服务连续三次推理故障后暂停请求 30 秒，到期后由下一次请求探测。过长输入、无此能力或槽位繁忙不会触发暂停。没有自动重试或跨模型转发。捕获程序遇到暂停会保留已有记录并退出，不会将跳过的题目当作已测。
