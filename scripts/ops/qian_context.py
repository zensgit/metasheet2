"""Remove self-contained reporting context from an already scope-checked read.

The caller must apply scope and action checks to the original utterance.
Only closed phrases at the edges may disappear. Never split at an arbitrary
comma or use a meeting, a named owner or a previous turn to infer a subject.
"""
import re


_MEETING = r'(?:项目|生产|工程|交班|交接)?(?:晨会|早会|例会|周会|碰头会|班前会|复盘)'
_REPORT = r'(?:项目)?(?:汇报|简报|日报|周报|月报|报告)|(?:交接班?|交班)(?:记录|簿|本|情况)?'
_SPEAKER = r'(?:主管|经理|师傅|班长|项目负责人|接班的同事|会上)'
_ZH_LEAD = re.compile(
    r'^(?:'
    rf'(?:{_MEETING}|交接班?|开会)(?:前|时|上)?'
    r'(?:我|帮我|有人)?(?:要|得|想|先)?(?:捋捋|捋一?下|理一?下|过一?下|问|讲|问一?下|确认一句|核个数)|'
    r'碰个头|我(?:先)?对一?下单子|咱们?交接一?下|咱们?过一?下异常|'
    r'项目(?:经理|负责人)在等(?:结果|进度)|项目(?:要|快要|马上)收尾了|'
    r'(?:项目会|碰头会|例会|早会)(?:上)?(?:要|得)(?:说|讲|报)(?:一?下)?(?:变动|进度|备料规模)|'
    r'(?:早班|晚班|夜班|下一班)得接着跟|我(?:刚|开始)?接手跟单了?|'
    r'我(?:去|准备|正要|要)(?:挨个|逐个)?催(?:一下)?(?:回复|回音)|'
    rf'我(?:给|跟){_SPEAKER}(?:报|说)(?:个|一下)(?:规模|进度)|'
    r'我(?:好像|可能)?(?:漏记|记错)了?几(?:项|条|件)|'
    rf'我(?:刚|刚刚|才|正|正在|在|要|打算|准备)?(?:做|写|整理|准备)(?:{_REPORT}|{_MEETING})|'
    r'我(?:刚|刚刚|才)?接班了?|我(?:得|要)去交班了?|我(?:来|要)?核?对一?下交接(?:情况|记录)|'
    rf'(?:马上|快|要)?开{_MEETING}了|'
    rf'(?:{_MEETING}|开会|交班)前想(?:问问|核一?下)|'
    rf'(?:{_MEETING}|开会|会上|交班|资料交接)(?:上|时)?(?:要|得)?'
    r'(?:报(?:个数|数|进度)|用(?:一?个(?:基数|数|准数))?|说一?下|核对批数|报数用)|'
    r'我(?:先|想|要)?记个数|(?:跟|和)(?:主管|同事)对进度时要用|我好安排参会人员|'
    r'(?:本次|这次)交接(?:涉及|涵盖)的整个项目|(?:档案|备料)这块我刚接手|'
    r'(?:来|刚来)?(?:交班|接班|交接)的同事(?:问|想知道)|'
    rf'{_SPEAKER}(?:在)?(?:问|想知道|问起进度)'
    r')[，,：:。] *'
)
# Retain the object of a reported question, even if it occurs before the
# first comma. For example "主管问采购反馈，..." must keep "采购反馈".
_ZH_SPEECH = re.compile(
    rf'^(?:{_SPEAKER}(?:在)?问(?:起|到|的是)?|交接班说|交接单上|开交接会时要讲|'
    rf'(?:{_MEETING}|交班)(?:上|时)(?:我)?(?:要|想|得)(?:说一?下|讲|看|逐行过一遍))'
    r'(?=咱|本|这|当前|项目|采购|外购|买料|备料|仓库|库房|归档|存档|还有|有多少|最近|最新|因|BOM)',
    re.I,
)
_ZH_TAIL = re.compile(r'[，,] *(?:交班|汇报|例会)(?:用|要说|要用)[。.]?$')

_EVENT = (
    r'(?:(?:shift|team|handover|handoff|status|project|daily|weekly|morning) )?'
    r'(?:meeting|briefing|report|notes|log|call|update|huddle|stand-up)'
)
_EN_LEAD = re.compile(
    rf"^(?:(?:quick check )?before (?:i hand over|(?:the |our ){_EVENT})|"
    r"before i brief (?:the |our )?(?:team|line lead|shift lead)|"
    rf"i missed (?:the |our )?(?:{_EVENT}|screen share)|"
    rf"before (?:i|we) (?:give|go over) (?:the |our |my ){_EVENT}|"
    r"i(?:'m| am) (?:sizing the workload|taking over the shift)|"
    rf"(?:quick check )?for (?:my |the |our )?{_EVENT}|"
    rf"(?:i )?need (?:a|one|the) (?:figure|tally|count|number) for (?:my |the |our )?{_EVENT}|"
    r"i(?: am|['’]m) briefing the team|as i hand over this project)[,:.] +",
    re.I,
)
_EN_TAIL = re.compile(
    r' +for (?:the |our )?(?:shift |team )?hand[- ]?(?:over|off) (?:meeting|briefing|report|log)'
    r'(?=[?.] *(?:what (?:has )?changed[?])?$)|'
    rf'(?<=[?.]) +i need (?:the (?:figure|number|count) for (?:my |the |our )?{_EVENT}|'
    r'to update (?:my|the) (?:shift )?supervisor)[.]?$|'
    r' +i should quote at handover(?=[?]$)',
    re.I,
)
_COUNT_CONTEXT = re.compile(r'数|\b(?:number|figure|tally|count|quote)\b', re.I)
_COUNT_ASK = re.compile(r'多少|几[行项批件个条笔]|[总行项批条]数|\b(?:how many|total|count|number|tally)\b', re.I)
# A short follow-up such as "how many?" may depend on the removed
# clause for its subject. Leave it to the original ambiguity checks.
_SUBJECT = re.compile(
    r'采购|外购|买料|备料|确认|决定|拍板|主意|归档|留档|存档|快照|BOM|物料|零件|'
    r'现场|刷新|实时|部门|仓库|库房|'
    r'\b(?:purchas\w*|procurement|bought-in|prep(?:aration)?|decisions?|confirmation|'
    r'archiv\w*|snapshots?|parts?|components?|refresh\w*|live|handover|handoff|departments?|warehous\w*)\b',
    re.I,
)
_READ_CUE = re.compile(
    r'多少|几|哪|什么|啥|谁|是否|了吗|了没|了吧|列给|总数|行数|批数|条数|差异|差别|变化|变动|列一?下|列出|'
    r"\b(?:what|which|where|who|how many|how much|is|are|has|have|show|list|compare|count)\b",
    re.I,
)


def focus_read(question: str) -> str:
    """Return the read verbatim, with only an explicit reporting frame removed."""
    if not 0 < len(question) <= 240 or not question.isprintable():
        return question
    prefix = _ZH_LEAD.match(question) or _ZH_SPEECH.match(question) or _EN_LEAD.match(question)
    suffix = _ZH_TAIL.search(question) or _EN_TAIL.search(question)
    if not (prefix or suffix):
        return question
    start = prefix.end() if prefix else 0
    end = suffix.start() if suffix else len(question)
    core = question[start:end]
    if suffix:
        core += question[suffix.end():]  # Keep any terminal question mark.
    if not _SUBJECT.search(core) or not _READ_CUE.search(core):
        return question
    # A tally can be a separate request. Keep it unless the remaining
    # question already asks for a count of the same kind.
    frame = question[:start] + question[end:]
    if _COUNT_CONTEXT.search(frame) and not _COUNT_ASK.search(core):
        return question
    if '批数' in frame and not re.search(r'几批|多少批|批次?数', core):
        return question
    if '逐行' in frame and not re.search(r'哪(?:几|些)(?:备料)?行', core):
        return question
    return core


# Extra frames for classifier agreement only. Each alternative consumes
# an entire introductory clause. Keep appointments, messages and reports
# separate from constraints on *which* items a read should return.
_ROLE = r'(?:项目|技术|设计|生产|工程|采购|仓库|现场|车间|资料)?(?:负责人|组长|主管|经理|同事|班长|师傅|人员|员)'
_DOCUMENT = r'(?:本周|今天|今日|明天|明日|这次|本次)?(?:项目|备料|现场|工作|生产|交接|交班)?(?:概况|概览|汇报|周报|日报|月报|记录|简报|报告|纪要|报表|进度)'
_INTRODUCTION = re.compile(
    r'^(?:我(?:来|在|准备)(?:补|核对|整理)(?:零件|物料)(?:资料|档案)|'
    r"(?:i'm|i am) (?:following up|checking) with the (?:records|data|engineering) team|"
    r'按(?:当前|现在|这次)的?(?:表|看板|备料表)(?:来)?算|'
    r'我(?:来|做个|做一?下|在做|要做|准备)?交接(?:一?下|工作|记录|取数异常)?|'
    r"(?:i'm|i am) taking over for the (?:day|afternoon|morning|evening)|"
    r'(?:我在|我正|正在|我要|我得|我来)(?:对|核对|整理|准备)(?:回执|交接记录|交班本|台账|备料汇报)|'
    r'(?:今天|明天|这次)?(?:交接|交班|早会|汇报|例会)(?:时|上)?(?:要|得)(?:讲|说|带一句|报数|报个数|用)|'
    r'(?:昨天|上周|之前|刚才|今天)(?:有人问起|有人问我|没来得及看|开会说过)|'
    r'我(?:准备|打算|要)(?:去)?催(?:一下)?采购了?|'
    r'(?:会前|交班时|交班前|交接前)?我(?:这边)?(?:要|得)?(?:写|报|记)(?:一?个|下)数|'
    rf'我(?:正|在|正在|要|得)?(?:跟|和|找){_ROLE}(?:对进度|开会|碰个头)|'
    rf'(?:今天|明天|昨日|上周)?(?:{_DOCUMENT}|开会|汇报)(?:要用|用|时要用)|'
    rf'我(?:现在|刚|正|得|要|准备|正在|在)?(?:写|填|做|整理|准备|补写|编写|核对)(?:一份|个|这份)?{_DOCUMENT}|'
    rf'我(?:得|要|准备|正要|去)?(?:回复|答复|汇报给|问问){_ROLE}|'
    rf'(?:{_ROLE}|仓库|采购|车间|领导)(?:这边|那边)?(?:刚才|刚刚|刚|现在)?(?:想知道|在问|想了解|让我问问|问我|想问下|在核对|等着消息)|'
    rf'(?:今天|昨天|现在|明天|今日)?(?:{_MEETING}|会议|碰头|开会|会前|开会前|晨会|班会)(?:上|前|时)?'
    r'(?:我|先|想|要|得|请)?(?:确认下|对一下数字|报个数|提到过|第一项|核对一下|核个数|说一下)|'
    r"(?:i'm going over (?:yesterday's |the )?(?:meeting |shift )?notes|"
    r"for (?:our |my |the |today's |tomorrow's |yesterday's )?(?:(?:morning|afternoon|inventory|design|kickoff|team|project|engineering|weekly|daily|production|shift|status|progress) )?"
    r'(?:meeting|huddle|stand[ -]?up|briefing|report|review|minutes|update|slides?|notes|handover log)|'
    r"i(?:'m| am) (?:preparing|writing|checking|reconciling|filling in|updating) (?:the |my |our )?"
    r"(?:(?:figures|numbers|notes) for )?(?:shift |team )?(?:handover|hand-over|report|minutes|briefing|meeting)"
    r"(?: log| notes| form| book| report| sheet)?|"
    r'before we (?:wrap up|start|finish|hand over)))'
    r'[,.:。] *',
)


# A statement of which snapshots are on screen can supply the subject
# for an immediate comparison. Keep the entire subject for scope checks.
_COMPARISON_LEAD = re.compile(
    r"^(i(?:'m| am) (?:checking|looking at|reviewing) the (?:two latest|last two|latest two) "
    r"(?:archives|archive batches|snapshots)|i (?:just )?refreshed the live (?:sheet|data|board))"
    r"\. +(?=what(?:'s| is| has)? (?:changed|different)|(?:is|was) (?:anything|there) )",
)


def reporting_read(question):
    """Recognize a read within a report without discarding any free text."""
    # Only a named buying team can supply the antecedent of a reply.
    # Keep the subject when dropping the meeting context.
    q = re.sub(r'^我(?:要|准备|打算)?(?:跟|和)(采购|外购)(?:部|组)?(?:碰个头|开会|对进度)[,。] *'
               r'((?:现在|目前)?(?:还在|还|仍在)?等着?)他们(?=的?(?:答复|回复|反馈|回信))', r'\2\1', question)
    q = re.sub(r"^(?:i'm|i am) (?:about to meet|meeting) with (purchasing|procurement)[.,] +"
               r"((?:how many|which) (?:replies|responses|answers) are we (?:still )?waiting for from )them(?=[?.! ]*$)",
               r'\2\1', q)
    q = _INTRODUCTION.sub('', q, count=1)
    # A report heading can be followed directly by a read. Consume
    # neither an arbitrary person nor a time window from the read.
    q = re.sub(r'^for (?:the |our |my )?(?:morning |afternoon |shift |team |progress )?'
               r'(?:meeting|handover|report|briefing) (?=i need (?:a |the )?(?:count|list|total))', '', q)
    q = re.sub(r'^(?:交接|交班|例会|早会)(?:时|上)(?:要|得)(?:讲|说|提|报)(?=最近|最新|这次|这单)', '', q)
    q = _COMPARISON_LEAD.sub(r'\1, ', q)
    # A trailing purpose is removable only after an independent question.
    # A time window inside the actual read must remain intact.
    if _SUBJECT.search(q) and (_READ_CUE.search(q) or re.search(r'\bdifferences? between\b', q)):
        q = re.sub(r'[,。?]我(?:跟|和|拿)(?:台账|记录|报表|交接单)(?:核对|对)一?下[。.! ]*$|'
                   r'(?<=[?。])我(?:来|要|好|得|去)?(?:报|记|填|汇报)一?下[。.! ]*$|'
                   r" for (?:my |our |the |today's |tomorrow's )?(?:shift |team |project )?"
                   r'(?:hand[- ]?over|notes|meeting|stand[- ]?up|report|briefing)(?: notes| log| book)?(?=[.?! ]*$)', '', q)
    if not _SUBJECT.search(q):
        return question
    return q
