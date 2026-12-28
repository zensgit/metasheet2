# 离线商业许可的签发、部署与续期

本流程适用于后端服务。许可检查默认关闭，只有 `COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED=true` 才会启用。上线和开关变更须单独获批。首次配置先在隔离环境用合成数据演练。

## 1. 确认范围

| 证书模块 | 当前受控范围 |
| --- | --- |
| `attendance` | 考勤、考勤管理及对应会话能力 |
| `workflow` | 工作流、设计器、模拟路由及对应会话能力 |
| `k3_plm` | PLM、工作台、嵌入页、PLM 联邦查询和导入及对应会话能力 |
| `elearning` | 学习应用安装、课程、签名媒体播放及对应会话能力 |

授权模块仍需原有的产品开关、用户权限和组织范围。未购买模块的受控请求在身份校验后返回 HTTP 403 和 `COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED`。现阶段不对其他模块、后台任务、席位数和租户数实施该限制。客户控制服务器和配置时，离线许可本身无法防止其修改程序或关闭校验。

## 2. 在签发端准备证书

在受控签发机的仓库根目录执行。签名私钥仅在签发机上保存并按内部制度备份。签发目录必须在仓库和构建上下文之外。以下示例使用测试标识，生产签发时应按已批准的合同配置。

```sh
umask 077
issuer="$(mktemp -d)"
tool=scripts/ops/commercial-license-tool.mjs
node "$tool" keygen --out-dir "$issuer" --key-id demo-v1
node -e 'console.log(JSON.stringify({
  keyId: "demo-v1", customerId: "demo", customerName: "示例单位",
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  editions: ["attendance"], limits: { maxTenants: 1, maxSeats: 5 },
  deploymentBinding: { deploymentId: "demo-site" }
}))' > "$issuer/claims.json"
node "$tool" issue --private-key "$issuer/demo-v1.private.pem" \
  --claims "$issuer/claims.json" --out "$issuer/demo.lic"
node "$tool" verify --public-key "$issuer/demo-v1.public.pem" --key-id demo-v1 \
  --token-file "$issuer/demo.lic" --deployment-id demo-site --require-edition attendance
```

省略 `issuedAt` 和 `licenseId` 时，工具使用当前时间和新 UUID。签发前校准时钟，确认到期时间和模块。续期复用受信签发密钥，轮换密钥须换用新 ID。重复执行 `keygen` 遇到已有密钥文件会停止。

## 3. 在隔离环境核对挂载

只向运行端交付公钥和许可文件。通过可信渠道核对公钥来源，将这两个文件放入专用目录，限制读取权限，确认后端进程可读。不要把私钥、证书内容或客户信息写入镜像、仓库、工单或日志。

Docker 示例将宿主机的 `/srv/metasheet/license` 只读挂载到后端。按实际路径调整[挂载示例](../../docker/compose.license.example.yml)。在已有 `docker/app.env` 的工作区运行以下检查。全新检出时，可在单独的临时副本中放入空的 `docker/app.env` 用于配置校验。该命令不创建容器，也不核实挂载目录是否可读。

```sh
docker compose -f docker-compose.app.yml -f docker/compose.license.example.yml config --no-env-resolution --quiet
```

容器启动配置须包含同一份挂载文件。直接部署时改用后端进程可访问的本机路径。按[环境示例](../../docker/app.env.example)配置后端，先保持总开关关闭。

```dotenv
COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED=false
COMMERCIAL_LICENSE_PUBLIC_KEY_ID=demo-v1
COMMERCIAL_LICENSE_PUBLIC_KEY_FILE=/opt/metasheet/license/demo-v1.public.pem
COMMERCIAL_LICENSE_FILE=/opt/metasheet/license/demo.lic
COMMERCIAL_LICENSE_DEPLOYMENT_ID=demo-site
```

使用文件时清除旧的内联 `COMMERCIAL_LICENSE_TOKEN` 和 `COMMERCIAL_LICENSE_PUBLIC_KEY_PEM`，它们优先于文件。单公钥模式也要清除旧的 `COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON`。证书绑定主机指纹时，运行端还要提供匹配的 `COMMERCIAL_LICENSE_HOST_FINGERPRINT_SHA256`，签发端验证时增加 `--host-fingerprint`。

## 4. 验收、续期和回退

1. 在获批的演练环境把开关改为精确的小写 `true`，让后端进程重新加载环境变量。使用平台管理员身份读取 `GET /api/admin/license/status`，核对 `data.status` 为 `valid`、授权模块和有效期符合预期。开关关闭时返回 `disabled`，不会验证证书。
2. 用具有相应用户权限的测试账号检查会话和受控接口。示例只授予考勤，工作流应被拒绝。许可缺失、失效或绑定不符时，全部受控模块收紧。排查时只记录状态、固定错误码和时间。
3. 到期前签发并验证新证书。保留上一个有效版本，在同一挂载目录下以临时文件和原子重命名替换 `.lic`。同路径文件的变化在下次请求生效。更换公钥 ID 或环境配置时须重新加载环境变量。已有页面可能需要刷新会话。
4. 验收失败时停止推广，恢复此前有效的公钥、证书和匹配的环境配置，重新核实管理员诊断与接口结果。禁用强制校验需单独批准。演练结束后清理临时测试密钥和证书。

可在仓库中运行 `pnpm --filter @metasheet/core-backend exec vitest run tests/unit/commercial-license-http.test.ts`。这组测试生成临时证书并验证换证、拒绝和权限检查，不依赖真实客户数据。
