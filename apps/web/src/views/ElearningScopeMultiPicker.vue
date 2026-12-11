<template>
  <div ref="picker" class="scope-picker" @keydown.tab="onTab">
    <label :for="`${prefix}-input`">{{ label }}</label>
    <div class="scope-picker__field">
      <input
        :id="`${prefix}-input`" ref="input" :data-testid="`${prefix}-search`"
        type="search" role="combobox" autocomplete="off" maxlength="100"
        aria-autocomplete="list" :aria-expanded="open" :aria-controls="open ? listId : undefined"
        :aria-activedescendant="open && active >= 0 ? optionId(active) : undefined"
        :placeholder="tr('Search by name, pinyin or initials', '输入名称、全拼或拼音首字母')"
        :disabled="disabled" :value="query"
        @focus="showList" @click="showList" @input="onInput" @keydown="onKeydown"
      >
      <button type="button" tabindex="-1" :disabled="disabled" :aria-expanded="open"
        :aria-label="tr('Toggle choices', '展开或收起候选列表')" @mousedown.prevent @click="toggleList">
        <span aria-hidden="true">▾</span>
      </button>
    </div>
    <template v-if="open">
      <ul :id="listId" ref="list" role="listbox" aria-multiselectable="true" :aria-label="label"
        class="scope-picker__options">
        <li v-for="(option, i) in options" :id="optionId(i)" :key="option.id"
          role="option" :aria-selected="selectedIds.has(option.id)"
          :aria-disabled="!canPick(option)" :class="{ active: active === i }"
          :data-testid="`${prefix}-option-${i}`" @mousedown.prevent @click="pick(option)">
          {{ option.label }} <small v-if="choiceDetail(option)">{{ choiceDetail(option) }}</small>
          <small v-if="selectedIds.has(option.id)">{{ tr('Selected', '已选') }}</small>
        </li>
      </ul>
      <button v-if="hasMore && modelValue.length < max" ref="moreButton" type="button"
        :data-testid="`${prefix}-more`" :aria-controls="listId" :aria-disabled="state === 'loading' || disabled"
        @click="loadMore">
        {{ tr('Load more choices', '加载更多候选项') }}
      </button>
      <p v-if="status" :data-testid="`${prefix}-status`" role="status">{{ status }}</p>
    </template>
    <ul v-if="modelValue.length" class="scope-picker__chips" :data-testid="`${prefix}-selected`"
      :aria-label="tr('Selected audience', '已选范围')">
      <li v-for="(option, i) in modelValue" :key="option.id">
        <span>{{ option.label }}</span>
        <small v-if="choiceDetail(option)">{{ choiceDetail(option) }}</small>
        <button type="button" :disabled="disabled" :data-testid="`${prefix}-remove-${i}`"
          :aria-label="[tr('Remove', '移除'), option.label, choiceDetail(option)].filter(Boolean).join(' ')"
          @click="remove(option.id)"><span aria-hidden="true">×</span></button>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useElearningDraft } from '../composables/useElearningDraft'
import {
  ElearningApiError, searchElearningScopeOptions, type ElearningScopeOption, type ElearningScopeOptionType,
} from '../services/elearning'

const props = defineProps<{
  courseId: string
  type: ElearningScopeOptionType
  modelValue: ElearningScopeOption[]
  selectedIds: Set<string>
  max: number
  label: string
  prefix: string
  disabled: boolean
  isZh: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [options: ElearningScopeOption[]] }>()
const draftSession = useElearningDraft()
const picker = ref<HTMLElement | null>(null)
const input = ref<HTMLInputElement | null>(null)
const list = ref<HTMLUListElement | null>(null)
const moreButton = ref<HTMLButtonElement | null>(null)
const hasMore = ref(false)
let nextOffset = 0
const listId = computed(() => `${props.prefix}-listbox`)
const optionId = (index: number) => `${props.prefix}-choice-${index}`
const query = ref('')
const options = ref<ElearningScopeOption[]>([])
const open = ref(false)
const active = ref(-1)
const state = ref<'idle' | 'loading' | 'failed' | 'forbidden'>('idle')
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined

function tr(en: string, zh: string) { return props.isZh ? zh : en }

const status = computed(() => {
  if (state.value === 'loading') return tr('Searching…', '正在查找…')
  if (state.value === 'forbidden') return tr('You do not have permission to view these choices.', '你没有查看这些候选项的权限。')
  if (state.value === 'failed' && hasMore.value) return tr('Could not load more choices. Try again.', '更多候选项加载失败，请重试。')
  if (state.value === 'failed') return tr('Search failed. Press Enter to retry.', '搜索失败，按回车重试。')
  if (props.modelValue.length >= props.max) return tr('The audience limit is 100.', '报名范围最多可选 100 项。')
  return options.value.length ? '' : tr('No matches.', '没有匹配项。')
})

function choiceDetail(option: ElearningScopeOption) {
  // Separate directory integrations can supply identical department paths.
  if (props.type === 'department' && option.detail && option.label !== option.id) return `${option.detail} · ${option.id}`
  if (option.detail) return option.detail
  return props.type !== 'position' && option.id !== option.label ? option.id : ''
}

function invalidate() {
  clearTimeout(timer)
  generation++
  active.value = -1
}

function close() {
  invalidate()
  open.value = false
}

async function loadPage(offset: number, request: number) {
  if (!draftSession.isCurrent()) return
  state.value = 'loading'
  try {
    const page = await searchElearningScopeOptions(props.courseId, props.type, query.value, offset, draftSession.fetch)
    if (request !== generation || !draftSession.isCurrent()) return
    const previous = options.value.length
    const loaded = new Set(options.value.map(option => option.id))
    for (const option of page.items) {
      if (loaded.has(option.id)) continue
      options.value.push(option)
      loaded.add(option.id)
    }
    nextOffset = offset + page.items.length
    const returnFocus = moreButton.value && document.activeElement === moreButton.value
    hasMore.value = page.hasMore && page.items.length > 0
    state.value = 'idle'
    if (returnFocus) {
      input.value?.focus({ preventScroll: true })
      const firstNew = options.value.findIndex((option, index) => index >= previous && canPick(option))
      if (firstNew >= 0) focusOption(firstNew)
    }
  } catch (error) {
    if (request !== generation || !draftSession.isCurrent()) return
    if (error instanceof ElearningApiError && [401, 403].includes(error.status)) {
      options.value = []
      hasMore.value = false
      active.value = -1
      state.value = 'forbidden'
    } else {
      state.value = 'failed'
    }
  }
}

function search(debounce = false) {
  invalidate()
  const request = generation
  options.value = []
  hasMore.value = false
  nextOffset = 0
  open.value = true
  state.value = 'loading'
  if (debounce) timer = setTimeout(() => void loadPage(0, request), 250)
  else void loadPage(0, request)
}

function loadMore() {
  if (!hasMore.value || state.value === 'loading' || props.disabled || props.modelValue.length >= props.max) return
  void loadPage(nextOffset, generation)
}

function onTab(event: KeyboardEvent) {
  if (moreButton.value && ((!event.shiftKey && event.target === input.value)
    || (event.shiftKey && event.target === moreButton.value))) return
  close()
}

function showList() {
  if (!props.disabled && !open.value) search()
}

function toggleList() {
  if (open.value) close()
  else {
    input.value?.focus()
    showList()
  }
}

// Closing this in-flow list on pointer blur moves the next button before mouseup.
watch(open, (visible, _, onCleanup) => {
  if (!visible) return
  const onClick = (event: MouseEvent) => {
    if (event.target instanceof Node && !picker.value?.contains(event.target)) close()
  }
  document.addEventListener('click', onClick, true)
  onCleanup(() => document.removeEventListener('click', onClick, true))
})

function onInput(event: Event) {
  query.value = (event.target as HTMLInputElement).value
  search(true)
}

function canPick(option: ElearningScopeOption) {
  return !props.disabled && props.modelValue.length < props.max && !props.selectedIds.has(option.id)
}

function pick(option: ElearningScopeOption) {
  if (!canPick(option)) return
  emit('update:modelValue', [...props.modelValue, option])
  active.value = -1
  input.value?.select()
}

function remove(id: string) {
  if (!props.disabled) emit('update:modelValue', props.modelValue.filter(option => option.id !== id))
}

function focusOption(index: number) {
  active.value = index
  void nextTick(() => list.value?.children[index]?.scrollIntoView?.({ block: 'nearest' }))
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || props.disabled) return
  if (event.key === 'Escape' && open.value) {
    event.preventDefault()
    close()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const option = options.value[active.value]
    if (open.value && option) pick(option)
    else search()
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    showList()
    const direction = event.key === 'ArrowDown' ? 1 : -1
    const total = options.value.length
    const start = active.value < 0 && direction === -1 ? 0 : active.value
    for (let step = 1; step <= total; step++) {
      const index = (start + direction * step + total) % total
      if (canPick(options.value[index])) {
        focusOption(index)
        break
      }
    }
  }
}

watch(() => props.disabled, disabled => { if (disabled) close() })
onBeforeUnmount(invalidate)
</script>

<style scoped>
.scope-picker { display: grid; gap: .35rem; }
.scope-picker__field { display: flex; max-width: 32rem; }
.scope-picker__field input { flex: 1; min-width: 0; }
.scope-picker ul { margin: 0; padding: 0; list-style: none; }
.scope-picker__options:not(:empty) { max-height: 13rem; max-width: 32rem; overflow-y: auto; border: 1px solid #cad4df; border-radius: 5px; }
.scope-picker__options li { display: flex; flex-wrap: wrap; align-items: baseline; gap: .35rem; padding: .4rem .6rem; cursor: pointer; overflow-wrap: anywhere; }
.scope-picker__options li:hover, .scope-picker__options li.active { background: #eaf2ff; }
.scope-picker__options li[aria-disabled="true"] { color: #596579; cursor: default; }
.scope-picker__chips { display: flex; gap: .4rem; flex-wrap: wrap; }
.scope-picker__chips li { display: inline-flex; align-items: center; flex-wrap: wrap; gap: .35rem; max-width: 100%; padding: .2rem .4rem; background: #edf2fa; border-radius: .4rem; overflow-wrap: anywhere; }
.scope-picker__chips button { font: inherit; padding: 0 .25rem; border: 0; background: transparent; cursor: pointer; }
.scope-picker small { color: #536175; }
.scope-picker p { margin: 0; }
</style>
