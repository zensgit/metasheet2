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
            <div class="directory-admin__hint">
              可核对成员：{{ intakeMembers.length ? `显示 ${intakeMembers.length} 人` : '无' }}
              <p v-if="selectedIntegration.provider === 'dingtalk' && selectedIntegration.config.identityStatus !== 'verified' && intakeMembers.length">
                接入成员前，请先在「设置」中完成企业与应用归属核验。
              </p>
              <ul v-if="intakeMembers.length" class="intake-members">
                <li v-for="member in intakeMembers" :key="member.externalUserId">
                  <strong>{{ member.name }}</strong> ({{ member.externalUserId }})
                  <span v-if="previewResult.sampledOwnedAccounts?.includes(member)" class="intake-details">已归属其他连接</span>
                  <template v-if="selectedIntegration.provider === 'dingtalk'">
                    <span class="intake-details">部门：{{ departmentLabel(member) }} · {{ bindingLabel(member) }}</span>
                    <span v-if="member.bindingState === 'linked' && member.localAccountLabel" class="intake-details">
                      已绑定账号：{{ member.localAccountLabel }}
                    </span>
                  </template>
                  <button
                    v-if="selectedIntegration.provider === 'dingtalk'"
                    type="button"
                    class="directory-admin__button directory-admin__button--secondary"
                    :disabled="intakeBlocked || intakePending || member.bindingState !== 'unbound'"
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
import { directoryManagementKey, type DirectoryIntakePreviewMember } from './useDirectoryManagement'

const {
  busy,
  formatPreviewDeactivationSample,
  loadIntegrations,
  focusDirectoryAccount,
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
const intakeMembers = computed(() => [
  ...(previewResult.value?.sampledNewAccounts ?? []),
  ...(previewResult.value?.sampledOwnedAccounts ?? []),
])
const intakePending = ref(false)
const intakeBlocked = computed(() => busy.value || previewBusy.value || previewBlockedBySync.value
  || selectedIntegration.value?.status !== 'active' || selectedIntegration.value.config.connectionDisabled === true
  || selectedIntegration.value.config.identityStatus !== 'verified')

function departmentLabel(member: DirectoryIntakePreviewMember): string {
  return member.departmentNames?.join('、') || '未提供可核对的部门'
}

function bindingLabel(member: DirectoryIntakePreviewMember): string {
  switch (member.bindingState) {
    case 'unbound': return '未绑定本地账号'
    case 'linked': return '已绑定本地账号，请核验原关联'
    case 'manual_unbound': return '管理员已解绑，请核验原处理记录'
    case 'needs_review': return '归属待核验，请先复核成员身份'
    default: return '尚无绑定核验结果，请重新预览'
  }
}

async function intakeMember(member: DirectoryIntakePreviewMember) {
  const integration = selectedIntegration.value
  const preview = previewResult.value
  if (!integration || integration.provider !== 'dingtalk' || !preview || preview.integrationId !== integration.id
    || !preview.sampledNewAccounts.includes(member) || member.bindingState !== 'unbound'
    || intakePending.value || intakeBlocked.value) return
  const isCurrent = () => active && preview === previewResult.value && selectedIntegration.value?.id === integration.id
  intakePending.value = true
  try {
    try {
      await ElMessageBox.confirm(
        `将「${member.name}」（${member.externalUserId}）接入「${integration.name}」的目录成员列表？部门：${departmentLabel(member)}。本地账号：未绑定，接入后选择已有账号或创建普通用户。钉钉登录授权需另行核对。`,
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
    if (typeof receipt?.accountId !== 'string' || !receipt.accountId.trim() || !['claimed', 'already_present'].includes(receipt.status)) {
      setStatus('接入结果暂时无法确认，请刷新成员账号列表核对。', 'error')
      return
    }
    previewResult.value = null
    const result = receipt.status === 'claimed' ? '成员已接入' : '该成员已在目录中'
    setStatus(`${result}。在当前成员的「更多操作」中，可搜索并绑定已有账号，或点「手动创建用户」。钉钉登录授权需另行核对。`)
    await Promise.all([
      loadIntegrations(),
      focusDirectoryAccount(integration.id, receipt.accountId, member.externalUserId),
      loadReviewItems(integration.id),
    ])
  } catch {
    if (isCurrent()) setStatus('接入结果暂时无法确认，请刷新成员账号列表核对。', 'error')
  } finally {
    intakePending.value = false
  }
}
</script>

<style scoped src="./directory-admin.css"></style>
<style scoped>
.intake-members { padding-inline-start: 1.25rem; }
.intake-members li + li { margin-block-start: .5rem; }
.intake-details { display: block; }
</style>
