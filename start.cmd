@echo off
chcp 65001 >nul
title WorkBuddy Account Center
cd /d "%~dp0"

rem Prefer node from PATH; fall back to the Node bundled with WorkBuddy
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
    if exist "%%D\node.exe" set "NODE=%%D\node.exe"
  )
)

"%NODE%" -v >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js not found. Please install Node.js 22 or newer.
  echo         Download: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo Starting WorkBuddy Account Center ...
"%NODE%" src\server.mjs
if errorlevel 1 (
  echo.
  echo Server exited with an error. See messages above.
  pause
)
