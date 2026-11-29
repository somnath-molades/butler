import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { buildApp } from './app.js';

const TOKEN = 'test-token';
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const SYNC = JSON.stringify({
  device: 'mac1', ccSessionId: 'cc-9', cwd: '/Users/dev/proj',
  messages: [{ uuid: 'u1', role: 'user', kind: 'text', content: { text: 'hello' }, ts: 't' }],
  rawLines: ['{"type":"user","uuid":"u1"}'],
});

function makeApp(db, { cloudResume = null, linkTurnTimeoutMs = 5000 } = {}) {
  return buildApp({
    db, token: TOKEN,
    workspaceRoot: mkdtempSync(path.join(tmpdir(), 'butler-ws-')),
    projectsDir: mkdtempSync(path.join(tmpdir(), 'butler-proj-')),
    spawnAgent: () => { throw new Error('unused'); },
    cloudResume, linkTurnTimeoutMs,
  });
}

async function connect(port, pathname) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}?token=${TOKEN}`);
  const msgs = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws failed')); setTimeout(() => rej(new Error('ws open timeout')), 3000); });
  return {
    ws, msgs,
    send: (o) => ws.send(JSON.stringify(o)),
    async waitFor(pred, ms = 5000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const m = msgs.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`waitFor timeout; got ${JSON.stringify(msgs)}`);
    },
  };
}

test('laptop path streams chunks but persists nothing server-side (sync is source of truth)', async () => {
  const db = openDb(':memory:');
  let cloudCalls = 0;
  const app = makeApp(db, { cloudResume: async () => { cloudCalls++; return {}; } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const before = db.listMessages(sessionId).length; // the one synced 'hello'

  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'go on' });

  const cont = await daemon.waitFor((m) => m.kind === 'continue');
  assert.equal(cont.ccSessionId, 'cc-9');
  assert.equal(cont.text, 'go on');
  assert.ok(cont.turnId, 'continue carries a turnId');
  daemon.send({ kind: 'chunk', turnId: cont.turnId, sessionId: cont.sessionId, text: 'from laptop' });
  daemon.send({ kind: 'done', turnId: cont.turnId, sessionId: cont.sessionId, newCcSessionId: 'cc-9' });

  await phone.waitFor((m) => m.kind === 'chunk' && m.text === 'from laptop');
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  assert.equal(cloudCalls, 0);
  // C1: the server stored neither the prompt nor the reply — the daemon's own sync does that, with uuids
  assert.equal(db.listMessages(sessionId).length, before);
  daemon.ws.close(); phone.ws.close();
  await app.close();
});

test('stale turnId and non-owner device messages are ignored (I3)', async () => {
  const db = openDb(':memory:');
  let cloudCalls = 0;
  const app = makeApp(db, { cloudResume: async () => { cloudCalls++; return {}; }, linkTurnTimeoutMs: 1500 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const intruder = await connect(port, '/ws/link');
  intruder.send({ kind: 'hello', device: 'evil' });
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'go' });
  const cont = await daemon.waitFor((m) => m.kind === 'continue');
  // a wrong turnId and a message from the wrong device must not complete the turn
  daemon.send({ kind: 'done', turnId: 'stale', sessionId, newCcSessionId: 'cc-9' });
  intruder.send({ kind: 'chunk', turnId: cont.turnId, sessionId, text: 'INJECTED' });
  intruder.send({ kind: 'done', turnId: cont.turnId, sessionId, newCcSessionId: 'cc-9' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!phone.msgs.some((m) => m.kind === 'chunk' && m.text === 'INJECTED'));
  assert.ok(!phone.msgs.some((m) => m.kind === 'status' && m.status === 'idle'));
  // the real device finishes it
  daemon.send({ kind: 'done', turnId: cont.turnId, sessionId, newCcSessionId: 'cc-9' });
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  daemon.ws.close(); intruder.ws.close(); phone.ws.close();
  await app.close();
});

test('daemon fail message surfaces as error', async () => {
  const db = openDb(':memory:');
  const app = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'x' });
  const cont = await daemon.waitFor((m) => m.kind === 'continue');
  daemon.send({ kind: 'fail', turnId: cont.turnId, sessionId: cont.sessionId, error: 'laptop exploded' });
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'error');
  assert.ok(db.listMessages(sessionId).some((m) => m.kind === 'error' && JSON.parse(m.content).text.includes('laptop exploded')));
  daemon.ws.close(); phone.ws.close();
  await app.close();
});

test('silent daemon (lid closed) times out then fails over to the cloud (C2)', async () => {
  const db = openDb(':memory:');
  let cloudCalls = 0;
  const app = makeApp(db, { linkTurnTimeoutMs: 200, cloudResume: async ({ onEvent }) => { cloudCalls++; onEvent({ kind: 'text', text: 'cloud took over' }); return {}; } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'x' });
  await daemon.waitFor((m) => m.kind === 'continue'); // daemon gets it but never answers (asleep)
  await phone.waitFor((m) => m.kind === 'chunk' && m.text === 'cloud took over', 4000);
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  assert.equal(cloudCalls, 1);
  daemon.ws.close(); phone.ws.close();
  await app.close();
});

test('silent daemon with no cloud path falls back to error', async () => {
  const db = openDb(':memory:');
  const app = makeApp(db, { linkTurnTimeoutMs: 200 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'x' });
  await daemon.waitFor((m) => m.kind === 'continue');
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'error', 4000);
  daemon.ws.close(); phone.ws.close();
  await app.close();
});

test('on hello, a device with pending lines receives a downstream message; applied-ack clears it', async () => {
  const db = openDb(':memory:');
  const app = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  db.addPendingLines(sessionId, 'ANCH', ['{"type":"user","uuid":"U2","parentUuid":"ANCH"}']);

  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  const ds = await daemon.waitFor((m) => m.kind === 'downstream');
  assert.equal(ds.ccSessionId, 'cc-9');
  assert.equal(ds.anchorUuid, 'ANCH');
  assert.deepEqual(ds.lines, ['{"type":"user","uuid":"U2","parentUuid":"ANCH"}']);
  daemon.send({ kind: 'downstream-ack', ccSessionId: 'cc-9', applied: true });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(db.getPendingBySessionForDevice('mac1').length, 0);
  daemon.ws.close();
  await app.close();
});

test('a forked ack clears pending and posts a conflict system message', async () => {
  const db = openDb(':memory:');
  const app = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  db.addPendingLines(sessionId, 'ANCH', ['{"uuid":"U2"}']);
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  await daemon.waitFor((m) => m.kind === 'downstream');
  daemon.send({ kind: 'downstream-ack', ccSessionId: 'cc-9', applied: false, reason: 'forked' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(db.getPendingBySessionForDevice('mac1').length, 0);
  assert.ok(db.listMessages(sessionId).some((m) => m.kind === 'error' && /fork|conflict/i.test(JSON.parse(m.content).text)));
  daemon.ws.close();
  await app.close();
});

test('listSessions reports deviceOnline for connected daemons', async () => {
  const db = openDb(':memory:');
  const app = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC });
  let list = (await app.inject({ url: '/api/sessions', headers: AUTH })).json();
  assert.equal(list[0].deviceOnline, false);
  const daemon = await connect(port, '/ws/link');
  daemon.send({ kind: 'hello', device: 'mac1' });
  await new Promise((r) => setTimeout(r, 100));
  list = (await app.inject({ url: '/api/sessions', headers: AUTH })).json();
  assert.equal(list[0].deviceOnline, true);
  daemon.ws.close();
  await app.close();
});

test('disconnected daemon falls back to cloudResume', async () => {
  const db = openDb(':memory:');
  let cloudCalls = 0;
  const app = makeApp(db, { cloudResume: async ({ onEvent }) => { cloudCalls++; onEvent({ kind: 'text', text: 'cloud side' }); return {}; } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/link/sync', headers: AUTH, payload: SYNC })).json();
  const phone = await connect(port, `/ws/${sessionId}`);
  phone.send({ kind: 'prompt', text: 'x' });
  await phone.waitFor((m) => m.kind === 'chunk' && m.text === 'cloud side');
  await phone.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  assert.equal(cloudCalls, 1);
  phone.ws.close();
  await app.close();
});
