// The integration-metadata tooling of a scratch repository, so a landing that
// refreshes metadata and verifies the canonical import graph runs for real:
// `npm run -s generate:integration-metadata` rewrites the sealed graph from the
// scratch tree, and the producer stub reports the bytes it finds. A candidate
// that adds JavaScript changes the digests, so a test refreshes before it
// approves, exactly as an operator does.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {
  importGraphResolverStateDigest, javascriptSourceDigest, listImportGraphInputFiles,
  listJavaScriptFiles,
} from '../../scripts/global-owner-debt-inventory/helpers.js';

const THIS_MODULE = fileURLToPath(import.meta.url);
const PRODUCER_PATH = 'scripts/generate-global-owner-debt-inventory.js';
const REFRESH_COMMAND = 'refresh';
const SCHEMA_VERSION = 1;
const HASH = 'sha256';
const ENCODING = 'utf8';
const JSON_INDENT = 2;

function sha256(bytes) {
  return crypto.createHash(HASH).update(bytes).digest('hex');
}

function liveDigests(root) {
  const digests = {
    sourceDigest: javascriptSourceDigest(root, listJavaScriptFiles(root)),
    producerInputDigest: javascriptSourceDigest(root, listImportGraphInputFiles(root)),
    resolverStateDigest: importGraphResolverStateDigest(root, []),
  };
  return {...digests, snapshotDigest: sha256(JSON.stringify(digests))};
}

function writeJson(root, relative, value) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `${JSON.stringify(value, null, JSON_INDENT)}\n`);
}

function refreshMetadata(root) {
  const digests = liveDigests(root);
  writeJson(root, IMPORT_GRAPH_PATH, {schemaVersion: SCHEMA_VERSION, ...digests, importers: {}});
  writeJson(root, IMPORT_GRAPH_SEAL_PATH, {importGraphSchemaVersion: SCHEMA_VERSION, ...digests});
}

function producerReceipt(root) {
  const graphBytes = fs.readFileSync(path.join(root, IMPORT_GRAPH_PATH));
  const sealBytes = fs.readFileSync(path.join(root, IMPORT_GRAPH_SEAL_PATH));
  return `${JSON.stringify({snapshotDigest: JSON.parse(graphBytes).snapshotDigest,
    graphByteDigest: sha256(graphBytes), sealByteDigest: sha256(sealBytes)})}\n`;
}

// Written into the seed commit: the producer the canonical verification runs,
// the script `npm run -s generate:integration-metadata` names, and the graph.
function installMetadataFixture(root) {
  fs.mkdirSync(path.join(root, path.dirname(PRODUCER_PATH)), {recursive: true});
  fs.writeFileSync(path.join(root, PRODUCER_PATH),
    `import(${JSON.stringify(import.meta.url)});\n`);
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
    name: 'land-fixture', private: true, scripts: {
      'generate:integration-metadata':
        `node ${JSON.stringify(THIS_MODULE)} ${REFRESH_COMMAND}`,
    }}, null, JSON_INDENT)}\n`, ENCODING);
  refreshMetadata(root);
}

if (process.argv[1] === THIS_MODULE && process.argv[2] === REFRESH_COMMAND) {
  refreshMetadata(process.cwd());
}

// Imported by the fixture repository's producer, which is run from that root.
// Real paths on both sides: a temporary directory may be reached via a symlink.
const isProducerRun = (main) => Boolean(main) && fs.existsSync(main) &&
  fs.existsSync(PRODUCER_PATH) && fs.realpathSync(main) === fs.realpathSync(PRODUCER_PATH);
if (isProducerRun(process.argv[1])) {
  process.stdout.write(producerReceipt(process.cwd()));
}

// The generated files `refreshMetadata` writes; a fixture commit that stages
// them seeds a graph that matches the committed sources.
const GENERATED_FIXTURE_PATHS = Object.freeze([IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH]);

export {GENERATED_FIXTURE_PATHS, installMetadataFixture, refreshMetadata};
