<template>
  <section v-if="!closed" class="sp-yida-activity" data-testid="sp-yida-owner-activity" :aria-busy="busy">
    <div class="sp-yida-activity__head">
      <strong>{{ bi('宜搭负责人', 'YiDa operators') }}<template v-if="activity"> · {{ bi(activity.members.length + ' 人', String(activity.members.length)) }}</template></strong>
      <button type="button" :disabled="busy" data-testid="sp-yida-owner-refresh-activity" @click="read">
        {{ busy ? bi('正在读取…', 'Loading…') : bi('刷新成员和记录', 'Refresh members and history') }}
      </button>
    </div>
    <p v-if="failed" role="alert">{{ bi('暂时无法读取负责人和操作记录，请刷新后重试。', 'Could not load the operators and activity. Refresh to try again.') }}</p>
    <template v-if="activity">
      <p v-if="activity.members.length" data-testid="sp-yida-members">{{ activity.members.join(bi('、', ', ')) }}</p>
      <p v-if="!activity.members.length" role="status">{{ bi('目前无人负责，指定负责人后才能操作。', 'No one can operate YiDa until an operator is appointed.') }}</p>
      <p v-else-if="activity.members.length === 1" role="status">{{ bi('目前只有一人负责，建议再指定一人替班。', 'Only one operator is appointed. Consider adding a backup.') }}</p>
      <p>
        {{ bi('平台管理员在', 'Platform administrators appoint integration admins as YiDa operators in') }}
        <a :href="rolesUrl" target="_blank" rel="noopener noreferrer">{{ bi('角色管理', 'Role management') }}</a>
        {{ bi('中从集成管理员里指定负责人，建议安排两人左右，方便交接。', '. About two people are recommended for handovers.') }}
      </p>
      <p>{{ bi('每行必须由批准人本人提交或重试。变更负责人不会改变钉钉执行人。', 'The person who approves a row must submit or retry it. Changing operators does not change the DingTalk executor.') }}</p>
      <p v-if="!activity.isMember">{{ bi('你可以查看成员和记录。操作宜搭前仍需获任命。', 'You can view members and history. You need an appointment to operate YiDa.') }}</p>
      <details data-testid="sp-yida-action-log">
        <summary>{{ bi('操作记录', 'Activity log') }} · {{ bi('本组织最近 100 条', 'Last 100 in this organization') }}</summary>
        <p v-if="!activity.entries.length">{{ bi('暂无操作记录。', 'No activity recorded yet.') }}</p>
        <template v-else>
          <p v-if="activity.entries.some(item => item.started)">{{ bi('“已发起”仅表示开始尝试，请另行核对结果。', '“Started” records only the attempt. Check its outcome separately.') }}</p>
          <div class="sp-yida-activity__rows" tabindex="0">
            <table>
              <thead><tr>
                <th scope="col">{{ bi('时间', 'Time') }}</th><th scope="col">{{ bi('操作人', 'Operator') }}</th>
                <th scope="col">{{ bi('操作', 'Action') }}</th><th scope="col">{{ bi('表单', 'Form') }}</th>
              </tr></thead>
              <tbody>
                <tr v-for="(item, index) in activity.entries" :key="index">
                  <td><time :datetime="item.occurredAt">{{ new Date(item.occurredAt).toLocaleString(locale) }}</time></td>
                  <td>{{ item.operatorName ?? bi('姓名不可用', 'Name unavailable') }}</td>
                  <td>{{ yidaActionLabels[item.action][locale === 'zh-CN' ? 0 : 1] }}<span v-if="item.started"> · {{ bi('已发起', 'Started') }}</span></td>
                  <td>{{ item.form ? bi(item.form, item.form.replace('表单', 'Form')) : '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { ROUTE_PATHS } from '../../../router/types'
import { createYidaInitializationClient, YidaInitializationClientError } from '../../../services/integration/yidaInitialization'
import { yidaActionLabels, YIDA_MEMBERSHIP_REQUIRED, type YidaOwnerActivity } from '../../../services/integration/yidaOwnerActivity'

const props = defineProps<{ readOnly?: boolean }>()
const emit = defineEmits<{ 'membership-required': [] }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const rolesUrl = import.meta.env.BASE_URL.replace(/\/$/u, '') + ROUTE_PATHS.ROLE_MANAGEMENT
const activity = shallowRef<YidaOwnerActivity>()
const busy = ref(false), failed = ref(false), closed = ref(false)
// A platform admin without the role can read the log even after the settings client has closed on a refusal.
let client: ReturnType<typeof createYidaInitializationClient> | undefined
function close(code?: string) {
  if (closed.value) return
  closed.value = true
  activity.value = undefined
  client?.dispose()
  if (code === YIDA_MEMBERSHIP_REQUIRED && !props.readOnly) emit('membership-required')
}
async function read() {
  if (busy.value || closed.value) return
  const readOnly = props.readOnly
  busy.value = true
  failed.value = false
  try {
    client ??= createYidaInitializationClient({ onInvalidated: close })
    const result = await client.readOwnerActivity()
    if (closed.value || readOnly !== props.readOnly) return
    activity.value = result
    if (!result.isMember && !readOnly) emit('membership-required')
  } catch (error) {
    activity.value = undefined
    if (error instanceof YidaInitializationClientError && error.code === 'NOT_FOUND') close()
    else failed.value = true
  } finally {
    busy.value = false
    if (readOnly !== props.readOnly) void read()
  }
}
// A separate settings refusal needs a fresh read. Keep an already-authorized read-only reply.
watch(() => props.readOnly, readOnly => {
  if (!readOnly || activity.value?.isMember === false) return
  activity.value = undefined
  void read()
})
onMounted(read)
onBeforeUnmount(close)
</script>

<style scoped>
.sp-yida-activity { min-width: 0; margin-block: 12px; padding: 12px; border: 1px solid var(--ms-border-light); border-radius: 8px; overflow-wrap: anywhere; }
.sp-yida-activity__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.sp-yida-activity p { margin: 6px 0; }
.sp-yida-activity summary { margin-top: 8px; cursor: pointer; }
.sp-yida-activity__rows { max-height: 22rem; overflow: auto; }
.sp-yida-activity table { width: 100%; text-align: left; border-collapse: collapse; }
.sp-yida-activity :is(th, td) { padding: 6px 8px; border-bottom: 1px solid var(--ms-border-light); }
.sp-yida-activity th { position: sticky; top: 0; background: var(--ms-bg-surface, white); white-space: nowrap; }
</style>
