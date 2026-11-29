// Owner login password hashing. scrypt with a per-password salt — slow and salted, so a
// human-chosen password is safe at rest even if the config DB leaks. Shared by the server
// (verify at login) and the butler-secret CLI (set/reset), so both hash the same way.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const hashPassword = (pw) => {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`;
};

export const verifyPassword = (pw, stored) => {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const [, s, h] = stored.split(':');
  const expected = Buffer.from(h, 'hex');
  const actual = scryptSync(pw, Buffer.from(s, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
