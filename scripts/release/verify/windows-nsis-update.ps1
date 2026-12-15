# Release path verification, Windows NSIS (docs/releasing.md, "Release path verification").
#
# Installs the OLD per-user NSIS build (silently with /S, or through its normal one-click UI), seeds
# settings, a workspace, a session and What's New state, lets the app find, download and install the
# NEW version itself through "Restart to update", and checks the relaunch, the install directory,
# the seeded data, What's New, "up to date" and the kill switch.
#
# Meant for a disposable CI runner (or a throwaway VM / Windows user account): it uses the current
# user's profile as the test profile and installs into %LOCALAPPDATA%\Programs\muskeg-hub.
#
#   pwsh -File windows-nsis-update.ps1 -FromVersion 1.0.1 -ToVersion 1.0.2 -FeedRepo owner/repo `
#        -DownloadDir <dir> -EvidenceDir <dir> [-InstallMode silent|gui]
# DownloadDir holds Muskeg-Hub-x64.exe + SHA256SUMS (old) and latest.yml + release-notes.md (new).
param(
  [Parameter(Mandatory)] [ValidatePattern('^\d+\.\d+\.\d+$')] [string]$FromVersion,
  [Parameter(Mandatory)] [ValidatePattern('^\d+\.\d+\.\d+$')] [string]$ToVersion,
  [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$')] [string]$FeedRepo,
  [Parameter(Mandatory)] [string]$DownloadDir,
  [Parameter(Mandatory)] [string]$EvidenceDir,
  [ValidateSet('silent', 'gui')] [string]$InstallMode = 'silent'
)
$ErrorActionPreference = 'Stop'
if ($env:GH_TOKEN -or $env:GITHUB_TOKEN) { throw 'a GitHub token is in the test environment; refusing' }

$jobStart   = Get-Date
$cdpJs      = Join-Path $PSScriptRoot 'cdp.mjs'
$cdpPort    = 9337
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\muskeg-hub'
$exe        = Join-Path $installDir 'Muskeg Hub.exe'
$pending    = Join-Path $env:LOCALAPPDATA 'muskeg-hub-updater\pending'
$mainLog    = Join-Path $env:APPDATA 'Muskeg Hub\logs\main.log'
$updLog     = Join-Path $env:USERPROFILE '.craft-agent\logs\auto-update.log'
New-Item -ItemType Directory -Force $EvidenceDir | Out-Null
$results = [System.Collections.Generic.List[object]]::new()

function Add-Row($id, $result, $detail) {
  $results.Add([pscustomobject]@{ Step = $id; Result = $result; Detail = $detail })
  Write-Host "[$result] $id - $detail"
}
function Record($id, $ok, $detail) {   # a failure stops the run: later steps depend on it
  Add-Row $id $(if ($ok) { 'PASS' } else { 'FAIL' }) $detail
  if (-not $ok) { throw "step failed: $id" }
}
function Wait-Until([scriptblock]$cond, [int]$sec) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $sec) { if (& $cond) { return $true }; Start-Sleep -Seconds 2 }
  return $false
}
function Exe-Version { try { (Get-Item -LiteralPath $exe -ErrorAction Stop).VersionInfo.ProductVersion } catch { $null } }   # briefly missing during the NSIS swap
function Log-Count($path, $pattern) {
  if (-not (Test-Path $path)) { return 0 }
  @(Select-String -Path $path -Pattern $pattern -ErrorAction SilentlyContinue).Count
}
function Main-Procs {   # the app's main process(es): Muskeg Hub.exe without --type=
  @(Get-CimInstance Win32_Process -Filter "Name='Muskeg Hub.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' })
}
function Stop-App {     # graceful close first (WM_CLOSE -> window-all-closed -> app.quit); force only as cleanup
  foreach ($m in (Main-Procs)) {
    $p = Get-Process -Id $m.ProcessId -ErrorAction SilentlyContinue
    if ($p) { if (-not $p.CloseMainWindow()) { & taskkill.exe /PID $m.ProcessId | Out-Null } }
  }
  $gone = Wait-Until { @(Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue).Count -eq 0 } 90
  if (-not $gone) {
    Write-Host '::warning::app did not exit gracefully within 90s; forcing'
    Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue | Stop-Process -Force
  }
  return $gone
}
function Start-App([string]$logName) {
  $env:CRAFT_IS_PACKAGED = 'false'   # updater debug logging to %APPDATA%\Muskeg Hub\logs\main.log
  $null = Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$cdpPort" -PassThru `
    -RedirectStandardOutput (Join-Path $EvidenceDir "$logName.out.log") -RedirectStandardError (Join-Path $EvidenceDir "$logName.err.log")
}
function Cdp([string[]]$cdpArgs, [string]$outName) {   # run cdp.mjs; returns $true on exit 0, output in $EvidenceDir\$outName
  $out = Join-Path $EvidenceDir $outName
  # cdp.mjs has its own watchdog; the job timeout is the backstop.
  & node $cdpJs $cdpPort @cdpArgs *> $out
  $code = $LASTEXITCODE
  Get-Content $out | Write-Host
  return ($code -eq 0)
}
function Update-Info { (& node $cdpJs $cdpPort update-info | Select-Object -Last 1) | ConvertFrom-Json }
function B64-Sha512($file) { [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash -Algorithm SHA512 $file).Hash)) }
function Uninstall-Entries {
  @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'Muskeg Hub*' })
}

try {
  # ---- 1. verify the old installer
  $line = (Get-Content (Join-Path $DownloadDir 'SHA256SUMS') | Where-Object { $_ -match 'Muskeg-Hub-x64\.exe$' }) | Select-Object -First 1
  $want = ($line -split '\s+')[0].ToLower()
  $oldSetup = Join-Path $DownloadDir 'Muskeg-Hub-x64.exe'
  $have = (Get-FileHash -Algorithm SHA256 $oldSetup).Hash.ToLower()
  Record '1 sha256' ($want -and $want -eq $have) "Muskeg-Hub-x64.exe $FromVersion sha256=$have (SHA256SUMS: $want)"

  # ---- 2. install: silent (/S) or the normal one-click UI (progress window, then the app starts)
  $installArgs = if ($InstallMode -eq 'silent') { @('/S') } else { @() }
  $t0 = Get-Date
  $p = if ($installArgs) { Start-Process -FilePath $oldSetup -ArgumentList $installArgs -PassThru } else { Start-Process -FilePath $oldSetup -PassThru }
  if (-not $p.WaitForExit(300000)) { throw 'installer did not finish within 5 minutes' }
  $dur = [int]((Get-Date) - $t0).TotalSeconds
  Record "2 $InstallMode install" (($p.ExitCode -eq 0) -and (Test-Path $exe)) "exit=$($p.ExitCode) after ${dur}s, exe=$exe"
  $ver = Exe-Version
  Record '2 installed version' ($ver -like "$FromVersion*") "ProductVersion=$ver"
  $feed = Get-Content (Join-Path $installDir 'resources\app-update.yml') -Raw
  $owner, $repo = $FeedRepo.Split('/')
  Record '2 embedded feed' (($feed -match "(?m)^repo:\s*$([regex]::Escape($repo))\s*$") -and ($feed -match "(?m)^owner:\s*$([regex]::Escape($owner))\s*$")) (($feed -split "`n") -join ' ')
  Record '2 single install entry' ((Uninstall-Entries).Count -eq 1) "$((Uninstall-Entries | ForEach-Object { "$($_.DisplayName) $($_.DisplayVersion)" }) -join '; ')"
  $startMenu = @(Get-ChildItem (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs') -Recurse -Filter 'Muskeg Hub*.lnk' -ErrorAction SilentlyContinue)
  Add-Row '2 shortcuts' 'INFO' "Start menu: $($startMenu.Name -join ', '); desktop: $(@(Get-ChildItem ([Environment]::GetFolderPath('Desktop')) -Filter 'Muskeg Hub*.lnk' -ErrorAction SilentlyContinue).Name -join ', ')"
  if ($InstallMode -eq 'gui') {
    # The one-click installer starts the app when it finishes (runAfterFinish).
    $started = Wait-Until { (Main-Procs).Count -ge 1 } 60
    Add-Row '2 installer started the app' $(if ($started) { 'PASS' } else { 'INFO' }) "main processes: $((Main-Procs).Count)"
  }
  if ((Main-Procs).Count -gt 0) { [void](Stop-App) }   # the test needs a controlled launch

  # ---- 3. launch the old version
  Remove-Item Env:MUSKEG_DISABLE_UPDATES -ErrorAction SilentlyContinue
  Start-App 'app-1-old'
  Record '3 old version starts' (Cdp @('wait-ready', '180') 'ready-1.txt') 'window ready on 127.0.0.1'
  $i = Update-Info
  Record '3 old version, updates supported' ($i.current -eq $FromVersion -and $i.supported) ($i | ConvertTo-Json -Compress)

  # ---- 4. seed user data and What's New state
  Record '4 seed settings, workspace, session' (Cdp @('seed', (Join-Path $EvidenceDir 'seed.json'), $env:USERPROFILE) 'seed.txt') 'seed.json'
  Record "4 What's New on old version (marks it seen)" (Cdp @('whats-new', $FromVersion, (Join-Path $EvidenceDir 'whats-new-1-old.png'), 'any') 'whats-new-1-old.txt') 'whats-new-1-old.png'

  # ---- 5. the app finds and downloads the update by itself
  Record '5 found+downloaded' (Cdp @('wait-update-ready', $ToVersion, '420') 'update-ready.txt') "auto-update.log: $((Select-String -Path $updLog -Pattern 'Update available|Update downloaded' -ErrorAction SilentlyContinue | ForEach-Object { $_.Line }) -join ' | ')"
  $pend = @(Get-ChildItem $pending -Filter *.exe -ErrorAction SilentlyContinue)
  $manifest = Get-Content (Join-Path $DownloadDir 'latest.yml') -Raw
  $m512 = [regex]::Match($manifest, '(?m)^sha512:\s*(\S+)').Groups[1].Value
  Record '5 pending sha512 == latest.yml' ($pend.Count -ge 1 -and (B64-Sha512 $pend[0].FullName) -eq $m512) "$pending -> $($pend.Name -join ', ')"
  Record '5 still old before restart' ((Exe-Version) -like "$FromVersion*") "ProductVersion=$(Exe-Version)"

  # ---- 6. "Restart to update" (installUpdate -> quitAndInstall(false, true)): installer runs, app relaunches
  $launchChecksBefore = Log-Count $updLog 'Checking for updates on launch'
  [void](Cdp @('install-update') 'install-update.txt')
  Record '6 install replaced exe in same dir' (Wait-Until { (Exe-Version) -like "$ToVersion*" } 300) "ProductVersion=$(Exe-Version) at $exe"
  Record '6 relaunched by installer' (Wait-Until { (Main-Procs).Count -ge 1 } 180) "main pid(s): $((Main-Procs | ForEach-Object { $_.ProcessId }) -join ',')"
  Record '6 relaunched app ran its launch check' (Wait-Until { (Log-Count $updLog 'Checking for updates on launch') -gt $launchChecksBefore } 90) 'new "Checking for updates on launch" in auto-update.log'
  Record '6 single install entry' ((Uninstall-Entries).Count -eq 1) "$((Uninstall-Entries | ForEach-Object { "$($_.DisplayName) $($_.DisplayVersion)" }) -join '; ')"
  Record '6 relaunched app quits cleanly' (Stop-App) 'WM_CLOSE -> exit within 90s'

  # ---- 7. start the new version by hand: version, data, What's New, up to date
  $upPat = "auto-update\] Already up to date \(latest: $([regex]::Escape($ToVersion))\)"
  $upBefore = Log-Count $mainLog $upPat
  Start-App 'app-2-new'
  Record '7 new version starts' (Cdp @('wait-ready', '180') 'ready-2.txt') 'window ready'
  $i = Update-Info
  Record '7 runs the new version' ($i.current -eq $ToVersion -and -not $i.available) ($i | ConvertTo-Json -Compress)
  Record '7 settings, workspaces, sessions intact' (Cdp @('assert-seed', (Join-Path $EvidenceDir 'seed.json')) 'assert-seed.txt') 'assert-seed.txt'
  Record "7 What's New shows the new version's note" (Cdp @('whats-new', $ToVersion, (Join-Path $EvidenceDir 'whats-new-2-new.png'), 'expect', (Join-Path $DownloadDir 'release-notes.md')) 'whats-new-2-new.txt') 'whats-new-2-new.png'
  Record '7 up to date' (Wait-Until { (Log-Count $mainLog $upPat) -gt $upBefore } 120) "main.log: [auto-update] Already up to date (latest: $ToVersion)"
  [void](Stop-App)

  # ---- 8. kill switch still honoured by the new version
  $env:MUSKEG_DISABLE_UPDATES = '1'
  Start-App 'app-3-disabled'
  Record '8 starts with updates disabled' (Cdp @('wait-ready', '180') 'ready-3.txt') 'window ready'
  $i = Update-Info
  Record '8 MUSKEG_DISABLE_UPDATES=1 disables updates' (-not $i.supported -and $i.reason -eq 'disabled') ($i | ConvertTo-Json -Compress)
  [void](Stop-App)
  Remove-Item Env:MUSKEG_DISABLE_UPDATES
}
catch {
  Write-Host "::error::$($_.Exception.Message)"
  if (-not ($results | Where-Object { $_.Result -eq 'FAIL' })) { Add-Row 'error' 'FAIL' $_.Exception.Message }
}
finally {
  Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  foreach ($f in @($mainLog, $updLog)) { if (Test-Path $f) { Copy-Item $f $EvidenceDir -Force } }
  try {
    $faults = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1001; StartTime = $jobStart.AddSeconds(-5) } -ErrorAction Stop)
    $faults | Select-Object TimeCreated, Id, ProviderName, Message | Format-List | Out-String | Out-File (Join-Path $EvidenceDir 'event-log-1000-1001.txt')
    Add-Row 'Application Error/WER events during the run' 'INFO' "$($faults.Count)"
  } catch { Add-Row 'Application Error/WER events during the run' 'INFO' '0' }
  Get-ChildItem $pending -ErrorAction SilentlyContinue | Select-Object Name, Length | Out-File (Join-Path $EvidenceDir 'pending-listing.txt')
  $md = "### Windows NSIS ($InstallMode install): $FromVersion -> $ToVersion on $($env:ImageOS) $($env:ImageVersion)`n`n| Step | Result | Detail |`n|---|---|---|`n"
  foreach ($r in $results) { $md += "| $($r.Step) | $($r.Result) | $((([string]$r.Detail) -replace '\|','/') -replace "`r?`n",' ') |`n" }
  if ($env:GITHUB_STEP_SUMMARY) { $md | Out-File $env:GITHUB_STEP_SUMMARY -Append }
  $md | Out-File (Join-Path $EvidenceDir 'summary.md')
}
if (@($results | Where-Object { $_.Result -eq 'FAIL' }).Count -gt 0) { exit 1 }
