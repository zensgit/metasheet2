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
  server's own 401 JSON has already proved "reached the server, was not reset" and PASSES checks
  1-4. "The server's own" is proven by X-Request-ID: every request sends a fresh id and the server
  echoes exactly that value. A JSON answer carrying a different id came from another hop (a WAF
  JSON block page) and FAILs; a JSON answer with no id cannot be attributed and is a WARN.

  MULTITABLE_SELFCHECK_TOKEN is optional. It adds the authenticated business-path check 7, and it
  is what lets check 5 reach the server's JSON 404: without a token the global JWT gate answers
  401 before routing, so check 5 is then a WARN (404_not_exercised_without_token). Full acceptance
  of section 9a item 3 needs a run with the token.

  CHECK 5 PASS RULE: HTTP 404, a JSON content type, a response X-Request-ID equal to the id sent,
  error.code NOT_FOUND, and a body that is exactly what the server's JSON.stringify sends (see
  Test-BodyIsCompactJsonObject). Anything else is a FAIL, with one exception: an anonymous run that
  gets the login gate's clean 401 UNAUTHORIZED is a WARN. With a token, a 401 is a FAIL.

  SIGNOFF: the last line of every run is one of
    SIGNOFF checks1-5=PASS auth=token
    SIGNOFF checks1-5=NOT_MET auth=<anonymous|token> not_pass=<ids|none>
  It is PASS only when the run had a token and checks 1, 2, 3, 4 and 5 each printed PASS. fail=0
  alone is not a sign-off: a JSON block page without X-Request-ID leaves checks 1-3 at WARN with
  fail=0. The SIGNOFF line does not change the exit code.

  Redirects are never followed. A 3xx on check 0 stops the run (checks 1-7 SKIP) with a HINT to
  rerun with the address the browser ends up on: following it would test a different address.

  Bash counterpart: multitable-onprem-network-selfcheck.sh. No Node needed.

  Output: one line per check
    PASS|FAIL|SKIP|WARN <id> <name> status=<code> <reason>
  followed at the end by the SUMMARY line and the SIGNOFF line (above),
  where status=0 means "no HTTP response arrived". A FAIL (and a WARN on checks 1-5) is followed
  by a HINT line naming the numbered item in the "network / gateway requirements" section (Chinese title in the doc) of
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
  compare. Only a loopback base URL (127.0.0.1, localhost, [::1]) is accepted in this mode.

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
$script:HealthRedirected = $false
$script:Check5NotExercised = $false
$script:SentIds = New-Object System.Collections.ArrayList
$script:RespIds = New-Object System.Collections.ArrayList
$script:SummaryPrinted = $false
# Verdict per check id, read by the SIGNOFF line.
$script:CheckVerdicts = @{}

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
authenticated business-path GET) and let check 5 reach the JSON 404 (without it check 5 is a
WARN). The token is never printed.

The last line is SIGNOFF checks1-5=PASS|NOT_MET: PASS needs a token and checks 1-5 each PASS.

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
  $hostPart = Get-AuthorityHost -Authority $authority
  if ($hostPart -eq '' -or $hostPart -eq '[]') { return 'host_missing' }
  return $null
}

# Host part of host[:port]. A bracketed IPv6 literal ([::1]:8080) keeps its brackets and is cut at
# its closing bracket, not at its first colon. An unclosed bracket yields an empty host.
function Get-AuthorityHost {
  param([string]$Authority)
  if ($Authority.StartsWith('[')) {
    $close = $Authority.IndexOf(']')
    if ($close -lt 0) { return '' }
    return $Authority.Substring(0, $close + 1)
  }
  return ($Authority -split ':', 2)[0]
}

function Test-IsLoopbackBaseUrl {
  param([string]$Url)
  $authority = ($Url -replace '^https?://', '')
  $authority = ($authority -split '/', 2)[0]
  $hostPart = Get-AuthorityHost -Authority $authority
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

# PADDING RULE for check 5, applied identically by the bash script: the body must be one compact
# JSON object, the shape JSON.stringify produces:
#   - first byte '{' and last byte '}' (no BOM, nothing before or after the object);
#   - no CR, LF or TAB byte anywhere (JSON.stringify escapes those inside strings);
#   - no space byte outside a JSON string (a space inside a string value is content).
# NUL bytes and bodies of MaxErrorBodyBytes or more are rejected before this runs.
function Test-BodyIsCompactJsonObject {
  param([byte[]]$Bytes)
  if ($Bytes.Length -lt 2) { return $false }
  if ($Bytes[0] -ne 0x7B -or $Bytes[$Bytes.Length - 1] -ne 0x7D) { return $false }
  $inString = $false
  $escaped = $false
  foreach ($b in $Bytes) {
    if ($b -eq 0x0D -or $b -eq 0x0A -or $b -eq 0x09) { return $false }
    if ($inString) {
      if ($escaped) { $escaped = $false }
      elseif ($b -eq 0x5C) { $escaped = $true }
      elseif ($b -eq 0x22) { $inString = $false }
    } elseif ($b -eq 0x22) {
      $inString = $true
    } elseif ($b -eq 0x20) {
      return $false
    }
  }
  return (-not $inString)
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

# Check 5 validates the WHOLE body against the server's error envelope, exactly as the backend
# writes it (JSON.stringify of { ok: false, error: { code, message } }, keys in that order):
#   {"ok":false,"error":{"code":"<UPPER_SNAKE>","message":"<JSON string>"}}
# Same grammar as the bash script. A top-level-only "code", extra or missing keys, or JSON that does
# not parse do not match. \z, not $: .NET's $ also matches before a final newline.
$script:EnvelopePattern = '^\{"ok":false,"error":\{"code":"([A-Z][A-Z0-9_]{0,63})","message":"(?:[^"\\\x00-\x1F\x7F]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"\}\}\z'

# The exact bytes the server sends for an unmatched /api route
# (packages/core-backend/src/middleware/request-id.ts writeApiNotFound). Check 5 PASSes only on these
# bytes, compared as bytes: decoding would replace invalid UTF-8 with U+FFFD and hide the damage.
$script:Server404Body = [System.Text.Encoding]::ASCII.GetBytes('{"ok":false,"error":{"code":"NOT_FOUND","message":"API route not found"}}')

# Every byte printable ASCII (0x20-0x7E). The server's error envelopes are ASCII; a byte outside that
# range (broken or re-encoded UTF-8, a substituted character) was added on the way.
function Test-BodyIsPrintableAscii {
  param([byte[]]$Bytes)
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return $false }
  foreach ($b in $Bytes) { if ($b -lt 0x20 -or $b -gt 0x7E) { return $false } }
  return $true
}

function Test-BodyIsServer404 {
  param([byte[]]$Bytes)
  if ($null -eq $Bytes -or $Bytes.Length -ne $script:Server404Body.Length) { return $false }
  for ($i = 0; $i -lt $Bytes.Length; $i++) { if ($Bytes[$i] -ne $script:Server404Body[$i]) { return $false } }
  return $true
}

function Get-EnvelopeCode {
  param([byte[]]$Bytes)
  # Only ever called on printable-ASCII bytes, so this decoding cannot substitute anything.
  if (-not (Test-BodyIsPrintableAscii -Bytes $Bytes)) { return '' }
  $text = [System.Text.Encoding]::ASCII.GetString($Bytes)
  $match = [regex]::Match($text, $script:EnvelopePattern, [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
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
  $script:CheckVerdicts[$Id] = $Verdict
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

# Which section 9a item a FAIL on checks 1-4 points at.
#   - Checks 2/3 (script / SQL text in the body, ProbedItem 2): whatever came back instead of the
#     server's own answer (a reset, an HTML block page, a JSON block page) is content inspection,
#     item 2. The server never answers these probes with HTML.
#   - Checks 1/4 (native DELETE / PATCH, ProbedItem 1): a response that arrived but was rewritten
#     (NUL bytes, HTML, padding) is the error-page rule, item 3; a reset, or another hop answering
#     instead of the server, is the method rule, item 1.
function Write-HintFor {
  param([string]$ProbedItem, [string]$Reason)
  if ($ProbedItem -eq '2') {
    Write-Hint -Item '2'
  } elseif ($Reason -like 'body_*' -or $Reason -like 'content_type_*') {
    Write-Hint -Item '3'
  } else {
    Write-Hint -Item $ProbedItem
  }
}

# Shared verdict for checks 1-4, the "did the request reach the server" probes. A JSON body alone
# does not prove the server answered: a WAF or proxy can answer with its own JSON block page. Every
# probe sends a fresh X-Request-ID and the server echoes exactly that value back, so:
#   response id == sent id            -> the server answered               (server_json_ok)
#   response id present but different -> another hop answered              (FAIL)
#   response id absent                -> JSON, but nothing proves who did  (WARN)
function Get-TransportVerdict {
  param($Probe)
  if ($Probe.Result -ne 'response') { return 'no_response' }
  if (Test-HasNulByte -Bytes $Probe.Bytes) { return 'body_contains_nul' }
  if (-not (Test-BodyIsJsonShape -Bytes $Probe.Bytes)) { return 'body_not_json' }
  if ($Probe.ResponseId -ne '' -and $Probe.ResponseId -cne $Probe.RequestId) { return 'answered_by_other_hop_request_id_mismatch' }
  if (-not (@(200, 201, 204, 400, 401, 403, 404, 405) -contains $Probe.Status)) { return 'unexpected_status_json_envelope' }
  if ($Probe.ResponseId -eq '') { return 'reached_json_without_request_id' }
  return 'server_json_ok'
}

# WARN for checks 1-4: a JSON answer without X-Request-ID cannot be told apart from a gateway's JSON
# block page, so it is reported, not passed. Item 5 is X-Request-ID passthrough.
function Write-WarnWithoutRequestId {
  param([string]$Id, [string]$Name, [int]$Status)
  Write-Record -Id $Id -Name $Name -Verdict 'WARN' -Status $Status -Reason 'reached_json_without_request_id'
  Write-Output ("HINT item 5 -> see {0} (no X-Request-ID came back, so this run cannot prove the server answered rather than a gateway; this is a WARN)" -f $script:DocAnchor)
}

function Invoke-CheckHealth {
  Invoke-Probe -Method 'GET' -Path '/api/health' -Body '' -WithAuth $false
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = 'no_response'
  if ($probe.Result -eq 'response') {
    $script:HealthHadResponse = $true
    if ($probe.Status -ge 300 -and $probe.Status -lt 400) {
      # Redirects are deliberately NOT followed (AllowAutoRedirect=$false): following one would make
      # every later check test a different address than the one given. Stop and ask for it instead.
      $script:HealthRedirected = $true
      $reason = "redirect_status_$($probe.Status)"
    } elseif ($probe.Status -ge 200 -and $probe.Status -lt 300) {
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
  if ($script:HealthRedirected) {
    Write-Output 'HINT redirect -> the base URL answered with a redirect, which this script does not follow. Rerun with the address the browser ends up on (often the https one, or another port). Checks 1-7 are skipped for this run.'
  } elseif ($verdict -eq 'FAIL') {
    Write-Hint -Item '6'
  }
  if (-not $script:HealthHadResponse) {
    Write-Output 'NOTE check 0 received no response at all: the lines below describe one path to one address and are unreliable on their own. Run the same command on the server itself and compare.'
  }
}

function Invoke-CheckNativeDelete {
  Invoke-Probe -Method 'DELETE' -Path '/api/method-probe' -Body '' -WithAuth $true
  $probe = $script:Probe
  $verdict = 'FAIL'
  $reason = Get-TransportVerdict -Probe $probe
  if ($reason -eq 'reached_json_without_request_id') {
    Write-WarnWithoutRequestId -Id '1' -Name 'native-delete' -Status $probe.Status
    return
  }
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
  if ($reason -eq 'reached_json_without_request_id') {
    Write-WarnWithoutRequestId -Id $Id -Name $Name -Status $probe.Status
    return
  }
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
    } elseif (-not (Test-BodyIsCompactJsonObject -Bytes $probe.Bytes)) {
      # Trailing / leading whitespace, a BOM, line breaks or spaces between tokens: the server's own
      # body is a single JSON.stringify line, so any of these was added on the way.
      $reason = 'body_not_compact_json'
    } elseif (-not (Test-BodyIsPrintableAscii -Bytes $probe.Bytes)) {
      # Broken or re-encoded UTF-8, or any other non-ASCII byte: the server writes ASCII here.
      $reason = 'body_not_ascii'
    } elseif ((Get-EnvelopeCode -Bytes $probe.Bytes) -eq '') {
      # Compact, but not the server's error envelope (a top-level-only code, a missing or extra key,
      # JSON that does not parse): something other than the server wrote or edited it.
      $reason = 'body_not_error_envelope'
    } else {
      $code = Get-EnvelopeCode -Bytes $probe.Bytes
      if ($script:Token -eq '' -and $probe.Status -eq 401 -and $code -ceq 'UNAUTHORIZED') {
        # The global JWT gate answers 401 before routing, so without a token the JSON 404 this check
        # exists for (the response a field gateway rewrote) is never produced. The 401 arriving as
        # clean JSON is worth something, but item 3 is not proven: WARN.
        $verdict = 'WARN'
        $script:Check5NotExercised = $true
        $reason = '404_not_exercised_without_token'
      } elseif ($probe.ResponseId -ne '' -and $probe.ResponseId -cne $probe.RequestId) {
        $reason = 'answered_by_other_hop_request_id_mismatch'
      } elseif ($probe.ResponseId -eq '') {
        $reason = 'request_id_missing'
      } elseif ($probe.Status -eq 401 -and $code -ceq 'UNAUTHORIZED') {
        $reason = '404_not_exercised_token_rejected'
      } elseif ($probe.Status -ne 404) {
        $reason = "unexpected_status_$($probe.Status)"
      } elseif ($code -ceq 'NOT_FOUND' -and -not (Test-BodyIsServer404 -Bytes $probe.Bytes)) {
        # The right shape and code, but not the bytes the server sends: something rewrote it.
        $reason = 'body_not_server_404'
      } elseif ($code -ceq 'NOT_FOUND') {
        $verdict = 'PASS'
        $reason = "error_envelope_${code}_$($probe.Status)"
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
  if ($verdict -eq 'FAIL') {
    switch ($reason) {
      'answered_by_other_hop_request_id_mismatch' {
        Write-Output ("HINT item 3 -> see {0} (the JSON came back with a different X-Request-ID: another hop answered instead of the server)" -f $script:DocAnchor)
      }
      'request_id_missing' {
        Write-Output ("HINT item 3 -> see {0} (the JSON came back without X-Request-ID, so nothing proves the server answered; see item 5 too)" -f $script:DocAnchor)
      }
      '404_not_exercised_token_rejected' {
        Write-Output ("HINT item 3 -> see {0} (the server rejected {1}, so the JSON 404 was not reached: rerun with a valid session token)" -f $script:DocAnchor, $script:TokenEnvName)
      }
      default { Write-Hint -Item '3' }
    }
  } elseif ($verdict -eq 'WARN') {
    Write-Output ("HINT item 3 -> see {0} (the 401 came back as clean JSON, but the JSON 404 path is only reached with an accepted token: full acceptance of item 3 needs a run with {1} set)" -f $script:DocAnchor, $script:TokenEnvName)
  }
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
  $rewritten = 0
  for ($i = 0; $i -lt $total; $i++) {
    $resp = [string]$script:RespIds[$i]
    if ($resp -eq '') {
      $missing++
    } else {
      $present++
      if ($resp -cne [string]$script:SentIds[$i]) { $rewritten++ }
    }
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
  if ($rewritten -gt 0) {
    Write-Record -Id '6' -Name 'request-id-passthrough' -Verdict 'WARN' -Status 0 -Reason 'x_request_id_present_but_rewritten'
    return
  }
  Write-Record -Id '6' -Name 'request-id-passthrough' -Verdict 'PASS' -Status 0 -Reason 'x_request_id_echoed'
}

function Write-SkipAfterRedirect {
  foreach ($entry in @(
      @('1', 'native-delete'),
      @('2', 'post-script-body'),
      @('3', 'post-sql-body'),
      @('4', 'patch-transport'),
      @('5', 'json-error-envelope'),
      @('7', 'business-path-auth-me'),
      @('6', 'request-id-passthrough'))) {
    Write-Record -Id $entry[0] -Name $entry[1] -Verdict 'SKIP' -Status 0 -Reason 'skipped_base_url_redirects'
  }
}

function Write-Summary {
  if ($script:SummaryPrinted) { return }
  $script:SummaryPrinted = $true
  $code = 0
  if ($script:FailCount -gt 0) { $code = 1 }
  # Check 5 cannot reach the JSON 404 without an accepted token (see Invoke-CheckErrorEnvelope).
  # Printed right before SUMMARY so it travels with the line operators paste into a ticket.
  if ($script:Check5NotExercised) {
    Write-Output ("NOTE check 5 did not exercise the JSON 404: full acceptance of section 9a item 3 needs a run with {0} set." -f $script:TokenEnvName)
  }
  Write-Output ("SUMMARY pass={0} fail={1} warn={2} skip={3} exit={4}" -f $script:PassCount, $script:FailCount, $script:WarnCount, $script:SkipCount, $code)
  Write-Signoff
}

# The delivery-checklist sign-off condition, machine-checkable: a run with a token in which checks
# 1-5 each printed PASS. A WARN, SKIP, FAIL or missing line on any of them is NOT_MET, whatever the
# SUMMARY counts say.
function Write-Signoff {
  $authState = 'anonymous'
  if ($script:Token -ne '') { $authState = 'token' }
  $notPass = @()
  foreach ($id in @('1', '2', '3', '4', '5')) {
    if (-not $script:CheckVerdicts.ContainsKey($id) -or $script:CheckVerdicts[$id] -cne 'PASS') { $notPass += $id }
  }
  if ($notPass.Count -eq 0 -and $authState -eq 'token') {
    Write-Output 'SIGNOFF checks1-5=PASS auth=token'
  } else {
    $list = 'none'
    if ($notPass.Count -gt 0) { $list = $notPass -join ',' }
    Write-Output ("SIGNOFF checks1-5=NOT_MET auth={0} not_pass={1}" -f $authState, $list)
  }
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
  if ($script:HealthRedirected) {
    Write-SkipAfterRedirect
  } else {
    Invoke-CheckNativeDelete
    Invoke-CheckTransport -Id '2' -Name 'post-script-body' -Method 'POST' -Path $reservedPath -Body '{"value":"<script>alert(1)</script>","probe":true}' -HintItem '2'
    Invoke-CheckTransport -Id '3' -Name 'post-sql-body' -Method 'POST' -Path $reservedPath -Body '{"value":"'' OR 1=1; DROP TABLE x;--","probe":true}' -HintItem '2'
    Invoke-CheckTransport -Id '4' -Name 'patch-transport' -Method 'PATCH' -Path $reservedPath -Body '{"value":"network-selfcheck","probe":true}' -HintItem '1'
    Invoke-CheckErrorEnvelope -ReservedPath $reservedPath
    Invoke-CheckBusinessPath
    Invoke-CheckRequestId
  }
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
