<template>
  <div class="stock-prep-install" data-testid="stock-prep-install" :data-mode="props.mode">
    <!-- Every mode reports this component's own failed reads, first: the wizard is driven by the same
         reads and would otherwise show 「? 看不到」 without saying why. -->
    <p v-if="errorStatus !== null" class="stock-prep-install__error" data-testid="stock-prep-install-error">
      {{ bi(readFailed.zh, readFailed.en) }}
      <code class="stock-prep-install__token">HTTP {{ errorStatus }}</code>
      <span v-if="readFailed.zhNext" class="stock-prep-install__hint" data-testid="stock-prep-install-error-next">
        {{ bi(readFailed.zhNext, readFailed.enNext ?? '') }}
      </span>
      <button type="button" data-testid="stock-prep-install-error-copy" @click="copyReadError(errorStatus)">
        {{ readErrorCopyLabel === 'copy' ? bi('复制这条报错', 'Copy this error') : bi('已复制', 'Copied') }}
      </button>
    </p>

    <!-- 「部署」 and 「数据来源与体检」 are two views of this one component and one data load:
         `wizard` renders the steps alone, `review` everything but them. -->
    <StockPreparationGettingStarted
      v-if="props.mode !== 'review'"
      :defaults="defaults"
      :preflight="preflight"
      :preflight-error-status="preflightErrorStatus"
      :preflight-checking="preflightPending"
      :installing="installing"
      :source-preflight="sourcePreflight"
      :source-preflight-error-status="sourcePreflightErrorStatus"
      :binding="sourceBinding"
      :report="report"
      :can-run-install="canRun"
      :busy="busy"
      :source-check-control="wizardSourceCheckControl"
      :can-open-data-factory="canOpenDataFactory"
      :source-pending="sourceStatus === null || sourceStatus.state === 'loading'"
      :source-needs-attention="sourceStatus?.needsAttention"
      :source-preflight-error="wizardSourceError"
      :install-failure="installFailure"
      @run-preflight-check="loadPreflight"
      @run-source-preflight="loadSourcePreflight()"
      @run-install="startInstall"
      @navigate-stage="emit('navigate-stage', $event)"
    >
      <!-- One panel per page: step ③ holds it here, 数据来源与体检 mounts it on its own below. -->
      <template #source>
        <StockPreparationSourceBindingPanel embedded :scope="scope" @binding-read="onBindingRead" @status="sourceStatus = $event" />
      </template>
    </StockPreparationGettingStarted>

    <template v-if="props.mode !== 'wizard'">
    <header class="stock-prep-install__header">
      <h2 class="stock-prep-install__title" data-testid="stock-prep-install-title">{{ bi('数据来源与体检', 'Sources & Health Check') }}</h2>
      <p class="stock-prep-install__intro" data-testid="stock-prep-install-intro">
        {{ bi(
          '看备料读哪个库、这套部署还缺什么，再把表建好。跳过的步骤是留给人做的事，不是装失败了。',
          'See which database stock prep reads and what this deployment still lacks, then create the tables. A skipped step is work left for a person, not a failed install.',
        ) }}
      </p>
    </header>

    <!-- Only what this page already knows. Anything not checked says so, and is never green. -->
    <dl class="stock-prep-install__status-strip" data-testid="stock-prep-install-status">
      <div
        v-for="cell in statusCells"
        :key="cell.id"
        data-testid="stock-prep-install-status-cell"
        :data-cell="cell.id"
        :data-tone="cell.tone"
      >
        <dt>{{ cell.label }}</dt>
        <dd><strong>{{ cell.value }}</strong><span v-if="cell.note">{{ cell.note }}</span></dd>
      </div>
    </dl>

    <StockPreparationSourceBindingPanel v-if="props.mode === 'review'" :scope="scope" @binding-read="onBindingRead" @status="sourceStatus = $event" />

    <section
      class="stock-prep-install__section-group"
      data-testid="stock-prep-install-review-section"
      :aria-label="bi('体检与安装', 'Health check and install')"
    >
    <!-- ===================================================================
         PREFLIGHT — 查. Read tier, provisions nothing, so it runs once by
         itself when the page opens; the button repeats it. Every blocker now
         leads with what is missing and what to do about it; the route's own
         paste-able fix line stays VERBATIM inside the disclosure, because an
         operator copies that line and a rewritten fix is a wrong fix.
         =================================================================== -->
    <section class="stock-prep-install__card" data-testid="stock-prep-install-preflight">
      <h3 class="stock-prep-install__section-title">{{ bi('体检：这套部署缺什么', 'Health check: what this deployment is missing') }}</h3>
      <p class="stock-prep-install__hint">
        {{ bi(
          '只看不动：不创建任何东西，不改任何设置。',
          'This only looks: it creates nothing and changes no setting.',
        ) }}
      </p>
      <button
        type="button"
        class="stock-prep-install__primary"
        data-testid="stock-prep-install-preflight-run"
        :disabled="busy"
        @click="loadPreflight"
      >
        {{ preflightAnswered ? bi('重新检查', 'Check again') : bi('检查一下', 'Run the check') }}
      </button>

      <template v-if="preflight">
        <p class="stock-prep-install__ready" data-testid="stock-prep-install-preflight-result">
          <strong>{{ preflight.ready
            ? bi('都齐了,可以安装。', 'Everything is in place — ready to install.')
            : bi('还差 ' + preflight.blockers.length + ' 项,未就绪。下面逐条写了缺什么、怎么补。',
                 preflight.blockers.length + ' thing(s) still missing — not ready yet. Each one below says what is missing and how to supply it.') }}</strong>
        </p>

        <!-- The env is POLLUTED and the server withheld what is in it. A count, never the content:
             the whole point of the server-side filter is that a non-namespace allowlist entry has no
             path to this page, so the page can only ever say how many there were. -->
        <p
          v-if="pollutedAllowlistCount > 0"
          class="stock-prep-install__hint"
          data-testid="stock-prep-install-allowlist-polluted"
        >
          {{ bi(
            '服务器上「允许写入的表」这份清单里有 ' + pollutedAllowlistCount + ' 项不属于本应用的命名空间。它们没有传到本页(服务端已扣下),请到部署机上核对那一项配置。',
            pollutedAllowlistCount + ' entr(y/ies) on the server\'s "tables that may be written" list do not belong to this application\'s namespace. They never reach this page — the server withholds them — so check that setting on the deployment machine.',
          ) }}
        </p>

        <ul class="stock-prep-install__list stock-prep-install__list--plain">
          <li
            v-for="blocker in preflight.blockers"
            :key="blocker.code"
            data-testid="stock-prep-install-blocker"
          >
            <strong v-if="blockerPlain(blocker.code)">
              {{ bi(blockerPlain(blocker.code)!.zh, blockerPlain(blocker.code)!.en) }}
            </strong>
            <strong v-else>{{ blocker.what }}</strong>
            <small
              v-if="blockerPlain(blocker.code)"
              class="stock-prep-install__hint"
              data-testid="stock-prep-install-blocker-next"
            >{{ bi(blockerPlain(blocker.code)!.zhNext || '', blockerPlain(blocker.code)!.enNext || '') }}</small>
            <!-- The code stays visible: it is what an implementer greps and what we ask for in a
                 support thread. It is now subordinate to the sentence that explains it. -->
            <code class="stock-prep-install__token">{{ blocker.code }}</code>
          </li>
        </ul>

        <details class="stock-prep-install__more" data-testid="stock-prep-install-fences">
          <summary>{{ bi('这套部署当前的边界状态', 'The boundaries, as this deployment reports them') }}</summary>
        <ul class="stock-prep-install__list stock-prep-install__list--plain">
          <li v-for="fence in postureRows" :key="fence.id" data-testid="stock-prep-install-fence">
            <span v-if="posturePlain(fence.id)">{{ bi(posturePlain(fence.id)!.zh, posturePlain(fence.id)!.en) }}</span>
            <span v-else><code>{{ fence.id }}</code></span>
            <em class="stock-prep-install__tag stock-prep-install__tag--locked">{{ fenceStateLabel(fence.state) }}</em>
          </li>
        </ul>
        </details>

        <StockPrepTechnicalDetails testid="stock-prep-install-preflight-tech">
          <dl>
            <dt>{{ bi('预检路由', 'Preflight route') }}</dt>
            <dd><code>{{ preflightRoute }}</code></dd>
            <dt v-if="preflight.blockers.length > 0">{{ bi('阻断项与修复行(原样可粘)', 'Blockers and their paste-able fix lines') }}</dt>
            <dd v-if="preflight.blockers.length > 0">
              <ul>
                <li v-for="blocker in preflight.blockers" :key="blocker.code">
                  <code>{{ blocker.code }}</code> — {{ blocker.what }}
                  <!-- VERBATIM. The operator copies this line; rewriting it would be rewriting the
                       fix, so this element carries the route's own `run` string and nothing else. -->
                  <pre v-if="blocker.fix" class="stock-prep-install__run" data-testid="stock-prep-install-blocker-fix"><code>{{ blocker.fix.run }}</code></pre>
                </li>
              </ul>
            </dd>
            <dt>{{ bi('围栏姿态(服务端读数)', 'Fence posture (server reading)') }}</dt>
            <dd>
              <ul>
                <li
                  v-for="fence in postureRows"
                  :key="fence.id"
                  data-testid="stock-prep-install-preflight-posture"
                >
                  <code>{{ fence.id }}</code> = <code>{{ fence.state }}</code>
                  <span v-if="fence.envVar"> · <code>{{ fence.envVar }}</code></span>
                </li>
              </ul>
            </dd>
          </dl>
        </StockPrepTechnicalDetails>
      </template>
    </section>

    <!-- ===================================================================
         源就绪预检 + 拓扑自测 — the OTHER half of 体检.
         The section above asks what THIS deployment is missing. This one asks
         what the CUSTOMER'S source is, and measures the answer: reachable /
         has real data / which schema shape / whose schema. Read-only.
         It exists because two live failures were invisible without it — a plan
         configured for one topology against a source shaped like another (the
         run "succeeded" with zero rows), and an empty test database discovered
         many steps too late.
         =================================================================== -->
    <!-- I-11 (P0-7): said ONCE, and physically BETWEEN the two cards, because the sentence uses the
         words 上面/下面 and therefore only means what it says from here. Inside the card below it,
         「上面」 read as that card's own heading and the sentence taught the split backwards. The
         wording follows THIS page's order (deployment preflight above, source readiness below); if
         P1-7 ever reorders the two cards, this sentence moves with them. -->
    <p class="stock-prep-install__hint" data-testid="stock-prep-install-preflight-relation">
      {{ bi(twoPreflightRelation.zh, twoPreflightRelation.en) }}
    </p>

    <section class="stock-prep-install__card" data-testid="stock-prep-source-preflight">
      <h3 class="stock-prep-install__section-title">{{ bi('源就绪预检：对方的库能不能接', 'Source readiness: can we connect to the customer’s database') }}</h3>
      <p class="stock-prep-install__hint">
        {{ bi(
          '只读不写：每张表读一小页，看看能不能接。不改对方任何东西。',
          'Read-only: one small page from each table, to see whether it will work. It changes nothing on their side.',
        ) }}
      </p>

      <button
        v-if="canCheckSource"
        type="button"
        data-testid="stock-prep-source-preflight-run"
        :disabled="busy"
        @click="loadSourcePreflight()"
      >
        {{ bi('检查这个源', 'Check this source') }}
      </button>
      <!-- I-12 (P0-7): it never runs on page load (D6) — said out loud beside the one button that
           runs it.

           R12: this new <p> sits between the button and the denied line, which USED to be a
           `v-if`/`v-else` pair. Rather than leave a chain an unrelated later insert could break in
           silence, the denied line is now an explicit `v-if="!canCheckSource"`. Same two states,
           no adjacency requirement. -->
      <p v-if="canCheckSource" class="stock-prep-install__hint" data-testid="stock-prep-source-preflight-button-note">
        {{ bi(sourcePreflightButtonNote.zh, sourcePreflightButtonNote.en) }}
      </p>
      <p v-if="!canCheckSource" class="stock-prep-install__hint" data-testid="stock-prep-source-preflight-denied">
        {{ bi(
          '这一步要读对方的库,所以只有对接权限的人能点。装配置的人看得到结果,点不了按钮。',
          'This reads the customer’s database, so only an integration role may run it. Everyone here can read the result; not everyone can press the button.',
        ) }}
      </p>

      <p
        v-if="sourcePreflightErrorStatus !== null"
        class="stock-prep-install__hint"
        data-testid="stock-prep-source-preflight-error"
      >
        {{ bi(sourcePreflightErrorText.zh, sourcePreflightErrorText.en) }}
        <code class="stock-prep-install__token">{{ sourcePreflightErrorStatus }}</code>
        <span v-if="sourcePreflightErrorText.zhNext" class="stock-prep-install__hint" data-testid="stock-prep-source-preflight-error-next">
          {{ bi(sourcePreflightErrorText.zhNext, sourcePreflightErrorText.enNext ?? '') }}
        </span>
        <button type="button" data-testid="stock-prep-source-preflight-error-copy" @click="copyReadError(sourcePreflightErrorStatus)">
          {{ readErrorCopyLabel === 'copy' ? bi('复制这条报错', 'Copy this error') : bi('已复制', 'Copied') }}
        </button>
      </p>

      <template v-if="sourcePreflight">
        <p class="stock-prep-install__ready" data-testid="stock-prep-source-preflight-verdict">
          <strong>{{ sourceVerdictText }}</strong>
        </p>
        <!-- I-10 (P0-7, G5): a `no-go` reading is a diagnosis, never a gate — this line is the whole
             point of that guarantee being visible rather than merely true in the code. -->
        <p
          v-if="sourcePreflight.verdict === 'no-go'"
          class="stock-prep-install__hint"
          data-testid="stock-prep-source-preflight-no-go-disclaimer"
        >
          {{ bi(sourceNoGoDisclaimer.zh, sourceNoGoDisclaimer.en) }}
        </p>

        <!-- THE WAY OUT of a cap standoff. Rendered ONLY for that state: this is not a general
             override, and offering it next to a decisive measurement would invite someone to wave
             that measurement away. -->
        <div
          v-if="sourceUndecidableAtCap"
          class="stock-prep-install__hint"
          data-testid="stock-prep-source-preflight-declare"
        >
          <p>
            {{ bi(
              '两条路都超过了抽样上限,抽样分不出主次。如果对方已经确认过以哪条为准,在这里指定,本页会照那条继续检查:',
              'Both routes exceed the sample limit, so the sample cannot rank them. If they have already confirmed which one is authoritative, declare it here and the check continues against that one:',
            ) }}
          </p>
          <button
            v-for="option in declarableBridges"
            :key="option"
            type="button"
            data-testid="stock-prep-source-preflight-declare-option"
            :data-bridge="option"
            :disabled="busy"
            @click="loadSourcePreflight(option)"
          >
            {{ bi('按「', 'Declare “') }}{{ sourceBridgeText(option) }}{{ bi('」继续', '”') }}
          </button>
        </div>

        <ul class="stock-prep-install__list stock-prep-install__list--plain">
          <li
            v-for="blocker in sourcePreflight.blockers"
            :key="blocker.code"
            data-testid="stock-prep-source-preflight-blocker"
          >
            <strong v-if="sourceBlockerPlain(blocker.code)">
              {{ bi(sourceBlockerPlain(blocker.code)!.zh, sourceBlockerPlain(blocker.code)!.en) }}
            </strong>
            <strong v-else>{{ blocker.code }}</strong>
            <small
              v-if="sourceBlockerPlain(blocker.code)"
              class="stock-prep-install__hint"
              data-testid="stock-prep-source-preflight-blocker-next"
            >{{ bi(sourceBlockerPlain(blocker.code)!.zhNext || '', sourceBlockerPlain(blocker.code)!.enNext || '') }}</small>
            <code v-if="sourceBlockerPlain(blocker.code)" class="stock-prep-install__token">{{ blocker.code }}</code>
          </li>
          <li
            v-for="warning in sourcePreflight.warnings"
            :key="warning.code"
            data-testid="stock-prep-source-preflight-warning"
          >
            <span v-if="sourceWarningPlain(warning.code)">
              {{ bi(sourceWarningPlain(warning.code)!.zh, sourceWarningPlain(warning.code)!.en) }}
            </span>
            <span v-else><code>{{ warning.code }}</code></span>
            <small
              v-if="sourceWarningPlain(warning.code)"
              class="stock-prep-install__hint"
            >{{ bi(sourceWarningPlain(warning.code)!.zhNext || '', sourceWarningPlain(warning.code)!.enNext || '') }}</small>
            <code v-if="sourceWarningPlain(warning.code)" class="stock-prep-install__token">{{ warning.code }}</code>
          </li>
        </ul>

        <details ref="measurementsFold" class="stock-prep-install__more" data-testid="stock-prep-source-preflight-measurements" :open="sourceMeasurementsMatter">
          <summary>{{ bi('每一项检查的结果', 'The result of each check') }}</summary>
        <!-- Each line a SERVER measurement rendered — never a judgement made here. -->
        <ul class="stock-prep-install__list stock-prep-install__list--plain">
          <li
            v-for="row in sourceCheckRows"
            :key="row.id"
            data-testid="stock-prep-source-preflight-check"
            :data-check="row.id"
            :data-ok="row.ok ? 'yes' : 'no'"
            :data-state="row.unknown ? 'unknown' : (row.ok ? 'yes' : 'no')"
          >
            <!-- Three states, not two: a check the SERVER did not evaluate renders as 未评估 rather
                 than borrowing either verdict. `data-ok` keeps its two values so existing selectors
                 read unchanged; `data-state` is where the third one lives. -->
            <span
              class="stock-prep-install__status"
              :class="row.unknown
                ? 'stock-prep-install__status--pending'
                : (row.ok ? 'stock-prep-install__status--ok' : 'stock-prep-install__status--fail')"
            >{{ row.unknown ? bi('未评估', 'not checked') : (row.ok ? bi('是', 'yes') : bi('否', 'no')) }}</span>
            <span v-if="sourceCheckPlain(row.id)">{{ bi(sourceCheckPlain(row.id)!.zh, sourceCheckPlain(row.id)!.en) }}</span>
            <span v-else><code>{{ row.id }}</code></span>
            <code class="stock-prep-install__token">{{ row.token }}</code>
          </li>
        </ul>

        <!-- The measured shape, in words. This sentence is the whole feature: an implementer used to
             have to read someone else's schema for an afternoon to learn it.
             The lead-in changes with PROVENANCE — 实测 vs 按指定 — so a declared bridge is never read
             back as a measured one. -->
        <p class="stock-prep-install__hint" data-testid="stock-prep-source-preflight-shape">
          {{ sourcePreflight.checks.topology.bridgeSource === 'declared'
            ? bi('按你指定:这家的 BOM ', 'As you declared: this customer’s BOM hangs ')
            : bi('实测:这家的 BOM ', 'Measured: this customer’s BOM hangs ') }}
          <strong>{{ sourceBridgeText(sourcePreflight.checks.topology.detectedBridge) }}</strong>
          {{ bi(';当前配置按 ', '; the current configuration assumes it hangs ') }}
          <strong>{{ sourceBridgeText(sourcePreflight.checks.topology.configuredBridge) }}</strong>
          {{ bi(' 走。', '.') }}
          <template v-if="sourcePreflight.checks.quantityField.resolvedSlot">
            {{ bi('数量实测在 ', 'The quantity was measured in ') }}
            <code class="stock-prep-install__token">{{ sourcePreflight.checks.quantityField.resolvedSlot }}</code>
            {{ bi('。', '.') }}
          </template>
          <template v-else-if="sourcePreflight.checks.quantityField.measuredAmbiguous">
            {{ bi('数量有多列都像,没敢挑:', 'Several columns look like the quantity, so none was picked: ') }}
            <code
              v-for="slot in sourcePreflight.checks.quantityField.qualifyingSlots"
              :key="slot"
              class="stock-prep-install__token"
              data-testid="stock-prep-source-preflight-quantity-candidate"
            >{{ slot }}</code>
          </template>
        </p>
        </details>

        <StockPrepTechnicalDetails testid="stock-prep-source-preflight-tech">
          <dl>
            <dt>{{ bi('预检路由', 'Preflight route') }}</dt>
            <dd><code>{{ sourcePreflightRoute }}</code></dd>
            <dt>{{ bi('被检查的数据源 / 读取配置', 'Data source checked / read plan') }}</dt>
            <dd>
              <code>{{ sourcePreflight.externalSystemId }}</code> ·
              <code>{{ sourcePreflight.readPlanId }}</code>
            </dd>
            <dt>{{ bi('每张表读了几行(上限)', 'Rows read per table (the cap)') }}</dt>
            <dd><code>{{ sourcePreflight.rowCap }}</code></dd>
            <!-- WHICH SIGNAL FAVOURS WHICH STORE. The refusal above is only useful if the reader can
                 see the disagreement that produced it. -->
            <dt>{{ bi('BOM 放在哪张表:每条线索指向', 'Which table holds the BOM: what each signal points at') }}</dt>
            <dd>
              <ul>
                <li
                  v-for="reading in sourcePreflight.checks.bomStore.signals"
                  :key="reading.signal"
                  data-testid="stock-prep-source-preflight-store-signal"
                  :data-signal="reading.signal"
                  :data-favours="reading.favours || 'none'"
                >
                  <code>{{ reading.signal }}</code>
                  <template v-if="sourcePreflight.checks.bomStore.strongSignals.includes(reading.signal)">
                    {{ bi('(强)', ' (strong)') }}
                  </template>
                  {{ bi(' → ', ' → ') }}
                  <code>{{ reading.favours || bi('无判断', 'no opinion') }}</code>
                </li>
              </ul>
              <small v-if="sourcePreflight.checks.bomStore.volumeUndecidableAtCap">
                {{ bi(
                  '两张表都超过了抽样上限,所以「行数」这条线索这次给不出方向 —— 也就无法排除「没被选中的那张其实大得多」。',
                  'Both tables exceed the sample limit, so the row-count signal has no direction here — and cannot rule out that the table not chosen is far the bigger one.',
                ) }}
              </small>
            </dd>
            <dt>{{ bi('两张候选表的形态与行数', 'Shape and row count of each candidate store') }}</dt>
            <dd>
              <ul>
                <li
                  v-for="candidate in sourcePreflight.checks.bomStore.candidates"
                  :key="candidate.store"
                  data-testid="stock-prep-source-preflight-store-candidate"
                  :data-store="candidate.store"
                >
                  <code>{{ candidate.store }}</code> ·
                  <code>{{ candidate.object || '—' }}</code> =
                  <code>{{ candidate.lines }}{{ candidate.exact ? '' : '+' }}</code> ·
                  <code>{{ candidate.shape }}</code>
                  <template v-if="candidate.jsonSlotColumn">
                    · {{ bi('字段藏在 ', 'fields inside ') }}<code>{{ candidate.jsonSlotColumn }}</code>
                    <code
                      v-for="key in candidate.jsonFamilySlotKeys"
                      :key="key"
                      class="stock-prep-install__token"
                    >{{ key }}</code>
                  </template>
                </li>
              </ul>
            </dd>
            <dt>{{ bi('两条候选路的实测行数', 'Measured line counts on each candidate route') }}</dt>
            <dd>
              <ul>
                <li
                  v-for="candidate in sourcePreflight.checks.topology.candidates"
                  :key="candidate.bridge"
                  data-testid="stock-prep-source-preflight-candidate"
                >
                  <code>{{ candidate.bridge }}</code> ·
                  <code>{{ candidate.lineObject || '—' }}</code> =
                  <code>{{ candidate.lineRows }}{{ candidate.lineExact ? '' : '+' }}</code>
                  <!-- When a role addressed more than one object, say which ones answered: the
                       verdict rests on the largest, and that choice must be visible. -->
                  <template v-if="candidate.contributingObjects && candidate.contributingObjects.length > 1">
                    <br>
                    <small data-testid="stock-prep-source-preflight-contributors">
                      {{ bi('同名候选都在,取行数最多的那张:', 'Several objects answered here; the largest is used: ') }}
                      <code
                        v-for="contributor in candidate.contributingObjects"
                        :key="contributor.object || ''"
                      >{{ contributor.object }}={{ contributor.rowsObserved }}{{ contributor.exact ? '' : '+' }} </code>
                    </small>
                  </template>
                </li>
              </ul>
            </dd>
            <dt>{{ bi('数量列的两种读法', 'The two readings of the quantity column') }}</dt>
            <dd>
              {{ bi('对方字段字典:', 'Their field dictionary: ') }}
              <code>{{ sourcePreflight.checks.quantityField.dictionarySlot || '—' }}</code> ·
              {{ bi('数字密度实测:', 'measured numeric density: ') }}
              <code>{{ sourcePreflight.checks.quantityField.measuredSlot || '—' }}</code> ·
              {{ bi('当前配置:', 'configured: ') }}
              <code>{{ sourcePreflight.checks.quantityField.configuredField }}</code>
            </dd>
            <dt v-if="sourcePreflight.checks.projectData.livenessSamples.length > 0">
              {{ bi('取到的项目编号(最多两个,仅证明确实有数据)', 'Project numbers seen (at most two — only to prove the data is real)') }}
            </dt>
            <dd v-if="sourcePreflight.checks.projectData.livenessSamples.length > 0">
              <code
                v-for="sample in sourcePreflight.checks.projectData.livenessSamples"
                :key="sample"
                class="stock-prep-install__token"
              >{{ sample }}</code>
            </dd>
            <dt>{{ bi('逐表读数', 'Per-table readings') }}</dt>
            <dd>
              <ul>
                <li
                  v-for="probe in sourcePreflight.probes"
                  :key="`${probe.role}:${probe.object}`"
                  data-testid="stock-prep-source-preflight-probe"
                >
                  <code>{{ probe.object }}</code> ·
                  <code>{{ probe.present ? `${probe.rowsObserved}${probe.exact ? '' : '+'}` : (probe.errorCode || 'absent') }}</code>
                </li>
              </ul>
            </dd>
          </dl>
        </StockPrepTechnicalDetails>
      </template>
    </section>

    <!-- ===================================================================
         INSTALL RUN — 补. Existing routes, existing gates, bootstrap order.
         The panel now answers 「装好了吗?」 in one line before it shows a
         single step, and every step's outcome is a word (成功 / 跳过 / 失败)
         rather than a token — with the token kept beside it for grepping.
         =================================================================== -->
    <section class="stock-prep-install__card" data-testid="stock-prep-install-run-panel">
      <h3 class="stock-prep-install__section-title">{{ bi('安装 / 重装', 'Install or reinstall') }}</h3>

      <button
        v-if="canRun"
        type="button"
        data-testid="stock-prep-install-run"
        :disabled="busy"
        @click="startInstall"
      >
        {{ bi('开始安装(可以重复点,不会重复建)', 'Start install (safe to run again — it never creates twice)') }}
      </button>
      <p v-else class="stock-prep-install__hint" data-testid="stock-prep-install-run-denied">
        {{ bi(
          '建表这件事要由平台管理员来做。您可以看默认配置和检查结果,建表请找平台管理员执行。',
          'Creating the tables is a platform administrator\'s job. You can read the defaults and the check result; ask a platform administrator to run it.',
        ) }}
      </p>

      <p v-if="report" class="stock-prep-install__summary" data-testid="stock-prep-install-summary">
        <strong data-testid="stock-prep-install-verdict">{{ verdictText }}</strong>
        <span class="stock-prep-install__token">
          OK {{ report.okCount }} · SKIP {{ report.skipCount }} · FAIL {{ report.failCount }}<template
            v-if="!report.pass"
          > · {{ bi('停在 ', 'stopped at ') }}{{ report.failedStepId }}</template>
        </span>
      </p>

      <!-- Open as soon as there is an outcome: a skip's reason is what stops it reading as a failure. -->
      <details ref="stepsFold" class="stock-prep-install__more" data-testid="stock-prep-install-steps-fold" :open="installing || results.length > 0">
        <summary>{{ bi(`安装的 ${stepRows.length} 个步骤`, `The ${stepRows.length} install steps`) }}</summary>
      <ol class="stock-prep-install__steps">
        <li
          v-for="row in stepRows"
          :key="row.descriptor.id"
          class="stock-prep-install__step"
          data-testid="stock-prep-install-step"
          :data-step="row.descriptor.id"
          :data-status="row.status"
        >
          <span class="stock-prep-install__status" :class="`stock-prep-install__status--${row.status}`">
            {{ statusLabel(row.status) }}
          </span>
          <span class="stock-prep-install__step-name">{{ bi(row.descriptor.zh, row.descriptor.en) }}</span>
          <!-- The raw outcome token, subordinate. A SKIP that an implementer has to grep for in a
               support thread must still BE the word SKIP somewhere on the line. -->
          <code
            v-if="row.result"
            class="stock-prep-install__token"
            data-testid="stock-prep-install-step-code"
          >{{ row.status.toUpperCase() }}</code>

          <!-- A SKIPPED step is human work outstanding, not a broken install. Its reason is rendered
               with the same weight as a successful line — hiding it is how the outstanding work goes
               unnoticed until acceptance mysteriously 409s. -->
          <small
            v-if="row.result"
            class="stock-prep-install__reason"
            data-testid="stock-prep-install-step-reason"
          >{{ reasonText(row) }}</small>
          <small v-else class="stock-prep-install__hint">{{ bi('尚未运行', 'not run yet') }}</small>

          <span
            v-for="(value, key) in (row.result ? row.result.detail : {})"
            :key="key"
            class="stock-prep-install__detail"
            data-testid="stock-prep-install-step-detail"
          >{{ key }}={{ value }}</span>
        </li>
      </ol>
      </details>

      <StockPrepTechnicalDetails v-if="report" testid="stock-prep-install-run-tech">
        <dl>
          <dt>{{ bi('每一步走的路由与修复行', 'The routes each step walks, and any fix lines') }}</dt>
          <dd>
            <ul>
              <li v-for="row in stepRows" :key="row.descriptor.id">
                <code>{{ row.descriptor.id }}</code>
                <code>{{ row.status.toUpperCase() }}</code>
                <code v-if="row.result">{{ row.result.reason }}</code>
                <div><code>{{ routesOf(row.descriptor) }}</code></div>
                <pre
                  v-for="fix in (row.result ? row.result.fixes : [])"
                  :key="fix"
                  class="stock-prep-install__run"
                  data-testid="stock-prep-install-step-fix"
                ><code>{{ fix }}</code></pre>
              </li>
            </ul>
          </dd>
        </dl>
      </StockPrepTechnicalDetails>
    </section>

    </section>

    <StockPreparationYidaSetupEntry v-if="props.mode === 'review'" class="stock-prep-install__card" />

    <!-- §14: the defaults are shown for the customer to confirm, straight from the served manifest and
         with no control among them. Folded, because they are read once. -->
    <details v-if="defaults" class="stock-prep-install__drawer" data-testid="stock-prep-install-defaults-drawer">
      <summary>
        <h3 class="stock-prep-install__section-title">{{ bi('会装哪些东西（请您确认）', 'What gets installed (please confirm)') }}</h3>
        <span data-testid="stock-prep-install-defaults-summary">{{ bi(
          `会建 ${defaults.objects.length} 张表 · 不写 ERP/K3 · 点开看清单`,
          `${defaults.objects.length} tables · never writes ERP/K3 · open to see the list`,
        ) }}</span>
        <!-- A manifest that contradicts the design must not wait to be unfolded. -->
        <strong
          v-if="defaults.posture.installerMayModify"
          class="stock-prep-install__warning"
          data-testid="stock-prep-install-may-modify-warning"
        >{{ bi(installerMayModifyWarning.zh, installerMayModifyWarning.en) }}</strong>
      </summary>
    <section class="stock-prep-install__drawer-body" data-testid="stock-prep-install-defaults">
      <p class="stock-prep-install__app" data-testid="stock-prep-install-app">
        <strong>{{ defaults.displayName }}</strong>
        <span v-if="defaults.version">v{{ defaults.version }}</span>
        <code class="stock-prep-install__token">{{ defaults.appId }}</code>
      </p>
      <p v-if="defaults.valueStatement" class="stock-prep-install__value" data-testid="stock-prep-install-value-statement">
        {{ defaults.valueStatement }}
      </p>

      <!-- Each <summary> keeps its <h4>, so heading navigation still reaches all five. -->
      <details class="stock-prep-install__fold" data-testid="stock-prep-install-fold" data-fold="objects" open>
        <summary><h4 class="stock-prep-install__h4">{{ bi('会建哪几张表', 'Which tables get created') }}</h4></summary>
      <table class="stock-prep-install__table">
        <thead>
          <tr>
            <th>{{ bi('表名(装好后可改)', 'Table name (renameable later)') }}</th>
            <th>{{ bi('这张表用来做什么', 'What it is for') }}</th>
            <th>{{ bi('列数', 'Columns') }}</th>
            <th>{{ bi('系统内部标识(不可改)', 'Internal identifier (fixed)') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="object in defaults.objects" :key="object.id" data-testid="stock-prep-install-object-row">
            <td :data-label="bi('表名', 'Table')">
              <span data-testid="stock-prep-install-object-name">{{ object.zhName }}</span>
              <em class="stock-prep-install__tag">{{ postureLabel(object.namePosture) }}</em>
            </td>
            <td class="stock-prep-install__purpose" :data-label="bi('用来做什么', 'What it is for')">
              <template v-if="objectPlain(object.id)">
                {{ bi(objectPlain(object.id)!.zhNext || '', objectPlain(object.id)!.enNext || '') }}
              </template>
              <template v-else>{{ object.note || '—' }}</template>
            </td>
            <td :data-label="bi('列数', 'Columns')">{{ object.columnCount ?? '—' }}</td>
            <td :data-label="bi('系统内部标识', 'Internal identifier')">
              <code v-if="object.objectId" data-testid="stock-prep-install-object-id">{{ object.objectId }}</code>
              <code v-else-if="object.objectIdNamespace" data-testid="stock-prep-install-object-namespace">
                {{ object.objectIdNamespace }}*
              </code>
              <em class="stock-prep-install__tag stock-prep-install__tag--locked">
                {{ postureLabel(object.objectIdPosture) }}
              </em>
              <small v-if="object.objectIdSource" class="stock-prep-install__hint">
                {{ bi('来源:', 'from: ') }}{{ object.objectIdSource }}
              </small>
            </td>
          </tr>
        </tbody>
      </table>
      </details>

      <details class="stock-prep-install__fold" data-testid="stock-prep-install-fold" data-fold="permissions">
        <summary><h4 class="stock-prep-install__h4">{{ bi('装好之后谁能做什么', 'Who can do what once it is installed') }}</h4></summary>
      <ul class="stock-prep-install__list stock-prep-install__list--plain" data-testid="stock-prep-install-permissions">
        <li v-for="code in defaults.permissions.codes" :key="code" data-testid="stock-prep-install-permission-row">
          <strong v-if="permissionPlain(code)">{{ bi(permissionPlain(code)!.zh, permissionPlain(code)!.en) }}</strong>
          <code class="stock-prep-install__token">{{ code }}</code>
          <small v-if="permissionPlain(code)" class="stock-prep-install__hint">
            {{ bi(permissionPlain(code)!.zhNext || '', permissionPlain(code)!.enNext || '') }}
          </small>
        </li>
        <li>
          <em class="stock-prep-install__tag stock-prep-install__tag--locked">
            {{ postureLabel(defaults.permissions.posture) }}
          </em>
          <small class="stock-prep-install__hint">
            {{ bi('这些权限的名字与含义由应用固定,安装过程不会改动。', 'These are fixed by the application; installing does not change them.') }}
          </small>
        </li>
      </ul>
      <p class="stock-prep-install__hint" data-testid="stock-prep-install-permission-holders">
        {{ defaults.permissions.automaticHolders.length === 0
          ? bi(noHolders.zh + (noHolders.zhNext ?? ''), `${noHolders.en} ${noHolders.enNext ?? ''}`)
          : defaults.permissions.automaticHolders.join(', ') }}
      </p>
      </details>

      <details class="stock-prep-install__fold" data-testid="stock-prep-install-fold" data-fold="config-surfaces">
        <summary><h4 class="stock-prep-install__h4">{{ bi('需要在服务器上准备的东西', 'What has to be set up on the server') }}</h4></summary>
      <ul class="stock-prep-install__list stock-prep-install__list--plain">
        <li
          v-for="surface in defaults.configSurfaces"
          :key="surface.id"
          data-testid="stock-prep-install-config-surface"
        >
          <strong>{{ surfacePlain(surface.id) ? bi(surfacePlain(surface.id)!.zh, surfacePlain(surface.id)!.en) : surface.name }}</strong>
          <em class="stock-prep-install__tag stock-prep-install__tag--data">
            {{ bi(deploymentDataTag.zh, deploymentDataTag.en) }}
          </em>
          <small v-if="surfacePlain(surface.id)" class="stock-prep-install__hint">
            {{ bi(surfacePlain(surface.id)!.zhNext || '', surfacePlain(surface.id)!.enNext || '') }}
          </small>
          <!-- The env var NAME is a thing a person copies onto the deployment machine, so it stays
               visible. Its VALUE never crosses — the manifest names variables, never their contents. -->
          <span v-for="envVar in surface.envVars" :key="envVar" class="stock-prep-install__envvar">
            <code>{{ envVar }}</code>
          </span>
        </li>
      </ul>
      </details>

      <details class="stock-prep-install__fold" data-testid="stock-prep-install-fold" data-fold="posture">
        <summary><h4 class="stock-prep-install__h4">{{ bi('系统绝对不会做的事', 'What the system will never do') }}</h4></summary>
      <p class="stock-prep-install__hint" data-testid="stock-prep-install-no-switch">
        {{ bi(
          '下面这几条是这套部署的硬性边界。本页只报告它们的状态,没有开关可以打开它们 —— 显示「未设」或「关闭」就是正确的,不是漏配。',
          'These are hard boundaries of this deployment. This page reports their state and offers no switch to turn any of them on — "unset" or "closed" is the correct reading, not a missing setting.',
        ) }}
      </p>
      <p class="stock-prep-install__hint">
        {{ defaults.posture.installerMayModify
          ? bi(installerMayModifyWarning.zh, installerMayModifyWarning.en)
          : bi(installerMayNotModify.zh, installerMayNotModify.en) }}
      </p>
      <ul class="stock-prep-install__list stock-prep-install__list--plain">
        <li
          v-for="entry in defaults.posture.entries"
          :key="entry.id"
          data-testid="stock-prep-install-posture-entry"
        >
          <strong v-if="posturePlain(entry.id)">{{ bi(posturePlain(entry.id)!.zh, posturePlain(entry.id)!.en) }}</strong>
          <strong v-else>{{ entry.what }}</strong>
          <small v-if="posturePlain(entry.id)" class="stock-prep-install__hint">
            {{ bi(posturePlain(entry.id)!.zhNext || '', posturePlain(entry.id)!.enNext || '') }}
          </small>
          <span class="stock-prep-install__token-line">
            <code class="stock-prep-install__token">{{ entry.id }}</code>
            <code class="stock-prep-install__token">{{ entry.expectedState }}</code>
            <code v-if="entry.envVar" class="stock-prep-install__token">{{ entry.envVar }}</code>
          </span>
        </li>
      </ul>
      </details>

      <details class="stock-prep-install__fold" data-testid="stock-prep-install-fold" data-fold="acceptance">
        <summary><h4 class="stock-prep-install__h4">{{ bi('怎么算装成功了', 'What counts as installed') }}</h4></summary>
      <ul class="stock-prep-install__list stock-prep-install__list--plain" data-testid="stock-prep-install-acceptance">
        <li v-for="criterion in defaults.acceptance.criteria" :key="criterion.id">
          <strong v-if="acceptancePlain(criterion.id)">
            {{ bi(acceptancePlain(criterion.id)!.zh, acceptancePlain(criterion.id)!.en) }}
          </strong>
          <strong v-else>{{ criterion.statement }}</strong>
          <code class="stock-prep-install__token">{{ criterion.id }}</code>
        </li>
      </ul>
      <p class="stock-prep-install__hint">
        {{ bi(
          '这两条由随版本发布的验收脚本跑,不在本页点按钮完成 —— 脚本名在下面的技术详情里。',
          'Both are checked by the acceptance script that ships with the release, not by a button here — the script is named in the technical details below.',
        ) }}
      </p>
      </details>

      <!-- Everything the page used to lead with, kept verbatim and one click away. -->
      <StockPrepTechnicalDetails testid="stock-prep-install-defaults-tech">
        <dl>
          <dt>{{ bi('清单来源', 'Manifest route') }}</dt>
          <dd><code>{{ manifestRoute }}</code></dd>
          <dt>{{ bi('建表调用(幂等)', 'Ensure calls (idempotent)') }}</dt>
          <dd>
            <ul>
              <li v-for="object in defaults.objects" :key="object.id">
                <code>{{ object.id }}</code>
                <code v-if="object.ensurePath">{{ object.ensurePath }}</code>
                <span v-if="object.note"> — {{ object.note }}</span>
              </li>
            </ul>
          </dd>
          <dt>{{ bi('权限播种策略', 'Permission seeding policy') }}</dt>
          <dd data-testid="stock-prep-install-permission-policy-note">
            {{ defaults.permissions.note || bi(
              '零自动持有:安装只把这三个码种子化,持有者为零。没有任何既有 scope 会自动变成备料 scope。',
              'Zero automatic holders: installing seeds the three codes and grants them to nobody. No existing scope silently becomes a stock-prep scope.',
            ) }}
          </dd>
          <dt>{{ bi('配置面(部署期数据 · 永不入库)', 'Config surfaces (deployment data, never stored)') }}</dt>
          <dd>
            <ul>
              <li v-for="surface in defaults.configSurfaces" :key="surface.id">
                <code>{{ surface.id }}</code>
                <code v-if="surface.serverConfigKey">{{ surface.serverConfigKey }}</code>
                <span v-for="envVar in surface.envVars" :key="envVar"> <code>{{ envVar }}</code></span>
                <span> — {{ surface.note }}</span>
              </li>
            </ul>
          </dd>
          <dt>{{ bi('围栏契约', 'Fence contract') }}</dt>
          <dd>
            <span data-testid="stock-prep-install-installer-may-modify">
              installerMayModify={{ defaults.posture.installerMayModify }}
            </span>
            <span v-if="defaults.posture.mode"> · mode={{ defaults.posture.mode }}</span>
            <div v-if="defaults.posture.note">{{ defaults.posture.note }}</div>
            <ul>
              <li v-for="entry in defaults.posture.entries" :key="entry.id">
                <code>{{ entry.id }}</code> = <code>{{ entry.expectedState }}</code>
                <span v-if="entry.envVar"> · <code>{{ entry.envVar }}</code></span>
                <span> — {{ entry.what }}</span>
              </li>
            </ul>
          </dd>
          <dt>{{ bi('验收判据(原文)', 'Acceptance criteria (as declared)') }}</dt>
          <dd>
            <ul>
              <li v-for="criterion in defaults.acceptance.criteria" :key="criterion.id">
                <code>{{ criterion.id }}</code> — {{ criterion.statement }}
              </li>
            </ul>
            <div v-if="defaults.acceptance.script">
              {{ bi('由此脚本判定:', 'Verified by: ') }}<code>{{ defaults.acceptance.script }}</code>
            </div>
            <div v-if="defaults.acceptance.runbook">
              {{ bi('操作手册:', 'Runbook: ') }}<code>{{ defaults.acceptance.runbook }}</code>
            </div>
          </dd>
        </dl>
      </StockPrepTechnicalDetails>
    </section>
    </details>

    <details ref="moreDrawer" class="stock-prep-install__drawer" data-testid="stock-prep-install-more">
      <summary>
        <h3 class="stock-prep-install__section-title">{{ bi('更多设置', 'More settings') }}</h3>
        <!-- Names what is inside: nothing else on the page says these live here. -->
        <span data-testid="stock-prep-install-more-contents">{{ moreSettings.join(' · ') }}</span>
      </summary>
      <div class="stock-prep-install__drawer-body">
    <StockPreparationManagedTableRelabelPanel class="stock-prep-install__card" />
    <StockPreparationDefaultWarehousePanel ref="warehousePanel" tabindex="-1" class="stock-prep-install__card" :scope="props.scope" />

    <!-- Renders nothing while the pull-batch or project-sheets switch is off. -->
    <StockPreparationPullBatchSettingsPanel class="stock-prep-install__card" :scope="props.scope" />

    <!-- Advisory only: it proposes, a person confirms. -->
    <section v-if="canRun" class="stock-prep-install__card" data-testid="stock-prep-install-copilot">
      <SchemaMappingCopilotPanel :scope="props.scope" :signals="copilotSignals" />
    </section>
      </div>
    </details>

    <p class="stock-prep-install__pointer" data-testid="stock-prep-install-code-pointer">
      {{ bi('看不懂报错码？', 'An error code you cannot read?') }}
      <!-- Opens the help drawer in place: leaving this page would clear the result being looked up. -->
      <button type="button" data-testid="stock-prep-install-code-pointer-go" @click="emit('open-code-help')">
        {{ bi('在「帮助」里查错误码对照', 'Look it up in “Help”') }}
      </button>
    </p>
    </template>
  </div>
</template>

<script setup lang="ts">
// BOM备料 安装页 — the page a customer admin opens to see the app's defaults, confirm them, and
// watch the system create and verify what it can.
//
// WHO THIS PAGE IS FOR (2026-08-31 rewrite). It shipped serving exactly one of its three readers —
// us. It led with `plm_stock_preparation_confirmation_decision`, `installerMayModify=false`,
// `ext-columns-written-human-band-untouched` and raw route paths, and the owner's verdict on the
// live deployment was 「这些字都太工程化,就算那些实施人员都看不懂」. The other two readers are the
// customer admin ("what will be installed, what am I confirming, did it work?") and the implementer
// ("which step failed and how do I fix it").
//
// The rewrite is PRESENTATION ONLY — same routes, same gates, same reads, same values-free posture.
// What changed is order: plain language is the default and the technical detail is one click away in
// each panel's `技术详情(排障用)` disclosure, VERBATIM. Nothing was deleted. In particular the
// preflight's paste-able `fix.run` line is reproduced byte-for-byte inside that disclosure, because
// an operator copies it and a summarised fix is a wrong fix.
//
// THREE DISCIPLINES, all inherited rather than invented here:
//
//  1. §14 (multitable-application-model-20260830.md) — "安装页展示默认配置,由客户确认". Names are
//     shown (adjusted later in the multitable), objectIds and permission codes are shown and NOT
//     editable, config surfaces are marked deployment data, and the four fences are shown WITH NO
//     SWITCH. Every value comes from the served manifest; this file restates none of them.
//  2. THE BOOTSTRAP'S STEP ORDER (scripts/ops/stock-prep-acceptance-bootstrap.mjs STEP_PLAN),
//     imported as data from installRun.ts — including the load-bearing placement of the confirmation
//     queue BEFORE acceptance.
//  3. R-11 — a control the caller cannot exercise is ABSENT. The install run drives four
//     platform-admin routes, so its button renders only for a platform admin; a `stock-prep:admin`
//     holder gets the defaults, the preflight and the fixes, and is told who runs it.
//
// VALUES-FREE. The page renders manifest constants, ids, counts, blocker codes, closed reason codes
// and the preflight's own paste-able fix lines. No customer business value and no credential can
// reach it: the manifest is a committed file that names env VARS, and the preflight is the server's
// own values-free evidence. The plain-language layer adds no new source of text — plainLanguage.ts
// is a table of committed constants keyed by identifier.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { useAuth } from '../../../composables/useAuth'
import { getAuthPrincipalKey, onAuthSessionSwitch } from '../../../composables/authPrincipal'
import type { IntegrationScope } from '../../../services/integration/workbench'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import StockPreparationSourceBindingPanel from './StockPreparationSourceBindingPanel.vue'
import type { StockPrepGettingStartedBinding } from '../../../services/integration/stockPreparation/gettingStarted'
import type { StockPrepSourcePanelStatus } from '../../../services/integration/stockPreparation/sourceBinding'
import StockPreparationGettingStarted from './StockPreparationGettingStarted.vue'
import SchemaMappingCopilotPanel from './SchemaMappingCopilotPanel.vue'
import StockPreparationManagedTableRelabelPanel from './StockPreparationManagedTableRelabelPanel.vue'
import StockPreparationDefaultWarehousePanel from './StockPreparationDefaultWarehousePanel.vue'
import StockPreparationPullBatchSettingsPanel from './StockPreparationPullBatchSettingsPanel.vue'
import StockPreparationYidaSetupEntry from './StockPreparationYidaSetupEntry.vue'
import type { SchemaMappingColumnInput, SchemaMappingSignalsInput } from '../../../services/integration/stockPreparation/schemaMappingCopilot'
import {
  buildStockPreparationInstallDefaults,
  readStockPreparationAppManifest,
  readStockPreparationPreflight,
  StockPreparationInstallReadError,
  STOCK_PREPARATION_MANIFEST_ROUTE,
  STOCK_PREPARATION_PREFLIGHT_ROUTE,
  type StockPreparationInstallDefaults,
  type StockPreparationConfirmationPosture,
  type StockPreparationPreflight,
} from '../../../services/integration/stockPreparation/installPlan'
import {
  STOCK_PREPARATION_INSTALL_STEPS,
  createStockPreparationInstallApi,
  runStockPreparationInstall,
  type StockPreparationInstallReason,
  type StockPreparationInstallRunReport,
  type StockPreparationInstallStepDescriptor,
  type StockPreparationInstallStepResult,
  type StockPreparationInstallStepStatus,
} from '../../../services/integration/stockPreparation/installRun'
import {
  STOCK_PREP_READ,
  canRunStockPrepInstall,
  satisfiesStockPrepAccess,
} from '../../../services/integration/stockPreparation/workbenchAccess'
// 源就绪预检 — the source half of 体检. Its permission predicate lives in ITS OWN service and not in
// workbenchAccess.ts on purpose: the tier it needs is the integration read tier, deliberately outside
// the R-11 stock-prep namespace (a source read against the customer's system is not a queue-operator
// act), and putting a non-namespace code into that manifest would misrepresent the ladder it pins.
import {
  STOCK_PREPARATION_SOURCE_PREFLIGHT_ROUTE,
  STOCK_PREP_DECLARABLE_BRIDGES,
  StockPrepSourcePreflightError,
  canRunStockPrepSourcePreflight,
  readStockPreparationSourcePreflight,
  stockPrepSourceCheckRows,
  type StockPrepDeclarableBridge,
  type StockPrepSourcePreflight,
} from '../../../services/integration/stockPreparation/sourcePreflight'
import {
  STOCK_PREP_DEPLOYMENT_DATA_TAG,
  STOCK_PREP_INSTALLER_MAY_MODIFY_WARNING,
  STOCK_PREP_INSTALLER_MAY_NOT_MODIFY,
  STOCK_PREP_NO_AUTOMATIC_HOLDERS,
  STOCK_PREP_READ_FAILED,
  STOCK_PREP_SOURCE_NO_GO_DISCLAIMER,
  STOCK_PREP_SOURCE_PREFLIGHT_BUTTON_NOTE,
  STOCK_PREP_TWO_PREFLIGHT_RELATION,
  stockPrepAcceptancePlain,
  stockPrepBlockerPlain,
  stockPrepConfigSurfacePlain,
  stockPrepErrorCopyText,
  stockPrepObjectPlain,
  stockPrepPermissionPlain,
  stockPrepPosturePlain,
  stockPrepSourceBlockerPlain,
  stockPrepSourceBridgePlain,
  stockPrepSourceCheckPlain,
  stockPrepSourcePreflightRefusalPlain,
  stockPrepSourceVerdictPlain,
  stockPrepSourceWarningPlain,
  stockPrepStepOutcomeText,
  type StockPrepPlainEntry,
} from '../../../services/integration/stockPreparation/plainLanguage'
import { copyTextToClipboard } from '../../../views/plm/plmClipboard'

/**
 * P1-1 — WHICH HALF OF THIS PAGE TO RENDER.
 *
 *   'full'    (default) wizard + everything below it. What every existing caller and every existing
 *             spec that mounts this component directly gets, byte for byte.
 *   'wizard'  the 「部署」 rail item — the wizard alone.
 *   'review'  the 「数据来源与体检」 rail item — everything EXCEPT the wizard.
 *
 * The split is presentational only: the reads, the gates and the install-run orchestration are the
 * same instance's, whichever half is on screen. That is the whole point of putting the switch here
 * rather than lifting the wizard into the shell — the wizard needs seven derived deployment facts
 * and two run entry points that this component already owns.
 */
const props = withDefaults(defineProps<{
  scope: IntegrationScope
  mode?: 'full' | 'wizard' | 'review'
}>(), { mode: 'full' })

// P0-4: the getting-started wizard's step ⑥ ("拿一个项目跑一遍") points at the project board tab,
// which this view does not own. Re-emitted verbatim, the SAME event name/shape
// `StockPreparationWorkspace.vue` already listens to from the dashboard tab's own stepper
// (`handleNavigateStage`) — reusing that existing, already-tested handler rather than inventing a
// second tab-navigation path.
const emit = defineEmits<{
  (event: 'navigate-stage', viewKey: string): void
  (event: 'open-code-help'): void
}>()

const { locale } = useLocale()
const auth = useAuth()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const canRun = computed(() => canRunStockPrepInstall(auth.getAccessSnapshot()))

const busy = ref(false)
const errorStatus = ref<number | null>(null)
const defaults = ref<StockPreparationInstallDefaults | null>(null)
const preflight = ref<StockPreparationPreflight | null>(null)
const results = ref<StockPreparationInstallStepResult[]>([])
const report = ref<StockPreparationInstallRunReport | null>(null)
const installing = ref(false)

// A new run reopens its own result. `:open` alone cannot: Vue leaves the element as the reader closed it
// while the bound value stays true.
const stepsFold = ref<HTMLDetailsElement | null>(null)
const measurementsFold = ref<HTMLDetailsElement | null>(null)

// The plain-language tables, exposed to the template under short names. Each returns null for an
// identifier it does not know, and every call site falls back to the served text — a manifest that
// grows a new fence or a new criterion degrades to today's rendering rather than to a blank line.
const objectPlain = stockPrepObjectPlain
const permissionPlain = stockPrepPermissionPlain
const surfacePlain = stockPrepConfigSurfacePlain
const posturePlain = stockPrepPosturePlain
const acceptancePlain = stockPrepAcceptancePlain
const blockerPlain = stockPrepBlockerPlain
const noHolders = STOCK_PREP_NO_AUTOMATIC_HOLDERS
const deploymentDataTag = STOCK_PREP_DEPLOYMENT_DATA_TAG
const installerMayNotModify = STOCK_PREP_INSTALLER_MAY_NOT_MODIFY
const installerMayModifyWarning = STOCK_PREP_INSTALLER_MAY_MODIFY_WARNING
const readFailed = STOCK_PREP_READ_FAILED
const manifestRoute = STOCK_PREPARATION_MANIFEST_ROUTE
const preflightRoute = STOCK_PREPARATION_PREFLIGHT_ROUTE

// P0-7's five honest lines (I-10/I-11/I-12) — plain constants, no lookup, no server field.
const sourceNoGoDisclaimer = STOCK_PREP_SOURCE_NO_GO_DISCLAIMER
const twoPreflightRelation = STOCK_PREP_TWO_PREFLIGHT_RELATION
const sourcePreflightButtonNote = STOCK_PREP_SOURCE_PREFLIGHT_BUTTON_NOTE

/**
 * WHAT THE SOURCE-BINDING PANEL BELOW ANSWERED, for the wizard's steps (1b) and (3) (see that
 * panel's `binding-read` note). `null` = no answer on this page — never 「没绑」.
 */
const sourceBinding = ref<StockPrepGettingStartedBinding | null>(null)
/** What the source panel shows right now; `null` until it is mounted. */
const sourceStatus = ref<StockPrepSourcePanelStatus | null>(null)
let bindingRevision = 0
function onBindingRead(binding: StockPrepGettingStartedBinding | null): void {
  // Saving publishes null, then the binding read back from the server.
  bindingRevision++
  lastSourcePreflight.value = null
  lastSourcePreflightError.value = null
  sourceBinding.value = binding
}

/** 「复制这条报错」(P0-5, I-21), shared by the two HTTP-status-only error lines on this page. */
const readErrorCopyLabel = ref<'copy' | 'copied'>('copy')
let readErrorCopyResetTimer: ReturnType<typeof setTimeout> | null = null
async function copyReadError(status: number | null): Promise<void> {
  // Guarded: see the identical note on the confirmation queue's `copyError` — some hosts (this
  // project's jsdom test environment included) implement neither the Clipboard API nor
  // `document.execCommand`, and the latter throws rather than answering `false`.
  let ok = false
  try {
    ok = await copyTextToClipboard(stockPrepErrorCopyText(`HTTP_${status ?? 0}`, locale.value === 'zh-CN'))
  } catch {
    ok = false
  }
  if (!ok) return
  readErrorCopyLabel.value = 'copied'
  if (readErrorCopyResetTimer) clearTimeout(readErrorCopyResetTimer)
  readErrorCopyResetTimer = setTimeout(() => { readErrorCopyLabel.value = 'copy' }, 3000)
}

// #3365「卸载即作废」: a timer that outlives the component writes into a dead ref. Harmless here, but
// the rule is the rule — a callback scheduled by a view is cancelled when that view goes away.
onBeforeUnmount(() => {
  if (readErrorCopyResetTimer) clearTimeout(readErrorCopyResetTimer)
  readErrorCopyResetTimer = null
})

// ---------------------------------------------------------------------------
// 源就绪预检 — its own state, its own error slot, its own permission.
//
// Deliberately NOT folded into the shared `busy` / `errorStatus` pair beyond the busy flag: a source
// check that fails must not blank the deployment preflight an operator is reading, and vice versa.
// The two answer different questions about different machines.
// ---------------------------------------------------------------------------
/** The chosen source, where this account may see it. */
const visibleSourceId = computed(() => (sourceStatus.value?.state === 'ready' ? sourceStatus.value.externalSystemId : null))
/** When the binding is visible, only a check that identifies that source counts. */
const checkedCurrentSource = (id: string | null): boolean =>
  sourceStatus.value?.state === 'admin-only' || (!!visibleSourceId.value && id === visibleSourceId.value)
const lastSourcePreflight = ref<StockPrepSourcePreflight | null>(null)
const sourcePreflight = computed(() => (
  lastSourcePreflight.value && checkedCurrentSource(lastSourcePreflight.value.externalSystemId) ? lastSourcePreflight.value : null
))
const lastSourcePreflightError = ref<{ status: number; sourceId: string | null } | null>(null)
const sourcePreflightErrorStatus = computed(() => (
  lastSourcePreflightError.value && (!lastSourcePreflightError.value.sourceId || checkedCurrentSource(lastSourcePreflightError.value.sourceId))
    ? lastSourcePreflightError.value.status : null
))
// WHICH OF 「检查这个源」's OWN REFUSALS this was, as a constant entry from plainLanguage.ts — never the
// server's code or text. `null` keeps the generic read-failure sentence (an outage, a proxy error).
const sourcePreflightRefusal = ref<StockPrepPlainEntry | null>(null)
const sourcePreflightErrorText = computed<StockPrepPlainEntry>(() => sourcePreflightRefusal.value ?? readFailed)
const wizardSourceError = computed(() => (sourcePreflightErrorStatus.value === null ? null : {
  status: sourcePreflightErrorStatus.value,
  text: bi(sourcePreflightErrorText.value.zh, sourcePreflightErrorText.value.en),
  next: bi(sourcePreflightErrorText.value.zhNext ?? '', sourcePreflightErrorText.value.enNext ?? ''),
}))
const sourcePreflightRoute = STOCK_PREPARATION_SOURCE_PREFLIGHT_ROUTE
const canCheckSource = computed(() => canRunStockPrepSourcePreflight((permission) => auth.hasPermission(permission)))

/**
 * 整合切片 (2026-09-09) — whether 向导①'s 「去数据工厂 · 连接管理」 LINKS may render at all.
 * ①拆分 (2026-09-10): there are now TWO of them — ①a「登记外接数据源」 and ①b「新增 SQL 绑定」
 * — pointing at the top and the bottom of the SAME 连接管理 section, so one computed gates both.
 *
 * 外接数据源 is now a section of the 数据工厂 workbench, whose route declares
 * `permissions: ['integration:write']` (router/appRoutes.ts). This is the SAME probe the router
 * guard runs (`auth.hasPermission`, via routeAccess.isRoutePermitted), so a reader who gets the
 * link is a reader the guard lets through. A `stock-prep:admin` holder does not hold
 * integration:write — for them the wizard prints who to ask instead of a link that redirects.
 *
 * NOT a permission of its own: it decides only what step ① says. Nothing on the other side of
 * the link is gated by this computed.
 */
const canOpenDataFactory = computed(() => auth.hasPermission('integration:write'))

/**
 * WHETHER THE WIZARD CARRIES STEP ②'s OWN RUN CONTROL — and it does so in `mode="wizard"` alone.
 *
 * 线框 B's step table says ②「证明它只能读」 is done 「本页」, and the only control that does it is the
 * 源就绪预检 card's 「检查这个源」 button — which lives inside region ③ 「体检与安装」, i.e. on
 * 数据来源与体检, not on 「部署」. Rather than move that card (P1-7 pinned its position, and duplicating
 * it would put one action on screen twice), the wizard gets a one-button entry point into the SAME
 * `loadSourcePreflight()` this component already owns.
 *
 *   'none'    the card itself is on screen (`full` / `review`) — a second button would be the
 *             「一个动作画两次」 confusion I-11 exists to prevent.
 *   'run'     wizard, and this caller may press it.
 *   'denied'  wizard, and this caller may not — R-11 the other way round: it says who can, instead
 *             of showing a button that 403s or leaving ② silently un-runnable forever.
 */
const wizardSourceCheckControl = computed<'none' | 'run' | 'denied'>(() => {
  if (props.mode !== 'wizard') return 'none'
  return canCheckSource.value ? 'run' : 'denied'
})
const sourceBlockerPlain = stockPrepSourceBlockerPlain
const sourceWarningPlain = stockPrepSourceWarningPlain
const sourceCheckPlain = stockPrepSourceCheckPlain

const sourceCheckRows = computed(() => (sourcePreflight.value ? stockPrepSourceCheckRows(sourcePreflight.value) : []))
const declarableBridges = STOCK_PREP_DECLARABLE_BRIDGES
// The declare control appears for the cap standoff ONLY — never beside a decisive measurement, which
// no declaration may overrule anyway (the server refuses that outright).
const sourceUndecidableAtCap = computed(() => Boolean(
  sourcePreflight.value
  && sourcePreflight.value.checks.topology.undecidableAtCap
  && sourcePreflight.value.checks.topology.bridgeSource === 'measured',
))

// 列映射副驾 signals, DERIVED from the latest successful source preflight — nothing is fabricated here.
// The preflight's per-table probes already carry the discovered column names (`probe.columns`) and
// which tables answered (`probe.object`); this page has already been putting those same names on
// screen (源就绪预检 → 逐表读数 → 表名/`probe.object`), so following that precedent to the copilot
// signals widens nothing. What is genuinely NOT on this web-visible report is the dictionary TABLE
// ROWS (columnName/label pairs) — the preflight only surfaces a count (`quantityField.dictionaryEnabledRows`)
// and a couple of identifiers, never the rows themselves — so `dictionaryRows` ships empty rather than
// invented. The copilot panel does not require it (`hasSignals` only checks `columns.length > 0`); an
// empty dictionaryRows only means the deterministic dict-label hint is unavailable, exactly as if no
// dictionary probe had been read. Held null until a preflight has actually run — the panel then
// renders its "run a discovery first" guidance (honest empty state).
const copilotSignals = computed<SchemaMappingSignalsInput | null>(() => {
  const pre = sourcePreflight.value
  if (!pre) return null
  const tableNames = Array.from(
    new Set(pre.probes.map((probe) => probe.object).filter((object): object is string => Boolean(object))),
  )
  const seen = new Set<string>()
  const columns: SchemaMappingColumnInput[] = []
  for (const probe of pre.probes) {
    for (const name of probe.columns) {
      if (seen.has(name)) continue
      seen.add(name)
      columns.push({ id: name, name })
    }
  }
  if (columns.length === 0) return null
  return { tableNames, columns, dictionaryRows: [] }
})

const sourceVerdictText = computed(() => {
  if (!sourcePreflight.value) return ''
  const plain = stockPrepSourceVerdictPlain(sourcePreflight.value.verdict)
  // Fail soft, exactly like every other lookup on this page: an unrecognised verdict renders the
  // token rather than a blank line.
  return plain ? bi(plain.zh, plain.en) : sourcePreflight.value.verdict
})

function sourceBridgeText(bridge: string): string {
  const plain = stockPrepSourceBridgePlain(bridge)
  return plain ? bi(plain.zh, plain.en) : bridge
}

async function loadSourcePreflight(declaredBridge?: StockPrepDeclarableBridge): Promise<void> {
  busy.value = true
  lastSourcePreflightError.value = null
  const sourceId = visibleSourceId.value
  const revision = bindingRevision
  try {
    // The declaration rides as an argument, never as component state: each run says explicitly
    // whether a bridge was declared for THAT run, so a stale declaration cannot silently colour a
    // later check of a different source.
    const answer = await readStockPreparationSourcePreflight(props.scope, undefined, declaredBridge)
    if (revision !== bindingRevision) return
    lastSourcePreflight.value = answer
    if (measurementsFold.value && sourceMeasurementsMatter.value) measurementsFold.value.open = true
  } catch (error) {
    if (revision !== bindingRevision) return
    // Only a status reaches state, plus — when the status and code name one of the route's own
    // refusals — a constant sentence chosen from plainLanguage.ts. A server message could carry a
    // value, and this page's whole contract with the customer's data is that none of it lands here.
    lastSourcePreflightError.value = { status: error instanceof StockPrepSourcePreflightError ? error.status : 0, sourceId }
    sourcePreflightRefusal.value = error instanceof StockPrepSourcePreflightError
      ? stockPrepSourcePreflightRefusalPlain(error.status, error.code)
      : null
  } finally {
    busy.value = false
  }
}

/** The banner is up because of the deployment check, so a newer check may take it down again. */
let bannerFromPreflight = false

/** Only an HTTP status reaches state — a server message could carry a value. */
function recordError(error: unknown, fromPreflight = false): void {
  bannerFromPreflight = fromPreflight
  errorStatus.value = error instanceof StockPreparationInstallReadError ? error.status : 0
}

/**
 * THE DEPLOYMENT-PREFLIGHT READ'S OWN ERROR SLOT, separate from the page-wide `errorStatus` banner.
 *
 * `errorStatus` is shared by three actions (the manifest read, the preflight read, the
 * install run), which is right for a banner that says 「这一页有一次读失败了」 — and wrong for the
 * wizard's ④ badge, which is a claim about the PREFLIGHT specifically. Feeding the shared slot to the
 * wizard meant a manifest 500 on first paint repainted 「建表 + 装列」, and an install-run refusal
 * repainted it again. This slot moves only when the preflight read itself moves.
 */
const preflightErrorStatus = ref<number | null>(null)

/** A deployment check is out: the automatic one, a pressed one, or the ones an install run makes. */
const preflightChecking = ref(false)
/** The last check answered. A failed one leaves an older result behind, but that is no longer current. */
const preflightCurrent = computed(() => preflight.value !== null && preflightErrorStatus.value === null)
/** ...and there is no current result to show meanwhile. A current one stays up until it is replaced. */
const preflightPending = computed(() => preflightChecking.value && !preflightCurrent.value)
const preflightAnswered = computed(() => preflight.value !== null || preflightErrorStatus.value !== null)
/** Every check, install run, scope change, account change and unmount takes a number; only the latest may write. */
let preflightTurn = 0

async function run(task: () => Promise<void>, isPreflight = false): Promise<void> {
  busy.value = true
  errorStatus.value = null
  try {
    await task()
  } catch (error) {
    recordError(error, isPreflight)
  } finally {
    busy.value = false
  }
}

async function loadDefaults(): Promise<void> {
  await run(async () => {
    defaults.value = buildStockPreparationInstallDefaults(await readStockPreparationAppManifest())
  })
}

/** Whose session this is. Unreadable session metadata is one constant, so it never equals a real one. */
function accountKey(): string | null {
  try {
    return getAuthPrincipalKey()
  } catch {
    return 'invalid'
  }
}

/** Takes down the check's own banner only: a manifest or install failure keeps its banner. */
function clearPreflightBanner(): void {
  if (bannerFromPreflight) errorStatus.value = null
}

async function readPreflight(): Promise<void> {
  const turn = ++preflightTurn
  const account = accountKey()
  // Another tab can swap the account without notifying this one, so the answer re-checks it.
  const superseded = () => turn !== preflightTurn || account !== accountKey()
  preflightChecking.value = true
  clearPreflightBanner()
  try {
    const answer = await readStockPreparationPreflight(props.scope)
    if (superseded()) return
    // Read unasked, so a gateway's page answering in the server's place must land as 「没读到」, not break the page.
    if (!Array.isArray(answer.blockers)) throw new StockPreparationInstallReadError(0, STOCK_PREPARATION_PREFLIGHT_ROUTE)
    preflight.value = answer
    preflightErrorStatus.value = null
  } catch (error) {
    if (superseded()) return
    // Recorded here as well as by the caller — same clamping rule (status only, never a message), so the
    // wizard's ④ badge can distinguish 「这次预检没读到」 from 「这一页别的地方读失败了」.
    preflightErrorStatus.value = error instanceof StockPreparationInstallReadError ? error.status : 0
    throw error
  } finally {
    if (turn === preflightTurn) preflightChecking.value = false
  }
}

async function loadPreflight(): Promise<void> {
  await run(readPreflight, true)
}

/**
 * The one check this page makes by itself. The route only looks things up in this system: it writes
 * nothing and never contacts the customer's database. The SOURCE check does contact it, so that one
 * must never be called from here (D6).
 *
 * It does not take `busy`, so every button stays usable, and a press simply supersedes it. A current
 * result is not read again; a failed read is tried again only when a page is opened.
 */
async function autoCheckPreflight(): Promise<void> {
  if (preflightCurrent.value || preflightChecking.value) return
  if (!satisfiesStockPrepAccess(auth.getAccessSnapshot(), STOCK_PREP_READ)) return
  try {
    await readPreflight()
  } catch (error) {
    if (errorStatus.value === null) recordError(error, true)
  }
}

/** Drop the result, and any answer still on its way: they belong to another scope or account. */
function forgetPreflight(): void {
  preflightTurn += 1
  preflightChecking.value = false
  preflight.value = null
  clearPreflightBanner()
  preflightErrorStatus.value = null
}

async function startInstall(): Promise<void> {
  results.value = []
  report.value = null
  installing.value = true
  // The run makes its own checks, so an automatic answer still on its way is already out of date.
  const turn = ++preflightTurn
  preflightChecking.value = true
  if (stepsFold.value) stepsFold.value.open = true
  await run(async () => {
    const api = createStockPreparationInstallApi(props.scope)
    report.value = await runStockPreparationInstall(api, (step) => {
      // Render each step AS IT LANDS: a run that stops on step 2 must still show step 1's outcome.
      results.value = [...results.value, step]
    })
    // The run's own preflight reads are the freshest reading, so mirror the final one into the panel.
    installing.value = false
    await loadPreflight()
  })
  installing.value = false
  if (turn === preflightTurn) preflightChecking.value = false
}

onMounted(() => {
  void loadDefaults()
  void autoCheckPreflight()
})
// The shell keeps one instance for both pages, so changing page is also the retry for a failed first read.
watch(() => props.mode, () => {
  if (!defaults.value && !busy.value) void loadDefaults()
  void autoCheckPreflight()
})
watch([() => props.scope.tenantId, () => props.scope.workspaceId], () => {
  forgetPreflight()
  void autoCheckPreflight()
})

// Another account must not see this one's result. Its permissions may not have loaded at this moment, so
// nothing is sent for it here: the next page opening, or a press, does. A token refresh for the same
// person is not a change.
let shownAccount = accountKey()
const stopWatchingAccount = onAuthSessionSwitch(() => {
  const account = accountKey()
  if (account === shownAccount) return
  shownAccount = account
  forgetPreflight()
})
onBeforeUnmount(() => {
  stopWatchingAccount()
  preflightTurn += 1
})

/**
 * How many configured sandbox write-allowlist entries the SERVER withheld for sitting outside the
 * sandbox objectId namespace. A count is all that exists on this side — the entries themselves never
 * leave the plugin, which is the point of the filter in stock-preparation-preflight.cjs.
 */
const pollutedAllowlistCount = computed(() => {
  const dropped = preflight.value?.checks?.sandboxWriteAuthorization?.droppedNonNamespaceEntries
  return typeof dropped === 'number' && Number.isFinite(dropped) && dropped > 0 ? dropped : 0
})

/** The observed fence states from the preflight, as rows. */
const postureRows = computed(() => {
  const posture = preflight.value?.posture
  if (!posture || typeof posture !== 'object') return []
  return Object.keys(posture).map((id) => ({
    id,
    state: posture[id]?.state ?? '—',
    envVar: posture[id]?.envVar ?? null,
  }))
})

/** Every planned step, with its result once it has one. Pending steps are still listed. */
const stepRows = computed(() => STOCK_PREPARATION_INSTALL_STEPS.map((descriptor) => {
  const result = results.value.find((entry) => entry.id === descriptor.id) ?? null
  return {
    descriptor,
    result,
    status: (result ? result.status : 'pending') as StockPreparationInstallStepStatus,
  }
}))

function failedStepName(value: StockPreparationInstallRunReport): string {
  const failed = STOCK_PREPARATION_INSTALL_STEPS.find((step) => step.id === value.failedStepId)
  return failed ? bi(failed.zh, failed.en) : String(value.failedStepId)
}

/**
 * 「装好了吗?」 — answered in one sentence, before any step is read.
 *
 * The old summary was `完成 9/9 · OK 1 · SKIP 7 · FAIL 0 · 无失败`, which requires the reader to
 * already know that a SKIP is not a failure. That tally is still on the line, subordinate, because
 * an implementer scans for it; the sentence in front of it is what answers the question.
 */
const verdictText = computed<string>(() => {
  const value = report.value
  if (!value) return ''
  if (!value.pass) {
    const name = failedStepName(value)
    return bi(
      `没装完:停在「${name}」这一步。下面那一行写了原因和下一步。`,
      `Not finished: it stopped at “${name}”. The line below says why, and what to do next.`,
    )
  }
  if (value.skipCount === 0) {
    return bi(
      `装好了:${value.completedSteps} 步全部成功。`,
      `Installed: all ${value.completedSteps} steps succeeded.`,
    )
  }
  return bi(
    `装好了,没有失败。${value.completedSteps} 步里 ${value.okCount} 步做完了,${value.skipCount} 步跳过 —— 跳过的是还需要人来做的事,不是装坏了,下面每一条都写了是什么。`,
    `Installed, with no failures. ${value.okCount} of ${value.completedSteps} steps are done and ${value.skipCount} were skipped — a skip is work still waiting for a person, not a broken install, and each one says what it is waiting for.`,
  )
})

/** These two reasons send the reader to 技术详情, which the wizard's page does not have. */
const WIZARD_REASON_TEXT: Partial<Record<StockPreparationInstallReason, [string, string]>> = {
  PREFLIGHT_BLOCKERS_DEPLOYMENT_DATA: [
    '缺的东西要在部署机上准备(文件或环境配置),在页面上补不了。准备好再重跑。',
    'What is missing has to be supplied on the deployment machine (a file or an environment setting); no page can add it. Run again once it is there.',
  ],
  RECHECK_STILL_BLOCKED: [
    '再检查一次:还有没补齐的项,剩下的都是要人来做的。',
    'Checked again: some things are still missing. What remains needs a person.',
  ],
}

/** Where a run stopped and why, in words that hold on the wizard's page: it has no step list. */
const installFailure = computed(() => {
  if (!report.value || report.value.pass) return null
  const name = failedStepName(report.value)
  const failed = stepRows.value.find((row) => row.status === 'fail')
  const own = failed?.result && WIZARD_REASON_TEXT[failed.result.reason]
  return {
    verdict: bi(`没装完:停在「${name}」这一步。`, `Not finished: it stopped at “${name}”.`),
    reason: own ? bi(...own) : failed ? reasonText(failed) : '',
  }
})

// The batch panel shows itself only where that feature is on, and the mapping helper only to an installer.
const moreSettings = computed(() => [
  bi('表头改中文', 'Chinese table headers'),
  bi('默认发料仓库', 'Default issuing warehouse'),
  bi('批次标识设置（开通后才显示）', 'Pull-batch settings (shown once enabled)'),
  ...(canRun.value ? [bi('字段映射助手', 'Column mapping helper')] : []),
])

// Folded only when every line would say 「是」 about a MEASURED route; anything else is a caveat to read.
const sourceMeasurementsMatter = computed(() => sourcePreflight.value !== null && (
  sourcePreflight.value.verdict !== 'go'
  || sourcePreflight.value.checks.topology.bridgeSource === 'declared'
  || sourceCheckRows.value.some((row) => row.unknown || !row.ok)
))

interface StatusCell {
  id: 'source' | 'preflight' | 'install'
  label: string
  value: string
  note: string
  tone: 'ok' | 'warning' | 'danger' | 'unknown'
}

function sourceCell(): Pick<StatusCell, 'value' | 'note' | 'tone'> {
  const status = sourceStatus.value
  if (!status || status.state === 'loading') return { value: bi('正在读取…', 'Reading…'), note: '', tone: 'unknown' }
  if (status.state === 'failed') return { value: bi('没读到', 'Could not be read'), note: '', tone: 'danger' }
  if (status.state === 'ready' && !status.externalSystemId) return { value: bi('还没选', 'None chosen'), note: '', tone: 'warning' }
  const value = status.state === 'admin-only' ? bi('这个账号看不到', 'Not visible to this account') : (status.name ?? '')
  if (status.unreadable) return { value, note: bi('现在读不了', 'cannot be read now'), tone: 'danger' }
  if (sourcePreflightErrorStatus.value !== null) return { value, note: bi('检查没成功', 'the check did not succeed'), tone: 'warning' }
  const verdict = sourcePreflight.value?.verdict ?? null
  if (verdict === 'go') return { value, note: bi('读得到，可以接', 'readable, ready to connect'), tone: 'ok' }
  if (verdict !== null) return { value, note: bi('现在还接不了', 'cannot be connected yet'), tone: 'danger' }
  return { value, note: bi('未检查能不能读', 'not checked for reading'), tone: 'unknown' }
}

function preflightCell(): Pick<StatusCell, 'value' | 'note' | 'tone'> {
  if (preflightPending.value) return { value: bi('正在检查…', 'Checking…'), note: '', tone: 'unknown' }
  if (preflightErrorStatus.value !== null) return { value: bi('没读到', 'Could not be read'), note: '', tone: 'danger' }
  if (!preflight.value) {
    return { value: bi('未检查', 'Not checked'), note: bi('点「检查一下」就能看到', 'press “Run the check” to see'), tone: 'unknown' }
  }
  return preflight.value.ready
    ? { value: bi('都齐了', 'All in place'), note: '', tone: 'ok' }
    : { value: bi(`还差 ${preflight.value.blockers.length} 项`, `${preflight.value.blockers.length} missing`), note: '', tone: 'warning' }
}

function installCell(): Pick<StatusCell, 'value' | 'note' | 'tone'> {
  if (installing.value) return { value: bi('正在安装…', 'Installing…'), note: '', tone: 'unknown' }
  if (!report.value) {
    return results.value.length > 0
      ? { value: bi('没跑完', 'Did not finish'), note: '', tone: 'danger' }
      : { value: bi('这次还没运行', 'Not run this time'), note: '', tone: 'unknown' }
  }
  if (!report.value.pass) {
    const failed = STOCK_PREPARATION_INSTALL_STEPS.find((step) => step.id === report.value!.failedStepId)
    return {
      value: bi('没装完', 'Not finished'),
      note: failed ? bi(`停在「${failed.zh}」`, `stopped at “${failed.en}”`) : '',
      tone: 'danger',
    }
  }
  return {
    value: bi('没有失败', 'No failures'),
    note: report.value.skipCount > 0 ? bi(`跳过 ${report.value.skipCount} 步，要人来做`, `${report.value.skipCount} skipped, left for a person`) : '',
    tone: 'ok',
  }
}

const statusCells = computed<StatusCell[]>(() => [
  { id: 'source', label: bi('数据来源', 'Data source'), ...sourceCell() },
  { id: 'preflight', label: bi('部署检查', 'Deployment check'), ...preflightCell() },
  { id: 'install', label: bi('安装', 'Install'), ...installCell() },
])

function routesOf(descriptor: StockPreparationInstallStepDescriptor): string {
  return descriptor.routes.join(' · ')
}

/** 成功 / 跳过 / 失败 / 待运行 — the word, in the colour the panel already uses for that state. */
function statusLabel(status: StockPreparationInstallStepStatus): string {
  const outcome = stockPrepStepOutcomeText(status)
  return bi(outcome.zh, outcome.en)
}

function postureLabel(posture: StockPreparationConfirmationPosture): string {
  if (posture === 'confirm') return bi('可确认', 'confirm')
  if (posture === 'no-switch') return bi('无开关', 'no switch')
  return bi('不可改', 'read-only')
}

/** A fence's observed state in words. Unknown states fall through as the served token. */
function fenceStateLabel(state: string): string {
  if (state === 'closed') return bi('已关闭', 'closed')
  if (state === 'permanently_disabled') return bi('永久禁用', 'permanently off')
  if (state === 'dormant') return bi('未启用', 'not in use')
  if (state === 'unset') return bi('未配置', 'unset')
  // Not what the line beside it promises, so say that this is what was found.
  if (state === 'set' || state === 'configured') return bi('实际已配置', 'actually set')
  if (state === 'armed') return bi('实际已启用', 'actually in use')
  if (state === 'derived') return bi('一致', 'they match')
  if (state === 'not_derived') return bi('不一致', 'they differ')
  if (state === 'unknown') return bi('无法核对', 'could not be checked')
  return state
}

/**
 * The closed reason vocabulary -> prose. The only place a reason code becomes a sentence.
 *
 * Each entry now answers two questions rather than one: what happened, and — where the answer is not
 * obvious — whether it is a problem and what to do about it. A SKIP whose reason does not say "this
 * is a to-do, not a failure" is a SKIP the reader will read as a failure.
 */
const REASON_TEXT: Record<StockPreparationInstallReason, [string, string]> = {
  PREFLIGHT_READY: ['检查通过,什么都不缺。', 'The check passed — nothing is missing.'],
  PREFLIGHT_ROUTE_ABSENT: [
    '这套部署的版本比检查功能早,所以跳过了检查 —— 是版本旧,不是坏了。',
    'This deployment predates the check, so it was skipped — old, not broken.',
  ],
  PREFLIGHT_BLOCKERS_PROVISIONED_BELOW: [
    '缺的都是本次安装自己会建的表,继续往下走就补齐了。',
    'Everything missing is a table this very run creates — carry on and it gets filled in.',
  ],
  PREFLIGHT_BLOCKERS_PARTLY_BELOW: [
    '服务器上备料主表的绑定要请部署人员核对,本次安装解决不了,办法在技术详情里。其余的接着往下走,每一步都会写明结果。',
    'The stock-preparation table binding on the server has to be checked by the people who run it; this run cannot fix it — see the technical details. Carry on with the rest: every step says what it did.',
  ],
  PREFLIGHT_BLOCKERS_DEPLOYMENT_DATA: [
    '缺的东西要在部署机上准备(文件或环境配置),本页没有、也不应该有输入框 —— 按技术详情里的修复行处理完再重跑。',
    'What is missing has to be supplied on the deployment machine (a file or an environment setting). This page has no field for it and must never grow one — apply the fix lines in the technical details, then run again.',
  ],
  PREFLIGHT_READ_FAILED: ['没能读到检查结果。', 'The check could not be read.'],
  LEDGER_ENSURE_FAILED: [
    '备料确认账本这张表没能建起来 —— 这一步需要平台管理员权限。',
    'The confirmation ledger table could not be created — this step needs platform-admin rights.',
  ],
  PACK_CATALOG_READ_FAILED: ['没能读到「这套部署要装哪些列」的清单。', 'The list of columns this deployment installs could not be read.'],
  PACK_CATALOG_EMPTY: [
    '客户包未配置:还没告诉系统这套部署要装哪些列,所以没有列可装。这是待办事项,不是安装失败 —— 请在部署机上放好清单文件,再回来重跑。',
    'No column list is configured, so there is nothing to install yet. That is a to-do, not a failed install — put the list on the deployment machine and run this again.',
  ],
  PACK_CATALOG_AMBIGUOUS: [
    '清单里有不止一套列,本页不替您挑 —— 装错客户的列比不装更糟。请用部署脚本指定要装哪一套。',
    'The list holds more than one set of columns and this page will not choose for you — installing another customer\'s columns is worse than installing none. Name the one you want in the deployment script.',
  ],
  SANDBOX_ENSURE_FAILED: [
    '试运行表没能建起来:表的标识必须落在本应用自己的命名空间里,服务端拒绝了这个名字。',
    'The trial-run table could not be created: its identifier has to sit inside this application\'s own namespace, and the server refused the name given.',
  ],
  MANAGED_TABLES_READY: ['表都就位了。再点一次也不会重复建。', 'The tables are in place. Running this again creates nothing new.'],
  PACK_DRY_RUN_FAILED: ['试算这一步没跑起来,所以没有动任何东西。', 'The trial calculation did not run, so nothing was touched.'],
  PACK_DRY_RUN_CONFLICTS: [
    '这些字段已经归别人管了,安装不会覆盖别人的字段 —— 请先看冲突的是哪几个,再决定怎么办。',
    'These fields already belong to something else, and the install will not overwrite them — look at which ones clash, then decide.',
  ],
  PACK_INSTALL_FAILED: ['装列没有成功。', 'Installing the columns did not succeed.'],
  PACK_INSTALL_NOT_IDEMPOTENT: [
    '第二次运行又新建了列 —— 安装本应该重复运行也不多建,这是程序缺陷,请联系我们,不是您配置的问题。',
    'A second run created columns again — installing twice is supposed to create nothing the second time, so this is a defect on our side, not a configuration problem. Please tell us.',
  ],
  PACK_INSTALLED: [
    '列都装好了,而且第二次运行确认过:重复安装不会重复建列。',
    'The columns are installed, and a second run confirmed it: installing again creates nothing.',
  ],
  MALFORMED_RESPONSE: [
    '服务器答了「成功」,但内容不是本系统的应答 —— 多半是网关或登录页替服务器答了。这一步按失败处理:告诉您表建好了而其实没建,比报失败更糟。',
    'Something answered “success” with content this system did not write — usually a gateway or a sign-in page answering in the server\'s place. Treated as a failure: telling you a table exists when it does not is worse than reporting a failure.',
  ],
  HELD_FOR_OPERATOR: ['', ''],
  RECHECK_READY: ['再检查一次:什么都不缺,装好了。', 'Checked again: nothing missing — this is installed.'],
  RECHECK_STILL_BLOCKED: [
    '再检查一次:还有没补齐的项。剩下的都是要人来做的,修复行在技术详情里。',
    'Checked again: some things are still missing. What remains needs a person; the fix lines are in the technical details.',
  ],
}

function reasonText(row: { descriptor: StockPreparationInstallStepDescriptor; result: StockPreparationInstallStepResult | null }): string {
  if (!row.result) return ''
  if (row.result.reason === 'HELD_FOR_OPERATOR') {
    return bi(row.descriptor.heldZh || '', row.descriptor.heldEn || '')
  }
  const [zh, en] = REASON_TEXT[row.result.reason]
  return bi(zh, en)
}

const moreDrawer = ref<HTMLDetailsElement | null>(null)
const warehousePanel = ref<InstanceType<typeof StockPreparationDefaultWarehousePanel> | null>(null)

function focusWarehouseSettings(): void {
  const panel = warehousePanel.value?.$el as HTMLElement | undefined
  if (!moreDrawer.value || !panel) return
  moreDrawer.value.open = true
  panel.focus({ preventScroll: true })
  panel.scrollIntoView?.({ block: 'center' })
}

defineExpose({ loadDefaults, loadPreflight, loadSourcePreflight, startInstall, focusWarehouseSettings })
</script>

<style scoped>
.stock-prep-install {
  --ink: var(--ms-text-1);
  --sub: var(--ms-text-2);
  --line: var(--ms-border-light);
  --paper: var(--ms-bg-card);
  --blue: var(--ms-color-primary);
  --inset: var(--ms-space-4);
  --ok: var(--sp-success);
  --warn: var(--sp-warning);
  --bad: var(--ms-color-danger);
  container: install / inline-size;
  display: grid;
  gap: var(--ms-space-4);
  min-width: 0;
  color: var(--ink);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.stock-prep-install > *,
.stock-prep-install__section-group > * {
  min-width: 0;
}

.stock-prep-install :is(p, h2, h3, h4, ul, ol, dl, dd) {
  margin: 0;
}

.stock-prep-install__header {
  display: grid;
  gap: 8px;
}

.stock-prep-install__title {
  font-size: var(--ms-font-size-page-title);
  font-weight: 700;
  line-height: 1.35;
}

.stock-prep-install__intro {
  color: var(--sub);
}

.stock-prep-install__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  padding: 12px 16px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--ms-color-danger) 8%, var(--paper));
  color: var(--sp-danger);
}

.stock-prep-install__error :is(span, code) {
  color: inherit;
}

/* 状态条 */
.stock-prep-install__status-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
}

.stock-prep-install__status-strip > div {
  display: grid;
  gap: 4px;
  align-content: start;
  padding: 12px var(--inset);
}

.stock-prep-install__status-strip > div + div {
  border-left: 1px solid var(--line);
}

.stock-prep-install__status-strip dt {
  color: var(--sub);
  font-size: 13px;
}

.stock-prep-install__status-strip dd {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
}

.stock-prep-install__status-strip strong {
  font-size: var(--ms-font-size-section-title);
  font-weight: 650;
}

.stock-prep-install__status-strip strong::before {
  content: '';
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 9px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--sub) 45%, var(--paper));
  vertical-align: 2px;
}

.stock-prep-install__status-strip dd > span {
  color: var(--sub);
}

.stock-prep-install__status-strip [data-tone='ok'] strong::before { background: var(--ms-color-success); }
.stock-prep-install__status-strip [data-tone='warning'] strong::before { background: var(--ms-color-warning); }
.stock-prep-install__status-strip [data-tone='danger'] strong::before { background: var(--bad); }
.stock-prep-install__status-strip [data-tone='ok'] dd > span { color: var(--ok); }
.stock-prep-install__status-strip [data-tone='warning'] dd > span { color: var(--warn); }
.stock-prep-install__status-strip [data-tone='danger'] dd > span { color: var(--bad); }

/* 卡片 */
.stock-prep-install__section-group {
  display: grid;
  gap: 14px;
}

.stock-prep-install__card,
.stock-prep-install__drawer {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
}

.stock-prep-install__card {
  display: grid;
  gap: 12px;
  justify-items: start;
  padding: var(--inset);
}

.stock-prep-install__card > :not(button) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}

.stock-prep-install__section-title {
  color: var(--ink);
  font-size: var(--ms-font-size-section-title);
  font-weight: 650;
}

.stock-prep-install__h4 {
  color: var(--ink);
  font-size: 14px;
  font-weight: 600;
}

/* 整块收起的两段:会装哪些东西 / 更多设置 */
.stock-prep-install__drawer > summary {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 16px;
  padding: 12px calc(var(--inset) + 24px) 12px var(--inset);
  color: var(--sub);
  list-style: none;
  cursor: pointer;
}

.stock-prep-install__drawer > summary::-webkit-details-marker {
  display: none;
}

.stock-prep-install__drawer > summary::after {
  content: '';
  width: 7px;
  height: 7px;
  position: absolute;
  top: 22px;
  right: var(--inset);
  border-right: 1.5px solid var(--sub);
  border-bottom: 1.5px solid var(--sub);
  transform: translateY(-3px) rotate(45deg);
}

.stock-prep-install__drawer[open] > summary::after {
  transform: rotate(225deg);
}

.stock-prep-install__drawer-body {
  display: grid;
  gap: 14px;
  padding: 0 var(--inset) var(--inset);
}

.stock-prep-install__drawer-body > .stock-prep-install__card {
  padding: var(--inset) 0 0;
  overflow-x: auto;
  border: 0;
  border-top: 1px solid var(--line);
  border-radius: 0;
}

.stock-prep-install__drawer-body > .stock-prep-install__card :deep(h3) {
  font-size: var(--ms-font-size-section-title);
  font-weight: 650;
}

/* 副驾面板自带一层边框和边距,放在这里只留内容。 */
.stock-prep-install__card :deep(.copilot-panel) {
  margin: 0;
  padding: 0;
  border: 0;
}

.stock-prep-install__card :deep(.copilot-head) {
  flex-wrap: wrap;
}

.stock-prep-install__warning {
  flex-basis: 100%;
  color: var(--bad);
}

/* 会装哪些东西:五段。注释一律用星号斜杠收尾 —— HTML 的收尾符会把后面的规则整段吞掉。 */
.stock-prep-install__fold > summary {
  cursor: pointer;
  list-style: none;
  user-select: none;
}

.stock-prep-install__fold {
  min-width: 0;
}

.stock-prep-install__fold > summary > .stock-prep-install__h4 {
  display: inline;
}

.stock-prep-install__fold > summary::-webkit-details-marker {
  display: none;
}

.stock-prep-install__fold > summary::before {
  content: '▸';
  display: inline-block;
  width: 1.2em;
  color: var(--sub);
  transition: transform 0.12s ease;
}

.stock-prep-install__fold[open] > summary::before {
  transform: rotate(90deg);
}

.stock-prep-install__fold > :not(summary) {
  margin-top: 10px;
}

.stock-prep-install__fold > summary:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}

.stock-prep-install__more > summary {
  width: fit-content;
  padding: 2px 0;
  color: var(--blue);
  cursor: pointer;
}

.stock-prep-install__more > :not(summary) {
  margin-top: 10px;
}

.stock-prep-install :is(summary, button):focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}

/* 按钮:这一页自己的,以及挂在这里的几个面板的 —— 面板里没有自己的按钮样式。 */
.stock-prep-install__error > button,
.stock-prep-install__card :deep(button) {
  box-sizing: border-box;
  min-height: var(--ms-control-height);
  padding: 4px 12px;
  border: 1px solid var(--ms-border);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}

.stock-prep-install__card :deep(button:enabled:hover) {
  border-color: var(--blue);
  color: var(--blue);
}

.stock-prep-install__card :deep(button:disabled) {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 全页唯一的实心按钮:只读,这一页的人都能按。 */
.stock-prep-install__card > button.stock-prep-install__primary,
.stock-prep-install__card > button.stock-prep-install__primary:enabled:hover {
  border-color: var(--ms-color-primary);
  background: var(--ms-color-primary);
  color: #fff;
  font-weight: 600;
}

.stock-prep-install__app {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}

.stock-prep-install__value {
  color: var(--sub);
}

.stock-prep-install__table {
  width: 100%;
  border-collapse: collapse;
}

.stock-prep-install__table th,
.stock-prep-install__table td {
  padding: 10px 14px 10px 0;
  border-bottom: 1px solid var(--line);
  text-align: left;
  vertical-align: top;
}

.stock-prep-install__table th {
  color: var(--sub);
  font-size: 13px;
  font-weight: 500;
}

.stock-prep-install__purpose {
  color: var(--sub);
}

.stock-prep-install__list {
  display: grid;
  gap: 10px;
  padding-left: 1.2em;
}

.stock-prep-install__list--plain {
  padding-left: 0;
  list-style: none;
}

.stock-prep-install__hint {
  display: block;
  color: var(--sub);
  font-size: 13px;
}

.stock-prep-install__token {
  color: var(--sub);
  font-size: 12px;
}

.stock-prep-install :is(span, strong) + .stock-prep-install__token {
  margin-left: 8px;
}

.stock-prep-install__token-line {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.stock-prep-install__tag {
  display: inline-block;
  margin-left: 8px;
  padding: 0 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--sub) 9%, var(--paper));
  color: var(--sub);
  font-size: 12px;
  font-style: normal;
}

.stock-prep-install__envvar {
  margin-left: 8px;
  font-size: 12px;
}

.stock-prep-install__run {
  margin: 4px 0 0;
  padding: 8px;
  overflow-x: auto;
  border-radius: 6px;
  background: color-mix(in srgb, var(--sub) 9%, var(--paper));
  font-size: 12px;
}

.stock-prep-install__steps {
  display: grid;
  gap: 10px;
  padding-left: 1.6em;
}

.stock-prep-install__status {
  display: inline-block;
  min-width: 56px;
  font-weight: 600;
}

.stock-prep-install__status--ok { color: var(--ok); }
.stock-prep-install__status--skip { color: var(--warn); }
.stock-prep-install__status--fail { color: var(--bad); }
.stock-prep-install__status--pending { color: var(--sub); }

.stock-prep-install__step-name {
  margin-right: 8px;
}

/* Same weight as a successful step's line: this sentence is what stops a skip reading as a failure. */
.stock-prep-install__reason {
  display: block;
  color: var(--sub);
  font-size: 13px;
}

.stock-prep-install__detail {
  display: inline-block;
  margin-right: 8px;
  color: var(--sub);
  font-size: 12px;
}

.stock-prep-install__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
}

.stock-prep-install__pointer {
  color: var(--sub);
}

.stock-prep-install__pointer > button {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.stock-prep-install__pointer > button:hover {
  text-decoration: underline;
}

@container install (max-width: 640px) {
  .stock-prep-install__status-strip { grid-template-columns: minmax(0, 1fr); }
  .stock-prep-install__status-strip > div + div { border-top: 1px solid var(--line); border-left: 0; }

  /* 窄屏:一张表一块,列名放到每格前面。 */
  .stock-prep-install__table thead { display: none; }
  .stock-prep-install__table :is(tbody, tr, td) { display: block; }
  .stock-prep-install__table tr { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .stock-prep-install__table td { padding: 2px 0; border-bottom: 0; }
  .stock-prep-install__table td::before {
    content: attr(data-label);
    display: block;
    color: var(--sub);
    font-size: 12px;
  }
}
</style>
