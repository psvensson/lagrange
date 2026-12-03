/** Record one completed corpus in the existing exact-source proof authority. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnGit} from '../checks/git-invocation.js';
import {pathToFileURL} from 'node:url';
import {CORPUS_FULL_PROOF, recordProof} from '../proof-authority.js';
import {NIGHTLY_SOURCE_MIRROR} from '../lab/nightly-worker-config.js';
import {readNightlyAdmission, assertNightlyDirectory,
  NIGHTLY_ADMISSIONS_DIRECTORY} from '../nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from '../nightly-lab-observation.js';
import {NIGHTLY_ACCOUNTS, nightlyOwner, observedAdmission, readNightlyCorpusReport} from './nightly-evidence.js';

const PREFIX = 'nightly-proof-';
const REPOSITORY = 'repo.git';
const OBJECT_PATH = 'objects';
const INITIALIZE = ['init', '--template=', '--bare', '--'];
const UNAVAILABLE = 'proof repository unavailable';
const NO_CREDENTIAL = 'missing proof credential';
const PRODUCER = 'nightly-lab';
const INCOMPLETE = 'Corpus receipt recording incomplete. Protected report retained.\n';
const REMOTE = 'https://github.com/psvensson/lagrange.git';
const EXECUTED = 'validated-corpus-execution';
const TOKEN = 'github-proof-token';
const TEXT = 'utf8';
const OPTIONS = ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=',
  '-c', 'credential.https://github.com.helper=!/usr/local/lib/lagrange-nightly/gh auth git-credential'];
const ENVIRONMENT = {PATH: '/usr/bin:/bin', HOME: '/nonexistent', GH_CONFIG_DIR: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'};

function proofToken() {
  return fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY, TOKEN), TEXT).trim();
}

export function writeNightlyReceipt({sha, date, report}, {source = NIGHTLY_SOURCE_MIRROR,
  sourceUid = 0, remote = REMOTE, credential = proofToken} = {}) {
  assertNightlyDirectory(source, sourceUid);
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  const cwd = path.join(scope, REPOSITORY);
  try {
    const objects = path.join(source, OBJECT_PATH);
    if (fs.realpathSync(objects) !== objects) throw new Error(UNAVAILABLE);
    // Share only the sealed Git object store. The recorder owns all writable
    // refs and configuration; candidate Git config and hooks are never read.
    const init = spawnGit([...INITIALIZE, cwd],
      {env: ENVIRONMENT, encoding: TEXT});
    if (init.status !== 0) throw new Error(UNAVAILABLE);
    const token = credential();
    if (!token) throw new Error(NO_CREDENTIAL);
    const env = {...ENVIRONMENT, GH_TOKEN: token, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects};
    const git = (args, {input} = {}) => spawnGit([...OPTIONS, ...args],
      {cwd, input, env, encoding: TEXT});
    return recordProof({proofId: CORPUS_FULL_PROOF, sha, cwd, remote, git,
      producer: {kind: PRODUCER, id: date}, report, env: ENVIRONMENT});
  } finally {
    fs.rmSync(scope, {recursive: true, force: true});
  }
}

export function recordNightlyCorpus({date, admissionUid, observerUid,
  admissions = NIGHTLY_ADMISSIONS_DIRECTORY, observations = NIGHTLY_OBSERVATIONS_DIRECTORY,
  record = writeNightlyReceipt}) {
  const admission = readNightlyAdmission(admissions, date, admissionUid);
  const observed = observedAdmission(admission, observations, observerUid);
  if (observed.phases.corpus.reason !== EXECUTED) return;
  const report = readNightlyCorpusReport(admission, observations, observerUid);
  return record({sha: admission.sha, date, report});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    recordNightlyCorpus({date: process.argv[2],
      admissionUid: nightlyOwner(NIGHTLY_ACCOUNTS.admission),
      observerUid: nightlyOwner(NIGHTLY_ACCOUNTS.observer)});
  } catch {
    process.stderr.write(INCOMPLETE);
    process.exitCode = 1;
  }
}
