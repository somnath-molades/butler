#!/usr/bin/env bash
# First-run bootstrap inside the Butler container: generate + persist the machine secrets,
# derive the rest from BUTLER_DOMAIN, then start the server. Everything lives on the /data volume.
set -euo pipefail

: "${BUTLER_DOMAIN:?set BUTLER_DOMAIN in .env}"

SECRETS=/data/secrets.env
if [ ! -f "$SECRETS" ]; then
  umask 077
  {
    echo "BUTLER_TOKEN=$(openssl rand -hex 24)"
    echo "BUTLER_SESSION_SECRET=$(openssl rand -hex 24)"
  } > "$SECRETS"
  echo "generated machine secrets at $SECRETS"
fi

set -a
# shellcheck disable=SC1090
. "$SECRETS"
set +a

export BUTLER_PUBLIC_URL="https://${BUTLER_DOMAIN}"
export BUTLER_DATA=/data
export BUTLER_WORKSPACES=/data/workspaces
export BUTLER_SHADOW_REPO="${BUTLER_SHADOW_REPO:-/data/git/shadow.git}"
mkdir -p "$BUTLER_WORKSPACES" "$(dirname "$BUTLER_SHADOW_REPO")"

exec node server/index.js
