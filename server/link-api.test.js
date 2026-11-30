import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { buildApp } from './app.js';

const TOKEN = 'test-token';
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

const MSGS = [
  { uuid: 'u1', role: 'user', kind: 'text', content: { text: 'Fix the tests' }, ts: 't1' },
  { uuid: 'a1:0', role: 'agent', kind: 'text', content: { text: 'Done.' }, ts: 't2' },
];
const RAW = ['{"type":"user","uuid":"u1"}', '{"type":"assistant","uuid":"a1"}'];

function makeApp(db, cloudResume) {
  const projectsDir = mkdtempSync(path.join(tmpdir(), 'butler-proj-'));
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'butler-ws-'));
  const app = buildApp({
    db, token: TOKEN, workspaceRoot, projectsDir,
    spawnAgent: () => { throw new Error('no cloud agents in these tests'); },
    cloudResume,
  });
  return { app, projectsDir, workspaceRoot };
}

const syncBody = (over = {}) => JSON.stringify({ device: 'mac1', ccSessionId: 'cc-9', cwd: '/Users/dev/proj', messages: MSGS, rawLines: RAW, ...over });

test('a tool_result from a later sync attaches its output tail to the tool message', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const tool = { uuid: 'tu1', role: 'agent', kind: 'tool', content: { title: 'Bash: npm test', status: 'running' } };
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-tr', messages: [tool], rawLines: [] }) })).json();
  // result arrives on a later sync (same tool_use id)
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-tr', messages: [], rawLines: [], toolResults: [{ id: 'tu1', result: '123 passing', status: 'done' }] }) });
  const msgs = db.listMessages(r.sessionId);
  const c = JSON.parse(msgs.find((m) => m.uuid === 'tu1').content);
  assert.equal(c.result, '123 passing');
  assert.equal(c.status, 'done');
  // a backgrounded tool keeps its 'background' status even though its ack result arrives
  const bg = { uuid: 'bg1', role: 'agent', kind: 'tool', content: { title: 'Bash: node server.js', status: 'background' } };
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-tr', messages: [bg], rawLines: [] }) });
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-tr', messages: [], rawLines: [], toolResults: [{ id: 'bg1', result: 'running in background', status: 'done' }] }) });
  const bgc = JSON.parse(db.listMessages(r.sessionId).find((m) => m.uuid === 'bg1').content);
  assert.equal(bgc.status, 'background');
  await app.close?.();
});

test('a synced title (the agent summary) names the session, and a later one updates it', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const a = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-t', title: 'Fix the Razorpay webhook' }) })).json();
  assert.equal(db.getSession(a.sessionId).title, 'Fix the Razorpay webhook'); // not the chopped first prompt
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-t', title: 'Ship the Razorpay fix' }) });
  assert.equal(db.getSession(a.sessionId).title, 'Ship the Razorpay fix'); // summary arrived later → adopted
  await app.close?.();
});

test('with no summary, the project folder names the session; first prompt is the last resort', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-nt' }) })).json();
  assert.equal(db.getSession(r.sessionId).title, 'proj'); // basename of /Users/dev/proj — recognizable
  const r2 = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-nocwd', cwd: '' }) })).json();
  assert.equal(db.getSession(r2.sessionId).title, 'Fix the tests'); // no cwd → first prompt
  await app.close?.();
});

test('prompts queue per device and come back in order (laptop-asleep path)', async () => {
  const db = openDb(':memory:');
  const s = db.createSession({ id: 's1', title: 't', cwd: '/c', source: 'link', ccSessionId: 'cc-q', device: 'mac1' });
  db.enqueuePrompt(s.id, 'first');
  db.enqueuePrompt(s.id, 'second');
  const q = db.listQueuedForDevice('mac1');
  assert.deepEqual(q.map((x) => x.text), ['first', 'second']);
  assert.equal(db.listQueuedForDevice('other').length, 0); // scoped to the device
  db.deleteQueued(q[0].id);
  assert.deepEqual(db.listQueuedForDevice('mac1').map((x) => x.text), ['second']);
});

test('POST /api/link/status (heartbeat) keeps a session status current without new messages', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-hb', status: 'running' }) })).json();
  assert.equal(db.getSession(r.sessionId).status, 'running');
  const res = await app.inject({ method: 'POST', url: '/api/link/status', headers: AUTH, payload: JSON.stringify({ statuses: { 'cc-hb': 'idle' } }) });
  assert.equal(res.json().updated, 1);
  assert.equal(db.getSession(r.sessionId).status, 'idle'); // flipped to idle by the heartbeat
  await app.close?.();
});

test('rename sets a name that later syncs will not overwrite', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-rn' }) })).json();
  const named = (await app.inject({ method: 'POST', url: `/api/sessions/${r.sessionId}/rename`, headers: AUTH, payload: JSON.stringify({ title: 'caveman setup' }) })).json();
  assert.equal(named.title, 'caveman setup');
  assert.equal(named.title_locked, 1);
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-rn' }) }); // would auto-heal to 'proj'
  assert.equal(db.getSession(r.sessionId).title, 'caveman setup'); // user's name preserved
  await app.close?.();
});

test('rename rejects an empty title and a missing session', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-rn2' }) })).json();
  assert.equal((await app.inject({ method: 'POST', url: `/api/sessions/${r.sessionId}/rename`, headers: AUTH, payload: JSON.stringify({ title: '  ' }) })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/sessions/nope/rename', headers: AUTH, payload: JSON.stringify({ title: 'x' }) })).statusCode, 404);
  await app.close?.();
});

test('sync stores the session agent (claude default; codex/gemini preserved)', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const def = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-def' }) })).json();
  assert.equal(db.getSession(def.sessionId).agent, 'claude');
  const gem = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-gem', agent: 'gemini' }) })).json();
  assert.equal(db.getSession(gem.sessionId).agent, 'gemini');
  const cdx = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-cdx', agent: 'codex' }) })).json();
  assert.equal(db.getSession(cdx.sessionId).agent, 'codex');
  const bogus = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: 'cc-bog', agent: 'evil; rm -rf' }) })).json();
  assert.equal(db.getSession(bogus.sessionId).agent, 'claude'); // unknown agent is not trusted
  await app.close?.();
});

test('sync creates linked session, messages, jsonl; idempotent re-post', async () => {
  const db = openDb(':memory:');
  const { app, projectsDir, workspaceRoot } = makeApp(db);
  const r1 = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  assert.equal(r1.appended, 2);
  const s = db.getSession(r1.sessionId);
  assert.equal(s.source, 'link');
  assert.equal(s.cc_session_id, 'cc-9');
  assert.equal(s.title, 'proj'); // project folder name (basename of the synced cwd)
  assert.ok(s.cwd.startsWith(workspaceRoot));
  const slug = s.cwd.replaceAll('/', '-');
  const jsonl = path.join(projectsDir, slug, 'cc-9.jsonl');
  assert.ok(existsSync(jsonl));
  assert.equal(readFileSync(jsonl, 'utf8').trimEnd().split('\n').length, 2);

  const r2 = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  assert.equal(r2.appended, 0);
  assert.equal(r2.sessionId, r1.sessionId);
  assert.equal(db.listMessages(r1.sessionId).length, 2);
  // raw lines are appended per call (resume reads the tail); dedupe of raw is not required in v1
  await app.close();
});

test('re-synced raw lines are not duplicated in the VPS transcript', async () => {
  const db = openDb(':memory:');
  const { app, projectsDir } = makeApp(db);
  const { readFileSync, existsSync } = await import('node:fs');
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() });
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() }); // backfill re-send
  const s = db.getSessionByCc('cc-9');
  const jsonl = path.join(projectsDir, s.cwd.replaceAll('/', '-'), 'cc-9.jsonl');
  assert.ok(existsSync(jsonl));
  const lines = readFileSync(jsonl, 'utf8').trimEnd().split('\n');
  // RAW has 2 distinct lines; a second identical sync must not double them
  assert.equal(lines.length, RAW.length);
  await app.close();
});

test('laptop offline with cloud available runs in the cloud, not queued', async () => {
  const db = openDb(':memory:');
  const calls = [];
  const cloudResume = async ({ session, text, onEvent }) => { calls.push(text); onEvent({ kind: 'text', text: `cloud:${text}` }); return { newCcSessionId: session.cc_session_id }; };
  const { app } = makeApp(db, cloudResume);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const r = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${r.sessionId}?token=${TOKEN}`);
  const msgs = []; ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await new Promise((res) => (ws.onopen = res));
  ws.send(JSON.stringify({ kind: 'prompt', text: 'continue please' }));
  const t0 = Date.now();
  while (!msgs.some((m) => m.kind === 'status' && m.status === 'idle') && Date.now() - t0 < 3000) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(calls, ['continue please']); // ran in cloud, under the subscription
  assert.ok(msgs.some((m) => m.kind === 'chunk' && m.text === 'cloud:continue please'));
  assert.equal(db.listQueuedForDevice('mac1').length, 0); // not queued
  ws.close();
  await app.close();
});

test('a prompt with the laptop offline AND no cloud is queued and the user is told', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${sessionId}?token=${TOKEN}`);
  const msgs = []; ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ kind: 'prompt', text: 'do the thing' }));
  const t0 = Date.now();
  while (db.listQueuedForDevice('mac1').length === 0 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(db.listQueuedForDevice('mac1').map((x) => x.text), ['do the thing']); // not lost
  assert.ok(msgs.some((m) => m.kind === 'message' && JSON.parse(m.message.content).text.includes('Queued'))); // user told
  ws.close();
  await app.close();
});

test('sync rejects a path-traversal ccSessionId (I1)', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const res = await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ ccSessionId: '../../../etc/x' }) });
  assert.equal(res.statusCode, 400);
  assert.equal(db.listSessions().length, 0);
  await app.close();
});

test('sync broadcasts new messages to attached ws', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const r1 = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${r1.sessionId}?token=${TOKEN}`);
  const msgs = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody({ messages: [...MSGS, { uuid: 'u2', role: 'user', kind: 'text', content: { text: 'and lint' }, ts: 't3' }] }) });
  const t0 = Date.now();
  while (!msgs.some((m) => m.kind === 'message') && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  const live = msgs.filter((m) => m.kind === 'message');
  assert.equal(live.length, 1);
  assert.equal(JSON.parse(live[0].message.content).text, 'and lint');
  ws.close();
  await app.close();
});

test('a queued prompt runs the moment the laptop reconnects', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const r1 = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: syncBody() })).json();
  const chat = new WebSocket(`ws://127.0.0.1:${port}/ws/${r1.sessionId}?token=${TOKEN}`);
  const got = []; chat.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((r) => (chat.onopen = r));
  chat.send(JSON.stringify({ kind: 'prompt', text: 'resume this' })); // laptop offline → queued
  let t0 = Date.now();
  while (db.listQueuedForDevice('mac1').length === 0 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  // laptop wakes: its daemon connects, says hello, and answers the continue it receives
  const daemon = new WebSocket(`ws://127.0.0.1:${port}/ws/link?token=${TOKEN}`);
  daemon.onmessage = (e) => { const m = JSON.parse(e.data); if (m.kind === 'continue') { daemon.send(JSON.stringify({ kind: 'chunk', turnId: m.turnId, sessionId: m.sessionId, text: `ran:${m.text}` })); daemon.send(JSON.stringify({ kind: 'done', turnId: m.turnId, sessionId: m.sessionId })); } };
  await new Promise((r) => (daemon.onopen = r));
  daemon.send(JSON.stringify({ kind: 'hello', device: 'mac1' }));
  t0 = Date.now();
  while (!got.some((m) => m.kind === 'chunk') && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  assert.ok(got.some((m) => m.kind === 'chunk' && m.text === 'ran:resume this')); // the queued turn actually ran
  assert.equal(db.listQueuedForDevice('mac1').length, 0); // and cleared
  chat.close(); daemon.close();
  await app.close();
});
