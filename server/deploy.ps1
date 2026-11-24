# Copies the bot to the Oracle server and starts it there.
# Usage (PowerShell, in the yoco-sync folder):  .\server\deploy.ps1 -Server 1.2.3.4
param(
  [Parameter(Mandatory = $true)][string]$Server,   # the server's public IP address from Oracle
  [string]$User = "ubuntu"
)
$ErrorActionPreference = "Stop"
$key = "$env:USERPROFILE\.ssh\blackdaisy_oracle"
$here = Split-Path -Parent $PSScriptRoot   # the yoco-sync folder
$target = "$User@$Server"
$ssh = @("-i", $key, "-o", "StrictHostKeyChecking=accept-new")

Write-Host "Copying the bot to $Server ..."
ssh @ssh $target "mkdir -p ~/yoco-sync/data/errors && chmod 700 ~/yoco-sync ~/yoco-sync/data"
$files = "package.json", "package-lock.json", "Dockerfile", ".dockerignore", "sync.mjs", "yoco-portal.mjs", "yoco-products.mjs", "first-login.mjs", "server/server-setup.sh"
foreach ($f in $files) { scp @ssh (Join-Path $here $f) "${target}:~/yoco-sync/" | Out-Null }
# The Yoco login (.env) and the saved session + sync memory go straight to the
# server over the encrypted SSH connection; they are never shown or uploaded anywhere else.
scp @ssh (Join-Path $here ".env") "${target}:~/yoco-sync/.env" | Out-Null
foreach ($f in "yoco-session.json", "state.json") {
  $p = Join-Path $here "data\$f"
  if (Test-Path $p) { scp @ssh $p "${target}:~/yoco-sync/data/$f" | Out-Null }
}

Write-Host "Installing and starting on the server (first time takes a few minutes) ..."
ssh @ssh $target "bash ~/yoco-sync/server-setup.sh"
Write-Host "Done. Check it with:  ssh -i $key $target 'sudo docker logs --tail 30 yoco-sync'"
