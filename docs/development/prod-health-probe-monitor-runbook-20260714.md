# Prod Health Probe Monitor — Runbook (2026-07-14)

Workflow: `.github/workflows/prod-health-probe-monitor.yml`

## What it does

A steady-state, external, read-only health probe for the deployed prod stack:

- An external runner performs `GET /api/health` against the workflow's `HEALTH_URL`
  every 5 minutes (`schedule: */5 * * * *`; GitHub cron jitter is expected and
  acceptable — the alert logic counts runs, not wall-clock minutes).
- The probe uses **no secrets** (public endpoint). `GITHUB_TOKEN` is used only
  to check out the tested state helper, read run history, dispatch the snapshot
  workflow, and operate the alert issue. Workflow permissions are scoped to
  `contents: read` + `issues: write` + `actions: write`.
- The monitor **never** restarts services, deploys, or mutates the prod host
  in any way. Diagnosis and remediation are manual.

## Runner and private repository budget

The default is `ubuntu-latest`. At five-minute intervals the probe alone
schedules 8,640 jobs per 30 days. A sustained outage normally crosses the
three-failure threshold after 10–15 minutes, plus scheduling and execution
delays. Keep the cadence and budget for it before switching visibility.

For a private repository on `main`, an operator can set the repository
variable `MS2_PROD_HEALTH_RUNNER` to `ms2-prod-health` after provisioning
a dedicated Linux runner with that label, outside the production network.
It needs Bash, curl, Git, Node.js, the GitHub CLI and access to GitHub and
the health endpoint. Keep this runner isolated from untrusted PR jobs.
Dispatch a probe on `main` and verify both its completion and the next
scheduled run. GitHub queues jobs for an unavailable label. If the runner
fails, unset the variable and dispatch a fresh probe on `main`. Check the
hosted minutes budget and use independent monitoring during the transition.

## Probe classification

Per run, up to 3 attempts (2 quick retries, 5 s apart) with
`--connect-timeout 5 --max-time 10`:

| Outcome | Classification |
|---|---|
| connection failure / timeout | fail |
| HTTP 200 | pass |
| any HTTP status other than 200 (including 3xx/4xx/5xx) | fail |

A run concludes `failure` only when all attempts are fail-class. The final
workflow step deliberately fails the run in that case so the run conclusion
itself carries the state (see next section).

## State persistence (consecutive-failure counting)

No cache, artifact, or repo-variable state. Each run queries **this
workflow's own completed-run history** via
`gh api repos/<repo>/actions/workflows/prod-health-probe-monitor.yml/runs?status=completed`
and passes the response through the tested
`scripts/ops/prod-health-probe-state.mjs` helper. It counts the leading streak
of `success` / `failure` conclusions (schedule/dispatch runs on `main` only;
`cancelled`/`skipped`/`startup_failure` runs are ignored). A run whose custom
display title contains `[SILENCED]` is retained as a **streak barrier**: it
resets pre-maintenance history but is not counted as a successful recovery.

- `consecutive_failures = leading failure streak + 1` when the current probe
  fails.
- `consecutive_successes = leading success streak + 1` when it passes.

Known over-approximation (conservative toward alerting): a run that fails for
an internal reason (e.g. Actions API error in the streak step) also concludes
`failure` and counts toward the streak. The alert still requires the
*current* run's probe to actually fail, so a pure infra blip cannot alert on
its own.

## Alert lifecycle

1. **Threshold**: alert only when `consecutive_failures == 3`.
2. **Second vantage first**: before alerting, the monitor dispatches the
   existing read-only SSH log snapshot workflow
   (`attendance-remote-log-snapshot-prod.yml`) via `workflow_dispatch` with
   `skip_host_sync=true` (no git sync on the host) and an empty
   `issue_number` (so the snapshot does not comment on its own default
   issue). The dispatched run's URL is linked in the alert.
3. **One deduplicated issue**: find-or-create by the exact stable title
   `[prod-health] Prod health probe failing: GET /api/health`.
   - No matching issue → create it.
   - Matching **closed** issue → reopen + comment (new outage, same thread).
   - Matching **open** issue → append a comment (never a duplicate issue).
4. **Continued failure**: while the outage continues, a heartbeat comment
   (with a fresh snapshot dispatch) is appended every 12th consecutive
   failing run (~hourly at the 5-minute cadence), not every run — this keeps
   the issue readable during long outages. The streak is computed from the
   probe's own last 96 completed runs, so heartbeats continue for roughly the
   first **8 hours** of a continuous outage and then stop; the alert issue
   stays open and the probe keeps running regardless. Additionally, every
   failing run at/past the 3-failure threshold self-heals a missed alert: if
   no open alert issue exists (e.g. the exact crossing run hit a transient
   API error), the next failing run creates/reopens it — comments still only
   append at crossing/heartbeat.
5. **Auto-close**: after **2 consecutive** successful probe runs, the monitor
   comments "Recovered" and closes the issue automatically.

## Silencing during maintenance windows

Mechanism implemented: repository variable **`PROD_HEALTH_PROBE_SILENCE`**.

```bash
# Silence (start of maintenance window)
gh variable set PROD_HEALTH_PROBE_SILENCE --repo zensgit/metasheet2 --body true

# Unsilence (end of maintenance window)
gh variable set PROD_HEALTH_PROBE_SILENCE --repo zensgit/metasheet2 --body false
# (or delete it: gh variable delete PROD_HEALTH_PROBE_SILENCE --repo zensgit/metasheet2)
```

While silenced:

- the probe still runs and logs its result (run-name shows `[SILENCED]`),
- streak evaluation, snapshot dispatch, and all issue operations are skipped,
- the run always concludes success, but its `[SILENCED]` display-title marker
  is interpreted as a streak barrier rather than a recovery; after
  unsilencing, alerting requires 3 fresh consecutive failing runs and
  auto-close requires 2 fresh consecutive successful runs. This is
  intentional: a maintenance window should neither pre-arm an alert nor
  prematurely close an existing one.

Alternative (heavier) switch: disable the workflow entirely —
`gh workflow disable "Prod Health Probe Monitor" --repo zensgit/metasheet2`
(re-enable with `gh workflow enable ...`). Prefer the variable: it keeps the
probe logging and is visible in run names.

## What this monitor never does

- No auto-restart, no auto-deploy, no writes of any kind to the prod host.
- No secrets in the probe path; nothing secret is printed anywhere.
- No changes to postgres/redis deploy behavior or any other workflow.

## Manual verification

- Trigger one run by hand: `gh workflow run "Prod Health Probe Monitor" --repo zensgit/metasheet2`
  then check the run's step summary (result, streak, actions taken).
- Run the state and workflow contract suite locally:
  `node --test scripts/ops/prod-health-probe-state.test.mjs`.
- The schedule only activates once the workflow file is on the default
  branch (`main`).
