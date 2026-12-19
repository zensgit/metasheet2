"""Final, question-only veto on a suggested board read.

The caller has already applied the board's scope and action checks. A high
similarity or a model vote cannot supply a missing subject or predicate.
Require the *whole* question to stay within one read's vocabulary too. In
particular, do not erase an unfamiliar name between two matching phrases.
"""
import re
import unicodedata

import qian_concepts as c
from qian_concepts import term


def _either(*patterns):
    return re.compile('|'.join(p.pattern for p in patterns), re.I)


# Closed vocabulary for the parts of a question that carry no additional
# parameters. Keep project references whole and do not consume arbitrary
# text between words (several of the broader concept patterns allow that).
_FRAME = term(
    r'[ ,.?!。、]|小千|请问|(?:请|麻烦你?|帮我|给我)(?=看|问|查|瞧|瞅|说|报|列|数|核|算|统计|告诉|给|帮我)|'
    r'告诉我|能不能|能否|可以|想知道|想看|想了解|'
    r'这(?:个|份|张)?(?:项目|单子?|备料单|看板)|(?:本|当前|该)项目|当前|目前|现在|眼下|这会儿|'
    r'这次|这回|这边|那边|这头|那头|这块|那块|这份|这里|里头|上面|里面|到现在|到目前为止|'
    r'究竟|到底|具体|仍然|一直|一共|共计|总共|咱们|我们|'
    r'(?:看|查|核对|瞧|瞅|报|问|说)一?下|看看|查查|瞧瞧|瞅瞅|说说|看一?眼|就看|'
    r'备料(?:单|表|清单)?|看板|清单|(?:这|那)一?[栏列格]|'
    r'[我你咱呢呀啊吗么吧啦了的是着有还仍也都在上中里从到个这那]',
    r"(?:this|the current|our) (?:job|project)(?:'s)?|qian|please|i(?:'d)?|we|you|us|me|our|could|can|would|like|want|to|know|see|tell|"
    r"check|look at|report|give|what(?:'s)?|is|are|was|were|do|does|did|has|have|had|been|"
    r"remain|remains|be|it|there|here|they|the|an?|any|all|this|these|those|that|still|now|"
    r"currently|right now|so far|yet|for|of|on|in|with|at|from|about|by|where|"
    r"current|board|(?:material |stock )?prep(?:aration)?(?: sheet| list| table)?",
)
_COUNT = term(
    r'多少|几[项件行条笔个批次份轮处桩回张版档样]|几多|总共|总计|总量|累计|合计|合起来|'
    r'统计|总数|数字|数目|数量|批次数|[行条件项批份次笔]数|数数|数一?数|数一下|'
    r'(?:报|给|核|对|算)(?:一?下|个)?数(?:字)?|一共几|算一算|算起来|算下来',
    r'how many|(?:running |grand )?total|number|count|tally|how often|rowcount|figure',
)
_LIST = term(
    r'哪些|哪几|哪[些个条项行件]|哪儿|哪里|什么|何|啥|列出(?:来)?|列一?下|列列|找出(?:来)?|显示|名单|列表',
    r'which|list|show|find|bring up|pull up|point out|display|identify',
)
_ROWS = _either(term(r'行数|条数|记录数', r'entries|items?|tasks?'), c.ROWS, re.compile(r'条|项|件|表'))
_ACTIVE = _either(c.ACTIVE, c.PARAPHRASES['active'], term(
    r'在用|生效|仍算|算数|作数|没被作废|没被撤销|仍有效', r'in force|applicable|still apply|still valid',
))
_DECISION = term(
    r'确认(?:台账|账本?|清单)?|定下来|定下|定夺|决定|决策|定案|拍板|点头|定论|未决',
    r'confirm(?:ed|ing)?|unconfirmed|undecided|decision (?:log|ledger)|decisions?|confirmations?|approvals?',
)
_PENDING = term(
    r'待|未|没(?:有)?|尚未|等着?|要|需要|还欠|剩(?:下)?|还挂着|悬着|悬而未决|还差|未决|尚无',
    r'pending|unresolved|outstanding|open|unconfirmed|undecided|unsettled|left|waiting|awaiting|'
    r'not|yet to|need(?:s|ing)?|require(?:s|d)?',
)
_ARCHIVE = term(
    r'归档|归(?:了|过)档|存档|留档|封存|留底|快照|历史版本|存下来的版本|进档|入过档',
    r'archives?|archived|snapshots?|saved (?:copies|versions?|batches)',
)
_BATCH = term(r'已经?|批次?|次|份|版|轮|档案|留存|存(?:了|过)|入了|存有|加起来|拢共',
              r'batches|batch|versions?|copies|saved|kept|on file|stored')
_DIFF = _either(c.PARAPHRASES['difference'], term(
    r'改动|变化|变动|差异|差别|出入|变了|不一样|不同|改过|变更|增删|多出|新增了|有别|动过|'
    r'区别|异同|比较|对比|比对|相比|调整|更改了|哪里改|改了|动了|增减',
    r'alterations?|updates?|added|removed|amendments?|what moved|edits?|revisions?|changes?|changed|'
    r'compared?|different|differences?|deltas?|modified|altered|disagree',
))
_COMPARE = term(
    r'最新|最近|最后|最新的|这[一]?[版批次份]|上[一]?[版批次份]|前一[版批次份]|'
    r'两[版批次份轮张]|前后|之间|相比|比较|跟|和|与|比|刚刷新|刚才?|出来|数据|内容|地方|之[前后]|前|后',
    r'newest|latest|last|previous|two|between|and|versus|since|after|against|data|just|came|through|state',
)
_BOM = _either(c.BOM, term(r'结构清单', r'boms?'))
_REVISION = term(
    r'(?:改|换|升|调)(?:了|过)?版|修订|新一?版|版次|版本变化|版本调整|调整|变更|改动|改了|有改|更新|修过|换新',
    r'revisions?|revised|updated|changes?|changed|new(?: version)?|amended|reissued',
)
_REVIEW = _either(c.REVIEW, term(
    r'再捋一遍|重审|过一遍|校对|复查|重新检查|重验|重看|再过目|重新查验',
    r'reassess|revalidate|reevaluate|another pass|revisit|fresh look|closer look|go back over',
))
_REVIEW_CONTEXT = term(r'之后|以后|后|因(?:为)?|涉及|出来|待|需(?:要)?|应|得|要|候选|一遍|再|重新',
                       r'after|since|following|due|need(?:s|ing)?|require(?:s|d)?|flagged|up|again|candidates?')
_REFERENCE = _either(_BOM, c.LIBRARY)
_PART = _either(c.PART_REFERENCE, term(
    r'缺件|物料|主数据|主档|档案|资料|记录|对应|料件|没建档|未建档',
    r'(?:master |catalog |library )?(?:records?|entries|entry)|catalog|library|registered|referenced|items?',
))
_MISSING = term(
    r'缺件|缺少|缺失|缺档|缺了|缺|漏了|没(?:有)?(?:建档|记录|查到|找到|匹配|对应)|未(?:建档|匹配|找到|识别)|'
    r'查不到|找不到|不存在|没有|无对应|无记录|不在|对不上|匹配不上|空缺|查无此|没查着|未查到',
    r"missing|absent|unmatched|unknown|unregistered|unrecognized|not found|not (?:listed|registered|in)|"
    r"no(?: matching| corresponding)?|without|lack(?:ing)?|(?:cannot|fail(?:ed)? to) (?:find|locate|match)|not on file",
)
_HANDOFF = term(
    r'交接|移交|流转|接手|交到|传到|派到|轮到|接棒|接管|接办|接收|环节|步骤|部门|科室|哪一?组|岗位',
    r'hand[- ]?(?:off|over)|department|team|stage|step|baton|turn',
)
_OWNER = term(
    r'哪(?:一)?(?:个|道|组|边|步|方)?|谁|进度|状态|归谁',
    r"who(?:'s)?|whose|which (?:department|stage|team|step)|status|progress|where|current (?:stage|step)",
)
_WORK = term(
    r'工序|环节|步骤|流程|进度|状态|这道|那道|活儿?|手上|手里|负责|处理|接着|接|管|正|已(?:经)?|'
    r'是否|是不是|有没有|没(?:有)?|完了|算|那一?步|这一?步|好|办|完|卡在|走到|由|落在|停在',
    r"process|steps?|stages?|part|side|work|team|staff|folks|charge|responsible|holding|handling|"
    r"next|up|its|already|how far along",
)
_PROGRESS = _either(c.WAREHOUSE_STATE, term(
    r'完成(?:了)?|干完|做完|忙好|收好尾|收工|收口|办完|完结|办妥|完没完|搞定|(?:办|干|做)利索|收妥|完事|(?:彻底)?弄妥',
    r'done|completed?|all done|wrapped up|finished|over|through|all set|wrapped|complete yet',
))
_PURCHASE = _either(c.BUYER, term(
    r'采购(?:员|部|组|单|项)?|外购件?|外采|购料|买料|采买|请购',
    r'purchases?|purchased|purchasing|procurement|buyers?|buy list|bought[- ]in',
))
_REPLY = term(
    r'答复|回复|答信|反馈|回应|回话|回音|音信|回信|回覆|回讯|答话|消息|回消息|回个话|动静|说法|音讯|'
    r'应答|回过话|(?<=[没未待等])回|(?<=没有)回',
    r'repl(?:y|ied|ies)|responses?|respond(?:ed)?|answers?|answered|unanswered|feedback|word|hear(?:d)? back|'
    r'got(?:ten)? back|get back|hear(?:d)? from|silent',
)
_OPEN = term(
    r'完成|办妥|办好|办完|收尾|收口|收工|结束|结案|完工|打[勾钩]|勾选?|选上|勾上|办结|搞定|处理完|'
    r'结单|关闭|关单|完结|做完|结掉|完事|弄完|办利索|办理中|走完|办完|没结的',
    r'complete(?:d)?|completion|done|finish(?:ed)?|closed|incomplete|unclosed|unfinished|unchecked|unticked|'
    r'checked|ticked|wrap(?:ped)? up|open|closure|in progress',
)
_ABSENT = term(
    r'空(?:白|着)?|未|没(?:有)?|等(?:待|着)?|无|尚未|尚无|待|欠|缺|留白|(?:仍在|还在)(?=办理中)',
    r"not|no|none|nothing|unanswered|without|yet to|haven't|hasn't|isn't|aren't|waiting|awaiting|still have to|"
    r"lack(?:ing)?|missing|blank|empty|outstanding|owed|still open|remain open|incomplete|unclosed|unfinished|unchecked|unticked|still in progress",
)
_PURCHASE_CONTEXT = term(
    r'物料|料件|栏|列|格|状态|标记|框|复选框|还是|收到|得到|给出|见到|等到|等来|任何|至今|一直|'
    r'供应商|供货商|询问|问过|问了一圈|连|笔|条目',
    r'cell|field|box(?:es)?|checkbox(?:es)?|column|marked|as|parts?|components?|team|back|got|received|ever|orders?|through',
)


# First tuple = mandatory evidence. Second tuple = allowed context. Count
# reads cannot gain list semantics just because the question names the topic.
_READS = {
    'active_rows': ((c.ROWS, _ACTIVE, _COUNT), (_ROWS,)),
    'pending_decisions': ((_DECISION, _PENDING, _either(_COUNT, term(r'还有什么事情?', r'are there any'))),
                          (term(r'事项|事情|事儿?|账上|挂着|剩下?|项|件|条', r'get|items?|made|make|to go'),)),
    'archive_batches': ((_ARCHIVE, _COUNT), (_BATCH,)),
    'archive_changes': ((_ARCHIVE, _DIFF), (_COMPARE, _LIST, _BATCH, _ROWS, _COUNT)),
    'live_changes': ((c.LIVE, _DIFF), (_COMPARE, _LIST, _ROWS, _COUNT)),
    'bom_review_candidates': ((_BOM, _REVISION, _REVIEW), (_LIST, _ROWS, _COUNT, _REVIEW_CONTEXT)),
    'missing_components': ((_REFERENCE, _PART, _MISSING), (_LIST, _ROWS, _COUNT, term(
        r'拉取|失败|卡住|系统|提示', r'pull|failed|needed|go through|system|register|when|tried',
    ))),
    'handoff_status': ((_HANDOFF, _OWNER), (_WORK,)),
    'warehouse_status': ((c.WAREHOUSE, _PROGRESS), (_WORK,)),
    'unanswered_purchases': ((_PURCHASE, _REPLY, _ABSENT), (_PURCHASE_CONTEXT, _LIST, _ROWS, _COUNT)),
    'unfinished_purchases': ((_PURCHASE, _OPEN, _ABSENT), (_PURCHASE_CONTEXT, _LIST, _ROWS, _COUNT)),
}


# These verbs also name valid board states. Permit them in questions about
# the state, but not as instructions to make a change. Similarly, negating
# an absent status asks for the *opposite* population.
_IMPERATIVE = re.compile(
    r'(?:^|[.?!,] *)(?:(?:can|could|would) you )?(?:please )?'
    r'(?:complete|review|re-?check|verify|sync|refresh|pull(?! up)|archive(?! (?:count|total|differences?))|change|update|finish)\b',
)
_SECOND_REQUEST = re.compile(r'[?!。] *[^?!。 ]|\band (?:what|when|how|which|show|where|list|count)\b')
_INVERTED = re.compile(
    r'(?:未|没(?:有)?|无)(?:空|留白|未|没|缺)|'
    r"\b(?:not|no|isn't|aren't|without) (?:still )?(?:empty|missing|blank|unanswered|unchecked|"
    r'unticked|unfinished|incomplete|unclosed|open|pending)\b',
)
_STATUS_ASK = term(r'吗|么|没|是否|进度|状态|进展|到哪|完了\?|好了吗', r'status|progress|is|are|has|have|did|how far along')
_REVIEW_ASK = _either(_LIST, _COUNT, term(r'候选|待复核|待复查', r'what|where|candidates?'))


def _covered(q, vocabulary):
    pos = 0
    while pos < len(q):
        matches = (word.match(q, pos) for word in vocabulary)
        end = max((m.end() for m in matches if m), default=pos)
        if end == pos:
            return False
        pos = end
    return True


def candidate_allowed(question: str, intent: str) -> bool:
    """Validate one suggestion, without substituting a different intent."""
    if not isinstance(question, str) or not isinstance(intent, str) or intent not in _READS:
        return False
    q = unicodedata.normalize('NFKC', question).strip().casefold().replace('’', "'")
    required, context = _READS[intent]
    if not 0 < len(q) <= 240 or _SECOND_REQUEST.search(q) or _IMPERATIVE.search(q) or _INVERTED.search(q):
        return False
    if not all(pattern.search(q) for pattern in required):
        return False
    if intent == 'warehouse_status' and not _STATUS_ASK.search(q):
        return False
    if intent == 'bom_review_candidates' and not _REVIEW_ASK.search(q):
        return False
    return _covered(q, (_FRAME, *required, *context))




# Conversational questions can mix a reporting frame with a specific read.
# Give each read its own extra vocabulary. Fully account for the question,
# including any background clause, before a classifier can recover a read.
_DISCOURSE = term(
    r'[、:;!，。？！“”‘’（）()…—]|请提供|提供|给我看|给我|让我|麻烦|劳驾|可否|能|能帮忙|帮忙|'
    r'翻一?下|翻看|看一?看|看下|看板上|显示|查一?查|找找|找一?下|帮忙|拿到|知道|说下|说一说|'
    r'提醒我|想问|想确认|确认一下|想|要|需要|能给|方便|请教|告诉|报下|来个|有无|还有|有没有|'
    r'项目(?=[里的下,。? ]|$)|这项目|这单子|这单|这份|咱这|本次|本单|这一单|眼看|当前|现在|手上|手头|'
    r'核一?下|对一?下|整理|翻|过一?下|核对|记一?下|做个?|看看|照着|统计|要用|了解|听说|'
    r'我来|刚才?|这会|接班|上班|换班|交班|早会|开会|例会|会议|会上|开早会|会前|晨会|'
    r'交接(?:单|本|清册|表|簿|班)|记录本|汇报|资料|报表|同事|领导|师傅|进度|情况|核个数|'
    r'几条|几项|已经|正在|不全|尚|我在填|我在补|来接手|接着跟|有人问|看出来|'
    r'跟采购|替同事|一句话|一个字|料提给|就没|已经回过|待确认事项|'
    r'眼前|仍旧|有的|这单里|那些|哪些|哪几|手里|单子|清册|前面|表上|他们|人家|'
    r'[下干得来给看等说呀啊吧呢吗么哦啦呗要把上啥刚还再没只都个儿那一前后过也了]',
    r"i'm|we're|i've|we've|i'll|i'd|what's|what|how|who|which|where|when|many|got|getting|"
    r"at the moment|right|now|actually|already|so|far|need|needed|just|quick|quickly|"
    r"checking|counting|checking on|looking|reviewing|going|through|running|current|up|out|back|"
    r"please|remind me|bring|read|off|down|what|hand[- ]?over|handoff|shift|"
    r"have got|numbers|if|details|asked|could|get|there|summary|"
    r"meeting|call|notes?|briefing|summary|updates?|report|reporting|tracker|screen|"
    r"before (?:my |the |our |we )?(?:shift ends|call|meeting|review|start the review)|"
    r"my|we|our|i|it|they|their|them|ours|this|your|have|myself|been|need|"
    r"take|another|look|give|now|checking|against|project's|material(?:s)?|preparation|prep|sheet|list",
)
_TALLY_CONTEXT = term(
    r'总计|合计|一共|总共|剩余|剩下|数一?下|数字|个数|报数|现有|共有|到底|多少|一共有|'
    r'作废的别算|不算作废的|不用展开看内容|批量归档|只要数字|只报数字|只要个数|条目|笔|有效|几|条|次|份|行|笔|批|共|总|总数|目前为止',
    r'queue|things?|active|put down|grand|overall|total|number|tally|separate|figure|amount of|size of|count|entries|on record|added up',
)
_BUYING_CONTEXT = term(
    r'跟单|轮到|交班本|对采购|回复单|没人回|回过话|回过|回信|没下文|不是已完成|采购部|采购员|外购件|外购|采购项|采买|物料|料件|料|每一|哪几笔|几样|几条|几项|提给|报给|'
    r'拿来|一眼|明细|单子|清单|那部分|部分|东西|具体|一下|一声|一句话|连个|一个字|至今|'
    r'一直|说过|有过|没人|没能|没有人|无人|没给|未给|给过|过了|之后|以后|得到|收到|等到|'
    r'剩下|还剩|依然|到现在|等待|等着|未结|办|做|搞|处理|进度|业务|事项|清册|出|条目|'
    r'回应|答复|回话|回音|消息|回过话|没回|未回|还在等|还差|出来|开|哪几行|哪几项|哪几条',
    r"purchasing|procurement|buyers?|buying|purchase|orders?|bought[- ]in|parts?|components?|"
    r"tasks?|requests?|team|side|anything|ones?|to do|yet|pending|missing|not yet|still|left|"
    r"they've|hasn't|haven't|without|has yet|had|come|received|there's|yet to|back to|working on",
)
_ENGINEERING_CONTEXT = term(
    r'读|取|档案|录入|主记录|查|完|查一遍|牵扯|查无|拉|取不进来|查不到|少了|重新过目|没法拉|根本|就取不出来|工程|'
    r'物料|零部件|料件|子件|部件|零件|结构|清单|资料|档案|主档|档|物料库|零件库|库里|库中|'
    r'系统|查询|登记|建档|没录过|没登记|未登记|遗漏|存在|里头|出现|因为|导致|造成|所以|拉取|'
    r'取数|这次|才|漏掉|引用|找不到|没法|无法|失败|出来|这张|要|受|影响|牵涉|涉及|'
    r'版本|换了|变过|改过|换掉|新|变了|版|一下|原来|再|重新|回头|过目|检查|再查|核实|确认|'
    r'一遍|一眼|一下|哪几条|哪几项|还得|候选|明细|记录|要再|更新后|有哪些|看一下',
    r"loaded|lookup|during|import|on file|file|database|master|part|records?|missing|failed|cannot|unable|to fetch|pull|material|"
    r"lack of|find|import|parts?|line|lines|items|entries|for|from|after|since|following|by|"
    r"affected|revision|review|check|checking|verification|another|go over|again|require|old|new|"
    r"need|flagged|due|after|in front of|against|version|double[- ]check",
)
_ACTIVITY_CONTEXT = term(
    r'现在|最新|上次|本次|前后|当前|前一|最新一|期|内容|之间|地方|结果|不同|相对|之前|出来|'
    r'这一?|那一?|上回|这回|比起|对照|相比|又|现场表|现场数据|刚才|刷新|一刷|刚刷|'
    r'最新两批|上两批|变了啥|变了什么|看出来|比一下|两次|各处',
    r"feed|compared|with|before|after|refresh|refreshed|live|shop floor|on site|against|across|"
    r"project archive|before and after|looked away|while|review|reloaded|newest|two|last|most recent|previous|most recently|those|versions?|snapshots?|batch|batches|"
    r"just|data|current|change|changes|difference|results?|received|during|coming|into|rundown|differs?",
)
_STAGE_CONTEXT = term(
    r'部门|处于|接收|经办|交到|负责|完成|处理|环节|这关|那关|收尾|收工|这一步|那一步|'
    r'他们|接着|哪一个|哪个|这份|接手|流程|眼下|快好|显示|状态|这边|手里|走完|'
    r'过了|接着办|已经|完了|了没|没有|做到|进行|看板|负责的|这道|关|事儿|接收方',
    r"department|stage|step|part|side|task|team|nearly|operation|process|job|work|"
    r"with|handled|being|passed|along|earlier|their|wrapped|over|responsible|in charge",
)
_EXTRA = {
    'active_rows': _TALLY_CONTEXT, 'pending_decisions': _TALLY_CONTEXT, 'archive_batches': _TALLY_CONTEXT,
    'unanswered_purchases': _BUYING_CONTEXT, 'unfinished_purchases': _BUYING_CONTEXT,
    'bom_review_candidates': _ENGINEERING_CONTEXT, 'missing_components': _ENGINEERING_CONTEXT,
    'live_changes': _ACTIVITY_CONTEXT, 'archive_changes': _ACTIVITY_CONTEXT,
    'handoff_status': _STAGE_CONTEXT, 'warehouse_status': _STAGE_CONTEXT,
}


_TOKEN = re.compile(r"\b[a-z]+(?:'[a-z]+)?\b|[\u4e00-\u9fff]{2}")
_SEMANTIC_FRAME = term(
    r'手续|步骤|状态|大家|拿主意|讨论|进度|关心|结论|发现|被标成|外(?:面|头|边)买|'
    r'带入|拉份|报给班长|报给领导|会上|说起|问下|同一种料|两遍|占两行|一共|算两行|'
    r'调出|查出|点|所|新存了|入档的|到今天为止|存进档|存入档|只要批数|只要行数|只要总数|'
    r'先|去|跟|碰|就|算|替|再|眼|急|接|刚|得|会|按|对|查|问|核|留|说|余下|来着|这次|'
    r'开完会|会前|会上|碰头会|电话|手上|交接|要用|项目例会|开会前|数字|总数|接完|处理完|完全|'
    r'范围|总量|规模|这块|现在|还有|从头|一趟|这趟|的时候|我这边|有些|内容|调出|想看|具体|'
    r'帮忙|请求|事情|问了|告诉我|办的|给个|给我|就算|有人|还等|全都|完全|咱们|这单|'
    r'按现在|按当前|别算在内|别算进去|排除作废|在用|有效的|口径|里的|条目|明细|事情|[时喽哇呀呗啦啥]',
    r"slide|stand-up|in the middle of|design review|workload review|coordination (?:meeting|call)|phone|"
    r"on account of|reconciliation|go over|in front of|site data|on some|pulling|coming through|"
    r"next-to-last|penultimate|external purchase|stopping|preventing|lists|"
    r"how|someone|someone's|everyone|anybody|these|which|any|still|part|currently|hold|owe|"
    r"please|what|remains?|outstanding|remaining|picked|came|through|waiting|work|working|"
    r"about|got|today|way|this|one|list|they|you|show|check|give|see|come|all|its|items?|"
    r"issue|issued|materials?|team|last|after|already|matter|needed|awaiting|chasing|ball|"
    r"department-wise|first reply|build|should go through|saves|frozen copy|sign off on|crew|say",
)


# These fragments are meaningful only within the named read. In particular
# a missing catalog entry and a missing reply have different objects.
_SPOKEN = {
    'active_rows': term(r'手头|数下来|撇开|按行算|生效的明细|还剩',
                        r'actively tracking|live|carrying|in play|material list|leaving|out'),
    'pending_decisions': term(r'待定|拿个?主意|件事|交班本|要填', r'sitting at|queue for|stage|owe'),
    'unanswered_purchases': term(r'指给|找采购|对一?下|报给|没回过|到现在|没给|连|收到他们的|过话',
                                 r'never|first time|requests?|called|got back to'),
    'unfinished_purchases': term(r'采完|画上|画了|画勾|手头|跟进度|这一步|办完',
                                 r'orders?|close out|walk me through'),
    'archive_batches': term(r'从项目开始|算起|存进档案|归档库里|按批统计', r'times|taken'),
    'archive_changes': term(r'翻下|按类型分别|各类变更|增减(?:和|或|及)修改', r'archived copies'),
    'live_changes': term(r'载入|刷新计划|刷新提议|待执行|待复核|增减(?:和|或|及)修改', r'upstream|pulled|fresh|reloading|or|missed|source'),
    'bom_review_candidates': term(r'出新版|版本变了|列为|对象|校对|被标|之前不一样', r'revised list'),
    'missing_components': term(r'搜不着|带出|有号|却没|零件主表|系统里|缺档|主档为空',
                               r"incoming|don't have|during|parts list"),
    'handoff_status': term(r'这条线|程度|转交|接着办|接手部门', r'passing|desk|along|sit'),
    'warehouse_status': term(r'结了|办结|这头|这一环', r'portion|crew|order|end of the work'),
}


# An expression can end inside a longer phrase, e.g. 还有效 ("still
# valid") begins with 还有 ("there are"). Allow overlapping spans, never
# a gap that could contain an unknown qualifier.
def _unrecognised(q, vocabulary, lexicon):
    """Find uncovered spans without dropping a modifier inside a matched read."""
    through = 0
    start = None
    for pos in range(len(q)):
        for pattern in vocabulary:
            word = pattern.match(q, pos)
            if word:
                through = max(through, word.end())
        if lexicon:
            word = _TOKEN.match(q, pos)
            if word and word[0] in lexicon:
                through = max(through, word.end())
        if pos >= through:
            if start is None:
                start = pos
        elif start is not None:
            yield start, pos
            start = None
    if start is not None:
        yield start, len(q)


def _fully_recognised(q, vocabulary, lexicon=None):
    return next(_unrecognised(q, vocabulary, lexicon), None) is None


# A current-board read has no slots for a team, person, named part or
# column filter. Check for an unknown noun in an argument position, even
# if the classifiers and a loose legacy rule all agree on the same label.
def unknown_argument(question, name, lexicon, *, context=()):
    if not lexicon or name not in _CONVERSATION:
        return False
    q = unicodedata.normalize('NFKC', question).casefold().strip().replace('’', "'")
    vocab = (_FRAME, *_CONVERSATION[name], *_READS[name][1], _DISCOURSE, _EXTRA[name], _SEMANTIC_FRAME, _SPOKEN[name], *context)
    for lo, hi in _unrecognised(q, vocab, lexicon):
        gap, left, right = q[lo:hi], q[:lo], q[hi:]
        if re.search(r'[\u4e00-\u9fff]{2,}', gap):
            if context and re.match(r'(?:件|零件|材料|物料|组件|配件|元件|部件)(?:里|中|有|没|未|还|的|[?,。]|$)', right):
                return True
            if ((name == 'missing_components' and left.endswith(('哪些', '哪几种', '哪几类'))
                 and re.fullmatch(r'[。?! ]*', right))
                    or (name == 'handoff_status' and re.match(r'这(?:份|张|单|个)', right))
                    or re.match(r'(?:材料|料|零件|组件|部件)的(?:有效|在用|备料)', right)):
                return True
            if name in ('live_changes', 'archive_changes') and re.match(
                    r'(?:件的(?:明细|记录|条目)|[那这](?:一|几)?[行项条]|用的[这那]?部分)', right):
                return True
            if (name in ('unfinished_purchases', 'unanswered_purchases')
                    and left.endswith(('的', ',')) and re.match(r'还?有(?:哪些|哪几|多少)', right)):
                return True
            if (re.match(r'[那这](?:一|几|些)?[项条件笔行批]的?(?:采购|外购)', right)
                    or re.match(r'(?:的|行|明细|料件|都|有几|有多少|负责|经办|确认|复核|采购|外购|没回)', right)
                    or re.search(r'(?:负责|让|由|限定|等着|属于|仅|只查|有效的|里面的|名为|编号)$', left)):
                return True
        if re.search('[a-z]{2,}', gap) and re.search(
                r'\b(?:for|from|under|with|by|on|in|assigned to|handled by|belonging to) (?:the |our )?$', left):
            return True
    return False


# A subject alone is insufficient. Different readings require different
# predicates, even where several of them share the same framing vocabulary.
_ALTERNATIVES = {
    ('handoff_status', 0): term(r'阶段|转交', r'group|department[- ]wise|passing (?:this |the )?(?:prep )?work'),
    ('handoff_status', 1): term(r'当前的?接收部门|现任部门|什么程度|得怎么样', r'current department|which group|holding the work'),
    ('warehouse_status', 0): term(r'库房', r'stores'),
    ('warehouse_status', 1): term(r'这关过了|收尾|走完|办利索|过完|结了|办结', r'finish|finished|wrapped up|wrap up|sign off'),
    ('unanswered_purchases', 1): term(r'应声|回过话|回消息', r'acknowledg(?:e)?ment'),
    ('unanswered_purchases', 2): term(r'无回音', r'silent|never'),
    ('archive_changes', 0): term(r'入档', r'frozen cop(?:y|ies)'),
    ('active_rows', 1): term(r'生效的?|作废的先?撇开', r'in[- ]use|still live|actively tracking|in play|live prep'),
    ('missing_components', 0): term(r'现场|拉取|取数|零件档案', r'catalog|master data|material master'),
    ('pending_decisions', 0): term(r'决定|待定|拿个?主意', r'yes or no|confirmation queue'),
    ('pending_decisions', 2): term(r'多少项', r'size of'),
    ('unfinished_purchases', 1): term(r'未结|没结|未完|采完', r'close out|open|outstanding|made it through'),
    ('unfinished_purchases', 2): term(r'不是已完成|未结', r'left for|open|outstanding'),
    ('missing_components', 2): term(r'少了|没录过|没登记|没这条记录|查无|没取到|没查到|没对应|没带出|搜不着|还是空的|没这条', r"don't have|lack of|gaps?|failed the catalog lookup"),
    ('pending_decisions', 1): term(r'没定', r'queue for|sitting at|still (?:got|have) to|confirmation queue'),
    ('bom_review_candidates', 1): term(r'版本变了|版本改了|换了版本|换掉了|改物料清单|换了个版|变版', r'reissued'),
    ('bom_review_candidates', 2): term(r'再查|核实|重新过目|重新看|再过一遍眼', r'verification|check again|checking against'),
    ('live_changes', 0): term(r'现场载入', r'pulled fresh data|reloading the (?:current )?source'),
    ('live_changes', 1): term(r'变了啥', r'before and after'),
}
_CONVERSATION = {
    name: tuple(_either(p, _ALTERNATIVES[name, i]) if (name, i) in _ALTERNATIVES else p
                for i, p in enumerate(required))
    for name, (required, _) in _READS.items()
}


# A compositional read still needs a subject, a predicate and an explicit
# question. Use these expressions only with the second encoder. In
# particular, "no data" alone does not imply a missing part master.
_CATALOG = term(
    r'(?:主(?:数据|档案?|记录)|基础档案|零件档案|物料档案|未建档|没建档)',
    r'(?:parts?|components?|material) master|master records?|catalog entr(?:y|ies)',
)
_PART_ASK = term(
    r'哪些|哪几|哪一?个|列出|列一?下|显示|列表|名单',
    r'which|list|show|identify|what (?:parts?|components?)',
)
_RECORD_GAP = term(
    r'没(?:有)?(?:建|录|登记|创建|维护|找到|匹配|查到)|查无|缺少?|查不到|找不到|未建|未录入|没有(?:主|对应)',
    r"missing|not (?:on file|found|registered|in)|absent|no (?:matching )?(?:master|record)|without",
)
_STATE = {
    ('missing_components', 0): _CATALOG,
    ('missing_components', 2): _RECORD_GAP,
    ('pending_decisions', 2): term(r'(?:确认|未决|待定)(?:的|事项|项)?数|计数', r'how many remain'),
    ('archive_batches', 0): term(r'(?:进|入)了档|入档|档案(?=里|中|库)', r'archival batches'),
    ('archive_changes', 0): term(r'(?:存|归|留)的档', r'archival copies'),
    ('archive_changes', 1): term(r'差在|比一?下', r'comparison|compare'),
    ('active_rows', 1): term(r'(?:失效|作废)的?行?(?:就|先)?别算', r'(?:excluding|leaving out) voided (?:lines|rows)'),
    ('active_rows', 2): term(r'计数|总行数', r'line count'),
    ('unanswered_purchases', 1): term(r'吱声|应答', r'gotten back'),
    ('unanswered_purchases', 2): term(r'欠着', r'owes? (?:us )?a (?:reply|response)'),
    ('handoff_status', 1): term(r'(?:承接|接手|接管)(?:这单|这份备料)?的部门', r'which department is the current owner'),
}
_STATE_READS = {
    name: tuple(_either(p, _STATE[name, i]) if (name, i) in _STATE else p
                for i, p in enumerate(required))
    for name, required in _CONVERSATION.items()
}
_READ_FRAME = term(
    r'具体|逐条|逐行|逐个|逐项|来一?份|念给我|看一?眼|麻烦|捋一?下|说一?下|看一?下|'
    r'总共|到底|究竟|拢共|当下|为止|余下|合起来|我想|目前|都有哪些|记着|能看|给我|就好|'
    r'作出|处在|这边|板上|挂着|挨个|全都|明细表',
    r"items?|lines?|entries|order|every|current|currently|yet|still|all|whole|entire|tell|us",
)
_LOOKUP_FRAME = term(
    r'(?:取|读|抓|查|拉)(?:数据|数)|拉取|报错|失败|不成功|没取到|取不(?:到|回|了)|取不回来|'
    r'没取回来|拉不回来|抓不回来|没录上|没建|查无此件|因为|是由|造成|由于|所以|导致|'
    r'卡在|这步|卡住|提示|档案|主记录|主数据|零件|部件|料件|子件|件',
    r'master|records?|load(?:ing)?|failed|because|their|catalog|missing|lookup|retriev(?:al|e|ing)',
)


_STATE_CONFLICT = term(
    r'负责什么|做什么|为什么|什么原因|怎么会|是因为什么|是怎么|什么(?:造成|导致)|'
    r'是.{0,12}还是|(?:没|未|无法|不)(?:取|拉|读|查)到数据.{0,5}(?:所以|导致|造成)|刚才|刚刚',
    r'what (?:caused|does)|why|where is|(?:last|first|few|several|two|three) (?:rows|lines)|'
    r'missing (?:data|fields?|entries|information)|(?:data|fields?|entries) missing',
)


def conversational_read(question: str, lexicon=None, *, extended=False):
    """One typed read, with no unrecognised text or second operation."""
    q = unicodedata.normalize('NFKC', question).casefold().strip().replace('’', "'")
    if (not 0 < len(q) <= 240 or _IMPERATIVE.search(q) or _INVERTED.search(q)
            or re.search(r'[?!]\s*\S|[;；]|\band (?:what|when|how|which|show|where|list|count)\b', q)):
        return None
    # A reporting occasion is not an as-of filter. Only permit a
    # fronted occasion followed by a separate present-tense question.
    if re.search(r'\bbefore\b', q) and not c.LIVE.search(q):
        if not re.match(r'^(?:quick check )?before (?:my |the |our |we )?'
                        r'(?:shift ends|call|meeting|review|start the review)[,.?!] ', q):
            return None
        if re.search(r'\b(?:was|were|had|did|then|earlier|previously|before .+ before)\b', q):
            return None
    if re.search(r'再归档|归档一下|批量归档一下|(?:把|将|都|再|帮我|请)[^。?!]{0,32}'
                 r'(?:确认|归档|存档)(?:一下|掉|吧|了|起来)?[。.! ]*$|'
                 r'只看|只查|只列|只算|只统计|只要(?!(?:数字|批数|行数|总数)(?:[。!?, ]|$))|仅限|仅查|只限|单独|筛选|'
                 r'\b(?:only|except|excluding)\b|\bjust (?!(?:the )?(?:number|valid rows|before|after)\b)', q):
        return None
    matches = []
    if extended and (not lexicon or _STATE_CONFLICT.search(q)):
        return None
    patterns = _STATE_READS if extended else _CONVERSATION
    for name, required in patterns.items():
        context = _READS[name][1]
        if not all(p.search(q) for p in required):
            continue
        if name == 'warehouse_status' and not _STATUS_ASK.search(q):
            continue
        if name == 'bom_review_candidates' and not _REVIEW_ASK.search(q):
            continue
        if name in ('unanswered_purchases', 'unfinished_purchases'):
            if not (_LIST.search(q) or _COUNT.search(q) or re.search(r'明细|清单|名单|\b(?:items?|what (?:materials?|parts?|orders?)|can i see|walk me through)\b', q)):
                continue
            if _OPEN.search(q) and _REPLY.search(q):
                continue
        vocab = (_FRAME, *required, *context, _DISCOURSE, _EXTRA[name])
        if lexicon:
            vocab += (_SEMANTIC_FRAME, _SPOKEN[name])
        if extended:
            vocab += (_READ_FRAME,)
            if name == 'missing_components':
                if not (_CATALOG.search(q) and _RECORD_GAP.search(q) and _PART_ASK.search(q)):
                    continue
                vocab += (_LOOKUP_FRAME,)
        if _fully_recognised(q, vocab, lexicon):
            matches.append(name)
    return matches[0] if len(matches) == 1 else None


# In the agreement path the two encoders supply context. The text still
# has to identify a single supported subject, operation and result shape.
# A report may contain unrecognised words, but never an unknown argument.
_READ_SHAPE = term(
    r'清单|明细|列表|逐条|有哪些|有哪|哪些|哪几|列出|列给|列一?下|挨个|对象|候选|名单|拉一?份|条目|展开|列一遍|这些行|那些行',
    r'which|list|show|what|where|see|every|items?|entries|lines?|parts?|components?|candidates?|rundown|tasks?',
)
_NON_BOARD = term(
    r'(?:采购|工艺|检验|测试|质检|预算|销售|设备)(?:报告|清单|计划|标准|图纸)|合同|责任人|发我|邮箱|发邮件|催一?下|发给|发到|转给|字段|图号|单价|型号|规格|物料编号|零件编号|'
    r'的原因|缺档原因|补录|补建|补齐资料|原因是什么|为什么|为何|什么原因|什么导致|怎么会|是怎么|哪位|姓名|负责什么|做什么|'
    r'谁提出|是因为什么|是什么造成|什么关系|是.{0,14}还是|哪条产线|每批|具体内容|'
    r'档案号|数据字段|缺少资料|今早|昨天|昨晚|上周|这几(?:件|项|笔|个|行)|那几(?:件|项|笔|个|行)|'
    r'(?:师傅|[\u4e00-\u9fff]工|同事|经理|小组)(?:手里|负责|用的|经手|经办)|'
    r'(?:拉|取|查|读)不到数据(?:才|导致|所以)|没取到数据(?:才|导致|所以)|'
    r'只(?:看|算|要(?!一?个?(?:合计数字|合计数|总批数|批次数|总数|行数))|查|列|说)|仅(?:看|查|算|限)|筛选|限定|按.{1,6}分组|前几|再(?:刷|拉)一|重新拉|点一?下',
    r"contracts?|drawings?|fields?|chase|notify|forward|email|send|text me|since (?!the (?:last |latest )?(?:refresh|revision|update)\b|the bom (?:changed|was revised)\b)\w+|"
    r"why|what went wrong|what time|which person|which individual|first batch|last shift|"
    r"of (?:those|these) (?:lines|items|rows)|when the .{0,22} was|welding line|because loading failed|"
    r"(?:who|where) (?:in|is) (?:the )?current owner|owner department|responsible for (?:doing|what)|"
    r"only|except|excluding(?! voided (?:rows|lines)\b)|yesterday|earlier|specifically(?! because\b)|either|assigned|limited|respectively",
)
_MORE_THAN_ONE = re.compile(
    r'也(?:要|说|让|一起|一并|看|列|告诉|报)|两份名单|同时|一并|另外|'
    r'(?:先|直接)(?:走交接|移交给|放行)|'
    r'\b(?:both the|and (?:tell|when|whether|count|display|remind|calculate|compare|where|whose)|'
    r'and the (?:missing|components|parts|items|count|list))\b|'
    r'顺便|分别|再(?:查|问|说|给|看)|还有(?:多少|哪些).{0,12}(?:又|以及|和)|'
    r'[?。!] *\S|\. +[a-z]|[;；]|'
    r'\b(?:also|as well as|along with|and (?:what|how|where|who|which|list|show|give|then))\b',
)
_MORE_CLAUSES = re.compile(r'[,。?]|和|还有|以及|\band\b')
_MASTER_GAP = term(
    r'缺(?:少|失)?(?:了|的)?(?:零件|物料|部件|子件|件号)?(?:主档|档案|主数据|主记录|记录)|'
    r'(?:未|没|没有)(?:建立?|建档|录入|登记|建过)|'
    r'(?:查不到|找不到|没有|没|没找到|查无|不存在|缺失|缺少)(?:对应的?)?(?:零件|部件|物料)?(?:主记录|主档|档案|记录|主数据)|'
    r'缺档|(?:档案|主档|主数据|主记录)(?:里|中)?(?:查不到|找不着|找不到|缺失|缺了|不存在|没(?:有|这个)|未建)',
    r"(?:missing|absent|not found|wasn't|weren't|not) (?:from|in) (?:our |the )?"
    r"(?:(?:parts?|components?|material) )?(?:master|catalog|library)|"
    r"(?:missing|without|no|lack(?:ing)?(?: of)?) (?:a |the |matching |corresponding )?"
    r"(?:(?:parts?|components?|material) )?(?:master|catalog)(?: data| records?| entr(?:y|ies))?|"
    r"(?:master|catalog) (?:records?|entries) (?:are|were) (?:missing|absent)|unregistered|not on file",
)
_DIFF_ASK = _either(_DIFF, term(r'比一?下|比一比|差在|差了|差哪|有啥不一样', r'differ(?:s|ed)?|comparison|before and after'))
_COUNT_ASK = _either(_COUNT, term(
    r'条目数|几条|多少行|计数|几笔|合计数|数出几批|数一?下|算下|报个数',
    r'how large|how big|size of|how much work',
))
_ASSIGNMENT = term(
    r'哪个部门|哪一?个组|哪个环节|哪一步|什么部门|当前.{0,8}部门|到哪|谁接|谁负责|交接进度|交接状态|'
    r'哪边|归谁|哪道|哪一站|谁手里|接手部门|移交进展|什么(?:交接|移交)?阶段|(?:现在|目前|现阶段).{0,8}(?:交接|接手|移交)',
    r"which (?:department|team|step|stage|group)|what (?:department|team|step|stage)|"
    r"current (?:department|team|step|stage)|department currently|where .{0,30}(?:handoff|hand-off|process)|"
    r"whose (?:turn|desk)|who (?:is|has) .{0,18}(?:baton|handed|handoff|in charge)",
)


_NARRATIVE = term(
    r'核对|想看|技术负责人|项目负责人|一眼|产生|积压|当前|投屏|汇报|整理|报错|时候|碰头|会上|成功|'
    r'相邻|加一起|主数据组|碰个头|部门|近期|反馈|说下|对一?下|进度|资料员',
    r'briefing|meeting|minutes|standup|stand-up|update|slide|review|retrieval|failures?|traced|newer|every',
)
_RECHECK = term(r'技术复核|重新审核|重新核对|人工复核', r'revalidation|verification|rechecking|manual review|checked again')


# A universal question such as "has purchasing replied to every item?"
# is answered by the empty/non-empty exception list. A request to set
# completion flags or list only *completed* items has the opposite meaning.
_ALL_PURCHASES = re.compile(
    r'(?:(?:请问|想知道)?(?:这(?:次|个|张)?(?:项目|单|备料单?)|当前项目|本项目)?的?'
    r'(?:采购|外购)(?:项|明细|行|任务)?(?:是不是|是否)?(?:每一?[条项行笔])?(?:全?都|全部|全)'
    r'(?:已(?:经)?)?(?:回复|答复|回应|完成|结束|办完|结项|做完)(?:了|过)?(?:吗|么|没|没有)?|'
    r'(?:has|have|did) (?:we (?:hear|heard) back from purchasing (?:on|for) every (?:item|line|entry)|'
    r'purchasing (?:replied|responded) to (?:every (?:item|line)|all (?:items|lines))|'
    r'all (?:purchases|purchase (?:lines|items|requests)) (?:been )?(?:completed|finished|answered|closed))'
    r'(?: (?:in|on|for) this (?:project|order|job))?)(?: yet)?[.。? ]*',
)
_PURCHASE_UNIT = term(r'未完项|未结项|那部分|的部分|没采购完|缺几条', r'purchase requests?|buying team')
_RESPONSE_DUE = term(r'还差.{0,5}才?齐|还差.{0,5}就齐|欠着|还缺|还差(?:采购|外购)(?:多少|几)[条项笔行]', r'owes? (?:us )?(?:a )?(?:response|reply|answer)')
_DECISION_CONTEXT = term(r'待定事项|没定的事', r'on the table')
_DECISION_QUEUE = term(r'(?:需要|等着?)(?:有)?人(?:来)?定|待拍板|待决定|没定(?:的事|下来)|待定事项', r'(?:need|needs) someone to make a call|decision queue')
_IMPACT = term(
    r'(?:相对|对比|相比).{0,8}更新|影响了?|波及|有哪些受影响|相同吗|一样吗|一致吗|对一对|对照|前后.{0,6}一样',
    r'did anything (?:move|change)|identical|have any differences',
)
_CHANGE_REVIEW = term(
    r'(?:改|换|升|变|修订)(?:了)?版|版本(?:改动|更新|变了)|新版',
    r'(?:parts?|materials?|assembly) list revision',
)
_MATERIAL_LIST = term(
    r'备料|工程|设计|用料|零件|部件|物料|料件|哪些料|要重新核对的料|(?:改|换|升)了?版(?:以?后|留下的)?(?:有)?(?:哪些|哪几项)?(?:待复核|复核项|复核名单)',
    r'list|materials?|components?|parts?',
)


def agreement_candidate(q, lexicon):
    """Return a candidate only. This function never authorises a read."""
    if (not lexicon or _NON_BOARD.search(q) or _MORE_THAN_ONE.search(q)
            or _IMPERATIVE.search(q) or _INVERTED.search(q)):
        return None
    def has(pattern):
        return bool(pattern.search(q))

    archive = has(_ARCHIVE) or has(c.ARCHIVE) or bool(re.search(
        r'入档|留的档|存的档|档案按批|档案里.{0,12}批|归过几次档|(?:最近|末|最后|最新)(?:的)?两(?:份|批|次)档案', q))
    live = has(c.LIVE) or bool(re.search(r'实时|重取|reload.{0,20}floor data', q))
    count = has(_COUNT_ASK)
    diff = _DIFF_ASK.search(re.sub(r'\b(?:project|report|weekly|status) update\b', '', q))
    listing = has(_READ_SHAPE)
    topics = set()
    if archive and live:
        return None
    if archive:
        if diff or has(_IMPACT):
            if re.search(r'几批|多少批|批次?数|批次?总数|总批次?数|'
                         r'\b(?:how many (?:archive[d]? )?batches|batch count|number of batches)\b', q):
                return None
            topics.add('archive_changes')
        elif count:
            topics.add('archive_batches')
    if live and (diff or has(_IMPACT)):
        topics.add('live_changes')
    valid_rows = has(_ACTIVE) or re.search(r'现在算在备料|作废的.{0,2}别算|(?:剔掉|剔除|去掉)作废的|excluding voided (?:rows|lines)', q)
    if valid_rows and has(c.ROWS) and count:
        topics.add('active_rows')
    if count and (has(_DECISION_QUEUE) or
                  has(_DECISION) and (has(_PENDING) or re.search(r"\b(?:haven't|hasn't|yet)\b", q))):
        topics.add('pending_decisions')
    revision = (has(_BOM) and (has(_REVISION) or re.search(r'更了|变动|版本|换了', q))
                or has(_CHANGE_REVIEW) and has(_MATERIAL_LIST))
    if (revision and (has(_REVIEW) or has(_RECHECK) or re.search(r'再核一遍|重新过目', q))
            and (listing or count or re.search(r'待复核|复核项|物料给我看|要重新核对的料', q))):
        topics.add('bom_review_candidates')
    if ((has(_CATALOG) or has(c.LIBRARY) or re.search(r'缺档零件|零件缺档案?', q))
            and has(_MASTER_GAP) and (listing or has(_PART_ASK) or
                                      count and re.search(r'(?:取数失败|拉取失败|取不|没取|拉不到)', q))):
        topics.add('missing_components')
    if has(_HANDOFF) and has(_ASSIGNMENT):
        topics.add('handoff_status')
    if has(c.WAREHOUSE) and has(_PURCHASE):
        return None
    if ((has(c.WAREHOUSE) or re.search(r'\bstoreroom\b', q))
            and (has(_STATE_READS['warehouse_status'][1]) or re.search(r'做到什么程度|\b(?:any )?work left\b', q))
            and (has(_STATUS_ASK) or re.search(r'做到什么程度|\bdoes\b', q))):
        topics.add('warehouse_status')
    universal = _ALL_PURCHASES.fullmatch(q)
    if (has(_PURCHASE) or 'buying team' in q) and (listing or count or universal or has(_PURCHASE_UNIT)):
        reply = has(_STATE_READS['unanswered_purchases'][1]) or '给信儿' in q
        remaining = re.search(r'\bpurchasing work left to do\b|\b(?:lines?|items?|purchases?|tasks?) '
                              r'(?:does (?:the )?(?:purchasing|procurement)(?: team)? have )?left to (?:complete|finish)\b|'
                              r'没采购完|未完项|未结项|没结项|采购尾巴(?:还)?(?:有|剩)(?:几|多少)[笔条项行][呀呢吗?。 ]*$', q)
        completion = has(_STATE_READS['unfinished_purchases'][1]) or remaining
        if reply and completion:
            return None
        if reply and (universal or has(_RESPONSE_DUE) or has(_STATE_READS['unanswered_purchases'][2])):
            topics.add('unanswered_purchases')
        if completion and (universal or remaining or has(_STATE_READS['unfinished_purchases'][2])
                           or re.search(r'\bopen purchas', q)
                           or re.search(r'\bstill (?:has|have) to\b', q)):
            topics.add('unfinished_purchases')
    if len(topics) != 1:
        return None
    name = topics.pop()
    if len(c.readings(q)) > 1 and _MORE_CLAUSES.search(q):
        return None
    context = (_NARRATIVE, _READ_SHAPE)
    if name == 'pending_decisions':
        context += (_DECISION_CONTEXT,)
    if name == 'missing_components':
        # The list is of all missing records. An explicit object immediately
        # after "which" must itself be a generic component or record.
        if re.search(r'(?:哪些|哪几(?:个|条|项|种|件))(?!(?:零件|物料|料件|子件|组件|部件|主档|个|几|件|料|行|项|条|明细|条目|记录|是|没|查|找|因|缺|[?。 ,]|$))|'
                     r'\bwhich (?!parts?|items?|components?|entries|records?|lines?|rows?|materials?)', q):
            return None
        context += (_LOOKUP_FRAME,)
    if name == 'bom_review_candidates':
        context += (_RECHECK,)
    if unknown_argument(q, name, lexicon, context=context):
        return None
    return name


# Separate identification of the requested read from selection of a
# subset. This second pass accepts only *fully explained* single reads.
# Neither a close embedding nor a classifier may fill in a missing role.
_ITEM_ASK = _either(_PART_ASK, _COUNT_ASK, term(
    r'列一列|列下|报一?下|给一?下|清单|明细|哪几|那些|哪些|名单|看一?看|有没|什么料|哪种料',
    r'what|any|anything|which|give|show|see|rundown|list|walk me through|pull up',
))
_LOOKUP = term(
    r'(?:取|抓|读|拉|获取)(?:不[到出回]|(?:备料|现场|物料)?数据?|清单|不出来)|报错|读出|没读|取成|没拉|拿不到|'
    r'读取失败|(?:没能|没法|无法)(?:拉|取|读)(?:下来|出来|到)|没取到数',
    r'load(?:ing|ed)?|read|retrieval|retrieved|fetch(?:ed)?|failed|rejected|pulled|pull data|import',
)
_MASTER = _either(_CATALOG, c.LIBRARY, term(
    r'缺档|没建档|建档|档案|主档', r'master (?:data|entries|entry|errors?)|catalog|parts library',
))
_GAP = _either(_MASTER_GAP, term(
    r'查不着|查无|缺档|无主档|没(?:有)?(?:进|配|建|建立|维护)(?:零件)?主档|没建档|没有?零件档案|缺主数据|未建|没有建',
    r"no master|lack(?:ed| of) (?:a )?master|weren't (?:registered )?in|nobody had created|not on file|didn't exist",
))
_PART_OBJECT = term(
    r'零件|部件|物料|料号|子件|组件|哪些件|哪几件|件号|料里有几件',
    r'components?|parts?|part numbers?|materials?',
)
_OPEN_WORK = term(
    r'(?:没|未|还没|没能)(?:买完|弄好|做完|办好)|剩下的活|未完项|待完成|没结项|没办结|采购尾项|'
    r'采购(?:这边|那边)?的?(?:活|任务|工作)(?:眼下|目前|现在)?还?剩(?:多少|几)[件项条笔]',
    r'left to (?:complete|finish)|(?:still )?needs? to (?:finish|complete)|yet to be (?:fully )?purchased|'
    r'short of completion|work left|left to do|in progress|left to finish|outstanding purchases?|'
    r'still (?:got to (?:finish|complete)|to be (?:finished|completed))|still outstanding on the (?:purchasing|procurement) side',
)
_REPLY_GAP = _either(_ABSENT, _RESPONSE_DUE, term(
    r'还差|还欠|欠着', r'still need|owed|awaiting|due|remain outstanding',
))
_BUYER = _either(_PURCHASE, term(r'没买完', r'buying (?:side|team)|purchased'))
_UNDECIDED = _either(_PENDING, term(r'需确认|没拿定主意', r'up in the air|on the list for'))
_REVISED = _either(_REVISION, _CHANGE_REVIEW, term(r'改完|调整', r'switched|changed|updated'))
_REVISIT = _either(_REVIEW, _RECHECK, term(
    r'查验|又得核|再核|重核', r'checking again|another check|reassessment|up for review',
))
_LOOKUP_ASK = _either(_ITEM_ASK, term(
    r'(?:核对|查找|找|查|看)一?下|有(?=(?:零件|料号|物料).{1,24}[吗么])',
    r'get|identify|display',
))
# The elements of each tuple are mandatory. Do not infer purchase
# completion from a missing reply, nor a catalog gap from an import error.
_ROLES = {
    'unanswered_purchases': (_BUYER, _REPLY, _REPLY_GAP, _ITEM_ASK),
    'unfinished_purchases': (_BUYER, _either(_OPEN_WORK, _OPEN), _either(_OPEN_WORK, _ABSENT), _ITEM_ASK),
    'missing_components': (_PART_OBJECT, _MASTER, _GAP, _LOOKUP, _LOOKUP_ASK),
    'active_rows': (c.ROWS, _ACTIVE, _COUNT_ASK),
    'pending_decisions': (_either(_DECISION, _DECISION_QUEUE, term(r'定主意|等着定', r'decisions?')),
                          _UNDECIDED, _COUNT_ASK),
    'archive_batches': (_ARCHIVE, _COUNT_ASK),
    'archive_changes': (_ARCHIVE, _either(_DIFF_ASK, term(r'没对上', r'differ')), _COMPARE),
    'live_changes': (c.LIVE, _DIFF_ASK, _COMPARE),
    'bom_review_candidates': (_BOM, _REVISED, _REVISIT, _ITEM_ASK),
    'handoff_status': (_either(_HANDOFF, term(r'备料流程', r'passed to')),
                       _either(_ASSIGNMENT, term(r'什么环节|什么阶段|哪个环节', r'what (?:handover|handoff) stage'))),
    'warehouse_status': (c.WAREHOUSE, _PROGRESS, _STATUS_ASK),
}
_REQUEST_WORDS = term(
    r'这次|咱|需|报|多少|几条|哪|本单|核个数|辛苦|对一?下|请帮忙|明细|列表|看下|列|全部|总计|一共|给份',
    r"as of now|on this one|in terms of|count|sheet|build|job|order|needs?|issues?|full|fully|things?|"
    r"the team|side|yet|here|for this|for our|my|our|how|s|work|request|going|provide|summarize|predecessor",
)
_LOOKUP_WORDS = term(
    r'缺|因|报|异常|出错|那批零件|没取成|取不到|有几件|拿不到|没读出来|读不出|拉不到|没拉成功|没进|数据',
    r"fail|reject|having|weren't|wouldn't|couldn't|could not be fetched|fetch|fetched|entry|entries|master|"
    r"retrieval|tried|registered|ids?|exist|didn't|specifically because",
)


def complete_read(q, lexicon):
    """Find a unique complete request. The caller checks raw scope first."""
    if (not lexicon or _NON_BOARD.search(q) or _MORE_THAN_ONE.search(q)
            or _IMPERATIVE.search(q) or _INVERTED.search(q)):
        return None
    names = [n for n, roles in _ROLES.items() if all(p.search(q) for p in roles)]
    if len(names) != 1:
        return None
    name = names[0]
    if name == 'archive_batches' and _DIFF_ASK.search(q):
        return None
    if name in ('unanswered_purchases', 'unfinished_purchases') and _OPEN.search(q) and _REPLY.search(q):
        return None
    if name == 'missing_components' and re.search(
            r'\bwhich (?!parts?|items?|components?|entries|records?|lines?|rows?|materials?)|'
            r'哪(?:些|几件)(?!(?:零件|物料|料号|部件|组件|子件|件|行|项|是|因|缺|没|还没|尚未|[?,。 ]|$))', q):
        return None
    vocab = (_FRAME, _READ_FRAME, _READ_SHAPE, _REQUEST_WORDS, _SEMANTIC_FRAME,
             _DISCOURSE, _NARRATIVE, _EXTRA[name], _SPOKEN[name],
             *_READS[name][1], *_STATE_READS[name], *_ROLES[name])
    if name == 'missing_components':
        vocab += (_LOOKUP_FRAME, _LOOKUP_WORDS)
    return name if _fully_recognised(q, vocab, lexicon) else None


# A subject and a request for information can be expressed without the
# fixed word order of a direct command. These are evidence requirements,
# never permission to answer a question about a restricted subset.
_READ_CUE = _either(_ITEM_ASK, _STATUS_ASK, _LIST, _COUNT_ASK, term(
    r'看看|给我|核对|能看|帮我|想知道|还有|请问|告诉|列给|查下|报个数|数一下|看下|[?]',
    r"how|what|which|give|tell|list|any|count|where|who|can|could|does|did|show|number|total",
))
_SUBJECT = {
    'active_rows': (_ACTIVE, c.ROWS, _COUNT_ASK),
    'pending_decisions': (_either(_DECISION, _DECISION_QUEUE, term(
        r'定主意|敲定|没定|没下结论|未定的?事项', r'settle|settled')),
        _either(_UNDECIDED, term(r'得有人|还要|要有人|还悬在', r'yet to|remain to be made')), _COUNT_ASK),
    'archive_batches': (_ARCHIVE, _COUNT_ASK),
    'archive_changes': (_ARCHIVE, _either(_DIFF_ASK, _IMPACT, term(r'出入', r"don’t match|don't match"))),
    'live_changes': (c.LIVE, _either(_DIFF_ASK, _IMPACT, term(r'动到', r"differs?|differed"))),
    'bom_review_candidates': (_BOM, _REVISIT),
    'missing_components': (_PART_OBJECT, _MASTER,
                           _either(_LOOKUP, term(r'拉资料|抓资料|取资料|(?:导入|拉取)失败|读不进来', r'fetching|pull|lookup')),
                           _either(_GAP, term(
                               r'查不着|没查着|没在|没查到|没对上|没有匹配|没这号|主数据里?缺|'
                               r'(?:没|未)录[进入](?:主档|主数据)|(?:主档|主数据)(?:没|未)录入|不在(?:物料|零件)?主档',
                               r"no match|not found|don't exist|didn't exist|master records? weren't there"))),
    'handoff_status': (_HANDOFF, _either(_ASSIGNMENT, _OWNER, _STATUS_ASK)),
    'warehouse_status': (c.WAREHOUSE, _either(_PROGRESS, term(
        r'备妥|备好|完了|做完没', r'finished|ready|complete|how far (?:the )?(?:stockroom|warehouse) has got'))),
    'unanswered_purchases': (_BUYER, _REPLY, _REPLY_GAP),
    'unfinished_purchases': _ROLES['unfinished_purchases'][:3],
}


def subject_read(q, lexicon):
    """Require a single read and reject additional arguments independently."""
    if (not lexicon or not _READ_CUE.search(q) or _NON_BOARD.search(q)
            or _MORE_THAN_ONE.search(q) or _INVERTED.search(q) or _IMPERATIVE.search(q)):
        return None
    topics = {name for name, roles in _SUBJECT.items() if all(p.search(q) for p in roles)}
    if len(topics) != 1:
        return None
    name = topics.pop()
    if name == 'archive_batches' and _DIFF_ASK.search(q):
        return None
    if name in ('unanswered_purchases', 'unfinished_purchases') and _OPEN.search(q) and _REPLY.search(q):
        return None
    if name == 'handoff_status' and _BUYER.search(q) and _REPLY.search(q):
        return None
    if len(c.readings(q)) > 1 or unknown_argument(q, name, lexicon, context=(_NARRATIVE, _READ_SHAPE)):
        return None
    return name
