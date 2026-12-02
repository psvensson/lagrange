import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  receiptVerdicts,
  verifyDockerHubOverview,
} from '../../scripts/checks/release-publication-receipt.js';

const SAMPLE_CHANGELOG = [
  '# Changelog',
  '',
  '## [0.2.7] — 2026-10-28',
  '',
  '### Fixed',
  '- 0.2.7 fix.',
  '',
  '## [0.2.6] — 2026-09-20',
  '',
  '### Added',
  '- 0.2.6 feature.',
  '',
  '## [0.2.5] — 2026-08-15',
  '',
  '### Added',
  '- 0.2.5 feature.',
].join('\n');

test('verifyDockerHubOverview succeeds with target version and no newer versions', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.6 — 2026-09-20',
    '',
    'Features of 0.2.6.',
    '',
    '### 0.2.5 — 2026-08-15',
    '',
    'Features of 0.2.5.',
  ].join('\n');

  const result = verifyDockerHubOverview({
    content,
    targetVersion: '0.2.6',
    changelogText: SAMPLE_CHANGELOG,
  });
  assert.equal(result.valid, true);
  assert.equal(result.version, '0.2.6');
});

test('verifyDockerHubOverview throws when file is empty or whitespace', () => {
  assert.throws(
    () => verifyDockerHubOverview({content: '', targetVersion: '0.2.6'}),
    /file is empty/u,
  );
  assert.throws(
    () => verifyDockerHubOverview({content: '   \n  ', targetVersion: '0.2.6'}),
    /file is empty/u,
  );
});

test('verifyDockerHubOverview throws when target version heading is missing', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.5 — 2026-08-15',
    '',
    'Features of 0.2.5.',
  ].join('\n');

  assert.throws(
    () => verifyDockerHubOverview({
      content,
      targetVersion: '0.2.6',
      changelogText: SAMPLE_CHANGELOG,
    }),
    /missing target version heading/u,
  );
});

test('verifyDockerHubOverview throws when overview leaks newer changelog version', () => {
  const content = [
    '# Docker Hub Overview',
    '',
    '### 0.2.7 — 2026-10-28',
    '',
    'Leaked 0.2.7 content.',
    '',
    '### 0.2.6 — 2026-09-20',
    '',
    'Features of 0.2.6.',
  ].join('\n');

  assert.throws(
    () => verifyDockerHubOverview({
      content,
      targetVersion: '0.2.6',
      changelogText: SAMPLE_CHANGELOG,
    }),
    /leaks newer version: 0\.2\.7/u,
  );
});

test('receiptVerdicts with dockerHubOverview option checks overview file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-test-'));
  const overviewFile = path.join(tmpDir, 'DOCKERHUB.md');
  fs.writeFileSync(
    overviewFile,
    '# Overview\n\n### 0.2.6\nValid target version.\n',
  );

  const verdicts = receiptVerdicts(undefined, {
    dockerHubOverview: overviewFile,
    targetVersion: '0.2.6',
  });
  const overviewRow = verdicts.rows.find((r) => r.name === 'dockerhub-overview');
  assert.ok(overviewRow, 'includes dockerhub-overview row');
  assert.equal(overviewRow.published, true);

  const failingVerdicts = receiptVerdicts(undefined, {
    dockerHubOverview: overviewFile,
    targetVersion: '0.9.9',
  });
  const failingRow = failingVerdicts.rows.find((r) => r.name === 'dockerhub-overview');
  assert.ok(failingRow);
  assert.equal(failingRow.published, false);
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('receiptVerdicts enforces distinct verifiedCandidate dockerImageId vs registry manifest digest', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-binding-'));
  fs.mkdirSync(path.join(tmpRoot, 'data/releases'), {recursive: true});
  const baseReceipt = {
    schema: 'release-publication-receipt/1',
    tag: 'v0.4.3',
    version: '0.4.3',
    verifiedCandidate: {
      npmTarballSha512: 'sha512-valid==',
      dockerImageId: `sha256:${'a'.repeat(64)}`,
    },
    published: {
      npm: {published: true},
      docker: {published: true, digest: `sha256:${'b'.repeat(64)}`},
      helm: {published: true},
      github: {published: true},
    },
  };
  fs.writeFileSync(
    path.join(tmpRoot, 'data/releases/v0.4.3.json'),
    JSON.stringify(baseReceipt),
  );
  const valid = receiptVerdicts(tmpRoot);
  assert.equal(valid.rows.every((r) => r.published), true);

  const conflated = {
    ...baseReceipt,
    verifiedCandidate: {
      ...baseReceipt.verifiedCandidate,
      dockerImageId: baseReceipt.published.docker.digest,
    },
  };
  fs.writeFileSync(
    path.join(tmpRoot, 'data/releases/v0.4.3.json'),
    JSON.stringify(conflated),
  );
  const invalid = receiptVerdicts(tmpRoot);
  assert.equal(invalid.rows.every((r) => r.published), false);
  fs.rmSync(tmpRoot, {recursive: true, force: true});
});
