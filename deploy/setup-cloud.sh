#!/usr/bin/env bash
# Butler CLOUD MODE (optional) — run your sessions on the VPS while your laptop is off.
#
# Without this, Butler already works: laptop-off prompts QUEUE and run when your laptop wakes.
# This script adds the always-on cloud agent so those prompts run immediately in the cloud instead.
#
# Run ON the VPS as root (after deploy/deploy.sh):
#   sudo bash deploy/setup-cloud.sh              # core cloud mode
#   sudo bash deploy/setup-cloud.sh --with-mcp   # also install uv + playwright for MCP parity
#
# Override paths if your install differs:  BUTLER_DIR=/srv/butler SERVICE=butler
set -euo pipefail

BUTLER_DIR="${BUTLER_DIR:-/srv/butler}"
SERVICE="${SERVICE:-butler}"
WITH_MCP=0
[ "${1:-}" = "--with-mcp" ] && WITH_MCP=1

OAUTH_ENV="$BUTLER_DIR/claude-oauth.env"
DROPIN_DIR="/etc/systemd/system/${SERVICE}.service.d"

echo "==> Butler cloud mode  (dir=$BUTLER_DIR  service=$SERVICE  with-mcp=$WITH_MCP)"

# 1. the cloud agent: Claude Code CLI on the VPS
if command -v claude >/dev/null 2>&1; then
  echo "  claude present: $(claude --version 2>/dev/null | head -1)"
else
  echo "  installing @anthropic-ai/claude-code (global) ..."
  npm install -g @anthropic-ai/claude-code >/dev/null 2>&1
  echo "  installed: $(claude --version 2>/dev/null | head -1)"
fi

# 2. auth env-file the service reads (you fill in the token/key later, kept at chmod 600)
mkdir -p "$DROPIN_DIR"
printf '[Service]\nEnvironmentFile=-%s\n' "$OAUTH_ENV" > "$DROPIN_DIR/cloud.conf"
if [ ! -f "$OAUTH_ENV" ]; then
  cat > "$OAUTH_ENV" <<'ENV'
# Butler cloud-mode auth — set ONE of these, then: systemctl restart butler
#
# A) Claude subscription (no per-token API billing) — RECOMMENDED
#    On your LAPTOP (browser works there) run:  claude setup-token
#    Paste the sk-ant-oat01-... it prints:
# CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
#
# B) Anthropic API key (metered, pay-as-you-go billing)
# ANTHROPIC_API_KEY=sk-ant-...
ENV
fi
chmod 600 "$OAUTH_ENV"
systemctl daemon-reload
echo "  auth env-file: $OAUTH_ENV (chmod 600) + systemd drop-in installed"

# 3. optional: runtimes for local MCP servers (serena via uv, playwright's headless browser)
if [ "$WITH_MCP" = 1 ]; then
  echo "==> --with-mcp: installing uv + playwright (headless chromium) ..."
  command -v uv >/dev/null 2>&1 || { curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || echo "  (uv install had warnings)"; }
  npx -y playwright@latest install --with-deps chromium >/dev/null 2>&1 || echo "  (playwright install had warnings — run it manually to see them)"
  echo "  uv: $("$HOME/.local/bin/uv" --version 2>/dev/null || echo 'check ~/.local/bin/uv')"
fi

cat <<EOF

==> Scaffolding done. Finish on your LAPTOP (one-time):

  1) Subscription token (no API billing):
       claude setup-token
     Then put it on the VPS (keeps it out of any logs):
       ssh root@THIS_HOST 'nano $OAUTH_ENV'     # uncomment CLAUDE_CODE_OAUTH_TOKEN=..., save
       ssh root@THIS_HOST 'systemctl restart $SERVICE'

  2) (optional) Skills/plugins parity for cloud turns — run on your LAPTOP:
       rsync -az ~/.claude/plugins ~/.claude/skills root@THIS_HOST:/root/.claude/
     (use your CLAUDE_CONFIG_DIR instead of ~/.claude if you set one)

  3) (optional) Extra MCP servers, on the VPS:
       claude mcp add --scope user --transport http <name> <url>
       claude mcp list      # then authenticate each; see docs/cloud-mode.md

Cloud mode is active once the token is set. No token? Butler safely falls back
to queue-until-wake, so nothing breaks.
EOF
