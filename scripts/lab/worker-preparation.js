// Private versioned worker base & dependency preparation through Harnessd.
// Splits base git checkout cache from dependency cache, enforces strict
// package integrity & native addon checks, runs isolated offline drift
// installs without network or silent failures, declares honest sandbox
// capabilities (no host Docker socket, verified private /tmp ownership),
// and persists immutable per-attempt session caches with live occupancy checks.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {
  MOVIELENS_DATASET, REQUIRED_EXECUTABLES,
} from '../checks/test-resource-classification-constants.js';
import {
  nodeSatisfiesEngineRange, parseNodeEngineRange,
} from '../checks/test-resource-classification-requirements.js';
import {THERMAL_SOURCE} from '../checks/wait-for-thermal-headroom.js';
import {ALLOY_LINUX_BIN_SHA256, TLA_TOOLS_JAR_SHA256} from '../model-tlc-constants.js';
import {
  DOCKER_UNAVAILABLE_REASON, FLEET_ATTEMPT_ID_ENV, FLEET_BASE_CACHE_DIR, FLEET_REFUSAL_CODE,
  FLEET_SESSION_CACHE_ENV, FleetOnlyRefusalError, allowUnmeasurableWorkers, compareHostPriority,
  isFleetOnlyMode, validateNativeRequestBounds,
} from './fleet-policy.js';
import {
  CRITICAL_DISK_PACKAGES, MAX_BUSY_QUEUE_WAIT_MS, MAX_BUSY_RETRIES_PER_TASK, lockfileGraphDigest,
  reconcileAndClassifyNativeFailure, verifyInstalledDeps, withPhysicalHostSlot,
} from './fleet-native-contract.js';
import {
  FLEET_ATTEMPT_ENV, FLEET_EXPECTATIONS_ENV, appendReconciliationToEnvLedger,
} from './fleet-accounting.js';
import {isVerifiedProvenBusyNonStart} from './fleet-busy-reroute.js';
import {OBSERVE_SCOPE, callHarnessdNative, observeNativeFleet} from './harnessd.js';
import {loadState} from './state.js';

const READY_MANIFEST_SCHEMA = 'lagrange-worker-base-ready/v2';
const SESSION_CACHE_SCHEMA = 'lagrange-fleet-session-cache/v1';
const RECONCILE_PHASE_PROBE = 'preparation-probe';
const PREP_MARKER = '__LAGRANGE_PREP_RESULT__=';
const DEFAULT_MAX_RETAINED_BASES = 2;
const PREPARE_TIMEOUT_SECONDS = 240;
const BUNDLE_CHUNK_CHARS = 60 * 1024;
const PUBLIC_MIRROR_URL = 'https://github.com/psvensson/lagrange.git';
const ALLOY_BIN_REL = 'tools/alloy-6.2.0/bin/alloy';
const TLA_JAR_REL = 'tools/tla2tools.jar';
const SESSION_CACHE_MODE = 0o600;
const DEPS_MODE = Object.freeze({
  VERIFIED_RO_BIND: 'verified-ro-bind',
  ISOLATED_OFFLINE_INSTALL: 'isolated-offline-install',
});
const PREP_OUTCOME = Object.freeze({
  WARM_HIT: 'warm-hit',
  PREPARED_REUSE: 'prepared-reuse',
  PREPARED_OFFLINE_INSTALL: 'prepared-offline-install',
  REFUSED: 'refused',
  UNAVAILABLE: 'unavailable',
});
const TEXT = Object.freeze({
  UTF8: 'utf8', HEX: 'hex', BASE64: 'base64', HASH: 'sha256', DOT: '.',
  JOIN_SEMI: '; ', NEWLINE: '\n', SHELL: '/bin/sh', SHELL_C: '-c',
  FLAG_ON: '1', FLAG_OFF: '0', DEFAULT_MAJOR: '22',
  DEFAULT_REPO: '~/projects/lagrange', LOCAL_HOST: 'local-workstation',
  WORKING_TREE: 'working-tree', PKG_JSON: 'package.json',
  LOCK_JSON: 'package-lock.json', HEAD_REV: 'HEAD', ORIGIN_MAIN: 'origin/main',
  TREE_SUFFIX: '^{tree}', COMMIT_SUFFIX: '^{commit}',
  OP_RUN: 'run', LOCK_BUSY: 'busy', COALESCE_DRIFT: 'drift',
  COALESCE_STD: 'std', PREP_FAIL_FALLBACK: 'Harnessd preparation failed',
  LOCK_INVALID: 'cannot compute canonical package-lock.json dependency graph digest',
  TMP_SUFFIX: '.tmp', SH_QUOTE_ESCAPE: '\'\\\'\'',
  EXP_INVALID_PREFIX: 'fleet expectations manifest unreadable or invalid: ',
  EXP_SYMLINK: 'expectations file must be a regular non-symlink file',
  EXP_BAD_HOSTS: 'expectations allowedHosts must be a non-empty array of host names',
});
const BUSY_SKIP = Object.freeze({
  STATE: 'BUSY',
  CODE: 'NATIVE_HOST_BUSY',
  FAILURE_CLASS: 'PROVEN_BUSY',
  REASON: 'HOST_BUSY_OBSERVED',
});
const GIT_SHOW = 'show';
const GIT_REV_PARSE_VERIFY = Object.freeze(['rev-parse', '--verify']);
const BASE_KEY_PREFIX_LEN = 12;
const SECONDS_TO_MS = 1000;
const JSON_INDENT = 2;
const SHA40 = /^[0-9a-f]{40}$/u;

const inflightPreparations = new Map();

function sha256Hex(value) {
  return createHash(TEXT.HASH).update(value).digest(TEXT.HEX);
}

function shSingleQuote(value) {
  return `'${String(value).replace(/'/gu, TEXT.SH_QUOTE_ESCAPE)}'`;
}

const LOCKFILE_GRAPH_INLINE = String(lockfileGraphDigest).replace(/\n\s*/gu, ' ');

const WORKER_VERIFY_NODE_SCRIPT = [
  'const fs=require("fs"),crypto=require("crypto"),path=require("path"),zlib=require("zlib");',
  `const mode=process.argv[1];const graphDigest=(${LOCKFILE_GRAPH_INLINE});`,
  'const sha=(t)=>crypto.createHash("sha256").update(t).digest("hex");',
  'if(mode==="lock-digest"){const d=graphDigest(fs.readFileSync(process.argv[2],"utf8"),sha);if(d)console.log(d);process.exit(0);}',
  'if(mode==="unpack-drift"){const gz=fs.readFileSync(process.argv[2]);if(sha(gz)!==process.argv[3])process.exit(2);const o=JSON.parse(zlib.gunzipSync(gz).toString("utf8"));fs.mkdirSync(process.argv[4],{recursive:true});fs.writeFileSync(path.join(process.argv[4],"package.json"),o.packageJson,"utf8");fs.writeFileSync(path.join(process.argv[4],"package-lock.json"),o.packageLockJson,"utf8");process.exit(0);}',
  'if(mode==="verify-deps"){',
  'const wantLock=process.argv[2],depsDir=process.argv[3],wantAbi=process.argv[4]||"";',
  'if(wantAbi&&String(process.versions.modules)!==wantAbi){console.log(JSON.stringify({ok:false,reason:"node-abi-mismatch",expected:wantAbi,actual:process.versions.modules}));process.exit(0);}',
  'const inst=path.join(depsDir,".package-lock.json");if(!fs.existsSync(inst)){console.log(JSON.stringify({ok:false,reason:"missing-installed-lock"}));process.exit(0);}',
  'const want=JSON.parse(fs.readFileSync(wantLock,"utf8")).packages||{};const have=JSON.parse(fs.readFileSync(inst,"utf8")).packages||{};',
  'let checked=0,bad=[];for(const k of Object.keys(want)){if(!k)continue;const w=want[k],h=have[k];if(!h){if(!w.optional)bad.push("missing:"+k);continue;}if(h.version!==w.version){bad.push("version:"+k);continue;}if(w.link!==true){if(!w.integrity||!h.integrity){bad.push("integrity-missing:"+k);continue;}if(h.integrity!==w.integrity){bad.push("integrity-mismatch:"+k);continue;}}checked+=1;}',
  'for(const k of Object.keys(have)){if(k&&!Object.hasOwn(want,k))bad.push("extra:"+k);}',
  `for(const p of ${JSON.stringify(CRITICAL_DISK_PACKAGES)}){const w=want["node_modules/"+p];if(!w||w.optional)continue;try{if(JSON.parse(fs.readFileSync(path.join(depsDir,p,"package.json"),"utf8")).version!==w.version)bad.push("disk-manifest:"+p);}catch{bad.push("disk-manifest:"+p);}}`,
  'if(bad.length){console.log(JSON.stringify({ok:false,reason:"packages-differ",count:bad.length,sample:bad.slice(0,8)}));process.exit(0);}',
  'try{const D=require(path.join(depsDir,"better-sqlite3"));const db=new D(":memory:");const r=db.prepare("SELECT 1 AS ok").get();db.close();if(!r||r.ok!==1)throw new Error("bad-sqlite-row");}catch(e){console.log(JSON.stringify({ok:false,reason:"native-addon-incompatible",detail:e.message}));process.exit(0);}',
  'console.log(JSON.stringify({ok:true,checked,abi:process.versions.modules,node:process.version}));process.exit(0);}',
  'if(mode==="thermal-check"){let cpu=null,nc=null,na=null;',
  'try{for(const z of fs.readdirSync("/sys/class/thermal")){if(!z.startsWith("thermal_zone"))continue;const t=fs.readFileSync("/sys/class/thermal/"+z+"/type","utf8").trim();if(t==="x86_pkg_temp"||t==="cpu-thermal"){const c=Math.round(Number(fs.readFileSync("/sys/class/thermal/"+z+"/temp","utf8").trim())/1000);if(Number.isFinite(c))cpu=cpu===null?c:Math.max(cpu,c);}}}catch{}',
  'try{for(const h of fs.readdirSync("/sys/class/hwmon")){const n=fs.readFileSync("/sys/class/hwmon/"+h+"/name","utf8").trim();if(n==="coretemp"||n==="k10temp"){for(const f of fs.readdirSync("/sys/class/hwmon/"+h)){if(!/^temp\\d+_input$/.test(f))continue;const c=Math.round(Number(fs.readFileSync("/sys/class/hwmon/"+h+"/"+f,"utf8").trim())/1000);if(Number.isFinite(c))cpu=cpu===null?c:Math.max(cpu,c);}}if(n==="nvme"){for(const f of fs.readdirSync("/sys/class/hwmon/"+h)){if(!/^temp\\d+_input$/.test(f))continue;const b=f.replace(/_input$/,"");let l=b;try{l=fs.readFileSync("/sys/class/hwmon/"+h+"/"+b+"_label","utf8").trim();}catch{}const c=Number(fs.readFileSync("/sys/class/hwmon/"+h+"/"+f,"utf8").trim())/1000;if(!Number.isFinite(c))continue;if(l==="Composite"||l==="temp1")nc=nc===null?c:Math.max(nc,c);else if(l==="Sensor 2")na=na===null?c:Math.max(na,c);}}}}catch{}',
  'const source=cpu!==null?"measured":"unmeasurable";const overheated=(cpu!==null&&cpu>=75)||(nc!==null&&nc>=65)||(na!==null&&na>=76);console.log(JSON.stringify({source,cpuCelsius:cpu,nvmeCompositeCelsius:nc,nvmeAuxCelsius:na,overheated}));process.exit(0);}',
].join('');

// Docker is excluded intentionally: native sandboxes never expose host Docker sockets.
const WORKER_TOOLS_CHECK = ['git', ...REQUIRED_EXECUTABLES, 'g++', 'python3'].join(' ');

const WORKER_PREPARATION_SCRIPT = [
  'set -u',
  'legacy_repo="$1"; base_sha="$2"; base_tree="$3"; head_graph="$4"; base_graph="$5"',
  'node_major="$6"; repo_key="$7"; max_bases="$8"; public_url="$9"; shift 9',
  'bundle_sha="$1"; allow_unmeasurable="$2"; force_offline_drift="${3:-0}"',
  'drift_sha="${4:-}"; drift_chunks="${5:-0}"; shift 5',
  'case "$legacy_repo" in "~/"*) legacy_repo="$HOME/${legacy_repo#??}";; "~") legacy_repo="$HOME";; esac',
  `cache_root="$HOME/${FLEET_BASE_CACHE_DIR}"; mirror="$cache_root/mirror.git"`,
  'repos_dir="$cache_root/repos"; repo_dir="$repos_dir/$repo_key"; deps_root="$cache_root/deps"; stage=""',
  'cleanup() { [ -n "$stage" ] && [ -d "$stage" ] && rm -rf "$stage"; }',
  'trap cleanup EXIT',
  'emit_fail() { "$node_bin" -e \'console.log(process.argv[1]+JSON.stringify({ok:false,code:process.argv[2],detail:process.argv[3],exitCode:process.argv[4]?Number(process.argv[4]):undefined,stderrTail:process.argv[5]||undefined}))\' ' +
    `"${PREP_MARKER}" "$1" "$2" "\${3:-}" "\${4:-}" 2>/dev/null || printf "%s{\\"ok\\":false,\\"code\\":\\"%s\\",\\"detail\\":\\"%s\\"}\\n" "${PREP_MARKER}" "$1" "$2"; exit 1; }`,
  'NVM_DIR="${NVM_DIR:-$HOME/.nvm}"; [ -s "$NVM_DIR/nvm.sh" ] && { . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && nvm use "$node_major" >/dev/null 2>&1 || true; }',
  'node_bin="$(command -v node 2>/dev/null || true)"',
  '[ -n "$node_bin" ] || { printf "%s{\\"ok\\":false,\\"code\\":\\"node-missing\\",\\"detail\\":\\"node binary not found\\"}\\n" "' + PREP_MARKER + '"; exit 1; }',
  'node_ver="$("$node_bin" -v 2>/dev/null)"; node_abi="$("$node_bin" -p process.versions.modules 2>/dev/null)"',
  'boot_id="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"',
  `verify_js=${shSingleQuote(WORKER_VERIFY_NODE_SCRIPT)}`,
  'thermal_json="$("$node_bin" -e "$verify_js" thermal-check 2>/dev/null || echo "{}")"',
  'thermal_src="$(printf "%s" "$thermal_json" | "$node_bin" -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\'));console.log(d.source||\'unmeasurable\')")"',
  'thermal_hot="$(printf "%s" "$thermal_json" | "$node_bin" -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\'));console.log(d.overheated?\'yes\':\'no\')")"',
  'if [ "$thermal_src" != "measured" ] && [ "$allow_unmeasurable" != "1" ]; then emit_fail "thermal-unmeasurable" "native CPU sensors unavailable"; fi',
  'if [ "$thermal_hot" = "yes" ]; then emit_fail "thermal-overheated" "worker exceeds thermal headroom"; fi',
  'userns_ok=0; pidns_ok=0; netns_ok=0; private_tmp_ok=0',
  '/usr/bin/unshare -Ur /usr/bin/true >/dev/null 2>&1 && userns_ok=1 || emit_fail "userns-unavailable" "unprivileged userns unavailable"',
  '/usr/bin/unshare --user --map-current-user --pid --fork --mount-proc /usr/bin/true >/dev/null 2>&1 && pidns_ok=1 || emit_fail "pidns-unavailable" "worker PID namespace unavailable"',
  '/usr/bin/unshare --user --map-current-user --net /usr/bin/true >/dev/null 2>&1 && netns_ok=1',
  '/usr/bin/unshare --user --map-root-user --mount --propagation private /bin/sh -c \'uid="$1"; gid="$2"; mount -t tmpfs -o mode=700,size=16M tmpfs /tmp && TMPDIR=/tmp /usr/bin/unshare --user --map-user="$uid" --map-group="$gid" -- /bin/sh -c "test \\"\\$(stat -f -c %T /tmp)\\" = tmpfs && test \\"\\$(stat -c %u /tmp)\\" = \\"\\$(id -u)\\" && test \\"\\$(stat -c %a /tmp)\\" = 700"\' sh "$(id -u)" "$(id -g)" >/dev/null 2>&1 && private_tmp_ok=1',
  `movielens_sha="$(sha256sum < "$legacy_repo/${MOVIELENS_DATASET.file}" 2>/dev/null | awk '{print $1}')"`,
  `tla_sha="$(sha256sum < "$legacy_repo/${TLA_JAR_REL}" 2>/dev/null | awk '{print $1}')"`,
  `alloy_sha="$(sha256sum < "$legacy_repo/${ALLOY_BIN_REL}" 2>/dev/null | awk '{print $1}')"`,
  `tools_kv=""; for t in ${WORKER_TOOLS_CHECK}; do command -v "$t" >/dev/null 2>&1 && tools_kv="$tools_kv$t:1," || tools_kv="$tools_kv$t:0,"; done`,
  'free_bytes="$(df -PB1 "$HOME" 2>/dev/null | awk \'NR==2{print $4}\')"; cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)"',
  'mem_kib="$(awk \'/^MemTotal:/{print $2}\' /proc/meminfo 2>/dev/null || echo 0)"',
  'cpu_sample_ms="$("$node_bin" -e "const c=require(\'crypto\');const t=process.hrtime.bigint();let h=Buffer.alloc(32);for(let i=0;i<200000;i++)h=c.createHash(\'sha256\').update(h).digest();console.log(Number((process.hrtime.bigint()-t)/1000000n))" 2>/dev/null || echo 0)"',
  'ro_bind_check() { /usr/bin/unshare --user --map-root-user --mount --propagation private /bin/sh -c \'mount -t tmpfs -o mode=700,size=16M tmpfs /var/tmp && mkdir -p /var/tmp/ro && mount --bind "$1" /var/tmp/ro && mount -o remount,bind,ro /var/tmp/ro && ! touch /var/tmp/ro/.ro_probe 2>/dev/null\' sh "$1" >/dev/null 2>&1; }',
  'mkdir -p "$repos_dir" "$deps_root" && chmod 700 "$cache_root" || emit_fail "mkdir-failed" "cannot create base cache"',
  'stage="$cache_root/stage.$$.$(date +%s)"; mkdir -p "$stage" && chmod 700 "$stage" || emit_fail "stage-failed" "cannot create staging dir"',
  'head_src=""',
  'if [ -n "$drift_sha" ] && [ "$drift_chunks" -gt 0 ]; then',
  '  : > "$stage/drift.b64"; di=0; while [ "$di" -lt "$drift_chunks" ]; do printf "%s" "$1" >> "$stage/drift.b64"; shift; di=$((di + 1)); done',
  '  base64 -d "$stage/drift.b64" > "$stage/drift.gz" || emit_fail "drift-decode-failed" "cannot decode HEAD lockfile"',
  '  head_src="$stage/head-lock-src"; "$node_bin" -e "$verify_js" unpack-drift "$stage/drift.gz" "$drift_sha" "$head_src" || emit_fail "drift-unpack-failed" "cannot unpack HEAD lockfile"',
  'fi',
  'repo_warm=0; bytes_transferred=0',
  'if [ -d "$repo_dir/repo/.git" ] && [ "$(git -C "$repo_dir/repo" rev-parse HEAD 2>/dev/null || true)" = "$base_sha" ] && [ "$(git -C "$repo_dir/repo" rev-parse HEAD^{tree} 2>/dev/null || true)" = "$base_tree" ] && [ -z "$(git -C "$repo_dir/repo" status --porcelain --untracked-files=no 2>/dev/null || true)" ]; then repo_warm=1; fi',
  'if [ "$repo_warm" != "1" ]; then',
  '  [ -d "$mirror" ] || git clone --quiet --bare --shared -- "$legacy_repo" "$mirror" || emit_fail "mirror-clone-failed" "cannot seed bare mirror"',
  '  if ! git -C "$mirror" cat-file -e "$base_sha^{commit}" 2>/dev/null; then',
  '    if [ "$#" -gt 0 ] && [ -n "$bundle_sha" ]; then',
  '      bfile="$stage/base.bundle"; printf "%s" "$@" | base64 -d > "$bfile" || emit_fail "bundle-decode-failed" "cannot decode base bundle"',
  '      [ "$(sha256sum < "$bfile" | awk \'{print $1}\')" = "$bundle_sha" ] || emit_fail "bundle-digest-mismatch" "base bundle sha256 mismatch"',
  '      bytes_transferred="$(wc -c < "$bfile" | tr -d " ")"',
  '      git -C "$mirror" bundle verify "$bfile" >/dev/null 2>&1 || emit_fail "bundle-verify-failed" "base bundle verify failed"',
  '      git -C "$mirror" fetch --quiet "$bfile" "+refs/*:refs/lagrange-bundles/*" >/dev/null 2>&1 || git -C "$mirror" bundle unbundle "$bfile" >/dev/null 2>&1 || emit_fail "bundle-unbundle-failed" "cannot unbundle base"',
  '    elif [ -n "$public_url" ]; then git -C "$mirror" fetch --quiet --no-tags -- "$public_url" "$base_sha" || emit_fail "public-fetch-failed" "cannot fetch pinned public base"',
  '    else emit_fail "base-commit-unavailable" "base commit absent and no source provided"; fi',
  '  fi',
  '  [ "$(git -C "$mirror" rev-parse "$base_sha^{tree}" 2>/dev/null || true)" = "$base_tree" ] || emit_fail "base-tree-mismatch" "base tree sha mismatch"',
  '  mkdir -p "$stage/repo-pub"; git clone --quiet --no-checkout --shared -- "$mirror" "$stage/repo-pub/repo" || emit_fail "repo-clone-failed" "cannot clone staged base"',
  '  git -C "$stage/repo-pub/repo" checkout --quiet --detach "$base_sha" || emit_fail "repo-checkout-failed" "cannot checkout base commit"',
  '  old_r=""; [ -d "$repo_dir" ] && { old_r="$repo_dir.old.$$"; mv -T "$repo_dir" "$old_r" || emit_fail "atomic-swap-failed" "cannot rotate old repo"; }',
  '  if ! mv -T "$stage/repo-pub" "$repo_dir"; then [ -n "$old_r" ] && [ -d "$old_r" ] && mv -T "$old_r" "$repo_dir" || true; emit_fail "atomic-publish-failed" "cannot publish repo cache"; fi',
  '  [ -n "$old_r" ] && [ -d "$old_r" ] && rm -rf "$old_r" || true',
  '  rc=0; for d in $(ls -1dt "$repos_dir"/* 2>/dev/null); do rc=$((rc + 1)); [ "$rc" -gt "$max_bases" ] && [ "$d" != "$repo_dir" ] && rm -rf "$d" || true; done',
  'fi',
  'prepare_deps_graph() {',
  '  g_hash="$1"; g_src="$2"; g_out_var="$3"; g_mode_var="$4"; g_warm_var="$5"; g_inst_var="$6"; g_chk_var="$7"',
  '  g_key="${g_hash}-n${node_major}-abi${node_abi}"; g_dir="$deps_root/$g_key"',
  '  [ "$("$node_bin" -e "$verify_js" lock-digest "$g_src/package-lock.json" 2>/dev/null || true)" = "$g_hash" ] || emit_fail "lock-graph-mismatch" "source lock graph differs from expected"',
  '  g_path=""; g_mode=""; g_warm=0; g_inst=0; g_chk="{}"',
  '  if [ "$force_offline_drift" != "1" ] && [ -f "$g_dir/ready.json" ]; then',
  '    cand="$("$node_bin" -e "const r=JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\'));console.log(r.depsPath||\'\')" "$g_dir/ready.json" 2>/dev/null || true)"',
  '    cmode="$("$node_bin" -e "const r=JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\'));console.log(r.depsMode||\'\')" "$g_dir/ready.json" 2>/dev/null || true)"',
  '    if [ -n "$cand" ] && [ -d "$cand" ]; then g_chk="$("$node_bin" -e "$verify_js" verify-deps "$g_src/package-lock.json" "$cand" "$node_abi" 2>/dev/null || echo "{}")"; [ "$(printf "%s" "$g_chk" | "$node_bin" -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\'));console.log(d.ok?\'yes\':\'no\')")" = "yes" ] && ro_bind_check "$cand" && { g_path="$cand"; g_mode="$cmode"; g_warm=1; }; fi',
  '  fi',
  '  if [ -z "$g_path" ] && [ "$force_offline_drift" != "1" ] && [ -d "$legacy_repo/node_modules" ]; then',
  '    g_chk="$("$node_bin" -e "$verify_js" verify-deps "$g_src/package-lock.json" "$legacy_repo/node_modules" "$node_abi" 2>/dev/null || echo "{}")"',
  '    if [ "$(printf "%s" "$g_chk" | "$node_bin" -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\'));console.log(d.ok?\'yes\':\'no\')")" = "yes" ] && ro_bind_check "$legacy_repo/node_modules"; then',
  `      g_path="$legacy_repo/node_modules"; g_mode="${DEPS_MODE.VERIFIED_RO_BIND}"; mkdir -p "$g_dir"`,
  `      "$node_bin" -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({schema:process.argv[2],depsPath:process.argv[3],depsMode:process.argv[4],lockGraphSha256:process.argv[5],nodeVersion:process.argv[6],nodeAbi:process.argv[7],bootId:process.argv[8]},null,2))' "$g_dir/ready.json" "${READY_MANIFEST_SCHEMA}" "$g_path" "$g_mode" "$g_hash" "$node_ver" "$node_abi" "$boot_id"`,
  '    fi',
  '  fi',
  '  if [ -z "$g_path" ]; then',
  '    g_stage="$stage/deps-$g_key"; iso_home="$g_stage/iso-home"; work_src="$g_stage/src"; npm_log="$g_stage/npm-ci.log"',
  '    mkdir -p "$iso_home/.npm" "$work_src" && cp "$g_src/package.json" "$g_src/package-lock.json" "$work_src/" || emit_fail "deps-stage-failed" "cannot stage deps install"',
  '    [ -d "$HOME/.npm/_cacache" ] && { cp -a "$HOME/.npm/_cacache" "$iso_home/.npm/_cacache" || emit_fail "npm-cache-copy-failed" "cannot seed offline cache"; }',
  '    g_inst=1',
  '    /usr/bin/unshare --user --map-current-user --net --pid --fork --mount-proc /bin/sh -c \'cd "$1" && HOME="$2" npm_config_cache="$2/.npm" npm_config_offline=true npm_config_prefer_offline=true npm_config_audit=false npm_config_fund=false npm_config_userconfig=/dev/null npm_config_globalconfig=/dev/null npm ci --offline --no-audit --no-fund --prefer-offline --userconfig=/dev/null --globalconfig=/dev/null\' sh "$work_src" "$iso_home" >"$npm_log" 2>&1',
  '    npm_rc=$?',
  '    npm_tail="$(tail -c 1024 "$npm_log" 2>/dev/null || true)"',
  `    if [ "$npm_rc" -ne 0 ]; then emit_fail "${FLEET_REFUSAL_CODE.OFFLINE_DEPS_MISSING}" "isolated offline npm ci failed (exit $npm_rc)" "$npm_rc" "$npm_tail"; fi`,
  '    rm -rf "$iso_home" "$npm_log"; mkdir -p "$g_stage/pub"; mv "$work_src/node_modules" "$g_stage/pub/node_modules" || emit_fail "deps-move-failed" "cannot stage isolated node_modules"',
  '    g_chk="$("$node_bin" -e "$verify_js" verify-deps "$work_src/package-lock.json" "$g_stage/pub/node_modules" "$node_abi" 2>/dev/null || echo "{}")"',
  `    [ "$(printf "%s" "$g_chk" | "$node_bin" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.ok?'yes':'no')")" = "yes" ] || emit_fail "${FLEET_REFUSAL_CODE.NATIVE_ADDON_INCOMPATIBLE}" "offline installed deps failed strict verification: $g_chk"`,
  `    ro_bind_check "$g_stage/pub/node_modules" || emit_fail "ro-bind-unavailable" "cannot bind-mount deps read-only"; g_path="$g_dir/node_modules"; g_mode="${DEPS_MODE.ISOLATED_OFFLINE_INSTALL}"`,
  `    "$node_bin" -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({schema:process.argv[2],depsPath:process.argv[3],depsMode:process.argv[4],lockGraphSha256:process.argv[5],nodeVersion:process.argv[6],nodeAbi:process.argv[7],bootId:process.argv[8]},null,2))' "$g_stage/pub/ready.json" "${READY_MANIFEST_SCHEMA}" "$g_path" "$g_mode" "$g_hash" "$node_ver" "$node_abi" "$boot_id"`,
  '    old_d=""; [ -d "$g_dir" ] && { old_d="$g_dir.old.$$"; mv -T "$g_dir" "$old_d" || emit_fail "deps-rotate-failed" "cannot rotate deps cache"; }',
  '    if ! mv -T "$g_stage/pub" "$g_dir"; then [ -n "$old_d" ] && [ -d "$old_d" ] && mv -T "$old_d" "$g_dir" || true; emit_fail "deps-publish-failed" "cannot publish deps cache"; fi',
  '    [ -n "$old_d" ] && [ -d "$old_d" ] && rm -rf "$old_d" || true',
  '    dc=0; for d in $(ls -1dt "$deps_root"/* 2>/dev/null); do dc=$((dc + 1)); [ "$dc" -gt "$max_bases" ] && [ "$d" != "$g_dir" ] && rm -rf "$d" || true; done',
  '  fi',
  '  eval "$g_out_var=\\$g_path"; eval "$g_mode_var=\\$g_mode"; eval "$g_warm_var=\\$g_warm"; eval "$g_inst_var=\\$g_inst"; eval "$g_chk_var=\\$g_chk"',
  '}',
  '[ -n "$head_src" ] || head_src="$repo_dir/repo"',
  'prepare_deps_graph "$head_graph" "$head_src" head_deps_path head_deps_mode head_deps_warm head_install_count head_dep_check',
  'pred_deps_path="$head_deps_path"; pred_install_count=0',
  'if [ -n "$base_graph" ] && [ "$base_graph" != "$head_graph" ]; then prepare_deps_graph "$base_graph" "$repo_dir/repo" pred_deps_path pred_deps_mode pred_deps_warm pred_install_count pred_dep_check; fi',
  'total_installs=$((head_install_count + pred_install_count)); warm_hit=0; [ "$repo_warm" = "1" ] && [ "$head_deps_warm" = "1" ] && [ "$total_installs" = "0" ] && warm_hit=1',
  'ro_bind_ok=0; ro_bind_check "$head_deps_path" && ro_bind_ok=1; base_key="${repo_key}-${head_graph}-n${node_major}-abi${node_abi}"',
  '"$node_bin" -e \'const out={ok:true,warmHit:process.argv[1]==="1",installCount:Number(process.argv[2])||0,bytesTransferred:Number(process.argv[3])||0,baseKey:process.argv[4],baseDir:process.argv[5],repoPath:process.argv[6],legacyRepoPath:process.argv[7],depsPath:process.argv[8],predecessorDepsPath:process.argv[9],depsMode:process.argv[10],baseSha:process.argv[11],baseTree:process.argv[12],lockGraphSha256:process.argv[13],baseLockGraphSha256:process.argv[14]||process.argv[13],nodePath:process.argv[15],nodeVersion:process.argv[16],nodeAbi:process.argv[17],bootId:process.argv[18],movielensSha256:process.argv[19],tlaJarSha256:process.argv[20]||null,tlaToolsJarSha256:process.argv[20]||null,alloyBinSha256:process.argv[21]||null,freeBytes:Number(process.argv[22])||0,cores:Number(process.argv[23])||0,memKiB:Number(process.argv[24])||0,cpuSampleMs:Number(process.argv[25])||0,usernsAvailable:process.argv[26]==="1",pidnsAvailable:process.argv[27]==="1",netnsAvailable:process.argv[28]==="1",roBindAvailable:process.argv[29]==="1",privateTmpOwnership:process.argv[30]==="1",thermal:JSON.parse(process.argv[31]),depsCheck:JSON.parse(process.argv[32]),tools:Object.fromEntries(process.argv[33].split(",").filter(Boolean).map(p=>{const [k,v]=p.split(":");return [k,v==="1"];}))};console.log(process.argv[34]+JSON.stringify(out));\' ' +
    '"$warm_hit" "$total_installs" "$bytes_transferred" "$base_key" "$repo_dir" "$repo_dir/repo" "$legacy_repo" "$head_deps_path" "$pred_deps_path" "$head_deps_mode" "$base_sha" "$base_tree" "$head_graph" "$base_graph" "$node_bin" "$node_ver" "$node_abi" "$boot_id" "$movielens_sha" "$tla_sha" "$alloy_sha" "$free_bytes" "$cores" "$mem_kib" "$cpu_sample_ms" "$userns_ok" "$pidns_ok" "$netns_ok" "$ro_bind_ok" "$private_tmp_ok" "$thermal_json" "$head_dep_check" "$tools_kv" "' + PREP_MARKER + '"',
].join(TEXT.NEWLINE);

function resolveControllerToolDigests() {
  return Object.freeze({
    movielensSha256: MOVIELENS_DATASET.sha256,
    alloyBinSha256: ALLOY_LINUX_BIN_SHA256,
    tlaJarSha256: TLA_TOOLS_JAR_SHA256,
    tlaToolsJarSha256: TLA_TOOLS_JAR_SHA256,
  });
}

function readRepoFileAtRevision(root, relPath, sha = null) {
  if (!sha) return fs.readFileSync(path.join(root, relPath), TEXT.UTF8);
  const res = spawnGit([GIT_SHOW, `${sha}:${relPath}`], {
    cwd: root, env: gitProcessEnvironment(), encoding: TEXT.UTF8,
  });
  if (res.status !== 0) {
    throw new Error(`cannot read ${relPath} at ${sha}: ${res.stderr || res.status}`);
  }
  return String(res.stdout || '');
}

function resolveFleetRequirement(root, sha = null) {
  const pkg = JSON.parse(readRepoFileAtRevision(root, TEXT.PKG_JSON, sha));
  const rawNodeRange = String(pkg.engines?.node || '').trim();
  const parsedNode = parseNodeEngineRange(rawNodeRange);
  const lockGraphSha256 = lockfileGraphDigest(
    readRepoFileAtRevision(root, TEXT.LOCK_JSON, sha), sha256Hex,
  );
  if (!lockGraphSha256) throw new Error(`${TEXT.LOCK_INVALID} (${sha || TEXT.WORKING_TREE})`);
  return {
    source: sha || TEXT.WORKING_TREE,
    lockGraphSha256,
    nodeMinimum: parsedNode.valid ? parsedNode.floor : '',
    nodeRange: parsedNode.valid ? parsedNode.range : rawNodeRange,
  };
}

function resolveGitSha(root, rev, suffix) {
  const res = spawnGit([...GIT_REV_PARSE_VERIFY, `${rev}${suffix}`], {
    cwd: root, env: gitProcessEnvironment(), encoding: TEXT.UTF8,
  });
  const out = res.status === 0 ? String(res.stdout || '').trim() : '';
  return SHA40.test(out) ? out : null;
}

function resolveTreeSha(root, commitSha) {
  return resolveGitSha(root, commitSha, TEXT.TREE_SUFFIX);
}

function resolveCommitShaAt(root, rev) {
  return resolveGitSha(root, rev, TEXT.COMMIT_SUFFIX);
}

function buildRepoKey({baseSha, baseTree}) {
  return `${String(baseSha).slice(0, BASE_KEY_PREFIX_LEN)}-` +
    `${String(baseTree || baseSha).slice(0, BASE_KEY_PREFIX_LEN)}`;
}

function buildBaseKey({baseSha, lockGraphSha256, nodeMajor, nodeAbi = null}) {
  const abiPart = nodeAbi ? `-abi${nodeAbi}` : '';
  return `${String(baseSha).slice(0, BASE_KEY_PREFIX_LEN)}-` +
    `${String(lockGraphSha256).slice(0, BASE_KEY_PREFIX_LEN)}-n${nodeMajor}${abiPart}`;
}

function parsePrepMarker(logText) {
  const lines = String(logText || '').split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith(PREP_MARKER)) {
      try {
        return JSON.parse(lines[i].slice(PREP_MARKER.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function buildCapabilityFromPreparation(parsed, legacyRepoPath) {
  const tlaDigest = parsed.tlaToolsJarSha256 ?? parsed.tlaJarSha256 ?? null;
  return {
    probedAt: Date.now(), bootId: parsed.bootId, repoPath: parsed.repoPath,
    legacyRepoPath: parsed.legacyRepoPath || legacyRepoPath,
    depsPath: parsed.depsPath,
    predecessorDepsPath: parsed.predecessorDepsPath || parsed.depsPath,
    depsMode: parsed.depsMode, preparedBaseKey: parsed.baseKey, preparedBaseDir: parsed.baseDir,
    nodePath: parsed.nodePath, nodeVersion: parsed.nodeVersion, nodeAbi: parsed.nodeAbi,
    cores: parsed.cores, memKiB: parsed.memKiB, tools: {...parsed.tools},
    dockerReachable: false, dockerUnavailableReason: DOCKER_UNAVAILABLE_REASON,
    usernsAvailable: parsed.usernsAvailable !== false,
    pidnsAvailable: parsed.pidnsAvailable !== false,
    netnsAvailable: parsed.netnsAvailable === true,
    roBindAvailable: parsed.roBindAvailable !== false,
    privateTmpOwnership: parsed.privateTmpOwnership === true,
    repo: {
      present: true, head: parsed.baseSha, tree: parsed.baseTree,
      lockGraphSha256: parsed.lockGraphSha256,
      baseLockGraphSha256: parsed.baseLockGraphSha256 || parsed.lockGraphSha256,
      nodeModules: true, dependenciesCurrent: true,
    },
    movielensSha256: parsed.movielensSha256,
    tlaJarSha256: tlaDigest, tlaToolsJarSha256: tlaDigest,
    alloyBinSha256: parsed.alloyBinSha256, cpuSampleMs: parsed.cpuSampleMs,
    thermal: parsed.thermal?.source ?? THERMAL_SOURCE.UNMEASURABLE,
    thermalReading: parsed.thermal ?? null, repoFreeBytes: parsed.freeBytes,
    machineLock: {state: TEXT.LOCK_BUSY, record: null, holder: null, holderPidAlive: null},
  };
}

function splitBase64Chunks(buf) {
  const chunks = [];
  if (!buf || buf.length === 0) return chunks;
  const encoded = buf.toString(TEXT.BASE64);
  for (let i = 0; i < encoded.length; i += BUNDLE_CHUNK_CHARS) {
    chunks.push(encoded.slice(i, i + BUNDLE_CHUNK_CHARS));
  }
  return chunks;
}

function encodeDriftSpecPayload({
  root, headSha, headGraph, baseGraph, targetPackageJson = null, targetPackageLockJson = null,
}) {
  if (!baseGraph || headGraph === baseGraph) return {driftSha: '', driftChunks: []};
  const hasExplicit = typeof targetPackageJson === 'string' &&
    typeof targetPackageLockJson === 'string';
  if (!hasExplicit && !headSha) return {driftSha: '', driftChunks: []};
  const packageJson = hasExplicit ?
    targetPackageJson : readRepoFileAtRevision(root, TEXT.PKG_JSON, headSha);
  const packageLockJson = hasExplicit ?
    targetPackageLockJson : readRepoFileAtRevision(root, TEXT.LOCK_JSON, headSha);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({packageJson, packageLockJson}), TEXT.UTF8));
  return {driftSha: sha256Hex(gz), driftChunks: splitBase64Chunks(gz)};
}

function buildPrepRequestArgv({
  legacyRepoPath, baseSha, resolvedTree, lockGraphSha256, baseLockGraphSha256,
  nodeMajor, repoKey, maxRetainedBases, publicBaseUrl, bundleBuffer,
  env, forceOfflineDrift, driftPayload,
}) {
  const rawBundle = bundleBuffer ? Buffer.from(bundleBuffer) : Buffer.alloc(0);
  const bundleSha = rawBundle.length > 0 ? sha256Hex(rawBundle) : '';
  const driftChunks = driftPayload?.driftChunks || [];
  const allowUnmeas = !isFleetOnlyMode(env) && allowUnmeasurableWorkers(env);
  const argv = [
    TEXT.SHELL, TEXT.SHELL_C, WORKER_PREPARATION_SCRIPT, TEXT.SHELL,
    legacyRepoPath, baseSha, resolvedTree, lockGraphSha256,
    baseLockGraphSha256 || lockGraphSha256, nodeMajor, repoKey,
    String(maxRetainedBases), publicBaseUrl || '', bundleSha,
    allowUnmeas ? TEXT.FLAG_ON : TEXT.FLAG_OFF,
    forceOfflineDrift ? TEXT.FLAG_ON : TEXT.FLAG_OFF,
    driftPayload?.driftSha || '', String(driftChunks.length),
    ...driftChunks, ...splitBase64Chunks(rawBundle),
  ];
  return {argv, bundleBytes: rawBundle.length};
}

function interpretPreparationResponse({
  response, target, baseKey, baseSha, resolvedTree, legacyRepoPath, parsedRange, startedAtMs,
}) {
  const parsed = parsePrepMarker(response.log);
  const durationMs = Date.now() - startedAtMs;
  if (response.status !== 0 || !parsed || parsed.ok !== true) {
    return {
      ok: false, outcome: PREP_OUTCOME.REFUSED, host: target.host, baseKey,
      requestId: response.id ?? null,
      code: parsed?.code || FLEET_REFUSAL_CODE.PREPARATION_FAILED,
      reason: parsed?.detail || response.errors || `preparation exited ${response.status}`,
      exitCode: parsed?.exitCode ?? response.status,
      stderrTail: parsed?.stderrTail ?? null, durationMs,
    };
  } else if (parsedRange.valid &&
      !nodeSatisfiesEngineRange(parsed.nodeVersion, parsedRange.range)) {
    return {
      ok: false, outcome: PREP_OUTCOME.REFUSED, host: target.host, baseKey,
      requestId: response.id ?? null, code: FLEET_REFUSAL_CODE.PREPARATION_FAILED,
      reason: `worker Node ${parsed.nodeVersion} does not satisfy ${parsedRange.range}`, durationMs,
    };
  }
  const capability = buildCapabilityFromPreparation(parsed, legacyRepoPath);
  const coldOutcome = parsed.depsMode === DEPS_MODE.ISOLATED_OFFLINE_INSTALL ?
    PREP_OUTCOME.PREPARED_OFFLINE_INSTALL : PREP_OUTCOME.PREPARED_REUSE;
  return {
    ok: true, outcome: parsed.warmHit ? PREP_OUTCOME.WARM_HIT : coldOutcome,
    host: target.host, target, executionPolicy: target.executionPolicy || null,
    occupancy: target.occupancy || null, thermal: target.thermal || null,
    baseKey: parsed.baseKey || baseKey,
    baseSha, baseTree: resolvedTree, requestId: response.id ?? null,
    nativeResult: response.result ?? null, warmHit: parsed.warmHit === true,
    installCount: parsed.installCount ?? 0, bytesTransferred: parsed.bytesTransferred ?? 0,
    depsMode: parsed.depsMode, depsPath: parsed.depsPath,
    predecessorDepsPath: parsed.predecessorDepsPath || parsed.depsPath,
    repoPath: parsed.repoPath, capability, durationMs,
  };
}

async function executeWorkerPreparation({
  target, legacyRepoPath, baseSha, resolvedTree, requirement, baseLockGraphSha256,
  parsedRange, nodeMajor, baseKey, repoKey, maxRetainedBases, publicBaseUrl,
  bundleBuffer, driftPayload, timeoutSeconds, env, forceOfflineDrift, call, signal, contract,
}) {
  const startedAtMs = Date.now();
  const {argv, bundleBytes} = buildPrepRequestArgv({
    legacyRepoPath, baseSha, resolvedTree, lockGraphSha256: requirement.lockGraphSha256,
    baseLockGraphSha256, nodeMajor, repoKey, maxRetainedBases, publicBaseUrl,
    bundleBuffer, env, forceOfflineDrift, driftPayload,
  });
  const bounds = validateNativeRequestBounds({argv, bundleBytes});
  if (!bounds.ok) {
    return {
      ok: false, outcome: PREP_OUTCOME.REFUSED, host: target.host, baseKey,
      code: FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED,
      reason: bounds.reasons.join(TEXT.JOIN_SEMI), bounds, durationMs: Date.now() - startedAtMs,
    };
  }
  const cadenceMs = target.executionPolicy?.cadence_ms ?? 0;
  return withPhysicalHostSlot(target.host, {cadenceMs}, async () => {
    let liveRequestId = null;
    try {
      const response = await call(
        {op: TEXT.OP_RUN, target, argv, timeoutSeconds},
        signal,
        {onRequest: (rid) => {
          liveRequestId = rid;
        }},
      );
      return interpretPreparationResponse({
        response, target, baseKey, baseSha, resolvedTree, legacyRepoPath, parsedRange, startedAtMs,
      });
    } catch (error) {
      const {requestId, envelope, reconciliation, classified} =
        await reconcileAndClassifyNativeFailure({
          error, liveRequestId, call, failClosed: call === callHarnessdNative, signal,
          deadlineMs: startedAtMs + timeoutSeconds * SECONDS_TO_MS, contract,
        });
      if (reconciliation) {
        appendReconciliationToEnvLedger({
          ...reconciliation, host: reconciliation.host || target.host,
          phase: RECONCILE_PHASE_PROBE, hostSkipped: true, failureClass: classified.kind,
        }, env);
      }
      return {
        ok: false, outcome: PREP_OUTCOME.UNAVAILABLE, host: target.host, baseKey,
        requestId, failureClass: classified.kind, retryable: classified.retryable,
        busyVerified: classified.busyVerified,
        confirmedClosed: classified.executionScopeClosed === true,
        executionScopeClosed: classified.executionScopeClosed === true,
        leaseReleased: classified.leaseReleased, leaseAcquired: classified.leaseAcquired,
        workloadStarted: classified.workloadStarted, terminalRetained: classified.terminalRetained,
        code: classified.code || FLEET_REFUSAL_CODE.UNRESOLVED_NATIVE_REQUEST,
        reason: classified.reason || error?.message || TEXT.PREP_FAIL_FALLBACK,
        reconciliation, envelope, terminal: classified.terminal,
        durationMs: Date.now() - startedAtMs,
      };
    }
  });
}

async function prepareWorkerBase({
  target, legacyRepoPath = TEXT.DEFAULT_REPO, root, baseSha, baseTree = null, headSha = null,
  requirement, baseRequirement = null, targetPackageJson = null, targetPackageLockJson = null,
  publicBaseUrl = PUBLIC_MIRROR_URL, bundleBuffer = null,
  maxRetainedBases = DEFAULT_MAX_RETAINED_BASES, timeoutSeconds = PREPARE_TIMEOUT_SECONDS,
  env = process.env, forceOfflineDrift = false, call = callHarnessdNative, signal = null,
  contract = null,
}) {
  const resolvedTree = baseTree || resolveTreeSha(root, baseSha);
  if (!resolvedTree) {
    return {
      ok: false, outcome: PREP_OUTCOME.REFUSED, host: target.host,
      code: FLEET_REFUSAL_CODE.PREPARATION_FAILED, reason: `cannot resolve base tree for ${baseSha}`,
    };
  }
  const parsedRange = parseNodeEngineRange(requirement.nodeRange || `>=${requirement.nodeMinimum}`);
  const nodeMajor = String(requirement.nodeMinimum || TEXT.DEFAULT_MAJOR).split(TEXT.DOT)[0];
  const repoKey = buildRepoKey({baseSha, baseTree: resolvedTree});
  const baseKey = buildBaseKey({baseSha, lockGraphSha256: requirement.lockGraphSha256, nodeMajor});
  const baseLockGraph = baseRequirement?.lockGraphSha256 || requirement.lockGraphSha256;
  const driftPayload = encodeDriftSpecPayload({
    root, headSha, headGraph: requirement.lockGraphSha256, baseGraph: baseLockGraph,
    targetPackageJson, targetPackageLockJson,
  });
  const modeTag = forceOfflineDrift ? TEXT.COALESCE_DRIFT : TEXT.COALESCE_STD;
  const coalesceKey = `${target.host}:${target.worker}:${baseKey}:${baseLockGraph}:${modeTag}`;
  if (inflightPreparations.has(coalesceKey)) return inflightPreparations.get(coalesceKey);
  const runPromise = executeWorkerPreparation({
    target, legacyRepoPath, baseSha, resolvedTree, requirement,
    baseLockGraphSha256: baseLockGraph, parsedRange, nodeMajor, baseKey, repoKey,
    maxRetainedBases, publicBaseUrl, bundleBuffer, driftPayload, timeoutSeconds, env,
    forceOfflineDrift, call, signal, contract,
  });
  inflightPreparations.set(coalesceKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inflightPreparations.delete(coalesceKey);
  }
}

function readValidSessionCache(cachePath, expected) {
  if (!cachePath || !expected.attemptId || !fs.existsSync(cachePath)) return null;
  try {
    const p = JSON.parse(fs.readFileSync(cachePath, TEXT.UTF8));
    const matches = p?.schema === SESSION_CACHE_SCHEMA &&
      p.attemptId === expected.attemptId && p.baseSha === expected.baseSha &&
      p.baseTree === expected.baseTree && p.headLockGraph === expected.headLockGraph &&
      p.baseLockGraph === expected.baseLockGraph &&
      p.controllerGeneration === expected.controllerGeneration;
    return matches ? p : null;
  } catch {
    return null;
  }
}

function writeSessionCacheAtomic(cachePath, payload) {
  if (!cachePath || !payload.attemptId) return;
  fs.mkdirSync(path.dirname(cachePath), {recursive: true});
  const tmpPath = `${cachePath}.${process.pid}${TEXT.TMP_SUFFIX}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, JSON_INDENT)}${TEXT.NEWLINE}`, {
    encoding: TEXT.UTF8, mode: SESSION_CACHE_MODE,
  });
  fs.chmodSync(tmpPath, SESSION_CACHE_MODE);
  fs.renameSync(tmpPath, cachePath);
}

function readExpectationsJsonStrict(expPath) {
  let stat;
  try {
    stat = fs.lstatSync(expPath);
  } catch (error) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `${TEXT.EXP_INVALID_PREFIX}${error.message}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `${TEXT.EXP_INVALID_PREFIX}${TEXT.EXP_SYMLINK}`,
    );
  }
  try {
    return JSON.parse(fs.readFileSync(expPath, TEXT.UTF8));
  } catch (error) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `${TEXT.EXP_INVALID_PREFIX}${error.message}`,
    );
  }
}

function readAllowedHostsFromExpectations(env) {
  const rawPath = env?.[FLEET_EXPECTATIONS_ENV];
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null;
  const parsed = readExpectationsJsonStrict(rawPath.trim());
  const hosts = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ?
    parsed.allowedHosts : null;
  const valid = Array.isArray(hosts) && hosts.length > 0 &&
    hosts.every((host) => typeof host === 'string' && host.trim().length > 0);
  if (!valid) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `${TEXT.EXP_INVALID_PREFIX}${TEXT.EXP_BAD_HOSTS}`,
    );
  }
  return new Set(hosts);
}

function buildBusySkippedRecord(hostEntry) {
  return {
    ok: false, outcome: PREP_OUTCOME.UNAVAILABLE, host: hostEntry.host,
    code: BUSY_SKIP.CODE, failureClass: BUSY_SKIP.FAILURE_CLASS, retryable: true,
    advisoryBusySkipped: true,
    reason: hostEntry.occupancy.reason || BUSY_SKIP.REASON,
    durationMs: 0,
  };
}

function isCandidatePeerEligible(hostEntry, allowedHosts, peers) {
  if (hostEntry.scope !== OBSERVE_SCOPE.MEASURED || !hostEntry.eligible) return false;
  if (allowedHosts && !allowedHosts.has(hostEntry.host)) return false;
  const node = peers.get(hostEntry.host);
  return Boolean(node && node.ssh === hostEntry.endpoint);
}

function selectLiveMeasuredTargets(observed, state, excludeHosts = [], env = process.env) {
  const allowedHosts = readAllowedHostsFromExpectations(env);
  const excluded = new Set([TEXT.LOCAL_HOST, ...excludeHosts]);
  const peers = new Map(Object.entries(state?.nodes || {})
    .filter(([name, node]) => !excluded.has(name) && Boolean(node?.ssh)));
  const targets = [];
  const busySkipped = [];
  for (const h of observed.hosts) {
    if (!isCandidatePeerEligible(h, allowedHosts, peers)) continue;
    if (h.occupancy?.state === BUSY_SKIP.STATE) {
      busySkipped.push(buildBusySkippedRecord(h));
      continue;
    }
    const node = peers.get(h.host);
    targets.push({
      host: h.host, worker: h.worker, generation: observed.generation, endpoint: h.endpoint,
      executionPolicy: h.executionPolicy, occupancy: h.occupancy, thermal: h.thermal,
      legacyRepoPath: node.testCapability?.repoPath || node.repoPath || TEXT.DEFAULT_REPO,
    });
  }
  return {
    targets: targets.sort((a, b) => compareHostPriority(a.host, b.host)),
    busySkipped,
  };
}

function matchReusableWorker(reusableWorkersByHost, liveTarget) {
  const prior = reusableWorkersByHost.get(liveTarget.host);
  if (!prior || !prior.ok || !prior.capability?.bootId) return null;
  if (prior.target?.worker !== liveTarget.worker) return null;
  if (prior.target?.generation !== liveTarget.generation) return null;
  return {
    ...prior,
    target: {
      host: liveTarget.host, worker: liveTarget.worker,
      generation: liveTarget.generation, endpoint: liveTarget.endpoint,
    },
    executionPolicy: liveTarget.executionPolicy, occupancy: liveTarget.occupancy,
    thermal: liveTarget.thermal ?? prior.thermal ?? null,
    sessionCacheHit: true, capability: {...prior.capability, probedAt: Date.now()},
  };
}

async function prepareTargetList(targets, opts, reusableByHost = null) {
  return Promise.all(targets.map((target) => {
    const reused = reusableByHost ? matchReusableWorker(reusableByHost, target) : null;
    if (reused) return Promise.resolve(reused);
    return prepareWorkerBase({
      target, legacyRepoPath: target.legacyRepoPath, root: opts.root,
      baseSha: opts.baseSha, baseTree: opts.baseTree, headSha: opts.headSha,
      requirement: opts.requirement, baseRequirement: opts.baseRequirement,
      maxRetainedBases: opts.maxRetainedBases ?? DEFAULT_MAX_RETAINED_BASES,
      env: opts.env, call: opts.call, signal: opts.signal, contract: opts.contract,
    });
  }));
}

function allTriedFailedProvenBusy(results, targets, {signal, deadlineMs, nowMs}) {
  if (results.length === 0) return false;
  const byHost = new Map(targets.map((t) => [t.host, t]));
  return results.every((res) => isVerifiedProvenBusyNonStart(res, {
    worker: byHost.get(res.host), signal, deadlineMs, nowMs,
  }));
}

async function prepareTargetsWithBusyRetry({
  initialObserved, state, excludeHosts, env, call, signal, contract, prepOpts,
  reusableByHost = null,
}) {
  const deadlineMs = Date.now() + MAX_BUSY_QUEUE_WAIT_MS;
  const triedHosts = new Set();
  const runAttempt = async (observed, retryCount) => {
    const {targets, busySkipped} = selectLiveMeasuredTargets(observed, state, excludeHosts, env);
    const untried = targets.filter((t) => !triedHosts.has(t.host));
    const chosen = retryCount > 0 && untried.length > 0 ? untried : targets;
    for (const t of chosen) triedHosts.add(t.host);
    const results = await prepareTargetList(chosen, prepOpts, reusableByHost);
    const ready = results.filter((r) => r.ok);
    const nowMs = Date.now();
    const canRetry = ready.length === 0 && retryCount < MAX_BUSY_RETRIES_PER_TASK &&
      nowMs < deadlineMs && !signal?.aborted &&
      allTriedFailedProvenBusy(results, chosen, {signal, deadlineMs, nowMs});
    if (canRetry) {
      const freshObserved = await observeNativeFleet({call, env, contract});
      const nextSel = selectLiveMeasuredTargets(freshObserved, state, excludeHosts, env);
      if (nextSel.targets.length > 0) return runAttempt(freshObserved, retryCount + 1);
    }
    return {observed, targets: chosen, results, busySkipped, ready};
  };
  return runAttempt(initialObserved, 0);
}

async function prepareFleetWorkers({
  state, root, baseSha, baseTree = null, headSha = null, requirement, baseRequirement = null,
  env = process.env, call = callHarnessdNative, signal = null,
  maxRetainedBases = DEFAULT_MAX_RETAINED_BASES, excludeHosts = [], contract = null,
  observed = null,
}) {
  const initialObserved = observed || await observeNativeFleet({call, env, contract});
  const resolvedBaseTree = baseTree || resolveTreeSha(root, baseSha);
  const prep = await prepareTargetsWithBusyRetry({
    initialObserved, state, excludeHosts, env, call, signal, contract,
    prepOpts: {
      root, baseSha, baseTree: resolvedBaseTree, headSha, requirement, baseRequirement,
      maxRetainedBases, env, call, signal, contract,
    },
  });
  const allResults = [...prep.results, ...prep.busySkipped];
  return {
    baseSha, baseTree: resolvedBaseTree, requirement,
    baseRequirement: baseRequirement || requirement,
    controllerGeneration: prep.observed.generation, observed: prep.observed,
    controllerToolDigests: resolveControllerToolDigests(),
    availableHosts: prep.targets.map((t) => t.host),
    ready: prep.ready, failed: allResults.filter((r) => !r.ok), results: allResults,
  };
}

async function prepareFleetSessionCached({
  root, sha = null, base = null, env = process.env, call = callHarnessdNative,
  signal = null, requirement = null, state = null, sessionCachePath = null,
  contract = null, excludeHosts = [],
}) {
  const head = sha || resolveCommitShaAt(root, TEXT.HEAD_REV);
  const tree = resolveTreeSha(root, head);
  const baseSha = base && SHA40.test(base) ? base :
    (resolveCommitShaAt(root, TEXT.ORIGIN_MAIN) || head);
  const baseTree = resolveTreeSha(root, baseSha);
  const headReq = requirement || resolveFleetRequirement(root, head);
  const baseReq = baseSha === head ? headReq : resolveFleetRequirement(root, baseSha);
  const initialObserved = await observeNativeFleet({call, env, contract});
  const resolvedState = state || await loadState();
  const attemptId = env?.[FLEET_ATTEMPT_ENV] || env?.[FLEET_ATTEMPT_ID_ENV] || null;
  const cachePath = sessionCachePath || env?.[FLEET_SESSION_CACHE_ENV] || null;
  const cacheIdentity = {
    attemptId, baseSha, baseTree, headLockGraph: headReq.lockGraphSha256,
    baseLockGraph: baseReq.lockGraphSha256, controllerGeneration: initialObserved.generation,
  };
  const cachedDoc = readValidSessionCache(cachePath, cacheIdentity);
  const reusableByHost = new Map((cachedDoc?.workers || []).map((w) => [w.host, w]));
  const prep = await prepareTargetsWithBusyRetry({
    initialObserved, state: resolvedState, excludeHosts, env, call, signal, contract,
    prepOpts: {
      root, baseSha, baseTree, headSha: head, requirement: headReq, baseRequirement: baseReq,
      env, call, signal, contract,
    },
    reusableByHost,
  });
  const allResults = [...prep.results, ...prep.busySkipped];
  if (cachePath && attemptId && prep.ready.length > 0) {
    writeSessionCacheAtomic(cachePath, {
      schema: SESSION_CACHE_SCHEMA, ...cacheIdentity,
      controllerGeneration: prep.observed.generation,
      updatedAt: new Date().toISOString(), workers: prep.ready,
    });
  }
  return {
    head, tree, baseSha, baseTree, requirement: headReq, baseRequirement: baseReq,
    controllerGeneration: prep.observed.generation, observed: prep.observed,
    controllerToolDigests: resolveControllerToolDigests(),
    workers: prep.ready, failed: allResults.filter((r) => !r.ok),
    availableHosts: prep.targets.map((t) => t.host),
    sessionCacheHit: prep.ready.length > 0 && prep.ready.every((w) => w.sessionCacheHit === true),
  };
}

export {
  DEPS_MODE, PREP_MARKER, PREP_OUTCOME, buildBaseKey, lockfileGraphDigest,
  prepareFleetSessionCached, prepareFleetWorkers, prepareWorkerBase, resolveControllerToolDigests,
  resolveFleetRequirement, resolveTreeSha, selectLiveMeasuredTargets, verifyInstalledDeps,
};
