# Cloud mode (optional)

Butler works out of the box without this. The setup wizard gets you phone access, live
session sync, and **queue-until-wake**: a prompt you send while your laptop is asleep is
saved and runs the moment your laptop comes back.

**Cloud mode** adds an always-on agent on your VPS so those laptop-off prompts run
**immediately in the cloud** instead of waiting. It's optional, and if it's not set up (or the
cloud agent is down) Butler falls back to queue-until-wake — nothing breaks.

## What you need

To run a turn in the cloud there has to be a logged-in Claude Code agent on the VPS. That means:

1. `claude` installed on the VPS.
2. One of: a **Claude subscription token** (no per-token billing) or an **Anthropic API key** (metered).

That's inherent to running an agent away from your laptop — it isn't Butler-specific.

## Setup

On the VPS, after `deploy/deploy.sh`:

```bash
sudo bash deploy/setup-cloud.sh            # core cloud mode
sudo bash deploy/setup-cloud.sh --with-mcp # also install uv + playwright for MCP parity
```

This installs `claude`, wires a `chmod 600` auth env-file the service reads
(`/srv/butler/claude-oauth.env`), and (with `--with-mcp`) installs `uv` and a headless
Playwright browser.

Then, **on your laptop** (where a browser works, so no auth URL gets copied through SSH):

```bash
claude setup-token          # prints sk-ant-oat01-...  (uses your subscription, no API billing)
```

Put the token on the VPS and restart:

```bash
ssh root@YOUR_VPS 'nano /srv/butler/claude-oauth.env'   # set CLAUDE_CODE_OAUTH_TOKEN=..., save
ssh root@YOUR_VPS 'systemctl restart butler'
```

Prefer metered API billing instead? Set `ANTHROPIC_API_KEY=` in the same file.

### Auth precedence

If a subscription token is present, Butler **drops any `ANTHROPIC_API_KEY`** before spawning the
agent, so a stored key can never silently bill you. With no token, the API key is used. With
neither, cloud turns fail closed → queue-until-wake.

## What a cloud turn has

A cloud turn always carries the **full conversation context** (from the synced transcript), but it
runs with the **VPS's** Claude config, not your laptop's. So by default it does **not** have your
laptop's skills, subagents, or MCP servers.

### Skills + subagents parity (easy)

Copy them once, from your laptop:

```bash
rsync -az ~/.claude/plugins ~/.claude/skills root@YOUR_VPS:/root/.claude/
```

(Use your `CLAUDE_CONFIG_DIR` path instead of `~/.claude` if you set one.) These are plain files —
no secrets — and give cloud turns your skills, subagents, and slash commands.

### MCP parity (advanced, partly manual)

MCP servers split three ways on a headless VPS:

- **claude.ai connectors** (Docs, Slack, Figma, etc.) — come free once the VPS logs into the same
  Claude account.
- **Remote HTTP MCPs** (Notion, Linear, …) — add them and authenticate on the VPS:
  ```bash
  claude mcp add --scope user --transport http notion https://mcp.notion.com/mcp
  claude mcp list      # then authenticate each
  ```
  OAuth over SSH can mangle the callback URL; if so, use `ssh -L` to forward the callback port to
  your laptop's browser, or copy the already-authenticated token from your laptop's credential
  store. MCP tokens live in `~/.claude/.credentials.json` (Linux) or the macOS Keychain
  (`Claude Code-credentials`), **not** in `.claude.json` — so copy that file, never the config.
- **Local stdio MCPs** (browser automation, code indexers) — need their binaries on the VPS
  (`--with-mcp` installs uv + Playwright) and they act on the **VPS's** filesystem, not your
  laptop's. Desktop- or local-artifact-only MCPs can't meaningfully run headless.

For MCP-heavy turns that need tools you can't replicate, just let the **queue fallback** run them on
your laptop with full tooling.

## Caveats

- Cloud turns draw on your plan's **usage limits** (shared with your local Claude usage); no dollars
  on the subscription path, but it counts.
- Running a subscription on a server is a **grey area** in Anthropic's terms — it's your own account
  continuing your own sessions, but know that going in.
- The auth env-file and `~/.claude/.credentials.json` are secrets: `chmod 600`, never commit them.
