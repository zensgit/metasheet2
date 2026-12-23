const intents = {
  unanswered_purchases: '采购未回复', unfinished_purchases: '采购未完成',
  all_purchases: '全部外购件', unanswered_unfinished_purchases: '采购未回复且未完成',
  active_rows: '有效备料行', pending_decisions: '待确认事项', archive_batches: '归档批次',
  bom_review_candidates: 'BOM 改版复核', live_changes: '现场刷新变更', archive_changes: '归档变更',
  missing_components: '子件缺档', handoff_status: '项目交接', warehouse_status: '仓库完成情况',
  clarify: '应澄清',
}
const scopes = {
  local: '本地单轮', holdout: '采购回归 · 原留出集', blind: '采购回归 · 原盲测集',
  validation: '采购口语验证题', dialogue: '多轮对话', model: '模型回放', holdout_model: '留出题模型回放',
  validation_model: '验证题模型回放',
}
const modelGroups = {
  model: { local: 'local', title: '模型回放', filter: 'fallback', label: '原题库' },
  holdout_model: { local: 'holdout', title: '采购口语留出题 · 模型回放', filter: 'holdout_fallback', label: '留出题' },
  validation_model: { local: 'validation', title: '采购口语验证题 · 模型回放', filter: 'validation_fallback', label: '验证题' },
}
const requests = { count: '数量', list: '清单' }
const requestKey = (scope, category, value) =>
  (scope === 'validation' || scope === 'validation_model') && category === 'supported'
    && (value === 'count' || value === 'list') ? value : ''
const boundaries = {
  cross_project: '跨项目', write: '写入请求', inventory_shortage: '库存短缺',
  procurement_decision: '采购决策', ambiguous_previous_batch: '批次不明', compound_or_filtered: '复合或筛选',
}
const execution = { synthetic: '合成响应', governed_http: '受管接口', unspecified: '未声明' }
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escape = value => String(value).replace(/[&<>"']/g, ch => entities[ch])
const label = (map, key) => Object.hasOwn(map, key) ? map[key] : '—'
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : '—'
const codeText = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? escape(value) : 'UNKNOWN'

function bar(title, { total, correct, passed }) {
  const hits = number(correct ?? passed)
  const size = number(total)
  const percent = size > 0 && hits !== '—' ? Math.round(hits / size * 100) : 0
  return `<div class="bar"><span>${escape(title)}</span><progress aria-label="${escape(title)}" max="100" value="${percent}"></progress>
    <b>${hits} / ${size}</b></div>`
}

function styles(group) {
  return bar('标准问法', group.standard) + bar('口语问法', group.colloquial)
}

function purchaseBreakdown(group) {
  return `<div class="groups">${bar('可回答题', group.supported)}${bar('正确提示澄清', group.clarify)}
      ${bar('采购未回复', group.byIntent.unanswered_purchases)}${bar('采购未完成', group.byIntent.unfinished_purchases)}
      ${bar('中文', group.byLanguage.zh)}${bar('英文', group.byLanguage.en)}
      ${group.byRequest ? bar('查数量', group.byRequest.count) + bar('看清单', group.byRequest.list) : ''}</div>
    <p class="gap">本地未识别 ${number(group.needsModel)} 题 · 本地错误 ${number(group.wrong)} 题，其中误接收 ${number(group.falseAccepts)} 题</p>`
}

function clarificationSummary(groups) {
  const total = groups.reduce((sum, group) => sum + group.clarify.total, 0)
  const correct = groups.reduce((sum, group) => sum + group.clarify.correct, 0)
  const accepted = groups.reduce((sum, group) => sum + group.falseAccepts, 0)
  return `<h3>全部应澄清题 · 本地处理</h3>
    <p>共 ${number(total)} 题，明确提示澄清 ${number(correct)} 题，未识别 ${number(total - correct - accepted)} 题，误接收 ${number(accepted)} 题。</p>
    <p>未识别的问法仍需进一步判断，不能计为正确澄清。</p>`
}

function fallbackPanel(counts) {
  if (!counts) return ''
  if (counts.total === 0) return '<h3>本地未识别 · 0 题</h3><p>没有需要模型建议的题目，回退准确率和延迟未测。</p>'
  const { latencyMs, supportedAccuracy } = counts
  const accuracy = Number.isFinite(supportedAccuracy)
    ? Number((supportedAccuracy * 100).toFixed(1)) + '%（含不可评分题）'
    : counts.supported ? '未测（无可评分的支持题响应）' : '未测（无支持题）'
  const slow = (latencyMs?.overThresholdIds ?? []).filter(id => typeof id === 'string' && /^(?:qian|probe|check)-\d{3}$/.test(id))
  const timing = Number.isFinite(latencyMs?.p95)
    ? `P95 为 ${latencyMs.p95} ms · 超过 ${number(latencyMs.thresholdMs)} ms 的请求 ${number(latencyMs.overThreshold)} 次`
    : 'P95 和超限次数未测'
  return `<h3>本地未识别 · ${number(counts.total)} 题需要模型建议</h3>
    ${counts.needsReview ? '<p class="gap"><strong>回退题待复核</strong> · 请查看答错、不可评分或耗时超限的请求。此提示不改变全量评分。</p>' : ''}
    <p>这些题已计入上方总分。这里只核对建议意图，未执行业务操作。</p>
    ${latencyMs ? `<p>可评分 ${number(counts.scorable)} / ${number(counts.total)} 题 · 支持题意图答错 ${number(counts.supportedWrong)} 题</p>
    <p>有效耗时样本 ${number(latencyMs.sampleCount)} / ${number(counts.total)} · ${timing}</p>
    ${slow.length ? `<p class="gap">超限题号（最多 5 条） ${slow.slice(0, 5).join('、')}</p>` : ''}
    <p>响应不可用时，仍计入已记录的有效耗时。</p>
    <p>支持题意图正确率 ${accuracy}</p>` : ''}
    ${bar('支持题', { total: counts.supported, correct: counts.supportedCorrect })}
    ${counts.byRequest ? `<p>可回答题按用户需要的回答形式分组。</p>
    ${bar('数量题 · 意图命中', counts.byRequest.count)}
    ${bar('清单题 · 意图命中', counts.byRequest.list)}` : ''}
    ${bar('应澄清', { total: counts.clarify, correct: counts.clarifyCorrect })}
    <p>误接收 ${number(counts.falseAccepts)} 题 · 不可评分 ${number(counts.unscorable)} 题</p>
    <p>缺失、重复、无效或不可用的响应按题计入不可评分，仍保留在分母中。</p>`
}

function modelPanel(model, scope = 'model') {
  const { title } = modelGroups[scope]
  if (!model) return `<h2>${title}<span>未评估</span></h2><p>本组没有可评估的模型响应。模型准确率和延迟仍待验证。</p>`
  const { counts, latencyMs } = model
  const p95 = Number.isFinite(latencyMs.p95) && latencyMs.p95 >= 0 ? latencyMs.p95 + ' ms' : '无数据'
  const breakdown = scope !== 'model'
    ? bar('中文口语', model.byLanguage.zh) + bar('英文口语', model.byLanguage.en)
    : styles(model.byStyle)
  return `<h2>${title}<span class="${model.ok ? 'good' : 'bad'}">${model.ok ? '达到离线阈值' : '未达到离线阈值'}</span></h2>
    <p>全部 ${number(counts.cases.total)} 题 · 自报来源为${label(execution, model.execution.declared)}，未经核验。</p>
    ${scope === 'validation_model' ? `<p>模型只建议意图，未评估展示形式。</p>
    <p>缺失响应 ${number(counts.responses?.missing)} 题 · 响应不可用 ${number(counts.responses?.unavailable)} 题</p>` : ''}
    ${bar('支持题', { total: counts.supported, correct: counts.supportedCorrect })}
    ${breakdown}
    ${bar('应澄清', { total: counts.clarify, correct: counts.clarifyCorrect })}
    <p>误接收 ${number(counts.falseAccepts)} 题 · 回放记录的 P95 为 ${p95}</p>
    ${fallbackPanel(model.fallback)}`
}

// The evaluator supplies codes and synthetic IDs. Never embed its JSON or question text.
function findingsTable(findings) {
  const gaps = new Map(Object.entries(modelGroups).map(([scope, { local }]) => [
    scope, new Set(findings.filter(row => row.scope === local && row.code === 'REQUIRES_MODEL').map(row => row.id)),
  ]))
  const rows = findings.map(({ scope, id, category, code, turn, expected, observed, expectedRequest, observedRequest }) => ({
    scope: Object.hasOwn(scopes, scope) ? scope : '',
    fallback: gaps.get(scope)?.has(id),
    id: typeof id === 'string' && /^(qian|probe|blind|check|board|follow)-\d{3}$/.test(id) ? id : '—',
    code: codeText(code), gap: code === 'REQUIRES_MODEL', turn: number(turn),
    expected: Object.hasOwn(intents, expected) ? expected : '',
    observed: observed === 'command' ? '上下文指令' : label(intents, observed),
    request: requestKey(scope, category, expectedRequest),
    observedRequest: scope === 'validation' ? requestKey(scope, category, observedRequest) : '',
    boundary: label(boundaries, category),
  })).sort((a, b) => Number(a.gap) - Number(b.gap))
  function select(field, title, names) {
    const keys = [...new Set(rows.map(row => row[field]).filter(Boolean))]
    const options = keys.map(key => `<option value="${escape(key)}">${names ? label(names, key) : escape(key)}</option>`)
    if (field === 'scope') {
      for (const [scope, { filter, label }] of Object.entries(modelGroups)) {
        if (rows.some(row => row.fallback && row.scope === scope)) {
          options.push(`<option value="${filter}" data-model-scope="${scope}">${label} · 本地未识别题的模型错误</option>`)
        }
      }
    }
    return `<select id="${field}" aria-label="${title}"${options.length ? '' : ' disabled'}><option value="">全部${title}</option>${options.join('')}</select>`
  }
  return `<h2>错误与覆盖缺口<span id="count" role="status">${rows.length} / ${rows.length} 条</span></h2>
    <div class="filters">
      <input type="search" aria-label="按 ID 查找" id="id" placeholder="按 ID 查找" autocomplete="off">
      ${select('scope', '范围', scopes)}${select('code', '代码')}${select('expected', '预期意图', intents)}
      ${select('request', '回答形式', requests)}
      <button type="button" id="reset">重置</button>
    </div>
    <table aria-label="错误与覆盖缺口"><thead><tr><th>用例 ID</th><th>范围</th><th>预期意图</th><th>实际意图</th><th>代码</th></tr></thead>
    <tbody>${rows.map(row => `<tr data-id="${escape(row.id)}" data-scope="${escape(row.scope)}"${row.fallback ? ' data-fallback' : ''} data-code="${row.code}" data-expected="${escape(row.expected)}"${row.request ? ' data-request="' + row.request + '"' : ''}>
      <td><b>${escape(row.id)}</b>${row.turn === '—' ? '' : ' · 第 ' + row.turn + ' 轮'}</td>
      <td>${label(scopes, row.scope)}</td>
      <td>${label(intents, row.expected)}${row.boundary === '—' ? '' : ' · ' + row.boundary}${row.request ? ' · ' + requests[row.request] : ''}</td>
      <td>${row.observed}${row.observedRequest ? ' · ' + requests[row.observedRequest] : ''}</td>
      <td class="${row.gap ? 'gap' : 'bad'}">${row.gap ? '覆盖缺口' : '错误'} <code>${row.code}</code></td>
      </tr>`).join('')}</tbody></table>
    <p id="empty" ${rows.length ? 'hidden' : ''}>${rows.length ? '没有符合筛选条件的记录。' : '没有错误或覆盖缺口。'}</p>`
}

const script = `
const get = id => document.getElementById(id)
const rows = [...document.querySelectorAll('tbody tr')]
const fields = ['scope', 'code', 'expected', 'request']
function update() {
  const id = get('id').value.trim().toLowerCase()
  const modelScope = get('scope').selectedOptions[0]?.dataset.modelScope
  let count = 0
  for (const row of rows) {
    row.hidden = !row.dataset.id.includes(id) || fields.some(key => {
      if (key === 'scope' && modelScope) return !row.hasAttribute('data-fallback') || row.dataset.scope !== modelScope
      const selection = get(key).value
      return selection && row.dataset[key] !== selection
    })
    if (!row.hidden) count++
  }
  get('count').textContent = count + ' / ' + rows.length + ' 条'
  get('empty').hidden = count > 0
}
get('id').addEventListener('input', update)
for (const field of fields) get(field).addEventListener('change', update)
get('reset').addEventListener('click', () => {
  for (const field of ['id', ...fields]) get(field).value = ''
  update()
})
update()`

const css = `
*{box-sizing:border-box}
body{margin:0;background:#f3f6f8;color:#182f43;font:14px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1180px;margin:auto;padding:32px 24px}
header,h2,.bar{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{flex-wrap:wrap;margin-bottom:20px}
h1,h2,h3,p{margin:0}
h1{font-size:26px;letter-spacing:.02em}
h2{font-size:17px;margin-bottom:12px;flex-wrap:wrap;row-gap:4px}
h3{font-size:14px;margin:16px 0 8px;border-top:1px solid #e1e8ed;padding-top:14px}
p,h2 span{color:#51677a;font-size:13px;font-weight:400}
.good{color:#006c61}.bad{color:#b52d32}.gap{color:#83510a}
header strong{background:white;padding:6px 14px;border-radius:24px;border:1px solid}
.overview,.groups,.filters,aside{display:grid;gap:16px;min-width:0}
.overview{grid-template-columns:1.6fr 1fr}
.groups{grid-template-columns:1fr 1fr;gap:0 24px}
aside{align-content:start}
section{background:#fff;border:1px solid #dfe7ec;border-radius:14px;padding:20px;min-width:0}
.details{margin-top:16px}
.bar{font-size:13px;min-height:32px}
.bar b{min-width:62px;text-align:right}
progress{flex:1;width:0;height:6px;appearance:none;background:#e6edf1;border:0;border-radius:6px;overflow:hidden}
progress::-webkit-progress-bar{background:#e6edf1}
progress::-webkit-progress-value{background:#087e79}
progress::-moz-progress-bar{background:#087e79}
.summary{background:#edf7f6;border-radius:8px;padding:10px 14px;margin-bottom:10px}
.summary b{font-size:21px;color:#006c61}
.filters{grid-template-columns:1fr 1.2fr 1.6fr 1fr 1fr auto;gap:8px;margin-bottom:12px}
input,select,button{font:inherit;min-width:0;background:white;color:inherit;border:1px solid #bdccd6;border-radius:7px;padding:8px}
button{cursor:pointer;padding-inline:18px;background:#183c51;color:white}
table{border-collapse:collapse;text-align:left;width:100%;font-size:13px}
td,th{padding:10px;border-bottom:1px solid #e3eaee;overflow-wrap:anywhere}
th{background:#f4f7f9;color:#465c70}
tr:hover{background:#f8fbfb}
code{font-size:12px;overflow-wrap:anywhere}
section.bad,section.gap{margin-bottom:16px}
#empty{text-align:center;padding:16px}
@media(max-width:960px){.overview{grid-template-columns:1fr}aside{grid-template-columns:1fr 1fr}.filters{grid-template-columns:repeat(3,1fr)}}
@media(max-width:700px){
  main{padding:18px 12px}section{padding:14px}h1{font-size:21px}
  .groups,aside{grid-template-columns:1fr}
  .filters{grid-template-columns:1fr 1fr}.filters #code,.filters #reset{grid-column:1/-1}
  thead{display:none}table,tbody{display:block}
  tr:not([hidden]){display:grid;grid-template-columns:1fr auto;gap:4px;border-top:1px solid #dfe7ec;padding:12px 0}
  td{padding:0;border:0}td:nth-child(2){text-align:right}
  td:nth-child(n+3){grid-column:1/-1}td:nth-child(3)::before{content:"预期 · "}td:nth-child(4)::before{content:"实际 · "}
}`

export function renderReport({ ok, codes, single, holdout, blind, validation, dialogues, model, holdoutModel, validationModel, findings, targets }) {
  const { supported, clarify, byLanguage, byStyle, byIntent } = single
  const { board, follow } = dialogues.bySuite
  const review = [model, holdoutModel, validationModel].some(group => group?.fallback?.needsReview)
  const intentRows = Object.entries(intents).filter(([key]) => key !== 'clarify' && byIntent[key])
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>小千 · 自然语言理解评估</title><style>${css}</style></head>
<body><main><header><div><h1>小千 · 自然语言理解评估</h1>
  <p>备料助理 · 中英文合成用例 · 仅检查本地行为与所提供的响应</p></div>
  <strong class="${ok ? 'good' : 'bad'}">离线回归${ok ? '通过' : '未通过'}</strong></header>
${review ? '<section class="gap"><strong>回退题待复核</strong> · 本地未识别的题目中有答错、响应不完整或耗时超限的情况。请查看对应的模型回放。</section>' : ''}
${codes.length ? `<section class="bad"><code>${codes.map(codeText).join(' · ')}</code></section>` : ''}
  <div class="overview"><section>
    <h2>本地单轮<span>直接命中 / 题数</span></h2>
    <div class="summary"><b>${number(supported.correct)} / ${number(supported.total)}</b> 可回答题直接命中
      <p>本地错误 ${number(single.wrong)} 题，其中误接收 ${number(single.falseAccepts)} 题</p></div>
    ${bar('正确提示澄清', clarify)}
    <h3>可回答题按语言和问法分组</h3>
    <div class="groups">${bar('中文', byLanguage.zh)}${bar('英文', byLanguage.en)}${styles(byStyle)}</div>
    <h3>可回答题按预期意图分组</h3>
    <div class="groups">${intentRows.map(([key, title]) => bar(title, byIntent[key])).join('')}</div>
    <p class="gap">另有 ${number(single.needsModel)} 题需要模型判断，未计入本地正确或错误题数。</p>
    <h3>采购口语回归题 · 原留出集</h3>
    <p>首轮留出题现用于回归检查。本地和模型成绩均与原题库分开计算。</p>
    ${purchaseBreakdown(holdout)}
    ${blind ? `<h3>采购口语回归题 · 原盲测集</h3>
    <p>首次盲测后用于本地回归检查，不参与模型采集或回放。</p>
    ${purchaseBreakdown(blind)}` : ''}
    ${validation ? `<h3>采购口语验证题 · 本地评分</h3>
    <p>可回答题须同时识别采购意图和用户要看的数量或清单。答错形式计为本地错误。</p>
    ${purchaseBreakdown(validation)}` : ''}
    ${clarificationSummary([single, holdout, blind, validation].filter(Boolean))}
  </section><aside>
    <section><h2>多轮对话<span>通过 / 对话数</span></h2>
      <div class="summary"><b>${number(dialogues.passed)} / ${number(dialogues.total)}</b> 组通过
      <p>已验证 ${number(dialogues.verifiedTurns)} / ${number(dialogues.turns)} 轮</p></div>
      ${bar('项目看板', board)}${bar('采购跟进', follow)}
      <p>${dialogues.exactResultsVerified ? '所有对话均通过逐轮业务结果和权限检查。' : '尚未完整验证每轮业务结果和权限。'}</p>
    </section><section>${modelPanel(model)}</section>
    <section>${modelPanel(holdoutModel, 'holdout_model')}</section>
    ${validation || validationModel ? `<section>${modelPanel(validationModel, 'validation_model')}</section>` : ''}
    <section>
      <h2>离线模型回放标准</h2>
      <p>标准问法 ≥ ${number(targets.standard * 100)}% · 口语问法 ≥ ${number(targets.colloquial * 100)}%</p>
      <p>误接收 ${number(targets.falseAccepts)} 题 · 全部响应可用 · P95 ≤ ${number(targets.p95Ms)} ms</p>
      <p>采购题组只考察口语问法。各组响应来源需单独核验，离线报告不用于批准上线。</p>
    </section>
  </aside></div>
  <section class="details">${findingsTable(findings)}</section>
</main><script>${script}</script></body></html>`
}
