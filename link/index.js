// Butler Link daemon entry point. Config via env:
//   BUTLER_URL   https://butler.example.com   (required)
//   BUTLER_TOKEN <shared token>               (required)
//   BUTLER_DEVICE name                        (default: hostname)
//   BUTLER_CLAUDE_CMD                         (default: claude)
//   BUTLER_CODEX_DIR  ~/.codex                 (auto-detected; watches Codex sessions too)
//   BUTLER_CODEX_CMD                           (default: codex)
import { hostname } from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { LinkDaemon } from './daemon.js';

const serverUrl = process.env.BUTLER_URL;
const token = process.env.BUTLER_TOKEN;
if (!serverUrl || !token) {
  console.error('BUTLER_URL and BUTLER_TOKEN are required');
  process.exit(1);
}

const claudeDir = process.env.BUTLER_CLAUDE_DIR ?? path.join(process.env.HOME, '.claude');
const codexDir = process.env.BUTLER_CODEX_DIR ?? path.join(process.env.HOME, '.codex');
const watchCodex = existsSync(path.join(codexDir, 'sessions')) || !!process.env.BUTLER_CODEX_DIR;
const geminiDir = process.env.BUTLER_GEMINI_DIR ?? path.join(process.env.HOME, '.gemini');
const watchGemini = existsSync(path.join(geminiDir, 'tmp')) || !!process.env.BUTLER_GEMINI_DIR;
const daemon = new LinkDaemon({
  serverUrl,
  token,
  device: process.env.BUTLER_DEVICE ?? hostname(),
  claudeDir,
  codexDir: watchCodex ? codexDir : null,
  codexCmd: (process.env.BUTLER_CODEX_CMD ?? 'codex').split(' '),
  geminiDir: watchGemini ? geminiDir : null,
  geminiCmd: (process.env.BUTLER_GEMINI_CMD ?? 'gemini').split(' '),
  backfillDays: Number(process.env.BUTLER_BACKFILL_DAYS ?? 0), // >0 syncs existing recent sessions on start
  pollMs: Number(process.env.BUTLER_POLL_MS ?? 1000), // near-instant: check for changes every second
  offsetsFile: process.env.BUTLER_OFFSETS ?? path.join(process.env.HOME, '.butler-link-offsets.json'), // resume across restarts
});
daemon.claudeCmd = (process.env.BUTLER_CLAUDE_CMD ?? 'claude').split(' ');
if (process.env.BUTLER_CLAUDE_DIR) daemon.claudeEnv = { CLAUDE_CONFIG_DIR: process.env.BUTLER_CLAUDE_DIR };
daemon.start();
daemon.connect();
const watching = ['Claude', watchCodex && 'Codex', watchGemini && 'Gemini'].filter(Boolean).join(' + ');
console.log(`butler link daemon: watching ${watching} sessions for ${serverUrl}`);
