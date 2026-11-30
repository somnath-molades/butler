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

test('tool message is keyed by tool_use id; its result tail is captured for the ⎿ line', () => {
  const t = '{"type":"assistant","uuid":"a1","sessionId":"s","cwd":"/r","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}\n'
    + '{"type":"user","uuid":"u1","sessionId":"s","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"noise\\n123 passing\\n0 failing"}]}}\n';
  const out = parseTranscript(t);
  const tool = out.messages.find((m) => m.kind === 'tool');
  assert.equal(tool.uuid, 't1'); // keyed by the tool_use id so its result can find it
  assert.equal(tool.content.status, 'running');
  assert.deepEqual(out.toolResults, [{ id: 't1', result: 'noise\n123 passing\n0 failing', status: 'done' }]);
});

test('a backgrounded tool_use is marked background, and an errored result flags error', () => {
  const t = '{"type":"assistant","uuid":"a","sessionId":"s","cwd":"/r","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"node server.js","run_in_background":true}}]}}\n'
    + '{"type":"user","uuid":"u","sessionId":"s","message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":"boom","is_error":true}]}}\n';
  const out = parseTranscript(t);
  assert.equal(out.messages.find((m) => m.kind === 'tool').content.status, 'background');
  assert.equal(out.toolResults[0].status, 'error');
});

test('extended-thinking becomes a thinking message; blank text is skipped', () => {
  const t = '{"type":"assistant","uuid":"a","sessionId":"s","cwd":"/r","message":{"content":['
    + '{"type":"thinking","thinking":"weigh the edge case"},'
    + '{"type":"text","text":"   "},'
    + '{"type":"text","text":"Here is the answer"}]}}\n';
  const out = parseTranscript(t);
  assert.deepEqual(out.messages.map((m) => [m.kind, m.content.text]), [['thinking', 'weigh the edge case'], ['text', 'Here is the answer']]);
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
      ['t1', 'agent', 'tool'], // tool messages are keyed by the tool_use id now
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
