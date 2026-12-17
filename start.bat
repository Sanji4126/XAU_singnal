@echo off
title XAUUSD Signals (Keep Open While Trading)
cd /d "%~dp0"
echo Starting XAUUSD Signals...
node src/main.ts
if errorlevel 1 (
  echo.
  echo Server exited with an error. Press any key to close...
  pause >nul
)
