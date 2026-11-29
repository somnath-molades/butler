import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';

test('create/list/get session', () => {
  const db = openDb(':memory:');
  const a = db.createSession({ id: 's1', title: 'First', cwd: '/tmp/w1' });
  assert.equal(a.status, 'idle');
  db.createSession({ id: 's2', title: 'Second', cwd: '/tmp/w2' });
  const list = db.listSessions();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 's2'); // newest first
  assert.equal(db.getSession('s1').title, 'First');
  assert.equal(db.getSession('nope'), undefined);
});

test('messages round-trip in order', () => {
  const db = openDb(':memory:');
  db.createSession({ id: 's1', title: 't', cwd: '/w' });
  db.addMessage({ sessionId: 's1', role: 'user', kind: 'text', content: JSON.stringify({ text: 'hi' }) });
  db.addMessage({ sessionId: 's1', role: 'agent', kind: 'text', content: JSON.stringify({ text: 'hello' }) });
  db.addMessage({ sessionId: 's1', role: 'agent', kind: 'tool', content: JSON.stringify({ title: 'ls' }) });
  const msgs = db.listMessages('s1');
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs.map(m => m.role), ['user', 'agent', 'agent']);
  assert.ok(msgs[0].id < msgs[1].id && msgs[1].id < msgs[2].id);
});

test('link session round-trip: source/cc fields + lookup + setCcSessionId', () => {
  const db = openDb(':memory:');
  const s = db.createSession({ id: 'l1', title: 'linked', cwd: '/w', source: 'link', ccSessionId: 'cc-abc', device: 'mac1' });
  assert.equal(s.source, 'link');
  assert.equal(s.cc_session_id, 'cc-abc');
  assert.equal(s.device, 'mac1');
  assert.equal(db.getSessionByCc('cc-abc').id, 'l1');
  assert.equal(db.getSessionByCc('nope'), undefined);
  db.setCcSessionId('l1', 'cc-def');
  assert.equal(db.getSessionByCc('cc-def').id, 'l1');
  const plain = db.createSession({ id: 'c1', title: 'cloud', cwd: '/w' });
  assert.equal(plain.source, 'cloud');
});

test('addMessage dedupes on uuid per session', () => {
  const db = openDb(':memory:');
  db.createSession({ id: 's1', title: 't', cwd: '/w' });
  const a = db.addMessage({ sessionId: 's1', role: 'user', kind: 'text', content: '{}', uuid: 'u1' });
  const b = db.addMessage({ sessionId: 's1', role: 'user', kind: 'text', content: '{}', uuid: 'u1' });
  assert.equal(a.id, b.id);
  assert.equal(db.listMessages('s1').length, 1);
  db.addMessage({ sessionId: 's1', role: 'user', kind: 'text', content: '{}' });
  db.addMessage({ sessionId: 's1', role: 'user', kind: 'text', content: '{}' });
  assert.equal(db.listMessages('s1').length, 3); // null uuids never dedupe
});

test('migration is idempotent on an existing file', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'butler-db-')), 'x.db');
  const db1 = openDb(file);
  db1.createSession({ id: 's1', title: 't', cwd: '/w' });
  const db2 = openDb(file);
  assert.equal(db2.getSession('s1').source, 'cloud');
});

test('pending-downstream store: add, get-by-device, clear', () => {
  const db = openDb(':memory:');
  db.createSession({ id: 'l1', title: 't', cwd: '/w', source: 'link', ccSessionId: 'cc-1', device: 'mac1' });
  db.createSession({ id: 'l2', title: 't', cwd: '/w', source: 'link', ccSessionId: 'cc-2', device: 'mac2' });
  db.addPendingLines('l1', 'ANCHOR1', ['{"uuid":"a"}', '{"uuid":"b"}']);
  db.addPendingLines('l2', 'ANCHOR2', ['{"uuid":"c"}']);
  const forMac1 = db.getPendingBySessionForDevice('mac1');
  assert.equal(forMac1.length, 1);
  assert.equal(forMac1[0].ccSessionId, 'cc-1');
  assert.equal(forMac1[0].anchorUuid, 'ANCHOR1');
  assert.deepEqual(forMac1[0].lines, ['{"uuid":"a"}', '{"uuid":"b"}']);
  db.clearPendingForSession('l1');
  assert.equal(db.getPendingBySessionForDevice('mac1').length, 0);
  assert.equal(db.getPendingBySessionForDevice('mac2').length, 1); // untouched
});

test('resetActiveStatuses: running/waiting become idle, error stays', () => {
  const db = openDb(':memory:');
  db.createSession({ id: 'a', title: 't', cwd: '/w' });
  db.createSession({ id: 'b', title: 't', cwd: '/w' });
  db.createSession({ id: 'c', title: 't', cwd: '/w' });
  db.setSessionStatus('a', 'running');
  db.setSessionStatus('b', 'waiting');
  db.setSessionStatus('c', 'error');
  db.resetActiveStatuses();
  assert.equal(db.getSession('a').status, 'idle');
  assert.equal(db.getSession('b').status, 'idle');
  assert.equal(db.getSession('c').status, 'error');
});

test('setSessionStatus', () => {
  const db = openDb(':memory:');
  db.createSession({ id: 's1', title: 't', cwd: '/w' });
  db.setSessionStatus('s1', 'running');
  assert.equal(db.getSession('s1').status, 'running');
});
