// Machine-agnostic hybrid efficiency-core (E-core) detection and taskset
// wrapping for thermally supervised controller overflow execution.

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_SYS_ROOT = '/sys';
const DEFAULT_MAX_ECORES = 4;
const DEFAULT_TASKSET_PATH = '/usr/bin/taskset';
const TASKSET_CPU_FLAG = '-c';
const UTF8 = 'utf8';
const DECIMAL_RADIX = 10;
const COMMA = ',';
const DASH = '-';
const CPU_DIR_PATTERN = /^cpu(\d+)$/u;
const NON_NEGATIVE_INT = /^\d+$/u;
const HYBRID_FREQ_RATIO_MAX = 0.9;
const ATOM_PATHS = Object.freeze([
  'devices/cpu_atom/cpus',
  'bus/event_source/devices/cpu_atom/cpus',
]);
const CORE_PATHS = Object.freeze([
  'devices/cpu_core/cpus',
  'bus/event_source/devices/cpu_core/cpus',
]);
const ONLINE_PATH = 'devices/system/cpu/online';
const CPU_ROOT_REL = 'devices/system/cpu';
const CAPACITY_REL = 'cpu_capacity';
const MAX_FREQ_REL = 'cpufreq/cpuinfo_max_freq';
const AFFINITY_SOURCE = Object.freeze({
  CPU_ATOM: 'cpu_atom',
  CPU_CAPACITY: 'cpu_capacity',
  CPUINFO_MAX_FREQ: 'cpuinfo_max_freq',
  NONE: 'none',
});

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, UTF8).trim();
  } catch {
    return null;
  }
}

function readPositiveInt(filePath) {
  const text = readTrimmed(filePath);
  if (!text || !NON_NEGATIVE_INT.test(text)) return null;
  const parsed = Number.parseInt(text, DECIMAL_RADIX);
  return parsed > 0 ? parsed : null;
}

/**
 * Parse a Linux sysfs CPU list specification such as `0-3,8,12-15`.
 * @param {string|null|undefined} spec
 * @return {number[]}
 */
export function parseCpuList(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') return [];
  const cpus = new Set();
  for (const rawPart of spec.trim().split(COMMA)) {
    const part = rawPart.trim();
    if (!part) continue;
    const bounds = part.split(DASH);
    if (bounds.length === 1 && NON_NEGATIVE_INT.test(bounds[0])) {
      cpus.add(Number.parseInt(bounds[0], DECIMAL_RADIX));
    } else if (bounds.length === 2 &&
        NON_NEGATIVE_INT.test(bounds[0]) && NON_NEGATIVE_INT.test(bounds[1])) {
      const start = Number.parseInt(bounds[0], DECIMAL_RADIX);
      const end = Number.parseInt(bounds[1], DECIMAL_RADIX);
      for (let cpu = start; cpu <= end; cpu += 1) cpus.add(cpu);
    }
  }
  return [...cpus].sort((left, right) => left - right);
}

function formatCpuList(cpus) {
  if (cpus.length === 0) return null;
  const ranges = [];
  let start = cpus[0];
  let prev = cpus[0];
  for (let index = 1; index < cpus.length; index += 1) {
    const current = cpus[index];
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    ranges.push(start === prev ? `${start}` : `${start}${DASH}${prev}`);
    start = current;
    prev = current;
  }
  ranges.push(start === prev ? `${start}` : `${start}${DASH}${prev}`);
  return ranges.join(COMMA);
}

function onlineCpus(sysRoot) {
  const online = parseCpuList(readTrimmed(path.join(sysRoot, ONLINE_PATH)));
  if (online.length > 0) return online;
  try {
    return fs.readdirSync(path.join(sysRoot, CPU_ROOT_REL))
      .map((name) => CPU_DIR_PATTERN.exec(name))
      .filter(Boolean)
      .map((match) => Number.parseInt(match[1], DECIMAL_RADIX))
      .sort((left, right) => left - right);
  } catch {
    return [];
  }
}

function readFirstCpuList(sysRoot, relPaths) {
  for (const rel of relPaths) {
    const parsed = parseCpuList(readTrimmed(path.join(sysRoot, rel)));
    if (parsed.length > 0) return parsed;
  }
  return [];
}

function detectByAtomMask(sysRoot, onlineSet) {
  const atom = readFirstCpuList(sysRoot, ATOM_PATHS).filter((cpu) => onlineSet.has(cpu));
  if (atom.length === 0) return null;
  const coreSet = new Set(readFirstCpuList(sysRoot, CORE_PATHS));
  const disjoint = coreSet.size === 0 ? atom : atom.filter((cpu) => !coreSet.has(cpu));
  return disjoint.length > 0 ? {source: AFFINITY_SOURCE.CPU_ATOM, cpus: disjoint} : null;
}

function detectByLowestMetric(sysRoot, cpus, relMetric, source, requireFreqGap) {
  const metrics = [];
  for (const cpu of cpus) {
    const value = readPositiveInt(path.join(sysRoot, CPU_ROOT_REL, `cpu${cpu}`, relMetric));
    if (value === null) return null;
    metrics.push({cpu, value});
  }
  if (metrics.length < 2) return null;
  const values = metrics.map((entry) => entry.value);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  if (minVal === maxVal) return null;
  if (requireFreqGap && (minVal / maxVal) > HYBRID_FREQ_RATIO_MAX) return null;
  const selected = metrics.filter((entry) => entry.value === minVal).map((entry) => entry.cpu);
  return selected.length > 0 && selected.length < cpus.length ? {source, cpus: selected} : null;
}

/**
 * Detect hybrid efficiency cores on Linux (`cpu_atom`, `cpu_capacity`, or
 * `cpuinfo_max_freq` tiering), capped to `maxCores` for low-wattage thermal
 * headroom. Non-hybrid and non-Linux hosts safely return `{hybrid: false, cpuList: null}`.
 * @param {{sysRoot?: string, maxCores?: number}} [options]
 * @return {{hybrid: boolean, cpuList: string|null, cpus: number[], source: string}}
 */
export function detectEfficiencyCores({
  sysRoot = DEFAULT_SYS_ROOT,
  maxCores = DEFAULT_MAX_ECORES,
} = {}) {
  const online = onlineCpus(sysRoot);
  if (online.length < 2) {
    return {hybrid: false, cpuList: null, cpus: [], source: AFFINITY_SOURCE.NONE};
  }
  const onlineSet = new Set(online);
  const found = detectByAtomMask(sysRoot, onlineSet) ??
    detectByLowestMetric(sysRoot, online, CAPACITY_REL, AFFINITY_SOURCE.CPU_CAPACITY, false) ??
    detectByLowestMetric(sysRoot, online, MAX_FREQ_REL, AFFINITY_SOURCE.CPUINFO_MAX_FREQ, true);
  if (!found) {
    return {hybrid: false, cpuList: null, cpus: [], source: AFFINITY_SOURCE.NONE};
  }
  const capped = maxCores > 0 ? found.cpus.slice(0, maxCores) : found.cpus;
  return {
    hybrid: true,
    cpuList: formatCpuList(capped),
    cpus: capped,
    source: found.source,
  };
}

/**
 * Wrap a command invocation with `taskset -c <cpuList>` when hybrid E-cores
 * were detected and `taskset` is present on the host.
 * @param {string} executable
 * @param {string[]} argv
 * @param {{cpuList?: string|null}|null|undefined} affinity
 * @param {{tasksetPath?: string, existsSync?: Function}} [options]
 * @return {{executable: string, argv: string[], pinned: boolean}}
 */
export function wrapWithCpuAffinity(executable, argv, affinity, {
  tasksetPath = DEFAULT_TASKSET_PATH,
  existsSync = fs.existsSync,
} = {}) {
  const cpuList = affinity?.cpuList;
  if (!cpuList || !existsSync(tasksetPath)) {
    return {executable, argv, pinned: false};
  }
  return {
    executable: tasksetPath,
    argv: [TASKSET_CPU_FLAG, cpuList, executable, ...argv],
    pinned: true,
  };
}

/**
 * Build the executable, argv, and env for a controller-local child process,
 * optionally pinning to verified efficiency cores and enforcing a lane cap.
 * @param {Object} input
 * @return {{executable: string, argv: string[], env: Object}}
 */
export function buildControllerChildLaunch({
  executable, argv, baseEnv, laneJobsCapEnv, laneJobsCap = null,
  pinEfficiencyCores = false, withThermalCap,
}) {
  const launch = pinEfficiencyCores ?
    wrapWithCpuAffinity(executable, argv, detectEfficiencyCores()) :
    {executable, argv};
  const env = Number.isInteger(laneJobsCap) && laneJobsCap > 0 ?
    {...baseEnv, [laneJobsCapEnv]: String(laneJobsCap)} :
    withThermalCap(baseEnv);
  return {executable: launch.executable, argv: launch.argv, env};
}
