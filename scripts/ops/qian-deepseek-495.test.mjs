import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const backend = new URL('../../packages/core-backend/src/', import.meta.url)
const source = readFileSync(new URL('multitable/stock-preparation-intent.ts', backend), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } })
const { stockPreparationIntentPrompt, stockPreparationIntents } = await import('data:text/javascript,' + encodeURIComponent(outputText))

test('495 accepts the board prompt only as a question, with a closed intent vocabulary', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  const input = JSON.stringify({ prompt: stockPreparationIntentPrompt('采购有没有回音？'), intents: stockPreparationIntents })
  const result = execFileSync('python3', ['-c', `
import json, runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
bridge = runpy.run_path(sys.argv[1])
fixture = json.load(sys.stdin)
def parse(prompt):
    return bridge['validated_prompt']({'messages': [{'role':'user', 'content':prompt}],
        'model':bridge['ALIAS'], 'max_tokens':768})
labels, compact = parse(fixture['prompt'])
assert set(bridge['BOARD_LABELS'].values()) == set(fixture['intents']) | {'clarify'}
assert set(labels) == set('ABZ')
assert len(compact) < len(bridge['BOARD_PROMPT'])
assert parse(fixture['prompt'].replace('采购有没有回音？', '仓库完成了吗？'))[0] == bridge['BOARD_LABELS']
assert compact.endswith('"采购有没有回音？"')
for invalid in ['record body', fixture['prompt']+'\\n"extra"', fixture['prompt'].rsplit('\\n',1)[0]+'\\n{}']:
    try:
        parse(invalid)
    except (KeyError, ValueError):
        continue
    raise AssertionError('unexpected template accepted')
check = bridge['checked_intent']
assert check('unanswered_purchases', '采购那边还有哪些东西一直没给咱回音？') == 'unanswered_purchases'
assert check('unfinished_purchases', "Which items haven't we marked as purchased yet?") == 'unfinished_purchases'
assert check('unanswered_purchases', "Which items haven't we marked as purchased yet?") == 'clarify'
assert check('unanswered_purchases', 'Where did purchasing leave the reply field empty? Show me those rows.') == 'unanswered_purchases'
for label in labels.values():
    assert check(label, '帮我算一下下个月应该多买多少？') == 'clarify'
    assert check(label, 'Can you clear the purchasing reply on the last row?') == 'clarify'
print('ok')
`, script], { input, encoding: 'utf8' })
  assert.equal(result.trim(), 'ok')
})

test('single-token decoding accepts only complete labels and respects the question scope', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  const result = execFileSync('python3', ['-c', `
import json, runpy, sys, types
def request(path, body=None, timeout=None):
    if path == '/props':
        return {'model_alias': bridge['MODEL_FILE']}
    if path == '/slots':
        return [{'is_processing': False}]
    if path == '/apply-template':
        return {'prompt': body['messages'][0]['content']}
    if path == '/tokenize':
        return {'tokens': [0]*36}
    assert path == '/v1/chat/completions'
    assert body['max_tokens'] == 1 and body['grammar'] == 'root ::= [ABZ]'
    return {'model': body['model'], 'choices': [{'message': {'content': token}, 'finish_reason': 'length'}],
            'usage': {'prompt_tokens': 36, 'completion_tokens': 1}}
sys.modules['keychain495'] = types.SimpleNamespace(request=request)
bridge = runpy.run_path(sys.argv[1])
def predict(question):
    answer = bridge['complete'](bridge['PURCHASE_LABELS'], bridge['PURCHASE_PROMPT'] + json.dumps(question))
    return answer['choices'][0]['message']['content']
token = 'A'
assert predict('Still waiting to hear back from procurement?') == 'unanswered_purchases'
assert predict('只看昨天未回复的采购') == 'clarify'
assert predict('哪些采购未回复且未完成？') == 'clarify'
token = 'B'
assert predict('哪些外采还没有办结？') == 'unfinished_purchases'
for token in ('', 'A B', 'C'):
    try:
        predict('采购还有没回话的吗？')
    except KeyError:
        continue
    raise AssertionError('invalid classification accepted')
print('ok')
`, script], { encoding: 'utf8' })
  assert.equal(result.trim().split('\n').at(-1), 'ok')
})

test('495 only corrects explicit unchecked reads and defers ambiguous scopes for either vote', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  const boundaries = ['holdout', 'blind', 'validation'].flatMap(name =>
    JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-' + name + '.json', import.meta.url), 'utf8'))
      .filter(row => row.expectedIntent === 'clarify').map(row => row.question))
  execFileSync('python3', ['-c', `
import json, runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
check = runpy.run_path(sys.argv[1])['checked_intent']
reply, done = 'unanswered_purchases', 'unfinished_purchases'
for question in ['哪些外购件没勾采购完成？', '列出采购完成这列没勾选的行',
                 'Show rows where nobody checked the purchase complete box.']:
    assert check(reply, question) == done
    assert check('clarify', question) == 'clarify'
for question in json.load(sys.stdin) + [
    '哪些外购件没勾采购完成，按金额排序？', '采购完成这列没勾选的行填上完成',
    'Which purchases have a reply?', 'Which purchases are complete?',
    'Mark all incomplete purchases as finished.', 'How many purchases had no reply as of Monday?',
]:
    for vote in [reply, done]:
        assert check(vote, question) == 'clarify', question
`, script], { input: JSON.stringify(boundaries) })
})

test('495 compacts only purchase introductions and keeps the original scope for validation', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', `
import json, runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
b = runpy.run_path(sys.argv[1])
prefix = b['PURCHASE_PROMPT']
format_prompt = lambda q: prefix + json.dumps(q, ensure_ascii=False)
for intro, text in [('I just need a number. ', 'How many purchases have no reply?'),
                    ('我看下进度，', '昨天的采购还有几项没完成？'),
                    ('Could you ', 'list incomplete purchases for next week?')]:
    full = format_prompt(intro + text)
    assert b['inference_prompt'](b['PURCHASE_LABELS'], full) == format_prompt(text)
    assert b['inference_prompt'](b['BOARD_LABELS'], full) == full
    assert b['inference_prompt'](b['VIEW_LABELS'], full) == full
check = b['checked_intent']
q = 'Which of our purchased parts still lack a response from the buyer?'
assert check('unanswered_purchases', q) == 'unanswered_purchases'
assert check('unanswered_purchases', q.replace('buyer', 'supplier in Boston')) == 'clarify'
assert check('unanswered_purchases', q.replace('?', ' on Monday?')) == 'clarify'
`, script])
})

test('495 preserves the difference between a pending check, an instruction and an aggregation', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', `
import runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
check = runpy.run_path(sys.argv[1])['checked_intent']
reply, done = 'unanswered_purchases', 'unfinished_purchases'
assert check(done, 'Which items are the buyers yet to check off as done?') == done
assert check(done, 'Which purchases have yet to be marked done?') == done
assert check(done, 'How many external purchases are waiting for completion?') == done
assert check(done, '当前采购还在处理中的明细有几条？') == done
assert check(reply, '采购完成这一列没勾上的是哪些行？') == done
assert check(reply, 'Show purchase rows with completion boxes unchecked.') == done
assert check(reply, '这批料采购还没给消息的有几项？') == reply
for q in [
    'Check off as done the remaining purchase rows.',
    'Which items are the buyers yet to check off as done last month?',
    'Group purchases with no reply by buyer.',
    'Sort the unfinished purchases by date.',
    '采购未完成的总价是多少？',
    'Show purchase rows with completion boxes unchecked for Alice.',
    '目前采购还在办理中的物料按供应商排序',
]:
    for vote in [reply, done]:
        assert check(vote, q) == 'clarify', q
`, script])
})

test('495 reuses only complete unmarked-field questions and preserves extra criteria', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', `
import runpy, sys, types, json
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
b = runpy.run_path(sys.argv[1])
def prompt(q):
    return b['inference_prompt'](b['PURCHASE_LABELS'], b['PURCHASE_PROMPT']+json.dumps(q,ensure_ascii=False))
examples = ['这单还有几行外购件没打上采购完成的勾？','采购完成标记空着的外购行有多少条？','外购里还有哪些采购没结束的条目？']
assert len(set(map(prompt,examples))) == 1
for q in examples:
    assert b['checked_intent']('unanswered_purchases',q)=='unfinished_purchases'
    assert b['checked_intent']('clarify',q)=='clarify'
    for scope in ('只看交期2026-12-20', '供应商分组', '金额多少', '上周'):
        assert prompt(q+scope)!=prompt(q)
        assert b['checked_intent']('unfinished_purchases',q+scope)=='clarify'
`, script])
})

test('compact purchase reads preserve an explicit abstention and never strip a scope', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', `
import json, runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
b = runpy.run_path(sys.argv[1])
check = b['checked_intent']
def prompt(q):
    return b['inference_prompt'](b['PURCHASE_LABELS'], b['PURCHASE_PROMPT'] + json.dumps(q, ensure_ascii=False))
for q, expected in [
    ('这项目采购还有几条没收尾', 'unfinished_purchases'),
    ('On this project, which parts still await purchasing completion', 'unfinished_purchases'),
    ('Right now, list lines waiting for procurement to finish', 'unfinished_purchases'),
    ('For this job, which items have heard nothing back from our buyers', 'unanswered_purchases'),
    ('这项目里还没勾选采购完成的明细还有几条', 'unfinished_purchases'),
    ('请找出采购完成框没打勾的物料', 'unfinished_purchases'),
    ('How many lines are left for procurement to finish', 'unfinished_purchases'),
    ("Show the parts our buyers haven't responded to yet", 'unanswered_purchases'),
]:
    assert check('clarify', q) == 'clarify'
    for vote in ('unfinished_purchases', 'unanswered_purchases'):
        assert check(vote, q) == expected
        for scope in ('，按金额排序', '，下周交货', ' by supplier', ' across all projects', ' and delete them'):
            assert check(vote, q + scope) == 'clarify'
            assert prompt(q + scope) != prompt(q)
`, script])
})

test('briefs accept only a fixed category with an exact instruction', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', String.raw`
import json, runpy, sys, types
sys.modules['keychain495'] = types.SimpleNamespace(request=None)
b = runpy.run_path(sys.argv[1])
prefix = 'Qian procurement brief v1. Return one permitted action sentence for this category.'
def parse(value, instruction=prefix):
    return b['validated_prompt']({'messages': [{'role':'user', 'content':instruction+'\n'+json.dumps(value)}],
        'model':b['ALIAS'], 'max_tokens':768})
for focus in ['soon','waiting','overdue','routine','verify']:
    assert parse(focus)[0] == b['BRIEF_ACTIONS'][focus]
for value, instruction in [('soon',prefix+'!'), ('soon extra',prefix), ({'focus':'soon'},prefix)]:
    try:
        parse(value,instruction)
        raise AssertionError()
    except (ValueError, KeyError):
        pass
`, script])
})

test('briefs expand a single permitted initial and reject unknown model output', () => {
  const script = fileURLToPath(new URL('qian-deepseek-495.py', import.meta.url))
  execFileSync('python3', ['-c', `
import runpy,sys,types
def request(path, body=None, **kwargs):
    if path == '/props': return {'model_alias': b['MODEL_FILE']}
    if path == '/slots': return [{'is_processing':False}]
    if path == '/apply-template': return {'prompt':'test'}
    if path == '/tokenize': return {'tokens':[1]}
    assert body['max_tokens']==1 and body['grammar']=='root ::= ['+''.join(s[0] for s in pair)+']'
    return {'model':b['MODEL_FILE'],'usage':{'prompt_tokens':1,'completion_tokens':1},
        'choices':[{'finish_reason':'length','message':{'content':token}}]}
sys.modules['keychain495']=types.SimpleNamespace(request=request)
b=runpy.run_path(sys.argv[1])
for pair in b['BRIEF_ACTIONS'].values():
    for sentence in pair:
        token=sentence[0]
        assert b['complete'](pair,'test')['choices'][0]['message']['content']==sentence
    token='?'
    try:
        b['complete'](pair,'test')
        raise AssertionError()
    except ValueError:
        pass
`, script])
})
