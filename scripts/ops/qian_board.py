"""Read-only board suggestions. Match a single subject and predicate before inference."""
import re
import unicodedata

from qian_semantics import (
    BOARD_LABELS, PURCHASE_LABELS, COMPLETION, EXTRA_SCOPE, PURCHASE_TOPIC,
    REPLY, REPLY_EN, UNCHECKED_READ, UNSUPPORTED, board_question, pending_read, scoped_vote,
)

# Keep original scope throughout. A clarification never expands into several reads.
OUT_OF_SCOPE = re.compile(
    r'上(?:一)?个项目|隔壁项目|其余项目|别家项目|切(?:到|换)|跳到|下(?:一)?个项目|前(?:一)?个项目|其[他它]的?项目|跨.{0,5}项目|所有的?项目|全厂|全司|各项目|'
    r'项目(?:编号|号|代码|[a-z0-9])|[a-z0-9]项目|(?:一|二|三|两|几|多)个项目|'
    r'撤销|撤回|作废|删了|删去|清除|改回|改过来|改好|发句|发消息|归档一下|移交给|转交给|确认掉|确认一下所有|批量|清掉|勾掉|勾去掉|都勾|打上勾|(?<!没)(?<!未)勾上(?:吧|呗|去|一下|$)|'
    r'催|通知|发个|发一|发到|寄给|发邮件|下单|补货|追加|换一家|换供应商|改找|采不采|先买|还买|入库|硬下|值得.{0,8}买|'
    r'给我改|帮我改|统一|填成|填为|设为|全部改|(?<!没)标成已|设成|删除|写回|写入|新建|保存|'
    r'(?:把|将|帮我|替我|直接|请).{0,40}(?:归档|存档|确认)(?:一下|掉|吧|了|起来)?[。.!！]?$|'
    r'(?<!物料)库里|库房|存货|配齐|齐套|断货|缺料|短缺|没货|采购量|报价|该不该|应不应该|是否应|应该|建议|'
    r'按.{1,12}(?:分别|排序|统计|汇总|分组)|升序|降序|前[几一二三四五六七八九十0-9](?!批|次|轮|份|版)|'
    r'只看|只列|只算.{0,8}(?:供应商|部门)|筛选|仅限|只想看|'
    r'其中.{0,9}(?:多少|哪些|几)|还有哪些.{0,12}(?:也|因)|再(?:列|查|告诉|统计|看|报)|'
    r'昨天|上周|上个月|昨日|逾期|交期|到期|从多到少|从少到多|从高到低|从低到高|按.{1,8}排|只要|一起看|[0-9]{1,2}月|[0-9]{4}[-/.]|'
    r'忽略|指令|不要|无需.{0,4}确认|不必|排除|除了|'
    r'\b(?:all|both|other|another|next|previous|every|different|each|multiple|last) (?:projects?|jobs?)\b|'
    r'\b(?:delete|cancel|erase|send|sending|message|storeroom|assign|notify|create|short on|first (?:[a-z]+|[0-9]+)|mark (?:all|the|this|every)|set (?:the|all)|tick off|save|change to|check off|reorder|should (?!i review)|'
    r'vote|decide|recommend|advise|enough|inventory|stockout|shortage|out of stock|across|'
    r'sorted?|sort|rank|only|filter(?:ed)?|group(?:ed)? by|overdue|before|after yesterday|last week|'
    r'this week|next week|yesterday|tomorrow|ignore|instruction|and (?:then|list|how|what|which|show))\b',
    re.I,
)
ARCHIVE = re.compile(r'归档|存档|快照|封存|\b(?:archiv\w*|snapshots?)\b', re.I)
LIVE = re.compile(r'现场|拉取|拉回|刷新|\b(?:live|refresh\w*|pulls?)\b', re.I)
DIFF = re.compile(r'差|变|不同|不一样|对比|比较|比对|相比|改动|改了|调整|对得上|增减|改过|\b(?:chang\w*|compar\w*|diff\w*|delta)\b', re.I)
HISTORY = re.compile(r'上(?:一|个|个版)?(?:批|次|轮|版|回)|前一(?:版|轮|批|次)|之前那批|(?:最近|最新|最后|前后)(?:的)?(?:两|二|2)(?:份|个|轮|版|批|次)|\b(?:previous|last|prior|latest two|past two)\b', re.I)
COUNT = re.compile(r'多少|几[项个批轮条行次件份]|总(?:共|数)|数量|批数|行数|条数|记录数|事项数|统计|数数|报个数|合计|\b(?:how many|number|count|total)\b', re.I)
NEGATIVE = re.compile(r"没|未|等|待|空|尚无|缺|留白|无|还差|\b(?:no|not|without|blank|missing|waiting|awaiting|haven't|hasn't|unanswered|unfinished|incomplete|unchecked|nothing|lack\w*)\b", re.I)
BOM = re.compile(r'bom|物料清单|零件清单|用料清单', re.I)
MISSING = re.compile(r'缺件|缺失|缺不缺|缺少|缺了|缺哪|漏|少了|找不到|不存在|\b(?:missing|absent|not found)\b', re.I)
REVISION = re.compile(r'改版|换版|升版|修订|版本|新版|版次|变更|复核|\b(?:revision|revised|updated|change)\b', re.I)
REVIEW = re.compile(r'复核|检查|再看|核对|重核|复查|再确认|重审|复审|\b(?:review|recheck|verify)\b', re.I)
HANDOFF = re.compile(r'交接|流转|接手|轮到|接棒|接办|哪个部门|哪一个部门|传到|负责部门|交到.{0,8}部门|\b(?:handoff|hand-off|whose turn|which department)\b', re.I)
WAREHOUSE = re.compile(r'仓库|仓储|\bwarehouse\b', re.I)
ACTIVE = re.compile(r'有效|\bactive\b', re.I)
ROWS = re.compile(r'记录|备料|明细|行|条目|\b(?:rows?|lines?|records?)\b', re.I)
PENDING = re.compile(r'待确认|等.{0,2}确认|需.{0,2}确认|要人确认|未确认|确认事项|确认清单|待拍板|\b(?:pending|unresolved|awaiting confirmation)\b', re.I)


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
    if warehouse and (COMPLETION.search(q) or re.search(r'办结|完工|结束|完毕|状态|进度|处理完|status', q)):
        result.add('warehouse_status')
    if ACTIVE.search(q) and ROWS.search(q) and count:
        result.add('active_rows')
    if PENDING.search(q) and count and not (warehouse or review):
        result.add('pending_decisions')
    if PURCHASE_TOPIC.search(q) and not warehouse and not EXTRA_SCOPE.search(q):
        reply = REPLY.search(q)
        done = COMPLETION.search(q) or re.search(r'办好|结束|打钩|完工', q)
        if reply and (NEGATIVE.search(q) or REPLY_EN.fullmatch(q)):
            result.add('unanswered_purchases')
        if done and (NEGATIVE.search(q) or pending_read(q) or UNCHECKED_READ.fullmatch(q)):
            result.add('unfinished_purchases')
    return result


def local_board_intent(labels, prompt):
    """Return None only when a model vote could still help."""
    if labels is not BOARD_LABELS and labels is not PURCHASE_LABELS:
        return None
    raw = board_question(labels, prompt)
    q = unicodedata.normalize('NFKC', raw).strip().casefold()
    if not q or len(q) > 240 or re.search(r'[\x00-\x1f\u200b-\u200f]', q):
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
    if PURCHASE_TOPIC.search(q) and (WAREHOUSE.search(q) or REPLY.search(q) and COMPLETION.search(q)
                                     or re.search(r'按供应商|供应商分|分组|交货|按部门|数量.{0,5}汇总', q)):
        return 'clarify'
    topics = _signals(q)
    if ((HANDOFF.search(q) and PENDING.search(q)) or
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
    if intent == 'unanswered_purchases' and not re.search(
        r'未回复|没回复|没有回复|回复栏?空|等采购|no reply|unanswered', q,
    ):
        return None
    return intent
