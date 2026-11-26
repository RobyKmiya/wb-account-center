@echo off
chcp 65001 >nul
title WorkBuddy Account Center - autostart
cd /d "%~dp0"

set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
    if exist "%%D\node.exe" set "NODE=%%D\node.exe"
  )
)

"%NODE%" -v >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js 22+ first.
  pause
  exit /b 1
)

"%NODE%" scripts\install-autostart.mjs %*
echo.
pause
