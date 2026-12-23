<#
.SYNOPSIS
    Stop the SMART-E assistant supervisor and its node bridge.

.DESCRIPTION
    Kills registered role=agent supervisors first (so they stop
    respawning), then any orphan node process on the bridge port /
    agent/src/server.js.

.PARAMETER Port
    Bridge port. Default: AGENT_PORT from the repo .env, else 8790.
#>
[CmdletBinding()]
param([int]$Port = 0)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path $PSScriptRoot -Parent
$serverJs = Join-Path $repoRoot 'agent\src\server.js'

. (Join-Path $PSScriptRoot '_StackState.ps1')

function Get-AgentPortFromEnv {
    $envFile = Join-Path $repoRoot '.env'
    if (-not (Test-Path -LiteralPath $envFile)) { return 8790 }
    foreach ($line in Get-Content -LiteralPath $envFile) {
        if ($line -match '^\s*AGENT_PORT\s*=\s*(\d+)\s*$') { return [int]$Matches[1] }
    }
    return 8790
}

if ($Port -le 0) { $Port = Get-AgentPortFromEnv }

$sups = @(Get-RegisteredSupervisors -Role agent)
if ($sups.Count -eq 0) {
    Write-Host 'No registered SMART-E supervisor.'
} else {
    foreach ($s in $sups) {
        Write-Host "Stopping SMART-E supervisor PID=$($s.ProcessId)"
        Stop-Process -Id $s.ProcessId -Force -ErrorAction SilentlyContinue
        Unregister-Supervisor -ProcessId $s.ProcessId
    }
}

$pids = @()
try {
    # Only node: when the agent container is up, Docker Desktop's own process holds the port.
    foreach ($c in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
        if ($c.OwningProcess -and (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue).ProcessName -eq 'node') {
            $pids += [int]$c.OwningProcess
        }
    }
} catch { }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
        $_.CommandLine -and (
            $_.CommandLine -like "*$serverJs*" -or
            $_.CommandLine -like '*agent\src\server.js*' -or
            $_.CommandLine -like '*agent/src/server.js*'
        )
    } |
    ForEach-Object { $pids += [int]$_.ProcessId }

$pids = @($pids | Sort-Object -Unique)
if ($pids.Count -eq 0) {
    Write-Host "SMART-E node bridge not running (port $Port)."
} else {
    foreach ($pidToKill in $pids) {
        Write-Host "Stopping SMART-E node PID=$pidToKill"
        Stop-Process -Id $pidToKill -Force -ErrorAction SilentlyContinue
    }
}
Write-Host 'SMART-E stopped.'
