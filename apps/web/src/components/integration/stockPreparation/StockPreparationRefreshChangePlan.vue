<template>
  <section
    class="sp-plan"
    data-testid="stock-prep-refresh-change-plan-section"
    :data-change-plan-state="displayState"
  >
    <!-- 备料分批拉取第一期 step 5 PR-9 (design §10.3, §13, §17 PR-9 row; register R-77) — the 「变更计划」 and
         「变更复核」 sections of 「物料变更确认」 (R-77 ①: sections of this page, not a new rail item). Every control
         below carries its manifest control id (workbenchAccess.ts `refresh.changePlan*` / `refresh.reviewComplete`);
         each is PRESENT whenever the section that offers it renders and DISABLED — never absent — while a precondition
         is missing (presence = grant, CP-ALIGN). FAIL CLOSED: an answer that is not the PR-8 page shape is never
         "nothing to do" — it renders one state line and no confirm / review control. -->
    <div class="sp-plan__head">
      <div>
        <h3 class="sp-plan__title">{{ displayState === 'ready' && !holdsMoved && proposal?.holdIds.length
          ? bi(`${batchLabel || '本批'}变更确认`, `${batchLabel || 'Batch'} change confirmation`)
          : bi('变更计划与变更复核', 'Change plan and change review') }}
          <small v-if="displayState === 'ready' && !holdsMoved && proposal?.holdIds.length && queueStatus === 'pending_confirmation'"
            class="sp-plan__status">{{ bi('待确认', 'Pending') }}</small>
        </h3>
        <p v-if="displayState === 'ready' && !holdsMoved && proposal?.holdIds.length" class="sp-plan__caption">
          {{ projectNo }} · {{ bi(`本批 ${proposal.recordCount} 行`, `${proposal.recordCount} records in this plan`) }}
        </p>
      </div>
      <button
        type="button"
        class="sp-plan__button"
        data-testid="stock-prep-refresh-change-plan"
        :disabled="busy || queueBusy"
        @click="reloadPlan()"
      >{{ planBusy ? bi('正在读取…', 'Reading…') : bi('重新读取变更计划', 'Read the change plan again') }}</button>
    </div>

    <p v-if="errorCode" class="sp-plan__error" data-testid="stock-prep-refresh-change-plan-error" role="alert">
      {{ bi(errorText.zh, errorText.en) }}
      <code class="sp-plan__token">{{ errorCode }}</code>
      <span v-if="errorText.zhNext" class="sp-plan__hint">{{ bi(errorText.zhNext, errorText.enNext ?? '') }}</span>
      <button type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-plan-error-copy" @click="copyError">
        {{ bi('复制这条报错', 'Copy this error') }}
      </button>
    </p>
    <p v-if="reductionNeedsRefresh && page" class="sp-plan__error" data-testid="stock-prep-reduction-error" role="alert">
      {{ bi('本次预检未通过。请刷新待确认项，重新核对行版本、可减数量和项目号。', 'Preflight was not verified. Refresh pending items and reconfirm the row versions, reduction limits and project number.') }}
      <button type="button" class="sp-plan__link" :disabled="busy || queueBusy" @click="emit('reread', false)">{{ bi('刷新待确认项', 'Refresh pending items') }}</button>
    </p>
    <p v-if="dispatchProblem" class="sp-plan__error" data-testid="stock-prep-selected-dispatch-error" role="alert">
      {{ dispatchProblem }}
      <slot v-if="dispatchError === 'unverified'" name="dispatch-history" source="dispatch" :project="projectNo" :disabled="busy || queueBusy" />
    </p>

    <p v-if="displayState === 'loading'" class="sp-plan__state" data-testid="stock-prep-refresh-change-plan-loading">
      {{ bi('正在读取变更计划…', 'Reading the change plan…') }}
    </p>
    <p v-else-if="state !== 'ready'" class="sp-plan__state" data-testid="stock-prep-refresh-change-plan-state">
      {{ bi('变更计划读不出来,现在不能在这里确认或复核。', 'The change plan could not be read, so nothing can be confirmed or reviewed here right now.') }}
      <span class="sp-plan__hint">{{ bi('稍后点「重新读取变更计划」;一直这样请联系平台管理员。', 'Press “Read the change plan again” shortly; if it persists, ask the platform admin.') }}</span>
    </p>
    <p v-if="state === 'failed' && draftSuspended" class="sp-plan__note" role="status">
      {{ bi('方案草稿只保留在本页，重读时将核对项目表、版本和权限。', 'Your draft stays on this page. Reload to verify the sheet, version and access.') }}
    </p>

    <template v-if="state === 'ready' && page">
      <p v-if="!staleDispatchRead && holdsMoved" class="sp-plan__warning" data-testid="stock-prep-refresh-change-plan-xcheck" role="alert">
        {{ bi('待确认项在您打开页面之后变了，请点上方“重新读取”核对最新清单。', 'The holds changed after you opened the page. Select “Read again” above to check the latest list.') }}
      </p>
      <p v-else-if="!staleDispatchRead && nothingToShow" class="sp-plan__state" data-testid="stock-prep-refresh-change-plan-empty">
        {{ bi('现在没有待确认的内容变化,也没有等复核的变更。', 'No content change is open and no change awaits review right now.') }}
      </p>

      <!-- a) 「变更计划」: the open content changes as ONE plan (design §10.3 (1)-(5); R-77 ③). -->
      <section v-if="proposal && proposal.holdIds.length > 0" v-show="!staleDispatchRead" id="stock-prep-change-plan-proposal" class="sp-plan__block" data-testid="stock-prep-refresh-change-plan-proposal">
        <p v-if="proposal.blocked !== null" class="sp-plan__warning" data-testid="stock-prep-refresh-change-plan-blocked" :data-blocked-token="proposal.blocked">
          {{ bi('现在不能确认这份变更计划:', 'This change plan cannot be confirmed right now: ') }}{{ wordsOr(blockedWords(proposal.blocked), bi('原因未识别', 'the reason is not recognised')) }}。
        </p>

        <p v-if="!compactComparison" class="sp-plan__pages" data-testid="stock-prep-refresh-change-plan-receipt">
          {{ bi(`这份计划涉及的 ${proposal.holdIds.length} 项里,已打开看完 ${holdsProgress.done} 项。`, `Of the ${proposal.holdIds.length} item(s) in this plan, ${holdsProgress.done} have been opened in full.`) }}
          <template v-if="hasMoreHolds">
            <span class="sp-plan__hint">{{ bi('还有待确认项在后面的页里,请点上面的「更多待确认项」。', 'More holds are on later pages — press “More holds” above.') }}</span>
            <button
              type="button"
              class="sp-plan__link"
              data-testid="stock-prep-refresh-change-plan-more-holds"
              :disabled="busy"
              @click="emit('read-more-holds')"
            >{{ bi('读下一批待确认项', 'Read the next batch of holds') }}</button>
          </template>
        </p>

        <StockPreparationReceiptRules
          v-if="receiptRules && preview" :receipt="receiptRules" :is-zh="locale === 'zh-CN'"
          :levels="suggestions.map(item => item.level)" :disabled="busy || !!queueBusy"
          v-model:filter="levelFilter"
        />
        <p v-else-if="receiptAware && livePreview" class="sp-plan__note" data-testid="stock-prep-receipt-rules-unavailable">
          {{ bi('本批接收时的规则无法核实，请人工核对。', 'The rules in effect at receipt could not be verified. Review this batch manually.') }}
        </p>
        <p v-if="dispositionReviewRequired" class="sp-plan__note" role="status" data-testid="stock-prep-material-rules-review-required">
          {{ bi('字段处置方式已变化，请重新核对并确认。', 'Field dispositions changed. Review the changes and confirm again.') }}
        </p>
        <div v-if="filtered" class="sp-plan__filter-note" data-testid="stock-prep-material-filter-summary">
          <span role="status">{{ bi(
            `本页显示 ${visibleCount} / ${proposal.records.length} 条记录，已隐藏 ${proposal.records.length - visibleCount} 条。确认前请显示全部，核对整份计划。`,
            `Showing ${visibleCount} of ${proposal.records.length} records on this page. ${proposal.records.length - visibleCount} hidden. Show all and review the whole plan before confirming.`,
          ) }}</span>
          <button
            type="button" class="sp-plan__link" data-testid="stock-prep-material-filter-clear"
            :disabled="busy || queueBusy"
            @click="showAllRecords"
          >{{ bi('显示全部', 'Show all') }}</button>
        </div>
        <p
          v-else-if="compactComparison && !deferredOnly && rulesBinding?.status === 'active' && proposal.records.length > 1"
          class="sp-plan__note" data-testid="stock-prep-material-batch-review"
        >
          {{ bi(`本页 ${proposal.records.length} 条物料可在下表一起核对，无需逐条打开。`,
            `Review all ${proposal.records.length} materials on this page in the table below without opening each one.`) }}
        </p>
        <div v-if="secondaryCount" class="sp-plan__filter-note sp-plan__field-note" data-testid="stock-prep-fields-summary">
          <span role="status">
            {{ bi(`本页共 ${fieldCount} 处变化`, `${fieldCount} changes on this page`) }} ·
            {{ foldedCount
              ? bi(`已收起 ${foldedCount} 项名称或版本变化，确认前请展开核对。`, `${foldedCount} name or version changes are collapsed. Expand and review before confirming.`)
              : bi('已显示全部字段。每条物料按最严格的处置方式核对。', 'All fields shown. The strictest level applies to each material.') }}
          </span>
          <button
            type="button" class="sp-plan__link" data-testid="stock-prep-fields-toggle" :aria-expanded="!foldedCount"
            :disabled="busy || queueBusy" @click="setAllFields(!!foldedCount)"
          >{{ foldedCount ? bi('展开全部字段', 'Expand all fields') : bi('收起次要字段', 'Collapse secondary fields') }}</button>
        </div>
        <p v-if="manualReviewHint" class="sp-plan__note" data-testid="stock-prep-manual-review-guide">
          {{ manualReviewHint }}
          {{ bi('未核实的行可先暂缓。下方的确认会处理整份计划。', 'You can defer unchecked rows. Confirmation below covers the entire plan.') }}
        </p>
        <aside v-if="restoredQuantityReviews.length" class="sp-plan__restored" data-testid="stock-prep-restored-quantity-reviews">
          <h5>{{ bi('数量差异待人工核对', 'Quantity differences for manual review') }}</h5>
          <ul>
            <li v-for="review in restoredQuantityReviews" :key="review.snapshotLineId">
              <strong>{{ review.componentCode }} / {{ review.model }}</strong>
              <span>{{ bi(
                `本批 PLM 需求 ${review.receivedQuantity} ${review.designUnit} · 备料记录合计 ${review.comparisonQuantity} ${review.designUnit} · 多出 ${review.comparisonQuantity - review.receivedQuantity} ${review.designUnit}`,
                `Current PLM demand ${review.receivedQuantity} ${review.designUnit} · Total in preparation records ${review.comparisonQuantity} ${review.designUnit} · Excess ${review.comparisonQuantity - review.receivedQuantity} ${review.designUnit}`,
              ) }}</span>
            </li>
          </ul>
        </aside>
        <div v-if="proposalRows.length > 0" ref="comparison" class="sp-plan__comparison" tabindex="0" role="region" :aria-label="bi('物料变更明细', 'Material changes')">
          <table class="sp-plan__table" data-testid="stock-prep-refresh-change-plan-records">
            <thead>
              <tr>
                <th scope="col">{{ bi('物料 / 图号', 'Material / drawing') }}</th>
                <th scope="col">{{ bi('原记录 → 本批 PLM', 'Original → incoming PLM') }}</th>
                <th scope="col">{{ bi('处理方式', 'Treatment') }}</th>
                <th scope="col">{{ bi('处理结果', 'Result') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in proposalRows" :key="row.number + '-' + row.key" :class="{ 'record-start': row.span }" data-testid="stock-prep-refresh-change-plan-row">
                <td v-if="row.span" class="record-title" :rowspan="row.span">
                  <StockPreparationPlanRecordKey :value="row.record" :project-no="projectNo" :is-zh="locale === 'zh-CN'" />
                  <button
                    v-if="row.secondary" type="button" class="sp-plan__link sp-plan__secondary" data-testid="stock-prep-fields-record"
                    :disabled="busy || queueBusy" :aria-expanded="expandedFields.has(row.number)"
                    :aria-label="bi(`第 ${row.number} 行 · ${row.secondary}`, `Record ${row.number} · ${row.secondary}`)"
                    @click="toggleFields(row.number)"
                  >{{ row.secondary }}</button>
                  <span v-if="row.position !== '—'" class="sp-plan__hint">{{ row.position }}</span>
                  <span v-if="row.human !== '—'" class="sp-plan__hint">{{ row.human }}</span>
                </td>
                <td class="record-change">
                  <div class="record-field">
                    {{ row.field }}<code v-if="row.fieldId" class="sp-plan__token" data-testid="stock-prep-refresh-field-id">{{ row.fieldId }}</code>
                    <span
                      v-if="row.fieldLevel" class="sp-plan__field-level" data-testid="stock-prep-field-level" :data-level="row.fieldLevel"
                    >{{ levelWords(row.fieldLevel) }}</span>
                  </div>
                  <span class="record-value" :data-label="bi('原来', 'Before')">{{ row.before }}</span>
                  <span class="sp-plan__arrow" aria-hidden="true"> → </span>
                  <span class="record-value" :data-label="bi('改为', 'After')">
                  {{ row.after }}
                  <span v-if="row.spacingChanged" class="sp-plan__hint" data-testid="stock-prep-invisible-change">
                    {{ bi('空白或不可见字符有变化，请核对原始值。', 'Spaces or invisible characters changed. Check the original values.') }}
                  </span>
                  <strong v-if="row.delta" class="sp-plan__delta" :class="{ 'sp-plan__delta--minus': row.delta.startsWith('-') }">
                    {{ row.showOriginalRowDelta ? bi('原行差', 'Original row change') : bi('总量差', 'Total change') }} {{ row.delta }}
                  </strong>
                  <button
                    v-if="row.delta && trialReviews[row.number - 1]?.seed"
                    type="button" class="sp-plan__link sp-plan__trial-toggle"
                    data-testid="stock-prep-quantity-trial-toggle" :disabled="busy || queueBusy"
                    :aria-expanded="trialNumber === row.number"
                    @click="toggleTrial(row.number, $event)"
                  >{{ trialNumber === row.number ? bi('收起试算', 'Hide trial') : bi('按批试算', 'Compare batches') }}</button>
                  <span
                    v-else-if="row.delta && trialReviews[row.number - 1]?.reason === 'otherFields'"
                    class="sp-plan__hint" data-testid="stock-prep-quantity-trial-manual"
                  >{{ bi('其他物料信息也有变化，无法按批试算，请人工核对。', 'Other material details also changed. Review manually before comparing quantities.') }}</span>
                  </span>
                </td>
                <td v-if="row.span" class="record-treatment" :rowspan="row.span">
                  <div class="sp-plan__choices">
                    <button v-if="canPreviewOriginal(row)" type="button" class="sp-plan__choice"
                      data-testid="stock-prep-preview-original" :aria-pressed="originalPreview === row.number"
                      :disabled="busy || queueBusy" @click="inspectOriginal(row.number)"
                    >{{ bi('改原行', 'Update original') }}</button>
                    <button
                      v-if="row.dispatch" type="button" class="sp-plan__choice"
                      data-testid="stock-prep-selected-dispatch-open" :disabled="busy || queueBusy"
                      :aria-expanded="dispatchHoldId === row.dispatch.holdId"
                      :aria-label="row.dispatch.quantityCovered ? bi(`查看第 ${row.number} 行数量依据`, `View quantity basis for record ${row.number}`)
                        : row.dispatch.reductionOnly
                        ? bi(`复核第 ${row.number} 行减量`, `Review reduction for record ${row.number}`)
                        : bi(`下发第 ${row.number} 行`, `Dispatch record ${row.number}`)"
                      @click="openDispatch(row.dispatch.holdId, $event)"
                    >{{ row.dispatch.quantityCovered ? bi('查看数量依据', 'View quantity basis')
                      : row.dispatch.reductionOnly ? bi('减量复核', 'Review reduction')
                      : row.dispatch.reductions.length ? bi('下发选项', 'Dispatch options')
                      : row.dispatch.canAppend ? bi('新增行', 'Add row') : bi('核对选项', 'Review options') }}</button>
                    <slot v-if="row.hold" name="record-action" :hold="row.hold" :number="row.number" :disabled="busy || queueBusy" />
                  </div>
                  <span v-if="originalPreview === row.number" class="sp-plan__hint">
                    {{ bi('仅预览本行。确认并执行整份计划后写入。', 'Previewing this row. It is written when the whole plan is confirmed and executed.') }}
                  </span>
                  <span v-if="row.requiresJointReview" class="sp-plan__hint" data-testid="stock-prep-selected-linked-hold">
                    {{ bi('与其他物料关联，需一起核对。', 'Review this material together with its related items.') }}
                  </span>
                  <div v-if="row.dispatch?.multipleQuantityBases.length" class="sp-plan__hint" data-testid="stock-prep-selected-multiple-quantity-bases">
                    {{ bi('本批数量与以下两组已核对需求均一致。请分别核对需求归属及记录型号。',
                      'This batch matches the quantity of each verified demand below. Review which demand and model belong to each record.') }}
                    <ul class="sp-plan__reduction-summary">
                      <li v-for="basis in row.dispatch.multipleQuantityBases" :key="basis.label">
                        {{ basis.label }} · {{ bi(`基准数量 ${basis.quantity}`, `Baseline quantity ${basis.quantity}`) }}
                      </li>
                    </ul>
                  </div>
                  <span v-else-if="row.dispatch?.specificationReview" class="sp-plan__hint" data-testid="stock-prep-selected-specification-review">
                    {{ bi('本批数量与已核对需求一致，规格有变化。请核对各记录的型号，已完成记录保留原型号。',
                      'This batch matches the verified demand quantity and changes the specification. Review the models for each record. Completed records keep their original models.') }}
                  </span>
                  <span v-else-if="row.dispatch?.quantityCovered" class="sp-plan__hint" data-testid="stock-prep-selected-no-dispatch">
                    {{ bi('本批来源数量与已核对的需求数量一致，无需再次下发。', 'The source quantity matches the verified demand. No further dispatch is needed.') }}
                  </span>
                  <ul v-if="row.dispatch?.reductions.length" class="sp-plan__reduction-summary" data-testid="stock-prep-selected-reduction-summary">
                    <li v-for="review in row.dispatch.reductions" :key="review.id">{{ review.summary }}</li>
                  </ul>
                </td>
                <td v-if="row.span" class="record-result" :rowspan="row.span" :data-testid="api.materialRules ? 'stock-prep-material-suggestion' : undefined">
                  <strong class="sp-plan__result-label">{{ projectionSummary.get(row.number) }}</strong>
                  <span v-if="actionHints.get(row.number)" class="sp-plan__hint" data-testid="stock-prep-rule-advice">{{ actionHints.get(row.number) }}</span>
                  <div v-if="api.materialRules" class="record-advice">
                    <span class="sp-plan__level" :data-level="row.level">{{ row.suggestion }}</span>
                    <span v-if="row.reason" class="sp-plan__hint" data-testid="stock-prep-material-reason">{{ row.reason }}</span>
                    <span class="sp-plan__hint">{{ bi(`第 ${row.number} 行`, `Record ${row.number}`) }}</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="sp-plan__hint">{{ bi('这一页没有这份计划的行。', 'This page has no rows of this plan.') }}</p>
        <StockPreparationPlanSheetPreview
          v-if="sheetPreview.length" :rows="sheetPreview" :is-zh="locale === 'zh-CN'" :project-no="projectNo"
        />
        <fieldset
          v-if="dispatchOffer" ref="dispatchRegion" class="sp-plan__trial" tabindex="-1"
          data-testid="stock-prep-selected-dispatch" :disabled="busy || queueBusy" @keydown.esc.stop="closeDispatch"
        >
          <legend>{{ dispatchCovered ? bi('数量核对', 'Quantity review')
            : dispatchOffer.reductionOnly ? bi('减量复核', 'Review reduction') : bi('本行下发', 'Dispatch this row') }}</legend>
          <div class="sp-plan__head">
            <StockPreparationPlanRecordKey :value="dispatchOffer.record" :project-no="projectNo" :is-zh="locale === 'zh-CN'" />
            <button type="button" class="sp-plan__link" @click="closeDispatch">{{ bi('关闭', 'Close') }}</button>
          </div>
          <p v-if="reductionIntake" class="sp-plan__note" data-testid="stock-prep-selected-reduction-intake">
            {{ bi(`本批 PLM 接收型号 ${reductionIntake.incomingModel}，共 ${dispatchOffer.sourceQuantity} ${reductionIntake.designUnit}。`,
              `Received ${dispatchOffer.sourceQuantity} ${reductionIntake.designUnit} of model ${reductionIntake.incomingModel} from PLM in this batch.`) }}
          </p>
          <p v-else class="sp-plan__note">{{ bi(`本批来源数量 ${dispatchOffer.sourceQuantity}`, `Source quantity for this batch ${dispatchOffer.sourceQuantity}`) }}</p>
          <div v-for="review in reductionReviews" :key="review.id" class="sp-plan__reduction">
            <table class="sp-plan__table" data-testid="stock-prep-selected-reduction">
              <caption>
                {{ review.label }} · {{ review.independent ? bi(
                  `需减 ${review.requestedReduction} ${review.designUnit}，仅供核对`,
                  `Requested reduction ${review.requestedReduction} ${review.designUnit}, for review only`,
                ) : bi(
                  `需减 ${review.requestedReduction} ${review.designUnit}，最多可减 ${review.maxReduction} ${review.designUnit}`,
                  `Requested reduction ${review.requestedReduction} ${review.designUnit}, maximum ${review.maxReduction} ${review.designUnit}`,
                ) }}
              </caption>
              <thead>
                <tr>
                  <th scope="col">{{ bi('型号', 'Model') }}</th>
                  <th scope="col">{{ bi('现有数量', 'Quantity') }}</th>
                  <th scope="col">{{ bi('已标记完成，受保护', 'Marked complete and protected') }}</th>
                  <th scope="col">{{ bi('完成情况未知', 'Completion unknown') }}</th>
                  <th scope="col">{{ review.independent ? bi('核实的减量上限', 'Verified reduction limit') : bi('最多可减', 'Maximum reduction') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in review.models" :key="row.model">
                  <th scope="row">
                    <span>{{ row.model }}</span>
                    <span v-if="row.executionSignals" class="sp-plan__hint" data-testid="stock-prep-reduction-execution-signals">
                      {{ executionSignalHint(row.executionSignals) }}
                    </span>
                  </th>
                  <td>{{ row.quantity }}</td><td>{{ row.protectedQuantity }}</td>
                  <td>{{ row.unknownQuantity }}</td><td>{{ row.maxReduction }}</td>
                </tr>
              </tbody>
              <tfoot v-if="review.models.length > 1">
                <tr>
                  <th scope="row">{{ bi('合计', 'Total') }}</th>
                  <td>{{ review.basis }}</td><td>{{ review.protectedQuantity }}</td>
                  <td>{{ review.unknownQuantity }}</td><td>{{ review.maxReduction }}</td>
                </tr>
              </tfoot>
            </table>
            <p v-if="!review.independent && review.remaining > 0 && !review.fullyProtected" class="sp-plan__hint" data-testid="stock-prep-selected-reduction-gap">
              {{ bi(`仍需核对如何减 ${review.remaining} ${review.designUnit}。`,
                `Review how to reduce the remaining ${review.remaining} ${review.designUnit}.`) }}
              <template v-if="review.unverifiedModels.length">
                {{ bi(`请核实这些型号尚未执行的数量：${review.unverifiedModels.join('、')}。`,
                  `Verify unexecuted quantities for these models: ${review.unverifiedModels.join(', ')}.`) }}
              </template>
            </p>
            <template v-if="review.preflight && api.preflightSelectedReduction && !reductionNeedsRefresh">
              <button
                type="button" class="sp-plan__link" data-testid="stock-prep-reduction-edit"
                :aria-expanded="reductionChoice === review.id" @click="openReduction(review.id)"
              >{{ bi('核对本组逐行减量', 'Review reductions for these records') }}</button>
              <fieldset v-if="reductionChoice === review.id" class="sp-plan__trial" data-testid="stock-prep-reduction-form">
                <legend>{{ review.label }} · {{ bi('逐行减量方案', 'Reduction by record') }}</legend>
                <p class="sp-plan__hint">{{ bi('预检只核对方案。请逐行填写减量，保留原数量的行填 0。', 'Preflight checks the plan only. Enter a reduction for every record, or 0 to keep its quantity.') }}</p>
                <label v-for="(row, index) in review.preflight.rows" :key="row.recordId" class="sp-plan__typed">
                  <span>{{ row.model }} · {{ row.recordId }} · {{ bi(
                    `版本 ${row.recordVersion} · 现有 ${row.quantity} ${review.designUnit} · 最多可减 ${row.maxReduction} ${review.designUnit}`,
                    `Version ${row.recordVersion} · Quantity ${row.quantity} ${review.designUnit} · Maximum reduction ${row.maxReduction} ${review.designUnit}`,
                  ) }}</span>
                  <input v-model="reductionAmounts[index]" type="text" inputmode="numeric" autocomplete="off" data-testid="stock-prep-reduction-amount" />
                </label>
                <p class="sp-plan__note" aria-live="polite" data-testid="stock-prep-reduction-total">{{ bi(
                  `已填合计 ${reductionTotal ?? '—'} / 需减 ${review.requestedReduction} ${review.designUnit}`,
                  `Entered total ${reductionTotal ?? '—'} / Requested reduction ${review.requestedReduction} ${review.designUnit}`,
                ) }}</p>
                <label class="sp-plan__ack">
                  <input v-model="reductionKeep" type="checkbox" data-testid="stock-prep-reduction-keep" />
                  {{ bi('确认各行保留原型号', 'Keep the original model on every record') }}
                </label>
                <label class="sp-plan__typed">
                  {{ bi('输入项目号以确认减量方案', 'Type the project number to confirm the reduction plan') }}
                  <input v-model="reductionProject" type="text" autocomplete="off" data-testid="stock-prep-reduction-project" />
                </label>
                <p v-if="!holdsProgress.complete || !proposalComplete" class="sp-plan__hint">
                  {{ bi('预检前请先打开本计划的每一项和每一页。', 'Open every item and every plan page before preflight.') }}
                </p>
                <button
                  type="button" class="sp-plan__button sp-plan__button--tinted" data-testid="stock-prep-selected-reduction-preflight"
                  :disabled="busy || queueBusy || !reductionBody || reductionVerified" @click="preflightReduction"
                >{{ bi('确认减量方案并预检', 'Confirm reduction plan and run preflight') }}</button>
                <p v-if="reductionVerified" class="sp-plan__note" role="status" data-testid="stock-prep-reduction-verified">
                  {{ reductionOperation
                    ? bi('预检通过，备料数量尚未更改。请核对下列数量后再确认扣减。', 'Preflight passed. Check the resulting quantities before confirming the reduction.')
                    : bi('仅本次核对通过，未更改备料数量。此处不能执行扣减。', 'This preflight passed. Preparation quantities are unchanged. Deduction cannot be executed here.') }}
                </p>
                <template v-if="reductionVerified && reductionOperation && reductionBody">
                  <ul class="sp-plan__reduction-summary">
                    <li v-for="(row, index) in review.preflight.rows" :key="row.recordId">
                      {{ row.model }} · {{ row.recordId }} · {{ row.quantity }} → {{ row.quantity - Number(reductionAmounts[index]) }} {{ review.designUnit }}
                    </li>
                  </ul>
                  <label class="sp-plan__ack">
                    <input v-model="reductionConfirmed" type="checkbox" data-testid="stock-prep-reduction-confirm" />
                    {{ bi('我已核对扣减后的数量，确认写入备料表并关闭本项。', 'I checked the resulting quantities. Update the preparation sheet and close this item.') }}
                  </label>
                  <button
                    type="button" class="sp-plan__button sp-plan__button--primary" data-testid="stock-prep-selected-reduction-apply"
                    :disabled="busy || queueBusy || !reductionConfirmed" @click="applyReduction"
                  >{{ bi('确认扣减', 'Apply reduction') }} {{ review.requestedReduction }} {{ review.designUnit }}</button>
                </template>
              </fieldset>
            </template>
            <p class="sp-plan__note" data-testid="stock-prep-selected-reduction-next-step">
              {{ bi('原记录及现有完成标记继续有效。', 'The original records and their completion marks stay in effect.') }}
              <template v-if="!review.preflight || !api.preflightSelectedReduction">{{ reductionNextStep(review) }}</template>
            </p>
          </div>
          <div v-if="reductionReviews.length">
            <p v-if="hasUnverifiedReductionQuantity" class="sp-plan__hint">
              {{ bi('岗位回填进度只记录字段是否已填。减量以核实的未执行数量为依据。',
                'Role progress tracks which fields have been filled in. A reduction requires verified unexecuted quantities.') }}
            </p>
            <slot name="dispatch-history" source="reduction" :project="projectNo" :disabled="busy || queueBusy" />
          </div>
          <p v-else-if="dispatchOffer.reductionOnly" class="sp-plan__hint">
            {{ bi('本批数量减少，请人工复核。此处不会扣减数量。', 'The quantity decreased. Review it manually. No quantity will be deducted here.') }}
          </p>
          <ul v-if="dispatchCovered" class="sp-plan__note" data-testid="stock-prep-selected-covered-bases">
            <li v-for="choice in dispatchOffer.choices" :key="choice.id">{{ dispatchChoiceText(choice) }}</li>
          </ul>
          <template v-else-if="!dispatchOffer.reductionOnly">
            <p v-if="dispatchOffer.deferredCount" class="sp-plan__note">
              {{ bi(`本次只下发这一行，其余 ${dispatchOffer.deferredCount} 项继续暂缓。`, `This dispatch covers one row. The other ${dispatchOffer.deferredCount} item(s) will stay deferred.`) }}
            </p>
            <label class="sp-plan__typed">
              {{ bi('下发方案', 'Dispatch option') }}
              <select v-model="dispatchChoice" data-testid="stock-prep-selected-dispatch-choice">
                <option value="" disabled>{{ bi('请选择', 'Select an option') }}</option>
                <option
                  v-for="choice in dispatchOffer.choices" :key="choice.id" :value="choice.id"
                  :disabled="choice.mode === 'supplement' && !!choice.unavailable"
                >{{ dispatchChoiceText(choice) }}</option>
              </select>
            </label>
            <p
              v-if="dispatchExplanation"
              class="sp-plan__note" data-testid="stock-prep-selected-dispatch-basis" aria-live="polite"
            >
              {{ dispatchExplanation }}
            </p>
            <label class="sp-plan__typed">
              {{ bi('输入项目号以确认下发', 'Type the project number to confirm dispatch') }}
              <input v-model="dispatchTypedNo" type="text" autocomplete="off" data-testid="stock-prep-selected-dispatch-project-no" />
            </label>
            <p v-if="!holdsProgress.complete || !proposalComplete" class="sp-plan__hint">
              {{ bi('下发前请先打开本计划的每一项和每一页。', 'Open every item and every plan page before dispatching.') }}
            </p>
            <div class="sp-plan__actions">
              <button
                type="button" class="sp-plan__button sp-plan__button--primary" data-testid="stock-prep-selected-dispatch-submit"
                :disabled="busy || queueBusy || !dispatchBody" @click="dispatchSelected"
              >{{ bi('下发本行', 'Dispatch this row') }}</button>
            </div>
          </template>
        </fieldset>
        <fieldset
          v-if="trial && trialNumber !== null" :disabled="queueBusy" :aria-label="trial.record"
          :key="trialNumber" ref="trialRegion" class="sp-plan__trial" tabindex="-1"
          data-testid="stock-prep-quantity-trial" @keydown.esc.stop="closeTrial"
        >
          <div class="sp-plan__head">
            <h5 class="sp-plan__subtitle">{{ bi('按批试算', 'Batch trial') }} · {{ trial.record }}</h5>
            <button type="button" class="sp-plan__link" @click="closeTrial">{{ bi('关闭试算', 'Close trial') }}</button>
          </div>
          <p class="sp-plan__note">{{ bi('仅带入当前变更行。其他批次、需求归属和完成情况请自行核对。下方试算不会提交到变更计划。', 'Only this change is prefilled. Check other batches, demand and completion manually. Trial inputs are never submitted to the change plan.') }}</p>
          <StockPreparationQuantityTrial v-bind="trial.seed" :is-zh="locale === 'zh-CN'" />
          <strong class="sp-plan__note">{{ bi('下方“确认变更计划”仍按上表的原始变更办理，不采用试算结果。', 'Confirming the change plan still uses the original table above. The trial has no effect on that action.') }}</strong>
        </fieldset>
        <div class="sp-plan__pager">
          <button type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-plan-prev" :disabled="busy || cursor === 0" @click="goPage(cursor - 1)">{{ bi('上一页', 'Previous page') }}</button>
          <button type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-plan-next" :disabled="busy || proposal.recordPage.next === null" @click="goNext(proposal.recordPage.next)">{{ bi('下一页', 'Next page') }}</button>
          <span class="sp-plan__hint" data-testid="stock-prep-refresh-change-plan-pages">{{ bi(`已看计划 ${proposalSeen.size} / ${proposal.recordPage.count} 页`, `Plan pages read: ${proposalSeen.size} / ${proposal.recordPage.count}`) }}</span>
          <button
            v-if="unreadPage !== null && unreadPage !== cursor && unreadPage !== proposal.recordPage.next"
            type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-plan-unread"
            :disabled="busy || queueBusy" @click="goPage(unreadPage)"
          >{{ bi(`查看未读的第 ${unreadPage + 1} 页`, `Open unread page ${unreadPage + 1}`) }}</button>
        </div>

        <!-- Combined candidates (design §10.3 (5)): the same change also confirms a relationship (pilot only). -->
        <ul v-if="proposal.candidates.length > 0" class="sp-plan__candidates">
          <li v-for="candidate in proposal.candidates" :key="candidate.holdId" data-testid="stock-prep-refresh-change-plan-candidate">
            {{ bi('这一项同时要确认沿用(同一份需求换了位置)。', 'This item also confirms a relationship (the same demand at a new position).') }}
            <label v-if="candidate.history === 'history_unknown'" class="sp-plan__ack" data-testid="stock-prep-refresh-change-plan-candidate-history-ack">
              <input :checked="candidateChoices[candidate.holdId]?.historyAcknowledged === true" type="checkbox" @change="setCandidateAck(candidate.holdId, ($event.target as HTMLInputElement).checked)" />
              {{ bi('我知道这份需求的历史无法查证', 'I understand this demand’s history cannot be verified') }}
            </label>
            <label class="sp-plan__typed">
              {{ bi('依据说明(可选,一行)', 'Basis note (optional, one line)') }}
              <input
                type="text"
                maxlength="2000"
                autocomplete="off"
                data-testid="stock-prep-refresh-change-plan-candidate-note"
                :value="candidateChoices[candidate.holdId]?.note ?? ''"
                @input="setCandidateNote(candidate.holdId, ($event.target as HTMLInputElement).value)"
              />
            </label>
          </li>
        </ul>
        <p v-if="proposal.candidates.length > 0 && !pilot" class="sp-plan__warning" data-testid="stock-prep-refresh-change-plan-not-pilot">
          {{ bi('本项目不是试点,不能在这里确认沿用。', 'This project is not a pilot, so a relationship cannot be confirmed here.') }}
        </p>

        <p v-if="!compactComparison" class="sp-plan__lead" data-testid="stock-prep-refresh-change-plan-header">
          {{ bi(`这次有 ${proposal.holdIds.length} 项内容变化,合起来是一份变更计划(共 ${proposal.recordCount} 行)。`, `${proposal.holdIds.length} content change(s) form one change plan (${proposal.recordCount} row(s)).`) }}
        </p>
        <p class="sp-plan__note" data-testid="stock-prep-refresh-change-plan-scope">{{ bi(scopeText.zh, scopeText.en) }}</p>
        <p v-if="deferredPlan.count || deferredPlan.unknown" class="sp-plan__warning" role="status" data-testid="stock-prep-refresh-deferred-plan-note">
          <template v-if="allDeferred">
            {{ bi(`本计划共 ${deferredPlan.count} 项已暂缓。可等下次拉取再核对。未解决的同一项仍会显示，内容改变后需重新核对。确认整份计划会一并确认这些项。`,
              `All ${deferredPlan.count} items in this plan are deferred. You can wait for the next pull. Unresolved items stay visible and changed items need another review. Confirming the whole plan includes them all.`) }}
          </template>
          <template v-else-if="deferredPlan.count">
            {{ bi(`本计划包含 ${deferredPlan.count} 项已暂缓的变化。确认计划会一并确认这些项。如果仍需暂缓，请先不要确认计划。`, `This plan includes ${deferredPlan.count} deferred item(s). Confirming the plan also confirms them. Wait if any must stay deferred.`) }}
          </template>
          <template v-if="deferredPlan.unknown">
            {{ bi('还有项目的暂缓情况未核实。请先核对全部待确认项，确认计划将一并处理它们。', 'Some deferrals have not been checked. Review all items before confirming the whole plan.') }}
          </template>
        </p>
        <label class="sp-plan__ack" data-testid="stock-prep-refresh-change-plan-ack">
          <input v-model="planAck" type="checkbox" :disabled="filtered || !!foldedCount || busy || queueBusy || !proposalComplete" />
          {{ bi(planAckText.zh, planAckText.en) }}
        </label>
        <label class="sp-plan__typed">
          {{ bi('输入项目号以确认变更计划', 'Type the project number to confirm the change plan') }}
          <input v-model="planTypedNo" type="text" autocomplete="off" data-testid="stock-prep-refresh-change-plan-typed-project-no" />
        </label>
        <div class="sp-plan__actions">
          <button
            type="button"
            class="sp-plan__button sp-plan__button--primary"
            data-testid="stock-prep-refresh-change-plan-confirm"
            :disabled="busy || queueBusy || !confirmBody"
            @click="confirmPlan"
          >{{ bi('确认变更计划', 'Confirm the change plan') }}</button>
        </div>
        <p v-if="!confirmBody" class="sp-plan__hint" data-testid="stock-prep-refresh-change-plan-confirm-why" :data-gap="confirmGap ?? ''">{{ confirmWhy }}</p>
        <button
          v-if="filtered" type="button" class="sp-plan__link sp-plan__return"
          data-testid="stock-prep-material-filter-return" :disabled="busy || queueBusy"
          @click="showAllRecords"
        >{{ bi('返回全部明细', 'Return to all records') }}</button>
        <button
          v-else-if="foldedCount" type="button" class="sp-plan__link sp-plan__return"
          data-testid="stock-prep-fields-return" :disabled="busy || queueBusy" @click="showAllRecords"
        >{{ bi('展开全部字段并返回对照', 'Expand all fields and return to the comparison') }}</button>
        <component
          :is="receiptAware ? 'details' : 'div'"
          v-if="api.materialRules && dispositionRows.length && rulesBinding?.status === 'active'"
          class="sp-plan__order-rules"
        >
          <summary v-if="receiptAware">{{ bi('查看或修改后续批次规则', 'Review rules for future batches') }}</summary>
          <StockPreparationOrderDisposition
            :api="api.materialRules"
            :binding="rulesBinding"
            :settings-only="receiptAware"
            :blocked="planBusy || queueBusy"
            :rows="dispositionRows"
            :level-filter="levelFilter"
            :is-zh="locale === 'zh-CN'"
            @update:level-filter="levelFilter = $event"
            @preview="livePreview = $event"
            @reread="emit('reread')"
            @saving="setRulesSaving"
          />
        </component>
        <p v-else-if="api.materialRules && dispositionRows.length && rulesBinding?.status === 'archived'" class="sp-plan__note" role="status">
          {{ bi('项目表已归档。请核对原始变化，处置建议和数量试算已停用。', 'The sheet is archived. Review the original changes. Suggestions and quantity trials are unavailable.') }}
        </p>
        <p v-else-if="api.materialRules && dispositionRows.length" class="sp-plan__note" role="status">
          {{ bi('无法核实本批明细对应的项目表，请人工核对。', 'The project sheet for these changes could not be verified. Review them manually.') }}
        </p>
        <p v-else-if="draftSuspended" class="sp-plan__note" role="status">
          {{ bi('本页没有待确认明细。返回有明细的页面后，将重新核对处置方案草稿。', 'No proposal rows on this page. Return to the proposal to recheck your draft.') }}
        </p>
      </section>

      <!-- b) During execution and recovery the plan can still be confirmed. -->
      <section v-if="confirmedPlan" v-show="!staleDispatchRead" class="sp-plan__block sp-plan__current" data-testid="stock-prep-refresh-change-plan-confirmed">
        <h4 class="sp-plan__subtitle">{{ bi('已确认的变更计划', 'Confirmed change plan') }}</h4>
        <StockPreparationPlanTimeline :plan="confirmedPlan" :is-zh="locale === 'zh-CN'" />
        <p class="sp-plan__lead">{{ confirmedNextStep }}</p>
        <table v-if="confirmedRows.length > 0" class="sp-plan__table" data-testid="stock-prep-refresh-change-plan-confirmed-records">
          <thead>
            <tr>
              <th>{{ bi('记录', 'Record') }}</th>
              <th>{{ bi('字段', 'Field') }}</th>
              <th>{{ bi('原来', 'Before') }}</th>
              <th>{{ bi('确认值', 'Confirmed value') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in confirmedRows" :key="index">
              <td><StockPreparationPlanRecordKey :value="row.record" :project-no="projectNo" :is-zh="locale === 'zh-CN'" /></td>
              <td>{{ row.field }}<code v-if="row.fieldId" class="sp-plan__token" data-testid="stock-prep-refresh-field-id">{{ row.fieldId }}</code></td>
              <td :data-label="bi('原来', 'Before')">{{ row.before }}</td>
              <td :data-label="bi('确认值', 'Confirmed value')">{{ row.after }}</td>
            </tr>
          </tbody>
        </table>
        <div class="sp-plan__pager">
          <button type="button" class="sp-plan__link" :disabled="busy || cursor === 0" @click="goPage(cursor - 1)">{{ bi('上一页', 'Previous page') }}</button>
          <button type="button" class="sp-plan__link" :disabled="busy || confirmedPlan.recordPage.next === null" @click="goNext(confirmedPlan.recordPage.next)">{{ bi('下一页', 'Next page') }}</button>
        </div>
        <button
          v-if="canPreviewConfirmed"
          type="button"
          class="sp-plan__button"
          data-testid="stock-prep-refresh-change-plan-go-preview"
          :disabled="busy || queueBusy"
          @click="emit('go-preview')"
        >{{ bi('去重新试算', 'Preview again') }}</button>
      </section>

      <!-- c) 「变更复核」: the written plan, bound to what the sheet holds NOW (C05 / C06 / C11 / C12; R-77 ④). -->
      <section v-if="writtenPlan" v-show="!staleDispatchRead" id="stock-prep-change-plan-review" class="sp-plan__block sp-plan__current" data-testid="stock-prep-refresh-change-review">
        <h4 class="sp-plan__subtitle">{{ bi('变更复核', 'Change review') }}</h4>
        <StockPreparationPlanTimeline :plan="writtenPlan" :is-zh="locale === 'zh-CN'" />
        <aside v-if="reviewOrigin" class="sp-plan__origin" data-testid="stock-prep-review-origin">
          <strong v-if="reviewOrigin.kind === 'recovery'">{{ bi('恢复后登记，另建复核计划', 'Separate review plan registered after recovery') }}</strong>
          <strong v-else-if="reviewOrigin.result === 'landed'">{{ bi('恢复核验后沿用原计划', 'Original plan retained after recovery verification') }}</strong>
          <strong v-else>{{ bi('按原确认计划写入备料表', 'Write to the preparation sheet from the original plan') }}</strong>
          <p>{{ originResult }}</p>
          <p>{{ originCounts }}</p>
          <template v-if="api.readExecutionConfirmation && !busy && !queueBusy && !deferredOnly">
            <p class="sp-plan__note">{{ bi('查看原计划会留下审计记录，不计入复核阅读进度。', 'Opening the original plan is audited and does not advance review progress.') }}</p>
            <StockPreparationExecutionConfirmation
              :project-no="projectNo.trim()"
              :execution-id="reviewOrigin.executionId"
              :expected-confirmation="reviewOrigin.expected"
              :read-confirmation="api.readExecutionConfirmation"
              :session-current="drafts.current"
              @access-lost="withdrawPlan"
            />
          </template>
        </aside>
        <p v-else class="sp-plan__note">{{ bi('待复核时间为系统登记时间。恢复时可包含写入结果未核实的行。', 'Review time is the registration time. Recovery can include rows with unverified write results.') }}</p>
        <p class="sp-plan__lead" data-testid="stock-prep-refresh-change-review-intro">{{ fillN(bi(reviewIntro.zh, reviewIntro.en), writtenPlan.recordCount) }}</p>
        <p v-if="reviewValuesMatch(writtenPlan)" class="sp-plan__note" data-testid="stock-prep-refresh-change-review-digest" data-content-matches="true">
          {{ bi('按字段格式核对，当前复核范围内的表值与计划值一致。', 'The current fields under review match the planned values after applying their field formats.') }}
        </p>
        <p v-else class="sp-plan__warning" data-testid="stock-prep-refresh-change-review-digest" data-content-matches="false">
          {{ bi('当前表值与登记值不一致或无法核实，暂不能复核。请核对执行历史并重新试算。', 'Current values differ from the registered values or could not be verified. Check execution history and preview again before review.') }}
        </p>
        <p v-if="digestMoved" class="sp-plan__warning" data-testid="stock-prep-refresh-change-review-moved">
          {{ bi('表里的内容在您阅读时变了,请从第一页重新看。', 'The sheet changed while you were reading; read again from the first page.') }}
        </p>
        <p v-if="reviewBlock" class="sp-plan__warning" data-testid="stock-prep-refresh-change-review-blocked" :data-block-token="reviewBlock">{{ blockWords(reviewBlock) }}</p>

        <table v-if="writtenRows.length > 0" class="sp-plan__table" data-testid="stock-prep-refresh-change-review-records">
          <thead>
            <tr>
              <th>{{ bi('记录', 'Record') }}</th>
              <th>{{ bi('字段', 'Field') }}</th>
              <th>{{ bi('复核基准', 'Review baseline') }}</th>
              <th>{{ bi('变更前', 'Before') }}</th>
              <th>{{ bi('计划值', 'Planned') }}</th>
              <th>{{ bi('当前表值', 'Current sheet value') }}</th>
              <th>{{ bi('人工已填', 'Human entries') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in writtenRows" :key="index" data-testid="stock-prep-refresh-change-review-row" :data-review-only="row.reviewOnly ? 'true' : 'false'">
              <td>
                <StockPreparationPlanRecordKey :value="row.record" :project-no="projectNo" :is-zh="locale === 'zh-CN'" />
                <span v-if="row.root" class="sp-plan__hint">{{ bi(`根件(${rootNote.zh})`, `root (${rootNote.en})`) }}</span>
              </td>
              <td>{{ row.field }}<code v-if="row.fieldId" class="sp-plan__token" data-testid="stock-prep-refresh-field-id">{{ row.fieldId }}</code><span v-if="row.reviewOnly" class="sp-plan__hint" data-testid="stock-prep-refresh-change-review-earlier">{{ bi('此前待复核', 'Earlier review') }}</span></td>
              <td :data-label="bi('复核基准', 'Review baseline')">{{ row.baseline }}</td>
              <td :data-label="bi('变更前', 'Before')">{{ row.before }}</td>
              <td :data-label="bi('计划值', 'Planned')">{{ row.after }}</td>
              <td :data-label="bi('当前表值', 'Current sheet value')">{{ row.current }}</td>
              <td :data-label="bi('人工已填', 'Human entries')">{{ row.human }}</td>
            </tr>
          </tbody>
        </table>
        <div class="sp-plan__pager">
          <button type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-review-prev" :disabled="busy || cursor === 0" @click="goPage(cursor - 1)">{{ bi('上一页', 'Previous page') }}</button>
          <button type="button" class="sp-plan__link" data-testid="stock-prep-refresh-change-review-next" :disabled="busy || writtenPlan.recordPage.next === null" @click="goNext(writtenPlan.recordPage.next)">{{ bi('下一页', 'Next page') }}</button>
          <span class="sp-plan__hint" data-testid="stock-prep-refresh-change-review-pages">{{ writtenPagesText }}</span>
        </div>

        <p v-if="writtenPlan.absorbedChangePlanIds.length > 0" class="sp-plan__note" data-testid="stock-prep-refresh-change-review-absorbed">
          {{ bi(`已并入此前未复核的 ${writtenPlan.absorbedChangePlanIds.length} 份变更。标有「此前待复核」的字段仅供复核，未列入本次写入。`, `Includes ${writtenPlan.absorbedChangePlanIds.length} earlier change(s). Fields marked “Earlier review” are for review only and excluded from this write.`) }}
        </p>
        <p class="sp-plan__note" data-testid="stock-prep-refresh-change-review-permission">{{ bi(permissionNote.zh, permissionNote.en) }}</p>
        <p v-if="writtenPlan.confirmedBySelf" class="sp-plan__note" data-testid="stock-prep-refresh-change-review-self">{{ bi(selfNote.zh, selfNote.en) }}</p>
        <fieldset class="sp-plan__conclusion">
          <legend>{{ bi('复核结论', 'Review conclusion') }}</legend>
          <label data-testid="stock-prep-refresh-change-review-conclusion-handled">
            <input v-model="conclusion" type="radio" value="handled" />
            {{ bi(conclusionWords('handled').zh, conclusionWords('handled').en) }}
          </label>
          <label data-testid="stock-prep-refresh-change-review-conclusion-handled-with-notes">
            <input v-model="conclusion" type="radio" value="handled_with_notes" />
            {{ bi(conclusionWords('handled_with_notes').zh, conclusionWords('handled_with_notes').en) }}
          </label>
        </fieldset>
        <label class="sp-plan__typed">
          {{ bi('说明（单行，最多 2000 字，选「已处理(附说明)」时必填）', 'Notes (one line, at most 2000 characters, required for “Handled (with notes)”)') }}
          <input v-model="notes" type="text" maxlength="2000" autocomplete="off" data-testid="stock-prep-refresh-change-review-notes" />
        </label>
        <label class="sp-plan__typed">
          {{ bi('输入项目号以完成复核', 'Type the project number to complete the review') }}
          <input v-model="reviewTypedNo" type="text" autocomplete="off" data-testid="stock-prep-refresh-change-review-typed-project-no" />
        </label>
        <div class="sp-plan__actions">
          <button
            type="button"
            class="sp-plan__button sp-plan__button--primary"
            data-testid="stock-prep-refresh-change-review-complete"
            :disabled="busy || queueBusy || !reviewBody"
            @click="completeReview"
          >{{ bi('完成变更复核', 'Complete the change review') }}</button>
        </div>
        <p v-if="!reviewBody" class="sp-plan__hint" data-testid="stock-prep-refresh-change-review-why" :data-gap="reviewGap ?? ''">{{ reviewWhy }}</p>
      </section>
    </template>
  </section>
</template>

<script setup lang="ts">
// 「变更计划」 / 「变更复核」 (备料分批拉取第一期 step 5 PR-9). VALUES: the plan's records (cells, keys, the human-column
// presence), the candidate choices, the acknowledgement, both typed numbers, the conclusion and the notes live in this
// component's refs ONLY — cleared when the project changes, when the parent re-reads (`generation`), after a decision and
// on unmount; never written to localStorage / sessionStorage, never put in an emit payload (the receipt it emits is ids
// and page indexes), the error banner, a clipboard string (only the code is copyable) or any console call.
import { computed, inject, nextTick, onBeforeUnmount, provide, reactive, ref, watch } from 'vue'
import { createRuleDraftSession, ruleDraftKey, rulesAccessLost } from './materialRulesDraft'
import { refreshReadRefusal, type RefreshReadRefusal } from '../../../services/integration/stockPreparation/refreshReadAccess'
import StockPreparationPlanSheetPreview, { type SheetPreviewRow } from './StockPreparationPlanSheetPreview.vue'
import StockPreparationPlanRecordKey from './StockPreparationPlanRecordKey.vue'
import StockPreparationPlanTimeline from './StockPreparationPlanTimeline.vue'
import StockPreparationExecutionConfirmation from './StockPreparationExecutionConfirmation.vue'
import { useLocale } from '../../../composables/useLocale'
import StockPreparationOrderDisposition from './StockPreparationOrderDisposition.vue'
import StockPreparationReceiptRules from './StockPreparationReceiptRules.vue'
import { choiceNames, preferenceDifferences, suggestedActions } from '../../../services/integration/stockPreparation/materialRuleOptions'
import {
  configuredLevel, dispositionChangeTypes, evaluateDisposition, type DispositionLevel, type DispositionPlan,
} from '../../../services/integration/stockPreparation/materialDisposition'
import { assessProposalRecord, assessQuantityTrial, proposalFieldLevels, proposalPageGuard, totalQuantityDelta, type ProposalGuard } from '../../../services/integration/stockPreparation/proposalDisposition'
import StockPreparationQuantityTrial from './StockPreparationQuantityTrial.vue'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { STOCK_PREP_PROJECT_WRITE_LOCKED_CODE, STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON } from '../../../services/integration/stockPreparation/projectSync'
import {
  STOCK_PREP_REFRESH_BEFORE_CHANGE_NOTE,
  STOCK_PREP_REFRESH_CHANGE_PLAN_ACK,
  STOCK_PREP_REFRESH_CHANGE_PLAN_BLOCKED_PLAIN,
  STOCK_PREP_REFRESH_CHANGE_PLAN_SCOPE,
  STOCK_PREP_REFRESH_FIELD_OTHER,
  STOCK_PREP_REFRESH_FIELD_PLAIN,
  STOCK_PREP_REFRESH_REVIEW_CONCLUSION_PLAIN,
  STOCK_PREP_REFRESH_REVIEW_INTRO,
  STOCK_PREP_REFRESH_REVIEW_PERMISSION_NOTE,
  STOCK_PREP_REFRESH_REVIEW_SELF_NOTE,
  STOCK_PREP_REFRESH_ROOT_NOTE,
  stockPrepErrorCopyText,
  stockPrepErrorPlain,
  stockPrepRefreshReadErrorPlain,
  stockPrepRefreshTokenPlain,
  type StockPrepPlainEntry,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'
import {
  receiptProgressFor,
  stockPrepRefreshCellText,
  type StockPrepRefreshHold,
  type StockPrepRefreshQueueApi,
  type StockPrepRefreshReceipt,
} from '../../../services/integration/stockPreparation/refreshQueue'
import { randomUuid } from '../../../utils/uuid'
import {
  buildChangePlanConfirmBody,
  buildChangeReviewBody,
  changePlanConfirmGap,
  changePlanReceiptProgress,
  changeReviewGap,
  materialRulesBindingFor,
  receiptRulesFor,
  planRecordCaption,
  proposalPageIds,
  proposalReadingKey,
  restoredQuantityReviewsFor,
  reviewOriginFor,
  reviewValuesMatch,
  selectedDispatchAdviceFor,
  buildSelectedDispatchBody,
  buildReductionPreflightBody,
  reductionPreflightVerified,
  reductionReceiptVerified,
  prepareReductionCheck,
  type PendingReductionCheck,
  selectedDispatchReceiptOutcome,
  stockPrepChangePlanNeedsReread,
  stockPrepChangePlanPageUsable,
  stockPrepChangeReviewBlock,
  stockPrepReviewNotesProblem,
  type ReductionExecutionSignal,
  type StockPrepChangePlanCandidateChoice,
  type StockPrepChangePlanPage,
  type StockPrepChangePlanProposalRecord,
  type StockPrepChangePlanView,
  type StockPrepChangeReviewBlock,
  type StockPrepMaterialRulesBinding,
  type StockPrepSelectedDispatchChoice,
  type StockPrepSelectedDispatchOutcome,
} from '../../../services/integration/stockPreparation/refreshChangePlan'
import { stockPrepProjectNumbersMatch } from '../../../services/integration/stockPreparation/projectTarget'
import { linkedPlanHolds } from '../../../services/integration/stockPreparation/planHoldLinks'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'

const props = withDefaults(
  defineProps<{
    projectNo: string
    api: StockPrepRefreshQueueApi
    /** Optional operator-facing label from the batch that owns this plan. */
    batchLabel?: string
    retainReductionCheck?: (check: PendingReductionCheck) => void
    /** The page's ONE read receipt (the holds pages and the plan pages thread the same id). */
    receipt?: StockPrepRefreshReceipt | null
    /** The holds the parent loaded (for C12: an open hold blocks the review). */
    holds?: StockPrepRefreshHold[]
    /** The holds page's `holdSetFingerprint` — the advisory cross-check against the proposal's. */
    holdsPageFingerprint?: string | null
    /** True when the holds page has more pages (an unloaded hold may be named by the plan). */
    hasMoreHolds?: boolean
    /** Hold actions and a combined confirmation must not race in this view. */
    queueBusy?: boolean
    /** State from the enclosing holds page. Manual plan reads can observe a newer execution. */
    queueStatus?: string
    /** The parent is showing a subset. Keep drafts mounted, but require a fresh full-plan acknowledgement. */
    deferredOnly?: boolean
    /** Bumped by the parent on every holds re-read: the plan is read again and the local choices cleared. */
    generation?: number
  }>(),
  {
    retainReductionCheck: undefined, receipt: null, holds: () => [], holdsPageFingerprint: null,
    hasMoreHolds: false, queueStatus: undefined, generation: 0,
  },
)

const emit = defineEmits<{
  /** Values-free: ids, expiry and page indexes only. */
  (e: 'receipt-changed', receipt: StockPrepRefreshReceipt): void
  (e: 'access-lost', refusal: RefreshReadRefusal, decision?: 'confirm' | 'review' | 'dispatch'): void
  (e: 'decided', kind: 'plan_confirmed' | 'reviewed'): void
  (e: 'dispatched', outcome: StockPrepSelectedDispatchOutcome, binding: StockPrepMaterialRulesBinding | null): void
  (e: 'reduced', quantity: number, deferredCount: number): void
  (e: 'reread', reason?: boolean | 'dispatch-unverified' | 'dispatch-stale' | 'reduction-unverified' | 'reduction-refused' | 'independent-reduction'): void
  (e: 'read-more-holds'): void
  (e: 'go-preview'): void
  (e: 'proposal-shown', shown: boolean): void
  (e: 'inline-ready', ready: boolean): void
  (e: 'confirming', active: boolean): void
  (e: 'rules-saving', active: boolean): void
}>()

const { locale } = useLocale()
const drafts = inject(ruleDraftKey, null) ?? createRuleDraftSession(() => true)
provide(ruleDraftKey, drafts)
const draftSuspended = drafts.suspended
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

function executionSignalHint(signals: readonly ReductionExecutionSignal[]): string {
  const dates = signals.map(signal => signal === 'issue_confirmed'
    ? bi('发料确认日期', 'issue confirmation date')
    : bi('实际到货日期', 'actual arrival date'))
  return bi(
    `已填${dates.join('、')}，可能已有执行。请核实未执行数量，本项需求暂不可减。`,
    `Recorded evidence (${dates.join(' and ')}) suggests work may have started. Verify the unexecuted quantity. This demand cannot be reduced yet.`,
  )
}

const scopeText = STOCK_PREP_REFRESH_CHANGE_PLAN_SCOPE
const planAckText = STOCK_PREP_REFRESH_CHANGE_PLAN_ACK
const reviewIntro = STOCK_PREP_REFRESH_REVIEW_INTRO
const permissionNote = STOCK_PREP_REFRESH_REVIEW_PERMISSION_NOTE
const selfNote = STOCK_PREP_REFRESH_REVIEW_SELF_NOTE
const rootNote = STOCK_PREP_REFRESH_ROOT_NOTE

type PlanState = 'loading' | 'ready' | 'unusable' | 'failed'

const state = ref<PlanState>('loading')
// A replacement holds page can arrive before its plan. Keep the draft mounted
// while the stale comparison is hidden until the matching read settles.
const staleDispatchRead = ref(false)
const displayState = computed<PlanState>(() => staleDispatchRead.value ? 'loading' : state.value)
const planBusy = ref(false)
const rulesSaving = ref(false)
const busy = computed(() => planBusy.value || rulesSaving.value)
function setRulesSaving(active: boolean) {
  rulesSaving.value = active
  emit('rules-saving', active)
}
const page = ref<StockPrepChangePlanPage | null>(null)
const rulesBinding = computed(() => materialRulesBindingFor(page.value, props.projectNo.trim()))
const cursor = ref(0)
const errorCode = ref<string | null>(null)
const errorReason = ref<string | null>(null)
const splitConfirmRefused = ref(false)
const dispatchError = ref<'busy' | 'linked' | 'stale' | 'unverified' | 'unavailable' | null>(null)
const dispatchHoldId = ref<string | null>(null)
const dispatchChoice = ref('')
const dispatchTypedNo = ref('')
const reductionChoice = ref('')
const reductionAmounts = ref<string[]>([])
const reductionProject = ref('')
const reductionKeep = ref(false)
const reductionVerified = ref(false)
const reductionOperation = ref('')
const reductionConfirmed = ref(false)
const reductionNeedsRefresh = ref(false)
const dispatchRegion = ref<HTMLElement | null>(null)
let dispatchTrigger: HTMLElement | null = null
const dispatchProblem = computed(() => {
  switch (dispatchError.value) {
    case 'busy': return bi('备料表当前写入繁忙。请稍后重新读取待确认项，再选择下发方案。', 'The stock-prep sheet is busy. Read the pending items again shortly, then choose a dispatch option.')
    case 'linked': return bi('关联物料需一起核对。请查看刷新后的待确认项。', 'Related materials need to be reviewed together. Check the refreshed items.')
    case 'stale': return bi('下发依据已变化。请核对刷新后的待确认项，再选择下发方案。', 'The dispatch details changed. Review the refreshed items and choose a dispatch option again.')
    case 'unverified': return bi('没有收到可核对的下发回执。请先按批次核对实际下发，再决定是否重试。', 'The dispatch receipt could not be verified. Check the dispatch history by batch before deciding whether to retry.')
    case 'unavailable': return bi('当前无法使用单行下发。请稍后重新打开项目核对。', 'Single-row dispatch is currently unavailable. Reopen the project to check again.')
    default: return null
  }
})
const planAck = ref(false)
const planTypedNo = ref('')
const dispositionReviewRequired = ref(false)
const candidateChoices = reactive<Record<string, StockPrepChangePlanCandidateChoice>>({})
const conclusion = ref('')
const notes = ref('')
const reviewTypedNo = ref('')
// Only decisions that can be submitted, excluding filters, previews and identity checks.
const hasDecisionDraft = computed(() => Boolean(conclusion.value || notes.value.trim() || dispatchChoice.value)
  || reductionKeep.value || reductionAmounts.value.some(amount => amount.trim())
  || Object.values(candidateChoices).some(choice => choice.note?.trim()))
defineExpose({ hasDecisionDraft })
const proposalSeen = reactive(new Map<number, string[]>())
let readingKey: string | null = null
let readingSheet: string | null = null
const unreadPage = computed(() => {
  const count = proposal.value?.recordPage.count ?? 0
  for (let i = 0; i < count; i++) if (!proposalSeen.has(i)) return i
  return null
})
const proposalComplete = computed(() => {
  const plan = proposal.value
  if (!plan || !plan.recordCount || proposalSeen.size !== plan.recordPage.count || unreadPage.value !== null) return false
  // A shifted slice can have the right length but repeat an earlier record.
  return new Set([...proposalSeen.values()].flat()).size === plan.recordCount
})
const digestMoved = ref(false)
// The written plan's digest at the last read (values-free: a digest, never a cell) — a move between two reads means
// the sheet changed while the puller was reading.
let lastWritten: { id: string; digest: string | null } | null = null
let ticket = 0

const proposal = computed(() => page.value?.proposal ?? null)
const confirmedPlan = computed<StockPrepChangePlanView | null>(() => page.value?.current?.confirmed ?? null)
const canPreviewConfirmed = computed(() => page.value?.refresh?.status === 'confirmed_pending_execution'
  && !props.holds.length && !proposal.value?.holdIds.length && page.value.refresh.counts?.pendingConfirm === 0)
const confirmedNextStep = computed(() => {
  if (canPreviewConfirmed.value) return bi('计划已确认，待执行。请到项目备料页重新试算，写入后再回来复核。', 'The plan is awaiting execution. Preview it again on the project page and return here for review after the write.')
  switch (page.value?.refresh?.status) {
    case 'executing': return bi('项目正在写入，请等待执行结束后核对执行历史。', 'A write is in progress. Check execution history when it finishes.')
    case 'failed_pending_recovery': return bi('上次写入未正常结束。请先核对恢复结果，避免重复写入。', 'The last write was interrupted. Verify the recovery result before retrying.')
    default: return bi('请核对项目状态和执行历史，计划确认不能证明已写入。', 'Check the project status and execution history. Confirmation alone does not establish that a write occurred.')
  }
})
const writtenPlan = computed<StockPrepChangePlanView | null>(() => page.value?.current?.written ?? null)
const reviewOrigin = computed(() => reviewOriginFor(writtenPlan.value))
const originCounts = computed(() => {
  const plan = writtenPlan.value
  const origin = reviewOrigin.value
  if (!plan || !origin) return ''
  const { expected, included } = origin
  const earlier = plan.recordCount - included
  const summary = bi(
    `原计划确认 ${expected.recordCount} 条记录，其中 ${included} 条进入本次复核。`,
    `The original plan covered ${expected.recordCount} records. This review includes ${included} of them.`,
  )
  return !earlier ? summary : summary + bi(
    `另有 ${earlier} 条来自此前未完成的复核，共 ${plan.recordCount} 条。`,
    ` Another ${earlier} carried over from a previous review, for a total of ${plan.recordCount}.`,
  )
})
const originResult = computed(() => {
  switch (reviewOrigin.value?.result) {
    case 'succeeded': return bi('执行成功。请将原计划确认的字段变更与当前表值核对。', 'The write succeeded. Compare the field changes confirmed in the original plan with the current sheet values.')
    case 'mixed': return bi('核验结果为部分写入。请对照当前表值，逐项核实。', 'Only part of the execution was verified as written. Check the current sheet values.')
    case 'landed': return bi('核验时计划写入的行全部已写入。请继续核对当前表值。', 'All intended rows were verified as written. Check the current sheet values.')
    default: return bi('写入结果未核实。原计划的全部记录均需复核，不能据此认定已写入。', 'The write result is unknown. All original records need review. Registration does not establish a successful write.')
  }
})
const pilot = computed<boolean>(() => page.value?.refresh?.pilot === true)
const nothingToShow = computed<boolean>(() => !(proposal.value && proposal.value.holdIds.length > 0) && !confirmedPlan.value && !writtenPlan.value)

const errorText = computed<StockPrepPlainEntry>(() => {
  const code = errorCode.value ?? ''
  if (state.value !== 'ready') return stockPrepRefreshReadErrorPlain(code, errorReason.value)
  if (code && splitConfirmRefused.value) return {
    zh: '本表已有按批次拆分下发的物料，本次整批确认未执行。',
    en: 'This sheet already contains materials dispatched in separate batches. The plan was not confirmed.',
    zhNext: '请在「变更计划」按物料确认并下发，暂缓项可继续保留。',
    enNext: 'Confirm and dispatch eligible materials individually in the change plan. Deferred items can stay pending.',
  }
  return stockPrepErrorPlain(code, errorReason.value)
})

function clearProposalChoices(): void {
  planAck.value = false
  planTypedNo.value = ''
  dispositionReviewRequired.value = false
  resetDispatch()
  for (const key of Object.keys(candidateChoices)) delete candidateChoices[key]
}
function clearReviewChoices(): void {
  conclusion.value = ''
  notes.value = ''
  reviewTypedNo.value = ''
}
function clearChoices(): void {
  clearProposalChoices()
  clearReviewChoices()
  proposalSeen.clear()
  readingKey = null
  readingSheet = null
}

const livePreview = ref<DispositionPlan | null>(null)
const receiptAware = computed(() => !!props.api.materialRules && page.value?.materialRulesAtReceipt !== undefined)
const receiptRules = computed(() => receiptRulesFor(page.value, props.projectNo.trim()))
const preview = computed(() => {
  if (!livePreview.value || !props.api.materialRules || rulesBinding.value?.status !== 'active') return null
  return receiptAware.value ? receiptRules.value?.active ?? null : livePreview.value
})
watch(preview, (current, previous) => {
  if (current && previous && !preferenceDifferences(current, previous).length
    && dispositionChangeTypes.every(type => configuredLevel(current, type) === configuredLevel(previous, type))) return
  if (!planAck.value && !planTypedNo.value && !dispatchChoice.value && !dispatchTypedNo.value && !reductionChoice.value) return
  dispositionReviewRequired.value = true
  planAck.value = false
  planTypedNo.value = ''
  resetDispatch()
}, { flush: 'sync' })
watch([planAck, dispatchChoice], ([acknowledged, choice]) => {
  if (acknowledged || choice) dispositionReviewRequired.value = false
}, { flush: 'sync' })
const levelFilter = ref<'all' | DispositionLevel>('all')
const filtered = computed(() => levelFilter.value !== 'all')
const comparison = ref<HTMLElement>()
function showAllRecords() {
  levelFilter.value = 'all'
  setAllFields(true)
  void nextTick(() => {
    comparison.value?.focus({ preventScroll: true })
    comparison.value?.scrollIntoView?.({ block: 'start' })
  })
}
watch(rulesBinding, (binding, previous) => {
  if (binding?.status !== 'active' || !previous || binding.targetId !== previous.targetId || binding.sheetId !== previous.sheetId
    || binding.projectNo !== previous.projectNo) livePreview.value = null
}, { flush: 'sync' })
function clearValues(): void {
  reductionNeedsRefresh.value = false
  staleDispatchRead.value = false
  livePreview.value = null
  page.value = null
  cursor.value = 0
  digestMoved.value = false
  lastWritten = null
  dispatchError.value = null
  clearChoices()
}

function withdrawPlan(refusal: RefreshReadRefusal, decision?: 'confirm' | 'review' | 'dispatch'): void {
  ticket++
  planBusy.value = false
  drafts.revoke()
  clearValues()
  errorCode.value = refusal.code
  errorReason.value = null
  state.value = 'failed'
  if (decision) emit('access-lost', refusal, decision)
  else emit('access-lost', refusal)
}

function recordError(error: unknown, confirmingPlan = false): void {
  splitConfirmRefused.value = confirmingPlan && error instanceof StockPreparationConfirmApiError
    && error.status === 409 && error.code === 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED'
    && error.reason === 'selected_append_review_required'
  if (error instanceof StockPreparationConfirmApiError) {
    errorCode.value = error.code
    errorReason.value = error.reason
  } else {
    errorCode.value = 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED'
    errorReason.value = null
  }
}

/** Read one page of the change plan with the page's receipt id; fail closed on anything that is not the PR-8 shape. */
async function read(nextCursor: number, reconcileHolds = false): Promise<void> {
  const projectNo = props.projectNo.trim()
  if (!projectNo || !drafts.current()) return
  resetDispatch()
  const mine = ++ticket
  planBusy.value = true
  try {
    const receipt = props.receipt?.id ?? null
    const answer = await props.api.readChangePlan(projectNo, { recordCursor: nextCursor, receipt })
    if (mine !== ticket || !drafts.current()) return
    if (!stockPrepChangePlanPageUsable(answer)) {
      drafts.clear()
      clearChoices()
      page.value = null
      state.value = 'unusable'
      return
    }
    // A new receipt can mean a different registration even if every visible plan field is identical.
    if (receipt && answer.readReceipt && answer.readReceipt.id !== receipt) {
      withdrawPlan({ status: 409, code: 'STOCK_PREP_REFRESH_DECISION_STALE' })
      return
    }
    if (answer.readReceipt) emit('receipt-changed', answer.readReceipt)
    const written = answer.current.written
    const prior = writtenPlan.value
    if (written?.id !== prior?.id || written?.planFingerprint !== prior?.planFingerprint
      || JSON.stringify(reviewOriginFor(written)) !== JSON.stringify(reviewOrigin.value)
      || written?.confirmedAt !== prior?.confirmedAt || written?.writtenAt !== prior?.writtenAt
      || written?.recordCount !== prior?.recordCount || written?.writeRecordCount !== prior?.writeRecordCount
      || written?.contentMatchesWrite !== prior?.contentMatchesWrite
      || JSON.stringify(written?.absorbedChangePlanIds) !== JSON.stringify(prior?.absorbedChangePlanIds)
      || written?.writtenContentDigest !== prior?.writtenContentDigest
      || written?.currentContentDigest !== prior?.currentContentDigest) clearReviewChoices()
    if (written && lastWritten && lastWritten.id === written.id && lastWritten.digest !== (written.currentContentDigest ?? null)) {
      digestMoved.value = true
    } else if (!written || !lastWritten || lastWritten.id !== written.id) {
      digestMoved.value = false
    }
    lastWritten = written ? { id: written.id, digest: written.currentContentDigest ?? null } : null
    // The proposal and review share a cursor. A longer review can legitimately
    // return an empty proposal slice with no binding. Never apply edits on it.
    const next = answer.proposal
    const key = proposalReadingKey(answer)
    const binding = materialRulesBindingFor(answer, projectNo)
    const sheet = binding && JSON.stringify([binding.projectNo, binding.targetId, binding.sheetId, binding.version, binding.status])
    const reviewOnly = key === readingKey && (answer.materialRulesBinding === undefined || sheet === readingSheet)
      && !next.records.length && next.holdIds.length > 0 && next.recordCount > 0
      && nextCursor >= next.recordPage.count && next.recordPage.index === nextCursor
      && [answer.current.confirmed, written].some(plan => plan && plan.recordPage.index === nextCursor && nextCursor < plan.recordPage.count)
      && Boolean(next.planFingerprint && next.planFingerprint === proposal.value?.planFingerprint)
      && Boolean(next.holdSetFingerprint && next.holdSetFingerprint === proposal.value?.holdSetFingerprint)
      && Boolean(next.sourceContentDigest && next.sourceContentDigest === proposal.value?.sourceContentDigest)
    // Human entries are deliberately outside the fingerprint. A fresh read of
    // proposal rows needs a new acknowledgement even for an identical plan.
    if (reviewOnly) drafts.suspend()
    else {
      if (key !== readingKey || sheet !== readingSheet) {
        proposalSeen.clear()
        clearProposalChoices()
      }
      readingKey = key
      readingSheet = sheet
      planAck.value = false
      const ids = proposalPageIds(next, nextCursor)
      if (ids) proposalSeen.set(nextCursor, ids)
      else proposalSeen.clear()
    }
    reductionNeedsRefresh.value = false
    page.value = answer
    if (!reviewOnly || answer.materialRulesBinding !== undefined) {
      drafts.check(next.holdIds.length && (next.records.length || reviewOnly) ? rulesBinding.value : null)
    }
    cursor.value = nextCursor
    state.value = 'ready'
    // A colleague can clear the last deferred hold. Refresh the queue once
    // on a manual read. Its subsequent generation read must never recurse.
    const statusMoved = props.queueStatus !== undefined && props.queueStatus !== answer.refresh?.status
    if (reconcileHolds && (holdsMoved.value || statusMoved) && !props.queueBusy) emit('reread')
  } catch (error) {
    if (mine !== ticket || !drafts.current()) return
    const refusal = refreshReadRefusal(error)
    if (refusal) {
      withdrawPlan(refusal)
      return
    }
    drafts.interrupted(error)
    clearChoices()
    page.value = null
    recordError(error)
    // A 404 / 501 (an older backend, receipts or the store not wired) and every other failure: no control, one line.
    state.value = error instanceof StockPreparationConfirmApiError && (error.status === 404 || error.status === 501) ? 'unusable' : 'failed'
  } finally {
    if (mine === ticket) {
      staleDispatchRead.value = false
      planBusy.value = false
    }
  }
}

function reloadPlan(): void {
  if (busy.value || props.queueBusy) return
  errorCode.value = null
  void read(0, true)
}

function goPage(next: number): void {
  if (next < 0 || busy.value) return
  void read(next)
}

function goNext(next: number | null): void {
  if (next === null || busy.value) return
  void read(next)
}

function typedMatches(value: string): boolean {
  return stockPrepProjectNumbersMatch(props.projectNo, value)
}

function setCandidateAck(holdId: string, checked: boolean): void {
  candidateChoices[holdId] = { ...(candidateChoices[holdId] ?? {}), historyAcknowledged: checked }
}

function setCandidateNote(holdId: string, value: string): void {
  candidateChoices[holdId] = { ...(candidateChoices[holdId] ?? {}), note: value }
}

const holdsProgress = computed(() => changePlanReceiptProgress(props.receipt, proposal.value?.holdIds ?? []))
const deferredPlan = computed(() => {
  const loaded = new Map(props.holds.map(hold => [hold.id, hold]))
  const deferred: string[] = []
  const unknown: string[] = []
  for (const id of proposal.value?.holdIds ?? []) {
    const hold = loaded.get(id)
    if (!hold || hold.previouslyKept === null) unknown.push(id)
    else if (hold.status === 'open' && hold.previouslyKept === true) deferred.push(id)
  }
  return { count: deferred.length, unknown: unknown.length, key: JSON.stringify(deferred) }
})
// A deferral changes what the operator just reviewed. Discard the draft without
// moving focus from the deferral action; an explicit reopen starts a new choice.
watch(() => deferredPlan.value.key, () => {
  planAck.value = false
  resetDispatch()
}, { flush: 'sync' })
const holdsMoved = computed<boolean>(() => Boolean(proposal.value && props.holdsPageFingerprint !== proposal.value.holdSetFingerprint))

const restoredQuantityReviews = computed(() => {
  if (state.value !== 'ready' || planBusy.value || props.queueBusy || props.deferredOnly || holdsMoved.value
    || (props.queueStatus !== undefined && props.queueStatus !== page.value?.refresh.status)) return []
  return restoredQuantityReviewsFor(page.value)
})

const allDeferred = computed(() => {
  const plan = proposal.value
  return !!plan && !props.hasMoreHolds && !props.deferredOnly && !proposalPageGuard(plan, holdsMoved.value)
    && deferredPlan.value.count > 0 && deferredPlan.value.count === plan.holdIds.length
})

const dispatchAdvice = computed(() => {
  if (state.value !== 'ready' || props.deferredOnly || holdsMoved.value || dispatchError.value === 'unavailable') {
    return selectedDispatchAdviceFor(null, [])
  }
  return selectedDispatchAdviceFor(page.value, props.holds, typeof props.api.dispatchSelectedChangePlan === 'function')
})
const dispatchOffers = computed(() => dispatchAdvice.value.offers)
const dispatchOffer = computed(() => {
  const offer = [...dispatchOffers.value.values()].find(entry => entry.holdId === dispatchHoldId.value)
  const record = proposal.value?.records.find(entry => entry.recordId === offer?.recordId)
  return offer && record ? {
    ...offer, record: stockPrepRefreshCellText(record.key), specificationReview: equalDemandWithChangedSpecification(offer, record),
    multipleQuantityBases: multipleQuantityBasesFor(offer, record),
  } : null
})
const dispatchCovered = computed(() => !!dispatchOffer.value && dispatchQuantityCovered(dispatchOffer.value))

function coveredSupplement(choice: StockPrepSelectedDispatchChoice, sourceQuantity: number): boolean {
  return choice.mode === 'supplement' && choice.unavailable === 'no_change' && choice.basis === sourceQuantity
    && choice.appendQuantity === 0 && !choice.treatment
}

function dispatchQuantityCovered({ choices, sourceQuantity }: {
  choices: readonly StockPrepSelectedDispatchChoice[]
  sourceQuantity: number
}): boolean {
  return choices.length > 0 && choices.every(choice => coveredSupplement(choice, sourceQuantity))
}

function dispatchCandidatesFor(holdId: string): unknown[] {
  const raw = page.value?.selectedDispatch
  if (!raw || typeof raw !== 'object' || !('holds' in raw) || !Array.isArray(raw.holds)) return []
  const declared = raw.holds.find(item => item?.holdId === holdId)
  return Array.isArray(declared?.candidates) ? declared.candidates : []
}

function equalDemandWithChangedSpecification(
  offer: Parameters<typeof dispatchQuantityCovered>[0] & { holdId: string },
  record: StockPrepChangePlanProposalRecord,
): boolean {
  if (dispatchCandidatesFor(offer.holdId).length !== 1) return false
  const supplements = offer.choices.filter(choice => choice.mode === 'supplement')
  const [basis] = supplements
  if (supplements.length !== 1 || !coveredSupplement(basis, offer.sourceQuantity)) return false
  const references = basis.selection.references
  const ids = new Set(references.map(reference => reference.recordId))
  if (ids.size !== references.length || ids.size < 2 || typeof record.recordId !== 'string' || !ids.has(record.recordId)) return false
  return changedSpecificationAtQuantity(record, offer.sourceQuantity)
}

function changedSpecificationAtQuantity(record: StockPrepChangePlanProposalRecord, sourceQuantity: number): boolean {
  const specification = record.fields?.componentSpec
  const quantity = record.fields?.totalQuantity
  if (!specification || typeof specification !== 'object' || !('before' in specification) || !('after' in specification)
    || !quantity || typeof quantity !== 'object' || !('before' in quantity) || !('after' in quantity)) return false
  const { before, after } = specification
  return typeof before === 'string' && typeof after === 'string' && !!before.trim() && !!after.trim()
    && before !== after && !spacingChanged(before, after)
    && typeof quantity.before === 'number' && Number.isSafeInteger(quantity.before) && quantity.before > 0
    && quantity.after === sourceQuantity
}

function multipleQuantityBasesFor(
  offer: Parameters<typeof dispatchQuantityCovered>[0] & { holdId: string },
  record: StockPrepChangePlanProposalRecord,
): { label: string; quantity: number }[] {
  const declared = dispatchCandidatesFor(offer.holdId)
  if (declared.length !== 2 || !declared.every(candidate => candidate && typeof candidate === 'object'
    && 'effect' in candidate && candidate.effect === 'no_change')
    || !changedSpecificationAtQuantity(record, offer.sourceQuantity)
    || !offer.choices.some(choice => choice.mode === 'independent')) return []

  const supplements = offer.choices.filter(choice => choice.mode === 'supplement')
  if (supplements.length !== 2 || !supplements.every(choice => coveredSupplement(choice, offer.sourceQuantity))) return []
  const [first, second] = supplements
  const [firstLabel, secondLabel] = [first.basisLabel, second.basisLabel]
  if (!firstLabel || !secondLabel || firstLabel !== firstLabel.trim() || secondLabel !== secondLabel.trim()
    || firstLabel === secondLabel) return []

  const a = first.selection
  const b = second.selection
  if (a.demandId === b.demandId || a.snapshotBatchId !== b.snapshotBatchId || a.snapshotLineId !== b.snapshotLineId
    || a.snapshotVersion !== b.snapshotVersion) return []
  const references = [...a.references, ...b.references]
  const ids = new Set(references.map(reference => reference.recordId))
  if (ids.size !== references.length || typeof record.recordId !== 'string' || !ids.has(record.recordId)) return []
  return [{ label: firstLabel, quantity: first.basis }, { label: secondLabel, quantity: second.basis }]
}
function reductionReviewsFor(choices: readonly StockPrepSelectedDispatchChoice[]) {
  return choices.flatMap(choice => {
    if (choice.mode !== 'supplement' || !choice.reduction) return []
    const { designUnit, requestedReduction, maxReduction, protectedQuantity, unknownQuantity, independent } = choice.reduction
    const summary = [
      choice.basisLabel,
      independent ? bi(
        `核对基准 ${choice.basis} ${designUnit} · 需减 ${requestedReduction} ${designUnit}，仅供核对`,
        `Baseline ${choice.basis} ${designUnit} · Requested reduction ${requestedReduction} ${designUnit}, for review only`,
      ) : bi(
        `核对基准 ${choice.basis} ${designUnit} · 需减 ${requestedReduction} ${designUnit}，当前证据最多可减 ${maxReduction} ${designUnit}`,
        `Verified baseline ${choice.basis} ${designUnit} · Requested reduction ${requestedReduction} ${designUnit}. Current evidence supports up to ${maxReduction} ${designUnit}`,
      ),
      protectedQuantity ? bi(`受保护 ${protectedQuantity} ${designUnit}`, `Protected ${protectedQuantity} ${designUnit}`) : '',
      unknownQuantity ? bi(`完成情况待核对 ${unknownQuantity} ${designUnit}`, `Completion unverified for ${unknownQuantity} ${designUnit}`) : '',
      bi('待人工复核', 'Manual review required'),
    ].filter(Boolean).join(' · ')
    return [{
      ...choice.reduction, id: choice.id, basis: choice.basis, summary,
      remaining: requestedReduction - maxReduction,
      fullyProtected: protectedQuantity === choice.basis && maxReduction === 0,
      unverifiedModels: choice.reduction.models.filter(model => model.unknownQuantity > 0).map(model => model.model),
      label: choice.basisLabel ?? bi(`基准数量 ${choice.basis}`, `Baseline quantity ${choice.basis}`),
    }]
  })
}
const reductionReviews = computed(() => reductionReviewsFor(dispatchOffer.value?.choices ?? []))
const hasUnverifiedReductionQuantity = computed(() => reductionReviews.value.some(review => !review.independent && review.unknownQuantity > 0))
function reductionNextStep(review: { independent?: boolean, unknownQuantity: number, fullyProtected: boolean }) {
  if (review.independent) return bi(
    '这里只能扣减原需求及其补差。独立需求请保留为待确认，与发起人核对减量安排。',
    'Only the original demand and its supplements can be reduced here. Leave this separate demand pending and agree on the reduction with the requester.',
  )
  if (review.unknownQuantity > 0) return bi(
    '请向对应岗位核实未执行数量，核实前可保留为待确认。',
    'Ask the responsible roles to verify the unexecuted quantity. Keep the item pending while checking.',
  )
  if (review.fullyProtected) return bi(
    '现有数量均受保护。请与发起人核对本批需求，核对前可保留为待确认。',
    'All existing quantities are protected. Check this batch with the initiator and keep the item pending while checking.',
  )
  return bi(
    '请与发起人确认减量安排，核对前可保留为待确认。',
    'Check the proposed reduction with the initiator and keep the item pending while checking.',
  )
}
const reductionIntake = computed(() => {
  const reviews = reductionReviews.value
  const first = reviews[0]
  return first?.incomingModel && reviews.every(review => review.incomingModel === first.incomingModel && review.designUnit === first.designUnit)
    ? first : null
})
const selectedDispatchChoice = computed(() => dispatchOffer.value?.choices.find(choice => choice.id === dispatchChoice.value))
const dispatchExplanation = computed(() => {
  const choice = selectedDispatchChoice.value
  const reviews = reductionReviews.value
  if (choice?.mode === 'independent' && dispatchOffer.value?.multipleQuantityBases.length) {
    return bi(`现有需求的记录均保留，另建独立需求会新增 ${choice.appendQuantity}。`,
      `Keep the records for both existing demands and add ${choice.appendQuantity} as a separate demand.`)
  }
  if (choice?.mode === 'independent' && dispatchOffer.value?.specificationReview) {
    return bi(`原需求的现有记录保留，另建独立需求会新增 ${choice.appendQuantity}。`,
      `Keep the existing demand records and add ${choice.appendQuantity} as a separate demand.`)
  }
  if (choice?.mode === 'independent' && reviews.length) {
    const unit = reviews[0].designUnit
    const consistentUnit = reviews.every(review => review.designUnit === unit)
    const quantity = choice.appendQuantity + (consistentUnit ? ` ${unit}` : '')
    if (reviews.some(review => review.independent)) return bi(
      `另建独立需求会新增 ${quantity}，现有需求的数量保持不变。`,
      `Creating a separate demand adds ${quantity} and leaves existing quantities unchanged.`,
    )
    return bi(`原需求继续保留，独立需求会新增 ${quantity}。原需求的减量仍待核对。`,
      `Keep the original demand and add a separate demand for ${quantity}. The original reduction still needs review.`)
  }
  if (choice?.mode !== 'supplement') return ''
  if (!choice.modelChange) return choice.basisLabel ? dispatchChoiceText(choice) : ''
  const { priorModel, receivedModel } = choice.modelChange
  if (choice.modelChange.mixedBasis) return bi(
    `原有数量 ${choice.basis} 保留各自型号，仅新增的 ${choice.appendQuantity} 使用型号 ${receivedModel}。`,
    `Keep the existing ${choice.basis} in their respective models. Use ${receivedModel} only for the additional ${choice.appendQuantity}.`,
  )
  return bi(
    `本批型号已变更。原有数量 ${choice.basis} 保留型号 ${priorModel}，仅新增的 ${choice.appendQuantity} 使用型号 ${receivedModel}。`,
    `The model changed in this batch. Keep the existing ${choice.basis} as ${priorModel} and use ${receivedModel} only for the additional ${choice.appendQuantity}.`,
  )
})
const dispatchBody = computed(() => {
  if (!dispatchOffer.value || dispatchCovered.value || !proposalComplete.value || filtered.value || !typedMatches(dispatchTypedNo.value)) return null
  return buildSelectedDispatchBody(page.value, props.receipt, dispatchOffer.value, dispatchChoice.value, dispatchTypedNo.value.trim())
})

const reductionBody = computed(() => {
  if (!dispatchOffer.value || !proposalComplete.value || filtered.value || !typedMatches(reductionProject.value)
    || reductionNeedsRefresh.value || !props.api.preflightSelectedReduction
    || (props.queueStatus !== undefined && props.queueStatus !== page.value?.refresh.status)) return null
  return buildReductionPreflightBody(page.value, props.receipt, dispatchOffer.value, reductionChoice.value,
    reductionProject.value.trim(), reductionKeep.value, reductionAmounts.value)
})
const reductionTotal = computed(() => {
  const amounts = reductionAmounts.value
  if (!amounts.length || amounts.some(value => !/^(0|[1-9]\d*)$/.test(value))) return null
  const total = amounts.reduce((sum, value) => sum + Number(value), 0)
  return Number.isSafeInteger(total) ? total : null
})
watch(reductionBody, () => {
  reductionVerified.value = false
  reductionOperation.value = ''
  reductionConfirmed.value = false
}, { flush: 'sync' })

function resetReduction(): void {
  reductionChoice.value = ''
  reductionAmounts.value = []
  reductionProject.value = ''
  reductionKeep.value = false
  reductionVerified.value = false
}

function openReduction(id: string): void {
  const review = reductionReviews.value.find(entry => entry.id === id)
  const close = reductionChoice.value === id
  resetReduction()
  if (close || !review?.preflight) return
  dispatchChoice.value = ''
  dispatchTypedNo.value = ''
  reductionChoice.value = id
  reductionAmounts.value = review.preflight.rows.map(() => '')
}

watch(dispatchChoice, choice => { if (choice) resetReduction() }, { flush: 'sync' })
watch([() => props.receipt?.id, () => props.queueStatus], resetReduction, { flush: 'sync' })

function resetDispatch(): void {
  resetReduction()
  dispatchHoldId.value = null
  dispatchChoice.value = ''
  dispatchTypedNo.value = ''
  dispatchTrigger = null
}

function closeDispatch(): void {
  const trigger = dispatchTrigger
  resetDispatch()
  void nextTick(() => trigger?.focus())
}

function openDispatch(holdId: string, event: MouseEvent): void {
  if (dispatchHoldId.value === holdId) return closeDispatch()
  resetDispatch()
  dispatchError.value = null
  dispatchHoldId.value = holdId
  dispatchTrigger = event.currentTarget as HTMLElement
  void nextTick(() => dispatchRegion.value?.focus())
}

function dispatchChoiceText(choice: StockPrepSelectedDispatchChoice): string {
  if (choice.mode === 'independent') {
    if (dispatchOffer.value?.multipleQuantityBases.length) return bi(`另建独立需求 · 保留现有需求并新增 ${choice.appendQuantity}`,
      `Create a separate demand · keep both existing demands and add ${choice.appendQuantity}`)
    if (dispatchOffer.value?.specificationReview) return bi(`另建独立需求 · 保留原需求并新增 ${choice.appendQuantity}`,
      `Create a separate demand · keep the existing demand and add ${choice.appendQuantity}`)
    return dispatchOffer.value?.choices.some(item => item.mode === 'supplement' && item.basisLabel)
      ? bi(`另建独立需求 · 新增 ${choice.appendQuantity}`, `Create a separate demand · add ${choice.appendQuantity}`)
      : bi(`独立需求 · 新增 ${choice.appendQuantity}`, `Independent demand · add ${choice.appendQuantity}`)
  }
  const quantity = bi(`基准数量 ${choice.basis}`, `Baseline quantity ${choice.basis}`)
  const basis = choice.basisLabel ? `${choice.basisLabel} · ${quantity}` : quantity
  if (choice.unavailable === 'review_reduction') return bi(`${basis} · 数量减少，需复核`, `${basis} · reduction requires review`)
  if (choice.unavailable === 'no_change') return dispatchOffer.value?.specificationReview
    ? bi(`${basis} · 数量一致，规格待核对`, `${basis} · quantity matches, review the specification`)
    : bi(`${basis} · 数量未变，无需补差`, `${basis} · unchanged, no addition needed`)
  if (choice.unavailable === 'review_model') return bi(`${basis} · 型号变化，需复核`, `${basis} · model change requires review`)
  if (choice.modelChange) {
    const { priorModel, receivedModel } = choice.modelChange
    const label = choice.basisLabel ? `${choice.basisLabel} · ` : ''
    if (choice.modelChange.mixedBasis) return label + bi(
      `保留原有各型号共 ${choice.basis} · 新增 ${receivedModel} × ${choice.appendQuantity}`,
      `Keep ${choice.basis} across existing models · add ${receivedModel} × ${choice.appendQuantity}`,
    )
    return label + bi(`保留 ${priorModel} × ${choice.basis} · 新增 ${receivedModel} × ${choice.appendQuantity}`,
      `Keep ${priorModel} × ${choice.basis} · add ${receivedModel} × ${choice.appendQuantity}`)
  }
  return choice.treatment === 'increment'
    ? bi(`${basis} · 新型号补差新增 ${choice.appendQuantity}，保留原型号`, `${basis} · add ${choice.appendQuantity} of the new model and retain the original model`)
    : bi(`${basis} · 补差新增 ${choice.appendQuantity}`, `${basis} · add ${choice.appendQuantity} to this demand`)
}

const trialNumber = ref<number | null>(null)
const trialRegion = ref<HTMLElement | null>(null)
let trialTrigger: HTMLElement | null = null
const trialReviews = computed(() => {
  const plan = proposal.value
  // Both reads must identify the same active sheet. A verified cell alone
  // cannot prove that the order is still active when the settings arrive.
  if (!plan || rulesBinding.value?.status !== 'active' || !preview.value || proposalPageGuard(plan, holdsMoved.value)) return []
  return plan.records.map(assessQuantityTrial)
})
const trial = computed(() => {
  if (trialNumber.value === null) return null
  const index = trialNumber.value - 1
  const seed = trialReviews.value[index]?.seed
  if (!seed) return null
  const key = proposal.value?.records[index].key
  const caption = planRecordCaption(key, props.projectNo.trim())
  return { seed, record: caption ? [...caption.parents, caption.part].join(' / ') : stockPrepRefreshCellText(key) }
})
function resetTrial() {
  trialNumber.value = null
  trialTrigger = null
}
function closeTrial() {
  const trigger = trialTrigger
  resetTrial()
  void nextTick(() => trigger?.focus())
}
function toggleTrial(number: number, event: MouseEvent) {
  if (trialNumber.value === number) return closeTrial()
  trialTrigger = event.currentTarget as HTMLElement
  trialNumber.value = number
  void nextTick(() => trialRegion.value?.focus())
}
// A reread can replace a record with another at the same display index. Never reuse
// local assumptions after a read, a decision, or a change of the authoritative hold set.
watch([planBusy, proposal, preview, holdsMoved, () => props.api], resetTrial, { flush: 'sync' })

// Filtering is a reading aid only. The server accepts the entire proposal, never
// a subset. Keep the original indexes, discard stale trials and require a new ack.
watch([levelFilter, () => props.deferredOnly], () => {
  planAck.value = false
  resetTrial()
  resetDispatch()
}, { flush: 'sync' })
watch([proposal, preview, holdsMoved, () => deferredPlan.value.key, () => props.api], () => {
  levelFilter.value = 'all'
}, { flush: 'sync' })

const confirmOptions = computed(() => ({
  confirmProjectNo: planTypedNo.value.trim(),
  typedMatches: typedMatches(planTypedNo.value),
  acknowledged: planAck.value,
  candidateChoices: { ...candidateChoices },
  holdsPageFingerprint: props.holdsPageFingerprint,
  pilot: pilot.value,
}))
const confirmGap = computed(() => {
  if (filtered.value || props.deferredOnly) return 'filtered'
  const gap = changePlanConfirmGap(page.value, props.receipt, confirmOptions.value)
  if (gap !== null && gap !== 'ack' && gap !== 'typed') return gap
  if (!proposalComplete.value) return unreadPage.value === null || unreadPage.value === cursor.value ? 'invalid_slice' : 'plan_unread'
  if (foldedCount.value) return 'folded'
  return gap
})
const confirmBody = computed(() => confirmGap.value ? null : buildChangePlanConfirmBody(page.value, props.receipt, confirmOptions.value))

const confirmWhy = computed<string>(() => {
  switch (confirmGap.value) {
    case 'plan_unread': return bi('确认会处理整份变更计划。请先查看计划中还没打开的每一页。', 'Confirmation covers the whole plan. Open every remaining plan page first.')
    case 'invalid_slice': return bi('本次读取的明细与计划行数或分页不符，请重新读取变更计划。', 'The rows do not match the plan or its pages. Read the change plan again.')
    case 'filtered': return bi('当前只显示部分记录。请先显示全部，再核对并确认整份计划。', 'Some records are hidden. Show all and review the entire plan before confirming.')
    case 'folded': return bi('还有名称或版本变化未展开。请先展开全部字段并核对整份计划。', 'Some name or version changes are collapsed. Expand all fields and review the whole plan.')
    case 'blocked': return bi('原因见上。', 'See the reason above.')
    case 'no_fingerprint': return bi('这份变更计划还没有完整的记录,不能确认;请重新试算。', 'This change plan is not fully recorded yet, so it cannot be confirmed; preview again.')
    case 'holds_moved': return bi('待确认项在您打开页面之后变了,请重新读取。', 'The holds changed after you opened the page; read them again.')
    case 'pages_unread': return bi('先把这份计划涉及的每一项都打开看完(见上面的进度)。', 'Open every item of this plan in full first (see the progress above).')
    case 'not_pilot': return bi('本项目不是试点,不能在这里确认沿用。', 'This project is not a pilot, so a relationship cannot be confirmed here.')
    case 'candidate': return bi('其中一项的沿用候选缺少记录,不能确认;请重新读取。', 'A relationship candidate lacks its record, so it cannot be confirmed; read again.')
    case 'history_ack': return bi('先勾选「我知道这份需求的历史无法查证」。', 'Tick “I understand this demand’s history cannot be verified” first.')
    case 'basis_note': return bi('依据说明只能是一行,不超过 2000 字。', 'A basis note is one line of at most 2000 characters.')
    case 'ack': return allDeferred.value
      ? bi('若要继续暂缓，保持未勾选即可。', 'Leave this unchecked to keep the items deferred.')
      : bi('先勾选上面的确认说明。', 'Tick the statement above first.')
    case 'typed': return bi('输入本项目的项目号后才能确认。', 'Type this project’s number to confirm.')
    default: return bi('现在不能确认。', 'It cannot be confirmed right now.')
  }
})

const reviewBlock = computed<StockPrepChangeReviewBlock>(() => stockPrepChangeReviewBlock(page.value, { openHolds: props.holds.length }))
const reviewOptions = computed(() => ({
  confirmProjectNo: reviewTypedNo.value.trim(),
  typedMatches: typedMatches(reviewTypedNo.value),
  conclusion: conclusion.value,
  notes: notes.value,
  block: reviewBlock.value,
}))
const reviewGap = computed(() => changeReviewGap(page.value, props.receipt, reviewOptions.value))
const reviewBody = computed(() => props.deferredOnly ? null : buildChangeReviewBody(page.value, props.receipt, reviewOptions.value))

function blockWords(block: StockPrepChangeReviewBlock): string {
  if (block === 'hold_open') return bi('还有待确认项,复核要等它们处理完。', 'Holds are still open; the review waits for them.')
  if (block === 'change_plan_pending') return bi('还有一份已确认的变更计划，请先核对执行结果。', 'Check the execution result of the other confirmed plan before review.')
  if (block === 'recovery') return bi('上次写入没有正常结束,在等恢复;恢复之前不能复核。', 'The last write did not finish cleanly and awaits recovery; no review until then.')
  if (block === 'executing') return bi('本项目正在写入,写入结束后才能复核。', 'This project is being written; the review waits until the write ends.')
  return ''
}

const reviewWhy = computed<string>(() => {
  switch (reviewGap.value) {
    case 'content_moved': return bi('当前表值与登记值尚未核对一致。', 'The current sheet values have not been verified against the registered values.')
    case 'pages_unread': return bi('先把当前差异的每一页都打开看过。', 'Open every page of the current difference first.')
    case 'blocked': return blockWords(reviewBlock.value)
    case 'conclusion': return bi('先选一个复核结论。', 'Choose a review conclusion first.')
    case 'notes': {
      const problem = stockPrepReviewNotesProblem(notes.value, conclusion.value)
      if (problem === 'required') return bi('选了「已处理(附说明)」就要写说明。', '“Handled (with notes)” needs the notes.')
      if (problem === 'control_character') return bi('说明只能是一行(不能换行或含控制字符)。', 'The notes must be one line (no line break or control character).')
      return bi('说明不能超过 2000 字。', 'The notes must be at most 2000 characters.')
    }
    case 'typed': return bi('输入本项目的项目号后才能完成复核。', 'Type this project’s number to complete the review.')
    default: return bi('现在不能复核。', 'It cannot be reviewed right now.')
  }
})

const writtenPagesText = computed<string>(() => {
  const written = writtenPlan.value
  if (!written) return ''
  const progress = receiptProgressFor(props.receipt, written.id)
  if (!progress) return bi(`当前差异共 ${written.recordPage.count} 页`, `${written.recordPage.count} page(s) of current difference`)
  return bi(`已看 ${progress.served} / ${progress.count} 页`, `Read ${progress.served} / ${progress.count} page(s)`)
})

// ── words ────────────────────────────────────────────────────────────────────────────────────────

function words(entry: StockPrepPlainText | null): string | null {
  return entry ? bi(entry.zh, entry.en) : null
}

function wordsOr(text: string | null, fallback: string): string {
  return text ?? fallback
}

function blockedWords(token: string | null): string | null {
  return words(stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_CHANGE_PLAN_BLOCKED_PLAIN, token))
}

function conclusionWords(token: string): StockPrepPlainText {
  return STOCK_PREP_REFRESH_REVIEW_CONCLUSION_PLAIN[token] ?? { zh: token, en: token }
}

function fillN(text: string, n: number): string {
  return text.replace('{n}', String(Number.isInteger(n) ? n : 0))
}

/** A field id in words; an id outside the map (a customer pack column) reads 「其他列」 with the id apart. */
function fieldLabel(fieldId: string): { text: string; id: string | null } {
  const entry = stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_FIELD_PLAIN, fieldId)
  return entry ? { text: bi(entry.zh, entry.en), id: null } : { text: bi(STOCK_PREP_REFRESH_FIELD_OTHER.zh, STOCK_PREP_REFRESH_FIELD_OTHER.en), id: fieldId }
}

function humanText(present: Record<string, unknown> | null | undefined): string {
  if (!present || typeof present !== 'object') return '—'
  const labels = Object.entries(present).filter(([, value]) => value === true).map(([fieldId]) => fieldLabel(fieldId).text)
  if (labels.length === 0) return '—'
  return `${labels.join(bi('、', ', '))}${bi(`(${STOCK_PREP_REFRESH_BEFORE_CHANGE_NOTE.zh})`, ` (${STOCK_PREP_REFRESH_BEFORE_CHANGE_NOTE.en})`)}`
}

function positionText(record: { root?: unknown; inContinuation?: unknown }): string {
  const parts: string[] = []
  if (record.root === true) parts.push(bi(`根件(${rootNote.zh})`, `root (${rootNote.en})`))
  if (record.inContinuation) parts.push(bi('沿用关系里的旧行', 'an old row in a relationship'))
  return parts.length > 0 ? parts.join(bi(';', '; ')) : '—'
}

const assessments = computed(() => {
  const plan = proposal.value
  if (!plan) return []
  const guard = proposalPageGuard(plan, holdsMoved.value)
  return plan.records.map(record => assessProposalRecord(record, guard))
})
const dispositionRows = computed(() => assessments.value.map(item => item.row))
function guardLabel(guard: ProposalGuard) {
  switch (guard) {
    case 'blocked': return bi('计划待核实', 'Plan not verified')
    case 'relationship': return bi('需核对需求归属', 'Check demand assignment')
    case 'missingRecord': return bi('原记录未核实', 'Original record not verified')
    case 'unverifiedSource': return bi('请核对原行和人工填写情况', 'Check the original row and any operator entries')
    case 'unverifiedStatus': return bi('备料状态未核实', 'Preparation status not verified')
    case 'human': return bi('已有人工填写', 'Human entries present')
    case 'humanOwned': return bi('人工维护字段', 'Operator-managed field')
    case 'unknown': return bi('含未识别字段', 'Unrecognized field')
    case 'incomplete': return bi('前后值需核实', 'Verify both values')
    case 'missingFields': return bi('字段明细缺失', 'Missing field details')
  }
}
function levelWords(level: DispositionLevel | 'manual' | null) {
  return !level || level === 'manual' ? bi('人工核对', 'Review manually')
    : level === 'log' ? bi('仅记录', 'Log only')
    : level === 'warn' ? bi('提示变化', 'Flag change')
    : bi('必须确认', 'Must confirm')
}
const suggestions = computed(() => assessments.value.map(({ row, guard }) => {
  const level = preview.value ? evaluateDisposition(row, preview.value).level : null
  const suggestion = levelWords(level)
  const reason = guard ? guardLabel(guard)
    : row.changeTypes.includes('quantity_changed') ? bi('涉及数量变化', 'Quantity changed')
    : row.changeTypes.includes('component_code_changed') ? bi('涉及零件号变化', 'Part number changed')
    : row.changeTypes.length > 1 ? bi('多字段取最严格级别', 'Strictest field applies') : ''
  return { level, suggestion, reason }
}))
const visibleCount = computed(() => suggestions.value.filter(item => item.level === levelFilter.value).length)

// Only the private comparison may show field details. Keep the original
// record order and use page-local ordinals, never keys from another order.
const expandedFields = ref(new Set<number>())
const fieldGroups = computed(() => {
  const plan = proposal.value
  if (!plan) return []
  const guard = proposalPageGuard(plan, holdsMoved.value)
  const current = props.api.materialRules && rulesBinding.value?.status === 'active' ? preview.value : null
  // A page receipt does not record which fields were expanded. Never collapse
  // across pages or while the user is filtering the material list.
  const complete = plan.recordPage.count === 1 && proposalComplete.value && !filtered.value && !props.deferredOnly
  return plan.records.map((record, index) => {
    const fieldLevels = proposalFieldLevels(record, guard, current)
    const compound = fieldLevels.size > 1 && !!props.api.materialRules
    const many = compound && fieldLevels.size >= 3
    const canFold = many && complete && suggestions.value[index]?.level === 'must'
    const primary: string[] = []
    const secondary: string[] = []
    for (const [key, level] of fieldLevels) {
      if (canFold && (key === 'componentName' || key === 'sourceVersion') && (level === 'warn' || level === 'log')) secondary.push(key)
      else primary.push(key)
    }
    if (many) {
      const priority = (key: string) => key === 'totalQuantity' ? 0 : key === 'rawQuantity' ? 1 : 2
      primary.sort((a, b) => priority(a) - priority(b))
    }
    return { primary, secondary, compound, fieldLevels, number: index + 1 }
  })
})
const fieldCount = computed(() => fieldGroups.value.reduce((sum, group) => sum + group.fieldLevels.size, 0))
const secondaryCount = computed(() => fieldGroups.value.reduce((sum, group) => sum + group.secondary.length, 0))
const foldedCount = computed(() => fieldGroups.value.reduce((sum, group) =>
  sum + (expandedFields.value.has(group.number) ? 0 : group.secondary.length), 0))

function toggleFields(number: number) {
  if (busy.value || props.queueBusy) return
  if (expandedFields.value.has(number)) expandedFields.value.delete(number)
  else expandedFields.value.add(number)
}
function setAllFields(open: boolean) {
  if (busy.value || props.queueBusy) return
  expandedFields.value = new Set(open ? fieldGroups.value.filter(group => group.secondary.length).map(group => group.number) : [])
}
watch([proposal, preview, holdsMoved, () => props.api, () => props.deferredOnly], () => {
  expandedFields.value.clear()
}, { flush: 'sync' })
watch(foldedCount, count => {
  if (count) planAck.value = false
}, { flush: 'sync' })

interface ProposalRow {
  key: string; secondary?: string; fieldLevel?: DispositionLevel | 'manual'
  record: string; position: string; field: string; fieldId: string | null; before: string; after: string
  human: string; number: number; span: number; level: string | null; suggestion: string; reason: string; delta: string | null
  hold?: StockPrepRefreshHold
  requiresJointReview?: boolean
  showOriginalRowDelta?: boolean
  dispatch?: {
    holdId: string
    reductionOnly: boolean
    canAppend: boolean
    quantityCovered: boolean
    specificationReview: boolean
    multipleQuantityBases: ReturnType<typeof multipleQuantityBasesFor>
    reductions: ReturnType<typeof reductionReviewsFor>
  }
  spacingChanged?: boolean
}

// Only one-to-one links can take the place of the repeated content cards.
// Keep structural holds, partial pages and stale comparisons in the full queue.
const linkedHolds = computed(() => {
  if (displayState.value !== 'ready' || !proposalComplete.value || !holdsProgress.value.complete || !props.api.materialRules) return null
  const links = linkedPlanHolds(proposal.value, props.holds, props.holdsPageFingerprint, props.hasMoreHolds)
  return links.size && links.size === props.holds.length ? links : null
})
watch(() => !!linkedHolds.value, ready => emit('inline-ready', ready), { immediate: true })
const compactComparison = computed(() => !!linkedHolds.value && !confirmedPlan.value && !writtenPlan.value)

// These are display hints only. The original before/after values and evidence
// remain unchanged, including spaces that HTML would collapse.
function spacingChanged(before: unknown, after: unknown): boolean {
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) return false
  const visible = (value: string) => value.replace(/[\u200b\u2060\ufeff]/gu, '').replace(/\s+/gu, ' ').trim()
  return visible(before) === visible(after)
}

const proposalRows = computed<ProposalRow[]>(() => {
  const rows: ProposalRow[] = []
  for (const [index, record] of (proposal.value?.records ?? []).entries()) {
    const advice = suggestions.value[index]
    if (filtered.value && advice.level !== levelFilter.value) continue
    const human = humanText(record.humanColumnsPresent)
    const group = fieldGroups.value[index]
    const expanded = expandedFields.value.has(group.number)
    const fieldKeys = expanded ? [...group.primary, ...group.secondary] : group.primary
    const requiresJointReview = typeof record.recordId === 'string' && dispatchAdvice.value.linkedRecords.has(record.recordId)
    const offer = typeof record.recordId === 'string' ? dispatchOffers.value.get(record.recordId) : undefined
    const dispatch = offer && {
      holdId: offer.holdId, reductionOnly: offer.reductionOnly, canAppend: offer.choices.some(choice => choice.mode === 'independent' || !choice.unavailable), quantityCovered: dispatchQuantityCovered(offer),
      specificationReview: equalDemandWithChangedSpecification(offer, record),
      multipleQuantityBases: multipleQuantityBasesFor(offer, record),
      reductions: reductionReviewsFor(offer.choices),
    }
    const showSpecification = dispatch?.specificationReview || !!dispatch?.multipleQuantityBases.length
    const keys = showSpecification
      ? ['componentSpec', ...fieldKeys.filter(key => key !== 'componentSpec')]
      : fieldKeys
    if (!keys.length) {
      rows.push({
        key: '',
        record: stockPrepRefreshCellText(record.key), position: positionText(record),
        field: guardLabel('missingFields'), fieldId: null, before: '—', after: '—',
        human, number: index + 1, span: 1, ...advice, delta: null, dispatch, requiresJointReview,
      })
    }
    const names = group.secondary.filter(key => !showSpecification || key !== 'componentSpec')
      .map(key => fieldLabel(key).text).join(bi('、', ', '))
    const secondary = !names ? undefined : expanded ? bi('收起' + names, 'Collapse ' + names) : bi('展开' + names, 'Expand ' + names)
    for (const [entryIndex, fieldId] of keys.entries()) {
      const cell = record.fields?.[fieldId]
      const pair = cell && typeof cell === 'object' ? cell as { before?: unknown; after?: unknown } : {}
      const label = fieldLabel(fieldId)
      const delta = totalQuantityDelta(fieldId, pair.before, pair.after)
      // The column still compares this record's values. A verified demand can
      // cover more than this record, so its basis need not match this row's before value.
      const differsFromDemandBasis = delta !== null && offer && offer.sourceQuantity === pair.after
        && (dispatch?.quantityCovered || showSpecification || offer.choices.some(choice => choice.mode === 'supplement'
          && !choice.unavailable && choice.basis !== pair.before))
      rows.push({
        record: stockPrepRefreshCellText(record.key), position: positionText(record), field: label.text, fieldId: label.id,
        before: stockPrepRefreshCellText(pair.before), after: stockPrepRefreshCellText(pair.after), human,
        key: fieldId, number: group.number, span: entryIndex === 0 ? keys.length : 0, ...advice, secondary,
        fieldLevel: group.compound ? group.fieldLevels.get(fieldId) ?? 'manual' : undefined,
        hold: entryIndex === 0 && typeof record.recordId === 'string' ? linkedHolds.value?.get(record.recordId) : undefined,
        requiresJointReview: entryIndex === 0 && requiresJointReview,
        dispatch: entryIndex === 0 ? dispatch : undefined,
        delta,
        showOriginalRowDelta: Boolean(dispatch?.reductions.length || differsFromDemandBasis),
        spacingChanged: spacingChanged(pair.before, pair.after),
      })
    }
  }
  return rows
})

// Recommendations explain an available choice. They cannot select it, expand the
// server's permitted operations or substitute a row delta for a verified demand.
const actionHints = computed(() => {
  const hints = new Map<number, string>()
  const plan = preview.value
  if (!plan || !receiptRules.value || !proposalComplete.value || holdsMoved.value || dispatchProblem.value
    || props.deferredOnly || props.queueStatus !== 'pending_confirmation') return hints
  const actions = { ...suggestedActions(plan.preset), ...plan.actions }
  const localeIndex = locale.value === 'zh-CN' ? 0 : 1
  for (const row of proposalRows.value) {
    if (!row.span || !row.hold || row.hold.previouslyKept || row.hold.reviewAfterDeferral || row.requiresJointReview
      || row.dispatch?.quantityCovered || row.dispatch?.multipleQuantityBases.length || row.dispatch?.specificationReview
      || row.dispatch?.reductionOnly || row.dispatch?.reductions.length || row.spacingChanged) continue
    const assessment = assessments.value[row.number - 1]
    if (!assessment || assessment.guard || assessment.row.changeTypes.length !== 1) continue
    const record = proposal.value?.records[row.number - 1]
    if (!record || typeof record.recordId !== 'string' || !record.recordId) continue
    const type = assessment.row.changeTypes[0]
    const seed = type === 'quantity_changed' ? assessQuantityTrial(record)?.seed : null
    const action = seed ? (seed.after > seed.before ? actions.quantity_increase : actions.quantity_decrease)
      : type === 'spec_changed' || type === 'material_changed' ? actions[type] : null
    if (!action) continue
    const text = choiceNames[action][localeIndex]
    const offer = dispatchOffers.value.get(record.recordId)
    if (offer && offer.choices.filter(choice => choice.mode === 'supplement').length > 1) continue
    if (action === 'choose') hints.set(row.number, text)
    else if (action === 'update' && canPreviewOriginal(row)) hints.set(row.number, text)
    else if (offer && offer.holdId === row.hold.id && (!seed || (seed.after > seed.before && seed.after === offer.sourceQuantity))) {
      const choice = offer.choices.find(item => item.mode === action)
      if (!choice || (choice.mode === 'supplement' && (!seed || choice.unavailable || choice.basis !== seed.before
        || choice.appendQuantity !== seed.after - seed.before))) continue
      hints.set(row.number, text + ' +' + choice.appendQuantity)
    }
  }
  return hints
})

// Project the current page only. A PLM difference is never proof of an executable reduction.
const originalPreview = ref<number | null>(null)
watch([proposal, planBusy, holdsMoved, dispatchHoldId, levelFilter, dispositionReviewRequired, () => props.generation,
  () => props.deferredOnly, () => deferredPlan.value.key], () => { originalPreview.value = null }, { flush: 'sync' })

function canPreviewOriginal(row: ProposalRow): boolean {
  const record = proposal.value?.records[row.number - 1]
  const gap = confirmGap.value
  if (!record?.fields || !row.hold || row.hold.reviewAfterDeferral || props.queueStatus !== 'pending_confirmation'
    || page.value?.refresh?.readable !== true || page.value.refresh.status !== 'pending_confirmation'
    || rulesBinding.value?.status !== 'active' || dispatchProblem.value
    || (gap !== null && gap !== 'ack' && gap !== 'typed')
    || !proposalComplete.value || holdsMoved.value || proposal.value?.blocked !== null
    || assessments.value[row.number - 1]?.guard !== null || row.requiresJointReview || row.hold?.previouslyKept
    || row.dispatch?.reductionOnly || row.dispatch?.reductions.length || row.dispatch?.specificationReview
    || row.dispatch?.quantityCovered || row.dispatch?.multipleQuantityBases.length) return false
  return Object.entries(record.fields).every(([key, change]) => {
    if (!change || typeof change !== 'object' || !('before' in change) || !('after' in change)
      || ('reviewOnly' in change && change.reviewOnly === true)) return false
    if (key === 'totalQuantity' || key === 'rawQuantity') {
      return typeof change.before === 'number' && typeof change.after === 'number' && change.after >= change.before
    }
    // A sole verified specification change follows the whole-plan preview path.
    if (key === 'componentSpec') return proposalRows.value.length === 1 && !row.spacingChanged
      && row.hold?.previouslyKept === false && !dispatchOffers.value.size
      && errorReason.value !== STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON
    return key === 'componentName' || key === 'sourceVersion'
  })
}
function inspectOriginal(number: number) {
  if (busy.value || props.queueBusy) return
  if (dispatchHoldId.value) resetDispatch()
  originalPreview.value = originalPreview.value === number ? null : number
}

const sheetPreview = computed<SheetPreviewRow[]>(() => {
  if (displayState.value !== 'ready' || holdsMoved.value || props.deferredOnly || staleDispatchRead.value) return []
  const groups = new Map<number, ProposalRow[]>()
  for (const row of proposalRows.value) {
    const group = groups.get(row.number)
    if (group) group.push(row)
    else groups.set(row.number, [row])
  }
  const candidate = !dispatchCovered.value && selectedDispatchChoice.value
  const append = candidate && (candidate.mode === 'independent' || !candidate.unavailable) ? candidate : null
  const preflight = reductionVerified.value && reductionBody.value
    ? reductionReviews.value.find(review => review.id === reductionChoice.value)?.preflight : null
  const visibleIds = new Set([...groups.keys()].map(number => proposal.value?.records[number - 1]?.recordId))
  const projected: SheetPreviewRow[] = []
  for (const [number, fields] of groups) {
    const row = fields[0]
    const quantity = fields.find(field => field.key === 'totalQuantity')
    const selected = !!row.dispatch && row.dispatch.holdId === dispatchHoldId.value
    const details = (after: boolean) => fields
      .filter(field => ['componentSpec', 'material', 'rawQuantity', 'componentName', 'sourceVersion'].includes(field.key))
      .map(field => field.field + ' · ' + (after ? field.after : field.before))
    const base: SheetPreviewRow = {
      number, key: String(number), material: row.record, details: details(false), before: quantity?.before ?? '—',
      label: bi('待确认', 'Pending'), quantity: quantity?.before ?? '—',
      note: bi('保留原记录', 'Keep original record'), tone: 'base',
    }
    const recordId = proposal.value?.records[number - 1]?.recordId
    const allocations = preflight?.rows.flatMap((entry, index) =>
      entry.recordId === recordId || (selected && !visibleIds.has(entry.recordId)) ? [{ entry, index }] : [])
    if (allocations?.length) {
      for (const { entry, index } of allocations) {
        projected.push({ ...base, key: number + '-reduce-' + index, before: String(entry.quantity),
          material: entry.recordId === recordId ? row.record : bi('关联备料记录', 'Related preparation record'),
          details: [entry.model], label: bi('减量预检', 'Reduction preflight'),
          quantity: String(entry.quantity - Number(reductionAmounts.value[index])),
          note: bi('预检已通过，仍需单独确认扣减', 'Preflight passed. Applying the reduction requires separate confirmation.'), tone: 'review' })
      }
      continue
    }
    if (selected && append) {
      projected.push({ ...base, label: bi('保留原行', 'Keep original') },
        { ...base, key: number + '-append', before: '—',
          details: append.mode === 'supplement' && append.modelChange ? [append.modelChange.receivedModel] : [],
          label: bi('新增行', 'Add row'), quantity: String(append.appendQuantity),
          note: append.mode === 'independent' ? bi('另建独立需求', 'Separate demand') : bi('按所选基准补差', 'Supplement to the selected baseline'), tone: 'append' })
      continue
    }
    if (row.hold?.previouslyKept) {
      base.tone = 'defer'
      base.label = bi('暂缓', 'Deferred')
      base.note = planAck.value && !dispatchHoldId.value
        ? bi('整份计划确认时包含本项', 'Included when confirming the whole plan')
        : bi('已暂缓，原行未改', 'Deferred. Original row unchanged.')
    } else if (append && row.hold && row.hold.id !== dispatchHoldId.value) {
      base.tone = 'defer'
      base.label = bi('预计暂缓', 'Proposed deferral')
      base.note = bi('下发所选行后，本项继续暂缓', 'This item stays deferred when the selected row is dispatched')
    } else if (!dispatchHoldId.value && (originalPreview.value === number || planAck.value) && canPreviewOriginal(row)) {
      base.tone = 'update'
      base.label = bi('改原行', 'Update original')
      base.quantity = quantity?.after ?? '—'
      base.details = details(true)
      base.note = bi('整份计划确认并执行后更新', 'Updated after the full plan is confirmed and executed')
    } else if (assessments.value[number - 1]?.guard || row.requiresJointReview || row.dispatch?.specificationReview
      || row.dispatch?.multipleQuantityBases.length || row.dispatch?.reductionOnly || row.dispatch?.reductions.length
      || quantity?.delta?.startsWith('-')) {
      base.tone = 'review'
      base.label = bi('待人工核对', 'Review required')
      base.note = bi('保留原行，待核对后处理', 'Keep original pending review')
    }
    projected.push(base)
  }
  return projected
})
const projectionSummary = computed(() => {
  const summaries = new Map<number, string>()
  for (const row of sheetPreview.value) {
    const quantities = row.tone === 'append' ? ' +' + row.quantity
      : row.tone === 'update' && row.before !== row.quantity ? ' · ' + row.before + ' → ' + row.quantity : ''
    summaries.set(row.number, row.label + quantities)
  }
  return summaries
})

// Only a complete one-to-one comparison has an actual inline deferral action.
// Never infer a dispatch basis or replace a stronger warning from another state.
const manualReviewHint = computed(() => {
  if (errorCode.value === 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED' && errorReason.value === STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON) return ''
  if (!compactComparison.value || filtered.value || props.deferredOnly || foldedCount.value
    || rulesBinding.value?.status !== 'active' || dispatchOffers.value.size || dispatchProblem.value
    || deferredPlan.value.count) return ''
  const rows = proposalRows.value
  if (rows.some(row => row.delta?.startsWith('-'))) {
    return bi('减量前，请核对各型号的已完成量和可减量。', 'Before reducing a quantity, check what is complete and how much can be reduced for each model.')
  }
  if (rows.some(row => row.key === 'componentSpec')) {
    const [row] = rows
    const gap = confirmGap.value
    const refresh = page.value?.refresh
    // The compact comparison already matches the exact before/after fields against the hold.
    if (rows.length === 1 && assessments.value[0]?.guard === null && !row.spacingChanged && !row.requiresJointReview
      && row.hold?.previouslyKept === false && row.hold.reviewAfterDeferral !== true
      && props.queueStatus === 'pending_confirmation' && refresh?.readable === true && refresh.status === 'pending_confirmation'
      && (gap === null || gap === 'ack' || gap === 'typed')) {
      return bi(
        '本计划只涉及这行的规格，数量不变。确认后请到项目备料页重新试算，试算通过后再写入和复核。',
        'This plan changes only the specification for this row. The quantity stays the same. After confirming, run a new preview on the project preparation page. If it passes, continue to write and review the change.',
      )
    }
    return bi('规格有变化，请核对哪些数量保留原型号、哪些使用新型号。', 'Check which quantities keep the original model and which use the new model.')
  }
  if (rows.some(row => row.delta?.startsWith('+'))) {
    return bi('数量增加，请核对是补足原需求还是另有独立需求。', 'Check whether the increase supplements the original demand or belongs to a separate demand.')
  }
  return bi('请对照“原来”和“改为”核对字段差异。', 'Compare the Before and After columns to review field changes.')
})

interface PlanRow { record: string; field: string; fieldId: string | null; baseline: string; before: string; after: string; current: string; reviewOnly: boolean; root: boolean; human: string }

function planRows(plan: StockPrepChangePlanView | null): PlanRow[] {
  const rows: PlanRow[] = []
  for (const record of plan?.records ?? []) {
    const human = humanText(record.humanColumnsPresent)
    for (const [fieldId, cell] of Object.entries(record.fields ?? {})) {
      const label = fieldLabel(fieldId)
      rows.push({
        record: stockPrepRefreshCellText(record.key),
        field: label.text,
        fieldId: label.id,
        baseline: stockPrepRefreshCellText(cell?.baseline),
        before: stockPrepRefreshCellText(cell?.before),
        after: stockPrepRefreshCellText(cell?.after),
        current: stockPrepRefreshCellText(cell?.current),
        reviewOnly: cell?.reviewOnly === true,
        root: record.root === true,
        human,
      })
    }
  }
  return rows
}

const confirmedRows = computed(() => planRows(confirmedPlan.value))
const writtenRows = computed(() => planRows(writtenPlan.value))

// ── decisions ────────────────────────────────────────────────────────────────────────────────────

async function decide(
  decision: 'confirm' | 'review' | 'dispatch' | 'preflight' | 'reduce',
  work: () => Promise<void>, pendingCheck?: PendingReductionCheck,
): Promise<boolean> {
  const started = ticket
  planBusy.value = true
  emit('confirming', true)
  errorCode.value = null
  errorReason.value = null
  try {
    await work()
    return ticket === started && drafts.current()
  } catch (error) {
    if (ticket !== started || !drafts.current()) return false
    const refusal = refreshReadRefusal(error)
    if (refusal) {
      withdrawPlan(refusal, decision === 'preflight' || decision === 'reduce' ? undefined : decision)
      return false
    }
    if ((decision === 'preflight' || decision === 'reduce') && error instanceof StockPreparationConfirmApiError
      && error.status === 409 && error.code === 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED'
      && error.reason === 'independent_reduction' && error.partial === false) {
      resetDispatch()
      emit('reread', 'independent-reduction')
      return false
    }
    if (decision === 'reduce') {
      // A stale plan or rejected request with an explicit no-write outcome
      // cannot produce a receipt. A transport failure or ambiguous reply can.
      const refused = error instanceof StockPreparationConfirmApiError && error.partial === false
        && ((error.status === 409 && ['STOCK_PREP_CHANGE_PLAN_STALE', 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
          'STOCK_PREP_REFRESH_DECISION_STALE', STOCK_PREP_PROJECT_WRITE_LOCKED_CODE].includes(error.code))
          || (error.status === 400 && error.code === 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'))
      if (!refused && pendingCheck) props.retainReductionCheck?.(pendingCheck)
      resetDispatch()
      emit('reread', refused ? 'reduction-refused' : 'reduction-unverified')
      return false
    }
    if (decision === 'preflight') {
      reductionNeedsRefresh.value = true
      resetDispatch()
      return false
    }
    if (decision === 'dispatch') {
      resetDispatch()
      const dispatchRefusal = error instanceof StockPreparationConfirmApiError ? error : null
      if (dispatchRefusal?.status === 409) {
        if (dispatchRefusal.code === STOCK_PREP_PROJECT_WRITE_LOCKED_CODE) dispatchError.value = 'busy'
        else dispatchError.value = dispatchRefusal.reason === 'dependent_holds' ? 'linked' : 'stale'
      } else {
        dispatchError.value = dispatchRefusal?.status === 404 || dispatchRefusal?.status === 501 ? 'unavailable' : 'unverified'
      }
      if (dispatchError.value === 'stale' && dispatchRefusal?.status === 409 && dispatchRefusal.code === 'STOCK_PREP_CHANGE_PLAN_STALE') {
        staleDispatchRead.value = true
        emit('reread', 'dispatch-stale')
      } else {
        emit('reread', dispatchError.value === 'unverified' ? 'dispatch-unverified' : dispatchError.value !== 'busy')
      }
      return false
    }
    if (error instanceof StockPreparationConfirmApiError && error.status === 409 && [
      'STOCK_PREP_REFRESH_DECISION_STALE', 'STOCK_PREPARATION_PROJECT_ABSENT', 'STOCK_PREPARATION_PROJECT_ARCHIVED',
    ].includes(error.code)) {
      withdrawPlan({ status: error.status, code: error.code }, decision)
      return false
    }
    if (rulesAccessLost(error, 'decision')) drafts.revoke()
    recordError(error, decision === 'confirm')
    // The picture moved on (a newer computation, a replaced plan): the parent re-reads the holds page 1 (same
    // receipt) and bumps `generation`, which re-reads this plan. The refusal's words stay on this section.
    if (stockPrepChangePlanNeedsReread(errorCode.value, errorReason.value)) emit('reread')
    return false
  } finally {
    // A late response from the previous project must not unlock a new decision.
    if (ticket === started) {
      planBusy.value = false
      emit('confirming', false)
    }
  }
}

async function confirmPlan(): Promise<void> {
  const body = confirmBody.value
  const projectNo = props.projectNo.trim()
  if (!body || !projectNo || busy.value || props.queueBusy || !drafts.current()) return
  if (drafts.dirty.value && !window.confirm(bi(
    '本单的处置方案还未保存。确认变更计划后将关闭本次编辑，不会保存方案。仍要确认计划吗？',
    'Confirming the change plan closes this editor without saving your order settings. Continue?',
  ))) return
  if (!drafts.current()) return
  const ok = await decide('confirm', async () => {
    await props.api.confirmChangePlan(projectNo, body)
  })
  if (ok) {
    // A failed holds reload must not capture the draft the operator just discarded.
    drafts.revoke()
    livePreview.value = null
    // C11: nothing of the confirm carries over to the review — the review's typed field and conclusion start empty.
    clearChoices()
    emit('decided', 'plan_confirmed')
  }
}

async function preflightReduction(): Promise<void> {
  const body = reductionBody.value
  const preflight = props.api.preflightSelectedReduction
  if (!body || !preflight || reductionVerified.value || busy.value || props.queueBusy || !drafts.current()) return
  let operation = ''
  const ok = await decide('preflight', async () => {
    const result = await preflight(props.projectNo.trim(), body)
    if (reductionBody.value === body && !reductionPreflightVerified(result, body)) throw new Error('Unverified reduction preflight')
    if (props.api.applySelectedReduction && (result as { applyEnabled?: unknown })?.applyEnabled === true) operation = randomUuid()
  })
  if (ok && reductionBody.value === body) {
    reductionVerified.value = true
    reductionOperation.value = operation
  }
}

async function applyReduction(): Promise<void> {
  const checked = reductionBody.value
  const apply = props.api.applySelectedReduction
  const operationId = reductionOperation.value
  const preview = reductionReviews.value.find(review => review.id === reductionChoice.value)?.preflight
  if (!checked || !preview || !apply || !operationId || !reductionVerified.value || !reductionConfirmed.value
    || busy.value || props.queueBusy || !drafts.current()) return
  if (drafts.dirty.value && !window.confirm(bi('处置方案尚未保存，扣减后会关闭编辑。是否继续？',
    'The disposition draft is unsaved. Applying the reduction closes the editor. Continue?'))) return
  const body = { ...checked, operationId, confirmReduction: true as const }
  const projectNo = props.projectNo.trim()
  const check = prepareReductionCheck(props.api.recoverSelectedReduction, projectNo, body, preview)
  const ok = await decide('reduce', async () => {
    const result = await apply(projectNo, body)
    if (!reductionReceiptVerified(result, body, preview)) throw new Error('Unverified reduction receipt')
  }, check)
  if (ok) {
    clearChoices()
    emit('reduced', body.disposition.allocations.reduce((sum, row) => sum + row.reduceBy, 0), body.deferredHoldIds.length)
  }
}

async function dispatchSelected(): Promise<void> {
  const body = dispatchBody.value
  const dispatch = props.api.dispatchSelectedChangePlan
  const choice = selectedDispatchChoice.value
  const binding = rulesBinding.value
  const projectNo = props.projectNo.trim()
  if (!body || !dispatch || !choice || !projectNo || busy.value || props.queueBusy || !drafts.current()) return
  if (drafts.dirty.value && !window.confirm(bi(
    '处置方案尚未保存。下发将关闭方案编辑。是否继续下发本行？',
    'The disposition draft is unsaved. Dispatch will close the editor. Dispatch this row?',
  ))) return
  let outcome: StockPrepSelectedDispatchOutcome | null = null
  const ok = await decide('dispatch', async () => {
    outcome = selectedDispatchReceiptOutcome(await dispatch(projectNo, body), body)
    if (!outcome || outcome.quantity !== choice.appendQuantity) throw new Error('Unverified dispatch receipt')
  })
  if (ok && outcome) {
    drafts.revoke()
    livePreview.value = null
    clearChoices()
    emit('dispatched', outcome, binding?.status === 'active' ? binding : null)
  }
}

async function completeReview(): Promise<void> {
  const body = reviewBody.value
  const projectNo = props.projectNo.trim()
  if (!body || !projectNo || busy.value || props.queueBusy || !drafts.current()) return
  const ok = await decide('review', async () => {
    await props.api.completeChangeReview(projectNo, body)
  })
  if (ok) {
    clearChoices()
    emit('decided', 'reviewed')
  }
}

function copyError(): void {
  void copyTextToClipboard(stockPrepErrorCopyText(errorCode.value, locale.value === 'zh-CN'))
}

/** For the parent's per-hold pointer (values-free boolean): is section (a) on the page right now? */
const proposalShown = computed<boolean>(() => displayState.value === 'ready' && Boolean(proposal.value && proposal.value.holdIds.length > 0))
watch(proposalShown, (shown) => emit('proposal-shown', shown), { immediate: true })

// A different project: drop every value of the previous one BEFORE reading the new one.
watch([() => props.projectNo, () => props.api], (_current, previous) => {
  if (previous.length) drafts.clear()
  ticket += 1
  clearValues()
  errorCode.value = null
  errorReason.value = null
  state.value = 'loading'
  void read(0)
}, { immediate: true })

// The parent re-read its holds: read the plan again (page 1) and drop the local choices; a refusal's words stay.
watch(() => props.generation, () => {
  clearChoices()
  void read(0)
})

onBeforeUnmount(() => {
  emit('inline-ready', false)
  ticket += 1
  clearValues()
})
</script>

<style scoped>
.sp-plan {
  --ms-border-1: var(--ms-border-light, #e3e9f1);
  box-sizing: border-box;
  background: var(--ms-bg-card);
}
.sp-plan__status {
  align-self: center; border-radius: 5px; padding: 2px 7px; font-size: 12px; font-weight: 550;
  color: var(--ms-text-1); background: color-mix(in srgb, #db8e27 19%, var(--ms-bg-card));
}
.sp-plan > .sp-plan__head > .sp-plan__button {
  color: var(--sp-accent, var(--ms-color-primary)); border: 1px solid var(--ms-border-1);
  border-radius: 5px; background: var(--ms-bg-card); padding: 5px 10px;
}
.sp-plan > .sp-plan__head { justify-content: space-between; }
.sp-plan .sp-plan__title { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: var(--ms-font-size-section-title); line-height: 1.35; }
.sp-plan__caption { margin: 4px 0 0; color: var(--ms-text-2); font-size: 13px; }
.sp-plan__choices { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.sp-plan__choices .sp-plan__choice, .sp-plan__choices :deep(.sp-refresh__inline-keep) {
  margin: 0; padding: 4px 8px; border: 1px solid var(--ms-border-1, #e3e9f1); border-radius: 5px;
  color: var(--ms-text-1); background: var(--ms-bg-card); font: inherit; font-weight: 500; line-height: 1.4; cursor: pointer;
}
.sp-plan__choices button:is([aria-pressed="true"], [aria-expanded="true"]) {
  color: var(--sp-accent, var(--ms-color-primary)); border-color: currentColor; background: var(--sp-selected, var(--ms-bg-page));
}
.sp-plan__choices button:disabled { color: var(--ms-text-2); cursor: default; }
.sp-plan__result-label { color: var(--ms-text-1); display: block; font-weight: 600; }
.sp-plan__arrow, .record-field { color: var(--ms-text-2); }
.record-field { margin-bottom: 3px; font-size: 12px; }
.sp-plan__restored {
  padding: 10px 12px; border-inline-start: 3px solid var(--ms-color-warning, #a75309);
  background: var(--ms-bg-page); overflow-wrap: anywhere; font-size: 13px; line-height: 1.6;
}
.sp-plan__restored h5, .sp-plan__restored ul { margin: 0; }
.sp-plan__restored h5 { font-size: 14px; }
.sp-plan__restored ul { padding-inline-start: 18px; }
.sp-plan__restored span { display: block; }
.sp-plan__origin {
  min-width: 0; margin: 10px 0; padding: 10px 12px; border-inline-start: 3px solid var(--ms-color-primary, #2458b7);
  background: var(--ms-bg-page); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere;
}
.sp-plan__origin > p { margin: 4px 0; }
.sp-plan__origin :deep(.confirmation) { margin-inline-start: 0; }
.sp-plan__filter-note {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px;
  padding: 8px 12px; background: var(--ms-bg-page); color: var(--ms-text-2);
  font-size: 13px; line-height: 1.6; border-radius: 6px;
}
.sp-plan__filter-note button { white-space: nowrap; }
.sp-plan__field-note { justify-content: space-between; }
.sp-plan__secondary { display: block; margin-top: 5px; text-align: start; overflow-wrap: anywhere; }
.sp-plan__field-level { display: inline-block; margin-inline-start: 8px; font-size: 12px; font-weight: 400; color: var(--ms-text-2); }
.sp-plan__field-level[data-level="must"] { color: #914608; }
.sp-plan__field-level[data-level="warn"] { color: #1d4db0; }
.sp-plan__return { align-self: flex-start; }
.sp-plan__comparison {
  container: sp-materials / inline-size;
  overflow-x: auto; min-width: 0; border: 1px solid var(--ms-border-1); border-radius: 8px;
}
.sp-plan__comparison .sp-plan__table { width: 100%; min-width: 640px; font-size: 14px; }
.sp-plan__comparison .record-value:last-child { font-weight: 600; }
@container sp-materials (min-width: 900px) {
  .sp-plan__comparison .sp-plan__table :is(th, td) { padding: 14px 16px; }
  .sp-plan__comparison thead th:nth-child(1) { width: 23%; }
  .sp-plan__comparison thead th:nth-child(2) { width: 30%; }
  .sp-plan__comparison thead th:nth-child(3) { width: 30%; }
}
.sp-plan__comparison .sp-plan__table :is(th, td) {
  padding: 9px 12px; border: 0; border-bottom: 1px solid var(--ms-border-1); overflow-wrap: anywhere;
}
.sp-plan__comparison th { background: var(--ms-bg-page); color: var(--ms-text-2); }
.sp-plan__delta { display: inline-block; margin-inline-start: 6px; font-size: .82rem; white-space: nowrap; color: var(--ms-color-primary); }
.sp-plan__delta--minus { color: var(--ms-color-warning, #a75309); }
.sp-plan__trial-toggle { display: block; margin-top: 4px; }
.sp-plan__trial { display: grid; gap: 8px; margin: 0; padding: 14px; border-radius: 8px; border: 1px solid var(--ms-border-1); min-width: 0; }
.sp-plan__reduction { min-width: 0; overflow-x: auto; }
.sp-plan__reduction-summary { margin: 5px 0 0; padding: 0; list-style: none; font-size: 13px; overflow-wrap: anywhere; }
.sp-plan__reduction-summary li + li { margin-top: 4px; }
.sp-plan__reduction table { width: 100%; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.sp-plan__reduction caption { text-align: start; padding-bottom: 6px; font-weight: 600; font-size: 13px; }
.sp-plan__reduction :is(th, td) { padding-block: 6px; }
.sp-plan__reduction :is(thead, tfoot) { background: var(--ms-bg-page); }
.sp-plan__trial:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.sp-plan__trial .sp-plan__head { justify-content: space-between; overflow-wrap: anywhere; }
.sp-plan__trial .sp-plan__typed { flex-wrap: wrap; min-width: 0; }
.sp-plan__trial .sp-plan__typed :is(select, input) { max-width: 100%; min-width: 0; }
.sp-plan__level { display: inline-block; white-space: nowrap; padding: 2px 6px; border-radius: 4px; background: var(--ms-bg-page); }
.sp-plan__level[data-level="must"] { background: #fff3e1; color: #914608; }
.sp-plan__level[data-level="warn"] { background: #edf3ff; color: #1d4db0; }
.sp-plan {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
  border: 1px solid var(--ms-border-1); border-radius: 12px;
  padding: clamp(12px, 1.6vw, 22px);
}

.sp-plan__head,
.sp-plan__actions,
.sp-plan__pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}

.sp-plan__title,
.sp-plan__subtitle {
  margin: 0;
  font-size: 14px;
  color: var(--ms-text-1);
}

.sp-plan__block {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-2);
}

.sp-plan__state,
.sp-plan__lead,
.sp-plan__note,
.sp-plan__pages {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.7;
}

.sp-plan__error,
.sp-plan__warning {
  margin: 0;
  color: var(--ms-color-danger);
  font-size: 13px;
  line-height: 1.7;
}

.sp-plan__hint {
  display: block;
  color: var(--ms-text-3);
  font-size: 12px;
}

.sp-plan__token {
  font-family: var(--ms-font-mono, monospace);
  font-size: 12px;
  margin: 0 var(--ms-space-1);
}

.sp-plan__table {
  border-collapse: collapse;
  font-size: 14px;
}

.sp-plan__table th,
.sp-plan__table td {
  border: 1px solid var(--ms-border-1, currentColor);
  padding: 2px var(--ms-space-2);
  text-align: left;
}

.sp-plan__candidates {
  margin: 0;
  padding-left: var(--ms-space-4);
  font-size: 13px;
}

.sp-plan__conclusion {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-3);
  font-size: 13px;
}

.sp-plan__button {
  min-height: 38px;
  padding: 6px 15px;
  border: 1px solid color-mix(in srgb, var(--ms-text-2) 30%, var(--ms-border-light, #e3e9f1));
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.sp-plan__button:disabled { opacity: .55; cursor: not-allowed; }
.sp-plan .sp-plan__button--tinted:enabled { border-color: transparent; background: color-mix(in srgb, var(--ms-color-primary) 10%, var(--ms-bg-card)); color: var(--ms-color-primary); }
/* Solid only once it can be pressed; with one row open for dispatch, that row's button is the solid one. */
.sp-plan .sp-plan__actions .sp-plan__button--primary:enabled,
.sp-plan .sp-plan__trial .sp-plan__button--primary:enabled { border-color: var(--ms-color-primary, #245dce); background: var(--ms-color-primary, #245dce); color: #fff; }
.sp-plan:has(.sp-plan__trial .sp-plan__button--primary:enabled) > * > .sp-plan__actions > .sp-plan__button--primary:enabled {
  border-color: transparent; background: color-mix(in srgb, var(--ms-color-primary) 10%, var(--ms-bg-card)); color: var(--ms-color-primary);
}

.sp-plan__link {
  border: none;
  background: none;
  padding: 0;
  color: var(--ms-color-primary);
  cursor: pointer;
  font-size: 13px;
}

.sp-plan__typed,
.sp-plan__ack {
  display: flex;
  align-items: center;
  gap: var(--ms-space-2);
  font-size: 14px;
}
.sp-plan__typed { flex-wrap: wrap; }
.sp-plan__typed :is(input, select) {
  box-sizing: border-box; min-height: 38px; max-width: 100%; padding: 6px 10px; border-radius: 8px; font: inherit;
  border: 1px solid color-mix(in srgb, var(--ms-text-2) 30%, var(--ms-border-light, #e3e9f1)); background: var(--ms-bg-card); color: var(--ms-text-1);
}

.sp-plan__current { container: sp-current / inline-size; min-width: 0; overflow-wrap: anywhere; }
.sp-plan__current :is(.sp-plan__conclusion, .sp-plan__typed input) { min-width: 0; }
.sp-plan__current .sp-plan__table { width: 100%; line-height: 1.6; }
.sp-plan__current .sp-plan__table :is(th, td) { padding: 7px 9px; border-color: var(--ms-border-1, #dce4ee); }
.sp-plan__current .sp-plan__table th { background: var(--ms-bg-page, #f6f8fb); }
.sp-plan__current .sp-plan__table td:nth-child(6) { font-weight: 600; }
.sp-plan__current .sp-plan__table .sp-plan__hint { color: var(--ms-text-2, #475569); font-weight: 500; }
.sp-plan__current .sp-plan__warning { border-inline-start: 3px solid currentColor; padding-inline-start: 9px; }
.sp-plan__current .sp-plan__conclusion { padding: 10px; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 6px; }
.sp-plan__current .sp-plan__typed { font-size: 13px; line-height: 1.6; }
.sp-plan__current .sp-plan__typed input { padding: 6px 8px; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; }
.sp-plan__current .sp-plan__button { align-self: flex-start; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; padding: 7px 12px; }
.sp-plan__current .sp-plan__button:disabled { cursor: not-allowed; }
.sp-plan__current .sp-plan__button:enabled { color: var(--ms-color-primary); background: var(--ms-bg-page); }
.sp-plan__current .sp-plan__token { white-space: normal; }
@container sp-current (max-width: 639px) {
  .sp-plan__current .sp-plan__table, .sp-plan__current tbody { display: block; min-width: 0; }
  .sp-plan__current thead {
    position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
  }
  .sp-plan__current tbody tr {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px;
    padding: 10px; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 6px; margin-bottom: 8px;
  }
  .sp-plan__current .sp-plan__table td { padding: 0; border: 0; white-space: normal; }
  .sp-plan__current td:nth-child(-n+2), .sp-plan__current td:nth-child(7) { grid-column: 1 / -1; }
  .sp-plan__current td:nth-child(2) { font-weight: 600; }
  .sp-plan__current td:nth-child(6) { color: var(--ms-color-primary, #2458b7); }
  .sp-plan__current td:nth-child(6)::before { font-weight: 400; }
  .sp-plan__current td[data-label]::before { content: attr(data-label); display: block; color: var(--ms-text-2); }
  .sp-plan__current .sp-plan__typed { flex-direction: column; align-items: stretch; }
  .sp-plan__current .sp-plan__pager { flex-wrap: wrap; }
}

/* Use the same records, values and controls on narrow order panels. Keep each
   before/after pair together, with a single heading for a multi-field record. */
@container sp-materials (max-width: 639px) {
  .sp-plan__comparison .sp-plan__table,
  .sp-plan__comparison tbody { display: block; min-width: 0; }
  .sp-plan__comparison thead {
    position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
  }
  .sp-plan__comparison tbody tr {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start;
    gap: 4px 8px; padding: 9px 12px; border-top: 1px dashed var(--ms-border-1);
  }
  .sp-plan__comparison tbody .record-start { border-top-style: solid; padding-top: 12px; }
  .sp-plan__comparison tbody tr:first-child { border-top: 0; }
  .sp-plan__comparison .sp-plan__table tbody tr td {
    padding: 0; border: 0; white-space: normal; background: transparent; line-height: 1.5;
  }
  .record-title, .record-change, .record-treatment, .record-result { grid-column: 1 / -1; }
  .record-title { font-size: 14px; }
  .record-change { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .record-change .sp-plan__arrow { display: none; }
  .record-result { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px 12px; }
  .record-field { grid-column: 1 / -1; }
  .record-value::before { content: attr(data-label); display: block; color: var(--ms-text-2); font-size: 12px; }
  .sp-plan__delta { white-space: normal; overflow-wrap: anywhere; }
}
</style>
