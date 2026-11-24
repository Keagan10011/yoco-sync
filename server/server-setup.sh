#!/usr/bin/env bash
# Runs ON the Oracle server (Ubuntu). Installs Docker, locks down the bot's
# folder and starts the Yoco sync so it keeps running (also after reboots).
set -euo pipefail
cd "$HOME/yoco-sync"

# 1. Docker (once)
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y docker.io
  sudo systemctl enable --now docker
fi

# 2. Only this user may read the bot's files (Yoco login + saved session).
chmod 700 "$HOME/yoco-sync" "$HOME/yoco-sync/data"
[ -f .env ] && chmod 600 .env
[ -f data/yoco-session.json ] && chmod 600 data/yoco-session.json

# 3. Small servers: add 2 GB swap so the hidden browser never runs out of memory.
if ! sudo swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# 4. Build and (re)start the bot. No ports are opened — nothing on this
#    server can be reached from the internet except SSH with your key.
sudo docker build -t yoco-sync .
sudo docker rm -f yoco-sync >/dev/null 2>&1 || true
sudo docker run -d --name yoco-sync --restart unless-stopped \
  --env-file .env -v "$HOME/yoco-sync/data:/app/data" --shm-size=1g yoco-sync

echo
echo "Yoco sync is running. Watch it with:  sudo docker logs -f yoco-sync"
