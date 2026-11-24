@echo off
title Black Daisy Closet - remove Yoco sync auto-start
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-and-remove.ps1"
echo.
pause
