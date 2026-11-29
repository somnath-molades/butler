import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { buildApp } from './app.js';

const TOKEN = 'test-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };

function fakeAgentFactory(script) {
  const spawned = [];
  const spawnAgent = (handlers) => {
    const agent = {
      ...handlers,
      busy: false,
      async start() {},
      async prompt(text) {
        agent.busy = true;
        try {
          return await script(text, agent);
        } finally {
          agent.busy = false;
        }
      },
      kill() {},
    };
    spawned.push(agent);
    return agent;
  };
  return { spawnAgent, spawned };
}

const echoScript = async (text, agent) => {
  agent.onEvent({ kind: 'text', text: `echo:${text}` });
  return 'end_turn';
};

function makeApp(db, script = echoScript) {
  const { spawnAgent, spawned } = fakeAgentFactory(script);
  const app = buildApp({ db, spawnAgent, token: TOKEN, workspaceRoot: mkdtempSync(path.join(tmpdir(), 'butler-')) });
  return { app, spawned };
}

async function wsConnect(port, sid) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${sid}?token=${TOKEN}`);
  const msgs = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws failed')); });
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

test('401 without token; 200 with', async () => {
  const { app } = makeApp(openDb(':memory:'));
  assert.equal((await app.inject({ url: '/api/sessions' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/sessions', headers: AUTH })).statusCode, 200);
  assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200);
  await app.close();
});

test('create session then list; workspace dir exists', async () => {
  const { app } = makeApp(openDb(':memory:'));
  const res = await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T1' } });
  assert.equal(res.statusCode, 200);
  const s = res.json();
  assert.equal(s.title, 'T1');
  assert.ok(existsSync(s.cwd));
  const list = (await app.inject({ url: '/api/sessions', headers: AUTH })).json();
  assert.equal(list.length, 1);
  await app.close();
});

test('ws replay then live prompt round-trip persists messages in order', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  const port = (await app.listen({ port: 0, host: '127.0.0.1' }), app.server.address().port);
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  db.addMessage({ sessionId: s.id, role: 'system', kind: 'text', content: JSON.stringify({ text: 'old' }) });

  const c = await wsConnect(port, s.id);
  const replay = await c.waitFor((m) => m.kind === 'replay');
  assert.equal(replay.messages.length, 1);

  c.send({ kind: 'prompt', text: 'hi' });
  await c.waitFor((m) => m.kind === 'chunk' && m.text === 'echo:hi');
  await c.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  const msgs = db.listMessages(s.id);
  const roles = msgs.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'agent']);
  assert.equal(JSON.parse(msgs[2].content).text, 'echo:hi');
  c.ws.close();
  await app.close();
});

test('busy: second prompt while running gets error event', async () => {
  const db = openDb(':memory:');
  let release;
  const gate = new Promise((r) => { release = r; });
  const { app } = makeApp(db, async (text, agent) => {
    agent.onEvent({ kind: 'text', text: 'working' });
    await gate;
    return 'end_turn';
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c = await wsConnect(port, s.id);
  c.send({ kind: 'prompt', text: 'one' });
  await c.waitFor((m) => m.kind === 'chunk');
  c.send({ kind: 'prompt', text: 'two' });
  await c.waitFor((m) => m.kind === 'error' && m.error === 'busy');
  release();
  await c.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  c.ws.close();
  await app.close();
});

test('agent exit mid-prompt → status error + system message', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db, async (text, agent) => {
    agent.onExit(1);
    throw new Error('process exited');
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c = await wsConnect(port, s.id);
  c.send({ kind: 'prompt', text: 'boom' });
  await c.waitFor((m) => m.kind === 'status' && m.status === 'error');
  const errs = db.listMessages(s.id).filter((m) => m.role === 'system' && m.kind === 'error');
  assert.equal(errs.length, 1);
  c.ws.close();
  await app.close();
});

test('prompt after restart (new app, same db) spawns new agent', async () => {
  const db = openDb(':memory:');
  const first = makeApp(db);
  await first.app.listen({ port: 0, host: '127.0.0.1' });
  const s = (await first.app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c1 = await wsConnect(first.app.server.address().port, s.id);
  c1.send({ kind: 'prompt', text: 'a' });
  await c1.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  assert.equal(first.spawned.length, 1);
  c1.ws.close();
  await first.app.close();

  const second = makeApp(db);
  await second.app.listen({ port: 0, host: '127.0.0.1' });
  const c2 = await wsConnect(second.app.server.address().port, s.id);
  const replay = await c2.waitFor((m) => m.kind === 'replay');
  assert.equal(replay.messages.length, 2); // user + agent from before restart
  c2.send({ kind: 'prompt', text: 'b' });
  await c2.waitFor((m) => m.kind === 'chunk' && m.text === 'echo:b');
  assert.equal(second.spawned.length, 1);
  c2.ws.close();
  await second.app.close();
});

test('ws with wrong token is closed without replay', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${s.id}?token=wrong`);
  const msgs = [];
  ws.onmessage = (e) => msgs.push(e.data);
  await new Promise((r) => { ws.onclose = r; ws.onerror = () => {}; });
  assert.equal(msgs.length, 0);
  await app.close();
});

test('permission reply after agent error does not flip status to running', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db, async (text, agent) => {
    const p = agent.onPermission({ toolCall: { title: 'x' }, options: [{ optionId: 'allow', name: 'Allow' }] });
    agent.onExit(1);
    throw new Error('process exited');
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c = await wsConnect(port, s.id);
  c.send({ kind: 'prompt', text: 'go' });
  const card = await c.waitFor((m) => m.kind === 'message' && m.message.kind === 'permission');
  await c.waitFor((m) => m.kind === 'status' && m.status === 'error');
  const { requestId } = JSON.parse(card.message.content);
  c.send({ kind: 'permission', requestId, optionId: 'allow' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(db.getSession(s.id).status, 'error');
  c.ws.close();
  await app.close();
});

test('idle agent is reaped and next prompt respawns', async () => {
  const db = openDb(':memory:');
  const { spawnAgent, spawned } = (function () {
    const spawned = [];
    return {
      spawned,
      spawnAgent: (handlers) => {
        const agent = {
          ...handlers, busy: false, killed: false,
          async start() {},
          async prompt(text) { agent.onEvent({ kind: 'text', text: 'ok' }); return 'end_turn'; },
          kill() { agent.killed = true; },
        };
        spawned.push(agent);
        return agent;
      },
    };
  })();
  const app = buildApp({ db, spawnAgent, token: TOKEN, workspaceRoot: mkdtempSync(path.join(tmpdir(), 'butler-')), idleMs: 100 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c = await wsConnect(port, s.id);
  c.send({ kind: 'prompt', text: 'a' });
  await c.waitFor((m) => m.kind === 'status' && m.status === 'idle');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(spawned[0].killed, true);
  c.send({ kind: 'prompt', text: 'b' });
  await c.waitFor((m) => m.kind === 'chunk' && m.text === 'ok' && spawned.length === 2);
  assert.equal(spawned.length, 2);
  c.ws.close();
  await app.close();
});

test('permission flow: card persisted, reply resolves it', async () => {
  const db = openDb(':memory:');
  const { app } = makeApp(db, async (text, agent) => {
    const optionId = await agent.onPermission({ toolCall: { title: 'rm -rf' }, options: [{ optionId: 'allow', name: 'Allow' }] });
    agent.onEvent({ kind: 'text', text: `got:${optionId}` });
    return 'end_turn';
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: AUTH, payload: { title: 'T' } })).json();
  const c = await wsConnect(port, s.id);
  c.send({ kind: 'prompt', text: 'dangerous' });
  const card = await c.waitFor((m) => m.kind === 'message' && m.message.kind === 'permission');
  await c.waitFor((m) => m.kind === 'status' && m.status === 'waiting');
  const { requestId } = JSON.parse(card.message.content);
  c.send({ kind: 'permission', requestId, optionId: 'allow' });
  await c.waitFor((m) => m.kind === 'chunk' && m.text === 'got:allow');
  c.ws.close();
  await app.close();
});
