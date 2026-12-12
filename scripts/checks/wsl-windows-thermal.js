/**
 * Native Windows thermal zone observer for WSL2 hosts.
 *
 * Linux sysfs (`/sys/class/hwmon`, `/sys/class/thermal`) is empty inside WSL2,
 * so a WSL2 worker would otherwise be blind to host CPU/chassis thermals.
 * When running under WSL2 with Windows PowerShell reachable, this module reads
 * `Win32_PerfFormattedData_Counters_ThermalZoneInformation` and reports the
 * hottest valid thermal zone in Celsius with truthful source attribution.
 *
 * Returns `null` whenever not on WSL2, when PowerShell is absent/times out,
 * or when no valid thermal zone reports a sensible temperature. Never
 * fabricates a temperature reading.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

const UTF8 = 'utf8';
const PROC_VERSION = '/proc/version';
const WSL_VERSION_PATTERN = /microsoft|wsl/iu;
const POWERSHELL_CANDIDATES = Object.freeze([
  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
]);
const POWERSHELL_QUERY =
  'Get-CimInstance -Namespace root/cimv2 ' +
  '-ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation ' +
  '| Select-Object Name,HighPrecisionTemperature,Temperature | ConvertTo-Json -Compress';
const POWERSHELL_ARGS = Object.freeze([
  '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_QUERY,
]);
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_CACHE_TTL_MS = 2500;
const KELVIN_OFFSET = 273.15;
const DECIKELVIN_SCALE = 10;
const MIN_KELVIN_TEMPERATURE = 200;
const MIN_VALID_CELSIUS = 1;
const MAX_VALID_CELSIUS = 125;
const DECIMAL_ROUND_SCALE = 100;
const STDIO_IGNORE = 'ignore';
const STDIO_PIPE = 'pipe';
const SPAWN_STDIO = Object.freeze([STDIO_IGNORE, STDIO_PIPE, STDIO_IGNORE]);
const SOURCE_PREFIX = 'wsl-windows/ThermalZoneInformation/';
const DEFAULT_ZONE_NAME = 'ThermalZone';
const MISSING_FILE_ERROR = 'ENOENT';
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringTrim = Function.call.bind(String.prototype.trim);
const jsonParse = JSON.parse.bind(JSON);

let cachedReading = {at: 0, value: null};

function isWslEnvironment({env = process.env, readFile = fs.readFileSync} = {}) {
  if (env.WSL_INTEROP || env.WSL_DISTRO_NAME) return true;
  try {
    return regExpTest(WSL_VERSION_PATTERN, String(readFile(PROC_VERSION, UTF8)));
  } catch (error) {
    if (error?.code === MISSING_FILE_ERROR) return false;
    return false;
  }
}

function findPowershellBinary({exists = fs.existsSync} = {}) {
  for (const candidate of POWERSHELL_CANDIDATES) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function toCelsius(zone) {
  if (!zone || typeof zone !== 'object') return null;
  const highPrecision = Number(zone.HighPrecisionTemperature);
  if (Number.isFinite(highPrecision) && highPrecision > MIN_KELVIN_TEMPERATURE * DECIKELVIN_SCALE) {
    const celsius = Math.round(
      ((highPrecision / DECIKELVIN_SCALE) - KELVIN_OFFSET) * DECIMAL_ROUND_SCALE,
    ) / DECIMAL_ROUND_SCALE;
    if (celsius >= MIN_VALID_CELSIUS && celsius <= MAX_VALID_CELSIUS) return celsius;
  }
  const coarse = Number(zone.Temperature);
  if (Number.isFinite(coarse) && coarse > MIN_KELVIN_TEMPERATURE) {
    const celsius = Math.round((coarse - KELVIN_OFFSET) * DECIMAL_ROUND_SCALE) /
      DECIMAL_ROUND_SCALE;
    if (celsius >= MIN_VALID_CELSIUS && celsius <= MAX_VALID_CELSIUS) return celsius;
  }
  return null;
}

/**
 * Parse JSON output from `Win32_PerfFormattedData_Counters_ThermalZoneInformation`
 * into the hottest valid Celsius reading, or null if none is valid.
 * @param {string} stdout
 * @return {{celsius: number, source: string}|null}
 */
export function parseWslWindowsThermalJson(stdout) {
  const trimmed = stringTrim(String(stdout || ''));
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = jsonParse(trimmed);
  } catch {
    return null;
  }
  const zones = Array.isArray(parsed) ? parsed : [parsed];
  let hottest = null;
  for (const zone of zones) {
    const celsius = toCelsius(zone);
    if (celsius === null) continue;
    const rawName = stringTrim(String(zone.Name || DEFAULT_ZONE_NAME)) || DEFAULT_ZONE_NAME;
    const candidate = {celsius, source: `${SOURCE_PREFIX}${rawName}`};
    if (hottest === null || candidate.celsius > hottest.celsius) hottest = candidate;
  }
  return hottest;
}

/**
 * Read the hottest Windows ACPI thermal zone from inside WSL2, with optional
 * short TTL caching so fast watchdog ticks do not spawn PowerShell excessively.
 * @param {{env?: Object, readFile?: Function, exists?: Function,
 *   spawn?: Function, now?: Function, timeoutMs?: number,
 *   cacheTtlMs?: number, useCache?: boolean}} [options]
 * @return {{celsius: number, source: string}|null}
 */
export function readWslWindowsThermal({
  env = process.env,
  readFile = fs.readFileSync,
  exists = fs.existsSync,
  spawn = spawnSync,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  useCache = true,
} = {}) {
  const defaultEnvironment = env === process.env && readFile === fs.readFileSync &&
    exists === fs.existsSync && spawn === spawnSync;
  const timestamp = now();
  if (useCache && defaultEnvironment && timestamp - cachedReading.at < cacheTtlMs &&
      cachedReading.at > 0) {
    return cachedReading.value;
  }
  if (!isWslEnvironment({env, readFile})) return null;
  const binary = findPowershellBinary({exists});
  if (!binary) return null;
  const result = spawn(binary, POWERSHELL_ARGS, {
    encoding: UTF8,
    timeout: timeoutMs,
    stdio: SPAWN_STDIO,
  });
  const parsed = result && result.status === 0 && !result.error ?
    parseWslWindowsThermalJson(result.stdout) : null;
  if (useCache && defaultEnvironment) {
    cachedReading = {at: timestamp, value: parsed};
  }
  return parsed;
}

export function resetWslWindowsThermalCache() {
  cachedReading = {at: 0, value: null};
}

export {
  POWERSHELL_ARGS as WSL_WINDOWS_THERMAL_POWERSHELL_ARGS,
  POWERSHELL_CANDIDATES as WSL_WINDOWS_THERMAL_POWERSHELL_CANDIDATES,
  isWslEnvironment,
};
