import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { hashPassword, verifyPassword } from './password.js';
import { mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signSession, verifySession } from './session.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const timingEq = (hexA, hexB) => { const a = Buffer.from(hexA, 'hex'), b = Buffer.from(hexB, 'hex'); return a.length === b.length && timingSafeEqual(a, b); };

const SESSION_COOKIE = 'butler_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

function parseCookies(header) {
  const out = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
const setCookie = (reply, name, value, { maxAge, clear } = {}) => {
  const bits = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax'];
  if (clear) bits.push('Max-Age=0');
  else if (maxAge) bits.push(`Max-Age=${Math.floor(maxAge / 1000)}`);
  const existing = reply.getHeader('set-cookie');
  reply.header('set-cookie', existing ? [].concat(existing, bits.join('; ')) : bits.join('; '));
};

export function buildApp({ db, spawnAgent, token, workspaceRoot, projectsDir = null, cloudResume = null, idleMs = 30 * 60 * 1000, linkTurnTimeoutMs = 120000, sessionSecret = null, oauth = null, config = null, setupDeps = {} }) {
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  const runtime = new Map(); // sessionId -> { agent, sockets, pending, buffer, promptInFlight, linkTurn }
  const devices = new Map(); // device name -> daemon ws

  const rt = (id) => {
    if (!runtime.has(id)) runtime.set(id, { agent: null, sockets: new Set(), pending: new Map(), buffer: '', promptInFlight: false });
    return runtime.get(id);
  };
  const broadcast = (id, obj) => {
    const data = JSON.stringify(obj);
    for (const s of rt(id).sockets) {
      try { s.send(data); } catch {}
    }
  };
  const persist = (id, role, kind, contentObj) => {
    const m = db.addMessage({ sessionId: id, role, kind, content: JSON.stringify(contentObj) });
    broadcast(id, { kind: 'message', message: m });
    return m;
  };
  const setStatus = (id, status) => {
    db.setSessionStatus(id, status);
    broadcast(id, { kind: 'status', status });
  };
  const touch = (id) => {
    const r = rt(id);
    clearTimeout(r.idleTimer);
    r.idleTimer = setTimeout(() => {
      if (r.agent && !r.agent.busy && !r.promptInFlight) {
        r.agent.kill();
        r.agent = null;
      }
    }, idleMs);
    r.idleTimer.unref?.();
  };

  app.register(websocket);
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../ui', import.meta.url)) });

  app.addHook('onRequest', async (req, reply) => {
    const url = req.raw.url ?? '';
    // open without a session: setup + login pages and their assets, auth + setup endpoints, health, config
    if (url.startsWith('/login') || url.startsWith('/setup') || url.startsWith('/auth/token') ||
        url.startsWith('/api/setup') || url.startsWith('/healthz') || url.startsWith('/api/config')) return;
    const q = new URLSearchParams(url.split('?')[1] ?? '').get('token');
    if (req.headers.authorization === `Bearer ${token}` || q === token) return; // machine (daemon)
    const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (sessionSecret && cookie && verifySession(cookie, sessionSecret, SESSION_MAX_AGE)) return; // human session
    const wantsHtml = (req.headers.accept ?? '').includes('text/html');
    // no password yet → set one; password set but no session → log in
    const dest = config?.get?.('access_secret_hash') ? '/login' : '/setup';
    return wantsHtml ? reply.redirect(dest) : reply.code(401).send({ error: 'unauthorized' });
  });

  // --- owner password login. During setup the owner proves control with the one-time setup token
  // (printed in the server logs) and sets a password; that password is the login thereafter. ---
  app.get('/setup', async (req, reply) => reply.sendFile('setup.html'));
  app.get('/login', async (req, reply) => reply.sendFile('login.html'));

  app.post('/api/setup/password', async (req, reply) => {
    if (config?.get?.('access_secret_hash')) return reply.code(409).send({ ok: false, reason: 'Butler is already set up.' });
    const token = (req.body?.token ?? '').trim();
    const password = (req.body?.password ?? '').trim();
    const th = config?.get?.('setup_token_hash');
    if (!th || !token || !timingEq(sha256(token), th)) return reply.code(403).send({ ok: false, reason: 'That setup token is wrong — check your server logs.' });
    if (password.length < 8) return reply.code(400).send({ ok: false, reason: 'Password must be at least 8 characters.' });
    config.set('access_secret_hash', hashPassword(password));
    config.delete('setup_token_hash'); // consume it — setup is done, this owner now holds the box
    setCookie(reply, SESSION_COOKIE, signSession('user', sessionSecret), { maxAge: SESSION_MAX_AGE }); // log them in now
    return { ok: true };
  });

  app.post('/auth/token', async (req, reply) => {
    const stored = config?.get?.('access_secret_hash');
    if (!stored || !verifyPassword((req.body?.secret ?? '').trim(), stored)) return reply.code(401).send({ ok: false });
    setCookie(reply, SESSION_COOKIE, signSession('user', sessionSecret), { maxAge: SESSION_MAX_AGE });
    return { ok: true };
  });
  app.post('/auth/logout', async (req, reply) => {
    setCookie(reply, SESSION_COOKIE, '', { clear: true });
    return reply.send({ ok: true });
  });

  app.get('/healthz', async () => 'ok');
  app.get('/api/config', async () => ({ needsSetup: !config?.get?.('access_secret_hash') }));
  app.get('/api/sessions', async () =>
    db.listSessions().map((s) => ({ ...s, deviceOnline: !!(s.device && devices.get(s.device)?.readyState === 1) })));
  app.post('/api/sessions', async (req) => {
    const id = randomUUID();
    const title = req.body?.title || 'Untitled';
    const cwd = path.join(workspaceRoot, id);
    mkdirSync(cwd, { recursive: true });
    return db.createSession({ id, title, cwd });
  });
  app.post('/api/link/sync', async (req, reply) => {
    const { device, agent = 'claude', ccSessionId, cwd, messages = [], rawLines = [], title, status, activity, toolResults = [] } = req.body ?? {};
    // I1: ccSessionId becomes a directory name, a filename and a CLI arg — keep it a plain id
    if (!ccSessionId || !/^[A-Za-z0-9_-]{3,64}$/.test(ccSessionId)) return reply.code(400).send({ error: 'invalid ccSessionId' });
    // project folder as the name — but only a real sub-directory, not the home dir (whose basename is
    // just the username, repeated across every session run from $HOME).
    const segs = cwd ? cwd.split('/').filter(Boolean) : [];
    const proj = segs.length >= 3 ? segs[segs.length - 1] : null; // e.g. /Users/x/Documents/fermion-relay
    const firstUserText = messages.find((m) => m.role === 'user' && m.kind === 'text')?.content?.text;
    // name priority: the agent's generated summary, then the project folder, then the first prompt
    const bestName = title || proj || firstUserText?.slice(0, 80) || 'Linked session';
    let session = db.getSessionByCc(ccSessionId);
    if (!session) {
      session = db.createSession({
        id: randomUUID(),
        title: bestName,
        cwd: path.join(workspaceRoot, 'link', ccSessionId),
        source: 'link',
        ccSessionId,
        device,
        agent: ['codex', 'gemini'].includes(agent) ? agent : 'claude',
      });
      mkdirSync(session.cwd, { recursive: true });
    } else if (!session.title_locked && bestName !== 'Linked session' && bestName !== session.title) {
      // auto-heal an auto-generated name as better info arrives; never overwrite a name the user set
      db.setTitle(session.id, bestName);
      session = db.getSessionByCc(ccSessionId);
    }
    // live status from the fleet roster: running (working) / waiting (needs you) / idle (done)
    if (status && ['running', 'waiting', 'idle', 'error'].includes(status) && session.status !== status) {
      setStatus(session.id, status);
      session = db.getSessionByCc(ccSessionId);
    }
    if (activity !== undefined && session.activity !== (activity ?? null)) db.setActivity(session.id, activity);
    if (projectsDir && rawLines.length) {
      const slugDir = path.join(projectsDir, session.cwd.replaceAll('/', '-'));
      mkdirSync(slugDir, { recursive: true });
      const file = path.join(slugDir, `${ccSessionId}.jsonl`);
      // the daemon re-sends whole-file backfills; dedupe so the VPS transcript mirrors
      // the laptop exactly instead of bloating (bloat triggers compaction, which breaks v2b capture).
      let have = new Set();
      try { have = new Set(readFileSync(file, 'utf8').split('\n')); } catch {}
      const fresh = rawLines.filter((l) => !have.has(l));
      if (fresh.length) appendFileSync(file, fresh.join('\n') + '\n');
    }
    const before = db.listMessages(session.id).length;
    for (const m of messages) {
      db.addMessage({ sessionId: session.id, role: m.role, kind: m.kind, content: JSON.stringify(m.content), uuid: m.uuid });
    }
    const rows = db.listMessages(session.id);
    for (const row of rows.slice(before)) broadcast(session.id, { kind: 'message', message: row });
    // attach each tool's output tail to its tool message, and push the update live
    for (const tr of toolResults) {
      if (!tr?.id) continue;
      const row = db.patchTool(session.id, tr.id, { result: tr.result, status: tr.status });
      if (row) broadcast(session.id, { kind: 'message', message: row });
    }
    return { sessionId: session.id, appended: rows.length - before };
  });

  // status heartbeat from the daemon: keep every session's status current even with no new messages
  app.post('/api/link/status', async (req, reply) => {
    const statuses = req.body?.statuses;
    if (!statuses || typeof statuses !== 'object') return reply.code(400).send({ error: 'statuses required' });
    let updated = 0;
    for (const [cc, status] of Object.entries(statuses)) {
      if (!['running', 'idle', 'waiting', 'error'].includes(status)) continue;
      const s = db.getSessionByCc(cc);
      if (s && s.status !== status) { setStatus(s.id, status); updated++; }
    }
    return { updated };
  });

  app.get('/api/sessions/:id/messages', async (req, reply) => {
    if (!db.getSession(req.params.id)) return reply.code(404).send({ error: 'not found' });
    return db.listMessages(req.params.id);
  });

  app.post('/api/sessions/:id/rename', async (req, reply) => {
    if (!db.getSession(req.params.id)) return reply.code(404).send({ error: 'not found' });
    const title = (req.body?.title ?? '').trim();
    if (!title || title.length > 120) return reply.code(400).send({ error: 'title must be 1–120 characters' });
    db.renameSession(req.params.id, title);
    return db.getSession(req.params.id);
  });

  async function ensureAgent(id, session) {
    const r = rt(id);
    if (r.agent) return r.agent;
    const agent = spawnAgent({
      cwd: session.cwd,
      onEvent: (e) => {
        if (e.kind === 'text') {
          r.buffer += e.text;
          broadcast(id, { kind: 'chunk', text: e.text });
        } else if (e.kind === 'tool') {
          persist(id, 'agent', 'tool', { title: e.title, status: e.status });
        }
      },
      onPermission: (p) =>
        new Promise((resolve) => {
          const requestId = randomUUID();
          r.pending.set(requestId, resolve);
          setStatus(id, 'waiting');
          persist(id, 'agent', 'permission', {
            requestId,
            title: p.toolCall?.title ?? 'Permission requested',
            options: p.options ?? [],
          });
        }),
      onExit: () => {
        r.agent = null;
        r.pending.clear();
        const status = db.getSession(id)?.status;
        if (status === 'running' || status === 'waiting') {
          persist(id, 'system', 'error', { text: 'agent process exited unexpectedly' });
          setStatus(id, 'error');
        }
      },
    });
    await agent.start();
    r.agent = agent;
    return agent;
  }

  async function handlePrompt(id, text, socket) {
    const session = db.getSession(id);
    if (!session) return;
    const r = rt(id);
    if (r.promptInFlight || r.agent?.busy) {
      socket.send(JSON.stringify({ kind: 'error', error: 'busy' }));
      return;
    }
    r.promptInFlight = true;
    r.buffer = '';
    try {
      if (session.source === 'link') {
        const daemonWs = devices.get(session.device);
        if (daemonWs && daemonWs.readyState === 1) {
          // C1: the laptop's own claude writes this turn to its local JSONL and the
          // daemon syncs it (with uuids). Persist nothing here, or every turn doubles.
          setStatus(id, 'running');
          const turnId = randomUUID();
          let gotChunk = false;
          try {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                r.linkTurn = null;
                const e = new Error('laptop did not answer in time');
                e.noChunks = !gotChunk;
                reject(e);
              }, linkTurnTimeoutMs);
              timer.unref?.();
              r.linkTurn = {
                turnId,
                device: session.device,
                chunk: (t) => { gotChunk = true; broadcast(id, { kind: 'chunk', text: t }); },
                done: (newCc) => { clearTimeout(timer); r.linkTurn = null; if (newCc && newCc !== session.cc_session_id) db.setCcSessionId(id, newCc); resolve(); },
                fail: (err) => { clearTimeout(timer); r.linkTurn = null; reject(new Error(err || 'laptop continuation failed')); },
              };
              daemonWs.send(JSON.stringify({ kind: 'continue', turnId, sessionId: id, ccSessionId: session.cc_session_id, text, agent: session.agent ?? 'claude' }));
            });
            setStatus(id, 'idle');
            return;
          } catch (err) {
            // a sleeping laptop times out with zero chunks → fall through to the cloud/queue.
            // A turn that already streamed is a real mid-turn failure, not sleep — surface it.
            if (!err.noChunks) throw err;
          }
        }
        // laptop asleep/offline → run it in the cloud under your subscription (no API billing)
        if (cloudResume) {
          try {
            persist(id, 'user', 'text', { text });
            r.buffer = '';
            setStatus(id, 'running');
            const { newCcSessionId, appendedLines, anchorUuid } = await cloudResume({
              session,
              text,
              onEvent: (e) => {
                if (e.kind === 'text') { r.buffer += e.text; broadcast(id, { kind: 'chunk', text: e.text }); }
                else if (e.kind === 'tool') persist(id, 'agent', 'tool', { title: e.title, status: e.status ?? '' });
              },
            });
            if (newCcSessionId && newCcSessionId !== session.cc_session_id) db.setCcSessionId(id, newCcSessionId);
            if (r.buffer) persist(id, 'agent', 'text', { text: r.buffer });
            if (appendedLines?.length) db.addPendingLines(id, anchorUuid, appendedLines); // laptop splices it in on wake
            setStatus(id, 'idle');
            return;
          } catch {
            // cloud agent unavailable (not installed/authed) → fall back to the queue below.
            // shortcut: a cloud failure after the user line is persisted can double it when the laptop re-runs; rare once cloud works
          }
        }
        // fallback: queue until the laptop wakes
        db.enqueuePrompt(id, text);
        persist(id, 'system', 'note', { text: `🕒 Queued — "${text}" will run when your laptop wakes.` });
        setStatus(id, 'idle');
        return;
      }
      persist(id, 'user', 'text', { text });
      const agent = await ensureAgent(id, session);
      setStatus(id, 'running');
      await agent.prompt(text);
      if (r.buffer) persist(id, 'agent', 'text', { text: r.buffer });
      setStatus(id, 'idle');
    } catch (err) {
      if (r.buffer) persist(id, 'agent', 'text', { text: r.buffer });
      r.pending.clear();
      if (db.getSession(id)?.status !== 'error') {
        persist(id, 'system', 'error', { text: String(err?.message ?? err) });
        setStatus(id, 'error');
      }
    } finally {
      r.buffer = '';
      r.promptInFlight = false;
      touch(id);
    }
  }

  app.register(async (scope) => {
    scope.get('/ws/link', { websocket: true }, (socket) => {
      let device = null;
      // C2: drop a daemon whose laptop slept without closing the socket, so routing
      // sees it offline and picks the cloud instead of waiting out the full timeout.
      let alive = true;
      socket.on('pong', () => { alive = true; });
      const ping = setInterval(() => {
        if (!alive) { try { socket.terminate(); } catch {} return; }
        alive = false;
        try { socket.ping(); } catch {}
      }, 15000);
      ping.unref?.();
      socket.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.kind === 'hello' && msg.device) {
          device = msg.device;
          devices.set(device, socket);
          // run prompts that were queued while this laptop slept, in order
          const queued = db.listQueuedForDevice(device);
          for (const q of queued) db.deleteQueued(q.id);
          (async () => { for (const q of queued) { try { await handlePrompt(q.sessionId, q.text, { send() {} }); } catch {} } })();
          // v2b: hand down any cloud turns that happened while this laptop was away
          for (const p of db.getPendingBySessionForDevice(device)) {
            try { socket.send(JSON.stringify({ kind: 'downstream', ccSessionId: p.ccSessionId, anchorUuid: p.anchorUuid, lines: p.lines })); } catch {}
          }
          return;
        }
        if (msg.kind === 'downstream-ack' && msg.ccSessionId) {
          const s = db.getSessionByCc(msg.ccSessionId);
          if (s && s.device === device) {
            // clear only on a definitive outcome; a transient 'no local transcript'
            // (daemon not synced yet) stays pending and retries on the next reconnect
            if (msg.applied || msg.reason === 'forked') db.clearPendingForSession(s.id);
            if (!msg.applied && msg.reason === 'forked') {
              persist(s.id, 'system', 'error', { text: 'Cloud turns could not be merged into your laptop session — it had diverged (conflict). They are kept here in Butler.' });
            }
          }
          return;
        }
        const r = msg.sessionId ? runtime.get(msg.sessionId) : null;
        // I3: only the turn's own device, carrying the current turnId, may drive it —
        // so a stale/late reply or another daemon can't inject into someone's session.
        if (!r?.linkTurn || r.linkTurn.turnId !== msg.turnId || devices.get(r.linkTurn.device) !== socket) return;
        if (msg.kind === 'chunk') r.linkTurn.chunk(String(msg.text ?? ''));
        else if (msg.kind === 'done') r.linkTurn.done(msg.newCcSessionId);
        else if (msg.kind === 'fail') r.linkTurn.fail(String(msg.error ?? ''));
      });
      socket.on('close', () => {
        clearInterval(ping);
        if (device && devices.get(device) === socket) devices.delete(device);
      });
    });

    scope.get('/ws/:id', { websocket: true }, (socket, req) => {
      const id = req.params.id;
      const session = db.getSession(id);
      if (!session) {
        socket.close();
        return;
      }
      const r = rt(id);
      r.sockets.add(socket);
      socket.send(JSON.stringify({ kind: 'replay', session, messages: db.listMessages(id) }));
      socket.on('close', () => r.sockets.delete(socket));
      socket.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.kind === 'permission') {
          const resolve = r.pending.get(msg.requestId);
          if (resolve) {
            r.pending.delete(msg.requestId);
            if (r.promptInFlight) setStatus(id, 'running');
            resolve(msg.optionId);
            touch(id);
          }
        } else if (msg.kind === 'prompt') {
          handlePrompt(id, String(msg.text ?? ''), socket).catch(() => {});
        }
      });
    });
  });

  return app;
}
