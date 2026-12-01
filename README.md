# Butler

A phone-first hub for your AI coding agents (Claude Code, and more). See and chat with every
session across your devices — and because an always-on cloud server is the second home for each
session, your work keeps going even when your laptop is closed.

## Self-host with Docker (recommended)

You need a Linux server with a public IP and a domain name.

1. **Point your domain at the server.** Add a DNS **A record** for your domain (e.g.
   `butler.example.com`) pointing at the server's IP. Make sure ports **80** and **443** are open.

2. **Get Butler and configure it.**
   ```bash
   git clone https://github.com/<you>/butler.git
   cd butler
   cp .env.example .env
   # edit .env: set BUTLER_DOMAIN and ACME_EMAIL
   ```

3. **Start it.**
   ```bash
   docker compose up -d
   ```
   Caddy fetches a Let's Encrypt certificate automatically and Butler starts behind it. HTTPS is
   live within a few seconds (once DNS has propagated).

4. **Finish setup in the browser.** Open `https://your-domain` — it sends you to the setup page.
   - Get your one-time setup code:
     ```bash
     docker compose exec butler cat /data/setup-token.txt
     ```
   - Paste it and **choose a password**. That password is your login — it's your private instance,
     so nobody else can get in. Setup then locks.

That's it. No Node, no Caddy config, no Google account, no hand-written secrets.

### Change or reset your password

```bash
docker compose exec butler node deploy/butler-secret.mjs set <new-password>   # change it
docker compose exec butler node deploy/butler-secret.mjs reset                # forgot it: clears it,
# then restart Butler and it prints a fresh setup code so you can set a new one
```

### Connect a laptop (optional)

To see and resume the coding sessions on your own machine, run the Link daemon there. It needs your
server URL and the machine token:

```bash
docker compose exec butler cat /data/secrets.env   # copy BUTLER_TOKEN
```

Then on your laptop: `BUTLER_URL=https://your-domain BUTLER_TOKEN=<token> node link/index.js`

Prompts you send while your laptop is off are **queued and run when it wakes**. To run them
immediately in the cloud instead, see **[Cloud mode](docs/cloud-mode.md)** (optional:
`sudo bash deploy/setup-cloud.sh`).

### If the certificate didn't issue

Caddy needs your domain's DNS to point at this server and ports 80/443 reachable from the internet.
Check `docker compose logs caddy`. Fix DNS or the firewall and it retries automatically.

### What runs

- **caddy** — reverse proxy + automatic HTTPS, the only service exposed to the internet (80/443).
- **butler** — the Node app, reachable only through Caddy; bundles the Claude Code CLI so cloud
  sessions run entirely on the server.
- State (database, encryption key, setup token, workspaces, TLS certs) lives on Docker named
  volumes and survives restarts and upgrades.
