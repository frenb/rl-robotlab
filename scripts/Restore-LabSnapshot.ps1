<#
.SYNOPSIS
    Bring this install's dashboard up to the published lab snapshot: runs,
    models, gyms, designs, curricula, leaderboard, training clips and the
    Unity gym builds.

.DESCRIPTION
    Downloads the snapshot from the GitHub release -Tag (Publish-LabSnapshot.ps1
    writes it) and:
      - upserts its MongoDB documents by _id, so your own runs stay and
        documents that came from the snapshot are refreshed;
      - unpacks the clips, GIFs and ONNX exports into ..\saved_models without
        overwriting files you already have;
      - unpacks each gym's Unity build into
        %LOCALAPPDATA%\Programs\rl-robotlab\gyms\<folder>, where the
        snapshot's gyms and jobs point (a build already there from the same
        archive is kept).
    The database and media steps run in the dashboard container
    (dashboard/tools/lab_snapshot.js); the gyms are unpacked here. Every
    archive is checked against the manifest's sha256. A re-run only fetches
    what is new, and an interrupted run resumes.

    About 19 GB in all. Needs the stack running (scripts\Start-Stack.ps1).

.PARAMETER Repo
    GitHub repo holding the release. Default frenb/rl-robotlab.

.PARAMETER Tag
    Release tag. Default lab-snapshot.

.PARAMETER SkipMedia
    Leave out the clips and model downloads (pages still list everything).

.PARAMETER SkipGyms
    Leave out the Unity gym builds (needed only to train the car).

.PARAMETER Robot
    Only these robots' media and gyms, e.g. -Robot g1,go1 or -Robot roboracer.

.EXAMPLE
    .\scripts\Restore-LabSnapshot.ps1
.EXAMPLE
    .\scripts\Restore-LabSnapshot.ps1 -Robot roboracer -SkipMedia
#>
[CmdletBinding()]
param(
    [string]$Repo = 'frenb/rl-robotlab',
    [string]$Tag = 'lab-snapshot',
    [switch]$SkipMedia,
    [switch]$SkipGyms,
    [string[]]$Robot = @()
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 still offers TLS 1.0 by default; GitHub refuses it.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$RepoDir = Split-Path $PSScriptRoot -Parent
$GymsRoot = Join-Path $env:LOCALAPPDATA 'Programs\rl-robotlab\gyms'
$GymExe = 'robotaxi gym level 1.exe'
$Base = "https://github.com/$Repo/releases/download/$Tag"
$Robots = @($Robot | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
# The car is roboracer in the lab and robotaxi under saved_models.
if ($Robots -contains 'roboracer' -or $Robots -contains 'robotaxi') { $Robots = @($Robots + 'roboracer', 'robotaxi' | Select-Object -Unique) }

$arguments = @('compose', 'exec', '-T', 'dashboard', 'node', '/dashboard/tools/lab_snapshot.js', 'restore', '--repo', $Repo, '--tag', $Tag)
if ($SkipMedia) { $arguments += '--skip-media' }
if ($Robots.Count) { $arguments += @('--robot', ($Robots -join ',')) }

Push-Location $RepoDir
$old = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    & docker @arguments 2>&1 | ForEach-Object { Write-Host "$_" }
    $code = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $old
    Pop-Location
}
if ($code -ne 0) { throw "restore failed (exit $code). Is the stack up? scripts\Start-Stack.ps1, then run this again; it resumes." }
if ($SkipGyms) { return }

$tmp = Join-Path $env:TEMP 'rl-robotlab-snapshot'
New-Item -ItemType Directory -Force $tmp, $GymsRoot | Out-Null
Invoke-WebRequest "$Base/manifest.json" -OutFile (Join-Path $tmp 'manifest.json') -UseBasicParsing
$manifest = Get-Content (Join-Path $tmp 'manifest.json') -Raw | ConvertFrom-Json
$gyms = @(@($manifest.assets) | Where-Object { $_.kind -eq 'gym' -and (-not $Robots.Count -or $Robots -contains $_.robot) })

function Get-Sha256([string]$File) { (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLower() }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$todo = @($gyms | Where-Object {
    $marker = Join-Path (Join-Path $GymsRoot $_.folder) '.roboracer-client.json'
    -not ((Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json).sha256 -eq $_.sha256))
})
Write-Host "  gyms: $($todo.Count) of $($gyms.Count) Unity builds to install in $GymsRoot"
$i = 0
foreach ($a in $todo) {
    $i++
    $dest = Join-Path $GymsRoot $a.folder
    $zip = Join-Path $tmp $a.name
    Write-Host "  [$i/$($todo.Count)] $($a.folder) ($([math]::Round($a.bytes / 1MB)) MB)"
    if (-not ((Test-Path -LiteralPath $zip) -and (Get-Sha256 $zip) -eq $a.sha256)) {
        Invoke-WebRequest "$Base/$($a.name)" -OutFile $zip -UseBasicParsing
        if ((Get-Sha256 $zip) -ne $a.sha256) { Remove-Item -LiteralPath $zip; throw "$($a.name): sha256 does not match the manifest (download corrupted?)" }
    }
    $unpack = "$dest.unpacking"
    if (Test-Path -LiteralPath $unpack) { Remove-Item -LiteralPath $unpack -Recurse -Force }
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $unpack)
    if (-not (Test-Path -LiteralPath (Join-Path $unpack $GymExe))) { throw "$($a.name) has no '$GymExe' at its top level" }
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    Move-Item -LiteralPath $unpack -Destination $dest
    [pscustomobject]@{ gym = $a.folder; source = "$Base/$($a.name)"; sha256 = $a.sha256; installedAt = (Get-Date).ToString('s') } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dest '.roboracer-client.json') -Encoding UTF8
    Remove-Item -LiteralPath $zip
}
Write-Host 'Gyms done.'
