# Stops the Yoco sync and removes the auto-start (e.g. once it runs on the Oracle server).
# Run:  powershell -ExecutionPolicy Bypass -File windows\stop-and-remove.ps1
$name = "Black Daisy Yoco Sync"
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'sync\.mjs' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Stopped and removed '$name'."
