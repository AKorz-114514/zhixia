@echo off
setlocal
title Zhixia

rem Chromium sandbox compatibility fallback. Only use this when the normal launcher
rem cannot create a window on this machine. It weakens renderer isolation.
set "ELECTRON_RUN_AS_NODE="
set "ZHIXIA_HOME=%~dp0"
cd /d "%~dp0"

if not exist "%~dp0zhixia.exe" (
  echo zhixia.exe was not found. Extract the whole zip first.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath $env:ZHIXIA_HOME -Recurse -File | Unblock-File" >nul 2>&1

echo.
echo Starting Zhixia in compatibility mode...
echo Compatibility mode uses --no-sandbox --disable-gpu for machines where the
echo Chromium sandbox cannot start. Use the normal launcher whenever possible.
echo.

start "" "%~dp0zhixia.exe" --no-sandbox --disable-gpu
endlocal
