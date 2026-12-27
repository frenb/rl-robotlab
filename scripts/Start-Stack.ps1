<#
.SYNOPSIS
    Bring the stack up: docker compose containers (with the scale
    overlay), and with -Unity also N Unity clients, each in its own
    supervised PowerShell window.

.DESCRIPTION
    Two phases; the second only with -Unity:

    1. ``docker compose -f docker-compose.yml -f compose/scale.yml up -d``
       starts the base + scale-overlay services (ros-server,
       ros-server-{1..3}, sim-controller, mongo, mongo-express,
       dashboard). Run this from the host so the per-actor host port
       forwards (10000-10003 for ROS-TCP, 50051-50054 for gRPC) get
       bound by Docker Desktop's vpnkit/com.docker.backend.

    2. ``.\scripts\RunNClients.ps1 -N <N>`` spawns N supervised Unity
       clients on the host. Each one gets a unique --ros-port (10000+i)
       and --unity-port (5005+i) so the bidirectional ROS-TCP-Connector
       protocol routes correctly per actor.

    A small wait between the two phases gives the ros-server containers
    time to finish their internal start.sh (rosmaster + ROS-TCP
    endpoint listener) so the first Unity handshake doesn't see a
    not-yet-listening port. Default 8s is conservative; tune via
    -WaitForRosServersSeconds if your machine is faster.

.PARAMETER Unity
    Also launch Unity clients (and the Watchdog that recovers car
    training). Off by default: the mjlab robots need no Unity, and the
    clients can be started later with scripts\Start-Clients.ps1 -N <n>.

.PARAMETER N
    With -Unity, number of Unity clients to spawn. Default 1. Forwarded
    to Start-Clients.ps1.

.PARAMETER StaggerSeconds
    Seconds between spawning each Unity client. Default 15. Multi-actor
    GPU contention during simultaneous D3D / Mono / scene init causes
    silent exits or permanent CreateDevice deadlocks (Player.log frozen
    at "GfxDevice: creating device client"), see RunNClients.ps1 docs.
    15s is conservative-but-reliable; lower with care after confirming
    your specific GPU + driver handles a shorter window cleanly.

.PARAMETER Popup
    Use Unity's -popupwindow flag (small borderless tiles, useful when
    several actors share one screen). Forwarded to RunNClients.ps1.

.PARAMETER WaitForRosServersSeconds
    Seconds to wait after ``docker compose up -d`` before launching
    Unity clients. Default 8. Increase if your first Unity handshake
    consistently logs "Connection refused" before connecting.

.PARAMETER SkipUnity
    Kept so older commands still work; skipping Unity is now the
    default. Overrides -Unity when both are given.

.PARAMETER SkipWatchdog
    Skip launching the Watchdog. Useful for one-off manual runs where
    you don't want the auto-recovery loop interfering, or if you're
    starting the Watchdog separately with custom parameters.

.PARAMETER SkipAgent
    Don't run the SMART-E chat bridge (agent/ on port 8790). By default
    compose runs it as the ``agent`` service (see docs/lab-runner-plan.md).

.PARAMETER AgentOnHost
    Run the SMART-E bridge on this host instead of in compose
    (Start-Agent.ps1 -OnHost), for the Unity, gym build, Sentis and
    Blender tools that the container can't run yet.

.PARAMETER Duck
    Also start the duck-trainer service from compose/duck.yml (Microduck
    training with mjlab on MuJoCo Warp). Off by default; the duck needs
    no Unity clients.
    Also opens the duck's live 3D view window (scripts/Watch-Duck.ps1).

.PARAMETER Beni
    Also start the beni-trainer service from compose/beni.yml (OpenBeni
    training with mjlab >=1.6 on MuJoCo Warp). Off by default; no Unity
    clients required.

.PARAMETER SkipDuckViewer
    With -Duck, don't open the live 3D view window.

.EXAMPLE
    .\scripts\Start-Stack.ps1

.EXAMPLE
    .\scripts\Start-Stack.ps1 -Duck

.EXAMPLE
    .\scripts\Start-Stack.ps1 -Unity -N 2 -Popup

.EXAMPLE
    .\scripts\Start-Stack.ps1 -SkipWatchdog
#>
[CmdletBinding()]
param(
    [int]$N = 1,
    [double]$StaggerSeconds = 15,
    [switch]$Popup,
    [int]$WaitForRosServersSeconds = 8,
    [switch]$Unity,
    [switch]$SkipUnity,
    [switch]$SkipWatchdog,
    [switch]$SkipAgent,
    [switch]$AgentOnHost,
    [switch]$Duck,
    [switch]$SkipDuckViewer
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path $PSScriptRoot -Parent

$composeFiles = @('-f', 'docker-compose.yml', '-f', 'compose/scale.yml')
if ($Duck) { $composeFiles += @('-f', 'compose/duck.yml') }

# The agent container and the host bridge both want port 8790.
$upArgs = @('up', '-d', '--remove-orphans')
if ($SkipAgent -or $AgentOnHost) {
    $upArgs += @('--scale', 'agent=0')
} else {
    & (Join-Path $PSScriptRoot 'Stop-Agent.ps1') *> $null
}

Write-Host "Starting docker compose stack (with scale overlay$(if ($Duck) { ' and duck-trainer' }))..."
Push-Location $repoRoot
try {
    # Docker prints progress on stderr; with $ErrorActionPreference=Stop that
    # becomes a NativeCommandError even when exit code is 0.
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    docker compose @composeFiles @upArgs
    $composeExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($composeExit -ne 0) {
        throw "docker compose up failed with code $composeExit"
    }
} finally {
    Pop-Location
}

if ($Duck -and -not $SkipDuckViewer) {
    Write-Host "Opening the duck live 3D view window..."
    try {
        & (Join-Path $PSScriptRoot 'Watch-Duck.ps1')
    } catch {
        Write-Warning "Duck live view did not start: $_"
    }
}

# ---- SMART-E bridge -----------------------------------------------------
# Compose runs it as the agent service; -AgentOnHost runs the host bridge
# instead, for the Windows tools the container can't run yet.
if ($SkipAgent) {
    Write-Host "Skipping SMART-E bridge (-SkipAgent)."
} elseif ($AgentOnHost) {
    Write-Host "Starting SMART-E assistant bridge on the host..."
    try {
        & (Join-Path $PSScriptRoot 'Start-Agent.ps1') -OnHost
    } catch {
        Write-Warning "SMART-E bridge did not start: $_. Start later with scripts\Start-Agent.ps1 -OnHost"
    }
} else {
    Write-Host "SMART-E bridge runs in compose (service agent)."
}

if ($SkipUnity -or -not $Unity) {
    Write-Host ""
    Write-Host "Stack docker side is up. Unity clients not started; add -Unity, or run scripts\Start-Clients.ps1 -N <n>."
    return
}

Write-Host "Waiting ${WaitForRosServersSeconds}s for ros-server containers to start listening..."
Start-Sleep -Seconds $WaitForRosServersSeconds

Write-Host "Launching $N Unity clients via Start-Clients.ps1..."
# Delegate to Start-Clients (rather than calling RunNClients
# directly) so we inherit its idempotent cleanup-first behavior:
# if a previous Start-Stack left supervisors or Unity instances
# running, they get killed before we spawn the new set rather than
# piling up additional wt tabs and Unity processes.
$startClients = Join-Path $PSScriptRoot 'Start-Clients.ps1'
if (-not (Test-Path -LiteralPath $startClients)) {
    throw "Start-Clients.ps1 not found at $startClients"
}

$invokeArgs = @{
    N              = $N
    StaggerSeconds = $StaggerSeconds
}
if ($Popup) { $invokeArgs.Popup = $true }
& $startClients @invokeArgs

# ---- Watchdog --------------------------------------------------------
# Kill any stale Watchdog from a previous run first, then start a fresh
# one. Idempotent: safe to re-run if the stack is already up.
# The Watchdog handles a not-yet-created /tmp/trainer.log gracefully - it
# just waits until the trainer starts writing.
if (-not $SkipWatchdog) {
    $watchdogScript = Join-Path $PSScriptRoot 'Watchdog.ps1'
    if (Test-Path -LiteralPath $watchdogScript) {
        # Kill any existing Watchdog processes to avoid duplicates.
        $staleWatchdogs = Get-Process -Name powershell, pwsh -ErrorAction SilentlyContinue | Where-Object {
            $cmdLine = (Get-WmiObject Win32_Process -Filter "ProcessId=$($_.Id)" -ErrorAction SilentlyContinue).CommandLine
            $cmdLine -like '*Watchdog.ps1*'
        }
        foreach ($proc in $staleWatchdogs) {
            Write-Host "  killing stale Watchdog PID=$($proc.Id)"
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        }
        Write-Host "Starting Watchdog (auto-recovery)..."
        Start-Process powershell -ArgumentList @('-NoExit', '-File', $watchdogScript) -WindowStyle Minimized
        Write-Host "  Watchdog started (minimized). Monitors /tmp/trainer.log and auto-restarts on wedge detection."
    } else {
        Write-Host "  WARNING: Watchdog.ps1 not found at $watchdogScript - skipping auto-recovery."
    }
}

Write-Host ""
Write-Host "Stack up. Multi-env training can now be started with:"
$composeArgs = "docker compose -f docker-compose.yml -f compose/scale.yml"
# Two important pieces of the printed command:
#
# `python -u`: forces unbuffered stdout. When Python detects stdout is
# a pipe (which it is via `| tee`), it switches from line-buffered to
# 8 KB block-buffered, so [actor-N] lines get held back for several
# seconds at a time. -u disables that so the dashboard log view and
# the user's terminal both see lines as they're emitted.
#
# `| tee /tmp/trainer.log`: the dashboard log panel
# (dashboard/src/server.ts) tails /tmp/trainer.log over a WebSocket, and
# Monitor-Job.ps1 / analyze_video.py read the same path. Writing there
# directly (rather than the old /python_ws/src/robotaxi.out) keeps every
# consumer pointed at one canonical file so the log viewer never goes
# blank after a manual restart. `tee` (vs a plain `>`) also keeps the
# spawned window showing live output. Truncates per launch, which is the
# intended fresh-session semantics.
Write-Host "  $composeArgs exec sim-controller bash -c 'cd /python_ws/src && python -u robotaxi.py --num-envs $N 2>&1 | tee /tmp/trainer.log'"
