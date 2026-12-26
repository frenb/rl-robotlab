<#
.SYNOPSIS
    Publish this lab's runs, models, gyms, designs and clips as a snapshot that
    collaborators restore with Restore-LabSnapshot.ps1.

.DESCRIPTION
    1. Exports the MongoDB documents the dashboard lists and the clips, GIFs,
       ONNX exports and run metadata under ..\saved_models
       (dashboard/tools/lab_snapshot.js, run in the dashboard container).
       Gym .exe paths become %LOCALAPPDATA%\Programs\rl-robotlab\gyms\<folder>\...,
       the same on every machine; the export stops if a field still holds a
       path on this machine or looks like a credential. Training telemetry
       (`logs`), checkpoints, SMART-E chats and research, and machine-local
       state stay behind; unfinished work arrives cancelled.
    2. Zips the Unity build of every active gym (one zip per build folder).
    3. Uploads the archives that changed since the last snapshot to the
       GitHub release -Tag (created if missing, never marked latest), then
       manifest.json, then removes archives the new manifest no longer lists.

    The release is public on a public repo. Needs the stack running and gh
    signed in with write access to -Repo.

.PARAMETER Repo
    GitHub repo holding the release. Default frenb/rl-robotlab.

.PARAMETER Tag
    Release tag. Default lab-snapshot.

.PARAMETER DryRun
    Export the database and list what would be uploaded; builds no archives
    and uploads nothing.

.EXAMPLE
    .\scripts\Publish-LabSnapshot.ps1 -DryRun
.EXAMPLE
    .\scripts\Publish-LabSnapshot.ps1
#>
[CmdletBinding()]
param(
    [string]$Repo = 'frenb/rl-robotlab',
    [string]$Tag = 'lab-snapshot',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoDir = Split-Path $PSScriptRoot -Parent
$Stage = Join-Path (Split-Path $RepoDir -Parent) 'saved_models\.lab-snapshot\out'
$StageInContainer = '/saved_models/.lab-snapshot/out'

# gh and docker write progress to stderr, which Windows PowerShell 5.1 turns
# into terminating errors under 'Stop'; judge them by exit code instead.
function Invoke-Tool([string]$Exe, [string[]]$Arguments, [switch]$Echo) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $Exe @Arguments 2>&1 | ForEach-Object { $l = "$_"; if ($Echo) { Write-Host $l }; $l }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    [pscustomobject]@{ Code = $code; Out = @($lines) }
}

if ((Invoke-Tool 'gh' @('auth', 'status')).Code -ne 0) { throw 'gh is not signed in; run gh auth login' }

# Archives an interrupted run already built stay in $Stage and are reused.
New-Item -ItemType Directory -Path $Stage -Force | Out-Null
$isArchive = { $_.Name -like 'media-*.tar' -or $_.Name -like 'gym-*.zip' }
Get-ChildItem $Stage -File | Where-Object { -not (& $isArchive) } | Remove-Item

$exists = (Invoke-Tool 'gh' @('release', 'view', $Tag, '-R', $Repo, '--json', 'tagName')).Code -eq 0
$exportArgs = @('compose', 'exec', '-T', 'dashboard', 'node', '/dashboard/tools/lab_snapshot.js', 'export', '--out', $StageInContainer)
if ($exists) {
    $r = Invoke-Tool 'gh' @('release', 'download', $Tag, '-R', $Repo, '-p', 'manifest.json', '-D', $Stage, '--clobber')
    if ($r.Code -eq 0) {
        Move-Item (Join-Path $Stage 'manifest.json') (Join-Path $Stage 'previous.json')
        $exportArgs += @('--previous', "$StageInContainer/previous.json")
    }
}
if ($DryRun) { $exportArgs += '--dry-run' }

Push-Location $RepoDir
try { $export = Invoke-Tool 'docker' $exportArgs -Echo } finally { Pop-Location }
if ($export.Code -ne 0) { throw "export failed (exit $($export.Code))" }
$result = ($export.Out | Where-Object { $_ -like 'RESULT *' } | Select-Object -Last 1) -replace '^RESULT ', '' | ConvertFrom-Json

$previousFile = Join-Path $Stage 'previous.json'
$previous = if (Test-Path $previousFile) { Get-Content $previousFile -Raw | ConvertFrom-Json } else { $null }
$prevGyms = @{}
$prevGymsByFolder = @{}
if ($previous) {
    @($previous.assets) | Where-Object { $_.kind -eq 'gym' } | ForEach-Object {
        $prevGyms[$_.name] = $_
        if ($_.folder) { $prevGymsByFolder[$_.folder] = $_ }
    }
}

# The Unity builds active gyms use, one zip per build folder, named by a hash
# of the folder's file list so an unchanged build is not zipped or uploaded
# again. The DoNotShip folders are Unity's debug symbols.
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
function Get-GymFiles([string]$Dir) {
    $root = (Resolve-Path -LiteralPath $Dir).Path.TrimEnd('\')
    Get-ChildItem -LiteralPath $root -Recurse -File -Force |
        Where-Object { $_.FullName -notmatch '_DoNotShip\\' -and $_.Name -ne '.roboracer-client.json' } |
        Sort-Object FullName |
        ForEach-Object { [pscustomobject]@{ File = $_; Rel = $_.FullName.Substring($root.Length + 1) } }
}
$gymAssets = @()
$gymUpload = @()
Write-Host ''
Write-Host "Packaging $(@($result.gyms).Count) gym build(s) ..."
foreach ($g in @($result.gyms)) {
    # A machine restored from a snapshot names builds under %LOCALAPPDATA%.
    $source = [Environment]::ExpandEnvironmentVariables($g.source)
    if (-not (Test-Path -LiteralPath $source)) {
        # Not on this machine (e.g. one restored from a snapshot without every
        # build): keep the zip the release already has rather than delete it.
        if ($prevGymsByFolder.ContainsKey($g.folder)) {
            Write-Warning "gym build $($g.folder) is not at $source; keeping the published $($prevGymsByFolder[$g.folder].name)"
            $gymAssets += $prevGymsByFolder[$g.folder]
        } else {
            Write-Warning "gym build $($g.folder) is not at $source and the release has no zip of it; the snapshot will not ship it"
        }
        continue
    }
    $files = @(Get-GymFiles $source)
    $listing = ($files | ForEach-Object { '{0}|{1}|{2}' -f $_.Rel, $_.File.Length, $_.File.LastWriteTimeUtc.Ticks }) -join "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    $hash = (-join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($listing)) | ForEach-Object { $_.ToString('x2') })).Substring(0, 12)
    $name = 'gym-{0}-{1}.zip' -f ($g.folder -replace '[^A-Za-z0-9._-]', '_'), $hash
    if ($prevGyms.ContainsKey($name)) { $gymAssets += $prevGyms[$name]; continue }
    $bytes = ($files | ForEach-Object { $_.File.Length } | Measure-Object -Sum).Sum
    if ($DryRun) {
        Write-Host "  would package $name ($($files.Count) files, $([math]::Round($bytes / 1MB)) MB)"
        $gymAssets += [pscustomobject]@{ name = $name; bytes = $bytes }
        $gymUpload += $name
        continue
    }
    $zip = Join-Path $Stage $name
    if (Test-Path $zip) {
        Write-Host "  $name already packaged by an earlier run"
    } else {
        Write-Host "  packaging $name ($($files.Count) files, $([math]::Round($bytes / 1MB)) MB)"
        if (Test-Path "$zip.tmp") { Remove-Item "$zip.tmp" }
        $archive = [IO.Compression.ZipFile]::Open("$zip.tmp", [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($f in $files) {
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $f.File.FullName, $f.Rel.Replace('\', '/'), [IO.Compression.CompressionLevel]::Optimal)
            }
        } finally { $archive.Dispose() }
        Move-Item "$zip.tmp" $zip
    }
    $gymAssets += [pscustomobject]@{
        name = $name; kind = 'gym'; folder = $g.folder; robot = $g.robot; files = $files.Count
        bytes = (Get-Item $zip).Length; sha256 = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    }
    $gymUpload += $name
}

$upload = @($result.upload) + $gymUpload
$uploadBytes = [int64]$result.bytes + [int64](($gymAssets | Where-Object { $gymUpload -contains $_.name } | ForEach-Object { $_.bytes } | Measure-Object -Sum).Sum)
$mb = [math]::Round($uploadBytes / 1MB)
$manifestFile = Join-Path $Stage 'manifest.json'
$manifest = Get-Content $manifestFile -Raw | ConvertFrom-Json
$keep = @(@($manifest.assets) | ForEach-Object { $_.name }) + @($gymAssets | ForEach-Object { $_.name })
$stale = if ($previous) { @(@($previous.assets) | ForEach-Object { $_.name } | Where-Object { $keep -notcontains $_ }) } else { @() }

if ($DryRun) {
    Write-Host ''
    Write-Host "Would upload $($upload.Count) file(s), $mb MB, to $Repo release $Tag and remove $($stale.Count) stale one(s)."
    Get-ChildItem $Stage -File | Where-Object { -not (& $isArchive) } | Remove-Item
    return
}

$manifest.assets = @($manifest.assets) + $gymAssets
$manifest | Add-Member -NotePropertyName gyms_root -NotePropertyValue '%LOCALAPPDATA%\Programs\rl-robotlab\gyms' -Force
[IO.File]::WriteAllText($manifestFile, ($manifest | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))

if (-not $exists) {
    $notes = 'Runs, models, gyms, designs and training clips of the lab, for collaborators. Restore with scripts\Restore-LabSnapshot.ps1 (the installer does it after seeding). Not a software release.'
    $r = Invoke-Tool 'gh' @('release', 'create', $Tag, '-R', $Repo, '--title', 'Lab snapshot', '--notes', $notes, '--latest=false')
    if ($r.Code -ne 0) { throw "could not create release ${Tag}: $($r.Out -join ' ')" }
}

Get-ChildItem $Stage -File | Where-Object { (& $isArchive) -and $upload -notcontains $_.Name } | Remove-Item

# Names carry a hash of their contents: one already on the release at the
# same size was uploaded by an interrupted run.
$onRelease = @{}
$r = Invoke-Tool 'gh' @('release', 'view', $Tag, '-R', $Repo, '--json', 'assets')
if ($r.Code -eq 0) { (($r.Out -join "`n") | ConvertFrom-Json).assets | ForEach-Object { $onRelease[$_.name] = [int64]$_.size } }

Write-Host ''
Write-Host "Uploading $($upload.Count) file(s), $mb MB ..."
$i = 0
foreach ($name in $upload) {
    $i++
    $file = Join-Path $Stage $name
    $size = (Get-Item $file).Length
    if ($onRelease.ContainsKey($name) -and $onRelease[$name] -eq $size) {
        Write-Host "  [$i/$($upload.Count)] $name already on the release"
    } else {
        Write-Host "  [$i/$($upload.Count)] $name ($([math]::Round($size / 1MB)) MB)"
        $r = Invoke-Tool 'gh' @('release', 'upload', $Tag, $file, '-R', $Repo, '--clobber')
        if ($r.Code -ne 0) { throw "upload of $name failed: $($r.Out -join ' '). Run this again to resume." }
    }
    Remove-Item $file
}
# Last, so a restore never reads a manifest whose archives are still uploading.
$r = Invoke-Tool 'gh' @('release', 'upload', $Tag, (Join-Path $Stage 'manifest.json'), '-R', $Repo, '--clobber')
if ($r.Code -ne 0) { throw "upload of manifest.json failed: $($r.Out -join ' ')" }
foreach ($name in $stale) {
    $r = Invoke-Tool 'gh' @('release', 'delete-asset', $Tag, $name, '-R', $Repo, '-y')
    if ($r.Code -ne 0) { Write-Warning "could not remove stale $name from ${Tag}: $($r.Out -join ' ')" }
}
Remove-Item $Stage -Recurse -Force
Write-Host "Published https://github.com/$Repo/releases/tag/$Tag"
