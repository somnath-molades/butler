// Butler Link daemon: watches ~/.claude/projects and syncs transcripts to the Butler server.
import { readdirSync, statSync, openSync, readSync, closeSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseTranscript, toolLifecycle } from './parser.js';
import { parseCodexRollout } from './codex-parser.js';
import { parseGeminiSession } from './gemini-parser.js';
import { shadowSync } from './shadow.js';

// the two agent sources the daemon watches. Each names its transcript parser; the sync payload
// carries `agent` so the server/UI knows which coding agent a session belongs to.
const CLAUDE = { agent: 'claude', parse: parseTranscript };
const CODEX = { agent: 'codex', parse: parseCodexRollout };

const ACTIVE_MS = 45000; // a transcript touched within this window = actively being worked on (blue)
// which running tool wins the badge when several are live (a subagent is more interesting than a shell)
const ACTIVITY_RANK = ['subagent', 'workflow', 'artifact', 'browser', 'server', 'shell'];

// recursively list *.jsonl under a directory (Codex nests sessions under sessions/<Y>/<M>/<D>/)
function walkJsonl(dir) {
  const out = [];
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJsonl(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

// uuid of the last line that carries a non-null uuid (meta lines like queue-operation have none)
function lastUuid(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try { const u = JSON.parse(lines[i]).uuid; if (u) return u; } catch {}
  }
  return null;
}

export class LinkDaemon {
  #timer;
  #files = new Map(); // abs path -> { offset }
  #startedAt;
  cwds = new Map(); // ccSessionId -> original cwd on this machine
  #shadowWarned = new Set();

  geminiFiles = new Map(); // gemini sessionId -> its checkpoint JSON path (for --session-file resume)
  synced = new Set(); // sessionIds pushed to the server (for the status line)
  lastSyncAt = 0;
  #statusTimer;

  constructor({ serverUrl, token, device, claudeDir, codexDir = null, codexCmd = ['codex'], geminiDir = null, geminiCmd = ['gemini'], backfillDays = 0, offsetsFile = null, pollMs = 3000, fetchImpl = fetch }) {
    this.offsetsFile = offsetsFile; // persist per-file sync offsets so a restart resumes instead of re-reading
    this.serverUrl = serverUrl.replace(/\/$/, '');
    this.token = token;
    this.device = device;
    this.claudeDir = claudeDir;
    // on startup, backfill sessions touched within this window so the existing fleet shows up
    // (0 = off: only sync sessions that become active after start, avoiding a full history dump)
    this.backfillMs = backfillDays * 24 * 60 * 60 * 1000;
    this.codexDir = codexDir; // ~/.codex — when set, Codex sessions are watched too
    this.codexCmd = codexCmd;
    this.geminiDir = geminiDir; // ~/.gemini — when set, Gemini sessions are watched too
    this.geminiCmd = geminiCmd;
    this.pollMs = pollMs;
    this.fetch = fetchImpl;
  }

  #scanning = false;

  start() {
    this.#startedAt = Date.now();
    this.#loadOffsets(); // resume from where the last run left off (no full re-read of huge files)
    const tick = () => {
      if (this.#scanning) return; // a slow sync must not let the next interval start a concurrent scan
      this.#scanning = true;
      this.scan().catch((e) => console.error('link scan error:', e.message)).finally(() => { this.#scanning = false; });
    };
    this.#timer = setInterval(tick, this.pollMs);
    this.#timer.unref?.();
    tick();
    // periodic status so the operator can see sync is alive and current
    this.#statusTimer = setInterval(() => {
      this.#saveOffsets(); // persist progress so the next start resumes here
      const ago = this.lastSyncAt ? `${Math.round((Date.now() - this.lastSyncAt) / 1000)}s ago` : 'nothing yet';
      console.log(`link: ${this.synced.size} sessions synced · last change ${ago}`);
    }, 30000);
    this.#statusTimer.unref?.();
    // status heartbeat: re-evaluate recency and push any changes so quiet sessions flip to idle
    this.#heartbeatTimer = setInterval(() => { this.#heartbeat().catch(() => {}); }, 5000);
    this.#heartbeatTimer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    clearInterval(this.#statusTimer);
    clearInterval(this.#heartbeatTimer);
    this.#saveOffsets();
    this.#ws?.close();
  }

  #ws;

  // Keep an outbound control channel open so the server can hand us continues.
  connect() {
    const url = `${this.serverUrl.replace(/^http/, 'ws')}/ws/link?token=${encodeURIComponent(this.token)}`;
    const ws = new WebSocket(url);
    this.#ws = ws;
    const send = (m) => { try { ws.send(JSON.stringify(m)); } catch {} };
    ws.onopen = () => send({ kind: 'hello', device: this.device });
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.kind === 'continue') this.handleContinue(msg, send);
      else if (msg.kind === 'downstream') {
        const r = this.applyDownstream(msg.ccSessionId, msg.anchorUuid, msg.lines ?? []);
        send({ kind: 'downstream-ack', ccSessionId: msg.ccSessionId, applied: r.applied, reason: r.reason });
      }
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      setTimeout(() => this.connect(), 5000); // reconnect forever
    };
    ws.onerror = () => {};
  }

  #running = new Set(); // ccSessionIds with a continue in flight (one per session)

  #findTranscript(ccSessionId) {
    const projects = path.join(this.claudeDir, 'projects');
    let dirs = [];
    try { dirs = readdirSync(projects); } catch { return null; }
    for (const d of dirs) {
      const f = path.join(projects, d, `${ccSessionId}.jsonl`);
      if (existsSync(f)) return f;
    }
    return null;
  }

  // v2b: splice cloud-produced transcript lines back into the laptop's local transcript.
  // Append only if the local tail still matches the anchor the cloud built on; else it's a fork.
  applyDownstream(ccSessionId, anchorUuid, lines) {
    // locate <cc>.jsonl by filename under projects/* — works even before a sync populates cwds
    const file = this.#findTranscript(ccSessionId);
    if (!file) return { applied: false, reason: 'no local transcript' };
    const existing = readFileSync(file, 'utf8');
    const localTail = lastUuid(existing);
    if (localTail !== anchorUuid) return { applied: false, reason: 'forked' };
    const have = new Set();
    for (const l of existing.split('\n')) {
      if (!l.trim()) continue;
      try { const u = JSON.parse(l).uuid; if (u) have.add(u); } catch {}
    }
    const toAppend = lines.filter((l) => {
      let u = null;
      try { u = JSON.parse(l).uuid; } catch {}
      return !u || !have.has(u); // null-uuid meta lines append as-is; real lines dedupe
    });
    if (toAppend.length) appendFileSync(file, toAppend.join('\n') + '\n');
    return { applied: true };
  }

  // Build the headless resume command for a given agent. Both resume a specific session by id,
  // apply edits unattended, and take the prompt as a positional arg in the session's own repo.
  #resumeSpec(agent, ccSessionId, cwd, text) {
    if (agent === 'codex') {
      const [cmd, ...pre] = this.codexCmd ?? ['codex'];
      // workspace-write lets it edit files; -C sets the repo; --skip-git-repo-check for any cwd
      return { cmd, args: [...pre, 'exec', 'resume', ccSessionId, text, '-s', 'workspace-write', '-C', cwd, '--skip-git-repo-check'] };
    }
    if (agent === 'gemini') {
      const [cmd, ...pre] = this.geminiCmd ?? ['gemini'];
      // resume the exact session by its checkpoint file (Gemini -r takes an index, not an id); yolo auto-approves tools
      // shortcut: --session-file resume semantics (does it append to the same session?) unverified without a real authed run
      return { cmd, args: [...pre, '--session-file', this.geminiFiles.get(ccSessionId) ?? '', '-p', text, '--approval-mode', 'yolo'] };
    }
    const [cmd, ...pre] = this.claudeCmd ?? ['claude'];
    // acceptEdits: file edits apply unattended, shell stays gated; `--` guards a '-' prompt (I1)
    return { cmd, args: [...pre, '-p', '--permission-mode', this.permissionMode ?? 'acceptEdits', '--resume', ccSessionId, '--', text] };
  }

  // The laptop half of a continue: run the session's agent headlessly in its own repo.
  async handleContinue({ turnId, sessionId, ccSessionId, text, agent = 'claude' }, send) {
    const fail = (error) => send({ kind: 'fail', turnId, sessionId, error });
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(ccSessionId ?? '')) return fail('invalid session id');
    if (this.#running.has(ccSessionId)) return fail('a continuation is already running for this session');
    // I4: never resume in $HOME on a guessed cwd — require the real one
    const cwd = this.cwds.get(ccSessionId);
    if (!cwd) return fail('this session has not synced on this machine yet (unknown workspace)');

    this.#running.add(ccSessionId);
    const { spawn } = await import('node:child_process');
    const { cmd, args } = this.#resumeSpec(agent, ccSessionId, cwd, text);
    const env = { ...process.env, ...(this.claudeEnv ?? {}) };
    delete env.BUTLER_TOKEN; // I2: keep the shared token out of the agent's reach
    delete env.BUTLER_URL;
    await new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => { fail(e.message); resolve(); });
      child.on('close', (code) => {
        if (code !== 0) fail(`${agent} exited ${code}: ${err.trim().slice(-300)}`);
        else if (!out.trim()) fail(`${agent} produced no output`); // I7
        else {
          send({ kind: 'chunk', turnId, sessionId, text: out.trim() });
          send({ kind: 'done', turnId, sessionId, newCcSessionId: ccSessionId });
        }
        resolve();
      });
    }).finally(() => this.#running.delete(ccSessionId));
  }

  async scan() {
    await this.#scanClaude();
    if (this.codexDir) await this.#scanCodex();
    if (this.geminiDir) await this.#scanGemini();
  }

  #geminiState = new Map(); // chat file -> last-synced mtimeMs (Gemini rewrites the whole blob)

  async #scanGemini() {
    // ~/.gemini/tmp/<project>/chats/<sessionId>.json ; cwd is in the project's .project_root
    const tmp = path.join(this.geminiDir, 'tmp');
    let projects = [];
    try { projects = readdirSync(tmp, { withFileTypes: true }); } catch { return; }
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      const chats = path.join(tmp, p.name, 'chats');
      let files = [];
      try { files = readdirSync(chats).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        await this.#syncGeminiFile(path.join(chats, f)).catch((e) => console.error(`link gemini sync ${f}:`, e.message));
      }
    }
  }

  async #syncGeminiFile(file) {
    const st = statSync(file);
    if (this.#geminiState.get(file) === st.mtimeMs) return; // unchanged since last sync
    const sessionId = path.basename(file, '.json');
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(sessionId)) return; // id becomes a filename + CLI arg downstream
    let cwd = null;
    try { cwd = readFileSync(path.join(path.dirname(path.dirname(file)), '.project_root'), 'utf8').trim(); } catch {}
    const { messages } = parseGeminiSession(readFileSync(file, 'utf8'), sessionId);
    if (cwd) this.cwds.set(sessionId, cwd);
    this.geminiFiles.set(sessionId, file);
    // whole blob re-sent each change; stable synthetic uuids make the server dedupe it to a delta
    const res = await this.fetch(`${this.serverUrl}/api/link/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ device: this.device, agent: 'gemini', ccSessionId: sessionId, cwd, messages, rawLines: [] }),
    });
    if (!res.ok) throw new Error(`gemini sync HTTP ${res.status}`);
    this.#geminiState.set(file, st.mtimeMs); // advance only after the server accepted
    if (cwd) {
      try {
        const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        if (top) shadowSync(top, 'butler', sessionId);
      } catch {}
    }
  }

  #rosterNames = new Map(); // sessionId -> the name set via /rename (from the fleet daemon's roster)
  #rosterWorkers = new Map(); // sessionId -> the live worker entry (for deriving status)

  // Read the Claude fleet roster so sessions show the /rename name and a live status.
  // Path: <claudeDir>/daemon/roster.json, workers[*].sessionId -> {dispatch.seed.name, firedInteractiveMarks}
  #loadRoster() {
    try {
      // the fleet rewrites roster.json live; a mid-write read throws — keep the last good state, don't wipe
      const roster = JSON.parse(readFileSync(path.join(this.claudeDir, 'daemon', 'roster.json'), 'utf8'));
      const names = new Map();
      const workers = new Map();
      for (const w of Object.values(roster.workers ?? {})) {
        const id = w?.sessionId;
        if (!id) continue;
        workers.set(id, w);
        const name = w?.dispatch?.seed?.name;
        if (typeof name === 'string' && name.trim()) names.set(id, name.trim());
      }
      this.#rosterNames = names; // replace only on a clean parse
      this.#rosterWorkers = workers;
    } catch {}
  }

  #sessionFiles = new Map(); // sessionId -> transcript path (for the status heartbeat's recency check)
  #lastStatus = new Map(); // sessionId -> last status sent (only push changes)
  #pendingTools = new Map(); // sessionId -> Map(toolUseId -> category): notable tools still running

  // fold a batch's tool opens/closes into the session's live set; return the badge (highest-ranked live tool).
  // a subagent/shell stays "running" from its launch until its tool_result lands — not just the batch it's in.
  #updateActivity(id, text) {
    const pend = this.#pendingTools.get(id) ?? new Map();
    const { opened, closed } = toolLifecycle(text);
    for (const o of opened) pend.set(o.id, { cat: o.cat, bg: o.bg });
    for (const tid of closed) { const e = pend.get(tid); if (e && !e.bg) pend.delete(tid); } // bg stays until idle
    this.#pendingTools.set(id, pend);
    const live = new Set([...pend.values()].map((e) => e.cat));
    return ACTIVITY_RANK.find((c) => live.has(c)) ?? null;
  }

  // status from recent activity: transcript touched within ACTIVE_MS = actively worked on ("running",
  // blue); otherwise it's quiet ("idle", green) whether the session is open-and-waiting or closed.
  #statusFor(sessionId) {
    const file = this.#sessionFiles.get(sessionId);
    if (!file) return 'idle';
    try { if (Date.now() - statSync(file).mtimeMs < ACTIVE_MS) return 'running'; } catch {}
    return 'idle';
  }

  #heartbeatTimer;
  // keep every session's status current even with no new content: re-check recency and push changes
  async #heartbeat() {
    const statuses = {};
    for (const id of this.#sessionFiles.keys()) {
      const s = this.#statusFor(id);
      if (this.#lastStatus.get(id) !== s) {
        statuses[id] = s;
        this.#lastStatus.set(id, s);
        if (s === 'idle') this.#pendingTools.delete(id); // quiet session: drop any sticky background shells
      }
    }
    if (!Object.keys(statuses).length) return;
    try {
      await this.fetch(`${this.serverUrl}/api/link/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ device: this.device, statuses }),
      });
    } catch {}
  }

  #loadOffsets() {
    if (!this.offsetsFile) return;
    try {
      const saved = JSON.parse(readFileSync(this.offsetsFile, 'utf8'));
      for (const [file, offset] of Object.entries(saved)) {
        if (typeof offset === 'number') this.#files.set(file, { offset }); // resume, don't re-read
      }
    } catch {}
  }

  #saveOffsets() {
    if (!this.offsetsFile) return;
    const out = {};
    for (const [file, state] of this.#files) if (!state.skipped) out[file] = state.offset;
    try { writeFileSync(this.offsetsFile, JSON.stringify(out)); } catch {}
  }

  async #scanClaude() {
    this.#loadRoster();
    const projects = path.join(this.claudeDir, 'projects');
    let dirs = [];
    try {
      dirs = readdirSync(projects);
    } catch {
      return; // no claude dir yet
    }
    for (const d of dirs) {
      const dir = path.join(projects, d);
      let files = [];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const f of files) {
        const file = path.join(dir, f);
        await this.#syncFile(file, CLAUDE).catch((e) => console.error(`link sync ${f}:`, e.message));
      }
    }
  }

  async #scanCodex() {
    for (const file of walkJsonl(path.join(this.codexDir, 'sessions'))) {
      await this.#syncFile(file, CODEX).catch((e) => console.error(`link codex sync ${path.basename(file)}:`, e.message));
    }
  }

  async #syncFile(file, source) {
    const st = statSync(file);
    let state = this.#files.get(file);
    if (!state) {
      // files untouched since before the daemon started sync lazily, not in bulk — unless they fall
      // inside the backfill window, in which case sync the whole existing session now (show the fleet)
      const recent = this.backfillMs && Date.now() - st.mtimeMs < this.backfillMs;
      if (st.mtimeMs < this.#startedAt && !recent) {
        this.#files.set(file, { offset: st.size, skipped: true });
        return;
      }
      state = { offset: 0 };
      this.#files.set(file, state);
    }
    if (state.skipped && st.size !== state.offset) {
      // an old session woke up: backfill its whole history (uuid dedupe absorbs overlap)
      state.offset = 0;
      state.skipped = false;
    }
    if (st.size < state.offset) state.offset = 0; // file rotated/truncated since a saved offset — re-read
    if (st.size <= state.offset) return;

    const buf = Buffer.alloc(st.size - state.offset);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, buf.length, state.offset);
    } finally {
      closeSync(fd);
    }
    const chunk = buf.toString('utf8');
    const lastNl = chunk.lastIndexOf('\n');
    if (lastNl < 0) return; // only a torn tail so far
    const complete = chunk.slice(0, lastNl + 1);
    const allLines = complete.trimEnd().split('\n');
    if (!allLines.length) return;

    // big backlogs (first sync of a long session) go up in bounded batches
    const maxBytes = this.maxBatchBytes ?? 2 * 1024 * 1024;
    const batches = [];
    let cur = [];
    let curBytes = 0;
    for (const line of allLines) {
      if (cur.length && curBytes + line.length > maxBytes) {
        batches.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(line);
      curBytes += line.length;
    }
    if (cur.length) batches.push(cur);

    const fallbackCc = path.basename(file, '.jsonl');
    let sessionId = fallbackCc;
    let cwd;
    let sentThrough = state.offset;
    for (const batch of batches) {
      const text = batch.join('\n') + '\n';
      const parsed = source.parse(text);
      if (parsed.sessionId) sessionId = parsed.sessionId;
      if (parsed.cwd) cwd = parsed.cwd;
      if (parsed.sessionId && parsed.cwd) this.cwds.set(parsed.sessionId, parsed.cwd);
      this.#sessionFiles.set(parsed.sessionId ?? fallbackCc, file); // for the status heartbeat
      const res = await this.fetch(`${this.serverUrl}/api/link/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({
          device: this.device,
          agent: source.agent,
          ccSessionId: parsed.sessionId ?? fallbackCc,
          cwd: cwd ?? this.cwds.get(parsed.sessionId ?? fallbackCc),
          // your /rename name (from the fleet roster) wins; else Claude's generated summary.
          // use fallbackCc (the filename = session id) so tail batches with no parsed sessionId still resolve the name
          title: (source.agent === 'claude' ? this.#rosterNames.get(parsed.sessionId ?? fallbackCc) : null) ?? parsed.summary,
          status: Date.now() - st.mtimeMs < ACTIVE_MS ? 'running' : 'idle', // this batch just arrived → working
          activity: source.agent === 'claude' ? this.#updateActivity(parsed.sessionId ?? fallbackCc, text) : undefined, // subagent / shell / browser still running
          messages: parsed.messages,
          toolResults: parsed.toolResults, // output tails to attach to tool messages (⎿ lines)
          rawLines: batch,
        }),
      });
      if (!res.ok) throw new Error(`sync HTTP ${res.status}`);
      this.lastSyncAt = Date.now();
      this.synced.add(parsed.sessionId ?? fallbackCc);
      this.#lastStatus.set(parsed.sessionId ?? fallbackCc, Date.now() - st.mtimeMs < ACTIVE_MS ? 'running' : 'idle');
      sentThrough += Buffer.byteLength(text, 'utf8');
      state.offset = sentThrough; // advance only past batches the server accepted
    }

    // shadow-push the repo state so the cloud can continue from it; best-effort
    if (sessionId && cwd) {
      let top = null;
      try {
        // I6: a session cwd'd into a monorepo subdir still shadows the whole repo
        top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      } catch {
        top = null; // not a git repo
      }
      if (top) {
        try {
          shadowSync(top, 'butler', sessionId);
        } catch (e) {
          // no 'butler' remote (link init not run here) or push failed: history still syncs.
          // Warn once per session so an expired key or new repo is not silent forever.
          if (!this.#shadowWarned.has(sessionId)) {
            this.#shadowWarned.add(sessionId);
            console.error(`link shadow ${sessionId.slice(0, 8)}: ${e.message.split('\n')[0]}`);
          }
        }
      }
    }
  }
}
