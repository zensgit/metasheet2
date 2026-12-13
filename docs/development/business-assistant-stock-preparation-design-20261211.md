# MetaSheet 业务助理设计：从备料问数到生成多维表

设计稿 · 2026-12-11 · 代码基线 `302924d7f4b48b32c65cb6722256e1be46da018d`。面向备料业务负责人、产品和前后端实施人员。文中“已有”指该提交上的代码能力，“首版”指拟开发并用合成数据验收的功能。文末源码链接固定到该提交。

## 1. 要交付的工作

MetaSheet 和元图 PLM 的助理统一命名为“小千 / Qian”，寓意是帮用户从千头万绪中理出头绪。入口提示为“问小千 / Ask Qian”。面板标题下显示当前业务范围。MetaSheet 已接入备料项目和多维表。元图 PLM 原生工作区的首个本地开发切片在右上方会话卡提供同名入口，按当前用户权限读取所选零件的修订版与生命周期状态。两边独立上线。

让采购员从项目备料页问“哪些外购项还没回复”，核对命中的有效行，再说“把这些做成今天的跟进表”。也允许用户在普通多维表工作台说“新建一张采购跟进表，要有负责人、需求日期和状态看板”。前者要带入有来源的业务数据，后者可以从空表开始。两种结果都应能在现有工作台打开、编辑。

| 谁在使用 | 要完成的工作 | 交付物 |
|---|---|---|
| 备料员 | 知道当前项目拉了多少有效行、卡在哪一步、哪些事项要人确认 | 带来源和读取时间的项目摘要，以及现有处理页面入口 |
| 采购员 | 找出有效外购行中的未回复项，区分已有回复但未完成的项 | 可核对的清单；有视图管理权时可保存筛选视图 |
| 项目负责人 | 核对一次变化是否影响已有人工意见，把要查的事项分给同事 | 固定本次范围的独立跟进表，保留来源入口，另设负责人、状态、复核意见和跟进截止日 |
| 普通表设计者 | 描述一张需要的业务表，预览字段和视图，然后创建 | 已有 Base 中的一张空表；可选 AI 摘要列按现有字段权限配置 |

首版以单项目、单源表、单张新表为单位。跨项目排名需要跨项目可比的指标和授权；库存缺口需要库存、占用和需求数据；采购建议还需要订单、收货和单位规则。界面遇到这些问题应指出缺哪个数据源或口径。跨系统查询和写回不进入首版验收。

### 市场已有的做法与备料产品的选择

| 公开产品 | 已有做法 | 对 MetaSheet 的启示 |
|---|---|---|
| Airtable Omni | 用户通过对话问数据、搭应用和改记录；工作区可开关 AI，Base 的所有者或创建者可配置 Omni，执行权限随当前用户。 | 表上是否启用助理，与发起人此刻能读取或修改什么，是两个独立判断。[Airtable 官方说明](https://support.airtable.com/articles/1744327578-Using-Omni-AI-in-Airtable) |
| 飞书多维表格 | 用户可描述业务流程来搭建应用，也可在字段中配置来源、生成范围及自动更新方式。 | 聊天建表和逐列生成可以并存。备料有人工回复与复核意见，因此先配置，再由用户决定生成和写回范围。[AI 搭建应用](https://www.feishu.cn/hc/zh-CN/articles/319264811343) · [AI 字段捷径](https://www.feishu.cn/hc/zh-CN/articles/464880997049) |
| Notion AI | 回答遵循发起人的既有内容访问权限。 | 项目看板、归档、采购回复应分别使用各自的授权读取入口。新增一个聊天框不能扩大检索范围。[Notion 官方说明](https://www.notion.com/help/notion-ai-security-practices) |

自然语言建表已经是市场常见能力。MetaSheet 值得验证的差异在采购交接。现场新位置出现同一料号，采购员可以把本次需要核对的需求固定下来，同事打开跟进表时用自己的权限查原行；后续回复和复核意见可以分别追踪。是否真正节省时间，应让采购员用同一合成项目分别完成手工筛选和助理建表，比较遗漏、错配、耗时，再决定推广范围。

## 2. 一个容易答错的现场问题

客户指南中的 S-01 第一次独立出现在第 1 批，第 2 批又出现在 P-07 下。旧位置失效，新位置有效。新行的“首次批次”仍为第 1 批，“本次拉取”为第 2 批；旧行可能已有人工填写内容。批次列标的是建立行的那次拉取。一次只有更新的刷新可以不产生新批次。[客户批次说明][batch]

用户问“这个料是新加的吗，要再买一次吗”，答案应依次说明物料首次出现的批次、当前位置建立的批次，以及当前用户能核对的人工记录。若已能看见旧回复，则给出旧行入口。需求是否增加、旧订单是否覆盖这次需求，需要另外举证。料号相同只能作为人工搜索条件；它不能证明两个位置、两次需求或两张订单相同。用户若要处理不确定项，可生成“核对原采购是否覆盖本次需求”的工作记录。

### 首版业务口径

| 提问 | 权威来源与计算规则 | 返回时要说清楚的情况 |
|---|---|---|
| 项目拉了多少行 | 项目看板区分现场目标表的有效行、已拉取行和归档快照行；读取对应就绪标记及是否触及扫描上限 | 显示“现场项目表”或“归档快照”。未就绪、受限计数和真实零值分别呈现。[项目看板][board] |
| 哪些外购项未回复 | 在用户可访问视图中筛有效行，用本项目字典解析外购选项；采购回复为空或只有空白。统计匹配记录数；有可读且可靠的物料标识时另报去重物料数 | 自制/外购未判定另列。缺字段、读不到字段或字典未绑定时给出原因。人工补充行有自己的来源，是否纳入由当前视图和有效条件决定。[备料字段][fields]、[人工行][manual] |
| 哪些采购还没完成 | 在同一业务范围读取采购完成标记、回复和回复日期。区分已回复未完成、未回复未完成，以及旧数据中无法判定的值 | 回复文本、采购完成、实际到货分别是人工意见、部门状态和实际业务日期；回答保留缺值。[部门响应字段][done] |
| 缺哪些件 | BOM 展开中的缺件表示零件库找不到被引用的零件。经过权限校验的缺件清单提供种数、出现次数和路径；截断时显示清单覆盖范围 | 明示“阻塞 BOM 拉取的缺件”。库存缺口另行取数；不同单位的数量只有在换算规则成立时才汇总。[BOM 展开][bom]、[缺件清单契约][missing]、[单位匹配][units] |
| 上次变了什么 | 归档快照差异回答该快照相对其前一快照的变化类别和计数。现场刷新优先读当前变更计划，展示提议中、已写入或待复核等相应状态 | 回答写明可证明的两次快照或现场计划。一个记录可有多类变化，各类计数不能简单相加当作记录数。[快照差异][diff]、[变更计划][plan] |
| 轮到谁、仓库完成了吗 | 项目交接游标表示上游接力，末端采购和仓库并行。部门完成标记在记录上 | 分别呈现项目环节和行级完成情况。推荐下一步可链接现有工作台；交接、审批和刷新确认仍由原业务流程处理。[交接规则][handoff] |

## 3. 源码决定的实现边界

| 已有入口 | 对助理实现的约束 |
|---|---|
| 备料插件项目目录、项目看板、私有刷新计划 | 看板沿用备料操作及读取权限，从登录主体取得租户。插件的服务账号读取不代表提问人有多维表明细权限。私有计划要求拉取层权限，有分页、审计和读取凭据。只读助理可解释已获准读取的状态；业务确认继续使用原页面。[路由注册][integration]、[私有计划契约][plan] |
| 多维表视图、记录读取、聚合 | 复用当前用户的可见字段、记录权限、视图筛选和派生字段保护。调用前检查指定视图的访问权及归属。聚合有整表上限，默认 10,000 行；部分计算字段和关联字段筛选不支持。超限返回“当前无法给出准确合计”，不把底层预检的全表行数带给用户。已配置视图的分组与临时要求的任意分组应分开支持。[视图读取][view]、[视图聚合][aggregate]、[单行鉴权][read] |
| AI 字段及模型服务 | 单条预览以记录可读为前提，屏蔽不可读来源；写回另查行和字段编辑权。字段配置走字段管理权。已发版字段支持摘要、分类、提取和翻译，目标为文本类字段。新助理复用受治理的建议服务，维持业务数据本地路由。[字段运行][shortcut]、[字段配置][aiconfig]、[模型服务][model] |
| 模板与建表 | 模板安装通过模板 ID 解析已知描述并创建一个新 Base。现有 Base 里建一张表则有专门建表入口，显式目标 Base 会检查存活和调用者能力或 Base 所有权。保存为自定义模板时，一些跨表引用和公式会降级。要带入真实数据和来源，必须另外设计记录写入与授权。[建表入口][create]、[安装器][install]、[模板提取][extract] |
| 登记备料项目表的结构保护 | 非平台管理员不能管理项目表字段。满足条件的备料主管理员可保留其原本已获授的视图管理权。能填采购回复的成员仍可能无法新建 AI 列或保存共享视图。[项目表结构保护][clamp] |

## 4. 权限决定谁能问、谁能建、谁能看到生成结果

**已有行为。** 现有 AI 可用性接口给登录用户一个部署级布尔值。现有 AI 字段没有要求每名编辑者逐人授权；运行时以发起人的表、行、字段权限判断。某人曾创建表或曾编辑一行，都不能单独推导出管理字段、管理成员或读取所有行的权力。[部署可用性][availability]、[字段创建][fieldcreate]

**首版设计。** 企业管理员决定助理可用及模型路由。普通表继承企业策略；需要逐表禁用时，由具备 `canManageSheetAccess` 的人设置“允许本助理使用本表”的收紧策略。表创建者若具有该能力可以设置；参与编辑人员按已有授权使用。客户端传入的角色、表所有者或租户标识不作授权凭据。企业策略、表策略、用户操作权限三者同时成立方可执行。[权限计算][perm]

| 动作 | 生效的权限与时机 |
|---|---|
| 当前视图问数、点开证据 | 查询时验证租户、视图、字段、行和表存活；点开和后续追问时重新验证。不可读字段不能作为筛选、分组、排序和摘要的依据 |
| 请求项目级业务状态 | 沿用该业务读接口的门槛。能读某张表与能读项目级看板是两项能力，返回内容明确标示作用范围 |
| 保存共享筛选视图 | 检查源表的 `canManageViews`、可选字段和项目表结构保护；权限不足时仍可使用本轮临时筛选 |
| 新建空表或独立跟进表 | 查目标 Base 的建表权，按既有规则检查建字段、视图和记录的相应能力；创建后以当前用户打开结果。目标与来源分别鉴权 |
| 配置 AI 摘要列、批量填充 | 配置检查 `canManageFields`；填充沿用已有批量预览及确认写入路径。目标字段对该操作员只读时禁止写入。[批量提交][bulk] |
| 开启本表助理、调整分享 | 表策略变更与成员管理分开记录。助理生成结果沿用目标的真实可见范围；生成草案、创建表、扩大分享是不同操作 |

**复制数据的关键选择。** 首版支持空表和“带受控来源引用的跟进表”。如果无法证明目标读者都能接收某个源字段，先生成工作字段（状态、责任人、复核意见）和受控入口。入口打开时以当前查看者身份读取源记录，标题、悬浮预览、导出也执行相同限制。若连事项的存在或行数都不能向目标受众披露，则仅允许建空表或选择可验证的私有目标。报价摘要、数量汇总等衍生结果继承其来源的披露约束。私有 Base 也要按实际授权验证，不能只看名称或创建者。

**策略范围。** 表设置首版只管理业务助理。若产品以后改名为“禁止本表使用所有 AI”，必须将现有字段预览、运行、异步批量任务、公式建议等入口都接入该策略，并为进行中的任务规定撤权行为。旧 AI 字段的部署级布尔值不能充当这项策略。

## 5. 一次对话在服务端怎样执行

1. **解析上下文。** 项目页传当前项目定位信息；多维表页传当前 Base、表、视图和选中记录。后端从会话获取用户及租户，验证这些对象可访问且属于同一业务上下文，生成本轮可用的动作和字段集合。
2. **识别意图。** 优先匹配已验证的问题和业务词典。确需模型时走现有多维表受治理调用入口 `runShortcutCore`，业务类别由服务端固定为 `business`。输入采用必要的可见字段标签、允许的动作和词义，按结构解析建议；未知字段、未支持操作或歧义转为澄清。提示词中的客户文本作为数据，模型输出只能选择受支持的意图。不执行模型生成的 SQL、脚本、URL 或写入命令。
3. **执行受权读取。** 首批意图为项目状态、采购跟进筛选、视图计数、快照变化摘要、当前刷新计划。由后端分别走多维表或插件的既有鉴权入口，保留原业务审计。提问可自由表达；尚未覆盖的意图返回可操作的澄清或已有业务入口。
4. **将来源连到真实记录。** 私有计划若给出明确记录 ID，则验证其属于当前绑定项目表，再按提问人身份读取对应行和列。归档差异只给类别、指纹或摘要时，返回摘要或归档页入口。需要历史逐行对照时，新增经授权的稳定对应关系，经重复料号、同料不同位置、失效行验证后启用。无法唯一对应的项供获权用户核对，不自动移植旧回复。
5. **构造答复。** 数字、单位、口径、覆盖状态和证据入口由后端产生；模型可润色说明。事实引用只能指向服务端本轮产生的证据 ID。接口以 `complete / partial / unavailable` 表示覆盖情况；受限数据的存在及数量不得通过“未展示多少条”暴露。
6. **支持追问。** “这些”“上一批”绑定上一轮的查询定义、对象范围和可用版本。用户切换项目时新建范围。结果已变化时显示更新时间或要求重新预览；撤权后重新打开对话也不返回旧的值。首版对话正文仅保留在当前页面内存，刷新可重新发起查询。

**模型不可用时的体验。** 部署已允许助理、但模型离线时，保留预定义问数和基于模板的草案，显示明确的能力状态。业务数值照常由查询返回。企业或表策略禁用助理时停止这条助理路径。真实模型调用要按用户限流、预留并结算用量；本次实现复用 AI 字段服务的持久预留与结算，意图和结构建议均使用 `action=suggest`，不需要记录或字段 ID。费用、不可用原因和错误码可记录，提问原文、采购回复和客户料号不进入运行日志。[模型服务][model]、[用量预留][meter]

## 6. 拟新增的接口和数据

下表是实施建议，路径均为新增的内部 API。前端不提交模型编造的对象 ID 来代替服务端草案，也不通过连续调用多个写接口拼装一次建表。

| 接口 | 请求的核心字段 | 响应与约束 |
|---|---|---|
| `POST /api/business-assistant/query` | `question`、页面上下文、可选 `priorResultId`，固定入口可传已知意图 | 返回意图、口径、合法数据范围、读取时间、计数/单位、分页明细、受控证据、覆盖状态、可用后续动作和 `resultId` |
| `POST /api/business-assistant/drafts` | `kind` 取空表、跟进表或保存视图；目标 Base 或源表、描述、可选 `resultId` | 返回草案 ID、版本、字段/视图配置、预计记录数、披露方式、目标受众、未解决项。预览只保存临时草案元数据，不创建业务表 |
| `POST /api/business-assistant/drafts/:id/commit` | 所确认的草案版本，用户由会话确定 | 同一人确认同一版本只产生一个结果。成功返回真实表/视图入口；草案过期、源版本改变或权限撤销时返回可理解的状态 |
| `GET /api/business-assistant/evidence/:id` | 不透明的证据标识 | 再查当前权限和源对象存活，仅返回允许的摘要或应用内导航目标；不存在与无权访问采用一致的资源隐藏语义 |

查询结果短期绑定租户、发起人、源表、视图、筛选、意图版本和来源记录版本。工作跟进表中的**持久来源引用**另行存储租户、源对象和目标记录的对应关系，不能使用会过期的对话结果令牌。打开持久来源时按查看者重新校验源与目标；源已删除或不可读统一显示“来源当前不可查看”。服务端短期草案只保存执行所需的定义、版本和引用；标题等用户输入按业务数据保护并到期清理。

首版生成选用明确的目标 Base。普通表支持文本、长文本、数值、日期、布尔和限定选项，支持网格、按状态的看板；人员字段只有在目录身份和目标字段类型均可验证时启用。旧项目缺字段则给出缺失提示。名称相近不自动对齐；字段和视图的引用由后端解析到新生成的真实 ID。建议的“回复摘要”列走已有 `aiShortcut` 校验和填充流程。源值仅为受控引用时，用户可在有权限的源页面预览摘要；生成器不能把引用伪装成可读文本字段。

### 提交、重试与并发

- 先冻结要创建的字段、视图、目标受众、可带入字段以及有限大小的记录集合。源记录变动、成员授权变化、目标变化或筛选集合改变时，重新预览并显示差异。空表只重新检查目标和结构。
- 建表在一个事务内写入新表、字段、视图、约定数量的记录、来源引用和提交结果。复用平台写入围栏、类型校验和提交后事件。模板预检和 provisioning 可复用；在已有 Base 建表时，调用前须执行对应路由的能力判断。[平台建表][create]、[结构创建原语][provision]
- 对 `租户 + 发起人 + 草案 ID + 草案版本` 建唯一提交约束。并发点击只认领一次，响应丢失可重放；重放前仍检查能否访问产物。某一步失败全部回滚，返回可重试状态。现有模板安装的限时去重允许特定故障下降级，需要另做草案级提交保证。
- 首版只提交有界集合，建议先用 **200 行**作演示上限，这是待压测的产品取值。超过时允许缩小范围、建空表或在具备权限时保存实时视图。分页列表只代表该页，不能直接作为全量填充结果。生产写入与权限并发变化的检查必须与事务绑定，覆盖不到的权限变化须转为重新预览或受控引用。

## 7. 页面与交付顺序

现有[项目备料页][projectui]和[多维表工作台][workbench]共用一个侧栏。页首显示当前项目、表或视图；回答展示统计口径、读取时间、明细入口。建表预览直接列出目标位置、可见受众、列来源和预计记录数。有歧义才让用户选择，例如“缺件”指 BOM 零件库还是库存。点击“继续复核”进入已有备料复核页，避免聊天确认替代项目号、读取凭据和计划指纹。

| 切片 | 给用户的增量 | 过线条件 |
|---|---|---|
| A　受权问数 | 两个入口共用侧栏；项目状态、采购跟进、当前视图计数；固定问题与模型不可用降级 | 同一账号、视图、数据时点下，助理与业务页数字一致；受限字段不能经筛选或摘要泄露 |
| B　从结果生成表 | 可编辑草案；生成空表、一次性跟进表、有权时保存共享视图；加入稳定来源引用 | 重复确认只有一个产物；失败回滚；分享后的读者打开来源仍按自己的权限 |
| C　解释变更、配置 AI 字段 | 分别接入归档差异和当前私有计划；计划可定位的业务行支持交叉核对；可授权创建摘要列 | 同一料号不同位置不会被串成同一需求；旧回复能定位到原行；登记备料表保持结构保护 |

A、B 可分别演示。C 的历史变化明细依赖稳定来源对应关系；只有摘要证据的部署先交付摘要。推广到其他业务时新增业务词义、获准读取的操作及对应验收集，共用对话和建表部分。

## 8. 验收样例与交付判定

用合成项目准备两批 BOM、同料不同位置、失效行与人工补充行、未知外购选项、空回复、已有回复未完成、隐藏报价列和两个不同权限的账号。建立期望结果时以同账号业务页面或受权 API 对账。

| 验收问题或操作 | 可观察的预期 |
|---|---|
| 查未回复，再追问“只看外购” | 沿用项目与有效行条件；未知选项独立显示；行数与可核对的去重物料数分别标注 |
| 看板显示归档零行、现场有有效行；或数据源未就绪 | 能区分两组事实，正确呈现未知、受限、零值 |
| 只更新数量的一次刷新 | 承认发生更新；批次标识沿用建立该行时的值，不推断新增拉取批次 |
| 同料号跨位置，老行已有回复 | 呈现来源与有效性，不自动判定已下单、重复采购或人工意见应转移 |
| 只读成员、业务编辑和平台管理员使用同一提问 | 按各自权限返回；只读可做单行预览，写回受拒；登记项目表上的普通编辑不能借助助理新增列或共享视图 |
| 通过不可读字段分组、查询隐藏报价摘要、将结果复制到更广受众 | 服务端拒绝不可用条件；保护衍生结果和事项存在性；可选合适目标、受控引用或空表 |
| 草案预览后发生授权撤销、源行更新或删除 | 回答重读、证据跳转和提交均重新检查；旧草案不会生成过时清单 |
| 同一草案并发确认、中途写入失败、提交成功但客户端超时 | 一个产物或完整回滚；重试可恢复成功入口，业务表无孤立字段和重复记录 |
| 模型离线、输出未知字段、业务文本内夹带操作要求、聚合超限 | 固定查询或澄清仍可用；数字和工具选择不采信单元格指令；不报告按样本外推的总数 |

验收记录分别登记答案与权威页面的一致性、来源可核对的命中比例、用户完成跟进表的用时、需要人工纠正的口径。上线判断要求权限和幂等用例全部通过，并与采购员手动筛选建表的同一任务对比。现有测试覆盖基础原语；这张验收表需要随新增助理实现逐项验证。

## 9. 开发目标、模型与 effort

开发分支 `codex/business-assistant-v1`，起点为文首提交。此表指开发、审查和测试所用的模型。用户业务数据的运行时处理仍服从第 5 节的本地路由。开发委派仅使用代码和合成样例。

| 顺序与写入范围 | 难度及原因 | 主开发 / 审查，建议 effort | 验收后再进入下一步 |
|---|---|---|---|
| A1　备料项目看板固定问数 | 中；要区分未就绪、零值、受限扫描，并在换项目或换账号时清理回答 | Kimi K3.1 Pro 负责纯函数和口径测试；Grok 4.7 medium 负责交互或验收样例；Codex high 集成路由、复核权限和回归 | 默认关闭；开启后按次读取项目看板，能回答有效行、待确认总数、归档批次数 |
| A2　工作台问数、采购筛选与澄清 | 高；视图筛选和记录权限必须取交集，旧项目与客户选项字典存在差异 | Astra high 实施查询语义；Kimi K3.1 Pro 做合成数据与同口径对账；Grok 4.7 medium 做双入口界面 | 同人同视图的网格、汇总与回答一致；分页、字段不可读、计算字段和超限均有明确答案 |
| A3　自然语言意图与企业/表策略 | 高；部署路由、用量预留、受权字段白名单和不可用降级必须贯通 | Astra high；计量并发或策略覆盖有争议时升级 xhigh | 模型无法扩大可读范围；错字段和未支持意图进入澄清；策略变更后旧会话重查 |
| B1　已有 Base 创建空表、保存获准共享的视图 | 高；建表、建字段、写视图的能力不同，全部预检并事务提交 | Astra high 开发，Kimi K3.1 Pro 做重试/并发用例；Grok 4.7 medium 开发预览 | 拒绝时无半成品；重试返回同一产物；目标表可打开 |
| B2　来源映射与跟进表披露 | 极高；跨行/字段权限、目标当前与未来受众以及权限变化与写入的竞争 | Astra Ultra 独立审查授权设计；Astra xhigh 实施；涉及权限和事务的最终判断由主开发复核 | 通过第三方读者、分享与撤权、看板计数/导出/链接检查后才开放带来源行的提交 |
| C　刷新变化解释、来源配对、AI 字段 | 高；同料不同位置及人工行要分辨，现有计划读取与字段配置门槛不同 | Astra high 负责语义，Kimi K3.1 Pro 负责批次/人工行样例；Grok 4.7 medium 负责展示。歧义的历史对应关系交 Astra Ultra 复审 | 仅稳定对应可组合明细；已登记项目表维持字段结构保护 |

Kimi 本机 CLI 的模型标识为 `kimi-code/k3.1-pro`，CLI 没有独立的数值 effort 参数，以任务规模和必跑测试限定工作量。Grok 任务以 `grok-4.7` 指定；当前共享 Bridge 的工作目录白名单拒绝此 MetaSheet 工作树，使用无仓库访问的合成验收评阅，界面代码由 Codex 接手。Astra Ultra 在 B2 的首次源码审查中确认：Base 所有权只参与建表许可，全局读取能力仍可能使其他用户读到新表；原始 link ID 和命中行数也可能透露事项。用 [Base 建表读门][create] 与[表级权限计算][perm]作为回归基线。

A1 的运营开关为 `STOCK_PREP_BOARD_ASSISTANT_ENABLED`，仅字面值 `true` 启用。授权看板成功响应附带 `X-Stock-Prep-Board-Assistant: 1`。关闭时不改变看板正文。A1 的查询是确定性只读操作，每次重新读取看板，问题留在页面内存；不需要运行时模型。A2–C 的接口、模型和持久化能力以对应切片验收结果为准。

### A1 本地复核

在仓库根目录运行 `node --test plugins/plugin-integration-core/__tests__/stock-preparation-project-board.test.cjs scripts/ops/global-history-flag-manifest.test.mjs`。在 `apps/web` 运行 `./node_modules/.bin/vitest run tests/StockPreparationProjectBoard.spec.ts tests/StockPreparationBoardAssistant.spec.ts tests/stock-prep-board-assistant-answers.spec.ts`。在 `packages/core-backend` 运行 `./node_modules/.bin/vitest run tests/unit/method-override.test.ts`，复核跨源浏览器可读取能力响应头。

2026-12-11 的 A1 复核结果为前端 139 项、项目看板与开关清单 101 项、服务端跨源响应相关回归套件 29 项通过。覆盖包含真实 Vue 项目页挂载、模拟看板响应、旧部署缺失覆盖标记、切换项目或账号后的旧回答清除。真实客户数据和生产部署不在本次验证范围内。

合成环境开启 A1 后，用有备料操作及读取权的账号进入项目备料页，点击右上角“最近”左侧的对话图标（问小千），查询有效备料行。未开启时入口隐藏。切换项目或登录主体后，上次读取的答案应清空。生产部署和企业策略启用分别安排。

### 工作台、采购和建表的开发进度（2026-12-11）

| 业务入口 | 已接通的请求 | 答案与权限口径 |
|---|---|---|
| 多维表工作台 → 右上角对话图标（问小千） → 当前视图有多少条记录 | 服务端使用实际视图、当前身份的个人配置、搜索和临时筛选，完成记录读权限计算后只返回 count | 计数允许精确处理至 10,000 条候选。超过处理上限返回 413，受数量限制的 People 目录拒绝全量统计。普通网格的分页 total 在逐行授权前计算，不能用于这个答案。 |
| 项目备料 → 右上角对话图标（问小千） → 采购跟进 | 通过登记项目和对象定位真实字段 ID，用户从现场选项中指定“外购”；按项区分未回复、未完成和未知 | 采购列须在视图内可用，项目号和有效行条件同时成立。只报告受权首批结果，上限 200 条候选；去重物料数依赖稳定组件来源 ID。行入口按当前授权复查。 |
| 工作台 → 创建采购跟进表 / 描述想要的表 | 内置采购跟进结构离线可用。其他描述由治理模型建议表名、列类型、选项和可选状态看板，结构在服务端按同一草案 schema 验证 | 用户可修改结构，预览目标 Base、字段、视图和零条初始记录。确认时再次核对发起人、签发租户和目标权限。提交在一个事务内写入；同一草案并发确认返回同一张表。 |
| 项目备料 → 归档变化、现场变化 | 最新归档与该版本指定的基准比较；现场状态来自项目看板，有拉取权限时才读取私有变更计划 | 区分提议、已确认和实际写入。仅按计划提供的现存记录 ID 与可见项目行交叉定位。项目号和图号都不能代替行身份。 |
| 工作台 → 这个 AI 字段怎么用 | 仅展示当前视图中目标和来源均可见的有效配置，说明摘要、分类、提取或翻译用途 | 说明接口不读单元格样本、不执行模型。配置管理沿用表字段管理能力；单元格预览与确认写回沿用现有 AI 字段入口的行、字段权限。 |

**开关和试用。** 先在合成数据库应用两条迁移，再用 `BUSINESS_ASSISTANT_ENABLED=true` 开启工作台能力，项目页还需 `STOCK_PREP_BOARD_ASSISTANT_ENABLED=true`。仅启用前一项无需配置运行时模型，即可试用精确计数、字段说明和采购跟进空表模板。普通读者按现有表、视图、行、字段授权使用。具备 `canManageSheetAccess` 的成员可将单表策略设为禁用或恢复继承。表创建者或参与编辑者的身份本身不新增授权。

**模型和数据边界。** 运行时只把用户本次的问题和受支持的结构约束交给经过业务数据路由检查的模型。数字、现场字典、权限及目标位置由服务端决定。现有 AI 字段调用核心已实现密钥形态检查、模型就绪检查、限流后的持久用量预留与结算；本次复用此核心以避免两套账本逻辑。模型返回多余动作、任意记录或非法结构时，界面回到澄清或手工编辑。

**真实数据库验收。** 使用独立 PostgreSQL 16、真实 JWT 中间件与合成账号。管理员和受限成员在同一现场视图分别得到 207 和 206 条；条件型行拒绝、个人视图过滤、字段授权撤回会改变各自结果。10,001 条候选触发限定错误。已验证草案并发、过期、回滚后重试、失权重放和新表在工作台打开。模型路由和返回值采用合成适配器测试，未调用客户部署的真实模型。

**上一阶段交付边界（提交 `8def67a69`）。** 此阶段生成空结构，业务数据仍由原表持有。将命中行保存成独立跟进表涉及目标未来读者、来源权限变化、事项存在性和导出；B2 验收必须覆盖这四项。向已有表保存共享筛选视图、经授权创建新的 AI 摘要列、跨批次稳定配对及生产联调仍需独立开发或验证。工作台入口依赖一张现有可读表；完全空的 Base 仍使用平台原有建表入口。

实现入口见[工作台助理](../../apps/web/src/multitable/components/MetaBusinessAssistant.vue)、[采购查询](../../apps/web/src/services/integration/stockPreparation/procurementAssistant.ts)、[变化解释](../../apps/web/src/services/integration/stockPreparation/changeAssistant.ts)、[问句与表策略](../../packages/core-backend/src/routes/business-assistant.ts)、[草案事务](../../packages/core-backend/src/multitable/business-assistant-empty-table.ts)及[实际权限集成测试](../../packages/core-backend/tests/integration/business-assistant-view-realdb.test.ts)。

### 跟进表、共享视图与 AI 摘要列

**固定一批事项。** 在“哪些外购项还没回复”的结果下输入“把这些做成今天的跟进表”，选择目标 Base 并核对预览。提交时重新计算原筛选、选项、命中行的身份与版本，发生变化就要求重新预览。新表包含状态、负责人、复核意见和可选的跟进截止日。事项与原记录的对应关系保存在受保护的服务端存储，普通网格、链接预览和普通导出没有对应的源业务行。打开跟进表、修改工作字段、查看证据或下载受控 CSV 时都以当前用户检查目标及来源。源个人筛选固定到创建该清单的人。原行收到回复后仍可跟进，原行删除后重用同一个 ID 也无法打开旧入口。[来源核验](../../packages/core-backend/src/multitable/business-assistant-procurement-source.ts) · [跟进表事务与读取](../../packages/core-backend/src/multitable/business-assistant-follow-up.ts) · [受控工作台](../../apps/web/src/multitable/components/MetaBusinessAssistantFollowUp.vue)

**连续追问。** 在看板问“查未回复”，选好外购选项后问“其中哪些还没完成”。此时命中项同时满足未回复和明确未完成。可以追问数量、重新查询或把交集做成跟进表。共享筛选视图仍只接受单个采购条件。若要判断逾期，请在跟进表里按截止日查询。[看板对话](../../apps/web/src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue) · [跟进范围](../../apps/web/src/multitable/utils/follow-up-conversation.ts)

**持续查看最新采购项。** 有视图管理权的用户可以在原表保存共享网格。预览向用户列出将对表读者公开的项目号、外购选项、有效状态以及未回复或未完成条件。原个人过滤、既有受限视图和受限制的筛选字段不能通过此操作公开。无行拒绝且允许发布时，新视图实时执行自己的筛选条件；已有记录的回复变化会改变视图成员。读者失去必要筛选字段的读权，网格会拒绝读取。公开后新增行级拒读规则时，普通成员也无法通过这个网格的原生分页总数推测受限行。独立跟进表则固定当时获准选择的事项。登记项目表的普通编辑继续受结构保护。[共享视图发布](../../packages/core-backend/src/multitable/business-assistant-shared-view.ts)

**配置摘要列。** 工作台列出当前视图中没有明确字段拒读规则的普通文本和长文本。用户最多选择 20 列，预览并确认摘要列名称和来源。服务端重新检查字段管理权、表策略和各来源列，复用字段创建事务、配置历史及原生 `aiShortcut`。同一提交键重试只创建一列。配置可在模型离线时保存，无需读取单元格。以后在原生 AI 字段入口生成并写回的文本，遵循目标列的读取权限；修改源列权限后，已写回的原生文本并不会自动删除。助理问数对已有 AI 衍生列递归检查来源。配置历史显示曾更换或移除捷径的字段，从助理筛选和摘要来源中排除。涉及无法核验来源的公式或关联计算时，助理拒绝相应条件；全文搜索涵盖这类字段时也会拒绝计数。跨表跟进交接使用受控引用，不复制这类文本。[原生字段与助理读写入口](../../packages/core-backend/src/routes/univer-meta.ts) · [摘要列确认表单](../../apps/web/src/multitable/components/MetaBusinessAssistantSummaryForm.vue)

**本地试用顺序。** 使用独立测试库应用本分支的业务助理迁移（含跟进截止日），开启前述的部署与备料看板开关，用带组织身份的测试账号创建受控跟进表或共享采购视图。配置一个普通编辑、一个登记表结构管理员，再用只读成员核对显示差异。固定问数、受控跟进表和共享视图均可离线运行。模型路由只用于解释受支持意图和建议结构。首次验证可用确定性模板，随后再接企业批准的业务模型。

### 最终复核与试点边界

项目页和工作台共用可关闭的侧栏，显示当前项目或表与视图。项目追问“只看外购”沿用上次已核对的选项和查询范围，重新读取业务数据。“上一批”可能指现场拉取或归档快照，界面要求用户明确。归档只有类别汇总证据时只回答类别与版本。缺少需求、库存占用或订单证据时，首版不能判断应否重复采购。[共用侧栏](../../apps/web/src/components/AssistantSidePanel.vue) · [备料问数](../../apps/web/src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue)

Astra Ultra 对最终实现复审后，来源筛选列、来源记录和目标工作列都绑定 PostgreSQL 原始创建时间。身份缺失、列或记录被删除后用同 ID 重建，都不能让旧证据或旧意见再次显示。目标个人过滤、共享过滤、字段读写限制和来源导出限制都应用于受控清单。受控网格支持工作字段上的简单筛选和排序，复杂分组要求使用其他视图。共享视图确认会短时锁定权限表以验证公开范围，等待超限会返回可重试冲突。[真实数据库跟进表验收](../../packages/core-backend/tests/integration/business-assistant-follow-up-realdb.test.ts) · [来源身份验收](../../packages/core-backend/tests/integration/business-assistant-procurement-source-realdb.test.ts) · [共享视图验收](../../packages/core-backend/tests/integration/business-assistant-shared-view-realdb.test.ts)

本轮验收通过 208 项前端测试、37 项真实 PostgreSQL 集成测试和 153 项后端单元及路由守卫测试。数据库使用 PostgreSQL 16、真实 JWT 和合成账号，前端覆盖侧栏、工作台及备料组件。采购问数和生成跟进表均从最多 200 个当前视图候选位置中核对，并分别报告命中项。现场采购员的手工对照耗时、真实企业模型的质量与延迟、业务负责人对指标的认可，仍需在试点中取得；本地测试结果不替代这些观察。

## 源码索引

下列链接固定到本设计审阅的提交，供实现和复核时定位。

- 业务权威来源见[批次说明][batch]、[项目看板][board]、[备料主表字段][fields]和[私有变更计划][plan]。
- 读写边界见[单行鉴权][read]、[权限计算][perm]和[登记项目表结构保护][clamp]。
- 助理接入点见[模型建议服务][model]、[AI 字段运行][shortcut]、[视图聚合][aggregate]、[目标 Base 建表][create]和[模板安装器][install]。

[batch]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/docs/development/takeover-beiliao-20260821/customer-guide-stock-prep-pull-batch-20261108.md#L16
[board]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-project-board.cjs#L441
[manual]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-manual-rows.cjs#L81
[fields]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-templates.cjs#L805
[done]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-templates.cjs#L864
[bom]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs#L158
[missing]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/apps/web/src/services/integration/stockPreparation/projectSync.ts#L359
[units]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-unit-rule-match.cjs#L11
[diff]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/apps/web/src/services/integration/stockPreparation/bomSnapshotDiff.ts#L38
[plan]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/apps/web/src/services/integration/stockPreparation/refreshChangePlan.ts#L5
[handoff]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs#L93
[integration]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/plugins/plugin-integration-core/lib/http-routes.cjs#L215
[view]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/univer-meta.ts#L18143
[aggregate]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/univer-meta.ts#L17754
[read]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/univer-meta.ts#L5160
[shortcut]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/multitable-ai.ts#L352
[aiconfig]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/ai-shortcut-config.ts#L17
[model]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/services/governed-ai-service.ts#L282
[create]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/univer-meta.ts#L17095
[install]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/template-library.ts#L574
[extract]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/custom-template-store.ts#L101
[clamp]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/stock-preparation-project-sheet-schema-clamp.ts#L5
[availability]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/multitable-ai.ts#L249
[fieldcreate]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/univer-meta.ts#L14620
[perm]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/permission-service.ts#L1537
[bulk]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/routes/multitable-ai.ts#L1161
[meter]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/services/ai-usage-ledger.ts#L292
[provision]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/packages/core-backend/src/multitable/provisioning.ts#L538
[projectui]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/apps/web/src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue#L1
[workbench]: https://github.com/zensgit/metasheet2/blob/302924d7f4b48b32c65cb6722256e1be46da018d/apps/web/src/multitable/views/MultitableWorkbench.vue#L1
