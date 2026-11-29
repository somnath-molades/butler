import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LinkDaemon } from './daemon.js';

const sessionJson = readFileSync(new URL('./fixtures/gemini-session.json', import.meta.url), 'utf8');
const SID = '9f1c2a3b-4d5e-6f70-8192-a3b4c5d6e7f8';
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const claudeDir = mkdtempSync(path.join(tmpdir(), 'butler-claude-'));
  mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  const geminiDir = mkdtempSync(path.join(tmpdir(), 'butler-gemini-'));
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ sessionId: 'bs', appended: 1 }) }; };
  const daemon = new LinkDaemon({ serverUrl: 'http://x', token: 't', device: 'mac', claudeDir, geminiDir, pollMs: 40, fetchImpl });
  return { geminiDir, calls, daemon };
}

test('watches ~/.gemini/tmp/<project>/chats and syncs tagged agent=gemini, with cwd from .project_root', async () => {
  const { geminiDir, calls, daemon } = setup();
  const proj = path.join(geminiDir, 'tmp', 'myproj');
  mkdirSync(path.join(proj, 'chats'), { recursive: true });
  writeFileSync(path.join(proj, '.project_root'), '/Users/dev/myrepo\n');
  daemon.start();
  await settle();
  writeFileSync(path.join(proj, 'chats', `${SID}.json`), sessionJson);
  await settle();
  daemon.stop();
  const gem = calls.filter((c) => c.body.agent === 'gemini');
  assert.ok(gem.length >= 1, 'synced a gemini session');
  const b = gem[0].body;
  assert.equal(b.ccSessionId, SID);
  assert.equal(b.cwd, '/Users/dev/myrepo');
  assert.ok(b.messages.some((m) => m.role === 'user' && m.content.text === 'print hello'));
  assert.ok(b.messages.some((m) => m.kind === 'tool' && m.content.title === 'Shell'));
});

test('unchanged gemini file is not re-synced', async () => {
  const { geminiDir, calls, daemon } = setup();
  const proj = path.join(geminiDir, 'tmp', 'myproj');
  mkdirSync(path.join(proj, 'chats'), { recursive: true });
  writeFileSync(path.join(proj, '.project_root'), '/Users/dev/myrepo\n');
  writeFileSync(path.join(proj, 'chats', `${SID}.json`), sessionJson);
  daemon.start();
  await settle();
  await settle(); // a second poll over the unchanged file
  daemon.stop();
  assert.equal(calls.filter((c) => c.body.agent === 'gemini').length, 1, 'synced once, not every poll');
});

test('handleContinue drives `gemini --session-file <path> -p <text>` for a gemini session', async () => {
  const { daemon } = setup();
  daemon.geminiCmd = ['node', new URL('../server/stub-gemini.js', import.meta.url).pathname];
  daemon.cwds.set(SID, tmpdir());
  daemon.geminiFiles.set(SID, '/tmp/fake/chats/sess.json');
  const sent = [];
  await daemon.handleContinue({ turnId: 'T', sessionId: 'b1', agent: 'gemini', ccSessionId: SID, text: 'carry on' }, (m) => sent.push(m));
  assert.equal(sent[0].kind, 'chunk');
  assert.equal(sent[0].text, 'gemini-did:carry on');
  assert.equal(sent[1].kind, 'done');
});
