import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LinkDaemon } from './daemon.js';

const rollout = readFileSync(new URL('./fixtures/codex-rollout.jsonl', import.meta.url), 'utf8');
const SID = '01a22617-1514-7fa1-9fe8-53561332d567';
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const claudeDir = mkdtempSync(path.join(tmpdir(), 'butler-claude-'));
  mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  const codexDir = mkdtempSync(path.join(tmpdir(), 'butler-codex-'));
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ sessionId: 'bs', appended: 1 }) }; };
  const daemon = new LinkDaemon({ serverUrl: 'http://x', token: 't', device: 'mac', claudeDir, codexDir, pollMs: 40, fetchImpl });
  return { codexDir, calls, daemon };
}

test('watches ~/.codex/sessions and syncs a rollout tagged agent=codex', async () => {
  const { codexDir, calls, daemon } = setup();
  daemon.start();
  await settle();
  const dir = path.join(codexDir, 'sessions', '2026', '11', '29');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `rollout-2026-11-29T06-56-16-${SID}.jsonl`), rollout);
  await settle();
  daemon.stop();
  const codex = calls.filter((c) => c.body.agent === 'codex');
  assert.ok(codex.length >= 1, 'synced a codex session');
  const b = codex[0].body;
  assert.equal(b.ccSessionId, SID);
  assert.equal(b.cwd, '/private/tmp/cdxtest');
  assert.ok(b.messages.some((m) => m.role === 'user' && m.content.text === 'print hello'));
});

test('handleContinue drives `codex exec resume` for a codex session', async () => {
  const { daemon } = setup();
  daemon.codexCmd = ['node', new URL('../server/stub-codex.js', import.meta.url).pathname];
  daemon.cwds.set(SID, tmpdir());
  const sent = [];
  await daemon.handleContinue({ turnId: 'T', sessionId: 'b1', agent: 'codex', ccSessionId: SID, text: 'carry on' }, (m) => sent.push(m));
  assert.equal(sent[0].kind, 'chunk');
  assert.equal(sent[0].text, 'codex-did:carry on'); // prompt reached `codex exec resume <id> <text>`
  assert.equal(sent[1].kind, 'done');
});

test('a codex continuation failure is reported', async () => {
  const { daemon } = setup();
  daemon.codexCmd = ['node', new URL('../server/stub-codex.js', import.meta.url).pathname];
  daemon.claudeEnv = { STUB_CODEX_FAIL: '1' };
  daemon.cwds.set(SID, tmpdir());
  const sent = [];
  await daemon.handleContinue({ turnId: 'T', sessionId: 'b1', agent: 'codex', ccSessionId: SID, text: 'x' }, (m) => sent.push(m));
  assert.equal(sent.at(-1).kind, 'fail');
  assert.match(sent.at(-1).error, /codex exited 3/);
});
