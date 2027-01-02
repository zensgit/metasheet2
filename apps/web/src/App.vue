<template>
  <div id="app">
    <nav
      v-if="showNav" class="app-nav"
      :class="{ 'app-nav--open': mobileNavOpen, 'app-nav--collapsed': mobileNavCollapsed, 'app-nav--mobile-platform': mobilePlatform }"
      @keydown.esc="!mobilePlatform && closeMobileNav()"
      @click="onNavClick"
    >
      <div class="nav-brand">
        <!-- The brand: a small mark and the wordmark, one link. The mark is decoration — hidden
             from assistive technology, and its letter is drawn by the stylesheet, so the link's
             text (and its accessible name) is exactly the wordmark. -->
        <router-link :to="brandHomePath" class="brand-text brand-link" data-testid="nav-brand-link"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">{{ brandText }}</span></router-link>
        <div class="nav-current">
          <strong>{{ mobilePageLabel }}</strong>
          <bdi v-if="!mobilePlatform && mobileOrgLabel">{{ mobileOrgLabel }}</bdi>
        </div>
        <span v-if="mobilePlatform" ref="mobileTodoTarget" class="nav-todo-slot" />
        <button
          ref="mobileNavToggle"
          type="button"
          class="nav-burger"
          :aria-expanded="mobileNavOpen"
          :aria-controls="mobilePlatform ? 'nav-panel' : 'nav-links nav-actions'"
          :aria-label="mobileNavToggleLabel"
          @click="toggleMobileNav"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path :d="mobileNavOpen ? 'M6 6l12 12M6 18L18 6' : 'M4 6h16M4 12h16M4 18h16'" />
          </svg>
        </button>
      </div>
      <div v-show="mobileNavCollapsed && orgSwitchError" ref="mobileOrgAlert" class="nav-org-alert"></div>
      <div v-if="mobilePlatform && mobileNavOpen" class="nav-backdrop" aria-hidden="true" @click.stop.prevent="closeMobileNav"></div>
      <div v-show="!mobilePlatform || mobileNavOpen" id="nav-panel" ref="navPanel" class="nav-panel">
      <ShellRecentMenu
        v-if="mobilePlatform && showRecentMenu"
        :mobile-open="mobileNavOpen"
        :mobile-route="route"
        :is-zh="isZh"
        :close-key="navMenuCloseKey"
        :pages="recentPageSources"
        :is-app-visible="isRecentAppVisible"
      />
      <div id="nav-links" class="nav-links">
        <template v-if="attendanceFocused">
          <!-- Attendance sections (2026-12-05). The attendance page used to draw its own row of
               section buttons under this bar (总览 / 报表 / 管理中心 / 导入 / 流程设计), always
               there, on every section. The sections are entries of the bar itself now, each a
               link to `/attendance?tab=<id>`.
               On this attendance-focused bar they are DIRECT links, not a menu: the bar holds
               nothing else, so a menu would only put a click between a person and the two to
               four entries they came for. (The platform bar below is crowded; there they are the
               考勤 menu.) 导入 has no entry: it is a section of the admin center, and
               `?tab=import` still opens it.
               A query-only link cannot use the router's own "active" marking — every one of these
               matches the same route, so the router would mark them all, class and
               `aria-current` alike. The current one is decided from the `tab` query instead
               (attendanceShellSections.ts); the router's classes are pointed at a name nothing
               styles, and `aria-current` is set here, which overrides the router's. -->
          <router-link
            v-for="section in attendanceSections"
            :key="section.id"
            :to="section.to"
            class="nav-link"
            :class="{ 'nav-link--current': section.current }"
            active-class="nav-link--route-match"
            exact-active-class="nav-link--route-match"
            :aria-current="section.current ? 'page' : undefined"
            :data-attendance-section="section.id"
          >{{ section.label }}</router-link>
          <router-link
            v-if="canManageFocusedScope"
            to="/admin/role-delegation"
            class="nav-link"
            data-testid="nav-focused-management-scope"
          >{{ navLabels.managementScope }}</router-link>
        </template>

        <template v-else>
          <template v-if="plmWorkbenchFocused">
            <router-link to="/plm" class="nav-link">{{ navLabels.plm }}</router-link>
            <router-link v-if="canUsePlm" to="/plm/audit" class="nav-link">{{ navLabels.audit }}</router-link>
            <router-link v-if="hasFeature('workflow')" to="/workflows" class="nav-link">{{ navLabels.workflows }}</router-link>
            <!-- P1b slice 1: the 待办 badge is a SIBLING of the link, never a child of it, so the
                 nav link's own text stays exactly the label (see approvalNavTodoBadge.spec.ts).
                 The two are wrapped in ONE flex item so `.nav-links`' 8px gap falls between this
                 pair and the NEXT entry, not between the label and its own badge.
                 Round 2: the badge mounts inside ShellChromeBoundary (a failure there renders the
                 nav WITHOUT the badge instead of blanking the shell) and only off a public route
                 (item 5 — mirroring this component's own onMounted network suppression). Neither
                 wrapper is a DOM element, so the badge's parent is still this flex item. -->
            <span v-if="canUseApprovals" class="nav-approvals">
              <router-link to="/approvals" class="nav-link">{{ navLabels.approvals }}</router-link>
              <ShellChromeBoundary>
                <ApprovalTodoBadge v-if="!isPublicRoute" :label="navLabels.approvalTodo" />
              </ShellChromeBoundary>
            </span>
            <router-link
              v-if="canManageFocusedScope"
              to="/admin/role-delegation"
              class="nav-link"
              data-testid="nav-focused-management-scope"
            >{{ navLabels.managementScope }}</router-link>
          </template>
          <template v-else>
            <h2 v-if="mobilePlatform">{{ isZh ? '全部' : 'All' }}</h2>
            <NavOrder
              :grid="mobilePlatform" :order="mobilePlatform
              ? ['work', 'attendance', 'stock', 'tables', 'workflows', 'more', 'organization']
              : ['attendance', 'tables', 'workflows', 'work', 'stock', 'organization', 'more']">
            <template #attendance="{ tile }">
            <!-- 考勤 is a menu of the attendance sections (see the note on the attendance-focused
                 bar above: same entries, same links, same way of marking the current one). It
                 keeps the gate the single 考勤 link had; 总览 and 报表 are always among its
                 members, so the trigger never opens onto an empty panel. -->
            <ShellNavMenu
              v-if="hasFeature('attendance')"
              menu-id="attendance"
              :tile="tile"
              data-testid="nav-attendance"
              :label="navLabels.attendance"
              :active="currentAttendanceSection !== null"
              :close-key="navMenuCloseKey"
            >
              <template v-if="tile" #trigger><Clock aria-hidden="true" />{{ navLabels.attendance }}</template>
              <router-link
                v-for="section in attendanceSections"
                :key="section.id"
                :to="section.to"
                class="nav-link"
                :class="{ 'nav-link--current': section.current }"
                active-class="nav-link--route-match"
                exact-active-class="nav-link--route-match"
                role="menuitem"
                :aria-current="section.current ? 'page' : undefined"
                :data-attendance-section="section.id"
              >{{ section.label }}</router-link>
            </ShellNavMenu>
            </template>
            <template #tables>
            <!-- 应用 is not on the row any more (owner request, 2026-12-05): the brand goes to 我的应用
                 (/home), which is where a person's own apps are. That page does not link to the
                 catalog itself (`/apps`), and the only other way there is the back link from inside
                 an app the catalog opened, so the catalog's entry lives in the 更多 menu below. -->
            <router-link to="/multitable" class="nav-link" v-bind="mobileCurrent('/multitable')">
              <Grid v-if="mobilePlatform" aria-hidden="true" />{{ navLabels.multitable }}
            </router-link>
            </template>
            <template #workflows>
            <router-link v-if="hasFeature('workflow')" to="/workflows" class="nav-link" v-bind="mobileCurrent('/workflows')">
              <Share v-if="mobilePlatform" aria-hidden="true" />{{ navLabels.workflows }}
            </router-link>
            </template>
            <template #work="{ tile }">
            <WorkCenterNav
              v-if="canUseApprovals || canUseTasks"
              :key="`${workSession}-${isPublicRoute}`"
              :is-zh="isZh"
              :approvals="canUseApprovals"
              :tasks="canUseTasks"
              :public-route="isPublicRoute"
              :active="isCurrentRouteUnder(['/todo', '/approvals', '/tasks', '/task-lists']) && !moreMenuActive"
              :full-path="navMenuCloseKey"
              :tile="tile"
              :mobile-target="mobilePlatform ? mobileTodoTarget : null"
              :mobile-current="mobilePlatform && !moreMenuActive ? mobileCurrent : undefined"
            />
            </template>
            <template #stock>
            <!-- O2 / R-11: the nav link is a control like any other — it follows the route's own gate
                 (stock-prep:read), not the Data Factory's integration:write. Left on canUseIntegration
                 it would be a link that renders for a principal the guard immediately redirects: the
                 "visible but not actionable" failure moved from the page into the navigation.
                 Top-bar grouping (2026-12-05): this stays on the always-visible row — it is the
                 stock-preparation users' way in, and they must not have to open a menu to find it. -->
            <router-link v-if="canUseStockPreparation" to="/stock-prep" class="nav-link" v-bind="mobileCurrent('/stock-prep')">
              <Box v-if="mobilePlatform" aria-hidden="true" />{{ mobilePlatform ? (isZh ? '备料' : 'Stock prep') : navLabels.stockPreparation }}
            </router-link>
            </template>
            <template #organization="{ tile }">
            <!-- Top-bar grouping (2026-12-05). Everything from here to the end of `.nav-links` used
                 to be a flat run of up to fifteen more links inside a container that scrolled
                 sideways with its scrollbar hidden, so most of it was cut off with no hint that it
                 existed. The entries are the same entries behind the same gates; they now live in
                 two menus. The organization menu's own `v-if` is the OR of its members' gates, so
                 its trigger never opens onto an empty panel; 更多 has no `v-if` since 应用 joined it
                 (2026-12-05): the app catalog has no gate, so 更多 always has a member.
                 `nav-org-permissions` keeps naming the element that holds exactly the organization
                 links: it is now the menu, and its only anchors are still those links. -->
            <ShellNavMenu
              v-if="showOrganizationNav"
              menu-id="organization"
              :tile="tile"
              data-testid="nav-org-permissions"
              :label="navLabels.organizationPermissions"
              :active="organizationMenuActive"
              :close-key="navMenuCloseKey"
            >
              <template #trigger>
                <OfficeBuilding v-if="tile" aria-hidden="true" />{{ tile ? (isZh ? '组织' : 'Org') : navLabels.organizationMenu }}
              </template>
              <router-link v-if="canManageUsers" to="/admin/users" class="nav-link" role="menuitem">{{ navLabels.membersAuthorization }}</router-link>
              <!-- Same platform-admin gate as 成员与授权. A member of this menu only; 最近 does not record it. -->
              <router-link v-if="canManageUsers" to="/admin/org-profile" class="nav-link" role="menuitem">{{ navLabels.enterpriseProfile }}</router-link>
              <router-link v-if="canManageUsers" to="/admin/roles" class="nav-link" role="menuitem">{{ navLabels.roles }}</router-link>
              <router-link v-if="canManageScopeEntry" to="/admin/role-delegation" class="nav-link" role="menuitem">{{ navLabels.managementScope }}</router-link>
              <router-link v-if="canManagePermissionSources" to="/admin/permissions" class="nav-link" role="menuitem">{{ navLabels.permissionSources }}</router-link>
            </ShellNavMenu>
            </template>
            <template #more="{ tile }">
            <ShellNavMenu
              menu-id="more"
              :tile="tile"
              data-testid="nav-more"
              :label="navLabels.more"
              :active="moreMenuActive"
              :close-key="navMenuCloseKey"
            >
              <template v-if="tile" #trigger><MoreFilled aria-hidden="true" />{{ navLabels.more }}</template>
              <!-- Each group carries a small heading instead of a bare divider. The heading is for
                   the eye only (`aria-hidden`); the group's accessible name is its `aria-label`,
                   so the name is announced once, not twice.
                   业务: the app catalog, which used to be 应用 on the always-visible row and has
                   no gate (it never had one), and the plugin-contributed entries. Those are
                   unbounded, which is why they cannot sit on the row: this group is their
                   overflow home. The catalog entry is always there, so this group, and with it
                   the menu, always renders in this shell. -->
              <div class="shell-nav-menu__group shell-nav-menu__group--titled" role="group" :aria-label="navLabels.moreBusiness">
                <div class="shell-nav-menu__group-title" aria-hidden="true">{{ navLabels.moreBusiness }}</div>
                <router-link to="/apps" class="nav-link" role="menuitem" data-testid="nav-apps">{{ navLabels.apps }}</router-link>
                <router-link
                  v-for="item in pluginNavItems"
                  :key="item.id"
                  :to="item.path"
                  class="nav-link"
                  role="menuitem"
                >
                  {{ item.label }}
                </router-link>
              </div>
              <div v-if="showMoreDataGroup" class="shell-nav-menu__group shell-nav-menu__group--titled" role="group" :aria-label="navLabels.moreData">
                <div class="shell-nav-menu__group-title" aria-hidden="true">{{ navLabels.moreData }}</div>
                <!-- 整合切片 (2026-09-09): the 外接数据源 nav entry is gone — that page is now the
                     连接管理 section of 数据工厂 below, and '/data-sources' redirects there. The
                     zh/en `navLabels.dataSources` entries are kept in both label maps below, but
                     this shell has no consumer for them any more. -->
                <router-link v-if="canUseIntegration" to="/integrations/workbench" class="nav-link" role="menuitem">{{ navLabels.systemIntegration }}</router-link>
                <router-link v-if="canUsePlm" to="/plm" class="nav-link" role="menuitem">{{ navLabels.plm }}</router-link>
                <router-link v-if="canUsePlm" to="/plm/audit" class="nav-link" role="menuitem">{{ navLabels.plmAudit }}</router-link>
              </div>
              <div v-if="showMoreAdminGroup" class="shell-nav-menu__group shell-nav-menu__group--titled" role="group" :aria-label="navLabels.moreAdmin">
                <div class="shell-nav-menu__group-title" aria-hidden="true">{{ navLabels.moreAdmin }}</div>
                <router-link v-if="canManageUsers" to="/admin/audit" class="nav-link" role="menuitem">{{ navLabels.adminAudit }}</router-link>
                <router-link v-if="canManageUsers" to="/admin/automation-executions" class="nav-link" role="menuitem">{{ navLabels.automationRuns }}</router-link>
                <router-link v-if="canManageUsers" to="/approvals/metrics" class="nav-link" role="menuitem">{{ navLabels.approvalMetrics }}</router-link>
                <!-- P1b slice 3 / round-2 item 1: the admin 批量转交 page. The gate is CONJUNCTIVE —
                     `canManageUsers` (live /api/admin/access-capabilities isPlatformAdmin; unknown,
                     error, and identity change deny) AND the SERVER's own DB-backed
                     approval-administrator capability, which the entry component resolves.
                     Because the entry decides for itself whether it renders, it is never what
                     makes this group or this menu visible: the three links above share its
                     `canManageUsers` conjunct and always render with it. -->
                <ShellChromeBoundary v-if="canManageUsers && !isPublicRoute">
                  <ApprovalBatchTransferNavEntry :label="navLabels.approvalBatchTransfer" role="menuitem" />
                </ShellChromeBoundary>
                <router-link v-if="isAdmin" to="/admin/plugins" class="nav-link" role="menuitem">{{ navLabels.plugins }}</router-link>
              </div>
            </ShellNavMenu>
            </template>
            </NavOrder>
          </template>
        </template>
      </div>

      <div id="nav-actions" class="nav-actions">
        <span v-if="showRecentMenu" ref="assistantLauncherTarget" class="nav-assistant-slot" />
        <!-- 最近 / Recent (2026-12-05): what this person opened recently — apps, multitable bases
             and the plugin pages of 更多. Platform bar only: the two
             focused bars keep their own short lists. The menu stores ids per user and resolves
             names and access when it opens (components/layout/ShellRecentMenu.vue). -->
        <ShellRecentMenu
          v-if="showRecentMenu && !mobilePlatform"
          :is-zh="isZh"
          :close-key="navMenuCloseKey"
          :pages="recentPageSources"
          :is-app-visible="isRecentAppVisible"
        />
        <NavOrder :order="mobilePlatform ? ['search', 'org'] : ['org', 'search']">
        <template #org>
        <ShellOrgChip
          v-if="showOrgChip && orgItems.length"
          :items="orgItems"
          :mobile-menu-revision="mobileMenuRevision"
          :mobile-nav-focus-target="mobileNavFocusTarget"
          :mobile-error-target="mobileNavCollapsed ? mobileOrgAlert : null"
          :current-org-id="currentOrgId"
          :is-platform-admin="canManageUsers"
          :switching="switchingOrg"
          :error="orgSwitchError"
          :locale="locale"
          @request-switch="requestSwitch"
          @open-settings="canManageUsers && $router.push('/admin/org-profile'); mobilePlatform && closeMobileNav()"
        />
        </template>
        <template #search>
        <DirectoryQuickSearch
          v-if="isLoggedIn && !isPublicRoute"
          :key="route.fullPath"
          :is-zh="isZh"
          :mobile-nav-focus-target="mobileNavFocusTarget"
        />
        </template>
        </NavOrder>
        <!-- Account menu (2026-12-05). The top-right used to be five separate things in a row: a
             language select, the account e-mail, 我的委托, 我的会话 and 退出登录. They are now one
             trigger showing the person's NAME. With account language enabled, the picker lives
             in Personal profile. -->
        <ShellNavMenu
          v-if="isLoggedIn"
          class="nav-account"
          menu-id="account"
          :inline="mobilePlatform"
          align="end"
          :label="navLabels.account"
          :active="accountMenuActive"
          :close-key="navMenuCloseKey"
        >
          <template #trigger>
            <!-- `.nav-user` is the identity text and nothing else (the caret is the menu's own):
                 its text is the name, or the truncated e-mail when no name is known, and its
                 `title` always carries the full, untruncated identity. With neither, the trigger
                 falls back to a generic label that is deliberately NOT `.nav-user`. -->
            <!-- The avatar is decoration: one character of the identity on a colour derived from
                 it. It is hidden from assistive technology and its character is drawn by the
                 stylesheet (from `data-initial`), so the trigger's text is still exactly the
                 identity. With no identity at all it shows a neutral glyph. -->
            <span class="nav-avatar" :class="accountAvatarToneClass" :data-initial="accountInitial || undefined" aria-hidden="true">
              <svg v-if="!accountInitial" class="nav-avatar__glyph" viewBox="0 0 16 16" width="14" height="14" focusable="false">
                <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 1.5c-2.9 0-5.25 1.6-5.25 3.6V14h10.5v-.9c0-2-2.35-3.6-5.25-3.6Z" fill="currentColor" />
              </svg>
            </span>
            <span v-if="accountIdentity" class="nav-user" :title="accountIdentityTitle">{{ accountIdentity }}</span>
            <span v-else class="nav-account__label">{{ navLabels.account }}</span>
          </template>
          <template v-if="accountIdentity" #header>
            <div class="nav-account__identity">
              <span class="nav-avatar nav-avatar--large" :class="accountAvatarToneClass" :data-initial="accountInitial || undefined" aria-hidden="true"></span>
              <span class="nav-account__lines">
                <span class="nav-account__name">{{ accountName || accountEmail }}</span>
                <span v-if="accountName && accountEmail" class="nav-account__email">{{ accountEmail }}</span>
              </span>
            </div>
          </template>
          <div class="shell-nav-menu__group" role="group">
            <!-- P1b slice 2: the SELF-SERVICE delegation entry. `/my-delegation` is requiresAuth-only
                 (the delegator is forced to the actor server-side), but until now its only entry point
                 in the whole app was TemplateCenterView's 委托管理 button — which is gated on
                 `approval-templates:manage` and points at the ADMIN surface `/approval-delegations`.
                 An ordinary approver therefore had no way to reach their own delegation page except by
                 typing the URL. This is the account-area (user menu) counterpart; the admin button is
                 left exactly as it was. Deliberately narrowed to approvals:read holders — the same
                 gate the 审批中心 link uses — so the account area stays quiet for principals who
                 cannot see approvals at all. -->
            <router-link v-if="canUseApprovals" to="/my-delegation" class="nav-link" role="menuitem" data-testid="nav-my-delegation">{{ navLabels.myDelegation }}</router-link>
            <router-link v-if="showProfile" to="/profile" class="nav-link" role="menuitem" data-testid="nav-my-profile">{{ navLabels.myProfile }}</router-link>
            <router-link to="/settings" class="nav-link" role="menuitem">{{ navLabels.mySessions }}</router-link>
          </div>
          <div class="shell-nav-menu__group" role="group">
            <button class="nav-link nav-link--button" type="button" role="menuitem" :disabled="logoutPhase === 'pending'" @click="logout">{{ navLabels.signOut }}</button>
          </div>
          <!-- The language choice. Not a menu item, so it sits in the footer, after the actions:
               it is the least-used control here, since the app already follows the browser. The
               select keeps its test id and class; it is simply inside the account menu now. -->
          <template v-if="!showProfile" #footer>
            <label class="nav-locale">
              <span class="nav-locale__label">{{ navLabels.language }}</span>
              <select
                class="nav-locale__select"
                data-testid="locale-switcher"
                :value="locale"
                @change="onLocaleChange"
              >
                <option value="en">English</option>
                <option value="zh-CN">中文</option>
              </select>
            </label>
          </template>
        </ShellNavMenu>
      </div>
      </div>
    </nav>
    <!-- CI trigger: lockfile update -->
    <main class="app-main">
      <p v-if="logoutPhase === 'pending'" role="status">{{ isZh ? '正在退出登录…' : 'Signing out…' }}</p>
      <a v-else-if="logoutPhase === 'done'" href="/login">{{ isZh ? '返回登录页' : 'Return to sign in' }}</a>
      <!-- Epoch counts identity changes only. The token and session signature are not part of the key. -->
      <router-view v-else :key="route.name === 'approval-create' ? approvalCreateIdentityEpoch + ':' + route.path : undefined" />
    </main>
  </div>
</template>

<script setup lang="ts">
import { Comment, computed, Fragment, h, onMounted, onScopeDispose, provide, ref, shallowRef, watch, type FunctionalComponent, type VNode } from 'vue'
import { Box, Clock, Grid, MoreFilled, OfficeBuilding, Share } from '@element-plus/icons-vue'
import DirectoryQuickSearch from './components/directory/DirectoryQuickSearch.vue'
import { useRoute } from 'vue-router'
import { readFormOwnerKey } from './composables/authPrincipal'
import { adminAccessCapabilitiesState, reconcileAdminAccessCapabilities } from './composables/adminAccessCapabilities'
import { useAuth } from './composables/useAuth'
import { useLocale } from './composables/useLocale'
import { shellOrgProfilesRefreshKey, shellOrgSwitcherAvailableKey, useShellOrgSwitcher } from './composables/useShellOrgSwitcher'
import { provideOrgOptionLabels } from './composables/useOrgOptionLabel'
import { usePlugins } from './composables/usePlugins'
import ApprovalTodoBadge from './approvals/components/ApprovalTodoBadge.vue'
import ApprovalBatchTransferNavEntry from './approvals/components/ApprovalBatchTransferNavEntry.vue'
import WorkCenterNav from './todo/WorkCenterNav.vue'
import { onTodoSessionChange } from './todo/session'
import { canSeeTasksEntry } from './tasks/tasksAccess'
import { useDirectorySearchViewport } from './composables/useDirectorySearchViewport'
import ShellChromeBoundary from './components/ShellChromeBoundary.vue'
import ShellNavMenu from './components/layout/ShellNavMenu.vue'
import { hasOrgChipName, orgChipDisplayName, resolveShellOrgChipState } from './components/layout/shellOrgChipState'
import ShellOrgChip from './components/layout/ShellOrgChip.vue'
import { assistantLauncherTargetKey } from './components/AssistantLauncher.vue'
import ShellRecentMenu from './components/layout/ShellRecentMenu.vue'
import { isPlatformAppAccessible, isPlatformAppFeatureEnabled, type PlatformAppSummary } from './composables/usePlatformApps'
import { setMultitableApiErrorLocaleResolver } from './multitable/api/client'
import { purgeLegacyRecentBaseOpens } from './multitable/utils/base-local-state'
import { resolveRouteDocumentTitle } from './router/routeTitles'
import { canReachStockPrepWorkbench } from './services/integration/stockPreparation/workbenchAccess'
import { useFeatureFlags } from './stores/featureFlags'
import { clearStoredAuthState, getApiBase } from './utils/api'
import { resolveAccountAvatarTone, resolveAccountInitial } from './utils/accountAvatar'
import { truncateAccountIdentity } from './utils/accountIdentityDisplay'
import { accountLocaleEnabled } from './utils/localePreference'
import { finishServerLogout, setExplicitLogout } from './utils/logout'
import type { ShellRecentPageSource } from './utils/shellRecentItems'
import {
  SHELL_RECENT_DATA_FACTORY_PAGE_ID,
  SHELL_RECENT_PLM_PAGE_ID,
  shellRecentPageIdFromPluginPath,
} from './utils/shellRecentOpens'
import {
  attendanceSectionHref,
  attendanceSectionLabel,
  resolveAttendanceMenuSections,
  resolveCurrentAttendanceSection,
} from './views/attendance/attendanceShellSections'
import type { AttendanceSectionFeatureCheck } from './views/attendance/attendanceShellSections'

const route = useRoute()
// The multitable's old recent-bases list was one key for the whole browser, shared by everyone who
// signed in here. Delete it once per document load, signed in or not, without moving its entries
// into anyone's list (recent bases are per person now; multitable/utils/base-local-state.ts).
purgeLegacyRecentBaseOpens()
const { navItems: pluginNavItems, fetchPlugins } = usePlugins()
const { isAttendanceFocused, isPlmWorkbenchFocused, hasFeature, loadProductFeatures, resolveHomePath } = useFeatureFlags()
const { accountDisplayChange, clearToken, getAccessSnapshot, getToken, hasPermission } = useAuth()
const { locale, isZh, setLocale } = useLocale()
const showProfile = accountLocaleEnabled()
setMultitableApiErrorLocaleResolver(() => isZh.value)

const logoutPhase = ref<'idle' | 'pending' | 'done'>('idle')
const showNav = computed(() => {
  return logoutPhase.value === 'idle' && route.meta?.hideNavbar !== true
})

useDirectorySearchViewport()

const mobileNavOpen = ref(false)
const expandedTile = shallowRef<HTMLButtonElement | null>(null)
const firstRow = shallowRef<HTMLElement | null>(null)
const lastRow = shallowRef<HTMLElement | null>(null)
const navPanel = ref<HTMLElement | null>(null)
const mobileTodoTarget = ref<HTMLElement | null>(null)
const mobileNavToggle = ref<HTMLButtonElement | null>(null)
const mobileNavToggleLabel = computed(() => {
  if (isZh.value) return mobileNavOpen.value ? '收起导航菜单' : '打开导航菜单'
  return mobileNavOpen.value ? 'Close navigation menu' : 'Open navigation menu'
})

function toggleMobileNav() {
  if (mobileNavOpen.value) resetMobileNav()
  else mobileNavOpen.value = true
  // Safari can leave focus on the page after a tap, outside this navigation's Escape handler.
  mobileNavToggle.value?.focus()
}

function closeMobileNav() {
  if (mobileNavOpen.value) toggleMobileNav()
}

function onNavClick(event: MouseEvent) {
  if (!mobilePlatform.value || !mobileNavOpen.value || !(event.target instanceof Element)) return
  if (event.target.closest('.nav-burger')) return
  if (!navPanel.value?.contains(event.target) || event.target.closest('a[href], .nav-link[role="menuitem"]')) closeMobileNav()
}

function resetMobileNav() {
  expandedTile.value = null
  if (mobilePlatform.value && mobileNavOpen.value) mobileMenuRevision.value++
  mobileNavOpen.value = false
}

watch([() => route.fullPath, showNav], resetMobileNav)
const mobileMenuRevision = ref(0)
const navMenuCloseKey = computed(() => route.fullPath + ':' + mobileMenuRevision.value)
const mobileViewport = window.matchMedia?.('(max-width: 768px)')
const isMobileViewport = ref(mobileViewport?.matches ?? false)
const mobileNavCollapsed = computed(() => isMobileViewport.value && !mobileNavOpen.value)
const mobileOrgAlert = ref<HTMLElement | null>(null)
function mobileNavFocusTarget(): HTMLButtonElement | null {
  return mobileNavCollapsed.value ? mobileNavToggle.value : null
}
function onMobileViewportChange() {
  resetMobileNav()
  isMobileViewport.value = mobileViewport?.matches ?? false
  if (isMobileViewport.value) {
    // Let Vue hide the menus after focus moves. CSS alone can blur them before this event.
    const toggle = mobileNavToggle.value
    const folding = document.activeElement?.closest(mobilePlatform.value ? '.nav-panel' : '.nav-actions')
    if (folding && toggle?.closest('.app-nav')?.contains(folding) && !document.querySelector('dialog[open]')) {
      toggle.focus({ preventScroll: true })
    }
    mobileMenuRevision.value += 1
  }
}
mobileViewport?.addEventListener('change', onMobileViewportChange)
onScopeDispose(() => mobileViewport?.removeEventListener('change', onMobileViewportChange))

const isPublicRoute = computed(() => {
  return route.path === '/login'
    || route.meta?.requiresAuth === false
    || route.meta?.requiresGuest === true
    || route.meta?.skipShellBootstrap === true
})
const mobilePageLabel = computed(() => documentTitle.value.replace(/ - MetaSheet$/, ''))
const mobileOrgLabel = computed(() => {
  if (!showOrgChip.value) return ''
  const { currentOrg } = resolveShellOrgChipState(orgItems.value, currentOrgId.value)
  return currentOrg && hasOrgChipName(currentOrg) ? orgChipDisplayName(currentOrg) : ''
})
const attendanceFocused = computed(() => isAttendanceFocused())
const showOrgChip = computed(() => showNav.value && !isPublicRoute.value)
const {
  items: orgItems, currentOrgId, switching: switchingOrg, error: orgSwitchError, available, requestSwitch, refreshProfiles,
} = useShellOrgSwitcher(showOrgChip, () => route.path)
const assistantLauncherTarget = ref<HTMLElement | null>(null)
provide(assistantLauncherTargetKey, assistantLauncherTarget)
provide(shellOrgSwitcherAvailableKey, available)
provideOrgOptionLabels(orgItems)
provide(shellOrgProfilesRefreshKey, refreshProfiles)
const plmWorkbenchFocused = computed(() => isPlmWorkbenchFocused())
const mobilePlatform = computed(() => isMobileViewport.value && !attendanceFocused.value && !plmWorkbenchFocused.value)

watch(() => mobilePlatform.value && mobileNavOpen.value, (open, _, cleanup) => {
  if (!open) return
  if (navPanel.value) navPanel.value.scrollTop = 0
  function onEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [aria-modal="true"]')) return
    if (!expandedTile.value) return closeMobileNav()
    expandedTile.value.focus()
    expandedTile.value = null
  }
  document.addEventListener('keydown', onEscape)
  cleanup(() => document.removeEventListener('keydown', onEscape))
}, { flush: 'post' })

// Keep keyboard order aligned with the rows without remounting the counters or dialogs.
const NavOrder: FunctionalComponent<{ order: string[]; grid?: boolean }> = ({ order, grid }, { slots }) => {
  const entries: VNode[] = []
  for (const key of order) {
    const target = entries.length < 4 ? firstRow : lastRow
    const children = slots[key]?.({ tile: grid ? { target: target.value, expanded: expandedTile } : undefined })
    if (grid && !children?.some(child => child.type !== Comment)) continue
    entries.push(h(Fragment, { key }, children))
  }
  // The panel follows its row in the DOM, including when a gate moves a tile between rows.
  if (grid) {
    entries.splice(4, 0, h('div', { key: 'first', ref: firstRow, class: 'nav-row-end' }))
    entries.push(h('div', { key: 'last', ref: lastRow, class: 'nav-row-end' }))
  }
  return entries
}

function mobileCurrent(...paths: string[]) {
  return mobilePlatform.value && isCurrentRouteUnder(paths) ? { 'aria-current': 'page' as const } : {}
}

const isAdmin = computed(() => hasFeature('attendanceAdmin'))
const canManageUsers = computed(() => {
  void route.fullPath
  reconcileAdminAccessCapabilities()
  return adminAccessCapabilitiesState.loaded === true && adminAccessCapabilitiesState.isPlatformAdmin === true
})
const canManageScopeEntry = computed(() => {
  void route.fullPath
  reconcileAdminAccessCapabilities()
  return adminAccessCapabilitiesState.loaded === true && adminAccessCapabilitiesState.canManageScope === true
})
const canManagePermissionSources = computed(() => {
  void route.fullPath
  reconcileAdminAccessCapabilities()
  return adminAccessCapabilitiesState.loaded === true && adminAccessCapabilitiesState.canManagePermissions === true
})
const showOrganizationNav = computed(() => canManageUsers.value || canManageScopeEntry.value || canManagePermissionSources.value)
const canManageFocusedScope = computed(() => {
  void route.fullPath
  reconcileAdminAccessCapabilities()
  return adminAccessCapabilitiesState.loaded && adminAccessCapabilitiesState.canManageScope === true
})
const canUseIntegration = computed(() => {
  void route.fullPath
  return hasPermission('integration:write')
})
// O2 / R-11: `/stock-prep` reachability is exactly the workbench's own gate — `satisfiesStockPrepAccess`
// over this principal, via `canReachStockPrepWorkbench` — NOT the app-wide `hasPermission` probe:
// that probe expands `stock-prep:*` / `*:*` / `:write` and treats `users:write` as admin, none of which
// the server does, so the link used to render for three principals every panel behind it refuses and to
// stay hidden from a bare `integration:admin` the server serves in full. The route guard
// (`buildStockPrepAwarePermissionProbe`) now asks the same question, so nav and guard cannot drift.
const canUseStockPreparation = computed(() => {
  void route.fullPath
  return canReachStockPrepWorkbench(getAccessSnapshot())
})
// A different account needs fresh per-user sockets even on the same route.
const workSession = ref(0)
const approvalCreateIdentityEpoch = ref(0)
let approvalOwner = readFormOwnerKey()
onScopeDispose(onTodoSessionChange(() => {
  workSession.value++
  // setToken notifies before writing. Keep the form on a permission refresh or a new token for the same person.
  queueMicrotask(() => {
    const next = readFormOwnerKey()
    if (next === approvalOwner) return
    approvalOwner = next
    approvalCreateIdentityEpoch.value++
  })
}))
const canUseApprovals = computed(() => {
  void workSession.value
  void route.fullPath
  return hasPermission('approvals:read')
})
// The tasks feature must be switched on (session `tasks`, from the server's TASKS_ENABLED) AND the
// caller must hold tasks:read. Without the feature check an administrator saw 任务 with a "!" badge
// on a server where /api/tasks is not mounted, and every page load issued a 404 pending-count read.
// The feature is checked first so that, while it is off, nothing about tasks renders or polls.
// The rule lives in tasks/tasksAccess.ts so the record drawer's 派发任务 entry reads the same one.
const canUseTasks = computed(() => {
  void workSession.value
  void route.fullPath
  return canSeeTasksEntry({ hasFeature, hasPermission })
})
const isLoggedIn = computed(() => {
  void accountDisplayChange?.value
  void route.fullPath
  return Boolean(getToken())
})
const canUsePlm = computed(() => hasFeature('plm'))

// Top-bar grouping (2026-12-05): which GATED groups of the 更多 menu have at least one member.
// Each is the OR of the gates its members carry in the template, written out here rather than
// derived, so that a group can never depend on a member that decides for itself whether to render
// (the 批量转交 entry) — its group is keyed on `canManageUsers`, the conjunct it shares with three
// links that always render with it. The menu itself needs no such rule: its first group holds the
// app catalog entry, which has no gate, so the menu always has a member.
const showMoreDataGroup = computed(() => canUseIntegration.value || canUsePlm.value)
const showMoreAdminGroup = computed(() => canManageUsers.value || isAdmin.value)

// A menu trigger is highlighted while the current route is one of its members'. `route.path` is
// compared against the same paths the links in the template point at; `shell-topbar-groups.spec.ts`
// walks every rendered member link and fails if one is missing here.
const ORGANIZATION_MENU_PATHS = ['/admin/users', '/admin/org-profile', '/admin/roles', '/admin/role-delegation', '/admin/permissions']
const MORE_MENU_PATHS = [
  '/apps',
  '/integrations/workbench',
  '/plm',
  '/plm/audit',
  '/admin/audit',
  '/admin/automation-executions',
  '/approvals/metrics',
  '/approvals/batch-transfer',
  '/admin/plugins',
]
const ACCOUNT_MENU_PATHS = ['/my-delegation', '/settings']

function isCurrentRouteUnder(paths: readonly string[]): boolean {
  const current = typeof route.path === 'string' ? route.path : ''
  if (!current) return false
  return paths.some((path) => current === path || current.startsWith(`${path}/`))
}

const organizationMenuActive = computed(() => isCurrentRouteUnder(ORGANIZATION_MENU_PATHS))
const moreMenuActive = computed(() => isCurrentRouteUnder([
  ...MORE_MENU_PATHS,
  ...pluginNavItems.value.map((item) => item.path),
]))
const accountMenuActive = computed(() => isCurrentRouteUnder(ACCOUNT_MENU_PATHS) || (showProfile && route.path === '/profile'))

// 最近 / Recent: the platform bar only, for a signed-in person, never on a public route (the shell
// makes no requests there, and the menu reads two lists when it opens).
const showRecentMenu = computed(() => (
  isLoggedIn.value && !attendanceFocused.value && !plmWorkbenchFocused.value && !isPublicRoute.value
))

// The plugin pages of 更多 that 最近 may list: the plugin entries of 业务, 数据工厂 and PLM. Built
// from the SAME gates and labels as those entries in the template, so a page is listed in 最近 only
// while 更多 would offer it, and under the same name. (PLM 审计 and the 系统管理 group are not
// recorded; see utils/shellRecentOpens.ts.)
const recentPageSources = computed<ShellRecentPageSource[]>(() => {
  const pages: ShellRecentPageSource[] = []
  for (const item of pluginNavItems.value) {
    const id = shellRecentPageIdFromPluginPath(item.path)
    if (id) pages.push({ id, label: item.label, path: item.path })
  }
  if (canUseIntegration.value) {
    pages.push({ id: SHELL_RECENT_DATA_FACTORY_PAGE_ID, label: navLabels.value.systemIntegration, path: '/integrations/workbench' })
  }
  if (canUsePlm.value) {
    pages.push({ id: SHELL_RECENT_PLM_PAGE_ID, label: navLabels.value.plm, path: '/plm' })
  }
  if (mobilePlatform.value) {
    const labels = navLabels.value
    if (hasFeature('attendance')) pages.push({ id: 'attendance', label: labels.attendance, path: '/attendance' })
    if (canUseStockPreparation.value) pages.push({ id: 'stock-prep', label: labels.stockPreparation, path: '/stock-prep' })
    if (canUseApprovals.value || canUseTasks.value) pages.push({ id: 'todo', label: labels.todo, path: '/todo' })
    if (canUseApprovals.value) pages.push({ id: 'approvals', label: labels.approvals, path: '/approvals' })
    if (canUseTasks.value) pages.push({ id: 'tasks', label: labels.tasks, path: '/tasks' })
    if (hasFeature('workflow')) pages.push({ id: 'workflows', label: labels.workflows, path: '/workflows' })
  }
  return pages
})

// The catalog's own two gates (usePlatformApps.ts), given this shell's answers: the live
// platform-administrator capability (what `hasAdminAccess` reads) and the session's permissions
// and product features.
function isRecentAppVisible(app: PlatformAppSummary): boolean {
  return isPlatformAppAccessible(app, { hasAdminAccess: () => canManageUsers.value, hasPermission })
    && isPlatformAppFeatureEnabled(app, { hasFeature })
}

// The attendance sections the bar offers, and which of them is the current one. Both come from
// attendanceShellSections.ts, the same definition the attendance page decides its tab from, so
// the entry the bar marks is the section the page is showing. `current` is null off the
// attendance page; on it, `?tab=import` and the group pages count as the admin center.
const hasAttendanceSectionFeature: AttendanceSectionFeatureCheck = (feature) => hasFeature(feature)
const currentAttendanceSection = computed(() => resolveCurrentAttendanceSection(route, hasAttendanceSectionFeature))
const attendanceSections = computed(() => resolveAttendanceMenuSections(hasAttendanceSectionFeature).map((id) => ({
  id,
  to: attendanceSectionHref(id),
  label: attendanceSectionLabel(id, isZh.value),
  current: id === currentAttendanceSection.value,
})))

const navLabels = computed(() => {
  if (isZh.value) {
    return {
      attendance: '考勤',
      multitable: '多维表',
      todo: '我的待办',
      tasks: '任务中心',
      workflows: '流程',
      approvals: '审批中心',
      // Values-free: names the surface, never the count or any row content.
      approvalTodo: '待办审批',
      apps: '应用',
      organizationPermissions: '组织与权限',
      // The menu trigger's text. Same as the group name in zh; shorter in en, where the full
      // name is too wide for the always-visible row (it stays the panel's accessible name).
      organizationMenu: '组织与权限',
      more: '更多',
      // The headings of the 更多 menu's groups.
      moreBusiness: '业务',
      moreData: '数据与集成',
      moreAdmin: '系统管理',
      membersAuthorization: '成员与授权',
      enterpriseProfile: '企业信息',
      roles: '角色',
      managementScope: '管理范围',
      permissionSources: '权限来源与例外',
      adminAudit: '管理审计',
      automationRuns: '自动化运行',
      approvalMetrics: '审批 SLA',
      approvalBatchTransfer: '批量转交',
      systemIntegration: '数据工厂',
      stockPreparation: '备料工作台',
      dataSources: '外接数据源',
      plugins: '插件',
      plm: 'PLM',
      audit: '审计',
      // Inside the 更多 menu the PLM audit entry sits next to 管理审计, so it names its product.
      plmAudit: 'PLM 审计',
      plmWorkbench: 'PLM 工作台',
      account: '账户',
      myDelegation: '我的委托',
      myProfile: '个人资料',
      mySessions: '我的会话',
      signOut: '退出登录',
      language: '语言',
    }
  }
  return {
    attendance: 'Attendance',
    multitable: 'Multitable',
    todo: 'My to-dos',
    tasks: 'Tasks',
    workflows: 'Workflows',
    approvals: 'Approvals',
    approvalTodo: 'Pending approvals',
    apps: 'Apps',
    organizationPermissions: 'Organization and permissions',
    organizationMenu: 'Organization',
    more: 'More',
    moreBusiness: 'Business',
    moreData: 'Data and integration',
    moreAdmin: 'Administration',
    membersAuthorization: 'Members and authorization',
    enterpriseProfile: 'Enterprise Profile',
    roles: 'Roles',
    managementScope: 'Management scope',
    permissionSources: 'Permission sources and exceptions',
    adminAudit: 'Admin Audit',
    automationRuns: 'Automation Runs',
    approvalMetrics: 'Approval SLA',
    approvalBatchTransfer: 'Batch Transfer',
    systemIntegration: 'Data Factory',
    stockPreparation: 'Stock Preparation',
    dataSources: 'Data Sources',
    plugins: 'Plugins',
    plm: 'PLM',
    audit: 'Audit',
    plmAudit: 'PLM Audit',
    plmWorkbench: 'PLM Workbench',
    account: 'Account',
    myDelegation: 'My Delegation',
    myProfile: 'Personal profile',
    mySessions: 'My Sessions',
    signOut: 'Sign out',
    language: 'Language',
  }
})

const brandText = computed(() => {
  if (attendanceFocused.value) return navLabels.value.attendance
  if (plmWorkbenchFocused.value) return navLabels.value.plmWorkbench
  return 'MetaSheet'
})

// Owner request (2026-09-14): the top-left brand is the way back to the landing page. It goes
// through resolveHomePath() so the two FOCUSED product modes keep their own home ('/attendance' /
// '/plm') and the router guard still decides reachability. For the ordinary platform mode this is
// a top-nav entry to '/home' (我的应用) — superseding the #5392 note that '/home' had none.
const brandHomePath = computed(() => {
  void attendanceFocused.value
  void plmWorkbenchFocused.value
  return resolveHomePath()
})

const documentTitle = computed(() => resolveRouteDocumentTitle(route.meta, isZh.value))

const sessionProbeSettled = ref(0)

// Read both fields together so a newly loaded name can never be paired with the previous email.
const accountDisplay = computed(() => {
  void route.fullPath
  void sessionProbeSettled.value
  void accountDisplayChange?.value
  const { email, name } = getAccessSnapshot()
  return {
    email: typeof email === 'string' ? email : '',
    name: typeof name === 'string' ? name.trim() : '',
  }
})
const accountName = computed(() => accountDisplay.value.name)
const accountEmail = computed(() => accountDisplay.value.email)

// The e-mail fallback keeps its truncation: a plain end-ellipsis hides the suffix that actually
// distinguishes long account identifiers (every 'synth-w4w7-<org>-u<NN>@w4w7-soak.synthetic'
// staging account shares the same 20-char domain, so a plain trailing-N-chars truncation keeps
// only the domain and collapses every account to the same text). truncateAccountIdentity() drops
// the domain for email-shaped values that need truncating and keeps the identity-bearing
// local-part tail instead. The full value is still on the title attribute.
const accountEmailDisplay = computed(() => truncateAccountIdentity(accountEmail.value))

// What the account trigger shows: the name, else the (truncated) e-mail, else nothing — in which
// case the template falls back to a generic label.
const accountIdentity = computed(() => accountName.value || accountEmailDisplay.value)
const accountIdentityTitle = computed(() => {
  if (accountName.value && accountEmail.value) return `${accountName.value} (${accountEmail.value})`
  return accountName.value || accountEmail.value
})

// The avatar: the first character of what the trigger shows (the name, else the e-mail), on a tone
// derived from the e-mail when there is one — the address does not change when a person edits
// their display name, so their colour does not either.
const accountInitial = computed(() => resolveAccountInitial(accountName.value || accountEmail.value))
const accountAvatarToneClass = computed(() => (
  `nav-avatar--tone-${resolveAccountAvatarTone(accountEmail.value || accountName.value)}`
))

async function logout(): Promise<void> {
  if (logoutPhase.value !== 'idle') return
  logoutPhase.value = 'pending'
  setExplicitLogout(true)
  const token = getToken()
  clearToken()
  try {
    clearStoredAuthState()
  } catch {
    // Ignore local session cleanup failures; logout should still leave the view.
  }
  if (token) {
    await finishServerLogout(() => fetch(`${getApiBase()}/api/auth/logout`, {
      method: 'POST',
      keepalive: true,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }))
  }
  window.location.assign('/login')
  // If navigation is blocked, offer a retry without remounting private views.
  logoutPhase.value = 'done'
}

function onLocaleChange(event: Event): void {
  const target = event.target as HTMLSelectElement | null
  if (!target) return
  setLocale(target.value)
}

onMounted(async () => {
  await loadProductFeatures(false, {
    skipSessionProbe: isPublicRoute.value,
  }).catch(() => null)
  sessionProbeSettled.value += 1
  if (isPublicRoute.value || attendanceFocused.value || plmWorkbenchFocused.value) {
    return
  }
  await fetchPlugins()
})

watch(documentTitle, (nextTitle) => {
  if (typeof document === 'undefined') return
  document.title = nextTitle
}, { immediate: true })
</script>

<style>
/* Reset and base styles */
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

html, body {
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: #333;
  background-color: var(--ms-bg-page);
}

#app {
  height: 100%;
  display: flex;
  flex-direction: column;
}

/* The top bar (2026-12-05 refresh): one quiet white surface with a hairline under it, the brand on
   the left, the entries in the middle and the account on the right. Every entry of the row is as
   tall as the row it sits on, so the indicator of the current entry is drawn on the bar's bottom
   edge; the hover tint is a pill inside the entry (see "Row entries" below). */
.app-nav {
  position: relative;
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 0 20px;
  /* min-height, not height: when the entries do not fit on one row they wrap onto a second one
     and the bar grows with them, instead of being cut off. One row is exactly 58px. */
  min-height: 58px;
  padding: 0 24px;
  background: var(--ms-bg-card);
  border-bottom: 1px solid var(--ms-border-light);
  box-shadow: 0 1px 2px rgba(17, 24, 39, 0.03), 0 6px 16px -12px rgba(17, 24, 39, 0.12);
}

.nav-brand {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 10px;
}

.brand-text {
  font-size: 18px;
  font-weight: 600;
  color: var(--ms-text-1);
  letter-spacing: -0.01em;
  white-space: nowrap;
}

.brand-link {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  border-radius: var(--ms-radius-md);
  text-decoration: none;
  cursor: pointer;
}

.brand-name {
  transition: color 0.15s;
}

.brand-link:hover .brand-name {
  color: var(--ms-color-primary);
}

.brand-link:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 4px;
}

/* The mark: a rounded square in the primary colour with a white "M". The letter is generated
   content of an element hidden from assistive technology, so the link's text and accessible name
   stay exactly the wordmark. */
.brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: linear-gradient(135deg, var(--el-color-primary-light-3) 0%, var(--ms-color-primary) 55%, var(--el-color-primary-dark-2) 100%);
  box-shadow: 0 1px 2px rgba(30, 79, 188, 0.25), inset 0 0 0 1px rgba(255, 255, 255, 0.12);
}

.brand-mark::before {
  content: 'M';
  color: var(--ms-bg-card);
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.02em;
}

/* The always-visible row. It WRAPS and never scrolls: this container used to be
   `overflow-x: auto` with its scrollbar hidden, which cut entries off with no sign they existed,
   and any overflow value other than visible would also clip the menu panels that hang below it.
   Measured in a browser (see NAV_ROW_BUDGET below): with every gate open the row is a single
   line from 1280px up in both languages; below that it takes a second line.
   `align-items: stretch`: each entry is as tall as its line, so on a one-line bar the indicator
   at the entry's bottom is the bar's bottom edge. */
.nav-links {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 0;
  min-width: 0;
}

/* P1b slice 1: groups the 审批中心 link with its 待办 badge into a single `.nav-links` flex item.
   Without it the badge is a peer entry — `.nav-links` puts its gap on BOTH sides of it, so the
   badge sits as far from its own label as from the next nav entry. The work center uses the same
   shape; without the rule its badge dropped under its label whenever the row was tight. */
.nav-approvals,
.work-center-nav {
  display: inline-flex;
  align-items: stretch;
  flex: 0 0 auto;
}

/* The account area. Who gives way when the bar is tight, in order:
     1. the name in the account trigger, down to 14ch (it ends in an ellipsis);
     2. only then `.nav-links`, by wrapping onto a second line.
   The mechanism is plain flex. This box never shrinks (flex-shrink: 0) and its base size is the
   PREFERRED width of what it holds, which for the account menu is its trigger at a 14ch name
   (`.nav-account` below), so that much is always reserved. It then takes the free space of the
   bar ahead of `.nav-links` (flex-grow 1000 against 1), and inside it the account menu grows up
   to its content and stops. The result: the whole name whenever there is room for it, whatever
   the viewport and however many entries the person has.
   Anything else placed in this box (the enterprise chip) keeps its own width: it is added to
   the reserved size and needs no rule here. */
.nav-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex: 1000 0 auto;
  gap: 12px;
  min-width: 0;
}

.nav-assistant-slot { display: contents; }
.nav-panel,
.nav-todo-slot { display: contents; }

/* 70px is the trigger around the name: 4px padding, the 28px avatar and an 8px gap before it;
   an 8px gap, the 12px caret and 10px padding after it. `max-width: max-content` is what stops
   the growth at the content, so the menu is never wider than its trigger. The menu stretches to
   the bar's height (its trigger stays centred), so its panel hangs from the bar's bottom edge
   like the others. */
.nav-actions > .nav-account {
  flex: 1 0 auto;
  width: calc(14ch + 70px);
  max-width: max-content;
  min-width: 0;
  align-self: stretch;
  align-items: center;
}

.nav-account > .shell-nav-menu__trigger {
  flex: 0 1 auto;
  min-width: 0;
}

/* The identity text inside the account trigger: a name, or the truncated e-mail. It is as wide as
   its content up to 240px, and narrower when the bar is tight (see `.nav-actions`), ending in an
   ellipsis; the full value is in `title` and at the top of the menu. The 14ch it can always count
   on is the width `truncateAccountIdentity()` output is sized for, so the e-mail fallback keeps
   its distinguishing tail. */
.nav-user {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The account trigger: avatar, name, caret, as one pill. (Three classes deep, so it outranks the
   menu component's own trigger rules whatever order the two stylesheets load in.) */
.nav-actions > .nav-account > .shell-nav-menu__trigger {
  gap: 8px;
  min-height: 40px;
  padding: 4px 10px 4px 4px;
  border-radius: 20px;
  font-size: 14px;
  font-weight: 500;
  color: var(--ms-text-1);
}

.nav-actions > .nav-account > .shell-nav-menu__trigger:hover,
.nav-actions > .shell-nav-menu--open.nav-account > .shell-nav-menu__trigger {
  background-color: var(--el-color-info-light-9);
  color: var(--ms-text-1);
}

.nav-actions > .nav-account > .shell-nav-menu__panel {
  min-width: 256px;
}

/* The avatar: the first character of the identity on one of five soft tones (accountAvatar.ts).
   Decoration only (hidden from assistive technology); the character is generated content. Each
   tone is a light shade of one of the site's colour families with that family's dark shade on it. */
.nav-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  background: var(--el-color-info-light-9);
  color: var(--el-color-info-dark-2);
  user-select: none;
}

.nav-avatar[data-initial]::before {
  content: attr(data-initial);
}

.nav-avatar--large {
  width: 40px;
  height: 40px;
  font-size: 17px;
}

.nav-avatar--tone-0 {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.nav-avatar--tone-1 {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.nav-avatar--tone-2 {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.nav-avatar--tone-3 {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-dark-2);
}

.nav-avatar--tone-4 {
  background: var(--el-color-info-light-9);
  color: var(--el-color-info-dark-2);
}

.nav-account__identity {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 12px;
}

.nav-account__lines {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.nav-account__name {
  color: var(--ms-text-1);
  font-size: 15px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.nav-account__email {
  color: var(--ms-text-2);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.nav-locale {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 12px;
  white-space: nowrap;
}

.nav-locale__label {
  color: var(--ms-text-2);
  font-size: 13px;
}

.nav-locale__select {
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  padding: 4px 6px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
  font-size: 13px;
}

.nav-link {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  line-height: 1.2;
  padding: 8px 14px;
  text-decoration: none;
  font-size: 15px;
  font-weight: 500;
  color: var(--ms-text-2);
  border-radius: var(--ms-radius-md);
  transition: background-color 0.15s, color 0.15s;
  white-space: nowrap;
}

.nav-link--button {
  background: transparent;
  border: 0;
  font: inherit;
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}

.nav-link:hover {
  background-color: var(--el-color-info-light-9);
  color: var(--ms-text-1);
}

/* `nav-link--current` is the attendance sections' own marking: they are query-only links, which
   the router cannot tell apart, so their router classes are pointed at `nav-link--route-match`
   (deliberately unstyled) and the current one is marked from the `tab` query instead. */
.nav-link.router-link-active,
.nav-link.nav-link--current {
  color: var(--ms-color-primary);
}

/* Row entries: the links on the row, the links of the two badge pairs, and the menu triggers.
   The entry itself carries no background (it is as tall as the bar); its hover tint is the
   `::before` pill and its "current" mark the `::after` bar on its bottom edge. The focus ring is
   drawn on the pill as well; the transparent outline is what forced-colours modes draw instead. */
.nav-links > .nav-link,
.nav-links > .nav-approvals > .nav-link,
.nav-links > .work-center-nav > .nav-link,
.nav-links > .shell-nav-menu > .nav-link {
  /* On a one-line bar the entry is stretched to the bar's 58px; on a wrapped one each line is at
     least this tall, so the hover pill and the indicator keep their room. */
  min-height: 44px;
  isolation: isolate;
  border-radius: 0;
  background-color: transparent;
  outline: 2px solid transparent;
  outline-offset: -2px;
}

.nav-links > .nav-link::before,
.nav-links > .nav-approvals > .nav-link::before,
.nav-links > .work-center-nav > .nav-link::before,
.nav-links > .shell-nav-menu > .nav-link::before {
  content: '';
  position: absolute;
  z-index: -1;
  top: 50%;
  left: 4px;
  right: 4px;
  height: 36px;
  margin-top: -18px;
  border-radius: var(--ms-radius-md);
  background-color: transparent;
  transition: background-color 0.15s, box-shadow 0.15s;
}

.nav-links > .nav-link::after,
.nav-links > .nav-approvals > .nav-link::after,
.nav-links > .work-center-nav > .nav-link::after,
.nav-links > .shell-nav-menu > .nav-link::after {
  content: '';
  position: absolute;
  left: 14px;
  right: 14px;
  /* Over the bar's hairline, not above it: on a one-line bar the indicator IS the bottom edge. */
  bottom: -1px;
  height: 3px;
  border-radius: 3px 3px 0 0;
  background-color: var(--ms-color-primary);
  transform: scaleX(0);
  transition: transform 0.2s ease;
}

.nav-links > .nav-link:hover,
.nav-links > .nav-approvals > .nav-link:hover,
.nav-links > .work-center-nav > .nav-link:hover,
.nav-links > .shell-nav-menu > .nav-link:hover,
.nav-links > .shell-nav-menu--open > .nav-link {
  background-color: transparent;
  color: var(--ms-text-1);
}

.nav-links > .nav-link:hover::before,
.nav-links > .nav-approvals > .nav-link:hover::before,
.nav-links > .work-center-nav > .nav-link:hover::before,
.nav-links > .shell-nav-menu > .nav-link:hover::before,
.nav-links > .shell-nav-menu--open > .nav-link::before {
  background-color: var(--el-color-info-light-9);
}

.nav-links > .nav-link:focus-visible::before,
.nav-links > .nav-approvals > .nav-link:focus-visible::before,
.nav-links > .work-center-nav > .nav-link:focus-visible::before,
.nav-links > .shell-nav-menu > .nav-link:focus-visible::before {
  box-shadow: 0 0 0 2px var(--ms-color-primary);
}

/* The current entry: primary text and the indicator. A menu trigger is current while the route
   is one of its members'. */
.nav-links > .nav-link.router-link-active,
.nav-links > .nav-link.nav-link--current,
.nav-links > .nav-approvals > .nav-link.router-link-active,
.nav-links > .work-center-nav > .nav-link.router-link-active,
.nav-links > .shell-nav-menu > .nav-link.shell-nav-menu__trigger--active {
  color: var(--ms-color-primary);
}

.nav-links > .nav-link.router-link-active::after,
.nav-links > .nav-link.nav-link--current::after,
.nav-links > .nav-approvals > .nav-link.router-link-active::after,
.nav-links > .work-center-nav > .nav-link.router-link-active::after,
.nav-links > .shell-nav-menu > .nav-link.shell-nav-menu__trigger--active::after {
  transform: scaleX(1);
}

/* The two badges sit against their label: the link gives up its right padding to the badge but
   for a 4px gap, and the badge is positioned so that it paints above the link's hover pill.
   Three classes deep, so this outranks the badges' own scoped rules. The margins follow the link padding of each width tier below. */
.nav-links .work-center-nav > .work-center-nav__mark,
.nav-links .nav-approvals > .approval-todo-badge,
.nav-links .work-center-nav > .work-center-nav__badge {
  position: relative;
  align-self: center;
  margin-left: -10px;
  margin-right: 12px;
}

/* Inside a menu: plain rows, the current one tinted. */
.shell-nav-menu__panel .nav-link {
  font-size: 14px;
  font-weight: 400;
  color: var(--ms-text-1);
}

/* The darker primary on the tint: the plain primary measures 4.49:1 there, just under AA. */
.shell-nav-menu__panel .nav-link.router-link-active,
.shell-nav-menu__panel .nav-link.nav-link--current {
  background-color: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
  font-weight: 500;
}

/* NAV_ROW_BUDGET — browser-measured, Chromium on Windows, 2026-12-05, every gate open, at the
   refreshed type (15px / 500) and spacing (14px link padding, 24px bar padding, 20px gaps).
   The always-visible row is, at most: 考勤▾ 多维表 流程 审批中心+badge 待办中心 任务+badge
   备料工作台 组织与权限▾ 更多▾. Plugin entries and the app catalog are inside 更多, and the
   attendance sections inside 考勤, so the row does not grow with any of them. Measured widths
   are recorded in measurements-slice1b.json; the rule below is what keeps one line at 1280px
   and up:
     - 1440px and up: 15px entries with 14px padding.
     - 1366px to 1439px: 14px entries with 12px padding.
     - 1280px to 1365px: 14px entries with 10px padding, and the bar's own padding and gaps 8px
       narrower. This is the tier that holds the English row of a full administrator on one line
       at 1280px, even with a name too long for the account trigger (it is cut at its 14ch floor).
     - narrower than that: the row wraps onto further lines, each at least 44px tall. Nothing is
       cut off at any width.
   Adding an entry to the always-visible row, or lengthening an en label, spends this budget:
   measure it in a browser before doing so. */
/* 最近 / Recent (2026-12-05). Below 1600px the 最近 trigger is a 36px clock (ShellRecentMenu.vue,
   NAV_RECENT_ICON_ONLY), and the account name gives way further to make room for it: its floor
   drops from 14ch to 10ch. Measured in Chromium with the stress set (full administrator, English,
   a name too long for the trigger, 99+ badges): at 14ch the English row took a second line at
   1440, 1366 and 1280px once the clock was added; at 10ch it is one line again at all three. A
   name (or e-mail) cut shorter by this keeps its full value in `title` and at the top of the menu. */
@media (max-width: 1599px) {
  .nav-actions > .nav-account {
    width: calc(10ch + 70px);
  }
}

@media (max-width: 1439px) {
  .nav-link {
    padding: 8px 12px;
    font-size: 14px;
  }

  .nav-links .work-center-nav > .work-center-nav__mark,
  .nav-links .nav-approvals > .approval-todo-badge,
  .nav-links .work-center-nav > .work-center-nav__badge {
    margin-left: -8px;
    margin-right: 10px;
  }
}

@media (max-width: 1365px) {
  .app-nav {
    padding: 0 16px;
    gap: 0 12px;
  }

  .nav-actions {
    gap: 8px;
  }

  .nav-link {
    padding: 8px 10px;
  }

  .nav-links .work-center-nav > .work-center-nav__mark,
  .nav-links .nav-approvals > .approval-todo-badge,
  .nav-links .work-center-nav > .work-center-nav__badge {
    margin-left: -6px;
    margin-right: 8px;
  }
}

.app-main {
  flex: 1;
  overflow: auto;
}

.nav-current,
.nav-burger {
  display: none;
}

@media (max-width: 768px) {
  .nav-org-alert {
    order: 2;
    flex: 1 0 100%;
    min-width: 0;
  }

  .app-nav {
    flex-wrap: wrap;
    flex-shrink: 0;
    min-height: 56px;
    padding: 0 12px;
    gap: 0;
  }

  .nav-brand {
    order: 1;
    flex: 1 0 100%;
    min-width: 0;
    min-height: 56px;
  }

  .nav-brand .brand-link {
    justify-content: center;
    width: 44px;
    min-height: 44px;
    margin-left: -6px;
  }

  .nav-brand .brand-name {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .nav-current {
    display: grid;
    flex: 1;
    min-width: 0;
    font-size: 16px;
    color: var(--ms-text-1);
  }

  .nav-current > * {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nav-current bdi {
    font-size: 12px;
    color: var(--ms-text-2);
  }

  .nav-burger {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--ms-text-1);
    cursor: pointer;
  }

  .nav-burger[aria-expanded='true'] {
    background: var(--el-color-primary-light-9);
    color: var(--ms-color-primary);
  }

  .app-nav--collapsed .nav-links > .shell-nav-menu,
  .app-nav--collapsed .nav-actions {
    display: none;
  }

  .app-nav--open .nav-actions {
    flex: 1 1 100%;
    flex-wrap: wrap;
    justify-content: flex-start;
  }

  .nav-actions {
    order: 2;
    max-width: 100%;
    flex-wrap: wrap;
  }

  .nav-links {
    order: 3;
    flex: 1 1 100%;
  }

  .nav-link {
    padding: 8px 10px;
  }

  .app-nav--mobile-platform .nav-brand {
    gap: 4px;
  }

  .app-nav--mobile-platform .nav-brand > :is(.brand-link, .nav-burger) {
    flex: none;
  }

  .app-nav--mobile-platform.app-nav--open {
    z-index: 1500;
  }

  .nav-backdrop {
    position: fixed;
    inset: 56px 0 0;
    background: rgb(17 24 39 / 24%);
    touch-action: none;
  }

  .app-nav--mobile-platform .nav-panel {
    display: block;
    position: absolute;
    inset: 100% 0 auto;
    max-height: calc(100vh - 72px);
    max-height: calc(100dvh - 72px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 4px 12px 12px;
    background: var(--ms-bg-card);
    border-radius: 0 0 12px 12px;
    box-shadow: 0 8px 16px rgb(17 24 39 / 10%);
  }

  .app-nav--mobile-platform :is(.nav-links, .nav-actions, .shell-nav-menu, .shell-org-chip) {
    flex-flow: column nowrap;
    align-items: stretch;
    gap: 0;
  }

  .app-nav--mobile-platform .nav-panel :is(h2, h3) {
    padding: 4px 6px 2px;
    color: var(--ms-text-1);
    font-size: 15px;
    line-height: 20px;
  }

  .app-nav--mobile-platform .nav-panel h3 {
    color: var(--ms-text-2);
    font-size: 13px;
    font-weight: 500;
  }

  .app-nav--mobile-platform .nav-actions,
  .nav-mobile-recent + .nav-links {
    border-top: 1px solid var(--ms-border-light);
    margin-top: 6px;
    padding-top: 6px;
  }

  .app-nav--mobile-platform .nav-link,
  .app-nav--mobile-platform .nav-actions :is(button, .nav-locale, .shell-org-chip__text) {
    min-height: 44px;
  }

  .app-nav--mobile-platform .nav-panel .nav-link {
    white-space: normal;
    overflow-wrap: anywhere;
    text-align: left;
    border-radius: var(--ms-radius-md);
  }

  .app-nav--mobile-platform .nav-panel .shell-nav-menu__caret {
    margin-left: auto;
  }

  .app-nav--mobile-platform .nav-links {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .app-nav--mobile-platform .nav-links :is(.nav-row-end, .work-center-nav, .shell-nav-menu) {
    display: contents;
  }

  .app-nav--mobile-platform .nav-links h2,
  .app-nav--mobile-platform .nav-links .shell-nav-menu__panel {
    grid-column: 1 / -1;
  }

  .app-nav--mobile-platform .nav-links > .nav-link,
  .app-nav--mobile-platform .nav-links .shell-nav-menu__trigger {
    flex-direction: column;
    gap: 4px;
    width: 100%;
    min-width: 0;
    min-height: 60px;
    padding: 6px 0;
    text-align: center;
    font-size: 12px;
    line-height: 14px;
  }

  .app-nav--mobile-platform .nav-links svg {
    width: 22px;
    height: 22px;
  }

  .app-nav--mobile-platform .nav-links .shell-nav-menu__trigger[aria-expanded="true"] {
    background-color: var(--el-color-info-light-9);
  }

  @media (max-height: 639px) {
    .app-nav--mobile-platform .nav-panel :is(h2, h3) {
      padding-block: 0;
      line-height: 18px;
    }

    .nav-mobile-recent + .nav-links {
      margin-top: 2px;
      padding-top: 0;
    }

    .app-nav--mobile-platform .nav-links > .nav-link,
    .app-nav--mobile-platform .nav-links .shell-nav-menu__trigger {
      min-height: 44px;
      padding: 0;
      gap: 2px;
    }
  }

  .app-nav--mobile-platform .nav-panel .nav-link[aria-current="page"] {
    background-color: var(--el-color-primary-light-9);
    color: var(--el-color-primary-dark-2);
    font-weight: 600;
  }

  .app-nav--mobile-platform .nav-links .nav-link::after,
  .app-nav--mobile-platform .nav-links .nav-link::before {
    content: none;
  }

  .app-nav--mobile-platform .nav-links .nav-link:focus-visible {
    outline: 2px solid var(--ms-color-primary);
    outline-offset: -2px;
  }

  .app-nav--mobile-platform .shell-nav-menu__panel,
  .app-nav--mobile-platform .shell-org-chip__panel {
    position: static;
    width: 100%;
    min-width: 0;
    max-width: none;
    max-height: none;
    overflow: visible;
    padding: 0 0 0 12px;
    border: none;
    box-shadow: none;
    animation: none;
  }

  .app-nav--mobile-platform .nav-actions > .nav-account {
    width: 100%;
    max-width: none;
    align-items: stretch;
  }

  .app-nav--mobile-platform .nav-actions > button {
    display: flex;
    justify-content: flex-start;
    align-items: center;
    gap: 8px;
  }

  .app-nav--mobile-platform .nav-actions > .trigger::after {
    content: attr(aria-label);
  }
}

@media (prefers-reduced-motion: reduce) {
  .nav-link,
  .brand-name,
  .nav-links > .nav-link::before,
  .nav-links > .nav-link::after,
  .nav-links > .nav-approvals > .nav-link::before,
  .nav-links > .nav-approvals > .nav-link::after,
  .nav-links > .work-center-nav > .nav-link::before,
  .nav-links > .work-center-nav > .nav-link::after,
  .nav-links > .shell-nav-menu > .nav-link::before,
  .nav-links > .shell-nav-menu > .nav-link::after {
    transition: none;
  }
}

/* The UI foundation currently defines a complete light theme only. Do not partially
   switch the application shell from the operating-system preference: doing so places
   light Element Plus surfaces and dark-token text on a dark page. A future dark theme
   must switch the complete token set and component-library variables together. */
</style>
