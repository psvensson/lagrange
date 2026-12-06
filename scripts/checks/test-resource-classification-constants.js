// Canonical literal owners for the resource classification surface.
// Domain scalars live here per system-guidelines.md §4; consumers import,
// never re-declare.
//
// Resource class is ORTHOGONAL to primary class: a test is independently
// "what kind of test it is" (unit/integration/bootstrap/...) and "what it
// costs to run" (ordinary/cpu-heavy/external-toolchain/exclusive). A wasm
// integration test is primary=integration AND resource=external-toolchain;
// neither dimension implies the other.

export const RESOURCE_CLASS_SCHEMA_VERSION = 1;

export const RESOURCE_CLASS_ORDINARY = 'ordinary';
export const RESOURCE_CLASS_CPU_HEAVY = 'cpu-heavy';
export const RESOURCE_CLASS_EXTERNAL_TOOLCHAIN = 'external-toolchain';
export const RESOURCE_CLASS_EXCLUSIVE = 'exclusive';

export const RESOURCE_CLASSES = Object.freeze([
  RESOURCE_CLASS_ORDINARY,
  RESOURCE_CLASS_CPU_HEAVY,
  RESOURCE_CLASS_EXTERNAL_TOOLCHAIN,
  RESOURCE_CLASS_EXCLUSIVE,
]);

// Concurrency each class may safely run at on the 2-vCPU hosted runner.
// external-toolchain is 1 because a single such test can itself consume
// ~3.7 cores (measured 2026-08-17: service-init-wasm-scaffold real 17.5s vs
// user 64s), so a nominal job count understates true CPU demand.
export const RESOURCE_CLASS_JOBS = Object.freeze({
  [RESOURCE_CLASS_ORDINARY]: 4,
  [RESOURCE_CLASS_CPU_HEAVY]: 2,
  [RESOURCE_CLASS_EXTERNAL_TOOLCHAIN]: 1,
  [RESOURCE_CLASS_EXCLUSIVE]: 1,
});

// A host's own ceiling on any lane's workers, handed to the classified runner
// in this one env: a placed lab run sets it to the remote host's processor
// count less one, discovered there at run time. A lane is lowered to it,
// never raised.
export const LANE_JOBS_CAP_ENV = 'LAGRANGE_LANE_JOBS_CAP';

export const RESOURCE_CLASS_MANIFEST_ID = 'test-resource-classification';
export const RESOURCE_CLASS_MANIFEST_PATH = 'test/shards/resource-classes.json';

// One curated shard per non-default class; everything absent is ordinary.
export const RESOURCE_CLASS_SHARD_PATHS = Object.freeze({
  [RESOURCE_CLASS_CPU_HEAVY]: 'test/shards/resource-cpu-heavy.txt',
  [RESOURCE_CLASS_EXTERNAL_TOOLCHAIN]:
    'test/shards/resource-external-toolchain.txt',
  [RESOURCE_CLASS_EXCLUSIVE]: 'test/shards/resource-exclusive.txt',
});

export const RESOURCE_CLASS_SEPARATOR = ':';
export const RESOURCE_DIGEST_ALGORITHM_LABEL = 'fnv1a32';
export const RESOURCE_DIGEST_HEX_WIDTH = 8;
export const RESOURCE_FNV1A32_OFFSET_BASIS = 0x811c9dc5;
export const RESOURCE_FNV1A32_PRIME = 0x01000193;

export const RESOURCE_MANIFEST_NOT_OBJECT_PROBLEM =
  'resource manifest is not an object';
export const RESOURCE_CLASSES_NOT_OBJECT_PROBLEM =
  'resource manifest.classes is not an object';
export const RESOURCE_UNKNOWN_CLASS_PROBLEM = 'unknown resource class';
export const RESOURCE_UNKNOWN_PATH_PROBLEM =
  'curated shard names a path that is not in the live test census';
export const RESOURCE_DUPLICATE_PATH_PROBLEM =
  'path claimed by more than one curated resource shard';
export const RESOURCE_MISSING_PATH_PROBLEM =
  'live test census file missing from the resource manifest';
export const RESOURCE_EXTRA_PATH_PROBLEM =
  'resource manifest names a file absent from the live test census';

// What a test needs of the machine that runs it, beyond its resource class:
// derived from the source of the selected files at run time (the classified
// runner's prerequisite step), never read from a generated copy, and honoured
// by placement (a file goes only to a host whose probe answer satisfies it).
export const REQUIRES_USERNS = 'userns';
export const REQUIRES_DOCKER = 'docker';
export const REQUIRES_DATASET_MOVIELENS = 'dataset:movielens-100k';
export const REQUIRES_EXEC_PREFIX = 'exec:';

// A dataset is git-ignored, pinned by digest and provisioned by its own
// fetcher, which refuses any other bytes. `mark` is the path segment a source
// names the dataset by; a read of a path built from it needs the dataset.
export const REQUIRED_DATASETS = Object.freeze({
  [REQUIRES_DATASET_MOVIELENS]: Object.freeze({
    file: 'data/examples/movielens-100k/u.data',
    sha256: '06416e597f82b7342361e41163890c81036900f418ad91315590814211dca490',
    mark: 'movielens-100k',
    // Where a probe answer holds this dataset's digest (the lab capability record).
    probeKey: 'movielensSha256',
    fetchScript: 'examples/service-data-affinity/download-movielens.js',
  }),
});

export const MOVIELENS_DATASET = REQUIRED_DATASETS[REQUIRES_DATASET_MOVIELENS];

// The executables a test may need, which the lab probe answers for
// (scripts/lab/probe.js CAPABILITY_TOOLS).
export const REQUIRED_EXECUTABLES = Object.freeze([
  'helm', 'wasm-tools', 'psql', 'java', 'rg', 'jq',
]);

// The one table of programs whose spawn is a need: the basename a spawn
// names, and the requirement it is.
export const REQUIREMENT_PROGRAMS = Object.freeze(Object.fromEntries([
  ['unshare', REQUIRES_USERNS],
  ['docker', REQUIRES_DOCKER],
  ...Array.from(REQUIRED_EXECUTABLES, (name) => [name, `${REQUIRES_EXEC_PREFIX}${name}`]),
]));

// Where the derivation follows a test's relative imports: test helpers,
// scripts and examples a test imports, and product modules (measured
// 2026-12-05: src/ adds no need today; it is followed so that one that starts
// spawning a program is seen). Bare package specifiers are not followed.
export const REQUIREMENT_SOURCE_ROOTS = Object.freeze(['test/', 'scripts/', 'examples/', 'src/']);
export const REQUIREMENT_SOURCE_SUFFIXES = Object.freeze(['.js', '.mjs', '.cjs']);
export const REQUIREMENT_SHELL_PROGRAMS = Object.freeze(['sh', 'bash']);
export const REQUIREMENT_SHELL_SCRIPT_SUFFIX = '.sh';
// The name a module's default export is known by, in the derivation's import graph.
export const REQUIREMENT_DEFAULT_EXPORT = 'default';
// The modules that observe a capability (the prerequisite step and the lab
// probe): they ask whether it is there and answer its absence, so a spawn or
// read in them is an observation, not a need.
export const REQUIREMENT_OBSERVER_MODULES = Object.freeze([
  'scripts/checks/test-resource-classification-prerequisites.js',
  'scripts/lab/probe.js',
]);
// A child-process call; the first argument names the program. A shell form
// names it as the first word of its command line. A member `.exec(` is a
// regular expression's, never a spawn.
export const REQUIREMENT_SPAWN_CALL_PATTERN =
  /(\.?)\b(spawn|spawnSync|execFile|execFileSync|execFileAsync|execAsync|exec|execSync)\s*\(\s*/gu;
export const REQUIREMENT_SHELL_SPAWNS = Object.freeze(['exec', 'execSync', 'execAsync']);
export const REQUIREMENT_MEMBER_EXEC = 'exec';
// A file-system read or existence check; its first argument names the path.
export const REQUIREMENT_READ_CALL_PATTERN =
  /\b(?:readFile|readFileSync|createReadStream|existsSync|stat|statSync|lstat|lstatSync|access|accessSync|open|openSync)\s*\(/gu;

// The runner's typed refusal of a selection whose prerequisite is missing: the
// stream line's name, and the status it answers (distinct from a thermal
// refusal, 75, and from any test status).
export const PREREQUISITE_REFUSAL = 'prerequisite-missing';
export const PREREQUISITE_REFUSAL_EXIT = 78;
// Prerequisites of the machine or checkout as a whole, not of a host probe:
// the node version the package requires, unreadable package or source files,
// unresolvable relative imports, and lexically unparseable source files.
export const NODE_CAPABILITY_PREFIX = 'node>=';
export const UNREADABLE_REQUIREMENT_PREFIX = 'readable:';
export const UNRESOLVABLE_REQUIREMENT_PREFIX = 'unresolvable:';
export const UNPARSEABLE_REQUIREMENT_PREFIX = 'unparseable:';
export const RESOURCE_REQUIREMENT_SEPARATOR = '+';
