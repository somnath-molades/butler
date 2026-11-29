<div align="center">

# 🫖 Butler

### Your AI coding agents, in your pocket — still working after you close the laptop.

Start a Claude Code (or Codex, or Gemini) session on your laptop. Close the lid and walk away.
Open Butler on your phone and it's **still running** — because an always-on cloud server is the
second home for every session. Watch it work, chat with it, approve edits, from anywhere.

<!-- TODO: hero demo GIF — laptop closes, phone picks the session up mid-task -->
<sub>▶︎ demo coming — see [Status](#status)</sub>

</div>

---

## Why Butler

Coding agents run in a terminal, chained to one machine. Step away and the work stops. Butler
breaks that chain:

- **📱 Phone-first.** A clean mobile UI to see every session, read the transcript live, send the
  next prompt, and approve tool calls — no laptop in hand.
- **☁️ Laptop-off continuation.** Sessions keep running on your own cloud server when your laptop
  sleeps. Butler syncs the transcript and the working tree up while you're online, and the server
  carries the session on with `--resume`.
- **🧩 Multiple agents, one hub.** Claude Code today; Codex and Gemini CLI adapters built
  (experimental); Cursor planned via ACP.
- **🔒 Yours, private, self-hosted.** Runs on a box you own. One password you set at setup — nobody
  else gets in. No accounts, no third-party identity provider, no telemetry.

## How it works

```
   your laptop                      your cloud server (VPS)                 your phone
 ┌──────────────┐   syncs up      ┌──────────────────────────┐          ┌─────────────┐
 │ claude / codex│ ───────────────▶│  Butler  (Node + SQLite) │◀────────▶│  Butler UI  │
 │ gemini  CLI   │  transcript +   │  • mirrors every session │   HTTPS  │  (any phone │
 │ + Link daemon │  shadow git     │  • resumes it in the cloud│         │   browser)  │
 └──────────────┘                 │  • Caddy = auto-HTTPS      │          └─────────────┘
       lid closed → frozen         └──────────────────────────┘
                                     keeps running 24/7
```

The **Link daemon** on your machine watches each agent's session files, streams them to your
server, and pushes a shadow git branch of the working tree. The **server** mirrors every session so
your phone sees it live, and can continue a session in the cloud. **Caddy** fronts it with
automatic HTTPS.

## Quickstart (Docker)

You need a Linux server with a public IP and a domain pointing at it.

```bash
git clone https://github.com/somnath-molades/butler.git
cd butler
cp .env.example .env         # set BUTLER_DOMAIN and ACME_EMAIL
docker compose up -d         # Caddy gets a Let's Encrypt cert; Butler starts behind it
```

Open `https://your-domain`, grab your one-time setup code
(`docker compose exec butler cat /data/setup-token.txt`), and choose a password. That password is
your login. Done — no Google app, no secrets to hand-edit.

Connect a laptop (optional, to see your local sessions): run the Link daemon there —
`BUTLER_URL=https://your-domain BUTLER_TOKEN=<token> node link/index.js`. It auto-detects Claude,
Codex, and Gemini.

Full details, password reset, and troubleshooting are in the quickstart below / `README` sections.

## Agent support

| Agent | See sessions | Drive from phone | Notes |
|-------|:---:|:---:|-------|
| **Claude Code** | ✅ | ✅ | Fully working — the reference integration |
| **Codex CLI** | ✅ | ✅ | Adapter built & tested; live turn needs your OpenAI auth |
| **Gemini CLI** | ✅ | ⚠️ | Experimental — schema reverse-engineered; needs a real-session check |
| **Cursor CLI** | ⏳ | ⏳ | Planned via the ACP bridge (opaque session store rules out file-watching) |

## Status

Butler is **early and self-hosted**. The core — phone UI, password login, Claude Code
view-and-drive, Docker + auto-TLS — works. The headline laptop-off continuation is built into the
design; a polished end-to-end demo and a hosted try-it instance are the next milestones. Treat
Codex/Gemini as experimental and expect sharp edges. Issues and PRs welcome.

## Roadmap

- 🎬 Recorded demo of laptop-off continuation
- 🧪 Hosted demo instance to try without self-hosting
- 🔁 Auto-handoff: the cloud picks up an in-flight turn the moment the laptop sleeps
- 🧩 Cursor + Gemini over ACP
- 👥 Per-user session isolation

## License

[MIT](LICENSE) © 2026 Somnath Banerjee
