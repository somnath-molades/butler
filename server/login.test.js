import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { openDb } from './db.js';
import { buildApp } from './app.js';
import { openConfigStore } from './config-store.js';
import { makeConfig } from './app-config.js';
import { hashPassword } from './password.js';

const TOKEN = 'machine-token';
const SETUP = 'setup-code-123';
const ws = () => mkdtempSync(path.join(tmpdir(), 'butler-ws-'));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const JSON_H = { 'content-type': 'application/json' };

function makeApp({ password = null } = {}) {
  const store = openConfigStore(new Database(':memory:'), Buffer.alloc(32, 1));
  if (password) store.set('access_secret_hash', hashPassword(password));
  else store.set('setup_token_hash', sha256(SETUP)); // first-run: setup armed
  const config = makeConfig(store);
  const app = buildApp({ db: openDb(':memory:'), token: TOKEN, sessionSecret: 'sek', workspaceRoot: ws(), spawnAgent: () => {}, config });
  return { app, store, config };
}
const cookies = (res) => { const sc = res.headers['set-cookie']; const arr = Array.isArray(sc) ? sc : sc ? [sc] : []; return arr.map((c) => c.split(';')[0]); };
const hasSession = (res) => cookies(res).some((c) => c.startsWith('butler_session='));

test('no password: a browser opening / is sent to /setup', async () => {
  const { app } = makeApp({ password: null });
  const res = await app.inject({ url: '/', headers: { accept: 'text/html' } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/setup');
  await app.close();
});

test('no password: an API call is 401, not served', async () => {
  const { app } = makeApp({ password: null });
  assert.equal((await app.inject({ url: '/api/sessions', headers: { accept: 'application/json' } })).statusCode, 401);
  await app.close();
});

test('setup: right token sets the password, logs in, consumes the token', async () => {
  const { app, config } = makeApp({ password: null });
  const res = await app.inject({ method: 'POST', url: '/api/setup/password', headers: JSON_H, payload: JSON.stringify({ token: SETUP, password: 'hunter2hunter' }) });
  assert.equal(res.statusCode, 200);
  assert.ok(hasSession(res), 'logged in immediately');
  assert.ok(config.get('access_secret_hash')?.startsWith('scrypt:'));
  assert.equal(config.get('setup_token_hash'), null, 'setup token consumed');
  await app.close();
});

test('setup: wrong token is refused and stores nothing', async () => {
  const { app, config } = makeApp({ password: null });
  const res = await app.inject({ method: 'POST', url: '/api/setup/password', headers: JSON_H, payload: JSON.stringify({ token: 'nope', password: 'hunter2hunter' }) });
  assert.equal(res.statusCode, 403);
  assert.equal(config.get('access_secret_hash'), null);
  await app.close();
});

test('setup: a short password is refused', async () => {
  const { app } = makeApp({ password: null });
  const res = await app.inject({ method: 'POST', url: '/api/setup/password', headers: JSON_H, payload: JSON.stringify({ token: SETUP, password: 'short' }) });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('setup: refused once a password already exists (no takeover)', async () => {
  const { app } = makeApp({ password: 'existingpass' });
  const res = await app.inject({ method: 'POST', url: '/api/setup/password', headers: JSON_H, payload: JSON.stringify({ token: SETUP, password: 'hunter2hunter' }) });
  assert.equal(res.statusCode, 409);
  await app.close();
});

test('login: right password issues a session; wrong password is 401', async () => {
  const { app } = makeApp({ password: 'correct horse battery' });
  const ok = await app.inject({ method: 'POST', url: '/auth/token', headers: JSON_H, payload: JSON.stringify({ secret: 'correct horse battery' }) });
  assert.equal(ok.statusCode, 200);
  assert.ok(hasSession(ok));
  const bad = await app.inject({ method: 'POST', url: '/auth/token', headers: JSON_H, payload: JSON.stringify({ secret: 'wrong' }) });
  assert.equal(bad.statusCode, 401);
  await app.close();
});

test('a valid session cookie is accepted by the guard', async () => {
  const { app } = makeApp({ password: 'correct horse battery' });
  const login = await app.inject({ method: 'POST', url: '/auth/token', headers: JSON_H, payload: JSON.stringify({ secret: 'correct horse battery' }) });
  const jar = Object.fromEntries(cookies(login).map((c) => c.split('=')));
  const res = await app.inject({ url: '/api/sessions', cookies: jar });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test('password set, no session: browser / goes to /login', async () => {
  const { app } = makeApp({ password: 'correct horse battery' });
  const res = await app.inject({ url: '/', headers: { accept: 'text/html' } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login');
  await app.close();
});

test('daemon bearer token works regardless of setup state', async () => {
  const { app } = makeApp({ password: null });
  const res = await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test('/api/config reports setup state and leaks no secret', async () => {
  const { app } = makeApp({ password: 'correct horse battery' });
  const b = (await app.inject({ url: '/api/config' })).json();
  assert.equal(b.needsSetup, false);
  assert.ok(!JSON.stringify(b).includes('scrypt'));
  await app.close();
});
