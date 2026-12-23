// Canonical literal owners for change-scoped test selection.
//
// THREE QUESTIONS, THREE AUTHORITIES - they must not be conflated:
//
//   test  -> subsystem     exhaustive test-path taxonomy (subsystem-classes)
//   change -> subsystem    the source taxonomy below
//   who else must run      impact-contract registry + import graph
//
// The source taxonomy is deliberately its own table rather than a reuse of the
// test taxonomy: `test/query/**` proving the query engine does not imply that
// every source file the query engine touches lives under `src/query/`.

// The four taxonomy categories. Every candidate path belongs to exactly one.
export const CATEGORY_TEST = 'TEST';
export const CATEGORY_OWNED = 'SUBSYSTEM_OWNED';
export const CATEGORY_INERT = 'INERT';
export const CATEGORY_RELEASE_PROOF = 'RELEASE_PROOF_REQUIRED';

// How a path changed. The vanished side of a deletion and both sides of a
// rename are what a path-string list silently loses, so the status travels with
// every record rather than being inferred from whether a file still exists.
export const CHANGE_ADDED = 'added';
export const CHANGE_MODIFIED = 'modified';
export const CHANGE_DELETED = 'deleted';
export const CHANGE_RENAMED = 'renamed';

export const SELECTION_PRECISE = 'PRECISE';
export const SELECTION_WIDENED = 'WIDENED';
export const SELECTION_REFUSED = 'REFUSED';

// Why a test is in the plan. A test selected for several reasons carries all of
// them and still executes once, so --explain renders the plan rather than
// recomputing an explanation afterwards.
export const REASON_CHANGED_TEST = 'changed-test';
export const REASON_SUBSYSTEM = 'subsystem-widening';
export const REASON_IMPACT_WITNESS = 'impact-witness';
export const REASON_COUPLED_WITNESS = 'coupled-pair-witness';
export const REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER = 'cross-subsystem-direct-importer';
export const REASON_SAME_DIR_PARENT_IMPORTER = 'same-dir-parent-importer';
export const REASON_PACKAGING_SMOKE = 'packaging-smoke';
export const REASON_RUNTIME_COVERAGE = 'runtime-coverage';
// A test whose import closure reaches changed test support code (a fixture
// or helper the taxonomy can only route to test-infrastructure).
export const REASON_HELPER_IMPORTER = 'helper-importer';
// A test that observes the changed path without importing it: a file it
// reads, a directory it lists, a script it spawns (proof-authority-integrity).
export const REASON_OBSERVER = 'observer';
export const OBSERVATION_DRIFT_HINT =
  'regenerate with node scripts/generate-test-subsystem-classes.js';
export const OBSERVATION_DRIFT_LIMIT = 5;
export const REASON_SAFETY_SPINE = 'safety-spine';

// How the layer that ASSEMBLES a worktree declares what it injected into it.
//
// The push gate materialises the pushed tree into a throwaway worktree and
// links node_modules and data in. Those are infrastructure, not repository
// content - but git reports a symlink as an untracked file whenever the ignore
// pattern is directory-only, which silently promoted them to semantic source
// and made the exhaustive taxonomy refuse (2026-08-19).
//
// The declaration is an environment variable because the workflow supplies
// identity and environment while repository code decides what must be proved.
// Deliberately NOT "exclude every untracked symlink": a newly added symlink can
// be real product content, and dropping it would be silent under-selection -
// the one failure mode indistinguishable from success.
export const WORKSPACE_INJECTION_ENV = 'LAGRANGE_WORKSPACE_INJECTIONS';

// The ONE way a caller says which committed range this proof must cover.
//
// CI knows the identity of a change - a pull request's base and head, a push's
// before and after - and nothing else about what it means. Repository code
// decides what must be proved from that. One variable, consumed by both the
// static layer and the change proof through the same changed-path derivation,
// so `npm run check` cannot end up proving two different ranges in its two
// halves.
export const CHECK_BASE_ENV = 'LAGRANGE_CHECK_BASE';

// Where a resolved proof range came from: a named state, so a caller can SAY
// which base it proved against rather than leaving "no base" indistinguishable
// from "the merge base happened to be HEAD".
export const RANGE_SOURCE = Object.freeze({
  FLAG: 'flag',
  ENVIRONMENT: 'environment',
  PUBLICATION: 'publication merge-base',
  WORKTREE: 'worktree only',
});

// What a proof run actually proved, written by the run itself so no consumer
// has to infer it from log text (gate-work-consolidation).
export const PROOF_SCOPE_PATH = 'test-output/proof-scope.json';
export const SAFETY_SPINE_PATH = 'test/shards/safety-spine.json';
export const SAFETY_SPINE_TESTS_FIELD = 'tests';
export const INVALID_SAFETY_SPINE_PROBLEM =
  'safety spine must contain a nonempty unique own-data string array';
export const INVALID_EXECUTION_PLAN_INPUT_PROBLEM =
  'execution plan requires an own-data option record';
export const INVALID_SELECTION_RESULT_PROBLEM =
  'change selector returned an invalid own-data result';
export const IMPACT_CONTRACTS_PATH = 'test/shards/impact-contracts.json';

// WHY modular proof is unsafe. REFUSED is still one outcome - the selector
// never silently falls back to running everything - but it says which stronger
// proof the operator must run.
export const REFUSAL_UNKNOWN_SCOPE = 'UNKNOWN_SCOPE';
export const REFUSAL_RELEASE_PROOF_REQUIRED = 'RELEASE_PROOF_REQUIRED';

// package.json is not semantically one subsystem. Editing `scripts` is dev
// tooling; editing the runtime package surface or the dependency set changes
// what every consumer installs and executes, which no subsystem proof covers.
export const PACKAGE_RELEASE_SURFACE_FIELDS = Object.freeze([
  'main',
  'exports',
  'bin',
  'files',
  'type',
  'engines',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
]);
// package.json fields that are DEVELOPMENT TOOLING and nothing else. Editing
// them changes how the repository is built and tested, never what a consumer
// installs or executes, so they belong to test-infrastructure rather than to
// the packaging surface.
//
// Without this the policy above contradicted itself: it declared that editing
// `scripts` is dev tooling, and then the path taxonomy mapped ALL of
// package.json to release-packaging, so a scripts-only edit widened into the
// packaging subsystem and dragged the npm distribution proof into ordinary CI.
export const PACKAGE_DEV_TOOLING_FIELDS = Object.freeze([
  'scripts',
  'devDependencies',
]);
export const SUBSYSTEM_TEST_INFRASTRUCTURE = 'test-infrastructure';

// Paths that change what consumers RECEIVE or EXECUTE, across every subsystem
// boundary. They are closer to package.json.exports than to an implementation
// owner: an .npmignore edit can silently add or remove shipped content without
// touching a line of product code, and no subsystem proof would notice.
export const RELEASE_SURFACE_PATHS = Object.freeze([
  'src/public-api.js',
  'Dockerfile',
  '.npmignore',
  '.dockerignore',
]);
// Entire shipped trees whose bytes are executed or distributed to consumers.
// The raft-rs WASM binding is listed in package.json "files"; a change to any
// byte beneath it changes the runtime artifact even when package.json itself
// is unchanged, so subsystem-only proof is insufficient.
export const RELEASE_SURFACE_PREFIXES = Object.freeze([
  'vendor/raft-rs-wasm/',
]);
export const RELEASE_SURFACE_PROBLEM =
  'change alters the published/shipped surface';

// Reviewed structural classification of broad cross-subsystem utilities.
// Tier 1 admits ALL direct cross-subsystem test importers for ordinary domain
// modules (including behavioral *-constants.js modules) without any dynamic
// count threshold (so adding a 6th reader never erases the first 5). Only
// these explicitly audited universal plumbing / global-barrel files defer
// their cross-subsystem readers to Tier 2/3.
export const BROAD_CROSS_SUBSYSTEM_UTILITY_RULES = Object.freeze([
  {
    id: 'tap-test-runner-helper',
    pattern: /^src\/test-helpers\/tap\.js$/u,
    role: 'universal-test-harness',
  },
  {
    id: 'global-constants-barrel',
    pattern: /^src\/constants\/index\.js$/u,
    role: 'global-constant-barrel',
  },
  {
    id: 'global-configuration-plumbing',
    pattern: /^src\/config\/configuration-manager\.js$/u,
    role: 'global-plumbing',
  },
  {
    id: 'global-logging-plumbing',
    pattern: /^src\/logging\/logging-service\.js$/u,
    role: 'global-plumbing',
  },
  {
    id: 'global-time-plumbing',
    pattern: /^src\/time\/time-source\.js$/u,
    role: 'global-plumbing',
  },
]);

// Documentation is inert wherever it lives; the deny list below protects
// EXECUTABLE and configuration content, not every file under those prefixes.
export const ALWAYS_INERT_SUFFIX = '.md';

// Paths that must NEVER be treated as inert, whatever a future broad rule says.
// Inert is the largest category, so an over-broad inert rule is the one
// taxonomy defect that could silently reduce a real source change to spine-only.
export const NEVER_INERT_PREFIXES = Object.freeze([
  'src/',
  'scripts/',
  'test/',
  'wit/',
  'charts/',
  'models/',
  'examples/',
  'vendor/',
  '.github/',
  '.githooks/',
  'package.json',
  'package-lock.json',
  'Dockerfile',
  '.npmignore',
  '.dockerignore',
]);

export const PACKAGE_MANIFEST_PATH = 'package.json';
export const PACKAGE_LOCKFILE_PATH = 'package-lock.json';
export const LOCKFILE_PACKAGES_FIELD = 'packages';
export const LOCKFILE_ROOT_PACKAGE_KEY = '';

// JSON number-token characters used by the semantic lockfile comparison.
// Keep the grammar vocabulary here so the safety parser consumes one owned
// definition rather than restating syntax literals throughout its scanner.
export const JSON_DIGIT_MIN = '0';
export const JSON_DIGIT_MAX = '9';
export const JSON_STRING_ESCAPE = '\\';
export const JSON_STRING_QUOTE = '"';
export const JSON_NUMBER_MINUS = '-';
export const JSON_NUMBER_PLUS = '+';
export const JSON_NUMBER_DECIMAL = '.';
export const JSON_NUMBER_EXPONENT_LOWER = 'e';
export const JSON_NUMBER_EXPONENT_UPPER = 'E';
// The refusal banner is the ONE phrase a caller can grep for. It must appear
// for every refusal code, not only the release-proof one: a caller who learns
// to look for it must never meet a refusal that omits it.
export const REFUSAL_BANNER = 'MODULAR PROOF NOT SAFE';
export const RELEASE_PROOF_HINT = 'run: npm run check:release';
export const LOCKFILE_RELEASE_PROBLEM =
  'package-lock.json changes the installed dependency graph';
export const PACKAGE_SURFACE_RELEASE_PROBLEM =
  'package.json changes the runtime package surface or dependency set';
export const PACKAGE_FIELDS_UNKNOWN_PROBLEM =
  'package.json changed but its changed fields could not be determined';

export const REFUSED_UNKNOWN_OWNER_PROBLEM =
  'SAFE TEST SCOPE UNKNOWN: no owning subsystem for';
export const REFUSED_UNCLASSIFIED_TEST_PROBLEM =
  'SAFE TEST SCOPE UNKNOWN: changed test file has no subsystem classification';
export const REFUSED_IMPORT_GRAPH_PROBLEM =
  'SAFE TEST SCOPE UNKNOWN: import graph unavailable for changed test support code';
export const HELPER_IMPORT_GRAPH_HINT =
  'run: node scripts/generate-global-owner-debt-inventory.js ' +
  '--refresh-import-graph-only';

// The push gate's test stage (scripts/checks/push-gate-change-proof.js): the
// change proof; the operator may add the whole corpus, never substitute it.
export const PUSH_FULL_CORPUS_ENV = 'LAGRANGE_PUSH_FULL_CORPUS';
// The digest-pinned dataset the push gate provisions before its tests
// (scripts/checks/push-gate-change-proof.js); the test-execution sections and
// keeper bind its digest into a retention key (scripts/test-execution-sections.js).
export const MOVIELENS_DATA_RELATIVE_PATH = 'data/examples/movielens-100k/u.data';
export const PROOF_MODE = Object.freeze({
  CHANGE_PROOF: 'change-proof',
  REFUSED: 'refused',
  FULL_CORPUS: 'full-corpus',
});
// The proof machinery: a change to any of these makes the change proof
// self-referential: it would be selected, scheduled, executed or admitted by
// the thing the change altered. Such a range is proved under its trusted
// predecessor, the machinery at the range's base (proof-machinery.js), never
// by an automatic whole corpus (owner direction 2026-12-05, set 4). Only
// CURATED selection state counts: the generated census manifests change with
// the tests they classify (which are changed tests, selected as such) and the
// import-graph seal changes with every JavaScript edit, so they carry no
// selection semantics of their own - a trigger on them ran the corpus on 45
// of 60 pushes when measured (verifier, 2026-09-12). package.json and the
// lockfile are NOT here: the selector is the one authority on what they mean
// (a dependency change refuses, which is the corpus; dev tooling widens; a
// version bump is packaging metadata) and the hook must not carry a second.
// A directory rule stays fail-closed - any file under it, a new one included,
// is proof machinery - but `exempt` names the files there that do not define the
// gate, each with the only code that names it: nothing the gate runs names them
// and a test observes each by name, so its own cone proves it. Beyond those
// readers, every file under both directories is also read whole, by directory
// listing, as a reachability root of scripts/checks/push-gate-unused-files.js
// (the hook's unused-files stage, on every push whatever the test stage
// decides); no reason repeats that. A pre-push-stages.json edit ran the corpus
// for ~40 minutes with a 179-test cone holding both of its observers
// (2026-10-03); test/scripts/push-gate-change-proof.test.js fails if a reason
// stops naming exactly the code that names its file, a gate module names or
// opens an exempted file, or its observers are lost.
export const PROOF_MACHINERY_RULES = Object.freeze([
  {id: 'selection-state', pattern: /^test\/(shards\/(safety-spine|impact-contracts|retry-dispositions)\.json|manifests\/)/u,
    exempt: Object.freeze({
      'test/manifests/ci-resource-plan.json':
        'named only by the epic budget, scripts/checks/apparatus-release-consolidation-budget.js',
      'test/manifests/pre-push-stages.json':
        'named only by the epic budget, scripts/checks/apparatus-release-consolidation-budget.js',
      'test/manifests/proof-authority-falsifiers.receipt.json':
        'named only by the epic budget, scripts/checks/apparatus-release-consolidation-budget.js, and scripts/quest-evidence/proof-authority-integrity.js',
    })},
  // The runner's thermal gate decides whether and when each batch starts.
  // The execution report, continuation, retention, sections and delta owners
  // are written by the runner and read by the gate.
  {id: 'test-runner', pattern: /^scripts\/(run-test-files|run-classified-test-files|entrypoint-identity|test-retry-policy|predecessor-progress-(?:retention|binding|constants)|test-dispatch-gate|test-machine-factor|plan-test-lane|select-change-tests|check-subsystem|test-execution-(?:report|continuation|retention|sections|delta|delta-invocations|thermal|invocation-plan|invocation-dispatch)|checks\/(wait-for-thermal-headroom|thermal-watchdog|census-pre-kill-flush|fallback-branch-census-constants|guard-test-scenario-runner|emit-ci-execution-summary))\.js$/u},
  {id: 'selection-machinery', pattern: /^(?:src\/(?:boot\/node-runtime-support|utils\/canonical-json-data)|scripts\/checks\/(change-selection[a-z-]*|daily-change-selection|changed-paths|git-invocation|git-process-environment|change-proof-string-collections|helper-import-closure|impact-contract-registry|push-gate-change-proof|push-gate-effective-plan|push-gate-plan-summary|push-gate-selection-summary|proof-machinery[a-z-]*|proof-checkout-preparation|proof-obligations-registry|impact-proof-cone-constants|test-timeout-declarations|test-(?:primary|resource|subsystem)-classification[a-z-]*|run-check-workflow))\.js$/u},
  // Owner policy (2026-12-04 14:55 CET): the proof machinery is the push-gate's
  // own import closure, gate manifests/workflows/hooks, and compiled Rust Raft
  // WASM binaries. Non-closure files (src/raft/** JS, nightly scripts,
  // distributed harness helpers, duplication tools) prove via their exact
  // subsystem change cone + safety spine; nightly and release runs continue to
  // execute the full corpus.
  {id: 'qualification-authority', pattern: /^(?:src\/diagnostics\/source-fingerprint\.js|scripts\/(?:proof-authority|release\/artifact-proof-validator|release-proof-identity|release-proof-obligations|release-tail-evidence|incremental-release-proof|committed-change-selection|action-authority|publish-head|run-release-proof|checks\/(?:push-gate-corpus-worktree|local-corpus-execution|validate-research-archive-(?:constants|push|payloads)))\.js|\.github\/workflows\/(?:ci|full-gate|release)\.yml)$/u},
  {id: 'duplication-policy', pattern: /^scripts\/(?:metric-report-(?:constants|inputs|provenance)|metric-cycle-input-facts)\.js$/u},
  {id: 'consensus-safety', pattern: /^vendor\/raft-rs-wasm\//u},
  {id: 'classification-generator', pattern: /^scripts\/generate-(?:integration-metadata|test-(?:primary|resource|subsystem)-classes)\.js$/u},
  // Placement hands the runner's files to lab machines, so the modules that
  // choose, send and run them execute the proof (test-placement). The load
  // headroom module, controller-reservation owner and its PID staleness owner
  // decide controller admission and headroom.
  {id: 'test-placement', pattern: /^scripts\/(lab\/((probe|harnessd|process|state|placement-execution-report-relay|placement-batches|placement-deadline-policy|placement-scheduler|placement-timing|placement-worker|controller-reservation|fleet-accounting|fleet-artifact-relay|fleet-busy-reroute|fleet-gate-dispatch|fleet-job-runner|fleet-native-contract|fleet-policy|fleet-prepush-orchestrator|fleet-publication-admission|worker-preparation)\.js|placement-subreaper\.py)|checks\/wait-for-load-headroom\.js|solve\/landing-lock\.js|model-tlc-constants\.js)$/u},
  // The scheduler that launches the proof and hands it its environment.
  {id: 'gate-scheduler', pattern: /^scripts\/(run-project-hardening-acceptance|checks\/acceptance-(?:command-deadline|proof-manifest-(?:runner|constants)))\.js$/u},
  {id: 'push-gate', pattern: /^\.githooks\//u,
    exempt: Object.freeze({
      '.githooks/pre-commit':
        'named only by solve land, scripts/solve/commands.js, and the epic budget, scripts/checks/apparatus-release-consolidation-budget.js; run by git at commit, never at push',
    })},
  {id: 'test-config', pattern: /^\.taprc$/u},
]);

// Source path -> subsystem. Ordered for reading; ALL rules are evaluated and
// more than one match is a hard error, exactly as in the test taxonomy, so
// rule order can never quietly decide what CI runs.
export const SOURCE_SUBSYSTEM_RULES = Object.freeze([
  {id: 'source-rebalancer', pattern: /^src\/rebalancer\//, subsystem: 'placement-rebalance'},
  {id: 'source-bootstrap', pattern: /^src\/(bootstrap|node|entrypoint)\/(?!.*pgwire)/, subsystem: 'bootstrap-membership'},
  {id: 'source-control-plane', pattern: /^src\/(control-plane|config|policy)\//, subsystem: 'control-plane'},
  {id: 'source-query', pattern: /^src\/(query|sql|live-query|index-management)\//, subsystem: 'query-sql'},
  {id: 'source-partition', pattern: /^src\/(partition|storage|cache)\//, subsystem: 'storage-partition'},
  {id: 'source-raft', pattern: /^src\/raft\//, subsystem: 'storage-raft'},
  {id: 'source-runtime', pattern: /^src\/(runtime|service|services|function|worker|threading)\/(?!.*pgwire)/, subsystem: 'services-runtime'},
  {id: 'source-pgwire', pattern: /^src\/.*pgwire/, subsystem: 'pgwire-compat'},
  {id: 'source-wasm', pattern: /^(src\/wasm[a-z-]*|wit)\//, subsystem: 'wasm-toolchain'},
  {id: 'source-cli', pattern: /^src\/cli\//, subsystem: 'cli-tooling'},
  {id: 'source-admin', pattern: /^src\/(admin|diagnostics|debug|debug-runtime|logging)\//, subsystem: 'admin-diagnostics'},
  {id: 'source-transport', pattern: /^src\/(transport|message-group|address)\//, subsystem: 'transport-messaging'},
  {id: 'source-cdc', pattern: /^src\/(cdc|migration|metadata)\//, subsystem: 'cdc-metadata'},
  {id: 'source-transactions', pattern: /^src\/(transaction|workflow)\//, subsystem: 'transactions'},
  {id: 'source-topology', pattern: /^src\/(topology|convergence)\//, subsystem: 'convergence-topology'},
  {id: 'source-primitives', pattern: /^src\/(utils|constants|time|random|hlc|diagnostics-primitives)\//, subsystem: 'runtime-primitives'},
  {id: 'source-distributed-harness', pattern: /^test\/distributed\//, subsystem: 'distributed-harness'},
  // Executable cloud-benchmark provisioning and campaign scripts live under
  // docs/benchmarks/cloud/; directory names alone never make scripts inert.
  {id: 'source-cloud-benchmark-tools', pattern: /^docs\/benchmarks\/cloud\/.*\.(?:m?js|cjs|sh)$/, subsystem: 'distributed-harness'},
  {id: 'source-solver-tooling', pattern: /^scripts\/solve/, subsystem: 'solver-tooling'},
  // Repository tooling. `scripts/solve*` is carved out above, so the two can
  // never both match; everything else under scripts/ is test infrastructure.
  {id: 'source-scripts', pattern: /^scripts\/(?!solve)/, subsystem: 'test-infrastructure'},
  // Generated selection state. A change here alters what CI runs, so it must
  // prove the machinery that reads it rather than being treated as inert.
  {id: 'source-shard-manifests', pattern: /^test\/(shards|manifests)\//, subsystem: 'test-infrastructure'},
  {id: 'source-workflows', pattern: /^\.github\//, subsystem: 'test-infrastructure'},
  // The package manifest and lockfile are the packaging surface. A dependency
  // change is broader than any single subsystem; see the four-command table in
  // test/guidelines/harness.md for when that escalates to
  // check:release.
  {id: 'source-package', pattern: /^package(-lock)?\.json$/, subsystem: 'release-packaging'},
  // Non-test files under test/: harness code, helpers and fixtures. Test FILES
  // route through the sealed classification manifest instead, so these rules
  // only ever see support code.
  {id: 'source-test-solve', pattern: /^test\/solve\//, subsystem: 'solver-tooling'},
  {id: 'source-test-support', pattern: /^test\/(scripts|fixtures|test-helpers|helpers)\//, subsystem: 'test-infrastructure'},
  {id: 'source-test-area', pattern: /^test\/(?!distributed\/|solve\/|scripts\/|fixtures\/|test-helpers\/|helpers\/|shards\/|manifests\/)[a-z-]+\//, subsystem: 'test-infrastructure'},
  {id: 'source-entrypoint-root', pattern: /^src\/(boot\/|embedded-lagrange|entrypoint-|index\.js|sea-entry\.js|lagrange-runtime-)/, subsystem: 'bootstrap-membership'},
  // The published API surface and the single-executable packaging path.
  {id: 'source-public-api', pattern: /^src\/(public-api\.js|sea\/)/, subsystem: 'release-packaging'},
  {id: 'source-authoring', pattern: /^src\/(authoring|invariants)\//, subsystem: 'architecture-governance'},
  // Repository configuration. Packaging-visible ignore files ship consequences
  // to consumers; hook and tooling config only affects the development loop.
  {id: 'source-package-ignores', pattern: /^\.(npmignore|dockerignore)$/, subsystem: 'release-packaging'},
  // Build, packaging and toolchain configuration at the repository root.
  {id: 'source-build-config', pattern: /^(Dockerfile|sea-config[a-z-]*\.json)$/, subsystem: 'release-packaging'},
  {id: 'source-toolchain-config', pattern: /^(eslint\.config\.js|knip\.json|dependency-cruiser\.config\.cjs|dependency-policy\.json|stryker\.config\.json)$/, subsystem: 'test-infrastructure'},
  {id: 'source-repo-config', pattern: /^\.(githooks\/|taprc|gitignore|gitattributes|env\.example|nvmrc|editorconfig)/, subsystem: 'test-infrastructure'},
  {id: 'source-src-support', pattern: /^src\/test-helpers\//, subsystem: 'test-infrastructure'},
  // Deployment and example surfaces ship to users, so they belong to packaging
  // and to the end-to-end examples rather than to any runtime subsystem.
  {id: 'source-charts', pattern: /^charts\//, subsystem: 'release-packaging'},
  {id: 'source-examples', pattern: /^examples\//, subsystem: 'examples-e2e'},
  {id: 'source-models', pattern: /^models\//, subsystem: 'architecture-governance'},
  // Executable architecture models (Alloy, statecharts, decision tables, owner
  // traces) and the invariant registry they answer for: a model edit must run the
  // checkers, so they are a governed source, not inert prose.
  {id: 'source-architecture-models', pattern: /^architecture\/(models\/|contracts\/invariants\.json$)/, subsystem: 'architecture-governance'},
]);

// Paths that cannot affect behaviour, so they neither widen nor refuse. Kept
// deliberately short: anything not provably inert must reach the taxonomy.
// Executable suffixes under docs/, data/ and architecture/ are never erased.
export const INERT_PATH_RULES = Object.freeze([
  /^\.vscode\//,
  /^LICENSE$/,
  /^docs\/(?!.*\.(?:m?js|cjs|sh|py|bash|ts)$)/,
  /^solve\//,
  // Committed evidence written by the release workflow
  // (data/releases/<tag>.json): read by quest probes and budget scripts,
  // never by the behaviour under test.
  /^data\/(?!.*\.(?:m?js|cjs|sh|py|bash|ts)$)/,
  /^architecture\/(?!models\/|contracts\/invariants\.json$|.*\.(?:m?js|cjs|sh|py|bash|ts)$)/,
  /\.md$/,
]);

const regExpTest = Function.call.bind(RegExp.prototype.test);
const objectHasOwn = Object.hasOwn;

export function broadCrossSubsystemUtilityRule(changedPath) {
  for (let index = 0; index < BROAD_CROSS_SUBSYSTEM_UTILITY_RULES.length; index += 1) {
    const rule = BROAD_CROSS_SUBSYSTEM_UTILITY_RULES[index];
    if (regExpTest(rule.pattern, changedPath)) return rule;
  }
  return null;
}

export function proofMachineryRuleNames(rule, changedPath) {
  return regExpTest(rule.pattern, changedPath) &&
    !(rule.exempt !== undefined && objectHasOwn(rule.exempt, changedPath));
}

/**
 * The proof-machinery paths among the changed paths, one line per hit
 * (`changed <rule>: <path>`). Kept in this zero-external-dependency leaf so
 * bare-CI proof checks (`release.yml`, `full-gate.yml`, `full-corpus-canary.yml`)
 * never pull in parser packages before `npm ci`.
 * @param {string[]} changedPaths
 * @return {string[]}
 */
export function proofMachineryChanges(changedPaths) {
  const hits = [];
  for (const rule of PROOF_MACHINERY_RULES) {
    for (const changedPath of changedPaths) {
      if (proofMachineryRuleNames(rule, changedPath)) hits.push(`changed ${rule.id}: ${changedPath}`);
    }
  }
  return hits;
}
