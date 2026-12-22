<#
.SYNOPSIS
  SONARAY SL-3240RZ Unified All-in-One Installer for Windows 10 & 11 (with multi-scenario fallbacks).
.DESCRIPTION
  Installs driver, configures 65x45 mm Portrait (margin 0), deploys vendor WebPrtServer
  (and Unified Agent when Node.js is available/bundled), registers automatic background
  startup WITHOUT relying on deprecated VBScript, and verifies port 9001 is responding.
.PARAMETER InstallAssistant
  Also silently install Smart Assistant 1.0.13 (Inno Setup).
.PARAMETER PrinterIp
  Optional printer LAN/Wi-Fi IP address for raw-tcp (9100) fallback.
.PARAMETER SourceRoot
  Folder containing the original vendor files (defaults to parent of SonarRayUnifiedAgent).
#>
[CmdletBinding()]
param(
  [switch]$InstallAssistant,
  [string]$PrinterIp = "",
  [int]$PrinterPort = 9100,
  [string]$SourceRoot = ""
)

$ErrorActionPreference = "Continue"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AgentSrc = (Resolve-Path (Join-Path $ScriptDir "..\..")).ProviderPath
if (-not $SourceRoot) {
  $SourceRoot = (Resolve-Path (Join-Path $AgentSrc "..")).ProviderPath
}

$InstallDir = Join-Path $env:ProgramFiles "SonarRayUnifiedAgent"
$DataDir = Join-Path $env:LOCALAPPDATA "SonarRayUnifiedAgent"
$LogDir = Join-Path $DataDir "logs"
$VendorDst = Join-Path $InstallDir "vendor-print-server"
$PrinterModel = "SONARAY SL-3240RZ"

$IsAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $IsAdmin) {
  $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\SonarRayUnifiedAgent"
  $VendorDst = Join-Path $InstallDir "vendor-print-server"
}

New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir, $LogDir | Out-Null
$LogFile = Join-Path $LogDir "install.log"
function Log([string]$msg, [string]$color = "White") {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
  Write-Host $msg -ForegroundColor $color
  try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
}

Log "=== SONARAY SL-3240RZ Unified All-in-One Installer ===" "Cyan"
Log "Admin  : $IsAdmin"
Log "Source : $SourceRoot"
Log "Agent  : $AgentSrc"
Log "Install: $InstallDir"
Log "Data   : $DataDir"

# Helper: write UTF-8 WITHOUT BOM (compatible with Node.js JSON.parse)
function Write-Utf8NoBom([string]$path, [string]$content) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $content, $enc)
}

# Helper: test if HTTP port 9001 accepts JSON RPC (`web_GetLibVersion`) or `/health`
function Test-PortListening([int]$port) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect("127.0.0.1", $port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1200, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      $client.Close()
      return $true
    }
    $client.Close()
  } catch {}
  return $false
}

function Test-PrintServerApi([int]$port) {
  try {
    $body = '{"version":"1.0","seqNo":"inst-check","funcName":"web_GetLibVersion","inParams":{}}'
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/" -Method Post -ContentType "application/json" -Body $body -TimeoutSec 3
    if ($resp) { return $true }
  } catch {}
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -Method Get -TimeoutSec 2
    if ($h.ok) { return $true }
  } catch {}
  return $false
}

# Stop any previous instance so files in $VendorDst can be overwritten cleanly
Get-Process -Name "DSTP2xWebPrtServer" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%SonarRayUnifiedAgent%src%index.js%'" -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Milliseconds 500

# ------------------------------------------------------------------
# 1. Optional Smart Assistant (打印机智能助手1.0.13.exe)
# ------------------------------------------------------------------
if ($InstallAssistant) {
  $assistantExe = Get-ChildItem -Path $SourceRoot -Filter "*1.0.13*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($assistantExe) {
    Log "[1/5] Installing Smart Assistant silently..." "Yellow"
    $proc = Start-Process -FilePath $assistantExe.FullName -ArgumentList "/VERYSILENT","/SUPPRESSMSGBOXES","/NORESTART","/SP-" -Wait -PassThru
    if ($proc.ExitCode -eq 0) {
      Log "  OK: Smart Assistant installed." "Green"
    } else {
      Log "  WARN: Smart Assistant exited with code $($proc.ExitCode) (continuing)." "Yellow"
    }
  } else {
    Log "  WARN: Smart Assistant installer not found in $SourceRoot (skipping)." "Yellow"
  }
} else {
  Log "[1/5] Skipping Smart Assistant (optional)."
}

# ------------------------------------------------------------------
# 2. Printer Driver Install (3 automatic fallback scenarios)
# ------------------------------------------------------------------
Log "[2/5] Installing $PrinterModel driver..." "Yellow"
$driverDir = Get-ChildItem -Path $SourceRoot -Directory -Filter "SONARAY*" -ErrorAction SilentlyContinue | Select-Object -First 1
$driverInstalled = $false

if ($driverDir -and $IsAdmin) {
  $infPath = Join-Path $driverDir.FullName "Driver\Printer Driver\SND4.inf"

  # Scenario 2A: pnputil + Add-PrinterDriver + auto-detect USB port
  if (Test-Path $infPath) {
    try {
      Log "  Trying scenario A: pnputil..."
      $pnpOut = & pnputil.exe /add-driver "$infPath" /install 2>&1 | Out-String
      Log "  pnputil exit=$LASTEXITCODE"
      if ($LASTEXITCODE -eq 0 -or $LASTEXITCODE -eq 259 -or $LASTEXITCODE -eq 3010) {
        try { Add-PrinterDriver -Name $PrinterModel -ErrorAction Stop } catch { Log "  Add-PrinterDriver note: $($_.Exception.Message)" }
        $existingQueue = Get-Printer -Name $PrinterModel -ErrorAction SilentlyContinue
        if (-not $existingQueue) {
          $usbPort = (Get-PrinterPort | Where-Object { $_.Name -like "USB*" } | Select-Object -First 1 -ExpandProperty Name)
          if ($usbPort) {
            try {
              Add-Printer -Name $PrinterModel -DriverName $PrinterModel -PortName $usbPort -ErrorAction Stop
              Log "  OK: Printer created on auto-detected port $usbPort." "Green"
            } catch {
              Log "  WARN: Add-Printer failed on ${usbPort}: $($_.Exception.Message)" "Yellow"
            }
          } else {
            Log "  NOTE: No USB printer port detected yet — driver staged in DriverStore (auto-binds when USB is plugged in)." "Cyan"
          }
        } else {
          Log "  OK: Existing printer queue '$PrinterModel' found." "Green"
        }
        $driverInstalled = $true
      }
    } catch {
      Log "  WARN: Scenario A failed: $($_.Exception.Message)" "Yellow"
    }
  }

  # Scenario 2B: PrintUI INF installer
  if (-not $driverInstalled -and (Test-Path $infPath)) {
    try {
      Log "  Trying scenario B: rundll32 printui.dll..."
      $p = Start-Process -FilePath "rundll32.exe" -ArgumentList "printui.dll,PrintUIEntry","/ia","/m","`"$PrinterModel`"","/f","`"$infPath`"" -Wait -PassThru
      if ($p.ExitCode -eq 0) {
        Log "  OK: Driver installed via PrintUI." "Green"
        $driverInstalled = $true
      }
    } catch {
      Log "  WARN: Scenario B failed: $($_.Exception.Message)" "Yellow"
    }
  }

  # Scenario 2C: Vendor GUI/installer executable
  if (-not $driverInstalled) {
    $archExe = if ([Environment]::Is64BitOperatingSystem) { "Installx64.exe" } else { "Installx86.exe" }
    $vendorInst = Join-Path $driverDir.FullName "Driver\$archExe"
    if (Test-Path $vendorInst) {
      Log "  Trying scenario C: launching vendor $archExe..."
      Start-Process -FilePath $vendorInst -Wait
      $driverInstalled = $true
    }
  }
} else {
  Log "  WARN: Driver install skipped (requires Administrator or driver folder not found)." "Yellow"
}

# ------------------------------------------------------------------
# 3. Label Preferences 65x45 mm, Portrait, Margins 0 (with fallback)
# ------------------------------------------------------------------
Log "[3/5] Applying default label profile (65.00 x 45.00 mm, Portrait, Margin 0)..." "Yellow"
$prefApplied = $false
try {
  $q = Get-Printer -Name $PrinterModel -ErrorAction SilentlyContinue
  if ($q) {
    Set-PrintConfiguration -PrinterName $PrinterModel -PaperSize Custom -ErrorAction Stop
    $prefApplied = $true
    Log "  OK: Applied printer configuration via Set-PrintConfiguration." "Green"
  }
} catch {
  Log "  NOTE: Set-PrintConfiguration fallback: $($_.Exception.Message)" "Cyan"
}
if (-not $prefApplied) {
  Log "  NOTE: Agent enforces ^PW519 ^LL360 ^LH0,0 (65x45mm @ 203DPI, margin 0) on ZPL jobs." "Cyan"
}

# ------------------------------------------------------------------
# 4. Detect Node.js runtime FIRST so we choose the right port mapping!
# ------------------------------------------------------------------
$bundledNode = Join-Path $InstallDir "runtime\node.exe"
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$stdNodes = @(
  $bundledNode,
  (Join-Path $env:ProgramFiles "nodejs\node.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
)
$nodePath = ""
if ($nodeCmd -and (Test-Path $nodeCmd.Source)) {
  $nodePath = $nodeCmd.Source
}
foreach ($cand in $stdNodes) {
  if (-not $nodePath -and $cand -and (Test-Path $cand)) {
    $nodePath = $cand
  }
}
if ($nodePath -eq $bundledNode) {
  Log "  Runtime: Bundled portable Node.js ($nodePath)" "Green"
} elseif ($nodePath) {
  Log "  Runtime: System Node.js ($nodePath)" "Green"
} else {
  Log "  Runtime: Node.js not installed — STANDALONE VENDOR MODE (DSTP2xWebPrtServer directly on 9001/9002)." "Cyan"
}

# ------------------------------------------------------------------
# 5. Deploy Agent (if different dir) + Vendor WebPrtServer
# ------------------------------------------------------------------
Log "[4/5] Deploying print bridge & unified agent..." "Yellow"
$sameDir = ($AgentSrc.TrimEnd('\').ToLower() -eq $InstallDir.TrimEnd('\').ToLower())
if (-not $sameDir) {
  Copy-Item -Path (Join-Path $AgentSrc "package.json") -Destination $InstallDir -Force
  Copy-Item -Path (Join-Path $AgentSrc "src") -Destination $InstallDir -Recurse -Force
  Copy-Item -Path (Join-Path $AgentSrc "config") -Destination $InstallDir -Recurse -Force
} else {
  Log "  OK: Agent files already extracted directly into $InstallDir (skipping self-copy)." "Green"
}

# Determine whether Node.js Unified Agent runs on 9001/9002 (vendor on 19001/19002),
# OR vendor DSTP2xWebPrtServer.exe runs DIRECTLY on 9001/9002 (no Node.js required!).
$useUnifiedAgent = [bool]($nodePath -ne "")
$vendorHttpPort = if ($useUnifiedAgent) { "http://127.0.0.1:19001" } else { "http://:9001" }
$vendorWsPort = if ($useUnifiedAgent) { "ws://127.0.0.1:19002" } else { "ws://:9002" }

$vendorExePath = ""
$microSrc = Join-Path $SourceRoot "Micro Servel Local Print"
$archFolder = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "Win32" }
$vendorArchSrc = Join-Path $microSrc $archFolder
if (Test-Path $vendorArchSrc) {
  New-Item -ItemType Directory -Force -Path $VendorDst | Out-Null
  Copy-Item -Path (Join-Path $vendorArchSrc "*") -Destination $VendorDst -Recurse -Force
  $serverCfg = Join-Path $VendorDst "ServerCfg.ini"
  # CRLF + ASCII exact format expected by Win32 GetPrivateProfileStringA inside DSTP2xWebPrtServer.exe
  $iniContent = "[Common]`r`nKeepLogDays=7`r`nLogLevel=3`r`nHttp_ListenPort=$vendorHttpPort`r`nWebSocket_ListenPort=$vendorWsPort`r`n"
  Write-Utf8NoBom $serverCfg $iniContent
  $candidateExe = Join-Path $VendorDst "DSTP2xWebPrtServer.exe"
  if (Test-Path $candidateExe) {
    $vendorExePath = $candidateExe
    Log "  OK: Vendor WebPrtServer deployed ($archFolder) -> $vendorHttpPort / $vendorWsPort" "Green"
  }
} else {
  Log "  WARN: Vendor Micro Servel Local Print\$archFolder not found." "Yellow"
}

# Write user config.json (UTF-8 WITHOUT BOM so Node.js JSON.parse never fails!)
$userCfgPath = Join-Path $DataDir "config.json"
$cfgObj = @{
  host = "127.0.0.1"
  httpPort = 9001
  wsPort = 9002
  enableTls = $false
  logLevel = "info"
  printer = @{
    model = $PrinterModel
    networkHost = $PrinterIp
    networkPort = $PrinterPort
  }
  label = @{
    unit = "mm"
    orientation = "portrait"
    widthMm = 65.0
    heightMm = 45.0
    dpi = 203
    marginTopMm = 0.0
    marginRightMm = 0.0
    marginBottomMm = 0.0
    marginLeftMm = 0.0
  }
  vendorProxy = @{
    enabled = [bool]($vendorExePath -ne "")
    httpUrl = "http://127.0.0.1:19001"
    wsUrl = "ws://127.0.0.1:19002"
    exePath = $vendorExePath
    autoStart = $true
  }
}
Write-Utf8NoBom $userCfgPath ($cfgObj | ConvertTo-Json -Depth 6)

# ------------------------------------------------------------------
# 6. Register Background Auto-Start (persists across EVERY reboot,
#    NO deprecated VBScript, ALWAYS preserves WorkingDirectory!)
# ------------------------------------------------------------------
Log "[5/5] Registering background auto-start..." "Yellow"
$entryJs = Join-Path $InstallDir "src\index.js"

# Create a self-healing launcher script so Scheduled Task, HKLM Run, and Startup shortcut
# ALL start in the correct WorkingDirectory (critical: DSTP2xWebPrtServer.exe loads
# ServerCfg.ini, sdkcfg.xml, dssdk.img, ewl.img & crt\ via relative paths!).
$launcherBat = Join-Path $InstallDir "start-sonaray.cmd"
if ($useUnifiedAgent) {
  $taskExe = $launcherBat
  $taskArgs = ""
  $workDir = $InstallDir
  $batContent = @"
@echo off
cd /d "$InstallDir"
REM Skip duplicate start if port 9001 is already listening
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "try { `$c = New-Object Net.Sockets.TcpClient('127.0.0.1', 9001); `$c.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if %errorlevel% equ 0 exit /b 0
start "" /min "$nodePath" "$entryJs"
exit /b 0
"@
} elseif ($vendorExePath) {
  $taskExe = $launcherBat
  $taskArgs = ""
  $workDir = $VendorDst
  # Grant normal users modify rights to vendor dir so WebPrtServer can write logs/temp if needed
  try { & icacls.exe "$VendorDst" /grant "*S-1-5-32-545:(OI)(CI)M" /T /Q | Out-Null } catch {}
  $batContent = @"
@echo off
cd /d "$VendorDst"
tasklist /FI "IMAGENAME eq DSTP2xWebPrtServer.exe" 2>nul | find /I "DSTP2xWebPrtServer.exe" >nul
if %errorlevel% equ 0 exit /b 0
start "" "$vendorExePath"
exit /b 0
"@
} else {
  Log "ERROR: Neither Node.js nor vendor DSTP2xWebPrtServer.exe is available." "Red"
  exit 1
}
Write-Utf8NoBom $launcherBat ($batContent -replace "`r?`n", "`r`n")
Log "  OK: Created auto-start launcher $launcherBat" "Green"

# Create a dedicated Restart wrapper for the Desktop shortcut (handles both Start & Restart!)
$restartBat = Join-Path $InstallDir "restart-sonaray.cmd"
if ($useUnifiedAgent) {
  $restartContent = @"
@echo off
title Restart SONARAY Print Server
echo Menghentikan proses SONARAY lama (jika ada)...
taskkill /F /IM DSTP2xWebPrtServer.exe >nul 2>&1
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%SonarRayUnifiedAgent%src%index.js%'\" -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 1 /nobreak >nul
cd /d "$InstallDir"
echo Menyalakan ulang SONARAY Unified Agent...
start "" /min "$nodePath" "$entryJs"
timeout /t 3 /nobreak >nul
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "try { `$c = New-Object Net.Sockets.TcpClient('127.0.0.1', 9001); `$c.Close(); Write-Host 'BERHASIL: Webserver Print Local aktif di http://127.0.0.1:9001' -ForegroundColor Green } catch { Write-Host 'PERINGATAN: Port 9001 belum merespons. Cek log di %LOCALAPPDATA%\SonarRayUnifiedAgent\logs' -ForegroundColor Yellow }"
timeout /t 4 >nul
exit /b 0
"@
} else {
  $restartContent = @"
@echo off
title Restart SONARAY Print Server
echo Menghentikan WebPrtServer lama (jika ada)...
taskkill /F /IM DSTP2xWebPrtServer.exe >nul 2>&1
timeout /t 1 /nobreak >nul
cd /d "$VendorDst"
echo Menyalakan ulang WebPrtServer...
start "" "$vendorExePath"
timeout /t 3 /nobreak >nul
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "try { `$c = New-Object Net.Sockets.TcpClient('127.0.0.1', 9001); `$c.Close(); Write-Host 'BERHASIL: Webserver Print Local aktif di port 9001/9002' -ForegroundColor Green } catch { Write-Host 'PERINGATAN: Port 9001 belum merespons. Cek jendela/ikon tray WebPrtServer.' -ForegroundColor Yellow }"
timeout /t 4 >nul
exit /b 0
"@
}
Write-Utf8NoBom $restartBat ($restartContent -replace "`r?`n", "`r`n")
Log "  OK: Created restart wrapper $restartBat" "Green"

# Place 1 clean Desktop shortcut for emergency manual start/restart
try {
  $desktopDir = [Environment]::GetFolderPath("CommonDesktopDirectory")
  if (-not $IsAdmin) { $desktopDir = [Environment]::GetFolderPath("Desktop") }
  $wsD = New-Object -ComObject WScript.Shell
  $oldDesk = Join-Path $desktopDir "SONARAY Print Server.lnk"
  if (Test-Path $oldDesk) { Remove-Item $oldDesk -Force -ErrorAction SilentlyContinue }
  $dlnk = $wsD.CreateShortcut((Join-Path $desktopDir "Restart SONARAY Print Server.lnk"))
  $dlnk.TargetPath = $restartBat
  $dlnk.WorkingDirectory = $workDir
  $dlnk.Description = "Menyalakan atau me-restart Webserver Print Local SONARAY (port 9001/9002)"
  $dlnk.Save()
  Log "  OK: Created Desktop shortcut 'Restart SONARAY Print Server.lnk'" "Green"
} catch {
  Log "  WARN: Failed to create Desktop shortcut: $($_.Exception.Message)" "Yellow"
}

$autostartOk = $false

# Scenario 5A: Scheduled Task ONLOGON for ALL interactive users (not just the elevated admin)
try {
  $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$launcherBat`"" -WorkingDirectory $workDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $principal = New-ScheduledTaskPrincipal -GroupId "S-1-5-32-545" -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
  Register-ScheduledTask -TaskName "SonarRayUnifiedAgent" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
  Log "  OK: Registered Scheduled Task 'SonarRayUnifiedAgent' (all Users, AtLogOn)." "Green"
  $autostartOk = $true
} catch {
  Log "  WARN: Scenario A (All-Users Scheduled Task) failed: $($_.Exception.Message)" "Yellow"
  try {
    $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$launcherBat`"" -WorkingDirectory $workDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    Register-ScheduledTask -TaskName "SonarRayUnifiedAgent" -Action $action -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
    Log "  OK: Registered Scheduled Task 'SonarRayUnifiedAgent' (current user)." "Green"
    $autostartOk = $true
  } catch {
    Log "  WARN: Scenario A2 (Current-user Scheduled Task) failed: $($_.Exception.Message)" "Yellow"
  }
}

# Scenario 5B: Registry Run key -> runs start-sonaray.cmd (which ALWAYS sets WorkingDirectory via cd /d!)
$runVal = "cmd.exe /c `"$launcherBat`""
if ($IsAdmin) {
  try {
    Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run" -Name "SonarRayUnifiedAgent" -Value $runVal -ErrorAction Stop
    Log "  OK: Registered HKLM Run startup entry (all users, safe WorkingDirectory)." "Green"
    $autostartOk = $true
  } catch {
    Log "  WARN: HKLM Run registration failed: $($_.Exception.Message)" "Yellow"
  }
}
try {
  Set-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "SonarRayUnifiedAgent" -Value $runVal -ErrorAction Stop
  Log "  OK: Registered HKCU Run startup entry." "Green"
  $autostartOk = $true
} catch {
  Log "  WARN: HKCU Run registration failed: $($_.Exception.Message)" "Yellow"
}

# Scenario 5C: Startup folder shortcut (.lnk) -> explicit WorkingDirectory
try {
  $startupDir = if ($IsAdmin) { [Environment]::GetFolderPath("CommonStartup") } else { [Environment]::GetFolderPath("Startup") }
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut((Join-Path $startupDir "SonarRayUnifiedAgent.lnk"))
  $lnk.TargetPath = $launcherBat
  $lnk.WorkingDirectory = $workDir
  $lnk.WindowStyle = 7 # minimized
  $lnk.Save()
  Log "  OK: Created Startup folder shortcut in $startupDir." "Green"
} catch {
  Log "  WARN: Scenario C (Startup shortcut) failed: $($_.Exception.Message)" "Yellow"
}

# Start immediately in background (no VBScript!)
Log "Starting print service immediately..." "Yellow"
if ($useUnifiedAgent) {
  Start-Process -FilePath $nodePath -ArgumentList "`"$entryJs`"" -WorkingDirectory $InstallDir -WindowStyle Hidden
} else {
  # DSTP2xWebPrtServer.exe is a native wxWidgets tray app (stays in system tray near clock)
  Start-Process -FilePath $vendorExePath -WorkingDirectory $VendorDst
}

# Wait up to 8 seconds for port 9001 to come online
$online = $false
for ($i = 0; $i -lt 16; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-PortListening 9001) {
    $online = $true
    break
  }
}

if ($online) {
  $apiOk = Test-PrintServerApi 9001
  $mode = if ($useUnifiedAgent) { "Unified Agent (Dashboard + WebPrtServer API)" } else { "Standalone Vendor WebPrtServer (API on 9001/9002)" }
  Log "=== SUCCESS ===" "Green"
  Log "Mode   : $mode" "Green"
  Log "Port   : 127.0.0.1:9001 (listening=True, apiResponding=$apiOk)" "Green"
  exit 0
} else {
  Log "WARN: Port 9001 did not respond within 8s. Check logs in $LogFile" "Yellow"
  if (-not $useUnifiedAgent -and $vendorExePath) {
    Log "TIP: Double-click '$vendorExePath' manually to see any missing DLL error dialog." "Cyan"
  }
  exit 0
}
