"""Bilingual subject and predicate recognition for a single board question.

These are vocabulary fragments, not question templates. Evaluate all readings
of the same text together so a later clause cannot silently replace a request.
"""
import math
import re

from qian_semantics import COMPLETION, EXTRA_SCOPE, PURCHASE_TOPIC, REPLY, REPLY_EN, UNCHECKED_READ, pending_read


def term(zh, en):
    return re.compile(zh + r'|\b(?:' + en + r')\b', re.I)


ARCHIVE = term(
    r'存下来的档|归进档案|'
    r'进档|入过档|留底|档案(?:里|中|目录|里面).{0,6}存(?:有|了|过)|'
    r'(?:归|存)(?:过|了|过了)?(?:(?:几|多少)[次回批份])?档|留档|快照|封存|存下来的版本|历史版本',
    r'archiv\w*|snapshots?|saved (?:copies|versions?|batches)',
)
LIVE = term(r'现场|拉取|拉回|刷新|同步|实时拉|拉料单|这一刷|刚刷|刷完|刷出来|重拉|重新拉|又拉了一|刷了(?:一)?(?:次|遍|下)',
            r'live|refresh\w*|pulls?(?!\s+up\b)|synce?d|syncs?|synchroni[sz]\w*')
DIFF = term(
    r'差|变|动过|动了|(?:有无|有(?:啥|什么|哪些)?|没)出入|对一下|不同|不一样|对比|比较|比对|相比|'
    r'改动|改了|调整|对得上|对不上|不一致|增减|改过|有无更新|更新了哪些|多了|(?<!多)少了|异同|区别|改了啥',
    r'chang\w*|compar\w*|diff\w*|delta|what (?:moved|was updated|is new|updates)|what.s new|altered|modified|disagree|deltas',
)
COUNT = term(
    r'显示(?:的)?(?:数目|数字)?(?:是|有)?几(?:呀|呢|啊)?[?。 ]*$|报一?下数|几个?数|'
    r'多少|几[项个批轮条行次件份笔桩回张版处单组套档]|数字.{0,5}几|总(?:共|数|计|量)|数量|'
    r'[批行条件项份次笔]数|记录数|事项数|统计|数数|数一数|报个数|给个数|合计|数一下|几多|'
    r'(?:数|数量)(?:现在|目前|到底)?(?:是|有)几(?:呀|啊|呢)?[?。 ]*$',
    r'how many|number|numbers-wise|count|total|tally|how often',
)
BOM = term(r'bom|(?:物料|零件|用料|部件)(?:清单|结构表)|用料表|物料表|明细结构',
           r'bill of materials|parts list|component list')
LIBRARY = term(r'(?:零件|物料|子件|部件)(?:资料库|库|主档|主数据|档案)|资料库|基础资料',
               r'(?:item|part|material)s? (?:library|master|catalog\w*)')
LOOKUP_FAILED = term(
    r'(?:没(?:有)?|无)(?:物料|零件|部件|子件)库(?:中的|里的)?(?:记录|条目|档案)|'
    r'(?:零件|物料|部件|子件)库(?:里|中)?(?:尚|仍)?未登记|'
    r'(?:档案|记录|条目|物料档|资料|主档|主数据)(?:都|还|也)?没(?:有)?|缺.{0,14}(?:档案|记录|主档|主数据|资料)|'
    r'没对上|对不着|没(?:有)?对应|没有这条|没这条|没(?:有)?这个|无此|尚无|查不出|搜不出|找不着|对不起来|'
    r'未识别|识别不出|无法识别|不认识|没(?:有)?(?:查|搜|检索|匹配)到|(?:搜|检索|匹配)不到|对不上|未匹配|无匹配',
    r"(?:fails? to|failed to|cannot|can.t|couldn.t|doesn.t|does not) (?:recogn[is]ze|match|identify)|"
    r"unrecogni[sz]ed|(?:have|has) no match",
)
MISSING = term(
    r'(?:未|没)(?:有)?建(?:立)?(?:零件|物料|子件|部件)(?:主档|档案|档)|'
    r'(?:没|未)(?:有)?建过档|(?:主档|主数据|档案|资料库|零件库|物料库)[里中]?(?:还|仍)?没(?:有)?找到|'
    r'缺(?:主档|主数据|档案|资料)|缺.{0,12}(?:的档案|的记录|的主档)|'
    r'缺档|无档|无记录|无资料|未建|查不着|找不着|没(?:有)?(?:主档|档案|资料)|没有匹配|匹配不上|'
    r'缺件|缺失|缺不缺|缺少|缺了|缺哪|缺的|漏|(?<!多)少了|找不到|查不到|未找到|不存在|查无|没(?:有)?记录|'
    r'(?:未|没)(?:有)?(?:建档|建(?:立)?(?:物料档|资料|档案|记录)|收录|录入|匹配上|维护)|未入库|没有对应|无对应|不在.{0,8}库|对不上号|'
    r'缺(?:少)?记录|没(?:有)?这(?:个)?号|(?:档案|主档|资料库|物料库|零件库)[里中]?(?:却|还)?没有',
    r'missing|absent|not found|unmatched|unknown (?:parts|components)|not (?:listed |present |registered )?in (?:the |our )?(?:part|material|item|catalog|library)\w*|'
    r'(?:cannot|can.t|couldn.t) (?:be )?(?:find|found|locate\w*)|no matching|not on file|'
    r"(?:no |(?:without|lack|lacking|don't have|do not have) (?:a |an )?)(?:(?:part|item|material) )?"
    r'(?:(?:master|catalog|library) )?(?:records?|entry|entries)|not in (?:our |the )?(?:catalog|library)|'
    r'(?:don.t|doesn.t|do not|does not) exist in|need(?:s|ing)? (?:a |an )?(?:catalog|library|master) (?:record|entry)|'
    r"(?:can.t|cannot|couldn.t) (?:we|i|you|(?:our|the) system) (?:find|locate|match)|"
    r"unable to (?:find|locate|match) (?:in (?:the |our )?(?:master|catalog|library)|(?:parts?|components?))",
)
REVISION = term(r'(?:改|调|换|升)(?:过|了)?版|修订|版本|新一?版|版次|变更|复核|改过|有变|更新|变了|更了版|一改|改了|调整后|改动|'
                r'换了\s*(?:bom|物料清单)|(?:bom|物料清单)\s*(?:换了|修过|修了)|有调整|修改后|调整了|替换后|新版次|重发|改动后|动过',
                r'revision\w*|revised|update[ds]?|chang\w*|new (?:version|bill|bom)|amended|amendments?')
REVIEW = term(r'复核|检查|再看|回看|回查|重查|重对|复检|重检|核对|重核|复查|再确认|重审|复审|重新过|再过一遍|重新确认|'
              r'重看|回头看|核实|校核|(?:再次?|重新)(?:过目|过一眼|核(?!算|定|价))',
              r'review\w*|re[- ]?check\w*|verify|double[- ]check\w*|(?:another|second) (?:look|check|pass)|revisit\w*|check again')
HANDOFF = term(
    r'负责这一步的部门|'
    r'(?:哪(?:一)?个?|什么)(?:科室|部门|科)(?:手上|手里|接|在办|来办|负责|处理|了|啦|[?。])|'
    r'(?:轮着|轮至|交棒给|传给|接力到)(?:了)?(?:哪|谁)|'
    r'谁接(?:着|了|下|$|[?。])|(?:到|归|在)哪边(?:了|处理|接|负责)|哪一?方接|'
    r'(?:交|接|传|转|走)到哪(?:一)?步|轮着谁|现在谁管|哪个岗|卡在哪一?步|'
    r'交接|移交进度|流转|接手|轮到|接棒|接办|哪个部门|哪一个部门|传到|负责部门|交到.{0,8}部门|'
    r'谁(?:在|来)?接这(?:个)?(?:项目|单|活|份备料)|哪(?:一)?(?:组|部|个部门|边)(?:在|来)?(?:接|管|跟|办)|在哪个部门|'
    r'交到哪一?个?环节|谁.{0,3}(?:接管|接收|接着办)|归谁|谁手里|轮谁|哪(?:一)?(?:个|道)?环节|'
    r'(?:流程|备料|这单|当前|现在|眼下).{0,10}(?:谁负责|哪一?[个道]?(?:工序|组|阶段|岗位))|'
    r'(?:流程|环节|步骤).{0,8}(?:到哪|在哪|走到|卡在)|流到哪',
    r"(?:which|what) department(?:'s turn| is (?:looking after|(?:the|this) (?:project|job) sitting with))|"
    r'hand[- ]?(?:off|over)|whose turn|whose desk is (?:this|the) (?:project|job) on|'
    r'which (?:department|team|stage|step) (?:is (?:up|next|in charge)|has it|are we)|who (?:has|holds) the baton|'
    r'which (?:team|department) (?:has|holds|is holding|has got) the baton|'
    r'who(?:.s| is) (?:up |handling it |in charge )?(?:next|now)|who has it now|current (?:stage|step)|'
    r'which (?:department|team) (?:has|is handling|is holding|is responsible for) (?:this|the) (?:job|project|prep|order)',
)
WAREHOUSE = term(r'仓库|仓储|库房|仓管|库管', r'warehouse|warehousing|stockroom')
WAREHOUSE_STATE = term(r'办结|完工|结束|完毕|状态|进度|处理完|收完(?:了?吗|没|了?么)|走完|做完|忙完|'
                       r'勾完|勾齐|全勾|办妥|完事|齐了|处理好|弄完|勾了|勾上|收尾|完成度|'
                       r'收工|办好|处理好|弄好|好了|好没|做得|进展|打完?[钩勾]|[钩勾]打完|搞好|干完|到哪',
                       r'status|progress|wrapped up|all set|sign(?:ed)? off|finished|through|checked off|how far along')
ACTIVE = term(r'有效|在生效|生效中|仍(?:然)?生效|还算数|算数的|(?:行|条)算数|(?:没|未)作废的|仍(?:在)?使用|还在用|'
              r'起作用|(?:还|仍)生效|生效的|在用的(?:备料|行|记录|明细)|(?:没|未)失效|(?:去掉|剔除|扣除)失效的|'
              r'(?:剔掉|去掉|扣掉|扣除)无效(?:项|行|记录)', r'active|valid|in effect|in use')
ROWS = term(r'记录|备料|明细|行|条目|料表', r'rows?|lines?|records?|entries|prep list')
PENDING = term(
    r'事没确认下来|尚未(?:作出|做出)决定|'
    r'(?:还差|还没拿到|需要|得|还得|要)确认(?:的?事|一下|的|[,;?。 ]|$)|'
    r'(?:确认台账|确认账本).{0,14}(?:还没|未|没有)确认|'
    r'(?:事项|事情|决定)(?:还|仍|尚)?没(?:有)?确认(?:的|完)?[呢呀啊吗?。 ]*$|'
    r'未拍板|没拍板|(?:还|尚|暂)?没(?:有)?(?:给出|得到|做出|作出)?确认(?:结论|结果|意见)|'
    r'(?:待|等|需|还要|没).{0,5}(?:决定|点头|定夺|敲定|拿主意)|待定案|未定案|未决策|还悬着|'
    r'待.{0,2}确认|等.{0,5}确认|需.{0,3}确认|要人确认|未确认|没确认的?事项|事情没确认|确认事项|确认清单|'
    r'(?:待|等|得|要).{0,4}拍板|尚未确定|还没定|待定|待决|未决|待处理的确认|待裁决|没定下来|悬而未决|待核实',
    r"items? (?:that )?(?:haven't been confirmed|have not been confirmed|still to confirm)|"
    r'decision (?:log|ledger) (?:are |remain |still )*(?:unconfirmed|undecided|outstanding)|'
    r'pending|unresolved|awaiting confirmation|outstanding (?:decisions?|confirmations?)|'
    r'decisions? (?:are |still )*(?:waiting to be made|left to make|yet to be made|needed)|'
    r'(?:decisions?|confirmations?|confirmation requests?) (?:are |still |remain )*(?:open|left|outstanding)|'
    r'(?:need|needs|needing|require|requires|waiting for|waiting on|await) (?:a |our |to be )?(?:decision|confirmation|approval|confirmed|to confirm)',
)
NEGATIVE = term(r'没|未|等|待|空|尚无|缺|留白|无|还差|不曾|不见|没有动静',
                r"no|not|without|blank|empty|missing|waiting|awaiting|haven't|hasn't|yet to|still need|"
                r"unanswered|unfinished|incomplete|unchecked|unticked|nothing|nobody|never|lack\w*")
BUYER = term(r'采购员|采买|买手|采办|购入', r'bought[- ]in|ordered parts|external purchases')
ANSWER = term(r'给.{0,3}消息|回个话|回过|音讯|回讯|回消息|给信|动静|回报|回填|有回音',
              r'get back|got(?:ten)? back|heard from|heard anything|word back|replying')
OPEN = term(r'(?:没(?:有)?|未)(?:结束|关单|办好|收工|做完|结清流程|走完|办妥|了结|收尾|完事|完工|结清|结单|做完|完毕)|'
            r'尚未收尾|还在办理|待办|未闭环|未完成|还在办|还没完|还没好|待完成',
            r"^(?:(?:could|can) you (?:walk me through|show me|list)|i(?:'d| would) like to see|which|show|list) "
            r"(?:the )?(?:purchasing|procurement|purchase) (?:tasks|lines|items|rows) (?:that )?"
            r"(?:(?:aren't|weren't) marked (?:as )?(?:complete|done)|still to be (?:finished|completed))(?=[?.]?$)|"
            r'^which (?:items|rows|tasks|lines) does (?:purchasing|procurement) still have to (?:finish(?: up)?|complete)(?=[?.]?$)|'
            r'(?:still )?need (?:procurement|purchasing|the buyers) to (?:wrap up|finish)|'
            r'(?:still|remain|left|hanging) open|(?:awaiting|pending) completion|not yet done|to[- ]do list|(?:have |has )?yet to (?:be )?(?:finish\w*|complete\w*)|'
            r'(?:need|left) to (?:finish|wrap up)|(?:not|haven.t) wrapped up')
NO_ANSWER = term(
    r'(?:没|尚无|未)人(?:回话|回应|答复)|'
    r'(?:没(?:有)?|欠)(?:一?个)(?:答复|回复|反馈|回话|回应|回音)|'
    r'(?:没(?:有)?|尚无|一直无)(?:回信|信儿|音信|音讯|消息)|'
    r'(?:回音|回复|答复|回应|音信|消息)(?:也|都)?没(?:有)?|(?:还|一直)?没(?:有)?人(?:答复|回应|回复|反馈|回(?=[呢啊吗么了的,。?]|$))|'
    r'没(?:有)?见(?:到)?采购(?:部|员)?(?:给|回)(?:消息|音信|回音)|'
    r'(?:没|未)(?:有)?(?:给|给出|发|留下|看到|见到?)?(?:任何)?(?:消息|说法|表态|回音|回过话)|'
    r'等着?.{0,6}(?:回复|答复|反馈|回话|回信|回音)|(?:未|没)(?:有)?(?:收到|等来|得到|给|见到)?'
    r'(?:采购(?:那头|那边)?的?)?(?:回[应复音话信答覆馈执]?|答复|反馈|动静)|(?:尚无|无|待)(?:回[应复音话信]|答复|反馈)|'
    r'(?:回复|反馈|答复|回应|回音).{0,8}(?:空|没填|未填|没内容|没有|缺失|留白)|(?:一字|一个字|一句).{0,4}没回',
    r"(?:no|missing|blank|empty|without|waiting|awaiting|lack\w*|need|needs|no one|nothing|not|haven't|hasn't|yet to|never|nobody)"
    r".{0,42}(?:repl\w*|respond\w*|respons\w*|answers?|feedback|hear\w* back|get back|word back)|unanswered|"
    r"^(?:looking (?:down|at) the list of (?:bought-in|purchased) (?:parts|items)(?: for my review)?, )?"
    r"(?:where|which items) are we (?:still )?owed (?:a reply|a response|an answer) by (?:purchasing|procurement)(?=[?.]?$)|"
    r"heard nothing back|(?:not|haven't|hasn't|nobody.s) (?:yet )?(?:answered|gotten back)|"
    r"(?:response|reply|feedback) (?:box |field |cell |column )?(?:is |still )*(?:blank|empty|missing)",
)
PART_REFERENCE = term(r'组件|零件|子件|缺件|引用|部件|料号', r'parts?|components?|references?')

# Every required concept must be present. A predicate can occur before
# its subject and multiple satisfied readings require clarification.
READS = {
    'active_rows': {'active', 'rows', 'count'},
    'pending_decisions': {'decision', 'count'},
    'archive_batches': {'archive', 'count'},
    'archive_changes': {'archive', 'difference'},
    'live_changes': {'live', 'difference'},
    'missing_components': {'reference', 'missing'},
    'bom_review_candidates': {'revision', 'review'},
    'handoff_status': {'handoff'},
    'warehouse_status': {'warehouse', 'progress'},
    'unanswered_purchases': {'purchase', 'no_reply'},
    'unfinished_purchases': {'purchase', 'open'},
}

# Project paraphrases onto the same bilingual concept axes as the exact
# parser. Never infer a project, supplier, quantity, or action from similarity.
# Only the predicate may be approximate. Subjects still need direct evidence.
PARAPHRASES = {
    'count': term(r'加起来|合起来|一共几|拢共|一共多少|算一算|数目|报下数|报一下数|几(?:笔|宗|档|样|版)',
                  r'combined number|grand total|headcount|rowcount'),
    'active': term(r'仍(?:然)?算数|生效的|还作数|还算有效|依然有效|还在生效|未被作废|未被撤销',
                   r'currently in force|still applicable|in effect|still count|remain in use'),
    'decision': term(r'(?:还差|还欠|差个|没有|等着|等人|没能|尚未|还没|未).{0,4}(?:点头|定论|定案|敲定|定下|拍板|表决|确认|决定)|'
                     r'要确认的事|尚无定论|拿不定|待人确认|确认.{0,5}(?:待办|悬着)',
                     r'(?:decisions?|confirmations?) (?:are |still |remain |left )*(?:undecided|unconfirmed|unsettled|on hold|to make|to go)|'
                     r'awaiting (?:a )?decision|need confirming|yet to be confirmed|waiting (?:on|for) approval'),
    'difference': term(r'前后有啥|动了哪|调整过|有啥新|新增了什么|有什么新|哪里改|哪儿改|哪些地方动|变动点|增删|出入|改在哪',
                       r'modifications?|mismatches?|diverge|what has moved|what got updated'),
    'review': term(r'(?:再|重|回头|重新|再来)(?:去)?(?:捋|理|查验|看过|审|比|确认|验|对|核|过目|查|过一?遍)|'
                   r'过目|回头检查|待校验|复查|复对|需.{0,2}校对',
                   r'(?:fresh|closer|another) look|revisit|reassess\w*|reconsider\w*|verify again|look at again'),
    'missing': term(r'主数据.{0,6}(?:空白|空缺|空的|没查着)|无档可查|查无此|没这个件|无此物料|没有资料|没查着|未查到|档案空缺',
                    r'no (?:corresponding|associated|valid) (?:entries|entry|records?|matches?)|'
                    r'not (?:recognized|recognised|registered|catalogued|cataloged)|(?:unlisted|uncatalogued|unregistered) (?:components?|parts?)'),
    'progress': term(r'搞完|忙好|干好|做妥|收口|收了尾|收好尾|完没完|结了没|结没结|办到哪|做得怎么样|办得怎样|打上对号了没|'
                     r'(?:那|这)(?:一)?(?:步|块|边|环节).{0,3}(?:怎么样|如何|好了吗|行了吗)',
                     r'all done|wrapped|where (?:does|do) .{0,24} stand|have .{0,15} finished|complete yet|still working'),
    'open': term(r'(?:没有|未|还没|没|待)(?:有)?(?:收口|关掉|结掉|做妥|办妥|闭合|结清|走完|结束|结单|收好尾|干完)|还在跑流程|仍在处理中',
                 r'unclosed|outstanding (?:purchases|purchase orders)|yet to close|not (?:yet )?closed|awaiting closure|remain to be done'),
    'no_reply': term(r'(?:没|未|尚无|等不到|没等到)(?:有|收到|等到)?(?:答信|音儿|回音|回话|说法|信儿|音讯|动静|答复)|'
                     r'(?:回复|答复|反馈).{0,6}(?:没动静|一片空白|没写|未写|没字|空着)',
                     r'no word (?:back|from)|waiting to hear|yet to hear|heard nothing|gone unanswered|still silent'),
}


DECISION_SUBJECT = term(r'事项|事情|决定|决策|定论|定案|敲定|拍板|点头|确认项|确认单|待办',
                        r'decisions?|confirmations?|approvals?')


def nearest_read(q, evidence):
    """Cosine with unit prototypes. Reject weak, ambiguous or incomplete matches."""
    weak = {key for key, pattern in PARAPHRASES.items() if key not in evidence and pattern.search(q)}
    if not weak:
        return set()
    # Discard incidental nouns such as "rows" in a BOM question. A shared
    # predicate alone must never create a subject (e.g. "how many?").
    anchors = {'rows', 'archive', 'live', 'reference', 'revision', 'warehouse', 'purchase', 'decision'}
    subjects = anchors & evidence
    if DECISION_SUBJECT.search(q):
        subjects.add('decision')
    candidates = {name: keys for name, keys in READS.items()
                  if keys & subjects and keys & weak}
    axes = set().union(*candidates.values())
    vector = {key: 1 if key in evidence else 0.75 for key in axes & (weak | evidence)}
    norm = math.sqrt(sum(v * v for v in vector.values()))
    if not norm:
        return set()
    scores = {name: sum(vector.get(key, 0) for key in keys) / (norm * math.sqrt(len(keys)))
              for name, keys in candidates.items()}
    # A missing component scores at most sqrt(2/3). Preserve competing
    # readings as ambiguity rather than breaking ties by insertion order.
    matches = {name for name, score in scores.items() if score >= 0.90}
    if not matches:
        return set()
    return {name for name, score in scores.items() if score >= max(scores.values()) - 0.10}


def counts_differences(q):
    if re.search(r'(?:快照|归档)(?:对比|比较|差异)(?:里|中)?(?:变化|变动)(?:有)?多少[项条处]?[?。 ]*$', q):
        return True
    return bool(re.search(r'哪几[处行项条个]|(?:多少|几)[处行项条个](?:改动|变化|差异|变动|不同)|'
                          r'(?:改动|变化|变了|动了|改了|差异|变动|不同).{0,6}(?:多少|几)[处行项条个]|'
                          r'\bhow many (?:rows |items )?(?:changes?|differences?|changed)\b', q))


def missing_record(q):
    # A general mismatch is evidence of a missing part only when the
    # question explicitly refers to the part catalog.
    return bool(MISSING.search(q) or LIBRARY.search(q) and LOOKUP_FAILED.search(q))


def ballot_domain(question):
    """Narrow a model vote only for one explicit board subject.

    These are candidates, never a prediction. Keep Z available even for
    a single subject. Compound inputs are handled at the read boundary.
    """
    q = question.casefold()
    parts = BOM.search(q) or LIBRARY.search(q)
    domains = [
        keys for keys, present in (
            ('FI', parts),
            ('EH', ARCHIVE.search(q)),
            ('GI' if PART_REFERENCE.search(q) else 'G', LIVE.search(q)),
            ('K', WAREHOUSE.search(q)),
            ('J', HANDOFF.search(q)),
            ('C', ACTIVE.search(q) and ROWS.search(q)),
            ('D', not parts and (PENDING.search(q) or re.search(
                r'确认|拍板|\b(?:decisions?|confirmations?)\b', q,
            ))),
        ) if present
    ]
    # A failed BOM lookup often names both the input and the live pull.
    # Keep all possible meanings for this related pair, including abstention.
    if domains in (['FI', 'GI'], ['FI', 'G']):
        return 'FGIZ'
    if not domains and ROWS.search(q):
        # A row count can be about currently valid rows or decisions.
        # Do not infer "active" from any mention of preparation alone.
        if COUNT.search(q) or PARAPHRASES['count'].search(q):
            return 'CDZ'
    if not domains and PART_REFERENCE.search(q):
        return 'FIZ'
    if len(domains) != 1:
        return None
    keys = domains[0]
    # Keep both options if the predicate is missing or conflicts. The
    # classifier can always abstain, even with one candidate remaining.
    if keys == 'FI':
        missing, review = missing_record(q), bool(REVIEW.search(q))
        if missing != review:
            keys = 'I' if missing else 'F'
    if keys == 'EH':
        count, diff = bool(COUNT.search(q)) and not counts_differences(q), bool(DIFF.search(q))
        if count != diff:
            keys = 'E' if count else 'H'
    return keys + 'Z'


def readings(q):
    """Build typed evidence without removing unrecognized qualifiers."""
    bom = BOM.search(q)
    live = LIVE.search(q)
    warehouse = WAREHOUSE.search(q)
    review = bom and REVISION.search(q) and REVIEW.search(q)
    reference = bom or (live or LIBRARY.search(q)) and PART_REFERENCE.search(q)
    missing = reference and missing_record(q)
    purchase = (PURCHASE_TOPIC.search(q) or BUYER.search(q)) and not (warehouse or EXTRA_SCOPE.search(q))
    difference = DIFF.search(q)
    facts = {
        'count': COUNT.search(q), 'active': ACTIVE.search(q), 'rows': ROWS.search(q),
        'decision': PENDING.search(q) and not (warehouse or review or purchase and re.search(r'\bpending\b', q)),
        'archive': ARCHIVE.search(q), 'difference': difference,
        'live': live and not (missing or review), 'reference': reference, 'missing': missing,
        'revision': bom and REVISION.search(q), 'review': REVIEW.search(q),
        'handoff': HANDOFF.search(q), 'warehouse': warehouse,
        'progress': COMPLETION.search(q) or WAREHOUSE_STATE.search(q),
        'purchase': purchase,
        'no_reply': purchase and ((REPLY.search(q) or ANSWER.search(q)) and NEGATIVE.search(q)
                                  or REPLY_EN.fullmatch(q) or NO_ANSWER.search(q)),
        'open': purchase and (OPEN.search(q) or (COMPLETION.search(q) or re.search(r'办好|结束|打钩|完工|完事', q))
                              and (NEGATIVE.search(q) or pending_read(q) or UNCHECKED_READ.fullmatch(q))),
    }
    evidence = {key for key, value in facts.items() if value}
    topics = {intent for intent, required in READS.items() if required <= evidence}
    if not topics:
        topics = nearest_read(q, evidence)
    # A refresh may explain why a part is missing. It is also possible
    # to ask about changes in one clause and missing records in another.
    if live and (missing or review):
        clauses = re.split(r'[,。?!;]|以及|顺便|同时|另外|\band\b', q)
        if len(clauses) > 1 and any(LIVE.search(c) and DIFF.search(c) and
                                    not (BOM.search(c) or missing_record(c)) for c in clauses):
            topics.add('live_changes')
    # Counting differences between snapshots does not ask how many snapshots exist.
    if difference and counts_differences(q):
        topics.discard('archive_batches')
    return topics
