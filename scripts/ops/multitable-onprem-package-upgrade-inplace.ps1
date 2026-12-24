#requires -Version 5.1
<#
.SYNOPSIS
  Idempotent in-place upgrade for a Windows on-prem MetaSheet multitable
  package running under pm2.

.DESCRIPTION
  This codifies the r7 in-place upgrade (2026-08-31), which until now was
  performed by hand with ad-hoc PowerShell, with the F22 lesson applied:

    F22 -- the copy step used `Get-ChildItem -Exclude 'node_modules'` during a
    recursive copy. `-Exclude` does not filter directories in recursion, so an
    entire plugin `lib/` directory was silently skipped; the deployment was
    missing `stock-preparation-preflight.cjs` until a hand-check against the
    package caught it (fixed live by walking files instead: 324 -> 326 files).
    Full account:
      docs/development/takeover-beiliao-20260821/first-deployment-lessons-20260831.md
      (Appendix A, F22) and r7-build-manifest.md section 2 (the hand-run steps this
      script now replaces).

  This script never uses `-Exclude` on a recursive copy. Every directory that
  must skip `node_modules` is copied by walking files one at a time
  (Copy-TreeExcludingNodeModules / Test-IsNodeModulesRelativePath below) and
  testing each file's own relative path.

  STEPS
    1. Verify the package: SHA-256 of the zip against its `.sha256` sidecar.
       Refuse on mismatch.
    2. Raise the maintenance gate (write MaintenanceFlagPath, default
       <RootDir>\output\maintenance.flag -- nginx returns 503 + Retry-After for
       /api/* while it exists, see ops/nginx/multitable-onprem.conf.example),
       THEN stop the pm2 app (name parameterized, default metasheet-backend).
       The flag is refused outright if it would live inside any ReplaceDirs
       entry, and a finally block deletes it on every exit path. Between the
       two, probe HealthUrl ONCE while the backend is still up: 503 proves
       this host's nginx really reads the flag, 200 proves it does not (the
       example conf was never hand-synced here) and prints
       MAINTENANCE_GATE_NOT_WIRED. Diagnostic only, never blocks the upgrade --
       without it "maintenance flag: ... (removed)" would read like proof the
       window was shielded on a host where the flag is inert.
       Right before the stop (RestartService other than 0) it also asks the
       backend-direct URL once, silently (Test-BackendAnswersNow): whether the
       backend answered there is the only evidence the failure handler has
       that the installed files are a version that runs (see NO ROLLBACK
       AUTOMATION below). It prints nothing and decides nothing on success.
       Every pm2 call (this stop, the step 7 restart and its fallback kill,
       the failure-handler stop) runs under ONE resolved, fully qualified
       PM2_HOME (Resolve-Pm2Home: -Pm2Home > the PM2_HOME already in the
       environment > <user profile>\.pm2-runtime when that directory AND the
       -Pm2ScheduledTaskName scheduled task both exist), resolved before
       anything is changed. When none of the three applies, PM2_HOME is left
       untouched and each pm2 call inherits the environment as it is then --
       including a PM2_HOME that docker/app.env sets, imported at step 6
       (pre-existing behaviour; the final report says so).
    3. Back up docker/, config/, packages/core-backend/dist, apps/web/dist,
       packages/core-backend/migrations, and plugins/ (excluding
       node_modules) to a timestamped folder. Prints the backup path. Every
       path step 4 replaces or overlays must be in -BackupPaths: a run whose
       lists disagree is refused before anything is touched
       (RESTORE_PATH_NOT_BACKED_UP, Assert-ReplacedPathsBackedUp). A failed
       backup starts the backend again when it answered before the step 2
       stop (see NO ROLLBACK AUTOMATION below).
    4. Extract the package to a staging dir. Replace
       packages/core-backend/dist, apps/web/dist,
       packages/core-backend/migrations, and plugins/ -- plugins by walking
       files, preserving each plugin's own node_modules.
    5. Assert a manifest of must-exist files after the swap (the F22
       tripwire), THEN assert every file under the package's plugins/ tree
       (node_modules excluded) exists on disk with an IDENTICAL SHA-256 --
       the real F22 net, strictly stronger than the file-count comparison
       still printed alongside it for human skimming -- THEN assert none of
       the package's own excluded node_modules content leaked to an
       unexpected location (the negative half of the net; the positive hash
       check alone cannot see this). Refuses to proceed on any missing file,
       hash mismatch, or detected leak.
    6. Run migrations with env loaded from docker/app.env into this process
       (pm2 holds stale env otherwise).
    7. Restart pm2 with env reload; poll the BACKEND DIRECTLY
       (http://127.0.0.1:<PORT>/health, PORT read from the env file) until ok
       or timeout; drop the maintenance gate; only then poll the public
       endpoint through nginx. r29 (2026-09-11) proved why the order matters:
       with the gate up, nginx answers 503 to /api/health too, so probing
       nginx first made the script fail its own healthcheck 12 times and exit
       -1 on an upgrade whose backend was already serving. Print a plugins
       summary.
       R59 (2026-09-24): on a pm2-runtime host (scheduled task -> .bat ->
       pm2-runtime) the step 2 stop leaves pm2-runtime with 0 apps online,
       pm2-runtime auto-exits and takes its daemon with it, and the restart
       then answers "Process or Namespace ... not found" -- the site sat
       behind the gate for ~18 minutes until the task was started by hand.
       So when the restart reports "not found" AND the -Pm2ScheduledTaskName
       task exists, the script starts that task instead and runs the SAME
       health polling; only if that also fails does it reach the restore
       block. Without that task the restart failure is fatal exactly as
       before. Before starting the task it runs `pm2 kill`: the "not found"
       restart found no daemon and started an empty one as a child of THIS
       session, and on Windows every pm2 daemon listens on the one
       machine-wide pipe \\.\pipe\rpc.sock -- left alive, it would be found by
       the task's pm2-runtime, which then only attaches to it as a client, so
       that session-bound daemon (not the task) would host the backend, and
       the backend would live only as long as the upgrade session's process
       tree. The task is started only once pm2's pipe is seen closed, and by
       the folder it was found in (-TaskPath). `pm2 kill`'s exit code is not
       evidence of anything: on Windows pm2 exits 0 after a fixed 3 s wait
       whether or not the daemon exited.
    8. Print a final report: package name, backup path, migration exit,
       health, and the exact operator commands to run next (preflight +
       acceptance bootstrap).

  RESTART GATES (R67, 2026-10-14). The G1 switch-on (#6079) showed a pm2
  restart can "succeed" while nothing came back: a pm2 command that finds no
  daemon spawns a stray one (Windows: one machine-wide pipe,
  \\.\pipe\rpc.sock), `--update-env` can answer "not found", and the health
  URL can answer before the plugins load. Step 7 (and the failure handler's
  start of an unapplied upgrade) therefore starts the backend through
  Start-BackendWithRestartGates:
    a0. PORT (Windows, round 1): nothing may already listen on the backend
       port -- an orphaned backend would answer every later probe while the
       new one dies on EADDRINUSE -> PM2_PRE_RESTART_PORT_BUSY (pid, start
       time and command line printed; nothing stopped). Step 2's own stop is
       pipe-gated too (no pipe: PM2_STOP_SKIPPED_NO_PIPE, no pm2 call).
    a. PRE-RESTART (Windows): pm2's pipe must exist AND `pm2 list` under the
       resolved PM2_HOME must show the app online or stopped (stopped is what
       the step 2 stop leaves). No pipe -> no pm2 call at all (it would spawn
       a stray daemon): the -Pm2ScheduledTaskName task is started instead
       (step d), or, without that task, PM2_PRE_RESTART_NO_DAEMON. A pipe that
       cannot be queried, an app pm2 does not list online/stopped, or a
       `pm2 list` that itself spawned a daemon -> PM2_PRE_RESTART_PIPE_UNKNOWN
       / PM2_PRE_RESTART_APP_NOT_READY / PM2_PRE_RESTART_SPAWNED_DAEMON.
    b. RESTART RESULT (Windows): `pm2 restart <app> --update-env` must exit 0
       and must not print "not found" or "Spawning PM2 daemon"; otherwise
       PM2_RESTART_RESULT_FAILED. A daemon it spawned is looked up by its
       command line (node ...\pm2\lib\Daemon.js, started at or after T0) and
       its pid is printed -- it is NEVER killed here (`pm2 kill` goes through
       the machine-wide pipe and can hit pm2-runtime itself; remove it by pid,
       runbook-backend-log-rotation-20261012.md section 3 item 8).
    c. POST-RESTART (every OS): T0 is taken right before the restart / task
       start. After the backend answers directly, the backend out log
       (-BackendOutLogPath; only its last -RestartLogTailMB MB are read) must
       show `Plugin loaded: plugin-integration-core` with a pm2 timestamp
       (ecosystem `time: true`, the pm2 daemon's local time) at or after T0
       within -PluginLoadTimeoutSec; otherwise PLUGIN_LOAD_NOT_CONFIRMED. The
       maintenance flag is dropped only after this gate passed.
    c2. LISTENER AGE (Windows, round 1, both paths): after the backend
       answers, the process listening on its port must have started at or
       after T0 -> else PM2_BACKEND_LISTENER_PREDATES_T0; an unreadable age is
       reported (PM2_LISTENER_AGE_UNCONFIRMED), never failed.
    d. SCHEDULED-TASK PATH: the task is started only once it has left the
       Running state (-ScheduledTaskIdleTimeoutSec, else
       PM2_SCHEDULED_TASK_STILL_RUNNING), and after the backend answers, on
       Windows, the process listening on the backend port must not be a child
       of a pm2 Daemon.js (PM2_BACKEND_UNDER_STRAY_DAEMON); a parent that
       cannot be identified is reported, not failed.
  Off Windows (CI only) a and b are not applied: pm2's sockets are files
  there and the pre-R67 restart (with its R59 fallback) runs as before.
  A run stopped by any of these gates KEEPS the maintenance flag (judge M1):
  the site stays on the maintenance page until an operator has confirmed the
  backend by hand; the RESTORE REQUIRED / UPGRADE NOT APPLIED blocks say so
  and print the Remove-Item command. After a gate the failure handler stops
  pm2 but never runs `pm2 kill`, and the printed commands advise removing a
  stray daemon by pid instead.

  EXIT CODES
    0   upgrade completed (or RestartService=0 and everything else passed).
    1   any other failure (unchanged: an uncaught error -- checksum, backup,
        swap, F22/hash assertions, migrations, healthchecks, R59 fallback).
    20  PRE-RESTART gate refused (PM2_PRE_RESTART_NO_DAEMON,
        PM2_PRE_RESTART_PIPE_UNKNOWN, PM2_PRE_RESTART_APP_NOT_READY,
        PM2_PRE_RESTART_SPAWNED_DAEMON, PM2_PRE_RESTART_PORT_BUSY).
    21  RESTART RESULT gate failed (PM2_RESTART_RESULT_FAILED).
    22  POST-RESTART gate failed (PLUGIN_LOAD_NOT_CONFIRMED).
    23  SCHEDULED-TASK / LISTENER gate failed (PM2_SCHEDULED_TASK_STILL_RUNNING,
        PM2_BACKEND_UNDER_STRAY_DAEMON, PM2_BACKEND_LISTENER_PREDATES_T0).
    20-23 keep the maintenance flag -- also when the gate fired while the
    failure handler started an unapplied upgrade again after another error.

  NO ROLLBACK AUTOMATION in this MVP. Steps 3-7 (everything after the step 2
  stop: the backup, then the entire mutation window through the health
  check) run inside ONE failure handler, which decides on one fact recorded
  when it happens: has any file of the installed version been replaced yet
  (Register-LiveTreeReplacement marks it right before the first write to a
  live path)?
    - Nothing replaced (the backup, the extract, or a package check before
      the first write failed): this run changed no file and ran no
      migration. If the backend answered right before the step 2 stop, the
      handler starts it again the way step 7 does (pm2 restart, then the
      scheduled-task fallback) and polls it directly. If it did NOT answer
      there, nothing shows the installed files are a version that runs -- an
      earlier run that printed RESTORE REQUIRED and was never restored leaves
      exactly that: a stopped backend on a half-replaced tree, which this
      run's in-memory journal cannot see -- so it is NOT started, and the
      block says to restore that run first. Either way the handler prints an
      UPGRADE NOT APPLIED block with the backend's state in plain words (and
      the commands to start it by hand, pm2 home first, whenever it is not
      answering), then rethrows. Before this, a failed backup left the site
      down with neither a restart nor a word (#6079, 2026-09-28).
    - Anything replaced (a mid-swap failure, a failed assertion, a failed
      migration, a failed pm2 restart, or a failed healthcheck): it stops pm2
      (so a broken build is never left running), prints a clearly-boxed
      restore block naming the backup path and the exact copy-back command
      for every replaced path, then rethrows. It never starts the backend
      then: new code on an old schema, or the reverse, is worse than a
      stopped site.
  It never continues past a failure in that window.
  The restore block deletes a live path only when the backup holds a copy
  of it (a replace-in-full dir listed in -BackupPaths and present in the
  backup folder), and never deletes plugins/: the backup skips
  node_modules, so plugins/ is restored by copying the backup OVER the live
  tree, which keeps each plugin's node_modules (R60 review, #6079).
  On Windows the failure handler first asks pm2's machine-wide pipe
  whether any pm2 daemon is there at all, and runs no pm2 when none is: a
  `pm2 stop` then would start a daemon inside the upgrade session (R59: that
  daemon inherited the session's stdout and held the ssh session open). On
  a pm2-runtime host (the -Pm2ScheduledTaskName task exists) it follows the
  stop with `pm2 kill` and waits for the pipe to close.

  Dot-sourceable: `. .\multitable-onprem-package-upgrade-inplace.ps1` (invoke
  with InvocationName '.') defines every function below without running the
  upgrade. That is how the companion test
  (multitable-onprem-package-upgrade-inplace.test.mjs) exercises the
  checksum check, the must-exist assertion, and the walk-files copy filter
  directly, and how it proves the real functions -- not a re-implementation --
  refuse on checksum mismatch and on a missing file.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$PackageArchive,

  [string]$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,

  [string]$Pm2AppName = 'metasheet-backend',

  [string]$EnvFile = '',

  [string]$BackupRoot = '',

  [string]$StagingRoot = '',

  [string]$HealthUrl = 'http://127.0.0.1/api/health',

  # Backend-direct probe, bypassing nginx entirely. Empty = derive
  # http://127.0.0.1:<PORT>/health with PORT read out of the env file (see
  # Get-EnvFileValue / Resolve-BackendHealthUrl). This probe MUST come first:
  # while the maintenance flag is up, nginx answers 503 to /api/* -- including
  # this script's own healthcheck. r29 (2026-09-11) burned a window on exactly
  # that: the backend was already healthy, the flag was still up, the nginx
  # probe got 12 x 503, and the script exited -1 on a successful upgrade.
  [string]$BackendHealthUrl = '',

  # Fallback when the env file declares no PORT (matches
  # packages/core-backend/src/config.ts: parseInt(process.env.PORT || '8900')).
  [int]$BackendDefaultPort = 8900,

  [int]$HealthcheckAttempts = 12,

  [int]$HealthcheckDelaySec = 5,

  # The maintenance gate nginx tests for. While this file exists, nginx answers
  # 503 + Retry-After to /api/* and serves the static maintenance page on /, so
  # testers see the static maintenance page instead of ERR_CONNECTION_RESET during the pm2 restart
  # window. Empty = <RootDir>\output\maintenance.flag. It MUST NOT live under
  # any ReplaceDirs entry (see Assert-MaintenanceFlagOutsideReplaceDirs): those
  # directories are deleted and recopied wholesale mid-upgrade, which would drop
  # the gate at the worst possible moment and leave a flag file that the next
  # upgrade's replace step would silently resurrect or destroy.
  [string]$MaintenanceFlagPath = '',

  [ValidateSet('0', '1')]
  [string]$RunMigrations = '1',

  [ValidateSet('0', '1')]
  [string]$RestartService = '1',

  # The PM2_HOME every pm2 call of this script runs under. Empty = resolve
  # (Resolve-Pm2Home), first match wins:
  #   1. this parameter;
  #   2. PM2_HOME as already set in this process's environment when the
  #      script starts (docker/app.env is imported later and does not count);
  #   3. <user profile>\.pm2-runtime, but ONLY when that directory exists AND
  #      a scheduled task named -Pm2ScheduledTaskName exists on this host --
  #      the pm2-runtime hosting shape the demo host has run under since
  #      2026-09-21;
  #   4. nothing: PM2_HOME is left exactly as it was (the pre-existing
  #      behaviour on a host that is not pm2-runtime managed).
  # A value given here that is not an existing file-system directory is
  # refused before anything is touched: pm2 would silently start a fresh,
  # empty home there. A value that is not fully qualified (here or in
  # PM2_HOME: relative, root-relative '\x', or drive-relative 'C:x') is made
  # absolute against the location the script starts in, because step 6
  # changes the location and pm2 resolves such a PM2_HOME against its own
  # cwd. A PM2_HOME from the environment that is not a file-system path at
  # all (Env:\..., HKCU:\...) is refused the same way.
  [string]$Pm2Home = '',

  # The scheduled task that hosts the backend under pm2-runtime, looked up by
  # this exact name in ANY task folder; exactly one such task must exist,
  # and it is started by its own folder (TaskPath). Used twice: to
  # auto-detect the pm2 home (see -Pm2Home), and as the restart fallback --
  # when `pm2 restart` reports the app "not found" and this task exists, the
  # empty pm2 daemon that restart just started is killed, the task is started
  # instead, and the normal health polling decides the outcome. An empty
  # string disables both.
  [string]$Pm2ScheduledTaskName = 'MetaSheet-PM2',

  # Restart false-success gates (R67; see RESTART GATES in the header).
  # The backend's pm2 out log the post-restart gate reads. Empty = the most
  # recently written <RootDir>\output\logs\<Pm2AppName>.out.log or
  # <Pm2AppName>.out-<pm_id>.log (ecosystem.config.cjs out_file; pm2 inserts
  # the pm_id). Only its last -RestartLogTailMB MB are ever read: the live
  # out log has reached 1.4 GB.
  [string]$BackendOutLogPath = '',

  [ValidateRange(1, 256)]
  [int]$RestartLogTailMB = 8,

  # How long, after the backend answers directly, the out log may take to show
  # `Plugin loaded: plugin-integration-core` with a timestamp at or after T0.
  [ValidateRange(1, 3600)]
  [int]$PluginLoadTimeoutSec = 90,

  # How long the scheduled-task path waits for the pm2-runtime task to leave
  # the Running state before it starts it (a start on a Running task is a
  # no-op that would read as success).
  [ValidateRange(1, 3600)]
  [int]$ScheduledTaskIdleTimeoutSec = 60,

  # The F22 tripwire manifest. Every path here is asserted to exist, as a
  # FILE, on the live root immediately after the plugin/dist swap (step 5).
  # plugin-integration-core/lib/stock-preparation-preflight.cjs is the exact
  # file the live r7 upgrade lost to F22; app.manifest.json is the file that
  # declares the application to the platform and is equally load-bearing.
  [string[]]$MustExistManifest = @(
    'plugins/plugin-integration-core/lib/stock-preparation-preflight.cjs',
    'plugins/plugin-integration-core/app.manifest.json',
    'packages/core-backend/dist/src/db/migrate.js',
    'apps/web/dist/index.html'
  ),

  # Backed up (relative to RootDir) before anything is touched. A path that
  # does not exist on this host is skipped with a warning, not a failure --
  # not every on-prem host has a config/ directory. Must contain every
  # ReplaceDirs entry and plugins/ (Assert-ReplacedPathsBackedUp): the restore
  # block can only put back what was backed up. packages/core-backend/migrations
  # was missing here until R60 review (#6079) although ReplaceDirs replaces it,
  # so the restore block deleted the live migrations and then copied from a
  # backup that did not exist.
  [string[]]$BackupPaths = @(
    'docker',
    'config',
    'packages/core-backend/dist',
    'apps/web/dist',
    'packages/core-backend/migrations',
    'plugins'
  ),

  # Runtime paths under the extracted package that fully replace the same
  # path under RootDir (delete-then-copy; these never carry node_modules).
  [string[]]$ReplaceDirs = @(
    'packages/core-backend/dist',
    'apps/web/dist',
    'packages/core-backend/migrations'
  )
)

$ErrorActionPreference = 'Stop'

function Write-Info {
  param([string]$Message)
  Write-Host "[multitable-onprem-upgrade-inplace] $Message"
}

function Write-Err {
  param([string]$Message)
  Write-Host "[multitable-onprem-upgrade-inplace] ERROR: $Message" -ForegroundColor Red
}

# -- Step 1: package verification ------------------------------------------

function Get-FileSha256Hex {
  param([string]$Path)
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-PackageChecksum {
  <#
    Verifies $ArchivePath's SHA-256 against a sidecar file in the
    "<hex>  <filename>" sha256sum format (matches write_sha_file in
    multitable-onprem-package-build.sh). Throws on any failure to verify --
    there is no "proceed anyway" path. Returns the verified lowercase hex
    digest on success.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [string]$ShaSidecarPath = ''
  )

  if ([string]::IsNullOrWhiteSpace($ShaSidecarPath)) {
    $ShaSidecarPath = "$ArchivePath.sha256"
  }

  if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) {
    throw "PACKAGE_ARCHIVE_MISSING: $ArchivePath"
  }
  if (-not (Test-Path -LiteralPath $ShaSidecarPath -PathType Leaf)) {
    throw "PACKAGE_CHECKSUM_SIDECAR_MISSING: $ShaSidecarPath"
  }

  $sidecarLine = Get-Content -LiteralPath $ShaSidecarPath -TotalCount 1
  if ($sidecarLine -notmatch '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
    throw "PACKAGE_CHECKSUM_SIDECAR_MALFORMED: $ShaSidecarPath"
  }
  $expected = $Matches[1].ToLowerInvariant()
  $actual = Get-FileSha256Hex -Path $ArchivePath

  if ($actual -ne $expected) {
    throw "PACKAGE_CHECKSUM_MISMATCH: expected $expected but computed $actual for $ArchivePath. Refusing to upgrade with an unverified package."
  }

  return $actual
}

# -- Step 2: pm2 control ---------------------------------------------------

function Resolve-Pm2Command {
  param([string]$BaseDir)
  $localPm2 = Join-Path $BaseDir 'node_modules\.bin\pm2.cmd'
  if (Test-Path -LiteralPath $localPm2) {
    return $localPm2
  }
  return 'pm2'
}

function Get-UserProfileDirectory {
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    return $env:USERPROFILE
  }
  return $HOME
}

function Get-Pm2ScheduledTask {
  <#
    The ONE scheduled task on this host whose name is exactly $TaskName, in
    whatever task folder it lives, or $null. Every decision about the task
    (home auto-detection, the restart fallback, the restore block) and the
    Start-ScheduledTask that acts on it go through this one lookup, so the
    task that is started is the task that was detected:
    Get-ScheduledTask -TaskName searches EVERY folder and treats the name as
    a wildcard pattern, while Start-ScheduledTask -TaskName without -TaskPath
    looks only in the root folder '\' -- a task in a subfolder would pass the
    check and then fail to start. So the match is filtered to the exact name,
    must be unique (the same name in two folders cannot tell which one hosts
    pm2-runtime), and callers start it by its own TaskPath.

    Never throws: an empty name, a host without the ScheduledTasks module
    (pwsh on Linux), no such task, more than one, or a query that fails for
    any other reason all answer $null -- the callers treat "cannot tell" as
    "not pm2-runtime managed", which is the pre-existing behaviour.

    A query that fails (anything but "no such task") is tried 3 times, one
    second apart. If it still fails, the log says so (PM2_TASK_LOOKUP_FAILED)
    and $script:Pm2TaskLookupError holds the reason until the next lookup:
    Resolve-Pm2Home, which runs before anything is touched, stops on it.
  #>
  param([string]$TaskName)

  $script:Pm2TaskLookupError = $null
  if ([string]::IsNullOrWhiteSpace($TaskName)) {
    return $null
  }
  try {
    if (-not (Get-Command -Name 'Get-ScheduledTask' -ErrorAction SilentlyContinue)) {
      return $null
    }
  } catch {
    return $null
  }
  $found = @()
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      $found = @(Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Where-Object { $null -ne $_ -and $_.TaskName -eq $TaskName })
      break
    } catch {
      # "No such task" is an answer. Told by the error's id alone: its text is localized, and a failing
      # provider reports category ObjectNotFound too (HRESULT 0x80070002).
      if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') {
        return $null
      }
      if ($attempt -lt 3) {
        Start-Sleep -Seconds 1
        continue
      }
      $script:Pm2TaskLookupError = $_.Exception.Message
      Write-Info "PM2_TASK_LOOKUP_FAILED: could not query scheduled task '$TaskName' ($attempt attempts): $($_.Exception.Message)"
      return $null
    }
  }
  if ($found.Count -gt 1) {
    Write-Info ("scheduled task name '{0}' matches {1} tasks ({2}); none of them is treated as the pm2-runtime task." -f $TaskName, $found.Count, (($found | ForEach-Object { [string]$_.TaskPath + [string]$_.TaskName }) -join ', '))
    return $null
  }
  if ($found.Count -eq 0) {
    return $null
  }
  return $found[0]
}

function Get-ScheduledTaskPathOrRoot {
  # A task object's folder; the root folder '\' when it carries none.
  param($Task)
  if ($null -eq $Task -or [string]::IsNullOrEmpty([string]$Task.TaskPath)) {
    return '\'
  }
  return [string]$Task.TaskPath
}

function Test-ScheduledTaskPresent {
  <#
    True only when Get-Pm2ScheduledTask finds exactly one task named exactly
    $TaskName. Never throws.
  #>
  param([string]$TaskName)
  return ($null -ne (Get-Pm2ScheduledTask -TaskName $TaskName))
}

function ConvertTo-PsSingleQuotedLiteral {
  # 'value' with every single-quote character doubled, so a printed command
  # stays pasteable. PowerShell reads not only ' but also the typographic
  # U+2018, U+2019, U+201A and U+201B as single quotes (a path like
  # C:\Users\<name>'s can carry one), so the escaping is PowerShell's own.
  param([string]$Value)
  return "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Value) + "'"
}

function Resolve-Pm2Home {
  <#
    Picks the PM2_HOME every pm2 call of this run uses. First match wins:
    -Explicit (the -Pm2Home parameter), then -EnvValue (PM2_HOME as found in
    the environment at startup), then <UserProfileDir>\.pm2-runtime when that
    directory exists AND the $ScheduledTaskName task exists, else nothing.

    Returns [pscustomobject]@{ Home; Source; ScheduledTaskPresent }. Home ''
    means "leave PM2_HOME alone". ScheduledTaskPresent is $true/$false when
    the task was queried and $null when it was not (an explicit or env home
    wins without asking, and a host with no .pm2-runtime directory is never
    queried at all).

    Home is always a fully qualified file-system path (or ''). An -Explicit
    or -EnvValue that is not fully qualified -- relative ('x'), root-relative
    ('\x', rooted on whatever drive the cwd is on) or drive-relative ('C:x')
    -- is resolved here, the way PowerShell resolves it from the current
    location (the same location the -Explicit existence check uses). Main
    later runs `Set-Location $resolvedRoot`, a native child inherits that
    location as its cwd, and pm2 resolves such a PM2_HOME against its cwd:
    left unresolved, the step 2 stop and the step 7 restart could talk to
    two different directories (or, for '\x', two different drives).

    Throws PM2_HOME_UNDETERMINED when the .pm2-runtime directory exists but
    the scheduler could not be queried: a guess would send every pm2 call of
    the run to the wrong home.

    Throws PM2_HOME_NOT_FOUND when -Explicit names a directory that does not
    exist, or a container that is not a file-system directory (HKCU:\...,
    Env:\ -- both pass Test-Path -PathType Container), and when -EnvValue is
    not a file-system path at all (Env:\..., HKCU:\..., a drive this session
    does not have).
  #>
  param(
    [string]$Explicit = '',
    [string]$EnvValue = '',
    [string]$UserProfileDir = '',
    [string]$ScheduledTaskName = ''
  )

  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    $explicitHome = $Explicit.Trim()
    if (-not (Test-Path -LiteralPath $explicitHome -PathType Container)) {
      throw "PM2_HOME_NOT_FOUND: -Pm2Home '$explicitHome' is not an existing directory. pm2 would silently create a fresh, empty home there and find no app in it."
    }
    $resolvedExplicit = Resolve-Path -LiteralPath $explicitHome
    if ($resolvedExplicit.Provider.Name -ne 'FileSystem') {
      throw "PM2_HOME_NOT_FOUND: -Pm2Home '$explicitHome' is not a file-system directory (provider: $($resolvedExplicit.Provider.Name))."
    }
    return [pscustomobject]@{ Home = $resolvedExplicit.ProviderPath; Source = 'parameter -Pm2Home'; ScheduledTaskPresent = $null }
  }

  if (-not [string]::IsNullOrWhiteSpace($EnvValue)) {
    # Not required to exist (pm2 has always been free to create it); only made
    # fully qualified. [IO.Path]::IsPathRooted is not enough: it calls '\x'
    # and 'C:x' rooted, yet both still depend on the cwd's drive / the drive's
    # cwd, which step 6 changes.
    $envProvider = $null
    $envDrive = $null
    try {
      $envHome = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EnvValue, [ref]$envProvider, [ref]$envDrive)
    } catch {
      throw "PM2_HOME_NOT_FOUND: PM2_HOME '$EnvValue' from the environment cannot be resolved to a file-system path: $($_.Exception.Message)"
    }
    if ($null -eq $envProvider -or $envProvider.Name -ne 'FileSystem') {
      $providerName = if ($null -eq $envProvider) { 'unknown' } else { $envProvider.Name }
      throw "PM2_HOME_NOT_FOUND: PM2_HOME '$EnvValue' from the environment is not a file-system path (provider: $providerName)."
    }
    return [pscustomobject]@{ Home = $envHome; Source = 'environment PM2_HOME'; ScheduledTaskPresent = $null }
  }

  if ((-not [string]::IsNullOrWhiteSpace($UserProfileDir)) -and (-not [string]::IsNullOrWhiteSpace($ScheduledTaskName))) {
    $runtimeHome = Join-Path $UserProfileDir '.pm2-runtime'
    if (Test-Path -LiteralPath $runtimeHome -PathType Container) {
      if (Test-ScheduledTaskPresent -TaskName $ScheduledTaskName) {
        return [pscustomobject]@{
          Home                 = [System.IO.Path]::GetFullPath($runtimeHome)
          Source               = "pm2-runtime (.pm2-runtime + scheduled task '$ScheduledTaskName')"
          ScheduledTaskPresent = $true
        }
      }
      if ($script:Pm2TaskLookupError) {
        throw "PM2_HOME_UNDETERMINED: '$runtimeHome' exists, but whether scheduled task '$ScheduledTaskName' hosts pm2 could not be found out ($($script:Pm2TaskLookupError)). Nothing was changed. Run the upgrade again, or name the pm2 home with -Pm2Home."
      }
      return [pscustomobject]@{ Home = ''; Source = 'default (.pm2-runtime exists but no such scheduled task)'; ScheduledTaskPresent = $false }
    }
  }

  return [pscustomobject]@{ Home = ''; Source = 'default'; ScheduledTaskPresent = $null }
}

function Invoke-Pm2 {
  <#
    The ONLY place this script runs pm2. Sets PM2_HOME to $Pm2Home for the
    duration of the one call (and puts back whatever was there before, or
    removes it), so every pm2 call of a run sees the same home. An empty
    $Pm2Home leaves PM2_HOME untouched -- the pre-existing behaviour.

    Output (stdout AND stderr) is captured, echoed to the host line by line,
    and returned with the exit code: the restart fallback needs pm2's "not
    found" text, which pm2 prints on stderr. ErrorActionPreference is
    'Continue' for the call because Windows PowerShell 5.1 turns the first
    redirected native stderr line into a terminating NativeCommandError under
    this script's global 'Stop', which would lose both the exit code and the
    text. A pm2 command that cannot be run at all still throws, as before.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Pm2Command,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [string]$Pm2Home = ''
  )

  $applyHome = -not [string]::IsNullOrWhiteSpace($Pm2Home)
  $hadHome = Test-Path -LiteralPath 'Env:PM2_HOME'
  $previousHome = $env:PM2_HOME
  $ErrorActionPreference = 'Continue'
  try {
    if ($applyHome) {
      $env:PM2_HOME = $Pm2Home
    }
    $raw = & $Pm2Command @Arguments 2>&1
    $exitCode = $LASTEXITCODE
  } finally {
    if ($applyHome) {
      if ($hadHome) {
        $env:PM2_HOME = $previousHome
      } else {
        Remove-Item -LiteralPath 'Env:PM2_HOME' -ErrorAction SilentlyContinue
      }
    }
  }

  $lines = @()
  foreach ($item in $raw) {
    if ($null -ne $item) {
      $lines += [string]$item
    }
  }
  foreach ($line in $lines) {
    Write-Host $line
  }
  return [pscustomobject]@{ ExitCode = $exitCode; Output = ($lines -join "`n") }
}

function Test-Pm2UsesMachinePipe {
  <#
    $true where every pm2 daemon on the host listens on the one machine-wide
    pipe \\.\pipe\rpc.sock (Windows, pm2 paths.js), so Test-Pm2DaemonPipePresent
    answers "is ANY pm2 daemon running here". Elsewhere pm2's sockets are
    files inside PM2_HOME and that probe (always $false there) says nothing
    about a daemon. A function of its own so the tests can take the Windows
    branch on every OS.
  #>
  return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Stop-Pm2App {
  <#
    `pm2 stop <name>` under $Pm2Home. Step 2 calls it plainly; since R67
    round 1 its stop is pipe-gated on Windows as well (no pipe: no pm2 call,
    PM2_STOP_SKIPPED_NO_PIPE), and only -AfterFailure may kill.

    -AfterFailure is the mutation-window failure handler's call (R60 review,
    #6079). On Windows it first asks pm2's machine-wide pipe whether any pm2
    daemon is there:
      - no pipe ($false): no daemon, so the app is not running under pm2 and
        there is nothing to stop. No pm2 call at all: a pm2 CLI call that finds
        no daemon starts one, as a child of THIS session (#6071). In R59 that
        is what the handler's stop did after pm2-runtime had auto-exited; the
        daemon inherited the session's stdout and held the ssh session open
        until it was reset.
      - pipe present ($true) or not queryable ($null): stop, as before. With
        -KillDaemonAfterStop (Main passes it only on a pm2-runtime host, i.e.
        exactly one -Pm2ScheduledTaskName task) the stop is followed by
        `pm2 kill` and Wait-Pm2DaemonPipeClosed, so no daemon -- neither the
        one the step 7 "not found" restart may have left, nor one the stop
        itself may have started -- stays attached to the session. The wait's
        answer is only reported: the restore block must still print.
    Off Windows the pipe is not consulted and the stop runs as before. On a
    host that is not pm2-runtime managed the pipe decides only whether to
    stop; its daemon is never killed (its process list is what the restore
    block's `pm2 restart` needs).
  #>
  param(
    [string]$Pm2Command,
    [string]$Name,
    [string]$Pm2Home = '',
    [switch]$AfterFailure,
    [switch]$KillDaemonAfterStop
  )

  # R67 round 1 (#6412 review finding 2): step 2's stop is pipe-gated too. A
  # pm2 stop with no daemon on the pipe spawned a stray daemon that then HELD
  # the pipe, so step 7's pre-restart gate saw "pipe, app not listed" and every
  # re-run of a host whose backend was already down dead-ended at exit 20.
  $pipeDecides = Test-Pm2UsesMachinePipe
  if ($pipeDecides) {
    $pipePresent = Test-Pm2DaemonPipePresent
    if ($pipePresent -eq $false) {
      if ($AfterFailure) {
        Write-Info "PM2_STOP_SKIPPED_NO_DAEMON: no pm2 daemon listens on \\.\pipe\rpc.sock, so '$Name' is not running under pm2 and nothing is stopped. No pm2 command is run: one would start a pm2 daemon inside this upgrade session."
      } else {
        Write-Info "PM2_STOP_SKIPPED_NO_PIPE: no pm2 daemon listens on \\.\pipe\rpc.sock, so '$Name' is not running under pm2 and nothing is stopped. No pm2 command is run: one would start a stray pm2 daemon that then holds the pipe."
      }
      return
    }
    if ($null -eq $pipePresent) {
      Write-Info "pm2's pipe \\.\pipe\rpc.sock could not be queried; stopping '$Name' anyway."
    }
  }

  Write-Info "Stop pm2 app: $Name"
  $result = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('stop', $Name) -Pm2Home $Pm2Home
  if ($result.ExitCode -ne 0) {
    Write-Info "pm2 stop reported exit=$($result.ExitCode) for '$Name' (continuing: the app may not have been running yet)"
  }

  if ($AfterFailure -and $pipeDecides -and $KillDaemonAfterStop) {
    Write-Info 'pm2-runtime host: removing the pm2 daemon (pm2 kill) so none stays attached to this upgrade session, then waiting for its pipe to close.'
    $kill = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('kill') -Pm2Home $Pm2Home
    if ($kill.ExitCode -ne 0) {
      Write-Info "pm2 kill reported exit=$($kill.ExitCode) (the pipe check below says whether a daemon is still there)"
    }
    $pipeState = Wait-Pm2DaemonPipeClosed
    if ($pipeState -eq 'closed') {
      Write-Info 'pm2 daemon pipe closed.'
    } else {
      Write-Err "PM2_DAEMON_NOT_CONFIRMED_GONE: after 'pm2 kill' the pipe \\.\pipe\rpc.sock is '$pipeState'. A pm2 daemon may still be attached to this session; check [System.IO.Directory]::GetFiles('\\.\pipe\', 'rpc.sock') before ending the session."
    }
  }
}

function Test-Pm2ProcessNotFound {
  <#
    pm2's answer when the daemon it reaches does not know the app:
    "[PM2][ERROR] Process or Namespace <name> not found".
  #>
  param([string]$Output)
  return ($Output -match '(?i)\bnot found\b')
}

function Test-Pm2DaemonPipePresent {
  <#
    Windows only: $true while something listens on pm2's RPC pipe, $false
    when nothing does, $null when the pipe cannot be queried. pm2 (paths.js)
    uses the SAME pipe, \\.\pipe\rpc.sock, for every PM2_HOME on a Windows
    machine, so this sees any pm2 daemon on the host, including a
    pm2-runtime's in-process one. Querying the pipe namespace does not
    connect to anything. Always $false off Windows: pm2's sockets there are
    files inside PM2_HOME, and `pm2 kill` returns only after the daemon's
    SIGQUIT.

    It asks for that ONE name ($PipeName as GetFiles' search pattern) and
    never lists the whole namespace: Windows PowerShell 5.1 (.NET Framework)
    cannot list \\.\pipe\ at all while ANY pipe on the host has a name with a
    character that is illegal in a path ('<', '|', ...) -- GetFiles throws
    ArgumentException -- whereas a query for one name only ever returns that
    name. $null (so 'unknown', so no task start) is left for a query that
    fails anyway.
  #>
  param([string]$PipeName = 'rpc.sock')

  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return $false
  }
  try {
    $suffix = '\' + $PipeName
    foreach ($pipe in [System.IO.Directory]::GetFiles('\\.\pipe\', $PipeName)) {
      if ($pipe.EndsWith($suffix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
      }
    }
    return $false
  } catch {
    return $null
  }
}

function Wait-Pm2DaemonPipeClosed {
  <#
    Polls Test-Pm2DaemonPipePresent for up to $TimeoutSec seconds. Returns
    'closed' (nothing listens), 'still-open' (something still listened when
    the time ran out), or 'unknown' (the pipe could not be queried).
  #>
  param(
    [int]$TimeoutSec = 15,
    [string]$PipeName = 'rpc.sock'
  )

  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ($true) {
    $present = Test-Pm2DaemonPipePresent -PipeName $PipeName
    if ($null -eq $present) {
      return 'unknown'
    }
    if (-not $present) {
      return 'closed'
    }
    if ((Get-Date) -ge $deadline) {
      return 'still-open'
    }
    Start-Sleep -Milliseconds 250
  }
}

function Restart-Pm2AppOrScheduledTask {
  <#
    `pm2 restart <name> --update-env` under $Pm2Home. Returns 'pm2-restart'
    when that succeeds.

    R59 fallback: when the restart fails AND pm2 says the app is "not found"
    AND the $ScheduledTaskName task exists, runs `pm2 kill`, waits until no
    pm2 daemon holds the pipe, starts that task (the pm2-runtime host's own
    launcher) and returns 'scheduled-task'. Whether the backend really came
    back is NOT decided here: the caller's health polling decides, exactly as
    after a successful restart.

    Why the kill (verified with real pm2 7.0.4 on Windows PowerShell 5.1): a
    pm2 CLI call that finds no daemon starts one, as a child of THIS session,
    so the "not found" restart has just left an empty daemon on the
    machine-wide pipe. A pm2-runtime that finds a daemon there does not host
    the app itself: it attaches as a client and the daemon hosts it. Without
    the kill the backend would pass the health polling and then be tied to
    the upgrade session: whenever that session's process tree is torn down
    (reproduced with a kill-on-close job object), the backend goes with it
    while the task still shows Running. With the kill the task's pm2-runtime
    starts in no-daemon mode and hosts the app itself. `pm2 kill` stops
    whichever daemon holds the pipe, with every app in it; on a pm2-runtime
    host whose restart answers "not found", that daemon does not hold the
    backend.

    The task is started only on positive evidence that no daemon is left,
    and the pipe is the only evidence:
      - pipe 'closed'                          -> start the task;
      - pipe 'unknown' (pipe not queryable)    -> PM2_DAEMON_STATE_UNKNOWN;
      - pipe 'still-open', or anything else    -> PM2_DAEMON_STILL_RUNNING.
    `pm2 kill`'s exit code is logged and never consulted: on Windows it is 0
    whether or not the daemon exited (pm2 7.0.4 / 5.4.3 CLI.js `kill` exits
    SUCCESS_EXIT from killDaemon's callback, which Client.js calls after a
    fixed 3000 ms timer even when the daemon is still there).
    The task is the one Get-Pm2ScheduledTask found, started by its own
    TaskPath (a task in a subfolder cannot be started by name alone).

    Throws PM2_RESTART_FAILED on any other restart failure, or on "not found"
    with no such task (the pre-existing outcome), PM2_DAEMON_STILL_RUNNING /
    PM2_DAEMON_STATE_UNKNOWN as above (starting the task then could recreate
    exactly the session-bound backend above), and
    PM2_SCHEDULED_TASK_START_FAILED when the task cannot be started. Every
    one of them reaches the caller's mutation-window handler, which prints
    the restore block.

    Since R67 the task is started through Start-Pm2ScheduledTaskWhenIdle
    (only once it has left Running). On Windows, Main no longer calls this
    function directly: Start-BackendWithRestartGates does, off Windows only.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Pm2Command,
    [Parameter(Mandatory = $true)][string]$Name,
    [string]$Pm2Home = '',
    [string]$ScheduledTaskName = '',
    [int]$TaskIdleTimeoutSec = 60
  )

  $restart = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('restart', $Name, '--update-env') -Pm2Home $Pm2Home
  if ($restart.ExitCode -eq 0) {
    return 'pm2-restart'
  }
  if (-not (Test-Pm2ProcessNotFound -Output $restart.Output)) {
    throw "PM2_RESTART_FAILED: exit=$($restart.ExitCode)"
  }
  if ([string]::IsNullOrWhiteSpace($ScheduledTaskName)) {
    throw "PM2_RESTART_FAILED: exit=$($restart.ExitCode) (pm2 reports '$Name' not found; the scheduled-task fallback is disabled)"
  }
  $task = Get-Pm2ScheduledTask -TaskName $ScheduledTaskName
  if ($null -eq $task) {
    throw "PM2_RESTART_FAILED: exit=$($restart.ExitCode) (pm2 reports '$Name' not found and there is no single scheduled task '$ScheduledTaskName' to fall back to)"
  }
  $taskPath = Get-ScheduledTaskPathOrRoot -Task $task

  Write-Info "PM2_RESTART_NOT_FOUND_FALLBACK: pm2 reports '$Name' not found; scheduled task '$taskPath$($task.TaskName)' exists, so this is a pm2-runtime host whose runtime exited after the stop. Starting the task instead."
  Write-Info "Removing the empty pm2 daemon the restart above started in this session, so the task's pm2-runtime hosts the backend itself (pm2 kill)."
  $kill = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('kill') -Pm2Home $Pm2Home
  if ($kill.ExitCode -ne 0) {
    Write-Info "pm2 kill reported exit=$($kill.ExitCode) (the pipe check below decides whether a daemon is still there)"
  }
  $pipeState = Wait-Pm2DaemonPipeClosed
  if ($pipeState -eq 'unknown') {
    throw "PM2_DAEMON_STATE_UNKNOWN: pm2's pipe \\.\pipe\rpc.sock could not be queried after 'pm2 kill', so nothing shows the session's pm2 daemon is gone (pm2 kill's exit code does not: on Windows it is 0 whether or not the daemon exited). '$ScheduledTaskName' was NOT started."
  } elseif ($pipeState -ne 'closed') {
    throw "PM2_DAEMON_STILL_RUNNING: a pm2 daemon still listens on \\.\pipe\rpc.sock after 'pm2 kill' (pipe state: $pipeState); starting '$ScheduledTaskName' now would make its pm2-runtime attach to that daemon instead of hosting '$Name' itself. The task was NOT started."
  }
  Start-Pm2ScheduledTaskWhenIdle -Task $task -IdleTimeoutSec $TaskIdleTimeoutSec
  Write-Info "Scheduled task '$ScheduledTaskName' started; the health polling below decides whether the backend came back."
  return 'scheduled-task'
}

# -- Step 7: restart false-success gates (R67) -------------------------------

# Set by Register-RestartGateFailure when one of the R67 gates stops the run;
# Main then keeps the maintenance flag and exits with its code (20-23).
$script:RestartGateFailure = $null

function Register-RestartGateFailure {
  <#
    Records that an R67 restart gate stopped the run (the first one wins) and
    returns the message to throw, "<Code>: <Detail>". Main reads the record:
    the maintenance flag is KEPT and the run exits with $ExitCode instead of 1.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Code,
    [Parameter(Mandatory = $true)][int]$ExitCode,
    [Parameter(Mandatory = $true)][string]$Detail
  )
  $message = '{0}: {1}' -f $Code, $Detail
  if ($null -eq $script:RestartGateFailure) {
    $script:RestartGateFailure = [pscustomobject]@{ Code = $Code; ExitCode = $ExitCode; Message = $message }
  }
  return $message
}

function Get-Pm2AppStatusFromList {
  <#
    The status `pm2 list` shows for $Name ('online', 'stopped', 'errored', ...),
    '' when no line carries $Name as a whole token with a status word on it.
    Reads words, never the table's box characters: Windows PowerShell 5.1
    decodes pm2's UTF-8 box drawing in the console code page (936 on the demo
    host), so splitting on them is unreliable. ANSI colour codes are removed.
  #>
  param([string]$ListOutput = '', [Parameter(Mandatory = $true)][string]$Name)

  $esc = [string][char]27
  $plain = $ListOutput -replace ([regex]::Escape($esc) + '\[[0-9;]*[A-Za-z]'), ''
  $namePattern = '(?<![\w.-])' + [regex]::Escape($Name) + '(?![\w.-])'
  foreach ($line in ($plain -split "`r?`n")) {
    if ($line -notmatch $namePattern) { continue }
    if ($line -match '(?i)(?<![\w-])(online|stopped|stopping|launching|errored|one-launch-status|waiting restart)(?![\w-])') {
      return $Matches[1].ToLowerInvariant()
    }
  }
  return ''
}

function Find-StrayPm2Daemon {
  <#
    Windows: the pids of node processes whose command line ends in
    pm2\lib\Daemon.js and that started at or after $Since. pm2-runtime never
    runs Daemon.js, so such a process was spawned by a pm2 CLI call that found
    no daemon (runbook-backend-log-rotation-20261012.md section 3 item 8).
    Read-only: it never stops anything. Empty off Windows, and when the
    process table cannot be read.
  #>
  param([Parameter(Mandatory = $true)][datetime]$Since)

  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return @()
  }
  try {
    return @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object {
        ([string]$_.CommandLine -match '[\\/]pm2[\\/]lib[\\/]Daemon\.js"?\s*$') -and ($null -ne $_.CreationDate) -and ($_.CreationDate -ge $Since)
      } | ForEach-Object { [int]$_.ProcessId })
  } catch {
    return @()
  }
}

function Format-StrayDaemonReport {
  # One values-free sentence about the daemon a pm2 call spawned. Never kills.
  param([int[]]$Pids = @())
  if ($Pids.Count -gt 0) {
    return ('Stray pm2 daemon pid(s): {0}. It was NOT killed: remove it by pid (Stop-Process -Id <pid>) as runbook-backend-log-rotation-20261012.md section 3 item 8 says, never with pm2 kill, and before the next MetaSheet-PM2 start.' -f ($Pids -join ', '))
  }
  return 'No node process running pm2\lib\Daemon.js that started after T0 was found; look for one by command line (runbook-backend-log-rotation-20261012.md section 3 item 8) before the next MetaSheet-PM2 start. Never pm2 kill.'
}

function Start-Pm2ScheduledTaskWhenIdle {
  <#
    Starts $Task (an object Get-Pm2ScheduledTask returned) by its own folder,
    but only once it has left the Running state (judge B2, #6079 G1): a
    Start-ScheduledTask on a task that is still Running starts nothing and
    returns success, so the health polling would then judge whatever is still
    running. The state is re-read by name every $PollMilliseconds.
    Throws PM2_SCHEDULED_TASK_STILL_RUNNING (an R67 gate: exit 23, flag kept)
    when it is still Running after $IdleTimeoutSec (or its state could not be
    read again by then), and
    PM2_SCHEDULED_TASK_START_FAILED (as before) when the scheduler refuses.
  #>
  param(
    [Parameter(Mandatory = $true)]$Task,
    [int]$IdleTimeoutSec = 60,
    [int]$PollMilliseconds = 1000
  )

  $taskName = [string]$Task.TaskName
  $taskPath = Get-ScheduledTaskPathOrRoot -Task $Task
  $state = [string]$Task.State
  if ($state -eq 'Running') {
    Write-Info "scheduled task '$taskPath$taskName' is still Running; waiting up to ${IdleTimeoutSec}s for it to leave Running before starting it."
    $deadline = (Get-Date).AddSeconds($IdleTimeoutSec)
    while ($state -eq 'Running') {
      if ((Get-Date) -ge $deadline) {
        $unread = if ($script:Pm2TaskLookupError) { " (as last read; the last query failed: $($script:Pm2TaskLookupError))" } else { '' }
        throw (Register-RestartGateFailure -Code 'PM2_SCHEDULED_TASK_STILL_RUNNING' -ExitCode 23 -Detail "scheduled task '$taskPath$taskName' is still Running after ${IdleTimeoutSec}s${unread}; a start now would start nothing and read as success. The task was NOT started.")
      }
      Start-Sleep -Milliseconds $PollMilliseconds
      $current = Get-Pm2ScheduledTask -TaskName $taskName
      if ($script:Pm2TaskLookupError) {
        # Not known to have left Running: keep waiting, up to the deadline.
        continue
      }
      $state = if ($null -eq $current) { '' } else { [string]$current.State }
    }
    Write-Info "scheduled task '$taskPath$taskName' left Running (state: $(if ($state) { $state } else { 'unknown' }))."
  }
  try {
    Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop
  } catch {
    throw "PM2_SCHEDULED_TASK_START_FAILED: could not start scheduled task '$taskPath${taskName}': $($_.Exception.Message)"
  }
}

function Start-BackendWithRestartGates {
  <#
    How step 7 (and Start-BackendAfterUnappliedUpgrade) starts the backend.
    Returns 'pm2-restart' or 'scheduled-task'; whether it really came back is
    decided afterwards (backend-direct health, then Wait-PluginLoadedSince).

    Off Windows pm2's sockets are files, pm2's pipe says nothing, and this is
    exactly Restart-Pm2AppOrScheduledTask (the pre-R67 restart and its R59
    fallback). On Windows (one machine-wide pipe, \\.\pipe\rpc.sock):
      a0. PORT: nothing may listen on $BackendPort yet (Assert-BackendPortFree,
         PM2_PRE_RESTART_PORT_BUSY, exit 20) -- before either path.
      a. PRE-RESTART: no pipe -> no pm2 command at all (a pm2 call that finds
         no daemon spawns a stray one that later hosts the backend): the
         $ScheduledTaskName task is started once it has left Running, or,
         with no single such task, PM2_PRE_RESTART_NO_DAEMON. A pipe that
         cannot be queried -> PM2_PRE_RESTART_PIPE_UNKNOWN. A pipe -> `pm2
         list` must show $Name online or stopped (the step 2 stop leaves it
         stopped); otherwise PM2_PRE_RESTART_APP_NOT_READY, and a list that
         printed "Spawning PM2 daemon" -> PM2_PRE_RESTART_SPAWNED_DAEMON.
      b. RESTART RESULT: `pm2 restart $Name --update-env` must exit 0 and print
         neither "not found" nor "Spawning PM2 daemon"; otherwise
         PM2_RESTART_RESULT_FAILED, naming the pid of any Daemon.js started
         since $Since. Nothing is ever killed here.
    Every gate code above is registered (Register-RestartGateFailure): exit
    20 for a, 21 for b, 23 for the task wait; the maintenance flag is kept.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Pm2Command,
    [Parameter(Mandatory = $true)][string]$Name,
    [string]$Pm2Home = '',
    [string]$ScheduledTaskName = '',
    [Parameter(Mandatory = $true)][datetime]$Since,
    [int]$TaskIdleTimeoutSec = 60,
    # The backend-direct URL's port (Get-UrlPort); 0 = cannot be checked.
    [int]$BackendPort = 0
  )

  if (-not (Test-Pm2UsesMachinePipe)) {
    return (Restart-Pm2AppOrScheduledTask -Pm2Command $Pm2Command -Name $Name -Pm2Home $Pm2Home -ScheduledTaskName $ScheduledTaskName -TaskIdleTimeoutSec $TaskIdleTimeoutSec)
  }

  # a0. PRE-RESTART, both paths: nothing may already listen on the backend
  # port (#6412 review finding 1). Before any pm2 command or task start.
  Assert-BackendPortFree -Port $BackendPort -Name $Name

  $pipePresent = Test-Pm2DaemonPipePresent
  if ($null -eq $pipePresent) {
    throw (Register-RestartGateFailure -Code 'PM2_PRE_RESTART_PIPE_UNKNOWN' -ExitCode 20 -Detail "pm2's pipe \\.\pipe\rpc.sock could not be queried, so nothing shows a pm2 daemon is there. No pm2 command was run (one that finds no daemon spawns a stray one) and '$Name' was NOT restarted.")
  }
  if (-not $pipePresent) {
    $task = Get-Pm2ScheduledTask -TaskName $ScheduledTaskName
    if ($null -eq $task) {
      throw (Register-RestartGateFailure -Code 'PM2_PRE_RESTART_NO_DAEMON' -ExitCode 20 -Detail "no pm2 daemon listens on \\.\pipe\rpc.sock and there is no single scheduled task '$ScheduledTaskName' to start. No pm2 command was run (it would spawn a stray daemon) and '$Name' was NOT restarted.")
    }
    $taskPath = Get-ScheduledTaskPathOrRoot -Task $task
    Write-Info "PM2_PRE_RESTART_TASK_PATH: no pm2 daemon listens on \\.\pipe\rpc.sock (pm2-runtime exited after the stop), so no pm2 command is run; starting scheduled task '$taskPath$($task.TaskName)' instead."
    Start-Pm2ScheduledTaskWhenIdle -Task $task -IdleTimeoutSec $TaskIdleTimeoutSec
    Write-Info "Scheduled task '$($task.TaskName)' started; the health polling below decides whether the backend came back."
    return 'scheduled-task'
  }

  $list = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('list') -Pm2Home $Pm2Home
  if ($list.Output -match 'Spawning PM2 daemon') {
    throw (Register-RestartGateFailure -Code 'PM2_PRE_RESTART_SPAWNED_DAEMON' -ExitCode 20 -Detail ("pm2 list printed 'Spawning PM2 daemon': the daemon on \\.\pipe\rpc.sock went away before pm2 reached it. '$Name' was NOT restarted. " + (Format-StrayDaemonReport -Pids (Find-StrayPm2Daemon -Since $Since))))
  }
  $status = Get-Pm2AppStatusFromList -ListOutput $list.Output -Name $Name
  if (($list.ExitCode -ne 0) -or (($status -ne 'online') -and ($status -ne 'stopped'))) {
    $shown = if ($status) { $status } else { 'not listed' }
    throw (Register-RestartGateFailure -Code 'PM2_PRE_RESTART_APP_NOT_READY' -ExitCode 20 -Detail "pm2 list (exit=$($list.ExitCode)) shows '$Name' as $shown, not online or stopped: the daemon on \\.\pipe\rpc.sock does not hold it (a stray daemon, or another pm2 home). '$Name' was NOT restarted and pm2 kill was NOT run.")
  }
  Write-Info "Pre-restart gate: pm2's pipe is there and pm2 list shows '$Name' $status."

  $restart = Invoke-Pm2 -Pm2Command $Pm2Command -Arguments @('restart', $Name, '--update-env') -Pm2Home $Pm2Home
  $problems = @()
  if ($restart.ExitCode -ne 0) {
    $problems += "exit=$($restart.ExitCode)"
  }
  if (Test-Pm2ProcessNotFound -Output $restart.Output) {
    $problems += "pm2 reports '$Name' not found"
  }
  $spawned = ($restart.Output -match 'Spawning PM2 daemon')
  if ($spawned) {
    $problems += "pm2 printed 'Spawning PM2 daemon' (it found no daemon and started one)"
  }
  if ($problems.Count -gt 0) {
    $detail = "pm2 restart $Name --update-env did not restart it: " + ($problems -join '; ') + '.'
    if ($spawned) {
      $detail += ' ' + (Format-StrayDaemonReport -Pids (Find-StrayPm2Daemon -Since $Since))
    }
    throw (Register-RestartGateFailure -Code 'PM2_RESTART_RESULT_FAILED' -ExitCode 21 -Detail $detail)
  }
  Write-Info "Restart result gate: pm2 restart $Name --update-env exited 0, no 'not found', no daemon spawned."
  return 'pm2-restart'
}

function Get-PortListener {
  <#
    Windows: who listens on TCP $Port (Get-NetTCPConnection -State Listen).
    Returns [pscustomobject]@{ State; Processes; Reason }: State 'free'
    (nothing listens), 'busy' (Processes lists each distinct owning process:
    Pid, CreationDate (or $null), CommandLine, ParentPid, ParentCommandLine)
    or 'unknown' (off Windows, no port, no Get-NetTCPConnection, or a query
    that failed for another reason than "no such connection"). Read-only:
    it never stops anything. Never throws.
  #>
  param([int]$Port)

  $unknown = { param([string]$Why) [pscustomobject]@{ State = 'unknown'; Processes = @(); Reason = $Why } }
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return (& $unknown 'not Windows')
  }
  if ($Port -le 0) {
    return (& $unknown 'no backend port')
  }
  if (-not (Get-Command -Name 'Get-NetTCPConnection' -ErrorAction SilentlyContinue)) {
    return (& $unknown 'Get-NetTCPConnection is not available')
  }
  $queryErrors = $null
  try {
    $connections = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue -ErrorVariable queryErrors)
  } catch {
    return (& $unknown ("Get-NetTCPConnection failed: {0}" -f $_.Exception.Message))
  }
  if ($connections.Count -eq 0) {
    # "No MSFT_NetTCPConnection objects found" is ObjectNotFound: nothing listens.
    $realErrors = @($queryErrors | Where-Object { $null -ne $_ -and [string]$_.CategoryInfo.Category -ne 'ObjectNotFound' })
    if ($realErrors.Count -gt 0) {
      return (& $unknown ("Get-NetTCPConnection failed: {0}" -f $realErrors[0].Exception.Message))
    }
    return [pscustomobject]@{ State = 'free'; Processes = @(); Reason = '' }
  }
  $processes = @()
  foreach ($owningPid in @($connections | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique)) {
    $info = [pscustomobject]@{ Pid = $owningPid; CreationDate = $null; CommandLine = ''; ParentPid = 0; ParentCommandLine = '' }
    try {
      $proc = @(Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId={0}' -f $owningPid) -ErrorAction Stop)
      if ($proc.Count -gt 0) {
        $info.CreationDate = $proc[0].CreationDate
        $info.CommandLine = [string]$proc[0].CommandLine
        $info.ParentPid = [int]$proc[0].ParentProcessId
        $parent = @(Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId={0}' -f $info.ParentPid) -ErrorAction Stop)
        if ($parent.Count -gt 0) {
          $info.ParentCommandLine = [string]$parent[0].CommandLine
        }
      }
    } catch {
      # The pid is still reported; its age and command line stay unknown.
    }
    $processes += $info
  }
  return [pscustomobject]@{ State = 'busy'; Processes = $processes; Reason = '' }
}

function Format-PortListenerProcess {
  # One values-free description of a listening process: pid, start time,
  # command line (paths only, cut at 160 characters).
  param($Process)
  $created = if ($null -eq $Process.CreationDate) { 'start time unknown' } else { 'started ' + ([datetime]$Process.CreationDate).ToString('yyyy-MM-ddTHH:mm:ss') }
  $command = [string]$Process.CommandLine
  if ([string]::IsNullOrWhiteSpace($command)) { $command = 'command line unknown' }
  if ($command.Length -gt 160) { $command = $command.Substring(0, 160) + '...' }
  return ('pid {0} ({1}; {2})' -f $Process.Pid, $created, $command)
}

function Get-UrlPort {
  # The TCP port of $Url, 0 when it has none or does not parse.
  param([string]$Url = '')
  try { return ([uri]$Url).Port } catch { return 0 }
}

function Assert-BackendPortFree {
  <#
    PRE-RESTART (Windows, #6412 review finding 1): nothing may listen on the
    backend port before the backend is started. An orphaned backend (its pm2
    daemon removed by pid, or a hand-started node) keeps answering /health
    while the new process loads its plugins, logs "Plugin loaded" after T0,
    dies on EADDRINUSE and autorestart-loops -- every later gate would pass on
    the OLD process. Throws PM2_PRE_RESTART_PORT_BUSY (exit 20, flag kept),
    naming each listener's pid, start time and command line; nothing is
    stopped. A port that cannot be checked is reported
    (PM2_PRE_RESTART_PORT_UNCONFIRMED) and the start goes on: the
    post-health listener-age gate still applies.
  #>
  param([int]$Port, [string]$Name = 'metasheet-backend')

  $listener = Get-PortListener -Port $Port
  switch ($listener.State) {
    'free' {
      Write-Info "Pre-restart gate: nothing listens on the backend port (127.0.0.1:$Port)."
    }
    'busy' {
      $who = (@($listener.Processes | ForEach-Object { Format-PortListenerProcess -Process $_ }) -join '; ')
      throw (Register-RestartGateFailure -Code 'PM2_PRE_RESTART_PORT_BUSY' -ExitCode 20 -Detail "something already listens on the backend port (127.0.0.1:$Port) before '$Name' is started: $who. A new backend would die on EADDRINUSE while the old process answers every health probe. Nothing was started and nothing was stopped; find out what that process is before removing it (by pid, never pm2 kill).")
    }
    default {
      Write-Info "PM2_PRE_RESTART_PORT_UNCONFIRMED: could not check the backend port (127.0.0.1:$Port): $($listener.Reason). Continuing; the listener-age gate after the health check still applies."
    }
  }
}

function Assert-BackendListenerStartedSince {
  <#
    POST-RESTART (Windows, #6412 review finding 1), both start paths: the
    process listening on the backend port must have started at or after T0
    -- a listener older than T0 is a backend this run did not start, and its
    health answer proves nothing about the new one. Throws
    PM2_BACKEND_LISTENER_PREDATES_T0 (exit 23, flag kept). A listener whose
    age cannot be read (or a port that cannot be checked) is reported
    (PM2_LISTENER_AGE_UNCONFIRMED) and the run goes on.
  #>
  param([Parameter(Mandatory = $true)][string]$BackendHealthUrl, [Parameter(Mandatory = $true)][datetime]$Since)

  $port = Get-UrlPort -Url $BackendHealthUrl
  $listener = Get-PortListener -Port $port
  if ($listener.State -ne 'busy') {
    $why = if ($listener.State -eq 'free') { 'nothing listens on it by the time it was checked' } else { $listener.Reason }
    Write-Info "PM2_LISTENER_AGE_UNCONFIRMED: could not tell when the process behind $BackendHealthUrl started ($why)."
    return
  }
  $older = @($listener.Processes | Where-Object { $null -ne $_.CreationDate -and ([datetime]$_.CreationDate) -lt $Since })
  if ($older.Count -gt 0) {
    $who = (@($older | ForEach-Object { Format-PortListenerProcess -Process $_ }) -join '; ')
    throw (Register-RestartGateFailure -Code 'PM2_BACKEND_LISTENER_PREDATES_T0' -ExitCode 23 -Detail ("the backend answers, but the process listening on 127.0.0.1:{0} started before T0 {1}: {2}. That is not the backend this run started. Nothing was stopped; remove it by pid (never pm2 kill) once you know what it is." -f $port, $Since.ToString('yyyy-MM-ddTHH:mm:ss'), $who))
  }
  $unaged = @($listener.Processes | Where-Object { $null -eq $_.CreationDate })
  if ($unaged.Count -gt 0) {
    Write-Info ("PM2_LISTENER_AGE_UNCONFIRMED: the start time of {0} behind {1} could not be read." -f ((@($unaged | ForEach-Object { 'pid ' + $_.Pid }) -join ', ')), $BackendHealthUrl)
    return
  }
  Write-Info "Listener-age gate: the process behind $BackendHealthUrl started at or after T0."
}

function Get-BackendHostParent {
  <#
    Windows: who hosts the process listening on $Port, by its parent process:
    'pm2-runtime' (the parent's command line names pm2-runtime -- the
    no-daemon hosting the scheduled task gives), 'stray-daemon' (the parent
    runs pm2\lib\Daemon.js: the backend lives in a daemon some pm2 CLI call
    spawned), or 'unknown'. Returns [pscustomobject]@{ Kind; ParentPid }.
    Read-only, never throws; 'unknown' off Windows.
  #>
  param([int]$Port)

  $unknown = [pscustomobject]@{ Kind = 'unknown'; ParentPid = 0 }
  $listener = Get-PortListener -Port $Port
  if ($listener.State -ne 'busy' -or @($listener.Processes).Count -eq 0) {
    return $unknown
  }
  $owner = @($listener.Processes)[0]
  if ($owner.ParentPid -le 0) {
    return $unknown
  }
  $parentCommand = [string]$owner.ParentCommandLine
  if ($parentCommand -match '[\\/]pm2[\\/]lib[\\/]Daemon\.js"?\s*$') {
    return [pscustomobject]@{ Kind = 'stray-daemon'; ParentPid = [int]$owner.ParentPid }
  }
  if ($parentCommand -match '(?i)pm2-runtime') {
    return [pscustomobject]@{ Kind = 'pm2-runtime'; ParentPid = [int]$owner.ParentPid }
  }
  return [pscustomobject]@{ Kind = 'unknown'; ParentPid = [int]$owner.ParentPid }
}

function Assert-BackendNotUnderStrayDaemon {
  <#
    After a scheduled-task start and a backend-direct answer: the process
    serving $BackendHealthUrl's port must not be a child of a pm2 Daemon.js
    (handoff-r59-two-machine-20260924.md section 3 step 5). Such a backend
    passes every health probe and still dies with the session that spawned
    the daemon. Throws PM2_BACKEND_UNDER_STRAY_DAEMON (exit 23, flag kept);
    a parent that cannot be identified is reported, never failed.
  #>
  param([Parameter(Mandatory = $true)][string]$BackendHealthUrl)

  $port = 0
  try { $port = ([uri]$BackendHealthUrl).Port } catch { $port = 0 }
  $hostParent = Get-BackendHostParent -Port $port
  switch ($hostParent.Kind) {
    'pm2-runtime' {
      Write-Info 'Backend host check: the process serving the backend is a child of pm2-runtime, not of a pm2 Daemon.js.'
    }
    'stray-daemon' {
      throw (Register-RestartGateFailure -Code 'PM2_BACKEND_UNDER_STRAY_DAEMON' -ExitCode 23 -Detail ("the backend answers, but the process serving it is a child of a pm2 Daemon.js (pid {0}), not of pm2-runtime: it lives only as long as that daemon. Do NOT pm2 kill and do NOT Stop-Process that pid (the backend runs under it); report it (runbook-backend-log-rotation-20261012.md section 3 item 8)." -f $hostParent.ParentPid))
    }
    default {
      Write-Info "PM2_TASK_PARENT_UNCONFIRMED: could not tell which process hosts the backend behind $BackendHealthUrl; check by hand that its parent is pm2-runtime, not pm2\lib\Daemon.js (handoff-r59-two-machine-20260924.md section 3 step 5)."
    }
  }
}

function Read-FileTail {
  <#
    The last $MaxBytes bytes of $Path, decoded as UTF-8 -- never more. The
    backend out log has reached 1.4 GB on the demo host, and reading it whole
    ran the session out of memory. When the read starts mid-file, the partial
    first line is dropped. Opened with FileShare ReadWrite|Delete so pm2 keeps
    writing (and rotation keeps renaming) while it is read.
    Returns [pscustomobject]@{ Text; BytesRead; Length }.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][long]$MaxBytes
  )

  $share = [System.IO.FileShare]([int][System.IO.FileShare]::ReadWrite -bor [int][System.IO.FileShare]::Delete)
  $stream = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
  try {
    $length = [long]$stream.Length
    $start = [long][Math]::Max([long]0, $length - $MaxBytes)
    [void]$stream.Seek($start, [System.IO.SeekOrigin]::Begin)
    $count = [int]($length - $start)
    $buffer = New-Object byte[] $count
    $read = 0
    while ($read -lt $count) {
      $n = $stream.Read($buffer, $read, $count - $read)
      if ($n -le 0) { break }
      $read += $n
    }
  } finally {
    $stream.Dispose()
  }
  $text = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $read)
  if ($start -gt 0) {
    $newline = $text.IndexOf("`n")
    $text = if ($newline -ge 0) { $text.Substring($newline + 1) } else { '' }
  }
  return [pscustomobject]@{ Text = $text; BytesRead = [long]$read; Length = $length }
}

function Resolve-BackendOutLogPath {
  <#
    -BackendOutLogPath when given; otherwise the most recently written
    <RootDir>\output\logs\<AppName>.out.log / <AppName>.out-<pm_id>.log
    (ecosystem.config.cjs out_file, pm2 inserts the pm_id); '' when none.
  #>
  param(
    [string]$Candidate = '',
    [Parameter(Mandatory = $true)][string]$RootDir,
    [Parameter(Mandatory = $true)][string]$AppName
  )

  if (-not [string]::IsNullOrWhiteSpace($Candidate)) {
    return $Candidate
  }
  $logsDir = Join-RootRelativePath -RootDir $RootDir -Relative 'output/logs'
  if (-not (Test-Path -LiteralPath $logsDir -PathType Container)) {
    return ''
  }
  $pattern = '^' + [regex]::Escape($AppName) + '\.out(-\d+)?\.log$'
  $newest = Get-ChildItem -LiteralPath $logsDir -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match $pattern } |
    Sort-Object -Property LastWriteTimeUtc -Descending |
    Select-Object -First 1
  if ($null -eq $newest) {
    return ''
  }
  return $newest.FullName
}

function Find-PluginLoadedLineSince {
  <#
    The pm2 timestamp ('yyyy-MM-ddTHH:mm:ss', ecosystem `time: true`, the pm2
    daemon's local time, whole seconds) of the last
    `Plugin loaded: <PluginName>` line in $Text stamped at or after $Since
    (truncated to the second); '' when there is none. A line without such a
    prefix inherits the last stamp before it (pm2 stamps per chunk); one with
    no stamped line before it never counts.
  #>
  param(
    [string]$Text = '',
    [Parameter(Mandatory = $true)][datetime]$Since,
    [string]$PluginName = 'plugin-integration-core'
  )

  $floor = New-Object DateTime ($Since.Year, $Since.Month, $Since.Day, $Since.Hour, $Since.Minute, $Since.Second)
  $pattern = '^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?: .*Plugin loaded: ' + [regex]::Escape($PluginName) + '(?![\w.-])'
  # pm2 (fork mode, `time: true`) stamps each chunk it receives from the
  # backend, not each line: lines after the first of a chunk carry no prefix.
  # Such a line inherits the stamp of the last stamped line before it (#6412
  # review finding 5); one before any stamped line never counts.
  $stampedLine = '^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?: '
  $pluginLine = 'Plugin loaded: ' + [regex]::Escape($PluginName) + '(?![\w.-])'
  $lastStamp = ''
  $found = ''
  foreach ($line in ($Text -split "`r?`n")) {
    if ($line -match $stampedLine) {
      $lastStamp = $Matches[1]
    }
    if ($line -match $pattern) {
      $stampText = $Matches[1]
    } elseif (($line -match $pluginLine) -and ($line -notmatch $stampedLine) -and $lastStamp) {
      $stampText = $lastStamp
    } else {
      continue
    }
    $stamp = [datetime]::MinValue
    if (-not [datetime]::TryParseExact($stampText, 'yyyy-MM-ddTHH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$stamp)) {
      continue
    }
    if ($stamp -ge $floor) {
      $found = $stampText
    }
  }
  return $found
}

function Wait-PluginLoadedSince {
  <#
    POST-RESTART gate. Polls the backend out log (Resolve-BackendOutLogPath,
    re-resolved every poll: a restart may open a new <app>.out-<pm_id>.log)
    until its last $TailMB MB show `Plugin loaded: <PluginName>` stamped at or
    after $Since (T0), for up to $TimeoutSec. Never throws. Returns
    [pscustomobject]@{ Ok; LogPath; Stamp; Reason } -- Reason is values-free
    (paths and counts only) and set when Ok is $false.
  #>
  param(
    [string]$LogPathCandidate = '',
    [Parameter(Mandatory = $true)][string]$RootDir,
    [Parameter(Mandatory = $true)][string]$AppName,
    [Parameter(Mandatory = $true)][datetime]$Since,
    [int]$TailMB = 8,
    [int]$TimeoutSec = 90,
    [int]$PollMilliseconds = 2000,
    [string]$PluginName = 'plugin-integration-core'
  )

  $maxBytes = [long]$TailMB * 1MB
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $logPath = ''
  $reason = ''
  while ($true) {
    $logPath = Resolve-BackendOutLogPath -Candidate $LogPathCandidate -RootDir $RootDir -AppName $AppName
    if ([string]::IsNullOrWhiteSpace($logPath)) {
      $reason = "no backend out log ($AppName.out.log or $AppName.out-<pm_id>.log under $(Join-RootRelativePath -RootDir $RootDir -Relative 'output/logs')); pass -BackendOutLogPath"
    } elseif (-not (Test-Path -LiteralPath $logPath -PathType Leaf)) {
      $reason = "the backend out log $logPath does not exist"
    } else {
      try {
        $tail = Read-FileTail -Path $logPath -MaxBytes $maxBytes
        $stamp = Find-PluginLoadedLineSince -Text $tail.Text -Since $Since -PluginName $PluginName
        if (-not [string]::IsNullOrEmpty($stamp)) {
          return [pscustomobject]@{ Ok = $true; LogPath = $logPath; Stamp = $stamp; Reason = '' }
        }
        $reason = "the last $TailMB MB of $logPath ($($tail.BytesRead) bytes read) show no 'Plugin loaded: $PluginName' line stamped at or after T0"
      } catch {
        $reason = "the backend out log $logPath could not be read: $($_.Exception.Message)"
      }
    }
    if ((Get-Date) -ge $deadline) {
      break
    }
    Start-Sleep -Milliseconds $PollMilliseconds
  }
  return [pscustomobject]@{ Ok = $false; LogPath = $logPath; Stamp = ''; Reason = $reason }
}

# -- Step 3: backup, and the F22-safe walk-files copy used everywhere ------

function Test-IsNodeModulesRelativePath {
  <#
    True when any path segment of the given RELATIVE path is exactly
    'node_modules'. Pure string logic, no filesystem access, so this is unit
    testable on its own without touching disk.
  #>
  param([string]$RelativePath)

  $normalized = $RelativePath -replace '\\', '/'
  $segments = $normalized.Split('/') | Where-Object { $_ -ne '' }
  $match = $segments | Where-Object { $_ -eq 'node_modules' }
  return [bool]$match
}

function Copy-TreeExcludingNodeModules {
  <#
    THE F22 FIX. Enumerates every FILE under $Source with
    Get-ChildItem -Recurse -File (never -Exclude), computes each file's path
    relative to $Source, skips any file whose relative path contains a
    'node_modules' segment (Test-IsNodeModulesRelativePath), and copies the
    remainder to the matching relative path under $Destination, creating
    parent directories as needed.

    Do NOT rewrite this as `Copy-Item -Recurse -Exclude 'node_modules'` or as
    `Get-ChildItem -Recurse -Exclude 'node_modules' | Copy-Item ...`. That
    combination is exactly what dropped the entire plugin-integration-core
    lib/ directory during the live r7 upgrade (F22): -Exclude on a recursive
    Get-ChildItem/Copy-Item call does not reliably filter every directory
    produced by recursion, so a sibling directory can be silently skipped
    along with the node_modules directory it was meant to exclude. Walking
    files one at a time and testing each file's own relative path is the fix.

    Returns a [pscustomobject] with Copied and Skipped file counts.

    NON-GOAL, DOCUMENTED RATHER THAN FIXED: this function walks FILES, so a
    genuinely empty directory under $Source is never recreated under
    $Destination. Harmless for this script's actual payloads (dist/,
    migrations/, plugin lib/ trees never ship meaningfully-empty
    directories), but worth stating plainly rather than implying otherwise.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination
  )

  if (-not (Test-Path -LiteralPath $Source -PathType Container)) {
    throw "COPY_SOURCE_MISSING: $Source"
  }

  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $sourceFull = (Resolve-Path -LiteralPath $Source).Path.TrimEnd('\', '/')

  $copied = 0
  $skipped = 0

  Get-ChildItem -LiteralPath $sourceFull -Recurse -File -Force | ForEach-Object {
    $relative = $_.FullName.Substring($sourceFull.Length).TrimStart('\', '/')
    if (Test-IsNodeModulesRelativePath -RelativePath $relative) {
      $skipped += 1
      return
    }
    $destPath = Join-Path $Destination $relative
    $destParent = Split-Path -Parent $destPath
    if (-not (Test-Path -LiteralPath $destParent)) {
      New-Item -ItemType Directory -Force -Path $destParent | Out-Null
    }
    Copy-Item -LiteralPath $_.FullName -Destination $destPath -Force
    $copied += 1
  }

  return [pscustomobject]@{ Copied = $copied; Skipped = $skipped }
}

function Get-DeployedFileCount {
  <#
    Counts files under $Path, excluding any under a node_modules segment.
    Used only for the informational per-plugin lib/ comparison in step 5 --
    zero if $Path does not exist (a plugin that predates a new lib/ file is
    not itself an error; the manifest assertion is the hard gate).
  #>
  param([string]$Path)

  if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
    return 0
  }
  $full = (Resolve-Path -LiteralPath $Path).Path.TrimEnd('\', '/')
  $files = Get-ChildItem -LiteralPath $full -Recurse -File -Force | Where-Object {
    $relative = $_.FullName.Substring($full.Length).TrimStart('\', '/')
    -not (Test-IsNodeModulesRelativePath -RelativePath $relative)
  }
  return @($files).Count
}

function New-TimestampedBackup {
  <#
    Copies $RelativePaths (relative to $RootDir) into a timestamped folder
    under $BackupRoot, walking files (Copy-TreeExcludingNodeModules) rather
    than a recursive Copy-Item -Exclude -- see that function's header for why.
    A path absent on this host is skipped with a warning, not a failure.
    Returns the backup folder's full path.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$RootDir,
    [Parameter(Mandatory = $true)][string]$BackupRoot,
    [Parameter(Mandatory = $true)][string[]]$RelativePaths,
    [string]$Timestamp = ''
  )

  if ([string]::IsNullOrWhiteSpace($Timestamp)) {
    $Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  }

  $target = Join-Path $BackupRoot "upgrade-backup-$Timestamp"
  New-Item -ItemType Directory -Force -Path $target | Out-Null

  foreach ($rel in $RelativePaths) {
    $src = Join-Path $RootDir $rel
    if (-not (Test-Path -LiteralPath $src)) {
      Write-Info "Backup skip (not present on this host): $rel"
      continue
    }

    $dst = Join-Path $target $rel
    $item = Get-Item -LiteralPath $src
    if ($item.PSIsContainer) {
      $result = Copy-TreeExcludingNodeModules -Source $src -Destination $dst
      Write-Info ("Backed up {0} -> {1} ({2} files, {3} node_modules files preserved-in-place/skipped)" -f $rel, $dst, $result.Copied, $result.Skipped)
    } else {
      $dstParent = Split-Path -Parent $dst
      New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
      Copy-Item -LiteralPath $src -Destination $dst -Force
      Write-Info "Backed up $rel -> $dst"
    }
  }

  return $target
}

function ConvertTo-NormalizedRelativePath {
  # 'packages\core-backend\dist\' and 'packages/core-backend/dist' name the
  # same RootDir-relative path.
  param([string]$RelativePath)
  return ((([string]$RelativePath).Trim() -replace '\\', '/') -replace '/{2,}', '/').Trim('/')
}

function Test-RelativePathListed {
  # True when $RelativePath is in $List, compared after
  # ConvertTo-NormalizedRelativePath and case-insensitively (NTFS paths).
  param(
    [string]$RelativePath,
    [string[]]$List = @()
  )
  $wanted = ConvertTo-NormalizedRelativePath -RelativePath $RelativePath
  foreach ($entry in $List) {
    if ([string]::Equals((ConvertTo-NormalizedRelativePath -RelativePath $entry), $wanted, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  return $false
}

function Assert-ReplacedPathsBackedUp {
  <#
    Every path the upgrade replaces (ReplaceDirs) or overlays (plugins/) must
    be in $BackupPaths, or the restore block has nothing to put it back from.
    R60 review (#6079): ReplaceDirs replaced packages/core-backend/migrations
    while BackupPaths did not back it up, so the printed restore recipe deleted
    the live migrations and then copied from a backup that did not exist.
    Throws RESTORE_PATH_NOT_BACKED_UP naming every such path; Main calls it
    before any pm2 call, gate or backup.
  #>
  param(
    [string[]]$RestoredRelativePaths = @(),
    [string[]]$BackupPaths = @()
  )

  $missing = @()
  foreach ($rel in $RestoredRelativePaths) {
    if (-not (Test-RelativePathListed -RelativePath $rel -List $BackupPaths)) {
      $missing += $rel
    }
  }
  if ($missing.Count -gt 0) {
    throw ("RESTORE_PATH_NOT_BACKED_UP: {0} would be replaced or overlaid by this upgrade but is not in -BackupPaths, so a failed upgrade could not be restored. Add it to -BackupPaths. Refusing before anything is touched." -f ($missing -join ', '))
  }
}

# -- Step 4: extract + replace ----------------------------------------------

function Resolve-StagingBase {
  param([string]$Candidate)

  $tempBase = $Candidate
  if ([string]::IsNullOrWhiteSpace($tempBase)) {
    $tempBase = $env:METASHEET_ONPREM_STAGING_ROOT
  }
  if ([string]::IsNullOrWhiteSpace($tempBase)) {
    if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
      $tempBase = 'C:\ms-tmp'
    } else {
      $tempBase = [System.IO.Path]::GetTempPath()
    }
  }

  $tempBase = [System.IO.Path]::GetFullPath($tempBase.Trim().Trim('"'))
  New-Item -ItemType Directory -Force -Path $tempBase | Out-Null
  return (Resolve-Path -LiteralPath $tempBase).Path
}

function New-ShortTempDirectory {
  param(
    [string]$Prefix = 'mspui',
    [string]$BaseRoot = ''
  )

  $tempBase = Resolve-StagingBase -Candidate $BaseRoot
  for ($index = 0; $index -lt 5; $index += 1) {
    $candidate = Join-Path $tempBase ($Prefix + '-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 12))
    if (-not (Test-Path -LiteralPath $candidate)) {
      New-Item -ItemType Directory -Force -Path $candidate | Out-Null
      return $candidate
    }
  }

  throw "Failed to allocate a temporary directory under $tempBase"
}

function Expand-UpgradePackage {
  param(
    [string]$ArchivePath,
    [string]$TargetDir
  )
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $TargetDir -Force
}

function Resolve-PackageRoot {
  <#
    A package zip contains one top-level directory (the package name). Find
    it, or fail loudly rather than guess.
  #>
  param([string]$ExtractRoot)

  $entries = Get-ChildItem -LiteralPath $ExtractRoot -Directory
  if (@($entries).Count -eq 1) {
    return $entries[0].FullName
  }
  # Some archives are already package-root-flat (no wrapper directory).
  if (Test-Path -LiteralPath (Join-Path $ExtractRoot 'PACKAGE-METADATA.json')) {
    return $ExtractRoot
  }
  throw "PACKAGE_ROOT_AMBIGUOUS: expected exactly one top-level directory under $ExtractRoot, found $(@($entries).Count)"
}

function Register-LiveTreeReplacement {
  <#
    THE FACT MAIN'S FAILURE HANDLER DECIDES ON. Update-ReplaceDirs and
    Update-Plugins call this immediately BEFORE their first write to a live
    path (a delete, a copy, a directory created). From that instant
    $Journal.Replaced is $true and any failure is "replaced": the handler
    never starts the backend (new code on an old schema, or the reverse, is
    worse than a stopped site) and prints the restore block. Until then a
    failure -- the backup, the extract, a package check that throws before
    any write -- is "nothing replaced": this run changed nothing, and the
    handler starts the backend again if it answered before the step 2 stop
    (Start-BackendAfterUnappliedUpgrade). The journal lives for one run: a
    tree an EARLIER run half-replaced is not in it, which is why the start
    also needs that pre-stop answer.
    Recorded BEFORE the write, never after it: a delete or copy that fails
    half-way has already changed the installed version.
    $Journal $null (a direct call, as the unit tests make) records nothing.
  #>
  param([hashtable]$Journal)

  if ($null -ne $Journal) {
    $Journal.Replaced = $true
  }
}

function Assert-WebDistNodeAvailable {
  param([string[]]$RelativeDirs)

  if (-not (Test-RelativePathListed -RelativePath 'apps/web/dist' -List $RelativeDirs)) {
    return
  }
  if (-not (Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'WEB_DIST_NODE_MISSING: node is required to retain web assets; refusing before maintenance or stop'
  }
}

function Prepare-WebDistForUpgrade {
  <#
    Validate both trees, then retain old assets ONLY in the extracted package.
    This must finish before ANY Update-ReplaceDirs write (including backend).
    Do not mark the live replacement journal here: a preparation failure leaves
    the original install intact and uses the existing unapplied-upgrade recovery.
    Old packages without the helper are deliberately refused before replacement;
    do not silently fall back to an unverified helper from the installed tree.
  #>
  param(
    [string]$PackageRoot,
    [string]$RootDir,
    [string[]]$RelativeDirs
  )

  if (-not (Test-RelativePathListed -RelativePath 'apps/web/dist' -List $RelativeDirs)) {
    return
  }
  $helper = Join-Path $PackageRoot 'scripts/ops/web-dist-retain-assets.mjs'
  if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
    throw 'WEB_DIST_HELPER_MISSING: the verified package must contain scripts/ops/web-dist-retain-assets.mjs; no runtime paths were replaced'
  }
  $source = Join-Path $PackageRoot 'apps/web/dist'
  $previous = Join-Path $RootDir 'apps/web/dist'
  $nodeCommand = @(Get-Command -Name 'node' -CommandType Application -ErrorAction Stop)[0].Source
  & $nodeCommand $helper validate $source $previous
  if ($LASTEXITCODE -ne 0) {
    throw "WEB_DIST_VALIDATE_FAILED: refusing before runtime replacement (exit=$LASTEXITCODE)"
  }
  & $nodeCommand $helper retain $previous $source
  if ($LASTEXITCODE -ne 0) {
    throw "WEB_DIST_RETAIN_FAILED: refusing before runtime replacement (exit=$LASTEXITCODE)"
  }
}

function Update-ReplaceDirs {
  <#
    Full delete-then-copy for build-artifact directories that never carry
    node_modules (dist / migrations). Still walks files rather than trusting
    a bare recursive Copy-Item, for the same reason as everywhere else in
    this script: consistency beats a second code path to audit.
  #>
  param(
    [string]$PackageRoot,
    [string]$RootDir,
    [string[]]$RelativeDirs,
    # Main's replace journal, marked before the first live write
    # (Register-LiveTreeReplacement).
    [hashtable]$Journal = $null
  )

  foreach ($rel in $RelativeDirs) {
    $src = Join-Path $PackageRoot $rel
    if (-not (Test-Path -LiteralPath $src -PathType Container)) {
      throw "PACKAGE_MISSING_REPLACE_DIR: $rel not found under extracted package"
    }
    $dst = Join-Path $RootDir $rel
    Register-LiveTreeReplacement -Journal $Journal
    if (Test-Path -LiteralPath $dst) {
      Remove-Item -LiteralPath $dst -Recurse -Force
    }
    $result = Copy-TreeExcludingNodeModules -Source $src -Destination $dst
    Write-Info ("Replaced {0} ({1} files)" -f $rel, $result.Copied)
  }
}

function Update-Plugins {
  <#
    Overlays every plugin directory, AND any loose file, shipped at the
    package's plugins/ root onto the live plugins/ tree, walking files and
    skipping any node_modules path on both sides. The live plugin's
    node_modules is never scanned, never deleted, never written to -- this is
    the "preserving each plugin's node_modules" requirement.

    NON-GOAL, DOCUMENTED RATHER THAN FIXED: a directory literally named
    `node_modules` sitting directly at the package's plugins/ root (i.e.
    plugins/node_modules/..., as opposed to plugins/<name>/node_modules/...)
    would be enumerated by the -Directory listing below like any other
    plugin and copied under that name -- this function does not special-case
    that shape. It is safe only because
    multitable-onprem-package-build.sh's prune_node_modules sweeps every
    node_modules directory out of the package before it is archived, so a
    package never actually ships that shape. An earlier revision of this
    docstring claimed this function's node_modules handling did not depend
    on that build-time policy; that claim was wrong for this specific case
    and has been corrected here.
  #>
  param(
    [string]$PackageRoot,
    [string]$RootDir,
    # Main's replace journal, marked before the first live write
    # (Register-LiveTreeReplacement).
    [hashtable]$Journal = $null
  )

  $packagePluginsDir = Join-Path $PackageRoot 'plugins'
  if (-not (Test-Path -LiteralPath $packagePluginsDir -PathType Container)) {
    throw "PACKAGE_MISSING_PLUGINS_DIR: plugins/ not found under extracted package"
  }

  $livePluginsDir = Join-Path $RootDir 'plugins'
  Register-LiveTreeReplacement -Journal $Journal
  New-Item -ItemType Directory -Force -Path $livePluginsDir | Out-Null

  # Loose files directly at plugins/ (not inside any plugin subdirectory) are
  # real package content too -- a per-directory-only listing silently dropped
  # these. -Force so a hidden loose file is not silently skipped either.
  Get-ChildItem -LiteralPath $packagePluginsDir -File -Force | ForEach-Object {
    $destPath = Join-Path $livePluginsDir $_.Name
    Copy-Item -LiteralPath $_.FullName -Destination $destPath -Force
    Write-Info ("Replaced plugins/{0} (loose file)" -f $_.Name)
  }

  # -Force: a plugin directory marked hidden must not be silently skipped --
  # a directory listing this function trusts must not quietly drop entries,
  # the same lesson F22 taught about copy operations in general.
  Get-ChildItem -LiteralPath $packagePluginsDir -Directory -Force | ForEach-Object {
    $pluginSrc = $_.FullName
    $pluginName = $_.Name
    $pluginDst = Join-Path $livePluginsDir $pluginName
    $result = Copy-TreeExcludingNodeModules -Source $pluginSrc -Destination $pluginDst
    Write-Info ("Replaced plugins/{0} ({1} files, node_modules preserved)" -f $pluginName, $result.Copied)
  }
}

# -- Step 5: the F22 tripwire ------------------------------------------------

function Assert-MustExistFiles {
  <#
    THE F22 TRIPWIRE. Every relative path in $RelativePaths must exist as a
    FILE under $RootDir after the swap. Throws UPGRADE_ASSERTION_MISSING_FILES
    naming every missing path when any are absent -- this is the check that
    would have caught F22 the day it happened, instead of a hand audit
    catching it afterward.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$RootDir,
    [Parameter(Mandatory = $true)][string[]]$RelativePaths
  )

  $missing = @()
  foreach ($rel in $RelativePaths) {
    $full = Join-Path $RootDir $rel
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
      $missing += $rel
    }
  }

  if ($missing.Count -gt 0) {
    throw "UPGRADE_ASSERTION_MISSING_FILES: $($missing -join ', ')"
  }

  return $true
}

function Assert-PluginTreesMatchPackage {
  <#
    THE REAL F22 NET. Assert-MustExistFiles only proves a FIXED list of
    paths exist; a file-COUNT comparison (Write-PluginLibFileCountReport
    below) is weaker still and actively misleading in the steady state: this
    overlay copy never deletes stale files, so "deployed count > package
    count" is NORMAL after even one prior upgrade -- a chronic false
    MISMATCH, not a signal. Neither would catch a same-count,
    different-content regression, a repeat upgrade where a STALE file from a
    prior install happens to satisfy Assert-MustExistFiles by existing at
    the right path with the WRONG content, or any future silent-skip
    regression regardless of what syntax caused it.

    This is the actual gate: for EVERY file under $PackageRoot/plugins
    (walked with Get-ChildItem -Recurse -File -Force, node_modules paths
    excluded via Test-IsNodeModulesRelativePath -- never -Exclude), assert
    the matching relative path exists under $RootDir/plugins with an
    IDENTICAL SHA-256 to the package's copy. It does not care HOW a file
    failed to arrive correctly, only THAT it did.

    Throws UPGRADE_PLUGIN_HASH_VERIFICATION_FAILED naming every offending
    relative path (MISSING or HASH_MISMATCH, capped for readability) when
    any file fails to verify. Returns the number of files checked on
    success.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$PackageRoot,
    [Parameter(Mandatory = $true)][string]$RootDir
  )

  $packagePluginsDir = Join-Path $PackageRoot 'plugins'
  if (-not (Test-Path -LiteralPath $packagePluginsDir -PathType Container)) {
    throw "PACKAGE_MISSING_PLUGINS_DIR: plugins/ not found under extracted package"
  }
  $packageFull = (Resolve-Path -LiteralPath $packagePluginsDir).Path.TrimEnd('\', '/')
  $liveDir = Join-Path $RootDir 'plugins'

  $problems = @()
  $checked = 0

  Get-ChildItem -LiteralPath $packageFull -Recurse -File -Force | ForEach-Object {
    $relative = $_.FullName.Substring($packageFull.Length).TrimStart('\', '/')
    if (Test-IsNodeModulesRelativePath -RelativePath $relative) {
      return
    }
    $checked += 1
    $deployedPath = Join-Path $liveDir $relative
    if (-not (Test-Path -LiteralPath $deployedPath -PathType Leaf)) {
      $problems += "MISSING: $relative"
      return
    }
    $packageHash = Get-FileSha256Hex -Path $_.FullName
    $deployedHash = Get-FileSha256Hex -Path $deployedPath
    if ($packageHash -ne $deployedHash) {
      $problems += "HASH_MISMATCH: $relative"
    }
  }

  if ($problems.Count -gt 0) {
    $shown = $problems | Select-Object -First 25
    $more = ''
    if ($problems.Count -gt 25) {
      $more = " (+$($problems.Count - 25) more)"
    }
    throw "UPGRADE_PLUGIN_HASH_VERIFICATION_FAILED ($checked files checked): $($shown -join '; ')$more"
  }

  return $checked
}

function Assert-NoNodeModulesContentLeaked {
  <#
    THE NEGATIVE HALF OF THE F22 NET. Assert-PluginTreesMatchPackage is
    strictly one-directional: it proves every file that SHOULD be copied WAS
    copied correctly, but it cannot notice that node_modules content ALSO
    leaked through to some other, wrong location -- which is exactly what the
    forbidden `-Exclude` pattern does. `Get-ChildItem -Recurse -Exclude
    'node_modules' | Copy-Item -Recurse` excludes only items literally NAMED
    node_modules from a flat listing; every descendant of an excluded
    node_modules directory is still individually emitted by -Recurse and
    still gets copied -- typically to a wrong, flattened path rather than
    being dropped, so the CORRECT files can end up present and correct at
    the same time node_modules content leaks in elsewhere. A pure
    existence+hash check on the package's own file list would not notice.

    Hashes every file under $PackageRoot/plugins whose relative path DOES
    contain a node_modules segment (the files a correct walk skips), then
    asserts none of those hashes appear anywhere under the deployed plugins
    tree OUTSIDE of a node_modules segment (a legitimately preserved LIVE
    node_modules is out of scope for this check by design). Files under 8
    bytes are skipped on both sides to avoid a false positive between two
    unrelated, incidentally-empty/trivial files -- real leaked module content
    is never that small. Throws UPGRADE_NODE_MODULES_LEAK_DETECTED naming
    the leaked relative path(s) when found. Returns the number of excluded
    package files it hashed (0 when the package ships no node_modules at
    all, the normal case per build policy).
  #>
  param(
    [Parameter(Mandatory = $true)][string]$PackageRoot,
    [Parameter(Mandatory = $true)][string]$RootDir
  )

  $packagePluginsDir = Join-Path $PackageRoot 'plugins'
  if (-not (Test-Path -LiteralPath $packagePluginsDir -PathType Container)) {
    return 0
  }
  $packageFull = (Resolve-Path -LiteralPath $packagePluginsDir).Path.TrimEnd('\', '/')
  $liveDir = Join-Path $RootDir 'plugins'
  if (-not (Test-Path -LiteralPath $liveDir -PathType Container)) {
    return 0
  }
  $liveFull = (Resolve-Path -LiteralPath $liveDir).Path.TrimEnd('\', '/')

  $excludedHashes = @{}
  Get-ChildItem -LiteralPath $packageFull -Recurse -File -Force | ForEach-Object {
    if ($_.Length -lt 8) {
      return
    }
    $relative = $_.FullName.Substring($packageFull.Length).TrimStart('\', '/')
    if (Test-IsNodeModulesRelativePath -RelativePath $relative) {
      $excludedHashes[(Get-FileSha256Hex -Path $_.FullName)] = $relative
    }
  }
  if ($excludedHashes.Count -eq 0) {
    return 0
  }

  $leaks = @()
  Get-ChildItem -LiteralPath $liveFull -Recurse -File -Force | ForEach-Object {
    if ($_.Length -lt 8) {
      return
    }
    $relative = $_.FullName.Substring($liveFull.Length).TrimStart('\', '/')
    if (Test-IsNodeModulesRelativePath -RelativePath $relative) {
      return
    }
    $hash = Get-FileSha256Hex -Path $_.FullName
    if ($excludedHashes.ContainsKey($hash)) {
      $leaks += ("{0} (leaked package node_modules source: {1})" -f $relative, $excludedHashes[$hash])
    }
  }

  if ($leaks.Count -gt 0) {
    throw "UPGRADE_NODE_MODULES_LEAK_DETECTED: $($leaks -join '; ')"
  }

  return $excludedHashes.Count
}

function Write-PluginLibFileCountReport {
  <#
    INFORMATIONAL ONLY -- this is deliberately NOT a gate. A file-count
    comparison chronically false-MISMATCHes in the normal steady state
    (this overlay copy never deletes stale files, so deployed count >
    package count after even one prior upgrade is expected, not a defect),
    and it cannot detect a same-count/different-content regression at all.
    Assert-PluginTreesMatchPackage is the actual gate; this print exists
    only so a human skimming the log sees a side-by-side number.
  #>
  param(
    [string]$PackageRoot,
    [string]$RootDir
  )

  $packagePluginsDir = Join-Path $PackageRoot 'plugins'
  if (-not (Test-Path -LiteralPath $packagePluginsDir -PathType Container)) {
    return
  }

  Write-Info 'Plugin lib/ file count (package vs deployed):'
  Get-ChildItem -LiteralPath $packagePluginsDir -Directory | ForEach-Object {
    $pluginName = $_.Name
    $packageLib = Join-Path $_.FullName 'lib'
    if (-not (Test-Path -LiteralPath $packageLib -PathType Container)) {
      return
    }
    $deployedLib = Join-Path $RootDir "plugins\$pluginName\lib"
    $packageCount = Get-DeployedFileCount -Path $packageLib
    $deployedCount = Get-DeployedFileCount -Path $deployedLib
    $flag = ''
    if ($packageCount -ne $deployedCount) {
      $flag = '  <-- MISMATCH'
    }
    Write-Info ("  {0,-32} package={1,4}  deployed={2,4}{3}" -f $pluginName, $packageCount, $deployedCount, $flag)
  }
}

function Write-PluginsSummary {
  param([string]$RootDir)

  $pluginsDir = Join-Path $RootDir 'plugins'
  if (-not (Test-Path -LiteralPath $pluginsDir -PathType Container)) {
    return
  }

  Write-Info 'Plugins summary:'
  Get-ChildItem -LiteralPath $pluginsDir -Directory | Sort-Object Name | ForEach-Object {
    $pkgJsonPath = Join-Path $_.FullName 'package.json'
    $version = 'unknown'
    if (Test-Path -LiteralPath $pkgJsonPath -PathType Leaf) {
      try {
        $pkgJson = Get-Content -LiteralPath $pkgJsonPath -Raw | ConvertFrom-Json
        if ($pkgJson.version) {
          $version = [string]$pkgJson.version
        }
      } catch {
        $version = 'unreadable package.json'
      }
    }
    Write-Info ("  {0,-32} version={1}" -f $_.Name, $version)
  }
}

# -- Step 6: migrations with real env ----------------------------------------

function Import-AppEnvFile {
  <#
    Mirror of Import-AppEnvFile in multitable-onprem-apply-package.ps1 /
    attendance-onprem-start-pm2.ps1. Loads KEY=VALUE lines from $EnvFile into
    this process's environment (skipping blank lines and '#' comments,
    stripping a single layer of matching quotes) so a child `node migrate.js`
    inherits DATABASE_URL / JWT_SECRET / etc. pm2 does NOT reliably reload
    env on a bare restart, which is exactly why this step exists -- a stale
    pm2-held env is a silent, hard-to-diagnose migration/runtime failure.
  #>
  param([string]$EnvFile)

  $applied = 0
  foreach ($rawLine in Get-Content -LiteralPath $EnvFile) {
    $line = $rawLine.Trim()
    if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith('#')) {
      continue
    }

    $parts = $line -split '=', 2
    if ($parts.Length -ne 2) {
      continue
    }

    $name = $parts[0].Trim()
    if ([string]::IsNullOrWhiteSpace($name)) {
      continue
    }
    $value = $parts[1].Trim()

    if ($value.Length -ge 2) {
      if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }

    Set-Item -Path ("Env:{0}" -f $name) -Value $value
    $applied += 1
  }

  return $applied
}

function Invoke-CheckedCommand {
  param(
    [string]$Description,
    [scriptblock]$Command
  )

  Write-Info $Description
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$Description failed (exit=$LASTEXITCODE)"
  }
}

# -- The maintenance gate (flag file read by nginx) --------------------------

function Join-RootRelativePath {
  <#
    Builds an absolute path from RootDir + a repo-style relative path, tolerating
    either separator, WITHOUT requiring the path to exist (Resolve-Path cannot be
    used here: the flag file does not exist yet when it is validated, and the
    ReplaceDirs may not exist on a fresh host).
  #>
  param(
    [Parameter(Mandatory = $true)][string]$RootDir,
    [Parameter(Mandatory = $true)][string]$Relative
  )

  $result = $RootDir
  foreach ($segment in ($Relative -split '[\\/]+')) {
    if ([string]::IsNullOrWhiteSpace($segment)) { continue }
    $result = Join-Path $result $segment
  }
  return [System.IO.Path]::GetFullPath($result)
}

function Resolve-MaintenanceFlagPath {
  param(
    [Parameter(Mandatory = $true)][string]$RootDir,
    [string]$Candidate = ''
  )

  if ([string]::IsNullOrWhiteSpace($Candidate)) {
    return (Join-RootRelativePath -RootDir $RootDir -Relative 'output/maintenance.flag')
  }
  if ([System.IO.Path]::IsPathRooted($Candidate)) {
    return [System.IO.Path]::GetFullPath($Candidate)
  }
  return (Join-RootRelativePath -RootDir $RootDir -Relative $Candidate)
}

function Assert-MaintenanceFlagOutsideReplaceDirs {
  <#
    Static, pre-flight refusal: the flag must not live inside any directory this
    upgrade deletes and recopies wholesale (Update-ReplaceDirs). If it did, the
    replace step would delete the raised gate mid-upgrade -- traffic would hit a
    down backend with a raw connection reset, which is the exact symptom the gate
    exists to remove -- and the post-upgrade removal would then be a no-op against
    a path the package may have repopulated. Refuses BEFORE pm2 is touched.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$FlagPath,
    [Parameter(Mandatory = $true)][string]$RootDir,
    [string[]]$ReplaceDirs = @()
  )

  # OrdinalIgnoreCase on every platform: on a case-sensitive filesystem this only
  # refuses MORE paths than strictly necessary, which is the safe direction for a
  # gate whose failure mode is a silently-dropped maintenance window.
  $comparison = [System.StringComparison]::OrdinalIgnoreCase
  $flagFull = [System.IO.Path]::GetFullPath($FlagPath)
  $separator = [System.IO.Path]::DirectorySeparatorChar

  foreach ($rel in $ReplaceDirs) {
    $dirFull = Join-RootRelativePath -RootDir $RootDir -Relative $rel
    $dirPrefix = $dirFull.TrimEnd([char]'\', [char]'/') + $separator
    if ($flagFull.Equals($dirFull.TrimEnd([char]'\', [char]'/'), $comparison) -or $flagFull.StartsWith($dirPrefix, $comparison)) {
      throw "MAINTENANCE_FLAG_PATH_INSIDE_REPLACE_DIR: $flagFull is under the replaced directory '$rel' ($dirFull). Pick a path outside every replaced directory, for example <RootDir>\output\maintenance.flag."
    }
  }

  return $flagFull
}

function New-MaintenanceFlag {
  <#
    Raises the gate. Written BEFORE pm2 is stopped so no request can fall into
    the window between "backend down" and "gate up".
  #>
  param([Parameter(Mandatory = $true)][string]$FlagPath)

  $parent = Split-Path -Parent $FlagPath
  if (-not [string]::IsNullOrWhiteSpace($parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  Set-Content -LiteralPath $FlagPath -Value "multitable-onprem-package-upgrade-inplace raised this maintenance flag at $stamp. Delete this file to let traffic through again." -Encoding ASCII
  return $FlagPath
}

function Remove-MaintenanceFlag {
  <#
    Drops the gate. Idempotent on purpose: it is called on the success path (as
    soon as the backend answers directly, BEFORE the nginx probe) and again,
    unconditionally, from the finally block in Main -- so a flag raised by a run
    that then died anywhere, at any step, never outlives the script.
  #>
  param([Parameter(Mandatory = $true)][string]$FlagPath)

  if (Test-Path -LiteralPath $FlagPath) {
    Remove-Item -LiteralPath $FlagPath -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $FlagPath) {
      Write-Err "MAINTENANCE_FLAG_STILL_PRESENT: failed to delete $FlagPath -- the site will keep answering 503 until this file is removed by hand."
      return $false
    }
    Write-Info "Maintenance flag removed: $FlagPath"
    return $true
  }
  return $false
}

function Test-MaintenanceGateWired {
  <#
    POSITIVE self-witness for the gate. Writing the flag proves nothing on its
    own: nginx only answers 503 if somebody hand-synced the `if (-f ...)` block
    into THIS host's nginx.conf (ops/nginx/multitable-onprem.conf.example is a
    template -- editing the repo has zero effect on a running box). On an
    un-synced host the flag is inert, yet the run would still print
    "maintenance flag: ... (removed)" and leave the operator believing a gate
    was up while testers ate ERR_CONNECTION_RESET for 60-90 seconds.

    Called right after the flag is raised and BEFORE pm2 is stopped, so the
    backend is still serving: a 200 through the public URL at that instant can
    only mean "this nginx does not read that file". 503 = wired. Anything else
    (connection refused, 502 from an already-dead backend, a timeout) is
    inconclusive and reported as such.

    NEVER fails the upgrade: refusing to upgrade a host whose nginx.conf was
    never synced would be worse than upgrading it without the gate. This is a
    diagnostic, not a guard.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$ProbeUrl,
    [Parameter(Mandatory = $true)][string]$FlagPath
  )

  $status = $null
  try {
    # The header is for test fixtures/log readers only -- nginx's `if (-f ...)`
    # gate is header-blind, so tagging the probe cannot change what it measures.
    $response = Invoke-WebRequest -Uri $ProbeUrl -UseBasicParsing -TimeoutSec 5 -Headers @{ 'X-Upgrade-Gate-Probe' = '1' }
    $status = [int]$response.StatusCode
  } catch {
    # PS 5.1 throws WebException (.Response is HttpWebResponse), pwsh 7 throws
    # HttpResponseException (.Response is HttpResponseMessage); .StatusCode
    # casts to int on both. A transport failure has no .Response at all.
    $failed = $_.Exception.Response
    if ($failed -and $failed.StatusCode) {
      try { $status = [int]$failed.StatusCode } catch { $status = $null }
    }
  }

  if ($status -eq 503) {
    Write-Info "MAINTENANCE_GATE_WIRED: $ProbeUrl answered 503 while $FlagPath exists -- nginx really is reading this flag."
    return 'WIRED'
  }
  if ($status -ge 200 -and $status -lt 400) {
    Write-Err "MAINTENANCE_GATE_NOT_WIRED: $ProbeUrl answered $status while the maintenance flag $FlagPath exists. This nginx does not read that file, so the upgrade window will NOT be shielded: users get ERR_CONNECTION_RESET / Failed to fetch while the backend is down. Sync the 'if (-f <flag>) { return 503; }' blocks from ops/nginx/multitable-onprem.conf.example into this host's nginx.conf (nginx -t, then reload as SYSTEM) -- see the runbook section '$(-join [char[]](0x5347, 0x7EA7, 0x7A97, 0x53E3, 0x7684, 0x7EF4, 0x62A4, 0x95E8))' (docs/development/takeover-beiliao-20260821/222-deploy-window-runbook-20260901.md). The upgrade continues regardless."
    return 'NOT_WIRED'
  }
  $observed = if ($null -eq $status) { 'nothing (transport failure)' } else { "status $status" }
  Write-Info "MAINTENANCE_GATE_UNKNOWN: $ProbeUrl answered $observed while the flag was up -- cannot tell whether the gate is wired. Verify by hand (see the runbook)."
  return 'UNKNOWN'
}

function Get-EnvFileValue {
  <#
    Reads ONE key out of a KEY=VALUE env file without importing anything into
    this process (Import-AppEnvFile does that, but only when migrations run --
    the backend port must be resolvable even with -RunMigrations 0).
  #>
  param(
    [Parameter(Mandatory = $true)][string]$EnvFile,
    [Parameter(Mandatory = $true)][string]$Name
  )

  if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    return $null
  }
  foreach ($rawLine in Get-Content -LiteralPath $EnvFile) {
    $line = $rawLine.Trim()
    if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith('#')) { continue }
    $parts = $line -split '=', 2
    if ($parts.Length -ne 2) { continue }
    if ($parts[0].Trim() -ne $Name) { continue }
    $value = $parts[1].Trim()
    if ($value.Length -ge 2) {
      if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }
    return $value
  }
  return $null
}

function Resolve-BackendHealthUrl {
  param(
    [string]$Candidate = '',
    [string]$EnvFile = '',
    [int]$DefaultPort = 8900
  )

  if (-not [string]::IsNullOrWhiteSpace($Candidate)) {
    return $Candidate
  }
  $port = $DefaultPort
  if (-not [string]::IsNullOrWhiteSpace($EnvFile)) {
    $declared = Get-EnvFileValue -EnvFile $EnvFile -Name 'PORT'
    $parsed = 0
    if ($declared -and [int]::TryParse($declared, [ref]$parsed) -and $parsed -gt 0) {
      $port = $parsed
    }
  }
  return "http://127.0.0.1:$port/health"
}

# -- Step 7: restart + healthcheck -------------------------------------------

function Wait-ForHealthOk {
  param(
    [string]$HealthUrl,
    [int]$Attempts = 12,
    [int]$DelaySec = 5,
    [string]$Label = 'Healthcheck'
  )

  for ($attempt = 1; $attempt -le $Attempts; $attempt += 1) {
    try {
      $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 10
      if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300) {
        return [pscustomobject]@{
          Ok         = $true
          Attempt    = $attempt
          StatusCode = $response.StatusCode
          Body       = $response.Content
        }
      }
      Write-Info "$Label attempt $attempt/$Attempts returned status $($response.StatusCode)"
    } catch {
      Write-Info "$Label attempt $attempt/$Attempts failed: $($_.Exception.Message)"
    }
    if ($attempt -lt $Attempts) {
      Start-Sleep -Seconds $DelaySec
    }
  }

  return [pscustomobject]@{ Ok = $false; Attempt = $Attempts; StatusCode = $null; Body = $null }
}

function Test-BackendAnswersNow {
  <#
    ONE request to the backend-direct URL, made by step 2 right before its
    stop. $true only for a 2xx answer (what Wait-ForHealthOk counts as
    answered); $false for anything else -- another status, a refused
    connection, a timeout, an empty URL. Never throws and prints nothing: on
    the success path it changes no output, and nothing but the failure
    handler reads it (Start-BackendAfterUnappliedUpgrade: no answer here, no
    automatic start). The header only tags the request for the test
    fixtures; the backend ignores it.
  #>
  param([string]$HealthUrl = '')

  if ([string]::IsNullOrWhiteSpace($HealthUrl)) {
    return $false
  }
  try {
    $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 5 -Headers @{ 'X-Upgrade-Prestop-Probe' = '1' }
    return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
  } catch {
    return $false
  }
}

# -- Failure handling: the restore block -------------------------------------

function Write-RestoreBlock {
  <#
    Prints a clearly-boxed, copy-pasteable restore procedure: the backup
    path plus an exact per-directory copy-back command for every path this
    script may have replaced. Called from the SINGLE outer failure handler
    that wraps the entire mutation window (extract through health check) in
    Main below, once anything has been replaced (Register-LiveTreeReplacement;
    before that the handler prints UPGRADE NOT APPLIED instead, starting the
    backend again only if it answered before the step 2 stop, and prints no
    restore block), so ANY exception in that window prints this -- not just the
    handful of specific assertions that used to print their own ad-hoc
    message. Before this existed, a mid-swap failure (for example, a thrown
    error from inside Update-ReplaceDirs/Update-Plugins themselves) died
    with a raw, uncaught exception and the backup path existed only in
    scrollback the operator had to scroll back to find.

    The recipe never deletes what it cannot put back (R60 review, #6079):
      - a path is restored only when it is in $BackedUpRelativePaths AND the
        backup folder holds it (New-TimestampedBackup skips a path absent on
        the host); otherwise the block says it is not restored and prints no
        command for it at all;
      - a path in $OverlaidRelativePaths (plugins/) is copied back OVER the
        live tree and never deleted first: its backup skips node_modules
        (Copy-TreeExcludingNodeModules), and the live node_modules -- the
        plugins' drivers -- must survive the restore;
      - any other path is replaced in full: delete the live copy, copy the
        backup back.
    Paths are printed as PowerShell single-quoted literals.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$BackupPath,
    [Parameter(Mandatory = $true)][string]$RootDir,
    [string[]]$ReplacedRelativePaths = @(),
    # The -BackupPaths of this run: only these can be restored.
    [string[]]$BackedUpRelativePaths = @(),
    # Paths the upgrade overlays instead of replacing (Update-Plugins).
    [string[]]$OverlaidRelativePaths = @('plugins'),
    [string]$Pm2AppName = 'metasheet-backend',
    [string]$MaintenanceFlagPath = '',
    # The PM2_HOME this run used ('' = none set), so the printed restart
    # command talks to the same pm2 home the upgrade did.
    [string]$Pm2Home = '',
    # Non-empty only when the pm2-runtime scheduled task exists on this host:
    # after a stop, pm2-runtime has exited and `pm2 restart` answers "not
    # found", so the block also prints how to start the task (after a
    # `pm2 kill` of the empty daemon that answer came from).
    [string]$ScheduledTaskName = '',
    # That task's folder (Get-Pm2ScheduledTask), printed as -TaskPath: a task
    # in a subfolder cannot be started by its name alone.
    [string]$ScheduledTaskPath = '\',
    # An R67 restart gate stopped the run: this script KEEPS the flag.
    [switch]$MaintenanceFlagKept
  )

  Write-Host ''
  Write-Host '=========================== RESTORE REQUIRED ==========================='
  Write-Host "Backup path: $BackupPath"
  if (-not [string]::IsNullOrWhiteSpace($MaintenanceFlagPath)) {
    Write-Host "Maintenance flag: $MaintenanceFlagPath"
    if ($MaintenanceFlagKept) {
      Write-MaintenanceFlagKeptNote -FlagPath $MaintenanceFlagPath
    } else {
      Write-Host '  This script deletes that flag on exit. If the site still answers 503 afterwards,'
      Write-Host '  delete it by hand:'
      Write-Host ("  Remove-Item -LiteralPath '{0}' -Force" -f $MaintenanceFlagPath)
    }
  }
  Write-Host ''
  Write-Host 'The upgrade did not complete. Restore each replaced path from the backup,'
  Write-Host 'then restart pm2:'
  foreach ($rel in $ReplacedRelativePaths) {
    $backupSrc = Join-Path $BackupPath $rel
    $liveDst = Join-Path $RootDir $rel
    $backupLiteral = ConvertTo-PsSingleQuotedLiteral -Value $backupSrc
    $liveLiteral = ConvertTo-PsSingleQuotedLiteral -Value $liveDst
    $hasBackup = (Test-RelativePathListed -RelativePath $rel -List $BackedUpRelativePaths) -and (Test-Path -LiteralPath $backupSrc -PathType Container)
    if (-not $hasBackup) {
      Write-Host ("  # {0}: NOT restored here -- the backup holds no copy of it (not in -BackupPaths, or absent on this host before the upgrade). Nothing here deletes it; check it by hand." -f $rel)
      continue
    }
    if (Test-RelativePathListed -RelativePath $rel -List $OverlaidRelativePaths) {
      Write-Host ("  # {0}: copied back OVER the live tree, never deleted first -- the backup skips node_modules and the live node_modules must stay. Files the failed upgrade ADDED here stay too." -f $rel)
      Write-Host ("  New-Item -ItemType Directory -Force -Path {0} | Out-Null" -f $liveLiteral)
      Write-Host ("  Get-ChildItem -LiteralPath {0} -Force | Copy-Item -Destination {1} -Recurse -Force" -f $backupLiteral, $liveLiteral)
      continue
    }
    Write-Host ("  Remove-Item -LiteralPath {0} -Recurse -Force -ErrorAction SilentlyContinue" -f $liveLiteral)
    Write-Host ("  Copy-Item -LiteralPath {0} -Destination {1} -Recurse -Force" -f $backupLiteral, $liveLiteral)
  }
  Write-BackendStartCommands -Pm2AppName $Pm2AppName -Pm2Home $Pm2Home -ScheduledTaskName $ScheduledTaskName -ScheduledTaskPath $ScheduledTaskPath
  Write-Host '=========================================================================='
  Write-Host ''
}

function Write-MaintenanceFlagKeptNote {
  <#
    What the RESTORE REQUIRED / UPGRADE NOT APPLIED blocks say about the flag
    when an R67 restart gate stopped the run (judge M1): it is KEPT, and is
    removed by hand only once the backend is confirmed serving.
  #>
  param([Parameter(Mandatory = $true)][string]$FlagPath)
  $code = if ($null -ne $script:RestartGateFailure) { [string]$script:RestartGateFailure.Code } else { 'a restart gate' }
  Write-Host ("  KEPT: {0} stopped this run, so this script leaves the flag in place and the" -f $code)
  Write-Host '  site keeps answering 503. Remove it by hand ONLY after the backend answers directly'
  Write-Host '  and its out log shows "Plugin loaded: plugin-integration-core" after the restart:'
  Write-Host ("  Remove-Item -LiteralPath {0} -Force" -f (ConvertTo-PsSingleQuotedLiteral -Value $FlagPath))
}

function Write-BackendStartCommands {
  <#
    The commands that start the backend by hand, as the restore block and the
    UPGRADE NOT APPLIED block print them: the pm2 home this run used, the pm2
    restart, and on a pm2-runtime host (a non-empty -ScheduledTaskName) the
    pm2 kill + Start-ScheduledTask by the task's folder. Single-quoted
    literals throughout.
  #>
  param(
    [string]$Pm2AppName = 'metasheet-backend',
    [string]$Pm2Home = '',
    [string]$ScheduledTaskName = '',
    [string]$ScheduledTaskPath = '\'
  )

  if (-not [string]::IsNullOrWhiteSpace($Pm2Home)) {
    Write-Host ("  `$env:PM2_HOME = {0}" -f (ConvertTo-PsSingleQuotedLiteral -Value $Pm2Home))
  }
  Write-Host ("  pm2 restart {0} --update-env" -f $Pm2AppName)
  if (-not [string]::IsNullOrWhiteSpace($ScheduledTaskName)) {
    if ([string]::IsNullOrEmpty($ScheduledTaskPath)) {
      $ScheduledTaskPath = '\'
    }
    if ($null -ne $script:RestartGateFailure) {
      # R67 round 1: after a restart gate, never `pm2 kill` (machine-wide pipe).
      Write-Host '  # pm2-runtime host: start pm2 commands only while pm2-runtime holds \\.\pipe\rpc.sock. If a stray'
      Write-Host '  # pm2 daemon holds it (a node process whose command line ends in pm2\lib\Daemon.js), do NOT pm2 kill:'
      Write-Host '  # Stop-Process -Id <that pid> -- unless the backend runs under it (its parent) -- then start the task'
      Write-Host '  # (runbook-backend-log-rotation-20261012.md section 3 item 8):'
    } else {
      Write-Host '  # pm2-runtime host: if pm2 answers "not found", pm2-runtime has exited and that pm2 call'
      Write-Host '  # started an empty pm2 daemon in THIS session. Kill it first, or the task''s pm2-runtime'
      Write-Host '  # attaches to it and the backend lives only as long as this session. Then start the task:'
      Write-Host '  pm2 kill'
    }
    Write-Host ("  Start-ScheduledTask -TaskName {0} -TaskPath {1}" -f (ConvertTo-PsSingleQuotedLiteral -Value $ScheduledTaskName), (ConvertTo-PsSingleQuotedLiteral -Value $ScheduledTaskPath))
  }
}

function Start-BackendAfterUnappliedUpgrade {
  <#
    Main's failure handler calls this, and only this, when the run failed
    after the step 2 stop but BEFORE anything of the installed version was
    replaced (Register-LiveTreeReplacement never marked the journal): the
    backup, the extract, or a package check that throws before the first
    write. This run changed no file and ran no migration (step 6 comes after
    the replace). Nothing is restored and no restore block is printed: a
    backup this run made may be incomplete and must never be copied over the
    install.

    Whether the backend is started again rests on a second fact, recorded by
    step 2 right before its stop: did the backend answer there
    ($BackendAnsweredBeforeStop, Test-BackendAnswersNow)?
      - It answered: the installed files are the version that was serving,
        so the backend step 2 stopped is started again exactly the way step
        7 starts it -- Start-BackendWithRestartGates (R67): on Windows the
        pre-restart and restart-result gates, or the scheduled task when no
        pm2 daemon is there; elsewhere pm2 restart and the R59 fallback --
        and the backend-direct URL is polled the way step 7 polls it.
      - It did not: nothing shows the installed files are a version that
        runs. The journal lives for one run only, so a tree an EARLIER run
        half-replaced (it printed RESTORE REQUIRED, stopped pm2, and nobody
        restored) looks exactly like an intact one from here; starting it
        would bring up new code on an old schema, or the reverse (review F1).
        So nothing is started; the block says the site is down, to restore
        such a run first, and prints the commands to start it by hand.
    -RestartService '0' (the operator told this script never to start the
    backend) starts nothing either; the block says so and prints the
    commands.

    Prints the UPGRADE NOT APPLIED block: what failed, that this run changed
    nothing, and the backend's state in plain words -- started and
    answering; started but not answering; NOT started. In every state but
    the first the site is down, and the block says so and prints the start
    commands with the pm2 home first (Write-BackendStartCommands; a pm2
    command without it can start an empty daemon in the operator's session,
    review F2). Never throws. Returns 'answered', 'not-answering',
    'start-failed', 'not-answering-before-stop' or 'not-started'. The caller
    rethrows the original error, so the run still exits non-zero.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Pm2Command,
    [Parameter(Mandatory = $true)][string]$Name,
    [string]$Pm2Home = '',
    [string]$ScheduledTaskName = '',
    [string]$RestartService = '1',
    # Step 2's pre-stop answer (Test-BackendAnswersNow). Mandatory: every
    # caller must say what it saw; only $true lets the backend be started.
    [Parameter(Mandatory = $true)][bool]$BackendAnsweredBeforeStop,
    [string]$BackendHealthUrl = '',
    [int]$HealthcheckAttempts = 12,
    [int]$HealthcheckDelaySec = 5,
    [string]$MaintenanceFlagPath = '',
    [string]$BackupRoot = '',
    [int]$TaskIdleTimeoutSec = 60
  )

  $outcome = 'not-started'
  $startedVia = ''
  $startError = ''
  $answeredOn = 0
  if ($RestartService -eq '0') {
    Write-Info 'NOTHING_REPLACED: the upgrade failed before this run replaced any file of the installed version. RestartService=0: the backend is NOT started.'
  } elseif (-not $BackendAnsweredBeforeStop) {
    $outcome = 'not-answering-before-stop'
    Write-Info "NOTHING_REPLACED: the upgrade failed before this run replaced any file of the installed version. The backend did not answer $BackendHealthUrl right before step 2 stopped it, so it is NOT started: nothing shows the installed files are a version that runs."
  } else {
    Write-Info 'NOTHING_REPLACED: the upgrade failed before this run replaced any file of the installed version, and the backend answered right before step 2 stopped it. Starting it again, the way step 7 starts it.'
    try {
      # R67: the same gated start as step 7 (no pm2 call without a daemon,
      # the restart's own result checked, the task started only once idle).
      $startedVia = Start-BackendWithRestartGates -Pm2Command $Pm2Command -Name $Name -Pm2Home $Pm2Home -ScheduledTaskName $ScheduledTaskName -Since (Get-Date) -TaskIdleTimeoutSec $TaskIdleTimeoutSec -BackendPort (Get-UrlPort -Url $BackendHealthUrl)
      $backendHealth = Wait-ForHealthOk -HealthUrl $BackendHealthUrl -Attempts $HealthcheckAttempts -DelaySec $HealthcheckDelaySec -Label 'Backend-direct healthcheck'
      if ($backendHealth.Ok) {
        $outcome = 'answered'
        $answeredOn = $backendHealth.Attempt
      } else {
        $outcome = 'not-answering'
      }
    } catch {
      $outcome = 'start-failed'
      $startError = $_.Exception.Message
      Write-Err "starting the backend again failed: $startError"
    }
  }

  # The task that the printed commands start, looked up the way the restore
  # block's is (never throws). Every state but 'answered' prints them.
  $manualTaskName = ''
  $manualTaskPath = '\'
  if ($outcome -ne 'answered') {
    $manualTask = Get-Pm2ScheduledTask -TaskName $ScheduledTaskName
    if ($null -ne $manualTask) {
      $manualTaskName = [string]$manualTask.TaskName
      $manualTaskPath = Get-ScheduledTaskPathOrRoot -Task $manualTask
    }
  }

  Write-Host ''
  Write-Host '========================== UPGRADE NOT APPLIED =========================='
  Write-Host 'The upgrade failed (see the ERROR above) before it replaced any file.'
  Write-Host 'This run changed no file of the installed version and ran no migration: nothing THIS run did needs to be restored.'
  switch ($outcome) {
    'answered' {
      Write-Host ("Backend: started again ({0}) and answered {1} on attempt {2}." -f $startedVia, $BackendHealthUrl, $answeredOn)
      Write-Host 'The site serves the installed version again once this script has deleted the maintenance flag.'
    }
    'not-answering' {
      Write-Host ("Backend: started again ({0}), but it did NOT answer {1} in {2} attempts." -f $startedVia, $BackendHealthUrl, $HealthcheckAttempts)
      Write-Host 'THE SITE IS DOWN until the backend answers. It may still be starting; ask it again first (this starts nothing):'
      Write-Host ("  Invoke-WebRequest -UseBasicParsing -Uri {0}" -f (ConvertTo-PsSingleQuotedLiteral -Value $BackendHealthUrl))
      Write-Host 'If it still does not answer, start it by hand, in this order:'
      Write-BackendStartCommands -Pm2AppName $Name -Pm2Home $Pm2Home -ScheduledTaskName $manualTaskName -ScheduledTaskPath $manualTaskPath
    }
    'start-failed' {
      Write-Host ("Backend: NOT started -- starting it again failed: {0}" -f $startError)
      Write-Host 'THE SITE IS DOWN until the backend is started. Start it by hand:'
      Write-BackendStartCommands -Pm2AppName $Name -Pm2Home $Pm2Home -ScheduledTaskName $manualTaskName -ScheduledTaskPath $manualTaskPath
    }
    'not-answering-before-stop' {
      Write-Host ("Backend: NOT started -- it did not answer {0} right before step 2 stopped it, so nothing shows the installed files are a version that runs." -f $BackendHealthUrl)
      Write-Host 'THE SITE IS DOWN until the backend is started.'
      Write-Host 'If an earlier upgrade run printed RESTORE REQUIRED and that restore was not done, restore from THAT run''s backup first (its RESTORE REQUIRED block names the backup and prints the commands).'
      Write-Host 'Then start it by hand:'
      Write-BackendStartCommands -Pm2AppName $Name -Pm2Home $Pm2Home -ScheduledTaskName $manualTaskName -ScheduledTaskPath $manualTaskPath
    }
    default {
      Write-Host 'Backend: NOT started (-RestartService 0). THE SITE IS DOWN until the backend is started. Start it by hand:'
      Write-BackendStartCommands -Pm2AppName $Name -Pm2Home $Pm2Home -ScheduledTaskName $manualTaskName -ScheduledTaskPath $manualTaskPath
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($MaintenanceFlagPath)) {
    Write-Host "Maintenance flag: $MaintenanceFlagPath"
    if ($null -ne $script:RestartGateFailure) {
      Write-MaintenanceFlagKeptNote -FlagPath $MaintenanceFlagPath
    } else {
      Write-Host '  This script deletes it on exit. If the site still answers 503 afterwards, delete it by hand.'
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($BackupRoot)) {
    Write-Host "Backups: an upgrade-backup-* folder this run left under $BackupRoot may be incomplete; do not restore from it."
  }
  Write-Host 'Fix the cause of the error, then run the upgrade again.'
  Write-Host '=========================================================================='
  Write-Host ''
  return $outcome
}

# -- Main (skipped when dot-sourced, so tests can load the functions above
#    without running the upgrade) -------------------------------------------

if ($MyInvocation.InvocationName -ne '.') {
  $resolvedRoot = (Resolve-Path -LiteralPath $RootDir).Path
  $resolvedArchive = (Resolve-Path -LiteralPath $PackageArchive).Path
  $packageBaseName = Split-Path -Leaf $resolvedArchive

  $resolvedEnvFile = $EnvFile
  if ([string]::IsNullOrWhiteSpace($resolvedEnvFile)) {
    $resolvedEnvFile = Join-Path $resolvedRoot 'docker\app.env'
  } else {
    $resolvedEnvFile = (Resolve-Path -LiteralPath $resolvedEnvFile).Path
  }

  # Resolved and validated BEFORE anything at all happens -- no pm2 call, no
  # backup directory, no file touched. A flag path inside a replaced directory
  # is a configuration error that must stop the run, not something to discover
  # halfway through the swap.
  $maintenanceFlagPath = Resolve-MaintenanceFlagPath -RootDir $resolvedRoot -Candidate $MaintenanceFlagPath
  $maintenanceFlagPath = Assert-MaintenanceFlagOutsideReplaceDirs -FlagPath $maintenanceFlagPath -RootDir $resolvedRoot -ReplaceDirs $ReplaceDirs
  # Every path this run may replace, for the restore block below -- the
  # replace-in-full dirs plus plugins/ (overlaid, not replaced-in-full, but
  # still a path an operator must be told how to restore). Each one must be
  # backed up, or the restore block has nothing to put back: refused here,
  # before anything is touched.
  $overlaidRelativePaths = @('plugins')
  $restoredRelativePaths = @($ReplaceDirs) + $overlaidRelativePaths
  Assert-ReplacedPathsBackedUp -RestoredRelativePaths $restoredRelativePaths -BackupPaths $BackupPaths
  Assert-WebDistNodeAvailable -RelativeDirs $ReplaceDirs
  $resolvedBackendHealthUrl = Resolve-BackendHealthUrl -Candidate $BackendHealthUrl -EnvFile $resolvedEnvFile -DefaultPort $BackendDefaultPort

  # R59: one PM2_HOME for every pm2 call of this run, resolved (and an
  # explicit -Pm2Home that does not exist refused) before anything is touched.
  $pm2HomeResolution = Resolve-Pm2Home -Explicit $Pm2Home -EnvValue $env:PM2_HOME -UserProfileDir (Get-UserProfileDirectory) -ScheduledTaskName $Pm2ScheduledTaskName
  $resolvedPm2Home = $pm2HomeResolution.Home
  $pm2HomeReport = 'not set (pm2 default)'
  if (-not [string]::IsNullOrWhiteSpace($resolvedPm2Home)) {
    $pm2HomeReport = $resolvedPm2Home
  }
  Write-Info "pm2 home: $pm2HomeReport (source: $($pm2HomeResolution.Source))"

  $resolvedBackupRoot = $BackupRoot
  if ([string]::IsNullOrWhiteSpace($resolvedBackupRoot)) {
    $resolvedBackupRoot = Join-Path $resolvedRoot 'output\backups'
  }
  New-Item -ItemType Directory -Force -Path $resolvedBackupRoot | Out-Null

  $pm2Command = Resolve-Pm2Command -BaseDir $resolvedRoot

  Write-Info '=== Step 1/8: verify package checksum ==='
  $verifiedSha = Test-PackageChecksum -ArchivePath $resolvedArchive
  Write-Info "Package verified: $packageBaseName sha256=$verifiedSha"

  Write-Info '=== Step 2/8: stop pm2 app (maintenance gate raised first) ==='

  $maintenanceGate = 'UNKNOWN'
  # R67: the exit code of a run an R67 restart gate stopped (0 = none did).
  $restartGateExit = 0
  # Marked by Register-LiveTreeReplacement right before the first write to a
  # live path; the failure handler below decides on it.
  $replaceJournal = @{ Replaced = $false }
  # Set by step 2's silent probe right before the stop; only $true lets the
  # failure handler start the backend again (review F1).
  $backendAnsweredBeforeStop = $false
  try {
    # The gate goes up BEFORE the backend goes down, so no request can land in
    # the gap between "pm2 stopped" and "nginx answering 503": that gap is the
    # ERR_CONNECTION_RESET / Failed to fetch testers reported in four separate
    # upgrade windows.
    #
    # The write is the FIRST statement INSIDE the try, never before it. A flag
    # raised on the pre-try lines would outlive any exception thrown between
    # the write and `try {` -- nothing would ever delete it and the site would
    # answer 503 forever. Remove-MaintenanceFlag is idempotent, so putting the
    # write inside costs nothing even when this very line is what threw.
    # Everything from here on runs inside the try/finally below, whose finally
    # drops the gate unconditionally -- success, refusal, or an exception
    # raised anywhere in between.
    New-MaintenanceFlag -FlagPath $maintenanceFlagPath | Out-Null
    Write-Host "MAINTENANCE_FLAG=$maintenanceFlagPath"

    # Ask the PUBLIC url once, while the flag is up and the backend is still
    # running: 503 proves nginx really reads this flag on THIS host, 200 proves
    # it does not (the conf was never hand-synced). Diagnostic only -- it never
    # blocks the upgrade. Inside the try, so its failure still hits the finally
    # that drops the flag.
    $maintenanceGate = Test-MaintenanceGateWired -ProbeUrl $HealthUrl -FlagPath $maintenanceFlagPath

    # Ask the backend DIRECTLY once, silently, right before it is stopped: the
    # only evidence the failure handler has that the installed files are a
    # version that runs. A run's replace journal cannot see a tree an earlier
    # failed run half-replaced and nobody restored; such a backend does not
    # answer here, so it is never started again below (review F1). Prints
    # nothing, never throws, decides nothing on the success path. Skipped
    # with RestartService=0, which never starts the backend anyway.
    if ($RestartService -ne '0') {
      $backendAnsweredBeforeStop = Test-BackendAnswersNow -HealthUrl $resolvedBackendHealthUrl
    }
    Stop-Pm2App -Pm2Command $pm2Command -Name $Pm2AppName -Pm2Home $resolvedPm2Home

    # THE BACKEND IS DOWN FROM HERE, AND THE MUTATION WINDOW FOLLOWS. From the
    # backup through the health check, ANY exception -- a failed backup, a
    # failed extract, a mid-swap failure inside Update-ReplaceDirs/
    # Update-Plugins, a failed F22/hash assertion, a failed migration, a
    # failed pm2 restart, or a failed healthcheck (raised as an exception
    # below, deliberately, so it flows through this SAME handler instead of a
    # second, easily-forgotten copy of this logic) -- is caught by the single
    # handler at the bottom of this block, which decides on ONE recorded fact,
    # $replaceJournal.Replaced (set right before the first write to a live
    # path, never guessed from the step):
    #   - nothing replaced: this run changed nothing, so -- if the backend
    #     answered right before the stop above -- it is started again the way
    #     step 7 starts it, and the operator is told the backend's state
    #     (Start-BackendAfterUnappliedUpgrade). Before this, a failed backup
    #     left the site down with no word (#6079);
    #   - replaced: the handler stops pm2 (a broken deployment must not be left
    #     running; Stop-Pm2App tolerates pm2 already being stopped, which is
    #     the normal case for every failure point except a failed healthcheck)
    #     and prints the restore block. It never starts the backend.
    # Either way it rethrows: nothing after the stop may fail without telling
    # the operator the state of the backend.
    try {
      Write-Info '=== Step 3/8: back up current install ==='
      $backupPath = New-TimestampedBackup -RootDir $resolvedRoot -BackupRoot $resolvedBackupRoot -RelativePaths $BackupPaths
      Write-Host "BACKUP_PATH=$backupPath"

      Write-Info '=== Step 4/8: extract + replace runtime paths ==='
      $stagingBase = Resolve-StagingBase -Candidate $StagingRoot
      $extractRoot = New-ShortTempDirectory -Prefix 'mspui' -BaseRoot $stagingBase
      Write-Info "Staging extract root: $extractRoot"
      try {
        Expand-UpgradePackage -ArchivePath $resolvedArchive -TargetDir $extractRoot
        $packageRoot = Resolve-PackageRoot -ExtractRoot $extractRoot
        Write-Info "Extracted package root: $packageRoot"

        Prepare-WebDistForUpgrade -PackageRoot $packageRoot -RootDir $resolvedRoot -RelativeDirs $ReplaceDirs
        Update-ReplaceDirs -PackageRoot $packageRoot -RootDir $resolvedRoot -RelativeDirs $ReplaceDirs -Journal $replaceJournal
        Update-Plugins -PackageRoot $packageRoot -RootDir $resolvedRoot -Journal $replaceJournal

        Write-Info '=== Step 5/8: assert must-exist files (F22 tripwire) + per-file hash verification ==='
        Assert-MustExistFiles -RootDir $resolvedRoot -RelativePaths $MustExistManifest | Out-Null
        Write-Info 'Must-exist manifest: OK, all files present'
        $verifiedFileCount = Assert-PluginTreesMatchPackage -PackageRoot $packageRoot -RootDir $resolvedRoot
        Write-Info "Plugin hash verification: OK ($verifiedFileCount files checked)"
        $excludedCheckedCount = Assert-NoNodeModulesContentLeaked -PackageRoot $packageRoot -RootDir $resolvedRoot
        Write-Info "Plugin node_modules leak check: OK ($excludedCheckedCount excluded package files checked)"
        Write-PluginLibFileCountReport -PackageRoot $packageRoot -RootDir $resolvedRoot
      } finally {
        Remove-Item -LiteralPath $extractRoot -Recurse -Force -ErrorAction SilentlyContinue
      }

      Write-Info '=== Step 6/8: run migrations ==='
      Set-Location $resolvedRoot
      $migrationExit = 'skipped'
      if ($RunMigrations -ne '0') {
        if (-not (Test-Path -LiteralPath $resolvedEnvFile -PathType Leaf)) {
          throw "ENV_FILE_MISSING: $resolvedEnvFile"
        }
        $importedCount = Import-AppEnvFile -EnvFile $resolvedEnvFile
        Write-Info "Loaded $importedCount vars from $resolvedEnvFile (migration/restart/healthcheck inherit these)"

        $migratePath = Join-Path $resolvedRoot 'packages\core-backend\dist\src\db\migrate.js'
        if (-not (Test-Path -LiteralPath $migratePath -PathType Leaf)) {
          throw "MIGRATE_ENTRYPOINT_MISSING: $migratePath"
        }
        Invoke-CheckedCommand "Run database migrations ($migratePath)" { node $migratePath }
        $migrationExit = 0
      } else {
        Write-Info 'RunMigrations=0: skipped'
      }

      Write-Info '=== Step 7/8: restart pm2 + healthcheck (backend direct first, then nginx) ==='
      $backendStartedVia = 'skipped (RestartService=0)'
      $restartT0 = $null
      if ($RestartService -ne '0') {
        # T0 (R67): the post-restart gate below accepts only a plugin-loaded
        # line pm2 stamped at or after this instant.
        $restartT0 = Get-Date
        # 'pm2-restart', or 'scheduled-task' on a pm2-runtime host whose
        # runtime exited after the stop (R59). Throws on anything else, into
        # the handler below -- an R67 gate with its own exit code and the
        # maintenance flag kept. Either way the SAME health polling follows.
        $backendStartedVia = Start-BackendWithRestartGates -Pm2Command $pm2Command -Name $Pm2AppName -Pm2Home $resolvedPm2Home -ScheduledTaskName $Pm2ScheduledTaskName -Since $restartT0 -TaskIdleTimeoutSec $ScheduledTaskIdleTimeoutSec -BackendPort (Get-UrlPort -Url $resolvedBackendHealthUrl)
      } else {
        Write-Info 'RestartService=0: skipped'
      }

      $pluginLoad = $null
      $backendHealth = [pscustomobject]@{ Ok = $true; Attempt = 0; StatusCode = $null; Body = 'skipped (RestartService=0)' }
      $health = [pscustomobject]@{ Ok = $true; Attempt = 0; StatusCode = $null; Body = 'skipped (RestartService=0)' }
      if ($RestartService -ne '0') {
        # THE ORDER BELOW IS LOAD-BEARING (r29, 2026-09-11). The maintenance gate
        # makes nginx answer 503 to everything under /api/ -- this script's own
        # nginx healthcheck included. Probing nginx first meant 12 x 503 and an
        # exit -1 on an upgrade whose backend had been healthy the whole time.
        # So: prove the backend is up by talking to it DIRECTLY (no nginx in the
        # path, so the gate cannot answer for it), only then drop the gate, and
        # only then probe through nginx -- which now also proves the gate is
        # really down, because a 200 through /api/ is impossible while it is up.
        $backendHealth = Wait-ForHealthOk -HealthUrl $resolvedBackendHealthUrl -Attempts $HealthcheckAttempts -DelaySec $HealthcheckDelaySec -Label 'Backend-direct healthcheck'
        if ($backendHealth.Ok) {
          Write-Info "Backend answered directly on attempt $($backendHealth.Attempt) ($resolvedBackendHealthUrl)"
          if (Test-Pm2UsesMachinePipe) {
            # R67 round 1 listener-age gate, both paths: the process answering
            # must have started at or after T0 (Windows; throws, flag kept).
            Assert-BackendListenerStartedSince -BackendHealthUrl $resolvedBackendHealthUrl -Since $restartT0
            # R67 scheduled-task gate: a backend started by the task must not be
            # hosted by a pm2 Daemon.js (Windows; throws, flag kept).
            if ($backendStartedVia -eq 'scheduled-task') {
              Assert-BackendNotUnderStrayDaemon -BackendHealthUrl $resolvedBackendHealthUrl
            }
          }
          # R67 POST-RESTART gate: the health URL can answer before the
          # plugins load. The maintenance gate drops only after this.
          $pluginLoad = Wait-PluginLoadedSince -LogPathCandidate $BackendOutLogPath -RootDir $resolvedRoot -AppName $Pm2AppName -Since $restartT0 -TailMB $RestartLogTailMB -TimeoutSec $PluginLoadTimeoutSec
          if ($pluginLoad.Ok) {
            Write-Info "Post-restart gate: $($pluginLoad.LogPath) shows 'Plugin loaded: plugin-integration-core' stamped $($pluginLoad.Stamp), at or after T0 $($restartT0.ToString('yyyy-MM-ddTHH:mm:ss')); dropping the maintenance gate before the nginx probe"
            Remove-MaintenanceFlag -FlagPath $maintenanceFlagPath | Out-Null
            $health = Wait-ForHealthOk -HealthUrl $HealthUrl -Attempts $HealthcheckAttempts -DelaySec $HealthcheckDelaySec -Label 'Nginx healthcheck'
          } else {
            $pluginGateMessage = Register-RestartGateFailure -Code 'PLUGIN_LOAD_NOT_CONFIRMED' -ExitCode 22 -Detail "$($pluginLoad.Reason) (T0 $($restartT0.ToString('yyyy-MM-ddTHH:mm:ss')), waited $($PluginLoadTimeoutSec)s after the backend answered directly; the nginx probe was never attempted)"
            Write-Err "$pluginGateMessage. The maintenance flag stays up."
            $health = [pscustomobject]@{ Ok = $false; Attempt = 0; StatusCode = $null; Body = 'not attempted (plugin load not confirmed)' }
          }
        } else {
          $health = [pscustomobject]@{ Ok = $false; Attempt = 0; StatusCode = $null; Body = 'not attempted (the backend never answered directly)' }
        }
      }
      Write-PluginsSummary -RootDir $resolvedRoot

      # With no home resolved, this script sets none and every pm2 call
      # inherits the process environment as it is at that moment -- and step
      # 6 (RunMigrations=1) imports docker/app.env into it. If that file sets
      # PM2_HOME, the step 7 pm2 calls ran under it while the step 2 stop did
      # not (the pre-existing behaviour); the report must not claim "not set".
      if ([string]::IsNullOrWhiteSpace($resolvedPm2Home) -and -not [string]::IsNullOrWhiteSpace($env:PM2_HOME)) {
        $pm2HomeReport = "not set by this script; from step 6 on, pm2 calls inherited PM2_HOME=$($env:PM2_HOME) imported from $resolvedEnvFile (the step 2 stop ran without it)"
      }

      Write-Info '=== Step 8/8: final report ==='
      Write-Host ''
      Write-Host '===== multitable-onprem-package-upgrade-inplace: final report ====='
      Write-Host "package:          $packageBaseName"
      Write-Host "backup path:      $backupPath"
      Write-Host "migration exit:   $migrationExit"
      Write-Host "pm2 home:         $pm2HomeReport (source: $($pm2HomeResolution.Source))"
      Write-Host "backend started:  $backendStartedVia"
      Write-Host "backend health:   $(if ($backendHealth.Ok) { 'OK' } else { 'FAILED' }) (attempt=$($backendHealth.Attempt), url=$resolvedBackendHealthUrl)"
      if ($null -ne $pluginLoad) {
        Write-Host "plugin loaded:    $(if ($pluginLoad.Ok) { 'OK' } else { 'NOT CONFIRMED' }) (Plugin loaded: plugin-integration-core after T0; log=$($pluginLoad.LogPath))"
      }
      Write-Host "health:           $(if ($health.Ok) { 'OK' } else { 'FAILED' }) (attempt=$($health.Attempt), status=$($health.StatusCode))"
      Write-Host "maintenance flag: $maintenanceFlagPath ($(if ($null -ne $script:RestartGateFailure) { 'KEPT - a restart gate failed; remove it by hand only once the backend is confirmed serving' } elseif (Test-Path -LiteralPath $maintenanceFlagPath) { 'STILL PRESENT - removed on exit; if the site keeps answering 503, delete it by hand' } else { 'removed' }))"
      # "(removed)" above says the file is gone; it does NOT say anyone was
      # reading it. This line is the only place the operator learns whether the
      # window was actually shielded on THIS host.
      Write-Host "maintenance gate: $maintenanceGate (probed $HealthUrl while the flag was up; NOT_WIRED = this nginx.conf never got the gate, the window was unshielded)"
      Write-Host ''
      Write-Host 'Next (do not skip these):'
      Write-Host '  1) Preflight:'
      Write-Host '       GET <base-url>/api/integration/stock-preparation/preflight'
      Write-Host '     Fix every listed blocker with its own fix.run until "ready": true.'
      Write-Host '  2) Acceptance bootstrap (env-only input, see script header for full list):'
      Write-Host '       node scripts/ops/stock-prep-acceptance-bootstrap.mjs'
      Write-Host '     Requires MS_API, MS_TOKEN, MS_PROJECT_NO, MS_PACK_ID, MS_DATA_SOURCE_ID,'
      Write-Host '     MS_EXTERNAL_SYSTEM_ID set in the environment beforehand.'
      Write-Host '===================================================================='

      if (-not $backendHealth.Ok) {
        throw "BACKEND_HEALTHCHECK_FAILED after $HealthcheckAttempts attempts against $resolvedBackendHealthUrl (the nginx probe was never attempted)"
      }
      if (($null -ne $pluginLoad) -and (-not $pluginLoad.Ok)) {
        throw $pluginGateMessage
      }
      if (-not $health.Ok) {
        throw "HEALTHCHECK_FAILED after $HealthcheckAttempts attempts against $HealthUrl"
      }
    } catch {
      Write-Err $_.Exception.Message
      if (-not $replaceJournal.Replaced) {
        # This run replaced nothing: start the backend again if it answered
        # right before the step 2 stop (otherwise, or with RestartService=0,
        # say it is down, why, and how to start it), report its state, and
        # fail the run. Never throws.
        $null = Start-BackendAfterUnappliedUpgrade -Pm2Command $pm2Command -Name $Pm2AppName -Pm2Home $resolvedPm2Home -ScheduledTaskName $Pm2ScheduledTaskName -RestartService $RestartService -BackendAnsweredBeforeStop $backendAnsweredBeforeStop -BackendHealthUrl $resolvedBackendHealthUrl -HealthcheckAttempts $HealthcheckAttempts -HealthcheckDelaySec $HealthcheckDelaySec -MaintenanceFlagPath $maintenanceFlagPath -BackupRoot $resolvedBackupRoot -TaskIdleTimeoutSec $ScheduledTaskIdleTimeoutSec
        throw
      }
      # Get-Pm2ScheduledTask never throws, so it cannot keep the stop or the
      # restore block below from running. Looked up first: a pm2-runtime host
      # (exactly one such task) also gets its daemon killed after the stop.
      $restoreTaskName = ''
      $restoreTaskPath = '\'
      $restoreTask = Get-Pm2ScheduledTask -TaskName $Pm2ScheduledTaskName
      if ($null -ne $restoreTask) {
        $restoreTaskName = [string]$restoreTask.TaskName
        $restoreTaskPath = Get-ScheduledTaskPathOrRoot -Task $restoreTask
      }
      try {
        # R67 round 1: after a restart gate the stop is enough -- `pm2 kill`
        # goes through the machine-wide pipe and, after exit 23, would hit the
        # stray daemon hosting the new backend (runbook section 3 item 8).
        Stop-Pm2App -Pm2Command $pm2Command -Name $Pm2AppName -Pm2Home $resolvedPm2Home -AfterFailure -KillDaemonAfterStop:(($null -ne $restoreTask) -and ($null -eq $script:RestartGateFailure))
      } catch {
        Write-Err "pm2 stop itself failed while handling the error above: $($_.Exception.Message)"
      }
      Write-RestoreBlock -BackupPath $backupPath -RootDir $resolvedRoot -ReplacedRelativePaths $restoredRelativePaths -Pm2AppName $Pm2AppName -MaintenanceFlagPath $maintenanceFlagPath -Pm2Home $resolvedPm2Home -ScheduledTaskName $restoreTaskName -ScheduledTaskPath $restoreTaskPath -BackedUpRelativePaths $BackupPaths -OverlaidRelativePaths $overlaidRelativePaths -MaintenanceFlagKept:($null -ne $script:RestartGateFailure)
      throw
    }
  } catch {
    # R67: a run in which an R67 restart gate fired exits with that gate's own
    # code (20-23, see EXIT CODES in the header) instead of 1 -- also when the
    # gate fired inside the failure handler's start of an unapplied upgrade
    # after another error (#6412 review finding 4): the flag is kept then too,
    # and exit 1 promises the pre-R67 flag handling. The original error was
    # already printed by the handler. Every other error is rethrown exactly as
    # before (exit 1).
    if ($null -ne $script:RestartGateFailure) {
      $restartGateExit = [int]$script:RestartGateFailure.ExitCode
    } else {
      throw
    }
  } finally {
    # Unconditional EXCEPT after an R67 restart gate (judge M1, #6079 G1): the
    # backend was not confirmed serving, so the flag stays up and the site
    # keeps answering 503 until an operator has checked it by hand. Otherwise
    # Remove-MaintenanceFlag is idempotent, so the success path (which drops
    # the gate earlier, right after the post-restart gate) and this net cannot
    # fight each other. A maintenance flag that outlives the script for any
    # other reason is a site-wide 503 nobody is watching for.
    if ($null -ne $script:RestartGateFailure) {
      Write-Err ("MAINTENANCE_FLAG_KEPT: {0} stopped this run, so {1} stays in place. Remove it by hand only after the backend answers directly and its out log shows 'Plugin loaded: plugin-integration-core' after the restart: Remove-Item -LiteralPath {2} -Force" -f $script:RestartGateFailure.Code, $maintenanceFlagPath, (ConvertTo-PsSingleQuotedLiteral -Value $maintenanceFlagPath))
    } else {
      Remove-MaintenanceFlag -FlagPath $maintenanceFlagPath | Out-Null
    }
  }
  if ($restartGateExit -ne 0) {
    Write-Err ("RESTART_GATE_FAILED exit={0}: {1}" -f $restartGateExit, $script:RestartGateFailure.Message)
    exit $restartGateExit
  }
}
