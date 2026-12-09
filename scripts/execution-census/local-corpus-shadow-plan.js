#!/usr/bin/env node
// Track D3 shadow planner: read-only, non-authoritative (no receipts, no skips).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {CATEGORY_RELEASE_PROOF, MOVIELENS_DATA_RELATIVE_PATH, PACKAGE_LOCKFILE_PATH, PACKAGE_MANIFEST_PATH, SAFETY_SPINE_PATH, SAFETY_SPINE_TESTS_FIELD, SELECTION_REFUSED, SUBSYSTEM_TEST_INFRASTRUCTURE} from '../checks/change-selection-constants.js';
import {categoryForPath, isInertPath} from '../checks/change-selection.js';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {isTestSupportPath, loadSealedImporters} from '../checks/helper-import-closure.js';
import {IMPORT_GRAPH_SEAL_PATH} from '../checks/impact-proof-cone-constants.js';
import {LOCAL_CORPUS_STATE, LOCAL_CORPUS_SUFFIX} from '../checks/local-corpus-observation.js';
import {proofMachineryChanges} from '../checks/proof-machinery.js';
import {isTestCensusPath} from '../checks/test-primary-classification.js';
import {deriveResourceClasses} from '../checks/test-resource-classification.js';
import {REQUIRED_DATASETS, RESOURCE_CLASS_EXCLUSIVE, RESOURCE_CLASS_EXTERNAL_TOOLCHAIN} from '../checks/test-resource-classification-constants.js';
import {deriveTestRequirements} from '../checks/test-resource-classification-requirements.js';
import {OBSERVATION_KIND_DIRECTORY, OBSERVATION_KIND_ENV, SUBSYSTEM_MANIFEST_PATH} from '../checks/test-subsystem-classification-constants.js';
import {evaluateCommittedChangeSelection} from '../committed-change-selection.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {estimateFileCosts, lastResultsRoots, planClassifiedTestFiles} from '../run-classified-test-files.js';
import {TEST_EXECUTION_OBLIGATION, commandObligations, settledResultsOf} from '../test-execution-continuation.js';
import {collectInvalidatedTests, dependencyDigest, indexBlobsByDirectory, invertImporters, testClosurePaths, treeBlobs} from '../test-execution-delta.js';
import {EXECUTION_REPORT_SCHEMA, readExecutionReport, readExecutionRuns, readGateSections} from '../test-execution-report.js';
import {describeEnvelope, envelopeForDeltaComparison} from '../test-execution-sections.js';

const [A, S, b] = [Array.prototype, String.prototype, (fn) => Function.call.bind(fn)];
const [arrayEvery, arrayIncludes, arraySome] = [b(A.every), b(A.includes), b(A.some)];
const [stringEndsWith, stringStartsWith, stringTrim] = [b(S.endsWith), b(S.startsWith), b(S.trim)];
const SHADOW_PLAN_SCHEMA = 'lagrange-local-corpus-shadow-plan/v1';
const SHADOW_RECONCILIATION_SCHEMA = 'lagrange-local-corpus-shadow-reconciliation/v1';
const SHADOW_GLOBAL_REFUSAL = Object.freeze({
  INVALID_COMMIT_RANGE: 'invalid-commit-range', SOURCE_EXPIRED: 'source-expired', ENVELOPE_INCOMPATIBLE: 'envelope-incompatible', SOURCE_REPORT_UNAVAILABLE_OR_INVALID: 'source-report-unavailable-or-invalid',
  SOURCE_UNTYPED_FAILURE: 'source-untyped-failure', SOURCE_SUPERSEDED_OR_INTERRUPTED_UNVERIFIED: 'source-superseded-or-interrupted-unverified', SOURCE_NON_TEST_OBLIGATION_FAILED: 'source-non-test-obligation-failed',
  PROOF_MACHINERY_CHANGED: 'proof-machinery-changed', GLOBAL_INPUT_CHANGED: 'global-input-changed', IMPACT_METADATA_UNAVAILABLE: 'impact-metadata-unavailable',
});
const SHADOW_OBLIGATION_REASON = Object.freeze({
  MANDATORY_SAFETY_SPINE: 'mandatory-safety-spine', MANDATORY_WHOLE_REPO_AREA: 'mandatory-whole-repo-area', MANDATORY_EXTERNAL_TOOLCHAIN: 'mandatory-external-toolchain', MANDATORY_RESOURCE_EXCLUSIVE: 'mandatory-resource-exclusive',
  MANDATORY_HOST_PROGRAM_REQUIREMENT: 'mandatory-host-program-requirement', MANDATORY_DIRECTORY_OBSERVER: 'mandatory-directory-observer', SOURCE_NOT_EXECUTED: 'source-not-executed', SOURCE_INTERRUPTED: 'source-interrupted',
  SOURCE_FAILED: 'source-failed', SOURCE_ZERO_ASSERTIONS: 'source-zero-assertions', SOURCE_PASSED_ON_RETRY: 'source-passed-on-retry', SOURCE_RUN_CHECKOUT_INVALID: 'source-run-checkout-invalid',
  INVALIDATED_CHANGED_TEST: 'invalidated-changed-test', INVALIDATED_COMMITTED_SELECTION: 'invalidated-committed-selection', INVALIDATED_IMPORT_OR_OBSERVER: 'invalidated-import-or-observer',
  INVALIDATED_DEPENDENCY_DIGEST: 'invalidated-dependency-digest', INVALIDATED_ENV_OBSERVATION: 'invalidated-env-observation', REUSABLE_UNCHANGED_CLEAN_PASS: 'reusable-unchanged-clean-pass',
});
const [G, R, FULL_SHA, EMPTY] = [SHADOW_GLOBAL_REFUSAL, SHADOW_OBLIGATION_REASON, /^[0-9a-f]{40}$/u, Object.freeze({})];
const NO_EXEC = Object.freeze({authoritative: false, mintsReceipt: false, skipsExecution: false});
const WHOLE_REPO_RE = /^test\/(scripts|solve|release|packaging|helm|sea|invariants|closure|model|authoring|contract|examples)\//u;
const CORPUS_MACHINERY_EXACT = Object.freeze(['scripts/checks/local-corpus-observation.js', 'scripts/execution-census/local-corpus-shadow-plan.js', 'scripts/test-execution-retention.js']);
const CORPUS_MACHINERY_RE = Object.freeze([/^scripts\/lab\/nightly-[^/]+\.js$/u, /^scripts\/solve\/nightly-[^/]+\.js$/u, /^scripts\/nightly-lab-[^/]+\.js$/u]);
const GATE_CHECKS = Object.freeze(['checkout-preparation', 'injection-links', 'checkout-integrity']);
const GLOBAL_EXACT = Object.freeze([PACKAGE_MANIFEST_PATH, PACKAGE_LOCKFILE_PATH]);
const INTERRUPTED_STATES = Object.freeze([LOCAL_CORPUS_STATE.SUPERSEDED,
  LOCAL_CORPUS_STATE.LOST, LOCAL_CORPUS_STATE.RUNNING]);
const CLI_FLAGS = Object.freeze({'--from': 'fromSha', '--to': 'toSha', '--source-report': 'sourceReportPath', '--source-state': 'sourceStatePath', '--root': 'root'});
const DEFAULT_OPTS = Object.freeze({fromSha: null, toSha: null, sourceReportPath: null,
  sourceStatePath: null, sourceSectionsPath: null, sourceEnvelope: null, sourceTimestampMs: null,
  planned: null, resultsRoots: null, maxAgeMs: 24 * 60 * 60 * 1000, continuationOwners: null});
const NO_ACTUAL_SAVINGS = Object.freeze({fullCpuMs: null, remainingCpuMs: null, savedCpuMs: null,
  savedCpuRatio: null, fullSingleHostWallMs: null, remainingSingleHostWallMs: null,
  savedSingleHostWallMs: null});
const C = Object.freeze({
  UTF8: 'utf8', NL: '\n', SEP: ', ', REV_PARSE: 'rev-parse', SHOW: 'show', TREE: '^{tree}', CHANGED: 'changed ', UNKNOWN: 'unknown', DECIMALS: 4, PCT: 100, SHORT: 12, TOP: 8, OK: 0, USAGE_EXIT: 2, JSON_FLAG: '--json', NONE: 'none',
  GATE_FAIL: 'gate-section-failed', BAD_SHAS: 'distinct 40-char SHAs required', TREE_BAD: 'commit tree unavailable', REPORT_BAD: 'source report missing/invalid', CAND_BAD: 'source candidate mismatch', DELTA_BAD: 'deltaContinuation source refused',
  TS_BAD: 'source timestamp unavailable', EXPIRED: 'source exceeded TTL', UNVERIFIED: 'superseded/interrupted without verified gate integrity', ENV_MISSING: 'source envelope missing', ENV_DIFF: 'execution envelope mismatch',
  SEAL_DIFF: 'checkout import graph seal does not match target commit', NEED_VAL: 'missing value for ', BAD_ARG: 'unknown argument: ', NEED_REQ: 'missing --from, --to, or --source-report',
  HEADER: '[local-corpus-shadow] SHADOW ONLY (authoritative=false, skipsExecution=false, mintsReceipt=false)', DIAG: 'unverified-interrupted-diagnostic (NON-AUTHORITATIVE): ',
  USAGE: 'usage: node scripts/execution-census/local-corpus-shadow-plan.js --from <sha> --to <sha> --source-report <path> [--source-state <path>] [--root <path>] [--json]',
});
const listOf = (v) => (Array.isArray(v) ? v : []);
const isRec = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasStr = (v) => typeof v === 'string' && v !== '';
const isCleanRun = (r, sha, tree) =>
  r?.checkout?.head === sha && r?.checkout?.tree === tree && r?.checkout?.clean === true;
const isSingleCleanPass = (r) => r?.ok === true && Number(r?.assertions) > 0 &&
  listOf(r?.attempts).length === 1 && r.attempts[0]?.ok === true;
const addRef = (refs, code, detail) => {
  if (!arraySome(refs, (e) => e.code === code && e.detail === detail)) refs.push({code, detail});
  return null;
};
const addMeta = (refs, detail) => addRef(refs, G.IMPACT_METADATA_UNAVAILABLE, detail);
const addSrc = (refs, detail) => addRef(refs, G.SOURCE_REPORT_UNAVAILABLE_OR_INVALID, detail);
const gitRun = (root, args, git) =>
  git(args, {cwd: root, encoding: C.UTF8, env: gitProcessEnvironment()});
const gitShow = (root, rev, rel, git) => {
  const r = gitRun(root, [C.SHOW, `${rev}:${rel}`], git);
  return r?.status === C.OK ? String(r.stdout || '') : null;
};
const parseJson = (text) => {
  try {
    return typeof text === 'string' ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};
const gitTreeOf = (root, sha, git) => {
  const r = FULL_SHA.test(String(sha)) ? gitRun(root, [C.REV_PARSE, `${sha}${C.TREE}`], git) : null;
  const t = r?.status === C.OK ? stringTrim(String(r.stdout || '')) : '';
  return FULL_SHA.test(t) ? t : null;
};
const siblingPath = (rp, suffix) => {
  if (!hasStr(rp) || !stringEndsWith(rp, LOCAL_CORPUS_SUFFIX.REPORT)) return null;
  const p = `${rp.slice(0, -LOCAL_CORPUS_SUFFIX.REPORT.length)}${suffix}`;
  return fs.existsSync(p) ? p : null;
};
const estimateCostsMap = (root, files, resultsRoots, target) => {
  const roots = Array.isArray(resultsRoots) ? resultsRoots : lastResultsRoots(root);
  const costs = estimateFileCosts(planClassifiedTestFiles(root, files, roots), roots);
  for (const c of costs) target.set(c.file, c);
};
const cmdTs = (c) => (Number.isFinite(c?.finishedAt) ? c.finishedAt : c?.startedAt);
const shortSha = (s) => (hasStr(s) ? s.slice(0, C.SHORT) : C.NONE);
function resolveSourceTs(inp) {
  const [sr, st] = [inp.sourceReport || EMPTY, inp.sourceState || EMPTY];
  let maxCmd = 0;
  for (const c of listOf(sr.commands)) if (cmdTs(c) > maxCmd) maxCmd = cmdTs(c);
  for (const v of [inp.sourceTimestampMs, st.finishedAt, st.startedAt, st.retainedAt, maxCmd]) {
    if (Number.isFinite(v) && v > 0) return v;
  }
  try {
    return hasStr(inp.sourceReportPath) ? fs.statSync(inp.sourceReportPath).mtimeMs || null : null;
  } catch {
    return null;
  }
}
function checkGateIntegrity(sr, gateSections) {
  let secOk = false;
  for (const gate of listOf(gateSections)) {
    const ok = new Set();
    for (const c of listOf(gate?.checks)) {
      if (c?.ok !== true) return {failed: true, verified: false};
      ok.add(String(c.obligation));
    }
    if (arrayEvery(GATE_CHECKS, (n) => ok.has(n))) secOk = true;
  }
  const cmdBad = arraySome(listOf(sr?.commands),
    (c) => arrayIncludes(GATE_CHECKS, c?.obligation) && c.exitStatus !== C.OK);
  return {failed: cmdBad, verified: !cmdBad && secOk};
}
const matchesDiagRun = (run, sha, tree) => !sha || (run?.checkout?.head === sha &&
  run?.checkout?.clean === true && (!tree || !run?.checkout?.tree || run.checkout.tree === tree));
const inPlan = (set, f) => set.size === 0 || set.has(f);
function buildInterruptedDiag(inp) {
  const srRuns = listOf((inp.sourceReport || EMPTY).runs);
  const runs = srRuns.length > 0 ? srRuns :
    (inp.sectionsPath ? readExecutionRuns(inp.sectionsPath) : []);
  const clean = new Set();
  let estimatedCpuMs = 0;
  for (const run of runs) {
    if (!matchesDiagRun(run, inp.fromSha, inp.fromTree)) continue;
    for (const r of settledResultsOf(run)) {
      if (!isSingleCleanPass(r) || clean.has(r.file) || !inPlan(inp.fullPlanSet, r.file)) continue;
      clean.add(r.file);
      estimatedCpuMs += (inp.costByFile.get(r.file) || EMPTY).ms || 0;
    }
  }
  return {settledPassCount: clean.size, estimatedCpuMs};
}
function sourceEnvelopes(inp) {
  if (isRec(inp.sourceEnvelope)) return [inp.sourceEnvelope];
  const stEnv = (inp.sourceState || EMPTY).envelope;
  const list = isRec(stEnv) ? [stEnv] : [];
  for (const r of listOf((inp.sourceReport || EMPTY).runs)) {
    if (isCleanRun(r, inp.fromSha, inp.fromTree) && isRec(r.envelope)) list.push(r.envelope);
  }
  return list;
}
function checkEnvelopes(inp) {
  const list = sourceEnvelopes(inp);
  if (list.length === 0) return addRef(inp.refusals, G.ENVELOPE_INCOMPATIBLE, C.ENV_MISSING);
  const ml = MOVIELENS_DATA_RELATIVE_PATH;
  const tComp = envelopeForDeltaComparison(inp.targetEnvelope);
  const [tJson, tMl] = [JSON.stringify(tComp), (tComp.inputs || EMPTY)[ml]];
  for (const cand of list) {
    const comp = envelopeForDeltaComparison(cand) || EMPTY;
    if ((comp.inputs || EMPTY)[ml] !== tMl) addRef(inp.refusals, G.GLOBAL_INPUT_CHANGED, ml);
    if (JSON.stringify(comp) !== tJson) addRef(inp.refusals, G.ENVELOPE_INCOMPATIBLE, C.ENV_DIFF);
  }
  return list[0];
}
function classifyGlobalPath(p, ctx) {
  if (isInertPath(p) || p === IMPORT_GRAPH_SEAL_PATH || ctx.machinerySet.has(p)) return false;
  if (isTestSupportPath(p) || arrayIncludes(GLOBAL_EXACT, p)) return true;
  if (isTestCensusPath(p)) {
    if (ctx.blobsTo.has(p) && !Object.hasOwn(ctx.classes, p)) addMeta(ctx.refusals, p);
    return false;
  }
  const v = categoryForPath(p, ctx.classes);
  if (!v.category) return Boolean(addMeta(ctx.refusals, p));
  return v.category === CATEGORY_RELEASE_PROOF || v.subsystem === SUBSYSTEM_TEST_INFRASTRUCTURE;
}
const isExtraMachinery = (p, extras) => arrayIncludes(CORPUS_MACHINERY_EXACT, p) ||
  arrayIncludes(extras, p) || arraySome(CORPUS_MACHINERY_RE, (re) => re.test(p));
function checkChangedPathRefusals(inp) {
  const [hits, extras] = [[...proofMachineryChanges(inp.changedPaths)],
    listOf(inp.continuationOwners)];
  for (const p of inp.changedPaths) if (isExtraMachinery(p, extras)) hits.push(p);
  const machinery = [...new Set(hits)].sort();
  if (machinery.length > 0) addRef(inp.refusals, G.PROOF_MACHINERY_CHANGED, machinery.join(C.SEP));
  const [machinerySet, globals] = [new Set(machinery), []];
  const gCtx = {...inp, machinerySet};
  for (const p of inp.changedPaths) if (classifyGlobalPath(p, gCtx)) globals.push(p);
  for (const prob of listOf(inp.committed?.rangeProblems)) {
    if (!machinerySet.has(prob) && !stringStartsWith(String(prob), C.CHANGED)) globals.push(prob);
  }
  if (globals.length > 0) {
    addRef(inp.refusals, G.GLOBAL_INPUT_CHANGED, [...new Set(globals)].sort().join(C.SEP));
  }
}
function loadTargetMetadata({root, toSha, git, refusals}) {
  const m = parseJson(gitShow(root, toSha, SUBSYSTEM_MANIFEST_PATH, git));
  const sp = listOf(parseJson(gitShow(root, toSha, SAFETY_SPINE_PATH, git))?.[
    SAFETY_SPINE_TESTS_FIELD]);
  if (!isRec(m?.classes)) return addMeta(refusals, SUBSYSTEM_MANIFEST_PATH);
  if (sp.length === 0) return addMeta(refusals, SAFETY_SPINE_PATH);
  const sealed = loadSealedImporters(root);
  if (!sealed.ok) return addMeta(refusals, sealed.problem);
  const cSeal = gitShow(root, toSha, IMPORT_GRAPH_SEAL_PATH, git);
  const lPath = path.join(root, IMPORT_GRAPH_SEAL_PATH);
  const lSeal = fs.existsSync(lPath) ? fs.readFileSync(lPath, C.UTF8) : null;
  if (cSeal === null || lSeal === null || stringTrim(cSeal) !== stringTrim(lSeal)) {
    return addMeta(refusals, C.SEAL_DIFF);
  }
  return {manifest: {classes: m.classes, observations: m.observations ?? {}},
    safetySpine: new Set(sp), importers: sealed.importers};
}
const isHostReq = (k) => !Object.hasOwn(REQUIRED_DATASETS, k);
function resolveFullPlanAndCosts({root, planned, resultsRoots, refusals}) {
  const [costByFile, hostProgramFiles] = [new Map(), new Set()];
  let [fullPlan, resourceClasses] = [[], {}];
  try {
    const raw = Array.isArray(planned) ? planned : wholeCorpusFiles(root);
    fullPlan = [...new Set(listOf(raw))].sort();
    if (fullPlan.length > 0) {
      const res = deriveResourceClasses(root);
      if (res.problems.length > 0) addMeta(refusals, res.problems.join(C.SEP));
      else resourceClasses = res.classes;
      estimateCostsMap(root, fullPlan, resultsRoots, costByFile);
      for (const [f, reqs] of Object.entries(deriveTestRequirements(root, fullPlan))) {
        if (arraySome(Object.keys(reqs), isHostReq)) hostProgramFiles.add(f);
      }
    }
  } catch (error) {
    addMeta(refusals, error.message);
  }
  for (const f of fullPlan) {
    if (!costByFile.has(f)) costByFile.set(f, {file: f, jobs: 1, ms: 0, lane: C.UNKNOWN});
  }
  return {fullPlan, costByFile, resourceClasses, hostProgramFiles};
}
function addClean(outcomes, interrupted, continued, runId, res) {
  interrupted.delete(res.file);
  const att = Array.isArray(res.attempts) ? res.attempts : null;
  const cur = outcomes.get(res.file) ?? {count: 0, fail: false,
    retry: continued.has(res.file), zero: false, ok: false, n: 0, runId};
  cur.count += att ? att.length : 0;
  if (res.ok !== true) Object.assign(cur, {fail: true, ok: false});
  else if (!(Number(res.assertions) > 0)) Object.assign(cur, {zero: true, ok: false});
  else {
    const retried = cur.fail || !att || att.length !== 1 || arraySome(att, (a) => a?.ok !== true);
    if (retried) cur.retry = true;
    Object.assign(cur, {ok: true, n: Number(res.assertions), runId});
  }
  outcomes.set(res.file, cur);
}
function markInvalidRun(rn, target) {
  for (const f of listOf(rn.planned)) target.add(f);
  for (const r of settledResultsOf(rn)) if (r && r.file) target.add(r.file);
}
function inspectSourceOutcomes(report, fromSha, fromTree) {
  const [sr, outcomes, interrupted, checkoutInvalid] = [
    report || EMPTY, new Map(), new Set(), new Set(),
  ];
  const cont = new Set(listOf((sr.continuation || EMPTY).files));
  for (const run of listOf(sr.runs)) {
    const rn = run || EMPTY;
    if (!isCleanRun(rn, fromSha, fromTree)) {
      markInvalidRun(rn, checkoutInvalid);
      continue;
    }
    if (rn.complete !== true) for (const f of listOf(rn.planned)) interrupted.add(f);
    for (const r of settledResultsOf(rn)) {
      if (r && r.file) addClean(outcomes, interrupted, cont, rn.runId, r);
    }
  }
  return {outcomes, interrupted, checkoutInvalid};
}
function collectMandatory(f, ctx) {
  const [r, rc, dir] = [[], ctx.resourceClasses[f], ctx.obs?.[f]?.[OBSERVATION_KIND_DIRECTORY]];
  if (ctx.metadata.safetySpine.has(f)) r.push(R.MANDATORY_SAFETY_SPINE);
  if (rc === RESOURCE_CLASS_EXTERNAL_TOOLCHAIN) r.push(R.MANDATORY_EXTERNAL_TOOLCHAIN);
  if (rc === RESOURCE_CLASS_EXCLUSIVE) r.push(R.MANDATORY_RESOURCE_EXCLUSIVE);
  if (ctx.hostProgramFiles.has(f)) r.push(R.MANDATORY_HOST_PROGRAM_REQUIREMENT);
  if (listOf(dir).length > 0) r.push(R.MANDATORY_DIRECTORY_OBSERVER);
  if (WHOLE_REPO_RE.test(f)) r.push(R.MANDATORY_WHOLE_REPO_AREA);
  return r;
}
function collectSourceReasons(f, {outcomes, interrupted, checkoutInvalid}) {
  const r = checkoutInvalid.has(f) ? [R.SOURCE_RUN_CHECKOUT_INVALID] : [];
  const e = outcomes.get(f);
  let pass = null;
  if (!e) {
    if (interrupted.has(f)) r.push(R.SOURCE_INTERRUPTED);
    else if (r.length === 0) r.push(R.SOURCE_NOT_EXECUTED);
  } else if (!e.ok) {
    r.push(e.zero && !e.fail ? R.SOURCE_ZERO_ASSERTIONS : R.SOURCE_FAILED);
  } else if (e.retry || e.count !== 1) {
    r.push(R.SOURCE_PASSED_ON_RETRY);
  } else if (r.length === 0) {
    pass = e;
  }
  return {reasons: r, pass};
}
function collectInvalidators(f, ctx) {
  const r = [];
  if (ctx.changedSet.has(f)) r.push(R.INVALIDATED_CHANGED_TEST);
  if (ctx.committedSet.has(f)) r.push(R.INVALIDATED_COMMITTED_SELECTION);
  if (ctx.deltaInv.has(f)) r.push(R.INVALIDATED_IMPORT_OR_OBSERVER);
  const dig = (b, d) => dependencyDigest(testClosurePaths(f, ctx.imports, ctx.obs, b, d), b);
  const [dFrom, dTo] = [dig(ctx.blobsFrom, ctx.dirFrom), dig(ctx.blobsTo, ctx.dirTo)];
  if (!dFrom || !dTo || dFrom !== dTo) r.push(R.INVALIDATED_DEPENDENCY_DIGEST);
  const envBad = arraySome(listOf(ctx.obs?.[f]?.[OBSERVATION_KIND_ENV]), (n) =>
    !Object.hasOwn(ctx.pinnedEnv, n) ||
    ctx.sourceEnvelope?.env?.[n] !== ctx.targetEnvelope?.env?.[n]);
  if (envBad) r.push(R.INVALIDATED_ENV_OBSERVATION);
  return {reasons: r, digestTo: dTo};
}
function laneWallMs(durations, jobs) {
  if (durations.length === 0) return 0;
  const [w, slots] = [jobs > 1 ? jobs : 1, new Array(jobs > 1 ? jobs : 1).fill(0)];
  for (const ms of w === 1 ? durations : [...durations].sort((a, b) => b - a)) {
    let best = 0;
    for (let i = 1; i < w; i += 1) if (slots[i] < slots[best]) best = i;
    slots[best] += ms;
  }
  return Math.max(...slots);
}
function buildSavings(fullPlan, reusedSet, costByFile) {
  const buckets = new Map();
  for (const f of fullPlan) {
    const c = costByFile.get(f) ?? {jobs: 1, ms: 0, lane: C.UNKNOWN};
    const b = buckets.get(c.lane) ?? {jobs: c.jobs, full: [], rem: [], reusedCount: 0};
    b.full.push(c.ms);
    if (reusedSet.has(f)) b.reusedCount += 1;
    else b.rem.push(c.ms);
    buckets.set(c.lane, b);
  }
  const byLane = {};
  let [fCpu, rCpu, fWall, rWall] = [0, 0, 0, 0];
  for (const lane of [...buckets.keys()].sort()) {
    const b = buckets.get(lane);
    const [lc, lr, lw, lrw] = [laneWallMs(b.full, 1), laneWallMs(b.rem, 1),
      laneWallMs(b.full, b.jobs), laneWallMs(b.rem, b.jobs)];
    byLane[lane] = {jobs: b.jobs, fullCount: b.full.length, reusedCount: b.reusedCount,
      remainingCount: b.rem.length, fullCpuMs: lc, remainingCpuMs: lr, savedCpuMs: lc - lr,
      fullWallMs: lw, remainingWallMs: lrw, savedWallMs: lw - lrw};
    [fCpu, rCpu, fWall, rWall] = [fCpu + lc, rCpu + lr, fWall + lw, rWall + lrw];
  }
  const savedCpuMs = fCpu - rCpu;
  return {fullCpuMs: fCpu, remainingCpuMs: rCpu, savedCpuMs,
    savedCpuRatio: fCpu > 0 ? Number((savedCpuMs / fCpu).toFixed(C.DECIMALS)) : 0,
    fullSingleHostWallMs: fWall, remainingSingleHostWallMs: rWall,
    savedSingleHostWallMs: fWall - rWall, byLane};
}
function buildPlanRecord(d) {
  const [reusedSet, counts, reasonCounts] = [new Set(), {}, {}];
  for (const e of d.proposedReused) {
    reusedSet.add(e.file);
    counts[e.reason] = (counts[e.reason] ?? 0) + 1;
  }
  for (const e of d.proposedRemaining) for (const r of e.reasons) counts[r] = (counts[r] ?? 0) + 1;
  for (const k of Object.keys(counts).sort()) reasonCounts[k] = counts[k];
  return {schema: SHADOW_PLAN_SCHEMA, ...NO_EXEC, admitted: d.admitted, fromSha: d.fromSha,
    fromTree: d.fromTree, toSha: d.toSha, toTree: d.toTree, sourceReportPath: d.sourceReportPath,
    sourceStatePath: d.statePath, globalRefusals: d.globalRefusals, changedPaths: d.changedPaths,
    fullPlanCount: d.fullPlan.length, proposedReusedCount: d.proposedReused.length,
    proposedRemainingCount: d.proposedRemaining.length, proposedReused: d.proposedReused,
    proposedRemaining: d.proposedRemaining,
    savings: buildSavings(d.fullPlan, reusedSet, d.costByFile), reasonCounts,
    unverifiedInterruptedDiagnostic: d.diagnostic};
}
function refusePlan(ctx, fullPlan, costByFile, changedPaths, diagnostic) {
  const codes = [...new Set(Array.from(ctx.refusals, (r) => r.code))].sort();
  const proposedRemaining = Array.from(fullPlan, (file) => {
    const c = costByFile.get(file) || {lane: C.UNKNOWN, ms: 0};
    return {file, lane: c.lane, estimatedMs: c.ms, reasons: [...codes]};
  });
  return buildPlanRecord({...ctx, admitted: false, globalRefusals: ctx.refusals, changedPaths,
    fullPlan, costByFile, proposedReused: [], proposedRemaining, diagnostic});
}
function checkSourceShape(sr, fromSha, fromTree, refusals) {
  const ok = isRec(sr) && sr.schema === EXECUTION_REPORT_SCHEMA && isRec(sr.candidate) &&
    arrayEvery([sr.commands, sr.planned, sr.runs], Array.isArray);
  if (!ok) return Boolean(addSrc(refusals, C.REPORT_BAD));
  if (sr.deltaContinuation !== undefined) addSrc(refusals, C.DELTA_BAD);
  const c = sr.candidate;
  if (c.sha !== fromSha || c.tree !== fromTree || c.clean !== true) addSrc(refusals, C.CAND_BAD);
  return true;
}
function validateSourceObligations(inp, gate) {
  const {refusals, sourceReport: sr, fromSha, fromTree} = inp;
  const owed = commandObligations(sr, {inSubject: (r) => isCleanRun(r, fromSha, fromTree)});
  if (owed.obligations.length > 0 || gate.failed) {
    addRef(refusals, G.SOURCE_NON_TEST_OBLIGATION_FAILED,
      owed.obligations.join(C.SEP) || C.GATE_FAIL);
  }
  if (owed.untyped.length > 0) addRef(refusals, G.SOURCE_UNTYPED_FAILURE, owed.untyped.join(C.SEP));
  const ts = resolveSourceTs(inp);
  if (ts === null || !(inp.now - ts < inp.maxAgeMs)) {
    addRef(refusals, G.SOURCE_EXPIRED, ts === null ? C.TS_BAD : C.EXPIRED);
  }
  return checkEnvelopes(inp);
}
function validateSourceGates(inp) {
  const {refusals, sourceReport: sr, sourceState: st, gateSections, fromSha, fromTree} = inp;
  const gate = checkGateIntegrity(sr, gateSections);
  const stHit = isRec(st) && (arrayIncludes(INTERRUPTED_STATES, st.state) || hasStr(st.signal));
  const interrupted = stHit || arraySome(listOf(sr?.commands), (c) => hasStr(c?.signal)) ||
    arraySome(listOf(sr?.runs), (r) => r?.complete !== true);
  let diagnostic = null;
  if (interrupted && !gate.verified) {
    addRef(refusals, G.SOURCE_SUPERSEDED_OR_INTERRUPTED_UNVERIFIED, C.UNVERIFIED);
    diagnostic = buildInterruptedDiag(inp);
  }
  if (!checkSourceShape(sr, fromSha, fromTree, refusals)) return {diagnostic, sourceEnvelope: null};
  return {diagnostic, sourceEnvelope: validateSourceObligations(inp, gate)};
}
function evaluateCommitted(ctx) {
  const wrapGit = (a, o) => ctx.git(a, {encoding: C.UTF8, env: gitProcessEnvironment(), ...o});
  const committed = evaluateCommittedChangeSelection({baseSha: ctx.fromSha, subjectSha: ctx.toSha,
    cwd: ctx.root, git: wrapGit});
  if (!committed.ok || committed.selection?.kind === SELECTION_REFUSED) {
    const det = [...listOf(committed.rangeProblems), ...listOf(committed.selection?.refusals)];
    addMeta(ctx.refusals, det.join(C.SEP));
  }
  return committed;
}
function loadRangeAndMeta(ctx) {
  const {root, fromSha, fromTree, toSha, toTree, continuationOwners, git, refusals} = ctx;
  const both = Boolean(fromTree && toTree);
  const committed = both ? evaluateCommitted(ctx) : null;
  const metadata = toTree ? loadTargetMetadata(ctx) : null;
  const [blobsFrom, blobsTo] = both ?
    [treeBlobs(root, fromSha, git), treeBlobs(root, toSha, git)] : [null, null];
  if (both && (!blobsFrom || !blobsTo)) addMeta(refusals, C.TREE_BAD);
  const changedPaths = committed ? listOf(committed.changedPaths) : [];
  if (both && metadata && blobsTo) {
    checkChangedPathRefusals({refusals, changedPaths, blobsTo, classes: metadata.manifest.classes,
      committed, continuationOwners});
  }
  return {changedPaths, committed, metadata, blobsFrom, blobsTo};
}
function evaluateObligations(ctx) {
  const [srcOut, meta] = [inspectSourceOutcomes(ctx.sourceReport, ctx.fromSha, ctx.fromTree),
    ctx.metadata];
  const ev = {...ctx, obs: meta.manifest.observations, changedSet: new Set(ctx.changedPaths),
    committedSet: new Set(listOf((ctx.committed?.selection || EMPTY).files)),
    deltaInv: collectInvalidatedTests({changedPaths: ctx.changedPaths, dailyPlan: {tests: []},
      importers: meta.importers, manifest: meta.manifest}),
    imports: invertImporters(meta.importers), pinnedEnv: (ctx.targetEnvelope || EMPTY).env || EMPTY,
    dirFrom: indexBlobsByDirectory(ctx.blobsFrom), dirTo: indexBlobsByDirectory(ctx.blobsTo)};
  const [proposedReused, proposedRemaining] = [[], []];
  for (const file of ctx.fullPlan) {
    const cost = ctx.costByFile.get(file) || {lane: C.UNKNOWN, ms: 0};
    const [src, inv] = [collectSourceReasons(file, srcOut), collectInvalidators(file, ev)];
    const reasons = [...collectMandatory(file, ev), ...src.reasons, ...inv.reasons];
    if (reasons.length === 0 && src.pass && inv.digestTo) {
      proposedReused.push({file, fromSha: ctx.fromSha, fromTree: ctx.fromTree,
        runId: src.pass.runId, dependencyDigest: inv.digestTo, assertions: src.pass.n,
        lane: cost.lane, estimatedMs: cost.ms, reason: R.REUSABLE_UNCHANGED_CLEAN_PASS});
    } else proposedRemaining.push({file, lane: cost.lane, estimatedMs: cost.ms, reasons});
  }
  return buildPlanRecord({...ctx, admitted: true, globalRefusals: [], proposedReused,
    proposedRemaining, diagnostic: null});
}
function normalizeOpts(o) {
  const cfg = {...DEFAULT_OPTS, root: process.cwd(), env: process.env, now: Date.now(),
    git: spawnGit, ...o};
  const S = LOCAL_CORPUS_SUFFIX;
  const statePath = cfg.sourceStatePath ?? siblingPath(cfg.sourceReportPath, S.STATE);
  const sectionsPath = cfg.sourceSectionsPath ?? siblingPath(cfg.sourceReportPath, S.SECTIONS);
  const sourceReport = o.sourceReport !== undefined ? o.sourceReport :
    (cfg.sourceReportPath ? readExecutionReport(cfg.sourceReportPath) : null);
  const sourceState = o.sourceState !== undefined ? o.sourceState :
    (statePath && fs.existsSync(statePath) ? parseJson(fs.readFileSync(statePath, C.UTF8)) : null);
  const gateSections = Array.isArray(o.sourceGateSections) ? o.sourceGateSections :
    (sectionsPath ? readGateSections(sectionsPath) : []);
  return {...cfg, statePath, sectionsPath, sourceReport, sourceState, gateSections};
}
function resolveCommitTrees(cfg, refusals) {
  const ok = FULL_SHA.test(String(cfg.fromSha)) && FULL_SHA.test(String(cfg.toSha)) &&
    cfg.fromSha !== cfg.toSha;
  const fromTree = ok ? gitTreeOf(cfg.root, cfg.fromSha, cfg.git) : null;
  const toTree = ok ? gitTreeOf(cfg.root, cfg.toSha, cfg.git) : null;
  if (!ok || !fromTree || !toTree) {
    addRef(refusals, G.INVALID_COMMIT_RANGE, ok ? C.TREE_BAD : C.BAD_SHAS);
  }
  return {validRange: ok, fromTree, toTree};
}
function planLocalCorpusShadow(options) {
  const [cfg, refusals] = [normalizeOpts(options), []];
  const {validRange, fromTree, toTree} = resolveCommitTrees(cfg, refusals);
  const base = {...cfg, refusals, fromTree, toTree};
  if (!validRange && cfg.sourceReport === null && cfg.sourceState === null) {
    addSrc(refusals, C.REPORT_BAD);
    const fullPlan = Array.isArray(cfg.planned) ? [...new Set(cfg.planned)].sort() : [];
    return refusePlan(base, fullPlan, new Map(), [], null);
  }
  const [planInfo, targetEnvelope] = [resolveFullPlanAndCosts(base),
    describeEnvelope(cfg.root, cfg.env, {prepared: true})];
  const srcCheck = validateSourceGates({...base, fullPlanSet: new Set(planInfo.fullPlan),
    costByFile: planInfo.costByFile, targetEnvelope});
  const range = loadRangeAndMeta(base);
  if (refusals.length > 0 || !range.metadata) {
    return refusePlan(base, planInfo.fullPlan, planInfo.costByFile, range.changedPaths,
      srcCheck.diagnostic);
  }
  return evaluateObligations({...base, ...planInfo, ...range,
    sourceEnvelope: srcCheck.sourceEnvelope, targetEnvelope});
}
function mergeActualFile(results, s) {
  const att = listOf(s.attempts);
  const prev = results.get(s.file) ?? {executed: true, ok: false, retried: false,
    assertions: 0, attempts: [], reasons: []};
  const failNotes = [];
  for (const a of att) if (a?.ok !== true) failNotes.push(...listOf(a?.reasons));
  const retriedNow = att.length > 1 || (prev.attempts.length > 0 && !prev.ok) ||
    arraySome(att, (a) => a?.ok !== true);
  results.set(s.file, {executed: true, ok: s.ok === true && Number(s.assertions) > 0,
    retried: prev.retried || retriedNow, assertions: Number(s.assertions) || 0,
    attempts: [...prev.attempts, ...att], reasons: [...prev.reasons, ...failNotes]});
}
function collectActualResults(actualReport, toSha) {
  const results = new Map();
  for (const run of listOf(actualReport?.runs)) {
    if (toSha && run?.checkout?.head && run.checkout.head !== toSha) continue;
    for (const s of settledResultsOf(run)) if (s?.file) mergeActualFile(results, s);
  }
  return results;
}
function observedWallMs(actualReport) {
  let [total, count] = [0, 0];
  for (const c of listOf(actualReport?.commands)) {
    const isTest = c?.obligation === TEST_EXECUTION_OBLIGATION || c?.obligation === undefined;
    if (isTest && Number.isFinite(c?.durationMs) && c.durationMs >= 0) {
      total += c.durationMs;
      count += 1;
    }
  }
  return count > 0 ? total : null;
}
function fillExplicitCosts(entries, dur, byLane, map) {
  const read = dur instanceof Map ? (f) => dur.get(f) : (f) => dur[f];
  for (const {file, lane} of entries) {
    const [ms, jobs] = [read(file), (byLane[lane] || EMPTY).jobs || 1];
    if (Number.isFinite(ms)) map.set(file, {file, lane, jobs, ms});
  }
}
function resolveActualCosts(shadowPlan, {actualFileDurationsMs: dur, root, resultsRoots}) {
  const sp = shadowPlan || EMPTY;
  const entries = [...listOf(sp.proposedReused), ...listOf(sp.proposedRemaining)];
  const [map, byLane] = [new Map(), (sp.savings || EMPTY).byLane || EMPTY];
  if (dur instanceof Map || isRec(dur)) fillExplicitCosts(entries, dur, byLane, map);
  else if (root && entries.length > 0) {
    try {
      estimateCostsMap(root, Array.from(entries, (e) => e.file), resultsRoots, map);
    } catch {
      return map;
    }
  }
  return map;
}
function tallyReusedActual(reused, actualByFile) {
  const [failed, retried, missing] = [[], [], []];
  let passedClean = 0;
  for (const e of reused) {
    const a = actualByFile.get(e.file);
    if (!a || !a.executed) missing.push(e.file);
    else if (!a.ok) {
      failed.push({file: e.file, lane: e.lane, fromSha: e.fromSha,
        dependencyDigest: e.dependencyDigest, assertions: a.assertions, reasons: a.reasons});
    } else if (a.retried) {
      retried.push({file: e.file, lane: e.lane, fromSha: e.fromSha, attempts: a.attempts.length});
    } else passedClean += 1;
  }
  return {failed, retried, missing, passedClean,
    fnFree: failed.length === 0 && retried.length === 0 && missing.length === 0};
}
function reconcileLocalCorpusShadow(opts) {
  const [sp, actualReport] = [opts.shadowPlan || EMPTY, opts.actualReport];
  const [reused, remaining] = [listOf(sp.proposedReused), listOf(sp.proposedRemaining)];
  const [toSha, actualByFile] = [sp.toSha || null, collectActualResults(actualReport, sp.toSha)];
  const t = tallyReusedActual(reused, actualByFile);
  let remFailed = 0;
  for (const e of remaining) if ((actualByFile.get(e.file) || EMPTY).ok === false) remFailed += 1;
  const reusedFiles = Array.from(reused, (e) => e.file);
  const fullFiles = [...reusedFiles, ...Array.from(remaining, (e) => e.file)].sort();
  const actualMap = resolveActualCosts(sp, opts);
  const comp = actualMap.size > 0 ? buildSavings(fullFiles, new Set(reusedFiles), actualMap) : null;
  const {byLane: _omit, ...actualTotals} = comp || NO_ACTUAL_SAVINGS;
  return {schema: SHADOW_RECONCILIATION_SCHEMA, ...NO_EXEC, fromSha: sp.fromSha || null, toSha,
    admitted: sp.admitted === true, fullPlanCount: sp.fullPlanCount ?? fullFiles.length,
    proposedReusedCount: reused.length, proposedRemainingCount: remaining.length,
    reusedPassedCleanCount: t.passedClean, reusedFailedCount: t.failed.length,
    reusedRetriedCount: t.retried.length, reusedMissingCount: t.missing.length,
    falseNegativeFree: t.fnFree, reusedFailedFiles: t.failed, reusedRetriedFiles: t.retried,
    reusedMissingFiles: t.missing, remainingFailedCount: remFailed,
    predictedSavings: sp.savings || null,
    actualSavings: {measuredFiles: actualMap.size,
      observedCommandWallMs: observedWallMs(actualReport), ...actualTotals}};
}
function formatShadowPlanSummary(plan) {
  const p = plan || EMPTY;
  const lines = [C.HEADER, `range: ${shortSha(p.fromSha)} -> ${shortSha(p.toSha)} (admitted=${p.admitted === true})`,
    `plan: full=${p.fullPlanCount || 0}, proposedReused=${p.proposedReusedCount || 0}, ` +
      `proposedRemaining=${p.proposedRemainingCount || 0}`];
  for (const r of listOf(p.globalRefusals)) lines.push(`refusal: ${r.code}: ${r.detail}`);
  const [d, s] = [p.unverifiedInterruptedDiagnostic, p.savings];
  if (d) lines.push(`${C.DIAG}settledPassCount=${d.settledPassCount}, estimatedCpuMs=${d.estimatedCpuMs}`);
  if (s) lines.push(`savings: cpu=${s.savedCpuMs}ms/${s.fullCpuMs}ms (${(Number(s.savedCpuRatio) * C.PCT).toFixed(1)}%), singleHostWall=${s.savedSingleHostWallMs}ms/${s.fullSingleHostWallMs}ms`);
  const top = Object.entries(p.reasonCounts || EMPTY).sort((a, b) => b[1] - a[1]).slice(0, C.TOP);
  if (top.length > 0) lines.push(`reasons: ${Array.from(top, ([k, v]) => `${k}=${v}`).join(C.SEP)}`);
  return lines.join(C.NL);
}
function runCli(argv) {
  const p = {fromSha: null, toSha: null, sourceReportPath: null, sourceStatePath: null,
    root: process.cwd(), json: false};
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const tok = argv[i];
      if (tok === C.JSON_FLAG) p.json = true;
      else if (Object.hasOwn(CLI_FLAGS, tok)) {
        if (!hasStr(argv[i + 1])) throw new Error(`${C.NEED_VAL}${tok}`);
        p[CLI_FLAGS[tok]] = argv[++i];
      } else throw new Error(`${C.BAD_ARG}${tok}`);
    }
    if (!p.fromSha || !p.toSha || !p.sourceReportPath) throw new Error(C.NEED_REQ);
  } catch (error) {
    process.stderr.write(`${error.message}${C.NL}${C.USAGE}${C.NL}`);
    return C.USAGE_EXIT;
  }
  const plan = planLocalCorpusShadow(p);
  process.stdout.write(`${p.json ? JSON.stringify(plan, null, 2) : formatShadowPlanSummary(plan)}${C.NL}`);
  return C.OK;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
export {SHADOW_GLOBAL_REFUSAL, SHADOW_OBLIGATION_REASON, SHADOW_PLAN_SCHEMA,
  SHADOW_RECONCILIATION_SCHEMA, formatShadowPlanSummary, planLocalCorpusShadow,
  reconcileLocalCorpusShadow};
