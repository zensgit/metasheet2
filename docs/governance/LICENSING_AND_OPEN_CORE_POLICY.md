# MetaSheet 许可证治理与 Open-Core 双授权规范

本文档定义 `metasheet2` 企业私有主仓的商业版权边界，以及远期开源社区版（Community Edition）的 **AGPLv3 + 商业双授权（Dual-Licensing）** 导出规范。

---

## 1. 当前主仓定位：闭源商业主仓（Proprietary Enterprise Monorepo）

- **许可证属性**：根目录 [`LICENSE`](../../LICENSE) 为专有商业版权声明（`All Rights Reserved`），禁止未经书面商业授权的复制、分发、换皮交付或 SaaS 商业托管。
- **第三方开源组件合规红线**：
  - 仓库核心依赖（Vue、Element Plus、Yjs、Express、Kysely、PostgreSQL 驱动等）均为 MIT / Apache-2.0 / BSD 等宽松许可证，无传染性开源义务。
  - **流程设计器水印保留要求**：前端依赖 `bpmn-js`（遵循 `bpmn.io License`）。在未单独采购 bpmn.io 商业去水印授权前，**严禁通过 CSS、DOM 裁剪或源码补丁移除或遮挡流程画布右下角的 `bpmn.io` 标志**。

---

## 2. 远期 Open-Core 双授权架构（AGPL-3.0-only + Commercial）

当启动社区版发布时，采用 **「私有主仓单向净室导出（Clean-Room Export）」** 模式，严禁将本主仓直接转为 Public（以防历史 Git 提交中的商业套件与运维拓扑外泄）：

| 发行版本 | 仓库形态 | 适用许可证 | 包含模块范围 |
| :--- | :--- | :--- | :--- |
| **MetaSheet Community Edition (CE)** | 独立公开仓（全新净室 Git 历史） | **GNU AGPLv3**（`AGPL-3.0-only`） | 纯净多维表引擎（基础视图、公式、Yjs 协同）、基础表内工作流、`@metasheet/sdk` 插件接口、示例视图插件（如 Gantt）、单机 Docker Compose 部署配置。 |
| **MetaSheet Enterprise / Industry Edition (EE)** | 本私有主仓（`metasheet2`）及离线商业发行包 | **商业专有授权（Commercial License）** | 除包含 CE 全部能力外，独占：工业/ERP 集成内核（`plugin-integration-core`：金蝶 K3 Wise、Yuantus PLM、备料工作台、宜搭幂等投递与对账账本、内网 Bridge Agent）、考勤排班套件（`attendance`）、培训成绩套件（`elearning`）、售后套件（`after-sales`）、智能恢复（`plugin-intelligent-restore`）、钉钉/企微/飞书目录同步、细粒度字段/行级动态权限与 D21 审计锁、离线私有化升级包与 Ed25519 商业 License 激活体系。 |

### 为什么社区版选择 `AGPL-3.0-only` + 商业双授权？
1. **OSI 认证真开源**：开发者与社区用户可自由阅读、自建内网学习和贡献通用插件。
2. **防御第三方云托管白嫖**：任何第三方若修改社区版或基于社区版对外提供网络服务 / SaaS 托管售卖，按 AGPLv3 第 13 条必须完整公开其修改后的全部服务源码；若不愿开源，则必须向版权方采购商业授权。
3. **贡献者许可协议（CLA）前置**：社区版公开仓启用 CLA（Contributor License Agreement），确保外部 PR 合并后版权方仍合法持有发布闭源商业版（EE）的双授权权利。

---

## 3. 代码研发单向依赖准则

在向 Phase 2 解耦演进过程中，所有新增代码必须遵守以下依赖方向：

1. **禁止内核新增反向依赖**：`packages/core-backend/src/multitable` 与通用前端工作台不得再新增对 `attendance`、`stock-preparation`、`yida`、`k3`、`plm`、`elearning`、`after-sales` 的直接硬编码引用；业务拦截与扩展统一通过内核 SPI / 插槽注册。
2. **离线交付包去源码化**：面向私有化客户交付的 On-Prem 安装包仅打包编译产物与运行时迁移，不包含 TypeScript 源码、`.map` SourceMap、测试夹具及 `docs/operations/` 内部运维演练手册。
