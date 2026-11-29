#!/usr/bin/env bash
# Deploy Butler to the VPS. Run from repo root: deploy/deploy.sh root@HOST
set -euo pipefail
HOST=${1:?usage: deploy/deploy.sh root@host}

ssh "$HOST" "mkdir -p /srv/butler/app"
rsync -az --delete \
  --exclude node_modules --exclude .git --exclude .superpowers --exclude .claude \
  ./ "$HOST":/srv/butler/app/

ssh "$HOST" '
  set -eo pipefail
  cd /srv/butler/app
  npm ci --omit=dev --no-fund --no-audit 2>&1 | tail -2
  cp deploy/butler.service /etc/systemd/system/butler.service
  systemctl daemon-reload
  systemctl enable --now butler
  systemctl restart butler
  sleep 1
  systemctl is-active butler
'
