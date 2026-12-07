import fs from 'node:fs';
import path from 'node:path';

import {execGit} from '../../scripts/checks/git-invocation.js';

const UTF8 = 'utf8';

export function createPublishHeadRepoFixture({parent, hookBody = 'cat >/dev/null\nexit 0'}) {
  const runGit = (cwd, args) => execGit(args, {cwd, encoding: UTF8}).trim();
  const root = path.join(parent, 'repo');
  const remote = path.join(parent, 'remote.git');
  fs.mkdirSync(root);
  runGit(parent, ['init', '--bare', remote]);
  runGit(remote, ['config', 'user.email', 'publish@example.com']);
  runGit(remote, ['config', 'user.name', 'Publish Test']);
  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'publish@example.com']);
  runGit(root, ['config', 'user.name', 'Publish Test']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  runGit(root, ['config', 'core.hooksPath', '.githooks']);
  fs.mkdirSync(path.join(root, '.githooks'));
  const hook = path.join(root, '.githooks', 'pre-push');
  fs.writeFileSync(hook, `#!/bin/sh\n${hookBody}\n`);
  fs.chmodSync(hook, 0o755);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', 'initial']);
  runGit(root, ['remote', 'add', 'origin', remote]);
  runGit(root, ['push', '-u', 'origin', 'main']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'two\n');
  runGit(root, ['commit', '-am', 'publish exact head']);
  // The gitignored dataset tree the gate links; its absence is a fail-fast.
  fs.mkdirSync(path.join(root, 'data'));
  return {parent, root, remote};
}
