<script setup>
import { computed, nextTick, ref, shallowRef } from 'vue'
import StockPreparationRefreshQueueView from '@/components/integration/stockPreparation/StockPreparationRefreshQueueView.vue'
import StockPreparationPlanTimeline from '@/components/integration/stockPreparation/StockPreparationPlanTimeline.vue'
import StockPreparationSnapshotDiffView from '@/components/integration/stockPreparation/StockPreparationSnapshotDiffView.vue'
import { configuredLevel, defaultPlan, dispositionChangeTypes } from '@/services/integration/stockPreparation/materialDisposition'
import { dispositionLevelLabels, materialChangeLabels } from '@/services/integration/stockPreparation/materialChangeLabels'
import { parseMaterialChangeRules, sameRules } from '@/services/integration/stockPreparation/materialChangeRules'
import capture from 'virtual:walk-capture'
import { createPlanReplay } from './replay.mjs'
import WalkHandoff from './WalkHandoff.vue'
import WalkLightFill from './WalkLightFill.vue'
import WalkFollowup from './WalkFollowup.vue'
import { followupFor } from './followup'

const { binding, materials, beforePage } = capture
const replay = createPlanReplay(capture, defaultPlan('std'), parseMaterialChangeRules, sameRules)
const keptRecords = ref([])
const confirmationRules = shallowRef(null)
async function readSavedRulesForConfirmation(projectNo) {
  try {
    const order = await replay.api.materialRules.read(projectNo)
    if (order.status !== 'active' || projectNo !== binding.projectNo || order.projectNo !== projectNo
      || order.sheetId !== binding.sheetId || order.targetId !== binding.targetId
      || !Number.isSafeInteger(order.version) || order.version < binding.version) return null
    const { active } = parseMaterialChangeRules(order.rules)
    return {
      name: active.name,
      version: order.version,
      fields: dispositionChangeTypes.map(type => ({
        name: materialChangeLabels[type][0],
        level: dispositionLevelLabels[configuredLevel(active, type)][0],
      })),
    }
  } catch {
    // A missing settings read must not prevent the replay from confirming the original plan.
    return null
  }
}
const queueApi = {
  ...replay.api,
  async keep(...args) {
    const answer = await replay.api.keep(...args)
    keptRecords.value = replay.keptRecords()
    return answer
  },
  async confirmChangePlan(projectNo, body) {
    // Both calls capture the same synchronous, in-memory replay state. The replay locks
    // settings as soon as confirmation succeeds. Its original request and reply pass through.
    const [saved, answer] = await Promise.all([
      readSavedRulesForConfirmation(projectNo),
      replay.api.confirmChangePlan(projectNo, body),
    ])
    if (answer.state === 'confirmed_pending_execution' && answer.changePlanId === capture.confirmResult.changePlanId) {
      confirmationRules.value = saved
    }
    return answer
  },
}
const steps = [
  ['receive', '分批拉取'], ['confirm', '变更确认'], ['select', '备料交接'],
  ['table', '多维表'], ['tasks', '分岗回填'], ['history', '按批次查看'],
]
const tab = ref('home')
const heading = ref(null)
const received = ref(false)
const confirmed = ref(false)
const selected = ref([])
const modes = ref({})
const sequential = ref(false)
const issued = shallowRef([])
const progress = shallowRef(null)
const batch = ref(2)
const showSnapshot = ref(false)
const snapshotScope = { tenantId: 'tenant-syn' }
// A synthetic internal project handle from the snapshot fixture. A project
// number or a pull label is not evidence of a snapshot relationship.
const snapshotProject = 'prep-syn-26128'
const pendingOnly = ref(false)
const issuedIds = computed(() => new Set(issued.value.map(item => item.id)))
const savedProgressById = computed(() => new Map(progress.value?.rows.map(row => [row.id, row])))
const fillRoleLabels = { process: '工艺', planning: '计划' }
const historyFillCounts = computed(() => {
  if (sequential.value || !progress.value) return ''
  const savedRows = progress.value.rows
  return Object.entries(fillRoleLabels).map(([key, label]) => {
    const completed = savedRows.filter(row => !row.pendingRoles.includes(key)).length
    return `${label}已填 ${completed}/${savedRows.length}`
  }).join(' · ')
})
function historyRowProgress(recordId) {
  const result = savedProgressById.value.get(recordId)
  if (!result) return '等待读取岗位进度'
  if (result.status === 'withdrawn') return '已撤回'
  if (result.status === 'voided') return '已作废'
  if (sequential.value) return result.done ? '岗位已办' : '待办理'
  const pendingRoles = result.pendingRoles.map(key => fillRoleLabels[key])
  return pendingRoles.length ? `待填：${pendingRoles.join('、')}` : '字段已填齐'
}
const done = computed(() => sequential.value ? progress.value?.batchStatus === 'completed' : progress.value?.filled === true)
const launched = computed(() => issued.value.length > 0)
const status = computed(() => {
  if (launched.value && !sequential.value) return done.value ? '字段已填齐' : '待填写'
  if (done.value) return '交接结束'
  if (launched.value) return progress.value?.stepKey === 'planning' ? '计划办理中' : '工艺办理中'
  return confirmed.value ? '待交接' : '待确认'
})
const historyBatchStatus = computed(() => {
  if (!progress.value) return '等待读取岗位进度'
  if (sequential.value || progress.value.filled) return status.value
  return `待填写 ${progress.value.rows.filter(row => !row.done).length} 行`
})
const nextTab = computed(() => launched.value ? 'table' : confirmed.value ? 'select' : received.value ? 'confirm' : 'receive')
// These are old rows in this synthetic ledger. Their values must not follow a
// matching material code into another row, the PLM snapshots or the handoff.
const earlierEntries = new Map([
  ['rec_syn_7', { notes: '首批已核对', date: '2026-12-17', leadDays: 0 }],
  ['rec_syn_8', { notes: '首批按 H20 完成', date: '2026-12-18', leadDays: 5 }],
])
const sourceRows = computed(() => materials.map(item => {
  const choices = confirmed.value ? replay.options(item.id) : null
  const issue = issued.value.find(row => row.sourceId === item.id)
  const choice = choices?.[modes.value[item.id]]
  return { ...item, issue, choices, choice }
}))
const eligible = computed(() => sourceRows.value.filter(row => !row.completed || row.choices))
const missing = computed(() => sourceRows.value.filter(row => selected.value.includes(row.id) && row.choices && !row.choice))
// The source ledger stays eight lines. A new, separately keyed row is the only
// place a later handoff can write role outcomes for an already completed part.
const rows = computed(() => sourceRows.value.flatMap(row => {
  const { issue } = row
  if (issue?.mode === 'whole') return [{ ...issue, origin: '第 2 批 · 整行' }]
  const prior = { ...row, name: row.priorName, quantity: row.priorQuantity, spec: row.priorSpec, origin: '第 1 批' }
  return issue ? [prior, { ...issue, extra: true, origin: '第 2 批 · ' + issue.label }] : [prior]
}).map(item => {
  const result = item.completed ? earlierEntries.get(item.id) : savedProgressById.value.get(item.id)
  const inBatch = issuedIds.value.has(item.id)
  const withdrawn = result?.status === 'withdrawn'
  const voided = result?.status === 'voided'
  const pending = inBatch && !withdrawn && !voided && !result?.done
  const state = item.completed ? '原行已完成' : !inBatch ? '本批未选' : withdrawn ? '已撤回'
    : voided ? '已作废' : pending ? '待填写' : sequential.value ? '岗位已办' : '字段已填齐'
  return { ...item, result, inBatch, pending, state }
}))
const pending = computed(() => rows.value.filter(row => row.pending))
const tableRows = computed(() => pendingOnly.value ? pending.value : rows.value)
const followups = computed(() => sourceRows.value.map(row => followupFor(row, progress.value?.rows ?? [])).filter(Boolean))
const followupCode = ref('')
const followup = computed(() => followups.value.find(item => item.code === followupCode.value))
const fields = {
  sourceVersion: '版本', componentName: '名称', componentSpec: '规格', totalQuantity: '总量', rawQuantity: '单层用量',
  material: '材料', ext_nameAndSpec: '扩展名称及规格',
}
function describe(record) {
  return Object.entries(record.fields).map(([key, change]) => {
    const delta = key === 'totalQuantity' ? change.after - change.before : 0
    return (fields[key] || key) + ' ' + (change.before ?? '空') + ' → ' + (change.after ?? '空')
      + (delta ? '（' + (delta > 0 ? '+' : '') + delta + '）' : '')
  })
}
const changes = new Map(beforePage.proposal.records.map(record => [record.recordId, describe(record)]))
const changeCount = [...changes.values()].reduce((sum, items) => sum + items.length, 0)
const activeSteps = computed(() => ({
  home: true, receive: true, confirm: received.value, select: confirmed.value,
  table: launched.value, tasks: launched.value, history: received.value,
  followup: !!followup.value,
}))
function go(target) {
  if (!activeSteps.value[target]) return
  if (target !== 'followup') followupCode.value = ''
  tab.value = target
  void nextTick(() => {
    heading.value?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  })
}
function receive() {
  received.value = true
  go('confirm')
}
function observeRefresh(summary) {
  if (summary?.status !== 'confirmed_pending_execution' || !replay.confirmed()) return
  confirmed.value = true
  go('select')
}
function selectRow(id, checked) {
  if (launched.value) return
  selected.value = checked ? [...selected.value, id] : selected.value.filter(value => value !== id)
  delete modes.value[id]
}
function toggleAll() {
  if (launched.value) return
  if (selected.value.length === eligible.value.length) {
    selected.value = []
    modes.value = {}
  } else {
    selected.value = eligible.value.map(row => row.id)
  }
}
function dispatch() {
  if (!confirmed.value || launched.value || !selected.value.length || missing.value.length) return
  issued.value = replay.select(selected.value, modes.value)
  go('table')
}
function recordProgress(result) {
  if (!result.batchId || (progress.value && result.batchId !== progress.value.batchId)
    || result.rows.length !== issued.value.length || new Set(result.rows.map(row => row.id)).size !== issued.value.length
    || !result.rows.every(row => issuedIds.value.has(row.id))) return
  progress.value = result
}
function reset() {
  if (window.confirm('重新演练会清空本页的方案、确认和岗位填写记录。是否继续？')) window.location.reload()
}
</script>

<template>
  <header class="mast">
    <div class="wrap mast-inner">
      <button class="brand" type="button" aria-label="返回备料工作台" @click="go('home')"><span>M</span>MetaSheet</button>
      <span class="brand-section">项目备料</span>
      <span class="tag">离线演练</span>
      <button class="link" type="button" @click="reset">重新演练</button>
    </div>
  </header>
  <main class="wrap">
    <div class="headrow">
      <div>
        <button v-if="tab !== 'home'" class="link" type="button" @click="go('home')">‹ 备料工作台</button>
        <h1 ref="heading" tabindex="-1">{{ tab === 'home' ? '备料工作台' : '自动装配线' }}</h1>
      </div>
      <div v-if="tab !== 'home'" class="context">{{ binding.projectNo }} <span class="tag" :class="{ amber: !confirmed }">{{ status }}</span></div>
    </div>
    <section v-if="tab === 'home'" class="surface home">
      <h2>我的项目 <small>1</small></h2>
      <div class="project">
        <div class="project-name">
          <svg viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 14 22 5l17 9-17 9zM5 14v16l17 9 17-9V14M22 23v16M13 10l17 9v7"/>
            <path d="M10 24l6 3"/>
          </svg>
          <div><strong>自动装配线</strong><small>{{ binding.projectNo }}</small></div>
        </div>
        <div><small>当前状态</small><button class="tag" :class="{ amber: !confirmed }" type="button" @click="go(nextTab)">{{ status }}</button>
          <small v-if="!confirmed && keptRecords.length" data-testid="walk-home-kept">其中 {{ keptRecords.length }} 项已暂缓</small>
        </div>
        <div><small>PLM 接收</small>第 2 批 · {{ materials.length }} 条物料</div>
        <div><small>本批变化</small>{{ changeCount }} 项 · 数量、规格等</div>
        <button class="primary" type="button" data-testid="walk-start" @click="go(nextTab)">
          {{ launched ? '查看多维表' : confirmed ? '去交接' : '去确认' }} <span aria-hidden="true">›</span>
        </button>
      </div>
      <div class="home-foot">
        <span>同一项目从 PLM 接收、变更确认到岗位回填，均使用合成数据。</span>
        <button v-if="received" class="link" type="button" @click="go('history')">按批次查看</button>
      </div>
    </section>
    <template v-else>
      <nav aria-label="备料流程">
        <button
          v-for="([id, title], index) in steps" :key="id" type="button" :data-testid="'walk-nav-' + id"
          :aria-current="(tab === 'followup' ? 'table' : tab) === id ? 'step' : undefined" :disabled="!activeSteps[id]" @click="go(id)">
          <span>{{ index + 1 }}</span>{{ title }}
        </button>
      </nav>
    </template>

    <section v-if="tab === 'receive'" class="surface">
      <div class="line">
        <h2>分批拉取</h2><span class="tag">第 2 批 · 已接收</span>
      </div>
      <p class="explain">第 1 批是原始基线。第 2 批收到 {{ materials.length }} 条物料，共有 {{ changeCount }} 处字段变化。先核对 PLM 总量，再决定交接范围。</p>
      <div class="grid-wrap">
        <table class="ledger">
          <thead><tr><th>物料</th><th>第 1 批总量</th><th>第 2 批总量</th><th>本次变化</th></tr></thead>
          <tbody><tr v-for="row in materials" :key="row.id">
            <th scope="row">{{ row.name }}<small>{{ row.code }}</small></th>
            <td data-name="第 1 批">{{ row.priorQuantity }} 件</td><td data-name="第 2 批">{{ row.quantity }} 件</td>
            <td data-name="本次变化"><div><div v-for="change in changes.get(row.id)" :key="change">{{ change }}</div></div></td>
          </tr></tbody>
        </table>
      </div>
      <div class="actions"><span>已接收的批次不会被预览改写。</span>
        <button type="button" class="primary" data-testid="walk-receive" @click="receive">{{ received ? '查看变更确认' : '核对第 2 批变化' }}</button>
      </div>
    </section>

    <section v-if="received && !confirmed" v-show="tab === 'confirm'" class="surface compare">
      <div class="line"><h2>第 2 批 · 变更确认</h2><span class="tag amber">{{ materials.length }} 条待核对</span></div>
      <p class="explain">点“更多”可试算或保存本单方案。确认整份计划时，暂缓项也会一起确认，试算结果不会提交。</p>
      <StockPreparationRefreshQueueView
        :api="queueApi" :project-no="binding.projectNo" :scope="snapshotScope" @refresh-changed="observeRefresh" />
    </section>
    <section v-if="tab === 'confirm' && confirmed" class="surface">
      <h2>第 2 批 · 已确认</h2>
      <p class="explain">这份合成计划已确认 {{ capture.confirmResult.recordCount }} 行。插件回执停在待写入。后续操作仅在此页面模拟。</p>
      <div class="actions"><button class="link" type="button" @click="go('history')">查看确认明细</button>
        <button class="primary" type="button" @click="go('select')">查看备料交接</button></div>
    </section>

    <section v-if="tab === 'select'" class="surface">
      <div class="line"><h2>备料交接</h2><span class="tag">{{ launched ? '已模拟下发' : '已确认 · 待模拟下发' }}</span></div>
      <p class="explain">勾选要交给工艺岗和计划岗的物料。传动轴和直线滑块的原行已完成，选择补差或独立追加后只填新增行。其他未完成物料按整行交接。</p>
      <div class="fill-choice">
        <label>回填方式
          <select v-model="sequential" data-testid="walk-fill-mode" :disabled="launched">
            <option :value="false">轻量回填（默认）</option>
            <option :value="true">顺序交接</option>
          </select>
        </label>
        <small>{{ sequential ? '工艺完成本步后，计划再接手。' : '工艺和计划各自填写，保存后自动更新进度。' }}</small>
      </div>
      <div class="grid-wrap">
        <table class="ledger dispatch">
          <thead><tr><th>交接物料</th><th>第 1 批</th><th>第 2 批接收</th><th>本次交接范围</th></tr></thead>
          <tbody><tr v-for="row in sourceRows" :key="row.id" :class="{ marked: selected.includes(row.id) }">
            <th scope="row"><label><input
              type="checkbox" :checked="selected.includes(row.id)" :disabled="(row.completed && !row.choices) || launched"
              @change="selectRow(row.id, $event.target.checked)"
              :aria-label="'交接' + row.name"
            />{{ row.name }}</label><small>{{ row.code }}</small></th>
            <td data-name="第 1 批"><div>{{ row.priorSpec }} · {{ row.priorQuantity }} 件<small v-if="row.completed">已完成</small></div></td>
            <td data-name="第 2 批接收">{{ row.spec }} · {{ row.quantity }} 件</td>
            <td data-name="本次交接">
              <div v-if="row.issue">{{ row.issue.label }} {{ row.issue.quantity }} 件
                <small v-if="row.issue.total">原行不变，合计 {{ row.issue.total }} 件</small>
              </div>
              <div v-else-if="!launched && row.choices && selected.includes(row.id)" class="mode-pick">
                <select
                  :data-testid="'walk-mode-' + row.code" :aria-label="row.name + '交接方式'"
                  :value="modes[row.id] || ''" @change="modes[row.id] = $event.target.value">
                  <option value="">请选择交接方式</option>
                  <option value="supplement">补差 {{ row.choices.supplement.quantity }} 件</option>
                  <option value="independent">独立追加 {{ row.choices.independent.quantity }} 件</option>
                </select>
                <small v-if="row.choice" aria-live="polite">{{ row.priorSpec }} {{ row.priorQuantity }} 件已完成，新增 {{ row.spec }} {{ row.choice.quantity }} 件。
                  <b>合计 {{ row.choice.total }} 件</b></small>
                <small v-else>同一需求选补差，新需求选独立追加。</small>
              </div>
              <span v-else-if="row.completed && !row.choices">已完成 · 不重开</span>
              <span v-else-if="launched">本批未选</span>
              <span v-else-if="row.choices" class="tag amber">可新增行</span>
              <span v-else>{{ selected.includes(row.id) ? '整行交接 ' + row.quantity + ' 件' : '未选择' }}</span>
            </td>
          </tr></tbody>
        </table>
      </div>
      <div v-if="!launched" class="actions">
        <div>已选 {{ selected.length }} 行 · <button class="link" type="button" @click="toggleAll">
          {{ selected.length === eligible.length ? '清空选择' : '全选可交接物料' }}</button></div>
        <span v-if="missing.length" role="status">还有 {{ missing.length }} 行需选择交接方式</span>
        <button type="button" class="primary" data-testid="walk-dispatch" :disabled="!selected.length || !!missing.length" @click="dispatch">模拟下发至多维表</button>
      </div>
      <div v-else class="actions"><span>本次已交接 {{ issued.length }} 行，同一批不重复生成待办。</span>
        <button type="button" class="primary" @click="go('table')">查看多维表</button></div>
    </section>

    <section v-if="tab === 'table'" class="surface">
      <div class="line"><h2>备料多维表</h2><span class="tag">第 2 批 · 已交接 {{ issued.length }} 行</span></div>
      <p class="explain">“待填写”只显示本次交接还需办理的记录。第 1 批已完成行保留原备注、日期和周期，新行由负责人另填。PLM 原始总量可在“按批次查看”核对。</p>
      <div v-if="followups.length" class="follow-actions" role="group" aria-label="后续批次试算">
        <strong>后续批次试算</strong>
        <button
          v-for="item in followups" :key="item.code" class="link" type="button"
          :data-testid="'walk-follow-' + item.code" @click="followupCode = item.code; go('followup')">
          第 {{ item.batch }} 批 · {{ item.name }} {{ item.quantities.join(' 或 ') }} 件 ›
        </button>
      </div>
      <div class="switch">
        <button type="button" data-testid="walk-all" :aria-pressed="!pendingOnly" @click="pendingOnly = false">全部记录 {{ rows.length }}</button>
        <button type="button" data-testid="walk-pending" :aria-pressed="pendingOnly" @click="pendingOnly = true">待填写 {{ pending.length }}</button>
      </div>
      <div class="grid-wrap">
        <table class="ledger" data-testid="walk-sheet">
          <thead><tr><th>物料</th><th>本行数量</th><th>来源批次</th><th>当前状态</th><th>工艺备注</th><th>需求日期</th><th>提前周期</th></tr></thead>
          <tbody><tr
            v-for="row in tableRows" :key="row.id" :class="{ marked: row.extra }"
            :data-testid="(row.extra ? 'walk-extra-' : 'walk-record-') + row.code">
            <th scope="row">{{ row.name }}<small>{{ row.code }} · {{ row.spec }}</small></th>
            <td data-name="本行数量">{{ row.quantity }} 件</td>
            <td data-name="来源批次"><div>{{ row.origin }}<small v-if="row.extra">两批合计 {{ row.total }} 件</small></div></td>
            <td data-name="当前状态"><span class="tag" :class="{ amber: row.pending, quiet: !row.inBatch && !row.completed }">{{ row.state }}</span></td>
            <td data-name="工艺备注">{{ row.result?.notes || '—' }}</td>
            <td data-name="需求日期">{{ row.result?.date || '—' }}</td>
            <td data-name="提前周期">{{ row.result?.leadDays == null ? '—' : row.result.leadDays + ' 天' }}</td>
          </tr></tbody>
        </table>
        <p v-if="!tableRows.length" class="empty">本批没有待填写的物料。可切换到“全部记录”查看已填内容。</p>
      </div>
      <div v-if="!sequential" class="actions">
        <span>{{ done ? '本批字段已填齐。物料完工状态单独核对。' : '轻量回填 · 工艺和计划可以同时填写，无需逐岗交接。' }}</span>
        <button type="button" class="primary" data-testid="walk-tasks" @click="go('tasks')">填写与进度</button>
      </div>
      <div v-else class="actions"><span>{{ done ? '岗位已结束本次交接' : '逐行保存后，岗位负责人还需完成本步交接。' }}</span>
        <button type="button" class="primary" data-testid="walk-tasks" @click="go('tasks')">{{ done ? '查看岗位进度' : '查看通知与办理' }}</button></div>
    </section>

    <WalkFollowup
      v-if="tab === 'followup' && followup" :key="followup.code + '-' + followup.roleDone"
      :example="followup" :light="!sequential" @back="go('table')" />
    <section v-else-if="tab === 'followup'" class="surface">
      <p>本行交接状态已变化，请回到多维表核对。</p>
      <button type="button" class="link" @click="go('table')">返回多维表</button>
    </section>
    <section v-if="launched" v-show="tab === 'tasks'" class="surface">
      <div class="line"><h2>{{ sequential ? '顺序交接' : '轻量回填' }}</h2><span class="tag" :class="{ amber: !done }">第 2 批 · {{ status }}</span></div>
      <template v-if="sequential">
        <p class="explain">切换到工艺岗，办理所选物料并完成本步交接，再切换到计划岗填写日期与周期。发起人可随时查看岗位进度。</p>
        <WalkHandoff :materials="issued" :project-no="binding.projectNo" :sheet-id="binding.sheetId" @progress="recordProgress" />
      </template>
      <template v-else>
        <p class="explain">模拟本批下发后的多维表。选择工艺或计划，点物料旁的“填写”。发起人可以随时查看哪些记录还缺内容。</p>
        <WalkLightFill :materials="issued" :sheet-id="binding.sheetId" @progress="recordProgress" />
      </template>
      <div class="actions">
        <button type="button" class="link" @click="go('history')">查看本批接收与交接记录</button>
        <button type="button" class="primary" @click="pendingOnly = false; go('table')">查看多维表回填</button>
      </div>
    </section>

    <section v-if="received" v-show="tab === 'history'" class="surface">
      <div class="line"><h2>按批次查看</h2><span class="tag quiet">PLM 接收记录</span></div>
      <div class="switch">
        <button
          v-for="n in [1, 2]" :key="n" type="button" :data-testid="'walk-history-batch-' + n"
          :aria-pressed="batch === n" @click="batch = n">第 {{ n }} 批</button>
      </div>
      <section class="history-card" data-testid="walk-history-confirmation" aria-label="确认时的本单方案（演练）">
        <h3>确认时的本单方案 <small>演练留档</small></h3>
        <template v-if="batch === 2 && confirmed">
          <StockPreparationPlanTimeline :plan="capture.afterPage.current.confirmed" :is-zh="true" />
          <p class="history-note">时间来自演练中保存的变更计划。后续交接与下发均为模拟，没有实际写入时间。</p>
        </template>
        <p v-if="batch === 1" data-testid="walk-history-no-version">第 1 批仅保留 PLM 接收基线，确认时的方案与版本未知。</p>
        <p v-else-if="!confirmed" data-testid="walk-history-no-version">第 2 批待确认，尚无确认时的方案记录。</p>
        <p v-else-if="!confirmationRules" data-testid="walk-history-no-version">第 2 批已模拟确认，未取得当时已保存的本单方案与版本。</p>
        <template v-else>
          <p>当时已保存的方案 <strong data-testid="walk-history-saved-plan">{{ confirmationRules.name }} · v{{ confirmationRules.version }}</strong></p>
          <details data-testid="walk-history-rule-details">
            <summary>查看此版本的分级设置</summary>
            <dl>
              <div v-for="field in confirmationRules.fields" :key="field.name">
                <dt>{{ field.name }}</dt><dd>{{ field.level }}</dd>
              </div>
            </dl>
          </details>
        </template>
        <p v-if="batch === 2" class="history-note" data-testid="walk-history-preview-note">计划按 PLM 原始差异确认。应用到本页的临时预览只改变核对时的显示，未应用的试算只供比较。两者都不会随确认保存。</p>
      </section>
      <h3 class="history-heading">{{ batch === 1 ? 'PLM 原始接收' : 'PLM 原始接收与逐行处理' }}</h3>
      <div class="grid-wrap">
        <table class="ledger" data-testid="walk-history">
          <thead><tr><th>物料</th><th>接收规格 · 版本</th><th>PLM 原始总量</th><template v-if="batch === 2"><th>变更确认</th><th>模拟下发</th></template></tr></thead>
          <tbody><tr v-for="row in sourceRows" :key="row.id">
            <th scope="row">{{ batch === 1 ? row.priorName : row.name }}<small>{{ row.code }}</small></th>
            <td data-name="接收规格 · 版本">{{ batch === 1 ? row.priorSpec : row.spec }} · {{ batch === 1 ? row.priorVersion : row.version }}</td>
            <td data-name="PLM 原始总量">{{ batch === 1 ? row.priorQuantity : row.quantity }} 件</td>
            <template v-if="batch === 2">
              <td data-name="变更确认"><div>
                {{ keptRecords.includes(row.id) ? (confirmed ? '暂缓后已确认' : '已暂缓 · 仍待确认') : confirmed ? '已确认' : '待确认' }}
                <small v-for="change in changes.get(row.id)" :key="change">{{ change }}</small>
              </div></td>
              <td data-name="模拟下发">
                <div v-if="row.issue">{{ row.issue.quantity }} 件 · {{ row.issue.label }}
                  <small v-if="row.issue.total">原行已完成，合计 {{ row.issue.total }} 件</small>
                  <small class="history-row-progress" data-testid="walk-history-row-progress">{{ historyRowProgress(row.issue.id) }}</small>
                </div>
                <span v-else>{{ row.completed && !row.choices ? '原行已完成' : !launched ? '未下发' : '本批未选' }}</span>
              </td>
            </template>
          </tr></tbody>
        </table>
      </div>
      <section v-if="batch === 2" class="history-card history-progress" data-testid="walk-history-progress">
        <h3>下发后的分岗进度 <small>当前演练</small></h3>
        <p v-if="!launched">{{ confirmed ? '待模拟下发。' : '尚未下发，等待变更确认。' }}</p>
        <p v-else>已模拟下发 {{ issued.length }} 行 · {{ historyBatchStatus }}</p>
        <p v-if="historyFillCounts">{{ historyFillCounts }}</p>
        <button v-if="launched" class="link" type="button" @click="go('tasks')">{{ sequential ? '查看岗位办理记录' : '查看填写进度' }}</button>
      </section>
      <div class="actions">
        <button class="link" type="button" data-testid="walk-snapshots" :aria-expanded="showSnapshot" @click="showSnapshot = !showSnapshot">
          {{ showSnapshot ? '收起' : '展开' }} BOM 快照批次与差异
        </button>
        <button class="primary" type="button" @click="go(nextTab)">返回当前进度</button>
      </div>
      <section v-if="showSnapshot" class="walk-snapshot">
        <h2>BOM 快照批次与差异</h2>
        <p class="explain">选快照第 2 版，再展开逐行明细。5 行数量有变化，其中 4 行规格也变了。选「规格变化」可集中核对。本演练使用同一组物料，实际拉取批号与快照版本须分别核实。</p>
        <p class="explain">选择一份快照后，点「查看原始接收明细」，再点「显示源版本」。导向滑块在第 2 版快照的 PLM 源版本为 B，第 1 版快照中的导向块为 A。</p>
        <StockPreparationSnapshotDiffView :scope="snapshotScope" :project-id="snapshotProject" />
      </section>
    </section>
    <footer>仅在本页演练。确认回放本地插件结果，写入、通知与岗位身份均为模拟。刷新后重置，不连接真实系统。</footer>
  </main>
</template>

<style src="./walk.css"></style>
<style scoped>
.fill-choice { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; margin-bottom: 16px; }
.fill-choice select { padding: 5px 8px; margin-left: 6px; background: white; border: 1px solid var(--line); border-radius: 6px; }
.history-card { margin-block: 16px; padding: 12px 16px; background: #f4f7fb; border-radius: 9px; overflow-wrap: anywhere; }
.history-card h3, .history-heading { margin: 0 0 5px; font-size: 16px; }
.history-card h3 small { margin-inline-start: 6px; font-size: 12px; font-weight: 400; }
.history-card p, .history-card details { font-size: 14px; }
.history-card details { margin-block-start: 6px; }
.history-card summary { color: var(--blue); }
.history-card details dl { display: grid; gap: 6px 16px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
.history-card details dl div { display: flex; justify-content: space-between; gap: 8px; border-bottom: 1px solid var(--line); }
.history-card details dd { margin: 0; }
.history-note { margin-block-start: 6px; color: var(--muted); }
.history-progress { background: #f0f6f1; }
.ledger .history-row-progress { margin-block-start: 4px; color: var(--ms-text-1); font-weight: 600; }
</style>
