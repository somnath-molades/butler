import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shadowSync } from './shadow.js';

function run(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

function setup() {
  const repo = mkdtempSync(path.join(tmpdir(), 'butler-repo-'));
  run(repo, 'init', '-q');
  run(repo, 'config', 'user.email', 't@t');
  run(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'committed\n');
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', 'base');
  const remote = mkdtempSync(path.join(tmpdir(), 'butler-bare-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  return { repo, remote };
}

test('dirty repo: shadow commit carries uncommitted file, working tree untouched', () => {
  const { repo, remote } = setup();
  writeFileSync(path.join(repo, 'wip.txt'), 'uncommitted work\n');
  const statusBefore = run(repo, 'status', '--porcelain');
  const r = shadowSync(repo, remote, 's1');
  assert.equal(r.pushed, true);
  assert.equal(run(repo, 'status', '--porcelain'), statusBefore);
  assert.equal(run(remote, 'show', `${r.commit}:wip.txt`), 'uncommitted work');
  assert.equal(run(remote, 'rev-parse', 'refs/butler/s1'), r.commit);
});

test('no changes since last push: pushed false, same commit', () => {
  const { repo, remote } = setup();
  writeFileSync(path.join(repo, 'wip.txt'), 'x\n');
  const r1 = shadowSync(repo, remote, 's1');
  const r2 = shadowSync(repo, remote, 's1');
  assert.equal(r2.pushed, false);
  assert.equal(r2.commit, r1.commit);
});

test('further change: new commit parented on HEAD', () => {
  const { repo, remote } = setup();
  writeFileSync(path.join(repo, 'wip.txt'), 'one\n');
  const r1 = shadowSync(repo, remote, 's1');
  writeFileSync(path.join(repo, 'wip.txt'), 'two\n');
  const r2 = shadowSync(repo, remote, 's1');
  assert.equal(r2.pushed, true);
  assert.notEqual(r2.commit, r1.commit);
  assert.equal(run(remote, 'rev-parse', `${r2.commit}^`), run(repo, 'rev-parse', 'HEAD'));
  assert.equal(run(remote, 'show', `${r2.commit}:wip.txt`), 'two');
});
