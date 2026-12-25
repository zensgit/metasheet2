param(
  [string]$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$Pm2AppName = 'metasheet-backend',
  [string]$Pm2Env = 'production',
  [string]$EnvFile = '',
  [string]$ExpectedEnvHash = '',
  [switch]$VerifyUpgradeConfig,
  [switch]$ReadUpgradeBackendPid,
  [switch]$VerifyStartedConfig,
  [ValidateSet('new', 'upgrade', 'rollback')]
  [string]$YidaActivation,
  [switch]$RestoreYidaDefaults,
  [int]$ExpectedBackendPid,
  [string]$RollbackYidaPush,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RetiredSensitiveEnvKeys = @(
  'METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED',
  'INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON'
)
$YidaSwitchKeys = @(
  'INTEGRATION_YIDA_OWNER_SEND_ENABLED',
  'INTEGRATION_YIDA_MULTI_TARGET_ENABLED',
  'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED',
  'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED',
  'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED',
  'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED',
  'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED'
)

# An upgrade passes on the values of the running backend, not these from the file.
# A difference must stop the upgrade, or the operator's edit is lost silently.
$SignInSettingKeys = @(
  'AUTH_SELF_REGISTRATION_ENABLED',
  'AUTH_TRUSTED_PROXY_COUNT'
)

$UpgradeConfigKeys = @(
  'DATABASE_URL',
  'SECRET_PROVIDER',
  'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGOPTIONS'
) + $SignInSettingKeys + $YidaSwitchKeys

function Resolve-RootDirPath {
  param([string]$Candidate)

  $trimmed = $Candidate.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    throw 'RootDir is empty after normalization'
  }

  if (-not (Test-Path -LiteralPath $trimmed)) {
    throw "RootDir does not exist: $trimmed"
  }

  return [System.IO.Path]::GetFullPath($trimmed)
}

$resolvedRoot = Resolve-RootDirPath -Candidate $RootDir
if ($EnvFile) { $EnvFile = (Resolve-Path -LiteralPath $EnvFile).ProviderPath }
Set-Location $resolvedRoot

function Resolve-AppEnvFile {
  param([string]$BaseDir)

  $candidates = @(
    (Join-Path $BaseDir 'app.env'),
    (Join-Path $BaseDir 'docker\app.env')
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }

  throw "Could not find app.env or docker\app.env under $BaseDir"
}

function Import-AppEnvFile {
  param([string]$EnvFile)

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
    $value = $parts[1].Trim()

    if ($value.Length -ge 2) {
      if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }

    Set-Item -Path ("Env:{0}" -f $name) -Value $value
  }
}

function Get-AppEnvKeySet {
  param([string]$EnvFile)

  $keys = @{}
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
    if (-not [string]::IsNullOrWhiteSpace($name)) {
      $keys[$name] = $true
    }
  }

  return $keys
}

function Clear-RetiredSensitiveEnvKeysAbsentFromFile {
  param(
    [string[]]$KeyNames,
    [hashtable]$EnvFileKeys
  )

  foreach ($key in $KeyNames) {
    if (-not $EnvFileKeys.ContainsKey($key)) {
      Remove-Item -Path ("Env:{0}" -f $key) -ErrorAction SilentlyContinue
    }
  }
}

function Add-PathEntryIfExists {
  param([string]$PathEntry)

  if ([string]::IsNullOrWhiteSpace($PathEntry) -or -not (Test-Path -LiteralPath $PathEntry)) {
    return
  }

  $currentPath = [Environment]::GetEnvironmentVariable('PATH', 'Process')
  $entries = @()
  if (-not [string]::IsNullOrWhiteSpace($currentPath)) {
    $entries = @($currentPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  }

  $alreadyPresent = $false
  foreach ($entry in $entries) {
    if ($entry.TrimEnd('\') -ieq $PathEntry.TrimEnd('\')) {
      $alreadyPresent = $true
      break
    }
  }

  if (-not $alreadyPresent) {
    $env:PATH = if ([string]::IsNullOrWhiteSpace($currentPath)) { $PathEntry } else { "$PathEntry;$currentPath" }
  }
}

function Get-WindowsToolPathCandidates {
  $candidates = @()
  $programFiles = [Environment]::GetEnvironmentVariable('ProgramFiles')
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')

  foreach ($base in @($programFiles, $programFilesX86, 'C:\Program Files', 'C:\Program Files (x86)')) {
    if (-not [string]::IsNullOrWhiteSpace($base)) {
      $candidates += (Join-Path $base 'nodejs')
    }
  }

  $npmBases = @($env:APPDATA, 'C:\Users\Administrator\AppData\Roaming')
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $npmBases += (Join-Path $env:USERPROFILE 'AppData\Roaming')
  }

  foreach ($base in $npmBases) {
    if (-not [string]::IsNullOrWhiteSpace($base)) {
      $candidates += (Join-Path $base 'npm')
    }
  }

  $systemRoot = if ([string]::IsNullOrWhiteSpace($env:SystemRoot)) { 'C:\Windows' } else { $env:SystemRoot }
  $candidates += @(
    (Join-Path $systemRoot 'System32'),
    $systemRoot
  )

  return $candidates | Select-Object -Unique
}

function Initialize-WindowsSystemToolPath {
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return
  }

  foreach ($candidate in Get-WindowsToolPathCandidates) {
    Add-PathEntryIfExists -PathEntry $candidate
  }
}

function Set-EnvIfMissing {
  param(
    [string]$Name,
    [string]$Value
  )

  if ([string]::IsNullOrWhiteSpace($Value)) {
    return
  }

  $current = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if ([string]::IsNullOrWhiteSpace($current)) {
    Set-Item -Path ("Env:{0}" -f $Name) -Value $Value
  }
}

function Initialize-WindowsSystemProfileEnv {
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return
  }

  $systemRoot = if ([string]::IsNullOrWhiteSpace($env:SystemRoot)) { 'C:\Windows' } else { $env:SystemRoot }
  $systemProfile = Join-Path $systemRoot 'System32\config\systemprofile'
  $profileRoot = if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $systemProfile } else { $env:USERPROFILE }
  New-Item -ItemType Directory -Force -Path $profileRoot | Out-Null

  Set-EnvIfMissing -Name 'USERPROFILE' -Value $profileRoot
  Set-EnvIfMissing -Name 'HOME' -Value $profileRoot

  $pathRoot = [System.IO.Path]::GetPathRoot($profileRoot)
  if (-not [string]::IsNullOrWhiteSpace($pathRoot)) {
    $homeDrive = $pathRoot.TrimEnd('\')
    $homePath = $profileRoot.Substring($homeDrive.Length)
    if (-not $homePath.StartsWith('\')) {
      $homePath = '\' + $homePath
    }
    Set-EnvIfMissing -Name 'HOMEDRIVE' -Value $homeDrive
    Set-EnvIfMissing -Name 'HOMEPATH' -Value $homePath
  }

  $pm2Home = if ([string]::IsNullOrWhiteSpace($env:PM2_HOME)) {
    Join-Path $profileRoot '.pm2'
  } else {
    $env:PM2_HOME
  }
  New-Item -ItemType Directory -Force -Path $pm2Home | Out-Null
  Set-EnvIfMissing -Name 'PM2_HOME' -Value $pm2Home
}

function Resolve-Pm2Command {
  param([string]$BaseDir)

  $localPm2 = Join-Path $BaseDir 'node_modules\.bin\pm2.cmd'
  if (Test-Path $localPm2) {
    return $localPm2
  }

  return 'pm2'
}

function ConvertTo-ComparablePath {
  param([string]$Candidate)

  if ([string]::IsNullOrWhiteSpace($Candidate)) {
    return ''
  }

  try {
    return ([System.IO.Path]::GetFullPath($Candidate).TrimEnd('\')).ToLowerInvariant()
  }
  catch {
    return $Candidate.Trim().TrimEnd('\').ToLowerInvariant()
  }
}

function Invoke-Pm2Inspection {
  param(
    [string]$Pm2Command,
    [string[]]$Arguments
  )

  $command = Get-Command -Name $Pm2Command -ErrorAction Stop
  # Windows PowerShell 5.1 turns redirected native stderr into NativeCommandError.
  # Inspection may report an absent app this way. Keep its exit code for the caller.
  $ErrorActionPreference = 'Continue'
  # PM2 writes UTF-8. Decoded with a Chinese console code page (936), an odd
  # number of Chinese characters swallows the closing quote and breaks the JSON.
  # A host without a usable console keeps its own encoding.
  $previousEncoding = $null
  try {
    $previousEncoding = [Console]::OutputEncoding
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  } catch { }
  try {
    $output = & $command @Arguments 2>$null
    $exitCode = $LASTEXITCODE
  } finally {
    if ($null -ne $previousEncoding) { try { [Console]::OutputEncoding = $previousEncoding } catch { } }
  }
  return [pscustomobject]@{ ExitCode = $exitCode; Output = $output }
}

function ConvertFrom-Pm2List {
  param([string]$Json, [string]$AppName)

  # An unreadable list says nothing about whether the app exists. Callers must
  # stop on this error and never delete or recreate the definition because of it.
  $failure = 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 list parse failed'
  $unchanged = "the existing PM2 definition was not changed by this check. Inspect 'pm2 jlist --silent' under the same account; its output can contain credentials"
  if (!$Json.StartsWith('[')) { throw "$failure (not a JSON list); $unchanged" }
  $parsed = $null
  # Node parses the list first, every time: PowerShell 7 accepts a truncated
  # list, and a list that lost its end must never look like a missing app.
  # PowerShell rejects names that differ only in case, but PM2 keeps every
  # spelling it has seen (SYSTEMDRIVE beside SystemDrive). Windows treats them
  # as one variable, so identical strings are merged.
  # Git Bash also uppercases PATH, TEMP and TMP and can change their values.
  # For those three keep the spelling that sorts first: Node on Windows passes
  # exactly that one to the app. Never choose between values of other settings.
  # PM2 7 also puts its own username field beside Windows USERNAME.
  # Other apps are dropped here so that their settings cannot block this one.
  $normalize = @'
try {
  const text = Buffer.from(require('node:fs').readFileSync(0, 'utf8').trim(), 'base64').toString('utf8')
  const target = process.argv[1].toLowerCase()
  const apps = JSON.parse(text).filter(app => String(app?.name).toLowerCase() === target)
  const system = new Set(['PATH', 'TEMP', 'TMP'])
  const conflicts = new Set()
  for (const app of apps) {
    const env = app.pm2_env
    if (env && Object.hasOwn(env, 'USERNAME')) delete env.username
    for (const view of [env, env?.env]) {
      if (!view) continue
      const seen = new Map()
      for (const name of Object.keys(view).sort()) {
        const key = name.toUpperCase()
        if (!seen.has(key)) {
          seen.set(key, name)
          continue
        }
        const kept = view[seen.get(key)]
        const strings = typeof kept === 'string' && typeof view[name] === 'string'
        if (strings && (view[name] === kept || system.has(key))) delete view[name]
        else conflicts.add(key)
      }
    }
  }
  const result = conflicts.size ? [...conflicts].sort().join(', ') : JSON.stringify(apps)
  process.stdout.write(Buffer.from(result).toString('base64'))
  process.exitCode = conflicts.size ? 3 : 0
} catch {
  process.exitCode = 2
}
'@
  $exitCode = -1
  # Under PowerShell 5.1 a Node warning on stderr would otherwise end the script.
  $ErrorActionPreference = 'Continue'
  try {
    # Keep the jlist (including process settings) off the command line and logs.
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Json))
    $reply = $encoded | & node -e $normalize $AppName 2>$null
    $exitCode = $LASTEXITCODE
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($reply))
    if ($exitCode -eq 0) { $parsed = $text | ConvertFrom-Json -ErrorAction Stop }
  } catch {
    # The original error can quote process settings. Report only the outcome.
    $exitCode = -1
  }
  # Names only: the values can be credentials.
  if ($exitCode -eq 3) {
    throw ("PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 settings conflict (names that differ only in case cannot be merged: $text); " +
      'the existing PM2 definition was not changed by this check. To recover, make sure app.env holds every setting the app needs, ' +
      "then in PowerShell, not Git Bash, under the same account, run 'pm2 delete $AppName' (use node_modules\.bin\pm2.cmd under the install root if it exists) " +
      'and start it again with attendance-onprem-start-pm2.ps1 and the same -RootDir and -EnvFile as this run')
  }
  if ($exitCode -ne 0) { throw "$failure; $unchanged" }
  return $parsed
}

function Get-Pm2AppProcess {
  param(
    [string]$Pm2Command,
    [string]$AppName
  )

  # Without --silent, the first call after a reboot prints the daemon banner
  # before the list, which would make a healthy cold start unreadable.
  $inspection = Invoke-Pm2Inspection -Pm2Command $Pm2Command -Arguments @('jlist', '--silent')
  if ($inspection.ExitCode -ne 0) {
    return $null
  }

  $json = ($inspection.Output | Out-String).Trim()
  $apps = ConvertFrom-Pm2List -Json $json -AppName $AppName
  return @($apps) | Where-Object { $_.name -eq $AppName } | Select-Object -First 1
}

function Test-Pm2AppMatchesTarget {
  param(
    [object]$App,
    [string]$ExpectedScriptPath,
    [string]$ExpectedCwd
  )

  if ($null -eq $App -or $null -eq $App.pm2_env) {
    return $false
  }

  $actualScriptPath = ConvertTo-ComparablePath -Candidate ([string]$App.pm2_env.pm_exec_path)
  $actualCwd = ConvertTo-ComparablePath -Candidate ([string]$App.pm2_env.pm_cwd)
  $expectedScript = ConvertTo-ComparablePath -Candidate $ExpectedScriptPath
  $expectedRoot = ConvertTo-ComparablePath -Candidate $ExpectedCwd

  return $actualScriptPath -eq $expectedScript -and $actualCwd -eq $expectedRoot
}

function Test-Pm2AppHasRetiredSensitiveEnvKey {
  param(
    [object]$App,
    [string[]]$KeyNames,
    [hashtable]$EnvFileKeys
  )

  if ($null -eq $App -or $null -eq $App.pm2_env) {
    return $false
  }

  foreach ($key in $KeyNames) {
    if ($EnvFileKeys.ContainsKey($key)) {
      continue
    }
    if ($null -ne $App.pm2_env.PSObject.Properties[$key]) {
      return $true
    }
  }

  return $false
}

function Test-RetiredSensitiveEnvKeyRetirementRequired {
  param(
    [string[]]$KeyNames,
    [hashtable]$EnvFileKeys
  )

  foreach ($key in $KeyNames) {
    if (-not $EnvFileKeys.ContainsKey($key)) {
      return $true
    }
  }

  return $false
}

function Start-Pm2App {
  param(
    [string]$Pm2Command,
    [string]$ConfigPath,
    [string]$AppName,
    [string]$EnvName
  )

  & $Pm2Command start $ConfigPath --only $AppName --env $EnvName --update-env
  if ($LASTEXITCODE -ne 0) {
    throw "pm2 start failed for $AppName"
  }
}

function Get-VerifiedPm2Target {
  try {
    # Suppress PM2's first-run banner so stdout remains a single JSON array.
    $inspection = Invoke-Pm2Inspection -Pm2Command $pm2Command -Arguments @('jlist', '--silent')
    if ($inspection.ExitCode -ne 0) { throw 'jlist failed' }
    $json = ($inspection.Output | Out-String).Trim()
  }
  catch {
    throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: unable to inspect the PM2 app'
  }
  $apps = @(ConvertFrom-Pm2List -Json $json -AppName $Pm2AppName | Where-Object { $_.name -eq $Pm2AppName })
  if (!$apps.Count) { return }
  if ($apps.Count -ne 1 -or $apps[0].name -cne $Pm2AppName -or
      !(Test-Pm2AppMatchesTarget -App $apps[0] -ExpectedScriptPath $expectedScriptPath -ExpectedCwd $resolvedRoot)) {
    throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 app is not uniquely bound to the install root'
  }
  return $apps[0]
}

# PM2 merges the entire CLI environment on --update-env. Only the running
# application's own settings may be used as the base for a YiDa activation.
function Get-Pm2PreservedSettings {
  param([object]$App, [switch]$Recreate)

  $application = $App.pm2_env.env
  if ($null -eq $application -or [string]::IsNullOrWhiteSpace($application.PM2_HOME) -or
      (ConvertTo-ComparablePath $application.PM2_HOME) -ne (ConvertTo-ComparablePath $env:PM2_HOME)) {
    throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: cannot confirm the PM2 application environment'
  }

  $settings = @{}
  foreach ($property in $application.PSObject.Properties) {
    $name = $property.Name
    if ($YidaSwitchKeys -contains $name -or $name -eq 'METASHEET_ONPREM_ENV_FILE') { continue }
    if ($RetiredSensitiveEnvKeys -contains $name -and !$envFileKeys.ContainsKey($name)) { continue }
    if ($property.Value -isnot [string]) {
      throw "PACKAGE_PM2_CONFIG_UNVERIFIED: invalid application setting $name"
    }
    $top = $App.pm2_env.PSObject.Properties[$name]
    if ($null -ne $top -and ($top.Value -isnot [string] -or $top.Value -cne $property.Value)) {
      throw "PACKAGE_PM2_CONFIG_MISMATCH: PM2 views disagree on $name"
    }
    # The pm2 command marks its own environment, and a restart hands the mark on to
    # the app. pm2-runtime, which a scheduled task runs, does not: there the mark
    # only appears with the restart of this activation. It is no setting of the site.
    if ($name -ceq 'PM2_USAGE' -and $property.Value -ceq 'CLI') { continue }
    # PM2 God.prepare generates a new UUID when delete/start replaces the
    # definition. Never replay that ID. Ordinary restarts still compare it.
    if ($Recreate -and $name -ceq 'unique_id' -and
        $property.Value -cmatch '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
      continue
    }
    $settings[$name] = $property.Value
  }
  # PM2 can retain an integration switch in the process view alone.
  foreach ($property in $App.pm2_env.PSObject.Properties) {
    if ($property.Name -like 'INTEGRATION_YIDA_*' -and $YidaSwitchKeys -notcontains $property.Name -and
        !$settings.ContainsKey($property.Name)) {
      throw "PACKAGE_PM2_CONFIG_UNVERIFIED: missing application setting $($property.Name)"
    }
  }
  return $settings
}

function Invoke-YidaActivation {
  param([hashtable]$Preserved, [switch]$Recreate)

  $command = Get-Command -Name $pm2Command -ErrorAction Stop
  $target = $Preserved.Clone()
  foreach ($name in $YidaSwitchKeys + @('METASHEET_ONPREM_ENV_FILE')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if ($null -ne $value) { $target[$name] = $value }
  }

  # Keep the existing PM2 shim resolution (including .cmd and .ps1).
  # Scope the replacement to this invocation even when the shim fails.
  $caller = [Environment]::GetEnvironmentVariables('Process')
  # PowerShell can coerce $null to an empty string, which .NET 9 keeps.
  $remove = [System.Management.Automation.Language.NullString]::Value
  try {
    foreach ($name in $caller.Keys) {
      if (!$target.ContainsKey($name)) { [Environment]::SetEnvironmentVariable($name, $remove, 'Process') }
    }
    foreach ($name in $target.Keys) {
      [Environment]::SetEnvironmentVariable($name, $target[$name], 'Process')
    }
    if ($Recreate) {
      & $command delete $Pm2AppName
      if ($LASTEXITCODE -ne 0) { throw 'pm2 delete failed while retiring test settings' }
      Start-Pm2App -Pm2Command $command.Source -ConfigPath $ecosystemConfig -AppName $Pm2AppName -EnvName $Pm2Env
    } else {
      & $command restart $Pm2AppName --update-env
      if ($LASTEXITCODE -ne 0) { throw 'pm2 restart failed during YiDa activation' }
    }
  } finally {
    foreach ($name in [Environment]::GetEnvironmentVariables('Process').Keys) {
      if (!$caller.Contains($name)) { [Environment]::SetEnvironmentVariable($name, $remove, 'Process') }
    }
    foreach ($name in $caller.Keys) {
      [Environment]::SetEnvironmentVariable($name, $caller[$name], 'Process')
    }
  }
}

function Assert-Pm2UpgradeConfiguration {
  param([switch]$RequireOnline, [switch]$BeforeActivation, [hashtable]$Preserved, [switch]$Recreate)

  $app = Get-VerifiedPm2Target
  if ($BeforeActivation -and (Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash -ne $ExpectedEnvHash) {
    throw 'PACKAGE_CONFIG_CHANGED: selected app.env changed before PM2 activation'
  }
  if ($BeforeActivation -and $YidaActivation -eq 'new') {
    if ($null -ne $app) { throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 app already exists for a fresh installation' }
    return
  }
  if (!$RequireOnline -and !$ReadUpgradeBackendPid -and !(Test-Path -LiteralPath $expectedScriptPath -PathType Leaf)) {
    if ($null -ne $app) { throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 app already exists for a fresh installation' }
    return
  }
  if ($null -eq $app -or $app.pm2_env.status -cne 'online') {
    throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: expected one online backend bound to the install root'
  }

  if ($BeforeActivation -and $ExpectedBackendPid -and $app.pid -ne $ExpectedBackendPid) {
    throw 'PACKAGE_PM2_CONFIG_MISMATCH: backend changed since the selected configuration was verified'
  }
  $bound = $app.pm2_env.env.METASHEET_ONPREM_ENV_FILE
  $top = $app.pm2_env.METASHEET_ONPREM_ENV_FILE
  $otherFile = @(@($bound, $top) | Where-Object { $null -ne $_ -and $_ -ine $envFile }).Count
  foreach ($key in $UpgradeConfigKeys) {
    # Only the seven approved values can differ between preflight and activation.
    if ($BeforeActivation -and $YidaSwitchKeys -contains $key) { continue }
    $fileValue = [Environment]::GetEnvironmentVariable($key, 'Process')
    $properties = @($app.pm2_env.PSObject.Properties[$key])
    if ($null -ne $app.pm2_env.env) { $properties += $app.pm2_env.env.PSObject.Properties[$key] }
    $values = @($properties | Where-Object { $null -ne $_ })
    # PM2 merges --update-env. Rollback can only reset an originally absent switch
    # to the literal string 'false'. Check BOTH PM2 views, never relax database keys.
    $isSwitch = $YidaSwitchKeys -contains $key
    if ($isSwitch -and !$envFileKeys.ContainsKey($key) -and $null -eq $fileValue -and $values.Count) {
      $fileValue = 'false'
    }
    $isSignIn = $SignInSettingKeys -contains $key
    # Replacing the PM2 definition copies one of the two views, so a sign-in value must be in both.
    $needed = if ($isSignIn) { 2 } else { 1 }
    if (($values.Count -lt $needed -and $null -ne $fileValue) -or @($values | Where-Object {
      ($isSwitch -and $_.Value -isnot [string]) -or $_.Value -cne $fileValue
    }).Count) {
      $nextStep = ''
      if ($isSignIn) {
        # A restart would make the backend take this file with everything in it.
        if ($otherFile) { throw 'PACKAGE_PM2_CONFIG_MISMATCH: backend uses a different configuration file' }
        # PM2 keeps a value whose line was removed or left empty, so the file must state one.
        $default = if ($key -eq 'AUTH_TRUSTED_PROXY_COUNT') { '1' } else { 'false' }
        $nextStep = "; write the wanted value into the selected file, never an empty one (default: $default), restart the backend with attendance-onprem-start-pm2.ps1 and the same -RootDir and -EnvFile so that it takes the file, then start the upgrade again from its first step"
      }
      throw "PACKAGE_PM2_CONFIG_MISMATCH: $key differs between the selected file and the backend$nextStep"
    }
  }
  # An older backend may have no binding yet. Every verified new start must publish it.
  if (($RequireOnline -or $null -ne $bound -or $null -ne $top) -and
      ($bound -ine $envFile -or ($null -ne $top -and $top -ine $envFile))) {
    throw 'PACKAGE_PM2_CONFIG_MISMATCH: backend uses a different configuration file'
  }
  if ($BeforeActivation) { return $app }
  # Check both PM2 views before planning, migrating or writing the file.
  # An older upgrade target may still lack the binding required for rollback.
  if ($VerifyUpgradeConfig -and ($YidaActivation -eq 'upgrade' -or $RequireOnline)) {
    $null = Get-Pm2PreservedSettings -App $app
  }
  if ($null -ne $Preserved) {
    $actual = Get-Pm2PreservedSettings -App $app -Recreate:$Recreate
    # PSBase, because a setting named KEYS would otherwise answer with its value.
    $changed = @($actual.PSBase.Keys | Where-Object { !$Preserved.ContainsKey($_) }) + @($Preserved.PSBase.Keys | Where-Object { !$actual.ContainsKey($_) })
    if ($changed.Count) {
      throw "PACKAGE_PM2_CONFIG_MISMATCH: the set of application settings changed during activation: $($changed -join ', ')"
    }
    foreach ($name in $Preserved.PSBase.Keys) {
      if (!$actual.ContainsKey($name) -or $actual[$name] -cne $Preserved[$name]) {
        throw "PACKAGE_PM2_CONFIG_MISMATCH: setting outside the seven switches changed: $name"
      }
    }
  }
  Write-Host '[attendance-onprem-start-pm2] verified database configuration and seven YiDa settings against PM2'
  if ($ReadUpgradeBackendPid) {
    $backendPid = 0
    if (![int]::TryParse([string]$app.pid, [ref]$backendPid) -or $backendPid -le 0) {
      throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 backend PID is missing'
    }
    return $backendPid
  }
}

if ($DryRun -and !$RollbackYidaPush) { throw '-DryRun requires -RollbackYidaPush' }
if ($RollbackYidaPush) {
  if (!$envFile -or $VerifyUpgradeConfig -or $ReadUpgradeBackendPid) {
    throw 'YiDa rollback requires the original -EnvFile and a separate invocation'
  }
  $ExpectedEnvHash = (Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash
  # Require the running instance to confirm the exact selected file before restoring.
  $ExpectedBackendPid = & $PSCommandPath -RootDir $resolvedRoot -EnvFile $envFile -ExpectedEnvHash $ExpectedEnvHash -Pm2AppName $Pm2AppName -VerifyUpgradeConfig -VerifyStartedConfig -ReadUpgradeBackendPid
  $mode = if ($DryRun) { 'preview' } else { 'rollback' }
  $receipt = node (Join-Path $PSScriptRoot 'multitable-onprem-yida.mjs') $mode $resolvedRoot $envFile $ExpectedEnvHash $RollbackYidaPush
  if ($LASTEXITCODE -ne 0) { throw 'PACKAGE_YIDA_ROLLBACK_FAILED' }
  if ($DryRun) {
    Write-Host 'YiDa rollback checked; no files or processes changed'
    return
  }
  $ExpectedEnvHash = ($receipt | ConvertFrom-Json).hash
  $YidaActivation = 'rollback'
  $RestoreYidaDefaults = $true
  $VerifyStartedConfig = $true
}
if (!$envFile) { $envFile = Resolve-AppEnvFile -BaseDir $resolvedRoot }
if ($ExpectedEnvHash -and (Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash -ne $ExpectedEnvHash) {
  throw 'PACKAGE_CONFIG_CHANGED: selected app.env changed before PM2 configuration was read'
}
$envFileKeys = Get-AppEnvKeySet -EnvFile $envFile
if ($VerifyUpgradeConfig -or $VerifyStartedConfig) {
  $fallback = Join-Path $resolvedRoot 'docker\app.env'
  $fallbackKeys = if (Test-Path -LiteralPath $fallback -PathType Leaf) { Get-AppEnvKeySet -EnvFile $fallback } else { @{} }
  foreach ($key in $UpgradeConfigKeys) {
    if (!$envFileKeys.ContainsKey($key)) {
      if ($key -eq 'DATABASE_URL' -or $fallbackKeys.ContainsKey($key)) {
        throw "PACKAGE_CONFIG_INCOMPLETE: $key must be resolved explicitly in the selected app.env"
      }
      Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue
    }
  }
}
Import-AppEnvFile -EnvFile $envFile
if ($VerifyUpgradeConfig -or $VerifyStartedConfig) {
  if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
    throw 'PACKAGE_CONFIG_INCOMPLETE: DATABASE_URL is required in the selected app.env'
  }
  if ($env:SECRET_PROVIDER -and $env:SECRET_PROVIDER -cne 'env') {
    throw 'PACKAGE_CONFIG_UNVERIFIED: package apply requires DATABASE_URL from the env provider'
  }
}
Clear-RetiredSensitiveEnvKeysAbsentFromFile -KeyNames $RetiredSensitiveEnvKeys -EnvFileKeys $envFileKeys
Initialize-WindowsSystemToolPath
Initialize-WindowsSystemProfileEnv

$ecosystemConfig = Join-Path $resolvedRoot 'ecosystem.config.cjs'
if ($VerifyUpgradeConfig) {
  $expectedScriptPath = Join-Path $resolvedRoot 'packages\core-backend\dist\src\index.js'
  $pm2Command = Resolve-Pm2Command -BaseDir $resolvedRoot
  # Before the first dependency install, PM2 itself may not be available.
  if (!$ReadUpgradeBackendPid -and !(Test-Path -LiteralPath $expectedScriptPath -PathType Leaf) -and
      !(Get-Command -Name $pm2Command -ErrorAction SilentlyContinue)) { return }
  Assert-Pm2UpgradeConfiguration -RequireOnline:$VerifyStartedConfig
  return
}
# PM2 merges --update-env. A key missing before install must become
# effectively off again, even when PM2 retained the installed value.
if ($RestoreYidaDefaults) {
  foreach ($key in $YidaSwitchKeys) {
    if (!$envFileKeys.ContainsKey($key)) { Set-Item -LiteralPath "Env:$key" -Value 'false' }
  }
}
# Override inherited/configured values only after resolving the actual startup file.
$env:METASHEET_ONPREM_ENV_FILE = (Resolve-Path -LiteralPath $envFile).ProviderPath
if (-not (Test-Path $ecosystemConfig)) {
  throw "ecosystem.config.cjs not found under $resolvedRoot"
}

New-Item -ItemType Directory -Force -Path (Join-Path $resolvedRoot 'output\logs') | Out-Null

$pm2Command = Resolve-Pm2Command -BaseDir $resolvedRoot
$expectedScriptPath = Join-Path $resolvedRoot 'packages\core-backend\dist\src\index.js'
# Check the binding again before any verified restart or deletion. Ordinary
# startup retains its recovery path for stale definitions, but also stops when
# the PM2 list cannot be parsed.
$existingApp = if ($YidaActivation) {
  Assert-Pm2UpgradeConfiguration -BeforeActivation -RequireOnline:($YidaActivation -eq 'rollback')
} elseif ($VerifyStartedConfig) {
  Get-VerifiedPm2Target
} else {
  Get-Pm2AppProcess -Pm2Command $pm2Command -AppName $Pm2AppName
}

$preservedSettings = $null
$retire = $false
if ($YidaActivation -and $null -ne $existingApp) {
  $retire = Test-Pm2AppHasRetiredSensitiveEnvKey -App $existingApp -KeyNames $RetiredSensitiveEnvKeys -EnvFileKeys $envFileKeys
  $preservedSettings = Get-Pm2PreservedSettings -App $existingApp -Recreate:$retire
  Invoke-YidaActivation -Preserved $preservedSettings -Recreate:$retire
}
elseif ($null -ne $existingApp) {
  if (Test-Pm2AppHasRetiredSensitiveEnvKey -App $existingApp -KeyNames $RetiredSensitiveEnvKeys -EnvFileKeys $envFileKeys) {
    Write-Host "[attendance-onprem-start-pm2] deleting pm2 app definition for $Pm2AppName to retire sensitive/test-only env keys"
    & $pm2Command delete $Pm2AppName
    if ($LASTEXITCODE -ne 0) {
      throw "pm2 delete failed while retiring env keys for $Pm2AppName"
    }
    Start-Pm2App -Pm2Command $pm2Command -ConfigPath $ecosystemConfig -AppName $Pm2AppName -EnvName $Pm2Env
  }
  elseif (Test-Pm2AppMatchesTarget -App $existingApp -ExpectedScriptPath $expectedScriptPath -ExpectedCwd $resolvedRoot) {
    & $pm2Command restart $Pm2AppName --update-env
    if ($LASTEXITCODE -ne 0) {
      throw "pm2 restart failed for $Pm2AppName"
    }
  }
  else {
    Write-Host "[attendance-onprem-start-pm2] deleting stale pm2 app definition for $Pm2AppName before start"
    & $pm2Command delete $Pm2AppName
    if ($LASTEXITCODE -ne 0) {
      throw "pm2 delete failed for stale $Pm2AppName"
    }
    Start-Pm2App -Pm2Command $pm2Command -ConfigPath $ecosystemConfig -AppName $Pm2AppName -EnvName $Pm2Env
  }
}
else {
  $inspection = Invoke-Pm2Inspection -Pm2Command $pm2Command -Arguments @('describe', $Pm2AppName)
  if ($inspection.ExitCode -ne 0) {
    Start-Pm2App -Pm2Command $pm2Command -ConfigPath $ecosystemConfig -AppName $Pm2AppName -EnvName $Pm2Env
  }
  elseif ($VerifyStartedConfig) {
    throw 'PACKAGE_PM2_CONFIG_UNVERIFIED: PM2 describe disagrees with the app list'
  }
  else {
    if (Test-RetiredSensitiveEnvKeyRetirementRequired -KeyNames $RetiredSensitiveEnvKeys -EnvFileKeys $envFileKeys) {
      Write-Host "[attendance-onprem-start-pm2] pm2 jlist did not return $Pm2AppName; deleting existing pm2 app definition to retire sensitive/test-only env keys"
      & $pm2Command delete $Pm2AppName
      if ($LASTEXITCODE -ne 0) {
        throw "pm2 delete failed while retiring env keys for $Pm2AppName after jlist fallback"
      }
      Start-Pm2App -Pm2Command $pm2Command -ConfigPath $ecosystemConfig -AppName $Pm2AppName -EnvName $Pm2Env
    }
    else {
      Write-Host "[attendance-onprem-start-pm2] pm2 jlist did not return $Pm2AppName; falling back to restart"
      & $pm2Command restart $Pm2AppName --update-env
      if ($LASTEXITCODE -ne 0) {
        throw "pm2 restart failed for $Pm2AppName"
      }
    }
  }
}

if ($VerifyStartedConfig -or $YidaActivation) {
  Assert-Pm2UpgradeConfiguration -RequireOnline -Preserved $preservedSettings -Recreate:$retire
}
if ($ExpectedEnvHash -and (Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash -ne $ExpectedEnvHash) {
  throw 'PACKAGE_CONFIG_CHANGED: selected app.env changed during PM2 verification'
}

& $pm2Command save
if ($LASTEXITCODE -ne 0) {
  throw 'pm2 save failed'
}

Write-Host "[attendance-onprem-start-pm2] pm2 service is ready: $Pm2AppName"
