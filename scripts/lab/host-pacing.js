// Single owner for optional per-host thermal execution pacing configured on a
// lab node (`state.nodes[name].policy`) and applied identically to planning,
// import-graph preparation, and ordinary or predecessor-staged worker launches.

const DECIMAL_RADIX = 10;
const MIN_LANE_JOBS = 1;
const MAX_LANE_JOBS = 64;
const MIN_CPU_QUOTA_PERCENT = 10;
const MAX_CPU_QUOTA_PERCENT = 100;
const MIN_SPEED_MULTIPLIER = 0.25;
const MAX_SPEED_MULTIPLIER = 10;
const STRICT_INT_PATTERN = /^\d+$/u;
const CPU_AFFINITY_PATTERN = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/u;
const POLICY_FIELD = Object.freeze({
  MAX_LANE_JOBS: 'maxLaneJobs',
  CPU_QUOTA_PERCENT: 'cpuQuotaPercent',
  SPEED_MULTIPLIER: 'speedMultiplier',
});
const PACE_INIT_LINE = 'pace_prefix=""';
const TASKSET_PREFIX = 'if command -v taskset >/dev/null 2>&1; then ' +
  'pace_prefix="$pace_prefix taskset -c ';
const TASKSET_SUFFIX = '"; fi';
const SYSTEMD_PROBE_PREFIX = 'if command -v systemd-run >/dev/null 2>&1 && ' +
  'systemd-run --user --scope --quiet -p CPUQuota=';
const SYSTEMD_PROBE_INFIX = '% /usr/bin/true >/dev/null 2>&1; then ' +
  'pace_prefix="$pace_prefix systemd-run --user --scope --quiet -p CPUQuota=';
const SYSTEMD_PROBE_SUFFIX = '%"; fi';

function parseBoundedInt(raw, name, min, max) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let parsed;
  if (typeof raw === 'number') {
    parsed = raw;
  } else {
    const text = String(raw).trim();
    parsed = STRICT_INT_PATTERN.test(text) ? Number.parseInt(text, DECIMAL_RADIX) : Number.NaN;
  }
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `Invalid host policy ${name}: expected integer in [${min}, ${max}], got ${String(raw)}`,
    );
  }
  return parsed;
}

function parseAffinity(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = String(raw).trim();
  if (!CPU_AFFINITY_PATTERN.test(text)) {
    throw new Error(`Invalid host policy cpuAffinity: expected CPU list, got ${String(raw)}`);
  }
  return text;
}

function parseSpeedMultiplier(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < MIN_SPEED_MULTIPLIER ||
      parsed > MAX_SPEED_MULTIPLIER) {
    throw new Error(
      `Invalid host policy ${POLICY_FIELD.SPEED_MULTIPLIER}: ` +
      `expected number in [${MIN_SPEED_MULTIPLIER}, ${MAX_SPEED_MULTIPLIER}], got ${String(raw)}`,
    );
  }
  return parsed;
}

/**
 * Validate and normalize an optional per-host pacing policy from lab inventory.
 * Invalid values throw immediately rather than silently defaulting.
 * @param {Object|null|undefined} raw
 * @return {{maxLaneJobs?: number, cpuQuotaPercent?: number, cpuAffinity?: string,
 *   speedMultiplier?: number}}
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
  const speedMultiplier = parseSpeedMultiplier(raw.speedMultiplier);
  if (speedMultiplier !== undefined) policy.speedMultiplier = speedMultiplier;
  return policy;
}

/**
 * Scale a machine's unpaced CPU probe speed by its active thermal pacing
 * (`cpuQuotaPercent` and optional empirically calibrated `speedMultiplier`) so
 * placement, redistribution, and shard deadlines reflect real paced throughput.
 * @param {number} baseSpeed
 * @param {Object|null|undefined} policy
 * @return {number}
 */
export function effectiveHostSpeed(baseSpeed, policy) {
  const normalized = normalizeHostPolicy(policy);
  let speed = baseSpeed;
  if (normalized.cpuQuotaPercent !== undefined &&
      normalized.cpuQuotaPercent < MAX_CPU_QUOTA_PERCENT) {
    speed *= MAX_CPU_QUOTA_PERCENT / normalized.cpuQuotaPercent;
  }
  if (normalized.speedMultiplier !== undefined) {
    speed *= normalized.speedMultiplier;
  }
  return speed;
}

/**
 * Clamp a machine's computed lane worker cap with its optional policy ceiling.
 * @param {number|null} baseCap
 * @param {Object|null|undefined} policy
 * @return {number|null}
 */
export function effectiveHostLaneCap(baseCap, policy) {
  const normalized = normalizeHostPolicy(policy);
  if (normalized.maxLaneJobs === undefined) return baseCap;
  if (baseCap === null || baseCap === undefined) return normalized.maxLaneJobs;
  return Math.min(baseCap, normalized.maxLaneJobs);
}

/**
 * Shell lines initializing `pace_prefix` to apply optional host-specific CPU
 * affinity and cgroup CPUQuota (including 100%, which caps multi-thread bursts
 * on multi-core hosts to one logical core) to preparation and worker launches.
 * @param {Object|null|undefined} policy
 * @return {string[]}
 */
export function hostPaceShellLines(policy) {
  const normalized = normalizeHostPolicy(policy);
  const lines = [PACE_INIT_LINE];
  if (normalized.cpuAffinity) {
    lines.push(`${TASKSET_PREFIX}${normalized.cpuAffinity}${TASKSET_SUFFIX}`);
  }
  if (normalized.cpuQuotaPercent !== undefined) {
    lines.push(
      `${SYSTEMD_PROBE_PREFIX}${normalized.cpuQuotaPercent}` +
      `${SYSTEMD_PROBE_INFIX}${normalized.cpuQuotaPercent}${SYSTEMD_PROBE_SUFFIX}`,
    );
  }
  return lines;
}

/**
 * Shell lines clamping an exported lane-jobs cap env var to `policy.maxLaneJobs`.
 * @param {Object|null|undefined} policy
 * @param {string} laneJobsCapEnv
 * @return {string[]}
 */
export function hostPolicyLaneCapLines(policy, laneJobsCapEnv) {
  const normalized = normalizeHostPolicy(policy);
  if (normalized.maxLaneJobs === undefined) return [];
  const cap = normalized.maxLaneJobs;
  return [
    `if [ -z "\${${laneJobsCapEnv}:-}" ] || [ "$${laneJobsCapEnv}" -gt ${cap} ]; then ` +
      `export ${laneJobsCapEnv}=${cap}; fi`,
  ];
}

/**
 * Assemble pacing and policy-cap shell sections for `placementScript`.
 * @param {Object|null|undefined} hostPolicy
 * @param {string} laneJobsCapEnv
 * @return {{paced: boolean, paceLines: string[], capLines: string[]}}
 */
export function hostScriptSections(hostPolicy, laneJobsCapEnv) {
  const pacing = hostPaceShellLines(hostPolicy);
  const paced = pacing.length > 1;
  return {
    paced,
    paceLines: paced ? pacing : [],
    capLines: hostPolicyLaneCapLines(hostPolicy, laneJobsCapEnv),
  };
}
