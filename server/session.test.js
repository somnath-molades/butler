import test from 'node:test';
import assert from 'node:assert/strict';
import { signSession, verifySession } from './session.js';

const SECRET = 'test-secret';
const MAX = 30 * 24 * 60 * 60 * 1000;

test('round-trip returns the email', () => {
  const v = signSession('a@molades.com', SECRET);
  assert.equal(verifySession(v, SECRET, MAX).email, 'a@molades.com');
});

test('a flipped character fails verification', () => {
  const v = signSession('a@molades.com', SECRET);
  const bad = v.slice(0, -1) + (v.at(-1) === 'A' ? 'B' : 'A');
  assert.equal(verifySession(bad, SECRET, MAX), null);
});

test('an expired cookie fails', () => {
  const past = Date.now() - MAX - 1000;
  const v = signSession('a@molades.com', SECRET, past);
  assert.equal(verifySession(v, SECRET, MAX), null);
});

test('a cookie signed with a different secret fails', () => {
  const v = signSession('a@molades.com', 'other-secret');
  assert.equal(verifySession(v, SECRET, MAX), null);
});

test('malformed value fails', () => {
  assert.equal(verifySession('garbage', SECRET, MAX), null);
  assert.equal(verifySession('', SECRET, MAX), null);
});
