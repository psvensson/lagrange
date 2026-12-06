import tap from 'tap';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {flushCoverageBeforeKill} from '../../scripts/checks/census-pre-kill-flush.js';

import {
  POST_MERGE_REFUSAL,
  proveMergedHead,
  publishExactHead,
  parsePublishArgs,
  retainGateDiagnostics,
  runLocalCorpus,
  validatePublishRequest,
} from '../../scripts/publish-head.js';
import {recordCorpusProof, runDecision}
  from '../../scripts/checks/push-gate-change-proof.js';
import {PROOF_MODE} from '../../scripts/checks/change-selection-constants.js';
import {recordProof} from '../../scripts/proof-authority.js';
import {execGit, spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  SECTION_KIND, appendExecutionSection, fileResultRecord,
} from '../../scripts/test-execution-report.js';
import {REPORT_FILE_A, REPORT_FILE_B, validExecutionReport} from './execution-report-fixture.js';

function git(cwd, args) {
  return execGit(args, {cwd, encoding: 'utf8'}).trim();
}

const PROOF_AUTHORITY = path.join(path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'scripts', 'proof-authority.js');
const CORPUS_REF_ROOT = 'refs/lagrange-proofs/corpus-full-v1/';
// Isolate fake-repo publishes in this suite from the host's ~/.lab so parallel
// test workers on this machine never observe synthetic publication leases.
const SUITE_LAB_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-head-lab-lock-'));
const PRIOR_LAB_LOCK_DIR = process.env.LAB_LOCK_DIR;
process.env.LAB_LOCK_DIR = SUITE_LAB_LOCK_DIR;
tap.teardown(() => {
  if (PRIOR_LAB_LOCK_DIR === undefined) delete process.env.LAB_LOCK_DIR;
  else process.env.LAB_LOCK_DIR = PRIOR_LAB_LOCK_DIR;
  fs.rmSync(SUITE_LAB_LOCK_DIR, {recursive: true, force: true});
});

function fixture(hookBody = 'cat >/dev/null\nexit 0') {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-head-'));
  const root = path.join(parent, 'repo');
  const remote = path.join(parent, 'remote.git');
  fs.mkdirSync(root);
  git(parent, ['init', '--bare', remote]);
  git(remote, ['config', 'user.email', 'publish@example.com']);
  git(remote, ['config', 'user.name', 'Publish Test']);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'publish@example.com']);
  git(root, ['config', 'user.name', 'Publish Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['config', 'core.hooksPath', '.githooks']);
  fs.mkdirSync(path.join(root, '.githooks'));
  const hook = path.join(root, '.githooks', 'pre-push');
  fs.writeFileSync(hook, `#!/bin/sh\n${hookBody}\n`);
  fs.chmodSync(hook, 0o755);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', '-u', 'origin', 'main']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'two\n');
  git(root, ['commit', '-am', 'publish exact head']);
  // The gitignored dataset tree the gate links; its absence is a fail-fast.
  fs.mkdirSync(path.join(root, 'data'));
  return {parent, root, remote};
}

tap.test('publish fails fast when data/ is absent and names the links', (t) => {
  const {parent, root, remote} = fixture();
  const before = git(remote, ['rev-parse', 'refs/heads/main']);
  fs.rmSync(path.join(root, 'data'), {recursive: true, force: true});
  const lines = [];
  const log = (line) => lines.push(line);
  t.throws(() => publishExactHead(root, {}, {queryCi: false, log}),
    /publish: data\/ is absent in .*--allow-missing-data/u,
    'a fresh worktree without the dataset stops before the gate');
  t.match(lines.join(''),
    /publish: linking node_modules -> \(absent\), data -> \(absent\)/u,
    'the notice names every link the gate would make');
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), before,
    'nothing was pushed');
  t.equal(fs.existsSync(path.join(root, 'test-output', 'publish-worktrees')),
    false, 'no gate worktree was created');
  lines.length = 0;
  publishExactHead(root, {allowMissingData: true}, {queryCi: false, log});
  t.match(lines.join(''), /data -> \(absent\)/u);
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']),
    git(root, ['rev-parse', 'HEAD']), '--allow-missing-data publishes');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish validates runner and red-main attribution without mutation', (t) => {
  t.equal(validatePublishRequest({
    headMessage: 'plain commit', runner: null, fixesRed: null,
    reason: null, remoteSha: 'a'.repeat(40),
  }), 'github', 'GitHub-hosted is the default push runner');
  t.throws(() => validatePublishRequest({
    headMessage: 'local gate [ci:self-hosted]', runner: 'self-hosted',
  }), /requires a GitHub-hosted runner/u,
  'a commit message cannot route CI to a private machine');
  t.equal(validatePublishRequest({
    headMessage: 'local gate [ci:self-hosted]', runner: 'github',
  }), 'github', 'a commit message cannot alter the independent CI route');
  t.throws(() => validatePublishRequest({
    headMessage: 'plain commit', runner: null, fixesRed: 'a'.repeat(40),
    reason: 'fix', remoteSha: 'b'.repeat(40),
  }), /names a head the branch is not red at/u,
  'the authority refuses a repair attributed to the wrong head');
  t.throws(() => parsePublishArgs(['--runner']), /requires a value/u);
  t.throws(() => parsePublishArgs(['--reason', '--runner', 'github']),
    /requires a value/u);
  t.end();
});

tap.test('an initial publication cannot inherit authority from a previous gate', (t) => {
  const {root, parent, remote} = fixture();
  t.teardown(() => fs.rmSync(parent, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), '#!/bin/sh\ncat >/dev/null\n' +
    'test -z "${LAGRANGE_GATE_ALREADY_PROVED_SHA:-}${LAGRANGE_PUSH_SKIP_TESTS:-}" && ' +
    'test -z "${LAGRANGE_PUSH_ON_RED:-}${LAGRANGE_GATE_RED_MAIN_CHECKED:-}" && exit 19\nexit 0');
  git(root, ['commit', '-am', 'install rejecting initial gate']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const before = git(remote, ['rev-parse', 'refs/heads/main']);
  const stale = {LAGRANGE_GATE_ALREADY_PROVED_SHA: head, LAGRANGE_PUSH_SKIP_TESTS: '1',
    LAGRANGE_PUSH_ON_RED: '1', LAGRANGE_GATE_RED_MAIN_CHECKED: '1'};
  const previous = {...process.env};
  try {
    Object.assign(process.env, stale);
    t.throws(() => publishExactHead(root, {}, {queryCi: false}), /pre-push failed/u,
      'the rejecting initial gate runs even when all prior approvals are exported');
    t.equal(git(remote, ['rev-parse', 'refs/heads/main']), before,
      'the failed candidate stays unpublished');
  } finally {
    for (const key of Object.keys(stale)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
  t.end();
});

function wholeCorpusFixture(t) {
  const {root, parent, remote} = fixture();
  t.teardown(() => fs.rmSync(parent, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'test'));
  fs.mkdirSync(path.join(root, 'src', 'raft'), {recursive: true});
  fs.writeFileSync(path.join(root, 'src', 'raft', 'fixture.js'), 'export const epoch = 1;\n');
  for (const file of [REPORT_FILE_A, REPORT_FILE_B]) fs.writeFileSync(path.join(root, file), '');
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\ndata/\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({scripts: {
    'test:all': 'node scripts/run-classified-test-files.js --primary unit',
  }}));
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'qualify the complete fixture corpus']);
  const before = git(remote, ['rev-parse', 'refs/heads/main']);
  const sha = git(root, ['rev-parse', 'HEAD']);
  const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
  const plan = {kind: 'WIDENED', changedPaths: git(root, ['diff', '--name-only', before, sha]).split('\n')};
  const decision = {mode: PROOF_MODE.FULL_CORPUS, reasons: []};
  const run = (control) => (command, args, options) => {
    if (args[0] === 'scripts/proof-authority.js') {
      return spawnSync(command, [PROOF_AUTHORITY, ...args.slice(1)], options);
    }
    if (args[0] !== '.githooks/pre-push') return spawnSync(command, args, options);
    const checkout = options.cwd;
    return {status: runDecision(plan, decision, {head: () => sha, checkoutRoot: checkout,
      reportRoot: checkout, runDuplication: () => 0,
      record: (head) => recordCorpusProof(head, {git: (argv) =>
        spawnGit(argv, {cwd: checkout, encoding: 'utf8'})}),
      runFull: ({env}) => {
        const [section] = validExecutionReport({sha, tree}).runs;
        const sections = env.LAGRANGE_EXECUTION_REPORT;
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId: section.runId,
          planned: section.planned, argv: section.argv, checkout: section.checkout});
        if (control !== 'truncated') {
          if (control === 'failed-retry') {
            section.results[0] = fileResultRecord(
              {file: REPORT_FILE_A, ok: false, assertions: 1, reasons: ['failed assertion']},
              {file: REPORT_FILE_A, ok: false, assertions: 1, reasons: ['failed again']});
          } else if (control === 'retry-pass') {
            section.results[0] = fileResultRecord(
              {file: REPORT_FILE_A, ok: false, assertions: 1, reasons: ['failed assertion']},
              {file: REPORT_FILE_A, ok: true, assertions: 2});
          }
          appendExecutionSection(sections, {kind: SECTION_KIND.END, runId: section.runId,
            results: section.results, exitStatus: 0});
        }
        return 0;
      },
    })};
  };
  return {root, remote, sha, before, run};
}

tap.test('a whole-corpus push validates its report before the remote main ref changes', (t) => {
  const {root, remote, sha, before, run} = wholeCorpusFixture(t);
  for (const control of ['truncated', 'failed-retry']) {
    t.throws(() => publishExactHead(root, {}, {run: run(control), queryCi: false}),
      /pre-push failed/u, control);
    t.equal(git(remote, ['rev-parse', 'refs/heads/main']), before, 'main retains its predecessor');
    t.equal(git(remote, ['for-each-ref', CORPUS_REF_ROOT]), '', 'no receipt was minted');
    // A red execution is retained for its next run to continue; this test
    // exercises the whole-run report path, so each control starts without it.
    fs.rmSync(path.join(root, '.git', 'lagrange-corpus-continuation'),
      {recursive: true, force: true});
  }
  publishExactHead(root, {}, {run: run('retry-pass'), queryCi: false});
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), sha);
  t.match(git(remote, ['for-each-ref', CORPUS_REF_ROOT]), sha,
    'exact qualified receipt delivered after push');
  t.end();
});

tap.test('a second main advance preserves only the receipt of the proven main head', (t) => {
  const {root, remote, sha, before, run} = wholeCorpusFixture(t);
  const publish = () => publishExactHead(root, {}, {run: run('complete'), queryCi: false});
  const rejection = path.join(remote, 'hooks', 'pre-receive');
  fs.writeFileSync(rejection, '#!/bin/sh\nexit 1\n', {mode: 0o755});
  t.throws(publish, /failed/u, 'the remote rejects the main push');
  t.equal(git(remote, ['for-each-ref', CORPUS_REF_ROOT]), '', 'no receipt for a refused push');
  fs.unlinkSync(rejection);
  const after = path.join(remote, 'hooks', 'post-receive');
  const onMain = '#!/bin/sh\nread -r old new ref\n[ "$ref" = refs/heads/main ] || exit 0\n';
  fs.writeFileSync(after, onMain + 'git update-ref "$ref" "$old" "$new"\n', {mode: 0o755});
  t.throws(publish, /remote verification failed/u, 'the candidate left main before observation');
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), before);
  t.equal(git(remote, ['for-each-ref', CORPUS_REF_ROOT]), '', 'no receipt for a removed head');

  fs.writeFileSync(after, onMain +
    'next=$(git commit-tree "$new^{tree}" -p "$new" -m successor) || exit 1\n' +
    'git update-ref "$ref" "$next" "$new"\n');
  t.throws(publish, /remote verification failed/u, 'the candidate is no longer the current tip');
  t.equal(git(remote, ['rev-parse', 'refs/heads/main^']), sha, 'the pushed SHA is on main');
  t.equal(git(remote, ['for-each-ref', '--format=%(refname)', CORPUS_REF_ROOT]),
    CORPUS_REF_ROOT + sha, 'only the qualified main ancestor received a receipt');
  t.end();
});

tap.test('the gate reads the remote sha this publish observed as its base', (t) => {
  // The ref line's fourth field is the proof base the gate lints and tests
  // against. It reached the hook as the word "undefined" while this function
  // destructured `remoteBefore` from an answer whose key is `remoteSha`, and
  // every stage that reads a base silently widened to the whole tree.
  // Appended, and the setup push's line is discarded first: git's own push
  // runs this hook again after the gate, with a ref line of the same shape
  // (the refspec's local ref is HEAD) carrying git's own remote sha whatever
  // this function computed. The gate's line is then the first one.
  // Each invocation is tagged: the publisher's own `git push` sets
  // LAGRANGE_PUSH_SKIP_TESTS, the gate call does not. Without the tag the two
  // lines are indistinguishable - git's carries the correct sha whatever this
  // function computed - and a witness reading the wrong one passes blind.
  // The gate invocation also writes the proof scope the real gate writes, so
  // the publisher's own recording of the whole-corpus receipt is observable:
  // it must happen AFTER the push it verified, which is the whole reason the
  // gate itself defers (proof-ref-push-fast-path).
  const {parent, root, remote} = fixture(
    '{ printf "%s " "${LAGRANGE_PUSH_SKIP_TESTS:-GATE}"; cat -; } ' +
    '>> "$(git rev-parse --git-common-dir)/gate-ref-lines.txt"\n' +
    'if [ -z "${LAGRANGE_PUSH_SKIP_TESTS:-}" ]; then\n' +
    '  SHA="$(git rev-parse HEAD)"\n' +
    '  mkdir -p test-output\n' +
    '  printf \'{"sha":"%s","fullCorpus":true}\\n\' "$SHA" ' +
    '> test-output/proof-scope.json\n' +
    'fi\nexit 0');
  const recorded = path.join(root, '.git', 'gate-ref-lines.txt');
  // A stub authority: the publisher spawns `scripts/proof-authority.js record`
  // from the repository root, so this records the argv it was given, in order
  // with the hook lines above.
  const authority = path.join(root, 'scripts', 'proof-authority.js');
  fs.mkdirSync(path.dirname(authority), {recursive: true});
  fs.writeFileSync(authority,
    'import fs from \'node:fs\';\n' +
    'fs.appendFileSync(\'.git/gate-ref-lines.txt\',\n' +
    '  `RECORD ${process.argv.slice(2).join(\' \')}\\n`);\n', 'utf8');
  // And a stub pruner: retention runs on the routine path now, after the
  // push and the receipt, so it is observable in the same ordered record.
  fs.writeFileSync(path.join(root, 'scripts', 'prune-test-output.js'),
    'import fs from \'node:fs\';\n' +
    'fs.appendFileSync(\'.git/gate-ref-lines.txt\',\n' +
    '  `PRUNE ${process.argv.slice(2).join(\' \')}\\n`);\n', 'utf8');
  // The real repository ignores test-output/, so the gate writing its scope
  // there is not a mutation of the checkout; the fixture must say the same or
  // the publisher's own mutation guard fires first.
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\n', 'utf8');
  git(root, ['add', 'scripts/proof-authority.js', 'scripts/prune-test-output.js',
    '.gitignore']);
  git(root, ['commit', '--quiet', '-m', 'stub authority']);
  fs.rmSync(recorded, {force: true});
  const remoteBefore = git(remote, ['rev-parse', 'refs/heads/main']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const receipt = publishExactHead(root, {}, {queryCi: false});
  const lines = fs.readFileSync(recorded, 'utf8').trim().split('\n');
  t.equal(lines.length, 4,
    'the gate ran the hook, so did the push, then the receipt, then retention');
  const [gateLine, pushLine, recordLine, pruneLine] = lines;
  t.match(recordLine, new RegExp(`^RECORD record corpus-full-v1 ${head} --report ` +
    '\\S+/test-output/reports/execution-report\\.json$', 'u'),
  'the publisher records the corpus the gate proved, for the published sha, from its report');
  t.equal(pruneLine,
    'PRUNE --apply --keep-days 7 --keep-reports 24 --keep-report-playbacks 24',
    'and applies the history-safe retention policy last, after the publish stood');
  t.equal(gateLine, `GATE HEAD ${head} refs/heads/main ${remoteBefore}`,
    'the gate is handed the pushed head and the remote sha it will advance');
  t.match(pushLine, /^1 /u, 'the second invocation is git\'s own push');
  t.equal(JSON.parse(fs.readFileSync(receipt.receipt, 'utf8')).remoteBefore,
    remoteBefore, 'and the receipt records the same sha, not an absent field');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish gates and pushes only the exact committed HEAD', (t) => {
  const {parent, root, remote} = fixture();
  const beforeStatus = git(root, ['status', '--porcelain']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const receipt = publishExactHead(root, {}, {queryCi: false});
  t.equal(receipt.head, head);
  t.equal(receipt.runner, 'github',
    'the default publication receipt records GitHub-hosted routing');
  t.equal(git(root, ['status', '--porcelain']), beforeStatus,
    'publisher does not stage, commit, amend, or sweep the working tree');
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), head,
    'remote main is the exact gated HEAD');
  t.equal(JSON.parse(fs.readFileSync(receipt.receipt, 'utf8')).head, head,
    'receipt is bound to the published commit');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish exposes installed dependencies only while gating', (t) => {
  const {parent, root, remote} = fixture(
    'cat >/dev/null\ntest ! -f .git || ' +
      'test "${LAGRANGE_PUSH_SKIP_TESTS:-}" = 1 || ' +
      'test -f node_modules/.publish-marker',
  );
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', '.publish-marker'), 'ready\n');
  const head = git(root, ['rev-parse', 'HEAD']);
  publishExactHead(root, {}, {queryCi: false});
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), head,
    'the exact-HEAD gate resolves the workspace installation');
  t.notOk(fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink(),
    'the publisher never replaces the workspace installation');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish exposes the gitignored dataset tree only while gating', (t) => {
  const {parent, root, remote} = fixture(
    'cat >/dev/null\ntest ! -f .git || ' +
      'test "${LAGRANGE_PUSH_SKIP_TESTS:-}" = 1 || ' +
      'test -f data/examples/movielens-100k/u.data',
  );
  const dataset = path.join(root, 'data', 'examples', 'movielens-100k');
  fs.mkdirSync(dataset, {recursive: true});
  fs.writeFileSync(path.join(dataset, 'u.data'), '1\t1\t5\t0\n');
  const head = git(root, ['rev-parse', 'HEAD']);
  publishExactHead(root, {}, {queryCi: false});
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), head,
    'the exact-HEAD gate reads the gitignored dataset the worktree lacks');
  t.notOk(fs.lstatSync(path.join(root, 'data')).isSymbolicLink(),
    'the publisher never replaces the workspace dataset tree');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish fails closed when the gate mutates tracked content', (t) => {
  const {parent, root, remote} = fixture(
    'cat >/dev/null\necho gate-mutated >> tracked.txt\nexit 0',
  );
  const remoteBefore = git(remote, ['rev-parse', 'refs/heads/main']);
  t.throws(() => publishExactHead(root, {}, {queryCi: false}),
    /gate mutated the exact-HEAD worktree/u);
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), remoteBefore,
    'nothing is pushed after a mutating gate');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish fails closed when the gate creates untracked content', (t) => {
  const {parent, root, remote} = fixture(
    'cat >/dev/null\necho created > gate-created.js\nexit 0',
  );
  const remoteBefore = git(remote, ['rev-parse', 'refs/heads/main']);
  t.throws(() => publishExactHead(root, {}, {queryCi: false}),
    /gate mutated the exact-HEAD worktree/u);
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), remoteBefore);
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('a failed gate retains its receipt outside the worktree', (t) => {
  // The gate runs inside a throwaway worktree and writes its acceptance
  // receipt there, so cleanup used to destroy the only artifact naming the
  // failing command. Three consecutive ~17-minute publish attempts on
  // 2026-08-19 were spent rediscovering what that receipt already said.
  const hook = [
    'cat >/dev/null',
    // The fixture's own setup push runs this hook against the FIRST commit;
    // only the published commit should fail, or the fixture cannot be built.
    'grep -q two tracked.txt || exit 0',
    'mkdir -p test-output/acceptance/demo',
    'printf \'%s\' \'{"commands":[{"id":"first","status":"PASS"},' +
      '{"id":"second","status":"FAIL","artifactIdentity":' +
      '{"path":"test-output/acceptance/demo/second.json"}}]}\'' +
      ' > test-output/acceptance/gate.report.json',
    'printf \'%s\' \'{"stdout":"the real failure detail"}\'' +
      ' > test-output/acceptance/demo/second.json',
    'exit 1',
  ].join('\n');
  const {parent, root, remote} = fixture(hook);
  const head = git(root, ['rev-parse', 'HEAD']);
  const remoteBefore = git(remote, ['rev-parse', 'refs/heads/main']);

  t.throws(() => publishExactHead(root, {}, {queryCi: false}));
  t.equal(git(remote, ['rev-parse', 'refs/heads/main']), remoteBefore,
    'a failed gate still publishes nothing');

  const retained = path.join(root, 'test-output', 'push-gate', head);
  t.ok(fs.existsSync(path.join(retained, 'gate.report.json')),
    'the acceptance receipt survives worktree cleanup');
  t.ok(fs.existsSync(path.join(retained, 'second.json')),
    'the FIRST failing command artifact survives too');
  t.match(
    fs.readFileSync(path.join(retained, 'second.json'), 'utf8'),
    /the real failure detail/u,
    'the retained artifact carries the detail, not just a filename');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

// failed-gate-keeps-evidence: every failed direct push gate retains now, so
// the one retention owner bounds what it keeps (R13), says when a second
// failure of the same sha replaces the first, and still reports the receipt
// it kept when the named artifact is missing.
function failedGateCheckout(parent, name, artifact = 'test-output/acceptance/p/proof.json') {
  const worktree = path.join(parent, name);
  fs.mkdirSync(path.join(worktree, 'test-output', 'acceptance', 'p'), {recursive: true});
  fs.writeFileSync(path.join(worktree, 'test-output', 'acceptance', 'g.report.json'),
    JSON.stringify({commands: [{id: 'proof', status: 'FAIL', artifactIdentity: {path: artifact}}]}));
  fs.writeFileSync(path.join(worktree, 'test-output/acceptance/p/proof.json'), name);
  fs.writeFileSync(path.join(worktree, 'test-output/acceptance/p/proof.json.stdout.txt'), name);
  return worktree;
}

tap.test('retained gate diagnostics are bounded, replaced aloud, and honest', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'retain-bound-'));
  const root = path.join(parent, 'root');
  const kept = path.join(root, 'test-output', 'push-gate');
  const shas = Array.from({length: 7}, (_unused, index) => `sha${index}`);
  shas.forEach((sha, index) => {
    t.equal(retainGateDiagnostics(root, failedGateCheckout(parent, sha), sha),
      path.join(kept, sha), 'a first failure of a sha is kept where it says');
    fs.utimesSync(path.join(kept, sha), index + 1, index + 1);
  });
  t.same(fs.readdirSync(kept).sort(), shas.slice(2),
    'only the newest five shas are kept; older ones are pruned');
  t.equal(fs.readFileSync(path.join(kept, 'sha6', 'proof.json.stdout.txt'), 'utf8'), 'sha6',
    'the raw stdout beside the artifact is kept too');
  t.equal(retainGateDiagnostics(root, failedGateCheckout(parent, 'again'), 'sha6'),
    `${path.join(kept, 'sha6')} (replacing an earlier failed run of this sha)`,
    'a second failure of one sha says it replaced the first');
  t.equal(fs.readFileSync(path.join(kept, 'sha6', 'proof.json'), 'utf8'), 'again');
  t.equal(retainGateDiagnostics(root,
    failedGateCheckout(parent, 'missing', 'test-output/acceptance/p/gone.json'), 'shaM'),
  path.join(kept, 'shaM'), 'a kept receipt is reported even when its artifact is missing');
  t.ok(fs.existsSync(path.join(kept, 'shaM', 'g.report.json')));
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('a successful publish retains no gate diagnostics', (t) => {
  const {parent, root} = fixture();
  const head = git(root, ['rev-parse', 'HEAD']);
  publishExactHead(root, {}, {queryCi: false});
  t.notOk(
    fs.existsSync(path.join(root, 'test-output', 'push-gate', head)),
    'retention is a failure path, not clutter on every push');
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

tap.test('publish rejects a non-fast-forward HEAD', (t) => {
  const {parent, root, remote} = fixture();
  const sibling = path.join(parent, 'sibling');
  git(parent, ['clone', '--branch', 'main', remote, sibling]);
  git(sibling, ['config', 'user.email', 'sibling@example.com']);
  git(sibling, ['config', 'user.name', 'Sibling']);
  fs.writeFileSync(path.join(sibling, 'remote.txt'), 'advance\n');
  git(sibling, ['add', 'remote.txt']);
  git(sibling, ['commit', '-m', 'advance remote']);
  git(sibling, ['push', 'origin', 'main']);
  t.throws(() => publishExactHead(root, {}, {queryCi: false}),
    /not a fast-forward/u);
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

// Nothing is special about a data-only advance of main: the publisher is
// fast-forward only and refuses it like any other divergence.
tap.test('publish rejects HEAD behind a data-only commit on the remote', (t) => {
  const {parent, root, remote} = fixture();
  const sibling = path.join(parent, 'sibling');
  git(parent, ['clone', '--branch', 'main', remote, sibling]);
  git(sibling, ['config', 'user.email', 'sibling@example.com']);
  git(sibling, ['config', 'user.name', 'Sibling']);
  fs.mkdirSync(path.join(sibling, 'data', 'releases'), {recursive: true});
  fs.writeFileSync(path.join(sibling, 'data', 'releases', 'v0.0.0.json'), '{}\n');
  git(sibling, ['add', 'data/releases/v0.0.0.json']);
  git(sibling, ['commit', '-m', 'data only']);
  git(sibling, ['push', 'origin', 'main']);
  t.throws(() => publishExactHead(root, {}, {queryCi: false}), /not a fast-forward/u);
  fs.rmSync(parent, {recursive: true, force: true});
  t.end();
});

// --- The post-merge arm: a head GitHub merged never met the publisher, so it
// has no corpus proof until the operator runs the rest of the corpus for it.
// The fixture's own HEAD lands on origin/main by a plain push (a merge the
// publisher never saw), and the main checkout then moves on, as it does.
function mergedFixture() {
  const fixed = fixture();
  const merged = git(fixed.root, ['rev-parse', 'HEAD']);
  git(fixed.root, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
  fs.writeFileSync(path.join(fixed.root, 'tracked.txt'), 'three\n');
  git(fixed.root, ['commit', '--quiet', '-am', 'local work after the merge']);
  const stateDir = path.join(fixed.parent, 'state');
  const lines = [];
  const spawned = [];
  const prove = (sha) => proveMergedHead(fixed.root, sha, {
    localCorpusDir: stateDir,
    write: (line) => lines.push(line),
    wholeCorpus: () => ['a.test.js', 'b.test.js'],
    spawnProcess: (command, args) => {
      spawned.push(args.slice(1));
      return {pid: process.pid, unref: () => {}};
    },
  });
  const receiptRef = (sha) => git(fixed.remote,
    ['for-each-ref', '--format=%(objectname)', `${CORPUS_REF_ROOT}${sha}`]);
  return {...fixed, merged, stateDir, lines, spawned, prove, receiptRef};
}

function refusalOf(action) {
  try {
    action();
  } catch (error) {
    return error.refusal || `untyped: ${error.message}`;
  }
  return 'not refused';
}

tap.test('a GitHub-merged head with no receipt gets one from the post-merge arm', (t) => {
  const merged = mergedFixture();
  const remoteBefore = git(merged.remote, ['rev-parse', 'refs/heads/main']);
  const statusBefore = git(merged.root, ['status', '--porcelain']);
  merged.prove(merged.merged);
  t.same(merged.spawned, [['--local-corpus', merged.merged]],
    'the detached local corpus starts for the merged sha');
  t.equal(fs.readFileSync(path.join(merged.stateDir, `${merged.merged}.files`), 'utf8'),
    'a.test.js\nb.test.js\n',
    'no local gate proved a cone for it, so the whole corpus is owed');
  t.equal(merged.receiptRef(merged.merged), '', 'no receipt before the corpus ran');
  // The detached half, with the corpus run stubbed and the REAL proof
  // authority recording into the fake origin. A stub that exits green and
  // reports nothing is no evidence: no receipt.
  const authority = (command, args, options) =>
    spawnSync(command, [PROOF_AUTHORITY, ...args.slice(1)], options);
  const silent = runLocalCorpus(merged.root, merged.merged, {
    stateDir: merged.stateDir,
    run: (command, args, options) => (args[0] === 'scripts/proof-authority.js' ?
      authority(command, args, options) : {status: 0}),
  });
  t.not(silent, 0, 'a refused proof receipt fails the local corpus run');
  t.equal(merged.receiptRef(merged.merged), '',
    'a green exit without an execution report mints no receipt');
  const silentRecord = JSON.parse(fs.readFileSync(
    path.join(merged.stateDir, `${merged.merged}.json`), 'utf8'));
  t.equal(silentRecord.state, 'unrecorded',
    'an incomplete execution report leaves proof unrecorded');
  t.equal(silentRecord.reason, 'proof-receipt-not-recorded');
  t.match(silentRecord.receipt, /execution-report-planned-file-not-executed/u,
    'and the refusal is named in the local corpus record');
  // A run that writes the sections the real runner writes - this commit's
  // clean checkout, every planned file green with assertions - is evidence.
  const tree = git(merged.root, ['rev-parse', `${merged.merged}^{tree}`]);
  fs.writeFileSync(path.join(merged.stateDir, `${merged.merged}.json`), JSON.stringify(
    {sha: merged.merged, state: 'running', pid: process.pid,
      worker: {executable: process.execPath, script: path.resolve('scripts/publish-head.js')},
      files: 2, startedAt: 1}));
  const status = runLocalCorpus(merged.root, merged.merged, {
    stateDir: merged.stateDir,
    run: (command, args, options) => {
      if (args[0] === 'scripts/proof-authority.js') return authority(command, args, options);
      const sections = options.env.LAGRANGE_EXECUTION_REPORT;
      const files = ['a.test.js', 'b.test.js'];
      appendExecutionSection(sections, {kind: SECTION_KIND.START, runId: 'stub',
        argv: files, planned: files, checkout: {head: merged.merged, tree, clean: true}});
      appendExecutionSection(sections, {kind: SECTION_KIND.END, runId: 'stub', exitStatus: 0,
        results: files.map((file) => fileResultRecord({file, ok: true, assertions: 2}))});
      return {status: 0};
    },
  });
  t.equal(status, 0);
  t.match(merged.receiptRef(merged.merged), /^[0-9a-f]{40}$/u,
    'the fake origin now holds the corpus-full-v1 receipt for the merged sha');
  t.equal(git(merged.remote, ['rev-parse', 'refs/heads/main']), remoteBefore,
    'nothing was pushed to main');
  t.equal(git(merged.root, ['status', '--porcelain']), statusBefore,
    'nothing was staged or changed in the caller\'s checkout');
  fs.rmSync(merged.parent, {recursive: true, force: true});
  t.end();
});

tap.test('the post-merge arm refuses a sha that is not a main head', (t) => {
  const merged = mergedFixture();
  const local = git(merged.root, ['rev-parse', 'HEAD']);
  t.equal(refusalOf(() => merged.prove(local)), POST_MERGE_REFUSAL.NOT_ON_MAIN,
    'a commit origin/main does not carry is refused, typed');
  t.equal(refusalOf(() => merged.prove('main')), POST_MERGE_REFUSAL.NOT_A_SHA,
    'a name is not an exact head');
  // A side commit reachable from main only through a merge commit was never a
  // head of main.
  git(merged.root, ['checkout', '--quiet', '-b', 'side', merged.merged]);
  fs.writeFileSync(path.join(merged.root, 'side.txt'), 'side\n');
  git(merged.root, ['add', 'side.txt']);
  git(merged.root, ['commit', '--quiet', '-m', 'side commit']);
  const side = git(merged.root, ['rev-parse', 'HEAD']);
  git(merged.root, ['checkout', '--quiet', '-b', 'trunk', merged.merged]);
  fs.writeFileSync(path.join(merged.root, 'trunk.txt'), 'trunk\n');
  git(merged.root, ['add', 'trunk.txt']);
  git(merged.root, ['commit', '--quiet', '-m', 'trunk commit']);
  git(merged.root, ['merge', '--quiet', '--no-edit', 'side']);
  git(merged.root, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
  t.equal(refusalOf(() => merged.prove(side)), POST_MERGE_REFUSAL.NOT_ON_MAIN,
    'a branch commit behind a merge commit is not a main head');
  t.same(merged.spawned, [], 'nothing was started for any refused sha');
  t.equal(merged.receiptRef(local), '', 'and nothing was recorded');
  fs.rmSync(merged.parent, {recursive: true, force: true});
  t.end();
});

tap.test('the post-merge arm never re-mints an existing receipt', (t) => {
  const merged = mergedFixture();
  recordProof({proofId: 'corpus-full-v1', sha: merged.merged, cwd: merged.root,
    report: validExecutionReport({sha: merged.merged,
      tree: git(merged.root, ['rev-parse', `${merged.merged}^{tree}`])})});
  const receipt = merged.receiptRef(merged.merged);
  t.match(receipt, /^[0-9a-f]{40}$/u, 'the head already carries a receipt');
  t.equal(refusalOf(() => merged.prove(merged.merged)), POST_MERGE_REFUSAL.ALREADY_PROVEN,
    'a proved head is refused, typed');
  t.same(merged.spawned, [], 'no corpus is started for it');
  t.equal(merged.receiptRef(merged.merged), receipt, 'the receipt is the same object');
  // The authority is spawned, never imported; an answer outside its exit and
  // stdout contract is not a verdict.
  const unanswered = refusalOf(() => proveMergedHead(merged.root, merged.merged, {
    localCorpusDir: merged.stateDir,
    run: (command, args, options) => (args[0] === PROOF_AUTHORITY ?
      {status: 2, stdout: 'UNAVAILABLE proof store lookup failed\n', stderr: ''} :
      spawnSync(command, args, options)),
  }));
  t.equal(unanswered, POST_MERGE_REFUSAL.PROOF_STORE_UNAVAILABLE,
    'a proof store that cannot answer refuses, typed');
  fs.rmSync(merged.parent, {recursive: true, force: true});
  t.end();
});

tap.test('the post-merge arm runs one local corpus at a time', (t) => {
  // A live process that looks like a local corpus: its own group, named so.
  const merged = mergedFixture();
  const children = [];
  t.teardown(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        flushCoverageBeforeKill(child.pid, 'SIGKILL');
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  const liveProve = (sha) => proveMergedHead(merged.root, sha, {
    localCorpusDir: merged.stateDir,
    write: () => {},
    wholeCorpus: () => ['a.test.js'],
    spawnProcess: () => {
      const hold = encodeURIComponent('await new Promise(r=>setTimeout(r,60000))');
      const command = [path.resolve('scripts/publish-head.js'), '--local-corpus', sha];
      const child = spawn(process.execPath, command,
        {detached: true, stdio: 'ignore', env: {...process.env,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript,${hold}`}});
      children.push(child);
      return child;
    },
  });
  // The main checkout's later commit is merged too, so the first head is no
  // longer the tip.
  git(merged.root, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
  const tip = git(merged.root, ['rev-parse', 'HEAD']);
  liveProve(tip);
  t.equal(refusalOf(() => liveProve(tip)), POST_MERGE_REFUSAL.ALREADY_RUNNING,
    'a head whose local corpus is running is not started twice');
  t.equal(refusalOf(() => liveProve(merged.merged)), POST_MERGE_REFUSAL.CORPUS_BUSY,
    'an older head does not start beside the newest head\'s run');
  t.equal(children.length, 1, 'one run was started');
  fs.rmSync(merged.parent, {recursive: true, force: true});
  t.end();
});

tap.test('the post-merge arm is a publisher option that takes one sha', (t) => {
  t.same(parsePublishArgs(['--post-merge', 'a'.repeat(40)]), {postMerge: 'a'.repeat(40)});
  t.throws(() => parsePublishArgs(['--post-merge']), /requires a value/u);
  t.end();
});

tap.test('an explicit re-run request reaches the keeper from the publisher', (t) => {
  t.same(parsePublishArgs(['--rerun-outstanding', 'fixed b']), {rerunOutstanding: 'fixed b'});
  t.same(parsePublishArgs(['--post-merge', 'a'.repeat(40), '--rerun-outstanding', 'fixed b']),
    {postMerge: 'a'.repeat(40), rerunOutstanding: 'fixed b'});
  t.throws(() => parsePublishArgs(['--rerun-outstanding']), /requires a value/u,
    'a request without a reason is no request');
  t.throws(() => parsePublishArgs(['--post-merge', 'a'.repeat(40), '--runner', 'github']),
    /takes no other option than --rerun-outstanding/u);
  const merged = mergedFixture();
  const request = (reason) => proveMergedHead(merged.root, merged.merged, {
    localCorpusDir: merged.stateDir, write: () => {}, rerunOutstanding: reason,
    wholeCorpus: () => ['a.test.js'], spawnProcess: () => {
      merged.spawned.push('started');
      return {pid: process.pid, unref: () => {}};
    }});
  t.throws(() => request('fixed b'),
    new RegExp(`continuation-request-refused: no retained evidence to re-run for ${merged.merged}`,
      'u'));
  t.same(merged.spawned, [], 'nothing starts for a refused request');
  const common = path.resolve(merged.root, git(merged.root, ['rev-parse', '--git-common-dir']));
  const unit = path.join(common, 'lagrange-corpus-continuation', `${merged.merged}-0123456789abcdef`);
  fs.mkdirSync(unit, {recursive: true});
  fs.writeFileSync(path.join(unit, 'state.json'), JSON.stringify({sha: merged.merged}));
  const stateOfUnit = () => JSON.parse(fs.readFileSync(path.join(unit, 'state.json'), 'utf8'));
  request('fixed b');
  t.same(merged.spawned, ['started']);
  t.equal(stateOfUnit().rerunRequest, undefined, 'nothing is recorded before the worker runs');
  const seen = [];
  runLocalCorpus(merged.root, merged.merged, {stateDir: merged.stateDir, now: () => 99,
    waitForLoad: () => ({waitedMs: 0, load: 0.1, skipped: false}), run: () => {
      seen.push(stateOfUnit().rerunRequest?.reason);
      return {status: 1};
    }});
  t.same(seen, ['fixed b'], 'the worker\'s own run holds the request');
  t.equal(stateOfUnit().rerunRequest, undefined, 'withdrawn when the worker ends');
  fs.rmSync(merged.parent, {recursive: true, force: true});
  t.end();
});

tap.test('a refused publish leaves no re-run request behind', (t) => {
  const {root, parent} = fixture();
  t.teardown(() => fs.rmSync(parent, {recursive: true, force: true}));
  const seen = path.join(parent, 'seen-state.json');
  fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), '#!/bin/sh\ncat >/dev/null\n' +
    'cat "$(git rev-parse --git-common-dir)"/lagrange-corpus-continuation/*/state.json > ' +
    `'${seen}'\nexit 19\n`);
  git(root, ['commit', '-am', 'install a gate that sees the keeper state, then refuses']);
  const head = git(root, ['rev-parse', 'HEAD']);
  t.throws(() => publishExactHead(root, {rerunOutstanding: 'fixed b'}, {queryCi: false}),
    new RegExp(`no retained evidence to re-run for ${head}`, 'u'));
  t.equal(fs.existsSync(seen), false, 'refused by name before the gate');
  const unit = path.join(path.resolve(root, git(root, ['rev-parse', '--git-common-dir'])),
    'lagrange-corpus-continuation', `${head}-0123456789abcdef`);
  fs.mkdirSync(unit, {recursive: true});
  fs.writeFileSync(path.join(unit, 'state.json'), JSON.stringify({sha: head}));
  t.throws(() => publishExactHead(root, {rerunOutstanding: 'fixed b'}, {queryCi: false}),
    /pre-push failed/u);
  t.equal(JSON.parse(fs.readFileSync(seen, 'utf8')).rerunRequest.reason, 'fixed b',
    'the gate of this invocation saw the request');
  t.equal(JSON.parse(fs.readFileSync(path.join(unit, 'state.json'), 'utf8')).rerunRequest,
    undefined, 'the refused publish withdrew it: no later run can fire it');
  t.end();
});

// Verif-3 Finding 2: when gateExactHead observes a checkout mutation or broken
// dependency link (whether the inner hook exited 0 or non-zero), it moves
// every retained unit for that SHA aside (`replaced-*`) so a dirty-checkout or
// broken-link run can never be continued to green.
tap.test('gateExactHead invalidates retained units on dirty checkout or broken link', (t) => {
  for (const [label, hookBody, errorPattern] of [
    ['dirty checkout with red hook', 'cat >/dev/null\necho dirty >> tracked.txt\nexit 1',
      /pre-push failed/u],
    ['dirty checkout with green hook', 'cat >/dev/null\necho dirty >> tracked.txt\nexit 0',
      /mutated the exact-HEAD worktree/u],
    ['broken dependency link with red hook', 'cat >/dev/null\nrm data && mkdir data\nexit 1',
      /pre-push failed/u],
    ['broken dependency link with green hook', 'cat >/dev/null\nrm data && mkdir data\nexit 0',
      /mutated the temporary dependency link/u],
  ]) {
    const {root, parent} = fixture();
    t.teardown(() => fs.rmSync(parent, {recursive: true, force: true}));
    fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), `#!/bin/sh\n${hookBody}\n`);
    fs.chmodSync(path.join(root, '.githooks', 'pre-push'), 0o755);
    git(root, ['commit', '-am', `install hook: ${label}`]);
    const head = git(root, ['rev-parse', 'HEAD']);
    const retentionParent = path.join(root, '.git', 'lagrange-corpus-continuation');
    const unit = path.join(retentionParent, `${head}-0123456789abcdef`);
    fs.mkdirSync(unit, {recursive: true});
    fs.writeFileSync(path.join(unit, 'state.json'), JSON.stringify({sha: head, retainedAt: 1}));
    t.throws(() => publishExactHead(root, {}, {queryCi: false}), errorPattern, label);
    const entries = fs.readdirSync(retentionParent);
    t.equal(entries.some((entry) => entry.startsWith(`${head}-`)), false,
      `${label}: active retained unit must be invalidated`);
    t.equal(entries.some((entry) => entry.startsWith(`replaced-${head}-`)), true,
      `${label}: invalidated unit moved aside to replaced-*`);
  }
  t.end();
});
