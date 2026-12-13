import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {CHECKED_FILE_PATHS, checkCurrentCapabilities} from
  '../../scripts/check-current-capabilities.js';

import {generate, renderCurrentCapabilitiesDocument} from
  '../../scripts/generate-current-capabilities-doc.js';

const TEMP_PREFIX = 'current-capabilities-';
const FIXTURE_PATHS = CHECKED_FILE_PATHS;

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  for (const relativePath of FIXTURE_PATHS) {
    const destination = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.copyFileSync(path.join(process.cwd(), relativePath), destination);
  }
  return root;
}

test('current capabilities match implementation owners', () => {
  assert.equal(checkCurrentCapabilities().valid, true);
});

test('current capabilities detect a stale generated document', () => {
  const fixtureRoot = createFixture();
  try {
    fs.appendFileSync(
      path.join(fixtureRoot, 'docs/current-capabilities-and-limitations.md'),
      '\nstale\n',
      'utf8',
    );
    const result = checkCurrentCapabilities(fixtureRoot);
    assert.equal(result.valid, false);
    assert.match(result.problems.join('\n'), /stale/iu);
  } finally {
    fs.rmSync(fixtureRoot, {recursive: true, force: true});
  }
});

test('a regenerated sequential-only declaration loses the current grouped-call contract', () => {
  const fixtureRoot = createFixture();
  try {
    const declarationPath = path.join(fixtureRoot, 'docs/current-capabilities.json');
    const capabilities = JSON.parse(fs.readFileSync(declarationPath, 'utf8'));
    capabilities.callExecution.nestedCallsPerRequest = 'bounded_sequential_calls';
    fs.writeFileSync(declarationPath, JSON.stringify(capabilities));
    fs.writeFileSync(
      path.join(fixtureRoot, 'docs/current-capabilities-and-limitations.md'),
      generate(fixtureRoot),
    );
    const result = checkCurrentCapabilities(fixtureRoot);
    assert.equal(result.valid, false);
    assert.match(result.problems.join('\n'), /successor contract/u);
  } finally {
    fs.rmSync(fixtureRoot, {recursive: true, force: true});
  }
});

test('a top-level helper cannot stand in for the scoped Fetch client', () => {
  const root = createFixture();
  try {
    const entryPath = path.join(root, 'src/service/service-entry-generator.js');
    const original = fs.readFileSync(entryPath, 'utf8');
    const modified = original.replace(
      /(lagrange: Object\.freeze\(\{[^}]*?)fanOut: fanOutOperation,/u, '$1',
    );
    assert.notEqual(modified, original);
    assert.ok(modified.includes('fanOut: fanOutOperation'));
    fs.writeFileSync(entryPath, modified);
    assert.match(checkCurrentCapabilities(root).problems.join('\n'), /successor contract/u);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('current capabilities detect drift in partition routing and raft-rs source owners', () => {
  const driftCases = [
    ['src/partition/partition-service-core-base.js',
      'createRaftRsOperationPort(request)',
      /replication capability fields contradict the active snapshot path/u],
    ['src/partition/partition-snapshot-cadence.js',
      'compactRaftRsCommittedEntries(',
      /replication capability fields contradict the active snapshot path/u],
    ['src/partition/partition-snapshot-cadence.js',
      'const COMPACTABLE_CONTROL_PLANE_PARTITION_IDS = Object.freeze(',
      /replication capability fields contradict the active snapshot path/u],
    ['src/partition/partition-snapshot-cadence.js',
      'BYTE_THRESHOLD_BYTES: 16 * CADENCE_MIB',
      /raft-rs recovery cadence declaration contradicts source thresholds/u],
    ['src/message-group/message-group-consensus-port.js',
      'const MESSAGE_GROUP_COMPACTION_DEFAULT = Object.freeze(',
      /replication capability fields contradict the active snapshot path/u],
    ['src/partition/partition-boundary-representation.js',
      'export function resolveDeclaredPrimaryKeyColumns(',
      /partition-routing limitations lost their current architecture evidence/u],
  ];
  for (const [relativePath, marker, expectedError] of driftCases) {
    const fixtureRoot = createFixture();
    try {
      const sourcePath = path.join(fixtureRoot, relativePath);
      const source = fs.readFileSync(sourcePath, 'utf8');
      assert.ok(source.includes(marker), `missing source marker: ${relativePath}`);
      fs.writeFileSync(
        sourcePath, source.replace(marker, '__test_owner_drift__'), 'utf8',
      );
      const result = checkCurrentCapabilities(fixtureRoot);
      assert.equal(result.valid, false, relativePath);
      assert.match(result.problems.join('\n'), expectedError);
    } finally {
      fs.rmSync(fixtureRoot, {recursive: true, force: true});
    }
  }
});

test('generated public service status exposes one runtime-neutral API', () => {
  const document = generate();
  assert.match(
    document, /Managed WASM execution: \*\*Genuine WASI component Cell\*\*/u,
  );
  assert.match(document, /one service API across execution providers/iu);
  assert.match(document, /Execution provider/iu);
  assert.doesNotMatch(document, /native_js|JavaScript-envelope|legacy callback/iu);
});

test('managed WASM summary follows the portability status', () => {
  const capabilities = JSON.parse(fs.readFileSync(
    'docs/current-capabilities.json', 'utf8',
  ));
  const portability = JSON.parse(fs.readFileSync(
    'docs/service-portability-capabilities.json', 'utf8',
  ));
  portability.runtimes.wasm_component.managedExecution = 'unsupported';
  const document = renderCurrentCapabilitiesDocument(capabilities, portability);
  assert.match(document, /Managed WASM execution: \*\*Unsupported\*\*/u);
  assert.doesNotMatch(document, /Managed WASM execution: \*\*Genuine/u);
});
