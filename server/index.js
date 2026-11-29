import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { openDb } from './db.js';
import { AgentProcess } from './agent.js';
import { resumeInCloud } from './cc-resume.js';
import { buildApp } from './app.js';
import { openConfigStore, loadOrCreateMasterKey } from './config-store.js';
import { makeConfig, seedFromEnv } from './app-config.js';

const token = process.env.BUTLER_TOKEN;
if (!token) {
  console.error('BUTLER_TOKEN is required');
  process.exit(1);
}

const dataDir = process.env.BUTLER_DATA ?? '/srv/butler/data';
const workspaceRoot = process.env.BUTLER_WORKSPACES ?? '/srv/butler/workspaces';
mkdirSync(dataDir, { recursive: true });
mkdirSync(workspaceRoot, { recursive: true });

// agent child runs with the session workspace as cwd: resolve path-like parts now
const agentCmd = (process.env.BUTLER_AGENT_CMD ?? 'claude-code-acp')
  .split(' ')
  .map((p) => (p.includes('/') ? path.resolve(p) : p));

const db = openDb(`${dataDir}/butler.db`);
db.resetActiveStatuses(); // no resume in phase 1: anything mid-flight at boot is idle now

const claudeCmd = (process.env.BUTLER_CLAUDE_CMD ?? 'claude').split(' ').map((p) => (p.includes('/') ? path.resolve(p) : p));
const shadowRepo = process.env.BUTLER_SHADOW_REPO ?? '/srv/butler/git/shadow.git';
const projectsDir = path.join(homedir(), '.claude', 'projects');
// the VPS transcript claude -p --resume appends to, named by the session cwd's slug
const transcriptFor = (session) => path.join(projectsDir, session.cwd.replaceAll('/', '-'), `${session.cc_session_id}.jsonl`);

// config store: env seeds it once on first boot, then the wizard owns it (encrypted at rest)
const store = openConfigStore(new Database(`${dataDir}/butler.db`), loadOrCreateMasterKey(`${dataDir}/master.key`));
seedFromEnv(store);
const config = makeConfig(store);

// recovery: forgot the password? this flag clears it and re-arms a one-time setup token on next boot.
if (process.env.BUTLER_RESET_SETUP) {
  store.delete('access_secret_hash');
  console.log('BUTLER_RESET_SETUP: password cleared, setup re-armed');
}

// agent turns in the cloud read ANTHROPIC_API_KEY from the environment; feed it the stored key if the box has one
const storedKey = store.get('api_key');
if (storedKey) process.env.ANTHROPIC_API_KEY = storedKey;

// first-run: until the owner has set a password, arm a one-time setup token (proves server control)
// and print it. It unlocks the set-password step at /setup, then is consumed.
if (!store.get('access_secret_hash')) {
  const setupToken = randomBytes(9).toString('base64url');
  store.set('setup_token_hash', createHash('sha256').update(setupToken).digest('hex'));
  const url = store.get('public_url') ?? 'https://<your-domain>';
  const tokenFile = `${dataDir}/setup-token.txt`;
  try { writeFileSync(tokenFile, setupToken + '\n', { mode: 0o600 }); } catch {}
  console.log(`\n  Butler is not set up yet.\n  Open ${url}/setup, enter this one-time token, and choose your password:\n\n      ${setupToken}\n\n  (also saved to ${tokenFile} — run: cat ${tokenFile})\n`);
}

const app = buildApp({
  db,
  token,
  workspaceRoot,
  projectsDir,
  sessionSecret: process.env.BUTLER_SESSION_SECRET ?? token, // falls back to the machine token if unset
  config,
  spawnAgent: (handlers) => new AgentProcess({ ...handlers, command: agentCmd }),
  cloudResume: ({ session, text, onEvent }) => resumeInCloud({ session, text, onEvent, claudeCmd, shadowRepo, transcriptPath: transcriptFor(session) }),
});

// native install binds loopback (Caddy shares the host); in Docker, BUTLER_HOST=0.0.0.0 so the sibling Caddy container can reach it over the compose network
app.listen({ port: 3000, host: process.env.BUTLER_HOST ?? '127.0.0.1' }).then((addr) => console.log(`butler listening on ${addr}`));
