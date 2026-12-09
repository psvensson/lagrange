// Canonical execution observation ingester for scripts/execution-census/census.js.
// Discovers and reads bounded census journals, execution reports/sections, acceptance
// reports, local-corpus records, quest verification logs, and test-receipt/1 files
// into one deduplicated chronological stream.

import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_REPORT_SCHEMA, EXECUTION_SECTIONS_PATH,
  readAuditSections, readExecutionRuns, readReuseSections,
} from '../test-execution-report.js';
import {
  CENSUS_EVENT_KIND, CENSUS_EVENT_SCHEMA, CENSUS_JOURNAL_PREVIOUS,
  EXECUTION_ITEM_KIND, EXECUTION_SURFACE, EXECUTION_VERDICT, PROOF_OBLIGATION,
  RUNNER_KIND, resolveCensusJournalPath,
} from '../test-execution-sections.js';
import {
  canonicalItemKey, finiteNonNegative, firstNonEmpty, ingestDirectItem,
  ingestExecutionReportObject, ingestReuseClaim, ingestRunObject, isNonPassAttempt,
  isPlainObject, isQualifyingPass, isTestItemKind, nonEmptyString, runnerMetaFromEnvelope,
} from './ingest-normalize.js';

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EXIT_SUCCESS = 0;
const SUBTEST_PATTERN_ARG = /--test-name-pattern=(?:"([^"]+)"|'([^']+)'|(\S+))/u;
const RELATIVE_DURATION = /^(\d+)([smhd])$/u;
const MS_PER_UNIT = Object.freeze({s: 1000, m: 60000, h: 3600000, d: 86400000});

const TEST_RECEIPT_SCHEMA = 'test-receipt/1';
const LOCAL_CORPUS_DIR = 'lagrange-local-corpus';
const RETENTION_DIR = 'lagrange-corpus-continuation';
const ACCEPTANCE_DIR = path.join('test-output', 'acceptance');
const PUSH_GATE_DIR = path.join('test-output', 'push-gate');
const QUESTS_DIR = path.join('solve', 'quests');
const EVIDENCE_DIR = path.join('solve', 'evidence');
const LOG_FILENAME = 'log.ndjson';
const EXECUTION_REPORT_NAME = 'execution-report.json';
const REPORT_SUFFIX = '.report.json';
const CONE_REPORT_SUFFIX = '.cone-report.json';
const RECEIPT_SUFFIX = '.receipt.json';
const NDJSON_SUFFIX = '.ndjson';
const JSON_SUFFIX = '.json';
const LOCAL_CORPUS_STATE_FILE = /^[0-9a-f]{40}\.json$/u;
const ACCEPTANCE_VERDICT = Object.freeze({
  PASS: EXECUTION_VERDICT.PASS,
  FAIL: EXECUTION_VERDICT.FAIL,
  NOT_RUN: EXECUTION_VERDICT.NOT_RUN,
});
const LOCAL_CORPUS_GREEN = 'green';
const LOCAL_CORPUS_SUPERSEDED = 'superseded';
const LOCAL_CORPUS_LOST = 'lost';
const VERIFICATION_ENTRY_TYPE = 'verification';
const UNKNOWN_LABEL = 'unknown';
const ITEM_KEY_SEP = ':';
const FIELD_SEP = '|';
const DASH = '-';

const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const GIT_REV_LIST_ARGS = Object.freeze(['rev-list']);
const GIT_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
const INPUT_NOT_FOUND_PREFIX = 'census input not found: ';
const INVALID_SINCE_PREFIX = 'invalid --since value: ';
const INVALID_RANGE_PREFIX = 'invalid --range value: ';
const PRIORITIES = Object.freeze({PREVIOUS_JOURNAL: 0, CORPUS_STATE: 1, CONE_REPORT: 2, OTHER: 3});

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, UTF8));
  } catch {
    return null;
  }
}

function readNdjsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const entries = [];
  for (const line of fs.readFileSync(filePath, UTF8).split(NEWLINE)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Truncated trailing NDJSON line is ignored safely.
    }
  }
  return entries;
}

function computeIsoDurationMs(startedAt, finishedAt) {
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const endMs = finishedAt ? Date.parse(finishedAt) : Number.NaN;
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ?
    endMs - startMs : null;
}

function ingestAcceptanceReport(doc, source, collector) {
  const manifestId = nonEmptyString(doc.manifest?.id) ?? UNKNOWN_LABEL;
  const invocationId = `${manifestId}${FIELD_SEP}${doc.timestamp ?? source}`;
  const ctx = {source, surface: EXECUTION_SURFACE.PUBLICATION, invocationId, candidateClean: true};
  collector.reportRecords.push({
    source, sha: null, tree: null, surface: EXECUTION_SURFACE.PUBLICATION, invocationId,
    claimedGreen: doc.passed === true, superseded: false, producerKind: null,
    planned: [], runs: [], changedPaths: [], deltaContinuation: null, reusedProofs: [],
  });
  for (const cmd of Array.isArray(doc.commands) ? doc.commands : []) {
    const verdict = ACCEPTANCE_VERDICT[cmd.status] ?? EXECUTION_VERDICT.FAIL;
    ingestDirectItem({
      itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND, id: `${manifestId}${ITEM_KEY_SEP}${cmd.id}`,
      verdict, complete: verdict !== EXECUTION_VERDICT.NOT_RUN,
      durationMs: computeIsoDurationMs(cmd.startedAt, cmd.finishedAt),
      startedAt: cmd.startedAt ?? doc.timestamp, obligation: PROOF_OBLIGATION.FOCUSED_CONTRACTS,
      surface: EXECUTION_SURFACE.PUBLICATION, invocationId, clean: true,
    }, ctx, collector);
  }
}

function extractSubtestPattern(receipt) {
  const direct = firstNonEmpty(receipt.subtestPattern, receipt.testNamePattern);
  if (direct) return direct;
  const match = SUBTEST_PATTERN_ARG.exec(String(receipt.command ?? ''));
  return match ? (match.slice(1).find(Boolean) ?? null) : null;
}

function ingestSingleTestReceipt(rec, doc, invocationId, ctx, collector) {
  const subtestPattern = extractSubtestPattern(rec);
  const hasFile = Boolean(nonEmptyString(rec.testFile));
  const itemKind = subtestPattern ? EXECUTION_ITEM_KIND.TEST_SUBTEST :
    hasFile ? EXECUTION_ITEM_KIND.TEST_FILE : EXECUTION_ITEM_KIND.MANIFEST_COMMAND;
  const id = hasFile ? rec.testFile : `${doc.quest ?? UNKNOWN_LABEL}${ITEM_KEY_SEP}${rec.id}`;
  const assertions = isTestItemKind(itemKind) ?
    (rec.assertions ?? (rec.passed === true ? 1 : 0)) : null;
  ingestDirectItem({
    itemKind, id, subtestPattern, assertions,
    verdict: rec.passed === true ? EXECUTION_VERDICT.PASS : EXECUTION_VERDICT.FAIL,
    durationMs: finiteNonNegative(rec.durationMs),
    startedAt: firstNonEmpty(rec.startedAt, doc.generatedAt),
    surface: firstNonEmpty(rec.surface, doc.surface, EXECUTION_SURFACE.AUTHOR_VERIFICATION),
    obligation: PROOF_OBLIGATION.QUEST_RECEIPT, invocationId, clean: true,
  }, ctx, collector);
}

function ingestTestReceipt(doc, source, collector) {
  const invocationId = `${doc.quest ?? UNKNOWN_LABEL}${FIELD_SEP}${doc.generatedAt ?? source}`;
  const ctx = {
    source, surface: EXECUTION_SURFACE.AUTHOR_VERIFICATION, invocationId, candidateClean: true,
  };
  for (const rec of Array.isArray(doc.receipts) ? doc.receipts : []) {
    ingestSingleTestReceipt(rec, doc, invocationId, ctx, collector);
  }
}

function buildJournalEventContext(event, filePath) {
  return {
    source: filePath, invocation: event.invocation ?? null,
    surface: firstNonEmpty(
      event.surface, event.invocation?.surface, EXECUTION_SURFACE.AUTHOR_VERIFICATION),
    invocationId: firstNonEmpty(event.invocationId, event.invocation?.invocationId, filePath),
    timestamp: nonEmptyString(event.recordedAt),
    sha: firstNonEmpty(event.sha, event.at), tree: nonEmptyString(event.tree),
  };
}

function dispatchCensusEvent(event, baseCtx, collector) {
  if (event.eventKind === CENSUS_EVENT_KIND.EXECUTION_REPORT && event.report) {
    ingestExecutionReportObject(event.report, baseCtx, collector);
  } else if (event.eventKind === CENSUS_EVENT_KIND.RUN) {
    ingestRunObject(event, baseCtx, collector);
  } else if (event.eventKind === CENSUS_EVENT_KIND.ITEM) {
    ingestDirectItem(event, baseCtx, collector);
  } else if (event.eventKind === CENSUS_EVENT_KIND.REUSE) {
    ingestReuseClaim(event, baseCtx, collector);
  } else if (event.eventKind === CENSUS_EVENT_KIND.VERIFICATION) {
    collector.verifications.push({
      source: baseCtx.source, questId: nonEmptyString(event.questId),
      verifier: nonEmptyString(event.verifier), verdict: nonEmptyString(event.verdict),
      sha: firstNonEmpty(event.at, event.sha),
      candidateDigest: nonEmptyString(event.candidateDigest),
      timestamp: nonEmptyString(event.recordedAt),
    });
  }
}

function ingestCensusJournal(filePath, collector) {
  for (const event of readNdjsonLines(filePath)) {
    if (event?.schema !== CENSUS_EVENT_SCHEMA) continue;
    dispatchCensusEvent(event, buildJournalEventContext(event, filePath), collector);
  }
}

function ingestSectionsFile(filePath, collector) {
  const ctx = {
    source: filePath, surface: EXECUTION_SURFACE.AUTHOR_VERIFICATION,
    invocationId: filePath, candidateClean: true,
  };
  for (const run of readExecutionRuns(filePath)) ingestRunObject(run, ctx, collector);
  for (const audit of readAuditSections(filePath)) ingestDirectItem(audit, ctx, collector);
  for (const reuse of readReuseSections(filePath)) ingestReuseClaim(reuse, ctx, collector);
}

function recordInterruptedLocalCorpus(doc, filePath, sha, superseded, collector) {
  const itemKey = canonicalItemKey({
    itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND, id: LOCAL_CORPUS_DIR,
  });
  const durationMs = doc.startedAt && doc.finishedAt ?
    finiteNonNegative(doc.finishedAt - doc.startedAt) : null;
  collector.addObservation({
    source: filePath, dedupKey: `${LOCAL_CORPUS_DIR}${FIELD_SEP}${sha}${FIELD_SEP}${doc.state}`,
    timestamp: doc.startedAt ? new Date(doc.startedAt).toISOString() : null,
    itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND, id: LOCAL_CORPUS_DIR, subtestPattern: null,
    itemKey, sha, tree: null, clean: true, surface: EXECUTION_SURFACE.LOCAL_CORPUS,
    invocationId: `${LOCAL_CORPUS_DIR}${DASH}${sha}`, runId: null, actor: null, verifier: null,
    runner: runnerMetaFromEnvelope(null, RUNNER_KIND.LOCAL_CONTROLLER), envelope: null,
    envFingerprint: null, verdict: EXECUTION_VERDICT.INTERRUPTED, complete: false, superseded,
    assertions: null, attempt: 1, trigger: null, force: false, durationMs, cpuMs: null,
    obligations: [PROOF_OBLIGATION.FULL_CORPUS],
  });
}

function ingestLocalCorpusState(doc, filePath, collector) {
  const sha = nonEmptyString(doc.sha);
  if (!sha) return;
  const superseded = doc.state === LOCAL_CORPUS_SUPERSEDED ||
    Boolean(nonEmptyString(doc.supersededBy));
  const claimedGreen = doc.state === LOCAL_CORPUS_GREEN;
  if (superseded || doc.state === LOCAL_CORPUS_LOST || claimedGreen) {
    collector.localCorpusStates.set(sha, {
      superseded, claimedGreen, source: filePath,
      startedAt: doc.startedAt ?? null, finishedAt: doc.finishedAt ?? null,
    });
  }
  const hasReport = fs.existsSync(filePath.replace(/\.json$/u, REPORT_SUFFIX));
  if (!hasReport && (superseded || doc.state === LOCAL_CORPUS_LOST)) {
    recordInterruptedLocalCorpus(doc, filePath, sha, superseded, collector);
  }
}

function ingestQuestLog(filePath, collector) {
  const questId = path.basename(path.dirname(filePath));
  for (const entry of readNdjsonLines(filePath)) {
    if (entry?.type !== VERIFICATION_ENTRY_TYPE) continue;
    collector.verifications.push({
      source: filePath, questId, verifier: nonEmptyString(entry.verifier),
      verdict: nonEmptyString(entry.verdict), sha: nonEmptyString(entry.at),
      candidateDigest: nonEmptyString(entry.candidateDigest),
      timestamp: nonEmptyString(entry.ts),
    });
  }
}

function ingestExecutionReportFile(doc, filePath, base, collector) {
  const sha = nonEmptyString(doc.candidate?.sha);
  const lc = sha ? collector.localCorpusStates.get(sha) : null;
  const isLocalCorpus = base.endsWith(CONE_REPORT_SUFFIX) ||
    path.basename(path.dirname(filePath)) === LOCAL_CORPUS_DIR;
  ingestExecutionReportObject(doc, {
    source: filePath,
    surface: isLocalCorpus ? EXECUTION_SURFACE.LOCAL_CORPUS : EXECUTION_SURFACE.PUBLICATION,
    superseded: lc?.superseded === true, claimedGreen: lc?.claimedGreen,
  }, collector);
}

function ingestJsonFile(filePath, base, collector) {
  const doc = readJsonSafe(filePath);
  if (!isPlainObject(doc)) return;
  if (doc.schema === EXECUTION_REPORT_SCHEMA) {
    ingestExecutionReportFile(doc, filePath, base, collector);
  } else if (doc.schema === TEST_RECEIPT_SCHEMA) {
    ingestTestReceipt(doc, filePath, collector);
  } else if (doc.manifest && Array.isArray(doc.commands)) {
    ingestAcceptanceReport(doc, filePath, collector);
  } else if (LOCAL_CORPUS_STATE_FILE.test(base) && typeof doc.state === 'string') {
    ingestLocalCorpusState(doc, filePath, collector);
  }
}

function ingestSingleFile(filePath, collector) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
  const base = path.basename(filePath);
  if (base === LOG_FILENAME) {
    ingestQuestLog(filePath, collector);
  } else if (base.endsWith(NDJSON_SUFFIX)) {
    const first = readNdjsonLines(filePath)[0];
    if (first?.schema === CENSUS_EVENT_SCHEMA) ingestCensusJournal(filePath, collector);
    else ingestSectionsFile(filePath, collector);
  } else if (base.endsWith(JSON_SUFFIX)) {
    ingestJsonFile(filePath, base, collector);
  }
}

function fileIngestPriority(filePath) {
  const base = path.basename(filePath);
  if (base === CENSUS_JOURNAL_PREVIOUS) return PRIORITIES.PREVIOUS_JOURNAL;
  if (LOCAL_CORPUS_STATE_FILE.test(base)) return PRIORITIES.CORPUS_STATE;
  if (base.endsWith(CONE_REPORT_SUFFIX)) return PRIORITIES.CONE_REPORT;
  return PRIORITIES.OTHER;
}

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (entry.isFile() && predicate(entry.name)) out.push(full);
  }
  return out;
}

function discoverGitCommonFiles(cwd, git, files) {
  const commonRes = git([...GIT_COMMON_DIR_ARGS], {
    cwd, encoding: UTF8, env: gitProcessEnvironment(), stdio: [...GIT_STDIO],
  });
  const raw = commonRes?.status === EXIT_SUCCESS ? commonRes.stdout.trim() : '';
  if (!raw) return;
  const common = path.resolve(cwd, raw);
  const lcDir = path.join(common, LOCAL_CORPUS_DIR);
  walkFiles(lcDir, (n) => LOCAL_CORPUS_STATE_FILE.test(n), files);
  walkFiles(lcDir, (n) => n.endsWith(REPORT_SUFFIX) || n.endsWith(CONE_REPORT_SUFFIX), files);
  walkFiles(path.join(common, RETENTION_DIR), (n) => n === EXECUTION_REPORT_NAME, files);
}

function discoverDefaultInputFiles(cwd, env, git) {
  const files = [];
  const journal = resolveCensusJournalPath(cwd, env);
  if (journal) {
    const prev = path.join(path.dirname(journal), CENSUS_JOURNAL_PREVIOUS);
    if (fs.existsSync(prev)) files.push(prev);
    if (fs.existsSync(journal)) files.push(journal);
  }
  for (const rel of [EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_PATH]) {
    const full = path.join(cwd, rel);
    if (fs.existsSync(full)) files.push(full);
  }
  discoverGitCommonFiles(cwd, git, files);
  walkFiles(path.join(cwd, ACCEPTANCE_DIR), (n) => n.endsWith(REPORT_SUFFIX), files);
  walkFiles(path.join(cwd, PUSH_GATE_DIR), (n) => n.endsWith(REPORT_SUFFIX), files);
  walkFiles(path.join(cwd, QUESTS_DIR), (n) => n === LOG_FILENAME || n.endsWith(RECEIPT_SUFFIX),
    files);
  walkFiles(path.join(cwd, EVIDENCE_DIR), (n) => n.endsWith(RECEIPT_SUFFIX), files);
  return [...new Set(files)];
}

function mergeDuplicateObservation(prev, obs) {
  if (prev.durationMs === null && obs.durationMs !== null) prev.durationMs = obs.durationMs;
  if (prev.cpuMs === null && obs.cpuMs !== null) prev.cpuMs = obs.cpuMs;
  if (prev.obligations.includes(PROOF_OBLIGATION.UNCLASSIFIED_DIRECT) &&
      !obs.obligations.includes(PROOF_OBLIGATION.UNCLASSIFIED_DIRECT)) {
    prev.obligations = obs.obligations;
  }
}

function createCollector() {
  const observations = [];
  const byDedup = new Map();
  const invocationWalls = new Map();
  return {
    observations, reuseClaims: [], reportRecords: [], verifications: [],
    localCorpusStates: new Map(), invocationWalls,
    recordInvocationWall(invocationId, ms) {
      if (ms > (invocationWalls.get(invocationId) ?? 0)) invocationWalls.set(invocationId, ms);
    },
    addObservation(obs) {
      if (obs.dedupKey && byDedup.has(obs.dedupKey)) {
        mergeDuplicateObservation(byDedup.get(obs.dedupKey), obs);
        return;
      }
      const indexed = {...obs, order: observations.length};
      observations.push(indexed);
      if (obs.dedupKey) byDedup.set(obs.dedupKey, indexed);
    },
  };
}

function parseSinceMs(since) {
  if (!since) return null;
  const rel = RELATIVE_DURATION.exec(String(since).trim());
  if (rel) return Date.now() - Number(rel[1]) * MS_PER_UNIT[rel[2]];
  const parsed = Date.parse(String(since));
  if (!Number.isFinite(parsed)) throw new Error(`${INVALID_SINCE_PREFIX}${since}`);
  return parsed;
}

function rangeCommitSet(cwd, range, git) {
  if (!range) return null;
  const res = git([...GIT_REV_LIST_ARGS, range], {
    cwd, encoding: UTF8, env: gitProcessEnvironment(), stdio: [...GIT_STDIO],
  });
  if (res?.status !== EXIT_SUCCESS) throw new Error(`${INVALID_RANGE_PREFIX}${range}`);
  return new Set(String(res.stdout || '').split(NEWLINE).map((l) => l.trim()).filter(Boolean));
}

function matchesFilters(obs, {sha, commits, sinceMs, surface}) {
  if (sha && obs.sha !== sha) return false;
  if (commits && (!obs.sha || !commits.has(obs.sha))) return false;
  if (surface && obs.surface !== surface) return false;
  if (sinceMs !== null) {
    const ts = obs.timestamp ? Date.parse(obs.timestamp) : Number.NaN;
    if (!Number.isFinite(ts) || ts < sinceMs) return false;
  }
  return true;
}

function compareChronological(left, right) {
  const lTs = left.timestamp ? Date.parse(left.timestamp) : Number.NaN;
  const rTs = right.timestamp ? Date.parse(right.timestamp) : Number.NaN;
  if (Number.isFinite(lTs) && Number.isFinite(rTs) && lTs !== rTs) return lTs - rTs;
  return left.order - right.order;
}

function ingestExecutionObservations(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const git = options.git ?? spawnGit;
  const explicitInputs = Array.isArray(options.inputs) ? options.inputs : [];
  const includeDefaults = options.includeDefaultSources ?? explicitInputs.length === 0;
  const files = [
    ...(includeDefaults ? discoverDefaultInputFiles(cwd, env, git) : []),
    ...explicitInputs.flatMap((entry) => {
      const resolved = path.resolve(cwd, entry);
      if (!fs.existsSync(resolved)) throw new Error(`${INPUT_NOT_FOUND_PREFIX}${entry}`);
      return fs.statSync(resolved).isDirectory() ? walkFiles(resolved, () => true) : [resolved];
    }),
  ];
  const orderedFiles = [...files].sort(
    (left, right) => fileIngestPriority(left) - fileIngestPriority(right));
  const collector = createCollector();
  for (const file of orderedFiles) ingestSingleFile(file, collector);
  const filterSpec = {
    sha: nonEmptyString(options.sha),
    commits: rangeCommitSet(cwd, nonEmptyString(options.range), git),
    sinceMs: parseSinceMs(options.since),
    surface: nonEmptyString(options.surface),
  };
  const observations = collector.observations
    .filter((obs) => matchesFilters(obs, filterSpec))
    .sort(compareChronological);
  return {
    observations, reuseClaims: collector.reuseClaims, reportRecords: collector.reportRecords,
    verifications: collector.verifications, invocationWalls: collector.invocationWalls,
    sources: files,
  };
}

export {
  canonicalItemKey, ingestExecutionObservations, isNonPassAttempt, isPlainObject,
  isQualifyingPass, isTestItemKind, nonEmptyString,
};
