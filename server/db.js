import Database from 'better-sqlite3';

export function openDb(path) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
  `);

  // idempotent column migrations
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!sessionCols.includes('source')) db.exec("ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'cloud'");
  if (!sessionCols.includes('cc_session_id')) db.exec('ALTER TABLE sessions ADD COLUMN cc_session_id TEXT');
  if (!sessionCols.includes('device')) db.exec('ALTER TABLE sessions ADD COLUMN device TEXT');
  if (!sessionCols.includes('agent')) db.exec("ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude'");
  if (!sessionCols.includes('title_locked')) db.exec('ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0'); // a name the user set: sync won't overwrite it
  if (!sessionCols.includes('activity')) db.exec('ALTER TABLE sessions ADD COLUMN activity TEXT'); // subagent/workflow/artifact running, if any
  const messageCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!messageCols.includes('uuid')) db.exec('ALTER TABLE messages ADD COLUMN uuid TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_uuid ON messages(session_id, uuid) WHERE uuid IS NOT NULL');

  // 2b: who may sign in; pinned by Google's stable sub so a reassigned email can't inherit access
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    sub TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // prompts sent while the laptop was asleep — run in order when its daemon reconnects
  db.exec(`CREATE TABLE IF NOT EXISTS queued_prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // v2b: transcript lines a cloud turn produced, waiting to be spliced into the laptop
  db.exec(`CREATE TABLE IF NOT EXISTS pending_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    anchor_uuid TEXT,
    line TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  return {
    setTitle(id, title) {
      db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
    },
    renameSession(id, title) {
      db.prepare('UPDATE sessions SET title = ?, title_locked = 1 WHERE id = ?').run(title, id);
    },
    createSession({ id, title, cwd, source = 'cloud', ccSessionId = null, device = null, agent = 'claude' }) {
      db.prepare('INSERT INTO sessions (id, title, cwd, source, cc_session_id, device, agent) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, title, cwd, source, ccSessionId, device, agent);
      return this.getSession(id);
    },
    listSessions() {
      return db.prepare('SELECT * FROM sessions ORDER BY rowid DESC').all();
    },
    getSession(id) {
      return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    },
    getSessionByCc(ccSessionId) {
      return db.prepare('SELECT * FROM sessions WHERE cc_session_id = ?').get(ccSessionId);
    },
    setCcSessionId(id, ccSessionId) {
      db.prepare('UPDATE sessions SET cc_session_id = ? WHERE id = ?').run(ccSessionId, id);
    },
    resetActiveStatuses() {
      db.prepare("UPDATE sessions SET status='idle' WHERE status IN ('running','waiting')").run();
    },
    setSessionStatus(id, status) {
      db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(status, id);
    },
    setActivity(id, activity) {
      db.prepare('UPDATE sessions SET activity = ? WHERE id = ?').run(activity ?? null, id);
    },
    addMessage({ sessionId, role, kind, content, uuid = null }) {
      if (uuid) {
        const existing = db.prepare('SELECT * FROM messages WHERE session_id = ? AND uuid = ?').get(sessionId, uuid);
        if (existing) {
          // a re-sync can carry richer content for the same message (e.g. a tool call gaining its command) — heal it
          if (existing.content !== content) { db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, existing.id); return { ...existing, content }; }
          return existing;
        }
      }
      const { lastInsertRowid } = db
        .prepare('INSERT INTO messages (session_id, role, kind, content, uuid) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, role, kind, content, uuid);
      return db.prepare('SELECT * FROM messages WHERE id = ?').get(lastInsertRowid);
    },
    listMessages(sessionId) {
      return db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id').all(sessionId);
    },
    // merge a tool_result's output/status into its tool message (found by the tool_use id = uuid)
    patchTool(sessionId, uuid, patch) {
      const row = db.prepare('SELECT * FROM messages WHERE session_id = ? AND uuid = ?').get(sessionId, uuid);
      if (!row) return null;
      let c; try { c = JSON.parse(row.content); } catch { c = {}; }
      const next = { ...c, ...patch };
      if (c.status === 'background') next.status = 'background'; // a bg command's ack result doesn't end it
      const merged = JSON.stringify(next);
      if (merged === row.content) return null;
      db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(merged, row.id);
      return { ...row, content: merged };
    },
    enqueuePrompt(sessionId, text) {
      db.prepare('INSERT INTO queued_prompts (session_id, text) VALUES (?, ?)').run(sessionId, text);
    },
    listQueuedForDevice(device) {
      return db.prepare('SELECT q.id, q.session_id AS sessionId, q.text FROM queued_prompts q JOIN sessions s ON s.id = q.session_id WHERE s.device = ? ORDER BY q.id').all(device);
    },
    deleteQueued(id) {
      db.prepare('DELETE FROM queued_prompts WHERE id = ?').run(id);
    },
    addPendingLines(sessionId, anchorUuid, lines) {
      const stmt = db.prepare('INSERT INTO pending_lines (session_id, anchor_uuid, line) VALUES (?, ?, ?)');
      const tx = db.transaction((ls) => { for (const l of ls) stmt.run(sessionId, anchorUuid, l); });
      tx(lines);
    },
    getPendingBySessionForDevice(device) {
      const sessions = db.prepare('SELECT id, cc_session_id FROM sessions WHERE device = ?').all(device);
      const out = [];
      for (const s of sessions) {
        const rows = db.prepare('SELECT anchor_uuid, line FROM pending_lines WHERE session_id = ? ORDER BY id').all(s.id);
        if (rows.length) out.push({ sessionId: s.id, ccSessionId: s.cc_session_id, anchorUuid: rows[0].anchor_uuid, lines: rows.map((r) => r.line) });
      }
      return out;
    },
    clearPendingForSession(sessionId) {
      db.prepare('DELETE FROM pending_lines WHERE session_id = ?').run(sessionId);
    },
    upsertUser({ sub, email, role = 'member' }) {
      db.prepare('INSERT INTO users (sub, email, role) VALUES (?, ?, ?) ON CONFLICT(sub) DO UPDATE SET email=excluded.email')
        .run(sub, email, role);
      return this.getUser(sub);
    },
    getUser(sub) {
      return db.prepare('SELECT * FROM users WHERE sub = ?').get(sub);
    },
    getOwner() {
      return db.prepare("SELECT * FROM users WHERE role = 'owner' LIMIT 1").get();
    },
    setOwner({ sub, email }) {
      db.prepare('INSERT INTO users (sub, email, role) VALUES (?, ?, \'owner\') ON CONFLICT(sub) DO UPDATE SET email=excluded.email, role=\'owner\'')
        .run(sub, email);
    },
    clearOwner() {
      db.prepare("DELETE FROM users WHERE role = 'owner'").run();
    },
  };
}
