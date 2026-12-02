import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';

import {
  auditIsOwed,
  inputMatches,
  skippingIsAdmissible,
} from '../../scripts/checks/run-static-audits.js';

const KNIP_CONFIG_PATH = 'knip.json';
const PROOF_OBLIGATIONS_PATH = 'test/manifests/proof-obligations.json';
const UTF8 = 'utf8';

function samplePathForKnipPattern(pattern) {
  const clean = pattern.replace(/!$/u, '');
  if (!clean.includes('*')) return clean;
  return clean
    .replace(/\*\*\//gu, 'sample/')
    .replace(/\*\*/gu, 'sample')
    .replace(/\*/gu, 'sample');
}

function loadObligationsById() {
  const manifest = JSON.parse(fs.readFileSync(PROOF_OBLIGATIONS_PATH, UTF8));
  return new Map(manifest.obligations.map((entry) => [entry.id, entry]));
}

test('every knip.json entry and project path is covered by test:unused and test:unused:ratchet inputs', () => {
  const knip = JSON.parse(fs.readFileSync(KNIP_CONFIG_PATH, UTF8));
  const obligations = loadObligationsById();
  const unused = obligations.get('npm-run-test-unused');
  const ratchet = obligations.get('npm-run-test-unused-ratchet');
  assert.ok(unused, 'npm-run-test-unused obligation exists');
  assert.ok(ratchet, 'npm-run-test-unused-ratchet obligation exists');

  const knipPaths = [
    ...(knip.entry || []),
    ...(knip.project || []),
    'knip.json',
    'package.json',
    'package-lock.json',
  ];
  for (const pattern of knipPaths) {
    const samplePath = samplePathForKnipPattern(pattern);
    assert.ok(
      unused.inputs.some((input) => inputMatches(input, samplePath)),
      `npm-run-test-unused inputs must match knip path ${pattern} (sample: ${samplePath})`,
    );
    assert.ok(
      ratchet.inputs.some((input) => inputMatches(input, samplePath)),
      `npm-run-test-unused-ratchet inputs must match knip path ${pattern} (sample: ${samplePath})`,
    );
  }
});

test('changes under examples/ or run-comparative-benchmarks.mjs owe test:unused and test:unused:ratchet', () => {
  const manifest = JSON.parse(fs.readFileSync(PROOF_OBLIGATIONS_PATH, UTF8));
  const byCommand = new Map(manifest.obligations.map((entry) => [
    entry.command,
    {inputs: entry.inputs, wholeTree: entry.wholeTree === true},
  ]));
  for (const changedPath of [
    'examples/movielens/index.js',
    'docs/benchmarks/cloud/run-comparative-benchmarks.mjs',
  ]) {
    assert.equal(skippingIsAdmissible([changedPath], byCommand), true);
    assert.equal(auditIsOwed(byCommand.get('npm run test:unused'), [changedPath]), true,
      `npm run test:unused must be owed for ${changedPath}`);
    assert.equal(auditIsOwed(byCommand.get('npm run test:unused:ratchet'), [changedPath]), true,
      `npm run test:unused:ratchet must be owed for ${changedPath}`);
  }
});
