import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from '../../src/test-helpers/tap.js';
import {readCurrentMetricReport} from '../../scripts/metric-report-provenance.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {createMetricFixture, runMetricProducer} from './metric-report-fixture.js';

test('hidden source bytes measured by actual jscpd invalidate duplication custody', (t) => {
  const root = createMetricFixture();
  t.teardown(() => fs.rmSync(root, {recursive: true, force: true}));
  const filename = path.join(root, 'test/.cache/duplicate.js');
  fs.mkdirSync(path.dirname(filename));
  fs.writeFileSync(filename, 'export const sparse = true;\n');
  const run = () => runMetricProducer(root, 'check-duplication.js', ['--target', 'test']);
  t.equal(run().status, 0, 'initial actual duplication measurement completed');
  const before = readCurrentMetricReport(root, 'duplicationTest');
  t.ok(before, 'initial sealed report is current');
  const stat = fs.statSync(filename);
  fs.copyFileSync(path.join(root, 'test/subject.test.js'), filename);
  fs.utimesSync(filename, stat.atime, stat.mtime);
  t.notOk(readCurrentMetricReport(root, 'duplicationTest'),
    'hidden file content invalidates cache without an mtime change');
  t.equal(run().status, 0, 'changed actual duplication measurement completed');
  const after = readCurrentMetricReport(root, 'duplicationTest');
  t.ok(after.statistics.total.clones > before.statistics.total.clones,
    'actual jscpd consumes the hidden copied source and measures its clone');
  t.end();
});

test('default duplication measurements do not overlap and preserve thrown failures', (t) => {
  const root = createMetricFixture();
  t.teardown(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.rmSync(path.join(root, 'node_modules'), {recursive: true, force: true});
  const jscpd = path.join(root, 'node_modules/jscpd');
  fs.mkdirSync(jscpd, {recursive: true});
  fs.writeFileSync(path.join(jscpd, 'package.json'), JSON.stringify({
    name: 'jscpd',
    version: '0.0.0-fixture',
    main: 'index.js',
  }));
  fs.writeFileSync(path.join(jscpd, 'index.js'),
    'const fs = require("node:fs");\n' +
    'module.exports.detectClones = async ({path}) => {\n' +
    '  fs.appendFileSync(process.env.DUPLICATION_MEASUREMENTS, JSON.stringify(path) + "\\n");\n' +
    '  await new Promise((resolve) => setTimeout(resolve, 500));\n' +
    '  throw new Error("controlled jscpd measurement failure");\n' +
    '};\n');
  const marker = path.join(root, 'measurements.ndjson');
  const env = {...gitProcessEnvironment(), DUPLICATION_MEASUREMENTS: marker};
  const result = spawnSync(process.execPath, ['scripts/check-duplication.js'],
    {cwd: root, encoding: 'utf8', env});
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const measurements = fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(measurements.length, 1,
    'the next whole-tree target waits for the current measurement to settle');
  assert.match(result.stderr, /controlled jscpd measurement failure/u,
    'a rejected measurement still throws through the command');
  t.end();
});
