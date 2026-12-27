#Requires -Version 5.1
<#
.SYNOPSIS
    Monitors the self-hosted phone runner and maintains PHONE_RUNNER_HEARTBEAT.

.DESCRIPTION
    Checks that the connected Android device is online over ADB, ensures the
    reverse TCP proxy port is forwarded, checks that Runner.Listener is alive
    under the configured runner directory on the device, and verifies via GitHub
    API that a runner matching RunnerLabel reports status "online".
    Updates the non-secret repository variable PHONE_RUNNER_HEARTBEAT with the
    current UTC Unix timestamp when healthy, or "0" for immediate failover.
#>

[CmdletBinding()]
param(
    [string]$Repo = 'team-ph4r0s/land.inc',
    [string]$Serial = '',
    [string]$RunnerDir = '/data/local/tmp/land-runner',
    [string]$RunnerLabel = 'land-phone',
    [int]$ProxyPort = 31280,
    [int]$IntervalSeconds = 120,
    [switch]$Once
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

function Resolve-DeviceSerial {
    param([string]$Adb, [string]$Requested)
    if (-not [string]::IsNullOrWhiteSpace($Requested)) { return $Requested.Trim() }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $Adb devices 2>$null
    } finally {
        $ErrorActionPreference = $prev
    }
    $online = @($lines | Where-Object { $_ -match '^\S+\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
    if ($online.Count -eq 1) { return $online[0] }
    return ''
}

function Set-Heartbeat {
    param([string]$Repository, [string]$Value)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & gh variable set PHONE_RUNNER_HEARTBEAT --repo $Repository --body $Value 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Failed to update PHONE_RUNNER_HEARTBEAT (gh exit $LASTEXITCODE)"
        }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-PhoneRunnerHealthy {
    param([string]$Adb, [string]$DeviceSerial, [string]$Repository, [string]$Label, [string]$Dir, [int]$Port)

    if (-not $Adb -or -not $DeviceSerial) { return @{ Ok = $false; Reason = 'ADB device not online' } }

    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $state = (& $Adb -s $DeviceSerial get-state 2>$null | Out-String).Trim()
        if ($state -ne 'device') { return @{ Ok = $false; Reason = "ADB state=$state" } }

        $rev = (& $Adb -s $DeviceSerial reverse --list 2>$null | Out-String)
        if ($rev -notmatch "tcp:$Port\s+tcp:$Port") {
            & $Adb -s $DeviceSerial reverse "tcp:$Port" "tcp:$Port" 2>$null | Out-Null
        }

        $psOut = (& $Adb -s $DeviceSerial shell ps -ef 2>$null | Out-String)
        $hasProot = $psOut -match [regex]::Escape($Dir)
        $hasListener = $psOut -match 'Runner\.Listener'
        if (-not $hasProot -or -not $hasListener) {
            return @{ Ok = $false; Reason = 'Runner.Listener not running for target runner directory' }
        }

        $raw = (& gh api "repos/$Repository/actions/runners" 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or -not $raw) {
            return @{ Ok = $false; Reason = 'GitHub Runners API check failed' }
        }
        $data = $raw | ConvertFrom-Json
        $match = @($data.runners | Where-Object {
            $_.status -eq 'online' -and (@($_.labels | Where-Object { $_.name -eq $Label }).Count -gt 0)
        })
        if ($match.Count -eq 0) {
            return @{ Ok = $false; Reason = "No online GitHub runner with label '$Label'" }
        }

        return @{ Ok = $true; Reason = "online ($($match[0].name))" }
    } catch {
        return @{ Ok = $false; Reason = $_.Exception.Message }
    } finally {
        $ErrorActionPreference = $prev
    }
}

if ($IntervalSeconds -lt 30) { $IntervalSeconds = 30 }

$adbPath = Resolve-AdbPath
if (-not $adbPath) {
    Write-Error 'adb executable not found. Install Android Platform Tools or add adb to PATH.'
    exit 1
}

try {
    do {
        $device = Resolve-DeviceSerial -Adb $adbPath -Requested $Serial
        $status = Test-PhoneRunnerHealthy -Adb $adbPath -DeviceSerial $device -Repository $Repo -Label $RunnerLabel -Dir $RunnerDir -Port $ProxyPort
        $nowEpoch = [string][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        if ($status.Ok) {
            Set-Heartbeat -Repository $Repo -Value $nowEpoch
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] heartbeat OK ($($status.Reason)) -> $nowEpoch"
            if ($Once) { exit 0 }
        } else {
            Set-Heartbeat -Repository $Repo -Value '0'
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] heartbeat FAIL ($($status.Reason)) -> 0 (failover)"
            if ($Once) { exit 1 }
        }
        Start-Sleep -Seconds $IntervalSeconds
    } while (-not $Once)
} finally {
    if (-not $Once) {
        Set-Heartbeat -Repository $Repo -Value '0'
    }
}
