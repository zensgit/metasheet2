<template>
<section v-if="selectedIntegration" class="directory-admin__section">
          <div class="directory-admin__section-head">
            <div>
              <h3>运行记录</h3>
              <p class="directory-admin__hint">展示最近同步执行结果与聚合统计。</p>
            </div>
            <button class="directory-admin__button directory-admin__button--secondary" type="button" :disabled="loadingRuns" @click="void loadRuns(selectedIntegration.id)">
              {{ loadingRuns ? '刷新中...' : '刷新记录' }}
            </button>
          </div>
          <div v-if="loadingRuns && runs.length === 0" class="directory-admin__empty">运行记录加载中...</div>
          <p v-else-if="runsLoadFailed && !loadingRuns" class="directory-admin__status directory-admin__status--error">运行记录加载失败</p>
          <div v-else-if="!loadingRuns && !runsLoadFailed && runs.length === 0" class="directory-admin__empty">暂无运行记录</div>
          <article v-for="run in runs" :key="run.id" class="directory-admin__run">
            <div class="directory-admin__run-head">
              <strong>{{ readNumericStat(run.stats, 'ownershipConflictCount') > 0 ? '有成员待核验' : run.status }}</strong>
              <small>{{ formatDateTime(run.startedAt) }} → {{ formatDateTime(run.finishedAt) }}</small>
            </div>
            <p class="directory-admin__hint">
              目录账号 {{ readNumericStat(run.stats, 'accountsSynced') }} / 目录部门 {{ readNumericStat(run.stats, 'departmentsSynced') }} /
              {{ readNumericStat(run.stats, 'ownershipConflictCount') > 0 ? '待确认绑定' : '待确认' }} {{ readNumericStat(run.stats, 'pendingCount') }} / 已链接 {{ readNumericStat(run.stats, 'linkedCount') }}
            </p>
            <DirectoryOwnershipReview
              v-if="readNumericStat(run.stats, 'ownershipConflictCount') > 0"
              :key="selectedIntegration.id + '/' + run.id"
              :integration-id="selectedIntegration.id"
              :run-id="run.id"
              :count="readNumericStat(run.stats, 'ownershipConflictCount')"
              :synced="readNumericStat(run.stats, 'accountsSynced')"
            />
            <p v-if="readNumericStat(run.stats, 'ownershipRetainedCount') > 0" class="directory-admin__hint">
              按已确认的归属跳过 {{ readNumericStat(run.stats, 'ownershipRetainedCount') }} 人
            </p>
            <!-- R5 per-run change summary (#4054): keys are additive jsonb — gate each line on key
                 presence so pre-R5 runs (keys absent) don't render a misleading all-zero summary. -->
            <p
              v-for="summary in formatDirectoryRunChanges(run.stats)"
              :key="summary"
              class="directory-admin__hint"
            >
              {{ summary }}
            </p>
            <p
              v-if="hasRunStat(run.stats, 'managerCoverage') || hasRunStat(run.stats, 'durationMs')"
              class="directory-admin__hint"
            >
              <template v-if="hasRunStat(run.stats, 'managerCoverage')">主管绑定覆盖 {{ formatManagerCoverage(run.stats) }}</template>
              <template v-if="hasRunStat(run.stats, 'managerCoverage') && hasRunStat(run.stats, 'durationMs')"> · </template>
              <template v-if="hasRunStat(run.stats, 'durationMs')">耗时 {{ formatRunDurationMs(readNumericStat(run.stats, 'durationMs')) }}</template>
            </p>
            <p v-if="readStringStat(run.stats, 'diagnosticTitle')" class="directory-admin__hint">
              诊断：{{ readStringStat(run.stats, 'diagnosticTitle') }}
              · 子部门 {{ readNumericStat(run.stats, 'rootDepartmentChildCount') }}
              · 根部门直属成员 {{ readNumericStat(run.stats, 'rootDepartmentDirectUserCount') }}
              · 含受限 {{ readNumericStat(run.stats, 'rootDepartmentDirectUserCountWithAccessLimit') }}
            </p>
            <p v-if="readStringStat(run.stats, 'diagnosticNextAction')" class="directory-admin__hint">
              建议：{{ readStringStat(run.stats, 'diagnosticNextAction') }}
            </p>
            <p
              v-for="warning in readStringArrayStat(run.stats, 'diagnosticWarnings')"
              :key="warning"
              class="directory-admin__status directory-admin__status--error"
            >
              {{ warning }}
            </p>
            <p v-if="run.errorMessage" class="directory-admin__status directory-admin__status--error">{{ run.errorMessage }}</p>
          </article>
        </section>
</template>

<script setup lang="ts">
import { inject } from 'vue'
import DirectoryOwnershipReview from './DirectoryOwnershipReview.vue'
import { formatDirectoryRunChanges } from './directoryRunChangeSummary'
import { directoryManagementKey } from './useDirectoryManagement'

const {
  formatDateTime,
  formatManagerCoverage,
  formatRunDurationMs,
  hasRunStat,
  loadRuns,
  loadingRuns,
  readNumericStat,
  readStringArrayStat,
  readStringStat,
  runs,
  runsLoadFailed,
  selectedIntegration,
} = inject(directoryManagementKey)!
</script>

<style scoped src="./directory-admin.css"></style>
