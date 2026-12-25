<template>
  <section class="stock-prep-gs" data-testid="stock-prep-getting-started">
    <header class="stock-prep-gs__header">
      <div class="stock-prep-gs__heading">
        <h2 class="stock-prep-gs__title" data-testid="stock-prep-getting-started-title">{{ bi('开始使用', 'Getting started') }}</h2>
        <!-- `done` only: 未检查 / 看不到 / 需要别人做 are not progress. -->
        <p class="stock-prep-gs__progress" data-testid="stock-prep-getting-started-progress">
          <span>{{ bi('进度', 'Progress') }} {{ progress.done }}/{{ progress.total }}</span>
          <span class="stock-prep-gs__bar" aria-hidden="true"><i :style="{ width: `${(progress.done / progress.total) * 100}%` }" /></span>
        </p>
      </div>
      <p class="stock-prep-gs__intro" data-testid="stock-prep-getting-started-intro">
        {{ bi(
          '做完下面三件事，一线就能开始用。全程不会改动您 ERP/K3 里的数据。详细说明在右上角「帮助」。',
          'Finish the three parts below and the floor can start using it. Nothing here changes your ERP/K3 data. Details are under “Help” at the top right.',
        ) }}
      </p>
      <p v-if="nextStep" class="stock-prep-gs__next" data-testid="stock-prep-getting-started-next" :data-step="nextStep">
        <span>{{ bi('下一步', 'Next') }}</span>
        <button type="button" class="stock-prep-gs__next-link" data-testid="stock-prep-getting-started-next-go" @click="goToStep(nextStep)">
          {{ bi(stepLabel(nextStep).zh, stepLabel(nextStep).en) }}
          <span aria-hidden="true">↓</span>
        </button>
      </p>
    </header>

    <!-- THE MAP. Seven rows in three groups. Every badge is derived (gettingStarted.ts) from what this
         page already holds. A row folds only its instructions: denials, missing items and anything this
         page cannot see sit outside the fold. No row is ever locked by another row's state. -->
    <div class="stock-prep-gs__map" data-testid="stock-prep-getting-started-map">
      <section v-for="group in groups" :key="group.zh" class="stock-prep-gs__group" data-testid="stock-prep-getting-started-group">
        <h3 class="stock-prep-gs__group-title">{{ bi(group.zh, group.en) }}</h3>
        <ol class="stock-prep-gs__rows" role="list">
          <li
            v-for="key in group.steps"
            :key="key"
            :ref="(el) => setRowElement(key, el as HTMLElement | null)"
            class="stock-prep-gs__step"
            data-testid="stock-prep-getting-started-step"
            :data-step="key"
            :data-badge="steps[key]"
            tabindex="-1"
          >
            <div :data-testid="STEP_TESTID[key]">
              <div v-bind="key === 'grant-access' ? { 'data-testid': 'stock-prep-getting-started-access-state', 'data-state': accessStateKey } : {}">
                <component
                  :is="foldable(key) ? 'details' : 'div'"
                  class="stock-prep-gs__fold"
                  v-bind="foldable(key) ? { open: rowOpen(key), 'data-testid': 'stock-prep-getting-started-fold' } : {}"
                >
                  <component
                    :is="foldable(key) ? 'summary' : 'div'"
                    class="stock-prep-gs__head"
                    @click.prevent="toggleRow(key)"
                  >
                    <span class="stock-prep-gs__glyph" :class="`stock-prep-gs__glyph--${badgeOf(key).tone}`" aria-hidden="true">{{ badgeOf(key).glyph }}</span>
                    <span class="stock-prep-gs__head-text">
                      <span class="stock-prep-gs__step-label">{{ bi(stepLabel(key).zh, stepLabel(key).en) }}</span>
                      <!-- ⑤ says its whole reading here; the others quote the envelope the badge came from. -->
                      <span
                        v-if="key === 'grant-access'"
                        class="stock-prep-gs__evidence"
                        data-testid="stock-prep-getting-started-access-headline"
                      >{{ bi(accessVerdict.zh, accessVerdict.en) }}</span>
                      <span
                        v-else-if="evidenceOf(key)"
                        class="stock-prep-gs__evidence"
                        data-testid="stock-prep-getting-started-step-evidence"
                      >{{ bi(evidenceOf(key)!.zh, evidenceOf(key)!.en) }}</span>
                    </span>
                    <span
                      class="stock-prep-gs__badge"
                      :class="`stock-prep-gs__badge--${badgeOf(key).tone}`"
                      data-testid="stock-prep-getting-started-step-badge"
                    >{{ bi(badgeOf(key).zh, badgeOf(key).en) }}</span>
                  </component>

                  <div class="stock-prep-gs__body" @click="pinRow(key)" @focusin="pinRow(key)">
                    <!-- ①a / ①b are done in 数据工厂. Its route needs integration:write, so a reader without
                         it gets the sentence below the fold instead of a link that would bounce them. -->
                    <template v-if="key === 'source-register'">
                      <p v-if="isLegacyBridgeDeployment" data-testid="stock-prep-getting-started-step-source-legacy-bridge">
                        {{ bi(
                          '本部署走的是旧式桥接(bridge:legacy-sql-readonly),连接信息就在桥接自身上 —— 在数据工厂里连接系统对本部署不适用。',
                          'This deployment runs on the legacy bridge (bridge:legacy-sql-readonly), which carries its own connection details — connecting a system in Data Factory does not apply here.',
                        ) }}
                      </p>
                      <div v-else class="stock-prep-gs__line" data-testid="stock-prep-getting-started-step-source-register">
                        <p>{{ bi('先在数据工厂连接客户的数据库，只需做一次。', 'First connect the customer database in Data Factory. It only has to be done once.') }}</p>
                        <a
                          v-if="props.canOpenDataFactory"
                          class="stock-prep-gs__button"
                          href="/integrations/workbench?connect=sql"
                          data-testid="stock-prep-getting-started-link-data-sources"
                        >{{ bi('去数据工厂 · 连接系统', 'Open Data Factory · Connect a system') }}</a>
                      </div>
                    </template>

                    <template v-else-if="key === 'source-connect'">
                      <p v-if="isLegacyBridgeDeployment">{{ bi('本部署不需要这一步。', 'This deployment does not need this step.') }}</p>
                      <div v-else class="stock-prep-gs__line" data-testid="stock-prep-getting-started-step-source-connect">
                        <p>{{ bi('系统连上之后，备料就可以使用这条连接。', 'After the system is connected, stock-prep can use that connection.') }}</p>
                        <a
                          v-if="props.canOpenDataFactory"
                          class="stock-prep-gs__button"
                          href="/integrations/workbench?connect=sql"
                          data-testid="stock-prep-getting-started-link-connection-draft"
                        >{{ bi('去数据工厂查看已连接的系统', 'Open Data Factory to see the connected system') }}</a>
                      </div>
                    </template>

                    <template v-else-if="key === 'source-verify'">
                      <div class="stock-prep-gs__line" data-testid="stock-prep-getting-started-step-source-verify">
                        <p>{{ bi('真读一小页来证明：只读，不改对方任何数据。', 'It reads one small page to prove it: read-only, nothing on their side changes.') }}</p>
                        <button
                          v-if="props.sourceCheckControl === 'run'"
                          type="button"
                          class="stock-prep-gs__button"
                          data-testid="stock-prep-getting-started-run-source-preflight"
                          :disabled="props.busy"
                          @click="emit('run-source-preflight')"
                        >{{ bi('检查这个源', 'Check this source') }}</button>
                      </div>
                    </template>

                    <!-- ③ is the source panel itself, handed in by the page that owns it. -->
                    <slot v-else-if="key === 'source-bind'" name="source" />

                    <template v-else-if="key === 'install-tables'">
                      <p v-if="props.installing" data-testid="stock-prep-getting-started-installing">
                        {{ bi('正在安装：正在建表、装列，请稍等。', 'Installing: creating the tables and columns, please wait.') }}
                      </p>
                      <ul v-else-if="props.preflight && !props.preflight.ready" class="stock-prep-gs__blockers">
                        <li
                          v-for="blocker in preflightBlockers"
                          :key="blocker.code"
                          class="stock-prep-gs__blocker"
                          data-testid="stock-prep-getting-started-blocker"
                          :data-fix-kind="blockerKind(blocker)"
                        >
                          <strong v-if="blockerPlain(blocker.code)">{{ bi(blockerPlain(blocker.code)!.zh, blockerPlain(blocker.code)!.en) }}</strong>
                          <strong v-else>{{ blocker.what }}</strong>
                          <span v-if="blockerPlain(blocker.code)">{{ bi(blockerPlain(blocker.code)!.zhNext || '', blockerPlain(blocker.code)!.enNext || '') }}</span>
                          <code class="stock-prep-gs__token">{{ blocker.code }}</code>
                          <!-- http: this page's own button supplies it. env: only the deployment machine can,
                               so the row offers a copy and never a repair button. -->
                          <template v-if="blockerKind(blocker) === 'http'">
                            <span v-if="props.canRunInstall" data-testid="stock-prep-getting-started-blocker-safe-note">
                              {{ bi('用下面的「开始安装」补齐;重复点是安全的。', 'Use “Start install” below to supply it — pressing it again is safe.') }}
                            </span>
                          </template>
                          <button
                            v-else
                            type="button"
                            class="stock-prep-gs__button stock-prep-gs__button--small"
                            data-testid="stock-prep-getting-started-blocker-copy"
                            @click="copyBlockerForOps(blocker)"
                          >{{ blockerCopyLabel === 'copy' ? bi('复制这条给运维', 'Copy this for ops') : bi('已复制', 'Copied') }}</button>
                        </li>
                      </ul>
                      <p v-else-if="props.preflight && props.preflight.ready" data-testid="stock-prep-getting-started-install-ready">
                        {{ bi('都齐了,可以安装。', 'Everything is in place — ready to install.') }}
                      </p>
                      <p v-else data-testid="stock-prep-getting-started-install-not-started">
                        {{ props.preflightChecking
                          ? bi('正在检查这套部署还缺什么…', 'Checking what this deployment is missing…')
                          : props.preflightErrorStatus === null
                            ? bi('还没检查过,点「只检查,先不装」就能看到现在缺什么。', 'Not checked yet — press “Check only, do not install” to see what is missing.')
                            : bi('这次没读到检查结果,可以点「重新检查」再试。', 'The check could not be read this time — press “Check again” to retry.') }}
                      </p>
                      <div v-if="props.installFailure" class="stock-prep-gs__alert" data-testid="stock-prep-getting-started-install-failure" role="alert">
                        <strong>{{ props.installFailure.verdict }}</strong>
                        <span v-if="props.installFailure.reason">{{ props.installFailure.reason }}</span>
                        <span>{{ bi('每一步的结果和修复行在「数据来源与体检」的「安装 / 重装」里。', 'Each step’s result and fix lines are on “Sources & Health Check”, under “Install or reinstall”.') }}</span>
                        <button
                          type="button"
                          class="stock-prep-gs__button stock-prep-gs__button--small"
                          data-testid="stock-prep-getting-started-install-failure-go"
                          @click="emit('navigate-stage', 'install')"
                        >{{ bi('去看每一步的结果', 'See each step') }}</button>
                      </div>

                      <p v-if="!props.canRunInstall" data-testid="stock-prep-getting-started-install-held">
                        {{ bi('这一步不归您做：建表要平台管理员来做。您可以把要做的事复制给他。', 'This is not your step: creating tables is a platform administrator’s job. You can copy the to-do for them.') }}
                      </p>
                      <!-- Neither control is ever gated on WHAT the check found, only on `busy`. -->
                      <div class="stock-prep-gs__actions">
                        <button
                          v-if="props.canRunInstall"
                          type="button"
                          class="stock-prep-gs__button"
                          :class="{ 'stock-prep-gs__button--primary': !showCompletion }"
                          data-testid="stock-prep-getting-started-run-install"
                          :disabled="props.busy"
                          @click="emit('run-install')"
                        >{{ bi('开始安装', 'Start install') }}</button>
                        <button
                          v-else
                          type="button"
                          class="stock-prep-gs__button"
                          :class="{ 'stock-prep-gs__button--primary': !showCompletion }"
                          data-testid="stock-prep-getting-started-copy-todo-install"
                          @click="copyInstallTodo"
                        >{{ installTodoCopyLabel === 'copy' ? bi('复制一份待办给平台管理员', 'Copy a to-do for a platform administrator') : bi('已复制', 'Copied') }}</button>
                        <button
                          type="button"
                          class="stock-prep-gs__button"
                          data-testid="stock-prep-getting-started-check-preflight"
                          :disabled="props.busy"
                          @click="emit('run-preflight-check')"
                        >{{ props.preflight || props.preflightErrorStatus !== null
                          ? bi('重新检查', 'Check again')
                          : bi('只检查,先不装', 'Check only, do not install') }}</button>
                        <span v-if="props.canRunInstall" class="stock-prep-gs__hint">
                          {{ bi('已经建好的不会重复建，重复点是安全的。', 'What already exists is not created twice — running it again is safe.') }}
                        </span>
                      </div>

                      <!-- The plan's text is what installRun.ts carries; nothing here re-authors it. -->
                      <div class="stock-prep-gs__plan" data-testid="stock-prep-getting-started-plan">
                        <p data-testid="stock-prep-getting-started-plan-summary">
                          {{ bi(
                            `安装一共九步：其中 ${drivenCount} 步会自动完成；剩下 ${heldCount} 步要人来做，会记成「跳过」。跳过不等于失败。`,
                            `The install has nine steps: ${drivenCount} run by themselves; the other ${heldCount} need a person and are recorded as SKIP. A skip is not a failure.`,
                          ) }}
                        </p>
                        <details class="stock-prep-gs__more">
                          <summary>{{ bi('要人来做的是哪几步', 'Which steps need a person') }}</summary>
                          <ul>
                            <li
                              v-for="row in heldPlanRows"
                              :key="row.id"
                              data-testid="stock-prep-getting-started-plan-held-step"
                              :data-step="row.id"
                            >
                              <strong>{{ bi(row.zh, row.en) }}</strong>
                              <span data-testid="stock-prep-getting-started-plan-held">{{ bi(row.heldZh || '', row.heldEn || '') }}</span>
                            </li>
                          </ul>
                        </details>
                      </div>
                    </template>

                    <template v-else-if="key === 'grant-access'">
                      <p v-if="accessVerdict.nextZh" data-testid="stock-prep-getting-started-access-next">
                        {{ bi(accessVerdict.nextZh, accessVerdict.nextEn) }}
                      </p>
                      <p>
                        {{ bi('装好之后，系统不会自动给任何人权限。一线要能干活，stock-prep:read 和 stock-prep:operate 两个都要，少一个就只能看不能做。', 'Once installed, nobody gets any permission automatically. For the floor to do the work, both stock-prep:read and stock-prep:operate are needed — missing either leaves them able to look but not act.') }}
                      </p>
                      <div class="stock-prep-gs__actions">
                        <!-- Plain anchors: both leave the workbench for platform routes. -->
                        <a class="stock-prep-gs__button" href="/admin/roles" data-testid="stock-prep-getting-started-link-roles">{{ bi('去配角色 ↗', 'Go configure roles ↗') }}</a>
                        <a class="stock-prep-gs__button" href="/admin/users" data-testid="stock-prep-getting-started-link-users">{{ bi('去把人放进角色 ↗', 'Go add people to the role ↗') }}</a>
                        <button
                          type="button"
                          class="stock-prep-gs__button"
                          data-testid="stock-prep-getting-started-access-recheck"
                          :disabled="accessChecking"
                          @click="checkAccessReadiness"
                        >{{ accessChecking ? bi('正在看…', 'Checking…') : bi('重新检查', 'Check again') }}</button>
                        <button
                          type="button"
                          class="stock-prep-gs__button"
                          data-testid="stock-prep-getting-started-copy-todo-access"
                          @click="copyAccessTodo"
                        >{{ accessTodoCopyLabel === 'copy' ? bi('复制一份待办给平台管理员', 'Copy a to-do for a platform administrator') : bi('已复制', 'Copied') }}</button>
                      </div>
                      <p class="stock-prep-gs__hint" data-testid="stock-prep-getting-started-access-fallback">
                        {{ bi(
                          '这两个页面需要平台管理员权限；打不开就复制一份待办交出去。',
                          'Both pages need platform-administrator rights; if they will not open, copy the to-do and hand it off.',
                        ) }}
                      </p>
                      <!-- Role names and integer counts only: the projection carries no user identity. -->
                      <details class="stock-prep-gs__more">
                        <summary>{{ bi('权限说明与角色明细', 'Permissions and roles in detail') }}</summary>
                        <ul data-testid="stock-prep-getting-started-permission-list">
                          <li v-for="code in accessCodes" :key="code" data-testid="stock-prep-getting-started-permission-row">
                            <span v-if="permissionPlain(code)">{{ bi(permissionPlain(code)!.zh, permissionPlain(code)!.en) }}</span>
                            <span v-else>{{ bi('这条权限的说明本页还没有;请在角色管理里按这个代码查。', 'This page has no wording for this code yet — look it up by the code in Role Management.') }}</span>
                            <code class="stock-prep-gs__token">{{ code }}</code>
                          </li>
                        </ul>
                        <ul v-if="accessRoles.length > 0">
                          <li v-for="(role, index) in accessRoles" :key="index" data-testid="stock-prep-getting-started-access-role">
                            <span>{{ role.name ?? bi('(这个角色没有名字)', '(unnamed role)') }}</span>
                            <span>{{ bi(`${role.memberCount} 人`, `${role.memberCount} member(s)`) }}</span>
                          </li>
                        </ul>
                        <p v-if="accessRoleOverflow > 0" data-testid="stock-prep-getting-started-access-overflow">
                          {{ bi(
                            `还有 ${accessRoleOverflow} 个角色也满足,这里没有全部列出 —— 上面那几个是角色目录返回的前几个,不是「最主要的」。`,
                            `${accessRoleOverflow} further role(s) also qualify and are not listed — the ones above are simply the first the catalog returned, not the "main" ones.`,
                          ) }}
                        </p>
                        <p v-if="accessDoubleCounted" data-testid="stock-prep-getting-started-access-double-count">
                          {{ bi(
                            '人数是各角色成员数相加;同时在两个角色里的人会被数两次。',
                            'The headcount is the sum of the roles’ member counts; anyone in two of these roles is counted twice.',
                          ) }}
                        </p>
                        <p v-if="accessAdminNote" data-testid="stock-prep-getting-started-access-admin-note">{{ bi(accessAdminNote.zh, accessAdminNote.en) }}</p>
                        <p v-if="accessPlatformAdminNote" data-testid="stock-prep-getting-started-access-platform-admin-note">{{ bi(accessPlatformAdminNote.zh, accessPlatformAdminNote.en) }}</p>
                        <!-- The catalog has no tenant predicate, so this never says 「贵司的配置」. -->
                        <p data-testid="stock-prep-getting-started-access-scope">
                          {{ bi(
                            '这里读的是平台的角色目录(整个平台一份,不按租户划分),看的是「有没有这样的角色、里面有几个人」。权限只能通过角色给 —— 直接把权限码勾在某个人身上不生效,那个账号打开备料仍然是没权限。',
                            'This reads the platform-wide role catalog (one catalog for the whole platform, not per tenant) and answers only “is there such a role, and how many people are in it”. Permissions only take effect through a role — ticking a code directly on a person does not work, and that account still gets refused.',
                          ) }}
                        </p>
                      </details>
                    </template>

                    <template v-else>
                      <div class="stock-prep-gs__line">
                        <p>{{ bi(
                          '找一个项目，从 PLM 拉一遍，看结果对不对。这只是试算，不是正式验收。',
                          'Pick a project, pull it from PLM, and see whether the result looks right. This is a trial run, not formal acceptance.',
                        ) }}</p>
                        <button
                          type="button"
                          class="stock-prep-gs__button"
                          data-testid="stock-prep-getting-started-go-project-board"
                          @click="emit('navigate-stage', 'project-board')"
                        >{{ bi('去项目列表试一遍', 'Go try it on the project list') }}</button>
                      </div>
                    </template>
                  </div>
                </component>

                <!-- OUTSIDE THE FOLD — readable whether the row is open or not. -->
                <div v-if="hasNote(key)" class="stock-prep-gs__note" data-testid="stock-prep-getting-started-note">
                  <p v-if="key === 'source-register'" data-testid="stock-prep-getting-started-link-data-sources-denied">
                    {{ bi('连接系统需要数据工厂权限(integration:write),请联系实施。', 'Connecting a system needs Data Factory permission (integration:write) — ask the implementer.') }}
                  </p>
                  <p v-else-if="key === 'source-connect'" data-testid="stock-prep-getting-started-link-connection-draft-denied">
                    {{ bi('这一步也要数据工厂权限(integration:write),请联系实施。', 'This step also needs Data Factory permission (integration:write) — ask the implementer.') }}
                  </p>
                  <template v-else-if="key === 'source-verify'">
                    <p v-if="props.sourceCheckControl === 'denied'" data-testid="stock-prep-getting-started-step-source-verify-denied">
                      {{ bi(
                        '这一步要读对方的库，只有对接权限的人能跑，您这个账号跑不了。',
                        'This step reads the customer’s database, so only an integration role may run it. This account cannot.',
                      ) }}
                    </p>
                    <p
                      v-if="props.sourcePreflightError"
                      class="stock-prep-gs__alert"
                      data-testid="stock-prep-getting-started-source-verify-error"
                      role="alert"
                    >
                      <span>{{ props.sourcePreflightError.text }}</span>
                      <span v-if="props.sourcePreflightError.next">{{ props.sourcePreflightError.next }}</span>
                      <code class="stock-prep-gs__token">HTTP {{ props.sourcePreflightError.status }}</code>
                    </p>
                    <ul v-if="sourceFindings.length > 0" class="stock-prep-gs__blockers">
                      <li v-for="finding in sourceFindings" :key="finding.code" class="stock-prep-gs__blocker" data-testid="stock-prep-getting-started-source-finding">
                        <strong>{{ finding.plain ? bi(finding.plain.zh, finding.plain.en) : finding.code }}</strong>
                        <span v-if="finding.plain?.zhNext">{{ bi(finding.plain.zhNext, finding.plain.enNext ?? '') }}</span>
                        <code v-if="finding.plain" class="stock-prep-gs__token">{{ finding.code }}</code>
                      </li>
                    </ul>
                  </template>
                  <!-- The third condition, which no read on this page can answer. -->
                  <p v-else-if="key === 'grant-access'" data-testid="stock-prep-getting-started-access-admission">
                    {{ bi(
                      '还有一件本页看不到的事：人放进角色之后，平台管理员还要到「用户管理」→ 这个人 →「插件使用」里开通 stock-prep，显示「当前实际可用」才算数。加进角色不会自动开通；漏了这一步，打开备料仍然是没权限。',
                      'One more thing this page cannot see: after people are in the role, a platform administrator still has to open User Management → that person → “Plugin access” and enable stock-prep; it has to read “currently effective”. Joining a role does not enable it, and without it they are still refused.',
                    ) }}
                  </p>
                  <p v-else data-testid="stock-prep-getting-started-first-run-tenancy">
                    {{ bi(
                      '如果您这个账号没有归属到某一家工厂，项目页您自己可能打不开（它按工厂取数）。这不影响一线使用，让一线的同事试就行。',
                      'If your account does not belong to any one factory, the project page may not open for you (it reads per factory). That does not affect the floor — have a colleague there run this step.',
                    ) }}
                  </p>
                </div>
              </div>
            </div>
          </li>
        </ol>
      </section>
    </div>

    <!-- THE HAND-OFF CARD, once the run reports pass. `pass` means only 「该建的都建好了,没有失败」
         (skips included), so the card claims that much and names what is still outstanding. -->
    <section v-if="showCompletion" class="stock-prep-gs__complete" data-testid="stock-prep-getting-started-complete">
      <h3 class="stock-prep-gs__group-title" data-testid="stock-prep-getting-started-complete-verdict">
        {{ bi(
          `该建的都建好了,没有失败。还有 ${outstandingSteps} 步要人来做 —— 上面每条写了是什么。`,
          `Everything that needed creating is created, with no failures. ${outstandingSteps} step(s) still need a person — each one is spelled out above.`,
        ) }}
      </h3>
      <p>
        <!-- Names no landing tab: which one a person gets depends on their own permissions. -->
        {{ bi(
          '接下来把它交给一线:把下面这个地址发给他们,让他们用自己的账号打开。',
          'Next, hand it to the floor: send them the address below and have them open it with their own account.',
        ) }}
      </p>
      <p data-testid="stock-prep-getting-started-complete-access">{{ bi(handoffReadiness.zh, handoffReadiness.en) }}</p>
      <div class="stock-prep-gs__actions">
        <button type="button" class="stock-prep-gs__button stock-prep-gs__button--primary" data-testid="stock-prep-getting-started-copy-handoff" @click="copyHandoffMessage">
          {{ handoffCopyLabel === 'copy' ? bi('复制一段发群里', 'Copy a message for the group chat') : bi('已复制', 'Copied') }}
        </button>
        <button type="button" class="stock-prep-gs__button" data-testid="stock-prep-getting-started-copy-link" @click="copyWorkbenchLink">
          {{ linkCopyLabel === 'copy' ? bi('复制链接', 'Copy link') : bi('已复制', 'Copied') }}
        </button>
      </div>
      <p>
        {{ bi(
          '还没做的:拿一个项目实际跑一遍(第⑥步,本页不替您跑)。正式验收的两条(数据真的写进去了 / 再同步一次不重复写)由随版本发布的脚本判定,不在本页点按钮完成。',
          'Not done yet: actually running one project through it (step ⑥ — this page does not run it for you). The two formal acceptance criteria (the data really landed / syncing again writes nothing twice) are judged by the release script, not by a button here.',
        ) }}
      </p>
    </section>
  </section>
</template>

<script setup lang="ts">
// BOM备料 接入向导「开始使用」(P0-4).
//
// PRESENTATIONAL. Every prop below is state `StockPreparationInstallView.vue` already owns and loads,
// so the page renders before any button is pressed. That view runs the DEPLOYMENT check once by itself when
// the page opens (it only looks at this system); the SOURCE preflight still never runs by itself.
//
// THE ONE EXCEPTION IS ⑤「谁能用」 (P1-3). No existing call on the install page answers "is anybody
// authorised to use this yet", and the answer lives on a PLATFORM route (`/api/admin/roles`) that has
// nothing to do with the install page's own state — so threading it through the parent would have
// made `StockPreparationInstallView.vue` the owner of a read it has no other use for. It is issued
// here instead, on mount and on 「重新检查」, through `onboardingReadiness.ts`, which never rejects and
// collapses every refusal (403 for a 备料 admin, 500, network, unrecognised shape) into ONE `unknown`
// state. D6 is untouched: that rule is about probing the CUSTOMER's database, and this reads the
// platform's own role table. G3 is honoured by construction — a preload that cannot answer produces a
// state, never a banner and never a redirect.
//
// STEPPER IS A MAP, NOT A GATE (G5). No button here is ever disabled by another step's state — see
// the two design-mandated cases: a `no-go` source verdict never disables ⑥'s link (nothing here reads
// the verdict for that link at all), and an outstanding `STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY`
// blocker (an `http`-kind blocker) never disables ④'s "开始安装" button (its `:disabled` is
// `busy` alone).
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'
import type { StockPreparationInstallDefaults, StockPreparationPreflight, StockPreparationPreflightBlocker } from '../../../services/integration/stockPreparation/installPlan'
import type { StockPreparationInstallRunReport } from '../../../services/integration/stockPreparation/installRun'
import { STOCK_PREPARATION_INSTALL_STEPS } from '../../../services/integration/stockPreparation/installRun'
import type { StockPrepSourcePreflight } from '../../../services/integration/stockPreparation/sourcePreflight'
import {
  STOCK_PREP_GETTING_STARTED_BADGE,
  STOCK_PREP_GETTING_STARTED_STEP_LABEL,
  STOCK_PREP_GETTING_STARTED_STEP_ORDER,
  stockPrepBlockerNeedsDeploymentData,
  stockPrepGettingStartedEvidence,
  stockPrepGettingStartedProgress,
  stockPrepGettingStartedSteps,
  type StockPrepGettingStartedBinding,
  type StockPrepGettingStartedStepKey,
} from '../../../services/integration/stockPreparation/gettingStarted'
import {
  readStockPrepDataSourceRegistry,
  stockPrepDataSourceRegistryUnknown,
  type StockPrepDataSourceRegistry,
} from '../../../services/integration/stockPreparation/dataSourceRegistry'
import {
  readStockPrepOnboardingReadiness,
  stockPrepOnboardingReadinessUnknown,
  type StockPrepOnboardingReadiness,
} from '../../../services/integration/stockPreparation/onboardingReadiness'
import {
  stockPrepBlockerPlain,
  stockPrepPermissionPlain,
  stockPrepSourceBlockerPlain,
  stockPrepSourceWarningPlain,
} from '../../../services/integration/stockPreparation/plainLanguage'
import { STOCK_PREPARATION_LEGACY_BRIDGE_KIND } from '../../../services/integration/stockPreparation/sourceBinding'

const props = defineProps<{
  defaults: StockPreparationInstallDefaults | null
  preflight: StockPreparationPreflight | null
  /** The DEPLOYMENT-PREFLIGHT read's own status slot — not the page-wide error banner's. */
  preflightErrorStatus: number | null
  /** The deployment check is out and there is no current result to show meanwhile. */
  preflightChecking?: boolean
  /** An install run is creating the tables. It writes, so it is never described as a check. */
  installing?: boolean
  sourcePreflight: StockPrepSourcePreflight | null
  sourcePreflightErrorStatus: number | null
  /** The source-binding panel's server answer, `null` when this page has none (→「? 看不到」). */
  binding: StockPrepGettingStartedBinding | null
  report: StockPreparationInstallRunReport | null
  canRunInstall: boolean
  busy: boolean
  /**
   * P1-1 — whether THIS component carries step ②'s run control (see the install view's
   * `wizardSourceCheckControl`). Optional and defaulting to `'none'`, so every existing caller and
   * every spec that mounts this component directly renders byte-for-byte what it did before.
   */
  sourceCheckControl?: 'none' | 'run' | 'denied'
  /**
   * 整合切片 (2026-09-09) — whether this reader can actually OPEN 数据工厂, i.e. whether they
   * pass the workbench route's own `integration:write` gate. The host resolves it through the
   * shared `useAuth().hasPermission`, the same probe the router guard uses, so the link and the
   * guard cannot drift.
   *
   * Optional and DEFAULTING TO FALSE (fail closed — Vue casts an absent Boolean prop to false):
   * a host that forgets to pass it renders the 「找实施」 sentence, never a link that the guard
   * bounces. It grants nothing either way: this prop decides what step ① SAYS, and the server's
   * own /api/data-sources gate decides what anyone can do there.
   */
  canOpenDataFactory?: boolean
  /** ③'s panel has not answered yet: hold 「下一步」 rather than point at a step that is about to be done. */
  sourcePending?: boolean
  /** ③'s panel holds something that must stay in view, so its row cannot be folded away. */
  sourceNeedsAttention?: boolean
  /** Why ②'s read was refused or failed, already in words. */
  sourcePreflightError?: { status: number; text: string; next: string } | null
  /** Where an install run stopped, and why. */
  installFailure?: { verdict: string; reason: string } | null
}>()

const emit = defineEmits<{
  (event: 'run-preflight-check'): void
  /** ② 证明它只能读 — the host owns the read; this component owns only the button. */
  (event: 'run-source-preflight'): void
  (event: 'run-install'): void
  (event: 'navigate-stage', viewKey: string): void
}>()

const { locale } = useLocale()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const groups: ReadonlyArray<{ zh: string; en: string; steps: readonly StockPrepGettingStartedStepKey[] }> = [
  { zh: '一、接上数据来源', en: '1. Connect the data source', steps: STOCK_PREP_GETTING_STARTED_STEP_ORDER.slice(0, 4) },
  { zh: '二、把表建好', en: '2. Create the tables', steps: STOCK_PREP_GETTING_STARTED_STEP_ORDER.slice(4, 5) },
  { zh: '三、交给一线', en: '3. Hand it to the floor', steps: STOCK_PREP_GETTING_STARTED_STEP_ORDER.slice(5) },
]
const STEP_TESTID: Partial<Record<StockPrepGettingStartedStepKey, string>> = {
  'install-tables': 'stock-prep-getting-started-step-install',
  'grant-access': 'stock-prep-getting-started-step-grant-access',
  'first-project-run': 'stock-prep-getting-started-step-first-run',
}

function stepLabel(key: StockPrepGettingStartedStepKey) {
  return STOCK_PREP_GETTING_STARTED_STEP_LABEL[key]
}

// ---------------------------------------------------------------------------
// ⑤「谁能用」— the live role-catalog check (P1-3)
// ---------------------------------------------------------------------------

/** `null` until the first read settles — the FIRST-PAINT state, rendered as 「正在看…」, not as a verdict. */
const accessReadiness = ref<StockPrepOnboardingReadiness | null>(null)
const accessChecking = ref(false)
/**
 * Monotonic sequence + an unmount latch (#3365「卸载即作废」). A 「重新检查」 pressed while an earlier
 * read is still out must not be overwritten by that earlier read landing second, and neither read may
 * write into a component that is already gone.
 */
let accessSeq = 0
let accessDisposed = false
/** The in-flight soft-timeout timer, cancelled on unmount alongside the copy timers (#3365). */
let accessTimeoutTimer: ReturnType<typeof setTimeout> | null = null
onBeforeUnmount(() => {
  accessDisposed = true
  if (accessTimeoutTimer) clearTimeout(accessTimeoutTimer)
  accessTimeoutTimer = null
})

/**
 * The soft timeout. A request that neither resolves nor rejects — a hung proxy, a connection the OS
 * never tears down — would otherwise leave this card stuck on 「正在看…」 with 「重新检查」 disabled
 * forever, i.e. a page with no second way out. At the deadline the card falls to the same
 * 「? 看不到」 it uses for every other unanswered read; the in-flight request is simply ignored if it
 * ever lands late (the sequence latch below already handles that).
 */
const ACCESS_READ_TIMEOUT_MS = 15000

async function checkAccessReadiness(): Promise<void> {
  const seq = accessSeq + 1
  accessSeq = seq
  accessChecking.value = true
  if (accessTimeoutTimer) clearTimeout(accessTimeoutTimer)
  const deadline = new Promise<StockPrepOnboardingReadiness>((resolve) => {
    accessTimeoutTimer = setTimeout(() => resolve(stockPrepOnboardingReadinessUnknown(null)), ACCESS_READ_TIMEOUT_MS)
  })
  let answer: StockPrepOnboardingReadiness
  try {
    answer = await Promise.race([readStockPrepOnboardingReadiness(), deadline])
  } catch {
    // The service is documented never to reject; this is the belt to that braces, so a future change
    // there can never turn this fire-and-forget call into an unhandled rejection.
    answer = stockPrepOnboardingReadinessUnknown(null)
  } finally {
    if (accessTimeoutTimer) clearTimeout(accessTimeoutTimer)
    accessTimeoutTimer = null
  }
  if (accessDisposed || seq !== accessSeq) return
  accessReadiness.value = answer
  accessChecking.value = false
}

// Runs on mount, before any button on this page has been pressed — the wizard's whole point is that
// it tells you where the deployment stands without being asked.
onMounted(() => { void checkAccessReadiness() })

const accessStateKey = computed<string>(() => accessReadiness.value?.state ?? 'checking')
const accessRoles = computed(() => accessReadiness.value?.roles ?? [])
const accessRoleOverflow = computed(() => Math.max(0, (accessReadiness.value?.roleCount ?? 0) - accessRoles.value.length))
/** Only warn about double counting when it is actually possible — i.e. more than one qualifying role. */
const accessDoubleCounted = computed(() => (accessReadiness.value?.roleCount ?? 0) > 1)

interface AccessVerdictText {
  glyph: string
  tone: 'success' | 'warning' | 'muted'
  zh: string
  en: string
  /** The 「下一步该做什么」 line, or empty when the state needs none. */
  nextZh: string
  nextEn: string
}

/**
 * THE FOUR VERDICTS, and the words for each. Note what is NOT here: 「没完成」/「还没开始」. A role
 * catalog this account cannot read says nothing about whether the work was done, and a deployment
 * that has been serving the floor for a year would have been labelled 「还没开始」 every single time.
 */
const accessVerdict = computed<AccessVerdictText>(() => {
  const readiness = accessReadiness.value
  if (readiness === null) {
    return {
      glyph: '⋯',
      tone: 'muted',
      zh: '正在看现在有没有这样的角色…',
      en: 'Checking whether such a role exists…',
      nextZh: '',
      nextEn: '',
    }
  }
  if (readiness.state === 'ready') {
    return {
      glyph: '✔',
      tone: 'success',
      // 验收 4's own wording. Scoped on purpose: it reports the two things the catalog answers, and
      // the 「还有一件本页看不到的事」 line right below it names the third.
      zh: `有 ${readiness.roleCount} 个角色能让一线满足备料的权限要求,成员共 ${readiness.memberTotal} 人。`,
      en: `${readiness.roleCount} role(s) satisfy the stock-prep access requirement for the floor, with ${readiness.memberTotal} member(s) between them.`,
      // NOT 「这些人应该已经能打开了」. That was a sufficiency promise the gate does not back: the
      // per-user 「插件使用」 admission is a third condition this read cannot see (module header of
      // onboardingReadiness.ts), and an administrator who trusted the promise would ship a floor
      // that opens 备料 to a flat 403.
      nextZh: '这两件事本页看得到,第三件看不到(见下面那条)。最靠谱的确认方式:让其中一位一线用自己的账号真的打开一次备料工作台。',
      nextEn: 'This page can see those two things; it cannot see the third (see the line below). The reliable confirmation is to have one of those people actually open the workbench with their own account.',
    }
  }
  if (readiness.state === 'no_members') {
    return {
      glyph: '⚠',
      tone: 'warning',
      zh: `有 ${readiness.roleCount} 个角色能让一线满足备料的权限要求,但里面一个人都还没有。`,
      en: `${readiness.roleCount} role(s) satisfy the requirement, but nobody has been put in them yet.`,
      nextZh: '下一步:到「用户管理」把要用备料的人放进这个角色,再在同一个人的「插件使用」里把 stock-prep 开通。角色本身不用再动。',
      nextEn: 'Next: add the people who need stock-prep to that role under User Management, then enable stock-prep under the same person\'s "Plugin access". The role itself needs no further change.',
    }
  }
  if (readiness.state === 'no_role') {
    return {
      glyph: '⚠',
      tone: 'warning',
      zh: '还没有任何角色同时持有这两个权限码(持有 stock-prep:admin 的角色也算,同样没有)。',
      en: 'No role holds both codes yet (a role holding stock-prep:admin would also count — there is none).',
      nextZh: '怎么建,三件事:① 到「角色管理」新建一个角色(或挑一个现成的),把 stock-prep:read 和 stock-prep:operate 两个都勾上并保存 —— 两个要勾在同一个角色上;② 到「用户管理」把人放进这个角色;③ 在同一个人的「插件使用」里把 stock-prep 开通。三件都做完才生效。',
      nextEn: 'How to set it up, three things: (1) in Role Management create a role (or pick an existing one) and tick BOTH stock-prep:read and stock-prep:operate on it — both on the same role; (2) add people to that role under User Management; (3) enable stock-prep under the same person\'s "Plugin access". All three are needed.',
    }
  }
  // 「看不到」 SPLIT BY STATUS. The service collapses 403/401/404/500/502/network/HTML/unknown-shape
  // into one state on purpose (G4), but the WORDS cannot collapse with it: telling a platform
  // administrator that they lack permission because the server returned 500 is a causal claim this
  // page cannot back, and it points them at the wrong next move (see onboardingReadiness.ts's
  // `status`, which is carried precisely so this sentence can fork).
  if (readiness.status === 401 || readiness.status === 403) {
    return {
      glyph: '?',
      tone: 'muted',
      zh: '看不到 —— 当前账号读不到平台的角色目录,所以这一步是不是做好了,本页判断不了。',
      en: 'Cannot tell — this account cannot read the platform role catalog, so this page cannot judge whether this step is done.',
      nextZh: '这不代表没配。读角色目录要平台管理员;请平台管理员确认,或者用下面的「复制一份待办」把这件事交出去。',
      nextEn: 'That does not mean it is unconfigured. Reading the catalog needs a platform administrator — ask one to confirm, or hand the task off with the copy button below.',
    }
  }
  return {
    glyph: '?',
    tone: 'muted',
    zh: '看不到 —— 这次没读到平台的角色目录,所以这一步是不是做好了,本页判断不了。',
    en: 'Cannot tell — the platform role catalog could not be read this time, so this page cannot judge whether this step is done.',
    nextZh: '这不代表没配。可能是网络或服务端,也可能是当前账号没有读角色目录的权限。可以点「重新检查」再试一次;还是不行就用下面的「复制一份待办」交给平台管理员。',
    nextEn: 'That does not mean it is unconfigured. It may be the network or the server, or this account may not be allowed to read the catalog. Press "Check again", and if it still will not answer, hand it off with the copy button below.',
  }
})

/**
 * 线框 B2's second row, restated to match the gate.
 *
 * The wireframe's own gloss — 「能看安装页(只读);建表仍是平台管理员」 — describes the SMALLEST
 * thing `stock-prep:admin` does, and reading it as the whole thing is dangerous in the unsafe
 * direction: `satisfiesStockPrepAccess` returns true for that code BEFORE it looks at read/operate
 * (`stock-preparation-workbench-access.cjs`), so holding it means the queue, the confirm button and
 * the export as well. An administrator who took it for a read-only observer badge would hand out
 * full operate. It is therefore counted like any other qualifying role, and described as what it is.
 */
const accessAdminNote = computed<{ zh: string; en: string } | null>(() => {
  const readiness = accessReadiness.value
  if (readiness === null || readiness.state === 'unknown') return null
  return readiness.adminRoleCount > 0
    ? {
      zh: `上面这些角色里,有 ${readiness.adminRoleCount} 个是靠 stock-prep:admin 满足的 —— 这一码在备料里同时满足 read 和 operate(三码里最大的一个),持有它的人能打开「数据冲突确认」、能逐条确认、能导出,不只是看安装页。`,
      en: `${readiness.adminRoleCount} of the roles above qualify through stock-prep:admin — that code satisfies both read and operate here (the largest of the three), so its holders can open Data Conflicts, confirm and export, not merely view the install page.`,
    }
    : {
      zh: '没有角色持有 stock-prep:admin。一线用 read + operate 就够,不必配它;要配也请当成最大的那一码来配 —— 它同时满足 read 和 operate,不是「只能看安装页」。',
      en: 'No role holds stock-prep:admin. The floor needs only read + operate, so it is not required; if you do grant it, treat it as the largest of the three — it satisfies both read and operate, it is not a view-only install-page badge.',
    }
})

/**
 * The roles that satisfy the gate through its PLATFORM-ADMIN short-circuit (`role:admin` from the
 * role id, or the `integration:admin` code). Kept out of the verdict — every deployment has one from
 * the moment it is installed, and counting it would let this step read ✔ on a host where no one on
 * the floor can open anything — but said out loud, because they are real holders.
 */
const accessPlatformAdminNote = computed<{ zh: string; en: string } | null>(() => {
  const readiness = accessReadiness.value
  if (readiness === null || readiness.state === 'unknown' || readiness.platformAdminRoleCount < 1) return null
  return {
    zh: `另外有 ${readiness.platformAdminRoleCount} 个平台管理员档的角色,里面的人本来就能打开备料 —— 上面的判定没有把他们算进去,因为他们不是一线。`,
    en: `${readiness.platformAdminRoleCount} platform-administrator role(s) exist as well, and their members can already open stock-prep — the verdict above excludes them, because they are not the floor.`,
  }
})

// ---------------------------------------------------------------------------
// ①a「登记外接数据源」— the second live read (向导①拆分, 2026-09-10)
//
// WHY A READ AND NOT A DERIVATION. The source-binding envelope this page already holds enumerates
// external SYSTEMS, so it is SILENT about whether a data source is registered: a deployment can hold
// a working SQL Server and simply not have wired a binding to it yet. Deriving ①a from that silence
// would report 「还没登记」 to an administrator who registered one an hour ago — see
// `dataSourceRegistry.ts`'s header for the whole argument.
//
// D6 IS UNTOUCHED: that rule is about probing the CUSTOMER's database, and this reads our own
// in-process adapter list. G3 too — the service never rejects and collapses every unanswerable
// outcome into `unknown`, so a refusal becomes a badge, never a banner and never a redirect.
// ---------------------------------------------------------------------------

/** `null` until the first read settles — the FIRST-PAINT state, rendered 「? 看不到」, not a verdict. */
const dataSourceRegistry = ref<StockPrepDataSourceRegistry | null>(null)

/**
 * Fire-and-forget on mount. NO soft timeout and NO sequence latch, deliberately, because neither has
 * anything to guard here: this read has no 「重新检查」 button, so there is never a second one in
 * flight to be overtaken, and a request that never settles simply leaves ①a at its honest
 * first-paint 「? 看不到」 rather than stranding a disabled control (the two reasons ⑤ needs both).
 * The unmount latch IS shared — #3365「卸载即作废」 applies to every callback a view schedules.
 */
async function loadDataSourceRegistry(): Promise<void> {
  let answer: StockPrepDataSourceRegistry
  try {
    answer = await readStockPrepDataSourceRegistry()
  } catch {
    // The service is documented never to reject; this is the belt to that braces, so a future change
    // there can never turn this fire-and-forget call into an unhandled rejection.
    answer = stockPrepDataSourceRegistryUnknown(null)
  }
  if (accessDisposed) return
  dataSourceRegistry.value = answer
}

onMounted(() => { void loadDataSourceRegistry() })

const derivationInput = computed(() => ({
  preflight: props.preflight,
  preflightErrorStatus: props.preflightErrorStatus,
  preflightChecking: props.preflightChecking,
  installing: props.installing,
  sourcePreflight: props.sourcePreflight,
  sourcePreflightErrorStatus: props.sourcePreflightErrorStatus,
  binding: props.binding,
  // The service's own verdict plus one integer. Nothing here re-decides anything, and no connection
  // NAME exists in this projection to be rendered by accident.
  dataSourceRegistry: dataSourceRegistry.value
    ? {
        state: dataSourceRegistry.value.state,
        sqlCount: dataSourceRegistry.value.sqlCount,
        // The status rides along ONLY so a 401/403 can name the missing permission. No other
        // status produces a sentence, and no count or name is added by carrying it.
        status: dataSourceRegistry.value.status,
      }
    : null,
  roleReadiness: accessReadiness.value?.state ?? null,
}))

/**
 * F06 — is this deployment wired for the bridge that carries its own connection details?
 *
 * Read off the ACTION's own frozen kind, which the source-binding envelope already resolved
 * (`effectiveSourceKind`); nothing here re-derives it. `false` while the envelope has not arrived,
 * which is the right default: the ①a/①b instructions are what this page shows by default, and a
 * page that suppressed them on a guess would hide the only two steps most deployments need.
 */
const isLegacyBridgeDeployment = computed(
  () => props.binding?.requiredKind === STOCK_PREPARATION_LEGACY_BRIDGE_KIND,
)

const steps = computed(() => stockPrepGettingStartedSteps(derivationInput.value))
const progress = computed(() => stockPrepGettingStartedProgress(steps.value))

function badgeOf(key: StockPrepGettingStartedStepKey) {
  return STOCK_PREP_GETTING_STARTED_BADGE[steps.value[key]]
}

function evidenceOf(key: StockPrepGettingStartedStepKey) {
  return stockPrepGettingStartedEvidence(key, derivationInput.value)
}

// ---------------------------------------------------------------------------
// Which row is open. ④ never folds: it holds the page's one solid button and the missing-items list.
// The rest start folded except the next step this account can act on and anything blocked. A choice the
// reader made wins over both, and working inside a row counts as choosing to keep it open.
// ---------------------------------------------------------------------------

const readerChoice = reactive<Partial<Record<StockPrepGettingStartedStepKey, boolean>>>({})
const rowElements = new Map<StockPrepGettingStartedStepKey, HTMLElement>()
function setRowElement(key: StockPrepGettingStartedStepKey, element: HTMLElement | null): void {
  if (element) rowElements.set(key, element)
  else rowElements.delete(key)
}

function foldable(key: StockPrepGettingStartedStepKey): boolean {
  return key !== 'install-tables'
}

/** Has this step's own answer arrived? A verdict still on its way must not be announced as work to do. */
function settled(key: StockPrepGettingStartedStepKey): boolean {
  if (key === 'source-register') return dataSourceRegistry.value !== null
  if (key === 'source-connect' || key === 'source-bind') return !props.sourcePending
  if (key === 'install-tables') return !props.preflightChecking && !props.installing
  if (key === 'grant-access') return accessReadiness.value !== null
  return true
}

/** Can this account do anything about the step from here? ④⑤⑥ always offer at least a hand-off. */
function actionable(key: StockPrepGettingStartedStepKey): boolean {
  if (key === 'source-register' || key === 'source-connect') return Boolean(props.canOpenDataFactory)
  if (key === 'source-verify') return props.sourceCheckControl === 'run'
  if (key === 'source-bind') return props.canRunInstall
  return true
}

/** Nothing left to do here that this page knows of. ⑤ never badges 已完成, so its reading is used. */
function behindUs(key: StockPrepGettingStartedStepKey): boolean {
  if (steps.value[key] === 'done') return true
  if (key === 'source-register' || key === 'source-connect') return steps.value['source-bind'] === 'done'
  return key === 'grant-access' && accessReadiness.value?.state === 'ready'
}

const nextStep = computed<StockPrepGettingStartedStepKey | null>(() => {
  if (props.sourcePending) return null
  for (const key of STOCK_PREP_GETTING_STARTED_STEP_ORDER) {
    if (behindUs(key) || !actionable(key)) continue
    return settled(key) ? key : null
  }
  return null
})

function rowOpen(key: StockPrepGettingStartedStepKey): boolean {
  if (key === 'source-bind' && props.sourceNeedsAttention) return true
  return readerChoice[key] ?? (key === nextStep.value || steps.value[key] === 'blocked')
}

function toggleRow(key: StockPrepGettingStartedStepKey): void {
  if (foldable(key)) readerChoice[key] = !rowOpen(key)
}

function pinRow(key: StockPrepGettingStartedStepKey): void {
  if (foldable(key)) readerChoice[key] = true
}

async function goToStep(key: StockPrepGettingStartedStepKey): Promise<void> {
  if (foldable(key)) readerChoice[key] = true
  await nextTick()
  const row = rowElements.get(key)
  row?.focus({ preventScroll: true })
  row?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
}

/** Does this row have something to say outside its fold? */
function hasNote(key: StockPrepGettingStartedStepKey): boolean {
  if (key === 'source-register' || key === 'source-connect') {
    return !props.canOpenDataFactory && !isLegacyBridgeDeployment.value && steps.value[key] !== 'done'
  }
  if (key === 'source-verify') {
    return props.sourceCheckControl === 'denied' || Boolean(props.sourcePreflightError) || sourceFindings.value.length > 0
  }
  if (key === 'grant-access') return accessStateKey.value !== 'unknown'
  return key === 'first-project-run'
}

/** What ②'s check objected to: refusals first, then warnings. */
const sourceFindings = computed(() => [
  ...(props.sourcePreflight?.blockers ?? []).map(({ code }) => ({ code, plain: stockPrepSourceBlockerPlain(code) })),
  ...(props.sourcePreflight?.warnings ?? []).map(({ code }) => ({ code, plain: stockPrepSourceWarningPlain(code) })),
])

const preflightBlockers = computed<StockPreparationPreflightBlocker[]>(() =>
  Array.isArray(props.preflight?.blockers) ? (props.preflight!.blockers as StockPreparationPreflightBlocker[]) : [])

function blockerKind(blocker: StockPreparationPreflightBlocker): 'http' | 'env' {
  return stockPrepBlockerNeedsDeploymentData(blocker) ? 'env' : 'http'
}

const blockerPlain = stockPrepBlockerPlain
const permissionPlain = stockPrepPermissionPlain

/** The three ENTRY codes §14's own defaults panel already lists — restated here, not retyped.
 *  (`stock-prep:pull` is a modifier code and is deliberately not in the manifest; see
 *  app-manifest.test.cjs.) */
const accessCodes = computed<string[]>(() => {
  const fromManifest = props.defaults?.permissions.codes
  return Array.isArray(fromManifest) && fromManifest.length > 0
    ? fromManifest
    : ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin']
})

/**
 * The five `driven: false` steps and the four driven ones, straight off the shared descriptor table.
 * Counted rather than typed, so a step that changes sides in `installRun.ts` changes here with it.
 */
const heldPlanRows = computed(() => STOCK_PREPARATION_INSTALL_STEPS.filter((descriptor) => !descriptor.driven))
const heldCount = computed(() => heldPlanRows.value.length)
const drivenCount = computed(() => STOCK_PREPARATION_INSTALL_STEPS.length - heldPlanRows.value.length)

/**
 * How many steps still need a person AFTER a passing run. A run's SKIPs are exactly those steps, so
 * the report's own count is used when there is one; before/without a report the structural count is
 * the honest answer. This is the number the hand-off card quotes instead of claiming a trial run.
 */
const outstandingSteps = computed(() => (
  typeof props.report?.skipCount === 'number' && props.report.skipCount > 0 ? props.report.skipCount : heldCount.value
))

const showCompletion = computed(() => props.report?.pass === true)

/**
 * What the hand-off card is allowed to say about WHO can open the address it is about to hand over.
 * Straight off step⑤'s live answer — the two cards used to be able to say opposite things on one
 * screen (⑤:「还没有任何角色…」 / card:「把地址发给他们」), and the confident one was the false one.
 */
const handoffReadiness = computed<{ zh: string; en: string }>(() => {
  const readiness = accessReadiness.value
  const state = readiness?.state ?? null
  if (state === 'ready') {
    return {
      zh: `第⑤步现在看到:有 ${readiness!.roleCount} 个角色能让一线满足权限要求,成员共 ${readiness!.memberTotal} 人。还有每个人的「插件使用」要开通 stock-prep,那一步本页看不到 —— 先让一位一线打开一次确认,再群发。`,
      en: `Step ⑤ currently reads: ${readiness!.roleCount} qualifying role(s) with ${readiness!.memberTotal} member(s). Each person still needs stock-prep enabled under "Plugin access", which this page cannot see — have one of them open it once before you send this to everyone.`,
    }
  }
  if (state === 'no_role' || state === 'no_members') {
    return {
      zh: '先别急着群发:第⑤步现在看到的是权限还没配齐(上面第⑤步写了差哪一步)。现在发过去,他们打开会是没权限。',
      en: 'Hold off on sending this out: step ⑤ currently reads that access is not set up yet (it says which part is missing). If you send it now, they will be refused when they open it.',
    }
  }
  return {
    zh: '发之前先确认谁能用:第⑤步这个账号看不到,本页判断不了权限配没配好。',
    en: 'Before you send it, confirm who can use it: this account cannot read step ⑤\'s answer, so this page cannot judge whether access is set up.',
  }
})

// ---------------------------------------------------------------------------
// Copy buttons — every payload below is authored/constant text plus, at most, a clamped blocker
// CODE. Nothing interpolates a server message, a project number or a material value (values-free).
// ---------------------------------------------------------------------------

type CopyLabelState = 'copy' | 'copied'

/** Every timer this component schedules, cancelled on unmount (#3365「卸载即作废」). */
const copyResetTimers = new Set<ReturnType<typeof setTimeout>>()
onBeforeUnmount(() => {
  for (const timer of copyResetTimers) clearTimeout(timer)
  copyResetTimers.clear()
})

function makeCopyState() {
  const state = ref<CopyLabelState>('copy')
  let timer: ReturnType<typeof setTimeout> | null = null
  async function run(text: string): Promise<void> {
    // `copyTextToClipboard`'s own fallback path calls `document.execCommand`, which some hosts (and
    // this project's jsdom test environment) do not implement at all rather than answering `false` —
    // caught here so an environment without ANY copy mechanism degrades to "nothing happened" instead
    // of an unhandled rejection out of a fire-and-forget click handler.
    let ok = false
    try {
      ok = await copyTextToClipboard(text)
    } catch {
      ok = false
    }
    if (ok) {
      state.value = 'copied'
      if (timer) {
        clearTimeout(timer)
        copyResetTimers.delete(timer)
      }
      timer = setTimeout(() => {
        state.value = 'copy'
        if (timer) copyResetTimers.delete(timer)
      }, 3000)
      copyResetTimers.add(timer)
    }
  }
  return { state, run }
}

const blockerCopy = makeCopyState()
const blockerCopyLabel = blockerCopy.state
/**
 * I-9: an `env` blocker's payload carries the route's OWN `fix.run` line VERBATIM. That line is the
 * thing the person on the deployment machine actually executes, and rewriting it is rewriting the
 * fix — the same discipline the disclosure further down this page already applies to it. It is a
 * server-authored deployment instruction (an env var name and a path shape), never response data
 * about a customer's rows, so it stays values-free.
 */
function copyBlockerForOps(blocker: StockPreparationPreflightBlocker): void {
  const plain = blockerPlain(blocker.code)
  const sentence = plain ? bi(plain.zhNext || plain.zh, plain.enNext || plain.en) : blocker.what
  const run = blocker.fix?.run
  void blockerCopy.run(run ? `${blocker.code} — ${sentence}\n${run}` : `${blocker.code} — ${sentence}`)
}

const installTodoCopy = makeCopyState()
const installTodoCopyLabel = installTodoCopy.state
/**
 * 线框 F's hand-off payload. It names WHICH blockers are outstanding (by code + the committed
 * sentence for that code), because "第 4 步卡住了" alone makes the recipient re-run the check the
 * sender just ran. Codes and committed prose only — never `blocker.what`, which is server text.
 */
function copyInstallTodo(): void {
  const lines = preflightBlockers.value.map((blocker) => {
    const plain = blockerPlain(blocker.code)
    return plain ? `· ${blocker.code} — ${bi(plain.zh, plain.en)}` : `· ${blocker.code}`
  })
  // THE ROUTE IN THIS SENTENCE IS A PLACE ON A SCREEN, so it moves when the screen does. P1-1 gave
  // 开始使用 its own rail item, which means it is no longer 「『数据来源与体检』最上面的那一段」 — an
  // administrator following the old wording would land on a page with no wizard on it. Asserted in
  // StockPreparationGettingStarted.spec.ts so the next move of this view reddens a test rather than
  // a chat message somebody already pasted.
  const head = bi(
    '备料工作台第 4 步(建表)还没过。请平台管理员打开备料工作台 → 左栏「开始使用」→ 第④步 → 点「开始安装」。重复运行是安全的。',
    'Stock-prep step 4 (create the tables) has not passed. Please have a platform administrator open the stock-preparation workbench → "Getting started" in the left rail → step ④ → press "Start install". Running it again is safe.',
  )
  const detail = lines.length > 0
    ? `\n${bi('还差这些:', 'Outstanding:')}\n${lines.join('\n')}`
    : ''
  void installTodoCopy.run(`${head}${detail}`)
}

const accessTodoCopy = makeCopyState()
const accessTodoCopyLabel = accessTodoCopy.state
/**
 * THREE steps, not two. The role and the membership are the two this page can check; the per-user
 * 「插件使用」 admission is the one it cannot, and it is the one that is missed by default — adding
 * an EXISTING user to a role writes no admission row, so a to-do that stopped at step two would be
 * followed to the letter and still leave the floor at 403.
 */
function copyAccessTodo(): void {
  void accessTodoCopy.run(bi(
    '请帮备料工作台配一下权限,三件事:① 在「角色管理」创建或确认一个角色,同时持有 stock-prep:read 与 stock-prep:operate(两个勾在同一个角色上;已有持 stock-prep:admin 的角色也可以,那一码同时满足这两项);② 在「用户管理」把要用它的人放进这个角色;③ 在同一个人的「插件使用」里把 stock-prep 开通 —— 把已有的人加进角色不会自动开通,漏了第三步他们打开备料还是没权限。',
    'Please set up permissions for the stock-prep workbench — three things: (1) in Role Management create or confirm one role holding both stock-prep:read and stock-prep:operate (both on the same role; an existing role holding stock-prep:admin also works, as that code satisfies both); (2) in User Management add the people who need it to that role; (3) enable stock-prep under the same person\'s "Plugin access" — adding an existing user to a role does not enable it automatically, and without step 3 they are still refused.',
  ))
}

const linkCopy = makeCopyState()
const linkCopyLabel = linkCopy.state
function copyWorkbenchLink(): void {
  void linkCopy.run(`${window.location.origin}/stock-prep`)
}

const handoffCopy = makeCopyState()
const handoffCopyLabel = handoffCopy.state
/**
 * THE ONE PAYLOAD THAT LEAVES THIS SYSTEM. It gets pasted into a customer group chat, so every
 * sentence has to survive being read by someone who cannot check it against the page.
 * It therefore does NOT name a landing tab — which tab a person lands on depends on their own
 * permissions (`landsOnStockPrepProjectBoard`: read+operate → 项目备料页; read-only → 数据冲突确认), and
 * an earlier cut asserted 「进去直接是数据冲突确认」 for everyone, which is wrong for exactly the audience
 * this message is addressed to. It also does not claim the deployment "装好了" — this component
 * cannot know that a project has ever run through it.
 */
function copyHandoffMessage(): void {
  // THE LEAD SENTENCE IS THE CLAIM, so it follows step⑤ rather than `report.pass`. 「可以用了」 is a
  // statement about the READER's access, which `pass` (= the install run had no failure) does not
  // support on its own; sending it while no role qualifies is a promise the page can already see is
  // false. The rest of the message — the five steps and the 「打不开就找管理员」 tail — is identical
  // either way, because it is true either way.
  const ready = accessReadiness.value?.state === 'ready'
  const zhLead = ready
    ? '备料工作台可以用了:用自己的账号打开 /stock-prep。'
    : '备料工作台请先试着打开一次:用自己的账号打开 /stock-prep。'
  const enLead = ready
    ? 'The stock-prep workbench is ready to use: open /stock-prep with your own account.'
    : 'Please try opening the stock-prep workbench once: open /stock-prep with your own account.'
  void handoffCopy.run(bi(
    // R-33 (2026-10-08): the floor no longer pulls, so the message names the 拉取人员 for the two
    // pull steps rather than telling the reader to press a button they may not have.
    `${zhLead}用法:找到您的项目 → 由拉取人员从 PLM 拉进来 → 有拿不准的就逐条拿主意 → 请拉取人员再同步一次 → 导出 Excel。打不开或看不到项目,说明权限还没配到您头上,找管理员。`,
    `${enLead} How to use it: find your project → a pull operator (拉取人员) pulls it in from PLM → decide anything the system is unsure about → ask the pull operator to sync once more → export to Excel. If it will not open, or shows no projects, your account has not been granted access yet — ask an administrator.`,
  ))
}
</script>

<style scoped>
.stock-prep-gs {
  --ink: var(--ms-text-1);
  --sub: var(--ms-text-2);
  --line: var(--ms-border-light);
  --paper: var(--ms-bg-card);
  --blue: var(--sp-accent, var(--ms-color-primary));
  --inset: clamp(16px, 2.1vw, 30px);
  container: getting-started / inline-size;
  display: grid;
  gap: 18px;
  min-width: 0;
  color: var(--ink);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.stock-prep-gs :is(p, h2, h3, ul, ol) {
  margin: 0;
}

.stock-prep-gs__header {
  display: grid;
  gap: 8px;
}

.stock-prep-gs__heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 20px;
}

.stock-prep-gs__title {
  font-size: clamp(22px, 2.1vw, 29px);
  font-weight: 700;
  line-height: 1.35;
}

.stock-prep-gs__progress {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--sub);
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}

.stock-prep-gs__bar {
  width: 140px;
  height: 6px;
  overflow: hidden;
  border-radius: 3px;
  background: color-mix(in srgb, var(--sub) 18%, var(--paper));
}

.stock-prep-gs__bar i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--blue);
}

.stock-prep-gs__intro {
  color: var(--sub);
  font-size: 15px;
}

.stock-prep-gs__next {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
  width: fit-content;
  max-width: 100%;
  margin-top: 4px;
  padding: 10px 16px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--blue) 8%, var(--paper));
  color: var(--sub);
}

.stock-prep-gs__next-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.stock-prep-gs__next-link:hover {
  text-decoration: underline;
}

.stock-prep-gs__map {
  display: grid;
  gap: 18px;
  min-width: 0;
}

.stock-prep-gs__group,
.stock-prep-gs__complete {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
}

.stock-prep-gs__group-title {
  font-size: 17px;
  font-weight: 650;
}

.stock-prep-gs__group > .stock-prep-gs__group-title {
  padding: 16px var(--inset);
}

.stock-prep-gs__complete {
  display: grid;
  gap: 10px;
  padding: 22px var(--inset);
  border-color: light-dark(#067451, #72dfb0);
}

.stock-prep-gs__rows {
  padding: 0;
  list-style: none;
}

.stock-prep-gs__step {
  border-top: 1px solid var(--line);
  scroll-margin-top: 80px;
}

.stock-prep-gs__step:focus {
  outline: none;
}

.stock-prep-gs__head {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) auto 14px;
  align-items: center;
  gap: 4px 14px;
  padding: 16px var(--inset);
  list-style: none;
}

.stock-prep-gs__head::-webkit-details-marker {
  display: none;
}

summary.stock-prep-gs__head {
  cursor: pointer;
}

summary.stock-prep-gs__head:hover {
  background: color-mix(in srgb, var(--blue) 3%, var(--paper));
}

summary.stock-prep-gs__head::after {
  content: '';
  width: 7px;
  height: 7px;
  border-right: 1.5px solid var(--sub);
  border-bottom: 1.5px solid var(--sub);
  transform: translateY(-2px) rotate(45deg);
}

.stock-prep-gs__fold[open] > summary.stock-prep-gs__head::after {
  transform: translateY(2px) rotate(225deg);
}

.stock-prep-gs__glyph {
  font-size: 15px;
  text-align: center;
}

.stock-prep-gs__head-text {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 14px;
  min-width: 0;
}

.stock-prep-gs__step-label {
  font-size: 16px;
  font-weight: 600;
}

.stock-prep-gs__evidence,
.stock-prep-gs__hint {
  color: var(--sub);
  font-size: 13px;
}

.stock-prep-gs__badge {
  padding: 3px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 9%, var(--paper));
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}

.stock-prep-gs__badge,
.stock-prep-gs__glyph { color: var(--sub); }
.stock-prep-gs__badge--success,
.stock-prep-gs__glyph--success { color: light-dark(#067451, #72dfb0); }
.stock-prep-gs__badge--warning,
.stock-prep-gs__glyph--warning { color: light-dark(#985300, #f8c36c); }
.stock-prep-gs__badge--danger,
.stock-prep-gs__glyph--danger { color: light-dark(#b13435, #ff9a95); }

/* Body and note start under the label, not under the glyph. */
.stock-prep-gs__body,
.stock-prep-gs__note {
  display: grid;
  gap: 12px;
  min-width: 0;
  padding: 0 var(--inset) 18px calc(var(--inset) + 34px);
}

.stock-prep-gs__note {
  gap: 8px;
  color: var(--sub);
  font-size: 13px;
}

.stock-prep-gs__line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 18px;
}

.stock-prep-gs__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.stock-prep-gs__button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-height: 40px;
  padding: 6px 18px;
  border: 1px solid var(--ms-border);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
}

.stock-prep-gs__button:hover {
  border-color: var(--blue);
  color: var(--blue);
}

.stock-prep-gs__button--small {
  justify-self: start;
  min-height: 32px;
  padding: 3px 12px;
  font-size: 13px;
}

/* One solid button per screen: 「开始安装」, or the hand-off when that is this reader's real action. */
.stock-prep-gs__button--primary,
.stock-prep-gs__button--primary:hover {
  border-color: #245dce;
  background: #245dce;
  color: #fff;
  font-weight: 600;
}

.stock-prep-gs__button--primary:hover {
  filter: brightness(0.93);
}

.stock-prep-gs__button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.stock-prep-gs :is(button, a, summary):focus-visible,
.stock-prep-gs__step:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}

.stock-prep-gs__blockers {
  display: grid;
  gap: 12px;
  padding: 0;
  list-style: none;
}

.stock-prep-gs__blocker {
  display: grid;
  gap: 3px;
  padding-left: 12px;
  border-left: 3px solid light-dark(#d88b22, #f8c36c);
  color: var(--sub);
}

.stock-prep-gs__blocker strong {
  color: var(--ink);
  font-weight: 600;
}

.stock-prep-gs__alert {
  display: grid;
  gap: 3px;
  padding: 10px 14px;
  border-radius: 8px;
  background: color-mix(in srgb, #e36c37 9%, var(--paper));
  color: light-dark(#9f361a, #ffb196);
}

.stock-prep-gs__token {
  color: var(--sub);
  font-size: 12px;
}

.stock-prep-gs__plan {
  display: grid;
  gap: 6px;
  color: var(--sub);
}

.stock-prep-gs__more > summary {
  width: fit-content;
  padding: 4px 0;
  color: var(--blue);
  cursor: pointer;
}

.stock-prep-gs .stock-prep-gs__more > :not(summary) {
  margin-top: 8px;
}

.stock-prep-gs__more ul {
  display: grid;
  gap: 8px;
  padding-left: 1.2em;
}

.stock-prep-gs__more li > * + * {
  margin-left: 8px;
}

.stock-prep-gs__more :is(p, li) {
  color: var(--sub);
}

.stock-prep-gs__more strong {
  color: var(--ink);
  font-weight: 600;
}

@container getting-started (max-width: 560px) {
  .stock-prep-gs__title { font-size: 21px; }
  .stock-prep-gs__head { gap: 4px 10px; padding-block: 14px; }
  .stock-prep-gs__body,
  .stock-prep-gs__note { padding-left: var(--inset); }
}
</style>
