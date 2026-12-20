@echo off
REM One-click first test on Windows: installs deps, runs unit tests, runs the self-check.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Install it with:  winget install OpenJS.NodeJS.LTS
  echo Then close this window and run this file again.
  pause
  exit /b 1
)
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo ffmpeg not found. Install it with:  winget install Gyan.FFmpeg
  echo Then close this window and run this file again.
  pause
  exit /b 1
)
call npm install
echo.
echo ===== unit tests =====
call npm run test:unit
echo.
echo ===== self-check (keep moving the mouse) =====
call npm run win:check
echo.
echo Send win-check-report.txt (in this folder) back if anything shows FAIL.
pause
