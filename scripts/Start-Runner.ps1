<#
.SYNOPSIS
    Start the lab runner now (scripts/runner, docs/lab-runner-plan.md).

.DESCRIPTION
    Starts the "Lab Runner" scheduled task that Install-Runner.ps1 registered.
    Without it, run Install-Runner.ps1 first.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if (-not (Get-ScheduledTask -TaskName 'Lab Runner' -ErrorAction SilentlyContinue)) {
    throw 'The runner is not installed; run scripts\Install-Runner.ps1.'
}
Start-ScheduledTask -TaskName 'Lab Runner'
Write-Host "Lab runner started; it logs to $(Join-Path (Split-Path $PSScriptRoot -Parent) 'tmpdata\runner.log')"
