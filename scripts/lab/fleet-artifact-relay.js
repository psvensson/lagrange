// Private staged artifact relay for Harnessd fleet jobs.
// Enforces a controller-owned allowlist of expected outputs and destinations,
// hard-gates on clean COMPLETE jobs with closed execution scopes, stages bytes
// in a private 0o700 directory within strict size/gunzip/digest limits, runs
// semantic freshness verification BEFORE promotion, and promotes atomically.

import {Buffer} from 'node:buffer';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {sealBindsGraph} from '../checks/helper-import-closure.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../checks/impact-proof-cone-constants.js';
import {METRIC_REPORTS} from '../metric-report-constants.js';
import {captureMetricInputs, metricDigest} from '../metric-report-inputs.js';
import {metricReportPayload} from '../metric-report-provenance.js';
import {sha256Hex} from './fleet-accounting.js';

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const ARTIFACT_KIND = Object.freeze({
  FILE_SIZE_REPORT: 'file-size-report',
  IMPORT_GRAPH: 'import-graph',
  PREDECESSOR_SECTIONS: 'predecessor-sections',
  GENERIC_OUTPUT: 'generic-output',
});

const WORKER_TMP_PREFIX = '/var/tmp/';
const DOCS_FILE_SIZE_PATH = 'docs/reports/file-size-src-test.json';
const DOCS_IMPORT_GRAPH_PATH = 'docs/reports/global-owner-debt-import-graph.json';
const PRED_SECTIONS_SUFFIX = '.ndjson';
const PRED_TOKEN = 'pred';
const GIT_DIR_SEGMENT = '.git';
const PARENT_SEGMENT = '..';
const DOT_SEGMENT = '.';
const SLASH = '/';
const BACKSLASH = '\\';
const NUL_CHAR = '\0';
const UTF8 = 'utf8';
const BASE64 = 'base64';
const HEX = 'hex';
const EMPTY = '';
const COMPLETE_STATE = 'COMPLETE';
const FILE_SIZE_METRIC_ID = 'fileSize';
const PROVENANCE_SCHEMA = 'metric-report-provenance-v2';
const STAGE_DIR_PREFIX = 'lagrange-artifact-stage-';
const DIR_MODE_PRIVATE = 0o700;
const FILE_MODE_PRIVATE = 0o600;
const TMP_SUFFIX_BYTES = 6;
const TMP_EXT = '.tmp';
const MIN_COMPRESSED_CAP = 1024;
const ENOENT_CODE = 'ENOENT';
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_REV_PARSE_DIR = Object.freeze(['rev-parse', '--git-dir']);
const GIT_LS_TRACKED = Object.freeze(['ls-files', '--error-unmatch', '--']);
const VALID_SECTION_KINDS = Object.freeze(new Set([
  'start',
  'file',
  'end',
  'gate',
  'thermal-stop',
]));
const RUN_ID_SECTION_KINDS = Object.freeze(new Set(['start', 'file', 'end']));
const MSG = Object.freeze({
  EMPTY_RELAY_PATH: 'relayArtifacts contains empty path',
  FILE_SIZE_STALE: 'file-size report source digest is stale for this checkout',
  FILE_SIZE_CONTRACT: 'file-size report inputs contract mismatch',
  FILE_SIZE_RUNTIME_ARGS:
    'file-size report runtime arguments must be empty for canonical scope',
  FILE_SIZE_SEAL_MISSING:
    'file-size report missing metric-report-provenance-v2 fileSize seal',
  FILE_SIZE_DIGEST_MISMATCH: 'file-size report provenance reportDigest mismatch',
  IMPORT_GRAPH_EMPTY: 'import-graph artifact has empty or invalid importers map',
  IMPORT_GRAPH_SEAL_MISMATCH:
    'relayed import-graph does not match committed test/shards/impact-graph-seal.json',
  RETURNED_MISSING_REL_PATH: 'returned artifact missing relPath',
  REFUSE_UNCLEAN_JOB:
    'refusing artifact relay: job must be ok, COMPLETE, closed, and free of tracked mutation',
  REFUSE_PROMOTE_UNVERIFIED: 'refusing to promote unverified or failed staged artifacts',
});
const EXCLUSIVE_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT |
  fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasUnsafePathTokens(value) {
  if (!isNonEmptyString(value)) return true;
  if (value.includes(NUL_CHAR) || value.includes(BACKSLASH)) return true;
  const segments = value.split(SLASH);
  return segments.some((seg) => seg === PARENT_SEGMENT || seg === GIT_DIR_SEGMENT);
}

function classifyArtifactKind(remotePath) {
  if (remotePath === METRIC_REPORTS.fileSize.reportPath || remotePath === DOCS_FILE_SIZE_PATH) {
    return ARTIFACT_KIND.FILE_SIZE_REPORT;
  }
  if (remotePath === IMPORT_GRAPH_PATH || remotePath === DOCS_IMPORT_GRAPH_PATH) {
    return ARTIFACT_KIND.IMPORT_GRAPH;
  }
  if (remotePath.endsWith(PRED_SECTIONS_SUFFIX) &&
      path.basename(remotePath).includes(PRED_TOKEN)) {
    return ARTIFACT_KIND.PREDECESSOR_SECTIONS;
  }
  return ARTIFACT_KIND.GENERIC_OUTPUT;
}

function isInsideGitRepo(root) {
  const res = spawnGit([...GIT_REV_PARSE_DIR], {
    cwd: root,
    env: gitProcessEnvironment(),
    encoding: UTF8,
  });
  return !res.error && res.status === 0;
}

function isTrackedGitFile(root, relPath) {
  if (!isInsideGitRepo(root)) return false;
  const res = spawnGit([...GIT_LS_TRACKED, relPath], {
    cwd: root,
    env: gitProcessEnvironment(),
    encoding: UTF8,
  });
  return !res.error && res.status === 0;
}

function checkSinglePathSegment(cursor, isLeaf) {
  let stat = null;
  try {
    stat = fs.lstatSync(cursor);
  } catch (error) {
    if (error?.code === ENOENT_CODE) return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`artifact destination crosses symlink: ${cursor}`);
  }
  if (!isLeaf && !stat.isDirectory()) {
    throw new Error(`artifact parent is not a directory: ${cursor}`);
  }
  if (isLeaf && stat.isDirectory()) {
    throw new Error(`artifact destination is a directory: ${cursor}`);
  }
}

function assertNoSymlinkPathComponents(realBase, targetPath) {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(realBase, resolved);
  if (!rel || rel === DOT_SEGMENT || rel.startsWith(PARENT_SEGMENT) || path.isAbsolute(rel)) {
    throw new Error(`artifact destination escapes root ${realBase}: ${targetPath}`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.some((seg) => seg === PARENT_SEGMENT || seg === GIT_DIR_SEGMENT)) {
    throw new Error(`artifact destination contains forbidden segment: ${targetPath}`);
  }
  let cursor = realBase;
  for (let idx = 0; idx < parts.length; idx += 1) {
    cursor = path.join(cursor, parts[idx]);
    checkSinglePathSegment(cursor, idx === parts.length - 1);
  }
  return {resolved, relPosix: parts.join(SLASH)};
}

function resolveMappedWorkerSpec(remotePath, destOverride, realTmpRoot, maxBytes) {
  if (remotePath === WORKER_TMP_PREFIX || hasUnsafePathTokens(remotePath)) {
    throw new Error(`unsafe worker temp artifact path: ${remotePath}`);
  }
  if (!isNonEmptyString(destOverride)) {
    throw new Error(`worker temp artifact requires explicit controller destination: ${remotePath}`);
  }
  const {resolved} = assertNoSymlinkPathComponents(realTmpRoot, destOverride);
  return {
    remotePath,
    controllerDest: resolved,
    destRoot: realTmpRoot,
    relPosix: null,
    kind: classifyArtifactKind(remotePath),
    maxBytes,
  };
}

function resolveRepoArtifactSpec(remotePath, destOverride, realRoot, realTmpRoot, maxBytes) {
  if (path.isAbsolute(remotePath) || hasUnsafePathTokens(remotePath)) {
    throw new Error(`unsafe relative artifact path: ${remotePath}`);
  }
  let destRoot = realRoot;
  let candidateDest = path.resolve(realRoot, remotePath);
  if (isNonEmptyString(destOverride)) {
    const resolvedOverride = path.resolve(destOverride);
    const relFromTmp = path.relative(realTmpRoot, resolvedOverride);
    const inTmp = Boolean(relFromTmp) && !relFromTmp.startsWith(PARENT_SEGMENT) &&
      !path.isAbsolute(relFromTmp);
    destRoot = inTmp ? realTmpRoot : realRoot;
    candidateDest = resolvedOverride;
  }
  const {resolved, relPosix} = assertNoSymlinkPathComponents(destRoot, candidateDest);
  if (destRoot === realRoot && isTrackedGitFile(realRoot, relPosix)) {
    throw new Error(`refusing artifact destination that overwrites tracked git file: ${relPosix}`);
  }
  return {
    remotePath,
    controllerDest: resolved,
    destRoot,
    relPosix: destRoot === realRoot ? relPosix : null,
    kind: classifyArtifactKind(remotePath),
    maxBytes,
  };
}

function buildSingleArtifactSpec(
  remotePath, artifactDestinations, realRoot, realTmpRoot, maxBytes, requestedSet, seenDest,
) {
  if (!isNonEmptyString(remotePath)) throw new Error(MSG.EMPTY_RELAY_PATH);
  if (requestedSet.has(remotePath)) {
    throw new Error(`duplicate expected artifact remotePath: ${remotePath}`);
  }
  requestedSet.add(remotePath);
  const destOverride = Object.hasOwn(artifactDestinations, remotePath) ?
    artifactDestinations[remotePath] : null;
  const spec = remotePath.startsWith(WORKER_TMP_PREFIX) ?
    resolveMappedWorkerSpec(remotePath, destOverride, realTmpRoot, maxBytes) :
    resolveRepoArtifactSpec(remotePath, destOverride, realRoot, realTmpRoot, maxBytes);
  if (seenDest.has(spec.controllerDest)) {
    throw new Error(`duplicate artifact controller destination: ${spec.controllerDest}`);
  }
  seenDest.add(spec.controllerDest);
  return spec;
}

function buildExpectedArtifactsSpec({
  root, relayArtifacts = [], artifactDestinations = {}, maxBytes = DEFAULT_MAX_ARTIFACT_BYTES,
} = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`invalid maxBytes for artifact relay: ${String(maxBytes)}`);
  }
  if (!isNonEmptyString(root) || !fs.existsSync(root)) {
    throw new Error(`artifact relay root does not exist: ${String(root)}`);
  }
  const realRoot = fs.realpathSync(root);
  const realTmpRoot = fs.realpathSync(os.tmpdir());
  const requestedSet = new Set();
  const seenDest = new Set();
  const specs = (relayArtifacts || []).map((remotePath) => buildSingleArtifactSpec(
    remotePath, artifactDestinations, realRoot, realTmpRoot, maxBytes, requestedSet, seenDest,
  ));
  for (const mappedKey of Object.keys(artifactDestinations || {})) {
    if (!requestedSet.has(mappedKey)) {
      throw new Error(`artifactDestinations contains unrequested remotePath: ${mappedKey}`);
    }
  }
  return specs;
}

function fileSizeInputsMismatch(seal, currentInputs) {
  if (!isPlainObject(seal.inputs) || seal.inputs.source !== currentInputs.source) {
    return MSG.FILE_SIZE_STALE;
  }
  const contractMismatch = seal.inputs.tools !== currentInputs.tools ||
    JSON.stringify(seal.inputs.command) !== JSON.stringify(currentInputs.command) ||
    JSON.stringify(seal.inputs.targets) !== JSON.stringify(currentInputs.targets) ||
    seal.inputs.reportPath !== currentInputs.reportPath;
  if (contractMismatch) return MSG.FILE_SIZE_CONTRACT;
  if (!Array.isArray(seal.inputs.runtime?.arguments) ||
      seal.inputs.runtime.arguments.length !== 0) {
    return MSG.FILE_SIZE_RUNTIME_ARGS;
  }
  return null;
}

function fileSizeIdentityMismatch(report, head, tree) {
  if (isNonEmptyString(head) && isNonEmptyString(report.head) && report.head !== head) {
    return `file-size report head mismatch (${report.head} !== ${head})`;
  }
  if (isNonEmptyString(tree) && isNonEmptyString(report.tree) && report.tree !== tree) {
    return `file-size report tree mismatch (${report.tree} !== ${tree})`;
  }
  return null;
}

function verifyFileSizeReportSemantics(raw, {root, head, tree}) {
  let report;
  try {
    report = JSON.parse(raw.toString(UTF8));
  } catch (error) {
    return `file-size report is invalid JSON: ${error.message}`;
  }
  const seal = isPlainObject(report) ? report.provenance : null;
  if (!isPlainObject(seal) || seal.schema !== PROVENANCE_SCHEMA ||
      seal.id !== FILE_SIZE_METRIC_ID) {
    return MSG.FILE_SIZE_SEAL_MISSING;
  }
  const expectedDigest = metricDigest(JSON.stringify({
    payload: metricReportPayload(report),
    analyzerInputs: seal.analyzerInputs,
  }));
  if (seal.reportDigest !== expectedDigest) {
    return MSG.FILE_SIZE_DIGEST_MISMATCH;
  }
  const descriptor = METRIC_REPORTS.fileSize;
  const currentInputs = captureMetricInputs(
    root, descriptor, descriptor.targets, descriptor.reportPath, [],
  );
  return fileSizeInputsMismatch(seal, currentInputs) ||
    fileSizeIdentityMismatch(report, head, tree);
}

function verifyImportGraphSemantics(raw, {root}) {
  let graph;
  try {
    graph = JSON.parse(raw.toString(UTF8));
  } catch (error) {
    return `import-graph artifact is invalid JSON: ${error.message}`;
  }
  if (!isPlainObject(graph) || !isPlainObject(graph.importers) ||
      Object.keys(graph.importers).length === 0) {
    return MSG.IMPORT_GRAPH_EMPTY;
  }
  const sealPath = path.join(root, IMPORT_GRAPH_SEAL_PATH);
  let seal;
  try {
    const stat = fs.lstatSync(sealPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return `import-graph seal is missing or symlinked: ${IMPORT_GRAPH_SEAL_PATH}`;
    }
    seal = JSON.parse(fs.readFileSync(sealPath, UTF8));
  } catch (error) {
    return `cannot read committed import-graph seal: ${error.message}`;
  }
  if (!sealBindsGraph(seal, graph)) {
    return MSG.IMPORT_GRAPH_SEAL_MISMATCH;
  }
  return null;
}

function verifyPredecessorSectionsSemantics(raw) {
  const lines = raw.toString(UTF8).split(/\r?\n/u);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      return `predecessor-sections line ${idx + 1} invalid JSON: ${error.message}`;
    }
    if (!isPlainObject(parsed) || !VALID_SECTION_KINDS.has(parsed.kind)) {
      return `predecessor-sections line ${idx + 1} has invalid section kind`;
    }
    if (RUN_ID_SECTION_KINDS.has(parsed.kind) && !isNonEmptyString(parsed.runId)) {
      return `predecessor-sections line ${idx + 1} missing runId`;
    }
  }
  return null;
}

function verifyArtifactSemantics(spec, raw, context) {
  if (spec.kind === ARTIFACT_KIND.FILE_SIZE_REPORT) {
    return verifyFileSizeReportSemantics(raw, context);
  }
  if (spec.kind === ARTIFACT_KIND.IMPORT_GRAPH) {
    return verifyImportGraphSemantics(raw, context);
  }
  if (spec.kind === ARTIFACT_KIND.PREDECESSOR_SECTIONS) {
    return verifyPredecessorSectionsSemantics(raw);
  }
  return null;
}

function checkBijection(expectedSpecs, returnedArtifacts) {
  const problems = [];
  const expectedByPath = new Map(expectedSpecs.map((spec) => [spec.remotePath, spec]));
  const returnedByPath = new Map();
  for (const art of returnedArtifacts || []) {
    const rel = art?.relPath;
    if (!isNonEmptyString(rel)) {
      problems.push(MSG.RETURNED_MISSING_REL_PATH);
      continue;
    }
    if (returnedByPath.has(rel)) {
      problems.push(`duplicate returned artifact: ${rel}`);
      continue;
    }
    if (!expectedByPath.has(rel)) {
      problems.push(`unexpected returned artifact not in allowlist: ${rel}`);
      continue;
    }
    returnedByPath.set(rel, art);
  }
  for (const spec of expectedSpecs) {
    if (!returnedByPath.has(spec.remotePath)) {
      problems.push(`missing expected artifact from worker: ${spec.remotePath}`);
    }
  }
  return {problems, returnedByPath};
}

function decodeAndValidateArtifactBytes(spec, art) {
  if (!SHA256_PATTERN.test(String(art.sha256 || EMPTY))) {
    return {raw: null, error: `${spec.remotePath}: invalid sha256 digest`};
  }
  if (!Number.isInteger(art.bytes) || art.bytes < 0 || art.bytes > spec.maxBytes) {
    return {raw: null, error: `${spec.remotePath}: byte size ${art.bytes} exceeds bound ${spec.maxBytes}`};
  }
  if (typeof art.gzipBase64 !== 'string') {
    return {raw: null, error: `${spec.remotePath}: missing gzipBase64 payload`};
  }
  const compressed = Buffer.from(art.gzipBase64, BASE64);
  const maxCompressed = Math.max(spec.maxBytes * 2, MIN_COMPRESSED_CAP);
  if (compressed.length > maxCompressed) {
    return {raw: null, error: `${spec.remotePath}: compressed payload exceeds bound`};
  }
  let raw;
  try {
    raw = zlib.gunzipSync(compressed, {maxOutputLength: spec.maxBytes});
  } catch (error) {
    return {raw: null, error: `${spec.remotePath}: gunzip failed or exceeded limit: ${error.message}`};
  }
  if (raw.length !== art.bytes) {
    return {raw: null, error: `${spec.remotePath}: raw byte length ${raw.length} !== declared ${art.bytes}`};
  }
  const actualSha = sha256Hex(raw);
  if (actualSha !== art.sha256) {
    return {raw: null, error: `${spec.remotePath}: sha256 digest mismatch`};
  }
  return {raw, actualSha, error: null};
}

function writePrivateExclusive(filePath, buffer) {
  const fd = fs.openSync(filePath, EXCLUSIVE_WRITE_FLAGS, FILE_MODE_PRIVATE);
  try {
    fs.writeSync(fd, buffer, 0, buffer.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function cleanupStagingDir(stagedDir) {
  if (!isNonEmptyString(stagedDir)) return;
  fs.rmSync(stagedDir, {recursive: true, force: true});
}

function stageSingleArtifact(spec, art, idx, stagedDir, context) {
  const decoded = decodeAndValidateArtifactBytes(spec, art);
  if (decoded.error) return {stagedItem: null, error: decoded.error};
  const stagedPath = path.join(stagedDir, `artifact-${idx}.bin`);
  writePrivateExclusive(stagedPath, decoded.raw);
  assertNoSymlinkPathComponents(spec.destRoot, spec.controllerDest);
  if (spec.relPosix !== null && isTrackedGitFile(context.realRoot, spec.relPosix)) {
    return {
      stagedItem: null,
      error: `${spec.remotePath}: destination became a tracked git file`,
    };
  }
  const semanticError = verifyArtifactSemantics(spec, decoded.raw, context);
  if (semanticError) return {stagedItem: null, error: `${spec.remotePath}: ${semanticError}`};
  return {
    stagedItem: {
      remotePath: spec.remotePath,
      controllerDest: spec.controllerDest,
      destRoot: spec.destRoot,
      relPosix: spec.relPosix,
      kind: spec.kind,
      stagedPath,
      bytes: decoded.raw.length,
      sha256: decoded.actualSha,
    },
    error: null,
  };
}

function stageAllSpecs(expectedSpecs, returnedByPath, stagedDir, context) {
  const problems = [];
  const staged = [];
  const artifactDigests = {};
  try {
    for (let idx = 0; idx < expectedSpecs.length; idx += 1) {
      const spec = expectedSpecs[idx];
      const art = returnedByPath.get(spec.remotePath);
      const outcome = stageSingleArtifact(spec, art, idx, stagedDir, context);
      if (outcome.error) problems.push(outcome.error);
      else {
        staged.push(outcome.stagedItem);
        artifactDigests[spec.remotePath] = outcome.stagedItem.sha256;
      }
    }
  } catch (error) {
    problems.push(error.message);
  }
  return {problems, staged, artifactDigests};
}

function failStage(problems) {
  return {
    ok: false,
    stagedDir: null,
    staged: [],
    artifactDigests: {},
    problems,
    reasons: problems,
    error: problems[0] || null,
  };
}

function passStage(stagedDir, staged, artifactDigests) {
  const problems = [];
  return {
    ok: true,
    stagedDir,
    staged,
    artifactDigests,
    problems,
    reasons: Array.from(problems),
    error: null,
  };
}

function stageAndVerifyRelayedArtifacts({
  root, expectedSpecs = [], returnedArtifacts = [], missingArtifacts = [],
  artifactErrors = [], jobOk, executionScopeClosed, trackedMutationDetected,
  jobState, head = null, tree = null, base = null,
} = {}) {
  const gateFailed = jobOk !== true || executionScopeClosed !== true ||
    trackedMutationDetected === true || jobState !== COMPLETE_STATE;
  if (gateFailed) {
    return failStage([MSG.REFUSE_UNCLEAN_JOB]);
  }
  const preProblems = [];
  for (const missing of missingArtifacts || []) {
    preProblems.push(`worker reported missing artifact: ${String(missing)}`);
  }
  for (const err of artifactErrors || []) {
    preProblems.push(`worker reported artifact error: ${String(err)}`);
  }
  const bijection = checkBijection(expectedSpecs, returnedArtifacts);
  preProblems.push(...bijection.problems);
  if (preProblems.length > 0) return failStage(preProblems);
  if (expectedSpecs.length === 0) return passStage(null, [], {});
  const stagedDir = fs.mkdtempSync(path.join(os.tmpdir(), STAGE_DIR_PREFIX));
  fs.chmodSync(stagedDir, DIR_MODE_PRIVATE);
  const context = {root, realRoot: fs.realpathSync(root), head, tree, base};
  const {problems, staged, artifactDigests} = stageAllSpecs(
    expectedSpecs, bijection.returnedByPath, stagedDir, context,
  );
  if (problems.length > 0) {
    cleanupStagingDir(stagedDir);
    return failStage(problems);
  }
  return passStage(stagedDir, staged, artifactDigests);
}

function promoteStagedArtifacts(stagedResult) {
  if (!stagedResult || stagedResult.ok !== true) {
    throw new Error(MSG.REFUSE_PROMOTE_UNVERIFIED);
  }
  const items = Array.isArray(stagedResult.staged) ? stagedResult.staged : [];
  if (items.length === 0) {
    cleanupStagingDir(stagedResult.stagedDir);
    return {ok: true, digests: {}, artifactDigests: {}};
  }
  const prepared = [];
  try {
    for (const item of items) {
      assertNoSymlinkPathComponents(item.destRoot, item.controllerDest);
      const parent = path.dirname(item.controllerDest);
      fs.mkdirSync(parent, {recursive: true});
      assertNoSymlinkPathComponents(item.destRoot, item.controllerDest);
      const raw = fs.readFileSync(item.stagedPath);
      if (raw.length !== item.bytes || sha256Hex(raw) !== item.sha256) {
        throw new Error(`staged artifact changed before promotion: ${item.remotePath}`);
      }
      const suffix = randomBytes(TMP_SUFFIX_BYTES).toString(HEX);
      const tempDest = `${item.controllerDest}.${process.pid}.${suffix}${TMP_EXT}`;
      writePrivateExclusive(tempDest, raw);
      prepared.push({item, tempDest});
    }
    const digests = {};
    for (const {item, tempDest} of prepared) {
      fs.renameSync(tempDest, item.controllerDest);
      digests[item.remotePath] = item.sha256;
    }
    return {ok: true, digests, artifactDigests: digests};
  } catch (error) {
    for (const {tempDest} of prepared) {
      fs.rmSync(tempDest, {force: true});
    }
    throw error;
  } finally {
    cleanupStagingDir(stagedResult.stagedDir);
  }
}

export {
  ARTIFACT_KIND,
  DEFAULT_MAX_ARTIFACT_BYTES,
  buildExpectedArtifactsSpec,
  cleanupStagingDir,
  promoteStagedArtifacts,
  stageAndVerifyRelayedArtifacts,
};
