#!/usr/bin/env node

/**
 * The one thermal owner for heavy runs: reads the CPU package, the NVMe
 * Composite sensor, and the NVMe aux sensor (Sensor 2) and WAITS with
 * hysteresis until all measured dimensions are cool before resuming, so
 * back-to-back runs cannot cook a machine.
 *
 * Policy: hold while CPU package >= 75C (resume <= 68C, abort >= 85C) OR
 * NVMe Composite >= 65C (resume <= 57C, abort >= 72C) OR NVMe Sensor 2 >= 76C
 * (resume <= 71C, abort >= 82C). Polls every 30s up to 20 times, then reports
 * headroom exhausted.
 *
 * Every temperature comes from one ordered table of named sources: lm-sensors
 * (`sensors -j`) and Linux sysfs (`/sys/class/hwmon` + `/sys/class/thermal`).
 * Pass `preferSysfs: true` for zero-fork fast polling in continuous watchdogs.
 * A nonworker with no answering sensors returns typed `unmeasurable` and proceeds
 * (CI runners and WSL2 are never blocked). Skip explicitly with
 * LAGRANGE_SKIP_THERMAL_GATE=1.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {readWslWindowsThermal} from './wsl-windows-thermal.js';
import {readHostThermalPolicyFromEnv} from '../lab/fleet-host-policy.js';

// Module-load intrinsic captures (adversarial-js-intrinsics guideline).
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const mathRound = Math.round;
const numberParseInt = Number.parseInt;
const numberIsFinite = Number.isFinite;
const atomicsWait = Atomics.wait;

const SENSORS_BINARY = 'sensors';
const SENSORS_JSON_FLAG = '-j';
const THERMAL_THRESHOLDS = objectFreeze({
  CPU_HOLD_C: 75,
  CPU_RESUME_C: 68,
  CPU_ABORT_C: 85,
  NVME_COMPOSITE_HOLD_C: 65,
  NVME_COMPOSITE_RESUME_C: 57,
  NVME_COMPOSITE_ABORT_C: 72,
  NVME_AUX_HOLD_C: 76,
  NVME_AUX_RESUME_C: 71,
  NVME_AUX_ABORT_C: 82,
});
const POLL_INTERVAL_MS = 30000;
const MS_PER_SECOND = 1000;
const MAX_POLL_ATTEMPTS = 20;
const SKIP_ENV = 'LAGRANGE_SKIP_THERMAL_GATE';
const TEXT_ENCODING = 'utf8';
const SYS_ROOT = '/sys';
const SYSFS_THERMAL = 'class/thermal';
const SYSFS_ZONE_PREFIX = 'thermal_zone';
const SYSFS_ZONE_TYPE = 'type';
const SYSFS_ZONE_TEMP = 'temp';
const SYSFS_HWMON = 'class/hwmon';
const SYSFS_HWMON_NAME = 'name';
const BLOCK_DIRECTORY = 'block';
const DEVICE_LINK = 'device';
const NVME_BLOCK = /^(nvme\d+)n\d+$/u;
const INTEGER_TEMPERATURE = /^\d+$/u;
const MISSING_NATIVE = 'required native CPU or NVMe telemetry unavailable';
const INVALID_NATIVE = new Error(MISSING_NATIVE);
const SYSFS_TEMP_INPUT = /^temp(\d+)_input$/u;
const SYSFS_TEMP_LABEL = /^(temp\d+)_label$/u;
const INPUT_SUFFIX = '_input';
const SYSFS_TEMP_PREFIX = 'temp';
const SYSFS_LABEL_SUFFIX = '_label';
const SYSFS_MILLIDEGREES = 1000;
// `sensors -j` names a chip `<driver>-<bus>-<address>`; its temperature
// inputs are `temp<N>_input` under a feature named by the chip's label.
const SENSORS_DRIVER = /^[^-]+/u;
const SENSORS_TEMP_INPUT = /^temp\d+_input$/u;
const SOURCE_SEPARATOR = '/';
const DECIMAL_RADIX = 10;
const INT32_BYTES = 4;
const THERMAL_REFUSAL_EXIT = 75;
const CLI_EXHAUSTED_EXIT = 1;
const NEWLINE = '\n';

// Where a reading comes from.
const ORIGIN = objectFreeze({
  SENSORS: 'sensors', THERMAL_ZONE: 'thermal_zone', HWMON: 'hwmon',
});
// Which driver (lm-sensors chip, hwmon name or thermal zone) a source reads.
const DRIVER = objectFreeze({
  CORETEMP: 'coretemp', K10TEMP: 'k10temp', NVME: 'nvme', THERMAL_ZONE: 'thermal_zone',
});
// Whether a device without its preferred label answers with nothing or with
// the hottest of its temperature inputs.
const SELECTION_MODE = objectFreeze({EXACT: 'exact', HOTTEST: 'hottest'});
const PACKAGE_LABEL = /^Package id \d+$/u;
const AMD_PACKAGE_LABEL = /^(?:Tctl|Tdie)$/u;
// The CPU package zone on x86, and the SoC zone on ARM boards.
const CPU_ZONE_TYPE = /^(?:x86_pkg_temp|cpu-thermal)$/u;
const NVME_COMPOSITE_LABEL = /^(?:Composite|temp1)$/u;
const NVME_AUX_LABEL = /^Sensor 2$/u;

const CPU_SENSORS_CORETEMP = objectFreeze({
  origin: ORIGIN.SENSORS, driver: DRIVER.CORETEMP, label: PACKAGE_LABEL,
  mode: SELECTION_MODE.EXACT,
});
const CPU_SENSORS_K10TEMP = objectFreeze({
  origin: ORIGIN.SENSORS, driver: DRIVER.K10TEMP, label: AMD_PACKAGE_LABEL,
  mode: SELECTION_MODE.EXACT,
});
const CPU_SYSFS_ZONE = objectFreeze({
  origin: ORIGIN.THERMAL_ZONE, driver: DRIVER.THERMAL_ZONE, label: CPU_ZONE_TYPE,
  mode: SELECTION_MODE.EXACT,
});
const CPU_SYSFS_K10TEMP = objectFreeze({
  origin: ORIGIN.HWMON, driver: DRIVER.K10TEMP, label: AMD_PACKAGE_LABEL,
  mode: SELECTION_MODE.HOTTEST,
});
const CPU_SYSFS_CORETEMP = objectFreeze({
  origin: ORIGIN.HWMON, driver: DRIVER.CORETEMP, label: PACKAGE_LABEL,
  mode: SELECTION_MODE.HOTTEST,
});
const NVME_COMPOSITE_SENSORS = objectFreeze({
  origin: ORIGIN.SENSORS, driver: DRIVER.NVME, label: NVME_COMPOSITE_LABEL,
  mode: SELECTION_MODE.EXACT,
});
const NVME_COMPOSITE_HWMON = objectFreeze({
  origin: ORIGIN.HWMON, driver: DRIVER.NVME, label: NVME_COMPOSITE_LABEL,
  mode: SELECTION_MODE.EXACT,
});
const NVME_AUX_SENSORS = objectFreeze({
  origin: ORIGIN.SENSORS, driver: DRIVER.NVME, label: NVME_AUX_LABEL,
  mode: SELECTION_MODE.HOTTEST,
});
const NVME_AUX_HWMON = objectFreeze({
  origin: ORIGIN.HWMON, driver: DRIVER.NVME, label: NVME_AUX_LABEL,
  mode: SELECTION_MODE.HOTTEST,
});

const CPU_SOURCES = objectFreeze([
  CPU_SENSORS_CORETEMP, CPU_SENSORS_K10TEMP,
  CPU_SYSFS_ZONE, CPU_SYSFS_K10TEMP, CPU_SYSFS_CORETEMP,
]);
const CPU_SYSFS_FIRST_SOURCES = objectFreeze([
  CPU_SYSFS_ZONE, CPU_SYSFS_K10TEMP, CPU_SYSFS_CORETEMP,
  CPU_SENSORS_CORETEMP, CPU_SENSORS_K10TEMP,
]);
const NVME_COMPOSITE_SOURCES = objectFreeze([
  NVME_COMPOSITE_SENSORS, NVME_COMPOSITE_HWMON,
]);
const NVME_COMPOSITE_SYSFS_FIRST_SOURCES = objectFreeze([
  NVME_COMPOSITE_HWMON, NVME_COMPOSITE_SENSORS,
]);
const NVME_SOURCES = objectFreeze([NVME_AUX_SENSORS, NVME_AUX_HWMON]);
const NVME_SYSFS_FIRST_SOURCES = objectFreeze([NVME_AUX_HWMON, NVME_AUX_SENSORS]);

// What a reading is. `skipped` is never read: it stands for the one skip.
const THERMAL_STATE = objectFreeze({
  OK: 'ok', HOLD: 'hold', UNMEASURABLE: 'unmeasurable', SKIPPED: 'skipped',
});
// Whether this gate has a sensor source on a machine: the one thermal fact the
// lab probe records per host (scripts/lab/probe.js CAPABILITY_SCRIPT `thermal`)
// and the comparative lab host selection reads.
const THERMAL_SOURCE = objectFreeze({
  MEASURED: 'measured', UNMEASURABLE: THERMAL_STATE.UNMEASURABLE,
});
const HEADROOM = objectFreeze({
  OK: 'headroom-ok',
  UNMEASURABLE: 'headroom-unmeasurable',
  EXHAUSTED: 'headroom-exhausted',
  SKIPPED: 'headroom-skipped',
});
// The outcome the last reading of a wait decides: a hold still standing once
// every poll is spent is exhausted headroom.
const HEADROOM_OF_STATE = objectFreeze({
  [THERMAL_STATE.OK]: HEADROOM.OK,
  [THERMAL_STATE.UNMEASURABLE]: HEADROOM.UNMEASURABLE,
  [THERMAL_STATE.HOLD]: HEADROOM.EXHAUSTED,
  [THERMAL_STATE.SKIPPED]: HEADROOM.SKIPPED,
});
// The runner's typed refusal when the headroom is exhausted, and the one
// line that names it in any stream a placed run relays.
const THERMAL_REFUSAL = 'thermal-headroom-exhausted';
const THERMAL_REFUSAL_LINE = /^thermal: thermal-headroom-exhausted\b/u;
const REASON = objectFreeze({
  OK: 'under the hold thresholds',
  UNMEASURABLE: 'no sensors',
  SKIPPED: `${SKIP_ENV} set`,
});
const LINE = objectFreeze({
  PREFIX: 'thermal: ',
});
const UNMEASURED = 'unmeasured';
const NOT_MEASURED = objectFreeze({celsius: null, source: UNMEASURED});
const SKIPPED_READING = objectFreeze({
  state: THERMAL_STATE.SKIPPED,
  cpuCelsius: null,
  cpuSource: UNMEASURED,
  nvmeCompositeCelsius: null,
  nvmeCompositeSource: UNMEASURED,
  nvmeCelsius: null,
  nvmeSource: UNMEASURED,
  reason: REASON.SKIPPED,
});
const DEGREE_UNIT = 'C';
const CPU_LABEL_PREFIX = 'CPU package ';
const NVME_COMPOSITE_LABEL_PREFIX = 'NVMe Composite ';
const NVME_AUX_LABEL_PREFIX = 'NVMe ';
const GTE_INFIX = ' >= ';
const GT_INFIX = ' > ';
const RESUME_SUFFIX = 'C resume';
const ABORT_SUFFIX = 'C abort';

function readSensorsJson() {
  const result = spawnSync(
    SENSORS_BINARY, [SENSORS_JSON_FLAG], {encoding: TEXT_ENCODING});
  if (result.status !== 0 || !result.stdout) {
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object';
}

function appendReading(readings, reading) {
  readings[readings.length] = reading;
}

// Every temperature input of a `sensors -j` document, in one shape.
function sensorsReadings(parsed) {
  const readings = [];
  if (!isRecord(parsed)) return readings;
  const chips = objectKeys(parsed);
  for (let chipIndex = 0; chipIndex < chips.length; chipIndex += 1) {
    const device = chips[chipIndex];
    const features = parsed[device];
    if (!isRecord(features)) continue;
    const driver = regExpExec(SENSORS_DRIVER, device)?.[0] ?? device;
    const labels = objectKeys(features);
    for (let labelIndex = 0; labelIndex < labels.length; labelIndex += 1) {
      const label = labels[labelIndex];
      const values = isRecord(features[label]) ? features[label] : {};
      const keys = objectKeys(values);
      for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        const celsius = values[keys[keyIndex]];
        if (regExpExec(SENSORS_TEMP_INPUT, keys[keyIndex]) && typeof celsius === 'number') {
          appendReading(readings, {device, driver, label, celsius});
        }
      }
    }
  }
  return readings;
}

// A sysfs file's text, or null when it cannot be read (absent, or ENODATA).
function readSysText(file) {
  try {
    return stringTrim(fs.readFileSync(file, TEXT_ENCODING));
  } catch {
    return null;
  }
}

function sysEntries(directory) {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

function millidegrees(text) {
  const value = numberParseInt(text ?? '', DECIMAL_RADIX);
  return numberIsFinite(value) ? value / SYSFS_MILLIDEGREES : null;
}

// Every thermal zone, labelled by its type.
function nativeTemperature(file, required) {
  const raw = readSysText(file);
  const celsius = millidegrees(raw);
  if (required && (!regExpExec(INTEGER_TEMPERATURE, raw) || !(celsius > 0))) {
    throw INVALID_NATIVE;
  }
  return celsius;
}

function thermalZoneReadings(sysRoot, native) {
  const readings = [];
  const base = path.join(sysRoot, SYSFS_THERMAL);
  const zones = sysEntries(base);
  for (let index = 0; index < zones.length; index += 1) {
    const device = zones[index];
    if (!stringStartsWith(device, SYSFS_ZONE_PREFIX)) continue;
    const label = readSysText(path.join(base, device, SYSFS_ZONE_TYPE));
    const cpu = native && regExpExec(CPU_ZONE_TYPE, label);
    const celsius = nativeTemperature(path.join(base, device, SYSFS_ZONE_TEMP), cpu);
    if (cpu) native.channels.add(device);
    if (celsius !== null && label !== null) {
      appendReading(readings, {device, driver: DRIVER.THERMAL_ZONE, label, celsius});
    }
  }
  return readings;
}

// Every hwmon temperature input, labelled as lm-sensors labels it, or by its
// own name where the driver gives no label.
function hwmonReadings(sysRoot, native) {
  const readings = [];
  const base = path.join(sysRoot, SYSFS_HWMON);
  const devices = native ? fs.readdirSync(base) : sysEntries(base);
  for (const device of devices) {
    const directory = path.join(base, device);
    const driver = readSysText(path.join(directory, SYSFS_HWMON_NAME));
    if (native && !driver) throw INVALID_NATIVE;
    const required = native && (driver === DRIVER.NVME ||
      driver === DRIVER.CORETEMP || driver === DRIVER.K10TEMP);
    let composite = false;
    const entries = required ? fs.readdirSync(directory) : sysEntries(directory);
    for (const entry of entries) {
      const advertised = required && regExpExec(SYSFS_TEMP_LABEL, entry);
      if (advertised && !arrayIncludes(entries, advertised[1] + INPUT_SUFFIX)) throw INVALID_NATIVE;
      const input = regExpExec(SYSFS_TEMP_INPUT, entry);
      if (!input || !driver) continue;
      const celsius = nativeTemperature(path.join(directory, entry), required);
      if (celsius === null) continue;
      const name = SYSFS_TEMP_PREFIX + input[1];
      const label = readSysText(path.join(directory, name + SYSFS_LABEL_SUFFIX)) ?? name;
      if (required) native.channels.add(path.join(driver, device, name, label));
      if (regExpExec(NVME_COMPOSITE_LABEL, label)) composite = true;
      appendReading(readings, {device, driver, label, celsius});
    }
    if (native && driver === DRIVER.NVME) {
      if (!composite) throw INVALID_NATIVE;
      const controller = fs.realpathSync(path.join(directory, DEVICE_LINK));
      native.disks.add(controller);
      native.channels.add(path.join(controller, device));
    }
  }
  return readings;
}

// Each origin's readings, collected once per reading and only when asked.
function readingCollector(sensors, sysRoot, native) {
  const collected = objectCreate(null);
  const collectors = {
    [ORIGIN.SENSORS]: () => sensorsReadings(sensors()),
    [ORIGIN.THERMAL_ZONE]: () => thermalZoneReadings(sysRoot, native),
    [ORIGIN.HWMON]: () => hwmonReadings(sysRoot, native),
  };
  return (origin) => {
    if (!objectHasOwn(collected, origin)) collected[origin] = collectors[origin]();
    return collected[origin];
  };
}

function hotter(current, candidate) {
  return candidate.celsius !== null &&
    (current.celsius === null || candidate.celsius > current.celsius) ? candidate : current;
}

function hasDriverReadings(readings, driver) {
  for (let index = 0; index < readings.length; index += 1) {
    if (readings[index].driver === driver) return true;
  }
  return false;
}

// One source's answer over its readings: per device the preferred input or,
// when configured as HOTTEST, the hottest; then the hottest device.
function sourceAnswer(source, readings) {
  const devices = objectCreate(null);
  const order = [];
  for (let index = 0; index < readings.length; index += 1) {
    const reading = readings[index];
    if (reading.driver !== source.driver) continue;
    if (!objectHasOwn(devices, reading.device)) {
      devices[reading.device] = {preferred: NOT_MEASURED, hottest: NOT_MEASURED};
      order[order.length] = reading.device;
    }
    const device = devices[reading.device];
    const named = {celsius: reading.celsius,
      source: `${reading.driver}${SOURCE_SEPARATOR}${reading.label}`};
    if (regExpExec(source.label, reading.label)) device.preferred = hotter(device.preferred, named);
    device.hottest = hotter(device.hottest, named);
  }
  let answer = NOT_MEASURED;
  for (let index = 0; index < order.length; index += 1) {
    const device = devices[order[index]];
    const useHottest = device.preferred.celsius === null && source.mode === SELECTION_MODE.HOTTEST;
    answer = hotter(answer, useHottest ? device.hottest : device.preferred);
  }
  return answer;
}

function firstAnswer(sources, readingsOf, stopOnDriverPresence = false) {
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    const readings = readingsOf(source.origin);
    const answer = sourceAnswer(source, readings);
    if (answer.celsius !== null) return answer;
    if (stopOnDriverPresence && hasDriverReadings(readings, source.driver)) return NOT_MEASURED;
  }
  return NOT_MEASURED;
}

function degrees(celsius) {
  return `${mathRound(celsius)}${DEGREE_UNIT}`;
}

function holdReason(
  {cpuCelsius, nvmeCompositeCelsius, nvmeCelsius},
  cpuHoldC = THERMAL_THRESHOLDS.CPU_HOLD_C,
) {
  if (cpuCelsius !== null && cpuCelsius >= cpuHoldC) {
    return `${CPU_LABEL_PREFIX}${degrees(cpuCelsius)}${GTE_INFIX}` +
      `${cpuHoldC}${DEGREE_UNIT}`;
  }
  if (nvmeCompositeCelsius !== null &&
      nvmeCompositeCelsius >= THERMAL_THRESHOLDS.NVME_COMPOSITE_HOLD_C) {
    return `${NVME_COMPOSITE_LABEL_PREFIX}${degrees(nvmeCompositeCelsius)}${GTE_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_COMPOSITE_HOLD_C}${DEGREE_UNIT}`;
  }
  if (nvmeCelsius !== null && nvmeCelsius >= THERMAL_THRESHOLDS.NVME_AUX_HOLD_C) {
    return `${NVME_AUX_LABEL_PREFIX}${degrees(nvmeCelsius)}${GTE_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_AUX_HOLD_C}${DEGREE_UNIT}`;
  }
  return REASON.OK;
}

function withinLimit(celsius, limit) {
  return celsius === null || celsius === undefined || celsius <= limit;
}

function atOrAboveLimit(celsius, limit) {
  return typeof celsius === 'number' && numberIsFinite(celsius) && celsius >= limit;
}

/**
 * Whether every measured thermal dimension has cooled to or below its
 * hysteresis resume threshold.
 * @param {Object|null} reading
 * @return {boolean}
 */
function isThermalCooled(reading, cpuResumeC = THERMAL_THRESHOLDS.CPU_RESUME_C) {
  if (!reading || reading.state === THERMAL_STATE.UNMEASURABLE ||
      reading.state === THERMAL_STATE.SKIPPED) {
    return true;
  }
  if (reading.state === THERMAL_STATE.HOLD) return false;
  return withinLimit(reading.cpuCelsius, cpuResumeC) &&
    withinLimit(reading.nvmeCompositeCelsius, THERMAL_THRESHOLDS.NVME_COMPOSITE_RESUME_C) &&
    withinLimit(reading.nvmeCelsius, THERMAL_THRESHOLDS.NVME_AUX_RESUME_C);
}

/**
 * Whether any measured thermal dimension has reached or exceeded its critical
 * abort threshold.
 * @param {Object|null} reading
 * @return {boolean}
 */
function isThermalCriticalAbort(reading) {
  if (!reading || reading.state === THERMAL_STATE.UNMEASURABLE ||
      reading.state === THERMAL_STATE.SKIPPED) {
    return false;
  }
  return atOrAboveLimit(reading.cpuCelsius, THERMAL_THRESHOLDS.CPU_ABORT_C) ||
    atOrAboveLimit(reading.nvmeCompositeCelsius, THERMAL_THRESHOLDS.NVME_COMPOSITE_ABORT_C) ||
    atOrAboveLimit(reading.nvmeCelsius, THERMAL_THRESHOLDS.NVME_AUX_ABORT_C);
}

function criticalAbortReason(reading) {
  if (!reading) return REASON.OK;
  if (atOrAboveLimit(reading.cpuCelsius, THERMAL_THRESHOLDS.CPU_ABORT_C)) {
    return `${CPU_LABEL_PREFIX}${degrees(reading.cpuCelsius)}${GTE_INFIX}` +
      `${THERMAL_THRESHOLDS.CPU_ABORT_C}${ABORT_SUFFIX}`;
  }
  if (atOrAboveLimit(reading.nvmeCompositeCelsius, THERMAL_THRESHOLDS.NVME_COMPOSITE_ABORT_C)) {
    return `${NVME_COMPOSITE_LABEL_PREFIX}${degrees(reading.nvmeCompositeCelsius)}${GTE_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_COMPOSITE_ABORT_C}${ABORT_SUFFIX}`;
  }
  if (atOrAboveLimit(reading.nvmeCelsius, THERMAL_THRESHOLDS.NVME_AUX_ABORT_C)) {
    return `${NVME_AUX_LABEL_PREFIX}${degrees(reading.nvmeCelsius)}${GTE_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_AUX_ABORT_C}${ABORT_SUFFIX}`;
  }
  return REASON.OK;
}

function cooldownReason(reading, cpuResumeC = THERMAL_THRESHOLDS.CPU_RESUME_C) {
  if (reading.state === THERMAL_STATE.HOLD) return reading.reason;
  if (reading.cpuCelsius !== null && reading.cpuCelsius > cpuResumeC) {
    return `${CPU_LABEL_PREFIX}${degrees(reading.cpuCelsius)}${GT_INFIX}` +
      `${cpuResumeC}${RESUME_SUFFIX}`;
  }
  if (reading.nvmeCompositeCelsius !== null &&
      reading.nvmeCompositeCelsius > THERMAL_THRESHOLDS.NVME_COMPOSITE_RESUME_C) {
    return `${NVME_COMPOSITE_LABEL_PREFIX}${degrees(reading.nvmeCompositeCelsius)}${GT_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_COMPOSITE_RESUME_C}${RESUME_SUFFIX}`;
  }
  if (reading.nvmeCelsius !== null && reading.nvmeCelsius > THERMAL_THRESHOLDS.NVME_AUX_RESUME_C) {
    return `${NVME_AUX_LABEL_PREFIX}${degrees(reading.nvmeCelsius)}${GT_INFIX}` +
      `${THERMAL_THRESHOLDS.NVME_AUX_RESUME_C}${RESUME_SUFFIX}`;
  }
  return reading.reason;
}

// Remote workers require a complete, stable native sensor set. Read the
// block inventory independently so a missing hwmon driver cannot turn an
// NVMe machine into an apparently diskless one. Sensor 2 is optional on
// disks which expose only Composite. Never shell out to sensors here.
function createWorkerThermalReader({sysRoot = SYS_ROOT, env = process.env,
  windowsThermal = sysRoot === SYS_ROOT ? readWslWindowsThermal : null} = {}) {
  let required = new Set();
  const policy = readHostThermalPolicyFromEnv(env);
  return () => {
    try {
      const disks = new Set();
      for (const name of fs.readdirSync(path.join(sysRoot, BLOCK_DIRECTORY))) {
        const match = regExpExec(NVME_BLOCK, name);
        if (!match) continue;
        const block = fs.realpathSync(path.join(sysRoot, BLOCK_DIRECTORY, name));
        const controller = path.dirname(block);
        if (path.basename(block) !== name || path.basename(controller) !== match[1]) {
          throw INVALID_NATIVE;
        }
        disks.add(controller);
      }
      const native = {channels: new Set(), disks: new Set()};
      const allowWindowsFallback = disks.size === 0 && required.size === 0;
      const reading = readThermalHeadroom({
        sysRoot,
        native,
        sensors: () => null,
        windowsThermal: allowWindowsFallback ? windowsThermal : null,
        cpuHoldC: policy.cpuHoldC,
      });
      if (reading.cpuCelsius === null) throw INVALID_NATIVE;
      for (const controller of disks) {
        if (!native.disks.has(controller)) throw INVALID_NATIVE;
      }
      for (const channel of required) {
        if (!native.channels.has(channel)) throw INVALID_NATIVE;
      }
      required = native.channels;
      return reading;
    } catch (error) {
      if (error !== INVALID_NATIVE && !error?.code) throw error;
      return {state: THERMAL_STATE.UNMEASURABLE, reason: MISSING_NATIVE};
    }
  };
}

/**
 * One reading of this host's thermal headroom, each temperature from the
 * first source in its table that answers, and named by it.
 * @param {{sensors?: Function, sysRoot?: string, preferSysfs?: boolean,
 *   windowsThermal?: Function|null, cpuHoldC?: number}} [sources]
 * @return {{state: string, cpuCelsius: number|null, cpuSource: string,
 *   nvmeCompositeCelsius: number|null, nvmeCompositeSource: string,
 *   nvmeCelsius: number|null, nvmeSource: string, reason: string}}
 */
function readThermalHeadroom({
  sensors = readSensorsJson,
  sysRoot = SYS_ROOT,
  preferSysfs = false,
  native,
  windowsThermal = sysRoot === SYS_ROOT ? readWslWindowsThermal : null,
  cpuHoldC = THERMAL_THRESHOLDS.CPU_HOLD_C,
} = {}) {
  const readingsOf = readingCollector(sensors, sysRoot, native);
  const sysfsFirst = preferSysfs === true && (sensors === readSensorsJson || sysRoot !== SYS_ROOT);
  let cpu = firstAnswer(sysfsFirst ? CPU_SYSFS_FIRST_SOURCES : CPU_SOURCES, readingsOf);
  if (native) {
    for (const source of [CPU_SYSFS_ZONE, CPU_SYSFS_K10TEMP, CPU_SYSFS_CORETEMP]) {
      cpu = hotter(cpu, sourceAnswer(source, readingsOf(source.origin)));
    }
  }
  if (cpu.celsius === null && typeof windowsThermal === 'function') {
    const win = windowsThermal();
    if (win && typeof win.celsius === 'number' && numberIsFinite(win.celsius)) {
      cpu = {celsius: win.celsius, source: win.source};
    }
  }
  const nvmeComposite = firstAnswer(
    sysfsFirst ? NVME_COMPOSITE_SYSFS_FIRST_SOURCES : NVME_COMPOSITE_SOURCES,
    readingsOf,
    true,
  );
  const nvme = firstAnswer(sysfsFirst ? NVME_SYSFS_FIRST_SOURCES : NVME_SOURCES, readingsOf);
  const temperatures = {
    cpuCelsius: cpu.celsius,
    cpuSource: cpu.source,
    nvmeCompositeCelsius: nvmeComposite.celsius,
    nvmeCompositeSource: nvmeComposite.source,
    nvmeCelsius: nvme.celsius,
    nvmeSource: nvme.source,
  };
  if (cpu.celsius === null && nvmeComposite.celsius === null && nvme.celsius === null) {
    return {state: THERMAL_STATE.UNMEASURABLE, ...temperatures, reason: REASON.UNMEASURABLE};
  }
  const reason = holdReason(temperatures, cpuHoldC);
  return {state: reason === REASON.OK ? THERMAL_STATE.OK : THERMAL_STATE.HOLD,
    ...temperatures, reason};
}

// Synchronous: the runner's lanes block, and a wait between them blocks too.
function sleepSync(ms) {
  atomicsWait(new Int32Array(new SharedArrayBuffer(INT32_BYTES)), 0, 0, ms);
}

// Asynchronous: continuous dispatch waits without blocking active child tests.
function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function measuredText(celsius, source) {
  return celsius === null ? UNMEASURED : `${degrees(celsius)} (${source})`;
}

function readingText(reading) {
  return `cpu ${measuredText(reading.cpuCelsius, reading.cpuSource)} ` +
    `nvme ${measuredText(reading.nvmeCelsius, reading.nvmeSource)}`;
}

function formatHoldLine(reading, poll, polls, attempts) {
  return `${LINE.PREFIX}${THERMAL_STATE.HOLD} ${readingText(reading)} - ${reading.reason}, ` +
    `waiting ${poll / MS_PER_SECOND}s (poll ${polls}/${attempts})`;
}

function needsCooldown(reading, enteredHold, cpuResumeC = THERMAL_THRESHOLDS.CPU_RESUME_C) {
  if (reading.state === THERMAL_STATE.HOLD) return true;
  return enteredHold && reading.state === THERMAL_STATE.OK &&
    !isThermalCooled(reading, cpuResumeC);
}

function asHoldReading(reading, cpuResumeC = THERMAL_THRESHOLDS.CPU_RESUME_C) {
  if (reading.state === THERMAL_STATE.HOLD) return reading;
  return {...reading, state: THERMAL_STATE.HOLD, reason: cooldownReason(reading, cpuResumeC)};
}

function pollWhileHeld({poll, attempts, log, read, sleep, initialReading, cpuResumeC}) {
  let reading = initialReading;
  const enteredHold = reading.state === THERMAL_STATE.HOLD;
  let polls = 0;
  while (needsCooldown(reading, enteredHold, cpuResumeC) && polls < attempts) {
    polls += 1;
    log(formatHoldLine(asHoldReading(reading, cpuResumeC), poll, polls, attempts));
    sleep(poll);
    if (polls < attempts) reading = read();
  }
  return needsCooldown(reading, enteredHold, cpuResumeC) ?
    asHoldReading(reading, cpuResumeC) : reading;
}

async function pollWhileHeldAsync({poll, attempts, log, read, sleep, initialReading, cpuResumeC}) {
  let reading = initialReading;
  const enteredHold = reading.state === THERMAL_STATE.HOLD;
  let polls = 0;
  while (needsCooldown(reading, enteredHold, cpuResumeC) && polls < attempts) {
    polls += 1;
    log(formatHoldLine(asHoldReading(reading, cpuResumeC), poll, polls, attempts));
    await sleep(poll);
    if (polls < attempts) reading = read();
  }
  return needsCooldown(reading, enteredHold, cpuResumeC) ?
    asHoldReading(reading, cpuResumeC) : reading;
}

/**
 * Wait, bounded, for thermal headroom with hysteresis cooldown. A hold is
 * logged and waited out with the poll; the result is a named outcome.
 * @param {{poll?: number, attempts?: number, log?: Function, read?: Function,
 *   sleep?: Function, env?: Object, cpuResumeC?: number}} [options]
 * @return {{outcome: string, reading: Object, attempts: number, poll: number}}
 */
function waitForThermalHeadroom({poll = POLL_INTERVAL_MS, attempts = MAX_POLL_ATTEMPTS,
  log = () => {}, read, sleep = sleepSync, env = process.env,
  cpuResumeC} = {}) {
  const policy = readHostThermalPolicyFromEnv(env);
  const resumeC = cpuResumeC ?? policy.cpuResumeC;
  const reader = read ?? (() => readThermalHeadroom({cpuHoldC: policy.cpuHoldC}));
  const initialReading = env[SKIP_ENV] ? SKIPPED_READING : reader();
  const reading = pollWhileHeld({
    poll, attempts, log, read: reader, sleep, initialReading, cpuResumeC: resumeC,
  });
  return {outcome: HEADROOM_OF_STATE[reading.state], reading, attempts, poll};
}

/**
 * Asynchronous counterpart of `waitForThermalHeadroom` for continuous worker
 * dispatch so waiting on thermal headroom never blocks in-flight child work.
 * @param {{poll?: number, attempts?: number, log?: Function, read?: Function,
 *   sleep?: Function, env?: Object, cpuResumeC?: number}} [options]
 * @return {Promise<{outcome: string, reading: Object, attempts: number, poll: number}>}
 */
async function waitForThermalHeadroomAsync({poll = POLL_INTERVAL_MS,
  attempts = MAX_POLL_ATTEMPTS, log = () => {}, read,
  sleep = sleepAsync, env = process.env, cpuResumeC} = {}) {
  const policy = readHostThermalPolicyFromEnv(env);
  const resumeC = cpuResumeC ?? policy.cpuResumeC;
  const reader = read ?? (() => readThermalHeadroom({cpuHoldC: policy.cpuHoldC}));
  const initialReading = env[SKIP_ENV] ? SKIPPED_READING : reader();
  const reading = await pollWhileHeldAsync({
    poll, attempts, log, read: reader, sleep, initialReading, cpuResumeC: resumeC,
  });
  return {outcome: HEADROOM_OF_STATE[reading.state], reading, attempts, poll};
}

/**
 * The one line a gate decision is reported with, for any stream.
 * @param {{outcome: string, reading: Object, attempts: number, poll: number}} result
 * @return {string}
 */
function formatThermalOutcome({outcome, reading, attempts, poll}) {
  if (outcome === HEADROOM.OK) return `${LINE.PREFIX}${THERMAL_STATE.OK} ${readingText(reading)}`;
  if (outcome === HEADROOM.EXHAUSTED) {
    return `${LINE.PREFIX}${THERMAL_REFUSAL} - still over the hold threshold after ` +
      `${attempts} polls of ${poll / MS_PER_SECOND}s: ${reading.reason}`;
  }
  return `${LINE.PREFIX}${reading.state} (${reading.reason})`;
}

export {
  HEADROOM,
  SKIP_ENV as THERMAL_SKIP_ENV,
  THERMAL_REFUSAL,
  THERMAL_REFUSAL_EXIT,
  THERMAL_REFUSAL_LINE,
  THERMAL_SOURCE,
  THERMAL_STATE,
  THERMAL_THRESHOLDS,
  createWorkerThermalReader,
  criticalAbortReason,
  formatThermalOutcome,
  isThermalCooled,
  isThermalCriticalAbort,
  readThermalHeadroom,
  waitForThermalHeadroom,
  waitForThermalHeadroomAsync,
};

// It takes no argument: anything given is refused, never waited on.
const USAGE_LINE = 'usage: node scripts/checks/wait-for-thermal-headroom.js ' +
  `(no arguments; ${SKIP_ENV}=1 skips)`;
const CLI_USAGE_EXIT = 2;

function main() {
  if (process.argv.length > 2) {
    process.stderr.write(`unknown argument ${process.argv[2]}${NEWLINE}${USAGE_LINE}${NEWLINE}`);
    process.exitCode = CLI_USAGE_EXIT;
    return;
  }
  const result = waitForThermalHeadroom({
    log: (line) => process.stdout.write(`${line}${NEWLINE}`),
  });
  process.stdout.write(`${formatThermalOutcome(result)}${NEWLINE}`);
  if (result.outcome === HEADROOM.EXHAUSTED) process.exitCode = CLI_EXHAUSTED_EXIT;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
