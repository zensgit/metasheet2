"""Extra scope checks on the original board question, before removing reporting context."""
import re
import unicodedata


# An open tab, a previously visited record and the current board are not
# interchangeable. A modifier may separate "other" from "project".
_OTHER_BOARD = re.compile(
    r'(?:换[到成]?|改问|改查|转到|切到)(?:另|那|下)?一?[个张份台]?(?:单子?|工单|任务单|项目|设备|样机)|'
    r'(?:上一个|之前|前面|先前|刚才?|上次|原来).{0,7}(?:打开|关掉|关闭|点开|离开|切走|看过|查过)的?(?:项目|单子?|工单)|'
    r'\b(?:other|another|different|previous|next|separate) '
    r'(?:(?!(?:for|of|on|in|to|this|the|our)\b)[\w-]+ ){0,3}(?:projects?|jobs?|work orders?)\b|'
    r'\b(?:project|job) (?:that )?(?:we|i|you) (?:just |previously )?(?:closed|left|switched away from|had open)\b',
)

# The board cannot select an owner, part family or field. These constraints
# often follow the apparent question. Do not discard text after punctuation.
_SUBSET = re.compile(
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
    r'(?:早班|白班|晚班|中班|夜班|上个班|这个班|本班|上一班|下一班)(?!的?(?:例?会|交接会|汇报|报告|交班会))'
    r'(?:所|才|期间|里|内|时|负责|经手|完成|提交|新增|加的|填的|存|做|录入|归档|的(?:备料|数据|记录|采购|任务|交接|快照|批次|仓库|外购|待确认|归档))|'
    r'\b(?:by|from|during|on|in|for|since|over) (?:the |our |this |last )?'
    r'(?:day |evening |early |late |second |first |night |morning |previous |current )?shift\b'
    r'(?! (?:meeting|briefing|report|update|call|change|handover|log\b))|'
    r'(?:接班|交班|换班|到岗|上班|下班|交接班?|接手|盘点)(?:之|以)?[前后][^,。?!]{0,6}'
    r'(?:才|刚|新增|冒出|发生|产生|加进|增加|录入|存进|出现|建的|归档的)|'
    r'\b(?:since|(?:added|raised|opened|created|filed|archived|logged|changed) (?:after|before)) '
    r'(?:(?:i|we) (?:took over|started|clocked in)|(?:the |my |our )?'
    r'(?:shift (?:started|changed)|change of shift|handover))\b',
)

# A request to route work to a named destination is distinct from asking
# which department currently has it. Likewise a flag can be read, not erased.
_FLAG = r'(?:标记|标志|标识|勾选|[勾钩]|对号|标签|红点)'
_CLEAR = r'(?:摘掉|摘了|摘下|拿掉|拿下|解除|划掉|清零|去除|撤下|消掉|消去|消除|清除|清掉|清空|清理|擦掉|撤掉|抹掉|抹去|取消|去掉|移除|删掉|删除|撤销)'
_ACTION = re.compile(
    _CLEAR + r'[^,。?!]{0,10}' + _FLAG + r'|' + _FLAG + r'[^,。?!]{0,8}' + _CLEAR + r'|'
    r'(?:转到|转交给|交给|移交给|推给|转给|转至|转交至|派给|分给|交到)(?!了?(?:哪|谁|什么|何))'
    r'[\u4e00-\u9fff]{1,7}(?:部|科室|组|工段|班组|团队)(?:吧|去|办|接|处理|[。?!, ]|$)|'
    r'(?:流程|工单|单子|项目|交接)(?:直接|再|往下)?(?:推|传|转|交|流转)(?:过去|下去|出去)|'
    r'(?:归档|存档|快照)[^。?!]{0,24}(?:回滚|退回|恢复到|还原到)|'
    r'(?:回滚|退回|恢复到|还原到)[^。?!]{0,16}(?:归档|存档|快照)|'
    r'(?:归档|存档|留档)(?:成|为)?(?:新的一?|一)[批份张版](?:吧|去|起来|一下|[!。]|$)|'
    r'\b(?:take back|undo|roll back|restore|revert)\b[^.?!]{0,40}\b(?:archives?|snapshots?|saved versions?)\b|'
    r'(?:^|\b(?:please|you|then|and) )(?:(?:enter|type|post|put|record) [^?!]{0,64} '
    r'(?:as|into|in) (?:the |a |our )?(?:purchasing |purchase )?(?:reply|response))\b|'
    r'\b(?:clear|dismiss|erase|remove|unset|take off)\b[^.?!]{0,40}\b(?:flags?|marks?|checkmarks?|ticks?|indicators?)\b|'
    r'\b(?:move|pass|route|forward|push|hand)\b[^.?!]{0,36}\bto (?:the )?(?:[\w-]+ ){0,3}(?:team|department)\b',
)
_DECISION = re.compile(
    r'(?:能(?:不能|否)?|可(?:不可以|以|否)|允许|是否能|要不要)(?:先|接着|提前|现在|直接|继续|马上|开始|再){0,3}'
    r'(?:开干|开工|放行|开做|投产|生产|装配|发货|进入下|走下|交给下|往下做|干[不吗么]|沿用|用[不吗么?])|'
    r'(?:停线|停产|停机|停工|停摆|断供|断料|误工|延期|延误|延迟)(?:的?风险|的?可能|吗|[?。]|$)|'
    r'\b(?:can|could|should|may) (?:i|we) (?:still |now |already )?(?:go ahead|start|proceed|release|move on|reuse)\b|'
    r'\b(?:risk of (?:a )?(?:shutdown|line stop|delay|stoppage)|hold up (?:the )?(?:line|build|production))\b',
)

# Handover can be the occasion on which an unspecified issue was discussed.
# It does not identify that issue, or ask about the handover's current stage.
_UNRESOLVED = re.compile(
    r'(?:交接|交班|接班|会上|例会|早会|上次)[^,。?!]{0,8}(?:提到|说过|谈过|讨论过|说)的'
    r'(?:(?:那|这)(?:个|件|项|几件|几个)|问题|情况|事项|事儿)|'
    r'\b(?:points?|issues?|topics?|things?|items?|matters?|questions?|concerns?) (?:that )?'
    r'(?:(?:we|i|you|they) (?:had )?|was |were )?(?:raised|discussed|brought up|mentioned|talked about|'
    r'flagged (?:(?:during|at|in) (?:the )?)?hand[- ]?over)\b',
)


def out_of_scope(question: str) -> bool:
    """Veto unsupported constraints without deciding which read to perform."""
    q = unicodedata.normalize('NFKC', question).casefold().replace('’', "'")
    q = re.sub(r'\s+', ' ', q).strip()
    q = re.sub(r'(?<=[\u4e00-\u9fff]) +(?=[\u4e00-\u9fff])', '', q)
    return any(pattern.search(q) for pattern in (
        _OTHER_BOARD, _SUBSET, _TIME_WINDOW, _ACTION, _DECISION, _UNRESOLVED,
    ))
