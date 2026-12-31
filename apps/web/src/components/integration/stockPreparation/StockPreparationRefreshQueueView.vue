<template>
  <p v-if="expired" class="sp-refresh__expired" role="alert" data-testid="stock-prep-refresh-session-expired">
    {{ bi('登录状态已变化，请从备料工作台重新打开项目。', 'Session changed. Reopen the project from the workbench.') }}
  </p>
  <section
    v-else
    @click.capture="guardInteraction"
    @submit.capture="guardInteraction"
    class="sp-refresh"
    data-testid="stock-prep-refresh-queue"
    :data-refresh-rendering="rendering"
  >
    <!-- 备料分批拉取第一期 step 4 PR-7 (design §13; plan §8 / §9.5 U03-U04) — 「物料变更确认」: the puller's holds of a
         governed project, one by one, with the comparison and the demand evidence, and the three decisions (确认沿用 /
         暂不处理 / 结束沿用关系). Every control below carries its manifest control id (workbenchAccess.ts); each is
         PRESENT whenever a hold that OFFERS it is shown (this tab exists only for the PULL tier) and DISABLED — never
         absent — while a precondition is missing, so presence = grant (RQ-ALIGN). PR-7b (review N1): only a
         `relationship_reconfirm` hold offers 「结束沿用关系」 — the store refuses to end a relationship that is not
         `needs_reconfirmation`, so a `relationship_content_change` hold (an ACTIVE relationship) shows no end control.
         PR-7b (review N2 / N8): every server token on this page is shown in words (plainLanguage.ts
         STOCK_PREP_REFRESH_*_PLAIN); an unrecognised token reads 「未识别」 with the token apart from the sentence. -->
    <header class="sp-refresh__header">
      <h2>{{ bi('物料变更确认', 'Material Changes') }}</h2>
      <p class="sp-refresh__lead" data-testid="stock-prep-refresh-lead">
        {{ bi('分批拉取遇到待确认的变更会暂停，确认前不会写入新数据。PLM 已移除的行会标为无效。核对换了上级的物料不影响继续拉取。', 'When batch refresh pauses for confirmation, the pull writes nothing new. Rows removed in PLM are marked inactive. Reviewing parts with a new parent never pauses a pull.') }}
      </p>
      <p class="sp-refresh__other" data-testid="stock-prep-refresh-other-page">
        {{ bi('同步后，同一物料出现多行、系统无法判断的，请到另一页处理。', 'If the next sync finds conflicting rows for the same material, review them in Data Conflicts.') }}
        <button
          type="button" class="sp-refresh__link" data-testid="stock-prep-refresh-go-confirmation"
          @click="goConfirmationQueue"
        >{{ bi('去「数据冲突确认」', 'Open Data Conflicts') }}</button>
      </p>
    </header>

    <div v-if="rendering === 'no_project'" class="sp-refresh__state sp-refresh__state--empty">
      <p data-testid="stock-prep-refresh-state">
        {{ bi(plainFor('no_project').zh, plainFor('no_project').en) }}
        <span class="sp-refresh__hint">{{ bi('先在「项目列表」里打开一个项目，查看换了上级的物料。「只看物料变更确认」筛选等待拉取确认的项目。', 'Open a project from Projects to review parts with a new parent. “Material changes only” filters projects waiting for pull confirmation.') }}</span>
      </p>
      <button
        type="button" class="sp-refresh__button sp-refresh__button--primary"
        data-testid="stock-prep-refresh-go-projects" @click="emit('navigate-stage', 'home')"
      >{{ bi('去项目列表看哪些项目在等', 'See which projects are waiting') }}</button>
    </div>
    <template v-else>
      <div class="sp-refresh__head">
        <span class="sp-refresh__project" data-testid="stock-prep-refresh-project">{{ openedProjectNo }}</span>
        <span v-if="rendering === 'holds' && !deferredView" class="sp-refresh__count" data-testid="stock-prep-refresh-count"><template v-if="parentItems.length">{{ bi('分批拉取', 'Batch refresh') }} · </template>{{ nextCursor
          ? bi(`已读出 ${holds.length} 项，还有更多`, `${holds.length} loaded, more to come`)
          : bi(`还有 ${holds.length} 项没解决`, `${holds.length} unresolved`) }}</span>
        <button
          type="button"
          class="sp-refresh__button"
          data-testid="stock-prep-refresh-holds"
          :disabled="busy"
          @click="!busy && reload()"
        >{{ queueBusy ? bi('正在读取…', 'Reading…') : bi('重新读取', 'Read again') }}</button>
        <template v-if="rendering === 'holds' && cardsLinked && !deferredView">
          <button
            type="button" class="sp-refresh__link" data-testid="stock-prep-refresh-hold-details"
            :aria-expanded="cardsExpanded" @click="cardsExpanded = !cardsExpanded"
          >{{ cardsExpanded ? bi('收起逐项明细', 'Hide item details') : bi('查看逐项明细和需求依据', 'Show item details and demand evidence') }}</button>
          <span v-if="!deferredItems.length" class="sp-refresh__hint">{{ bi('未核实的物料可暂缓。', 'You can defer unverified items.') }}</span>
        </template>
      </div>

      <div
        v-for="check in reductionChecks" :key="check.operationId" class="sp-refresh__notice"
        data-testid="stock-prep-reduction-recovery" role="status"
      >
        <p>{{ bi('扣减结果待核实。核对只查询原回执，不会再次扣减。', 'Reduction outcome unknown. Checking the original receipt will not deduct again.') }}</p>
        <p>{{ bi('操作编号', 'Operation ID') }} <code class="sp-refresh__token">{{ check.operationId }}</code></p>
        <button
          type="button" class="sp-refresh__button" data-testid="stock-prep-reduction-recover"
          data-capability-control="stock-prep-reduction-recover" :disabled="busy" @click="verifyReduction(check)"
        >{{ checkingReduction === check.operationId ? bi('正在核对…', 'Checking…') : bi('核实扣减回执', 'Check reduction receipt') }}</button>
        <p v-if="failedReduction === check.operationId" data-testid="stock-prep-reduction-unresolved" role="alert">
          {{ bi('暂时无法确认是否已扣减。请稍后再次核实或查看扣减历史，核实前请勿重复提交。',
            'The outcome is still unknown. Check again later or review the reduction history before submitting another reduction.') }}
        </p>
      </div>

      <p v-if="notice" class="sp-refresh__notice" data-testid="stock-prep-refresh-notice" role="status">
        {{ bi(notice.zh, notice.en) }}
        <button
          v-if="notice.dispatchBinding && openDispatchedTodo && api.materialRules && receiptQueueReady"
          type="button" class="sp-refresh__link" data-testid="stock-prep-dispatched-todo"
          :disabled="busy || openingTodo === notice" @click="openReceiptTodo"
        >{{ openingTodo === notice ? bi('核对中…', 'Checking…')
          : notice.dispatchRecordId ? bi('在待填写中打开本行', 'Open this row in pending entries')
            : bi('打开待填写', 'Open pending entries') }}</button>
        <button
          v-if="notice.batchHistory && openDispatchedHistory"
          type="button" class="sp-refresh__link" data-testid="stock-prep-dispatch-open-batch-history"
          :disabled="busy" @click="notice?.batchHistory && openDispatchBatchHistory(openedProjectNo)"
        >{{ bi('按批次查看', 'View by batch') }}</button>
      </p>
      <p v-if="!loaded && draftSuspended" class="sp-refresh__notice" role="status">
        {{ bi('方案草稿仅在本页临时保留。重新读取后将核对订单与权限。', 'Your draft is held on this page only. Reload to verify the order and your access.') }}
      </p>

      <p v-if="errorCode" class="sp-refresh__error" data-testid="stock-prep-refresh-error" role="alert">
        {{ bi(errorText.zh, errorText.en) }}
        <code class="sp-refresh__token">{{ errorCode }}</code>
        <span v-if="errorText.zhNext" class="sp-refresh__hint">{{ bi(errorText.zhNext, errorText.enNext ?? '') }}</span>
        <button type="button" class="sp-refresh__link" data-testid="stock-prep-refresh-error-copy" @click="copyError">
          {{ bi('复制这条报错', 'Copy this error') }}
        </button>
      </p>

      <!-- The queue can be empty while a confirmed plan, execution, recovery or review remains open. -->
      <p
        v-if="stateCopy"
        class="sp-refresh__state"
        data-testid="stock-prep-refresh-state"
      >
        {{ bi(stateCopy.zh, stateCopy.en) }}
        <span class="sp-refresh__hint">{{ bi(stateCopy.zhNext ?? '', stateCopy.enNext ?? '') }}</span>
      </p>

      <!-- O-11 (design §23.3): a governed project that left the pilot. -->
      <p v-if="governed === 'protected' && rendering === 'holds'" class="sp-refresh__note" data-testid="stock-prep-refresh-asymmetry">
        {{ bi(asymmetry.zh, asymmetry.en) }}
      </p>

      <!-- S6-3 (step-6 design §5.4; register R-91): the RECOVERY CARD — only while this page's own summary says 失败待恢复
           (dormancy: the audited executions list is never read otherwise). Above the holds: nothing on this project can
           be written, confirmed or ended until the unfinished execution is closed. -->
      <StockPreparationRefreshRecoveryCard
        v-if="recoveryShown"
        ref="recoveryCard"
        :project-no="openedProjectNo"
        :api="api"
        :generation="recoveryGeneration"
        @access-lost="onReadRefused"
        @closed="onRecoveryClosed"
        @reread="onRecoveryReread"
      />

      <section v-if="parentRead || parentItems.length || parentNotice || parentPage?.unfinished" class="sp-refresh__parents" data-testid="stock-prep-parent-changes">
        <h3>{{ bi('换了上级的物料', 'Parts with a new parent') }} <span v-if="parentItems.length" class="sp-refresh__count">· {{ parentItems.length }}</span></h3>
        <p v-if="parentNotice" class="sp-refresh__notice" role="status">{{ bi(parentNotice.zh, parentNotice.en) }}</p>
        <p v-if="parentRead === 'loading'" role="status">{{ bi('正在读取换了上级的物料…', 'Loading parts with a new parent…') }}</p>
        <p v-else-if="parentRead === 'failed'" role="alert">{{ bi('换了上级的物料读取失败，请重新读取。', 'Could not load parts with a new parent. Read again.') }}</p>
        <p v-if="parentPage?.unfinished">{{ bi('拉取尚未完成或进度无法核实，请在写入完成后重新读取。', 'The pull is unfinished or its progress could not be verified. Read again after it finishes.') }}</p>
        <p v-else-if="parentPage?.archived">{{ bi('项目已归档，只能查看。', 'This project is archived. You can only view these changes.') }}</p>
        <p v-else-if="parentBlock" role="status">{{ bi(parentBlock.zh, parentBlock.en) }}</p>
        <p v-else-if="parentItems.some(item => item.kind === 'choice') && parentPage?.canAnswer !== true">
          {{ bi('请管理员决定是否沿用旧行内容。', 'An administrator must decide whether to copy the old entries.') }}
        </p>
        <ol v-if="parentItems.length" class="sp-refresh__holds">
          <li v-for="(item, index) in parentItems" :key="item.binding?.moveId ?? index" class="sp-refresh__hold" data-testid="stock-prep-parent-item">
            <h4 class="sp-refresh__hold-title">{{ bi('物料', 'Part') }} {{ item.partNumber }} {{ item.partName }}</h4>
            <p>{{ parentPositions(item) }}</p>
            <p v-if="item.fields.length">{{ bi(`旧行已填写${parentFields(item)}。`, `The old row has entries in ${parentFields(item)}.`) }}</p>
            <p v-if="item.kind === 'manual' && canAnswerParent(item)">{{ bi('请逐一核对以上位置，按需手动补填。点「已核对，不沿用」可一次结清这条旧行，不会改动任何新行。', 'Check each position and fill in entries by hand as needed. Choose “Checked, do not copy” to close this old row without changing any new rows.') }}</p>
            <p v-else-if="item.kind === 'manual'">{{ bi('有多个可能的位置，请逐一核对，手动补填新行。填齐后重新读取，此项消失。', 'Several positions could match. Check each one and fill in the new rows by hand. Read again after filling them in to clear this item.') }}</p>
            <p v-else-if="item.kind === 'check'">{{ canAnswerParent(item)
              ? bi('请核对位置，按需手动补填新行。填齐后重新读取，或点「已核对，不沿用」，此项消失。', 'Check the position and fill in the new row by hand as needed. This item clears when you reload after filling it in or choose “Checked, do not copy”.')
              : bi('请核对位置，手动补填新行。填齐后重新读取，此项消失。', 'Check the position and fill in the new row by hand. Read again after filling it in to clear this item.') }}</p>
            <p v-else-if="item.kind === 'unavailable'">{{ bi('暂时无法保存选择，请联系管理员。', 'Your choice cannot be saved right now. Contact an administrator.') }}</p>
            <p v-else-if="item.kind === 'interrupted'">{{ bi('已记录沿用，但无法核实复制结果。请手动核对当时的目标行。', 'The decision to copy was recorded. Check the original destination by hand to see whether the copy finished.') }}</p>
            <p v-else-if="item.kind === 'retry' && parentBlock">{{ bi('已记录沿用，仍需完成确认。', 'The decision to copy was recorded. Confirmation is still pending.') }}</p>
            <p v-else-if="item.kind === 'retry'">{{ canAnswerParent(item)
              ? bi('已记录沿用，请重试以完成确认。', 'The decision to copy was recorded. Retry to finish confirmation.')
              : bi('已记录沿用，待管理员核对结果。', 'The decision to copy was recorded. An administrator must check the result.') }}</p>
            <p v-else>{{ bi('沿用只填新行的空格，不沿用则留空。旧行和新行已填的内容都保留。', 'Copy only into empty fields or leave them blank. Existing entries on both rows stay unchanged.') }}</p>
            <div v-if="canAnswerParent(item)" class="sp-refresh__actions">
              <button v-if="item.kind === 'choice' || item.kind === 'retry'" type="button" class="sp-refresh__button sp-refresh__button--tinted" data-testid="stock-prep-parent-copy"
                :disabled="busy" @click="answerParent(item, 'copy')"
              >{{ item.kind === 'retry' ? bi('重试沿用', 'Retry copy') : bi('沿用到新行', 'Copy entries to the new row') }}</button>
              <button v-if="item.kind !== 'retry'" type="button" class="sp-refresh__button" data-testid="stock-prep-parent-leave"
                :disabled="busy" @click="answerParent(item, 'leave')"
              >{{ item.kind === 'choice' ? bi('不沿用', 'Leave blank') : bi('已核对，不沿用', 'Checked, do not copy') }}</button>
            </div>
          </li>
        </ol>
      </section>

      <template v-if="rendering === 'holds'">
        <p v-if="deferredView || !cardsLinked || cardsExpanded" class="sp-refresh__note" data-testid="stock-prep-refresh-receipt-note">{{ bi(receiptNote.zh, receiptNote.en) }}</p>
        <section
          v-if="deferredView"
          class="sp-refresh__deferred"
          data-testid="stock-prep-refresh-filtered"
        >
          <div class="sp-refresh__head">
            <strong role="status">{{ bi(`只看暂缓 · 已显示 ${visibleHolds.length} / ${deferredView.count} 项`, `Deferred only · ${visibleHolds.length} of ${deferredView.count}`) }}</strong>
            <button
              type="button" class="sp-refresh__button" data-testid="stock-prep-refresh-show-all"
              :disabled="busy" @click="leaveDeferredView"
            >{{ bi('返回全部待确认项', 'Show all holds') }}</button>
          </div>
          <p v-if="!deferredView.count">{{ bi('当前表没有暂缓项，其他待确认项仍需处理。', 'Nothing is deferred on this sheet. Other holds still need attention.') }}</p>
          <p v-else>{{ bi('去「变更计划」前，请返回全部待确认项。', 'Return to all holds to review the change plan.') }}</p>
          <p v-if="hasPriorDeferralToReview" class="sp-refresh__hint" data-testid="stock-prep-refresh-review-after-deferral-filter">
            {{ bi('请返回全部待确认项，核对暂缓后有变化的物料。', 'Return to all holds to review materials that changed after deferral.') }}
          </p>
        </section>
        <section
          v-else-if="deferredItems.length || deferredHistoryUnavailable || nextCursor"
          class="sp-refresh__deferred"
          data-testid="stock-prep-refresh-deferred-summary"
        >
          <button
            v-if="nextCursor || deferredHistoryUnavailable || (deferredItems.length && deferredFilterIdentity)"
            type="button" class="sp-refresh__button"
            data-testid="stock-prep-refresh-only-deferred" :disabled="busy" @click="readDeferred()"
          >{{ nextCursor ? bi('跨页只看暂缓', 'Show deferred across pages') : bi('只看暂缓', 'Show deferred only') }}</button>
          <template v-if="deferredItems.length">
            <button
              type="button"
              class="sp-refresh__button"
              data-testid="stock-prep-refresh-deferred-toggle"
              :aria-expanded="deferredExpanded"
              @click="deferredExpanded = !deferredExpanded"
            >{{ bi(`暂缓清单 · 已加载 ${deferredItems.length} 项`, `Deferred · ${deferredItems.length} loaded`) }} {{ deferredExpanded ? '▴' : '▾' }}</button>
            <p>{{ bi('暂缓项继续待确认，「变更计划」里能打开「下发本行」的其他物料可单独下发。下次拉取仍会显示尚未解决的同一项，内容变化后需重新核对。', 'Deferred items stay pending. Other materials that offer "Dispatch this row" in the change plan can be dispatched separately. The next pull keeps unresolved items visible and requires new review for changed items.') }}</p>
            <ul v-if="deferredExpanded">
              <li v-for="item in deferredItems" :key="item.hold.id">
                <span>
                  {{ item.index + 1 }} · {{ wordsOr(holdKindWords(item.hold.kind), bi('其他待确认项', 'Other hold')) }}
                  <span class="sp-refresh__deferred-detail">{{ deferredDetail(item.hold) }}</span>
                </span>
                <button
                  type="button"
                  class="sp-refresh__button"
                  data-testid="stock-prep-refresh-deferred-jump"
                  @click="focusHold(item.index)"
                >{{ bi('去处理', 'Review item') }}</button>
              </li>
            </ul>
          </template>
          <p v-if="deferredHistoryUnavailable" data-testid="stock-prep-refresh-deferred-unavailable">
            {{ bi('部分暂缓记录暂时无法读取。请查看下方待确认项，或重新读取。', 'Some deferral history is unavailable. Review the holds below or reload.') }}
          </p>
          <p v-if="nextCursor">{{ bi('清单只统计已加载的记录。跨页查看可直接找到后面的暂缓项。', 'The list counts loaded items only. Check across pages to find other deferred items.') }}</p>
        </section>
        <ol v-show="deferredView || !cardsLinked || cardsExpanded" ref="holdList" class="sp-refresh__holds">
          <li
            v-for="hold in visibleHolds"
            :key="hold.id"
            class="sp-refresh__hold"
            tabindex="-1"
            data-testid="stock-prep-refresh-hold"
            :data-hold-kind="hold.kind"
            :data-confirmable="hold.confirmable ? 'true' : 'false'"
          >
            <h4 class="sp-refresh__hold-title" data-testid="stock-prep-refresh-hold-title">
              {{ wordsOr(holdKindWords(hold.kind), bi('其他待确认项', 'Other hold')) }}
              <span v-if="materialCaption(hold)" class="sp-refresh__part">{{ materialCaption(hold) }}</span>
              <span v-if="hold.previouslyKept === true" class="sp-refresh__deferred-badge" data-testid="stock-prep-refresh-deferred-badge">{{ bi('已暂缓 · 仍待确认', 'Deferred · still pending') }}</span>
              <span v-else-if="needsReviewAfterDeferral(hold)" class="sp-refresh__deferred-badge" data-testid="stock-prep-refresh-review-after-deferral">{{ reviewAfterDeferralText }}</span>
              <code v-if="!holdKindWords(hold.kind)" class="sp-refresh__token" data-testid="stock-prep-refresh-unknown-token">{{ hold.kind }}</code>
            </h4>
            <p v-if="hold.shapeToken" class="sp-refresh__hint" data-testid="stock-prep-refresh-shape" :data-shape-token="hold.shapeToken">
              {{ bi('BOM 形态', 'BOM shape') }}:{{ wordsOr(shapeWords(hold.shapeToken), bi('未识别的形态', 'an unrecognised shape')) }}
              <code v-if="!shapeWords(hold.shapeToken)" class="sp-refresh__token" data-testid="stock-prep-refresh-unknown-token">{{ hold.shapeToken }}</code>
            </p>
            <!-- PR-7b (review N2, plan W7): EVERY hold that cannot be confirmed says why, in words. -->
            <p v-if="!hold.confirmable" class="sp-refresh__hint" data-testid="stock-prep-refresh-not-confirmable" :data-not-confirmable-reason="hold.notConfirmableReason ?? ''">
              {{ notConfirmableText(hold) }}
              <code v-if="hold.notConfirmableReason && !reasonWords(hold.notConfirmableReason)" class="sp-refresh__token" data-testid="stock-prep-refresh-unknown-token">{{ hold.notConfirmableReason }}</code>
            </p>
            <!-- PR-9 (R-77 ①; PR-8 residual "controls for content holds"): a content change is confirmed in the
                 「变更计划」 section below, together with the others — the button points there while that section shows. -->
            <p v-if="stockPrepRefreshIsContentClassHold(hold)" class="sp-refresh__hint" data-testid="stock-prep-refresh-content-plan-pointer">
              {{ deferredView ? bi('返回全部待确认项后，可在「变更计划」核对这条变化。', 'Return to all holds to review this item in the change plan.') : bi('这一项可在下方的「变更计划」核对。', 'Review this item in the change plan below.') }}
              <button
                v-if="proposalShown"
                type="button"
                class="sp-refresh__link"
                data-testid="stock-prep-refresh-go-change-plan"
                :disabled="busy"
                @click="goChangePlan"
              >{{ bi('去「变更计划」', 'Go to the change plan') }}</button>
            </p>
            <p v-if="hold.runbookOnly" class="sp-refresh__hint" data-testid="stock-prep-refresh-runbook-only">
              {{ bi('这条沿用关系已升级为专项修复,等运行手册关闭。', 'This relationship is under specialist repair until the runbook closes it.') }}
            </p>

            <!-- Pages read (the receipt): the confirm needs every pair page served. -->
            <p class="sp-refresh__pages" data-testid="stock-prep-refresh-pages">
              {{ pagesText(hold) }}
              <button
                v-if="hold.pairPage && hold.pairPage.next !== null"
                type="button"
                class="sp-refresh__link"
                data-testid="stock-prep-refresh-next-pair-page"
                :disabled="busy"
                @click="readPairPage(hold)"
              >{{ bi('下一页对照', 'Next comparison page') }}</button>
            </p>

            <!-- The comparison (values, PULL tier only). -->
            <div v-if="comparisonRows(hold).length > 0" class="sp-refresh__scroll">
              <table class="sp-refresh__table" data-testid="stock-prep-refresh-comparison">
                <thead>
                  <tr>
                    <th>{{ bi('位置', 'Position') }}</th>
                    <th>{{ bi('字段', 'Field') }}</th>
                    <th>{{ bi('原来', 'Before') }}</th>
                    <th>{{ bi('现在', 'Now') }}</th>
                    <th>{{ bi('对照', 'Check') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, index) in comparisonRows(hold)" :key="index">
                    <td :data-label="bi('位置', 'Position')">{{ row.path }}</td>
                    <td :data-label="bi('字段', 'Field')">{{ row.field }}<code v-if="row.fieldId" class="sp-refresh__token" data-testid="stock-prep-refresh-field-id">{{ row.fieldId }}</code></td>
                    <td :data-label="bi('原来', 'Before')">{{ row.before }}</td>
                    <td :data-label="bi('现在', 'Now')">{{ row.after }}</td>
                    <td :data-label="bi('对照', 'Check')" :data-comparison-status="row.status">{{ row.statusText }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="contentRows(hold).length > 0" class="sp-refresh__scroll">
              <table class="sp-refresh__table" data-testid="stock-prep-refresh-content-change">
                <thead>
                  <tr>
                    <th>{{ bi('字段', 'Field') }}</th>
                    <th>{{ bi('变化', 'Change') }}</th>
                    <th>{{ bi('原因', 'Why') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, index) in contentRows(hold)" :key="index">
                    <td :data-label="bi('字段', 'Field')">{{ row.field }}<code v-if="row.fieldId" class="sp-refresh__token" data-testid="stock-prep-refresh-field-id">{{ row.fieldId }}</code></td>
                    <td :data-label="bi('变化', 'Change')">{{ row.change }}</td>
                    <td :data-label="bi('原因', 'Why')" :data-content-reason="row.reasonToken">{{ row.reason }}<code v-if="row.reasonUnknown" class="sp-refresh__token" data-testid="stock-prep-refresh-unknown-token">{{ row.reasonToken }}</code></td>
                  </tr>
                </tbody>
              </table>
            </div>

            <!-- Evidence and the relationship detail: read on demand (each read is audited server-side). -->
            <div class="sp-refresh__actions">
              <button
                type="button"
                class="sp-refresh__button"
                data-testid="stock-prep-refresh-evidence"
                :disabled="busy"
                @click="readEvidence(hold)"
              >{{ bi('查看需求依据', 'Show the demand evidence') }}</button>
              <button
                v-if="hold.continuationId"
                type="button"
                class="sp-refresh__button"
                data-testid="stock-prep-refresh-continuation"
                :disabled="busy"
                @click="readDetail(hold)"
              >{{ bi('查看沿用关系', 'Show the relationship') }}</button>
            </div>
            <!-- PR-9 (#6579 residual): each demand observation in words — never an object printed as JSON; the rule
                 tokens each in their own <code>, apart from the sentence. -->
            <p v-if="evidenceById[hold.id]" class="sp-refresh__evidence" data-testid="stock-prep-refresh-evidence-result">
              {{ bi('需求依据', 'Demand evidence') }}: <template v-if="evidenceObservations(hold.id).length === 0">—</template><span
                v-for="(observation, index) in evidenceObservations(hold.id)"
                :key="index"
                data-testid="stock-prep-refresh-evidence-observation"
              >{{ index > 0 ? bi(';', '; ') : '' }}{{ observation.text }}<template v-if="observation.rules.length > 0">{{ bi(';规则', '; rules') }} <code
                v-for="rule in observation.rules"
                :key="rule"
                class="sp-refresh__token"
                data-testid="stock-prep-refresh-evidence-rule"
              >{{ rule }}</code></template></span> · {{ bi('历史', 'History') }}: {{ evidenceHistoryText(hold.id) }}
            </p>
            <p v-if="hold.continuationId && detailById[hold.continuationId]" class="sp-refresh__evidence" data-testid="stock-prep-refresh-continuation-result">
              {{ detailText(hold.continuationId) }}
            </p>

            <!-- A demand whose history cannot be verified needs an explicit acknowledgement (the server 400s without). -->
            <label v-if="hold.history === 'history_unknown' && stockPrepRefreshHoldConfirmMode(hold) && hold.confirmable" class="sp-refresh__ack" data-testid="stock-prep-refresh-history-ack">
              <input v-model="historyAck[hold.id]" type="checkbox" />
              {{ bi('我知道这份需求的历史无法查证', 'I understand this demand’s history cannot be verified') }}
            </label>

            <!-- Typed project number: confirm, re-confirm and every end need it (R-62 ⑧); 「暂不处理」 does not. PR-7b
                 (review N3): the TYPED value (trimmed) is what is sent as `confirmProjectNo`, as the archive and
                 pilot-enable flows do, so the server's own typed check is a real second check. -->
            <!-- PR-9 (N1b, PR-7b deviation 5's rule): the typed field renders only where a control can use it. -->
            <label v-if="(stockPrepRefreshHoldConfirmMode(hold) && hold.confirmable) || endOffered(hold)" class="sp-refresh__typed">
              {{ bi('输入项目号以确认操作', 'Type the project number to confirm') }}
              <input
                v-model="typedNo[hold.id]"
                type="text"
                data-testid="stock-prep-refresh-typed-project-no"
                autocomplete="off"
              />
            </label>

            <div class="sp-refresh__actions">
              <button
                type="button"
                class="sp-refresh__button"
                data-testid="stock-prep-refresh-keep"
                :disabled="busy || hold.previouslyKept === true"
                @click="keep(hold)"
              >{{ hold.previouslyKept === true ? bi('已暂缓', 'Deferred') : bi('暂不处理', 'Keep for now') }}</button>
              <button
                v-if="stockPrepRefreshHoldConfirmMode(hold)"
                type="button"
                class="sp-refresh__button sp-refresh__button--tinted"
                data-testid="stock-prep-refresh-confirm"
                :disabled="busy || !confirmBodyFor(hold)"
                @click="confirm(hold)"
              >{{ stockPrepRefreshHoldConfirmMode(hold) === 'reconfirm' ? bi('重新确认', 'Re-confirm') : bi('确认沿用', 'Confirm the relationship') }}</button>
            </div>
            <p v-if="stockPrepRefreshHoldConfirmMode(hold) && !confirmBodyFor(hold)" class="sp-refresh__hint" data-testid="stock-prep-refresh-confirm-why">
              {{ confirmWhy(hold) }}
            </p>

            <!-- END (relationship holds only): release only when the page shows the facts for it; escalate with a
                 typed number and the S25 warning. `superseded_by_new_confirmation` is confirm-only, never offered. -->
            <fieldset v-if="endOffered(hold)" class="sp-refresh__end" data-testid="stock-prep-refresh-end-fieldset">
              <legend>{{ bi('结束沿用关系', 'End the relationship') }}</legend>
              <label v-if="releaseAdmissibleOnPage(hold)" data-testid="stock-prep-refresh-end-release">
                <input v-model="endOutcome[hold.id]" type="radio" value="release_to_normal_refresh" />
                {{ bi('放回普通刷新(这次计算显示新位置已不存在)', 'Release to the normal refresh (this computation shows no new position)') }}
              </label>
              <p v-else class="sp-refresh__hint" data-testid="stock-prep-refresh-end-no-release">
                {{ bi('本次计算没有记录新位置数(或新位置仍在)——请重新试算后再结束。', 'This computation recorded no new-position count (or the new position is still there) — preview again before ending it.') }}
              </p>
              <label data-testid="stock-prep-refresh-end-escalate">
                <input v-model="endOutcome[hold.id]" type="radio" value="escalate_special_repair" />
                {{ bi('升级为专项修复', 'Escalate to specialist repair') }}
              </label>
              <p v-if="endOutcome[hold.id] === 'escalate_special_repair'" class="sp-refresh__warning" data-testid="stock-prep-refresh-escalate-warning">
                {{ bi('升级为专项修复后,本项目所有确认/重新确认/放回普通刷新都要等运行手册关闭。', 'After an escalation, every confirm / re-confirm / release on this project waits until the runbook closes it.') }}
              </p>
              <button
                type="button"
                class="sp-refresh__button"
                data-testid="stock-prep-refresh-end"
                :disabled="busy || !endBodyFor(hold)"
                @click="end(hold)"
              >{{ bi('结束沿用关系', 'End the relationship') }}</button>
              <p v-if="!endBodyFor(hold)" class="sp-refresh__hint" data-testid="stock-prep-refresh-end-why">{{ endWhy(hold) }}</p>
            </fieldset>
          </li>
        </ol>
        <button
          v-if="deferredView?.next"
          type="button" class="sp-refresh__link" data-testid="stock-prep-refresh-more-deferred"
          :disabled="busy" @click="readDeferred('append')"
        >{{ bi('更多暂缓项', 'More deferred items') }}</button>
        <button
          v-if="!deferredView && nextCursor"
          type="button"
          class="sp-refresh__link"
          data-testid="stock-prep-refresh-more"
          :disabled="busy"
          @click="readMore"
        >{{ bi('更多待确认项', 'More holds') }}</button>
      </template>

      <!-- PR-9 (R-77 ①, ⑪): the 「变更计划」 / 「变更复核」 sections — below the holds and the renderings (a review can
           be pending with NO hold), read only for a governed project that has something for them (never not_governed:
           RA-03 is the dormancy tripwire). -->
      <StockPreparationRefreshChangePlan
        v-if="changePlanShown"
        ref="changePlan"
        v-show="!deferredView && !staleDispatchReload"
        :project-no="openedProjectNo"
        :api="api"
        :receipt="receipt"
        :holds="holds"
        :deferred-only="!!deferredView"
        :queue-status="summary?.status"
        :queue-busy="queueBusy || !!deferredView || !!checkingReduction"
        @confirming="planDecisionPending = $event"
        @rules-saving="rulesSaving = $event"
        :holds-page-fingerprint="holdsPageFingerprint"
        :has-more-holds="nextCursor !== null"
        :generation="changePlanGeneration"
        @access-lost="onReadRefused"
        @receipt-changed="onChangePlanReceipt"
        @decided="onChangePlanDecided"
        @dispatched="onSelectedChangeDispatched"
        :retain-reduction-check="retainReductionCheck"
        @reduced="onReductionApplied"
        @reread="onChangePlanReread"
        @read-more-holds="readMore"
        @go-preview="goPreview"
        @proposal-shown="onProposalShown"
        @inline-ready="onInlineReady"
      >
        <template #dispatch-history="{ source, project, disabled }">
          <button
            v-if="openDispatchedHistory && (source === 'reduction' || !notice?.batchHistory)"
            type="button" class="sp-refresh__link"
            :data-testid="source === 'reduction' ? 'stock-prep-selected-reduction-open-history' : 'stock-prep-dispatch-open-batch-history'"
            :disabled="disabled || busy" @click="openDispatchBatchHistory(project)"
          >{{ bi('按批次查看', 'View by batch') }}</button>
        </template>
        <template #record-action="{ hold, number, disabled }">
          <span v-if="needsReviewAfterDeferral(hold)" class="sp-refresh__hint" data-testid="stock-prep-refresh-review-after-deferral">{{ reviewAfterDeferralText }}</span>
          <button
            type="button" class="sp-refresh__inline-keep" data-testid="stock-prep-refresh-defer-record"
            :disabled="disabled || busy || hold.previouslyKept === true"
            :aria-label="hold.previouslyKept ? bi(`第 ${number} 行已暂缓`, `Record ${number} deferred`) : bi(`暂缓第 ${number} 行`, `Defer record ${number}`)"
            @click="keep(hold)"
          >{{ hold.previouslyKept ? bi('已暂缓', 'Deferred') : bi('暂缓', 'Defer') }}</button>
        </template>
      </StockPreparationRefreshChangePlan>

      <!-- E-4: a confirm / end is recorded, and only a NEW preview makes the plan take effect. -->
      <div v-if="showPreviewAgain" class="sp-refresh__preview-again" data-testid="stock-prep-refresh-preview-again" :data-preview-again="previewAgain" role="status">
        <p>{{ bi(previewAgainCopy.zh, previewAgainCopy.en) }}</p>
        <p v-if="previewAgain === 'confirmed' || previewAgain === 'plan_confirmed'" class="sp-refresh__hint" data-testid="stock-prep-refresh-rekey-note">{{ bi(rekeyNote.zh, rekeyNote.en) }}</p>
        <!-- S6-3 (RC-W5): the close stands; the post-release generation bump did not land (T6-8). -->
        <p v-if="previewAgain === 'recovered' && recoveredBumped === false" class="sp-refresh__hint" data-testid="stock-prep-refresh-recovery-not-bumped">{{ bi(recoveryNotBumped.zh, recoveryNotBumped.en) }}</p>
        <button
          type="button"
          class="sp-refresh__button sp-refresh__button--primary sp-refresh__next"
          data-testid="stock-prep-refresh-go-preview"
          @click="goPreview"
        >{{ previewAgain === 'reviewed' ? bi('去项目备料页', 'Open the project page') : bi('去重新试算', 'Preview again') }}</button>
      </div>

      <section v-if="historyAvailable" class="sp-refresh__records" :aria-label="bi('以前的记录', 'Past records')">
        <StockPreparationExecutionHistory
            :key="recoveryGeneration"
          :api="api"
          :project-no="openedProjectNo"
          @access-lost="onReadRefused"
        />

        <StockPreparationReductionHistory
          :key="'reductions:' + recoveryGeneration"
          :project-no="openedProjectNo" :scope="scope" :is-current="sessionCurrent" @access-lost="onReadRefused"
        />
      </section>
    </template>

    <details class="sp-refresh__notes" data-testid="stock-prep-refresh-notes">
      <summary>{{ bi('说明', 'About this page') }}</summary>
      <div>
        <p>{{ bi(
          '您可以确认沿用、确认变更计划、暂不处理，或结束沿用关系。有的项在这里确认不了，会写明原因。',
          'You can confirm a relationship, confirm the change plan, keep an item for now, or end a relationship. Some items cannot be confirmed here; each says why.',
        ) }}</p>
        <p>{{ bi('分批拉取暂停时，确认后要重新试算并写入。变更写入后，再回来完成变更复核。', 'For paused pulls, preview again and write after confirmation. Once a change is written, come back to complete the change review.') }}</p>
        <p>{{ bi('升级为专项修复的，项目会一直停住，直到专项处理完。', 'An item escalated to specialist repair keeps the project stopped until that repair is finished.') }}</p>
        <p>{{ bi('「暂不处理」只是先记下，这一项还在等，拉取仍然停住。「变更计划」里能打开「下发本行」的物料，可以单独下发。', 'Keep for now only makes a note: the item is still waiting and the pull is still stopped. Materials that offer "Dispatch this row" in the change plan can be dispatched separately.') }}</p>
        <p>{{ bi('处理完再同步时，如果还有系统拿不准的行，会到「数据冲突确认」。', 'When you sync after this, any rows still uncertain go to Data Conflicts.') }}</p>
        <p data-testid="stock-prep-refresh-notes-old-name">{{ bi('这一页原来叫「拉取待确认」。', 'This page used to be called Pull Holds.') }}</p>
        <p>{{ bi('在这里确认的结果只写进本系统自己的表，不会写到 ERP/K3。', 'What you confirm here is saved only in this system\'s own tables, never in ERP/K3.') }}</p>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
// 「物料变更确认」 (备料分批拉取第一期 step 4 PR-7). VALUES: hold payloads, evidence and relationship details live in this
// component's refs ONLY — cleared when the project changes and on unmount; never written to localStorage /
// sessionStorage, never put in an emit payload, the error banner or a clipboard string (only codes are copyable).
import { computed, nextTick, onBeforeUnmount, provide, reactive, ref, shallowRef, watch } from 'vue'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import { useLocale } from '../../../composables/useLocale'
import StockPreparationRefreshChangePlan from './StockPreparationRefreshChangePlan.vue'
import { createRuleDraftSession, ruleDraftKey, rulesAccessLost } from './materialRulesDraft'
import { refreshReadRefusal, sharedScopeRefusal, type RefreshReadRefusal } from '../../../services/integration/stockPreparation/refreshReadAccess'
import StockPreparationExecutionHistory from './StockPreparationExecutionHistory.vue'
import StockPreparationReductionHistory from './StockPreparationReductionHistory.vue'
import StockPreparationRefreshRecoveryCard from './StockPreparationRefreshRecoveryCard.vue'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { mergeDeferredHolds } from '../../../services/integration/stockPreparation/deferredHoldView'
import type { DeferredHoldView } from '../../../services/integration/stockPreparation/deferredHoldView'
import {
  STOCK_PREP_REFRESH_ITEM_UPDATED,
  STOCK_PREP_REFRESH_LEDGER_REKEY_NOTE,
  STOCK_PREP_REFRESH_NON_PILOT_ASYMMETRY,
  STOCK_PREP_REFRESH_PREVIEW_AGAIN,
  STOCK_PREP_REFRESH_RECEIPT_NOTE,
  STOCK_PREP_REFRESH_RENDERING_PLAIN,
  STOCK_PREP_REFRESH_BANNER_PLAIN,
  STOCK_PREP_REFRESH_COMPARISON_STATUS_PLAIN,
  STOCK_PREP_REFRESH_CONTENT_REASON_PLAIN,
  STOCK_PREP_REFRESH_FIELD_OTHER,
  STOCK_PREP_REFRESH_FIELD_PLAIN,
  STOCK_PREP_REFRESH_OBSERVATION_ROLE_PLAIN,
  STOCK_PREP_REFRESH_PLAN_CONFIRMED_NEXT,
  STOCK_PREP_REFRESH_RECOVERED_NEXT,
  STOCK_PREP_RECOVERY_GENERATION_NOT_BUMPED,
  STOCK_PREP_REFRESH_REVIEWED_NEXT,
  STOCK_PREP_REFRESH_CONTINUATION_STATUS_PLAIN,
  STOCK_PREP_REFRESH_HISTORY_PLAIN,
  STOCK_PREP_REFRESH_HOLD_KIND_PLAIN,
  STOCK_PREP_REFRESH_NOT_CONFIRMABLE_PLAIN,
  STOCK_PREP_REFRESH_SHAPE_PLAIN,
  STOCK_PREP_REFRESH_TOKEN_UNKNOWN,
  stockPrepErrorCopyText,
  stockPrepErrorPlain,
  stockPrepRefreshReadErrorPlain,
  stockPrepRefreshTokenPlain,
  type StockPrepPlainEntry,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'
import {
  buildCandidateConfirmBody,
  buildEndBody,
  buildReconfirmBody,
  createStockPrepRefreshQueueApi,
  holdFingerprintsPresent,
  receiptCompleteFor,
  receiptProgressFor,
  releaseAdmissibleOnPage,
  stockPrepRefreshCellText,
  stockPrepRefreshHoldConfirmMode,
  stockPrepRefreshNeedsReread,
  type StockPrepParentChange,
  type StockPrepParentChanges,
  type StockPrepRefreshConfirmBody,
  type StockPrepRefreshContinuationDetail,
  type StockPrepRefreshEndBody,
  type StockPrepRefreshEndOutcome,
  type StockPrepRefreshHold,
  type StockPrepRefreshHoldPage,
  type StockPrepRefreshHoldsQuery,
  type StockPrepRefreshQueueApi,
  type StockPrepRefreshReceipt,
} from '../../../services/integration/stockPreparation/refreshQueue'
import { parseStockPrepRefreshStanza, stockPrepEmptyQueueRendering, STOCK_PREP_REFRESH_STATUS_TOKENS, type StockPrepRefreshStanza } from '../../../services/integration/stockPreparation/refreshState'
import {
  planRecordCaption, stockPrepRefreshIsContentClassHold, type PendingReductionCheck, type StockPrepMaterialRulesBinding, type StockPrepSelectedDispatchOutcome,
} from '../../../services/integration/stockPreparation/refreshChangePlan'
import { readVerifiedDispatchPendingTarget } from '../../../services/integration/stockPreparation/dispatchPendingTarget'
import { isStockPreparationDispatchLocatorHandle } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import {
  projectTargetErrorCode, projectTargetErrorStatus, stockPrepProjectNumbersMatch,
} from '../../../services/integration/stockPreparation/projectTarget'
import type { StockPreparationFillTarget } from '../../../services/integration/stockPreparation/projectBoard'
import { invalidateStockPreparationOperatorHomeDirectory } from '../../../services/integration/stockPreparation/operatorHomeDirectory'
import { stockPrepRecoveryCardShown } from '../../../services/integration/stockPreparation/refreshRecovery'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'

const props = withDefaults(
  defineProps<{
    scope?: IntegrationScope
    /** The shell's opened project (`?projectNo=`). Empty: 未选项目. */
    projectNo?: string
    /** Test seam ONLY — an injected client double. Production builds its own from `scope`. */
    api?: StockPrepRefreshQueueApi | null
    openDispatchedTodo?: ((projectNo: string, target: StockPreparationFillTarget, recordId?: string) => void) | null
    openDispatchedHistory?: ((projectNo: string) => void) | null
  }>(),
  { scope: () => ({}), projectNo: '', api: null, openDispatchedTodo: null, openDispatchedHistory: null },
)

const emit = defineEmits<{
  /** The shell's one tab-nav surface; 「去重新试算」 opens 项目备料 on this project. */
  (e: 'navigate-stage', viewKey: string, projectNo?: string): void
  /** Values-free: the page's own refresh summary (tokens and counts), for the rail count. */
  (e: 'refresh-changed', stanza: StockPrepRefreshStanza | null): void
}>()

const { locale } = useLocale()
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

type Rendering = 'no_project' | 'loading' | 'not_governed' | 'unreadable' | ReturnType<typeof stockPrepEmptyQueueRendering> | 'holds' | 'refused' | 'not_registered' | 'failed'

const openedProjectNo = computed<string>(() => (props.projectNo ?? '').trim())
const queueBusy = ref(false)
const staleDispatchReload = ref(false)
const rulesSaving = ref(false)
// A user reload would invalidate the in-flight plan decision. Keep queueBusy
// separate for the child, and allow the decision's own success/stale reread.
const planDecisionPending = ref(false)
const reductionChecks = ref<PendingReductionCheck[]>([])
const checkingReduction = ref('')
const failedReduction = ref('')
const busy = computed(() => queueBusy.value || rulesSaving.value || planDecisionPending.value || !!checkingReduction.value)
const loaded = ref(false)
const summary = ref<StockPrepRefreshHoldPage['refresh'] | null>(null)
const holds = ref<StockPrepRefreshHold[]>([])
const parentPage = ref<StockPrepParentChanges | null>(null)
const parentItems = computed(() => parentPage.value?.items ?? [])
const parentRead = ref<'loading' | 'failed' | null>(null)
const parentNotice = shallowRef<StockPrepPlainText | null>(null)
const parentBlocks = {
  recovery: { zh: '上次写入未完成。请先恢复上次写入，再核对换了上级的物料。', en: 'The last write did not finish. Recover it before reviewing parts with a new parent.' },
  specialist: { zh: '项目中的沿用关系需要专人处理。修复后再核对换了上级的物料。', en: 'A specialist must repair a relationship in this project before you can review parts with a new parent.' },
}
const parentBlock = computed(() => parentPage.value?.blockedBy ? parentBlocks[parentPage.value.blockedBy] : null)
const holdList = ref<HTMLOListElement | null>(null)
const cardsLinked = ref(false)
const cardsExpanded = ref(false)
function onInlineReady(ready: boolean): void {
  // Never hide a card the operator is already using when the plan finishes loading.
  if (ready && holdList.value?.contains(document.activeElement)) cardsExpanded.value = true
  cardsLinked.value = ready
}
const deferredExpanded = ref(false)
const deferredView = ref<DeferredHoldView | null>(null)
const visibleHolds = computed(() => {
  if (!deferredView.value) return holds.value
  const byId = new Map(holds.value.map(hold => [hold.id, hold]))
  return deferredView.value.ids.flatMap(id => byId.get(id) ?? [])
})
const deferredItems = computed(() => holds.value.flatMap((hold, index) =>
  hold.status === 'open' && hold.previouslyKept === true ? [{ hold, index }] : [],
))
const deferredHistoryUnavailable = computed(() => holds.value.some(hold => hold.previouslyKept === null))
const hasPriorDeferralToReview = computed(() => holds.value.some(needsReviewAfterDeferral))
const reviewAfterDeferralText = computed(() => bi(
  '与上次暂缓相比有变化，请重新核对。',
  'Changed since the last deferral. Review it again.',
))

function needsReviewAfterDeferral(hold: StockPrepRefreshHold): boolean {
  return hold.kind === 'content_change' && hold.status === 'open'
    && hold.previouslyKept === false && hold.reviewAfterDeferral === true
}

function materialCaption(hold: StockPrepRefreshHold): string {
  const key = hold.contentChanges?.length === 1 ? hold.contentChanges[0].key : null
  const caption = typeof key === 'string' ? planRecordCaption(key, openedProjectNo.value) : null
  return caption ? [caption.part, ...caption.parents].join(' · ') : ''
}

// Read only the private card's current page. This excerpt never goes into the workspace summary.
function deferredDetail(hold: StockPrepRefreshHold): string {
  const changes = contentRows(hold)
  if (changes.length) {
    const key = hold.contentChanges?.[0]?.key
    const values = changes.slice(0, 2).map(row => `${row.field} ${row.change}`)
    if (typeof key === 'string' && key && hold.contentChanges.length === 1) values.unshift(materialCaption(hold) || key)
    return values.join(' · ') + (changes.length > 2 ? ' …' : '')
  }
  const rows = comparisonRows(hold).filter(row => row.status === 'differs')
  const first = rows[0]
  return first ? `${first.path} · ${first.field} ${first.before} → ${first.after}${rows.length > 1 ? ' …' : ''}` : ''
}

async function focusHold(index: number): Promise<void> {
  if (cardsLinked.value && !cardsExpanded.value) {
    cardsExpanded.value = true
    await nextTick()
  }
  const card = holdList.value?.children.item(index) as HTMLElement | null
  card?.focus()
  card?.scrollIntoView?.({ block: 'start' })
}

const nextCursor = ref<string | null>(null)
const receipt = ref<StockPrepRefreshReceipt | null>(null)
const errorCode = ref<string | null>(null)
const errorReason = ref<string | null>(null)
const errorStatus = ref<number>(0)
type QueueNotice = StockPrepPlainText & {
  dispatchBinding?: StockPrepMaterialRulesBinding | null
  dispatchRecordId?: string
  batchHistory?: boolean
}
const notice = ref<QueueNotice | null>(null)
const openingTodo = ref<QueueNotice | null>(null)
const receiptQueueReady = computed(() => loaded.value && summary.value?.readable === true
  && summary.value.status !== 'unreadable' && summary.value.status !== 'not_governed')
const previewAgain = ref<'confirmed' | 'ended' | 'plan_confirmed' | 'reviewed' | 'recovered' | null>(null)
const showPreviewAgain = computed(() => {
  if (previewAgain.value !== 'plan_confirmed') return previewAgain.value !== null
  return !queueBusy.value && loaded.value && summary.value?.readable === true
    && summary.value.status === 'confirmed_pending_execution' && !holds.value.length
})
/** S6-3: after a recovery close, whether the post-release generation bump landed (values-free boolean; RC-W5). */
const recoveredBumped = ref<boolean | null>(null)
/** S6-3: bumped on every holds re-read — the recovery card reads its executions again. */
const recoveryGeneration = ref(0)
/** PR-9: the holds page's `holdSetFingerprint` (values-free digest) — the change plan's advisory cross-check. */
const holdsPageFingerprint = ref<string | null>(null)
const holdPageIdentity = ref<string | null>(null)
const deferredFilterIdentity = computed(() => {
  const identity = holdPageIdentity.value
  return identity && /^[a-f0-9]{64}$/.test(identity) ? identity : null
})
/** PR-9: bumped on every holds re-read — the change-plan section re-reads and drops its local choices. */
const changePlanGeneration = ref(0)
/** PR-9: whether the change-plan section shows its proposal (the per-hold pointer button renders only then). */
const proposalShown = ref(false)
const evidenceById = reactive<Record<string, unknown>>({})
const detailById = reactive<Record<string, StockPrepRefreshContinuationDetail>>({})
const historyAck = reactive<Record<string, boolean>>({})
const typedNo = reactive<Record<string, string>>({})
const endOutcome = reactive<Record<string, StockPrepRefreshEndOutcome | ''>>({})
let generation = 0
const { expired, current: sessionCurrent, guardInteraction } = useStockPrepSessionGuard()
const drafts = createRuleDraftSession(sessionCurrent)
const draftSuspended = drafts.suspended
provide(ruleDraftKey, drafts)
const changePlan = ref<InstanceType<typeof StockPreparationRefreshChangePlan> | null>(null)
const recoveryCard = ref<InstanceType<typeof StockPreparationRefreshRecoveryCard> | null>(null)
const unsaved = computed(() => drafts.dirty.value || rulesSaving.value || changePlan.value?.hasDecisionDraft
  || recoveryCard.value?.hasRunbookDraft || Object.values(endOutcome).some(Boolean))
function confirmRuleLeave(): boolean {
  if (!sessionCurrent() || !unsaved.value) return true
  return window.confirm(rulesSaving.value
    ? bi('正在保存本单方案，离开后将无法核对保存结果。仍要离开吗？', 'The plan is being saved. Leave without verifying the result?')
    : bi('本单还有未保存的修改。离开将丢弃这些修改，仍要离开吗？', 'Leave this order and discard your unsaved changes?'))
}
defineExpose({ confirmRuleLeave })
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (!unsaved.value || !sessionCurrent()) return
  event.preventDefault()
  event.returnValue = true
}
watch(unsaved, (protect, _previous, onCleanup) => {
  if (!protect) return
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
})

const api = computed<StockPrepRefreshQueueApi>(() => props.api ?? createStockPrepRefreshQueueApi(props.scope))

const asymmetry = STOCK_PREP_REFRESH_NON_PILOT_ASYMMETRY
const recoveryNotBumped = STOCK_PREP_RECOVERY_GENERATION_NOT_BUMPED
const receiptNote = STOCK_PREP_REFRESH_RECEIPT_NOTE
const rekeyNote = STOCK_PREP_REFRESH_LEDGER_REKEY_NOTE
const previewAgainText = STOCK_PREP_REFRESH_PREVIEW_AGAIN

const governed = computed<string | null>(() => summary.value?.governed ?? null)

const rendering = computed<Rendering>(() => {
  if (!openedProjectNo.value) return 'no_project'
  if (staleDispatchReload.value) return 'loading'
  if (errorCode.value && !loaded.value) {
    if (errorStatus.value === 401 || errorStatus.value === 403) return 'refused'
    if (errorCode.value === 'STOCK_PREPARATION_PROJECT_ABSENT') return 'not_registered'
    if (errorStatus.value === 503 || errorStatus.value === 501) return 'unreadable'
    return 'failed'
  }
  if (!loaded.value) return 'loading'
  const current = summary.value
  if (!current || current.readable !== true || current.status === 'unreadable') return 'unreadable'
  if (current.status === 'not_governed') return 'not_governed'
  if (holds.value.length > 0) return 'holds'
  return stockPrepEmptyQueueRendering(current.status, current.counts?.pendingReviews)
})

const stateCopy = computed<StockPrepPlainEntry | null>(() => {
  const key = rendering.value
  if ((key === 'not_governed' || key === 'none_pending') && (parentItems.value.length || parentRead.value || parentNotice.value || parentPage.value?.unfinished)) return null
  // The specific directory alert already explains why the data was withdrawn and how to retry.
  if (errorCode.value === 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE' && !loaded.value) return null
  if (key === 'executing' || key === 'confirmed_pending_execution') return STOCK_PREP_REFRESH_BANNER_PLAIN[key]
  if (key === 'no_project') return null
  return STOCK_PREP_REFRESH_RENDERING_PLAIN[key] ?? null
})

/** S6-3 (step-6 design §5.4): the recovery card, only while this page's own summary says 失败待恢复 (dormancy, RC-W1). */
const recoveryShown = computed<boolean>(() => Boolean(openedProjectNo.value) && loaded.value && stockPrepRecoveryCardShown(summary.value))

// The audited read belongs to the same PULL grant as the recovery list. Opening
// history is explicit and never triggers the recovery card's verification flow.
const historyAvailable = computed(() => {
  const current = summary.value
  return loaded.value && current?.readable === true && typeof api.value.listExecutions === 'function'
    && (current.governed === 'pilot' || current.governed === 'protected')
    && current.status !== 'unreadable' && current.status !== 'not_governed'
    && STOCK_PREP_REFRESH_STATUS_TOKENS.some(status => status === current.status)
})

/**
 * PR-9 (R-77 ⑪): read the change plan only for a GOVERNED, readable project that has something for it — a loaded
 * content-class hold, unloaded holds (they could be content-class), a written change awaiting review, or a confirmed
 * plan / relationship awaiting its write. Never for `not_governed` (dormancy).
 */
const changePlanShown = computed<boolean>(() => {
  if (!openedProjectNo.value || !loaded.value) return false
  const current = summary.value
  if (!current || current.readable !== true || current.status === 'unreadable' || current.status === 'not_governed') return false
  if (holds.value.some((hold) => stockPrepRefreshIsContentClassHold(hold))) return true
  if (nextCursor.value !== null) return true
  const reviews = current.counts?.pendingReviews
  if (typeof reviews === 'number' && reviews > 0) return true
  return current.status === 'confirmed_pending_execution' || current.status === 'change_pending_review'
})

function plainFor(key: string): StockPrepPlainEntry {
  return STOCK_PREP_REFRESH_RENDERING_PLAIN[key] ?? STOCK_PREP_REFRESH_RENDERING_PLAIN.unreadable
}

const errorText = computed<StockPrepPlainEntry>(() => loaded.value
  ? stockPrepErrorPlain(errorCode.value ?? '', errorReason.value)
  : stockPrepRefreshReadErrorPlain(errorCode.value ?? '', errorReason.value))

function clearHoldEvidence(): void {
  for (const store of [evidenceById, detailById, historyAck, typedNo, endOutcome] as Array<Record<string, unknown>>) {
    for (const key of Object.keys(store)) delete store[key]
  }
}

function clearQueueRead(): void {
  staleDispatchReload.value = false
  clearParentChanges()
  holds.value = []
  deferredView.value = null
  cardsLinked.value = false
  nextCursor.value = null
  receipt.value = null
  summary.value = null
  loaded.value = false
  holdsPageFingerprint.value = null
  holdPageIdentity.value = null
  proposalShown.value = false
  clearHoldEvidence()
}

function clearValues(): void {
  reductionChecks.value = []
  checkingReduction.value = ''
  failedReduction.value = ''
  drafts.clear()
  deferredExpanded.value = false
  cardsExpanded.value = false
  planDecisionPending.value = false
  rulesSaving.value = false
  clearQueueRead()
}

const decisionRefusals = {
  keep: { zh: '本次未登记暂缓。', en: 'This deferral was not recorded.' },
  confirm: { zh: '本次变更计划未确认。', en: 'The change plan was not confirmed.' },
  review: { zh: '本次变更复核未完成。', en: 'The change review was not completed.' },
  dispatch: { zh: '本次下发未获得回执。', en: 'No receipt was obtained for this dispatch.' },
  confirmRelationship: { zh: '本次未确认沿用关系。', en: 'The relationship was not confirmed.' },
  reconfirmRelationship: { zh: '本次未重新确认沿用关系。', en: 'The relationship was not reconfirmed.' },
  endRelationship: { zh: '本次未结束沿用关系。', en: 'The relationship was not ended.' },
} satisfies Record<string, StockPrepPlainText>

type QueueDecision = keyof typeof decisionRefusals

// Abort all pending continuations of this view, including a parent read that began
// before a child lost access. A new read must start with no evidence or receipt.
function withdrawQueue(error: unknown, decision?: QueueDecision): void {
  generation += 1
  queueBusy.value = false
  drafts.revoke()
  clearValues()
  notice.value = decision ? decisionRefusals[decision] : null
  previewAgain.value = null
  recoveredBumped.value = null
  recordError(error)
  emit('refresh-changed', null)
}

function onReadRefused({ status, code }: RefreshReadRefusal, decision?: QueueDecision): void {
  withdrawQueue(new StockPreparationConfirmApiError(status, code, null), decision)
}

function recordError(error: unknown): void {
  if (error instanceof StockPreparationConfirmApiError) {
    errorCode.value = error.code
    errorReason.value = error.reason
    errorStatus.value = error.status
  } else {
    errorCode.value = 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED'
    errorReason.value = null
    errorStatus.value = 0
  }
}

function emitSummary(): void {
  const current = summary.value
  if (!current) {
    emit('refresh-changed', null)
    return
  }
  // Values-free by construction: tokens, booleans and counts only.
  emit('refresh-changed', parseStockPrepRefreshStanza({
    readable: current.readable === true,
    status: current.status,
    governed: current.governed,
    counts: current.counts,
    settled: false,
    exportAllowed: false,
  }))
}

/** Merge one page: the receipt accumulates pages server-side; holds are replaced by id (a pair page swaps one). */
function applyPage(page: StockPrepRefreshHoldPage, mode: 'replace' | 'append' | 'one'): void {
  summary.value = page.refresh
  if (previewAgain.value === 'plan_confirmed' && page.refresh?.status !== 'confirmed_pending_execution') previewAgain.value = null
  if (page.readReceipt) receipt.value = page.readReceipt
  holdsPageFingerprint.value = typeof page.holdSetFingerprint === 'string' ? page.holdSetFingerprint : null
  holdPageIdentity.value = page.holdPageIdentity ?? null
  const incoming = Array.isArray(page.page?.holds) ? page.page.holds : []
  if (mode === 'replace') {
    deferredView.value = null
    holds.value = incoming
    nextCursor.value = page.page?.next ?? null
  } else if (mode === 'append') {
    const known = new Set(holds.value.map((hold) => hold.id))
    holds.value = [...holds.value, ...incoming.filter((hold) => !known.has(hold.id))]
    nextCursor.value = page.page?.next ?? null
  } else {
    holds.value = holds.value.map((hold) => incoming.find((entry) => entry.id === hold.id) ?? hold)
  }
  if (!deferredItems.value.length) deferredExpanded.value = false
  loaded.value = true
  emitSummary()
}

async function reload(options: { keepNotice?: boolean; dispatchStale?: boolean } = {}): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || !sessionCurrent()) return
  const ticket = ++generation
  clearParentChanges()
  // A full reread starts a fresh decision, even when the server returns the same
  // hold ids. Paging through the same comparison keeps its evidence and inputs.
  clearHoldEvidence()
  queueBusy.value = true
  errorCode.value = null
  if (!options.keepNotice) notice.value = null
  // A stale selection invalidates this comparison. Keep the plan mounted for its
  // draft and refusal, but hide the old counts and start a fresh receipt.
  staleDispatchReload.value = options.dispatchStale === true
  if (staleDispatchReload.value) {
    invalidateStockPreparationOperatorHomeDirectory(props.scope)
    receipt.value = null
    emit('refresh-changed', null)
  }
  try {
    // Ordinary rereads keep the receipt so pages already served stay counted.
    const page = await api.value.listHolds(projectNo, { receipt: receipt.value?.id ?? null })
    if (ticket !== generation || !sessionCurrent()) return
    applyPage(page, 'replace')
    if (page.parentChangesAvailable === true) void readParentChanges()
    if (!changePlanShown.value) drafts.clear()
    // PR-9: the change-plan section reads again on the same receipt (and drops its local choices).
    changePlanGeneration.value += 1
    // S6-3: the recovery card reads its executions again (and drops its reports: a new verify).
    recoveryGeneration.value += 1
  } catch (error) {
    if (ticket !== generation || !sessionCurrent()) return
    if (queueAccessLost(error)) {
      withdrawQueue(error)
      return
    }
    drafts.interrupted(error)
    deferredView.value = null
    loaded.value = false
    holds.value = []
    recordError(error)
    emit('refresh-changed', null)
  } finally {
    if (ticket === generation) {
      staleDispatchReload.value = false
      queueBusy.value = false
    }
  }
}

// A post-pull answer refreshes only this section. It must not discard a hold's evidence or a change-plan draft.
function clearParentChanges(): void {
  parentPage.value = null
  parentRead.value = null
  parentNotice.value = null
}

async function readParentChanges(): Promise<void> {
  const ticket = generation
  const current = () => ticket === generation && sessionCurrent() && loaded.value
  parentPage.value = null
  parentRead.value = 'loading'
  try {
    const page = await api.value.listParentChanges(openedProjectNo.value)
    if (!current()) return
    parentPage.value = page
    if (parentBlock.value === parentNotice.value) parentNotice.value = null
    parentRead.value = null
  } catch (error) {
    if (!current()) return
    const refusal = refreshReadRefusal(error)
    if (refusal) return onReadRefused(refusal)
    parentRead.value = 'failed'
  }
}

function parentPositions(item: StockPrepParentChange): string {
  const positions = (parents: string[]) => parents.map(name => name
    ? bi(`上级 ${name}`, `parent ${name}`) : bi('顶层', 'the top level')).join(bi('、', ', ')) || '—'
  const before = positions(item.oldParents)
  const after = positions(item.newParents)
  return item.kind === 'manual' || item.kind === 'check' || item.kind === 'unavailable'
    ? bi(`原位置为${before}，可能的新位置为${after}。`, `Previous position · ${before}. Possible new position · ${after}.`)
    : bi(`从${before} 移到了${after}。`, `Moved from ${before} to ${after}.`)
}

function parentFields(item: StockPrepParentChange): string {
  return item.fields.map(id => id === 'issueConfirmDate'
    ? bi('发料确认日期', 'Issue confirmation date') : fieldLabel(id).text).join(bi('、', ', '))
}

function canAnswerParent(item: StockPrepParentChange): boolean {
  const b = item.binding
  return parentPage.value?.canAnswer === true && !parentPage.value.archived && !parentPage.value.unfinished && !parentPage.value.blockedBy
    && (item.kind === 'choice' || item.kind === 'retry'
      || (item.kind === 'manual' && item.oldParents.length === 1 && item.newParents.length > 1
        && Array.isArray(b?.otherTargets) && b.otherTargets.length === item.newParents.length - 1)
      || (item.kind === 'check' && item.oldParents.length === 1 && item.newParents.length === 1)) && !!b
    && [b.componentSourceId, b.sourceId, b.targetId, b.moveId].every(id => typeof id === 'string' && id.trim().length > 0)
    && [b.sourceVersion, b.targetVersion].every(version => Number.isSafeInteger(version) && version > 0)
}

async function answerParent(item: StockPrepParentChange, answer: 'copy' | 'leave'): Promise<void> {
  const binding = item.binding
  if (!binding || busy.value || !parentItems.value.includes(item) || !canAnswerParent(item)
    || (answer === 'leave' && item.kind === 'retry') || (answer === 'copy' && item.kind !== 'choice' && item.kind !== 'retry')) return
  parentNotice.value = null
  await guarded(async current => {
    try {
      await api.value.answerParentChange(openedProjectNo.value, binding, answer)
      if (!current()) return
      parentNotice.value = answer === 'copy'
        ? { zh: '沿用已完成，旧行内容保留。', en: 'Copy complete. The old row is unchanged.' }
        : { zh: '已记录不沿用，新行保持不变。', en: 'Recorded. The new row is unchanged.' }
    } catch (error) {
      if (!current()) return
      if (sharedScopeRefusal(error)) throw error
      if (error instanceof StockPreparationConfirmApiError && error.status === 409) {
        if (error.code === 'STOCK_PREP_REFRESH_RECOVERY_PENDING') parentNotice.value = parentBlocks.recovery
        else if (error.code === 'STOCK_PREP_PULL_SUSPENDED' && error.reason === 'runbook_only_hold') parentNotice.value = parentBlocks.specialist
        else parentNotice.value = { zh: '行内容或确认状态已变更，请核对最新结果。', en: 'A row or the decision status changed. Review the latest result.' }
      } else {
        parentNotice.value = { zh: '未能核实本次结果，请核对最新状态后再操作。', en: 'The outcome is uncertain. Check the latest status before continuing.' }
      }
    }
    void readParentChanges()
  })
}

function matchesLoadedComparison(page: StockPrepRefreshHoldPage): boolean {
  if (holdsPageFingerprint.value !== (page.holdSetFingerprint ?? null)
    || holdPageIdentity.value !== (page.holdPageIdentity ?? null) || !Array.isArray(page.page?.holds)) return false
  // Older pages may lack the identity of the full open set. In either format,
  // a repeated id must still describe the same evidence and relationship.
  const known = new Map(holds.value.map(hold => [hold.id, hold]))
  return page.page.holds.every(hold => {
    const prior = known.get(hold.id)
    return !prior || (prior.fingerprint === hold.fingerprint && prior.evidenceFingerprint === hold.evidenceFingerprint
      && prior.comparisonFingerprint === hold.comparisonFingerprint && prior.pairingFingerprint === hold.pairingFingerprint
      && prior.kind === hold.kind && prior.status === hold.status && prior.continuationId === hold.continuationId)
  })
}

// Paging extends an existing read. The server may instead issue a fresh receipt
// (for example after the same project is re-registered on the same sheet).
async function readAdditionalPage(projectNo: string, query: StockPrepRefreshHoldsQuery): Promise<StockPrepRefreshHoldPage> {
  const previous = receipt.value?.id ?? null
  const page = await api.value.listHolds(projectNo, { ...query, receipt: previous })
  const next = page.readReceipt?.id
  if (previous && typeof next === 'string' && next && next !== previous) {
    throw new StockPreparationConfirmApiError(409, 'STOCK_PREP_REFRESH_DECISION_STALE', null)
  }
  return page
}

async function mergeAdditionalPage(page: StockPrepRefreshHoldPage, mode: 'append' | 'one'): Promise<void> {
  if (!matchesLoadedComparison(page)) {
    // Never mix holds from different comparisons, even if the receipt id survived.
    const ticket = generation + 1
    await reload()
    if (ticket === generation) notice.value = STOCK_PREP_REFRESH_ITEM_UPDATED
    return
  }
  applyPage(page, mode)
}

async function readMore(): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || deferredView.value || !nextCursor.value || busy.value) return
  await guarded(async current => {
    const page = await readAdditionalPage(projectNo, { cursor: nextCursor.value })
    if (current()) await mergeAdditionalPage(page, 'append')
  })
}

function leaveDeferredView(): void {
  if (!busy.value) deferredView.value = null
}

async function readDeferred(mode: 'start' | 'append' | 'pair' = 'start', pair?: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  const view = deferredView.value
  if (!projectNo || busy.value || (mode === 'start' && view) || (mode === 'append' && !view?.next)
    || (mode === 'pair' && (!pair || !view?.ids.includes(pair.id) || pair.pairPage?.next == null))) return
  await guarded(async current => {
    let result: StockPrepRefreshHoldPage
    try {
      const identity = deferredFilterIdentity.value
      if (!identity) throw new Error('Deferred filter unavailable')
      result = await readAdditionalPage(projectNo, {
        deferredOnly: true, holdPageIdentity: identity,
        ...(mode === 'append' ? { cursor: view?.next } : {}),
        ...(pair ? { holdId: pair.id, pairCursor: pair.pairPage?.next } : {}),
      })
    } catch (error) {
      if (!current()) return
      if (queueAccessLost(error)) throw error
      if (error instanceof StockPreparationConfirmApiError && error.code === 'STOCK_PREP_REFRESH_HOLD_SET_MOVED') {
        await onChangePlanReread()
        return
      }
      // An old server, a stale cursor or a failed projection must never look like zero keeps.
      notice.value = {
        zh: '暂时无法核实跨页暂缓记录。请重新读取，或在全部待确认项中逐页查看。',
        en: 'Deferred items could not be verified. Reload or check the full list page by page.',
      }
      return
    }
    if (!current()) return
    const merged = mergeDeferredHolds(holds.value, holdsPageFingerprint.value, view, result, pair?.id)
    if (!merged || !holdPageIdentity.value || !matchesLoadedComparison(result)) {
      receipt.value = null
      await onChangePlanReread()
      return
    }
    // Keep the original unfiltered cursor and plan. These rows were actually served,
    // so their badges and coverage must also be visible after returning to the plan.
    holds.value = merged.holds
    deferredExpanded.value = false
    deferredView.value = merged.view
    if (result.readReceipt) receipt.value = result.readReceipt
    notice.value = null
  })
}

async function readPairPage(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  const next = hold.pairPage?.next
  if (!projectNo || next === null || next === undefined || busy.value) return
  if (deferredView.value) return readDeferred('pair', hold)
  await guarded(async current => {
    const page = await readAdditionalPage(projectNo, { holdId: hold.id, pairCursor: next })
    if (current()) await mergeAdditionalPage(page, 'one')
  })
}

async function readEvidence(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || busy.value || !holds.value.includes(hold)) return
  await guarded(async current => {
    delete evidenceById[hold.id]
    const evidence = await api.value.readEvidence(projectNo, hold.id)
    if (!current() || !holds.value.includes(hold)) return
    if (!evidence || typeof evidence !== 'object' || !('holdId' in evidence) || evidence.holdId !== hold.id
      || !('kind' in evidence) || evidence.kind !== hold.kind || !('status' in evidence) || evidence.status !== hold.status) {
      throw new Error('Evidence does not match this hold')
    }
    evidenceById[hold.id] = evidence
  })
}

async function readDetail(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || !hold.continuationId || busy.value || !holds.value.includes(hold)) return
  const continuationId = hold.continuationId
  await guarded(async current => {
    delete detailById[continuationId]
    const detail = await api.value.readContinuation(projectNo, continuationId)
    if (!current() || !holds.value.includes(hold)) return
    if (detail?.continuation?.id !== continuationId) throw new Error('Detail does not match this relationship')
    detailById[continuationId] = detail
  })
}

function queueAccessLost(error: unknown): boolean {
  return rulesAccessLost(error, 'decision') || (error instanceof StockPreparationConfirmApiError
    && ['STOCK_PREP_REFRESH_DECISION_STALE', 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE'].includes(error.code))
}

/** One request at a time; a refusal that means "the item moved on" re-reads page 1 (hold-id churn). */
async function guarded(work: (current: () => boolean) => Promise<void>, decision?: QueueDecision): Promise<boolean> {
  if (!sessionCurrent()) return false
  const ticket = generation
  const current = () => ticket === generation && sessionCurrent()
  queueBusy.value = true
  errorCode.value = null
  try {
    await work(current)
    return current()
  } catch (error) {
    if (!current()) return false
    const refusal = refreshReadRefusal(error)
    if (refusal) {
      onReadRefused(refusal, decision)
      return false
    }
    if (queueAccessLost(error)) {
      withdrawQueue(error, decision)
      return false
    }
    recordError(error)
    if (stockPrepRefreshNeedsReread(errorCode.value, errorReason.value)) {
      const code = errorCode.value
      const reason = errorReason.value
      queueBusy.value = false
      const recoveryTicket = generation + 1
      await reload({ keepNotice: true })
      if (recoveryTicket !== generation) return false
      notice.value = STOCK_PREP_REFRESH_ITEM_UPDATED
      errorCode.value = code
      errorReason.value = reason
    }
    return false
  } finally {
    if (current()) queueBusy.value = false
  }
}

function typedMatches(hold: StockPrepRefreshHold): boolean {
  return stockPrepProjectNumbersMatch(openedProjectNo.value, typedNo[hold.id] ?? '')
}

/**
 * PR-7b (review N3): the number the puller TYPED, trimmed — sent as `confirmProjectNo` (as the archive and
 * pilot-enable flows send theirs, projectTarget.ts). The client check above still stops a mismatch before any
 * request; sending the typed value makes the server's own typed check (http-routes.cjs, 400
 * STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID) a real second check instead of one that always passes.
 */
function typedConfirmNo(hold: StockPrepRefreshHold): string {
  return (typedNo[hold.id] ?? '').trim()
}

/**
 * PR-7b (review N1): 「结束沿用关系」 only where the store can end it — a relationship awaiting re-confirmation.
 * PR-9 (N1b, the #6579 review): never on an ESCALATED (runbook-only) relationship — the store refuses its end 409
 * CONFIRM_STALE `continuation_ended`, so the control could only loop; the runbook note says what happens instead.
 */
function endOffered(hold: StockPrepRefreshHold): boolean {
  return hold.kind === 'relationship_reconfirm' && typeof hold.continuationId === 'string' && hold.continuationId.length > 0 && hold.runbookOnly !== true
}

function confirmBodyFor(hold: StockPrepRefreshHold): StockPrepRefreshConfirmBody | null {
  if (!typedMatches(hold)) return null
  const mode = stockPrepRefreshHoldConfirmMode(hold)
  const options = { confirmProjectNo: typedConfirmNo(hold), historyAcknowledged: historyAck[hold.id] === true }
  if (mode === 'confirm') return buildCandidateConfirmBody(hold, receipt.value, options)
  if (mode === 'reconfirm') {
    const detail = hold.continuationId ? detailById[hold.continuationId] : undefined
    return buildReconfirmBody(hold, receipt.value, detail ? detail.continuation : null, options)
  }
  return null
}

function confirmWhy(hold: StockPrepRefreshHold): string {
  // PR-7b: the reason itself is the worded line under the title (stock-prep-refresh-not-confirmable); point to it.
  if (!hold.confirmable) return bi('原因见上。', 'See the reason above.')
  if (!holdFingerprintsPresent(hold)) return bi('这一项还缺对照或需求依据的记录,不能确认。', 'This item lacks a comparison or evidence record, so it cannot be confirmed.')
  if (!receiptCompleteFor(receipt.value, hold.id)) return bi('先把这一项的每一页对照都打开看过。', 'Open every comparison page of this item first.')
  if (hold.history === 'history_unknown' && historyAck[hold.id] !== true) return bi('先勾选「我知道这份需求的历史无法查证」。', 'Tick “I understand this demand’s history cannot be verified” first.')
  if (stockPrepRefreshHoldConfirmMode(hold) === 'reconfirm' && !(hold.continuationId && detailById[hold.continuationId])) {
    return bi('先点「查看沿用关系」。', 'Press “Show the relationship” first.')
  }
  if (!typedMatches(hold)) return bi('输入本项目的项目号后才能确认。', 'Type this project’s number to confirm.')
  return ''
}

function endBodyFor(hold: StockPrepRefreshHold): StockPrepRefreshEndBody | null {
  const outcome = endOutcome[hold.id]
  if (outcome !== 'release_to_normal_refresh' && outcome !== 'escalate_special_repair') return null
  if (outcome === 'release_to_normal_refresh' && !releaseAdmissibleOnPage(hold)) return null
  if (!typedMatches(hold)) return null
  const detail = hold.continuationId ? detailById[hold.continuationId] : undefined
  return buildEndBody(hold, detail ? detail.continuation : null, outcome, { confirmProjectNo: typedConfirmNo(hold) })
}

function endWhy(hold: StockPrepRefreshHold): string {
  const outcome = endOutcome[hold.id]
  if (outcome !== 'release_to_normal_refresh' && outcome !== 'escalate_special_repair') return bi('先选一种结束方式。', 'Choose how to end it first.')
  if (!(hold.continuationId && detailById[hold.continuationId])) return bi('先点「查看沿用关系」。', 'Press “Show the relationship” first.')
  if (!typedMatches(hold)) return bi('输入本项目的项目号后才能结束。', 'Type this project’s number to end it.')
  return ''
}

async function keep(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  if (!projectNo || busy.value || !holds.value.includes(hold) || hold.previouslyKept === true) return
  notice.value = null
  // R-62 ⑧: 「暂不处理」 changes nothing, so the opened project fills `confirmProjectNo` itself.
  const ok = await guarded(async () => {
    const result = await api.value.keep(projectNo, hold.id, { confirmProjectNo: projectNo, holdFingerprint: hold.fingerprint })
    if (result?.kept !== true || result.holdId !== hold.id) throw new Error('Invalid keep receipt')
  }, 'keep')
  if (ok && holds.value.includes(hold)) {
    holds.value = holds.value.map(item => item === hold ? { ...item, previouslyKept: true } : item)
    notice.value = {
      zh: '本项已列入暂缓清单，稍后可继续核对。「变更计划」里能打开「下发本行」的其他物料可单独下发。',
      en: 'This item is on the deferred list for later review. Other materials that offer “Dispatch this row” in the change plan can be dispatched separately.',
    }
  }
}

async function confirm(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  const body = confirmBodyFor(hold)
  if (!projectNo || !body || busy.value) return
  let result: { nextStep?: string } | null = null
  const ok = await guarded(async () => {
    result = await api.value.confirm(projectNo, body)
  }, stockPrepRefreshHoldConfirmMode(hold) === 'reconfirm' ? 'reconfirmRelationship' : 'confirmRelationship')
  if (ok) await afterDecision('confirmed', result)
}

async function end(hold: StockPrepRefreshHold): Promise<void> {
  const projectNo = openedProjectNo.value
  const body = endBodyFor(hold)
  if (!projectNo || !body || !hold.continuationId || busy.value) return
  const continuationId = hold.continuationId
  let result: { nextStep?: string } | null = null
  const ok = await guarded(async () => {
    result = await api.value.end(projectNo, continuationId, body)
  }, 'endRelationship')
  if (ok) await afterDecision('ended', result)
}

/** E-4: every decision answers `nextStep: 'preview_again'` — re-read the holds and say a preview must follow. */
async function afterDecision(kind: 'confirmed' | 'ended' | 'plan_confirmed' | 'reviewed' | 'recovered', _result: { nextStep?: string } | null): Promise<void> {
  invalidateStockPreparationOperatorHomeDirectory(props.scope)
  previewAgain.value = kind
  if (kind !== 'recovered') recoveredBumped.value = null
  // The accepted decision supersedes any earlier "still pending" notice.
  // The refreshed hold list will identify any items that remain deferred.
  await reload()
}

/** PR-9: each decision's own next-step copy (a change plan must be written, then reviewed; a review is not 核对). */
const previewAgainCopy = computed<StockPrepPlainText>(() => {
  if (previewAgain.value === 'plan_confirmed') return STOCK_PREP_REFRESH_PLAN_CONFIRMED_NEXT
  if (previewAgain.value === 'reviewed') return STOCK_PREP_REFRESH_REVIEWED_NEXT
  if (previewAgain.value === 'recovered') return STOCK_PREP_REFRESH_RECOVERED_NEXT
  return previewAgainText
})

// ── S6-3: the recovery card's events (values-free) ───────────────────────────────────────────────

/** A close landed (design §5.4 「请重新预览」): re-read the page and say a preview must follow. */
async function onRecoveryClosed(outcome: { result: string; generationBumped: boolean }): Promise<void> {
  recoveredBumped.value = outcome && outcome.generationBumped === true
  await afterDecision('recovered', null)
}

/** The execution is gone or already finished: the page's summary is read again (the card follows the summary). */
async function onRecoveryReread(): Promise<void> {
  await reload({ keepNotice: true })
}

// ── PR-9: the change-plan section's events (values-free) ─────────────────────────────────────────

/** A non-null receipt from the plan page replaces the page's; ONE receipt id rides every read (R-77 ②). */
function onChangePlanReceipt(next: StockPrepRefreshReceipt): void {
  if (next && typeof next.id === 'string') receipt.value = next
}

async function onChangePlanDecided(kind: 'plan_confirmed' | 'reviewed'): Promise<void> {
  await afterDecision(kind, null)
}

function retainReductionCheck(check: PendingReductionCheck): void {
  if (sessionCurrent() && !reductionChecks.value.some(item => item.operationId === check.operationId)) {
    reductionChecks.value.push(check)
  }
}

async function verifyReduction(check: PendingReductionCheck): Promise<void> {
  if (busy.value || !sessionCurrent() || !reductionChecks.value.includes(check)) return
  const ticket = generation
  const current = () => ticket === generation && sessionCurrent() && reductionChecks.value.includes(check)
  checkingReduction.value = check.operationId
  failedReduction.value = ''
  try {
    const verified = await check.verify()
    if (!current()) return
    if (!verified) {
      failedReduction.value = check.operationId
      return
    }
    reductionChecks.value = reductionChecks.value.filter(item => item !== check)
    await onReductionApplied(verified.quantity, verified.deferredCount, true)
  } catch (error) {
    if (!current()) return
    const refusal = refreshReadRefusal(error)
    if (refusal) return onReadRefused(refusal)
    failedReduction.value = check.operationId
  } finally {
    if (checkingReduction.value === check.operationId) checkingReduction.value = ''
  }
}

async function onReductionApplied(quantity: number, deferredCount: number, recovered = false): Promise<void> {
  invalidateStockPreparationOperatorHomeDirectory(props.scope)
  clearQueueRead()
  emit('refresh-changed', null)
  previewAgain.value = null
  notice.value = {
    zh: recovered ? '原扣减回执已核实，当时已减 ' + quantity + '，本次未重复扣减。请重新拉取核对最新数量。'
      : '扣减回执已核对，本组已减 ' + quantity + '。' + (deferredCount ? '另有 ' + deferredCount + ' 项暂缓。' : '') + '请重新拉取核对最新数量。',
    en: recovered ? 'Original reduction of ' + quantity + ' verified. Nothing was deducted again. Pull to check the latest quantities.'
      : 'Reduction verified. Removed ' + quantity + '. ' + (deferredCount ? deferredCount + ' item(s) remain deferred. ' : '') + 'Pull again to check the latest quantities.',
  }
  await reload({ keepNotice: true })
}

async function onSelectedChangeDispatched(
  { quantity, deferredCount, recordId }: StockPrepSelectedDispatchOutcome, binding: StockPrepMaterialRulesBinding | null,
): Promise<void> {
  invalidateStockPreparationOperatorHomeDirectory(props.scope)
  // The verified write supersedes the old holds and their read receipt. While
  // page one is pending, only the dispatch receipt can describe this result.
  clearQueueRead()
  emit('refresh-changed', null)
  previewAgain.value = null
  const message = deferredCount
    ? { zh: `下发回执已确认：本行已下发，新增数量 ${quantity}，另外 ${deferredCount} 项仍暂缓。`, en: `Dispatch confirmed by receipt. Added quantity ${quantity}. The other ${deferredCount} item(s) remain deferred.` }
    : { zh: `下发回执已确认：本行已下发，新增数量 ${quantity}。`, en: `Dispatch confirmed by receipt. Added quantity ${quantity}.` }
  notice.value = {
    ...message, dispatchBinding: binding, batchHistory: true,
    dispatchRecordId: isStockPreparationDispatchLocatorHandle(recordId) ? recordId : undefined,
  }
  await reload({ keepNotice: true })
}

function openDispatchBatchHistory(projectNo: string): void {
  if (!busy.value && projectNo && projectNo === openedProjectNo.value && sessionCurrent()) props.openDispatchedHistory?.(projectNo)
}

// Only a deliberate click reads the current project sheet. A recreated project may use
// the same number and even the same sheet, so recheck the registration after the lookup.
async function openReceiptTodo(): Promise<void> {
  const message = notice.value
  const binding = message?.dispatchBinding
  const open = props.openDispatchedTodo
  const rules = api.value.materialRules
  if (!message || !binding || !open || !rules || binding.status !== 'active' || busy.value || openingTodo.value === message) return
  const ticket = generation
  const current = () => ticket === generation && notice.value === message && props.openDispatchedTodo === open
    && !busy.value && receiptQueueReady.value && binding.projectNo === openedProjectNo.value && sessionCurrent()
  if (!current()) return
  openingTodo.value = message
  try {
    const target = await readVerifiedDispatchPendingTarget(props.scope, {
      projectNo: binding.projectNo, sheetId: binding.sheetId, registrationId: binding.targetId,
    }, rules, current)
    if (target && current()) {
      open(binding.projectNo, target, message.dispatchRecordId)
      return
    }
  } catch (error) {
    if (!current()) return
    const status = projectTargetErrorStatus(error)
    if (status) {
      const refusal = refreshReadRefusal(new StockPreparationConfirmApiError(status, projectTargetErrorCode(error) ?? 'FORBIDDEN', null))
      if (refusal) return onReadRefused(refusal)
    }
    if (queueAccessLost(error)) return withdrawQueue(error)
  } finally {
    if (openingTodo.value === message) openingTodo.value = null
  }
  if (current()) notice.value = {
    batchHistory: message.batchHistory,
    zh: message.zh + ' 暂时无法核对本项目的待填写视图，请从项目备料页重新打开。',
    en: message.en + ' The pending view could not be verified. Reopen the project from the preparation board.',
  }
}

/** Read the first holds page and then the plan. A busy write alone does not establish a change. */
async function onChangePlanReread(reason: boolean | 'dispatch-unverified' | 'dispatch-stale' | 'reduction-unverified' | 'reduction-refused' | 'independent-reduction' = true): Promise<void> {
  const ticket = generation + 1
  await reload({ dispatchStale: reason === 'dispatch-stale' })
  if (ticket !== generation || !sessionCurrent()) return
  if (reason === 'independent-reduction') {
    notice.value = {
      zh: '独立需求单独下发，本次请求未扣减。请保留为待确认，与发起人核对减量安排。',
      en: 'This demand was dispatched separately. No quantity was deducted. Leave it pending and agree on the reduction with the requester.',
    }
  } else if (reason === 'reduction-refused') {
    notice.value = {
      zh: '本次请求未扣减。请核对最新待确认项，重新检查可减量。',
      en: 'This request did not reduce any quantity. Review the latest pending items and check the available amounts again.',
    }
  } else if (reason === 'reduction-unverified') {
    notice.value = {
      zh: '未能核实扣减结果。请先核对备料表中的数量和最新待确认项，避免重复扣减。',
      en: 'The reduction could not be verified. Check the sheet quantities and pending items before trying again.',
    }
  } else if (reason === 'dispatch-stale') {
    if (!changePlanShown.value) notice.value = {
      batchHistory: true,
      zh: '下发依据已变化，本次请求未下发。请核对最新待确认项，或按批次查看已有下发记录。',
      en: 'The dispatch details changed. This request did not dispatch any items. Check the latest pending items or review the dispatch history by batch.',
    }
  } else if (reason === 'dispatch-unverified') {
    // An empty or unavailable queue cannot establish the outcome of a write.
    // Keep the warning here only when the plan that displayed it is gone.
    if (!changePlanShown.value) notice.value = {
      batchHistory: true,
      zh: '本次下发结果未能核实。请先到「按批次查看」核对实际下发，再决定是否重试。',
      en: 'The dispatch result could not be verified. Check the dispatch history under “View by batch” before deciding whether to retry.',
    }
  } else if (reason && loaded.value) notice.value = STOCK_PREP_REFRESH_ITEM_UPDATED
}

function onProposalShown(shown: boolean): void {
  proposalShown.value = shown === true
}

async function goChangePlan(): Promise<void> {
  if (busy.value) return
  if (deferredView.value) {
    leaveDeferredView()
    await nextTick()
  }
  try {
    document.getElementById('stock-prep-change-plan-proposal')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  } catch {
    // jsdom / an old browser without scrollIntoView options: nothing else to do.
  }
}

function goConfirmationQueue(): void {
  if (openedProjectNo.value) emit('navigate-stage', 'confirmation-queue', openedProjectNo.value)
  else emit('navigate-stage', 'confirmation-queue')
}

function goPreview(): void {
  emit('navigate-stage', 'project-board', openedProjectNo.value)
}

function copyError(): void {
  void copyTextToClipboard(stockPrepErrorCopyText(errorCode.value, locale.value === 'zh-CN'))
}

// ── rendering helpers (values from the PULL-tier payload, displayed only) ───────────────────────────

// PR-7b (review N2 / N8): server tokens → words (plainLanguage.ts). `null` = not in the map; the template then
// says 「未识别…」 and shows the token in its own <code>, outside the sentence.
function words(entry: StockPrepPlainText | null): string | null {
  return entry ? bi(entry.zh, entry.en) : null
}

function wordsOr(text: string | null, fallback: string): string {
  return text ?? fallback
}

function holdKindWords(kind: string): string | null {
  return words(stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_HOLD_KIND_PLAIN, kind))
}

function shapeWords(token: string | null): string | null {
  return words(stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_SHAPE_PLAIN, token))
}

function reasonWords(token: string | null): string | null {
  return words(stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_NOT_CONFIRMABLE_PLAIN, token))
}

function notConfirmableText(hold: StockPrepRefreshHold): string {
  const head = bi('这一项现在不能确认', 'This item cannot be confirmed right now')
  if (!hold.notConfirmableReason) return `${head}${bi('(没有记录原因)。', ' (no reason was recorded).')}`
  const why = reasonWords(hold.notConfirmableReason)
  return why ? `${head}:${why}。` : `${head}:${bi('原因未识别', 'the reason is not recognised')}`
}

/** Values-free status words for a sentence: the token's words, or 「未识别」 followed by nothing of the token. */
function statusWords(map: Record<string, StockPrepPlainText>, token: unknown): string {
  return words(stockPrepRefreshTokenPlain(map, typeof token === 'string' ? token : null)) ?? bi(STOCK_PREP_REFRESH_TOKEN_UNKNOWN.zh, STOCK_PREP_REFRESH_TOKEN_UNKNOWN.en)
}

function pagesText(hold: StockPrepRefreshHold): string {
  const progress = receiptProgressFor(receipt.value, hold.id)
  if (!progress) {
    const count = hold.pairPage?.count ?? 1
    return bi(`对照共 ${count} 页`, `${count} comparison page(s)`)
  }
  return bi(`已看 ${progress.served} / ${progress.count} 页`, `Read ${progress.served} / ${progress.count} page(s)`)
}

function comparisonOf(hold: StockPrepRefreshHold) {
  return hold.candidates[0]?.comparison ?? hold.verification?.comparison ?? null
}

interface ComparisonRow { path: string; field: string; fieldId: string | null; before: string; after: string; status: string; statusText: string }

/** PR-9 (#6579 residual): a field id in words; an id outside the map (a pack column) reads 「其他列」 with the id apart. */
function fieldLabel(fieldId: string): { text: string; id: string | null } {
  const entry = stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_FIELD_PLAIN, fieldId)
  return entry ? { text: bi(entry.zh, entry.en), id: null } : { text: bi(STOCK_PREP_REFRESH_FIELD_OTHER.zh, STOCK_PREP_REFRESH_FIELD_OTHER.en), id: fieldId }
}

function comparisonRows(hold: StockPrepRefreshHold): ComparisonRow[] {
  const items = comparisonOf(hold)?.items
  if (!Array.isArray(items)) return []
  const rows: ComparisonRow[] = []
  for (const item of items) {
    const path = Array.isArray(item?.relativePath) && item.relativePath.length > 0 ? stockPrepRefreshCellText(item.relativePath) : bi('根', 'root')
    for (const [field, entry] of Object.entries(item?.fields ?? {})) {
      const status = typeof entry?.status === 'string' ? entry.status : ''
      const label = fieldLabel(field)
      rows.push({
        path,
        field: label.text,
        fieldId: label.id,
        before: stockPrepRefreshCellText(entry?.old),
        after: stockPrepRefreshCellText(entry?.new),
        status,
        // PR-7b (review N8): the column reads words; the token rides on the cell's data attribute only.
        statusText: status ? statusWords(STOCK_PREP_REFRESH_COMPARISON_STATUS_PLAIN, status) : '—',
      })
    }
  }
  return rows
}

interface ContentRow { field: string; fieldId: string | null; change: string; reason: string; reasonToken: string; reasonUnknown: boolean }

function contentRows(hold: StockPrepRefreshHold): ContentRow[] {
  const rows: ContentRow[] = []
  for (const change of hold.contentChanges ?? []) {
    // PR-9: why the content change was opened, in words (a token outside the map: 「未识别」 + the token apart).
    const reasonToken = typeof change?.reason === 'string' ? change.reason : ''
    const reasonEntry = stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_CONTENT_REASON_PLAIN, reasonToken)
    for (const [field, value] of Object.entries(change?.fields ?? {})) {
      const pair = value && typeof value === 'object' ? value as { before?: unknown; after?: unknown } : null
      const label = fieldLabel(field)
      rows.push({
        field: label.text,
        fieldId: label.id,
        change: pair && ('before' in pair || 'after' in pair) ? `${stockPrepRefreshCellText(pair.before)} → ${stockPrepRefreshCellText(pair.after)}` : stockPrepRefreshCellText(value),
        reason: reasonEntry ? bi(reasonEntry.zh, reasonEntry.en) : (reasonToken ? bi(STOCK_PREP_REFRESH_TOKEN_UNKNOWN.zh, STOCK_PREP_REFRESH_TOKEN_UNKNOWN.en) : '—'),
        reasonToken,
        reasonUnknown: Boolean(reasonToken) && !reasonEntry,
      })
    }
  }
  return rows
}

interface EvidenceObservation { text: string; rules: string[] }

function countText(value: unknown): string {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? String(value) : '—'
}

/**
 * PR-9 (#6579 residual): one demand observation in words — its role, 部件 (a value, PULL tier), the order lines (kept
 * as a root / dropped), the order quantity; the rule tokens are returned apart, each shown in its own <code>.
 */
function evidenceObservations(holdId: string): EvidenceObservation[] {
  const evidence = evidenceById[holdId] as { current?: { observations?: unknown[] } } | undefined
  const observations = Array.isArray(evidence?.current?.observations) ? evidence?.current?.observations ?? [] : []
  return observations.map((raw) => {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const role = stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_OBSERVATION_ROLE_PLAIN, typeof entry.role === 'string' ? entry.role : null)
    const parts = [
      role ? bi(role.zh, role.en) : bi('依据', 'evidence'),
      `${bi('部件', 'part')} ${stockPrepRefreshCellText(entry.componentSourceId)}`,
    ]
    if (entry.orderLines !== undefined) {
      parts.push(bi(
        `订单行 ${countText(entry.orderLines)} 条(保留为根 ${countText(entry.selected)} / 去掉 ${countText(entry.dropped)})`,
        `${countText(entry.orderLines)} order line(s) (kept as a root ${countText(entry.selected)} / dropped ${countText(entry.dropped)})`,
      ))
    }
    if (entry.orderQuantity !== undefined) parts.push(`${bi('订单数量', 'order quantity')} ${stockPrepRefreshCellText(entry.orderQuantity)}`)
    const rules = Array.isArray(entry.rules) ? entry.rules.filter((rule): rule is string => typeof rule === 'string' && rule.length > 0) : []
    return { text: parts.join(bi(',', ', ')), rules }
  })
}

function evidenceHistoryText(holdId: string): string {
  const evidence = evidenceById[holdId] as { history?: { status?: unknown } } | undefined
  const history = typeof evidence?.history?.status === 'string' ? evidence.history.status : 'history_unknown'
  // PR-7b (review N8): the history status in words, never the raw token inside the sentence.
  return statusWords(STOCK_PREP_REFRESH_HISTORY_PLAIN, history)
}

function detailText(continuationId: string): string {
  const detail = detailById[continuationId]
  if (!detail) return ''
  const header = detail.continuation
  // PR-7b (review N8): the relationship status in words.
  return `${bi('沿用关系', 'Relationship')}: ${statusWords(STOCK_PREP_REFRESH_CONTINUATION_STATUS_PLAIN, header.status)} · ${bi('版本', 'revision')} ${header.revision} · ${bi('成员', 'members')} ${Array.isArray(detail.members) ? detail.members.length : 0}`
}

// Invalidate synchronously, then read the fully updated set of props once.
const contextRead = ref(0)
watch([openedProjectNo, () => props.scope.tenantId, () => props.scope.workspaceId, () => props.api, expired], () => {
  generation += 1
  queueBusy.value = false
  clearValues()
  errorCode.value = null
  notice.value = null
  previewAgain.value = null
  recoveredBumped.value = null
  contextRead.value++
}, { flush: 'sync' })
watch(contextRead, () => {
  if (expired.value) emit('refresh-changed', null)
  else void reload()
}, { immediate: true })

onBeforeUnmount(() => {
  generation += 1
  clearValues()
})
</script>

<style scoped>
/* Type sizes, spacing and card treatment follow StockPreparationOperatorHome. */
.sp-refresh {
  --ms-border-1: var(--ms-border-light);
  --control: color-mix(in srgb, var(--ms-text-2) 30%, var(--ms-border-1));
  --blue: var(--ms-color-primary);
  --wash: color-mix(in srgb, var(--blue) 6%, var(--ms-bg-card));
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  color: var(--ms-text-1);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.sp-refresh :is(h2, h3, h4, p, ul, ol) { margin: 0; }
.sp-refresh__parents { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }

.sp-refresh__header { display: grid; gap: 6px; margin-bottom: 4px; }
.sp-refresh__header h2 { font-size: var(--ms-font-size-page-title); font-weight: 700; line-height: 1.35; }
.sp-refresh__lead { max-width: 52em; }
.sp-refresh__other { color: var(--ms-text-2); }

.sp-refresh__expired,
.sp-refresh__state,
.sp-refresh__hold,
.sp-refresh__deferred,
.sp-refresh__preview-again {
  box-sizing: border-box;
  min-width: 0;
  padding: var(--ms-space-4);
  border: 1px solid var(--ms-border-1);
  border-radius: 12px;
  background: var(--ms-bg-card);
}
.sp-refresh__state--empty { padding-block: 24px; text-align: center; }
.sp-refresh__state--empty .sp-refresh__button { margin-top: 16px; }

.sp-refresh__head,
.sp-refresh__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.sp-refresh__project { font-size: 15px; font-weight: 650; }
.sp-refresh__count { color: var(--sp-warning); font-weight: 600; }

.sp-refresh__note,
.sp-refresh__pages,
.sp-refresh__evidence { color: var(--ms-text-2); }
.sp-refresh__notice { padding: 10px 14px; border-radius: 8px; background: var(--wash); }
.sp-refresh__error { padding: 11px 14px; border-radius: 8px; background: color-mix(in srgb, var(--ms-color-danger) 8%, var(--ms-bg-card)); color: var(--sp-danger); }
.sp-refresh__error .sp-refresh__hint { color: var(--ms-text-1); }
.sp-refresh__warning { color: var(--ms-color-danger); }
.sp-refresh__hint { display: block; color: var(--ms-text-2); font-size: 13px; }
.sp-refresh__token { margin-inline: 4px; color: var(--ms-text-2); font-family: var(--ms-font-mono, monospace); font-size: 12px; word-break: break-all; }
.sp-refresh__part { font-weight: 500; }

.sp-refresh__button {
  min-height: var(--ms-control-height);
  padding: 4px 12px;
  border: 1px solid var(--control);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.sp-refresh__button:enabled:hover { border-color: var(--blue); color: var(--blue); }
.sp-refresh__button--tinted:enabled { border-color: transparent; background: color-mix(in srgb, var(--blue) 8%, var(--ms-bg-card)); color: var(--blue); }
.sp-refresh__button--primary:enabled,
.sp-refresh__button--primary:enabled:hover { border-color: var(--ms-color-primary); background: var(--ms-color-primary); color: #fff; }
/* A decision that is ready to send further up keeps the one solid button. */
.sp-refresh:has(:is(.sp-plan__button--primary, .sp-recovery__button--primary):enabled) .sp-refresh__next:enabled {
  border-color: transparent; background: color-mix(in srgb, var(--blue) 8%, var(--ms-bg-card)); color: var(--blue);
}
.sp-refresh__link,
.sp-refresh__inline-keep { padding: 3px 0; border: 0; background: transparent; color: var(--blue); font: inherit; font-size: 14px; text-align: start; cursor: pointer; }
.sp-refresh__inline-keep { display: block; }
.sp-refresh :is(.sp-refresh__link, .sp-refresh__inline-keep):enabled:hover { text-decoration: underline; }
.sp-refresh__button:disabled, .sp-refresh__link:disabled { opacity: .55; cursor: not-allowed; }
.sp-refresh__inline-keep:disabled { color: var(--ms-text-2); cursor: default; }
.sp-refresh :is(button, summary):focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }

.sp-refresh__holds { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 0; list-style: none; }
.sp-refresh__hold { display: flex; flex-direction: column; gap: 10px; }
.sp-refresh__hold:focus { outline: 2px solid var(--blue); outline-offset: 3px; scroll-margin-block-start: 16px; }
.sp-refresh__hold-title { font-size: var(--ms-font-size-section-title); font-weight: 650; }
.sp-refresh__hold > .sp-refresh__actions + .sp-refresh__actions { padding-top: 12px; border-top: 1px solid var(--ms-border-1); }

.sp-refresh__scroll { container: hold-table / inline-size; min-width: 0; overflow-x: auto; border: 1px solid var(--ms-border-1); border-radius: 8px; }
.sp-refresh__table { width: 100%; border-collapse: collapse; }
.sp-refresh__table :is(th, td) { padding: 9px 12px; border-top: 1px solid var(--ms-border-1); text-align: start; vertical-align: top; }
.sp-refresh__table th { border-top: 0; background: var(--ms-bg-page); color: var(--ms-text-2); font-weight: 500; white-space: nowrap; }
.sp-refresh__table td { min-width: 5em; }
.sp-refresh__table td[data-comparison-status='differs'] { color: var(--sp-warning); font-weight: 600; }
/* Before and now stay side by side on a phone instead of scrolling out of view. */
@container hold-table (max-width: 560px) {
  .sp-refresh__table, .sp-refresh__table tbody { display: block; }
  .sp-refresh__table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .sp-refresh__table tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; padding: 12px; border-top: 1px solid var(--ms-border-1); }
  .sp-refresh__table tr:first-child { border-top: 0; }
  .sp-refresh__table td { min-width: 0; padding: 0; border: 0; }
  .sp-refresh__table td::before { content: attr(data-label); display: block; color: var(--ms-text-2); font-size: 12px; font-weight: 400; }
}

.sp-refresh__deferred { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.sp-refresh__deferred > .sp-refresh__button { justify-self: start; }
.sp-refresh__deferred ul { padding: 0; list-style: none; }
.sp-refresh__deferred li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-block: 8px; border-top: 1px solid var(--ms-border-1); }
.sp-refresh__deferred-badge { display: inline-block; margin-inline-start: 8px; padding: 2px 8px; border-radius: 8px; background: color-mix(in srgb, var(--ms-color-warning) 14%, var(--ms-bg-card)); font-size: 13px; font-weight: 500; }
.sp-refresh__deferred-detail { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-weight: 600; }

.sp-refresh__preview-again { display: grid; justify-items: start; gap: 8px; border-color: var(--blue); }

.sp-refresh__end { display: grid; justify-items: start; gap: 6px; min-width: 0; margin: 4px 0 0; padding: 12px 14px; border: 1px solid var(--ms-border-1); border-radius: 10px; }
.sp-refresh__end legend { padding-inline: 6px; color: var(--ms-text-2); }
.sp-refresh__typed,
.sp-refresh__ack { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.sp-refresh__typed input {
  box-sizing: border-box;
  width: 230px;
  max-width: 100%;
  min-height: var(--ms-control-height);
  padding: 4px 10px;
  border: 1px solid var(--control);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
}

.sp-refresh__records { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px 14px; }
.sp-refresh__records > :has(.panel) { flex-basis: 100%; }
.sp-refresh__notes { color: var(--ms-text-2); }
.sp-refresh__notes > summary { width: fit-content; padding: 6px 0; cursor: pointer; }
.sp-refresh__notes > summary:hover { color: var(--blue); }
.sp-refresh__notes > div { display: grid; gap: 10px; margin-top: 6px; padding: 14px 16px; border: 1px solid var(--ms-border-1); border-radius: 10px; background: var(--ms-bg-card); }
</style>
