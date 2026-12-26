#Requires -Version 5.1
<#
.SYNOPSIS
    Stops the isolated phone self-hosted runner and triggers instant GitHub failover.
#>

[CmdletBinding()]
param(
    [string]$Repo = 'team-ph4r0s/land.inc',
    [string]$Serial = '',
    [string]$RunnerDir = '/data/local/tmp/land-runner'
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

# 1. Disable heartbeat first for immediate failover.
& gh variable set PHONE_RUNNER_HEARTBEAT --repo $Repo --body '0' 2>$null | Out-Null
Write-Host 'PHONE_RUNNER_HEARTBEAT set to 0 (instant GitHub failover active).'

# 2. Stop background heartbeat watchdog.
$pidFile = Join-Path $env:TEMP 'land-phone-watchdog.pid'
if (Test-Path -LiteralPath $pidFile) {
    $oldPidRaw = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Out-String).Trim()
    if ($oldPidRaw -match '^\d+$') {
        Stop-Process -Id ([int]$oldPidRaw) -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped heartbeat watchdog (PID $oldPidRaw)."
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

# 3. Stop runner on phone if connected.
$adb = Resolve-AdbPath
if ($adb) {
    if ([string]::IsNullOrWhiteSpace($Serial)) {
        $devices = @((& $adb devices 2>$null) | Where-Object { $_ -match '^\S+\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
        if ($devices.Count -eq 1) { $Serial = $devices[0] }
    }
    if (-not [string]::IsNullOrWhiteSpace($Serial)) {
        & $adb -s $Serial shell "if [ -x $RunnerDir/stop-runner.sh ]; then $RunnerDir/stop-runner.sh; fi" 2>$null | Out-Null
        Write-Host "Stop script executed for $RunnerDir."
    }
}
