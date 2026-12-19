<#
.SYNOPSIS
    Install the lab runner on this Windows machine and start it.

.DESCRIPTION
    The runner (scripts/runner/runner.mjs) does the Windows-only tasks the lab's
    containers ask for: Unity clients, gym builds and GitHub releases, Sentis scenes,
    and the agent/mcp.json servers marked "viaRunner" (docs/lab-runner-plan.md).
    It dials out to the dashboard and never listens.

    1. Asks the dashboard for a runner token (POST /api/v1/runners/tokens) and
       writes it with the dashboard URL to scripts/runner/.runner.json. An
       existing config is kept unless -NewToken.
    2. Registers the scheduled task "Lab Runner", which starts the runner hidden
       when you sign in and relaunches it if it exits.
    3. Starts it and waits until the dashboard sees it online.

    Run it again after moving the repo or changing the dashboard URL.

.PARAMETER DashboardUrl
    Default http://127.0.0.1 (the dashboard published on port 80).

.PARAMETER RunnerId
    Name the lab shows for this runner. Default: this computer's name.

.PARAMETER ServiceToken
    AUTH_SERVICE_TOKEN, needed only when the dashboard's sign-in is on.

.PARAMETER NewToken
    Replace the token in an existing config; the old one stops working.

.EXAMPLE
    .\scripts\Install-Runner.ps1
#>
[CmdletBinding()]
param(
    [string]$DashboardUrl = 'http://127.0.0.1',
    [string]$RunnerId = $env:COMPUTERNAME,
    [string]$ServiceToken = '',
    [switch]$NewToken
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$runnerJs = Join-Path $PSScriptRoot 'runner\runner.mjs'
$configFile = Join-Path $PSScriptRoot 'runner\.runner.json'
$taskName = 'Lab Runner'
$DashboardUrl = $DashboardUrl.TrimEnd('/')

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node is not on PATH; install Node.js 22 or later.' }
$major = [int]((& $node --version).TrimStart('v').Split('.')[0])
if ($major -lt 22) { throw "the runner needs Node.js 22 or later; found $(& $node --version)." }

# yazl, for zipping gym builds (package_gym, add_gym_to_release).
Write-Host 'Installing the runner''s packages...'
Push-Location (Join-Path $PSScriptRoot 'runner')
try {
    & npm ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci in scripts\runner failed ($LASTEXITCODE)" }
} finally { Pop-Location }

$headers = @{}
if ($ServiceToken) { $headers['Authorization'] = "Bearer $ServiceToken" }

$config = $null
if ((Test-Path -LiteralPath $configFile) -and -not $NewToken) {
    $config = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
    if ($config.url -ne $DashboardUrl -or $config.runner_id -ne $RunnerId) { $config = $null }
}
if (-not $config) {
    Write-Host "Getting a runner token for '$RunnerId' from $DashboardUrl..."
    $body = @{ runner_id = $RunnerId } | ConvertTo-Json
    $minted = Invoke-RestMethod -Method Post -Uri "$DashboardUrl/api/v1/runners/tokens" -Headers $headers `
        -ContentType 'application/json' -Body $body -TimeoutSec 30
    $config = [pscustomobject]@{ url = $DashboardUrl; runner_id = $minted.runner_id; token = $minted.token }
    $config | ConvertTo-Json | Set-Content -LiteralPath $configFile -Encoding ASCII
    Write-Host "Wrote $configFile"
} else {
    Write-Host "Keeping the token in $configFile (pass -NewToken to replace it)."
}

& (Join-Path $PSScriptRoot 'Stop-Runner.ps1') *> $null

# PowerShell relaunches node when it exits: Task Scheduler's own restart only covers a
# task that fails to start. conhost --headless gives it a console of its own with no
# window; otherwise Windows Terminal (the default console host) can host it in the same
# process as the Unity supervisor tabs, and Stop-Clients closing that kills the runner.
$command = "while (`$true) { & '$node' '$runnerJs'; Start-Sleep -Seconds 5 }"
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -Command `"$command`"" `
    -WorkingDirectory $repoRoot
$user = "$env:USERDOMAIN\$env:USERNAME"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
# Interactive, so the Unity clients it starts open on this desktop.
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Runs Windows-only tasks for the robot lab (scripts/runner, docs/lab-runner-plan.md).' -Force | Out-Null
Write-Host "Registered scheduled task '$taskName' (starts at sign-in)."

Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    try {
        $runners = (Invoke-RestMethod -Uri "$DashboardUrl/api/v1/runners" -Headers $headers -TimeoutSec 10).runners
        $me = $runners | Where-Object { $_.id -eq $config.runner_id }
        if ($me -and $me.online) {
            Write-Host "Runner '$($config.runner_id)' is online with capabilities: $($me.capabilities -join ', ')"
            exit 0
        }
    } catch { }
}
Write-Warning "The runner did not come online within 30 s. See $repoRoot\tmpdata\runner.log"
exit 1
