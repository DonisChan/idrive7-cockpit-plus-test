# SPDX-License-Identifier: GPL-3.0-only
# Staged release with version sync, WSL2 stub build, test & release script for Hyperionism/idrive7-cockpit-plus-test.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/publish-test.ps1 -AppVer 0.9.39 -Message "v0.9.39: ..."
#   powershell -ExecutionPolicy Bypass -File scripts/publish-test.ps1 -AppVer 0.9.39 -CompanionVer 1.2.6 -WocVer 2.9.12
#   powershell -ExecutionPolicy Bypass -File scripts/publish-test.ps1 -DryRun -SkipBuild -SkipTests
#   powershell -ExecutionPolicy Bypass -File scripts/publish-test.ps1 -PushOnly
#   powershell -ExecutionPolicy Bypass -File scripts/publish-test.ps1 -DryRun

param(
    [string]$AppVer = "",
    [string]$CompanionVer = "",
    [string]$WocVer = "",
    [string]$CrVer = "",
    [string]$Message = "",
    [switch]$SkipBuild,
    [switch]$SkipTests,
    [switch]$PushOnly,
    [switch]$DryRun,
    [switch]$ForceTests,
    [string]$Proxy = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RepoRoot

function Write-Utf8Lf([string]$Path, [string]$Text) {
    $lf = $Text -replace "`r`n", "`n"
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $lf, $enc)
}

function Replace-RegexInFile([string]$RelPath, [string]$Pattern, [string]$Replacement, [string]$Label) {
    $p = Join-Path $RepoRoot $RelPath
    if (-not (Test-Path $p)) { return $false }
    $raw = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
    $updated = [regex]::Replace($raw, $Pattern, $Replacement)
    if ($updated -ne $raw) {
        Write-Utf8Lf $p $updated
        Write-Host "  synced $RelPath ($Label)" -ForegroundColor DarkCyan
        return $true
    }
    return $false
}

# 1. Safety guard: refuse to push anywhere except the test repository
$originUrl = (git remote get-url origin).Trim()
if ($originUrl -notmatch "^(https://github\.com/|git@github\.com:)Hyperionism/idrive7-cockpit-plus-test(\.git)?$") {
    Write-Error "SAFETY ABORT: origin '$originUrl' is NOT idrive7-cockpit-plus-test!"
    exit 1
}

if ($ForceTests -and ($SkipBuild -or $SkipTests)) { throw 'ForceTests requires full checks.' }
if (!$DryRun -and ($SkipTests -or $SkipBuild)) { throw 'Skip flags require -DryRun.' }
if (!$DryRun -and (git branch --show-current) -ne 'main') { throw 'Release requires main.' }

# 2. Read source-of-truth versions & optionally bump, then always align downstream files
$appJsonPath = Join-Path $RepoRoot "apps\id7_cockpit_plus\app.json"
$compJsonPath = Join-Path $RepoRoot "tools\cockpit-fullview\component.json"
$patchJsPath = Join-Path $RepoRoot "native\fullview-patch.js"

$curAppVer = [string](Get-Content -Raw -Encoding UTF8 $appJsonPath | ConvertFrom-Json).version
$curCompVer = [string](Get-Content -Raw -Encoding UTF8 $compJsonPath | ConvertFrom-Json).version
$patchRaw = [System.IO.File]::ReadAllText($patchJsPath, [System.Text.Encoding]::UTF8)
$curWocVer = if ($patchRaw -match "wazeOnClusterVersion:\s*'([^']+)'") { $Matches[1] } else { "" }
$curCrVer = if ($patchRaw -match "clusterRenderVersion:\s*'([^']+)'") { $Matches[1] } else { "" }

if (-not $PushOnly) {
    if ($AppVer -and $AppVer -ne $curAppVer) {
        $oldAppVer = $curAppVer
        Write-Host "==> Bumping id7_cockpit_plus: $oldAppVer -> $AppVer" -ForegroundColor Cyan
        $null = Replace-RegexInFile "apps\id7_cockpit_plus\app.json" '(?s)\A(\{\s*"id"\s*:\s*"id7_cockpit_plus".*?"version"\s*:\s*")[^"]+(")' ('${1}' + $AppVer + '${2}') "app version -> $AppVer"
        $null = Replace-RegexInFile "README.md" ('(?<=^|[^0-9A-Za-z])v' + [regex]::Escape($oldAppVer) + '(?![0-9])') ('v' + $AppVer) "prose v$oldAppVer -> v$AppVer"
        $curAppVer = $AppVer
    }
    if ($CompanionVer -and $CompanionVer -ne $curCompVer) {
        Write-Host "==> Bumping cockpit-fullview: $curCompVer -> $CompanionVer" -ForegroundColor Cyan
        $null = Replace-RegexInFile "tools\cockpit-fullview\component.json" '(?s)\A(\{.*?"version"\s*:\s*")[^"]+(")' ('${1}' + $CompanionVer + '${2}') "component version -> $CompanionVer"
        $curCompVer = $CompanionVer
    }
    if ($WocVer -and $WocVer -ne $curWocVer) {
        Write-Host "==> Bumping waze-on-cluster: $curWocVer -> $WocVer" -ForegroundColor Cyan
        $null = Replace-RegexInFile "native\fullview-patch.js" '(wazeOnClusterVersion:\s*'')[^'']+('')' ('${1}' + $WocVer + '${2}') "wazeOnClusterVersion -> $WocVer"
        $curWocVer = $WocVer
    }
    if ($CrVer -and $CrVer -ne $curCrVer) {
        Write-Host "==> Bumping cluster-render: $curCrVer -> $CrVer" -ForegroundColor Cyan
        $null = Replace-RegexInFile "native\fullview-patch.js" '(clusterRenderVersion:\s*'')[^'']+('')' ('${1}' + $CrVer + '${2}') "clusterRenderVersion -> $CrVer"
        $curCrVer = $CrVer
    }

    # Always align downstream manifests & README tables with source-of-truth versions
    $null = Replace-RegexInFile "package.json" '(?m)^(\s*"version"\s*:\s*")[^"]+(")' ('${1}' + $curAppVer + '${2}') "version -> $curAppVer"
    $null = Replace-RegexInFile "apps\id7_cockpit_plus\app.json" '("cockpit-fullview"\s*:\s*")[^"]+(")' ('${1}' + $curCompVer + '${2}') "requires.cockpit-fullview -> $curCompVer"
    if ($curWocVer) {
        $null = Replace-RegexInFile "apps\id7_cockpit_plus\app.json" '("waze-on-cluster"\s*:\s*")[^"]+(")' ('${1}' + $curWocVer + '${2}') "requires.waze-on-cluster -> $curWocVer"
    }
    if ($curCrVer) {
        $null = Replace-RegexInFile "apps\id7_cockpit_plus\app.json" '("cluster-render"\s*:\s*")[^"]+(")' ('${1}' + $curCrVer + '${2}') "requires.cluster-render -> $curCrVer"
    }

    $null = Replace-RegexInFile "mgu-repo.json" '(?s)("id"\s*:\s*"cockpit-fullview".*?"version"\s*:\s*")[^"]+(")' ('${1}' + $curCompVer + '${2}') "cockpit-fullview.version -> $curCompVer"
    $null = Replace-RegexInFile "mgu-repo.json" '(?s)("id"\s*:\s*"id7_cockpit_plus".*?"version"\s*:\s*")[^"]+(")' ('${1}' + $curAppVer + '${2}') "id7_cockpit_plus.version -> $curAppVer"
    $null = Replace-RegexInFile "mgu-repo.json" '("cockpit-fullview"\s*:\s*")[^"]+(")' ('${1}' + $curCompVer + '${2}') "requires.cockpit-fullview -> $curCompVer"
    if ($curWocVer) {
        $null = Replace-RegexInFile "mgu-repo.json" '("waze-on-cluster"\s*:\s*")[^"]+(")' ('${1}' + $curWocVer + '${2}') "requires.waze-on-cluster -> $curWocVer"
    }
    if ($curCrVer) {
        $null = Replace-RegexInFile "mgu-repo.json" '("cluster-render"\s*:\s*")[^"]+(")' ('${1}' + $curCrVer + '${2}') "requires.cluster-render -> $curCrVer"
    }

    $readmeTableSync = @(
        @{ id = "id7_cockpit_plus"; ver = $curAppVer },
        @{ id = "cockpit-fullview"; ver = $curCompVer },
        @{ id = "waze-on-cluster"; ver = $curWocVer },
        @{ id = "cluster-render"; ver = $curCrVer }
    )
    foreach ($entry in $readmeTableSync) {
        if (-not $entry.ver) { continue }
        $pat = '(\|\s*\*\*`' + [regex]::Escape($entry.id) + '`\*\*\s*\|\s*[^|]+\|\s*`)[^`]+(`\s*\|)'
        $null = Replace-RegexInFile "README.md" $pat ('${1}' + $entry.ver + '${2}') "$($entry.id) table -> $($entry.ver)"
    }
    if ($curCrVer) {
        $null = Replace-RegexInFile "README.md" '(cluster-render\s+)\d+\.\d+\.\d+' ('${1}' + $curCrVer) "cluster-render prose -> $curCrVer"
    }
    if ($curWocVer) {
        $null = Replace-RegexInFile "README.md" '(waze-on-cluster\s+)\d+\.\d+\.\d+' ('${1}' + $curWocVer) "waze-on-cluster prose -> $curWocVer"
    }
}

$tag = "v$curAppVer"
Write-Host "==> Target repo: $originUrl" -ForegroundColor Cyan
Write-Host "==> Target tag : $tag (companion=$curCompVer, woc=$curWocVer, cr=$curCrVer)" -ForegroundColor Cyan

# Check if HEAD is already clean, tagged with $tag, and verified by a previous full test run
$headSha = (git rev-parse HEAD).Trim()
$dirty = git status --porcelain
$tagSha = ""
$tagVerify = git rev-parse -q --verify "refs/tags/$tag^{commit}" 2>$null
if ($LASTEXITCODE -eq 0 -and $tagVerify) { $tagSha = $tagVerify.Trim() }
$stampFile = git rev-parse --path-format=absolute --git-path last-tested-head-v2
if ($LASTEXITCODE -ne 0) { throw 'Missing Git metadata.' }
if (!$DryRun -and $tagSha -and ($dirty -or $tagSha -ne $headSha)) { throw "Tag $tag already exists. Use a new version." }
# Only explicitly staged changes may be committed. Review version sync before publishing.
function Assert-ReleaseTree {
    $statusLines = git status --porcelain --untracked-files=all
    if ($LASTEXITCODE -ne 0 -or ($statusLines | Where-Object { $_[1] -ne ' ' })) {
        throw 'Review and stage all intended changes first. Unstaged or untracked files found.'
    }
    $tree = git write-tree
    if ($LASTEXITCODE -ne 0 -or !$tree) { throw 'Cannot verify index.' }
    return $tree
}
# A dry run can test unstaged edits. Snapshot them without touching the real index.
function Get-VerificationTree {
    if (!$DryRun) { return Assert-ReleaseTree }
    $previous = $env:GIT_INDEX_FILE
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ("cockpit-index-" + [guid]::NewGuid())
    try {
        $env:GIT_INDEX_FILE = $scratch
        git read-tree HEAD
        if ($LASTEXITCODE) { throw 'Cannot initialize verification index.' }
        git add -A -- .
        if ($LASTEXITCODE) { throw 'Cannot snapshot working files.' }
        $tree = git write-tree
        if ($LASTEXITCODE -or !$tree) { throw 'Cannot verify working files.' }
        return $tree
    } finally {
        $env:GIT_INDEX_FILE = $previous
        if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch }
    }
}

function Resolve-BuildPython {
    $candidates = @($env:PYTHON, "$PSHOME\..\python\python.exe", "$env:LOCALAPPDATA\Python\bin\python.exe")
    foreach ($exe in @('python.exe','python3.exe','py.exe')) {
        $cmd = Get-Command $exe -CommandType Application -ErrorAction SilentlyContinue
        if ($cmd) { $candidates += $cmd.Source }
    }
    foreach ($candidate in $candidates) {
        if (!$candidate) { continue }
        $cmd = Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue
        if (!$cmd) { continue }
        $argsPy = @()
        if ($cmd.Name -eq 'py.exe') { $argsPy += '-3' }
        $path = & $cmd.Source @argsPy -c 'import sys; print(sys.executable)' 2>$null
        if (!$LASTEXITCODE -and $path -and (Test-Path -LiteralPath $path)) { return $path }
    }
    throw 'Python 3 required. Set PYTHON to the full path of python.exe.'
}

function Invoke-CoreChecks {
    param([string]$Tree)
    $cache = git rev-parse --path-format=absolute --git-path cockpit-checks-v1.json
    if ($LASTEXITCODE -or !$cache) { throw 'Cannot locate local test record.' }
    $vision = git rev-parse "${Tree}:native/cockpit-cid-vision"
    if ($LASTEXITCODE -or !$vision) { throw 'Missing native vision tree.' }
    $old = $null
    if (Test-Path -LiteralPath $cache) {
        try { $old = Get-Content -Raw -LiteralPath $cache | ConvertFrom-Json }
        catch { Write-Warning 'Unreadable test record. Running checks.' }
    }
    $complete = !$SkipBuild -and !$SkipTests
    $previousPython = $env:PYTHON
    $previousDist = $env:REQUIRE_DIST
    try {
        $env:PYTHON = Resolve-BuildPython
        $pythonVersion = & $env:PYTHON --version
        if ($LASTEXITCODE -or $pythonVersion -notmatch '^Python 3\.') { throw 'Python 3 required.' }
        $nodeVersion = node --version
        if ($LASTEXITCODE -or !$nodeVersion) { throw 'Node.js required.' }
        $runtime = "$nodeVersion / $pythonVersion"
        if ($complete -and !$ForceTests -and $old.tree -eq $Tree -and $old.runtime -eq $runtime -and $old.vision -eq $vision) {
            Write-Host "==> Reusing passed checks for $Tree ($runtime)." -ForegroundColor Green
            return
        }
        if ($complete) { Write-Utf8Lf $cache '{}' }
        if (!$SkipBuild) {
            Write-Host '==> Checking legacy CJK index pack ...'
            node scripts/build_cjk_legacy_index.js --check
            if ($LASTEXITCODE) { throw 'Legacy CJK index check failed.' }
            Write-Host "==> Building stub ($runtime) ..."
            & $env:PYTHON vendor/cauliflowermossgrape-idrive7-apps/kit/tools/build.py --app-root . --stub-sdk id7_cockpit_plus
            if ($LASTEXITCODE) { throw 'Stub build failed.' }
            if ($ForceTests -or $old.vision -ne $vision) {
                Write-Host '==> Checking native vision with WSL ...'
                wsl.exe --exec make -B -C native/cockpit-cid-vision all test
                if ($LASTEXITCODE) { throw 'Vision check failed. Check WSL, make and g++.' }
            } else { Write-Host '==> Vision sources unchanged.' }
        }
        if (!$SkipTests) {
            $env:REQUIRE_DIST = '1'
            foreach ($suite in 'test/run_tests.js','test/fullview_companion_test.js') {
                node $suite
                if ($LASTEXITCODE) { throw "Failed: $suite" }
            }
        }
        if ($complete) {
            if ((Get-VerificationTree) -ne $Tree -or (git rev-parse HEAD) -ne $headSha) { throw 'Tree changed during tests.' }
            Write-Utf8Lf $cache (@{tree=$Tree; vision=$vision; runtime=$runtime} | ConvertTo-Json)
        }
    } finally {
        $env:PYTHON = $previousPython
        $env:REQUIRE_DIST = $previousDist
    }
}

if ($PushOnly -and $ForceTests) { throw 'ForceTests and PushOnly are mutually exclusive.' }
if ($PushOnly) {
    if ($dirty -or $tagSha -ne $headSha -or !(Test-Path $stampFile) -or
        (Get-Content -Raw $stampFile).Trim() -ne $headSha) { throw 'PushOnly requires a clean, tested, tagged HEAD.' }
} else {
    $testedTree = Get-VerificationTree
    Invoke-CoreChecks $testedTree
    if ($DryRun) {
        Write-Host '==> [DryRun] No commit, tag or push.'
        return
    }
    if ((Assert-ReleaseTree) -ne $testedTree -or (git rev-parse HEAD) -ne $headSha) { throw 'Tree changed during tests.' }
    # 5. Commit only the verified index
    $dirty = git status --porcelain
    if ($dirty) {
        $commitMsg = if ($Message) { $Message } else { "Release $tag" }
        Write-Host "==> Committing pending changes: $commitMsg" -ForegroundColor Yellow
        git commit -m $commitMsg
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } else {
        Write-Host "==> Working tree clean (HEAD = $(git rev-parse --short HEAD))" -ForegroundColor Green
    }

    $newHeadSha = git rev-parse HEAD
    if ((git rev-parse 'HEAD^{tree}') -ne $testedTree -or (git status --porcelain)) { throw 'Committed tree differs from tested tree.' }
    if (!$tagSha) {
        git tag -a $tag $newHeadSha -m $tag
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Utf8Lf $stampFile "$newHeadSha"
}

if ($DryRun) { return }

# 7. Configure proxy for git & gh and push main + tag
if ($Proxy) {
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
}

$verified = (Get-Content -Raw $stampFile).Trim()
$tagObject = git rev-parse "refs/tags/$tag"
if (!$verified -or !$tagObject -or (git branch --show-current) -ne 'main' -or
    (git rev-parse HEAD) -ne $verified -or (git rev-parse "$tagObject^{commit}") -ne $verified -or
    (git status --porcelain)) { throw 'Release state changed. Aborting.' }
git push --atomic origin "${verified}:refs/heads/main" "${tagObject}:refs/tags/$tag"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 8. Show triggered GitHub Actions run (best-effort)
if (Get-Command gh -ErrorAction SilentlyContinue) {
    Start-Sleep -Seconds 3
    Write-Host "==> Recent GitHub Actions runs:" -ForegroundColor Cyan
    gh run list -R Hyperionism/idrive7-cockpit-plus-test --limit 2
}

Write-Host "==> Done! Pushed $tag to Hyperionism/idrive7-cockpit-plus-test." -ForegroundColor Green
