"""Deterministic, balanced board examples. Generation has no file or model inputs."""
import hashlib
import json
import unicodedata


# Each intent has four independent phrasings per language. No identifiers,
# customer records, transcripts or evaluation files are needed to build it.
_STEMS = {
    'unanswered_purchases': (
        ('采购哪些还未回复', '外购没有答复的是哪些', '哪些采购项还没有回应', '买料有哪些还没回话'),
        ('which purchases still have no reply', 'which purchase rows are unanswered',
         'which procurement items lack feedback', 'which purchasing lines have no response'),
    ),
    'unfinished_purchases': (
        ('未完成的采购项有哪些', '哪些外购项尚未办完', '哪些采购行未勾选完成', '哪些外采还没完成'),
        ('which purchases remain unfinished', 'which purchase rows are still incomplete',
         'which purchasing items are not marked complete', 'which procurement lines remain open'),
    ),
    'active_rows': (
        ('现在有效的备料行有几行', '仍然有效的行数是多少', '有效备料行总数是多少', '在用的备料行一共多少条'),
        ('how many prep rows are active', 'what is the current count of active rows',
         'how many preparation lines are still valid', 'what is the total number of active prep rows'),
    ),
    'pending_decisions': (
        ('待确认的事项还有几项', '还没决定的有多少件', '待拍板的事有多少', '还有几件事情要确认'),
        ('how many decisions are pending', 'how many items still need confirmation',
         'what is the total number of open decisions', 'how many decisions remain unresolved'),
    ),
    'archive_batches': (
        ('已经归档多少批次', '目前的归档批数是多少', '存档的批次有多少', '一共存了几份快照'),
        ('how many batches are archived', 'what is the total number of archived batches',
         'how many snapshots are on file', 'what is the current archive count'),
    ),
    'bom_review_candidates': (
        ('BOM 换版后哪些行需要复查', '哪些备料行因 BOM 改版要复核', 'BOM 修订后哪些行要重审', 'BOM 升版后待复核的有几项'),
        ('which rows need review after the BOM revision', 'which lines need another pass after the BOM changed',
         'which items need review following the revised BOM', 'which rows require review after the revised BOM'),
    ),
    'live_changes': (
        ('现场刷新后有什么变化', '最新的现场变更有哪些', '最新刷新有哪些差别', '现场数据哪里改了'),
        ('what changed in the latest live refresh', 'what are the live changes',
         'which changes came through after the refresh', 'what are the differences in the live data'),
    ),
    'archive_changes': (
        ('前后两次归档有哪些变化', '最新的两份快照有什么差异', '最近两版存档有什么差别', '前后两批归档有什么不同'),
        ('what changed between the latest two archives', 'what are the differences between the last two snapshots',
         'what edits are there in the latest archive', 'which changes are in the two latest saved versions'),
    ),
    'missing_components': (
        ('BOM 里哪些零件缺少记录', '哪些 BOM 子件没有主档', 'BOM 引用的物料哪些未建档', '哪些 BOM 组件没有记录'),
        ('which BOM components have no records', 'which parts are missing from the BOM',
         'which BOM items have no catalog entry', 'which BOM components are not registered'),
    ),
    'handoff_status': (
        ('现在交接到哪个部门', '当前交接到哪一步', '现在谁在负责交接', '交接流程到哪一步了'),
        ('which department is handling the handoff', 'what is the handover status',
         'which team has the handover now', 'who is responsible for the current handoff'),
    ),
    'warehouse_status': (
        ('仓库这一步做完了吗', '库房是否已经完成', '仓库环节办完了没', '库房的活完成了吗'),
        ('is the warehouse step done', 'has the warehouse finished',
         'is the warehouse work complete', 'has the warehouse team finished its work'),
    ),
    'clarify': (
        ('请把这些事项全部标记为完成', '刚才说到的那项怎么样', '能否立即开工', '能否只看其他项目的归档'),
        ('please mark those items complete', 'what about the ones we discussed',
         'can we start production now', 'how many batches were archived in another project'),
    ),
}
_FRAMES = (
    ('小千，请问{}？', '小千，{}？', '本项目里，{}？', '麻烦查一下，{}？', '请问目前，{}？', '帮我看看，{}？'),
    ('Qian, {}?', 'Please tell me, {}?', 'For this project, {}?', 'On the prep board, {}?',
     'Could you tell me, {}?', 'Right now, {}?'),
)
SAMPLES_PER_CLASS = 48
# The digest covers both the text and its intended class, in a stable order.
TRAINING = 'a06e898778ef7760ae415f303ca44929cdee6d62375e72f0c9695e31f08cb672'


def normalized(question):
    return ''.join(c for c in unicodedata.normalize('NFKC', question).casefold() if c.isalnum())


def examples():
    rows = []
    for name, languages in _STEMS.items():
        if len(languages) != 2 or any(len(group) != 4 for group in languages):
            raise ValueError('Missing training phrases')
        for phrases, frames in zip(languages, _FRAMES):
            rows.extend((frame.format(phrase), name) for phrase in phrases for frame in frames)
    return tuple(rows)


def corpus_digest(rows):
    data = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(data).hexdigest()


def training_rows(classes):
    rows = examples()
    if (len(classes) != len(_STEMS) or set(classes) != _STEMS.keys()
            or len(rows) != SAMPLES_PER_CLASS * len(classes)
            or len({normalized(question) for question, _ in rows}) != len(rows)
            or corpus_digest(rows) != TRAINING):
        raise ValueError('Invalid synthetic training set')
    return tuple((question, classes.index(name)) for question, name in rows)
