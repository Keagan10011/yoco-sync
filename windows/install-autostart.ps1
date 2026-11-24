# Makes the Yoco sync start by itself (hidden) whenever you log in to Windows,
# and restart if it ever stops. Run once:  powershell -ExecutionPolicy Bypass -File windows\install-autostart.ps1
$ErrorActionPreference = "Stop"
$name = "Black Daisy Yoco Sync"
$vbs = Join-Path $PSScriptRoot "run-hidden.vbs"

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host "Installed and started '$name'. It runs hidden and starts again every time you log in."
