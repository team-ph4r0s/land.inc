#Requires -Version 5.1
<#
.SYNOPSIS
    Starts the isolated phone self-hosted runner and optional heartbeat watchdog.
#>

[CmdletBinding()]
param(
    [string]$Repo = 'team-ph4r0s/land.inc',
    [string]$Serial = '',
    [string]$RunnerDir = '/data/local/tmp/land-runner',
    [string]$RunnerLabel = 'land-phone',
    [int]$ProxyPort = 31280,
    [int]$IntervalSeconds = 120,
    [switch]$NoWatchdog,
    [switch]$AllowFakeIp
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Resolve-AdbPath {
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($null -ne $cmd) { return $cmd.Source }
    $wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (Test-Path -LiteralPath $wingetRoot) {
        $found = Get-ChildItem -LiteralPath $wingetRoot -Directory -Filter 'Google.PlatformTools*' -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName 'platform-tools\adb.exe' } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
            Select-Object -First 1
        if ($found) { return $found }
    }
    return $null
}

function Invoke-Adb {
    param(
        [Parameter(Mandatory = $true)][string]$AdbPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $AdbPath @Arguments 2>$null
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-ProxyListening {
    param([int]$Port)
    $conn = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $conn)
}

$adb = Resolve-AdbPath
if (-not $adb) {
    Write-Error 'adb executable not found.'
    exit 1
}

if ([string]::IsNullOrWhiteSpace($Serial)) {
    $devices = @((Invoke-Adb -AdbPath $adb -Arguments @('devices')) | Where-Object { $_ -match '^\S+\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
    if ($devices.Count -ne 1) {
        Write-Error "Expected exactly 1 online ADB device, found $($devices.Count). Pass -Serial explicitly."
        exit 1
    }
    $Serial = $devices[0]
}

if (-not (Test-ProxyListening -Port $ProxyPort)) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Error 'node executable not found; cannot auto-start adb-proxy.mjs.'
        exit 1
    }
    $proxyScript = Join-Path $PSScriptRoot 'adb-proxy.mjs'
    if (-not (Test-Path -LiteralPath $proxyScript -PathType Leaf)) {
        Write-Error "Proxy script not found: $proxyScript"
        exit 1
    }
    $proxyPidFile = Join-Path $env:TEMP 'land-phone-proxy.pid'
    $proxyArgs = @("`"$proxyScript`"", '--port', [string]$ProxyPort)
    if ($AllowFakeIp) {
        $proxyArgs += '--allow-fake-ip'
    }
    $proxyProc = Start-Process -FilePath $nodeCmd.Source -ArgumentList $proxyArgs -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $proxyPidFile -Value ([string]$proxyProc.Id) -Encoding ascii

    $proxyReady = $false
    for ($i = 0; $i -lt 25; $i++) {
        if (Test-ProxyListening -Port $ProxyPort) {
            $proxyReady = $true
            break
        }
        if ($proxyProc.HasExited) {
            break
        }
        Start-Sleep -Milliseconds 200
    }
    if (-not $proxyReady) {
        if (-not $proxyProc.HasExited) {
            Stop-Process -Id $proxyProc.Id -Force -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $proxyPidFile -Force -ErrorAction SilentlyContinue
        Write-Error "Timed out waiting for adb-proxy.mjs to listen on 127.0.0.1:$ProxyPort."
        exit 1
    }
    $fakeIpNote = if ($AllowFakeIp) { ' (allow-fake-ip enabled)' } else { '' }
    Write-Host "Started adb-proxy on 127.0.0.1:$ProxyPort$fakeIpNote (PID $($proxyProc.Id))."
} elseif ($AllowFakeIp) {
    Write-Warning "adb-proxy is already listening on 127.0.0.1:$ProxyPort; -AllowFakeIp was not applied to the existing process."
}

Invoke-Adb -AdbPath $adb -Arguments @('-s', $Serial, 'reverse', "tcp:$ProxyPort", "tcp:$ProxyPort") | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Error "adb reverse failed for tcp:$ProxyPort."
    exit 1
}

$psOut = (Invoke-Adb -AdbPath $adb -Arguments @('-s', $Serial, 'shell', 'ps', '-ef') | Out-String)
if ($psOut -notmatch [regex]::Escape($RunnerDir)) {
    Write-Host "Starting runner in $RunnerDir on attached Android device..."
    Invoke-Adb -AdbPath $adb -Arguments @('-s', $Serial, 'shell', "nohup $RunnerDir/start-runner.sh </dev/null >$RunnerDir/runner.log 2>&1 &") | Out-Null
} else {
    Write-Host "Runner process for $RunnerDir is already running."
}

$online = $false
for ($i = 0; $i -lt 15; $i++) {
    $raw = (& gh api "repos/$Repo/actions/runners" 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $raw) {
        $data = $raw | ConvertFrom-Json
        $hit = @($data.runners | Where-Object {
            $_.status -eq 'online' -and (@($_.labels | Where-Object { $_.name -eq $RunnerLabel }).Count -gt 0)
        })
        if ($hit.Count -gt 0) {
            Write-Host "Runner '$($hit[0].name)' is online."
            $online = $true
            break
        }
    }
    Start-Sleep -Seconds 2
}

if (-not $online) {
    Write-Error "Timed out waiting for '$RunnerLabel' runner to report online."
    exit 1
}

$watchdogScript = Join-Path $PSScriptRoot 'heartbeat-watchdog.ps1'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $watchdogScript -Repo $Repo -Serial $Serial -RunnerDir $RunnerDir -RunnerLabel $RunnerLabel -ProxyPort $ProxyPort -Once
if ($LASTEXITCODE -ne 0) {
    Write-Error 'Initial heartbeat check failed.'
    exit 1
}

if (-not $NoWatchdog) {
    $pidFile = Join-Path $env:TEMP 'land-phone-watchdog.pid'
    if (Test-Path -LiteralPath $pidFile) {
        $oldPidRaw = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Out-String).Trim()
        if ($oldPidRaw -match '^\d+$') {
            Stop-Process -Id ([int]$oldPidRaw) -Force -ErrorAction SilentlyContinue
        }
    }
    $argsList = @(
        '-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
        '-File', $watchdogScript,
        '-Repo', $Repo,
        '-Serial', $Serial,
        '-RunnerDir', $RunnerDir,
        '-RunnerLabel', $RunnerLabel,
        '-ProxyPort', [string]$ProxyPort,
        '-IntervalSeconds', [string]$IntervalSeconds
    )
    $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argsList -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $pidFile -Value ([string]$proc.Id) -Encoding ascii
    Write-Host "Heartbeat watchdog started (PID $($proc.Id))."
}
