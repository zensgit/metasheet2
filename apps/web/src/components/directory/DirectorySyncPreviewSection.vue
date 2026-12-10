<template>
<section v-if="selectedIntegration && (previewBusy || previewResult)" class="directory-admin__section">
          <div class="directory-admin__section-head">
            <div>
              <h3>同步预览（dry-run）</h3>
              <p class="directory-admin__hint">
                预览会读取钉钉当前可见的部门和成员。尚未收录的成员可能已有旧连接记录，接入时将核对归属。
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
              <span class="directory-admin__chip">当前连接尚未收录 {{ previewResult.wouldCreateAccounts }}</span>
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
            <div class="directory-admin__hint">
              当前连接尚未收录：{{ previewResult.wouldCreateAccounts === 0 ? '无' : `共 ${previewResult.wouldCreateAccounts} 人，显示 ${previewResult.sampledNewAccounts.length} 人` }}
              <ul v-if="previewResult.sampledNewAccounts.length">
                <li v-for="member in previewResult.sampledNewAccounts" :key="member.externalUserId">
                  {{ member.name }} ({{ member.externalUserId }})
                  <button
                    v-if="selectedIntegration.provider === 'dingtalk'"
                    type="button"
                    class="directory-admin__button directory-admin__button--secondary"
                    :disabled="intakeBlocked || intakePending"
                    @click="void intakeMember(member)"
                  >接入此成员</button>
                </li>
              </ul>
            </div>
            <p class="directory-admin__hint">
              预计停用目录账号记录：{{ formatPreviewDeactivationSample(previewResult.sampledDeactivations, previewResult.wouldDeactivateAccounts) }}
            </p>
          </article>
        </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { apiFetch } from '../../utils/api'
import { directoryManagementKey } from './useDirectoryManagement'

const {
  busy,
  formatPreviewDeactivationSample,
  loadIntegrations,
  loadAccounts,
  loadReviewItems,
  readJson,
  setStatus,
  previewBlockedBySync,
  previewBusy,
  previewResult,
  previewSync,
  selectedIntegration,
} = inject(directoryManagementKey)!
let active = true
onBeforeUnmount(() => { active = false })
const intakePending = ref(false)
const intakeBlocked = computed(() => busy.value || previewBusy.value || previewBlockedBySync.value
  || selectedIntegration.value?.status !== 'active' || selectedIntegration.value.config.connectionDisabled === true)

async function intakeMember(member: { externalUserId: string; name: string }) {
  const integration = selectedIntegration.value
  const preview = previewResult.value
  if (!integration || integration.provider !== 'dingtalk' || !preview || preview.integrationId !== integration.id
    || !preview.sampledNewAccounts.includes(member) || intakePending.value || intakeBlocked.value) return
  const isCurrent = () => active && preview === previewResult.value && selectedIntegration.value?.id === integration.id
  intakePending.value = true
  try {
    try {
      await ElMessageBox.confirm(
        `将「${member.name}」（${member.externalUserId}）接入「${integration.name}」的目录成员列表？`,
        '确认接入此成员',
        { confirmButtonText: '确认接入', cancelButtonText: '取消', type: 'warning' },
      )
    } catch {
      return
    }
    if (!isCurrent() || intakeBlocked.value) return
    const response = await apiFetch(`/api/admin/directory/integrations/${integration.id}/single-member-intake`, {
      method: 'POST',
      body: JSON.stringify({ externalUserId: member.externalUserId }),
    })
    const body = await readJson(response)
    if (!isCurrent()) return
    if (!response.ok) {
      if (response.status === 403) setStatus('接入被拒绝，请核对操作权限和成员的可见范围。', 'error')
      else if (response.status === 409) setStatus('当前无法接入，请重新预览并核对成员的目录归属。', 'error')
      else setStatus('无法接入此成员，请检查连接状态后重新预览。', 'error')
      return
    }
    const receipt = body?.data
    if (!receipt?.accountId || !['claimed', 'already_present'].includes(receipt.status)) {
      setStatus('接入结果暂时无法确认，请刷新成员账号列表核对。', 'error')
      return
    }
    previewResult.value = null
    const result = receipt.status === 'claimed' ? '成员已接入' : '该成员已在目录中'
    setStatus(`${result}。请到「成员账号」绑定已有用户，或为新成员创建普通用户并绑定。`)
    await Promise.all([loadIntegrations(), loadAccounts(integration.id), loadReviewItems(integration.id)])
  } catch {
    if (isCurrent()) setStatus('接入结果暂时无法确认，请刷新成员账号列表核对。', 'error')
  } finally {
    intakePending.value = false
  }
}
</script>

<style scoped src="./directory-admin.css"></style>
