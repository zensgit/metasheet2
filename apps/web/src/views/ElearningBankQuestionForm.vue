<template>
  <form class="bank-question" @submit.prevent="save">
    <fieldset :disabled="disabled">
      <legend>{{ isZh ? '新增题目' : 'Add a question' }}</legend>
      <label>{{ isZh ? '题型' : 'Question type' }}
        <select v-model="type" data-testid="elearning-bank-question-type">
          <option value="single_choice">{{ isZh ? '单选题' : 'Single choice' }}</option>
          <option value="short_answer">{{ isZh ? '简答题' : 'Short answer' }}</option>
        </select>
      </label>
      <label>{{ isZh ? '题干' : 'Question' }}
        <textarea v-model="prompt" data-testid="elearning-bank-question-prompt" maxlength="2000" required />
      </label>
      <label>{{ isZh ? '分值' : 'Points' }}
        <input v-model.number="points" data-testid="elearning-bank-question-points" type="number" min="1" max="2147483647" step="1" required>
      </label>
      <template v-if="type === 'single_choice'">
        <label>{{ isZh ? '选项（每行一个，2 至 20 项）' : 'Options (one per line, 2–20 options)' }}
          <textarea v-model="optionsText" data-testid="elearning-bank-question-options" required @input="correct = ''" />
        </label>
        <label>{{ isZh ? '正确选项' : 'Correct option' }}
          <select v-model="correct" data-testid="elearning-bank-question-correct" required>
            <option disabled value="">{{ isZh ? '请选择' : 'Select an option' }}</option>
            <option v-for="option in options" :key="option.id" :value="option.id">{{ option.text }}</option>
          </select>
        </label>
      </template>
      <button type="submit" data-testid="elearning-bank-question-save" :disabled="!valid">
        {{ isZh ? '保存题目' : 'Save question' }}
      </button>
    </fieldset>
  </form>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ElearningBankQuestionInput } from '../services/elearningAssessmentAdmin'

const props = defineProps<{ disabled: boolean; isZh: boolean }>()
const emit = defineEmits<{ save: [question: ElearningBankQuestionInput, clearDraft: () => void] }>()
const type = ref<'single_choice' | 'short_answer'>('single_choice')
const prompt = ref('')
const points = ref<number | ''>(1)
const optionsText = ref('')
const correct = ref('')
const options = computed(() => optionsText.value.split('\n').map(line => line.trim()).filter(Boolean)
  .map((text, index) => ({ id: String(index + 1), text })))
const valid = computed(() => prompt.value.trim().length > 0 && Number.isInteger(points.value) && Number(points.value) > 0
  && (type.value === 'short_answer' || (options.value.length >= 2 && options.value.length <= 20
    && options.value.every(option => option.text.length <= 500) && options.value.some(option => option.id === correct.value))))

function save(): void {
  if (props.disabled || !valid.value) return
  const single = type.value === 'single_choice'
  emit('save', {
    questionType: type.value, prompt: prompt.value.trim(), points: Number(points.value),
    options: single ? options.value : [], correctOptionIds: single ? [correct.value] : [],
  }, () => {
    prompt.value = ''
    optionsText.value = ''
    correct.value = ''
    points.value = 1
  })
}
</script>

<style scoped>
.bank-question fieldset, .bank-question label {
  display: grid;
  gap: 0.4rem;
}
.bank-question fieldset {
  gap: 0.75rem;
  border: 1px solid #d5dfeb;
  border-radius: 6px;
  padding: 0.8rem;
}
.bank-question input, .bank-question select, .bank-question textarea, .bank-question button {
  font: inherit;
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  min-width: 0;
}
.bank-question button {
  justify-self: start;
  border: 0;
  background: #2563eb;
  color: #fff;
  cursor: pointer;
}
.bank-question button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>
