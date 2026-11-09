@echo off
rem Double-click to start GA Click Audit (Windows). See docs\setup-windows.md
rem Messages are printed by scripts\launch.mjs (this file stays ASCII to avoid mojibake in cmd).
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js was not found.
  echo Install the LTS version from the page that opens, then run this file again.
  start "" "https://nodejs.org/ja/download"
  echo.
  pause
  exit /b 1
)

node scripts\launch.mjs
if errorlevel 1 pause
