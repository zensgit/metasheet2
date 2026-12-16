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
