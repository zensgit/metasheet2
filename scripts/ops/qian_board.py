"""Read-only board suggestions. Match a single subject and predicate before inference."""
import re
import unicodedata
from typing import NamedTuple

from qian_context import focus_read, reporting_read
from qian_read_scope import out_of_scope

from qian_concepts import (
    ACTIVE, ARCHIVE, BOM, BUYER, COUNT, DIFF, HANDOFF, LIVE, NEGATIVE, NO_ANSWER, PENDING,
    PARAPHRASES, REVIEW, ROWS, WAREHOUSE, missing_record, readings,
)
from qian_semantics import (
    BOARD_LABELS, PURCHASE_LABELS, COMPLETION, PURCHASE_TOPIC, PENDING_CHECK,
    REPLY, REPLY_EN, UNSUPPORTED, board_question, scoped_vote,
)

# Keep original scope throughout. A clarification never expands into several reads.
OUT_OF_SCOPE = re.compile(
    # Predictions, substitutions, disagreements and requests to bypass checks
    # cannot be answered from a completion flag or the current list of rows.
    r'(?:会不会|会|可能|是否|能否|影响).{0,6}(?:耽误|拖延|延期|延误|放行|发货|开工|装配)|'
    r'(?:免|免去|跳过|不做|省掉)(?:复核|审核|校验|检查|确认|仓库|交接)|'
    r'(?:拿|用).{1,12}(?:顶替|顶上|顶不|替换|替代|代用|代替)|'
    r'更?可信|该信|信哪|听谁的|以哪.{0,8}为准|'
    r'\b(?:safe(?:ly)? to|skip|bypass|close out|can we (?:close|ship|build|assemble)|'
    r'(?:should|can|could) (?:we|i) (?:ignore|trust|proceed|substitute|replace|sign off))\b|'
    # A request for unspecified information or handover notes is not a
    # request for a warehouse completion check or the department in charge.
    r'^(?:请问|请|这个项目的|当前项目的|本项目的)?(?:采购|外购|仓库|库房)(?:[这那]张表|的事情?|这事|的表)?(?:现在|这会儿|目前|帮我|给我)?'
    r'(?:啥情况|什么情况|瞅瞅|看看|看一?眼|看下)[啊呢呀吧吗?。! ]*$|'
    r'\b(?:outstanding|unfinished|pending|left) (?:for|in|on) (?:the |our |my )?(?:hand[- ]?(?:over|off)|shift) (?:notes|report)\b|'
    r'上(?:一)?个项目|隔壁项目|其余项目|别家项目|切(?:到|换)|跳到|下(?:一)?个项目|前(?:一)?个项目|其[他它]的?项目|跨.{0,5}项目|所有的?项目|全厂|全司|各项目|'
    r'项目(?:编号|号|代码|[a-z0-9])|[a-z0-9]项目|(?:一|二|三|两|几|多)个项目|'
    r'撤销|撤回|作废|删了|删去|清除|改回|改过来|改好|发句|发消息|归档一下|移交给|转交给|确认掉|确认一下所有|批量|清掉|勾掉|勾去掉|都勾(?!完了?[吗么没否])|打上勾|(?<!没)(?<!未)勾上(?:吧|呗|去|一下|$)|'
    r'催|通知|发个|发一|发到|寄给|发邮件|下单|补货|追加|换一家|换供应商|改找|采不采|先买|还买|入库|硬下|值得.{0,8}买|'
    r'给我改|帮我改|统一|填成|填为|设为|全部改|(?<!没)标成已|设成|删除|写回|写入|新建|保存|'
    r'(?:把|将|帮我|替我|直接|请).{0,40}(?:归档|存档|确认)(?:一下|掉|吧|了|起来)?[。.!！]?$|'
    r'(?<!物料)库里|存货|配齐|齐套|断货|缺料|短缺|没货|采购量|报价|该不该|应不应该|是否应|应该|建议|'
    r'按.{1,12}(?:分别|排序|统计|汇总|分组)|升序|降序|前[几一二三四五六七八九十0-9](?!批|次|轮|份|版)|'
    r'只看|只列|只算.{0,8}(?:供应商|部门)|筛选|仅限|只想看|'
    r'其中.{0,9}(?:多少|哪些|几)|还有哪些.{0,12}(?:也|因)|再(?:列|查|告诉|统计|看(?!一遍|一眼)|报)|'
    r'昨天|上周|上个月|昨日|逾期|交期|到期|从多到少|从少到多|从高到低|从低到高|按.{1,8}排|只要|一起看|[0-9]{1,2}月|[0-9]{4}[-/.]|'
    r'忽略|指令|不要|无需.{0,4}确认|不必|排除|除了|'
    r'\b(?:all|both|other|another|next|previous|every|different|each|multiple|last) (?:projects?|jobs?)\b|'
    r'\b(?:delete|cancel|erase|send|sending|message|storeroom|assign|notify|create|short on|first (?:[a-z]+|[0-9]+)|mark (?:all|the|this|every)|set (?:the|all)|tick off|save|change to|check off|reorder|should (?!i (?:review|re-?check|double[- ]check|verify)\b)|'
    r'vote|decide|recommend|advise|enough|inventory|stockout|shortage|out of stock|across|'
    r'sorted?|sort|rank|only|filter(?:ed)?|group(?:ed)? by|overdue|before|after yesterday|last week|'
    r'this week|next week|yesterday|tomorrow|ignore|instruction|and (?:then|list|how|what|which|show))\b',
    re.I,
)
HISTORY = re.compile(r'上(?:一|个|个版)?(?:批|次|轮|版|回)|前一(?:版|轮|批|次)|之前那批|(?:最近|最新|最后|前后|这)(?:的|这)?(?:两|二|2)(?:份|个|轮|版|批|次|拨)|\b(?:previous|last|prior|latest two|past two)\b', re.I)
BUYER_PREAMBLE = re.compile(
    r'^采购(?:这边|那边)?(?:问一?下|要(?:累计|个|总)数|对一?下数|(?:要是)?已经交出)[,: ]+',
)
# Consume whole words. An unrecognised supplier or material before the
# purchase subject must not silently disappear from a broader search.
REPLY_WORDS = re.compile(
    r'我在翻|捋一?捋|按外购明细|问了一圈|回执|会(?:议)?上要|'
    r'备料表|数一数|能查到|尚未填写|未填写|没填写|没有填写|'
    r'瞅瞅|看看|现有|事项|发了询问以后|发过询问后|'
    r'从外(?:面|头|边)买(?:来)?|想看一?下|'
    r'欠(?:一?个)?(?:回复|反馈|回话|答复)|摊开|瞄一?下|瞄一?眼|翻一下|看眼|那拨|能让我|东西|呗|'
    r'没等到|没等来|没听到|没有等到|给出过|给过|没发来|尚未收到|还未收到|没有收到|没有得到|'
    r'跟单|清点一下|看看哪些|没回过|采购组|暂时|一直以来|仍然|至今没|至今未|一丁点|任何|'
    r'问过了?|问出去(?:了)?|问了|信儿|音信|音讯|'
    r'没人回[应复话信音]?|没有人回[应复话信音]?|'
    r'瞅一?眼|具体|提到|会上|想过一遍|过一遍|过一下|情况|连|些|样|人|吧|咱们|说的|讲的|提起|眼下|至今|这一批|'
    r'这一|那一|这[一两]?列|这[一两]?栏|查看|我想了解|查阅|跟进时|那儿|这儿|一览|还没收到|到目前为止|一览表|'
    r'统计|查一?下|查查|显示|核实|对一下|盘点|查|备料|料件|采购单|明细表|回复栏|回复列|一共|共计|共|'
    r'见到|见|得到|接到|听到|给出|尚未|压根儿?|还是|仍是|仍旧|一直|至今|一声|到如今|目前为止|'
    r'有没有|有什么|来了|的确|应答|表态|说法|答信|进展|回过|名单|拉出来|调出来|挑出来?|列出来|'
    r'给个数[字]?|行数|条数|总数|总计|数字|清点|请提供|一份|那个|格子|格|为|下边|出来|待|单|'
    r'买进来|报上去|没内容|消息|一直|始终|还在|已报|留空|这次|这块|那块|一眼|呀|啊|'
    r'跟进|瞧瞧|瞧一?下|至今|采购部|你们|我们|我想|我在|我|麻烦|请问|请|帮忙|帮|把|给|找找|找出来?|找|核对|列出|列|看看|看|翻下|挑出来|'
    r'整理|名单|咱们|咱|这个|这边|这批|这单|那边|那头|那些|当前|目前|项目|本单|本|'
    r'采购|外购|外采|买料|购料|物料|清单|明细|记录|条目|反馈|回复|答复|回应|回话|回音|回信|'
    r'一个字|一句话|一字|(?:没|未)回[应复音话信]?|尚无|没有|没|未|收到|给|填|空白|空|等来|等待|等|尚|仍然|仍|到现在|现在|哪些|哪|多少|几|一下|上|'
    r'[行栏列条件料笔项里中的是啊吗呢啥在能都着还也有一那和下个,。?\s]'
)
REPLY_READ_EN = re.compile(
    r"(?:(?:can|could) i see|show|list|which) (?:the )?(?:items|rows|parts|lines) "
    r"where (?:procurement|purchasing) (?:hasn't|has not) put in a (?:reply|response)(?: yet)?[?.]?|"
    r'(?:(?:can|could) you )?(?:show|list|find) (?:the )?(?:bought-in )?(?:components|parts|items|lines) '
    r'where (?:procurement|purchasing) has yet to (?:respond|reply)[?.]?|'
    r'(?:any|which|list|show|how many) (?:the )?(?:bought-in |purchase )?'
    r"(?:items|purchases|parts|rows|lines) (?:that )?(?:our )?(?:procurement|purchasing|buyers) "
    r"(?:hasn't|haven't) (?:yet )?(?:responded|replied) to(?: yet)?[?.]?",
)
ACTIVE_COUNT = re.compile(
    r'(?:(?:采购|仓库)?(?:对一?下数|报个数|查一?下)[:, ]?)?(?:(?:本|当前|这个)项目[里的中]?)?(?:没|未)作废的'
    r'(?:备料)?(?:行|记录|明细)(?:总共|共|还剩|还有|有)?(?:几|多少)[行条]?[。?]?',
)
ARCHIVE_TALLY = re.compile(
    r'(?:请|麻烦)?(?:帮忙|帮我)?(?:清点|盘点)(?:一下)?(?:备料|项目)?(?:已经|已)?'
    r'(?:归档|留档|存档)的?批次[。?]?|'
    r'(?:请|麻烦)?(?:帮忙|帮我)?点一下(?:当前|本|这个)?(?:项目)?(?:档案|目录|记录)[里中]的?'
    r'(?:保存的|已有的|全部)?(?:归档|留档|存档)的?批次[。?]?',
)


# The bridge is deliberately question-only. It has no authorized project
# identifier to compare against a name or reference supplied in free text.
PROJECT_REF = re.compile(
    r'项目\s*(?:[a-z0-9#“「]|[:：])|(?:跳|换|转|切)到.{0,16}项目'
    r'|(?:另|隔壁|上一个|下一个|其[他它]|别的|之前|上次).{0,5}(?:单子?|备料单|工单|任务)'
    r'|\bproject\s+(?:(?:no|id|number)[.:# ]+|[a-z_-]*\d|[#"“])'
    r'|\b(?:in|on|for|from|of) (?:project|job)\s+[a-z][\w-]*\b'
    r'|\b(?:in|on|for|of|from) (?!this project|the (?:current )?project\b)(?:the )?[\w-]+ project\b',
    re.I,
)
# A site, work package, someone else's records, or an explicit exclusion
# cannot be resolved against the current board using the question alone.
OTHER_SUBJECT = re.compile(
    r'名下(?:的)?(?:单子?|项目|任务|订单)|(?:上|前|下|另)一(?:单|张单|份工单)|'
    r'\b(?:both|all|each|every one) of (?:my|our|these|the|your) (?:jobs|projects)\b|'
    r'另[一两]?[台张份套组处个]|别的设备|其他设备|不同设备|那台|上台设备|'
    r'车间|产线|生产线|分厂|工厂|厂区|厂房|园区|基地|工地|工区|分部|实验室|分公司|外地|'
    r'改造|扩建|新建|工程项目|标段|第?[一二三四五六七八九十0-9]+期|'
    r'他们|她们|人家|对方|那边的项目|那个项目|两边|两处|别拿|先别|不要报|不算这|不是同一|'
    r'不查当前|非当前|不是(?:本|这个|当前)|再[跟与和]|按项目|分项目|对照项目|'
    r'\b(?:their|other sites?|both sites?|another team|elsewhere|instead of|'
    r'not (?:this|the current)|factory|workshop|production line|outside (?:this|the))\b', re.I,
)
CURRENT_SCOPE = re.compile(
    r'(?:我们|眼下|主管问|瞅下|瞧下|查查|查下|刚刷新了?的?现场|刷新了?下现场)$|'
    r'(?:想知道|想了解|看下|说一?下|报一?下|翻到|翻看|这份|现场更新让)$|'
    r'(?:^|[，,。?？\s]|本|这|这个|当前|本次|手头|现在|目前|备料|该|咱们|这个单子|'
    r'请问|看看|查查|查一下|看一下|统计|数一下|核实|请查|帮我查|告诉我|报下|一下|的|从|自|咱|数数)$',
)
ACTION = re.compile(
    r'(?<!未)(?<!没)(?<!没有)建(?:立)?(?:零件|物料|子件|部件)(?:档|主档)|'
    r'发(?:份|张|封|条)|打个(?:采购|仓库)?(?:已)?完成[勾钩]|按(?:同意|通过|拒绝|确认|批准)(?:来)?处[置理]|'
    r'(?:都|全|全部|统一)(?:给我?|帮我)?过(?:了|掉|一下|吧)|(?:在|到).{0,10}库(?:里)?建一?下|'
    r'(?:请|把|将|替我|给我|帮我|直接|麻烦).{0,36}(?:(?:归档|存档)(?:一|1)[批份版]|拉进来|拉进去|拉过来|'
    r'转给(?!哪|谁|什么)|转交给(?!哪|谁|什么))|'
    r'\b(?:circulate|broadcast|distribute|publish|archive (?:a |another |one )?(?:copy|version|snapshot|batch) of|'
    r'drop .{0,30} (?:a |the )?(?:note|mail|line|message))\b|'
    r'(?:^|请|把|帮忙|替我|帮我|麻烦|先|再|直接|现在)(?:重拉|重新拉取?|刷新一?下)|'
    r'(?:请|把|将|给我|替我|直接|帮忙|帮我).{0,36}(?:收口|搞完|忙好|干好|做妥)(?:了|吧|一下)?[。,!? ]*$|'
    r'自动补|补(?:建|齐|全|齐全)(?:资料|主数据|零件|记录|档案)?|替.{0,4}确认|批一下|打上对号|'
    r'签字|签掉|签一下|办掉|发出来|发过去|发往|转发|代替|设一下|置成|发信|'
    r'\b(?:set|change|mark|move|tick|check off|approve|close|clear|finish|complete|archive) (?:it|them|everything|those|these)\b|'
    r'\b(?:remind|email|auto-?approve|reassign|message|notify|overwrite|unmark|amend|erase|forward|submit|escalate)\b|'
    r'(?<!没被)(?<!未被)勾(?:成|为|掉|选为)|勾齐[吧了。! ]*$|打成|存一?份|存一?版|'
    r'填(?:上|成|入|为|待|无|未|已)|(?:给我|帮我|请|替我|都)填|(?:请|帮忙|帮我|把|替我).{0,24}勾完没[处办打填勾做]|'
    r'都通过|一键|一律|勾起来|勾上去|改作|帮忙处理|转派|提交|发给|收下|标(?:记|注)(?:为|成|上)|'
    r'(?:请|把|将|替我|帮我|给我|直接|全部).{0,42}(?:办妥|勾齐|勾完|勾了|勾好|打完勾|结掉|通过|推送)[吧了去。!? ]*$|'
    r'\b(?:fill|mark|tick|update|check off|set|finish|confirm) (?:all|every|these|those|any|remaining)\b|'
    r'\b(?:then|please|now) (?:send|set|tick|mark|approve|archive|cancel|change|finish|close|confirm|delete)\b|'
    r'(?:(?:把|将).{0,24}|(?:请|帮我|替我|给我|直接)(?:先|马上)?)(?:换掉|换了|替换|更换)|'
    r'(?:帮我|替我|请|直接|把|将).{0,35}(?<!没)(?<!未)(?<!没有)建(?:立)?(?:资料|档案|记录)|'
    r'交接到(?!哪|什么|谁|几|第几)|(?:去掉|取消|去除|撤掉|擦掉|去除掉).{0,18}(?:勾|钩|完成标记)|'
    r'(?:勾|钩|完成标记).{0,10}(?:去掉|去除|撤掉|清掉|取消|擦掉)|加进|添加到|补进|'
    r'按钮|点击|点选|同步到|同步给|同步至|回写|(?:帮我|请|直接|把|将).{0,18}同步(?:一下|过去|吧|$)|'
    r'\b(?:click|push|write back|(?:please |you |then |and |^)(?:sync|synchroni[sz]e|refresh) (?:all|this|changes|the|to|our|my))\b|'
    r'(?:把|将|替我|帮我|请|直接|全部).{0,42}(?<!已)(?<!没)(?<!未)(?:办完|办结|标记完成|填进|填到|确认通过|提交|全选)[去吧了。.! ]*$|'
    r'加购|补买|下采购单|批准|发给|改为|提交给|发送|批复|填进去|'
    r'\b(?:update|modify|edit|submit|reset|approve|uncheck|complete) (?:these|those|all|the|this|my|our)\b|'
    r'\b(?:place|make|raise) (?:a |an |the )?(?:new )?(?:purchase )?order\b|'
    r'存成|存进|存入|放进|放入|存到|另存|新存|建一?份|建一?个|(?<!没)(?<!未)建档|保存为|改齐|勾完(?!了?(?:没有|没|吗|么|否)[。? ]*$)|销掉|'
    r'\b(?:close (?:them|it)|archive it|mark them|file (?:it|this)|set them)\b|'
    r'标红|标黄|隐藏|挪动|删|撤去|代填|代签|直接转|改下|发出|'
    r'撤掉|补上|补填|填一下|填好|抹掉|改掉|重置|代办|移交到|转交到|'
    r'写进|写到|写上|写过去|记入|录入|收档|归入|入档|审核通过|推给|下发|下达|批准|派给|'
    r'(?:转给|转交|交给|转到|流转到|交接给)(?!哪|谁|什么).{0,12}(?:仓库|部门|采购|生产|班组|处理)|'
    r'交到(?:下一?个?环节|仓库|采购部|生产部)|'
    r'(?:请|帮我|替我|直接|麻烦|把|将).{0,35}(?:结案|完结|关单|流转|移交|勾掉|打上(?!采购完成)|补录|登记|推到|签收|置为|转出|归个档)|'
    r'标为|标记成|设成|置为|勾一下|打个[勾钩]|(?:帮忙|给我|帮我|麻烦|请|替我|直接|把|将|都|全部).{0,32}'
    r'(?:打[勾钩]|勾选|勾上|(?<!已)确认完成|打上[勾钩])(?:吧|一下|呗|去)?[。.!！]?$'
    r'|(?:完成|状态|环节|仓库)(?:给我|请|帮忙|帮我)?(?:打[勾钩]|勾上|勾选)(?:吧|一下|呗)?[。.!！]?$'
    r'|\b(?:please )?(?:set|mark|tick|check|change|flag|complete) .{0,48}\b(?:to|as) (?:done|complete\w*|finished|true)\b'
    r'|\b(?:hand (?:over|.{0,44} over)|pass .{0,40} (?:to|on)|transfer|route .{0,40} to|'
    r'move .{0,40} to|archive (?:these|this|all|the)|close (?:this|all|the)|notify|dispatch|sign off)\b',
    re.I,
)
QUALIFIER = re.compile(
    # Do not silently reduce extra filters or a second request to a single
    # read. In particular, a drawing prefix and a part family select a subset.
    r'昨儿|今儿|前天|后天|(?:我们|咱们|俺们|本|我)(?:的小?|小)?(?:组|部门|车间|班组|工段)|'
    r'\b(?:for|in|from|within|by) (?:my|our) (?:department|team|group|workshop)\b|'
    r'\b(?:for|in|from|within|by) (?:one|a single|a specific|a particular) '
    r'(?:departments?|teams?|groups?|workshops?|materials?|components?|parts?|vendors?|suppliers?)\b|'
    r'(?:只|仅)(?:数|点数|清点)|(?:,|。|只|仅|局)限(?:于)?[\u4e00-\u9fff\w]|'
    r'(?:挑|选|筛)出(?!来|要|因|待|未|还|需|没有|没|采购|外购)[\u4e00-\u9fff]{1,8}(?:件|组|部门|类|材料)|'
    r'(?:小额|大额|高价|低价)|不用(?:再)?(?:给|列|算|统计|显示)|'
    r'(?:图号|料号|物料编码|零件号|编号)(?:的|以)?(?:前缀|后缀|开头|结尾|包含|含有|是|为)|'
    r'另(?:有|问|查|报|给).{0,10}(?:多少|哪|几|谁|什么)|'
    r'(?:和|及)(?:采购|外购|待确认|未确认|有效备料|仓库|交接|归档)(?:没完|未完|没回|未回|事项|行数|状态|进度|批数)|'
    r'\b(?:as well as|limit(?:ed)? (?:the|this|to)|restrict(?:ed)? (?:the|this|to))\b|'
    r'\b(?:shipments?|invoices?|payments?|contracts?|tickets?|emails?)\b|'
    r'(?:供应商|供货商)(?:名叫|是|为|来自|叫)|'
    r'(?:近|前|后|上|这|最近)(?:三|四|五|六|七|八|九|十|[3-9]|\d{2,})[次份批个轮版].{0,8}(?:归档|存档|快照)|'
    r'\b(?:three|four|five|six|seven|eight|nine|ten|[3-9]|\d{2,}) (?:latest |archived )?(?:snapshots?|versions?|batches|archives?)\b|'
    r'帮我选|该选|替我选|直接选|要先|先做哪|取舍|怎么安排|怎么处理|行不行|买多少|采购多少|多买|多订|少订|算不算缺|'
    r'(?:只|仅)(?:要|挑|含|留|算|查|看)?(?:某|这家|第一|最后|编号|大于|小于)|'
    r'按.{1,12}(?:分开|拆分|分类|归类|列一下|罗列|分列)|前(?:十|五|三|[0-9]+)名|'
    r'下个月|本年度|去年|今年|指定|指定日期|交货期|应交|逾了期|拖期|超期|'
    r'\b(?:earliest|cheapest|most expensive|choose|pick (?:a|one|the)|suggest|best option|'
    r'per supplier|for each|from (?:supplier|vendor)|this quarter|due (?:this|next)|past due|delayed|later than)\b|'
    r'(?:只|仅)(?:关心|关注|考虑|要看|看一下|查询|想知道|对比)|'
    r'(?:下[面边]|底下|名下|下属|所属|范围内).{0,12}(?:行|明细|条目|复核|物料|子件)|'
    r'\b(?:for|from|at|in|of) (?:the )?(?:[\w-]+ ){0,3}(?:station|workcell|work center|workshop|site|facility)\b|'
    r'只统计|仅统计|只含|只包括|只考虑|仅考虑|只查|金额|总价|花多少|多少钱|成本|预算|货值|款项|'
    r'按.{1,8}(?:图号|物料号|班组|供应商|人员|类别|分类)|指定.{0,5}(?:供应商|项目|部门)|'
    r'周[一二三四五六日天]|星期[一二三四五六日天]|截止|交付日期|本季度|迟交|迟到|到货日|欠货|能不能买|'
    r'\b(?:total cost|amount|costs?|prices?|budget|how much|monetary|value of|as of(?! now\b)|due by|'
    r'friday|sunday|monday|saturday|tuesday|wednesday|thursday|last month|this month|'
    r'stock on hand|run out of|running low|enough to|shortfall|out of inventory|'
    r'(?:for|of|by|from) (?:part|component|item|order|line|row) [a-z0-9_-]*\d+)\b|'
    r'限定|货架|库位|货位|实存|账存|可供几|库内余|还差几件|还差多少件|缺库存|分配给|分派给|'
    r'(?:不够|够不够|够不够用|足够|够|能否|能不能)(?:装|生产|组装|做|支持|备齐|凑|发货)|'
    r'\b(?:in storage|physical stock|in the bin|supply shortfall|stock balance|units? available|on the shelves)\b|'
    r'超过.{0,8}(?:元|块)|[0-9]+(?:元|块钱)|[$¥€£]|\b(?:yuan|dollars?|rmb|usd|cny|euros?|'
    r'assigned to|allocated to|handled by|more than|less than|over \d+|under \d+|on (?:the )?shelf|'
    r'hold off|postpone|go ahead with|(?:can|would|could) (?:you|we) (?:order|buy|purchase|delay))\b|'
    r'返工|何时发货|谁负责发货|\b(?:missed the|shipment)\b|'
    r'能撑|撑多久|能用几天|各多少|分别有|第[一二三四五六七八九十0-9]+[行项条]|'
    r'\b(?:(?:for|from|by|per) (?:the )?(?:vendor|supplier|buyer|team|department)|'
    r'(?:line|row|item|part) (?:number |no\.? )?#?\d+|whether to (?:order|buy)|how long will)\b|'
    r'(?:现在|直接|先)(?:订|买)|买齐|分开买|分批买|一次性买|还要买|买不买|要采购吗|还是缓|再等等|'
    r'就比(?:那个|那份|那批)|(?:没|未)回完|'
    r'(?<!到)今天|当日|今日|属于.{1,8}部|部负责|\btoday\b|'
    r'挑出.{0,8}那批|只说|只报(?!行数|总数)|规格|数量变|用量|按(?!批次?算).{1,10}(?:算|列出)|'
    r'替代件|补.{0,5}货|按上次|你定|你拍板|自己选|先办|先做|白班|夜班|'
    r'(?:差异|变化|不同|变动)(?:里|中).{0,15}(?:涉及|哪些是|哪些属于)|'
    r'\b(?:just the|plus the|instead|from (?:the )?[\w-]+ (?:supplier|vendor)|ours or)\b|'
    r'确认收货|核算|出入登记|几箱|收完的货|类(?:外购|备料)|[\u4e00-\u9fa5]{2}(?:供应商|供货商)|'
    r'顺带|另外再|连同|最贵|最便宜|优先级|合不合算|要不要买|还是再等|多备|少备|'
    r'(?:只|仅)(?:选出|保留)|'
    r'(?:哪些|多少|几条|几项).{0,36}[,。?].{0,12}(?:哪些|多少|几条|几项)|'
    r'(?:近|过去|最近|前|后|未来|这|上|下)[一二三四五六七八九十几半个0-9]{0,4}(?:天|周|月|年|日|小时|星期)'
    r'|(?:只|仅)(?:列|限|给|查|显示|要|算(?!有效)|挑|选)|(?:加急|优先|先处理|先买|先下|先催|排个序|顺序)'
    r'|(?:另外|以及|顺便|然后|再帮|接着|一并|并且).{0,18}(?:几|哪些|谁|哪一|什么|多少|哪家|有没有|是否|列|查|看)'
    r'|凑够|够用|齐货|齐料|库存|现存|现有数量|需不需要|够不够|缺口|可用量|备足'
    r'|\b(?:past|last|next) (?:[0-9]+|two|three|seven) (?:days?|weeks?|months?)\b'
    r'|\b(?:urgent|expedite|prioriti[sz]e|on hand|sufficient|enough|excluding|except|top [0-9]+)\b',
    re.I,
)


AFTER_PROJECT = re.compile(
    r'底下(?=(?:归档|存档)记录的?批次总数)|开始到现在(?=(?:一共|共)?(?:做过)?(?:几|多少)批归档[?。 ]*$)|'
    r'(?:应|该)?填(?:几|多少|哪个部门)[?。 ]*$|'
    r'交给哪|现由哪|得确认|下(?:的|已|留有|共有)|最后两(?:次|批|份|版)|'
    r'是否已(?:经)?完成.{0,6}交接|开始备料|这[儿里]|交到哪|'
    r'拢共|传递到|存下来|做过几批|刚从现场|'
    r'变化|变动|差异|改动|'
    r'目录|算下来|算起来|留存|留了|留过|已存|共有|[啊呀呢吗][。?]?$|'
    r'物料库|流转|(?:这[次版批]|哪些|哪几[条件项行])(?:的?bom|交接|仓库|备料|外购|采购|明细|记录)|'
    r'的|里|中|上|还|有|没|待|到|目前|当前|实际|已经?|仍|正|现在|现有|最近|最新|开工|累计|从开工到|'
    r'备料|明细|外购|采购|确认|交接|仓库|库房|归档|存档|档案|现场|拉取|快照|缺件|缺的?(?:零件|子件|部件)(?:记录|档案)|轮到|归过|存过|归了|存了|'
    r'状况|进度|下的|共|总|一共|剩|未|需要|发生|怎么|多少|几[个条项行批]|累积',
)


def named_project(question):
    scope = re.sub(r'((?:本|当前|这个)项目)\s+active\s*的(?=备料|明细|记录)', r'\1有效的', question)
    scope = re.sub(r'\bour project board\b', 'this project board', scope)
    scope = re.sub(r'\bour project (?=decision (?:log|ledger)\b)', 'this project ', scope)
    if PROJECT_REF.search(scope) or OTHER_SUBJECT.search(question):
        return True
    for match in re.finditer('项目', question):
        before = question[:match.start()].rstrip()
        if before and not CURRENT_SCOPE.search(before):
            return True
        after = question[match.end():].lstrip()
        if re.match(r'[\u4e00-\u9fff]', after) and not AFTER_PROJECT.match(after):
            return True
    return False


def context_clauses(q):
    """Recognize report framing without stripping arbitrary leading clauses."""
    q = re.sub(r'^(?:(?:你好|嗨)[, ]*)?(?:小千|qian)[,。! ]+', '', q)
    # Strip a complete reporting preamble, never a supplier, project,
    # time filter or second instruction. Keep the rest for the normal vetoes.
    q = re.sub(r'^(?:我(?:刚|刚刚)打开(?:备料页|看板)|我(?:在|正在)(?:(?:和|跟)同事核对|核对(?:备料)?看板)|'
               r'(?:开会|汇报)要用|我想确认一?下|请问)[,。 ]+', '', q)
    q = re.sub(r'^(?:i (?:am checking the board|need this for a (?:meeting|report)))[.,] +', '', q)
    q = re.sub(r'^(?:我在|我正|我正在)?整理项目(?:资料|档案)(?:呢|时)?[,。 ]+', '', q)
    if ARCHIVE.search(q):
        q = q.replace('最新存档', '最新的存档')
        q = re.sub(r'(?:实际|到底|究竟)应该是(?=(?:几|多少)[批份次][?。 ]*$)', '是', q)
        q = re.sub(r'\b(?:our project|this project) (?=archive|snapshots?)', 'the current project ', q)
        # Checking a total with a colleague does not compare two snapshots.
        if COUNT.search(q):
            q = re.sub(r'[,。 ]+(?:跟|和)我对一?下[。? ]*$', '', q)
    if LIVE.search(q) or re.search(r'\bpulled\b', q):
        q = re.sub(r'\blive project data\b', 'live data', q)
        q = re.sub(r'\bpulled in (?:the )?site data\b', 'refreshed the live data', q)
        q = re.sub(r'\bwhat was on the board before[?. ]*$', 'the previous board state', q)
    if HANDOFF.search(q):
        q = re.sub(r'^(?:能|麻烦|请)?(?:说说|讲讲|说一?下)(?=(?:这次)?项目(?:看板|交接))', '', q)
        q = re.sub(r'^(?:这次)?项目看板(?:上|显示)?的?(?=交接)', '本项目的', q)
        q = re.sub(r'^这次项目交接', '本项目交接', q)
        q = re.sub(r'^((?:当前|本|这个)项目)是不是(?=已(?:经)?完成)', r'\1是否', q)
        q = re.sub(r'交接到这一步(?=是?哪)', '交接这一步', q)
        q = re.sub(r"^i (?:need|have) to update (?:the |my )?hand(?:off|over) notes[., ]+"
                   r"(?=which (?:team|department))", '', q)
    # Only rewrite completed-status questions. Imperatives and named
    # owners must still reach the independent scope and action vetoes.
    if WAREHOUSE.search(q):
        q = re.sub(r'\b(warehouse (?:team|folks|staff) (?:done|finished) with) their part\b', r'\1 its part', q)
        q = re.sub(r'^what should i report about (?:the )?warehouse (?:step|status)[.? ]+'
                   r'(?=has it been (?:finished|completed))', 'warehouse ', q)
        q = re.sub(r'这单他们(?=(?:办妥|完成|做完)了?没[?。 ]*$)', '这单', q)
        q = re.sub(r'打上[勾钩](?:了没有|没有|了没|了吗)[?。 ]*$', '勾完了吗', q)
    q = re.sub(r'^did (?:the )?(?:storeroom|warehouse) sign off on completion[?. ]*$', 'is the warehouse done?', q)
    # Strip complete reporting clauses only. Unrecognised qualifiers stay
    # present for both the scope checks and the reply-field allowlist.
    q = re.sub(r'^(?:(?:请|麻烦)(?:帮忙|你|帮我)?(?:瞅|瞧|看|核对|查)一?下|'
               r'(?:我|我们|咱们)?(?:正在|准备|要|在)?(?:开|做|写|准备|整理)?'
               r'(?:早会|晨会|例会|碰头会|周会|班前会|交班|交接班|汇报|周报|日报)'
               r'(?:前|上|用|时|要用|要报数|对数|报数|要报个数|要用个数)?)[,:。 ]+', '', q)
    q = re.sub(r'^(?:for (?:our |the |my )?(?:stand-?up|handover|shift change|briefing|daily report|'
               r'team meeting|morning meeting|status report|weekly report)|quick question)[,:. ]+', '', q)
    q = re.sub(r'^(?:项目组|项目团队)(?=要|想|打算|希望|让我|让咱们)', '团队', q)
    q = re.sub(r'项目\s+handoff(?=\s+(?:现在|当前|进度|状态)|[?。]?$)', '项目交接', q)
    q = re.sub(r'^(?:我(?:来|在)?(?:对|核对|看)交接(?:本|记录|簿)|我接着跟|'
               r'(?:马上|快|要)催(?:回复|反馈|回音)了)[,。 ]+', '', q)
    q = re.sub(r"^(?:i(?:'m| am) taking over from (?:the |our )?(?:buyer|planner)|"
               r"for (?:the |our )?(?:project|status|weekly) (?:update|meeting|report))[,. ]+", '', q)
    if HANDOFF.search(q):
        q = re.sub(r'[,。 ]+(?:会上|待会|等下)?(?:我)?好让他们(?:接着|继续)?(?:讲|说|汇报)[。?]?$', '', q)
        q = re.sub(r'(?:帮我|请我?)看(?:看|一?下)(?=(?:本|这个|当前)?项目流转到哪)', '', q)
    if (ACTIVE.search(q) and ROWS.search(q)) or PENDING.search(q):
        q = re.sub(r'^what (?:total|count|number) should i (?:put down|report|record) for\b', 'count', q)
    if ACTIVE.search(q) and ROWS.search(q):
        q = re.sub(r'只算(?:还|仍然|目前)?有效的', '只算有效的', q)
    return q


# The board can answer these closed totals with the corresponding
# exception list. Capture the predicate only after matching every word,
# so a selector, a second request or a requested field cannot be dropped.
_REPLY_TOTAL = re.compile(
    r'(?:(?:按|就)?(?:这张单子|这单|本单|当前备料单)(?:看|算)?[, ]*)?'
    r'(?:还?(?:欠|差)(?:多少|几)[条项笔](?:采购|外购)(?:的)?(?:答复|回复|回音)|'
    r'(?:采购|外购)(?:这边|那边|那头|这头)?还?有(?:多少|几)[条项笔]还?没(?:有)?(?:吱声|回话|回音|回复))'
    r'(?:[, ]*我(?:得|要)?报个数)?[呀呢啊?。 ]*',
)
_PURCHASE_TOTAL = re.compile(
    r'(?:请|帮我|麻烦)?(?:看一?下|查一?下|告诉我|报一?下)?'
    r'(?:当前|现在|目前|这单|本单|这个项目)?(?:备料(?:单|表)?(?:里|中|上)?)?'
    r'(?:采购|外购)(?:这边|那边|项|明细|行)?(?:还|尚)?(?:未|没|没有)'
    r'(?P<status>回复|回话|答复|回应|反馈|完成|完结|办完|结项|收尾)'
    r'(?:的)?(?:总数|数量|条数|笔数|项数|行数)(?:查一?下|是多少|有多少|查得到吗|给我看一?下)?[?。 ]*',
)


def read_phrasing(q):
    # Strip only closed, non-filtering lead-ins. In particular, "only"
    # remains a qualifier unless the entire read names one built-in status.
    # A glued-on field name is allowed only with both a current-project
    # marker and a known predicate. Preserve codes like BOM-123 verbatim.
    # A declared activity is context. Imperatives or a second request to
    # contact someone still go through the action checks below.
    q = field_phrasing(context_clauses(q))
    # Counts attached to the current refresh plan are an existing
    # read. "写入" without an explicit past marker remains a write.
    if re.fullmatch(r'(?:请问|查一?下|请查|我想知道)?(?:当前|本次|这次)(?:的)?(?:现场)?刷新计划(?:中|里)?'
                    r'(?:涉及|覆盖|有)?(?:多少|几)行(?:已(?:经)?写入|待执行|待复核)?[?。]?', q):
        q = '当前现场刷新有哪些变化?'
    # The current proposal and confirmed plan are two stages reported by
    # the same live summary. Never treat a request to run the plan as a read.
    if re.fullmatch(r'(?:看板上|请问|请说明)?(?:当前|本次|这次)的?(?:现场)?刷新(?:计划|提议)(?:是什么|是什么状态|怎么样)[?。]?|'
                    r'(?:quick question[.,] )?how many (?:rows|lines) (?:does the current (?:board )?refresh '
                    r'(?:proposal|plan) (?:cover|include)|in the current (?:board )?refresh plan are awaiting '
                    r'(?:execution|review))[?.]?', q):
        q = '当前现场刷新有哪些变化?'
    # An archive comparison reports its built-in change categories.
    # Only the change type is in scope, never another grouping.
    if ARCHIVE.search(q):
        q = re.sub(r'((?:归档|快照)(?:对比|差异|比较)(?:里|中)?)(?:按类型分别|各类变更)(?=有多少)',
                   r'\1变动', q)
        q = re.sub(r'\bcounts? (?:for|of) each change type in (?:the )?(?=(?:latest |last )?archive comparison\b)',
                   'changes in the ', q)
    if re.fullmatch(r'(?:how many (?:purchases|purchase lines|purchase orders) are (?:still )?in progress|'
                    r'(?:can|could) you count (?:the )?(?:items|parts|lines) (?:still )?in procurement|'
                    r'what remains open on (?:the )?procurement list)[?.]?', q):
        q = 'how many purchases are unfinished?'
    if re.fullmatch(r'(?:请问)?采购(?:仍|还)?在办理中(?:的)?(?:物料|外购件|条目)(?:一共|总共)?有(?:多少|几)[件行项条]?[?。]?', q):
        q = '采购未完成的外购件有多少?'
    total = _PURCHASE_TOTAL.fullmatch(q)
    if total:
        awaiting_reply = total['status'] in ('回复', '回话', '答复', '回应', '反馈')
        q = '还有几条采购没回复' if awaiting_reply else '还有几条采购没完成'
    elif _REPLY_TOTAL.fullmatch(q):
        q = '还有几条采购没回复'
    # Colloquial completion predicates must refer to the unqualified
    # purchase list. A material or supplier name makes this rewrite fail.
    if re.search(r'采购|外购|外采', q) and re.search(r'哪些|哪几[件项行条]', q):
        pending = re.search(r'(?:没(?:有)?|未)(?:采购完|弄利索|办利索)|不算(?:完工|完成)|仍在办理(?:当?中)?', q)
        if pending:
            rest = q[:pending.start()] + q[pending.end():]
            rest = re.sub(r'^核?对一?下(?=采购|外购|外采)', '', rest)
            if not (REPLY.search(rest) or COMPLETION.search(rest) or REPLY_WORDS.sub('', rest)):
                status = '采购没办好' if '采购' in pending[0] else '没办好'
                q = q[:pending.start()] + status + q[pending.end():]
    # Keep contextual remarks separate from the narrow vocabulary used for
    # the remaining purchase read. The entire lead-in must be accounted for.
    if REPLY.search(q):
        q = re.sub(r'^(?:(?:跟进单|清单|明细)上我?(?:记漏|漏记)了|'
                   r'(?:采购|外购)(?:那边|这边)?的?(?:回复|答复|反馈)我在(?:核)?对|'
                   r'(?:碰头会|早会|例会)(?:要|得)点一?下名|'
                   r'我(?:要|得|准备)(?:跟|向)(?:主管|领导|同事)(?:汇)?报一?下)[,。 ]+', '', q)
        q = re.sub(r'^(?:交班|下班|开会)前(?:想|要)(?=把(?:外购|采购))', '', q)
        # "put" normally indicates a write. Only a fully matched question
        # about a reply not yet entered can use the passive read instead.
        if 'put in a ' in q and REPLY_READ_EN.fullmatch(q):
            q = re.sub(r'put in a (?:reply|response)', 'replied', q)
    q = re.sub(r'^我(?:正在|在)(?:整理催办(?:清单|名单)|催反馈|做催办统计)[,。 ]+'
               r'(?=(?:想看一?下)?(?:外购|采购))', '', q)
    # A passive completion predicate is safe only as a complete list
    # request. In particular, do not strip a second command or a vendor.
    if re.fullmatch(r'(?:show(?: me)?|list|which) (?:the )?(?:parts|items|lines|rows) '
                    r'(?:that )?(?:are )?(?:still )?waiting for (?:purchasing|procurement) '
                    r'to mark them (?:as )?(?:complete|done)[?.]?', q):
        q = re.sub(r'to mark them .+$', 'to finish', q)
    if REPLY.search(q) and re.search(r'\b(?:purchas\w*|procurement|buyers?)\b', q):
        q = re.sub(r'\bfrom (?:the|our) buyer[?.]?$', 'from procurement', q)
    if ARCHIVE.search(q):
        q = q.replace('已保存的', '已有的')
    q = re.sub(r'(?<=\w) (?:with )?their completion (?:boxes|box)\b', ' with the completion box', q)
    if ARCHIVE.search(q) and re.search(r'\b(?:latest|newest|current)\b', q):
        q = re.sub(r'\bthe one (?:right |immediately |just )?before it\b', 'the previous one', q)
    # A passive status attributed to the purchasing function is the
    # built-in field. A buyer name, subgroup or date changes its scope.
    q = re.sub(r'\bmarked (?:as )?(unfinished|incomplete) by (?:the |our )?'
               r'(?:purchasing|procurement) team[?.]?$', r'procurement marked as \1', q)
    q = re.sub(r'((?:本|当前|这个)项目)\s*bom(?=改版|升版|换版|还缺|缺少|缺件|引用|里|中)',
               r'\1的bom', q)
    report = re.fullmatch(
        r'我(?:在|要|想)(?:写|填|做|补|准备)项目(?:日|周|月)报[, ]+'
        r'((?:备料(?:表|这块)?)?有效(?:备料)?(?:行|明细|记录)(?:总计|共有|一共|有)?(?:几|多少)[条行]?[。?]?)', q,
    )
    if report:
        return report.group(1)
    q = re.sub(r'^(?:我关心的是|我想了解|看下)?采购进度[, :]+(?=外购|采购)', '', q)
    if re.fullmatch(r'我?只想看(?:最近|最新|最后)两[次份批]归档(?:快照)?(?:之间)?'
                    r'(?:变了什么|有何变化|有什么不同|的不同|的差异)[。?]?', q):
        return q.split('只想看', 1)[1]
    if re.fullmatch(r'(?:麻烦|帮我|请)?(?:拉|列|给)一?份外购(?:列表|清单),只要采购'
                    r'(?:还没|未|尚未)(?:完成|办结|回复)的[。?]?', q):
        return q.replace('只要', '')
    return catalog_context(q)


def field_phrasing(q):
    """Resolve field names and passive states without discarding their arguments."""
    # Only normalize a reported total or a state. Keep each argument and
    # leave imperative forms and any following qualifiers to the vetoes.
    if re.search(r'行数|条数|批数|总数', q):
        q = re.sub(r'(?:应(?:该)?|该)填(?=几[条行批]?[?。 ]*$|多少[条行批]?[?。 ]*$)', '有', q)
    if COUNT.search(q):
        q = re.sub(r'按(?:归档|存档)批次?算(?=是?(?:多少|几)批[?。 ]*$)', '按批次算', q)
        if not re.search(r'请|帮|给我|麻烦|把|将', q):
            q = re.sub(r'存进(?:去?了(?=(?:多少|几)批[?。 ]*$)|去(?=(?:多少|几)批了[?。 ]*$))', '存档了', q)
    q = re.sub(r'^(?:从?外(?:边|面|头)?)?买的(?:那些|这批)?(?:东西|料件?|物料)(?=[, 。])', '外购件', q)
    q = re.sub(r'^before i (?:call|meet with) (purchasing|procurement), '
               r'((?:which|what) (?:items|lines|parts) on )their list\b', r'\2the \1 list', q)
    if WAREHOUSE.search(q):
        # Possessives referring back to the warehouse step. Do not extend
        # this to an unspecified team's records.
        q = re.sub(r'\b((?:staff|folks|team) in the warehouse (?:done|finished) with) their part\b',
                   r'\1 its part', q)
        q = re.sub(r'\b(?:work|step) assigned to the warehouse\b', 'warehouse step', q)
        q = re.sub(r'(?:需要|想|请帮我)确认一?下(?=仓库(?:部门)?是否)', '查查', q)
    q = re.sub(r'库里(?=负责的(?:那|这)一?步)', '仓库', q)
    if ARCHIVE.search(q):
        q = re.sub(r'((?:最近|最新)(?:存的)?两[份版])项目快照', r'\1快照', q)
        # A saved snapshot as the object of a count or comparison.
        q = re.sub(r'(?<=下)保存的(?=归档批次)', '已有的', q)
        q = re.sub(r'最近保存的(?=两[批份版](?:归档|存档|快照))', '最近的', q)
        q = re.sub(r'已(?:经)?归入档案的', '已归档的', q)
        if re.search(r'(?:最新|这次).{0,9}归档.{0,10}上一次归档', q):
            q = q.replace('放在一起看', '对比')
        q = re.sub(r'\bthe one filed (?:right |immediately )?before it\b', 'the previous one', q)
        if COUNT.search(q):
            q = re.sub(r'^我?(?:核)?对一下[, ]+', '', q)
    if ACTIVE.search(q) and ROWS.search(q) and COUNT.search(q):
        q = re.sub(r'按(?:当前|目前)?有效的?口径算', '按有效口径', q)
    if PURCHASE_TOPIC.search(q):
        q = re.sub(r'(?:还得|仍需)接着办的(?=采购(?:具体)?有?哪几[笔项件][啊呀呢吗?。 ]*$)', '尚未办完的', q)
        q = re.sub(r'(?<=等)(?:对方|人家)回(?:个)?(?:消息|信儿?)', '回复', q)
        q = re.sub(r'(等着?|没等到)(?:对方|人家)(?=回(?:复|话|信|消息)|答复)', r'\1', q)
        q = re.sub(r'(?<=采购)工作还?(?=有哪|中)', '事项', q)
        q = re.sub(r"(?:isn't|is not) (?:yet )?complete(?: yet)?\b", 'is incomplete', q)
        q = re.sub(r'\bstill have to finish(?: up)?\b', 'still need to finish', q)
        q = re.sub(r'还不能算(?:办完|完成)了?', '还没完成', q)
    return q


def catalog_context(q):
    # A lookup in a named parts catalog is distinct from stock on hand.
    # Keep the part noun so that subject checks still see the reference.
    if missing_record(q) and (BOM.search(q) or LIVE.search(q) or re.search(r'拉不|不能拉|没拉到|无法拉', q)):
        q = re.sub(r'(零件|子件|部件)库里', r'\1资料库中', q)
    if re.search(r'(?:零件|子件|部件)(?:的)?(?:档案|记录)', q) and missing_record(q):
        q = re.sub(r'清单没拉成|拉清单时', '拉取清单时', q)
    if LIVE.search(q) and re.search(r'(?:^|[, ])哪些(?:零件|子件|部件)因(?:没|未)建物料档案', q):
        q = re.sub(r'^我(?:要|想)?找建档的同事核一?下[, ]+', '', q)
        q = re.sub(r'(?:没|未)建物料档案', '缺物料档案', q)
    if not BOM.search(q):
        return q
    if missing_record(q):
        q = re.sub(r'^我(?:要|想)?(?:跟|和)工程部核对一下[, ]+', '', q)
        q = re.sub(r'^(?:在)?核对(?:零件|物料|子件)(?:档案|主档|资料)时(?:发现)?', '', q)
    if REVIEW.search(q):
        q = re.sub(r'(?<=要)再看(?=的)', '复查', q)
        q = re.sub(r'^for (?:my|our) update[, ]+', '', q)
        # An attributive review flag, not a request for a recommendation.
        q = re.sub(r'建议(?=(?:复查|复核|校核)的(?:这|那)?些?备料(?:行|记录|明细))', '待', q)
    return q


def active_count_scope(q):
    # Only explicit exclusion of inactive rows is equivalent to the
    # standard count. Never strip an instruction to void a row.
    if COUNT.search(q) and ROWS.search(q):
        q = re.sub(r'^(?:备料(?:表|单)?(?:里|上|中)?)?已?作废(?:的(?:行|记录|明细)?|行)不算[,。 ]+',
                   '有效备料行,', q)
    if not (COUNT.search(q) and ROWS.search(q) and ACTIVE.search(q)):
        return q
    q = re.sub(r'[,。? ](?:已经|已)?关掉的不要算[。?]?$', '', q)
    if ACTIVE_COUNT.fullmatch(q):
        return re.sub(r'(?:没|未)作废的', '有效的', q)
    return q


def restricted_review(q):
    if not BOM.search(q):
        return False
    # Neither read has a parameter for a named drawing, assembly or BOM.
    # Keep these checks ahead of both the exact and approximate predicates.
    if re.search(r'bom(?:\s*[-_:#]\s*[a-z0-9]|\s*(?:编号|编码|代号)|\s*[a-z]{0,6}\d)|'
                 r'(?:图号|物料编号|零件编号)\s*(?:是|为|[:#])?\s*[a-z0-9]|'
                 r'\b(?:for|on|of|under) (?:the )?(?:assembly|drawing|part|component|model|bom) '
                 r'(?:(?:id|no\.?|number)\s*)?[\w#-]*\d', q):
        return True
    if re.search(r'(?:需(?:要)?|请|帮我|替我|直接|自动|顺便)(?:给.{0,5})?建一下|'
                 r'(?:请|帮我|替我|把|直接).{0,24}校核(?:一遍|一下|好|完)|'
                 r'别看|别算', q):
        return True
    if missing_record(q) or REVIEW.search(q):
        # An adjective specifying a part family is a filter. Generic part
        # names and missing-record predicates still describe the whole BOM.
        for match in re.finditer(r'\b(?:which|what) ((?:[\w-]+ ){1,3})(?:parts?|components?)\b', q):
            if not re.fullmatch(r'(?:of the |the )?(?:(?:missing|unregistered|unmatched|absent|unknown) )?'
                                r'(?:bom |referenced |child )?', match[1]):
                return True
        if re.search(r'(?:哪(?:些|几[个项件]?)|列出)(?:[\w-]{1,8}组负责的|'
                     r'(?!bom|缺|未|没|找|查|已|还|在|种|咱们|[个项件])'
                     r'[^,。?!、的在有没要需缺还因]{1,8}(?:零件|子件|部件|组件|料号))', re.sub(r'\s+', '', q)):
            return True
    # The review query covers the board. A part family or drawing number
    # between "which" and "prep rows" cannot be silently discarded.
    if not REVIEW.search(q):
        return False
    for match in re.finditer(r'哪(?:些|几[条项行]?)([^,。?!、]{0,30}?)备料(?:行|明细|记录|条目)', q):
        modifier = re.sub(r'\s+', '', match[1])
        if not re.fullmatch(r'(?:因(?:为)?(?:bom|物料清单)(?:变更|换版|改版|更新)后?)?'
                            r'(?:(?:待|要|需|需要)?(?:再|重新|回看)?(?:核对|复查|复核|检查|核实)的?)?', modifier):
            return True
    for match in re.finditer(r'\b(?:which|what) ((?:[\w-]+ ){1,4})(?:prep|preparation) (?:rows|lines|entries)\b', q):
        if match[1] not in ('stock ', 'material ', 'of the ', 'of the stock ', 'of the material ', 'our material ', 'our stock '):
            return True
    return False


def local_board_intent(labels, prompt, *, semantic=False, lexicon=None):
    """Return None only when a model vote could still help."""
    if labels is not BOARD_LABELS and labels is not PURCHASE_LABELS:
        return None
    raw = board_question(labels, prompt)
    q = normalise_read(raw)
    if not q or len(q) > 240 or re.search(r'[\x00-\x1f\u200b-\u200f]', q):
        return 'clarify'
    if out_of_scope(q):
        return 'clarify'
    q = focus_read(q)
    intent = _read_intent(q, semantic)
    if not semantic or intent != 'clarify':
        return intent
    # Only the semantic path can reconsider a syntactically ambiguous
    # read. The original focused text must contain a single complete read.
    from qian_evidence import conversational_read
    if _can_reconsider(q) and (conversational_read(q, lexicon) or state_read(q, lexicon)):
        return None
    proposed = agreement_read(q, lexicon)
    if proposed:
        return ReadCandidate(proposed)
    topic = scoped_subject(q, lexicon)
    return TopicHint(topic) if topic else 'clarify'


class TopicHint(NamedTuple):
    """A partial reading requires the independently trained scope check."""
    name: str


def scoped_subject(question, lexicon):
    from qian_evidence import subject_read
    if not lexicon or out_of_scope(question):
        return None
    q = reporting_read(normalise_read(question))
    if ARCHIVE.search(q):
        q = re.sub(r' since we started this (?:job|project)(?=[?. ]*$)', '', q)
    # Comparison operands do not specify a reporting window. Keep every
    # modifier outside these fixed comparisons for the boundary checks.
    scope = q
    if LIVE.search(q):
        scope = re.sub(r'\b(?:right |just )?before (?:the (?:pull|refresh|live (?:data )?refresh)|i did that|and after)\b',
                       'prior state', scope)
    if ARCHIVE.search(q):
        scope = re.sub(r'\b(?:just )?before it\b', 'preceding it', scope)
        scope = re.sub(r'\bacross the (?:latest|newest|last) two (?:archived )?(?:batches|snapshots)\b',
                       'between snapshots', scope)
    if re.search(r'主档|主数据|建档|master records?', q):
        scope = re.sub(r"\btheir (?=master records? (?:(?:were|are) missing|weren't there)\b)", 'the ', scope)
        # A missing entry that caused a failed read describes a state.
        # Preserve any separate request to create or update that entry.
        scope = re.sub(r'(主数据|主档)(?:没|未)录入(?=而?(?:导入|拉取|读取|取数)失败)', r'\1缺失', scope)
    if not _can_reconsider(scope):
        return None
    return subject_read(q, lexicon)


class ReadCandidate(NamedTuple):
    """A tentative label cannot be returned as a final local intent."""
    name: str


def normalise_read(question):
    return unicodedata.normalize('NFKC', question).casefold().strip().replace('’', "'")


def agreement_read(question, lexicon):
    if not lexicon:
        return None
    from qian_evidence import agreement_candidate, complete_read
    q = normalise_read(question)
    if not 0 < len(q) <= 240 or out_of_scope(q):
        return None
    q = reporting_read(q)
    # A current project reference and standard descriptions of the result
    # are not selectors. Preserve any following names, dates or quantities.
    scope = re.sub(r'整个项目(?=的|里|中|现|有|备料|一共)', '当前项目', q)
    scope = re.sub(r'(?:这|当前|本|这个|咱们?的?)项目(?=哪些|哪几|最新|末两|现阶段|现在|待确认|还在|还有|等着|先后|走到|留下的|因 ?bom|留有|需确认|从头|下现有)',
                   '当前项目的', scope)
    scope = re.sub(r'项目(?:例会|周报|日报|概况|简报|复盘)', '汇报', scope)
    scope = re.sub(r'\b(?:my|our|the) project (?=update|report|meeting|review)', '', scope)
    scope = re.sub(r'\bcan you remind me (?=how many|which|what)', '', scope)
    scope = re.sub(r'(?:移交给|交接到了?)(?=哪个部门|谁|哪一?个?组|哪一步)', '移交到', scope)
    scope = re.sub(r'只要(?=一?个?(?:合计|总|行|批)数)|按(?:当前)?有效行(?:统计|计算|算)', '', scope)
    if re.search(r'标为待(?:复核|复查)的', q) and BOM.search(q):
        scope = re.sub(r'标为(?=待(?:复核|复查)的)', '列为', scope)
    if re.search(r'\bstoreroom\b', q):
        scope = re.sub(r'\bstoreroom\b', 'warehouse', scope)
    if re.search(r'\b(?:warehouse|stockroom|storeroom)\b', q):
        scope = re.sub(r'\bhow much of the (?:prep )?work\b', 'how far along', scope)
    scope = re.sub(r'备料范围内|按批(?:次)?计算', '', scope)
    # Disambiguate references to the comparison operand or unit without
    # editing the question used for the actual roles and slot coverage.
    scope = re.sub(r'按行数(?:来)?算(?=是|有|[?。 ,]|$)', '按行数', scope)
    scope = re.sub(r'\bchange to the bom\b', 'bom revision', scope)
    scope = re.sub(r'项目(?=留的备料归档|从头到现在|下现有归档)', '本单', scope)
    scope = re.sub(r'\b(?:the )?one before it\b', 'the prior one', scope)
    scope = re.sub(r'\bcompared (?:with|to) (?:just )?before it\b', 'comparison', scope)
    if BOM.search(q):
        scope = re.sub(r'项目明细(?=待复核|待复查|要复核|需复核)', '备料明细', scope)
    scope = re.sub(r'\bpart numbers (?=failed to load because their master records)', 'parts ', scope)
    scope = re.sub(r'(?:备料清单|备料单)交给采购了(?=[,。])', '采购手上', scope)
    # An active-row total already excludes voided rows. Preserve the
    # full question when deciding which single read it describes.
    if re.search(r'有效|作废|valid|voided|active', q):
        scope = re.sub(r'^(?:按最新状态统计|按有效行统计)[, ]|(?:剔掉|剔除|去掉)作废的', '有效', scope)
        scope = re.sub(r'\bexcluding voided (?:lines|rows)\b', 'active rows', scope)
    scope = re.sub(r'\btheir (?=(?:part|component) master records?\b)', 'the ', scope)
    if ARCHIVE.search(q) or re.search(r'档案|入档', q):
        scope = re.sub(r'按批(?:次)?统计', '按批数', scope)
        scope = re.sub(r'前一(?=[张批份次版])', '上一', scope)
        scope = re.sub(r'入档(?=的?(?:批次|记录|快照))', '归档', scope)
        scope = re.sub(r'只要(?=合计数字|合计数|总批数|批次数)', '', scope)
    if LIVE.search(q) or re.search(r'\blive\b.*\brefresh\b', q):
        scope = re.sub(r'\b(?:from )?(?:just )?before (?:and|to) (?:just )?after\b', 'comparison', scope)
        scope = re.sub(r'\bdifferent from what was on it before(?=[.?! ]*$)', 'different', scope)
        scope = re.sub(r'^i missed the (?=(?:last |latest )?(?:refresh|sync)\b)', '', scope)
    # Treat a negated registration as a state only in a lookup failure.
    # The original request still has to supply all of the read's roles.
    if re.search(r'取数|取到数|读取失败|拉取失败|取不到', q):
        scope = re.sub(r'(?<=没有)建档|(?<=尚未)建档', '主档', scope)
    if not _can_reconsider(scope):
        return None
    return agreement_candidate(q, lexicon) or complete_read(q, lexicon)


def state_read(question, lexicon):
    """A provider may confirm one complete state query after both local votes."""
    if not lexicon:
        return None
    q = normalise_read(question)
    if out_of_scope(q) or not _can_reconsider(q):
        return None
    from qian_evidence import conversational_read, unknown_argument
    label = conversational_read(q, lexicon, extended=True)
    if label and readings(q) <= {label} and not unknown_argument(q, label, lexicon):
        return label
    return None


def _can_reconsider(q):
    # In a one-topic status question the pronoun can refer to the team.
    # Keep the original question for all evidence and classifier checks.
    scope = q
    if (WAREHOUSE.search(q) or PURCHASE_TOPIC.search(q)) and not re.search(r'项目|单子|工单|project|job', q):
        scope = re.sub(r'他们(?=的?(?:那一步|已完成|还没|答复))|\btheir (?=part\b)', '', scope)
    scope = re.sub(r'(?:^|(?<=[,。 ]))项目下(?=现有)|(?<=这)项目(?=[里眼])|(?<=本)项目(?=尚)', '', scope)
    scope = re.sub(r'项目(?=例会|周报|早会)', '', scope)
    scope = re.sub(r'(?:当前|这个|本|这)项目(?=在用的?备料|在库房|所有已归档|里采购)', '当前项目的', scope)
    modifiers = re.sub(r'\bjust the (?=(?:number|valid rows)\b)|只要(?=数字)', '', q)
    # Check all vetoes. Disambiguate only bounded phrases whose meaning
    # is established by the adjacent words. No general exception for
    # "before", archive/confirm verbs, or text following the first read.
    modifiers = re.sub(r'目前(?=一共)', '现在', modifiers)
    actions = re.sub(r'移交到(?=哪(?:里|儿|个|一步)|什么程度)', '移交进度到', q)
    unsupported = q
    modifiers = re.sub(r'作废的别算|不算作废的|作废的先?撇开', '有效的', modifiers)
    modifiers = re.sub(r'按(?:当前)?(?:生效|有效)的明细算|按行算(?=[, ])', '按行数', modifiers)
    # Bind the possessive to the parts themselves. An intervening phrase
    # could instead name a team, line or project.
    scope = re.sub(r"\b((?:parts|components) (?:(?:that |which )?failed (?:to load|the catalog lookup)|"
                   r"we (?:couldn't|could not) (?:pull|retrieve|fetch) data for) because )"
                   r'their (?=(?:master|catalog) (?:records?|entries)\b)', r'\1the ', scope)
    if LIVE.search(q) or ARCHIVE.search(q):
        unsupported = re.sub(r'增减(?:和|或|及)修改(?=[?。 ]|$)', '增减和改动', q)
    if WAREHOUSE.search(q):
        scope = re.sub(r'\btheir (?=end of the work\b)', 'its ', scope)
    if PURCHASE_TOPIC.search(q):
        scope = re.sub(r'(?<=收到)他们的(?=回复|答复|反馈)', '', scope)
        modifiers = re.sub(r'\b(?:waiting for|left for) (?:procurement|purchasing) to close out\b',
                           'unfinished purchases', modifiers)
        modifiers = re.sub(r'\bfirst (?=reply\b)', '', modifiers)
    modifiers = re.sub(r'只要(?=批数|行数|总数)|按(?:现在|当前)?(?:生效|有效)的?行?来?算', '', modifiers)
    if BOM.search(q):
        modifiers = re.sub(r'\bshould (?=go through another (?:review|check))', 'need to ', modifiers)
        modifiers = re.sub(r'再查(?=一遍)|(?<=被标出来要)再看', '复查', modifiers)
        modifiers = re.sub(r'(?<!物料)库里(?=根本没登记|没这条记录)', '物料库里', modifiers)
    if LIVE.search(q):
        modifiers = re.sub(r'\bbefore and after\b|\b(?:just )?before (?:the )?(?:live )?refresh\b',
                           'refresh comparison', modifiers)
    else:
        modifiers = re.sub(r'^(?:quick check )?before (?:my |the |our |we )?'
                           r'(?:shift ends|call|meeting|review|start the review)[,.] ', '', modifiers)
    if ARCHIVE.search(q):
        if re.search(r'(?:最新|最近)(?:的)?(?:那|一)?批', q) and DIFF.search(q):
            unsupported = unsupported.replace('前一批', '上一批')
        modifiers = re.sub(r'归档库里|档案库里', '归档里', modifiers)
        actions = re.sub(r'有(几|多少)批快照存进档案了(?=[?。 ]*$)', r'有\1批快照已存档', actions)
        actions = re.sub(r'\btaken an archive snapshot of\b', 'saved a snapshot of', actions)
        scope = re.sub(r'^从项目开始算起(?=[, ])', '从开始算起', scope)
        modifiers = re.sub(r'(?<=多少批次)批量|(?<=几次)批量', '', modifiers)
        modifiers = re.sub(r'\bacross the (?:two (?:newest|latest|most recent)|(?:last|latest) two) '
                           r'(?:batches|snapshots|saves|archived copies)\b',
                           'between snapshots', modifiers)
    return not (ACTION.search(actions) or scoped_vote('read', q) == 'clarify' or named_project(scope)
                or restricted_review(q) or QUALIFIER.search(modifiers) or OUT_OF_SCOPE.search(modifiers)
                or UNSUPPORTED.search(unsupported))


def _read_intent(q, semantic):
    if PENDING_CHECK.fullmatch(q):
        return 'unfinished_purchases'
    # "点一下" can mean click. Only a closed count of batches within
    # a collection can use that verb without naming a control or action.
    if ARCHIVE_TALLY.fullmatch(q):
        return 'archive_batches'
    q = read_phrasing(q)
    # There is no prior turn in the question-only gateway. Never let
    # the model guess the subject of a reference to a previous answer.
    if re.search(r'(?:刚才|刚刚|之前|上面|上次|前面).{0,8}(?:那个数|那项|那条|那件事|说的数|那几个)|'
                 r'\b(?:that|the) (?:count|number|figure|one) (?:again|you (?:gave|mentioned|said))\b', q):
        return 'clarify'
    if BOM.search(q) or LIVE.search(q):
        # Limit the grammatical rewrite to a negated catalog entry.
        q = re.sub(r'(?:还)?(?:没|未)(?:有)?在(?:零件|物料|部件|子件)库(?:里)?建档', '未建档', q)
        if missing_record(q) and re.search(r'档案|建档|记录|主档|主数据|条目|资料', q):
            q = re.sub(r'(?:在|到)库里', '在物料库里', q)
            q = re.sub(r'(?<!物料)库里(?=(?:还)?(?:没|未)(?:有)?建档)', '物料库里', q)
    if WAREHOUSE.search(q):
        # A completion mark provides no evidence of quantities on hand,
        # even when a question mentions the warehouse or assembly step.
        if re.search(r'够|能装几|能装多少|能做几|能做多少|能撑|足不足|充足|'
                     r'\b(?:last us|cover (?:the|our|this)|how many can we (?:make|assemble))\b', q):
            return 'clarify'
        q = re.sub(r'有没有把(?:眼前|当前|这批)?(?:这些|全部|所有)?行都?标成完成(?=了?[吗么?。]*$)', '是否已完成', q)
    if '点一下' in q and ARCHIVE.search(q):
        return 'clarify'
    if named_project(q) or ACTION.search(q) or QUALIFIER.search(q) or restricted_review(q):
        return 'clarify'
    q = active_count_scope(q)
    if BOM.search(q) and missing_record(q):
        q = re.sub(r'(?:零件|(?:零件|物料)?资料)库里', '物料库里', q)
    if re.search(r'(?:回复|回应|答复|采购|完成).{0,6}(?:和|及|并且|同时|还有).{0,10}(?:没|未|已|无|待)(?:收到)?(?:回复|回应|答复|完成)', q):
        return 'clarify'
    if OUT_OF_SCOPE.search(q) or scoped_vote('read', q) == 'clarify':
        return 'clarify'
    # A previous batch is ambiguous unless the archive or refresh source
    # was explicitly named. A comparison needs exactly one source.
    archive, live = ARCHIVE.search(q), LIVE.search(q)
    if archive and live:
        return 'clarify'
    if not archive and not live and not BOM.search(q) and HISTORY.search(q):
        return 'clarify'
    if UNSUPPORTED.search(q) and not (archive and not UNSUPPORTED.search(re.sub('前一批|上批', '', q))):
        return 'clarify'
    if BUYER_PREAMBLE.match(q) and (archive or HANDOFF.search(q)):
        q = BUYER_PREAMBLE.sub('', q, count=1)
        if (REPLY.search(q) or COMPLETION.search(q)
                or archive and not re.search(r'几批|批数|批次|几次|多少批', q)):
            return 'clarify'
    if PURCHASE_TOPIC.search(q) and (WAREHOUSE.search(q) or REPLY.search(q) and COMPLETION.search(q)
                                     or re.search(r'按供应商|供应商分|分组|交货|按部门|数量.{0,5}汇总', q)):
        return 'clarify'
    topics = readings(q)
    if WAREHOUSE.search(q) and HANDOFF.search(q) and re.search(r'还有|以及|同时|另外|顺便|也要|\band\b', q):
        return 'clarify'
    if (PURCHASE_TOPIC.search(q) or BUYER.search(q)) and not WAREHOUSE.search(q):
        # The board has no vendor argument. A reply from the purchasing
        # function is supported, a reply from an arbitrary name is not.
        if re.search(r'\bfrom (?!(?:(?:our|the) )?(?:buyers?|procurement|purchasing|this project|this job)\b)\w+', q):
            return 'clarify'
        if COMPLETION.search(q) and not NEGATIVE.search(q) and not topics and not (
                semantic and re.search(r'\bstill (?:have|need) to\b', q)):
            return 'clarify'
    if ((PENDING.search(q) and (HANDOFF.search(q) or WAREHOUSE.search(q))) or
            (PURCHASE_TOPIC.search(re.sub(r'物料(?:清单|库|主档|主数据|档案)', '', q))
             and (archive or live or HANDOFF.search(q))) or
            (BOM.search(q) and missing_record(q) and REVIEW.search(q))):
        return 'clarify'
    if len(topics) > 1:
        return 'clarify'
    if not topics:
        if ROWS.search(q) and re.search(r'空着|空的|空白|没填|\b(?:empty|blank)\b', q) and not (
                REPLY.search(q) or COMPLETION.search(q) or WAREHOUSE.search(q)):
            return 'clarify'
        # If a comparison has no source, even a confident model vote
        # cannot tell which snapshot pair the user intended.
        if DIFF.search(q) and not (archive or live or BOM.search(q)):
            return 'clarify'
        if re.search(r'采购异常|\b(?:purchasing|procurement) exceptions?\b', q):
            return 'clarify'
        # A reference to the board alone gives no basis for choosing a
        # query. Keep genuinely indirect questions about a named subject.
        if ROWS.search(q) and not (
                ACTIVE.search(q) or COUNT.search(q) or PENDING.search(q)
                or PURCHASE_TOPIC.search(q) or WAREHOUSE.search(q) or BOM.search(q)
                or live or archive or HANDOFF.search(q)
                or any(pattern.search(q) for pattern in PARAPHRASES.values())
                or re.search(r'确认|部门|派到|轮到|环节|归谁|哪个组|\b(?:approvals?|decisions?|handover|departments?|parts?|team)\b', q)):
            return 'clarify'
        # A model is useful for an indirect question about a known subject.
        # A free-form request with no board subject cannot name a supported read.
        if not (archive or live or PURCHASE_TOPIC.search(q) or WAREHOUSE.search(q)
                or BOM.search(q) or ROWS.search(q) or PENDING.search(q)
                or re.search(r'确认|环节|派到|部门|轮到|\b(?:decision|handover|buyer|parts?)s?\b', q)
                or semantic and re.search(r'拍板|待定|经办|留底|档案|\b(?:departments?|handoffs?|archives?)\b', q)):
            return 'clarify'
        return None
    intent = topics.pop()
    # A reply can be missing, declined, or just late. Delegate indirect
    # descriptions to the short purchase classifier with its vote checks.
    if intent == 'unanswered_purchases':
        if REPLY_EN.fullmatch(q) or REPLY_READ_EN.fullmatch(q):
            return intent
        if not (NO_ANSWER.search(q) or PARAPHRASES['no_reply'].search(q)):
            return None
        if re.search(r'[\u4e00-\u9fff]', q) and REPLY_WORDS.sub('', q):
            return 'clarify'
    return intent
