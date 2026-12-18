// Publication-chain fixture helpers separated from pure synthetic record
// builders (`comparative-benchmark-fixtures.js`) so execution tests that never
// read or publish `data/tidb-comparison/*` or `docs/benchmarks/*` do not
// transitively observe benchmark publication artifacts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {toNdjson} from './comparative-benchmark-fixtures.js';

const arrayFind = Function.call.bind(Array.prototype.find);

const UTF8_ENCODING = 'utf8';
const DATA_DIR = 'data/tidb-comparison';
const FORENSIC_SUBDIR = 'forensic';
const RAW_OBSERVATIONS_FILE = 'raw-observations.ndjson';
const INVALIDATIONS_FILE = 'invalidations.ndjson';
const HISTORY_FILE = 'history.ndjson';
const BENCHMARK_README_PATH = 'docs/benchmarks/README.md';
const FIXTURE_TEMP_PREFIX = 'comparative-fixture-';
const DEFAULT_CLAIM_COLUMN = 'scenarioA';
const EMPTY_TEXT = '';

/**
 * Lay out a fixture repository root: raw observations, invalidations and history.
 * @param {string} rootDir
 * @param {{rawRecords: Array<Object>, invalidations?: Array<Object>,
 *   history?: string, forensicFiles?: Object<string, string>}} files
 */
function writeFixtureRoot(rootDir, files) {
  const dataDir = path.join(rootDir, DATA_DIR);
  fs.mkdirSync(path.join(dataDir, FORENSIC_SUBDIR), {recursive: true});
  fs.writeFileSync(path.join(dataDir, RAW_OBSERVATIONS_FILE), toNdjson(files.rawRecords));
  fs.writeFileSync(path.join(dataDir, INVALIDATIONS_FILE),
    toNdjson(files.invalidations || []));
  fs.writeFileSync(path.join(dataDir, HISTORY_FILE), files.history || EMPTY_TEXT);
  for (const [name, text] of Object.entries(files.forensicFiles || {})) {
    fs.writeFileSync(path.join(dataDir, FORENSIC_SUBDIR, name), text);
  }
}

/**
 * Publish a fixture campaign through the real chain into a scratch root: raw store
 * -> admission -> matrix -> renderers. The caller removes the root.
 * @param {{rawRecords: Array<Object>, invalidations?: Array<Object>}} files
 * @return {Promise<{root: string, matrix: Object, readme: string}>}
 */
async function publishFixtureCampaign(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), FIXTURE_TEMP_PREFIX));
  writeFixtureRoot(root, files);
  const {regenerateAllBenchmarkArtifactsFromAdmitted} = await import(
    './raw-observation-campaign-specs.js'
  );
  const {matrix} = await regenerateAllBenchmarkArtifactsFromAdmitted(root);
  const readme = fs.readFileSync(path.join(root, BENCHMARK_README_PATH), UTF8_ENCODING);
  return {root, matrix, readme};
}

/**
 * Select one target's claim cell from a published fixture matrix.
 * @param {Object} matrix
 * @param {string} targetId
 * @param {string} [column]
 * @return {Object}
 */
function fixtureTargetCell(matrix, targetId, column = DEFAULT_CLAIM_COLUMN) {
  return arrayFind(matrix.targets, (target) => target.targetId === targetId).claims[column];
}

export {
  fixtureTargetCell,
  publishFixtureCampaign,
  writeFixtureRoot,
};
