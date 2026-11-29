#!/usr/bin/env node
// Set or reset the Butler login password, from the server.
//   node deploy/butler-secret.mjs set <password>   — set/change the password (min 8 chars)
//   node deploy/butler-secret.mjs reset            — forget it; next boot prints a new setup code
// In Docker: docker compose exec butler node deploy/butler-secret.mjs set <password>
import Database from 'better-sqlite3';
import { openConfigStore, loadOrCreateMasterKey } from '../server/config-store.js';
import { hashPassword } from '../server/password.js';

const dataDir = process.env.BUTLER_DATA ?? '/srv/butler/data';
const store = openConfigStore(new Database(`${dataDir}/butler.db`), loadOrCreateMasterKey(`${dataDir}/master.key`));

const [cmd, pw] = process.argv.slice(2);
if (cmd === 'set' && pw && pw.length >= 8) {
  store.set('access_secret_hash', hashPassword(pw));
  console.log('Butler password updated.');
} else if (cmd === 'reset') {
  store.delete('access_secret_hash');
  console.log('Password cleared. Restart Butler — it will print a new setup code so you can set a new one.');
} else {
  console.error('usage:\n  butler-secret set <password>   (min 8 chars)\n  butler-secret reset');
  process.exit(1);
}
