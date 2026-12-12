/**
 * Per-host fleet execution policy and empirical timing profile helpers.
 *
 * Policies live on each registered node in the existing lab inventory
 * (`state.nodes[name].policy`) and are honored identically by placement
 * planning, remote worker launch scripts, and thermal supervision.
 */

const CPU_CEILING_C = 80;
const MIN_THERMAL_HOLD_C = 50;
const MAX_THERMAL_HOLD_C = CPU_CEILING_C - 5;
const MIN_THERMAL_RESUME_C = 40;
const DEFAULT_THERMAL_RESUME_C = 68;
const DEFAULT_HYSTERESIS_GAP_C = 5;
const MIN_HYSTERESIS_GAP_C = 3;
const MIN_LANE_JOBS = 1;
const MAX_LANE_JOBS = 64;
const MIN_CPU_QUOTA_PERCENT = 10;
const MAX_CPU_QUOTA_PERCENT = 100;
const MIN_COOLDOWN_MS = 10;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
const MAX_TRACKED_FILE_DURATIONS = 4000;
const SPEED_EMA_ALPHA = 0.35;
const SPEED_ROUND_SCALE = 1000;
const MIN_OBSERVED_SPEED = 0.25;
const MAX_OBSERVED_SPEED = 20;
const DECIMAL_RADIX = 10;
const STRICT_INT_PATTERN = /^\d+$/u;
const CPU_AFFINITY_PATTERN = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/u;

const POLICY_FIELD = Object.freeze({
  MAX_LANE_JOBS: 'maxLaneJobs',
  CPU_QUOTA_PERCENT: 'cpuQuotaPercent',
  CPU_AFFINITY: 'cpuAffinity',
  THERMAL_HOLD_C: 'thermalHoldC',
  THERMAL_RESUME_C: 'thermalResumeC',
  COOLDOWN_MS: 'cooldownMs',
  ALLOW_UNMEASURED_THERMAL: 'allowUnmeasuredThermal',
});

const POLICY_FLAG_MAP = Object.freeze([
  Object.freeze(['max-lane-jobs', POLICY_FIELD.MAX_LANE_JOBS]),
  Object.freeze(['cpu-quota', POLICY_FIELD.CPU_QUOTA_PERCENT]),
  Object.freeze(['cpu-affinity', POLICY_FIELD.CPU_AFFINITY]),
  Object.freeze(['thermal-hold-c', POLICY_FIELD.THERMAL_HOLD_C]),
  Object.freeze(['thermal-resume-c', POLICY_FIELD.THERMAL_RESUME_C]),
  Object.freeze(['cooldown-ms', POLICY_FIELD.COOLDOWN_MS]),
  Object.freeze(['allow-unmeasured-thermal', POLICY_FIELD.ALLOW_UNMEASURED_THERMAL]),
]);

const BOOL_TEXT = Object.freeze({
  TRUE: 'true',
  ONE: '1',
  FALSE: 'false',
  ZERO: '0',
});

const UNSET_TOKENS = Object.freeze({NONE: 'none', UNSET: 'unset'});

const SHELL_LINE = Object.freeze({
  INIT_PREFIX: 'pace_prefix=""',
  TASKSET_CHECK: 'if command -v taskset >/dev/null 2>&1; then ',
  SYSTEMD_CHECK: 'if command -v systemd-run >/dev/null 2>&1 && ' +
    'systemd-run --user --scope -p CPUQuota=',
  SYSTEMD_TRUE_THEN: '% /usr/bin/true >/dev/null 2>&1; then ' +
    'pace_prefix="$pace_prefix systemd-run --user --scope --quiet -p CPUQuota=',
  SYSTEMD_END: '%"; fi',
});

const HOST_POLICY_ENV = Object.freeze({
  MAX_LANE_JOBS: 'LAGRANGE_HOST_MAX_LANE_JOBS',
  CPU_QUOTA_PERCENT: 'LAGRANGE_HOST_CPU_QUOTA_PERCENT',
  CPU_AFFINITY: 'LAGRANGE_HOST_CPU_AFFINITY',
  THERMAL_HOLD_C: 'LAGRANGE_HOST_THERMAL_HOLD_C',
  THERMAL_RESUME_C: 'LAGRANGE_HOST_THERMAL_RESUME_C',
  ALLOW_UNMEASURED_THERMAL: 'LAGRANGE_HOST_ALLOW_UNMEASURED_THERMAL',
});

function parseBoundedInt(raw, name, min, max) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid host policy ${name}: expected integer in [${min}, ${max}], got ${raw}`);
  }
  return num;
}

function parseAffinity(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = String(raw).trim();
  if (!CPU_AFFINITY_PATTERN.test(text)) {
    throw new Error(
      `Invalid host policy ${POLICY_FIELD.CPU_AFFINITY}: expected CPU list, got ${raw}`,
    );
  }
  return text;
}

function parseOptionalBoolean(raw, name) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'boolean') return raw;
  if (raw === BOOL_TEXT.TRUE || raw === BOOL_TEXT.ONE) return true;
  if (raw === BOOL_TEXT.FALSE || raw === BOOL_TEXT.ZERO) return false;
  throw new Error(`Invalid host policy ${name}: expected boolean, got ${raw}`);
}

/**
 * Validate and normalize a per-host execution policy record.
 * Unknown or invalid values fail fast rather than silently defaulting.
 * @param {Object|null|undefined} raw
 * @return {Object}
 */
export function normalizeHostPolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const policy = {};
  const maxLaneJobs = parseBoundedInt(
    raw.maxLaneJobs, POLICY_FIELD.MAX_LANE_JOBS, MIN_LANE_JOBS, MAX_LANE_JOBS,
  );
  if (maxLaneJobs !== undefined) policy.maxLaneJobs = maxLaneJobs;
  const cpuQuotaPercent = parseBoundedInt(
    raw.cpuQuotaPercent, POLICY_FIELD.CPU_QUOTA_PERCENT,
    MIN_CPU_QUOTA_PERCENT, MAX_CPU_QUOTA_PERCENT,
  );
  if (cpuQuotaPercent !== undefined) policy.cpuQuotaPercent = cpuQuotaPercent;
  const cpuAffinity = parseAffinity(raw.cpuAffinity);
  if (cpuAffinity !== undefined) policy.cpuAffinity = cpuAffinity;
  const thermalHoldC = parseBoundedInt(
    raw.thermalHoldC, POLICY_FIELD.THERMAL_HOLD_C, MIN_THERMAL_HOLD_C, MAX_THERMAL_HOLD_C,
  );
  if (thermalHoldC !== undefined) policy.thermalHoldC = thermalHoldC;
  const effectiveHoldC = thermalHoldC ?? MAX_THERMAL_HOLD_C;
  const thermalResumeC = parseBoundedInt(
    raw.thermalResumeC, POLICY_FIELD.THERMAL_RESUME_C, MIN_THERMAL_RESUME_C,
    effectiveHoldC - MIN_HYSTERESIS_GAP_C,
  );
  if (thermalResumeC !== undefined) policy.thermalResumeC = thermalResumeC;
  const cooldownMs = parseBoundedInt(
    raw.cooldownMs, POLICY_FIELD.COOLDOWN_MS, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS,
  );
  if (cooldownMs !== undefined) policy.cooldownMs = cooldownMs;
  const allowUnmeasuredThermal = parseOptionalBoolean(
    raw.allowUnmeasuredThermal, POLICY_FIELD.ALLOW_UNMEASURED_THERMAL,
  );
  if (allowUnmeasuredThermal !== undefined) {
    policy.allowUnmeasuredThermal = allowUnmeasuredThermal;
  }
  return policy;
}

/**
 * Merge CLI policy flag updates into an existing node policy record.
 * @param {Object|undefined} existing
 * @param {Object} flags
 * @return {Object}
 */
export function mergeHostPolicyFlags(existing, flags) {
  if (flags.clear === true) return {};
  const next = {...(existing || {})};
  for (const [flag, key] of POLICY_FLAG_MAP) {
    if (flags[flag] === undefined) continue;
    if (flags[flag] === UNSET_TOKENS.NONE || flags[flag] === UNSET_TOKENS.UNSET) delete next[key];
    else next[key] = flags[flag];
  }
  return normalizeHostPolicy(next);
}

/**
 * Compute effective relative speed factor for a host, preferring empirical
 * observed execution-time ratio when available over the raw synthetic CPU sample.
 * @param {number} sampledSpeed
 * @param {Object|undefined} timing
 * @return {number}
 */
export function effectiveHostSpeed(sampledSpeed, timing) {
  const base = Number.isFinite(sampledSpeed) && sampledSpeed > 0 ? sampledSpeed : 1;
  const observed = Number(timing?.observedSpeedFactor);
  if (Number.isFinite(observed) && observed >= MIN_OBSERVED_SPEED &&
      observed <= MAX_OBSERVED_SPEED) {
    return observed;
  }
  return base;
}

/**
 * Estimate execution milliseconds for one file on one machine, using recorded
 * per-host empirical file duration when present, otherwise scaled baseline cost.
 * @param {Object} machine
 * @param {{file: string, ms: number, jobs: number}} cost
 * @return {number}
 */
export function estimateHostFileMs(machine, cost) {
  const recorded = Number(machine?.timing?.fileDurationsMs?.[cost.file]);
  if (Number.isFinite(recorded) && recorded > 0) return recorded;
  return cost.ms * (machine?.speed || 1);
}

/**
 * Record empirical per-host file durations and update the host's observed speed
 * ratio in the lab inventory state.
 * @param {Object} state
 * @param {string} name
 * @param {string} gapsKey
 * @param {Array<{file: string, actualMs: number, expectedMs?: number}>} samples
 * @param {number} [now]
 * @return {Object}
 */
export function recordHostTimingSamples(state, name, gapsKey, samples, now = Date.now()) {
  const node = state?.nodes?.[name];
  if (!node || !Array.isArray(samples) || samples.length === 0) return state;
  const previous = node.placement?.timing?.gapsKey === gapsKey ? node.placement.timing : null;
  const fileDurationsMs = {...(previous?.fileDurationsMs || {})};
  let sumActual = 0;
  let sumExpected = 0;
  for (const sample of samples) {
    if (!sample?.file || !(sample.actualMs > 0)) continue;
    fileDurationsMs[sample.file] = Math.round(sample.actualMs);
    if (sample.expectedMs > 0) {
      sumActual += sample.actualMs;
      sumExpected += sample.expectedMs;
    }
  }
  const keys = Object.keys(fileDurationsMs);
  if (keys.length > MAX_TRACKED_FILE_DURATIONS) {
    for (const stale of keys.slice(0, keys.length - MAX_TRACKED_FILE_DURATIONS)) {
      delete fileDurationsMs[stale];
    }
  }
  let observedSpeedFactor = previous?.observedSpeedFactor ?? null;
  if (sumExpected > 0 && sumActual > 0) {
    const batchRatio = Math.max(
      MIN_OBSERVED_SPEED,
      Math.min(MAX_OBSERVED_SPEED, sumActual / sumExpected),
    );
    observedSpeedFactor = observedSpeedFactor === null ?
      Math.round(batchRatio * SPEED_ROUND_SCALE) / SPEED_ROUND_SCALE :
      Math.round((SPEED_EMA_ALPHA * batchRatio +
        (1 - SPEED_EMA_ALPHA) * observedSpeedFactor) * SPEED_ROUND_SCALE) / SPEED_ROUND_SCALE;
  }
  node.placement = {
    ...(node.placement || {}),
    gapsKey: node.placement?.gapsKey ?? gapsKey,
    avoid: node.placement?.avoid ?? [],
    timing: {
      gapsKey,
      updatedAt: now,
      observedSpeedFactor,
      fileDurationsMs,
    },
  };
  return state;
}

/**
 * Shell lines exporting per-host thermal supervision policy before metadata
 * preparation or worker launch.
 * @param {Object|undefined} policy
 * @return {string[]}
 */
export function hostThermalPolicyEnvLines(policy) {
  const normalized = normalizeHostPolicy(policy);
  const lines = [];
  if (normalized.thermalHoldC !== undefined) {
    lines.push(`export ${HOST_POLICY_ENV.THERMAL_HOLD_C}=${normalized.thermalHoldC}`);
  } else {
    lines.push(`unset ${HOST_POLICY_ENV.THERMAL_HOLD_C}`);
  }
  if (normalized.thermalResumeC !== undefined) {
    lines.push(`export ${HOST_POLICY_ENV.THERMAL_RESUME_C}=${normalized.thermalResumeC}`);
  } else {
    lines.push(`unset ${HOST_POLICY_ENV.THERMAL_RESUME_C}`);
  }
  if (normalized.allowUnmeasuredThermal === true) {
    lines.push(`export ${HOST_POLICY_ENV.ALLOW_UNMEASURED_THERMAL}=${BOOL_TEXT.ONE}`);
  } else {
    lines.push(`unset ${HOST_POLICY_ENV.ALLOW_UNMEASURED_THERMAL}`);
  }
  return lines;
}

/**
 * Shell prefix tokens enforcing optional host-level CPU affinity and cgroup
 * CPUQuota when supported on the target host.
 * @param {Object|undefined} policy
 * @return {string[]} Shell lines defining `pace_prefix`
 */
export function hostExecutionPaceLines(policy) {
  const normalized = normalizeHostPolicy(policy);
  const lines = [SHELL_LINE.INIT_PREFIX];
  if (normalized.cpuAffinity) {
    lines.push(
      `${SHELL_LINE.TASKSET_CHECK}pace_prefix="$pace_prefix taskset -c ${normalized.cpuAffinity}"; fi`,
    );
  }
  if (normalized.cpuQuotaPercent !== undefined &&
      normalized.cpuQuotaPercent < MAX_CPU_QUOTA_PERCENT) {
    lines.push(
      `${SHELL_LINE.SYSTEMD_CHECK}${normalized.cpuQuotaPercent}` +
      `${SHELL_LINE.SYSTEMD_TRUE_THEN}${normalized.cpuQuotaPercent}${SHELL_LINE.SYSTEMD_END}`,
    );
  }
  return lines;
}

export function hostPacingShellLines(policy) {
  return [...hostExecutionPaceLines(policy), ...hostThermalPolicyEnvLines(policy)];
}

function parseStrictEnvInt(raw, envName, min, max) {
  const text = String(raw).trim();
  if (!STRICT_INT_PATTERN.test(text)) {
    throw new Error(`Invalid ${envName}: expected integer in [${min}, ${max}], got ${raw}`);
  }
  const value = Number.parseInt(text, DECIMAL_RADIX);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${envName}: expected integer in [${min}, ${max}], got ${raw}`);
  }
  return value;
}

/**
 * Parse proactive per-host thermal overrides from environment variables,
 * strictly enforcing the 80C CPU ceiling and failing fast on malformed values.
 * @param {Object} [env]
 * @return {{cpuHoldC: number, cpuResumeC: number, allowUnmeasuredThermal: boolean}}
 */
export function readHostThermalPolicyFromEnv(env = process.env) {
  const holdRaw = env[HOST_POLICY_ENV.THERMAL_HOLD_C];
  const resumeRaw = env[HOST_POLICY_ENV.THERMAL_RESUME_C];
  const cpuHoldC = holdRaw !== undefined && holdRaw !== '' ?
    parseStrictEnvInt(
      holdRaw, HOST_POLICY_ENV.THERMAL_HOLD_C, MIN_THERMAL_HOLD_C, MAX_THERMAL_HOLD_C,
    ) : MAX_THERMAL_HOLD_C;
  const fallbackResume = Math.min(DEFAULT_THERMAL_RESUME_C, cpuHoldC - DEFAULT_HYSTERESIS_GAP_C);
  const cpuResumeC = resumeRaw !== undefined && resumeRaw !== '' ?
    parseStrictEnvInt(
      resumeRaw,
      HOST_POLICY_ENV.THERMAL_RESUME_C,
      MIN_THERMAL_RESUME_C,
      cpuHoldC - MIN_HYSTERESIS_GAP_C,
    ) : fallbackResume;
  const allowRaw = env[HOST_POLICY_ENV.ALLOW_UNMEASURED_THERMAL];
  if (allowRaw !== undefined && allowRaw !== '' &&
      allowRaw !== BOOL_TEXT.ONE && allowRaw !== BOOL_TEXT.ZERO) {
    throw new Error(
      `Invalid ${HOST_POLICY_ENV.ALLOW_UNMEASURED_THERMAL}: expected 0 or 1, got ${allowRaw}`,
    );
  }
  return {
    cpuHoldC,
    cpuResumeC,
    allowUnmeasuredThermal: allowRaw === BOOL_TEXT.ONE,
  };
}

export {
  CPU_CEILING_C,
  DEFAULT_COOLDOWN_MS,
  HOST_POLICY_ENV,
  MAX_THERMAL_HOLD_C,
};
