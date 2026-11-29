import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openConfigStore, loadOrCreateMasterKey } from './config-store.js';

const key = () => randomBytes(32);

test('plain set/get round-trips', () => {
  const s = openConfigStore(new Database(':memory:'), key());
  s.set('public_url', 'https://x');
  assert.equal(s.get('public_url'), 'https://x');
  assert.equal(s.has('public_url'), true);
  assert.equal(s.get('missing'), null);
  assert.equal(s.has('missing'), false);
});

test('secret set then get decrypts', () => {
  const k = key();
  const db = new Database(':memory:');
  const s = openConfigStore(db, k);
  s.set('google_secret', 'super-secret', { secret: true });
  assert.equal(s.get('google_secret'), 'super-secret');
  // stored form is enc:, not the plaintext
  const raw = db.prepare('SELECT value FROM config WHERE key=?').get('google_secret').value;
  assert.ok(raw.startsWith('enc:'));
  assert.ok(!raw.includes('super-secret'));
});

test('a different key reads a secret back as null, never throws', () => {
  const db = new Database(':memory:');
  openConfigStore(db, key()).set('google_secret', 'abc', { secret: true });
  const s2 = openConfigStore(db, key()); // wrong key
  assert.equal(s2.get('google_secret'), null);
});

test('setMany + getAll returns decrypted values', () => {
  const s = openConfigStore(new Database(':memory:'), key());
  s.setMany({ a: { value: '1' }, b: { value: 'sec', secret: true } });
  assert.deepEqual(s.getAll(), { a: '1', b: 'sec' });
});

test('loadOrCreateMasterKey throws a clear error on a wrong-length key file (I2)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'butler-key-'));
  const p = path.join(dir, 'master.key');
  writeFileSync(p, Buffer.alloc(16)); // truncated — not 32 bytes
  assert.throws(() => loadOrCreateMasterKey(p), /32 bytes|master key/i);
});

test('loadOrCreateMasterKey creates a 0600 file then reuses it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'butler-key-'));
  const p = path.join(dir, 'master.key');
  const k1 = loadOrCreateMasterKey(p);
  assert.equal(k1.length, 32);
  assert.ok(existsSync(p));
  const k2 = loadOrCreateMasterKey(p);
  assert.ok(k1.equals(k2));
});
