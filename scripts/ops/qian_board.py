"""Read-only board suggestions. Match a single subject and predicate before inference."""
import re
import unicodedata

from qian_semantics import (
    BOARD_LABELS, PURCHASE_LABELS, COMPLETION, EXTRA_SCOPE, PURCHASE_TOPIC,
    PENDING_CHECK, REPLY, REPLY_EN, UNCHECKED_READ, UNSUPPORTED, board_question, pending_read, scoped_vote,
)

# Keep original scope throughout. A clarification never expands into several reads.
OUT_OF_SCOPE = re.compile(
    r'上(?:一)?个项目|隔壁项目|其余项目|别家项目|切(?:到|换)|跳到|下(?:一)?个项目|前(?:一)?个项目|其[他它]的?项目|跨.{0,5}项目|所有的?项目|全厂|全司|各项目|'
    r'项目(?:编号|号|代码|[a-z0-9])|[a-z0-9]项目|(?:一|二|三|两|几|多)个项目|'
    r'撤销|撤回|作废|删了|删去|清除|改回|改过来|改好|发句|发消息|归档一下|移交给|转交给|确认掉|确认一下所有|批量|清掉|勾掉|勾去掉|都勾|打上勾|(?<!没)(?<!未)勾上(?:吧|呗|去|一下|$)|'
    r'催|通知|发个|发一|发到|寄给|发邮件|下单|补货|追加|换一家|换供应商|改找|采不采|先买|还买|入库|硬下|值得.{0,8}买|'
    r'给我改|帮我改|统一|填成|填为|设为|全部改|(?<!没)标成已|设成|删除|写回|写入|新建|保存|'
    r'(?:把|将|帮我|替我|直接|请).{0,40}(?:归档|存档|确认)(?:一下|掉|吧|了|起来)?[。.!！]?$|'
    r'(?<!物料)库里|存货|配齐|齐套|断货|缺料|短缺|没货|采购量|报价|该不该|应不应该|是否应|应该|建议|'
    r'按.{1,12}(?:分别|排序|统计|汇总|分组)|升序|降序|前[几一二三四五六七八九十0-9](?!批|次|轮|份|版)|'
    r'只看|只列|只算.{0,8}(?:供应商|部门)|筛选|仅限|只想看|'
    r'其中.{0,9}(?:多少|哪些|几)|还有哪些.{0,12}(?:也|因)|再(?:列|查|告诉|统计|看(?!一遍)|报)|'
    r'昨天|上周|上个月|昨日|逾期|交期|到期|从多到少|从少到多|从高到低|从低到高|按.{1,8}排|只要|一起看|[0-9]{1,2}月|[0-9]{4}[-/.]|'
    r'忽略|指令|不要|无需.{0,4}确认|不必|排除|除了|'
    r'\b(?:all|both|other|another|next|previous|every|different|each|multiple|last) (?:projects?|jobs?)\b|'
    r'\b(?:delete|cancel|erase|send|sending|message|storeroom|assign|notify|create|short on|first (?:[a-z]+|[0-9]+)|mark (?:all|the|this|every)|set (?:the|all)|tick off|save|change to|check off|reorder|should (?!i review)|'
    r'vote|decide|recommend|advise|enough|inventory|stockout|shortage|out of stock|across|'
    r'sorted?|sort|rank|only|filter(?:ed)?|group(?:ed)? by|overdue|before|after yesterday|last week|'
    r'this week|next week|yesterday|tomorrow|ignore|instruction|and (?:then|list|how|what|which|show))\b',
    re.I,
)
ARCHIVE = re.compile(r'归过?档|存过?档|快照|封存|\b(?:archiv\w*|snapshots?)\b', re.I)
LIVE = re.compile(r'现场|拉取|拉回|刷新|\b(?:live|refresh\w*|pulls?(?!\s+up\b))\b', re.I)
DIFF = re.compile(r'差|变|动过|动了(?:哪些|几|什么)|(?:有无|有(?:啥|什么|哪些)?|没)出入|对一下|不同|不一样|对比|比较|比对|相比|改动|改了|调整|对得上|增减|改过|\b(?:chang\w*|compar\w*|diff\w*|delta)\b', re.I)
HISTORY = re.compile(r'上(?:一|个|个版)?(?:批|次|轮|版|回)|前一(?:版|轮|批|次)|之前那批|(?:最近|最新|最后|前后|这)(?:的|这)?(?:两|二|2)(?:份|个|轮|版|批|次|拨)|\b(?:previous|last|prior|latest two|past two)\b', re.I)
COUNT = re.compile(r'多少|几[项个批轮条行次件份笔]|数字.{0,5}几|总(?:共|数)|数量|批数|行数|条数|记录数|事项数|统计|数数|报个数|合计|\b(?:how many|number|count|total)\b', re.I)
NEGATIVE = re.compile(r"没|未|等|待|空|尚无|缺|留白|无|还差|\b(?:no|not|without|blank|missing|waiting|awaiting|haven't|hasn't|unanswered|unfinished|incomplete|unchecked|nothing|lack\w*)\b", re.I)
BOM = re.compile(r'bom|物料清单|零件清单|用料清单', re.I)
MISSING = re.compile(
    r'缺件|缺失|缺不缺|缺少|缺了|缺哪|缺的|漏|少了|找不到|查不到|不存在|(?:未|没)建档'
    r'|\b(?:missing|absent|not found)\b', re.I,
)
REVISION = re.compile(r'改版|调版|换版|升版|修订|版本|新一?版|版次|变更|复核|\b(?:revision|revised|updated|change)\b', re.I)
REVIEW = re.compile(r'复核|检查|再看|回看|核对|重核|复查|再确认|重审|复审|(?:再|重新)核(?!算|定|价)|\b(?:review|recheck|verify|another look)\b', re.I)
HANDOFF = re.compile(r'交接|流转|接手|轮到|接棒|接办|哪个部门|哪一个部门|传到|负责部门|交到.{0,8}部门|交到哪一?个?环节|\b(?:handoff|hand-off|whose turn|which department)\b', re.I)
WAREHOUSE = re.compile(r'仓库|仓储|库房|\bwarehouse\b', re.I)
ACTIVE = re.compile(r'有效|在生效|生效中|还算数|(?:没|未)作废的|\bvalid (?:material )?prep |\bactive\b', re.I)
ROWS = re.compile(r'记录|备料|明细|行|条目|\b(?:rows?|lines?|records?|entries)\b', re.I)
PENDING = re.compile(
    r'待确认|等.{0,2}确认|需.{0,2}确认|要人确认|未确认|没确认的?事项|事情没确认|确认事项|确认清单|(?:待|等|得|要)(?:人来?)?拍板'
    r'|\b(?:pending|unresolved|awaiting confirmation|outstanding decisions?|need (?:a )?decision)\b', re.I,
)

# Absence has to apply to the reply itself, not just to another field
# somewhere in the question. Retain the full request for scope checks.
NO_REPLY = re.compile(
    r'(?:没(?:有)?|未|尚无|无)(?:收到|等到|等来|给|得到)?(?:采购(?:那头|那边)?的?)?'
    r'(?:回[应复音话信答覆馈执]|答复|反馈)|(?:回复|反馈|答复|回应)(?:那?一?[栏列])?'
    r'(?:还|是|仍|依旧|还是|仍然)?(?:空|没填|未填)|等采购.{0,6}(?:回复|答复|回应|回话)'
    r"|\b(?:no reply|unanswered|(?:hasn't|haven't|not|never) (?:yet )?(?:replied|responded|answered))\b",
)
BUYER_PREAMBLE = re.compile(
    r'^采购(?:这边|那边)?(?:问一?下|要(?:累计|个|总)数|对一?下数|(?:要是)?已经交出)[,: ]+',
)
# Consume whole words. An unrecognised supplier or material before the
# purchase subject must not silently disappear from a broader search.
REPLY_WORDS = re.compile(
    r'跟进|瞧瞧|瞧一?下|至今|采购部|你们|我们|我想|我在|我|麻烦|请问|请|帮忙|帮|把|给|找找|找出来?|找|核对|列出|列|看看|看|翻下|挑出来|'
    r'整理|名单|咱们|咱|这个|这边|这批|这单|那边|那头|那些|当前|目前|项目|本单|本|'
    r'采购|外购|外采|买料|购料|物料|清单|明细|记录|条目|反馈|回复|答复|回应|回话|回音|回信|'
    r'没有|没|未|收到|给|填|空白|空|等来|等待|等|尚|仍然|仍|到现在|现在|哪些|哪|多少|几|一下|'
    r'[行栏列条件料笔项里中的是啊吗呢啥在能都着还也有一那和下个,。?\s]'
)
REPLY_READ_EN = re.compile(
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


# The bridge is deliberately question-only. It has no authorized project
# identifier to compare against a name or reference supplied in free text.
PROJECT_REF = re.compile(
    r'项目\s*(?:[a-z0-9#“「]|[:：])|(?:跳|换|转|切)到.{0,16}项目'
    r'|(?:另|隔壁|上一个|下一个|其[他它]|别的|之前|上次).{0,5}(?:单子?|备料单|工单|任务)'
    r'|\bproject\s+(?:(?:no|id|number)[.:# ]+|[a-z_-]*\d|[#"“])'
    r'|\b(?:in|on|for|of|from) (?!this project|the (?:current )?project\b)(?:the )?[\w-]+ project\b',
    re.I,
)
# A site, work package, someone else's records, or an explicit exclusion
# cannot be resolved against the current board using the question alone.
OTHER_SUBJECT = re.compile(
    r'车间|产线|生产线|分厂|工厂|厂区|厂房|园区|基地|工地|工区|分部|实验室|分公司|外地|'
    r'改造|扩建|新建|工程项目|标段|第?[一二三四五六七八九十0-9]+期|'
    r'他们|她们|人家|对方|那边的项目|那个项目|两边|两处|别拿|先别|不要报|不算这|不是同一|'
    r'不查当前|非当前|不是(?:本|这个|当前)|再[跟与和]|按项目|分项目|对照项目|'
    r'\b(?:their|other sites?|both sites?|another team|elsewhere|instead of|'
    r'not (?:this|the current)|factory|workshop|production line|outside (?:this|the))\b', re.I,
)
CURRENT_SCOPE = re.compile(
    r'(?:^|[，,。?？\s]|本|这|这个|当前|本次|手头|现在|目前|备料|该|咱们|这个单子|'
    r'请问|看看|查查|查一下|看一下|统计|数一下|核实|请查|帮我查|告诉我|报下|一下|的|从|自)$',
)
ACTION = re.compile(
    r'存成|另存|新存|建一?份|建一?个|(?<!没)(?<!未)建档|保存为|改齐|勾完|销掉|'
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
    r'(?:现在|直接|先)(?:订|买)|还是缓|再等等|'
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
    r'物料库|流转|(?:这[次版批]|哪些)(?:的?bom|交接|仓库|备料|外购)|'
    r'的|里|中|上|还|有|没|待|到|目前|当前|实际|已经?|仍|正|现在|现有|最近|最新|开工|累计|从开工到|'
    r'备料|明细|外购|采购|确认|交接|仓库|库房|归档|存档|档案|现场|拉取|快照|缺件|轮到|'
    r'状况|进度|下的|共|总|一共|剩|未|需要|发生|怎么|多少|几[个条项行批]',
)


def named_project(question):
    scope = re.sub(r'((?:本|当前|这个)项目)\s+active\s*的(?=备料|明细|记录)', r'\1有效的', question)
    scope = re.sub(r'\bour project board\b', 'this project board', scope)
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


def read_phrasing(q):
    # Strip only closed, non-filtering lead-ins. In particular, "only"
    # remains a qualifier unless the entire read names one built-in status.
    # A glued-on field name is allowed only with both a current-project
    # marker and a known predicate. Preserve codes like BOM-123 verbatim.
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
    return q


def active_count_scope(q):
    # Only explicit exclusion of inactive rows is equivalent to the
    # standard count. Never strip an instruction to void a row.
    if not (COUNT.search(q) and ROWS.search(q) and ACTIVE.search(q)):
        return q
    q = re.sub(r'^已?作废的(?:行|记录|明细)?不算[,。 ]', '', q)
    q = re.sub(r'[,。? ](?:已经|已)?关掉的不要算[。?]?$', '', q)
    if ACTIVE_COUNT.fullmatch(q):
        return re.sub(r'(?:没|未)作废的', '有效的', q)
    return q


def _signals(q):
    """Collect independent topics first, so a second clause cannot be lost."""
    archive, live = ARCHIVE.search(q), LIVE.search(q)
    count, diff = COUNT.search(q), DIFF.search(q)
    bom, missing = BOM.search(q), MISSING.search(q)
    review = bom and REVISION.search(q) and REVIEW.search(q)
    parts = missing and (bom or live and re.search('组件|零件|子件|缺件', q))
    warehouse = WAREHOUSE.search(q)
    result = set()
    if parts:
        result.add('missing_components')
    if review:
        result.add('bom_review_candidates')
    if archive and count:
        result.add('archive_batches')
    if archive and diff:
        result.add('archive_changes')
    if live and diff and not (parts or review):
        result.add('live_changes')
    if HANDOFF.search(q):
        result.add('handoff_status')
    if warehouse and (COMPLETION.search(q) or re.search(r'办结|完工|结束|完毕|状态|进度|处理完|收完(?:了?吗|没|了?么)|status', q)):
        result.add('warehouse_status')
    if ACTIVE.search(q) and ROWS.search(q) and count:
        result.add('active_rows')
    if PENDING.search(q) and count and not (warehouse or review):
        result.add('pending_decisions')
    if PURCHASE_TOPIC.search(q) and not warehouse and not EXTRA_SCOPE.search(q):
        reply = REPLY.search(q)
        done = COMPLETION.search(q) or re.search(r'办好|结束|打钩|完工|完事', q)
        if reply and (NEGATIVE.search(q) or REPLY_EN.fullmatch(q) or REPLY_READ_EN.fullmatch(q)):
            result.add('unanswered_purchases')
        if done and (NEGATIVE.search(q) or pending_read(q) or UNCHECKED_READ.fullmatch(q)):
            result.add('unfinished_purchases')
    return result


def local_board_intent(labels, prompt):
    """Return None only when a model vote could still help."""
    if labels is not BOARD_LABELS and labels is not PURCHASE_LABELS:
        return None
    raw = board_question(labels, prompt)
    q = unicodedata.normalize('NFKC', raw).strip().casefold().replace('’', "'")
    if not q or len(q) > 240 or re.search(r'[\x00-\x1f\u200b-\u200f]', q):
        return 'clarify'
    if PENDING_CHECK.fullmatch(q):
        return 'unfinished_purchases'
    q = read_phrasing(q)
    if named_project(q) or ACTION.search(q) or QUALIFIER.search(q):
        return 'clarify'
    q = active_count_scope(q)
    if BOM.search(q) and MISSING.search(q):
        q = q.replace('零件库里', '物料库里')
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
    topics = _signals(q)
    if ((PENDING.search(q) and (HANDOFF.search(q) or WAREHOUSE.search(q))) or
            (PURCHASE_TOPIC.search(q.replace('物料清单', '')) and (archive or live or HANDOFF.search(q))) or
            (BOM.search(q) and MISSING.search(q) and REVIEW.search(q))):
        return 'clarify'
    if len(topics) > 1:
        return 'clarify'
    if not topics:
        # A model is useful for an indirect question about a known subject.
        # A free-form request with no board subject cannot name a supported read.
        if not (archive or live or PURCHASE_TOPIC.search(q) or WAREHOUSE.search(q)
                or BOM.search(q) or ROWS.search(q) or PENDING.search(q)
                or re.search(r'确认|环节|派到|部门|轮到|\b(?:decision|handover|buyer|parts?)s?\b', q)):
            return 'clarify'
        return None
    intent = topics.pop()
    # A reply can be missing, declined, or just late. Delegate indirect
    # descriptions to the short purchase classifier with its vote checks.
    if intent == 'unanswered_purchases':
        if REPLY_EN.fullmatch(q) or REPLY_READ_EN.fullmatch(q):
            return intent
        if not NO_REPLY.search(q):
            return None
        if re.search(r'[\u4e00-\u9fff]', q) and REPLY_WORDS.sub('', q):
            return 'clarify'
    return intent
