<template>
  <div class="summary-form">
    <strong>{{ tr('配置 AI 摘要列', 'Configure an AI summary field') }}</strong>
    <p v-if="!modelAvailable" role="status">
      {{ tr('你可以先保存配置，模型可用后再生成摘要。', 'You can save the configuration now and generate summaries when the model is available.') }}
    </p>
    <div v-if="reviewing && review" class="summary-form__review">
      <strong>{{ tr('检查摘要列设置', 'Review the summary field') }}</strong>
      <dl>
        <dt>{{ tr('字段名称', 'Field name') }}</dt>
        <dd>{{ review.name }}</dd>
        <dt>{{ tr('摘要来源字段', 'Fields to summarize') }}</dt>
        <dd><ul><li v-for="field in reviewedSources" :key="field.id">{{ field.name }}</li></ul></dd>
      </dl>
      <p>{{ tr('确认后，表中会新增一个摘要列。生成和保存摘要在单元格内操作。保存的摘要对拥有该列读取权限的人可见。', 'Confirm to add the summary field. Generate and save summaries in individual cells. Anyone with read access to the summary field can read the saved summaries.') }}</p>
      <div class="summary-form__actions">
        <MtButton size="sm" :disabled="busy" @click="reviewing = false">{{ tr('返回修改', 'Edit settings') }}</MtButton>
        <MtButton
          size="sm"
          variant="primary"
          :loading="busy"
          data-testid="assistant-summary-confirm"
          @click="confirmReview"
        >{{ tr('确认创建摘要列', 'Confirm and create summary field') }}</MtButton>
      </div>
    </div>
    <form v-else-if="fields.length" class="summary-form__edit" @submit.prevent="prepareReview">
      <label>
        {{ tr('字段名称', 'Field name') }}
        <input v-model.trim="name" :disabled="busy" required maxlength="100" data-testid="assistant-summary-name">
      </label>
      <fieldset :disabled="busy">
        <legend>{{ tr('摘要来源字段', 'Fields to summarize') }}</legend>
        <p>{{ tr(
          `最多选择 ${sourceLimit} 个当前视图可见、未设字段读取限制的原生文本或多行文本字段。`,
          `Choose up to ${sourceLimit} native text or long-text fields visible in this view with no field-level read restrictions.`,
        ) }}</p>
        <label v-for="field in fields" :key="field.id" class="summary-form__choice">
          <input
            v-model="sourceFieldIds"
            type="checkbox"
            :value="field.id"
            :disabled="sourceFieldIds.length >= sourceLimit && !sourceFieldIds.includes(field.id)"
          >
          <span>{{ field.name }}</span>
        </label>
      </fieldset>
      <MtButton
        size="sm"
        variant="primary"
        type="submit"
        :disabled="busy || !name.trim() || !sourceFieldIds.length"
        data-testid="assistant-summary-review"
      >{{ tr('检查设置', 'Review settings') }}</MtButton>
    </form>
    <p v-else role="status">{{ tr('当前视图没有可用于摘要的来源字段。', 'This view has no fields available for summarization.') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { randomUuid } from '../../utils/uuid'
import { MtButton } from '../ui'

type SummaryPlan = { name: string; sourceFieldIds: string[]; requestId: string }
const props = defineProps<{
  fields: Array<{ id: string; name: string }>
  modelAvailable: boolean
  isZh: boolean
  busy: boolean
}>()
const emit = defineEmits<{ confirm: [plan: SummaryPlan] }>()
const name = ref('')
const sourceFieldIds = ref<string[]>([])
const sourceLimit = 20
const review = ref<SummaryPlan | null>(null)
const reviewing = ref(false)
const reviewedSources = computed(() => props.fields.filter((field) => review.value?.sourceFieldIds.includes(field.id)))

function tr(zh: string, en: string) { return props.isZh ? zh : en }

function confirmReview() {
  if (review.value && !props.busy) emit('confirm', review.value)
}

function prepareReview() {
  const selected = new Set(sourceFieldIds.value)
  const ordered = props.fields.filter((field) => selected.has(field.id)).map((field) => field.id)
  const fieldName = name.value.trim()
  if (props.busy || !fieldName || !ordered.length || ordered.length > sourceLimit) return
  const previous = review.value
  if (!previous || previous.name !== fieldName || JSON.stringify(previous.sourceFieldIds) !== JSON.stringify(ordered)) {
    review.value = { name: fieldName, sourceFieldIds: ordered, requestId: randomUuid() }
  }
  reviewing.value = true
}
</script>

<style scoped>
.summary-form, .summary-form__review, .summary-form__edit {
  display: grid;
  gap: var(--ms-space-2);
  min-width: 0;
}
.summary-form__actions { display: flex; flex-wrap: wrap; gap: var(--ms-space-2); }
.summary-form__edit > label { display: grid; gap: var(--ms-space-1); }
.summary-form input:not([type=checkbox]) {
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
}
.summary-form fieldset {
  display: grid;
  min-width: 0;
  margin: 0;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
}
.summary-form fieldset p { margin: 0 0 var(--ms-space-1); }
.summary-form__choice { display: flex; align-items: start; gap: var(--ms-space-1); }
.summary-form dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--ms-space-2); margin: 0; }
.summary-form dd { margin: 0; }
.summary-form ul { margin: 0; padding-left: var(--ms-space-4); }
.summary-form__edit > button { justify-self: start; }
</style>
