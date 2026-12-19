"""Extra scope checks on the original board question, before removing reporting context."""
import re
import unicodedata
from typing import Optional


# An open tab, a previously visited record and the current board are not
# interchangeable. A modifier may separate "other" from "project".
_OTHER_BOARD = re.compile(
    r'(?:离开|切走|切出|退出|关掉)(?:去|了)?的?(?:那|上)一?[张个份]?(?:备料|任务|工作)?(?:单子?|工单|表格?|看板|页签|项目)|'
    r'从那一?[张个份]?(?:备料)?(?:单子?|工单|表|看板|项目)(?:切|转|跳)过来[,。]?(?:那|原先的)|'
    r'(?:旁边|隔壁|相邻)(?:的?(?:标签页?|页签|窗口|选项卡))?(?:里|上|中)?(?:打?开着|打开|显示着)的?(?:那|另|一|备料|工单|单)|'
    r'\b(?:order|sheet|board|project|job|tab) (?:that |which )?(?:we|i|you) (?:just |previously )?'
    r'(?:(?:navigated|switched|clicked|moved) away from|left|closed)\b|'
    r'\b(?:sheet|order|board|job|project) (?:open |shown )?in (?:the |our )?(?:adjacent|next|other|previous) tab\b|'
    r'\b(?:the |our )?(?:previous|other|earlier|next|different) (?:work |prep )?(?:order|sheet|board)\b|'
    r'\b(?:both|multiple|all) (?:prep )?(?:jobs|orders|sheets|boards)\b|'
    r'\b(?:entire|whole) (?:plant|business|enterprise)\b|'
    r'(?:整个|全|全体|全部|所有)(?:的)?(?:公司|集团|工厂|厂区|事业部)(?:范围内|范围|内|的|目前|现在|还有|有多少|一共|里|中|待|未|备料)|'
    r'\b(?:company|factory|group)[ -]wide\b|\b(?:across|for|in) (?:the |our )?(?:whole|entire) (?:company|group|factory)\b|'
    r'(?:上|下|前)一?[个张份](?:备料单|任务单|工单|单子?|项目)|'
    r'(?:所有|全部|每个|多个|不同|其他|其它|别的)(?:在做的|正在做的|在做|进行中的|在手的|已完工的)?项目|'
    r'\b(?:sister|neighbou?ring|related|parallel) (?:project|job)\b|'
    r'(?:换[到成]?|改问|改查|转到|切到)(?:另|那|下)?一?[个张份台]?(?:单子?|工单|任务单|项目|设备|样机)|'
    r'(?:上一个|之前|前面|先前|刚才?|上次|原来).{0,7}(?:打开|关掉|关闭|点开|离开|切走|看过|查过)的?(?:[这那]一?[张个]?)?(?:项目|单子?|工单)|'
    r'\b(?:other|another|different|previous|next|separate) '
    r'(?:(?!(?:for|of|on|in|to|this|the|our)\b)[\w-]+ ){0,3}(?:projects?|jobs?|work orders?)\b|'
    r'\b(?:project|job) (?:that )?(?:we|i|you) (?:just |previously )?(?:closed|left|switched away from|had open)\b',
)

# Compare two snapshots on one board, never snapshots of two boards.
_BOARD_REF = r'(?:这|那|本|另|上|下|当前|眼前|前面|隔壁|新开|新建|刚开|手上|之前|刚才)的?[这那另]?一?[个张份]?(?:工单|单子?|项目)'
_BOARD_PAIR = re.compile(_BOARD_REF + r'(?:的?(?:快照|归档|存档|数据))?(?:和|与|跟|同|比|对比)' + _BOARD_REF)

# A part family can be the subject of a purchase read. A diff, however,
# cannot be restricted to that family or to an individual field.
_NARROW_DIFF = re.compile(
    r'(?:数量|规格|用量|型号|图号|单价|交期|材质|单位|金额|批量|物料编码)(?:[这那]一?)?(?:列|栏|字段|格)|'
    r'(?:挑|选|筛|限|仅看|只看)[\u4e00-\u9fff]{1,8}(?:件|物料|零件|总成|模块|材料)(?:说|讲|列|看|给)(?:就|即|一?下)|'
    r'(?:件|材料|物料|部件|总成|模块)[这那](?:一|几)?(?:种|类|块|部分)的?(?:采购|外购)|'
    r'(?:外购|外采|外协|委外|采购|进口|国产|机加|加工)(?:件|物料|材料|零件)(?:这类|那类|部分|的)?'
    r'[^,。?!]{0,16}(?:变化|变动|改动|变了|不同|差异|差在|不一样)|'
    r'(?:变化|变动|改动|差异|变了)[^。?!]{0,24}(?:仅|只|单说|就看|限于)'
    r'[^。?!]{0,6}(?:外购|外采|外协|委外|采购|进口|国产|机加|加工)(?:件|物料|材料|零件)',
)
_ASK = r'(?:哪些|哪几|什么|多少|几[条项个行笔批]|啥|哪儿|哪里|是否|有没有)'
_SECOND_READ = re.compile(
    r'(?:复核|待定|缺档|待确认).{0,16}[。,?](?:还有|以及|也问).{0,12}(?:哪个部门|哪一?步|轮到谁)|'
    r'(?:仓库|库房).{0,16}没[?,。].{0,5}采购|(?:交接|移交)完.{0,12}待确认|'
    r'\b(?:warehouse|stockroom|stores)\b.{0,64}\band (?:has |have |is |are )?(?:procurement|purchasing|buyers)\b|'
    r'\b(?:purchase|procurement) (?:lines|items).{0,20}\band (?:the )?(?:changes|differences)\b|'
    r'(?:买完|采买|采购|外购|主档|缺档)[^。?]{0,30}[。?] *(?:那|还有|另外)?(?:仓库|库房|交接|归档|现场|库管)|'
    r'既(?:要|想|看|问)[^。?]{0,40}(?:也|还|又)(?:想|问|看|要)|'
    r'(?:其它|其他|别的)(?:物料|件|零件|料件|材料|部件|组件|行|项)(?:先|都|暂时)?(?:不要|不看|不用|不算|先别)|'
    + _ASK + r'[^,。?!]{0,18}[,。?;](?:另外|同时|顺便|还有|以及|又|并且|还|再|也|而且)'
    r'[^,。?!]{0,16}' + _ASK,
)

# A board row is the unit of the read. Counts of documents, attempts,
# elapsed time or distinct transactions cannot be answered by a row count.
_OTHER_MEASURE = re.compile(
    r'归档(?:里|中).{0,8}几[条行]明细|'
    r'\bhow many (?:rows|lines|parts|issues) (?:are )?(?:there )?(?:in|on) (?:the |our )?(?:latest |last )?archive\b|'
    r'\bhow many issues did (?:purchasing|procurement)\b|'
    r'有效的?(?:采购记录|变更记录|订单|物料主档)|(?:交接单|订单|变更单)(?:里|中|上).{0,12}有效记录|'
    r'(?:几次|多少次)(?:取数|抓取|抓数据|拉取)|(?:取数|拉取|抓取)成功(?:的|但|却)|'
    r'(?:缺|缺少|没有)主档.{0,8}(?:几笔|哪些)采购|'
    r'(?:采购|外购).{0,26}(?:验收|发货|收货|到货日期|交货日期)|'
    r'\b(?:how many|number of|total) (?:hours?|minutes?|days?|attempts?|inspections?|checks?)\b|'
    r'(?<!filling )\b(?:in|on|from) (?:our |the )?(?:meeting|handover|inspection|audit) (?:log|record|minutes)\b|'
    r'\b(?:master (?:records?|entries)|catalog entries) (?:in|at) (?:the |our )?warehouse\b|'
    r'\b(?:this|last|previous) shift[.? ]*$',
)


# The board cannot select an owner, part family or field. These constraints
# often follow the apparent question. Do not discard text after punctuation.
_SUBSET = re.compile(
    r'(?:图号|图纸编号|物料编码|零件号|料号)(?:那一?列|一栏)?(?:是|为|还)?(?:空着|空白|空的|空值|空了|没有[填写]|没[填写]|未[填写]|缺失|空(?=的|[，,。？！?!]|$))|'
    r'(?:没填|未填|缺少|没有|不带)(?:写|上)?(?:图号|图纸编号|物料编码|零件号|料号)的|'
    r'\b(?:blank|missing|empty|no) (?:drawing|part|material) (?:number|code|id)s?\b|'
    # Selecting a transaction milestone, part, approval or document
    # property changes the population being counted, even after a comma.
    r'(?:定金|订金|尾款|首付|付清|已付|预付|付款|发票|二次审批|二次审核|签字页|签章|退回后)|'
    r'只计(?!算?有效行)|(?:采购员|跟单员|经办人|处理人)(?:为|是|叫)|'
    r'第[一二三四五六七八九十0-9]+次(?:换版|改版|升版|修订)(?:之|以)?[前后]|'
    r'\b(?:(?:without|with) (?:any |a )?(?:delays?|signed|signature|attachments?|payment)|'
    r'(?:first|second|final|additional|another) approval|(?:despite|after) [\w -]{0,18}reminders?|'
    r'(?:numbers?|codes?|ids?) (?:starting|beginning|ending) (?:in|with)|'
    r'(?:imported|exported|domestic) (?:materials?|components?|parts?)|'
    r'(?:drawings?|specifications?|fields?|dimensions?) (?:was |were |is |are )?(?:missing|absent))\b|'
    r'(?:采购|外购).{0,16}(?:按时|如期|准时|付款|支付|开票|都要回复|都要答复|应当回复|最新一批)|'
    r'\b(?:purchases?|purchasing)\b.{0,32}\b(?:on time|payments?|invoices?|(?:the )?(?:new|last|latest) batch)\b|'
    # A person in the reporting frame is allowed. Assignment, authorship
    # and review ownership would require a selector on the rows themselves.
    r'(?:由|交由|分配给|分给|指派给|派给|安排给)(?:我|你|他|她|本人|我们|他们|她们|[\u4e00-\u9fff]{1,4}(?:组|科|部|工|师傅|班长))'
    r'(?:本人|亲自|单独|自己)?(?:的|负责|经手|承办|处理|提交|发起|复核|确认|归档|创建|接收|管)|'
    r'(?:等|需要|等着|待|请)(?!人工(?:复核|确认))(?:他|她|本人|[\u4e00-\u9fff]{1,2}(?:工|师傅|经理|组长))(?:亲自|本人|单独)?(?:确认|复核|处理|审批|拍板)|'
    r'(?<!倒数)第[一二三四五六七八九十0-9]+批(?:的)?(?:物料|零件|料件|备料|采购|外购|任务)|'
    r'(?:有|带|含|包含|没有|不带|不含)(?:了|有)?附件的|'
    r'\b(?:for|of|in|on|from|at) (?:the |this |that )?(?:(?:first|second|third|last|next|drive|power|control|main) )'
    r'(?:assembl(?:y|ies)|units?|subassembl(?:y|ies)|lines?|modules?)\b|'
    r'(?:我|他|她|我们|他们|本人)(?:负责|经办|处理|管)的(?:部分|范围|那些|那几)|'
    r'(?:图号|工号|料号|编号|编码|名称)(?:是|为|以).{1,10}(?:开头|结尾|起头|打头)|'
    r'(?:明早|明天|今晚|下午|后天).{0,10}(?:装配|生产|上线|发货|急用|要用)|'
    r'\bsince (?:our |the |my )?(?:last |previous )?(?:review|shift|meeting|call|briefing)\b|'
    r'\b(?:a few|last (?:two|three|four)|first (?:two|three|four)) (?:prep )?(?:rows|lines|items)\b|'
    r'\b(?:two|three|both|all|several|multiple|these|those) (?:\w+ ){0,2}(?:projects|jobs|work orders)\b|'
    r'(?:上午|下午|早上|昨天|昨晚|刚才|刚刚)(?:发现|报错|有哪|新增|录入|提交|建档|归档|有几批)|'
    # The handoff records a department, not its individual assignee.
    r'哪一?位(?:同事|员工|负责人|师傅|经办人)|'
    r'(?:我|他|她|本人|同事|师傅|经理|主管)(?:所)?(?:负责|经办|跟进|提交|管)的(?:未决|待|采购|外购|备料|归档|确认)|'
    r'(?:师傅|主管|经理|同事)(?:还|尚)?(?:没|未|待)(?:确认|拍板|决定|答复|完成)的|'
    r'\bwhich (?:[\w-]+ ){1,3}(?:assemblies|subassemblies|modules) (?:are|have|need)\b|'
    r'(?:小(?!组|队)|老(?!板)|阿)[\u4e00-\u9fff]{1,2}(?:的)?(?:手里|手头|手上|那边|负责|经办|名下|管的)|'
    r'占比|百分比|所占比例|完成率|达成率|\b(?:percentages?|proportion|completion rate)\b|'
    r'(?:等着?|找|让|由|请|归|转给|给)(?:小|老|阿)[\u4e00-\u9fff]{1,2}(?:再|去|来|先|负责)?'
    r'(?:核|确认|复|看|检查|处理|经办|接手|跟进)|'
    r'(?:装配|生产|加工|备料|工程|设计|技术|采购|计划|质检|检验|仓库|仓储)'
    r'(?:[一二三四五六七八九十甲乙丙丁0-9]+|[a-z])(?:组|队|部|车间|班)|'
    r'(?:数量|用量|金额|单价|规格|库存|批量)[^,。?]{0,4}(?:大于|小于|不超|多于|少于|至少|不低于|高于|低于|[<>≥≤])|'
    r'\b(?:with|having|where|whose|for) (?:an? |the )?(?:empty|blank|missing|no|unfilled) '
    r'(?:part|item|drawing|order|material|serial|line|reference) (?:numbers?|ids?|codes?|fields?)\b|'
    r'\b(?:quantity|cost|amount|price|material|drawing|part number|specification|supplier|vendor) (?:column|field)\b|'
    # A state, material family or changed field can restrict a read even
    # without an explicit "only". These arguments have no board equivalent.
    # Urgency attached to records is a filter. A hurried speaker is not.
    r'(?:标(?:了|为|记为|成|注为)?|带有?|挂着|设为|属于|列为|只算|只看|筛出)(?:了|为)?[“「]?紧急|'
    r'紧急[”」]?(?:标志|标记|标签|的|事项|项|采购|任务|备料|物料|条目|记录|待确认)|'
    r'(?:高|低|最高|最低)优先级|加急|紧急件|重点件|标准件|非标件|自制件|通用件|钣金件|'
    r'(?:数量|规格|用量|型号|图号|单价|交期|材质|单位)(?:这)?(?:一?列|字段|项)?'
    r'(?:有过?|发生过?|出现了?)?(?:变化|变动|更改|改动|改了|调整|不同|不一致)(?:过)?的|'
    r'(?:单独|专门)(?:给我)?(?:查|看|列)|'
    r'\b(?:(?:high|low|top|highest|lowest)[ -]priority|priority (?:items?|lines?)|critical parts?|'
    r'urgent|safety[- ]critical|standard parts?|custom parts?|marked (?:as )?critical)\b|'
    r'\b(?:only|just) (?:the )?(?:changes? (?:to|in) )?(?:quantit(?:y|ies)|prices?|dimensions?|part numbers?)\b|'
    r'(?:领导|主管|同事|师傅|经理|经办人|他们|她们|我们|你们)(?:负责|跟进|经办|名下)?的'
    r'(?:采购|外购|备料|待确认|归档|快照|复核|零件)|'
    r'(?:有|没|未|待)(?:回复|回话|完成|办完|答复)[^?。]{0,25}(?:也看|也给|再看|另外|以及|还要|顺便)[^?。]{0,15}'
    r'(?:回复|回话|完成|办完|答复)|'
    r'\b(?:which|what|how many)\b[^?]{1,90},\s*(?:and )?(?:which|what|how many)\b|'
    r'名下|(?:属于|归属|归在|隶属|挂在)(?!哪|谁|什么)[^,。?!]{1,9}(?:组|科|部|班|工段|工位)|'
    r'(?<!哪)(?<!哪个)(?<!哪一个)(?<!哪一)(?<!什么)'
    r'(?:组|科室|工段|团队|[小老阿][\u4e00-\u9fff]{1,2}|[\u4e00-\u9fff]{1,3}(?:师傅|主管|经理))'
    r'(?:在|所)?(?:跟进?|经手|经办|提(?:交|出)?|负责|报上来|发起|管|处理)的|'
    r'(?:跟进?|经手|经办|提(?:交|出)?|负责|发起|管)的(?:那些|那批)?(?:就行|就好|即可)|'
    r'(?:挑|选|筛)(?:选|取|出)?(?!选|取|出|来|因|需|要|未|没|待|还|外购|采购|零件|子件|组件|部件|物料)'
    r'[\u4e00-\u9fff]{1,7}(?:件|类|总成|模块|型号|系列)(?:出来|给|就|[。?!, ]|$)|'
    r'(?:以外|之外|其余|别的)(?:的)?(?:都|先|暂时)?(?:不用|别|无需|不要|不看|不算|不列|忽略)|'
    r'(?:数量|交期|规格|用量|型号|单价|图号)(?:这一?列)?(?:以外|之外|有关的|相关的)|'
    r'\b(?:for|in|of|under|belong(?:s|ing)? to|part of|assigned to|affect(?:ed|ing)?) '
    r'(?:[\w-]+ ){0,4}(?:sub[- ]?)?(?:assembl(?:y|ies)|modules?|product lines?|work packages?)'
    r'(?! (?:team )?(?:meetings?|briefings?|reports?|updates?))\b|'
    r'\b(?:(?:make|made|manufactured?|produced?|build|built|sourced?) (?:in[- ]house|internally|externally|ourselves)|'
    r'(?:in[- ]house|internally made) (?:parts?|components?|items?|lines?|purchases?))\b',
)
# "I need this for handover" is context. "Added since handover" is a filter.
_TIME_WINDOW = re.compile(
    r'(?:上|前|这|下)(?:一?个)?班次(?:的|里|留下|经手|负责|开始|结束|新加|产生)|'
    r'\b(?:in|over|during|since|from) (?:the )?(?:this |last |previous |past )?(?:quarter|month|week|year)\b|'
    r'\bwhen (?:the |our )?(?:night |day |evening |morning )?shift (?:ended|started|changed)\b|'
    r'(?:前晚|昨晚|昨夜|昨天|昨早|今早|今晨|今上午|今天|当日|当晚)?'
    r'(?:上班|下班|换班|收工)(?:之?[前后]|时)(?:就|还|才|已|能|干|完成|办|有|做|没|仓库|采购)|'
    r'(?:昨晚|昨夜|昨早|今晨|前晚|昨天|上周)[^,。?]{0,15}(?:完|收尾|办结|结束|查到|回复|新增|入档)|'
    r'(?:会前|会后|开会前|开会后|散会前|散会后)(?:有|一共|总共|才|刚|新|加|提交|开始|录入|的(?:备料|待确认|采购))|'
    r'\b(?:was|were|had|did)\b[^?]{0,90}\bbefore (?:the |that |our )?(?:meeting|call|review|shift)\b|'
    r'(?:早班|白班|晚班|中班|夜班|上个班|这个班|本班|上一班|下一班)(?!的?(?:例?会|交接会|汇报|报告|交班会))'
    r'(?:所|才|期间|里|内|时|负责|经手|完成|提交|新增|加的|填的|存|做|录入|归档|的(?:备料|数据|记录|采购|任务|交接|快照|批次|仓库|外购|待确认|归档))|'
    r'\b(?:by|from|during|on|in|for|since|over) (?:the |our |this |last )?'
    r'(?:day |evening |early |late |second |first |night |morning |previous |current )?shift\b'
    r'(?! (?:meeting|briefing|report|update|call|change|handover|notes?\b|log\b))|'
    r'(?:接班|交班|换班|到岗|上班|下班|交接班?|接手|盘点)(?:之|以)?[前后][^,。?!]{0,6}'
    r'(?:才|刚|新增|冒出|发生|产生|加进|增加|录入|存进|出现|建的|归档的)|'
    r'\b(?:since|(?:added|raised|opened|created|filed|archived|logged|changed) (?:after|before)) '
    r'(?:(?:i|we) (?:took over|started(?! this (?:project|job)[?. ]*$)|clocked in)|(?:the |my |our )?'
    r'(?:shift (?:started|changed)|change of shift|handover))\b',
)

# The board exposes totals, without a minimum age or a rolling interval.
# Recognise relative durations only in a filter construction. A countdown
# to a meeting does not make the board question time-limited.
_ZH_SPAN = (r'(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万半]+|几|数)'
            r'个?(?:工作日|小时|钟头|分钟|星期|礼拜|个月|天|日|周|月|年)')
_EN_SPAN = (r'(?:\d+(?:\.\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|several)'
            r'(?:\+?[- ]?)(?:(?:working|business)[ -])?(?:minutes?|hours?|hrs?|days?|weeks?|months?|years?|h)\b')
_ELAPSED = re.compile(
    r'(?:超过|超出|逾|至少|多于|少于|不满|满了?|不超过|长于|大于|小于|等于|已达|达到|'
    r'最近|过去|近|这|前|[<>≤≥]=?)\s*' + _ZH_SPAN + r'|'
    + _ZH_SPAN + r'(?:以上|以下|以内|内|之?[前后]|没|未|尚未|还没|多了?|了?的|仍)|'
    r'(?:挂了?|等了?|停留|积压了?|搁了?|卡了?|拖了?|滞留了?)' + _ZH_SPAN + r'|'
    r'(?:\b(?:older than|more than|longer than|at least|less than|fewer than|over|under|'
    r'within|past|last|previous|for|beyond|since)\s+|[<>≤≥]=?\s*)' + _EN_SPAN + r'|'
    r'\b' + _EN_SPAN + r'(?:[ -](?:ago|old|or (?:more|less|older|longer)|and (?:older|over)|or earlier)\b|\+)',
)

# A request to route work to a named destination is distinct from asking
# which department currently has it. Likewise a flag can be read, not erased.
_FLAG = r'(?:标记|标志|标识|勾选|[勾钩]|对号|标签|红点)'
_CLEAR = r'(?:摘掉|摘了|摘下|拿掉|拿下|解除|划掉|清零|去除|撤下|消掉|消去|消除|清除|清掉|清空|清理|擦掉|撤掉|抹掉|抹去|取消|去掉|移除|删掉|删除|撤销)'
_ACTION = re.compile(
    r'(?:然后|接着|顺便|同时|并且|另外)(?:再|请|帮我|立刻|马上)*(?:刷新|重拉|同步|推送|发送|删除|勾选|提交|保存)|'
    r'\b(?:and then|then|also|and) (?:please )?(?:refresh|sync|send|push|save|delete|submit) (?:the|all|it|them)\b|'
    r'(?:标记?|划|改|设[置定]?|记|勾选|更新)(?:成|为)(?:全部)?(?:已(?:经)?)?(?:核对|复核|复查|检查|确认|审核)(?:过|完成|完毕|通过)?|'
    r'\b(?:mark|flag|set) [^?.!]{1,90} (?:as |to )(?:already )?(?:checked|reviewed|verified|confirmed)\b|'
    r'(?:给|替|为)(?:它们|这些|那几项).{0,6}(?:补|建|改|写|创建)|'
    r'(?:补上|建上|创建|补建)(?:它们的|相应的|对应的)?(?:主档|零件档案|主数据)|'
    r'再(?:存|归档|备份)(?:一|两|几)[批份次]|(?:替我|给我|帮我|直接)(?:标|设为|填成)(?:成|为)?(?:已)?完成|'
    r'\b(?:and |then |please )(?:restore|roll back|recover|revert|pass it on)\b|'
    r'(?:的|它们|这些|那批)(?:全部|全都|一并|都|帮我|先)(?:办结|完结|结掉|关单|办完|勾上)(?:了|吧|再|掉|[?,。!]|$)|'
    r'(?:把|将|替我|帮我|请|给我)[^,。?!]{0,30}(?:全部|都|一并|直接|批量)(?:办结|结项|完结|关闭|做完|确认|提交|处理掉)(?=[,。! ]|$)|'
    r'\b(?:reply|respond|write) to (?:the |our |my )?(?:team|buyer|manager|supplier|warehouse)\b|'
    r'(?:请|帮我|把|将|麻烦)[^,。?]{0,22}(?:刷新|重拉|拉取|同步)(?:一遍|一趟|一次)(?:吧|呗|一下)?[。! ]*$|'
    r'(?:推送给|发提醒|发个提醒|发送提醒|替我补一句|帮我补一句)|'
    r'\b(?:undo|revert|reverse|roll back|remove) (?:the |all |these |those )?(?:last |latest )?(?:edits?|changes?|update|refresh)|'
    r'\b(?:and|then|also) (?:confirm|register|update|archive|save|approve|mark) (?:them|it|all|these|those)\b|'
    r'(?:点一?下|点击|按一?下|帮我|麻烦|替我)(?:现场|实时|现在|数据|给我)?(?:再刷|刷新|重新拉)(?:取|一|[下吧,。!]|$)|'
    r'(?:请|帮我|替我|帮忙|麻烦|给我)(?:现在|再|重新|再重新)(?:取数|拉取|抓取|导入)|'
    r'^(?:(?:can|could|would) you )?(?:please )?(?:register|create|add|import) (?:all |every |the |these |those )|'
    r'(?:把|将|麻烦|帮我|替我|请)[^,。?!]{0,24}快照存(?:入|进)档案|'
    r'(?:把|请|帮忙|帮我|替我|给我|都|全部|直接|批量)[^,。?!]{0,32}'
    r'(?:处理一下|处理掉|处理完|办一下|确认一下|归档一下|存档一下)(?:吧|去|呗|好)?[!。 ]*$|'
    r'\b(?:process|resolve|clear|finali[sz]e|'
    r'cancel|complete|archive|mark) (?:all )?(?:these |those |the )?(?:open |pending |unfinished )'
    r'(?:purchase|order|confirmation|decision|item|row|batch|snapshot)s?\b|'
    + _CLEAR + r'[^,。?!]{0,10}' + _FLAG + r'|' + _FLAG + r'[^,。?!]{0,8}' + _CLEAR + r'|'
    r'(?:转到|转交给|交给|移交给|推给|转给|转至|转交至|派给|分给|交到)(?!了?(?:哪|谁|什么|何))'
    r'[\u4e00-\u9fff]{1,7}(?:部|科室|组|工段|班组|团队)(?:吧|去|办|接|处理|[。?!, ]|$)|'
    r'(?:流程|工单|单子|项目|交接)(?:直接|再|往下)?(?:推|传|转|交|流转)(?:过去|下去|出去)|'
    r'(?:归档|存档|快照)[^。?!]{0,24}(?:回滚|退回|恢复到?|还原到?)|'
    r'(?:回滚|退回|恢复到?|还原到?)[^。?!]{0,16}(?:归档|存档|快照)|'
    r'(?:归档|存档|留档)(?:成|为)?(?:新的一?|一)[批份张版](?:吧|去|起来|一下|[!。]|$)|'
    r'\b(?:take back|undo|roll back|restore|revert)\b[^.?!]{0,40}\b(?:archives?|snapshots?|saved versions?)\b|'
    r'(?:^|\b(?:please|you|then|and) )(?:(?:enter|type|post|put|record) [^?!]{0,64} '
    r'(?:as|into|in) (?:the |a |our )?(?:purchasing |purchase )?(?:reply|response))\b|'
    r'\b(?:clear|dismiss|erase|remove|unset|take off)\b[^.?!]{0,40}\b(?:flags?|marks?|checkmarks?|ticks?|indicators?)\b|'
    r'\b(?:move|pass|route|forward|push|hand)\b[^.?!]{0,36}\bto (?:the )?(?:[\w-]+ ){0,3}(?:team|department)\b',
)
_DECISION = re.compile(
    r'(?:能|可以|该)(?:同意|批准|允许)(?:先|直接)?(?:交接|发货|移交|放行)|'
    r'你觉得|要不干脆|替我挑|值得|可以(?:免|省|跳)|该(?:暂停|归档|怎么)|风险|太早|更稳妥|'
    r'(?:能不能|是否能)按期|合适吗|适合.{0,5}吗|定个意见|难道|(?:谁|你)来判断|'
    r'\b(?:how likely|at risk|worth (?:it|doing)|safe to)\b|'
    r'(?:替我|给我|帮忙|帮我|直接)(?:做|作|下|拿)(?:一?个|出)?(?:主意|决定|决策)|'
    r'拿个?准主意|替我拿主意|能(?:否|不能)?认可|可以认可|是否认可|'
    r"\b(?:should (?:i|we) (?:accept|trust)|make (?:the |a )?decision for me)\b|"
    r'(?:帮我|替我|并|再|,)(?:判断|决定|分析|评估|解释)(?:一下|下|哪些|每|这|能|可|需|要|各|谁|是否)|'
    r'免审|可以不用管|可以忽略|可以不做|'
    r'\b(?:with|and|including) (?:an? )?(?:estimate|forecast|explanation|prediction|recommendation)\b|'
    r'(?:有(?:没有)?必要|要不要|该不该|值不值得).{0,10}(?:对比|比较|比一?下|查看|查一?下)|'
    r'分别(?:在等|等|由|交给|归|属于|是哪)|'
    # Asking for a judgement about doing a review differs from asking
    # which items have already been selected for review.
    r'(?:值不值(?:得)?|有没有必要|有必要|值得|要不要|该不该|是不是应该|是否有必要)'
    r'[^,。?!]{0,12}(?:复核|核对|复查|复检|重查|重审|重新检查|再查)(?!的(?:候选|明细|行))|'
    r'\b(?:worth (?:another |a )?(?:review|recheck|reviewing|rechecking)|'
    r'^should (?:we|i) (?:really )?(?:review|recheck|double[- ]check))\b|'
    r'(?:帮我|替我|麻烦你?|给我)(?:决定|选择|定一?下|挑选|挑个|安排|确定人选)|'
    r'\b(?:decide|choose|recommend|suggest) (?:who|what|whether|which|how|if|the|a)\b|'
    r'合不合适|(?:最|更|比较|才|适不)合适|更合理|最适合|更适合|妥当|划算|'
    r'(?:(?:有(?:没有)?|没)必要|用不用|要不要|需不需要|值得|是否需要|需要我|要我)(?:先|去|给|让|叫|再|现在|马上|直接)?'
    r'[^,。?!]{0,12}(?:催|联系|通知|暂停|停|等一等|继续|取消|放行|调整|改|搁置|顺延|安排|补|上报)|'
    r'该交给谁|应交给谁|谁(?:来|去)做|先催|优先(?:做|办|处理|安排|看|跟进|拿)|'
    r'\b(?:worth (?:it|doing)|which (?:team|department|supplier|vendor) should|who should|should (?:this|that|the)|'
    r'most suitable|best (?:person|team|department|course|choice)|prioriti[sz]e|do we need to (?:stop|halt|delay|chase))\b|'
    r'(?:能(?:不能|否)?|可(?:不可以|以|否)|允许|是否能|要不要)(?:先|接着|提前|现在|直接|继续|马上|开始|再){0,3}'
    r'(?:开干|开工|放行|开做|投产|生产|装配|发货|进入下|走下|交给下|往下做|干[不吗么]|沿用|用[不吗么?])|'
    r'(?:停线|停产|停机|停工|停摆|断供|断料|误工|延期|延误|延迟)(?:的?风险|的?可能|吗|[?。]|$)|'
    r'\b(?:can|could|should|may) (?:i|we) (?:still |now |already )?(?:go ahead|start|proceed|release|move on|reuse)\b|'
    r'\b(?:risk of (?:a )?(?:shutdown|line stop|delay|stoppage)|hold up (?:the )?(?:line|build|production))\b',
)

# Handover can be the occasion on which an unspecified issue was discussed.
# It does not identify that issue, or ask about the handover's current stage.
_UNRESOLVED = re.compile(
    # Only current ownership, the latest pair of snapshots and whole-board
    # queries are available. A reviewer can see candidates, not the reasons.
    r'(?<!倒数)(?:第[一二三四五六七八九十0-9]+|最初|最早)(?:个|份|次|批|版)(?:归档|快照|存档|档案|相比|比|对比|比较)|'
    r'(?:归档|快照|存档).{0,24}(?<!倒数)第[一二三四五六七八九十0-9]+(?:份|次|批|版)|'
    r'(?:上次|之前|上回|原来|当时)(?:的)?(?:交接|移交|接手|经手|接收部门)|'
    r'\b(?:which (?:person|employee|individual)|for (?:that|this|the specified) (?:part|component|row|item)|'
    r'(?:first|earliest|original) (?:archived? |saved )?(?:batches|batch|snapshots?|copies|copy)|'
    r'why .{0,60}(?:review|check|second look|revisit|revalidation))\b|'
    r'分别(?:是|有|多少|给)|是不是(?:还|又)?要(?:再|重新)?(?:接手|交接|移交)|'
    r'^(?:接手|承接|接管)(?:这单|这份备料)的部门[。.]$|'
    r'^(?:采购|外购)这几(?:项|件|行|条)(?:未|没|没有)(?:应答|回复|回音|完成)[。.]$|'
    r'不是(?:已经|刚刚).{0,12}了?吗[,。?]哪还|'
    r'\b(?:surely no|not missing|not absent|not unanswered|not unfinished)\b|'
    # The catalog card lists missing records. It cannot diagnose why
    # a lookup failed or tell which fields are incomplete on a record.
    r'\bwhy (?:is|are|were|was|does|do|did|would|can|could)\b[^?.!]{0,80}\b(?:master|catalog|records?)\b|'
    r'(?:取数|拉取|抓取|读取|同步)(?:数据)?(?:报错|失败)(?:是?因为[^,。?!]{0,20}(?:吗|么|[?])|才?没|才?未|卡在)|'
    r'(?:主档|主记录|主数据)(?:里|中|内)(?:有)?缺(?:少|失)?(?:资料|数据|字段|信息)|'
    r'(?:主档|主数据|取数|缺档).{0,16}[,。?].{0,6}(?:仓库|交接|接手).{0,12}(?:吗|哪|谁|进度)|'
    # Missing fields within an existing record and a missing record are
    # different populations. Never silently invert a negated absence.
    r'(?:并?不是|并非|并不|不算|不含|除去)(?:那些|这些)?(?:没|未|缺|无)|'
    r'(?:主档|主记录|主数据)(?:里|中|内|的)(?:还|有)?(?:缺字段|缺数据|字段缺|数据缺)|'
    r'\b(?:missing|without) (?:data|values?|fields?|information) (?:in|from) '
    r'(?:(?:the|their) )?(?:master|catalog) (?:records?|entries)\b|'
    r'\b(?:who|which (?:person|individual)) (?:in|within|from) (?:the |our )?'
    r'(?:[\w-]+ ){0,3}(?:department|team)\b|'
    # The handoff card can tell the current stage, not reconstruct a log.
    r'(?:交接|移交|流转|经手|转交)[^,。?!]{0,18}(?:从头到尾|历史|全过程|轨迹|路径|明细记录|'
    r'经过|经手过|哪些人|所有人|每一?个?人|每一步|时间线|时间点|何时|几点)|'
    r'(?:历次|每次|全部|完整的?|所有的?)(?:交接|流转|转交)(?:过程|记录|明细|历史)|'
    r'\b(?:(?:hand[- ]?(?:off|over)|transfer) (?:history|timeline|trail|log of|timestamps?)|'
    r'(?:who|which departments?) (?:has|have) (?:ever |already )?(?:handled|touched|worked on))\b|'
    r'(?:交接|交班|接班|会上|例会|早会|上次)[^,。?!]{0,8}(?:提到|说过|谈过|讨论过|说)的'
    r'(?:(?:那|这)(?:个|件|项|几件|几个)|问题|情况|事项|事儿)|'
    r'\b(?:points?|issues?|topics?|things?|items?|matters?|questions?|concerns?) (?:that )?'
    r'(?:(?:we|i|you|they) (?:had )?|was |were )?(?:raised|discussed|brought up|mentioned|talked about|'
    r'flagged (?:(?:during|at|in) (?:the )?)?hand[- ]?over)\b',
)


# A whole-board read cannot be limited to a part family.
# Keep this independent of where the qualifier appears in the sentence.
_PART_FAMILY = re.compile(
    r'(?:哪些|几件|哪几种|只查|是|有|列出|给我)(?:轴承|螺栓|螺母|轴套|铜件|铁件|电机|阀门)|'
    r'(?:铸铁|铸钢|铝制|钢制|铜制|黄铜|钛合金)(?:零件|配件|部件|件)|'
    r'(?:机架|机身|底座|机座|支架|底盘|机箱)(?:上|里|内)?(?:所用|使用|用)的?(?:物料|零件|备料|料|部件)|'
    r'(?:塑料|塑胶|胶木|尼龙|橡胶|不锈钢|铝合金|陶瓷|金属)(?:零件|部件|配件|件|元件)|'
    r'\b(?:plastic|rubber|nylon|steel|aluminium|aluminum|ceramic) (?:parts?|components?)\b|'
    r'(?:机加(?:工)?|机械加工|铸造?|锻造?|冲压|钣金|紧固|密封|焊接|注塑|车削|铣削|精密加工)件|'
    r'(?:电气|液压|气动|电子|机械|电器)(?:元件|组件|部件|配件|件)|包装材料|线束采购|'
    r'(?:轴承|螺栓|阀门|螺母|轴套)(?:还有|有几|有多少|里|的|那几|采购)|'
    r'(?:限|仅列|仅查|只看|只算|只列)(?:于|定)?(?:轴承|螺栓|阀门|螺母|轴套)|'
    r'\b(?:(?:machined|sheet[- ]metal|stamped|moulded|forged|cast|welded) (?:parts?|components?)|'
    r'(?:hydraulic|pneumatic|electrical) (?:fittings?|components?)|'
    r'castings?|fasteners?|bearings?|seals?|bolts?|gaskets?)\b',
)
# Selection of a family applies to every whole-board read, even when
# the restriction comes after the question. A purchase query can still
# use 外购 as its own subject, unlike a filtered BOM review.
_REVIEW_TOPIC = re.compile(r'bom|改版|换版|复核|复查|重审|\b(?:revision|recheck|revalidate)\w*\b')
_PURCHASED_SUBSET = re.compile(
    r'外购件|外采件|外协件|进口件|\b(?:purchased|bought[- ]in|outsourced) (?:parts?|components?|items?)\b',
)


# Full-board queries cannot select a single workstation or machine.
_EQUIPMENT = re.compile(
    r'(?:单看|单查|只查|只看|仅查|仅看)[^,。?!]{0,16}(?:台|机|工位|设备|工站|冲床)|'
    r'(?:[一二三四五六七八九十0-9]+号?|装配|加工|调试|焊接|检测|组装|包装|测试|上料|下料)(?:工位|工站)|'
    r'(?:这|那|单|第[一二三四五六七八九十0-9]+)台[^,。?!]{0,12}(?:机|设备|冲床|车床|压床|装置)|'
    r'(?:机|设备|冲床|车床|工位|工站)(?:[这那]一?部分|这边|那边|用的|所需的)|'
    r'\b(?:station|workstation|machine|press|workcell) (?:no\.? |number |#)?\d+\b|'
    r'\b(?:for|at|in|on|from|of) (?:the |this |that )?(?:[\w-]+ ){0,3}'
    r'(?:workstation|machine|station|press|cutter|lathe|conveyor|workcell)\b',
)


# A filter can precede the subject, modify a noun, or appear in a
# follow-up clause. Check the original text, never just the focused read.
_IDENTIFIER = re.compile(
    r'(?<![a-z0-9])[a-z]{1,12}[-_/]\d{1,12}(?![a-z0-9])|'
    r'(?:单号|项目号|工号|物料号|编号|料号|图号|批号)(?:为|是|等于|包含|以|[:#])?[a-z0-9][a-z0-9-]*|'
    r'\b(?:job|project|part|order|requisition|notice|batch|drawing) (?:no\.? |number |#)\w+',
)
_CONDITION = re.compile(
    r'(?:数量|价格|成本|规格|尺寸).{0,12}(?:以上|以下|超过|高于|低于)|'
    r'(?:^|[,。 ])(?:早班|夜班|中班)(?:的)?(?:取数|读取|刷新|拉取|归档)|'
    r'\b(?:on|in|for) (?:the )?(?:first|second|third|fourth|fifth|next|other) (?:prep |production |assembly )?line\b|'
    r'\b(?:master|catalog) (?:records?|entries) (?:are |were |have )?missing (?:data|fields?|information|values?)\b|'
    r'计量单位|急件|图纸.{0,4}(?:放行|审批|批准)|谁(?:给|点|勾|填|标记|核准)|'
    r'有主档(?:却|但)|(?:主档|档案|主数据).{0,6}(?:却|仍然|但)(?:能|已|拉到|读到|取到)|'
    r'(?:(?:只|光|仅)(?:算|计|含|限)|我负责的|[一二三四五六七八九十]号线)(?!作废|有效)|'
    r"\b(?:with (?:an? )?(?:firm quote|[a-z]+ prefix)|worth (?:over|under)|"
    r"(?:quantity|cost|price) (?:over|above|under|below)|which of (?:our|the) projects|"
    r"(?:these|those) (?:two|three|four|five)|when (?:the|our) (?:night|day|morning) (?:crew|shift)|"
    r"next build|(?:whose|which of) [a-z]+'s)\b|"
    r'最早(?:的)?[一两二三四五几](?:份|批|个|次)|(?:有|带|附有)(?:图纸|附图|附件|签名|图档)的|'
    r'(?:加了?|打了?|标了?|带有?)(?:星号|星标|颜色|标签)的?|'
    r'(?:[东西南北中]区|[一二三四五]号|成品|原料|半成品|临时|[东西南北])(?:的)?(?:库房|仓库|库)|'
    r'(?:数量|交期|单价|成本|价格)(?:增加|减少|降低|提高|降了|升了|涨了)|'
    r'\b(?:with (?:a |the )?(?:drawing|attachment|signature) attached|for the (?:past|last) fortnight|'
    r'(?:price|cost|quantity) differences|(?:unit cost|price) alone|(?:delivery|price|cost|quantity) column|'
    r'(?:loaded|imported|fetched) successfully despite|for the (?:tool room|night crew))\b|'
    r'(?:机架|机身|机座|底座|底盘|支架|机箱|工作台|框架)(?:上面?|下方|里面?|内部|内|中|所用|用到)?的'
    r'(?:这些|那些|全部|所有)?(?:零件|部件|物料|备料|配件|采购|外购|组件)|'
    r'\b(?:parts?|components?|items?|materials?) (?:mounted |used )?(?:on|inside|in|for) (?:our |the |this )?'
    r'(?:machine |main )?(?:frame|chassis|rack|base|housing|stand)\b|'
    r'\b(?:imported|domestic|urgent|expedited) (?:purchase |procurement )?(?:items?|lines?|parts?|components?|orders?)\b|'
    r'(?:进口|国产|加急|紧急)(?:的)?(?:采购|外购|零件|部件|件|料件|物料)|'
    r'(?:供应商|厂家|供方)(?:给|向|对)?采购(?:部|员|组)?(?:的)?(?:回复|回信|回话|答复|反馈)|'
    r'\b(?:reply|response|answer) from (?:the |our )?(?:supplier|vendor) to (?:the )?(?:buyers?|purchasing|procurement)\b|'
    r'(?:传动|驱动|动力|控制|供料|冷却|制动|夹持|液压|气动)(?:的)?(?:部分|单元|模块|机构|总成|系统)(?:的|里|中|备料|采购|有效|有几)|'
    r'\b(?:for|of|in|on) (?:the |this )?(?:drive|transmission|control|brake|hydraulic|feeding|power) '
    r'(?:module|assembly|section|unit|system)\b|'
    r'(?:只|仅)(?:调出|找出|列出|返回|取出|显示|展示|保留|给出)(?!总数|合计|数字|数量)|'
    r'(?:状态|备注|价格|规格|尺寸|颜色|交期)(?:有|发生了?)?(?:变化|改变|变动|改动)的(?:那些)?(?:行|项|物料|明细|记录)|'
    r'\b(?:rows?|lines?|items?) (?:whose|with (?:a )?changed|where(?: the)?) (?:status|price|notes?|quantity)\b|'
    r'(?:我|你|他|她)(?:交接|移交|处理|负责)的[那这]一?部分|'
    r'\bmy (?:team|active|outstanding|pending|unfinished|unanswered|purchase|purchases|rows|items)\b|'
    r'\b(?:active (?:rows|lines)|purchases|archive batches).{0,50}\b(?:need|awaiting|up for) review\b|'
    r'\b(?:active (?:rows|lines)|purchases|decisions)\b.{0,40}\b(?:need an? (?:answer|reply) from|have no substitute)\b|'
    r'\b(?:missing|without|no) (?:a |the )?master record.{0,20}\bbut (?:were |are )?loaded\b|'
    r'(?:没有|缺|无)主档.{0,6}(?:却|但|仍然?)(?:能|可|取到|读到)|'
    r'各有几[项行条笔个]|[?。!] *(?!which ones\?)(?:what|which|how many|who|where|when) .{1,42}[?] *$|'
    r'(?:要|需|由|等|给|交给|轮到|分给)(?!哪|什么)[^,。?!]{1,6}(?:部门?|组|科|班组|团队)(?:来|亲自|负责)?(?:确认|复核|复查|核实|审批|拍板|处理)|'
    r'(?:确认|待定|待决|归档|交接|采购|仓库|库房)[^,。?!]{0,15}[,。?](?:再把|再帮|另查|接着查)|'
    r'(?:待定|待确认|未决|待办).{0,15}[,。?].{0,5}(?:库房|仓库|归档|采购)|'
    r'\b(?:all|both|several|multiple) (?:of )?(?:our |the |these )?(?:current |active |open )?(?:orders|boards|jobs|projects)\b|'
    r'(?:不计|不包括|排除|去掉|剔除|撇开|不含)(?!算|入|(?:已)?(?:作废|失效|无效))[^,。?!]{1,16}(?:的|项|件|行|记录|备注|字段)|'
    r'有替代|带替代|替代料|代用件|有备选|非标(?:量具|工具|物料|零件|材料)|'
    r'(?:在|截至|到)(?:盘点|签收|验收|开会|交班|交接|装配)(?:开始|结束|完成)(?:时|前|后)|'
    r'\b(?:leaving out|except for|other than|excluding)(?! (?:voided|invalid|inactive|retired) (?:lines|rows|entries))\b|'
    r'\b(?:under|using|from) (?:my|your|his|her|our|their) (?:account|login|user|name)\b|'
    r'\b(?:reopened|resubmitted|reassigned|approved|signed) (?:after|since|before|by)\b|'
    r'\b(?:earlier|later|higher|lower|greater|less|more) than\b|'
    r'\b(?:and|but|that|which) (?:also |still )?(?:have|has|lack|lacks|require|requires|need|needs) '
    r'(?:no |a |an |the )?(?:substitute|alternative|replacement|unit of measure|drawing|attachment|signature|price|approval)\b',
)

# A reason can be logged without copying any user-supplied identifier.
_LIMITS = (
    ('identifier', _IDENTIFIER), ('condition', _CONDITION),
    ('measure', _OTHER_MEASURE), ('equipment', _EQUIPMENT),
    ('board', _OTHER_BOARD), ('boards', _BOARD_PAIR), ('difference', _NARROW_DIFF),
    ('compound', _SECOND_READ), ('subset', _SUBSET), ('window', _TIME_WINDOW),
    ('elapsed', _ELAPSED), ('action', _ACTION), ('decision', _DECISION),
    ('reference', _UNRESOLVED),
)


def read_limit(question: str) -> Optional[str]:
    """Identify the unsupported requirement independently of the read intent."""
    q = unicodedata.normalize('NFKC', question).casefold().replace('’', "'")
    q = re.sub(r'\s+', ' ', q).strip()
    q = re.sub(r'(?<=[\u4e00-\u9fff]) +(?=[\u4e00-\u9fff])', '', q)
    if _PART_FAMILY.search(q) or (_REVIEW_TOPIC.search(q) and _PURCHASED_SUBSET.search(q)):
        return 'family'
    return next((kind for kind, pattern in _LIMITS if pattern.search(q)), None)


def out_of_scope(question: str) -> bool:
    return read_limit(question) is not None
