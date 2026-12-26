# MetaSheet 许可证治理与 Open-Core 双授权规范

本文档定义 `metasheet2` 企业主仓的商业版权边界，以及未来社区版的双授权导出规范。实际仓库和镜像可见性须分别按[切换清单](../operations/phase0-private-switch-checklist.md)核实。

---

## 1. 当前主仓定位：闭源商业主仓（Proprietary Enterprise Monorepo）

- **许可证属性**：根目录 [`LICENSE`](../../LICENSE) 为专有商业版权声明（`All Rights Reserved`），禁止未经书面商业授权的复制、分发、换皮交付或 SaaS 商业托管。
- **第三方开源组件合规红线**：
  - 第三方依赖各自适用原许可证。按实际交付版本核对直接依赖和传递依赖，保留适用的授权文本、版权声明及署名。
  - **流程设计器水印保留要求**：前端依赖 `bpmn-js`（遵循 `bpmn.io License`）。在未单独采购 bpmn.io 商业去水印授权前，**严禁通过 CSS、DOM 裁剪或源码补丁移除或遮挡流程画布右下角的 `bpmn.io` 标志**。

---

## 2. 远期 Open-Core 双授权架构（AGPL-3.0-only + Commercial）

当启动社区版发布时，采用 **「私有主仓单向净室导出（Clean-Room Export）」** 模式，严禁将本主仓直接转为 Public（以防历史 Git 提交中的商业套件与运维拓扑外泄）：

| 发行版本 | 仓库形态 | 适用许可证 | 包含模块范围 |
| :--- | :--- | :--- | :--- |
| **MetaSheet Community Edition (CE)** | 独立公开仓（全新净室 Git 历史） | **GNU AGPLv3**（`AGPL-3.0-only`） | 纯净多维表引擎（基础视图、公式、Yjs 协同）、基础表内工作流、`@metasheet/sdk` 插件接口、示例视图插件（如 Gantt）、单机 Docker Compose 部署配置。 |
| **MetaSheet Enterprise / Industry Edition (EE)** | 本私有主仓（`metasheet2`）及离线商业发行包 | **商业专有授权（Commercial License）** | 除包含 CE 全部能力外，独占：工业/ERP 集成内核（`plugin-integration-core`：金蝶 K3 Wise、Yuantus PLM、备料工作台、宜搭幂等投递与对账账本、内网 Bridge Agent）、考勤排班套件（`attendance`）、培训成绩套件（`elearning`）、售后套件（`after-sales`）、智能恢复（`plugin-intelligent-restore`）、钉钉/企微/飞书目录同步、细粒度字段/行级动态权限与 D21 审计锁、离线私有化升级包与 Ed25519 商业 License 激活体系。 |

### 社区版发布前的授权核对

1. 核实拟导出代码的版权归属、第三方许可及历史贡献授权。社区版只涵盖权利人明确发布的内容。
2. 按 [AGPLv3 第 13 条](https://www.gnu.org/licenses/agpl-3.0.html#section13)，修改程序并让用户通过网络与修改版交互时，应向这些用户显著提供免费获取该版本对应源码的途径。具体范围按许可证中对应源码的定义核对。单纯托管未修改版本不会因此要求公开全部服务代码。
3. 如需将社区贡献纳入商业版，先核对贡献者许可协议（CLA）是否授予相应的再许可权，并保留签署记录。

---

## 3. 代码研发单向依赖准则

在向 Phase 2 解耦演进过程中，所有新增代码必须遵守以下依赖方向：

1. **禁止内核新增反向依赖**：`packages/core-backend/src/multitable` 与通用前端工作台不得再新增对 `attendance`、`stock-preparation`、`yida`、`k3`、`plm`、`elearning`、`after-sales` 的直接硬编码引用；业务拦截与扩展统一通过内核 SPI / 插槽注册。
2. **离线交付包去源码化目标**：只交付编译产物、运行时迁移及客户部署所需文件。交付前分别检查 ZIP 和 TGZ，排除测试套件、Source Map、内部笔记和无关源码。

当前多维表包还依赖 SDK、SQL Server 验收脚本、运行时模板及部分操作手册。迁移中也包含 TypeScript 文件。交付前按[打包清单](../../scripts/ops/multitable-onprem-package-build.sh)和[验包脚本](../../scripts/ops/multitable-onprem-package-verify.sh)核对实际内容。需要完全无源码交付时，须先替换这些依赖并通过安装、升级与回退验证。
