[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code ${LASTEXITCODE}: $FilePath $($Arguments -join ' ')"
    }
}

function Invoke-QuietCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = ((& $FilePath @Arguments 2>$null) | Out-String).Trim()
        return @{ ExitCode = $LASTEXITCODE; Output = $out }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Remove-LongPathTree {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $empty = Join-Path ([IO.Path]::GetTempPath()) ('sc-empty-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $empty | Out-Null
    try {
        # robocopy handles >260-char paths cleanly where PowerShell 5.1 Remove-Item fails.
        & robocopy.exe $empty $Path /MIR /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
        $global:LASTEXITCODE = 0
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
    } finally {
        Remove-Item -LiteralPath $empty -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Copy-OrHardlinkFile {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    if (Test-Path -LiteralPath $Destination -PathType Leaf) {
        Remove-Item -LiteralPath $Destination -Force
    }
    try {
        New-Item -ItemType HardLink -Path $Destination -Target $Source | Out-Null
    } catch {
        Copy-Item -LiteralPath $Source -Destination $Destination -Force
    }
}

function Save-FileToCache {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$CacheDir,
        [string]$PythonExe
    )
    $name = Split-Path -Leaf $Source
    $dest = Join-Path $CacheDir $name
    if (Test-Path -LiteralPath $dest -PathType Leaf) {
        if ($PythonExe) {
            $sameRes = Invoke-QuietCapture $PythonExe @('-c', 'import os, sys; print(int(os.path.samefile(sys.argv[1], sys.argv[2])))', $Source, $dest)
            if ($sameRes.ExitCode -eq 0 -and $sameRes.Output -eq '1') { return }
        } else {
            $srcHash = (Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash
            $dstHash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
            if ($srcHash -eq $dstHash) { return }
        }
    }
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    $tmp = Join-Path $CacheDir ($name + '.tmp-' + [guid]::NewGuid().ToString('N'))
    try {
        Copy-OrHardlinkFile -Source $Source -Destination $tmp
        Move-Item -LiteralPath $tmp -Destination $dest -Force
    } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}

function Stop-SccacheServer {
    param([string]$SccacheExe)
    if (-not $SccacheExe -or -not (Test-Path -LiteralPath $SccacheExe -PathType Leaf)) { return }
    $null = Invoke-QuietCapture $SccacheExe @('--stop-server')
    $global:LASTEXITCODE = 0
}

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$JobTools = Join-Path $RepoDir '.t'
$ArtifactsDir = if ($env:BUILDLAB_ARTIFACTS) { $env:BUILDLAB_ARTIFACTS } else { Join-Path $RepoDir 'dist' }

New-Item -ItemType Directory -Force -Path $JobTools, $ArtifactsDir | Out-Null

# Opt-in-by-default persistent host cache (disable with STRATACAT_NO_CACHE=1).
# Keeps extracted toolchains, verified upstream downloads, and sccache across BuildLab runs.
$UseCache = ($env:STRATACAT_NO_CACHE -ne '1')
$CacheRoot = if ($env:STRATACAT_WIN_CACHE_DIR) { $env:STRATACAT_WIN_CACHE_DIR } else { 'C:\stratacat-cache' }
if ($UseCache) {
    try {
        New-Item -ItemType Directory -Force -Path $CacheRoot | Out-Null
        $probe = Join-Path $CacheRoot ('.write-probe-' + [guid]::NewGuid().ToString('N'))
        [IO.File]::WriteAllText($probe, 'ok')
        Remove-Item -LiteralPath $probe -Force
    } catch {
        Write-Host "Cache root $CacheRoot is not writable ($($_.Exception.Message)); falling back to job-scoped staging."
        $UseCache = $false
    }
}

$ToolCache = if ($UseCache) { Join-Path $CacheRoot 'tools\v1' } else { $JobTools }
$CacheDownloads = if ($UseCache) { Join-Path $CacheRoot 'downloads' } else { $null }
$SccacheDataDir = if ($UseCache) { Join-Path $CacheRoot 'sccache' } else { $null }
New-Item -ItemType Directory -Force -Path $ToolCache | Out-Null

# Keep source and object directories under Mozilla's 62-char Windows path limit.
# Using a locked canonical workspace path inside the cache keeps compiler paths
# identical across BuildLab runs so sccache achieves high C/C++ and Rust hit rates.
$WorkLockStream = $null
$WorkRoot = $null
$SrcDir = Join-Path $RepoDir 's'
$ObjDir = Join-Path $RepoDir 'o'
if ($UseCache) {
    $WorkLockPath = Join-Path $CacheRoot 'w.lock'
    try {
        $WorkLockStream = [IO.File]::Open(
            $WorkLockPath,
            [IO.FileMode]::OpenOrCreate,
            [IO.FileAccess]::ReadWrite,
            [IO.FileShare]::None
        )
        $WorkRoot = Join-Path $CacheRoot 'w'
        New-Item -ItemType Directory -Force -Path $WorkRoot | Out-Null
        $SrcDir = Join-Path $WorkRoot 's'
        $ObjDir = Join-Path $WorkRoot 'o'
    } catch {
        Write-Host "Canonical cache workspace lock $WorkLockPath is busy; using job-scoped s/o paths."
        $WorkLockStream = $null
        $WorkRoot = $null
    }
}
$env:STRATACAT_SRC_DIR = ($SrcDir -replace '\\', '/')
$env:STRATACAT_OBJ_DIR = ($ObjDir -replace '\\', '/')
$SccacheExe = $null

try {

# Always start with a completely clean source and object tree so builds remain reproducible.
Remove-LongPathTree $SrcDir
Remove-LongPathTree $ObjDir
if ($WorkRoot -and (Test-Path -LiteralPath $WorkRoot -PathType Container)) {
    Get-ChildItem -LiteralPath $WorkRoot -Force -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -like '.patch.*' -or $_.Name -like '*.lock*'
    } | ForEach-Object {
        Remove-LongPathTree $_.FullName
    }
}

$env:MOZBUILD_STATE_PATH = Join-Path $ToolCache 'mb'
$env:GOROOT = Join-Path $ToolCache 'go-1.27.5'
$env:GOPATH = Join-Path $JobTools 'gopath'
$env:GOCACHE = if ($UseCache) { Join-Path $CacheRoot 'gocache' } else { Join-Path $JobTools 'gocache' }
$env:GOMODCACHE = if ($UseCache) { Join-Path $CacheRoot 'gomodcache' } else { Join-Path $JobTools 'gomodcache' }
$env:XDG_CACHE_HOME = Join-Path $JobTools 'xdg-cache'
$env:UV_CACHE_DIR = Join-Path $ToolCache 'uv-cache'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $ToolCache 'uv-python'
$env:STRATACAT_DISABLE_TESTS = '1'
if (-not $env:RUSTUP_HOME) {
    $env:RUSTUP_HOME = Join-Path $env:USERPROFILE '.rustup'
}
$env:CARGO_HOME = Join-Path $ToolCache 'cargo'

Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$modeLabel = if ($UseCache) { "persistent cache at $CacheRoot (tools: $ToolCache)" } else { "job-scoped staging in $JobTools" }
Write-Host "=== [1/6] Staging Windows x64 toolchain using $modeLabel ==="

# 1a. Go 1.27.5
$GoDir = $env:GOROOT
$GoReady = Join-Path $GoDir '.ready'
$GoExe = Join-Path $GoDir 'bin\go.exe'
if (-not ((Test-Path -LiteralPath $GoReady -PathType Leaf) -and (Test-Path -LiteralPath $GoExe -PathType Leaf))) {
    Remove-LongPathTree $GoDir
    $GoZip = Join-Path $JobTools 'go1.27.5.windows-amd64.zip'
    $GoStage = Join-Path $ToolCache ('go-1.27.5.tmp-' + [guid]::NewGuid().ToString('N'))
    try {
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $GoZip, 'https://dl.google.com/go/go1.27.5.windows-amd64.zip')
        [IO.Compression.ZipFile]::ExtractToDirectory($GoZip, $GoStage)
        $ExtractedGo = Join-Path $GoStage 'go'
        if (-not (Test-Path -LiteralPath (Join-Path $ExtractedGo 'bin\go.exe') -PathType Leaf)) {
            throw "Missing extracted Go executable under $ExtractedGo"
        }
        Move-Item -LiteralPath $ExtractedGo -Destination $GoDir
        [IO.File]::WriteAllText($GoReady, 'go1.27.5')
    } finally {
        Remove-LongPathTree $GoStage
        Remove-Item -LiteralPath $GoZip -Force -ErrorAction SilentlyContinue
    }
}
if (-not (Test-Path -LiteralPath $GoExe -PathType Leaf)) {
    throw "Missing Go executable at $GoExe"
}

# 1b. Portable 7-Zip and MozillaBuild 4.1 (extracted without running installer or touching registry)
$SevenZDir = Join-Path $ToolCache '7zip-2301'
$SevenZReady = Join-Path $SevenZDir '.ready'
$SevenZ = Join-Path $SevenZDir '7z.exe'
if (-not ((Test-Path -LiteralPath $SevenZReady -PathType Leaf) -and (Test-Path -LiteralPath $SevenZ -PathType Leaf))) {
    Remove-LongPathTree $SevenZDir
    $SevenZr = Join-Path $JobTools '7zr.exe'
    $SevenZInstaller = Join-Path $JobTools '7z2301-x64.exe'
    $SevenZTmp = Join-Path $ToolCache ('7zip-2301.tmp-' + [guid]::NewGuid().ToString('N'))
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $SevenZr, 'https://www.7-zip.org/a/7zr.exe')
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $SevenZInstaller, 'https://www.7-zip.org/a/7z2301-x64.exe')
    Invoke-Checked $SevenZr @('x', '-y', "-o$SevenZTmp", $SevenZInstaller)
    if (-not (Test-Path -LiteralPath (Join-Path $SevenZTmp '7z.exe') -PathType Leaf)) {
        Remove-LongPathTree $SevenZTmp
        throw "Missing extracted 7z.exe under $SevenZTmp"
    }
    Move-Item -LiteralPath $SevenZTmp -Destination $SevenZDir
    Remove-Item -LiteralPath $SevenZr, $SevenZInstaller -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText($SevenZReady, '23.01')
}

$MozillaBuildDir = Join-Path $ToolCache 'mbld-4.1'
$MozillaBuildReady = Join-Path $MozillaBuildDir '.ready'
$BashExe = Join-Path $MozillaBuildDir 'msys2\usr\bin\bash.exe'
$ShExe = Join-Path $MozillaBuildDir 'msys2\usr\bin\sh.exe'
if (-not ((Test-Path -LiteralPath $MozillaBuildReady -PathType Leaf) -and (Test-Path -LiteralPath $BashExe -PathType Leaf))) {
    Remove-LongPathTree $MozillaBuildDir
    $MozillaBuildInstaller = Join-Path $JobTools 'MozillaBuildSetup-4.1.exe'
    $MbTmp = Join-Path $ToolCache ('mbld-4.1.tmp-' + [guid]::NewGuid().ToString('N'))
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $MozillaBuildInstaller, 'https://ftp.mozilla.org/pub/mozilla/libraries/win32/MozillaBuildSetup-4.1.exe')
    Invoke-Checked $SevenZ @('x', '-y', "-o$MbTmp", $MozillaBuildInstaller)
    $VersionFile = Join-Path $MbTmp 'VERSION'
    if (-not (Test-Path -LiteralPath $VersionFile -PathType Leaf)) {
        Set-Content -LiteralPath $VersionFile -Value '4.1' -Encoding ASCII
    }
    if (-not (Test-Path -LiteralPath (Join-Path $MbTmp 'msys2\usr\bin\bash.exe') -PathType Leaf)) {
        Remove-LongPathTree $MbTmp
        throw "Missing MozillaBuild bash.exe under $MbTmp"
    }
    Move-Item -LiteralPath $MbTmp -Destination $MozillaBuildDir
    Remove-Item -LiteralPath $MozillaBuildInstaller -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText($MozillaBuildReady, '4.1')
}
New-Item -ItemType Directory -Force -Path (Join-Path $MozillaBuildDir 'msys2\tmp') | Out-Null
if (-not (Test-Path -LiteralPath $BashExe -PathType Leaf)) {
    throw "Missing MozillaBuild bash.exe at $BashExe"
}

$env:MOZILLABUILD = $MozillaBuildDir
$env:CONFIG_SHELL = ($ShExe -replace '\\', '/')
$env:MSYSTEM = 'MINGW64'
$env:CHERE_INVOKING = '1'
$env:MSYS2_PATH_TYPE = 'inherit'

# 1c. Select Python 3.12 (MozillaBuild's bundled python3 if 3.12, else cached uv Python 3.12)
$Py312 = $null
$MbPython = Join-Path $MozillaBuildDir 'python3\python.exe'
if (Test-Path -LiteralPath $MbPython -PathType Leaf) {
    $verRes = Invoke-QuietCapture $MbPython @('-c', 'import sys; print(sys.version_info[0], sys.version_info[1], sep=chr(46))')
    if ($verRes.ExitCode -eq 0 -and $verRes.Output -eq '3.12') {
        $Py312 = $MbPython
    }
}
if (-not $Py312) {
    $UvDir = Join-Path $ToolCache 'uv'
    $UvReady = Join-Path $UvDir '.ready'
    $UvExe = $null
    if (Test-Path -LiteralPath $UvReady -PathType Leaf) {
        $foundUv = Get-ChildItem -LiteralPath $UvDir -Recurse -Filter 'uv.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($foundUv) { $UvExe = $foundUv.FullName }
    }
    if (-not $UvExe) {
        Remove-LongPathTree $UvDir
        $UvZip = Join-Path $JobTools 'uv-x86_64-pc-windows-msvc.zip'
        $UvTmp = Join-Path $ToolCache ('uv.tmp-' + [guid]::NewGuid().ToString('N'))
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $UvZip, 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip')
        [IO.Compression.ZipFile]::ExtractToDirectory($UvZip, $UvTmp)
        $foundUv = Get-ChildItem -LiteralPath $UvTmp -Recurse -Filter 'uv.exe' -File | Select-Object -First 1
        if (-not $foundUv) {
            Remove-LongPathTree $UvTmp
            throw "Missing uv.exe after extracting $UvZip"
        }
        Move-Item -LiteralPath $UvTmp -Destination $UvDir
        Remove-Item -LiteralPath $UvZip -Force -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText($UvReady, 'ok')
        $UvExe = (Get-ChildItem -LiteralPath $UvDir -Recurse -Filter 'uv.exe' -File | Select-Object -First 1).FullName
    }
    $cachedPyRes = Invoke-QuietCapture $UvExe @('python', 'find', '--managed-python', '3.12')
    if ($cachedPyRes.ExitCode -eq 0 -and $cachedPyRes.Output -and (Test-Path -LiteralPath $cachedPyRes.Output -PathType Leaf)) {
        $Py312 = $cachedPyRes.Output
    } else {
        Invoke-Checked $UvExe @('python', 'install', '3.12')
        $pyRes = Invoke-QuietCapture $UvExe @('python', 'find', '--managed-python', '3.12')
        $Py312 = $pyRes.Output
        if ($pyRes.ExitCode -ne 0 -or -not $Py312) {
            throw 'Failed to resolve uv managed Python 3.12'
        }
    }
}
$env:STRATACAT_PYTHON = ($Py312 -replace '\\', '/')

# 1d. Node.js 22.21.1 and NASM 2.16.03
$NodeDir = Join-Path $ToolCache 'node-v22.21.1-win-x64'
$NodeReady = Join-Path $NodeDir '.ready'
$NodeExe = Join-Path $NodeDir 'node.exe'
if (-not ((Test-Path -LiteralPath $NodeReady -PathType Leaf) -and (Test-Path -LiteralPath $NodeExe -PathType Leaf))) {
    Remove-LongPathTree $NodeDir
    $NodeZip = Join-Path $JobTools 'node-v22.21.1-win-x64.zip'
    $NodeStage = Join-Path $ToolCache ('node-22.21.1.tmp-' + [guid]::NewGuid().ToString('N'))
    try {
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $NodeZip, 'https://nodejs.org/dist/v22.21.1/node-v22.21.1-win-x64.zip')
        [IO.Compression.ZipFile]::ExtractToDirectory($NodeZip, $NodeStage)
        $ExtractedNode = Join-Path $NodeStage 'node-v22.21.1-win-x64'
        if (-not (Test-Path -LiteralPath (Join-Path $ExtractedNode 'node.exe') -PathType Leaf)) {
            throw "Missing extracted node.exe under $ExtractedNode"
        }
        Move-Item -LiteralPath $ExtractedNode -Destination $NodeDir
        [IO.File]::WriteAllText($NodeReady, '22.21.1')
    } finally {
        Remove-LongPathTree $NodeStage
        Remove-Item -LiteralPath $NodeZip -Force -ErrorAction SilentlyContinue
    }
}
$env:NODEJS = ($NodeExe -replace '\\', '/')

$NasmDir = Join-Path $ToolCache 'nasm-2.16.03'
$NasmReady = Join-Path $NasmDir '.ready'
$NasmExe = Join-Path $NasmDir 'nasm.exe'
if (-not ((Test-Path -LiteralPath $NasmReady -PathType Leaf) -and (Test-Path -LiteralPath $NasmExe -PathType Leaf))) {
    Remove-LongPathTree $NasmDir
    $NasmZip = Join-Path $JobTools 'nasm-2.16.03-win64.zip'
    $NasmStage = Join-Path $ToolCache ('nasm-2.16.03.tmp-' + [guid]::NewGuid().ToString('N'))
    try {
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $NasmZip, 'https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip')
        [IO.Compression.ZipFile]::ExtractToDirectory($NasmZip, $NasmStage)
        $ExtractedNasm = Join-Path $NasmStage 'nasm-2.16.03'
        if (-not (Test-Path -LiteralPath (Join-Path $ExtractedNasm 'nasm.exe') -PathType Leaf)) {
            throw "Missing extracted nasm.exe under $ExtractedNasm"
        }
        Move-Item -LiteralPath $ExtractedNasm -Destination $NasmDir
        [IO.File]::WriteAllText($NasmReady, '2.16.03')
    } finally {
        Remove-LongPathTree $NasmStage
        Remove-Item -LiteralPath $NasmZip -Force -ErrorAction SilentlyContinue
    }
}
$env:NASM = ($NasmExe -replace '\\', '/')

# 1d-2. Windows App SDK 2.2.0 DLLs (pinned in ESR 153 toolchains.yml) and windows-rs 0.62.2 crate
$WinAppSdkDir = Join-Path $ToolCache 'winappsdk-2.2.0'
$WinAppReady = Join-Path $WinAppSdkDir '.ready'
$winAppDlls = @(
    'CoreMessagingXP.dll',
    'marshal.dll',
    'Microsoft.InputStateManager.dll',
    'Microsoft.Internal.FrameworkUdk.dll',
    'Microsoft.UI.Composition.OSSupport.dll',
    'Microsoft.UI.Input.dll',
    'Microsoft.UI.Windowing.Core.dll',
    'Microsoft.UI.Windowing.dll',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.Insights.Resource.dll'
)
$winAppCached = (Test-Path -LiteralPath $WinAppReady -PathType Leaf)
if ($winAppCached) {
    foreach ($dll in $winAppDlls) {
        if (-not (Test-Path -LiteralPath (Join-Path $WinAppSdkDir $dll) -PathType Leaf)) {
            $winAppCached = $false
            break
        }
    }
}
if (-not $winAppCached) {
    Remove-LongPathTree $WinAppSdkDir
    $WinAppZip = Join-Path $JobTools 'Microsoft.WindowsAppRuntime.Redist.2.2.zip'
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $WinAppZip, 'https://aka.ms/windowsappsdk/2.2/2.2.0/Microsoft.WindowsAppRuntime.Redist.2.2.zip')
    $winAppHash = (Get-FileHash -LiteralPath $WinAppZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($winAppHash -ne 'ab078d5b1d730f093ed4e1a33d0e709d1dbca85fa4a10f546cc6824e3b48057f') {
        throw "SHA-256 mismatch for Microsoft.WindowsAppRuntime.Redist.2.2.zip: $winAppHash"
    }
    $WinAppMsixDir = Join-Path $JobTools 'winappsdk-msix'
    $WinAppTmp = Join-Path $ToolCache ('winappsdk-2.2.0.tmp-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $WinAppMsixDir, $WinAppTmp | Out-Null
    Invoke-Checked $SevenZ @('e', '-y', "-o$WinAppMsixDir", $WinAppZip, 'MSIX/win10-x64/Microsoft.WindowsAppRuntime.2.msix')
    $WinAppMsix = Join-Path $WinAppMsixDir 'Microsoft.WindowsAppRuntime.2.msix'
    if (-not (Test-Path -LiteralPath $WinAppMsix -PathType Leaf)) {
        Remove-LongPathTree $WinAppTmp
        throw "Missing extracted Microsoft.WindowsAppRuntime.2.msix at $WinAppMsix"
    }
    Invoke-Checked $SevenZ (@('e', '-y', "-o$WinAppTmp", $WinAppMsix) + $winAppDlls)
    foreach ($dll in $winAppDlls) {
        if (-not (Test-Path -LiteralPath (Join-Path $WinAppTmp $dll) -PathType Leaf)) {
            Remove-LongPathTree $WinAppTmp
            throw "Missing Windows App SDK DLL: $dll"
        }
    }
    Move-Item -LiteralPath $WinAppTmp -Destination $WinAppSdkDir
    Remove-Item -LiteralPath $WinAppZip, $WinAppMsixDir -Recurse -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText($WinAppReady, '2.2.0')
}
$env:MOZ_WINDOWS_APP_SDK_DIR = ($WinAppSdkDir -replace '\\', '/')

$WinRsDir = Join-Path $ToolCache 'windows-rs-0.62.2'
$WinRsReady = Join-Path $WinRsDir '.ready'
if (-not ((Test-Path -LiteralPath $WinRsReady -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $WinRsDir 'Cargo.toml') -PathType Leaf))) {
    Remove-LongPathTree $WinRsDir
    $WinRsCrate = Join-Path $JobTools 'windows-0.62.2.crate'
    $WinRsStage = Join-Path $ToolCache ('windows-rs-0.62.2.tmp-' + [guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Force -Path $WinRsStage | Out-Null
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $WinRsCrate, 'https://static.crates.io/crates/windows/windows-0.62.2.crate')
        Invoke-Checked 'C:\Windows\System32\tar.exe' @('-xzf', $WinRsCrate, '-C', $WinRsStage)
        $ExtractedWinRs = Join-Path $WinRsStage 'windows-0.62.2'
        if (-not (Test-Path -LiteralPath (Join-Path $ExtractedWinRs 'Cargo.toml') -PathType Leaf)) {
            throw "Missing extracted windows-0.62.2 crate at $ExtractedWinRs"
        }
        Move-Item -LiteralPath $ExtractedWinRs -Destination $WinRsDir
        [IO.File]::WriteAllText($WinRsReady, '0.62.2')
    } finally {
        Remove-LongPathTree $WinRsStage
        Remove-Item -LiteralPath $WinRsCrate -Force -ErrorAction SilentlyContinue
    }
}
$env:MOZ_WINDOWS_RS_DIR = ($WinRsDir -replace '\\', '/')

# 1d-3. Pinned sccache 0.21.0 (used when persistent cache is active)
$SccacheBinDir = $null
if ($UseCache) {
    $SccacheDir = Join-Path $ToolCache 'sccache-0.21.0'
    $SccacheReady = Join-Path $SccacheDir '.ready'
    $SccacheCandidate = Join-Path $SccacheDir 'sccache.exe'
    if (-not ((Test-Path -LiteralPath $SccacheReady -PathType Leaf) -and (Test-Path -LiteralPath $SccacheCandidate -PathType Leaf))) {
        Remove-LongPathTree $SccacheDir
        $SccacheZip = Join-Path $JobTools 'sccache-v0.21.0-x86_64-pc-windows-msvc.zip'
        $SccacheStage = Join-Path $JobTools 'sccache-stage'
        Remove-LongPathTree $SccacheStage
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $SccacheZip, 'https://github.com/mozilla/sccache/releases/download/v0.21.0/sccache-v0.21.0-x86_64-pc-windows-msvc.zip')
        $sccacheHash = (Get-FileHash -LiteralPath $SccacheZip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($sccacheHash -ne '1a2b19e68170ce500784a9d252c2a63eeca37fe5649bccb6a6bc681072241a34') {
            throw "SHA-256 mismatch for sccache-v0.21.0-x86_64-pc-windows-msvc.zip: $sccacheHash"
        }
        [IO.Compression.ZipFile]::ExtractToDirectory($SccacheZip, $SccacheStage)
        $extractedBin = Get-ChildItem -LiteralPath $SccacheStage -Recurse -Filter 'sccache.exe' -File | Select-Object -First 1
        if (-not $extractedBin) {
            throw "Missing sccache.exe after extracting $SccacheZip"
        }
        $SccacheTmp = Join-Path $ToolCache ('sccache-0.21.0.tmp-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $SccacheTmp | Out-Null
        Copy-Item -LiteralPath $extractedBin.FullName -Destination (Join-Path $SccacheTmp 'sccache.exe') -Force
        Move-Item -LiteralPath $SccacheTmp -Destination $SccacheDir
        Remove-Item -LiteralPath $SccacheZip -Force -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText($SccacheReady, '0.21.0')
    }
    $SccacheBinDir = $SccacheDir
    $SccacheExe = $SccacheCandidate
}

# 1e. Detect host Visual Studio / LLVM / Windows SDK
$LlvmBin = $null
$vsRoots = @()
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
    $found = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($LASTEXITCODE -eq 0 -and $found) { $vsRoots += $found }
}
if (Test-Path -LiteralPath 'C:\SHADOWFRAG-BuildTools2022' -PathType Container) {
    $vsRoots += 'C:\SHADOWFRAG-BuildTools2022'
}
foreach ($root in $vsRoots) {
    if (-not $env:VC_PATH) {
        $msvcRoot = Join-Path $root 'VC\Tools\MSVC'
        if (Test-Path -LiteralPath $msvcRoot -PathType Container) {
            $latestVc = Get-ChildItem -LiteralPath $msvcRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
            if ($latestVc) {
                $env:VC_PATH = $latestVc.FullName
            }
        }
    }
    if (-not $LlvmBin) {
        foreach ($sub in @('VC\Tools\Llvm\x64\bin', 'VC\Tools\Llvm\bin')) {
            $candidateLlvm = Join-Path $root $sub
            if ((Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang-cl.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'lld-link.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'libclang.dll') -PathType Leaf)) {
                $LlvmBin = $candidateLlvm
                break
            }
        }
    }
}
if (-not $LlvmBin) {
    $hostLlvmCandidates = @('C:\Program Files\LLVM\bin')
    $existingClangCl = Get-Command clang-cl -CommandType Application -ErrorAction SilentlyContinue
    if ($existingClangCl) {
        $hostLlvmCandidates = @((Split-Path -Parent $existingClangCl.Source)) + $hostLlvmCandidates
    }
    foreach ($candidateLlvm in $hostLlvmCandidates) {
        if ($candidateLlvm -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang-cl.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'lld-link.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'libclang.dll') -PathType Leaf)) {
            $LlvmBin = $candidateLlvm
            break
        }
    }
}
if (-not $LlvmBin) {
    $LlvmDir = Join-Path $ToolCache 'llvm-19.1.7'
    $LlvmReady = Join-Path $LlvmDir '.ready'
    if (-not ((Test-Path -LiteralPath $LlvmReady -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $LlvmDir 'bin\clang-cl.exe') -PathType Leaf))) {
        Write-Host 'Staging LLVM 19.1.7 (clang-cl, clang, lld-link, libclang.dll)...'
        Remove-LongPathTree $LlvmDir
        $LlvmInstaller = Join-Path $JobTools 'LLVM-19.1.7-win64.exe'
        $LlvmTmp = Join-Path $ToolCache ('llvm-19.1.7.tmp-' + [guid]::NewGuid().ToString('N'))
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $LlvmInstaller, 'https://github.com/llvm/llvm-project/releases/download/llvmorg-19.1.7/LLVM-19.1.7-win64.exe')
        Invoke-Checked $SevenZ @('x', '-y', "-o$LlvmTmp", $LlvmInstaller)
        if (-not (Test-Path -LiteralPath (Join-Path $LlvmTmp 'bin\clang-cl.exe') -PathType Leaf)) {
            Remove-LongPathTree $LlvmTmp
            throw "Missing extracted clang-cl.exe under $LlvmTmp"
        }
        Move-Item -LiteralPath $LlvmTmp -Destination $LlvmDir
        Remove-Item -LiteralPath $LlvmInstaller -Force -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText($LlvmReady, '19.1.7')
    }
    $LlvmBin = Join-Path $LlvmDir 'bin'
}
if (-not $env:WINDOWSSDKDIR) {
    $sdk10 = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10'
    if (Test-Path -LiteralPath (Join-Path $sdk10 'Include') -PathType Container) {
        $env:WINDOWSSDKDIR = $sdk10
    }
}

# Detect MSVCRT redistributable DLLs if present so the portable ZIP is self-contained.
if (-not $env:WIN32_REDIST_DIR) {
    foreach ($root in $vsRoots) {
        $redistRoot = Join-Path $root 'VC\Redist\MSVC'
        if (Test-Path -LiteralPath $redistRoot -PathType Container) {
            $crtDir = Get-ChildItem -LiteralPath $redistRoot -Directory | Sort-Object Name -Descending | ForEach-Object {
                $x64 = Join-Path $_.FullName 'x64'
                if (Test-Path -LiteralPath $x64 -PathType Container) {
                    Get-ChildItem -LiteralPath $x64 -Directory -Filter 'Microsoft.VC*.CRT' | Select-Object -First 1
                }
            } | Select-Object -First 1
            if ($crtDir) {
                $env:WIN32_REDIST_DIR = $crtDir.FullName
                break
            }
        }
    }
}

# If host MSVC omits ATL headers/libs, build a cached VC_PATH overlay combining
# the host MSVC toolchain with the official Microsoft ATL VSIX packages (1.5 MB).
$StagedVcBin = $null
if ($env:VC_PATH -and -not (Test-Path -LiteralPath (Join-Path $env:VC_PATH 'atlmfc\include\atlbase.h') -PathType Leaf)) {
    $vcVerName = Split-Path -Leaf $env:VC_PATH
    $JobVc = Join-Path (Join-Path $ToolCache 'vc') $vcVerName
    $VcReady = Join-Path $JobVc '.ready'
    if (-not ((Test-Path -LiteralPath $VcReady -PathType Leaf) -and
              (Test-Path -LiteralPath (Join-Path $JobVc 'atlmfc\include\atlbase.h') -PathType Leaf) -and
              (Test-Path -LiteralPath (Join-Path $JobVc 'atlmfc\lib\x64\atls.lib') -PathType Leaf))) {
        Write-Host "Staging MSVC + ATL/MFC overlay in $JobVc (zero host mutation)..."
        Remove-LongPathTree $JobVc
        $JobVcTmp = Join-Path (Join-Path $ToolCache 'vc') ($vcVerName + '.tmp-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $JobVcTmp | Out-Null
        foreach ($sub in @('bin\Hostx64\x64', 'include', 'lib\x64')) {
            $srcSub = Join-Path $env:VC_PATH $sub
            $dstSub = Join-Path $JobVcTmp $sub
            New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
            & robocopy.exe $srcSub $dstSub /E /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
            if ($LASTEXITCODE -ge 8) {
                Remove-LongPathTree $JobVcTmp
                throw "robocopy failed copying $srcSub (exit $LASTEXITCODE)"
            }
            $global:LASTEXITCODE = 0
        }
        $AtlStage = Join-Path $JobTools 'atl-stage'
        New-Item -ItemType Directory -Force -Path $AtlStage | Out-Null
        $atlUrls = @(
            'https://download.visualstudio.microsoft.com/download/pr/eef0996f-4334-4b1a-a344-4d13e27ac052/64e638a9e62e056a14b16cf66c2d7710291a6d408953065e2a8caf45ab995e42/Microsoft.VC.14.50.18.0.ATL.Headers.base.vsix',
            'https://download.visualstudio.microsoft.com/download/pr/eef0996f-4334-4b1a-a344-4d13e27ac052/6625a6d9749797d140f64460dc9a846dc702d133e790b2eb636485f0fa8021db/Microsoft.VC.14.50.18.0.ATL.X64.base.vsix'
        )
        for ($i = 0; $i -lt $atlUrls.Count; $i++) {
            $vsix = Join-Path $AtlStage "atl-$i.zip"
            $out = Join-Path $AtlStage "u-$i"
            Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $vsix, $atlUrls[$i])
            [IO.Compression.ZipFile]::ExtractToDirectory($vsix, $out)
            $atlmfc = Get-ChildItem -LiteralPath $out -Recurse -Directory -Filter 'atlmfc' | Select-Object -First 1
            if (-not $atlmfc) {
                Remove-LongPathTree $JobVcTmp
                throw "Missing atlmfc directory in ATL package $i"
            }
            $dstAtl = Join-Path $JobVcTmp 'atlmfc'
            New-Item -ItemType Directory -Force -Path $dstAtl | Out-Null
            & robocopy.exe $atlmfc.FullName $dstAtl /E /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
            if ($LASTEXITCODE -ge 8) {
                Remove-LongPathTree $JobVcTmp
                throw "robocopy failed copying atlmfc from package $i (exit $LASTEXITCODE)"
            }
            $global:LASTEXITCODE = 0
        }
        if (-not (Test-Path -LiteralPath (Join-Path $JobVcTmp 'atlmfc\include\atlbase.h') -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $JobVcTmp 'atlmfc\lib\x64\atls.lib') -PathType Leaf)) {
            Remove-LongPathTree $JobVcTmp
            throw "Incomplete staged ATL overlay in $JobVcTmp"
        }
        Move-Item -LiteralPath $JobVcTmp -Destination $JobVc
        [IO.File]::WriteAllText($VcReady, $vcVerName)
    }
    $env:VC_PATH = $JobVc
    $StagedVcBin = Join-Path $JobVc 'bin\Hostx64\x64'
}

$extraPaths = @(
    (Join-Path $GoDir 'bin'),
    (Join-Path $env:CARGO_HOME 'bin'),
    $NodeDir,
    $NasmDir
)
if ($SccacheBinDir) {
    $extraPaths = @($SccacheBinDir) + $extraPaths
}
if ($LlvmBin) {
    $extraPaths += $LlvmBin
}
$userCargo = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path -LiteralPath $userCargo -PathType Container) {
    $extraPaths += $userCargo
}
# Keep msys2/usr/bin off PATH during cargo install so GNU link.exe never shadows MSVC link.exe.
$env:PATH = (($extraPaths -join ';') + ';' + $env:PATH)

# 1f. Install cbindgen >= 0.29.4 into $CARGO_HOME if not already cached
$CbindgenExe = Join-Path $env:CARGO_HOME 'bin\cbindgen.exe'
$cbindgenOk = $false
if (Test-Path -LiteralPath $CbindgenExe -PathType Leaf) {
    $cbRes = Invoke-QuietCapture $CbindgenExe @('--version')
    if ($cbRes.ExitCode -eq 0 -and $cbRes.Output -match 'cbindgen\s+(\d+)\.(\d+)\.(\d+)') {
        $cbVer = [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])"
        if ($cbVer -ge [version]'0.29.4') {
            $cbindgenOk = $true
        }
    }
}
if (-not $cbindgenOk) {
    $CargoTmp = Join-Path $JobTools 'tmp'
    New-Item -ItemType Directory -Force -Path $CargoTmp | Out-Null
    $prevTemp = $env:TEMP
    $prevTmp = $env:TMP
    $env:TEMP = $CargoTmp
    $env:TMP = $CargoTmp
    try {
        Invoke-Checked 'cargo' @('install', '--locked', 'cbindgen')
    } finally {
        $env:TEMP = $prevTemp
        $env:TMP = $prevTmp
    }
}

# Prepend staged VC bin ahead of host VC on PATH (so configure finds staged cl.exe + ATL),
# and append MozillaBuild bins at the end of PATH so Windows/MSVC tools retain precedence.
if ($StagedVcBin) {
    $env:PATH = ($StagedVcBin + ';' + $env:PATH)
}
$env:PATH = ($env:PATH + ';' + (Join-Path $MozillaBuildDir 'bin') + ';' + (Join-Path $MozillaBuildDir 'mozmake') + ';' + (Join-Path $MozillaBuildDir 'msys2\mingw64\bin') + ';' + (Join-Path $MozillaBuildDir 'msys2\usr\bin'))
$MakeExe = $null
foreach ($makeName in @('mozmake.exe', 'mingw32-make.exe', 'gmake.exe', 'make.exe')) {
    $hit = Get-ChildItem -LiteralPath $MozillaBuildDir -Recurse -Filter $makeName -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) {
        $MakeExe = $hit.FullName
        break
    }
}
if (-not $MakeExe) {
    # MozillaBuild 4.1+ moved mozmake to Mozilla's win64-mozmake toolchain artifact.
    $MozmakeDir = Join-Path $ToolCache 'mozmake'
    $MozmakeReady = Join-Path $MozmakeDir '.ready'
    $cand = Join-Path $MozmakeDir 'mozmake.exe'
    if (-not ((Test-Path -LiteralPath $MozmakeReady -PathType Leaf) -and (Test-Path -LiteralPath $cand -PathType Leaf))) {
        Remove-LongPathTree $MozmakeDir
        $MozmakeTar = Join-Path $JobTools 'mozmake.tar.zst'
        $MozmakeStage = Join-Path $ToolCache ('mozmake.tmp-' + [guid]::NewGuid().ToString('N'))
        try {
            New-Item -ItemType Directory -Force -Path $MozmakeStage | Out-Null
            $MozmakeUrl = 'https://firefox-ci-tc.services.mozilla.com/api/queue/v1/task/AcVUT9lDSlefbRMf3XjOtA/artifacts/public/build/mozmake.tar.zst'
            $MozmakeExpectedSha = '08f48833c1cc481391f438433d477a38c72f53e9c654982aed4f343c639a85a0'
            Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $MozmakeTar, $MozmakeUrl)
            $actualSha = (Get-FileHash -LiteralPath $MozmakeTar -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualSha -ne $MozmakeExpectedSha) {
                throw "mozmake.tar.zst SHA-256 mismatch: got $actualSha, expected $MozmakeExpectedSha"
            }
            $tarOk = $false
            try {
                & "$env:SystemRoot\System32\tar.exe" -xf $MozmakeTar -C $MozmakeStage
                if ($LASTEXITCODE -eq 0) { $tarOk = $true }
            } catch { }
            if (-not $tarOk) {
                $tarPosix = ($MozmakeTar -replace '\\', '/')
                $destPosix = ($MozmakeStage -replace '\\', '/')
                Invoke-Checked $BashExe @('-c', "tar --zstd -xf '$tarPosix' -C '$destPosix'")
            }
            $extractedMozmake = Join-Path $MozmakeStage 'mozmake'
            if (-not (Test-Path -LiteralPath (Join-Path $extractedMozmake 'mozmake.exe') -PathType Leaf)) {
                throw "Missing extracted mozmake.exe under $extractedMozmake"
            }
            Move-Item -LiteralPath $extractedMozmake -Destination $MozmakeDir
            [IO.File]::WriteAllText($MozmakeReady, 'ok')
        } finally {
            Remove-LongPathTree $MozmakeStage
            Remove-Item -LiteralPath $MozmakeTar -Force -ErrorAction SilentlyContinue
        }
    }
    if (Test-Path -LiteralPath $cand -PathType Leaf) {
        $MakeExe = $cand
    }
}
if (-not $MakeExe) {
    $cmd = Get-Command mozmake, mingw32-make, gmake, make -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) {
        $MakeExe = $cmd.Source
    }
}
if (-not $MakeExe) {
    throw "Could not locate mozmake.exe / gmake.exe under $MozillaBuildDir, Taskcluster win64-mozmake, or host PATH"
}
$env:PATH = ((Split-Path -Parent $MakeExe) + ';' + $env:PATH)
$env:GMAKE = ($MakeExe -replace '\\', '/')
$env:MAKE = $env:GMAKE
if (-not (Test-Path -LiteralPath $CbindgenExe -PathType Leaf)) {
    throw "Missing cbindgen.exe at $CbindgenExe"
}
$env:CBINDGEN = ($CbindgenExe -replace '\\', '/')

# 1g. Start persistent sccache daemon (handles both clang-cl C/C++ and Rust via rust.mk)
if ($UseCache -and $SccacheExe) {
    New-Item -ItemType Directory -Force -Path $SccacheDataDir | Out-Null
    $env:STRATACAT_SCCACHE = '1'
    $env:SCCACHE_DIR = $SccacheDataDir
    $env:SCCACHE_CACHE_SIZE = if ($env:STRATACAT_SCCACHE_SIZE) { $env:STRATACAT_SCCACHE_SIZE } else { '20G' }
    $env:SCCACHE_IDLE_TIMEOUT = '0'
    $env:SCCACHE_MAX_FRAME_LENGTH = '50000000'
    $env:SCCACHE_VERBOSE_STATS = '1'
    Stop-SccacheServer -SccacheExe $SccacheExe
    Invoke-Checked $SccacheExe @('--start-server')
    $null = Invoke-QuietCapture $SccacheExe @('--zero-stats')
    $global:LASTEXITCODE = 0
}

Write-Host "Host:     $([System.Environment]::OSVersion.VersionString)"
Write-Host "Cache:    $(if ($UseCache) { $CacheRoot } else { 'disabled' })"
Write-Host "Src/Obj:  $SrcDir -> $ObjDir"
Write-Host "Python:   $(& $Py312 --version)"
Write-Host "Go:       $(& $GoExe version)"
Write-Host "Rust:     $(rustc --version)"
Write-Host "Cargo:    $(cargo --version)"
Write-Host "Node:     $(& $NodeExe --version)"
Write-Host "NASM:     $(& $NasmExe -v)"
Write-Host "GMAKE:    $env:GMAKE"
Write-Host "cbindgen: $(& $CbindgenExe --version)"
if ($SccacheExe) {
    Write-Host "sccache:  $(& $SccacheExe --version) (dir=$($env:SCCACHE_DIR), size=$($env:SCCACHE_CACHE_SIZE))"
}
Write-Host "clang-cl: $((& clang-cl --version | Select-Object -First 1))"
Write-Host "VC_PATH=$env:VC_PATH"
Write-Host "WINDOWSSDKDIR=$env:WINDOWSSDKDIR"

Write-Host "=== [2/6] Running native Windows x64 Go test suites ==="
Invoke-Checked $GoExe @('test', '-C', (Join-Path $RepoDir 'tools\vpn-bridge'), '-count=1', './...')
Invoke-Checked $GoExe @('test', '-C', (Join-Path $RepoDir 'tools\agent-mcp'), '-count=1', './...')

# Seed build/downloads from persistent cache before fetch-upstream.sh verifies SHA-256 digests.
$RepoDownloads = Join-Path $RepoDir 'build\downloads'
if ($CacheDownloads -and (Test-Path -LiteralPath $CacheDownloads -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $RepoDownloads | Out-Null
    Get-ChildItem -LiteralPath $CacheDownloads -File -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -notlike '*.part.*' -and $_.Name -notlike '*.tmp-*'
    } | ForEach-Object {
        Copy-OrHardlinkFile -Source $_.FullName -Destination (Join-Path $RepoDownloads $_.Name)
    }
}

Write-Host "=== [3/6] Fetching Firefox ESR 153 + XPIs, applying patches, building & stage-package ==="
$RepoPosix = ($RepoDir -replace '\\', '/')
$RunFetchSh = Join-Path $JobTools 'run-fetch.sh'
$FetchLines = @(
    '#!/usr/bin/env bash'
    'set -euo pipefail'
    "cd '$RepoPosix'"
    './scripts/fetch-upstream.sh'
)
[IO.File]::WriteAllText($RunFetchSh, (($FetchLines -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
Invoke-Checked $BashExe @(($RunFetchSh -replace '\\', '/'))

# Persist verified upstream tarball and XPIs back into the host download cache immediately.
if ($CacheDownloads -and (Test-Path -LiteralPath $RepoDownloads -PathType Container)) {
    Get-ChildItem -LiteralPath $RepoDownloads -File -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -notlike '*.part.*' -and $_.Name -notlike '*.tmp-*'
    } | ForEach-Object {
        Save-FileToCache -Source $_.FullName -CacheDir $CacheDownloads -PythonExe $Py312
    }
}

$RunBuildSh = Join-Path $JobTools 'run-build.sh'
$BuildLines = @(
    '#!/usr/bin/env bash'
    'set -euo pipefail'
    "cd '$RepoPosix'"
    './scripts/apply-patches.sh'
    'STRATACAT_DISABLE_TESTS=1 ./scripts/build.sh'
    '('
    '  source ./scripts/common.sh'
    '  enter_source'
    '  STRATACAT_DISABLE_TESTS=1 run_mach build -C browser/installer stage-package'
    ')'
)
[IO.File]::WriteAllText($RunBuildSh, (($BuildLines -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
Invoke-Checked $BashExe @(($RunBuildSh -replace '\\', '/'))

if ($UseCache -and $SccacheExe) {
    Write-Host "=== sccache statistics ==="
    & $SccacheExe --show-stats
    $global:LASTEXITCODE = 0
    Stop-SccacheServer -SccacheExe $SccacheExe
}

Write-Host "=== [4/6] Packaging Windows x64 ZIP via scripts/package-windows.ps1 ==="
$ZipPath = & (Join-Path $RepoDir 'scripts\package-windows.ps1') | Select-Object -Last 1
if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) {
    throw "Expected packaged ZIP at $ZipPath"
}

Write-Host "=== [5/6] Extracting ZIP and running native Windows x64 runtime verification ==="
$VerifyRoot = Join-Path $JobTools 'verify-app'
if (Test-Path -LiteralPath $VerifyRoot) {
    Remove-Item -LiteralPath $VerifyRoot -Recurse -Force
}
[IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $VerifyRoot)
$VerifyAppDir = Join-Path $VerifyRoot 'stratacat'
$ReportPath = Join-Path $ArtifactsDir 'windows-x64-runtime-report.json'
Invoke-Checked $Py312 @((Join-Path $RepoDir 'scripts\verify-native-runtime.py'), $VerifyAppDir, $ReportPath)

# Confirm zero lingering browser or VPN bridge helper processes remain from the test bundle
$escapedPrefix = [regex]::Escape($VerifyAppDir)
$stray = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and ($_.ExecutablePath -match "^$escapedPrefix")
}
if ($stray) {
    $names = ($stray | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
    throw "Orphan Stratacat processes remained after clean shutdown: $names"
}

Write-Host "=== [6/6] Exporting verified Windows x64 artifacts to $ArtifactsDir ==="
# samefile also recognizes junctions, symlinks and case differences on Windows.
$sameDir = & $Py312 -c 'import os, sys; print(int(os.path.samefile(*sys.argv[1:])))' (Split-Path $ZipPath) $ArtifactsDir
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the artifact directories.' }
if ($sameDir -ne '1') {
    Copy-Item -LiteralPath $ZipPath -Destination $ArtifactsDir -Force
    Copy-Item -LiteralPath (Join-Path $RepoDir 'dist\SHA256SUMS') -Destination $ArtifactsDir -Force
}
Get-ChildItem -LiteralPath $ArtifactsDir | Format-Table Name, Length
} finally {
    Stop-SccacheServer -SccacheExe $SccacheExe
    # Clean deep build trees (including >260-char paths) while preserving $CacheRoot.
    foreach ($dir in @($ObjDir, $SrcDir, (Join-Path $RepoDir 'build'), $JobTools)) {
        Remove-LongPathTree $dir
    }
    if ($WorkRoot -and (Test-Path -LiteralPath $WorkRoot -PathType Container)) {
        Get-ChildItem -LiteralPath $WorkRoot -Force -ErrorAction SilentlyContinue | Where-Object {
            $_.Name -like '.patch.*' -or $_.Name -like '*.lock*'
        } | ForEach-Object {
            Remove-LongPathTree $_.FullName
        }
    }
    if ($WorkLockStream) {
        $WorkLockStream.Dispose()
    }
}
