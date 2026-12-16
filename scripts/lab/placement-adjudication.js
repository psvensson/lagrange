// Incremental controller adjudication for remote shard failures.
//
// Adjudicates remote red files on the cool controller as each remote shard
// finishes rather than waiting for the slowest machine in the fleet. Each
// adjudication batch runs serialized through the controller's activeByHost
// slot, gated by controllerHeadroom(), and writes execution-report sections to
// a private temporary file that is flushed into the main execution report ONLY
// during Phase 2 of settlement (strictly after all remote shards have relayed),
// preserving canonical causal order for both predecessor and HEAD authorities.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  EXECUTION_SECTIONS_ENV,
  appendExecutionSectionRecord as defaultAppendExecutionSection,
} from '../test-execution-report-constants.js';
import {PLACEMENT_TEXT} from './placement-policy.js';
import {reserveHostSlot} from './placement-redistribution.js';

const UTF8 = 'utf8';
const EMPTY = '';
const DASH = '-';
const FUNCTION_TYPE = 'function';
const VERDICT_OK = 'ok';
const STATUS_INDEX = 1;
const FILE_INDEX = 2;
const ASSERTIONS_INDEX = 3;
const ZERO = 0;
const ONE = 1;
const OVER_CAP_EXIT = 1;
const LINE_SPLIT = /\r?\n/u;
const VERDICT_LINE = /^(ok|not ok)\s+(\S+)\s+\((\d+)\s+assertions,\s+(\d+)ms\)$/u;
const TEMP_PREFIX = 'adjudication-';
const TEMP_SUFFIX = '.ndjson';
const ADJUDICATION_JOBS_CAP = 1;
const EXIT_PREFIX = 'exit ';
const TEMP_SUBDIR = path.join('test-output', 'placement');

function parseGreenFiles(lines) {
  const green = new Set();
  for (const raw of lines) {
    const match = VERDICT_LINE.exec(String(raw || EMPTY).trim());
    if (match && match[STATUS_INDEX] === VERDICT_OK && Number(match[ASSERTIONS_INDEX]) > ZERO) {
      green.add(match[FILE_INDEX]);
    }
  }
  return green;
}

function removeTempFiles(tempFiles) {
  for (const tempFile of tempFiles) fs.rmSync(tempFile, {force: true});
}

function flushBufferedSections(tempFile, destinationFile, appendSection) {
  if (!tempFile || !fs.existsSync(tempFile)) return;
  try {
    if (destinationFile) {
      const append = appendSection ?? defaultAppendExecutionSection;
      const lines = fs.readFileSync(tempFile, UTF8).split(LINE_SPLIT);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        append(destinationFile, JSON.parse(trimmed));
      }
    }
  } finally {
    fs.rmSync(tempFile, {force: true});
  }
}

function makeTempReportFile(root, seq) {
  const dir = path.join(root, TEMP_SUBDIR);
  fs.mkdirSync(dir, {recursive: true});
  const fileName = `${TEMP_PREFIX}${process.pid}${DASH}${seq}${DASH}${crypto.randomUUID()}` +
    `${TEMP_SUFFIX}`;
  return path.join(dir, fileName);
}

/**
 * Create an incremental controller adjudicator for a placed test run.
 * @param {{controller: Object, context: Object, launchLocal: Function,
 *   executionReportFile: string, appendExecutionSection?: Function|null,
 *   rerunCap: number, write: Function, root: string,
 *   controllerHeadroom?: Function|null}} options
 */
export function createIncrementalAdjudicator({
  controller, context, launchLocal, executionReportFile,
  appendExecutionSection = null, rerunCap, write, root, controllerHeadroom = null,
}) {
  const pending = [];
  const entries = [];
  const tempFiles = [];
  const activeChildren = new Set();
  const observedGreen = new Set();
  const batchExits = [];
  let totalRedCount = ZERO;
  let overCap = false;
  let batchSeq = ZERO;
  let draining = false;
  let drainPromise = Promise.resolve();

  const abortAll = () => {
    for (const child of activeChildren) child?.abort?.();
    removeTempFiles(tempFiles);
  };

  const runBatch = async (batchEntries) => {
    const files = batchEntries.flatMap((entry) => entry.red);
    if (files.length === ZERO) return;
    batchSeq += ONE;
    const tempFile = executionReportFile ? makeTempReportFile(root, batchSeq) : null;
    if (tempFile) tempFiles.push(tempFile);
    const captured = [];
    const envOverride = tempFile ? {[EXECUTION_SECTIONS_ENV]: tempFile} : undefined;
    const handle = launchLocal(files, {
      laneJobsCap: ADJUDICATION_JOBS_CAP,
      pinEfficiencyCores: true,
      env: envOverride,
      onLine: (_channel, line) => {
        captured.push(line);
        write(line);
      },
    });
    activeChildren.add(handle);
    try {
      const code = await handle.done;
      batchExits.push(code);
      for (const file of parseGreenFiles(captured)) observedGreen.add(file);
    } finally {
      activeChildren.delete(handle);
    }
  };

  const canStartNow = (requireHeadroom) => {
    if (!requireHeadroom || typeof controllerHeadroom !== FUNCTION_TYPE) return true;
    try {
      return controllerHeadroom().fit === true;
    } catch {
      return false;
    }
  };

  const drainLoop = async (requireHeadroom) => {
    while (pending.length > ZERO && !overCap) {
      if (!canStartNow(requireHeadroom)) return;
      const reservation = await reserveHostSlot(
        controller.name, context.activeByHost, new Set(),
      );
      if (!reservation) return;
      try {
        if (pending.length === ZERO || overCap) return;
        if (!canStartNow(requireHeadroom)) return;
        const batch = pending.splice(ZERO, pending.length);
        await runBatch(batch);
      } finally {
        if (context.activeByHost.get(controller.name) === reservation.slot) {
          context.activeByHost.delete(controller.name);
        }
        reservation.releaseSlot();
      }
    }
  };

  const triggerDrain = (requireHeadroom) => {
    if (draining || pending.length === ZERO || overCap) return drainPromise;
    draining = true;
    drainPromise = drainPromise
      .then(() => drainLoop(requireHeadroom))
      .finally(() => {
        draining = false;
      });
    return drainPromise;
  };

  const enqueueShardReds = (shard, red) => {
    if (!Array.isArray(red) || red.length === ZERO) return;
    totalRedCount += red.length;
    entries.push({shard, red});
    if (totalRedCount > rerunCap) {
      overCap = true;
      pending.length = ZERO;
      abortAll();
      return;
    }
    pending.push({shard, red});
    triggerDrain(true);
  };

  const finalize = async ({fleet, lastGreen}) => {
    try {
      await drainPromise;
      if (overCap) {
        write(`${PLACEMENT_TEXT.PREFIX}${PLACEMENT_TEXT.OVER_CAP}`);
        return {statuses: [OVER_CAP_EXIT], overCap: true};
      }
      if (pending.length > ZERO) await triggerDrain(false);
      for (const tempFile of tempFiles) {
        flushBufferedSections(tempFile, executionReportFile, appendExecutionSection);
      }
      for (const {shard, red} of entries) {
        const misses = red.filter((file) => observedGreen.has(file) || lastGreen(file));
        if (misses.length === ZERO) continue;
        write(`${PLACEMENT_TEXT.PREFIX}${misses.length}${PLACEMENT_TEXT.MISS}${shard.machine.name}`);
        await fleet.record(shard.machine.name, shard.machine.gapsKey, misses);
      }
      return {statuses: batchExits, overCap: false};
    } finally {
      removeTempFiles(tempFiles);
    }
  };

  return {enqueueShardReds, finalize, abortAll};
}

/**
 * Track every locally launched controller child handle so signal handlers can
 * abort all active local children (initial shard, overflow, or adjudication).
 * @param {{runLocalChild?: Function, runLocal: Function}} deps
 * @return {{launchLocal: Function, runHere: Function, abortAll: Function}}
 */
export function createTrackedLocalLauncher(deps) {
  const active = new Set();
  const launchLocal = (planned, opts = {}) => {
    const handle = deps.runLocalChild ? deps.runLocalChild(planned, opts) :
      {done: Promise.resolve(deps.runLocal(planned, {}))};
    active.add(handle);
    handle.done.finally(() => active.delete(handle));
    return handle;
  };
  return {
    launchLocal,
    runHere: (planned, opts = {}) => launchLocal(planned, opts).done,
    abortAll: () => {
      for (const child of active) child?.abort?.();
    },
  };
}

/**
 * Phase-1 settlement helper: relay each settled remote shard's output and
 * execution-report sections, collect accounting entries and unreported
 * fallback files, and emit remote-red notices.
 * @param {Object[]} settled
 * @param {{write: Function, executionReportFile: string, appendExecutionSection: Function|null,
 *   relayShardLines: Function, relayOutcomeExecutionReport: Function,
 *   shardVerdicts: Function, accounting: Object[], fallback: string[]}} options
 */
export function settlePhaseOneRemoteEntries(settled, {
  write, executionReportFile, appendExecutionSection, relayShardLines,
  relayOutcomeExecutionReport, shardVerdicts, accounting, fallback,
}) {
  for (const {shard, outcome, accounting: entry, controllerLocal = false} of settled) {
    if (entry) accounting.push(entry);
    if (controllerLocal) continue;
    relayShardLines(shard, outcome, write);
    relayOutcomeExecutionReport(outcome, executionReportFile, null, appendExecutionSection);
    const {red, fallback: back} = shardVerdicts(shard, outcome);
    if (back.length > ZERO) {
      write(`${PLACEMENT_TEXT.PREFIX}${shard.machine.name}: ${back.length}` +
        `${PLACEMENT_TEXT.UNREPORTED}${outcome.reason || `${EXIT_PREFIX}${outcome.status}`}`);
      fallback.push(...back);
    }
    if (red.length > ZERO) {
      write(`${PLACEMENT_TEXT.PREFIX}${shard.machine.name}: ${red.length}` +
        `${PLACEMENT_TEXT.RED_THERE}`);
    }
  }
}
