@echo off
title Black Daisy Closet - install Yoco sync auto-start
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-autostart.ps1"
echo.
echo  The Yoco sync now runs hidden and starts by itself every time you log in.
echo  To see what it does, open:  yoco-sync\data\sync.log
echo.
pause
