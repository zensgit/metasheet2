<template>
  <PageShell width="default">
    <PageHeader
      class="approval-detail__header"
      :title="headerTitle"
      back
      :back-label="backLabel"
      @back="goBack"
    >
      <template #actions>
        <!-- B3-13 打印/复制: display-only utilities — copy the key fields + link as a plain-text
             summary, or open the browser print dialog (the @media print block below hides the
             interactive chrome). Both hidden until the detail is loaded (nothing to copy/print). -->
        <el-button
          v-if="approval"
          plain
          class="approval-detail__hide-on-print"
          data-testid="approval-copy-summary-button"
          @click="handleCopySummary"
        >
          {{ t.copySummary }}
        </el-button>
        <el-button
          v-if="approval"
          plain
          class="approval-detail__hide-on-print"
          data-testid="approval-print-button"
          @click="handlePrint"
        >
          {{ t.print }}
        </el-button>
        <!-- G-B2-10: appears only after a successful approve/reject AND with another pending
             item available in the store list (deep-link entries with no list render nothing). -->
        <el-button
          v-if="showNextEntry && nextPendingApproval"
          type="primary"
          class="approval-detail__hide-on-print"
          data-testid="approval-next-pending"
          @click="goNextPending"
        >
          {{ t.nextPending }}
        </el-button>
      </template>
      <template v-if="approval" #meta>
        <strong v-if="isBatchPostComplete(approval)">{{ batchCompletedLabel(isZh) }}</strong>
        <StatusTag v-else v-bind="approvalStatusTagProps(approval)" />
        <!-- B1-03: 已等待 aging — glanceable next to the status tag, only while still pending. -->
        <el-tag
          v-if="approval.status === 'pending'"
          :type="waitChipType"
          size="large"
          effect="plain"
          data-testid="approval-wait-chip"
        >
          {{ waitingPhrase(waitChipLabel, isZh) }}
        </el-tag>
        <el-tag
          v-if="isInParallelRegion"
          type="warning"
          size="large"
          class="approval-detail__parallel-badge"
          effect="light"
        >
          {{ t.parallelInProgress }} · {{ parallelBranchNodeKeys.map(nodeLabel).join(' / ') }}
        </el-tag>
        <!-- B1-01: my-turn cue — the reader is an active assignee at the current node(s). -->
        <el-tag
          v-if="isMyTurn"
          type="success"
          size="large"
          effect="light"
          data-testid="approval-my-turn-badge"
        >
          {{ t.myTurn }}
        </el-tag>
      </template>
    </PageHeader>

    <!-- Round 4 (B15): this banner and the read-only refusal below it are ONE fact with one
         lifecycle. It renders while EITHER the shared error string is set (a rejected timeline
         fetch, a rejected verb, a list load) OR the displayed instance's last detail read is known
         to have failed — and while the latter holds it is NOT closable, so the refusal can never be
         dismissed into a silently disabled page with no way back. `store.error` is nulled by many
         writers (every loader's start, every verb's start, this alert's own dismiss); the latch is
         released only by a successful re-read or by leaving the instance, which is exactly when the
         controls come back. The 重新加载 inside it is the in-page recovery, and it is the ONLY retry
         affordance in this state — the 未找到该审批 block below renders only with no instance at all,
         which the latch state never is. -->
    <el-alert
      v-if="store.error || displayedInstanceLoadFailed"
      :title="store.error ?? t.reloadRequired"
      type="error"
      show-icon
      :closable="!displayedInstanceLoadFailed"
      class="approval-detail__error"
      data-testid="approval-detail-error-banner"
      @close="store.error = null"
    >
      <template #default>
        <el-button type="primary" link data-testid="approval-detail-retry" @click="retryLoad">{{ t.reload }}</el-button>
      </template>
    </el-alert>

    <div v-loading="store.loading && !!approval" class="approval-detail__content-wrapper">
      <!-- UF-8 (design-lock §3.6): first paint only — no `approval` yet AND still loading. Once
           data arrives, `v-loading` above takes over for subsequent refreshes. B3-13: the two
           inline el-skeleton blocks (3-row form + 6-row timeline) moved verbatim into the shared
           AsyncStateBlock; same texture, one reusable renderer. -->
      <AsyncStateBlock
        v-if="!approval && detailPending"
        state="loading"
        :skeleton-rows="[3, 6]"
        data-testid="detail-skeleton"
      />
      <!-- B3-13 空态 CTA: deep link to a deleted/foreign/unreachable instance previously rendered
           a BLANK content area (only the top error alert). `getApproval` either resolves a DTO or
           throws, so "not loading and still no approval" IS the not-found/failed-load state. -->
      <AsyncStateBlock
        v-else-if="!approval"
        state="empty"
        :title="t.notFoundTitle"
        :hint="t.notFoundHint"
        data-testid="detail-not-found"
      >
        <template #action>
          <el-button type="primary" data-testid="approval-not-found-retry" @click="retryLoad">
            {{ t.reload }}
          </el-button>
          <el-button data-testid="approval-not-found-back" @click="goBack">{{ backLabel }}</el-button>
        </template>
      </AsyncStateBlock>
      <div v-if="approval" class="approval-detail__body">
        <!-- Left: form snapshot -->
        <div ref="formSectionRef" class="approval-detail__form" data-testid="approval-detail-form-section">
          <h2>{{ t.formInfo }}</h2>
          <p v-if="attendanceZoneHint" class="approval-detail__zone-hint" data-attendance-company-zone-hint>{{ attendanceZoneHint }}</p>
          <div class="approval-detail__meta">
            <div class="approval-detail__meta-item">
              <span class="approval-detail__label">{{ t.metaRequestNo }}</span>
              <span>{{ approval.requestNo ?? '-' }}</span>
            </div>
            <div class="approval-detail__meta-item">
              <span class="approval-detail__label">{{ t.metaRequester }}</span>
              <span>{{ approval.requester?.name ?? '-' }}</span>
            </div>
            <div class="approval-detail__meta-item">
              <span class="approval-detail__label">{{ t.metaDepartment }}</span>
              <span>{{ approval.requester?.department ?? '-' }}</span>
            </div>
            <div class="approval-detail__meta-item">
              <span class="approval-detail__label">{{ t.metaCreatedAt }}</span>
              <span>{{ formatDate(approval.createdAt) }}</span>
            </div>
            <div v-if="(approval.totalSteps ?? 0) > 0" class="approval-detail__meta-item">
              <span class="approval-detail__label">{{ t.metaProgress }}</span>
              <span>{{ approval.currentStep ?? '-' }} / {{ approval.totalSteps ?? '-' }}</span>
            </div>
          </div>

          <StockPrepFlowContext v-if="approval.stockPreparationHandoffId" :key="approval.id" :instance-id="approval.id" :is-zh="isZh" />
          <BatchPostProgress v-if="approval.batchPost" :posts="approval.batchPost.postProgress" :is-zh="isZh" />
          <BatchPushContext v-if="showBatchSource(approval, currentUserId)" :key="approval.id" :instance-id="approval.id" :is-zh="isZh" :version="approval.version" />
          <section v-if="personalSubmissions.length" class="approval-detail__responses" data-testid="approval-independent-results">
            <h3>{{ t.independentResponses }}</h3>
            <div v-for="result in personalSubmissions" :key="JSON.stringify([result.nodeKey, result.entryEpoch, result.actorId])">
              <strong>{{ historyActorName(result) }}</strong>
              <span class="approval-detail__label"> · {{ t.independentRound.replace('{round}', String(result.entryEpoch)) }}</span>
              <div v-for="field in result.fields" :key="field.key" class="approval-detail__field">
                <span class="approval-detail__label">{{ field.label }}</span>
                <span>{{ field.value }}</span>
              </div>
            </div>
          </section>
          <el-divider />

          <div v-if="approval.formSnapshot" class="approval-detail__snapshot">
            <!-- B1-02: humanized scalar fields — ordered + labeled via the frozen formSchema
                 (buildDisplayFields), so readers see field labels and option labels instead of
                 raw machine keys/values. `detail` fields are excluded here; they keep rendering
                 via the detailTables loop below, unchanged. -->
            <template v-for="field in displayFields" :key="field.key">
              <div class="approval-detail__field">
                <span class="approval-detail__label">{{ field.label }}</span>
                <span>{{ field.value }}</span>
              </div>
              <template v-if="field.key === lastRequestedTimeKey">
                <!-- Company-zone display (owner ruling 2026-12-17): a request saved in another zone states
                     that zone directly under the requested times, never silently; then the requested times
                     in the organization's additional display zones. -->
                <p v-if="attendanceRequestZoneLine" class="approval-detail__zone-hint" data-attendance-request-zone>{{ attendanceRequestZoneLine }}</p>
                <AttendanceOtherZonesLine class="approval-detail__other-zones" :items="attendanceRequestOtherZones" :is-zh="isZh" />
              </template>
            </template>
            <!-- B3-07 §8 (#4195): attachments frozen into the snapshot as an ordered id array,
                 resolved BY THE FROZEN ID through the shared pure resolver (desktop/mobile parity).
                 A ref whose row is gone/soft-deleted renders as a tombstone — never a silent swap to
                 a different file; a ref on a field hidden at the active node is omitted by the server
                 and so renders as nothing at all (redaction inheritance, G7). Downloads go through
                 the auth-proxied endpoint only. -->
            <div
              v-for="group in attachmentFields"
              :key="`att_${group.fieldId}`"
              class="approval-detail__field"
              data-testid="approval-detail-attachments"
            >
              <span class="approval-detail__label">{{ group.label }}</span>
              <ul class="approval-detail__attachments">
                <li v-for="ref in group.refs" :key="ref.id">
                  <span v-if="ref.tombstone" class="approval-detail__attachment-tombstone">{{ t.attachmentDeleted }}</span>
                  <template v-else>
                    <a
                      v-if="ref.downloadUrl"
                      :href="ref.downloadUrl"
                      data-testid="approval-attachment-download"
                      @click.prevent="handleAttachmentDownload(ref)"
                    >{{ ref.fileName }}</a>
                    <span v-else class="approval-detail__attachment-unavailable">{{ t.attachmentUnavailable }}</span>
                    <span v-if="formatAttachmentSize(ref.sizeBytes)" class="approval-detail__attachment-size">
                      {{ formatAttachmentSize(ref.sizeBytes) }}
                    </span>
                  </template>
                </li>
              </ul>
            </div>
            <!-- detail / sub-form (明细): render the frozen rows × columns as a read-only
                 table driven by the instance's FROZEN formSchema columns (never the live
                 template). -->
            <div
              v-for="(table, key) in detailTables"
              :key="key"
              class="approval-detail__field"
            >
              <span class="approval-detail__label">{{ key }}</span>
              <el-table
                :data="table.rows"
                border
                size="small"
                class="approval-detail__detail-table"
              >
                <el-table-column
                  v-for="column in table.columns"
                  :key="column.id"
                  :label="column.label"
                >
                  <template #default="{ row }">
                    {{ formatFieldValue(row.cells[column.id], column) }}
                  </template>
                </el-table-column>
              </el-table>
            </div>
          </div>
          <el-empty v-else :description="t.noFormData" :image-size="80" />
        </div>

        <!-- Right: history timeline -->
        <div ref="timelineSectionRef" class="approval-detail__timeline">
          <!-- UI-6 (master §4 UI-6 / P5): anchor-style section nav — chrome only, no new
               action/verb/dialog. Desktop-only (mobile keeps current behavior unchanged);
               each tab just scrolls the already-rendered region into view, it never fetches,
               dispatches a store action, or hides an existing testid. -->
          <nav
            v-if="!isMobileLayout"
            class="approval-detail__detail-tabs"
            data-testid="approval-detail-tabs"
            :aria-label="t.sectionNav"
          >
            <button
              type="button"
              class="approval-detail__detail-tab"
              :class="{ 'approval-detail__detail-tab--active': activeDetailTab === 'form' }"
              data-testid="approval-detail-tab-info"
              @click="scrollToDetailSection('form')"
            >
              {{ t.tabInfo }}
            </button>
            <button
              type="button"
              class="approval-detail__detail-tab"
              :class="{ 'approval-detail__detail-tab--active': activeDetailTab === 'record' }"
              data-testid="approval-detail-tab-record"
              @click="scrollToDetailSection('record')"
            >
              {{ t.tabRecord }}
            </button>
            <button
              type="button"
              class="approval-detail__detail-tab"
              :class="{ 'approval-detail__detail-tab--active': activeDetailTab === 'comments' }"
              data-testid="approval-detail-tab-comments"
              @click="scrollToDetailSection('comments')"
            >
              {{ t.tabComments }}
            </button>
          </nav>
          <h2>{{ t.flow }}</h2>
          <!-- UI-6: 审批记录 view toggle — timeline (default, byte-for-byte the pre-existing
               markup below) vs a compact audit-derived table projection. Both read the SAME
               already-fetched `store.history` array; switching never fetches or dispatches. -->
          <div
            v-if="!isMobileLayout"
            class="approval-detail__record-toggle"
            data-testid="approval-detail-record-toggle"
          >
            <button
              type="button"
              class="approval-detail__record-toggle-btn"
              :class="{ 'approval-detail__record-toggle-btn--active': recordView === 'timeline' }"
              data-testid="approval-detail-record-view-timeline"
              @click="recordView = 'timeline'"
            >
              {{ t.viewTimeline }}
            </button>
            <button
              type="button"
              class="approval-detail__record-toggle-btn"
              :class="{ 'approval-detail__record-toggle-btn--active': recordView === 'table' }"
              data-testid="approval-detail-record-view-table"
              @click="recordView = 'table'"
            >
              {{ t.viewTable }}
            </button>
          </div>
          <div v-if="recordView === 'table' && !isMobileLayout && store.history.length" class="approval-detail__record-table" data-testid="approval-detail-record-table">
            <el-table :data="recordTableRows" border size="small">
              <el-table-column :label="t.colNode">
                <template #default="{ row }">{{ row.nodeName }}</template>
              </el-table-column>
              <el-table-column :label="t.colApprover">
                <template #default="{ row }">{{ row.actorName }}</template>
              </el-table-column>
              <el-table-column :label="t.colResult">
                <template #default="{ row }">
                  <div class="approval-detail__record-result">
                    <span>{{ row.resultLabel }}</span>
                    <span v-if="row.timestamp" class="approval-detail__record-time">{{ formatDate(row.timestamp) }}</span>
                  </div>
                  <div v-if="hasRecordTableBadgeMetadata(row.metadata, row.action)" class="approval-detail__timeline-meta">
                    <span v-if="row.metadata?.autoApproved" class="approval-detail__meta-badge approval-detail__meta-badge--auto">{{ t.autoApproved }}</span>
                    <span v-if="row.metadata?.approvalMode" class="approval-detail__meta-badge">
                      {{ approvalModeText(row.metadata.approvalMode as string) }}
                    </span>
                    <span v-if="row.metadata?.aggregateComplete && row.metadata?.approvalMode === 'all'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.allApprovedComplete }}</span>
                    <span v-if="row.metadata?.aggregateComplete && row.metadata?.approvalMode === 'any'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.anyApprovedComplete }}</span>
                    <span v-if="cancelledAssigneesLabel(row.metadata)" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                      {{ cancelledAssigneesLabel(row.metadata) }}
                    </span>
                    <span v-if="row.action === 'sign' && row.metadata?.autoCancelled" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                      {{ overriddenByText(row.metadata?.aggregateCancelledBy) }}
                    </span>
                    <span v-if="row.action === 'return' && row.metadata?.targetNodeKey" class="approval-detail__meta-badge approval-detail__meta-badge--return">
                      {{ returnedToText(nodeLabel(row.metadata.targetNodeKey as string)) }}
                    </span>
                  </div>
                </template>
              </el-table-column>
            </el-table>
          </div>
          <template v-else-if="store.history.length">
            <!-- Parallel gateway (并行分支): cluster history entries under
                 each branch's approval-node key so reviewers can trace
                 per-branch decisions without re-reading the full timeline. -->
            <template v-if="isInParallelRegion && timelineBranchGroups.length">
              <div
                v-for="group in timelineBranchGroups"
                :key="group.key"
                class="approval-detail__timeline-group"
              >
                <div class="approval-detail__timeline-group-header">
                  <span class="approval-detail__timeline-group-label">
                    {{ group.label }}
                  </span>
                  <span class="approval-detail__timeline-group-count">
                    {{ groupCountText(group.items.length) }}
                  </span>
                </div>
                <el-timeline>
                  <el-timeline-item
                    v-for="item in group.items"
                    :key="item.id"
                    :type="timelineItemType(item.action, item.toStatus)"
                    :icon="timelineIcon(item.action, item.metadata)"
                    :hollow="item.toStatus === 'pending'"
                    size="large"
                    :timestamp="item.occurredAt ? formatDate(item.occurredAt) : '-'"
                    placement="top"
                  >
                    <div class="approval-detail__timeline-content">
                      <div class="approval-detail__timeline-header">
                        <span class="approval-detail__actor-avatar" aria-hidden="true">{{ actorInitial(item) }}</span><strong>{{ historyActorName(item) }}</strong>
                        <el-tag :type="timelineActionTagType(item.action, item.metadata)" size="small">
                          {{ actionLabel(item.action, item.metadata) }}
                        </el-tag>
                      </div>
                      <p v-if="item.comment" class="approval-detail__timeline-comment">
                        {{ item.comment }}
                      </p>
                      <!-- Lock-9 OD-L9-10(a): process attachments staged on THIS comment action. -->
                      <ul
                        v-if="processAttachmentRefsForHistoryItem(item).length > 0"
                        class="approval-detail__attachments"
                        data-testid="approval-timeline-process-attachments"
                      >
                        <li v-for="ref in processAttachmentRefsForHistoryItem(item)" :key="ref.id">
                          <span v-if="ref.tombstone" class="approval-detail__attachment-tombstone">{{ t.attachmentDeleted }}</span>
                          <template v-else>
                            <a
                              v-if="ref.downloadUrl"
                              :href="ref.downloadUrl"
                              data-testid="approval-timeline-attachment-download"
                              @click.prevent="handleAttachmentDownload(ref)"
                            >{{ ref.fileName }}</a>
                            <span v-else class="approval-detail__attachment-unavailable">{{ t.attachmentUnavailable }}</span>
                            <span v-if="formatAttachmentSize(ref.sizeBytes)" class="approval-detail__attachment-size">
                              {{ formatAttachmentSize(ref.sizeBytes) }}
                            </span>
                          </template>
                        </li>
                      </ul>
                      <div v-if="hasTimelineMetadata(item.metadata)" class="approval-detail__timeline-meta">
                        <span v-if="item.metadata?.autoApproved" class="approval-detail__meta-badge approval-detail__meta-badge--auto">{{ t.autoApproved }}</span>
                        <span v-if="item.metadata?.approvalMode" class="approval-detail__meta-badge">
                          {{ approvalModeText(item.metadata.approvalMode as string) }}
                        </span>
                        <span v-if="item.metadata?.aggregateComplete && item.metadata?.approvalMode === 'all'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.allApprovedComplete }}</span>
                        <span v-if="item.metadata?.aggregateComplete && item.metadata?.approvalMode === 'any'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.anyApprovedComplete }}</span>
                        <span v-if="cancelledAssigneesLabel(item.metadata)" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                          {{ cancelledAssigneesLabel(item.metadata) }}
                        </span>
                        <span v-if="item.action === 'sign' && item.metadata?.autoCancelled" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                          {{ overriddenByText(item.metadata?.aggregateCancelledBy) }}
                        </span>
                        <span v-if="item.action === 'return' && item.metadata?.targetNodeKey" class="approval-detail__meta-badge approval-detail__meta-badge--return">
                          {{ returnedToText(nodeLabel(item.metadata.targetNodeKey as string)) }}
                        </span>
                        <span v-if="item.metadata?.nodeKey" class="approval-detail__meta-badge">
                          {{ nodeText(nodeLabel(item.metadata.nodeKey as string)) }}
                        </span>
                      </div>
                    </div>
                  </el-timeline-item>
                </el-timeline>
              </div>
            </template>
            <el-timeline v-else>
              <el-timeline-item
                v-for="item in store.history"
                :key="item.id"
                :type="timelineItemType(item.action, item.toStatus)"
                :icon="timelineIcon(item.action, item.metadata)"
                :hollow="item.toStatus === 'pending'"
                size="large"
                :timestamp="item.occurredAt ? formatDate(item.occurredAt) : '-'"
                placement="top"
              >
                <div class="approval-detail__timeline-content">
                  <div class="approval-detail__timeline-header">
                    <span class="approval-detail__actor-avatar" aria-hidden="true">{{ actorInitial(item) }}</span><strong>{{ historyActorName(item) }}</strong>
                    <el-tag :type="timelineActionTagType(item.action, item.metadata)" size="small">
                      {{ actionLabel(item.action, item.metadata) }}
                    </el-tag>
                  </div>
                  <p v-if="item.comment" class="approval-detail__timeline-comment">
                    {{ item.comment }}
                  </p>
                  <!-- Lock-9 OD-L9-10(a): process attachments staged on THIS comment action. -->
                  <ul
                    v-if="processAttachmentRefsForHistoryItem(item).length > 0"
                    class="approval-detail__attachments"
                    data-testid="approval-timeline-process-attachments"
                  >
                    <li v-for="ref in processAttachmentRefsForHistoryItem(item)" :key="ref.id">
                      <span v-if="ref.tombstone" class="approval-detail__attachment-tombstone">{{ t.attachmentDeleted }}</span>
                      <template v-else>
                        <a
                          v-if="ref.downloadUrl"
                          :href="ref.downloadUrl"
                          data-testid="approval-timeline-attachment-download"
                          @click.prevent="handleAttachmentDownload(ref)"
                        >{{ ref.fileName }}</a>
                        <span v-else class="approval-detail__attachment-unavailable">{{ t.attachmentUnavailable }}</span>
                        <span v-if="formatAttachmentSize(ref.sizeBytes)" class="approval-detail__attachment-size">
                          {{ formatAttachmentSize(ref.sizeBytes) }}
                        </span>
                      </template>
                    </li>
                  </ul>
                  <div v-if="hasTimelineMetadata(item.metadata)" class="approval-detail__timeline-meta">
                    <span v-if="item.metadata?.autoApproved" class="approval-detail__meta-badge approval-detail__meta-badge--auto">{{ t.autoApproved }}</span>
                    <span v-if="item.metadata?.approvalMode" class="approval-detail__meta-badge">
                      {{ approvalModeText(item.metadata.approvalMode as string) }}
                    </span>
                    <span v-if="item.metadata?.aggregateComplete && item.metadata?.approvalMode === 'all'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.allApprovedComplete }}</span>
                    <span v-if="item.metadata?.aggregateComplete && item.metadata?.approvalMode === 'any'" class="approval-detail__meta-badge approval-detail__meta-badge--complete">{{ t.anyApprovedComplete }}</span>
                    <span v-if="cancelledAssigneesLabel(item.metadata)" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                      {{ cancelledAssigneesLabel(item.metadata) }}
                    </span>
                    <span v-if="item.action === 'sign' && item.metadata?.autoCancelled" class="approval-detail__meta-badge approval-detail__meta-badge--cancelled">
                      {{ overriddenByText(item.metadata?.aggregateCancelledBy) }}
                    </span>
                    <span v-if="item.action === 'return' && item.metadata?.targetNodeKey" class="approval-detail__meta-badge approval-detail__meta-badge--return">
                      {{ returnedToText(nodeLabel(item.metadata.targetNodeKey as string)) }}
                    </span>
                    <span v-if="item.metadata?.nodeKey" class="approval-detail__meta-badge">
                      {{ nodeText(nodeLabel(item.metadata.nodeKey as string)) }}
                    </span>
                  </div>
                </div>
              </el-timeline-item>
            </el-timeline>
          </template>
          <el-empty v-else :description="t.noHistory" :image-size="80" />

          <!-- UX B2-08: current handler + upcoming nodes — synthesized (NOT real history rows),
               appended at the END of the timeline so a requester can see who it's stuck with and
               what's next, not just what already happened. Deliberately NOT built from
               `<el-timeline-item>` — its own lightweight dot+line rail instead — so it stays
               visually distinct (upcoming = greyed) and never perturbs the real history item
               count above. -->
          <div
            v-if="currentHandlerEntries.length > 0 || upcomingTimelineNodes.length > 0"
            class="approval-detail__timeline-upcoming"
            data-testid="approval-timeline-upcoming-section"
          >
            <div
              v-for="entry in currentHandlerEntries"
              :key="`current-${entry.assignmentId}`"
              class="approval-detail__timeline-upcoming-item approval-detail__timeline-upcoming-item--current"
              data-testid="approval-current-handler-item"
            >
              <span class="approval-detail__timeline-upcoming-dot" />
              <span v-if="entry.seatNamesWithheld" class="approval-detail__timeline-upcoming-text">
                {{ entry.label }} · {{ waitingPhrase(entry.wait, isZh) }}
              </span>
              <span v-else class="approval-detail__timeline-upcoming-text">
                {{ currentHandlerText(entry.label) }} · {{ waitingPhrase(entry.wait, isZh) }}
              </span>
            </div>
            <div
              v-for="node in upcomingTimelineNodes"
              :key="`upcoming-${node.key}`"
              class="approval-detail__timeline-upcoming-item approval-detail__timeline-upcoming-item--future"
              :class="{ 'approval-detail__timeline-upcoming-item--conditional': node.isConditional }"
              data-testid="approval-upcoming-node-item"
            >
              <span class="approval-detail__timeline-upcoming-dot" />
              <span class="approval-detail__timeline-upcoming-text">
                <strong>{{ node.name }}</strong>
                <span class="approval-detail__timeline-upcoming-summary">{{ node.assigneeSummary }}</span>
              </span>
            </div>
          </div>
        </div>

        <!-- 全文评论 (S3b): the shared comments kit, wired to the S2 approval-comments endpoints.
             Own sibling section, FULL-WIDTH (grid-column 1/-1, see the stylesheet below) below the
             two-column 审批详情/审批记录 row — same "anchor-style nav scrolls an always-rendered
             region" convention as those two, so the scroll ref target exists on first click; the
             PANEL ITSELF only mounts (and only then makes its first fetch) once
             `commentsActivated` flips true — see scrollToDetailSection. Placed AFTER, not
             between, `.approval-detail__form`/`.approval-detail__timeline` in DOM order — a
             three-item child of a 2-column `grid-auto-flow: row` (sparse, non-dense) grid placed
             BETWEEN them would instead push the timeline into the form's own column on a second
             row, since a later full-span item cannot backfill an earlier skipped cell under
             sparse packing.

             `:key="route.params.id"` (gate finding P2-2, 2026-08-22): a 下一条 / deep-link
             navigation changes `route.params.id` in place without unmounting this element. Without
             the key, the SAME `ApprovalCommentsPanel` instance survived that navigation and its
             `watch(() => props.instanceId, activate)` re-activated in place; if the OLD instance's
             in-flight `listComments`/mention-candidates fetch settled AFTER the new instance's,
             the stale response overwrote the composable's `comments.value` with the WRONG
             instance's data (constructed race, confirmed: DOM showed instance A's comments while
             `route.params.id` was already B). Keying on the route param forces a full
             unmount+remount on every instance change, so a slower, now-orphaned fetch resolves
             into a composable/`comments` ref nothing renders — the race is structurally
             unreachable rather than patched with a generation counter. -->
        <div v-if="!isMobileLayout" ref="commentsSectionRef" class="approval-detail__comments" data-testid="approval-detail-comments-section">
          <h2>{{ t.tabComments }}</h2>
          <ApprovalCommentsPanel
            v-if="commentsActivated"
            :key="(route.params.id as string)"
            :instance-id="(route.params.id as string)"
            :current-user-id="currentUserId"
            :timestamp-formatter="isAttendanceSourcedApproval ? formatDate : null"
          />
        </div>
      </div>

      <!-- Action bar -->
      <div v-if="approval" class="approval-detail__actions">
        <template v-if="isAttendanceSourcedApproval">
          <span>{{ attendanceRequestIdOf(approval) ? t.attendanceDecisionHint : t.attendanceRequestMissing }}</span>
          <el-button
            v-if="canOpenAttendance"
            type="primary"
            :disabled="!actionsEnabled"
            data-testid="approval-open-attendance"
            @click="openAttendanceRequest"
          >
            {{ approval.status === 'pending' && canDecideAttendance && canDecideCurrentNode ? t.handleInAttendance : t.openAttendanceRequests }}
          </el-button>
        </template>
        <template v-if="approval.status === 'pending'">
          <!-- B3-13 按动作 loading: every action button binds to `inFlightAction === '<its own
               action>'` instead of the store-global `loading` flag, so only the button whose
               request is actually in flight spins/disables — the rest of the bar stays usable
               (and a detail/history refresh no longer spins the whole bar). -->
          <div class="approval-detail__actions-primary">
            <BatchFillLink v-if="approval.batchPost?.postLabel && actionsEnabled && canAct" :row="approval" :is-zh="isZh" />
            <el-button
              v-if="canHandle"
              type="primary"
              :loading="inFlightAction === 'handle'"
              :disabled="!actionsEnabled"
              data-testid="approval-handle-button"
              @click="openActionDialog('handle')"
            >
              {{ t.handle }}
            </el-button>
            <el-button
              v-if="canDecidePrimary"
              type="success"
              :loading="inFlightAction === 'approve'"
              :disabled="!actionsEnabled"
              data-testid="approval-approve-button"
              @click="openActionDialog('approve')"
            >
              {{ t.approve }}
            </el-button>
            <el-button
              v-if="canDecidePrimary"
              type="danger"
              :loading="inFlightAction === 'reject'"
              :disabled="!actionsEnabled"
              data-testid="approval-reject-button"
              @click="openActionDialog('reject')"
            >
              {{ t.reject }}
            </el-button>
          </div>
          <div class="approval-detail__actions-secondary">
            <!-- T3-1 v0 (ballot Q8): the deferred action set —
                 退回/转交/加签/减签/催办/撤回 — is desktop-only. The mobile
                 surface exposes approve/reject/comment only, so each deferred
                 control is additionally gated on `!isMobileLayout`. 评论 stays
                 visible on both surfaces. -->
            <el-button
              v-if="canDecide && !isHandlerNode && !isMobileLayout && returnableNodes.length > 0 && allowReturn"
              type="warning"
              :loading="inFlightAction === 'return'"
              :disabled="!actionsEnabled"
              data-testid="approval-return-button"
              @click="openReturnDialog"
            >
              {{ t.return }}
            </el-button>
            <el-button
              v-if="canDecide && !isMobileLayout && allowTransfer"
              type="warning"
              :loading="inFlightAction === 'transfer'"
              :disabled="!actionsEnabled"
              data-testid="approval-transfer-button"
              @click="openTransferDialog"
            >
              {{ t.transfer }}
            </el-button>
            <!-- P1-B 加签: pull additional co-signer(s) into the current node. -->
            <el-button
              v-if="canDecide && !isHandlerNode && !isMobileLayout && allowAddSign"
              type="primary"
              plain
              :loading="inFlightAction === 'add_sign'"
              :disabled="!actionsEnabled"
              data-testid="approval-add-sign-button"
              @click="openAddSignDialog"
            >
              {{ t.addSign }}
            </el-button>
            <!-- P1-B 减签: remove a previously add-signed co-signer at the
                 current node. Only shown when at least one such row exists. -->
            <el-button
              v-if="canDecide && !isHandlerNode && !isMobileLayout && reducibleAssignees.length > 0 && allowReduceSign"
              type="primary"
              plain
              :loading="inFlightAction === 'reduce_sign'"
              :disabled="!actionsEnabled"
              data-testid="approval-reduce-sign-button"
              @click="openReduceSignDialog"
            >
              {{ t.reduceSign }}
            </el-button>
            <!-- Wave 2 WP3 slice 1: 催办. Visible only for the requester on
                 a pending instance; server-side rate-limits to once per hour
                 per user per instance (429 → surfaced as a friendly toast). -->
            <el-button
              v-if="isRequester && !isMobileLayout"
              type="primary"
              plain
              :loading="remindLoading"
              :disabled="!actionsEnabled"
              data-testid="approval-remind-button"
              @click="handleRemind"
            >
              <el-icon class="ms-mr-4"><Bell /></el-icon>{{ t.remind }}
            </el-button>
            <!-- B3-13 撤回策略感知: the instance policy snapshot's `allowRevoke` (frozen from the
                 published runtime graph at creation; enforced fail-closed server-side with a 409
                 APPROVAL_REVOKE_DISABLED) finally gates the affordance — a 撤回-disabled template
                 no longer shows a button that can only fail at click time. Strict `=== true`
                 check via `allowRevoke` below: absent/legacy/null policy hides it (fail-closed,
                 mirroring the backend default-deny for instances without a runtime graph). -->
            <el-popconfirm
              v-if="isRequester && !isMobileLayout && allowRevoke && !isAttendanceSourcedApproval"
              :title="t.revokeConfirmTitle"
              :confirm-button-text="t.confirm"
              :cancel-button-text="t.cancel"
              @confirm="handleRevoke"
            >
              <template #reference>
                <el-button
                  type="info"
                  :loading="inFlightAction === 'revoke'"
                  :disabled="!actionsEnabled"
                  data-testid="approval-revoke-button"
                >
                  {{ t.revoke }}
                </el-button>
              </template>
            </el-popconfirm>
            <el-button
              plain
              :loading="inFlightAction === 'comment'"
              :disabled="!actionsEnabled"
              data-testid="approval-comment-button"
              @click="openCommentDialog"
            >
              {{ t.comment }}
            </el-button>
          </div>
        </template>
        <template v-else>
          <el-alert
            :title="isBatchPostComplete(approval) ? batchCompletedLabel(isZh) : t.ended"
            type="info"
            show-icon
            :closable="false"
            class="ms-flex-1"
          />
          <!-- UX B2-13: 再次提交 — own+terminal (rejected/revoked/cancelled) only; see
               `canResubmit`/`handleResubmit`. -->
          <el-button
            v-if="canResubmit"
            type="primary"
            data-testid="approval-resubmit-button"
            @click="handleResubmit"
          >
            {{ t.resubmit }}
          </el-button>
        </template>
      </div>
    </div>

    <!-- Approve / Reject / Handle dialog -->
    <el-dialog
      v-model="actionDialogVisible"
      :title="actionDialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="ACTION_DIALOG_TEST_ID"
      @keydown.tab="trapMemberActionDialogFocus"
      @opened="focusActionComment"
    >
      <!-- B1-04: dialog-scoped failure message — the server's own reason, kept in place of a
           generic toast so the reader learns WHY without losing the dialog/typed comment. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-alert
        v-if="currentAction === 'handle' && !handlerContextCurrent"
        :title="t.handlerContextChanged"
        type="warning"
        :closable="false"
        data-testid="approval-handler-context-changed"
      />
      <el-form>
        <p v-if="currentAction === 'handle' && approval?.handlerWorkMode === 'independent' && handlerContextCurrent">
          {{ t.independentResponseHint }}
        </p>
        <ApprovalHandlerFields
          v-if="currentAction === 'handle' && handlerContextCurrent"
          v-model="handlerWrites"
          :schema="approval?.formSchema"
          :snapshot="approval?.formSnapshot"
          :independent="approval?.handlerWorkMode === 'independent'"
          :field-access="approval?.fieldAccess"
          :current-user-id="currentUserId"
          :disabled="!actionsEnabled || inFlightAction !== null"
        />
        <el-form-item :label="actionCommentLabel">
          <!-- B1-05: quick phrases — this user's recently-used phrases first, then the fixed
               preset list for 通过/驳回. Clicking a chip fills (or appends to) the textarea;
               free-typed text is never remembered, only a submitted phrase that exactly
               matches one of these chips (see `rememberQuickPhraseIfOffered`). -->
          <div v-if="quickPhraseChips.length > 0" class="approval-detail__quick-phrases">
            <el-tag
              v-for="(phrase, index) in quickPhraseChips"
              :key="phrase"
              class="approval-detail__quick-phrase-chip"
              effect="plain"
              :data-testid="`approval-quick-phrase-${index}`"
              @click="applyQuickPhrase(phrase)"
            >
              {{ phrase }}
            </el-tag>
          </div>
          <el-input
            ref="actionCommentInputRef"
            v-model="actionComment"
            type="textarea"
            :rows="3"
            :placeholder="actionCommentPlaceholder"
            :aria-label="actionCommentLabel"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="actionDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          :type="currentAction === 'handle' ? 'primary' : currentAction === 'approve' ? 'success' : 'danger'"
          :loading="inFlightAction === currentAction"
          :disabled="actionConfirmDisabled || !actionsEnabled"
          data-testid="approval-action-dialog-confirm"
          @click="submitAction"
        >
          {{ t.confirm }}
        </el-button>
      </template>
    </el-dialog>

    <!-- Transfer dialog -->
    <el-dialog
      v-model="transferDialogVisible"
      :title="grammar.transfer.dialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="grammar.transfer.dialogTestId"
      @keydown.tab="trapMemberActionDialogFocus"
    >
      <!-- P5-C-1: same dialog-scoped failure grammar as approve/reject/comment above — the
           non-policy branch of `handleMemberActionFailure` now renders here instead of a toast
           (see that function's doc comment); a policy denial still toasts + closes the dialog. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-form>
        <el-form-item :label="t.transferTo">
          <ApprovalUserPicker
            :model-value="transferUserId || null"
            :placeholder="t.transferPickerPlaceholder"
            :aria-label="t.transferTo"
            @update:model-value="transferUserId = $event ?? ''"
          />
        </el-form-item>
        <el-form-item :label="grammar.transfer.commentLabel">
          <el-input
            v-model="actionComment"
            type="textarea"
            :rows="grammar.transfer.commentRows"
            :placeholder="grammar.transfer.commentPlaceholder"
            :aria-label="grammar.transfer.commentLabel"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="transferDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          type="warning"
          :loading="inFlightAction === 'transfer'"
          :disabled="!transferUserId || !actionsEnabled"
          data-testid="approval-transfer-submit"
          @click="submitTransfer"
        >
          {{ grammar.transfer.confirmLabel }}
        </el-button>
      </template>
    </el-dialog>

    <!-- P1-B 加签 dialog -->
    <el-dialog
      v-model="addSignDialogVisible"
      :title="grammar.add_sign.dialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="grammar.add_sign.dialogTestId"
      @keydown.tab="trapMemberActionDialogFocus"
    >
      <!-- P5-C-1: same dialog-scoped failure grammar as approve/reject/comment above. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-form>
        <el-form-item :label="t.addSignUsers">
          <!-- P1-B 加签 target picker: ApprovalUserPicker is single-select by design (v-model one
               id), so multi-target add-sign uses a REPEATED-PICK pattern instead of a multi-select
               dropdown — pick one, it lands as a removable chip below, the picker resets for the
               next pick. `addSignUserIds` (the submit payload shape) is unchanged. -->
          <div v-if="addSignUserIds.length > 0" class="approval-detail__add-sign-chips" data-testid="approval-add-sign-chips">
            <el-tag
              v-for="(uid, chipIndex) in addSignUserIds"
              :key="uid"
              closable
              class="approval-detail__add-sign-chip"
              @close="removeAddSignUser(uid)"
            >
              {{ addSignUserLabels[uid] || memberOrdinal(chipIndex + 1) }}
            </el-tag>
          </div>
          <ApprovalUserPicker
            :model-value="addSignPickerValue"
            :placeholder="t.addSignPickerPlaceholder"
            :aria-label="t.addSignPickerPlaceholder"
            @select="onAddSignUserSelected"
          />
        </el-form-item>
        <!-- Lock-5 gate B-2 (`'before'` honesty): the two-arm `加签方式` radio was RETIRED. Its
             `前加签` arm claimed corpus C-3 semantics (insert a node BEFORE this one and come back
             to it) that no shipped path implements — §0.1: both modes seat co-signers at the CURRENT
             node in the SAME epoch, so outside a parallel region the arms were byte-identical (now
             pinned by a real-DB test). A radio whose arms cannot be told apart is a fake switch, so
             that arm stays gone. The server still accepts `'before'` from any other client.
             F4-S1 (Lock-5 L5-B, OD-L5-4(b) + owner disposition (1)): the choice returns with TWO
             arms that really differ — 并加签 (`'parallel'`, the default) and 后加签 (`'after'`,
             a fresh round at the SAME node after this seat's approval). Each arm carries the copy
             that states what the server does; neither claims corpus 后加签 (当前节点自动通过并流转到
             新增节点). O-8 / F8-1: all of it follows the shell locale — the label is `t.addSignMode`,
             the 并加签 hint `addSignModeHint`, the rest `addSignCopy` (addSignHonestyCopy.ts). -->
        <el-form-item :label="t.addSignMode">
          <el-radio-group v-model="addSignPlacement" data-testid="approval-add-sign-placement">
            <el-radio value="parallel" data-testid="approval-add-sign-placement-parallel">{{ addSignCopy.parallelLabel }}</el-radio>
            <el-radio value="after" data-testid="approval-add-sign-placement-after">{{ addSignCopy.afterLabel }}</el-radio>
          </el-radio-group>
          <span
            v-if="addSignPlacement === 'after'"
            class="approval-detail__hint"
            data-testid="approval-add-sign-after-hint"
          >{{ addSignCopy.afterHint }}</span>
          <span
            v-else
            class="approval-detail__hint"
            data-testid="approval-add-sign-mode-hint"
          >{{ addSignModeHint(isZh) }}</span>
        </el-form-item>
        <!-- OD-L5-5(a) / gate B-5: only 后加签 with two or more addees needs an aggregation for the
             appended round; a single addee completes it either way, and 并加签 inherits the node's
             own mode (today's behaviour), so the control renders ONLY when it governs something. -->
        <el-form-item
          v-if="addSignAggregationRequired"
          :label="addSignCopy.aggregationLabel"
        >
          <el-radio-group v-model="addSignAggregation" data-testid="approval-add-sign-aggregation">
            <el-radio value="all" data-testid="approval-add-sign-aggregation-all">{{ addSignCopy.aggregationAll }}</el-radio>
            <el-radio value="any" data-testid="approval-add-sign-aggregation-any">{{ addSignCopy.aggregationAny }}</el-radio>
          </el-radio-group>
          <span class="approval-detail__hint" data-testid="approval-add-sign-aggregation-hint">{{ addSignCopy.aggregationHint }}</span>
        </el-form-item>
        <el-form-item :label="grammar.add_sign.commentLabel">
          <el-input
            v-model="actionComment"
            type="textarea"
            :rows="grammar.add_sign.commentRows"
            :placeholder="grammar.add_sign.commentPlaceholder"
            :aria-label="grammar.add_sign.commentLabel"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addSignDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          type="primary"
          :loading="inFlightAction === 'add_sign'"
          :disabled="addSignUserIds.length === 0 || !actionsEnabled"
          data-testid="approval-add-sign-submit"
          @click="submitAddSign"
        >
          {{ grammar.add_sign.confirmLabel }}
        </el-button>
      </template>
    </el-dialog>

    <!-- P1-B 减签 dialog -->
    <el-dialog
      v-model="reduceSignDialogVisible"
      :title="grammar.reduce_sign.dialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="grammar.reduce_sign.dialogTestId"
      @keydown.tab="trapMemberActionDialogFocus"
    >
      <!-- P5-C-1: same dialog-scoped failure grammar as approve/reject/comment above. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-form>
        <el-form-item :label="t.reduceSignUser">
          <el-select
            v-model="reduceSignUserId"
            filterable
            :placeholder="t.reduceSignPlaceholder"
            :aria-label="t.reduceSignPlaceholder"
            class="ms-w-100pct"
            data-testid="approval-reduce-sign-user"
          >
            <el-option
              v-for="assignee in reducibleAssignees"
              :key="assignee.assigneeId"
              :label="assignee.label"
              :value="assignee.assigneeId"
              :disabled="assignee.disabled"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="grammar.reduce_sign.commentLabel">
          <el-input
            v-model="actionComment"
            type="textarea"
            :rows="grammar.reduce_sign.commentRows"
            :placeholder="grammar.reduce_sign.commentPlaceholder"
            :aria-label="grammar.reduce_sign.commentLabel"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="reduceSignDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          type="primary"
          :loading="inFlightAction === 'reduce_sign'"
          :disabled="!reduceSignUserId || !actionsEnabled"
          data-testid="approval-reduce-sign-submit"
          @click="submitReduceSign"
        >
          {{ grammar.reduce_sign.confirmLabel }}
        </el-button>
      </template>
    </el-dialog>

    <!-- Comment dialog -->
    <el-dialog
      v-model="commentDialogVisible"
      :title="grammar.comment.dialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="grammar.comment.dialogTestId"
      @keydown.tab="trapMemberActionDialogFocus"
    >
      <!-- B1-04: same dialog-scoped failure message as the 通过/驳回 dialog above. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-form>
        <el-form-item :label="grammar.comment.commentLabel">
          <!-- B1-05: quick phrases — see the 通过/驳回 dialog above for the same mechanics. -->
          <div v-if="quickPhraseChips.length > 0" class="approval-detail__quick-phrases">
            <el-tag
              v-for="(phrase, index) in quickPhraseChips"
              :key="phrase"
              class="approval-detail__quick-phrase-chip"
              effect="plain"
              :data-testid="`approval-quick-phrase-${index}`"
              @click="applyQuickPhrase(phrase)"
            >
              {{ phrase }}
            </el-tag>
          </div>
          <el-input
            v-model="actionComment"
            type="textarea"
            :rows="grammar.comment.commentRows"
            :placeholder="grammar.comment.commentPlaceholder"
            :aria-label="grammar.comment.commentLabel"
          />
        </el-form-item>
        <!-- Lock-9 OD-L9-10(a): process-attachment uploader — gated on the pipeline flag AND the
             server-resolved `canAttachProcessEvidence`, deliberately NOT `canAct` (the coarse
             `approvals:act` scope grant, which the 评论 button above has no gate on at all and so
             also renders for requesters/CC recipients). Budgets are server-authoritative and
             unratified (OD-L9-8) — no client-side count/size cap here.
             The gate used to be the client-side `isMyTurn`, which matches `type === 'user'` seats
             only while the server's seat check also admits role seats, so a role-seated approver
             saw no uploader. The server now ships its own answer (see `canAttachProcessEvidence`
             below); `isMyTurn` is kept for the 「等待你处理」 cue only. The flag conjunct comes
             first, so with the pipeline OFF nothing here renders whatever the field says. -->
        <el-form-item
          v-if="attachmentPipelineEnabled && canAttachProcessEvidence"
          :label="t.attachments"
          data-testid="approval-comment-attachment-upload"
        >
          <input
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.txt,.csv"
            data-testid="approval-comment-attachment-input"
            :disabled="commentAttachmentUploading || !commentAttachmentContextCurrent"
            @change="onCommentAttachmentPick"
          />
          <ul v-if="commentStagedAttachments.length > 0" class="approval-detail__comment-attachment-list">
            <li v-for="item in commentStagedAttachments" :key="item.id">
              <span>{{ item.name }}</span>
              <el-button link type="danger" @click="removeCommentAttachment(item.id)">{{ t.removeAttachment }}</el-button>
            </li>
          </ul>
          <span class="approval-detail__comment-attachment-hint">{{ t.attachmentHint }}</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="commentDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          type="primary"
          :loading="inFlightAction === 'comment'"
          :disabled="!actionComment.trim() || commentAttachmentUploading || !actionsEnabled"
          data-testid="approval-comment-submit"
          @click="submitComment"
        >
          {{ grammar.comment.confirmLabel }}
        </el-button>
      </template>
    </el-dialog>

    <!-- Return dialog -->
    <el-dialog
      v-model="returnDialogVisible"
      :title="grammar.return.dialogTitle"
      :width="MEMBER_ACTION_DIALOG_WIDTH"
      :data-testid="grammar.return.dialogTestId"
      @keydown.tab="trapMemberActionDialogFocus"
    >
      <!-- P5-C-1: same dialog-scoped failure grammar as approve/reject/comment above. -->
      <el-alert
        v-if="actionDialogError"
        type="error"
        show-icon
        :closable="false"
        :title="actionDialogError"
        data-testid="approval-action-dialog-error"
        class="approval-detail__dialog-error"
      />
      <el-form>
        <el-form-item :label="t.returnTo">
          <el-select
            v-model="returnTargetNodeKey"
            :placeholder="t.returnToPlaceholder"
            :aria-label="t.returnToPlaceholder"
            class="ms-w-100pct"
          >
            <el-option
              v-for="node in returnableNodes"
              :key="node.key"
              :label="node.label"
              :value="node.key"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="grammar.return.commentLabel">
          <el-input
            v-model="actionComment"
            type="textarea"
            :rows="grammar.return.commentRows"
            :placeholder="grammar.return.commentPlaceholder"
            :aria-label="grammar.return.commentLabel"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="returnDialogVisible = false">{{ t.cancel }}</el-button>
        <el-button
          type="warning"
          :loading="inFlightAction === 'return'"
          :disabled="!returnTargetNodeKey || !actionsEnabled"
          data-testid="approval-return-submit"
          @click="submitReturn"
        >
          {{ grammar.return.confirmLabel }}
        </el-button>
      </template>
    </el-dialog>
  </PageShell>
</template>

<script setup lang="ts">
import { copyText } from '../../utils/clipboard'
import { ref, computed, onMounted, onBeforeUnmount, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import PageShell from '../../components/layout/PageShell.vue'
import PageHeader from '../../components/layout/PageHeader.vue'
import {
  Check,
  Close,
  Right,
  ChatDotSquare,
  Bell,
  RefreshLeft,
  CirclePlus,
  Remove,
} from '@element-plus/icons-vue'
import type { ApprovalActionType, ApprovalAssignmentDTO, ApprovalGraph, UnifiedApprovalDTO } from '../../types/approval'
import { attendanceRequestIdOf, attendanceRequestQuery, isAttendanceApproval } from '../../approvals/attendanceRequestLink'
import { useApprovalStore } from '../../approvals/store'
import { useApprovalPermissions } from '../../approvals/permissions'
import { useApprovalTemplateStore } from '../../approvals/templateStore'
import { markApprovalRead, remindApproval, type ApprovalDirectoryUser } from '../../approvals/api'
import { remindSuccessText } from '../../approvals/remindNotifySummary'
import {
  approvalStatusTagProps,
  canDecideCancelRoundWith,
  cancelRoundStatusKeyFromApproval,
  decideCancelRoundFromApproval,
  describeCancelRoundError,
  isCancelRoundClientRefusal,
  isCancelRoundSystemActor,
  isCancelRoundWorkflow,
  withdrawCancelRoundFromApproval,
} from '../../approvals/cancelRound'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import ApprovalUserPicker from '../../approvals/components/ApprovalUserPicker.vue'
import { unknownUserLabel } from '../../approvals/components/approvalPickerLabels'
import { useAuth } from '../../composables/useAuth'
import { useFeatureFlags } from '../../stores/featureFlags'
import { useMobileViewport } from '../../composables/useMobileViewport'
import { useLocale } from '../../composables/useLocale'
import {
  APPROVAL_MODE_EN,
  APPROVAL_MODE_ZH,
  DETAIL_EN,
  DETAIL_ZH,
  HISTORY_ACTION_EN,
  HISTORY_ACTION_ZH,
} from './approvalDetailLabels'
import {
  buildDetailRowsForDisplay,
  buildDisplayFields,
  collectFormUserIds,
  findDetailFieldInSchema,
  formatUserFieldValue,
  type DetailDisplayColumn,
  type DetailDisplayTable,
  type DisplayField,
} from '../../approvals/detailField'
import {
  collectAttachmentRefIds,
  collectHistoryAttachmentRefIds,
  formatAttachmentSize,
  resolveAttachmentFields,
  resolveProcessAttachmentRefs,
  type AttachmentFieldDisplay,
  type AttachmentRefMetadata,
  type ResolvedAttachmentRef,
} from '../../approvals/attachmentRefs'
import {
  deleteApprovalAttachment,
  fetchApprovalAttachmentRefs,
  uploadApprovalProcessAttachmentsAtomic,
} from '../../approvals/attachmentUpload'
import { fetchApprovalAttachmentBlob } from '../../approvals/attachmentDownload'
import { phrasesForAction, recentPhrases, rememberPhrase } from '../../approvals/quickPhrases'
import { formatRelativeWait, waitingPhrase, waitSeverity } from '../../approvals/relativeWait'
import { formatApprovalInstant } from '../../approvals/instantDisplay'
import { apiFetch } from '../../utils/api'
import {
  attendanceSnapshotInstantLabels, COMPANY_ZONE_LOADING_PLACEHOLDER, companyZoneDegradedHint, companyZoneDisplayLocale, companyZonePageHint,
  companyZoneUnsetHint, deviceZonePageHint, formatCompanyInstant, formatDeviceInstant, otherZoneItems, readDeviceTimezone, zoneSecondaryRangeLine,
} from '../attendance/attendanceCompanyZoneDisplay'
import AttendanceOtherZonesLine from '../attendance/AttendanceOtherZonesLine.vue'
import { useAttendanceCompanyTimezone } from '../attendance/useAttendanceCompanyTimezone'
import { buildUpcomingNodes, type UpcomingApprovalNode } from '../../approvals/upcomingNodes'
import {
  addSignModeHint,
  addSignPlacementCopy,
  CLIENT_ADD_SIGN_MODE,
  type ClientAddSignAggregation,
  type ClientAddSignPlacement,
} from '../../approvals/addSignHonestyCopy'
import { memberActionFailure } from '../../approvals/memberActionErrorCopy'
import { memberActionDialogGrammar, ACTION_DIALOG_TEST_ID } from '../../approvals/memberActionDialogGrammar'
import StatusTag from '../../components/status/StatusTag.vue'
import AsyncStateBlock from '../../components/status/AsyncStateBlock.vue'
// S3b: the 全文评论 tab wrapper. This file itself does not import shared/comments directly —
// ApprovalCommentsPanel.vue is the actual shared/comments importer the P3-A census tripwire
// (approval-member-identity-coverage-enumeration.spec.ts) triages.
import ApprovalCommentsPanel from './ApprovalCommentsPanel.vue'
import ApprovalHandlerFields from './ApprovalHandlerFields.vue'
import StockPrepFlowContext from './StockPrepFlowContext.vue'
import BatchPushContext from './BatchPushContext.vue'
import BatchPostProgress from './BatchPostProgress.vue'
import BatchFillLink from './BatchFillLink.vue'
import { batchCompletedLabel, batchSubmitLabel, isBatchPostComplete, isBatchPostStep, showBatchSource, visibleHandlerResults } from './batchPost'
import { handlerFieldStates, handlerFieldsMissingRequired, handlerFieldWrites } from './handlerFields'
import { resolveStatusDisplay } from '../../utils/statusDomains'
import { cameFromTodo } from '../../todo/todoReturn'

const route = useRoute()
const router = useRouter()
const store = useApprovalStore()
// O-8 / F8-1: this view follows the shell locale (the module-scope `useLocale()` singleton App.vue
// and the template center already read).
const { isZh } = useLocale()
const t = computed(() => (isZh.value ? DETAIL_ZH : DETAIL_EN))
const backLabel = computed(() => cameFromTodo(route?.fullPath)
  ? t.value.backToTodo
  : t.value.backToList)
// The five member-action dialogs' copy for the current locale (testids / row counts are shared).
const grammar = computed(() => memberActionDialogGrammar(isZh.value))
// F4-S1: the add-sign dialog's placement / after-sign / aggregation copy for the current locale.
const addSignCopy = computed(() => addSignPlacementCopy(isZh.value))
const templateStore = useApprovalTemplateStore()
const { canAct, canManageTemplates, permissions: approvalAccess } = useApprovalPermissions()
const actionCommentInputRef = ref<{ focus: () => void } | null>(null)
const MEMBER_ACTION_DIALOG_WIDTH = 'min(480px, calc(100vw - 32px))'
const MEMBER_ACTION_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusActionComment(): void {
  actionCommentInputRef.value?.focus()
}

// Element Plus 2.11.8 can release focus to <body> at the dialog's Tab boundary in Chromium.
// Keep the member-action dialogs modal for keyboard users without changing their interior order.
function trapMemberActionDialogFocus(event: KeyboardEvent): void {
  const root = event.currentTarget
  if (!(root instanceof HTMLElement)) return

  const focusable = Array.from(root.querySelectorAll<HTMLElement>(MEMBER_ACTION_FOCUSABLE_SELECTOR))
    .filter((element) => {
      const style = window.getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
    })
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (!first || !last) return

  if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

// T3-1 v0 — mobile approval surface (ballot Q8/Q11). When the tenant/user has
// opted into `approvalMobile` AND the viewport is narrow, the action bar is
// restricted to the v0 mobile action set — approve / reject / comment — and the
// deferred actions (transfer / return / add-sign / reduce-sign / revoke /
// remind) are hidden. The flag is loaded by the app shell; this view only reads
// it, so with the flag OFF the desktop action bar is unchanged for every
// viewport.
const { hasFeature, features: productFeatures } = useFeatureFlags()
const { isMobile } = useMobileViewport()
const isMobileLayout = computed(() => hasFeature('approvalMobile') && isMobile.value)
// B3-07: the new attachment pipeline is default OFF. Flag OFF still renders legacy
// attachment string/object snapshot values inline (no refs endpoint); flag ON uses the
// auth-proxied refs resolver + download block below.
const attachmentPipelineEnabled = computed(() => productFeatures?.value?.approvalAttachments === true)

const approval = computed(() => store.activeApproval)
// PageHeader requires a non-optional title; before the detail loads (or on error) fall back to
// the same generic copy the original hand-rolled `<h1 v-if="approval">` used.
const headerTitle = computed(() => approval.value?.title ?? t.value.pageTitleFallback)

// ---------------------------------------------------------------------------
// Instance consistency (2026-09-06)
// ---------------------------------------------------------------------------
// This component is REUSED across a params-only navigation (下一条 →, deep link, ApprovalCenter
// row click) — see the `route.params.id` watcher at the bottom of this file. The detail load for
// the incoming instance is asynchronous, so between the route change and its response there is a
// window in which the route already says B. Every write verb used to read `route.params.id`
// directly at submit time while the page still rendered whatever the store held, so a submit in
// that window could be sent for an instance the reader was not looking at.
//
// The rule is now one predicate, defined once and reused by every consumer below: an action is
// available only when the instance that is ACTUALLY DISPLAYED is the route's instance and no detail
// request is in flight. `actionInstanceId()` is the single source of the id every write VERB sends —
// no verb handler reads `route.params.id` any more.
//
// Two page-level helpers still read the route id, and both are correct to: `retryLoad` and the
// comments panel key are reads about the route, and `loadDetailPage`'s `markApprovalRead(id)` is a
// deliberate exception — it is an `apiPost` (a WRITE), fired at the ROUTE's instance on purpose,
// because "the reader opened this URL" is a fact about the route, not about whichever instance
// happens to be in the shared slot at that moment. It is presence data, not a flow-changing verb:
// it takes no reader input, carries no payload, and its outcome is swallowed (see the call site).
const routeInstanceId = computed(() => (typeof route.params.id === 'string' ? route.params.id : ''))
const displayedInstanceId = computed(() => approval.value?.id ?? null)
// `store.detailLoading` is the detail-scoped in-flight flag (the shared `store.loading` is also set
// by history/list loads). `=== true` rather than a truthy read so a store double that predates the
// flag behaves exactly as it did before it existed.
const detailLoadInFlight = computed(() => store.detailLoading === true)
// Round 3 (B11): the `routeInstanceId.value !== ''` conjunct this predicate used to carry was
// REMOVED. It was inert — `displayedInstanceId` is `null` or a real instance id, never `''`, so an
// empty route id already fails the equality on its own — and a mutation probe confirmed it: dropping
// it reded nothing anywhere. What it was reaching for is still guaranteed, one layer down: every
// write verb refuses a falsy id (`if (!id) return` after `actionInstanceId()`), which is now pinned
// per verb by the eight-row table in approval-detail-instance-consistency.spec.ts.
const instanceConsistent = computed(() => displayedInstanceId.value === routeInstanceId.value)
// Round 3 (B12): an instance whose LAST detail read failed is still on screen (a same-id reload
// failure deliberately keeps the reader's page, with the error above it), but the page beneath the
// banner is data of unknown freshness — so the write verbs are refused until a retry succeeds. The
// store answers this per instance (`detailErrorInstanceId`); the shared `error` string cannot,
// because a failed TIMELINE fetch or a rejected verb writes it too. `=== null` short-circuit so a
// store double that predates the field behaves exactly as it did before it existed.
// The `displayedInstanceId.value !== null` conjunct is LOAD-BEARING, not defensive noise: the latch
// can legitimately name an instance that is not displayed at all (a first-ever load that failed
// leaves the slot empty), and without it `null === null` would read as "the displayed instance
// failed" on a page with no instance, latching the banner open over the 未找到该审批 state.
const displayedInstanceLoadFailed = computed(
  () => displayedInstanceId.value !== null && store.detailErrorInstanceId === displayedInstanceId.value,
)
const actionsEnabled = computed(
  () => instanceConsistent.value && !detailLoadInFlight.value && !displayedInstanceLoadFailed.value,
)
// Round 4 (B15): the banner's copy while the refusal is standing but no request has left an error
// string behind — a same-id reload in flight, or another writer having nulled `store.error`. Fixed,
// values-free copy: the page must never invent a message the server did not send.
// O-8 / F8-1: the copy itself now lives in approvalDetailLabels.ts (`reloadRequired`), read in the
// template as `t.reloadRequired` so it follows the shell locale.

/**
 * The id every write verb acts on: the instance actually on screen, or `null` when the page is
 * mid-switch / mid-load / showing an instance whose last refresh failed. Callers early-return on
 * `null` — that is the defense-in-depth half of the same gate the disabled controls express in the
 * template, and it also covers the affordances that cannot be disabled (the 撤回 popconfirm fires
 * its own `@confirm`, not a button click).
 */
function actionInstanceId(): string | null {
  if (!actionsEnabled.value) return null
  return displayedInstanceId.value
}

/**
 * Round 3 (B10/B13) — the POST-`await` half of the same rule.
 *
 * `actionInstanceId()` decides what a verb may be sent for; this decides what the page may still SAY
 * about it once the response lands. Between the two there is a whole navigation's worth of time: the
 * reader can be on another instance by the time an approve for the previous one resolves. Every view
 * side effect that follows the await — the success/failure toasts (policy-denial ones included), the
 * dialog close, the inline dialog error, the 下一条 offer — belongs to the instance the verb acted
 * on, and must not be rendered over a different one. Failure and success are treated the SAME way:
 * announcing one but not the other is what made a departed instance's rejection appear on the
 * incoming instance's page as a bare toast with no page to explain it.
 *
 * Both halves of the identity are required, for the two different ways the page can have moved: the
 * route (the reader navigated) and the displayed instance (the shared detail slot has been emptied
 * or replaced). A verb that succeeded with no navigation satisfies both — the store publishes the
 * action's own response for this id, so `displayedInstanceId` is still `id`.
 *
 * The two REFRESH helpers below deliberately keep their own copy of this refusal rather than being
 * folded into the caller's `if`: they must stay independently observable (each has its own
 * isolation test), and the store holds a third, state-based line of defence in `loadHistory`.
 */
function stillActingOn(id: string): boolean {
  return id === routeInstanceId.value && displayedInstanceId.value === id
}

// First-paint / switching state. `store.detailLoading` when present, otherwise the pre-existing
// shared flag, so a store double without the new field keeps today's exact skeleton behaviour.
// This must NOT read the shared `store.loading` alone: `loadDetailPage` runs the detail and history
// loads in parallel and whichever settles first clears it, which would flash the not-found state
// while the detail request for the new instance is still outstanding.
const detailPending = computed(() => store.detailLoading ?? store.loading)

// ---------------------------------------------------------------------------
// UI-6 (master §4 UI-6 / P5 "add detail tabs/record projection … only from
// existing authoritative data"): tab anchors + audit-derived record table.
// Chrome only — no new action/verb/dialog, no new endpoint, no second fetch;
// both the tabs and the table read the SAME `approval`/`store.history` this
// view already loads. The existing parallel-aware timeline is NOT replaced —
// it remains the default 审批记录 content, byte-for-byte unchanged; the table
// is an additional toggle-able projection of the same source array.
// ---------------------------------------------------------------------------
const formSectionRef = ref<HTMLElement | null>(null)
const timelineSectionRef = ref<HTMLElement | null>(null)
const commentsSectionRef = ref<HTMLElement | null>(null)

type DetailAnchorSection = 'form' | 'record' | 'comments'
const activeDetailTab = ref<DetailAnchorSection>('record')

// S3b (2026-08-22): 全文评论 is no longer a dud. P3-2 (gate fix round, 2026-08-17) left it
// pointed at the SAME timeline region as 审批记录 because the only "comment" data then visible
// was inline `action === 'comment'` history rows, and the action bar (the alternative target
// tried and reverted at the time) renders no comment text at all either. The real fix named as
// deferred there — "an actual `action === 'comment'`-filtered projection" — landed differently
// than that sentence predicted: not a filtered history projection, but the S2 `approval_comments`
// mutable-comment surface (create/edit/delete/reply, HISTORY-TIMELINE arm (i) excludes its
// pointer rows from /history on purpose — comments render ONLY here, never re-hydrated into the
// timeline). 全文评论 now has its own section (`commentsSectionRef`, below) and its own anchor
// target, separate from 审批记录's `timelineSectionRef`.
// `commentsActivated` lazy-mounts `ApprovalCommentsPanel` (and therefore its first comments +
// mention-candidate fetch) on first activation only — the tab click itself still never mutates
// store state or dispatches a store action; it flips a local flag and scrolls.
const commentsActivated = ref(false)
function scrollToDetailSection(section: DetailAnchorSection): void {
  activeDetailTab.value = section
  if (section === 'comments') commentsActivated.value = true
  const target = section === 'form'
    ? formSectionRef.value
    : section === 'comments'
      ? commentsSectionRef.value
      : timelineSectionRef.value
  target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
}

type RecordView = 'timeline' | 'table'
const recordView = ref<RecordView>('timeline')

// P2-1 fix (gate PROBE B): the table view is desktop-only chrome — `isMobileLayout` is a LIVE
// computed (resize-driven, not mount-time-frozen), so a desktop→mobile viewport transition while
// `recordView === 'table'` must not strand the user on a table with no timeline and no way back.
// Belt+suspenders: the template gate (`!isMobileLayout` on the table's own `v-if`, below) is the
// primary defense; this watcher additionally restores the desktop choice to 'timeline' so the
// toggle itself never has to be touched again once the viewport widens back out.
watch(isMobileLayout, (mobile) => {
  if (mobile) recordView.value = 'timeline'
})

interface RecordTableRow {
  id: string
  nodeName: string
  actorName: string
  resultLabel: string
  timestamp: string | null
  action: string | null
  metadata: Record<string, unknown> | null
  synthetic: boolean
}

// Audit-derived record table: 提交 (from the instance's own `createdAt`/`requester` —
// never re-derived from a guessed history row) and 结束 (there is no 'end'/'complete'
// history ACTION in `UnifiedApprovalHistoryDTO['action']` at all — the backend never
// records process completion as an audit row, only the instance's own `status`/
// `updatedAt` say it happened) are computed HERE, at presentation time only, and are
// never written back into `store.history` or any outgoing payload — see
// `submitAction`/`submitComment`/etc. below, none of which read from this computed.
//
// P2-2 fix: 提交 is synthesized ONLY when `store.history` has no `created` row of its own —
// a STRUCTURAL predicate (`store.history.some((h) => h.action === 'created')`), not a value
// heuristic keyed on actor/timestamp coincidence (which would silently break the moment
// `created.occurredAt` drifts a few ms from `instance.createdAt`, the requester is renamed
// post-submission, or a null `actorName` falls back to '系统'). The audit trail's own `created`
// row is itself an audit row and wins the tie per §P5's "audit rows are the only history
// source" — synthesizing a second 提交 on top of it duplicated the submission on every normal
// instance. `actionLabel`'s map (`created: '发起'`) is exhaustive for created-ish actions, so
// this predicate never double-counts a differently-spelled equivalent.
// 结束 is added only once the instance has actually concluded (`status !== 'pending'`,
// mirroring the existing "该审批已结束" alert below) so a still-in-flight approval is
// never shown as finished. Every other row maps 1:1 to a `store.history` entry, reusing
// the exact same label/badge helpers the timeline renders (`actionLabel`, `nodeLabel`,
// `hasTimelineMetadata`, `cancelledAssigneesLabel`, `approvalModeLabel`) so the two views
// of the same data never drift.
const recordTableRows = computed<RecordTableRow[]>(() => {
  const detail = approval.value
  if (!detail) return []
  const hasCreatedRow = store.history.some((item) => item.action === 'created')
  const rows: RecordTableRow[] = []
  if (!hasCreatedRow) {
    rows.push({
      id: '__submit',
      nodeName: t.value.submitRow,
      actorName: detail.requester?.name ?? '-',
      resultLabel: t.value.submitRow,
      timestamp: detail.createdAt ?? null,
      action: null,
      metadata: null,
      synthetic: true,
    })
  }
  for (const item of store.history) {
    rows.push({
      id: item.id,
      nodeName: item.metadata?.nodeKey ? nodeLabel(item.metadata.nodeKey as string) : '-',
      actorName: historyActorName(item),
      resultLabel: actionLabel(item.action, item.metadata),
      timestamp: item.occurredAt ?? null,
      action: item.action,
      metadata: item.metadata ?? null,
      synthetic: false,
    })
  }
  if (detail.status !== 'pending') {
    rows.push({
      id: '__end',
      nodeName: t.value.endRow,
      actorName: '-',
      resultLabel: instanceStatusLabel(detail),
      timestamp: detail.updatedAt ?? null,
      action: null,
      metadata: null,
      synthetic: true,
    })
  }
  return rows
})

// B1-03: 已等待 chip — a glanceable "how long has this been sitting" cue next to the status tag,
// only meaningful while the instance is still pending (once resolved, `updatedAt`/the history
// timeline already tell that story). Severity mirrors the list view's warn/urgent bands.
const waitChipLabel = computed(() => (approval.value ? formatRelativeWait(approval.value.createdAt, isZh.value) : ''))
const waitChipType = computed(() => {
  const severity = approval.value ? waitSeverity(approval.value.createdAt) : 'normal'
  if (severity === 'urgent') return 'danger'
  if (severity === 'warn') return 'warning'
  return 'info'
})

// Read-only detail (明细) tables, keyed by snapshot field id. Built from the instance's FROZEN
// formSchema (C-3a read-path) so a later column rename/reorder on the live template never
// mis-renders frozen rows. A key is present only when the field is a `detail` carrying
// `columns` AND its snapshot value is an array; everything else falls back to stringify.
const detailTables = computed<Record<string, DetailDisplayTable>>(() => {
  const snapshot = approval.value?.formSnapshot
  const formSchema = approval.value?.formSchema
  if (!snapshot || !formSchema) return {}
  const result: Record<string, DetailDisplayTable> = {}
  for (const [key, value] of Object.entries(snapshot)) {
    const detailField = findDetailFieldInSchema(formSchema, key)
    if (!detailField) continue
    const table = buildDetailRowsForDisplay(detailField, value)
    if (table) result[key] = table
  }
  return result
})

// B1-02: humanized scalar fields (label + formatted value, schema-ordered) — see
// `buildDisplayFields` for the full contract. `detail` fields are excluded; they render via
// `detailTables` above. Attachment fields are included ONLY while the pipeline flag is OFF
// (legacy string/object values); flag ON excludes them so the refs block owns rendering.
// Attendance-sourced instances carry no template schema; their snapshot's requested punch times are
// UTC ISO strings (plugin-attendance `buildAttendanceApprovalInstancePayload`). Name exactly those
// two keys so they render as zone-labelled local times instead of the raw `...Z` text, mirroring the
// approval center's own attendance detection (`isAttendanceApproval` in ApprovalCenterView.vue).
const ATTENDANCE_SNAPSHOT_INSTANT_KEYS = ['requestedInAt', 'requestedOutAt'] as const
const isAttendanceSourcedApproval = computed(() => !!approval.value && isAttendanceApproval(approval.value))
const personalSubmissions = computed(() => visibleHandlerResults(approval.value, currentUserId.value).map(result => ({
  ...result,
  fields: buildDisplayFields(approval.value?.formSchema, result.values, {
    isZh: isZh.value, resolveUserName: getResolvedUserName,
  }).filter(field => Object.prototype.hasOwnProperty.call(result.values, field.key)),
})))
const displayFields = computed<DisplayField[]>(() =>
  buildDisplayFields(approval.value?.formSchema ?? null, approval.value?.formSnapshot ?? null, {
    attachmentPipelineEnabled: attachmentPipelineEnabled.value,
    isZh: isZh.value,
    // Test report 2026-10-08 T4b: `user` (人员) values render the directory-resolved name (ensured
    // by the form-user watch below), never the stored id.
    resolveUserName: getResolvedUserName,
    schemaLessInstantKeys: isAttendanceSourcedApproval.value ? ATTENDANCE_SNAPSHOT_INSTANT_KEYS : undefined,
    // Both apply only to the keys above, so they change nothing on a non-attendance page.
    schemaLessInstantFormat: formatAttendanceSourcedInstant,
    schemaLessInstantLabels: attendanceSnapshotInstantLabels(isZh.value),
  }),
)

// The row the attendance zone lines follow. The snapshot is JSONB, so its key order is not the order
// it was written in: the last of the two requested times is looked up, not assumed.
const lastRequestedTimeKey = computed(() => displayFields.value
  .filter(field => (ATTENDANCE_SNAPSHOT_INSTANT_KEYS as readonly string[]).includes(field.key)).at(-1)?.key ?? null)

// B3-07 §8 (#4195): resolve the snapshot's frozen attachment ids → metadata for the authorized
// participants of THIS instance. The server applies the same visibility + hidden-field predicates the
// byte path uses, so this view never has to (and never could) re-derive them. Fail-closed and quiet:
// any failure leaves `attachmentMetadata` empty, which renders no attachment block at all rather than
// a block of ids with fabricated names. Flag OFF: never call the new endpoint — legacy values render
// via `displayFields` above.
const attachmentMetadata = ref<AttachmentRefMetadata[]>([])
const attachmentFields = computed<AttachmentFieldDisplay[]>(() => {
  if (!attachmentPipelineEnabled.value) return []
  return resolveAttachmentFields(
    approval.value?.formSchema ?? null,
    approval.value?.formSnapshot ?? null,
    attachmentMetadata.value,
  )
})

/**
 * Lock-9 OD-L9-10(a) render path — process-attachment refs for ONE timeline entry. Proposal, not a
 * ruling: OD-L9-14 ratifies THAT every participant can read a bound process attachment; WHERE it
 * renders on the detail surface is unruled (§(c)-3 of the scouting brief) — this slice's answer is
 * the timeline entry the `comment` action produced. The 审批记录 TABLE view (`recordView ===
 * 'table'`, a separate projection of the same `store.history`) deliberately does NOT get this
 * block in this slice — see the PR body.
 *
 * STALE-COMMENT UPDATE (#5104, the backend companion this docblock originally asked for): the
 * platform branch of `GET /api/approvals/:id/history` now projects ONE metadata key —
 * `metadata: { attachmentIds }`, ONLY when a row's rider ids are non-empty — so THIS function
 * (which reads exactly `item.metadata?.attachmentIds`) now resolves refs for a platform instance's
 * rider row too, not only a PLM-bridged one. That is the FULL extent of the reconciliation: #5104
 * is additive-only and deliberately does NOT touch any other metadata key or rename any snake_case
 * field. Concretely still open, same as before #5104 (deliberately NOT line-pinned — these move):
 *   - `item.metadata?.nodeKey` is NEVER populated by the platform branch, so the `timelineBranchGroups`
 *     parallel-branch grouping above, the "节点: …" `approval-detail__meta-badge` span guarded by
 *     `item.metadata?.nodeKey` (both timeline renders), and `recordTableRows`' `nodeName` field all
 *     stay PLM-only — camelCase/snake_case-DTO-shaped work, out of #5104's additive-only scope.
 *   - Real `actor_name`/`occurred_at` vs. a synthesized display still needs the same
 *     snake_case-row-vs-camelCase-DTO reconciliation this docblock originally flagged; #5104 did
 *     not touch those fields either.
 * So: attachmentIds-only refs now render for platform instances; branch-grouping-by-node and the
 * broader DTO-shape gap do not, and are not this PR's claim.
 */
function processAttachmentRefsForHistoryItem(item: { metadata?: Record<string, unknown> }): ResolvedAttachmentRef[] {
  if (!attachmentPipelineEnabled.value) return []
  return resolveProcessAttachmentRefs(item.metadata?.attachmentIds, attachmentMetadata.value)
}

async function handleAttachmentDownload(ref: AttachmentFieldDisplay['refs'][number]): Promise<void> {
  if (!ref.downloadUrl || !ref.fileName) return
  try {
    const blob = await fetchApprovalAttachmentBlob({ downloadUrl: ref.downloadUrl, fileName: ref.fileName })
    const objectUrl = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = ref.fileName
    link.rel = 'noopener'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
  } catch {
    ElMessage.error(t.value.attachmentDownloadFailed)
  }
}

async function loadAttachmentMetadata(): Promise<void> {
  // Flag OFF (default): never hit the new refs endpoint — legacy values stay on the scalar path.
  if (!attachmentPipelineEnabled.value) {
    attachmentMetadata.value = []
    return
  }
  const instance = approval.value
  if (!instance) {
    attachmentMetadata.value = []
    return
  }
  // Lock-9 OD-L9-10(a): union the form-field ids (snapshot-scoped) with the process-attachment ids
  // staged on `comment` history rows (`metadata.attachmentIds`) into ONE `/refs` call — the server
  // applies the same per-instance authorization to both id shapes, so there is no reason to split
  // the round trip.
  const ids = [
    ...new Set([
      ...collectAttachmentRefIds(instance.formSchema ?? null, instance.formSnapshot ?? null),
      ...collectHistoryAttachmentRefIds(store.history),
    ]),
  ]
  if (ids.length === 0) {
    attachmentMetadata.value = []
    return
  }
  try {
    attachmentMetadata.value = await fetchApprovalAttachmentRefs(ids, instance.id)
  } catch {
    attachmentMetadata.value = [] // fail-closed: render nothing rather than unresolved ids
  }
}

watch(
  // Lock-9 OD-L9-10(a): `store.history` MUST be a tracked dependency here — process-attachment ids
  // live only on history-row metadata, and history loads asynchronously (often AFTER `approval`
  // itself resolves). Without this, the immediate first run fires off the ids known at that
  // instant, resolves them, and then never re-runs when `loadHistory` lands a moment later — every
  // process attachment silently never appears, permanently, for every viewer. Dropping this
  // dependency is the single most likely way to regress this slice; see
  // `approval-process-attachment-dialog.spec.ts`'s dedicated regression test for the proof.
  () => [approval.value?.id, approval.value?.formSnapshot, attachmentPipelineEnabled.value, store.history] as const,
  () => {
    void loadAttachmentMetadata()
  },
  { immediate: true },
)

// B1-01: real session identity — the previous `=== 'user_1'` mock meant production requesters
// NEVER saw the requester-only actions (撤回/催办) this view already ships. Seeded SYNCHRONOUSLY
// from the session cache so the first paint is already correct (no requester-actions pop-in);
// a cold cache falls back to the async lookup in onMounted. Until either resolves the requester
// affordances simply stay hidden (fail-closed).
const auth = useAuth()
const currentUserId = ref<string | null>(((): string | null => {
  const user = auth.getCurrentUser?.()
  const id = user && typeof user === 'object' ? (user as { id?: unknown }).id : null
  return typeof id === 'string' && id.length > 0 ? id : null
})())

const isRequester = computed(() => {
  return !!currentUserId.value && approval.value?.requester?.id === currentUserId.value
})

// B3-13 撤回策略感知: the instance DTO's `policy` snapshot carries `allowRevoke`, written at
// creation from the published runtime graph (backend ApprovalProductService — the same flag the
// server enforces fail-closed on the revoke action with 409 APPROVAL_REVOKE_DISABLED). It had 0
// FE consumers: every requester saw a 撤回 button that, on a 撤回-disabled template, could only
// fail at click time. STRICT `=== true`: an absent/legacy/null policy (e.g. externally-synced
// instances) hides the affordance — fail-closed, mirroring the backend's default-deny for
// instances without a runtime graph. Consumes the existing flag only; no new policy invented.
const allowRevoke = computed(() => approval.value?.policy?.allowRevoke === true)

// Lock-5 §2.3 / gate A-2 — the member-bar mirror of the per-node operation policy.
//
// The values are RESOLVED BY THE SERVER (`nodeOperations`, scoped to THIS viewer's own active
// seats) and merely rendered here. That is the point: §2.3 requires the FE mirror to derive from
// the SAME config the server enforces, with no second predicate, so the two doors cannot drift.
// The server remains the authority — hiding a button is never the guard, and a direct HTTP call
// still gets 409 `APPROVAL_NODE_OPERATION_DISABLED`.
//
// ABSENT ≡ ALLOWED (OD-L5-3(a)), deliberately the OPPOSITE of `allowRevoke`'s `=== true`
// fail-closed idiom above. Copying that idiom would hide all four verbs on every pre-Lock-5
// instance, on every bridged instance with no runtime graph, and for every seatless viewer.
// ---------------------------------------------------------------------------
// Viewer-scoped decision affordance (2026-09-07)
// ---------------------------------------------------------------------------
// The action bar's verbs used to render on `canAct` alone. `canAct` is the COARSE global RBAC
// grant `approvals:act` — "this reader may act on approvals somewhere" — not "the server will
// accept a decision on THIS instance from this reader". The server's dispatch door additionally
// requires an active seat at the node the instance is stopped on, so a requester (or any other
// reader who holds the grant but no seat here) was shown 通过/驳回 that could only ever come back
// 403.
//
// The obvious local fix — reuse `isMyTurn` (below) — is WRONG and is deliberately not taken:
// `isMyTurn` matches `type === 'user'` seats only, while the server's door matches ROLE seats
// too, so gating the buttons on it would take the whole action bar away from every role-seated
// approver the server does accept. Instead the server now answers the question itself, with the
// door's own predicate, and ships the answer as `canDecideCurrentNode`.
//
// `!== false`, not truthiness: `undefined` means the backend does not compute the field (an older
// server), and must fall back to exactly today's behaviour rather than hiding the bar. Same idiom
// as `allowTransfer`/`allowAddSign`/... below, for the same reason.
//
// This is a NARROWING of an affordance, never a permission: the 403 remains the authority, and the
// separate instance-consistency gate (`actionsEnabled`) is untouched and still applies on top.
const canDecideCurrentNode = computed(() => approval.value?.canDecideCurrentNode !== false)
// 撤销轮(`workflowKey === 'approval.cancel-round'`)— owner 2026-09-29 11:0x 「Attendance-side + OFF
// flag」: the approver decides through `POST /api/attendance/requests/:id/cancel-round/actions`, which
// is mounted on `attendance:approve`, NOT through the generic route behind `approvals:act`. So for a
// cancel round the approve / reject affordance follows the grant that route actually checks, and the
// other member verbs stay hidden — the lock's §9-9 allowed set refuses transfer / add_sign /
// reduce_sign / return on a cancel round. The server (seat check, §9-9, grant) remains the authority.
const isCancelRound = computed(() => isCancelRoundWorkflow(approval.value))
const canDecideAttendance = computed(() => canDecideCancelRoundWith(approvalAccess?.value))
const canOpenAttendance = computed(() => canDecideAttendance.value || approvalAccess?.value?.permissions.includes('attendance:read'))
// Company-zone display (owner ruling 2026-12-17): an attendance-sourced page shows every instant
// (requested times and process stamps) in the company zone, the org's default attendance-rule zone,
// read through rules/me and only for a viewer who may read attendance; the snapshot's organization
// must match. Without it the instants use this device's zone with the attendance offset label and a
// hint saying so; never `GMT+8`. Attendance rows on /approvals and /todo use the company zone too
// (formatAttendanceRowInstant); metrics keep the shared formatter.
const attendanceSnapshotOrgId = computed(() => {
  const value = approval.value?.formSnapshot?.orgId
  return typeof value === 'string' ? value : null
})
const {
  zone: attendanceCompanyZone, displayTimezones: attendanceDisplayTimezones, state: attendanceCompanyZoneState,
  retryIfUnavailable: retryAttendanceCompanyZone,
} = useAttendanceCompanyTimezone({
  send: apiFetch,
  enabled: () => isAttendanceSourcedApproval.value && !!canOpenAttendance.value,
  expectedOrgId: () => attendanceSnapshotOrgId.value,
})
// Every reload of the approval publishes a new object.
watch(approval, () => retryAttendanceCompanyZone())
const attendanceZoneHint = computed(() => {
  const state = attendanceCompanyZoneState.value
  if (!isAttendanceSourcedApproval.value || state === 'loading') return ''
  if (state === 'unset') return companyZoneUnsetHint(isZh.value)
  if (state === 'unavailable') return companyZoneDegradedHint(isZh.value)
  // The offset of the times below, not today's: the requested time, else the created time.
  const snapshot = approval.value?.formSnapshot
  const at = new Date([snapshot?.requestedInAt, snapshot?.requestedOutAt, approval.value?.createdAt]
    .find((value): value is string => typeof value === 'string' && value !== '') ?? Date.now())
  // `idle`: this viewer may not read attendance, so nothing was read and nothing failed.
  return attendanceCompanyZone.value
    ? companyZonePageHint(attendanceCompanyZone.value, at, isZh.value)
    : deviceZonePageHint(readDeviceTimezone(), at, isZh.value)
})
function formatAttendanceSourcedInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null
  // While the company zone is still being read, show a placeholder rather than flashing the device
  // zone. `idle` (no attendance read) is the labeled device-zone path, not a wait.
  if (attendanceCompanyZoneState.value === 'loading') return COMPANY_ZONE_LOADING_PLACEHOLDER
  const locale = companyZoneDisplayLocale(isZh.value)
  const zone = attendanceCompanyZone.value
  return zone ? formatCompanyInstant(value, locale, zone) : formatDeviceInstant(value, locale, readDeviceTimezone())
}
// The request's own zone is not in the approval snapshot. With the company zone read, read the
// attendance request (`GET /api/attendance/requests/:id`, attendance read + request access) and
// show its zone when its offset differs. Accepted only for the snapshot's organization; a 403, a
// throw, a malformed body or another organization shows no line. A late answer for a previous
// instance (in-place route change) is dropped.
const attendanceRequestZone = ref<string | null>(null)
let attendanceRequestZoneGeneration = 0
watch(
  () => {
    const current = approval.value
    if (!current || !isAttendanceSourcedApproval.value || !canOpenAttendance.value) return null
    if (attendanceCompanyZoneState.value !== 'ready' || !attendanceCompanyZone.value) return null
    const requestId = attendanceRequestIdOf(current)
    const orgId = attendanceSnapshotOrgId.value
    return requestId && orgId ? JSON.stringify([requestId, orgId]) : null
  },
  async (key) => {
    const seq = ++attendanceRequestZoneGeneration
    attendanceRequestZone.value = null
    if (!key) return
    const [requestId, orgId] = JSON.parse(key) as [string, string]
    try {
      const response = await apiFetch(`/api/attendance/requests/${encodeURIComponent(requestId)}`)
      const body = await response.json().catch(() => null) as { ok?: unknown, data?: { request?: Record<string, unknown> } } | null
      if (seq !== attendanceRequestZoneGeneration || !response.ok || body?.ok !== true) return
      const request = body.data?.request
      if (!request || request.org_id !== orgId) return
      const metadata = request.metadata && typeof request.metadata === 'object' ? request.metadata as Record<string, unknown> : null
      const context = metadata?.timezoneContextV1 && typeof metadata.timezoneContextV1 === 'object'
        ? metadata.timezoneContextV1 as Record<string, unknown> : null
      attendanceRequestZone.value = typeof context?.timezone === 'string' ? context.timezone : null
    } catch {
      if (seq === attendanceRequestZoneGeneration) attendanceRequestZone.value = null
    }
  },
  { immediate: true },
)
const attendanceRequestedTimes = computed<Array<string | null>>(() => ATTENDANCE_SNAPSHOT_INSTANT_KEYS.map((key) => {
  const value = isAttendanceSourcedApproval.value ? approval.value?.formSnapshot?.[key] : null
  return typeof value === 'string' ? value : null
}))
const attendanceRequestZoneLine = computed(() => {
  if (!attendanceRequestZone.value) return null
  const [inAt, outAt] = attendanceRequestedTimes.value
  return zoneSecondaryRangeLine(inAt, outAt, companyZoneDisplayLocale(isZh.value), attendanceRequestZone.value,
    attendanceCompanyZone.value, isZh.value)
})
// The requested times in the zones this organization chose to show besides the company zone.
const attendanceRequestOtherZones = computed(() =>
  otherZoneItems(attendanceRequestedTimes.value, attendanceDisplayTimezones.value, attendanceCompanyZone.value, isZh.value, 'request'))
const isHandlerNode = computed(() => approval.value?.currentNodeType === 'handler')
const canHandle = computed(() => isHandlerNode.value && !isBatchPostStep(approval.value) && !isAttendanceSourcedApproval.value && !isCancelRound.value
  && canAct.value && approval.value?.canDecideCurrentNode === true && approval.value.status === 'pending'
  && Number.isSafeInteger(approval.value.version) && (approval.value.version ?? -1) >= 0)
const canDecidePrimary = computed(() =>
  !isHandlerNode.value && !isAttendanceSourcedApproval.value && (isCancelRound.value ? canDecideAttendance.value : canAct.value) && canDecideCurrentNode.value,
)
const canDecide = computed(() => !isCancelRound.value && !isAttendanceSourcedApproval.value && canAct.value && canDecideCurrentNode.value)

// Process-evidence (过程附件) uploader affordance — the server's answer, not a client mirror. The
// backend resolves it with the decision door's own seat predicate restricted to the seat-gated door
// (both detail builders fill it; see `UnifiedApprovalDTO.canAttachProcessEvidence`), so a role seat
// and a parallel-branch seat are covered and a legacy / `plm:` instance is not.
//
// `=== true`, deliberately unlike `canDecideCurrentNode` above: there the prior behaviour (render
// the bar) was the wider one and absence must not hide it; here an absent field means a backend
// that cannot say who may attach, and not rendering an optional uploader is the safe side. The
// upload route's seat check and the bind-time 403 remain the authority either way.
const canAttachProcessEvidence = computed(() => approval.value?.canAttachProcessEvidence === true)

const nodeOperations = computed(() => approval.value?.nodeOperations ?? null)
const allowTransfer = computed(() => nodeOperations.value?.allowTransfer !== false)
const allowAddSign = computed(() => nodeOperations.value?.allowAddSign !== false)
const allowReduceSign = computed(() => nodeOperations.value?.allowReduceSign !== false)
const allowReturn = computed(() => nodeOperations.value?.allowReturn !== false)

// UX B2-13 (再次提交) — the reject→fix→resubmit loop is a requester's biggest-friction moment
// today (hand-retype the whole form). Eligible ONLY for the CURRENT USER'S OWN instance (reuses
// `isRequester` above) in a TERMINAL state that means "this didn't go through and nothing
// downstream is acting on it any more": rejected / revoked / cancelled. `approved` is deliberately
// EXCLUDED — it already succeeded, there is nothing to fix/resubmit. An instance with no
// `templateId` (e.g. synced in from an external source system) has no fill-form to route back to,
// so it is excluded too — fail-closed rather than a dead button.
const RESUBMIT_ELIGIBLE_STATUSES = new Set(['rejected', 'revoked', 'cancelled'])
const canResubmit = computed(() => {
  const detail = approval.value
  if (!detail || !isRequester.value || !detail.templateId) return false
  return RESUBMIT_ELIGIBLE_STATUSES.has(detail.status)
})

// B1-01: "等待你处理" cue — the reader holds a still-active user assignment at the current
// node (or any branch of a parallel region). Mirrors, not replaces, the server-side action gate.
// A CUE only: it matches user seats and nothing else, so no affordance is gated on it (the
// process-evidence uploader reads `canAttachProcessEvidence` above instead).
const isMyTurn = computed(() => {
  const me = currentUserId.value
  const detail = approval.value
  if (!me || !detail || detail.status !== 'pending') return false
  const currentKeys = new Set(currentActiveNodeKeys.value)
  if (currentKeys.size === 0) return false
  return detail.assignments.some(
    (a) => a.isActive && a.type === 'user' && a.assigneeId === me && !!a.nodeKey && currentKeys.has(a.nodeKey),
  )
})

// Parallel gateway (并行分支) — the instance is inside a parallel region when
// the backend surfaces `currentNodeKeys` with at least two entries. Templates
// with a single-branch fallback or any other shape leave the field absent, so
// existing linear-flow rendering is untouched.
const parallelBranchNodeKeys = computed<string[]>(() => {
  const nodeKeys = approval.value?.currentNodeKeys
  return Array.isArray(nodeKeys) ? nodeKeys : []
})
const isInParallelRegion = computed(() => parallelBranchNodeKeys.value.length >= 2)

interface TimelineGroup {
  key: string
  label: string
  items: typeof store.history
}

// Group the history timeline by the approval-node key each entry targets so a
// reviewer can scan each branch's decisions without interleaving. Entries
// that lack a `metadata.nodeKey` (e.g. the 'created' row or cc broadcasts
// from before the parallel fork) land in an "其他" group rendered last. The
// group order follows first-seen order in the timeline, so branches appear
// in the order the backend recorded them.
const timelineBranchGroups = computed<TimelineGroup[]>(() => {
  if (!isInParallelRegion.value) return []
  const buckets = new Map<string, TimelineGroup>()
  const order: string[] = []
  const OTHER_KEY = '__other'
  for (const item of store.history) {
    const nodeKey = typeof item.metadata?.nodeKey === 'string' ? item.metadata.nodeKey : null
    const bucketKey = nodeKey && parallelBranchNodeKeys.value.includes(nodeKey) ? nodeKey : OTHER_KEY
    if (!buckets.has(bucketKey)) {
      order.push(bucketKey)
      buckets.set(bucketKey, {
        key: bucketKey,
        label: bucketKey === OTHER_KEY ? t.value.otherBucket : nodeLabel(bucketKey),
        items: [],
      })
    }
    buckets.get(bucketKey)!.items.push(item)
  }
  return order.map((key) => buckets.get(key)!)
})

// ---------------------------------------------------------------------------
// UX B2-08: current handler + upcoming nodes ("卡在谁那里 / 接下来到谁")
// ---------------------------------------------------------------------------
// The history timeline above only ever has PAST actions — there is no history row for the
// CURRENTLY open step — so a requester can't tell who it's stuck with or what comes next. This
// synthesizes that (NOT real history rows) and is rendered at the very end of the timeline, only
// while the instance is still `pending`.

// Every node key with an active pending assignment right now. Single source of truth for both
// `isMyTurn` (above) and `currentHandlerEntries` (below) — mirrors the same parallel-vs-linear
// resolution `isMyTurn` used inline before this slice.
const currentActiveNodeKeys = computed<string[]>(() => {
  if (!approval.value) return []
  if (parallelBranchNodeKeys.value.length > 0) return parallelBranchNodeKeys.value
  return approval.value.currentNodeKey ? [approval.value.currentNodeKey] : []
})

interface CurrentHandlerEntry {
  assignmentId: string
  label: string
  wait: string
  /** 撤销轮: the entry carries the V1 word, not a person (撤销锁 §15.6 P-6). */
  seatNamesWithheld?: boolean
}

// `assignment.metadata` carries no display name today — only `assigneeId` (see
// `ApprovalAssignmentDTO`). Prefers a future `metadata.assigneeName` if the backend ever adds one.
//
// P7-R2 gate hardening (P2-2): this used to fall back to the raw `assigneeId`, rendered
// unconditionally at `当前处理人：{{ entry.label }}` on every PENDING instance with an active user
// assignment — the single most reachable member-facing raw-id leak found in this file (not an
// exotic drift shape, the ordinary case). `metadata.assigneeName` has zero producers repo-wide
// today, so this reachable branch was effectively always the values-free "审批人" placeholder.
//
// member-display-identity (2026-08-19): now tries the shared authorized-scope resolver
// (`getResolvedUserName`, backed by `/api/approvals/directory/resolve`) BEFORE falling back to
// the generic placeholder — `currentHandlerEntries` below `ensureUserNamesResolved`s every id in
// view, so a resolvable assignee now shows their real name instead of "审批人". Still values-free
// on a miss (deactivated account / unresolved): the SAME generic placeholder as before, never the
// raw id.
function assignmentDisplayLabel(assignment: ApprovalAssignmentDTO): string {
  const metaName = assignment.metadata.assigneeName
  if (typeof metaName === 'string' && metaName.trim()) return metaName.trim()
  const resolved = getResolvedUserName(assignment.assigneeId)
  if (resolved) return resolved
  return t.value.approverFallback
}

// One entry per ACTIVE assignment at the current node(s) — every currently-pending handler, not
// just "is it me" (that's `isMyTurn`). `wait` reuses `formatRelativeWait` (B1-03) against
// `updatedAt` rather than `createdAt`: an assignment row carries no timestamp of its own, and
// `updatedAt` — bumped whenever an action actually moves/changes the instance, but NOT by a plain
// comment (see backend `ApprovalProductService`) — approximates "since this step became current"
// far better than the header chip's `createdAt` (since the whole approval was first created).
const currentHandlerEntries = computed<CurrentHandlerEntry[]>(() => {
  const detail = approval.value
  if (!detail || detail.status !== 'pending') return []
  const keys = new Set(currentActiveNodeKeys.value)
  if (keys.size === 0) return []
  const wait = formatRelativeWait(detail.updatedAt, isZh.value)
  const active = detail.assignments.filter((a) => a.isActive && !!a.nodeKey && keys.has(a.nodeKey))
  // 撤销轮 — ratified 撤销锁 §15.6 (P-6) seat display boundary, lift conditions not met: the
  // round's progress names no current approver. One line with the V1 word stands in for the whole
  // node, whatever its seat count.
  if (isCancelRound.value) {
    if (active.length === 0) return []
    return [{
      assignmentId: 'cancel-round-pending',
      label: resolveStatusDisplay('cancelRound', 'cancellation_pending_approval', isZh.value).label,
      wait,
      seatNamesWithheld: true,
    }]
  }
  return active.map((a) => ({ assignmentId: a.id, label: assignmentDisplayLabel(a), wait }))
})

// member-display-identity (2026-08-19): kicks off the batch resolve for every member id this view
// might need to display a name for — every `assignments` row's `assigneeId` (feeds
// `assignmentDisplayLabel`/`reducibleAssignees` above/below) PLUS every history item's
// `metadata.aggregateCancelled` id list (feeds `cancelledAssigneesLabel` below) PLUS (test report
// 2026-10-08 T4cd) the actor id of every history row that stores only that id as its name (feeds
// `historyActorName`). A single
// consolidated `watch` (side effect) rather than one per consumer — they draw from overlapping id
// universes and Vue de-dupes redundant `ensureUserNamesResolved` calls internally anyway. Never
// inside a `computed` — mutating the resolver's cache from within a computed that itself reads
// that cache would be a self-triggering dependency.
watch(
  () => {
    const ids: string[] = []
    for (const a of approval.value?.assignments ?? []) ids.push(a.assigneeId)
    for (const result of visibleHandlerResults(approval.value, currentUserId.value)) {
      ids.push(result.actorId, ...collectFormUserIds(approval.value?.formSchema ?? null, result.values))
    }
    for (const item of store.history) {
      const cancelled = item.metadata?.aggregateCancelled
      if (Array.isArray(cancelled)) for (const id of cancelled) ids.push(String(id))
      // T4cd: a history row whose stored actor name is only the id (see historyActorIdToResolve).
      const unnamedActorId = historyActorIdToResolve(item)
      if (unnamedActorId) ids.push(unnamedActorId)
    }
    return ids
  },
  (ids) => ensureUserNamesResolved(ids),
  { immediate: true },
)

// Test report 2026-10-08 T4b — the member ids held by the form's `user` (人员) values, top-level and
// 明细 columns, feed the same resolver cache `displayFields` and `formatFieldValue` read from.
// Kept a watch of its own (side effect, never inside a computed) beside the consolidated one above.
watch(
  () => collectFormUserIds(approval.value?.formSchema ?? null, approval.value?.formSnapshot ?? null),
  (ids) => ensureUserNamesResolved(ids),
  { immediate: true },
)

// Prefer the instance's FROZEN template version (pinned at creation) over the LIVE template
// loaded below for `nodeLabel` — the live template may have been edited (renamed/reordered/
// removed nodes) since this instance started, which would silently mis-render the "upcoming
// nodes" preview against a graph the instance will never actually traverse. Falls back to the
// live template when no pinned version was reachable (see `onMounted`) — DRIFT RISK: that
// fallback path can render upcoming nodes that no longer match this instance's real remaining
// path.
const pinnedGraph = computed<ApprovalGraph | null>(() => {
  return templateStore.activeVersion?.approvalGraph ?? templateStore.activeTemplate?.approvalGraph ?? null
})

// Parallel regions have no single unambiguous "current node" to walk forward from until the
// branches rejoin at their `joinNodeKey` — skip rather than fabricate a merged/guessed path (the
// "并行中" badge in the header already communicates the parallel state itself).
const upcomingTimelineNodes = computed<UpcomingApprovalNode[]>(() => {
  const detail = approval.value
  if (!detail || detail.status !== 'pending') return []
  if (isInParallelRegion.value) return []
  const currentNodeKey = detail.currentNodeKey
  if (!currentNodeKey) return []
  const graph = pinnedGraph.value
  if (!graph) return []
  return buildUpcomingNodes(graph, currentNodeKey, approval.value?.formSchema ?? null, isZh.value)
})

const actionDialogVisible = ref(false)
const transferDialogVisible = ref(false)
const commentDialogVisible = ref(false)
// Lock-9 OD-L9-10(a): files uploaded (process-attachment route) while the comment dialog is open
// but not yet bound to a `comment` action. `openCommentDialog` resets this to `[]`; `submitComment`
// clears it (WITHOUT deleting — the server has just bound them) BEFORE closing the dialog, so the
// close-watcher below only ever DELETEs uploads that were never submitted.
const commentStagedAttachments = ref<Array<{ id: string; name: string }>>([])
const commentAttachmentUploading = ref(false)
// Round 4 (B17): this is the write gate itself (`actionsEnabled`, declared with the verbs above),
// not a second copy of one of its conjuncts. Uploading a process attachment IS a write, so it is
// refused in every state a verb is: the displayed instance is not the route's, a detail read for it
// is still in flight, or its last read failed. It carried only `instanceConsistent` before, which
// had already drifted from the gate twice (the in-flight conjunct, then the read-failed one) under
// a comment claiming the two could not — so what makes drift impossible now is the SAME ref rather
// than the assertion: a fourth conjunct added to `actionsEnabled` reaches this input with no edit
// here. What is deliberately NOT shared is reachability — the 评论 button that opens this dialog is
// itself gated, so this predicate governs a dialog that was already open when the state changed.
const commentAttachmentContextCurrent = actionsEnabled
// Captured at each pick; incremented (invalidated) by retract BEFORE staged cleanup so a later-
// resolving upload cannot append into a closed/unmounted/switched context. Empty staged lists
// still invalidate — that is the in-flight-pick case (nothing to retract yet).
let commentAttachmentLifecycleGeneration = 0
// Cancel/close (取消 button, mask click, ESC — all flip `commentDialogVisible` via v-model) must
// retract any staged-but-never-bound process attachment: otherwise it sits as an unbound orphan
// until the 168h sweep AND keeps consuming the per-staged-instance upload budget (OD-L9-8's
// disclosed shape gap — see the PR body). Runs only when the list is non-empty, so the
// post-successful-submit close (list already cleared) never issues a DELETE for an id the server
// just bound.
//
// Lock-9 FE fix round (2026-08-22, gate P3-2): this watcher only fires on a `commentDialogVisible`
// true→false transition. Two exits never produce that transition and were leaking staged uploads:
// (a) unmounting this view entirely (route change to a DIFFERENT view) — no watcher on an unmounted
// component's own ref ever runs again; (b) 下一条/deep-link navigation, which changes
// `route.params.id` IN PLACE without unmounting (same precedent as this file's own `:key`
// comment above) — `commentDialogVisible` stays whatever it was across the reload. Factored into
// `retractStagedCommentAttachments` and called from both `onBeforeUnmount` and the params-id watch
// below, in addition to this close-watcher.
//
// Lock-9 C1: retract ALSO invalidates the in-flight pick token first. An upload that is still
// awaiting has not yet landed in `commentStagedAttachments`, so the empty-list early-return
// used to skip cleanup; when the deferred success resolved it appended onto the dead/switched
// instance. Dialog close uses this same retract, so it is covered without a third site.
function retractStagedCommentAttachments(): void {
  commentAttachmentLifecycleGeneration += 1
  commentAttachmentUploading.value = false
  const staged = commentStagedAttachments.value
  if (staged.length === 0) return
  commentStagedAttachments.value = []
  for (const item of staged) {
    void deleteApprovalAttachment(item.id).catch(() => {
      // Best-effort retraction: a transient DELETE failure leaves an unbound server-side orphan,
      // which the TTL/reconciler must collect — the dialog is already closed, there is no UI left
      // to report this failure into.
    })
  }
}

function isLiveCommentAttachmentPick(generation: number, instanceId: string): boolean {
  return generation === commentAttachmentLifecycleGeneration
    && commentAttachmentContextCurrent.value
    && approval.value?.id === instanceId
}

watch(commentDialogVisible, (visible, wasVisible) => {
  if (visible || !wasVisible) return
  retractStagedCommentAttachments()
})

onBeforeUnmount(() => {
  retractStagedCommentAttachments()
})
const returnDialogVisible = ref(false)
const currentAction = ref<ApprovalActionType>('approve')
const actionComment = ref('')
const handlerWrites = ref<Record<string, unknown>>({})
const handlerDialogContext = ref<string | null>(null)
// Bind the draft to the exact displayed node and read snapshot, including field permissions.
// A same-instance refresh must not transplant typed values into a later node or changed form.
const handlerReadContext = computed(() => {
  const detail = approval.value
  return detail ? JSON.stringify([detail.id, detail.currentNodeKey, detail.updatedAt,
    detail.formSchema, detail.formSnapshot, detail.fieldAccess, detail.handlerOpinionRequired, detail.handlerWorkMode, detail.version]) : null
})
const handlerContextCurrent = computed(() => handlerDialogContext.value !== null
  && handlerDialogContext.value === handlerReadContext.value && canHandle.value)
const handlerStates = computed(() => handlerFieldStates(approval.value?.formSchema,
  approval.value?.formSnapshot, approval.value?.fieldAccess, handlerWrites.value, approval.value?.handlerWorkMode === 'independent'))
// B1-04, extended by P5-C-1: dialog-scoped failure message, now shared by ALL SIX member-action
// dialogs (approve/reject/comment originally; transfer/add-sign/reduce-sign/return joined in
// P5-C-1's failure-surfacing unification — see `handleMemberActionFailure` below). Cleared on
// every dialog's own `open*` / next submit attempt, so a stale error from one verb's dialog can
// never bleed into a freshly-opened OTHER dialog. The catch blocks set it INSTEAD OF a generic
// toast so the reader sees the server's actual reason without losing their typed comment/pick —
// the dialog stays open. A POLICY denial (§2.3) is the one exception: it still toasts (the honest
// copy) AND closes the dialog, so there is nothing for this ref to render. Non-dialog actions
// (revoke's popconfirm) are unaffected and keep their own toast (see `handleRevoke`).
const actionDialogError = ref<string | null>(null)
// B3-13 按动作 loading: which action's request is in flight right now (null = none). Each action
// button/dialog-confirm binds `:loading` to `inFlightAction === '<its action>'` so ONLY the
// button whose request is running spins/disables — the store-global `loading` flag (also set by
// plain detail/history refreshes) no longer freezes the whole bar. Every submit helper sets it
// in a try/finally, so it clears on success AND failure; the shared early-return below keeps the
// previous one-action-at-a-time behavior without visually disabling the other buttons.
const inFlightAction = ref<ApprovalActionType | null>(null)
const transferUserId = ref('')
const returnTargetNodeKey = ref('')
// P1-B 加签/减签 dialog state.
const addSignDialogVisible = ref(false)
const addSignUserIds = ref<string[]>([])
// B3-04 D-2: the repeated-pick picker's OWN transient slot (always reset to null after each pick
// so it is ready for the next one) + a display-name side map keyed by id (ApprovalUserPicker only
// carries ids in `addSignUserIds` — the submit payload shape — so the chip labels need their own
// lookup, populated from the picker's richer `select` event).
const addSignPickerValue = ref<string | null>(null)
const addSignUserLabels = ref<Record<string, string>>({})
// Lock-5 B-2 retired the `前加签` arm (byte-identical to `并加签` outside a parallel region).
// F4-S1 (L5-B, OD-L5-4(b)) adds the one arm that genuinely differs — `'after'` — so the placement
// is user-selectable again, defaulting to the shipped `'parallel'` (`CLIENT_ADD_SIGN_MODE`), and
// the aggregation for the appended round is asked only when it governs something (≥2 addees).
const addSignPlacement = ref<ClientAddSignPlacement>(CLIENT_ADD_SIGN_MODE)
const addSignAggregation = ref<ClientAddSignAggregation>('all')
const addSignAggregationRequired = computed(
  () => addSignPlacement.value === 'after' && addSignUserIds.value.length >= 2,
)
const reduceSignDialogVisible = ref(false)
const reduceSignUserId = ref('')

// P1-B 减签 picker — only previously add-signed (`metadata.addSign === true`),
// still-active, user-typed assignments at the CURRENT node are reducible.
// Requester-original / template-resolved / role rows are never listed (mirrors
// the backend `reduce_sign` `removable` predicate — INV-2).
//
// Values-free doctrine (mirrors `assignmentDisplayLabel` above): the option LABEL an admin reads
// must never be the raw internal `assigneeId` — `metadata.assigneeName` has zero producers
// repo-wide today, so this used to be the reachable, ordinary-path leak, not an exotic shape. The
// picker still needs its options MUTUALLY DISTINGUISHABLE (an admin must be able to tell which
// seat they are removing), so the fallback is a stable per-list ordinal (`成员 N`), not a single
// repeated generic string. `assigneeId` stays the option VALUE (the actual submit payload) —
// only the LABEL text changes.
//
// member-display-identity (2026-08-19) — owner directive: 减签 is a FLOW-CHANGING selector (it
// removes a real approval seat), so a member who cannot be resolved to an identifiable name must
// be DISABLED, never just relabelled with an ordinal and left pickable — a blind ordinal personnel
// change is exactly what this directive forbids. `disabled` is `true` for BOTH "not yet resolved"
// and "confirmed unresolved" (see directoryResolve.ts's tri-state doc) — there is no window where
// an unconfirmed option is briefly selectable. When resolved, the real name replaces the ordinal
// AND the option becomes selectable.
const reducibleAssignees = computed<Array<{ assigneeId: string; label: string; disabled: boolean }>>(() => {
  if (!approval.value || approval.value.status !== 'pending') return []
  const currentNodeKey = approval.value.currentNodeKey
  if (!currentNodeKey) return []
  const seen = new Set<string>()
  const result: Array<{ assigneeId: string; label: string; disabled: boolean }> = []
  let ordinal = 0
  for (const assignment of approval.value.assignments) {
    if (!assignment.isActive) continue
    if (assignment.type !== 'user') continue
    if (assignment.nodeKey !== currentNodeKey) continue
    if (assignment.metadata?.addSign !== true) continue
    if (seen.has(assignment.assigneeId)) continue
    seen.add(assignment.assigneeId)
    ordinal += 1
    const metaName = assignment.metadata?.assigneeName
    const trimmedMetaName = typeof metaName === 'string' ? metaName.trim() : ''
    const resolvedName = trimmedMetaName || getResolvedUserName(assignment.assigneeId)
    const label = resolvedName || memberOrdinal(ordinal)
    result.push({ assigneeId: assignment.assigneeId, label, disabled: !resolvedName })
  }
  return result
})

// ---------------------------------------------------------------------------
// 退回 candidates
// ---------------------------------------------------------------------------
// The server's `returnableNodeKeys` is the only source of truth: the targets its return gate would
// accept right now, walked on the instance's frozen runtime graph (see the field's doc on
// `UnifiedApprovalDTO`). An array is offered verbatim, in the gate's trail order; `[]` offers nothing
// and the button's `v-if` hides 退回. `Array.isArray`, not truthiness: absent / `null` means not
// computed — an older server, or an instance without a walkable frozen graph (bridged / legacy) —
// and then the list is the legacy one, as before any filtering: every visited node key but the
// cursor, `start` and `end`, first occurrence in `store.history` order. The return gate still
// refuses an illegal target with its own typed 409.
const returnableNodes = computed(() => {
  if (!approval.value || approval.value.status !== 'pending') return []
  const serverKeys = approval.value.returnableNodeKeys
  if (Array.isArray(serverKeys)) {
    return serverKeys.map((key) => ({ key, label: nodeLabel(key) }))
  }
  const currentNodeKey = approval.value.currentNodeKey
  const visited = new Set<string>()
  for (const h of store.history) {
    const nk = h.metadata?.nodeKey as string | undefined
    if (nk && nk !== currentNodeKey && nk !== 'start' && nk !== 'end') {
      visited.add(nk)
    }
  }
  return Array.from(visited).map((key) => ({
    key,
    label: nodeLabel(key),
  }))
})

const actionDialogTitle = computed(() =>
  currentAction.value === 'handle' ? t.value.actionDialogHandle
    : currentAction.value === 'approve' ? t.value.actionDialogApprove : t.value.actionDialogReject,
)

// B1-04: reject-comment pre-flight. `policy.rejectCommentRequired` defaults to "required" — only
// an explicit `false` waives it, so an absent/legacy policy snapshot stays conservative. Scoped to
// the reject action only; the 通过 dialog's "审批意见" stays optional (mirrors the add-sign
// disabled-until-complete pattern already used by `submitAddSign`/`submitReduceSign` below).
// Lock-5 §1.3 / gate CR-3 — derived from the EFFECTIVE (node-level, snapshot-fallback) requirement
// the server resolved, not from the `policy.rejectCommentRequired` literal. Three values, so the
// APPROVE side is wired too and not merely relabelled: `'always'` requires a comment on 通过 as well
// as 驳回, `'reject_only'` reproduces today exactly, `'never'` requires neither. The legacy literal
// stays the fallback for a bridged/legacy instance that ships no `nodeOperations`.
const effectiveCommentRequired = computed<'never' | 'reject_only' | 'always'>(() => {
  const resolved = approval.value?.nodeOperations?.commentRequired
  if (resolved) return resolved
  return approval.value?.policy?.rejectCommentRequired === false ? 'never' : 'reject_only'
})
const commentRequiredForAction = computed(() => {
  if (currentAction.value === 'reject') return effectiveCommentRequired.value !== 'never'
  if (currentAction.value === 'approve') return effectiveCommentRequired.value === 'always'
  if (currentAction.value === 'handle') return approval.value?.handlerOpinionRequired === true
  return false
})
// Retained name: four template bindings and several specs key on the reject-side meaning.
const rejectCommentRequired = computed(() => currentAction.value === 'reject' && commentRequiredForAction.value)
const actionCommentLabel = computed(() => {
  if (currentAction.value === 'handle') return commentRequiredForAction.value ? t.value.handlerOpinionRequired : t.value.handlerOpinion
  if (rejectCommentRequired.value) return t.value.rejectReasonRequired
  return commentRequiredForAction.value ? t.value.opinionRequired : t.value.opinion
})
const actionCommentPlaceholder = computed(() => (rejectCommentRequired.value ? t.value.rejectReasonPlaceholder : t.value.opinionPlaceholder))
const actionConfirmDisabled = computed(() => (commentRequiredForAction.value && !actionComment.value.trim())
  || (currentAction.value === 'handle' && (!handlerContextCurrent.value || handlerFieldsMissingRequired(handlerStates.value))))

// B1-05: quick-phrase chips for whichever action's dialog is currently open — this user's own
// recently-used phrases (most-recent-first) first, then the fixed preset list, deduped, capped
// at 5. `currentAction` is kept in sync with the open dialog by `openActionDialog`/
// `openCommentDialog` below.
const quickPhraseChips = computed<string[]>(() => {
  const merged = [...recentPhrases(currentUserId.value, currentAction.value), ...phrasesForAction(currentAction.value)]
  return Array.from(new Set(merged)).slice(0, 5)
})

function applyQuickPhrase(phrase: string): void {
  actionComment.value = actionComment.value ? `${actionComment.value}，${phrase}` : phrase
}

/**
 * Only remembers a submitted comment as a quick-phrase shortcut when it exactly matches one of
 * the phrases OFFERED for the currently open dialog's action (recent ∪ preset, i.e.
 * `quickPhraseChips` at submit time) — free-typed comments are never persisted, so this can't
 * become a backdoor free-text log.
 */
function rememberQuickPhraseIfOffered(comment: string): void {
  if (!quickPhraseChips.value.includes(comment)) return
  rememberPhrase(currentUserId.value, currentAction.value, comment)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// UF-3: the header status tag now renders via <StatusTag domain="approvalInstance"> (see
// utils/statusDomains.ts). `statusTagType` stays — it's still used below by
// `timelineActionTagType` to color the timeline's per-entry ACTION tag (approve/reject/pending
// are borrowed here as an action-outcome palette, not a rendered instance status — the timeline's
// own event-kind badges like 自动审批/会签完成/退回 are a separate, out-of-scope concept; see
// `.approval-detail__meta-badge*`).
function statusTagType(status: string) {
  const map: Record<string, string> = {
    pending: 'warning',
    approved: 'success',
    rejected: 'danger',
    revoked: 'info',
    cancelled: 'info',
  }
  return map[status] ?? ''
}

function actionLabel(action: string, metadata?: Record<string, unknown>) {
  if (isAutomaticHandlerAction(action, metadata)) return t.value.autoHandled
  if (action === 'handle' && approval.value?.batchPost?.postProgress.some(post => post.nodeKey === metadata?.nodeKey)) {
    return batchSubmitLabel(isZh.value)
  }
  if (action === 'approve' && metadata?.autoApproved) return t.value.autoPassed
  // 撤销锁 P-2 / lock:131: a cancel round the SYSTEM closed writes a `reject` row whose bounded
  // close-reason token (`cancelRoundCloseReason`, whitelisted onto the history DTO) is what tells it
  // apart from an approver's 驳回 — render the V5 / V6 word, never 「驳回」.
  if (action === 'reject' && typeof metadata?.cancelRoundCloseReason === 'string') {
    const key = cancelRoundStatusKeyFromApproval('rejected', { kind: 'resolved', closeReason: metadata.cancelRoundCloseReason })
    return resolveStatusDisplay('cancelRound', key, isZh.value).label
  }
  if (action === 'sign' && metadata?.autoCancelled) return t.value.autoInvalidated
  // Lock-3 §2.1 — a handler submission renders as 办理 in the timeline (never the raw English verb).
  // O-8 / F8-1: the verb table lives in approvalDetailLabels.ts (HISTORY_ACTION_ZH / _EN).
  const map: Record<string, string> = isZh.value ? HISTORY_ACTION_ZH : HISTORY_ACTION_EN
  return map[action] ?? action
}

type HistoryActorFields = { action?: string; actorId?: string | null; actorName?: string | null; metadata?: Record<string, unknown> | null }

function isAutomaticHandlerAction(action?: string, metadata?: Record<string, unknown> | null): boolean {
  return action === 'handle'
    && (metadata?.reason === 'handler-dedup-adjacent' || metadata?.reason === 'handler-dedup-historical')
}

// Test report 2026-10-08 T4cd — the engine's own actor sentinels. Since the platform branch of
// `/history` started sending its camelCase fields, the stored actor reaches this view as written:
// `'system'` with the English name 'System' (cc rows and the any-mode aggregate-cancel `sign`
// rows), and every `system:`-prefixed sentinel — timeout, departure, cancel round, auto-approval —
// with the sentinel itself as the name. None of them is a person and none may render verbatim;
// the prefix rule is the server's own (`isSystemSentinelActor`, ApprovalAssigneeResolver.ts).
function historySystemActorKind(actorId: string | null | undefined): 'autoApproval' | 'system' | null {
  if (typeof actorId !== 'string') return null
  if (actorId === 'system:auto-approval') return 'autoApproval'
  if (actorId === 'system' || actorId.startsWith('system:')) return 'system'
  return null
}

// T4cd — a person row whose stored name is the id itself: the writer only had the id (`name ?? email
// ?? id` at write time for an account with neither, or the `original_approver` auto-approval mode,
// which stores the approver's id as the name). Such a row is named through the directory resolver
// (ensured by the consolidated watch below), never by printing the id.
// A row with NO stored name is deliberately not resolved (gate r1 P2-2). No platform writer stores
// one (every route falls back to the id); the rows that carry none are a `plm:` instance's upstream
// rows (`actorName: null`, the UPSTREAM system's user id as `actorId`), and looking such an id up in
// the local directory could name an unrelated local account. They keep the system fallback.
function historyActorIdToResolve(item: HistoryActorFields): string | null {
  if (isAutomaticHandlerAction(item.action, item.metadata)) return null
  const actorId = typeof item.actorId === 'string' ? item.actorId.trim() : ''
  if (!actorId || historySystemActorKind(actorId)) return null
  const storedName = (item.actorName ?? '').trim()
  return storedName === actorId ? actorId : null
}

// Timeline / record-table actor label. The cancel-round system closure writes a sentinel as BOTH its
// actor id and actor name (lock:131 「系统终结身份」); it is shown as 「系统」, never as the raw id —
// and so, since T4cd, is every other engine sentinel (see historySystemActorKind). A row with no
// actor fields at all (a server that sends only the snake_case columns) keeps the 「系统」 fallback,
// and so does a row whose stored name is missing or blank (see historyActorIdToResolve), which
// would otherwise render an empty label.
function historyActorName(item: HistoryActorFields): string {
  if (isAutomaticHandlerAction(item.action, item.metadata)) return t.value.systemAutoHandling
  if (item.metadata?.autoApproved) return t.value.systemAutoApproval
  if (isCancelRoundSystemActor(item.actorId, item.actorName)) return t.value.system
  const systemKind = historySystemActorKind(item.actorId)
  if (systemKind === 'autoApproval') return t.value.systemAutoApproval
  if (systemKind === 'system') return t.value.system
  const unresolvedId = historyActorIdToResolve(item)
  if (unresolvedId) return getResolvedUserName(unresolvedId) ?? unknownUserLabel(isZh.value)
  return (item.actorName ?? '').trim() || t.value.system
}

// The record table's synthetic 结束 row and the 复制摘要 text state the instance's status through the
// SAME domain selector as the header tag, so a system-closed cancel round never reads 「已驳回」 there.
function instanceStatusLabel(detail: UnifiedApprovalDTO): string {
  const tag = approvalStatusTagProps(detail)
  return resolveStatusDisplay(tag.domain, tag.status, isZh.value).label
}

// G-B2-09: initial-letter avatar for timeline actors — display only, token-styled.
function actorInitial(item: HistoryActorFields): string {
  if (isAutomaticHandlerAction(item.action, item.metadata)) return t.value.systemInitial
  if (item.metadata?.autoApproved) return t.value.systemInitial
  if (isCancelRoundSystemActor(item.actorId, item.actorName)) return t.value.systemInitial
  // T4cd: every engine sentinel gets the system avatar; an id-only person row takes its initial
  // from the label historyActorName shows (resolved name or the values-free fallback), not the id.
  if (historySystemActorKind(item.actorId)) return t.value.systemInitial
  const name = (historyActorIdToResolve(item) ? historyActorName(item) : (item.actorName ?? '')).trim()
  return name ? Array.from(name)[0]! : t.value.systemInitial
}

function timelineItemType(action: string, toStatus: string): string {
  if (action === 'return') return 'warning'
  if (action === 'approve') return 'success'
  if (action === 'reject') return 'danger'
  if (action === 'transfer') return 'warning'
  if (action === 'revoke') return 'warning'
  if (toStatus === 'pending') return 'primary'
  return 'info'
}

function timelineActionTagType(action: string, metadata?: Record<string, unknown>): string {
  if (isAutomaticHandlerAction(action, metadata)) return 'info'
  if (action === 'approve' && metadata?.autoApproved) return 'info'
  if (action === 'return') return 'warning'
  return statusTagType(action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'pending')
}

function timelineIcon(action: string, metadata?: Record<string, unknown>) {
  if (isAutomaticHandlerAction(action, metadata)) return Bell
  if (action === 'return') return RefreshLeft
  if (action === 'approve' && metadata?.autoApproved) return Bell
  const map: Record<string, any> = {
    approve: Check,
    reject: Close,
    transfer: Right,
    comment: ChatDotSquare,
    cc: Bell,
    revoke: RefreshLeft,
    add_sign: CirclePlus,
    reduce_sign: Remove,
  }
  return map[action] ?? undefined
}

function hasTimelineMetadata(metadata?: Record<string, unknown>): boolean {
  if (!metadata) return false
  return !!(
    metadata.autoApproved
    || metadata.approvalMode
    || metadata.aggregateComplete
    || metadata.aggregateCancelled
    || metadata.autoCancelled
    || metadata.aggregateCancelledBy
    || metadata.nodeKey
    || metadata.targetNodeKey
  )
}

// UI-6: table-specific variant of `hasTimelineMetadata` above. The table has its OWN 节点名称
// column, so a bare `metadata.nodeKey` (with nothing else) must not open an empty
// `.approval-detail__timeline-meta` container the way the timeline's combined
// header+badges block tolerates — this mirrors exactly the badge `v-if`s actually rendered in
// the table cell below (autoApproved / approvalMode / aggregateComplete /
// cancelledAssigneesLabel / sign+autoCancelled / return+targetNodeKey), nothing more.
function hasRecordTableBadgeMetadata(metadata?: Record<string, unknown> | null, action?: string | null): boolean {
  if (!metadata) return false
  return !!(
    metadata.autoApproved
    || metadata.approvalMode
    || metadata.aggregateComplete
    || cancelledAssigneesLabel(metadata)
    || (action === 'sign' && metadata.autoCancelled)
    || (action === 'return' && metadata.targetNodeKey)
  )
}

function approvalModeLabel(mode: string): string {
  const map: Record<string, string> = isZh.value ? APPROVAL_MODE_ZH : APPROVAL_MODE_EN
  return map[mode] ?? mode
}

// O-8 / F8-1: the history badges' interpolated copy, one locale at a time.
function approvalModeText(mode: string): string {
  return isZh.value ? `审批模式: ${approvalModeLabel(mode)}` : `Mode: ${approvalModeLabel(mode)}`
}
function overriddenByText(by: unknown): string {
  const who = typeof by === 'string' && by ? by : t.value.requesterFallback
  return isZh.value ? `（已被 ${who} 的决定覆盖）` : `(overridden by ${who}'s decision)`
}
function returnedToText(node: string): string {
  return isZh.value ? `退回至: ${node}` : `Returned to: ${node}`
}
function nodeText(node: string): string {
  return isZh.value ? `节点: ${node}` : `Node: ${node}`
}
function groupCountText(count: number): string {
  return isZh.value ? `${count} 条` : `${count} ${count === 1 ? 'entry' : 'entries'}`
}
function currentHandlerText(label: string): string {
  return isZh.value ? `当前处理人：${label}` : `Current approver: ${label}`
}
function memberOrdinal(ordinal: number): string {
  return isZh.value ? `成员 ${ordinal}` : `Member ${ordinal}`
}

/**
 * Builds a muted note listing sibling approvers whose active assignments were cancelled by
 * an any-mode (或签) first-wins resolution. Returns empty string when metadata carries no
 * aggregateCancelled list or when the list is empty — callers `v-if` on the truthy string.
 */
// P7-R2 candidate #2 fix (values-free doctrine, confirmed member-facing raw-id exposure): resolve
// each cancelled sibling to a display name — first from data already in scope (the instance's own
// `assignments` array's `metadata.assigneeName`, if a producer ever sets it), then (2026-08-19)
// from the shared authorized-scope resolver cache (`getResolvedUserName`, ensured by the
// consolidated watcher above). If EVERY id resolves to a real name, join the names; if any id has
// no reachable name, fall back to a values-free count instead of a partial name list padded with a
// repeated generic placeholder (which would read as a formatting bug more than a redaction).
// Either branch, a raw user id is never rendered.
function cancelledAssigneesLabel(metadata?: Record<string, unknown>): string {
  if (!metadata) return ''
  const cancelled = metadata.aggregateCancelled
  if (!Array.isArray(cancelled) || cancelled.length === 0) return ''
  const assignments = approval.value?.assignments ?? []
  const names: string[] = []
  for (const id of cancelled) {
    const idStr = String(id)
    const match = assignments.find((a) => a.assigneeId === idStr)
    const metaName = match?.metadata?.assigneeName
    if (typeof metaName === 'string' && metaName.trim()) {
      names.push(metaName.trim())
      continue
    }
    const resolved = getResolvedUserName(idStr)
    if (resolved) {
      names.push(resolved)
      continue
    }
    // No display name reachable from already-loaded metadata OR the resolver — render a
    // values-free count rather than ever falling back to the raw id.
    return isZh.value ? `其他 ${cancelled.length} 位审批人已失效` : `${cancelled.length} other approver(s) no longer needed`
  }
  return isZh.value ? `其他审批人已失效: ${names.join('、')}` : `Other approvers no longer needed: ${names.join(', ')}`
}

// P7-R2 candidate #3 fix (values-free doctrine, HIGHEST PRIORITY confirmed exposure — fires on
// ordinary template drift, not an exotic shape): prefer the LIVE template's current name (the
// common case, and the freshest one when the node still exists); when the live template no
// longer carries this key (renamed/reordered/removed since this row's node ran), fall back to a
// values-free "节点已变更" — never the raw internal node key (mirrors the "附件已删除" tombstone
// convention already used for a deleted attachment ref above).
//
// P7-R2 gate hardening (P2-1): an earlier revision also tried `pinnedGraph` (the FROZEN template
// version pinned at instance creation) as a second fallback before the values-free placeholder.
// That branch is dead for its intended audience: `pinnedGraph` only resolves once
// `templateStore.activeVersion` loads, and `loadVersion` calls
// `GET /api/approval-templates/:id/versions/:versionId`, which is
// `approvalTemplateAdminGuard`-gated (routes/approvals.ts:756, requiring
// `approval-templates:manage`/`approvals:admin-templates`) — ordinary members never have
// permission to reach it, so `activeVersion` stays null and `pinnedGraph` null-coalesces straight
// back to `activeTemplate?.approvalGraph`, the SAME live graph already searched one line above.
// Removed rather than left as a branch that only ever fires for template admins while its own
// comment implied it worked for everyone. Showing the historical name to ordinary members is a
// real enhancement worth having, but it needs the pinned graph exposed on a surface members can
// already read (e.g. frozen alongside `formSchema` on the instance DTO itself, the way
// `formSchema` is already frozen from the pinned version without an admin-guarded fetch) — that is
// backend work and a separate follow-up slice, not something this frontend-only fix can do without
// adding a new endpoint or widening the admin guard (both out of scope here).
//
// Test report 2026-10-08 T4cd (node half): platform `/history` rows now carry their `nodeKey`, so
// this runs for every platform instance. The template store is app-wide and `loadTemplate` leaves
// it untouched on failure — a viewer outside this template's visibility scope gets a 404 — so it
// can still hold ANOTHER template, whose nodes often share default keys (`approval_1`, …). Only
// this instance's own template may name its nodes; any other falls to the values-free placeholder.
function nodeLabel(nodeKey: string): string {
  if (!nodeKey) return '-'
  const template = templateStore.activeTemplate
  const ownTemplate = template && template.id === approval.value?.templateId ? template : null
  const live = ownTemplate?.approvalGraph.nodes.find((entry) => entry.key === nodeKey)
  if (live?.name?.trim()) return live.name.trim()
  return t.value.nodeChanged
}

function formatDate(dateStr: string) {
  if (!dateStr) return '-'
  if (isAttendanceSourcedApproval.value) return formatAttendanceSourcedInstant(dateStr) ?? dateStr
  // Shared approval-time formatter: same text as before plus the zone it is shown in.
  return formatApprovalInstant(dateStr, isZh.value ? 'zh-CN' : 'en-US') ?? dateStr
}

// P7-R2 candidate #1 fix (values-free doctrine, confirmed member-facing raw-JSON exposure):
// detail/sub-form leaf columns are scalar-only by contract (`DETAIL_LEAF_FIELD_TYPES` excludes
// `record-link`/`detail` nesting), so an object reaching here is either a legacy/malformed
// snapshot or a richer shape than the leaf contract promises. Never render raw JSON to an
// ordinary user — surface a known display key if the shape happens to carry one (mirrors
// `recordLinkField.ts`'s displayValue convention), else a typed, values-free placeholder.
function objectDisplayValue(value: Record<string, unknown>): string {
  for (const key of ['displayValue', 'name', 'label', 'title'] as const) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return t.value.complexValue
}

// P7-R2 gate hardening (P2-2/P3-2): the array branch used to `.join(', ')` every element
// verbatim, including a leaf-contract-violating array of raw record/user ids (only `multi-select`
// legitimately produces an array here, and only as a set of the column's OWN defined option
// values). A bare string element has no structural signal distinguishing "a raw id" from "a
// legitimate option value" — resolving that ambiguity with a hand-built id-shape heuristic would
// be exactly the kind of home-grown normalizer the values-free doctrine warns against. Use the
// REPO'S OWN whitelist instead: `column.options` (already defined at authoring time for every
// select/multi-select field). A stored value found in that whitelist renders its label; anything
// else — including a contract-violating raw id — renders a values-free placeholder, never
// verbatim. Object elements resolve through the same known-key-or-placeholder logic as a
// single object value above.
function formatFieldValue(value: unknown, column?: DetailDisplayColumn): string {
  if (value === null || value === undefined) return '-'
  // Test report 2026-10-08 T4b: a 明细 `user` column renders resolved names exactly like a top-level
  // `user` field (`formatUserFieldValue`), never the stored id or an embedded name.
  if (column?.type === 'user') return formatUserFieldValue(value, getResolvedUserName, isZh.value)
  if (Array.isArray(value)) {
    const byValue = column?.options?.length
      ? new Map(column.options.map((opt) => [opt.value, opt.label]))
      : null
    return value
      .map((entry) => {
        if (byValue) return byValue.get(String(entry)) ?? t.value.unknownOption
        if (entry !== null && typeof entry === 'object') return objectDisplayValue(entry as Record<string, unknown>)
        // No options whitelist for this column and a bare (non-object) element — every leaf type
        // other than `multi-select` expects a single scalar, so an array reaching here at all is
        // already an anomalous/contract-violating shape; a values-free placeholder is the safe
        // default rather than trusting an unvalidated element.
        return t.value.unknownOption
      })
      .join(', ')
  }
  if (typeof value === 'object') return objectDisplayValue(value as Record<string, unknown>)
  return String(value)
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function goBack() {
  router.push(cameFromTodo(route?.fullPath) ? '/todo' : { name: 'approval-list' })
}

// G-B2-10: after a successful approve/reject, offer the next pending item — clearing N items
// costs N×(back+scan+click) without it. Target computed at CLICK time from the store's pending
// list (freshest view), always excluding the just-acted instance; deep-link entries with an
// empty/unloaded list simply render no button (no new fetch — display only).
const showNextEntry = ref(false)

const nextPendingApproval = computed(() => {
  const currentId = route.params.id as string
  return store.pendingApprovals.find((entry) => entry.id !== currentId) ?? null
})

function goNextPending() {
  const next = nextPendingApproval.value
  if (!next) return
  showNextEntry.value = false
  router.push({ name: 'approval-detail', params: { id: next.id } })
}

function retryLoad() {
  const id = route.params.id as string
  store.error = null
  Promise.all([store.loadDetail(id), store.loadHistory(id)])
}

// UX B2-13 (再次提交) — route to the SAME template's fill page, carrying this instance's id as
// `fromInstance` so `ApprovalNewView` can load it and prefill the fresh draft (see
// `prefillFromSnapshot`). Does NOT submit anything itself — the requester still reviews + submits
// the new draft normally (B2-15 validation, B2-07 preview, etc. all still apply).
function handleResubmit(): void {
  const detail = approval.value
  if (!detail?.templateId) return
  router.push({
    name: 'approval-create',
    params: { templateId: detail.templateId },
    query: { fromInstance: detail.id },
  })
}

function openAttendanceRequest() {
  if (!actionsEnabled.value || !canOpenAttendance.value || !approval.value || !isAttendanceSourcedApproval.value) return
  void router.push({ name: 'attendance', query: attendanceRequestQuery(approval.value) })
}

function openActionDialog(action: 'approve' | 'reject' | 'handle') {
  if (isAttendanceSourcedApproval.value || !actionsEnabled.value) return
  if (action === 'handle' ? !canHandle.value : !canDecidePrimary.value) return
  handlerWrites.value = {}
  handlerDialogContext.value = action === 'handle' ? handlerReadContext.value : null
  currentAction.value = action
  actionComment.value = ''
  actionDialogError.value = null
  actionDialogVisible.value = true
}

function openTransferDialog() {
  transferUserId.value = ''
  actionComment.value = ''
  // P5-C-1: stale-error guard — every `open*` resets the shared `actionDialogError` so a failure
  // left over from a DIFFERENT verb's dialog can never render in this freshly-opened one.
  actionDialogError.value = null
  transferDialogVisible.value = true
}

function openReturnDialog() {
  returnTargetNodeKey.value = ''
  actionComment.value = ''
  actionDialogError.value = null
  returnDialogVisible.value = true
}

function openCommentDialog() {
  // B1-05: keeps `currentAction` in sync with the open dialog so `quickPhraseChips` offers the
  // 'comment' preset/recent list here (rather than whatever approve/reject dialog ran last).
  currentAction.value = 'comment'
  actionComment.value = ''
  actionDialogError.value = null
  commentStagedAttachments.value = [] // Lock-9: fresh state — this is the ONLY site that opens it.
  commentDialogVisible.value = true
}

/**
 * Lock-9 OD-L9-10(a) — process-attachment picker for the comment dialog. Gated by the caller
 * template on `attachmentPipelineEnabled && canAttachProcessEvidence` (never `canAct`, which is
 * the coarse `approvals:act` scope grant — a requester/CC recipient with that scope on a DIFFERENT
 * instance must not see an uploader here). `stagedInstanceId` is this instance's own id: the row does not
 * commit to it until the comment action's `attachmentIds` rider binds it (§5.4).
 */
async function onCommentAttachmentPick(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const picked = Array.from(input.files ?? [])
  input.value = '' // allow re-picking the same file after a reject/remove
  if (picked.length === 0) return
  const instanceId = approval.value?.id
  if (!instanceId || !commentAttachmentContextCurrent.value) return
  const pickGeneration = commentAttachmentLifecycleGeneration
  commentAttachmentUploading.value = true
  try {
    // Atomic selection: a later authoritative server reject compensates (DELETE) every file
    // uploaded from THIS pick, so a refused selection leaves zero live/bindable refs behind.
    const uploaded = await uploadApprovalProcessAttachmentsAtomic(picked, instanceId)
    if (!isLiveCommentAttachmentPick(pickGeneration, instanceId)) {
      for (const item of uploaded) {
        void deleteApprovalAttachment(item.id).catch(() => {
          // Best-effort: same as retract — the originating dialog/instance is already gone.
        })
      }
      return
    }
    for (let i = 0; i < uploaded.length; i += 1) {
      commentStagedAttachments.value.push({ id: uploaded[i].id, name: picked[i].name })
    }
  } catch (error) {
    if (!isLiveCommentAttachmentPick(pickGeneration, instanceId)) return
    // values-free code from the client mirror / server reject — never file contents or paths.
    ElMessage.error(error instanceof Error ? error.message : t.value.attachmentUploadFailed)
  } finally {
    // A same-generation store refresh can briefly expose a different instance. That invalidates
    // staging/toasts, but this pick still owns the generation's loading bit and must release it.
    if (pickGeneration === commentAttachmentLifecycleGeneration) {
      commentAttachmentUploading.value = false
    }
  }
}

/**
 * §4.3-style removal (mirrors `ApprovalNewView.vue`'s `removeAttachment`): the server DELETE is the
 * load-bearing half (soft-delete + durable purge-intent enqueue); the local drop only happens after
 * it resolves, and a genuine failure leaves the entry in the list so the user can retry.
 *
 * Lock-9 FE fix round (gate P3-3): re-reads `commentStagedAttachments.value` AFTER the `await`
 * rather than closing over the array reference from before it — the close-watcher
 * (`retractStagedCommentAttachments`) can replace that ref with a NEW (now-empty) array while this
 * DELETE is in flight (dialog closed mid-remove). Splicing a captured pre-await reference would
 * mutate an array nothing renders any more, on top of double-DELETEing the same id. Re-reading means
 * a dialog-closed-mid-remove race finds nothing to splice (already retracted) instead of corrupting
 * a detached array.
 */
async function removeCommentAttachment(attachmentId: string): Promise<void> {
  try {
    await deleteApprovalAttachment(attachmentId)
  } catch {
    ElMessage.error(t.value.attachmentRemoveFailed)
    return
  }
  const index = commentStagedAttachments.value.findIndex((item) => item.id === attachmentId)
  if (index >= 0) commentStagedAttachments.value.splice(index, 1)
}

// T3-1 v0 (ballot Q7): the mobile surface reuses the SAME version-less unified
// `/api/approvals/:id/actions` endpoint as desktop (via `store.executeAction`).
// Its only concurrency guard is refresh-on-4xx: when the action is rejected with
// a 4xx (the instance advanced under the approver — a stale action), re-pull the
// detail + history so the mobile action bar reflects live state instead of a
// stale one. Scoped to the mobile layout so desktop behavior is unchanged.
function is4xxConflict(error: unknown): boolean {
  // B1-04: `dispatchAction`'s real failures now carry a typed `.status` (see
  // `ApprovalApiError`/`approvalRequestError` in approvals/api.ts) whose `.message` is the
  // server's own text — it no longer matches the legacy "API error: NNN" shape below. Check
  // `.status` first; keep the regex as a fallback for anything still throwing the old generic
  // format (e.g. a mocked/legacy rejection).
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number') return status >= 400 && status < 500
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  const match = /API error:\s*(\d{3})/.exec(message)
  if (!match) return false
  const status = Number(match[1])
  return status >= 400 && status < 500
}

// B1-04: prefer the typed/thrown error's own message (server text, or the helper's
// status-coded fallback); anything else (a non-Error throw) falls back to the caller-supplied
// generic copy so the dialog never renders a blank alert.
function dialogErrorMessage(error: unknown, fallback: string): string {
  if ((error as { code?: string } | null)?.code === 'BATCH_RESULTS_INCOMPLETE') {
    return t.value.batchResultsIncomplete
  }
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * Mobile-only: a 4xx on a member action usually means the instance moved on under the reader, so
 * re-read it rather than leaving a stale card on screen.
 *
 * `id` is the instance CAPTURED when the submit started, which is not necessarily the route's
 * instance by the time the failure lands. Round 2 makes this generation-aware in the only way that
 * is meaningful for a captured id: if the reader has navigated away, the refresh is SKIPPED
 * entirely — nothing at all is written into the shared detail slot for the outgoing instance.
 * Refreshing it anyway had two effects, both wrong: it published the outgoing instance under the
 * new route (and left it there — the route watcher only fires on a further change), and it took a
 * newer detail generation, so the response the route's OWN load was still waiting for was then
 * discarded as superseded and the page never repaired itself. The route's load owns the slot; the
 * failure is still reported to the reader by the caller's dialog/toast either way.
 */
async function refreshAfterStaleMobileAction(id: string, error: unknown): Promise<void> {
  if (!isMobileLayout.value) return
  if (!is4xxConflict(error)) return
  if (id !== routeInstanceId.value) return
  await Promise.all([store.loadDetail(id), store.loadHistory(id)]).catch(() => undefined)
}

/**
 * Post-verb timeline refresh, for the instance the verb actually acted on — and only while that
 * instance is still the route's. A verb whose response settles after the reader has navigated must
 * not fetch (or publish) the outgoing instance's rows into the timeline rendered beside the new
 * instance's detail. The store refuses the same thing on its own state as a second line of defence
 * (`loadHistory` early-returns for a non-displayed instance); this site is what stops the request
 * from being issued at all.
 */
async function refreshHistoryForActedInstance(id: string): Promise<void> {
  if (id !== routeInstanceId.value) return
  await store.loadHistory(id)
}

async function submitAction() {
  if (isAttendanceSourcedApproval.value) return
  if (actionConfirmDisabled.value) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = currentAction.value
  const displayed = approval.value
  const submittedAction = currentAction.value
  const submittedComment = actionComment.value
  const submittedVersion = displayed?.version
  const writes = submittedAction === 'handle' ? handlerFieldWrites(handlerStates.value, handlerWrites.value) : {}
  try {
    if (
      displayed
      && displayed.id === id
      && isCancelRoundWorkflow(displayed)
      && (currentAction.value === 'approve' || currentAction.value === 'reject')
    ) {
      // 撤销轮: decide through the attendance route (never the generic `/api/approvals/:id/actions`).
      // Its success body is minimal (not a UnifiedApprovalDTO), so nothing is published into the
      // store from it — the detail is re-read instead. A leave-id resolution failure throws and is
      // shown in the dialog; it never falls back to the generic route.
      try {
        await decideCancelRoundFromApproval(displayed, currentAction.value, actionComment.value || undefined)
      } catch (error) {
        // The round on screen was not (or could not be confirmed as) the leave's pending round, or
        // the decision landed on another round: re-read so the page stops showing the old one.
        if (isCancelRoundClientRefusal(error) && id === routeInstanceId.value) {
          await Promise.all([store.loadDetail(id), store.loadHistory(id)]).catch(() => undefined)
        }
        throw error
      }
      if (id === routeInstanceId.value) await store.loadDetail(id)
    } else {
      await store.executeAction(id, {
        action: submittedAction,
        comment: submittedComment || undefined,
        ...(submittedAction === 'handle' ? { expectedVersion: submittedVersion } : {}),
        ...(submittedAction === 'handle' && Object.keys(writes).length > 0 ? { fieldWrites: writes } : {}),
      })
    }
    // Round 3 (B10/B13): everything the PAGE says or shows about this verb is scoped to the
    // instance it acted on. The two refresh helpers below stay OUTSIDE this block on purpose —
    // each keeps its own captured-id refusal so it remains independently observable.
    if (stillActingOn(id)) {
      ElMessage.success(submittedAction === 'handle' ? t.value.toastHandled : submittedAction === 'approve' ? t.value.toastApproved : t.value.toastRejected)
      rememberQuickPhraseIfOffered(actionComment.value)
      actionDialogVisible.value = false
      showNextEntry.value = true
    }
    // Action responses omit viewer-scoped field access. Re-read before the next handler draft.
    if (submittedAction === 'handle' && stillActingOn(id)) await store.loadDetail(id)
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    // B1-04: keep the dialog open + show the server's own reason inline instead of a generic
    // toast (see `actionDialogError` above); non-dialog actions further down keep their toasts.
    // Round 3 (B10): symmetric with the success branch — a failure for an instance the reader has
    // left is not announced on the instance they are now on, in any grammar.
    if (stillActingOn(id)) {
      actionDialogError.value = dialogErrorMessage(error, t.value.actionFailed)
      // A concurrent refresh may already have put a different error in the banner.
      if (error instanceof Error && store.error === error.message) store.error = actionDialogError.value
    }
    await refreshAfterStaleMobileAction(id, error)
  } finally {
    inFlightAction.value = null
  }
}

/**
 * Lock-5 §2.3 (gate A-2 residual repair) — the ONE failure path all four deferred member verbs share.
 *
 * Factored out after gate finding P3-R1 on PR #4983: the four handlers were hand-copies, so the
 * mounted pin on `submitTransfer` covered only that one — neutering `submitReturn` alone reded
 * nothing. One helper means one pin covers all four, and a fifth verb cannot be added with a private
 * copy of the rule.
 *
 * A policy denial is PERMANENT for this node, so it says so (values-free, no 请重试), TOASTS it, and
 * CLOSES the dialog: the old bare `catch {}` discarded the server's code, invited a retry, and every
 * retry minted another `policy_denied` audit row that D-3 then hides from the timeline. A toast is
 * still right for THIS branch specifically — the dialog is disappearing, so an alert rendered inside
 * it would never be seen.
 *
 * P5-C-1 (member-action dialog grammar unification): any OTHER failure used to toast too, while the
 * approve/reject/comment dialogs already rendered the server's message INLINE via `actionDialogError`
 * and stayed open — two different failure grammars for the same "retry is legitimate" outcome. That
 * divergence is now closed: a non-policy failure sets `dialogError` (the same shared ref those three
 * dialogs already render through) instead of toasting, so all six member-action dialogs surface a
 * non-fatal failure the same way. `fallback` is used only for a message-less or non-`Error` throw.
 */
function handleMemberActionFailure(
  error: unknown,
  fallback: string,
  dialogVisible: Ref<boolean>,
  dialogError: Ref<string | null>,
): void {
  const failure = memberActionFailure(error, fallback, isZh.value)
  if (failure.isPolicyDenial) {
    ElMessage.error(failure.message)
    dialogVisible.value = false
    return
  }
  dialogError.value = failure.message
}

async function submitTransfer() {
  if (!transferUserId.value) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = 'transfer'
  try {
    await store.executeAction(id, {
      action: 'transfer',
      comment: actionComment.value || undefined,
      targetUserId: transferUserId.value,
    })
    if (stillActingOn(id)) {
      ElMessage.success(t.value.transferred)
      transferDialogVisible.value = false
    }
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    if (stillActingOn(id)) {
      handleMemberActionFailure(error, t.value.transferFailed, transferDialogVisible, actionDialogError)
    }
  } finally {
    inFlightAction.value = null
  }
}

function openAddSignDialog() {
  addSignUserIds.value = []
  addSignUserLabels.value = {}
  addSignPickerValue.value = null
  addSignPlacement.value = CLIENT_ADD_SIGN_MODE
  addSignAggregation.value = 'all'
  actionComment.value = ''
  actionDialogError.value = null
  addSignDialogVisible.value = true
}

// B3-04 D-2: repeated-pick handler for the add-sign target picker — append the picked id (no
// duplicates), remember its display label for the chip, then reset the picker's transient slot
// so it is ready for the next pick.
//
// raw-id-exposure-fix (20260819): `searchApprovalDirectoryUsers` defaults a missing/non-string
// backend `name` to `''` (see api.ts) — a real, reachable shape, not a type-only possibility. The
// old `option.name || option.id` fallback rendered the raw directory user id verbatim as the chip
// text in that case. Only a non-blank name is stored here now; the template falls back to a
// values-free, still-distinguishable per-list ordinal (`成员 N`) when no label is stored, the same
// convention used by `assignmentDisplayLabel`/`reducibleAssignees` above.
function onAddSignUserSelected(option: ApprovalDirectoryUser | null): void {
  if (!option) return
  if (!addSignUserIds.value.includes(option.id)) {
    addSignUserIds.value = [...addSignUserIds.value, option.id]
    const name = option.name.trim()
    if (name) {
      addSignUserLabels.value = { ...addSignUserLabels.value, [option.id]: name }
    }
  }
  addSignPickerValue.value = null
}

function removeAddSignUser(id: string): void {
  addSignUserIds.value = addSignUserIds.value.filter((existing) => existing !== id)
}

async function submitAddSign() {
  if (addSignUserIds.value.length === 0) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = 'add_sign'
  try {
    await store.executeAction(id, {
      action: 'add_sign',
      comment: actionComment.value || undefined,
      targetUserIds: addSignUserIds.value,
      addSignMode: addSignPlacement.value,
      // OD-L5-5(a): sent only when it governs the appended round; never for 并加签 (the server
      // ignores it there, and omitting it keeps that request byte-identical to before F4-S1).
      ...(addSignAggregationRequired.value ? { addSignAggregation: addSignAggregation.value } : {}),
    })
    if (stillActingOn(id)) {
      ElMessage.success(t.value.addSigned)
      addSignDialogVisible.value = false
    }
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    if (stillActingOn(id)) {
      handleMemberActionFailure(error, t.value.addSignFailed, addSignDialogVisible, actionDialogError)
    }
  } finally {
    inFlightAction.value = null
  }
}

function openReduceSignDialog() {
  reduceSignUserId.value = ''
  actionComment.value = ''
  actionDialogError.value = null
  reduceSignDialogVisible.value = true
}

async function submitReduceSign() {
  if (!reduceSignUserId.value) return
  // member-display-identity (2026-08-19) — defense-in-depth mirror of the disabled `<el-option>`
  // above: the primary gate is Element Plus refusing to select a disabled option, but this refuses
  // the submit itself too if the target isn't (still) in the reducible-AND-resolved set, so the
  // flow-changing action stays impossible for an unidentifiable member even if `reduceSignUserId`
  // were ever set some other way than picking a rendered option.
  const target = reducibleAssignees.value.find((a) => a.assigneeId === reduceSignUserId.value)
  if (!target || target.disabled) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = 'reduce_sign'
  try {
    await store.executeAction(id, {
      action: 'reduce_sign',
      comment: actionComment.value || undefined,
      targetAssignmentUserId: reduceSignUserId.value,
    })
    if (stillActingOn(id)) {
      ElMessage.success(t.value.reduceSigned)
      reduceSignDialogVisible.value = false
    }
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    if (stillActingOn(id)) {
      handleMemberActionFailure(error, t.value.reduceSignFailed, reduceSignDialogVisible, actionDialogError)
    }
  } finally {
    inFlightAction.value = null
  }
}

async function submitComment() {
  if (!actionComment.value.trim()) return
  if (commentAttachmentUploading.value) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = 'comment'
  // Lock-9 OD-L9-10(a): key PRESENCE, not an empty array — mirrors the backend's own
  // `hasOwnProperty('attachmentIds')` discipline (routes/approvals.ts §5.5, ApprovalProductService
  // §5.4). A dialog with no staged uploads sends the exact same request shape as before this slice.
  const stagedIds = commentStagedAttachments.value.map((item) => item.id)
  try {
    await store.executeAction(id, {
      action: 'comment',
      comment: actionComment.value,
      ...(stagedIds.length > 0 ? { attachmentIds: stagedIds } : {}),
    })
    if (stillActingOn(id)) {
      ElMessage.success(t.value.commentSubmitted)
      rememberQuickPhraseIfOffered(actionComment.value)
      // Clear BEFORE closing the dialog — the close-watcher above DELETEs whatever is still in this
      // list, and these ids are now server-bound (clearing after the flip would race a DELETE
      // against an already-bound row). On the OTHER branch (the reader has moved on) the switch
      // watcher has already retracted and emptied this list, so there is nothing left to clear.
      commentStagedAttachments.value = []
      commentDialogVisible.value = false
    }
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    // B1-04: same dialog-scoped inline error as `submitAction` above.
    if (stillActingOn(id)) actionDialogError.value = dialogErrorMessage(error, t.value.commentFailed)
    await refreshAfterStaleMobileAction(id, error)
  } finally {
    inFlightAction.value = null
  }
}

async function submitReturn() {
  if (!returnTargetNodeKey.value) return
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  actionDialogError.value = null
  inFlightAction.value = 'return'
  try {
    await store.executeAction(id, {
      action: 'return',
      comment: actionComment.value || undefined,
      targetNodeKey: returnTargetNodeKey.value,
    })
    if (stillActingOn(id)) {
      ElMessage.success(t.value.returned)
      returnDialogVisible.value = false
    }
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    if (stillActingOn(id)) {
      handleMemberActionFailure(error, t.value.returnFailed, returnDialogVisible, actionDialogError)
    }
  } finally {
    inFlightAction.value = null
  }
}

// P5-C-1: 撤回 has no dialog (a popconfirm, not a member-action dialog — deliberately OUT of the
// grammar unification per the scout brief: wrapping it in one would ADD a flow, not unify one).
// Cancel rounds withdraw through the attendance route; every other instance keeps the central action.
// Registered cancel-round failures use their fixed copy, while other failures keep the server's message.
async function handleRevoke() {
  if (inFlightAction.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  const displayed = approval.value
  const cancelRound = displayed?.id === id && isCancelRound.value ? displayed : null
  inFlightAction.value = 'revoke'
  try {
    if (cancelRound) {
      try {
        await withdrawCancelRoundFromApproval(cancelRound, isZh.value)
      } catch (error) {
        if (isCancelRoundClientRefusal(error) && id === routeInstanceId.value) {
          await Promise.all([store.loadDetail(id), store.loadHistory(id)]).catch(() => undefined)
        }
        throw error
      }
      if (id === routeInstanceId.value) await store.loadDetail(id)
    } else {
      await store.executeAction(id, { action: 'revoke' })
    }
    if (stillActingOn(id)) ElMessage.success(t.value.revoked)
    await refreshHistoryForActedInstance(id)
  } catch (error) {
    if (stillActingOn(id)) {
      const message = cancelRound
        ? describeCancelRoundError(error, isZh.value, t.value.revokeFailed).message
        : dialogErrorMessage(error, t.value.revokeFailed)
      ElMessage.error(message)
    }
  } finally {
    inFlightAction.value = null
  }
}

// ---------------------------------------------------------------------------
// B3-13 打印/复制 — display-only utilities in the page header.
// ---------------------------------------------------------------------------
// 复制摘要: the approval's key fields + a link back to this detail route as plain text, for
// pasting into chat/email when asking someone to handle or unblock an approval. Status label
// reuses the shared statusDomains vocabulary (same table the header StatusTag renders from) —
// no second status→label map. Field values reuse the exact formatters the visible meta grid
// uses, so the copied text always matches what the reader sees on screen.
function buildApprovalSummary(): string | null {
  const detail = approval.value
  if (!detail) return null
  // O-8 / F8-1: the copied text follows the shell locale like the page it summarizes (prefixes
  // live in approvalDetailLabels.ts; the zh-CN output is unchanged).
  const L = t.value
  return [
    `${L.summaryTitle}${detail.title ?? '-'}`,
    `${L.summaryRequestNo}${detail.requestNo ?? '-'}`,
    `${L.summaryStatus}${instanceStatusLabel(detail)}`,
    `${L.summaryRequester}${detail.requester?.name ?? '-'}`,
    `${L.summaryCreatedAt}${formatDate(detail.createdAt)}`,
    `${L.summaryProgress}${detail.currentStep ?? '-'} / ${detail.totalSteps ?? '-'}`,
    `${L.summaryLink}${window.location.href}`,
  ].join('\n')
}

async function handleCopySummary() {
  const text = buildApprovalSummary()
  if (!text) return
  // copyText falls back to execCommand('copy') when the Clipboard API is unavailable (insecure
  // context / older browser) or denied, and never throws; `false` = no copy mechanism worked.
  if (await copyText(text)) {
    ElMessage.success(t.value.summaryCopied)
  } else {
    ElMessage.error(t.value.copyFailed)
  }
}

// 打印: hand off to the browser's print dialog; the scoped `@media print` block hides the
// sticky action bar + header buttons and collapses the two-column body (see <style>).
function handlePrint() {
  window.print()
}

// Wave 2 WP3 slice 1: 催办. Loading state is local to this button so the main
// approve/reject action row does not go into a spinner while a requester
// nudges. On 429 we surface the server-supplied `lastRemindedAt` so the user
// knows why the button rejected them.
const remindLoading = ref(false)

function formatRemindAgo(lastRemindedAt?: string): string {
  if (!lastRemindedAt) return t.value.justNow
  const timestamp = new Date(lastRemindedAt).getTime()
  if (!Number.isFinite(timestamp)) return t.value.justNow
  const diffMs = Math.max(0, Date.now() - timestamp)
  const minutes = Math.floor(diffMs / 60000)
  if (minutes <= 0) return t.value.justNow
  if (minutes < 60) return isZh.value ? `${minutes} 分钟前` : `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return isZh.value ? `${hours} 小时前` : `${hours} h ago`
}

function remindedAgoToast(ago: string): string {
  return isZh.value ? `已在 ${ago}催办过` : `Already reminded (${ago})`
}

async function handleRemind() {
  if (remindLoading.value) return
  // Instance-consistency gate: act on the instance actually displayed, never on whatever the
  // route happens to say right now. `null` = mid-switch / mid-load, so this verb does nothing.
  const id = actionInstanceId()
  if (!id) return
  remindLoading.value = true
  try {
    const result = await remindApproval(id)
    if (result.ok) {
      if (stillActingOn(id)) ElMessage.success(remindSuccessText(result.data, t.value.reminded, isZh.value))
      await refreshHistoryForActedInstance(id)
    } else if (result.status === 429) {
      if (stillActingOn(id)) ElMessage.warning(remindedAgoToast(formatRemindAgo(result.error.lastRemindedAt)))
    } else if (stillActingOn(id)) {
      ElMessage.error(result.error.message || t.value.remindFailed)
    }
  } finally {
    remindLoading.value = false
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
// G-B2-10: extracted from onMounted so detail→detail navigation (下一条 →) reloads — the router
// reuses this component instance on a params-only change, so onMounted alone would show stale data.
async function loadDetailPage() {
  const id = route.params.id as string
  // Wave 2 WP3 slice 2 — fire-and-forget mark-read. Runs in parallel with the
  // detail load so the unread badge drops immediately while the detail view
  // keeps rendering regardless of mark-read's outcome. Errors are logged but
  // never surfaced via toast: this is silent presence data, not an action.
  void markApprovalRead(id).catch((error) => {
    // eslint-disable-next-line no-console
    console.warn('[approval-detail] mark-read failed', error)
  })
  // B1-01: cold-cache fallback for the session identity — fire-and-forget in parallel with
  // the detail load; a failed session lookup just leaves requester-only actions hidden.
  if (!currentUserId.value) {
    void auth
      .getCurrentUserId()
      .then((uid) => {
        currentUserId.value = uid
      })
      .catch(() => {})
  }
  await Promise.all([store.loadDetail(id), store.loadHistory(id)])
  const detail = store.activeApproval
  if (detail?.templateId) {
    const templateFetches: Array<Promise<unknown>> = [
      templateStore.loadTemplate(detail.templateId).catch(() => undefined),
    ]
    // B2-08: ALSO fetch the instance's pinned template version (if the DTO exposes one) so
    // `pinnedGraph`/the current+upcoming synthesis can walk the FROZEN graph. Kept as an
    // ADDITIONAL fetch (not a replacement) so `nodeLabel`'s existing history lookups keep using
    // the live template exactly as before.
    // The version endpoint is admin-only. A post assignee already has the pinned scope and
    // participant projection in the instance, so opening the fill task needs no admin request.
    if (detail.templateVersionId && (!detail.batchPost || canManageTemplates?.value)) {
      templateFetches.push(templateStore.loadVersion(detail.templateId, detail.templateVersionId).catch(() => undefined))
    }
    await Promise.all(templateFetches)
  }
}

onMounted(loadDetailPage)

/**
 * Instance switch (round 2): drop every piece of per-instance DIALOG state.
 *
 * The component is reused across a params-only navigation, so a dialog opened on the outgoing
 * instance — and everything typed or picked into it — survives the switch. The action gate refuses
 * the confirm while the page is mid-switch, but it re-enables the moment the incoming instance
 * lands, at which point the very same confirm submits the OUTGOING instance's payload (a comment
 * written about A, a 退回 target node that belongs to A's graph, a 转交/加签/减签 target picked from
 * A's assignees) against B. Closing the dialogs and clearing their payloads makes that impossible by
 * construction rather than by gating: whatever the reader sends on B, they composed on B.
 *
 * `inFlightAction` is deliberately NOT reset here — it is the one-action-at-a-time guard and is
 * owned by each submit's own `finally`; clearing it while a request is still outstanding would let a
 * second submit through. `currentAction` is likewise left alone: every `open*` sets it, and no
 * dialog is open to read it.
 */
function resetActionDialogState(): void {
  actionDialogVisible.value = false
  handlerWrites.value = {}
  handlerDialogContext.value = null
  transferDialogVisible.value = false
  addSignDialogVisible.value = false
  reduceSignDialogVisible.value = false
  commentDialogVisible.value = false
  returnDialogVisible.value = false
  actionComment.value = ''
  actionDialogError.value = null
  returnTargetNodeKey.value = ''
  transferUserId.value = ''
  addSignUserIds.value = []
  addSignUserLabels.value = {}
  addSignPickerValue.value = null
  reduceSignUserId.value = ''
}

// Params-only navigation (下一条 →): reset the next-entry offer and reload for the new instance.
watch(
  () => route.params.id,
  (next, prev) => {
    if (typeof next === 'string' && next && next !== prev) {
      // Lock-9 FE fix round (gate P3-2): this component instance is REUSED across a params-only
      // navigation (no unmount), so any process attachment still staged on the OUTGOING instance's
      // comment dialog must be retracted here — `onBeforeUnmount` never fires for this transition.
      // Retract FIRST, then close: the close-watcher's own retract then finds an emptied list and
      // issues no second DELETE.
      retractStagedCommentAttachments()
      resetActionDialogState()
      showNextEntry.value = false
      void loadDetailPage()
    }
  },
)
</script>

<style scoped>
.approval-detail__error {
  margin-bottom: 16px;
}

/* B1-04: dialog-scoped failure alert (approve/reject + comment dialogs). */
.approval-detail__dialog-error {
  margin-bottom: 16px;
}

.approval-detail__content-wrapper {
  min-height: 200px;
}

/* UF-8: first-paint skeleton (form snapshot + timeline) — markup + spacing now live in the
   shared AsyncStateBlock (see the wrapper's v-if/v-loading split). */

.approval-detail__body {
  display: grid;
  grid-template-columns: 1fr 400px;
  gap: 24px;
}

.approval-detail__form,
.approval-detail__timeline,
.approval-detail__comments {
  min-width: 0;
  padding: var(--ms-space-5);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-lg);
  background: var(--ms-bg-card);
  box-shadow: var(--ms-shadow-card);
}

/* S3b: full-width row below the 审批详情/审批记录 two-column row — see the template comment on
   this section for why it is a THIRD, full-span grid child rather than living between the other
   two (sparse `grid-auto-flow: row` cannot backfill an earlier skipped cell for a later item). */
.approval-detail__comments {
  grid-column: 1 / -1;
}

.approval-detail__actor-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-right: var(--ms-space-2);
  border-radius: 50%;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  font-size: 12px;
  font-weight: 600;
  vertical-align: middle;
}

.approval-detail__form h2,
.approval-detail__timeline h2,
.approval-detail__comments h2 {
  margin: 0 0 var(--ms-space-4);
  color: var(--ms-text-1);
  font-size: var(--ms-font-size-section-title);
  font-weight: var(--ms-font-weight-title);
}

/* UI-6: anchor-style tab nav above the right column. */
.approval-detail__detail-tabs {
  display: flex;
  gap: var(--ms-space-2);
  margin-bottom: var(--ms-space-4);
  border-bottom: 1px solid var(--ms-border-light);
}

.approval-detail__detail-tab {
  padding: 6px 4px 10px;
  border: none;
  background: none;
  color: var(--ms-text-3);
  font-size: 14px;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
}

.approval-detail__detail-tab:hover {
  color: var(--ms-text-1);
}

.approval-detail__detail-tab--active {
  color: var(--el-color-primary);
  border-bottom-color: var(--el-color-primary);
  font-weight: 600;
}

/* UI-6: 审批记录 timeline/table toggle. */
.approval-detail__record-toggle {
  display: inline-flex;
  gap: 4px;
  margin-bottom: var(--ms-space-3);
  padding: 2px;
  border-radius: var(--ms-radius-md);
  background: var(--el-fill-color-light);
}

.approval-detail__record-toggle-btn {
  padding: 4px 12px;
  border: none;
  border-radius: calc(var(--ms-radius-md) - 2px);
  background: none;
  color: var(--ms-text-3);
  font-size: 12px;
  cursor: pointer;
}

.approval-detail__record-toggle-btn--active {
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  box-shadow: var(--ms-shadow-card);
}

.approval-detail__record-table {
  margin-bottom: var(--ms-space-3);
}

.approval-detail__record-result {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.approval-detail__record-time {
  font-size: 12px;
  color: var(--ms-text-3);
}

.approval-detail__zone-hint {
  margin: 0 0 12px;
  color: var(--ms-text-3);
  font-size: 13px;
}

/* Under the requested times, inside the field list: that list's own gap separates the lines. */
.approval-detail__snapshot .approval-detail__zone-hint {
  margin: 0;
}

.approval-detail__other-zones {
  color: var(--ms-text-3);
  font-size: 13px;
}

.approval-detail__meta {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.approval-detail__meta-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.approval-detail__label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.approval-detail__responses {
  display: grid;
  gap: 12px;
  margin-top: 18px;
  overflow-wrap: anywhere;
}

.approval-detail__responses h3 {
  margin: 0;
  font-size: 16px;
}

.approval-detail__responses .approval-detail__field {
  margin-top: 6px;
  white-space: pre-wrap;
}

.approval-detail__snapshot {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.approval-detail__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.approval-detail__detail-table {
  margin-top: 4px;
}

/* B3-07 §8: frozen attachment refs — download links + tombstones for deleted refs. */
.approval-detail__attachments {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.approval-detail__attachment-size {
  margin-left: 8px;
  color: var(--ms-text-3);
  font-size: 12px;
}

.approval-detail__attachment-tombstone {
  color: var(--ms-text-3);
  font-style: italic;
}

/* Lock-9 OD-L9-10(a): comment-dialog staged process-attachment list, mirrors ApprovalNewView's
   own uploader list styling. */
.approval-detail__comment-attachment-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.approval-detail__comment-attachment-hint {
  display: block;
  margin-top: 4px;
  color: var(--ms-text-3);
  font-size: 12px;
}

.approval-detail__quick-phrases {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.approval-detail__quick-phrase-chip {
  cursor: pointer;
}

.approval-detail__add-sign-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.approval-detail__timeline-content {
  padding: 0;
}

.approval-detail__timeline-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.approval-detail__timeline-comment {
  margin: 4px 0 0;
  color: var(--el-text-color-regular);
  font-size: 13px;
}

.approval-detail__timeline-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.approval-detail__meta-badge {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
}

.approval-detail__meta-badge--auto {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}

.approval-detail__meta-badge--complete {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success);
}

.approval-detail__meta-badge--return {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning);
}

.approval-detail__parallel-badge {
  margin-left: 8px;
  font-weight: 500;
  letter-spacing: 0.05em;
}

.approval-detail__timeline-group {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  padding: 12px 16px;
  margin-bottom: 12px;
  background: var(--el-fill-color-blank);
}

.approval-detail__timeline-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
  padding-bottom: 6px;
  border-bottom: 1px dashed var(--el-border-color-lighter);
}

.approval-detail__timeline-group-label {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.approval-detail__timeline-group-count {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* UX B2-08: synthesized "current handler + upcoming nodes" rail, appended after the real
   history entries. A lightweight dot+line rail of its own (not `<el-timeline-item>`) so the
   upcoming (future/uncertain) entries can render visibly greyed without touching the styling
   of real history rows above. */
.approval-detail__timeline-upcoming {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color-lighter);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.approval-detail__timeline-upcoming-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  line-height: 1.5;
}

.approval-detail__timeline-upcoming-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 4px;
  border-radius: 50%;
  background: var(--el-color-primary);
}

.approval-detail__timeline-upcoming-item--future .approval-detail__timeline-upcoming-dot {
  background: var(--el-text-color-placeholder);
}

.approval-detail__timeline-upcoming-item--current .approval-detail__timeline-upcoming-text {
  color: var(--el-text-color-primary);
  font-weight: 500;
}

.approval-detail__timeline-upcoming-item--future .approval-detail__timeline-upcoming-text {
  color: var(--el-text-color-placeholder);
}

.approval-detail__timeline-upcoming-summary {
  margin-left: 6px;
}

/* B1-05: sticky at the viewport bottom so approve/reject/... stay reachable while the form
   snapshot / timeline scroll underneath, instead of requiring a scroll-to-bottom first. The
   safe-area padding keeps the buttons clear of the home-indicator area on notched devices. */
.approval-detail__actions {
  margin-top: var(--ms-space-5);
  padding: var(--ms-space-4) var(--ms-space-5);
  padding-bottom: calc(8px + env(safe-area-inset-bottom));
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-lg);
  box-shadow: var(--ms-shadow-pop);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  position: sticky;
  bottom: 0;
  z-index: 1;
}

.approval-detail__actions-primary {
  display: flex;
  gap: 12px;
}

.approval-detail__actions-secondary {
  display: flex;
  gap: 12px;
}

/* Responsive: stack on small screens.
   T3-1 v0: on the mobile approval surface the action set is restricted to
   approve/reject/comment (deferred actions hidden), so the remaining controls
   are laid out as full-width, comfortably tappable rows. */
@media (max-width: 768px) {
  .approval-detail__header :deep(.ms-page-header__titles) {
    flex-basis: 50%;
    overflow-wrap: anywhere;
  }

  .approval-detail__body {
    grid-template-columns: 1fr;
  }

  .approval-detail__meta {
    grid-template-columns: 1fr;
  }

  .approval-detail__actions {
    flex-direction: column;
    align-items: stretch;
  }

  /* B1-05: the primary 通过/驳回 pair stays a two-up row (not a full column stack) so both
     land in comfortable thumb reach; flex: 1 + min-height 44px keeps them evenly-sized,
     tappable targets. The deferred secondary set keeps the existing full-width column stack —
     its visibility/action set is unchanged (T3-1 v0 mobile gating still applies above). */
  .approval-detail__actions-primary {
    flex-direction: row;
  }

  .approval-detail__actions-secondary {
    flex-direction: column;
    align-items: stretch;
    justify-content: center;
  }

  .approval-detail__actions-primary :deep(.el-button) {
    flex: 1;
    min-height: 44px;
    margin-left: 0;
  }

  .approval-detail__actions-secondary :deep(.el-button) {
    width: 100%;
    margin-left: 0;
  }
}

/* B3-13 打印: paper gets the form snapshot + timeline only — the sticky action bar and the
   header's utility buttons (复制摘要/打印/下一条) are interactive chrome with no meaning on
   paper, and the two-column grid collapses so the timeline prints below the form instead of
   being crushed into a 400px rail. */
@media print {
  .approval-detail__actions,
  .approval-detail__hide-on-print,
  .approval-detail__detail-tabs,
  .approval-detail__record-toggle {
    display: none;
  }

  .approval-detail__body {
    grid-template-columns: 1fr;
  }
}
</style>
