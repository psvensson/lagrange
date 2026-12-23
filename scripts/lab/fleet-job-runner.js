// Canonical Harnessd native fleet job runner.
// Enforces one active slot per physical host with policy cadence (zero fixed
// settle sleep), minimal incremental bundles, Harnessd request bounds,
// dual read-only bind-mounted node_modules, private /tmp ownership checks,
// tracked-tree mutation checks, staged SHA-256 artifact relay, complete
// accounting, and bounded proven-BUSY replanning.

import {Buffer} from 'node:buffer';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {PROOF_CHECKOUT_GENERATORS} from '../checks/proof-checkout-preparation.js';
import {
  FLEET_ATTEMPT_ID_ENV, FLEET_REFUSAL_CODE, FleetOnlyRefusalError,
  compareHostPriority, validateNativeRequestBounds,
} from './fleet-policy.js';
import {
  MAX_BUSY_QUEUE_WAIT_MS, MAX_BUSY_RETRIES_PER_TASK,
  reconcileAndClassifyNativeFailure, withPhysicalHostSlot,
} from './fleet-native-contract.js';
import {
  DEFAULT_MAX_ARTIFACT_BYTES, buildExpectedArtifactsSpec, cleanupStagingDir,
  promoteStagedArtifacts, stageAndVerifyRelayedArtifacts,
} from './fleet-artifact-relay.js';
import {
  FLEET_ATTEMPT_ENV, FLEET_INVOCATION_STATE, FLEET_PLAN_DIGEST_ENV,
  appendReconciliationToEnvLedger, recordToEnvLedger,
} from './fleet-accounting.js';
import {
  isVerifiedProvenBusyNonStart, reobserveFreeEligiblePeer, shouldRestWaveWorkerAfterTask,
} from './fleet-busy-reroute.js';
import {callHarnessdNative, isolatedCommand} from './harnessd.js';
import {compareWaveWorkers, isWorkerThermallyHot} from './placement-batches.js';
import {prepareFleetSessionCached, resolveTreeSha} from './worker-preparation.js';

const JOB_MARKER = '__LAGRANGE_FLEET_JOB_RESULT__=';
const JOB_CHUNK_BEGIN = '__LAGRANGE_FLEET_JOB_BEGIN__=';
const JOB_CHUNK_LINE = '__LAGRANGE_FLEET_JOB_CHUNK__=';
const JOB_CHUNK_END = '__LAGRANGE_FLEET_JOB_END__=';
const LIMITS = Object.freeze({
  JOB_CHUNK_CHARS: 8192, BUNDLE_CHUNK_CHARS: 60 * 1024, DEFAULT_TIMEOUT_S: 900,
  MAX_CMD_OUTPUT_BYTES: 4 * 1024 * 1024, CPU_ITERS: 200000, CPU_BYTES: 32,
  US_PER_MS: 1000, MS_PER_SECOND: 1000, FACTOR_STEPS: 10, UUID_PREFIX_LEN: 8,
});
const NS_PER_MS = 1000000n;
const CFG = Object.freeze({
  UTF8: 'utf8', BASE64: 'base64', HASH_ALG: 'sha256', HEX: 'hex', SHELL: '/bin/sh',
  SHELL_C: '-c', HEAD_REV: 'HEAD', OP_RUN: 'run', EVENT_ABORT: 'abort', DEFAULT_STAGE: 'fleet-job',
  DEFAULT_MAJOR: '22', DEFAULT_LEGACY_REPO: '~/projects/lagrange', STATE_COMPLETE: 'COMPLETE',
  STATE_FAILED: 'FAILED', BUNDLE_DIR_PREFIX: 'lagrange-fleet-bundle-',
  BUNDLE_FILENAME: 'inc.bundle', FLEET_ENV_PREFIX: 'LAGRANGE_FLEET_',
});
const GIT_CMD = Object.freeze({
  REV_PARSE: Object.freeze(['rev-parse', '--verify']),
  IS_ANCESTOR: Object.freeze(['merge-base', '--is-ancestor']),
  UPDATE_REF: 'update-ref', DELETE_FLAG: '-d',
  BUNDLE_CREATE: Object.freeze(['bundle', 'create']), NOT_FLAG: '--not',
});
const TEXT = Object.freeze({
  JOIN_SEMI: '; ', DOT: '.', SPACE: ' ', ABSENT: 'absent', MISSING_CAP: 'missing capability',
  NO_DOCKER: 'native sandbox refuses host Docker socket exposure',
  MOVIELENS_MISMATCH: 'movielens dataset digest mismatch',
  PRIVATE_TMP_UNAVAILABLE: 'worker lacks private /tmp ownership capability',
  THERMAL_EXCEEDED: 'worker thermal headroom exceeded', JOB_FAILED: 'Harnessd native job failed',
  UNCLOSED_SCOPE: 'native execution scope not confirmed closed or lease unreleased',
  ARTIFACT_RELAY_FAILED: 'relayed artifact verification failed',
  NO_ELIGIBLE_WORKER: 'no eligible worker available', NO_ELIGIBLE_SHORT: 'no eligible worker',
});
const SHA40 = /^[0-9a-f]{40}$/u;
const PREDECESSOR_ARCHIVE_PATHS = Object.freeze(['package.json', 'scripts', 'src']);
const PREDECESSOR_OPTIONAL_PATHS = Object.freeze([
  'examples/service-data-affinity', 'eslint.config.js',
]);
let cachedControllerCpuSampleMs = null;

// Inline Node script run inside the worker's isolated checkout.
const WORKER_JOB_RUNNER_JS = [
  '(function runWorkerJob(){const fs=require("fs"),path=require("path"),crypto=require("crypto"),zlib=require("zlib"),{spawnSync}=require("child_process"),wt=process.argv[1];',
  'const spec=JSON.parse(zlib.gunzipSync(Buffer.from(process.argv[2],"base64")).toString("utf8"));const sha256=(b)=>crypto.createHash("sha256").update(b).digest("hex");',
  'const capText=(b)=>{const s=String(b||"");return s.length<=spec.maxOutputBytes?s:s.slice(0,spec.maxOutputBytes)+"\\n[truncated]\\n";};',
  'const readChildCpuMs=()=>{try{const s=fs.readFileSync("/proc/self/stat","utf8");const p=s.slice(s.lastIndexOf(")")+2).split(" ");return {u:Number(p[13]||0)*10,s:Number(p[14]||0)*10};}catch{return {u:0,s:0};}};',
  'const emitResult=(payload)=>{const gz=zlib.gzipSync(Buffer.from(JSON.stringify(payload),"utf8"));const d=sha256(gz);const b64=gz.toString("base64");process.stdout.write(spec.chunkBegin+d+"\\n");for(let i=0;i<b64.length;i+=spec.chunkChars)process.stdout.write(spec.chunkLine+b64.slice(i,i+spec.chunkChars)+"\\n");process.stdout.write(spec.chunkEnd+d+"\\n");};',
  'const t0=Date.now();for(const f of spec.injectFiles||[]){const data=zlib.gunzipSync(Buffer.from(f.gzipBase64,"base64"));if(sha256(data)!==f.sha256){emitResult({ok:false,error:"inject-digest-mismatch:"+f.relPath,results:[],artifacts:[],missingArtifacts:[],artifactErrors:[]});process.exitCode=1;return;}const dest=path.join(wt,f.relPath);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,data);}',
  'const envBase={...process.env,...(spec.env||{}),TMPDIR:"/tmp",LC_ALL:"C.UTF-8",LANG:"C.UTF-8",TZ:"UTC",LAGRANGE_PLACEMENT:"local",LAGRANGE_DISABLE_TELEMETRY:"1"};',
  'if(spec.prepareImportGraph){for(const g of spec.generators||[]){if(!fs.existsSync(path.join(wt,g.producer)))continue;const r=spawnSync(process.execPath,[g.producer,...g.args],{cwd:wt,env:envBase,encoding:"utf8"});if(r.status!==0){emitResult({ok:false,error:"generator-failed:"+g.name+":"+(r.stderr||r.stdout||r.status),results:[],artifacts:[],missingArtifacts:[],artifactErrors:[]});process.exitCode=1;return;}}const st=spawnSync("git",["-C",wt,"status","--porcelain","--untracked-files=no"],{encoding:"utf8"});if(String(st.stdout||"").trim()){emitResult({ok:false,error:"stale-generated-metadata:"+st.stdout.trim(),results:[],artifacts:[],missingArtifacts:[],artifactErrors:[]});process.exitCode=1;return;}}',
  'const setupMs=Date.now()-t0,results=[];let overallExit=0;for(const cmd of spec.commands||[]){const ru0=process.resourceUsage(),cc0=readChildCpuMs(),ct0=Date.now();const r=spawnSync(cmd.executable==="node"?process.execPath:cmd.executable,cmd.argv||[],{cwd:wt,env:{...envBase,...(cmd.env||{})},encoding:"utf8",maxBuffer:32*1024*1024,timeout:cmd.timeoutMs||undefined});const wallMs=Date.now()-ct0,ru1=process.resourceUsage(),cc1=readChildCpuMs(),code=typeof r.status==="number"?r.status:1;results.push({id:cmd.id,exitCode:code,signal:r.signal||null,error:r.error?r.error.message:null,stdout:capText(r.stdout),stderr:capText(r.stderr),wallMs,userCpuMs:Math.round((ru1.userCPUTime-ru0.userCPUTime)/1000)+(cc1.u-cc0.u),sysCpuMs:Math.round((ru1.systemCPUTime-ru0.systemCPUTime)/1000)+(cc1.s-cc0.s)});if(code!==0&&overallExit===0)overallExit=code;if(code!==0&&spec.failFast)break;}',
  'const trackedMutationDetected=spawnSync("git",["-C",wt,"diff","--quiet","HEAD","--"],{encoding:"utf8"}).status!==0;if(trackedMutationDetected&&overallExit===0)overallExit=1;',
  'const wtReal=fs.realpathSync(wt),varTmpReal=fs.realpathSync("/var/tmp"),maxBytes=spec.maxArtifactBytes,artifacts=[],missingArtifacts=[],artifactErrors=[];',
  'for(const rel of spec.relayArtifacts||[]){const isAbs=path.isAbsolute(rel),abs=isAbs?path.resolve(rel):path.resolve(wt,rel),rootReal=isAbs?varTmpReal:wtReal;let st;try{st=fs.lstatSync(abs);}catch(e){if(e&&e.code==="ENOENT")missingArtifacts.push(rel);else artifactErrors.push({relPath:rel,code:"lstat-failed",detail:e.message});continue;}if(st.isSymbolicLink()||!st.isFile()){artifactErrors.push({relPath:rel,code:"not-regular-file",detail:"symlink or non-regular file"});continue;}let real;try{real=fs.realpathSync(abs);}catch(e){artifactErrors.push({relPath:rel,code:"realpath-failed",detail:e.message});continue;}if(real!==rootReal&&!real.startsWith(rootReal+path.sep)){artifactErrors.push({relPath:rel,code:"path-escape",detail:real});continue;}if(st.size>maxBytes){artifactErrors.push({relPath:rel,code:"artifact-too-large",bytes:st.size,maxBytes});continue;}const raw=fs.readFileSync(real);if(raw.length>maxBytes){artifactErrors.push({relPath:rel,code:"artifact-too-large",bytes:raw.length,maxBytes});continue;}artifacts.push({relPath:rel,sha256:sha256(raw),bytes:raw.length,gzipBase64:zlib.gzipSync(raw).toString("base64")});}',
  'emitResult({ok:overallExit===0&&!trackedMutationDetected,exitCode:overallExit,setupMs,totalMs:Date.now()-t0,trackedMutationDetected,results,artifacts,missingArtifacts,artifactErrors,nodeVersion:process.version});process.exitCode=overallExit===0&&!trackedMutationDetected?0:overallExit||1;})();',
].join('');

const WORKER_SHELL_HEAD = Object.freeze([
  'set -u',
  'repo="$1"; legacy_repo="$2"; sha="$3"; tree="$4"; base="$5"; base_tree="$6"; node_major="$7"; expected_boot="$8"; bundle_sha="$9"; shift 9; spec_b64="$1"; shift 1',
  'test "$(cat /proc/sys/kernel/random/boot_id)" = "$expected_boot" && test "$(stat -f -c %T /tmp)" = tmpfs && test "$(stat -c %u /tmp)" = "$(id -u)" && test "$(stat -c %a /tmp)" = 700 && test "$(stat -f -c %T /var/tmp)" = tmpfs || exit 97',
  'export TMPDIR=/tmp LC_ALL=C.UTF-8 LANG=C.UTF-8 TZ=UTC',
  'wt=/var/tmp/checkout; bundle=/var/tmp/input.bundle; printf "%s" "$@" | base64 -d > "$bundle" || exit 97',
  'test "$(sha256sum < "$bundle" | awk \'{print $1}\')" = "$bundle_sha" || exit 97; set --',
  'export GIT_ALLOW_PROTOCOL=file GIT_NO_REPLACE_OBJECTS=1; git clone -q --no-checkout --shared -- "$repo" "$wt" || exit 97',
  'if [ -s "$bundle" ]; then git -C "$wt" bundle verify "$bundle" >/dev/null 2>&1 && git -C "$wt" bundle unbundle "$bundle" >/dev/null 2>&1 || exit 97; fi',
  'git -C "$wt" checkout --quiet --detach "$sha" && test "$(git -C "$wt" rev-parse HEAD)" = "$sha" && test "$(git -C "$wt" rev-parse HEAD^{tree})" = "$tree" || exit 97',
  'if [ -n "$base" ]; then git -C "$wt" cat-file -e "$base^{commit}" && git -C "$wt" update-ref refs/remotes/origin/main "$base" || exit 97; fi; unset GIT_ALLOW_PROTOCOL GIT_NO_REPLACE_OBJECTS; injected=""',
  '[ -d /var/tmp/deps-ro/node_modules ] && ln -s /var/tmp/deps-ro/node_modules "$wt/node_modules" && injected="node_modules"',
  'for dir in data tools; do for src_repo in "$repo" "$legacy_repo"; do [ -e "$src_repo/$dir" ] || continue; if [ ! -e "$wt/$dir" ] && git -C "$src_repo" check-ignore -q "$dir"; then ln -s "$src_repo/$dir" "$wt/$dir" && injected="${injected:+$injected,}$dir"; break; fi; mkdir -p "$wt/$dir"; for entry in "$src_repo/$dir"/* "$src_repo/$dir"/.[!.]*; do [ -e "$entry" ] || continue; name="$dir/${entry##*/}"; [ -e "$wt/$name" ] && continue; git -C "$src_repo" check-ignore -q "$name" || continue; ln -s "$entry" "$wt/$name" && injected="${injected:+$injected,}$name"; done; [ "$src_repo" = "$legacy_repo" ] && break; done; done',
  'export LAGRANGE_WORKSPACE_INJECTIONS="$injected"; NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  '[ -s "$NVM_DIR/nvm.sh" ] && { . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && nvm use "$node_major" >/dev/null 2>&1 || exit 97; }',
]);

const WORKER_SHELL_PREDECESSOR = Object.freeze([
  'pred=/var/tmp/predecessor; mkdir -p "$pred"',
  'test "$(git -C "$wt" rev-parse "$base^{tree}")" = "$base_tree" || exit 97',
  `pred_paths="${PREDECESSOR_ARCHIVE_PATHS.join(' ')}"`,
  `for opt in ${PREDECESSOR_OPTIONAL_PATHS.join(' ')}; do [ -n "$(git -C "$wt" ls-tree -r --name-only "$base" -- "$opt" 2>/dev/null)" ] && pred_paths="$pred_paths $opt"; done`,
  'git -C "$wt" archive --format=tar "$base" -- $pred_paths | tar -xf - -C "$pred" || exit 97',
  'if [ -d /var/tmp/pred-deps-ro/node_modules ]; then ln -s /var/tmp/pred-deps-ro/node_modules "$pred/node_modules"; elif [ -d /var/tmp/deps-ro/node_modules ]; then ln -s /var/tmp/deps-ro/node_modules "$pred/node_modules"; fi',
]);

const WORKER_SHELL_TAIL = Object.freeze([
  `runner_js=${JSON.stringify(WORKER_JOB_RUNNER_JS)}`,
  'node -e "$runner_js" "$wt" "$spec_b64"',
]);

const WORKER_SHELL_STD_SCRIPT = [...WORKER_SHELL_HEAD, ...WORKER_SHELL_TAIL].join('\n');
const WORKER_SHELL_PRED_SCRIPT = [
  ...WORKER_SHELL_HEAD, ...WORKER_SHELL_PREDECESSOR, ...WORKER_SHELL_TAIL,
].join('\n');

function sha256Hex(value) {
  return createHash(CFG.HASH_ALG).update(value).digest(CFG.HEX);
}

function measureControllerCpuSampleMs() {
  if (cachedControllerCpuSampleMs !== null) return cachedControllerCpuSampleMs;
  const start = process.hrtime.bigint();
  let digest = Buffer.alloc(LIMITS.CPU_BYTES);
  for (let i = 0; i < LIMITS.CPU_ITERS; i += 1) {
    digest = createHash(CFG.HASH_ALG).update(digest).digest();
  }
  const ms = Number((process.hrtime.bigint() - start) / NS_PER_MS);
  cachedControllerCpuSampleMs = ms > 0 ? ms : 1;
  return cachedControllerCpuSampleMs;
}

function workerMachineFactor(worker) {
  const workerMs = worker?.capability?.cpuSampleMs;
  if (!(workerMs > 0)) return 1;
  const ratio = workerMs / measureControllerCpuSampleMs();
  return Math.max(1, Math.ceil(ratio * LIMITS.FACTOR_STEPS) / LIMITS.FACTOR_STEPS);
}

function gitSync(root, args) {
  return spawnGit(args, {cwd: root, env: gitProcessEnvironment(), encoding: CFG.UTF8});
}

function resolveCommitSha(root, rev = CFG.HEAD_REV) {
  const res = gitSync(root, [...GIT_CMD.REV_PARSE, `${rev}^{commit}`]);
  const out = res.status === 0 ? String(res.stdout || '').trim() : '';
  return SHA40.test(out) ? out : null;
}

function withHostLease(hostName, task, cadenceMs = 0) {
  return withPhysicalHostSlot(hostName, {cadenceMs}, task);
}

function buildIncrementalBundle({root, sha, baseSha}) {
  if (!SHA40.test(String(sha || ''))) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.DIRTY_CHECKOUT, `invalid candidate commit sha: ${sha}`,
    );
  }
  if (baseSha && SHA40.test(baseSha) &&
      (sha === baseSha || gitSync(root, [...GIT_CMD.IS_ANCESTOR, sha, baseSha]).status === 0)) {
    return Buffer.alloc(0);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.BUNDLE_DIR_PREFIX));
  const bundlePath = path.join(tmpDir, CFG.BUNDLE_FILENAME);
  const headSha = resolveCommitSha(root, CFG.HEAD_REV);
  const tempRef = sha === headSha ? null :
    `refs/lagrange-placement/fleet-${process.pid}-${randomUUID().slice(0, LIMITS.UUID_PREFIX_LEN)}`;
  try {
    let refSpec = CFG.HEAD_REV;
    if (tempRef) {
      const upd = gitSync(root, [GIT_CMD.UPDATE_REF, tempRef, sha]);
      if (upd.status !== 0) throw new Error(`git update-ref failed: ${upd.stderr}`);
      refSpec = tempRef;
    }
    const args = [...GIT_CMD.BUNDLE_CREATE, bundlePath, refSpec];
    if (baseSha && SHA40.test(baseSha)) args.push(GIT_CMD.NOT_FLAG, baseSha);
    const created = gitSync(root, args);
    if (created.status !== 0) throw new Error(`git bundle create failed: ${created.stderr}`);
    return fs.readFileSync(bundlePath);
  } finally {
    if (tempRef) gitSync(root, [GIT_CMD.UPDATE_REF, GIT_CMD.DELETE_FLAG, tempRef]);
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

function encodeInjectFiles(root, injectPaths = []) {
  return injectPaths.map((relPath) => {
    const abs = path.resolve(root, relPath);
    if (!fs.existsSync(abs)) {
      throw new FleetOnlyRefusalError(
        FLEET_REFUSAL_CODE.PREPARATION_FAILED, `missing required injected input file: ${relPath}`,
      );
    }
    const raw = fs.readFileSync(abs);
    return {relPath, sha256: sha256Hex(raw), gzipBase64: zlib.gzipSync(raw).toString(CFG.BASE64)};
  });
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseJobMarker(logText) {
  const lines = String(logText || '').split(/\r?\n/u);
  let begin = null;
  let end = null;
  const chunks = [];
  for (const line of lines) {
    if (line.startsWith(JOB_CHUNK_BEGIN)) {
      begin = line.slice(JOB_CHUNK_BEGIN.length).trim();
      chunks.length = 0;
      end = null;
    } else if (begin && line.startsWith(JOB_CHUNK_LINE)) {
      chunks.push(line.slice(JOB_CHUNK_LINE.length));
    } else if (begin && line.startsWith(JOB_CHUNK_END)) {
      end = line.slice(JOB_CHUNK_END.length).trim();
    }
  }
  if (begin && end && begin === end) {
    try {
      const gz = Buffer.from(chunks.join(''), CFG.BASE64);
      return sha256Hex(gz) === begin ? tryParseJson(zlib.gunzipSync(gz).toString(CFG.UTF8)) : null;
    } catch {
      return null;
    }
  }
  const markerLine = [...lines].reverse().find((l) => l.startsWith(JOB_MARKER));
  return markerLine ? tryParseJson(markerLine.slice(JOB_MARKER.length)) : null;
}

function findRequirementMismatch(worker, req, digests) {
  const cap = worker?.capability;
  if (!cap) return TEXT.MISSING_CAP;
  if (req.requireDocker === true) return TEXT.NO_DOCKER;
  if (req.requirePrivateTmp === true && cap.privateTmpOwnership !== true) {
    return TEXT.PRIVATE_TMP_UNAVAILABLE;
  }
  const missingTool = (req.tools || []).find((tool) => cap.tools?.[tool] !== true);
  if (missingTool) return `missing tool: ${missingTool}`;
  if (req.requireMovielens === true &&
      (!digests.movielensSha256 || cap.movielensSha256 !== digests.movielensSha256)) {
    return TEXT.MOVIELENS_MISMATCH;
  }
  const wantTla = digests.tlaToolsJarSha256 || digests.tlaJarSha256;
  const gotTla = cap.tlaToolsJarSha256 || cap.tlaJarSha256;
  if (req.requireTlaJar === true && (!wantTla || gotTla !== wantTla)) {
    return `tla2tools.jar digest mismatch (${gotTla || TEXT.ABSENT})`;
  }
  if (req.requireAlloy === true &&
      (!digests.alloyBinSha256 || cap.alloyBinSha256 !== digests.alloyBinSha256)) {
    return `alloy binary digest mismatch (${cap.alloyBinSha256 || TEXT.ABSENT})`;
  }
  return cap.thermalReading?.overheated === true ? TEXT.THERMAL_EXCEEDED : null;
}

function workerMatchesRequirements(worker, req = {}, controllerToolDigests = {}) {
  const mismatch = findRequirementMismatch(worker, req, controllerToolDigests);
  return mismatch ? {ok: false, reason: mismatch} : {ok: true, reason: null};
}

function selectEligibleWorkers(workers, req = {}, controllerToolDigests = {}) {
  const eligible = [];
  const rejected = [];
  for (const worker of workers) {
    const check = workerMatchesRequirements(worker, req, controllerToolDigests);
    if (check.ok) eligible.push(worker);
    else rejected.push({host: worker.host, reason: check.reason});
  }
  eligible.sort((a, b) => compareHostPriority(a.host, b.host));
  return {eligible, rejected};
}

function filterWorkerEnv(env) {
  if (!env || typeof env !== 'object') return {};
  const sanitized = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(CFG.FLEET_ENV_PREFIX)) sanitized[key] = value;
  }
  return sanitized;
}

function buildFleetJobArgv({
  worker, root, sha, resolvedTree, base, resolvedBaseTree, commands, env,
  prepareImportGraph, extractPredecessorBase, injectFiles, relayArtifacts,
  failFast, maxArtifactBytes,
}) {
  const bundle = buildIncrementalBundle({root, sha, baseSha: worker.baseSha});
  const bundleChunks = [];
  if (bundle.length > 0) {
    const b64 = bundle.toString(CFG.BASE64);
    for (let i = 0; i < b64.length; i += LIMITS.BUNDLE_CHUNK_CHARS) {
      bundleChunks.push(b64.slice(i, i + LIMITS.BUNDLE_CHUNK_CHARS));
    }
  }
  const specPayload = {
    marker: JOB_MARKER, chunkBegin: JOB_CHUNK_BEGIN, chunkLine: JOB_CHUNK_LINE,
    chunkEnd: JOB_CHUNK_END, chunkChars: LIMITS.JOB_CHUNK_CHARS,
    maxOutputBytes: LIMITS.MAX_CMD_OUTPUT_BYTES, maxArtifactBytes, commands,
    env: {
      LAGRANGE_TEST_MACHINE_FACTOR: String(workerMachineFactor(worker)),
      ...filterWorkerEnv(env),
    },
    injectFiles: encodeInjectFiles(root, injectFiles),
    relayArtifacts, failFast, prepareImportGraph, generators: PROOF_CHECKOUT_GENERATORS,
  };
  const specB64 = zlib.gzipSync(Buffer.from(JSON.stringify(specPayload), CFG.UTF8))
    .toString(CFG.BASE64);
  const script = extractPredecessorBase ? WORKER_SHELL_PRED_SCRIPT : WORKER_SHELL_STD_SCRIPT;
  const nodeMajor = String(worker.capability?.nodeVersion || CFG.DEFAULT_MAJOR)
    .replace(/^v/u, '').split(TEXT.DOT)[0];
  const predDeps = extractPredecessorBase &&
    worker.predecessorDepsPath && worker.predecessorDepsPath !== worker.depsPath ?
    worker.predecessorDepsPath : null;
  const argv = [
    ...isolatedCommand({readOnlyDepsPath: worker.depsPath, readOnlyPredecessorDepsPath: predDeps}),
    CFG.SHELL, CFG.SHELL_C, script, CFG.SHELL, worker.repoPath,
    worker.capability?.legacyRepoPath || CFG.DEFAULT_LEGACY_REPO,
    sha, resolvedTree || '', base || '', resolvedBaseTree || '',
    nodeMajor, worker.capability?.bootId || '', sha256Hex(bundle), specB64, ...bundleChunks,
  ];
  return {argv, bundleBytes: bundle.length};
}

function relayAndVerifyArtifacts({
  root, expectedSpecs, parsed, jobOk, executionScopeClosed,
  trackedMutationDetected, jobState, sha, resolvedTree, base, env,
}) {
  const hasAny = expectedSpecs.length > 0 || (parsed?.artifacts?.length || 0) > 0 ||
    (parsed?.missingArtifacts?.length || 0) > 0 || (parsed?.artifactErrors?.length || 0) > 0;
  if (!hasAny) return {ok: true, artifactDigests: {}, error: null};
  const artErrors = (parsed?.artifactErrors || []).map(
    (e) => (typeof e === 'string' ? e : JSON.stringify(e)),
  );
  const staged = stageAndVerifyRelayedArtifacts({
    root, expectedSpecs, returnedArtifacts: parsed?.artifacts || [],
    missingArtifacts: parsed?.missingArtifacts || [], artifactErrors: artErrors,
    jobOk, executionScopeClosed, trackedMutationDetected, jobState,
    head: sha, tree: resolvedTree, base, env,
  });
  try {
    if (!staged.ok) {
      const problems = Array.isArray(staged.problems) ? staged.problems : staged.reasons;
      const joined = Array.isArray(problems) && problems.length > 0 ?
        problems.join(TEXT.JOIN_SEMI) : null;
      return {
        ok: false, artifactDigests: {},
        error: staged.error || joined || TEXT.ARTIFACT_RELAY_FAILED,
      };
    }
    if (jobOk) {
      const promoted = promoteStagedArtifacts(staged);
      const digests = promoted?.digests || promoted?.artifactDigests || staged.digests || {};
      return {ok: true, artifactDigests: digests, error: null};
    }
    return {ok: true, artifactDigests: {}, error: null};
  } finally {
    const dir = staged?.stagedDir || staged?.stagingDir || null;
    if (dir) cleanupStagingDir(dir);
  }
}

function buildJobAccountRecord({
  worker, sha, resolvedTree, base, stage, invocationId, commands, files, bundleBytes,
  injectFiles, prepareImportGraph, extractPredecessorBase, parsed, response, artifactDigests,
  wallMs, controllerCpuMs, attemptId, attemptNumber, planDigest, ok, cleanlySettled,
  trackedMutationDetected, exitCode, failureDetail, ledgerEnv,
}) {
  const m = response.result || {};
  const results = parsed?.results || [];
  const uCpu = results.reduce((s, r) => s + (r.userCpuMs || 0), 0);
  const sCpu = results.reduce((s, r) => s + (r.sysCpuMs || 0), 0);
  const nodeVersion = parsed?.nodeVersion || worker.capability?.nodeVersion || null;
  const nodeAbi = worker.capability?.nodeAbi || null;
  const resById = new Map(results.map((r) => [r.id, r]));
  const cmdRecords = commands.map((c) => {
    const r = resById.get(c.id);
    return {
      id: c.id, executable: c.executable, argv: [...(c.argv || [])],
      exitCode: Number.isInteger(r?.exitCode) ? r.exitCode : null,
      durationMs: Number.isFinite(r?.wallMs) ? r.wallMs : null,
    };
  });
  return {
    attemptId: attemptId || ledgerEnv[FLEET_ATTEMPT_ENV] || ledgerEnv[FLEET_ATTEMPT_ID_ENV] || null,
    head: sha, tree: resolvedTree, base,
    planDigest: planDigest || ledgerEnv[FLEET_PLAN_DIGEST_ENV] || null, stage, invocationId,
    commands: cmdRecords,
    argv: commands.map((c) => `${c.executable} ${(c.argv || []).join(TEXT.SPACE)}`),
    files: Array.isArray(files) ? [...files] : [],
    inputs: {bundleBytes, injectFiles, prepareImportGraph, extractPredecessorBase},
    nodeVersion, nodeAbi, toolchain: {nodeVersion, nodeAbi},
    lockGraphSha256: worker.capability?.repo?.lockGraphSha256 || null,
    preparedBaseKey: worker.baseKey || null, host: worker.host,
    controllerGeneration: m.controller_generation || worker.target?.generation || null,
    workerGeneration: m.worker_generation || m.generation || worker.target?.worker || null,
    bootId: worker.capability?.bootId || null, requestId: response.id || m.job_id || null,
    intentDigest: m.intentDigest || m.intent_digest || null,
    terminalState: m.state || (ok ? CFG.STATE_COMPLETE : CFG.STATE_FAILED),
    executionScopeClosed: m.execution_scope_closed === true,
    leaseReleased: m.lease_released !== false, workloadStarted: m.workload_started === true,
    exitCode: trackedMutationDetected || !cleanlySettled ? 1 : exitCode,
    artifactDigests, workerCpuMs: uCpu + sCpu, controllerCpuMs,
    timingMs: {
      wallMs, setupMs: parsed?.setupMs ?? null, workerTotalMs: parsed?.totalMs ?? null,
      workerUserCpuMs: uCpu, workerSysCpuMs: sCpu,
    },
    trackedClean: !trackedMutationDetected,
    cleanupVerified: cleanlySettled && !trackedMutationDetected,
    trackedMutationDetected, attemptNumber, failureReason: ok ? null : failureDetail,
  };
}

function resolveJobFailureDetail({
  parsed, response, exitCode, trackedMutationDetected, cleanlySettled, relayError,
}) {
  if (!cleanlySettled) return TEXT.UNCLOSED_SCOPE;
  if (trackedMutationDetected) return FLEET_REFUSAL_CODE.TRACKED_MUTATION;
  if (relayError) return relayError;
  if (parsed?.error) return parsed.error;
  const failedCmd = (parsed?.results || []).find((r) => r.exitCode !== 0);
  if (failedCmd) return `${failedCmd.id} exited ${failedCmd.exitCode}`;
  return response.errors || `exit ${exitCode}`;
}

function finalizeSettledJobResponse(ctx, response, startedAtMs, ruBefore) {
  const parsed = parseJobMarker(response.log);
  const wallMs = Date.now() - startedAtMs;
  const ruAfter = process.resourceUsage();
  const controllerCpuMs = Math.round(
    ((ruAfter.userCPUTime - ruBefore.userCPUTime) +
      (ruAfter.systemCPUTime - ruBefore.systemCPUTime)) / LIMITS.US_PER_MS,
  );
  const nativeMeta = response.result || {};
  const executionScopeClosed = nativeMeta.execution_scope_closed === true;
  const leaseReleased = nativeMeta.lease_released !== false;
  const cleanlySettled = executionScopeClosed && leaseReleased;
  const trackedMutationDetected = parsed?.trackedMutationDetected === true;
  const exitCode = Number.isInteger(parsed?.exitCode) ? parsed.exitCode :
    (Number.isInteger(response.status) ? response.status : 1);
  const jobOk = response.status === 0 && parsed?.ok === true &&
    !trackedMutationDetected && cleanlySettled;
  const relay = relayAndVerifyArtifacts({
    root: ctx.root, expectedSpecs: ctx.expectedSpecs, parsed, jobOk, executionScopeClosed,
    trackedMutationDetected,
    jobState: nativeMeta.state || (jobOk ? CFG.STATE_COMPLETE : CFG.STATE_FAILED),
    sha: ctx.sha, resolvedTree: ctx.resolvedTree, base: ctx.base, env: ctx.ledgerEnv,
  });
  const ok = jobOk && relay.ok;
  const failureDetail = resolveJobFailureDetail({
    parsed, response, exitCode, trackedMutationDetected, cleanlySettled, relayError: relay.error,
  });
  const recordInput = buildJobAccountRecord({
    ...ctx, parsed, response, artifactDigests: relay.artifactDigests, wallMs, controllerCpuMs,
    ok, cleanlySettled, trackedMutationDetected, exitCode, failureDetail,
  });
  const accounted = ctx.ledger ?
    ctx.ledger.recordInvocation(recordInput) : recordToEnvLedger(recordInput, ctx.ledgerEnv);
  return {
    ok, confirmedClosed: cleanlySettled, executionScopeClosed, leaseReleased,
    host: ctx.worker.host, requestId: response.id || null,
    exitCode: trackedMutationDetected || !cleanlySettled || !relay.ok ? 1 : exitCode,
    trackedMutationDetected, error: recordInput.failureReason,
    results: parsed?.results || [], rawLog: response.log || '',
    artifactDigests: relay.artifactDigests, timingMs: recordInput.timingMs, accounted,
  };
}

function resolveBusyJobIdentity(worker, t, envelope) {
  return {
    host: t.host || worker.host,
    controllerGeneration: envelope?.generation || worker.target?.generation || null,
    workerGeneration: t.generation || envelope?.worker || worker.target?.worker || null,
    bootId: worker.capability?.bootId || null,
    intentDigest: t.intentDigest || envelope?.intentDigest || null,
  };
}

function buildBusyJobAccountRecord(ctx, {requestId, envelope, classified, wallMs}) {
  const nodeVersion = ctx.worker.capability?.nodeVersion || null;
  const nodeAbi = ctx.worker.capability?.nodeAbi || null;
  const attemptId = ctx.attemptId || ctx.ledgerEnv[FLEET_ATTEMPT_ENV] ||
    ctx.ledgerEnv[FLEET_ATTEMPT_ID_ENV] || null;
  return {
    attemptId, head: ctx.sha, tree: ctx.resolvedTree, base: ctx.base,
    planDigest: ctx.planDigest || ctx.ledgerEnv[FLEET_PLAN_DIGEST_ENV] || null,
    stage: ctx.stage, invocationId: ctx.invocationId,
    commands: ctx.commands.map((c) => ({
      id: c.id, executable: c.executable, argv: [...(c.argv || [])],
      exitCode: null, durationMs: null,
    })),
    argv: ctx.commands.map((c) => `${c.executable} ${(c.argv || []).join(TEXT.SPACE)}`),
    files: Array.isArray(ctx.files) ? [...ctx.files] : [],
    inputs: {
      bundleBytes: ctx.bundleBytes, injectFiles: ctx.injectFiles,
      prepareImportGraph: ctx.prepareImportGraph,
      extractPredecessorBase: ctx.extractPredecessorBase,
    },
    nodeVersion, nodeAbi, toolchain: {nodeVersion, nodeAbi},
    lockGraphSha256: ctx.worker.capability?.repo?.lockGraphSha256 || null,
    preparedBaseKey: ctx.worker.baseKey || null,
    ...resolveBusyJobIdentity(ctx.worker, classified.terminal, envelope),
    requestId, terminalState: FLEET_INVOCATION_STATE.BUSY,
    executionScopeClosed: true, leaseReleased: true, workloadStarted: false,
    retryable: true, exitCode: null, artifactDigests: {}, workerCpuMs: 0, controllerCpuMs: 0,
    timingMs: {wallMs}, trackedClean: true, cleanupVerified: true, trackedMutationDetected: false,
    attemptNumber: ctx.attemptNumber, failureReason: classified.reason || TEXT.JOB_FAILED,
  };
}

async function mapJobTransportError({
  invCtx, error, liveRequestId, call, signal, deadlineMs, contract, startedAtMs,
}) {
  const {worker, ledger, ledgerEnv} = invCtx;
  const {requestId, envelope, reconciliation, classified} =
    await reconcileAndClassifyNativeFailure({
      error, liveRequestId, call, failClosed: call === callHarnessdNative,
      signal, deadlineMs, contract,
    });
  if (reconciliation) {
    const rec = {
      ...reconciliation, failureClass: classified.kind, outcomeClass: classified.kind,
      retryable: classified.retryable, busyVerified: classified.busyVerified,
      workloadStarted: classified.workloadStarted, leaseReleased: classified.leaseReleased,
    };
    if (ledger) ledger.recordReconciliation(rec);
    else appendReconciliationToEnvLedger(rec, ledgerEnv);
  }
  const outcome = {
    ok: false, transportError: true, failureClass: classified.kind,
    retryable: classified.retryable, busyVerified: classified.busyVerified,
    confirmedClosed: classified.executionScopeClosed === true,
    executionScopeClosed: classified.executionScopeClosed === true,
    leaseReleased: classified.leaseReleased, leaseAcquired: classified.leaseAcquired,
    workloadStarted: classified.workloadStarted,
    sourceExecutionStarted: classified.sourceExecutionStarted,
    terminalRetained: classified.terminalRetained,
    host: worker.host, requestId, reconciliation, envelope, terminal: classified.terminal,
    code: classified.code || FLEET_REFUSAL_CODE.UNRESOLVED_NATIVE_REQUEST,
    error: classified.reason || error?.message || TEXT.JOB_FAILED,
    results: [], artifactDigests: {}, durationMs: Date.now() - startedAtMs,
  };
  if (isVerifiedProvenBusyNonStart(outcome, {worker, signal: null, deadlineMs: null})) {
    const busyRec = buildBusyJobAccountRecord(invCtx, {
      requestId, envelope, classified, wallMs: outcome.durationMs,
    });
    outcome.accounted = ledger ?
      ledger.recordInvocation(busyRec) : recordToEnvLedger(busyRec, ledgerEnv);
  }
  return outcome;
}

async function runFleetJob({
  worker, root, sha, tree = null, base = null, baseTree = null,
  stage = CFG.DEFAULT_STAGE, invocationId = stage, commands = [], files = [], env = {},
  ledgerEnv: callerLedgerEnv = null, prepareImportGraph = false, extractPredecessorBase = false,
  injectFiles = [], relayArtifacts = [], artifactDestinations = {},
  maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES, failFast = false,
  timeoutSeconds = LIMITS.DEFAULT_TIMEOUT_S, attemptId = null, attemptNumber = 1,
  planDigest = null, ledger = null, call = callHarnessdNative,
  signal = null, onRequest = null, contract = null,
}) {
  const resolvedTree = tree || resolveTreeSha(root, sha);
  const resolvedBaseTree = baseTree || (base ? resolveTreeSha(root, base) : '');
  const baseLedgerEnv = callerLedgerEnv || {...process.env, ...env};
  const ledgerEnv = {
    ...baseLedgerEnv,
    ...(attemptId ? {[FLEET_ATTEMPT_ENV]: attemptId} : {}),
    ...(planDigest ? {[FLEET_PLAN_DIGEST_ENV]: planDigest} : {}),
  };
  const expectedSpecs = buildExpectedArtifactsSpec({
    root, relayArtifacts, artifactDestinations, maxBytes: maxArtifactBytes,
  });
  const {argv, bundleBytes} = buildFleetJobArgv({
    worker, root, sha, resolvedTree, base, resolvedBaseTree, commands, env,
    prepareImportGraph, extractPredecessorBase, injectFiles, relayArtifacts,
    failFast, maxArtifactBytes,
  });
  const bounds = validateNativeRequestBounds({argv, bundleBytes});
  if (!bounds.ok) {
    return {
      ok: false, preDispatchRefusal: true, confirmedClosed: true, host: worker.host,
      code: FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED, error: bounds.reasons.join(TEXT.JOIN_SEMI),
      bounds, results: [], artifactDigests: {},
    };
  }
  const invCtx = {
    worker, root, sha, resolvedTree, base, stage, invocationId, commands, files, bundleBytes,
    injectFiles, prepareImportGraph, extractPredecessorBase, expectedSpecs,
    attemptId, attemptNumber, planDigest, ledger, ledgerEnv,
  };
  const cadenceMs = worker.executionPolicy?.cadence_ms ?? 0;
  return withPhysicalHostSlot(worker.host, {cadenceMs}, async () => {
    const startedAtMs = Date.now();
    const ruBefore = process.resourceUsage();
    let liveRequestId = null;
    try {
      const response = await call(
        {op: CFG.OP_RUN, target: worker.target, argv, timeoutSeconds},
        signal,
        {onRequest: (rid) => {
          liveRequestId = rid;
          if (typeof onRequest === 'function') onRequest(rid);
        }},
      );
      return finalizeSettledJobResponse(invCtx, response, startedAtMs, ruBefore);
    } catch (error) {
      return mapJobTransportError({
        invCtx, error, liveRequestId, call, signal,
        deadlineMs: startedAtMs + timeoutSeconds * LIMITS.MS_PER_SECOND,
        contract, startedAtMs,
      });
    }
  });
}

function prepareFleetSession(options = {}) {
  return prepareFleetSessionCached(options);
}

async function pickAlternativeWorkerAfterBusy(task, tried, ctx) {
  const candidates = selectEligibleWorkers(
    ctx.workers.filter((w) => !tried.has(w.host)),
    task.requirements || {}, ctx.controllerToolDigests,
  ).eligible;
  return reobserveFreeEligiblePeer({
    candidates, tried, call: ctx.call, env: ctx.env, contract: ctx.contract,
  });
}

function cancelLivePeers(ctx, failedOrder) {
  for (const entry of ctx.activeRequests.values()) {
    if (!ctx.preserveCanonicalOrder || entry.order > failedOrder) {
      entry.controller.abort();
    }
  }
}

function recordTaskOutcome(task, worker, outcome, taskAbort, ctx) {
  const abortedByFailFast = taskAbort.signal.aborted && !outcome.ok &&
    Boolean(ctx.firstFailure) && (!ctx.preserveCanonicalOrder || task.order > ctx.failedOrderLimit);
  ctx.resultsByTaskId.set(
    task.id, abortedByFailFast ? {...outcome, abortedByFailFast: true} : outcome,
  );
  if (outcome.ok || abortedByFailFast) return false;
  if (!ctx.firstFailure || (ctx.preserveCanonicalOrder && task.order < ctx.failedOrderLimit)) {
    ctx.failedOrderLimit = task.order;
    ctx.firstFailure = {
      id: task.id, host: worker.host, exitCode: outcome.exitCode,
      failureClass: outcome.failureClass || null, error: outcome.error,
    };
  }
  return ctx.failFast;
}

async function dispatchTaskOnWorker(task, worker, state, ctx) {
  if (!worker || ctx.abortController.signal.aborted ||
      (ctx.preserveCanonicalOrder && task.order > ctx.failedOrderLimit)) {
    ctx.outstanding.push({id: task.id, reason: TEXT.NO_ELIGIBLE_WORKER});
    return;
  }
  state.tried.add(worker.host);
  const taskAbort = new AbortController();
  const onParentAbort = () => taskAbort.abort();
  ctx.abortController.signal.addEventListener(CFG.EVENT_ABORT, onParentAbort, {once: true});
  let trackedReqId = null;
  let outcome;
  try {
    outcome = await runFleetJob({
      worker, root: ctx.root, sha: ctx.sha, tree: ctx.tree, base: ctx.base,
      stage: task.stage || task.id, invocationId: task.id, commands: task.commands,
      files: task.files || [], env: task.env || {}, ledgerEnv: ctx.env,
      prepareImportGraph: task.prepareImportGraph === true,
      extractPredecessorBase: task.extractPredecessorBase === true,
      injectFiles: task.injectFiles || [], relayArtifacts: task.relayArtifacts || [],
      artifactDestinations: task.artifactDestinations || {}, failFast: task.failFast === true,
      timeoutSeconds: task.timeoutSeconds || LIMITS.DEFAULT_TIMEOUT_S,
      attemptId: ctx.attemptId, attemptNumber: state.dispatchNum, planDigest: ctx.planDigest,
      ledger: ctx.ledger, call: ctx.call, signal: taskAbort.signal, contract: ctx.contract,
      onRequest: (rid) => {
        trackedReqId = rid;
        ctx.activeRequests.set(rid, {order: task.order, controller: taskAbort});
      },
    });
  } finally {
    ctx.abortController.signal.removeEventListener(CFG.EVENT_ABORT, onParentAbort);
    if (trackedReqId) ctx.activeRequests.delete(trackedReqId);
  }
  const busyDeadlineMs = state.startedAtMs + MAX_BUSY_QUEUE_WAIT_MS;
  const underBusyCap = state.busyRetries < MAX_BUSY_RETRIES_PER_TASK &&
    Date.now() < busyDeadlineMs;
  if (underBusyCap && isVerifiedProvenBusyNonStart(outcome, {
    worker, signal: taskAbort.signal, deadlineMs: busyDeadlineMs,
  })) {
    const next = await pickAlternativeWorkerAfterBusy(task, state.tried, ctx);
    if (next) {
      state.dispatchNum += 1;
      state.busyRetries += 1;
      return dispatchTaskOnWorker(task, next, state, ctx);
    }
  }
  if (recordTaskOutcome(task, worker, outcome, taskAbort, ctx)) {
    if (!ctx.preserveCanonicalOrder) ctx.abortController.abort();
    cancelLivePeers(ctx, ctx.failedOrderLimit);
  }
}

async function runFleetJobWave({
  workers, controllerToolDigests = {}, tasks = [], root, sha, tree = null,
  base = null, failFast = false, preserveCanonicalOrder = false,
  attemptId = null, planDigest = null,
  ledger = null, call = callHarnessdNative, signal = null, env = process.env, contract = null,
}) {
  const abortController = new AbortController();
  const forwardAbort = () => abortController.abort();
  signal?.addEventListener(CFG.EVENT_ABORT, forwardAbort, {once: true});
  const resolvedAttemptId = attemptId || env?.[FLEET_ATTEMPT_ENV] ||
    env?.[FLEET_ATTEMPT_ID_ENV] || null;
  const ctx = {
    workers, controllerToolDigests, root, sha, tree, base, failFast, preserveCanonicalOrder,
    failedOrderLimit: Number.POSITIVE_INFINITY, attemptId: resolvedAttemptId,
    planDigest: planDigest || env?.[FLEET_PLAN_DIGEST_ENV] || null,
    ledger, call, env, contract, abortController, activeRequests: new Map(),
    resultsByTaskId: new Map(), outstanding: [], firstFailure: null,
  };
  const queue = tasks.map((task, idx) => ({...task, order: idx}));
  const coolWorkers = workers.filter((w) => !isWorkerThermallyHot(w));
  const needHot = coolWorkers.length === 0 || tasks.some((t) =>
    selectEligibleWorkers(coolWorkers, t.requirements || {}, controllerToolDigests)
      .eligible.length === 0);
  const orderedWorkers = [...(needHot ? workers : coolWorkers)].sort((a, b) =>
    compareWaveWorkers(a, b) || compareHostPriority(a.host, b.host));
  const activeWorkers = new Set(orderedWorkers);
  const matchesTask = (w, t) =>
    workerMatchesRequirements(w, t.requirements || {}, controllerToolDigests).ok;
  await Promise.all(orderedWorkers.map(async (worker) => {
    let ranCount = 0;
    try {
      while (queue.length > 0 && !abortController.signal.aborted) {
        const rest = ranCount > 0 && await shouldRestWaveWorkerAfterTask({
          worker, activeWorkers, remainingTasks: queue, workerMatches: matchesTask,
          call, env, contract,
        });
        const idx = rest ? -1 : queue.findIndex((t) =>
          (!preserveCanonicalOrder || t.order < ctx.failedOrderLimit) && matchesTask(worker, t));
        if (idx < 0) break;
        const state = {tried: new Set(), dispatchNum: 1, busyRetries: 0, startedAtMs: Date.now()};
        await dispatchTaskOnWorker(queue.splice(idx, 1)[0], worker, state, ctx);
        ranCount += 1;
      }
    } finally {
      activeWorkers.delete(worker);
    }
  }));
  signal?.removeEventListener(CFG.EVENT_ABORT, forwardAbort);
  for (const leftover of queue) {
    if (ctx.failFast && ctx.firstFailure) continue;
    const {rejected} = selectEligibleWorkers(
      workers, leftover.requirements || {}, controllerToolDigests,
    );
    const reason = rejected.map((r) => `${r.host}: ${r.reason}`).join(TEXT.JOIN_SEMI);
    ctx.outstanding.push({id: leftover.id, reason: reason || TEXT.NO_ELIGIBLE_SHORT});
  }
  return {
    ok: !ctx.firstFailure && ctx.outstanding.length === 0,
    firstFailure: ctx.firstFailure, resultsByTaskId: ctx.resultsByTaskId,
    outstanding: ctx.outstanding,
  };
}

export {
  JOB_MARKER, buildIncrementalBundle, pickAlternativeWorkerAfterBusy, prepareFleetSession,
  resolveCommitSha, runFleetJob, runFleetJobWave, selectEligibleWorkers, withHostLease,
  workerMatchesRequirements,
};
