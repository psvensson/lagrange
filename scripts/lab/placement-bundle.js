// Git bundle creation for remote lab shards with per-bundle unique temporary
// refs that are always deleted immediately in `finally` (preventing cross-
// worktree .lock collisions and permanent ref leaks in shared .git/refs).

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {PLACEMENT_TEXT} from './placement-policy.js';
import {assertExactPredecessorBaseSha} from './placement-predecessor-script.js';

const TEXT_UTF8 = 'utf8';
const GIT_REF_HEAD = 'HEAD';
const GIT_CMD_UPDATE_REF = 'update-ref';
const GIT_UPDATE_REF_DELETE = '-d';
const PLACEMENT_GIT_HAS_COMMIT = Object.freeze(['cat-file', '-e']);
const PLACEMENT_GIT_IS_ANCESTOR = Object.freeze(['merge-base', '--is-ancestor']);
const PLACEMENT_GIT_HEAD = Object.freeze(['rev-parse', 'HEAD']);
const PLACEMENT_GIT_BUNDLE_CREATE = Object.freeze(['bundle', 'create']);
const PLACEMENT_GIT_NOT_FLAG = '--not';
const PLACEMENT_CANDIDATE_REF_PREFIX = 'refs/lagrange-placement/candidate-';
const BUNDLE_REF_PREFIX = Object.freeze({CANDIDATE: 'cand', PREDECESSOR: 'pred'});
const PLACEMENT_RUN_SHA_CHARACTERS = 12;
const PLACEMENT_SAFE_CHARACTER = '_';
const BUNDLE_SUFFIX = '.bundle';
const COMMIT_SUFFIX = '^{commit}';
const DASH = '-';
const ERROR_PREFIX = Object.freeze({
  UPDATE_REF: 'git update-ref exited ',
  BUNDLE_CREATE: 'git bundle create exited ',
});

let bundleRefSeq = 0;

function gitAt(root, args) {
  return spawnGit(args, {cwd: root, env: gitProcessEnvironment(), encoding: TEXT_UTF8});
}

function gitSucceeds(root, args) {
  return gitAt(root, args).status === 0;
}

function safeName(name) {
  return String(name).replace(/[^\w.-]/gu, PLACEMENT_SAFE_CHARACTER);
}

function bundleRefForCommit(root, commitSha, prefix, headSha, machineName, createdRefs) {
  if (commitSha === headSha) return GIT_REF_HEAD;
  bundleRefSeq += 1;
  const candidateRef = `${PLACEMENT_CANDIDATE_REF_PREFIX}` +
    `${commitSha.slice(0, PLACEMENT_RUN_SHA_CHARACTERS)}${DASH}${prefix}${DASH}${process.pid}` +
    `${DASH}${bundleRefSeq}${DASH}${safeName(machineName)}`;
  const updated = gitAt(root, [GIT_CMD_UPDATE_REF, candidateRef, commitSha]);
  if (updated.status !== 0) throw new Error(`${ERROR_PREFIX.UPDATE_REF}${updated.status}`);
  createdRefs.push(candidateRef);
  return candidateRef;
}

/**
 * Create a git bundle containing `sha` (and optional `predecessor.base`)
 * relative to `machine.repoHead`, or return null when the host already holds
 * every required commit. Any temporary ref created under
 * `refs/lagrange-placement/candidate-*` is deleted in `finally`.
 * @param {{name: string, repoHead: string}} machine
 * @param {{root: string, sha: string, local: string, predecessor?: {base: string}|null}} input
 * @return {string|null}
 */
export function bundleFor(machine, {root, sha, local, predecessor = null}) {
  if (predecessor?.base !== undefined) assertExactPredecessorBaseSha(predecessor.base);
  if (!gitSucceeds(root, [...PLACEMENT_GIT_HAS_COMMIT, `${machine.repoHead}${COMMIT_SUFFIX}`])) {
    throw new Error(PLACEMENT_TEXT.NO_HISTORY);
  }
  const head = gitAt(root, PLACEMENT_GIT_HEAD);
  const headSha = head.status === 0 ? head.stdout.trim() : null;
  const createdRefs = [];
  try {
    const refs = [];
    if (!gitSucceeds(root, [...PLACEMENT_GIT_IS_ANCESTOR, sha, machine.repoHead])) {
      refs.push(bundleRefForCommit(root, sha, BUNDLE_REF_PREFIX.CANDIDATE, headSha,
        machine.name, createdRefs));
    }
    if (predecessor?.base &&
        !gitSucceeds(root, [...PLACEMENT_GIT_IS_ANCESTOR, predecessor.base, machine.repoHead])) {
      refs.push(bundleRefForCommit(root, predecessor.base, BUNDLE_REF_PREFIX.PREDECESSOR, headSha,
        machine.name, createdRefs));
    }
    if (refs.length === 0) return null;
    const bundleFile = `${local}${BUNDLE_SUFFIX}`;
    const made = gitAt(root, [
      ...PLACEMENT_GIT_BUNDLE_CREATE, bundleFile, ...refs,
      PLACEMENT_GIT_NOT_FLAG, machine.repoHead,
    ]);
    if (made.status !== 0) throw new Error(`${ERROR_PREFIX.BUNDLE_CREATE}${made.status}`);
    return bundleFile;
  } finally {
    for (const ref of createdRefs) gitAt(root, [GIT_CMD_UPDATE_REF, GIT_UPDATE_REF_DELETE, ref]);
  }
}
