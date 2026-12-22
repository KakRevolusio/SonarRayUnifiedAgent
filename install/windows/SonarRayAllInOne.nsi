; SONARAY SL-3240RZ Unified All-in-One Windows Installer (NSIS 3 Unicode)
; Cross-compiled directly on macOS via: makensis SonarRayAllInOne.nsi

Unicode true
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"

!define APP_NAME "SONARAY Unified Print & RFID Agent"
!define APP_VERSION "1.0.0"
!define APP_PUBLISHER "SONARAY Local Integration"
!define APP_ID "SonarRayUnifiedAgent"
!define OUT_FILE "..\..\dist\SonarRayAllInOne-Setup-${APP_VERSION}.exe"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$PROGRAMFILES64\${APP_ID}"
InstallDirRegKey HKLM "Software\${APP_ID}" "InstallDir"
RequestExecutionLevel admin
ShowInstDetails show
ShowUnInstDetails show

; Modern UI configuration
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_LINK "Buka Dashboard Status (http://127.0.0.1:9001)"
!define MUI_FINISHPAGE_LINK_LOCATION "http://127.0.0.1:9001"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; Track whether optional Smart Assistant was selected
Var InstallAssistantFlag

Function .onInit
  StrCpy $InstallAssistantFlag "0"
  ${IfNot} ${RunningX64}
    StrCpy $INSTDIR "$PROGRAMFILES\${APP_ID}"
  ${EndIf}
FunctionEnd

Section "Driver + Background Print Agent (Wajib)" SEC_CORE
  SectionIn RO

  DetailPrint "Menyalin aplikasi SONARAY Unified Agent..."
  SetOutPath "$INSTDIR"
  File "..\..\package.json"

  SetOutPath "$INSTDIR\src"
  File /r "..\..\src\*.*"

  SetOutPath "$INSTDIR\config"
  File /r "..\..\config\*.*"

  SetOutPath "$INSTDIR\install\windows"
  File "install.ps1"
  File "uninstall.ps1"

  ; Extract vendor driver & local print bridge to temporary staging folder
  DetailPrint "Mengekstrak driver SONARAY SL-3240RZ & WebPrtServer..."
  InitPluginsDir

  SetOutPath "$PLUGINSDIR\vendor\SONARAY_Driver"
  File /r "..\..\..\SONARAY_4英寸合集驱动_V1.129.4.143\*.*"

  SetOutPath "$PLUGINSDIR\vendor\Micro Servel Local Print"
  File /r "..\..\..\Micro Servel Local Print\*.*"

  ; Optional portable Node.js runtime (bundled automatically if present before build)
  !if /FileExists "..\..\runtime\node.exe"
    DetailPrint "Menyalin runtime Node.js portabel..."
    SetOutPath "$INSTDIR\runtime"
    File "..\..\runtime\node.exe"
  !endif

  ; Ensure Windows installer metadata & uninstaller
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "Software\${APP_ID}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "UninstallString" "$\"$INSTDIR\Uninstall.exe$\""
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "NoModify" 1
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "NoRepair" 1
SectionEnd

Section /o "SONARAY Smart Assistant v1.0.13 (Opsional)" SEC_ASSISTANT
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\vendor"
  File "/oname=SonarRayAssistant_1.0.13.exe" "..\..\..\打印机智能助手1.0.13.exe"
  StrCpy $InstallAssistantFlag "1"
SectionEnd

Section "-RunInstallScript" SEC_RUN
  DetailPrint "Menjalankan instalasi driver, profil label 65x45mm & background service..."

  ; Disable WoW64 redirection on 64-bit Windows so pnputil / Add-PrinterDriver run natively in 64-bit PowerShell
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
    StrCpy $0 "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  ${Else}
    StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}

  ${If} $InstallAssistantFlag == "1"
    nsExec::ExecToLog '"$0" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\install\windows\install.ps1" -SourceRoot "$PLUGINSDIR\vendor" -InstallAssistant'
  ${Else}
    nsExec::ExecToLog '"$0" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\install\windows\install.ps1" -SourceRoot "$PLUGINSDIR\vendor"'
  ${EndIf}
  Pop $1

  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}

  ${If} $1 != 0
    DetailPrint "Peringatan: install.ps1 selesai dengan kode $1. Periksa log di %LOCALAPPDATA%\SonarRayUnifiedAgent\logs\install.log."
  ${Else}
    DetailPrint "Instalasi selesai! Print server aktif di background (port 9001/9002)."
    DetailPrint "Cek ikon tray DSTP2xWebPrtServer atau log: %LOCALAPPDATA%\SonarRayUnifiedAgent\logs\install.log"
  ${EndIf}

  ; Guaranteed Discord-style auto-start & visible Desktop/Start Menu shortcuts via native NSIS
  ${If} ${FileExists} "$INSTDIR\start-sonaray.cmd"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}" 'cmd.exe /c "$INSTDIR\start-sonaray.cmd"'
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}" 'cmd.exe /c "$INSTDIR\start-sonaray.cmd"'
    SetShellVarContext all
    CreateShortCut "$SMSTARTUP\SONARAY Print Server.lnk" "$INSTDIR\start-sonaray.cmd" "" "" 0 SW_SHOWMINIMIZED
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\restart-sonaray.cmd"
    ; Create shortcut on BOTH All Users Desktop and Current User Desktop (handles OneDrive redirection)
    SetShellVarContext all
    CreateShortCut "$DESKTOP\Restart SONARAY Print Server.lnk" "$INSTDIR\restart-sonaray.cmd" "" "" 0 SW_SHOWNORMAL
    CreateDirectory "$SMPROGRAMS\SONARAY Print Server"
    CreateShortCut "$SMPROGRAMS\SONARAY Print Server\Restart SONARAY Print Server.lnk" "$INSTDIR\restart-sonaray.cmd" "" "" 0 SW_SHOWNORMAL
    SetShellVarContext current
    ${IfNot} ${FileExists} "$DESKTOP\Restart SONARAY Print Server.lnk"
      CreateShortCut "$DESKTOP\Restart SONARAY Print Server.lnk" "$INSTDIR\restart-sonaray.cmd" "" "" 0 SW_SHOWNORMAL
    ${EndIf}
    DetailPrint "Shortcut 'Restart SONARAY Print Server' dibuat di Desktop & Start Menu."
  ${EndIf}
SectionEnd

Section "Uninstall"
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
    StrCpy $0 "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  ${Else}
    StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}

  IfFileExists "$INSTDIR\install\windows\uninstall.ps1" 0 +2
    nsExec::ExecToLog '"$0" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\install\windows\uninstall.ps1"'

  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}

  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  DeleteRegKey HKLM "Software\${APP_ID}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
  SetShellVarContext all
  Delete "$DESKTOP\Restart SONARAY Print Server.lnk"
  Delete "$DESKTOP\SONARAY Print Server.lnk"
  Delete "$SMSTARTUP\SONARAY Print Server.lnk"
  RMDir /r "$SMPROGRAMS\SONARAY Print Server"
  SetShellVarContext current
  Delete "$DESKTOP\Restart SONARAY Print Server.lnk"
  Delete "$DESKTOP\SONARAY Print Server.lnk"
  RMDir /r "$INSTDIR"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_CORE} "Menginstal driver SONARAY SL-3240RZ, mengatur label default 65x45mm (margin 0), memasang WebPrtServer & background agent otomatis dengan skenario fallback."
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_ASSISTANT} "Ikut memasang utilitas resmi Smart Assistant 1.0.13 secara diam-diam (silent)."
!insertmacro MUI_FUNCTION_DESCRIPTION_END
