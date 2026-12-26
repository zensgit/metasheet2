<template>
  <section class="multitable-home">
    <header class="multitable-home__hero">
      <div>
        <p class="multitable-home__eyebrow">Multitable</p>
        <h1>多维表</h1>
        <p class="multitable-home__subtitle">打开 Base、继续清洗表或从模板开始。</p>
      </div>
      <MtButton class="multitable-home__refresh" :disabled="loading" @click="refreshHomeData">
        {{ loading ? '刷新中...' : '刷新' }}
      </MtButton>
    </header>

    <section class="multitable-home__create" aria-label="Create multitable base">
      <div>
        <strong>新建 Base</strong>
        <span>创建一个带默认 Sheet 和 Grid 视图的多维表工作区。</span>
      </div>
      <form class="multitable-home__create-form" @submit.prevent="createBaseAndOpen">
        <input
          v-model="newBaseName"
          class="multitable-home__input"
          maxlength="255"
          placeholder="例如：项目跟进"
          aria-label="Base name"
        />
        <button class="multitable-home__primary" :disabled="creating">
          {{ creating ? '创建中...' : '创建并打开' }}
        </button>
        <label class="multitable-home__seed-option">
          <input
            v-model="seedExampleData"
            type="checkbox"
            :disabled="creating"
            :aria-describedby="!seedExampleData ? 'home-blank-sheet-hint' : undefined"
          />
          添加示例字段和记录
        </label>
        <p v-if="!seedExampleData" id="home-blank-sheet-hint" class="multitable-home__seed-hint">
          空白表创建后，请从“字段”管理开始配置。
        </p>
      </form>
    </section>

    <p v-if="errorMessage" class="multitable-home__error" role="alert">{{ errorMessage }}</p>
    <p v-if="templateError" class="multitable-home__warning" role="status">{{ templateError }}</p>

    <section class="multitable-home__panel" aria-label="Template quick start">
      <div class="multitable-home__panel-head">
        <div class="multitable-home__panel-title">
          <h2><button type="button" class="multitable-home__disclosure"
            :aria-expanded="templatesOpen" aria-controls="home-templates" @click="templatesOpen = !templatesOpen">
            <span aria-hidden="true">{{ templatesOpen ? '▾' : '▸' }}</span> 模板快速开始
          </button></h2>
          <span class="multitable-home__panel-subtitle">{{ templates.length }} 个</span>
        </div>
        <router-link
          class="multitable-home__panel-link"
          :to="{ name: TemplateCenterRouteName }"
          data-testid="multitable-home-template-center-link"
        >
          查看全部模板 →
        </router-link>
      </div>

      <p v-if="installError" class="multitable-home__error" role="alert">{{ installError }}</p>

      <div id="home-templates" v-show="templatesOpen">
      <div v-if="templateLoading" class="multitable-home__state">正在加载模板...</div>
      <div v-else-if="!templates.length" class="multitable-home__empty">
        暂无可用模板。你仍可直接新建空白 Base。
      </div>
      <div v-else class="multitable-home__template-grid">
        <MetaTemplateCard
          v-for="template in templates"
          :key="template.id"
          :template="template"
          :installing="installingTemplateId === template.id"
          @install="installAndRemember"
        />
      </div>
      </div>
    </section>

    <section class="multitable-home__panel">
      <div class="multitable-home__panel-head">
        <div>
          <h2>可访问的 Base</h2>
          <p v-if="decoratedBases.length" class="multitable-home__panel-subtitle">
            {{ baseSearch.trim() || favoritesOnly ? `显示 ${visibleBases.length} / ${decoratedBases.length} 个` : `${decoratedBases.length} 个` }}
          </p>
        </div>
        <label v-if="decoratedBases.length" class="multitable-home__search">
          <span>搜索 Base</span>
          <input
            v-model="baseSearch"
            type="search"
            placeholder="按名称或 ID 搜索"
            aria-label="Search bases"
          />
        </label>
      </div>

      <div v-if="decoratedBases.length" class="multitable-home__toolbar">
        <div role="group" aria-label="筛选多维表">
          <button type="button" :aria-pressed="!favoritesOnly" @click="favoritesOnly = false">全部</button>
          <button type="button" :aria-pressed="favoritesOnly" @click="favoritesOnly = true">我的收藏 ({{ favoriteBases.length }})</button>
        </div>
        <div role="group" aria-label="显示方式">
          <button v-for="view in layouts" :key="view.id" type="button"
            :aria-pressed="layout === view.id" @click="layout = view.id">{{ view.label }}</button>
        </div>
        <div role="group" aria-label="多维表排序">
          <label>排序
            <select v-model="sortField">
              <option value="default">收藏与最近打开优先</option>
              <option value="lastOpenedAt">最近打开日期</option>
              <option value="createdAt">创建日期</option>
              <option value="creatorName">创建人</option>
              <option value="name">名称</option>
              <option value="recordCount">可见记录数</option>
            </select>
          </label>
          <button v-if="sortField !== 'default'" type="button" class="multitable-home__direction"
            :aria-label="directionLabel" :title="directionLabel" @click="direction = direction === 'asc' ? 'desc' : 'asc'">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="direction === 'asc' ? 'M12 20V4m-6 6 6-6 6 6' : 'M12 4v16m-6-6 6 6 6-6'" />
            </svg>
          </button>
        </div>
      </div>
      <div v-if="loading || (gradesLoading && !decoratedBases.length)" class="multitable-home__state">正在加载多维表...</div>
      <div v-else-if="!decoratedBases.length" class="multitable-home__empty">
        暂无可访问的 Base。你可以新建一个，或从数据工厂/考勤等业务入口生成多维表。
      </div>
      <div v-else-if="!visibleBases.length" class="multitable-home__empty">
        {{ favoritesOnly && !favoriteBases.length ? '还没有收藏的多维表。回到“全部”，点击多维表上的星标即可收藏。' : '没有匹配的 Base。请调整搜索关键词。' }}
      </div>
      <div v-else class="multitable-home__grid" :class="{ 'multitable-home__grid--list': layout === 'list' }">
        <article v-for="base in visibleBases" :key="(base.gradeTable ? 'grade:' : 'base:') + base.id" class="multitable-home__card">
          <div class="multitable-home__card-icon" :style="{ background: base.color || '#2563eb' }">
            {{ baseIconText(base.icon, base.name) }}
          </div>
          <div v-if="base.gradeTable" class="multitable-home__card-body">
            <h3>
              <router-link class="multitable-home__open" :to="base.gradeTable.href">{{ base.name }}</router-link>
            </h3>
            <div class="multitable-home__badges"><span>{{ base.gradeTable.label }}</span></div>
          </div>
          <div v-else class="multitable-home__card-body">
            <!--
              Rename affordance (feat/multitable-rename). Hiding is UX only — the server is the
              real enforcement (PATCH /api/multitable/bases/:id gates on canManageFields, an admin
              role or the multitable:manage-schema permission). This view has no per-base
              capability from listBases(), so canRenameBase mirrors that same server gate via the
              existing useAuth().hasPermission() pattern (see e.g. IntegrationReadSourceCompositionAuthoringPanel.vue).
            -->
            <template v-if="renamingBaseId === base.id">
              <input
                v-model="renamingBaseName"
                class="multitable-home__rename-input"
                maxlength="255"
                data-testid="home-base-rename-input"
                aria-label="Rename base"
                @keydown.enter="confirmRenameBase(base.id)"
                @keydown.escape="cancelRenameBase"
              />
              <div class="multitable-home__rename-actions">
                <button
                  type="button"
                  class="multitable-home__rename-ok"
                  data-testid="home-base-rename-confirm"
                  :disabled="!renamingBaseName.trim()"
                  aria-label="Confirm rename"
                  @click="confirmRenameBase(base.id)"
                >&#x2713;</button>
                <button
                  type="button"
                  class="multitable-home__rename-cancel"
                  data-testid="home-base-rename-cancel"
                  aria-label="Cancel rename"
                  @click="cancelRenameBase"
                >&#x2717;</button>
              </div>
            </template>
            <template v-else>
              <div class="multitable-home__card-title">
                <h3>
                  <button type="button" class="multitable-home__open" :aria-label="`打开 ${base.name}`"
                    :disabled="openingBaseId !== null" :aria-busy="openingBaseId === base.id"
                    @click="openBase(base)">{{ base.name }}</button>
                </h3>
                <button
                  v-if="canRenameBase"
                  type="button"
                  class="multitable-home__rename"
                  data-testid="home-base-rename"
                  :aria-label="`重命名 ${base.name}`"
                  @click="startRenameBase(base)"
                >&#x270E;</button>
              </div>
            </template>
            <div class="multitable-home__card-meta">{{ creationLabel(base) }}</div>
            <code v-show="shownIds.has(base.id)" :id="`home-base-id-${base.id}`" class="multitable-home__base-id">{{ base.id }}</code>
            <div
              v-if="base.lastOpenedAt"
              class="multitable-home__badges"
              aria-label="Base quick access state"
            >
              <span>最近打开</span>
            </div>
          </div>
          <div v-if="!base.gradeTable" class="multitable-home__card-actions">
            <MtButton class="multitable-home__id-toggle" :variant="shownIds.has(base.id) ? 'primary' : 'ghost'"
              :aria-expanded="shownIds.has(base.id)"
              :aria-controls="`home-base-id-${base.id}`"
              :aria-label="`${shownIds.has(base.id) ? '隐藏' : '显示'} ${base.name} 的 ID`"
              :title="shownIds.has(base.id) ? '隐藏 ID' : '显示 ID'" @click="toggleBaseId(base.id)">
              <template #icon>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                  stroke-linecap="round" aria-hidden="true" focusable="false">
                  <path d="m10 4-3 16m10-16-3 16M5 9h15M4 15h15" />
                </svg>
              </template>
            </MtButton>
          <MtButton
            class="multitable-home__favorite"
            :aria-pressed="base.isFavorite"
            :aria-label="base.isFavorite ? `取消收藏 ${base.name}` : `收藏 ${base.name}`"
            :title="base.isFavorite ? '取消收藏' : '收藏'"
            @click="toggleFavoriteBase(base.id)"
          >
            <template #icon><component :is="base.isFavorite ? StarFilled : Star" aria-hidden="true" /></template>
          </MtButton>
          </div>
        </article>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Star, StarFilled } from '@element-plus/icons-vue'
import { multitableClient } from '../multitable/api/client'
import { baseIconText } from '../multitable/utils/base-icon'
import { formatBusinessTimestamp } from '../multitable/utils/business-timezone'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'
import { useFeatureFlags } from '../stores/featureFlags'
import { createElearningDraft } from '../composables/useElearningDraft'
import { listGradebookCourses, listSharedGradeTables } from '../services/elearningGradebook'
import type {
  MetaBase,
  MetaContext,
  MetaSheet,
  MetaTemplate,
  MetaView,
} from '../multitable/types'
import {
  decorateAndSortBases,
  type DecoratedBase,
  readFavoriteBaseIds,
  toggleFavoriteBaseId,
} from '../multitable/utils/base-local-state'
import { AppRouteNames } from '../router/types'
import MetaTemplateCard from '../multitable/components/MetaTemplateCard.vue'
import { useRecentBaseSession } from '../multitable/composables/useRecentBaseSession'
import { useTemplateInstall } from '../multitable/composables/useTemplateInstall'
import { MtButton } from '../multitable/ui'

const TemplateCenterRouteName = AppRouteNames.MULTITABLE_TEMPLATES

const router = useRouter()
const { isZh } = useLocale()

function creationLabel(base: MetaBase): string {
  const unknown = isZh.value ? '未知' : 'Unknown'
  const day = formatBusinessTimestamp(base.createdAt, { precision: 'day' }) ?? unknown
  const creator = base.creatorName?.trim() || unknown
  return isZh.value ? `创建于 ${day} · 创建人 ${creator}` : `Created on ${day} · Created by ${creator}`
}

const bases = ref<MetaBase[]>([])
const templates = ref<MetaTemplate[]>([])
const loading = ref(false)
const templateLoading = ref(false)
const creating = ref(false)
const openingBaseId = ref<string | null>(null)
const errorMessage = ref('')
const templateError = ref('')
const newBaseName = ref('')
const seedExampleData = ref(true)
const baseSearch = ref('')
const shownIds = ref(new Set<string>())
function toggleBaseId(id: string) {
  if (shownIds.value.has(id)) shownIds.value.delete(id)
  else shownIds.value.add(id)
}

const { installingTemplateId, errorMessage: installError, installAndOpen } = useTemplateInstall()

const favoriteBaseIds = ref<string[]>(readFavoriteBaseIds())
const gradeRevision = ref(0)
const { recentBaseOpens, captureBaseSession, rememberRecentBase } = useRecentBaseSession(() => {
  gradeRevision.value++
  bases.value = []
  openingBaseId.value = null
  creating.value = false
  cancelRenameBase()
  void loadBases({ force: true })
})

// Rename affordance (feat/multitable-rename). listBases() carries no per-base capability, so this
// mirrors the server's canManageFields gate (admin role or multitable:manage-schema) via the same
// useAuth().hasPermission() pattern already used elsewhere for UI-only hiding (e.g.
// IntegrationReadSourceCompositionAuthoringPanel.vue's canWrite). hasPermission() already resolves
// admin as true, matching "an admin role OR the permission" from the server's 403 message.
const auth = useAuth()
const { hasFeature } = useFeatureFlags()
const canRenameBase = computed(() => auth.hasPermission('multitable:manage-schema'))
const renamingBaseId = ref<string | null>(null)
const renamingBaseName = ref('')

// Private grades participate in this page's list only, never in the shared Base catalog or history.
type HomeBase = DecoratedBase & { gradeTable?: { href: string; label: string } }
const gradeTables = ref<HomeBase[]>([])
const invitedTables = ref<HomeBase[]>([])
const gradesLoading = ref(false)
watch([gradeRevision, () => hasFeature('elearning'), () => hasFeature('elearningGradeSharing')], async ([, enabled, sharing], _previous, onCleanup) => {
  gradeTables.value = []
  invitedTables.value = []
  gradesLoading.value = false
  if (!enabled) return
  const draft = createElearningDraft(captureBaseSession())
  // An organization hint or permission snapshot can change without a token switch.
  function checkScope(event: StorageEvent) {
    if (!draft.isCurrent() || !event.key || event.key === 'user_permissions' || event.key === 'user_roles') {
      gradeRevision.value++
    }
  }
  let active = true
  window.addEventListener('storage', checkScope)
  onCleanup(() => {
    active = false
    window.removeEventListener('storage', checkScope)
    draft.invalidate()
  })
  const teacher = auth.hasPermission('elearning:admin')
  if (!draft.isCurrent() || (!teacher && !sharing)) return
  gradesLoading.value = true
  // A failed grade list must not hide the other list or ordinary bases.
  await Promise.allSettled([
    teacher && listGradebookCourses(draft.fetch).then(courses => {
      if (!draft.isCurrent() || !auth.hasPermission('elearning:admin')) return
      gradeTables.value = courses.flatMap<HomeBase>(course => course.privateTableId && course.attemptCount > 0 ? [{
        gradeTable: { href: '/multitable/my-grades?tableId=' + course.privateTableId, label: sharing ? '我管理的' : '仅自己可见' },
        id: course.privateTableId, name: `${course.title} · v${course.version} 成绩表`,
        icon: 'table', recordCount: course.attemptCount, isFavorite: false, lastOpenedAt: null,
      }] : [])
    }),
    sharing && listSharedGradeTables(draft.fetch).then(tables => {
      if (!draft.isCurrent()) return
      invitedTables.value = tables.map(table => ({
        gradeTable: {
          href: '/multitable/shared-grades?tableId=' + table.tableId,
          label: `${table.ownerName} 分享 · ${table.role === 'editor' ? '可编辑' : '只读'}`,
        },
        id: table.tableId, name: `${table.title} · v${table.version} 成绩表`,
        icon: 'table', creatorName: table.ownerName, isFavorite: false, lastOpenedAt: null,
      }))
    }),
  ])
  if (active) gradesLoading.value = false
}, { immediate: true })

const decoratedBases = computed<HomeBase[]>(() => [
  ...decorateAndSortBases(bases.value, favoriteBaseIds.value, recentBaseOpens.value),
  ...gradeTables.value,
  ...invitedTables.value,
])

const favoritesOnly = ref(false)
const favoriteBases = computed(() => decoratedBases.value.filter(base => base.isFavorite))
const searchedBases = computed(() => {
  const query = baseSearch.value.trim().toLowerCase()
  const source = favoritesOnly.value ? favoriteBases.value : decoratedBases.value
  if (!query) return source
  return source.filter((base) => {
    return base.name.toLowerCase().includes(query) || base.id.toLowerCase().includes(query)
  })
})

const layouts = [{ id: 'grid', label: '网格' }, { id: 'list', label: '列表' }] as const
function preference<T extends string>(key: string, choices: readonly T[], fallback: T) {
  const storageKey = 'metasheet:multitable:home:' + key
  let initial = fallback
  try {
    initial = choices.find(choice => choice === localStorage.getItem(storageKey)) ?? fallback
  } catch { /* Storage may be unavailable in private browsing. */ }
  const value = ref<T>(initial)
  watch(value, next => { try { localStorage.setItem(storageKey, String(next)) } catch { /* session only */ } })
  return value
}
const layout = preference('layout', ['grid', 'list'] as const, 'grid')
const legacyOrder = preference('sort', ['default', 'asc', 'desc'] as const, 'default')
const sortField = preference('sortField', ['default', 'name', 'lastOpenedAt', 'createdAt', 'creatorName', 'recordCount'] as const, legacyOrder.value === 'default' ? 'default' : 'name')
const direction = preference('direction', ['asc', 'desc'] as const, legacyOrder.value === 'desc' ? 'desc' : 'asc')
const directionLabel = computed(() => direction.value === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序')
const disclosure = preference('templates', ['open', 'closed'] as const, 'closed')
const templatesOpen = computed({
  get: () => disclosure.value === 'open',
  set: (open: boolean) => { disclosure.value = open ? 'open' : 'closed' },
})
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const visibleBases = computed(() => {
  const key = sortField.value
  if (key === 'default') return searchedBases.value
  return [...searchedBases.value].sort((a, b) => {
    const left = a[key], right = b[key]
    if (left == null || right == null) return Number(left == null) - Number(right == null)
    const diff = typeof left === 'number' && typeof right === 'number'
      ? left - right : collator.compare(String(left), String(right))
    return direction.value === 'asc' ? diff : -diff
  })
})
watch(() => sortField.value === 'recordCount', () => { void loadBases() })

function toggleFavoriteBase(baseId: string): void {
  favoriteBaseIds.value = toggleFavoriteBaseId(baseId)
}

function startRenameBase(base: MetaBase): void {
  renamingBaseId.value = base.id
  renamingBaseName.value = base.name
}

function cancelRenameBase(): void {
  renamingBaseId.value = null
  renamingBaseName.value = ''
}

// Server gate (canManageFields) is the real enforcement — a 403 here (stale client-side
// permission snapshot, a role change mid-session) surfaces through errorMessage the same way
// every other mutation on this view does, never a silent no-op.
async function confirmRenameBase(baseId: string): Promise<void> {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  const name = renamingBaseName.value.trim()
  const current = bases.value.find((base) => base.id === baseId)
  if (!name || !current || name === current.name) {
    cancelRenameBase()
    return
  }
  try {
    const { base } = await multitableClient.renameBase(baseId, name)
    if (!isCurrent()) return
    bases.value = bases.value.map((b) => (b.id === baseId ? { ...b, ...base } : b))
    errorMessage.value = ''
  } catch (error) {
    if (isCurrent()) errorMessage.value = error instanceof Error ? error.message : '重命名失败'
  } finally {
    if (isCurrent()) cancelRenameBase()
  }
}

function resolveOpenTarget(context: MetaContext): { sheet: MetaSheet; view: MetaView } | null {
  const sheet = context.sheet ?? context.sheets[0] ?? null
  if (!sheet) return null
  const view = context.views.find((candidate) => candidate.sheetId === sheet.id) ?? context.views[0] ?? null
  return view ? { sheet, view } : null
}

let baseRequest = 0
async function loadBases(opts?: { force?: boolean }): Promise<void> {
  const request = ++baseRequest
  const isCurrentSession = captureBaseSession()
  loading.value = true
  errorMessage.value = ''
  try {
    const data = sortField.value === 'recordCount' ? await multitableClient.listBasesWithCounts() : await multitableClient.listBases(opts)
    if (request !== baseRequest || !isCurrentSession()) return
    bases.value = data.bases ?? []
  } catch (error) {
    if (request !== baseRequest || !isCurrentSession()) return
    errorMessage.value = error instanceof Error ? error.message : '加载多维表失败'
  } finally {
    if (request === baseRequest && isCurrentSession()) loading.value = false
  }
}

async function loadTemplates(opts?: { force?: boolean }): Promise<void> {
  templateLoading.value = true
  templateError.value = ''
  try {
    const data = await multitableClient.listTemplates(opts)
    templates.value = data.templates ?? []
  } catch (error) {
    templateError.value = error instanceof Error ? error.message : '模板加载失败，可继续新建空白 Base。'
  } finally {
    templateLoading.value = false
  }
}

async function loadHomeData(opts?: { force?: boolean }): Promise<void> {
  await Promise.all([loadBases(opts), loadTemplates(opts)])
}

// The 刷新 button expresses explicit user intent to fetch the latest lists, so
// it must bypass the catalog cache (Codex review: it previously hit the
// permanent cache and could never surface bases created elsewhere).
function refreshHomeData(): void {
  gradeRevision.value++
  void loadHomeData({ force: true })
}

let openAttempt = 0
async function openBase(base: MetaBase): Promise<void> {
  const isCurrentSession = captureBaseSession()
  if (!isCurrentSession()) return
  const attempt = ++openAttempt
  const isCurrent = () => attempt === openAttempt && isCurrentSession()
  openingBaseId.value = base.id
  errorMessage.value = ''
  try {
    const context = await multitableClient.loadContext({ baseId: base.id })
    if (!isCurrent()) return
    const target = resolveOpenTarget(context)
    if (!target) {
      errorMessage.value = '这个 Base 还没有可打开的 Sheet 或 View。'
      return
    }
    rememberRecentBase(base.id)
    await router.push({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: target.sheet.id, viewId: target.view.id },
      query: { baseId: base.id },
    })
  } catch (error) {
    if (isCurrent()) errorMessage.value = error instanceof Error ? error.message : '打开多维表失败'
  } finally {
    if (isCurrent()) openingBaseId.value = null
  }
}

async function installAndRemember(template: MetaTemplate): Promise<void> {
  const isCurrent = captureBaseSession()
  if (!isCurrent()) return
  const outcome = await installAndOpen(template, { isCurrent })
  if (!isCurrent() || !outcome) return
  if (outcome.status === 'installed-and-opened') {
    rememberRecentBase(outcome.success.baseId)
    return
  }
  if (outcome.status === 'installed-no-view') {
    // Stay on Home; refresh base list so the user can see the newly created base.
    await loadBases()
  }
}

async function createBaseAndOpen(): Promise<void> {
  const isCurrent = captureBaseSession()
  if (creating.value || !isCurrent()) return
  const seed = seedExampleData.value
  creating.value = true
  errorMessage.value = ''
  try {
    const name = newBaseName.value.trim() || 'Untitled Base'
    const { base } = await multitableClient.createBase({ name })
    if (!isCurrent()) return
    const { sheet } = await multitableClient.createSheet({ baseId: base.id, name: 'Sheet 1', seed })
    if (!isCurrent()) return
    const context = await multitableClient.loadContext({ baseId: base.id, sheetId: sheet.id })
    if (!isCurrent()) return
    const target = resolveOpenTarget(context)
    if (!target) {
      errorMessage.value = 'Base 已创建，但默认视图尚未就绪。请刷新后重试。'
      await loadBases()
      return
    }
    rememberRecentBase(base.id)
    await router.push({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: target.sheet.id, viewId: target.view.id },
      query: { baseId: base.id },
    })
  } catch (error) {
    if (isCurrent()) errorMessage.value = error instanceof Error ? error.message : '创建多维表失败'
  } finally {
    if (isCurrent()) creating.value = false
  }
}

onMounted(loadHomeData)
</script>

<style scoped>
.multitable-home {
  min-height: calc(100vh - 64px);
  padding: 32px;
  background:
    radial-gradient(circle at 12% 8%, rgba(37, 99, 235, 0.12), transparent 28%),
    linear-gradient(135deg, #f8fafc 0%, #eef2ff 48%, #f8fafc 100%);
  color: #0f172a;
}

.multitable-home__hero,
.multitable-home__create,
.multitable-home__panel {
  max-width: 1120px;
  margin: 0 auto;
}

.multitable-home__hero {
  display: flex;
  justify-content: space-between;
  gap: 24px;
  align-items: flex-start;
}

.multitable-home__eyebrow {
  margin: 0 0 8px;
  color: #2563eb;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.multitable-home h1 {
  margin: 0;
  font-size: clamp(32px, 5vw, 58px);
  line-height: 0.95;
}

.multitable-home__subtitle {
  max-width: 720px;
  margin: 16px 0 0;
  color: #475569;
  font-size: 16px;
  line-height: 1.7;
}

.multitable-home__primary {
  border: 0;
  border-radius: 999px;
  padding: 10px 16px;
  font-weight: 700;
  cursor: pointer;
}

.multitable-home__create {
  margin-top: 28px;
  display: flex;
  justify-content: space-between;
  gap: 20px;
  align-items: center;
  border: 1px solid rgba(148, 163, 184, 0.4);
  border-radius: 24px;
  padding: 18px;
  background: rgba(255, 255, 255, 0.76);
  backdrop-filter: blur(14px);
}

.multitable-home__create strong,
.multitable-home__create span {
  display: block;
}

.multitable-home__create span {
  margin-top: 4px;
  color: #64748b;
  font-size: 13px;
}

.multitable-home__create-form {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  min-width: min(460px, 100%);
}

.multitable-home__seed-option,
.multitable-home__seed-hint {
  flex-basis: 100%;
  margin: 0;
  font-size: 13px;
}

.multitable-home__seed-option {
  display: flex;
  align-items: center;
  gap: 8px;
}

.multitable-home__seed-hint {
  color: #64748b;
}

.multitable-home__input {
  flex: 1;
  min-width: 0;
  border: 1px solid #cbd5e1;
  border-radius: 999px;
  padding: 10px 14px;
  font-size: 14px;
}

.multitable-home__primary {
  background: #2563eb;
  color: #fff;
}

.multitable-home__panel {
  margin-top: 24px;
  border: 1px solid rgba(148, 163, 184, 0.36);
  border-radius: 28px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 24px 70px rgba(15, 23, 42, 0.08);
  overflow: hidden;
}

.multitable-home__panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: 22px 24px;
  border-bottom: 1px solid #e2e8f0;
}

.multitable-home__panel-head h2 {
  margin: 0;
  font-size: 18px;
}

.multitable-home__panel-subtitle {
  margin: 6px 0 0;
  color: #64748b;
  font-size: 13px;
}

.multitable-home__search {
  display: grid;
  gap: 6px;
  min-width: min(300px, 100%);
  color: #64748b;
  font-size: 12px;
  font-weight: 700;
}

.multitable-home__search input {
  border: 1px solid #cbd5e1;
  border-radius: 999px;
  padding: 10px 14px;
  color: #0f172a;
  font-size: 14px;
}

.multitable-home__state,
.multitable-home__empty {
  padding: 32px 24px;
  color: #64748b;
}

.multitable-home__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
  gap: 14px;
  padding: 18px;
}

.multitable-home__template-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 16px;
  padding: 18px;
}

.multitable-home__panel-title {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.multitable-home__panel-link {
  font-size: 0.875rem;
  color: #2563eb;
  text-decoration: none;
  white-space: nowrap;
}

.multitable-home__panel-link:hover {
  text-decoration: underline;
}

.multitable-home__card {
  display: grid;
  position: relative;
  isolation: isolate;
  grid-template-areas: "icon body" "actions actions";
  grid-template-rows: 1fr auto;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 4px 8px;
  align-items: center;
  border: 1px solid #e2e8f0;
  border-radius: 18px;
  padding: 14px;
  background: #fff;
}

.multitable-home__disclosure {
  font: inherit;
  color: inherit;
  border: 0;
  background: transparent;
  cursor: pointer;
  padding: 4px 0;
}
.multitable-home__toolbar, .multitable-home__card-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.multitable-home__toolbar { justify-content: space-between; padding: 14px 18px 0; }
.multitable-home__toolbar button, .multitable-home__toolbar select {
  background: white;
  border: 1px solid #cbd5e1;
  color: #334155;
  border-radius: 8px;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
.multitable-home__toolbar [aria-label="多维表排序"] { display: inline-flex; align-items: center; gap: 4px; }
.multitable-home__toolbar .multitable-home__direction { display: inline-grid; place-items: center; padding-inline: 8px; }
.multitable-home__toolbar button + button { margin-left: 4px; }
.multitable-home__toolbar button[aria-pressed=true] { background: #eff6ff; border-color: #2563eb; color: #1d4ed8; }
.multitable-home__card-body { grid-area: body; min-width: 0; overflow-wrap: anywhere; }
.multitable-home__card-actions { grid-area: actions; place-self: end; gap: 2px; }
.multitable-home__card-actions .mt-button { position: relative; z-index: 1; width: 30px; height: 30px; padding: 0; }
.multitable-home__card-actions :deep(svg) { width: 15px; height: 15px; }
.multitable-home__favorite[aria-pressed="true"] { color: #946200; background: #fff4ca; }
.multitable-home__grid--list { grid-template-columns: minmax(0, 1fr); gap: 6px; }
.multitable-home__grid--list .multitable-home__card {
  grid-template-areas: "icon body actions";
  grid-template-rows: auto;
  grid-template-columns: auto minmax(0, 1fr) auto;
}
.multitable-home__open {
  text-decoration: none;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.multitable-home__open::after { content: ''; position: absolute; inset: 0; border-radius: 18px; }
.multitable-home__open:focus-visible::after { outline: 2px solid #2563eb; outline-offset: 2px; }
.multitable-home__open:hover { color: #1d4ed8; }
.multitable-home__rename, .multitable-home__base-id { position: relative; z-index: 1; }
.multitable-home__card-icon {
  grid-area: icon;
  width: 36px;
  height: 36px;
  border-radius: 14px;
  display: grid;
  place-items: center;
  color: #fff;
  font-weight: 800;
}

.multitable-home__card-body h3 {
  margin: 0;
  font-size: 15px;
}

.multitable-home__base-id { display: block; margin-top: 4px; color: #475569; font-size: 12px; overflow-wrap: anywhere; user-select: all; }

.multitable-home__card-title {
  display: flex;
  align-items: center;
  gap: 6px;
}

.multitable-home__card-title h3 { min-width: 0; }
.multitable-home__card-title .multitable-home__open,
.multitable-home__card-meta {
  display: block;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.multitable-home__card-meta { margin-top: 4px; color: #64748b; font-size: 12px; }

.multitable-home__rename {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}

.multitable-home__rename:hover {
  background: #eff6ff;
  color: #2563eb;
}

.multitable-home__rename-input {
  width: 100%;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid #2563eb;
  border-radius: 6px;
  font-size: 14px;
}

.multitable-home__rename-actions {
  display: flex;
  gap: 4px;
  margin-top: 4px;
}

.multitable-home__rename-ok,
.multitable-home__rename-cancel {
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}

.multitable-home__rename-ok:hover:not(:disabled) {
  background: #f0fdf4;
  color: #16a34a;
}

.multitable-home__rename-ok:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.multitable-home__rename-cancel:hover {
  background: #fef2f2;
  color: #dc2626;
}

.multitable-home__badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.multitable-home__badges span {
  border-radius: 999px;
  padding: 3px 7px;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 11px;
  font-weight: 700;
}

/* .multitable-home__favorite: its only sharer (card favorite toggle) is now <MtButton> (default
   ghost). The bespoke resting-state CSS was removed to avoid double-styling the MtButton root; the
   class is kept on the element for selector stability. The `[aria-pressed='true']` state style below
   is deliberately KEPT as an additive variant — MtButton has no pressed/toggled variant, so it
   preserves the favorited-state tint (the label text 已收藏/收藏 stays the behavioral anchor). */
.multitable-home__favorite[aria-pressed='true'] {
  border-color: #f59e0b;
  background: #fffbeb;
  color: #92400e;
}

.multitable-home__error {
  max-width: 1120px;
  margin: 18px auto 0;
  border: 1px solid #fecaca;
  border-radius: 16px;
  padding: 12px 14px;
  background: #fef2f2;
  color: #b91c1c;
}

.multitable-home__warning {
  max-width: 1120px;
  margin: 18px auto 0;
  border: 1px solid #fde68a;
  border-radius: 16px;
  padding: 12px 14px;
  background: #fffbeb;
  color: #92400e;
}

button:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}

@media (max-width: 760px) {
  .multitable-home {
    padding: 20px;
  }

  .multitable-home__hero,
  .multitable-home__create,
  .multitable-home__panel-head {
    display: grid;
  }

  .multitable-home__create-form {
    min-width: 0;
    display: grid;
  }
}
</style>
