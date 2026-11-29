import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentProcess } from './agent.js';

const STUB = ['node', 'server/stub-agent.js'];

test('prompt streams chunks then end_turn', async () => {
  const events = [];
  const a = new AgentProcess({ cwd: process.cwd(), command: STUB, onEvent: (e) => events.push(e) });
  await a.start();
  const stop = await a.prompt('hello');
  assert.equal(stop, 'end_turn');
  assert.deepEqual(events.map((e) => e.text), ['part one', 'part two']);
  a.kill();
});

test('crash mid-prompt rejects and onExit fires', async () => {
  let exited = false;
  const a = new AgentProcess({ cwd: process.cwd(), command: STUB, onExit: () => { exited = true; } });
  await a.start();
  await assert.rejects(a.prompt('CRASH'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(exited, true);
});

test('permission request round-trips', async () => {
  const events = [];
  const a = new AgentProcess({
    cwd: process.cwd(),
    command: STUB,
    onEvent: (e) => events.push(e),
    onPermission: async () => 'allow',
  });
  await a.start();
  await a.prompt('ASK please');
  assert.ok(events.some((e) => e.kind === 'text' && e.text.includes('picked:allow')));
  a.kill();
});

test('nonexistent command rejects start, does not crash process', async () => {
  let exited = false;
  const a = new AgentProcess({ cwd: process.cwd(), command: ['definitely-not-a-real-cmd-xyz'], onExit: () => { exited = true; } });
  await assert.rejects(a.start());
  assert.equal(exited, true);
});

test('busy flag', async () => {
  const a = new AgentProcess({ cwd: process.cwd(), command: STUB, onEvent() {} });
  await a.start();
  assert.equal(a.busy, false);
  const p = a.prompt('hello');
  assert.equal(a.busy, true);
  await p;
  assert.equal(a.busy, false);
  a.kill();
});
