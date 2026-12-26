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
    [switch]$NoWatchdog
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

$adb = Resolve-AdbPath
if (-not $adb) {
    Write-Error 'adb executable not found.'
    exit 1
}

if ([string]::IsNullOrWhiteSpace($Serial)) {
    $devices = @((& $adb devices 2>$null) | Where-Object { $_ -match '^\S+\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
    if ($devices.Count -ne 1) {
        Write-Error "Expected exactly 1 online ADB device, found $($devices.Count). Pass -Serial explicitly."
        exit 1
    }
    $Serial = $devices[0]
}

$listen = Get-NetTCPConnection -LocalPort $ProxyPort -State Listen -ErrorAction SilentlyContinue
if (-not $listen) {
    Write-Warning "Local proxy port $ProxyPort is not listening on 127.0.0.1. Ensure the host proxy is running before the phone runner connects."
}

& $adb -s $Serial reverse "tcp:$ProxyPort" "tcp:$ProxyPort" | Out-Null

$psOut = (& $adb -s $Serial shell ps -ef 2>$null | Out-String)
if ($psOut -notmatch [regex]::Escape($RunnerDir)) {
    Write-Host "Starting runner in $RunnerDir on attached Android device..."
    & $adb -s $Serial shell "nohup $RunnerDir/start-runner.sh </dev/null >$RunnerDir/runner.log 2>&1 &" | Out-Null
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
