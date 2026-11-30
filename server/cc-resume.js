import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// uuid of the last line that has a non-null uuid (the queue-operation meta line has none)
function lastUuid(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try {
      const u = JSON.parse(lines[i]).uuid;
      if (u) return u;
    } catch {}
  }
  return null;
}

const CC_ID = /^[A-Za-z0-9_-]{3,64}$/;
// keys that must never reach the agent's arbitrary-code environment.
// ANTHROPIC_API_KEY/AUTH_TOKEN are stripped on purpose: the cloud agent must authenticate with the
// owner's Claude subscription (~/.claude from `claude /login`), never silently bill the metered API.
const SECRET_ENV = ['BUTLER_TOKEN', 'BUTLER_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of SECRET_ENV) delete env[k];
  return env;
}

// Continue a linked Claude Code session headlessly on this machine.
// The session's JSONL must already be materialized under the projects dir
// for session.cwd's slug (the link sync endpoint does that on every sync).
export function resumeInCloud({ session, text, claudeCmd = ['claude'], env = {}, onEvent, shadowRepo = null, transcriptPath = null, permissionMode = 'acceptEdits', timeoutMs = 300000 }) {
  if (!CC_ID.test(session.cc_session_id)) return Promise.reject(new Error('invalid session id'));

  // v2b: snapshot the transcript before the turn so we can capture exactly what the cloud appends
  let preBuf = null;
  let anchorUuid = null;
  if (transcriptPath) {
    try {
      preBuf = readFileSync(transcriptPath);
      anchorUuid = lastUuid(preBuf.toString('utf8'));
    } catch {
      preBuf = null;
    }
  }

  if (shadowRepo) {
    try {
      const ref = `refs/butler/${session.cc_session_id}`;
      const sha = execFileSync('git', ['--git-dir', shadowRepo, 'rev-parse', '--verify', ref], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      // C3: only re-materialize when the synced snapshot actually moved, so we
      // never clobber edits a previous cloud turn made in this workspace.
      const marker = path.join(session.cwd, '.butler-snapshot');
      let last = null;
      try { last = readFileSync(marker, 'utf8').trim(); } catch {}
      if (sha !== last) {
        const tar = execFileSync('git', ['--git-dir', shadowRepo, 'archive', ref], { maxBuffer: 512 * 1024 * 1024 });
        execFileSync('tar', ['-x', '-C', session.cwd], { input: tar });
        writeFileSync(marker, sha);
      }
    } catch {
      onEvent?.({ kind: 'text', text: '(no synced repo snapshot found — continuing with conversation context only)\n' });
    }
  }
  return new Promise((resolve, reject) => {
    const [cmd, ...pre] = claudeCmd;
    // acceptEdits so file edits apply with no human to approve; shell stays gated.
    // `--` stops a prompt that starts with '-' being read as a CLI flag (I1)
    const child = spawn(cmd, [...pre, '-p', '--permission-mode', permissionMode, '--resume', session.cc_session_id, '--', text], {
      cwd: session.cwd,
      env: childEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('cloud resume timed out'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`claude resume exited ${code}: ${err.trim().slice(-500)}`));
      const textOut = out.trim();
      if (!textOut) return reject(new Error('claude resume produced no output')); // I7
      onEvent?.({ kind: 'text', text: textOut });

      // v2b capture: only a pure append (file grew, prefix byte-identical) yields lines to sync back
      let appendedLines = [];
      let anchor = null;
      if (transcriptPath && preBuf) {
        try {
          const after = readFileSync(transcriptPath);
          if (after.length > preBuf.length && after.subarray(0, preBuf.length).equals(preBuf)) {
            const tail = after.subarray(preBuf.length).toString('utf8');
            appendedLines = tail.split('\n').filter((l) => l.trim());
            anchor = anchorUuid;
          }
        } catch {}
      }
      // headless -p --resume appends to the same session id (spike-verified)
      resolve({ newCcSessionId: session.cc_session_id, appendedLines, anchorUuid: anchor });
    });
  });
}
