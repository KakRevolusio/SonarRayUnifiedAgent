[CmdletBinding()]
param()

Write-Host "Stopping and removing SONARAY Unified Agent..." -ForegroundColor Yellow
try { Unregister-ScheduledTask -TaskName "SonarRayUnifiedAgent" -Confirm:$false -ErrorAction SilentlyContinue } catch {}
try { Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "SonarRayUnifiedAgent" -ErrorAction SilentlyContinue } catch {}
try { Remove-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run" -Name "SonarRayUnifiedAgent" -ErrorAction SilentlyContinue } catch {}
$startupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "SonarRayUnifiedAgent.vbs"
if (Test-Path $startupVbs) { Remove-Item $startupVbs -Force }
$startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "SonarRayUnifiedAgent.lnk"
if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force }
$commonLnk = Join-Path ([Environment]::GetFolderPath("CommonStartup")) "SonarRayUnifiedAgent.lnk"
if (Test-Path $commonLnk) { Remove-Item $commonLnk -Force }
$deskLnk = Join-Path ([Environment]::GetFolderPath("CommonDesktopDirectory")) "SONARAY Print Server.lnk"
if (Test-Path $deskLnk) { Remove-Item $deskLnk -Force }
$userDeskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "SONARAY Print Server.lnk"
if (Test-Path $userDeskLnk) { Remove-Item $userDeskLnk -Force }
$restartDeskLnk = Join-Path ([Environment]::GetFolderPath("CommonDesktopDirectory")) "Restart SONARAY Print Server.lnk"
if (Test-Path $restartDeskLnk) { Remove-Item $restartDeskLnk -Force }
$userRestartDeskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Restart SONARAY Print Server.lnk"
if (Test-Path $userRestartDeskLnk) { Remove-Item $userRestartDeskLnk -Force }

Get-Process -Name "DSTP2xWebPrtServer" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%SonarRayUnifiedAgent%'" -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

Write-Host "Done. Data directory preserved at $env:LOCALAPPDATA\SonarRayUnifiedAgent" -ForegroundColor Green
