import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTranscript } from './parser.js';

const fixture = readFileSync(new URL('./fixtures/basic.jsonl', import.meta.url), 'utf8');

test('parses user text, assistant text, and tool_use; skips sidechain and tool_result', () => {
  const r = parseTranscript(fixture);
  assert.equal(r.sessionId, 'cc-1');
  assert.equal(r.cwd, '/Users/dev/proj');
  assert.deepEqual(
    r.messages.map((m) => [m.uuid, m.role, m.kind]),
    [
      ['u1', 'user', 'text'],
      ['a1:0', 'agent', 'text'],
      ['a1:1', 'agent', 'tool'],
      ['a2:0', 'agent', 'text'],
    ],
  );
  assert.equal(r.messages[0].content.text, 'Fix the failing tests');
  assert.equal(r.messages[2].content.title, 'Bash');
  assert.equal(r.messages[3].content.text, 'All green.');
});

test('torn final line is ignored, not fatal', () => {
  const torn = fixture.trimEnd() + '\n{"type":"assistant","uuid":"a3","isSide';
  const r = parseTranscript(torn);
  assert.equal(r.messages.length, 4);
});

test('empty input parses to empty', () => {
  const r = parseTranscript('');
  assert.equal(r.sessionId, undefined);
  assert.deepEqual(r.messages, []);
});
