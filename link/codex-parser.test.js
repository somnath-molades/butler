import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCodexRollout } from './codex-parser.js';

const fixture = readFileSync(fileURLToPath(new URL('./fixtures/codex-rollout.jsonl', import.meta.url)), 'utf8');

test('pulls session id and cwd from session_meta', () => {
  const r = parseCodexRollout(fixture);
  assert.equal(r.sessionId, '01a22617-1514-7fa1-9fe8-53561332d567');
  assert.equal(r.cwd, '/private/tmp/cdxtest');
});

test('extracts the real user turn, agent reply, and tool call — and skips system noise', () => {
  const { messages } = parseCodexRollout(fixture);
  // the big developer/system prompt (response_item) must NOT appear
  assert.ok(!messages.some((m) => m.content.text?.includes('big system prompt')));
  const user = messages.find((m) => m.role === 'user');
  assert.equal(user.content.text, 'print hello'); // the real captured turn
  assert.equal(user.kind, 'text');
  const agent = messages.find((m) => m.role === 'agent' && m.kind === 'text');
  assert.equal(agent.content.text, 'Done — it prints hello.');
  const tool = messages.find((m) => m.kind === 'tool');
  assert.equal(tool.content.title, 'echo hello');
});

test('each message carries a stable uuid and a timestamp', () => {
  const { messages } = parseCodexRollout(fixture);
  for (const m of messages) {
    assert.ok(m.uuid, 'has uuid');
    assert.equal(typeof m.ts, 'number');
  }
});

test('malformed lines are skipped, not fatal', () => {
  const r = parseCodexRollout('not json\n{"type":"session_meta","payload":{"session_id":"s","cwd":"/x"}}\n{bad');
  assert.equal(r.sessionId, 's');
  assert.equal(r.messages.length, 0);
});
