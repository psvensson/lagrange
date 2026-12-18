import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {test} from '../../src/test-helpers/tap.js';

const RELEASE_WORKFLOW = '.github/workflows/release.yml';
const FULL_GATE_WORKFLOW = '.github/workflows/full-gate.yml';
const RELEASE_PROOF = 'scripts/run-release-proof.js';
const CANDIDATE_BUNDLE = 'scripts/release/candidate-bundle.js';
const CHANNEL_RECONCILER = 'scripts/release/channel-reconciler.js';
const TAIL_MANIFEST = 'test/manifests/project-hardening-proof-release-tail-manifest.json';

function read(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

test('tag publication consumes durable exact-head source and artifact proofs instead of rebuilding', (t) => {
  const release = read(RELEASE_WORKFLOW);
  const bundle = read(CANDIDATE_BUNDLE);
  const reconciler = read(CHANNEL_RECONCILER);
  t.match(release, /runs-on: ubuntu-24\.04/u,
    'publication is GitHub-hosted for npm OIDC');
  t.match(release, /proof-authority\.js check release-full-v1/u,
    'tag publication asks the durable source proof authority');
  t.match(release, /proof-authority\.js check release-artifact-v1/u,
    'tag publication asks the durable artifact proof authority');
  t.match(release, /proof-authority\.js record release-artifact-v1/u,
    'pre-tag prepare records the durable artifact proof after bundle upload');
  t.notMatch(release, /npm run check:release/u,
    'tag publication never repeats the whole-system proof');
  t.notMatch(release, /self-hosted, gcp/u,
    'artifact publication does not run on the GCP proof runner');
  const idxPrepare = release.indexOf('name: Check live publishability and prepare candidate bundle');
  const idxUpload = release.indexOf('name: Upload candidate bundle');
  const idxRecord = release.indexOf('name: Record durable artifact proof');
  const idxPublish = release.indexOf('name: Verify proofs and publish reconciled release');
  t.ok(idxPrepare > 0 && idxPrepare < idxUpload && idxUpload < idxRecord,
    'prepare qualifies bundle, uploads immutable artifact, then records release-artifact-v1');
  t.ok(idxRecord < idxPublish,
    'post-tag publish runs after pre-tag prepare definition');
  t.match(release, /release-preflight\.js prepare/u,
    'prepare delegates single-pass artifact qualification to release-preflight.js');
  t.match(release, /release-preflight\.js publish/u,
    'tag publish delegates verified byte reconciliation to release-preflight.js');
  t.match(bundle, /scripts\/release-docker-smoke\.js/u,
    'candidate bundle qualifies the Docker image with the canonical non-root harness');
  t.match(bundle, /sha512IntegrityFile/u,
    'candidate bundle binds exact verified npm tarball SHA-512 integrity');
  t.match(bundle, /DOCKER_IDENTITY_MISMATCH/u,
    'candidate bundle verifies loaded OCI image ID and RootFS without rebuild');
  t.match(reconciler, /reconcileNpmChannel[\s\S]*reconcileDockerChannel[\s\S]*reconcileGitHubChannel/u,
    'npm remains the first irreversible registry mutation followed by Docker and GitHub Release');
  t.match(release, /release-publishability\/\*\*/u,
    'pre-tag publication checks have their own exact-SHA ref');
  t.end();
});

test('full gate reuses durable proof and only wakes GCP for an unproven SHA', (t) => {
  const fullGate = read(FULL_GATE_WORKFLOW);
  t.match(fullGate, /require_publishability:/u,
    'publishability is checked before proof work');
  t.match(fullGate, /resolve_proof:/u,
    'durable proof is resolved before the runner decision');
  t.match(fullGate, /needs: resolve_proof/u,
    'runner wake depends on proof resolution');
  t.match(fullGate, /needs\.resolve_proof\.outputs\.proven != 'true'/u,
    'a proven SHA does not wake GCP');
  t.match(fullGate, /proof-authority\.js check release-full-v1/u,
    'proof lookup uses the single proof authority');
  t.match(fullGate, /proof-authority\.js record release-full-v1/u,
    'a successful missing proof is recorded durably');
  t.match(fullGate, /name: release-execution-report/u,
    'the gate hands its execution report to the recorder');
  t.match(fullGate, /record release-full-v1 "\$GITHUB_SHA" \\\n\s+--report /u,
    'the receipt is recorded only from the validated execution report');
  t.match(fullGate, /release-publishability\//u,
    'fresh external publishability still gates the expensive proof');
  t.match(fullGate, /node scripts\/run-release-proof\.js/u,
    'an unproven SHA runs the single-pass proof');
  t.end();
});

test('release proof is single-pass and hardening tail contains only unique work', (t) => {
  const proof = read(RELEASE_PROOF);
  const manifest = JSON.parse(read(TAIL_MANIFEST));
  t.match(proof, /'run', 'test:static'/u, 'static proof runs explicitly');
  t.match(proof, /'run', 'model:contracts'/u, 'model contracts run explicitly');
  t.match(proof, /'run', 'test:all'/u, 'complete CI corpus is executed explicitly once');
  t.match(proof, /'run', 'test:chart:endpoint-sync'/u, 'chart endpoint sync runs explicitly');
  t.match(proof, /PROOF\.CORPUS_FULL/u,
    'an exact-SHA whole-corpus receipt is reused instead of rerunning test:all');
  const ids = manifest.commands.map((command) => command.id);
  t.same(ids, [
    'focused-contracts',
    'owner-debt-report-inputs',
    'golden-capability-guard-scenarios',
  ]);
  const serialized = JSON.stringify(manifest);
  t.notMatch(serialized, /test:static/u);
  t.notMatch(serialized, /model:contracts/u);
  t.notMatch(serialized, /test:fast/u);
  t.end();
});

test('release.yml installs dependencies before proof resolution and bare CI proof entrypoints need no node_modules', (t) => {
  const release = read(RELEASE_WORKFLOW);
  const jobStart = release.indexOf('\n  release:\n');
  t.ok(jobStart > 0, 'release.yml defines the publish job under jobs.release');
  const releaseJob = release.slice(jobStart);
  const installAt = releaseJob.indexOf('npm ci');
  const resolveAt = releaseJob.indexOf('proof-authority.js check release-full-v1');
  t.ok(installAt > 0 && resolveAt > installAt,
    'release.yml publish job must install dependencies before resolving the release proof');

  // Prove that proof-authority.js and canary-corpus-needed.js load and run in a
  // bare checkout with zero node_modules (required by release.yml, full-gate.yml,
  // and full-corpus-canary.yml).
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-bare-proof-check-'));
  try {
    fs.writeFileSync(path.join(bare, 'package.json'), JSON.stringify({type: 'module'}));
    fs.cpSync('scripts', path.join(bare, 'scripts'), {recursive: true});
    fs.cpSync('src/diagnostics/source-fingerprint.js',
      path.join(bare, 'src/diagnostics/source-fingerprint.js'), {recursive: true});
    t.equal(fs.existsSync(path.join(bare, 'node_modules')), false,
      'bare directory has no node_modules');

    const proofCheck = execFileSync(
      process.execPath,
      [path.join(bare, 'scripts/proof-authority.js'), 'ref', 'release-full-v1', '0'.repeat(40)],
      {cwd: bare, encoding: 'utf8'},
    );
    t.match(proofCheck, /^refs\/lagrange-proofs\/release-full-v1\/0{40}/u,
      'proof-authority.js runs without node_modules');

    const artifactRefCheck = execFileSync(
      process.execPath,
      [path.join(bare, 'scripts/proof-authority.js'), 'ref', 'release-artifact-v1', '0'.repeat(40)],
      {cwd: bare, encoding: 'utf8'},
    );
    t.match(artifactRefCheck, /^refs\/lagrange-proofs\/release-artifact-v1\/0{40}/u,
      'proof-authority.js release-artifact-v1 runs without node_modules');

    const canaryCheck = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(path.join(bare, 'scripts/checks/canary-corpus-needed.js'))});`],
      {cwd: bare, encoding: 'utf8'},
    );
    t.equal(canaryCheck, '',
      'canary-corpus-needed.js imports cleanly without node_modules');
  } finally {
    fs.rmSync(bare, {recursive: true, force: true});
  }
  t.end();
});
