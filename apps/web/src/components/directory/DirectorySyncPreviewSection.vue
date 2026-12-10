<template>
<section v-if="selectedIntegration && (previewBusy || previewResult)" class="directory-admin__section">
          <div class="directory-admin__section-head">
            <div>
              <h3>同步预览（dry-run）</h3>
              <p class="directory-admin__hint">
                只读预演：按同步的方式拉取钉钉通讯录，按本次拉取估算，不写入任何数据。
                预览使用服务端已保存配置，本页尚未保存的修改不计入，也不等于正式同步。
              </p>
            </div>
            <button
              class="directory-admin__button directory-admin__button--secondary"
              type="button"
              :disabled="busy || previewBusy || previewBlockedBySync"
              @click="void previewSync()"
            >
              {{ previewBusy ? '预览中...' : '重新预览' }}
            </button>
          </div>
          <div v-if="previewBusy" class="directory-admin__empty">同步预览生成中（将完整拉取一次钉钉通讯录）...</div>
          <article v-else-if="previewResult" class="directory-admin__schedule-card">
            <div class="directory-admin__chips">
              <span class="directory-admin__chip">部门 {{ previewResult.departmentsSeen }}</span>
              <span class="directory-admin__chip">账号 {{ previewResult.accountsSeen }}</span>
              <span v-if="previewResult.existingOwnerAccountCount" class="directory-admin__chip directory-admin__chip--warning">
                已归属其他连接 {{ previewResult.existingOwnerAccountCount }} 人
              </span>
              <span class="directory-admin__chip">预计新增目录账号记录 {{ previewResult.wouldCreateAccounts }}</span>
              <span class="directory-admin__chip" :class="{ 'directory-admin__chip--warning': previewResult.wouldDeactivateAccounts > 0 }">
                预计停用目录账号记录 {{ previewResult.wouldDeactivateAccounts }}
              </span>
              <span class="directory-admin__chip" :class="{ 'directory-admin__chip--danger': previewResult.wouldDeactivateLinkedAccounts > 0 }">
                预计停用记录中，已绑定本地用户：{{ previewResult.wouldDeactivateLinkedAccounts }} 条
              </span>
            </div>
            <p class="directory-admin__hint">
              自动准入候选（不是新增目录记录的子集）：{{ previewResult.autoAdmissionMode === 'auto_for_scoped_departments'
                ? `${previewResult.autoAdmissionCandidateCount} 人（不保证新建本地用户或开通扫码）· 缺少邮箱跳过 ${previewResult.autoAdmissionSkippedMissingEmailCount} 人 · 命中排除部门 ${previewResult.autoAdmissionExcludedCount} 人`
                : '已关闭' }}
            </p>
            <p class="directory-admin__hint">
              预计新增目录账号记录：{{ formatPreviewSample(previewResult.sampledNewAccounts, previewResult.wouldCreateAccounts) }}
            </p>
            <p class="directory-admin__hint">
              预计停用目录账号记录：{{ formatPreviewDeactivationSample(previewResult.sampledDeactivations, previewResult.wouldDeactivateAccounts) }}
            </p>
          </article>
        </section>
</template>

<script setup lang="ts">
import { inject } from 'vue'
import { directoryManagementKey } from './useDirectoryManagement'

const {
  busy,
  formatPreviewDeactivationSample,
  formatPreviewSample,
  previewBlockedBySync,
  previewBusy,
  previewResult,
  previewSync,
  selectedIntegration,
} = inject(directoryManagementKey)!
</script>

<style scoped src="./directory-admin.css"></style>
