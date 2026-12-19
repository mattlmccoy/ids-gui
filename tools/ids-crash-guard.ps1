<#
  ids-crash-guard.ps1 - reloads the IDS GUI tab when Chrome reports that its page crashed.

  Why: the IDS page and its background serial link share one Chrome renderer process. If that
  process dies (the grey "Aw, Snap" screen), the serial link dies with it and R17 stops Run 45 s
  later (Do_Handshake). A reloaded page reconnects to the previously allowed controller on its own,
  so reloading within a few seconds keeps the machine in Run.

  How: connects to the RFAM Suite Chrome window's DevTools port (127.0.0.1:39222 by default),
  attaches to the IDS tab and waits for Chrome's "target crashed" event; then reloads that tab.
  It never clicks anything and never sends anything to the controller. Every minute it also logs
  the IDS renderer's memory, so slow growth can be seen before it becomes a crash.

  Run:  powershell -NoProfile -ExecutionPolicy Bypass -File ids-crash-guard.ps1
  Log:  %LOCALAPPDATA%\IDS Crash Guard\guard.log
#>
param(
  [int]$Port = 39222,
  [string]$UrlLike = '*/ids-gui/*',
  [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'IDS Crash Guard'),
  [int]$MemoryLogSeconds = 60,
  [int]$ReattachSeconds = 10
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $LogDir | Out-Null
$LogFile = Join-Path $LogDir 'guard.log'
$MemFile = Join-Path $LogDir 'memory.csv'
if (-not (Test-Path $MemFile)) { 'time,renderer_pid,renderer_private_mb' | Set-Content $MemFile }

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $LogFile -Value $line
  Write-Host $line
}

# One guard at a time.
$mutex = New-Object System.Threading.Mutex($false, "Global\IdsCrashGuard$Port")
if (-not $mutex.WaitOne(0)) { Write-Host 'Another IDS crash guard is already running.'; exit 0 }

$ct = [Threading.CancellationToken]::None
$script:ws = $null
$script:nextId = 1
$script:buffer = New-Object byte[] 4194304
$script:pending = $null

function Close-Socket {
  if ($script:ws) { try { $script:ws.Dispose() } catch { } }
  $script:ws = $null
  $script:pending = $null
}

function Send-Cdp([hashtable]$Message) {
  $Message.id = $script:nextId; $script:nextId += 1
  $bytes = [Text.Encoding]::UTF8.GetBytes(($Message | ConvertTo-Json -Depth 8 -Compress))
  if (-not $script:ws.SendAsync([ArraySegment[byte]]$bytes, 'Text', $true, $ct).Wait(5000)) { throw 'send timed out' }
  return $Message.id
}

# Returns the next message, or $null if none arrived within $TimeoutMs. Keeps a pending receive between calls.
function Receive-Cdp([int]$TimeoutMs) {
  $text = New-Object Text.StringBuilder
  while ($true) {
    if (-not $script:pending) { $script:pending = $script:ws.ReceiveAsync([ArraySegment[byte]]$script:buffer, $ct) }
    if (-not $script:pending.Wait($TimeoutMs)) { return $null }
    $result = $script:pending.Result
    $script:pending = $null
    if ($result.MessageType -eq 'Close') { throw 'DevTools closed the connection' }
    [void]$text.Append([Text.Encoding]::UTF8.GetString($script:buffer, 0, $result.Count))
    if ($result.EndOfMessage) { return ($text.ToString() | ConvertFrom-Json) }
    $TimeoutMs = 5000
  }
}

function Find-IdsTarget {
  $list = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://127.0.0.1:$Port/json/list").Content | ConvertFrom-Json
  $list | Where-Object { $_.type -eq 'page' -and $_.url -like $UrlLike } | Select-Object -First 1
}

function Get-RendererMemory {
  # Largest renderer of the Chrome that owns the DevTools port: the IDS page in the RFAM window.
  $owner = (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  if (-not $owner) { return $null }
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$owner AND Name='chrome.exe'" |
    Where-Object { $_.CommandLine -like '*--type=renderer*' -and $_.CommandLine -notlike '*--extension-process*' } |
    ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } |
    Sort-Object PrivateMemorySize64 -Descending | Select-Object -First 1
}

Write-Log "IDS crash guard started (DevTools port $Port)."
$lastMemoryLog = [datetime]::MinValue
$session = $null
$targetId = $null
$lastProblem = ''
$watchedUrl = ''
$attachedAt = Get-Date

while ($true) {
  try {
    if (-not $script:ws) {
      $target = Find-IdsTarget
      if (-not $target) {
        if ($lastProblem -ne 'no-tab') { Write-Log 'IDS tab not open; waiting.'; $lastProblem = 'no-tab' }
        Start-Sleep 5; continue
      }
      $version = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://127.0.0.1:$Port/json/version").Content | ConvertFrom-Json
      $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
      if (-not $script:ws.ConnectAsync([Uri]$version.webSocketDebuggerUrl, $ct).Wait(5000)) { throw 'could not connect to DevTools' }
      $targetId = $target.id
      $attachId = Send-Cdp @{ method = 'Target.attachToTarget'; params = @{ targetId = $targetId; flatten = $true } }
      $session = $null
      $deadline = (Get-Date).AddSeconds(5)
      while (-not $session -and (Get-Date) -lt $deadline) {
        $message = Receive-Cdp 1000
        if ($message -and $message.id -eq $attachId) { $session = $message.result.sessionId }
      }
      if (-not $session) { throw 'could not attach to the IDS tab' }
      [void](Send-Cdp @{ sessionId = $session; method = 'Inspector.enable' })
      $attachedAt = Get-Date
      if ($watchedUrl -ne $target.url -or $lastProblem) { Write-Log "Watching IDS tab $($target.url)" }
      $watchedUrl = $target.url
      $lastProblem = ''
    }

    # A long-lived session missed a real crash on 2026-12-18 21:20 (no event arrived), while a fresh
    # attach to a crashed tab always reports it at once. So re-attach every few seconds as well.
    if (((Get-Date) - $attachedAt).TotalSeconds -ge $ReattachSeconds) {
      Close-Socket
      continue
    }

    $message = Receive-Cdp 2000
    if ($message -and $message.method -eq 'Inspector.targetCrashed' -and $message.sessionId -eq $session) {
      Write-Log 'IDS page CRASHED (Chrome reported target crashed). Reloading so it reconnects to the controller.'
      [void](Send-Cdp @{ sessionId = $session; method = 'Page.reload'; params = @{ ignoreCache = $false } })
      Start-Sleep 5
      Close-Socket   # re-attach to the fresh page on the next pass
      continue
    }
    if ($message -and $message.method -eq 'Target.detachedFromTarget') {
      Write-Log 'Detached from the IDS tab (closed or replaced); looking for it again.'
      Close-Socket; continue
    }

    if (((Get-Date) - $lastMemoryLog).TotalSeconds -ge $MemoryLogSeconds) {
      $lastMemoryLog = Get-Date
      $renderer = Get-RendererMemory
      if ($renderer) {
        '{0},{1},{2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $renderer.Id, [int]($renderer.PrivateMemorySize64 / 1MB) | Add-Content $MemFile
      }
    }
  } catch {
    $problem = $_.Exception.Message
    if ($problem -ne $lastProblem) { Write-Log "Problem: $problem (retrying)"; $lastProblem = $problem }
    Close-Socket
    Start-Sleep 5
  }
}
