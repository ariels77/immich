@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.13+ was not found on PATH.
  echo Install Node.js 22 LTS from https://nodejs.org and try again.
  pause
  exit /b 1
)
node ./src/index.mjs --open %*
if errorlevel 1 (
  echo.
  echo Immich Windows Companion exited with an error.
  pause
  exit /b 1
)
