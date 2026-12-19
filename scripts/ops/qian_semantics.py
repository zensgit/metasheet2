"""Qian's provider-independent prompt boundary, business vocabulary and vote checks."""
import hashlib
import json
import re
import unicodedata
from typing import NamedTuple

from qian_read_scope import out_of_scope

# Bind to the question-only templates in stock-preparation-intent.ts and
# routes/business-assistant.ts. Unknown templates, including row prompts, fail closed.
TEMPLATES = {
    '52fc6fa5ecf233b59a2d4a02b7f46a2c38bc975a2f173b54971c37f3f13d92ef': 'brief',
    'de1c70d168c2a1f0cfb5a3bf59e0a1b0c298787f305890e50eb51214070fdc9d': 'board',
    '305a842e3f786cce65d062b1203b0d92afc255e939fd21f84469bee4e3c0a65a': 'view',
}
BOARD_LABELS = dict(zip('ABCDEFGHIJKZ', (
    'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
    'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
    'missing_components', 'handoff_status', 'warehouse_status', 'clarify',
)))
PURCHASE_LABELS = {key: BOARD_LABELS[key] for key in 'ABZ'}
PURCHASE_PROMPT = '采购分类 A没回复 B未完成 Z其他、限定或操作。只答字母:'
PURCHASE_TOPIC = re.compile(
    r'采购|外购|外采|买料|请购|供货商|供应商|物料|外协|订货|下单|采购单'
    r'|\b(purchas\w*|procur\w*|buy\w*|po|supplier\w*|vendor\w*|order\w*|sourcing)\b', re.I,
)
REPLY = re.compile(
    r'回[应复音话信答覆馈执]|答复|反馈|答信|表态|没回|未回|没答|未答|没给.{0,4}说法'
    r'|\b(repl\w+|responses?|respond\w*|answer\w*|feedback|unanswered|heard back|hear back|got back|gotten back)\b', re.I,
)
COMPLETION = re.compile(
    r'完成|完结|办完|勾选|做完|办结|搞定|收尾|打勾|没勾|未勾|结案'
    r'|\b(complet\w*|incomplete|finish\w*|unfinished|marked|checked|unchecked|unticked|done|tick\w*)\b', re.I,
)
BRIEF_ACTIONS = {
    'overdue': [
        '优先核实逾期项的新交期。',
        '请先跟进逾期物料的交期。'
    ],
    'soon': [
        '优先确认近期到期物料的交付安排。',
        '请先核对近期交付计划。'
    ],
    'verify': [
        '先补核交期和采购状态。',
        '请先核实记录中的不确定项。'
    ],
    'waiting': [
        '优先跟进尚未回复的采购项。',
        '请先核对未回复物料的进展。'
    ],
    'routine': [
        '按计划核对后续采购进度。',
        '继续跟踪采购进展。'
    ]
}
VIEW_LABELS = {'A': 'view_count', 'B': 'blank_table', 'Z': 'clarify'}
BOARD_PROMPT = '分类: A未回复/no reply B未标记采购完成/not marked purchased C有效行数 D待确认 E归档批数 F改版复核 G现场变更 H归档差异 I缺件 J交接 K仓库完成 Z其他、写入、附加条件或歧义。只答字母：'
VIEW_PROMPT = '仅分类 A当前视图记录总数 B设计空白表 Z其他、含筛选或复制数据。只答字母：'


CHAT_PREFIX = 'Qian general chat v1.'


class GeneralChat(NamedTuple):
    """Only text pairs are accepted. Roles and instructions belong to the bridge."""
    question: str
    history: tuple
    limit: int


def chat_text(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value.encode('utf-16-le')) > limit * 2:
        raise ValueError()
    folded = unicodedata.normalize('NFKC', value)
    if re.search(r'<\||\|>|</?think\b|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]', folded, re.I):
        raise ValueError()
    return value.strip()


def chat_request(data, limit):
    if not isinstance(data, dict) or set(data) != {'question', 'history'}:
        raise ValueError()
    turns = data['history']
    if not isinstance(turns, list) or len(turns) > 3:
        raise ValueError()
    pairs = []
    for turn in turns:
        if not isinstance(turn, dict) or set(turn) != {'question', 'answer'}:
            raise ValueError()
        pairs.append((chat_text(turn['question'], 400), chat_text(turn['answer'], 1200)))
    return GeneralChat(chat_text(data['question'], 400), tuple(pairs), min(limit, 144))


def validated_prompt(body, alias):
    if set(body) != {'messages', 'model', 'max_tokens'} or body['model'] != alias:
        raise ValueError()
    messages = body['messages']
    if not isinstance(messages, list) or len(messages) != 1 or set(messages[0]) != {'role', 'content'} or messages[0].get('role') != 'user':
        raise ValueError()
    prompt = messages[0]['content']
    if not isinstance(prompt, str):
        raise ValueError()
    if type(body['max_tokens']) is not int or body['max_tokens'] < 1:
        raise ValueError()
    prefix, _, encoded = prompt.rpartition('\n')
    if prefix == CHAT_PREFIX:
        return None, chat_request(json.loads(encoded), body['max_tokens'])
    kind = TEMPLATES[hashlib.sha256(prefix.encode()).hexdigest()]
    question = json.loads(encoded)
    if not isinstance(question, str) or not 0 < len(question.strip()) <= 1000:
        raise ValueError()
    if kind == 'brief':
        options = BRIEF_ACTIONS[question]
        return options, '采购建议首字：' + question
    if kind == 'board':
        return board_task(question)
    if kind == 'view':
        return VIEW_LABELS, VIEW_PROMPT + encoded
    raise ValueError()


def board_task(question):
    encoded = json.dumps(question, ensure_ascii=False)
    if PURCHASE_TOPIC.search(question) or REPLY.search(question) or COMPLETION.search(question):
        if not re.search(r'仓库|交接|归档|变更|改版|缺件|\b(warehouse|archive|handoff|bom)\b', question, re.I):
            return PURCHASE_LABELS, PURCHASE_PROMPT + encoded
    return BOARD_LABELS, BOARD_PROMPT + encoded


# Only an unambiguous, whole read about an unchecked completion field may
# correct a model vote for "reply". Never drop a trailing filter or action.
UNCHECKED_READ = re.compile(
    r'(?:这单|本单|当前项目|这个项目)?(?:还)?有(?:几|多少)[行条项](?:外购件|外购项)?'
    r'(?:还)?(?:没|未)打上采购完成的[勾钩][？?]?'
    r'|采购完成(?:标记|栏|列|复选框)(?:还)?(?:空着|没勾选|没打勾)的(?:外购|采购)(?:行|项|件)有(?:多少|几)[行条项][？?]?'
    r'|(?:外购|外购件|外购项)(?:里|中)(?:还)?有哪些采购(?:还)?(?:没|未)(?:结束|收尾|完成|办结)的(?:条目|行|物料)[？?]?'
    r'|(?=.*(?:哪|多少|几[行项条]|数数|数一下|找出|列出|看看))'
    r'(?:(?:这个|本|当前)项目的?|现在|目前|(?:我|帮我)?看(?:一下|下)进度[，,])?'
    r'(?:(?:能|可以)?帮我)?(?:数数|数一下|找出|列出|看看|把)?'
    r'(?:(?:还)?有(?:几|多少)[项行条]|哪些)?(?:外购件|外购清单里|外购项)?的?'
    r'(?:(?:还)?(?:未|没)(?:勾选?|标记|标成)采购完成|'
    r'[“"]?采购完成[”"]?(?:(?:这|那|的)?(?:个框|一?[栏列]|框|复选框))?'
    r'(?:到现在也|还有多少行|还)?(?:没|未)(?:打勾|勾选?|选上|勾上))'
    r'(?:的(?:行|条目|物料)?|的还?有(?:哪?几|多少)[项行条]|的是?哪些(?:行|物料|项)?)?(?:调出来看看|列出来)?吗?[？。?]?'
    r'|(?:count|list|show|which|how many) (?:the )?(?:purchase|purchasing|procurement) (?:lines|rows|items) '
    r'with (?:their |the )?completion (?:box|boxes|checkboxes) (?:still )?(?:unticked|unchecked)[?.]?'
    r'|(?:(?:can|could) you )?(?:bring up|pull up|show|list) (?:the )?(?:rows|lines|items) '
    r'where (?:nobody|no one) (?:has )?(?:ticked|checked) (?:the )?(?:purchase|purchasing) complete(?: (?:box|checkbox))?[?.]?',
    re.I,
)

# Explicit scope, historical comparisons, aggregation and mutations all need
# more context than the board's two purchase filters can represent.
EXTRA_SCOPE = re.compile(
    r'预算|花多少|多少钱|单价|费用|总价|合计金额|本月|上月|今天|交接|催|本周|上个|其他项目|别的项目|每个项目|以外|数量|金额|多少件|不同的|预计|要不要|'
    r'都填|填成|填入|填上|填为|标为|标记为已|设为|取消|排除|不要|不是|清空|都勾|催下|仓库|已经|有填写|'
    r"\b(?:exclude|no longer|open purchase|quantity|exceeds|today|due by|add up|remind|chase|suppliers|how long|who owns|as of|next|last|this week|over a week|already|engineering|warehouse|"
    r"(?:unticked|unchecked|incomplete|unfinished|unanswered) (?:for|by|from|before|after) (?!this (?:job|project)\b)\w+|"
    r"other project|each|distinct|different|including|assigned|rank|total value|spend|cost|average|"
    r"group|grouped|sort|sorted|summarize|aggregate|per buyer|by buyer|budget|break down|skip|by vendor|how many times|put|tick off|archived)\b|"
    r"\b(?:mark|set|change|fill|remove) (?:the|all|those|these|every|my|our|any|each|unfinished|incomplete|empty)\b",
    re.I,
)


# A model can confuse a missing reply with a missing completion mark.
# Permit correction only on a full, single-status read with a procurement
# subject. Unknown qualifiers and write verbs must never be stripped.
PENDING_ZH = re.compile(
    r'(?:(?:这|这个|当前|本)项目(?:里|中|的)?|本单|这单里?|目前|现在)?'
    r'(?:请|帮我|麻烦)?(?:查一下|列出|找出|看看|统计|数一下)?'
    r'(?:采购还有(?:几|多少)[条行项]没(?:收尾|办好)|哪些采购项还?没(?:办好|办完|完成)'
    r'|(?:外购件?|物料|明细)?(?:还没(?:标记|勾选)采购完成|采购(?:完成(?:这|那)?(?:一?栏|列|框|复选框)?'
    r'(?:还)?(?:未|没)(?:打勾|勾选|选中|勾上)|(?:还|尚|仍|到现在还)?(?:未|没|没有)'
    r'(?:收尾|办好|办完|办结|完成|完结|搞定))))'
    r'(?:的(?:外购件|采购项|物料|记录|条目|明细|行|料)?)?'
    r'(?:还?有(?:几|多少)[行项条]|一共(?:有)?(?:几|多少)[行项条]|有?哪些|是哪几条|能列一下吗)?[？?。]?'
)
# Restrict lead-ins to the current project. A dated or named project
# must remain in the original question and cannot authorize a correction.
CURRENT_READ = r'(?:(?:for |on )this (?:job|project), |right now, )?(?:how many|which|show|list) (?:the )?'
PENDING_EN = re.compile(
    CURRENT_READ + r'(?:rows|lines|parts|items) '
    r'(?:(?:are )?(?:still )?(?:left for|waiting for|need) (?:purchasing|procurement|buyers) to (?:finish|wrap up)'
    r'|(?:are )?(?:still )?(?:not marked (?:complete|done)|unfinished) by (?:purchasing|procurement|buyers)'
    r'|(?:still )?await (?:procurement|purchasing) completion'
    r'|are (?:still )?unfinished on the (?:purchasing|procurement) side'
    r'|(?:have|with) (?:the )?(?:purchase|procurement) completion (?:box|checkbox) (?:still )?unchecked)[?.]?', re.I,
)
REPLY_EN = re.compile(
    CURRENT_READ + r'(?:purchasing |purchase )?'
    r'(?:rows|parts|items|lines) (?:have we heard nothing back from procurement about'
    r'|have heard nothing back from (?:purchasing|procurement|our buyers)'
    r'|(?:still )?lack a (?:reply|response) from (?:our buyers|purchasing|procurement)'
    r'|are (?:still )?waiting for (?:purchasing|procurement|our buyers) to (?:respond|reply)'
    r'|(?:are )?(?:still )?missing a (?:procurement |purchasing )?(?:response|reply)'
    r"|(?:our )?(?:buyers|purchasing|procurement) (?:haven't|hasn't) responded to yet"
    r'|(?:has|have) (?:procurement|purchasing|our buyers) yet to get back to us about)[?.]?', re.I,
)


def pending_read(question):
    return PENDING_ZH.fullmatch(question) or PENDING_EN.fullmatch(question)


# A language model is allowed to suggest a read, never to reinterpret
# a mutation, a comparison across projects, or an inventory decision as one.
UNSUPPORTED = re.compile(
    r'其他项目|不同项目|各个项目|全公司|别的项目|另一个项目|全部项目|所有的项目|项目之间|各项目|其他的项目'
    r'|转发|发送|发给|提交|删掉|改为|改成|修改|更新为|清空|移除|勾上去|标记为已|设置为|创建|新增|导出|审批|批准|通知|催促|取消'
    r'|要不要|该不该|能否采购|是否采购|采购决策|欠料|缺库存|库存|缺货|存量|够不够|余量|现货|上批|前一批'
    r'|按.{1,8}(?:分组|汇总|统计|排名)|仅看|只查|仅查|单价|金额|价格|花费|截止日期|下个月|本月|下周|本周|明天'
    r'|\b(?:write|modify|remove|submit|approve|email|forward|export|edit|other projects?|another project|all jobs|stock levels?|in stock|place an order|buy more)\b',
    re.I,
)


PENDING_CHECK = re.compile(
    r'(?:which|how many|what) (?:items|parts|rows|lines) are (?:the |our )?'
    r'(?:buyers|purchasing|procurement) yet to (?:check|tick) off as (?:complete|done)[?]?', re.I,
)


def checked_intent(intent, question):
    if UNSUPPORTED.search(question):
        return 'clarify'

    # Distinguish a question about outstanding checks from "check off ..."
    # as an instruction. Require the buyer, row noun and entire predicate.
    if intent == 'unfinished_purchases' and PENDING_CHECK.fullmatch(question.strip()):
        return intent
    # Never turn a decision, mutation or extra scope into a broader read.
    if re.search(
        r'应该|建议|值得|下单|补货|库存|库里|跨项目|几个项目|上回|昨天|按供应商|只看|统一填|勾去掉|删除|写入|修改|催单|供应商分|分组|按.{1,8}排序|只列|前[一二三四五六七八九十0-9]|逾期|上次|上一批|上周|其它项目|所有项目|一起统计|有回复但|全部改'
        r'|\b(should|reorder|short on|clear|delete|update|overdue|first \w+|last (row|week|time)|across|check off|by supplier|group by|sort by|only|previous|inventory|yesterday|shortage|prior batch|all projects|send|cancel)\b',
        question, re.I,
    ):
        return 'clarify'
    if intent not in ('unanswered_purchases', 'unfinished_purchases'):
        return intent
    if EXTRA_SCOPE.search(question) or re.search(
        r'下周|月底|交货|批量|最早|催一催|交期|预计到货|承诺日期|\b(?:delivery date|amount|currency|CNY|USD)\b', question, re.I,
    ):
        return 'clarify'
    if pending_read(question.strip()):
        return 'unfinished_purchases'
    if REPLY_EN.fullmatch(question.strip()) and PURCHASE_TOPIC.search(question):
        return 'unanswered_purchases'
    if intent == 'unanswered_purchases' and UNCHECKED_READ.fullmatch(question.strip()):
        return 'unfinished_purchases'
    if re.search(r'\black(?:ing)?\b', question, re.I):
        if intent == 'unanswered_purchases' and re.fullmatch(
            r'(?:which|what|how many|list|show)(?: of)? (?:the |our )?(?:purchased |purchase |procurement )?'
            r'(?:parts|items|rows|lines|purchases) (?:still )?lack(?:ing)? a (?:reply|response) '
            r'from (?:the |our )?(?:buyers?|purchasing|procurement)[?.]?', question.strip(), re.I,
        ):
            return intent
        return 'clarify'
    # Keep additional colloquial evidence confined to the purchase vote.
    # Do not change which questions are sent to the compact classifier.
    if intent == 'unfinished_purchases' and re.fullmatch(
        r'(?:目前|现在|当前)?采购(?:还|仍)?在(?:办理|处理)中的(?:物料|明细|外购件|行)(?:有)?(?:哪些|几条|多少行)[？?]?'
        r'|(?:for this (?:job|project), )?(?:how many|which) (?:external )?purchases '
        r'(?:are (?:still )?waiting (?:for completion|to be (?:finished|completed))|have yet to be marked (?:complete|done))[?]?'
        r'|(?:please )?(?:show(?: me)?|list) (?:the )?(?:parts|rows|items|lines) for which '
        r'(?:procurement|purchasing) is still in progress[?.]?'
        r'|(?:list|show|which) (?:the )?(?:parts|rows|items) (?:that )?(?:still )?need (?:procurement|purchasing) to (?:wrap up|finish)[?.]?',
        question.strip(), re.I,
    ):
        return intent
    reply = REPLY.search(question) or re.search(r'采购(?:还|仍)?没给(?:消息|答复)', question)
    completion = COMPLETION.search(question)
    if intent == 'unanswered_purchases' and reply and not completion and re.search(
        r"没|未|等|待|空|留白|无|缺|\b(?:no|not|without|blank|empty|missing|waiting|awaiting|haven't|hasn't|unanswered|nothing)\b",
        question, re.I,
    ):
        return intent
    if intent == 'unfinished_purchases' and completion and not reply and re.search(
        r"没|未|待|无|还差|空白|\b(?:not|no|nobody|never|without|missing|incomplete|unfinished|unchecked|unticked|haven't|hasn't|don't|left|need|awaiting)\b",
        question, re.I,
    ):
        return intent
    return 'clarify'


# Remove introductory wording only for inference. Scope checks always use
# the original question, even when the classifier sees a shorter version.
INTRO = re.compile(
    r"^(?:i (?:just )?need a (?:number|count)[.]\s+|(?:can|could|would) you (?:please )?(?=show |list |count |pull up )|"
    r"for (?:this|the current) (?:project|job),\s+|(?:麻烦你?|请问|能不能|帮我|我想看看|我看下进度|我报个数就行)[，, ]*)",
    re.I,
)


def inference_prompt(labels, prompt):
    if labels is not PURCHASE_LABELS:
        return prompt
    question = json.loads(prompt[len(PURCHASE_PROMPT):])
    # Canonicalize only complete questions about a single unmarked field.
    # Never reduce a request carrying a supplier, date, amount or instruction.
    if pending_read(question.strip()):
        return PURCHASE_PROMPT + '"采购未完成？"'
    if REPLY_EN.fullmatch(question.strip()) and PURCHASE_TOPIC.search(question):
        return PURCHASE_PROMPT + '"采购未回复？"'
    if UNCHECKED_READ.fullmatch(question.strip()):
        return PURCHASE_PROMPT + '"采购完成没勾选？"'
    shortened = INTRO.sub('', question, count=1)
    if shortened == question or not shortened.strip():
        return prompt
    return PURCHASE_PROMPT + json.dumps(shortened, ensure_ascii=False)


def choices_for(labels):
    if isinstance(labels, list):
        options = {sentence[0]: sentence for sentence in labels}
        if len(options) != len(labels):
            raise ValueError()
        return options
    return labels


def board_question(labels, prompt):
    if labels is BOARD_LABELS:
        prefix = BOARD_PROMPT
    elif labels is PURCHASE_LABELS:
        prefix = PURCHASE_PROMPT
    else:
        raise ValueError('not a board task')
    if not prompt.startswith(prefix):
        raise ValueError()
    return json.loads(prompt[len(prefix):])


# Extra vetoes also apply to non-procurement votes. They never upgrade a
# clarification to a read or replace one operation with another.
EXTRA_CONSTRAINT = re.compile(
    r'\b(?:clear|update|reset|erase|uncheck|untick|unset|wipe|undo|reopen|toggle|revoke|turn (?:off|on))\b'
    r'.{0,72}\b(?:warehouse|purchas\w*|checks?|checkbox(?:es)?|boxes|marks?|flags?|completion|status|rows?|entries)\b'
    r'|(?:^|\b(?:please|you|then|and) )\s*(?:tick|check|complete) (?!whether|if\b).{0,56}'
    r'\b(?:checks?|checkbox(?:es)?|box|boxes|flags?)\b|'
    r'多个项目|项目之间|跨.{0,4}项目|(?:两个|三个|各个|每个|其余|别的|其他|其它|别家|另.{0,3}个)项目'
    r'|\b(?:group|sort|break down|filter|split)\b.{0,80}\b(?:by|according to)\b'
    r'|(?:刚才|上次|前面|之前)(?:的)?(?:那|这|上)?(?:一|几)?(?:份|项|个|次)?(?:结果|回答|答复|列表|清单)'
    r'|(?:^|[，。！；,;!]|请|麻烦|帮忙|帮我|替我|给我|顺便|统一|都|批量|全部|你现在|立即|马上|现在就|需要你)\s*'
    r'(?:勾选|打[勾钩]|勾上)(?=.{0,24}(?:仓库|库房|采购|外购|完成|字段|选框|物料|记录|标记))'
    r'|(?:把|将).{0,16}(?:批次|这批|该批|当前批|备料单)(?:也|都|直接|全部)?(?:归档|存档)(?:吧|吗|一下|了|[。？?!！]|$)'
    r'|(?:^|[,.。!！;；]|请|帮我|替我|直接|现在就?|立刻|马上|立即|先|再|开始)\s*'
    r'(?:执行|运行|应用|确认|批准|提交|撤回|重跑|启动|发起).{0,20}(?:刷新|同步|拉取|变更)(?![\w ]*是否)'
    r'|(?:请|帮我|替我|直接|现在就?|马上|立刻|立即)\s*(?:刷新|同步|拉取)(?:当前|现场|看板|数据|项目)'
    r'|(?:刷新|同步|拉取)(?:计划|提议|变更).{0,8}(?:执行掉|执行一下|执行吧|跑一下|应用掉)'
    r'|\b(?:run|execute|apply|launch|start|confirm|trigger|retry|accept|approve)\s+'
    r'(?:(?:the|our|this|current|latest|proposed|live|board|project|data)\s+){0,6}(?:refresh|sync|pull)\b'
    r'|(?:帮我|替我|请|直接|批量).{0,40}(?:建档|入库)(?:吧|去|一下|[。！!？?]|$)'
    r'|(?:发起|启动|开启|撤销|终止).{0,20}(?:交接|流转|审批|移交|复核)'
    r'|(?:替我|帮我|请|直接|批量|全部|统一)\s*(?:通过|批准|同意).{0,24}(?:复核|审批|审核|申请)'
    r'|同时(?:还|也)?想(?:看|了解|查|知道)|(?:和|与|及).{1,30}(?:放在一起|一起列|一并显示)'
    r'|\b(?:start|initiate|launch|cancel|revert|undo|approve|accept|fill in)\b.{0,46}'
    r'\b(?:handoff|handover|review|approval|refresh|replies|responses|decisions?)\b'
    r'|\b(?:active (?:rows|lines)|pending decisions?|review candidates?) and '
    r'(?:(?:the|current) )*(?:archive\w*|warehouse|handoff|handover|purchas\w*|changes?|missing (?:bom|parts?))\b'
    r'|(?:这|那)(?:几|一)?(?:条|些|项|个)(?:现在|目前|到底)?(?:怎么样|如何|什么情况)'
    r'|(?:把|直接).{0,40}(?:打勾|勾上|打钩|勾选|填好|填入|改掉|删掉|标成|重置|设成|清掉|提交|确认掉)'
    r'|(?:勾上|填上|标好|完成掉|改掉)(?:吧|去|一下|[！!]$)'
    r'|供应商(?:名称)?(?:是|为|叫|[:：]|[“"‘\x27])|[“"‘\x27].{1,64}[”"’\x27](?:的)?(?:外购|采购|供应商)'
    r'|(?:以及|同时|并且|另外|和(?=再|哪|多少|几|查|列|统计)).{0,6}(?:哪些|多少|几条|几行|几个|查查|列出|统计|告诉我)'
    r'|\b(?:multiple projects|both projects|mark as|set to|followed by|including only)\b', re.I,
)


def scoped_vote(intent, question):
    return 'clarify' if EXTRA_CONSTRAINT.search(question) else intent


def decode(labels, prompt, token):
    # Models vote on a closed set. Only local code may emit the full answer.
    if isinstance(labels, list) and token not in choices_for(labels):
        raise ValueError()
    intent = choices_for(labels)[token]
    if labels is BOARD_LABELS or labels is PURCHASE_LABELS:
        question = board_question(labels, prompt)
        if out_of_scope(question):
            return 'clarify'
        return scoped_vote(checked_intent(intent, question), question)
    return intent
