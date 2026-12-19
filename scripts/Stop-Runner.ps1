<#
.SYNOPSIS
    Stop the lab runner (scripts/runner). It starts again at the next sign-in.

.DESCRIPTION
    Ends the "Lab Runner" scheduled task and every process running
    scripts/runner/runner.mjs: the conhost and PowerShell relaunch loop
    first, so it can't start node again, then node. Unity clients it
    started keep running.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
if (Get-ScheduledTask -TaskName 'Lab Runner' -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName 'Lab Runner' -ErrorAction SilentlyContinue
}
$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'runner[\\/]runner\.mjs' -and $_.ProcessId -ne $PID })
foreach ($p in @($procs | Sort-Object { $_.Name -eq 'node.exe' })) {
    Write-Host "Stopping runner $($p.Name) PID=$($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Write-Host 'Lab runner stopped.'
