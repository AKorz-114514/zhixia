@echo off
setlocal
title Zhixia

rem New packaged layout: zhixia.exe is the native launcher, zhixia-app.exe is Electron.
rem Delegate to the native launcher so the environment cleanup, sandbox fallback and
rem single-instance focus logic all live in one place.
if exist "%~dp0zhixia-app.exe" (
  if exist "%~dp0zhixia.exe" (
    start "" "%~dp0zhixia.exe" %*
    exit /b 0
  )
)

rem Legacy layout (or the native launcher was not built): zhixia.exe is Electron itself.
rem Electron/Node launchers can inherit ELECTRON_RUN_AS_NODE=1 and exit silently.
set "ELECTRON_RUN_AS_NODE="
set "ZHIXIA_HOME=%~dp0"
cd /d "%~dp0"

if not exist "%~dp0zhixia.exe" (
  echo zhixia.exe was not found. Extract the whole zip first.
  pause
  exit /b 1
)

rem Remove the Mark-of-the-Web from this locally delivered folder.
rem This can reduce the unknown-publisher prompt, but it is not a code signature.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath $env:ZHIXIA_HOME -Recurse -File | Unblock-File" >nul 2>&1

echo.
echo Starting Zhixia in sandbox mode...
echo If Windows shows "Windows protected your PC", choose "More info" then "Run anyway".
echo If the window does not appear, the launcher will retry in compatibility mode.
echo.

start "" "%~dp0zhixia.exe"
ping 127.0.0.1 -n 6 >nul
tasklist /FI "IMAGENAME eq zhixia.exe" 2>nul | find /I "zhixia.exe" >nul
if errorlevel 1 (
  echo Sandbox startup failed. Retrying with compatibility mode...
  start "" "%~dp0zhixia.exe" --no-sandbox --disable-gpu
)
endlocal
