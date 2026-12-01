import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resumeInCloud, agentEnv } from './cc-resume.js';

test('agentEnv: subscription token wins and drops the API key; without it the key stays', () => {
  const withTok = agentEnv({ CLAUDE_CODE_OAUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'k', BUTLER_TOKEN: 'x' });
  assert.equal(withTok.CLAUDE_CODE_OAUTH_TOKEN, 't');
  assert.equal(withTok.ANTHROPIC_API_KEY, undefined); // never silently bill when a subscription token exists
  assert.equal(withTok.BUTLER_TOKEN, undefined); // Butler's own secret never reaches the agent
  const apiOnly = agentEnv({ ANTHROPIC_API_KEY: 'k' });
  assert.equal(apiOnly.ANTHROPIC_API_KEY, 'k'); // operator explicitly chose API billing
});

const STUB = ['node', new URL('./stub-claude.js', import.meta.url).pathname];
const session = () => ({ id: 'b1', cc_session_id: 'cc-9', cwd: mkdtempSync(path.join(tmpdir(), 'butler-cw-')) });

test('happy path: stub output becomes one text event, same id returned', async () => {
  const events = [];
  const r = await resumeInCloud({ session: session(), text: 'do it', claudeCmd: STUB, onEvent: (e) => events.push(e) });
  assert.equal(r.newCcSessionId, 'cc-9');
  assert.deepEqual(events, [{ kind: 'text', text: 'stub-answer:do it' }]);
});

test('captures appended lines and the pre-resume anchor uuid', async () => {
  const { writeFileSync } = await import('node:fs');
  const tp = path.join(mkdtempSync(path.join(tmpdir(), 'butler-tx-')), 'cc-9.jsonl');
  // pre-existing transcript ending in a line with a real uuid
  writeFileSync(tp, '{"type":"user","uuid":"A","parentUuid":null}\n{"type":"assistant","uuid":"ANCHOR","parentUuid":"A"}\n');
  const events = [];
  const r = await resumeInCloud({
    session: session(), text: 'go', claudeCmd: STUB,
    env: { STUB_CLAUDE_JSONL: tp, STUB_CLAUDE_PARENT: 'ANCHOR', STUB_CLAUDE_UUID: 'NEW1' },
    transcriptPath: tp, onEvent: (e) => events.push(e),
  });
  assert.equal(r.anchorUuid, 'ANCHOR');
  assert.equal(r.appendedLines.length, 1);
  assert.match(r.appendedLines[0], /"uuid":"NEW1"/);
});

test('capture returns [] when the transcript was rewritten shorter (not a pure append)', async () => {
  const { writeFileSync } = await import('node:fs');
  const tp = path.join(mkdtempSync(path.join(tmpdir(), 'butler-tx-')), 'cc-9.jsonl');
  writeFileSync(tp, '{"type":"assistant","uuid":"ANCHOR","parentUuid":"A"}\n'.repeat(5)); // long pre-file
  const r = await resumeInCloud({
    session: session(), text: 'go', claudeCmd: STUB,
    env: { STUB_CLAUDE_REWRITE: tp }, // stub shrinks the file
    transcriptPath: tp, onEvent() {},
  });
  assert.deepEqual(r.appendedLines, []);
  assert.equal(r.anchorUuid, null);
});

test('capture returns [] and null anchor when transcriptPath is omitted', async () => {
  const r = await resumeInCloud({ session: session(), text: 'go', claudeCmd: STUB, onEvent() {} });
  assert.deepEqual(r.appendedLines, []);
  assert.equal(r.anchorUuid, null);
});

test('shadow ref is materialized into the workspace before resume', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, existsSync, readFileSync } = await import('node:fs');
  const { shadowSync } = await import('../link/shadow.js');
  const repo = mkdtempSync(path.join(tmpdir(), 'butler-src-'));
  const run = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  run(repo, 'init', '-q');
  run(repo, 'config', 'user.email', 't@t');
  run(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'code.txt'), 'v1\n');
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', 'base');
  writeFileSync(path.join(repo, 'wip.txt'), 'uncommitted\n');
  const bare = mkdtempSync(path.join(tmpdir(), 'butler-bare-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  shadowSync(repo, bare, 'cc-9');

  const s = session();
  const events = [];
  await resumeInCloud({ session: s, text: 'go', claudeCmd: STUB, shadowRepo: bare, onEvent: (e) => events.push(e) });
  assert.ok(existsSync(path.join(s.cwd, 'wip.txt')));
  assert.equal(readFileSync(path.join(s.cwd, 'wip.txt'), 'utf8'), 'uncommitted\n');
  assert.equal(events.length, 1);
});

test('unchanged shadow ref is not re-extracted over the workspace (C3)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, readFileSync } = await import('node:fs');
  const { shadowSync } = await import('../link/shadow.js');
  const repo = mkdtempSync(path.join(tmpdir(), 'butler-src-'));
  const run = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  run(repo, 'init', '-q'); run(repo, 'config', 'user.email', 't@t'); run(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'code.txt'), 'original\n');
  run(repo, 'add', '-A'); run(repo, 'commit', '-qm', 'base');
  const bare = mkdtempSync(path.join(tmpdir(), 'butler-bare-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  shadowSync(repo, bare, 'cc-9');

  const s = session();
  // first cloud turn materializes, then "edits" the workspace file
  await resumeInCloud({ session: s, text: 'go', claudeCmd: STUB, shadowRepo: bare, onEvent() {} });
  writeFileSync(path.join(s.cwd, 'code.txt'), 'cloud-edit\n');
  // second turn with the SAME ref must NOT revert the cloud edit
  await resumeInCloud({ session: s, text: 'again', claudeCmd: STUB, shadowRepo: bare, onEvent() {} });
  assert.equal(readFileSync(path.join(s.cwd, 'code.txt'), 'utf8'), 'cloud-edit\n');
});

test('resume passes --permission-mode acceptEdits so edits apply unattended', async () => {
  const events = [];
  await resumeInCloud({ session: session(), text: 'x', claudeCmd: STUB, env: { STUB_CLAUDE_ECHO_ARGS: '1' }, onEvent: (e) => events.push(e) });
  const argv = JSON.parse(events[0].text);
  const i = argv.indexOf('--permission-mode');
  assert.ok(i >= 0, 'has --permission-mode');
  assert.equal(argv[i + 1], 'acceptEdits');
});

test('empty output with exit 0 is treated as an error (I7)', async () => {
  await assert.rejects(
    resumeInCloud({ session: session(), text: 'x', claudeCmd: STUB, env: { STUB_CLAUDE_EMPTY: '1' }, onEvent() {} }),
    /no output|empty/i,
  );
});

test('nonzero exit rejects with stderr in message', async () => {
  await assert.rejects(
    resumeInCloud({ session: session(), text: 'x', claudeCmd: STUB, env: { STUB_CLAUDE_FAIL: '1' }, onEvent() {} }),
    /stub failure/,
  );
});

test('BUTLER_ secrets are scrubbed from the agent child env (I2)', async () => {
  process.env.BUTLER_TOKEN = 'secret-token';
  process.env.BUTLER_URL = 'https://butler.example.com';
  const events = [];
  try {
    await resumeInCloud({ session: session(), text: 'x', claudeCmd: STUB, env: { STUB_CLAUDE_PRINT_ENV: '1' }, onEvent: (e) => events.push(e) });
  } finally {
    delete process.env.BUTLER_TOKEN;
    delete process.env.BUTLER_URL;
  }
  const printed = JSON.parse(events[0].text);
  assert.equal(printed.t, null);
  assert.equal(printed.u, null);
});
