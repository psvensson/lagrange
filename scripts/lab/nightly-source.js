// Expose only the frozen commit's tracked files. The provisioned mirror may
// contain credentials, ignored files or hooks; none belong in a test sandbox.
import fs from 'node:fs';
import path from 'node:path';
import {spawnGit} from '../checks/git-invocation.js';
import {describeCheckout} from '../test-execution-report.js';

const OPTIONS = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always'];
const EMPTY_GIT = ['init', '--quiet', '--template='];
const CHECKOUT = ['checkout', '--quiet', '--detach'];
const ENV = {HOME: '/nonexistent', PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
const OBJECTS = 'objects';
const STAGE_MODE = 0o755;
const PUBLIC_CHECKOUT_MASK = 0o022;
const SYMLINK = '120000';
const SUBMODULE = '160000';
const INDEX = ['ls-files', '--stage', '-z'];
const RECORD = '\0';
const TAB = '\t';
const PARENT = '..';
const REFUSE_LINK = 'nightly-source-unsafe-link';
const NEWLINE = '\n';
const ALTERNATES = '.git/objects/info/alternates';
const SHA = /^[a-f0-9]{40}$/u;
const REFUSED = 'nightly-source-snapshot-unavailable';
const TEXT = 'utf8';

export function stageNightlySource(source, destination, sha) {
  if (!SHA.test(sha) || !path.isAbsolute(source) || !path.isAbsolute(destination)) {
    throw new Error(REFUSED);
  }
  // Only public, immutable source is exposed to the subordinate sandbox UID.
  // Leave the worker's private evidence and subsequent operations under its original mask.
  const previous = process.umask(PUBLIC_CHECKOUT_MASK);
  try {
    return checkoutTrackedSource(source, destination, sha);
  } finally {
    process.umask(previous);
  }
}

function checkoutTrackedSource(source, destination, sha) {
  fs.mkdirSync(destination, {mode: STAGE_MODE});
  const git = (args) => {
    const result = spawnGit([...OPTIONS, ...args], {cwd: destination, env: ENV, encoding: TEXT});
    if (result.status !== 0) throw new Error(REFUSED);
    return result.stdout;
  };
  git(EMPTY_GIT);
  // The protected mirror exposes only canonical public objects. No original
  // refs, config, hooks or ignored files are mounted. Each fresh repository
  // can read full ancestry without duplicating gigabytes of packs per phase.
  const objects = path.join(source, OBJECTS);
  if (!fs.statSync(objects).isDirectory() || fs.realpathSync(objects) !== objects) {
    throw new Error(REFUSED);
  }
  fs.writeFileSync(path.join(destination, ALTERNATES), objects + NEWLINE);
  git([...CHECKOUT, sha]);
  for (const entry of git(INDEX).split(RECORD)) {
    if (entry.startsWith(SUBMODULE)) throw new Error(REFUSE_LINK);
    if (!entry.startsWith(SYMLINK)) continue;
    const link = path.join(destination, entry.slice(entry.indexOf(TAB) + 1));
    const actual = fs.realpathSync(link);
    const relative = path.relative(destination, actual);
    if (relative === PARENT || relative.startsWith(PARENT + path.sep) ||
        path.isAbsolute(relative)) {
      throw new Error(REFUSE_LINK);
    }
  }
  const frozen = describeCheckout(destination);
  if (!frozen.clean || frozen.head !== sha || frozen.root !== destination) {
    throw new Error(REFUSED);
  }
  return frozen;
}
