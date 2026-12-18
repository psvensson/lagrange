#!/usr/bin/env node

// Narrowly classified fail-closed validator for append-only research archive
// pushes under `data/tidb-comparison/gcp-research-*`.
//
// Zero external dependencies (Node built-ins only) so both `.githooks/pre-push`
// and `.github/workflows/ci.yml` can classify and validate research archives
// before installing toolchains or running unrelated product proof stages.
//
// Exit codes:
//   0 (ADMITTED): Pure linear append-only research archive push verified
//                 end-to-end. Mints NO product proof receipt and admits NO
//                 observations to the published comparative store.
//   1 (REFUSED):  Pure linear research-archive push that violated immutability,
//                 file mode, naming, size, redaction, schema, provenance,
//                 digest, count, or failure-preservation rules.
//   2 (NOT_RESEARCH_ARCHIVE): Range touches non-research paths, contains merge
//                 commits, or is not a fast-forward descendant of base; caller
//                 must run the ordinary full proof gate.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {isDirectExecution} from '../entrypoint-identity.js';
import {GIT_OUTPUT_BOUND, spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  COMMIT_SHA_PATTERN,
  RESEARCH_ARCHIVE_EXIT,
  RESEARCH_ARCHIVE_PREFIX,
  RESEARCH_ARCHIVE_VERDICT,
} from './validate-research-archive-constants.js';
import {
  classifyResearchPath,
  crossCheckPrefixGroup,
  scanRedaction,
  validateArchiveTextPayload,
} from './validate-research-archive-payloads.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const bufferIncludes = Function.call.bind(Buffer.prototype.includes);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const {isBuffer} = Buffer;
const {isFinite: isFiniteNumber} = Number;
const {stringify: stringifyJson} = JSON;

export {
  RESEARCH_ARCHIVE_EXIT,
  RESEARCH_ARCHIVE_VERDICT,
};

const REQUIRED_FILE_MODE = '100644';
const REQUIRED_DIFF_STATUS = 'A';
const KIB = 1024;
const MIB = KIB * KIB;
const DEFAULT_MAX_FILE_BYTES = 64 * MIB;
const DEFAULT_MAX_TOTAL_BYTES = 256 * MIB;

const ZERO = 0;
const ONE = 1;
const TWO = 2;
const MIN_DIFF_HEADER_PARTS = 5;
const SHORT_SHA_LEN = 9;
const JSON_INDENT = 2;
const NUL_BYTE = 0;
const LINEAR_PARENT_TOKENS_MAX = 2;

const NUL = '\0';
const NEWLINE = '\n';
const EMPTY = '';
const SPACE = ' ';
const COLON = ':';
const COMMA = ',';
const SEMI_SEP = '; ';
const UTF8 = 'utf8';
const SHA256 = 'sha256';
const HEX = 'hex';
const TYPE_STRING = 'string';
const STATUS_RENAME = 'R';
const STATUS_COPY = 'C';
const DEFAULT_HEAD = 'HEAD';
const TRUE_TEXT = 'true';
const FALSE_TEXT = 'false';
const NET_DIFF_LABEL = 'net-diff';
const COMMIT_LABEL_PREFIX = 'commit ';
const COMMIT_REF_SUFFIX = '^{commit}';

const GIT_FLAG = Object.freeze({
  C_DIR: '-C',
  REV_PARSE: 'rev-parse',
  VERIFY: '--verify',
  QUIET: '--quiet',
  MERGE_BASE: 'merge-base',
  IS_ANCESTOR: '--is-ancestor',
  DIFF: 'diff',
  RAW: '--raw',
  NO_RENAMES: '--no-renames',
  Z_SEP: '-z',
  REV_LIST: 'rev-list',
  PARENTS: '--parents',
  DIFF_TREE: 'diff-tree',
  ROOT_COMMIT: '--root',
  NO_COMMIT_ID: '--no-commit-id',
  RECURSIVE: '-r',
  CAT_FILE: 'cat-file',
  EXISTS: '-e',
  SIZE: '-s',
  BLOB: 'blob',
  RANGE_DOTS: '..',
});

const CLI_FLAG = Object.freeze({
  ROOT: '--root',
  BASE: '--base',
  HEAD: '--head',
  GITHUB_OUTPUT: '--github-output',
  JSON: '--json',
});

const REASON = Object.freeze({
  UNRESOLVABLE_RANGE: 'unresolvable-base-or-head-commit',
  NOT_ANCESTOR: 'base-is-not-ancestor-of-head',
  MERGE_COMMIT_IN_RANGE: 'merge-commit-in-range',
  NET_DIFF_FAILED: 'failed to compute net git diff',
  EMPTY_RANGE: 'empty-range',
  COMMIT_INSPECT_FAILED: 'failed to inspect commits in range',
  NON_RESEARCH_PATHS: 'contains-non-research-paths',
});

const MSG = Object.freeze({
  FORBIDDEN_STATUS_A: ': status ',
  FORBIDDEN_STATUS_B: ' forbidden (append-only A required)',
  FORBIDDEN_MODE_A: ': mode ',
  FORBIDDEN_MODE_B: ' forbidden (regular 100644 file required)',
  BAD_FILENAME: ': filename does not match permitted research archive schema',
  EXISTS_AT_BASE_A: ': already exists at base ',
  EXISTS_AT_BASE_B: ' (immutable history)',
  UNREADABLE_BLOB: ': unable to read committed blob at ',
  EMPTY_FILE: ': archive file is empty',
  EXCEEDS_MAX_FILE_A: ': exceeds max file size (',
  EXCEEDS_MAX_FILE_B: ' > ',
  CLOSE_PAREN: ')',
  BINARY_BYTES: ': contains NUL/binary bytes',
  EXCEEDS_TOTAL_A: 'total archive size exceeds limit (',
  GH_IS_ARCHIVE: 'research_archive_only=',
  GH_VERDICT: 'research_archive_verdict=',
  GH_FILES: 'research_archive_files=',
  OUT_ADMITTED_A: 'research-archive-push: ADMITTED (',
  OUT_ADMITTED_B: ' file(s), ',
  OUT_ADMITTED_C: ' bytes, campaigns=',
  OUT_ADMITTED_D: ', productProofMinted=false)',
  OUT_REFUSED_A: 'research-archive-push: REFUSED (',
  OUT_ORDINARY_A: 'research-archive-push: ordinary gate required (',
  OUT_ORDINARY_B: ')',
});

function runGit(root, args, {encoding = UTF8, bound = GIT_OUTPUT_BOUND.COMMAND} = {}) {
  const opts = {env: gitProcessEnvironment(), bound};
  if (encoding) opts.encoding = encoding;
  return spawnGit([GIT_FLAG.C_DIR, root, ...args], opts);
}

function resolveCommitSha(root, ref) {
  if (typeof ref !== TYPE_STRING || stringTrim(ref) === EMPTY) return null;
  const result = runGit(
    root,
    [GIT_FLAG.REV_PARSE, GIT_FLAG.VERIFY, GIT_FLAG.QUIET, `${ref}${COMMIT_REF_SUFFIX}`],
  );
  if (result.status !== ZERO) return null;
  const sha = stringTrim(String(result.stdout || EMPTY));
  return COMMIT_SHA_PATTERN.test(sha) ? sha : null;
}

function isAncestorCommit(root, ancestor, descendant) {
  const args = [GIT_FLAG.MERGE_BASE, GIT_FLAG.IS_ANCESTOR, ancestor, descendant];
  return runGit(root, args).status === ZERO;
}

function parseRawDiffZ(stdout) {
  if (!stdout) return [];
  const tokens = stringSplit(stdout, NUL);
  const entries = [];
  for (let index = ZERO; index < tokens.length; index += ONE) {
    const header = tokens[index];
    if (!header || !stringStartsWith(header, COLON)) continue;
    const parts = stringSplit(header.slice(ONE), SPACE);
    if (parts.length < MIN_DIFF_HEADER_PARTS) continue;
    const [oldMode, newMode, oldBlob, newBlob, statusToken] = parts;
    const status = statusToken[ZERO];
    index += ONE;
    const filePath = tokens[index] || EMPTY;
    let secondPath = null;
    if (status === STATUS_RENAME || status === STATUS_COPY) {
      index += ONE;
      secondPath = tokens[index] || EMPTY;
    }
    entries.push({
      oldMode, newMode, oldBlob, newBlob, status, statusToken, path: filePath, secondPath,
    });
  }
  return entries;
}

function listDiffEntries(root, baseSha, headSha) {
  const args = [GIT_FLAG.DIFF, GIT_FLAG.RAW, GIT_FLAG.NO_RENAMES, GIT_FLAG.Z_SEP, baseSha, headSha];
  const result = runGit(root, args);
  if (result.status !== ZERO) return {ok: false, entries: []};
  return {ok: true, entries: parseRawDiffZ(String(result.stdout || EMPTY))};
}

function listCommitDiffEntries(root, baseSha, headSha) {
  const revList = runGit(
    root,
    [GIT_FLAG.REV_LIST, GIT_FLAG.PARENTS, `${baseSha}${GIT_FLAG.RANGE_DOTS}${headSha}`],
  );
  if (revList.status !== ZERO) return {ok: false, hasMergeCommit: false, commits: []};
  const rawLines = stringTrim(String(revList.stdout || EMPTY));
  const lines = arrayFilter(stringSplit(rawLines, NEWLINE), Boolean);
  const commits = [];
  for (const line of lines) {
    const tokens = arrayFilter(stringSplit(line, SPACE), Boolean);
    if (tokens.length > LINEAR_PARENT_TOKENS_MAX) {
      return {ok: true, hasMergeCommit: true, commits: []};
    }
    const sha = tokens[ZERO];
    const args = [
      GIT_FLAG.DIFF_TREE, GIT_FLAG.ROOT_COMMIT, GIT_FLAG.NO_COMMIT_ID, GIT_FLAG.RECURSIVE,
      GIT_FLAG.RAW, GIT_FLAG.NO_RENAMES, GIT_FLAG.Z_SEP, sha,
    ];
    const diff = runGit(root, args);
    if (diff.status !== ZERO) return {ok: false, hasMergeCommit: false, commits: []};
    commits.push({sha, entries: parseRawDiffZ(String(diff.stdout || EMPTY))});
  }
  return {ok: true, hasMergeCommit: false, commits};
}

function blobExistsAtRef(root, ref, filePath) {
  const args = [GIT_FLAG.CAT_FILE, GIT_FLAG.EXISTS, `${ref}${COLON}${filePath}`];
  return runGit(root, args).status === ZERO;
}

function readBlobSize(root, ref, filePath) {
  const result = runGit(root, [GIT_FLAG.CAT_FILE, GIT_FLAG.SIZE, `${ref}${COLON}${filePath}`]);
  if (result.status !== ZERO) return null;
  const size = Number(stringTrim(String(result.stdout || EMPTY)));
  return isFiniteNumber(size) && size >= ZERO ? size : null;
}

function readBlobBytes(root, ref, filePath) {
  const result = runGit(
    root,
    [GIT_FLAG.CAT_FILE, GIT_FLAG.BLOB, `${ref}${COLON}${filePath}`],
    {encoding: null},
  );
  if (result.status !== ZERO || !isBuffer(result.stdout)) return null;
  return result.stdout;
}

function collectNonResearchEntries(entries, nonResearchPaths) {
  for (const entry of entries) {
    if (entry.path && !stringStartsWith(entry.path, RESEARCH_ARCHIVE_PREFIX)) {
      nonResearchPaths.add(entry.path);
    }
    if (entry.secondPath && !stringStartsWith(entry.secondPath, RESEARCH_ARCHIVE_PREFIX)) {
      nonResearchPaths.add(entry.secondPath);
    }
  }
}

function inspectRangeShape(root, baseSha, headSha) {
  const net = listDiffEntries(root, baseSha, headSha);
  if (!net.ok) return {ok: false, hasMergeCommit: false, error: REASON.NET_DIFF_FAILED};
  const perCommit = listCommitDiffEntries(root, baseSha, headSha);
  if (!perCommit.ok) return {ok: false, hasMergeCommit: false, error: REASON.COMMIT_INSPECT_FAILED};
  if (perCommit.hasMergeCommit) {
    return {ok: false, hasMergeCommit: true, error: REASON.MERGE_COMMIT_IN_RANGE};
  }
  if (net.entries.length === ZERO && perCommit.commits.length === ZERO) {
    return {ok: false, hasMergeCommit: false, error: REASON.EMPTY_RANGE};
  }
  const nonResearchPaths = new Set();
  collectNonResearchEntries(net.entries, nonResearchPaths);
  for (const commit of perCommit.commits) {
    collectNonResearchEntries(commit.entries, nonResearchPaths);
  }
  return {
    ok: true,
    hasMergeCommit: false,
    netEntries: net.entries,
    commits: perCommit.commits,
    nonResearchPaths: [...nonResearchPaths].sort(),
  };
}

function validateDiffEntry(label, entry, violations) {
  if (entry.status !== REQUIRED_DIFF_STATUS) {
    violations.push(
      `${label}${SPACE}${entry.path}${MSG.FORBIDDEN_STATUS_A}` +
      `${entry.statusToken}${MSG.FORBIDDEN_STATUS_B}`,
    );
  }
  if (entry.newMode !== REQUIRED_FILE_MODE) {
    violations.push(
      `${label}${SPACE}${entry.path}${MSG.FORBIDDEN_MODE_A}` +
      `${entry.newMode}${MSG.FORBIDDEN_MODE_B}`,
    );
  }
  if (!classifyResearchPath(entry.path).matched) {
    violations.push(`${label}${SPACE}${entry.path}${MSG.BAD_FILENAME}`);
  }
}

function validateDiffImmutability(root, baseSha, netEntries, commits, violations) {
  const shortBase = baseSha.slice(ZERO, SHORT_SHA_LEN);
  const checkNotAtBase = (filePath) => {
    if (blobExistsAtRef(root, baseSha, filePath)) {
      violations.push(`${filePath}${MSG.EXISTS_AT_BASE_A}${shortBase}${MSG.EXISTS_AT_BASE_B}`);
    }
  };
  for (const entry of netEntries) {
    validateDiffEntry(NET_DIFF_LABEL, entry, violations);
    checkNotAtBase(entry.path);
  }
  for (const commit of commits) {
    const label = `${COMMIT_LABEL_PREFIX}${commit.sha.slice(ZERO, SHORT_SHA_LEN)}`;
    for (const entry of commit.entries) {
      validateDiffEntry(label, entry, violations);
      checkNotAtBase(entry.path);
    }
  }
}

function readCheckedBlob(root, headSha, filePath, maxFileBytes, violations) {
  const size = readBlobSize(root, headSha, filePath);
  if (size === null) {
    violations.push(`${filePath}${MSG.UNREADABLE_BLOB}${headSha.slice(ZERO, SHORT_SHA_LEN)}`);
    return {ok: false, bytes: null};
  }
  if (size === ZERO) {
    violations.push(`${filePath}${MSG.EMPTY_FILE}`);
    return {ok: false, bytes: null};
  }
  if (size > maxFileBytes) {
    violations.push(
      `${filePath}${MSG.EXCEEDS_MAX_FILE_A}${size}${MSG.EXCEEDS_MAX_FILE_B}` +
      `${maxFileBytes}${MSG.CLOSE_PAREN}`,
    );
    return {ok: false, bytes: null};
  }
  const bytes = readBlobBytes(root, headSha, filePath);
  if (bytes === null) {
    violations.push(`${filePath}${MSG.UNREADABLE_BLOB}${headSha.slice(ZERO, SHORT_SHA_LEN)}`);
    return {ok: false, bytes: null};
  }
  if (bufferIncludes(bytes, NUL_BYTE)) {
    violations.push(`${filePath}${MSG.BINARY_BYTES}`);
    return {ok: false, bytes: null};
  }
  return {ok: true, bytes};
}

function validateArchiveFile(root, headSha, entry, maxFileBytes, groups, violations) {
  const classified = classifyResearchPath(entry.path);
  if (!classified.matched) return {included: false, record: null};
  const blob = readCheckedBlob(root, headSha, entry.path, maxFileBytes, violations);
  if (!blob.ok) return {included: false, record: null};
  const text = blob.bytes.toString(UTF8);
  scanRedaction(text, entry.path, violations);
  const sha256 = createHash(SHA256).update(blob.bytes).digest(HEX);
  if (!groups.has(classified.prefix)) groups.set(classified.prefix, {});
  const group = groups.get(classified.prefix);
  const campaignId = validateArchiveTextPayload(
    entry.path, classified.kind, text, group, violations,
  );
  return {
    included: true,
    record: {
      path: entry.path,
      kind: classified.kind,
      bytes: blob.bytes.length,
      sha256,
      campaignId,
    },
  };
}

function buildResult(verdict, exitCode, details) {
  return {
    verdict,
    exitCode,
    productProofMinted: false,
    admittedToPublishedStore: false,
    ...details,
  };
}

function validatePureResearchRange(root, baseSha, headSha, shape, maxFileBytes, maxTotalBytes) {
  const violations = [];
  validateDiffImmutability(root, baseSha, shape.netEntries, shape.commits, violations);
  const groups = new Map();
  const files = [];
  let totalBytes = ZERO;
  for (const entry of shape.netEntries) {
    if (entry.status !== REQUIRED_DIFF_STATUS || entry.newMode !== REQUIRED_FILE_MODE) continue;
    const outcome = validateArchiveFile(root, headSha, entry, maxFileBytes, groups, violations);
    if (outcome.included) {
      files.push(outcome.record);
      totalBytes += outcome.record.bytes;
    }
  }
  if (files.length === ZERO && violations.length === ZERO) {
    violations.push(REASON.EMPTY_RANGE);
  }
  if (totalBytes > maxTotalBytes) {
    violations.push(
      `${MSG.EXCEEDS_TOTAL_A}${totalBytes}${MSG.EXCEEDS_MAX_FILE_B}` +
      `${maxTotalBytes}${MSG.CLOSE_PAREN}`,
    );
  }
  for (const [prefix, group] of groups.entries()) {
    crossCheckPrefixGroup(prefix, group, violations);
  }
  if (violations.length > ZERO) {
    return buildResult(RESEARCH_ARCHIVE_VERDICT.REFUSED, RESEARCH_ARCHIVE_EXIT.REFUSED, {
      base: baseSha, head: headSha, fileCount: files.length, totalBytes, reasons: violations,
    });
  }
  return buildResult(RESEARCH_ARCHIVE_VERDICT.ADMITTED, RESEARCH_ARCHIVE_EXIT.ADMITTED, {
    base: baseSha,
    head: headSha,
    fileCount: files.length,
    totalBytes,
    files,
    campaigns: [...groups.keys()].sort(),
    reasons: [],
  });
}

/**
 * Classify and validate whether `base..head` is a pure, valid linear
 * append-only research archive push.
 * @param {Object} options
 * @param {string} [options.root]
 * @param {string} options.base
 * @param {string} options.head
 * @param {number} [options.maxFileBytes]
 * @param {number} [options.maxTotalBytes]
 * @return {Object}
 */
export function classifyAndValidateResearchArchivePush({
  root = process.cwd(),
  base,
  head,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
} = {}) {
  const baseSha = resolveCommitSha(root, base);
  const headSha = resolveCommitSha(root, head);
  if (!baseSha || !headSha) {
    return buildResult(RESEARCH_ARCHIVE_VERDICT.REFUSED, RESEARCH_ARCHIVE_EXIT.REFUSED, {
      reasons: [REASON.UNRESOLVABLE_RANGE],
    });
  }
  // Non-fast-forward PRs (e.g. un-rebased PR branches on CI) are never
  // eligible for the narrow archive shortcut and fall through to the ordinary gate.
  if (!isAncestorCommit(root, baseSha, headSha)) {
    return buildResult(
      RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE,
      RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE,
      {base: baseSha, head: headSha, otherPaths: [], reasons: [REASON.NOT_ANCESTOR]},
    );
  }
  const shape = inspectRangeShape(root, baseSha, headSha);
  if (shape.hasMergeCommit) {
    return buildResult(
      RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE,
      RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE,
      {base: baseSha, head: headSha, otherPaths: [], reasons: [REASON.MERGE_COMMIT_IN_RANGE]},
    );
  }
  if (!shape.ok) {
    return buildResult(RESEARCH_ARCHIVE_VERDICT.REFUSED, RESEARCH_ARCHIVE_EXIT.REFUSED, {
      base: baseSha, head: headSha, reasons: [shape.error],
    });
  }
  if (shape.nonResearchPaths.length > ZERO) {
    return buildResult(
      RESEARCH_ARCHIVE_VERDICT.NOT_RESEARCH_ARCHIVE,
      RESEARCH_ARCHIVE_EXIT.NOT_RESEARCH_ARCHIVE,
      {
        base: baseSha,
        head: headSha,
        otherPaths: shape.nonResearchPaths,
        reasons: [REASON.NON_RESEARCH_PATHS],
      },
    );
  }
  return validatePureResearchRange(root, baseSha, headSha, shape, maxFileBytes, maxTotalBytes);
}

function parseCliArgs(argv) {
  const parsed = {
    root: process.cwd(), base: null, head: DEFAULT_HEAD, json: false, githubOutput: null,
  };
  for (let index = ZERO; index < argv.length; index += ONE) {
    const token = argv[index];
    if (token === CLI_FLAG.ROOT) {
      index += ONE;
      parsed.root = path.resolve(argv[index] || EMPTY);
    } else if (token === CLI_FLAG.BASE) {
      index += ONE;
      parsed.base = argv[index] || null;
    } else if (token === CLI_FLAG.HEAD) {
      index += ONE;
      parsed.head = argv[index] || null;
    } else if (token === CLI_FLAG.GITHUB_OUTPUT) {
      index += ONE;
      parsed.githubOutput = argv[index] || null;
    } else if (token === CLI_FLAG.JSON) {
      parsed.json = true;
    }
  }
  return parsed;
}

function writeGithubOutputs(outputFile, result) {
  if (!outputFile) return;
  const isArchive = result.verdict === RESEARCH_ARCHIVE_VERDICT.ADMITTED ? TRUE_TEXT : FALSE_TEXT;
  const lines = [
    `${MSG.GH_IS_ARCHIVE}${isArchive}`,
    `${MSG.GH_VERDICT}${result.verdict}`,
    `${MSG.GH_FILES}${result.fileCount ?? ZERO}`,
  ];
  fs.appendFileSync(outputFile, `${lines.join(NEWLINE)}${NEWLINE}`, UTF8);
}

function formatSummaryLine(result) {
  if (result.verdict === RESEARCH_ARCHIVE_VERDICT.ADMITTED) {
    return {
      stream: process.stdout,
      line: `${MSG.OUT_ADMITTED_A}${result.fileCount}${MSG.OUT_ADMITTED_B}${result.totalBytes}` +
        `${MSG.OUT_ADMITTED_C}${result.campaigns.join(COMMA)}${MSG.OUT_ADMITTED_D}${NEWLINE}`,
    };
  }
  if (result.verdict === RESEARCH_ARCHIVE_VERDICT.REFUSED) {
    return {
      stream: process.stderr,
      line: `${MSG.OUT_REFUSED_A}${result.reasons.join(SEMI_SEP)}${MSG.CLOSE_PAREN}${NEWLINE}`,
    };
  }
  const detail = result.reasons.join(SEMI_SEP);
  return {
    stream: process.stdout,
    line: `${MSG.OUT_ORDINARY_A}${detail}${MSG.OUT_ORDINARY_B}${NEWLINE}`,
  };
}

function main() {
  const options = parseCliArgs(process.argv.slice(TWO));
  const result = classifyAndValidateResearchArchivePush(options);
  writeGithubOutputs(options.githubOutput, result);
  if (options.json) {
    process.stdout.write(`${stringifyJson(result, null, JSON_INDENT)}${NEWLINE}`);
  } else {
    const formatted = formatSummaryLine(result);
    formatted.stream.write(formatted.line);
  }
  process.exitCode = result.exitCode;
}

if (isDirectExecution(import.meta.url, process.argv[ONE])) main();
