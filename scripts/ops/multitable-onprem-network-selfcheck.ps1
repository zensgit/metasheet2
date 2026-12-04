<#
.SYNOPSIS
  On-prem network / security-gateway self-check (issue #6868).

.DESCRIPTION
  Run this from the machine the customer's people actually use (the client LAN, so the request
  crosses the customer's gateway), and again on the server itself or over a tunnel that bypasses
  the gateway. Compare the two result sets: a check that FAILs only on the LAN path is the
  gateway, not the application.

  Why this exists: a customer security gateway between the LAN and the server was observed to
  (a) reset a native DELETE, (b) reset any request whose body contains script-like or SQL-like
  text, and (c) rewrite 4xx/5xx JSON into NUL-padded text/html. Every check below is either
  public or side-effect free, so nothing is read or written in customer data.

  PASS RULE (deliberate, see the review on #6868): an unauthenticated request that receives the
  server's own 401 JSON has already proved "reached the server, was not reset" and PASSES.
  MULTITABLE_SELFCHECK_TOKEN is optional and only adds the authenticated business-path check.

  Bash counterpart: multitable-onprem-network-selfcheck.sh. No Node needed.

  Output: one line per check
    PASS|FAIL|SKIP|WARN <id> <name> status=<code> <reason>
  where status=0 means "no HTTP response arrived". A FAIL is followed by a HINT line naming the
  numbered item in the "network / gateway requirements" section (Chinese title in the doc) of
  docs/deployment/multitable-windows-onprem-easy-start-20260319.md.

  Base URL, host, IP, port and token are never printed. Reasons are a fixed ASCII vocabulary.

  Exit code: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.
  Check 0 (health) without any response does NOT stop the run: the remaining checks then tell an
  operator whether anything at all gets through, and the output says the run is unreliable.

  Works on Windows PowerShell 5.1 (System.Net.Http.HttpClient reads the status code and the raw
  response bytes even for 4xx/5xx) and on pwsh 7. Written in ASCII only: Windows PowerShell 5.1
  reads a BOM-less .ps1 as the ANSI code page, so a stray non-ASCII character would corrupt it.

.PARAMETER BaseUrl
  Application front door to check: the address people type in the browser, scheme + host +
  optional port only (no path, query, credentials or fragment). Required unless -SelfTest.

.PARAMETER SelfTest
  Run against the loopback front door of this machine instead (default http://127.0.0.1). Use it
  on the server to prove the script and the server agree, then run again from the client LAN and
  compare. Only a loopback base URL is accepted in this mode.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\multitable-onprem-network-selfcheck.ps1 -BaseUrl http://app.example

.EXAMPLE
  $env:MULTITABLE_SELFCHECK_TOKEN = '<token>'
  .\multitable-onprem-network-selfcheck.ps1 -BaseUrl http://app.example
  Remove-Item Env:MULTITABLE_SELFCHECK_TOKEN

.EXAMPLE
  .\multitable-onprem-network-selfcheck.ps1 -SelfTest
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$BaseUrl,

  [switch]$SelfTest,

  [switch]$Help
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:TokenEnvName = 'MULTITABLE_SELFCHECK_TOKEN'
$script:DefaultSelfTestBaseUrl = 'http://127.0.0.1'
$script:ReservedPathPrefix = '/api/__multitable_network_selfcheck__'
$script:RequestTimeoutSeconds = 10
# A genuine JSON error envelope is ~100 bytes. Anything at or above this is padding, not a body.
$script:MaxErrorBodyBytes = 4096
$script:DocAnchor = 'docs/deployment/multitable-windows-onprem-easy-start-20260319.md section 9a (network / gateway requirements)'

$script:TargetBaseUrl = ''
$script:Token = ''
$script:RunId = ''
$script:PassCount = 0
$script:FailCount = 0
$script:WarnCount = 0
$script:SkipCount = 0
$script:HealthHadResponse = $false
$script:SentIds = New-Object System.Collections.ArrayList
$script:RespIds = New-Object System.Collections.ArrayList
$script:SummaryPrinted = $false

function Show-Usage {
  Write-Output @'
Usage: multitable-onprem-network-selfcheck.ps1 -BaseUrl <url>
       multitable-onprem-network-selfcheck.ps1 -SelfTest [-BaseUrl <loopback url>]

  -BaseUrl <url>  Application front door to check: the address people type in the browser,
                  scheme + host + optional port only (no path, query, credentials or
                  fragment). Required unless -SelfTest is given.
  -SelfTest       Run against the loopback front door of this machine instead
                  (default http://127.0.0.1). Use it on the server to prove the script and
                  the server agree, then run again from the client LAN and compare.
  -Help           Show this text.

Optional: set the environment variable MULTITABLE_SELFCHECK_TOKEN to enable check 7 (one
authenticated business-path GET). The token is never printed.

Exit code: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.
'@
}

function Exit-Usage {
  param([string]$Message)
  # A usage error is not a run: no SUMMARY line, because nothing was checked.
  $script:SummaryPrinted = $true
  [Console]::Error.WriteLine("ERROR $Message")
  Show-Usage | ForEach-Object { [Console]::Error.WriteLine($_) }
  exit 2
}

function Get-RandomHex {
  $bytes = New-Object 'byte[]' 16
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function New-RequestId {
  return ('selfcheck-{0}-{1}' -f $script:RunId, (Get-RandomHex))
}

# Strip whitespace and trailing slashes, and drop a trailing /api so callers can paste the API
# base they use elsewhere (http://host/api) without ending up on /api/api/health.
function ConvertTo-NormalizedBaseUrl {
  param([string]$Url)
  $value = $Url.Trim()
  while ($value.EndsWith('/')) { $value = $value.Substring(0, $value.Length - 1) }
  if ($value.EndsWith('/api')) { $value = $value.Substring(0, $value.Length - 4) }
  return $value
}

# Returns a short reason token when the base URL is unusable, $null when it is fine.
function Test-BaseUrlIssue {
  param([string]$Url)
  if ($Url -notmatch '^https?://[^/?#]+$') {
    if ($Url -notmatch '^https?://') { return 'scheme' }
    if ($Url -match '[?#]') { return 'path_not_allowed' }
    if ($Url -match '//[^/]*/') { return 'path_not_allowed' }
    return 'host_missing'
  }
  $authority = ($Url -replace '^https?://', '')
  if ($authority.Contains('@')) { return 'credentials_not_allowed' }
  $hostPart = ($authority -split ':', 2)[0]
  if ($hostPart -eq '' -or $hostPart -eq '[]') { return 'host_missing' }
  return $null
}

function Test-IsLoopbackBaseUrl {
  param([string]$Url)
  $authority = ($Url -replace '^https?://', '')
  $authority = ($authority -split '/', 2)[0]
  $hostPart = ($authority -split ':', 2)[0]
  return @('127.0.0.1', 'localhost', '::1', '[::1]') -contains $hostPart
}

function Test-HasNulByte {
  param([byte[]]$Bytes)
  foreach ($b in $Bytes) { if ($b -eq 0) { return $true } }
  return $false
}

# True when the body opens a JSON object/array, allowing a UTF-8 BOM and leading whitespace.
function Test-BodyIsJsonShape {
  param([byte[]]$Bytes)
  $index = 0
  if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) { $index = 3 }
  while ($index -lt $Bytes.Length) {
    $b = $Bytes[$index]
    if ($b -eq 0x20 -or $b -eq 0x09 -or $b -eq 0x0A -or $b -eq 0x0D) { $index++; continue }
    return ($b -eq 0x7B -or $b -eq 0x5B)
  }
  return $false
}

function Test-BodyStartsWithNul {
  param([byte[]]$Bytes)
  return ($Bytes.Length -gt 0 -and $Bytes[0] -eq 0)
}

function Get-BodyText {
  param([byte[]]$Bytes)
  $clean = New-Object 'byte[]' $Bytes.Length
  [Array]::Copy($Bytes, $clean, $Bytes.Length)
  for ($i = 0; $i -lt $clean.Length; $i++) { if ($clean[$i] -eq 0) { $clean[$i] = 0x20 } }
  return [System.Text.Encoding]::UTF8.GetString($clean)
}

# Content-Type and Content-Length live on HttpResponseMessage.Content.Headers, everything else on
# HttpResponseMessage.Headers. Ask both: asking only one silently loses the content-type check.
function Get-ResponseHeaderValue {
  param($Response, [string]$Name)
  if ($null -eq $Response) { return '' }
  foreach ($collection in @($Response.Headers, $Response.Content.Headers)) {
    if (-not $collection) { continue }
    foreach ($item in $collection) {
      if ($item.Key -ieq $Name) {
        $values = @($item.Value)
        if ($values.Count -gt 0) { return [string]$values[0] }
        return ''
      }
    }
  }
  return ''
}

function Test-ContentTypeIsJson {
  param($Response)
  $contentType = Get-ResponseHeaderValue -Response $Response -Name 'Content-Type'
  return ($contentType -match 'json')
}

function Get-ErrorCode {
  param([byte[]]$Bytes)
  $text = (Get-BodyText -Bytes $Bytes) -replace '\s', ''
  $match = [regex]::Match($text, '"error":\{[^{}]*"code":"([A-Za-z0-9_]+)"')
  if (-not $match.Success) { $match = [regex]::Match($text, '"code":"([A-Za-z0-9_]+)"') }
  if (-not $match.Success) { return '' }
  return $match.Groups[1].Value
}

function Get-FailureReason {
  param([System.Exception]$Exception)
  $current = $Exception
  while ($null -ne $current) {
    $typeName = $current.GetType().FullName
    if ($typeName -eq 'System.Threading.Tasks.TaskCanceledException') { return 'no_response_timeout' }
    $message = [string]$current.Message
    if ($message -match 'response ended prematurely|prematurely|forcibly closed|Connection reset|connection was closed|Error while copying content') {
      return 'no_response_connection_reset'
    }
    $current = $current.InnerException
  }
  return 'no_response_connection_failed'
}

# One HTTP request. Writes the outcome into $script:Probe (never to the console).
# System.Net.Http is not loaded by a default Windows PowerShell 5.1 session (pwsh 7 has it). Load
# it once, before the first HttpClient is constructed, and fail loudly rather than as a
# per-request type error that would be misread as "the network blocked everything".
function Initialize-HttpClientAssemblies {
  # .NET Framework builds older than 4.7 default to TLS 1.0/1.1 only, so an https front door that
  # requires TLS 1.2 would look like "no response". Add TLS 1.2 to whatever the host allows; never
  # remove a protocol, and never touch certificate validation.
  try {
    $tls12 = [System.Net.SecurityProtocolType]::Tls12
    # 0 is SystemDefault (.NET 4.7+): the OS already negotiates TLS 1.2 there, leave it alone.
    $current = [int][System.Net.ServicePointManager]::SecurityProtocol
    if ($current -ne 0 -and ($current -band [int]$tls12) -ne [int]$tls12) {
      [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor $tls12
    }
  } catch {
    # pwsh 7 / .NET Core ignores ServicePointManager for HttpClient; nothing to do there.
  }
  if ($null -ne ('System.Net.Http.HttpClient' -as [type])) { return }
  foreach ($assemblyName in @('System.Net.Http', 'System.Net.Http, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')) {
    try {
      [System.Reflection.Assembly]::LoadWithPartialName($assemblyName) | Out-Null
    } catch {
      # Next candidate.
    }
    if ($null -ne ('System.Net.Http.HttpClient' -as [type])) { return }
  }
  throw [System.InvalidOperationException]::new('System.Net.Http is unavailable in this PowerShell session')
}

function Invoke-Probe {
  param(
    [string]$Method,
    [string]$Path,
    [string]$Body,
    [bool]$WithAuth
  )

  $probe = @{
    Status = 0
    Result = 'no_response'
    RequestId = (New-RequestId)
    ResponseId = ''
    Response = $null
    Bytes = (New-Object 'byte[]' 0)
  }
  $script:SentIds.Add($probe.RequestId) | Out-Null

  # AllowAutoRedirect=$false: a redirect is a response to report, not a hop to follow, and
  # following one would make the check describe a different address than the one asked about.
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $false
  $handler.UseCookies = $false
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromSeconds($script:RequestTimeoutSeconds)
  try {
    $request = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::new($Method)), ($script:TargetBaseUrl + $Path)
    $request.Headers.TryAddWithoutValidation('X-Request-ID', $probe.RequestId) | Out-Null
    $request.Headers.TryAddWithoutValidation('Accept', 'application/json') | Out-Null
    if ($WithAuth -and $script:Token -ne '') {
      $request.Headers.TryAddWithoutValidation('Authorization', ('Bearer ' + $script:Token)) | Out-Null
    }
    if ($Method -ne 'GET') {
      $content = New-Object System.Net.Http.StringContent($Body, [System.Text.Encoding]::UTF8, 'application/json')
      $request.Content = $content
    }
    try {
      $response = $client.SendAsync($request).GetAwaiter().GetResult()
      $probe.Status = [int]$response.StatusCode
      try {
        $probe.Bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        $probe.Result = 'response'
        $probe.Response = $response
        $probe.ResponseId = (Get-ResponseHeaderValue -Response $response -Name 'X-Request-ID')
      } catch {
        # Headers arrived, the body was cut off: a reset in the middle of the response.
        $probe.Status = 0
        $probe.Result = 'no_response_body_interrupted'
        $probe.Bytes = (New-Object 'byte[]' 0)
      }
    } catch {
      $probe.Status = 0
      $probe.Result = (Get-FailureReason -Exception $_.Exception)
    } finally {
      if ($request) { $request.Dispose() }
    }
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }

  if ($probe.ResponseId -eq '') { $script:RespIds.Add('') | Out-Null } else { $script:RespIds.Add($probe.ResponseId) | Out-Null }
  $script:Probe = $probe
}

function Write-Record {
  param([string]$Id, [string]$Name, [string]$Verdict, [int]$Status, [string]$Reason)
  Write-Output ("{0} {1} {2} status={3} {4}" -f $Verdict, $Id, $Name, $Status, $Reason)
  switch ($Verdict) {
    'PASS' { $script:PassCount++ }
    'FAIL' { $script:FailCount++ }
    'WARN' { $script:WarnCount++ }
    'SKIP' { $script:SkipCount++ }
  }
}

function Write-Hint {
  param([string]$Item)
  Write-Output ("HINT item {0} -> see {1}" -f $Item, $script:DocAnchor)
}

# A response that arrived but was rewritten (NUL bytes, HTML, padding) is the error-page rule
# (item 3), whatever the check was probing; only a missing response points at the probed rule.
function Write-HintFor {
  param([string]$ProbedItem, [string]$Reason)
  if ($Reason -like 'body_*' -or $Reason -like 'content_type_*') {
    Write-Hint -Item '3'
  } else {
    Write-Hint -Item $ProbedItem
  }
}

# Shared verdict for checks 1-4, the "did the request reach the server" probes: any HTTP response
# whose body is JSON and carries no NUL byte proves it was neither reset nor rewritten.
function Get-TransportVerdict {
  param($Probe)
  if ($Probe.Result -ne 'response') { return 'no_response' }
  if (Test-HasNulByte -Bytes $Probe.Bytes) { return 'body_contains_nul' }
  if (-not (Test-BodyIsJsonShape -Bytes $Probe.Bytes)) { return 'body_not_json' }
  if (@(200, 201, 204, 400, 401, 403, 404, 405) -contains $Probe.Status) { return 'server_json_ok' }
  return 'unexpected_status_json_envelope'
}

function Invoke-CheckHealth {
  Invoke-Probe -Method 'GET' -Path '/api/health' -Body '' -WithAuth $false
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = 'no_response'
  if ($probe.Result -eq 'response') {
    $script:HealthHadResponse = $true
    if ($probe.Status -ge 200 -and $probe.Status -lt 300) {
      if (Test-HasNulByte -Bytes $probe.Bytes) {
        $reason = 'body_contains_nul'
      } elseif (-not (Test-BodyIsJsonShape -Bytes $probe.Bytes)) {
        $reason = 'body_not_json'
      } elseif ((Get-BodyText -Bytes $probe.Bytes) -notmatch '"ok"\s*:\s*(true|1)') {
        $reason = 'body_missing_ok_true'
      } else {
        $verdict = 'PASS'
        $reason = 'health_json_2xx'
      }
    } else {
      $reason = "unexpected_status_$($probe.Status)"
    }
  } else {
    $reason = $probe.Result
  }
  Write-Record -Id '0' -Name 'health' -Verdict $verdict -Status $probe.Status -Reason $reason
  if ($verdict -eq 'FAIL') { Write-Hint -Item '6' }
  if (-not $script:HealthHadResponse) {
    Write-Output 'NOTE check 0 received no response at all: the lines below describe one path to one address and are unreliable on their own. Run the same command on the server itself and compare.'
  }
}

function Invoke-CheckNativeDelete {
  Invoke-Probe -Method 'DELETE' -Path '/api/method-probe' -Body '' -WithAuth $true
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = Get-TransportVerdict -Probe $probe
  if ($reason -eq 'server_json_ok') {
    if ($probe.Status -eq 200) {
      if ((Get-BodyText -Bytes $probe.Bytes) -match '"method"\s*:\s*"DELETE"') {
        $verdict = 'PASS'
        $reason = 'delete_reached_server'
      } else {
        $reason = 'delete_response_missing_method'
      }
    } else {
      $verdict = 'PASS'
      $reason = "delete_reached_server_status_$($probe.Status)_json"
    }
  }
  Write-Record -Id '1' -Name 'native-delete' -Verdict $verdict -Status $probe.Status -Reason $reason
  if ($verdict -eq 'FAIL') { Write-HintFor -ProbedItem '1' -Reason $reason }
}

# HintItem: 2 for the body content rules (script / SQL text), 1 for the method rule (PATCH).
function Invoke-CheckTransport {
  param([string]$Id, [string]$Name, [string]$Method, [string]$Path, [string]$Body, [string]$HintItem)
  Invoke-Probe -Method $Method -Path $Path -Body $Body -WithAuth $true
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = Get-TransportVerdict -Probe $probe
  if ($reason -eq 'server_json_ok') {
    $verdict = 'PASS'
    $reason = ('{0}_reached_server_status_{1}_json' -f $Method.ToLowerInvariant(), $probe.Status)
  }
  Write-Record -Id $Id -Name $Name -Verdict $verdict -Status $probe.Status -Reason $reason
  if ($verdict -eq 'FAIL') { Write-HintFor -ProbedItem $HintItem -Reason $reason }
}

function Invoke-CheckErrorEnvelope {
  param([string]$ReservedPath)
  Invoke-Probe -Method 'GET' -Path $ReservedPath -Body '' -WithAuth $true
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = 'no_response'
  if ($probe.Result -eq 'response') {
    $reason = 'error_code_missing'
    if (-not (Test-ContentTypeIsJson -Response $probe.Response)) {
      $reason = 'content_type_not_json'
    } elseif (Test-BodyStartsWithNul -Bytes $probe.Bytes) {
      $reason = 'body_starts_with_nul'
    } elseif (Test-HasNulByte -Bytes $probe.Bytes) {
      $reason = 'body_contains_nul'
    } elseif ($probe.Bytes.Length -ge $script:MaxErrorBodyBytes) {
      $reason = "body_padded_$($probe.Bytes.Length)_bytes"
    } elseif (-not (Test-BodyIsJsonShape -Bytes $probe.Bytes)) {
      $reason = 'body_not_json'
    } else {
      $code = Get-ErrorCode -Bytes $probe.Bytes
      if ($code -eq 'UNAUTHORIZED' -or $code -eq 'NOT_FOUND') {
        $verdict = 'PASS'
        if (($probe.Status -eq 404 -and $code -eq 'NOT_FOUND') -or ($probe.Status -eq 401 -and $code -eq 'UNAUTHORIZED')) {
          $reason = "error_envelope_${code}_$($probe.Status)"
        } else {
          $reason = "error_envelope_${code}_status_$($probe.Status)"
        }
      } elseif ($code -eq '') {
        $reason = 'error_code_missing'
      } else {
        $reason = "error_code_$code"
      }
    }
  } else {
    $reason = $probe.Result
  }
  Write-Record -Id '5' -Name 'json-error-envelope' -Verdict $verdict -Status $probe.Status -Reason $reason
  if ($verdict -eq 'FAIL') { Write-Hint -Item '3' }
}

function Invoke-CheckBusinessPath {
  if ($script:Token -eq '') {
    Write-Record -Id '7' -Name 'business-path-auth-me' -Verdict 'SKIP' -Status 0 -Reason 'no_token_supplied'
    return
  }
  Invoke-Probe -Method 'GET' -Path '/api/auth/me' -Body '' -WithAuth $true
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = 'no_response'
  if ($probe.Result -eq 'response') {
    if ($probe.Status -ne 200) {
      $reason = "unexpected_status_$($probe.Status)"
    } elseif (Test-HasNulByte -Bytes $probe.Bytes) {
      $reason = 'body_contains_nul'
    } elseif (-not (Test-BodyIsJsonShape -Bytes $probe.Bytes)) {
      $reason = 'body_not_json'
    } else {
      $verdict = 'PASS'
      $reason = 'authenticated_json_200'
    }
  } else {
    $reason = $probe.Result
  }
  Write-Record -Id '7' -Name 'business-path-auth-me' -Verdict $verdict -Status $probe.Status -Reason $reason
  if ($verdict -eq 'FAIL') { Write-Hint -Item '6' }
}

# Check 6 reads the X-Request-ID every response above carried. Missing is a WARN, never a FAIL: a
# gateway may strip it and a server older than the X-Request-ID change does not send one.
function Invoke-CheckRequestId {
  $total = $script:SentIds.Count
  $present = 0
  $missing = 0
  for ($i = 0; $i -lt $total; $i++) {
    if ([string]$script:RespIds[$i] -eq '') { $missing++ } else { $present++ }
  }
  if ($present -eq 0) {
    Write-Record -Id '6' -Name 'request-id-passthrough' -Verdict 'WARN' -Status 0 -Reason 'x_request_id_header_missing'
    Write-Output ("HINT item 5 -> see {0} (pass X-Request-ID through, or this server predates it; this is a WARN and does not fail the run)" -f $script:DocAnchor)
    return
  }
  if ($missing -gt 0) {
    Write-Record -Id '6' -Name 'request-id-passthrough' -Verdict 'WARN' -Status 0 -Reason "x_request_id_missing_on_${missing}_of_${total}_responses"
    return
  }
  Write-Record -Id '6' -Name 'request-id-passthrough' -Verdict 'PASS' -Status 0 -Reason 'x_request_id_echoed'
}

function Write-Summary {
  if ($script:SummaryPrinted) { return }
  $script:SummaryPrinted = $true
  $code = 0
  if ($script:FailCount -gt 0) { $code = 1 }
  Write-Output ("SUMMARY pass={0} fail={1} warn={2} skip={3} exit={4}" -f $script:PassCount, $script:FailCount, $script:WarnCount, $script:SkipCount, $code)
}

if ($Help) {
  Show-Usage
  exit 0
}

# Bash-style flags are refused loudly rather than bound positionally into -BaseUrl.
if ($BaseUrl -eq '--selftest') {
  $SelfTest = $true
  $BaseUrl = $null
} elseif ($BaseUrl -like '--base-url*') {
  Exit-Usage 'use -BaseUrl <url> in PowerShell (or run the .sh script)'
}

if (-not $BaseUrl -and -not $SelfTest) {
  Exit-Usage '-BaseUrl is required (or use -SelfTest)'
}
if (-not $BaseUrl -and $SelfTest) {
  $BaseUrl = $script:DefaultSelfTestBaseUrl
}

$script:TargetBaseUrl = ConvertTo-NormalizedBaseUrl -Url $BaseUrl
$issue = Test-BaseUrlIssue -Url $script:TargetBaseUrl
switch ($issue) {
  'scheme' { Exit-Usage '-BaseUrl must be an absolute http(s) URL with a host' }
  'host_missing' { Exit-Usage '-BaseUrl must be an absolute http(s) URL with a host' }
  'path_not_allowed' { Exit-Usage '-BaseUrl must be scheme://host[:port] only, with no path, query or fragment' }
  'credentials_not_allowed' { Exit-Usage '-BaseUrl must not carry credentials' }
}
if ($SelfTest -and -not (Test-IsLoopbackBaseUrl -Url $script:TargetBaseUrl)) {
  Exit-Usage '-SelfTest only accepts a loopback base URL (127.0.0.1, localhost, ::1)'
}

$script:Token = ''
if ($null -ne $env:MULTITABLE_SELFCHECK_TOKEN) { $script:Token = [string]$env:MULTITABLE_SELFCHECK_TOKEN }
$script:RunId = Get-RandomHex
$script:Probe = $null

$mode = 'live'
if ($SelfTest) { $mode = 'selftest' }
$authState = 'anonymous'
if ($script:Token -ne '') { $authState = 'token' }
Write-Output ("multitable-onprem-network-selfcheck mode={0} auth={1}" -f $mode, $authState)

# One random reserved path for the whole run: it is a diagnostic namespace, never a route.
$reservedPath = $script:ReservedPathPrefix + '/' + (Get-RandomHex)

try {
  Initialize-HttpClientAssemblies
  Invoke-CheckHealth
  Invoke-CheckNativeDelete
  Invoke-CheckTransport -Id '2' -Name 'post-script-body' -Method 'POST' -Path $reservedPath -Body '{"value":"<script>alert(1)</script>","probe":true}' -HintItem '2'
  Invoke-CheckTransport -Id '3' -Name 'post-sql-body' -Method 'POST' -Path $reservedPath -Body '{"value":"'' OR 1=1; DROP TABLE x;--","probe":true}' -HintItem '2'
  Invoke-CheckTransport -Id '4' -Name 'patch-transport' -Method 'PATCH' -Path $reservedPath -Body '{"value":"network-selfcheck","probe":true}' -HintItem '1'
  Invoke-CheckErrorEnvelope -ReservedPath $reservedPath
  Invoke-CheckBusinessPath
  Invoke-CheckRequestId
} catch {
  # Never echo the exception: its message and stack carry the base URL. A fixed reason plus the
  # SUMMARY line is enough to report, and the exit code stays non-zero.
  Write-Record -Id '0' -Name 'internal-error' -Verdict 'FAIL' -Status 0 -Reason 'selfcheck_internal_error'
  Write-Output 'NOTE the self-check itself stopped early on an internal error. Report the SUMMARY line; the base URL and token are deliberately not printed.'
} finally {
  Write-Summary
}

if ($script:FailCount -gt 0) { exit 1 }
exit 0
