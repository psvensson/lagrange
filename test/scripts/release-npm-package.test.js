import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  verifyConsumerNegativeControls,
} from '../../scripts/npm-runtime-smoke.js';
import {
  DRY_RUN_HOST_ID,
  RELEASE_OUTCOME,
  buildInstalledDryRunInvocation,
  buildIsolatedConsumerEnv,
  classifyRegistryState,
  describePublishMismatch,
  launchInstalledRuntimeWithoutAmbientHostIdentity,
  normalizeRepositoryUrl,
  publishNpmPackage,
  releaseChannel,
  validatePackageStructure,
  validateWorkspaceManifest,
  verifyTarballIdentity,
  withoutAmbientHostIdentity,
} from '../../scripts/release-npm-package.js';

const VERSION = '0.1.0';
const INTEGRITY = 'sha512-candidate';
const GIT_HEAD = '0123456789012345678901234567890123456789';
const REPOSITORY_URL = 'https://github.com/psvensson/lagrange';

function createCandidate() {
  return {
    gitHead: GIT_HEAD,
    integrity: INTEGRITY,
    manifest: {
      name: 'lagrange-server',
      version: VERSION,
      repository: {url: `${REPOSITORY_URL}.git`},
    },
  };
}

function createRegistryMetadata(overrides = {}) {
  const version = {
    gitHead: GIT_HEAD,
    dist: {integrity: INTEGRITY},
    ...overrides.version,
  };
  return {
    repository: {url: `git+${REPOSITORY_URL}.git`},
    versions: {[VERSION]: version},
    ...overrides.metadata,
  };
}

describe('npm release registry decisions', () => {
  it('normalizes npm repository URL variants', () => {
    assert.equal(
      normalizeRepositoryUrl(`git+${REPOSITORY_URL}.git`),
      REPOSITORY_URL,
    );
  });

  it('allows an unclaimed name or an absent version', () => {
    const candidate = createCandidate();
    assert.equal(
      classifyRegistryState(candidate, null),
      RELEASE_OUTCOME.NAME_AVAILABLE,
    );
    assert.equal(
      classifyRegistryState(candidate, createRegistryMetadata({
        metadata: {versions: {}},
      })),
      RELEASE_OUTCOME.VERSION_ABSENT,
    );
  });

  it('rejects a package owned by another repository', () => {
    const metadata = createRegistryMetadata({
      metadata: {repository: {url: 'https://example.com/foreign/repo.git'}},
    });
    assert.equal(
      classifyRegistryState(createCandidate(), metadata),
      RELEASE_OUTCOME.OCCUPIED_FOREIGN,
    );
  });

  it('rejects immutable-version content and commit conflicts', () => {
    const candidate = createCandidate();
    assert.equal(
      classifyRegistryState(candidate, createRegistryMetadata({
        version: {dist: {integrity: 'sha512-other'}},
      })),
      RELEASE_OUTCOME.VERSION_CONTENT_CONFLICT,
    );
    assert.equal(
      classifyRegistryState(candidate, createRegistryMetadata({
        version: {gitHead: 'ffffffffffffffffffffffffffffffffffffffff'},
      })),
      RELEASE_OUTCOME.VERSION_COMMIT_CONFLICT,
    );
  });

  it('recognizes a safe rerun of the exact artifact and commit', () => {
    assert.equal(
      classifyRegistryState(createCandidate(), createRegistryMetadata()),
      RELEASE_OUTCOME.ALREADY_PUBLISHED_MATCH,
    );
  });
});

describe('release channel', () => {
  it('sends a prerelease to next and a release to latest, and refuses the rest', () => {
    assert.deepEqual(releaseChannel('0.2.4'),
      {channel: 'release', distTag: 'latest', prerelease: false});
    assert.deepEqual(releaseChannel('0.2.4-rc.0'),
      {channel: 'prerelease', distTag: 'next', prerelease: true});
    assert.deepEqual(releaseChannel('1.0.0-beta.12'),
      {channel: 'prerelease', distTag: 'next', prerelease: true});
    for (const bad of ['v0.2.4', '0.2', '0.2.4+build', '', '01.2.4', '0.02.4', '0.2.4-01']) {
      assert.throws(() => releaseChannel(bad), /not a release or prerelease semver/u,
        `${JSON.stringify(bad)} must be refused, never defaulted to latest`);
    }
  });
});

describe('publish mismatch verdicts carry npm output', () => {
  it('types a clean exit that published nothing, and quotes npm', () => {
    const verdict = describePublishMismatch(RELEASE_OUTCOME.VERSION_ABSENT, {
      status: 0,
      stdout: '+ lagrange-server@0.2.4-rc.0\n',
      stderr: 'npm notice Publishing to https://registry.npmjs.org/ with tag next',
    });
    assert.equal(verdict.outcome, RELEASE_OUTCOME.PUBLISH_EXITED_WITHOUT_VERSION);
    assert.match(verdict.message, /VERSION_ABSENT/u);
    assert.match(verdict.message, /npm said: /u);
    assert.match(verdict.message, /with tag next/u,
      'npm\'s own words are the only explanation of a zero exit with no version');
  });

  it('types a publish npm says it is still processing as pending, not as absent', () => {
    // npm's own closing line for a provenance-signed publish; the registry
    // is working, and the release must not be called a non-publication.
    const pending = describePublishMismatch(RELEASE_OUTCOME.VERSION_ABSENT, {
      status: 0,
      stdout: '+ lagrange-server@0.2.4-rc.1\n',
      stderr: 'npm notice Your package is being processed and may take a few minutes to become available.',
    });
    assert.equal(pending.outcome, RELEASE_OUTCOME.PUBLISH_ACCEPTED_PENDING_AVAILABILITY);
    assert.match(pending.message, /being processed/u);
  });

  it('keeps the conflict outcome for any other mismatch and says when npm was silent', () => {
    const conflict = describePublishMismatch(
      RELEASE_OUTCOME.VERSION_CONTENT_CONFLICT, {status: 0, stdout: '', stderr: ''});
    assert.equal(conflict.outcome, RELEASE_OUTCOME.PARTIAL_RELEASE_CONFLICT);
    assert.match(conflict.message, /npm printed nothing/u);
    const absentAfterFailure = describePublishMismatch(
      RELEASE_OUTCOME.VERSION_ABSENT, {status: 1, stderr: 'npm ERR! 403'});
    assert.equal(absentAfterFailure.outcome, RELEASE_OUTCOME.PARTIAL_RELEASE_CONFLICT,
      'a non-zero exit is not the silent case');
  });
});

describe('workspace manifest and Dockerfile hardening (Q06/Q07/Q15)', () => {
  it('validates the workspace manifest and rejects missing wit/ or componentize-js', async () => {
    const manifest = await validateWorkspaceManifest();
    assert.ok(manifest.files.includes('wit/'));
    assert.ok(manifest.dependencies['@bytecodealliance/componentize-js']);
    assert.equal(manifest.dependencies['blessed-contrib'], undefined);

    const mockLock = {
      name: 'lagrange-server',
      packages: {'': {name: 'lagrange-server', version: manifest.version}},
    };
    assert.throws(
      () => validatePackageStructure(
        {...manifest, files: ['src/']},
        mockLock,
      ),
      /package\.json files must explicitly include wit\//u,
    );
    assert.throws(
      () => validatePackageStructure(
        {
          ...manifest,
          dependencies: {
            ...manifest.dependencies,
            '@bytecodealliance/componentize-js': undefined,
          },
        },
        mockLock,
      ),
      /package\.json dependencies must include @bytecodealliance\/componentize-js/u,
    );
  });

  it('requires non-root execution (USER 10001:10001) and wit/ in Dockerfile', () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)), '..', '..',
    );
    const dockerfile = fs.readFileSync(
      path.join(repoRoot, 'Dockerfile'),
      'utf8',
    );
    assert.match(dockerfile, /^ENV DATA_DIR=\/data$/mu);
    assert.match(dockerfile, /^USER 10001:10001$/mu);
    assert.match(dockerfile, /^COPY wit\/ \.\/wit\/$/mu);
    assert.match(dockerfile, /COPY --from=builder --chown=10001:10001 \/data \/data/u);
  });

  it('isolates consumer HOME, XDG, npm cache and strips NODE_PATH and ambient env vars', () => {
    const isolated = buildIsolatedConsumerEnv('/tmp/isolated-root', {
      PATH: '/usr/bin',
      HOME: '/home/real-user',
      NODE_PATH: '/repo/node_modules',
      NODE_OPTIONS: '--inspect',
      NODE_ENV: 'test',
      NODE_HOST_ID: 'ambient-host',
      LAGRANGE_HOST_ID: 'ambient-lagrange',
      LAGRANGE_TEST_MODE: '1',
      NPM_CONFIG_REGISTRY: 'https://override.invalid',
      npm_package_name: 'ambient',
      INIT_CWD: '/repo',
      PARTITION_DEFAULT_REPLICA_COUNT: '1',
      ADMIN_WS_HOST: '0.0.0.0',
      ADMIN_ALLOW_INSECURE_EXTERNAL_BIND: 'true',
      FORMATION_DECLARED_HOST_COUNT: '5',
      REST_API_PORT: '9999',
      NODE_ADDRESS: 'ambient:8080',
      RAFT_ELECTION_TIMEOUT_MS: '500',
      NPM_TOKEN: 'secret-token',
      NODE_AUTH_TOKEN: 'secret-auth-token',
      ADMIN_WS_PORT: '9998',
      TRANSPORT_PORT: '9997',
      PGPORT: '5432',
      PGHOST: 'pg.ambient.local',
    });
    assert.equal(isolated.PATH, '/usr/bin');
    assert.equal(isolated.HOME, path.join('/tmp/isolated-root', 'home'));
    assert.equal(isolated.XDG_CONFIG_HOME, path.join('/tmp/isolated-root', 'xdg-config'));
    assert.equal(isolated.XDG_CACHE_HOME, path.join('/tmp/isolated-root', 'xdg-cache'));
    assert.equal(isolated.XDG_DATA_HOME, path.join('/tmp/isolated-root', 'xdg-data'));
    assert.equal(isolated.npm_config_cache, path.join('/tmp/isolated-root', 'npm-cache'));
    for (const stripped of [
      'NODE_PATH', 'NODE_OPTIONS', 'NODE_ENV', 'NODE_HOST_ID', 'LAGRANGE_HOST_ID',
      'LAGRANGE_TEST_MODE', 'NPM_CONFIG_REGISTRY', 'npm_package_name', 'INIT_CWD',
      'PARTITION_DEFAULT_REPLICA_COUNT', 'ADMIN_WS_HOST', 'ADMIN_ALLOW_INSECURE_EXTERNAL_BIND',
      'FORMATION_DECLARED_HOST_COUNT', 'REST_API_PORT', 'NODE_ADDRESS', 'RAFT_ELECTION_TIMEOUT_MS',
      'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'ADMIN_WS_PORT', 'TRANSPORT_PORT', 'PGPORT', 'PGHOST',
    ]) {
      assert.equal(stripped in isolated, false, `${stripped} must be stripped`);
    }
  });

  it('rejects timeout, signal kill, or unrelated error text in CLI negative controls', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-neg-ctrl-'));
    t.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));
    const baseOpts = {
      lagrangeBin: '/consumer/node_modules/.bin/lagrange',
      temporaryRoot: tmpRoot,
      installDirectory: tmpRoot,
      env: {PATH: '/usr/bin'},
      dryRunArgs: ['--dry-run', '--data-dir', path.join(tmpRoot, 'data')],
      hostId: DRY_RUN_HOST_ID,
      createError: (msg) => new Error(msg),
    };
    const validRun = (_cmd, _args, opts) => (
      opts.env.NODE_HOST_ID ?
        {status: 1, signal: null, stdout: '', stderr: 'Data directory is not writable: ENOTDIR'} :
        {status: 1, signal: null, stdout: '', stderr: 'set NODE_HOST_ID to continue'}
    );
    const ok = await verifyConsumerNegativeControls({...baseOpts, run: validRun});
    assert.deepEqual(ok, {missingHostIdRefused: true, unwritableDataDirRefused: true});

    await assert.rejects(
      () => verifyConsumerNegativeControls({
        ...baseOpts,
        run: () => ({status: null, signal: 'SIGTERM', stdout: '', stderr: 'NODE_HOST_ID'}),
      }),
      /NODE_HOST_ID refusal/u,
    );
    await assert.rejects(
      () => verifyConsumerNegativeControls({
        ...baseOpts,
        run: () => ({status: 1, signal: null, stdout: '', stderr: 'unrelated syntax error'}),
      }),
      /NODE_HOST_ID refusal/u,
    );
    await assert.rejects(
      () => verifyConsumerNegativeControls({
        ...baseOpts,
        run: (_cmd, _args, opts) => (
          opts.env.NODE_HOST_ID ?
            {status: null, signal: 'SIGKILL', stdout: '', stderr: 'not writable'} :
            {status: 1, signal: null, stdout: '', stderr: 'NODE_HOST_ID'}
        ),
      }),
      /unwritable --data-dir refusal/u,
    );
  });

  it('rejects missing packaged files, version/gitHead/integrity mismatches on candidate tarballs', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-tarball-neg-'));
    t.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

    const buildFakeTarball = (name, files) => {
      const stage = path.join(tmpRoot, `${name}-stage`);
      for (const [rel, content] of Object.entries(files)) {
        const dest = path.join(stage, rel);
        fs.mkdirSync(path.dirname(dest), {recursive: true});
        fs.writeFileSync(dest, content);
      }
      const tgz = path.join(tmpRoot, `${name}.tgz`);
      execFileSync('tar', ['-czf', tgz, '-C', stage, 'package']);
      return tgz;
    };

    const manifest = JSON.stringify({
      name: 'lagrange-server',
      version: VERSION,
      gitHead: GIT_HEAD,
    });
    const fullFiles = {
      'package/package.json': manifest,
      'package/src/public-api.js': 'export const VERSION = "0.1.0";\n',
      'package/src/sea-entry.js': 'export {};\n',
      'package/wit/world.wit': 'package lagrange:test;\n',
      'package/vendor/raft-rs-wasm/pkg/raft_wasm_bg.wasm': 'wasm-bytes',
    };
    const goodTgz = buildFakeTarball('good', fullFiles);
    const verified = await verifyTarballIdentity(goodTgz, {version: VERSION, gitHead: GIT_HEAD});
    assert.equal(verified.manifest.version, VERSION);
    await verifyTarballIdentity(goodTgz, {integrity: verified.integrity});

    await assert.rejects(
      () => verifyTarballIdentity(goodTgz, {version: '9.9.9'}),
      /does not match 9\.9\.9/u,
    );
    await assert.rejects(
      () => verifyTarballIdentity(goodTgz, {integrity: 'sha512-wrong'}),
      /does not match sha512-wrong/u,
    );
    await assert.rejects(
      () => publishNpmPackage(goodTgz, GIT_HEAD, VERSION, 'sha512-tampered'),
      (error) => error.code === RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID &&
        /retired/u.test(error.message),
    );
    await assert.rejects(
      () => publishNpmPackage({tarball: goodTgz, authorizedVersion: VERSION}),
      (error) => error.code === RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID &&
        /retired/u.test(error.message),
    );
    await assert.rejects(
      () => publishNpmPackage({sha: GIT_HEAD, bundleDir: tmpRoot}),
      (error) => error.code === RELEASE_OUTCOME.AUTHORIZATION_REFUSED &&
        /requires --authorize-version/u.test(error.message),
    );
    await assert.rejects(
      () => publishNpmPackage({authorizedVersion: VERSION, bundleDir: tmpRoot}),
      (error) => error.code === RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID &&
        /requires --sha/u.test(error.message),
    );
    await assert.rejects(
      () => publishNpmPackage({authorizedVersion: VERSION, sha: GIT_HEAD}),
      (error) => error.code === RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID &&
        /requires --bundle-dir/u.test(error.message),
    );

    const missingWitFiles = {...fullFiles};
    delete missingWitFiles['package/wit/world.wit'];
    const badTgz = buildFakeTarball('missing-wit', missingWitFiles);
    await assert.rejects(
      () => verifyTarballIdentity(badTgz, {version: VERSION}),
      /missing required packaged file: package\/wit\/world\.wit/u,
    );
  });

  it('provides explicit host identity and strips ambient NODE_HOST_ID in installed verification', () => {
    const ambientEnv = {
      PATH: '/usr/bin',
      NODE_HOST_ID: 'ambient-controller-host',
      LAGRANGE_HOST_ID: 'ambient-lagrange-host',
    };
    const sanitized = withoutAmbientHostIdentity(ambientEnv);
    assert.equal(sanitized.PATH, '/usr/bin');
    assert.equal('NODE_HOST_ID' in sanitized, false);
    assert.equal('LAGRANGE_HOST_ID' in sanitized, false);

    const dryRun = buildInstalledDryRunInvocation(
      '/consumer/node_modules/.bin/lagrange',
      '/tmp/verify-root',
      '/consumer',
      ambientEnv,
    );
    assert.deepEqual(dryRun.args, [
      '--dry-run',
      '--data-dir',
      path.join('/tmp/verify-root', 'data'),
    ]);
    assert.equal(dryRun.options.cwd, '/consumer');
    assert.equal(dryRun.options.env.NODE_HOST_ID, DRY_RUN_HOST_ID);
    assert.equal('LAGRANGE_HOST_ID' in dryRun.options.env, false);

    let capturedSpawn = null;
    launchInstalledRuntimeWithoutAmbientHostIdentity(
      process.execPath,
      ['/consumer/.lagrange-runtime-smoke.mjs', '{}'],
      {cwd: '/consumer', env: ambientEnv},
      (command, args, options) => {
        capturedSpawn = {command, args, options};
        return {pid: 12345};
      },
    );
    assert.ok(capturedSpawn);
    assert.equal('NODE_HOST_ID' in capturedSpawn.options.env, false);
    assert.equal('LAGRANGE_HOST_ID' in capturedSpawn.options.env, false);

    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)), '..', '..',
    );
    const consumerSource = fs.readFileSync(
      path.join(repoRoot, 'scripts', 'npm-runtime-smoke-consumer.js'),
      'utf8',
    );
    assert.match(consumerSource, /const HOST_ID = 'npm-runtime-smoke-host';/u);
    assert.match(consumerSource, /node: \{id: NODE_ID, hostId: HOST_ID, restApiPort: ports\[0\], wsPort: ports\[2\]\}/u);
  });
});
