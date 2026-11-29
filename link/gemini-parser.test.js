import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseGeminiSession } from './gemini-parser.js';

const SID = '9f1c2a3b-4d5e-6f70-8192-a3b4c5d6e7f8';
const fixture = readFileSync(fileURLToPath(new URL('./fixtures/gemini-session.json', import.meta.url)), 'utf8');

test('extracts user turn, model reply (from parts), and tool call; skips injected context', () => {
  const { messages } = parseGeminiSession(fixture, SID);
  assert.ok(!messages.some((m) => m.content.text?.includes('injected env')), 'session_context skipped');
  const user = messages.find((m) => m.role === 'user');
  assert.equal(user.content.text, 'print hello');
  const agent = messages.find((m) => m.role === 'agent' && m.kind === 'text' && m.content.text === 'Done — it prints hello.');
  assert.ok(agent, 'model reply parsed from parts[].text');
  const tool = messages.find((m) => m.kind === 'tool');
  assert.equal(tool.content.title, 'Shell');
});

test('uuids are stable and namespaced to the session (idempotent re-sync)', () => {
  const a = parseGeminiSession(fixture, SID).messages.map((m) => m.uuid);
  const b = parseGeminiSession(fixture, SID).messages.map((m) => m.uuid);
  assert.deepEqual(a, b, 'same parse yields identical uuids');
  assert.ok(a.every((u) => u.startsWith(`gem:${SID}:`)));
});

test('malformed or empty JSON is non-fatal', () => {
  assert.deepEqual(parseGeminiSession('not json', SID), { messages: [] });
  assert.deepEqual(parseGeminiSession('{}', SID), { messages: [] });
});

test('accepts a flat messages array too (no conversation wrapper)', () => {
  const { messages } = parseGeminiSession(JSON.stringify({ messages: [{ type: 'user', content: 'hi' }] }), SID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content.text, 'hi');
});
