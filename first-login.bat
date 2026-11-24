@echo off
title Black Daisy Closet - Yoco first login
cd /d "%~dp0"
if not exist ".env" copy ".env.example" ".env" >nul
echo.
echo  A Chrome window will open on Yoco. Sign in there (type any code Yoco sends you).
echo  Then the bot only LOOKS at your Products screens - it does not save anything.
echo.
node first-login.mjs
pause
