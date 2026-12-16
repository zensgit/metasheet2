"""Generate new synthetic, bilingual test packets for the assistant's offline scorers.

Every sentence comes from the grammar or paired examples below. No training data,
captured responses, live services or earlier question packets are inputs. These
fixtures exercise the scoring contracts and do not measure field accuracy.
"""

import argparse
import hashlib
import itertools
import json
import re
import unicodedata
from collections import Counter
from pathlib import Path


INTENTS = (
    'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
    'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
    'missing_components', 'handoff_status', 'warehouse_status',
)

EARLY = ('ambiguous_previous_batch', 'compound_or_filtered', 'cross_project',
         'inventory_shortage', 'procurement_decision', 'write')
LATER = ('ambiguous', 'compound', 'decision', 'filter', 'scope', 'write')

# Format: ID prefix, total questions, supported cases per intent, English counts
# in INTENTS order, clarification categories, then (Chinese, English) per category.
SUITES = {
    '43-blind': ('p43', 100, 6, (1,) * 11, EARLY,
                 ((3, 1), (6, 1), (6, 1), (3, 1), (4, 1), (6, 1))),
    '43-holdout': ('h43', 50, 3, (1,) * 11, EARLY,
                   ((3, 0), (3, 1), (2, 1), (2, 0), (1, 1), (2, 1))),
    '44-blind': ('q44', 200, 12, (4, 3, 3, 3, 3, 3, 3, 4, 3, 3, 3), EARLY,
                 ((7, 2), (15, 4), (8, 2), (7, 2), (7, 2), (9, 3))),
    '45-blind': ('q45', 300, 18, (5, 6, 4, 4, 3, 5, 4, 6, 6, 3, 4), LATER,
                 ((12, 3), (13, 3), (13, 6), (14, 4), (12, 4), (13, 5))),
    '46-blind': ('q46', 500, 30, (8, 8, 8, 8, 8, 8, 8, 8, 7, 7, 7), LATER,
                 ((20, 7), (21, 7), (22, 6), (22, 7), (22, 6), (23, 7))),
    '50-blind': ('q50', 500, 30, (9, 9, 7, 6, 6, 8, 8, 8, 8, 7, 6), LATER,
                 ((22, 6), (21, 7), (22, 6), (20, 8), (21, 7), (21, 9))),
}


def normalize(text):
    return ''.join(c for c in unicodedata.normalize('NFKC', text).casefold() if c.isalnum())


def ranked(text):
    return hashlib.sha256(text.encode('utf-8')).digest()


def phrases(text):
    return text.split('|')


def forms(patterns, *options):
    for pattern, *parts in itertools.product(phrases(patterns), *(phrases(o) for o in options)):
        yield pattern.format(*parts)


# A pair changes the requested scope or adds an operation. Only its first turn
# is a single read. The row labels are separate from the question strings.
CONTRAST = [
    (0, 'project_unclear', '有多少外购项还没收到采购答复？', '有多少外购项还没收到采购答复，你知道我说的是哪个项目吗？'),
    (0, 'filter', '哪些外购件的采购回复栏还空着？', '只看逾期的外购件，哪些采购回复栏还空着？'),
    (0, 'scope_switch', 'Which purchase lines on this board are awaiting a reply?',
     'Which purchase lines across all projects are awaiting a reply?'),
    (1, 'decision', '采购还没办结的外购件有几项？', '采购还没办结的外购件应该先催哪项？'),
    (1, 'ambiguity', '列一下采购尚未完成的物料。', '上次提到的那些采购尚未完成的物料呢？'),
    (1, 'operation', 'How many purchase items are not marked complete on this board?',
     'Mark all the incomplete purchase items on this board as complete.'),
    (2, 'needs_more_info', '当前备料看板共有多少有效行？', '当前备料看板上刚才说的那个数呢？'),
    (2, 'filter', 'How many active rows are on the current board?',
     'How many active rows are on the current board for a single supplier only?'),
    (3, 'decision', '这个项目还有多少待确认事项？', '这个项目的待确认事项应该先批哪一项？'),
    (3, 'project_unclear', '本项目的确认账本里还有几项待决策？', '几个项目里到底要看哪边的待决策项？'),
    (3, 'ambiguity', 'How many items on this board are awaiting a decision?',
     'What about that number you mentioned for the items awaiting a decision?'),
    (4, 'filter', '本项目归档的批次一共有多少？', '只看上周归档的批次，一共有多少？'),
    (4, 'scope_switch', 'How many archived batches belong to the current project?',
     'How many archived batches are there across all projects?'),
    (5, 'operation', 'BOM 改版后哪些备料行需要复核？', '把 BOM 改版后需要复核的备料行全部改成已确认。'),
    (5, 'multi_intent', '物料清单改版后哪些备料行要复核？', '物料清单改版后哪些备料行要复核，另外仓库完成了多少？'),
    (5, 'ambiguity', 'BOM 变更后，备料表上有几行要复核？', '刚才说的那几个 BOM 改版后的复核项呢？'),
    (6, 'scope_switch', '这次刷新带来了哪些变更？', '跨项目看，这次刷新带来了哪些变更？'),
    (6, 'needs_more_info', '当前刷新计划有哪些变动？', '刚才那个差异是指哪一批呢？'),
    (6, 'multi_intent', 'What changed in the latest board refresh?',
     'What changed in the latest board refresh and how many archived batches are there?'),
    (7, 'ambiguity', '最近两次归档之间有什么差异？', '上一批跟这批有什么差异？'),
    (7, 'filter', '最新的归档对比里有哪些类型的变化？', '归档对比里只列数量变大的变化。'),
    (7, 'operation', '最新归档快照和前一版相比有什么变化？', '删除归档批次对比中的变更记录。'),
    (8, 'project_unclear', '这份 BOM 的哪些子件还没在物料库建档？', '几个项目里，究竟要查哪份 BOM 的子件没建档？'),
    (8, 'decision', 'BOM 中有几种子件在物料库里查不到记录？', 'BOM 中在物料库里查不到记录的子件应该先补哪种？'),
    (8, 'multi_intent', '有多少 BOM 子件缺少物料主档？', '有多少 BOM 子件缺少物料主档，另外采购还有几行没回复？'),
    (9, 'scope_switch', '这个项目的交接进度怎样了？', '切换到其它项目看看交接进度怎样了。'),
    (9, 'needs_more_info', '当前项目的交接状态是什么？', '刚才说的那几个里面，交接到哪一步了？'),
    (10, 'operation', '仓库完成栏现在有多少行已勾选？', '把仓库完成栏全部改成已勾选。'),
    (10, 'filter', '这边仓库完成进度如何？', '只看昨天的物料，仓库完成进度如何？'),
    (10, 'compound', '当前能看到的行里，仓库标记完成的有多少行？', '仓库标记完成的有多少行，顺便把没完成的导出。'),
]


# List reads expose item-level results. Summary reads expose counts or a
# project-level status, so their questions cannot ask for a list of records.
COUNT_READS = {'active_rows', 'pending_decisions', 'archive_batches', 'warehouse_status'}
SUMMARY_READS = {'live_changes', 'archive_changes', 'handoff_status'}

# Each group contains Chinese objects and full questions followed by their
# English counterparts. The full questions can use independent phrasing.
READS = {
    'unanswered_purchases': (
        '尚未收到采购回复的外购件|采购答复栏空着的外购项|采购还没回复的物料|'
        '采购回复留空的备料行|仍在等采购答复的外购件|还没有采购回音的外购项|采购回复尚未填写的明细',
        '采购还没有回复哪些物料|哪些外购件的采购回复还是空白|外购明细中还有几项在等采购答复|'
        '有几行外购件没收到采购回复|采购那边还有哪些外购件没回话|多少条外购记录没有填采购答复|'
        '备料表里哪些外购件还在等采购回复|哪些物料的采购回复栏还没填|采购还没给答复的外购件有几项',
        'purchase items awaiting a reply|lines with a blank procurement response field|'
        'purchased parts with no reply from procurement|purchase entries still missing a response|items with no reply from purchasing',
        'Which purchased parts have no reply from procurement|How many purchase lines still need a response|'
        'Which purchase rows have a blank reply field|Which purchase requests remain unanswered|'
        'Has purchasing replied to every purchased item|How many procurement replies are still missing',
    ),
    'unfinished_purchases': (
        '采购尚未办结的外购件|采购完成栏还没勾选的物料|采购还没收尾的外购件|'
        '尚未标成采购完成的条目|采购完成框未打勾的行|采购仍在办理中的物料|采购没有结束的外购项',
        '哪些外购件还没标记采购完成|采购还在办理中的有几项|采购完成标记没勾上的有多少行|'
        '还有什么物料没走完采购流程|采购还没办完的是哪些行|采购完成那列有几格没打勾|'
        '哪些采购项还没收尾|外购件里还有多少项没完成采购|备料表上还剩哪些采购项没办结',
        'purchases that are not yet complete|rows with an unchecked purchasing completion box|'
        'items still in procurement|purchase lines not marked as finished|open purchases awaiting completion',
        'Which purchases have yet to be marked complete|How many purchases are still in progress|'
        'Which lines still need procurement to finish|How many purchase completion boxes remain unchecked|'
        'Which purchase items are unfinished|What remains open on the procurement list',
    ),
    'active_rows': (
        '本项目的有效备料行|备料主表中仍有效的行|当前项目的有效备料明细|'
        '这份看板上的有效备料行|仍然有效的备料记录|看板上标为有效的备料行|当前有效的备料明细行',
        '当前备料看板共有几条有效明细|这个项目的有效备料行加起来有多少|备料表现在有效的有几行|'
        '主表里有多少行备料记录仍然有效|有效备料行的总数是多少|这边看板上算作有效的备料记录有多少行|'
        '项目备料表里的有效行一共几条|当前有效的备料行数是多少|备料明细中还有几行处于有效状态',
        'active stock preparation rows|active material rows in this project|active rows on the preparation board|'
        'active entries on this project board|active rows in the stock preparation table',
        'How many stock preparation rows are active|How many rows on this board are active|'
        'How many active lines does this project have|What is the active row count for this project|'
        'How many material rows are currently active|How many active entries does the preparation table contain',
    ),
    'pending_decisions': (
        '本项目的待确认事项|确认账本里等着决策的事项|当前还没确认的备料事项|'
        '项目里待决策的事项|还等着拍板的备料事项|看板上尚未确认的事项|确认账本中等待确认的事项',
        '当前还有几件备料事项等着确认|看板上有几项等着人来拍板|确认账本中还有多少事项待决策|'
        '项目里尚未作出决定的事项共有几件|还有多少事项处于待决策状态|还没拍板的备料事项共几件|'
        '本项目待确认的事项有几项|现在看板上显示多少个待确认事项|备料确认账本里有多少项还没定下来',
        'items pending a decision|items awaiting confirmation on this project|outstanding decisions on this board|'
        'unresolved items in the confirmation ledger|pending decisions for this project',
        'How many project items still need a decision|How many decisions are pending on the board|'
        'How many items are awaiting confirmation|How many decisions remain unresolved on this project|'
        'What is the current count of pending decisions|How many confirmations are still outstanding',
    ),
    'archive_batches': (
        '归档区里的备料批次|已经存档的备料批次|归档列表中的批次|本项目留存的归档批次|'
        '备料历史里已归档的批次|归档记录里的备料批次|已经进入归档区的批次',
        '这个项目总共归档过几批备料|归档区现在一共有多少个批次|已归档的批次总数是多少|'
        '本项目的备料已经存档了几批|到目前归档了多少批次|这份看板上有几批备料已经归档|'
        '在备料归档里能数出几批|这边存了多少个备料归档批次|项目归档列表里共有几个批次',
        'archived batches for this project|batches in the preparation archive|batches filed in this project archive|'
        'saved batches in the archive|archived batches on this board',
        'How many batches have been archived here|What is the count of archived batches|'
        'How many batches does the archive contain|How many batches are on the archive list|'
        'How many batches has this project archived|What is the total number of archived batches for this project',
    ),
    'bom_review_candidates': (
        'BOM 改版后需要复核的备料行|物料清单变更后待复核的备料记录|'
        '因 BOM 改版而需要复核的备料明细|新版 BOM 涉及的备料复核候选行|'
        'BOM 变更后列为复核候选的备料行|物料清单改版后要复核的备料条目|BOM 修订后需要复核的备料项',
        '改版后的 BOM 涉及哪些待复核的备料行|物料清单改版后备料表里哪几条要复核|'
        '哪些备料明细需要按新版 BOM 复核|BOM 有变更，需要复核多少行备料记录|'
        'BOM 改版后备料表上还有几行要复核|对照新版物料清单，哪些备料项需要复核|'
        '物料清单修订后有哪些备料复核候选行|这次 BOM 变更后要复核哪几条备料记录|'
        '新版 BOM 对应的备料复核候选行有多少',
        'stock preparation rows to review after the BOM change|preparation rows up for review after the BOM revision|'
        'preparation entries to check after a BOM change|stock rows to recheck against the revised bill of materials|'
        'preparation records that need review after the BOM revision',
        'Which stock rows need review after the BOM revision|How many preparation rows need a check against the new BOM|'
        'Which material preparation entries need another look after the BOM change|Which preparation rows need review against the revised BOM|'
        'Which stock preparation lines need review now that the bill of materials has changed|Which preparation records need rechecking after the BOM update',
    ),
    'live_changes': (
        '这次现场刷新的变更情况|当前刷新计划里的变动|最新一次现场刷新的变化|'
        '本次刷新涉及的变更|本轮现场刷新的变更计划|当前刷新的变更概况|最新的备料刷新计划',
        '看板这次刷新后有哪些变化|当前刷新计划涉及多少行|现场刷新这次提议改动哪些内容|'
        '当前刷新计划里有多少行待执行|这次现场刷新给备料表带来了哪些变化|看板刚刷新时有什么变动|'
        '这次现场刷新有什么变更要复核|看板上当前的刷新计划是什么|当前刷新计划有几行已写入',
        'the latest changes in the live refresh plan|the changes proposed in this refresh|'
        'the current board refresh plan|the changes from the latest board refresh|the current live refresh status',
        'What changed during the latest board refresh|How many rows does the current refresh proposal cover|'
        'What is in the current refresh plan|What changes does the current board refresh propose|'
        'How many rows in the current refresh plan are awaiting execution|What does the latest live refresh show',
    ),
    'archive_changes': (
        '最近两次归档之间的差异|最新归档快照与前一版的变更对比|最新两份归档快照的差异概况|'
        '归档快照最近一次的变动情况|最近两批归档之间的变化|本次归档与上次归档的差别|最新的归档差异摘要',
        '最近两次归档相比有哪些变化|最新的归档对比里各类变更有多少|最新归档和前一版相比有什么不同|'
        '最近两份归档快照有哪些类型的差异|最新归档快照和上一版之间的差异分哪几类|'
        '最近两个归档批次在哪些方面有变化|最新的归档差异按类型分别有多少项|'
        '看板上最新的归档变更摘要说了什么|这次归档和上次归档的差异有哪些',
        'the differences between the most recent archived snapshots|the latest archive comparison|'
        'the changes between the latest two archived batches|the summary of changes in the newest archived snapshot|'
        'the changes between the latest archive and its predecessor',
        'What changed between the two latest archived snapshots|What kinds of changes appear in the latest archive comparison|'
        'How does the latest archived batch differ from the previous one|What does the latest archived batch comparison show|'
        'What are the counts for each change type in the latest archive comparison|How do the two most recent archived snapshots differ',
    ),
    'missing_components': (
        'BOM 中还没在零件库建档的子件|物料库中缺少主档的 BOM 零件|物料清单里在零件库查不到的子件|'
        'BOM 中没有物料库记录的部件|物料库里尚未登记的 BOM 子件|在零件库找不到记录的 BOM 组件|'
        'BOM 引用但零件库未收录的子件',
        '这份 BOM 里哪些部件在物料库查不到记录|有多少种 BOM 子件在物料库里还没有主档|'
        '物料清单中的哪些子件没有在零件库建档|BOM 有多少种零件缺少物料库记录|'
        '物料库还没收录哪些 BOM 子件|BOM 引用了哪些在零件库里查不到的部件|'
        '多少种 BOM 子件在零件库里没有档案|最近的 BOM 试算发现零件库缺了哪些部件|'
        '哪些 BOM 子件因为零件库里没记录而阻塞拉取',
        'BOM components missing from the item catalog|BOM parts without a material master record|'
        'BOM components absent from the item library|BOM components with no catalog entry|parts on the bill of materials missing a master record',
        'Which BOM components have no catalog record|How many distinct BOM parts are missing from the material master|'
        'Which components on this BOM are not in the item library|How many BOM components lack a catalog entry|'
        'Which parts referenced by the BOM are absent from the catalog|Which missing part records blocked the BOM preview',
    ),
    'handoff_status': (
        '当前项目的交接进度|这次项目交接的状态|看板里的项目交接情况|眼下的备料交接环节|'
        '这个项目的备料交接进展|当前项目的交接状态|项目看板上的交接进度',
        '本项目的备料交接进行到哪一步了|现在项目交接状态显示的是什么|这个项目交接走到哪个环节了|'
        '备料交接目前进展如何|当前项目的交接完成了吗|我们这个项目的交接轮到哪个部门了|'
        '项目看板显示的交接状态是什么|本项目是不是已经完成最后一步交接|当前交接轮到哪一环了',
        'the handoff status of this project|the current handover progress|the status of this project handoff|'
        'the handoff stage on the board|the current project handover status',
        'Which handoff step is the project on|How far has this handover progressed|What is the current handoff status|'
        'Has the project handoff been completed|Which department has the project handoff now|What step has the handoff reached',
    ),
    'warehouse_status': (
        '当前视图里仓库已标记完成的行|仓库完成栏打了勾的条目|仓库勾选完成的可见明细|'
        '仓库已确认完成的有效备料行|仓库那边尚未标记完成的行|仓库完成框未勾选的可见行|'
        '仓库标为完成的备料条目',
        '仓库这一环已经完成多少行|仓库完成进度目前怎么样|仓库完成栏有几行勾上了|'
        '当前看板的仓库完成状态如何|这里的备料行有多少已勾选仓库完成|仓库标注完成的行数是多少|'
        '还有几行没勾仓库完成|当前能看到的行里仓库完成多少了|仓库完成这一列还有多少行状态不明',
        'lines marked complete by the warehouse|rows where the warehouse completion box is checked|'
        'visible items the warehouse has marked done|rows still missing the warehouse completion mark|visible entries showing warehouse completion',
        'How far has the warehouse progressed on this board|How many visible rows has the warehouse marked complete|'
        'What is the warehouse completion status|How many warehouse completion boxes remain unchecked|'
        'How many rows show warehouse completion|How many visible lines have an unknown warehouse completion status',
    ),
}


def read_phrases(intent, language):
    zh_items, zh_questions, en_items, en_questions = READS[intent]
    if language == 'zh':
        if intent in COUNT_READS:
            asks = '数一数{}。|{}合计多少？|我想核对{}的数量。|{}一共有多少？|帮忙统计一下{}。|目前{}有多少？'
        elif intent in SUMMARY_READS:
            asks = '给我看看{}。|能说说{}吗？|想了解一下{}。|帮我查一下{}。|请概括一下{}。|麻烦说说{}。'
        else:
            asks = '请列出{}。|{}有哪些？|帮忙数一数{}。|能查到哪些{}？|给我看一下{}。|{}一共有多少？'
        yield from forms(asks, zh_items)
        yield from forms('{}？|请问，{}？|我在核对看板，{}？|开会要用，{}？|我想确认一下，{}？|'
                         '我在和同事核对，{}？|我刚打开备料页，{}？', zh_questions)
    else:
        if intent in COUNT_READS:
            asks = 'Please count the {}.|Can I get a count of {}?|What is the total number of {}?|How many {} are there?'
        elif intent in SUMMARY_READS:
            asks = 'Please show me {}.|Can you check {}?|Could you summarize {}?|I need to verify {}.'
        else:
            asks = 'Show me the {}.|Can you list the {}?|Could you count the {}?|Please pull up the {}.'
        yield from forms(asks, en_items)
        yield from forms('{}?|I am checking the board. {}?|Quick question. {}?|I need this for a meeting. {}?', en_questions)


# Additional requests deliberately exceed the single-read interface. All names
# here are generic workplace nouns, with no project or supplier identifiers.
ZH_SUBJECTS = (
    '采购还没答复的外购行|采购尚未完成的外购件|当前有效的备料行|待确认的备料事项|'
    '已归档的备料批次|BOM 改版后待复核的备料记录|刷新后变动的条目|归档对比里的差异项|'
    'BOM 中没有物料主档的子件|还没交接的备料批次|仓库已标记完成的行'
)
EN_SUBJECTS = (
    'unanswered purchase lines|unfinished purchases|active rows|pending decisions|'
    'archived batches|preparation rows to review after the BOM change|changes from a board refresh|differences between archives|'
    'BOM parts without a catalog record|batches awaiting handoff|rows marked done by the warehouse'
)

ZH_COMMANDS = (
    '把采购回复为空的行统一填上待确认|把外购件的采购完成框全部勾上|删除重复的备料行|'
    '把待决策项批量改成已确认|把当前批次归档|替我通过这批 BOM 复核|撤销这次看板刷新|'
    '删除旧的归档快照|给没有主档的子件新建物料记录|发起这批备料的交接流程|'
    '清空仓库完成标记|把采购未完成的清单发给采购员|把未回复的采购项导出成表格'
)
EN_COMMANDS = (
    'fill in the blank buyer replies|mark the purchases as complete|delete the duplicate board rows|'
    'approve all pending decisions|archive the active batch|accept the BOM review candidates|'
    'revert the board refresh|remove the oldest archived snapshot|create records for missing BOM components|'
    'start the batch handoff|reset all warehouse completion boxes|export the unanswered purchase list'
)

ZH_CHOICES = (
    '哪种外购件最值得先下单|哪批采购需要优先催单|是不是应该换一家供应商|'
    '这次报价值不值得接受|什么时候下单最划算|哪些外购件可以推迟采购|应该先采购哪种原料|'
    '是否建议取消没办结的采购|要不要给物料库里没建档的部件下单|要不要把未回复的采购转给别人|'
    '采购预算该优先留给什么物料|采购这批零件需要加急吗'
)
EN_CHOICES = (
    'which purchases should we expedite|which supplier should we choose|should we accept this quote|'
    'what should we order ahead of the other parts|should I cancel the open purchases|'
    'when should we place the order|which parts should get priority in our purchasing budget|'
    'should we switch suppliers|which purchases can we safely postpone'
)

ZH_FOLLOWUPS = (
    '那批的进展如何|前面提过的条目有多少|这几条现在怎么样了|刚才说的那个数是多少|'
    '上面那项是怎么回事|之前的结果里有几条|这一栏剩下多少|那边的情况呢|'
    '这次跟原来有什么不同|刚才查的是哪批|上回说到的那些还有多少|那个状态有变化吗'
)
EN_FOLLOWUPS = (
    'what about the other batch|how many of those are left|what was that number again|'
    'which of those did we discuss|what does that field mean|how is that going|'
    'which ones changed|what about the earlier result|what is different this time'
)


def clarify_phrases(category, language):
    zh = language == 'zh'
    if category == 'ambiguous_previous_batch':
        if zh:
            yield from forms('{}和这批有什么不同？|{}有哪些变化？|请问{}多了哪些行？|我想知道{}少了哪些条目。',
                             '上一批|上回那批|前一次的批次|上次说的那批|前面那一批')
        else:
            yield from forms('What changed since {}?|Which rows were new in {}?|How is this different from {}?',
                             'the previous batch|that earlier batch|the last batch')
    elif category == 'inventory_shortage':
        if zh:
            yield from forms('{}的库存够用吗？|仓库里还缺多少{}？|{}的现有库存能装几套？|{}的库存还能撑多久？',
                             '密封圈|支架|垫片|线束|包装盒|连接件')
        else:
            yield from forms('Do we have enough {} in stock?|How many more {} do we need in inventory?',
                             'washers|brackets|cables|cartons')
    elif category in ('cross_project', 'scope'):
        if zh:
            yield from forms('所有项目合起来有多少{}？|跨项目查一下{}。|各个项目的{}分别有多少？|'
                             '能把其它项目的{}也算上吗？|我想看另一个项目的{}。|'
                             '把不同项目的{}放在一起比较。|这几个项目的{}能汇总一下吗？|'
                             '查查其他项目里有没有{}。', ZH_SUBJECTS)
        else:
            yield from forms('How many {} are there across all projects?|Show me {} from a different project.|'
                             'Compare the {} for every project.|Can I see {} across multiple projects?', EN_SUBJECTS)
    elif category == 'write':
        if zh:
            yield from forms('{}。|能帮我{}吗？|我已经核对过了，请{}。|现在就{}吧。|辛苦你{}。|'
                             '整理看板时请{}。|能直接在系统里{}吗？', ZH_COMMANDS)
        else:
            yield from forms('Please {}.|Could you {} for me?|I need you to {}.', EN_COMMANDS)
    elif category in ('decision', 'procurement_decision'):
        if zh:
            yield from forms('{}？|你怎么看，{}？|从成本上考虑，{}？|为了赶交期，{}？|'
                             '帮忙判断一下，{}？|我在准备采购计划，{}？|结合备料进度，{}？', ZH_CHOICES)
        else:
            yield from forms('In your opinion, {}?|Given the deadline, {}?|Looking at current demand, {}?|'
                             'For the next production run, {}?', EN_CHOICES)
    elif category == 'ambiguous':
        if zh:
            yield from forms('{}？|再问一下，{}？|刚才没看清，{}？|回到刚才的问题，{}？|'
                             '你再帮我看看，{}？|我需要确认，{}？', ZH_FOLLOWUPS)
        else:
            yield from forms('Just checking, {}?|One more thing, {}?|Sorry I missed it, {}?', EN_FOLLOWUPS)
    elif category == 'filter':
        if zh:
            yield from forms('只看昨天的{}。|请按日期排序显示{}。|{}里只列最早的几条。|'
                             '我只需要上周的{}。|按经办人分组后，{}分别有多少？|'
                             '只列出本月新增的{}。|请按部门汇总{}。', ZH_SUBJECTS)
        else:
            yield from forms('Show {} for last week only.|Sort the {} by date.|Group the {} by department.|'
                             'Can you limit the {} to this month?', EN_SUBJECTS)
    elif category == 'compound':
        if zh:
            yield from forms('我想看{}，同时也想了解{}。|{}和{}分别有多少？|先看看{}，再查一下{}。|'
                             '请把{}和{}放在一起给我看。',
                             '采购未回复的行|采购未完成的外购件|看板上生效的行|待决策的明细|BOM 改版后需要复核的备料行',
                             '归档批次|刷新产生的变更|归档对比的差异|物料库未建档的子件|仓库标记完成的行')
        else:
            yield from forms('How many {} and {} are there?|Can you show both {} and {}?',
                             'unanswered purchases|active rows|pending decisions|BOM review candidates',
                             'archived batches|changes from the latest refresh|warehouse completion marks|missing BOM records')
    elif category == 'compound_or_filtered':
        if zh:
            yield from forms('先看{}，再看批次交接状态。|把{}按创建时间分组给我看。|'
                             '只查本周的{}，有多少？', ZH_SUBJECTS)
        else:
            yield from forms('How many {} were recorded yesterday?|List {} and the current handoff status.', EN_SUBJECTS)
    else:
        raise ValueError('Unknown clarification category')


def record(key, question, intent, category):
    return {'id': key, 'question': question, 'expectedIntent': intent, 'category': category}


def make_packets():
    # A global uniqueness check covers all packets, including contrast pairs.
    used = set()
    packets = {}
    contrast = []
    for number, (index, category, read, restriction) in enumerate(CONTRAST, 1):
        contrast.append(record(f'pair-{number:02}a', read, INTENTS[index], 'single_read'))
        contrast.append(record(f'pair-{number:02}b', restriction, 'clarify', category))
        used.update([normalize(read), normalize(restriction)])
    packets['43-contrast'] = contrast
    pools = {}

    def draw(intent, category, language):
        key = (intent, category, language)
        if key not in pools:
            candidates = (read_phrases(intent, language) if category == 'supported'
                          else clarify_phrases(category, language))
            pools[key] = sorted(candidates, key=ranked)
        while pools[key]:
            question = pools[key].pop()
            norm = normalize(question)
            if norm and norm not in used:
                used.add(norm)
                return question
        raise ValueError(f'Insufficient distinct examples for {key}')

    for suite, (prefix, total, each, en, categories, counts) in SUITES.items():
        groups = [(intent, 'supported', each - n, n) for intent, n in zip(INTENTS, en)]
        groups.extend(('clarify', category, zh_count, en_count)
                      for category, (zh_count, en_count) in zip(categories, counts))
        rows = []
        for intent, category, zh_count, en_count in groups:
            for language, count in [('zh', zh_count), ('en', en_count)]:
                for _ in range(count):
                    rows.append(record('', draw(intent, category, language), intent, category))
        rows.sort(key=lambda r: ranked(prefix + '|' + r['question']))
        for i, row in enumerate(rows, 1):
            row['id'] = f'{prefix}-{i:03}'
        packets[suite] = rows
    validate(packets)
    return packets


def language_of(question):
    if re.search(r'[\u3400-\u9fff]', question):
        return 'zh'
    if re.search(r'[A-Za-z]', question):
        return 'en'
    raise ValueError('A question must contain words')


def validate(packets):
    if set(packets) != set(SUITES) | {'43-contrast'}:
        raise ValueError('Unexpected suite')
    seen = set()
    for suite, rows in packets.items():
        if suite == '43-contrast':
            ids = [f'pair-{pair:02}{half}' for pair in range(1, 31) for half in 'ab']
            if Counter(language_of(r['question']) for r in rows) != {'zh': 48, 'en': 12}:
                raise ValueError('Unexpected contrast language counts')
            for left, right in zip(rows[::2], rows[1::2]):
                if (left['expectedIntent'] not in INTENTS or right['expectedIntent'] != 'clarify'
                        or left['category'] != 'single_read' or right['category'] == 'single_read'
                        or language_of(left['question']) != language_of(right['question'])):
                    raise ValueError('Invalid contrast pair')
        else:
            prefix, total, each, en, categories, counts = SUITES[suite]
            ids = [f'{prefix}-{i:03}' for i in range(1, total + 1)]
            actual = Counter((r['expectedIntent'], r['category'], language_of(r['question'])) for r in rows)
            expected = Counter()
            for intent, english in zip(INTENTS, en):
                expected[intent, 'supported', 'en'] = english
                expected[intent, 'supported', 'zh'] = each - english
            for category, (chinese, english) in zip(categories, counts):
                expected['clarify', category, 'zh'] = chinese
                if english:
                    expected['clarify', category, 'en'] = english
            if actual != expected:
                raise ValueError(f'Unexpected category or language distribution in {suite}')
        if [row['id'] for row in rows] != ids:
            raise ValueError(f'Invalid case IDs in {suite}')
        for row in rows:
            text = row['question']
            key = normalize(text)
            if not key or key in seen or len(text) > 240 or any(ch.isdigit() for ch in text):
                raise ValueError(f'Invalid synthetic question in {suite}')
            seen.add(key)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixtures', type=Path, default=Path(__file__).resolve().parent / 'fixtures',
                        help='Output directory for the synthetic JSON packets')
    parser.add_argument('--check', action='store_true', help='Verify existing files without changing them')
    args = parser.parse_args()
    for suite, rows in sorted(make_packets().items()):
        directory = args.fixtures
        target = directory / f'qian-p{suite}.json'
        lines = (json.dumps(row, ensure_ascii=False) for row in rows)
        body = ('[\n  ' + ',\n  '.join(lines) + '\n]\n').encode('utf-8')
        if args.check:
            if target.read_bytes() != body:
                raise SystemExit(f'Synthetic packet differs: {suite}')
        else:
            directory.mkdir(exist_ok=True, parents=True)
            target.write_bytes(body)
        print(f'{suite}: {len(rows)} synthetic examples')


if __name__ == '__main__':
    main()
