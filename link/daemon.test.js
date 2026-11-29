import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LinkDaemon } from './daemon.js';

const fixture = readFileSync(new URL('./fixtures/basic.jsonl', import.meta.url), 'utf8');
const lines = fixture.trimEnd().split('\n');

function setup() {
  const claudeDir = mkdtempSync(path.join(tmpdir(), 'butler-claude-'));
  const proj = path.join(claudeDir, 'projects', '-Users-dev-proj');
  mkdirSync(proj, { recursive: true });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ sessionId: 'bs-1', appended: 1 }) };
  };
  const daemon = new LinkDaemon({ serverUrl: 'http://x', token: 't', device: 'mac-test', claudeDir, pollMs: 40, fetchImpl });
  return { claudeDir, proj, calls, daemon };
}

const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

test('applyDownstream splices cloud lines when the local tail matches the anchor', async () => {
  const { claudeDir, daemon } = setup();
  const proj = path.join(claudeDir, 'projects', '-Users-dev-work');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'cc-5.jsonl');
  writeFileSync(file, '{"type":"user","uuid":"A","parentUuid":null}\n{"type":"assistant","uuid":"ANCHOR","parentUuid":"A"}\n');
  daemon.cwds.set('cc-5', '/Users/dev/work');
  const cloud = ['{"type":"queue-operation","uuid":null}', '{"type":"user","uuid":"U2","parentUuid":"ANCHOR"}', '{"type":"assistant","uuid":"A2","parentUuid":"U2"}'];
  const r = daemon.applyDownstream('cc-5', 'ANCHOR', cloud);
  assert.deepEqual(r, { applied: true });
  const after = readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(after.length, 5);
  assert.match(after[4], /"uuid":"A2"/);
});

test('applyDownstream refuses and leaves the file untouched on a fork', async () => {
  const { claudeDir, daemon } = setup();
  const proj = path.join(claudeDir, 'projects', '-Users-dev-work');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'cc-5.jsonl');
  const original = '{"type":"assistant","uuid":"DIVERGED","parentUuid":"A"}\n';
  writeFileSync(file, original);
  daemon.cwds.set('cc-5', '/Users/dev/work');
  const r = daemon.applyDownstream('cc-5', 'ANCHOR', ['{"type":"user","uuid":"U2","parentUuid":"ANCHOR"}']);
  assert.equal(r.applied, false);
  assert.equal(r.reason, 'forked');
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('applyDownstream locates the transcript by filename without cwds (fresh daemon start)', async () => {
  const { claudeDir, daemon } = setup();
  const proj = path.join(claudeDir, 'projects', '-Users-dev-fresh');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'cc-7.jsonl');
  writeFileSync(file, '{"type":"assistant","uuid":"ANCHOR","parentUuid":"A"}\n');
  // cwds deliberately NOT set — simulates a daemon that just started and hasn't synced yet
  const r = daemon.applyDownstream('cc-7', 'ANCHOR', ['{"type":"user","uuid":"U9","parentUuid":"ANCHOR"}']);
  assert.deepEqual(r, { applied: true });
  assert.match(readFileSync(file, 'utf8'), /"uuid":"U9"/);
});

test('applyDownstream refuses when the local transcript is missing', async () => {
  const { daemon } = setup();
  daemon.cwds.set('cc-missing', '/Users/dev/nowhere');
  const r = daemon.applyDownstream('cc-missing', 'ANCHOR', ['{"uuid":"x"}']);
  assert.equal(r.applied, false);
  assert.match(r.reason, /no local transcript|unknown/);
});

test('applyDownstream dedupes: re-applying the same lines adds no duplicate', async () => {
  const { claudeDir, daemon } = setup();
  const proj = path.join(claudeDir, 'projects', '-Users-dev-work');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'cc-5.jsonl');
  writeFileSync(file, '{"type":"assistant","uuid":"ANCHOR","parentUuid":"A"}\n');
  daemon.cwds.set('cc-5', '/Users/dev/work');
  const cloud = ['{"type":"user","uuid":"U2","parentUuid":"ANCHOR"}', '{"type":"assistant","uuid":"A2","parentUuid":"U2"}'];
  daemon.applyDownstream('cc-5', 'ANCHOR', cloud);
  // second delivery: local tail is now A2, not ANCHOR, so it would fork — but the real guard is uuid dedupe.
  // re-send against the NEW anchor (A2) with overlapping+new lines:
  const r = daemon.applyDownstream('cc-5', 'A2', [...cloud, '{"type":"assistant","uuid":"A3","parentUuid":"A2"}']);
  const uuids = readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => { try { return JSON.parse(l).uuid; } catch { return null; } });
  assert.equal(uuids.filter((u) => u === 'U2').length, 1);
  assert.equal(uuids.filter((u) => u === 'A2').length, 1);
  assert.ok(uuids.includes('A3'));
  assert.equal(r.applied, true);
});

test('scans do not overlap (reentrancy guard)', async () => {
  const { proj, daemon } = setup();
  let active = 0;
  let maxActive = 0;
  const realFetch = daemon.fetch;
  daemon.fetch = async (...a) => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 60)); // slow sync, longer than pollMs
    active--;
    return realFetch(...a);
  };
  daemon.pollMs = 20;
  daemon.start();
  await settle(100);
  const file = path.join(proj, 'cc-1.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  await settle(250); // several poll intervals while a slow sync is in flight
  daemon.stop();
  assert.equal(maxActive, 1, 'only one scan/sync in flight at a time');
});

test('new transcript content syncs parsed messages + raw lines', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  const file = path.join(proj, 'cc-1.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  await settle();
  daemon.stop();
  assert.equal(calls.length, 1);
  const b = calls[0].body;
  assert.equal(b.ccSessionId, 'cc-1');
  assert.equal(b.cwd, '/Users/dev/proj');
  assert.equal(b.device, 'mac-test');
  assert.deepEqual(b.messages.map((m) => m.uuid), ['u1', 'a1:0', 'a1:1']);
  assert.equal(b.rawLines.length, 3);
});

test('appended content sends only new lines; unchanged file sends nothing', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  const file = path.join(proj, 'cc-1.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  await settle();
  appendFileSync(file, lines.slice(3).join('\n') + '\n');
  await settle();
  await settle();
  daemon.stop();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.messages.map((m) => m.uuid), ['a2:0']);
  assert.equal(calls[1].body.rawLines.length, 3);
});

test('large backlog syncs in multiple batches, order kept', async () => {
  const { proj, calls, daemon } = setup();
  daemon.maxBatchBytes = 400; // tiny for test
  daemon.start();
  await settle();
  const file = path.join(proj, 'cc-1.jsonl');
  writeFileSync(file, lines.join('\n') + '\n'); // ~6 lines, each > 60 bytes
  await settle(400);
  daemon.stop();
  assert.ok(calls.length > 1, `expected multiple batches, got ${calls.length}`);
  const uuids = calls.flatMap((c) => c.body.messages.map((m) => m.uuid));
  assert.deepEqual(uuids, ['u1', 'a1:0', 'a1:1', 'a2:0']);
  const raw = calls.flatMap((c) => c.body.rawLines);
  assert.equal(raw.length, 6);
});

test('sync completes without logging an error (post-loop block sees session identity)', async () => {
  const { proj, daemon } = setup();
  const errors = [];
  const realErr = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    daemon.start();
    await settle();
    const file = path.join(proj, 'cc-1.jsonl');
    writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
    await settle();
    daemon.stop();
  } finally {
    console.error = realErr;
  }
  assert.deepEqual(errors, [], `sync logged errors: ${errors.join(' | ')}`);
});

test('handleContinue runs claude in the recorded cwd and reports chunk + done', async () => {
  const { daemon } = setup();
  daemon.claudeCmd = ['node', new URL('../server/stub-claude.js', import.meta.url).pathname];
  daemon.cwds.set('cc-9', tmpdir());
  const sent = [];
  await daemon.handleContinue({ turnId: 'T0', sessionId: 'b1', ccSessionId: 'cc-9', text: 'carry on' }, (m) => sent.push(m));
  assert.deepEqual(sent, [
    { kind: 'chunk', turnId: 'T0', sessionId: 'b1', text: 'stub-answer:carry on' },
    { kind: 'done', turnId: 'T0', sessionId: 'b1', newCcSessionId: 'cc-9' },
  ]);
});

test('handleContinue reports fail on nonzero exit', async () => {
  const { daemon } = setup();
  daemon.claudeCmd = ['node', new URL('../server/stub-claude.js', import.meta.url).pathname];
  daemon.claudeEnv = { STUB_CLAUDE_FAIL: '1' };
  daemon.cwds.set('cc-9', tmpdir());
  const sent = [];
  await daemon.handleContinue({ turnId: 'T', sessionId: 'b1', ccSessionId: 'cc-9', text: 'x' }, (m) => sent.push(m));
  assert.equal(sent.at(-1).kind, 'fail');
  assert.match(sent.at(-1).error, /stub failure/);
});

test('handleContinue echoes turnId and fails when the session cwd is unknown (I4)', async () => {
  const { daemon } = setup();
  daemon.claudeCmd = ['node', new URL('../server/stub-claude.js', import.meta.url).pathname];
  const sent = [];
  // cwd was never learned for this ccSessionId -> must fail, not run claude in $HOME
  await daemon.handleContinue({ turnId: 'T1', sessionId: 'b1', ccSessionId: 'cc-unknown', text: 'x' }, (m) => sent.push(m));
  assert.equal(sent.at(-1).kind, 'fail');
  assert.equal(sent.at(-1).turnId, 'T1');
  assert.match(sent.at(-1).error, /workspace|cwd|unknown/i);
});

test('handleContinue reports fail on empty output (I7)', async () => {
  const { daemon } = setup();
  daemon.claudeCmd = ['node', '-e', 'process.exit(0)'];
  daemon.cwds.set('cc-9', tmpdir());
  const sent = [];
  await daemon.handleContinue({ turnId: 'T2', sessionId: 'b1', ccSessionId: 'cc-9', text: 'x' }, (m) => sent.push(m));
  assert.equal(sent.at(-1).kind, 'fail');
});

test('handleContinue rejects a bad ccSessionId (I1)', async () => {
  const { daemon } = setup();
  const sent = [];
  await daemon.handleContinue({ turnId: 'T3', sessionId: 'b1', ccSessionId: '../../../etc', text: 'x' }, (m) => sent.push(m));
  assert.equal(sent.at(-1).kind, 'fail');
});

test('old file that changes later is backfilled from the start', async () => {
  const { proj, calls, daemon } = setup();
  const file = path.join(proj, 'cc-old.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  const old = (Date.now() - 86400e3) / 1000;
  utimesSync(file, old, old);
  daemon.start();
  await settle();
  assert.equal(calls.length, 0);
  appendFileSync(file, lines.slice(3).join('\n') + '\n');
  await settle(400);
  daemon.stop();
  assert.ok(calls.length >= 1);
  const uuids = calls.flatMap((c) => c.body.messages.map((m) => m.uuid));
  assert.deepEqual(uuids, ['u1', 'a1:0', 'a1:1', 'a2:0']); // full history, not just the tail
});

test('a /rename name from the fleet roster becomes the session title', async () => {
  const { claudeDir, proj, calls, daemon } = setup();
  mkdirSync(path.join(claudeDir, 'daemon'), { recursive: true });
  writeFileSync(path.join(claudeDir, 'daemon', 'roster.json'),
    JSON.stringify({ workers: { aa: { sessionId: 'sess-xyz', dispatch: { seed: { name: 'Project Butler' } } } } }));
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'f.jsonl'), '{"type":"user","uuid":"u1","sessionId":"sess-xyz","cwd":"/r","message":{"content":"hi"}}\n');
  await settle();
  daemon.stop();
  const c = calls.find((x) => x.body.ccSessionId === 'sess-xyz');
  assert.ok(c, 'synced the session');
  assert.equal(c.body.title, 'Project Butler'); // the /rename name, not the first prompt
});

test('a mid-write (unparseable) roster keeps the last good names — no title revert', async () => {
  const { claudeDir, proj, calls, daemon } = setup();
  const rpath = path.join(claudeDir, 'daemon', 'roster.json');
  mkdirSync(path.join(claudeDir, 'daemon'), { recursive: true });
  writeFileSync(rpath, JSON.stringify({ workers: { aa: { sessionId: 'cc-keep', dispatch: { seed: { name: 'Project Butler' } } } } }));
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'cc-keep.jsonl'), '{"type":"user","uuid":"u1","sessionId":"cc-keep","cwd":"/r","message":{"content":"hi"}}\n');
  await settle();
  writeFileSync(rpath, '{ "workers": { brok'); // fleet mid-write: unparseable
  appendFileSync(path.join(proj, 'cc-keep.jsonl'), '{"type":"assistant","uuid":"a1","sessionId":"cc-keep","message":{"content":[{"type":"text","text":"ok"}]}}\n');
  await settle();
  daemon.stop();
  const forKeep = calls.filter((x) => x.body.ccSessionId === 'cc-keep');
  assert.ok(forKeep.length >= 2, 'synced more than once');
  assert.ok(forKeep.every((c) => c.body.title === 'Project Butler'), 'name kept across a corrupt roster read');
});

test('a freshly-synced session is running (recently active); subagent activity detected from tools', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'cc-act.jsonl'),
    '{"type":"user","uuid":"u","sessionId":"cc-act","cwd":"/r","message":{"content":"go"}}\n'
    + '{"type":"assistant","uuid":"a","sessionId":"cc-act","message":{"content":[{"type":"tool_use","id":"t1","name":"Agent","input":{"description":"sub"}}]}}\n');
  await settle();
  daemon.stop();
  const c = calls.find((x) => x.body.ccSessionId === 'cc-act');
  assert.equal(c.body.status, 'running'); // freshly written → actively worked on (blue)
  assert.equal(c.body.activity, 'subagent'); // Agent tool with no result yet → still running
});

test('a subagent clears once its tool_result lands', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  const f = path.join(proj, 'cc-done.jsonl');
  writeFileSync(f, '{"type":"assistant","uuid":"a","sessionId":"cc-done","cwd":"/r","message":{"content":[{"type":"tool_use","id":"t9","name":"Agent","input":{"description":"sub"}}]}}\n');
  await settle();
  appendFileSync(f, '{"type":"user","uuid":"b","sessionId":"cc-done","message":{"content":[{"type":"tool_result","tool_use_id":"t9"}]}}\n');
  await settle();
  daemon.stop();
  const last = calls.filter((x) => x.body.ccSessionId === 'cc-done').pop();
  assert.equal(last.body.activity, null); // result arrived → no longer running
});

test('a long-running shell (browser automation) is flagged as activity', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'cc-br.jsonl'),
    '{"type":"assistant","uuid":"a","sessionId":"cc-br","cwd":"/r","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"npx puppeteer open http://localhost:3000"}}]}}\n');
  await settle();
  daemon.stop();
  assert.equal(calls.find((x) => x.body.ccSessionId === 'cc-br')?.body.activity, 'browser');
});

test('a backgrounded shell stays flagged despite its immediate ack result', async () => {
  const { proj, calls, daemon } = setup();
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'cc-bg.jsonl'),
    '{"type":"assistant","uuid":"a","sessionId":"cc-bg","cwd":"/r","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"node server.js","run_in_background":true}}]}}\n'
    + '{"type":"user","uuid":"b","sessionId":"cc-bg","message":{"content":[{"type":"tool_result","tool_use_id":"b1"}]}}\n');
  await settle();
  daemon.stop();
  const last = calls.filter((x) => x.body.ccSessionId === 'cc-bg').pop();
  assert.equal(last.body.activity, 'shell'); // the background ack result must NOT clear it
});

test('roster name resolves via the filename when a batch has no parsed sessionId', async () => {
  const { claudeDir, proj, calls, daemon } = setup();
  mkdirSync(path.join(claudeDir, 'daemon'), { recursive: true });
  writeFileSync(path.join(claudeDir, 'daemon', 'roster.json'),
    JSON.stringify({ workers: { aa: { sessionId: 'cc-named', dispatch: { seed: { name: 'Project Butler' } } } } }));
  daemon.start();
  await settle();
  // filename IS the session id; this line has no sessionId field (like a tail batch)
  writeFileSync(path.join(proj, 'cc-named.jsonl'), '{"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"working"}]}}\n');
  await settle();
  daemon.stop();
  const c = calls.find((x) => x.body.ccSessionId === 'cc-named');
  assert.ok(c, 'synced');
  assert.equal(c.body.title, 'Project Butler');
});

test('with a backfill window, an existing recent session IS synced on startup', async () => {
  const { claudeDir, proj, calls } = setup();
  const daemon = new LinkDaemon({ serverUrl: 'http://x', token: 't', device: 'mac-test', claudeDir, backfillDays: 2, pollMs: 40, fetchImpl: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ sessionId: 'bs', appended: 1 }) }; } });
  const file = path.join(proj, 'cc-fleet.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  const oneDayAgo = (Date.now() - 86400e3) / 1000; // old, but inside the 2-day window
  utimesSync(file, oneDayAgo, oneDayAgo);
  daemon.start();
  await settle(300);
  daemon.stop();
  assert.ok(calls.length >= 1, 'existing recent session backfilled');
  assert.equal(calls[0].body.ccSessionId, 'cc-1'); // its parsed session id
});

test('persisted offsets: a restart resumes instead of re-reading the whole file', async () => {
  const { claudeDir, proj } = setup();
  const offsetsFile = path.join(claudeDir, 'offsets.json');
  const calls = [];
  const fetchImpl = async (u, o) => { calls.push({ body: JSON.parse(o.body) }); return { ok: true, status: 200, json: async () => ({}) }; };
  const mk = () => new LinkDaemon({ serverUrl: 'http://x', token: 't', device: 'mac', claudeDir, offsetsFile, pollMs: 40, fetchImpl });
  const file = path.join(proj, 'cc-1.jsonl');
  const d1 = mk(); d1.start(); await settle();
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n'); // appears after start → synced live
  await settle(); d1.stop();
  const n1 = calls.length;
  assert.ok(n1 >= 1, 'first run synced the file');
  const d2 = mk(); d2.start(); await settle(); d2.stop();
  assert.equal(calls.length, n1, 'second run resumed from the saved offset — no re-read');
});

test('files already old at startup are not synced', async () => {
  const { proj, calls, daemon } = setup();
  const file = path.join(proj, 'cc-old.jsonl');
  writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  const old = (Date.now() - 86400e3) / 1000;
  utimesSync(file, old, old);
  daemon.start();
  await settle();
  daemon.stop();
  assert.equal(calls.length, 0);
});
