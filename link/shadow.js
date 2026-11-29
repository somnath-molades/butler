// Push a shadow commit of cwd's current state (uncommitted changes included)
// to refs/butler/<sessionId> on the remote, without touching the user's
// working tree, index, or HEAD. A temp GIT_INDEX_FILE makes that guarantee.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function shadowSync(cwd, remote, sessionId) {
  const git = (args, env = {}) =>
    execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString()
      .trim();

  const ref = `refs/butler/${sessionId}`;
  const head = git(['rev-parse', 'HEAD']);
  const tmp = mkdtempSync(path.join(tmpdir(), 'butler-idx-'));
  const idx = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  let tree;
  try {
    git(['read-tree', 'HEAD'], idx);
    git(['add', '-A'], idx);
    tree = git(['write-tree'], idx);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  let lastCommit = null;
  try {
    lastCommit = git(['rev-parse', ref]);
    if (git(['rev-parse', `${ref}^{tree}`]) === tree) return { pushed: false, commit: lastCommit };
  } catch {
    // no local shadow ref yet
  }

  const commit = git(['commit-tree', tree, '-p', head, '-m', `butler shadow ${sessionId}`]);
  git(['push', '--force', '--quiet', remote, `${commit}:${ref}`]);
  git(['update-ref', ref, commit]);
  return { pushed: true, commit };
}
