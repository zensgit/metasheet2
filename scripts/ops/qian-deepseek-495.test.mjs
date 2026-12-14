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
assert set(labels.values()) == set(fixture['intents']) | {'clarify'}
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
