@echo off
title Black Daisy Closet - Yoco sync
cd /d "%~dp0"
if not exist ".env" (
  echo.
  echo  First copy ".env.example" to ".env" and fill in your Yoco email, password and 2FA setup key.
  echo.
  pause
  exit /b 1
)
echo Starting the Yoco sync. Leave this window open - close it to stop.
node sync.mjs
pause
