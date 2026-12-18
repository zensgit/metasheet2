<template>
  <section class="org-logo-editor" data-testid="org-logo-editor" :aria-labelledby="titleId">
    <h2 :id="titleId" class="org-logo-editor__title">{{ copy.title }}</h2>
    <p :id="hintId" class="org-logo-editor__hint">{{ copy.hint }}</p>

    <p
      v-if="!profileExists"
      :id="needProfileId"
      class="org-logo-editor__status"
      role="status"
      data-testid="org-logo-need-profile"
    >
      {{ copy.needProfile }}
    </p>

    <div v-if="shownSrc" class="org-logo-editor__previews">
      <figure
        class="org-logo-editor__preview org-logo-editor__preview--light"
        data-testid="org-logo-preview-light"
      >
        <img :src="shownSrc" alt="" draggable="false">
        <figcaption>{{ copy.previewLight }}</figcaption>
      </figure>
      <figure
        class="org-logo-editor__preview org-logo-editor__preview--dark"
        data-testid="org-logo-preview-dark"
      >
        <img :src="shownSrc" alt="" draggable="false">
        <figcaption>{{ copy.previewDark }}</figcaption>
      </figure>
    </div>
    <p v-else class="org-logo-editor__status" role="status" data-testid="org-logo-empty">{{ copy.empty }}</p>

    <p
      v-if="pending"
      :id="pendingId"
      class="org-logo-editor__status"
      role="status"
      data-testid="org-logo-pending"
    >
      {{ copy.pendingStatus }}
    </p>

    <label class="org-logo-editor__file" :for="inputId">{{ copy.choose }}</label>
    <!-- No name: a surrounding profile form must not submit this file. -->
    <input
      :id="inputId"
      class="org-logo-editor__input"
      type="file"
      accept="image/png,image/jpeg,.png,.jpg,.jpeg"
      data-testid="org-logo-input"
      :disabled="!canChoose"
      :aria-describedby="describedBy"
      :aria-invalid="errorText ? 'true' : undefined"
      @change="onFileChange"
    >

    <div class="org-logo-editor__actions">
      <button
        class="org-logo-editor__button"
        type="button"
        data-testid="org-logo-save"
        :disabled="!canSave"
        :aria-describedby="pending ? pendingId : undefined"
        @click="onSave"
      >
        {{ copy.save }}
      </button>
      <button
        class="org-logo-editor__button org-logo-editor__button--secondary"
        type="button"
        data-testid="org-logo-remove"
        :disabled="!canRemove"
        @click="onRemove"
      >
        {{ copy.remove }}
      </button>
    </div>

    <p v-if="messageText" class="org-logo-editor__status" role="status" data-testid="org-logo-message">
      <bdi dir="auto">{{ messageText }}</bdi>
    </p>
    <p
      v-if="errorText"
      :id="errorId"
      class="org-logo-editor__error"
      role="alert"
      data-testid="org-logo-error"
    >
      <bdi dir="auto">{{ errorText }}</bdi>
    </p>
  </section>
</template>

<script setup lang="ts">
import { displayOrgLogo } from '../utils/orgLogo'
import { computed, useId } from 'vue'

interface OrgLogoEditorCopy {
  title: string
  hint: string
  choose: string
  save: string
  remove: string
  needProfile: string
  pendingStatus: string
  previewLight: string
  previewDark: string
  empty: string
}

const ZH_COPY: OrgLogoEditorCopy = {
  title: '企业标志',
  hint: '仅接受 PNG 或 JPEG。选择文件后不会自动保存，需要再点击保存。',
  choose: '选择标志文件',
  save: '保存标志',
  remove: '移除标志',
  needProfile: '请先保存企业全称，然后再设置标志。',
  pendingStatus: '已选择新标志，尚未保存。',
  previewLight: '浅色背景',
  previewDark: '深色背景',
  empty: '尚未设置标志',
}

const EN_COPY: OrgLogoEditorCopy = {
  title: 'Enterprise logo',
  hint: 'PNG or JPEG only. Choosing a file does not save it; click Save to apply it.',
  choose: 'Choose a logo file',
  save: 'Save logo',
  remove: 'Remove logo',
  needProfile: 'Save the enterprise full name before setting a logo.',
  pendingStatus: 'A new logo is selected and not saved yet.',
  previewLight: 'Light background',
  previewDark: 'Dark background',
  empty: 'No logo yet',
}


const props = withDefaults(defineProps<{
  src: string | null
  pending: boolean
  hasSaved: boolean
  disabled: boolean
  profileExists: boolean
  isZh: boolean
  message?: string
  error?: string
}>(), {
  message: '',
  error: '',
})

const emit = defineEmits<{
  select: [file: File]
  save: []
  remove: []
}>()

const titleId = `org-logo-title-${useId()}`
const hintId = `org-logo-hint-${useId()}`
const needProfileId = `org-logo-need-profile-${useId()}`
const pendingId = `org-logo-pending-${useId()}`
const errorId = `org-logo-error-${useId()}`
const inputId = `org-logo-input-${useId()}`

const copy = computed(() => (props.isZh ? ZH_COPY : EN_COPY))
const shownSrc = computed(() => displayOrgLogo(props.src))
const messageText = computed(() => props.message.trim())
const errorText = computed(() => props.error.trim())
const canChoose = computed(() => props.profileExists && !props.disabled)
const canSave = computed(() => canChoose.value && props.pending)
const canRemove = computed(() => canChoose.value && props.hasSaved)
const describedBy = computed(() => {
  const ids = [hintId]
  if (!props.profileExists) ids.push(needProfileId)
  if (props.pending) ids.push(pendingId)
  if (errorText.value) ids.push(errorId)
  return ids.join(' ')
})

function onFileChange(event: Event): void {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const file = input.files?.[0] ?? null
  // Clearing lets the same file be chosen again. The parent prepares and saves it.
  input.value = ''
  if (!canChoose.value || !file) return
  emit('select', file)
}

function onSave(): void {
  if (!canSave.value) return
  emit('save')
}

function onRemove(): void {
  if (!canRemove.value) return
  emit('remove')
}
</script>

<style scoped>
.org-logo-editor {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--ms-space-2, 8px);
  width: 100%;
  color: var(--ms-text-1, #12263a);
  font-size: 14px;
}

.org-logo-editor__title {
  margin: 0;
  font-size: 16px;
  font-weight: var(--ms-font-weight-title, 600);
}

.org-logo-editor__hint,
.org-logo-editor__status {
  margin: 0;
  color: var(--ms-text-2, #3d4f5f);
}

.org-logo-editor__file {
  font-weight: var(--ms-font-weight-title, 600);
}

.org-logo-editor__input {
  max-width: 100%;
  font: inherit;
}

.org-logo-editor__previews {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-3, 12px);
}

.org-logo-editor__preview {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 140px;
  margin: 0;
  padding: 8px;
  border-radius: var(--ms-radius-md, 8px);
}

.org-logo-editor__preview img {
  width: 96px;
  height: 48px;
  object-fit: contain;
}

.org-logo-editor__preview figcaption {
  font-size: 12px;
}

.org-logo-editor__preview--light {
  border: 1px solid var(--ms-border, #e5e7eb);
  background: #fff;
  color: #12263a;
}

.org-logo-editor__preview--dark {
  border: 1px solid #1b2430;
  background: #1b2430;
  color: #f8fafc;
}

.org-logo-editor__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.org-logo-editor__button {
  border: 1px solid var(--ms-color-primary, #409eff);
  border-radius: var(--ms-radius-sm, 6px);
  background: var(--ms-color-primary, #409eff);
  color: var(--ms-bg-card, #fff);
  padding: var(--ms-space-2, 8px) var(--ms-space-4, 16px);
  font: inherit;
  cursor: pointer;
}

.org-logo-editor__button--secondary {
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-1, #12263a);
  border-color: var(--ms-border, #d1d5db);
}

.org-logo-editor__button:disabled,
.org-logo-editor__input:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.org-logo-editor__button:focus-visible,
.org-logo-editor__input:focus-visible {
  outline: 2px solid var(--ms-color-primary, #409eff);
  outline-offset: 1px;
}

.org-logo-editor__error {
  margin: 0;
  color: var(--ms-color-danger, #b42318);
}
</style>
