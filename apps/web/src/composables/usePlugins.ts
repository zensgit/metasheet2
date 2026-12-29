import { computed, ref } from 'vue'
import type { RouteLocationNormalized } from 'vue-router'
import { useFeatureFlags } from '../stores/featureFlags'
import { getApiBase } from '../utils/api'

export interface ContributedView {
  id: string
  name: string
  component?: string
  icon?: string
  location?: string
  order?: number
}

export interface PluginInfo {
  name: string
  version?: string
  displayName?: string
  status: 'active' | 'inactive' | 'failed'
  error?: string
  errorCode?: string
  lastAttempt?: string
  contributes?: {
    views?: ContributedView[]
    menus?: Record<string, Array<{ command: string; group?: string; order?: number }>>
  }
}

export interface PluginViewEntry extends ContributedView {
  plugin: string
}

export interface PluginNavItem {
  id: string
  label: string
  path: string
  order?: number
}

const plugins = ref<PluginInfo[]>([])
const contributedViews = ref<PluginViewEntry[]>([])
const views = computed(() => useFeatureFlags().hasFeature('multiOrgStrict')
  ? contributedViews.value.filter(view => !isLegacyView(view))
  : contributedViews.value)
const navItems = computed<PluginNavItem[]>(() => views.value
  .filter(shouldExposePluginNavItem)
  .map(v => ({
    id: `${v.plugin}:${v.id}`,
    label: v.name,
    path: `/p/${v.plugin}/${v.id}`,
    order: v.order,
  }))
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.label.localeCompare(b.label)))
const loading = ref(false)
const error = ref<string | null>(null)
const loaded = ref(false)
let inflightFetch: Promise<void> | null = null

function isLegacyView({ plugin, id, component }: Pick<PluginViewEntry, 'plugin' | 'id' | 'component'>): boolean {
  return /(?:^|\/)plugin-(?:view-gantt|audit-logger)$/.test(plugin)
    || ['kanban', 'calendar', 'gallery', 'form', 'workflow'].includes(id)
    || ['KanbanView', 'CalendarView', 'GalleryView', 'FormView', 'WorkflowDesignerView', 'PlmProductView'].includes(component ?? '')
}

export async function guardPluginView({ params }: Pick<RouteLocationNormalized, 'params'>) {
  const flags = useFeatureFlags()
  if (!flags.hasFeature('multiOrgStrict')) return true
  await fetchPlugins()
  const plugin = String(params.plugin)
  const id = String(params.viewId)
  const view = contributedViews.value.find(item => item.plugin === plugin && item.id === id)
  return !isLegacyView(view ?? { plugin, id }) || flags.resolveHomePath()
}

function shouldExposePluginNavItem(view: PluginViewEntry): boolean {
  if (view.location !== 'main-nav') return false

  // The platform shell owns the canonical /attendance route. Hide the raw
  // plugin-contributed copy so the nav never shows a duplicate Attendance item.
  if (view.plugin === 'plugin-attendance' && view.id === 'attendance') {
    return false
  }

  return true
}

async function runFetchPlugins (): Promise<void> {
  loading.value = true
  error.value = null
  const base = getApiBase()
  try {
    const res = await fetch(`${base}/api/plugins`)
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    const payload = await res.json()
    const data: PluginInfo[] = Array.isArray(payload) ? payload : (payload?.list || [])
    plugins.value = data
    // Aggregate views from active plugins only
    const active = data.filter(p => p.status === 'active')
    const agg: PluginViewEntry[] = []
    for (const p of active) {
      const pv = p.contributes?.views || []
      for (const v of pv) {
        if (v && v.id && v.name) agg.push({ ...v, plugin: p.name })
      }
    }
    contributedViews.value = agg
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name))
    loaded.value = true
  } catch (e: any) {
    error.value = e?.message || 'Failed to load plugins'
  } finally {
    loading.value = false
  }
}

async function fetchPlugins (options?: { force?: boolean }) {
  if (!options?.force && loaded.value) {
    return
  }
  if (inflightFetch) {
    return inflightFetch
  }
  inflightFetch = runFetchPlugins()
  try {
    await inflightFetch
  } finally {
    inflightFetch = null
  }
}

export function usePlugins() {
  return { plugins, views, navItems, loading, error, fetchPlugins }
}
