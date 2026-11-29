import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// AES-256-GCM envelope: enc:<base64(iv|tag|ciphertext)>
function encrypt(plain, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decrypt(value, key) {
  try {
    const buf = Buffer.from(value.slice(4), 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    return null; // wrong key or corrupt ciphertext
  }
}

export function loadOrCreateMasterKey(path) {
  let key;
  try {
    key = readFileSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // EACCES etc. must not silently overwrite the key
    key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o600 });
    return key;
  }
  if (key.length !== 32) throw new Error(`master key at ${path} is corrupt: ${key.length} bytes, need 32`);
  return key;
}

export function openConfigStore(db, masterKey) {
  db.exec('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT, is_secret INTEGER NOT NULL DEFAULT 0)');
  const readRow = (k) => db.prepare('SELECT value, is_secret FROM config WHERE key=?').get(k);
  const decode = (row) => (row.is_secret ? decrypt(row.value, masterKey) : row.value);

  return {
    get(key) {
      const row = readRow(key);
      return row ? decode(row) : null;
    },
    has(key) {
      return !!readRow(key);
    },
    getAll() {
      const out = {};
      for (const row of db.prepare('SELECT key, value, is_secret FROM config').all()) out[row.key] = decode(row);
      return out;
    },
    set(key, value, { secret = false } = {}) {
      const stored = secret ? encrypt(value, masterKey) : value;
      db.prepare('INSERT INTO config (key, value, is_secret) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, is_secret=excluded.is_secret')
        .run(key, stored, secret ? 1 : 0);
    },
    setMany(entries) {
      const tx = db.transaction((es) => {
        for (const [k, { value, secret = false }] of Object.entries(es)) this.set(k, value, { secret });
      });
      tx(entries);
    },
    delete(key) {
      db.prepare('DELETE FROM config WHERE key=?').run(key);
    },
  };
}
