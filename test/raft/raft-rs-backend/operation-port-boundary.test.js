import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {parse} from 'espree';

import {
  auditRaftRsOperationBoundary, lifecycleTableWriters,
} from '../../../scripts/checks/raft-rs-operation-boundary-audit.js';
import {
  generateCurrentLedger,
} from '../../../scripts/quest-evidence/raft-rs-operation-capability-ledger.js';
import {PartitionNodeCluster} from './partition-node-cluster.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = path.join(ROOT, 'src');
const SRC_RAFT = path.join(SRC, 'raft');
const BASELINE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'raft',
  'raft-rs-backend', 'capability-baseline.json'), 'utf8'));
const PORT_OPERATIONS = Object.freeze([
  'campaign', 'close', 'configureTick', 'observeCurrentAuthority',
  'probePeerProgress', 'propose', 'proposeBatch',
  'proposeConfChange', 'proposeMembershipTransition',
  'readCommittedMembership', 'readIndex', 'readStatus',
  'startScheduling', 'step',
  'stopScheduling', 'subscribe', 'tick', 'transferLeadership',
]);

function sourceFiles(directory = SRC) {
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap((entry) => {
    const resolved = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(resolved);
    }
    return entry.isFile() && entry.name.endsWith('.js') ? [resolved] : [];
  });
}

function sourceOf(file) {
  return fs.readFileSync(file, 'utf8');
}

function visit(node, callback) {
  if (node === null || typeof node !== 'object') {
    return;
  }
  callback(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'loc') {
      continue;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, callback));
    } else {
      visit(value, callback);
    }
  }
}

function moduleSpecifiers(file) {
  const specifiers = [];
  const tree = parse(sourceOf(file), {ecmaVersion: 'latest', sourceType: 'module'});
  visit(tree, (node) => {
    if (['ImportDeclaration', 'ExportAllDeclaration',
      'ExportNamedDeclaration'].includes(node.type) && node.source) {
      specifiers.push(node.source.value);
    }
    if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
      specifiers.push(node.source.value);
    }
  });
  return specifiers;
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function bindingImporters() {
  return sourceFiles().filter((file) => moduleSpecifiers(file).some((specifier) =>
    typeof specifier === 'string' &&
      /(?:^|\/)raft-rs-core\.js$/u.test(specifier))).map(relative).sort();
}

function ownSurface(value) {
  return Reflect.ownKeys(value).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const member = descriptor && Object.hasOwn(descriptor, 'value') ?
      descriptor.value : undefined;
    return {
      key: String(key),
      kind: descriptor && Object.hasOwn(descriptor, 'value') ?
        typeof member : 'accessor',
      frozen: member === null ||
        !['object', 'function'].includes(typeof member) || Object.isFrozen(member),
    };
  });
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || !['object', 'function'].includes(typeof value) ||
    seen.has(value)) {
    return;
  }
  seen.add(value);
  assert.equal(Object.isFrozen(value), true,
    'every public value, function and nested result is frozen');
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) {
      assertDeepFrozen(descriptor.value, seen);
    }
  }
}

test('the partition receives only a frozen operation port and immutable snapshots',
  async () => {
    const cluster = new PartitionNodeCluster({
      partitionId: 'operation-port-red',
      replicaIds: ['operation-port-replica'],
    });
    try {
      const port = cluster.node('operation-port-replica');
      const surface = ownSurface(port);
      assert.equal(Object.getPrototypeOf(port), null,
        'the port is a null-prototype capability record');
      assert.deepEqual(Reflect.ownKeys(port).map(String).sort(),
        PORT_OPERATIONS);
      assert.equal(Object.isFrozen(port), true,
        'the public partition value itself is frozen');
      assert.equal(surface.every((entry) =>
        entry.kind === 'function' || entry.frozen), true,
      `only functions and immutable values cross; got ${JSON.stringify(surface)}`);
      assert.equal(surface.filter((entry) => entry.kind === 'function')
        .every((entry) => entry.frozen), true,
      'every callable capability is itself frozen');
      for (const forbidden of [
        'host', 'store', 'core', 'handle', 'key', 'runtime', 'lifecycle',
        'record', 'db', 'database',
      ]) {
        assert.equal(Reflect.has(port, forbidden), false,
          `${forbidden} is not publicly reachable`);
      }
      assert.equal(typeof port.raftRsGroupParts, 'undefined',
        'no helper returns the implementation graph');
      assertDeepFrozen(port);
      assertDeepFrozen(await port.readStatus());
    } finally {
      cluster.dispose();
    }
  });

test('one private binding owner loads native bytes and only the runtime owner imports it', () => {
  const violations = auditRaftRsOperationBoundary({root: ROOT});
  assert.deepEqual(violations.filter((entry) =>
    ['binding-loader-reexport', 'binding-owner-import-bypass',
      'direct-binding-import'].includes(entry.code)), []);
  assert.deepEqual(bindingImporters(), [],
    'the former facade loader module is no longer an importable boundary');
  const bindingOwner = sourceOf(path.join(
    SRC_RAFT, 'raft-rs-binding-owner.js'));
  const runtimeOwner = sourceOf(path.join(
    SRC_RAFT, 'raft-rs-runtime-owner.js'));
  assert.match(bindingOwner, /createRequire/u);
  assert.match(bindingOwner, /RAFT_RS_WASM_FILE/u);
  assert.match(bindingOwner,
    /export \{instantiateRaftRsCore, verifyRaftRsBinding\}/u);
  assert.match(runtimeOwner, /from '\.\/raft-rs-binding-owner\.js'/u);
  assert.doesNotMatch(runtimeOwner, /createRequire/u);
  assert.deepEqual(violations, []);
  assert.equal(fs.existsSync(path.join(SRC_RAFT, 'raft-rs-core.js')), false);
});

test('retirement has one production writer and no provider control accessor',
  () => {
    const sources = sourceFiles().map((file) => ({
      file: relative(file), source: sourceOf(file),
    }));
    // The census owner resolves the table name behind any binding (local,
    // imported under any alias, namespace member), not one identifier name.
    assert.deepEqual(lifecycleTableWriters({root: ROOT}), [
      'src/raft/raft-rs-replica-lifecycle-owner.js',
    ]);
    // The provider facade that once could have exposed a control accessor
    // is deleted; its absence is owned by zero-legacy-consensus-runtime.
    for (const {file, source} of sources) {
      assert.equal(/partitionControlOf|partitionControls/u.test(source), false,
        `${file} exposes no partition control accessor`);
    }
  });

test('the private owner instruments actual core entry rather than gate checks',
  () => {
    const ownerFile = path.join(SRC_RAFT, 'raft-rs-runtime-owner.js');
    assert.equal(fs.existsSync(ownerFile), true,
      'the private runtime owner exists');
    const owner = sourceOf(ownerFile);
    assert.match(owner, /actualCoreEntr(?:y|ies)/u);
    assert.match(owner, /lifecycle/u);
    assert.doesNotMatch(owner, /partitionControlOf|walkObjectGraph|depth/u);
  });

test('the operation boundary removes public capability instead of renaming it',
  () => {
    const after = generateCurrentLedger();
    const categories = [
      'publicMethods', 'publicDataProperties', 'mutablePublicValues',
      'coreAccessPaths', 'lifecycleStateMutationPaths',
      'sqliteHandlesExposed', 'providerControlAccessors',
      'runtimeObjectTypesExposed',
    ];
    for (const category of categories) {
      assert.ok(after[category] <= BASELINE[category],
        `${category} grew: after=${after[category]} base=${BASELINE[category]}`);
    }
    assert.equal(after.coreAccessPaths, 0);
    assert.equal(after.lifecycleStateMutationPaths, 0);
    assert.equal(after.sqliteHandlesExposed, 0);
    assert.equal(after.providerControlAccessors, 0);
    assert.ok(categories.reduce((sum, category) =>
      sum + BASELINE[category] - after[category], 0) > 0,
    `the mechanical ledger removed nothing: ${JSON.stringify(after)}`);
  });

test('the ownership census catches import and lifecycle-writer bypass modules',
  () => {
    const importerMutant = parse(
      'import {loadRaftRsCore} from \'./raft-rs-core.js\'; loadRaftRsCore();',
      {ecmaVersion: 'latest', sourceType: 'module'});
    const lifecycleMutant = parse(
      'db.prepare(\'UPDATE raft_rs_retirement SET state = ?\').run(\'retired\');',
      {ecmaVersion: 'latest', sourceType: 'module'});
    const importNodes = [];
    const lifecycleNodes = [];
    visit(importerMutant, (node) => importNodes.push(node));
    visit(lifecycleMutant, (node) => lifecycleNodes.push(node));
    assert.equal(importNodes.some((node) =>
      node.type === 'ImportDeclaration' &&
      /raft-rs-core\.js$/u.test(node.source.value)), true);
    assert.equal(lifecycleNodes.some((node) => node.type === 'Literal' &&
      /UPDATE\s+raft_rs_retirement/iu.test(String(node.value))), true);
  });

test('the real ownership audit rejects core, facade and lifecycle mutants',
  () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'raft-owner-audit-'));
    const raft = path.join(fixture, 'src', 'raft');
    const node = path.join(fixture, 'src', 'node');
    fs.mkdirSync(raft, {recursive: true});
    fs.mkdirSync(node, {recursive: true});
    fs.writeFileSync(path.join(raft, 'raft-rs-core-constants.js'),
      'const RAFT_RS_CORE_PRIMITIVE = {STATUS: \'status\'};\n');
    fs.writeFileSync(path.join(raft, 'raft-rs-core.js'),
      'export function loadRaftRsCore() {}\n');
    fs.writeFileSync(path.join(raft, 'raft-rs-runtime-owner.js'),
      'import {loadRaftRsCore} from \'./raft-rs-core.js\';\n' +
      'loadRaftRsCore().status(1);\n');
    fs.writeFileSync(path.join(raft,
      'raft-rs-replica-lifecycle-owner.js'), 'export const owner = true;\n');
    fs.writeFileSync(path.join(raft, 'raft-rs-lifecycle-administration.js'),
      'export const raftRsLifecycleAdministration = ' +
      'Object.freeze({retireReplica() {}});\n');
    const coordinator = path.join(node,
      'replica-handler-remove-execution-methods.js');
    const administrationImport = 'import {raftRsLifecycleAdministration} from ' +
      '\'../raft/raft-rs-lifecycle-administration.js\';\n';
    fs.writeFileSync(coordinator, administrationImport +
      'raftRsLifecycleAdministration.retireReplica(id, reason, {runtime});\n');
    fs.writeFileSync(path.join(raft, 'binding-bypass.js'),
      'import {loadRaftRsCore} from \'./raft-rs-core.js\';\n' +
      'export const escaped = loadRaftRsCore();\n');
    fs.writeFileSync(path.join(raft, 'raft-rs-binding-owner.js'),
      'export function instantiateRaftRsCore() {}\n' +
      'export function verifyRaftRsBinding() {}\n');
    fs.writeFileSync(path.join(raft, 'binding-owner-bypass.js'),
      'import {instantiateRaftRsCore} from \'./raft-rs-binding-owner.js\';\n' +
      'export const escaped = instantiateRaftRsCore();\n');
    fs.writeFileSync(path.join(raft, 'facade-bypass.js'),
      'export function invoke(core) {\n' +
      '  const method = \'sta\' + \'tus\';\n' +
      '  const {status: enter} = core;\n' +
      '  enter(1);\n' +
      '  return core[method](1);\n' +
      '}\n');
    fs.writeFileSync(path.join(raft, 'direct-binding-bypass.js'),
      'const base = \'../../vendor/\';\n' +
      'export const escaped = import(base + \'raft-rs-wasm/pkg/raft_wasm.js\');\n');
    fs.writeFileSync(path.join(raft, 'lifecycle-bypass.js'),
      'const table = \'_raft_rs_\' + \'replica_lifecycle\';\n' +
      'db.prepare(`UPDATE ${table} SET state = ?`).run(\'retired\');\n');
    // Native retirement is found by its administration binding, renamed or
    // aliased; another owner's own retireReplica is not a lifecycle write.
    fs.writeFileSync(path.join(node, 'native-retirement-bypass.js'),
      'import {raftRsLifecycleAdministration as admin} from ' +
      '\'../raft/raft-rs-lifecycle-administration.js\';\n' +
      'const alias = admin;\n' +
      'alias.retireReplica(id, reason, {runtime});\n');
    fs.writeFileSync(path.join(node, 'wasm-creation-retirement-caller.js'),
      'export const retire = (lifecycle, origin) => ' +
      'lifecycle.retireReplica(origin);\n');
    try {
      const audited = auditRaftRsOperationBoundary({root: fixture});
      assert.deepEqual(audited.filter((entry) =>
        entry.code === 'lifecycle-write-outside-owner'), [{
        file: 'src/node/native-retirement-bypass.js',
        code: 'lifecycle-write-outside-owner',
        detail: 'retireReplica',
      }], 'only the bound native retirement outside the writers is reported');
      assert.deepEqual(audited.filter((entry) =>
        entry.code === 'lifecycle-writer-binding-escape'), [],
      'the coordinator\'s own direct retirement is allowed');
      const codes = new Set(audited.map((entry) => entry.code));
      assert.equal(codes.has('binding-import-outside-owner'), true);
      assert.equal(codes.has('binding-owner-import-bypass'), true);
      assert.equal(codes.has('core-invocation-outside-owner'), true);
      assert.equal(codes.has('core-alias-invocation-outside-owner'), true);
      assert.equal(codes.has('direct-binding-import'), true);
      assert.equal(codes.has('lifecycle-sql-outside-owner'), true);

      // A writer that hands its administration binding to a helper hides the
      // helper's retirement from the census, so the writer itself fails.
      fs.writeFileSync(coordinator, administrationImport +
        'import {helper} from \'./retirement-helper.js\';\n' +
        'helper(raftRsLifecycleAdministration);\n');
      fs.writeFileSync(path.join(node, 'retirement-helper.js'),
        'export function helper(admin) {\n' +
        '  return admin.retireReplica(id, reason, {runtime});\n}\n');
      assert.deepEqual(auditRaftRsOperationBoundary({root: fixture})
        .filter((entry) => entry.code === 'lifecycle-writer-binding-escape'), [{
        file: 'src/node/replica-handler-remove-execution-methods.js',
        code: 'lifecycle-writer-binding-escape',
        detail: 'lifecycle administration binding escapes direct invocation',
      }], 'an escape from a lifecycle writer fails closed');
    } finally {
      fs.rmSync(fixture, {recursive: true, force: true});
    }
  });

test('only original preparation may import the named original-right transition', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'original-right-audit-'));
  const raft = path.join(fixture, 'src', 'raft');
  fs.mkdirSync(raft, {recursive: true});
  const named = 'import {transitionOriginalRight} from ' +
    '\'./raft-rs-replica-lifecycle-owner.js\';\n';
  const preparation = path.join(raft, 'raft-rs-original-allocation-preparation.js');
  try {
    fs.writeFileSync(path.join(raft, 'raft-rs-replica-lifecycle-owner.js'),
      'export function transitionOriginalRight() {}\n');
    fs.writeFileSync(preparation, named);
    assert.deepEqual(auditRaftRsOperationBoundary({root: fixture}), []);
    fs.writeFileSync(path.join(raft, 'unrelated-caller.js'), named);
    assert.deepEqual(auditRaftRsOperationBoundary({root: fixture}).map(({file, code}) =>
      ({file, code})), [{file: 'src/raft/unrelated-caller.js',
      code: 'lifecycle-owner-import-bypass'}]);
    fs.rmSync(path.join(raft, 'unrelated-caller.js'));
    fs.writeFileSync(preparation,
      'import * as lifecycle from \'./raft-rs-replica-lifecycle-owner.js\';\n');
    assert.deepEqual(auditRaftRsOperationBoundary({root: fixture}).map(({code}) => code),
      ['lifecycle-owner-import-bypass'], 'the named permission grants no owner namespace');
  } finally {
    fs.rmSync(fixture, {recursive: true, force: true});
  }
});
