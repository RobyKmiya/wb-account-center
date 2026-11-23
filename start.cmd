@echo off
chcp 65001 >nul
title WorkBuddy Account Center
cd /d "%~dp0"

rem 优先使用 PATH 里的 node；找不到时尝试 WorkBuddy 自带的 Node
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
  echo [错误] 未找到 Node.js。请安装 Node.js 22 或更高版本。
  echo        下载地址: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo 正在启动 WorkBuddy Account Center ...
"%NODE%" src\server.mjs
if errorlevel 1 (
  echo.
  echo 服务异常退出，请查看上方错误信息。
  pause
)
