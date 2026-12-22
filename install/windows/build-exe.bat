@echo off
setlocal enabledelayedexpansion

echo === Build Single EXE: SONARAY All-in-One Installer ===
set "SCRIPT_DIR=%~dp0"
set "AGENT_DIR=%SCRIPT_DIR%..\.."
set "RUNTIME_DIR=%AGENT_DIR%\runtime"
set "NODE_EXE=%RUNTIME_DIR%\node.exe"

REM 1. Optional: bundle portable node.exe so target PCs do NOT need Node.js installed
if not exist "%NODE_EXE%" (
  echo [1/2] Checking local Node.js to bundle as portable runtime...
  for /f "delims=" %%i in ('where node.exe 2^>nul') do (
    if not exist "%NODE_EXE%" (
      if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"
      copy /Y "%%i" "%NODE_EXE%" >nul
      echo   OK: Bundled %%i into runtime\node.exe
    )
  )
  if not exist "%NODE_EXE%" (
    echo   WARN: node.exe not found locally. Installer will still work via vendor DSTP2xWebPrtServer fallback.
  )
) else (
  echo [1/2] Using existing runtime\node.exe
)

REM 2. Locate Inno Setup 6 compiler (ISCC.exe)
set "ISCC="
for /f "delims=" %%i in ('where iscc.exe 2^>nul') do set "ISCC=%%i"
if not defined ISCC if exist "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" set "ISCC=C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
if not defined ISCC if exist "C:\Program Files\Inno Setup 6\ISCC.exe" set "ISCC=C:\Program Files\Inno Setup 6\ISCC.exe"

if not defined ISCC (
  echo.
  echo ERROR: Inno Setup 6 not found.
  echo Install it from: https://jrsoftware.org/isdl.php
  echo Or run: winget install JRSoftware.InnoSetup
  exit /b 1
)

echo [2/2] Compiling single EXE with %ISCC%...
"%ISCC%" "%SCRIPT_DIR%SonarRayAllInOne.iss"
if errorlevel 1 (
  echo Build FAILED.
  exit /b 1
)

echo.
echo SUCCESS! Single installer created at:
echo   %AGENT_DIR%\dist\SonarRayAllInOne-Setup-1.0.0.exe
pause
