<template>
  <AssistantLauncher
    ref="assistantTrigger"
    :label="t(...assistantBrand.launcher)"
    :aria-expanded="open"
    :disabled="committing || modelSaving"
    :aria-controls="panelId"
    data-testid="open-stock-prep-assistant"
    @click="toggle"
  />
  <AssistantSidePanel
    v-if="open"
    :id="panelId"
    :title="t(...assistantBrand.name)"
    :scope="`${t('项目', 'Project')} ${projectNo}`"
    :close-label="t('关闭', 'Close')"
    :return-focus="assistantTrigger?.button"
    :busy="busy || committing || modelSaving"
    :close-disabled="committing || modelSaving"
    data-testid="stock-prep-assistant"
    @close="close"
  >
    <div v-if="target?.sheetId && target.viewId" class="board-assistant__modes" role="group" :aria-label="t('小千功能', 'Qian features')">
      <button type="button" :aria-pressed="!managing && chatDraft === null" :disabled="busy || creating || modelSaving" @click="showBoard">
        {{ t('看板查询', 'Board queries') }}
      </button>
      <button type="button" :aria-pressed="chatDraft !== null" :disabled="busy || creating || modelSaving" @click="startChat('')">
        {{ t('通用问答', 'General chat') }}
      </button>
      <button
        v-if="modelCenter?.canManage" type="button" :aria-pressed="managing" :disabled="busy || creating || modelSaving"
        data-testid="qian-open-model-center" @click="openModelCenter"
      >{{ t('模型配置中心', 'Model settings') }}</button>
    </div>
    <p v-if="accessChanged" role="alert">{{ t('权限已变更，请重新打开小千。', 'Access changed. Please reopen Qian.') }}</p>
    <StockPreparationModelCenter
      v-if="managing && modelCenter?.canManage"
      :center="modelCenter"
      @updated="modelCenter = $event"
      @saving="modelSaving = $event"
      @denied="dropModelAccess"
    />
    <StockPreparationGeneralChat
      v-else-if="chatDraft !== null && target"
      :prefill="chatDraft"
      :model-label="modelCenter?.chatLabel"
      :fallback-label="modelCenter?.chatFallbackLabel"
      :loading="!!modelRead"
      :disabled="modelCenter?.chatEnabled === false"
      :cloud-model-id="modelCenter?.cloudChat ? modelCenter.cloudModelId : undefined"
      :cloud-history="modelCenter?.cloudHistory"
      :cloud-host="modelCenter?.cloudHost"
      :can-manage="modelCenter?.canManage"
      @configure="openModelCenter"
      :sheet-id="target.sheetId"
      :check-access="checkChatAccess"
    />
    <div v-else class="board-assistant">
      <form ref="questionForm" class="board-assistant__form" @submit.prevent="submit">
        <label>
          {{ t('当前项目的问题', 'Question about this project') }}
          <input v-model="question" :disabled="creating" maxlength="240" type="text" :placeholder="t('哪些外购项还没回复？', 'Which purchases are unfinished?')" />
        </label>
        <button type="submit" :disabled="busy || creating || !question.trim()">{{ t('查询', 'Ask') }}</button>
      </form>
      <div class="board-assistant__answer" role="status" aria-live="polite">
        <div v-if="cloudQuestion && modelCenter?.cloudQuick" class="board-assistant__cloud" data-testid="qian-public-query">
          <strong>{{ t('使用公网模型理解问题', 'Interpret with a public model') }}</strong>
          <p>{{ modelCenter.quickLabel }} · {{ modelCenter.quickCloudHost }}</p>
          <p>{{ t('仅发送下方问题，请确认不含敏感信息。查询在系统内执行，不发送看板数据。', 'Only the question below will be sent. Check for sensitive information. The query runs here and board data stays here.') }}</p>
          <p>“{{ cloudQuestion.question }}”</p>
          <div class="board-assistant__questions">
            <button type="button" :disabled="busy" @click="confirmCloudQuestion">{{ t('同意发送问题', 'Send question') }}</button>
            <button type="button" :disabled="busy" @click="cloudQuestion = null">{{ t('取消', 'Cancel') }}</button>
          </div>
        </div>
        <p v-if="creating" data-testid="purchase-draft-hint">
          {{ committing
            ? t('正在提交，请等待结果。', 'Saving. Wait for confirmation.')
            : t('请先完成或取消当前创建操作，再继续提问。', 'Finish or cancel the current draft before asking another question.') }}
        </p>
        <div v-if="followUpHint === 'week-scope'" data-testid="week-scope">
          <p>当前只看供应商“{{ procurement?.filters.supplier }}”。下方仍是上次结果，请选择本次查询范围。</p>
          <div class="board-assistant__questions">
            <button type="button" :disabled="busy || creating" @click="followUp(scopeWeek + '交货的有哪些')">保留当前筛选，查看{{ scopeWeek }}交货项</button>
            <button type="button" :disabled="busy || creating" @click="followUp(scopeWeek + '供应商交付汇总')">查看项目全部供应商{{ scopeWeek }}交付汇总</button>
          </div>
        </div>
        <p v-else-if="followUpHint === 'query'">{{ t('请先查询当前项目的未回复或未完成采购项。', 'First, ask which purchases in this project are awaiting a reply or are unfinished.') }}</p>
        <p v-else-if="followUpHint === 'nothing_to_undo'">{{ t('没有可以撤销的采购筛选。', 'There is no previous purchase filter to restore.') }}</p>
        <p v-else-if="followUpHint === 'not_filtered'">{{ t('当前没有这个筛选条件，结果保持不变。', 'That filter is not applied. The results are unchanged.') }}</p>
        <p v-else-if="followUpHint === 'no_overlap'" data-testid="purchase-no-overlap">
          {{ t('新条件和当前条件没有交集。下方保留原结果。要替换条件，请用“改看”重新提问。', 'These filters do not overlap. The previous results are still shown. Use “switch to” to replace a filter.') }}
        </p>
        <p v-else-if="followUpHint === 'read_only'">{{ t('本次结果仅供查看，不能生成跟进表或保存共享视图。', 'This list is read-only. You cannot create a follow-up table or save a shared view from it.') }}</p>
        <p v-else-if="followUpHint === 'choice'">{{ t('请先选择代表外购的选项，再继续。', 'Choose the option that means purchased before continuing.') }}</p>
        <p v-else-if="followUpHint === 'empty'">{{ t('只有确定命中的采购项才能生成跟进表。请核对采购状态后重新查询。', 'A follow-up table needs confirmed matches. Check the purchase status and run the query again.') }}</p>
        <p v-else-if="followUpHint === 'permission'">{{ t('保存共享筛选视图需要视图配置权限。你仍可查看本次查询结果。', 'Saving a shared filtered view requires permission to configure this view. You can still review these results.') }}</p>
        <p v-else-if="followUpHint === 'deadline'" data-testid="purchase-deadline-hint">
          {{ t('逾期按跟进截止日判断。请打开对应的跟进表，问小千“其中哪些已经逾期”。', 'Overdue items depend on the follow-up due date. Open the corresponding follow-up table and ask Qian “Which of these are overdue?”') }}
          <strong v-if="procurement?.data.kind === 'answer'">{{ t('下方采购结果仍按原条件显示。', 'The purchase results below still use your previous filters.') }}</strong>
        </p>
        <p v-else-if="followUpHint === 'combined'">{{ t('未回复且未完成的组合条件暂不能保存为共享筛选视图。可以把命中项做成跟进表。', 'This combination cannot be saved as a shared view. Create a follow-up table from the matches instead.') }}</p>
        <p v-if="busy">{{ t('正在读取项目看板…', 'Reading the project board…') }}</p>
        <template v-else-if="suggestion && isProcurementQuestion(suggestion.item.id)">
          <p><strong>{{ t('建议查询', 'Suggested filter') }} · {{ label(PURCHASE_CONDITIONS[suggestion.item.id]) }}</strong></p>
          <p>{{ t('只查本项目中符合这个条件的可见外购项。原问题里的其他条件不会带入。', 'Only this filter applies to visible purchases in this project. Other conditions in your question won’t carry over.') }}</p>
          <div class="board-assistant__questions" data-testid="purchase-suggestion">
            <button type="button" @click="acceptInterpretation('list')">{{ t('查看清单', 'View list') }}</button>
            <button type="button" @click="acceptInterpretation('count')">{{ t('统计数量', 'Show count') }}</button>
          </div>
        </template>
        <template v-else-if="suggestion">
          <p>{{ t('请确认要查询当前项目的这个问题：', 'Confirm this question about the current project:') }} {{ t(suggestion.item.zh, suggestion.item.en) }}</p>
          <button type="button" @click="acceptInterpretation()">{{ t('按这个问题查询', 'Run this question') }}</button>
        </template>
        <p v-else-if="notice === 'scope' || notice === 'write' || notice === 'decision' || notice === 'order'" data-testid="purchase-limit">{{ label(limitMessages[notice]) }}</p>
        <div v-else-if="notice === 'batch'">
          <p>{{ t('要比较的是归档快照还是现场拉取？请选择数据来源。', 'Do you mean archived snapshots or live pulls? Choose a source.') }}</p>
          <div class="board-assistant__questions">
            <button v-for="item in changeQuestions" :key="item.id" type="button" :disabled="busy || creating" @click="choose(item)">
              {{ item.id === 'archive_changes' ? t('比较归档快照', 'Compare archived snapshots') : t('查看现场拉取变化', 'Check live changes') }}
            </button>
          </div>
        </div>
        <p v-else-if="notice === 'supplier-unverified'">
          {{ t('未能按这个名称核实未完成的外购项。请在供应商履约分析中确认全名，再用双引号标出供应商名称。', 'No open purchases could be verified under this name. Check supplier performance and quote the exact supplier name.') }}
        </p>
        <template v-else-if="purchaseRetry && !creating">
          <p>{{ notice === 'interpretation-unavailable'
            ? t('暂时无法解析输入的问题。', 'Free-text questions are temporarily unavailable.')
            : t('我没能确定你想查哪些采购项。', 'I couldn’t tell which purchases you meant.') }}</p>
          <p>{{ t('可重新统计本项目中可见的外购项。新查询不会沿用原来的筛选条件。', 'Start a new count of visible purchases in this project. Previous filters won’t carry over.') }}</p>
          <div class="board-assistant__questions" data-testid="purchase-retry">
            <button v-for="item in countQuestions" :key="item.id" type="button" @click="confirmPurchase(purchaseRetry, item, true)">
              {{ t(item.zh, item.en) }}
            </button>
          </div>
        </template>
        <div v-else-if="notice === 'supplier-guide'">
          <p>采购完成标记无法确认实际交付、验收、入库、结算或合同履约。请核对相应单据。若只需查看未完成的采购项，可在履约分析中点击供应商名称。</p>
          <button type="button" :disabled="busy || creating" @click="followUp('供应商履约分析')">查看供应商履约分析</button>
        </div>
        <div v-else-if="notice === 'risk-guide'" data-testid="risk-guide">
          <p>只看一个等级会遗漏其他风险。分级依据是采购完成状态、承诺交期和供应商回复，无法据此判断项目一定会延期。</p>
          <p>未完成且逾期或今天到期的列为紧急。交期在未来七天窗口之外且已回复的未完成项正常跟进。其余未完成或状态不明的需要关注。</p>
          <div class="board-assistant__questions">
            <button
              v-for="level in ['紧急', '需要关注', '正常跟进']" :key="level" type="button"
              :disabled="busy || creating" @click="followUp('只看' + level + '的物料')">只看{{ level }}</button>
            <button type="button" :disabled="busy || creating" @click="followUp('项目风险分析')">查看全部风险</button>
          </div>
        </div>
        <div v-else-if="notice === 'purchase-clarify'" data-testid="purchase-clarify">
          <p>{{ t('未执行查询。请用双引号标出供应商全名，交期或回复日期用年-月-日。金额按人民币行金额合计。', 'No query ran. Quote the full supplier name and use YYYY-MM-DD for delivery or reply dates. Amounts sum CNY line values.') }}</p>
          <p>{{ purchaseExample }}</p>
          <button v-if="restorable" type="button" data-testid="purchase-restore" :disabled="busy || creating" @click="restorePurchase">
            {{ t('按上次筛选重新查询', 'Run previous filters again') }}
          </button>
        </div>
        <p v-else-if="notice === 'unsupported'">
          {{ t('请选择下方的常用问题，查询项目看板或核对采购跟进记录。', 'Choose a question below to read the project board or check purchase follow-ups.') }}
        </p>
        <p v-else-if="notice === 'interpretation-unavailable'">
          {{ t('暂时无法解析输入的问题。你仍可选择下方的常用问题查询。', 'Free-text questions are temporarily unavailable. Choose a question below to continue.') }}
        </p>
        <p v-else-if="notice === 'unavailable'">{{ t('当前无法读取此项目的助理结果。', 'The assistant result for this project is unavailable.') }}</p>
        <template v-else-if="operations">
          <p v-for="(entry, index) in operations.data.lines" :key="index">{{ t(entry.zh, entry.en) }}</p>
          <small>{{ t('来源', 'Source') }} · {{ t(operations.data.source.zh, operations.data.source.en) }} · {{ projectNo }}
            · {{ t('读取于', 'Read at') }} {{ operations.readAt.toLocaleTimeString(locale) }}</small>
        </template>
        <template v-else-if="review">
          <p>{{ t('对照 PLM 冻结基线中的变化行，输入子件在备料表使用的图号。', 'Check the changed line in the frozen PLM comparison and enter the child drawing number used on this sheet.') }}</p>
          <form class="board-assistant__form" @submit.prevent="ask('bom_review_candidates', { code: drawing.trim() })">
            <label>{{ t('子件图号', 'Child drawing number') }}
              <input v-model="drawing" maxlength="240" required @input="review = { kind: 'input' }; evidenceChanged = false" />
            </label>
            <button :disabled="!drawing.trim()">{{ t('查找候选行', 'Find candidate rows') }}</button>
          </form>
          <p v-if="review.kind === 'missing'">{{ t('当前视图无法核实项目号、图号或有效状态。', 'This view cannot verify the project, drawing number or active status.') }}</p>
          <template v-if="review.kind === 'answer'">
            <p>{{ t('当前读取窗口中可见的候选行', 'Visible candidate rows in this read window') }} · {{ review.rows.length }}</p>
            <small>{{ projectNo }} · {{ review.viewName }} · {{ review.code }}</small>
            <p>{{ t('每次最多核对当前视图首批 200 行匹配记录。', 'Each read checks up to the first 200 matching rows in this view.') }}</p>
            <p v-if="review.rows.length">{{ t('逐行核对父组件和装配位置，再决定是否调整备料。', 'Verify the parent and assembly position for each candidate before adjusting stock preparation.') }}</p>
            <p v-if="evidenceChanged">{{ t('所选记录已不在当前结果中。', 'The selected record is no longer in the current results.') }}</p>
            <ul>
              <li v-for="row in review.rows" :key="row.id">
                <button type="button" @click="ask('bom_review_candidates', { evidenceId: row.id, code: review.code })">
                  {{ row.name || review.code }} · {{ row.id }}
                </button>
                <span v-if="row.parent"> · {{ t('父组件图号', 'Parent drawing') }} {{ row.parent }}</span>
                <span v-if="row.path"> · {{ t('展开路径', 'BOM path') }} {{ row.path }}</span>
                <span v-if="row.manual"> · {{ t('人工补充', 'Manual supplement') }}</span>
              </li>
            </ul>
          </template>
        </template>
        <template v-else-if="changes">
          <p v-for="(entry, index) in changes.data.lines" :key="index">{{ t(entry.zh, entry.en) }}</p>
          <small>{{ t('来源', 'Source') }} · {{ t(changes.data.source.zh, changes.data.source.en) }} · {{ projectNo }}
            · {{ t('读取于', 'Read at') }} {{ changes.readAt.toLocaleTimeString(locale) }}</small>
          <p v-if="evidenceChanged">{{ t('所选记录已不在本次可核对的结果中。', 'The selected record is outside the results you can currently verify.') }}</p>
          <div v-if="changes.data.evidence.length" class="board-assistant__questions">
            <span>{{ t('本次计划和视图读取中可核对的记录', 'Records verified on the current plan and view pages') }}</span>
            <button
v-for="(item, index) in changes.data.evidence" :key="item.id" type="button"
              @click="ask(changes.intent, { evidenceId: item.id })">
              {{ item.label || t('查看记录', 'View record') + ' ' + (index + 1) }}
              {{ item.manual ? t(' · 人工补充', ' · Manual supplement') : '' }}
            </button>
          </div>
        </template>
        <template v-else-if="procurement">
          <div class="board-assistant__context">
            <strong data-testid="purchase-context">
              {{ t('当前条件', 'Current filters') }} · {{ label(PURCHASE_CONDITIONS[procurement.intent]) }}
              <template v-if="purchaseOptionLabel"> · {{ purchaseOptionLabel }}</template>
              <span v-if="procurement.filters.supplier" class="board-assistant__criterion">{{ t('供应商', 'Supplier') }} · {{ procurement.filters.supplier }}</span>
              <span v-if="deliveryPeriod" class="board-assistant__criterion">{{ t('承诺交期', 'Promised delivery') }} · {{ deliveryPeriod }}</span>
              <span v-if="replyPeriod" class="board-assistant__criterion">{{ t('回复日期', 'Reply date') }} · {{ replyPeriod }}</span>
            </strong>
            <div class="board-assistant__context-actions">
              <button
                v-if="procurement.history.length" type="button" data-testid="purchase-undo" :disabled="creating"
                @click="followUp(t('撤销上一步筛选', 'Undo last filter'))"
              >{{ t('撤销筛选', 'Undo last filter') }}</button>
              <button type="button" data-testid="purchase-context-reset" :disabled="creating" @click="!creating && reset()">{{ t('重新开始', 'Start over') }}</button>
            </div>
          </div>
          <p v-if="evidenceChanged">{{ t('所选记录已不在本次可查看的结果中。', 'The selected record is outside the results you can currently view.') }}</p>
          <p v-if="procurement.data.kind === 'missing'">
            {{ t('当前视图缺少或无法读取所需字段', 'Required fields are missing or unreadable in this view') }} ·
            {{ procurement.data.fields.map(key => label(PROCUREMENT_FIELDS[key])).join('、') }}
          </p>
          <p v-else-if="procurement.data.kind === 'dictionary'">{{ t('当前表没有可用的自制/外购选项字典。', 'The table has no usable make-or-buy dictionary.') }}</p>
          <p v-else-if="procurement.data.kind === 'too_large'" data-testid="purchase-too-large">
            {{ t('数据量超过助理的读取上限，无法核实完整结果。请缩小来源表范围后再查。', 'The source exceeds the assistant scan limit. Narrow the source table before requesting a total.') }}
          </p>
          <p v-else-if="procurement.data.kind === 'filter_unavailable'" data-testid="purchase-filter-unavailable">
            {{ t('当前视图无法核实筛选条件。请确认所需的供应商、采购回复日期、承诺交期或行采购金额列已配置且可见。', 'The filter is unavailable. Check access to the requested supplier, reply date, promised delivery or CNY amount columns.') }}
          </p>
          <template v-else-if="procurement.data.kind === 'choose'">
            <p>{{ t('本项目的哪个选项代表外购？', 'Which option means purchased for this project?') }}</p>
            <div class="board-assistant__questions">
              <button
v-for="option in procurement.data.options" :key="option" type="button"
                @click="confirmOption(option)">{{ option }}</button>
            </div>
          </template>
          <template v-else-if="procurement.data.kind === 'answer'">
            <p v-if="procurement.weeklyTotal != null" data-testid="purchase-weekly">
              <strong>{{ t('未完成外购共', 'Unfinished purchase rows') }} {{ procurement.weeklyTotal }} {{ t('行，其中', 'including') }}
                {{ procurement.filters.deliveryWindow === 'nextWeek' ? t('下周到期', 'due next week') : t('本周到期', 'due this week') }}
                {{ procurement.data.matched }} {{ t('行。', 'rows.') }}</strong>
              {{ t('下方仅列出所选周的核对明细。', 'Only rows for the selected week are listed below.') }}
            </p>
            <p
              :class="{ 'board-assistant__count': procurement.showCount }"
              :data-testid="procurement.showCount ? 'purchase-count' : undefined">
              {{ t('本次核对', 'Reviewed') }} {{ procurement.data.reviewed }} {{ t('行有效记录，命中', procurement.data.projectTotal ? 'active project rows, with' : 'active rows on this page, with') }}
              <span class="board-assistant__matches"><strong>{{ procurement.data.matched }}</strong> {{ t('行。', procurement.data.matched === 1 ? 'match.' : 'matches.') }}</span>
              <span v-if="procurement.data.distinctMaterials !== null" class="board-assistant__materials">
                {{ t('命中记录涉及', 'Matching records cover') }} {{ procurement.data.distinctMaterials }} {{ t('种物料。', 'distinct materials.') }}
              </span>
            </p>
            <div
              v-if="procurement.data.projectTotal && !procurement.weekly && modelCenter?.cloudResults && modelCenter.cloudChat"
              class="board-assistant__cloud" data-testid="qian-public-analysis">
              <strong>{{ t('公网模型分析', 'Public analysis') }} · {{ modelCenter.chatLabel }}</strong>
              <p>{{ modelCenter.cloudHost }}</p>
              <p>{{ t('需有导出权限，系统会重新查询。汇总只含查询类型、计数和分类统计，不含金额、供应商、项目、物料或日期。', 'Export access is required. We refresh the query. Summaries include only the query type, counts and categories. They exclude amounts, suppliers, projects, materials and dates.') }}</p>
              <p v-if="modelCenter.cloudDetails && procurement.data.rows.length">{{ t('选择明细会额外发送最多 10 行的脱敏状态。', 'Details also send de-identified statuses for up to 10 rows.') }}</p>
              <div class="board-assistant__questions">
                <button type="button" :disabled="busy || creating || !!analysisRequest" @click="analyze('summary')">{{ t('同意发送汇总', 'Send summary') }}</button>
                <button v-if="modelCenter.cloudDetails && procurement.data.rows.length" type="button" :disabled="busy || creating || !!analysisRequest" @click="analyze('details')">{{ t('同意发送汇总和脱敏明细', 'Send summary and de-identified details') }}</button>
              </div>
              <p v-if="analysisRequest">{{ t('正在分析…', 'Analyzing…') }}</p>
              <p v-else-if="analysisError">{{ analysisError }}</p>
              <template v-else-if="analysis">
                <strong>{{ t('模型建议，仅供参考', 'Model suggestion, for reference only') }}</strong>
                <p class="board-assistant__analysis">{{ analysis }}</p>
              </template>
            </div>
            <StockPreparationPurchaseReport
              v-if="procurement.data.report" :report="procurement.data.report" :rows="procurement.data.rows"
              :truncated="procurement.data.truncated" :zh="locale === 'zh-CN'" :disabled="creating"
              :action-text="procurement.action" :action-pending="procurement.actionPending" :tier="procurement.filters.tier"
              @prompt="followUp" @supplier="supplier => ask('unfinished_purchases', { filters: { supplier }, showCount: true })"
              @inspect="openEvidence" />
            <small v-if="(procurement.weekly || procurement.filters.supplier) && procurement.intent === 'unfinished_purchases'">
              {{ t('按采购未完成统计。承诺交期不能证明实际到货，也不能确定项目会延期。', 'Open purchase records and promised dates cannot confirm receipt or predict delays.') }}
            </small>
            <small v-if="procurement.data.deliveryPeriod">
              {{ procurement.filters.deliveryWindow === 'overdue' ? t('交期逾期且未完成，交期截至', 'Overdue and unfinished, due through') : t('承诺交期', 'Promised delivery') }}
              {{ [procurement.data.deliveryPeriod.from, procurement.data.deliveryPeriod.to].filter(Boolean).join(' – ') }}
              · {{ procurement.data.deliveryPeriod.timeZone }}
            </small>
            <div v-if="exceptionSummary" class="board-assistant__exceptions" data-testid="purchase-exceptions">
              <strong>{{ t('采购异常核对 · 未完成外购件', 'Purchase exceptions · unfinished purchases') }}</strong>
              <p v-if="exceptionSummary.partial">{{ t('下列状态仅统计已显示的记录。', 'Status counts cover the displayed rows only.') }}</p>
              <p>{{ t('未回复', 'Awaiting reply') }} {{ exceptionSummary.waiting }} · {{ t('已回复未完成', 'Replied but unfinished') }} {{ exceptionSummary.replied }}</p>
              <p v-if="exceptionSummary.unknown">{{ t('另有待核实记录', 'Other rows to verify') }} {{ exceptionSummary.unknown }}</p>
              <p v-if="procurement.filters.deliveryWindow === 'overdue'">
                {{ t('承诺交期早于今天且采购未完成才计为逾期。', 'Overdue requires a promised date before today and an unfinished purchase.') }}
                {{ procurement.data.matched ? t('当前记录无法确认实际延误原因，请核实采购回复及供应商交期。', 'The cause is unconfirmed. Check the purchase reply and supplier commitment.') : t('没有确认逾期的外购件。', 'No confirmed overdue purchases.') }}
              </p>
            </div>
            <table v-if="procurement.data.supplierGroups?.length" class="board-assistant__suppliers">
              <thead><tr><th>{{ t('供应商', 'Supplier') }}</th><th>{{ t('行数', 'Rows') }}</th><th v-if="procurement.filters.sumCny">{{ t('金额（元）', 'CNY') }}</th></tr></thead>
              <tbody>
                <tr v-for="group in procurement.data.supplierGroups" :key="JSON.stringify(group.supplier)">
                  <td>{{ group.supplier ?? t('未填供应商', 'Unassigned') }}</td><td>{{ group.count }}</td>
                  <td v-if="procurement.filters.sumCny">{{ group.amountCnyCents == null ? '—' : formatCny(group.amountCnyCents) }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="procurement.filters.sumCny" data-testid="purchase-amount">
              <strong v-if="procurement.data.amountCnyCents != null">{{ t('采购金额合计', 'Purchase total') }} · ¥{{ formatCny(procurement.data.amountCnyCents) }}</strong>
              <span v-else>{{ t('部分金额或采购状态无法核实，未计算合计。', 'Some amounts or purchase statuses are uncertain. No total was calculated.') }}</span>
            </p>
            <small>{{ t('来源：项目备料视图', 'Source: stock-preparation view') }} · {{ projectNo }} · {{ procurement.data.viewName }}
              · {{ t('读取于', 'Read at') }} {{ procurement.readAt.toLocaleTimeString(locale) }}</small>
            <small v-if="procurement.data.projectTotal" data-testid="purchase-project-total">
              {{ t('已统计当前视图中你可见的全部项目记录。', 'Counted all project rows visible to you in this view.') }}
              <template v-if="procurement.data.truncated">
                <span class="board-assistant__preview-note">{{ t('下方优先预览确定命中项，最多', 'Preview prioritizes confirmed matches, up to') }} {{ PROCUREMENT_PAGE_SIZE }} {{ t('行。', 'rows.') }}</span>
              </template>
            </small>
            <p v-else-if="procurement.data.windowMayBePartial" class="board-assistant__partial" data-testid="purchase-partial">
              {{ t('仅统计首批记录中你可见的行，最多读取', 'Counts cover only visible rows on the first page, up to') }}
              {{ PROCUREMENT_PAGE_SIZE }} {{ t('行。项目中可能还有其他匹配项。', 'rows. The project may have more matches.') }}
            </p>
            <small v-else>{{ t('仅统计首个读取窗口内你可见的记录，最多', 'Counts cover only project rows visible to you in the first window, up to') }}
              {{ PROCUREMENT_PAGE_SIZE }} {{ t('行。', 'rows.') }}</small>
            <div v-if="followUpQuestions.length" class="board-assistant__questions">
              <button v-for="prompt in followUpQuestions" :key="prompt" type="button" :disabled="creating" @click="followUp(prompt)">
                {{ prompt }}
              </button>
            </div>
            <section v-for="section in groupedRows" :key="section.key">
              <strong>{{ label(FOLLOW_UP_GROUPS[section.key]) }} ({{ procurement.data.truncated ? t('预览 ', 'Preview ') : '' }}{{ section.rows.length }})</strong>
              <ul>
                <li v-for="(row, index) in section.rows" :key="row.id">
                  <button type="button" :disabled="creating" @click="openEvidence(row.id)">{{ row.label || t('查看记录', 'View record') + ' ' + (index + 1) }}</button>
                  <span v-if="row.manual"> · {{ t('人工补充', 'Manual supplement') }}</span>
                  <span v-if="procurement.intent === 'unfinished_purchases'"> · {{ t('回复日期', 'Reply date') }} {{ row.replyDate || '—' }}</span>
                </li>
              </ul>
            </section>
            <StockPreparationFollowUpTable
              v-if="followUpSource && procurement.data.matched > 0"
              ref="followUpTable"
              :disabled="sharedView?.open"
              :source="followUpSource"
              :match-count="procurement.data.matched"
              :is-zh="locale === 'zh-CN'"
              @created="target => emit('open-multitable', target)"
              @access-changed="onDraftAccessChanged"
            />
            <p v-else-if="followUpSource && followUpHint !== 'empty'">{{ t('本次没有可生成跟进表的确定命中项。', 'This read found no confirmed matches for a follow-up table.') }}</p>
            <StockPreparationSharedView
              v-if="followUpSource && procurement.intent !== 'unanswered_unfinished_purchases' && procurement.data.canSaveView"
              ref="sharedView"
              :disabled="followUpTable?.open"
              :source="followUpSource"
              :is-zh="locale === 'zh-CN'"
              @saved="target => emit('open-multitable', target)"
              @access-changed="onDraftAccessChanged"
            />
          </template>
        </template>
        <template v-else-if="result">
          <p>{{ answerBoardQuestion(result.intent, result.board, locale) }}</p>
          <small>{{ t('来源：项目看板', 'Source: project board') }} · {{ result.board.projectNo }} ·
            {{ t('读取于', 'Read at') }} {{ result.readAt.toLocaleTimeString(locale) }}</small>
        </template>
      </div>
      <button
        v-if="canContinueInChat"
        class="board-assistant__continue"
        type="button"
        @click="startChat(question)"
      >{{ t('用通用问答继续', 'Continue in general chat') }}</button>
      <h3>{{ t('常用问题', 'Common questions') }}</h3>
      <details class="board-assistant__help">
        <summary>{{ t('如何按供应商和回复日期查询？', 'How do I filter by supplier and reply date?') }}</summary>
        <p>{{ t('试试“本周交货的外购件有几条？”或“按供应商统计下周交货的外购件金额合计多少？”。每周从周一开始，月底前包含今天，交期逾期指今天前应交且采购未完成。', 'Try “Group purchases due next week by supplier”. Weeks start on Monday. Overdue means unfinished and due before today.') }}</p>
        <p>{{ t('例如：供应商“星河”的外购件金额合计多少？可接着问“只看交期从2026-12-15到2026-12-20”。交期指承诺交货日期。', 'Try: Total amount for purchases from supplier “Star”. Then ask “Only delivery date from 2026-12-15 to 2026-12-20”. Delivery means promised delivery.') }}</p>
        <p>{{ t('供应商全名要加双引号。日期按采购回复日期筛选，包含起止两天。', 'Put the full supplier name in double quotes. Both ends of the purchase reply date range are included.') }}</p>
        <p>{{ purchaseExample }}</p>
        <p v-if="locale === 'zh-CN'">也可以连着问“星河还有多少没交货？其中哪些会影响本周交付？”然后问“那下周呢？”</p>
      </details>
      <div class="board-assistant__shortcuts">
        <button
          v-for="prompt in analysisPrompts" :key="prompt" type="button" :disabled="busy || creating"
          @click="followUp(prompt)">{{ prompt }}</button>
        <button
          type="button" data-testid="purchase-all" :disabled="busy || creating"
          @click="followUp(t('全部外购件', 'Show all purchases'))"
        >{{ t('查看全部外购件', 'Show all purchases') }}</button>
        <button
          v-for="item in BOARD_QUESTIONS" :key="item.id" type="button" :disabled="busy || creating"
          @click="choose(item)">
          {{ t(item.zh, item.en) }}
        </button>
      </div>
    </div>
  </AssistantSidePanel>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import AssistantLauncher, { assistantBrand } from '../../AssistantLauncher.vue'
import AssistantSidePanel from '../../AssistantSidePanel.vue'
import { onAuthSessionSwitch, readAuthSessionSignature, readStoredToken } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  BOARD_QUESTIONS, answerBoardQuestion, isChangeQuestion, isProcurementQuestion, routeBoardQuestion, type PurchaseCommand,
  type ProjectSummaryQuestionId, type ChangeQuestionId, type ProcurementQuestionId,
} from '../../../services/integration/stockPreparation/boardAssistant'
import { suggestsPurchaseCompletion } from '../../../services/integration/stockPreparation/purchaseEnglish'
import { isPurchaseCountRequest } from '../../../services/integration/stockPreparation/purchaseLanguage'
import { reportFollowUp, purchaseLimit, parsePurchaseQuery, parseWeeklyPurchase, type WeeklyPurchase, type PurchaseFilterCommand, type PurchaseFilters } from '../../../services/integration/stockPreparation/purchaseQueryLanguage'
import { readWeeklyPurchase } from '../../../services/integration/stockPreparation/weeklyPurchase'
import { nextPurchaseRead, type PurchaseConversation } from '../../../services/integration/stockPreparation/purchaseConversation'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard, type StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import {
  FOLLOW_UP_GROUPS, PROCUREMENT_FIELDS, PROCUREMENT_PAGE_SIZE, PURCHASE_CONDITIONS, readProcurementFollowUp,
  type FollowUpGroup, type ProcurementFollowUp, type PurchaseChoice, type PurchaseReadIntent,
} from '../../../services/integration/stockPreparation/procurementAssistant'

import { readBomReviewCandidates, type BomReview } from '../../../services/integration/stockPreparation/bomReviewAssistant'
import { multitableClient } from '../../../multitable/api/client'
import { readOperationsAnswer } from '../../../services/integration/stockPreparation/operationsAssistant'
import StockPreparationPurchaseReport from './StockPreparationPurchaseReport.vue'
import StockPreparationGeneralChat from './StockPreparationGeneralChat.vue'
import StockPreparationModelCenter from './StockPreparationModelCenter.vue'
import type { AssistantModelCenter } from '../../../multitable/api/assistantModelCenter'
import StockPreparationSharedView from './StockPreparationSharedView.vue'
import StockPreparationFollowUpTable from './StockPreparationFollowUpTable.vue'
import type { AssistantPurchaseFollowUpSource } from '../../../multitable/api/businessAssistantDrafts'
import { readChangeExplanation, type ChangeExplanation } from '../../../services/integration/stockPreparation/changeAssistant'

const props = defineProps<{ projectNo: string; scope: IntegrationScope; target?: StockPreparationFillTarget | null; canReadPlan?: boolean }>()
const emit = defineEmits<{ 'open-multitable': [target: StockPreparationFillTarget] }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const label = (pair: readonly [string, string]) => t(pair[0], pair[1])
const analysisPrompts = computed(() => [
  t('项目风险分析', 'Project delivery risks'),
  t('供应商履约分析', 'Supplier performance'),
  t('采购日报', 'Daily procurement report'),
  t('分析采购异常', 'Review procurement exceptions'),
  t('分析采购逾期原因', 'Explain overdue purchases'),
  t('本周供应商交付汇总', 'Summarize supplier deliveries this week'),
])
const purchaseExample = computed(() => t(
  '供应商“星河”，回复日期从2026-12-01到2026-12-13，未完成的外购件有几条？',
  'How many unfinished purchases from supplier "Star" with reply date from 2026-12-01 to 2026-12-13?',
))
const changeQuestions = BOARD_QUESTIONS.filter(item => isChangeQuestion(item.id))
const countQuestions = [
  { id: 'unanswered_purchases', zh: '有几条采购还没回复？', en: 'How many purchases have no reply?' },
  { id: 'unfinished_purchases', zh: '有几条采购还没完成？', en: 'How many purchases are unfinished?' },
] as const satisfies readonly { id: ProcurementQuestionId; zh: string; en: string }[]
type Question = typeof BOARD_QUESTIONS[number] | typeof countQuestions[number]
type QuestionSource = { question: string; session: string; tenantId: string; target: StockPreparationFillTarget }
type Interpretation = QuestionSource & { item: Question }
const suggestion = shallowRef<Interpretation | null>(null)
const purchaseRetry = shallowRef<QuestionSource | null>(null)
const operations = shallowRef<{ data: Extract<Awaited<ReturnType<typeof readOperationsAnswer>>, { kind: 'answer' }>; readAt: Date } | null>(null)
const panelId = useId()
const assistantTrigger = ref<InstanceType<typeof AssistantLauncher> | null>(null)
const open = ref(false)
const questionForm = ref<HTMLFormElement | null>(null)
const question = ref('')
const chatDraft = ref<string | null>(null)
const modelCenter = shallowRef<AssistantModelCenter | null>(null)
const cloudQuestion = shallowRef<{ question: string; modelId: string } | null>(null)
const managing = ref(false)
const modelSaving = ref(false)
const accessChanged = ref(false)
const modelRead = shallowRef<AbortController | null>(null)
const busy = ref(false)
const evidenceChanged = ref(false)
const limitMessages = {
  scope: ['只支持当前项目，请选择一个项目后再查询。', 'Choose one project. Cross-project reads are unavailable.'],
  write: ['未执行修改或发送。可在这里查看采购日报和跟进明细。', 'No changes or messages were sent. Review the daily report or purchase rows here.'],
  decision: ['下单决策需要人工确认。可先查看项目风险分析。', 'Purchasing decisions require human review. Check project risks first.'],
  order: ['暂不支持指定排序或前几条筛选，未执行查询。', 'Custom sorting and top-N filters are unavailable. No query ran.'],
} as const
const notice = ref<keyof typeof limitMessages | 'supplier-unverified' | 'risk-guide' | 'supplier-guide' | 'unsupported' | 'unavailable' | 'interpretation-unavailable' | 'purchase-clarify' | 'batch' | null>(null)
const followUpHint = ref<'week-scope' | 'query' | 'choice' | 'empty' | 'permission' | 'combined' | 'deadline'
  | 'nothing_to_undo' | 'not_filtered' | 'read_only' | 'no_overlap' | null>(null)
type ProcurementState = PurchaseConversation & {
  weeklyTotal?: number
  brief?: boolean
  action?: string | null
  actionPending?: boolean
  tenantId: string
  target: StockPreparationFillTarget
  data: ProcurementFollowUp
  readAt: Date
}
const changes = shallowRef<{ intent: ChangeQuestionId; data: ChangeExplanation; readAt: Date } | null>(null)
const procurement = shallowRef<ProcurementState | null>(null)
const analysis = ref('')
const analysisError = ref('')
const analysisRequest = shallowRef<AbortController | null>(null)

// Auxiliary advice can arrive independently of analysis of the same report.
watch([() => procurement.value?.data, () => modelCenter.value], () => {
  analysisRequest.value?.abort()
  analysisRequest.value = null
  analysis.value = ''
  analysisError.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => analysisRequest.value?.abort())

async function analyze(mode: 'summary' | 'details') {
  const state = procurement.value
  const center = modelCenter.value
  if (busy.value || creating.value || analysisRequest.value || sessionChanged()
    || !center?.cloudChat || !center.cloudModelId || !center.cloudHost || !center.cloudResults
    || state?.data.kind !== 'answer' || state.weekly || !state.data.projectTotal
    || (mode === 'details' && (!center.cloudDetails || !state.data.rows.length))) return
  const { sheetId, viewId, fieldId, projectFieldId, value } = state.data.choice
  const controller = new AbortController()
  analysisRequest.value = controller
  analysisError.value = ''
  analysis.value = ''
  const timer = setTimeout(() => controller.abort(), 125_000)
  const current = () => analysisRequest.value === controller && !sessionChanged()
  try {
    // Send a query definition to our server. Never forward rendered rows or a model-generated filter.
    const response = await multitableClient.analyzeAssistantPurchases({
      sheetId, viewId, fieldId, projectFieldId, purchaseOption: value,
      projectNo: props.projectNo, intent: state.intent, filters: state.filters,
    }, mode, center.cloudModelId, controller.signal)
    if (!current()) return
    if (controller.signal.aborted || response?.available !== true || typeof response.answer !== 'string'
      || !response.answer.trim() || response.answer.length > 1200) throw new Error()
    analysis.value = response.answer
  } catch (e) {
    if (!current()) return
    const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
    analysisError.value = status === 429
      ? t('请求过多或额度不足，请稍后重试。', 'Rate limit or quota reached. Try again later.')
      : t('未能完成分析，请重新核对导出权限、模型和查询结果。', 'Could not complete analysis. Check export access, model settings and query results.')
  } finally {
    clearTimeout(timer)
    if (analysisRequest.value === controller) analysisRequest.value = null
  }
}
type PreviousFilters = PurchaseConversation & Pick<ProcurementState, 'tenantId' | 'target'> & { choice: PurchaseChoice }
const restorable = shallowRef<PreviousFilters | null>(null)
function formatCny(cents: number) {
  const digits = String(cents).padStart(3, '0')
  return digits.slice(0, -2) + '.' + digits.slice(-2)
}
const deliveryPeriod = computed(() => {
  const { deliveryFrom, deliveryTo } = procurement.value?.filters ?? {}
  return deliveryFrom === deliveryTo ? deliveryFrom : [deliveryFrom, deliveryTo].join(' – ')
})
const replyPeriod = computed(() => {
  const { replyDateFrom, replyDateTo } = procurement.value?.filters ?? {}
  if (replyDateFrom === replyDateTo) return replyDateFrom
  return [replyDateFrom, replyDateTo].join(' – ')
})
const purchaseOptionLabel = computed(() => {
  const current = procurement.value
  if (current?.data.kind !== 'answer') return ''
  const value = current.data.choice.value
  return current.intent === 'all_purchases' && value === '外购' ? '' : value
})
const followUpQuestions = computed(() => {
  const current = procurement.value
  if (current?.data.kind !== 'answer') return []
  if (current.data.report) return []
  const prompts: string[] = []
  if (current.intent === 'unanswered_purchases' || current.intent === 'all_purchases') {
    prompts.push(t('其中哪些还没完成？', 'Which of these are unfinished?'))
  }
  if (current.intent === 'unfinished_purchases' || current.intent === 'all_purchases') {
    prompts.push(t('其中哪些还没回复？', 'Which of these are awaiting a reply?'))
  }
  if (current.intent === 'unanswered_unfinished_purchases') {
    prompts.push(t('去掉未完成条件', 'Remove the unfinished filter'), t('去掉未回复条件', 'Remove the unanswered filter'))
  }
  if (current.filters.groupSupplier) prompts.push(t('取消供应商分组', 'Remove supplier grouping'))
  else prompts.push(t('按供应商分组', 'Group by supplier'))
  if (current.filters.deliveryFrom || current.filters.deliveryWindow) prompts.push(t('去掉交期条件', 'Remove the delivery date filter'))
  if (current.filters.supplier) prompts.push(t('去掉供应商条件', 'Remove the supplier filter'))
  if (current.filters.replyDateFrom || current.filters.replyDateTo) prompts.push(t('去掉回复日期条件', 'Remove the reply date filter'))
  if (!current.showCount) prompts.push(t('还有几条？', 'How many are left?'))
  return prompts
})
const followUpTable = ref<InstanceType<typeof StockPreparationFollowUpTable> | null>(null)
const sharedView = ref<InstanceType<typeof StockPreparationSharedView> | null>(null)
const creating = computed(() => followUpTable.value?.open === true || sharedView.value?.open === true)
const committing = computed(() => followUpTable.value?.committing === true || sharedView.value?.committing === true)
const followUpSource = computed<AssistantPurchaseFollowUpSource | null>(() => {
  const state = procurement.value
  if (state?.data.kind !== 'answer' || state.intent === 'all_purchases' || state.data.canCreateFollowUp === false
    || Object.keys(state.filters).length) return null
  const { sheetId, viewId, value } = state.data.choice
  return { projectNo: props.projectNo, sheetId, viewId, purchaseOption: value, intent: state.intent }
})

const exceptionSummary = computed(() => {
  const current = procurement.value
  if (current?.intent !== 'unfinished_purchases' || current.data.kind !== 'answer') return null
  const { rows, truncated, windowMayBePartial } = current.data
  const waiting = rows.filter(row => row.group === 'unanswered_unfinished').length
  const replied = rows.filter(row => row.group === 'replied_unfinished').length
  return { waiting, replied, unknown: rows.length - waiting - replied, partial: truncated || windowMayBePartial }
})
const groupedRows = computed(() => {
  const data = procurement.value?.data
  if (data?.kind !== 'answer' || data.report) return []
  return (Object.keys(FOLLOW_UP_GROUPS) as FollowUpGroup[])
    .map(key => ({ key, rows: data.rows.filter(row => row.group === key) }))
    .filter(group => group.rows.length)
})
const result = shallowRef<{ intent: ProjectSummaryQuestionId; board: StockPreparationProjectBoard; readAt: Date } | null>(null)
const review = shallowRef<BomReview | null>(null)
const drawing = ref('')
let reviewTarget: StockPreparationFillTarget | null = null
let generation = 0
let questionVersion = 0
let observedSession = readAuthSessionSignature()

// One panel only. Cache a proposed filter, never a result, option or permission.
// Fold courtesy wording only. Reject identifiers, numbers and quoted values.
type SuggestedPurchase = 'unfinished_purchases' | 'unanswered_purchases'
const recentSuggestions = new Map<string, { intent: SuggestedPurchase; expires: number }>()
function suggestionKey(tenantId: string, input: string) {
  if (!/^[a-zA-Z\p{Script=Han} ，,。.!！?？]+$/u.test(input) || input.length > 160) return
  const text = input.trim().replace(/[。.!！?？]+$/, '')
    .replace(/^(?:请问|麻烦你|请帮我)[，, ]*|^(?:(?:could|can|would) you )?(?:please )?(?=show |list |count )/i, '')
    .replace(/ +/g, ' ')
  if (!text || !/(?:采购|外购|\b(?:purchases?|purchasing|procurement|buyers?)\b)/i.test(text)) return
  // Fold case only for generic English requests, never a supplier or project identifier.
  const generic = /^(?:show|list|count|which|how many) (?:purchase|purchasing|procurement|purchases) [a-z ]+$/i.test(text)
    && !/\b(?:supplier|vendor|project|for|from|by|named)\b/i.test(text)
  return JSON.stringify([tenantId, generic ? text.toLowerCase() : text])
}

let modelSnapshot: Promise<void> | undefined
function readModelCenter() {
  modelSnapshot = loadModelCenter()
}

async function loadModelCenter() {
  if (!open.value || !props.target?.sheetId || !props.target.viewId || !readStoredToken()) return
  const session = readAuthSessionSignature()
  if (session === 'invalid') return
  const request = new AbortController()
  modelRead.value = request
  const timeout = setTimeout(() => request.abort(), 15_000)
  try {
    const data = await multitableClient.assistantModelCenter(request.signal)
    if (!request.signal.aborted && session === readAuthSessionSignature()) modelCenter.value = data
  } catch {
    // Model metadata is optional. Never grant access from local storage or disrupt a board query.
  } finally {
    clearTimeout(timeout)
    if (modelRead.value === request) modelRead.value = null
  }
}

function dropModelAccess() {
  modelRead.value?.abort()
  modelRead.value = null
  modelCenter.value = null
  managing.value = false
  modelSaving.value = false
  accessChanged.value = true
}

function clearConversation() {
  dropModelAccess()
  accessChanged.value = false
  recentSuggestions.clear()
  chatDraft.value = null
  reset()
}

const canContinueInChat = computed(() => props.target?.sheetId && props.target.viewId
  && !busy.value && !creating.value && question.value.trim()
  && (notice.value === 'unsupported' || notice.value === 'purchase-clarify' || notice.value === 'interpretation-unavailable'))

function showBoard() {
  if (sessionChanged() || modelSaving.value) return
  managing.value = false
  chatDraft.value = null
}

function openModelCenter() {
  if (sessionChanged() || !modelCenter.value?.canManage || managing.value || busy.value || creating.value) return
  reset()
  chatDraft.value = null
  managing.value = true
}

function startChat(prefill: string) {
  if (sessionChanged() || busy.value || creating.value || modelSaving.value || chatDraft.value !== null) return
  managing.value = false
  reset()
  chatDraft.value = prefill
}

function reset() {
  observedSession = readAuthSessionSignature()
  generation++
  cloudQuestion.value = null
  operations.value = null
  suggestion.value = null
  purchaseRetry.value = null
  restorable.value = null
  review.value = null
  drawing.value = ''
  reviewTarget = null
  evidenceChanged.value = false
  changes.value = null
  procurement.value = null
  result.value = null
  notice.value = null
  followUpHint.value = null
  busy.value = false
  question.value = ''
}

watch(() => [props.projectNo, props.scope.tenantId, props.scope.workspaceId, props.target?.sheetId, props.target?.viewId, props.canReadPlan], () => {
  clearConversation()
  void readModelCenter()
}, { flush: 'sync' })
watch(question, () => {
  questionVersion++
  cloudQuestion.value = null
  if (procurement.value?.actionPending) {
    procurement.value = { ...procurement.value, actionPending: false }
  }
  suggestion.value = null
  purchaseRetry.value = null
  restorable.value = null
  followUpHint.value = null
}, { flush: 'sync' })
function sessionChanged() {
  if (observedSession === readAuthSessionSignature()) return false
  clearConversation()
  return true
}
const onSessionStorage = () => { sessionChanged() }
if (typeof window !== 'undefined') {
  window.addEventListener('storage', onSessionStorage)
  window.addEventListener('focus', onSessionStorage)
}
const stopSessionWatch = onAuthSessionSwitch(clearConversation)
onBeforeUnmount(() => {
  stopSessionWatch()
  modelRead.value?.abort()
  if (typeof window !== 'undefined') {
    window.removeEventListener('storage', onSessionStorage)
    window.removeEventListener('focus', onSessionStorage)
  }
  reset()
})

function close() {
  if (committing.value || modelSaving.value) return
  open.value = false
  clearConversation()
}

function toggle() {
  if (open.value) return close()
  open.value = true
  void readModelCenter()
}

function choose(item: Question) {
  if (creating.value) return
  question.value = t(item.zh, item.en)
  // A shortcut may be several screens below the answer on a short mobile viewport.
  questionForm.value?.scrollIntoView?.({ block: 'nearest' })
  void ask(item.id)
}

function onDraftAccessChanged() {
  reset()
  notice.value = 'unavailable'
}

function followUp(text: string) {
  if (creating.value || busy.value || sessionChanged()) return
  question.value = text
  questionForm.value?.scrollIntoView?.({ block: 'nearest' })
  submit()
}

// Resolve against the current filter definition. A follow-up never asks the model to
// interpret a selection, and reads go through the same scope checks as the first turn.
function handlePurchaseCommand(command: PurchaseCommand | PurchaseFilterCommand) {
  if (command === 'reset') {
    reset()
    return
  }
  const prior = procurement.value
  if (command === 'all_purchases' && prior?.data.kind !== 'answer') {
    return void ask('all_purchases', { showCount: isPurchaseCountRequest(question.value) })
  }
  if (!prior) {
    const submitted = question.value
    reset()
    question.value = submitted
    followUpHint.value = command === 'deadline' ? 'deadline' : command === 'undo_filter' ? 'nothing_to_undo' : 'query'
    return
  }
  if (prior.data.kind !== 'answer') {
    if (command === 'deadline') followUpHint.value = 'deadline'
    else if (prior.data.kind === 'choose') {
      if (command === 'purchased' && prior.data.options.includes('外购')) confirmOption('外购')
      else followUpHint.value = 'choice'
    } else if (command === 'refresh' || command === 'purchased') {
      void ask(prior.intent, { weekly: prior.weekly, showCount: prior.showCount, filters: prior.filters })
    } else followUpHint.value = 'query'
    return
  }
  if (prior.filters.report) {
    if (command === 'refresh') return void ask(prior.intent, { filters: prior.filters, showCount: true })
    if (command === 'all_purchases') return void ask('all_purchases')
    followUpHint.value = 'read_only'
    return
  }
  if ((command === 'table' || command === 'share') && !followUpSource.value) {
    followUpHint.value = 'read_only'
    return
  }
  if (command === 'table') {
    if (prior.data.matched === 0) followUpHint.value = 'empty'
    else followUpTable.value?.start()
    return
  }
  if (command === 'share') {
    if (prior.intent === 'unanswered_unfinished_purchases') followUpHint.value = 'combined'
    else if (!prior.data.canSaveView) followUpHint.value = 'permission'
    else sharedView.value?.start()
    return
  }
  const next = nextPurchaseRead(prior, command, isPurchaseCountRequest(question.value))
  if (typeof next === 'string') {
    followUpHint.value = next
    return
  }
  void ask(next.intent, {
    weekly: next.weekly, showCount: next.showCount, history: next.history, filters: next.filters, explainDeadline: command === 'deadline',
  })
}

const scopeWeek = computed(() => question.value.includes('下周') ? '下周' : '本周')

function submit() {
  if (sessionChanged() || busy.value || creating.value) return
  if (/^(?:请)?生成管理摘要[。！!？?]?$/.test(question.value.trim())) {
    if (procurement.value?.actionPending) return
    return void ask('all_purchases', { filters: { report: 'daily' }, brief: true, showCount: true })
  }
  const submitted = question.value
  const route = routeBoardQuestion(submitted)
  if (route.kind === 'batch') {
    reset()
    question.value = submitted
    notice.value = 'batch'
    return
  }
  const state = procurement.value
  const report = state?.data.kind === 'answer' ? state.data.report : undefined
  const blocked = /[“”"]/.test(question.value) ? undefined : purchaseLimit(question.value)
  if (blocked && (state?.data.kind === 'answer' || /跨项目|删除|发送|下单/.test(question.value))) {
    reset()
    question.value = submitted
    notice.value = blocked
    return
  }
  const suppliers = report?.kind === 'suppliers' ? report.suppliers.map(g => g.supplier) : undefined
  const weekly = parseWeeklyPurchase(submitted, suppliers)
  if (weekly?.kind === 'clarify') {
    reset()
    question.value = submitted
    notice.value = blocked ?? 'purchase-clarify'
    return
  }
  if (weekly) return void ask('unfinished_purchases', { weekly, showCount: true })
  if (state?.data.kind === 'answer' && state.filters.supplier && /供应商/.test(submitted)
    && /交货|交期|交付日期/.test(submitted) && /本周/.test(submitted) !== /下周/.test(submitted)
    && !/[“”"]/.test(submitted)) {
    followUpHint.value = 'week-scope'
    return
  }
  const next = reportFollowUp(question.value, suppliers ?? [],
    state?.data.kind === 'answer' && (!!state.filters.supplier || !!state.weekly))
  if (next?.kind === 'query') return void ask(next.intent, { filters: next.filters, showCount: true })
  if (next?.kind === 'refine') return handlePurchaseCommand(next)
  if (report?.kind === 'suppliers' && next?.kind === 'clarify' && /验收|入库|到货|付款|结清|合同|履约|供货|交付|签收|收货|对账|结算/.test(submitted)) {
    reset()
    question.value = submitted
    notice.value = 'supplier-guide'
    return
  }
  if (report?.kind === 'risk' && /紧急|需要关注|正常跟进|风险等级|风险分级/.test(submitted)) {
    reset()
    question.value = submitted
    notice.value = 'risk-guide'
    return
  }
  if (next?.kind === 'clarify') {
    reset()
    question.value = submitted
    notice.value = 'purchase-clarify'
    return
  }
  if (route.kind === 'command') return handlePurchaseCommand(route.command)
  if (route.kind === 'question') {
    const showCount = isProcurementQuestion(route.intent) && isPurchaseCountRequest(question.value)
    return void ask(route.intent, { showCount })
  }
  const purchase = route.kind === 'unrecognized' ? parsePurchaseQuery(submitted, !!procurement.value) : undefined
  if (purchase?.kind === 'query') return void ask(purchase.intent, { filters: purchase.filters, showCount: purchase.showCount })
  if (purchase?.kind === 'refine' || purchase?.kind === 'remove') return handlePurchaseCommand(purchase)
  const prior = procurement.value
  reset()
  question.value = submitted
  const limit = purchaseLimit(submitted)
  if (limit) notice.value = limit
  else if (purchase?.kind === 'clarify' || prior?.data.kind === 'answer'
    && (prior.filters.supplier || prior.filters.report) && /供应商|交期|交货|未完成|本周|下周|紧急|关注|跟进/.test(submitted)) {
    notice.value = 'purchase-clarify'
    // Discard the rows. Retain only the previous definition until the input,
    // principal, or board changes. Restoring always makes a new authorized read.
    if (prior?.data.kind === 'answer') {
      const { tenantId, target, intent, showCount, filters, weekly, history } = prior
      restorable.value = { tenantId, target, intent, showCount, filters, weekly, history, choice: prior.data.choice }
    }
  } else if (props.target?.sheetId && props.target.viewId) void interpretQuestion(submitted)
  else notice.value = 'unsupported'
}

function restorePurchase() {
  if (sessionChanged() || busy.value || creating.value || !restorable.value) return
  const previous = restorable.value
  question.value = ''
  void ask(previous.intent, {
    choice: previous.choice, filters: previous.filters, weekly: previous.weekly, history: previous.history,
    showCount: previous.showCount, previousScope: previous,
  })
}

function matchesInterpretationTarget(board: StockPreparationProjectBoard, target: StockPreparationFillTarget) {
  return board.pullTargetReady === true && board.fillTarget?.sheetId === target.sheetId && board.fillTarget?.viewId === target.viewId
}

async function checkChatAccess(signal: AbortSignal): Promise<string | null> {
  if (sessionChanged() || chatDraft.value === null) return null
  const current = generation
  const target = props.target
  const board = await readStockPreparationProjectBoard(
    { ...props.scope, projectNo: props.projectNo }, { cache: 'no-store', signal },
  )
  if (signal.aborted || current !== generation || sessionChanged() || chatDraft.value === null
    || !target?.sheetId || !target.viewId || board?.assistantEnabled !== true
    || board.projectNo !== props.projectNo || !board.tenantId
    || (props.scope.tenantId && props.scope.tenantId !== board.tenantId)
    || !matchesInterpretationTarget(board, target)) return null
  return board.tenantId
}

function confirmCloudQuestion() {
  const pending = cloudQuestion.value
  cloudQuestion.value = null
  if (busy.value || creating.value || sessionChanged() || !pending || question.value !== pending.question
    || !modelCenter.value?.cloudQuick || modelCenter.value.quickCloudModelId !== pending.modelId) return
  void interpretQuestion(pending.question, pending.modelId)
}

async function interpretQuestion(submitted: string, confirmedId?: string) {
  const current = ++generation
  const session = readAuthSessionSignature()
  const target = props.target
  const submittedVersion = questionVersion
  const isCurrent = () => current === generation && session === readAuthSessionSignature()
    && submittedVersion === questionVersion && question.value === submitted
  busy.value = true
  try {
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo: props.projectNo }, { cache: 'no-store' }).catch(() => null)
    if (!isCurrent()) return
    if (!target || board?.assistantEnabled !== true || board.projectNo !== props.projectNo || !board.tenantId
      || (props.scope.tenantId && props.scope.tenantId !== board.tenantId) || !matchesInterpretationTarget(board, target)) {
      notice.value = 'unavailable'
      return
    }
    const source = { tenantId: board.tenantId, target: { ...target } }
    const key = suggestionKey(board.tenantId, submitted)
    const cached = key && recentSuggestions.get(key)
    if (cached && cached.expires > Date.now()) {
      const item = BOARD_QUESTIONS.find(item => item.id === cached.intent)
      if (item) {
        suggestion.value = { item, question: submitted, session, ...source }
        return
      }
    }
    const local = suggestsPurchaseCompletion(submitted)
    if (!local && !modelCenter.value && modelSnapshot) {
      await modelSnapshot
      if (!isCurrent()) return
    }
    if (!local && modelCenter.value?.cloudQuick) {
      const modelId = modelCenter.value.quickCloudModelId
      if (!modelId || !modelCenter.value.quickCloudHost) return
      if (confirmedId !== modelId) {
        cloudQuestion.value = { question: submitted, modelId }
        return
      }
    }
    const result = local
      ? { available: true, intent: 'unfinished_purchases' as const }
      : confirmedId
        ? await multitableClient.interpretStockPreparationAssistant(source.target.sheetId, submitted, confirmedId)
        : await multitableClient.interpretStockPreparationAssistant(source.target.sheetId, submitted)
    if (!isCurrent()) return
    // A topic match can offer new questions, never select an intent or start a read.
    if (result.intent === 'clarify' && typeof result.available === 'boolean'
      && /采购|外购|外采|供应商|买料|\b(?:purchases?|purchasing|purchased|procurement|suppliers?|vendors?|buyers?)\b/i.test(submitted)) {
      purchaseRetry.value = { question: submitted, session, ...source }
    }
    if (result.available !== true) {
      notice.value = 'interpretation-unavailable'
      return
    }
    const item = BOARD_QUESTIONS.find(item => item.id === result.intent)
    if (key && !local && item && isProcurementQuestion(item.id)) {
      recentSuggestions.delete(key)
      if (recentSuggestions.size >= 16) recentSuggestions.delete(recentSuggestions.keys().next().value!)
      recentSuggestions.set(key, { intent: item.id, expires: Date.now() + 120_000 })
    }
    if (item) suggestion.value = { item, question: submitted, session, ...source }
    else notice.value = 'unsupported'
  } catch {
    if (isCurrent()) notice.value = 'interpretation-unavailable'
  } finally {
    if (current === generation) busy.value = false
  }
}

function confirmPurchase(source: QuestionSource | null, item: Question, showCount: boolean) {
  if (sessionChanged() || !source || busy.value || creating.value || source.question !== question.value
    || source.session !== readAuthSessionSignature() || !isProcurementQuestion(item.id)) return
  question.value = t(item.zh, item.en)
  void ask({ ...source, question: question.value, item }, { showCount })
}

function acceptInterpretation(format?: 'list' | 'count') {
  const selected = suggestion.value
  // The interpretation API only supplies the intent. Let the user choose
  // the presentation before running a fresh, scope-checked purchase read.
  if (selected && isProcurementQuestion(selected.item.id)) {
    if (!format) return
    const item = format === 'count' ? countQuestions.find(row => row.id === selected.item.id) : selected.item
    if (item) confirmPurchase(selected, item, format === 'count')
    return
  }
  if (format) return
  if (sessionChanged()) return
  if (selected && selected.session !== readAuthSessionSignature()) { reset(); return }
  if (!selected || selected.question !== question.value) return
  void ask(selected)
}

function confirmOption(value: string) {
  const state = procurement.value
  if (state?.data.kind !== 'choose') return
  void ask(state.intent, { weekly: state.weekly, brief: state.brief, choice: { ...state.data.source, value }, showCount: state.showCount, filters: state.filters })
}

function openEvidence(recordId: string) {
  const state = procurement.value
  if (state?.data.kind !== 'answer') return
  void ask(state.intent, { weekly: state.weekly, evidenceId: recordId, showCount: state.showCount, history: state.history, filters: state.filters })
}

function navigateToRecord(target: StockPreparationFillTarget, id: string) {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '')
  window.location.assign(`${base}/multitable/${encodeURIComponent(target.sheetId)}/${encodeURIComponent(target.viewId)}#recordId=${encodeURIComponent(id)}`)
}

interface AskOptions {
  weekly?: WeeklyPurchase
  brief?: boolean
  choice?: PurchaseChoice
  previousScope?: Pick<ProcurementState, 'tenantId' | 'target'>
  filters?: PurchaseFilters
  showCount?: boolean
  history?: PurchaseConversation['history']
  explainDeadline?: boolean
  evidenceId?: string
  code?: string
}

async function ask(request: Question['id'] | PurchaseReadIntent | Interpretation, options: AskOptions = {}) {
  const { evidenceId, code } = options
  if (sessionChanged() || creating.value) return
  const intent = typeof request === 'string' ? request : request.item.id
  const previous = procurement.value
  const previousScope = options.previousScope ?? previous
  const priorTarget = reviewTarget
  reviewTarget = null
  review.value = null
  if (!code) drawing.value = ''
  const current = ++generation
  const session = readAuthSessionSignature()
  const projectNo = props.projectNo
  const submittedVersion = questionVersion
  const isCurrent = () => current === generation && session === readAuthSessionSignature() && submittedVersion === questionVersion
  evidenceChanged.value = false
  restorable.value = null
  followUpHint.value = null
  operations.value = null
  suggestion.value = null
  purchaseRetry.value = null
  changes.value = null
  procurement.value = null
  result.value = null
  notice.value = null
  busy.value = true
  try {
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo }, { cache: 'no-store' })
    if (!isCurrent()) return
    if (board?.assistantEnabled !== true || board.projectNo !== projectNo
      || (typeof request !== 'string' && (board.tenantId !== request.tenantId || !matchesInterpretationTarget(board, request.target)))) {
      notice.value = 'unavailable'
      return
    }
    if (intent === 'missing_components' || intent === 'handoff_status' || intent === 'warehouse_status') {
      const data = await readOperationsAnswer(intent, board, props.scope, isCurrent)
      if (!isCurrent()) return
      if (data.kind === 'unavailable') notice.value = 'unavailable'
      else operations.value = { data, readAt: new Date() }
      return
    }
    if (intent === 'bom_review_candidates') {
      const target = board.fillTarget
      if (!target || !board.pullTargetReady || (code && (priorTarget?.sheetId !== target.sheetId || priorTarget.viewId !== target.viewId))) {
        notice.value = 'unavailable'
        return
      }
      const data: BomReview = code ? await readBomReviewCandidates(target, projectNo, code, isCurrent) : { kind: 'input' }
      if (!isCurrent()) return
      if (data.kind === 'unavailable') {
        notice.value = 'unavailable'
        return
      }
      reviewTarget = target
      review.value = data
      if (evidenceId) {
        if (data.kind === 'answer' && data.rows.some(row => row.id === evidenceId)) navigateToRecord(target, evidenceId)
        else evidenceChanged.value = true
      }
      return
    }
    if (intent === 'all_purchases' || intent === 'unanswered_unfinished_purchases' || isProcurementQuestion(intent)) {
      if (!board.fillTarget || !board.pullTargetReady || !board.tenantId
        || (props.scope.tenantId && board.tenantId !== props.scope.tenantId)
        || (props.target && !matchesInterpretationTarget(board, props.target))
        || (previousScope && (previousScope.tenantId !== board.tenantId || !matchesInterpretationTarget(board, previousScope.target)))) {
        notice.value = 'unavailable'
        return
      }
      // Reuse only the confirmed dictionary choice. The service rechecks its field IDs,
      // option membership and permissions against a fresh projection before counting.
      const choice = options.choice ?? (previous?.data.kind === 'answer' ? previous.data.choice : undefined)
      const filters = options.weekly?.filters ?? options.filters ?? {}
      const response = options.weekly
        ? await readWeeklyPurchase(options.weekly, projectNo, board.fillTarget, choice, isCurrent)
        : { data: await readProcurementFollowUp(intent, projectNo, board.fillTarget, choice, isCurrent, filters) }
      if (!isCurrent()) return
      if (response === 'unverified_supplier') {
        notice.value = 'supplier-unverified'
        return
      }
      const { data, total } = response
      if (data.kind === 'unavailable') {
        notice.value = 'unavailable'
        return
      }
      const history = options.history ?? (options.weekly
        ? [{ intent, filters: filters.supplier ? { supplier: filters.supplier } : {}, showCount: true }] : [])
      const state: ProcurementState = {
        weekly: options.weekly, weeklyTotal: total, brief: options.brief, intent, tenantId: board.tenantId, target: { ...board.fillTarget }, data,
        readAt: new Date(), showCount: options.showCount === true,
        filters, history: data.kind === 'answer' ? history : [],
      }
      if (options.brief && data.kind === 'answer' && data.report?.kind === 'daily') {
        // The verified counts are ready independently of the optional model.
        state.actionPending = true
        procurement.value = state
        busy.value = false
        const n = data.report.totals
        const focus = n.overdue ? 'overdue' : n.dueSoon ? 'soon' : n.undated || n.unknown || n.unclearReply
          ? 'verify' : n.awaiting ? 'waiting' : 'routine'
        let action: string | null
        try {
          action = (await multitableClient.procurementBrief(board.fillTarget.sheetId, focus)).action ?? null
        } catch (error) {
          const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
          if (status === 401 || status === 403 || status === 404) {
            // Editing cancels advice, but the same report may still be on screen.
            // Only a newer read, project or session can supersede this refusal.
            if (current !== generation || session !== readAuthSessionSignature() || procurement.value?.data !== data) return
            const draft = question.value
            clearConversation()
            question.value = draft
            notice.value = 'unavailable'
            return
          }
          action = null
        }
        if (!isCurrent() || procurement.value !== state) return
        procurement.value = { ...state, actionPending: false, action }
        return
      }
      procurement.value = state
      if (options.explainDeadline) followUpHint.value = 'deadline'
      if (evidenceId) {
        if (data.kind !== 'answer' || !data.rows.some(row => row.id === evidenceId)) {
          evidenceChanged.value = true
          return
        }
        navigateToRecord(data.choice, evidenceId)
      }
      return
    }
    if (isChangeQuestion(intent)) {
      const data = await readChangeExplanation(intent, board, props.scope, props.canReadPlan === true, isCurrent)
      if (!isCurrent()) return
      changes.value = { intent, data, readAt: new Date() }
      if (evidenceId) {
        if (board.fillTarget && data.evidence.some(record => record.id === evidenceId)) navigateToRecord(board.fillTarget, evidenceId)
        else evidenceChanged.value = true
      }
      return
    }
    result.value = { intent, board, readAt: new Date() }
  } catch {
    if (isCurrent()) notice.value = 'unavailable'
  } finally {
    if (current === generation) busy.value = false
  }
}
</script>

<style scoped>
.board-assistant__cloud { margin-block: var(--ms-space-3); padding: var(--ms-space-3); overflow-wrap: anywhere; background: var(--ms-bg-page); border-radius: var(--ms-radius-sm); }
.board-assistant__cloud p { margin-block: var(--ms-space-2); }
.board-assistant__analysis { white-space: pre-wrap; }
.board-assistant__modes {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 4px;
  padding: 4px;
  margin-bottom: var(--ms-space-3);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-page);
}
.board-assistant__modes button {
  min-width: 0;
  overflow-wrap: anywhere;
  font: inherit;
  font-weight: 600;
  padding: 8px 4px;
  cursor: pointer;
  color: var(--ms-text-2);
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--ms-radius-sm);
}
.board-assistant__modes button[aria-pressed=true] {
  color: var(--ms-color-primary);
  background: var(--ms-bg-card);
  border-color: var(--ms-border-light);
}
.board-assistant__modes button:disabled { cursor: default; opacity: .6; }
.board-assistant__continue { margin-top: var(--ms-space-2); }
.board-assistant__exceptions { margin: 8px 0; padding: 10px 12px; border-left: 3px solid #487da0; background: rgba(77, 133, 165, 0.08); }
.board-assistant__exceptions p { margin: 4px 0 0; }
.board-assistant__suppliers { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.board-assistant__suppliers :is(th, td) { padding: 6px 8px; text-align: right; border-bottom: 1px solid #ccd8e3; }
.board-assistant__suppliers :is(th, td):first-child { text-align: left; overflow-wrap: anywhere; }

.board-assistant { line-height: 1.5; overflow-wrap: anywhere; }
.board-assistant__form, .board-assistant__questions, .board-assistant__context-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: var(--ms-space-2);
}
.board-assistant__context {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ms-space-2);
}
.board-assistant__context button {
  font-size: 12px;
  padding: var(--ms-space-1) var(--ms-space-2);
}
.board-assistant__criterion { display: block; font-weight: normal; }
.board-assistant label { display: grid; gap: var(--ms-space-2); flex: 1 1 12rem; min-width: 0; }
.board-assistant input { width: 100%; min-width: 0; box-sizing: border-box; }
.board-assistant input, .board-assistant button {
  font: inherit;
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  padding: var(--ms-space-2) var(--ms-space-3);
}
.board-assistant button { cursor: pointer; }
.board-assistant button:disabled { opacity: .55; cursor: default; }
.board-assistant button:enabled:hover { border-color: var(--ms-color-primary); color: var(--ms-color-primary); }
.board-assistant :is(input, button):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.board-assistant__form button[type="submit"], .board-assistant__answer > button {
  background: var(--ms-color-primary);
  color: var(--ms-bg-card);
  border-color: var(--ms-color-primary);
}
.board-assistant__form button:enabled:hover, .board-assistant__answer > button:enabled:hover {
  color: var(--ms-bg-card);
  background: var(--el-color-primary-dark-2);
}
.board-assistant__answer:not(:empty) {
  margin-top: var(--ms-space-3);
  padding: var(--ms-space-3);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-page);
}
.board-assistant__answer :where(p) { margin: 0; }
.board-assistant__answer .board-assistant__partial {
  font-weight: var(--ms-font-weight-title);
  border-inline-start: 3px solid var(--ms-color-warning, #b7791f);
  padding-inline-start: var(--ms-space-2);
}
.board-assistant__matches { white-space: nowrap; }
.board-assistant__materials, .board-assistant__preview-note { display: block; }
.board-assistant__help { margin-bottom: var(--ms-space-2); }
.board-assistant__help summary { cursor: pointer; color: var(--ms-color-primary); }
.board-assistant__help p { margin: var(--ms-space-2) 0; }
.board-assistant__answer .board-assistant__count {
  margin-block-start: var(--ms-space-2);
  padding: var(--ms-space-2) var(--ms-space-3);
  background: var(--ms-bg-card);
  border-radius: var(--ms-radius-sm);
}
.board-assistant__count strong {
  color: var(--ms-color-primary);
  font-size: var(--ms-font-size-page-title);
  font-variant-numeric: tabular-nums;
}
.board-assistant__answer > * + * { margin-top: var(--ms-space-2); }
.board-assistant small { display: block; color: var(--ms-text-2); }
.board-assistant h3 {
  margin: var(--ms-space-4) 0 var(--ms-space-2);
  font: inherit;
  font-weight: var(--ms-font-weight-title);
}
.board-assistant__shortcuts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: var(--ms-space-2);
}
.board-assistant__shortcuts button { text-align: start; border-color: var(--ms-border-light); }
</style>
