import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTranscript } from './parser.js';

const fixture = readFileSync(new URL('./fixtures/basic.jsonl', import.meta.url), 'utf8');

test('tool calls carry what they did — the bash command, the file path', () => {
  const t = '{"type":"assistant","uuid":"a1","sessionId":"s","cwd":"/r","message":{"content":['
    + '{"type":"tool_use","name":"Bash","input":{"command":"git commit -m hi\\nsecond","description":"commit"}},'
    + '{"type":"tool_use","name":"Edit","input":{"file_path":"server/app.js"}},'
    + '{"type":"tool_use","name":"AskUserQuestion","input":{}}]}}\n';
  const m = parseTranscript(t).messages.filter((x) => x.kind === 'tool');
  assert.equal(m[0].content.title, 'Bash: git commit -m hi'); // the actual command, first line
  assert.equal(m[1].content.title, 'Edit: server/app.js');
  assert.equal(m[2].content.title, 'AskUserQuestion'); // no useful input → just the name
});

test('extracts the Claude summary as the session name (last wins)', () => {
  const t = '{"type":"summary","summary":"old"}\n'
    + '{"type":"summary","summary":"Ask Razorpay-LMS for handoff status"}\n'
    + '{"type":"user","uuid":"u1","sessionId":"s1","cwd":"/r","message":{"content":"hi"}}\n';
  const out = parseTranscript(t);
  assert.equal(out.summary, 'Ask Razorpay-LMS for handoff status');
  assert.equal(out.sessionId, 's1');
});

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
  assert.equal(r.messages[2].content.title, 'Bash: npm test'); // name + the command it ran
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
