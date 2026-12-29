// Committed-only single-quest handoff export (`board --id <id> --handoff --json`)
// and strict validator for the `lagrange-quest-handoff/v1` exchange contract.
// Reads exclusively regular Git blobs at one captured 40-char commit revision;
// never inspects dirty working-tree bytes and never infers publication.

import crypto from 'node:crypto';
import {TextDecoder} from 'node:util';

import {spawnGit} from '../checks/git-invocation.js';
import {
  DIGEST_PATTERN, ID_PATTERN, LOG_FILE, NEXT_OWNERS, QUESTS_DIR, QUEST_FILE,
  QUEST_STATUS, SHA_PATTERN, isPlainObject, questProblems,
} from './schema.js';
import {questState} from './store.js';

const TEXT_ENCODING = 'utf8';
const UTF8_LABEL = 'utf-8';
const UTF8_DECODER = new TextDecoder(UTF8_LABEL, {fatal: true});
const LINE_SEPARATOR = '\n';
const NUL = '\0';
const TAB = '\t';
const SPACE = ' ';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const JSON_INDENT = 2;
const HANDOFF_PROTOCOL = 'lagrange-quest-handoff/v1';
const HANDOFF_REPOSITORY = 'psvensson/lagrange';
const HANDOFF_PUBLICATION = 'unassessed';
const HANDOFF_MAX_UTF8_BYTES = 4096;
const HANDOFF_KEYS = Object.freeze([
  'protocol',
  'repository',
  'revision',
  'questId',
  'questSha256',
  'logSha256',
  'status',
  'preparedDigest',
  'nextOwner',
  'publication',
]);
const HANDOFF_STATUSES = Object.freeze([
  QUEST_STATUS.OPEN,
  QUEST_STATUS.BLOCKED,
  QUEST_STATUS.PREPARED,
  QUEST_STATUS.SOLVED,
  QUEST_STATUS.EXHAUSTED,
  QUEST_STATUS.SUPERSEDED,
]);
const DEFAULT_REVISION = 'HEAD';
const COMMIT_SUFFIX = '^{commit}';
const GIT_REV_PARSE = Object.freeze(['rev-parse', '--verify']);
const GIT_LS_TREE = Object.freeze(['ls-tree', '-z']);
const GIT_CAT_BLOB = Object.freeze(['cat-file', 'blob']);
const END_OPTIONS = '--';
const REGULAR_BLOB_MODES = Object.freeze(['100644', '100755']);
const BLOB_TYPE = 'blob';
const PROBLEM_SEPARATOR = '; ';
const ESCAPE_CHAR = '\\';
const QUOTE_CHAR = '"';
const UNICODE_ESCAPE = 'u';
const OPEN_BRACE = '{';
const CLOSE_BRACE = '}';
const OPEN_BRACKET = '[';
const CLOSE_BRACKET = ']';
const COLON_CHAR = ':';
const COMMA_CHAR = ',';
const HEX_DIGIT_COUNT = 4;
const WHITESPACE_PATTERN = /[\t\n\r ]/u;
const NUMBER_TOKEN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;
const LITERAL_TRUE = 'true';
const LITERAL_FALSE = 'false';
const LITERAL_NULL = 'null';
const LITERAL_TOKENS = Object.freeze([
  {token: LITERAL_TRUE, value: true},
  {token: LITERAL_FALSE, value: false},
  {token: LITERAL_NULL, value: null},
]);
const PARSE_ERROR = Object.freeze({
  UNTERMINATED_ESCAPE: 'unterminated escape',
  UNTERMINATED_STRING: 'unterminated string',
  EXPECTED_KEY: 'expected object key string',
  EXPECTED_COLON: 'expected colon after object key',
  EXPECTED_OBJ_DELIM: 'expected comma or closing brace',
  UNTERMINATED_OBJECT: 'unterminated object',
  EXPECTED_ARR_DELIM: 'expected comma or closing bracket',
  UNTERMINATED_ARRAY: 'unterminated array',
  UNEXPECTED_EOF: 'unexpected end of JSON',
  INPUT_NOT_STRING: 'JSON input must be a string',
  TRAILING_CONTENT: 'unexpected trailing JSON content',
});
const MESSAGE = Object.freeze({
  INVALID_ID: 'handoff: invalid quest id',
  BAD_REVISION: 'handoff: could not resolve committed revision',
  LS_TREE_FAILED: 'handoff: could not read committed tree',
  CAT_FILE_FAILED: 'handoff: could not read committed blob',
  MISSING_QUEST: 'handoff: committed quest.json is missing at revision',
  MISSING_LOG: 'handoff: committed log.ndjson is missing at revision',
  UNCERTAIN_LOG: 'handoff: committed log has integrity or version uncertainty',
  NOT_REGULAR_BLOB: 'handoff: committed source must be a regular Git blob (symlinks refused)',
  INVALID_JSON: 'handoff: malformed or duplicate-key JSON',
  INVALID_UTF8_SIZE: 'handoff: serialized payload exceeds 4096 UTF-8 bytes',
  INVALID_OBJECT: 'handoff: payload must be a plain JSON object',
  EXACT_KEYS: 'handoff: payload must contain the exact ten lagrange-quest-handoff/v1 keys',
  INVALID_PROTOCOL: 'handoff: unsupported protocol version',
  INVALID_REPOSITORY: 'handoff: repository must be psvensson/lagrange',
  INVALID_REVISION: 'handoff: revision must be a 40-character lowercase hex commit SHA',
  INVALID_QUEST_ID: 'handoff: questId must be a canonical kebab-case slug',
  INVALID_SHA256: 'handoff: questSha256 and logSha256 must be 64-character lowercase hex digests',
  INVALID_STATUS: 'handoff: status is not a valid Solver quest status',
  INVALID_PREPARED_DIGEST: 'handoff: preparedDigest violates status contract',
  INVALID_NEXT_OWNER: 'handoff: nextOwner violates status contract',
  INVALID_PUBLICATION: 'handoff: publication must be literal unassessed',
  SEALED_AT_MISMATCH: 'handoff: committed quest.json sealedAt disagrees with sealed log entry',
  DONE_WHEN_MISMATCH: 'handoff: committed quest.json doneWhen disagrees with sealed log entry',
  PREPARED_DIGEST_MISSING:
    'handoff: committed prepared quest lacks a valid 64-hex prepared.contentDigest',
  BLOCKED_PREPARED_DIGEST_MISSING:
    'handoff: committed blocked quest with prepared record lacks a valid 64-hex prepared.contentDigest',
  BLOCKED_NEXT_OWNER_MISSING: 'handoff: committed blocked quest lacks a valid nextOwner',
});

function defaultRefuse(message) {
  throw new Error(message);
}

function sha256Buffer(buffer) {
  return crypto.createHash(HASH_ALGORITHM).update(buffer).digest(HASH_ENCODING);
}

function skipWhitespace(source, cursor) {
  let pos = cursor;
  while (pos < source.length && WHITESPACE_PATTERN.test(source[pos])) pos += 1;
  return pos;
}

function readJsonString(source, start) {
  let pos = start + 1;
  while (pos < source.length) {
    const ch = source[pos];
    if (ch === QUOTE_CHAR) {
      const raw = source.slice(start, pos + 1);
      return {value: JSON.parse(raw), next: pos + 1};
    }
    if (ch === ESCAPE_CHAR) {
      pos += 1;
      if (pos >= source.length) throw new SyntaxError(PARSE_ERROR.UNTERMINATED_ESCAPE);
      if (source[pos] === UNICODE_ESCAPE) pos += HEX_DIGIT_COUNT;
    }
    pos += 1;
  }
  throw new SyntaxError(PARSE_ERROR.UNTERMINATED_STRING);
}

function readJsonObject(source, start) {
  let pos = skipWhitespace(source, start + 1);
  const result = {};
  const seenKeys = new Set();
  if (source[pos] === CLOSE_BRACE) return {value: result, next: pos + 1};
  while (pos < source.length) {
    if (source[pos] !== QUOTE_CHAR) throw new SyntaxError(PARSE_ERROR.EXPECTED_KEY);
    const parsedKey = readJsonString(source, pos);
    if (seenKeys.has(parsedKey.value)) {
      throw new SyntaxError(`duplicate JSON key ${JSON.stringify(parsedKey.value)}`);
    }
    seenKeys.add(parsedKey.value);
    pos = skipWhitespace(source, parsedKey.next);
    if (source[pos] !== COLON_CHAR) throw new SyntaxError(PARSE_ERROR.EXPECTED_COLON);
    const parsedValue = readJsonValue(source, skipWhitespace(source, pos + 1));
    Object.defineProperty(result, parsedKey.value, {
      value: parsedValue.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    pos = skipWhitespace(source, parsedValue.next);
    if (source[pos] === CLOSE_BRACE) return {value: result, next: pos + 1};
    if (source[pos] !== COMMA_CHAR) throw new SyntaxError(PARSE_ERROR.EXPECTED_OBJ_DELIM);
    pos = skipWhitespace(source, pos + 1);
  }
  throw new SyntaxError(PARSE_ERROR.UNTERMINATED_OBJECT);
}

function readJsonArray(source, start) {
  let pos = skipWhitespace(source, start + 1);
  const result = [];
  if (source[pos] === CLOSE_BRACKET) return {value: result, next: pos + 1};
  while (pos < source.length) {
    const parsedItem = readJsonValue(source, pos);
    result.push(parsedItem.value);
    pos = skipWhitespace(source, parsedItem.next);
    if (source[pos] === CLOSE_BRACKET) return {value: result, next: pos + 1};
    if (source[pos] !== COMMA_CHAR) throw new SyntaxError(PARSE_ERROR.EXPECTED_ARR_DELIM);
    pos = skipWhitespace(source, pos + 1);
  }
  throw new SyntaxError(PARSE_ERROR.UNTERMINATED_ARRAY);
}

function readJsonValue(source, start) {
  const pos = skipWhitespace(source, start);
  if (pos >= source.length) throw new SyntaxError(PARSE_ERROR.UNEXPECTED_EOF);
  const ch = source[pos];
  if (ch === OPEN_BRACE) return readJsonObject(source, pos);
  if (ch === OPEN_BRACKET) return readJsonArray(source, pos);
  if (ch === QUOTE_CHAR) return readJsonString(source, pos);
  for (const literal of LITERAL_TOKENS) {
    if (source.startsWith(literal.token, pos)) {
      return {value: literal.value, next: pos + literal.token.length};
    }
  }
  NUMBER_TOKEN.lastIndex = pos;
  const match = NUMBER_TOKEN.exec(source);
  if (match) return {value: JSON.parse(match[0]), next: pos + match[0].length};
  throw new SyntaxError(`unexpected token at offset ${pos}`);
}

/**
 * Strict RFC 8259 JSON parser that rejects duplicate object keys (including
 * unicode-escaped equivalents such as `\u0061` colliding with `a`).
 * @param {string} rawText
 * @return {*}
 */
function parseStrictJsonNoDuplicateKeys(rawText) {
  if (typeof rawText !== 'string') throw new SyntaxError(PARSE_ERROR.INPUT_NOT_STRING);
  JSON.parse(rawText);
  const parsed = readJsonValue(rawText, 0);
  const trailing = skipWhitespace(rawText, parsed.next);
  if (trailing !== rawText.length) throw new SyntaxError(PARSE_ERROR.TRAILING_CONTENT);
  return parsed.value;
}

function validatePreparedDigestForStatus(status, preparedDigest) {
  if (status === QUEST_STATUS.PREPARED) {
    return typeof preparedDigest === 'string' && DIGEST_PATTERN.test(preparedDigest);
  }
  if (status === QUEST_STATUS.BLOCKED) {
    return preparedDigest === null ||
      (typeof preparedDigest === 'string' && DIGEST_PATTERN.test(preparedDigest));
  }
  return preparedDigest === null;
}

function validateNextOwnerForStatus(status, nextOwner) {
  if (status === QUEST_STATUS.BLOCKED) {
    return typeof nextOwner === 'string' && NEXT_OWNERS.includes(nextOwner);
  }
  return nextOwner === null;
}

function handoffPayloadProblems(payload) {
  if (!isPlainObject(payload)) return [MESSAGE.INVALID_OBJECT];
  const keys = Object.keys(payload);
  const sameKeySet = keys.length === HANDOFF_KEYS.length &&
    HANDOFF_KEYS.every((key) => Object.hasOwn(payload, key));
  if (!sameKeySet) return [MESSAGE.EXACT_KEYS];
  const problems = [];
  if (payload.protocol !== HANDOFF_PROTOCOL) problems.push(MESSAGE.INVALID_PROTOCOL);
  if (payload.repository !== HANDOFF_REPOSITORY) problems.push(MESSAGE.INVALID_REPOSITORY);
  if (typeof payload.revision !== 'string' || !SHA_PATTERN.test(payload.revision)) {
    problems.push(MESSAGE.INVALID_REVISION);
  }
  if (typeof payload.questId !== 'string' || !ID_PATTERN.test(payload.questId)) {
    problems.push(MESSAGE.INVALID_QUEST_ID);
  }
  if (typeof payload.questSha256 !== 'string' || !DIGEST_PATTERN.test(payload.questSha256) ||
      typeof payload.logSha256 !== 'string' || !DIGEST_PATTERN.test(payload.logSha256)) {
    problems.push(MESSAGE.INVALID_SHA256);
  }
  if (!HANDOFF_STATUSES.includes(payload.status)) problems.push(MESSAGE.INVALID_STATUS);
  if (!validatePreparedDigestForStatus(payload.status, payload.preparedDigest)) {
    problems.push(MESSAGE.INVALID_PREPARED_DIGEST);
  }
  if (!validateNextOwnerForStatus(payload.status, payload.nextOwner)) {
    problems.push(MESSAGE.INVALID_NEXT_OWNER);
  }
  if (payload.publication !== HANDOFF_PUBLICATION) problems.push(MESSAGE.INVALID_PUBLICATION);
  return problems;
}

function decodeStrictUtf8(buffer) {
  return UTF8_DECODER.decode(buffer);
}

/**
 * Validate raw UTF-8 JSON bytes/text against `lagrange-quest-handoff/v1`:
 * size <= 4096 UTF-8 bytes, duplicate-key free, exact 10 keys, and consistent
 * status/preparedDigest/nextOwner/publication semantics.
 * @param {string|Buffer} rawInput
 * @return {{valid: boolean, payload: Object|null, problems: string[], byteLength: number}}
 */
function validateQuestHandoffJson(rawInput) {
  const buffer = Buffer.isBuffer(rawInput) ?
    rawInput : Buffer.from(String(rawInput), TEXT_ENCODING);
  const byteLength = buffer.length;
  if (byteLength > HANDOFF_MAX_UTF8_BYTES) {
    return {valid: false, payload: null, problems: [MESSAGE.INVALID_UTF8_SIZE], byteLength};
  }
  let parsed;
  try {
    parsed = parseStrictJsonNoDuplicateKeys(decodeStrictUtf8(buffer));
  } catch (error) {
    return {valid: false, payload: null, problems: [`${MESSAGE.INVALID_JSON}: ${error.message}`],
      byteLength};
  }
  const problems = handoffPayloadProblems(parsed);
  return {valid: problems.length === 0, payload: problems.length === 0 ? parsed : null,
    problems, byteLength};
}

function resolveCommittedRevision(root, revisionSpec, refuse) {
  let target = DEFAULT_REVISION;
  if (revisionSpec !== undefined) {
    if (typeof revisionSpec !== 'string' || !revisionSpec.trim()) {
      refuse(`${MESSAGE.BAD_REVISION} (${JSON.stringify(revisionSpec)})`);
    }
    target = revisionSpec.trim();
  }
  const resolved = spawnGit([...GIT_REV_PARSE, `${target}${COMMIT_SUFFIX}`],
    {cwd: root, encoding: TEXT_ENCODING});
  if (resolved.status !== 0) {
    refuse(`${MESSAGE.BAD_REVISION} (${target}): ${String(resolved.stderr || '').trim()}`);
  }
  const sha = String(resolved.stdout || '').trim();
  if (!SHA_PATTERN.test(sha)) refuse(`${MESSAGE.BAD_REVISION} (${target})`);
  return sha;
}

function readCommittedBlobPair(root, revision, questPath, logPath, refuse) {
  const listed = spawnGit([...GIT_LS_TREE, revision, END_OPTIONS, questPath, logPath],
    {cwd: root, encoding: TEXT_ENCODING});
  if (listed.status !== 0) {
    refuse(`${MESSAGE.LS_TREE_FAILED} at ${revision}: ${String(listed.stderr || '').trim()}`);
  }
  const byPath = new Map();
  for (const record of String(listed.stdout || '').split(NUL).filter(Boolean)) {
    const [meta, filePath] = record.split(TAB);
    const [mode, type, oid] = meta.split(SPACE);
    byPath.set(filePath, {mode, type, oid});
  }
  const questMeta = byPath.get(questPath);
  const logMeta = byPath.get(logPath);
  if (!questMeta) refuse(`${MESSAGE.MISSING_QUEST} ${revision} (${questPath})`);
  if (!logMeta) refuse(`${MESSAGE.MISSING_LOG} ${revision} (${logPath})`);
  for (const [filePath, meta] of [[questPath, questMeta], [logPath, logMeta]]) {
    if (!REGULAR_BLOB_MODES.includes(meta.mode) || meta.type !== BLOB_TYPE || !meta.oid) {
      refuse(`${MESSAGE.NOT_REGULAR_BLOB}: ${filePath} (mode=${meta.mode}, type=${meta.type})`);
    }
  }
  const readBlob = (oid, filePath) => {
    const cat = spawnGit([...GIT_CAT_BLOB, oid], {cwd: root});
    if (cat.status !== 0) {
      refuse(`${MESSAGE.CAT_FILE_FAILED} for ${filePath}: ${String(cat.stderr || '').trim()}`);
    }
    return Buffer.isBuffer(cat.stdout) ? cat.stdout : Buffer.from(cat.stdout || '');
  };
  return {
    questBytes: readBlob(questMeta.oid, questPath),
    logBytes: readBlob(logMeta.oid, logPath),
  };
}

function parseCommittedQuest(questBytes, expectedId, refuse) {
  let quest;
  try {
    quest = parseStrictJsonNoDuplicateKeys(decodeStrictUtf8(questBytes));
  } catch (error) {
    refuse(`handoff: committed quest.json is malformed: ${error.message}`);
  }
  if (!isPlainObject(quest) || quest.id !== expectedId) {
    refuse(`handoff: committed quest.json id mismatch (expected ${expectedId})`);
  }
  return quest;
}

function parseCommittedLogEntries(logBytes, refuse) {
  let decoded;
  try {
    decoded = decodeStrictUtf8(logBytes);
  } catch (error) {
    refuse(`handoff: committed log.ndjson is not valid UTF-8: ${error.message}`);
  }
  const entries = [];
  const lines = decoded.split(LINE_SEPARATOR);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    let entry;
    try {
      entry = parseStrictJsonNoDuplicateKeys(line);
    } catch (error) {
      refuse(`handoff: committed log.ndjson line ${index + 1} is malformed: ${error.message}`);
    }
    if (!isPlainObject(entry) || typeof entry.type !== 'string' || !entry.type.trim()) {
      refuse(`handoff: committed log.ndjson line ${index + 1} must be a JSON object with a type`);
    }
    entries.push(entry);
  }
  return entries;
}

function validateCommittedConsistency(quest, state, refuse) {
  if (state.uncertain) {
    refuse(`${MESSAGE.UNCERTAIN_LOG}: ${state.integrityProblems.join(PROBLEM_SEPARATOR)}`);
  }
  const problems = questProblems(quest, {sealed: Boolean(state.seal)});
  if (problems.length > 0) {
    refuse(`handoff: committed quest.json is invalid: ${problems.join(PROBLEM_SEPARATOR)}`);
  }
  if (state.seal?.seal?.sealedAt && quest.sealedAt !== state.seal.seal.sealedAt) {
    refuse(MESSAGE.SEALED_AT_MISMATCH);
  }
  if (state.seal?.seal?.doneWhen &&
      JSON.stringify(quest.doneWhen) !== JSON.stringify(state.seal.seal.doneWhen)) {
    refuse(MESSAGE.DONE_WHEN_MISMATCH);
  }
}

function derivePreparedDigest(state, refuse) {
  const digest = state.prepared?.prepared?.contentDigest ?? null;
  if (state.status === QUEST_STATUS.PREPARED) {
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
      refuse(MESSAGE.PREPARED_DIGEST_MISSING);
    }
    return digest;
  }
  if (state.status === QUEST_STATUS.BLOCKED && state.prepared !== null) {
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
      refuse(MESSAGE.BLOCKED_PREPARED_DIGEST_MISSING);
    }
    return digest;
  }
  return null;
}

function deriveNextOwner(state, refuse) {
  if (state.status !== QUEST_STATUS.BLOCKED) return null;
  const owner = state.blocked?.nextOwner ?? null;
  if (typeof owner !== 'string' || !NEXT_OWNERS.includes(owner)) {
    refuse(MESSAGE.BLOCKED_NEXT_OWNER_MISSING);
  }
  return owner;
}

/**
 * Produce the committed-only `lagrange-quest-handoff/v1` JSON snapshot for one
 * named Quest at one captured Git commit revision.
 * @param {string} root
 * @param {string} rawId
 * @param {{refuse?: Function, revision?: string}} [options]
 * @return {Object}
 */
function exportCommittedQuestHandoff(root, rawId, options = {}) {
  const refuse = options.refuse || defaultRefuse;
  if (typeof rawId !== 'string' || !ID_PATTERN.test(rawId)) {
    refuse(`${MESSAGE.INVALID_ID} ${JSON.stringify(rawId)}`);
  }
  const revision = resolveCommittedRevision(root, options.revision, refuse);
  const questPath = `${QUESTS_DIR}/${rawId}/${QUEST_FILE}`;
  const logPath = `${QUESTS_DIR}/${rawId}/${LOG_FILE}`;
  const {questBytes, logBytes} = readCommittedBlobPair(root, revision, questPath, logPath, refuse);
  const quest = parseCommittedQuest(questBytes, rawId, refuse);
  const entries = parseCommittedLogEntries(logBytes, refuse);
  const state = questState(entries, {questId: rawId});
  validateCommittedConsistency(quest, state, refuse);
  const payload = {
    protocol: HANDOFF_PROTOCOL,
    repository: HANDOFF_REPOSITORY,
    revision,
    questId: rawId,
    questSha256: sha256Buffer(questBytes),
    logSha256: sha256Buffer(logBytes),
    status: state.status,
    preparedDigest: derivePreparedDigest(state, refuse),
    nextOwner: deriveNextOwner(state, refuse),
    publication: HANDOFF_PUBLICATION,
  };
  const serialized = `${JSON.stringify(payload, null, JSON_INDENT)}${LINE_SEPARATOR}`;
  const checked = validateQuestHandoffJson(serialized);
  if (!checked.valid) {
    refuse(`handoff: generated payload failed validation: ${checked.problems.join(PROBLEM_SEPARATOR)}`);
  }
  return payload;
}

export {
  HANDOFF_KEYS, HANDOFF_MAX_UTF8_BYTES, HANDOFF_PROTOCOL, HANDOFF_PUBLICATION,
  HANDOFF_REPOSITORY, exportCommittedQuestHandoff, parseStrictJsonNoDuplicateKeys,
  validateQuestHandoffJson,
};
