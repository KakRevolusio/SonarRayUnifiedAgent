; Inno Setup 6 script to compile a SINGLE standalone Windows All-in-One Installer EXE
; Run install\windows\build-exe.bat (or: iscc install\windows\SonarRayAllInOne.iss)

#define AppName "SONARAY Unified Print & RFID Agent"
#define AppVersion "1.0.0"

[Setup]
AppId={{7B2E6B53-4274-4F0F-9D6E-324000000100}
AppName={#AppName}
AppVersion={#AppVersion}
DefaultDirName={autopf}\SonarRayUnifiedAgent
DisableProgramGroupPage=yes
PrivilegesRequired=admin
OutputDir=..\..\dist
OutputBaseFilename=SonarRayAllInOne-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible

[Tasks]
Name: "assistant"; Description: "Install SONARAY Smart Assistant (optional utility)"; Flags: unchecked

[Files]
Source: "..\..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\src\*"; DestDir: "{app}\src"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\..\config\*"; DestDir: "{app}\config"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\..\install\windows\*"; DestDir: "{app}\install\windows"; Flags: ignoreversion recursesubdirs createallsubdirs
#if FileExists("..\..\runtime\node.exe")
Source: "..\..\runtime\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
#endif
; Bundle original vendor files located beside SonarRayUnifiedAgent
Source: "..\..\..\SONARAY_4英寸合集驱动_V1.129.4.143\*"; DestDir: "{tmp}\vendor\SONARAY_4英寸合集驱动_V1.129.4.143"; Flags: ignoreversion recursesubdirs createallsubdirs deleteafterinstall
Source: "..\..\..\Micro Servel Local Print\*"; DestDir: "{tmp}\vendor\Micro Servel Local Print"; Flags: ignoreversion recursesubdirs createallsubdirs deleteafterinstall
#if FileExists("..\..\..\打印机智能助手1.0.13.exe")
Source: "..\..\..\打印机智能助手1.0.13.exe"; DestDir: "{tmp}\vendor"; Flags: ignoreversion deleteafterinstall; Tasks: assistant
#endif

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install\windows\install.ps1"" -SourceRoot ""{tmp}\vendor"""; Flags: runhidden waituntilterminated; StatusMsg: "Installing printer driver, 65x45mm profile & background agent..."; Tasks: not assistant
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install\windows\install.ps1"" -SourceRoot ""{tmp}\vendor"" -InstallAssistant"; Flags: runhidden waituntilterminated; StatusMsg: "Installing driver, Smart Assistant & background agent..."; Tasks: assistant

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install\windows\uninstall.ps1"""; Flags: runhidden waituntilterminated; RunOnceId: "SonarRayUninstall"
