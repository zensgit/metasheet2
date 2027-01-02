<template>
  <section class="user-admin">
    <header class="user-admin__header">
      <div>
        <h1>成员与授权</h1>
        <p>创建、邀请和查看成员，并维护角色分配、插件准入、权限来源和管理范围。</p>
      </div>

      <div class="user-admin__actions">
        <button class="user-admin__mobile-links" type="button" :aria-expanded="showMobileLinks" @click="showMobileLinks = !showMobileLinks">
          管理入口
        </button>
        <router-link class="user-admin__link" to="/admin/roles">角色</router-link>
        <router-link class="user-admin__link" :to="managementScopeLocation">管理范围</router-link>
        <router-link class="user-admin__link" data-testid="permission-source-link" :to="permissionSourceLocation">权限来源与例外</router-link>
        <router-link class="user-admin__link" to="/admin/directory">目录同步</router-link>
        <router-link class="user-admin__link" to="/admin/audit">管理审计</router-link>
        <button class="user-admin__button" type="button" data-testid="open-create-user" :disabled="creating" @click="openInvite('create', $event)">创建用户</button>
        <button class="user-admin__button user-admin__button--secondary" type="button" data-testid="open-invite-user" :disabled="creating" @click="openInvite('invite', $event)">
          邀请用户
        </button>
      </div>
    </header>

    <p v-if="!adminAllowed" class="user-admin__warning">
      当前账号不是平台管理员。页面可见，但后端接口会拒绝非管理员操作。
    </p>
    <p v-if="status && (!inviteOpen || statusScope !== 'invite')" class="user-admin__status" :class="{ 'user-admin__status--error': statusTone === 'error' }">
      {{ status }}
    </p>
    <p v-if="!inviteOpen && interruptedInviteNotice" role="status" class="user-admin__status">{{ interruptedInviteNotice }}</p>
    <p v-if="foreignAuthorizationReceipt" class="user-admin__status user-admin__status--error" data-testid="authorization-foreign-receipt">
      这次回执不是成员页的角色或准入变更。当前的角色和准入读取不能确认回执里的来源是否仍在。请回到
      <router-link data-testid="authorization-foreign-receipt-link" :to="permissionSourceLocation">权限来源与例外</router-link>
      查看。
    </p>
    <section
      v-if="hasDirectorySyncNavigation"
      class="user-admin__status user-admin__source-banner"
      :class="{ 'user-admin__status--error': userNavigation.directoryFailure }"
    >
      <strong>{{ userNavigation.directoryFailure ? '目录定位未完成' : '目录同步回跳' }}</strong>
      <p>{{ directoryNavigationNotice }}</p>
      <p v-if="directoryNavigationTargetLabel">{{ directoryNavigationTargetLabel }}</p>
      <div v-if="directoryReturnLocation" class="user-admin__source-actions">
        <router-link class="user-admin__button user-admin__button--secondary user-admin__button-link" :to="directoryReturnLocation">
          返回目录同步
        </router-link>
        <button class="user-admin__button user-admin__button--secondary" type="button" @click="clearDirectoryNavigationContext()">
          清除目录回跳
        </button>
      </div>
    </section>
    <div class="user-admin__tabs" role="tablist" aria-label="用户管理视图">
      <button
        class="user-admin__tab"
        :class="{ 'user-admin__tab--active': surface === 'members' }"
        type="button"
        role="tab"
        :aria-selected="surface === 'members'"
        @click="surface = 'members'"
      >
        成员
      </button>
      <button
        class="user-admin__tab"
        :class="{ 'user-admin__tab--active': surface === 'invites' }"
        type="button"
        role="tab"
        :aria-selected="surface === 'invites'"
        data-testid="pending-invites-tab"
        @click="surface = 'invites'"
      >
        待处理邀请
        <span v-if="pendingInviteCount > 0" class="user-admin__tab-count">{{ pendingInviteCount }}</span>
      </button>
      <button
        class="user-admin__tab"
        :class="{ 'user-admin__tab--active': surface === 'recycle' }"
        type="button"
        role="tab"
        :aria-selected="surface === 'recycle'"
        data-testid="recycle-bin-tab"
        @click="surface = 'recycle'"
      >
        {{ recycleText('tab') }}
        <span v-if="recycleTotal > 0" class="user-admin__tab-count">{{ recycleTotal }}</span>
      </button>
    </div>

    <div v-show="surface === 'invites'" class="user-admin__panel">
      <div class="user-admin__section-head">
        <div>
          <h2>邀请记录</h2>
          <p class="user-admin__hint">待接受的邀请在这里重发或撤销。已接受、已撤销的记录可切换查看。</p>
        </div>
        <div class="user-admin__role-actions">
          <button
            class="user-admin__filter"
            :class="{ 'user-admin__filter--active': inviteStatusFilter === 'pending' }"
            type="button"
            @click="inviteStatusFilter = 'pending'"
          >
            待处理
          </button>
          <button
            class="user-admin__filter"
            :class="{ 'user-admin__filter--active': inviteStatusFilter === 'all' }"
            type="button"
            @click="inviteStatusFilter = 'all'"
          >
            全部记录
          </button>
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingInvites" @click="void loadInviteRecords(selectedUserId || undefined)">
            {{ loadingInvites ? '刷新中...' : '刷新邀请记录' }}
          </button>
        </div>
      </div>
      <div v-if="inviteRecords.length === 0" class="user-admin__empty">暂无邀请记录</div>
      <div v-else-if="visibleInviteRecords.length === 0" class="user-admin__empty">没有待处理的邀请</div>
      <div v-else class="user-admin__role-list user-admin__invite-list">
        <article v-for="record in visibleInviteRecords" :key="record.id" class="user-admin__role-card">
          <strong>{{ record.userName || record.email }}</strong>
          <span>{{ record.email }}</span>
          <small>{{ record.productMode }} · {{ record.status }} · 创建于 {{ formatDate(record.createdAt) }}</small>
          <p>最近发送：{{ formatDate(record.lastSentAt) }}</p>
          <p v-if="record.acceptedAt">接受时间：{{ formatDate(record.acceptedAt) }}</p>
          <a :href="buildInviteUrl(record.inviteToken)" target="_blank" rel="noreferrer">打开邀请链接</a>
          <button
            v-if="record.status !== 'accepted'"
            class="user-admin__button user-admin__button--secondary"
            type="button"
            :disabled="busy || loadingInvites"
            @click="void resendInvite(record)"
          >
            重发邀请
          </button>
          <button
            v-if="record.status === 'pending'"
            class="user-admin__button user-admin__button--secondary"
            type="button"
            :disabled="busy || loadingInvites"
            @click="void revokeInvite(record)"
          >
            撤销邀请
          </button>
        </article>
      </div>
    </div>

    <div v-show="surface === 'recycle'" class="user-admin__panel" data-testid="recycle-bin-panel">
      <div class="user-admin__section-head">
        <div>
          <h2>{{ recycleText('title') }}</h2>
          <p class="user-admin__hint">{{ recycleText('hint', { days: recycleRetentionDays }) }}</p>
        </div>
        <div class="user-admin__role-actions">
          <input v-model.trim="recycleSearch" class="user-admin__search" type="text" :aria-label="recycleText('search')" :placeholder="recycleText('search')" data-testid="recycle-search" @keyup.enter="void searchRecycleBin()" />
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingRecycle" @click="void loadRecycleBin()">
            {{ loadingRecycle ? recycleText('loading') : recycleText('refresh') }}
          </button>
        </div>
      </div>
      <div class="user-admin__role-actions">
        <button class="user-admin__button" type="button" :disabled="recycleBusy || recycleSelectedIds.length === 0" data-testid="recycle-restore-selected" @click="void restoreRecycleUsers()">
          {{ recycleText('restoreSelected') }}
        </button>
        <input v-model.trim="purgePhrase" class="user-admin__search" type="text" :aria-label="recycleText('purgePlaceholder')" :placeholder="recycleText('purgePlaceholder')" data-testid="recycle-purge-phrase" />
        <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="recycleBusy || recycleSelectedIds.length === 0 || purgePhrase !== recycleText('purgeExact')" data-testid="recycle-purge-selected" @click="void purgeRecycleUsers()">
          {{ recycleText('purgeSelected') }}
        </button>
      </div>
      <p class="user-admin__hint">{{ recycleText('purgedHint') }}</p>
      <div v-if="loadingRecycle && recycleUsers.length === 0" class="user-admin__empty">{{ recycleText('loading') }}</div>
      <div v-else-if="recycleUsers.length === 0" class="user-admin__empty">{{ recycleText('empty') }}</div>
      <div v-else class="user-admin__table" role="table" :aria-label="recycleText('title')">
        <div class="user-admin__preview-row user-admin__preview-row--head" role="row">
          <span role="columnheader">{{ recycleText('selectMember', { name: recycleText('colMember') }) }}</span>
          <span role="columnheader">{{ recycleText('colMember') }}</span>
          <span role="columnheader">{{ recycleText('colDeletedAt') }}</span>
          <span role="columnheader">{{ recycleText('colDeletedBy') }}</span>
          <span role="columnheader">{{ recycleText('colPurgeAfter') }}</span>
        </div>
        <article v-for="user in recycleUsers" :key="user.id" class="user-admin__user" role="row" data-testid="recycle-row">
          <label class="user-admin__user-select">
            <input
              :checked="recycleSelectedIds.includes(user.id)"
              type="checkbox"
              :aria-label="recycleText('selectMember', { name: user.name || user.email || user.id })"
              @change="toggleRecycleSelection(user.id, $event)"
            />
          </label>
          <div class="user-admin__user-body">
            <span class="user-admin__identity">
              <span class="user-admin__avatar" aria-hidden="true">{{ userInitials(user) }}</span>
              <span class="user-admin__identity-text">
                <strong>{{ user.name || user.email || user.id }}</strong>
                <span>{{ user.email || user.id }}</span>
              </span>
            </span>
            <span class="user-admin__meta">{{ formatDate(user.deletedAt) }}</span>
            <span class="user-admin__meta">{{ user.deletedBy || recycleText('unknownActor') }}</span>
            <span class="user-admin__meta">{{ formatDate(user.purgeAfter) }}</span>
          </div>
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="recycleBusy" @click="void restoreRecycleUsers([user.id])">
            {{ recycleText('restore') }}
          </button>
        </article>
        <div v-if="recyclePageCount > 1" class="user-admin__role-actions" data-testid="recycle-pager">
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="recycleBusy || recyclePage <= 1" data-testid="recycle-prev" @click="void changeRecyclePage(recyclePage - 1)">{{ recycleText('previousPage') }}</button>
          <span>{{ recycleText('pageStatus', { page: recyclePage, pages: recyclePageCount }) }}</span>
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="recycleBusy || recyclePage >= recyclePageCount" data-testid="recycle-next" @click="void changeRecyclePage(recyclePage + 1)">{{ recycleText('nextPage') }}</button>
        </div>
      </div>
    </div>

    <div
      class="user-admin__modal"
      :class="{ 'user-admin__modal--open': inviteOpen }"
      role="dialog"
      :aria-modal="inviteOpen || undefined"
      :aria-label="onboardingTitle"
      :aria-hidden="inviteOpen ? 'false' : 'true'"
    >
      <button class="user-admin__modal-backdrop" tabindex="-1" type="button" aria-label="关闭窗口" :disabled="creating" @click="closeInvite()" />
      <section ref="onboardingPanel" class="user-admin__panel user-admin__panel--create">
        <header class="onboarding-header">
          <span class="onboarding-icon" aria-hidden="true"><Message v-if="onboardingMode === 'invite'" /><UserIcon v-else /></span>
          <div>
            <h2 ref="onboardingHeading" tabindex="-1">{{ onboardingTitle }}</h2>
            <p v-if="creating" role="status">正在处理，请等待开户回执。</p>
            <p v-else-if="inviteTab === 'single'">{{ onboardingMode === 'invite' ? '填写姓名和邮箱后生成邀请链接，可在待处理邀请中重发或撤销。' : '姓名必填，邮箱、手机号和登录名至少填写一项。' }}</p>
          </div>
          <button class="onboarding-close" type="button" aria-label="关闭" title="关闭" :disabled="creating" @click="closeInvite()"><Close /></button>
        </header>
        <div v-show="onboardingMode === 'invite'" class="user-admin__tabs" role="tablist" aria-label="邀请方式">
          <button class="user-admin__tab" :class="{ 'user-admin__tab--active': inviteTab === 'single' }" type="button" :disabled="creating" @click="inviteTab = 'single'">单个邀请</button>
          <button class="user-admin__tab" :class="{ 'user-admin__tab--active': inviteTab === 'import' }" type="button" data-testid="batch-import-tab" :disabled="creating" @click="showBatchImportTab()">批量导入</button>
          <button class="user-admin__tab" :class="{ 'user-admin__tab--active': inviteTab === 'paste' }" type="button" data-testid="paste-emails-tab" :disabled="creating" @click="inviteTab = 'paste'">粘贴邮箱</button>
        </div>
        <p v-if="status && inviteOpen && statusScope === 'invite'" role="status" class="user-admin__status" :class="{ 'user-admin__status--error': statusTone === 'error' }">{{ status }}</p>
        <p v-if="inviteOpen && interruptedInviteNotice" role="status" class="user-admin__status">{{ interruptedInviteNotice }}</p>
        <div v-show="inviteTab === 'single'" class="onboarding-single">
          <div ref="onboardingScroll" class="onboarding-scroll">
            <p v-if="createdTemporaryPassword" class="user-admin__status">
              新用户临时密码：{{ createdTemporaryPassword }}
            </p>
            <div v-if="createdAttendanceOnboardingTarget" class="user-admin__preset user-admin__attendance-next" data-attendance-onboarding-next-step>
              <p v-if="createdAttendanceResult" data-testid="created-attendance-result">{{ createdAttendanceResult }}</p>
              <strong>下一步：补齐考勤配置</strong>
              <p>{{ createdAttendanceOnboardingSummary }}</p>
              <div class="user-admin__role-actions">
                <router-link
                  class="user-admin__button user-admin__button--secondary user-admin__button-link"
                  :to="buildAttendanceAdminSectionLocation('attendance-admin-groups')"
                >
                  考勤组成员
                </router-link>
                <router-link
                  class="user-admin__button user-admin__button--secondary user-admin__button-link"
                  :to="buildAttendanceAdminSectionLocation('attendance-admin-assignments')"
                >
                  班次分配
                </router-link>
                <router-link
                  class="user-admin__button user-admin__button--secondary user-admin__button-link"
                  :to="buildAttendanceAdminSectionLocation('attendance-admin-approval-flows')"
                >
                  审批流
                </router-link>
              </div>
            </div>
            <p v-if="createdOnboarding?.acceptInviteUrl" class="user-admin__hint">
              首次设置密码链接：
              <a :href="createdOnboarding.acceptInviteUrl" target="_blank" rel="noreferrer">{{ createdOnboarding.acceptInviteUrl }}</a>
            </p>
            <pre v-if="createdInviteMessage" class="user-admin__invite">{{ createdInviteMessage }}</pre>
            <div class="onboarding-layout" :inert="creating || undefined">
              <div class="onboarding-profile">
                <h3><Postcard aria-hidden="true" />基本信息</h3>
                <UserOnboardingTemplates v-if="inviteOpen" :key="templateRevision" :scope="templateScope" :snapshot="templateSnapshot" :apply-settings="applyTemplate" />
                <div class="onboarding-fields">
                  <label><span>姓名 <b aria-hidden="true">*</b></span>
                    <input v-model.trim="createForm.name" class="user-admin__search" type="text" placeholder="请输入姓名" required />
                  </label>
                  <label>员工号
                    <input v-model.trim="createForm.employeeNo" class="user-admin__search" type="text" placeholder="例如 00128" />
                  </label>
                  <label><span>邮箱 <b v-if="onboardingMode === 'invite'" aria-hidden="true">*</b></span>
                    <input v-model.trim="createForm.email" class="user-admin__search" type="email" placeholder="name@example.com" :required="onboardingMode === 'invite'" />
                  </label>
                  <label>手机号
                    <input v-model.trim="createForm.mobile" class="user-admin__search" type="tel" placeholder="请输入手机号" />
                  </label>
                  <label>登录名
                    <input v-model.trim="createForm.username" class="user-admin__search" type="text" placeholder="例如 zhang.san" aria-label="登录名（可选）" aria-describedby="onboarding-login-rule" />
                  </label>
                  <p class="user-admin__hint" id="onboarding-login-rule" data-create-user-rule="login-name">{{ createUserRuleHints.loginName }}</p>
                  <label>入职日期
                    <input v-model="createForm.hireDate" class="user-admin__search" type="date" aria-label="入职日期（可选）" @input="createForm.hireDateEdited = true" />
                  </label>
                </div>
                <h3><OfficeBuilding aria-hidden="true" />组织与考勤</h3>
                <div class="onboarding-fields">
                  <div class="user-admin__org-field" data-create-user-org-field>
                    <label>所属组织
                      <select
                        v-model="createForm.attendanceOrgId"
                        class="user-admin__select"
                        :disabled="attendanceOrgOptionsLoading"
                        aria-label="所属组织（可选）"
                        ref="inviteOrg"
                        data-create-user-org-select
                      >
                        <option value="">不单独指定组织</option>
                        <option v-if="unverifiedInviteMembership" :value="createForm.attendanceOrgId" disabled>
                          {{ orgOptionLabel(createForm.attendanceOrgId) }}
                        </option>
                        <option v-for="orgId in attendanceOrgOptions" :key="orgId" :value="orgId">
                          {{ orgOptionLabel(orgId) }}
                        </option>
                      </select>
                    </label>
                    <button
                      v-if="createForm.attendanceOrgId"
                      class="onboarding-clear"
                      type="button"
                      data-create-user-org-clear
                      @click="clearInviteOrg"
                    >
                      清除组织
                    </button>
                  </div>
                  <label>部门
                    <input v-model.trim="createForm.department" list="create-department-options" class="user-admin__search" type="text" placeholder="选择或输入部门" />
                    <datalist id="create-department-options"><option v-for="value in profileOptions.departments" :key="value" :value="value" /></datalist>
                  </label>
                  <label>岗位
                    <input v-model.trim="createForm.position" list="create-position-options" class="user-admin__search" type="text" placeholder="选择或输入岗位" />
                    <datalist id="create-position-options"><option v-for="value in profileOptions.positions" :key="value" :value="value" /></datalist>
                  </label>
                  <label>考勤组
                    <select
                      v-model="createForm.attendanceGroupId"
                      class="user-admin__select"
                      :disabled="attendanceSetupLoading || attendanceGroups.length === 0"
                      aria-label="考勤组（可选）"
                      :aria-invalid="(missingGroup && !attendanceSetupLoading) || undefined"
                    >
                      <option value="">请选择考勤组</option>
                      <option v-if="missingGroup && !attendanceSetupLoading" :value="createForm.attendanceGroupId" disabled>原考勤组不可用</option>
                      <option v-for="group in attendanceGroups" :key="group.id" :value="group.id">
                        {{ group.name }}{{ group.code ? ` · ${group.code}` : '' }}
                      </option>
                    </select>
                  </label>
                  <label>默认班次
                    <select
                      v-model="createForm.defaultShiftId"
                      class="user-admin__select"
                      :disabled="attendanceSetupLoading || attendanceShifts.length === 0"
                      aria-label="默认班次（可选）"
                      :aria-invalid="(missingShift && !attendanceSetupLoading) || undefined"
                    >
                      <option value="">请选择默认班次</option>
                      <option v-if="missingShift && !attendanceSetupLoading" :value="createForm.defaultShiftId" disabled>原班次不可用</option>
                      <option v-for="shift in attendanceShifts" :key="shift.id" :value="shift.id">
                        {{ shift.name }}{{ formatShiftOptionTime(shift) }}
                      </option>
                    </select>
                  </label>
                  <label>班次生效日期
                    <input :key="shiftStartRevision" v-model="createForm.defaultShiftStartDate" class="user-admin__search" type="date" aria-label="默认班次生效日期（可选）" :disabled="!createForm.defaultShiftId || missingShift" aria-describedby="onboarding-shift-rule" @input="createForm.shiftStartEdited = true" />
                  </label>
                </div>
                <p v-if="unverifiedAttendance && attendanceSetupLoading" class="user-admin__hint" role="status">正在核对考勤配置…</p>
                <div v-else-if="unverifiedAttendance" class="onboarding-unavailable" role="status">
                  <span>请重新选择{{ missingGroup && missingShift ? '考勤组和班次' : missingGroup ? '考勤组' : '班次' }}。</span>
                  <button type="button" @click="clearUnavailableAttendance">清除失效选项</button>
                </div>
                <p id="onboarding-shift-rule" class="user-admin__hint">班次生效日期默认为入职日期，两者都留空则采用当天（UTC）。</p>
                <p v-if="attendanceSetupLoadError" class="user-admin__hint">
                  {{ attendanceSetupLoadError }}
                  <router-link to="/attendance?tab=admin">核对考勤配置与权限</router-link>
                </p>
                <p v-if="attendanceOrgHint" class="user-admin__hint" data-create-user-org-hint>{{ attendanceOrgHint }}</p>
                <p v-if="attendanceOnboardingOrgNote" class="user-admin__hint" data-create-user-attendance-org-note>
                  {{ attendanceOnboardingOrgNote }}
                </p>
              </div>
              <div class="onboarding-access">
                <h3><Lock aria-hidden="true" />账号与权限</h3>
                <div class="onboarding-fields">
                  <label>初始密码
                    <input v-model.trim="createForm.password" class="user-admin__search" type="password" autocomplete="new-password" placeholder="留空自动生成临时密码" aria-describedby="onboarding-password-rule" />
                    <small id="onboarding-password-rule" data-create-user-rule="password">{{ createUserRuleHints.password }}首次登录需修改临时密码。</small>
                  </label>
                  <label>分配角色
                    <select v-model="createForm.roleId" class="user-admin__select" @change="clearConflictingPreset">
                      <option value="">普通成员（不额外分配角色）</option>
                      <option v-for="role in roleCatalog" :key="role.id" :value="role.id">{{ role.name }} ({{ role.id }})</option>
                    </select>
                    <small v-if="roleCatalogFailed" role="alert">加载角色失败，请刷新页面后再分配角色。</small>
                  </label>
                </div>
                <details class="user-admin__advanced">
                  <summary>高级设置</summary>
                  <label>访问预设
                    <select v-model="createForm.presetId" class="user-admin__select">
                      <option value="">不使用预设</option>
                      <option v-for="preset in accessPresets" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
                    </select>
                    <small>套用预设的角色、直接权限和推荐首页。插件仍需单独勾选。</small>
                  </label>
                  <label>账号角色（旧版字段）
                    <select v-model="createForm.role" class="user-admin__select">
                      <option v-for="value in displayRoles" :key="value" :value="value">{{ value }}</option>
                    </select>
                    <small>通常保留 user。选择 admin 会授予平台管理员权限。</small>
                  </label>
                </details>
                <div v-if="selectedPreset" class="user-admin__preset">
                  <strong>{{ selectedPreset.name }}</strong>
                  <p>{{ selectedPreset.description }}</p>
                  <small>推荐入口：{{ selectedPreset.homePath }}</small>
                  <div data-testid="preset-direct-permissions">
                    <strong>预设自带的权限</strong>
                    <p v-if="selectedPreset.permissions.length > 0">{{ selectedPreset.permissions.join('、') }}</p>
                    <p v-else>这个预设没有单独列出权限。</p>
                  </div>
                  <div data-testid="preset-inherited-permissions">
                    <strong>角色继承的权限</strong>
                    <p v-if="!createForm.roleId">未选择角色，没有角色继承的权限。</p>
                    <p v-else-if="!presetInheritedPreview.known">角色目录里没有这个角色，不能把预设自带的权限说成角色继承。</p>
                    <p v-else-if="presetInheritedPreview.codes.length === 0">这个角色没有列出继承权限。</p>
                    <p v-else>{{ presetInheritedPreview.codes.join('、') }}</p>
                  </div>
                </div>
                <fieldset v-if="namespaceAdmissionCapability === 'ready'" class="onboarding-plugins" data-testid="create-admission-namespaces">
                  <legend>插件使用权限</legend>
                  <p v-for="note in createAdmissionOffer.notes" :key="note" class="user-admin__hint" data-testid="create-admission-unknown">{{ note }}</p>
                  <p v-if="attendancePluginOfferBlocked" class="user-admin__hint" data-testid="attendance-plugin-offer-blocked">
                    没有可勾选的考勤插件。请到
                    <router-link to="/admin/roles">角色管理</router-link>
                    确认「考勤员工」包含考勤读取和考勤写入，然后重新加载本页。
                  </p>
                  <p v-else-if="createAdmissionOffer.namespaces.length === 0 && createAdmissionOffer.notes.length === 0" class="user-admin__hint">当前没有可开通的插件。</p>
                  <label v-for="namespace in createAdmissionOffer.namespaces" :key="namespace" class="user-admin__toggle">
                    <input
                      type="checkbox"
                      :checked="checkedCreateNamespaces().includes(namespace)"
                      :disabled="namespace === 'attendance' && !attendanceSetupReady"
                      @change="toggleCreateAdmission(namespace, $event)"
                    />
                    <span>
                      {{ namespace === 'attendance' && employeeAttendancePreset ? '开通员工考勤' : admissionNamespaceTitle(namespace) }}
                      <small class="user-admin__code">{{ namespace }}</small>
                      <small v-if="namespace === 'attendance' && employeeAttendancePreset">可查看本人考勤、上下班打卡和申请补卡。</small>
                      <small v-else-if="admissionNamespaceDetail(namespace)">{{ admissionNamespaceDetail(namespace) }}</small>
                    </span>
                  </label>
                </fieldset>
                <p v-else-if="namespaceAdmissionCapability === 'unavailable'" class="user-admin__hint" data-testid="namespace-admission-capability">
                  {{ EXPLICIT_ADMISSION_CREATE_UNAVAILABLE }}
                </p>
                <button
                  v-if="namespaceAdmissionCapability === 'unavailable'"
                  class="user-admin__button user-admin__button--secondary"
                  type="button"
                  data-testid="retry-access-presets"
                  @click="void loadAccessPresets()"
                >
                  重试加载
                </button>
                <label v-if="onboardingMode === 'invite'" class="user-admin__note-label">
                  <span>附言（可选）</span>
                  <textarea
                    v-model="inviteNote"
                    class="user-admin__search user-admin__note"
                    rows="3"
                    placeholder="只附在复制的邀请文案末尾，不会提交到服务器"
                    aria-label="邀请附言（可选）"
                  />
                </label>
              </div>
            </div>
          </div>
          <footer class="onboarding-footer">
            <label class="user-admin__toggle">
              <input v-model="createForm.isActive" type="checkbox" :disabled="creating" />
              <span>创建后立即启用</span>
            </label>
            <button v-if="createdInviteMessage" class="user-admin__button user-admin__button--secondary" type="button" @click="void copyInviteMessage()">
              {{ createdOnboarding?.acceptInviteUrl ? '复制邀请文案' : '复制登录说明' }}
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="creating" @click="closeInvite()">取消</button>
            <button class="user-admin__button" type="button" :disabled="busy || namespaceAdmissionCapability !== 'ready' || unverifiedInviteMembership || unverifiedAttendance" @click="void requestCreateUser()">
              {{ onboardingMode === 'invite' ? '生成邀请' : '确认创建' }}
            </button>
          </footer>
        </div>
      <div v-if="inviteOpen && inviteTab !== 'single' && batchTemporaryPasswords.length" class="user-admin__preset" data-testid="batch-temporary-passwords">
        <strong>临时密码只显示这一次</strong>
        <p class="user-admin__hint">复制后会从页面上清除。请交给对应的人，不要留在聊天记录里。</p>
        <p v-for="item in batchTemporaryPasswords" :key="`pwd-${item.index}`">{{ item.email || '—' }}：{{ item.temporaryPassword }}</p>
        <button class="user-admin__button" type="button" data-testid="copy-batch-passwords" :disabled="copyingBatch === batchReport" @click="void copyAndClearBatchPasswords()">复制并清除</button>
      </div>
      <div v-show="inviteTab === 'import'" data-testid="batch-import-panel">
        <p class="user-admin__hint">优先使用 Excel 模板，在「填写参考」查看本系统的部门、岗位、角色、考勤组和班次。填好「用户」表后上传，先预览再创建，每次最多 100 人。CSV 的参考列也会随文件下载。</p>
        <div class="user-admin__role-actions">
          <button class="user-admin__button user-admin__button--secondary" type="button" @click="downloadImportTemplate('csv')">下载 CSV 模板</button>
          <button class="user-admin__button user-admin__button--secondary" type="button" @click="void downloadImportTemplate('xlsx')">下载 Excel 模板</button>
          <label class="user-admin__button user-admin__button--secondary user-admin__file">
            上传文件
            <input type="file" accept=".csv,.xlsx,text/csv" data-testid="batch-import-file" :disabled="creating" @change="void onImportFile($event)" />
          </label>
          <button class="user-admin__button" type="button" :disabled="bulkBusy || importPreview.every((row) => !row.ok)" ref="importSubmit" @click="void submitImport()">确认导入</button>
        </div>
        <p v-if="openIdReviewEnabled && !importIdentities.length" class="user-admin__hint">钉钉 OpenID 选填。新员工开户请留空。填写后该行只用于已有成员的身份复核。</p>
        <DingTalkOpenIdReview v-if="openIdReviewEnabled && importIdentities.length" :key="importInputGeneration" :rows="importIdentities" />
        <p v-if="importPreview.length" class="user-admin__hint">可导入 {{ importPreview.filter((row) => row.ok).length }} 行，有问题 {{ importPreview.filter((row) => !row.ok).length }} 行。</p>
        <div v-if="importPreview.length" class="user-admin__table">
          <div class="user-admin__preview-row user-admin__preview-row--head"><span>邮箱</span><span>姓名</span><span>角色</span><span>结果</span></div>
          <div v-for="row in importPreview" :key="row.index" class="user-admin__preview-row">
            <span>{{ row.email || '—' }}</span>
            <span>{{ row.name || '—' }}</span>
            <span>{{ row.roleId || 'user' }}</span>
            <span>{{ row.message }}</span>
          </div>
        </div>
        <div v-if="batchReport && batchReportFromInvite" class="user-admin__preset" data-testid="batch-import-report">
          <strong>导入结果：{{ importCounts(batchReport) }}</strong>
          <p v-for="item in batchReport.results" :key="`${item.index}-${item.email}`">{{ item.email || '—' }}：{{ batchResultMessage(item) }}</p>
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="batchReport.failureCount === 0" @click="downloadFailedRows()">下载失败行</button>
        </div>
      </div>
      <div v-show="inviteTab === 'paste'" data-testid="paste-emails-panel">
        <p class="user-admin__hint">把多个邮箱粘贴在这里，用逗号、分号或换行分开。他们会使用同一个角色。</p>
        <textarea v-model="pasteEmails" class="user-admin__search user-admin__note" rows="5" aria-label="粘贴多个邮箱" placeholder="a@example.com, b@example.com" />
        <select v-model="pasteRoleId" class="user-admin__select" aria-label="粘贴邀请角色">
          <option value="">不指定角色（普通成员）</option>
          <option v-for="role in roleCatalog" :key="role.id" :value="role.id">{{ role.name }} ({{ role.id }})</option>
        </select>
        <div class="user-admin__role-actions">
          <button class="user-admin__button" type="button" :disabled="bulkBusy || pastedEmailList.length === 0" ref="pasteSubmit" @click="void submitPastedEmails()">邀请这些邮箱</button>
        </div>
        <p v-if="pastedEmailList.length" class="user-admin__hint">将邀请 {{ pastedEmailList.length }} 个邮箱。</p>
      </div>
      <div v-if="batchCreatePreview" ref="batchPreviewPanel" v-show="inviteTab === batchCreatePreview.source" class="user-admin__confirm" role="dialog" tabindex="0" aria-label="确认批量创建" data-testid="batch-create-preview">
        <strong>确认创建这些账号</strong>
        <p class="user-admin__hint" data-testid="batch-create-effects">不写入直接权限。直接权限：无。插件使用默认都不开通。</p>
        <p v-if="batchCreateHoldsPlatformAdmin" class="user-admin__hint" data-testid="batch-create-platform-admin">
          {{ PLATFORM_ADMIN_AUTHORITY_NOTE }}
        </p>
        <p v-for="(target, index) in batchCreatePreview.targets" :key="`${target.email}-${index}`" class="user-admin__hint" data-testid="batch-create-target">
          {{ target.email || '—' }}<template v-if="target.name">（{{ target.name }}）</template>：角色 {{ target.roleName }}<template v-if="target.roleId">（{{ target.roleId }}）</template>。
          <template v-if="target.orgId">所属组织 {{ orgOptionLabel(target.orgId) }}。</template>
          角色继承权限：<template v-if="target.permissionsKnown && target.permissionCodes.length">{{ target.permissionCodes.join('、') }}</template><template v-else-if="target.permissionsKnown">无</template><template v-else>角色目录没有这份角色，不能把缺失列表当作没有继承权限。</template>
        </p>
        <div class="user-admin__role-actions">
          <button class="user-admin__button" type="button" data-testid="batch-create-confirm" :disabled="batchCreateConfirmDisabled" @click="void submitBatchCreatePreview()">确认创建</button>
          <button class="user-admin__button user-admin__button--secondary" type="button" data-testid="batch-create-cancel" @click="cancelBatchCreatePreview()">取消</button>
        </div>
      </div>
      </section>
    </div>

    <div v-show="surface === 'members'" :inert="inviteOpen || undefined">
    <div class="user-admin__layout">
      <aside class="user-admin__panel">
        <div class="user-admin__toolbar">
          <input
            v-model.trim="search"
            class="user-admin__search"
            type="search"
            placeholder="搜索邮箱、登录名、手机号、姓名、员工号、部门或用户 ID"
            aria-label="搜索成员"
            @keyup.enter="void loadUsers()"
          />
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loading" @click="void loadUsers()">
            {{ loading ? '加载中...' : '查询' }}
          </button>
          <select v-model="roleFilter" class="user-admin__select" aria-label="角色筛选">
            <option value="">全部角色</option>
            <option v-for="role in roleFilterOptions" :key="role" :value="role">{{ role }}</option>
          </select>
          <select v-model="accountStatusFilter" class="user-admin__select" aria-label="账号状态">
            <option value="">全部状态</option>
            <option value="active">启用</option>
            <option value="inactive">停用</option>
          </select>
        </div>
        <MemberAdmissionListFilter
          v-model:namespace="admissionFilterNamespace"
          v-model:status="admissionFilterStatus"
          :namespaces="namespaceOptions"
        />
        <div class="user-admin__filters" role="group" aria-label="成员治理筛选">
          <button
            v-for="option in userFilterOptions"
            :key="option.value"
            class="user-admin__filter"
            :class="{ 'user-admin__filter--active': userListFilter === option.value }"
            type="button"
            @click="userListFilter = option.value"
          >
            {{ option.label }}
          </button>
        </div>
        <button
          class="user-admin__mobile-counts"
          type="button"
          :aria-expanded="showMobileCounts"
          aria-controls="member-counts"
          @click="showMobileCounts = !showMobileCounts"
        >
          成员统计 · 共 {{ governanceSummary.total }} 人
        </button>
        <div id="member-counts" class="user-admin__summary">
          <span class="user-admin__metric">
            <strong>{{ governanceSummary.total }}</strong>
            <small>总用户</small>
          </span>
          <span class="user-admin__metric">
            <strong>{{ governanceSummary.accountEnabled }}</strong>
            <small>账号启用</small>
          </span>
          <span class="user-admin__metric">
            <strong>{{ governanceSummary.dingtalkEnabled }}</strong>
            <small>钉钉启用</small>
          </span>
          <span class="user-admin__metric">
            <strong>{{ governanceSummary.directoryLinked }}</strong>
            <small>目录已链接</small>
          </span>
          <router-link class="user-admin__metric user-admin__metric-link" :to="buildMissingOpenIdUserManagementLocation()">
            <strong>{{ governanceSummary.dingtalkOpenIdMissing }}</strong>
            <small>缺 OpenID</small>
          </router-link>
          <router-link class="user-admin__metric user-admin__metric-link" :to="buildRecentDingTalkGovernanceAuditLocation()">
            <strong>{{ governanceSummary.dingtalkOpenIdGoverned }}</strong>
            <small>已收口</small>
          </router-link>
          <router-link class="user-admin__metric user-admin__metric-link" :to="buildDingTalkGovernanceAuditLocation()">
            <strong>{{ governanceSummary.dingtalkOpenIdPending }}</strong>
            <small>待收口</small>
          </router-link>
        </div>
        <details class="user-admin__governance">
        <summary>治理工具</summary>
        <div class="user-admin__section-head user-admin__section-head--workbench">
          <div>
            <h3>治理工作台</h3>
            <p class="user-admin__hint">把筛查、目录修复和审计复盘入口放到同一个工作台，便于值班和日常收口。</p>
          </div>
          <div class="user-admin__role-actions">
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="exportGovernanceDailySummary()">
              导出治理日报摘要
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="exportGovernanceLiveValidationChecklist()">
              导出联调检查单
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="exportGovernanceValidationResultTemplate()">
              导出联调结果模板
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="exportGovernanceExecutionPackageIndex()">
              导出联调执行包索引
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="exportGovernanceFullValidationPackage()">
              导出完整联调包
            </button>
          </div>
        </div>
        <div class="user-admin__workbench">
          <router-link
            v-for="card in governanceWorkbenchCards"
            :key="card.title"
            class="user-admin__workbench-card"
            :to="card.to"
          >
            <span class="user-admin__workbench-kicker">{{ card.kicker }}</span>
            <strong>{{ card.title }}</strong>
            <small>{{ card.description }}</small>
            <span class="user-admin__workbench-note">{{ card.note }}</span>
          </router-link>
        </div>
        </details>
        <div v-if="visibleUsers.length > 0" class="user-admin__bulkbar" :class="{ 'user-admin__bulkbar--idle': selectedUserIds.length === 0 }">
          <div>
            <strong>批量操作</strong>
            <p class="user-admin__hint">
              已选择 {{ selectedUserIds.length }} / {{ userTotal }} 个当前筛选结果。
            </p>
            <p v-if="screeningUsersMissingOpenId.length > 0" class="user-admin__hint">
              当前筛选结果中有 {{ screeningUsersMissingOpenId.length }} 个缺 OpenID 用户，可直接导出治理清单。
            </p>
            <p v-if="screeningUsersMissingOpenIdWithGrant.length > 0" class="user-admin__hint">
              其中 {{ screeningUsersMissingOpenIdWithGrant.length }} 个仍开通钉钉扫码，可直接批量关闭以降低误用风险。
            </p>
          </div>
          <div class="user-admin__bulk-group">
            <select
              v-model="selectedNamespace"
              class="user-admin__select user-admin__select--namespace"
              aria-label="插件命名空间"
            >
              <option value="">选择插件命名空间</option>
              <option v-for="namespace in namespaceOptions" :key="namespace" :value="namespace">
                {{ namespace }}
              </option>
            </select>
            <p class="user-admin__hint">
              命名空间优先来自当前成员准入，再合并角色目录可推导的插件范围。
            </p>
          </div>
          <div class="user-admin__role-actions">
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loading || bulkBusy || visibleUsers.length === 0" @click="void selectVisibleUsers()">
              选择当前筛选结果
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loading || bulkBusy || selectedUserIds.length === 0" @click="void clearSelectedUsers()">
              清空选择
            </button>
            <button class="user-admin__button" type="button" :disabled="loading || bulkBusy || selectedUserIds.length === 0 || !selectedNamespace" @click="requestBulkNamespaceEnable()">
              批量开通插件使用
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loading || bulkBusy || selectedUserIds.length === 0 || !selectedNamespace" @click="void bulkUpdateNamespaceAdmissions(false)">
              批量关闭插件使用
            </button>
            <button class="user-admin__button" type="button" :disabled="loading || bulkBusy || selectedUserIds.length === 0" @click="void bulkUpdateDingTalkGrants(true)">
              批量开通钉钉扫码
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loading || bulkBusy || selectedUserIds.length === 0" @click="void bulkUpdateDingTalkGrants(false)">
              批量关闭钉钉扫码
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="screeningUsersMissingOpenIdWithGrant.length === 0" @click="void bulkDisableMissingOpenIdDingTalkGrants()">
              批量关闭缺 OpenID 钉钉扫码
            </button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="screeningUsersMissingOpenId.length === 0" @click="exportMissingOpenIdCsv()">
              导出缺 OpenID 清单
            </button>
            <router-link class="user-admin__button user-admin__button--secondary" :to="buildDingTalkGovernanceAuditLocation()">
              查看钉钉治理审计
            </router-link>
            <select v-model="bulkRoleId" class="user-admin__select" aria-label="批量角色" :disabled="selectedUserIds.length === 0">
              <option value="">修改角色</option>
              <option v-for="role in roleCatalog" :key="role.id" :value="role.id">{{ role.name }}</option>
            </select>
            <button class="user-admin__button" type="button" :disabled="bulkBusy || selectedUserIds.length === 0 || !bulkRoleId" @click="openBulkConfirm('role')">应用角色</button>
            <input v-model.trim="bulkDepartment" class="user-admin__search" type="text" placeholder="修改部门" aria-label="批量部门" :disabled="selectedUserIds.length === 0" />
            <button class="user-admin__button" type="button" :disabled="bulkBusy || selectedUserIds.length === 0 || !bulkDepartment" @click="openBulkConfirm('department')">应用部门</button>
            <button class="user-admin__button" type="button" :disabled="bulkBusy || selectedUserIds.length === 0" @click="openBulkConfirm('enable')">批量启用</button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="bulkBusy || selectedUserIds.length === 0" @click="openBulkConfirm('disable')">批量停用</button>
            <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="displayedUsers.length === 0 && userTotal === 0" @click="void exportUsersForUpdate()">导出以便修改</button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="openReimport()">导入更新</button>
          </div>
          <div v-if="bulkConfirm" class="user-admin__confirm" role="dialog" aria-label="确认批量操作" data-testid="bulk-confirm">
            <strong>{{ bulkConfirmTitle }}</strong>
            <p>将影响 {{ selectedUserIds.length }} 人：{{ selectedUserLabels }}</p>
            <p class="user-admin__hint" data-testid="bulk-independent-flow">{{ INDEPENDENT_BATCH_FLOW_MESSAGE }}</p>
            <div v-if="bulkConfirm === 'namespace' && bulkAdmissionPreview" data-testid="bulk-admission-preview">
              <p class="user-admin__hint">将开通插件使用「{{ bulkAdmissionPreview.namespace }}」。不改变这些用户的角色，也不写入直接权限。</p>
              <p v-for="target in bulkAdmissionPreview.targets" :key="target.userId" class="user-admin__hint" data-testid="bulk-admission-target">
                {{ target.label }}（{{ target.userId }}）
              </p>
            </div>
            <div v-if="bulkConfirm === 'role'" data-testid="bulk-role-preview">
              <p v-if="!roleReplacementPreview" class="user-admin__hint">正在读取所选用户的当前角色，确认前不会写入。</p>
              <template v-else>
                <p v-for="target in roleReplacementPreview.targets" :key="target.userId" class="user-admin__hint" data-testid="bulk-role-target">
                  {{ target.label }}（{{ target.userId }}）：角色改为 {{ target.nextRoleId }}。
                  权限码：{{ target.permissionsKnown ? (target.permissionCodes.join('、') || '角色目录里没有权限码') : '角色目录不完整，不能编造权限码' }}。
                  {{ target.admissionEffect }}
                </p>
              </template>
              <label v-if="roleReplacementPreview?.requiresTypedPhrase" class="user-admin__hint">
                请输入「{{ PLATFORM_ADMIN_REMOVAL_PHRASE }}」以确认取消平台管理员
                <input data-testid="bulk-admin-removal-phrase" type="text" :value="roleReplacementPreview.phrase" @input="onRoleReplacementPhrase" />
              </label>
            </div>
            <div class="user-admin__role-actions">
              <button v-if="bulkConfirm === 'namespace'" class="user-admin__button" type="button" data-testid="bulk-confirm-submit" :disabled="bulkNamespaceConfirmDisabled" @click="void submitBulkNamespaceEnable()">确认</button>
              <button v-else-if="bulkConfirm !== 'role'" class="user-admin__button" type="button" data-testid="bulk-confirm-submit" @click="void submitBulkConfirm()">确认</button>
              <button v-else class="user-admin__button" type="button" data-testid="bulk-confirm-submit" :disabled="roleReplacementConfirmDisabled" @click="void submitRoleReplacement()">确认</button>
              <button class="user-admin__button user-admin__button--secondary" type="button" @click="cancelBulkConfirm()">取消</button>
            </div>
          </div>
          <details class="user-admin__danger">
            <summary>{{ recycleText('dangerSummary') }}</summary>
            <p class="user-admin__hint">{{ recycleText('dangerHint') }}</p>
            <p v-if="selectedUserIds.length">将列出：{{ selectedUserLabels }}</p>
            <input v-model.trim="hardDeletePhrase" class="user-admin__search" type="text" :aria-label="recycleText('dangerPhrase')" :placeholder="recycleText('dangerPhrase')" data-testid="recycle-move-phrase" />
            <button class="user-admin__button user-admin__button--secondary" type="button" data-testid="recycle-move-submit" :disabled="bulkBusy || selectedUserIds.length === 0 || hardDeletePhrase !== recycleText('dangerPhraseExact')" @click="void submitHardDelete()">{{ recycleText('dangerButton') }}</button>
          </details>
        </div>
        <div v-if="reimportOpen" class="user-admin__confirm" role="dialog" aria-label="导入更新" data-testid="reimport-dialog">
          <strong>导入更新</strong>
          <p class="user-admin__hint">按用户 ID 或邮箱匹配。先看差异，再写入。部门是文本字段；考勤组不在这里改。</p>
          <p class="user-admin__hint" data-testid="reimport-independent-flow">{{ INDEPENDENT_BATCH_FLOW_MESSAGE }}</p>
          <input type="file" accept=".csv,.xlsx,text/csv" data-testid="reimport-file" @change="void onReimportFile($event)" />
          <p v-if="openIdReviewEnabled && !updateIdentities.length" class="user-admin__hint">填写钉钉 OpenID 的行只复核登录身份，不更新资料和角色。空白保留当前绑定。</p>
          <DingTalkOpenIdReview v-if="openIdReviewEnabled && updateIdentities.length" :key="reimportInputGeneration" :rows="updateIdentities" />
          <div v-for="row in reimportPreview" :key="row.index" class="user-admin__hint">
            {{ row.email || row.userId }}：{{ row.message }}<template v-if="row.changes.length">（{{ row.changes.map((change) => `${change.field} ${change.before || '空'} → ${change.after || '空'}`).join('；') }}）</template>
          </div>
          <div v-if="roleReplacementPreview?.source === 'reimport'" data-testid="reimport-role-preview">
            <p v-for="target in roleReplacementPreview.targets" :key="`${target.userId}-${target.nextRoleId}`" class="user-admin__hint" data-testid="reimport-role-target">
              {{ target.label }}（{{ target.userId }}）：角色改为 {{ target.nextRoleId }}。
              权限码：{{ target.permissionsKnown ? (target.permissionCodes.join('、') || '角色目录里没有权限码') : '角色目录不完整，不能编造权限码' }}。
              {{ target.admissionEffect }}
            </p>
            <label v-if="roleReplacementPreview.requiresTypedPhrase" class="user-admin__hint">
              请输入「{{ PLATFORM_ADMIN_REMOVAL_PHRASE }}」以确认取消平台管理员
              <input data-testid="bulk-admin-removal-phrase" type="text" :value="roleReplacementPreview.phrase" @input="onRoleReplacementPhrase" />
            </label>
            <button class="user-admin__button" type="button" data-testid="reimport-role-confirm" :disabled="roleReplacementConfirmDisabled" @click="void submitRoleReplacement()">确认写入角色</button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="cancelRoleReplacement()">取消这次角色更新</button>
          </div>
          <p v-if="reimportReceipt" class="user-admin__hint" data-testid="reimport-receipt">{{ reimportReceipt.text }}</p>
          <div class="user-admin__role-actions">
            <button class="user-admin__button" type="button" :disabled="bulkBusy || reimportPreview.length === 0" @click="void submitReimport(true)">预览差异</button>
            <button class="user-admin__button" type="button" :disabled="bulkBusy || !reimportReady || roleReplacementPreview?.source === 'reimport'" @click="void requestReimportWrite()">确认更新</button>
            <button class="user-admin__button user-admin__button--secondary" type="button" @click="closeReimport()">取消</button>
          </div>
        </div>
        <div v-if="loading && users.length === 0" class="user-admin__empty">正在加载成员…</div>
        <div v-else-if="displayedUsers.length === 0" class="user-admin__empty">暂无用户数据</div>
        <div v-else class="user-admin__table" role="table" aria-label="成员列表">
          <div class="user-admin__table-head" role="row">
            <span role="columnheader" />
            <button type="button" role="columnheader" @click="toggleSort('name')">
              成员{{ sortMark('name') }}
            </button>
            <button type="button" role="columnheader" @click="toggleSort('role')">
              角色{{ sortMark('role') }}
            </button>
            <button type="button" role="columnheader" @click="toggleSort('status')">
              状态{{ sortMark('status') }}
            </button>
            <button type="button" role="columnheader" @click="toggleSort('lastLogin')">
              最近登录{{ sortMark('lastLogin') }}
            </button>
            <span role="columnheader" />
          </div>
        <article
          v-for="user in pagedUsers"
          :key="user.id"
          class="user-admin__user"
          :class="{ 'user-admin__user--active': selectedUserId === user.id }"
          role="row"
        >
          <label class="user-admin__user-select">
            <input
              :checked="selectedUserIdSet.has(user.id)"
              :disabled="loading && admissionFilterStatus !== ''"
              type="checkbox"
              :aria-label="`选择 ${user.name || formatManagedUserLabel(user)}`"
              @change="void handleUserSelectionChange(user.id, $event)"
            />
            <span>选择</span>
          </label>
          <button class="user-admin__user-body" type="button" @click="void openUserDetail(user.id, $event)">
            <span class="user-admin__identity">
              <span class="user-admin__avatar" aria-hidden="true">{{ userInitials(user) }}</span>
              <span class="user-admin__identity-text">
                <strong>{{ user.name || formatManagedUserLabel(user) }}</strong>
                <span>{{ formatManagedUserIdentifier(user) }}</span>
              </span>
            </span>
            <span class="user-admin__meta">
              {{ user.roleIds?.length ? user.roleIds.map(roleIdTitle).join('、') : user.role }}
              <small v-if="user.enabledAdmissionNamespaces" class="user-admin__hint" data-testid="member-list-admission-summary">
                插件准入：{{ user.enabledAdmissionNamespaces.join('、') || '未开通' }}
              </small>
              <small v-if="user.lastAdmissionChangedAt" class="user-admin__hint">
                准入更新：{{ formatDate(user.lastAdmissionChangedAt) }}
              </small>
            </span>
            <span class="user-admin__row-badges">
              <span class="user-admin__row-badge" :class="{ 'user-admin__row-badge--success': user.is_active, 'user-admin__row-badge--danger': !user.is_active }">
                {{ user.is_active ? '账号启用' : '账号停用' }}
              </span>
              <span class="user-admin__row-badge" :class="{ 'user-admin__row-badge--success': user.dingtalkLoginEnabled !== false, 'user-admin__row-badge--danger': user.dingtalkLoginEnabled === false }">
                {{ user.dingtalkLoginEnabled === false ? '钉钉停用' : '钉钉启用' }}
              </span>
              <span class="user-admin__row-badge" :class="{ 'user-admin__row-badge--success': user.directoryLinked === true, 'user-admin__row-badge--danger': user.directoryLinked !== true }">
                {{ user.directoryLinked === true ? '目录已链接' : '目录未链接' }}
              </span>
              <span v-if="user.dingtalkOpenIdMissing" class="user-admin__row-badge user-admin__row-badge--danger">
                缺 OpenID
              </span>
              <span v-if="user.platformAdminEnabled" class="user-admin__row-badge user-admin__row-badge--accent">
                平台管理员
              </span>
              <span v-if="user.attendanceAdminEnabled" class="user-admin__row-badge user-admin__row-badge--accent">
                考勤管理员
              </span>
              <span v-if="(user.businessRoleCount || 0) > 0" class="user-admin__row-badge user-admin__row-badge--muted">
                业务角色 {{ user.businessRoleCount }}
              </span>
            </span>
            <span class="user-admin__meta">{{ formatLastLogin(user.last_login_at) }}</span>
          </button>
          <div class="user-admin__row-menu">
            <button
              type="button"
              :aria-expanded="rowMenuUserId === user.id"
              aria-haspopup="menu"
              @click="toggleRowMenu(user.id)"
            >
              操作
            </button>
            <div v-show="rowMenuUserId === user.id" class="user-admin__row-menu-panel" role="menu">
              <button type="button" role="menuitem" @click="void openUserDetail(user.id, $event)">编辑</button>
            </div>
          </div>
          <p v-if="user.dingtalkOpenIdMissing" class="user-admin__hint">
            {{ readMissingOpenIdGovernanceHint(user) }}
          </p>
        </article>
        </div>
        <div v-if="userTotal > pageSize" class="user-admin__pager">
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="page <= 1 || loading" @click="page -= 1">上一页</button>
          <span>第 {{ page }} / {{ pageCount }} 页 · 共 {{ userTotal }} 人</span>
          <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="page >= pageCount || loading" @click="page += 1">下一页</button>
        </div>
      </aside>

      <button
        v-show="detailOpen"
        class="user-admin__drawer-backdrop"
        type="button"
        aria-label="关闭用户详情"
        @click="closeUserDetail()"
      />
      <section ref="memberPanel" class="user-admin__panel user-admin__panel--detail" :class="{ 'user-admin__panel--detail-open': detailOpen }">
        <template v-if="access">
          <header class="user-admin__detail-header">
            <div class="user-admin__detail-head">
              <span class="user-admin__avatar" aria-hidden="true">{{ userInitials(access.user) }}</span>
              <div class="user-admin__detail-identity">
                <h2 data-testid="selected-user-heading" :title="access.user.name || formatManagedUserLabel(access.user)">
                  {{ access.user.name || formatManagedUserLabel(access.user) }}
                </h2>
                <p :title="formatManagedUserIdentifier(access.user)">{{ formatManagedUserIdentifier(access.user) }}</p>
              </div>
              <span class="user-admin__member-status" :class="{ 'user-admin__member-status--off': !access.user.is_active }">
                {{ access.user.is_active ? '已启用' : '已停用' }}
              </span>
              <button class="user-admin__detail-close" type="button" aria-label="关闭成员详情" title="关闭" @click="closeUserDetail()">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </div>
            <MemberDetailNav v-if="detailOpen" />
          </header>
          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <h3 data-member-section tabindex="-1">基础资料</h3>
              <div class="user-admin__badges">
                <span class="user-admin__badge" :class="{ 'user-admin__badge--admin': access.isAdmin }">
                  {{ access.isAdmin ? '管理员' : '普通用户' }}
                </span>
                <span v-if="access.user.role !== (access.isAdmin ? 'admin' : 'user')" class="user-admin__badge">{{ access.user.role }}</span>
              </div>
            </div>
            <p v-if="access.user.mobile" class="user-admin__hint">手机号：{{ access.user.mobile }}</p>
            <p v-if="profileSummaryFields.length" class="user-admin__hint user-admin__profile-summary">
              <span v-for="field in profileSummaryFields" :key="field">{{ field }}</span>
            </p>
            <UserHomeOrgLine :user-id="access.user.id" />
            <p class="user-admin__hint">姓名和手机号用于目录推荐绑定与钉钉匹配。</p>
            <fieldset class="user-admin__create-grid" aria-label="基础资料" :disabled="userProfileSavePending" :aria-busy="userProfileSavePending" @input="profileFeedback = null">
              <label>
                姓名
                <input
                  v-model.trim="profileDraftName"
                  class="user-admin__search"
                  type="text"
                  placeholder="姓名"
                />
              </label>
              <label>
                手机号
                <input
                  v-model.trim="profileDraftMobile"
                  class="user-admin__search"
                  type="text"
                  placeholder="手机号，可留空"
                />
              </label>
              <label>
                员工号
                <input
                  v-model.trim="profileDraftEmployeeNo"
                  class="user-admin__search"
                  type="text"
                  placeholder="员工号，可留空"
                />
              </label>
              <label>
                部门
                <input
                  v-model.trim="profileDraftDepartment"
                  class="user-admin__search"
                  type="text"
                  placeholder="部门，可留空"
                />
              </label>
              <label>
                岗位
                <input
                  v-model.trim="profileDraftPosition"
                  class="user-admin__search"
                  type="text"
                  placeholder="岗位，可留空"
                />
              </label>
              <label>
                入职日期
                <input
                  :key="access.user.id"
                  ref="profileHireDateInput"
                  v-model="profileDraftHireDate"
                  class="user-admin__search"
                  type="date"
                  aria-label="入职日期，可留空"
                />
              </label>
            </fieldset>
            <div class="user-admin__role-actions">
              <button class="user-admin__button" type="button" :disabled="busy || userProfileSavePending || !hasProfileDraftChanges" @click="void saveUserProfile()">
                {{ userProfileSavePending ? '保存中…' : '保存资料' }}
              </button>
              <span
                v-if="profileFeedback?.message"
                data-testid="profile-save-feedback"
                class="user-admin__row-badge"
                :class="profileFeedback.saved ? 'user-admin__row-badge--success' : 'user-admin__row-badge--danger'"
                :role="profileFeedback.saved ? 'status' : 'alert'"
              >{{ profileFeedback.message }}</span>
            </div>
          </div>

          <div class="user-admin__section">
            <h3 data-member-section tabindex="-1">角色</h3>
            <details class="user-admin__access-help">
              <summary data-testid="effective-access-title">生效权限</summary>
              <p class="user-admin__hint" data-testid="member-authorization-outline">角色决定成员身份。插件准入和角色共同决定插件使用。权限来源记录角色继承和直接授予，不是最终业务访问结论。管理范围规定委派管理员能分配哪些成员和角色。</p>
              <p class="user-admin__hint" data-testid="effective-access-note">业务对象范围仍由服务端控制，本页不能修改这些范围。</p>
            </details>
            <div class="user-admin__chips">
              <span v-for="role in access.roles" :key="role" class="user-admin__chip" data-testid="assigned-role">
                {{ roleIdTitle(role) }} · {{ roleAssignmentLabel(role) }}
              </span>
              <span v-if="access.roles.length === 0" class="user-admin__empty">未分配角色</span>
            </div>
          </div>

          <div class="user-admin__section">
            <h3>角色分配</h3>
            <div class="user-admin__role-actions">
              <select v-model="selectedRoleId" class="user-admin__select" data-testid="user-role-select" aria-label="选择要分配或撤销的角色">
                <option value="">请选择角色</option>
                <option v-for="role in roleCatalog" :key="role.id" :value="role.id">
                  {{ roleTitleFromCatalog(role) }} ({{ role.id }})
                </option>
              </select>
              <button class="user-admin__button" type="button" data-testid="assign-role-button" :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || !selectedRoleId" @click="void assignRole()">
                分配角色
              </button>
              <button class="user-admin__button user-admin__button--secondary" type="button" data-testid="unassign-role-button" :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || !selectedRoleId" @click="void unassignRole()">
                撤销角色
              </button>
            </div>
            <div v-if="roleAssignAdmissionOffer.known && roleAssignAdmissionOffer.namespaces.length > 0" data-testid="role-assign-admissions">
              <p class="user-admin__hint">可选插件使用来自这个角色报告的范围，默认都不开通。勾选后和角色一起提交。</p>
              <label v-for="namespace in roleAssignAdmissionOffer.namespaces" :key="namespace" class="user-admin__hint">
                <input
                  data-testid="role-assign-admission"
                  type="checkbox"
                  :checked="roleAssignAdmissionNamespaces.includes(namespace)"
                  :disabled="authorizationPanelHeld || authorizationBusy"
                  @change="toggleRoleAssignAdmission(namespace, $event)"
                />
                {{ namespace }}
              </label>
            </div>
            <p v-else-if="selectedRoleId && !roleAssignAdmissionOffer.known" class="user-admin__hint" data-testid="role-assign-admissions-unknown">
              所选角色没有报告可开通的插件范围。未列出的范围不会开通。
            </p>
            <p data-testid="selected-role-membership" class="user-admin__hint">{{ selectedRoleMembership.text }}</p>
            <p
              v-if="roleActionFeedback"
              data-testid="role-action-feedback"
              class="user-admin__status"
              :class="{ 'user-admin__status--error': roleActionFeedback.tone === 'error' }"
              aria-live="polite"
            >
              {{ roleActionFeedback.message }}
            </p>
          </div>

          <div class="user-admin__section">
            <h3>角色目录</h3>
            <div class="user-admin__role-list">
              <article v-for="role in roleCatalog" :key="role.id" class="user-admin__role-card">
                <strong>{{ roleTitleFromCatalog(role) }}</strong>
                <span class="user-admin__code">{{ role.id }}</span>
                <small>成员数：{{ role.memberCount }}</small>
                <p class="user-admin__code">{{ role.permissions.join(', ') || '无权限映射' }}</p>
              </article>
            </div>
          </div>

          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <h3>权限来源</h3>
              <router-link class="user-admin__link" data-testid="member-permission-source-link" :to="permissionSourceLocation">
                查看权限来源与例外
              </router-link>
            </div>
            <p v-if="access.permissions.length" class="user-admin__hint">权限代码来自角色继承或直接授予。当前快照不是最终业务访问结论。</p>
            <div class="user-admin__chips">
              <span v-for="permission in access.permissions" :key="permission" class="user-admin__chip user-admin__chip--permission">
                <template v-if="permissionCodeTitle(permission) !== permission">{{ permissionCodeTitle(permission) }} </template>
                <span class="user-admin__code">{{ permission }}</span>
              </span>
              <span v-if="access.permissions.length === 0" class="user-admin__empty">当前快照未列出权限代码。这不是最终业务访问结论。</span>
            </div>
          </div>

          <div class="user-admin__section" :class="{ 'user-admin__section--profile': localMemberProfileAdmission }">
            <div class="user-admin__section-head">
              <h3 data-member-section tabindex="-1">成员准入</h3>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingAdmission || profileSaving || !access" @click="void loadMemberAdmission(access.user.id)">
                {{ loadingAdmission ? '刷新中...' : '刷新准入状态' }}
              </button>
            </div>
            <p class="user-admin__hint">平台管理员可启用账号和钉钉登录。业务系统角色决定可用的插件范围。</p>
            <div v-if="memberAdmissionLoadFailure" class="user-admin__block-error" data-testid="member-admission-load-failure">
              <p>成员准入信息暂时无法加载，请刷新页面后重试。</p>
              <small v-if="memberAdmissionLoadFailure.correlationId">排查编号：{{ memberAdmissionLoadFailure.correlationId }}</small>
            </div>
            <div v-if="memberAdmission" class="user-admin__chips user-admin__admission-status">
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': memberAdmission.accountEnabled, 'user-admin__chip--danger': !memberAdmission.accountEnabled }">
                {{ memberAdmission.accountEnabled ? '平台账号已启用' : '平台账号未启用' }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': memberAdmission.dingtalk.grant.enabled, 'user-admin__chip--danger': !memberAdmission.dingtalk.grant.enabled }">
                {{ memberAdmission.dingtalk.grant.enabled ? '已开通钉钉登录' : '未开通钉钉登录' }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': memberAdmission.directoryMemberships.length > 0 }">
                {{ memberDirectorySummary }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': memberAdmission.businessRoleIds.length > 0 }">
                {{ memberAdmission.businessRoleIds.length > 0 ? `业务系统角色 ${memberAdmission.businessRoleIds.length}` : '未分配业务系统角色' }}
              </span>
            </div>
            <!-- Active organization rows mirror the login tenant claim. An older backend without the field
                 renders nothing, and a disabled account is already explained by its chip above. -->
            <div v-if="memberAdmissionOrganizations" class="user-admin__org-context" data-testid="member-admission-organizations">
              <div class="user-admin__chips">
                <strong class="user-admin__org-label">所属组织</strong>
                <span
                  v-for="org in memberAdmissionOrganizations.active"
                  :key="org.orgId"
                  class="user-admin__chip user-admin__org-chip"
                  :class="{ 'user-admin__chip--success': memberAdmissionOrganizations.hasTenantContext }"
                  data-testid="member-admission-org-chip"
                >
                  {{ org.orgId }}
                </span>
              </div>
              <p v-if="savedProfileDepartment" class="user-admin__profile-receipt" role="status">
                <strong>已补建本地目录档案</strong>
                <span>本次主部门为{{ savedProfileDepartment }}</span>
              </p>
              <LocalMemberProfile
                v-if="localMemberProfileAdmission"
                :admission="localMemberProfileAdmission"
                :open="detailOpen"
                :session-current="localProfileSessionCurrent"
                :assert-session="checkInviteRequest(inviteSession)"
                :selected-user-id="selectedUserId"
                :target-name="access.user.name || formatManagedUserLabel(access.user)"
                @saving="setProfileSaving"
                @completed="void completeLocalMemberProfile($event)"
              />
              <template v-if="memberAdmissionOrganizations.active.length === 0">
                <p class="user-admin__warning" data-testid="member-admission-org-none">
                  未归属任何组织：该账号无法使用云课堂等按组织隔离的应用；请用目录管理或新建账号时的「所属组织」补齐
                </p>
                <!-- Slice C: one-click 加入默认组织 via the local-directory-account route. Shown only when the
                     backend positively says the user has no membership row at all and no applied deprovision
                     (an older backend without those two booleans keeps it hidden) and the admission on screen
                     belongs to the selected user; a disabled account never reaches this block (see
                     memberAdmissionOrganizations). -->
                <div v-if="canJoinDefaultOrg" class="user-admin__chips">
                  <button
                    class="user-admin__button"
                    type="button"
                    data-testid="join-default-org-button"
                    :disabled="joiningDefaultOrg"
                    @click="openJoinDefaultOrgConfirm"
                  >
                    {{ joiningDefaultOrg ? '加入中...' : '加入默认组织' }}
                  </button>
                </div>
                <div
                  v-if="canJoinDefaultOrg && joinDefaultOrgConfirmUserId !== null && joinDefaultOrgConfirmUserId === memberAdmission?.userId"
                  class="user-admin__confirm"
                  role="dialog"
                  aria-label="确认加入默认组织"
                  data-testid="join-default-org-confirm"
                >
                  <strong>确认将该账号加入默认组织？</strong>
                  <ol>
                    <li>会为该账号创建一条本地目录账号与链接（目录管理里可见）；</li>
                    <li>加入组织后该用户进入考勤全员名册（自动缺勤 / 年假累计 / 考勤报表 / 汇总会计入）；</li>
                    <li>用户需重新登录或刷新后，云课堂等按组织隔离的应用才可用。</li>
                  </ol>
                  <p data-testid="join-default-org-confirm-undo">此操作不能在本页撤销；撤销需运维调用目录接口归档该本地目录账号（界面暂无），归档后也不能再经本按钮加入。</p>
                  <div class="user-admin__chips">
                    <button class="user-admin__button" type="button" data-testid="join-default-org-confirm-submit" @click="void confirmJoinDefaultOrg()">
                      确认加入
                    </button>
                    <button class="user-admin__button user-admin__button--secondary" type="button" data-testid="join-default-org-confirm-cancel" @click="closeJoinDefaultOrgConfirm">
                      取消
                    </button>
                  </div>
                </div>
              </template>
              <p v-else-if="memberAdmissionOrganizations.active.length >= 2" class="user-admin__warning" data-testid="member-admission-org-multiple">
                属于多个组织：登录后需在页面顶部选择组织
              </p>
            </div>
            <div v-if="memberAdmission?.directoryMemberships.length" class="user-admin__role-list">
              <article v-for="membership in memberAdmission.directoryMemberships" :key="membership.directoryAccountId" class="user-admin__role-card">
                <strong>{{ isLocalMemberProfileMembership(membership) ? `本地目录档案 · ${membership.name}` : `${membership.integrationName} · ${membership.name}` }}</strong>
                <span v-if="isLocalMemberProfileMembership(membership)">仅用于通讯录主部门和号码规则</span>
                <span v-else>{{ membership.provider }} · {{ membership.linkStatus }} · {{ membership.matchStrategy || 'manual' }}</span>
                <details v-if="isLocalMemberProfileMembership(membership)" class="user-admin__access-help">
                  <summary>查看用户编号</summary>
                  <small>{{ membership.externalUserId }}</small>
                </details>
                <small v-else>{{ membership.email || membership.mobile || membership.externalUserId }}</small>
                <p v-if="membership.departmentPaths.length">部门：{{ membership.departmentPaths.join(' / ') }}</p>
                <p>{{ isLocalMemberProfileMembership(membership) ? '档案状态' : '目录账号' }}：{{ membership.accountEnabled ? '启用' : '停用' }} · {{ isLocalMemberProfileMembership(membership) ? '更新于' : '同步于' }} {{ formatDate(membership.accountUpdatedAt) }}</p>
              </article>
            </div>
            <div v-if="memberAdmission?.businessRoleIds.length" class="user-admin__chips">
              <span v-for="roleId in memberAdmission.businessRoleIds" :key="roleId" class="user-admin__chip">
                {{ roleId }}
              </span>
            </div>
          </div>

          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <h3 data-member-section tabindex="-1">插件使用</h3>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingAdmission || profileSaving || !access" @click="void loadMemberAdmission(access.user.id)">
                {{ loadingAdmission ? '刷新中...' : '刷新插件准入' }}
              </button>
            </div>
            <p class="user-admin__hint">成员需要同时拥有角色和插件准入才能使用插件。管理委派不要求先开通插件使用。钉钉登录只控制扫码登录。</p>
            <div v-if="memberAdmission?.namespaceAdmissions?.length" class="user-admin__role-list">
              <article v-for="admission in memberAdmission.namespaceAdmissions || []" :key="admission.namespace" class="user-admin__role-card user-admin__role-card--namespace">
                <div class="user-admin__namespace-info">
                  <strong>{{ admissionNamespaceTitle(admission.namespace) }}</strong>
                  <small class="user-admin__code">{{ admission.namespace }}</small>
                  <small v-if="admission.updatedAt">更新于 {{ formatDate(admission.updatedAt) }}</small>
                </div>
                <div class="user-admin__chips">
                  <span class="user-admin__chip" :class="{ 'user-admin__chip--success': admission.hasRole, 'user-admin__chip--danger': !admission.hasRole }">
                    {{ admission.hasRole ? '已分配角色' : '未分配角色' }}
                  </span>
                  <span class="user-admin__chip" :class="{ 'user-admin__chip--success': admission.enabled, 'user-admin__chip--danger': !admission.enabled }">
                    {{ admission.enabled ? '插件使用已开通' : '插件使用未开通' }}
                  </span>
                  <span class="user-admin__chip" :class="{ 'user-admin__chip--success': admission.effective, 'user-admin__chip--danger': !admission.effective }">
                    {{ admission.effective ? '当前实际可用' : '当前不可用' }}
                  </span>
                </div>
                <div class="user-admin__role-actions">
                  <button class="user-admin__button" type="button" :disabled="busy || authorizationPanelHeld || admission.enabled" @click="void updateNamespaceAdmission(admission, true)">
                    开通插件使用
                  </button>
                  <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="busy || authorizationPanelHeld || !admission.enabled" @click="void updateNamespaceAdmission(admission, false)">
                    关闭插件使用
                  </button>
                </div>
              </article>
            </div>
            <div v-else-if="memberAdmissionLoadFailure" class="user-admin__block-error" data-testid="namespace-admission-load-failure">
              <p>插件使用准入信息暂时无法加载，请刷新页面后重试。</p>
            </div>
            <div v-else class="user-admin__empty">
              暂无插件使用准入信息
            </div>
          </div>

          <div class="user-admin__section" data-testid="management-scope-section">
            <div class="user-admin__section-head">
              <h3 data-member-section tabindex="-1">管理范围</h3>
              <router-link class="user-admin__link" data-testid="management-scope-link" :to="managementScopeLocation">
                查看该成员的管理范围
              </router-link>
            </div>
            <p class="user-admin__hint">平台管理员配置管理范围，委派管理员只能给允许的成员分配允许的角色。每条部门范围单独设置是否包含下级部门。同一命名空间内，部门范围与共享成员组取并集。插件使用准入不是管理委派的前提。</p>
          </div>

          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <div>
                <h3>管理员能力</h3>
                <p class="user-admin__hint">考勤管理员和平台管理员分开控制，互不隐含。平台管理员变更后建议重新登录一次。开通插件使用不是成为委派管理员的条件。</p>
              </div>
            </div>
            <div class="user-admin__chips">
              <span
                class="user-admin__chip"
                data-testid="platform-admin-chip"
                :class="{ 'user-admin__chip--success': hasPlatformAdminAccess, 'user-admin__chip--danger': !hasPlatformAdminAccess }"
              >
                {{ hasPlatformAdminAccess ? '已开通平台管理员' : '未开通平台管理员' }}
              </span>
              <span
                class="user-admin__chip"
                data-testid="attendance-admin-chip"
                :class="{ 'user-admin__chip--success': hasAttendanceAdminAccess, 'user-admin__chip--danger': !hasAttendanceAdminAccess }"
              >
                {{ hasAttendanceAdminAccess ? '已开通考勤管理员' : '未开通考勤管理员' }}
              </span>
            </div>
            <div class="user-admin__role-actions">
              <button
                class="user-admin__button"
                type="button"
                data-testid="promote-platform-admin-button"
                :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || hasPlatformAdminAccess"
                @click="void updateNamedRole('admin', true)"
              >
                提升为平台管理员
              </button>
              <button
                class="user-admin__button user-admin__button--secondary"
                type="button"
                data-testid="revoke-platform-admin-button"
                :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || !hasPlatformAdminAccess"
                @click="void updateNamedRole('admin', false)"
              >
                取消平台管理员
              </button>
              <button
                class="user-admin__button"
                type="button"
                data-testid="enable-attendance-admin-button"
                :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || hasAttendanceAdminAccess"
                @click="void updateNamedRole('attendance_admin', true)"
              >
                开通考勤管理员
              </button>
              <button
                class="user-admin__button user-admin__button--secondary"
                type="button"
                data-testid="disable-attendance-admin-button"
                :disabled="busy || authorizationPanelHeld || !roleSnapshotReady || !hasAttendanceAdminAccess"
                @click="void updateNamedRole('attendance_admin', false)"
              >
                关闭考勤管理员
              </button>
            </div>
          </div>

          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <div>
                <h3>钉钉扫码登录</h3>
                <p class="user-admin__hint">生产建议开启严格白名单，只允许已存在且已开通的用户扫码登录。</p>
              </div>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingDingTalk || !access" @click="void loadDingTalkAccess(access.user.id)">
                {{ loadingDingTalk ? '刷新中...' : '刷新钉钉状态' }}
              </button>
            </div>
            <div v-if="dingtalkAccessLoadFailure" class="user-admin__block-error" data-testid="dingtalk-access-load-failure">
              <p>钉钉扫码登录信息暂时无法加载，请刷新页面后重试。</p>
              <small v-if="dingtalkAccessLoadFailure.correlationId">排查编号：{{ dingtalkAccessLoadFailure.correlationId }}</small>
            </div>
            <div v-if="dingtalkAccess" class="user-admin__chips">
              <span class="user-admin__chip" :class="{ 'user-admin__chip--permission': dingtalkAccess.requireGrant }">
                {{ dingtalkAccess.requireGrant ? '严格白名单模式' : '宽松模式' }}
              </span>
              <span
                v-if="dingtalkAccess.server"
                class="user-admin__chip"
                :class="{ 'user-admin__chip--success': dingtalkAccess.server.available, 'user-admin__chip--danger': !dingtalkAccess.server.available }"
              >
                {{ dingtalkAccess.server.available ? '服务端已启用钉钉登录' : '服务端未启用钉钉登录' }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': dingtalkAccess.grant.enabled, 'user-admin__chip--danger': !dingtalkAccess.grant.enabled }">
                {{ dingtalkAccess.grant.enabled ? '已开通钉钉扫码' : '未开通钉钉扫码' }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': dingtalkAccess.identity.exists }">
                {{ dingtalkAccess.identity.exists ? '已绑定钉钉身份' : '未绑定钉钉身份' }}
              </span>
            </div>
            <p v-if="dingtalkAccess?.server" class="user-admin__hint">
              {{ readDingTalkServerStatus(dingtalkAccess) }}
            </p>
            <p v-if="dingtalkAccess?.server?.corpId" class="user-admin__hint">
              服务端 corpId：{{ dingtalkAccess.server.corpId }}
            </p>
            <p v-if="dingtalkAccess?.server?.allowedCorpIds?.length" class="user-admin__hint">
              允许企业：{{ dingtalkAccess.server.allowedCorpIds.join('、') }}
            </p>
            <div v-if="dingtalkAccess?.workNotification" class="user-admin__chips">
              <span
                class="user-admin__chip"
                :class="{ 'user-admin__chip--success': dingtalkAccess.workNotification.available, 'user-admin__chip--danger': !dingtalkAccess.workNotification.available }"
              >
                {{ dingtalkAccess.workNotification.available ? '工作通知已配置' : '工作通知未配置完整' }}
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': dingtalkAccess.workNotification.requirements.appKey.configured, 'user-admin__chip--danger': !dingtalkAccess.workNotification.requirements.appKey.configured }">
                App Key
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': dingtalkAccess.workNotification.requirements.appSecret.configured, 'user-admin__chip--danger': !dingtalkAccess.workNotification.requirements.appSecret.configured }">
                App Secret
              </span>
              <span class="user-admin__chip" :class="{ 'user-admin__chip--success': dingtalkAccess.workNotification.requirements.agentId.configured, 'user-admin__chip--danger': !dingtalkAccess.workNotification.requirements.agentId.configured }">
                Agent ID
              </span>
            </div>
            <p v-if="dingtalkAccess?.workNotification" class="user-admin__hint">
              {{ readDingTalkWorkNotificationStatus(dingtalkAccess) }}
            </p>
            <div v-if="dingtalkAccess" class="user-admin__create-grid">
              <div class="user-admin__hint"><strong>身份 corpId：</strong>{{ dingtalkAccess.identity.corpId || dingtalkAccess.server?.corpId || '未记录' }}</div>
              <div class="user-admin__hint"><strong>Union ID：</strong>{{ dingtalkAccess.identity.unionId || '未记录' }}</div>
              <div class="user-admin__hint"><strong>Open ID：</strong>{{ dingtalkAccess.identity.openId || '未记录' }}</div>
              <div class="user-admin__hint"><strong>最近钉钉登录：</strong>{{ formatDate(dingtalkAccess.identity.lastLoginAt) }}</div>
              <div class="user-admin__hint"><strong>最近目录同步：</strong>{{ formatDirectorySyncAt(memberAdmission) }}</div>
              <div class="user-admin__hint"><strong>钉钉身份更新时间：</strong>{{ formatDate(dingtalkAccess.identity.updatedAt) }}</div>
            </div>
            <p v-if="dingtalkAccess?.identity.lastLoginAt" class="user-admin__hint">
              最近钉钉登录：{{ formatDate(dingtalkAccess.identity.lastLoginAt) }}
            </p>
            <p v-if="shouldWarnMissingDingTalkOpenId(dingtalkAccess)" class="user-admin__warning">
              当前钉钉身份缺少 openId：暂时拿不到该成员的 openId，暂不能开通钉钉扫码。
            </p>
            <p v-if="shouldWarnMissingDingTalkOpenId(dingtalkAccess)" class="user-admin__hint">
              修复建议：确认账号已激活并已绑定钉钉身份 → 让成员用钉钉扫码登录一次（登录会补齐 openId）→ 刷新本页后再开通钉钉扫码。
            </p>
            <p v-if="dingtalkAccess?.grant.updatedAt" class="user-admin__hint">
              开通状态更新时间：{{ formatDate(dingtalkAccess.grant.updatedAt) }}
            </p>
            <div class="user-admin__role-actions">
              <router-link
                v-if="shouldWarnMissingDingTalkOpenId(dingtalkAccess) && access && readPrimaryDingTalkDirectoryMembership(memberAdmission)"
                class="user-admin__button user-admin__button--secondary"
                :to="buildDirectoryManagementLocation(access.user.id, readPrimaryDingTalkDirectoryMembership(memberAdmission)!)"
              >
                前往目录成员
              </router-link>
              <button class="user-admin__button" type="button" :disabled="busy || loadingDingTalk || dingtalkAccess?.grant.enabled === true || !canEnableDingTalkGrant(dingtalkAccess)" @click="void updateDingTalkGrant(true)">
                开通钉钉扫码
              </button>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="busy || loadingDingTalk || dingtalkAccess?.grant.enabled !== true" @click="void updateDingTalkGrant(false)">
                关闭钉钉扫码
              </button>
            </div>
          </div>

          <div class="user-admin__section user-admin__section--danger">
            <h3>账号操作</h3>
            <p class="user-admin__hint">停用、重置密码和全部下线会影响该用户的现有会话，与上方的资料、角色分开操作。</p>
            <div class="user-admin__role-actions">
              <button class="user-admin__button" type="button" :disabled="busy" @click="void toggleUserStatus()">
                {{ access.user.is_active ? '停用账号' : '启用账号' }}
              </button>
              <input
                v-model.trim="manualPassword"
                class="user-admin__search"
                type="text"
                placeholder="可选：设置临时密码"
                data-testid="admin-temporary-password"
                aria-label="临时密码"
                :aria-invalid="passwordResetInlineError ? 'true' : 'false'"
                :aria-describedby="passwordResetInlineError ? 'admin-temporary-password-rule admin-temporary-password-error' : 'admin-temporary-password-rule'"
              />
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="busy" @click="void resetPassword()">
                重置密码
              </button>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="busy" @click="void revokeSessions()">
                全部下线
              </button>
            </div>
            <p id="admin-temporary-password-rule" data-testid="admin-temporary-password-rule" class="user-admin__hint">
              {{ adminTemporaryPasswordRuleHint }}
            </p>
            <p
              v-if="passwordResetInlineError"
              id="admin-temporary-password-error"
              data-testid="admin-temporary-password-error"
              class="user-admin__status user-admin__status--error"
              role="alert"
            >
              {{ passwordResetInlineError }}
            </p>
            <p class="user-admin__hint">重置密码或停用账号会让该用户的现有会话失效。</p>
            <p v-if="temporaryPassword" class="user-admin__status" data-testid="admin-reset-temporary-password">
              临时密码：{{ temporaryPassword }}
            </p>
          </div>

          <div class="user-admin__section">
            <div class="user-admin__section-head">
              <div>
                <h3>会话</h3>
                <p class="user-admin__hint">支持按单会话踢下线，避免一刀切影响全部设备。</p>
              </div>
              <button class="user-admin__button user-admin__button--secondary" type="button" :disabled="loadingSessions" @click="void loadUserSessions(access.user.id)">
                {{ loadingSessions ? '刷新中...' : '刷新会话' }}
              </button>
            </div>
            <div v-if="userSessions.length === 0" class="user-admin__empty">暂无活动会话</div>
            <div v-else class="user-admin__role-list">
              <article v-for="session in userSessions" :key="session.id" class="user-admin__role-card">
                <strong>{{ session.id }}</strong>
                <small>签发：{{ formatDate(session.issuedAt) }}</small>
                <small>过期：{{ formatDate(session.expiresAt) }}</small>
                <small>最近活跃：{{ formatDate(session.lastSeenAt) }}</small>
                <small v-if="session.ipAddress">IP：{{ session.ipAddress }}</small>
                <small v-if="session.userAgent">UA：{{ session.userAgent }}</small>
                <small v-if="session.revokedAt">已撤销：{{ formatDate(session.revokedAt) }}</small>
                <button
                  v-if="!session.revokedAt"
                  class="user-admin__button user-admin__button--secondary"
                  type="button"
                  :disabled="busy || loadingSessions"
                  @click="void revokeSingleSession(session.id)"
                >
                  踢下线
                </button>
              </article>
            </div>
          </div>

        </template>

        <div v-else-if="selectedUserId" class="user-admin__section">
          <div class="user-admin__section-head">
            <p v-if="waitingForCurrentProfile" class="user-admin__hint" role="status">正在等待资料保存完成…</p>
            <h3 v-else>成员详情</h3>
            <button class="user-admin__button user-admin__button--secondary user-admin__detail-close" type="button" @click="closeUserDetail()">关闭</button>
          </div>
          <div v-if="!waitingForCurrentProfile" class="user-admin__empty" data-testid="user-access-unread">
            <span v-if="detailReadState === 'loading'" role="status">正在加载成员详情…</span>
            <div v-else-if="detailReadState === 'failed'" class="user-admin__actions">
              <span role="alert">成员详情加载失败，请重试。</span>
              <button type="button" class="user-admin__button" @click="selectUser(selectedUserId)">重新加载</button>
            </div>
            <span v-else>该用户的访问快照未读，不能把上一名用户的角色或空列表当作当前状态。</span>
          </div>
        </div>
        <div v-else class="user-admin__empty">
          请选择一个用户查看访问详情
        </div>
      </section>
    </div>
    </div>
    <AdminAuthorizationConfirmDialog
      v-if="authorizationDraft"
      :draft="authorizationDraft"
      :phrase="authorizationPhrase"
      :busy="authorizationBusy"
      :phase="dialogPhase"
      :impact="dialogImpact"
      :outcome-text="authorizationOutcomeText"
      :allow-read-again="!authorizationDetached"
      @update:phrase="authorizationPhrase = $event"
      @confirm="void confirmAuthorization()"
      @cancel="cancelAuthorization()"
      @close="closeAuthorizationPanel()"
      @read-again="void rereadAuthorization()"
    />
  </section>
</template>

<script setup lang="ts">
import { useProfileWrites } from '../composables/useProfileWrites'
import MemberAdmissionListFilter from '../components/MemberAdmissionListFilter.vue'
import MemberDetailNav from '../components/admin/MemberDetailNav.vue'
import LocalMemberProfile from '../components/admin/LocalMemberProfile.vue'
import UserHomeOrgLine from '../components/UserHomeOrgLine.vue'
import {
  buildImportTemplateCsv, normalizeImportRows, buildImportSheet,
  buildUpdateExportCsv,
  describeImportLimitExceeded,
  describeReimportReceipt,
  parseCsv,
  parsePastedEmails,
  previewUpdateRows,
  validateImportRows,
  type ImportPreviewRow,
  type ReimportReceipt,
  type UpdatePreviewRow,
} from './adminUserBatch'
import { copyText } from '../utils/clipboard'
import { importOnboardingRows } from './importOnboardingRows'
import DingTalkOpenIdReview from './DingTalkOpenIdReview.vue'
import { checkOpenIdSheet, OpenIdImportError, splitOpenIdRows, type OpenIdRow } from './openIdImport'
import { Close, Lock, Message, OfficeBuilding, Postcard, User as UserIcon } from '@element-plus/icons-vue'
import UserOnboardingTemplates from './UserOnboardingTemplates.vue'
import { readOnboardingSettings, type OnboardingSettings } from './userOnboardingSettings'
import { useOnboardingFocus } from './useOnboardingFocus'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useAuth } from '../composables/useAuth'
import { onAuthSessionSwitch, parseJwtPayload, readAuthSessionSignature, readStoredToken } from '../composables/authPrincipal'
import { useAdminAuthorizationOperation } from '../composables/useAdminAuthorizationOperation'
import { useLocale } from '../composables/useLocale'
import { useOrgOptionLabel } from '../composables/useOrgOptionLabel'
import { userRecycleLabel, type UserRecycleLabelKey } from './userRecycleLabels'
import { sanitizeCsvCell, sanitizeCsvRow } from '../utils/csvFormulaCell'
import { useFeatureFlags } from '../stores/featureFlags'
import { adminAccessRefusalMessage } from '../utils/adminAccessRefusal'
import { apiFetch, authHeaders } from '../utils/api'
import { subscribeToLocationChanges } from '../utils/browserLocation'
import { describeCreateUserError, getCreateUserRuleHints } from '../utils/createUserValidationCopy'
import {
  accessReadStillCurrent,
  nextAccessReadGeneration,
  selectedRoleMembershipHint,
  userAccessSnapshotMatches,
} from './adminUserRoleAction'
import AdminAuthorizationConfirmDialog from './AdminAuthorizationConfirmDialog.vue'
import {
  AUTHORIZATION_FORBIDDEN_MESSAGE,
  AUTHORIZATION_MEMBER_CHANGED_MESSAGE,
  AUTHORIZATION_NOT_CHECKED_MESSAGE,
  AUTHORIZATION_PENDING_MESSAGE,
  AUTHORIZATION_PRINCIPAL_CHANGED_MESSAGE,
  AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE,
  INDEPENDENT_BATCH_FLOW_MESSAGE,
  LAST_PLATFORM_ADMIN_MESSAGE,
  PLATFORM_ADMIN_AUTHORITY_NOTE,
  PLATFORM_ADMIN_REMOVAL_PHRASE,
  ROLE_VERSION_MISMATCH_MESSAGE,
  AUTHORIZATION_FOREIGN_RECEIPT_MESSAGE,
  adminAuthorizationStillCurrent,
  admissionChangesForRevoke,
  authorizationLiveReadAgrees,
  memberPageCanVerifyAction,
  describeAdmissionChange,
  describeAuthorizationPreviewFailure,
  describeVerifiedAuthorization,
  authorizationPreviewFailureIsCatalogChange,
  namespacesImpliedByGrant,
  presentAdmissionNamespace,
  buildAdmissionDisableAuthorization,
  buildAdmissionEnableAuthorization,
  buildCreateUserAuthorization,
  buildRecoveredAuthorizationDraft,
  buildRoleMembershipAuthorization,
  catalogPermissionCodesForRoles,
  readAdmissionNamespaceFact,
  readExplicitNamespaceAdmissionCapability,
} from './AdminAuthorizationConfirm'
import type { AdminAuthorizationDraft, ReadableAuthorizationImpact } from './AdminAuthorizationConfirm'
import type { AdminAuthorizationOperationPhase } from '../composables/useAdminAuthorizationOperation'
import type {
  AdminAuthorizationRequest,
  AdminAuthorizationTransportRequest,
  AdminAuthorizationTransportResponse,
} from '../utils/adminAuthorizationOperation'
import { presentPermission, presentRoleTitle } from './builtinCatalogPresentation'
import {
  ADMIN_TEMPORARY_PASSWORD_RULE_HINT,
  ADMIN_TEMPORARY_PASSWORD_TOO_SHORT,
  classifyManualTemporaryPassword,
  describeAdminResetPasswordInlineError,
} from './adminTemporaryPasswordFeedback'

type ManagedUser = {
  id: string
  email: string | null
  username?: string | null
  name: string | null
  mobile?: string | null
  employeeNo?: string | null
  department?: string | null
  position?: string | null
  hireDate?: string | null
  role: string
  roleIds?: string[]
  is_active: boolean
  is_admin: boolean
  last_login_at: string | null
  created_at: string
  platformAdminEnabled?: boolean
  attendanceAdminEnabled?: boolean
  dingtalkLoginEnabled?: boolean
  dingtalkGrantUpdatedAt?: string | null
  dingtalkGrantUpdatedBy?: string | null
  directoryLinked?: boolean
  dingtalkIdentityExists?: boolean
  dingtalkHasUnionId?: boolean
  dingtalkHasOpenId?: boolean
  dingtalkOpenIdMissing?: boolean
  dingtalkCorpId?: string | null
  lastDirectorySyncAt?: string | null
  businessRoleCount?: number
  enabledAdmissionNamespaces?: string[]
  lastAdmissionChangedAt?: string | null
}

type RoleCatalogItem = {
  id: string
  name: string
  permissions: string[]
  memberCount: number
  updatedAt?: string | null
  admissionNamespaces?: unknown
}

type UserAccess = {
  user: ManagedUser
  roles: string[]
  roleAssignments?: unknown
  permissions: string[]
  isAdmin: boolean
}

type DingTalkRuntimeStatus = {
  configured: boolean
  available: boolean
  corpId: string | null
  allowedCorpIds: string[]
  requireGrant: boolean
  autoLinkEmail: boolean
  autoProvision: boolean
  unavailableReason: 'missing_client_id' | 'missing_client_secret' | 'missing_redirect_uri' | 'corp_not_allowed' | null
}

type DingTalkWorkNotificationRuntimeStatus = {
  configured: boolean
  available: boolean
  unavailableReason: 'missing_app_key' | 'missing_app_secret' | 'missing_agent_id' | null
  requirements: {
    appKey: {
      configured: boolean
      selectedKey: string | null
    }
    appSecret: {
      configured: boolean
      selectedKey: string | null
    }
    agentId: {
      configured: boolean
      selectedKey: string | null
    }
    baseUrl?: {
      configured: boolean
      selectedKey: string | null
    }
  }
}

type DingTalkAccess = {
  provider: 'dingtalk'
  requireGrant: boolean
  autoLinkEmail: boolean
  autoProvision: boolean
  server?: DingTalkRuntimeStatus
  workNotification?: DingTalkWorkNotificationRuntimeStatus
  grant: {
    exists: boolean
    enabled: boolean
    grantedBy: string | null
    createdAt: string | null
    updatedAt: string | null
  }
  identity: {
    exists: boolean
    corpId: string | null
    unionId: string | null
    openId: string | null
    hasUnionId: boolean
    hasOpenId: boolean
    lastLoginAt: string | null
    createdAt: string | null
    updatedAt: string | null
  }
}

type MemberDirectoryMembership = {
  integrationId: string
  integrationName: string
  provider: string
  corpId: string | null
  directoryAccountId: string
  externalUserId: string
  name: string
  email: string | null
  mobile: string | null
  accountEnabled: boolean
  accountUpdatedAt: string
  linkStatus: string
  matchStrategy: string | null
  reviewedBy: string | null
  reviewNote: string | null
  linkUpdatedAt: string
  departmentPaths: string[]
}

type MemberAdmission = {
  userId: string
  accountEnabled: boolean
  platformAdminEnabled: boolean
  attendanceAdminEnabled: boolean
  businessRoleIds: string[]
  directoryMemberships: MemberDirectoryMembership[]
  dingtalk: DingTalkAccess
  namespaceAdmissions: NamespaceAdmission[]
  /**
   * null = render nothing: the field is absent (older backend), the server sent null (its
   * user_orgs read failed, "unknown"), or the payload is malformed.
   */
  organizations: MemberOrganizations | null
  localProfileDepartments: Array<{ id: string; name: string }> | null
}

type MemberOrganizations = {
  active: Array<{ orgId: string }>
  /** Mirrors the no-hint login rule (exactly one active row); a login carrying a stored tenant hint takes another branch. */
  hasTenantContext: boolean
  /**
   * Slice C: whether the user has ANY user_orgs row (active or not) / any applied deprovision event.
   * null = unknown (an older backend without the field, the server sent null because that read failed
   * (#6389), or a non-boolean value); unknown never shows
   * the 加入默认组织 button.
   */
  hasAnyRow: boolean | null
  deprovisionApplied: boolean | null
}

type NamespaceAdmission = {
  namespace: string
  enabled: boolean
  effective: boolean
  hasRole: boolean
  updatedAt: string | null
}

type SidePanelLoadFailure = {
  correlationId: string | null
}

type CreateUserForm = {
  name: string
  email: string
  username: string
  mobile: string
  employeeNo: string
  department: string
  position: string
  hireDate: string
  hireDateEdited: boolean
  attendanceGroupId: string
  defaultShiftId: string
  defaultShiftStartDate: string
  shiftStartEdited: boolean
  attendanceOrgId: string
  password: string
  presetId: string
  role: string
  roleId: string
  isActive: boolean
}

type AttendanceGroupOption = {
  id: string
  name: string
  code: string
  /** The org the group belongs to, as the group list reports it; '' when the payload has none. */
  orgId: string
}

type AttendanceShiftOption = {
  id: string
  name: string
  workStartTime: string
  workEndTime: string
  /** The org the shift belongs to, as the shift list reports it; '' when the payload has none. */
  orgId: string
}

type AccessPreset = {
  id: string
  name: string
  description: string
  productMode: 'platform' | 'attendance' | 'plm-workbench'
  role: string
  roleId?: string
  permissions: string[]
  homePath: string
  welcomeTitle: string
  checklist: string[]
  admissionNamespaces?: unknown
}

type OnboardingPacket = {
  presetId: string | null
  productMode: 'platform' | 'attendance' | 'plm-workbench'
  homePath: string
  loginPath: string
  loginUrl: string
  acceptInvitePath: string
  acceptInviteUrl: string
  accountLabel: string
  welcomeTitle: string
  checklist: string[]
  inviteMessage: string
}

type InviteLedgerRecord = {
  id: string
  userId: string
  email: string
  userName: string | null
  presetId: string | null
  productMode: 'platform' | 'attendance' | 'plm-workbench'
  roleId: string | null
  invitedByEmail: string | null
  invitedByName: string | null
  status: 'pending' | 'accepted' | 'revoked' | 'expired'
  acceptedAt: string | null
  inviteToken: string
  lastSentAt: string
  createdAt: string
}

type AttendanceOnboardingTarget = {
  id: string
  name: string
  employeeNo: string
  department: string
  position: string
  hireDate: string
}

type UserSessionRecord = {
  id: string
  userId: string
  issuedAt: string
  expiresAt: string
  lastSeenAt: string
  revokedAt: string | null
  revokedBy: string | null
  revokeReason: string | null
  ipAddress: string | null
  userAgent: string | null
}

type UserListFilter = 'all' | 'account-disabled' | 'dingtalk-disabled' | 'directory-unlinked' | 'dingtalk-openid-missing' | 'platform-admin'

const USER_LIST_FILTER_VALUES: UserListFilter[] = ['all', 'account-disabled', 'dingtalk-disabled', 'directory-unlinked', 'dingtalk-openid-missing', 'platform-admin']

type InitialUserNavigation = {
  userId: string
  source: string
  filter: UserListFilter
  integrationId: string
  accountId: string
  directoryFailure: string
}

const auth = useAuth()
const { hasFeature } = useFeatureFlags()
const { hasAdminAccess } = auth

const adminAllowed = hasAdminAccess()
const loading = ref(false)
const showMobileLinks = ref(false)
const showMobileCounts = ref(false)
const loadingInvites = ref(false)
const loadingSessions = ref(false)
const loadingDingTalk = ref(false)
const loadingAdmission = ref(false)
const attendanceSetupLoading = ref(false)
const attendanceSetupReady = ref(false)
const createdAttendanceResult = ref('')
const bulkBusy = ref(false)
const managementBusy = ref(false)
const activeCreate = shallowRef<InviteCreation | null>(null)
const creating = computed(() => activeCreate.value !== null)
const busy = computed(() => managementBusy.value || creating.value)
const status = ref('')
const interruptedInviteNotice = ref('')
const statusTone = ref<'info' | 'error'>('info')
const search = ref('')
const surface = ref<'members' | 'invites' | 'recycle'>('members')
const { isZh } = useLocale()
function recycleText(key: UserRecycleLabelKey, vars: Record<string, string | number> = {}): string {
  return userRecycleLabel(isZh.value, key, vars)
}
const inviteOpen = ref(false)
const onboardingMode = ref<'create' | 'invite'>('create')
const onboardingTitle = computed(() => onboardingMode.value === 'invite' ? '邀请用户' : '创建用户')
const profileOptions = ref<{ departments: string[]; positions: string[] }>({ departments: [], positions: [] })
const inviteTab = ref<'single' | 'import' | 'paste'>('single')
const inviteNote = ref('')
const pasteEmails = ref('')
const pasteRoleId = ref('')
const parsedImportRows = ref<ImportPreviewRow[]>([])
const openIdReviewEnabled = ref(false)
const reviewUnavailable = '钉钉身份复核未开启，含 OpenID 的文件未导入。请先清空该列或联系管理员。'
const importIdentities = ref<OpenIdRow[]>([])
const updateIdentities = ref<OpenIdRow[]>([])
const importInputGeneration = ref(0)
const EXPLICIT_ADMISSION_CREATE_UNAVAILABLE = '当前服务还不能按你的选择开通插件使用，已暂停创建，避免创建时自动开通。请重试加载。'
type BatchCreateTarget = {
  orgId: string
  email: string
  name: string
  roleId: string
  roleName: string
  permissionCodes: string[]
  permissionsKnown: boolean
  holdsPlatformAdmin: boolean
}
type BatchCreatePreview = {
  source: 'import' | 'paste'
  items: Array<Record<string, unknown>>
  targets: BatchCreateTarget[]
  fingerprint: string
}
const batchCreatePreview = ref<BatchCreatePreview | null>(null)
const reimportOpen = ref(false)
const reimportPreview = ref<UpdatePreviewRow[]>([])
const reimportReady = ref(false)
const reimportInputGeneration = ref(0)
const reimportReceipt = ref<ReimportReceipt | null>(null)
const bulkRoleId = ref('')
const bulkDepartment = ref('')
const bulkConfirm = ref<null | 'role' | 'department' | 'enable' | 'disable' | 'namespace'>(null)
type BulkAdmissionTarget = { userId: string; label: string }
type BulkAdmissionPreview = {
  namespace: string
  userIds: string[]
  targets: BulkAdmissionTarget[]
  fingerprint: string
}
const bulkAdmissionPreview = ref<BulkAdmissionPreview | null>(null)
type RoleReplacementTarget = {
  userId: string
  label: string
  nextRoleId: string
  permissionCodes: string[]
  permissionsKnown: boolean
  admissionEffect: string
  holdsPlatformAdmin: boolean | null
}
type RoleReplacementPreview = {
  source: 'bulk-role' | 'reimport'
  items: Array<Record<string, unknown>>
  targets: RoleReplacementTarget[]
  requiresTypedPhrase: boolean
  phrase: string
  capturedUserIds: string[]
  capturedRoleId: string
  fingerprint: string
}
const roleReplacementPreview = ref<RoleReplacementPreview | null>(null)
let rolePreviewToken = 0
let bulkRoleFreezeKey = ''
const roleReplacementConfirmDisabled = computed(() => {
  const preview = roleReplacementPreview.value
  if (!preview || bulkBusy.value) return true
  return preview.requiresTypedPhrase && preview.phrase !== PLATFORM_ADMIN_REMOVAL_PHRASE
})
const bulkNamespaceConfirmDisabled = computed(() => {
  const preview = bulkAdmissionPreview.value
  if (!preview || bulkBusy.value || bulkConfirm.value !== 'namespace') return true
  return preview.fingerprint !== bulkAdmissionLiveFingerprint()
})
const batchCreateHoldsPlatformAdmin = computed(() => batchCreatePreview.value?.targets.some((target) => target.holdsPlatformAdmin) === true)
const batchCreateConfirmDisabled = computed(() => {
  const preview = batchCreatePreview.value
  if (!preview || bulkBusy.value || namespaceAdmissionCapability.value !== 'ready') return true
  return preview.fingerprint !== batchCreateLiveFingerprint()
})
const hardDeletePhrase = ref('')
const loadingRecycle = ref(false)
const recycleBusy = ref(false)
const recycleSearch = ref('')
const purgePhrase = ref('')
const recycleRetentionDays = ref(30)
const recycleTotal = ref(0)
const recyclePage = ref(1)
const recyclePageSize = 20
const recyclePageCount = computed(() => Math.max(1, Math.ceil(recycleTotal.value / recyclePageSize)))
const recycleSelectedIds = ref<string[]>([])
type RecycleBinUser = {
  id: string
  email: string | null
  name: string | null
  department: string | null
  deletedAt: string
  deletedBy: string | null
  purgeAfter: string | null
}
const recycleUsers = ref<RecycleBinUser[]>([])
type StoredBatchReport = { successCount: number; failureCount: number; unknownCount?: number; results: Array<Record<string, unknown>>; dryRun?: boolean }
const batchReport = ref<StoredBatchReport | null>(null)
const copyingBatch = shallowRef<StoredBatchReport | null>(null)
const batchReportFromInvite = ref(false)
const batchTemporaryPasswords = computed(() => (batchReport.value?.results || []).flatMap((item) => {
  const temporaryPassword = typeof item.temporaryPassword === 'string' ? item.temporaryPassword : ''
  if (!temporaryPassword) return []
  return [{
    index: Number(item.index ?? 0),
    email: typeof item.email === 'string' ? item.email : '',
    temporaryPassword,
  }]
}))
const inviteStatusFilter = ref<'pending' | 'all'>('pending')
const detailOpen = ref(false)
const rowMenuUserId = ref('')
const roleFilter = ref('')
const admissionFilterNamespace = ref('')
const admissionFilterStatus = ref<'' | 'enabled' | 'disabled'>('')
const accountStatusFilter = ref<'' | 'active' | 'inactive'>('')
const sortKey = ref<'' | 'name' | 'role' | 'status' | 'lastLogin'>('')
const sortDir = ref<'asc' | 'desc'>('asc')
const page = ref(1)
const pageSize = 20
const userListFetchCap = 100
const userTotal = ref(0)
const serverRoleOptions = ref<string[]>([])
const serverSummary = ref<{
  total: number
  accountEnabled: number
  dingtalkEnabled: number
  directoryLinked: number
  dingtalkOpenIdMissing: number
  dingtalkOpenIdGoverned: number
  dingtalkOpenIdPending: number
} | null>(null)
const users = ref<ManagedUser[]>([])
const selectedUserIds = ref<string[]>([])
const selectedUserRecords = new Map<string, ManagedUser>()
let userListGeneration = 0
let selectionFilterVersion = 0
const userListFilter = ref<UserListFilter>(readInitialUserNavigation().filter)
const roleCatalog = ref<RoleCatalogItem[]>([])
const roleCatalogFailed = ref(false)
const accessPresets = ref<AccessPreset[]>([])
const attendanceGroups = ref<AttendanceGroupOption[]>([])
const attendanceShifts = ref<AttendanceShiftOption[]>([])
const attendanceSetupLoadError = ref('')
// W1-6 (owner ruling 2026-10-10): the create form's org selector. Options come from the EXISTING
// read endpoint GET /api/auth/session-orgs (the signed-in admin's own active memberships). The
// selector is never pre-filled -- not even with a single option -- and an empty choice sends no
// `attendanceOrgId`, so no org membership is written (in strict multi-organization mode the server then
// takes the organization of the session). The server still validates the chosen org
// against an existing org anchor (404 ATTENDANCE_ORG_NOT_FOUND otherwise).
const attendanceOrgOptions = ref<string[]>([])
const attendanceOrgOptionsLoading = ref(false)
const attendanceOrgOptionsFailed = ref(false)
const templateRevision = ref(0)
let inviteSession = captureInviteSession()
let inviteActor = inviteSession.actor
let inviteDisposed = false
// Display text only. The option value and the create payload stay the membership id.
const orgOptionLabel = useOrgOptionLabel()
const selectedNamespace = ref('')
const selectedUserId = ref('')
const retainedSelectionId = ref('')
const namespaceAdmissionCapability = ref<'unknown' | 'ready' | 'unavailable'>('unknown')
const createAdmissionNamespaces = ref<string[]>([])
const employeeAttendanceChoice = ref<boolean | null>(null)
const authorizationDraft = ref<AdminAuthorizationDraft | null>(null)
const authorizationPhrase = ref('')
const memberAuthorizationBusy = ref(false)
const authorizationBusy = computed(() => memberAuthorizationBusy.value || activeCreate.value !== null)
const authorizationPanelHeld = ref(false)
const authorizationDetached = ref(false)
const authorizationOutcomeText = ref('')
const roleAssignAdmissionNamespaces = ref<string[]>([])
const suppressRecovery = ref(false)
const foreignAuthorizationReceipt = ref(false)
const submittedRequest = ref<AdminAuthorizationRequest | null>(null)
let authorizationFaultCode = ''
let authorizationVerifyingToken: MemberToken | null = null

function definiteAuthorizationRefusal(code: string): string | null {
  if (code === 'USER_ACCESS_OUTCOME_UNKNOWN') return null
  return adminAccessRefusalMessage({ code })
}

type AuthorizationFaultBinding = {
  userId: string
  operationId: number
  code: string
}

const authorizationFaultSerial = ref(0)
const authorizationFaultBinding = ref<AuthorizationFaultBinding | null>(null)

function clearAuthorizationFaultBinding(): void {
  authorizationFaultSerial.value += 1
  authorizationFaultBinding.value = null
}

function beginAuthorizationFaultScope(): void {
  clearAuthorizationFaultBinding()
}

function dropAuthorizationFaultBinding(operationId: number, userId: string): void {
  if (operationId !== authorizationFaultSerial.value || userId !== selectedUserId.value.trim()) return
  clearAuthorizationFaultBinding()
}

function rememberAuthorizationFault(operationId: number, userId: string, code: string): void {
  if (operationId !== authorizationFaultSerial.value || userId !== selectedUserId.value.trim()) return
  if (!code) {
    authorizationFaultBinding.value = null
    return
  }
  authorizationFaultBinding.value = { userId, operationId, code }
}

function boundAuthorizationFaultCode(): string {
  const current = authorizationFaultBinding.value
  if (!current) return ''
  if (current.userId !== selectedUserId.value.trim() || current.operationId !== authorizationFaultSerial.value) return ''
  return current.code
}

function authorizationContextCurrent(operationId: number, userId: string, principalId: string): boolean {
  return operationId === authorizationFaultSerial.value
    && userId === selectedUserId.value.trim()
    && principalId === currentPrincipalId()
}

function currentPrincipalId(): string {
  const reader = auth.getCurrentUser
  if (typeof reader !== 'function') return ''
  const user = reader()
  if (!user || typeof user !== 'object') return ''
  const id = (user as { id?: unknown }).id
  return typeof id === 'string' ? id.trim() : ''
}

let authorizationPrincipalSeen = ''

async function authorizationTransport(
  request: AdminAuthorizationTransportRequest,
): Promise<AdminAuthorizationTransportResponse> {
  const token = currentMemberToken()
  const operationId = authorizationFaultSerial.value
  const userId = selectedUserId.value.trim()
  const principalId = currentPrincipalId()
  try {
    const response = await apiFetch(request.path, {
      method: request.method,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: request.signal,
    })
    const body = await readJson(response)
    // An expired reply belongs to an earlier operation and writes nothing.
    if (!memberTokenCurrent(token) || !authorizationContextCurrent(operationId, userId, principalId)) {
      return { status: response.status, body }
    }
    if (request.method === 'GET') {
      dropAuthorizationFaultBinding(operationId, userId)
    } else if (
      request.method === 'POST'
      && (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 409 || response.status >= 500)
    ) {
      authorizationFaultCode = readErrorCode(body)
      rememberAuthorizationFault(operationId, userId, authorizationFaultCode)
    }
    return { status: response.status, body }
  } catch (error) {
    if (memberTokenCurrent(token) && authorizationContextCurrent(operationId, userId, principalId)) {
      dropAuthorizationFaultBinding(operationId, userId)
    }
    throw error
  }
}

const authorizationOperation = useAdminAuthorizationOperation({
  transport: authorizationTransport,
  getPrincipalId: () => currentPrincipalId(),
  getTargetId: () => selectedUserId.value.trim(),
  verifyLive: () => verifyAuthorizationLive(),
})
authorizationPrincipalSeen = currentPrincipalId()
const userAccessReadGeneration = ref(0)
const selectedRoleId = ref('')
const roleActionFeedback = ref<{ tone: 'info' | 'error'; message: string } | null>(null)
const manualPassword = ref('')
const passwordResetInlineError = ref('')
const adminTemporaryPasswordRuleHint = ADMIN_TEMPORARY_PASSWORD_RULE_HINT
const temporaryPassword = ref('')
const createdTemporaryPassword = ref('')
const createdInviteMessage = ref('')
const missingInviteLinkMessage = '账号已创建，但未取得可用的邀请链接。请保留登录说明并检查邀请记录。'
const createdOnboarding = ref<OnboardingPacket | null>(null)
const createdAttendanceOnboardingTarget = ref<AttendanceOnboardingTarget | null>(null)
const inviteRecords = ref<InviteLedgerRecord[]>([])
const userSessions = ref<UserSessionRecord[]>([])
const access = ref<UserAccess | null>(null)
const selectedRoleMembership = computed(() => selectedRoleMembershipHint(selectedRoleId.value, access.value?.roles || []))
const permissionSourceLocation = computed(() => {
  const userId = (access.value?.user.id || selectedUserId.value).trim()
  if (!userId) return '/admin/permissions'
  return `/admin/permissions?userId=${encodeURIComponent(userId)}`
})
const managementScopeLocation = computed(() => {
  const userId = (access.value?.user.id || selectedUserId.value).trim()
  if (!userId) return '/admin/role-delegation'
  return `/admin/role-delegation?userId=${encodeURIComponent(userId)}`
})

function roleTitleFromCatalog(role: { id: string; name: string }): string {
  return presentRoleTitle(role)
}

function roleAssignmentLabel(roleId: string): string {
  const assignments = access.value?.roleAssignments
  if (!Array.isArray(assignments)) return '来源未记录'
  const records = assignments.filter((entry) => (
    entry !== null && typeof entry === 'object' && entry.roleId === roleId
  ))
  if (records.length !== 1) return '来源未记录'
  if (records[0].source === 'manual') return '手动分配'
  if (records[0].source === 'creation') return '创建时联动'
  return '来源未记录'
}

function roleIdTitle(roleId: string): string {
  const catalogRole = roleCatalog.value.find((role) => role.id === roleId)
  return presentRoleTitle({ id: roleId, name: catalogRole?.name ?? roleId })
}

function permissionCodeTitle(code: string): string {
  return presentPermission({ code }).name || code
}
function isLocalMemberProfileMembership(membership: MemberDirectoryMembership): boolean {
  return membership.provider === 'local'
    && membership.linkStatus === 'profile'
    && membership.matchStrategy === 'local_member_profile'
}
const dingtalkAccess = ref<DingTalkAccess | null>(null)
const memberAdmission = ref<MemberAdmission | null>(null)
const memberDirectorySummary = computed(() => {
  const memberships = memberAdmission.value?.directoryMemberships ?? []
  const profileCount = memberships.filter(isLocalMemberProfileMembership).length
  const linkedCount = memberships.length - profileCount
  if (linkedCount && profileCount) return `目录已链接 ${linkedCount} · 本地目录档案 ${profileCount}`
  if (profileCount) return `本地目录档案 ${profileCount}`
  return linkedCount ? `目录已链接 ${linkedCount}` : '未关联目录成员'
})
// Hidden for a disabled account: the server reads memberships with the login predicate
// (u.is_active = true), so a disabled account always reads as "no organization", which would
// send the admin to add memberships it may already have.
const memberAdmissionOrganizations = computed<MemberOrganizations | null>(() => {
  const admission = memberAdmission.value
  if (!admission || !admission.accountEnabled) return null
  return admission.organizations ?? null
})
const localMemberProfileAdmission = computed<MemberAdmission | null>(() => {
  const admission = memberAdmission.value
  const organizations = memberAdmissionOrganizations.value
  if (!admission || admission.accountEnabled !== true || !organizations || admission.userId !== selectedUserId.value) return null
  if (organizations.active.length !== 1 || organizations.active[0]?.orgId !== 'default') return null
  if (organizations.hasAnyRow !== true || organizations.deprovisionApplied !== false) return null
  if (!Array.isArray(admission.directoryMemberships) || admission.directoryMemberships.length !== 0) return null
  if (!admission.localProfileDepartments || admission.localProfileDepartments.length === 0) return null
  return admission
})
// Slice C: every condition must be positively known; the server re-checks them (409) anyway. "No active
// organization" is enforced by the template: the button lives only inside the active.length === 0 branch.
const canJoinDefaultOrg = computed<boolean>(() => {
  const organizations = memberAdmissionOrganizations.value
  if (!organizations) return false
  // The admission on screen must be the selected user's (the header and the POST both follow the selection).
  if (memberAdmission.value?.userId !== selectedUserId.value) return false
  return organizations.hasAnyRow === false
    && organizations.deprovisionApplied === false
})
// Users whose join request is in flight; only the one on screen shows 加入中....
const joiningDefaultOrgUserIds = ref<string[]>([])
const joiningDefaultOrg = computed<boolean>(() => {
  const userId = memberAdmission.value?.userId
  return typeof userId === 'string' && joiningDefaultOrgUserIds.value.includes(userId)
})
// The user the confirm panel was opened for; the panel only renders while that user's admission is shown.
const joinDefaultOrgConfirmUserId = ref<string | null>(null)
// #6163: a failed load of these two side-panel reads is shown inside its own block, with this page's
// sentence and (when the server sent one) the request's correlation id — never in the top banner and
// never with the server's error text.
const dingtalkAccessLoadFailure = ref<SidePanelLoadFailure | null>(null)
const memberAdmissionLoadFailure = ref<SidePanelLoadFailure | null>(null)
const profileDraftName = ref('')
const profileDraftMobile = ref('')
const profileDraftEmployeeNo = ref('')
const profileDraftDepartment = ref('')
const profileDraftPosition = ref('')
const profileDraftHireDate = ref('')
const profileHireDateInput = ref<HTMLInputElement | null>(null)
const appliedUserNavigationKey = ref('')
const createUserRuleHints = getCreateUserRuleHints('zh')
function defaultHireDate(): string {
  return onboardingMode.value === 'create' ? formatDateInput(new Date()) : ''
}

function emptyCreateForm(): CreateUserForm {
  return {
    name: '',
    email: '',
    username: '',
    mobile: '',
    employeeNo: '',
    department: '',
    position: '',
    hireDate: inviteOpen.value ? defaultHireDate() : '',
    hireDateEdited: false,
    attendanceGroupId: '',
    defaultShiftId: '',
    defaultShiftStartDate: '',
    shiftStartEdited: false,
    attendanceOrgId: '',
    password: '',
    presetId: '',
    role: 'user',
    roleId: '',
    isActive: true,
  }
}
const createForm = ref(emptyCreateForm())
const unverifiedInviteMembership = computed(() =>
  Boolean(createForm.value.attendanceOrgId) && !attendanceOrgOptions.value.includes(createForm.value.attendanceOrgId),
)
// A workbook can outlive the administrator's memberships. Keep explicit choices in
// sync with the same options as the form, including while a confirmation is open.
const importPreview = computed(() => parsedImportRows.value.map(row => {
  if (!row.ok) return row
  const { attendanceOrgId: orgId, attendanceGroupId, defaultShiftId } = row.onboarding ?? {}
  if (attendanceGroupId || defaultShiftId) {
    if (attendanceSetupLoading.value) return { ...row, ok: false, message: '正在核对考勤配置' }
    const group = attendanceGroups.value.find(item => item.id === attendanceGroupId)
    const shift = attendanceShifts.value.find(item => item.id === defaultShiftId)
    if ((attendanceGroupId && !group) || (defaultShiftId && !shift)
      || (group?.orgId || shift?.orgId || undefined) !== row.orgId
      || (group?.orgId && shift?.orgId && group.orgId !== shift.orgId)) {
      return { ...row, ok: false, message: '考勤组或班次已变更，请核对后重新导入' }
    }
  }
  if (!orgId) return row
  if (attendanceOrgOptionsLoading.value) return { ...row, ok: false, message: '正在核对所属组织' }
  if (attendanceOrgOptions.value.includes(orgId)) return row
  const message = attendanceOrgOptionsFailed.value
    ? '组织列表暂不可用，请重新下载模板刷新列表'
    : '所属组织不在当前可选列表中'
  return { ...row, ok: false, message }
}))
const selectedPreset = computed(() => accessPresets.value.find((preset) => preset.id === createForm.value.presetId) || null)
// An unconfigured ordinary invite can use the existing self-service preset. An explicit
// preset/role wins, and a locally broadened role must never become an automatic grant.
function selfServicePreset(form: Pick<OnboardingSettings, 'role' | 'roleId' | 'presetId'>) {
  if (form.role !== 'user' || (form.presetId && form.presetId !== 'attendance-employee')
    || (form.roleId && form.roleId !== 'attendance_employee')) return null
  const preset = accessPresets.value.find(item => item.id === 'attendance-employee')
  const role = catalogRole('attendance_employee')
  const selfPermissions = ['attendance:read', 'attendance:write']
  if (preset?.role !== 'user' || preset.roleId !== 'attendance_employee' || !role
    || !Array.isArray(role.permissions) || !Array.isArray(preset.permissions)
    || !selfPermissions.every(code => preset.permissions.includes(code))
    || ![...role.permissions, ...preset.permissions].every(code => selfPermissions.includes(code))) return null
  return preset
}
const employeeAttendancePreset = computed(() => selfServicePreset(createForm.value))
const employeeAttendanceEnabled = computed(() => attendanceSetupReady.value
  && namespaceAdmissionCapability.value === 'ready'
  && (employeeAttendanceChoice.value ?? Boolean(employeeAttendancePreset.value)))
const inviteGrantPreset = computed(() => selectedPreset.value
  ?? (employeeAttendanceEnabled.value ? employeeAttendancePreset.value : null))
const inviteGrantRoleId = computed(() => createForm.value.roleId.trim() || inviteGrantPreset.value?.roleId || '')
const createAdmissionOffer = computed(() => offeredCreateNamespaces())
const attendancePluginOfferBlocked = computed(() => {
  const preset = selectedPreset.value
  const roleId = createForm.value.roleId.trim()
  const attendanceSelection = preset?.productMode === 'attendance'
    || preset?.id.startsWith('attendance-') === true
    || roleId.startsWith('attendance_')
  return attendanceSelection && !createAdmissionOffer.value.namespaces.includes('attendance')
})
const displayRoles = computed(() => [...new Set(['user', 'admin', ...serverRoleOptions.value, ...accessPresets.value.map(item => item.role),
  ...users.value.map(item => item.role)].filter(Boolean))])

function templateScope(): string {
  const id = currentPrincipalId()
  if (!id || !inviteStillCurrent(inviteSession)) return ''
  const org = inviteSession.headers?.['x-tenant-id'] ?? ''
  return 'metasheet:user-onboarding:' + JSON.stringify([id, org])
}

function templateSnapshot(): OnboardingSettings {
  return readOnboardingSettings({ ...createForm.value, admissionNamespaces: checkedCreateNamespaces() })
}

function missingAttendanceOption(options: { id: string }[], id: string): boolean {
  return Boolean(id) && (!attendanceSetupReady.value || !options.some(item => item.id === id))
}

const missingGroup = computed(() => missingAttendanceOption(attendanceGroups.value, createForm.value.attendanceGroupId))
const missingShift = computed(() => missingAttendanceOption(attendanceShifts.value, createForm.value.defaultShiftId))
const unverifiedAttendance = computed(() => missingGroup.value || missingShift.value
  || (attendanceSetupLoading.value && createAdmissionOffer.value.namespaces.includes('attendance')
    && (employeeAttendanceChoice.value ?? Boolean(employeeAttendancePreset.value))))

function clearUnavailableAttendance(): void {
  if (attendanceSetupLoading.value) return
  if (missingGroup.value) createForm.value.attendanceGroupId = ''
  if (missingShift.value) createForm.value.defaultShiftId = ''
}

function applyTemplate(settings: OnboardingSettings): string {
  const { admissionNamespaces, ...fields } = settings
  const preset = accessPresets.value.find(item => item.id === fields.presetId) ?? null
  const offer = offeredCreateNamespaces(preset ?? selfServicePreset(fields), fields.roleId)
  if (!syncInviteSession() || (fields.presetId && !preset) || (fields.roleId && !catalogRole(fields.roleId))
    || !displayRoles.value.includes(fields.role)
    || (fields.attendanceOrgId && !attendanceOrgOptions.value.includes(fields.attendanceOrgId))
    || missingAttendanceOption(attendanceGroups.value, fields.attendanceGroupId)
    || missingAttendanceOption(attendanceShifts.value, fields.defaultShiftId)
    || namespaceAdmissionCapability.value !== 'ready'
    || (admissionNamespaces.includes('attendance') && !attendanceSetupReady.value)
    || admissionNamespaces.some(value => !offer.namespaces.includes(value))) {
    return '模板中的选项尚未加载或已失效。请检查角色、预设、插件和考勤选项后重试。'
  }
  createForm.value.presetId = fields.presetId
  Object.assign(createForm.value, fields)
  employeeAttendanceChoice.value = admissionNamespaces.includes('attendance')
  createAdmissionNamespaces.value = admissionNamespaces.filter(value => value !== 'attendance')
  return '已套用模板，请核对配置并填写个人信息。'
}
const presetInheritedPreview = computed(() => presetInheritedState())
const attendanceOrgHint = computed(() => {
  if (unverifiedInviteMembership.value) {
    if (attendanceOrgOptionsLoading.value) return '正在核对已选所属组织。'
    return '暂时无法确认已选所属组织，请重新选择或清除组织后再创建。'
  }
  const { attendanceOrgId: chosen, attendanceGroupId, defaultShiftId } = createForm.value
  // An attendance group or shift brings its organisation, whether or not this page can name it.
  if (!chosen && (attendanceGroupId || defaultShiftId)) return '所属组织：没有单独选择时，按考勤组或默认班次所属的组织。'
  const strict = hasFeature('multiOrgStrict')
  const unnamed = strict ? '不指定组织时加入当前组织。' : '不指定组织时不会写入组织归属。'
  const hint = attendanceOrgOptionsFailed.value
    ? `组织列表暂不可用；${unnamed}`
    : !attendanceOrgOptionsLoading.value && attendanceOrgOptions.value.length === 0
      ? `当前账号没有可选的组织；${unnamed}`
      : `所属组织：选择后新用户会加入该组织；${strict ? '不指定则加入当前组织。' : '不指定则不写入组织归属。'}`
  return !strict && !chosen && inviteGrantRoleId.value.startsWith('stock-prep_') ? `${hint}备料人员没有所属组织，就打不开任何备料项目。` : hint
})
// W1-6 (owner ruling 2026-10-10, "顺带显示考勤组所属组织"): when an attendance group or default shift is
// picked, the create route's existing group/shift branch (unchanged) writes the new user's org
// membership into the org that group / shift belongs to -- it looks the group / shift up inside that
// org and refuses the create otherwise. Say which org that is, from the group / shift list's own
// `orgId`. Display only: the value is never copied into `createForm.attendanceOrgId`, so nothing is
// sent that the admin did not pick. If a picked item's org is unknown, say nothing rather than guess.
const attendanceOnboardingOrgNote = computed(() => {
  const { attendanceGroupId, defaultShiftId, attendanceOrgId } = createForm.value
  if (!attendanceGroupId && !defaultShiftId) return ''
  const groupOrgId = attendanceGroupId
    ? attendanceGroups.value.find((group) => group.id === attendanceGroupId)?.orgId ?? ''
    : ''
  const shiftOrgId = defaultShiftId
    ? attendanceShifts.value.find((shift) => shift.id === defaultShiftId)?.orgId ?? ''
    : ''
  if ((attendanceGroupId && !groupOrgId) || (defaultShiftId && !shiftOrgId)) return ''
  if (groupOrgId && shiftOrgId && groupOrgId !== shiftOrgId) {
    return '所选考勤组和默认班次属于不同的组织，创建会被拒绝；请改选其中之一。'
  }
  const onboardingOrgId = groupOrgId || shiftOrgId
  const source = attendanceGroupId && defaultShiftId
    ? '所选考勤组和默认班次'
    : attendanceGroupId ? '所选考勤组' : '所选默认班次'
  if (attendanceOrgId && attendanceOrgId !== onboardingOrgId) {
    return `${source}属于组织 ${onboardingOrgId}，与上面选择的组织不一致，创建会被拒绝；请改选组织或清除组织。`
  }
  return `新用户将加入组织 ${onboardingOrgId}（${source}所属的组织）。`
})
const createdAttendanceOnboardingSummary = computed(() => {
  const target = createdAttendanceOnboardingTarget.value
  if (!target) return ''
  const details = [
    target.employeeNo ? `员工号 ${target.employeeNo}` : '',
    target.department || '',
    target.position || '',
    target.hireDate ? `入职 ${target.hireDate}` : '',
  ].filter(Boolean)
  return details.length > 0
    ? `${target.name || target.id} · ${details.join(' · ')}`
    : `${target.name || target.id}`
})
const governanceSummary = computed(() => {
  if (serverSummary.value) return serverSummary.value
  return {
    total: users.value.length,
    accountEnabled: users.value.filter((user) => user.is_active).length,
    dingtalkEnabled: users.value.filter((user) => user.dingtalkLoginEnabled !== false).length,
    directoryLinked: users.value.filter((user) => user.directoryLinked === true).length,
    dingtalkOpenIdMissing: users.value.filter((user) => user.dingtalkOpenIdMissing === true).length,
    dingtalkOpenIdGoverned: users.value.filter((user) => user.dingtalkOpenIdMissing === true && user.dingtalkLoginEnabled === false).length,
    dingtalkOpenIdPending: users.value.filter((user) => user.dingtalkOpenIdMissing === true && user.dingtalkLoginEnabled !== false).length,
  }
})
const governanceWorkbenchCards = computed(() => {
  const pendingToday = users.value.filter((user) => (
    user.dingtalkOpenIdMissing === true
    && user.dingtalkLoginEnabled !== false
  )).length
  const directoryRepairCount = users.value.filter((user) => (
    user.dingtalkOpenIdMissing === true
    && user.directoryLinked === true
  )).length
  const governedRecent = users.value.filter((user) => (
    user.dingtalkOpenIdMissing === true
    && user.dingtalkLoginEnabled === false
    && isWithinRecentDays(user.dingtalkGrantUpdatedAt, 7)
  )).length

  return [
    {
      kicker: '治理清单',
      title: '缺 OpenID 成员',
      description: '直接进入当前缺 OpenID 用户筛选，适合先做名单筛查和批量收口。',
      note: pendingToday > 0 ? `今日优先处理 ${pendingToday} 个待收口成员` : '当前没有待收口成员需要优先处理',
      to: buildMissingOpenIdUserManagementLocation(),
    },
    {
      kicker: '目录修复',
      title: '目录同步修复入口',
      description: '跳到目录同步页，继续刷新目录成员、补齐 openId 或回看目录绑定状态。',
      note: directoryRepairCount > 0 ? `${directoryRepairCount} 个成员可先回目录同步继续补齐 openId` : '当前没有需要回目录同步补齐的成员',
      to: buildDirectoryMissingOpenIdWorkbenchLocation(),
    },
    {
      kicker: '审计复盘',
      title: '最近 7 天收口审计',
      description: '查看最近 7 天钉钉扫码关闭记录，适合巡检治理结果和责任追踪。',
      note: governedRecent > 0 ? `最近 7 天已收口 ${governedRecent} 个成员，可直接复盘处理动作` : '最近 7 天暂无新的收口记录',
      to: buildRecentDingTalkGovernanceAuditLocation(),
    },
  ]
})
const visibleUsers = computed(() => {
  return users.value.filter((user) => {
    if (userListFilter.value === 'account-disabled') return !user.is_active
    if (userListFilter.value === 'dingtalk-disabled') return user.dingtalkLoginEnabled === false
    if (userListFilter.value === 'directory-unlinked') return user.directoryLinked !== true
    if (userListFilter.value === 'dingtalk-openid-missing') return user.dingtalkOpenIdMissing === true
    if (userListFilter.value === 'platform-admin') return user.platformAdminEnabled === true
    return true
  })
})
const roleFilterOptions = computed(() => {
  if (serverRoleOptions.value.length > 0) {
    return [...serverRoleOptions.value].sort((left, right) => left.localeCompare(right, 'zh'))
  }
  const roles = new Set<string>()
  for (const user of users.value) {
    if (user.role) roles.add(user.role)
  }
  return [...roles].sort((left, right) => left.localeCompare(right, 'zh'))
})
const displayedUsers = computed(() => {
  let rows = visibleUsers.value
  if (roleFilter.value) rows = rows.filter((user) => user.role === roleFilter.value)
  if (accountStatusFilter.value === 'active') rows = rows.filter((user) => user.is_active)
  if (accountStatusFilter.value === 'inactive') rows = rows.filter((user) => !user.is_active)
  if (!sortKey.value) return rows
  const direction = sortDir.value === 'asc' ? 1 : -1
  const valueOf = (user: ManagedUser): string => {
    if (sortKey.value === 'name') return user.name || formatManagedUserLabel(user)
    if (sortKey.value === 'role') return user.role || ''
    if (sortKey.value === 'status') return user.is_active ? '0' : '1'
    return user.last_login_at || ''
  }
  return [...rows].sort((left, right) => valueOf(left).localeCompare(valueOf(right), 'zh') * direction)
})
const pageCount = computed(() => Math.max(1, Math.ceil(userTotal.value / pageSize)))
const pagedUsers = computed(() => displayedUsers.value)
const pendingInviteCount = computed(() => inviteRecords.value.filter((record) => record.status === 'pending').length)
const knownRoleIds = computed(() => new Set(roleCatalog.value.map((role) => role.id)))
const pastedEmailList = computed(() => parsePastedEmails(pasteEmails.value))
const selectedUsers = computed(() => selectedUserIds.value.flatMap((userId) => {
  const cached = selectedUserRecords.get(userId)
  if (cached) return [cached]
  const visible = users.value.find((user) => user.id === userId)
  return visible ? [visible] : []
}))
const selectedUserLabels = computed(() => selectedUsers.value.map((user) => user.name || user.email || user.id).join('、'))
const bulkConfirmTitle = computed(() => {
  if (bulkConfirm.value === 'role') return `确认把所选用户的角色改为 ${bulkRoleId.value}？`
  if (bulkConfirm.value === 'department') return `确认把所选用户的部门改为 ${bulkDepartment.value}？`
  if (bulkConfirm.value === 'enable') return '确认启用所选用户？'
  if (bulkConfirm.value === 'disable') return '确认停用所选用户？停用可恢复，历史会保留。'
  if (bulkConfirm.value === 'namespace') return `确认开通插件使用：${bulkAdmissionPreview.value?.namespace || selectedNamespace.value}？`
  return ''
})
const visibleInviteRecords = computed(() => {
  if (inviteStatusFilter.value === 'all') return inviteRecords.value
  return inviteRecords.value.filter((record) => record.status === 'pending' || record.status === 'expired')
})
const screeningUsersMissingOpenId = computed(() => visibleUsers.value.filter((user) => user.dingtalkOpenIdMissing === true))
const screeningUsersMissingOpenIdWithGrant = computed(() => (
  screeningUsersMissingOpenId.value.filter((user) => user.dingtalkLoginEnabled === true)
))
const selectedUserIdSet = computed(() => new Set(selectedUserIds.value))
const userFilterOptions = [
  { value: 'all', label: '全部' },
  { value: 'account-disabled', label: '账号停用' },
  { value: 'dingtalk-disabled', label: '钉钉停用' },
  { value: 'directory-unlinked', label: '目录未链接' },
  { value: 'dingtalk-openid-missing', label: '缺 OpenID' },
  { value: 'platform-admin', label: '平台管理员' },
] as const
const roleSnapshotReady = computed(() => userAccessSnapshotMatches(access.value, selectedUserId.value))
const roleAssignAdmissionOffer = computed(() => {
  const roleId = selectedRoleId.value.trim()
  if (!roleId) return { known: true, namespaces: [] as string[] }
  const role = catalogRole(roleId)
  if (!role || !Object.prototype.hasOwnProperty.call(role, 'admissionNamespaces')) {
    return { known: false, namespaces: [] as string[] }
  }
  return readAdmissionNamespaceFact(role.admissionNamespaces)
})
const dialogPhase = computed<AdminAuthorizationOperationPhase | undefined>(() => {
  const draft = authorizationDraft.value
  if (!draft || draft.kind === 'create-user') return undefined
  if (authorizationDetached.value) return 'committed'
  const phase = authorizationOperation.phase.value
  if (
    definiteAuthorizationRefusal(boundAuthorizationFaultCode())
    && (phase === 'pending' || phase === 'unverified_no_read')
  ) return 'validation_failed'
  return phase
})
const dialogImpact = computed<ReadableAuthorizationImpact | null>(() => {
  if (!dialogPhase.value) return null
  return authorizationOperation.impact.value
})
const hasPlatformAdminAccess = computed(() => {
  if (!access.value) return false
  return access.value.roles.includes('admin') || access.value.user.role === 'admin' || access.value.user.is_admin
})
const hasAttendanceAdminAccess = computed(() => {
  if (!access.value) return false
  return access.value.roles.includes('attendance_admin') || access.value.permissions.includes('attendance:admin')
})
const hasProfileDraftChanges = computed(() => {
  if (!access.value) return false
  return profileDraftName.value !== (access.value.user.name || '')
    || profileDraftMobile.value !== (access.value.user.mobile || '')
    || profileDraftEmployeeNo.value !== (access.value.user.employeeNo || '')
    || profileDraftDepartment.value !== (access.value.user.department || '')
    || profileDraftPosition.value !== (access.value.user.position || '')
    || profileDraftHireDate.value !== (access.value.user.hireDate || '')
})

const profileSummaryFields = computed(() => {
  const user = access.value?.user
  if (!user) return []
  return [
    user.employeeNo ? `员工号：${user.employeeNo}` : '',
    user.department ? `部门：${user.department}` : '',
    user.position ? `岗位：${user.position}` : '',
    user.hireDate ? `入职：${user.hireDate}` : '',
  ].filter(Boolean)
})

function formatManagedUserIdentifier(user: ManagedUser | null | undefined): string {
  if (!user) return ''
  return user.email || user.username || user.mobile || user.id
}

function formatManagedUserLabel(user: ManagedUser | null | undefined): string {
  if (!user) return ''
  return user.name || formatManagedUserIdentifier(user)
}

function isWithinRecentDays(value: string | null | undefined, days: number): boolean {
  if (!value) return false
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return false
  const now = new Date()
  const threshold = new Date(now)
  threshold.setDate(now.getDate() - Math.max(0, days - 1))
  threshold.setHours(0, 0, 0, 0)
  return date.getTime() >= threshold.getTime()
}

function readMissingOpenIdGovernanceHint(user: ManagedUser): string {
  const parts = [`corpId ${user.dingtalkCorpId || '未记录'}`]
  if (user.lastDirectorySyncAt) {
    parts.push(`最近目录同步 ${formatDate(user.lastDirectorySyncAt)}`)
  }
  if (user.dingtalkLoginEnabled === false && user.dingtalkGrantUpdatedAt) {
    const actor = user.dingtalkGrantUpdatedBy ? ` · 处理人 ${user.dingtalkGrantUpdatedBy}` : ''
    parts.push(`最近关闭钉钉扫码 ${formatDate(user.dingtalkGrantUpdatedAt)}${actor}`)
  }
  return parts.join(' · ')
}

function escapeCsvValue(value: unknown): string {
  return sanitizeCsvCell(value)
}

function downloadText(filename: string, text: string, mimeType: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('当前环境不支持文件导出')
  }
  const body = text.startsWith('\ufeff') ? text : `\ufeff${text}`
  const blob = new Blob([body], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function exportMissingOpenIdCsv(): void {
  if (screeningUsersMissingOpenId.value.length === 0) {
    setStatus('当前筛选结果中没有缺 OpenID 用户可导出', 'error')
    return
  }

  const header = ['userId', 'name', 'account', 'role', 'dingtalkCorpId', 'directoryLinked', 'lastDirectorySyncAt']
  const rows = screeningUsersMissingOpenId.value.map((user) => ([
    user.id,
    user.name || '',
    formatManagedUserIdentifier(user),
    user.role,
    user.dingtalkCorpId || '',
    user.directoryLinked === true ? 'linked' : 'unlinked',
    user.lastDirectorySyncAt || '',
  ].map(escapeCsvValue).join(',')))
  downloadText(
    `dingtalk-missing-openid-users-${new Date().toISOString().slice(0, 10)}.csv`,
    [header.join(','), ...rows].join('\n'),
    'text/csv;charset=utf-8',
  )
  setStatus(`已导出 ${screeningUsersMissingOpenId.value.length} 个缺 OpenID 用户的治理清单`)
}

function exportGovernanceDailySummary(): void {
  const today = formatDateInput(new Date())
  const lines = [
    `# DingTalk 治理日报摘要`,
    '',
    `日期：${today}`,
    '',
    `## 核心统计`,
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    `- 目录已链接：${governanceSummary.value.directoryLinked}`,
    '',
    `## 当前建议`,
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.note}`),
    '',
    `## 工作台入口`,
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.to}`),
  ]
  downloadText(
    `dingtalk-governance-daily-summary-${today}.md`,
    lines.join('\n'),
    'text/markdown;charset=utf-8',
  )
  setStatus('已导出 DingTalk 治理日报摘要')
}

function exportGovernanceLiveValidationChecklist(): void {
  const today = formatDateInput(new Date())
  const lines = [
    '# DingTalk 治理联调检查单',
    '',
    `日期：${today}`,
    '',
    '## 当前基线',
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    '',
    '## 联调步骤',
    '- 1. 打开缺 OpenID 成员清单，确认待收口成员列表与当前预期一致。',
    `  入口：${buildMissingOpenIdUserManagementLocation()}`,
    '- 2. 随机抽取至少 1 个目录已链接但缺 openId 的成员，跳到目录同步页，刷新目录成员并确认是否补齐 openId。',
    `  入口：${buildDirectoryMissingOpenIdWorkbenchLocation()}`,
    '- 3. 对仍缺 openId 且已开通钉钉扫码的成员，执行批量关闭，确认治理统计从“待收口”转到“已收口”。',
    '- 4. 打开最近 7 天收口审计，确认最近治理动作、处理时间和处理人可追溯。',
    `  入口：${buildRecentDingTalkGovernanceAuditLocation()}`,
    '- 5. 在真实钉钉账号上验证：已修复成员可正常钉钉登录；未修复成员仍被正确阻止。',
    '- 6. 导出治理日报摘要，归档当天治理结果。',
    '',
    '## 当前建议',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.note}`),
  ]
  downloadText(
    `dingtalk-governance-live-validation-checklist-${today}.md`,
    lines.join('\n'),
    'text/markdown;charset=utf-8',
  )
  setStatus('已导出 DingTalk 联调检查单')
}

function exportGovernanceValidationResultTemplate(): void {
  const today = formatDateInput(new Date())
  const lines = [
    '# DingTalk 治理联调结果回填模板',
    '',
    `日期：${today}`,
    '',
    '## 联调环境',
    '- 环境：142 / staging / other',
    '- 执行人：',
    '- 协同人：',
    '- 执行时间：',
    '',
    '## 执行前基线',
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    '',
    '## 结果回填',
    '- [ ] 缺 OpenID 成员清单与预期一致',
    '  - 实际结果：',
    `  - 入口：${buildMissingOpenIdUserManagementLocation()}`,
    '- [ ] 成员用钉钉扫码登录一次后已补齐 openId（目录同步本身不返回 openId）/ 或确认仍缺失原因',
    '  - 实际结果：',
    `  - 入口：${buildDirectoryMissingOpenIdWorkbenchLocation()}`,
    '- [ ] 批量关闭缺 OpenID 钉钉扫码后，待收口数量正确变化',
    '  - 实际结果：',
    '- [ ] 最近 7 天收口审计可看到时间、处理人和动作',
    '  - 实际结果：',
    `  - 入口：${buildRecentDingTalkGovernanceAuditLocation()}`,
    '- [ ] 真实钉钉账号验证通过',
    '  - 已修复成员：',
    '  - 未修复成员：',
    '',
    '## 异常记录',
    '- 账号 / 现象 / 初步判断：',
    '- 日志或截图位置：',
    '',
    '## 执行后结论',
    '- 是否可继续放量：',
    '- 是否需要继续修复：',
    '- 下一步负责人：',
    '',
    '## 当前建议',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.note}`),
  ]
  downloadText(
    `dingtalk-governance-validation-result-template-${today}.md`,
    lines.join('\n'),
    'text/markdown;charset=utf-8',
  )
  setStatus('已导出 DingTalk 联调结果模板')
}

function exportGovernanceExecutionPackageIndex(): void {
  const today = formatDateInput(new Date())
  const dailySummaryFile = `dingtalk-governance-daily-summary-${today}.md`
  const checklistFile = `dingtalk-governance-live-validation-checklist-${today}.md`
  const resultTemplateFile = `dingtalk-governance-validation-result-template-${today}.md`
  const lines = [
    '# DingTalk 治理联调执行包索引',
    '',
    `日期：${today}`,
    '',
    '## 推荐执行顺序',
    '1. 导出治理日报摘要',
    `   - 文件：${dailySummaryFile}`,
    '2. 导出联调检查单',
    `   - 文件：${checklistFile}`,
    '3. 执行真实联调',
    `   - 缺 OpenID 成员入口：${buildMissingOpenIdUserManagementLocation()}`,
    `   - 目录同步修复入口：${buildDirectoryMissingOpenIdWorkbenchLocation()}`,
    `   - 最近 7 天收口审计：${buildRecentDingTalkGovernanceAuditLocation()}`,
    '4. 导出联调结果模板',
    `   - 文件：${resultTemplateFile}`,
    '5. 回填并归档结果',
    '   - 建议归档日报、检查单、结果模板和异常截图 / 日志位置。',
    '',
    '## 当前基线',
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    `- 目录已链接：${governanceSummary.value.directoryLinked}`,
    '',
    '## 导出文件清单',
    `- ${dailySummaryFile}`,
    `- ${checklistFile}`,
    `- ${resultTemplateFile}`,
    '',
    '## 工作台入口',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.to}`),
    '',
    '## 当前建议',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.note}`),
  ]
  downloadText(
    `dingtalk-governance-execution-package-index-${today}.md`,
    lines.join('\n'),
    'text/markdown;charset=utf-8',
  )
  setStatus('已导出 DingTalk 联调执行包索引')
}

function exportGovernanceFullValidationPackage(): void {
  const today = formatDateInput(new Date())
  const lines = [
    '# DingTalk 治理完整联调包',
    '',
    `日期：${today}`,
    '',
    '## 包内目录',
    '- 治理日报摘要',
    '- 联调检查单',
    '- 联调结果回填模板',
    '- 工作台入口与当前建议',
    '',
    '## 当前基线',
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    `- 目录已链接：${governanceSummary.value.directoryLinked}`,
    '',
    '## 推荐执行顺序',
    '1. 先看治理日报摘要，确认当天缺 OpenID、待收口、已收口数量。',
    '2. 按联调检查单执行缺 OpenID 清单、目录同步修复、批量关闭和审计复盘。',
    '3. 用真实钉钉账号验证已修复成员和未修复成员的登录结果。',
    '4. 在结果回填模板中记录执行结论、异常和下一步负责人。',
    '5. 归档本完整包以及必要的日志或截图位置。',
    '',
    '## 治理日报摘要',
    `- 缺 OpenID：${governanceSummary.value.dingtalkOpenIdMissing}`,
    `- 待收口：${governanceSummary.value.dingtalkOpenIdPending}`,
    `- 已收口：${governanceSummary.value.dingtalkOpenIdGoverned}`,
    `- 目录已链接：${governanceSummary.value.directoryLinked}`,
    '',
    '## 联调检查单',
    '- [ ] 缺 OpenID 成员清单与预期一致',
    `  - 入口：${buildMissingOpenIdUserManagementLocation()}`,
    '- [ ] 成员用钉钉扫码登录一次后，目录同步页刷新可见 openId 已补齐 / 或确认仍缺失原因',
    `  - 入口：${buildDirectoryMissingOpenIdWorkbenchLocation()}`,
    '- [ ] 批量关闭缺 OpenID 钉钉扫码后，待收口和已收口统计变化正确',
    '- [ ] 最近 7 天收口审计可看到动作、处理时间和处理人',
    `  - 入口：${buildRecentDingTalkGovernanceAuditLocation()}`,
    '- [ ] 真实钉钉账号验证通过',
    '  - 已修复成员：',
    '  - 未修复成员：',
    '',
    '## 联调结果回填模板',
    '- 环境：142 / staging / other',
    '- 执行人：',
    '- 协同人：',
    '- 执行时间：',
    '- 实际结果：',
    '- 异常记录：',
    '- 是否可继续放量：',
    '- 是否需要继续修复：',
    '- 下一步负责人：',
    '',
    '## 工作台入口',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.to}`),
    '',
    '## 当前建议',
    ...governanceWorkbenchCards.value.map((card) => `- ${card.title}：${card.note}`),
  ]
  downloadText(
    `dingtalk-governance-full-validation-package-${today}.md`,
    lines.join('\n'),
    'text/markdown;charset=utf-8',
  )
  setStatus('已导出 DingTalk 完整联调包')
}

function buildDingTalkGovernanceAuditLocation(): string {
  const params = new URLSearchParams({
    resourceType: 'user-auth-grant',
    action: 'revoke',
  })
  return `/admin/audit?${params.toString()}`
}

function buildMissingOpenIdUserManagementLocation(): string {
  const params = new URLSearchParams({
    filter: 'dingtalk-openid-missing',
    source: 'dingtalk-governance',
  })
  return `/admin/users?${params.toString()}`
}

function buildDirectoryMissingOpenIdWorkbenchLocation(): string {
  const params = new URLSearchParams({
    source: 'dingtalk-governance',
  })
  return `/admin/directory?${params.toString()}`
}

function formatDateInput(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function buildRecentDingTalkGovernanceAuditLocation(): string {
  const end = new Date()
  const start = new Date(end)
  start.setDate(start.getDate() - 6)
  const params = new URLSearchParams({
    resourceType: 'user-auth-grant',
    action: 'revoke',
    from: `${formatDateInput(start)}T00:00:00.000Z`,
    to: `${formatDateInput(end)}T23:59:59.999Z`,
  })
  return `/admin/audit?${params.toString()}`
}

watch(userListFilter, (nextFilter) => {
  if (userNavigation.value.filter === nextFilter) return
  const nextNavigation: InitialUserNavigation = {
    ...userNavigation.value,
    filter: nextFilter,
  }
  userNavigation.value = nextNavigation
  replaceUserNavigation(nextNavigation)
})

const namespaceOptions = computed(() => {
  const namespaces: string[] = []
  const append = (namespace: string): void => {
    const trimmed = namespace.trim()
    if (!trimmed || namespaces.includes(trimmed)) return
    namespaces.push(trimmed)
  }

  for (const admission of memberAdmission.value?.namespaceAdmissions || []) {
    append(admission.namespace)
  }

  for (const role of roleCatalog.value) {
    if (!Array.isArray(role.permissions)) continue
    for (const permission of role.permissions) {
      if (typeof permission !== 'string') continue
      const namespace = extractNamespaceFromPermission(permission)
      if (namespace) append(namespace)
    }
  }

  return namespaces
})
const userNavigation = ref(readInitialUserNavigation())
const hasDirectorySyncNavigation = computed(() => userNavigation.value.source === 'directory-sync')
const directoryReturnLocation = computed(() => buildDirectoryReturnLocation(userNavigation.value))
const directoryNavigationTargetLabel = computed(() => {
  const integrationId = userNavigation.value.integrationId.trim()
  const accountId = userNavigation.value.accountId.trim()
  if (!integrationId && !accountId) return ''
  return `目标集成：${integrationId || '未指定'} · 目标成员：${accountId || '未指定'}`
})
const directoryNavigationNotice = computed(() => {
  if (!hasDirectorySyncNavigation.value) return ''
  const failureMessage = readDirectoryFailureMessage(userNavigation.value.directoryFailure)
  if (failureMessage) {
    return `从目录同步返回用户管理，但定位未完成：${failureMessage}。请确认目录集成或成员是否仍存在。`
  }
  return '已从目录同步返回用户管理，可继续查看用户授权、钉钉身份和 openId 治理状态。'
})

const statusScope = ref<'page' | 'member' | 'invite' | 'identity'>('page')
let statusMemberId = ''
let memberAccessReadFailed = false
let busyToken: MemberToken | null = null

type MemberToken = { userId: string; generation: number }

const detailRead = shallowRef<{ token: MemberToken; state: 'loading' | 'failed' } | null>(null)
const detailReadState = computed(() => detailRead.value && memberTokenCurrent(detailRead.value.token) ? detailRead.value.state : null)
const profileWrites = useProfileWrites()
const waitingForProfile = shallowRef<MemberToken | null>(null)
const waitingForCurrentProfile = computed(() => waitingForProfile.value !== null && memberTokenCurrent(waitingForProfile.value))
const profileFeedback = shallowRef<{ token: MemberToken; message?: string; saved?: boolean } | null>(null)
watch([detailOpen, userAccessReadGeneration], () => { profileFeedback.value = null }, { flush: 'sync' })
const profileSaveToken = shallowRef<MemberToken | null>(null)
const userProfileSavePending = computed(() => profileSaveToken.value !== null && memberTokenCurrent(profileSaveToken.value))

function currentMemberToken(): MemberToken {
  return { userId: selectedUserId.value, generation: userAccessReadGeneration.value }
}

function memberTokenCurrent(token: MemberToken): boolean {
  return token.userId.length > 0 && accessReadStillCurrent(
    token.generation,
    userAccessReadGeneration.value,
    token.userId,
    selectedUserId.value,
  )
}

function claimMemberBusy(token: MemberToken): void {
  busyToken = token
  managementBusy.value = true
}

function releaseMemberBusy(token: MemberToken): void {
  if (!busyToken || busyToken.generation !== token.generation || busyToken.userId !== token.userId) return
  managementBusy.value = false
  busyToken = null
}

let openIdFileError: 'invite' | 'reimport' | null = null
let reimportStatusOwned = false
let inviteFeedbackOwned = false
let singleInviteEmailStatusOwned = false

function setStatus(message: string, tone: 'info' | 'error' = 'info'): void {
  openIdFileError = null
  inviteFeedbackOwned = false
  status.value = message
  statusTone.value = tone
  statusScope.value = inviteOpen.value ? 'invite' : 'page'
  statusMemberId = ''
  reimportStatusOwned = false
  singleInviteEmailStatusOwned = false
}

function setInviteFeedback(message: string, tone: 'info' | 'error' = 'info'): void {
  setStatus(message, tone)
  inviteFeedbackOwned = true
}

function setReimportStatus(message: string, tone: 'info' | 'error' = 'info'): void {
  setStatus(message, tone)
  reimportStatusOwned = true
}

function clearReimportStatus(): void {
  if (statusScope.value === 'member') {
    reimportStatusOwned = false
    return
  }
  if (!reimportStatusOwned) return
  status.value = ''
  statusTone.value = 'info'
  reimportStatusOwned = false
}

function dismissReimportOutcome(): void {
  reimportReceipt.value = null
  clearReimportStatus()
}

function setMemberStatus(token: MemberToken, message: string, tone: 'info' | 'error' = 'info', source?: 'access-read'): void {
  if (!memberTokenCurrent(token)) return
  openIdFileError = null
  reimportStatusOwned = false
  singleInviteEmailStatusOwned = false
  inviteFeedbackOwned = false
  status.value = message
  statusTone.value = tone
  statusScope.value = 'member'
  statusMemberId = token.userId
  memberAccessReadFailed = source === 'access-read'
  if (memberAccessReadFailed) detailRead.value = { token, state: 'failed' }
}

let inviteReadSerial = 0
let sessionReadSerial = 0
let dingTalkRead: AbortController | null = null
let admissionReadSerial = 0

function releaseOwnedLoading(
  flag: { value: boolean },
  ownedSerial: number,
  currentSerial: number,
  token: MemberToken | null,
): void {
  if (ownedSerial !== currentSerial) return
  if (token && !memberTokenCurrent(token)) return
  flag.value = false
}

function resetMemberLoadingFlags(): void {
  inviteReadSerial += 1
  sessionReadSerial += 1
  cancelDingTalkRead()
  admissionReadSerial += 1
  loadingInvites.value = false
  loadingSessions.value = false
  loadingAdmission.value = false
}

function assignAccessSnapshot(token: MemberToken, snapshot: UserAccess): boolean {
  if (!memberTokenCurrent(token) || !userAccessSnapshotMatches(snapshot, token.userId)) return false
  access.value = snapshot
  syncProfileDraftFromAccess()
  return true
}

function dingTalkPayloadMatches(value: unknown, userId: string): boolean {
  if (!value || typeof value !== 'object') return false
  const ownerId = (value as { userId?: unknown }).userId
  return typeof ownerId !== 'string' || ownerId === userId
}

function resetMemberScopedState(): void {
  resetMemberLoadingFlags()
  userSessions.value = []
  inviteRecords.value = []
  userAccessReadGeneration.value = nextAccessReadGeneration(userAccessReadGeneration.value)
  if (busyToken && !memberTokenCurrent(busyToken)) {
    managementBusy.value = false
    busyToken = null
  }
  if (statusScope.value === 'member' && statusMemberId !== selectedUserId.value) {
    status.value = ''
    statusTone.value = 'info'
    statusScope.value = 'page'
    statusMemberId = ''
  }
  foreignAuthorizationReceipt.value = false
  roleActionFeedback.value = null
  if (!authorizationPanelHeld.value) {
    submittedRequest.value = null
    authorizationOutcomeText.value = ''
    authorizationFaultCode = ''
  }
}

function normalizeUserListFilter(value: string | null | undefined): UserListFilter {
  const candidate = String(value || '').trim()
  return USER_LIST_FILTER_VALUES.includes(candidate as UserListFilter) ? candidate as UserListFilter : 'all'
}

function readInitialUserNavigation(): InitialUserNavigation {
  if (typeof window === 'undefined') {
    return { userId: '', source: '', filter: 'all', integrationId: '', accountId: '', directoryFailure: '' }
  }
  const params = new URL(window.location.href).searchParams
  return {
    userId: params.get('userId')?.trim() || '',
    source: params.get('source')?.trim() || '',
    filter: normalizeUserListFilter(params.get('filter')),
    integrationId: params.get('integrationId')?.trim() || '',
    accountId: params.get('accountId')?.trim() || '',
    directoryFailure: params.get('directoryFailure')?.trim() || '',
  }
}

function buildUserNavigationKey(navigation: InitialUserNavigation): string {
  return [
    navigation.userId.trim(),
    navigation.source.trim(),
    navigation.filter,
    navigation.integrationId.trim(),
    navigation.accountId.trim(),
    navigation.directoryFailure.trim(),
  ].join('|')
}

function buildUserLocation(navigation: InitialUserNavigation): string {
  if (typeof window === 'undefined') return '/admin/users'
  const url = new URL(window.location.href)
  const params = url.searchParams
  const setOrDelete = (key: string, value: string): void => {
    const trimmed = value.trim()
    if (trimmed.length > 0) params.set(key, trimmed)
    else params.delete(key)
  }
  setOrDelete('userId', navigation.userId)
  setOrDelete('source', navigation.source)
  setOrDelete('directoryFailure', navigation.directoryFailure)
  setOrDelete('integrationId', navigation.integrationId)
  setOrDelete('accountId', navigation.accountId)
  if (navigation.filter !== 'all') params.set('filter', navigation.filter)
  else params.delete('filter')
  const search = params.toString()
  return `${url.pathname}${search ? `?${search}` : ''}${url.hash}`
}

function buildDirectoryReturnLocation(navigation: InitialUserNavigation): string {
  if (navigation.source !== 'directory-sync') return ''
  const params = new URLSearchParams()
  if (navigation.integrationId.trim().length > 0) params.set('integrationId', navigation.integrationId.trim())
  if (navigation.accountId.trim().length > 0) params.set('accountId', navigation.accountId.trim())
  params.set('source', 'user-management')
  if (navigation.userId.trim().length > 0) params.set('userId', navigation.userId.trim())
  return `/admin/directory?${params.toString()}`
}

function readDirectoryFailureMessage(value: string): string {
  if (value === 'missing_integration') return '未找到目标目录集成'
  if (value === 'missing_account') return '未找到目标目录成员'
  if (value.trim().length > 0) return value.trim()
  return ''
}

function clearDirectoryNavigationContext(): void {
  const nextNavigation: InitialUserNavigation = {
    ...userNavigation.value,
    source: '',
    integrationId: '',
    accountId: '',
    directoryFailure: '',
  }
  userNavigation.value = nextNavigation
  replaceUserNavigation(nextNavigation)
  setStatus('已清除目录回跳上下文')
}

function replaceUserNavigation(navigation: InitialUserNavigation): void {
  if (typeof window === 'undefined') return
  window.history.replaceState(window.history.state, '', buildUserLocation(navigation))
}

function syncUserNavigationFromLocation(): boolean {
  const next = readInitialUserNavigation()
  const currentKey = buildUserNavigationKey(userNavigation.value)
  const nextKey = buildUserNavigationKey(next)
  userNavigation.value = next
  userListFilter.value = next.filter
  return currentKey !== nextKey
}

function syncProfileDraftFromAccess(): void {
  if (profileFeedback.value?.message) profileFeedback.value = null
  detailRead.value = null
  profileDraftName.value = access.value?.user.name || ''
  profileDraftMobile.value = access.value?.user.mobile || ''
  profileDraftEmployeeNo.value = access.value?.user.employeeNo || ''
  profileDraftDepartment.value = access.value?.user.department || ''
  profileDraftPosition.value = access.value?.user.position || ''
  profileDraftHireDate.value = access.value?.user.hireDate || ''
}

function extractNamespaceFromPermission(permission: string): string | null {
  const value = permission.trim()
  if (!value) return null
  const namespace = value.split(/[:/]/, 1)[0]?.trim()
  if (!namespace) return null
  return namespace
}

function reconcileSelectedUsers(): void {
  if (selectedUserIds.value.length === 0) return
  const loadedIds = new Set(users.value.map((user) => user.id))
  const visibleIds = new Set(visibleUsers.value.map((user) => user.id))
  selectedUserIds.value = selectedUserIds.value.filter((userId) => !loadedIds.has(userId) || visibleIds.has(userId))
}

function clearSelectedUsers(): void {
  selectedUserIds.value = []
}

function clearSelectionForCriteriaChange(): void {
  selectionFilterVersion += 1
  selectedUserIds.value = []
  selectedUserRecords.clear()
  bulkConfirm.value = null
  bulkAdmissionPreview.value = null
  cancelRoleReplacement()
  hardDeletePhrase.value = ''
}

async function selectVisibleUsers(): Promise<void> {
  const version = selectionFilterVersion
  try {
    const pageAlreadyComplete = userTotal.value > 0 && users.value.length >= userTotal.value
    const collected = pageAlreadyComplete ? displayedUsers.value : await collectFilteredUsers(version)
    if (version !== selectionFilterVersion) return
    rememberUsers(collected)
    selectedUserIds.value = collected.map((user) => user.id)
  } catch (error) {
    if (version !== selectionFilterVersion) return
    setStatus(error instanceof Error ? error.message : '加载筛选成员失败', 'error')
  }
}

function toggleUserSelection(userId: string, checked: boolean): void {
  if (checked) {
    const user = users.value.find((item) => item.id === userId)
    if (user) selectedUserRecords.set(user.id, user)
    if (!selectedUserIds.value.includes(userId)) {
      selectedUserIds.value = [...selectedUserIds.value, userId]
    }
    return
  }

  selectedUserIds.value = selectedUserIds.value.filter((selectedUserId) => selectedUserId !== userId)
}

function handleUserSelectionChange(userId: string, event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  toggleUserSelection(userId, target.checked)
}

function userInitials(user: { name?: string | null; email?: string | null; username?: string | null }): string {
  const source = (user.name || user.email || user.username || '?').trim()
  if (!source) return '?'
  const parts = source.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0]?.charAt(0) || ''}${parts[1]?.charAt(0) || ''}`.toUpperCase()
  return source.slice(0, 1).toUpperCase()
}

function formatLastLogin(value: string | null | undefined): string {
  if (!value) return '从未登录'
  return formatDate(value)
}

function sortMark(key: 'name' | 'role' | 'status' | 'lastLogin'): string {
  if (sortKey.value !== key) return ''
  return sortDir.value === 'asc' ? ' ↑' : ' ↓'
}

function toggleSort(key: 'name' | 'role' | 'status' | 'lastLogin'): void {
  page.value = 1
  if (sortKey.value !== key) {
    sortKey.value = key
    sortDir.value = 'asc'
    return
  }
  sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
}

function toggleRowMenu(userId: string): void {
  rowMenuUserId.value = rowMenuUserId.value === userId ? '' : userId
}

async function loadProfileOptions(session: InviteSession): Promise<boolean> {
  if (!inviteStillCurrent(session)) return false
  profileOptions.value = { departments: [], positions: [] }
  try {
    const response = await apiFetch('/api/admin/users/profile-options', { assertSession: checkInviteRequest(session) })
    const { data: raw } = await readJson(response)
    const data = raw as { departments?: string[]; positions?: string[] } | undefined
    if (inviteStillCurrent(session) && response.ok && Array.isArray(data?.departments) && Array.isArray(data?.positions)) {
      profileOptions.value = { departments: data.departments, positions: data.positions }
      return true
    }
  } catch { /* Keep manual entry available without reusing the previous member list. */ }
  return false
}

const shiftStartRevision = ref(0)
const onboardingScroll = ref<HTMLElement | null>(null)
const inviteOrg = ref<HTMLSelectElement | null>(null)
const importSubmit = ref<HTMLButtonElement | null>(null)
const pasteSubmit = ref<HTMLButtonElement | null>(null)
const batchPreviewPanel = ref<HTMLElement | null>(null)
const { onboardingPanel, onboardingHeading, memberPanel, rememberOpener, moveOnboardingFocus } =
  useOnboardingFocus(inviteOpen, creating, () => !!authorizationDraft.value, detailOpen, selectedUserId)
watch([inviteOpen, createdOnboarding, createdTemporaryPassword], () => {
  if (inviteOpen.value && onboardingScroll.value) onboardingScroll.value.scrollTop = 0
}, { flush: 'post' })

watch([inviteOpen, inviteTab], ([open, tab]) => {
  if (singleInviteEmailStatusOwned && statusScope.value === 'invite' && (!open || tab !== 'single')) setStatus('')
}, { flush: 'sync' })

function clearInviteOrg(): void {
  createForm.value.attendanceOrgId = ''
  const org = inviteOrg.value
  if (org && !org.disabled) org.focus()
  else onboardingHeading.value?.focus()
}

function clearOnboardingReceipt(): void {
  if (statusScope.value === 'invite') setStatus('')
  createdOnboarding.value = null
  createdTemporaryPassword.value = createdInviteMessage.value = ''
  createdAttendanceOnboardingTarget.value = null
}

// A completed invitation keeps its copyable note until dismissal or the next recipient.
watch([inviteOpen, () => createForm.value.name, () => createForm.value.email], ([open, name, email]) => {
  if (onboardingMode.value !== 'invite' || !createdAttendanceOnboardingTarget.value) return
  if (open && !name && !email) return
  inviteNote.value = ''
  if (open) clearOnboardingReceipt()
}, { flush: 'sync' })

function openInvite(mode: 'create' | 'invite', event: MouseEvent): void {
  clearOnboardingReceipt()
  onboardingMode.value = mode
  if (!createForm.value.hireDateEdited) createForm.value.hireDate = defaultHireDate()
  inviteTab.value = 'single'
  void loadProfileOptions(inviteSession)
  void loadAttendanceOnboardingOptions(inviteSession)
  inviteOpen.value = true
  const session = inviteSession
  rememberOpener(event, () => inviteStillCurrent(session))
  surface.value = 'members'
  dismissReimportOutcome()
}

function showBatchImportTab(): void {
  inviteTab.value = 'import'
  dismissReimportOutcome()
}

function closeInvite(): void {
  if (creating.value) return
  batchCreatePreview.value = null
  interruptedInviteNotice.value = ''
  if (openIdReviewEnabled.value) importInputGeneration.value++
  importIdentities.value = []
  inviteOpen.value = false
}

let detailTrigger: HTMLElement | null = null

function closeUserDetail(): void {
  const trigger = detailTrigger
  const token = currentMemberToken()
  detailTrigger = null
  detailOpen.value = false
  cancelDingTalkRead()
  rowMenuUserId.value = ''
  void nextTick(() => {
    if (!trigger?.isConnected || detailOpen.value || !memberTokenCurrent(token)) return
    const focus = document.activeElement
    if (focus === document.body || focus?.closest('.user-admin__panel--detail, .user-admin__drawer-backdrop')) {
      trigger.focus({ preventScroll: true })
    }
  })
}

async function openUserDetail(userId: string, event: MouseEvent): Promise<void> {
  const trigger = event.currentTarget as HTMLElement
  detailTrigger = trigger.closest('.user-admin__row-menu')?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ?? trigger
  detailOpen.value = true
  rowMenuUserId.value = ''
  surface.value = 'members'
  if (selectedUserId.value === userId && access.value?.user.id === userId) {
    if (!loadingDingTalk.value && !dingtalkAccess.value && !dingtalkAccessLoadFailure.value) {
      await loadDingTalkAccess(userId)
    }
    return
  }
  await selectUser(userId)
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '--'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.toLocaleDateString('zh-CN')} ${date.toLocaleTimeString('zh-CN', { hour12: false })}`
}

function readDingTalkServerStatus(accessValue: DingTalkAccess | null): string {
  const reason = accessValue?.server?.unavailableReason ?? null
  if (reason === 'corp_not_allowed') {
    return '服务端企业白名单未放行当前 corpId'
  }
  if (
    reason === 'missing_client_id' ||
    reason === 'missing_client_secret' ||
    reason === 'missing_redirect_uri'
  ) {
    return '服务端钉钉 OAuth 配置不完整'
  }
  if (accessValue?.server?.available === false) {
    return '服务端钉钉登录暂不可用'
  }
  return '服务端钉钉登录可用'
}

function readDingTalkWorkNotificationStatus(accessValue: DingTalkAccess | null): string {
  const reason = accessValue?.workNotification?.unavailableReason ?? null
  if (reason === 'missing_app_key') return '钉钉工作通知缺少 DINGTALK_APP_KEY 或 DINGTALK_CLIENT_ID'
  if (reason === 'missing_app_secret') return '钉钉工作通知缺少 DINGTALK_APP_SECRET 或 DINGTALK_CLIENT_SECRET'
  if (reason === 'missing_agent_id') return '钉钉工作通知缺少 DINGTALK_AGENT_ID 或 DINGTALK_NOTIFY_AGENT_ID'
  if (accessValue?.workNotification?.available === false) return '钉钉工作通知暂不可用'
  return '钉钉工作通知可用；群机器人发送失败时可通知规则创建人'
}

function canEnableDingTalkGrant(accessValue: DingTalkAccess | null): boolean {
  if (!accessValue) return false
  if (!accessValue.identity.exists) return true
  if (!accessValue.server?.corpId) return true
  return accessValue.identity.hasOpenId
}

function shouldWarnMissingDingTalkOpenId(accessValue: DingTalkAccess | null): boolean {
  if (!accessValue?.identity.exists) return false
  if (!accessValue.server?.corpId) return false
  return !accessValue.identity.hasOpenId
}

function readPrimaryDingTalkDirectoryMembership(admissionValue: MemberAdmission | null): MemberDirectoryMembership | null {
  const membership = admissionValue?.directoryMemberships.find((item) => item.provider === 'dingtalk')
  return membership ?? null
}

function formatDirectorySyncAt(admissionValue: MemberAdmission | null): string {
  const membership = readPrimaryDingTalkDirectoryMembership(admissionValue)
  return formatDate(membership?.accountUpdatedAt)
}

function buildDirectoryManagementLocation(userId: string, membership: Pick<MemberDirectoryMembership, 'integrationId' | 'directoryAccountId'>): string {
  const params = new URLSearchParams({
    integrationId: membership.integrationId,
    accountId: membership.directoryAccountId,
    source: 'user-management',
    userId,
  })
  return `/admin/directory?${params.toString()}`
}

// Any shape problem makes the whole field "unknown" (null, render nothing) rather than dropping the
// bad items: dropping them could turn a list of unreadable ids into an empty list, and the empty
// list tells the admin 「未归属任何组织」, which would be a claim the payload does not support.
function normalizeMemberOrganizations(value: unknown): MemberOrganizations | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.active) || typeof record.hasTenantContext !== 'boolean') return null
  const active: Array<{ orgId: string }> = []
  for (const item of record.active) {
    const orgId = item && typeof item === 'object' ? (item as Record<string, unknown>).orgId : null
    if (typeof orgId !== 'string' || !orgId.trim()) return null
    active.push({ orgId: orgId.trim() })
  }
  return {
    active,
    hasTenantContext: record.hasTenantContext,
    hasAnyRow: typeof record.hasAnyRow === 'boolean' ? record.hasAnyRow : null,
    deprovisionApplied: typeof record.deprovisionApplied === 'boolean' ? record.deprovisionApplied : null,
  }
}

function normalizeLocalProfileDepartments(value: unknown): Array<{ id: string; name: string }> | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const departments: Array<{ id: string; name: string }> = []
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string' || typeof record.name !== 'string') return null
    const id = record.id.trim()
    const name = record.name.trim()
    if (!id || !name || ids.has(id)) return null
    ids.add(id)
    departments.push({ id, name })
  }
  return departments
}

function normalizeNamespaceAdmissions(value: unknown): NamespaceAdmission[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      const record = item as Record<string, unknown>
      const namespace = String(record.namespace || '').trim()
      if (!namespace) return null

      const hasRole = record.hasRole === true || record.has_role === true
      const enabled = record.enabled === true
      const effective = typeof record.effective === 'boolean' ? record.effective : enabled && hasRole
      const updatedAt = typeof record.updatedAt === 'string'
        ? record.updatedAt
        : typeof record.updated_at === 'string'
          ? record.updated_at
          : null

      return {
        namespace,
        enabled,
        effective,
        hasRole,
        updatedAt,
      }
    })
    .filter((item): item is NamespaceAdmission => item !== null)
}

function buildInviteUrl(token: string): string {
  if (createdOnboarding.value?.acceptInviteUrl) {
    try {
      const url = new URL(createdOnboarding.value.acceptInviteUrl)
      url.searchParams.set('token', token)
      return url.toString()
    } catch {
      // ignore and fall back
    }
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/accept-invite?token=${encodeURIComponent(token)}`
  }
  return `/accept-invite?token=${encodeURIComponent(token)}`
}

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

/**
 * The only thing this page takes from a failed side-panel read's body: `error.correlationId`, and
 * only when it has the shape the backend's correlation middleware gives it. The error text is never
 * read (#6163).
 */
function readSidePanelLoadFailure(payload: Record<string, unknown>): SidePanelLoadFailure {
  const error = payload.error
  const candidate = error && typeof error === 'object' ? (error as Record<string, unknown>).correlationId : undefined
  return {
    correlationId: typeof candidate === 'string' && CORRELATION_ID_PATTERN.test(candidate) ? candidate : null,
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>
  } catch {
    return {}
  }
}

function readOptionalString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function firstOptionalString(...values: unknown[]): string {
  for (const value of values) {
    const text = readOptionalString(value)
    if (text) return text
  }
  return ''
}

function normalizeAttendanceGroupOptions(payload: Record<string, unknown>): AttendanceGroupOption[] {
  const data = payload.data as { items?: Array<Record<string, unknown>> } | undefined
  const items = Array.isArray(data?.items) ? data.items : []
  return items
    .map((item) => ({
      id: readOptionalString(item.id),
      name: firstOptionalString(item.name, item.code, item.id),
      code: readOptionalString(item.code),
      orgId: firstOptionalString(item.orgId, item.org_id),
    }))
    .filter((item) => item.id.length > 0 && item.name.length > 0)
}

function normalizeAttendanceShiftOptions(payload: Record<string, unknown>): AttendanceShiftOption[] {
  const data = payload.data as { items?: Array<Record<string, unknown>> } | undefined
  const items = Array.isArray(data?.items) ? data.items : []
  return items
    .map((item) => ({
      id: readOptionalString(item.id),
      name: firstOptionalString(item.name, item.id),
      workStartTime: firstOptionalString(item.workStartTime, item.work_start_time),
      workEndTime: firstOptionalString(item.workEndTime, item.work_end_time),
      orgId: firstOptionalString(item.orgId, item.org_id),
    }))
    .filter((item) => item.id.length > 0 && item.name.length > 0)
}

function formatShiftOptionTime(shift: AttendanceShiftOption): string {
  if (!shift.workStartTime || !shift.workEndTime) return ''
  return ` · ${shift.workStartTime}-${shift.workEndTime}`
}

async function attendanceOptions<T extends { id: string }>(
  session: InviteSession,
  resource: 'groups' | 'shifts',
  normalize: (data: Record<string, unknown>) => T[],
): Promise<T[]> {
  const items = new Map<string, T>()
  let expected: number | undefined
  for (let page = 1; ; page++) {
    const response = await apiFetch(`/api/attendance/${resource}?page=${page}&pageSize=100`, {
      assertSession: checkInviteRequest(session),
    })
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) throw new Error('考勤选项暂不可用')
    const previous = items.size
    for (const item of normalize(payload)) {
      if (!items.has(item.id)) items.set(item.id, item)
    }
    const total = (payload.data as { total?: number })?.total
    if (page === 1 && total === undefined) return [...items.values()]
    if (total === undefined || !Number.isSafeInteger(total) || total < items.size
      || (expected !== undefined && expected !== total)) throw new Error('考勤选项总数无效或已变化')
    if (items.size === total) return [...items.values()]
    if (items.size === previous) throw new Error('考勤选项列表已变化')
    expected = total
  }
}

function captureInviteSession() {
  const signature = readAuthSessionSignature()
  const token = readStoredToken()
  const claims = token ? parseJwtPayload(token) : null
  const actor = claims?.sub ?? claims?.userId ?? claims?.id ?? token
  let headers: Record<string, string> | null = null
  if (signature !== 'invalid' && token) {
    try { headers = authHeaders() } catch { /* An organization switch may still be publishing. */ }
  }
  return { signature, actor, headers }
}

type InviteSession = ReturnType<typeof captureInviteSession>
type InviteCreation = { session: InviteSession; readbacks: AbortController; createdUserId: string | null; batch?: boolean }

function sameInviteSession(left: InviteSession, right: InviteSession): boolean {
  // An ordinary session can update its tenant hint without issuing a new token.
  // Explicit sessions also carry a switch epoch, including when returning to the first org.
  return left.signature === right.signature && left.headers?.Authorization === right.headers?.Authorization
    && left.headers?.['x-tenant-id'] === right.headers?.['x-tenant-id']
}

function inviteStillCurrent(session: InviteSession): boolean {
  return !inviteDisposed && session === inviteSession && session.headers !== null
    && sameInviteSession(session, captureInviteSession())
}

function checkInviteRequest(session: InviteSession) {
  return (headers: Headers): void => {
    if (!inviteStillCurrent(session) || headers.get('authorization') !== session.headers?.Authorization
      || headers.get('x-tenant-id') !== (session.headers?.['x-tenant-id'] ?? null)) {
      throw new Error('邀请会话已更改，请重新确认。')
    }
  }
}

function syncInviteSession(): boolean {
  if (inviteDisposed) return false
  const current = captureInviteSession()
  if (sameInviteSession(inviteSession, current)) return current.headers !== null
  const pending = activeCreate.value
  profileFeedback.value = null
  inviteSession = current
  inviteRecords.value = []
  loadingInvites.value = false
  inviteReadSerial += 1
  if (inviteFeedbackOwned) setStatus('')
  templateRevision.value++
  profileOptions.value = { departments: [], positions: [] }
  importInputGeneration.value++
  parsedImportRows.value = []
  if (openIdReviewEnabled.value) reimportInputGeneration.value++
  openIdReviewEnabled.value = false
  accessPresetsReady = undefined
  importIdentities.value = []
  updateIdentities.value = []
  batchCreatePreview.value = null
  pasteEmails.value = ''
  pasteRoleId.value = ''
  inviteNote.value = ''
  if (batchReportFromInvite.value) storeBatchReport(null, 'other')
  if (pending) {
    activeCreate.value = null
    if (pending.batch) bulkBusy.value = false
    pending.readbacks.abort()
  }
  if ((pending?.createdUserId && selectedUserId.value === pending.createdUserId)
    || localMemberProfileAdmission.value || memberAdmission.value?.directoryMemberships?.some(isLocalMemberProfileMembership)) {
    clearStaleUserSelection()
  }
  attendanceSetupReady.value = false
  employeeAttendanceChoice.value = null
  attendanceGroups.value = []
  attendanceShifts.value = []
  attendanceOrgOptions.value = []
  attendanceSetupLoadError.value = ''
  attendanceOrgOptionsFailed.value = false
  attendanceSetupLoading.value = false
  attendanceOrgOptionsLoading.value = false
  const hadConfirmation = authorizationDraft.value?.kind === 'create-user'
  if (hadConfirmation) clearAuthorization()
  if (pending?.batch) {
    interruptedInviteNotice.value = '已停止导入，请在原企业核对已提交的账号。'
  } else if (pending) {
    interruptedInviteNotice.value = pending.createdUserId ? '已在原企业创建成员，请返回原企业查看。' : '上次邀请已发出，请在原企业核对邀请结果。'
  } else if (hadConfirmation || createForm.value.attendanceGroupId || createForm.value.defaultShiftId) {
    setStatus('会话已变更，请重新核对邀请中的考勤安排。')
  }
  createForm.value.attendanceGroupId = ''
  createForm.value.defaultShiftId = ''
  createForm.value.defaultShiftStartDate = ''
  createdTemporaryPassword.value = ''
  createdInviteMessage.value = ''
  createdOnboarding.value = null
  createdAttendanceResult.value = ''
  createdAttendanceOnboardingTarget.value = null
  // Keep the same admin's explicit membership choice through the switch barrier.
  // A different account (or sign-out) starts a fresh invitation.
  if (inviteSession.signature !== 'invalid') {
    if (inviteSession.actor !== inviteActor) {
      interruptedInviteNotice.value = ''
      createForm.value = emptyCreateForm()
      createAdmissionNamespaces.value = []
    }
    inviteActor = inviteSession.actor
  }
  if (inviteSession.headers) {
    void loadAttendanceOnboardingOptions(inviteSession)
    void loadAttendanceOrgOptions(inviteSession)
  }
  // A click that discovered this change belonged to the previous form.
  return false
}

let attendanceOptionsGeneration = 0
async function loadAttendanceOnboardingOptions(session: InviteSession): Promise<void> {
  if (!inviteStillCurrent(session)) return
  const generation = ++attendanceOptionsGeneration
  const current = () => generation === attendanceOptionsGeneration && inviteStillCurrent(session)
  attendanceSetupLoading.value = true
  attendanceSetupReady.value = false
  attendanceSetupLoadError.value = ''
  try {
    const [groups, shifts] = await Promise.all([
      attendanceOptions(session, 'groups', normalizeAttendanceGroupOptions),
      attendanceOptions(session, 'shifts', normalizeAttendanceShiftOptions),
    ])
    if (!current()) return
    attendanceGroups.value = groups
    attendanceShifts.value = shifts
    attendanceSetupReady.value = true
  } catch {
    if (!current()) return
    attendanceGroups.value = []
    attendanceShifts.value = []
    attendanceSetupLoadError.value = '考勤配置选项暂不可用，暂不能在本次邀请中开通员工考勤。可创建后从下一步进入考勤管理配置。'
  } finally {
    if (current()) attendanceSetupLoading.value = false
  }
}

function normalizeAttendanceOrgOptions(payload: Record<string, unknown>): string[] | null {
  if (payload.success !== true) return null
  const data = payload.data as Record<string, unknown> | undefined
  const orgs = data?.orgs
  if (!Array.isArray(orgs)) return null
  const normalized = orgs.filter((orgId): orgId is string => typeof orgId === 'string' && orgId.trim().length > 0)
  return Array.from(new Set(normalized))
}

let attendanceOrgOptionsGeneration = 0
async function loadAttendanceOrgOptions(session: InviteSession): Promise<void> {
  if (!inviteStillCurrent(session)) return
  const generation = ++attendanceOrgOptionsGeneration
  const current = () => generation === attendanceOrgOptionsGeneration && inviteStillCurrent(session)
  // Keep the explicit selection visible, but recheck it before inviting from another tab.
  attendanceOrgOptions.value = []
  if (authorizationDraft.value?.kind === 'create-user' && createForm.value.attendanceOrgId) clearAuthorization()
  attendanceOrgOptionsLoading.value = true
  attendanceOrgOptionsFailed.value = false
  try {
    const response = await apiFetch('/api/auth/session-orgs', { assertSession: checkInviteRequest(session) })
    const payload = await readJson(response)
    if (!current()) return
    const options = response.ok ? normalizeAttendanceOrgOptions(payload) : null
    if (!options) throw new Error('SESSION_ORGS_UNAVAILABLE')
    attendanceOrgOptions.value = options
  } catch {
    if (!current()) return
    attendanceOrgOptionsFailed.value = true
  } finally {
    // currentOrgId is deliberately ignored: membership is always an explicit choice.
    if (current()) attendanceOrgOptionsLoading.value = false
  }
}

function normalizeManagedUser(item: ManagedUser): ManagedUser {
  return {
    ...item,
    roleIds: Array.isArray(item.roleIds) ? item.roleIds.filter((roleId) => roleId.trim().length > 0) : [],
    platformAdminEnabled: item.platformAdminEnabled ?? (item.role === 'admin' || item.is_admin),
    attendanceAdminEnabled: item.attendanceAdminEnabled ?? false,
    dingtalkLoginEnabled: item.dingtalkLoginEnabled ?? false,
    dingtalkGrantUpdatedAt: item.dingtalkGrantUpdatedAt ?? null,
    dingtalkGrantUpdatedBy: item.dingtalkGrantUpdatedBy ?? null,
    directoryLinked: item.directoryLinked ?? false,
    dingtalkIdentityExists: item.dingtalkIdentityExists ?? false,
    dingtalkHasUnionId: item.dingtalkHasUnionId ?? false,
    dingtalkHasOpenId: item.dingtalkHasOpenId ?? false,
    dingtalkOpenIdMissing: item.dingtalkOpenIdMissing ?? false,
    dingtalkCorpId: item.dingtalkCorpId ?? null,
    lastDirectorySyncAt: item.lastDirectorySyncAt ?? null,
    businessRoleCount: item.businessRoleCount ?? 0,
    enabledAdmissionNamespaces: Array.isArray(item.enabledAdmissionNamespaces)
      ? item.enabledAdmissionNamespaces.filter((namespace) => typeof namespace === 'string' && namespace.trim() !== '')
      : undefined,
    lastAdmissionChangedAt: typeof item.lastAdmissionChangedAt === 'string' ? item.lastAdmissionChangedAt : null,
  }
}

function rememberUsers(rows: ManagedUser[]): void {
  for (const user of rows) selectedUserRecords.set(user.id, user)
}

function buildUserListParams(pageNumber: number, size: number, withMeta: boolean): URLSearchParams {
  const params = new URLSearchParams()
  params.set('q', search.value)
  params.set('page', String(pageNumber))
  params.set('pageSize', String(size))
  if (withMeta) {
    params.set('meta', '1')
    params.set('includeAdmissionSummary', '1')
  }
  if (admissionFilterNamespace.value && admissionFilterStatus.value) {
    params.set('admissionNamespace', admissionFilterNamespace.value)
    params.set('admissionStatus', admissionFilterStatus.value)
  }
  if (roleFilter.value) params.set('role', roleFilter.value)
  if (accountStatusFilter.value) params.set('accountStatus', accountStatusFilter.value)
  if (userListFilter.value !== 'all') params.set('listFilter', userListFilter.value)
  if (sortKey.value) {
    params.set('sort', sortKey.value)
    params.set('dir', sortDir.value)
  }
  const pinUserId = userNavigation.value.userId.trim()
  if (pinUserId) params.set('userId', pinUserId)
  return params
}

function assertAppliedAdmissionFilter(params: URLSearchParams, value: unknown): void {
  const namespace = params.get('admissionNamespace')
  if (!namespace) return
  const status = params.get('admissionStatus')
  const filter = value as { namespace?: unknown; status?: unknown } | null | undefined
  if (filter?.namespace !== namespace || filter.status !== status) {
    throw new Error('服务器未确认插件准入筛选，请清除筛选或更新服务后重试。')
  }
}

function readUserListSummary(value: unknown): typeof serverSummary.value {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const read = (key: string) => (typeof record[key] === 'number' ? record[key] as number : null)
  const total = read('total')
  const accountEnabled = read('accountEnabled')
  const dingtalkEnabled = read('dingtalkEnabled')
  const directoryLinked = read('directoryLinked')
  const dingtalkOpenIdMissing = read('dingtalkOpenIdMissing')
  const dingtalkOpenIdGoverned = read('dingtalkOpenIdGoverned')
  const dingtalkOpenIdPending = read('dingtalkOpenIdPending')
  if (
    total === null
    || accountEnabled === null
    || dingtalkEnabled === null
    || directoryLinked === null
    || dingtalkOpenIdMissing === null
    || dingtalkOpenIdGoverned === null
    || dingtalkOpenIdPending === null
  ) return null
  return {
    total,
    accountEnabled,
    dingtalkEnabled,
    directoryLinked,
    dingtalkOpenIdMissing,
    dingtalkOpenIdGoverned,
    dingtalkOpenIdPending,
  }
}

async function fetchUserListPage(pageNumber: number, size: number, withMeta: boolean): Promise<{
  items: ManagedUser[]
  total: number
  roleOptions: string[] | null
  summary: typeof serverSummary.value
}> {
  const params = buildUserListParams(pageNumber, size, withMeta)
  const response = await apiFetch(`/api/admin/users?${params.toString()}`)
  const payload = await readJson(response)
  if (!response.ok || payload.ok !== true) {
    throw new Error(displayedApiError(payload, '加载用户失败'))
  }
  const data = payload.data as {
    items?: ManagedUser[]
    total?: number
    roleOptions?: unknown
    summary?: unknown
    appliedAdmissionFilter?: unknown
  } | undefined
  assertAppliedAdmissionFilter(params, data?.appliedAdmissionFilter)
  const items = Array.isArray(data?.items) ? data.items.map((item) => normalizeManagedUser(item)) : []
  return {
    items,
    total: typeof data?.total === 'number' ? data.total : items.length,
    roleOptions: Array.isArray(data?.roleOptions)
      ? data.roleOptions.filter((role): role is string => typeof role === 'string' && role.trim().length > 0)
      : null,
    summary: readUserListSummary(data?.summary),
  }
}

async function collectFilteredUsers(version = selectionFilterVersion): Promise<ManagedUser[]> {
  const generation = userListGeneration
  const collected: ManagedUser[] = []
  const seen = new Set<string>()
  let total = Number.POSITIVE_INFINITY
  for (let pageNumber = 1; pageNumber <= 1000 && collected.length < total; pageNumber += 1) {
    const result = await fetchUserListPage(pageNumber, userListFetchCap, false)
    if (generation !== userListGeneration || version !== selectionFilterVersion) return []
    total = result.total
    const before = collected.length
    for (const item of result.items) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      collected.push(item)
    }
    if (result.items.length === 0 || collected.length === before) break
  }
  if (version !== selectionFilterVersion) return []
  return collected
}

function inviteReadbackCurrent(creation?: InviteCreation): boolean {
  return !creation || (!creation.readbacks.signal.aborted && inviteStillCurrent(creation.session))
}

function fetchMemberRead(path: string, creation?: InviteCreation): Promise<Response> {
  if (!creation) return apiFetch(path)
  return apiFetch(path, { assertSession: checkInviteRequest(creation.session), signal: creation.readbacks.signal })
}

// A switched-away create can release its own spinner before the response body settles.
// Each reader's release function already checks that a newer reader hasn't taken ownership.
function finishMemberRead(creation: InviteCreation | undefined, release: () => void): () => void {
  const signal = creation?.readbacks.signal
  signal?.addEventListener('abort', release, { once: true })
  return () => {
    signal?.removeEventListener('abort', release)
    release()
  }
}

async function loadUsers(creation?: InviteCreation, profileToken?: MemberToken & { sameSession: () => boolean }): Promise<void> {
  if (!inviteReadbackCurrent(creation)) return
  const generation = ++userListGeneration
  const current = () => generation === userListGeneration && inviteReadbackCurrent(creation)
    && (!profileToken || (!inviteDisposed && profileToken.sameSession()))
  loading.value = true
  const finish = finishMemberRead(creation, () => {
    if (generation === userListGeneration) loading.value = false
  })
  try {
    const params = buildUserListParams(page.value, pageSize, true)
    const response = await fetchMemberRead(`/api/admin/users?${params.toString()}`, creation)
    const payload = await readJson(response)
    if (!current()) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '加载用户失败'))
    }
    const data = payload.data as {
      items?: ManagedUser[]
      total?: number
      roleOptions?: unknown
      summary?: unknown
      appliedAdmissionFilter?: unknown
    } | undefined
    assertAppliedAdmissionFilter(params, data?.appliedAdmissionFilter)
    const items = Array.isArray(data?.items) ? data.items.map((item) => normalizeManagedUser(item)) : []
    users.value = items
    userTotal.value = typeof data?.total === 'number' ? data.total : items.length
    serverRoleOptions.value = Array.isArray(data?.roleOptions)
      ? data.roleOptions.filter((role): role is string => typeof role === 'string' && role.trim().length > 0)
      : []
    serverSummary.value = readUserListSummary(data?.summary)
    rememberUsers(items)
    reconcileSelectedUsers()

    const retainId = retainedSelectionId.value
    retainedSelectionId.value = ''
    // A profile readback must not replay an earlier deep link over a manual selection.
    if (creation || (profileToken && !memberTokenCurrent(profileToken))) return
    const requestedId = profileToken ? '' : userNavigation.value.userId.trim()
    if (requestedId) {
      const requestedUser = users.value.find((item) => item.id === requestedId)
      if (!requestedUser) {
        clearStaleUserSelection()
      } else {
        const navigationKey = buildUserNavigationKey(userNavigation.value)
        if (selectedUserId.value !== requestedUser.id || appliedUserNavigationKey.value !== navigationKey) {
          detailOpen.value = true
          await selectUser(requestedUser.id)
        }
      }
    } else if (
      selectedUserId.value
      && !users.value.some((item) => item.id === selectedUserId.value)
      && selectedUserId.value !== retainId
    ) {
      clearStaleUserSelection()
    }
  } catch (error) {
    if (!current() || (profileToken && !memberTokenCurrent(profileToken))) return
    if (admissionFilterNamespace.value && admissionFilterStatus.value) {
      users.value = []
      userTotal.value = 0
      clearSelectionForCriteriaChange()
      clearStaleUserSelection()
    }
    setStatus(error instanceof Error ? error.message : '加载用户失败', 'error')
  } finally {
    finish()
  }
}

async function loadRoles(session?: InviteSession): Promise<boolean> {
  try {
    const response = session
      ? await apiFetch('/api/admin/roles', { assertSession: checkInviteRequest(session) })
      : await apiFetch('/api/admin/roles')
    const payload = await readJson(response)
    if (session && !inviteStillCurrent(session)) return false
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '加载角色失败'))
    }

    const data = payload.data as { items?: RoleCatalogItem[] } | undefined
    roleCatalog.value = Array.isArray(data?.items) ? data.items : []
    roleCatalogFailed.value = false
    return true
  } catch (error) {
    if (session && !inviteStillCurrent(session)) return false
    roleCatalogFailed.value = true
    setStatus(error instanceof Error ? error.message : '加载角色失败', 'error')
    return false
  }
}

// Downloads must distinguish a missing capability from a response still in flight.
let accessPresetsReady: Promise<boolean> | undefined
function loadAccessPresets(): Promise<boolean> {
  if (accessPresetsReady && namespaceAdmissionCapability.value === 'unknown') return accessPresetsReady
  namespaceAdmissionCapability.value = 'unknown'
  accessPresetsReady = readAccessPresets(inviteSession)
  return accessPresetsReady
}

async function readAccessPresets(session: InviteSession): Promise<boolean> {
  try {
    const response = await apiFetch('/api/admin/access-presets')
    const payload = await readJson(response)
    if (!inviteStillCurrent(session)) return false
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '加载访问预设失败'))
    }

    const data = payload.data as { items?: AccessPreset[]; capabilities?: { dingTalkOpenIdReview?: boolean } } | undefined
    openIdReviewEnabled.value = data?.capabilities?.dingTalkOpenIdReview === true
    accessPresets.value = Array.isArray(data?.items) ? data.items : []
    namespaceAdmissionCapability.value = readExplicitNamespaceAdmissionCapability(payload) ? 'ready' : 'unavailable'
    return true
  } catch (error) {
    if (!inviteStillCurrent(session)) return false
    accessPresetsReady = undefined
    openIdReviewEnabled.value = false
    namespaceAdmissionCapability.value = 'unavailable'
    setStatus(error instanceof Error ? error.message : '加载访问预设失败', 'error')
    return false
  }
}

async function loadInviteRecords(userId?: string, creation?: InviteCreation): Promise<void> {
  if (!inviteReadbackCurrent(creation)) return
  const token: MemberToken | null = userId
    ? { userId, generation: userAccessReadGeneration.value }
    : null
  const ownedSerial = ++inviteReadSerial
  const session = inviteSession
  const current = () => session === inviteSession && ownedSerial === inviteReadSerial
    && sameInviteSession(session, captureInviteSession()) && inviteReadbackCurrent(creation)
  loadingInvites.value = true
  const finish = finishMemberRead(creation, () => releaseOwnedLoading(loadingInvites, ownedSerial, inviteReadSerial, token))
  try {
    const params = new URLSearchParams({ page: '1', pageSize: '10' })
    if (userId) params.set('userId', userId)
    const response = await fetchMemberRead(`/api/admin/invites?${params.toString()}`, creation)
    const payload = await readJson(response)
    if (!current()) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '加载邀请记录失败'))
    }

    const data = payload.data as { items?: Array<Record<string, unknown>> } | undefined
    if (token && !memberTokenCurrent(token)) return
    inviteRecords.value = Array.isArray(data?.items)
      ? data.items.map((item) => ({
          id: String(item.id || ''),
          userId: String(item.user_id || item.userId || ''),
          email: String(item.email || ''),
          userName: typeof item.user_name === 'string' ? item.user_name : typeof item.userName === 'string' ? item.userName : null,
          presetId: typeof item.preset_id === 'string' ? item.preset_id : typeof item.presetId === 'string' ? item.presetId : null,
          productMode: (item.product_mode || item.productMode || 'platform') as InviteLedgerRecord['productMode'],
          roleId: typeof item.role_id === 'string' ? item.role_id : typeof item.roleId === 'string' ? item.roleId : null,
          invitedByEmail: typeof item.invited_by_email === 'string' ? item.invited_by_email : typeof item.invitedByEmail === 'string' ? item.invitedByEmail : null,
          invitedByName: typeof item.invited_by_name === 'string' ? item.invited_by_name : typeof item.invitedByName === 'string' ? item.invitedByName : null,
          status: (item.status || 'pending') as InviteLedgerRecord['status'],
          acceptedAt: typeof item.accepted_at === 'string' ? item.accepted_at : typeof item.acceptedAt === 'string' ? item.acceptedAt : null,
          inviteToken: String(item.invite_token || item.inviteToken || ''),
          lastSentAt: String(item.last_sent_at || item.lastSentAt || item.created_at || item.createdAt || ''),
          createdAt: String(item.created_at || item.createdAt || ''),
        }))
      : []
  } catch (error) {
    if (!current() || (!creation && inviteOpen.value)) return
    if (token && !memberTokenCurrent(token)) return
    const message = error instanceof Error ? error.message : '加载邀请记录失败'
    if (token) setMemberStatus(token, message, 'error')
    else setStatus(message, 'error')
    inviteFeedbackOwned = true
  } finally {
    finish()
  }
}

async function loadUserSessions(userId?: string): Promise<void> {
  if (!userId) {
    userSessions.value = []
    return
  }
  const token: MemberToken = { userId, generation: userAccessReadGeneration.value }
  const ownedSerial = ++sessionReadSerial

  loadingSessions.value = true
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/sessions`)
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '加载用户会话失败'))
    }

    const data = payload.data as { items?: Array<Record<string, unknown>> } | undefined
    if (!memberTokenCurrent(token)) return
    userSessions.value = Array.isArray(data?.items)
      ? data.items.map((item) => ({
          id: String(item.id || ''),
          userId: String(item.userId || item.user_id || ''),
          issuedAt: String(item.issuedAt || item.issued_at || ''),
          expiresAt: String(item.expiresAt || item.expires_at || ''),
          lastSeenAt: String(item.lastSeenAt || item.last_seen_at || ''),
          revokedAt: typeof item.revokedAt === 'string' ? item.revokedAt : typeof item.revoked_at === 'string' ? item.revoked_at : null,
          revokedBy: typeof item.revokedBy === 'string' ? item.revokedBy : typeof item.revoked_by === 'string' ? item.revoked_by : null,
          revokeReason: typeof item.revokeReason === 'string' ? item.revokeReason : typeof item.revoke_reason === 'string' ? item.revoke_reason : null,
          ipAddress: typeof item.ipAddress === 'string' ? item.ipAddress : typeof item.ip_address === 'string' ? item.ip_address : null,
          userAgent: typeof item.userAgent === 'string' ? item.userAgent : typeof item.user_agent === 'string' ? item.user_agent : null,
        }))
      : []
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '加载用户会话失败', 'error')
  } finally {
    releaseOwnedLoading(loadingSessions, ownedSerial, sessionReadSerial, token)
  }
}

async function fetchUserAccessOrThrow(userId: string): Promise<UserAccess> {
  const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/access`)
  const payload = await readJson(response)
  if (!response.ok || payload.ok !== true) {
    throw new Error(displayedApiError(payload, '加载用户权限失败'))
  }
  return payload.data as UserAccess
}

async function selectUser(userId: string): Promise<void> {
  if (authorizationPanelHeld.value) {
    if (selectedUserId.value && selectedUserId.value !== userId) markAuthorizationDetached('member')
  } else {
    suppressRecovery.value = false
    clearAuthorization()
  }
  const switching = selectedUserId.value.length > 0 && selectedUserId.value !== userId
  if (!switching) {
    userAccessReadGeneration.value = nextAccessReadGeneration(userAccessReadGeneration.value)
  }
  selectedRoleId.value = ''
  roleActionFeedback.value = null
  manualPassword.value = ''
  passwordResetInlineError.value = ''
  temporaryPassword.value = ''
  createdTemporaryPassword.value = ''
  dingtalkAccess.value = null
  memberAdmission.value = null
  dingtalkAccessLoadFailure.value = null
  memberAdmissionLoadFailure.value = null
  access.value = null
  selectedUserId.value = userId
  const token = currentMemberToken()
  const pending = profileWrites.pending(userId)
  const current = () => !inviteDisposed && memberTokenCurrent(token) && (!pending || pending.sameSession())
  try {
    if (pending) {
      waitingForProfile.value = token
      await pending.done
      if (!current()) return
      await loadUsers(undefined, { ...token, sameSession: pending.sameSession })
      if (!current()) return
    }
    detailRead.value = { token, state: 'loading' }
    const snapshot = await fetchUserAccessOrThrow(userId)
    if (!current()) return
    if (!assignAccessSnapshot(token, snapshot)) {
      setMemberStatus(token, '用户访问快照与当前选择不一致，未覆盖角色状态', 'error', 'access-read')
      return
    }
    if (memberAccessReadFailed && statusScope.value === 'member' && statusMemberId === userId) setStatus('')
    const navigationKey = buildUserNavigationKey(userNavigation.value)
    if (userNavigation.value.userId === userId && appliedUserNavigationKey.value !== navigationKey) {
      if (userNavigation.value.source === 'directory-sync') {
        setMemberStatus(token, `已从目录同步定位到用户 ${formatManagedUserLabel(snapshot.user)}`)
      }
      appliedUserNavigationKey.value = navigationKey
    }
    if (!current()) return
    await Promise.all([loadInviteRecords(userId), loadUserSessions(userId), loadDingTalkAccess(userId), loadMemberAdmission(userId)])
  } catch (error) {
    if (!current()) return
    access.value = null
    setMemberStatus(token, error instanceof Error ? error.message : '加载用户权限失败', 'error', 'access-read')
  } finally {
    if (detailRead.value?.token === token && detailRead.value.state === 'loading') detailRead.value = null
    if (waitingForProfile.value === token) waitingForProfile.value = null
  }
}

async function handleUserNavigationChange(): Promise<void> {
  const navigation = userNavigation.value
  const navigationKey = buildUserNavigationKey(navigation)
  if (!navigation.userId) {
    appliedUserNavigationKey.value = navigationKey
    return
  }
  if (navigationKey && appliedUserNavigationKey.value === navigationKey && selectedUserId.value === navigation.userId) return

  if (search.value) {
    search.value = ''
    await loadUsers()
    return
  }

  const requestedUser = users.value.find((item) => item.id === navigation.userId)
  if (!requestedUser) {
    await loadUsers()
    return
  }

  detailOpen.value = true
  await selectUser(requestedUser.id)
}

function cancelDingTalkRead(): void {
  if (!dingTalkRead) return
  dingTalkRead.abort()
  dingTalkRead = null
  loadingDingTalk.value = false
  dingtalkAccess.value = null
  dingtalkAccessLoadFailure.value = null
}

async function loadDingTalkAccess(userId?: string): Promise<void> {
  if (!userId || !detailOpen.value || inviteDisposed) {
    dingtalkAccess.value = null
    dingtalkAccessLoadFailure.value = null
    return
  }
  const token: MemberToken = { userId, generation: userAccessReadGeneration.value }
  dingTalkRead?.abort()
  const controller = new AbortController()
  dingTalkRead = controller

  loadingDingTalk.value = true
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/dingtalk-access`, { signal: controller.signal })
    const payload = await readJson(response)
    if (controller.signal.aborted || !memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      dingtalkAccess.value = null
      dingtalkAccessLoadFailure.value = readSidePanelLoadFailure(payload)
      return
    }
    if (!dingTalkPayloadMatches(payload.data, token.userId)) return

    dingtalkAccess.value = payload.data as DingTalkAccess
    dingtalkAccessLoadFailure.value = null
  } catch {
    if (controller.signal.aborted || !memberTokenCurrent(token)) return
    dingtalkAccess.value = null
    dingtalkAccessLoadFailure.value = { correlationId: null }
  } finally {
    if (dingTalkRead === controller) {
      dingTalkRead = null
      loadingDingTalk.value = false
    }
  }
}

async function loadMemberAdmission(userId?: string, creation?: InviteCreation): Promise<void> {
  if (profileSaving.value && userId && userId === memberAdmission.value?.userId) return
  if (!inviteReadbackCurrent(creation)) return
  if (!userId) {
    admissionReadSerial += 1
    loadingAdmission.value = false
    memberAdmission.value = null
    memberAdmissionLoadFailure.value = null
    return
  }
  const token: MemberToken = { userId, generation: userAccessReadGeneration.value }
  const ownedSerial = ++admissionReadSerial

  loadingAdmission.value = true
  const finish = finishMemberRead(creation, () => releaseOwnedLoading(loadingAdmission, ownedSerial, admissionReadSerial, token))
  try {
    const response = await fetchMemberRead(`/api/admin/users/${encodeURIComponent(userId)}/member-admission`, creation)
    const payload = await readJson(response)
    // A late answer, including one from the first visit in A → B → A, must not overwrite the panel.
    if (ownedSerial !== admissionReadSerial || !memberTokenCurrent(token) || !inviteReadbackCurrent(creation)) return
    if (!response.ok || payload.ok !== true) {
      memberAdmission.value = null
      memberAdmissionLoadFailure.value = readSidePanelLoadFailure(payload)
      return
    }

    const data = payload.data as Record<string, unknown> | undefined
    const admission = memberAdmissionFromData(data)
    if (admission.userId !== token.userId) {
      memberAdmission.value = null
      memberAdmissionLoadFailure.value = { correlationId: null }
      return
    }
    memberAdmission.value = admission
    if (creation && Array.isArray(data?.namespaceAdmissions) && data.namespaceAdmissions.length === admission.namespaceAdmissions.length) {
      const active = admission.namespaceAdmissions.some(item => item.namespace === 'attendance' && item.effective)
      createdAttendanceResult.value = active ? '账号已创建，员工考勤已开通。' : '账号已创建，员工考勤未开通。'
    }
    memberAdmissionLoadFailure.value = null
  } catch {
    if (ownedSerial !== admissionReadSerial || !memberTokenCurrent(token) || !inviteReadbackCurrent(creation)) return
    memberAdmission.value = null
    memberAdmissionLoadFailure.value = { correlationId: null }
  } finally {
    finish()
  }
}

// Slice C: the 409 codes POST /api/admin/directory/local/accounts can answer with, in this page's words.
// The server's message text is never shown (values-free UI); any other failure gets the generic sentence.
const JOIN_DEFAULT_ORG_FAILURE = '加入默认组织失败，请稍后重试'
const JOIN_DEFAULT_ORG_CONFLICT_MESSAGES: Readonly<Record<string, string>> = {
  // createLocalAccount: an account already exists for this user in this org, or the user is inactive.
  DIRECTORY_LOCAL_CONFLICT: '该账号已有本地目录账号或已停用，不能再加入默认组织；请到目录管理查看',
  // Guard added by #6389: any user_orgs row (active or not, any org) or an applied deprovision event.
  DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY: '该账号在默认组织已有归属记录或离职记录，不能从本页加入；活跃归属无需处理，停用归属或离职记录请按目录管理 / 离职证据流程处理。',
}

// The route answers 404 DIRECTORY_LOCAL_NOT_FOUND when the platform user no longer exists.
const JOIN_DEFAULT_ORG_USER_GONE = '该账号已不存在，请刷新列表'

type JoinDefaultOrgResult = { ok: true } | { ok: false; status: number; code: string | null; unverifiedReceipt?: true }

async function postJoinDefaultOrg(userId: string): Promise<JoinDefaultOrgResult> {
  const response = await apiFetch('/api/admin/directory/local/accounts', {
    method: 'POST',
    body: JSON.stringify({ localUserId: userId }),
  })
  const payload = await readJson(response)
  if (response.ok && payload.ok === true) {
    const data = payload.data
    const account = data && typeof data === 'object' ? (data as Record<string, unknown>).account : null
    if (account && typeof account === 'object') {
      const row = account as Record<string, unknown>
      if (typeof row.id === 'string' && row.id.trim() !== '' && row.localUserId === userId) return { ok: true }
    }
    return { ok: false, status: response.status, code: null, unverifiedReceipt: true }
  }
  const error = payload.error
  const code = error && typeof error === 'object' ? (error as Record<string, unknown>).code : undefined
  return { ok: false, status: response.status, code: typeof code === 'string' ? code : null }
}

function describeJoinDefaultOrgFailure(result: Extract<JoinDefaultOrgResult, { ok: false }>): string {
  if (result.unverifiedReceipt) return '本次回执无法确认加入结果；请以「刷新准入状态」后的组织归属为准。'
  if (result.status === 409 && result.code && Object.prototype.hasOwnProperty.call(JOIN_DEFAULT_ORG_CONFLICT_MESSAGES, result.code)) {
    return JOIN_DEFAULT_ORG_CONFLICT_MESSAGES[result.code]
  }
  if (result.status === 404 && result.code === 'DIRECTORY_LOCAL_NOT_FOUND') return JOIN_DEFAULT_ORG_USER_GONE
  const shared = adminAccessRefusalMessage({ code: result.code })
  if (shared) return shared
  return JOIN_DEFAULT_ORG_FAILURE
}

function openJoinDefaultOrgConfirm(): void {
  const userId = memberAdmission.value?.userId
  if (!userId) return
  joinDefaultOrgConfirmUserId.value = userId
}

function closeJoinDefaultOrgConfirm(): void {
  joinDefaultOrgConfirmUserId.value = null
}

async function confirmJoinDefaultOrg(): Promise<void> {
  const confirmedUserId = joinDefaultOrgConfirmUserId.value
  closeJoinDefaultOrgConfirm()
  const token = currentMemberToken()
  const userId = token.userId
  // Only the selected user, and only when the confirmed panel and the admission on screen are that user's.
  if (!memberTokenCurrent(token) || userId !== confirmedUserId || userId !== memberAdmission.value?.userId) {
    setMemberStatus(token, JOIN_DEFAULT_ORG_FAILURE, 'error')
    return
  }
  joiningDefaultOrgUserIds.value = [...joiningDefaultOrgUserIds.value, userId]
  try {
    const result = await postJoinDefaultOrg(userId)
    if (!memberTokenCurrent(token)) return
    if (!result.ok) {
      setMemberStatus(token, describeJoinDefaultOrgFailure(result), 'error')
      return
    }
    await refreshCurrentDetailMemberAdmissionIfNeeded([userId])
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, '已加入默认组织')
  } catch {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, JOIN_DEFAULT_ORG_FAILURE, 'error')
  } finally {
    joiningDefaultOrgUserIds.value = joiningDefaultOrgUserIds.value.filter((id) => id !== userId)
  }
}

async function refreshCurrentDetailMemberAdmissionIfNeeded(userIds: string[]): Promise<void> {
  if (!selectedUserId.value || !userIds.includes(selectedUserId.value)) return
  await loadMemberAdmission(selectedUserId.value)
}

function localProfileSessionCurrent(userId: string): boolean {
  return syncInviteSession() && selectedUserId.value === userId
}

const profileSaving = ref(false)

function setProfileSaving(pending: boolean): void {
  profileSaving.value = pending
  if (pending) {
    // A refresh started before this write must not replace the pending form.
    admissionReadSerial += 1
    loadingAdmission.value = false
  }
}

const savedProfileDepartment = ref('')
watch([memberAdmission, detailOpen], () => { savedProfileDepartment.value = '' }, { flush: 'sync' })

async function completeLocalMemberProfile(receipt: { localUserId: string; department: string; accountId: string }): Promise<void> {
  const token = currentMemberToken()
  const userId = receipt.localUserId
  if (!memberTokenCurrent(token) || token.userId !== userId || memberAdmission.value?.userId !== userId) return
  await refreshCurrentDetailMemberAdmissionIfNeeded([userId])
  if (!detailOpen.value || !memberTokenCurrent(token) || !localProfileSessionCurrent(userId)) return
  if (memberAdmission.value?.directoryMemberships?.some(item =>
    isLocalMemberProfileMembership(item) && item.accountEnabled && item.directoryAccountId === receipt.accountId,
  )) savedProfileDepartment.value = receipt.department
}

function catalogRole(roleId: string): RoleCatalogItem | undefined {
  return roleCatalog.value.find((role) => role.id === roleId)
}

function nonEmptyUpdatedAt(role: RoleCatalogItem | undefined): string | null {
  const value = role?.updatedAt
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function userDisplayName(user: { id: string; name?: string | null; email?: string | null }): string {
  return user.name || user.email || user.id
}

function namespacesByRoleId(): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  for (const role of roleCatalog.value) {
    if (Object.prototype.hasOwnProperty.call(role, 'admissionNamespaces')) {
      record[role.id] = role.admissionNamespaces
    }
  }
  return record
}

function catalogPermissionsByRoleId(): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  for (const role of roleCatalog.value) {
    if (Object.prototype.hasOwnProperty.call(role, 'permissions')) {
      record[role.id] = role.permissions
    }
  }
  return record
}

function membershipPermissionFact(roleId: string): { known: boolean; codes: string[] } {
  return catalogPermissionCodesForRoles([roleId], catalogPermissionsByRoleId())
}

function addUniqueNamespaces(target: string[], values: readonly string[]): void {
  const seen = new Set(target)
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    target.push(value)
  }
}

function contributeReportedOrImplied(
  source: object,
  roleId: string,
  permissionCodes: readonly unknown[],
  missingNote: string,
  namespaces: string[],
  notes: string[],
): boolean {
  const implied = namespacesImpliedByGrant(roleId, permissionCodes)
  const reported = Object.prototype.hasOwnProperty.call(source, 'admissionNamespaces')
    ? readAdmissionNamespaceFact((source as { admissionNamespaces?: unknown }).admissionNamespaces)
    : { known: false, namespaces: [] as string[] }
  if (!reported.known) {
    if (implied.length === 0) notes.push(missingNote)
    else addUniqueNamespaces(namespaces, implied)
    return implied.length > 0
  }
  if (reported.namespaces.length > 0) {
    addUniqueNamespaces(namespaces, reported.namespaces)
    return false
  }
  if (implied.length === 0) return false
  addUniqueNamespaces(namespaces, implied)
  return true
}

function offeredCreateNamespaces(preset = selectedPreset.value ?? employeeAttendancePreset.value, roleId = createForm.value.roleId.trim()): { namespaces: string[]; notes: string[] } {
  const namespaces: string[] = []
  const notes: string[] = []
  let implied = false
  if (preset) {
    implied = contributeReportedOrImplied(
      preset,
      preset.roleId || '',
      Array.isArray(preset.permissions) ? preset.permissions : [],
      '所选预设没有报告可开通的插件范围。未列出的范围不会自动开通。',
      namespaces,
      notes,
    ) || implied
  }
  if (roleId) {
    const role = catalogRole(roleId)
    if (!role) notes.push('所选角色没有出现在角色目录里，不能列出它会开通的插件范围。')
    else {
      implied = contributeReportedOrImplied(
        role,
        role.id,
        Array.isArray(role.permissions) ? role.permissions : [],
        '所选角色没有报告可开通的插件范围。未列出的范围不会自动开通。',
        namespaces,
        notes,
      ) || implied
    }
  }
  if (implied) {
    notes.push('目录没有列出插件范围，下列选项是按权限码整理的。创建时会再核对，核对不过不会创建账号。')
  }
  return { namespaces, notes }
}

function admissionNamespaceTitle(namespace: string): string {
  return presentAdmissionNamespace(namespace).title
}

function admissionNamespaceDetail(namespace: string): string {
  return presentAdmissionNamespace(namespace).detail
}

function presetInheritedState(): { known: boolean; codes: string[] } {
  const roleId = inviteGrantRoleId.value
  if (!roleId) return { known: true, codes: [] }
  const role = catalogRole(roleId)
  if (!role) return { known: false, codes: [] }
  return { known: true, codes: Array.isArray(role.permissions) ? role.permissions : [] }
}

function checkedCreateNamespaces(): string[] {
  const allowed = new Set(offeredCreateNamespaces().namespaces)
  const checked = createAdmissionNamespaces.value.filter(namespace => namespace !== 'attendance' && allowed.has(namespace))
  if (allowed.has('attendance') && employeeAttendanceEnabled.value) checked.push('attendance')
  return checked
}

function buildCreateRequestBody(): Record<string, unknown> {
  const group = attendanceGroups.value.find(item => item.id === createForm.value.attendanceGroupId)
  const shift = attendanceShifts.value.find(item => item.id === createForm.value.defaultShiftId)
  return {
    orgId: group?.orgId || shift?.orgId || undefined,
    onboardingMode: onboardingMode.value,
    name: createForm.value.name,
    email: createForm.value.email,
    username: createForm.value.username || undefined,
    mobile: createForm.value.mobile || undefined,
    employeeNo: createForm.value.employeeNo || undefined,
    department: createForm.value.department || undefined,
    position: createForm.value.position || undefined,
    hireDate: createForm.value.hireDate || undefined,
    attendanceGroupId: createForm.value.attendanceGroupId || undefined,
    defaultShiftId: createForm.value.defaultShiftId || undefined,
    defaultShiftStartDate: createForm.value.defaultShiftStartDate || undefined,
    attendanceOrgId: createForm.value.attendanceOrgId || undefined,
    password: createForm.value.password || undefined,
    presetId: inviteGrantPreset.value?.id || undefined,
    role: createForm.value.role || undefined,
    roleId: inviteGrantRoleId.value || undefined,
    isActive: createForm.value.isActive,
    admissionNamespaces: checkedCreateNamespaces(),
  }
}

function buildLiveCreateDraft(): AdminAuthorizationDraft {
  const inherited = presetInheritedState()
  const roleId = inviteGrantRoleId.value
  const role = roleId ? catalogRole(roleId) : undefined
  return buildCreateUserAuthorization({
    targetName: createForm.value.name || createForm.value.username || createForm.value.email || '新用户',
    roleId,
    roleName: role ? role.name : (roleId || '不分配角色'),
    directPermissionCodes: inviteGrantPreset.value?.permissions || [],
    inheritedPermissionCodes: inherited.codes,
    inheritedKnown: inherited.known,
    admissionNamespaces: checkedCreateNamespaces(),
    createPayload: buildCreateRequestBody(),
  })
}

function buildLiveMembershipDraft(draft: AdminAuthorizationDraft): AdminAuthorizationDraft | null {
  if (!access.value || access.value.user.id !== draft.targetUserId) return null
  if (draft.kind !== 'assign-role' && draft.kind !== 'unassign-role') return null
  const action = draft.kind === 'assign-role' ? 'assign' : 'unassign'
  const role = catalogRole(draft.roleId)
  const permissions = membershipPermissionFact(draft.roleId)
  return buildRoleMembershipAuthorization({
    action,
    userId: draft.targetUserId,
    userName: userDisplayName(access.value.user),
    roleId: draft.roleId,
    roleName: role ? roleTitleFromCatalog(role) : roleIdTitle(draft.roleId),
    permissionCodes: permissions.codes,
    permissionKnown: permissions.known,
    expectedUpdatedAt: nonEmptyUpdatedAt(role),
    heldRoleIds: access.value.roles,
    heldRolesKnown: true,
    namespacesByRoleId: namespacesByRoleId(),
    dropdownRoleId: selectedRoleId.value,
    ...(action === 'assign' ? { openedAdmissionNamespaces: draft.admissionNamespaces } : {}),
  })
}

function buildLiveAdmissionDraft(draft: AdminAuthorizationDraft): AdminAuthorizationDraft | null {
  if (!access.value || access.value.user.id !== draft.targetUserId) return null
  const namespace = draft.admissionNamespaces[0] || ''
  const shared = {
    userId: draft.targetUserId,
    userName: userDisplayName(access.value.user),
    namespace,
    roleIds: access.value.roles,
    catalogPermissionsByRoleId: catalogPermissionsByRoleId(),
    dropdownRoleId: selectedRoleId.value,
  }
  if (draft.kind === 'disable-admission') return buildAdmissionDisableAuthorization(shared)
  return buildAdmissionEnableAuthorization(shared)
}

function liveAuthorizationFingerprint(): string {
  const draft = authorizationDraft.value
  if (!draft) return ''
  if (draft.kind === 'create-user') return buildLiveCreateDraft().fingerprint
  if (draft.kind === 'enable-admission' || draft.kind === 'disable-admission') {
    return buildLiveAdmissionDraft(draft)?.fingerprint || ''
  }
  return buildLiveMembershipDraft(draft)?.fingerprint || ''
}

function clearAuthorization(): void {
  authorizationDraft.value = null
  authorizationPhrase.value = ''
}

function cancelAuthorization(): void {
  if (authorizationBusy.value || authorizationPanelHeld.value) return
  clearAuthorization()
}

function clearStaleUserSelection(): void {
  if (authorizationPanelHeld.value && selectedUserId.value) markAuthorizationDetached('member')
  selectedUserId.value = ''
  access.value = null
  detailOpen.value = false
  roleActionFeedback.value = null
  if (!authorizationPanelHeld.value) clearAuthorization()
}

function readErrorCode(payload: Record<string, unknown>): string {
  const error = payload.error
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string') return code
  }
  return typeof payload.code === 'string' ? payload.code : ''
}

function displayedApiError(payload: unknown, fallback: string): string {
  const shared = adminAccessRefusalMessage(payload)
  if (shared) return shared
  const error = payload && typeof payload === 'object'
    ? (payload as Record<string, unknown>).error
    : undefined
  return String((error as Record<string, unknown> | undefined)?.message || fallback)
}

function importCounts(report: StoredBatchReport): string {
  return `成功 ${report.successCount}，失败 ${report.failureCount}` + (report.unknownCount ? `，待核对 ${report.unknownCount}` : '')
}

function batchResultMessage(item: Record<string, unknown>): string {
  return adminAccessRefusalMessage(item) || (typeof item.message === 'string' ? item.message : '')
}

function toggleCreateAdmission(namespace: string, event: Event): void {
  const checked = event.target instanceof HTMLInputElement && event.target.checked
  if (namespace === 'attendance') {
    employeeAttendanceChoice.value = checked
    return
  }
  const current = new Set(createAdmissionNamespaces.value)
  if (checked) current.add(namespace)
  else current.delete(namespace)
  createAdmissionNamespaces.value = [...current]
}

function validateOnboardingDates(): boolean {
  const dates = onboardingScroll.value?.querySelectorAll<HTMLInputElement>('input[type="date"]')
  const field = Array.from(dates ?? []).find(input => input.willValidate && !input.validity.valid)
  if (!field) return true
  clearAuthorization()
  void nextTick(() => {
    field.focus()
    field.reportValidity()
  })
  return false
}

function requestCreateUser(): void {
  if (!syncInviteSession() || unverifiedInviteMembership.value || unverifiedAttendance.value) return
  if (onboardingMode.value === 'invite' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(createForm.value.email)) {
    setStatus('邀请用户需要有效的邮箱地址。', 'error')
    singleInviteEmailStatusOwned = true
    return
  }
  if (busy.value || authorizationBusy.value) return
  if (namespaceAdmissionCapability.value !== 'ready') {
    setStatus('当前服务还不能按你的选择开通插件使用，已暂停创建，避免创建时自动开通。请重试加载。', 'error')
    return
  }
  if (!validateOnboardingDates()) return
  authorizationPhrase.value = ''
  authorizationDraft.value = buildLiveCreateDraft()
}

function checkedRoleAssignNamespaces(): string[] {
  const allowed = new Set(roleAssignAdmissionOffer.value.namespaces)
  return roleAssignAdmissionNamespaces.value.filter((namespace) => allowed.has(namespace))
}

function atomicRequestForDraft(draft: AdminAuthorizationDraft): AdminAuthorizationRequest | null {
  if (draft.kind === 'assign-role' || draft.kind === 'unassign-role') {
    return {
      targetUserId: draft.targetUserId,
      action: {
        kind: draft.kind === 'assign-role' ? 'role.assign' : 'role.revoke',
        roleId: draft.roleId,
      },
      admissionChanges: draft.kind === 'assign-role'
        ? draft.admissionNamespaces.map((namespace) => ({ namespace, enabled: true }))
        : [],
    }
  }
  if (draft.kind !== 'enable-admission' && draft.kind !== 'disable-admission') return null
  const namespace = draft.admissionNamespaces[0]?.trim() || ''
  if (!namespace) return null
  return {
    targetUserId: draft.targetUserId,
    action: { kind: 'admission.set' },
    admissionChanges: [{ namespace, enabled: draft.kind === 'enable-admission' }],
  }
}

function beginAtomicDraft(draft: AdminAuthorizationDraft): void {
  const request = atomicRequestForDraft(draft)
  if (!request) return
  authorizationOutcomeText.value = ''
  authorizationPhrase.value = ''
  authorizationFaultCode = ''
  submittedRequest.value = null
  authorizationDraft.value = draft
  void previewAtomic(request)
}

function requestRoleMembership(
  action: 'assign' | 'unassign',
  roleId: string,
  openedAdmissionNamespaces?: readonly string[],
): void {
  if (authorizationPanelHeld.value || authorizationDetached.value) return
  if (!access.value || !roleSnapshotReady.value || busy.value || authorizationBusy.value) return
  const requestedRoleId = roleId.trim()
  if (!requestedRoleId) return
  if (!currentPrincipalId()) {
    setStatus(AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    return
  }
  const role = catalogRole(requestedRoleId)
  const permissions = membershipPermissionFact(requestedRoleId)
  const opened = action === 'assign'
    ? [...(openedAdmissionNamespaces ?? checkedRoleAssignNamespaces())]
    : undefined
  beginAtomicDraft(buildRoleMembershipAuthorization({
    action,
    userId: access.value.user.id,
    userName: userDisplayName(access.value.user),
    roleId: requestedRoleId,
    roleName: role ? roleTitleFromCatalog(role) : roleIdTitle(requestedRoleId),
    permissionCodes: permissions.codes,
    permissionKnown: permissions.known,
    expectedUpdatedAt: nonEmptyUpdatedAt(role),
    heldRoleIds: access.value.roles,
    heldRolesKnown: true,
    namespacesByRoleId: namespacesByRoleId(),
    dropdownRoleId: selectedRoleId.value,
    ...(opened !== undefined ? { openedAdmissionNamespaces: opened } : {}),
  }))
}

function requestAdmissionEnable(admission: NamespaceAdmission): void {
  if (authorizationPanelHeld.value || authorizationDetached.value) return
  if (!access.value || busy.value || authorizationBusy.value) return
  if (!currentPrincipalId()) {
    setStatus(AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    return
  }
  beginAtomicDraft(buildAdmissionEnableAuthorization({
    userId: access.value.user.id,
    userName: userDisplayName(access.value.user),
    namespace: admission.namespace,
    roleIds: access.value.roles,
    catalogPermissionsByRoleId: catalogPermissionsByRoleId(),
    dropdownRoleId: selectedRoleId.value,
  }))
}

function requestAdmissionDisable(admission: NamespaceAdmission): void {
  if (authorizationPanelHeld.value || authorizationDetached.value) return
  if (!access.value || busy.value || authorizationBusy.value) return
  if (!currentPrincipalId()) {
    setStatus(AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    return
  }
  beginAtomicDraft(buildAdmissionDisableAuthorization({
    userId: access.value.user.id,
    userName: userDisplayName(access.value.user),
    namespace: admission.namespace,
    roleIds: access.value.roles,
    catalogPermissionsByRoleId: catalogPermissionsByRoleId(),
    dropdownRoleId: selectedRoleId.value,
  }))
}

function memberAdmissionFromData(data: Record<string, unknown> | undefined): MemberAdmission {
  return {
    ...(data as MemberAdmission),
    namespaceAdmissions: normalizeNamespaceAdmissions(data?.namespaceAdmissions),
    organizations: normalizeMemberOrganizations(data?.organizations),
    localProfileDepartments: normalizeLocalProfileDepartments(data?.localProfileDepartments),
  }
}

async function readMemberAdmissionOrThrow(userId: string): Promise<MemberAdmission> {
  const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/member-admission`)
  const payload = await readJson(response)
  if (!response.ok || payload.ok !== true) {
    throw new Error(displayedApiError(payload, '成员准入回读失败'))
  }
  return memberAdmissionFromData(payload.data as Record<string, unknown> | undefined)
}

function updateNamespaceAdmission(admission: NamespaceAdmission, enabled: boolean): void {
  if (!access.value || busy.value || authorizationBusy.value || authorizationPanelHeld.value) return
  if (enabled) requestAdmissionEnable(admission)
  else requestAdmissionDisable(admission)
}

async function updateDingTalkGrant(enabled: boolean): Promise<void> {
  if (!access.value || access.value.user.id !== selectedUserId.value) return
  const token = currentMemberToken()
  if (enabled && !canEnableDingTalkGrant(dingtalkAccess.value)) {
    setMemberStatus(token, '当前钉钉身份缺少 openId：暂时拿不到该成员的 openId，暂不能开通钉钉扫码。', 'error')
    return
  }
  claimMemberBusy(token)
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(token.userId)}/dingtalk-grant`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    })
    const payload = await readJson(response)
    if (!memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '更新钉钉登录状态失败'))
    }
    if (!dingTalkPayloadMatches(payload.data, token.userId)) {
      setMemberStatus(token, '更新钉钉登录状态失败', 'error')
      return
    }

    dingtalkAccess.value = payload.data as DingTalkAccess
    if (memberAdmission.value?.userId === token.userId) {
      memberAdmission.value = {
        ...memberAdmission.value,
        dingtalk: dingtalkAccess.value,
      }
    }
    setMemberStatus(token, enabled ? '已开通该用户的钉钉扫码登录' : '已关闭该用户的钉钉扫码登录')
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '更新钉钉登录状态失败', 'error')
  } finally {
    releaseMemberBusy(token)
  }
}

async function bulkUpdateDingTalkGrants(enabled: boolean): Promise<void> {
  const userIds = Array.from(new Set(selectedUserIds.value)).filter((userId) => userId.length > 0)
  if (userIds.length === 0) return

  bulkBusy.value = true
  try {
    const response = await apiFetch('/api/admin/users/dingtalk-grants/bulk', {
      method: 'POST',
      body: JSON.stringify({
        userIds,
        enabled,
      }),
    })
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '批量更新钉钉扫码失败'))
    }

    await loadUsers()
    if (selectedUserId.value && userIds.includes(selectedUserId.value)) {
      await Promise.all([
        loadDingTalkAccess(selectedUserId.value),
        loadMemberAdmission(selectedUserId.value),
      ])
    }
    setStatus(enabled ? `已批量开通 ${userIds.length} 个用户的钉钉扫码` : `已批量关闭 ${userIds.length} 个用户的钉钉扫码`)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '批量更新钉钉扫码失败', 'error')
  } finally {
    bulkBusy.value = false
  }
}

async function bulkDisableMissingOpenIdDingTalkGrants(): Promise<void> {
  const userIds = screeningUsersMissingOpenIdWithGrant.value.map((user) => user.id)
  if (userIds.length === 0) {
    setStatus('当前筛选结果中没有已开通钉钉扫码的缺 OpenID 用户', 'error')
    return
  }

  bulkBusy.value = true
  try {
    const response = await apiFetch('/api/admin/users/dingtalk-grants/bulk', {
      method: 'POST',
      body: JSON.stringify({
        userIds,
        enabled: false,
      }),
    })
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '批量关闭缺 OpenID 钉钉扫码失败'))
    }

    await loadUsers()
    if (selectedUserId.value && userIds.includes(selectedUserId.value)) {
      await Promise.all([
        loadDingTalkAccess(selectedUserId.value),
        loadMemberAdmission(selectedUserId.value),
      ])
    }
    setStatus(`已批量关闭 ${userIds.length} 个缺 OpenID 用户的钉钉扫码`)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '批量关闭缺 OpenID 钉钉扫码失败', 'error')
  } finally {
    bulkBusy.value = false
  }
}

function bulkAdmissionUserIds(): string[] {
  return Array.from(new Set(selectedUserIds.value)).filter((userId) => userId.length > 0)
}

function bulkAdmissionLiveFingerprint(): string {
  return JSON.stringify({
    namespace: selectedNamespace.value.trim(),
    userIds: bulkAdmissionUserIds(),
  })
}

function requestBulkNamespaceEnable(): void {
  if (bulkBusy.value) return
  const namespace = selectedNamespace.value.trim()
  const userIds = bulkAdmissionUserIds()
  if (!namespace || userIds.length === 0) return
  cancelRoleReplacement()
  const targets = userIds.map((userId) => {
    const listed = selectedUsers.value.find((user) => user.id === userId)
      || users.value.find((user) => user.id === userId)
    return { userId, label: listed?.name || listed?.email || userId }
  })
  bulkAdmissionPreview.value = {
    namespace,
    userIds,
    targets,
    fingerprint: bulkAdmissionLiveFingerprint(),
  }
  bulkConfirm.value = 'namespace'
}

async function submitBulkNamespaceEnable(): Promise<void> {
  const preview = bulkAdmissionPreview.value
  if (!preview || bulkNamespaceConfirmDisabled.value || bulkBusy.value) return
  if (preview.fingerprint !== bulkAdmissionLiveFingerprint()) {
    bulkAdmissionPreview.value = null
    bulkConfirm.value = null
    return
  }
  const namespace = preview.namespace
  const userIds = [...preview.userIds]
  bulkAdmissionPreview.value = null
  bulkConfirm.value = null
  bulkBusy.value = true
  try {
    const response = await apiFetch(`/api/admin/users/namespaces/${encodeURIComponent(namespace)}/admission/bulk`, {
      method: 'POST',
      body: JSON.stringify({ userIds, enabled: true }),
    })
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '批量更新插件使用失败'))
    }
    const mismatches: string[] = []
    let detailAdmission: MemberAdmission | null = null
    let detailToken: MemberToken | null = null
    for (const userId of userIds) {
      const admission = await readMemberAdmissionOrThrow(userId)
      const enabled = admission.userId === userId
        && admission.namespaceAdmissions.some((item) => item.namespace === namespace && item.enabled === true)
      if (!enabled) mismatches.push(userId)
      if (userId === selectedUserId.value && admission.userId === userId) {
        detailAdmission = admission
        detailToken = currentMemberToken()
      }
    }
    if (mismatches.length > 0) {
      if (detailAdmission && detailToken && memberTokenCurrent(detailToken) && detailAdmission.userId === detailToken.userId) {
        memberAdmission.value = detailAdmission
      }
      setStatus(`插件使用回读未显示「${namespace}」已对所选用户开通，本次未记为成功。`, 'error')
      return
    }
    if (detailAdmission && detailToken && memberTokenCurrent(detailToken) && detailAdmission.userId === detailToken.userId) {
      const snapshot = await fetchUserAccessOrThrow(detailToken.userId)
      // A late read must not land on a newer selection, including A → B → A.
      if (memberTokenCurrent(detailToken)) {
        if (!assignAccessSnapshot(detailToken, snapshot)) {
          memberAdmission.value = detailAdmission
          access.value = null
          setStatus('生效权限回读与当前用户不一致，本次插件使用未记为成功。', 'error')
          return
        }
        memberAdmission.value = detailAdmission
      }
    }
    await loadUsers()
    await refreshCurrentDetailMemberAdmissionIfNeeded(userIds)
    setStatus(`已批量开通 ${namespace} 插件使用`)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '批量更新插件使用失败', 'error')
  } finally {
    bulkBusy.value = false
  }
}

async function bulkUpdateNamespaceAdmissions(enabled: boolean): Promise<void> {
  const userIds = bulkAdmissionUserIds()
  const namespace = selectedNamespace.value.trim()
  if (userIds.length === 0 || !namespace || enabled) return

  bulkBusy.value = true
  try {
    const response = await apiFetch(`/api/admin/users/namespaces/${encodeURIComponent(namespace)}/admission/bulk`, {
      method: 'POST',
      body: JSON.stringify({
        userIds,
        enabled,
      }),
    })
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '批量更新插件使用失败'))
    }

    await loadUsers()
    await refreshCurrentDetailMemberAdmissionIfNeeded(userIds)
    setStatus(`已批量关闭 ${namespace} 插件使用`)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '批量更新插件使用失败', 'error')
  } finally {
    bulkBusy.value = false
  }
}

function buildAttendanceOnboardingTarget(user: ManagedUser | undefined): AttendanceOnboardingTarget | null {
  if (!user?.id) return null
  return {
    id: user.id,
    name: String(user.name || user.username || user.email || user.id),
    employeeNo: String(user.employeeNo || ''),
    department: String(user.department || ''),
    position: String(user.position || ''),
    hireDate: String(user.hireDate || ''),
  }
}

function buildAttendanceAdminSectionLocation(sectionId: string): string {
  const params = new URLSearchParams({
    tab: 'admin',
    section: sectionId,
  })
  const target = createdAttendanceOnboardingTarget.value
  if (target?.id) params.set('userId', target.id)
  const query = target?.employeeNo || target?.name || target?.id || ''
  if (query) params.set('q', query)
  return `/attendance?${params.toString()}`
}

async function commitCreateUser(draft: AdminAuthorizationDraft, creation: InviteCreation): Promise<void> {
  const { session } = creation
  createdTemporaryPassword.value = ''
  createdInviteMessage.value = ''
  createdOnboarding.value = null
  createdAttendanceResult.value = ''
  createdAttendanceOnboardingTarget.value = null
  try {
    const response = await apiFetch('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(draft.createPayload || {}),
      assertSession: checkInviteRequest(session),
    })
    const payload = await readJson(response)
    if (!inviteStillCurrent(session)) return
    if (!response.ok || payload.ok !== true) {
      const errorPayload = payload.error as Record<string, unknown> | undefined
      // Known validation codes render Chinese copy; anything else keeps the server message.
      const localizedError = describeCreateUserError(errorPayload, 'zh')
      if (localizedError) throw new Error(localizedError)
      const shared = adminAccessRefusalMessage(errorPayload)
      if (shared) throw new Error(shared)
      const detailText = Array.isArray(errorPayload?.details) ? `：${(errorPayload?.details as string[]).join('；')}` : ''
      throw new Error(String(errorPayload?.message || '创建用户失败') + detailText)
    }

    access.value = payload.data as UserAccess
    creation.createdUserId = access.value.user.id
    syncProfileDraftFromAccess()
    selectedUserId.value = access.value.user.id
    retainedSelectionId.value = access.value.user.id
    detailOpen.value = true
    createdTemporaryPassword.value = String((payload.data as Record<string, unknown>).temporaryPassword || '')
    createdOnboarding.value = ((payload.data as Record<string, unknown>).onboarding as OnboardingPacket | undefined) || null
    createdInviteMessage.value = String(createdOnboarding.value?.inviteMessage || '')
    createdAttendanceOnboardingTarget.value = buildAttendanceOnboardingTarget(access.value.user)
    if (draft.createPayload?.onboardingMode === 'create') inviteNote.value = ''
    createdAttendanceResult.value = '账号已创建，考勤开通结果待核对。'
    createForm.value = emptyCreateForm()
    createAdmissionNamespaces.value = []
    employeeAttendanceChoice.value = null
    await Promise.all([loadUsers(creation), loadInviteRecords(creation.createdUserId, creation), loadMemberAdmission(creation.createdUserId, creation)])
    if (!inviteStillCurrent(session)) return
    if (draft.createPayload?.onboardingMode === 'invite' && !createdOnboarding.value?.acceptInviteUrl) {
      setStatus(missingInviteLinkMessage, 'error')
    } else {
      setStatus(draft.createPayload?.onboardingMode === 'invite' ? '邀请已生成，请复制邀请文案发给对方。' : '用户已创建')
    }
  } catch (error) {
    if (inviteStillCurrent(session)) setStatus(error instanceof Error ? error.message : '创建用户失败', 'error')
  }
}

async function revokeInvite(record: InviteLedgerRecord): Promise<void> {
  const session = inviteSession
  if (!inviteStillCurrent(session) || !inviteRecords.value.includes(record)) return
  managementBusy.value = true
  try {
    const response = await apiFetch(`/api/admin/invites/${encodeURIComponent(record.id)}/revoke`, {
      method: 'POST', assertSession: checkInviteRequest(session),
    })
    const payload = await readJson(response)
    if (!inviteStillCurrent(session)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '撤销邀请失败'))
    }

    await loadInviteRecords(selectedUserId.value || undefined)
    if (inviteStillCurrent(session) && !inviteOpen.value) setInviteFeedback(`邀请已撤销：${record.email}`)
  } catch (error) {
    if (inviteStillCurrent(session) && !inviteOpen.value) setInviteFeedback(error instanceof Error ? error.message : '撤销邀请失败', 'error')
  } finally {
    managementBusy.value = false
  }
}

async function resendInvite(record: InviteLedgerRecord): Promise<void> {
  const session = inviteSession
  if (!inviteStillCurrent(session) || !inviteRecords.value.includes(record)) return
  managementBusy.value = true
  try {
    const response = await apiFetch(`/api/admin/invites/${encodeURIComponent(record.id)}/resend`, {
      method: 'POST', assertSession: checkInviteRequest(session),
    })
    const payload = await readJson(response)
    if (!inviteStillCurrent(session)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '重发邀请失败'))
    }

    if (!inviteOpen.value) {
      const data = payload.data as Record<string, unknown>
      createdOnboarding.value = (data.onboarding as OnboardingPacket | undefined) || null
    }
    await loadInviteRecords(selectedUserId.value || undefined)
    if (inviteStillCurrent(session) && !inviteOpen.value) setInviteFeedback(`邀请已重发：${record.email}`)
  } catch (error) {
    if (inviteStillCurrent(session) && !inviteOpen.value) setInviteFeedback(error instanceof Error ? error.message : '重发邀请失败', 'error')
  } finally {
    managementBusy.value = false
  }
}

let copyFeedbackVersion = 0
watch([inviteOpen, inviteTab, inviteNote, status], () => { copyFeedbackVersion++ }, { flush: 'sync' })

async function copyInviteMessage(): Promise<void> {
  if (!createdInviteMessage.value || !syncInviteSession()) return
  const session = inviteSession
  const version = ++copyFeedbackVersion
  const packet = createdOnboarding.value
  const note = onboardingMode.value === 'invite' ? inviteNote.value.trim() : ''
  const text = note ? `${createdInviteMessage.value}\n\n${note}` : createdInviteMessage.value
  const copied = await copyText(text)
  if (version !== copyFeedbackVersion || packet !== createdOnboarding.value || !inviteStillCurrent(session)) return
  const content = packet?.acceptInviteUrl ? '邀请文案' : '登录说明'
  const feedback = copied ? content + '已复制' : '复制' + content + '失败'
  if (onboardingMode.value === 'invite' && !packet?.acceptInviteUrl) {
    setStatus(feedback + '。' + missingInviteLinkMessage, 'error')
  } else {
    setStatus(feedback, copied ? 'info' : 'error')
  }
}

watch(selectedPreset, (preset) => {
  if (!preset) return
  createForm.value.role = preset.role
  createForm.value.roleId = preset.roleId || ''
}, { flush: 'sync' })

function clearConflictingPreset(): void {
  if (!createForm.value.roleId && selectedPreset.value?.roleId) createForm.value.presetId = ''
}

watch([
  () => createForm.value.defaultShiftId,
  () => createForm.value.hireDate,
  () => createForm.value.hireDateEdited,
], ([shiftId, hireDate, hireDateEdited], [previousShiftId]) => {
  const form = createForm.value
  // A partial native date can survive a reset to the same empty model value.
  if (!shiftId && previousShiftId) shiftStartRevision.value++
  if (!shiftId) form.shiftStartEdited = false
  if (!form.shiftStartEdited) form.defaultShiftStartDate = shiftId && hireDateEdited ? hireDate : ''
})

watch(namespaceOptions, (options) => {
  if (options.length === 0) {
    selectedNamespace.value = ''
    return
  }

  if (!selectedNamespace.value || !options.includes(selectedNamespace.value)) {
    selectedNamespace.value = options[0] || ''
  }
}, { immediate: true })

async function toggleUserStatus(): Promise<void> {
  if (!access.value || access.value.user.id !== selectedUserId.value) return
  const token = currentMemberToken()
  const nextActive = !access.value.user.is_active
  claimMemberBusy(token)
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(token.userId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive: nextActive }),
    })
    const payload = await readJson(response)
    if (!memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '更新用户状态失败'))
    }

    const snapshot = payload.data as UserAccess
    if (!assignAccessSnapshot(token, snapshot)) {
      setMemberStatus(token, '更新用户状态失败', 'error')
      return
    }
    await loadUsers()
    if (!memberTokenCurrent(token)) return
    await loadMemberAdmission(token.userId)
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, snapshot.user.is_active ? '账号已启用' : '账号已停用')
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '更新用户状态失败', 'error')
  } finally {
    releaseMemberBusy(token)
  }
}

async function resetPassword(): Promise<void> {
  if (!access.value || access.value.user.id !== selectedUserId.value) return
  const token = currentMemberToken()
  const requestedUserId = token.userId
  const intent = classifyManualTemporaryPassword(manualPassword.value)
  if (intent.kind === 'too-short') {
    passwordResetInlineError.value = ADMIN_TEMPORARY_PASSWORD_TOO_SHORT
    return
  }
  passwordResetInlineError.value = ''
  claimMemberBusy(token)
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(requestedUserId)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({
        password: intent.kind === 'submit' ? intent.password : undefined,
      }),
    })
    const payload = await readJson(response)
    if (!memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      const errorPayload = payload.error as { code?: unknown; message?: unknown } | undefined
      const inlineError = describeAdminResetPasswordInlineError(errorPayload)
      if (inlineError) {
        passwordResetInlineError.value = inlineError
        return
      }
      const shared = adminAccessRefusalMessage(errorPayload)
      if (shared) throw new Error(shared)
      throw new Error(String(errorPayload?.message || '重置密码失败'))
    }

    temporaryPassword.value = String((payload.data as Record<string, unknown> | undefined)?.temporaryPassword || '')
    manualPassword.value = ''
    passwordResetInlineError.value = ''
    setMemberStatus(token, '密码已重置')
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '重置密码失败', 'error')
  } finally {
    releaseMemberBusy(token)
  }
}

async function revokeSessions(): Promise<void> {
  if (!access.value || access.value.user.id !== selectedUserId.value) return
  const token = currentMemberToken()
  claimMemberBusy(token)
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(token.userId)}/revoke-sessions`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'admin-console-force-logout' }),
    })
    const payload = await readJson(response)
    if (!memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '强制下线失败'))
    }

    setMemberStatus(token, '该用户现有会话已失效')
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '强制下线失败', 'error')
  } finally {
    releaseMemberBusy(token)
  }
}

async function revokeSingleSession(sessionId: string): Promise<void> {
  if (!access.value || access.value.user.id !== selectedUserId.value) return
  const token = currentMemberToken()
  claimMemberBusy(token)
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(token.userId)}/sessions/${encodeURIComponent(sessionId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'admin-console-force-single-session-logout' }),
    })
    const payload = await readJson(response)
    if (!memberTokenCurrent(token)) return
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '踢下线失败'))
    }

    await loadUserSessions(token.userId)
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, '会话已踢下线')
  } catch (error) {
    if (!memberTokenCurrent(token)) return
    setMemberStatus(token, error instanceof Error ? error.message : '踢下线失败', 'error')
  } finally {
    releaseMemberBusy(token)
  }
}

function publishAuthorizationMessage(token: MemberToken, message: string, tone: 'info' | 'error'): void {
  if (!memberTokenCurrent(token)) return
  authorizationOutcomeText.value = message
  roleActionFeedback.value = { tone, message }
  setMemberStatus(token, message, tone)
}

function markAuthorizationDetached(reason: 'member' | 'principal'): void {
  authorizationDetached.value = true
  authorizationOutcomeText.value = reason === 'principal'
    ? AUTHORIZATION_PRINCIPAL_CHANGED_MESSAGE
    : AUTHORIZATION_MEMBER_CHANGED_MESSAGE
}

async function verifyAuthorizationLive(): Promise<boolean> {
  if (authorizationDetached.value) return false
  const principal = currentPrincipalId()
  if (!principal) return false
  const receipt = authorizationOperation.receipt.value
  if (!receipt || selectedUserId.value !== receipt.targetUserId) return false
  const generation = userAccessReadGeneration.value
  const targetId = receipt.targetUserId
  let snapshot: UserAccess
  let admission: MemberAdmission
  try {
    snapshot = await fetchUserAccessOrThrow(targetId)
    admission = await readMemberAdmissionOrThrow(targetId)
  } catch {
    return false
  }
  if (authorizationDetached.value || currentPrincipalId() !== principal) return false
  if (selectedUserId.value !== targetId || userAccessReadGeneration.value !== generation) return false
  if (!userAccessSnapshotMatches(snapshot, targetId) || admission.userId !== targetId) return false
  const agrees = authorizationLiveReadAgrees({
    action: receipt.action,
    roles: snapshot.roles,
    admissions: admission.namespaceAdmissions,
    impact: receipt.impact,
  })
  if (!agrees) return false
  access.value = snapshot
  memberAdmission.value = admission
  memberAdmissionLoadFailure.value = null
  syncProfileDraftFromAccess()
  return true
}

async function previewAtomic(request: AdminAuthorizationRequest): Promise<void> {
  const token: MemberToken = { userId: request.targetUserId, generation: userAccessReadGeneration.value }
  if (!memberTokenCurrent(token)) return
  if (!currentPrincipalId()) {
    setStatus(AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    return
  }
  authorizationFaultCode = ''
  beginAuthorizationFaultScope()
  const operationId = authorizationFaultSerial.value
  const targetUserId = request.targetUserId
  await authorizationOperation.preview(request)
  await authorizationOperation.whenSettled()
  if (!memberTokenCurrent(token)) return
  if (authorizationDetached.value || authorizationPanelHeld.value) return
  if (selectedUserId.value.trim() !== targetUserId || authorizationFaultSerial.value !== operationId) return
  const phase = authorizationOperation.phase.value
  const detail = authorizationOperation.detail.value
  if (phase === 'awaiting_confirmation' || phase === 'previewing') return
  if (phase === 'forbidden' || detail === 'no_access') {
    setMemberStatus(token, AUTHORIZATION_FORBIDDEN_MESSAGE, 'error')
    return
  }
  if (authorizationFaultCode === 'LAST_PLATFORM_ADMIN') {
    setMemberStatus(token, LAST_PLATFORM_ADMIN_MESSAGE, 'error')
    return
  }
  const sharedRefusal = adminAccessRefusalMessage({ code: authorizationFaultCode })
  if (sharedRefusal) {
    setMemberStatus(token, sharedRefusal, 'error')
    return
  }
  if (phase === 'validation_failed' && authorizationPreviewFailureIsCatalogChange(authorizationFaultCode)) {
    setMemberStatus(token, ROLE_VERSION_MISMATCH_MESSAGE, 'error')
    return
  }
  if (detail === 'preview_failed' || phase === 'idle' || phase === 'validation_failed') {
    setMemberStatus(token, describeAuthorizationPreviewFailure(authorizationFaultCode), 'error')
  }
}

async function finishCommittedAuthorization(token: MemberToken): Promise<void> {
  if (!memberTokenCurrent(token) || authorizationDetached.value) return
  if (authorizationOperation.phase.value !== 'committed') return
  if (authorizationVerifyingToken) return
  authorizationVerifyingToken = token
  try {
    await authorizationOperation.verify()
    await authorizationOperation.whenSettled()
  } finally {
    const owner = authorizationVerifyingToken
    if (owner && owner.generation === token.generation && owner.userId === token.userId) {
      authorizationVerifyingToken = null
    }
  }
  if (!memberTokenCurrent(token) || authorizationDetached.value) return
  const settledReceipt = authorizationOperation.receipt.value
  if (settledReceipt && settledReceipt.targetUserId !== token.userId) return
  if (settledReceipt && !memberPageCanVerifyAction(settledReceipt.action)) {
    foreignAuthorizationReceipt.value = true
    publishAuthorizationMessage(token, AUTHORIZATION_FOREIGN_RECEIPT_MESSAGE, 'error')
    return
  }
  if (authorizationOperation.verified.value) {
    const receipt = authorizationOperation.receipt.value
    const message = receipt
      ? describeVerifiedAuthorization({
        action: receipt.action,
        impact: receipt.impact,
        requestedAdmissionChanges: submittedRequest.value?.targetUserId === receipt.targetUserId
          ? submittedRequest.value.admissionChanges
          : null,
      })
      : AUTHORIZATION_NOT_CHECKED_MESSAGE
    publishAuthorizationMessage(token, message, 'info')
    await loadRoles()
    if (!memberTokenCurrent(token)) return
    await loadUsers()
    return
  }
  publishAuthorizationMessage(token, AUTHORIZATION_NOT_CHECKED_MESSAGE, 'error')
}

async function refreshRejectedAuthorizationReads(token: MemberToken): Promise<void> {
  try {
    const response = await apiFetch('/api/admin/roles')
    const payload = await readJson(response)
    if (response.ok && payload.ok === true && !authorizationDetached.value && memberTokenCurrent(token)) {
      const data = payload.data as { items?: RoleCatalogItem[] } | undefined
      roleCatalog.value = Array.isArray(data?.items) ? data.items : []
      roleCatalogFailed.value = false
    }
  } catch {
    // A failed catalog read must not replace the rejected outcome.
  }
  if (authorizationDetached.value || !memberTokenCurrent(token)) return
  try {
    const snapshot = await fetchUserAccessOrThrow(token.userId)
    if (authorizationDetached.value || !memberTokenCurrent(token)) return
    assignAccessSnapshot(token, snapshot)
  } catch {
    // Keep the snapshot already on screen. The rejected outcome stays frozen.
  }
}

async function settleAfterConfirm(token: MemberToken): Promise<void> {
  if (!memberTokenCurrent(token) || authorizationDetached.value) return
  const phase = authorizationOperation.phase.value
  if (phase === 'validation_failed') {
    if (authorizationFaultCode === 'LAST_PLATFORM_ADMIN') {
      access.value = null
      publishAuthorizationMessage(token, LAST_PLATFORM_ADMIN_MESSAGE, 'error')
      return
    }
    const sharedRefusal = adminAccessRefusalMessage({ code: authorizationFaultCode })
    if (sharedRefusal) {
      publishAuthorizationMessage(token, sharedRefusal, 'error')
      await refreshRejectedAuthorizationReads(token)
      if (!authorizationDetached.value) publishAuthorizationMessage(token, sharedRefusal, 'error')
      return
    }
    // The panel stays held. A rejected 409 does not open a new clickable preview.
    publishAuthorizationMessage(token, ROLE_VERSION_MISMATCH_MESSAGE, 'error')
    await refreshRejectedAuthorizationReads(token)
    if (!memberTokenCurrent(token) || authorizationDetached.value) return
    publishAuthorizationMessage(token, ROLE_VERSION_MISMATCH_MESSAGE, 'error')
    return
  }
  if (phase === 'forbidden') {
    publishAuthorizationMessage(token, AUTHORIZATION_FORBIDDEN_MESSAGE, 'error')
    return
  }
  if (phase === 'pending' || phase === 'unverified_no_read') {
    publishAuthorizationMessage(
      token,
      adminAccessRefusalMessage({ code: authorizationFaultCode }) || AUTHORIZATION_PENDING_MESSAGE,
      'error',
    )
    return
  }
  if (phase === 'committed') await finishCommittedAuthorization(token)
}

async function confirmAuthorization(): Promise<void> {
  const draft = authorizationDraft.value
  if (!draft || authorizationBusy.value || busy.value || authorizationPanelHeld.value) return
  if (draft.kind === 'create-user' && (!syncInviteSession() || unverifiedInviteMembership.value || unverifiedAttendance.value)) return
  if (draft.requiresTypedPhrase && authorizationPhrase.value !== draft.requiresTypedPhrase) return
  if (!adminAuthorizationStillCurrent(draft, liveAuthorizationFingerprint())) {
    clearAuthorization()
    return
  }
  if (draft.kind === 'create-user') {
    if (!validateOnboardingDates()) return
    const creation: InviteCreation = { session: inviteSession, readbacks: new AbortController(), createdUserId: null }
    interruptedInviteNotice.value = ''
    activeCreate.value = creation
    clearAuthorization()
    try {
      await commitCreateUser(draft, creation)
    } finally {
      if (activeCreate.value === creation) activeCreate.value = null
    }
    return
  }
  if (!currentPrincipalId()) {
    setStatus(AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    return
  }
  if (authorizationOperation.phase.value !== 'awaiting_confirmation') return
  const request = atomicRequestForDraft(draft)
  if (!request || request.targetUserId !== selectedUserId.value) return
  const token: MemberToken = { userId: request.targetUserId, generation: userAccessReadGeneration.value }
  if (!memberTokenCurrent(token)) return
  // Synchronous latch. The dialog stays mounted so a second click cannot pass through.
  memberAuthorizationBusy.value = true
  authorizationPanelHeld.value = true
  claimMemberBusy(token)
  submittedRequest.value = request
  authorizationFaultCode = ''
  beginAuthorizationFaultScope()
  try {
    await authorizationOperation.confirm()
    await authorizationOperation.whenSettled()
    if (!memberTokenCurrent(token)) return
    await settleAfterConfirm(token)
  } finally {
    memberAuthorizationBusy.value = false
    releaseMemberBusy(token)
  }
}

async function rereadAuthorization(): Promise<void> {
  const token = currentMemberToken()
  if (!memberTokenCurrent(token) || authorizationDetached.value) return
  const phase = authorizationOperation.phase.value
  if (phase === 'pending' || phase === 'unverified_no_read') {
    await authorizationOperation.lookup()
    await authorizationOperation.whenSettled()
    if (!memberTokenCurrent(token) || authorizationDetached.value) return
    if (authorizationOperation.phase.value === 'committed') {
      await finishCommittedAuthorization(token)
    }
    return
  }
  if (phase === 'committed') await finishCommittedAuthorization(token)
}

function closeAuthorizationPanel(): void {
  if (!authorizationDetached.value && authorizationOperation.phase.value === 'committing') return
  authorizationPanelHeld.value = false
  authorizationDetached.value = false
  submittedRequest.value = null
  suppressRecovery.value = true
  authorizationOutcomeText.value = ''
  clearAuthorization()
}

function presentRecoveredAuthorization(): void {
  if (suppressRecovery.value || authorizationPanelHeld.value || authorizationDetached.value) return
  if (authorizationDraft.value) return
  const phase = authorizationOperation.phase.value
  if (phase !== 'pending' && phase !== 'committed' && phase !== 'unverified_no_read') return
  const receipt = authorizationOperation.receipt.value
  foreignAuthorizationReceipt.value = Boolean(
    receipt
    && receipt.targetUserId === selectedUserId.value
    && !memberPageCanVerifyAction(receipt.action),
  )
  const targetId = receipt?.targetUserId || selectedUserId.value
  if (!targetId || targetId !== selectedUserId.value) return
  const draft = buildRecoveredAuthorizationDraft({
    receipt,
    userName: access.value && access.value.user.id === targetId ? userDisplayName(access.value.user) : targetId,
    dropdownRoleId: selectedRoleId.value,
    heldRoleIds: access.value && access.value.user.id === targetId ? access.value.roles : [],
    heldRolesKnown: Boolean(access.value && access.value.user.id === targetId),
    namespacesByRoleId: namespacesByRoleId(),
    catalogPermissionsByRoleId: catalogPermissionsByRoleId(),
  })
  authorizationPanelHeld.value = true
  authorizationDraft.value = draft
  if (phase === 'pending' || phase === 'unverified_no_read') {
    const code = boundAuthorizationFaultCode()
    const definite = definiteAuthorizationRefusal(code)
    const outcomeUnknown = code === 'USER_ACCESS_OUTCOME_UNKNOWN'
      ? adminAccessRefusalMessage({ code })
      : null
    const message = definite || outcomeUnknown || AUTHORIZATION_PENDING_MESSAGE
    authorizationOutcomeText.value = message
    setMemberStatus(currentMemberToken(), message, 'error')
  }
  if (phase === 'committed') void finishCommittedAuthorization(currentMemberToken())
}

function missingIdentityNoticeActive(): boolean {
  return statusScope.value === 'identity' && !authorizationPanelHeld.value
    && !authorizationDetached.value && !authorizationDraft.value
}

let identityReadGeneration = 0
async function refreshMissingIdentity(session: InviteSession): Promise<void> {
  const generation = ++identityReadGeneration
  // A read may finish after another switch, even back to the same account.
  // Retire only the switch notice. Never resume an authorization from this callback.
  try {
    const id = await auth.getCurrentUserId(false, { revalidate: true })
    if (!id || generation !== identityReadGeneration || !inviteStillCurrent(session)) return
    if (id !== currentPrincipalId() || !missingIdentityNoticeActive()) return
    authorizationPrincipalSeen = id
    setStatus('')
  } catch {
    // Keep the warning until a live identity is available.
  }
}

function syncAuthorizationIdentity(): void {
  const next = currentPrincipalId()
  const previous = authorizationPrincipalSeen
  const principalChanged = previous.length > 0 && next !== previous
  if (principalChanged) clearAuthorizationFaultBinding()
  if (principalChanged && authorizationPanelHeld.value) markAuthorizationDetached('principal')
  authorizationPrincipalSeen = next
  authorizationOperation.syncContext()
  if (!authorizationPanelHeld.value && principalChanged) {
    clearAuthorization()
    setStatus(next ? AUTHORIZATION_PRINCIPAL_CHANGED_MESSAGE : AUTHORIZATION_PRINCIPAL_MISSING_MESSAGE, 'error')
    if (!next) statusScope.value = 'identity'
    presentRecoveredAuthorization()
  } else if (!previous && next && missingIdentityNoticeActive()) {
    setStatus('')
  }
}

function onAuthorizationIdentitySignal(): void {
  const hadPrincipal = Boolean(authorizationPrincipalSeen)
  syncAuthorizationIdentity()
  syncInviteAndRefreshIdentity(hadPrincipal)
}

// The session subscriber can observe a ready organization before the page's storage event.
function syncInviteAndRefreshIdentity(hadPrincipal = false): void {
  const previousSession = inviteSession
  syncInviteSession()
  if ((hadPrincipal || previousSession !== inviteSession) && !authorizationPrincipalSeen
    && missingIdentityNoticeActive() && inviteStillCurrent(inviteSession)) {
    void refreshMissingIdentity(inviteSession)
  }
}

function assignRole(): void {
  requestRoleMembership('assign', selectedRoleId.value)
}

function unassignRole(): void {
  requestRoleMembership('unassign', selectedRoleId.value)
}

function updateNamedRole(roleId: string, enabled: boolean): void {
  requestRoleMembership(enabled ? 'assign' : 'unassign', roleId, [])
}

function toggleRoleAssignAdmission(namespace: string, event: Event): void {
  if (authorizationPanelHeld.value || authorizationBusy.value) return
  const checked = event.target instanceof HTMLInputElement && event.target.checked
  const allowed = new Set(roleAssignAdmissionOffer.value.namespaces)
  const next = new Set(roleAssignAdmissionNamespaces.value.filter((item) => allowed.has(item)))
  if (checked && allowed.has(namespace)) next.add(namespace)
  else next.delete(namespace)
  roleAssignAdmissionNamespaces.value = [...next]
  const draft = authorizationDraft.value
  if (!draft || draft.kind !== 'assign-role' || draft.roleId !== selectedRoleId.value) return
  requestRoleMembership('assign', selectedRoleId.value)
}

async function saveUserProfile(): Promise<void> {
  if (busy.value || userProfileSavePending.value || !access.value || access.value.user.id !== selectedUserId.value) return
  profileFeedback.value = null
  const input = profileHireDateInput.value
  if (input?.willValidate && !input.validity.valid) {
    input.focus()
    input.reportValidity()
    return
  }
  const token = currentMemberToken()
  const session = captureInviteSession()
  const sameSession = () => sameInviteSession(session, captureInviteSession())
  const current = () => !inviteDisposed && memberTokenCurrent(token) && sameSession()
  const finish = profileWrites.begin(token.userId, sameSession)
  if (!finish) return
  profileFeedback.value = { token }
  const showFeedback = (message: string, saved = false) => {
    if (profileFeedback.value?.token === token && detailOpen.value && current()) {
      profileFeedback.value = { token, message, saved }
    }
  }
  profileSaveToken.value = token
  claimMemberBusy(token)
  // Snapshot the mobile we believed the server held when we rendered the
  // form; the backend uses this as a CAS witness on UPDATE so a concurrent
  // edit can't get silently overwritten.
  const baselineUserId = token.userId
  const baselineMobile = access.value.user.mobile ?? null
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(baselineUserId)}/profile`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: profileDraftName.value === (access.value.user.name || '') ? undefined : profileDraftName.value,
        mobile: profileDraftMobile.value,
        employeeNo: profileDraftEmployeeNo.value === (access.value.user.employeeNo || '') ? undefined : profileDraftEmployeeNo.value,
        // A roster edit may have changed the department since this form opened.
        department: profileDraftDepartment.value === (access.value.user.department || '') ? undefined : profileDraftDepartment.value,
        position: profileDraftPosition.value === (access.value.user.position || '') ? undefined : profileDraftPosition.value,
        hireDate: profileDraftHireDate.value === (access.value.user.hireDate || '') ? undefined : profileDraftHireDate.value,
        expectedMobile: baselineMobile,
      }),
    })
    const payload = await readJson(response)
    if (!current()) return
    if (response.status === 409) {
      const errorCode = (payload.error as Record<string, unknown> | undefined)?.code
      if (errorCode === 'PROFILE_MOBILE_CONFLICT') {
        try {
          const latestAccess = await fetchUserAccessOrThrow(baselineUserId)
          if (!current()) return
          if (!assignAccessSnapshot(token, latestAccess)) {
            showFeedback('手机号已变更，请刷新')
            setMemberStatus(token, '用户手机号已被其他操作更新，请刷新后重试', 'error')
            return
          }
          showFeedback('手机号已变更，请核对')
          const latest = latestAccess.user.mobile ?? null
          const latestLabel = latest === null || latest === '' ? '（空）' : latest
          setMemberStatus(token, `用户手机号已被其他操作更新为 ${latestLabel}，请确认最新值后重新保存`, 'error')
        } catch {
          // If the refresh itself failed we must not advertise a stale value
          // as the "latest" — it would mislead the admin about what the
          // backend currently holds.
          if (!current()) return
          showFeedback('手机号已变更，请刷新')
          setMemberStatus(token, '用户手机号已被其他操作更新，请刷新后重试', 'error')
        }
        return
      }
    }
    if (!response.ok || payload.ok !== true) {
      throw new Error(displayedApiError(payload, '更新用户资料失败'))
    }

    if (!assignAccessSnapshot(token, payload.data as UserAccess)) {
      showFeedback('请刷新确认保存结果')
      setMemberStatus(token, '更新用户资料失败', 'error')
      return
    }
    await loadUsers(undefined, { ...token, sameSession })
    if (!current()) return
    showFeedback('资料已保存', true)
    setMemberStatus(token, '用户资料已更新')
  } catch (error) {
    if (!current()) return
    showFeedback('请刷新确认保存结果')
    setMemberStatus(token, error instanceof Error ? error.message : '更新用户资料失败', 'error')
  } finally {
    finish()
    if (profileSaveToken.value === token) profileSaveToken.value = null
    releaseMemberBusy(token)
  }
}

function openBulkConfirm(kind: 'role' | 'department' | 'enable' | 'disable'): void {
  if (bulkConfirm.value === 'namespace') bulkAdmissionPreview.value = null
  if (kind === 'role') {
    const roleId = bulkRoleId.value.trim()
    if (!roleId || selectedUsers.value.length === 0 || bulkBusy.value) return
    const items = selectedUsers.value.map((user) => ({
      userId: user.id,
      email: user.email,
      roleId,
    }))
    bulkRoleFreezeKey = `${roleId}\n${selectedUserIds.value.join('\n')}`
    bulkConfirm.value = 'role'
    void openRoleReplacementPreview('bulk-role', items, roleId)
    return
  }
  cancelRoleReplacement()
  bulkConfirm.value = kind
}

function cancelBulkConfirm(): void {
  bulkConfirm.value = null
  bulkAdmissionPreview.value = null
  if (roleReplacementPreview.value?.source === 'bulk-role') cancelRoleReplacement()
}

function closeReimport(): void {
  reimportOpen.value = false
  updateIdentities.value = []
  if (roleReplacementPreview.value?.source === 'reimport') cancelRoleReplacement()
  reimportInputGeneration.value += 1
}

function openReimport(): void {
  dismissReimportOutcome()
  if (!reimportOpen.value) {
    reimportPreview.value = []
    reimportReady.value = false
  }
  reimportOpen.value = true
}

function storeBatchReport(report: StoredBatchReport | null, source: 'invite' | 'other'): void {
  batchReport.value = report
  batchReportFromInvite.value = source === 'invite' && report !== null
}

function cancelRoleReplacement(): void {
  rolePreviewToken += 1
  roleReplacementPreview.value = null
}

function onRoleReplacementPhrase(event: Event): void {
  const preview = roleReplacementPreview.value
  if (!preview || !(event.target instanceof HTMLInputElement)) return
  roleReplacementPreview.value = { ...preview, phrase: event.target.value }
}

function permissionPreviewForRole(roleId: string): { known: boolean; codes: string[] } {
  return catalogPermissionCodesForRoles([roleId], catalogPermissionsByRoleId())
}

function admissionEffectForReplacement(currentRoleIds: string[] | null, nextRoleId: string): string {
  if (!currentRoleIds) return '目前看不出这次会不会关闭插件使用。'
  const removed = currentRoleIds.filter((roleId) => roleId !== nextRoleId)
  if (removed.length === 0) return '按目前读到的角色，这次不会撤销其他角色，也不会因此关闭插件使用。'
  const namespaces = new Set<string>()
  const optOutNotes: string[] = []
  for (const roleId of removed) {
    const effect = admissionChangesForRevoke(roleId, [roleId, nextRoleId], namespacesByRoleId())
    if (!effect.known) return '目前看不出这次会不会关闭插件使用。'
    for (const change of effect.changes) {
      if (change.effect === 'may-close') namespaces.add(change.namespace)
      if (change.effect === 'source-opt-out') optOutNotes.push(`${describeAdmissionChange(change)}。`)
    }
  }
  const closeSentence = namespaces.size === 0
    ? '按目前的角色目录，这次不会关闭插件使用。'
    : `如果没有其他角色仍覆盖这些范围，可能会关闭插件使用：${[...namespaces].join('、')}。`
  return `${closeSentence}${optOutNotes.join('')}`
}

async function readTargetAuthority(userId: string): Promise<{ roleIds: string[] | null; holdsPlatformAdmin: boolean | null }> {
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/access`)
    const payload = await readJson(response)
    if (!response.ok || payload.ok !== true || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
      return { roleIds: null, holdsPlatformAdmin: null }
    }
    const data = payload.data as Record<string, unknown>
    const user = data.user && typeof data.user === 'object' && !Array.isArray(data.user)
      ? data.user as Record<string, unknown>
      : null
    if (!user || user.id !== userId) return { roleIds: null, holdsPlatformAdmin: null }
    const explicitAdmin = data.isAdmin === true || user.is_admin === true || user.role === 'admin'
    const roles = Array.isArray(data.roles) && data.roles.every((item) => typeof item === 'string')
      ? data.roles as string[]
      : null
    if (!roles) return { roleIds: null, holdsPlatformAdmin: explicitAdmin ? true : null }
    return { roleIds: roles, holdsPlatformAdmin: roles.includes('admin') || explicitAdmin }
  } catch {
    return { roleIds: null, holdsPlatformAdmin: null }
  }
}

async function openRoleReplacementPreview(
  source: 'bulk-role' | 'reimport',
  items: Array<Record<string, unknown>>,
  capturedRoleId: string,
): Promise<void> {
  const token = ++rolePreviewToken
  const fingerprintAtStart = source === 'reimport' ? reimportRoleFingerprint() : ''
  const capturedUserIds = items.map((item) => String(item.userId || '')).filter(Boolean)
  const roleItems = items.filter((item) => typeof item.roleId === 'string' && item.roleId.trim().length > 0)
  const targets: RoleReplacementTarget[] = []
  for (const item of roleItems) {
    if (token !== rolePreviewToken) return
    const userId = String(item.userId || '')
    const nextRoleId = String(item.roleId || '').trim()
    if (!userId || !nextRoleId) continue
    const authority = await readTargetAuthority(userId)
    if (token !== rolePreviewToken) return
    if (source === 'bulk-role' && (bulkRoleId.value.trim() !== capturedRoleId || selectedUserIds.value.join('\n') !== capturedUserIds.join('\n'))) {
      if (token === rolePreviewToken && bulkConfirm.value === 'role') bulkConfirm.value = null
      return
    }
    const permissions = permissionPreviewForRole(nextRoleId)
    const listed = selectedUsers.value.find((user) => user.id === userId)
      || users.value.find((user) => user.id === userId)
    targets.push({
      userId,
      label: listed?.name || listed?.email || userId,
      nextRoleId,
      permissionCodes: permissions.codes,
      permissionsKnown: permissions.known,
      admissionEffect: admissionEffectForReplacement(authority.roleIds, nextRoleId),
      holdsPlatformAdmin: authority.holdsPlatformAdmin,
    })
  }
  if (token !== rolePreviewToken || targets.length === 0) return
  if (source === 'reimport' && reimportRoleFingerprint() !== fingerprintAtStart) return
  const requiresTypedPhrase = targets.some((target) => target.nextRoleId !== 'admin' && target.holdsPlatformAdmin !== false)
  roleReplacementPreview.value = {
    source,
    items: items.map((item) => ({ ...item })),
    targets,
    requiresTypedPhrase,
    phrase: '',
    capturedUserIds,
    capturedRoleId,
    fingerprint: source === 'reimport' ? reimportRoleFingerprint() : '',
  }
}

function roleReplacementStillFrozen(preview: RoleReplacementPreview): boolean {
  if (preview.source === 'bulk-role') {
    return bulkConfirm.value === 'role'
      && bulkRoleId.value.trim() === preview.capturedRoleId
      && selectedUserIds.value.join('\n') === preview.capturedUserIds.join('\n')
  }
  return reimportOpen.value
    && preview.fingerprint.length > 0
    && preview.fingerprint === reimportRoleFingerprint()
}

async function submitRoleReplacement(): Promise<void> {
  const preview = roleReplacementPreview.value
  if (!preview || roleReplacementConfirmDisabled.value) return
  if (!roleReplacementStillFrozen(preview)) {
    cancelRoleReplacement()
    if (preview.source === 'bulk-role') bulkConfirm.value = null
    return
  }
  const items = preview.items.map((item) => ({ ...item }))
  const source = preview.source
  cancelRoleReplacement()
  if (source === 'bulk-role') bulkConfirm.value = null
  await postUserBatchUpdate(
    items,
    source === 'reimport' ? false : undefined,
    { reimport: source === 'reimport' },
  )
}

function batchReportFromPayload(
  payload: Record<string, unknown>,
  responseOk: boolean,
): { successCount: number; failureCount: number; results: Array<Record<string, unknown>>; dryRun?: boolean } {
  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data as { successCount?: number; failureCount?: number; results?: Array<Record<string, unknown>>; dryRun?: boolean }
    : {}
  if (!responseOk || payload.ok !== true) {
    const error = payload.error as { message?: string; details?: { results?: Array<Record<string, unknown>>; successCount?: number; failureCount?: number } } | undefined
    if (error?.details?.results) {
      return {
        successCount: error.details.successCount || 0,
        failureCount: error.details.failureCount || error.details.results.length,
        results: error.details.results,
      }
    }
    throw new Error(adminAccessRefusalMessage(error) || error?.message || '批量操作失败')
  }
  return {
    successCount: data.successCount || 0,
    failureCount: data.failureCount || 0,
    results: Array.isArray(data.results) ? data.results : [],
    dryRun: data.dryRun,
  }
}

async function readBatchPayload(response: Response): Promise<{ successCount: number; failureCount: number; results: Array<Record<string, unknown>>; dryRun?: boolean }> {
  return batchReportFromPayload(await readJson(response), response.ok)
}

async function rowsFromUpload(file: File): Promise<Array<Record<string, string>>> {
  if (file.name.toLowerCase().endsWith('.xlsx')) {
    const xlsx = await import('xlsx')
    const book = xlsx.read(await file.arrayBuffer(), { type: 'array', dateNF: 'yyyy-mm-dd' })
    const sheet = book.Sheets[(book.Sheets['用户'] ? '用户' : book.SheetNames[0]) || '']
    const matrix = xlsx.utils.sheet_to_json<(string | number | null)[]>(sheet, { header: 1, raw: false })
    if (!matrix.length) return []
    const headers = (matrix[0] || []).map((cell) => String(cell || '').trim())
    checkOpenIdSheet(sheet, headers, xlsx.utils)
    return matrix.slice(1).filter((line) => line.some((cell) => String(cell || '').trim())).map((line) => {
      const record: Record<string, string> = {}
      headers.forEach((header, index) => {
        record[header] = String(line[index] ?? '').trim()
      })
      return record
    })
  }
  const text = typeof file.text === 'function'
    ? await file.text()
    : await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
      reader.readAsText(file)
    })
  return parseCsv(text)
}

// A manual retry can replace the initial read while we load a workbook or a member list.
function latestDownloadPresets(session: InviteSession) {
  return inviteStillCurrent(session) && accessPresetsReady
}

async function downloadImportTemplate(kind: 'csv' | 'xlsx'): Promise<void> {
  if (!syncInviteSession()) return
  const session = inviteSession
  const [profileComplete, rolesLoaded, presetsLoaded] = await Promise.all([
    loadProfileOptions(session), loadRoles(session), accessPresetsReady ?? loadAccessPresets(),
    loadAttendanceOnboardingOptions(session), loadAttendanceOrgOptions(session),
  ])
  if (!presetsLoaded || !inviteStillCurrent(session)) return
  const xlsx = kind === 'xlsx' ? await import('xlsx').catch(() => null) : null
  if (!(await latestDownloadPresets(session)) || !inviteStillCurrent(session)) return
  const reference = [
    ['填写说明', '在用户列填写，每行一人；邮箱必填。姓名留空将使用邮箱前缀。'],
    ['填写说明', '手机号、员工号及日期建议设为文本。日期格式 YYYY-MM-DD。'],
    ['填写说明', '部门、岗位可复制已有值或填写新值。角色、考勤组、班次可填名称或 ID；重名时请复制 ID。'],
    ['填写说明', '选择考勤组或班次会加入其所属组织。班次生效日期留空取入职日期，再留空取当天（UTC）。'],
    ['填写说明', '批量创建生成随机临时密码，插件默认关闭。密码请在创建后单独交付。'],
    ['填写说明', '需要加入内部通讯录时，可从参考中复制所属组织。仅填写部门不会建立组织成员关系。'],
    ...(openIdReviewEnabled.value ? [['钉钉 OpenID', '选填文本。新员工开户请留空。填入此列只复核已有成员的登录身份，需逐人确认及本人扫码。']] : []),
    ...attendanceOrgOptions.value.map(value => ['所属组织', value, value]),
    ...profileOptions.value.departments.map(value => ['部门', value, value]),
    ...profileOptions.value.positions.map(value => ['岗位', value, value]),
    ...(rolesLoaded ? roleCatalog.value : []).map(role => ['分配角色', role.name, role.id]),
    ...attendanceGroups.value.map(group => ['考勤组', group.name, group.id, group.orgId]),
    ...attendanceShifts.value.map(shift => ['默认班次', shift.name, shift.id, shift.orgId]),
  ]
  if (attendanceOrgOptionsFailed.value) reference.push(['所属组织', '组织列表暂不可用，请刷新后重新下载。'])
  if (!profileComplete) reference.push(['部门与岗位', '目录暂不可用。请手动填写部门和岗位。'])
  if (!rolesLoaded) reference.push(['角色', '角色目录暂不可用，请刷新后重新下载。'])
  if (attendanceSetupLoadError.value) reference.push(['考勤', attendanceSetupLoadError.value])
  const downloadCsv = () => {
    downloadText('user-import-template.csv', buildImportTemplateCsv(reference, openIdReviewEnabled.value), 'text/csv;charset=utf-8')
    if (kind === 'xlsx') setStatus('Excel 模板暂不可用，已改为下载 CSV', 'error')
  }
  if (!xlsx) { downloadCsv(); return }
  try {
    const book = xlsx.utils.book_new()
    const sheet = buildImportSheet(xlsx.utils, openIdReviewEnabled.value)
    xlsx.utils.book_append_sheet(book, sheet, '用户')
    const guide = xlsx.utils.aoa_to_sheet([['类别', '名称或说明', '填写值', '所属组织'], ...reference])
    guide['!cols'] = [{ wch: 16 }, { wch: 86 }, { wch: 40 }, { wch: 22 }]
    xlsx.utils.book_append_sheet(book, guide, '填写参考')
    xlsx.writeFile(book, 'user-import-template.xlsx')
  } catch {
    if (inviteStillCurrent(session)) downloadCsv()
  }
}

async function onImportFile(event: Event): Promise<void> {
  if (!syncInviteSession()) return
  const session = inviteSession
  const input = event.target
  if (!(input instanceof HTMLInputElement) || !input.files?.[0]) return
  const file = input.files[0]
  if (openIdFileError === 'invite') setStatus('')
  const generation = importInputGeneration.value + 1
  importInputGeneration.value = generation
  batchCreatePreview.value = null
  parsedImportRows.value = []
  importIdentities.value = []
  let rows: Array<Record<string, string>>
  try {
    rows = await rowsFromUpload(file)
  } catch (error) {
    if (!inviteStillCurrent(session) || generation !== importInputGeneration.value) return
    parsedImportRows.value = []
    input.value = ''
    const message = error instanceof Error && error.message.trim() ? error.message : '读取文件失败'
    setStatus(message, 'error')
    if (error instanceof OpenIdImportError) openIdFileError = 'invite'
    return
  }
  if (!inviteStillCurrent(session) || generation !== importInputGeneration.value) return
  const limitMessage = describeImportLimitExceeded(normalizeImportRows(rows).length)
  storeBatchReport(null, 'other')
  input.value = ''
  if (limitMessage) {
    parsedImportRows.value = []
    setStatus(limitMessage, 'error')
    return
  }
  const split = splitOpenIdRows(rows, users.value)
  if (split.reviews.length && !openIdReviewEnabled.value) {
    setStatus(reviewUnavailable, 'error')
    openIdFileError = 'invite'
    return
  }
  importIdentities.value = split.reviews
  rows = split.ordinary
  parsedImportRows.value = validateImportRows(normalizeImportRows(rows), knownRoleIds.value, {
    roleId: roleCatalog.value, attendanceGroupId: attendanceGroups.value, defaultShiftId: attendanceShifts.value,
  })
}

async function submitBatchCreate(items: Array<Record<string, unknown>>): Promise<void> {
  const limitMessage = describeImportLimitExceeded(items.length)
  if (limitMessage) {
    setStatus(limitMessage, 'error')
    return
  }
  const session = inviteSession
  const assertSession = checkInviteRequest(session)
  const creation: InviteCreation = { session, readbacks: new AbortController(), createdUserId: null, batch: true }
  interruptedInviteNotice.value = ''
  activeCreate.value = creation
  bulkBusy.value = true
  try {
    const extended = items.some(item => item.onboarding)
    const report = extended
      ? await importOnboardingRows(items, () => inviteStillCurrent(session), assertSession)
      : await readBatchPayload(await apiFetch('/api/admin/users/batch/create', {
        assertSession, method: 'POST', body: JSON.stringify({ items }),
      }))
    if (!inviteStillCurrent(session)) return
    storeBatchReport(report, 'invite')
    await loadUsers(creation)
    if (!inviteStillCurrent(session)) return
    setStatus(extended
      ? `批量创建完成，${importCounts(report)}`
      : `批量邀请完成：成功 ${report.successCount}，失败 ${report.failureCount}`)
  } catch (error) {
    if (inviteStillCurrent(session)) setStatus(error instanceof Error ? error.message : '批量邀请失败', 'error')
  } finally {
    if (activeCreate.value === creation) {
      activeCreate.value = null
      bulkBusy.value = false
    }
  }
}

function importCreateItems(): Array<Record<string, unknown>> {
  return importPreview.value.filter((row) => row.ok).map((row) => ({
    name: row.name || undefined,
    email: row.email,
    roleId: row.roleId || undefined,
    department: row.department || undefined,
    ...(row.orgId ? { orgId: row.orgId } : {}),
    ...(row.onboarding ? { onboarding: row.onboarding } : {}),
  }))
}

function pasteCreateItems(): Array<Record<string, unknown>> {
  return pastedEmailList.value.map((email) => ({
    email,
    roleId: pasteRoleId.value || undefined,
  }))
}

function batchCreateLiveFingerprint(): string {
  return JSON.stringify({
    scope: templateScope(),
    generation: importInputGeneration.value,
    importRows: importPreview.value.map((row) => ({
      index: row.index,
      email: row.email,
      name: row.name,
      roleId: row.roleId,
      department: row.department,
      orgId: row.orgId,
      onboarding: row.onboarding,
      ok: row.ok,
    })),
    pastedEmails: pasteEmails.value,
    pasteRoleId: pasteRoleId.value,
    roles: roleCatalogFingerprint(),
    capability: namespaceAdmissionCapability.value,
  })
}

function describeBatchCreateTarget(item: Record<string, unknown>): BatchCreateTarget {
  const roleId = typeof item.roleId === 'string' ? item.roleId : ''
  const role = roleId ? catalogRole(roleId) : undefined
  const fact = roleId ? membershipPermissionFact(roleId) : { known: true, codes: [] }
  const membership = (item.onboarding as ImportPreviewRow['onboarding'])?.attendanceOrgId
  return {
    orgId: membership || (typeof item.orgId === 'string' ? item.orgId : ''),
    email: typeof item.email === 'string' ? item.email : '',
    name: typeof item.name === 'string' ? item.name : '',
    roleId,
    roleName: role?.name || (roleId || '普通成员'),
    permissionCodes: fact.codes,
    permissionsKnown: fact.known,
    holdsPlatformAdmin: roleId === 'admin',
  }
}

function refuseBatchCreateUntilCapabilityReady(): boolean {
  if (namespaceAdmissionCapability.value === 'ready') return false
  if (namespaceAdmissionCapability.value === 'unavailable') {
    setStatus(EXPLICIT_ADMISSION_CREATE_UNAVAILABLE, 'error')
  }
  return true
}

function openBatchCreatePreview(source: 'import' | 'paste'): void {
  if (!syncInviteSession() || bulkBusy.value || refuseBatchCreateUntilCapabilityReady()) return
  const items = source === 'import' ? importCreateItems() : pasteCreateItems()
  if (items.length === 0) return
  const limitMessage = describeImportLimitExceeded(items.length)
  if (limitMessage) {
    setStatus(limitMessage, 'error')
    return
  }
  batchCreatePreview.value = {
    source,
    items,
    targets: items.map((item) => describeBatchCreateTarget(item)),
    fingerprint: batchCreateLiveFingerprint(),
  }
  const preview = batchCreatePreview.value
  const session = inviteSession
  const previous = document.activeElement
  void nextTick(() => {
    if (!inviteOpen.value || inviteTab.value !== source || batchCreatePreview.value !== preview || !inviteStillCurrent(session)) return
    if (document.activeElement !== previous && document.activeElement !== document.body) return
    const panel = batchPreviewPanel.value
    panel?.focus({ preventScroll: true })
    panel?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
  })
}

function cancelBatchCreatePreview(): void {
  const submit = batchCreatePreview.value?.source === 'paste' ? pasteSubmit : importSubmit
  batchCreatePreview.value = null
  submit.value?.focus()
}

function submitImport(): void {
  openBatchCreatePreview('import')
}

function submitPastedEmails(): void {
  openBatchCreatePreview('paste')
}

async function submitBatchCreatePreview(): Promise<void> {
  if (!syncInviteSession()) return
  const preview = batchCreatePreview.value
  if (!preview || creating.value || bulkBusy.value) return
  if (refuseBatchCreateUntilCapabilityReady() || preview.fingerprint !== batchCreateLiveFingerprint()) {
    batchCreatePreview.value = null
    return
  }
  const items = preview.items
  batchCreatePreview.value = null
  if (onboardingPanel.value) onboardingPanel.value.scrollTop = 0
  await submitBatchCreate(items)
}

function downloadFailedRows(): void {
  const failed = (batchReport.value?.results || []).filter((item) => item.ok !== true && item.code !== 'OUTCOME_UNKNOWN')
  const lines = [
    sanitizeCsvRow(['email', 'code', 'message']),
    ...failed.map((item) => sanitizeCsvRow([item.email, item.code, item.message])),
  ]
  downloadText('user-import-failed.csv', `${lines.join('\n')}\n`, 'text/csv;charset=utf-8')
}

async function copyAndClearBatchPasswords(): Promise<void> {
  const report = batchReport.value
  if (!report || copyingBatch.value === report || !syncInviteSession()) return
  const session = inviteSession
  const version = ++copyFeedbackVersion
  const lines = batchTemporaryPasswords.value.map((item) => `${item.email}\t${item.temporaryPassword}`)
  if (lines.length === 0) return
  copyingBatch.value = report
  const copied = await copyText(lines.join('\n'))
  if (copyingBatch.value === report) copyingBatch.value = null
  // Only the copied report can be cleared, even if its dialog is now closed.
  if (report !== batchReport.value || !inviteStillCurrent(session)) return
  if (copied) {
    batchReport.value = {
      ...report,
      results: report.results.map((item) => {
        const next = { ...item }
        delete next.temporaryPassword
        return next
      }),
    }
  }
  if (version !== copyFeedbackVersion) return
  if (copied) setStatus('临时密码已复制，并从页面上清除')
  else setStatus('复制失败，临时密码仍显示在页面上', 'error')
}

async function submitBulkConfirm(): Promise<void> {
  const kind = bulkConfirm.value
  bulkConfirm.value = null
  if (!kind || kind === 'role' || kind === 'namespace' || selectedUserIds.value.length === 0) return
  bulkBusy.value = true
  try {
    if (kind === 'enable' || kind === 'disable') {
      const response = await apiFetch('/api/admin/users/batch/disable', {
        method: 'POST',
        body: JSON.stringify({ userIds: selectedUserIds.value, isActive: kind === 'enable' }),
      })
      storeBatchReport(await readBatchPayload(response), 'other')
    } else {
      const items = selectedUsers.value.map((user) => ({
        userId: user.id,
        email: user.email,
        department: bulkDepartment.value,
      }))
      await postUserBatchUpdate(items, undefined, { manageBusy: false })
      return
    }
    await loadUsers()
    const completion = describeBatchCompletion('批量操作完成', batchReport.value)
    setStatus(completion, completion.includes(LAST_PLATFORM_ADMIN_MESSAGE) ? 'error' : 'info')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '批量操作失败', 'error')
  } finally {
    bulkBusy.value = false
  }
}

async function exportUsersForUpdate(): Promise<void> {
  if (!syncInviteSession()) return
  const session = inviteSession
  const [source, presetsLoaded] = await Promise.all([
    selectedUserIds.value.length > 0 ? selectedUsers.value : collectFilteredUsers(),
    accessPresetsReady ?? loadAccessPresets(),
  ])
  if (!presetsLoaded || !(await latestDownloadPresets(session)) || !inviteStillCurrent(session)) return
  downloadText('user-update.csv', buildUpdateExportCsv(source, openIdReviewEnabled.value), 'text/csv;charset=utf-8')
  setStatus(`已导出 ${source.length} 名用户，可修改后重新导入`)
}

function roleCatalogFingerprint(): string {
  return JSON.stringify(roleCatalog.value.map((role) => ({
    id: role.id,
    permissions: Object.prototype.hasOwnProperty.call(role, 'permissions') ? role.permissions : null,
    admissionNamespaces: Object.prototype.hasOwnProperty.call(role, 'admissionNamespaces') ? role.admissionNamespaces : null,
  })))
}

function reimportRoleFingerprint(): string {
  return JSON.stringify({
    generation: reimportInputGeneration.value,
    items: reimportItems(),
    roles: roleCatalogFingerprint(),
  })
}

async function onReimportFile(event: Event): Promise<void> {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || !input.files?.[0]) return
  const file = input.files[0]
  if (openIdFileError === 'reimport') setStatus('')
  input.value = ''
  reimportInputGeneration.value += 1
  const generation = reimportInputGeneration.value
  updateIdentities.value = []
  reimportPreview.value = []
  reimportReady.value = false
  reimportReceipt.value = null
  if (roleReplacementPreview.value?.source === 'reimport') cancelRoleReplacement()
  let rows: Array<Record<string, string>>
  try {
    rows = await rowsFromUpload(file)
  } catch (error) {
    if (generation !== reimportInputGeneration.value) return
    setReimportStatus(error instanceof OpenIdImportError ? error.message : '读取文件失败', 'error')
    if (error instanceof OpenIdImportError) openIdFileError = 'reimport'
    return
  }
  if (generation !== reimportInputGeneration.value) return
  const limitMessage = describeImportLimitExceeded(rows.length)
  if (limitMessage) {
    reimportPreview.value = []
    setReimportStatus(limitMessage, 'error')
    return
  }
  const split = splitOpenIdRows(rows, users.value)
  if (split.reviews.length && !openIdReviewEnabled.value) {
    setReimportStatus(reviewUnavailable, 'error')
    openIdFileError = 'reimport'
    return
  }
  updateIdentities.value = split.reviews
  rows = split.ordinary
  reimportPreview.value = previewUpdateRows(rows, users.value, knownRoleIds.value)
}

function reimportItems(): Array<Record<string, unknown>> {
  return reimportPreview.value.filter((row) => row.ok && (row.userId || row.email)).map((row) => ({
    userId: row.userId || undefined,
    email: row.email || undefined,
    name: row.name || undefined,
    roleId: row.roleId || undefined,
    department: row.department,
    isActive: row.isActive === 'true' ? true : row.isActive === 'false' ? false : undefined,
  }))
}

function describeBatchCompletion(
  prefix: string,
  report: { successCount: number; failureCount: number; results: Array<Record<string, unknown>> } | null,
): string {
  const successCount = report?.successCount || 0
  const failureCount = report?.failureCount || 0
  const lastAdmin = (report?.results || []).some((item) => item.code === 'LAST_PLATFORM_ADMIN')
  const base = `${prefix}：成功 ${successCount}，失败 ${failureCount}`
  return lastAdmin ? `${base}。${LAST_PLATFORM_ADMIN_MESSAGE}` : base
}

async function postUserBatchUpdate(
  items: Array<Record<string, unknown>>,
  dryRun: boolean | undefined,
  options: { manageBusy?: boolean; reimport?: boolean } = {},
): Promise<void> {
  const limitMessage = describeImportLimitExceeded(items.length)
  if (limitMessage) {
    if (options.reimport) setReimportStatus(limitMessage, 'error')
    else setStatus(limitMessage, 'error')
    return
  }
  const reimportGeneration = options.reimport ? reimportInputGeneration.value : 0
  const manageBusy = options.manageBusy !== false
  if (manageBusy) bulkBusy.value = true
  if (options.reimport && dryRun !== true) setReimportStatus('正在提交确认更新…')
  try {
    const response = await apiFetch('/api/admin/users/batch/update', {
      method: 'POST',
      body: JSON.stringify(dryRun === undefined ? { items } : { items, dryRun }),
    })
    const payload = await readJson(response)
    if (options.reimport && dryRun === true && reimportGeneration !== reimportInputGeneration.value) return
    if (readErrorCode(payload) === 'LAST_PLATFORM_ADMIN') {
      let report: StoredBatchReport | null = null
      try {
        report = batchReportFromPayload(payload, response.ok)
      } catch {
        report = null
      }
      if (options.reimport && reimportGeneration !== reimportInputGeneration.value) {
        await loadUsers()
        setStatus(`上一份文件的确认写入：${LAST_PLATFORM_ADMIN_MESSAGE}`, 'error')
      } else if (options.reimport) {
        reimportReceipt.value = report
          ? describeReimportReceipt(dryRun === true ? 'preview' : 'confirmed', (payload.error as { details?: unknown } | undefined)?.details, items.length)
          : null
        setReimportStatus(LAST_PLATFORM_ADMIN_MESSAGE, 'error')
      } else {
        storeBatchReport(report, 'other')
        setStatus(LAST_PLATFORM_ADMIN_MESSAGE, 'error')
      }
      return
    }
    const report = batchReportFromPayload(payload, response.ok)
    if (options.reimport) {
      if (dryRun !== true) {
        await loadUsers()
        if (reimportGeneration === reimportInputGeneration.value) {
          updateIdentities.value = []
          reimportOpen.value = false
        }
      }
      const currentReimport = reimportGeneration === reimportInputGeneration.value
      if (currentReimport) reimportReady.value = dryRun === true && (report.failureCount === 0 || report.successCount > 0)
      const receipt = describeReimportReceipt(dryRun === true ? 'preview' : 'confirmed', payload.data, items.length)
      if (currentReimport) reimportReceipt.value = dryRun === true ? receipt : null
      const lastAdmin = report.results.some((item) => item?.code === 'LAST_PLATFORM_ADMIN')
      const classified = receipt.trustworthy || !receipt.totalsKnown
        ? receipt.text : `更新完成：成功 ${report.successCount}，失败 ${report.failureCount}`
      const completion = dryRun === true ? '已生成差异预览，确认后才会写入'
        : lastAdmin ? `${classified}。${LAST_PLATFORM_ADMIN_MESSAGE}` : classified
      const tone = completion.includes(LAST_PLATFORM_ADMIN_MESSAGE) ? 'error' : 'info'
      if (currentReimport) setReimportStatus(completion, tone)
      else setStatus(`上一份文件的确认写入：${completion}`, tone)
      return
    }
    storeBatchReport(report, 'other')
    await loadUsers()
    const completion = describeBatchCompletion('批量操作完成', report)
    setStatus(completion, completion.includes(LAST_PLATFORM_ADMIN_MESSAGE) ? 'error' : 'info')
  } catch (error) {
    if (options.reimport && dryRun === true && reimportGeneration !== reimportInputGeneration.value) return
    const message = error instanceof Error ? error.message : (options.reimport ? '导入更新失败' : '批量操作失败')
    if (options.reimport && reimportGeneration !== reimportInputGeneration.value) {
      setStatus(`上一份文件的确认写入失败：${message}`, 'error')
    } else if (options.reimport) setReimportStatus(message, 'error')
    else setStatus(message, 'error')
  } finally {
    if (manageBusy) bulkBusy.value = false
  }
}

async function submitReimport(dryRun: boolean): Promise<void> {
  await postUserBatchUpdate(reimportItems(), dryRun, { reimport: true })
}

async function requestReimportWrite(): Promise<void> {
  const items = reimportItems()
  if (items.some((item) => typeof item.roleId === 'string' && item.roleId.trim().length > 0)) {
    await openRoleReplacementPreview('reimport', items, '')
    return
  }
  await submitReimport(false)
}

function setRecycleStatus(action: 'moved' | 'purged', report: StoredBatchReport): void {
  const summary = recycleText(action, { ok: report.successCount, fail: report.failureCount })
  const reason = report.results.some((item) => item?.code === 'YIDA_OWNER_PROTECTED')
    ? (isZh.value ? '。' : '. ') + recycleText('yidaOwnerProtected')
    : ''
  setStatus(summary + reason, report.failureCount > 0 ? 'error' : 'info')
}

async function submitHardDelete(): Promise<void> {
  bulkBusy.value = true
  try {
    const response = await apiFetch('/api/admin/users/batch/delete', {
      method: 'POST',
      body: JSON.stringify({
        userIds: selectedUserIds.value,
        mode: 'hard',
        confirmText: hardDeletePhrase.value,
      }),
    })
    const report = await readBatchPayload(response)
    storeBatchReport(report, 'other')
    selectedUserIds.value = []
    await loadUsers()
    await refreshRecycleTotal()
    setRecycleStatus('moved', report)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : recycleText('moved', { ok: 0, fail: selectedUserIds.value.length }), 'error')
  } finally {
    bulkBusy.value = false
    hardDeletePhrase.value = ''
  }
}

function toggleRecycleSelection(userId: string, event: Event): void {
  const checked = event.target instanceof HTMLInputElement && event.target.checked
  recycleSelectedIds.value = checked
    ? Array.from(new Set([...recycleSelectedIds.value, userId]))
    : recycleSelectedIds.value.filter((id) => id !== userId)
}

async function refreshRecycleTotal(): Promise<void> {
  try {
    const response = await apiFetch('/api/admin/users/recycle?page=1&pageSize=1')
    const payload = await readJson(response)
    const data = payload.data as { total?: number } | undefined
    if (response.ok && payload.ok === true) recycleTotal.value = Number(data?.total || 0)
  } catch {
    // The badge is refreshed on the next recycle-bin visit.
  }
}

async function searchRecycleBin(): Promise<void> {
  recyclePage.value = 1
  await loadRecycleBin()
}

async function changeRecyclePage(pageNumber: number): Promise<void> {
  recyclePage.value = Math.min(recyclePageCount.value, Math.max(1, pageNumber))
  await loadRecycleBin()
}

async function fetchRecyclePage(pageNumber: number): Promise<{ items: RecycleBinUser[]; total: number; retentionDays?: number }> {
  const params = new URLSearchParams()
  if (recycleSearch.value) params.set('q', recycleSearch.value)
  params.set('page', String(pageNumber))
  params.set('pageSize', String(recyclePageSize))
  const response = await apiFetch(`/api/admin/users/recycle?${params.toString()}`)
  const payload = await readJson(response)
  if (!response.ok || payload.ok !== true) {
    throw new Error(displayedApiError(payload, recycleText('loading')))
  }
  const data = payload.data as { items?: RecycleBinUser[]; total?: number; retentionDays?: number } | undefined
  const items = Array.isArray(data?.items) ? data.items : []
  return {
    items,
    total: Number(data?.total || items.length),
    retentionDays: data?.retentionDays,
  }
}

function applyRecyclePage(loaded: { items: RecycleBinUser[]; total: number; retentionDays?: number }): void {
  recycleUsers.value = loaded.items
  recycleTotal.value = loaded.total
  if (typeof loaded.retentionDays === 'number' && loaded.retentionDays > 0) recycleRetentionDays.value = loaded.retentionDays
  const visible = new Set(loaded.items.map((user) => user.id))
  recycleSelectedIds.value = recycleSelectedIds.value.filter((id) => visible.has(id))
}

async function loadRecycleBin(): Promise<void> {
  loadingRecycle.value = true
  try {
    const loaded = await fetchRecyclePage(recyclePage.value)
    const pageCount = Math.max(1, Math.ceil(loaded.total / recyclePageSize))
    if (recyclePage.value > pageCount) {
      recyclePage.value = pageCount
      applyRecyclePage(await fetchRecyclePage(recyclePage.value))
      return
    }
    applyRecyclePage(loaded)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : recycleText('loading'), 'error')
  } finally {
    loadingRecycle.value = false
  }
}

async function restoreRecycleUsers(userIds = recycleSelectedIds.value): Promise<void> {
  if (userIds.length === 0) return
  recycleBusy.value = true
  try {
    const response = await apiFetch('/api/admin/users/recycle/restore', {
      method: 'POST',
      body: JSON.stringify({ userIds }),
    })
    const report = await readBatchPayload(response)
    await loadRecycleBin()
    await loadUsers()
    setStatus(recycleText('restored', { ok: report.successCount, fail: report.failureCount }), report.failureCount > 0 ? 'error' : 'info')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : recycleText('restored', { ok: 0, fail: userIds.length }), 'error')
  } finally {
    recycleBusy.value = false
  }
}

async function purgeRecycleUsers(): Promise<void> {
  if (recycleSelectedIds.value.length === 0 || purgePhrase.value !== recycleText('purgeExact')) return
  recycleBusy.value = true
  try {
    const response = await apiFetch('/api/admin/users/recycle/purge', {
      method: 'POST',
      body: JSON.stringify({ userIds: recycleSelectedIds.value, confirmText: purgePhrase.value }),
    })
    const report = await readBatchPayload(response)
    purgePhrase.value = ''
    await loadRecycleBin()
    setRecycleStatus('purged', report)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : recycleText('purged', { ok: 0, fail: recycleSelectedIds.value.length }), 'error')
  } finally {
    recycleBusy.value = false
  }
}

watch(search, () => {
  clearSelectionForCriteriaChange()
  if (page.value !== 1) page.value = 1
})

watch([userListFilter, roleFilter, accountStatusFilter, admissionFilterNamespace, admissionFilterStatus], () => {
  clearSelectionForCriteriaChange()
  if (page.value !== 1) page.value = 1
  else void loadUsers()
})

watch([sortKey, sortDir], () => {
  if (page.value !== 1) page.value = 1
  else void loadUsers()
})

watch(page, () => {
  void loadUsers()
})

watch(surface, (value) => {
  if (value === 'recycle') void loadRecycleBin()
})

watch([selectedUserIds, bulkRoleId], () => {
  const preview = roleReplacementPreview.value
  const pendingBulk = bulkConfirm.value === 'role' || preview?.source === 'bulk-role'
  if (!pendingBulk) return
  const expected = preview?.source === 'bulk-role'
    ? `${preview.capturedRoleId}\n${preview.capturedUserIds.join('\n')}`
    : bulkRoleFreezeKey
  if (`${bulkRoleId.value.trim()}\n${selectedUserIds.value.join('\n')}` === expected) return
  cancelRoleReplacement()
  if (bulkConfirm.value === 'role') bulkConfirm.value = null
})

watch([selectedUserIds, selectedNamespace], () => {
  if (bulkConfirm.value !== 'namespace' && !bulkAdmissionPreview.value) return
  const preview = bulkAdmissionPreview.value
  if (!preview || preview.fingerprint !== bulkAdmissionLiveFingerprint()) {
    bulkAdmissionPreview.value = null
    if (bulkConfirm.value === 'namespace') bulkConfirm.value = null
  }
})

watch([reimportPreview, roleCatalog, reimportInputGeneration], () => {
  const preview = roleReplacementPreview.value
  if (preview?.source !== 'reimport') return
  if (preview.fingerprint === reimportRoleFingerprint()) return
  cancelRoleReplacement()
}, { deep: true })

watch(
  [importPreview, importInputGeneration, pasteEmails, pasteRoleId, roleCatalog, namespaceAdmissionCapability],
  () => {
    const preview = batchCreatePreview.value
    if (!preview || preview.fingerprint === batchCreateLiveFingerprint()) return
    batchCreatePreview.value = null
  },
  { deep: true },
)

watch(selectedRoleId, (roleId, previous) => {
  if (roleId === previous) return
  roleAssignAdmissionNamespaces.value = []
  if (authorizationPanelHeld.value || authorizationDetached.value) return
  const draft = authorizationDraft.value
  if (!draft || draft.kind !== 'assign-role' || draft.targetUserId !== selectedUserId.value) return
  if (!roleId.trim()) {
    clearAuthorization()
    return
  }
  requestRoleMembership('assign', roleId)
})

watch(selectedUserId, (userId, previous) => {
  if (userId !== previous) clearAuthorizationFaultBinding()
  if (previous && userId !== previous) {
    if (authorizationPanelHeld.value) markAuthorizationDetached('member')
    resetMemberScopedState()
  }
  authorizationOperation.syncContext()
  presentRecoveredAuthorization()
}, { flush: 'sync' })

watch(() => authorizationOperation.phase.value, () => {
  presentRecoveredAuthorization()
})

watch(() => authorizationOperation.receipt.value, (receipt) => {
  if (!receipt || selectedUserId.value !== receipt.targetUserId) return
  if (!memberPageCanVerifyAction(receipt.action)) foreignAuthorizationReceipt.value = true
})

watch(
  [selectedUserId, selectedRoleId, createForm, createAdmissionNamespaces, employeeAttendanceEnabled, inviteGrantPreset, roleCatalog, access, namespaceAdmissionCapability],
  () => {
    const draft = authorizationDraft.value
    if (!draft || authorizationBusy.value || authorizationPanelHeld.value || authorizationDetached.value) return
    if (draft.kind === 'create-user' && namespaceAdmissionCapability.value !== 'ready') {
      clearAuthorization()
      return
    }
    if (draft.kind !== 'create-user' && draft.targetUserId === selectedUserId.value) {
      const phase = authorizationOperation.phase.value
      if (phase === 'validation_failed' || phase === 'previewing') return
    }
    if (!adminAuthorizationStillCurrent(draft, liveAuthorizationFingerprint())) clearAuthorization()
  },
  { deep: true },
)

function onUserAdminKeydown(event: KeyboardEvent): void {
  if (authorizationDraft.value || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (inviteOpen.value && event.key === 'Tab') {
    moveOnboardingFocus(event)
    return
  }
  if (event.key !== 'Escape') return
  if (inviteOpen.value) {
    if (batchCreatePreview.value?.source === inviteTab.value && event.target instanceof Node && batchPreviewPanel.value?.contains(event.target)) {
      cancelBatchCreatePreview()
      return
    }
    closeInvite()
    return
  }
  if (detailOpen.value) closeUserDetail()
}

const stopUserLocationSync = subscribeToLocationChanges(() => {
  if (!syncUserNavigationFromLocation()) return
  void handleUserNavigationChange()
})

const stopInviteSession = onAuthSessionSwitch(syncInviteAndRefreshIdentity)
onMounted(async () => {
  window.addEventListener('keydown', onUserAdminKeydown)
  window.addEventListener('focus', onAuthorizationIdentitySignal)
  window.addEventListener('storage', onAuthorizationIdentitySignal)
  await Promise.all([loadRoles(), loadUsers(), loadAccessPresets(), loadInviteRecords(), loadAttendanceOnboardingOptions(inviteSession), loadAttendanceOrgOptions(inviteSession)])
})

onUnmounted(() => {
  inviteDisposed = true
  cancelDingTalkRead()
  activeCreate.value?.readbacks.abort()
  stopInviteSession()
  window.removeEventListener('keydown', onUserAdminKeydown)
  window.removeEventListener('focus', onAuthorizationIdentitySignal)
  window.removeEventListener('storage', onAuthorizationIdentitySignal)
  stopUserLocationSync()
})
</script>

<style scoped>
.user-admin__create-grid > label:not(.user-admin__toggle) {
  display: grid;
  gap: 4px;
  align-content: start;
  min-width: 0;
}
.user-admin__create-grid small { color: var(--el-text-color-secondary, #596579); }

.user-admin {
  display: grid;
  gap: 16px;
  padding: 24px;
}

.user-admin__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.user-admin__header h1 {
  margin: 0 0 4px;
  font-size: 24px;
}

.user-admin__header p {
  margin: 0;
  color: #6b7280;
}

.user-admin__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.user-admin__link {
  color: #2563eb;
  text-decoration: none;
  font-weight: 600;
}

.user-admin__link:hover {
  text-decoration: underline;
}

.user-admin__search,
.user-admin__select {
  min-width: 240px;
  height: 38px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  padding: 0 12px;
}

.user-admin__button {
  height: 38px;
  border: 0;
  border-radius: 8px;
  background: #2563eb;
  color: #fff;
  padding: 0 14px;
  cursor: pointer;
}

.user-admin__button:disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

.user-admin__button--secondary {
  background: #475569;
}

.user-admin__hint {
  margin: 4px 0 0;
  color: #6b7280;
  font-size: 13px;
}

.user-admin__warning,
.user-admin__status {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: #eff6ff;
  color: #1d4ed8;
}

.user-admin__status--error {
  background: #fef2f2;
  color: #dc2626;
}

.user-admin__org-context {
  display: grid;
  gap: 8px;
  margin-top: 8px;
}

.user-admin__org-label {
  align-self: center;
  font-size: 13px;
}

.user-admin__confirm {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid #fcd34d;
  border-radius: 8px;
  background: #fffbeb;
  color: #92400e;
}

.user-admin__confirm ol {
  margin: 0;
  padding-left: 20px;
}

.user-admin__block-error {
  margin: 8px 0 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: #fef2f2;
  color: #dc2626;
}

.user-admin__block-error p {
  margin: 0;
}

.user-admin__block-error small {
  display: block;
  margin-top: 4px;
  color: #6b7280;
  font-size: 12px;
}

.user-admin__source-banner {
  display: grid;
  gap: 4px;
}

.user-admin__source-banner p {
  margin: 0;
}

.user-admin__source-actions {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}

.user-admin__button-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
}

.user-admin__button-link:hover {
  text-decoration: none;
}

.user-admin__layout {
  display: grid;
  /* Single full-width track (customer field report 2026-10-21, updated with the member-table
     redesign): a plain `1fr` is minmax(auto, 1fr) and grows to min-content, so one long
     unbreakable identifier could widen the page. The detail editor is an overlay drawer, not a
     second column, so it cannot be pushed off or drawn over the table. */
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  min-height: 0;
}

.user-admin__layout > * {
  min-width: 0;
}

.user-admin__preset,
.user-admin__invite {
  margin: 0;
  padding: 12px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #f8fafc;
  color: #334155;
}

.user-admin__preset p,
.user-admin__preset small {
  margin: 4px 0 0;
  display: block;
}

.user-admin__invite {
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace;
  font-size: 12px;
}

.user-admin__panel {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 16px;
  display: grid;
  /* Explicit single track capped at the card width (customer field report 2026-10-21). The implicit
     track was `auto`, which grows to the widest child's min-content (e.g. a long unbreakable account
     identifier in a user row): every block in the left card was then laid out wider than the card,
     the export buttons were clipped at its edge and the bulk-action buttons were drawn over the
     right panel. */
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 12px;
  align-content: start;
}

.user-admin__panel h2,
.user-admin__section h3 {
  margin: 0;
}

.user-admin__section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.user-admin__section-head--workbench {
  margin-top: 4px;
  /* In the 320px left card the export buttons do not fit beside the heading: wrap them onto their
     own line instead of squeezing the heading into a one-word-per-line column. */
  flex-wrap: wrap;
}

.user-admin__section-head--workbench > * {
  min-width: 0;
}

/* Long button labels wrap inside the card instead of overflowing it. */
.user-admin__role-actions > .user-admin__button {
  max-width: 100%;
  height: auto;
  min-height: 38px;
  white-space: normal;
}

/* Account identifiers (e.g. directory-synced ids) are one unbreakable token; let them break. */
.user-admin__user-body > strong,
.user-admin__user-body > span,
.user-admin__detail-head h2,
.user-admin__detail-head p {
  overflow-wrap: anywhere;
}

/* The missing-OpenID hint carries the whole corpId (one unbreakable token): full row, may break. */
.user-admin__user > .user-admin__hint {
  grid-column: 1 / -1;
  grid-row: 2;
  flex-basis: 100%;
  min-width: 0;
  margin: 2px 0 0;
  padding-top: 6px;
  border-top: 1px dashed var(--ms-border-light);
  overflow-wrap: anywhere;
}

.user-admin__panel--detail {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 30;
  width: min(640px, 100%);
  height: 100%;
  max-height: 100vh;
  margin: 0;
  overflow: auto;
  border-radius: 0;
  transform: translateX(105%);
  visibility: hidden;
  gap: 16px;
}

.user-admin__summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: 8px;
}

.user-admin__workbench {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.user-admin__metric {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #f8fafc;
}

.user-admin__metric-link {
  color: inherit;
  text-decoration: none;
  transition: border-color 0.2s ease, background-color 0.2s ease;
}

.user-admin__metric-link:hover {
  border-color: #93c5fd;
  background: #eff6ff;
}

.user-admin__workbench-card {
  display: grid;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid #dbeafe;
  border-radius: 12px;
  background: linear-gradient(135deg, #f8fbff, #eff6ff);
  color: inherit;
  text-decoration: none;
  transition: border-color 0.2s ease, transform 0.2s ease;
}

.user-admin__workbench-card:hover {
  border-color: #60a5fa;
  transform: translateY(-1px);
}

.user-admin__workbench-card strong {
  color: #111827;
}

.user-admin__workbench-card small,
.user-admin__workbench-kicker {
  color: #6b7280;
}

.user-admin__workbench-note {
  color: #1d4ed8;
  font-size: 12px;
  font-weight: 500;
}

.user-admin__workbench-kicker {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.user-admin__metric strong {
  font-size: 18px;
  color: #111827;
}

.user-admin__metric small {
  color: #6b7280;
}

.user-admin__filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.user-admin__filter {
  height: 32px;
  border: 1px solid #d1d5db;
  border-radius: 999px;
  background: #fff;
  color: #374151;
  padding: 0 12px;
  cursor: pointer;
}

.user-admin__filter--active {
  background: #2563eb;
  color: #fff;
  border-color: #2563eb;
}

.user-admin__user {
  display: grid;
  grid-template-columns: 28px minmax(0, 2.4fr) minmax(0, 0.7fr) minmax(0, 1.5fr) minmax(88px, 0.8fr) 64px;
  /* The missing-OpenID governance hint (a <p> after the user-body button) takes its own line instead
     of squeezing the button and running past the card. */
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  text-align: left;
  width: 100%;
  /* width: 100% plus padding/border must still fit the card. */
  box-sizing: border-box;
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
  padding: 10px 12px;
}

.user-admin__user--active {
  border-color: #2563eb;
  background: #eff6ff;
}

.user-admin__user-select {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #374151;
  font-size: 12px;
  user-select: none;
  white-space: nowrap;
}

.user-admin__user-body {
  grid-column: 2 / 6;
  display: grid;
  grid-template-columns: subgrid;
  align-items: center;
  text-align: left;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  min-width: 0;
}

.user-admin__meta {
  color: #6b7280;
  font-size: 12px;
}

.user-admin__row-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.user-admin__row-badge {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  background: #f3f4f6;
  color: #374151;
  padding: 4px 8px;
  font-size: 12px;
}

.user-admin__row-badge--success {
  background: #dcfce7;
  color: #166534;
}

.user-admin__row-badge--danger {
  background: #fee2e2;
  color: #b91c1c;
}

.user-admin__row-badge--accent {
  background: #dbeafe;
  color: #1d4ed8;
}

.user-admin__row-badge--muted {
  background: #e2e8f0;
  color: #475569;
}

.user-admin__detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.user-admin__detail-head p {
  margin: 4px 0 0;
  color: #6b7280;
}

.user-admin__create-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

fieldset.user-admin__create-grid {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

fieldset.user-admin__create-grid .user-admin__search {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

.user-admin__bulkbar {
  display: grid;
  gap: 10px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid #dbeafe;
  background: linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%);
}

.user-admin__bulk-group {
  display: grid;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
}

.user-admin__badges,
.user-admin__chips,
.user-admin__role-actions,
.user-admin__role-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.user-admin__badge,
.user-admin__chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  border-radius: 999px;
  background: #f3f4f6;
  color: #111827;
  padding: 4px 10px;
  font-size: 12px;
  white-space: normal;
  overflow-wrap: anywhere;
}

.user-admin__toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  color: #374151;
}

.user-admin__badge--admin {
  background: #dbeafe;
  color: #1d4ed8;
}

.user-admin__chip--permission {
  background: #ecfeff;
  color: #155e75;
}

.user-admin__chip--success {
  background: #dcfce7;
  color: #166534;
}

.user-admin__chip--danger {
  background: #fef2f2;
  color: #b91c1c;
}

.user-admin__role-card {
  width: min(280px, 100%);
  display: grid;
  gap: 4px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 12px;
}

.user-admin__role-card span,
.user-admin__role-card small,
.user-admin__role-card p,
.user-admin__empty {
  color: #6b7280;
}

.user-admin__role-card p {
  margin: 0;
  overflow-wrap: anywhere;
}

.user-admin__code {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.user-admin__panel--detail-open {
  transform: translateX(0);
  visibility: visible;
}

.user-admin__panel--detail .user-admin__section-head > .user-admin__button,
.user-admin__panel--detail .user-admin__role-actions > .user-admin__button {
  flex: none;
  width: auto;
  white-space: nowrap;
}

.user-admin__invite-list {
  display: grid;
  gap: var(--ms-space-3);
}

.user-admin__invite-list .user-admin__role-card {
  width: min(520px, 100%);
}

.user-admin__drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 25;
  border: 0;
  background: color-mix(in srgb, var(--ms-text-1) 28%, transparent);
}

.user-admin__note-label {
  display: grid;
  gap: 6px;
  color: var(--ms-text-2);
  font-size: 13px;
}

.user-admin__file {
  position: relative;
  display: inline-flex;
  align-items: center;
  overflow: hidden;
}

.user-admin__file input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}

.user-admin__preview-row {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 0.8fr) minmax(0, 1.2fr);
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--ms-border-light);
  color: var(--ms-text-2);
  font-size: 13px;
}

.user-admin__preview-row--head {
  color: var(--ms-text-3);
  font-weight: 600;
}

.user-admin__danger {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--ms-border-light);
}

.user-admin__danger summary {
  color: var(--ms-color-danger);
  cursor: pointer;
  font-weight: 600;
}

.user-admin__note {
  width: 100%;
  min-height: 72px;
  height: auto;
  padding: 8px 12px;
}

.user-admin__tabs {
  display: flex;
  gap: var(--ms-space-1);
  border-bottom: 1px solid var(--ms-border-light);
}

.user-admin__tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--ms-text-2);
  font-weight: 600;
  padding: 8px 12px;
  cursor: pointer;
}

.user-admin__tab--active {
  color: var(--ms-text-1);
  border-bottom-color: var(--ms-color-primary);
}

.user-admin__tab-count {
  min-width: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--el-color-primary-light-9);
  color: var(--ms-color-primary);
  font-size: 12px;
  line-height: 18px;
  text-align: center;
}

.user-admin__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}

.user-admin__toolbar .user-admin__search {
  flex: 1 1 280px;
}

.user-admin__toolbar .user-admin__select {
  min-width: 140px;
}

.user-admin__governance {
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-lg);
  padding: 8px 12px;
  background: var(--ms-bg-card);
}

.user-admin__governance summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--ms-text-1);
}

.user-admin__bulkbar--idle {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.user-admin__table-head {
  display: grid;
  grid-template-columns: 28px minmax(0, 2.4fr) minmax(0, 0.7fr) minmax(0, 1.5fr) minmax(88px, 0.8fr) 64px;
  gap: 10px;
  padding: 0 12px 8px;
  color: var(--ms-text-3);
  font-size: 12px;
  font-weight: 600;
}

.user-admin__table-head button {
  border: 0;
  background: transparent;
  padding: 0;
  text-align: left;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.user-admin__identity {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.user-admin__avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  flex: none;
  border-radius: 999px;
  background: var(--el-color-primary-light-9);
  color: var(--ms-color-primary);
  font-size: 13px;
  font-weight: 600;
}

.user-admin__identity-text {
  display: grid;
  min-width: 0;
}

.user-admin__identity-text span {
  color: var(--ms-text-3);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.user-admin__user-select span {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.user-admin__row-menu {
  position: relative;
  justify-self: end;
}

.user-admin__row-menu > button,
.user-admin__row-menu-panel button {
  border: 1px solid var(--ms-border);
  background: var(--ms-bg-card);
  border-radius: var(--ms-radius-sm);
  height: 32px;
  padding: 0 8px;
  cursor: pointer;
  color: var(--ms-text-1);
}

.user-admin__row-menu-panel {
  position: absolute;
  right: 0;
  top: 36px;
  z-index: 5;
  min-width: 96px;
  padding: 4px;
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
}

.user-admin__row-menu-panel button {
  width: 100%;
  border: 0;
  text-align: left;
}

.user-admin__pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ms-space-2);
  color: var(--ms-text-2);
  font-size: 13px;
}

.user-admin__section--danger {
  margin-top: var(--ms-space-2);
  padding-top: var(--ms-space-3);
  border-top: 1px solid var(--ms-border-light);
}

.user-admin {
  background: var(--ms-bg-page);
}

@media (max-width: 960px) {
  .user-admin__header,
  .user-admin__layout {
    display: grid;
    grid-template-columns: 1fr;
  }

  .user-admin__create-grid,
  .user-admin__summary,
  .user-admin__workbench {
    grid-template-columns: 1fr;
  }

  .user-admin__actions {
    flex-wrap: wrap;
  }
}

@media (max-width: 480px) {
  .user-admin__header {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }

  .user-admin__actions {
    flex-direction: column;
    align-items: stretch;
    width: 100%;
  }

  .user-admin__actions > .user-admin__link,
  .user-admin__actions > .user-admin__button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-width: 0;
    max-width: 100%;
  }
}
</style>

<style scoped src="./userOnboarding.css"></style>
<style scoped src="./memberDetailDrawer.css"></style>
